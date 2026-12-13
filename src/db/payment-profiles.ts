import { getDb } from "./client";
import { LOCAL_USER_ID, listContacts, listTransactions, migrate } from "./repository";
import { identityText, matchesPaymentProfile, validatePaymentRules, type BillPaymentLink, type PaymentProfile, type PaymentRule } from "../finance/payment-profiles";

type ProfileRecord = { id: number; bill_id: number; name: string; status: "confirmed" | "provisional"; is_active: number; rules_json: string };

export function listPaymentProfiles(): PaymentProfile[] {
  migrate();
  return (getDb().prepare("SELECT id,bill_id,name,status,is_active,rules_json FROM payment_profiles WHERE user_id=? ORDER BY name,id").all(LOCAL_USER_ID) as ProfileRecord[])
    .map((r) => ({ id: r.id, billId: r.bill_id, name: r.name, status: r.status, isActive: r.is_active === 1, rules: validatePaymentRules(JSON.parse(r.rules_json)) }));
}

export function savePaymentProfile(input: { id?: number; billId: number; name: string; status: "confirmed" | "provisional"; rules: PaymentRule[] }): number {
  migrate();
  const db = getDb();
  if (!Number.isSafeInteger(input.billId) || !db.prepare("SELECT 1 FROM bills WHERE id=? AND user_id=?").get(input.billId, LOCAL_USER_ID)) throw new Error("Bill not found.");
  if (!input.name.trim() || input.name.trim().length > 120 || !["confirmed", "provisional"].includes(input.status)) throw new Error("Invalid profile.");
  const rules = validatePaymentRules(input.rules);
  const own = new Set(listContacts().filter((c) => c.isOwn).map((c) => c.last4));
  for (const rule of rules) {
    if (!db.prepare("SELECT 1 FROM currencies WHERE code=?").get(rule.currencyCode)) throw new Error("Currency not found.");
    if (rule.kind === "transfer" && own.has(rule.value)) throw new Error("Own destination.");
  }
  // Overlapping recipients can legitimately serve multiple bills; preview flags the ambiguity and linking refuses it.
  const now = new Date().toISOString();
  if (input.id !== undefined) {
    const previous = db.prepare("SELECT bill_id FROM payment_profiles WHERE id=? AND user_id=? AND is_active=1").get(input.id, LOCAL_USER_ID) as { bill_id: number } | undefined;
    if (!previous) throw new Error("Profile not found.");
    if (previous.bill_id !== input.billId && db.prepare("SELECT 1 FROM bill_payment_links WHERE profile_id=?").get(input.id)) throw new Error("Unlink payments before changing bill.");
    db.prepare("UPDATE payment_profiles SET bill_id=?,name=?,status=?,rules_json=?,updated_at=? WHERE id=? AND user_id=?")
      .run(input.billId, input.name.trim(), input.status, JSON.stringify(rules), now, input.id, LOCAL_USER_ID);
    return input.id;
  }
  return Number(db.prepare("INSERT INTO payment_profiles(user_id,bill_id,name,status,rules_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?)")
    .run(LOCAL_USER_ID, input.billId, input.name.trim(), input.status, JSON.stringify(rules), now, now).lastInsertRowid);
}

export function archivePaymentProfile(id: number): void {
  migrate();
  const result = getDb().prepare("UPDATE payment_profiles SET is_active=0,updated_at=? WHERE id=? AND user_id=?").run(new Date().toISOString(), id, LOCAL_USER_ID);
  if (result.changes !== 1) throw new Error("Profile not found.");
}

export function restorePaymentProfile(id: number): void {
  const profile = listPaymentProfiles().find((p) => p.id === id);
  if (!profile) throw new Error("Profile not found.");
  const own = new Set(listContacts().filter((c) => c.isOwn).map((c) => c.last4));
  if (profile.rules.some((r) => r.kind === "transfer" && own.has(r.value))) throw new Error("Own destination.");
  getDb().prepare("UPDATE payment_profiles SET is_active=1,updated_at=? WHERE id=? AND user_id=?").run(new Date().toISOString(), id, LOCAL_USER_ID);
}

export type BillReceiptLink = { billId: number; month: string; transactionId: number; linkedAt: string };

export function listBillPaymentLinks(): BillPaymentLink[] {
  migrate();
  return (getDb().prepare("SELECT l.bill_id,l.month,l.transaction_id,l.profile_id FROM bill_payment_links l JOIN bills b ON b.id=l.bill_id WHERE b.user_id=?").all(LOCAL_USER_ID) as Array<{bill_id:number;month:string;transaction_id:number;profile_id:number}>)
    .map((r) => ({ billId:r.bill_id, month:r.month, transactionId:r.transaction_id, profileId:r.profile_id }));
}

export function listBillReceiptLinks(): BillReceiptLink[] {
  migrate();
  return (getDb().prepare("SELECT l.bill_id,l.month,l.transaction_id,l.linked_at FROM bill_receipt_links l JOIN bills b ON b.id=l.bill_id WHERE b.user_id=?").all(LOCAL_USER_ID) as Array<{bill_id:number;month:string;transaction_id:number;linked_at:string}>)
    .map((r) => ({ billId:r.bill_id, month:r.month, transactionId:r.transaction_id, linkedAt:r.linked_at }));
}

/** Explicit allocation only. Recognition does not affect amounts, transaction review status, or accounting. */
export function linkBillPayment(input: { profileId: number; transactionId: number; month: string }): void {
  migrate();
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(input.month)) throw new Error("Invalid month.");
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const profiles = listPaymentProfiles();
    const profile = profiles.find((p) => p.id === input.profileId && p.isActive && p.status === "confirmed");
    const txn = listTransactions(Number.MAX_SAFE_INTEGER).find((t) => t.id === input.transactionId);
    const own = new Set(listContacts().filter((c) => c.isOwn).map((c) => c.last4));
    if (!profile || !txn || !matchesPaymentProfile(profile, txn, own)) throw new Error("Payment no longer matches.");
    if (profiles.some((p) => p.billId !== profile.billId && matchesPaymentProfile(p, txn, own))) throw new Error("Ambiguous bill.");
    const previous = db.prepare("SELECT transaction_id FROM bill_payment_links WHERE bill_id=? AND month=?").get(profile.billId, input.month) as {transaction_id:number} | undefined;
    if (previous && previous.transaction_id !== txn.id) throw new Error("Unlink the existing payment first.");
    const existingReceiptForBill = db.prepare("SELECT transaction_id FROM bill_receipt_links WHERE bill_id=? AND month=?").get(profile.billId, input.month) as {transaction_id:number} | undefined;
    if (existingReceiptForBill) throw new Error("Unlink the existing payment first.");
    const existingReceiptForTxn = db.prepare("SELECT bill_id FROM bill_receipt_links WHERE transaction_id=?").get(txn.id) as {bill_id:number} | undefined;
    if (existingReceiptForTxn) throw new Error("Payment is already linked to a bill.");
    const now = new Date().toISOString();
    db.prepare("INSERT INTO bill_payments(bill_id,month,paid_at) VALUES(?,?,?) ON CONFLICT(bill_id,month) DO NOTHING").run(profile.billId, input.month, now);
    db.prepare("INSERT INTO bill_payment_links(bill_id,month,transaction_id,profile_id,linked_at) VALUES(?,?,?,?,?) ON CONFLICT(bill_id,month) DO NOTHING").run(profile.billId, input.month, txn.id, profile.id, now);
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}

export function unlinkBillPayment(billId: number, month: string): void {
  migrate();
  const db = getDb();
  if (!db.prepare("SELECT 1 FROM bills WHERE id=? AND user_id=?").get(billId, LOCAL_USER_ID)) throw new Error("Bill not found.");
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("DELETE FROM bill_payment_links WHERE bill_id=? AND month=?").run(billId, month);
    db.prepare("DELETE FROM bill_receipt_links WHERE bill_id=? AND month=?").run(billId, month);
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}

/** Converts the reviewed private draft to ordinary database rows. No personal seed values ship in source. */
export function importReviewedProfiles(draft: { profiles: Array<{ service: string; billId: number; last4?: string; banks?: string[]; descriptions?: string[]; currency: string; uncertainPurpose?: boolean }> }): number[] {
  if (!draft || !Array.isArray(draft.profiles) || draft.profiles.length > 50) throw new Error("Invalid draft.");
  migrate();
  // Validate every entry before applying anything; savePaymentProfile also checks owner and own-account rules.
  const entries = draft.profiles.map((p) => ({ billId: p.billId, name: p.service, status: p.uncertainPurpose ? "provisional" as const : "confirmed" as const,
    rules: validatePaymentRules(p.last4 ? (p.banks ?? []).map((bank) => ({kind:"transfer",value:p.last4!,bank,currencyCode:p.currency})) : (p.descriptions ?? []).map((value) => ({kind:"merchant",value,bank:"",currencyCode:p.currency}))) }));
  const db = getDb();
  // Snapshot the pre-existing identities: retries are no-ops, including profiles later edited or archived by the user.
  db.exec("BEGIN IMMEDIATE");
  try {
    const marker = "payment_profiles_reviewed_import_v1";
    if (db.prepare("SELECT 1 FROM schema_migrations WHERE name=?").get(marker)) { db.exec("COMMIT"); return []; }
    const ids = entries.map((p) => {
      const existing = listPaymentProfiles().find((e) => e.billId === p.billId && identityText(e.name) === identityText(p.name));
      if (existing) {
        const canonical = (rules: PaymentRule[]) => rules.map((r) => JSON.stringify([r.kind, identityText(r.value), identityText(r.bank), r.currencyCode])).sort().join("\n");
        if (existing.status !== p.status || canonical(existing.rules) !== canonical(p.rules)) throw new Error("Reviewed profile conflicts with an existing name. Resolve the conflict in Bills before importing.");
      }
      return existing?.id ?? savePaymentProfile(p);
    });
    db.prepare("INSERT INTO schema_migrations(name,applied_at) VALUES(?,?)").run(marker,new Date().toISOString());
    db.exec("COMMIT"); return ids;
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}
