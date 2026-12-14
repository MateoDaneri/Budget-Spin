"use client";

import Link from "next/link";
import { useState } from "react";
import { MoneyStack } from "@/app/components/MoneyStack";
import { AlertIcon } from "@/app/components/ui/Icons";
import { SplitWorkspace } from "@/app/components/ui/SplitWorkspace";
import type { DisplayMoneyValue } from "@/src/finance/display-money";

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
  trend: OverviewTrendPoint[];
  categoryMix: OverviewCategoryMix[];
  incomeSummary: DisplayMoneyValue[];
  committedExpenseSummary: DisplayMoneyValue[];
  projectedNetSummary: DisplayMoneyValue[];
  inspector: OverviewInspectorData;
};

export function OverviewWorkspace(props: Props) {
  const [inspectorOpen, setInspectorOpen] = useState(false);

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
            onClick={() => setInspectorOpen(true)}
          >
            Summary
          </button>
        </div>
      </header>

      {/* Real Net & Balance per Currency */}
      <section aria-label="Real net and balance">
        <div className="section-label">
          <span>Real net &amp; running balance</span>
          <Link href="/settings?tab=balance" className="subtle">
            Configure balance →
          </Link>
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
                      Balance <span className="mono">{card.balanceFormatted}</span>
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
          <div className="kpi-card">
            <div className="kpi-label">Planned income</div>
            <div className="kpi-value">
              <MoneyStack values={props.incomeSummary} />
            </div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Committed commitments</div>
            <div className="kpi-value">
              <MoneyStack values={props.committedExpenseSummary} />
            </div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Projected net</div>
            <div className="kpi-value">
              <MoneyStack values={props.projectedNetSummary} />
            </div>
          </div>
        </div>
      </section>

      {/* Spent vs Plan */}
      <section className="card" aria-label="Spent versus plan">
        <div className="card-header">
          <div>
            <h2 className="card-title">Spent vs plan</h2>
            <span className="subtle">Observed ledger vs budgeted commitments</span>
          </div>
          <Link href={`/spending?month=${props.month}`} className="subtle">
            Analyze by category →
          </Link>
        </div>
        {props.planBars.length === 0 ? (
          <p className="muted" style={{ margin: 0 }}>
            No budgeted commitments or observed expenses in {props.monthLabel}.
          </p>
        ) : (
          props.planBars.map((bar) => (
            <div className="bar-row" key={bar.currency}>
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
              {bar.differenceFormatted ? (
                <div className="subtle">
                  {bar.status === "over" ? "Over plan by " : bar.status === "under" ? "Under plan by " : "On plan · "}
                  <span className="mono">{bar.differenceFormatted}</span>
                </div>
              ) : null}
            </div>
          ))
        )}
      </section>

      {/* 6-Month Trend & Category Mix */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: 12 }}>
        <section className="card" aria-label="Six month trend">
          <div className="card-header">
            <h2 className="card-title">6-month planned trend</h2>
            <span className="subtle">Income vs expenses</span>
          </div>
          <div className="sparkbars" style={{ height: 110 }}>
            {props.trend.map((pt) => (
              <div className="sparkbar-col" key={pt.month} title={pt.label}>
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
              </div>
            ))}
          </div>
        </section>

        <section className="card" aria-label="Planned spend mix">
          <div className="card-header">
            <h2 className="card-title">Planned spend by category</h2>
            <Link href="/commitments" className="subtle">
              Edit →
            </Link>
          </div>
          {props.categoryMix.length === 0 ? (
            <p className="muted" style={{ margin: 0 }}>
              No budgeted commitments yet.
            </p>
          ) : (
            props.categoryMix.slice(0, 6).map((item) => (
              <div className="bar-row" key={item.name}>
                <div className="bar-row-top">
                  <span>{item.name}</span>
                  <MoneyStack values={item.values} />
                </div>
                <div className="progress-track">
                  <div className="progress-fill" style={{ width: `${item.pct}%` }} />
                </div>
              </div>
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
            <span className="insp-kv-val mono">
              {props.inspector.obligationsPaid} / {props.inspector.obligationsTotal}
            </span>
          </div>
          {props.inspector.obligationsOverdue > 0 ? (
            <div className="insp-kv">
              <span className="insp-kv-label">Overdue</span>
              <span className="badge badge-danger">{props.inspector.obligationsOverdue} overdue</span>
            </div>
          ) : null}
          {props.inspector.visaStatementsCount > 0 ? (
            <div className="insp-kv">
              <span className="insp-kv-label">Visa due</span>
              <span className="insp-kv-val mono">{props.inspector.visaSummary}</span>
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
            <span className="insp-kv-val mono">
              {props.inspector.autoCharged} / {props.inspector.autoTotal}
            </span>
          </div>
          {props.inspector.autoPriceChanged > 0 ? (
            <div className="insp-kv">
              <span className="insp-kv-label">Price changes</span>
              <span className="badge badge-warn">{props.inspector.autoPriceChanged} alert</span>
            </div>
          ) : null}
          {props.inspector.autoMissed > 0 ? (
            <div className="insp-kv">
              <span className="insp-kv-label">Missed charges</span>
              <span className="badge badge-danger">{props.inspector.autoMissed} missed</span>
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
          <div className="insp-kv" key={s.label}>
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
          </div>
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
    />
  );
}
