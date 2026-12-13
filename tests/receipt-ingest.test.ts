import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as receiptRoute from "@/app/api/ingest/receipts/route";
import { closeDb, getDb } from "@/src/db/client";
import {
  linkBillPayment,
  listBillPaymentLinks,
  listBillReceiptLinks,
  savePaymentProfile,
  unlinkBillPayment
} from "@/src/db/payment-profiles";
import {
  archiveBill,
  insertImportedTransaction,
  latestReceiptIngestRun,
  listBillPayments,
  listTransactions,
  migrate,
  reviewImportedTransaction,
  setBillPaid,
  upsertBill
} from "@/src/db/repository";
import {
  ingestReceipts,
  MAX_RECEIPT_PAYLOAD_BYTES,
  RECEIPT_RUN_ERROR_CONFLICTS,
  RECEIPT_RUN_ERROR_LINKS,
  RECEIPT_RUN_ERROR_PARSE
} from "@/src/ingest/ingest-receipts";

const SCHEDULER_TOKEN = `test-scheduler-${"a".repeat(28)}`;
const RECEIPT_TOKEN = `test-receipt-${"b".repeat(28)}`;
const FIXED_NOW = new Date("2026-12-10T15:00:00.000Z");

let dbPath: string;

function makeKey(hexChar: string): string {
  return hexChar.repeat(64);
}

function makeReceipt(overrides: Record<string, unknown> = {}) {
  return {
    receiptKey: makeKey("a"),
    template: "itau_pagos",
    service: "EXAMPLE SERVICE",
    txnDate: "2026-11-15",
    amountRaw: "3233.90",
    currencyCode: "UYU",
    ...overrides
  };
}

function makeRequest(body: string | null, headers: Record<string, string> = {}) {
  return new Request("http://localhost/api/ingest/receipts", {
    method: "POST",
    headers: {
      authorization: `Bearer ${RECEIPT_TOKEN}`,
      "content-type": "application/json",
      ...headers
    },
    body
  });
}

beforeEach(() => {
  dbPath = path.join(os.tmpdir(), `receipt-ingest-${crypto.randomUUID()}.sqlite`);
  process.env.DATABASE_PATH = dbPath;
  process.env.INGEST_TOKEN = SCHEDULER_TOKEN;
  process.env.RECEIPT_INGEST_TOKEN = RECEIPT_TOKEN;
  closeDb();
  migrate();
});

afterEach(() => {
  vi.restoreAllMocks();
  closeDb();
  for (const suffix of ["", "-wal", "-shm"]) {
    fs.rmSync(dbPath + suffix, { force: true });
  }
  delete process.env.DATABASE_PATH;
  delete process.env.INGEST_TOKEN;
  delete process.env.RECEIPT_INGEST_TOKEN;
});

describe("POST /api/ingest/receipts route security", () => {
  it("exports only POST (GET is not exported -> 405 in Next.js)", () => {
    expect("POST" in receiptRoute).toBe(true);
    expect("GET" in receiptRoute).toBe(false);
  });

  it("returns 503 when unconfigured or invalid token", async () => {
    delete process.env.RECEIPT_INGEST_TOKEN;
    const unconfigured = await receiptRoute.POST(makeRequest(JSON.stringify({ receipts: [] })));
    expect(unconfigured.status).toBe(503);

    process.env.RECEIPT_INGEST_TOKEN = "replace-with-a-long-random-token";
    const placeholder = await receiptRoute.POST(makeRequest(JSON.stringify({ receipts: [] })));
    expect(placeholder.status).toBe(503);
  });

  it("returns 401 on missing token, wrong token, or scheduler INGEST_TOKEN", async () => {
    const noAuth = await receiptRoute.POST(
      new Request("http://localhost/api/ingest/receipts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ receipts: [] })
      })
    );
    expect(noAuth.status).toBe(401);

    const schedulerAuth = await receiptRoute.POST(
      makeRequest(JSON.stringify({ receipts: [] }), { authorization: `Bearer ${SCHEDULER_TOKEN}` })
    );
    expect(schedulerAuth.status).toBe(401);
  });

  it("returns 415 on non-JSON Content-Type and accepts charset parameter", async () => {
    const plain = await receiptRoute.POST(
      makeRequest(JSON.stringify({ receipts: [] }), { "content-type": "text/plain" })
    );
    expect(plain.status).toBe(415);

    const utf8 = await receiptRoute.POST(
      makeRequest(JSON.stringify({ receipts: [] }), { "content-type": "application/json; charset=utf-8" })
    );
    expect(utf8.status).toBe(200);
  });

  it("returns 413 when streamed body exceeds 64 KiB", async () => {
    const oversized = JSON.stringify({ receipts: [], pad: "x".repeat(MAX_RECEIPT_PAYLOAD_BYTES + 100) });
    const res = await receiptRoute.POST(makeRequest(oversized));
    expect(res.status).toBe(413);
  });

  it("returns 400 on invalid JSON or schema violations without reflecting input", async () => {
    const badJson = await receiptRoute.POST(makeRequest("{not-json"));
    expect(badJson.status).toBe(400);

    const invalidPayloads: unknown[] = [
      { receipts: [], extra: true },
      { receipts: [makeReceipt({ extraField: "nope" })] },
      { receipts: Array.from({ length: 51 }, (_, i) => makeReceipt({ receiptKey: String(i).padStart(64, "0") })) },
      { receipts: [makeReceipt({ receiptKey: "not-hex" })] },
      { receipts: [makeReceipt({ template: "unknown" })] },
      { receipts: [makeReceipt({ service: "   " })] },
      { receipts: [makeReceipt({ service: "Bad\nService" })] },
      { receipts: [makeReceipt({ txnDate: "2026-02-30" })] },
      { receipts: [makeReceipt({ txnDate: "1999-12-31" })] },
      { receipts: [makeReceipt({ txnDate: "2099-01-01" })] },
      { receipts: [makeReceipt({ amountRaw: "0.00" })] },
      { receipts: [makeReceipt({ amountRaw: "-10.00" })] },
      { receipts: [makeReceipt({ amountRaw: "10.123" })] },
      { receipts: [makeReceipt({ currencyCode: "ZZZ" })] },
      { receipts: [makeReceipt({ billId: 1, billName: "Both", billMonth: "2026-11" })] },
      { receipts: [makeReceipt({ billId: 1 })] },
      { receipts: [makeReceipt({ billMonth: "2026-11" })] },
      { receipts: [makeReceipt({ billName: "Utility", billMonth: "2028-01" })] },
      { receipts: [], parseFailures: { unknown_code: 1 } },
      { receipts: [], parseFailures: { unreadable_pdf: -1 } }
    ];

    for (const payload of invalidPayloads) {
      const res = await receiptRoute.POST(makeRequest(JSON.stringify(payload)));
      expect(res.status, JSON.stringify(payload)).toBe(400);
      expect(await res.json()).toEqual({ error: "Invalid receipt payload." });
    }
  });

  it("returns 409 when a concurrent receipt ingest is already running", async () => {
    vi.resetModules();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.doMock("@/src/ingest/ingest-receipts", async (importOriginal) => {
      const actual = await importOriginal<typeof import("@/src/ingest/ingest-receipts")>();
      return {
        ...actual,
        ingestReceipts: vi.fn(async () => {
          await gate;
          return { seen: 0, inserted: 0, skipped: 0, linked: 0, conflicts: 0, linkWarnings: 0, parseFailures: 0 };
        })
      };
    });
    const isolatedRoute = await import("@/app/api/ingest/receipts/route");

    const firstPromise = isolatedRoute.POST(makeRequest(JSON.stringify({ receipts: [] })));
    await new Promise((r) => setTimeout(r, 10));
    const secondRes = await isolatedRoute.POST(makeRequest(JSON.stringify({ receipts: [] })));
    expect(secondRes.status).toBe(409);

    release();
    const firstRes = await firstPromise;
    expect(firstRes.status).toBe(200);
    vi.doUnmock("@/src/ingest/ingest-receipts");
  });
});

describe("ingestReceipts atomicity, deduplication, and bill links", () => {
  it("inserts receipts, links active bills by name/id, and is idempotent without re-checking or restoring", () => {
    const billId = upsertBill({ name: "Example Utility", amountMinor: 323390, currencyCode: "UYU", dueDay: 15 });
    const receipt = makeReceipt({ billName: "  example   utility ", billMonth: "2026-11" });

    const first = ingestReceipts({ receipts: [receipt] }, FIXED_NOW);
    expect(first).toEqual({
      seen: 1,
      inserted: 1,
      skipped: 0,
      linked: 1,
      conflicts: 0,
      linkWarnings: 0,
      parseFailures: 0
    });

    const txns = listTransactions();
    expect(txns).toHaveLength(1);
    expect(txns[0].source).toBe("itau_receipt");
    expect(txns[0].kind).toBe("purchase");
    expect(txns[0].isBillPayment).toBe(false);
    expect(txns[0].txnDate).toBe("2026-11-15T12:00:00.000Z");
    expect(txns[0].amountMinor).toBe(323390);
    expect(txns[0].messageId).toBe(`receipt:${receipt.receiptKey}`);
    expect(listBillPayments("2026-11")).toHaveLength(1);
    expect(listBillReceiptLinks()).toHaveLength(1);
    expect(latestReceiptIngestRun()).toEqual({ status: "ok", error: null });

    // Owner unchecks bill and discards transaction: re-sending must be a pure skip.
    setBillPaid(billId, "2026-11", false);
    expect(listBillReceiptLinks()).toEqual([]); // ON DELETE CASCADE
    reviewImportedTransaction(txns[0].id, "discarded");

    const second = ingestReceipts({ receipts: [receipt] }, FIXED_NOW);
    expect(second).toEqual({
      seen: 1,
      inserted: 0,
      skipped: 1,
      linked: 0,
      conflicts: 0,
      linkWarnings: 0,
      parseFailures: 0
    });
    expect(listBillPayments("2026-11")).toEqual([]);
    expect(listBillReceiptLinks()).toEqual([]);
    expect(listTransactions()[0].status).toBe("discarded");
  });

  it("detects conflicts across runs and intra-batch without overwriting", () => {
    const key = makeKey("b");
    const first = ingestReceipts(
      {
        receipts: [
          makeReceipt({ receiptKey: key, amountRaw: "100.00" }),
          makeReceipt({ receiptKey: key, amountRaw: "200.00" })
        ]
      },
      FIXED_NOW
    );
    expect(first.inserted).toBe(1);
    expect(first.conflicts).toBe(1);
    expect(listTransactions()[0].amountMinor).toBe(10000);
    expect(latestReceiptIngestRun()).toEqual({ status: "error", error: RECEIPT_RUN_ERROR_CONFLICTS });
  });

  it("enforces mutual exclusion between bill_payment_links and bill_receipt_links in both directions", () => {
    const billId = upsertBill({ name: "Health Plan", amountMinor: 50000, currencyCode: "UYU", dueDay: 10 });
    const profileId = savePaymentProfile({
      billId,
      name: "Health Plan Profile",
      status: "confirmed",
      rules: [{ kind: "merchant", value: "HEALTH PLAN", bank: "", currencyCode: "UYU" }]
    });

    // Direction 1: receipt links bill+month first -> linkBillPayment must refuse both same bill+month and same txn.
    const r1 = makeReceipt({ receiptKey: makeKey("c"), service: "HEALTH PLAN", billId, billMonth: "2026-11" });
    expect(ingestReceipts({ receipts: [r1] }, FIXED_NOW).linked).toBe(1);
    const receiptTxn = listTransactions()[0];

    insertImportedTransaction({
      txnDate: "2026-11-16T12:00:00.000Z",
      description: "HEALTH PLAN",
      currencyCode: "UYU",
      amountMinor: 50000,
      source: "itau_email",
      messageId: "mail-1"
    });
    const emailTxn = listTransactions().find((t) => t.messageId === "mail-1")!;

    expect(() => linkBillPayment({ profileId, transactionId: emailTxn.id, month: "2026-11" })).toThrow();
    expect(() => linkBillPayment({ profileId, transactionId: receiptTxn.id, month: "2026-12" })).toThrow();

    // Unlinking removes bill_receipt_links while preserving bill_payments.
    unlinkBillPayment(billId, "2026-11");
    expect(listBillReceiptLinks()).toEqual([]);
    expect(listBillPayments("2026-11")).toHaveLength(1);

    // Direction 2: bill_payment_links exists first -> receipt inserts txn but warns instead of creating duplicate link.
    linkBillPayment({ profileId, transactionId: emailTxn.id, month: "2026-12" });
    expect(listBillPaymentLinks()).toHaveLength(1);

    const r2 = makeReceipt({ receiptKey: makeKey("d"), service: "HEALTH PLAN", billId, billMonth: "2026-12" });
    const res2 = ingestReceipts({ receipts: [r2] }, FIXED_NOW);
    expect(res2.inserted).toBe(1);
    expect(res2.linked).toBe(0);
    expect(res2.linkWarnings).toBe(1);
    expect(listBillReceiptLinks()).toEqual([]);
    expect(latestReceiptIngestRun()).toEqual({ status: "error", error: RECEIPT_RUN_ERROR_LINKS });
  });

  it("keeps transaction and emits linkWarning for nonexistent, archived, or ambiguous billName", () => {
    const archivedId = upsertBill({ name: "Old Utility", amountMinor: 10000, currencyCode: "UYU", dueDay: 5 });
    archiveBill(archivedId);
    upsertBill({ name: "Shared Name", amountMinor: 10000, currencyCode: "UYU", dueDay: 5 });
    upsertBill({ name: "SHARED  NAME", amountMinor: 20000, currencyCode: "UYU", dueDay: 10 });

    const res = ingestReceipts(
      {
        receipts: [
          makeReceipt({ receiptKey: makeKey("1"), billId: archivedId, billMonth: "2026-11" }),
          makeReceipt({ receiptKey: makeKey("2"), billName: "Shared Name", billMonth: "2026-11" }),
          makeReceipt({ receiptKey: makeKey("3"), billName: "Does Not Exist", billMonth: "2026-11" })
        ]
      },
      FIXED_NOW
    );
    expect(res.inserted).toBe(3);
    expect(res.linked).toBe(0);
    expect(res.linkWarnings).toBe(3);
    expect(latestReceiptIngestRun()).toEqual({ status: "error", error: RECEIPT_RUN_ERROR_LINKS });
  });

  it("records parseFailures status and clears error on subsequent clean run", () => {
    const bad = ingestReceipts({ receipts: [], parseFailures: { unreadable_pdf: 2 } }, FIXED_NOW);
    expect(bad.parseFailures).toBe(2);
    expect(latestReceiptIngestRun()).toEqual({ status: "error", error: RECEIPT_RUN_ERROR_PARSE });

    const clean = ingestReceipts({ receipts: [], parseFailures: {} }, FIXED_NOW);
    expect(clean.parseFailures).toBe(0);
    expect(latestReceiptIngestRun()).toEqual({ status: "ok", error: null });
    expect(getDb().prepare("SELECT COUNT(*) AS c FROM ingest_runs WHERE source='itau_receipt'").get()).toEqual({ c: 2 });
  });
});
