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
import { buildPlanVsActualBreakdowns } from "@/src/finance/plan-vs-actual-breakdown";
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
    // when no Visa statement is due in the selected month (fallback mode).
    const cardBucket = uyu.buckets.find((b) => b.id === "card")!;
    expect(cardBucket.usesStatementBasis).toBe(false);
    expect(cardBucket.plannedMinor).toBe(30_000_00);
    expect(cardBucket.observedMinor).toBe(32_099_00);
    expect(cardBucket.deltaMinor).toBe(2_099_00);
    expect(cardBucket.movementCount).toBe(4);
    expect(cardBucket.accruingCardCount).toBe(0);
    expect(cardBucket.subItems).toHaveLength(2);
    expect(uyu.accruingCardMovements).toHaveLength(0);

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

  it("uses Visa statement total (cash-flow basis) for card bucket when due in month, isolates accruing card purchases without double-counting, and reconciles 1:1", () => {
    const month = "2026-12";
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
    // Only committed/optional enter budgetedCommitments:
    const budgetedCommitments = [cardCommitment, parkingCommitment].map(toBudgeted);

    const transactions: Transaction[] = [
      makeTxn({ id: 907, txnDate: "2026-12-10", description: "Transfer Estac", amountMinor: 3_900_00, kind: "transfer_out", paymentMethod: null, categoryId: 3 }),
      makeTxn({ id: 918, txnDate: "2026-12-12", description: "Alquiler Recibo", amountMinor: 27_500_00, kind: "purchase", source: "itau_receipt", paymentMethod: null, categoryId: 6 }),
      makeTxn({ id: 890, txnDate: "2026-12-02", description: "Compra Tarjeta", amountMinor: 16_000_00, kind: "purchase", paymentMethod: "credit", categoryId: 10 }),
      makeTxn({ id: 895, txnDate: "2026-12-03", description: "Panaderia", amountMinor: 800_00, kind: "purchase", paymentMethod: "debit", categoryId: 10 }),
      // USD credit purchase in a currency WITHOUT an is_card_payment commitment (must stay on purchase basis)
      makeTxn({ id: 899, txnDate: "2026-12-04", description: "CLOUD HOST", currencyCode: "USD", amountMinor: 50_00, kind: "purchase", paymentMethod: "credit", categoryId: 10 })
    ];

    const links = [
      { commitmentId: 41, month, transactionId: 907, linkSource: "profile" as const, ruleId: 1, linkedAt: "2026-12-14T17:36:46.217Z" },
      { commitmentId: 2, month, transactionId: 918, linkSource: "receipt" as const, ruleId: null, linkedAt: "2026-12-12T12:00:00.000Z" }
    ];
    const linkedTransferIds = new Set(links.map((l) => l.transactionId));

    const actual = calculateActualMonth(month, transactions, [], MINOR_UNITS, [], [], linkedTransferIds);
    const commitmentRows = commitmentsForMonth({
      month,
      today: "2026-12-14",
      commitments,
      cycles: [
        { commitmentId: 41, month, paidAt: "2026-12-14T17:36:46.217Z" },
        { commitmentId: 2, month, paidAt: "2026-12-12T12:00:00.000Z" }
      ],
      rules: [],
      links,
      transactions,
      ownDestinations: new Set(),
      cardPaidDates: ["2026-12-14"]
    });

    const breakdowns = buildPlanVsActualBreakdowns({
      month,
      budgetedCommitments,
      cardBilledIds: new Set(),
      commitmentRows,
      actual,
      transactions,
      shared: [],
      categories: [
        { id: 3, name: "Auto" },
        { id: 6, name: "Housing" },
        { id: 10, name: "Other" }
      ],
      cardStatements: [
        { issuedOn: "2026-12-03", dueDate: "2026-12-14", totalUyuMinor: 36_434_18, totalUsdMinor: 351_58 }
      ]
    });

    const uyu = breakdowns.find((b) => b.currency === "UYU")!;
    const usd = breakdowns.find((b) => b.currency === "USD")!;

    // Exact 1:1 totals reconciliation in UYU using Visa statement (36,434.18) instead of accruing Dec credit purchases (16,000.00):
    expect(uyu.plannedTotalMinor).toBe(33_900_00);
    expect(uyu.observedTotalMinor).toBe(3_900_00 + 27_500_00 + 36_434_18 + 800_00);
    expect(uyu.varianceMinor).toBe(uyu.observedTotalMinor - uyu.plannedTotalMinor);
    expect(uyu.status).toBe("over");
    expect(uyu.observedPercent).toBe(100);
    expect(uyu.plannedPercent).toBeLessThan(100);
    expect(uyu.buckets.reduce((s, b) => s + b.plannedMinor, 0)).toBe(uyu.plannedTotalMinor);
    expect(uyu.buckets.reduce((s, b) => s + b.observedMinor, 0)).toBe(uyu.observedTotalMinor);
    expect(uyu.buckets.reduce((s, b) => s + b.deltaMinor, 0)).toBe(uyu.varianceMinor);
    expect(uyu.movements.reduce((s, m) => s + m.amountMinor, 0)).toBe(uyu.observedTotalMinor);

    // Estacionamiento linked transfer counts in Observed with $0 variance:
    const parking = uyu.buckets.find((b) => b.id === "commitment-41")!;
    expect(parking.observedMinor).toBe(3_900_00);
    expect(parking.deltaMinor).toBe(0);
    expect(uyu.movements.find((m) => m.refId === 907)?.paymentMethod).toBe("transfer");

    // Not-budgeted Alquiler appears as its own named bucket instead of anonymous Unplanned:
    const alquiler = uyu.buckets.find((b) => b.id === "unbudgeted-2")!;
    expect(alquiler.kind).toBe("unbudgeted");
    expect(alquiler.name).toBe("Alquiler");
    expect(alquiler.plannedMinor).toBe(0);
    expect(alquiler.observedMinor).toBe(27_500_00);

    // Unplanned contains ONLY the $800 debit purchase:
    const unplanned = uyu.buckets.find((b) => b.id === "unplanned")!;
    expect(unplanned.observedMinor).toBe(800_00);
    expect(unplanned.movementCount).toBe(1);

    // Card bucket uses statement total ($36,434.18 vs $30,000.00 = +$6,434.18) and isolates Dec credit purchases in accruingCardMovements:
    const card = uyu.buckets.find((b) => b.id === "card")!;
    expect(card.usesStatementBasis).toBe(true);
    expect(card.observedMinor).toBe(36_434_18);
    expect(card.deltaMinor).toBe(6_434_18);
    expect(card.movementCount).toBe(1);
    expect(card.statementDueMinor).toBe(36_434_18);
    expect(card.statementDueDate).toBe("2026-12-14");
    expect(card.accruingCardMinor).toBe(16_000_00);
    expect(card.accruingCardCount).toBe(1);
    expect(uyu.movements.some((m) => m.source === "statement" && m.amountMinor === 36_434_18)).toBe(true);
    expect(uyu.movements.some((m) => m.refId === 890)).toBe(false);
    expect(uyu.accruingCardMovements).toHaveLength(1);
    expect(uyu.accruingCardMovements[0].refId).toBe(890);

    // USD has no is_card_payment commitment, so it stays on itemized purchase basis (not statement basis):
    expect(usd.observedTotalMinor).toBe(50_00);
    expect(usd.accruingCardMovements).toHaveLength(0);
  });
});
