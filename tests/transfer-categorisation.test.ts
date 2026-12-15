import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDb, getDb } from "@/src/db/client";
import {
  insertImportedTransaction,
  listCategories,
  listTransactions,
  migrate,
  reviewImportedTransaction,
  saveContactForTransaction,
  setTransactionCategory
} from "@/src/db/repository";
import { confirmSettlementLink, saveSplitwiseSnapshot } from "@/src/splitwise/store";

let dbPath: string;
let counter = 0;

beforeEach(() => {
  dbPath = path.join(os.tmpdir(), `transfer-cat-${crypto.randomUUID()}.sqlite`);
  process.env.DATABASE_PATH = dbPath;
  closeDb();
  migrate();
});

afterEach(() => {
  closeDb();
  for (const suffix of ["", "-shm", "-wal"]) fs.rmSync(dbPath + suffix, { force: true });
  delete process.env.DATABASE_PATH;
});

function categoryId(name: string): number {
  const cat = listCategories("expense").find((c) => c.name === name);
  if (!cat) throw new Error(`Missing category ${name}`);
  return cat.id;
}

function insertTransfer(overrides: {
  kind?: "transfer_out" | "transfer_in";
  description?: string;
  counterpartyLast4?: string | null;
  amountMinor?: number;
  txnDate?: string;
} = {}): number {
  const messageId = `<xfer-${++counter}@example.test>`;
  insertImportedTransaction({
    txnDate: overrides.txnDate ?? "2026-11-10T12:00:00.000Z",
    description: overrides.description ?? "Transferencia enviada",
    currencyCode: "UYU",
    amountMinor: overrides.amountMinor ?? 50000,
    kind: overrides.kind ?? "transfer_out",
    counterpartyBank: "BROU",
    counterpartyLast4: overrides.counterpartyLast4 === undefined ? "4321" : overrides.counterpartyLast4,
    source: "itau_email",
    messageId
  });
  const row = listTransactions().find((t) => t.messageId === messageId);
  if (!row) throw new Error("Failed to insert transfer");
  return row.id;
}

function categoryOf(id: number): number | null {
  return listTransactions().find((t) => t.id === id)?.categoryId ?? null;
}

function ruleKeys(): string[] {
  return (
    getDb().prepare("SELECT description_key FROM import_category_rules ORDER BY description_key").all() as Array<{
      description_key: string;
    }>
  ).map((r) => r.description_key);
}

describe("outgoing transfer categorization and auto-apply by destination", () => {
  it("tags a transfer_out, saves \\ttransfer:<last4> (never generic description), and auto-applies to future transfers", () => {
    const first = insertTransfer({ counterpartyLast4: "4321" });
    expect(categoryOf(first)).toBeNull();

    const housing = categoryId("Housing");
    setTransactionCategory(first, housing);

    expect(categoryOf(first)).toBe(housing);
    expect(ruleKeys()).toEqual(["\ttransfer:4321"]);

    // Future transfer to the same destination auto-applies Housing
    const second = insertTransfer({ counterpartyLast4: "4321" });
    expect(categoryOf(second)).toBe(housing);

    // Future transfer to a different destination stays untagged (never falls back to Other)
    const otherDest = insertTransfer({ counterpartyLast4: "9876" });
    expect(categoryOf(otherDest)).toBeNull();
  });

  it("clears category_id and deletes \\ttransfer:<last4> when set to null", () => {
    const first = insertTransfer({ counterpartyLast4: "4321" });
    setTransactionCategory(first, categoryId("Housing"));
    expect(ruleKeys()).toEqual(["\ttransfer:4321"]);

    setTransactionCategory(first, null);
    expect(categoryOf(first)).toBeNull();
    expect(ruleKeys()).toEqual([]);

    const next = insertTransfer({ counterpartyLast4: "4321" });
    expect(categoryOf(next)).toBeNull();
  });

  it("rejects categorizing discarded transfers, own-account transfers, transfer_in, and settlement-linked transfers", () => {
    const food = categoryId("Food");

    const discarded = insertTransfer({ counterpartyLast4: "1111" });
    reviewImportedTransaction(discarded, "discarded");
    expect(() => setTransactionCategory(discarded, food)).toThrow();

    const ownTransfer = insertTransfer({ counterpartyLast4: "2222" });
    saveContactForTransaction(ownTransfer, "My Savings", true);
    expect(() => setTransactionCategory(ownTransfer, food)).toThrow();

    const incoming = insertTransfer({ kind: "transfer_in", counterpartyLast4: null });
    expect(() => setTransactionCategory(incoming, food)).toThrow();

    const settlementTransfer = insertTransfer({ counterpartyLast4: "3333", amountMinor: 10000 });
    saveSplitwiseSnapshot(77, [
      {
        id: 901,
        date: "2026-11-10T10:00:00Z",
        description: "Payment",
        currency: "UYU",
        total: "100.00",
        paid: "100.00",
        owed: "0.00",
        payment: true,
        deleted: false,
        counterpartyId: 55
      }
    ]);
    confirmSettlementLink(settlementTransfer, 901, "Alex");
    expect(() => setTransactionCategory(settlementTransfer, food)).toThrow();
  });

  it("clears existing transfer category and deletes \\ttransfer:<last4> when marked own account or linked as Splitwise settlement", () => {
    const housing = categoryId("Housing");

    // Own account cleanup
    const own1 = insertTransfer({ counterpartyLast4: "5555" });
    const own2 = insertTransfer({ counterpartyLast4: "5555" });
    setTransactionCategory(own1, housing);
    setTransactionCategory(own2, housing);
    expect(ruleKeys()).toContain("\ttransfer:5555");

    saveContactForTransaction(own1, "My Account", true);
    expect(categoryOf(own1)).toBeNull();
    expect(categoryOf(own2)).toBeNull();
    expect(ruleKeys()).not.toContain("\ttransfer:5555");

    // Settlement link cleanup
    const settleTxn = insertTransfer({ counterpartyLast4: "6666", amountMinor: 25000 });
    setTransactionCategory(settleTxn, housing);
    expect(categoryOf(settleTxn)).toBe(housing);
    expect(ruleKeys()).toContain("\ttransfer:6666");

    saveSplitwiseSnapshot(77, [
      {
        id: 902,
        date: "2026-11-10T10:00:00Z",
        description: "Payment",
        currency: "UYU",
        total: "250.00",
        paid: "250.00",
        owed: "0.00",
        payment: true,
        deleted: false,
        counterpartyId: 56
      }
    ]);
    confirmSettlementLink(settleTxn, 902, "Sam");
    expect(categoryOf(settleTxn)).toBeNull();
    expect(ruleKeys()).not.toContain("\ttransfer:6666");
  });
});
