import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./types";

// Unified commitments model (expand-only; legacy tables stay intact for rollback safety).
// Keep comments outside the CREATE TABLE bodies: SQLite stores the body text in
// sqlite_master, and tests/migrations.test.ts checks parity against src/db/schema.ts.
const DDL_SQL = `
CREATE TABLE IF NOT EXISTS commitments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  payment_mode TEXT NOT NULL CHECK (payment_mode IN ('manual', 'automatic', 'budget_only')),
  budget_role TEXT NOT NULL CHECK (budget_role IN ('committed', 'optional', 'not_budgeted')),
  category_id INTEGER NOT NULL REFERENCES categories(id),
  group_id INTEGER REFERENCES expense_groups(id),
  currency_code TEXT REFERENCES currencies(code),
  amount_minor INTEGER CHECK (amount_minor IS NULL OR amount_minor >= 0),
  fx_rate_to_base REAL,
  frequency TEXT NOT NULL DEFAULT 'monthly' CHECK (frequency IN ('weekly', 'biweekly', 'monthly', 'quarterly', 'yearly', 'custom')),
  custom_interval INTEGER CHECK (custom_interval IS NULL OR custom_interval > 0),
  custom_unit TEXT CHECK (custom_unit IS NULL OR custom_unit IN ('weeks', 'months', 'years')),
  custom_anchor TEXT CHECK (custom_anchor IS NULL OR custom_anchor IN ('day_of_month', 'day_of_week')),
  custom_day_of_month INTEGER CHECK (custom_day_of_month IS NULL OR custom_day_of_month BETWEEN 1 AND 31),
  custom_day_of_week INTEGER CHECK (custom_day_of_week IS NULL OR custom_day_of_week BETWEEN 0 AND 6),
  due_day INTEGER CHECK (due_day IS NULL OR due_day BETWEEN 1 AND 31),
  start_date TEXT NOT NULL,
  end_date TEXT,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  legacy_bill_id INTEGER,
  legacy_expense_id INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (amount_minor IS NULL OR currency_code IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS commitments_owner_idx ON commitments(user_id, is_active);
CREATE UNIQUE INDEX IF NOT EXISTS commitments_legacy_bill_idx ON commitments(user_id, legacy_bill_id);
CREATE UNIQUE INDEX IF NOT EXISTS commitments_legacy_expense_idx ON commitments(user_id, legacy_expense_id);

CREATE TABLE IF NOT EXISTS commitment_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  commitment_id INTEGER NOT NULL REFERENCES commitments(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  status TEXT NOT NULL CHECK (status IN ('confirmed', 'provisional')),
  rules_json TEXT NOT NULL CHECK (json_valid(rules_json)),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  legacy_profile_id INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS commitment_rules_owner_idx ON commitment_rules(user_id, commitment_id);

CREATE TABLE IF NOT EXISTS commitment_cycles (
  commitment_id INTEGER NOT NULL REFERENCES commitments(id) ON DELETE CASCADE,
  month TEXT NOT NULL,
  paid_at TEXT NOT NULL,
  PRIMARY KEY (commitment_id, month)
);

CREATE TABLE IF NOT EXISTS commitment_payment_links (
  commitment_id INTEGER NOT NULL,
  month TEXT NOT NULL,
  transaction_id INTEGER NOT NULL UNIQUE REFERENCES transactions(id),
  link_source TEXT NOT NULL CHECK (link_source IN ('profile', 'receipt')),
  rule_id INTEGER REFERENCES commitment_rules(id),
  linked_at TEXT NOT NULL,
  PRIMARY KEY (commitment_id, month),
  FOREIGN KEY (commitment_id, month) REFERENCES commitment_cycles(commitment_id, month) ON DELETE CASCADE,
  CHECK ((link_source = 'profile' AND rule_id IS NOT NULL) OR (link_source = 'receipt' AND rule_id IS NULL))
);
`;

const BACKFILL_DESCRIPTOR = [
  "backfill:0007_commitments_model:v1",
  "1.resolve_or_create_other_category_for_distinct_bills_users",
  "2.resolve_or_create_general_group_for_bills_and_null_group_recurring_expenses_users",
  "3.copy_bills_preserving_id_and_bump_sqlite_sequence_to_bills_seq",
  "4.copy_bill_payments_to_commitment_cycles",
  "5.copy_payment_profiles_to_commitment_rules",
  "6.copy_bill_payment_links_to_commitment_payment_links_profile",
  "7.copy_bill_receipt_links_to_commitment_payment_links_receipt_or_ignore",
  "8.copy_recurring_expenses_normalizing_name_and_synthesizing_match_key_rules(merchant,transfer-to,transfer,payment)"
].join("\n");

type SynthesizedRule = {
  status: "confirmed" | "provisional";
  rules: Array<
    | { kind: "merchant_prefix"; value: string; bank: ""; currencyCode: string }
    | { kind: "transfer"; value: string; bank: ""; currencyCode: string }
    | { kind: "transfer_amount"; value: ""; bank: ""; currencyCode: string; amountMinor: number }
    | { kind: "bill_payment"; value: string; bank: ""; currencyCode: string; amountMinor: number }
  >;
};

function synthesizeRuleFromMatchKey(matchKey: string, currencyCode: string): SynthesizedRule | null {
  if (matchKey.startsWith("merchant:")) {
    const value = matchKey.slice("merchant:".length).trim();
    if (value.length < 3 || value.length > 120) return null;
    return {
      status: "confirmed",
      rules: [{ kind: "merchant_prefix", value, bank: "", currencyCode }]
    };
  }

  const transferToMatch = /^transfer-to:(\d{3,4}):([A-Z]{3})$/.exec(matchKey);
  if (transferToMatch) {
    return {
      status: "provisional",
      rules: [{ kind: "transfer", value: transferToMatch[1], bank: "", currencyCode: transferToMatch[2] }]
    };
  }

  const transferAmountMatch = /^transfer:([A-Z]{3}):(\d+)$/.exec(matchKey);
  if (transferAmountMatch) {
    const amountMinor = Number(transferAmountMatch[2]);
    if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) return null;
    return {
      status: "provisional",
      rules: [{ kind: "transfer_amount", value: "", bank: "", currencyCode: transferAmountMatch[1], amountMinor }]
    };
  }

  if (matchKey.startsWith("payment:")) {
    // Parse from the right: payment:<net>:<cur>:<amt> (network name may contain colons).
    const parts = matchKey.split(":");
    if (parts.length < 4) return null;
    const amtRaw = parts[parts.length - 1];
    const cur = parts[parts.length - 2];
    const net = parts.slice(1, -2).join(":").trim();
    if (net.length < 1 || net.length > 120 || !/^[A-Z]{3}$/.test(cur) || !/^\d+$/.test(amtRaw)) return null;
    const amountMinor = Number(amtRaw);
    if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) return null;
    return {
      status: "provisional",
      rules: [{ kind: "bill_payment", value: net, bank: "", currencyCode: cur, amountMinor }]
    };
  }

  return null;
}

function normalizeName(description: string, id: number): string {
  const trimmed = description.trim();
  if (trimmed.length === 0) return `Recurring #${id}`;
  return trimmed.slice(0, 120);
}

function backfillCommitments(db: DatabaseSync): void {
  const now = new Date().toISOString();

  // 1. Scoped "Other" expense category ONLY for users that have rows in bills.
  const otherCategoryByUser = new Map<string, number>();
  const billUsers = db.prepare("SELECT DISTINCT user_id FROM bills").all() as Array<{ user_id: string }>;
  const findOtherCat = db.prepare(
    "SELECT id FROM categories WHERE user_id = ? AND type = 'expense' AND is_active = 1 AND lower(name) = 'other' ORDER BY id LIMIT 1"
  );
  const insertOtherCat = db.prepare(
    "INSERT INTO categories (user_id, name, type, is_active, sort_order, created_at) VALUES (?, 'Other', 'expense', 1, 9999, ?)"
  );
  for (const { user_id: userId } of billUsers) {
    const existing = findOtherCat.get(userId) as { id: number } | undefined;
    if (existing) {
      otherCategoryByUser.set(userId, existing.id);
    } else {
      const inserted = insertOtherCat.run(userId, now);
      otherCategoryByUser.set(userId, Number(inserted.lastInsertRowid));
    }
  }

  // 2. Scoped "General" expense group ONLY for users in bills or recurring_expenses with NULL group_id.
  const generalGroupByUser = new Map<string, number>();
  const groupUsers = db
    .prepare(
      "SELECT DISTINCT user_id FROM bills UNION SELECT DISTINCT user_id FROM recurring_expenses WHERE group_id IS NULL"
    )
    .all() as Array<{ user_id: string }>;
  const findGeneralGroup = db.prepare(
    "SELECT id FROM expense_groups WHERE user_id = ? AND lower(name) = 'general' ORDER BY is_active DESC, id LIMIT 1"
  );
  const insertGeneralGroup = db.prepare(
    "INSERT INTO expense_groups (user_id, name, is_active, created_at) VALUES (?, 'General', 1, ?)"
  );
  for (const { user_id: userId } of groupUsers) {
    const existing = findGeneralGroup.get(userId) as { id: number } | undefined;
    if (existing) {
      generalGroupByUser.set(userId, existing.id);
    } else {
      const inserted = insertGeneralGroup.run(userId, now);
      generalGroupByUser.set(userId, Number(inserted.lastInsertRowid));
    }
  }

  // 3. Backfill bills FIRST preserving commitments.id = bills.id.
  const insertBillCommitment = db.prepare(`
    INSERT OR IGNORE INTO commitments (
      id, user_id, name, payment_mode, budget_role, category_id, group_id,
      currency_code, amount_minor, fx_rate_to_base, frequency,
      due_day, start_date, end_date, is_active,
      legacy_bill_id, legacy_expense_id, created_at, updated_at
    )
    SELECT
      id, user_id, name, 'manual', 'not_budgeted', ?, ?,
      currency_code, amount_minor, NULL, 'monthly',
      due_day,
      CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*' THEN substr(created_at, 1, 10) ELSE '1970-01-01' END,
      NULL, is_active,
      id, NULL, created_at, updated_at
    FROM bills
    WHERE user_id = ?
  `);
  for (const { user_id: userId } of billUsers) {
    insertBillCommitment.run(otherCategoryByUser.get(userId)!, generalGroupByUser.get(userId)!, userId);
  }

  // Bump sqlite_sequence for commitments to at least bills' sequence so deleted bill IDs are never reused.
  const hasSeqTable = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'")
    .get();
  if (hasSeqTable) {
    const billsSeqRow = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'bills'").get() as
      | { seq: number }
      | undefined;
    const billsSeq = billsSeqRow?.seq ?? 0;
    if (billsSeq > 0) {
      const commitmentsSeqRow = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'commitments'").get() as
        | { seq: number }
        | undefined;
      if (commitmentsSeqRow) {
        if (commitmentsSeqRow.seq < billsSeq) {
          db.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = 'commitments'").run(billsSeq);
        }
      } else {
        db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('commitments', ?)").run(billsSeq);
      }
    }
  }

  // 4. Backfill bill_payments -> commitment_cycles.
  db.exec(`
    INSERT OR IGNORE INTO commitment_cycles (commitment_id, month, paid_at)
    SELECT bp.bill_id, bp.month, bp.paid_at
    FROM bill_payments bp
    JOIN commitments c ON c.id = bp.bill_id
  `);

  // 5. Backfill payment_profiles -> commitment_rules.
  db.exec(`
    INSERT INTO commitment_rules (
      user_id, commitment_id, name, status, rules_json, is_active, legacy_profile_id, created_at, updated_at
    )
    SELECT
      pp.user_id, pp.bill_id, pp.name, pp.status, pp.rules_json, pp.is_active, pp.id, pp.created_at, pp.updated_at
    FROM payment_profiles pp
    JOIN commitments c ON c.id = pp.bill_id
    WHERE NOT EXISTS (
      SELECT 1 FROM commitment_rules cr WHERE cr.legacy_profile_id = pp.id
    )
  `);

  // 6. Backfill bill_payment_links -> commitment_payment_links (profile).
  db.exec(`
    INSERT OR IGNORE INTO commitment_payment_links (
      commitment_id, month, transaction_id, link_source, rule_id, linked_at
    )
    SELECT
      bpl.bill_id, bpl.month, bpl.transaction_id, 'profile', cr.id, bpl.linked_at
    FROM bill_payment_links bpl
    JOIN commitment_rules cr ON cr.legacy_profile_id = bpl.profile_id
    JOIN commitment_cycles cc ON cc.commitment_id = bpl.bill_id AND cc.month = bpl.month
  `);

  // 7. Backfill bill_receipt_links -> commitment_payment_links (receipt, INSERT OR IGNORE).
  db.exec(`
    INSERT OR IGNORE INTO commitment_payment_links (
      commitment_id, month, transaction_id, link_source, rule_id, linked_at
    )
    SELECT
      brl.bill_id, brl.month, brl.transaction_id, 'receipt', NULL, brl.linked_at
    FROM bill_receipt_links brl
    JOIN commitment_cycles cc ON cc.commitment_id = brl.bill_id AND cc.month = brl.month
  `);

  // 8. Backfill recurring_expenses without explicit id, normalizing names & synthesizing match_key rules.
  const recurringRows = db
    .prepare(`
      SELECT
        id, user_id, category_id, group_id, description, currency_code, amount_minor,
        fx_rate_to_base, frequency, custom_interval, custom_unit, custom_anchor,
        custom_day_of_month, custom_day_of_week, is_optional, start_date, end_date,
        is_active, created_at, updated_at, match_key
      FROM recurring_expenses
      ORDER BY id
    `)
    .all() as Array<{
    id: number;
    user_id: string;
    category_id: number;
    group_id: number | null;
    description: string;
    currency_code: string;
    amount_minor: number;
    fx_rate_to_base: number | null;
    frequency: string;
    custom_interval: number | null;
    custom_unit: string | null;
    custom_anchor: string | null;
    custom_day_of_month: number | null;
    custom_day_of_week: number | null;
    is_optional: number;
    start_date: string;
    end_date: string | null;
    is_active: number;
    created_at: string;
    updated_at: string;
    match_key: string | null;
  }>;

  const hasLegacyExpense = db.prepare(
    "SELECT 1 FROM commitments WHERE user_id = ? AND legacy_expense_id = ?"
  );
  const insertRecurringCommitment = db.prepare(`
    INSERT INTO commitments (
      user_id, name, payment_mode, budget_role, category_id, group_id,
      currency_code, amount_minor, fx_rate_to_base, frequency,
      custom_interval, custom_unit, custom_anchor, custom_day_of_month, custom_day_of_week,
      due_day, start_date, end_date, is_active,
      legacy_bill_id, legacy_expense_id, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL, ?, ?, ?)
  `);
  const insertSynthesizedRule = db.prepare(`
    INSERT INTO commitment_rules (
      user_id, commitment_id, name, status, rules_json, is_active, legacy_profile_id, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, 1, NULL, ?, ?)
  `);

  for (const row of recurringRows) {
    if (hasLegacyExpense.get(row.user_id, row.id)) continue;
    const name = normalizeName(row.description, row.id);
    const synthesized = row.match_key !== null ? synthesizeRuleFromMatchKey(row.match_key, row.currency_code) : null;
    const paymentMode = synthesized !== null ? "automatic" : "budget_only";
    const budgetRole = row.is_optional === 1 ? "optional" : "committed";
    const groupId = row.group_id ?? generalGroupByUser.get(row.user_id) ?? null;

    const inserted = insertRecurringCommitment.run(
      row.user_id,
      name,
      paymentMode,
      budgetRole,
      row.category_id,
      groupId,
      row.currency_code,
      row.amount_minor,
      row.fx_rate_to_base,
      row.frequency,
      row.custom_interval,
      row.custom_unit,
      row.custom_anchor,
      row.custom_day_of_month,
      row.custom_day_of_week,
      row.start_date,
      row.end_date,
      row.is_active,
      row.id,
      row.created_at,
      row.updated_at
    );
    const commitmentId = Number(inserted.lastInsertRowid);

    if (synthesized) {
      insertSynthesizedRule.run(
        row.user_id,
        commitmentId,
        name,
        synthesized.status,
        JSON.stringify(synthesized.rules),
        row.created_at,
        row.updated_at
      );
    }
  }
}

export const commitmentsModelMigration: Migration = {
  version: 7,
  name: "0007_commitments_model",
  mode: "transaction",
  source: `${DDL_SQL}\n-- ${BACKFILL_DESCRIPTOR}`,
  up(db) {
    db.exec(DDL_SQL);
    backfillCommitments(db);
  }
};
