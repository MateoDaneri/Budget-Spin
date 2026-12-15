import { getDb } from "@/src/db/client";
import { automaticImportCategory, LOCAL_USER_ID, migrate, rememberImportCategory } from "@/src/db/repository";
import { FormError, ReconciliationError } from "@/src/actions/error-codes";
import { confirmablePair, type ActualBank, type ActualShared, type PairRef } from "@/src/finance/actual-spending";
import {
  confirmableSettlementLink,
  type SettlementBank,
  type SettlementShared,
  type SplitwiseCounterpartyName
} from "@/src/finance/splitwise-settlements";
import type { SplitwiseExpense } from "./client";

export type SplitwiseSyncState = { accountId: number; syncedAt: string; watermark: string | null; fullSyncedAt: string | null };

/** What the last committed passes left behind; null before the first successful sync. */
export function getSplitwiseSyncState(): SplitwiseSyncState | null {
  migrate();
  const row = getDb().prepare(`SELECT account_id AS accountId, synced_at AS syncedAt, updated_watermark AS watermark, full_synced_at AS fullSyncedAt
    FROM splitwise_sync_account WHERE singleton=1`).get() as SplitwiseSyncState | undefined;
  return row ?? null;
}

/** Pass metadata committed together with its rows; omitted, only `synced_at` moves. */
export type SplitwiseSyncCommit = { mode: "full" | "incremental"; startedAt: string; watermark?: string };

/**
 * Store only a completed pass. Missing records are retained, never guessed deleted.
 * The watermark is written in the same transaction as the rows and never moves backwards.
 */
export function saveSplitwiseSnapshot(accountId: number, expenses: SplitwiseExpense[], commit?: SplitwiseSyncCommit): void {
  migrate();
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const existing = db.prepare("SELECT account_id FROM splitwise_sync_account WHERE singleton=1").get() as { account_id: number } | undefined;
    if (existing && existing.account_id !== accountId) throw new Error("Splitwise account changed; existing imports preserved.");
    const upsert = db.prepare(`INSERT INTO splitwise_imports
      (account_id, expense_id, txn_date, description, currency, total, paid, owed, payment, deleted, category_id, counterparty_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_id, expense_id) DO UPDATE SET txn_date=excluded.txn_date,
      description=excluded.description, currency=excluded.currency, total=excluded.total,
      paid=excluded.paid, owed=excluded.owed, category_id=CASE WHEN excluded.payment=1 THEN NULL
        WHEN splitwise_imports.payment=1 THEN excluded.category_id ELSE splitwise_imports.category_id END,
      payment=excluded.payment, deleted=excluded.deleted, counterparty_id=excluded.counterparty_id`);
    for (const row of expenses) upsert.run(accountId, row.id, row.date, row.description, row.currency, row.total, row.paid, row.owed, Number(row.payment), Number(row.deleted), row.payment ? null : automaticImportCategory(row.description), row.counterpartyId ?? null);
    // ISO strings from toISOString() share one format, so text comparison orders them by time.
    const watermark = commit?.watermark ? new Date(commit.watermark).toISOString() : null;
    db.prepare(`INSERT INTO splitwise_sync_account (singleton, account_id, synced_at, updated_watermark, full_synced_at) VALUES (1, ?, ?, ?, ?)
      ON CONFLICT(singleton) DO UPDATE SET synced_at=excluded.synced_at,
      updated_watermark=CASE WHEN excluded.updated_watermark IS NULL THEN splitwise_sync_account.updated_watermark
        WHEN splitwise_sync_account.updated_watermark IS NULL OR excluded.updated_watermark > splitwise_sync_account.updated_watermark
        THEN excluded.updated_watermark ELSE splitwise_sync_account.updated_watermark END,
      full_synced_at=COALESCE(excluded.full_synced_at, splitwise_sync_account.full_synced_at)`)
      .run(accountId, new Date().toISOString(), watermark, commit?.mode === "full" ? commit.startedAt : null);
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}

export type SavedSplitwiseExpense = SplitwiseExpense & { categoryId: number | null; counterpartyId: number | null };
export function listSplitwiseImports(limit = 200): { expenses: SavedSplitwiseExpense[]; syncedAt: string | null } {
  migrate();
  const db = getDb();
  const account = db.prepare("SELECT account_id, synced_at FROM splitwise_sync_account WHERE singleton=1").get() as { account_id: number; synced_at: string } | undefined;
  if (!account) return { expenses: [], syncedAt: null };
  const rows = db.prepare(`SELECT expense_id AS id, txn_date AS date, description, currency, total, paid, owed, payment, deleted, category_id AS categoryId, counterparty_id AS counterpartyId
    FROM splitwise_imports WHERE account_id=? ORDER BY txn_date DESC, expense_id DESC LIMIT ?`).all(account.account_id, limit) as Array<Omit<SavedSplitwiseExpense, "payment" | "deleted"> & { payment: number; deleted: number }>;
  return { expenses: rows.map((row) => ({ ...row, payment: Boolean(row.payment), deleted: Boolean(row.deleted), counterpartyId: row.counterpartyId ?? null })), syncedAt: account.synced_at };
}

export function setSplitwiseCategory(id: number, categoryId: number): void {
  migrate();
  const db = getDb();
  const row = db.prepare(`SELECT i.description FROM splitwise_imports i JOIN splitwise_sync_account a ON a.account_id=i.account_id
    WHERE a.singleton=1 AND i.expense_id=? AND i.payment=0`).get(id) as { description: string } | undefined;
  if (!row) throw new Error("Invalid Splitwise expense.");
  db.exec("BEGIN IMMEDIATE");
  try { rememberImportCategory(row.description, categoryId); db.prepare("UPDATE splitwise_imports SET category_id=? WHERE expense_id=? AND account_id=(SELECT account_id FROM splitwise_sync_account WHERE singleton=1)").run(categoryId, id); db.exec("COMMIT"); }
  catch (error) { db.exec("ROLLBACK"); throw error; }
}


export type PairExclusion = PairRef;
const validId = (id: number) => Number.isSafeInteger(id) && id > 0;
/** Exclusions are local decisions, retained across provider re-syncs. */
export function listPairExclusions(): PairExclusion[] {
  migrate();
  return getDb().prepare(`SELECT e.transaction_id AS bankId, e.expense_id AS splitwiseId FROM import_pair_exclusions e
    JOIN splitwise_sync_account a ON a.account_id=e.account_id WHERE a.singleton=1`).all() as PairExclusion[];
}
/** A rejection and a manual confirmation of the same pair are mutually exclusive. */
export function setPairExclusion(bankId: number, splitwiseId: number, excluded: boolean): void {
  if (![bankId, splitwiseId].every(validId)) throw new ReconciliationError("not-found");
  migrate(); const db = getDb();
  const row = db.prepare(`SELECT t.id AS bankId, i.expense_id AS splitwiseId, i.account_id AS accountId
    FROM transactions t JOIN splitwise_imports i ON i.expense_id=? JOIN splitwise_sync_account a ON a.account_id=i.account_id
    WHERE t.id=? AND t.user_id=? AND a.singleton=1`).get(splitwiseId, bankId, LOCAL_USER_ID) as { accountId: number } | undefined;
  if (!row) throw new ReconciliationError("not-found");
  db.exec("BEGIN IMMEDIATE");
  try {
    if (excluded) {
      db.prepare("DELETE FROM import_pair_confirmations WHERE transaction_id=? AND account_id=? AND expense_id=?").run(bankId, row.accountId, splitwiseId);
      db.prepare("INSERT OR IGNORE INTO import_pair_exclusions (transaction_id,account_id,expense_id) VALUES (?,?,?)").run(bankId, row.accountId, splitwiseId);
    } else db.prepare("DELETE FROM import_pair_exclusions WHERE transaction_id=? AND account_id=? AND expense_id=?").run(bankId, row.accountId, splitwiseId);
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}

/** Pairs the owner confirmed by hand for the current Splitwise account (MEJ-003). */
export function listPairConfirmations(): PairRef[] {
  migrate();
  return getDb().prepare(`SELECT c.transaction_id AS bankId, c.expense_id AS splitwiseId FROM import_pair_confirmations c
    JOIN splitwise_sync_account a ON a.account_id=c.account_id WHERE a.singleton=1`).all() as PairRef[];
}

/**
 * Stores a manual pair after re-reading both records from the database: amounts, currency, month and
 * dates come from stored rows, never from the form. Refuses a side that is already in another
 * confirmed pair, and clears a rejection of the same pair.
 */
export function confirmPair(bankId: number, splitwiseId: number, month: string): void {
  if (![bankId, splitwiseId].every(validId)) throw new ReconciliationError("not-found");
  migrate(); const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const bank = db.prepare(`SELECT t.id, t.txn_date AS txnDate, t.description, t.currency_code AS currencyCode, t.amount_minor AS amountMinor,
      t.kind, CASE WHEN COALESCE(r.decision, t.status) = 'discarded' THEN 'discarded' ELSE 'confirmed' END AS status
      FROM transactions t LEFT JOIN transaction_reviews r ON r.transaction_id=t.id WHERE t.id=? AND t.user_id=?`).get(bankId, LOCAL_USER_ID) as ActualBank | undefined;
    const stored = db.prepare(`SELECT i.account_id AS accountId, i.expense_id AS id, i.txn_date AS date, i.description, i.currency, i.total, i.paid, i.owed,
      i.payment, i.deleted FROM splitwise_imports i JOIN splitwise_sync_account a ON a.account_id=i.account_id
      WHERE a.singleton=1 AND i.expense_id=?`).get(splitwiseId) as (Omit<ActualShared, "payment" | "deleted"> & { accountId: number; payment: number; deleted: number }) | undefined;
    if (!bank || !stored) throw new ReconciliationError("not-found");
    const units = db.prepare("SELECT code, minor_unit AS minorUnit FROM currencies").all() as Array<{ code: string; minorUnit: number }>;
    const shared: ActualShared = { ...stored, payment: Boolean(stored.payment), deleted: Boolean(stored.deleted) };
    if (confirmablePair(month, bank, shared, new Map(units.map((unit) => [unit.code, unit.minorUnit]))) === null) throw new ReconciliationError("pair-changed");
    const taken = db.prepare(`SELECT 1 AS taken FROM import_pair_confirmations
      WHERE (transaction_id=? OR (account_id=? AND expense_id=?)) AND NOT (transaction_id=? AND account_id=? AND expense_id=?)`)
      .get(bankId, stored.accountId, splitwiseId, bankId, stored.accountId, splitwiseId);
    if (taken) throw new ReconciliationError("already-paired");
    db.prepare("DELETE FROM import_pair_exclusions WHERE transaction_id=? AND account_id=? AND expense_id=?").run(bankId, stored.accountId, splitwiseId);
    db.prepare("INSERT OR IGNORE INTO import_pair_confirmations (transaction_id,account_id,expense_id) VALUES (?,?,?)").run(bankId, stored.accountId, splitwiseId);
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}

/** Removes a manual pair; the two records go back to the automatic rule and suggestions. */
export function removePairConfirmation(bankId: number, splitwiseId: number): void {
  if (![bankId, splitwiseId].every(validId)) throw new ReconciliationError("not-found");
  migrate();
  const result = getDb().prepare(`DELETE FROM import_pair_confirmations WHERE transaction_id=? AND expense_id=?
    AND account_id=(SELECT account_id FROM splitwise_sync_account WHERE singleton=1)`).run(bankId, splitwiseId);
  if (result.changes === 0) throw new ReconciliationError("not-found");
}

export function listSplitwiseCounterparties(): SplitwiseCounterpartyName[] {
  migrate();
  return getDb().prepare(`SELECT c.counterparty_id AS counterpartyId, c.display_name AS displayName
    FROM splitwise_counterparties c
    JOIN splitwise_sync_account a ON a.account_id=c.account_id
    WHERE a.singleton=1
    ORDER BY c.display_name`).all() as SplitwiseCounterpartyName[];
}

export function listSettlementLinks(): PairRef[] {
  migrate();
  return getDb().prepare(`SELECT l.transaction_id AS bankId, l.expense_id AS splitwiseId
    FROM splitwise_settlement_links l
    JOIN splitwise_sync_account a ON a.account_id=l.account_id
    JOIN transactions t ON t.id=l.transaction_id
    WHERE a.singleton=1 AND t.user_id=?`).all(LOCAL_USER_ID) as PairRef[];
}

export function listSettlementExclusions(): PairRef[] {
  migrate();
  return getDb().prepare(`SELECT e.transaction_id AS bankId, e.expense_id AS splitwiseId
    FROM splitwise_settlement_exclusions e
    JOIN splitwise_sync_account a ON a.account_id=e.account_id
    JOIN transactions t ON t.id=e.transaction_id
    WHERE a.singleton=1 AND t.user_id=?`).all(LOCAL_USER_ID) as PairRef[];
}

/**
 * Stores a confirmed link between an outgoing bank transfer and an outgoing Splitwise settlement
 * after re-reading both records server-side. Optionally names the recipient and binds the
 * transfer's bank destination (`last4`) to the Splitwise counterparty for future auto-linking.
 */
export function confirmSettlementLink(bankId: number, splitwiseId: number, recipientName?: string): void {
  if (![bankId, splitwiseId].every(validId)) throw new ReconciliationError("not-found");
  if (recipientName !== undefined && typeof recipientName !== "string") throw new FormError("invalid-contact");
  const trimmedName = typeof recipientName === "string" ? recipientName.trim() : "";
  if (trimmedName.length > 80) throw new FormError("invalid-contact");

  migrate();
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const bankRow = db.prepare(`SELECT t.id, t.txn_date AS txnDate, t.description, t.currency_code AS currencyCode,
      t.amount_minor AS amountMinor, t.kind, t.is_refund AS isRefund,
      t.counterparty_bank AS counterpartyBank, t.counterparty_last4 AS counterpartyLast4,
      CASE WHEN COALESCE(r.decision, t.status) = 'discarded' THEN 'discarded' ELSE 'confirmed' END AS status
      FROM transactions t
      LEFT JOIN transaction_reviews r ON r.transaction_id=t.id
      WHERE t.id=? AND t.user_id=?`).get(bankId, LOCAL_USER_ID) as
      | (Omit<SettlementBank, "isRefund"> & { isRefund: number })
      | undefined;
    const stored = db.prepare(`SELECT i.account_id AS accountId, i.expense_id AS id, i.txn_date AS date,
      i.description, i.currency, i.paid, i.owed, i.payment, i.deleted, i.counterparty_id AS counterpartyId
      FROM splitwise_imports i
      JOIN splitwise_sync_account a ON a.account_id=i.account_id
      WHERE a.singleton=1 AND i.expense_id=?`).get(splitwiseId) as
      | (Omit<SettlementShared, "payment" | "deleted"> & { accountId: number; payment: number; deleted: number })
      | undefined;
    if (!bankRow || !stored) throw new ReconciliationError("not-found");

    const committed = db.prepare("SELECT 1 FROM commitment_payment_links WHERE transaction_id=?").get(bankId);
    if (committed) throw new ReconciliationError("pair-changed");

    const existingContact = bankRow.counterpartyLast4
      ? (db.prepare(`SELECT id, name, is_own AS isOwn, splitwise_counterparty_id AS splitwiseCounterpartyId
          FROM contacts WHERE user_id=? AND last4=?`).get(LOCAL_USER_ID, bankRow.counterpartyLast4) as
          | { id: number; name: string; isOwn: number; splitwiseCounterpartyId: number | null }
          | undefined)
      : undefined;
    if (existingContact?.isOwn === 1) throw new ReconciliationError("pair-changed");

    const units = db.prepare("SELECT code, minor_unit AS minorUnit FROM currencies").all() as Array<{ code: string; minorUnit: number }>;
    const bank: SettlementBank = { ...bankRow, isRefund: bankRow.isRefund === 1 };
    const shared: SettlementShared = {
      ...stored,
      payment: Boolean(stored.payment),
      deleted: Boolean(stored.deleted),
      counterpartyId: stored.counterpartyId ?? null
    };
    if (confirmableSettlementLink(bank, shared, new Map(units.map((u) => [u.code, u.minorUnit]))) === null) {
      throw new ReconciliationError("pair-changed");
    }

    const taken = db.prepare(`SELECT 1 AS taken FROM splitwise_settlement_links
      WHERE (transaction_id=? OR (account_id=? AND expense_id=?))
        AND NOT (transaction_id=? AND account_id=? AND expense_id=?)`)
      .get(bankId, stored.accountId, splitwiseId, bankId, stored.accountId, splitwiseId);
    if (taken) throw new ReconciliationError("already-paired");

    const now = new Date().toISOString();
    db.prepare("DELETE FROM splitwise_settlement_exclusions WHERE transaction_id=? AND account_id=? AND expense_id=?")
      .run(bankId, stored.accountId, splitwiseId);
    db.prepare("INSERT OR IGNORE INTO splitwise_settlement_links (transaction_id, account_id, expense_id, linked_at) VALUES (?, ?, ?, ?)")
      .run(bankId, stored.accountId, splitwiseId, now);
    db.prepare("UPDATE transactions SET category_id = NULL WHERE id = ? AND user_id = ?").run(bankId, LOCAL_USER_ID);
    const trimmedLast4 = bank.counterpartyLast4?.trim() ?? "";
    if (/^\d{3,4}$/.test(trimmedLast4)) {
      db.prepare("DELETE FROM import_category_rules WHERE description_key = ?").run(`\ttransfer:${trimmedLast4}`);
    }

    const counterpartyId = shared.counterpartyId ?? null;
    if (trimmedName.length > 0) {
      if (counterpartyId !== null) {
        db.prepare(`INSERT INTO splitwise_counterparties (account_id, counterparty_id, display_name, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(account_id, counterparty_id) DO UPDATE SET
            display_name=excluded.display_name,
            updated_at=excluded.updated_at`).run(stored.accountId, counterpartyId, trimmedName, now, now);
      }
      if (bank.counterpartyLast4 !== null) {
        db.prepare(`INSERT INTO contacts (user_id, last4, name, is_own, splitwise_counterparty_id, created_at, updated_at)
          VALUES (?, ?, ?, 0, ?, ?, ?)
          ON CONFLICT(user_id, last4) DO UPDATE SET
            name=excluded.name,
            splitwise_counterparty_id=COALESCE(excluded.splitwise_counterparty_id, contacts.splitwise_counterparty_id),
            updated_at=excluded.updated_at`).run(LOCAL_USER_ID, bank.counterpartyLast4, trimmedName, counterpartyId, now, now);
      }
    } else if (counterpartyId !== null && bank.counterpartyLast4 !== null) {
      if (existingContact) {
        db.prepare("UPDATE contacts SET splitwise_counterparty_id=?, updated_at=? WHERE id=?")
          .run(counterpartyId, now, existingContact.id);
        db.prepare(`INSERT OR IGNORE INTO splitwise_counterparties (account_id, counterparty_id, display_name, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?)`).run(stored.accountId, counterpartyId, existingContact.name, now, now);
      } else {
        const cp = db.prepare("SELECT display_name AS displayName FROM splitwise_counterparties WHERE account_id=? AND counterparty_id=?")
          .get(stored.accountId, counterpartyId) as { displayName: string } | undefined;
        if (cp) {
          db.prepare(`INSERT INTO contacts (user_id, last4, name, is_own, splitwise_counterparty_id, created_at, updated_at)
            VALUES (?, ?, ?, 0, ?, ?, ?)
            ON CONFLICT(user_id, last4) DO UPDATE SET
              name=excluded.name,
              splitwise_counterparty_id=COALESCE(excluded.splitwise_counterparty_id, contacts.splitwise_counterparty_id),
              updated_at=excluded.updated_at`).run(LOCAL_USER_ID, bank.counterpartyLast4, cp.displayName, counterpartyId, now, now);
        }
      }
    }

    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export function removeSettlementLink(bankId: number, splitwiseId: number): void {
  if (![bankId, splitwiseId].every(validId)) throw new ReconciliationError("not-found");
  migrate();
  const result = getDb().prepare(`DELETE FROM splitwise_settlement_links
    WHERE transaction_id=? AND expense_id=?
      AND account_id=(SELECT account_id FROM splitwise_sync_account WHERE singleton=1)
      AND transaction_id IN (SELECT id FROM transactions WHERE user_id=?)`).run(bankId, splitwiseId, LOCAL_USER_ID);
  if (result.changes === 0) throw new ReconciliationError("not-found");
}

export function setSettlementExclusion(bankId: number, splitwiseId: number, excluded: boolean): void {
  if (![bankId, splitwiseId].every(validId)) throw new ReconciliationError("not-found");
  migrate();
  const db = getDb();
  const row = db.prepare(`SELECT t.id AS bankId, i.expense_id AS splitwiseId, i.account_id AS accountId
    FROM transactions t
    JOIN splitwise_imports i ON i.expense_id=?
    JOIN splitwise_sync_account a ON a.account_id=i.account_id
    WHERE t.id=? AND t.user_id=? AND a.singleton=1`).get(splitwiseId, bankId, LOCAL_USER_ID) as { accountId: number } | undefined;
  if (!row) throw new ReconciliationError("not-found");
  db.exec("BEGIN IMMEDIATE");
  try {
    if (excluded) {
      db.prepare("DELETE FROM splitwise_settlement_links WHERE transaction_id=? AND account_id=? AND expense_id=?")
        .run(bankId, row.accountId, splitwiseId);
      db.prepare("INSERT OR IGNORE INTO splitwise_settlement_exclusions (transaction_id, account_id, expense_id) VALUES (?, ?, ?)")
        .run(bankId, row.accountId, splitwiseId);
    } else {
      db.prepare("DELETE FROM splitwise_settlement_exclusions WHERE transaction_id=? AND account_id=? AND expense_id=?")
        .run(bankId, row.accountId, splitwiseId);
    }
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}
