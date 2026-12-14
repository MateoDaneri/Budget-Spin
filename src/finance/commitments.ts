import type { CustomRecurrenceAnchor, CustomRecurrenceUnit, Frequency, Transaction } from "@/src/db/repository";
import type { SavedSplitwiseExpense } from "@/src/splitwise/store";
import type { ActualMonth } from "./actual-spending";
import { dateOnly, monthBounds, parseMonthKey, trailingMonths } from "./dates";
import { merchantKey } from "./merchant-key";
import { identityText } from "./payment-profiles";
import { countOccurrencesInMonth, listOccurrences } from "./recurrence";

export type PaymentMode = "manual" | "automatic" | "budget_only";
export type BudgetRole = "committed" | "optional" | "not_budgeted";
export type CommitmentRuleStatus = "confirmed" | "provisional";
export type CommitmentLinkSource = "profile" | "receipt";

export type CommitmentRule =
  | { kind: "merchant"; value: string; bank: ""; currencyCode: string }
  | { kind: "transfer"; value: string; bank: string; currencyCode: string }
  | { kind: "merchant_prefix"; value: string; bank: ""; currencyCode: string }
  | { kind: "bill_payment"; value: string; bank: ""; currencyCode: string; amountMinor: number }
  | { kind: "transfer_amount"; value: ""; bank: ""; currencyCode: string; amountMinor: number };

export type CommitmentRuleSet = {
  id: number;
  commitmentId: number;
  name: string;
  status: CommitmentRuleStatus;
  isActive: boolean;
  rules: CommitmentRule[];
  legacyProfileId?: number | null;
};

export type Commitment = {
  id: number;
  userId: string;
  name: string;
  paymentMode: PaymentMode;
  budgetRole: BudgetRole;
  categoryId: number;
  categoryName: string;
  groupId: number;
  groupName: string;
  currencyCode: string | null;
  amountMinor: number | null;
  fxRateToBase: number | null;
  frequency: Frequency;
  customInterval: number | null;
  customUnit: CustomRecurrenceUnit | null;
  customAnchor: CustomRecurrenceAnchor | null;
  customDayOfMonth: number | null;
  customDayOfWeek: number | null;
  dueDay: number | null;
  startDate: string;
  endDate: string | null;
  isActive: boolean;
  legacyBillId: number | null;
  legacyExpenseId: number | null;
  createdAt: string;
  updatedAt: string;
};

export type CommitmentCycle = {
  commitmentId: number;
  month: string;
  paidAt: string;
};

export type CommitmentPaymentLink = {
  commitmentId: number;
  month: string;
  transactionId: number;
  linkSource: CommitmentLinkSource;
  ruleId: number | null;
  linkedAt: string;
};

export type DetectedCandidate = {
  transaction: Transaction;
  ruleId: number;
  ruleStatus: CommitmentRuleStatus;
  ambiguous: boolean;
  canSettle: boolean;
};

export type CommitmentRowStatus =
  | "paid"
  | "pending"
  | "overdue"
  | "charged"
  | "price_changed"
  | "expected"
  | "missed"
  | "on_track"
  | "over_budget";

export type CommitmentMonthRow = {
  commitment: Commitment;
  month: string;
  occurrences: number;
  expectedAmountMinor: number | null;
  status: CommitmentRowStatus;
  // Manual obligation fields
  paidAt: string | null;
  link: CommitmentPaymentLink | null;
  linkedTransaction: Transaction | null;
  linkedDiscarded: boolean;
  detectedCandidates: DetectedCandidate[];
  // Automatic subscription & budget_only observed fields
  observedTransactions: Transaction[];
  observedAmountMinor: number;
  priceDeltaMinor: number | null;
  budgetUsedPercent: number | null;
};

export type CommitmentHistoryEntry = {
  month: string;
  amountMinor: number | null;
  paid: boolean;
  priceDeltaMinor: number | null;
};

/**
 * Only exact merchant descriptors (non-empty >= 3 chars, empty bank) and transfers
 * with both a 3-4 digit destination AND a non-empty bank name can settle a manual obligation.
 */
export function isStrictSettlementRule(rule: CommitmentRule): boolean {
  if (rule.kind === "merchant") {
    return rule.bank.trim() === "" && rule.value.trim().length >= 3;
  }
  if (rule.kind === "transfer") {
    return /^\d{3,4}$/.test(rule.value.trim()) && rule.bank.trim().length >= 1;
  }
  return false;
}

export function isStrictSettlementRuleSet(ruleSet: Pick<CommitmentRuleSet, "rules">): boolean {
  return ruleSet.rules.length > 0 && ruleSet.rules.every(isStrictSettlementRule);
}

export function validateCommitmentRules(
  rules: CommitmentRule[],
  options: { strictOnly?: boolean } = {}
): CommitmentRule[] {
  if (!Array.isArray(rules) || rules.length < 1 || rules.length > 8) {
    throw new Error("Invalid commitment rules.");
  }

  const cleaned: CommitmentRule[] = rules.map((rule) => {
    if (!rule || typeof rule !== "object" || typeof rule.currencyCode !== "string") {
      throw new Error("Invalid commitment rule.");
    }
    const currencyCode = rule.currencyCode.trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(currencyCode)) {
      throw new Error("Invalid currency.");
    }

    switch (rule.kind) {
      case "merchant": {
        if (typeof rule.value !== "string" || typeof rule.bank !== "string") {
          throw new Error("Invalid merchant rule.");
        }
        const value = rule.value.trim();
        const bank = rule.bank.trim();
        if (value.length < 3 || value.length > 120 || bank !== "") {
          throw new Error("Invalid merchant rule.");
        }
        return { kind: "merchant", value, bank: "", currencyCode };
      }
      case "transfer": {
        if (typeof rule.value !== "string" || typeof rule.bank !== "string") {
          throw new Error("Invalid transfer rule.");
        }
        const value = rule.value.trim();
        const bank = rule.bank.trim();
        if (!/^\d{3,4}$/.test(value) || bank.length > 60) {
          throw new Error("Invalid transfer destination.");
        }
        if (options.strictOnly && bank.length === 0) {
          throw new Error("Strict transfer rule requires a bank.");
        }
        return { kind: "transfer", value, bank, currencyCode };
      }
      case "merchant_prefix": {
        if (typeof rule.value !== "string" || typeof rule.bank !== "string") {
          throw new Error("Invalid merchant prefix rule.");
        }
        const value = rule.value.trim();
        const bank = rule.bank.trim();
        if (value.length < 3 || value.length > 120 || bank !== "") {
          throw new Error("Invalid merchant prefix rule.");
        }
        return { kind: "merchant_prefix", value, bank: "", currencyCode };
      }
      case "bill_payment": {
        if (typeof rule.value !== "string" || typeof rule.bank !== "string") {
          throw new Error("Invalid bill payment rule.");
        }
        const value = rule.value.trim();
        const bank = rule.bank.trim();
        if (
          value.length < 1 ||
          value.length > 120 ||
          bank !== "" ||
          typeof rule.amountMinor !== "number" ||
          !Number.isSafeInteger(rule.amountMinor) ||
          rule.amountMinor <= 0
        ) {
          throw new Error("Invalid bill payment rule.");
        }
        return { kind: "bill_payment", value, bank: "", currencyCode, amountMinor: rule.amountMinor };
      }
      case "transfer_amount": {
        if (typeof rule.value !== "string" || typeof rule.bank !== "string") {
          throw new Error("Invalid transfer amount rule.");
        }
        if (
          rule.value.trim() !== "" ||
          rule.bank.trim() !== "" ||
          typeof rule.amountMinor !== "number" ||
          !Number.isSafeInteger(rule.amountMinor) ||
          rule.amountMinor <= 0
        ) {
          throw new Error("Invalid transfer amount rule.");
        }
        return { kind: "transfer_amount", value: "", bank: "", currencyCode, amountMinor: rule.amountMinor };
      }
      default:
        throw new Error("Invalid rule kind.");
    }
  });

  if (options.strictOnly && !cleaned.every(isStrictSettlementRule)) {
    throw new Error("Only strict settlement rules are allowed.");
  }

  const keys = cleaned.map((r) => {
    const amt = "amountMinor" in r ? String(r.amountMinor) : "";
    return `${r.kind}:${identityText(r.value)}:${identityText(r.bank)}:${r.currencyCode}:${amt}`;
  });
  if (new Set(keys).size !== keys.length) {
    throw new Error("Duplicate commitment rules.");
  }

  return cleaned;
}

function isEligibleTransaction(txn: Transaction, ownDestinations: ReadonlySet<string>): boolean {
  if (txn.status === "discarded" || txn.isRefund || txn.kind === "transfer_in" || txn.amountMinor <= 0) {
    return false;
  }
  if (txn.kind === "transfer_out" && txn.counterpartyLast4 && ownDestinations.has(txn.counterpartyLast4)) {
    return false;
  }
  return true;
}

function matchesSingleStrictRule(rule: CommitmentRule, txn: Transaction): boolean {
  if (!isStrictSettlementRule(rule) || rule.currencyCode !== txn.currencyCode) {
    return false;
  }
  if (rule.kind === "transfer") {
    return (
      txn.kind === "transfer_out" &&
      txn.counterpartyLast4 === rule.value &&
      identityText(txn.counterpartyBank ?? "") === identityText(rule.bank)
    );
  }
  if (rule.kind === "merchant") {
    return txn.kind === "purchase" && !txn.isBillPayment && identityText(txn.description) === identityText(rule.value);
  }
  return false;
}

function matchesSingleObservationalRule(rule: CommitmentRule, txn: Transaction): boolean {
  if (rule.currencyCode !== txn.currencyCode) {
    return false;
  }
  switch (rule.kind) {
    case "merchant":
      return txn.kind === "purchase" && !txn.isBillPayment && identityText(txn.description) === identityText(rule.value);
    case "merchant_prefix": {
      if (txn.kind !== "purchase" || txn.isBillPayment) return false;
      const txnKey = merchantKey(txn.description);
      const targetKey = merchantKey(rule.value) ?? identityText(rule.value);
      return txnKey !== null && txnKey === targetKey;
    }
    case "transfer":
      return (
        txn.kind === "transfer_out" &&
        txn.counterpartyLast4 === rule.value &&
        (rule.bank.trim() === "" || identityText(txn.counterpartyBank ?? "") === identityText(rule.bank))
      );
    case "transfer_amount":
      return txn.kind === "transfer_out" && txn.amountMinor === rule.amountMinor;
    case "bill_payment": {
      if (txn.kind !== "purchase" || !txn.isBillPayment || txn.amountMinor !== rule.amountMinor) {
        return false;
      }
      const txnNet = merchantKey(txn.description) ?? identityText(txn.description);
      const targetNet = merchantKey(rule.value) ?? identityText(rule.value);
      return txnNet === targetNet;
    }
  }
}

export function matchesStrictRule(
  ruleSet: Pick<CommitmentRuleSet, "isActive" | "rules">,
  txn: Transaction,
  ownDestinations: ReadonlySet<string>
): boolean {
  if (!ruleSet.isActive || !isEligibleTransaction(txn, ownDestinations)) {
    return false;
  }
  return ruleSet.rules.some((rule) => matchesSingleStrictRule(rule, txn));
}

export function matchesObservationalRule(
  ruleSet: Pick<CommitmentRuleSet, "isActive" | "rules">,
  txn: Transaction,
  ownDestinations: ReadonlySet<string>
): boolean {
  if (!ruleSet.isActive || !isEligibleTransaction(txn, ownDestinations)) {
    return false;
  }
  return ruleSet.rules.some((rule) => matchesSingleObservationalRule(rule, txn));
}

export function categorySpendKey(categoryId: number, currencyCode: string): string {
  return `${categoryId}:${currencyCode}`;
}

/**
 * Computes per-(categoryId, currency) observed spend from `calculateActualMonth().contributions`,
 * so refunds subtract and Splitwise pairs count only the owner's owed share.
 */
export function categorySpendFromContributions(
  actual: Pick<ActualMonth, "contributions">,
  transactions: ReadonlyArray<Pick<Transaction, "id" | "categoryId">>,
  sharedExpenses: ReadonlyArray<Pick<SavedSplitwiseExpense, "id" | "categoryId">>
): Map<string, number> {
  const txnCategory = new Map<number, number | null>(transactions.map((t) => [t.id, t.categoryId]));
  const sharedCategory = new Map<number, number | null>(sharedExpenses.map((s) => [s.id, s.categoryId]));
  const totals = new Map<string, number>();

  for (const contribution of actual.contributions) {
    const categoryId =
      contribution.source === "bank"
        ? (txnCategory.get(contribution.refId) ?? null)
        : (sharedCategory.get(contribution.refId) ?? null);
    if (categoryId === null) continue;
    const key = categorySpendKey(categoryId, contribution.currency);
    totals.set(key, (totals.get(key) ?? 0) + contribution.amountMinor);
  }

  return totals;
}

function readCategorySpend(
  spend: ReadonlyMap<string, number> | Readonly<Record<string, number>> | undefined,
  categoryId: number,
  currencyCode: string | null
): number {
  if (!spend || !currencyCode) return 0;
  const key = categorySpendKey(categoryId, currencyCode);
  if (spend instanceof Map) {
    return spend.get(key) ?? 0;
  }
  return (spend as Readonly<Record<string, number>>)[key] ?? 0;
}

function dueDateForMonth(month: string, dueDay: number): string {
  const { year, monthIndex } = parseMonthKey(month);
  const lastDay = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
  return `${month}-${String(Math.min(dueDay, lastDay)).padStart(2, "0")}`;
}

export type CommitmentsForMonthInput = {
  month: string;
  today: string;
  commitments: readonly Commitment[];
  cycles: readonly CommitmentCycle[];
  rules: readonly CommitmentRuleSet[];
  links: readonly CommitmentPaymentLink[];
  transactions: readonly Transaction[];
  ownDestinations: ReadonlySet<string>;
  categorySpendByCurrency?: ReadonlyMap<string, number> | Readonly<Record<string, number>>;
};

export function commitmentsForMonth(input: CommitmentsForMonthInput): CommitmentMonthRow[] {
  const { month, today, commitments, cycles, rules, links, transactions, ownDestinations, categorySpendByCurrency } = input;
  const { start, end } = monthBounds(month);
  const monthStart = dateOnly(start);
  const monthEnd = dateOnly(end);

  const cycleByCommitment = new Map<number, CommitmentCycle>();
  for (const cycle of cycles) {
    if (cycle.month === month) {
      cycleByCommitment.set(cycle.commitmentId, cycle);
    }
  }

  const linkByCommitment = new Map<number, CommitmentPaymentLink>();
  const linkedTransactionIds = new Set<number>();
  for (const link of links) {
    linkedTransactionIds.add(link.transactionId);
    if (link.month === month) {
      linkByCommitment.set(link.commitmentId, link);
    }
  }

  const activeRulesByCommitment = new Map<number, CommitmentRuleSet[]>();
  for (const ruleSet of rules) {
    if (!ruleSet.isActive) continue;
    const list = activeRulesByCommitment.get(ruleSet.commitmentId) ?? [];
    list.push(ruleSet);
    activeRulesByCommitment.set(ruleSet.commitmentId, list);
  }

  const activeManualIds = new Set(
    commitments.filter((c) => c.isActive && c.paymentMode === "manual").map((c) => c.id)
  );
  const activeManualRuleSets = rules.filter((r) => r.isActive && activeManualIds.has(r.commitmentId));

  const txnById = new Map<number, Transaction>(transactions.map((t) => [t.id, t]));
  const monthTransactions = transactions.filter((t) => t.txnDate.slice(0, 7) === month);

  const rows: CommitmentMonthRow[] = [];

  for (const commitment of commitments) {
    const occDates = commitment.isActive ? listOccurrences(commitment, monthStart, monthEnd) : [];
    const occurrences = occDates.length;
    const cycle = cycleByCommitment.get(commitment.id) ?? null;
    const hasCycleInMonth = cycle !== null;

    if (!((commitment.isActive && occurrences > 0) || hasCycleInMonth)) {
      continue;
    }

    const commitmentRules = activeRulesByCommitment.get(commitment.id) ?? [];
    const expectedAmountMinor =
      commitment.amountMinor !== null
        ? commitment.amountMinor * (occurrences > 0 ? occurrences : 1)
        : null;

    if (commitment.paymentMode === "manual") {
      const paidAt = cycle?.paidAt ?? null;
      const link = linkByCommitment.get(commitment.id) ?? null;
      const linkedTransaction = link ? (txnById.get(link.transactionId) ?? null) : null;
      const linkedDiscarded = linkedTransaction !== null && linkedTransaction.status === "discarded";

      const detectedCandidates: DetectedCandidate[] = [];
      if (!link && commitmentRules.length > 0) {
        for (const txn of monthTransactions) {
          if (linkedTransactionIds.has(txn.id)) continue;
          const strictMatch = commitmentRules.find(
            (rs) => rs.status === "confirmed" && matchesStrictRule(rs, txn, ownDestinations)
          );
          const obsMatch =
            strictMatch ?? commitmentRules.find((rs) => matchesObservationalRule(rs, txn, ownDestinations));
          if (!obsMatch) continue;

          const ambiguous = activeManualRuleSets.some(
            (other) =>
              other.commitmentId !== commitment.id &&
              matchesObservationalRule(other, txn, ownDestinations)
          );
          const canSettle = Boolean(strictMatch) && !ambiguous;
          detectedCandidates.push({
            transaction: txn,
            ruleId: obsMatch.id,
            ruleStatus: obsMatch.status,
            ambiguous,
            canSettle
          });
        }
      }

      let status: CommitmentRowStatus;
      if (paidAt !== null) {
        status = "paid";
      } else if (commitment.dueDay !== null && today > dueDateForMonth(month, commitment.dueDay)) {
        status = "overdue";
      } else {
        status = "pending";
      }

      rows.push({
        commitment,
        month,
        occurrences,
        expectedAmountMinor,
        status,
        paidAt,
        link,
        linkedTransaction,
        linkedDiscarded,
        detectedCandidates,
        observedTransactions: [],
        observedAmountMinor: linkedTransaction && !linkedDiscarded ? linkedTransaction.amountMinor : 0,
        priceDeltaMinor:
          linkedTransaction && !linkedDiscarded && expectedAmountMinor !== null && linkedTransaction.currencyCode === commitment.currencyCode
            ? linkedTransaction.amountMinor - expectedAmountMinor
            : null,
        budgetUsedPercent: null
      });
      continue;
    }

    if (commitment.paymentMode === "automatic") {
      const observedTransactions =
        commitment.currencyCode === null || commitmentRules.length === 0
          ? []
          : monthTransactions.filter(
              (txn) =>
                txn.currencyCode === commitment.currencyCode &&
                commitmentRules.some((rs) => matchesObservationalRule(rs, txn, ownDestinations))
            );
      const observedAmountMinor = observedTransactions.reduce((sum, txn) => sum + txn.amountMinor, 0);
      const priceDeltaMinor =
        observedTransactions.length > 0 && expectedAmountMinor !== null
          ? observedAmountMinor - expectedAmountMinor
          : null;

      let status: CommitmentRowStatus;
      if (observedTransactions.length > 0) {
        status = priceDeltaMinor !== null && priceDeltaMinor !== 0 ? "price_changed" : "charged";
      } else {
        const lastExpectedDate = occDates[occDates.length - 1] ?? monthEnd;
        const todayMonth = today.slice(0, 7);
        status = month < todayMonth || (month === todayMonth && today > lastExpectedDate) ? "missed" : "expected";
      }

      rows.push({
        commitment,
        month,
        occurrences,
        expectedAmountMinor,
        status,
        paidAt: null,
        link: null,
        linkedTransaction: null,
        linkedDiscarded: false,
        detectedCandidates: [],
        observedTransactions,
        observedAmountMinor,
        priceDeltaMinor,
        budgetUsedPercent: null
      });
      continue;
    }

    // budget_only
    const observedAmountMinor = readCategorySpend(categorySpendByCurrency, commitment.categoryId, commitment.currencyCode);
    const budgetUsedPercent =
      expectedAmountMinor !== null && expectedAmountMinor > 0
        ? Math.round((observedAmountMinor / expectedAmountMinor) * 100)
        : null;
    const status: CommitmentRowStatus =
      expectedAmountMinor !== null && observedAmountMinor > expectedAmountMinor ? "over_budget" : "on_track";

    rows.push({
      commitment,
      month,
      occurrences,
      expectedAmountMinor,
      status,
      paidAt: null,
      link: null,
      linkedTransaction: null,
      linkedDiscarded: false,
      detectedCandidates: [],
      observedTransactions: [],
      observedAmountMinor,
      priceDeltaMinor: expectedAmountMinor !== null ? observedAmountMinor - expectedAmountMinor : null,
      budgetUsedPercent
    });
  }

  return rows.sort(
    (a, b) =>
      (a.commitment.dueDay ?? 99) - (b.commitment.dueDay ?? 99) ||
      a.commitment.name.localeCompare(b.commitment.name, "es") ||
      a.commitment.id - b.commitment.id
  );
}

export type CommitmentHistoryInput = {
  cycles: readonly CommitmentCycle[];
  rules: readonly CommitmentRuleSet[];
  links: readonly CommitmentPaymentLink[];
  transactions: readonly Transaction[];
  ownDestinations: ReadonlySet<string>;
  categorySpendByMonth?: ReadonlyMap<string, ReadonlyMap<string, number>>;
};

export function commitmentHistory(
  commitment: Commitment,
  month: string,
  monthsCount: number,
  input: CommitmentHistoryInput
): CommitmentHistoryEntry[] {
  const months = trailingMonths(month, monthsCount);
  const commitmentRules = input.rules.filter((r) => r.commitmentId === commitment.id && r.isActive);
  const cycleSet = new Set(
    input.cycles.filter((c) => c.commitmentId === commitment.id).map((c) => c.month)
  );
  const linkByMonth = new Map<string, CommitmentPaymentLink>(
    input.links.filter((l) => l.commitmentId === commitment.id).map((l) => [l.month, l])
  );
  const txnById = new Map<number, Transaction>(input.transactions.map((t) => [t.id, t]));

  return months.map((m) => {
    const occ = countOccurrencesInMonth({ ...commitment, month: m });
    const expected = commitment.amountMinor !== null && occ > 0 ? commitment.amountMinor * occ : commitment.amountMinor;

    if (commitment.paymentMode === "manual") {
      const paid = cycleSet.has(m);
      const link = linkByMonth.get(m);
      const linkedTxn = link ? txnById.get(link.transactionId) : undefined;
      const validLinked = linkedTxn && linkedTxn.status !== "discarded" ? linkedTxn : undefined;
      const amountMinor = validLinked ? validLinked.amountMinor : paid ? expected : null;
      const priceDeltaMinor =
        validLinked && expected !== null && validLinked.currencyCode === commitment.currencyCode
          ? validLinked.amountMinor - expected
          : null;
      return { month: m, amountMinor, paid, priceDeltaMinor };
    }

    if (commitment.paymentMode === "automatic") {
      const observed =
        commitment.currencyCode === null || commitmentRules.length === 0
          ? []
          : input.transactions.filter(
              (txn) =>
                txn.txnDate.slice(0, 7) === m &&
                txn.currencyCode === commitment.currencyCode &&
                commitmentRules.some((rs) => matchesObservationalRule(rs, txn, input.ownDestinations))
            );
      const paid = observed.length > 0;
      const sum = observed.reduce((acc, txn) => acc + txn.amountMinor, 0);
      const amountMinor = paid ? sum : null;
      const priceDeltaMinor = paid && expected !== null ? sum - expected : null;
      return { month: m, amountMinor, paid, priceDeltaMinor };
    }

    // budget_only
    const spendMap = input.categorySpendByMonth?.get(m);
    const spend = readCategorySpend(spendMap, commitment.categoryId, commitment.currencyCode);
    const priceDeltaMinor = expected !== null ? spend - expected : null;
    return { month: m, amountMinor: spend, paid: false, priceDeltaMinor };
  });
}
