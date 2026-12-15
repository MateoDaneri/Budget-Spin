import { describe, expect, it } from "vitest";
import type { Transaction } from "@/src/db/repository";
import { calculateActualMonth } from "@/src/finance/actual-spending";
import {
  commitmentsForMonth,
  detectCardBilledCommitmentIds,
  type BudgetedCommitment,
  type Commitment,
  type CommitmentRuleSet
} from "@/src/finance/commitments";
import {
  buildPlanVsActualBreakdowns,
  resolveCardBillingCycle
} from "@/src/finance/plan-vs-actual-breakdown";
import type { SavedSplitwiseExpense } from "@/src/splitwise/store";

const MINOR_UNITS = new Map<string, number>([
  ["UYU", 2],
  ["USD", 2]
]);

function makeTxn(overrides: Partial<Transaction> & { id: number }): Transaction {
  return {
    userId: "user-1",
    txnDate: "2026-12-05",
    description: "MERCHANT",
    currencyCode: "UYU",
    amountMinor: 100_00,
    categoryId: 10,
    cardNetwork: "Visa",
    cardLast4: "1234",
    source: "itau_email",
    messageId: `msg-${overrides.id}`,
    rawExcerpt: null,
    status: "confirmed",
    kind: "purchase",
    paymentMethod: "credit",
    isBillPayment: false,
    isRefund: false,
    counterpartyBank: null,
    counterpartyLast4: null,
    createdAt: "2026-12-05T12:00:00.000Z",
    senderAuth: "pass",
    ...overrides
  };
}

function makeCommitment(overrides: Partial<Commitment> & { id: number; name: string }): Commitment {
  return {
    userId: "user-1",
    paymentMode: "manual",
    budgetRole: "committed",
    categoryId: 1,
    categoryName: "General",
    currencyCode: "UYU",
    amountMinor: 100_00,
    fxRateToBase: null,
    frequency: "monthly",
    customInterval: null,
    customUnit: null,
    customAnchor: null,
    customDayOfMonth: null,
    customDayOfWeek: null,
    dueDay: 10,
    startDate: "2026-01-01",
    endDate: null,
    isActive: true,
    isCardPayment: false,
    legacyBillId: null,
    legacyExpenseId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides
  };
}

function toBudgeted(c: Commitment): BudgetedCommitment {
  return {
    id: c.id,
    userId: c.userId,
    categoryId: c.categoryId,
    categoryName: c.categoryName,
    description: c.name,
    currencyCode: c.currencyCode!,
    amountMinor: c.amountMinor!,
    fxRateToBase: c.fxRateToBase,
    frequency: c.frequency,
    customInterval: c.customInterval,
    customUnit: c.customUnit,
    customAnchor: c.customAnchor,
    customDayOfMonth: c.customDayOfMonth,
    customDayOfWeek: c.customDayOfWeek,
    isOptional: c.budgetRole === "optional",
    startDate: c.startDate,
    endDate: c.endDate,
    isActive: c.isActive,
    isCardPayment: c.isCardPayment,
    matchKey: null
  };
}

describe("buildPlanVsActualBreakdowns", () => {
  it("reconciles Planned vs Observed 1:1 with card pool, card-billed subs, pending obligations, refunds, Splitwise pairs, and unplanned debit", () => {
    const month = "2026-12";
    const cardCommitment = makeCommitment({
      id: 1,
      name: "Crédito Itaú",
      paymentMode: "manual",
      amountMinor: 30_000_00,
      isCardPayment: true,
      categoryId: 2,
      categoryName: "Vida"
    });
    const parkingCommitment = makeCommitment({
      id: 2,
      name: "Estacionamiento",
      paymentMode: "manual",
      amountMinor: 3_900_00,
      categoryId: 3,
      categoryName: "Auto"
    });
    const crunchyCommitment = makeCommitment({
      id: 3,
      name: "Crunchyroll",
      paymentMode: "automatic",
      amountMinor: 99_00,
      categoryId: 4,
      categoryName: "Subscriptions"
    });

    const commitments = [cardCommitment, parkingCommitment, crunchyCommitment];
    const budgetedCommitments = commitments.map(toBudgeted);

    const rules: CommitmentRuleSet[] = [
      {
        id: 10,
        commitmentId: 3,
        name: "Crunchyroll rule",
        status: "confirmed",
        rules: [{ kind: "merchant", value: "CRUNCHYROLL", bank: "", currencyCode: "UYU" }],
        isActive: true,
        legacyProfileId: null
      }
    ];

    const transactions: Transaction[] = [
      // Card-billed auto sub
      makeTxn({ id: 101, description: "CRUNCHYROLL", amountMinor: 99_00, paymentMethod: "credit", categoryId: 4 }),
      // Credit card purchase paired with Splitwise (paid 10,000, user owes 5,000)
      makeTxn({ id: 102, txnDate: "2026-12-08", description: "SUPERMERCADO", amountMinor: 10_000_00, paymentMethod: "credit" }),
      // Credit card purchase
      makeTxn({ id: 103, txnDate: "2026-12-10", description: "ELECTRONICA", amountMinor: 28_000_00, paymentMethod: "credit" }),
      // Credit card refund (-1,000)
      makeTxn({ id: 104, txnDate: "2026-12-11", description: "ELECTRONICA REFUND", amountMinor: 1_000_00, paymentMethod: "credit", isRefund: true }),
      // Unplanned debit purchase
      makeTxn({ id: 105, txnDate: "2026-12-12", description: "PANADERIA DEBIT", amountMinor: 4_500_00, paymentMethod: "debit" })
    ];

    const shared: SavedSplitwiseExpense[] = [
      // Pairs with txn 102 -> bank contribution becomes owed (5,000)
      {
        id: 201,
        date: "2026-12-08",
        description: "SUPERMERCADO",
        currency: "UYU",
        total: "10000.00",
        paid: "10000.00",
        owed: "5000.00",
        payment: false,
        deleted: false,
        categoryId: 10,
        counterpartyId: null
      },
      // Friend-paid Splitwise share -> unplanned Splitwise contribution (+1,200)
      {
        id: 202,
        date: "2026-12-13",
        description: "CENA AMIGOS",
        currency: "UYU",
        total: "2400.00",
        paid: "0.00",
        owed: "1200.00",
        payment: false,
        deleted: false,
        categoryId: 10,
        counterpartyId: null
      }
    ];

    const ownDestinations = new Set<string>();
    const cardBilledIds = detectCardBilledCommitmentIds({
      commitments,
      rules,
      transactions,
      ownDestinations
    });
    expect(cardBilledIds.has(3)).toBe(true);

    const actual = calculateActualMonth(month, transactions, shared, MINOR_UNITS);
    const commitmentRows = commitmentsForMonth({
      month,
      today: "2026-12-14",
      commitments,
      cycles: [],
      rules,
      links: [],
      transactions,
      ownDestinations
    });

    const breakdowns = buildPlanVsActualBreakdowns({
      month,
      budgetedCommitments,
      cardBilledIds,
      commitmentRows,
      actual,
      transactions,
      shared,
      categories: [
        { id: 4, name: "Subscriptions" },
        { id: 10, name: "Other" }
      ]
    });

    expect(breakdowns).toHaveLength(1);
    const uyu = breakdowns[0];
    expect(uyu.currency).toBe("UYU");

    // Planned = max(30,000, 99) + 3,900 = 33,900.00 (zero double-counting of Crunchyroll)
    expect(uyu.plannedTotalMinor).toBe(33_900_00);
    // Observed = 99 + 5,000 (paired) + 28,000 - 1,000 (refund) + 4,500 (debit) + 1,200 (splitwise) = 37,799.00
    expect(uyu.observedTotalMinor).toBe(37_799_00);
    expect(uyu.varianceMinor).toBe(3_899_00);
    expect(uyu.status).toBe("over");

    // Exact mathematical reconciliation across all buckets:
    const sumPlanned = uyu.buckets.reduce((s, b) => s + b.plannedMinor, 0);
    const sumObserved = uyu.buckets.reduce((s, b) => s + b.observedMinor, 0);
    const sumDelta = uyu.buckets.reduce((s, b) => s + b.deltaMinor, 0);
    expect(sumPlanned).toBe(uyu.plannedTotalMinor);
    expect(sumObserved).toBe(uyu.observedTotalMinor);
    expect(sumDelta).toBe(uyu.varianceMinor);

    // Card bucket captures all credit card purchases (99 + 5,000 + 28,000 - 1,000 = 32,099) vs 30,000 estimate (+2,099)
    // when no Visa statement closing dates exist (calendar-month fallback).
    const cardBucket = uyu.buckets.find((b) => b.id === "card")!;
    expect(cardBucket.cardCycle?.isCycleAligned).toBe(false);
    expect(cardBucket.plannedMinor).toBe(30_000_00);
    expect(cardBucket.observedMinor).toBe(32_099_00);
    expect(cardBucket.deltaMinor).toBe(2_099_00);
    expect(cardBucket.movementCount).toBe(4);
    expect(cardBucket.subItems).toHaveLength(2);

    // Unplanned captures debit (4,500) + Splitwise friend-paid (1,200) = 5,700
    const unplannedBucket = uyu.buckets.find((b) => b.id === "unplanned")!;
    expect(unplannedBucket.plannedMinor).toBe(0);
    expect(unplannedBucket.observedMinor).toBe(5_700_00);
    expect(unplannedBucket.deltaMinor).toBe(5_700_00);
    expect(unplannedBucket.movementCount).toBe(2);

    // Parking obligation is still pending
    expect(uyu.pendingCount).toBe(1);
    expect(uyu.pendingPlannedMinor).toBe(3_900_00);

    // Biggest overrun buckets sort first (Unplanned +5,700, Card +2,099, Parking -3,900)
    expect(uyu.buckets.map((b) => b.id)).toEqual(["unplanned", "card", "commitment-2"]);

    // Paired movement carries original paidMinor metadata
    const pairedMov = uyu.movements.find((m) => m.refId === 102)!;
    expect(pairedMov.isPaired).toBe(true);
    expect(pairedMov.amountMinor).toBe(5_000_00);
    expect(pairedMov.pairPaidMinor).toBe(10_000_00);
  });

  it("attributes movements to budget_only category budgets when no card pool claims them and handles unpaid vs paid manual bills", () => {
    const month = "2026-12";
    const foodBudget = makeCommitment({
      id: 10,
      name: "Food budget",
      paymentMode: "budget_only",
      amountMinor: 15_000_00,
      categoryId: 5,
      categoryName: "Food"
    });
    const rentManual = makeCommitment({
      id: 11,
      name: "Rent",
      paymentMode: "manual",
      amountMinor: 20_000_00,
      categoryId: 6,
      categoryName: "Housing"
    });

    const commitments = [foodBudget, rentManual];
    const budgetedCommitments = commitments.map(toBudgeted);
    const transactions: Transaction[] = [
      makeTxn({ id: 201, description: "DEVOTO", amountMinor: 8_000_00, paymentMethod: "debit", categoryId: 5 }),
      makeTxn({ id: 202, description: "FARMACIA", amountMinor: 2_000_00, paymentMethod: "debit", categoryId: 7 })
    ];

    const actual = calculateActualMonth(month, transactions, [], MINOR_UNITS);
    const commitmentRows = commitmentsForMonth({
      month,
      today: "2026-12-14",
      commitments,
      cycles: [{ commitmentId: 11, month, paidAt: "2026-12-03" }],
      rules: [],
      links: [],
      transactions,
      ownDestinations: new Set()
    });

    const [uyu] = buildPlanVsActualBreakdowns({
      month,
      budgetedCommitments,
      cardBilledIds: new Set(),
      commitmentRows,
      actual,
      transactions,
      shared: [],
      categories: [
        { id: 5, name: "Food" },
        { id: 6, name: "Housing" },
        { id: 7, name: "Health" }
      ]
    });

    expect(uyu.plannedTotalMinor).toBe(35_000_00);
    expect(uyu.observedTotalMinor).toBe(10_000_00);
    expect(uyu.buckets.reduce((s, b) => s + b.observedMinor, 0)).toBe(10_000_00);

    const foodBucket = uyu.buckets.find((b) => b.id === "commitment-10")!;
    expect(foodBucket.observedMinor).toBe(8_000_00);
    expect(foodBucket.deltaMinor).toBe(-7_000_00);

    const rentBucket = uyu.buckets.find((b) => b.id === "commitment-11")!;
    expect(rentBucket.isPaid).toBe(true);
    // Rent is paid via cycle toggle so pending count is 0
    expect(uyu.pendingCount).toBe(0);
    expect(uyu.pendingPlannedMinor).toBe(0);

    const unplanned = uyu.buckets.find((b) => b.id === "unplanned")!;
    expect(unplanned.observedMinor).toBe(2_000_00);
  });

  it("resolves card billing cycles from real closing dates (issuedOn) with zero overlap and zero gaps", () => {
    const twoStatements = [
      { issuedOn: "2026-12-03", dueDate: "2026-12-14", totalUyuMinor: 36_434_18, totalUsdMinor: 351_58 },
      { issuedOn: "2026-11-03", dueDate: "2026-11-14", totalUyuMinor: 28_000_00, totalUsdMinor: 120_00 }
    ];

    const nov = resolveCardBillingCycle("2026-11", twoStatements);
    expect(nov.isCycleAligned).toBe(true);
    expect(nov.isClosed).toBe(true);
    expect(nov.startDate).toBe("2026-11-04");
    expect(nov.endDate).toBe("2026-12-03");
    expect(nov.closedOn).toBe("2026-12-03");
    expect(nov.lastClosedOn).toBe("2026-11-03");
    expect(nov.needsPrevMonth).toBe(false);
    expect(nov.needsNextMonth).toBe(true);

    const dec = resolveCardBillingCycle("2026-12", twoStatements);
    expect(dec.isCycleAligned).toBe(true);
    expect(dec.isClosed).toBe(false);
    expect(dec.startDate).toBe("2026-12-04");
    expect(dec.endDate).toBe("2026-12-31");
    expect(dec.closedOn).toBeNull();
    expect(dec.lastClosedOn).toBe("2026-12-03");
    expect(dec.needsPrevMonth).toBe(false);
    expect(dec.needsNextMonth).toBe(false);

    // Single statement only: Nov covers 2026-11-01..2026-12-03 (no gap), Dec starts 2026-12-04 (no overlap)
    const novSingle = resolveCardBillingCycle("2026-11", [twoStatements[0]]);
    expect(novSingle.startDate).toBe("2026-11-01");
    expect(novSingle.endDate).toBe("2026-12-03");

    // Late-month closing day (> 15): closes the same spending month and pulls spillover from previous month
    const lateStatements = [
      { issuedOn: "2026-12-25", dueDate: "2027-01-05", totalUyuMinor: 25_000_00, totalUsdMinor: null },
      { issuedOn: "2026-11-25", dueDate: "2026-12-05", totalUyuMinor: 20_000_00, totalUsdMinor: null }
    ];
    const decLate = resolveCardBillingCycle("2026-12", lateStatements);
    expect(decLate.startDate).toBe("2026-11-26");
    expect(decLate.endDate).toBe("2026-12-25");
    expect(decLate.isClosed).toBe(true);
    expect(decLate.needsPrevMonth).toBe(true);
    expect(decLate.needsNextMonth).toBe(false);
  });

  it("windows credit card purchases by real card closing cycle across months while keeping non-card movements on calendar month", () => {
    const cardCommitment = makeCommitment({
      id: 39,
      name: "Crédito Itaú",
      paymentMode: "manual",
      amountMinor: 30_000_00,
      isCardPayment: true,
      categoryId: 2,
      categoryName: "Vida"
    });
    const parkingCommitment = makeCommitment({
      id: 41,
      name: "Estacionamiento",
      paymentMode: "manual",
      amountMinor: 3_900_00,
      categoryId: 3,
      categoryName: "Auto"
    });
    const rentNotBudgeted = makeCommitment({
      id: 2,
      name: "Alquiler",
      paymentMode: "manual",
      budgetRole: "not_budgeted",
      amountMinor: 27_500_00,
      categoryId: 6,
      categoryName: "Housing"
    });

    const commitments = [cardCommitment, parkingCommitment, rentNotBudgeted];
    const budgetedCommitments = [cardCommitment, parkingCommitment].map(toBudgeted);

    const transactions: Transaction[] = [
      // Nov 2 credit purchase -> belonged to Oct cycle (closed 2026-11-03)
      makeTxn({ id: 870, txnDate: "2026-11-02", description: "Oct Cycle Tail", amountMinor: 4_000_00, kind: "purchase", paymentMethod: "credit", categoryId: 10 }),
      // Nov 20 credit purchase -> belongs to Nov cycle (Nov 04 .. Dec 03)
      makeTxn({ id: 880, txnDate: "2026-11-20", description: "Nov Card Spend", amountMinor: 12_000_00, kind: "purchase", paymentMethod: "credit", categoryId: 10 }),
      // Dec 2 credit purchase -> belongs to Nov cycle (on/before 2026-12-03 close!), excluded from Dec
      makeTxn({ id: 890, txnDate: "2026-12-02", description: "Compra Antes Cierre", amountMinor: 16_000_00, kind: "purchase", paymentMethod: "credit", categoryId: 10 }),
      // Dec 6 credit purchase -> belongs to Dec open cycle (after 2026-12-03 close!)
      makeTxn({ id: 891, txnDate: "2026-12-06", description: "Compra Nuevo Ciclo", amountMinor: 9_500_00, kind: "purchase", paymentMethod: "credit", categoryId: 10 }),
      // Dec 3 debit purchase -> non-card stays on Dec calendar month!
      makeTxn({ id: 895, txnDate: "2026-12-03", description: "Panaderia", amountMinor: 800_00, kind: "purchase", paymentMethod: "debit", categoryId: 10 }),
      // Dec linked transfer & receipt -> non-card stay on Dec calendar month
      makeTxn({ id: 907, txnDate: "2026-12-10", description: "Transfer Estac", amountMinor: 3_900_00, kind: "transfer_out", paymentMethod: null, categoryId: 3 }),
      makeTxn({ id: 918, txnDate: "2026-12-12", description: "Alquiler Recibo", amountMinor: 27_500_00, kind: "purchase", source: "itau_receipt", paymentMethod: null, categoryId: 6 }),
      // USD credit purchase in a currency WITHOUT an is_card_payment commitment (stays calendar month)
      makeTxn({ id: 899, txnDate: "2026-12-02", description: "CLOUD HOST", currencyCode: "USD", amountMinor: 50_00, kind: "purchase", paymentMethod: "credit", categoryId: 10 })
    ];

    const links = [
      { commitmentId: 41, month: "2026-12", transactionId: 907, linkSource: "profile" as const, ruleId: 1, linkedAt: "2026-12-14T17:36:46.217Z" },
      { commitmentId: 2, month: "2026-12", transactionId: 918, linkSource: "receipt" as const, ruleId: null, linkedAt: "2026-12-12T12:00:00.000Z" }
    ];
    const linkedTransferIds = new Set(links.map((l) => l.transactionId));

    const statements = [
      { issuedOn: "2026-12-03", dueDate: "2026-12-14", totalUyuMinor: 36_434_18, totalUsdMinor: 351_58 },
      { issuedOn: "2026-11-03", dueDate: "2026-11-14", totalUyuMinor: 28_000_00, totalUsdMinor: 120_00 }
    ];

    const actualNov = calculateActualMonth("2026-11", transactions, [], MINOR_UNITS, [], [], linkedTransferIds);
    const actualDec = calculateActualMonth("2026-12", transactions, [], MINOR_UNITS, [], [], linkedTransferIds);

    const decRows = commitmentsForMonth({
      month: "2026-12",
      today: "2026-12-14",
      commitments,
      cycles: [
        { commitmentId: 41, month: "2026-12", paidAt: "2026-12-14T17:36:46.217Z" },
        { commitmentId: 2, month: "2026-12", paidAt: "2026-12-12T12:00:00.000Z" }
      ],
      rules: [],
      links,
      transactions,
      ownDestinations: new Set(),
      cardPaidDates: ["2026-12-14"]
    });

    const decBreakdowns = buildPlanVsActualBreakdowns({
      month: "2026-12",
      budgetedCommitments,
      cardBilledIds: new Set(),
      commitmentRows: decRows,
      actual: actualDec,
      transactions,
      shared: [],
      categories: [
        { id: 3, name: "Auto" },
        { id: 6, name: "Housing" },
        { id: 10, name: "Other" }
      ],
      cardStatements: statements
    });

    const decUyu = decBreakdowns.find((b) => b.currency === "UYU")!;
    const decUsd = decBreakdowns.find((b) => b.currency === "USD")!;

    // Dec card cycle (2026-12-04 .. open) counts ONLY txn 891 ($9,500), NOT txn 890 (Dec 2, closed in Nov)
    expect(decUyu.plannedTotalMinor).toBe(33_900_00);
    expect(decUyu.observedTotalMinor).toBe(3_900_00 + 27_500_00 + 9_500_00 + 800_00);
    expect(decUyu.buckets.reduce((s, b) => s + b.plannedMinor, 0)).toBe(decUyu.plannedTotalMinor);
    expect(decUyu.buckets.reduce((s, b) => s + b.observedMinor, 0)).toBe(decUyu.observedTotalMinor);
    expect(decUyu.buckets.reduce((s, b) => s + b.deltaMinor, 0)).toBe(decUyu.varianceMinor);
    expect(decUyu.movements.reduce((s, m) => s + m.amountMinor, 0)).toBe(decUyu.observedTotalMinor);

    const decCard = decUyu.buckets.find((b) => b.id === "card")!;
    expect(decCard.observedMinor).toBe(9_500_00);
    expect(decCard.movementCount).toBe(1);
    expect(decCard.cardCycle?.isCycleAligned).toBe(true);
    expect(decCard.cardCycle?.isClosed).toBe(false);
    expect(decCard.cardCycle?.startDate).toBe("2026-12-04");
    expect(decCard.cardCycle?.lastClosedOn).toBe("2026-12-03");
    expect(decCard.cardCycle?.previousStatementTotalMinor).toBe(36_434_18);
    expect(decUyu.movements.some((m) => m.refId === 890)).toBe(false);
    expect(decUyu.movements.some((m) => m.refId === 891)).toBe(true);

    // Non-card items on Dec 3/10/12 remain in Dec calendar month:
    expect(decUyu.buckets.find((b) => b.id === "commitment-41")!.observedMinor).toBe(3_900_00);
    expect(decUyu.buckets.find((b) => b.id === "unbudgeted-2")!.observedMinor).toBe(27_500_00);
    expect(decUyu.buckets.find((b) => b.id === "unplanned")!.observedMinor).toBe(800_00);

    // USD without an is_card_payment commitment stays on calendar month (keeps Dec 2 USD credit txn):
    expect(decUsd.observedTotalMinor).toBe(50_00);

    // Now check November (closed 2026-12-03, window 2026-11-04 .. 2026-12-03):
    const novRows = commitmentsForMonth({
      month: "2026-11",
      today: "2026-12-14",
      commitments,
      cycles: [],
      rules: [],
      links: [],
      transactions,
      ownDestinations: new Set()
    });
    const novBreakdowns = buildPlanVsActualBreakdowns({
      month: "2026-11",
      budgetedCommitments,
      cardBilledIds: new Set(),
      commitmentRows: novRows,
      actual: actualNov,
      nextMonthActual: actualDec,
      transactions,
      shared: [],
      categories: [
        { id: 3, name: "Auto" },
        { id: 6, name: "Housing" },
        { id: 10, name: "Other" }
      ],
      cardStatements: statements
    });
    const novUyu = novBreakdowns.find((b) => b.currency === "UYU")!;
    const novCard = novUyu.buckets.find((b) => b.id === "card")!;

    // Nov card cycle includes Nov 20 ($12,000) + Dec 2 ($16,000), and excludes Nov 2 ($4,000) & Dec 6 ($9,500):
    expect(novCard.observedMinor).toBe(12_000_00 + 16_000_00);
    expect(novCard.movementCount).toBe(2);
    expect(novCard.cardCycle?.isClosed).toBe(true);
    expect(novCard.cardCycle?.closedOn).toBe("2026-12-03");
    expect(novCard.cardCycle?.startDate).toBe("2026-11-04");
    expect(novCard.cardCycle?.endDate).toBe("2026-12-03");
    expect(novCard.cardCycle?.statementTotalMinor).toBe(36_434_18);
    expect(novCard.cardCycle?.statementDueDate).toBe("2026-12-14");
    expect(novUyu.observedTotalMinor).toBe(28_000_00);
    expect(novUyu.movements.reduce((s, m) => s + m.amountMinor, 0)).toBe(novUyu.observedTotalMinor);
  });
});
