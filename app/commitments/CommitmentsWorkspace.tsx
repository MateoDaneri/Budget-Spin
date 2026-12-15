"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { CheckIcon, PlusIcon, SearchIcon } from "@/app/components/ui/Icons";
import { SplitWorkspace } from "@/app/components/ui/SplitWorkspace";
import { useToast } from "@/app/components/ui/ToastProvider";
import {
  archiveCommitmentAction,
  archiveCommitmentRuleAction,
  linkCommitmentPaymentAction,
  restoreCommitmentAction,
  saveCommitmentAction,
  saveCommitmentRuleAction,
  setCommitmentPaidAction,
  unlinkCommitmentPaymentAction,
  updateCommitmentAmountAction
} from "@/src/actions/commitments";
import { formErrorMessage } from "@/src/actions/error-codes";
import type { Currency, CustomRecurrenceAnchor, CustomRecurrenceUnit, Frequency } from "@/src/db/repository";
import {
  isStrictSettlementRule,
  type BudgetRole,
  type CardPaymentDeduction,
  type CommitmentHistoryEntry,
  type CommitmentMonthRow,
  type CommitmentRule,
  type CommitmentRuleSet,
  type CommitmentRuleStatus,
  type PaymentMode
} from "@/src/finance/commitments";
import type { ResolvedFxDisplayHint } from "@/src/finance/fx-resolver";
import { formatMoney, minorToInputValue } from "@/src/finance/money";

export type CommitmentsTab = "all" | "due" | "auto" | "budgets";

export type SerializedVisaStatement = {
  key: string;
  issuedOn: string;
  dueDate: string;
  uyuFormatted: string | null;
  usdFormatted: string | null;
};

export type CommitmentWorkspaceItem = {
  row: CommitmentMonthRow;
  rules: CommitmentRuleSet[];
  history: CommitmentHistoryEntry[];
  cardDeduction: CardPaymentDeduction | null;
};

type Props = {
  month: string;
  monthLabel: string;
  prevMonth: string;
  nextMonth: string;
  todayMonth: string;
  initialTab: CommitmentsTab;
  initialSelectedId: number | null;
  initialQuery?: string;
  items: CommitmentWorkspaceItem[];
  currencies: Currency[];
  baseCurrencyCode: string;
  autoFxHints?: Record<string, ResolvedFxDisplayHint>;
  categories: Array<{ id: number; name: string }>;
  visaStatements: SerializedVisaStatement[];
  cardPaidOn: string[];
  errorBanner: string | null;
  receiptRunAlert: string | null;
  statementRunAlert: string | null;
};

function fmtAmount(amountMinor: number | null, currencyCode: string | null, currencies: Currency[]): string {
  if (amountMinor === null || !currencyCode) return "Variable";
  const c = currencies.find((item) => item.code === currencyCode);
  return c ? formatMoney(amountMinor, c) : `${currencyCode} ${amountMinor}`;
}

function statusBadge(status: CommitmentMonthRow["status"]): { label: string; cls: string } {
  switch (status) {
    case "paid":
      return { label: "Paid", cls: "badge-ok" };
    case "overdue":
      return { label: "Overdue", cls: "badge-danger" };
    case "pending":
      return { label: "Pending", cls: "badge-warn" };
    case "charged":
      return { label: "Charged", cls: "badge-ok" };
    case "price_changed":
      return { label: "Price changed", cls: "badge-warn" };
    case "missed":
      return { label: "Missed", cls: "badge-danger" };
    case "expected":
      return { label: "Expected", cls: "badge-neutral" };
    case "over_budget":
      return { label: "Over budget", cls: "badge-danger" };
    case "on_track":
      return { label: "On track", cls: "badge-ok" };
  }
}

function modeLabel(mode: PaymentMode): string {
  if (mode === "manual") return "Obligation";
  if (mode === "automatic") return "Auto sub";
  return "Budget";
}

export function CommitmentsWorkspace(props: Props) {
  const router = useRouter();
  const { notify } = useToast();
  const [isPending, startTransition] = useTransition();

  const [tab, setTab] = useState<CommitmentsTab>(props.initialTab);
  const [query, setQuery] = useState(props.initialQuery ?? "");
  const [selectedId, setSelectedId] = useState<number | null>(
    props.initialSelectedId ?? props.items[0]?.row.commitment.id ?? null
  );
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState(false);
  const [mobileInspectorOpen, setMobileInspectorOpen] = useState(Boolean(props.initialSelectedId));

  const normalizedQuery = query.trim().toLowerCase();
  const filtered = props.items.filter((item) => {
    const c = item.row.commitment;
    if (tab === "due" && c.paymentMode !== "manual") return false;
    if (tab === "auto" && c.paymentMode !== "automatic") return false;
    if (tab === "budgets" && c.paymentMode !== "budget_only") return false;
    if (
      normalizedQuery &&
      !c.name.toLowerCase().includes(normalizedQuery) &&
      !c.categoryName.toLowerCase().includes(normalizedQuery)
    ) {
      return false;
    }
    return true;
  });

  const pendingManual = filtered.filter((i) => i.row.commitment.paymentMode === "manual" && !i.row.paidAt);
  const paidManual = filtered.filter((i) => i.row.commitment.paymentMode === "manual" && Boolean(i.row.paidAt));
  const autoItems = filtered.filter((i) => i.row.commitment.paymentMode === "automatic");
  const budgetItems = filtered.filter((i) => i.row.commitment.paymentMode === "budget_only");

  const activeItem =
    props.items.find((i) => i.row.commitment.id === selectedId) ?? filtered[0] ?? props.items[0] ?? null;

  function openItem(id: number) {
    setSelectedId(id);
    setCreating(false);
    setEditing(false);
    setMobileInspectorOpen(true);
  }

  function handleTogglePaid(commitmentId: number, currentlyPaid: boolean, name: string) {
    startTransition(async () => {
      const res = await setCommitmentPaidAction({
        commitmentId,
        month: props.month,
        paid: !currentlyPaid
      });
      if (!res.ok) {
        notify(formErrorMessage(res.errorCode) ?? "Could not update status.", { tone: "error" });
        return;
      }
      router.refresh();
      notify(!currentlyPaid ? `Marked paid: ${name}` : `Marked pending: ${name}`, {
        onUndo: async () => {
          const undo = await setCommitmentPaidAction({
            commitmentId,
            month: props.month,
            paid: currentlyPaid
          });
          if (undo.ok) router.refresh();
        }
      });
    });
  }

  function renderRow(item: CommitmentWorkspaceItem) {
    const { row } = item;
    const c = row.commitment;
    const badge = statusBadge(row.status);
    const isSelected = !creating && activeItem?.row.commitment.id === c.id;

    return (
      <div
        key={c.id}
        className={`list-row ${isSelected ? "selected" : ""}`}
        onClick={() => openItem(c.id)}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            openItem(c.id);
          }
        }}
      >
        {c.paymentMode === "manual" ? (
          <button
            type="button"
            className={`check-btn ${row.paidAt ? "checked" : ""}`}
            aria-label={row.paidAt ? `Mark ${c.name} pending` : `Mark ${c.name} paid`}
            disabled={isPending}
            onClick={(e) => {
              e.stopPropagation();
              handleTogglePaid(c.id, Boolean(row.paidAt), c.name);
            }}
          >
            <CheckIcon size={12} />
          </button>
        ) : null}

        <div className="list-row-main">
          <div className="list-row-title">{c.name}</div>
          <div className="list-row-meta">
            <span>{c.categoryName}</span>
            {c.isCardPayment ? <span className="badge badge-neutral">Card payment</span> : null}
            {c.dueDay ? <span>· Due {c.dueDay}</span> : null}
            {c.paymentMode === "manual" && !row.link && row.detectedCandidates.length > 0 ? (
              <span className="badge badge-accent">
                {row.detectedCandidates.length} detected
              </span>
            ) : null}
            {row.linkedDiscarded ? <span className="badge badge-danger">Linked txn discarded</span> : null}
            {c.paymentMode === "budget_only" && row.budgetUsedPercent !== null ? (
              <span className="mono">{row.budgetUsedPercent}% used</span>
            ) : null}
          </div>
        </div>

        <div className="list-row-right">
          <span className={`badge ${badge.cls}`}>{badge.label}</span>
          <div className="list-row-amount">
            {c.paymentMode === "automatic" && row.observedTransactions.length > 0
              ? fmtAmount(row.observedAmountMinor, c.currencyCode, props.currencies)
              : c.paymentMode === "budget_only"
                ? `${fmtAmount(row.observedAmountMinor, c.currencyCode, props.currencies)}`
                : fmtAmount(row.expectedAmountMinor, c.currencyCode, props.currencies)}
          </div>
        </div>
      </div>
    );
  }

  const center = (
    <>
      <header className="ws-header">
        <div>
          <h1 className="ws-title">Commitments</h1>
          <p className="ws-subtitle">
            {props.monthLabel} · Obligations, automatic subscriptions &amp; category budgets
            {props.cardPaidOn.length > 0 ? ` · Card paid ${props.cardPaidOn.join(", ")}` : ""}
          </p>
        </div>
        <div className="ws-actions">
          <nav className="month-picker" aria-label="Choose month">
            <Link href={`/commitments?month=${props.prevMonth}&tab=${tab}`} aria-label="Previous month">
              ←
            </Link>
            <Link href={`/commitments?month=${props.todayMonth}&tab=${tab}`}>Today</Link>
            <Link href={`/commitments?month=${props.nextMonth}&tab=${tab}`} aria-label="Next month">
              →
            </Link>
          </nav>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => {
              setCreating(true);
              setEditing(false);
              setMobileInspectorOpen(true);
            }}
          >
            <PlusIcon size={14} />
            <span>New</span>
          </button>
        </div>
      </header>

      {props.errorBanner ? (
        <div className="alert alert-danger" role="alert">
          {props.errorBanner}
        </div>
      ) : null}
      {props.receiptRunAlert ? (
        <div className="alert" role="status">
          {props.receiptRunAlert}
        </div>
      ) : null}
      {props.statementRunAlert ? (
        <div className="alert" role="status">
          {props.statementRunAlert}
        </div>
      ) : null}

      <div className="toolbar">
        <div className="tab-bar" role="tablist" aria-label="Commitment views">
          {(
            [
              ["all", "All", props.items.length],
              ["due", "Due", props.items.filter((i) => i.row.commitment.paymentMode === "manual").length],
              ["auto", "Auto", props.items.filter((i) => i.row.commitment.paymentMode === "automatic").length],
              ["budgets", "Budgets", props.items.filter((i) => i.row.commitment.paymentMode === "budget_only").length]
            ] as const
          ).map(([key, label, count]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={tab === key}
              className={`tab-btn ${tab === key ? "active" : ""}`}
              onClick={() => setTab(key)}
            >
              <span>{label}</span>
              <span className="tab-count">{count}</span>
            </button>
          ))}
        </div>

        <div className="search-box">
          <SearchIcon size={14} />
          <input
            type="search"
            className="search-input"
            placeholder="Filter commitments…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="Filter commitments"
          />
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="card">
          <p className="muted" style={{ margin: 0 }}>
            No commitments match this filter. Use <strong>+ New</strong> to create one.
          </p>
        </div>
      ) : (
        <>
          {pendingManual.length > 0 ? (
            <section>
              <div className="section-label">
                <span>Obligations · Pending ({pendingManual.length})</span>
              </div>
              <div className="list-group">{pendingManual.map(renderRow)}</div>
            </section>
          ) : null}

          {paidManual.length > 0 ? (
            <section>
              <div className="section-label">
                <span>Obligations · Paid ({paidManual.length})</span>
              </div>
              <div className="list-group">{paidManual.map(renderRow)}</div>
            </section>
          ) : null}

          {autoItems.length > 0 ? (
            <section>
              <div className="section-label">
                <span>Auto Subscriptions ({autoItems.length})</span>
              </div>
              <div className="list-group">{autoItems.map(renderRow)}</div>
            </section>
          ) : null}

          {budgetItems.length > 0 ? (
            <section>
              <div className="section-label">
                <span>Category Budgets ({budgetItems.length})</span>
              </div>
              <div className="list-group">{budgetItems.map(renderRow)}</div>
            </section>
          ) : null}
        </>
      )}

      {(tab === "all" || tab === "due") && props.visaStatements.length > 0 ? (
        <section className="card" aria-labelledby="visa-statements-title">
          <div className="card-header">
            <h2 className="card-title" id="visa-statements-title">
              Visa statements due in {props.monthLabel}
            </h2>
            <span className="subtle">Informational only</span>
          </div>
          <div className="list-group">
            {props.visaStatements.map((s) => (
              <div className="list-row" key={s.key} style={{ cursor: "default" }}>
                <div className="list-row-main">
                  <div className="list-row-title">Closed {s.issuedOn}</div>
                  <div className="list-row-meta">Due {s.dueDate}</div>
                </div>
                <div className="list-row-amount">
                  {s.uyuFormatted ? <div>{s.uyuFormatted}</div> : null}
                  {s.usdFormatted ? <div>{s.usdFormatted}</div> : null}
                </div>
              </div>
            ))}
          </div>
        </section>
      ) : null}
    </>
  );

  const inspector = creating ? (
    <CommitmentEditorForm
      key="create-new"
      currencies={props.currencies}
      baseCurrencyCode={props.baseCurrencyCode}
      autoFxHints={props.autoFxHints}
      categories={props.categories}
      onCancel={() => {
        setCreating(false);
        setMobileInspectorOpen(false);
      }}
      onSaved={(id) => {
        setCreating(false);
        setSelectedId(id);
        router.refresh();
      }}
    />
  ) : activeItem ? (
    editing ? (
      <CommitmentEditorForm
        key={`edit-${activeItem.row.commitment.id}`}
        existing={activeItem.row.commitment}
        currencies={props.currencies}
        baseCurrencyCode={props.baseCurrencyCode}
        autoFxHints={props.autoFxHints}
        categories={props.categories}
        onCancel={() => setEditing(false)}
        onSaved={() => {
          setEditing(false);
          router.refresh();
        }}
      />
    ) : (
      <CommitmentDetailInspector
        key={`detail-${activeItem.row.commitment.id}-${props.month}`}
        item={activeItem}
        month={props.month}
        monthLabel={props.monthLabel}
        currencies={props.currencies}
        onEdit={() => setEditing(true)}
        onTogglePaid={handleTogglePaid}
      />
    )
  ) : (
    <div className="card">
      <p className="muted" style={{ margin: 0 }}>
        Select a commitment to inspect its monthly evidence, rules, and 6-month history.
      </p>
    </div>
  );

  return (
    <SplitWorkspace
      center={center}
      inspector={inspector}
      inspectorOpen={mobileInspectorOpen}
      inspectorTitle={creating ? "New Commitment" : activeItem?.row.commitment.name ?? "Details"}
      onCloseInspector={() => setMobileInspectorOpen(false)}
    />
  );
}

function CommitmentDetailInspector({
  item,
  month,
  monthLabel,
  currencies,
  onEdit,
  onTogglePaid
}: {
  item: CommitmentWorkspaceItem;
  month: string;
  monthLabel: string;
  currencies: Currency[];
  onEdit: () => void;
  onTogglePaid: (id: number, currentlyPaid: boolean, name: string) => void;
}) {
  const router = useRouter();
  const { notify } = useToast();
  const [isPending, startTransition] = useTransition();
  const [addingRule, setAddingRule] = useState(false);
  const [ruleKind, setRuleKind] = useState<"merchant" | "transfer" | "merchant_prefix">(
    item.row.commitment.paymentMode === "manual" ? "merchant" : "merchant_prefix"
  );
  const [ruleValue, setRuleValue] = useState("");
  const [ruleBank, setRuleBank] = useState("");
  const [ruleCurrency, setRuleCurrency] = useState(
    item.row.commitment.currencyCode ?? currencies[0]?.code ?? "UYU"
  );
  const [ruleStatus, setRuleStatus] = useState<CommitmentRuleStatus>("confirmed");

  const { row, rules, history } = item;
  const c = row.commitment;
  const badge = statusBadge(row.status);
  const maxHist = Math.max(...history.map((h) => h.amountMinor ?? 0), 1);

  function handleLink(ruleId: number, transactionId: number) {
    startTransition(async () => {
      const res = await linkCommitmentPaymentAction({
        commitmentId: c.id,
        ruleId,
        transactionId,
        month
      });
      if (!res.ok) {
        notify(formErrorMessage(res.errorCode) ?? "Could not link payment.", { tone: "error" });
        return;
      }
      router.refresh();
      notify(`Confirmed & linked #${transactionId}`);
    });
  }

  function handleUnlink() {
    startTransition(async () => {
      const res = await unlinkCommitmentPaymentAction({ commitmentId: c.id, month });
      if (!res.ok) {
        notify(formErrorMessage(res.errorCode) ?? "Could not unlink payment.", { tone: "error" });
        return;
      }
      router.refresh();
      notify("Unlinked payment (obligation remains paid)");
    });
  }

  function handleUpdateExpected(newAmountMinor: number) {
    startTransition(async () => {
      const res = await updateCommitmentAmountAction({ commitmentId: c.id, amountMinor: newAmountMinor });
      if (!res.ok) {
        notify(formErrorMessage(res.errorCode) ?? "Could not update expected amount.", { tone: "error" });
        return;
      }
      router.refresh();
      notify("Expected amount updated");
    });
  }

  function handleArchiveToggle() {
    startTransition(async () => {
      const res = c.isActive ? await archiveCommitmentAction(c.id) : await restoreCommitmentAction(c.id);
      if (!res.ok) {
        notify(formErrorMessage(res.errorCode) ?? "Could not update commitment.", { tone: "error" });
        return;
      }
      router.refresh();
      notify(c.isActive ? `Archived ${c.name}` : `Restored ${c.name}`, {
        onUndo: async () => {
          const undo = c.isActive ? await restoreCommitmentAction(c.id) : await archiveCommitmentAction(c.id);
          if (undo.ok) router.refresh();
        }
      });
    });
  }

  function handleSaveRule(e: React.FormEvent) {
    e.preventDefault();
    const rule: CommitmentRule =
      ruleKind === "transfer"
        ? { kind: "transfer", value: ruleValue.trim(), bank: ruleBank.trim(), currencyCode: ruleCurrency }
        : ruleKind === "merchant"
          ? { kind: "merchant", value: ruleValue.trim(), bank: "", currencyCode: ruleCurrency }
          : { kind: "merchant_prefix", value: ruleValue.trim(), bank: "", currencyCode: ruleCurrency };

    startTransition(async () => {
      const res = await saveCommitmentRuleAction({
        commitmentId: c.id,
        name: `${c.name} (${ruleKind})`.slice(0, 120),
        status: ruleStatus,
        rules: [rule]
      });
      if (!res.ok) {
        notify(formErrorMessage(res.errorCode) ?? "Could not save rule.", { tone: "error" });
        return;
      }
      setAddingRule(false);
      setRuleValue("");
      setRuleBank("");
      router.refresh();
      notify("Rule saved");
    });
  }

  function handleArchiveRule(ruleId: number) {
    startTransition(async () => {
      const res = await archiveCommitmentRuleAction(ruleId);
      if (!res.ok) {
        notify(formErrorMessage(res.errorCode) ?? "Could not deactivate rule.", { tone: "error" });
        return;
      }
      router.refresh();
      notify("Rule deactivated");
    });
  }

  function handleConfirmRule(ruleSet: CommitmentRuleSet) {
    startTransition(async () => {
      const res = await saveCommitmentRuleAction({
        id: ruleSet.id,
        commitmentId: ruleSet.commitmentId,
        name: ruleSet.name,
        status: "confirmed",
        rules: ruleSet.rules
      });
      if (!res.ok) {
        notify(formErrorMessage(res.errorCode) ?? "Could not confirm rule.", { tone: "error" });
        return;
      }
      router.refresh();
      notify("Rule confirmed");
    });
  }

  return (
    <>
      <div className="insp-section">
        <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 8 }}>
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              <span className="badge badge-neutral">{modeLabel(c.paymentMode)}</span>
              <span className={`badge ${badge.cls}`}>{badge.label}</span>
              {c.isCardPayment ? <span className="badge badge-accent">Card payment</span> : null}
              {row.isCardBilled ? <span className="badge badge-neutral">Credit card</span> : null}
            </div>
            <h2 style={{ margin: "6px 0 2px", fontSize: 17 }}>{c.name}</h2>
            <div className="subtle">
              {c.categoryName} · {c.frequency}
            </div>
          </div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onEdit}>
            Edit
          </button>
        </div>

        <div className="kpi-value" style={{ marginTop: 4 }}>
          {fmtAmount(row.expectedAmountMinor, c.currencyCode, currencies)}
        </div>
        {item.cardDeduction ? (
          <div className="evidence-box" style={{ marginTop: 8 }}>
            <div className="insp-kv">
              <span className="insp-kv-label">Planned estimate</span>
              <span className="insp-kv-val mono">
                {fmtAmount(item.cardDeduction.grossMinor, c.currencyCode, currencies)}
              </span>
            </div>
            <div className="insp-kv">
              <span className="insp-kv-label">Credit-card auto subs covered</span>
              <span className="insp-kv-val mono">
                -{fmtAmount(item.cardDeduction.deductedMinor, c.currencyCode, currencies)}
              </span>
            </div>
            <div className="insp-kv">
              <span className="insp-kv-label">Net added to plan</span>
              <span className="insp-kv-val mono">
                {fmtAmount(item.cardDeduction.netMinor, c.currencyCode, currencies)}
              </span>
            </div>
            <div className="subtle">
              Includes:{" "}
              {item.cardDeduction.coveredItems
                .map((sub) => `${sub.name} (${fmtAmount(sub.amountMinor, c.currencyCode, currencies)})`)
                .join(", ")}
            </div>
          </div>
        ) : null}
      </div>

      {/* Month Evidence */}
      <div className="insp-section">
        <div className="section-label">{monthLabel} Evidence</div>
        <div className="evidence-box">
          {c.paymentMode === "manual" ? (
            <>
              {row.link && row.linkedTransaction ? (
                <>
                  <div className="insp-kv">
                    <span className="insp-kv-label">Linked ({row.link.linkSource})</span>
                    <span className="insp-kv-val mono">
                      #{row.linkedTransaction.id} · {row.linkedTransaction.txnDate.slice(0, 10)}
                    </span>
                  </div>
                  <div className="subtle">{row.linkedTransaction.description}</div>
                  {row.linkedDiscarded ? (
                    <div className="alert alert-danger">
                      The linked transaction was later discarded. Unlink or restore it in Activity.
                    </div>
                  ) : null}
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={isPending}
                      onClick={handleUnlink}
                    >
                      Unlink
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={isPending}
                      onClick={() => onTogglePaid(c.id, true, c.name)}
                    >
                      Mark pending
                    </button>
                  </div>
                </>
              ) : (
                <>
                  {row.detectedCandidates.length > 0 ? (
                    row.detectedCandidates.map((cand) => (
                      <div
                        key={cand.transaction.id}
                        style={{
                          padding: "8px 10px",
                          borderRadius: 6,
                          background: "var(--surface-2)",
                          display: "flex",
                          flexDirection: "column",
                          gap: 4
                        }}
                      >
                        <div className="insp-kv">
                          <span style={{ fontWeight: 600 }}>{cand.transaction.description}</span>
                          <span className="mono">
                            {fmtAmount(cand.transaction.amountMinor, cand.transaction.currencyCode, currencies)}
                          </span>
                        </div>
                        <div className="subtle">
                          #{cand.transaction.id} · {cand.transaction.txnDate.slice(0, 10)}
                          {cand.ambiguous ? " · Ambiguous across obligations" : ""}
                          {cand.ruleStatus === "provisional" ? " · Provisional rule" : ""}
                        </div>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={isPending || !cand.canSettle}
                          onClick={() => handleLink(cand.ruleId, cand.transaction.id)}
                        >
                          {cand.canSettle ? `Confirm & link #${cand.transaction.id}` : "Confirm rule to link"}
                        </button>
                      </div>
                    ))
                  ) : (
                    <div className="subtle">
                      {row.cardPaymentNoticeDate
                        ? `Card payment notice received on ${row.cardPaymentNoticeDate.slice(0, 10)}`
                        : row.paidAt
                          ? `Paid on ${row.paidAt.slice(0, 10)}`
                          : "No matching payment detected yet."}
                    </div>
                  )}
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    <button
                      type="button"
                      className={`btn ${row.paidAt ? "btn-secondary" : "btn-primary"} btn-sm`}
                      disabled={isPending}
                      onClick={() => onTogglePaid(c.id, Boolean(row.paidAt), c.name)}
                    >
                      {row.paidAt ? "Mark pending" : "Mark paid manually"}
                    </button>
                    {!c.isCardPayment && rules.filter((r) => r.isActive).length === 0 ? (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => {
                          setRuleKind("transfer");
                          setAddingRule(true);
                        }}
                      >
                        + Add detection rule
                      </button>
                    ) : null}
                  </div>
                </>
              )}
            </>
          ) : c.paymentMode === "automatic" ? (
            <>
              <div className="insp-kv">
                <span className="insp-kv-label">Observed this month</span>
                <span className="insp-kv-val mono">
                  {row.observedTransactions.length > 0
                    ? fmtAmount(row.observedAmountMinor, c.currencyCode, currencies)
                    : "None"}
                </span>
              </div>
              {row.observedTransactions.map((t) => (
                <div className="subtle" key={t.id}>
                  #{t.id} · {t.txnDate.slice(0, 10)} · {t.description}
                </div>
              ))}
              {row.status === "price_changed" && row.priceDeltaMinor !== null ? (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={isPending}
                  onClick={() => handleUpdateExpected(row.observedAmountMinor)}
                >
                  Update expected amount to {fmtAmount(row.observedAmountMinor, c.currencyCode, currencies)}
                </button>
              ) : null}
            </>
          ) : (
            <>
              <div className="insp-kv">
                <span className="insp-kv-label">Category spend</span>
                <span className="insp-kv-val mono">
                  {fmtAmount(row.observedAmountMinor, c.currencyCode, currencies)}
                </span>
              </div>
              <div className="progress-track">
                <div
                  className={`progress-fill ${row.status === "over_budget" ? "danger" : "ok"}`}
                  style={{ width: `${Math.min(100, row.budgetUsedPercent ?? 0)}%` }}
                />
              </div>
              <div className="subtle">{row.budgetUsedPercent ?? 0}% of monthly budget used</div>
            </>
          )}
        </div>
      </div>

      {/* 6-Month History */}
      <div className="insp-section">
        <div className="section-label">
          <span>6-Month History</span>
          <span className="subtle">Click a month</span>
        </div>
        <div className="sparkbars">
          {history.map((h) => {
            const pct = h.amountMinor ? Math.max(12, Math.round((h.amountMinor / maxHist) * 100)) : 8;
            const barCls =
              h.amountMinor === null
                ? "muted-bar"
                : h.priceDeltaMinor && h.priceDeltaMinor !== 0
                  ? "warn-bar"
                  : h.paid
                    ? "ok-bar"
                    : "";
            const bucketParam = c.isCardPayment || row.isCardBilled ? "card" : `commitment-${c.id}`;
            const historyHref = c.currencyCode
              ? `/plan-vs-actual?month=${h.month}&currency=${c.currencyCode}&bucket=${bucketParam}`
              : `/plan-vs-actual?month=${h.month}`;
            return (
              <Link
                href={historyHref}
                className="sparkbar-col"
                key={h.month}
                title={`${h.month}: ${fmtAmount(h.amountMinor, c.currencyCode, currencies)} (open breakdown)`}
              >
                <div className={`sparkbar-fill ${barCls}`} style={{ height: `${pct}%` }} />
                <span className="sparkbar-lbl">{h.month.slice(5)}</span>
              </Link>
            );
          })}
        </div>
      </div>

      {/* Identity Rules */}
      {c.paymentMode !== "budget_only" ? (
        <div className="insp-section">
          <div className="section-label">
            <span>Identity Rules ({rules.filter((r) => r.isActive).length})</span>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => setAddingRule((prev) => !prev)}
            >
              {addingRule ? "Cancel" : "+ Add rule"}
            </button>
          </div>

          {addingRule ? (
            <form onSubmit={handleSaveRule} className="form-stack">
              <div className="field">
                <label>Rule type</label>
                <select
                  value={ruleKind}
                  onChange={(e) => setRuleKind(e.target.value as "merchant" | "transfer" | "merchant_prefix")}
                >
                  <option value="merchant">Exact merchant (strict)</option>
                  <option value="transfer">Transfer last 4 + bank (strict)</option>
                  {c.paymentMode === "automatic" ? (
                    <option value="merchant_prefix">Merchant prefix (auto)</option>
                  ) : null}
                </select>
              </div>
              <div className="field">
                <label>{ruleKind === "transfer" ? "Destination last 3–4 digits" : "Merchant descriptor"}</label>
                <input
                  value={ruleValue}
                  onChange={(e) => setRuleValue(e.target.value)}
                  placeholder={ruleKind === "transfer" ? "4321" : "SPOTIFY"}
                  required
                />
              </div>
              {ruleKind === "transfer" ? (
                <div className="field">
                  <label>Bank name</label>
                  <input
                    value={ruleBank}
                    onChange={(e) => setRuleBank(e.target.value)}
                    placeholder="Itau"
                    required={c.paymentMode === "manual" && ruleStatus === "confirmed"}
                  />
                </div>
              ) : null}
              <div className="form-row">
                <div className="field">
                  <label>Currency</label>
                  <select value={ruleCurrency} onChange={(e) => setRuleCurrency(e.target.value)}>
                    {currencies.map((cur) => (
                      <option key={cur.code} value={cur.code}>
                        {cur.code}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="field">
                  <label>Status</label>
                  <select
                    value={ruleStatus}
                    onChange={(e) => setRuleStatus(e.target.value as CommitmentRuleStatus)}
                  >
                    <option value="confirmed">Confirmed</option>
                    <option value="provisional">Provisional</option>
                  </select>
                </div>
              </div>
              <button type="submit" className="btn btn-primary btn-sm" disabled={isPending}>
                Save rule
              </button>
            </form>
          ) : null}

          {rules.filter((r) => r.isActive).length === 0 ? (
            <div className="subtle">No active matching rules yet.</div>
          ) : (
            rules
              .filter((r) => r.isActive)
              .map((r) => (
                <div key={r.id} className="evidence-box" style={{ padding: 9 }}>
                  <div className="insp-kv">
                    <span style={{ fontWeight: 600 }}>{r.name}</span>
                    <span className={`badge ${r.status === "confirmed" ? "badge-ok" : "badge-warn"}`}>
                      {r.status}
                    </span>
                  </div>
                  <div className="subtle mono">
                    {r.rules
                      .map((item) =>
                        item.kind === "transfer"
                          ? `transfer *${item.value} ${item.bank || "(any bank)"} ${item.currencyCode}`
                          : `${item.kind}: ${item.value || "amount"} ${item.currencyCode}`
                      )
                      .join(", ")}
                  </div>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    {r.status === "provisional" && r.rules.every(isStrictSettlementRule) ? (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={isPending}
                        onClick={() => handleConfirmRule(r)}
                      >
                        Confirm
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="btn btn-quiet-danger btn-sm"
                      disabled={isPending}
                      onClick={() => handleArchiveRule(r.id)}
                    >
                      Deactivate
                    </button>
                  </div>
                </div>
              ))
          )}
        </div>
      ) : null}

      {/* Details & Archive */}
      <div className="insp-section">
        <div className="section-label">Details</div>
        <div className="insp-kv">
          <span className="insp-kv-label">Budget role</span>
          <span className="insp-kv-val">{c.budgetRole.replace("_", " ")}</span>
        </div>
        <div className="insp-kv">
          <span className="insp-kv-label">Active window</span>
          <span className="insp-kv-val mono">
            {c.startDate} → {c.endDate ?? "ongoing"}
          </span>
        </div>
        <button
          type="button"
          className="btn btn-quiet-danger btn-sm"
          style={{ marginTop: 6 }}
          disabled={isPending}
          onClick={handleArchiveToggle}
        >
          {c.isActive ? "Archive commitment" : "Restore commitment"}
        </button>
      </div>
    </>
  );
}

function CommitmentEditorForm({
  existing,
  currencies,
  baseCurrencyCode,
  autoFxHints,
  categories,
  onCancel,
  onSaved
}: {
  existing?: CommitmentMonthRow["commitment"];
  currencies: Currency[];
  baseCurrencyCode: string;
  autoFxHints?: Record<string, ResolvedFxDisplayHint>;
  categories: Array<{ id: number; name: string }>;
  onCancel: () => void;
  onSaved: (id: number) => void;
}) {
  const { notify } = useToast();
  const [isPending, startTransition] = useTransition();

  const [name, setName] = useState(existing?.name ?? "");
  const [paymentMode, setPaymentMode] = useState<PaymentMode>(existing?.paymentMode ?? "manual");
  const [budgetRole, setBudgetRole] = useState<BudgetRole>(existing?.budgetRole ?? "committed");
  const [categoryId, setCategoryId] = useState<number>(existing?.categoryId ?? categories[0]?.id ?? 0);
  const [currencyCode, setCurrencyCode] = useState<string>(existing?.currencyCode ?? baseCurrencyCode);
  const initialCurrency = currencies.find((c) => c.code === (existing?.currencyCode ?? baseCurrencyCode));
  const [amountRaw, setAmountRaw] = useState<string>(
    existing?.amountMinor !== null && existing?.amountMinor !== undefined && initialCurrency
      ? minorToInputValue(existing.amountMinor, initialCurrency.minorUnit)
      : ""
  );
  const [fxRateRaw, setFxRateRaw] = useState<string>(
    existing?.fxRateToBase !== null && existing?.fxRateToBase !== undefined ? String(existing.fxRateToBase) : ""
  );
  const [frequency, setFrequency] = useState<Frequency>(existing?.frequency ?? "monthly");
  const [customInterval, setCustomInterval] = useState<string>(
    existing?.customInterval ? String(existing.customInterval) : "1"
  );
  const [customUnit, setCustomUnit] = useState<CustomRecurrenceUnit>(existing?.customUnit ?? "months");
  const [customAnchor, setCustomAnchor] = useState<CustomRecurrenceAnchor>(
    existing?.customAnchor ?? "day_of_month"
  );
  const [customDayOfMonth, setCustomDayOfMonth] = useState<string>(
    existing?.customDayOfMonth ? String(existing.customDayOfMonth) : "1"
  );
  const [customDayOfWeek, setCustomDayOfWeek] = useState<string>(
    existing?.customDayOfWeek !== null && existing?.customDayOfWeek !== undefined
      ? String(existing.customDayOfWeek)
      : "1"
  );
  const [dueDay, setDueDay] = useState<string>(existing?.dueDay ? String(existing.dueDay) : "");
  const [isCardPayment, setIsCardPayment] = useState<boolean>(existing?.isCardPayment ?? false);
  const [startDate, setStartDate] = useState<string>(existing?.startDate ?? new Date().toISOString().slice(0, 10));
  const [endDate, setEndDate] = useState<string>(existing?.endDate ?? "");
  const [formError, setFormError] = useState<string | null>(null);

  const needsFx = currencyCode !== baseCurrencyCode && (budgetRole !== "not_budgeted" || amountRaw.trim() !== "");

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setFormError(null);
    const fxParsed = fxRateRaw.trim() ? Number(fxRateRaw.trim().replace(",", ".")) : null;
    const dueParsed = dueDay.trim() ? Number(dueDay.trim()) : null;

    startTransition(async () => {
      const res = await saveCommitmentAction({
        id: existing?.id,
        name,
        paymentMode,
        budgetRole,
        categoryId,
        currencyCode: amountRaw.trim() || budgetRole !== "not_budgeted" ? currencyCode : null,
        amountRaw: amountRaw.trim() === "" ? null : amountRaw.trim(),
        fxRateToBase: needsFx ? fxParsed : null,
        frequency,
        customInterval: frequency === "custom" ? Number(customInterval) : null,
        customUnit: frequency === "custom" ? customUnit : null,
        customAnchor: frequency === "custom" ? (customUnit === "weeks" ? "day_of_week" : customAnchor) : null,
        customDayOfMonth:
          frequency === "custom" && customUnit !== "weeks" && customAnchor === "day_of_month"
            ? Number(customDayOfMonth)
            : null,
        customDayOfWeek:
          frequency === "custom" && (customUnit === "weeks" || customAnchor === "day_of_week")
            ? Number(customDayOfWeek)
            : null,
        dueDay: paymentMode === "manual" ? dueParsed : null,
        isCardPayment: paymentMode === "manual" ? isCardPayment : false,
        startDate,
        endDate: endDate.trim() || null
      });
      if (!res.ok) {
        setFormError(formErrorMessage(res.errorCode) ?? "Could not save commitment.");
        return;
      }
      notify(existing ? "Commitment updated" : "Commitment created");
      onSaved(res.data.id);
    });
  }

  return (
    <form onSubmit={handleSubmit} className="form-stack">
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <h2 style={{ margin: 0, fontSize: 16 }}>{existing ? "Edit commitment" : "New commitment"}</h2>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onCancel}>
          Cancel
        </button>
      </div>

      {formError ? (
        <div className="form-error" role="alert">
          {formError}
        </div>
      ) : null}

      <div className="field">
        <label htmlFor="cm-name">Name</label>
        <input
          id="cm-name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Electricity, Spotify, Groceries…"
          required
        />
      </div>

      <div className="form-row">
        <div className="field">
          <label htmlFor="cm-mode">Mode</label>
          <select
            id="cm-mode"
            value={paymentMode}
            onChange={(e) => setPaymentMode(e.target.value as PaymentMode)}
          >
            <option value="manual">Obligation (manual)</option>
            <option value="automatic">Auto subscription</option>
            <option value="budget_only">Category budget</option>
          </select>
        </div>
        <div className="field">
          <label htmlFor="cm-role">Budget role</label>
          <select
            id="cm-role"
            value={budgetRole}
            onChange={(e) => setBudgetRole(e.target.value as BudgetRole)}
          >
            <option value="committed">Committed</option>
            <option value="optional">Optional</option>
            <option value="not_budgeted">Not budgeted</option>
          </select>
        </div>
      </div>

      {paymentMode === "manual" ? (
        <label className="check-row" style={{ display: "flex", alignItems: "flex-start", gap: 8, cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={isCardPayment}
            onChange={(e) => setIsCardPayment(e.target.checked)}
            style={{ marginTop: 3 }}
          />
          <span>
            <strong>Credit card statement payment</strong>
            <span className="subtle" style={{ display: "block" }}>
              Auto-marks paid from Itaú card notices and avoids double-counting credit-card auto subscriptions in Planned.
            </span>
          </span>
        </label>
      ) : null}

      <div className="field">
        <label htmlFor="cm-cat">Category</label>
        <select id="cm-cat" value={categoryId} onChange={(e) => setCategoryId(Number(e.target.value))}>
          {existing && !categories.some((cat) => cat.id === existing.categoryId) ? (
            <option value={existing.categoryId}>{existing.categoryName}</option>
          ) : null}
          {categories.map((cat) => (
            <option key={cat.id} value={cat.id}>
              {cat.name}
            </option>
          ))}
        </select>
      </div>

      <div className="form-row">
        <div className="field">
          <label htmlFor="cm-cur">Currency</label>
          <select id="cm-cur" value={currencyCode} onChange={(e) => setCurrencyCode(e.target.value)}>
            {currencies.map((cur) => (
              <option key={cur.code} value={cur.code}>
                {cur.code}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="cm-amt">
            Amount {budgetRole === "not_budgeted" ? "(optional)" : ""}
          </label>
          <input
            id="cm-amt"
            inputMode="decimal"
            value={amountRaw}
            onChange={(e) => setAmountRaw(e.target.value)}
            placeholder="0.00"
            required={budgetRole !== "not_budgeted"}
          />
        </div>
      </div>

      {needsFx ? (
        <div className="field">
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <label htmlFor="cm-fx">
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
            id="cm-fx"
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
            Leave blank to use automatic historical FX (Itaú Link sell rate for USD).
          </span>
        </div>
      ) : null}

      <div className="form-row">
        <div className="field">
          <label htmlFor="cm-freq">Frequency</label>
          <select
            id="cm-freq"
            value={frequency}
            onChange={(e) => setFrequency(e.target.value as Frequency)}
          >
            <option value="monthly">Monthly</option>
            <option value="weekly">Weekly</option>
            <option value="biweekly">Biweekly</option>
            <option value="quarterly">Quarterly</option>
            <option value="yearly">Yearly</option>
            <option value="custom">Custom</option>
          </select>
        </div>
        {paymentMode === "manual" ? (
          <div className="field">
            <label htmlFor="cm-due">Due day (1–31)</label>
            <input
              id="cm-due"
              type="number"
              min={1}
              max={31}
              value={dueDay}
              onChange={(e) => setDueDay(e.target.value)}
              placeholder="15"
            />
          </div>
        ) : null}
      </div>

      {frequency === "custom" ? (
        <div className="evidence-box">
          <div className="form-row">
            <div className="field">
              <label htmlFor="cm-ci">Every</label>
              <input
                id="cm-ci"
                type="number"
                min={1}
                max={120}
                value={customInterval}
                onChange={(e) => setCustomInterval(e.target.value)}
                required
              />
            </div>
            <div className="field">
              <label htmlFor="cm-cu">Unit</label>
              <select
                id="cm-cu"
                value={customUnit}
                onChange={(e) => {
                  const next = e.target.value as CustomRecurrenceUnit;
                  setCustomUnit(next);
                  if (next === "weeks") setCustomAnchor("day_of_week");
                }}
              >
                <option value="weeks">Weeks</option>
                <option value="months">Months</option>
                <option value="years">Years</option>
              </select>
            </div>
          </div>
          <div className="form-row">
            {customUnit !== "weeks" ? (
              <div className="field">
                <label htmlFor="cm-ca">Anchor</label>
                <select
                  id="cm-ca"
                  value={customAnchor}
                  onChange={(e) => setCustomAnchor(e.target.value as CustomRecurrenceAnchor)}
                >
                  <option value="day_of_month">Day of month</option>
                  <option value="day_of_week">Day of week</option>
                </select>
              </div>
            ) : null}
            {customUnit !== "weeks" && customAnchor === "day_of_month" ? (
              <div className="field">
                <label htmlFor="cm-cdom">Day of month (1–31)</label>
                <input
                  id="cm-cdom"
                  type="number"
                  min={1}
                  max={31}
                  value={customDayOfMonth}
                  onChange={(e) => setCustomDayOfMonth(e.target.value)}
                  required
                />
              </div>
            ) : (
              <div className="field">
                <label htmlFor="cm-cdow">Day of week</label>
                <select
                  id="cm-cdow"
                  value={customDayOfWeek}
                  onChange={(e) => setCustomDayOfWeek(e.target.value)}
                >
                  <option value="0">Sunday</option>
                  <option value="1">Monday</option>
                  <option value="2">Tuesday</option>
                  <option value="3">Wednesday</option>
                  <option value="4">Thursday</option>
                  <option value="5">Friday</option>
                  <option value="6">Saturday</option>
                </select>
              </div>
            )}
          </div>
        </div>
      ) : null}

      <div className="form-row">
        <div className="field">
          <label htmlFor="cm-start">Start date</label>
          <input
            id="cm-start"
            type="date"
            value={startDate}
            onChange={(e) => setStartDate(e.target.value)}
            required
          />
        </div>
        <div className="field">
          <label htmlFor="cm-end">End date (optional)</label>
          <input id="cm-end" type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} />
        </div>
      </div>

      <button type="submit" className="btn btn-primary" disabled={isPending}>
        {existing ? "Save changes" : "Create commitment"}
      </button>
    </form>
  );
}
