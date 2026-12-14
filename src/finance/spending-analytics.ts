import type { Transaction } from "@/src/db/repository";
import type { SavedSplitwiseExpense } from "@/src/splitwise/store";
import { calculateActualMonth, type ActualMonth, type PairRef } from "./actual-spending";
import { addMonths, formatMonthLabel, parseMonthKey, trailingMonths } from "./dates";
import { merchantKey } from "./merchant-key";

export type AnalyticsCategory = {
  id: number;
  name: string;
};

export type SpendingCategorySummary = {
  categoryId: number | null;
  categoryName: string;
  amountMinor: number;
  sharePct: number;
  transactionCount: number;
  previousMonthMinor: number;
  deltaMinor: number;
  avgWindowMinor: number;
};

export type SpendingMonthCategorySlice = {
  categoryId: number | null;
  categoryName: string;
  amountMinor: number;
};

export type SpendingMonthSeriesPoint = {
  month: string;
  shortLabel: string;
  label: string;
  totalMinor: number;
  byCategory: SpendingMonthCategorySlice[];
  otherMinor: number;
};

export type DailyCumulativePoint = {
  day: number;
  dailyMinor: number;
  cumulativeMinor: number;
  prevCumulativeMinor: number;
};

export type MerchantSpendSummary = {
  key: string;
  description: string;
  categoryId: number | null;
  categoryName: string;
  amountMinor: number;
  count: number;
  paymentMethod: "credit" | "debit" | "transfer" | "splitwise" | null;
};

export type SpendingContributionItem = {
  key: string;
  source: "bank" | "splitwise";
  refId: number;
  date: string;
  description: string;
  categoryId: number | null;
  categoryName: string;
  amountMinor: number;
  paymentMethod: "credit" | "debit" | "transfer" | "splitwise" | null;
  isRefund: boolean;
  isPaired: boolean;
};

export type CurrencySpendingReport = {
  currency: string;
  selectedMonthTotalMinor: number;
  previousMonthTotalMinor: number;
  momDeltaMinor: number;
  momDeltaPct: number | null;
  averageMonthlyMinor: number;
  uncategorizedOrOtherMinor: number;
  uncategorizedOrOtherCount: number;
  categories: SpendingCategorySummary[];
  topCategories: Array<{ categoryId: number | null; categoryName: string; totalWindowMinor: number }>;
  monthlySeries: SpendingMonthSeriesPoint[];
  dailyCumulative: DailyCumulativePoint[];
  topMerchants: MerchantSpendSummary[];
  items: SpendingContributionItem[];
};

export type MonthlySpendingReport = {
  month: string;
  monthsCount: number;
  windowMonths: string[];
  reports: CurrencySpendingReport[];
};

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const MAX_STACKED_CATEGORIES = 6;

function shortMonthLabel(month: string): string {
  const { monthIndex } = parseMonthKey(month);
  return SHORT_MONTHS.at(monthIndex) ?? month.slice(5);
}

function daysInMonth(month: string): number {
  const { year, monthIndex } = parseMonthKey(month);
  return new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
}

function categoryKey(categoryId: number | null): string {
  return categoryId === null ? "uncat" : String(categoryId);
}

function isOtherOrUncategorized(categoryId: number | null, categoryName: string): boolean {
  return categoryId === null || categoryName.trim().toLowerCase() === "other";
}

function normalizeMerchantGroup(description: string): { key: string; label: string } {
  const trimmed = description.trim();
  const key = merchantKey(trimmed) ?? trimmed.toLowerCase();
  return {
    key: key || "unknown",
    label: trimmed || "Unknown"
  };
}

export function buildMonthlySpendingReport(input: {
  month: string;
  monthsCount: number;
  baseCurrencyCode: string;
  transactions: readonly Transaction[];
  sharedExpenses: readonly SavedSplitwiseExpense[];
  categories: readonly AnalyticsCategory[];
  minorUnits: ReadonlyMap<string, number>;
  exclusions: readonly PairRef[];
  confirmations: readonly PairRef[];
  linkedTransferIds?: ReadonlySet<number>;
}): MonthlySpendingReport {
  const monthsCount = Math.max(2, Math.min(12, Math.trunc(input.monthsCount)));
  const windowMonths = trailingMonths(input.month, monthsCount);
  const previousMonth = addMonths(input.month, -1);

  const categoryNameById = new Map<number, string>(input.categories.map((c) => [c.id, c.name]));
  const txnById = new Map<number, Transaction>(input.transactions.map((t) => [t.id, t]));
  const sharedById = new Map<number, SavedSplitwiseExpense>(input.sharedExpenses.map((s) => [s.id, s]));

  const actualByMonth = new Map<string, ActualMonth>();
  const allCurrencies = new Set<string>();

  const monthsToCompute = windowMonths.includes(previousMonth) ? windowMonths : [previousMonth, ...windowMonths];
  for (const m of monthsToCompute) {
    const actual = calculateActualMonth(
      m,
      [...input.transactions],
      [...input.sharedExpenses],
      input.minorUnits,
      [...input.exclusions],
      [...input.confirmations],
      input.linkedTransferIds
    );
    actualByMonth.set(m, actual);
    for (const total of actual.totals) {
      allCurrencies.add(total.currency);
    }
  }

  const sortedCurrencies = [...allCurrencies].sort((a, b) => {
    if (a === input.baseCurrencyCode && b !== input.baseCurrencyCode) return -1;
    if (b === input.baseCurrencyCode && a !== input.baseCurrencyCode) return 1;
    return a.localeCompare(b);
  });

  const resolveCategory = (source: "bank" | "splitwise", refId: number): { categoryId: number | null; categoryName: string } => {
    const categoryId =
      source === "bank" ? (txnById.get(refId)?.categoryId ?? null) : (sharedById.get(refId)?.categoryId ?? null);
    if (categoryId === null) {
      return { categoryId: null, categoryName: "Uncategorized" };
    }
    return { categoryId, categoryName: categoryNameById.get(categoryId) ?? "Uncategorized" };
  };

  const reports: CurrencySpendingReport[] = sortedCurrencies.map((currency) => {
    const windowCatTotals = new Map<string, { categoryId: number | null; categoryName: string; totalMinor: number }>();
    const monthCatTotals = new Map<string, Map<string, { categoryId: number | null; categoryName: string; amountMinor: number; count: number }>>();
    const monthTotals = new Map<string, number>();

    for (const m of monthsToCompute) {
      const actual = actualByMonth.get(m)!;
      const catMap = new Map<string, { categoryId: number | null; categoryName: string; amountMinor: number; count: number }>();
      let monthSum = 0;

      for (const c of actual.contributions) {
        if (c.currency !== currency) continue;
        monthSum += c.amountMinor;
        const { categoryId, categoryName } = resolveCategory(c.source, c.refId);
        const key = categoryKey(categoryId);
        const existing = catMap.get(key) ?? { categoryId, categoryName, amountMinor: 0, count: 0 };
        existing.amountMinor += c.amountMinor;
        existing.count += 1;
        catMap.set(key, existing);

        if (windowMonths.includes(m)) {
          const w = windowCatTotals.get(key) ?? { categoryId, categoryName, totalMinor: 0 };
          w.totalMinor += c.amountMinor;
          windowCatTotals.set(key, w);
        }
      }

      monthCatTotals.set(m, catMap);
      monthTotals.set(m, monthSum);
    }

    const selectedMonthTotalMinor = monthTotals.get(input.month) ?? 0;
    const previousMonthTotalMinor = monthTotals.get(previousMonth) ?? 0;
    const momDeltaMinor = selectedMonthTotalMinor - previousMonthTotalMinor;
    const momDeltaPct =
      previousMonthTotalMinor > 0 ? Math.round((momDeltaMinor * 100) / previousMonthTotalMinor) : null;

    const activeWindowMonths = windowMonths.filter((m) => (monthTotals.get(m) ?? 0) !== 0);
    const windowSum = windowMonths.reduce((sum, m) => sum + (monthTotals.get(m) ?? 0), 0);
    const averageMonthlyMinor =
      activeWindowMonths.length > 0 ? Math.round(windowSum / activeWindowMonths.length) : 0;

    // Top N categories across the window for stacked bars & multi-month legend.
    const topCategories = [...windowCatTotals.values()]
      .filter((entry) => entry.totalMinor > 0)
      .sort((a, b) => b.totalMinor - a.totalMinor || a.categoryName.localeCompare(b.categoryName))
      .slice(0, MAX_STACKED_CATEGORIES)
      .map((entry) => ({
        categoryId: entry.categoryId,
        categoryName: entry.categoryName,
        totalWindowMinor: entry.totalMinor
      }));
    const topCatKeys = new Set(topCategories.map((c) => categoryKey(c.categoryId)));

    // Selected month category breakdown.
    const selectedCatMap = monthCatTotals.get(input.month) ?? new Map();
    const prevCatMap = monthCatTotals.get(previousMonth) ?? new Map();
    const positiveMonthSum = [...selectedCatMap.values()].reduce(
      (sum, entry) => sum + (entry.amountMinor > 0 ? entry.amountMinor : 0),
      0
    );

    const categories: SpendingCategorySummary[] = [...selectedCatMap.values()]
      .filter((entry) => entry.amountMinor !== 0 || entry.count > 0)
      .map((entry) => {
        const key = categoryKey(entry.categoryId);
        const prevEntry = prevCatMap.get(key);
        const previousMinor = prevEntry?.amountMinor ?? 0;
        const windowEntry = windowCatTotals.get(key);
        const avgWindowMinor =
          activeWindowMonths.length > 0 && windowEntry
            ? Math.round(windowEntry.totalMinor / activeWindowMonths.length)
            : 0;
        const sharePct =
          positiveMonthSum > 0 && entry.amountMinor > 0
            ? Math.round((entry.amountMinor * 1000) / positiveMonthSum) / 10
            : 0;
        return {
          categoryId: entry.categoryId,
          categoryName: entry.categoryName,
          amountMinor: entry.amountMinor,
          sharePct,
          transactionCount: entry.count,
          previousMonthMinor: previousMinor,
          deltaMinor: entry.amountMinor - previousMinor,
          avgWindowMinor
        };
      })
      .sort((a, b) => b.amountMinor - a.amountMinor || a.categoryName.localeCompare(b.categoryName));

    let uncategorizedOrOtherMinor = 0;
    let uncategorizedOrOtherCount = 0;
    for (const cat of categories) {
      if (isOtherOrUncategorized(cat.categoryId, cat.categoryName)) {
        uncategorizedOrOtherMinor += cat.amountMinor;
        uncategorizedOrOtherCount += cat.transactionCount;
      }
    }

    // Monthly series across the selected window.
    const monthlySeries: SpendingMonthSeriesPoint[] = windowMonths.map((m) => {
      const catMap = monthCatTotals.get(m) ?? new Map();
      const byCategory: SpendingMonthCategorySlice[] = topCategories.map((top) => {
        const entry = catMap.get(categoryKey(top.categoryId));
        return {
          categoryId: top.categoryId,
          categoryName: top.categoryName,
          amountMinor: Math.max(0, entry?.amountMinor ?? 0)
        };
      });
      let otherMinor = 0;
      for (const [key, entry] of catMap) {
        if (!topCatKeys.has(key) && entry.amountMinor > 0) {
          otherMinor += entry.amountMinor;
        }
      }
      return {
        month: m,
        shortLabel: shortMonthLabel(m),
        label: formatMonthLabel(m),
        totalMinor: monthTotals.get(m) ?? 0,
        byCategory,
        otherMinor
      };
    });

    // Daily cumulative pace (selected month vs previous month).
    const selectedActual = actualByMonth.get(input.month)!;
    const prevActual = actualByMonth.get(previousMonth)!;
    const totalDays = daysInMonth(input.month);
    const dailyCurrent = new Map<number, number>();
    const dailyPrev = new Map<number, number>();

    for (const c of selectedActual.contributions) {
      if (c.currency !== currency) continue;
      const dayNum = Number(c.date.slice(8, 10));
      if (Number.isInteger(dayNum) && dayNum >= 1 && dayNum <= 31) {
        dailyCurrent.set(dayNum, (dailyCurrent.get(dayNum) ?? 0) + c.amountMinor);
      }
    }
    for (const c of prevActual.contributions) {
      if (c.currency !== currency) continue;
      const dayNum = Number(c.date.slice(8, 10));
      if (Number.isInteger(dayNum) && dayNum >= 1 && dayNum <= 31) {
        const clamped = Math.min(dayNum, totalDays);
        dailyPrev.set(clamped, (dailyPrev.get(clamped) ?? 0) + c.amountMinor);
      }
    }

    const dailyCumulative: DailyCumulativePoint[] = [];
    let runningCur = 0;
    let runningPrev = 0;
    for (let d = 1; d <= totalDays; d += 1) {
      const todayAmt = dailyCurrent.get(d) ?? 0;
      runningCur += todayAmt;
      runningPrev += dailyPrev.get(d) ?? 0;
      dailyCumulative.push({
        day: d,
        dailyMinor: todayAmt,
        cumulativeMinor: runningCur,
        prevCumulativeMinor: runningPrev
      });
    }

    // Selected month itemized movements & top merchants.
    const pairedBankIds = new Set(selectedActual.pairs.map((p) => p.bankId));
    const merchantMap = new Map<string, MerchantSpendSummary>();
    const items: SpendingContributionItem[] = [];

    for (const c of selectedActual.contributions) {
      if (c.currency !== currency) continue;
      const { categoryId, categoryName } = resolveCategory(c.source, c.refId);
      const txn = c.source === "bank" ? txnById.get(c.refId) : undefined;
      const shared = c.source === "splitwise" ? sharedById.get(c.refId) : undefined;
      const description = txn?.description ?? shared?.description ?? "Movement";
      const paymentMethod: SpendingContributionItem["paymentMethod"] =
        c.source === "splitwise"
          ? "splitwise"
          : txn?.kind === "transfer_out"
            ? "transfer"
            : (txn?.paymentMethod ?? null);
      const isRefund = Boolean(txn?.isRefund) || c.amountMinor < 0;
      const isPaired = c.source === "bank" && pairedBankIds.has(c.refId);

      items.push({
        key: `${c.source}:${c.refId}:${c.amountMinor}`,
        source: c.source,
        refId: c.refId,
        date: c.date,
        description,
        categoryId,
        categoryName,
        amountMinor: c.amountMinor,
        paymentMethod,
        isRefund,
        isPaired
      });

      const grp = normalizeMerchantGroup(description);
      const existing = merchantMap.get(grp.key) ?? {
        key: grp.key,
        description: grp.label,
        categoryId,
        categoryName,
        amountMinor: 0,
        count: 0,
        paymentMethod
      };
      existing.amountMinor += c.amountMinor;
      existing.count += 1;
      merchantMap.set(grp.key, existing);
    }

    items.sort((a, b) => b.date.localeCompare(a.date) || b.amountMinor - a.amountMinor);

    const topMerchants = [...merchantMap.values()]
      .filter((m) => m.amountMinor > 0)
      .sort((a, b) => b.amountMinor - a.amountMinor || a.description.localeCompare(b.description))
      .slice(0, 8);

    return {
      currency,
      selectedMonthTotalMinor,
      previousMonthTotalMinor,
      momDeltaMinor,
      momDeltaPct,
      averageMonthlyMinor,
      uncategorizedOrOtherMinor,
      uncategorizedOrOtherCount,
      categories,
      topCategories,
      monthlySeries,
      dailyCumulative,
      topMerchants,
      items
    };
  });

  return {
    month: input.month,
    monthsCount,
    windowMonths,
    reports
  };
}
