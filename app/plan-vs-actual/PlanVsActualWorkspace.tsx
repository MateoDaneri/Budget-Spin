"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState, useTransition } from "react";
import { CategoryPill, type CategoryOption } from "@/app/components/ui/CategoryPill";
import { ChevronLeftIcon } from "@/app/components/ui/Icons";
import { useToast } from "@/app/components/ui/ToastProvider";
import { includeCommitmentInPlanAction } from "@/src/actions/commitments";
import { formErrorMessage } from "@/src/actions/error-codes";
import type { Currency } from "@/src/db/repository";
import { formatMoney } from "@/src/finance/money";
import type {
  PlanBreakdownBucket,
  PlanVsActualCurrencyBreakdown
} from "@/src/finance/plan-vs-actual-breakdown";

type Props = {
  month: string;
  monthLabel: string;
  prevMonth: string;
  nextMonth: string;
  todayMonth: string;
  initialCurrency: string;
  initialBucketId: string | null;
  initialCategoryKey: string | null;
  initialDay: string | null;
  initialMethod: "all" | "statement" | "credit" | "debit" | "transfer" | "splitwise";
  currencies: Currency[];
  categories: CategoryOption[];
  breakdowns: PlanVsActualCurrencyBreakdown[];
};

type MethodFilter = "all" | "statement" | "credit" | "debit" | "transfer" | "splitwise";
type SortMode = "largest" | "newest";

function fmt(amountMinor: number, code: string, currencies: Currency[]): string {
  const unit = currencies.find((c) => c.code === code);
  return unit ? formatMoney(amountMinor, unit) : `${code} ${amountMinor}`;
}

function fmtSigned(amountMinor: number, code: string, currencies: Currency[]): string {
  if (amountMinor === 0) return fmt(0, code, currencies);
  const sign = amountMinor > 0 ? "+" : "-";
  return `${sign}${fmt(Math.abs(amountMinor), code, currencies)}`;
}

function shortMonthDay(iso: string | null): string | null {
  if (!iso || iso.length < 10) return null;
  return iso.slice(5, 10);
}

function bucketStatusBadge(bucket: PlanBreakdownBucket): { label: string; className: string } {
  if (bucket.kind === "unplanned") {
    return { label: "Unplanned", className: "badge-warn" };
  }
  if (bucket.kind === "unbudgeted") {
    const md = shortMonthDay(bucket.paidAt);
    return { label: md ? `Not in plan · Paid ${md}` : "Not in plan", className: "badge-warn" };
  }
  if (bucket.kind === "card_pool") {
    const md = shortMonthDay(bucket.paidAt);
    if (bucket.usesStatementBasis) {
      if (bucket.isPaid) {
        return bucket.deltaMinor > 0
          ? { label: md ? `Over · Paid ${md}` : "Over · Paid", className: "badge-danger" }
          : { label: md ? `Paid ${md}` : "Paid", className: "badge-ok" };
      }
      if (bucket.deltaMinor > 0) return { label: "Statement over plan", className: "badge-danger" };
      return { label: "Statement due", className: "badge-warn" };
    }
    if (bucket.deltaMinor > 0) return { label: "Over estimate", className: "badge-danger" };
    if (bucket.isPaid) return { label: "Statement paid", className: "badge-ok" };
    return { label: "Within estimate", className: "badge-ok" };
  }
  if (bucket.kind === "budget_only") {
    if (bucket.deltaMinor > 0) return { label: "Over budget", className: "badge-danger" };
    return { label: "Within budget", className: "badge-ok" };
  }
  if (bucket.isPaid) {
    const md = shortMonthDay(bucket.paidAt);
    return { label: md ? `Paid ${md}` : "Paid", className: "badge-ok" };
  }
  if (bucket.observedMinor > 0) {
    if (bucket.deltaMinor > 0) return { label: "Price up", className: "badge-warn" };
    return { label: "Charged", className: "badge-ok" };
  }
  if (bucket.status === "overdue" || bucket.status === "missed") {
    return { label: bucket.status === "overdue" ? "Overdue" : "Missed", className: "badge-danger" };
  }
  return { label: "Pending", className: "badge-neutral" };
}

function methodLabel(method: "statement" | "credit" | "debit" | "transfer" | "splitwise" | null): string | null {
  if (method === "statement") return "Statement";
  if (method === "credit") return "Credit";
  if (method === "debit") return "Debit";
  if (method === "transfer") return "Transfer";
  if (method === "splitwise") return "Splitwise";
  return null;
}

export function PlanVsActualWorkspace(props: Props) {
  const router = useRouter();
  const { notify } = useToast();
  const [isPending, startTransition] = useTransition();
  const [selectedCurrency, setSelectedCurrency] = useState(props.initialCurrency);
  const [selectedBucketId, setSelectedBucketId] = useState<string | null>(props.initialBucketId);
  const [selectedCategoryKey, setSelectedCategoryKey] = useState<string | null>(props.initialCategoryKey);
  const [selectedDay, setSelectedDay] = useState<string | null>(props.initialDay);
  const [methodFilter, setMethodFilter] = useState<MethodFilter>(props.initialMethod);
  const [sortMode, setSortMode] = useState<SortMode>("largest");
  const [query, setQuery] = useState("");

  function handleIncludeInPlan(commitmentId: number, name: string) {
    startTransition(async () => {
      const res = await includeCommitmentInPlanAction(commitmentId);
      if (!res.ok) {
        notify(formErrorMessage(res.errorCode) ?? "Open Edit to set amount / FX rate first.", { tone: "error" });
        return;
      }
      router.refresh();
      notify(`${name} included in Planned`);
    });
  }

  const active = useMemo(
    () =>
      props.breakdowns.find((b) => b.currency === selectedCurrency) ??
      props.breakdowns[0] ??
      null,
    [props.breakdowns, selectedCurrency]
  );

  const selectedBucket = useMemo(
    () => (active && selectedBucketId ? active.buckets.find((b) => b.id === selectedBucketId) ?? null : null),
    [active, selectedBucketId]
  );

  const selectedCategoryLabel = useMemo(() => {
    if (!selectedCategoryKey) return null;
    if (selectedCategoryKey === "uncat") return "Other / Uncategorized";
    const id = Number(selectedCategoryKey);
    return props.categories.find((c) => c.id === id)?.name ?? `Category #${id}`;
  }, [selectedCategoryKey, props.categories]);

  const filteredMovements = useMemo(() => {
    if (!active) return [];
    const normalizedQuery = query.trim().toLowerCase();
    const list = active.movements.filter((m) => {
      if (selectedBucket && m.bucketId !== selectedBucket.id) return false;
      if (selectedCategoryKey) {
        if (selectedCategoryKey === "uncat") {
          if (m.categoryId !== null && m.categoryName.trim().toLowerCase() !== "other") return false;
        } else if (String(m.categoryId ?? "") !== selectedCategoryKey) {
          return false;
        }
      }
      if (selectedDay && m.date !== selectedDay) return false;
      if (methodFilter !== "all" && m.paymentMethod !== methodFilter) return false;
      if (normalizedQuery) {
        const hay = `${m.description} ${m.categoryName} ${m.bucketLabel}`.toLowerCase();
        if (!hay.includes(normalizedQuery)) return false;
      }
      return true;
    });

    if (sortMode === "largest") {
      return [...list].sort(
        (a, b) => Math.abs(b.amountMinor) - Math.abs(a.amountMinor) || b.date.localeCompare(a.date)
      );
    }
    return list;
  }, [active, selectedBucket, selectedCategoryKey, selectedDay, methodFilter, sortMode, query]);

  const filteredSumMinor = useMemo(
    () => filteredMovements.reduce((sum, m) => sum + m.amountMinor, 0),
    [filteredMovements]
  );

  const filteredAccruingMovements = useMemo(() => {
    if (!active || active.accruingCardMovements.length === 0) return [];
    if (selectedBucket && selectedBucket.id !== "card") return [];
    const normalizedQuery = query.trim().toLowerCase();
    const list = active.accruingCardMovements.filter((m) => {
      if (selectedCategoryKey) {
        if (selectedCategoryKey === "uncat") {
          if (m.categoryId !== null && m.categoryName.trim().toLowerCase() !== "other") return false;
        } else if (String(m.categoryId ?? "") !== selectedCategoryKey) {
          return false;
        }
      }
      if (selectedDay && m.date !== selectedDay) return false;
      if (normalizedQuery) {
        const hay = `${m.description} ${m.categoryName} ${m.bucketLabel}`.toLowerCase();
        if (!hay.includes(normalizedQuery)) return false;
      }
      return true;
    });
    if (sortMode === "largest") {
      return [...list].sort(
        (a, b) => Math.abs(b.amountMinor) - Math.abs(a.amountMinor) || b.date.localeCompare(a.date)
      );
    }
    return list;
  }, [active, selectedBucket, selectedCategoryKey, selectedDay, sortMode, query]);

  const filteredAccruingSumMinor = useMemo(
    () => filteredAccruingMovements.reduce((sum, m) => sum + m.amountMinor, 0),
    [filteredAccruingMovements]
  );

  const hasStatementMovement = useMemo(
    () => Boolean(active?.movements.some((m) => m.paymentMethod === "statement")),
    [active]
  );

  const pctOfPlan =
    active && active.hasPlan && active.plannedTotalMinor > 0
      ? Math.round((active.observedTotalMinor / active.plannedTotalMinor) * 100)
      : null;

  const switchCurrency = (code: string) => {
    setSelectedCurrency(code);
    setSelectedBucketId(null);
    setSelectedCategoryKey(null);
    setSelectedDay(null);
    setMethodFilter("all");
    setQuery("");
  };

  return (
    <div className="ws-single">
      {/* Header */}
      <header className="ws-header">
        <div>
          <Link
            href={`/?month=${props.month}`}
            className="btn btn-ghost btn-sm"
            style={{ paddingLeft: 0, marginBottom: 4 }}
          >
            <ChevronLeftIcon size={14} />
            <span>Back to Overview</span>
          </Link>
          <h1 className="ws-title">Plan vs Observed · {props.monthLabel}</h1>
          <p className="ws-subtitle">
            Exact reconciliation between planned commitments and observed spending
          </p>
        </div>
        <div className="ws-actions">
          {props.breakdowns.length > 1 ? (
            <div className="tab-bar" role="tablist" aria-label="Currency">
              {props.breakdowns.map((b) => (
                <button
                  key={b.currency}
                  type="button"
                  role="tab"
                  aria-selected={active?.currency === b.currency}
                  className={`tab-btn ${active?.currency === b.currency ? "active" : ""}`}
                  onClick={() => switchCurrency(b.currency)}
                >
                  {b.currency}
                </button>
              ))}
            </div>
          ) : null}
          <nav className="month-picker" aria-label="Choose month">
            <Link
              href={`/plan-vs-actual?month=${props.prevMonth}&currency=${active?.currency ?? selectedCurrency}`}
              aria-label="Previous month"
            >
              ←
            </Link>
            <Link href={`/plan-vs-actual?month=${props.todayMonth}&currency=${active?.currency ?? selectedCurrency}`}>
              Today
            </Link>
            <Link
              href={`/plan-vs-actual?month=${props.nextMonth}&currency=${active?.currency ?? selectedCurrency}`}
              aria-label="Next month"
            >
              →
            </Link>
          </nav>
        </div>
      </header>

      {!active ? (
        <section className="card">
          <p className="muted" style={{ margin: 0 }}>
            No budgeted commitments or observed spending recorded for {props.monthLabel}.
          </p>
        </section>
      ) : (
        <>
          {/* 4-KPI Summary Strip */}
          <div className="kpi-grid">
            <div className="kpi-card">
              <div className="kpi-label">
                <span>Planned ({active.currency})</span>
                <Link href={`/commitments?month=${props.month}`} className="subtle">
                  Edit →
                </Link>
              </div>
              <div className="kpi-value">
                {active.hasPlan ? fmt(active.plannedTotalMinor, active.currency, props.currencies) : "—"}
              </div>
              <div className="subtle">
                {active.buckets.filter((b) => b.kind !== "unplanned" && b.kind !== "unbudgeted").length} planned bucket
                {active.buckets.filter((b) => b.kind !== "unplanned" && b.kind !== "unbudgeted").length === 1 ? "" : "s"}
              </div>
            </div>

            <div className="kpi-card">
              <div className="kpi-label">
                <span>Observed ({active.currency})</span>
                <Link href={`/transactions?month=${props.month}`} className="subtle">
                  Activity →
                </Link>
              </div>
              <div className="kpi-value">
                {fmt(active.observedTotalMinor, active.currency, props.currencies)}
              </div>
              <div className="subtle">
                {active.movements.length} movement{active.movements.length === 1 ? "" : "s"}
                {pctOfPlan !== null ? ` · ${pctOfPlan}% of plan` : ""}
              </div>
            </div>

            <div className="kpi-card">
              <div className="kpi-label">
                <span>
                  {active.status === "over"
                    ? "Over plan"
                    : active.status === "under"
                      ? "Under plan"
                      : active.status === "on-plan"
                        ? "On plan"
                        : "Unplanned"}
                </span>
                <span
                  className={`badge ${
                    active.status === "over"
                      ? "badge-danger"
                      : active.status === "under"
                        ? "badge-ok"
                        : active.status === "on-plan"
                          ? "badge-warn"
                          : "badge-neutral"
                  }`}
                >
                  {active.status === "over"
                    ? "Over"
                    : active.status === "under"
                      ? "Under"
                      : active.status === "on-plan"
                        ? "Exact"
                        : "No plan"}
                </span>
              </div>
              <div
                className="kpi-value"
                style={{
                  color:
                    active.status === "over"
                      ? "var(--danger)"
                      : active.status === "under"
                        ? "var(--ok)"
                        : "var(--text)"
                }}
              >
                {active.varianceMinor !== null
                  ? fmtSigned(active.varianceMinor, active.currency, props.currencies)
                  : fmt(active.observedTotalMinor, active.currency, props.currencies)}
              </div>
              <div className="subtle">
                {active.unplannedObservedMinor > 0
                  ? `${fmt(active.unplannedObservedMinor, active.currency, props.currencies)} outside plan (${active.unplannedCount})`
                  : "All observed spending mapped to plan buckets"}
              </div>
            </div>

            <Link href={`/commitments?tab=due&month=${props.month}`} className="kpi-card kpi-card-link">
              <div className="kpi-label">
                <span>Still pending in plan</span>
                {active.pendingCount > 0 ? (
                  <span className="badge badge-warn">{active.pendingCount} unpaid</span>
                ) : (
                  <span className="badge badge-ok">Clear</span>
                )}
              </div>
              <div className="kpi-value">
                {fmt(active.pendingPlannedMinor, active.currency, props.currencies)}
              </div>
              <div className="subtle">
                {active.pendingCount > 0
                  ? "Open unpaid obligations / auto subs →"
                  : "No unpaid non-card commitments remaining"}
              </div>
            </Link>
          </div>

          {/* Variance Bridge Table */}
          <section className="card" aria-label="Variance breakdown by bucket">
            <div className="card-header">
              <div>
                <h2 className="card-title">Where the difference comes from</h2>
                <span className="subtle">
                  Click any row to filter the movements below · sorted by largest overrun first
                </span>
              </div>
              {selectedBucket ? (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setSelectedBucketId(null)}
                >
                  Show all buckets ✕
                </button>
              ) : null}
            </div>

            <div className="pva-table-wrap">
              <table className="pva-table">
                <thead>
                  <tr>
                    <th>Bucket</th>
                    <th>Status</th>
                    <th className="num">Planned</th>
                    <th className="num">Observed</th>
                    <th className="num">Difference</th>
                    <th className="num">Movements</th>
                  </tr>
                </thead>
                <tbody>
                  {active.buckets.map((bucket) => {
                    const isSelected = selectedBucket?.id === bucket.id;
                    const statusBadge = bucketStatusBadge(bucket);
                    const deltaColor =
                      bucket.deltaMinor > 0
                        ? "var(--danger)"
                        : bucket.deltaMinor < 0
                          ? "var(--ok)"
                          : "var(--text-2)";

                    return (
                      <tr
                        key={bucket.id}
                        className={isSelected ? "selected" : ""}
                        onClick={() =>
                          setSelectedBucketId(isSelected ? null : bucket.id)
                        }
                      >
                        <td>
                          <div className="pva-bucket-name">
                            <span>{bucket.name}</span>
                            {bucket.isOptional ? (
                              <span className="badge badge-neutral">Optional</span>
                            ) : null}
                            {bucket.kind === "unbudgeted" && bucket.commitmentId !== null ? (
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                style={{ padding: "2px 8px", fontSize: 11 }}
                                disabled={isPending}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleIncludeInPlan(bucket.commitmentId!, bucket.name);
                                }}
                              >
                                Include in plan
                              </button>
                            ) : null}
                            {bucket.commitmentId !== null ? (
                              <Link
                                href={`/commitments?month=${props.month}&id=${bucket.commitmentId}`}
                                className="subtle"
                                style={{ fontSize: 11.5, marginLeft: 4 }}
                                onClick={(e) => e.stopPropagation()}
                              >
                                Edit →
                              </Link>
                            ) : null}
                          </div>
                          <div className="subtle" style={{ fontSize: 11.5 }}>
                            {bucket.subtitle}
                            {bucket.kind === "manual" && bucket.isPaid && bucket.observedMinor === 0
                              ? " · Marked paid without a linked transaction"
                              : ""}
                          </div>
                          {bucket.subItems.length > 0 || bucket.accruingCardCount > 0 ? (
                            <div className="pva-subitems">
                              {bucket.usesStatementBasis && bucket.accruingCardCount > 0 ? (
                                <a
                                  href="#accruing-card-section"
                                  className="pva-subchip"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setSelectedBucketId("card");
                                  }}
                                  title="Current-month credit card purchases billed on next month's statement (not double-counted in Observed)"
                                >
                                  <span>Accruing for next statement</span>
                                  <span className="mono">
                                    {fmt(bucket.accruingCardMinor, active.currency, props.currencies)} ({bucket.accruingCardCount})
                                  </span>
                                </a>
                              ) : null}
                              {bucket.subItems.map((sub) => (
                                <Link
                                  key={sub.commitmentId}
                                  href={`/commitments?month=${props.month}&id=${sub.commitmentId}`}
                                  className="pva-subchip"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  <span>{sub.name}</span>
                                  <span className="mono">
                                    {sub.isCardPayment
                                      ? `Est ${fmt(sub.plannedMinor, active.currency, props.currencies)}`
                                      : `${fmt(sub.observedMinor || sub.plannedMinor, active.currency, props.currencies)} on card`}
                                  </span>
                                </Link>
                              ))}
                            </div>
                          ) : null}
                        </td>
                        <td>
                          <span className={`badge ${statusBadge.className}`}>{statusBadge.label}</span>
                        </td>
                        <td className="num mono">
                          {bucket.plannedMinor > 0
                            ? fmt(bucket.plannedMinor, active.currency, props.currencies)
                            : "—"}
                        </td>
                        <td className="num mono">
                          {fmt(bucket.observedMinor, active.currency, props.currencies)}
                        </td>
                        <td className="num mono" style={{ color: deltaColor, fontWeight: 600 }}>
                          {fmtSigned(bucket.deltaMinor, active.currency, props.currencies)}
                        </td>
                        <td className="num mono muted">{bucket.movementCount}</td>
                      </tr>
                    );
                  })}
                </tbody>
                <tfoot>
                  <tr>
                    <td colSpan={2}>
                      <strong>Total ({active.currency})</strong>
                    </td>
                    <td className="num mono">
                      <strong>
                        {active.hasPlan
                          ? fmt(active.plannedTotalMinor, active.currency, props.currencies)
                          : "—"}
                      </strong>
                    </td>
                    <td className="num mono">
                      <strong>{fmt(active.observedTotalMinor, active.currency, props.currencies)}</strong>
                    </td>
                    <td
                      className="num mono"
                      style={{
                        color:
                          active.varianceMinor !== null && active.varianceMinor > 0
                            ? "var(--danger)"
                            : active.varianceMinor !== null && active.varianceMinor < 0
                              ? "var(--ok)"
                              : "var(--text)",
                        fontWeight: 700
                      }}
                    >
                      {active.varianceMinor !== null
                        ? fmtSigned(active.varianceMinor, active.currency, props.currencies)
                        : fmt(active.observedTotalMinor, active.currency, props.currencies)}
                    </td>
                    <td className="num mono">
                      <strong>{active.movements.length}</strong>
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </section>

          {/* Full Movements Explorer */}
          <section className="card" aria-label="Observed movements in breakdown">
            <div className="card-header" style={{ flexWrap: "wrap", gap: 10 }}>
              <div>
                <h2 className="card-title">
                  {selectedBucket
                    ? `Movements in ${selectedBucket.name} (${filteredMovements.length})`
                    : `Observed movements in ${active.currency} (${filteredMovements.length})`}
                </h2>
                <span className="subtle">
                  Showing{" "}
                  <span className="mono">{fmt(filteredSumMinor, active.currency, props.currencies)}</span>
                  {selectedBucket ? ` · ${selectedBucket.name}` : ""}
                  {selectedCategoryLabel ? ` · ${selectedCategoryLabel}` : ""}
                  {selectedDay ? ` · ${selectedDay}` : ""}
                </span>
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <input
                  type="search"
                  className="search-input"
                  style={{ width: 200 }}
                  placeholder="Filter merchant or category…"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  aria-label="Filter movements"
                />
                <div className="tab-bar" role="group" aria-label="Payment method filter">
                  {(
                    [
                      ["all", "All"],
                      ...(hasStatementMovement ? ([["statement", "Statement"]] as const) : []),
                      ["credit", "Credit"],
                      ["debit", "Debit"],
                      ["transfer", "Transfer"],
                      ["splitwise", "Splitwise"]
                    ] as ReadonlyArray<readonly [MethodFilter, string]>
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      className={`tab-btn ${methodFilter === key ? "active" : ""}`}
                      onClick={() => setMethodFilter(key)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <div className="tab-bar" role="group" aria-label="Sort movements">
                  <button
                    type="button"
                    className={`tab-btn ${sortMode === "largest" ? "active" : ""}`}
                    onClick={() => setSortMode("largest")}
                  >
                    Largest
                  </button>
                  <button
                    type="button"
                    className={`tab-btn ${sortMode === "newest" ? "active" : ""}`}
                    onClick={() => setSortMode("newest")}
                  >
                    Newest
                  </button>
                </div>
              </div>
            </div>

            {selectedBucket || selectedCategoryLabel || selectedDay || methodFilter !== "all" || query.trim() ? (
              <div className="toolbar" style={{ marginBottom: 10 }}>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                  {selectedBucket ? (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => setSelectedBucketId(null)}
                    >
                      Bucket: {selectedBucket.name} ✕
                    </button>
                  ) : null}
                  {selectedCategoryLabel ? (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => setSelectedCategoryKey(null)}
                    >
                      Category: {selectedCategoryLabel} ✕
                    </button>
                  ) : null}
                  {selectedDay ? (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => setSelectedDay(null)}
                    >
                      Day: {selectedDay} ✕
                    </button>
                  ) : null}
                </div>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => {
                    setSelectedBucketId(null);
                    setSelectedCategoryKey(null);
                    setSelectedDay(null);
                    setMethodFilter("all");
                    setQuery("");
                  }}
                >
                  Clear all filters
                </button>
              </div>
            ) : null}

            {filteredMovements.length === 0 ? (
              <p className="muted" style={{ margin: 0 }}>
                No observed movements match the current filter.
              </p>
            ) : (
              <div className="list-group">
                {filteredMovements.map((m) => {
                  const badge = methodLabel(m.paymentMethod);
                  return (
                    <div key={m.key} className="list-row" style={{ cursor: "default" }}>
                      <div className="list-row-main">
                        <Link
                          href={
                            m.source === "statement"
                              ? `/commitments?tab=due&month=${props.month}#visa-statements-title`
                              : m.source === "splitwise"
                                ? `/transactions?tab=splitwise&month=${props.month}`
                                : `/transactions?q=${encodeURIComponent(m.description)}`
                          }
                          className="list-row-title"
                        >
                          {m.description}
                        </Link>
                        <div className="list-row-meta">
                          <span className="mono">{m.date}</span>
                          {badge ? <span className="badge badge-neutral">{badge}</span> : null}
                          <span
                            className={`badge ${
                              m.bucketKind === "unplanned" || m.bucketKind === "unbudgeted"
                                ? "badge-warn"
                                : "badge-neutral"
                            }`}
                          >
                            {m.bucketLabel}
                          </span>
                          {m.isRefund ? <span className="badge badge-ok">Refund</span> : null}
                          {m.isPaired && m.pairPaidMinor !== null ? (
                            <span>
                              · Your share (paid {fmt(m.pairPaidMinor, active.currency, props.currencies)})
                            </span>
                          ) : null}
                        </div>
                      </div>
                      <div className="list-row-right">
                        {m.source !== "statement" ? (
                          <CategoryPill
                            source={m.source}
                            id={m.refId}
                            categoryId={m.categoryId}
                            categories={props.categories}
                          />
                        ) : (
                          <Link
                            href={`/commitments?tab=due&month=${props.month}#visa-statements-title`}
                            className="badge badge-neutral"
                          >
                            Visa statement →
                          </Link>
                        )}
                        <span
                          className="list-row-amount"
                          style={{ color: m.amountMinor < 0 ? "var(--ok)" : "var(--text)" }}
                        >
                          {fmt(m.amountMinor, active.currency, props.currencies)}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* Current-month credit card purchases accruing toward next statement (informational, never double-counted) */}
          {active.accruingCardMovements.length > 0 && (!selectedBucket || selectedBucket.id === "card") ? (
            <section
              id="accruing-card-section"
              className="card"
              aria-label="Credit card purchases accruing for next statement"
            >
              <div className="card-header" style={{ flexWrap: "wrap", gap: 10 }}>
                <div>
                  <h2 className="card-title">
                    Accruing for next statement ({filteredAccruingMovements.length})
                  </h2>
                  <span className="subtle">
                    <span className="mono">
                      {fmt(filteredAccruingSumMinor, active.currency, props.currencies)}
                    </span>{" "}
                    in {props.monthLabel} credit card purchases · billed on next month&apos;s Visa statement
                    (not double-counted in Observed above)
                  </span>
                </div>
                <span className="badge badge-neutral">Next cycle</span>
              </div>

              {filteredAccruingMovements.length === 0 ? (
                <p className="muted" style={{ margin: 0 }}>
                  No accruing credit card purchases match the current filter.
                </p>
              ) : (
                <div className="list-group">
                  {filteredAccruingMovements.map((m) => (
                    <div key={m.key} className="list-row" style={{ cursor: "default" }}>
                      <div className="list-row-main">
                        <Link
                          href={`/transactions?q=${encodeURIComponent(m.description)}`}
                          className="list-row-title"
                        >
                          {m.description}
                        </Link>
                        <div className="list-row-meta">
                          <span className="mono">{m.date}</span>
                          <span className="badge badge-neutral">Credit</span>
                          {m.isRefund ? <span className="badge badge-ok">Refund</span> : null}
                          {m.isPaired && m.pairPaidMinor !== null ? (
                            <span>
                              · Your share (paid {fmt(m.pairPaidMinor, active.currency, props.currencies)})
                            </span>
                          ) : null}
                        </div>
                      </div>
                      <div className="list-row-right">
                        {m.source !== "statement" ? (
                          <CategoryPill
                            source={m.source}
                            id={m.refId}
                            categoryId={m.categoryId}
                            categories={props.categories}
                          />
                        ) : null}
                        <span
                          className="list-row-amount"
                          style={{ color: m.amountMinor < 0 ? "var(--ok)" : "var(--text)" }}
                        >
                          {fmt(m.amountMinor, active.currency, props.currencies)}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          ) : null}
        </>
      )}
    </div>
  );
}
