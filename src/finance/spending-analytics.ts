import type { Currency, Transaction } from "@/src/db/repository";
import type { SavedSplitwiseExpense } from "@/src/splitwise/store";
import { calculateActualMonth, type ActualMonth, type PairRef } from "./actual-spending";
import { addMonths, formatMonthLabel, parseMonthKey, trailingMonths } from "./dates";
import { convertUsdToUyuMinor, convertUyuToUsdMinor } from "./display-money";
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
  ownDestinations?: ReadonlySet<string>;
  settlementTransferIds?: ReadonlySet<number>;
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
  const transferGuards = {
    ownDestinations: input.ownDestinations,
    settlementTransferIds: input.settlementTransferIds
  };
  for (const m of monthsToCompute) {
    const actual = calculateActualMonth(
      m,
      [...input.transactions],
      [...input.sharedExpenses],
      input.minorUnits,
      [...input.exclusions],
      [...input.confirmations],
      input.linkedTransferIds,
      transferGuards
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

export type UnifiedSpendingCategory = {
  categoryId: number | null;
  categoryName: string;
  uyuMinor: number | null;
  usdMinor: number | null;
  sharePct: number;
  transactionCount: number;
  previousUyuMinor: number | null;
  deltaUyuMinor: number | null;
  deltaUsdMinor: number | null;
  nativeBreakdown: Array<{ currency: string; amountMinor: number }>;
};

export type UnifiedSpendingOverview = {
  fxAvailable: boolean;
  hasUsdSpending: boolean;
  selectedMonthTotalUyuMinor: number | null;
  selectedMonthTotalUsdMinor: number | null;
  previousMonthTotalUyuMinor: number | null;
  previousMonthTotalUsdMinor: number | null;
  momDeltaUyuMinor: number | null;
  momDeltaUsdMinor: number | null;
  momDeltaPct: number | null;
  nativeTotals: Array<{ currency: string; amountMinor: number }>;
  unconvertedTotals: Array<{ currency: string; amountMinor: number }>;
  uncategorizedOrOtherUyuMinor: number | null;
  uncategorizedOrOtherUsdMinor: number | null;
  uncategorizedOrOtherCount: number;
  categories: UnifiedSpendingCategory[];
};

/**
 * Combines UYU and USD currency spending reports into a unified UYU + USD overview
 * for the selected month. Totals are computed as the exact sum of category amounts
 * so the Hero card and Donut center reconcile to the cent.
 * Fail-closed: if USD spending is non-zero and FX is unavailable, unified UYU/USD
 * totals are null instead of silently dropping USD.
 */
export function buildUnifiedSpendingOverview(
  report: MonthlySpendingReport,
  currencies: readonly Currency[],
  usdToUyuRate: number | null
): UnifiedSpendingOverview {
  const uyu = currencies.find((c) => c.code === "UYU") ?? null;
  const usd = currencies.find((c) => c.code === "USD") ?? null;
  const fxAvailable = Boolean(uyu && usd && usdToUyuRate && usdToUyuRate > 0);

  const uyuReport = report.reports.find((r) => r.currency === "UYU") ?? null;
  const usdReport = report.reports.find((r) => r.currency === "USD") ?? null;

  const nativeTotals: Array<{ currency: string; amountMinor: number }> = [];
  if (uyuReport && uyuReport.selectedMonthTotalMinor !== 0) {
    nativeTotals.push({ currency: "UYU", amountMinor: uyuReport.selectedMonthTotalMinor });
  }
  if (usdReport && usdReport.selectedMonthTotalMinor !== 0) {
    nativeTotals.push({ currency: "USD", amountMinor: usdReport.selectedMonthTotalMinor });
  }
  const unconvertedTotals = report.reports
    .filter((r) => r.currency !== "UYU" && r.currency !== "USD" && r.selectedMonthTotalMinor !== 0)
    .map((r) => ({ currency: r.currency, amountMinor: r.selectedMonthTotalMinor }));

  const hasUsdSpending = Boolean(
    usdReport &&
      (usdReport.selectedMonthTotalMinor !== 0 || usdReport.categories.some((c) => c.amountMinor !== 0))
  );
  const hasPrevUsdSpending = Boolean(usdReport && usdReport.previousMonthTotalMinor !== 0);

  type Acc = {
    categoryId: number | null;
    categoryName: string;
    uyuPart: number;
    usdPart: number;
    prevUyuPart: number;
    prevUsdPart: number;
    transactionCount: number;
  };

  const catMap = new Map<string, Acc>();
  const touch = (categoryId: number | null, categoryName: string): Acc => {
    const key = categoryKey(categoryId);
    const existing = catMap.get(key);
    if (existing) return existing;
    const created: Acc = {
      categoryId,
      categoryName,
      uyuPart: 0,
      usdPart: 0,
      prevUyuPart: 0,
      prevUsdPart: 0,
      transactionCount: 0
    };
    catMap.set(key, created);
    return created;
  };

  if (uyuReport) {
    for (const c of uyuReport.categories) {
      const acc = touch(c.categoryId, c.categoryName);
      acc.uyuPart += c.amountMinor;
      acc.prevUyuPart += c.previousMonthMinor;
      acc.transactionCount += c.transactionCount;
    }
  }
  if (usdReport) {
    for (const c of usdReport.categories) {
      const acc = touch(c.categoryId, c.categoryName);
      acc.usdPart += c.amountMinor;
      acc.prevUsdPart += c.previousMonthMinor;
      acc.transactionCount += c.transactionCount;
    }
  }

  const rawCategories = [...catMap.values()].map((acc) => {
    const nativeBreakdown: Array<{ currency: string; amountMinor: number }> = [];
    if (acc.uyuPart !== 0) nativeBreakdown.push({ currency: "UYU", amountMinor: acc.uyuPart });
    if (acc.usdPart !== 0) nativeBreakdown.push({ currency: "USD", amountMinor: acc.usdPart });

    let uyuMinor: number | null;
    let usdMinor: number | null;
    if (acc.usdPart !== 0) {
      if (fxAvailable && uyu && usd) {
        const usdAsUyu = convertUsdToUyuMinor(acc.usdPart, usd, uyu, usdToUyuRate)!;
        const uyuAsUsd = convertUyuToUsdMinor(acc.uyuPart, uyu, usd, usdToUyuRate)!;
        uyuMinor = acc.uyuPart + usdAsUyu;
        usdMinor = acc.usdPart + uyuAsUsd;
      } else {
        uyuMinor = null;
        usdMinor = null;
      }
    } else {
      uyuMinor = acc.uyuPart;
      usdMinor = fxAvailable && uyu && usd ? convertUyuToUsdMinor(acc.uyuPart, uyu, usd, usdToUyuRate) : null;
    }

    let previousUyuMinor: number | null;
    let previousUsdMinor: number | null;
    if (acc.prevUsdPart !== 0) {
      if (fxAvailable && uyu && usd) {
        previousUyuMinor = acc.prevUyuPart + convertUsdToUyuMinor(acc.prevUsdPart, usd, uyu, usdToUyuRate)!;
        previousUsdMinor = acc.prevUsdPart + convertUyuToUsdMinor(acc.prevUyuPart, uyu, usd, usdToUyuRate)!;
      } else {
        previousUyuMinor = null;
        previousUsdMinor = null;
      }
    } else {
      previousUyuMinor = acc.prevUyuPart;
      previousUsdMinor =
        fxAvailable && uyu && usd ? convertUyuToUsdMinor(acc.prevUyuPart, uyu, usd, usdToUyuRate) : null;
    }

    return {
      categoryId: acc.categoryId,
      categoryName: acc.categoryName,
      uyuMinor,
      usdMinor,
      sharePct: 0,
      transactionCount: acc.transactionCount,
      previousUyuMinor,
      deltaUyuMinor: uyuMinor !== null && previousUyuMinor !== null ? uyuMinor - previousUyuMinor : null,
      deltaUsdMinor: usdMinor !== null && previousUsdMinor !== null ? usdMinor - previousUsdMinor : null,
      nativeBreakdown
    };
  });

  const positiveUyuSum = rawCategories.reduce(
    (sum, c) => sum + (c.uyuMinor !== null && c.uyuMinor > 0 ? c.uyuMinor : 0),
    0
  );

  const categories: UnifiedSpendingCategory[] = rawCategories
    .map((c) => ({
      ...c,
      sharePct:
        positiveUyuSum > 0 && c.uyuMinor !== null && c.uyuMinor > 0
          ? Math.round((c.uyuMinor * 1000) / positiveUyuSum) / 10
          : 0
    }))
    .sort((a, b) => (b.uyuMinor ?? 0) - (a.uyuMinor ?? 0) || a.categoryName.localeCompare(b.categoryName));

  const canUnifyCurrent = !hasUsdSpending || fxAvailable;
  const selectedMonthTotalUyuMinor = canUnifyCurrent
    ? categories.reduce((sum, c) => sum + (c.uyuMinor ?? 0), 0)
    : null;
  const selectedMonthTotalUsdMinor = fxAvailable
    ? categories.reduce((sum, c) => sum + (c.usdMinor ?? 0), 0)
    : null;

  const prevUyuNative = uyuReport?.previousMonthTotalMinor ?? 0;
  const prevUsdNative = usdReport?.previousMonthTotalMinor ?? 0;
  const previousMonthTotalUyuMinor =
    !hasPrevUsdSpending
      ? prevUyuNative
      : fxAvailable && uyu && usd
        ? prevUyuNative + convertUsdToUyuMinor(prevUsdNative, usd, uyu, usdToUyuRate)!
        : null;
  const previousMonthTotalUsdMinor =
    fxAvailable && uyu && usd
      ? prevUsdNative + convertUyuToUsdMinor(prevUyuNative, uyu, usd, usdToUyuRate)!
      : null;

  const momDeltaUyuMinor =
    selectedMonthTotalUyuMinor !== null && previousMonthTotalUyuMinor !== null
      ? selectedMonthTotalUyuMinor - previousMonthTotalUyuMinor
      : null;
  const momDeltaUsdMinor =
    selectedMonthTotalUsdMinor !== null && previousMonthTotalUsdMinor !== null
      ? selectedMonthTotalUsdMinor - previousMonthTotalUsdMinor
      : null;
  const momDeltaPct =
    momDeltaUyuMinor !== null && previousMonthTotalUyuMinor !== null && previousMonthTotalUyuMinor > 0
      ? Math.round((momDeltaUyuMinor * 100) / previousMonthTotalUyuMinor)
      : null;

  let uncategorizedOrOtherUyuMinor: number | null = 0;
  let uncategorizedOrOtherUsdMinor: number | null = fxAvailable ? 0 : null;
  let uncategorizedOrOtherCount = 0;
  for (const cat of categories) {
    if (isOtherOrUncategorized(cat.categoryId, cat.categoryName)) {
      uncategorizedOrOtherCount += cat.transactionCount;
      if (cat.uyuMinor === null) {
        uncategorizedOrOtherUyuMinor = null;
      } else if (uncategorizedOrOtherUyuMinor !== null) {
        uncategorizedOrOtherUyuMinor += cat.uyuMinor;
      }
      if (cat.usdMinor === null) {
        uncategorizedOrOtherUsdMinor = null;
      } else if (uncategorizedOrOtherUsdMinor !== null) {
        uncategorizedOrOtherUsdMinor += cat.usdMinor;
      }
    }
  }

  return {
    fxAvailable,
    hasUsdSpending,
    selectedMonthTotalUyuMinor,
    selectedMonthTotalUsdMinor,
    previousMonthTotalUyuMinor,
    previousMonthTotalUsdMinor,
    momDeltaUyuMinor,
    momDeltaUsdMinor,
    momDeltaPct,
    nativeTotals,
    unconvertedTotals,
    uncategorizedOrOtherUyuMinor,
    uncategorizedOrOtherUsdMinor,
    uncategorizedOrOtherCount,
    categories
  };
}
