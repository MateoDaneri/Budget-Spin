import { getDb } from "@/src/db/client";
import { automaticImportCategory, LOCAL_USER_ID, migrate } from "@/src/db/repository";
import { dateOnly, parseDateOnly } from "@/src/finance/dates";
import { parseMoneyToMinor } from "@/src/finance/money";
import { identityText } from "@/src/finance/payment-profiles";

export const MAX_RECEIPTS_PER_BATCH = 50;
export const MAX_RECEIPT_PAYLOAD_BYTES = 65536;

export const ALLOWED_PARSE_FAILURE_CODES: ReadonlySet<string> = new Set([
  "unrecognized_format",
  "ambiguous_amount",
  "missing_amount",
  "missing_date",
  "missing_txn_id",
  "currency_mismatch",
  "amount_mismatch",
  "unreadable_pdf"
]);

export const RECEIPT_RUN_ERROR_CONFLICTS = "Some receipts conflicted with existing imports.";
export const RECEIPT_RUN_ERROR_PARSE = "Some receipts could not be read.";
export const RECEIPT_RUN_ERROR_LINKS = "Some receipts could not be linked to a bill.";

const ROOT_KEYS = new Set(["receipts", "parseFailures"]);
const ITEM_KEYS = new Set([
  "receiptKey",
  "template",
  "service",
  "txnDate",
  "amountRaw",
  "currencyCode",
  "billMonth",
  "billId",
  "billName"
]);

const RECEIPT_KEY_RE = /^[a-f0-9]{64}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const AMOUNT_INT_RE = /^\d{1,15}$/;
const AMOUNT_DEC_RE = /^\d{1,15}\.\d{1,6}$/;
const MIN_TXN_DATE = "2000-01-01";

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export type ReceiptTemplate = "itau_pagos" | "itau_dgi";

export type ValidatedReceiptItem = {
  receiptKey: string;
  template: ReceiptTemplate;
  service: string;
  txnDate: string;
  amountRaw: string;
  currencyCode: string;
  billMonth?: string;
  billId?: number;
  billName?: string;
};

export type ValidatedReceiptPayload = {
  receipts: ValidatedReceiptItem[];
  parseFailures: Record<string, number>;
  parseFailuresTotal: number;
};

export type ReceiptIngestSummary = {
  seen: number;
  inserted: number;
  skipped: number;
  linked: number;
  conflicts: number;
  linkWarnings: number;
  parseFailures: number;
};

export class ReceiptPayloadError extends Error {
  constructor(message = "Invalid receipt payload.") {
    super(message);
    this.name = "ReceiptPayloadError";
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function monthToOrdinal(month: string): number {
  const year = Number(month.slice(0, 4));
  const monthNum = Number(month.slice(5, 7));
  return year * 12 + (monthNum - 1);
}

function isRealCalendarDate(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  try {
    return dateOnly(parseDateOnly(value)) === value;
  } catch {
    return false;
  }
}

function isValidAmountRaw(value: string): boolean {
  return AMOUNT_INT_RE.test(value) || AMOUNT_DEC_RE.test(value);
}

/**
 * Pure strict allowlist validation of the receipt ingest request body.
 * Rejects unknown keys, invalid dates, out-of-range bill months, mutually
 * exclusive billId/billName combinations, and unknown parseFailure codes.
 */
export function validateReceiptPayload(raw: unknown, now: Date = new Date()): ValidatedReceiptPayload {
  if (!isPlainObject(raw)) {
    throw new ReceiptPayloadError();
  }
  for (const key of Object.keys(raw)) {
    if (!ROOT_KEYS.has(key)) throw new ReceiptPayloadError();
  }
  if (!Array.isArray(raw.receipts) || raw.receipts.length > MAX_RECEIPTS_PER_BATCH) {
    throw new ReceiptPayloadError();
  }

  const parseFailures: Record<string, number> = {};
  let parseFailuresTotal = 0;
  if (raw.parseFailures !== undefined) {
    if (!isPlainObject(raw.parseFailures)) {
      throw new ReceiptPayloadError();
    }
    for (const [code, count] of Object.entries(raw.parseFailures)) {
      if (!ALLOWED_PARSE_FAILURE_CODES.has(code)) {
        throw new ReceiptPayloadError();
      }
      if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 || count > 1000) {
        throw new ReceiptPayloadError();
      }
      if (count > 0) {
        parseFailures[code] = count;
        parseFailuresTotal += count;
      }
    }
  }

  const todayUtc = dateOnly(now);
  const receipts: ValidatedReceiptItem[] = raw.receipts.map((entry) => {
    if (!isPlainObject(entry)) throw new ReceiptPayloadError();
    for (const key of Object.keys(entry)) {
      if (!ITEM_KEYS.has(key)) throw new ReceiptPayloadError();
    }

    if (typeof entry.receiptKey !== "string" || !RECEIPT_KEY_RE.test(entry.receiptKey)) {
      throw new ReceiptPayloadError();
    }
    if (entry.template !== "itau_pagos" && entry.template !== "itau_dgi") {
      throw new ReceiptPayloadError();
    }
    if (typeof entry.service !== "string") {
      throw new ReceiptPayloadError();
    }
    const service = entry.service.trim();
    if (service.length < 1 || service.length > 80 || hasControlChars(service)) {
      throw new ReceiptPayloadError();
    }
    if (typeof entry.txnDate !== "string" || !isRealCalendarDate(entry.txnDate)) {
      throw new ReceiptPayloadError();
    }
    if (entry.txnDate < MIN_TXN_DATE || entry.txnDate > todayUtc) {
      throw new ReceiptPayloadError();
    }
    if (typeof entry.amountRaw !== "string" || !isValidAmountRaw(entry.amountRaw)) {
      throw new ReceiptPayloadError();
    }
    if (typeof entry.currencyCode !== "string" || !CURRENCY_RE.test(entry.currencyCode)) {
      throw new ReceiptPayloadError();
    }

    const hasBillId = entry.billId !== undefined;
    const hasBillName = entry.billName !== undefined;
    const hasBillMonth = entry.billMonth !== undefined;

    if (hasBillId && hasBillName) {
      throw new ReceiptPayloadError();
    }
    if ((hasBillId || hasBillName) !== hasBillMonth) {
      throw new ReceiptPayloadError();
    }

    const validated: ValidatedReceiptItem = {
      receiptKey: entry.receiptKey,
      template: entry.template,
      service,
      txnDate: entry.txnDate,
      amountRaw: entry.amountRaw,
      currencyCode: entry.currencyCode
    };

    if (hasBillMonth) {
      if (typeof entry.billMonth !== "string" || !MONTH_RE.test(entry.billMonth)) {
        throw new ReceiptPayloadError();
      }
      const diff = Math.abs(monthToOrdinal(entry.billMonth) - monthToOrdinal(entry.txnDate.slice(0, 7)));
      if (diff > 12) {
        throw new ReceiptPayloadError();
      }
      validated.billMonth = entry.billMonth;
    }

    if (hasBillId) {
      if (typeof entry.billId !== "number" || !Number.isSafeInteger(entry.billId) || entry.billId <= 0) {
        throw new ReceiptPayloadError();
      }
      validated.billId = entry.billId;
    }

    if (hasBillName) {
      if (typeof entry.billName !== "string") {
        throw new ReceiptPayloadError();
      }
      const billName = entry.billName.trim();
      if (billName.length < 1 || billName.length > 120 || hasControlChars(billName)) {
        throw new ReceiptPayloadError();
      }
      validated.billName = billName;
    }

    return validated;
  });

  return { receipts, parseFailures, parseFailuresTotal };
}

type PreparedReceiptItem = ValidatedReceiptItem & { amountMinor: number };

function convertAmountFailClosed(amountRaw: string, minorUnit: number): number {
  if (!Number.isInteger(minorUnit) || minorUnit < 0 || minorUnit > 6) {
    throw new ReceiptPayloadError();
  }
  const dotIndex = amountRaw.indexOf(".");
  if (dotIndex !== -1) {
    const fractionLength = amountRaw.length - dotIndex - 1;
    if (fractionLength > minorUnit) {
      throw new ReceiptPayloadError();
    }
  }
  const amountMinor = parseMoneyToMinor(amountRaw, minorUnit);
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
    throw new ReceiptPayloadError();
  }
  return amountMinor;
}

/**
 * Validates and ingests a batch of Itaú PDF receipts atomically per receipt.
 * Runs synchronously without calling `migrate()` inside any transaction.
 */
export function ingestReceipts(rawPayload: unknown, now: Date = new Date()): ReceiptIngestSummary {
  const payload = validateReceiptPayload(rawPayload, now);
  migrate();
  const db = getDb();

  // Resolve currencies and convert every amount before writing anything so a
  // bad currency or precision rejects the batch cleanly with 400.
  const currencyRows = db
    .prepare("SELECT code, minor_unit FROM currencies")
    .all() as Array<{ code: string; minor_unit: number }>;
  const minorUnits = new Map(currencyRows.map((row) => [row.code, row.minor_unit]));

  const prepared: PreparedReceiptItem[] = payload.receipts.map((item) => {
    const minorUnit = minorUnits.get(item.currencyCode);
    if (minorUnit === undefined) {
      throw new ReceiptPayloadError();
    }
    const amountMinor = convertAmountFailClosed(item.amountRaw, minorUnit);
    return { ...item, amountMinor };
  });

  const startedAt = now.toISOString();
  const seen = prepared.length;
  let inserted = 0;
  let skipped = 0;
  let linked = 0;
  let conflicts = 0;
  let linkWarnings = 0;

  const findExistingStmt = db.prepare(
    "SELECT txn_date, amount_minor, currency_code, description FROM transactions WHERE user_id = ? AND message_id = ?"
  );
  const insertTxnStmt = db.prepare(`
    INSERT INTO transactions (
      user_id, txn_date, description, currency_code, amount_minor, category_id,
      card_network, card_last4, source, message_id, raw_excerpt, status, created_at,
      kind, sender_auth, payment_method, counterparty_bank, counterparty_last4,
      is_refund, is_bill_payment
    )
    VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, 'itau_receipt', ?, NULL, 'confirmed', ?, 'purchase', NULL, NULL, NULL, NULL, 0, 0)
  `);
  const findActiveCommitmentByIdStmt = db.prepare(
    "SELECT id FROM commitments WHERE id = ? AND user_id = ? AND is_active = 1 AND payment_mode = 'manual'"
  );
  const listActiveCommitmentsStmt = db.prepare(
    "SELECT id, name FROM commitments WHERE user_id = ? AND is_active = 1 AND payment_mode = 'manual'"
  );
  const hasCommitmentLinkStmt = db.prepare(
    "SELECT 1 FROM commitment_payment_links WHERE commitment_id = ? AND month = ?"
  );
  const upsertCommitmentCycleStmt = db.prepare(
    "INSERT INTO commitment_cycles (commitment_id, month, paid_at) VALUES (?, ?, ?) ON CONFLICT(commitment_id, month) DO NOTHING"
  );
  const insertReceiptLinkStmt = db.prepare(
    "INSERT INTO commitment_payment_links (commitment_id, month, transaction_id, link_source, rule_id, linked_at) VALUES (?, ?, ?, 'receipt', NULL, ?)"
  );

  for (const item of prepared) {
    const messageId = `receipt:${item.receiptKey}`;
    const txnDateIso = `${item.txnDate}T12:00:00.000Z`;
    const nowIso = new Date().toISOString();

    db.exec("BEGIN IMMEDIATE");
    try {
      const existing = findExistingStmt.get(LOCAL_USER_ID, messageId) as
        | { txn_date: string; amount_minor: number; currency_code: string; description: string }
        | undefined;

      if (existing) {
        if (
          existing.txn_date === txnDateIso &&
          existing.amount_minor === item.amountMinor &&
          existing.currency_code === item.currencyCode &&
          existing.description === item.service
        ) {
          skipped += 1;
        } else {
          conflicts += 1;
        }
      } else {
        const categoryId = automaticImportCategory(item.service);
        const result = insertTxnStmt.run(
          LOCAL_USER_ID,
          txnDateIso,
          item.service,
          item.currencyCode,
          item.amountMinor,
          categoryId,
          messageId,
          nowIso
        );
        const transactionId = Number(result.lastInsertRowid);
        inserted += 1;

        if (item.billMonth !== undefined) {
          let resolvedCommitmentId: number | undefined;
          if (item.billId !== undefined) {
            const row = findActiveCommitmentByIdStmt.get(item.billId, LOCAL_USER_ID) as { id: number } | undefined;
            resolvedCommitmentId = row?.id;
          } else if (item.billName !== undefined) {
            const targetName = identityText(item.billName);
            const activeCommitments = listActiveCommitmentsStmt.all(LOCAL_USER_ID) as Array<{ id: number; name: string }>;
            const matches = activeCommitments.filter((c) => identityText(c.name) === targetName);
            if (matches.length === 1) {
              resolvedCommitmentId = matches[0].id;
            }
          }

          if (
            resolvedCommitmentId !== undefined &&
            !hasCommitmentLinkStmt.get(resolvedCommitmentId, item.billMonth)
          ) {
            upsertCommitmentCycleStmt.run(resolvedCommitmentId, item.billMonth, txnDateIso);
            insertReceiptLinkStmt.run(resolvedCommitmentId, item.billMonth, transactionId, nowIso);
            linked += 1;
          } else {
            linkWarnings += 1;
          }
        }
      }

      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  let status: "ok" | "error" = "ok";
  let runError: string | null = null;
  if (conflicts > 0) {
    status = "error";
    runError = RECEIPT_RUN_ERROR_CONFLICTS;
  } else if (payload.parseFailuresTotal > 0) {
    status = "error";
    runError = RECEIPT_RUN_ERROR_PARSE;
  } else if (linkWarnings > 0) {
    status = "error";
    runError = RECEIPT_RUN_ERROR_LINKS;
  }

  db.prepare(`
    INSERT INTO ingest_runs (
      source, started_at, finished_at, messages_seen, inserted, skipped, status, error
    )
    VALUES ('itau_receipt', ?, ?, ?, ?, ?, ?, ?)
  `).run(startedAt, new Date().toISOString(), seen, inserted, skipped, status, runError);

  return {
    seen,
    inserted,
    skipped,
    linked,
    conflicts,
    linkWarnings,
    parseFailures: payload.parseFailuresTotal
  };
}
