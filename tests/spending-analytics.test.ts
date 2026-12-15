import { describe, expect, it } from "vitest";
import type { Transaction } from "@/src/db/repository";
import { buildMonthlySpendingReport, buildUnifiedSpendingOverview } from "@/src/finance/spending-analytics";
import type { SavedSplitwiseExpense } from "@/src/splitwise/store";

const CATEGORIES = [
  { id: 1, name: "Groceries" },
  { id: 2, name: "Dining" },
  { id: 3, name: "Transport" },
  { id: 4, name: "Health" },
  { id: 5, name: "Subscriptions" },
  { id: 6, name: "Utilities" },
  { id: 7, name: "Home" },
  { id: 8, name: "Other" }
];

const MINOR_UNITS = new Map<string, number>([
  ["UYU", 2],
  ["USD", 2]
]);

function makeTxn(overrides: Partial<Transaction> & { id: number; txnDate: string; description: string; amountMinor: number }): Transaction {
  return {
    userId: "u1",
    currencyCode: "UYU",
    categoryId: 8,
    kind: "purchase",
    cardNetwork: "Visa",
    cardLast4: "1234",
    paymentMethod: "credit",
    counterpartyBank: null,
    counterpartyLast4: null,
    isRefund: false,
    isBillPayment: false,
    source: "itau_email",
    messageId: `m-${overrides.id}`,
    rawExcerpt: null,
    status: "confirmed",
    createdAt: overrides.txnDate,
    senderAuth: "pass",
    ...overrides
  };
}

function makeShared(overrides: Partial<SavedSplitwiseExpense> & { id: number; date: string; description: string }): SavedSplitwiseExpense {
  return {
    currency: "UYU",
    total: "1000.00",
    paid: "1000.00",
    owed: "500.00",
    payment: false,
    deleted: false,
    categoryId: 2,
    counterpartyId: null,
    ...overrides
  };
}

describe("buildMonthlySpendingReport", () => {
  it("separates currencies, subtracts refunds, counts Splitwise owed share, and excludes transfers/discarded", () => {
    const transactions: Transaction[] = [
      // Selected month (2026-11) UYU:
      makeTxn({ id: 1, txnDate: "2026-11-02T12:00:00.000Z", description: "DEVOTO EXPRESS", amountMinor: 200_000, categoryId: 1 }),
      makeTxn({ id: 2, txnDate: "2026-11-05T12:00:00.000Z", description: "DEVOTO EXPRESS", amountMinor: 50_000, categoryId: 1, isRefund: true }),
      // Paired with Splitwise (paid 1000 UYU, owed 500 UYU):
      makeTxn({ id: 3, txnDate: "2026-11-06T12:00:00.000Z", description: "LA PASIVA", amountMinor: 100_000, categoryId: 2 }),
      // Uncategorized / Other:
      makeTxn({ id: 4, txnDate: "2026-11-10T12:00:00.000Z", description: "MYSTERY SHOP", amountMinor: 80_000, categoryId: 8 }),
      // Transfer & discarded (must be excluded):
      makeTxn({ id: 5, txnDate: "2026-11-11T12:00:00.000Z", description: "Transferencia enviada", amountMinor: 900_000, kind: "transfer_out", categoryId: null }),
      makeTxn({ id: 6, txnDate: "2026-11-12T12:00:00.000Z", description: "DUPLICATE", amountMinor: 500_000, status: "discarded", categoryId: 1 }),
      // Previous month (2026-10) UYU:
      makeTxn({ id: 7, txnDate: "2026-10-03T12:00:00.000Z", description: "DEVOTO EXPRESS", amountMinor: 100_000, categoryId: 1 }),
      // Selected month USD:
      makeTxn({ id: 8, txnDate: "2026-11-08T12:00:00.000Z", description: "SPOTIFY", currencyCode: "USD", amountMinor: 1_099, categoryId: 5 })
    ];

    const shared: SavedSplitwiseExpense[] = [
      makeShared({ id: 101, date: "2026-11-06T12:00:00.000Z", description: "LA PASIVA", total: "1000.00", paid: "1000.00", owed: "500.00", categoryId: 2 }),
      // Friend-paid Splitwise expense (paid = 0, owed = 200 UYU):
      makeShared({ id: 102, date: "2026-11-14T12:00:00.000Z", description: "UBER", total: "400.00", paid: "0.00", owed: "200.00", categoryId: 3 })
    ];

    const report = buildMonthlySpendingReport({
      month: "2026-11",
      monthsCount: 6,
      baseCurrencyCode: "UYU",
      transactions,
      sharedExpenses: shared,
      categories: CATEGORIES,
      minorUnits: MINOR_UNITS,
      exclusions: [],
      confirmations: []
    });

    // Base currency UYU comes first, followed by USD.
    expect(report.reports.map((r) => r.currency)).toEqual(["UYU", "USD"]);

    const uyu = report.reports[0];
    // 200k - 50k (refund) + 50k (paired owed share) + 80k (Other) + 20k (friend-paid Splitwise) = 300k
    expect(uyu.selectedMonthTotalMinor).toBe(300_000);
    expect(uyu.previousMonthTotalMinor).toBe(100_000);
    expect(uyu.momDeltaMinor).toBe(200_000);
    expect(uyu.momDeltaPct).toBe(200);
    expect(uyu.averageMonthlyMinor).toBe(200_000); // 2 active months: 100k + 300k
    expect(uyu.uncategorizedOrOtherMinor).toBe(80_000);
    expect(uyu.uncategorizedOrOtherCount).toBe(1);

    expect(uyu.categories.map((c) => [c.categoryName, c.amountMinor, c.sharePct])).toEqual([
      ["Groceries", 150_000, 50],
      ["Other", 80_000, 26.7],
      ["Dining", 50_000, 16.7],
      ["Transport", 20_000, 6.7]
    ]);

    // Paired bank item is flagged as isPaired and carries owed share.
    const pairedItem = uyu.items.find((i) => i.source === "bank" && i.refId === 3);
    expect(pairedItem).toMatchObject({ amountMinor: 50_000, isPaired: true });

    // Daily cumulative ends at exact monthly totals for current and previous months.
    expect(uyu.dailyCumulative).toHaveLength(30); // Nov has 30 days
    expect(uyu.dailyCumulative[uyu.dailyCumulative.length - 1]).toMatchObject({
      day: 30,
      cumulativeMinor: 300_000,
      prevCumulativeMinor: 100_000
    });

    // USD report stays isolated.
    const usd = report.reports[1];
    expect(usd.selectedMonthTotalMinor).toBe(1_099);
    expect(usd.categories).toHaveLength(1);
    expect(usd.categories[0]).toMatchObject({ categoryName: "Subscriptions", amountMinor: 1_099, sharePct: 100 });
  });

  it("rolls up categories beyond top 6 into otherMinor in the monthly stacked series", () => {
    const transactions: Transaction[] = CATEGORIES.map((cat, idx) =>
      makeTxn({
        id: idx + 1,
        txnDate: "2026-11-05T12:00:00.000Z",
        description: `MERCHANT ${cat.id}`,
        amountMinor: (CATEGORIES.length - idx) * 10_000,
        categoryId: cat.id
      })
    );

    const report = buildMonthlySpendingReport({
      month: "2026-11",
      monthsCount: 6,
      baseCurrencyCode: "UYU",
      transactions,
      sharedExpenses: [],
      categories: CATEGORIES,
      minorUnits: MINOR_UNITS,
      exclusions: [],
      confirmations: []
    });

    const uyu = report.reports[0];
    expect(uyu.topCategories).toHaveLength(6);
    const novPoint = uyu.monthlySeries.find((pt) => pt.month === "2026-11")!;
    expect(novPoint.byCategory).toHaveLength(6);
    // Categories 7 (20k) + 8 (10k) rolled into otherMinor = 30k.
    expect(novPoint.otherMinor).toBe(30_000);
    const stackedTotal = novPoint.byCategory.reduce((s, c) => s + c.amountMinor, 0) + novPoint.otherMinor;
    expect(stackedTotal).toBe(novPoint.totalMinor);
  });
});

describe("buildUnifiedSpendingOverview", () => {
  const currencies = [
    { code: "UYU", name: "Uruguayan Peso", symbol: "$U", minorUnit: 2, isBase: true },
    { code: "USD", name: "US Dollar", symbol: "US$", minorUnit: 2, isBase: false }
  ];

  it("combines UYU and USD categories into exact penny-matching UYU and USD totals", () => {
    const transactions: Transaction[] = [
      makeTxn({ id: 1, txnDate: "2026-11-02T12:00:00.000Z", description: "SUPER", amountMinor: 4000_00, categoryId: 1 }),
      makeTxn({ id: 2, txnDate: "2026-11-04T12:00:00.000Z", description: "NETFLIX", currencyCode: "USD", amountMinor: 15_50, categoryId: 5 }),
      makeTxn({ id: 3, txnDate: "2026-11-05T12:00:00.000Z", description: "UBER", currencyCode: "USD", amountMinor: 10_00, categoryId: 3 }),
      makeTxn({ id: 4, txnDate: "2026-10-05T12:00:00.000Z", description: "SUPER", amountMinor: 2000_00, categoryId: 1 })
    ];

    const report = buildMonthlySpendingReport({
      month: "2026-11",
      monthsCount: 6,
      baseCurrencyCode: "UYU",
      transactions,
      sharedExpenses: [],
      categories: CATEGORIES,
      minorUnits: MINOR_UNITS,
      exclusions: [],
      confirmations: []
    });

    const unified = buildUnifiedSpendingOverview(report, currencies, 40);
    expect(unified.fxAvailable).toBe(true);
    expect(unified.hasUsdSpending).toBe(true);

    // 4000 UYU + 15.50*40 (620 UYU) + 10*40 (400 UYU) = 5020 UYU
    expect(unified.selectedMonthTotalUyuMinor).toBe(5020_00);
    // Exact penny match with category sum
    const sumCatUyu = unified.categories.reduce((s, c) => s + (c.uyuMinor ?? 0), 0);
    expect(sumCatUyu).toBe(unified.selectedMonthTotalUyuMinor);
    const sumCatUsd = unified.categories.reduce((s, c) => s + (c.usdMinor ?? 0), 0);
    expect(sumCatUsd).toBe(unified.selectedMonthTotalUsdMinor);
    expect(unified.selectedMonthTotalUsdMinor).toBe(125_50);
    expect(unified.previousMonthTotalUyuMinor).toBe(2000_00);
    expect(unified.momDeltaUyuMinor).toBe(3020_00);
    expect(unified.momDeltaPct).toBe(151);
  });

  it("fails closed when USD spending exists and FX rate is unavailable", () => {
    const transactions: Transaction[] = [
      makeTxn({ id: 1, txnDate: "2026-11-02T12:00:00.000Z", description: "SUPER", amountMinor: 4000_00, categoryId: 1 }),
      makeTxn({ id: 2, txnDate: "2026-11-04T12:00:00.000Z", description: "NETFLIX", currencyCode: "USD", amountMinor: 15_00, categoryId: 5 })
    ];

    const report = buildMonthlySpendingReport({
      month: "2026-11",
      monthsCount: 6,
      baseCurrencyCode: "UYU",
      transactions,
      sharedExpenses: [],
      categories: CATEGORIES,
      minorUnits: MINOR_UNITS,
      exclusions: [],
      confirmations: []
    });

    const unified = buildUnifiedSpendingOverview(report, currencies, null);
    expect(unified.fxAvailable).toBe(false);
    expect(unified.hasUsdSpending).toBe(true);
    expect(unified.selectedMonthTotalUyuMinor).toBeNull();
    expect(unified.selectedMonthTotalUsdMinor).toBeNull();
  });
});
