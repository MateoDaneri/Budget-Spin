import type { Currency } from "@/src/db/repository";
import type { ActualMonth } from "./actual-spending";
import { addMonths, dateOnly, monthBounds, parseDateOnly } from "./dates";
import { unifyUyuUsdMinor } from "./display-money";
import { listOccurrences, type RecurrenceSchedule } from "./recurrence";

/**
 * Real net and running balance per currency (FINANCIAL-RULES, "Real net and balance").
 * Pure: everything is derived from listed rows on each read; nothing here is stored.
 * Amounts stay in each currency's own minor units; no exchange rate is applied.
 */

export type IncomeSchedule = RecurrenceSchedule & { currencyCode: string; amountMinor: number };
export type OpeningBalance = { currencyCode: string; amountMinor: number; asOfDate: string };
export type BalanceAdjustment = { id: number; currencyCode: string; amountMinor: number; adjustmentDate: string; note: string; createdAt: string };
export type CurrencyNet = { currency: string; incomeMinor: number; spentMinor: number; netMinor: number };
export type CurrencyBalance = {
  currency: string;
  asOfDate: string;
  openingMinor: number;
  incomeMinor: number;
  spentMinor: number;
  adjustmentsMinor: number;
  balanceMinor: number;
};
export type DataQuality = { ambiguous: number; omitted: number };

const DAY_MS = 24 * 60 * 60 * 1000;

/** Fixed income for the whole month minus the month's observed spending, per currency. */
export function monthlyNetByCurrency(month: string, incomes: IncomeSchedule[], actual: Pick<ActualMonth, "contributions">): CurrencyNet[] {
  const { start, end } = monthBounds(month);
  const income = new Map<string, number>();
  const spent = new Map<string, number>();

  for (const item of incomes) {
    const occurrences = listOccurrences(item, dateOnly(start), dateOnly(end)).length;
    if (occurrences > 0) add(income, item.currencyCode, occurrences * item.amountMinor);
  }
  for (const item of actual.contributions) add(spent, item.currency, item.amountMinor);

  return [...new Set([...income.keys(), ...spent.keys()])].sort().map((currency) => {
    const incomeMinor = income.get(currency) ?? 0;
    const spentMinor = spent.get(currency) ?? 0;
    return { currency, incomeMinor, spentMinor, netMinor: incomeMinor - spentMinor };
  });
}

/**
 * Balance at `today` for each currency with an opening balance: opening + income − spending + adjustments,
 * counting only movements dated after the opening date and on or before `today`.
 * `quality` sums the review counters of every month walked; it can include notices dated before an
 * opening date in the first month, so it errs towards flagging the figure as provisional.
 */
export function balanceByCurrency(input: {
  today: string;
  openings: OpeningBalance[];
  incomes: IncomeSchedule[];
  adjustments: BalanceAdjustment[];
  actualForMonth: (month: string) => ActualMonth;
}): { balances: CurrencyBalance[]; quality: DataQuality } {
  const quality: DataQuality = { ambiguous: 0, omitted: 0 };
  const active = input.openings.filter((opening) => opening.asOfDate < input.today);
  const contributions: ActualMonth["contributions"] = [];

  if (active.length > 0) {
    const firstMonth = active.map((opening) => opening.asOfDate.slice(0, 7)).sort()[0];
    const lastMonth = input.today.slice(0, 7);
    for (let month = firstMonth; month <= lastMonth; month = addMonths(month, 1)) {
      const actual = input.actualForMonth(month);
      contributions.push(...actual.contributions);
      quality.ambiguous += actual.ambiguous;
      quality.omitted += actual.omitted;
    }
  }

  const balances = [...input.openings]
    .sort((a, b) => a.currencyCode.localeCompare(b.currencyCode))
    .map((opening) => {
      const after = opening.asOfDate;
      const inWindow = (date: string) => date > after && date <= input.today;
      let incomeMinor = 0;
      let spentMinor = 0;
      let adjustmentsMinor = 0;

      if (after < input.today) {
        const firstDay = dateOnly(new Date(parseDateOnly(after).getTime() + DAY_MS));
        for (const item of input.incomes) {
          if (item.currencyCode === opening.currencyCode) {
            incomeMinor += listOccurrences(item, firstDay, input.today).length * item.amountMinor;
          }
        }
        for (const item of contributions) {
          if (item.currency === opening.currencyCode && inWindow(item.date)) spentMinor += item.amountMinor;
        }
        for (const item of input.adjustments) {
          if (item.currencyCode === opening.currencyCode && inWindow(item.adjustmentDate)) adjustmentsMinor += item.amountMinor;
        }
      }

      return {
        currency: opening.currencyCode,
        asOfDate: opening.asOfDate,
        openingMinor: opening.amountMinor,
        incomeMinor,
        spentMinor,
        adjustmentsMinor,
        balanceMinor: opening.amountMinor + incomeMinor - spentMinor + adjustmentsMinor
      };
    });

  return { balances, quality };
}

export type UnifiedNativeBalanceRow = CurrencyBalance & {
  /** True when this currency had no opening balance of its own and tracks net movements since the earliest opening date. */
  isUnanchored: boolean;
};

export type UnifiedBalancePosition = {
  configured: boolean;
  totalUyuMinor: number | null;
  totalUsdMinor: number | null;
  native: UnifiedNativeBalanceRow[];
  unconverted: Array<{ currency: string; amountMinor: number }>;
  earliestAsOfDate: string | null;
  quality: DataQuality;
};

/**
 * Unified UYU + USD cash position at `today`, walking `actualForMonth` once.
 * Anchored currencies use their own opening balance + movements in `(asOfDate, today]`.
 * Any unanchored UYU/USD currency with non-zero activity strictly in `(earliestAsOfDate, today]`
 * is included as an unanchored delta so total balance tracks both UYU and USD movements.
 */
export function unifiedBalancePosition(input: {
  today: string;
  openings: OpeningBalance[];
  incomes: IncomeSchedule[];
  adjustments: BalanceAdjustment[];
  actualForMonth: (month: string) => ActualMonth;
  currencies: readonly Currency[];
  usdToUyuRate: number | null;
}): UnifiedBalancePosition {
  const quality: DataQuality = { ambiguous: 0, omitted: 0 };
  if (input.openings.length === 0) {
    return {
      configured: false,
      totalUyuMinor: null,
      totalUsdMinor: null,
      native: [],
      unconverted: [],
      earliestAsOfDate: null,
      quality
    };
  }

  const earliestAsOfDate = [...input.openings].map((o) => o.asOfDate).sort()[0];
  const contributions: ActualMonth["contributions"] = [];

  if (earliestAsOfDate < input.today) {
    const firstMonth = earliestAsOfDate.slice(0, 7);
    const lastMonth = input.today.slice(0, 7);
    for (let month = firstMonth; month <= lastMonth; month = addMonths(month, 1)) {
      const actual = input.actualForMonth(month);
      contributions.push(...actual.contributions);
      quality.ambiguous += actual.ambiguous;
      quality.omitted += actual.omitted;
    }
  }

  const computeFlows = (currencyCode: string, after: string) => {
    let incomeMinor = 0;
    let spentMinor = 0;
    let adjustmentsMinor = 0;
    if (after < input.today) {
      const inWindow = (date: string) => date > after && date <= input.today;
      const firstDay = dateOnly(new Date(parseDateOnly(after).getTime() + DAY_MS));
      for (const item of input.incomes) {
        if (item.currencyCode === currencyCode) {
          incomeMinor += listOccurrences(item, firstDay, input.today).length * item.amountMinor;
        }
      }
      for (const item of contributions) {
        if (item.currency === currencyCode && inWindow(item.date)) spentMinor += item.amountMinor;
      }
      for (const item of input.adjustments) {
        if (item.currencyCode === currencyCode && inWindow(item.adjustmentDate)) adjustmentsMinor += item.amountMinor;
      }
    }
    return { incomeMinor, spentMinor, adjustmentsMinor };
  };

  const anchoredCurrencies = new Set<string>();
  const native: UnifiedNativeBalanceRow[] = [];

  for (const opening of input.openings) {
    anchoredCurrencies.add(opening.currencyCode);
    const { incomeMinor, spentMinor, adjustmentsMinor } = computeFlows(opening.currencyCode, opening.asOfDate);
    native.push({
      currency: opening.currencyCode,
      asOfDate: opening.asOfDate,
      openingMinor: opening.amountMinor,
      incomeMinor,
      spentMinor,
      adjustmentsMinor,
      balanceMinor: opening.amountMinor + incomeMinor - spentMinor + adjustmentsMinor,
      isUnanchored: false
    });
  }

  for (const code of ["UYU", "USD"] as const) {
    if (anchoredCurrencies.has(code)) continue;
    const { incomeMinor, spentMinor, adjustmentsMinor } = computeFlows(code, earliestAsOfDate);
    if (incomeMinor !== 0 || spentMinor !== 0 || adjustmentsMinor !== 0) {
      native.push({
        currency: code,
        asOfDate: earliestAsOfDate,
        openingMinor: 0,
        incomeMinor,
        spentMinor,
        adjustmentsMinor,
        balanceMinor: incomeMinor - spentMinor + adjustmentsMinor,
        isUnanchored: true
      });
    }
  }

  const rank = (code: string) => (code === "UYU" ? 0 : code === "USD" ? 1 : 2);
  native.sort((a, b) => rank(a.currency) - rank(b.currency) || a.currency.localeCompare(b.currency));

  const unified = unifyUyuUsdMinor(
    native.map((row) => ({ currency: row.currency, amountMinor: row.balanceMinor })),
    input.currencies,
    input.usdToUyuRate
  );

  return {
    configured: true,
    totalUyuMinor: unified.unifiedUyuMinor,
    totalUsdMinor: unified.unifiedUsdMinor,
    native,
    unconverted: unified.unconverted,
    earliestAsOfDate,
    quality
  };
}

function add(totals: Map<string, number>, currency: string, amountMinor: number) {
  totals.set(currency, (totals.get(currency) ?? 0) + amountMinor);
}
