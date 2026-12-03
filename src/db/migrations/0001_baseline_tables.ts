import type { Migration } from "./types";

// Baseline: every table and index as of the switch to versioned migrations, in
// their current shape. Only CREATE … IF NOT EXISTS: on a fresh database it builds
// the whole schema atomically; on a database created by the old hand-written
// migrate() it creates only the tables that are missing and touches nothing else.
// Columns that older databases lack are added by 0002 (outside a transaction).
// Keep comments outside the table bodies: SQLite stores the body text in
// sqlite_master, and the schema parity test reads it.
const SQL = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  username TEXT,
  password_hash TEXT,
  password_salt TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS currencies (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  symbol TEXT NOT NULL,
  minor_unit INTEGER NOT NULL,
  is_base INTEGER NOT NULL DEFAULT 0 CHECK (is_base IN (0, 1))
);

CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('income', 'expense')),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS expense_groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS income_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category_id INTEGER NOT NULL REFERENCES categories(id),
  description TEXT NOT NULL,
  currency_code TEXT NOT NULL REFERENCES currencies(code),
  amount_minor INTEGER NOT NULL CHECK (amount_minor >= 0),
  fx_rate_to_base REAL,
  frequency TEXT NOT NULL DEFAULT 'monthly' CHECK (frequency IN ('weekly', 'biweekly', 'monthly', 'quarterly', 'yearly', 'custom')),
  custom_interval INTEGER CHECK (custom_interval IS NULL OR custom_interval > 0),
  custom_unit TEXT CHECK (custom_unit IS NULL OR custom_unit IN ('weeks', 'months', 'years')),
  custom_anchor TEXT CHECK (custom_anchor IS NULL OR custom_anchor IN ('day_of_month', 'day_of_week')),
  custom_day_of_month INTEGER CHECK (custom_day_of_month IS NULL OR custom_day_of_month BETWEEN 1 AND 31),
  custom_day_of_week INTEGER CHECK (custom_day_of_week IS NULL OR custom_day_of_week BETWEEN 0 AND 6),
  start_date TEXT NOT NULL DEFAULT '1970-01-01',
  end_date TEXT,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS recurring_expenses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category_id INTEGER NOT NULL REFERENCES categories(id),
  group_id INTEGER REFERENCES expense_groups(id),
  description TEXT NOT NULL,
  currency_code TEXT NOT NULL REFERENCES currencies(code),
  amount_minor INTEGER NOT NULL CHECK (amount_minor >= 0),
  fx_rate_to_base REAL,
  frequency TEXT NOT NULL CHECK (frequency IN ('weekly', 'biweekly', 'monthly', 'quarterly', 'yearly', 'custom')),
  custom_interval INTEGER CHECK (custom_interval IS NULL OR custom_interval > 0),
  custom_unit TEXT CHECK (custom_unit IS NULL OR custom_unit IN ('weeks', 'months', 'years')),
  custom_anchor TEXT CHECK (custom_anchor IS NULL OR custom_anchor IN ('day_of_month', 'day_of_week')),
  custom_day_of_month INTEGER CHECK (custom_day_of_month IS NULL OR custom_day_of_month BETWEEN 1 AND 31),
  custom_day_of_week INTEGER CHECK (custom_day_of_week IS NULL OR custom_day_of_week BETWEEN 0 AND 6),
  is_optional INTEGER NOT NULL DEFAULT 0 CHECK (is_optional IN (0, 1)),
  start_date TEXT NOT NULL,
  end_date TEXT,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  match_key TEXT
);

CREATE TABLE IF NOT EXISTS monthly_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  month TEXT NOT NULL,
  total_income_base_minor INTEGER NOT NULL,
  total_expense_base_minor INTEGER NOT NULL,
  net_base_minor INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(user_id, month)
);

CREATE TABLE IF NOT EXISTS financial_plans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  target_date TEXT NOT NULL,
  currency_code TEXT NOT NULL REFERENCES currencies(code),
  target_amount_minor INTEGER NOT NULL CHECK (target_amount_minor >= 0),
  fx_rate_to_base REAL,
  notes TEXT,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS plan_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_id INTEGER NOT NULL REFERENCES financial_plans(id) ON DELETE CASCADE,
  description TEXT NOT NULL,
  currency_code TEXT NOT NULL REFERENCES currencies(code),
  amount_minor INTEGER NOT NULL CHECK (amount_minor >= 0),
  fx_rate_to_base REAL,
  is_done INTEGER NOT NULL DEFAULT 0 CHECK (is_done IN (0, 1)),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  txn_date TEXT NOT NULL,
  description TEXT NOT NULL,
  currency_code TEXT NOT NULL REFERENCES currencies(code),
  amount_minor INTEGER NOT NULL CHECK (amount_minor >= 0),
  category_id INTEGER REFERENCES categories(id),
  card_network TEXT,
  card_last4 TEXT,
  source TEXT NOT NULL DEFAULT 'itau_email',
  message_id TEXT,
  raw_excerpt TEXT,
  status TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed', 'pending')),
  created_at TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'purchase' CHECK (kind IN ('purchase', 'transfer_out', 'transfer_in')),
  sender_auth TEXT CHECK (sender_auth IS NULL OR sender_auth IN ('pass', 'fail', 'none')),
  payment_method TEXT CHECK (payment_method IS NULL OR payment_method IN ('credit', 'debit')),
  is_bill_payment INTEGER NOT NULL DEFAULT 0 CHECK (is_bill_payment IN (0, 1)),
  is_refund INTEGER NOT NULL DEFAULT 0 CHECK (is_refund IN (0, 1)),
  counterparty_bank TEXT CHECK (counterparty_bank IS NULL OR length(counterparty_bank) BETWEEN 1 AND 60),
  counterparty_last4 TEXT CHECK (counterparty_last4 IS NULL OR (length(counterparty_last4) BETWEEN 3 AND 4 AND counterparty_last4 NOT GLOB '*[^0-9]*'))
);

-- Idempotency: the email Message-ID is unique per notification, so re-processing
-- the same mail (poll overlap, retry) cannot insert a duplicate. A content hash is
-- deliberately NOT used as the unique key: two identical purchases (same merchant,
-- amount and day) are distinct transactions and must both be kept.
CREATE UNIQUE INDEX IF NOT EXISTS transactions_user_message_idx
  ON transactions(user_id, message_id);

CREATE TABLE IF NOT EXISTS transaction_reviews (
  transaction_id INTEGER PRIMARY KEY REFERENCES transactions(id) ON DELETE CASCADE,
  decision TEXT NOT NULL CHECK (decision IN ('confirmed', 'discarded')),
  reviewed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ingest_cursors (
  mailbox_key TEXT PRIMARY KEY,
  uid_validity TEXT NOT NULL,
  last_uid INTEGER NOT NULL CHECK (last_uid >= 0)
);

CREATE TABLE IF NOT EXISTS ingest_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  messages_seen INTEGER NOT NULL DEFAULT 0,
  inserted INTEGER NOT NULL DEFAULT 0,
  skipped INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('ok', 'error')),
  error TEXT
);

CREATE TABLE IF NOT EXISTS import_pair_exclusions (
  transaction_id INTEGER NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  account_id INTEGER NOT NULL,
  expense_id INTEGER NOT NULL,
  PRIMARY KEY (transaction_id, account_id, expense_id)
);

-- Pairs the owner confirmed by hand (MEJ-003). One confirmation per bank purchase and
-- per Splitwise expense; the unique indexes enforce it even if a check is bypassed.
CREATE TABLE IF NOT EXISTS import_pair_confirmations (
  transaction_id INTEGER NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  account_id INTEGER NOT NULL,
  expense_id INTEGER NOT NULL,
  PRIMARY KEY (transaction_id, account_id, expense_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS import_pair_confirmations_transaction_idx
  ON import_pair_confirmations(transaction_id);
CREATE UNIQUE INDEX IF NOT EXISTS import_pair_confirmations_expense_idx
  ON import_pair_confirmations(account_id, expense_id);

-- Incremental Splitwise sync: latest provider updated_at committed, and the last full pass.
CREATE TABLE IF NOT EXISTS splitwise_sync_account (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  account_id INTEGER NOT NULL,
  synced_at TEXT NOT NULL,
  updated_watermark TEXT,
  full_synced_at TEXT
);

CREATE TABLE IF NOT EXISTS splitwise_imports (
  account_id INTEGER NOT NULL,
  expense_id INTEGER NOT NULL,
  txn_date TEXT NOT NULL,
  description TEXT NOT NULL,
  currency TEXT NOT NULL,
  total TEXT NOT NULL,
  paid TEXT,
  owed TEXT,
  payment INTEGER NOT NULL CHECK (payment IN (0, 1)),
  deleted INTEGER NOT NULL CHECK (deleted IN (0, 1)),
  category_id INTEGER REFERENCES categories(id),
  PRIMARY KEY (account_id, expense_id)
);

CREATE TABLE IF NOT EXISTS import_category_rules (
  description_key TEXT PRIMARY KEY,
  category_id INTEGER NOT NULL REFERENCES categories(id)
);

CREATE TABLE IF NOT EXISTS splitwise_balance_observations (
  account_id INTEGER NOT NULL,
  observed_at TEXT NOT NULL,
  friend_id INTEGER NOT NULL,
  person TEXT NOT NULL,
  currency TEXT NOT NULL,
  amount TEXT NOT NULL,
  PRIMARY KEY (account_id, observed_at, friend_id, currency)
);

CREATE TABLE IF NOT EXISTS splitwise_activity_events (
  account_id INTEGER NOT NULL,
  event_id INTEGER NOT NULL,
  occurred_at TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  event_type INTEGER NOT NULL,
  expense_id INTEGER NOT NULL,
  actor_id INTEGER,
  PRIMARY KEY (account_id, event_id)
);

CREATE TABLE IF NOT EXISTS splitwise_activity_sync (
  account_id INTEGER PRIMARY KEY,
  first_observed_at TEXT NOT NULL,
  last_observed_at TEXT NOT NULL
);

-- Starting point of the running balance, one per currency: the amount at the END of as_of_date.
-- Balances themselves are never stored; they are recomputed from sources on every read.
CREATE TABLE IF NOT EXISTS opening_balances (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  currency_code TEXT NOT NULL REFERENCES currencies(code),
  amount_minor INTEGER NOT NULL,
  as_of_date TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, currency_code)
);

-- Bills the owner pays by hand each month (checklist). A bill repeats monthly; paid is per bill + month.
CREATE TABLE IF NOT EXISTS bills (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  amount_minor INTEGER CHECK (amount_minor IS NULL OR amount_minor > 0),
  currency_code TEXT REFERENCES currencies(code),
  due_day INTEGER CHECK (due_day IS NULL OR due_day BETWEEN 1 AND 31),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK ((amount_minor IS NULL) = (currency_code IS NULL))
);

CREATE TABLE IF NOT EXISTS bill_payments (
  bill_id INTEGER NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
  month TEXT NOT NULL,
  paid_at TEXT NOT NULL,
  PRIMARY KEY (bill_id, month)
);

-- Named transfer destinations. Keyed by the account's last digits only: Itaú prints the bank name
-- inconsistently, and one account can move pesos and dollars. is_own marks the owner's own accounts.
CREATE TABLE IF NOT EXISTS contacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  last4 TEXT NOT NULL CHECK (length(last4) BETWEEN 3 AND 4 AND last4 NOT GLOB '*[^0-9]*'),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  is_own INTEGER NOT NULL DEFAULT 0 CHECK (is_own IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (user_id, last4)
);

-- Card statement summaries (bounded totals per currency) and "aviso de pago de tarjeta" notices.
CREATE TABLE IF NOT EXISTS card_statements (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  issued_on TEXT NOT NULL,
  due_date TEXT NOT NULL,
  total_uyu_minor INTEGER,
  total_usd_minor INTEGER,
  CHECK (total_uyu_minor IS NOT NULL OR total_usd_minor IS NOT NULL),
  PRIMARY KEY (user_id, message_id)
);

CREATE TABLE IF NOT EXISTS card_payments (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  paid_at TEXT NOT NULL,
  PRIMARY KEY (user_id, message_id)
);

-- Manual corrections to the running balance. Added or deleted, never edited; the note is the trail.
CREATE TABLE IF NOT EXISTS balance_adjustments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  currency_code TEXT NOT NULL REFERENCES currencies(code),
  amount_minor INTEGER NOT NULL CHECK (amount_minor <> 0),
  adjustment_date TEXT NOT NULL,
  note TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`;

export const baselineTables: Migration = {
  version: 1,
  name: "0001_baseline_tables",
  mode: "transaction",
  source: SQL,
  up(db) {
    db.exec(SQL);
  }
};
