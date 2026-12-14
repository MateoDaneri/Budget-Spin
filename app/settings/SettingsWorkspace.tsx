"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { SplitWorkspace } from "@/app/components/ui/SplitWorkspace";
import { useToast } from "@/app/components/ui/ToastProvider";
import { formErrorMessage } from "@/src/actions/error-codes";
import {
  addBalanceAdjustmentInlineAction,
  clearOpeningBalanceInlineAction,
  deactivateCategoryInlineAction,
  deactivateExpenseGroupInlineAction,
  deleteBalanceAdjustmentInlineAction,
  deleteIncomeInlineAction,
  saveCategoryInlineAction,
  saveCurrencySettingsInlineAction,
  saveExpenseGroupInlineAction,
  saveIncomeInlineAction,
  saveOpeningBalanceInlineAction
} from "@/src/actions/settings";
import type { Category, Currency, ExpenseGroup, Frequency, IncomeItem } from "@/src/db/repository";
import type { BalanceAdjustment, OpeningBalance } from "@/src/finance/cash-position";
import { formatMoney } from "@/src/finance/money";

export type SettingsTab = "balance" | "income" | "categories" | "setup";

type Props = {
  initialTab: SettingsTab;
  currencies: Currency[];
  baseCurrencyCode: string;
  openings: OpeningBalance[];
  adjustments: BalanceAdjustment[];
  incomes: IncomeItem[];
  categories: Category[];
  groups: ExpenseGroup[];
  syncSummary: Array<{ label: string; status: string; detail: string }>;
  today: string;
  errorBanner: string | null;
};

export function SettingsWorkspace(props: Props) {
  const router = useRouter();
  const { notify } = useToast();
  const [isPending, startTransition] = useTransition();
  const [tab, setTab] = useState<SettingsTab>(props.initialTab);
  const [mobileOpen, setMobileOpen] = useState(false);

  // Balance form state
  const [obCurrency, setObCurrency] = useState(props.baseCurrencyCode);
  const [obAmount, setObAmount] = useState("");
  const [obDate, setObDate] = useState(props.today);

  const [adjCurrency, setAdjCurrency] = useState(props.baseCurrencyCode);
  const [adjAmount, setAdjAmount] = useState("");
  const [adjDate, setAdjDate] = useState(props.today);
  const [adjNote, setAdjNote] = useState("");

  // Income form state
  const incomeCategories = props.categories.filter((c) => c.type === "income" && c.isActive);
  const [incDesc, setIncDesc] = useState("");
  const [incCatId, setIncCatId] = useState<number>(incomeCategories[0]?.id ?? 0);
  const [incCur, setIncCur] = useState(props.baseCurrencyCode);
  const [incAmt, setIncAmt] = useState("");
  const [incFx, setIncFx] = useState("");
  const [incFreq, setIncFreq] = useState<Frequency>("monthly");
  const [incStart, setIncStart] = useState(props.today);

  // Category & family form state
  const [catName, setCatName] = useState("");
  const [catType, setCatType] = useState<"expense" | "income">("expense");
  const [groupName, setGroupName] = useState("");

  // Currency settings form state
  const [baseCur, setBaseCur] = useState(props.baseCurrencyCode);
  const [newCode, setNewCode] = useState("");
  const [newName, setNewName] = useState("");
  const [newSymbol, setNewSymbol] = useState("");
  const [newMinorUnit, setNewMinorUnit] = useState("2");

  function fmt(amountMinor: number, code: string) {
    const unit = props.currencies.find((c) => c.code === code);
    return unit ? formatMoney(amountMinor, unit) : `${code} ${amountMinor}`;
  }

  function runAction(
    action: () => Promise<{ ok: true } | { ok: false; errorCode: string }>,
    successMsg: string,
    onSuccess?: () => void
  ) {
    startTransition(async () => {
      const res = await action();
      if (!res.ok) {
        notify(formErrorMessage(res.errorCode) ?? "Operation failed.", { tone: "error" });
        return;
      }
      if (onSuccess) onSuccess();
      router.refresh();
      notify(successMsg);
    });
  }

  const center = (
    <>
      <header className="ws-header">
        <div>
          <h1 className="ws-title">Settings</h1>
          <p className="ws-subtitle">Balance calibration, recurring income, categories, currencies &amp; sync</p>
        </div>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => setMobileOpen(true)}>
          Edit / Add
        </button>
      </header>

      {props.errorBanner ? (
        <div className="alert alert-danger" role="alert">
          {props.errorBanner}
        </div>
      ) : null}

      <div className="tab-bar" role="tablist" aria-label="Settings sections">
        {(
          [
            ["balance", "Balance"],
            ["income", "Income"],
            ["categories", "Categories & Families"],
            ["setup", "Setup & Sync"]
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={tab === key}
            className={`tab-btn ${tab === key ? "active" : ""}`}
            onClick={() => setTab(key)}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === "balance" ? (
        <>
          <section className="card">
            <div className="card-header">
              <h2 className="card-title">Opening balances</h2>
            </div>
            {props.openings.length === 0 ? (
              <p className="muted" style={{ margin: 0 }}>
                No opening balances configured yet.
              </p>
            ) : (
              <div className="list-group">
                {props.openings.map((ob) => (
                  <div key={ob.currencyCode} className="list-row" style={{ cursor: "default" }}>
                    <div className="list-row-main">
                      <div className="list-row-title">{ob.currencyCode}</div>
                      <div className="list-row-meta">As of {ob.asOfDate}</div>
                    </div>
                    <div className="list-row-right">
                      <span className="list-row-amount">{fmt(ob.amountMinor, ob.currencyCode)}</span>
                      <button
                        type="button"
                        className="btn btn-quiet-danger btn-sm"
                        disabled={isPending}
                        onClick={() =>
                          runAction(
                            () => clearOpeningBalanceInlineAction(ob.currencyCode),
                            `Cleared ${ob.currencyCode} opening balance`
                          )
                        }
                      >
                        Clear
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="card">
            <div className="card-header">
              <h2 className="card-title">Balance adjustments ({props.adjustments.length})</h2>
            </div>
            {props.adjustments.length === 0 ? (
              <p className="muted" style={{ margin: 0 }}>
                No manual adjustments recorded.
              </p>
            ) : (
              <div className="list-group">
                {props.adjustments.map((adj) => (
                  <div key={adj.id} className="list-row" style={{ cursor: "default" }}>
                    <div className="list-row-main">
                      <div className="list-row-title">{adj.note}</div>
                      <div className="list-row-meta mono">{adj.adjustmentDate}</div>
                    </div>
                    <div className="list-row-right">
                      <span
                        className="list-row-amount"
                        style={{ color: adj.amountMinor >= 0 ? "var(--ok)" : "var(--danger)" }}
                      >
                        {adj.amountMinor > 0 ? "+" : ""}
                        {fmt(adj.amountMinor, adj.currencyCode)}
                      </span>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        disabled={isPending}
                        onClick={() =>
                          runAction(() => deleteBalanceAdjustmentInlineAction(adj.id), "Adjustment removed")
                        }
                      >
                        ×
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      ) : tab === "income" ? (
        <section className="card">
          <div className="card-header">
            <h2 className="card-title">Recurring income ({props.incomes.length})</h2>
          </div>
          {props.incomes.length === 0 ? (
            <p className="muted" style={{ margin: 0 }}>
              No active income items yet.
            </p>
          ) : (
            <div className="list-group">
              {props.incomes.map((item) => (
                <div key={item.id} className="list-row" style={{ cursor: "default" }}>
                  <div className="list-row-main">
                    <div className="list-row-title">{item.description}</div>
                    <div className="list-row-meta">
                      <span>{item.categoryName}</span>
                      <span>· {item.frequency}</span>
                      <span>· since {item.startDate}</span>
                    </div>
                  </div>
                  <div className="list-row-right">
                    <span className="list-row-amount" style={{ color: "var(--ok)" }}>
                      {fmt(item.amountMinor, item.currencyCode)}
                    </span>
                    <button
                      type="button"
                      className="btn btn-quiet-danger btn-sm"
                      disabled={isPending}
                      onClick={() =>
                        runAction(() => deleteIncomeInlineAction(item.id), `Removed ${item.description}`)
                      }
                    >
                      Remove
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      ) : tab === "categories" ? (
        <>
          <section className="card">
            <div className="card-header">
              <h2 className="card-title">Categories</h2>
            </div>
            <div className="list-group">
              {props.categories
                .filter((c) => c.isActive)
                .map((cat) => (
                  <div key={cat.id} className="list-row" style={{ cursor: "default" }}>
                    <div className="list-row-main">
                      <div className="list-row-title">{cat.name}</div>
                      <div className="list-row-meta">{cat.type}</div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-quiet-danger btn-sm"
                      disabled={isPending}
                      onClick={() =>
                        runAction(() => deactivateCategoryInlineAction(cat.id), `Deactivated ${cat.name}`)
                      }
                    >
                      Deactivate
                    </button>
                  </div>
                ))}
            </div>
          </section>

          <section className="card">
            <div className="card-header">
              <h2 className="card-title">Expense families</h2>
            </div>
            <div className="list-group">
              {props.groups
                .filter((g) => g.isActive)
                .map((group) => (
                  <div key={group.id} className="list-row" style={{ cursor: "default" }}>
                    <div className="list-row-main">
                      <div className="list-row-title">{group.name}</div>
                    </div>
                    {group.name !== "General" ? (
                      <button
                        type="button"
                        className="btn btn-quiet-danger btn-sm"
                        disabled={isPending}
                        onClick={() =>
                          runAction(() => deactivateExpenseGroupInlineAction(group.id), `Deactivated ${group.name}`)
                        }
                      >
                        Deactivate
                      </button>
                    ) : (
                      <span className="badge badge-neutral">Default</span>
                    )}
                  </div>
                ))}
            </div>
          </section>
        </>
      ) : (
        <>
          <section className="card">
            <div className="card-header">
              <h2 className="card-title">Configured currencies</h2>
            </div>
            <div className="list-group">
              {props.currencies.map((c) => (
                <div key={c.code} className="list-row" style={{ cursor: "default" }}>
                  <div className="list-row-main">
                    <div className="list-row-title">
                      {c.code} · {c.name}
                    </div>
                    <div className="list-row-meta">
                      Symbol {c.symbol} · {c.minorUnit} decimals
                    </div>
                  </div>
                  {c.isBase ? <span className="badge badge-accent">Base</span> : null}
                </div>
              ))}
            </div>
          </section>

          <section className="card">
            <div className="card-header">
              <h2 className="card-title">Integrations &amp; sync health</h2>
            </div>
            <div className="list-group">
              {props.syncSummary.map((s) => (
                <div key={s.label} className="list-row" style={{ cursor: "default" }}>
                  <div className="list-row-main">
                    <div className="list-row-title">{s.label}</div>
                    <div className="list-row-meta">{s.detail}</div>
                  </div>
                  <span
                    className={`badge ${
                      s.status === "ok"
                        ? "badge-ok"
                        : s.status === "error"
                          ? "badge-danger"
                          : "badge-neutral"
                    }`}
                  >
                    {s.status}
                  </span>
                </div>
              ))}
            </div>
          </section>
        </>
      )}
    </>
  );

  const inspector =
    tab === "balance" ? (
      <>
        <form
          className="insp-section form-stack"
          onSubmit={(e) => {
            e.preventDefault();
            runAction(
              () => saveOpeningBalanceInlineAction({ currencyCode: obCurrency, amountRaw: obAmount, asOfDate: obDate }),
              "Opening balance saved",
              () => setObAmount("")
            );
          }}
        >
          <div className="section-label">Set Opening Balance</div>
          <div className="form-row">
            <div className="field">
              <label>Currency</label>
              <select value={obCurrency} onChange={(e) => setObCurrency(e.target.value)}>
                {props.currencies.map((c) => (
                  <option key={c.code} value={c.code}>
                    {c.code}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label>Amount</label>
              <input inputMode="decimal" value={obAmount} onChange={(e) => setObAmount(e.target.value)} placeholder="50000.00" required />
            </div>
          </div>
          <div className="field">
            <label>As of date</label>
            <input type="date" value={obDate} onChange={(e) => setObDate(e.target.value)} required />
          </div>
          <button type="submit" className="btn btn-primary btn-sm" disabled={isPending}>
            Save opening balance
          </button>
        </form>

        <form
          className="insp-section form-stack"
          onSubmit={(e) => {
            e.preventDefault();
            runAction(
              () =>
                addBalanceAdjustmentInlineAction({
                  currencyCode: adjCurrency,
                  amountRaw: adjAmount,
                  adjustmentDate: adjDate,
                  note: adjNote
                }),
              "Adjustment added",
              () => {
                setAdjAmount("");
                setAdjNote("");
              }
            );
          }}
        >
          <div className="section-label">Add Adjustment</div>
          <div className="form-row">
            <div className="field">
              <label>Currency</label>
              <select value={adjCurrency} onChange={(e) => setAdjCurrency(e.target.value)}>
                {props.currencies.map((c) => (
                  <option key={c.code} value={c.code}>
                    {c.code}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label>Signed amount</label>
              <input inputMode="decimal" value={adjAmount} onChange={(e) => setAdjAmount(e.target.value)} placeholder="-1500.00" required />
            </div>
          </div>
          <div className="field">
            <label>Date</label>
            <input type="date" value={adjDate} onChange={(e) => setAdjDate(e.target.value)} required />
          </div>
          <div className="field">
            <label>Note</label>
            <input value={adjNote} onChange={(e) => setAdjNote(e.target.value)} placeholder="Cash withdrawal, FX conversion…" required />
          </div>
          <button type="submit" className="btn btn-secondary btn-sm" disabled={isPending}>
            Add adjustment
          </button>
        </form>
      </>
    ) : tab === "income" ? (
      <form
        className="form-stack"
        onSubmit={(e) => {
          e.preventDefault();
          runAction(
            () =>
              saveIncomeInlineAction({
                categoryId: incCatId,
                description: incDesc,
                currencyCode: incCur,
                amountRaw: incAmt,
                fxRateRaw: incCur !== props.baseCurrencyCode ? incFx : null,
                frequency: incFreq,
                startDate: incStart
              }),
            "Income saved",
            () => {
              setIncDesc("");
              setIncAmt("");
            }
          );
        }}
      >
        <div className="section-label">Add Recurring Income</div>
        <div className="field">
          <label>Description</label>
          <input value={incDesc} onChange={(e) => setIncDesc(e.target.value)} placeholder="Monthly salary" required />
        </div>
        <div className="field">
          <label>Category</label>
          <select value={incCatId} onChange={(e) => setIncCatId(Number(e.target.value))}>
            {incomeCategories.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </div>
        <div className="form-row">
          <div className="field">
            <label>Currency</label>
            <select value={incCur} onChange={(e) => setIncCur(e.target.value)}>
              {props.currencies.map((c) => (
                <option key={c.code} value={c.code}>
                  {c.code}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label>Amount</label>
            <input inputMode="decimal" value={incAmt} onChange={(e) => setIncAmt(e.target.value)} placeholder="100000.00" required />
          </div>
        </div>
        {incCur !== props.baseCurrencyCode ? (
          <div className="field">
            <label>
              FX rate ({incCur} → {props.baseCurrencyCode})
            </label>
            <input inputMode="decimal" value={incFx} onChange={(e) => setIncFx(e.target.value)} placeholder="40.00" required />
          </div>
        ) : null}
        <div className="form-row">
          <div className="field">
            <label>Frequency</label>
            <select value={incFreq} onChange={(e) => setIncFreq(e.target.value as Frequency)}>
              <option value="monthly">Monthly</option>
              <option value="biweekly">Biweekly</option>
              <option value="weekly">Weekly</option>
              <option value="quarterly">Quarterly</option>
              <option value="yearly">Yearly</option>
            </select>
          </div>
          <div className="field">
            <label>Start date</label>
            <input type="date" value={incStart} onChange={(e) => setIncStart(e.target.value)} required />
          </div>
        </div>
        <button type="submit" className="btn btn-primary btn-sm" disabled={isPending}>
          Add income
        </button>
      </form>
    ) : tab === "categories" ? (
      <>
        <form
          className="insp-section form-stack"
          onSubmit={(e) => {
            e.preventDefault();
            runAction(
              () => saveCategoryInlineAction({ name: catName, type: catType }),
              "Category added",
              () => setCatName("")
            );
          }}
        >
          <div className="section-label">Add Category</div>
          <div className="field">
            <label>Name</label>
            <input value={catName} onChange={(e) => setCatName(e.target.value)} placeholder="Travel, Education…" required />
          </div>
          <div className="field">
            <label>Type</label>
            <select value={catType} onChange={(e) => setCatType(e.target.value as "expense" | "income")}>
              <option value="expense">Expense</option>
              <option value="income">Income</option>
            </select>
          </div>
          <button type="submit" className="btn btn-primary btn-sm" disabled={isPending}>
            Add category
          </button>
        </form>

        <form
          className="insp-section form-stack"
          onSubmit={(e) => {
            e.preventDefault();
            runAction(
              () => saveExpenseGroupInlineAction({ name: groupName }),
              "Expense family added",
              () => setGroupName("")
            );
          }}
        >
          <div className="section-label">Add Expense Family</div>
          <div className="field">
            <label>Family name</label>
            <input value={groupName} onChange={(e) => setGroupName(e.target.value)} placeholder="Home, Car, Kids…" required />
          </div>
          <button type="submit" className="btn btn-secondary btn-sm" disabled={isPending}>
            Add family
          </button>
        </form>
      </>
    ) : (
      <form
        className="form-stack"
        onSubmit={(e) => {
          e.preventDefault();
          runAction(
            () =>
              saveCurrencySettingsInlineAction({
                baseCurrency: baseCur,
                newCode,
                newName,
                newSymbol,
                newMinorUnit
              }),
            "Currency settings saved",
            () => {
              setNewCode("");
              setNewName("");
              setNewSymbol("");
            }
          );
        }}
      >
        <div className="section-label">Currency Configuration</div>
        <div className="field">
          <label>Base currency</label>
          <select value={baseCur} onChange={(e) => setBaseCur(e.target.value)}>
            {props.currencies.map((c) => (
              <option key={c.code} value={c.code}>
                {c.code} — {c.name}
              </option>
            ))}
          </select>
        </div>
        <div className="section-label" style={{ marginTop: 8 }}>
          Add Currency (optional)
        </div>
        <div className="form-row">
          <div className="field">
            <label>Code (3 letters)</label>
            <input value={newCode} onChange={(e) => setNewCode(e.target.value)} placeholder="GBP" maxLength={3} />
          </div>
          <div className="field">
            <label>Decimals (0–6)</label>
            <input value={newMinorUnit} onChange={(e) => setNewMinorUnit(e.target.value)} />
          </div>
        </div>
        <div className="form-row">
          <div className="field">
            <label>Name</label>
            <input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="British Pound" />
          </div>
          <div className="field">
            <label>Symbol</label>
            <input value={newSymbol} onChange={(e) => setNewSymbol(e.target.value)} placeholder="£" />
          </div>
        </div>
        <button type="submit" className="btn btn-primary btn-sm" disabled={isPending}>
          Save currencies
        </button>
      </form>
    );

  return (
    <SplitWorkspace
      center={center}
      inspector={inspector}
      inspectorOpen={mobileOpen}
      inspectorTitle="Settings"
      onCloseInspector={() => setMobileOpen(false)}
    />
  );
}
