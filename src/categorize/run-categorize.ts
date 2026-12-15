import { getDb } from "@/src/db/client";
import { LOCAL_USER_ID, listCategories, migrate, rememberImportCategory } from "@/src/db/repository";
import { merchantKey } from "@/src/finance/merchant-key";
import {
  MAX_MERCHANTS_PER_BATCH,
  classifyMerchantsWithGemini,
  readGeminiConfigFromEnv,
  sanitizeMerchantForClassifier,
  type GeminiConfig,
  type GeminiMerchantCandidate
} from "./gemini";

const MERCHANT_RULE_PREFIX = "\tmerchant:";
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export type CategorizeRunSummary = {
  evaluatedMerchants: number;
  categorizedMerchants: number;
  updatedTransactions: number;
  skippedLowConfidence: number;
  appliedFromRules: number;
  skippedUnauthenticated: number;
};

type EligibleRow = {
  id: number;
  description: string;
  sender_auth: string | null;
};

function exactRuleKey(description: string): string {
  return description.trim().replace(/\s+/g, " ").toLocaleLowerCase("es");
}

function groupKeyForDescription(description: string): string {
  return merchantKey(description) ?? exactRuleKey(description);
}

/**
 * Classifies uncategorized (NULL or "Other") Itaú email purchases using
 * Gemini Flash under strict trust-boundary rules:
 *
 * 1. ONLY `source = 'itau_email'`, `kind = 'purchase'`, `status != 'discarded'`,
 *    `is_refund = 0`, `is_bill_payment = 0`, AND `sender_auth = 'pass'`.
 *    Unauthenticated (`fail` / `none` / `NULL`) notices are never sent to the LLM.
 * 2. Rows that already match an active `import_category_rules` rule are updated
 *    locally without calling Gemini.
 * 3. Only sanitized merchant names (max 20 unique merchants per run) are sent.
 * 4. Persistence updates ONLY rows still in NULL/"Other" and stores the learned
 *    rule in `import_category_rules`, then retroactively applies newly learned
 *    rules to historical NULL/"Other" rows of the same merchant across all
 *    months (only `sender_auth = 'pass'` or legacy `NULL`; never `fail`/`none`
 *    and never overwriting human edits).
 */
export async function categorizeUncategorizedItauMerchants(options?: {
  month?: string;
  config?: GeminiConfig;
  fetcher?: typeof fetch;
}): Promise<CategorizeRunSummary> {
  migrate();

  const config = options?.config ?? readGeminiConfigFromEnv();
  if (!config) {
    throw new Error("GEMINI_API_KEY is not configured.");
  }
  if (options?.month !== undefined && !MONTH_RE.test(options.month)) {
    throw new Error("Invalid month.");
  }

  const db = getDb();
  const allExpenseCategories = listCategories("expense", false);
  const activeExpenseCategories = allExpenseCategories.filter((c) => c.isActive);
  const otherCategory =
    activeExpenseCategories.find((c) => c.name.trim().toLowerCase() === "other") ??
    allExpenseCategories.find((c) => c.name.trim().toLowerCase() === "other");
  const otherId = otherCategory?.id ?? null;

  const nonOtherCategories = activeExpenseCategories.filter((c) => c.name.trim().toLowerCase() !== "other");
  if (nonOtherCategories.length === 0) {
    return {
      evaluatedMerchants: 0,
      categorizedMerchants: 0,
      updatedTransactions: 0,
      skippedLowConfidence: 0,
      appliedFromRules: 0,
      skippedUnauthenticated: 0
    };
  }

  const monthClause = options?.month ? "AND substr(t.txn_date, 1, 7) = ?" : "";
  const categoryClause = otherId !== null ? "(t.category_id IS NULL OR t.category_id = ?)" : "t.category_id IS NULL";
  const params: Array<string | number> = [LOCAL_USER_ID];
  if (otherId !== null) params.push(otherId);
  if (options?.month) params.push(options.month);

  const candidateRows = db
    .prepare(
      `
      SELECT t.id, t.description, t.sender_auth
      FROM transactions t
      LEFT JOIN transaction_reviews r ON r.transaction_id = t.id
      WHERE t.user_id = ?
        AND t.source = 'itau_email'
        AND t.kind = 'purchase'
        AND t.is_refund = 0
        AND t.is_bill_payment = 0
        AND COALESCE(r.decision, t.status) != 'discarded'
        AND ${categoryClause}
        ${monthClause}
      ORDER BY t.txn_date DESC, t.id DESC
    `
    )
    .all(...params) as EligibleRow[];

  let skippedUnauthenticated = 0;
  const verifiedRows: EligibleRow[] = [];
  for (const row of candidateRows) {
    if (row.sender_auth !== "pass") {
      skippedUnauthenticated += 1;
      continue;
    }
    verifiedRows.push(row);
  }

  if (verifiedRows.length === 0) {
    return {
      evaluatedMerchants: 0,
      categorizedMerchants: 0,
      updatedTransactions: 0,
      skippedLowConfidence: 0,
      appliedFromRules: 0,
      skippedUnauthenticated
    };
  }

  // Load existing active category rules so we never call Gemini for a known merchant.
  const activeRuleRows = db
    .prepare(
      `
      SELECT r.description_key, c.id AS category_id
      FROM import_category_rules r
      JOIN categories c ON c.id = r.category_id
      WHERE c.user_id = ? AND c.type = 'expense' AND c.is_active = 1
    `
    )
    .all(LOCAL_USER_ID) as Array<{ description_key: string; category_id: number }>;
  const activeRuleByKey = new Map<string, number>(activeRuleRows.map((r) => [r.description_key, r.category_id]));

  const lookupExistingRule = (description: string): number | null => {
    const exact = activeRuleByKey.get(exactRuleKey(description));
    if (exact !== undefined && exact !== otherId) return exact;
    const mk = merchantKey(description);
    if (mk !== null) {
      const byMerchant = activeRuleByKey.get(MERCHANT_RULE_PREFIX + mk);
      if (byMerchant !== undefined && byMerchant !== otherId) return byMerchant;
    }
    return null;
  };

  let appliedFromRules = 0;
  const groups = new Map<
    string,
    {
      merchantId: number;
      sanitized: string;
      sampleDescription: string;
      transactionIds: number[];
    }
  >();
  let nextMerchantId = 1;

  const updateTxnStmt =
    otherId !== null
      ? db.prepare(
          "UPDATE transactions SET category_id = ? WHERE id = ? AND user_id = ? AND (category_id IS NULL OR category_id = ?)"
        )
      : db.prepare("UPDATE transactions SET category_id = ? WHERE id = ? AND user_id = ? AND category_id IS NULL");

  const applyCategoryToRow = (txnId: number, categoryId: number): number => {
    const res =
      otherId !== null
        ? updateTxnStmt.run(categoryId, txnId, LOCAL_USER_ID, otherId)
        : updateTxnStmt.run(categoryId, txnId, LOCAL_USER_ID);
    return Number(res.changes);
  };

  for (const row of verifiedRows) {
    const existingRuleCategory = lookupExistingRule(row.description);
    if (existingRuleCategory !== null) {
      appliedFromRules += applyCategoryToRow(row.id, existingRuleCategory);
      continue;
    }

    const sanitized = sanitizeMerchantForClassifier(row.description);
    if (!sanitized) continue;

    const key = groupKeyForDescription(row.description);
    const existingGroup = groups.get(key);
    if (existingGroup) {
      existingGroup.transactionIds.push(row.id);
    } else if (groups.size < MAX_MERCHANTS_PER_BATCH) {
      groups.set(key, {
        merchantId: nextMerchantId++,
        sanitized,
        sampleDescription: row.description,
        transactionIds: [row.id]
      });
    }
  }

  if (groups.size === 0) {
    return {
      evaluatedMerchants: 0,
      categorizedMerchants: 0,
      updatedTransactions: appliedFromRules,
      skippedLowConfidence: 0,
      appliedFromRules,
      skippedUnauthenticated
    };
  }

  const batch: GeminiMerchantCandidate[] = [];
  const groupByMerchantId = new Map<
    number,
    { groupKey: string; sampleDescription: string; transactionIds: number[] }
  >();
  for (const [groupKey, grp] of groups.entries()) {
    batch.push({ id: grp.merchantId, merchant: grp.sanitized });
    groupByMerchantId.set(grp.merchantId, {
      groupKey,
      sampleDescription: grp.sampleDescription,
      transactionIds: grp.transactionIds
    });
  }

  const { accepted, skipped } = await classifyMerchantsWithGemini({
    config,
    merchants: batch,
    categories: activeExpenseCategories.map((c) => ({ id: c.id, name: c.name })),
    fetcher: options?.fetcher
  });

  let updatedTransactions = appliedFromRules;
  let categorizedMerchants = 0;

  if (accepted.length > 0) {
    const learnedCategoryByGroupKey = new Map<string, number>();
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const decision of accepted) {
        const group = groupByMerchantId.get(decision.merchantId);
        if (!group) continue;
        rememberImportCategory(group.sampleDescription, decision.categoryId);
        learnedCategoryByGroupKey.set(group.groupKey, decision.categoryId);
        let groupChanged = 0;
        for (const txnId of group.transactionIds) {
          groupChanged += applyCategoryToRow(txnId, decision.categoryId);
        }
        updatedTransactions += groupChanged;
        categorizedMerchants += 1;
      }

      // Retroactively apply newly learned rules to historical NULL/"Other" rows of
      // the same merchant in other months (preserving human edits and never touching
      // unauthenticated sender_auth='fail'/'none' rows).
      if (options?.month && learnedCategoryByGroupKey.size > 0) {
        const retroParams: Array<string | number> = [LOCAL_USER_ID];
        if (otherId !== null) retroParams.push(otherId);
        retroParams.push(options.month);
        const retroRows = db
          .prepare(
            `
            SELECT t.id, t.description
            FROM transactions t
            LEFT JOIN transaction_reviews r ON r.transaction_id = t.id
            WHERE t.user_id = ?
              AND t.source = 'itau_email'
              AND t.kind = 'purchase'
              AND t.is_refund = 0
              AND t.is_bill_payment = 0
              AND (t.sender_auth = 'pass' OR t.sender_auth IS NULL)
              AND COALESCE(r.decision, t.status) != 'discarded'
              AND ${categoryClause}
              AND substr(t.txn_date, 1, 7) != ?
          `
          )
          .all(...retroParams) as Array<{ id: number; description: string }>;

        for (const row of retroRows) {
          const catId = learnedCategoryByGroupKey.get(groupKeyForDescription(row.description));
          if (catId !== undefined) {
            updatedTransactions += applyCategoryToRow(row.id, catId);
          }
        }
      }

      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  const skippedLowConfidence = Math.max(skipped, batch.length - categorizedMerchants);

  return {
    evaluatedMerchants: batch.length,
    categorizedMerchants,
    updatedTransactions,
    skippedLowConfidence,
    appliedFromRules,
    skippedUnauthenticated
  };
}
