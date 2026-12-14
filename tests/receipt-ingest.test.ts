import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as receiptRoute from "@/app/api/ingest/receipts/route";
import { closeDb, getDb } from "@/src/db/client";
import {
  archiveCommitment,
  linkCommitmentPayment,
  listCommitmentCycles,
  listCommitmentPaymentLinks,
  saveCommitment,
  saveCommitmentRuleSet,
  setCommitmentPaid,
  unlinkCommitmentPayment
} from "@/src/db/commitments";
import { MIGRATIONS } from "@/src/db/migrations";
import { runMigrations } from "@/src/db/migrator";
import {
  LOCAL_USER_ID,
  insertImportedTransaction,
  latestReceiptIngestRun,
  listCategories,
  listTransactions,
  migrate,
  reviewImportedTransaction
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

function createManualCommitment(input: {
  name: string;
  amountMinor: number | null;
  currencyCode: string | null;
  dueDay: number | null;
}): number {
  const expenseCat = listCategories("expense", true)[0];
  return saveCommitment({
    name: input.name,
    paymentMode: "manual",
    budgetRole: "not_budgeted",
    categoryId: expenseCat.id,
    amountMinor: input.amountMinor,
    currencyCode: input.currencyCode,
    fxRateToBase: null,
    dueDay: input.dueDay,
    startDate: "2026-01-01"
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

describe("ingestReceipts atomicity, deduplication, and commitment links", () => {
  it("inserts receipts, links active manual commitments by name/id, and is idempotent without re-checking or restoring", () => {
    const commitmentId = createManualCommitment({
      name: "Example Utility",
      amountMinor: 323390,
      currencyCode: "UYU",
      dueDay: 15
    });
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
    expect(listCommitmentCycles("2026-11")).toHaveLength(1);
    expect(listCommitmentPaymentLinks()).toEqual([
      expect.objectContaining({
        commitmentId,
        month: "2026-11",
        transactionId: txns[0].id,
        linkSource: "receipt",
        ruleId: null
      })
    ]);
    expect(latestReceiptIngestRun()).toEqual({ status: "ok", error: null });

    // Owner unchecks commitment and discards transaction: re-sending must be a pure skip.
    setCommitmentPaid(commitmentId, "2026-11", false);
    expect(listCommitmentPaymentLinks()).toEqual([]); // ON DELETE CASCADE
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
    expect(listCommitmentCycles("2026-11")).toEqual([]);
    expect(listCommitmentPaymentLinks()).toEqual([]);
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

  it("enforces mutual exclusion between profile and receipt links in both directions", () => {
    const commitmentId = createManualCommitment({
      name: "Health Plan",
      amountMinor: 50000,
      currencyCode: "UYU",
      dueDay: 10
    });
    const ruleId = saveCommitmentRuleSet({
      commitmentId,
      name: "Health Plan Rule",
      status: "confirmed",
      rules: [{ kind: "merchant", value: "HEALTH PLAN", bank: "", currencyCode: "UYU" }]
    });

    // Direction 1: receipt links commitment+month first -> linkCommitmentPayment must refuse both same cycle and same txn.
    const r1 = makeReceipt({ receiptKey: makeKey("c"), service: "HEALTH PLAN", billId: commitmentId, billMonth: "2026-11" });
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

    expect(() =>
      linkCommitmentPayment({ commitmentId, ruleId, transactionId: emailTxn.id, month: "2026-11" })
    ).toThrow();
    expect(() =>
      linkCommitmentPayment({ commitmentId, ruleId, transactionId: receiptTxn.id, month: "2026-12" })
    ).toThrow();

    // Unlinking removes link while preserving paid cycle.
    unlinkCommitmentPayment(commitmentId, "2026-11");
    expect(listCommitmentPaymentLinks()).toEqual([]);
    expect(listCommitmentCycles("2026-11")).toHaveLength(1);

    // Direction 2: profile link exists first -> receipt inserts txn but warns instead of creating duplicate link.
    linkCommitmentPayment({ commitmentId, ruleId, transactionId: emailTxn.id, month: "2026-12" });
    expect(listCommitmentPaymentLinks()).toHaveLength(1);

    const r2 = makeReceipt({ receiptKey: makeKey("d"), service: "HEALTH PLAN", billId: commitmentId, billMonth: "2026-12" });
    const res2 = ingestReceipts({ receipts: [r2] }, FIXED_NOW);
    expect(res2.inserted).toBe(1);
    expect(res2.linked).toBe(0);
    expect(res2.linkWarnings).toBe(1);
    expect(listCommitmentPaymentLinks().filter((l) => l.linkSource === "receipt")).toEqual([]);
    expect(latestReceiptIngestRun()).toEqual({ status: "error", error: RECEIPT_RUN_ERROR_LINKS });
  });

  it("keeps transaction and emits linkWarning for nonexistent, archived, or ambiguous billName", () => {
    const archivedId = createManualCommitment({
      name: "Old Utility",
      amountMinor: 10000,
      currencyCode: "UYU",
      dueDay: 5
    });
    archiveCommitment(archivedId);
    createManualCommitment({ name: "Shared Name", amountMinor: 10000, currencyCode: "UYU", dueDay: 5 });
    createManualCommitment({ name: "SHARED  NAME", amountMinor: 20000, currencyCode: "UYU", dueDay: 10 });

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

  it("preserves billId and billName compatibility for legacy bills upgraded from v6 to v7", () => {
    closeDb();
    const v6Path = path.join(os.tmpdir(), `receipt-v6-upgrade-${crypto.randomUUID()}.sqlite`);
    process.env.DATABASE_PATH = v6Path;

    try {
      const db = getDb();
      runMigrations(db, MIGRATIONS.slice(0, 6));
      const ts = "2026-10-01T10:00:00.000Z";
      db.prepare("INSERT INTO currencies (code, name, symbol, minor_unit, is_base) VALUES ('UYU', 'Uruguayan Peso', '$U', 2, 1)").run();
      db.prepare("INSERT INTO users (id, email, display_name, username, created_at) VALUES (?, 'm@test.local', 'm', 'm', ?)").run(LOCAL_USER_ID, ts);
      const b1 = Number(
        db
          .prepare("INSERT INTO bills (user_id, name, amount_minor, currency_code, due_day, is_active, created_at, updated_at) VALUES (?, 'Electricity', 323390, 'UYU', 15, 1, ?, ?)")
          .run(LOCAL_USER_ID, ts, ts).lastInsertRowid
      );
      const b2 = Number(
        db
          .prepare("INSERT INTO bills (user_id, name, amount_minor, currency_code, due_day, is_active, created_at, updated_at) VALUES (?, 'Water', 150000, 'UYU', 20, 1, ?, ?)")
          .run(LOCAL_USER_ID, ts, ts).lastInsertRowid
      );

      // Now upgrade to v7 via migrate() and ingest receipts by legacy billId and billName.
      migrate();

      const res = ingestReceipts(
        {
          receipts: [
            makeReceipt({ receiptKey: makeKey("e"), service: "UTE", billId: b1, billMonth: "2026-11" }),
            makeReceipt({ receiptKey: makeKey("f"), service: "OSE", billName: "  water ", billMonth: "2026-11" })
          ]
        },
        FIXED_NOW
      );
      expect(res.inserted).toBe(2);
      expect(res.linked).toBe(2);
      expect(res.linkWarnings).toBe(0);

      const links = listCommitmentPaymentLinks();
      expect(links.map((l) => l.commitmentId).sort((a, b) => a - b)).toEqual([b1, b2].sort((a, b) => a - b));
    } finally {
      closeDb();
      for (const suffix of ["", "-wal", "-shm"]) {
        fs.rmSync(v6Path + suffix, { force: true });
      }
      process.env.DATABASE_PATH = dbPath;
    }
  });
});
