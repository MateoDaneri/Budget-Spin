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
  currencies: Currency[];
  categories: CategoryOption[];
  selectedCurrency: string;
  onSelectCurrency: (code: string) => void;
  focusedCategoryKey: string | null;
  onFocusCategoryKey: (key: string | null) => void;
  geminiConfigured: boolean;
  hideTopSummary?: boolean;
  onlyUncategorized?: boolean;
  onToggleOnlyUncategorized?: (next: boolean) => void;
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

export function catSelectionKey(categoryId: number | null): string {
  return categoryId === null ? "uncat" : String(categoryId);
}

function paymentBadgeLabel(method: "credit" | "debit" | "transfer" | "splitwise" | null): string | null {
  if (method === "credit") return "Credit";
  if (method === "debit") return "Debit";
  if (method === "transfer") return "Transfer";
  if (method === "splitwise") return "Splitwise";
  return null;
}

export function SpendingAnalyticsSection(props: Props) {
  const router = useRouter();
  const { notify } = useToast();
  const [isCategorizing, startCategorize] = useTransition();
  const [localOnlyUncat, setLocalOnlyUncat] = useState(false);
  const [hoveredMonth, setHoveredMonth] = useState<string | null>(null);

  const onlyUncategorized =
    props.onlyUncategorized !== undefined ? props.onlyUncategorized : localOnlyUncat;
  const setOnlyUncategorized = (next: boolean) => {
    if (props.onToggleOnlyUncategorized) props.onToggleOnlyUncategorized(next);
    else setLocalOnlyUncat(next);
  };

  const availableCurrencies = useMemo(() => {
    const ordered: string[] = ["UYU", "USD"];
    for (const r of props.report.reports) {
      if (!ordered.includes(r.currency)) ordered.push(r.currency);
    }
    return ordered;
  }, [props.report.reports]);
  const activeReport: CurrencySpendingReport | null =
    props.report.reports.find((r) => r.currency === props.selectedCurrency) ?? null;

  const focusedCategory = useMemo(() => {
    if (!props.focusedCategoryKey) return null;
    if (activeReport) {
      const fromMonth = activeReport.categories.find(
        (c) => catSelectionKey(c.categoryId) === props.focusedCategoryKey
      );
      if (fromMonth) return { categoryId: fromMonth.categoryId, categoryName: fromMonth.categoryName };
      const fromTop = activeReport.topCategories.find(
        (c) => catSelectionKey(c.categoryId) === props.focusedCategoryKey
      );
      if (fromTop) return { categoryId: fromTop.categoryId, categoryName: fromTop.categoryName };
    }
    if (props.focusedCategoryKey === "uncat") {
      return { categoryId: null, categoryName: "Uncategorized" };
    }
    const fromAll = props.categories.find((c) => String(c.id) === props.focusedCategoryKey);
    if (fromAll) return { categoryId: fromAll.id, categoryName: fromAll.name };
    return null;
  }, [activeReport, props.focusedCategoryKey, props.categories]);

  const toggleCategoryFocus = (categoryId: number | null) => {
    const key = catSelectionKey(categoryId);
    setOnlyUncategorized(false);
    props.onFocusCategoryKey(props.focusedCategoryKey === key ? null : key);
  };

  const handleCurrencyChange = (code: string) => {
    props.onSelectCurrency(code);
    props.onFocusCategoryKey(null);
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

  const filteredItems = useMemo(() => {
    if (!activeReport) return [];
    if (onlyUncategorized) {
      return activeReport.items.filter(
        (item) => item.categoryId === null || item.categoryName.trim().toLowerCase() === "other"
      );
    }
    if (props.focusedCategoryKey) {
      return activeReport.items.filter((item) => catSelectionKey(item.categoryId) === props.focusedCategoryKey);
    }
    return activeReport.items;
  }, [activeReport, props.focusedCategoryKey, onlyUncategorized]);

  return (
    <section id="spending-breakdown" aria-label="Spending trends and movements" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <div className="section-label">
        <span>
          {props.hideTopSummary
            ? `Spending trends & movements · ${props.monthLabel}`
            : `Spending breakdown · ${props.monthLabel}`}
        </span>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          {!props.hideTopSummary && props.geminiConfigured && activeReport && activeReport.uncategorizedOrOtherCount > 0 ? (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={isCategorizing}
              onClick={handleGeminiCategorize}
            >
              {isCategorizing ? "Categorizing…" : "Auto-categorize with Gemini"}
            </button>
          ) : null}
          <div className="tab-bar" role="group" aria-label="Analytics time window">
            <Link
              href={`/?month=${props.report.month}&range=6&currency=${props.selectedCurrency}#spending-breakdown`}
              className={`tab-btn ${rangeParam === 6 ? "active" : ""}`}
            >
              6m
            </Link>
            <Link
              href={`/?month=${props.report.month}&range=12&currency=${props.selectedCurrency}#spending-breakdown`}
              className={`tab-btn ${rangeParam === 12 ? "active" : ""}`}
            >
              12m
            </Link>
          </div>
          {availableCurrencies.length > 1 ? (
            <div className="tab-bar" role="tablist" aria-label="Spending currency">
              {availableCurrencies.map((code) => (
                <button
                  key={code}
                  type="button"
                  role="tab"
                  aria-selected={props.selectedCurrency === code}
                  className={`tab-btn ${props.selectedCurrency === code ? "active" : ""}`}
                  onClick={() => handleCurrencyChange(code)}
                >
                  {code}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      </div>

      {focusedCategory || onlyUncategorized ? (
        <div className="toolbar">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => {
              props.onFocusCategoryKey(null);
              setOnlyUncategorized(false);
            }}
          >
            Clear filter: {onlyUncategorized ? "Other / Uncategorized" : focusedCategory?.categoryName} ✕
          </button>
          {activeReport ? (
            <Link
              href={`/plan-vs-actual?month=${props.report.month}&currency=${activeReport.currency}&category=${
                onlyUncategorized ? "uncat" : catSelectionKey(focusedCategory?.categoryId ?? null)
              }`}
              className="btn btn-ghost btn-sm"
            >
              Open full breakdown →
            </Link>
          ) : null}
        </div>
      ) : null}

      {!activeReport ? (
        <div className="card">
          <p className="muted" style={{ margin: 0 }}>
            No observed {props.selectedCurrency} spending recorded in this {props.report.monthsCount}-month window yet.
          </p>
        </div>
      ) : (
        <>
          {!props.hideTopSummary ? (
            <>
              {/* KPI Summary Strip — every card drills down */}
              <div className="kpi-grid">
                <Link
                  href={`/plan-vs-actual?month=${props.report.month}&currency=${activeReport.currency}`}
                  className="kpi-card kpi-card-link"
                >
                  <div className="kpi-label">
                    <span>Spent</span>
                    <span className="mono">{activeReport.currency}</span>
                  </div>
                  <div className="kpi-value">
                    {fmt(activeReport.selectedMonthTotalMinor, activeReport.currency, props.currencies)}
                  </div>
                  <div className="subtle">
                    {activeReport.items.length} movements · Full breakdown →
                  </div>
                </Link>

                <Link
                  href={`/plan-vs-actual?month=${props.prevMonth}&currency=${activeReport.currency}`}
                  className="kpi-card kpi-card-link"
                >
                  <div className="kpi-label">
                    <span>vs Previous month</span>
                    <span className="subtle">Inspect prev →</span>
                  </div>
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
                </Link>

                <button
                  type="button"
                  className="kpi-card kpi-card-btn"
                  onClick={() => {
                    const el = document.getElementById("spending-mom-chart");
                    if (el) el.scrollIntoView({ behavior: "smooth", block: "center" });
                  }}
                >
                  <div className="kpi-label">
                    <span>{props.report.monthsCount}-month average</span>
                    <span className="subtle">Trend ↓</span>
                  </div>
                  <div className="kpi-value">
                    {fmt(activeReport.averageMonthlyMinor, activeReport.currency, props.currencies)}
                  </div>
                  <div className="subtle">Active months in window · click for monthly bars</div>
                </button>

                <button
                  type="button"
                  className={`kpi-card kpi-card-btn ${onlyUncategorized ? "active" : ""}`}
                  onClick={() => {
                    const next = !onlyUncategorized;
                    props.onFocusCategoryKey(null);
                    setOnlyUncategorized(next);
                    if (next) {
                      const el = document.getElementById("spending-movements");
                      if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
                    }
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
              </div>

              {/* Chart 1: Donut + Ranked Category Breakdown */}
              <div className="card">
                <div className="card-header">
                  <div>
                    <h2 className="card-title">Where your money went · {props.monthLabel}</h2>
                    <span className="subtle">Click any category to filter movements and isolate its monthly trend</span>
                  </div>
                  <span className="mono subtle">{activeReport.currency}</span>
                </div>

                {activeReport.categories.length === 0 ? (
                  <p className="muted" style={{ margin: 0 }}>
                    No spending in {props.monthLabel} ({activeReport.currency}).
                  </p>
                ) : (
                  <div className="spending-split">
                    <CategoryDonutChart
                      report={activeReport}
                      currencies={props.currencies}
                      focusedKey={props.focusedCategoryKey}
                      onSelect={toggleCategoryFocus}
                    />
                    <div className="spending-cat-list">
                      {activeReport.categories.map((cat) => {
                        const key = catSelectionKey(cat.categoryId);
                        const isFocused = props.focusedCategoryKey === key;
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
              </div>
            </>
          ) : null}

          {/* Chart 2 & Chart 3 */}
          <div className="spending-charts-grid" id="spending-mom-chart">
            <div className="card">
              <div className="card-header">
                <div>
                  <h2 className="card-title">
                    {focusedCategory
                      ? `${focusedCategory.categoryName} · ${props.report.monthsCount}-month trend`
                      : `Month-over-month by category (${props.report.monthsCount}m)`}
                  </h2>
                  <span className="subtle">
                    {focusedCategory
                      ? "Click any month bar to open its full breakdown (dashed = window average)"
                      : "Click a legend category to isolate it, or click any month bar for its full breakdown"}
                  </span>
                </div>
                {focusedCategory ? (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => props.onFocusCategoryKey(null)}
                  >
                    All categories
                  </button>
                ) : null}
              </div>

              <MonthlyStackedChart
                report={activeReport}
                selectedMonth={props.report.month}
                currencies={props.currencies}
                focusedCategory={focusedCategory}
                hoveredMonth={hoveredMonth}
                onHoverMonth={setHoveredMonth}
              />

              {activeReport.topCategories.length > 0 ? (
                <div className="spending-legend">
                  {activeReport.topCategories.map((cat) => {
                    const key = catSelectionKey(cat.categoryId);
                    const isFocused = props.focusedCategoryKey === key;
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
            </div>

            <div className="card">
              <div className="card-header">
                <div>
                  <h2 className="card-title">Daily spending pace</h2>
                  <span className="subtle">{props.monthLabel} (solid) vs previous month (dashed) · click any day for its movements</span>
                </div>
              </div>
              <DailyPaceChart
                month={props.report.month}
                report={activeReport}
                currencies={props.currencies}
              />
            </div>
          </div>

          {/* Bottom Grid: Top Merchants + Itemized Movements */}
          <div className="spending-bottom-grid" id="spending-movements">
            <div className="card">
              <div className="card-header">
                <h2 className="card-title">Top merchants · {props.monthLabel}</h2>
                <Link href={`/transactions?month=${props.report.month}`} className="subtle">
                  Activity →
                </Link>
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
                      <Link
                        className="list-row"
                        key={merchant.key}
                        href={`/transactions?q=${encodeURIComponent(merchant.description)}`}
                        title={`Search ${merchant.description} in Activity`}
                      >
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
                      </Link>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="card">
              <div className="card-header">
                <div>
                  <h2 className="card-title">
                    {onlyUncategorized
                      ? "Other / Uncategorized movements"
                      : focusedCategory
                        ? `${focusedCategory.categoryName} movements`
                        : `All spending movements · ${props.monthLabel}`}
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
                          <Link
                            href={
                              item.source === "splitwise"
                                ? `/transactions?tab=splitwise&month=${props.report.month}`
                                : `/transactions?q=${encodeURIComponent(item.description)}`
                            }
                            className="list-row-title"
                          >
                            {item.description}
                          </Link>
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
                            allowClear={item.paymentMethod === "transfer"}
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
            </div>
          </div>
        </>
      )}
    </section>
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
  currencies,
  focusedCategory,
  hoveredMonth,
  onHoverMonth
}: {
  report: CurrencySpendingReport;
  selectedMonth: string;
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
          const targetHref = focusedKey
            ? `/plan-vs-actual?month=${pt.month}&currency=${report.currency}&category=${encodeURIComponent(focusedKey)}`
            : `/plan-vs-actual?month=${pt.month}&currency=${report.currency}`;

          if (focusedKey) {
            const val = valuesPerMonth.at(idx) ?? 0;
            const h = val > 0 ? Math.max(2, (val / maxVal) * plotH) : 0;
            const y = padT + plotH - h;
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
          <span>Hover a bar for exact total · click any month to open its full breakdown</span>
        )}
      </div>
    </div>
  );
}

function DailyPaceChart({
  month,
  report,
  currencies
}: {
  month: string;
  report: CurrencySpendingReport;
  currencies: Currency[];
}) {
  const router = useRouter();
  const [hoveredDay, setHoveredDay] = useState<number | null>(null);
  const points = report.dailyCumulative;
  const chartW = 540;
  const chartH = 220;
  const padL = 56;
  const padR = 14;
  const padT = 16;
  const padB = 28;
  const plotW = chartW - padL - padR;
  const plotH = chartH - padT - padB;

  const maxVal = Math.max(...points.flatMap((p) => [p.cumulativeMinor, p.prevCumulativeMinor]), 1);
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
  const sliceW = plotW / Math.max(totalDays, 1);

  const hoveredPoint = hoveredDay !== null ? points.find((p) => p.day === hoveredDay) ?? null : null;
  const prevDayCumulative =
    hoveredDay !== null && hoveredDay > 1
      ? (points.find((p) => p.day === hoveredDay - 1)?.cumulativeMinor ?? 0)
      : 0;
  const hoveredDayDelta = hoveredPoint ? hoveredPoint.cumulativeMinor - prevDayCumulative : 0;

  return (
    <div>
      <svg
        viewBox={`0 0 ${chartW} ${chartH}`}
        className="spending-chart-svg"
        role="img"
        aria-label="Daily cumulative spending pace chart"
        onMouseLeave={() => setHoveredDay(null)}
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
          <path d={prevPath} fill="none" stroke="var(--text-3)" strokeWidth="1.6" strokeDasharray="4 4" />
        ) : null}

        {areaPath ? <path d={areaPath} fill="var(--accent)" opacity="0.12" /> : null}
        {curPath ? <path d={curPath} fill="none" stroke="var(--accent)" strokeWidth="2.2" /> : null}

        {hoveredPoint ? (
          <g pointerEvents="none">
            <line
              x1={xForDay(hoveredPoint.day)}
              x2={xForDay(hoveredPoint.day)}
              y1={padT}
              y2={padT + plotH}
              stroke="var(--accent)"
              strokeWidth="1"
              strokeDasharray="3 3"
              opacity="0.7"
            />
            <circle
              cx={xForDay(hoveredPoint.day)}
              cy={yForVal(hoveredPoint.cumulativeMinor)}
              r="4"
              fill="var(--accent)"
            />
          </g>
        ) : null}

        {points.map((p) => {
          const dayStr = `${month}-${String(p.day).padStart(2, "0")}`;
          const cx = xForDay(p.day);
          return (
            <rect
              key={p.day}
              x={cx - sliceW / 2}
              y={padT}
              width={Math.max(sliceW, 8)}
              height={plotH}
              fill="transparent"
              style={{ cursor: "pointer" }}
              onMouseEnter={() => setHoveredDay(p.day)}
              onClick={() =>
                router.push(`/plan-vs-actual?month=${month}&currency=${report.currency}&day=${dayStr}`)
              }
            >
              <title>
                {dayStr}: {fmt(p.cumulativeMinor, report.currency, currencies)} cumulative (click to view day movements)
              </title>
            </rect>
          );
        })}

        {dayTicks.map((d) => (
          <text key={d} x={xForDay(d)} y={chartH - 8} textAnchor="middle" className="chart-axis-text">
            {d}
          </text>
        ))}
      </svg>
      <div className="spending-chart-foot subtle">
        {hoveredPoint ? (
          <span>
            <strong>
              {month}-{String(hoveredPoint.day).padStart(2, "0")}:
            </strong>{" "}
            <span className="mono">{fmt(hoveredDayDelta, report.currency, currencies)}</span> that day ·{" "}
            <span className="mono">{fmt(hoveredPoint.cumulativeMinor, report.currency, currencies)}</span> cumulative
            (prev: <span className="mono">{fmt(hoveredPoint.prevCumulativeMinor, report.currency, currencies)}</span>)
          </span>
        ) : (
          <span>
            Current cumulative:{" "}
            <span className="mono">{fmt(report.selectedMonthTotalMinor, report.currency, currencies)}</span>
            {" · "}Previous month:{" "}
            <span className="mono">{fmt(report.previousMonthTotalMinor, report.currency, currencies)}</span>
            {" · "}Click any day to inspect
          </span>
        )}
      </div>
    </div>
  );
}
