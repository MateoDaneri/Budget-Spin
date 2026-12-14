"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState, useTransition } from "react";
import { CategoryPill, categoryColor, type CategoryOption } from "@/app/components/ui/CategoryPill";
import { useToast } from "@/app/components/ui/ToastProvider";
import { formErrorMessage } from "@/src/actions/error-codes";
import { categorizeItauWithGeminiAction } from "@/src/actions/import-categories";
import type { Currency } from "@/src/db/repository";
import { formatMoney } from "@/src/finance/money";
import type { CurrencySpendingReport, MonthlySpendingReport } from "@/src/finance/spending-analytics";

type Props = {
  report: MonthlySpendingReport;
  monthLabel: string;
  prevMonth: string;
  nextMonth: string;
  todayMonth: string;
  currencies: Currency[];
  categories: CategoryOption[];
  initialCurrency: string;
  geminiConfigured: boolean;
};

const OTHER_SLICE_COLOR = "#64748b";

function fmt(amountMinor: number, currencyCode: string, currencies: Currency[]): string {
  const unit = currencies.find((c) => c.code === currencyCode);
  return unit ? formatMoney(amountMinor, unit) : `${currencyCode} ${amountMinor}`;
}

function fmtCompact(amountMinor: number, currencyCode: string, currencies: Currency[]): string {
  const unit = currencies.find((c) => c.code === currencyCode);
  const minorUnit = unit?.minorUnit ?? 2;
  const major = amountMinor / 10 ** minorUnit;
  const prefix = currencyCode === "UYU" ? "$" : `${currencyCode} `;
  const sign = major < 0 ? "-" : "";
  const abs = Math.abs(major);
  if (abs >= 1_000_000) return `${sign}${prefix}${(abs / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) return `${sign}${prefix}${(abs / 1_000).toFixed(abs >= 10_000 ? 0 : 1)}k`;
  return `${sign}${prefix}${Math.round(abs)}`;
}

function catSelectionKey(categoryId: number | null): string {
  return categoryId === null ? "uncat" : String(categoryId);
}

function paymentBadgeLabel(method: "credit" | "debit" | "splitwise" | null): string | null {
  if (method === "credit") return "Credit";
  if (method === "debit") return "Debit";
  if (method === "splitwise") return "Splitwise";
  return null;
}

export function SpendingWorkspace(props: Props) {
  const router = useRouter();
  const { notify } = useToast();
  const [isCategorizing, startCategorize] = useTransition();
  const availableCurrencies = props.report.reports.map((r) => r.currency);
  const [selectedCurrency, setSelectedCurrency] = useState<string>(
    availableCurrencies.includes(props.initialCurrency)
      ? props.initialCurrency
      : (availableCurrencies[0] ?? "UYU")
  );
  const [focusedCategoryKey, setFocusedCategoryKey] = useState<string | null>(null);
  const [onlyUncategorized, setOnlyUncategorized] = useState(false);
  const [hoveredMonth, setHoveredMonth] = useState<string | null>(null);

  const activeReport: CurrencySpendingReport | null =
    props.report.reports.find((r) => r.currency === selectedCurrency) ?? props.report.reports[0] ?? null;

  const focusedCategory = useMemo(() => {
    if (!activeReport || !focusedCategoryKey) return null;
    const fromMonth = activeReport.categories.find((c) => catSelectionKey(c.categoryId) === focusedCategoryKey);
    if (fromMonth) return { categoryId: fromMonth.categoryId, categoryName: fromMonth.categoryName };
    const fromTop = activeReport.topCategories.find((c) => catSelectionKey(c.categoryId) === focusedCategoryKey);
    if (fromTop) return { categoryId: fromTop.categoryId, categoryName: fromTop.categoryName };
    return null;
  }, [activeReport, focusedCategoryKey]);

  const toggleCategoryFocus = (categoryId: number | null) => {
    const key = catSelectionKey(categoryId);
    setOnlyUncategorized(false);
    setFocusedCategoryKey((prev) => (prev === key ? null : key));
  };

  const handleCurrencyChange = (code: string) => {
    setSelectedCurrency(code);
    setFocusedCategoryKey(null);
    setOnlyUncategorized(false);
    setHoveredMonth(null);
  };

  const handleGeminiCategorize = () => {
    startCategorize(async () => {
      const res = await categorizeItauWithGeminiAction({ month: props.report.month });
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

  const rangeParam = props.report.monthsCount;

  // Filtered itemized movements for the selected month.
  const filteredItems = useMemo(() => {
    if (!activeReport) return [];
    if (onlyUncategorized) {
      return activeReport.items.filter(
        (item) => item.categoryId === null || item.categoryName.trim().toLowerCase() === "other"
      );
    }
    if (focusedCategoryKey) {
      return activeReport.items.filter((item) => catSelectionKey(item.categoryId) === focusedCategoryKey);
    }
    return activeReport.items;
  }, [activeReport, focusedCategoryKey, onlyUncategorized]);

  return (
    <div className="ws-single">
      <header className="ws-header">
        <div>
          <h1 className="ws-title">Spending</h1>
          <p className="ws-subtitle">
            {props.monthLabel} · Observed ledger breakdown by category ({props.report.monthsCount}-month window)
          </p>
        </div>
        <div className="ws-actions">
          {props.geminiConfigured && activeReport && activeReport.uncategorizedOrOtherCount > 0 ? (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={isCategorizing}
              onClick={handleGeminiCategorize}
            >
              {isCategorizing ? "Categorizing…" : "Auto-categorize with Gemini"}
            </button>
          ) : null}
          <div className="tab-bar" role="group" aria-label="Time window">
            <Link
              href={`/spending?month=${props.report.month}&range=6&currency=${selectedCurrency}`}
              className={`tab-btn ${rangeParam === 6 ? "active" : ""}`}
            >
              6m
            </Link>
            <Link
              href={`/spending?month=${props.report.month}&range=12&currency=${selectedCurrency}`}
              className={`tab-btn ${rangeParam === 12 ? "active" : ""}`}
            >
              12m
            </Link>
          </div>
          <nav className="month-picker" aria-label="Choose month">
            <Link
              href={`/spending?month=${props.prevMonth}&range=${rangeParam}&currency=${selectedCurrency}`}
              aria-label="Previous month"
            >
              ←
            </Link>
            <Link href={`/spending?month=${props.todayMonth}&range=${rangeParam}&currency=${selectedCurrency}`}>
              Today
            </Link>
            <Link
              href={`/spending?month=${props.nextMonth}&range=${rangeParam}&currency=${selectedCurrency}`}
              aria-label="Next month"
            >
              →
            </Link>
          </nav>
        </div>
      </header>

      {availableCurrencies.length > 1 ? (
        <div className="toolbar">
          <div className="tab-bar" role="tablist" aria-label="Currency">
            {availableCurrencies.map((code) => (
              <button
                key={code}
                type="button"
                role="tab"
                aria-selected={selectedCurrency === code}
                className={`tab-btn ${selectedCurrency === code ? "active" : ""}`}
                onClick={() => handleCurrencyChange(code)}
              >
                {code}
              </button>
            ))}
          </div>
          {focusedCategory || onlyUncategorized ? (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => {
                setFocusedCategoryKey(null);
                setOnlyUncategorized(false);
              }}
            >
              Clear filter: {onlyUncategorized ? "Other / Uncategorized" : focusedCategory?.categoryName} ✕
            </button>
          ) : null}
        </div>
      ) : focusedCategory || onlyUncategorized ? (
        <div className="toolbar">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => {
              setFocusedCategoryKey(null);
              setOnlyUncategorized(false);
            }}
          >
            Clear filter: {onlyUncategorized ? "Other / Uncategorized" : focusedCategory?.categoryName} ✕
          </button>
        </div>
      ) : null}

      {!activeReport ? (
        <div className="card">
          <p className="muted" style={{ margin: 0 }}>
            No observed spending recorded in this {props.report.monthsCount}-month window yet.
          </p>
        </div>
      ) : (
        <>
          {/* KPI Summary Strip */}
          <section className="kpi-grid" aria-label="Spending summary">
            <div className="kpi-card">
              <div className="kpi-label">
                <span>{props.monthLabel} · Total spent</span>
                <span className="mono">{activeReport.currency}</span>
              </div>
              <div className="kpi-value">{fmt(activeReport.selectedMonthTotalMinor, activeReport.currency, props.currencies)}</div>
              <div className="subtle">{activeReport.items.length} observed movements</div>
            </div>

            <div className="kpi-card">
              <div className="kpi-label">vs Previous month</div>
              <div
                className="kpi-value"
                style={{
                  color:
                    activeReport.momDeltaMinor > 0
                      ? "var(--danger)"
                      : activeReport.momDeltaMinor < 0
                        ? "var(--ok)"
                        : "var(--text)"
                }}
              >
                {activeReport.momDeltaMinor > 0 ? "+" : ""}
                {fmt(activeReport.momDeltaMinor, activeReport.currency, props.currencies)}
              </div>
              <div className="subtle">
                {activeReport.momDeltaPct !== null
                  ? `${activeReport.momDeltaPct > 0 ? "+" : ""}${activeReport.momDeltaPct}% vs ${fmt(activeReport.previousMonthTotalMinor, activeReport.currency, props.currencies)}`
                  : `Prev: ${fmt(activeReport.previousMonthTotalMinor, activeReport.currency, props.currencies)}`}
              </div>
            </div>

            <div className="kpi-card">
              <div className="kpi-label">{props.report.monthsCount}-month average</div>
              <div className="kpi-value">{fmt(activeReport.averageMonthlyMinor, activeReport.currency, props.currencies)}</div>
              <div className="subtle">Active months in window</div>
            </div>

            <button
              type="button"
              className={`kpi-card kpi-card-btn ${onlyUncategorized ? "active" : ""}`}
              onClick={() => {
                setFocusedCategoryKey(null);
                setOnlyUncategorized((prev) => !prev);
              }}
            >
              <div className="kpi-label">
                <span>Other / Uncategorized</span>
                {activeReport.uncategorizedOrOtherCount > 0 ? (
                  <span className="badge badge-warn">{activeReport.uncategorizedOrOtherCount}</span>
                ) : (
                  <span className="badge badge-ok">Clean</span>
                )}
              </div>
              <div className="kpi-value">
                {fmt(activeReport.uncategorizedOrOtherMinor, activeReport.currency, props.currencies)}
              </div>
              <div className="subtle">
                {activeReport.uncategorizedOrOtherCount > 0
                  ? "Click to review & recategorize below"
                  : "All spending categorized"}
              </div>
            </button>
          </section>

          {/* Chart 1: Donut + Category Breakdown */}
          <section className="card" aria-label="Category breakdown for selected month">
            <div className="card-header">
              <div>
                <h2 className="card-title">Where your money went · {props.monthLabel}</h2>
                <span className="subtle">Click any category to filter movements and isolate its monthly trend</span>
              </div>
              <span className="mono subtle">{activeReport.currency}</span>
            </div>

            {activeReport.categories.length === 0 ? (
              <p className="muted" style={{ margin: 0 }}>
                No observed spending in {props.monthLabel} ({activeReport.currency}).
              </p>
            ) : (
              <div className="spending-split">
                <CategoryDonutChart
                  report={activeReport}
                  currencies={props.currencies}
                  focusedKey={focusedCategoryKey}
                  onSelect={toggleCategoryFocus}
                />
                <div className="spending-cat-list">
                  {activeReport.categories.map((cat) => {
                    const key = catSelectionKey(cat.categoryId);
                    const isFocused = focusedCategoryKey === key;
                    const color = categoryColor(cat.categoryId);
                    const maxCat = Math.max(
                      ...activeReport.categories.map((entry) => Math.max(0, entry.amountMinor)),
                      1
                    );
                    const widthPct = cat.amountMinor > 0 ? Math.max(2, Math.round((cat.amountMinor / maxCat) * 100)) : 0;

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
                            <span>{fmt(cat.amountMinor, activeReport.currency, props.currencies)}</span>
                            <span className="subtle">{cat.sharePct.toFixed(1)}%</span>
                          </span>
                        </div>
                        <div className="progress-track">
                          <div className="progress-fill" style={{ width: `${widthPct}%`, background: color }} />
                        </div>
                        <div className="spending-cat-meta subtle">
                          <span>
                            vs prev:{" "}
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
                              {fmt(cat.deltaMinor, activeReport.currency, props.currencies)}
                            </span>
                          </span>
                          <span>
                            avg {props.report.monthsCount}m:{" "}
                            <span className="mono">{fmt(cat.avgWindowMinor, activeReport.currency, props.currencies)}</span>
                          </span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </section>

          {/* Chart 2 & Chart 3 side-by-side on wide screens */}
          <div className="spending-charts-grid">
            <section className="card" aria-label="Month over month spending by category">
              <div className="card-header">
                <div>
                  <h2 className="card-title">
                    {focusedCategory
                      ? `${focusedCategory.categoryName} · ${props.report.monthsCount}-month trend`
                      : `Month-over-month by category (${props.report.monthsCount}m)`}
                  </h2>
                  <span className="subtle">
                    {focusedCategory
                      ? "Monthly spend for the selected category (dashed line = window average)"
                      : "Click a legend category to isolate its trend, or click a month to open it"}
                  </span>
                </div>
                {focusedCategory ? (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => setFocusedCategoryKey(null)}
                  >
                    All categories
                  </button>
                ) : null}
              </div>

              <MonthlyStackedChart
                report={activeReport}
                selectedMonth={props.report.month}
                rangeParam={rangeParam}
                currencies={props.currencies}
                focusedCategory={focusedCategory}
                hoveredMonth={hoveredMonth}
                onHoverMonth={setHoveredMonth}
              />

              {activeReport.topCategories.length > 0 ? (
                <div className="spending-legend">
                  {activeReport.topCategories.map((cat) => {
                    const key = catSelectionKey(cat.categoryId);
                    const isFocused = focusedCategoryKey === key;
                    return (
                      <button
                        key={key}
                        type="button"
                        className={`spending-legend-pill ${isFocused ? "active" : ""}`}
                        onClick={() => toggleCategoryFocus(cat.categoryId)}
                      >
                        <span className="cat-dot" style={{ background: categoryColor(cat.categoryId) }} />
                        <span>{cat.categoryName}</span>
                      </button>
                    );
                  })}
                  {!focusedCategory && activeReport.monthlySeries.some((m) => m.otherMinor > 0) ? (
                    <span className="spending-legend-pill muted" style={{ cursor: "default" }}>
                      <span className="cat-dot" style={{ background: OTHER_SLICE_COLOR }} />
                      <span>Other categories</span>
                    </span>
                  ) : null}
                </div>
              ) : null}
            </section>

            <section className="card" aria-label="Daily cumulative spending pace">
              <div className="card-header">
                <div>
                  <h2 className="card-title">Daily spending pace</h2>
                  <span className="subtle">{props.monthLabel} (solid) vs previous month (dashed)</span>
                </div>
              </div>
              <DailyPaceChart report={activeReport} currencies={props.currencies} />
            </section>
          </div>

          {/* Bottom Grid: Top Merchants + Itemized Movements with inline recategorization */}
          <div className="spending-bottom-grid">
            <section className="card" aria-label="Top merchants">
              <div className="card-header">
                <h2 className="card-title">Top merchants · {props.monthLabel}</h2>
                <span className="subtle">Net observed</span>
              </div>
              {activeReport.topMerchants.length === 0 ? (
                <p className="muted" style={{ margin: 0 }}>
                  No merchants in {props.monthLabel}.
                </p>
              ) : (
                <div className="list-group">
                  {activeReport.topMerchants.map((merchant) => {
                    const badge = paymentBadgeLabel(merchant.paymentMethod);
                    return (
                      <div className="list-row" key={merchant.key} style={{ cursor: "default" }}>
                        <div className="list-row-main">
                          <div className="list-row-title">{merchant.description}</div>
                          <div className="list-row-meta">
                            <span className="cat-dot" style={{ background: categoryColor(merchant.categoryId) }} />
                            <span>{merchant.categoryName}</span>
                            <span>· {merchant.count}×</span>
                            {badge ? <span className="badge badge-neutral">{badge}</span> : null}
                          </div>
                        </div>
                        <div className="list-row-amount">
                          {fmt(merchant.amountMinor, activeReport.currency, props.currencies)}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            <section className="card" aria-label="Itemized movements">
              <div className="card-header">
                <div>
                  <h2 className="card-title">
                    {onlyUncategorized
                      ? "Other / Uncategorized movements"
                      : focusedCategory
                        ? `${focusedCategory.categoryName} movements`
                        : `All movements · ${props.monthLabel}`}
                  </h2>
                  <span className="subtle">
                    {filteredItems.length} item{filteredItems.length === 1 ? "" : "s"} · click any category pill to recategorize live
                  </span>
                </div>
                <Link href={`/transactions?month=${props.report.month}`} className="subtle">
                  Open Activity →
                </Link>
              </div>
              {filteredItems.length === 0 ? (
                <p className="muted" style={{ margin: 0 }}>
                  No movements match the current filter.
                </p>
              ) : (
                <div className="list-group">
                  {filteredItems.map((item) => {
                    const badge = paymentBadgeLabel(item.paymentMethod);
                    return (
                      <div className="list-row" key={item.key} style={{ cursor: "default" }}>
                        <div className="list-row-main">
                          <div className="list-row-title">{item.description}</div>
                          <div className="list-row-meta">
                            <span className="mono">{item.date}</span>
                            {badge ? <span className="badge badge-neutral">{badge}</span> : null}
                            {item.isPaired ? <span className="badge badge-accent">Your share</span> : null}
                            {item.isRefund ? <span className="badge badge-ok">Refund</span> : null}
                          </div>
                        </div>
                        <div className="list-row-right">
                          <CategoryPill
                            source={item.source === "bank" ? "transaction" : "splitwise"}
                            id={item.refId}
                            categoryId={item.categoryId}
                            categories={props.categories}
                          />
                          <div
                            className="list-row-amount"
                            style={{ color: item.amountMinor < 0 ? "var(--ok)" : undefined }}
                          >
                            {fmt(item.amountMinor, activeReport.currency, props.currencies)}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          </div>
        </>
      )}
    </div>
  );
}

function CategoryDonutChart({
  report,
  currencies,
  focusedKey,
  onSelect
}: {
  report: CurrencySpendingReport;
  currencies: Currency[];
  focusedKey: string | null;
  onSelect: (categoryId: number | null) => void;
}) {
  const radius = 66;
  const circumference = 2 * Math.PI * radius;

  const segments = useMemo(() => {
    const positive = report.categories.filter((c) => c.amountMinor > 0);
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
  }, [report.categories, circumference]);

  const focusedSeg = focusedKey ? segments.find((s) => s.key === focusedKey) : null;

  return (
    <div className="spending-donut-wrap">
      <svg viewBox="0 0 180 180" className="spending-donut-svg" role="img" aria-label="Spending by category donut chart">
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
                  {seg.categoryName}: {fmt(seg.amountMinor, report.currency, currencies)} ({seg.sharePct.toFixed(1)}%)
                </title>
              </circle>
            );
          })}
        </g>
        <text x="90" y="84" textAnchor="middle" className="donut-center-label">
          {focusedSeg ? focusedSeg.categoryName.slice(0, 14) : "Total spent"}
        </text>
        <text x="90" y="103" textAnchor="middle" className="donut-center-val">
          {fmtCompact(focusedSeg ? focusedSeg.amountMinor : report.selectedMonthTotalMinor, report.currency, currencies)}
        </text>
      </svg>
    </div>
  );
}

function MonthlyStackedChart({
  report,
  selectedMonth,
  rangeParam,
  currencies,
  focusedCategory,
  hoveredMonth,
  onHoverMonth
}: {
  report: CurrencySpendingReport;
  selectedMonth: string;
  rangeParam: number;
  currencies: Currency[];
  focusedCategory: { categoryId: number | null; categoryName: string } | null;
  hoveredMonth: string | null;
  onHoverMonth: (month: string | null) => void;
}) {
  const router = useRouter();
  const series = report.monthlySeries;
  const chartW = 540;
  const chartH = 220;
  const padL = 56;
  const padR = 14;
  const padT = 16;
  const padB = 28;
  const plotW = chartW - padL - padR;
  const plotH = chartH - padT - padB;

  const focusedKey = focusedCategory ? catSelectionKey(focusedCategory.categoryId) : null;
  const focusedColor = focusedCategory ? categoryColor(focusedCategory.categoryId) : "var(--accent)";

  const valuesPerMonth = series.map((pt) => {
    if (focusedKey) {
      const slice = pt.byCategory.find((s) => catSelectionKey(s.categoryId) === focusedKey);
      return slice?.amountMinor ?? 0;
    }
    const stackedSum = pt.byCategory.reduce((s, c) => s + c.amountMinor, 0) + pt.otherMinor;
    return Math.max(stackedSum, pt.totalMinor, 0);
  });

  const maxVal = Math.max(...valuesPerMonth, 1);
  const nonZeroFocused = valuesPerMonth.filter((v) => v > 0);
  const avgFocused =
    focusedKey && nonZeroFocused.length > 0
      ? Math.round(nonZeroFocused.reduce((a, b) => a + b, 0) / nonZeroFocused.length)
      : null;

  const slotW = plotW / Math.max(series.length, 1);
  const barW = Math.min(36, Math.max(14, slotW * 0.58));

  const gridTicks = [0, 0.25, 0.5, 0.75, 1];
  const hoveredPoint = hoveredMonth ? series.find((pt) => pt.month === hoveredMonth) : null;

  return (
    <div>
      <svg
        viewBox={`0 0 ${chartW} ${chartH}`}
        className="spending-chart-svg"
        role="img"
        aria-label="Monthly spending bar chart"
      >
        {gridTicks.map((ratio) => {
          const y = padT + plotH * (1 - ratio);
          return (
            <g key={ratio}>
              <line x1={padL} x2={chartW - padR} y1={y} y2={y} stroke="var(--line)" strokeWidth="1" />
              <text x={padL - 8} y={y + 3.5} textAnchor="end" className="chart-axis-text">
                {fmtCompact(Math.round(maxVal * ratio), report.currency, currencies)}
              </text>
            </g>
          );
        })}

        {avgFocused !== null ? (
          <line
            x1={padL}
            x2={chartW - padR}
            y1={padT + plotH * (1 - avgFocused / maxVal)}
            y2={padT + plotH * (1 - avgFocused / maxVal)}
            stroke={focusedColor}
            strokeWidth="1.2"
            strokeDasharray="4 4"
            opacity="0.7"
          />
        ) : null}

        {series.map((pt, idx) => {
          const xCenter = padL + slotW * idx + slotW / 2;
          const x = xCenter - barW / 2;
          const isSelected = pt.month === selectedMonth;
          const isHovered = pt.month === hoveredMonth;

          if (focusedKey) {
            const val = valuesPerMonth.at(idx) ?? 0;
            const h = val > 0 ? Math.max(2, (val / maxVal) * plotH) : 0;
            const y = padT + plotH - h;
            const targetHref = `/spending?month=${pt.month}&range=${rangeParam}&currency=${report.currency}`;
            return (
              <g
                key={pt.month}
                style={{ cursor: "pointer" }}
                onClick={() => router.push(targetHref)}
                onMouseEnter={() => onHoverMonth(pt.month)}
                onMouseLeave={() => onHoverMonth(null)}
              >
                <rect
                  x={x - 4}
                  y={padT}
                  width={barW + 8}
                  height={plotH}
                  fill={isSelected ? "var(--accent-soft)" : isHovered ? "rgba(255,255,255,0.03)" : "transparent"}
                  rx="4"
                />
                {h > 0 ? <rect x={x} y={y} width={barW} height={h} fill={focusedColor} rx="3" /> : null}
                <text
                  x={xCenter}
                  y={chartH - 8}
                  textAnchor="middle"
                  className={`chart-axis-text ${isSelected ? "active" : ""}`}
                >
                  {pt.shortLabel}
                </text>
              </g>
            );
          }

          let runningY = padT + plotH;
          const stackRects: Array<{ key: string; y: number; h: number; color: string; title: string }> = [];
          for (const slice of pt.byCategory) {
            if (slice.amountMinor <= 0) continue;
            const h = (slice.amountMinor / maxVal) * plotH;
            runningY -= h;
            stackRects.push({
              key: catSelectionKey(slice.categoryId),
              y: runningY,
              h,
              color: categoryColor(slice.categoryId),
              title: `${slice.categoryName}: ${fmt(slice.amountMinor, report.currency, currencies)}`
            });
          }
          if (pt.otherMinor > 0) {
            const h = (pt.otherMinor / maxVal) * plotH;
            runningY -= h;
            stackRects.push({
              key: "__other_rest",
              y: runningY,
              h,
              color: OTHER_SLICE_COLOR,
              title: `Other categories: ${fmt(pt.otherMinor, report.currency, currencies)}`
            });
          }

          const targetHref = `/spending?month=${pt.month}&range=${rangeParam}&currency=${report.currency}`;
          return (
            <g
              key={pt.month}
              style={{ cursor: "pointer" }}
              onClick={() => router.push(targetHref)}
              onMouseEnter={() => onHoverMonth(pt.month)}
              onMouseLeave={() => onHoverMonth(null)}
            >
              <rect
                x={x - 4}
                y={padT}
                width={barW + 8}
                height={plotH}
                fill={isSelected ? "var(--accent-soft)" : isHovered ? "rgba(255,255,255,0.03)" : "transparent"}
                rx="4"
              />
              {stackRects.map((rect) => (
                <rect
                  key={rect.key}
                  x={x}
                  y={rect.y}
                  width={barW}
                  height={Math.max(1, rect.h)}
                  fill={rect.color}
                >
                  <title>{`${pt.label} · ${rect.title}`}</title>
                </rect>
              ))}
              <text
                x={xCenter}
                y={chartH - 8}
                textAnchor="middle"
                className={`chart-axis-text ${isSelected ? "active" : ""}`}
              >
                {pt.shortLabel}
              </text>
            </g>
          );
        })}
      </svg>

      <div className="spending-chart-foot subtle">
        {hoveredPoint ? (
          <span>
            <strong>{hoveredPoint.label}:</strong>{" "}
            <span className="mono">
              {focusedKey
                ? fmt(
                    hoveredPoint.byCategory.find((s) => catSelectionKey(s.categoryId) === focusedKey)?.amountMinor ?? 0,
                    report.currency,
                    currencies
                  )
                : fmt(hoveredPoint.totalMinor, report.currency, currencies)}
            </span>
          </span>
        ) : (
          <span>Hover a bar for exact total · click a month column to switch</span>
        )}
      </div>
    </div>
  );
}

function DailyPaceChart({
  report,
  currencies
}: {
  report: CurrencySpendingReport;
  currencies: Currency[];
}) {
  const points = report.dailyCumulative;
  const chartW = 540;
  const chartH = 220;
  const padL = 56;
  const padR = 14;
  const padT = 16;
  const padB = 28;
  const plotW = chartW - padL - padR;
  const plotH = chartH - padT - padB;

  const maxVal = Math.max(
    ...points.flatMap((p) => [p.cumulativeMinor, p.prevCumulativeMinor]),
    1
  );
  const totalDays = Math.max(points.length, 1);

  const xForDay = (day: number) => padL + ((day - 1) / Math.max(totalDays - 1, 1)) * plotW;
  const yForVal = (val: number) => padT + plotH - (Math.max(0, val) / maxVal) * plotH;

  const curPath = points
    .map((p, i) => `${i === 0 ? "M" : "L"}${xForDay(p.day).toFixed(1)},${yForVal(p.cumulativeMinor).toFixed(1)}`)
    .join(" ");
  const prevPath = points
    .map((p, i) => `${i === 0 ? "M" : "L"}${xForDay(p.day).toFixed(1)},${yForVal(p.prevCumulativeMinor).toFixed(1)}`)
    .join(" ");

  const areaPath =
    points.length > 0
      ? `${curPath} L${xForDay(points[points.length - 1].day).toFixed(1)},${(padT + plotH).toFixed(1)} L${xForDay(points[0].day).toFixed(1)},${(padT + plotH).toFixed(1)} Z`
      : "";

  const dayTicks = [1, 8, 15, 22, totalDays];
  const gridTicks = [0, 0.25, 0.5, 0.75, 1];

  return (
    <div>
      <svg
        viewBox={`0 0 ${chartW} ${chartH}`}
        className="spending-chart-svg"
        role="img"
        aria-label="Daily cumulative spending pace chart"
      >
        {gridTicks.map((ratio) => {
          const y = padT + plotH * (1 - ratio);
          return (
            <g key={ratio}>
              <line x1={padL} x2={chartW - padR} y1={y} y2={y} stroke="var(--line)" strokeWidth="1" />
              <text x={padL - 8} y={y + 3.5} textAnchor="end" className="chart-axis-text">
                {fmtCompact(Math.round(maxVal * ratio), report.currency, currencies)}
              </text>
            </g>
          );
        })}

        {prevPath ? (
          <path
            d={prevPath}
            fill="none"
            stroke="var(--text-3)"
            strokeWidth="1.6"
            strokeDasharray="4 4"
          />
        ) : null}

        {areaPath ? <path d={areaPath} fill="var(--accent)" opacity="0.12" /> : null}
        {curPath ? <path d={curPath} fill="none" stroke="var(--accent)" strokeWidth="2.2" /> : null}

        {dayTicks.map((d) => (
          <text key={d} x={xForDay(d)} y={chartH - 8} textAnchor="middle" className="chart-axis-text">
            {d}
          </text>
        ))}
      </svg>
      <div className="spending-chart-foot subtle">
        <span>
          Current cumulative:{" "}
          <span className="mono">{fmt(report.selectedMonthTotalMinor, report.currency, currencies)}</span>
          {" · "}Previous month:{" "}
          <span className="mono">{fmt(report.previousMonthTotalMinor, report.currency, currencies)}</span>
        </span>
      </div>
    </div>
  );
}
