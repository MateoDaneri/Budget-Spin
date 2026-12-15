"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { MoneyStack } from "@/app/components/MoneyStack";
import { CheckIcon, PlusIcon } from "@/app/components/ui/Icons";
import { SplitWorkspace } from "@/app/components/ui/SplitWorkspace";
import { useToast } from "@/app/components/ui/ToastProvider";
import { formErrorMessage } from "@/src/actions/error-codes";
import {
  deletePlanInlineAction,
  deletePlanItemInlineAction,
  savePlanInlineAction,
  savePlanItemInlineAction,
  togglePlanItemInlineAction
} from "@/src/actions/settings";
import type { Currency, FinancialPlan, PlanItem } from "@/src/db/repository";
import type { DisplayMoneyValue } from "@/src/finance/display-money";
import type { ResolvedFxDisplayHint } from "@/src/finance/fx-resolver";
import { formatMoney, minorToInputValue } from "@/src/finance/money";

export type PlanCardView = {
  plan: FinancialPlan;
  items: PlanItem[];
  targetValues: DisplayMoneyValue[];
  doneValues: DisplayMoneyValue[];
  remainingValues: DisplayMoneyValue[];
  monthlyRequiredValues: DisplayMoneyValue[];
  committedGapValues: DisplayMoneyValue[];
  withOptionalGapValues: DisplayMoneyValue[];
  committedFits: boolean;
  withOptionalFits: boolean;
  progressPct: number;
  monthsCount: number;
  monthlyRows: Array<{
    month: string;
    label: string;
    committedNet: DisplayMoneyValue[];
    withOptionalNet: DisplayMoneyValue[];
  }>;
};

type Props = {
  plans: PlanCardView[];
  currencies: Currency[];
  baseCurrencyCode: string;
  autoFxHints?: Record<string, ResolvedFxDisplayHint>;
  errorBanner: string | null;
};

export function PlansWorkspace(props: Props) {
  const router = useRouter();
  const { notify } = useToast();
  const [isPending, startTransition] = useTransition();

  const [selectedId, setSelectedId] = useState<number | null>(props.plans[0]?.plan.id ?? null);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);

  const activePlan = props.plans.find((p) => p.plan.id === selectedId) ?? props.plans[0] ?? null;

  function fmtItem(item: PlanItem) {
    const unit = props.currencies.find((c) => c.code === item.currencyCode);
    return unit ? formatMoney(item.amountMinor, unit) : `${item.currencyCode} ${item.amountMinor}`;
  }

  function handleToggleItem(item: PlanItem) {
    startTransition(async () => {
      const res = await togglePlanItemInlineAction({ id: item.id, isDone: !item.isDone });
      if (!res.ok) {
        notify("Could not update item.", { tone: "error" });
        return;
      }
      router.refresh();
      notify(!item.isDone ? `Done: ${item.description}` : `Pending: ${item.description}`);
    });
  }

  function handleDeleteItem(item: PlanItem) {
    startTransition(async () => {
      const res = await deletePlanItemInlineAction(item.id);
      if (!res.ok) {
        notify("Could not remove item.", { tone: "error" });
        return;
      }
      router.refresh();
      notify(`Removed ${item.description}`);
    });
  }

  const center = (
    <>
      <header className="ws-header">
        <div>
          <h1 className="ws-title">Plans</h1>
          <p className="ws-subtitle">Savings goals projected against budgeted commitments</p>
        </div>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          onClick={() => {
            setCreating(true);
            setEditing(false);
            setMobileOpen(true);
          }}
        >
          <PlusIcon size={14} />
          <span>New plan</span>
        </button>
      </header>

      {props.errorBanner ? (
        <div className="alert alert-danger" role="alert">
          {props.errorBanner}
        </div>
      ) : null}

      {props.plans.length === 0 ? (
        <div className="card">
          <p className="muted" style={{ margin: 0 }}>
            No active plans yet. Click <strong>+ New plan</strong> to create a savings target.
          </p>
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {props.plans.map((view) => {
            const isSelected = !creating && activePlan?.plan.id === view.plan.id;
            return (
              <article
                key={view.plan.id}
                className="card"
                style={{
                  borderColor: isSelected ? "var(--accent)" : undefined,
                  cursor: "pointer"
                }}
                onClick={() => {
                  setSelectedId(view.plan.id);
                  setCreating(false);
                  setEditing(false);
                  setMobileOpen(true);
                }}
              >
                <div className="card-header">
                  <div>
                    <h2 style={{ margin: 0, fontSize: 15 }}>{view.plan.name}</h2>
                    <div className="subtle">
                      Target {view.plan.targetDate} · {view.monthsCount} month{view.monthsCount === 1 ? "" : "s"}
                      {view.plan.notes ? ` · ${view.plan.notes}` : ""}
                    </div>
                  </div>
                  <div style={{ textAlign: "right" }}>
                    <MoneyStack values={view.targetValues} />
                    <div>
                      <span className={`badge ${view.committedFits ? "badge-ok" : "badge-warn"}`}>
                        {view.committedFits ? "Fits committed" : "Tight on base"}
                      </span>
                    </div>
                  </div>
                </div>

                <div className="progress-track" style={{ marginBottom: 10 }}>
                  <div className="progress-fill ok" style={{ width: `${view.progressPct}%` }} />
                </div>

                {view.items.length > 0 ? (
                  <div className="list-group" onClick={(e) => e.stopPropagation()}>
                    {view.items.map((item) => (
                      <div key={item.id} className="list-row" style={{ cursor: "default" }}>
                        <button
                          type="button"
                          className={`check-btn ${item.isDone ? "checked" : ""}`}
                          aria-label={item.isDone ? `Mark ${item.description} pending` : `Mark ${item.description} done`}
                          disabled={isPending}
                          onClick={() => handleToggleItem(item)}
                        >
                          <CheckIcon size={12} />
                        </button>
                        <div className="list-row-main">
                          <div
                            className="list-row-title"
                            style={{ textDecoration: item.isDone ? "line-through" : undefined }}
                          >
                            {item.description}
                          </div>
                        </div>
                        <div className="list-row-right">
                          <span className="list-row-amount">{fmtItem(item)}</span>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            aria-label={`Remove ${item.description}`}
                            disabled={isPending}
                            onClick={() => handleDeleteItem(item)}
                          >
                            ×
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="subtle">No planned purchases added yet.</div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </>
  );

  const inspector = creating ? (
    <PlanEditorForm
      key="plan-create"
      currencies={props.currencies}
      baseCurrencyCode={props.baseCurrencyCode}
      autoFxHints={props.autoFxHints}
      onCancel={() => {
        setCreating(false);
        setMobileOpen(false);
      }}
      onSaved={() => {
        setCreating(false);
        router.refresh();
      }}
    />
  ) : activePlan ? (
    editing ? (
      <PlanEditorForm
        key={`plan-edit-${activePlan.plan.id}`}
        existing={activePlan.plan}
        currencies={props.currencies}
        baseCurrencyCode={props.baseCurrencyCode}
        autoFxHints={props.autoFxHints}
        onCancel={() => setEditing(false)}
        onSaved={() => {
          setEditing(false);
          router.refresh();
        }}
      />
    ) : (
      <PlanDetailInspector
        key={`plan-detail-${activePlan.plan.id}`}
        view={activePlan}
        currencies={props.currencies}
        baseCurrencyCode={props.baseCurrencyCode}
        autoFxHints={props.autoFxHints}
        onEdit={() => setEditing(true)}
      />
    )
  ) : (
    <div className="card">
      <p className="muted" style={{ margin: 0 }}>
        Select a plan to view scenario fit and add purchases.
      </p>
    </div>
  );

  return (
    <SplitWorkspace
      center={center}
      inspector={inspector}
      inspectorOpen={mobileOpen}
      inspectorTitle={creating ? "New Plan" : activePlan?.plan.name ?? "Plan"}
      onCloseInspector={() => setMobileOpen(false)}
    />
  );
}

function PlanDetailInspector({
  view,
  currencies,
  baseCurrencyCode,
  autoFxHints,
  onEdit
}: {
  view: PlanCardView;
  currencies: Currency[];
  baseCurrencyCode: string;
  autoFxHints?: Record<string, ResolvedFxDisplayHint>;
  onEdit: () => void;
}) {
  const router = useRouter();
  const { notify } = useToast();
  const [isPending, startTransition] = useTransition();

  const [desc, setDesc] = useState("");
  const [cur, setCur] = useState(view.plan.currencyCode);
  const [amt, setAmt] = useState("");
  const [fx, setFx] = useState(view.plan.fxRateToBase ? String(view.plan.fxRateToBase) : "");

  function handleAddItem(e: React.FormEvent) {
    e.preventDefault();
    startTransition(async () => {
      const res = await savePlanItemInlineAction({
        planId: view.plan.id,
        description: desc,
        currencyCode: cur,
        amountRaw: amt,
        fxRateRaw: cur !== baseCurrencyCode ? fx : null
      });
      if (!res.ok) {
        notify(formErrorMessage(res.errorCode) ?? "Could not add purchase.", { tone: "error" });
        return;
      }
      setDesc("");
      setAmt("");
      router.refresh();
      notify("Purchase added");
    });
  }

  function handleDeletePlan() {
    startTransition(async () => {
      const res = await deletePlanInlineAction(view.plan.id);
      if (!res.ok) {
        notify("Could not delete plan.", { tone: "error" });
        return;
      }
      router.refresh();
      notify(`Deleted ${view.plan.name}`);
    });
  }

  return (
    <>
      <div className="insp-section">
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <h2 style={{ margin: 0, fontSize: 16 }}>{view.plan.name}</h2>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onEdit}>
            Edit
          </button>
        </div>
        <div className="subtle">Target {view.plan.targetDate}</div>
      </div>

      <div className="insp-section">
        <div className="section-label">Scenario Fit</div>
        <div className="evidence-box">
          <div className="insp-kv">
            <span className="insp-kv-label">Remaining</span>
            <MoneyStack values={view.remainingValues} />
          </div>
          <div className="insp-kv">
            <span className="insp-kv-label">Monthly required</span>
            <MoneyStack values={view.monthlyRequiredValues} />
          </div>
          <div className="insp-kv">
            <span className="insp-kv-label">Base (committed)</span>
            <span className={`badge ${view.committedFits ? "badge-ok" : "badge-danger"}`}>
              <MoneyStack values={view.committedGapValues} />
            </span>
          </div>
          <div className="insp-kv">
            <span className="insp-kv-label">With optional</span>
            <span className={`badge ${view.withOptionalFits ? "badge-ok" : "badge-warn"}`}>
              <MoneyStack values={view.withOptionalGapValues} />
            </span>
          </div>
        </div>
      </div>

      {view.monthlyRows.length > 0 ? (
        <div className="insp-section">
          <div className="section-label">Monthly Inputs (next {Math.min(6, view.monthlyRows.length)})</div>
          <table className="table">
            <thead>
              <tr>
                <th>Month</th>
                <th>Base</th>
                <th>+ Opt</th>
              </tr>
            </thead>
            <tbody>
              {view.monthlyRows.slice(0, 6).map((m) => (
                <tr key={m.month}>
                  <td className="mono">
                    <Link
                      href={`/plan-vs-actual?month=${m.month}`}
                      style={{ color: "var(--accent)", textDecoration: "underline" }}
                      title={`Open ${m.month} Plan vs Observed breakdown`}
                    >
                      {m.month}
                    </Link>
                  </td>
                  <td>
                    <MoneyStack values={m.committedNet} />
                  </td>
                  <td>
                    <MoneyStack values={m.withOptionalNet} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      <div className="insp-section">
        <div className="section-label">Add Purchase</div>
        <form onSubmit={handleAddItem} className="form-stack">
          <div className="field">
            <label>Description</label>
            <input value={desc} onChange={(e) => setDesc(e.target.value)} placeholder="Flights, hotel…" required />
          </div>
          <div className="form-row">
            <div className="field">
              <label>Currency</label>
              <select value={cur} onChange={(e) => setCur(e.target.value)}>
                {currencies.map((c) => (
                  <option key={c.code} value={c.code}>
                    {c.code}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label>Amount</label>
              <input inputMode="decimal" value={amt} onChange={(e) => setAmt(e.target.value)} placeholder="250.00" required />
            </div>
          </div>
          {cur !== baseCurrencyCode ? (
            <div className="field">
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <label>
                  FX override ({cur} → {baseCurrencyCode}, optional)
                </label>
                {fx.trim() !== "" ? (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    style={{ padding: "0 4px", fontSize: 11.5 }}
                    onClick={() => setFx("")}
                  >
                    Use auto
                  </button>
                ) : null}
              </div>
              <input
                inputMode="decimal"
                value={fx}
                onChange={(e) => setFx(e.target.value)}
                placeholder={
                  autoFxHints?.[cur]
                    ? `Auto (${autoFxHints[cur].rate} · ${autoFxHints[cur].sourceLabel})`
                    : "Auto (Itaú / historical)"
                }
              />
            </div>
          ) : null}
          <button type="submit" className="btn btn-primary btn-sm" disabled={isPending}>
            Add purchase
          </button>
        </form>
      </div>

      <div className="insp-section">
        <button type="button" className="btn btn-quiet-danger btn-sm" disabled={isPending} onClick={handleDeletePlan}>
          Delete plan
        </button>
      </div>
    </>
  );
}

function PlanEditorForm({
  existing,
  currencies,
  baseCurrencyCode,
  autoFxHints,
  onCancel,
  onSaved
}: {
  existing?: FinancialPlan;
  currencies: Currency[];
  baseCurrencyCode: string;
  autoFxHints?: Record<string, ResolvedFxDisplayHint>;
  onCancel: () => void;
  onSaved: () => void;
}) {
  const { notify } = useToast();
  const [isPending, startTransition] = useTransition();

  const [name, setName] = useState(existing?.name ?? "");
  const [targetDate, setTargetDate] = useState(existing?.targetDate ?? "");
  const [currencyCode, setCurrencyCode] = useState(existing?.currencyCode ?? baseCurrencyCode);
  const initCur = currencies.find((c) => c.code === (existing?.currencyCode ?? baseCurrencyCode));
  const [targetAmountRaw, setTargetAmountRaw] = useState(
    existing && initCur ? minorToInputValue(existing.targetAmountMinor, initCur.minorUnit) : ""
  );
  const [fxRateRaw, setFxRateRaw] = useState(existing?.fxRateToBase ? String(existing.fxRateToBase) : "");
  const [notes, setNotes] = useState(existing?.notes ?? "");
  const [error, setError] = useState<string | null>(null);

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    startTransition(async () => {
      const res = await savePlanInlineAction({
        id: existing?.id,
        name,
        targetDate,
        currencyCode,
        targetAmountRaw,
        fxRateRaw: currencyCode !== baseCurrencyCode ? fxRateRaw : null,
        notes
      });
      if (!res.ok) {
        setError(formErrorMessage(res.errorCode) ?? "Could not save plan.");
        return;
      }
      notify(existing ? "Plan updated" : "Plan created");
      onSaved();
    });
  }

  return (
    <form onSubmit={handleSubmit} className="form-stack">
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <h2 style={{ margin: 0, fontSize: 16 }}>{existing ? "Edit plan" : "New plan"}</h2>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onCancel}>
          Cancel
        </button>
      </div>
      {error ? (
        <div className="form-error" role="alert">
          {error}
        </div>
      ) : null}
      <div className="field">
        <label>Plan name</label>
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Summer trip" required />
      </div>
      <div className="field">
        <label>Target date</label>
        <input type="date" value={targetDate} onChange={(e) => setTargetDate(e.target.value)} required />
      </div>
      <div className="form-row">
        <div className="field">
          <label>Currency</label>
          <select value={currencyCode} onChange={(e) => setCurrencyCode(e.target.value)}>
            {currencies.map((c) => (
              <option key={c.code} value={c.code}>
                {c.code}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label>Estimated total</label>
          <input
            inputMode="decimal"
            value={targetAmountRaw}
            onChange={(e) => setTargetAmountRaw(e.target.value)}
            placeholder="2500.00"
            required
          />
        </div>
      </div>
      {currencyCode !== baseCurrencyCode ? (
        <div className="field">
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <label>
              FX override ({currencyCode} → {baseCurrencyCode}, optional)
            </label>
            {fxRateRaw.trim() !== "" ? (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                style={{ padding: "0 4px", fontSize: 11.5 }}
                onClick={() => setFxRateRaw("")}
              >
                Use auto
              </button>
            ) : null}
          </div>
          <input
            inputMode="decimal"
            value={fxRateRaw}
            onChange={(e) => setFxRateRaw(e.target.value)}
            placeholder={
              autoFxHints?.[currencyCode]
                ? `Auto (${autoFxHints[currencyCode].rate} · ${autoFxHints[currencyCode].sourceLabel})`
                : "Auto (Itaú / historical)"
            }
          />
          <span className="subtle" style={{ fontSize: 11.5 }}>
            Leave blank for automatic historical FX (Itaú Link).
          </span>
        </div>
      ) : null}
      <div className="field">
        <label>Notes (optional)</label>
        <input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Flights, hotel, food" />
      </div>
      <button type="submit" className="btn btn-primary" disabled={isPending}>
        {existing ? "Save plan" : "Create plan"}
      </button>
    </form>
  );
}
