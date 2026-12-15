import type { Transaction } from "@/src/db/repository";
import type { SavedSplitwiseExpense } from "@/src/splitwise/store";
import type { ActualMonth } from "./actual-spending";
import {
  deductCardBilledCommitments,
  type BudgetedCommitment,
  type CommitmentMonthRow,
  type CommitmentRowStatus
} from "./commitments";
import { comparePlanWithObserved, plannedExpenseByCurrency, type PlanComparisonStatus } from "./plan-vs-actual";
import { countOccurrencesInMonth } from "./recurrence";

export type PlanBreakdownBucketKind =
  | "card_pool"
  | "manual"
  | "automatic"
  | "budget_only"
  | "unbudgeted"
  | "unplanned";

export type CardStatementSummary = {
  issuedOn?: string;
  dueDate: string;
  totalUyuMinor: number | null;
  totalUsdMinor: number | null;
};

export type PlanBreakdownSubItem = {
  commitmentId: number;
  name: string;
  categoryName: string;
  plannedMinor: number;
  observedMinor: number;
  isCardPayment: boolean;
  isCardBilled: boolean;
  status: CommitmentRowStatus | null;
  paidAt: string | null;
};

export type PlanBreakdownBucket = {
  id: string;
  kind: PlanBreakdownBucketKind;
  name: string;
  subtitle: string;
  commitmentId: number | null;
  categoryId: number | null;
  categoryName: string | null;
  isOptional: boolean;
  isPaid: boolean;
  paidAt: string | null;
  status: CommitmentRowStatus | "unbudgeted" | "unplanned";
  plannedMinor: number;
  observedMinor: number;
  /** observedMinor - plannedMinor (positive = over plan / extra spend). */
  deltaMinor: number;
  movementCount: number;
  /** True when Observed for this card bucket uses the Visa statement total due in this month. */
  usesStatementBasis: boolean;
  /** Visa statement total due in this month for this currency (if a statement was ingested). */
  statementDueMinor: number | null;
  statementDueDate: string | null;
  /** Current-month credit card purchases accruing toward next month's statement (excluded from Observed when usesStatementBasis is true). */
  accruingCardMinor: number;
  accruingCardCount: number;
  /** Card estimate + card-billed subscriptions grouped inside a credit card bucket. */
  subItems: PlanBreakdownSubItem[];
};

export type PlanBreakdownMovement = {
  key: string;
  date: string;
  description: string;
  source: "transaction" | "splitwise" | "statement";
  refId: number;
  paymentMethod: "credit" | "debit" | "transfer" | "splitwise" | "statement" | null;
  isRefund: boolean;
  isPaired: boolean;
  pairPaidMinor: number | null;
  categoryId: number | null;
  categoryName: string;
  amountMinor: number;
  bucketId: string;
  bucketLabel: string;
  bucketKind: PlanBreakdownBucketKind;
};

export type PlanVsActualCurrencyBreakdown = {
  currency: string;
  hasPlan: boolean;
  plannedTotalMinor: number;
  observedTotalMinor: number;
  varianceMinor: number | null;
  status: PlanComparisonStatus;
  /** Bar widths (0-100) relative to the larger of planned and observed. Display only, never money. */
  plannedPercent: number;
  observedPercent: number;
  /** Unpaid non-card manual/automatic planned commitments still expected in this month. */
  pendingPlannedMinor: number;
  pendingCount: number;
  unplannedObservedMinor: number;
  unplannedCount: number;
  buckets: PlanBreakdownBucket[];
  movements: PlanBreakdownMovement[];
  /** Current-month credit purchases accruing toward next statement when card bucket uses statement basis (never double-counted in observedTotalMinor). */
  accruingCardMovements: PlanBreakdownMovement[];
};

export type BuildPlanVsActualBreakdownInput = {
  month: string;
  budgetedCommitments: readonly BudgetedCommitment[];
  cardBilledIds: ReadonlySet<number>;
  commitmentRows: readonly CommitmentMonthRow[];
  actual: ActualMonth;
  transactions: readonly Transaction[];
  shared: readonly SavedSplitwiseExpense[];
  categories: ReadonlyArray<{ id: number; name: string }>;
  cardStatements?: readonly CardStatementSummary[];
};

function percentOf(part: number, whole: number): number {
  if (whole <= 0 || part <= 0) return 0;
  return Math.min(100, Math.max(1, Math.round((part * 100) / whole)));
}

/**
 * Reconciles Planned vs Observed spending per currency into mutually exclusive
 * buckets so every planned commitment and every observed contribution is
 * accounted for exactly once:
 *   - sum(bucket.plannedMinor)  === plannedTotalMinor
 *   - sum(bucket.observedMinor) === observedTotalMinor
 *   - sum(bucket.deltaMinor)    === observedTotalMinor - plannedTotalMinor
 *
 * When a currency has an active budgeted credit-card payment commitment AND a
 * Visa statement due in the selected month, the card bucket uses the statement
 * total (cash-flow basis) and current-month credit card purchases are surfaced
 * separately in `accruingCardMovements` without double-counting.
 */
export function buildPlanVsActualBreakdowns(
  input: BuildPlanVsActualBreakdownInput
): PlanVsActualCurrencyBreakdown[] {
  const { adjusted, deductions } = deductCardBilledCommitments({
    month: input.month,
    budgetedCommitments: input.budgetedCommitments,
    cardBilledIds: input.cardBilledIds
  });

  const plannedByCurrency = plannedExpenseByCurrency(input.month, adjusted);
  const comparisons = comparePlanWithObserved(plannedByCurrency, input.actual.totals);

  const rowByCommitmentId = new Map<number, CommitmentMonthRow>(
    input.commitmentRows.map((row) => [row.commitment.id, row])
  );
  const txnById = new Map<number, Transaction>(input.transactions.map((t) => [t.id, t]));
  const sharedById = new Map<number, SavedSplitwiseExpense>(input.shared.map((s) => [s.id, s]));
  const pairByBankId = new Map(input.actual.pairs.map((p) => [p.bankId, p]));
  const categoryNameById = new Map<number, string>(input.categories.map((c) => [c.id, c.name]));

  return comparisons.map((comparison) => {
    const currency = comparison.currency;

    // Active budgeted commitments occurring in this month and currency (using original amounts
    // alongside deduction metadata so we can compute exact net planned amounts).
    const activePlanned = input.budgetedCommitments
      .filter((item) => item.currencyCode === currency)
      .flatMap((item) => {
        const occ = countOccurrencesInMonth({ ...item, month: input.month });
        if (occ === 0) return [];
        const grossMinor = occ * item.amountMinor;
        const deduction = deductions.get(item.id);
        const netMinor = deduction ? deduction.netMinor : grossMinor;
        return [{ item, occ, grossMinor, netMinor, row: rowByCommitmentId.get(item.id) }];
      });

    const cardPaymentEntries = activePlanned.filter((entry) => Boolean(entry.item.isCardPayment));
    const hasCardPool = cardPaymentEntries.length > 0;
    const cardBilledEntries = hasCardPool
      ? activePlanned.filter((entry) => !entry.item.isCardPayment && input.cardBilledIds.has(entry.item.id))
      : [];
    const cardBilledSet = new Set(cardBilledEntries.map((entry) => entry.item.id));
    const cardPaymentSet = new Set(cardPaymentEntries.map((entry) => entry.item.id));

    const buckets: PlanBreakdownBucket[] = [];
    const bucketById = new Map<string, PlanBreakdownBucket>();

    const registerBucket = (bucket: PlanBreakdownBucket) => {
      buckets.push(bucket);
      bucketById.set(bucket.id, bucket);
    };

    // Track bank transaction IDs claimed by card-billed auto subscriptions (so they route to card pool).
    const cardBilledTxnIds = new Set<number>();
    const monthStatement = (input.cardStatements ?? []).find((s) => s.dueDate.startsWith(input.month)) ?? null;
    const statementDueMinor =
      monthStatement === null
        ? null
        : currency === "UYU"
          ? monthStatement.totalUyuMinor
          : currency === "USD"
            ? monthStatement.totalUsdMinor
            : null;
    const statementDueDate = statementDueMinor !== null && monthStatement ? monthStatement.dueDate : null;
    const usesStatementBasis = hasCardPool && statementDueMinor !== null;
    const movements: PlanBreakdownMovement[] = [];
    const accruingCardMovements: PlanBreakdownMovement[] = [];

    if (hasCardPool) {
      const cardPlannedMinor =
        cardPaymentEntries.reduce((sum, entry) => sum + entry.netMinor, 0) +
        cardBilledEntries.reduce((sum, entry) => sum + entry.grossMinor, 0);

      const subItems: PlanBreakdownSubItem[] = [];
      for (const entry of cardPaymentEntries) {
        const paidAt = entry.row?.paidAt ?? entry.row?.cardPaymentNoticeDate ?? null;
        subItems.push({
          commitmentId: entry.item.id,
          name: entry.item.description,
          categoryName: entry.item.categoryName,
          plannedMinor: entry.grossMinor,
          observedMinor: 0,
          isCardPayment: true,
          isCardBilled: false,
          status: entry.row?.status ?? null,
          paidAt
        });
      }
      for (const entry of cardBilledEntries) {
        const obsTxns = entry.row?.observedTransactions ?? [];
        for (const txn of obsTxns) cardBilledTxnIds.add(txn.id);
        subItems.push({
          commitmentId: entry.item.id,
          name: entry.item.description,
          categoryName: entry.item.categoryName,
          plannedMinor: entry.grossMinor,
          observedMinor: entry.row?.observedAmountMinor ?? 0,
          isCardPayment: false,
          isCardBilled: true,
          status: entry.row?.status ?? null,
          paidAt: null
        });
      }

      const firstCard = cardPaymentEntries[0];
      const cardName = cardPaymentEntries.length === 1 ? firstCard.item.description : "Credit card spending";
      const cardPaidAt = cardPaymentEntries
        .map((e) => e.row?.paidAt ?? e.row?.cardPaymentNoticeDate ?? null)
        .find((d): d is string => d !== null) ?? null;
      const allCardsPaid = cardPaymentEntries.every(
        (e) => Boolean(e.row?.paidAt || e.row?.cardPaymentNoticeDate)
      );

      const subsNote =
        cardBilledEntries.length > 0
          ? ` · includes ${cardBilledEntries.length} card-billed sub${cardBilledEntries.length === 1 ? "" : "s"}`
          : "";
      const dueLabel = statementDueDate ? statementDueDate.slice(5, 10) : input.month;
      const cardSubtitle = usesStatementBasis
        ? `Visa statement due ${dueLabel} vs estimate${subsNote}`
        : `Card purchases this month vs estimate${subsNote}`;

      const cardBucket: PlanBreakdownBucket = {
        id: "card",
        kind: "card_pool",
        name: cardName,
        subtitle: cardSubtitle,
        commitmentId: cardPaymentEntries.length === 1 ? firstCard.item.id : null,
        categoryId: cardPaymentEntries.length === 1 ? firstCard.item.categoryId : null,
        categoryName: cardPaymentEntries.length === 1 ? firstCard.item.categoryName : null,
        isOptional: cardPaymentEntries.every((e) => e.item.isOptional),
        isPaid: allCardsPaid,
        paidAt: cardPaidAt,
        status: allCardsPaid ? "paid" : (firstCard.row?.status ?? "pending"),
        plannedMinor: cardPlannedMinor,
        observedMinor: statementDueMinor !== null ? statementDueMinor : 0,
        deltaMinor: (statementDueMinor !== null ? statementDueMinor : 0) - cardPlannedMinor,
        movementCount: statementDueMinor !== null ? 1 : 0,
        usesStatementBasis,
        statementDueMinor,
        statementDueDate,
        accruingCardMinor: 0,
        accruingCardCount: 0,
        subItems
      };

      registerBucket(cardBucket);

      if (statementDueMinor !== null) {
        movements.push({
          key: `statement-${currency}-${statementDueDate ?? input.month}`,
          date: cardPaidAt ? cardPaidAt.slice(0, 10) : (statementDueDate ?? `${input.month}-01`),
          description: `${cardName} · Visa statement (due ${statementDueDate ?? input.month})`,
          source: "statement",
          refId: cardBucket.commitmentId ?? 0,
          paymentMethod: "statement",
          isRefund: false,
          isPaired: false,
          pairPaidMinor: null,
          categoryId: cardBucket.categoryId,
          categoryName: cardBucket.categoryName ?? "Credit card",
          amountMinor: statementDueMinor,
          bucketId: cardBucket.id,
          bucketLabel: cardBucket.name,
          bucketKind: "card_pool"
        });
      }
    }

    // Lookup maps for non-card commitments (deterministic commitment ID order so attribution is stable).
    const manualBucketByTxnId = new Map<number, string>();
    const autoBucketByTxnId = new Map<number, string>();
    const unbudgetedBucketByTxnId = new Map<number, string>();
    const budgetBucketByCategoryId = new Map<number, string>();

    const plannedIds = new Set(activePlanned.map((entry) => entry.item.id));
    const nonCardEntries = activePlanned
      .filter((entry) => !cardPaymentSet.has(entry.item.id) && !cardBilledSet.has(entry.item.id))
      .sort((a, b) => a.item.id - b.item.id);

    for (const entry of nonCardEntries) {
      const paymentMode = entry.row?.commitment.paymentMode ?? "manual";
      const bucketId = `commitment-${entry.item.id}`;
      const paidAt = entry.row?.paidAt ?? entry.row?.cardPaymentNoticeDate ?? null;
      const isPaid = Boolean(paidAt);

      if (paymentMode === "manual" && entry.row?.linkedTransaction && !entry.row.linkedDiscarded) {
        if (!manualBucketByTxnId.has(entry.row.linkedTransaction.id)) {
          manualBucketByTxnId.set(entry.row.linkedTransaction.id, bucketId);
        }
      } else if (paymentMode === "automatic" && entry.row) {
        for (const txn of entry.row.observedTransactions) {
          if (!autoBucketByTxnId.has(txn.id)) {
            autoBucketByTxnId.set(txn.id, bucketId);
          }
        }
      } else if (paymentMode === "budget_only") {
        if (!budgetBucketByCategoryId.has(entry.item.categoryId)) {
          budgetBucketByCategoryId.set(entry.item.categoryId, bucketId);
        }
      }

      const subtitle =
        paymentMode === "manual"
          ? `${entry.item.categoryName} · Manual obligation`
          : paymentMode === "automatic"
            ? `${entry.item.categoryName} · Auto subscription`
            : `${entry.item.categoryName} · Category budget`;

      registerBucket({
        id: bucketId,
        kind: paymentMode,
        name: entry.item.description,
        subtitle,
        commitmentId: entry.item.id,
        categoryId: entry.item.categoryId,
        categoryName: entry.item.categoryName,
        isOptional: entry.item.isOptional,
        isPaid,
        paidAt,
        status: entry.row?.status ?? "pending",
        plannedMinor: entry.grossMinor,
        observedMinor: 0,
        deltaMinor: -entry.grossMinor,
        movementCount: 0,
        usesStatementBasis: false,
        statementDueMinor: null,
        statementDueDate: null,
        accruingCardMinor: 0,
        accruingCardCount: 0,
        subItems: []
      });
    }

    // Track linked/observed movements belonging to active commitments with budget_role = 'not_budgeted'
    // so they appear under their real commitment name ("Not in plan") instead of anonymous "Unplanned".
    const pendingUnbudgetedBuckets = new Map<string, PlanBreakdownBucket>();
    for (const row of input.commitmentRows) {
      const c = row.commitment;
      if (plannedIds.has(c.id)) continue;
      if (c.currencyCode !== null && c.currencyCode !== currency) continue;

      const matchedIds: number[] = [];
      if (c.paymentMode === "manual" && row.linkedTransaction && !row.linkedDiscarded) {
        matchedIds.push(row.linkedTransaction.id);
      } else if (c.paymentMode === "automatic" && row.observedTransactions.length > 0) {
        for (const txn of row.observedTransactions) matchedIds.push(txn.id);
      }
      if (matchedIds.length === 0) continue;

      const bucketId = `unbudgeted-${c.id}`;
      const paidAt = row.paidAt ?? row.cardPaymentNoticeDate ?? null;
      const unbudgetedBucket: PlanBreakdownBucket = {
        id: bucketId,
        kind: "unbudgeted",
        name: c.name,
        subtitle: `${c.categoryName} · Commitment marked "Not budgeted" (edit to include in Planned)`,
        commitmentId: c.id,
        categoryId: c.categoryId,
        categoryName: c.categoryName,
        isOptional: false,
        isPaid: Boolean(paidAt),
        paidAt,
        status: "unbudgeted",
        plannedMinor: 0,
        observedMinor: 0,
        deltaMinor: 0,
        movementCount: 0,
        usesStatementBasis: false,
        statementDueMinor: null,
        statementDueDate: null,
        accruingCardMinor: 0,
        accruingCardCount: 0,
        subItems: []
      };
      pendingUnbudgetedBuckets.set(bucketId, unbudgetedBucket);
      for (const txnId of matchedIds) {
        if (!unbudgetedBucketByTxnId.has(txnId)) {
          unbudgetedBucketByTxnId.set(txnId, bucketId);
        }
      }
    }

    const unplannedBucket: PlanBreakdownBucket = {
      id: "unplanned",
      kind: "unplanned",
      name: "Unplanned / Outside plan",
      subtitle: "Observed debit, Splitwise & other movements not linked to any commitment",
      commitmentId: null,
      categoryId: null,
      categoryName: null,
      isOptional: false,
      isPaid: false,
      paidAt: null,
      status: "unplanned",
      plannedMinor: 0,
      observedMinor: 0,
      deltaMinor: 0,
      movementCount: 0,
      usesStatementBasis: false,
      statementDueMinor: null,
      statementDueDate: null,
      accruingCardMinor: 0,
      accruingCardCount: 0,
      subItems: []
    };

    for (const contribution of input.actual.contributions) {
      if (contribution.currency !== currency) continue;

      const isBank = contribution.source === "bank";
      const txn = isBank ? txnById.get(contribution.refId) : undefined;
      const sw = !isBank ? sharedById.get(contribution.refId) : undefined;
      const pair = isBank ? pairByBankId.get(contribution.refId) : undefined;

      const description = isBank
        ? (txn?.description ?? "Bank movement")
        : (sw?.description ?? "Splitwise expense");
      const paymentMethod: PlanBreakdownMovement["paymentMethod"] = isBank
        ? txn?.kind === "transfer_out"
          ? "transfer"
          : (txn?.paymentMethod ?? null)
        : "splitwise";
      const isRefund = (isBank && Boolean(txn?.isRefund)) || contribution.amountMinor < 0;
      const categoryId = isBank ? (txn?.categoryId ?? null) : (sw?.categoryId ?? null);
      const categoryName =
        categoryId !== null ? (categoryNameById.get(categoryId) ?? "Other") : "Other";

      // Mutually exclusive attribution priority:
      // 1. Linked non-card budgeted manual obligation
      // 2. Matched non-card budgeted automatic subscription
      // 3. Linked/matched not_budgeted commitment (shown by name instead of anonymous Unplanned)
      // 4. Credit card pool (when a card payment commitment exists in this currency)
      // 5. Category budget (`budget_only`) matching movement category
      // 6. Unplanned / outside plan
      let targetBucket: PlanBreakdownBucket | undefined;
      if (isBank && manualBucketByTxnId.has(contribution.refId)) {
        targetBucket = bucketById.get(manualBucketByTxnId.get(contribution.refId)!);
      } else if (isBank && autoBucketByTxnId.has(contribution.refId)) {
        targetBucket = bucketById.get(autoBucketByTxnId.get(contribution.refId)!);
      } else if (isBank && unbudgetedBucketByTxnId.has(contribution.refId)) {
        targetBucket = pendingUnbudgetedBuckets.get(unbudgetedBucketByTxnId.get(contribution.refId)!);
      } else if (
        hasCardPool &&
        isBank &&
        (paymentMethod === "credit" || cardBilledTxnIds.has(contribution.refId))
      ) {
        targetBucket = bucketById.get("card");
      } else if (categoryId !== null && budgetBucketByCategoryId.has(categoryId)) {
        targetBucket = bucketById.get(budgetBucketByCategoryId.get(categoryId)!);
      }

      if (!targetBucket) {
        targetBucket = unplannedBucket;
      }

      const movement: PlanBreakdownMovement = {
        key: `${contribution.source}-${contribution.refId}`,
        date: contribution.date,
        description,
        source: isBank ? "transaction" : "splitwise",
        refId: contribution.refId,
        paymentMethod,
        isRefund,
        isPaired: Boolean(pair),
        pairPaidMinor: pair ? pair.paidMinor : null,
        categoryId,
        categoryName,
        amountMinor: contribution.amountMinor,
        bucketId: targetBucket.id,
        bucketLabel: targetBucket.name,
        bucketKind: targetBucket.kind
      };

      // When the card bucket uses the Visa statement total (cash-flow basis),
      // current-month credit purchases accrue toward next month's statement and
      // are surfaced separately without double-counting into Observed.
      if (targetBucket.kind === "card_pool" && usesStatementBasis) {
        targetBucket.accruingCardMinor += contribution.amountMinor;
        targetBucket.accruingCardCount += 1;
        accruingCardMovements.push(movement);
        continue;
      }

      targetBucket.observedMinor += contribution.amountMinor;
      targetBucket.movementCount += 1;
      movements.push(movement);
    }

    for (const unbudgeted of pendingUnbudgetedBuckets.values()) {
      if (unbudgeted.movementCount > 0 || unbudgeted.observedMinor !== 0) {
        registerBucket(unbudgeted);
      }
    }

    if (unplannedBucket.movementCount > 0 || unplannedBucket.observedMinor !== 0) {
      registerBucket(unplannedBucket);
    }

    // Recompute exact deltaMinor on every bucket.
    for (const bucket of buckets) {
      bucket.deltaMinor = bucket.observedMinor - bucket.plannedMinor;
    }

    // Sort buckets so the biggest positive overruns surface first (making "why am I over plan?" immediate).
    buckets.sort((a, b) => {
      const aOver = a.deltaMinor > 0 ? 1 : 0;
      const bOver = b.deltaMinor > 0 ? 1 : 0;
      if (aOver !== bOver) return bOver - aOver;
      if (aOver === 1) return b.deltaMinor - a.deltaMinor || b.observedMinor - a.observedMinor;
      return b.plannedMinor - a.plannedMinor || a.name.localeCompare(b.name, "es");
    });

    // Default movement order: newest first (UI can switch to largest first).
    const sortMovementsDefault = (a: PlanBreakdownMovement, b: PlanBreakdownMovement) =>
      b.date.localeCompare(a.date) ||
      Math.abs(b.amountMinor) - Math.abs(a.amountMinor) ||
      a.key.localeCompare(b.key);
    movements.sort(sortMovementsDefault);
    accruingCardMovements.sort(sortMovementsDefault);

    const pendingBuckets = buckets.filter(
      (b) => (b.kind === "manual" || b.kind === "automatic") && !b.isPaid && b.observedMinor === 0 && b.plannedMinor > 0
    );
    const pendingPlannedMinor = pendingBuckets.reduce((sum, b) => sum + b.plannedMinor, 0);

    const hasPlan = comparison.plannedMinor !== null;
    const plannedTotalMinor = comparison.plannedMinor ?? 0;
    const observedTotalMinor = buckets.reduce((sum, b) => sum + b.observedMinor, 0);
    const varianceMinor = hasPlan ? observedTotalMinor - plannedTotalMinor : null;
    const status: PlanComparisonStatus =
      varianceMinor === null
        ? "no-plan"
        : varianceMinor > 0
          ? "over"
          : varianceMinor === 0
            ? "on-plan"
            : "under";
    const scale = Math.max(plannedTotalMinor, observedTotalMinor);
    const plannedPercent = hasPlan ? percentOf(plannedTotalMinor, scale) : 0;
    const observedPercent = hasPlan
      ? percentOf(observedTotalMinor, scale)
      : observedTotalMinor > 0
        ? 100
        : 0;

    return {
      currency,
      hasPlan,
      plannedTotalMinor,
      observedTotalMinor,
      varianceMinor,
      status,
      plannedPercent,
      observedPercent,
      pendingPlannedMinor,
      pendingCount: pendingBuckets.length,
      unplannedObservedMinor: unplannedBucket.observedMinor,
      unplannedCount: unplannedBucket.movementCount,
      buckets,
      movements,
      accruingCardMovements
    };
  });
}
