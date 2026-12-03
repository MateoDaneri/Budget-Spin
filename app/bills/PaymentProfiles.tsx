import { archivePaymentProfileAction, linkBillPaymentAction, restorePaymentProfileAction, savePaymentProfileAction, unlinkBillPaymentAction } from "@/src/actions/payment-profiles";
import type { Contact, Currency, Transaction } from "@/src/db/repository";
import type { Bill } from "@/src/finance/bills";
import { matchesPaymentProfile, type BillPaymentLink, type PaymentProfile } from "@/src/finance/payment-profiles";
import { formatMoney } from "@/src/finance/money";

type Props = { bills: Bill[]; profiles: PaymentProfile[]; transactions: Transaction[]; contacts: Contact[]; currencies: Currency[]; links: BillPaymentLink[]; month: string };

export function PaymentProfiles(props: Props) {
  const { bills, profiles, transactions, contacts, currencies, links, month } = props;
  const own = new Set(contacts.filter((c) => c.isOwn).map((c) => c.last4));
  const active = profiles.filter((p) => p.isActive);
  const inactive = profiles.filter((p) => !p.isActive);
  return <section className="panel payment-profiles" id="payment-profiles" aria-labelledby="payment-profiles-title">
    <div className="panel-header"><div><h2 id="payment-profiles-title">Payment profiles</h2><p className="muted">Recognize a service, then choose the payment for a bill. Linking marks that bill month paid.</p></div><span className="profile-count">{active.length} active</span></div>
    {active.length === 0 && <p className="muted">Add a profile with an exact merchant descriptor or a transfer destination.</p>}
    <div className="profile-list">{active.map((profile) => {
      const bill = bills.find((b) => b.id === profile.billId)!;
      const matches = transactions.filter((t) => t.txnDate.startsWith(month) && matchesPaymentProfile(profile, t, own));
      const historyCount = transactions.filter((t) => matchesPaymentProfile(profile, t, own)).length;
      return <article className="profile-item" key={profile.id} aria-labelledby={`profile-${profile.id}`}>
        <header className="profile-heading"><div><h3 id={`profile-${profile.id}`}>{profile.name}</h3><p className="muted">Bill: {bill.name}{bill.isActive ? "" : " · archived"}</p></div><span className="profile-state" data-provisional={profile.status === "provisional"}>{profile.status === "confirmed" ? "Confirmed" : "Provisional"}</span></header>
        <ul className="profile-rules">{profile.rules.map((rule, i) => <li key={i}>{rule.kind === "transfer" ? `${rule.bank} · destination …${rule.value}` : rule.value}<span>{rule.currencyCode}</span></li>)}</ul>
        {profile.status === "provisional" && <p className="muted">Review what these charges pay for before confirming this profile.</p>}
        <details className="profile-matches"><summary>{matches.length} matching payments this month · {historyCount} in history</summary>
          {matches.length === 0 ? <p className="muted">No matching payment for {month}. Use the month selector to review another period.</p> : <ul className="profile-payments">{matches.map((txn) => {
            const assigned = links.find((l) => l.transactionId === txn.id);
            const ambiguous = active.some((p) => p.billId !== bill.id && matchesPaymentProfile(p, txn, own));
            const currency = currencies.find((c) => c.code === txn.currencyCode)!;
            return <li key={txn.id}><div><strong>{txn.currencyCode} {formatMoney(txn.amountMinor, currency)}</strong><div className="muted"><time dateTime={txn.txnDate}>{txn.txnDate.slice(0, 10)}</time> · {txn.description} · {txn.status === "pending" ? "notice pending review" : "reviewed"}</div></div>
              {assigned ? <span className="profile-assignment">Linked to {bills.find((b) => b.id === assigned.billId)?.name} · {assigned.month}</span>
                : profile.status === "provisional" ? <span className="muted">Confirm profile first</span>
                  : ambiguous ? <span className="muted">Matches multiple bills. Edit the rules first.</span>
                    : <form action={linkBillPaymentAction}><input type="hidden" name="profileId" value={profile.id}/><input type="hidden" name="transactionId" value={txn.id}/><label className="field" htmlFor={`allocate-${profile.id}-${txn.id}`}>Bill month<input id={`allocate-${profile.id}-${txn.id}`} type="month" name="month" defaultValue={month} required/></label><button className="button button-secondary" type="submit" aria-label={`Link payment ${txn.id} to ${bill.name}`}>Link payment</button></form>}
            </li>;
          })}</ul>}
        </details>
        <details className="profile-edit"><summary>Edit profile</summary><form action={savePaymentProfileAction} className="form-grid"><input type="hidden" name="month" value={month}/><input type="hidden" name="id" value={profile.id}/><ProfileFields bills={bills} currencies={currencies} profile={profile}/><div className="profile-actions span-2"><button className="button" type="submit">Save profile</button><button className="button button-secondary" type="submit" formAction={archivePaymentProfileAction} formNoValidate>Deactivate profile</button></div></form></details>
      </article>;
    })}</div>
    {links.some((l) => l.month === month) && <div className="profile-link-history"><h3>Linked payments · {month}</h3><ul className="profile-payments">{links.filter((l) => l.month === month).map((l) => {
      const txn = transactions.find((t) => t.id === l.transactionId);
      return <li key={l.billId}><div><strong>{bills.find((b) => b.id === l.billId)?.name}</strong><div className="muted">Payment #{l.transactionId}{txn ? ` · ${txn.txnDate.slice(0,10)} · ${txn.description}` : ""}{txn?.status === "discarded" ? " · discarded since linking; review this bill" : ""}</div></div><form action={unlinkBillPaymentAction}><input type="hidden" name="billId" value={l.billId}/><input type="hidden" name="month" value={month}/><button className="link-button" type="submit">Unlink payment</button></form></li>;
    })}</ul><p className="muted">Unlinking keeps the paid checkbox. Unchecking the bill also removes its payment link.</p></div>}
    <details className="profile-create"><summary className="button button-secondary">Add payment profile</summary><form action={savePaymentProfileAction} className="form-grid"><input type="hidden" name="month" value={month}/><ProfileFields bills={bills} currencies={currencies}/><button className="button" type="submit" disabled={!bills.length}>Add profile</button></form></details>
    {inactive.length > 0 && <details className="profile-inactive"><summary>{inactive.length} inactive profiles</summary><ul className="profile-payments">{inactive.map((p) => <li key={p.id}><span>{p.name}</span><form action={restorePaymentProfileAction}><input type="hidden" name="id" value={p.id}/><input type="hidden" name="month" value={month}/><button className="link-button" type="submit">Reactivate</button></form></li>)}</ul></details>}
  </section>;
}

function ProfileFields({ bills, currencies, profile }: { bills: Bill[]; currencies: Currency[]; profile?: PaymentProfile }) {
  const prefix = `payment-profile-${profile?.id ?? "new"}`;
  const slots = Math.min(8, (profile?.rules.length ?? 0) + 2);
  return <>
    <div className="field"><label htmlFor={`${prefix}-name`}>Profile name</label><input id={`${prefix}-name`} name="name" maxLength={120} defaultValue={profile?.name ?? ""} required/></div>
    <div className="field"><label htmlFor={`${prefix}-bill`}>Bill</label><select id={`${prefix}-bill`} name="billId" defaultValue={profile?.billId ?? bills.find((b) => b.isActive)?.id} required>{bills.map((bill) => <option value={bill.id} key={bill.id}>{bill.name}{bill.isActive ? "" : " (archived)"}</option>)}</select></div>
    <div className="field span-2"><label htmlFor={`${prefix}-status`}>Recognition status</label><select id={`${prefix}-status`} name="status" defaultValue={profile?.status ?? "provisional"}><option value="provisional">Provisional: service or purpose needs review</option><option value="confirmed">Confirmed: this recipient pays this bill</option></select></div>
    <p className="muted span-2">Each rule is an alternative. Use exact merchant text, or the destination bank and last digits. Your own card number and the collection network do not identify a service. Clear a rule&apos;s value and bank to remove it.</p>
    {Array.from({ length: slots }, (_, i) => {
      const rule = profile?.rules[i];
      return <fieldset className="profile-rule-fields span-2" key={i}><legend>Rule {i + 1}{i >= (profile?.rules.length ?? 1) ? " · optional" : ""}</legend>
        <div className="field"><label htmlFor={`${prefix}-kind-${i}`}>Match by</label><select id={`${prefix}-kind-${i}`} name={`kind-${i}`} defaultValue={rule?.kind ?? "merchant"}><option value="merchant">Merchant descriptor</option><option value="transfer">Transfer destination</option></select></div>
        <div className="field"><label htmlFor={`${prefix}-value-${i}`}>Descriptor or destination&apos;s last digits</label><input id={`${prefix}-value-${i}`} name={`value-${i}`} maxLength={120} defaultValue={rule?.value ?? ""}/></div>
        <div className="field"><label htmlFor={`${prefix}-bank-${i}`}>Bank · transfers only</label><input id={`${prefix}-bank-${i}`} name={`bank-${i}`} maxLength={60} defaultValue={rule?.bank ?? ""}/></div>
        <div className="field"><label htmlFor={`${prefix}-currency-${i}`}>Currency</label><select id={`${prefix}-currency-${i}`} name={`currency-${i}`} defaultValue={rule?.currencyCode ?? currencies.find((c) => c.isBase)?.code}>{currencies.map((c) => <option key={c.code} value={c.code}>{c.code}</option>)}</select></div>
      </fieldset>;
    })}
  </>;
}
