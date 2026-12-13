import { deleteContactAction, makeRecurringAction, reviewTransactionAction, saveContactAction } from "@/src/actions/transactions";
import { getBaseCurrency, latestExpenseFxRate, latestItauIngestRun, listCategories, listContacts, listCurrencies, listRecurringMatchKeys, listTransactions, type Category, type Contact } from "@/src/db/repository";
import { recurringMatchKey } from "@/src/finance/recurring-match";
import { ImportCategory } from "@/app/components/ImportCategory";
import { formatMoney } from "@/src/finance/money";

export const dynamic = "force-dynamic";

type Props = { searchParams?: Promise<{ error?: string }> };

// Only fixed text is shown: the query value selects a message, it is never rendered itself.
const ERROR_MESSAGES: Record<string, string> = {
  "Invalid review decision.": "That review could not be applied. Please try again.",
  "Could not save the review.": "Could not save the review. Please try again.",
  "Invalid category.": "That category could not be applied. Please try again.",
  "Could not save category.": "Could not save the category. Please try again.",
  "Could not make recurring.": "Could not make it recurring. Check the name, category and FX rate.",
  "Already recurring.": "That merchant or transfer is already a recurring expense.",
  "Could not save contact.": "Could not save the contact. Check the name."
};
const GENERIC_ERROR = "Something went wrong. Please try again.";

// MEJ-002 observation mode: shown only; never changes review or totals. Legacy NULL and "pass" show nothing.
const SENDER_AUTH_LABELS: Record<string, string> = { fail: "Sender check failed", none: "Sender unverified" };

function errorMessage(code?: string) {
  if (!code) return null;
  return Object.hasOwn(ERROR_MESSAGES, code) ? ERROR_MESSAGES[code] : GENERIC_ERROR;
}

export default async function TransactionsPage({ searchParams }: Props) {
  const params = searchParams ? await searchParams : {};
  const transactions = listTransactions();
  const latestRun = latestItauIngestRun();
  const categories = listCategories("expense");
  const currencies = new Map(listCurrencies().map((currency) => [currency.code, currency]));
  const baseCode = getBaseCurrency().code;
  const recurringKeys = listRecurringMatchKeys();
  const contacts = new Map(listContacts().map((contact) => [contact.last4, contact]));
  const fxDefaults = new Map([...currencies.keys()].filter((code) => code !== baseCode).map((code) => [code, latestExpenseFxRate(code)]));
  const error = errorMessage(params.error);
  const unverified = transactions.filter((transaction) => transaction.status !== "discarded" && (transaction.senderAuth === "fail" || transaction.senderAuth === "none")).length;

  return (
    <>
      <section className="page-hero">
        <div>
          <span className="eyebrow">Imported activity</span>
          <h1>Transactions</h1>
        </div>
        {unverified > 0 ? <span className="status-pill status-warning">{unverified} unverified</span> : null}
      </section>
      {error ? <div className="alert" role="alert">{error}</div> : null}
      <section className="activity-overview" aria-label="Import overview">
        <div><span className="activity-icon" aria-hidden="true">↔</span><span><small>Import status</small><strong>{latestRun ? latestRun.status === "ok" ? "Last check completed" : "Last check failed" : "No checks yet"}</strong><small>{latestRun ? `${latestRun.finishedAt ?? "—"} · ${latestRun.inserted} imported` : "—"}</small></span></div>
        <div><span><small>Recent imports</small><strong>{transactions.length}</strong><small>Last 200</small></span></div>
      </section>
      <section className="panel activity-list">
        <div className="panel-header">
          <h2>Recent imports</h2>
        </div>
        {transactions.length === 0 ? <p className="muted">No imported transactions yet.</p> : (
          <>
          <div className="transaction-cards">
            {transactions.map((transaction) => {
              const currency = currencies.get(transaction.currencyCode);
              const formatted = currency ? formatMoney(transaction.amountMinor, currency) : `${transaction.currencyCode} ${transaction.amountMinor}`;
              const amount = transaction.isRefund ? `−${formatted}` : formatted;
              const kind = transaction.isRefund
                ? "Refund"
                : transaction.isBillPayment
                  ? "Itaú Pagos"
                  : transaction.source === "itau_receipt"
                    ? "Receipt"
                    : transaction.kind === "purchase"
                      ? "Purchase"
                      : transaction.kind === "transfer_out"
                        ? "Transfer sent"
                        : "Transfer received";
              const formattedDate = transaction.source === "itau_receipt"
                ? transaction.txnDate.slice(0, 10)
                : transaction.txnDate.replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
              return (
                <article
                  className="transaction-card"
                  data-sender-auth={transaction.senderAuth ?? undefined}
                  key={transaction.id}
                >
                  <div className="transaction-card-top">
                    <div>
                      <strong>{transaction.description}</strong>
                      <span>
                        {kind} · <time dateTime={transaction.txnDate}>{formattedDate}</time>
                        {cardLabel(transaction) ? <> · {cardLabel(transaction)}</> : null}
                        {transaction.counterpartyLast4 ? <> · {destinationLabel(transaction, contacts.get(transaction.counterpartyLast4))}</> : null}
                      </span>
                    </div>
                    <strong>{amount}</strong>
                  </div>
                  <div className="transaction-card-bottom">
                    {transaction.status === "discarded" ? <span className="status-pill status-muted">Discarded</span> : null}
                    {transaction.senderAuth && Object.hasOwn(SENDER_AUTH_LABELS, transaction.senderAuth) ? (
                      <span className={`status-pill ${transaction.senderAuth === "fail" ? "status-danger" : "status-warning"}`}>
                        {SENDER_AUTH_LABELS[transaction.senderAuth]}
                      </span>
                    ) : null}
                    {transaction.kind === "purchase" ? <ImportCategory source="transaction" id={transaction.id} categoryId={transaction.categoryId} categories={categories} /> : null}
                    <TransactionActions transaction={transaction} />
                    <ContactEditor transaction={transaction} contact={transaction.counterpartyLast4 ? contacts.get(transaction.counterpartyLast4) : undefined} />
                    <Recurring transaction={transaction} recurringKeys={recurringKeys} categories={categories} baseCode={baseCode} fxDefault={fxDefaults.get(transaction.currencyCode) ?? null} />
                  </div>
                </article>
              );
            })}
          </div>
          </>
        )}
      </section>
    </>
  );
}

function TransactionActions({ transaction }: { transaction: ReturnType<typeof listTransactions>[number] }) {
  return (
    <form action={reviewTransactionAction} className="inline-actions">
      <input type="hidden" name="id" value={transaction.id} />
      {transaction.status === "discarded"
        ? <button className="button button-secondary" type="submit" name="decision" value="confirmed" aria-label={`Restore ${transaction.description}`}>Restore</button>
        : <button className="button button-danger" type="submit" name="decision" value="discarded" aria-label={`Discard ${transaction.description}`}>Discard</button>}
    </form>
  );
}

/** "Credit ***5011", "Debit", or the card as before when the notice did not state the type. */
function cardLabel(transaction: { paymentMethod: "credit" | "debit" | null; cardNetwork: string | null; cardLast4: string | null }): string | null {
  const method = transaction.paymentMethod === "credit" ? "Credit" : transaction.paymentMethod === "debit" ? "Debit" : null;
  const name = method ?? transaction.cardNetwork ?? (transaction.cardLast4 ? "Card" : null);
  if (!name) return null;
  return transaction.cardLast4 ? `${name} ***${transaction.cardLast4}` : name;
}

/** "Recurring" when this merchant or transfer already backs a recurring expense; otherwise a compact form to make it one. */
function Recurring({ transaction, recurringKeys, categories, baseCode, fxDefault }: {
  transaction: ReturnType<typeof listTransactions>[number];
  recurringKeys: Set<string>;
  categories: Category[];
  baseCode: string;
  fxDefault: number | null;
}) {
  if (transaction.status === "discarded" || transaction.isRefund) return null;
  const key = recurringMatchKey(transaction);
  if (!key) return null;
  if (recurringKeys.has(key)) return <span className="status-pill status-muted">Recurring</span>;
  const prefix = `recurring-${transaction.id}`;
  const defaultCategory = categories.some((category) => category.id === transaction.categoryId) ? transaction.categoryId ?? undefined : categories.find((category) => category.name === "Other")?.id;
  return (
    <details className="recurring-make">
      <summary aria-label={`Make ${transaction.description} recurring`}>Make recurring</summary>
      <form action={makeRecurringAction} className="form-grid">
        <input type="hidden" name="id" value={transaction.id} />
        <div className="field span-2">
          <label htmlFor={`${prefix}-name`}>Name</label>
          <input id={`${prefix}-name`} name="name" maxLength={120} defaultValue={transaction.kind === "purchase" ? transaction.description : ""} placeholder="Parking" required />
        </div>
        <div className="field">
          <label htmlFor={`${prefix}-category`}>Category</label>
          <select id={`${prefix}-category`} name="categoryId" defaultValue={defaultCategory} required>
            {categories.map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}
          </select>
        </div>
        {transaction.currencyCode !== baseCode ? (
          <div className="field">
            <label htmlFor={`${prefix}-fx`}>FX to {baseCode}</label>
            <input id={`${prefix}-fx`} name="fxRateToBase" inputMode="decimal" defaultValue={fxDefault ?? ""} required />
          </div>
        ) : null}
        <button className="button" type="submit">Save monthly</button>
      </form>
    </details>
  );
}

/** A named destination shows its name ("own" for the owner's accounts); otherwise bank and last digits. */
function destinationLabel(transaction: { counterpartyBank: string | null; counterpartyLast4: string | null }, contact: Contact | undefined): string {
  if (contact) return contact.isOwn ? `${contact.name} (own)` : contact.name;
  return `${transaction.counterpartyBank ?? "Account"} ***${transaction.counterpartyLast4}`;
}

/** "Name" on transfers with a known destination: one compact form; removing a contact is in the same place. */
function ContactEditor({ transaction, contact }: { transaction: ReturnType<typeof listTransactions>[number]; contact: Contact | undefined }) {
  if (transaction.kind !== "transfer_out" || !transaction.counterpartyLast4) return null;
  const prefix = `contact-${transaction.id}`;
  return (
    <details className="recurring-make">
      <summary aria-label={`Name the destination ***${transaction.counterpartyLast4}`}>{contact ? "Edit name" : "Name"}</summary>
      <form action={saveContactAction} className="form-grid">
        <input type="hidden" name="id" value={transaction.id} />
        <div className="field span-2">
          <label htmlFor={`${prefix}-name`}>Name for ***{transaction.counterpartyLast4}</label>
          <input id={`${prefix}-name`} name="name" maxLength={80} defaultValue={contact?.name ?? ""} placeholder="Accountant" required />
        </div>
        <label className="field-check" htmlFor={`${prefix}-own`}>
          <input id={`${prefix}-own`} type="checkbox" name="isOwn" value="yes" defaultChecked={contact?.isOwn ?? false} /> My own account
        </label>
        <button className="button" type="submit">Save</button>
        {contact ? (
          <button className="button button-secondary" type="submit" formAction={deleteContactAction} formNoValidate name="contactId" value={contact.id}>Remove name</button>
        ) : null}
      </form>
    </details>
  );
}
