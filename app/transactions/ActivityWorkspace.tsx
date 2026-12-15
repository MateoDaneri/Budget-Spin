"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition, type ReactNode } from "react";
import { CategoryPill, type CategoryOption } from "@/app/components/ui/CategoryPill";
import { AlertIcon, SearchIcon } from "@/app/components/ui/Icons";
import { SplitWorkspace } from "@/app/components/ui/SplitWorkspace";
import { useToast } from "@/app/components/ui/ToastProvider";
import { createCommitmentFromTransactionAction } from "@/src/actions/commitments";
import {
  RECONCILIATION_ERROR_MESSAGES,
  formErrorMessage,
  reconciliationErrorMessage
} from "@/src/actions/error-codes";
import { setCategoryInlineAction } from "@/src/actions/import-categories";
import {
  confirmPairInlineAction,
  confirmSettlementLinkInlineAction,
  excludeSettlementLinkInlineAction,
  setPairExclusionInlineAction,
  undoPairConfirmationInlineAction,
  undoSettlementLinkInlineAction
} from "@/src/actions/reconciliation";
import {
  deleteContactInlineAction,
  reviewTransactionInlineAction,
  saveContactInlineAction
} from "@/src/actions/transactions";
import type { Contact, Currency, Transaction } from "@/src/db/repository";
import type { BudgetRole, PaymentMode } from "@/src/finance/commitments";
import { formatMoney } from "@/src/finance/money";
import type { SettlementMatchKind } from "@/src/finance/splitwise-settlements";
import type { SplitwiseBalance } from "@/src/splitwise/client";
import type { SavedSplitwiseExpense } from "@/src/splitwise/store";

export type ActivityTab = "bank" | "splitwise";
export type BankFilter = "all" | "untracked" | "tracked" | "receipts" | "transfers" | "unverified";

export type ActivitySettlementLink = {
  bankId: number;
  splitwiseId: number;
  counterpartyId: number | null;
  kind: SettlementMatchKind;
  recipientName: string | null;
  contactMapped: boolean;
  currency: string;
  splitwiseFormatted: string;
  transferFormatted: string;
  deltaMinor: number;
  deltaFormatted: string | null;
  bankDate: string;
  splitwiseDate: string;
  counterpartyBank: string | null;
  counterpartyLast4: string | null;
  splitwiseDescription: string;
};

export type ActivityExcludedSettlement = {
  bankId: number;
  splitwiseId: number;
  bankDescription: string;
  splitwiseDescription: string;
  bankDate: string;
  splitwiseDate: string;
  amountFormatted: string;
};

export type ActivityStaleSettlement = {
  bankId: number;
  splitwiseId: number;
  bankDescription: string;
  splitwiseDescription: string;
  bankDate: string;
  amountFormatted: string;
};

export type ActivityTransactionRow = {
  txn: Transaction;
  amountFormatted: string;
  contact: Contact | null;
  tracked: { commitmentId: number; name: string; mode: PaymentMode } | null;
  settlement: ActivitySettlementLink | null;
};

export type ActivityPairSuggestion = {
  bankId: number;
  splitwiseId: number;
  bankDescription: string;
  splitwiseDescription: string;
  bankDate: string;
  splitwiseDate: string;
  currency: string;
  paidFormatted: string;
  owedFormatted: string;
};

export type ActivityConfirmedPair = {
  bankId: number;
  splitwiseId: number;
  description: string;
  date: string;
  currency: string;
  owedFormatted: string | null;
  manual: boolean;
  applied: boolean;
};

export type ActivityRejectedPair = {
  bankId: number;
  splitwiseId: number;
  bankDescription: string;
  splitwiseDescription: string;
  bankDate: string;
};

type Props = {
  tab: ActivityTab;
  initialFilter: BankFilter;
  initialQuery?: string;
  month: string;
  monthLabel: string;
  currencies: Currency[];
  baseCurrencyCode: string;
  categories: CategoryOption[];
  transactions: ActivityTransactionRow[];
  splitwiseBalances: SplitwiseBalance[];
  splitwiseError: string | null;
  splitwiseSyncedAt: string | null;
  splitwiseExpenses: SavedSplitwiseExpense[];
  suggestions: ActivityPairSuggestion[];
  confirmedPairs: ActivityConfirmedPair[];
  rejectedPairs: ActivityRejectedPair[];
  settlementLinks: ActivitySettlementLink[];
  staleSettlementLinks: ActivityStaleSettlement[];
  excludedSettlements: ActivityExcludedSettlement[];
  splitwiseHistorySlot: ReactNode;
  errorBanner: string | null;
};

function settlementStatusLabel(kind: SettlementMatchKind): string {
  if (kind === "confirmed") return "Confirmed";
  if (kind === "auto-mapped") return "Auto (mapped)";
  return "Auto (unmapped)";
}

function settlementActionError(errorCode: string, fallback: string): string {
  if (Object.hasOwn(RECONCILIATION_ERROR_MESSAGES, errorCode)) {
    return reconciliationErrorMessage(errorCode) ?? fallback;
  }
  return formErrorMessage(errorCode) ?? fallback;
}

export function ActivityWorkspace(props: Props) {
  const router = useRouter();
  const { notify } = useToast();
  const [isPending, startTransition] = useTransition();

  const [filter, setFilter] = useState<BankFilter>(props.initialFilter);
  const [query, setQuery] = useState(props.initialQuery ?? "");
  const [selectedTxnId, setSelectedTxnId] = useState<number | null>(props.transactions[0]?.txn.id ?? null);
  const [mobileInspectorOpen, setMobileInspectorOpen] = useState(false);

  const q = query.trim().toLowerCase();
  const filteredTxns = props.transactions.filter((row) => {
    const t = row.txn;
    if (filter === "untracked" && row.tracked !== null) return false;
    if (filter === "tracked" && row.tracked === null) return false;
    if (filter === "receipts" && t.source !== "itau_receipt") return false;
    if (filter === "transfers" && t.kind === "purchase") return false;
    if (filter === "unverified" && t.senderAuth !== "fail" && t.senderAuth !== "none") return false;
    if (
      q &&
      !t.description.toLowerCase().includes(q) &&
      !(row.contact?.name.toLowerCase().includes(q) ?? false) &&
      !(row.tracked?.name.toLowerCase().includes(q) ?? false) &&
      !(row.settlement?.recipientName?.toLowerCase().includes(q) ?? false)
    ) {
      return false;
    }
    return true;
  });

  const activeRow =
    props.transactions.find((r) => r.txn.id === selectedTxnId) ?? filteredTxns[0] ?? props.transactions[0] ?? null;

  function handleConfirmPair(bankId: number, splitwiseId: number) {
    startTransition(async () => {
      const res = await confirmPairInlineAction({ bankId, splitwiseId, month: props.month });
      if (!res.ok) {
        notify("Could not confirm pair.", { tone: "error" });
        return;
      }
      router.refresh();
      notify("Pair confirmed");
    });
  }

  function handleExcludePair(bankId: number, splitwiseId: number) {
    startTransition(async () => {
      const res = await setPairExclusionInlineAction({ bankId, splitwiseId, excluded: true });
      if (!res.ok) {
        notify("Could not reject pair.", { tone: "error" });
        return;
      }
      router.refresh();
      notify("Marked as different expenses", {
        onUndo: async () => {
          const undo = await setPairExclusionInlineAction({ bankId, splitwiseId, excluded: false });
          if (undo.ok) router.refresh();
        }
      });
    });
  }

  function handleUndoPair(bankId: number, splitwiseId: number) {
    startTransition(async () => {
      const res = await undoPairConfirmationInlineAction({ bankId, splitwiseId });
      if (!res.ok) {
        notify("Could not undo pair.", { tone: "error" });
        return;
      }
      router.refresh();
      notify("Pair removed");
    });
  }

  function handleAllowPairAgain(bankId: number, splitwiseId: number) {
    startTransition(async () => {
      const res = await setPairExclusionInlineAction({ bankId, splitwiseId, excluded: false });
      if (!res.ok) {
        notify("Could not restore pair matching.", { tone: "error" });
        return;
      }
      router.refresh();
      notify("Matching allowed again");
    });
  }

  function handleAllowSettlementAgain(bankId: number, splitwiseId: number) {
    startTransition(async () => {
      const res = await excludeSettlementLinkInlineAction({ bankId, splitwiseId, excluded: false });
      if (!res.ok) {
        notify(settlementActionError(res.errorCode, "Could not restore settlement matching."), { tone: "error" });
        return;
      }
      router.refresh();
      notify("Settlement matching allowed again");
    });
  }

  function handleUndoStaleSettlement(bankId: number, splitwiseId: number) {
    startTransition(async () => {
      const res = await undoSettlementLinkInlineAction({ bankId, splitwiseId });
      if (!res.ok) {
        notify(settlementActionError(res.errorCode, "Could not unlink settlement."), { tone: "error" });
        return;
      }
      router.refresh();
      notify("Stale settlement unlinked");
    });
  }

  const settlementBySplitwiseId = new Map(props.settlementLinks.map((s) => [s.splitwiseId, s]));

  const center = (
    <>
      <header className="ws-header">
        <div>
          <h1 className="ws-title">Activity</h1>
          <p className="ws-subtitle">
            {props.tab === "bank"
              ? `Bank & receipts · Latest 200 (${props.transactions.length} loaded)`
              : `Splitwise shared spending · ${props.monthLabel}`}
          </p>
        </div>
        <div className="tab-bar" role="tablist" aria-label="Activity source">
          <Link
            href="/transactions"
            role="tab"
            aria-selected={props.tab === "bank"}
            className={`tab-btn ${props.tab === "bank" ? "active" : ""}`}
          >
            Bank &amp; Receipts
          </Link>
          <Link
            href={`/transactions?tab=splitwise&month=${props.month}`}
            role="tab"
            aria-selected={props.tab === "splitwise"}
            className={`tab-btn ${props.tab === "splitwise" ? "active" : ""}`}
          >
            Splitwise
          </Link>
        </div>
      </header>

      {props.errorBanner ? (
        <div className="alert alert-danger" role="alert">
          {props.errorBanner}
        </div>
      ) : null}

      {props.tab === "bank" ? (
        <>
          <div className="toolbar">
            <div className="pill-row">
              {(
                [
                  ["all", "All"],
                  ["untracked", "Untracked"],
                  ["tracked", "Tracked"],
                  ["receipts", "Receipts"],
                  ["transfers", "Transfers"],
                  ["unverified", "Unverified"]
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className={`filter-pill ${filter === key ? "active" : ""}`}
                  onClick={() => setFilter(key)}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="search-box">
              <SearchIcon size={14} />
              <input
                type="search"
                className="search-input"
                placeholder="Search merchant, contact…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                aria-label="Search transactions"
              />
            </div>
          </div>

          {filteredTxns.length === 0 ? (
            <div className="card">
              <p className="muted" style={{ margin: 0 }}>
                No movements match this filter.
              </p>
            </div>
          ) : (
            <div className="list-group">
              {filteredTxns.map((row) => {
                const t = row.txn;
                const isSelected = activeRow?.txn.id === t.id;
                const isDiscarded = t.status === "discarded";
                const canTag =
                  !isDiscarded &&
                  (t.kind === "purchase" || (t.kind === "transfer_out" && !row.contact?.isOwn && !row.settlement));
                return (
                  <div
                    key={t.id}
                    className={`list-row ${isSelected ? "selected" : ""}`}
                    style={{ opacity: isDiscarded ? 0.55 : 1 }}
                    onClick={() => {
                      setSelectedTxnId(t.id);
                      setMobileInspectorOpen(true);
                    }}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setSelectedTxnId(t.id);
                        setMobileInspectorOpen(true);
                      }
                    }}
                  >
                    <div className="list-row-main">
                      <div className="list-row-title">
                        {row.contact
                          ? `${row.contact.name} · `
                          : row.settlement
                            ? `${row.settlement.recipientName ?? "Anonymous"} · `
                            : ""}
                        {t.description}
                      </div>
                      <div className="list-row-meta">
                        <span className="mono">{t.txnDate.slice(0, 10)}</span>
                        {t.source === "itau_receipt" ? (
                          <span className="badge badge-purple">Receipt</span>
                        ) : null}
                        {t.isRefund ? <span className="badge badge-ok">Refund</span> : null}
                        {isDiscarded ? <span className="badge badge-neutral">Discarded</span> : null}
                        {row.settlement ? (
                          <>
                            <span className="badge badge-purple">
                              Splitwise · {row.settlement.recipientName ?? "Anonymous"}
                            </span>
                            {row.settlement.deltaFormatted ? (
                              <span className="badge badge-neutral mono">{row.settlement.deltaFormatted}</span>
                            ) : null}
                          </>
                        ) : null}
                        {row.tracked ? (
                          <span className="badge badge-accent">
                            {row.tracked.mode === "manual" ? "Obligation" : "Auto"}: {row.tracked.name}
                          </span>
                        ) : null}
                        {t.senderAuth === "fail" ? (
                          <span className="badge badge-danger">Sender check failed</span>
                        ) : t.senderAuth === "none" ? (
                          <span className="badge badge-warn">Sender unverified</span>
                        ) : null}
                      </div>
                    </div>

                    <div className="list-row-right">
                      {canTag ? (
                        <CategoryPill
                          source="transaction"
                          id={t.id}
                          categoryId={t.categoryId}
                          categories={props.categories}
                          allowClear={t.kind === "transfer_out"}
                        />
                      ) : null}
                      <div
                        className="list-row-amount"
                        style={{
                          color:
                            t.kind === "transfer_in" || t.isRefund
                              ? "var(--ok)"
                              : undefined
                        }}
                      >
                        {t.kind === "transfer_in" || t.isRefund ? "+" : ""}
                        {row.amountFormatted}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </>
      ) : (
        <>
          {/* Splitwise Balances */}
          {props.splitwiseError ? (
            <div className="alert" role="alert">
              {props.splitwiseError}
            </div>
          ) : (
            <section className="card">
              <div className="card-header">
                <h2 className="card-title">Live balances</h2>
                <span className="subtle">
                  {props.splitwiseSyncedAt ? `Synced ${props.splitwiseSyncedAt.slice(0, 10)}` : "Not synced yet"}
                </span>
              </div>
              {props.splitwiseBalances.length === 0 ? (
                <p className="muted" style={{ margin: 0 }}>
                  No non-zero Splitwise balances.
                </p>
              ) : (
                <div className="kpi-grid">
                  {props.splitwiseBalances.map((b, i) => (
                    <div className="kpi-card" key={`${b.person}-${b.currency}-${i}`}>
                      <div className="kpi-label">{b.person}</div>
                      <div className="kpi-value">
                        {b.currency} {b.amount}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}

          {/* Pair Reconciliation */}
          {props.suggestions.length > 0 ? (
            <section className="card">
              <div className="card-header">
                <h2 className="card-title">Suggested pairs ({props.suggestions.length})</h2>
                <span className="subtle">Confirm so real net counts only your share</span>
              </div>
              <div className="list-group">
                {props.suggestions.map((s) => (
                  <div
                    key={`${s.bankId}-${s.splitwiseId}`}
                    className="list-row"
                    style={{ cursor: "default", flexWrap: "wrap" }}
                  >
                    <div className="list-row-main">
                      <div className="list-row-title">
                        {s.bankDescription} ↔ {s.splitwiseDescription}
                      </div>
                      <div className="list-row-meta">
                        <span className="mono">{s.bankDate}</span>
                        <span>
                          Paid {s.paidFormatted} · Your share {s.owedFormatted}
                        </span>
                      </div>
                    </div>
                    <div style={{ display: "flex", gap: 6 }}>
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={isPending}
                        onClick={() => handleConfirmPair(s.bankId, s.splitwiseId)}
                      >
                        Same expense
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={isPending}
                        onClick={() => handleExcludePair(s.bankId, s.splitwiseId)}
                      >
                        Not the same
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          {props.confirmedPairs.length > 0 ? (
            <section className="card">
              <div className="card-header">
                <h2 className="card-title">Matched pairs ({props.confirmedPairs.length})</h2>
              </div>
              <div className="list-group">
                {props.confirmedPairs.map((p) => (
                  <div key={`${p.bankId}-${p.splitwiseId}`} className="list-row" style={{ cursor: "default" }}>
                    <div className="list-row-main">
                      <div className="list-row-title">{p.description}</div>
                      <div className="list-row-meta">
                        <span className="mono">{p.date}</span>
                        {p.owedFormatted ? <span>Your share {p.owedFormatted}</span> : null}
                        <span className="badge badge-neutral">{p.manual ? "Manual" : "Auto"}</span>
                        {!p.applied ? <span className="badge badge-warn">Stale (not applied)</span> : null}
                      </div>
                    </div>
                    {p.manual ? (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        disabled={isPending}
                        onClick={() => handleUndoPair(p.bankId, p.splitwiseId)}
                      >
                        Undo
                      </button>
                    ) : null}
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          {props.rejectedPairs.length > 0 ? (
            <section className="card">
              <div className="card-header">
                <h2 className="card-title">Excluded pairs ({props.rejectedPairs.length})</h2>
              </div>
              <div className="list-group">
                {props.rejectedPairs.map((r) => (
                  <div key={`${r.bankId}-${r.splitwiseId}`} className="list-row" style={{ cursor: "default" }}>
                    <div className="list-row-main">
                      <div className="list-row-title">
                        {r.bankDescription} ≠ {r.splitwiseDescription}
                      </div>
                      <div className="list-row-meta mono">{r.bankDate}</div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={isPending}
                      onClick={() => handleAllowPairAgain(r.bankId, r.splitwiseId)}
                    >
                      Allow matching again
                    </button>
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          {/* Settlement Transfers */}
          {props.settlementLinks.length > 0 || props.staleSettlementLinks.length > 0 ? (
            <section className="card">
              <div className="card-header">
                <h2 className="card-title">
                  Settlement transfers ({props.settlementLinks.length + props.staleSettlementLinks.length})
                </h2>
                <span className="subtle">Outgoing Splitwise payments matched to bank transfers</span>
              </div>
              <div className="list-group">
                {props.staleSettlementLinks.map((stale) => (
                  <div
                    key={`stale-${stale.bankId}-${stale.splitwiseId}`}
                    className="list-row"
                    style={{ cursor: "default", flexWrap: "wrap", gap: 8 }}
                  >
                    <div className="list-row-main">
                      <div className="list-row-title">
                        {stale.bankDescription} ↔ {stale.splitwiseDescription}
                      </div>
                      <div className="list-row-meta">
                        {stale.bankDate ? <span className="mono">{stale.bankDate}</span> : null}
                        {stale.amountFormatted ? <span className="mono">{stale.amountFormatted}</span> : null}
                        <span className="badge badge-warn">Stale</span>
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={isPending}
                      onClick={() => handleUndoStaleSettlement(stale.bankId, stale.splitwiseId)}
                    >
                      Unlink
                    </button>
                  </div>
                ))}
                {props.settlementLinks.slice(0, 50).map((item) => (
                  <SettlementLinkRow
                    key={`${item.bankId}-${item.splitwiseId}-${item.recipientName ?? ""}-${item.kind}-${item.contactMapped ? 1 : 0}`}
                    item={item}
                  />
                ))}
              </div>
            </section>
          ) : null}

          {props.excludedSettlements.length > 0 ? (
            <section className="card">
              <div className="card-header">
                <h2 className="card-title">Excluded settlements ({props.excludedSettlements.length})</h2>
              </div>
              <div className="list-group">
                {props.excludedSettlements.map((r) => (
                  <div key={`${r.bankId}-${r.splitwiseId}`} className="list-row" style={{ cursor: "default" }}>
                    <div className="list-row-main">
                      <div className="list-row-title">
                        {r.bankDescription} ≠ {r.splitwiseDescription}
                      </div>
                      <div className="list-row-meta mono">
                        {r.bankDate} · {r.amountFormatted}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={isPending}
                      onClick={() => handleAllowSettlementAgain(r.bankId, r.splitwiseId)}
                    >
                      Allow matching again
                    </button>
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          {/* Shared Expenses List */}
          <section className="card">
            <div className="card-header">
              <h2 className="card-title">Recent shared expenses ({props.splitwiseExpenses.length})</h2>
            </div>
            {props.splitwiseExpenses.length === 0 ? (
              <p className="muted" style={{ margin: 0 }}>
                No saved Splitwise expenses.
              </p>
            ) : (
              <div className="list-group">
                {props.splitwiseExpenses.slice(0, 100).map((exp) => {
                  const settlementMatch = exp.payment && !exp.deleted ? settlementBySplitwiseId.get(exp.id) : undefined;
                  return (
                    <div key={exp.id} className="list-row" style={{ cursor: "default" }}>
                      <div className="list-row-main">
                        <div className="list-row-title">{exp.description}</div>
                        <div className="list-row-meta">
                          <span className="mono">{exp.date.slice(0, 10)}</span>
                          <span>
                            Total {exp.currency} {exp.total}
                          </span>
                          {exp.owed !== null ? (
                            <span>
                              · Your share {exp.currency} {exp.owed}
                            </span>
                          ) : null}
                        </div>
                      </div>
                      <div className="list-row-right">
                        {!exp.payment && !exp.deleted ? (
                          <CategoryPill
                            source="splitwise"
                            id={exp.id}
                            categoryId={exp.categoryId}
                            categories={props.categories}
                          />
                        ) : (
                          <>
                            <span className="badge badge-neutral">{exp.deleted ? "Deleted" : "Payment"}</span>
                            {settlementMatch ? (
                              <span className="badge badge-purple">
                                Linked · {settlementMatch.recipientName ?? "Anonymous"}
                              </span>
                            ) : null}
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {props.splitwiseHistorySlot}
        </>
      )}
    </>
  );

  const inspector =
    props.tab === "bank" && activeRow ? (
      <TransactionInspector
        key={`${activeRow.txn.id}:${activeRow.contact?.name ?? ""}:${activeRow.contact?.isOwn ? 1 : 0}:${activeRow.settlement?.recipientName ?? ""}:${activeRow.settlement?.kind ?? ""}`}
        row={activeRow}
        currencies={props.currencies}
        baseCurrencyCode={props.baseCurrencyCode}
        categories={props.categories}
      />
    ) : (
      <div className="card">
        <h2 className="card-title" style={{ marginBottom: 6 }}>
          {props.tab === "splitwise" ? "Splitwise Reconciliation" : "Select a movement"}
        </h2>
        <p className="muted" style={{ margin: 0 }}>
          {props.tab === "splitwise"
            ? "Pair bank purchases with Splitwise expenses so your monthly real net counts only your owed share."
            : "Click any bank notice or receipt row to inspect sender authentication, categorize, name contacts, or track as a commitment."}
        </p>
      </div>
    );

  return (
    <SplitWorkspace
      center={center}
      inspector={inspector}
      inspectorOpen={mobileInspectorOpen}
      inspectorTitle={activeRow ? activeRow.txn.description : "Activity"}
      onCloseInspector={() => setMobileInspectorOpen(false)}
    />
  );
}

function TransactionInspector({
  row,
  currencies,
  baseCurrencyCode,
  categories
}: {
  row: ActivityTransactionRow;
  currencies: Currency[];
  baseCurrencyCode: string;
  categories: CategoryOption[];
}) {
  const router = useRouter();
  const { notify } = useToast();
  const [isPending, startTransition] = useTransition();

  const t = row.txn;
  const isDiscarded = t.status === "discarded";

  const [contactName, setContactName] = useState(row.contact?.name ?? "");
  const [contactIsOwn, setContactIsOwn] = useState(row.contact?.isOwn ?? false);
  const [settlementName, setSettlementName] = useState(row.settlement?.recipientName ?? "");

  const [trackOpen, setTrackOpen] = useState(false);
  const [trackMode, setTrackMode] = useState<PaymentMode>("automatic");
  const [trackRole, setTrackRole] = useState<BudgetRole>("committed");
  const [trackName, setTrackName] = useState(t.description.slice(0, 60));
  const [trackCategoryId, setTrackCategoryId] = useState<number>(
    categories.some((c) => c.id === t.categoryId) ? (t.categoryId as number) : (categories[0]?.id ?? 0)
  );
  const [trackFx, setTrackFx] = useState("");
  const [trackDueDay, setTrackDueDay] = useState(String(Number(t.txnDate.slice(8, 10)) || 1));

  const canTag =
    !isDiscarded &&
    (t.kind === "purchase" || (t.kind === "transfer_out" && !row.contact?.isOwn && !row.settlement));

  const canTrack =
    !isDiscarded &&
    !t.isRefund &&
    t.kind !== "transfer_in" &&
    t.amountMinor > 0 &&
    row.settlement === null &&
    !(t.kind === "transfer_out" && row.contact?.isOwn);

  function handleCategoryChange(nextCatId: number | null) {
    startTransition(async () => {
      const res = await setCategoryInlineAction({ source: "transaction", id: t.id, categoryId: nextCatId });
      if (!res.ok) {
        notify(formErrorMessage(res.errorCode) ?? "Could not save category.", { tone: "error" });
        return;
      }
      router.refresh();
      notify(nextCatId === null ? "Tag removed (excluded from spending)" : "Category saved");
    });
  }

  function handleSaveContact(e: React.FormEvent) {
    e.preventDefault();
    startTransition(async () => {
      const res = await saveContactInlineAction({
        transactionId: t.id,
        name: contactName,
        isOwn: contactIsOwn
      });
      if (!res.ok) {
        notify(formErrorMessage(res.errorCode) ?? "Could not save contact.", { tone: "error" });
        return;
      }
      router.refresh();
      notify("Contact saved");
    });
  }

  function handleDeleteContact() {
    if (!row.contact) return;
    const contactId = row.contact.id;
    startTransition(async () => {
      const res = await deleteContactInlineAction({ contactId });
      if (!res.ok) {
        notify("Could not remove contact.", { tone: "error" });
        return;
      }
      router.refresh();
      notify("Contact removed");
    });
  }

  function handleTrackSubmit(e: React.FormEvent) {
    e.preventDefault();
    const fxNum = trackFx.trim() ? Number(trackFx.trim().replace(",", ".")) : null;
    const dueNum = trackDueDay.trim() ? Number(trackDueDay.trim()) : null;

    startTransition(async () => {
      const res = await createCommitmentFromTransactionAction({
        transactionId: t.id,
        name: trackName,
        paymentMode: trackMode,
        budgetRole: trackRole,
        categoryId: trackCategoryId,
        dueDay: trackMode === "manual" ? dueNum : null,
        fxRateToBase: t.currencyCode !== baseCurrencyCode ? fxNum : null
      });
      if (!res.ok) {
        notify(formErrorMessage(res.errorCode) ?? "Could not create commitment.", { tone: "error" });
        return;
      }
      setTrackOpen(false);
      router.refresh();
      notify(`Tracking as ${trackMode === "manual" ? "Obligation" : "Auto sub"}`);
    });
  }

  function handleReviewToggle() {
    const nextDecision = isDiscarded ? "confirmed" : "discarded";
    startTransition(async () => {
      const res = await reviewTransactionInlineAction({ id: t.id, decision: nextDecision });
      if (!res.ok) {
        notify("Could not update notice.", { tone: "error" });
        return;
      }
      router.refresh();
      notify(nextDecision === "discarded" ? "Notice discarded" : "Notice restored", {
        onUndo: async () => {
          const undo = await reviewTransactionInlineAction({
            id: t.id,
            decision: nextDecision === "discarded" ? "confirmed" : "discarded"
          });
          if (undo.ok) router.refresh();
        }
      });
    });
  }

  function handleConfirmSettlement(e?: React.FormEvent, includeName = true) {
    if (e) e.preventDefault();
    if (!row.settlement) return;
    const { bankId, splitwiseId } = row.settlement;
    startTransition(async () => {
      const res = await confirmSettlementLinkInlineAction({
        bankId,
        splitwiseId,
        recipientName: includeName ? settlementName : undefined
      });
      if (!res.ok) {
        notify(settlementActionError(res.errorCode, "Could not confirm settlement link."), { tone: "error" });
        return;
      }
      router.refresh();
      notify("Settlement link confirmed");
    });
  }

  function handleExcludeSettlement() {
    if (!row.settlement) return;
    const { bankId, splitwiseId } = row.settlement;
    startTransition(async () => {
      const res = await excludeSettlementLinkInlineAction({ bankId, splitwiseId, excluded: true });
      if (!res.ok) {
        notify(settlementActionError(res.errorCode, "Could not exclude settlement."), { tone: "error" });
        return;
      }
      router.refresh();
      notify("Settlement link dismissed", {
        onUndo: async () => {
          const undo = await excludeSettlementLinkInlineAction({ bankId, splitwiseId, excluded: false });
          if (undo.ok) router.refresh();
        }
      });
    });
  }

  function handleUndoSettlement() {
    if (!row.settlement) return;
    const { bankId, splitwiseId } = row.settlement;
    startTransition(async () => {
      const res = await undoSettlementLinkInlineAction({ bankId, splitwiseId });
      if (!res.ok) {
        notify(settlementActionError(res.errorCode, "Could not unlink settlement."), { tone: "error" });
        return;
      }
      router.refresh();
      notify("Settlement unlinked");
    });
  }

  const settlementCanMapContact =
    row.settlement !== null && row.settlement.counterpartyId !== null && row.settlement.counterpartyLast4 !== null;
  const settlementCanName =
    row.settlement !== null && (row.settlement.counterpartyId !== null || row.settlement.counterpartyLast4 !== null);
  const settlementNeedsAction =
    row.settlement !== null &&
    (row.settlement.kind !== "confirmed"
      ? !row.settlement.contactMapped || !row.settlement.recipientName
      : (settlementCanMapContact && !row.settlement.contactMapped) ||
        (settlementCanName && !row.settlement.recipientName));

  const unit = currencies.find((c) => c.code === t.currencyCode);
  const formattedAmt = unit ? formatMoney(t.amountMinor, unit) : row.amountFormatted;

  return (
    <>
      <div className="insp-section">
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <span className="badge badge-neutral">{t.kind.replace("_", " ")}</span>
          <span className="badge badge-neutral">{t.source}</span>
          {t.paymentMethod ? <span className="badge badge-neutral">{t.paymentMethod}</span> : null}
          {isDiscarded ? <span className="badge badge-danger">Discarded</span> : null}
        </div>
        <h2 style={{ margin: "6px 0 2px", fontSize: 16 }}>{t.description}</h2>
        <div className="kpi-value">{formattedAmt}</div>
        <div className="subtle mono">
          #{t.id} · {t.txnDate.slice(0, 10)}
          {t.cardLast4 ? ` · Card *${t.cardLast4}` : ""}
        </div>
      </div>

      {t.senderAuth === "fail" || t.senderAuth === "none" ? (
        <div className={`alert ${t.senderAuth === "fail" ? "alert-danger" : ""}`} role="alert">
          <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600 }}>
            <AlertIcon size={14} />
            <span>{t.senderAuth === "fail" ? "Sender check failed" : "Sender unverified"}</span>
          </div>
          <div className="subtle" style={{ marginTop: 3 }}>
            Verify this notice in your bank app before trusting it.
          </div>
        </div>
      ) : null}

      {canTag ? (
        <div className="insp-section">
          <div className="field">
            <label htmlFor="insp-cat">
              {t.kind === "transfer_out" ? "Transfer tag (auto-saves)" : "Category (auto-saves)"}
            </label>
            <select
              id="insp-cat"
              value={t.categoryId ?? ""}
              disabled={isPending}
              onChange={(e) => {
                if (e.target.value === "") {
                  if (t.kind === "transfer_out") handleCategoryChange(null);
                  return;
                }
                const val = Number(e.target.value);
                if (val > 0) handleCategoryChange(val);
              }}
            >
              <option value="">
                {t.kind === "transfer_out" ? "Untagged (excluded from spending)" : "Uncategorized"}
              </option>
              {categories.map((cat) => (
                <option key={cat.id} value={cat.id}>
                  {cat.name}
                </option>
              ))}
            </select>
            {t.kind === "transfer_out" ? (
              <div className="subtle" style={{ marginTop: 4 }}>
                {t.counterpartyLast4
                  ? `Future transfers to *${t.counterpartyLast4} will get this tag automatically. `
                  : ""}
                Tagged transfers count toward monthly spending.
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {t.kind === "transfer_out" && t.counterpartyLast4 ? (
        <div className="insp-section">
          <div className="section-label">Transfer Destination (*{t.counterpartyLast4})</div>
          <div className="subtle">Bank: {t.counterpartyBank ?? "Unknown"}</div>
          <form onSubmit={handleSaveContact} className="form-stack">
            <div className="field">
              <label htmlFor="contact-name">Contact name</label>
              <input
                id="contact-name"
                value={contactName}
                onChange={(e) => setContactName(e.target.value)}
                placeholder="Landlord, Savings…"
                required
              />
            </div>
            <label style={{ display: "flex", alignItems: "center", gap: 7, fontSize: 12.5 }}>
              <input
                type="checkbox"
                checked={contactIsOwn}
                onChange={(e) => setContactIsOwn(e.target.checked)}
              />
              <span>Own account (exclude from rules &amp; spending)</span>
            </label>
            <div style={{ display: "flex", gap: 6 }}>
              <button type="submit" className="btn btn-secondary btn-sm" disabled={isPending}>
                Save contact
              </button>
              {row.contact ? (
                <button
                  type="button"
                  className="btn btn-quiet-danger btn-sm"
                  disabled={isPending}
                  onClick={handleDeleteContact}
                >
                  Remove
                </button>
              ) : null}
            </div>
          </form>
        </div>
      ) : null}

      {row.settlement ? (
        <div className="insp-section">
          <div className="section-label">Splitwise Settlement</div>
          <div className="evidence-box">
            <div className="insp-kv">
              <span className="insp-kv-label">Status</span>
              <span className="badge badge-purple">{settlementStatusLabel(row.settlement.kind)}</span>
            </div>
            <div className="insp-kv">
              <span className="insp-kv-label">Splitwise ({row.settlement.splitwiseDate})</span>
              <span className="mono">{row.settlement.splitwiseFormatted}</span>
            </div>
            <div className="insp-kv">
              <span className="insp-kv-label">Transfer</span>
              <span className="mono">{row.settlement.transferFormatted}</span>
            </div>
            <div className="insp-kv">
              <span className="insp-kv-label">Rounding delta</span>
              <span className="mono">{row.settlement.deltaFormatted ?? "Exact"}</span>
            </div>
          </div>

          {settlementNeedsAction ? (
            settlementCanName ? (
              <form onSubmit={(e) => handleConfirmSettlement(e, true)} className="form-stack" style={{ marginTop: 8 }}>
                <div className="field">
                  <label htmlFor="settlement-recipient">Recipient</label>
                  <input
                    id="settlement-recipient"
                    value={settlementName}
                    onChange={(e) => setSettlementName(e.target.value)}
                    placeholder="Recipient name…"
                    maxLength={80}
                  />
                </div>
                <button type="submit" className="btn btn-primary btn-sm" disabled={isPending}>
                  {row.settlement.recipientName ? "Confirm & link" : "Save name & link"}
                </button>
              </form>
            ) : (
              <div style={{ marginTop: 8 }}>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={isPending}
                  onClick={() => handleConfirmSettlement(undefined, false)}
                >
                  Confirm &amp; link
                </button>
              </div>
            )
          ) : null}

          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 8 }}>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={isPending}
              onClick={handleExcludeSettlement}
            >
              Not the same
            </button>
            {row.settlement.kind === "confirmed" ? (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={isPending}
                onClick={handleUndoSettlement}
              >
                Unlink
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Commitment Tracking */}
      <div className="insp-section">
        <div className="section-label">Commitment Tracking</div>
        {row.tracked ? (
          <div className="evidence-box">
            <div className="insp-kv">
              <span className="insp-kv-label">Tracked as</span>
              <span className="badge badge-accent">{row.tracked.name}</span>
            </div>
            <Link
              href={`/commitments?id=${row.tracked.commitmentId}`}
              className="btn btn-secondary btn-sm"
            >
              Open in Commitments →
            </Link>
          </div>
        ) : canTrack ? (
          !trackOpen ? (
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => {
                  setTrackMode("automatic");
                  setTrackRole("committed");
                  setTrackOpen(true);
                }}
              >
                Track as Auto Sub
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => {
                  setTrackMode("manual");
                  setTrackRole("not_budgeted");
                  setTrackOpen(true);
                }}
              >
                Track as Obligation
              </button>
            </div>
          ) : (
            <form onSubmit={handleTrackSubmit} className="form-stack">
              <div className="field">
                <label>Commitment name</label>
                <input value={trackName} onChange={(e) => setTrackName(e.target.value)} required />
              </div>
              <div className="form-row">
                <div className="field">
                  <label>Mode</label>
                  <select
                    value={trackMode}
                    onChange={(e) => setTrackMode(e.target.value as PaymentMode)}
                  >
                    <option value="automatic">Auto subscription</option>
                    <option value="manual">Obligation</option>
                  </select>
                </div>
                <div className="field">
                  <label>Budget role</label>
                  <select
                    value={trackRole}
                    onChange={(e) => setTrackRole(e.target.value as BudgetRole)}
                  >
                    <option value="committed">Committed</option>
                    <option value="optional">Optional</option>
                    <option value="not_budgeted">Not budgeted</option>
                  </select>
                </div>
              </div>
              <div className="field">
                <label>Category</label>
                <select
                  value={trackCategoryId}
                  onChange={(e) => setTrackCategoryId(Number(e.target.value))}
                >
                  {categories.map((cat) => (
                    <option key={cat.id} value={cat.id}>
                      {cat.name}
                    </option>
                  ))}
                </select>
              </div>
              {trackMode === "manual" ? (
                <div className="field">
                  <label>Due day</label>
                  <input
                    type="number"
                    min={1}
                    max={31}
                    value={trackDueDay}
                    onChange={(e) => setTrackDueDay(e.target.value)}
                  />
                </div>
              ) : null}
              {t.currencyCode !== baseCurrencyCode && trackRole !== "not_budgeted" ? (
                <div className="field">
                  <label>
                    FX override ({t.currencyCode} → {baseCurrencyCode}, optional)
                  </label>
                  <input
                    inputMode="decimal"
                    value={trackFx}
                    onChange={(e) => setTrackFx(e.target.value)}
                    placeholder="Auto (Itaú / historical)"
                  />
                </div>
              ) : null}
              <div style={{ display: "flex", gap: 6 }}>
                <button type="submit" className="btn btn-primary btn-sm" disabled={isPending}>
                  Create commitment
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => setTrackOpen(false)}
                >
                  Cancel
                </button>
              </div>
            </form>
          )
        ) : (
          <div className="subtle">This movement cannot be tracked as a commitment.</div>
        )}
      </div>

      {/* Quiet Discard / Restore */}
      <div className="insp-section">
        <button
          type="button"
          className="btn btn-quiet-danger btn-sm"
          disabled={isPending}
          onClick={handleReviewToggle}
        >
          {isDiscarded ? "Restore notice" : "Discard notice"}
        </button>
      </div>
    </>
  );
}

function SettlementLinkRow({ item }: { item: ActivitySettlementLink }) {
  const router = useRouter();
  const { notify } = useToast();
  const [isPending, startTransition] = useTransition();
  const [nameInput, setNameInput] = useState(item.recipientName ?? "");

  function handleConfirm(e?: React.FormEvent, includeName = true) {
    if (e) e.preventDefault();
    startTransition(async () => {
      const res = await confirmSettlementLinkInlineAction({
        bankId: item.bankId,
        splitwiseId: item.splitwiseId,
        recipientName: includeName ? nameInput : undefined
      });
      if (!res.ok) {
        notify(settlementActionError(res.errorCode, "Could not confirm settlement link."), { tone: "error" });
        return;
      }
      router.refresh();
      notify("Settlement link confirmed");
    });
  }

  function handleExclude() {
    startTransition(async () => {
      const res = await excludeSettlementLinkInlineAction({
        bankId: item.bankId,
        splitwiseId: item.splitwiseId,
        excluded: true
      });
      if (!res.ok) {
        notify(settlementActionError(res.errorCode, "Could not exclude settlement."), { tone: "error" });
        return;
      }
      router.refresh();
      notify("Settlement link dismissed", {
        onUndo: async () => {
          const undo = await excludeSettlementLinkInlineAction({
            bankId: item.bankId,
            splitwiseId: item.splitwiseId,
            excluded: false
          });
          if (undo.ok) router.refresh();
        }
      });
    });
  }

  function handleUndo() {
    startTransition(async () => {
      const res = await undoSettlementLinkInlineAction({
        bankId: item.bankId,
        splitwiseId: item.splitwiseId
      });
      if (!res.ok) {
        notify(settlementActionError(res.errorCode, "Could not unlink settlement."), { tone: "error" });
        return;
      }
      router.refresh();
      notify("Settlement unlinked");
    });
  }

  const canMapContact = item.counterpartyId !== null && item.counterpartyLast4 !== null;
  const canName = item.counterpartyId !== null || item.counterpartyLast4 !== null;
  const needsAction =
    item.kind !== "confirmed"
      ? !item.contactMapped || !item.recipientName
      : (canMapContact && !item.contactMapped) || (canName && !item.recipientName);

  return (
    <div className="list-row" style={{ cursor: "default", flexWrap: "wrap", gap: 8 }}>
      <div className="list-row-main">
        <div className="list-row-title">
          {item.recipientName ?? "Anonymous"} · {item.splitwiseDescription}
        </div>
        <div className="list-row-meta">
          <span className="mono">{item.splitwiseDate}</span>
          <span>
            {item.splitwiseFormatted} ↔{" "}
            {item.counterpartyLast4 ? `***${item.counterpartyLast4} ` : ""}
            {item.transferFormatted}
          </span>
          {item.deltaFormatted ? <span className="badge badge-neutral mono">{item.deltaFormatted}</span> : null}
          <span className="badge badge-purple">{settlementStatusLabel(item.kind)}</span>
        </div>
      </div>

      <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
        {needsAction ? (
          canName ? (
            <form
              onSubmit={(e) => handleConfirm(e, true)}
              style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}
            >
              <input
                value={nameInput}
                onChange={(e) => setNameInput(e.target.value)}
                placeholder="Recipient name…"
                maxLength={80}
                aria-label="Recipient name"
                style={{ width: 170 }}
              />
              <button type="submit" className="btn btn-primary btn-sm" disabled={isPending}>
                {item.recipientName ? "Confirm & link" : "Save name & link"}
              </button>
            </form>
          ) : (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={isPending}
              onClick={() => handleConfirm(undefined, false)}
            >
              Confirm &amp; link
            </button>
          )
        ) : null}
        <button type="button" className="btn btn-secondary btn-sm" disabled={isPending} onClick={handleExclude}>
          Not the same
        </button>
        {item.kind === "confirmed" ? (
          <button type="button" className="btn btn-ghost btn-sm" disabled={isPending} onClick={handleUndo}>
            Unlink
          </button>
        ) : null}
      </div>
    </div>
  );
}
