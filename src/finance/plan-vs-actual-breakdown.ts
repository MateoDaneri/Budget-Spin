import type { Transaction } from "@/src/db/repository";
import type { SavedSplitwiseExpense } from "@/src/splitwise/store";
import type { ActualMonth } from "./actual-spending";
import {
  deductCardBilledCommitments,
  type BudgetedCommitment,
  type CommitmentMonthRow,
  type CommitmentRowStatus
} from "./commitments";
import { addMonths, dateOnly, monthBounds, parseDateOnly } from "./dates";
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

export type CardBillingCycleWindow = {
  /** Inclusive YYYY-MM-DD start of the credit-card billing cycle for this month. */
  startDate: string;
  /** Inclusive YYYY-MM-DD end of the credit-card billing cycle (closing date if closed, else month end). */
  endDate: string;
  /** True when at least one Visa statement closing date anchors this month's cycle. */
  isCycleAligned: boolean;
  /** True when a Visa statement closing this month's cycle has been ingested. */
  isClosed: boolean;
  /** Date this month's card cycle closed (YYYY-MM-DD), if closed. */
  closedOn: string | null;
  /** Date the previous card cycle closed (YYYY-MM-DD), if known. */
  lastClosedOn: string | null;
  /** Previous spending month (YYYY-MM). */
  previousCycleMonth: string;
  /** True when `startDate` extends into the previous calendar month. */
  needsPrevMonth: boolean;
  /** True when `endDate` extends into the next calendar month. */
  needsNextMonth: boolean;
  closingStatement: CardStatementSummary | null;
  previousStatement: CardStatementSummary | null;
};

export type CardBillingCycleInfo = {
  startDate: string;
  endDate: string;
  isCycleAligned: boolean;
  isClosed: boolean;
  closedOn: string | null;
  lastClosedOn: string | null;
  previousCycleMonth: string;
  /** Printed Visa statement total for THIS month's closed cycle (informational reference; never added to Observed). */
  statementTotalMinor: number | null;
  statementDueDate: string | null;
  /** Printed Visa statement total for the PREVIOUS closed cycle (informational reference while this cycle is open). */
  previousStatementTotalMinor: number | null;
  previousStatementDueDate: string | null;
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
  /** Credit-card billing cycle window & closing metadata (present on `card_pool` buckets). */
  cardCycle: CardBillingCycleInfo | null;
  /** Card estimate + card-billed subscriptions grouped inside a credit card bucket. */
  subItems: PlanBreakdownSubItem[];
};

export type PlanBreakdownMovement = {
  key: string;
  date: string;
  description: string;
  source: "transaction" | "splitwise";
  refId: number;
  paymentMethod: "credit" | "debit" | "transfer" | "splitwise" | null;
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
  /** Card closing-cycle info for this currency when a card payment commitment exists. */
  cardCycle: CardBillingCycleInfo | null;
  /** Unpaid non-card manual/automatic planned commitments still expected in this month. */
  pendingPlannedMinor: number;
  pendingCount: number;
  unplannedObservedMinor: number;
  unplannedCount: number;
  buckets: PlanBreakdownBucket[];
  movements: PlanBreakdownMovement[];
};

export type BuildPlanVsActualBreakdownInput = {
  month: string;
  budgetedCommitments: readonly BudgetedCommitment[];
  cardBilledIds: ReadonlySet<number>;
  commitmentRows: readonly CommitmentMonthRow[];
  actual: ActualMonth;
  /** Adjacent calendar months' `calculateActualMonth()` outputs when card closing cycle crosses month boundaries. */
  prevMonthActual?: ActualMonth;
  nextMonthActual?: ActualMonth;
  transactions: readonly Transaction[];
  shared: readonly SavedSplitwiseExpense[];
  categories: ReadonlyArray<{ id: number; name: string }>;
  cardStatements?: readonly CardStatementSummary[];
};

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function percentOf(part: number, whole: number): number {
  if (whole <= 0 || part <= 0) return 0;
  return Math.min(100, Math.max(1, Math.round((part * 100) / whole)));
}

function nextCalendarDay(isoDate: string): string {
  const date = parseDateOnly(isoDate);
  date.setUTCDate(date.getUTCDate() + 1);
  return dateOnly(date);
}

function statementAmountForCurrency(
  statement: CardStatementSummary | null,
  currency: string
): number | null {
  if (!statement) return null;
  if (currency === "UYU") return statement.totalUyuMinor;
  if (currency === "USD") return statement.totalUsdMinor;
  return null;
}

/**
 * Maps a statement's closing date (`issuedOn`) to the spending month whose
 * ~30-day cycle it closes:
 *   - Closing on day 1..15 (e.g. 2026-12-03) -> closes the previous month (2026-11).
 *   - Closing on day 16..31 (e.g. 2026-12-25) -> closes the same month (2026-12).
 */
function closedSpendingMonth(issuedOn: string): string {
  const issuedMonth = issuedOn.slice(0, 7);
  const issuedDay = Number(issuedOn.slice(8, 10));
  return issuedDay <= 15 ? addMonths(issuedMonth, -1) : issuedMonth;
}

/**
 * Resolves the exact credit-card billing cycle `[startDate, endDate]` for `month`
 * from ingested Visa statement closing dates (`issuedOn`).
 *
 * Partition invariant: for any subset of ingested statements, every credit-card
 * purchase date falls into exactly one month (zero overlap, zero gaps):
 *   - If previous month's closing exists (e.g. 2026-12-03 closed Nov), this month
 *     starts the next day (2026-12-04); otherwise it starts on `${month}-01`.
 *   - If this month's closing exists (e.g. 2026-12-03 closed Nov), this month ends
 *     on that closing date; otherwise it stays open through the end of `month`.
 */
export function resolveCardBillingCycle(
  month: string,
  cardStatements: readonly CardStatementSummary[] = []
): CardBillingCycleWindow {
  const monthStart = `${month}-01`;
  const monthEnd = dateOnly(monthBounds(month).end);
  const previousCycleMonth = addMonths(month, -1);

  const validStatements = cardStatements
    .filter((s): s is CardStatementSummary & { issuedOn: string } =>
      typeof s.issuedOn === "string" && ISO_DATE_RE.test(s.issuedOn)
    )
    .sort((a, b) => b.issuedOn.localeCompare(a.issuedOn) || b.dueDate.localeCompare(a.dueDate));

  const closingStatement =
    validStatements.find((s) => closedSpendingMonth(s.issuedOn) === month) ?? null;
  const previousStatement =
    validStatements.find((s) => closedSpendingMonth(s.issuedOn) === previousCycleMonth) ?? null;

  const candidateStart = previousStatement ? nextCalendarDay(previousStatement.issuedOn) : monthStart;
  const candidateEnd = closingStatement ? closingStatement.issuedOn : monthEnd;

  if (candidateStart > candidateEnd) {
    return {
      startDate: monthStart,
      endDate: monthEnd,
      isCycleAligned: false,
      isClosed: false,
      closedOn: null,
      lastClosedOn: null,
      previousCycleMonth,
      needsPrevMonth: false,
      needsNextMonth: false,
      closingStatement: null,
      previousStatement: null
    };
  }

  const isCycleAligned = Boolean(closingStatement || previousStatement);

  return {
    startDate: candidateStart,
    endDate: candidateEnd,
    isCycleAligned,
    isClosed: Boolean(closingStatement),
    closedOn: closingStatement?.issuedOn ?? null,
    lastClosedOn: previousStatement?.issuedOn ?? null,
    previousCycleMonth,
    needsPrevMonth: candidateStart < monthStart,
    needsNextMonth: candidateEnd > monthEnd,
    closingStatement,
    previousStatement
  };
}

/**
 * Reconciles Planned vs Observed spending per currency into mutually exclusive
 * buckets so every planned commitment and every observed contribution is
 * accounted for exactly once:
 *   - sum(bucket.plannedMinor)  === plannedTotalMinor
 *   - sum(bucket.observedMinor) === observedTotalMinor
 *   - sum(bucket.deltaMinor)    === observedTotalMinor - plannedTotalMinor
 *
 * When a currency has an active budgeted credit-card payment commitment and Visa
 * statement closing dates (`issuedOn`) exist, credit-card purchases are windowed
 * by the card's real billing cycle `[startDate, endDate]` (regardless of when the
 * statement is paid). Non-card spending stays on the selected calendar month.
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
  const cycleWindow = resolveCardBillingCycle(input.month, input.cardStatements);
  const monthStart = `${input.month}-01`;
  const monthEnd = dateOnly(monthBounds(input.month).end);

  const rowByCommitmentId = new Map<number, CommitmentMonthRow>(
    input.commitmentRows.map((row) => [row.commitment.id, row])
  );
  const txnById = new Map<number, Transaction>(input.transactions.map((t) => [t.id, t]));
  const sharedById = new Map<number, SavedSplitwiseExpense>(input.shared.map((s) => [s.id, s]));
  const pairByBankId = new Map(
    [
      ...(input.prevMonthActual?.pairs ?? []),
      ...input.actual.pairs,
      ...(input.nextMonthActual?.pairs ?? [])
    ].map((p) => [p.bankId, p])
  );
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

    const cardBilledTxnIds = new Set<number>();
    const cardCycle: CardBillingCycleInfo | null = hasCardPool
      ? {
          startDate: cycleWindow.startDate,
          endDate: cycleWindow.endDate,
          isCycleAligned: cycleWindow.isCycleAligned,
          isClosed: cycleWindow.isClosed,
          closedOn: cycleWindow.closedOn,
          lastClosedOn: cycleWindow.lastClosedOn,
          previousCycleMonth: cycleWindow.previousCycleMonth,
          statementTotalMinor: statementAmountForCurrency(cycleWindow.closingStatement, currency),
          statementDueDate: cycleWindow.closingStatement?.dueDate ?? null,
          previousStatementTotalMinor: statementAmountForCurrency(cycleWindow.previousStatement, currency),
          previousStatementDueDate: cycleWindow.previousStatement?.dueDate ?? null
        }
      : null;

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
      const startMd = cycleWindow.startDate.slice(5, 10);
      const endMd = cycleWindow.endDate.slice(5, 10);
      const cardSubtitle =
        cycleWindow.isCycleAligned && cycleWindow.isClosed && cycleWindow.closedOn
          ? `Card cycle ${startMd} – ${endMd} · closed ${cycleWindow.closedOn}${subsNote}`
          : cycleWindow.isCycleAligned && cycleWindow.lastClosedOn
            ? `Card cycle ${startMd} – open · last closed ${cycleWindow.lastClosedOn}${subsNote}`
            : `Card purchases this month vs estimate${subsNote}`;

      registerBucket({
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
        observedMinor: 0,
        deltaMinor: -cardPlannedMinor,
        movementCount: 0,
        cardCycle,
        subItems
      });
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
        cardCycle: null,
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
        cardCycle: null,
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
      cardCycle: null,
      subItems: []
    };

    const movements: PlanBreakdownMovement[] = [];
    const seenKeys = new Set<string>();

    const recordMovement = (
      contribution: ActualMonth["contributions"][number],
      targetBucket: PlanBreakdownBucket
    ) => {
      const key = `${contribution.source}-${contribution.refId}`;
      if (seenKeys.has(key)) return;
      seenKeys.add(key);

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

      targetBucket.observedMinor += contribution.amountMinor;
      targetBucket.movementCount += 1;

      movements.push({
        key,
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
      });
    };

    for (const contribution of input.actual.contributions) {
      if (contribution.currency !== currency) continue;

      const isBank = contribution.source === "bank";
      const txn = isBank ? txnById.get(contribution.refId) : undefined;
      const sw = !isBank ? sharedById.get(contribution.refId) : undefined;
      const paymentMethod: PlanBreakdownMovement["paymentMethod"] = isBank
        ? txn?.kind === "transfer_out"
          ? "transfer"
          : (txn?.paymentMethod ?? null)
        : "splitwise";
      const categoryId = isBank ? (txn?.categoryId ?? null) : (sw?.categoryId ?? null);

      // Mutually exclusive attribution priority:
      // 1. Linked non-card budgeted manual obligation
      // 2. Matched non-card budgeted automatic subscription
      // 3. Linked/matched not_budgeted commitment (shown by name instead of anonymous Unplanned)
      // 4. Credit card pool (windowed by real closing cycle when statement closing dates exist)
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
        // When the card cycle is aligned to statement closing dates, exclude credit
        // purchases outside [startDate, endDate] (they belong to the adjacent cycle).
        if (
          cycleWindow.isCycleAligned &&
          (contribution.date < cycleWindow.startDate || contribution.date > cycleWindow.endDate)
        ) {
          continue;
        }
        targetBucket = bucketById.get("card");
      } else if (categoryId !== null && budgetBucketByCategoryId.has(categoryId)) {
        targetBucket = bucketById.get(budgetBucketByCategoryId.get(categoryId)!);
      }

      if (!targetBucket) {
        targetBucket = unplannedBucket;
      }

      recordMovement(contribution, targetBucket);
    }

    // Pull cross-month credit-card purchases that fall inside this month's billing cycle
    // (e.g. Dec 1..3 credit purchases when November's cycle closed on 2026-12-03).
    const cardBucket = bucketById.get("card");
    if (cardBucket && cycleWindow.isCycleAligned) {
      const adjacentSources: ActualMonth[] = [];
      if (cycleWindow.needsPrevMonth && input.prevMonthActual) {
        adjacentSources.push(input.prevMonthActual);
      }
      if (cycleWindow.needsNextMonth && input.nextMonthActual) {
        adjacentSources.push(input.nextMonthActual);
      }
      for (const adj of adjacentSources) {
        for (const contribution of adj.contributions) {
          if (contribution.currency !== currency) continue;
          if (contribution.source !== "bank") continue;
          if (contribution.date >= monthStart && contribution.date <= monthEnd) continue;
          if (contribution.date < cycleWindow.startDate || contribution.date > cycleWindow.endDate) continue;
          const txn = txnById.get(contribution.refId);
          if (txn?.paymentMethod !== "credit") continue;
          recordMovement(contribution, cardBucket);
        }
      }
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
    movements.sort(
      (a, b) =>
        b.date.localeCompare(a.date) ||
        Math.abs(b.amountMinor) - Math.abs(a.amountMinor) ||
        a.key.localeCompare(b.key)
    );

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
      cardCycle,
      pendingPlannedMinor,
      pendingCount: pendingBuckets.length,
      unplannedObservedMinor: unplannedBucket.observedMinor,
      unplannedCount: unplannedBucket.movementCount,
      buckets,
      movements
    };
  });
}
