"use client";

import Link from "next/link";
import { useState } from "react";
import { MoneyStack } from "@/app/components/MoneyStack";
import { SpendingAnalyticsSection, catSelectionKey } from "@/app/components/SpendingAnalyticsSection";
import { categoryColor, type CategoryOption } from "@/app/components/ui/CategoryPill";
import { AlertIcon, ChevronLeftIcon } from "@/app/components/ui/Icons";
import { SplitWorkspace } from "@/app/components/ui/SplitWorkspace";
import type { Currency } from "@/src/db/repository";
import type { DisplayMoneyValue } from "@/src/finance/display-money";
import { formatMoney } from "@/src/finance/money";
import type { MonthlySpendingReport } from "@/src/finance/spending-analytics";

export type OverviewCurrencyCard = {
  currency: string;
  netFormatted: string;
  netPositive: boolean;
  balanceFormatted: string | null;
  balanceAsOf: string | null;
  provisional: boolean;
};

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

export type OverviewPlanBreakdownItem = {
  id: number;
  name: string;
  categoryName: string;
  isOptional: boolean;
  isCardPayment: boolean;
  isCardBilled: boolean;
  grossFormatted: string;
  deductedFormatted: string | null;
  netFormatted: string;
  netMinor: number;
};

export type OverviewPlanCurrencyBreakdown = {
  currency: string;
  status: OverviewPlanBar["status"];
  plannedFormatted: string | null;
  observedFormatted: string;
  differenceFormatted: string | null;
  plannedItems: OverviewPlanBreakdownItem[];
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
  nextMonth: string;
  todayMonth: string;
  baseCurrencyCode: string;
  currencyCards: OverviewCurrencyCard[];
  attention: OverviewAttentionItem[];
  planBars: OverviewPlanBar[];
  planBreakdowns: OverviewPlanCurrencyBreakdown[];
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

function fmtAmount(amountMinor: number, currencyCode: string, currencies: Currency[]): string {
  const unit = currencies.find((c) => c.code === currencyCode);
  return unit ? formatMoney(amountMinor, unit) : `${currencyCode} ${amountMinor}`;
}

export function OverviewWorkspace(props: Props) {
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [expandSignal, setExpandSignal] = useState(0);
  const [inspectedPlanCurrency, setInspectedPlanCurrency] = useState<string | null>(null);
  const [selectedSpendingCurrency, setSelectedSpendingCurrency] = useState<string>(props.initialSpendingCurrency);
  const [focusedCategoryKey, setFocusedCategoryKey] = useState<string | null>(null);

  const activeBreakdown = inspectedPlanCurrency
    ? (props.planBreakdowns.find((b) => b.currency === inspectedPlanCurrency) ?? null)
    : null;
  const activeBreakdownSpending = inspectedPlanCurrency
    ? (props.spendingReport.reports.find((r) => r.currency === inspectedPlanCurrency) ?? null)
    : null;

  function openPlanBreakdown(currency: string) {
    setInspectedPlanCurrency(currency);
    if (props.spendingReport.reports.some((r) => r.currency === currency)) {
      setSelectedSpendingCurrency(currency);
      setFocusedCategoryKey(null);
    }
    setExpandSignal((n) => n + 1);
    setInspectorOpen(true);
  }

  function focusCategoryFromBreakdown(currency: string, categoryId: number | null) {
    setSelectedSpendingCurrency(currency);
    setFocusedCategoryKey(catSelectionKey(categoryId));
    setInspectorOpen(false);
    const el = document.getElementById("spending-movements");
    if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  const center = (
    <>
      <header className="ws-header">
        <div>
          <h1 className="ws-title">{props.monthLabel}</h1>
          <p className="ws-subtitle">Ledger overview · Base {props.baseCurrencyCode}</p>
        </div>
        <div className="ws-actions">
          <nav className="month-picker" aria-label="Choose month">
            <Link href={`/?month=${props.prevMonth}`} aria-label="Previous month">
              ←
            </Link>
            <Link href={`/?month=${props.todayMonth}`}>Today</Link>
            <Link href={`/?month=${props.nextMonth}`} aria-label="Next month">
              →
            </Link>
          </nav>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => {
              setInspectedPlanCurrency(null);
              setExpandSignal((n) => n + 1);
              setInspectorOpen(true);
            }}
          >
            Summary
          </button>
        </div>
      </header>

      {/* Real Net & Balance per Currency */}
      <section aria-label="Real net and balance">
        <div className="section-label">
          <span>Real net &amp; running balance</span>
          <div style={{ display: "flex", gap: 12 }}>
            <Link href={`/transactions?month=${props.month}`} className="subtle">
              Activity →
            </Link>
            <Link href="/settings?tab=balance" className="subtle">
              Configure balance →
            </Link>
          </div>
        </div>
        {props.currencyCards.length === 0 ? (
          <div className="card">
            <p className="muted" style={{ margin: 0 }}>
              No observed movements or opening balances yet.{" "}
              <Link href="/settings?tab=balance" style={{ color: "var(--accent)" }}>
                Set opening balance
              </Link>
              .
            </p>
          </div>
        ) : (
          <div className="kpi-grid">
            {props.currencyCards.map((card) => (
              <div className="kpi-card" key={card.currency}>
                <div className="kpi-label">
                  <span>{card.currency} · Real net</span>
                  {card.provisional ? <span className="badge badge-warn">Provisional</span> : null}
                </div>
                <div
                  className="kpi-value"
                  style={{ color: card.netPositive ? "var(--ok)" : "var(--danger)" }}
                >
                  {card.netFormatted}
                </div>
                <div className="subtle">
                  {card.balanceFormatted ? (
                    <>
                      Balance{" "}
                      <Link href="/settings?tab=balance" className="mono" style={{ color: "inherit" }}>
                        {card.balanceFormatted}
                      </Link>
                      {card.balanceAsOf ? ` · since ${card.balanceAsOf}` : ""}
                    </>
                  ) : (
                    <Link href="/settings?tab=balance" style={{ color: "var(--accent)" }}>
                      Add opening balance
                    </Link>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Needs Attention Queue */}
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

      {/* Monthly Projection Summary */}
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

      {/* Spent vs Plan (clickable drill-down per currency!) */}
      <section className="card" aria-label="Spent versus plan">
        <div className="card-header">
          <div>
            <h2 className="card-title">Spent vs plan</h2>
            <span className="subtle">Click a currency bar to inspect exactly what is in Planned vs Observed</span>
          </div>
          <a href="#spending-breakdown" className="subtle">
            Charts ↓
          </a>
        </div>
        {props.planBars.length === 0 ? (
          <p className="muted" style={{ margin: 0 }}>
            No budgeted commitments or observed expenses in {props.monthLabel}.
          </p>
        ) : (
          props.planBars.map((bar) => {
            const isSelected = inspectedPlanCurrency === bar.currency;
            return (
              <button
                type="button"
                className={`bar-row bar-row-btn ${isSelected ? "selected" : ""}`}
                key={bar.currency}
                onClick={() => openPlanBreakdown(bar.currency)}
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
                  <span>Inspect breakdown →</span>
                </div>
              </button>
            );
          })
        )}
      </section>

      {/* Unified Observed Spending Analytics & Month-over-Month Charts */}
      <SpendingAnalyticsSection
        report={props.spendingReport}
        monthLabel={props.monthLabel}
        currencies={props.currencies}
        categories={props.expenseCategories}
        selectedCurrency={selectedSpendingCurrency}
        onSelectCurrency={setSelectedSpendingCurrency}
        focusedCategoryKey={focusedCategoryKey}
        onFocusCategoryKey={setFocusedCategoryKey}
        geminiConfigured={props.geminiConfigured}
      />

      {/* 6-Month Planned Trend & Planned Spend Mix */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: 12 }}>
        <section className="card" aria-label="Six month trend">
          <div className="card-header">
            <h2 className="card-title">6-month planned trend</h2>
            <span className="subtle">Income vs expenses</span>
          </div>
          <div className="sparkbars" style={{ height: 110 }}>
            {props.trend.map((pt) => (
              <Link className="sparkbar-col" key={pt.month} href={`/?month=${pt.month}`} title={`Open ${pt.label}`}>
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
              <Link href={`/commitments?month=${props.month}`} className="bar-row" key={item.name} style={{ display: "flex" }}>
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

  const inspector = activeBreakdown ? (
    <>
      <div className="insp-section">
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          style={{ alignSelf: "flex-start", paddingLeft: 0 }}
          onClick={() => setInspectedPlanCurrency(null)}
        >
          <ChevronLeftIcon size={14} />
          <span>Back to {props.monthLabel} Summary</span>
        </button>

        <div className="evidence-box">
          <div className="insp-kv">
            <span className="insp-kv-label">Observed ({activeBreakdown.currency})</span>
            <span className="insp-kv-val mono">{activeBreakdown.observedFormatted}</span>
          </div>
          <div className="insp-kv">
            <span className="insp-kv-label">Planned ({activeBreakdown.currency})</span>
            <span className="insp-kv-val mono">{activeBreakdown.plannedFormatted ?? "—"}</span>
          </div>
          {activeBreakdown.differenceFormatted ? (
            <div className="insp-kv">
              <span className="insp-kv-label">
                {activeBreakdown.status === "over"
                  ? "Over plan"
                  : activeBreakdown.status === "under"
                    ? "Under plan"
                    : "Status"}
              </span>
              <span
                className={`badge ${
                  activeBreakdown.status === "over"
                    ? "badge-danger"
                    : activeBreakdown.status === "under"
                      ? "badge-ok"
                      : "badge-warn"
                }`}
              >
                {activeBreakdown.differenceFormatted}
              </span>
            </div>
          ) : null}
        </div>
      </div>

      {/* Exact commitments composing Planned */}
      <div className="insp-section">
        <div className="section-label">
          <span>In Planned ({activeBreakdown.plannedItems.length})</span>
          <Link href={`/commitments?month=${props.month}`} className="subtle">
            Edit →
          </Link>
        </div>
        {activeBreakdown.plannedItems.length === 0 ? (
          <div className="subtle">No budgeted commitments in {activeBreakdown.currency} for this month.</div>
        ) : (
          <div className="list-group">
            {activeBreakdown.plannedItems.map((item) => (
              <Link
                key={item.id}
                href={`/commitments?month=${props.month}&id=${item.id}`}
                className="list-row"
              >
                <div className="list-row-main">
                  <div className="list-row-title">{item.name}</div>
                  <div className="list-row-meta">
                    <span>{item.categoryName}</span>
                    {item.isOptional ? <span className="badge badge-neutral">Optional</span> : null}
                    {item.isCardPayment ? <span className="badge badge-accent">Card</span> : null}
                    {item.isCardBilled ? <span className="badge badge-neutral">On card</span> : null}
                  </div>
                  {item.deductedFormatted ? (
                    <div className="subtle mono" style={{ fontSize: 11 }}>
                      Est {item.grossFormatted} − {item.deductedFormatted} card subs
                    </div>
                  ) : null}
                </div>
                <div className="list-row-amount">{item.netFormatted}</div>
              </Link>
            ))}
          </div>
        )}
      </div>

      {/* Exact categories composing Observed */}
      <div className="insp-section">
        <div className="section-label">
          <span>In Observed ({activeBreakdownSpending?.categories.length ?? 0} categories)</span>
          <Link href={`/transactions?month=${props.month}`} className="subtle">
            Activity →
          </Link>
        </div>
        {!activeBreakdownSpending || activeBreakdownSpending.categories.length === 0 ? (
          <div className="subtle">No observed movements in {activeBreakdown.currency} this month.</div>
        ) : (
          <div className="list-group">
            {activeBreakdownSpending.categories.map((cat) => (
              <button
                key={catSelectionKey(cat.categoryId)}
                type="button"
                className="list-row"
                style={{ width: "100%", textAlign: "left", background: "transparent", border: "none", borderBottom: "1px solid var(--line)" }}
                onClick={() => focusCategoryFromBreakdown(activeBreakdown.currency, cat.categoryId)}
              >
                <div className="list-row-main">
                  <div className="list-row-title" style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <span className="cat-dot" style={{ background: categoryColor(cat.categoryId) }} />
                    <span>{cat.categoryName}</span>
                  </div>
                  <div className="list-row-meta">
                    <span>{cat.transactionCount} movement{cat.transactionCount === 1 ? "" : "s"}</span>
                    <span>· {cat.sharePct.toFixed(1)}%</span>
                  </div>
                </div>
                <div className="list-row-amount">
                  {fmtAmount(cat.amountMinor, activeBreakdown.currency, props.currencies)}
                </div>
              </button>
            ))}
          </div>
        )}
      </div>
    </>
  ) : (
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
      inspectorTitle={activeBreakdown ? `${activeBreakdown.currency} · Plan vs Observed` : `${props.monthLabel} Summary`}
      onCloseInspector={() => setInspectorOpen(false)}
      expandSignal={expandSignal}
    />
  );
}
