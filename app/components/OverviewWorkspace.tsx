"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState, useTransition } from "react";
import { MoneyStack } from "@/app/components/MoneyStack";
import { SpendingAnalyticsSection, catSelectionKey } from "@/app/components/SpendingAnalyticsSection";
import { categoryColor, type CategoryOption } from "@/app/components/ui/CategoryPill";
import { AlertIcon } from "@/app/components/ui/Icons";
import { SplitWorkspace } from "@/app/components/ui/SplitWorkspace";
import { useToast } from "@/app/components/ui/ToastProvider";
import { formErrorMessage } from "@/src/actions/error-codes";
import { categorizeItauWithGeminiAction } from "@/src/actions/import-categories";
import type { Currency } from "@/src/db/repository";
import type { UnifiedBalancePosition } from "@/src/finance/cash-position";
import type { DisplayMoneyValue } from "@/src/finance/display-money";
import { formatMoney } from "@/src/finance/money";
import {
  resolveActiveOverviewAccount,
  resolveInitialOverviewAccount,
  selectOverviewAccountSlice,
  type OverviewAccountCurrency
} from "@/src/finance/overview-account";
import type { MonthlySpendingReport, SpendingCategorySummary } from "@/src/finance/spending-analytics";

export type OverviewAttentionItem = {
  key: string;
  label: string;
  detail: string;
  tone: "warn" | "danger" | "accent";
  href: string;
};

export type OverviewPlanBar = {
  currency: string;
  plannedFormatted: string | null;
  observedFormatted: string;
  differenceFormatted: string | null;
  status: "under" | "on-plan" | "over" | "no-plan";
  plannedPercent: number;
  observedPercent: number;
};

export type OverviewTrendPoint = {
  month: string;
  label: string;
  incomeValues: DisplayMoneyValue[];
  expenseValues: DisplayMoneyValue[];
  netValues: DisplayMoneyValue[];
  incomePct: number;
  expensePct: number;
};

export type OverviewCategoryMix = {
  name: string;
  values: DisplayMoneyValue[];
  pct: number;
};

export type OverviewInspectorData = {
  monthLabel: string;
  obligationsPaid: number;
  obligationsTotal: number;
  obligationsOverdue: number;
  visaStatementsCount: number;
  visaSummary: string | null;
  cardClosedOn?: string | null;
  autoCharged: number;
  autoTotal: number;
  autoPriceChanged: number;
  autoMissed: number;
  syncHealth: Array<{ label: string; status: "ok" | "warn" | "error" | "idle"; detail: string }>;
};

type Props = {
  month: string;
  monthLabel: string;
  prevMonth: string;
  prevMonthShortLabel: string;
  nextMonth: string;
  todayMonth: string;
  baseCurrencyCode: string;
  unifiedBalance: UnifiedBalancePosition;
  spendingProvisional: boolean;
  attention: OverviewAttentionItem[];
  planBars: OverviewPlanBar[];
  cardCycleLabel?: string | null;
  spendingReport: MonthlySpendingReport;
  currencies: Currency[];
  expenseCategories: CategoryOption[];
  initialSpendingCurrency: string;
  geminiConfigured: boolean;
  trend: OverviewTrendPoint[];
  categoryMix: OverviewCategoryMix[];
  incomeSummary: DisplayMoneyValue[];
  committedExpenseSummary: DisplayMoneyValue[];
  projectedNetSummary: DisplayMoneyValue[];
  inspector: OverviewInspectorData;
};

function fmtCurrency(amountMinor: number, code: string, currencies: Currency[]): string {
  const unit = currencies.find((c) => c.code === code);
  return unit ? formatMoney(amountMinor, unit) : `${code} ${amountMinor}`;
}

function fmtCompact(amountMinor: number, code: string, currencies: Currency[]): string {
  const unit = currencies.find((c) => c.code === code);
  const minorUnit = unit?.minorUnit ?? 2;
  const major = amountMinor / 10 ** minorUnit;
  const prefix = code === "UYU" ? "$" : `${code} `;
  const sign = major < 0 ? "-" : "";
  const abs = Math.abs(major);
  if (abs >= 1_000_000) return `${sign}${prefix}${(abs / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) return `${sign}${prefix}${(abs / 1_000).toFixed(abs >= 10_000 ? 0 : 1)}k`;
  return `${sign}${prefix}${Math.round(abs)}`;
}

export function OverviewWorkspace(props: Props) {
  const router = useRouter();
  const { notify } = useToast();
  const [isCategorizing, startCategorize] = useTransition();
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [expandSignal, setExpandSignal] = useState(0);
  const [pinnedAccount, setPinnedAccount] = useState<OverviewAccountCurrency>(() =>
    resolveInitialOverviewAccount(props.initialSpendingCurrency)
  );
  const [holdSwitch, setHoldSwitch] = useState(false);
  const [extraSpendingCurrency, setExtraSpendingCurrency] = useState<string | null>(() => {
    const requested = props.initialSpendingCurrency.trim().toUpperCase();
    return requested !== "UYU" && requested !== "USD" ? requested : null;
  });
  const [focusedCategoryKey, setFocusedCategoryKey] = useState<string | null>(null);
  const [onlyUncategorized, setOnlyUncategorized] = useState(false);

  // Global Cmd + Ctrl hold-to-switch between UYU and USD accounts (macOS Meta + Control)
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.repeat) return;
      if (e.metaKey && e.ctrlKey) {
        setHoldSwitch(true);
      }
    }
    function onKeyUp(e: KeyboardEvent) {
      setHoldSwitch(e.metaKey && e.ctrlKey);
    }
    function clearHold() {
      setHoldSwitch(false);
    }
    function onVisibilityChange() {
      if (document.hidden) setHoldSwitch(false);
    }
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", clearHold);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", clearHold);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);

  const activeAccount = resolveActiveOverviewAccount(pinnedAccount, holdSwitch);
  const otherAccount: OverviewAccountCurrency = activeAccount === "UYU" ? "USD" : "UYU";
  const isUsdAccount = activeAccount === "USD";
  const accountSlice = selectOverviewAccountSlice({
    account: activeAccount,
    balance: props.unifiedBalance,
    spendingReport: props.spendingReport
  });
  const effectiveSpendingCurrency =
    holdSwitch || !extraSpendingCurrency ? activeAccount : extraSpendingCurrency;
  const currencyQuery = pinnedAccount === "USD" ? "&currency=USD" : "";

  const handleToggleAccount = () => {
    setPinnedAccount((prev) => (prev === "UYU" ? "USD" : "UYU"));
    setExtraSpendingCurrency(null);
    setFocusedCategoryKey(null);
    setOnlyUncategorized(false);
  };

  const handleSelectSpendingCurrency = (code: string) => {
    if (code === "UYU" || code === "USD") {
      setPinnedAccount(code);
      setExtraSpendingCurrency(null);
    } else {
      setExtraSpendingCurrency(code);
    }
  };

  const toggleCategoryFocus = (categoryId: number | null) => {
    const key = catSelectionKey(categoryId);
    const nextKey = focusedCategoryKey === key ? null : key;
    setOnlyUncategorized(false);
    setExtraSpendingCurrency(null);
    setFocusedCategoryKey(nextKey);
  };

  const toggleOnlyUncategorized = () => {
    const next = !onlyUncategorized;
    setFocusedCategoryKey(null);
    setExtraSpendingCurrency(null);
    setOnlyUncategorized(next);
    if (next) {
      const el = document.getElementById("spending-movements");
      if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  };

  const handleGeminiCategorize = () => {
    startCategorize(async () => {
      const res = await categorizeItauWithGeminiAction({ month: props.month });
      if (!res.ok) {
        notify(formErrorMessage(res.errorCode) ?? "Could not categorize merchants.", { tone: "error" });
        return;
      }
      const { categorizedMerchants, updatedTransactions, skippedLowConfidence, appliedFromRules, skippedUnauthenticated } =
        res.data;
      if (updatedTransactions === 0) {
        const reason =
          skippedUnauthenticated > 0
            ? `Skipped ${skippedUnauthenticated} unverified notice(s) — only verified Itaú notices are categorized.`
            : skippedLowConfidence > 0
              ? `Gemini left ${skippedLowConfidence} merchant(s) in Other for manual review.`
              : "No new verified Itaú merchants needed categorization this month.";
        notify(reason);
      } else {
        const parts = [`Updated ${updatedTransactions} movement(s)`];
        if (categorizedMerchants > 0) parts.push(`${categorizedMerchants} merchant(s) via Gemini`);
        if (appliedFromRules > 0) parts.push(`${appliedFromRules} from local rules`);
        if (skippedLowConfidence > 0) parts.push(`${skippedLowConfidence} left for review`);
        notify(parts.join(" · "));
        router.refresh();
      }
    });
  };

  // Hero 1: Account balance (native UYU or native USD — never converted across accounts)
  const balanceRow = accountSlice.balanceRow;
  const balanceProvisional =
    balanceRow !== null &&
    props.unifiedBalance.quality.ambiguous + props.unifiedBalance.quality.omitted > 0;

  // Hero 2: Spent this month (native UYU or native USD)
  const spentHeading =
    props.month === props.todayMonth ? "Spent this month" : `Spent in ${props.monthLabel}`;
  const momPct = accountSlice.momDeltaPct;
  const momDeltaMinor = accountSlice.momDeltaMinor;
  const momSign = momPct !== null ? (momPct > 0 ? "+" : momPct < 0 ? "−" : "") : "";
  const momLabel =
    momPct !== null
      ? `${momSign}${Math.abs(momPct)}% vs ${props.prevMonthShortLabel}`
      : momDeltaMinor !== null && momDeltaMinor !== 0
        ? `${momDeltaMinor > 0 ? "+" : "−"}${fmtCurrency(Math.abs(momDeltaMinor), activeAccount, props.currencies)} vs ${props.prevMonthShortLabel}`
        : null;

  const maxCategoryVal = Math.max(
    ...accountSlice.categories.map((entry) => Math.max(0, entry.amountMinor)),
    1
  );

  const accountPlanBars = props.planBars.filter((bar) => bar.currency === activeAccount);

  const center = (
    <>
      <header className="ws-header">
        <div>
          <h1 className="ws-title">{props.monthLabel}</h1>
          <p className="ws-subtitle">Overview · {activeAccount} account</p>
        </div>
        <div className="ws-actions">
          <button
            type="button"
            className={`fx-mode-pill ${isUsdAccount ? "active" : ""}`}
            aria-pressed={isUsdAccount}
            onClick={handleToggleAccount}
            title={`Viewing ${activeAccount} account. Hold ⌘⌃ to preview ${otherAccount} account, or click to switch to ${otherAccount}.`}
          >
            {`${activeAccount} · Hold ⌘⌃ for ${otherAccount}`}
          </button>
          <nav className="month-picker" aria-label="Choose month">
            <Link href={`/?month=${props.prevMonth}${currencyQuery}`} aria-label="Previous month">
              ←
            </Link>
            <Link href={`/?month=${props.todayMonth}${currencyQuery}`}>Today</Link>
            <Link href={`/?month=${props.nextMonth}${currencyQuery}`} aria-label="Next month">
              →
            </Link>
          </nav>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => {
              setExpandSignal((n) => n + 1);
              setInspectorOpen(true);
            }}
          >
            Summary
          </button>
        </div>
      </header>

      {/* Section 1 — Top Hero Strip: Account balance + Spent this month */}
      <section aria-label="Key totals">
        <div className="overview-hero-grid">
          <div className="kpi-card overview-hero-card">
            <div className="kpi-label">
              <span>Balance · {activeAccount}</span>
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                {balanceProvisional ? <span className="badge badge-warn">Provisional</span> : null}
                <Link href="/settings?tab=balance" className="subtle">
                  Update balance →
                </Link>
              </div>
            </div>
            {!balanceRow ? (
              <>
                <div className="overview-hero-value">
                  <Link href="/settings?tab=balance" style={{ color: "var(--accent)" }}>
                    Set your {activeAccount} balance
                  </Link>
                </div>
                <div className="subtle">Add your current {activeAccount} balance to track cash flow.</div>
              </>
            ) : (
              <>
                <div className="overview-hero-value">
                  {fmtCurrency(balanceRow.balanceMinor, activeAccount, props.currencies)}
                </div>
                <div className="subtle" style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                  <span className="mono">
                    {balanceRow.isUnanchored
                      ? `Net ${activeAccount} movements since ${balanceRow.asOfDate} · No ${activeAccount} opening balance`
                      : `${activeAccount} account · since ${balanceRow.asOfDate}`}
                  </span>
                </div>
              </>
            )}
          </div>

          <Link
            href={`/plan-vs-actual?month=${props.month}&currency=${activeAccount}`}
            className="kpi-card kpi-card-link overview-hero-card"
          >
            <div className="kpi-label">
              <span>{spentHeading} · {activeAccount}</span>
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                {props.spendingProvisional ? <span className="badge badge-warn">Provisional</span> : null}
                <span className="subtle">Breakdown →</span>
              </div>
            </div>
            <div className="overview-hero-value">
              {fmtCurrency(accountSlice.spentTotalMinor, activeAccount, props.currencies)}
            </div>
            <div className="subtle" style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
              <span className="mono">
                {accountSlice.movementCount > 0
                  ? `${accountSlice.movementCount} movement${accountSlice.movementCount === 1 ? "" : "s"}`
                  : `No ${activeAccount} spending in ${props.monthLabel}`}
              </span>
              {momLabel ? (
                <span
                  className="mono"
                  style={{
                    color:
                      momDeltaMinor !== null && momDeltaMinor > 0
                        ? "var(--danger)"
                        : momDeltaMinor !== null && momDeltaMinor < 0
                          ? "var(--ok)"
                          : "var(--text-3)",
                    fontWeight: 600
                  }}
                >
                  {momLabel}
                </span>
              ) : null}
            </div>
          </Link>
        </div>
      </section>

      {/* Section 2 — Where your money went (Native UYU / USD Account Donut + Ranked Categories) */}
      <section className="card" aria-label="Where your money went">
        <div className="card-header" style={{ flexWrap: "wrap", gap: 8 }}>
          <div>
            <h2 className="card-title">Where your money went · {props.monthLabel}</h2>
            <span className="subtle">
              Click any category to filter {activeAccount} movements and isolate its monthly trend
            </span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            {accountSlice.uncategorizedOrOtherCount > 0 ? (
              <button
                type="button"
                className={`spending-legend-pill ${onlyUncategorized ? "active" : ""}`}
                onClick={toggleOnlyUncategorized}
              >
                <span>Other / Uncategorized</span>
                <span className="badge badge-warn">{accountSlice.uncategorizedOrOtherCount}</span>
              </button>
            ) : null}
            {props.geminiConfigured && accountSlice.uncategorizedOrOtherCount > 0 ? (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={isCategorizing}
                onClick={handleGeminiCategorize}
              >
                {isCategorizing ? "Categorizing…" : "Auto-categorize with Gemini"}
              </button>
            ) : null}
            <span className="mono subtle">{activeAccount}</span>
          </div>
        </div>

        {accountSlice.categories.length === 0 ? (
          <p className="muted" style={{ margin: 0 }}>
            No {activeAccount} spending recorded in {props.monthLabel}.
          </p>
        ) : (
          <div className="spending-split">
            <AccountCategoryDonut
              categories={accountSlice.categories}
              totalMinor={accountSlice.spentTotalMinor}
              currency={activeAccount}
              currencies={props.currencies}
              focusedKey={focusedCategoryKey}
              onSelect={toggleCategoryFocus}
            />
            <div className="spending-cat-list">
              {accountSlice.categories.map((cat) => {
                const key = catSelectionKey(cat.categoryId);
                const isFocused = focusedCategoryKey === key;
                const color = categoryColor(cat.categoryId);
                const widthPct = cat.amountMinor > 0 ? Math.max(2, Math.round((cat.amountMinor / maxCategoryVal) * 100)) : 0;

                return (
                  <button
                    key={key}
                    type="button"
                    className={`spending-cat-row ${isFocused ? "selected" : ""}`}
                    onClick={() => toggleCategoryFocus(cat.categoryId)}
                  >
                    <div className="spending-cat-top">
                      <span className="spending-cat-name">
                        <span className="cat-dot" style={{ background: color }} />
                        <span>{cat.categoryName}</span>
                        <span className="subtle">({cat.transactionCount})</span>
                      </span>
                      <span className="spending-cat-right mono">
                        <span>{fmtCurrency(cat.amountMinor, activeAccount, props.currencies)}</span>
                        <span className="subtle">{cat.sharePct.toFixed(1)}%</span>
                      </span>
                    </div>
                    <div className="progress-track">
                      <div className="progress-fill" style={{ width: `${widthPct}%`, background: color }} />
                    </div>
                    <div className="spending-cat-meta subtle">
                      <span>
                        vs {props.prevMonthShortLabel}:{" "}
                        <span
                          className="mono"
                          style={{
                            color:
                              cat.deltaMinor > 0
                                ? "var(--danger)"
                                : cat.deltaMinor < 0
                                  ? "var(--ok)"
                                  : "var(--text-3)"
                          }}
                        >
                          {cat.deltaMinor > 0 ? "+" : ""}
                          {fmtCurrency(cat.deltaMinor, activeAccount, props.currencies)}
                        </span>
                      </span>
                      {cat.avgWindowMinor > 0 ? (
                        <span className="mono">
                          {props.spendingReport.monthsCount}m avg{" "}
                          {fmtCurrency(cat.avgWindowMinor, activeAccount, props.currencies)}
                        </span>
                      ) : null}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </section>

      {/* Section 3 — Needs Attention Queue */}
      {props.attention.length > 0 ? (
        <section aria-label="Needs attention">
          <div className="section-label">
            <span>Needs attention ({props.attention.length})</span>
          </div>
          <div className="attention-strip">
            {props.attention.map((item) => (
              <Link key={item.key} href={item.href} className="attention-item">
                <div style={{ display: "flex", alignItems: "center", gap: 9, minWidth: 0 }}>
                  <AlertIcon
                    size={15}
                    style={{
                      color:
                        item.tone === "danger"
                          ? "var(--danger)"
                          : item.tone === "warn"
                            ? "var(--warn)"
                            : "var(--accent)",
                      flexShrink: 0
                    }}
                  />
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 600 }}>{item.label}</div>
                    <div className="subtle">{item.detail}</div>
                  </div>
                </div>
                <span className="subtle">Review →</span>
              </Link>
            ))}
          </div>
        </section>
      ) : null}

      {/* Section 4 — Spent vs Plan (links to full-page /plan-vs-actual reconciliation) */}
      <section className="card" aria-label="Spent versus plan">
        <div className="card-header" style={{ flexWrap: "wrap", gap: 8 }}>
          <div>
            <h2 className="card-title">Spent vs plan</h2>
            <span className="subtle">
              {props.cardCycleLabel
                ? `${props.cardCycleLabel} · open a currency for full breakdown`
                : "Open a currency to see which commitments and movements drove the difference"}
            </span>
          </div>
          <Link href={`/plan-vs-actual?month=${props.month}&currency=${activeAccount}`} className="subtle">
            Full comparison →
          </Link>
        </div>
        {accountPlanBars.length === 0 ? (
          <p className="muted" style={{ margin: 0 }}>
            No budgeted {activeAccount} commitments or spending in {props.monthLabel}.
          </p>
        ) : (
          accountPlanBars.map((bar) => (
            <Link
              href={`/plan-vs-actual?month=${props.month}&currency=${bar.currency}`}
              className="bar-row bar-row-btn"
              key={bar.currency}
            >
              <div className="bar-row-top">
                <span className="mono" style={{ fontWeight: 600 }}>
                  {bar.currency}
                </span>
                <span className="mono">
                  {bar.observedFormatted}
                  {bar.plannedFormatted ? (
                    <span className="muted"> / {bar.plannedFormatted}</span>
                  ) : (
                    <span className="muted"> (unplanned)</span>
                  )}
                </span>
              </div>
              <div className="progress-track">
                <div
                  className={`progress-fill ${
                    bar.status === "over" ? "danger" : bar.status === "on-plan" ? "warn" : "ok"
                  }`}
                  style={{ width: `${bar.observedPercent}%` }}
                />
              </div>
              <div className="bar-row-foot subtle">
                <span>
                  {bar.differenceFormatted ? (
                    <>
                      {bar.status === "over"
                        ? "Over plan by "
                        : bar.status === "under"
                          ? "Under plan by "
                          : "On plan · "}
                      <span className="mono">{bar.differenceFormatted}</span>
                    </>
                  ) : (
                    "No budgeted commitments in this currency"
                  )}
                </span>
                <span>Open breakdown →</span>
              </div>
            </Link>
          ))
        )}
      </section>

      {/* Section 5 — Spending trends & movements (lower analytics without duplicate KPIs/donut) */}
      <SpendingAnalyticsSection
        report={props.spendingReport}
        monthLabel={props.monthLabel}
        prevMonth={props.prevMonth}
        currencies={props.currencies}
        categories={props.expenseCategories}
        selectedCurrency={effectiveSpendingCurrency}
        onSelectCurrency={handleSelectSpendingCurrency}
        focusedCategoryKey={focusedCategoryKey}
        onFocusCategoryKey={setFocusedCategoryKey}
        geminiConfigured={props.geminiConfigured}
        hideTopSummary
        onlyUncategorized={onlyUncategorized}
        onToggleOnlyUncategorized={setOnlyUncategorized}
      />

      {/* Section 6 — Planned projection & 6-month planned trend */}
      <section aria-label="Monthly projection">
        <div className="section-label">
          <span>Planned projection ({props.baseCurrencyCode})</span>
        </div>
        <div className="kpi-grid">
          <Link href="/settings?tab=income" className="kpi-card kpi-card-link">
            <div className="kpi-label">
              <span>Planned income</span>
              <span className="subtle">Edit →</span>
            </div>
            <div className="kpi-value">
              <MoneyStack values={props.incomeSummary} />
            </div>
          </Link>
          <Link href={`/commitments?month=${props.month}`} className="kpi-card kpi-card-link">
            <div className="kpi-label">
              <span>Committed commitments</span>
              <span className="subtle">Open →</span>
            </div>
            <div className="kpi-value">
              <MoneyStack values={props.committedExpenseSummary} />
            </div>
          </Link>
          <Link href="/plans" className="kpi-card kpi-card-link">
            <div className="kpi-label">
              <span>Projected net</span>
              <span className="subtle">Plans →</span>
            </div>
            <div className="kpi-value">
              <MoneyStack values={props.projectedNetSummary} />
            </div>
          </Link>
        </div>
      </section>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: 12 }}>
        <section className="card" aria-label="Six month trend">
          <div className="card-header">
            <h2 className="card-title">6-month planned trend</h2>
            <span className="subtle">Click a month to open its breakdown</span>
          </div>
          <div className="sparkbars" style={{ height: 110 }}>
            {props.trend.map((pt) => (
              <Link
                className="sparkbar-col"
                key={pt.month}
                href={`/plan-vs-actual?month=${pt.month}`}
                title={`Open ${pt.label} Spent vs Plan breakdown`}
              >
                <div style={{ display: "flex", alignItems: "flex-end", gap: 3, width: "100%", height: "100%" }}>
                  <div
                    className="sparkbar-fill ok-bar"
                    style={{ height: `${Math.max(6, pt.incomePct)}%` }}
                  />
                  <div
                    className="sparkbar-fill"
                    style={{ height: `${Math.max(6, pt.expensePct)}%` }}
                  />
                </div>
                <span className="sparkbar-lbl">{pt.month.slice(5)}</span>
              </Link>
            ))}
          </div>
        </section>

        <section className="card" aria-label="Planned spend mix">
          <div className="card-header">
            <h2 className="card-title">Planned spend by category</h2>
            <Link href={`/commitments?month=${props.month}`} className="subtle">
              Edit →
            </Link>
          </div>
          {props.categoryMix.length === 0 ? (
            <p className="muted" style={{ margin: 0 }}>
              No budgeted commitments yet.
            </p>
          ) : (
            props.categoryMix.slice(0, 6).map((item) => (
              <Link
                href={`/commitments?month=${props.month}&q=${encodeURIComponent(item.name)}`}
                className="bar-row bar-row-btn"
                key={item.name}
              >
                <div className="bar-row-top">
                  <span>{item.name}</span>
                  <MoneyStack values={item.values} />
                </div>
                <div className="progress-track">
                  <div className="progress-fill" style={{ width: `${item.pct}%` }} />
                </div>
              </Link>
            ))
          )}
        </section>
      </div>
    </>
  );

  const inspector = (
    <>
      <div className="insp-section">
        <div className="section-label">{props.inspector.monthLabel} Summary</div>
        <div className="evidence-box">
          <div className="insp-kv">
            <span className="insp-kv-label">Obligations paid</span>
            <Link href={`/commitments?tab=due&month=${props.month}`} className="insp-kv-val mono">
              {props.inspector.obligationsPaid} / {props.inspector.obligationsTotal}
            </Link>
          </div>
          {props.inspector.obligationsOverdue > 0 ? (
            <div className="insp-kv">
              <span className="insp-kv-label">Overdue</span>
              <Link href={`/commitments?tab=due&month=${props.month}`} className="badge badge-danger">
                {props.inspector.obligationsOverdue} overdue
              </Link>
            </div>
          ) : null}
          {props.inspector.cardClosedOn ? (
            <div className="insp-kv">
              <span className="insp-kv-label">Card closed</span>
              <Link
                href={`/commitments?tab=due&month=${props.month}#visa-statements-title`}
                className="insp-kv-val mono"
              >
                {props.inspector.cardClosedOn}
              </Link>
            </div>
          ) : null}
          {props.inspector.visaStatementsCount > 0 ? (
            <div className="insp-kv">
              <span className="insp-kv-label">Visa due</span>
              <Link href={`/commitments?tab=due&month=${props.month}#visa-statements-title`} className="insp-kv-val mono">
                {props.inspector.visaSummary}
              </Link>
            </div>
          ) : null}
          <Link href={`/commitments?tab=due&month=${props.month}`} className="btn btn-secondary btn-sm">
            Open Obligations
          </Link>
        </div>
      </div>

      <div className="insp-section">
        <div className="section-label">Auto Subscriptions</div>
        <div className="evidence-box">
          <div className="insp-kv">
            <span className="insp-kv-label">Charged this month</span>
            <Link href={`/commitments?tab=auto&month=${props.month}`} className="insp-kv-val mono">
              {props.inspector.autoCharged} / {props.inspector.autoTotal}
            </Link>
          </div>
          {props.inspector.autoPriceChanged > 0 ? (
            <div className="insp-kv">
              <span className="insp-kv-label">Price changes</span>
              <Link href={`/commitments?tab=auto&month=${props.month}`} className="badge badge-warn">
                {props.inspector.autoPriceChanged} alert
              </Link>
            </div>
          ) : null}
          {props.inspector.autoMissed > 0 ? (
            <div className="insp-kv">
              <span className="insp-kv-label">Missed charges</span>
              <Link href={`/commitments?tab=auto&month=${props.month}`} className="badge badge-danger">
                {props.inspector.autoMissed} missed
              </Link>
            </div>
          ) : null}
          <Link href={`/commitments?tab=auto&month=${props.month}`} className="btn btn-secondary btn-sm">
            Inspect Subscriptions
          </Link>
        </div>
      </div>

      <div className="insp-section">
        <div className="section-label">Sync Health</div>
        {props.inspector.syncHealth.map((s) => (
          <Link href="/settings?tab=setup" className="insp-kv" key={s.label}>
            <span className="insp-kv-label">{s.label}</span>
            <span
              className={`badge ${
                s.status === "ok"
                  ? "badge-ok"
                  : s.status === "error"
                    ? "badge-danger"
                    : s.status === "warn"
                      ? "badge-warn"
                      : "badge-neutral"
              }`}
              title={s.detail}
            >
              {s.detail}
            </span>
          </Link>
        ))}
        <Link href="/settings?tab=setup" className="subtle" style={{ marginTop: 4 }}>
          View integration setup →
        </Link>
      </div>
    </>
  );

  return (
    <SplitWorkspace
      center={center}
      inspector={inspector}
      inspectorOpen={inspectorOpen}
      inspectorTitle={`${props.monthLabel} Summary`}
      onCloseInspector={() => setInspectorOpen(false)}
      expandSignal={expandSignal}
    />
  );
}

function AccountCategoryDonut({
  categories,
  totalMinor,
  currency,
  currencies,
  focusedKey,
  onSelect
}: {
  categories: SpendingCategorySummary[];
  totalMinor: number;
  currency: OverviewAccountCurrency;
  currencies: Currency[];
  focusedKey: string | null;
  onSelect: (categoryId: number | null) => void;
}) {
  const radius = 66;
  const circumference = 2 * Math.PI * radius;

  const segments = useMemo(() => {
    const positive = categories.filter((c) => c.amountMinor > 0);
    const total = positive.reduce((sum, c) => sum + c.amountMinor, 0);
    if (total <= 0) return [];
    let offset = 0;
    return positive.map((cat) => {
      const length = (cat.amountMinor / total) * circumference;
      const seg = {
        key: catSelectionKey(cat.categoryId),
        categoryId: cat.categoryId,
        categoryName: cat.categoryName,
        amountMinor: cat.amountMinor,
        sharePct: cat.sharePct,
        color: categoryColor(cat.categoryId),
        dashArray: `${Math.max(1.5, length - 1.5)} ${circumference}`,
        dashOffset: -offset
      };
      offset += length;
      return seg;
    });
  }, [categories, circumference]);

  const focusedSeg = focusedKey ? segments.find((s) => s.key === focusedKey) : null;

  return (
    <div className="spending-donut-wrap">
      <svg viewBox="0 0 180 180" className="spending-donut-svg" role="img" aria-label={`${currency} spending by category donut chart`}>
        <circle cx="90" cy="90" r={radius} fill="none" stroke="var(--surface-2)" strokeWidth="22" />
        <g transform="rotate(-90 90 90)">
          {segments.map((seg) => {
            const dimmed = focusedKey !== null && focusedKey !== seg.key;
            return (
              <circle
                key={seg.key}
                cx="90"
                cy="90"
                r={radius}
                fill="none"
                stroke={seg.color}
                strokeWidth={focusedKey === seg.key ? 26 : 22}
                strokeDasharray={seg.dashArray}
                strokeDashoffset={seg.dashOffset}
                opacity={dimmed ? 0.28 : 1}
                style={{ cursor: "pointer", transition: "opacity 140ms ease, stroke-width 140ms ease" }}
                onClick={() => onSelect(seg.categoryId)}
              >
                <title>
                  {seg.categoryName}: {fmtCurrency(seg.amountMinor, currency, currencies)} ({seg.sharePct.toFixed(1)}%)
                </title>
              </circle>
            );
          })}
        </g>
        <text x="90" y="84" textAnchor="middle" className="donut-center-label">
          {focusedSeg ? focusedSeg.categoryName.slice(0, 14) : `${currency} spent`}
        </text>
        <text x="90" y="103" textAnchor="middle" className="donut-center-val">
          {fmtCompact(focusedSeg ? focusedSeg.amountMinor : totalMinor, currency, currencies)}
        </text>
      </svg>
    </div>
  );
}
