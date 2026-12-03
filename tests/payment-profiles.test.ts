/* eslint-disable security/detect-non-literal-fs-filename -- Test-only temporary SQLite files in os.tmpdir(). */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { RedirectSignal } = vi.hoisted(() => ({ RedirectSignal: class extends Error { constructor(public url: string) { super("redirect"); } } }));
vi.mock("next/navigation", () => ({ redirect: (url: string) => { throw new RedirectSignal(url); } }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/src/auth/session", () => ({ getCurrentSession: vi.fn() }));
import { getCurrentSession } from "@/src/auth/session";
import { archivePaymentProfileAction, linkBillPaymentAction, restorePaymentProfileAction, savePaymentProfileAction, unlinkBillPaymentAction } from "@/src/actions/payment-profiles";
import { closeDb, getDb } from "@/src/db/client";
import { archivePaymentProfile, importReviewedProfiles, linkBillPayment, listBillPaymentLinks, listPaymentProfiles, restorePaymentProfile, savePaymentProfile, unlinkBillPayment } from "@/src/db/payment-profiles";
import { archiveBill, insertImportedTransaction, listBillPayments, listTransactions, migrate, reviewImportedTransaction, saveContactForTransaction, setBillPaid, upsertBill } from "@/src/db/repository";
import { matchesPaymentProfile, type PaymentRule } from "@/src/finance/payment-profiles";

let dbPath: string;
const rules: PaymentRule[] = [{kind:"transfer",value:"1234",bank:"Example Bank",currencyCode:"UYU"}];
function bill(name = "Rent") { return upsertBill({ name, amountMinor:10000,currencyCode:"UYU",dueDay:5 }); }
function txn(values: Partial<Parameters<typeof insertImportedTransaction>[0]> = {}) {
  insertImportedTransaction({txnDate:"2026-11-02T12:00:00Z",description:"Transfer",currencyCode:"UYU",amountMinor:10000,kind:"transfer_out",counterpartyBank:"Example Bank",counterpartyLast4:"1234",source:"itau_email",messageId:crypto.randomUUID(),...values});
  return listTransactions().find((t) => t.messageId === values.messageId) ?? listTransactions().reduce((a,b) => a.id>b.id?a:b);
}
function profile(billId: number, changes: Partial<Parameters<typeof savePaymentProfile>[0]> = {}) { return savePaymentProfile({billId,name:"Rent recipient",status:"confirmed",rules,...changes}); }
beforeEach(() => {
  dbPath=path.join(os.tmpdir(),`payment-profile-${crypto.randomUUID()}.sqlite`);process.env.DATABASE_PATH=dbPath;closeDb();migrate();
  vi.mocked(getCurrentSession).mockResolvedValue({userId:"test-user",username:"tester"});
});
afterEach(() => {vi.clearAllMocks();closeDb();for(const suffix of ["","-wal","-shm"]) fs.rmSync(dbPath+suffix,{force:true});delete process.env.DATABASE_PATH;});

describe("payment identity and allocations", () => {
  it("requires the destination, explicit bank alias and currency, independently of amount", () => {
    const id=profile(bill()); const p=listPaymentProfiles().find((p)=>p.id===id)!;
    const t=txn();expect(matchesPaymentProfile(p,{...t,amountMinor:50000},new Set())).toBe(true);
    expect(matchesPaymentProfile(p,{...t,counterpartyBank:"Other bank"},new Set())).toBe(false);
    expect(matchesPaymentProfile(p,{...t,currencyCode:"USD"},new Set())).toBe(false);
    expect(matchesPaymentProfile(p,{...t,counterpartyLast4:"4321"},new Set())).toBe(false);
    for(const change of [{kind:"transfer_in" as const},{status:"discarded" as const},{isRefund:true},{amountMinor:0}]) expect(matchesPaymentProfile(p,{...t,...change},new Set())).toBe(false);
    expect(matchesPaymentProfile(p,t,new Set(["1234"]))).toBe(false);
  });
  it("uses exact merchant descriptors, ignores the owner's card and excludes generic collection networks", () => {
    profile(bill(),{rules:[{kind:"merchant",value:"Example Insurance",bank:"",currencyCode:"UYU"}]});
    const p=listPaymentProfiles()[0];const t=txn({kind:"purchase",description:" EXAMPLE  INSURANCE ",cardLast4:"9999"});
    expect(matchesPaymentProfile(p,t,new Set())).toBe(true);
    expect(matchesPaymentProfile(p,{...t,description:"Example Insurance Other"},new Set())).toBe(false);
    expect(matchesPaymentProfile(p,{...t,isBillPayment:true},new Set())).toBe(false);
  });
  it("links explicitly, keeps money and prior manual paid timestamp unchanged, and cascades on unpay", () => {
    const bid=bill();const pid=profile(bid);const t=txn();setBillPaid(bid,"2026-11",true);
    const paid=listBillPayments("2026-11")[0].paidAt;const before=listTransactions();
    linkBillPayment({profileId:pid,transactionId:t.id,month:"2026-11"});
    linkBillPayment({profileId:pid,transactionId:t.id,month:"2026-11"});
    expect(listBillPaymentLinks()).toEqual([{billId:bid,profileId:pid,transactionId:t.id,month:"2026-11"}]);
    expect(listTransactions()).toEqual(before);expect(listBillPayments("2026-11")[0].paidAt).toBe(paid);
    unlinkBillPayment(bid,"2026-11");expect(listBillPaymentLinks()).toEqual([]);expect(listBillPayments("2026-11")).toHaveLength(1);
    linkBillPayment({profileId:pid,transactionId:t.id,month:"2026-11"});setBillPaid(bid,"2026-11",false);expect(listBillPaymentLinks()).toEqual([]);
  });
  it("allows explicit allocation to another period but refuses reusing the transaction", () => {
    const bid=bill();const pid=profile(bid);const t=txn();
    linkBillPayment({profileId:pid,transactionId:t.id,month:"2026-10"});
    expect(()=>linkBillPayment({profileId:pid,transactionId:t.id,month:"2026-11"})).toThrow();
    expect(listBillPayments("2026-11")).toEqual([]);
    expect(()=>linkBillPayment({profileId:pid,transactionId:t.id,month:"2026-99"})).toThrow();
  });
  it("rejects provisional and ambiguous matches, discarded notices, refunds and newly named own accounts", () => {
    const bid=bill();const pid=profile(bid,{status:"provisional"});const t=txn();
    const link=()=>linkBillPayment({profileId:pid,transactionId:t.id,month:"2026-11"});
    expect(link).toThrow();savePaymentProfile({id:pid,billId:bid,name:"X",status:"confirmed",rules});
    const other=profile(bill("Other"),{status:"provisional"});expect(link).toThrow();archivePaymentProfile(other);
    reviewImportedTransaction(t.id,"discarded");expect(link).toThrow();
    reviewImportedTransaction(t.id,"confirmed");getDb().prepare("UPDATE transactions SET is_refund=1 WHERE id=?").run(t.id);expect(link).toThrow();
    getDb().prepare("UPDATE transactions SET is_refund=0 WHERE id=?").run(t.id);saveContactForTransaction(t.id,"Own account",true);expect(link).toThrow();
    expect(()=>profile(bid)).toThrow();expect(listBillPayments("2026-11")).toEqual([]);
  });
  it("refuses replacing a bill month's link and changing a linked profile's bill; archive is reversible", () => {
    const bid=bill();const pid=profile(bid);const t=txn();const second=txn({amountMinor:20000});
    linkBillPayment({profileId:pid,transactionId:t.id,month:"2026-11"});
    expect(()=>linkBillPayment({profileId:pid,transactionId:second.id,month:"2026-11"})).toThrow();
    expect(()=>savePaymentProfile({id:pid,billId:bill("New"),name:"X",status:"confirmed",rules})).toThrow();
    archivePaymentProfile(pid);expect(listBillPaymentLinks()).toHaveLength(1);expect(()=>linkBillPayment({profileId:pid,transactionId:second.id,month:"2026-12"})).toThrow();
    restorePaymentProfile(pid);expect(listPaymentProfiles()[0].isActive).toBe(true);
  });
  it("validates rules and ownership instead of trusting posted IDs", () => {
    const bid=bill();const pid=profile(bid);const t=txn();
    for(const bad of [[],[...rules,...rules],[{...rules[0],value:"123456"}],[{...rules[0],bank:""}],[{...rules[0],currencyCode:"XXX"}]]) expect(()=>profile(bid,{rules:bad})).toThrow();
    getDb().prepare("INSERT INTO users(id,email,display_name,created_at) VALUES('other','other@example.test','Other','t')").run();
    getDb().prepare("UPDATE transactions SET user_id='other' WHERE id=?").run(t.id);
    expect(()=>linkBillPayment({profileId:pid,transactionId:t.id,month:"2026-11"})).toThrow();
    getDb().prepare("UPDATE bills SET user_id='other' WHERE id=?").run(bid);
    expect(()=>profile(bid)).toThrow();expect(()=>unlinkBillPayment(bid,"2026-11")).toThrow();
    getDb().prepare("UPDATE payment_profiles SET user_id='other' WHERE id=?").run(pid);
    expect(()=>archivePaymentProfile(pid)).toThrow();expect(()=>savePaymentProfile({id:pid,billId:bill("Owned"),name:"X",status:"confirmed",rules})).toThrow();
  });
  it("imports the private reviewed draft atomically, once, preserving archived bills and manual paid states", () => {
    const bid=bill();archiveBill(bid);setBillPaid(bid,"2026-11",true);
    const entry={service:"Rent",billId:bid,last4:"1234",banks:["Example Bank","Example Bank Alias"],currency:"UYU"};
    expect(()=>importReviewedProfiles({profiles:[entry,{...entry,billId:99999}]})).toThrow();expect(listPaymentProfiles()).toEqual([]);
    expect(importReviewedProfiles({profiles:[entry]})).toHaveLength(1);
    const p=listPaymentProfiles()[0];expect(p.rules).toHaveLength(2);
    savePaymentProfile({...p,name:"Edited"});expect(importReviewedProfiles({profiles:[entry]})).toEqual([]);expect(listPaymentProfiles()[0].name).toBe("Edited");
    expect(listBillPayments("2026-11")).toHaveLength(1);expect(getDb().prepare("SELECT is_active FROM bills WHERE id=?").get(bid)).toEqual({is_active:0});
  });
  it("rolls back conflicting draft names instead of silently losing reviewed rules or marking success", () => {
    const bid=bill();const pid=profile(bid,{name:"Rent",status:"provisional"});
    const entry={service:"Rent",billId:bid,last4:"1234",banks:["Example Bank"],currency:"UYU"};
    expect(()=>importReviewedProfiles({profiles:[entry]})).toThrow("conflicts");
    expect(listPaymentProfiles()[0].status).toBe("provisional");
    expect(getDb().prepare("SELECT 1 FROM schema_migrations WHERE name='payment_profiles_reviewed_import_v1'").get()).toBeUndefined();
    savePaymentProfile({id:pid,billId:bid,name:"Rent",status:"confirmed",rules});
    expect(()=>importReviewedProfiles({profiles:[entry,{...entry,last4:"9999"}]})).toThrow("conflicts");
    expect(listPaymentProfiles()).toHaveLength(1);
    expect(importReviewedProfiles({profiles:[entry]})).toEqual([pid]);
  });
});

describe("profile server actions", () => {
  const form=(fields:Record<string,string|number>)=>{const f=new FormData();for(const [k,v] of Object.entries(fields))f.set(k,String(v));return f;};
  const url=async(p:Promise<unknown>)=>{try{await p;throw Error("No redirect");}catch(e){if(e instanceof RedirectSignal)return e.url;throw e;}};
  it("requires a session for every mutation", async()=>{
    vi.mocked(getCurrentSession).mockResolvedValue(null);
    for(const action of [savePaymentProfileAction,archivePaymentProfileAction,restorePaymentProfileAction,linkBillPaymentAction,unlinkBillPaymentAction])expect(await url(action(form({})))).toBe("/login");
    expect(listPaymentProfiles()).toEqual([]);
  });
  it("saves rules, ignores posted accounting values and returns fixed errors", async()=>{
    const bid=bill();const fields={month:"2026-11",billId:bid,name:"Profile",status:"confirmed","kind-0":"transfer","value-0":"1234","bank-0":"Example Bank","currency-0":"UYU"};
    expect(await url(savePaymentProfileAction(form(fields)))).toBe("/bills?month=2026-11#payment-profiles");
    expect(listPaymentProfiles()).toHaveLength(1);
    expect(await url(savePaymentProfileAction(form({...fields,"bank-0":""})))).toBe("/bills?month=2026-11&error=invalid-payment-profile#payment-profiles");
    const p=listPaymentProfiles()[0];const t=txn();
    expect(await url(linkBillPaymentAction(form({month:"2026-11",profileId:p.id,transactionId:t.id,amountMinor:999,billId:999})))).toBe("/bills?month=2026-11#payment-profiles");
    expect(listBillPaymentLinks()[0].billId).toBe(bid);expect(listTransactions()[0].amountMinor).toBe(10000);
  });
});
