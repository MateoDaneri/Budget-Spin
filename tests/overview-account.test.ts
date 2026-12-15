import { describe, expect, it } from "vitest";
import type { Transaction } from "@/src/db/repository";
import type { ActualMonth } from "@/src/finance/actual-spending";
import { unifiedBalancePosition } from "@/src/finance/cash-position";
import {
  resolveActiveOverviewAccount,
  resolveInitialOverviewAccount,
  selectOverviewAccountSlice
} from "@/src/finance/overview-account";
import { buildMonthlySpendingReport } from "@/src/finance/spending-analytics";

const CURRENCIES = [
  { code: "UYU", name: "Uruguayan Peso", symbol: "$U", minorUnit: 2, isBase: true },
  { code: "USD", name: "US Dollar", symbol: "US$", minorUnit: 2, isBase: false }
];

const CATEGORIES = [
  { id: 1, name: "Groceries" },
  { id: 2, name: "Subscriptions" }
];

const MINOR_UNITS = new Map<string, number>([
  ["UYU", 2],
  ["USD", 2]
]);

function makeTxn(
  overrides: Partial<Transaction> & { id: number; txnDate: string; description: string; amountMinor: number }
): Transaction {
  return {
    userId: "u1",
    currencyCode: "UYU",
    categoryId: 1,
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

function emptyActual(): ActualMonth {
  return {
    totals: [],
    contributions: [],
    matched: 0,
    ambiguous: 0,
    omitted: 0,
    pairs: []
  };
}

describe("overview account switcher (UYU <-> USD)", () => {
  it("normalizes initial account strictly to UYU or USD", () => {
    expect(resolveInitialOverviewAccount(undefined)).toBe("UYU");
    expect(resolveInitialOverviewAccount("")).toBe("UYU");
    expect(resolveInitialOverviewAccount("uyu")).toBe("UYU");
    expect(resolveInitialOverviewAccount("EUR")).toBe("UYU");
    expect(resolveInitialOverviewAccount("usd")).toBe("USD");
    expect(resolveInitialOverviewAccount(" USD ")).toBe("USD");
  });

  it("toggles to the opposite account while holding Cmd+Ctrl regardless of pinned account", () => {
    expect(resolveActiveOverviewAccount("UYU", false)).toBe("UYU");
    expect(resolveActiveOverviewAccount("UYU", true)).toBe("USD");
    expect(resolveActiveOverviewAccount("USD", false)).toBe("USD");
    expect(resolveActiveOverviewAccount("USD", true)).toBe("UYU");
  });

  it("isolates native UYU and USD balances and spending without FX conversion", () => {
    const transactions: Transaction[] = [
      makeTxn({ id: 1, txnDate: "2026-11-02T12:00:00.000Z", description: "SUPER", currencyCode: "UYU", amountMinor: 4000_00, categoryId: 1 }),
      makeTxn({ id: 2, txnDate: "2026-11-04T12:00:00.000Z", description: "NETFLIX", currencyCode: "USD", amountMinor: 15_50, categoryId: 2 }),
      makeTxn({ id: 3, txnDate: "2026-10-05T12:00:00.000Z", description: "SUPER", currencyCode: "UYU", amountMinor: 2000_00, categoryId: 1 }),
      makeTxn({ id: 4, txnDate: "2026-10-04T12:00:00.000Z", description: "NETFLIX", currencyCode: "USD", amountMinor: 10_00, categoryId: 2 })
    ];

    const spendingReport = buildMonthlySpendingReport({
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

    const balance = unifiedBalancePosition({
      today: "2026-11-14",
      openings: [
        { currencyCode: "UYU", amountMinor: 50000_00, asOfDate: "2026-11-01" },
        { currencyCode: "USD", amountMinor: 500_00, asOfDate: "2026-11-01" }
      ],
      incomes: [],
      adjustments: [],
      actualForMonth: (month) => {
        if (month !== "2026-11") return emptyActual();
        return {
          ...emptyActual(),
          totals: [
            { currency: "UYU", amountMinor: 4000_00 },
            { currency: "USD", amountMinor: 15_50 }
          ],
          contributions: [
            { source: "bank", refId: 1, date: "2026-11-02", currency: "UYU", amountMinor: 4000_00 },
            { source: "bank", refId: 2, date: "2026-11-04", currency: "USD", amountMinor: 15_50 }
          ]
        };
      },
      currencies: CURRENCIES,
      // Explicitly null FX rate: switching accounts must work offline without FX.
      usdToUyuRate: null
    });

    const uyu = selectOverviewAccountSlice({ account: "UYU", balance, spendingReport });
    expect(uyu.balanceRow?.balanceMinor).toBe(46000_00);
    expect(uyu.spentTotalMinor).toBe(4000_00);
    expect(uyu.momDeltaMinor).toBe(2000_00);
    expect(uyu.momDeltaPct).toBe(100);
    expect(uyu.categories.map((c) => [c.categoryName, c.amountMinor])).toEqual([["Groceries", 4000_00]]);
    expect(uyu.movementCount).toBe(1);

    const usd = selectOverviewAccountSlice({ account: "USD", balance, spendingReport });
    expect(usd.balanceRow?.balanceMinor).toBe(484_50);
    expect(usd.spentTotalMinor).toBe(15_50);
    expect(usd.momDeltaMinor).toBe(5_50);
    expect(usd.momDeltaPct).toBe(55);
    expect(usd.categories.map((c) => [c.categoryName, c.amountMinor])).toEqual([["Subscriptions", 15_50]]);
    expect(usd.movementCount).toBe(1);
  });

  it("never falls back to UYU data when the USD account has no balance or spending", () => {
    const transactions: Transaction[] = [
      makeTxn({ id: 1, txnDate: "2026-11-02T12:00:00.000Z", description: "SUPER", currencyCode: "UYU", amountMinor: 3500_00, categoryId: 1 })
    ];

    const spendingReport = buildMonthlySpendingReport({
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

    const balance = unifiedBalancePosition({
      today: "2026-11-14",
      openings: [{ currencyCode: "UYU", amountMinor: 10000_00, asOfDate: "2026-11-01" }],
      incomes: [],
      adjustments: [],
      actualForMonth: () => emptyActual(),
      currencies: CURRENCIES,
      usdToUyuRate: 40
    });

    const usd = selectOverviewAccountSlice({ account: "USD", balance, spendingReport });
    expect(usd.balanceRow).toBeNull();
    expect(usd.spending).toBeNull();
    expect(usd.spentTotalMinor).toBe(0);
    expect(usd.momDeltaMinor).toBeNull();
    expect(usd.momDeltaPct).toBeNull();
    expect(usd.categories).toEqual([]);
    expect(usd.movementCount).toBe(0);
  });
});
