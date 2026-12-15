import type { UnifiedBalancePosition, UnifiedNativeBalanceRow } from "./cash-position";
import type {
  CurrencySpendingReport,
  MonthlySpendingReport,
  SpendingCategorySummary
} from "./spending-analytics";

export type OverviewAccountCurrency = "UYU" | "USD";

export type OverviewAccountSlice = {
  account: OverviewAccountCurrency;
  balanceRow: UnifiedNativeBalanceRow | null;
  spending: CurrencySpendingReport | null;
  spentTotalMinor: number;
  momDeltaMinor: number | null;
  momDeltaPct: number | null;
  categories: SpendingCategorySummary[];
  movementCount: number;
  uncategorizedOrOtherCount: number;
};

/** Normalizes an optional requested currency query param into the initial UYU/USD account. */
export function resolveInitialOverviewAccount(
  requestedCurrency?: string | null
): OverviewAccountCurrency {
  return requestedCurrency?.trim().toUpperCase() === "USD" ? "USD" : "UYU";
}

/**
 * Resolves the active Overview account (`UYU` or `USD`).
 * Holding `Cmd + Ctrl` always previews the opposite account without altering the pinned selection.
 */
export function resolveActiveOverviewAccount(
  pinnedAccount: OverviewAccountCurrency,
  holdSwitch: boolean
): OverviewAccountCurrency {
  if (!holdSwitch) return pinnedAccount;
  return pinnedAccount === "UYU" ? "USD" : "UYU";
}

/**
 * Selects strictly native per-account balance and spending slices for `account`.
 * Never converts or merges across currencies, and never falls back to another currency
 * when the selected account has no balance or spending records.
 */
export function selectOverviewAccountSlice(input: {
  account: OverviewAccountCurrency;
  balance: UnifiedBalancePosition;
  spendingReport: MonthlySpendingReport;
}): OverviewAccountSlice {
  const balanceRow =
    input.balance.native.find((row) => row.currency === input.account) ?? null;
  const spending =
    input.spendingReport.reports.find((report) => report.currency === input.account) ?? null;

  return {
    account: input.account,
    balanceRow,
    spending,
    spentTotalMinor: spending?.selectedMonthTotalMinor ?? 0,
    momDeltaMinor: spending ? spending.momDeltaMinor : null,
    momDeltaPct: spending ? spending.momDeltaPct : null,
    categories: spending?.categories ?? [],
    movementCount: spending?.items.length ?? 0,
    uncategorizedOrOtherCount: spending?.uncategorizedOrOtherCount ?? 0
  };
}
