import type { DatabaseSync } from "node:sqlite";
import { ensureColumn, rollbackQuietly } from "./helpers";
import type { Migration } from "./types";

// Brings a database created by the old hand-written migrate() up to the baseline
// shape: the columns it added over time with ALTER TABLE and the one-off rebuild
// of recurring_expenses. On a fresh database every step is a no-op (0001 already
// created the full tables).
//
// Resumable, not transactional: each ALTER autocommits on its own, and the
// rebuild needs PRAGMA foreign_keys = OFF, which is ignored inside a transaction.
// An ALTER … CHECK followed by an UPDATE in one transaction is also what fails on
// the production disk (OBS-012). Every step checks before acting, so an
// interrupted run is completed on the next start.
//
// transactions.payment_method is not here: 0003 (payment_method_backfill) owns
// that column together with its backfill.

type Step =
  | { kind: "column"; table: string; column: string; definition: string }
  | { kind: "rebuild_recurring_expenses"; sql: string };

const RECURRING_EXPENSES_REBUILD = `
PRAGMA foreign_keys = OFF;
BEGIN;

CREATE TABLE recurring_expenses_new (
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
  updated_at TEXT NOT NULL
);

INSERT INTO recurring_expenses_new (
  id, user_id, category_id, group_id, description, currency_code, amount_minor,
  fx_rate_to_base, frequency, custom_interval, custom_unit, custom_anchor,
  custom_day_of_month, custom_day_of_week, is_optional, start_date, end_date,
  is_active, created_at, updated_at
)
SELECT
  id, user_id, category_id, NULL, description, currency_code, amount_minor,
  fx_rate_to_base, frequency, NULL, NULL, NULL, NULL, NULL,
  COALESCE(is_optional, 0), start_date, end_date, is_active, created_at, updated_at
FROM recurring_expenses;

DROP TABLE recurring_expenses;
ALTER TABLE recurring_expenses_new RENAME TO recurring_expenses;

COMMIT;
PRAGMA foreign_keys = ON;
`;

// Order matters: is_optional must exist before the rebuild copies it, and the
// columns added after the rebuild (group_id, match_key) are not in its SELECT.
const STEPS: readonly Step[] = [
  { kind: "column", table: "transactions", column: "kind", definition: "TEXT NOT NULL DEFAULT 'purchase' CHECK (kind IN ('purchase', 'transfer_out', 'transfer_in'))" },
  // Observation only (MEJ-002): nullable so older rows stay NULL ("not recorded").
  { kind: "column", table: "transactions", column: "sender_auth", definition: "TEXT CHECK (sender_auth IS NULL OR sender_auth IN ('pass', 'fail', 'none'))" },
  { kind: "column", table: "splitwise_imports", column: "category_id", definition: "INTEGER REFERENCES categories(id)" },
  { kind: "column", table: "splitwise_sync_account", column: "updated_watermark", definition: "TEXT" },
  { kind: "column", table: "splitwise_sync_account", column: "full_synced_at", definition: "TEXT" },
  { kind: "column", table: "users", column: "username", definition: "TEXT" },
  { kind: "column", table: "users", column: "password_hash", definition: "TEXT" },
  { kind: "column", table: "users", column: "password_salt", definition: "TEXT" },
  { kind: "column", table: "transactions", column: "is_bill_payment", definition: "INTEGER NOT NULL DEFAULT 0 CHECK (is_bill_payment IN (0, 1))" },
  { kind: "column", table: "transactions", column: "is_refund", definition: "INTEGER NOT NULL DEFAULT 0 CHECK (is_refund IN (0, 1))" },
  { kind: "column", table: "transactions", column: "counterparty_bank", definition: "TEXT CHECK (counterparty_bank IS NULL OR length(counterparty_bank) BETWEEN 1 AND 60)" },
  { kind: "column", table: "transactions", column: "counterparty_last4", definition: "TEXT CHECK (counterparty_last4 IS NULL OR (length(counterparty_last4) BETWEEN 3 AND 4 AND counterparty_last4 NOT GLOB '*[^0-9]*'))" },
  { kind: "column", table: "recurring_expenses", column: "is_optional", definition: "INTEGER NOT NULL DEFAULT 0 CHECK (is_optional IN (0, 1))" },
  { kind: "column", table: "categories", column: "sort_order", definition: "INTEGER NOT NULL DEFAULT 0" },
  { kind: "column", table: "income_items", column: "frequency", definition: "TEXT NOT NULL DEFAULT 'monthly' CHECK (frequency IN ('weekly', 'biweekly', 'monthly', 'quarterly', 'yearly', 'custom'))" },
  { kind: "column", table: "income_items", column: "custom_interval", definition: "INTEGER CHECK (custom_interval IS NULL OR custom_interval > 0)" },
  { kind: "column", table: "income_items", column: "custom_unit", definition: "TEXT CHECK (custom_unit IS NULL OR custom_unit IN ('weeks', 'months', 'years'))" },
  { kind: "column", table: "income_items", column: "custom_anchor", definition: "TEXT CHECK (custom_anchor IS NULL OR custom_anchor IN ('day_of_month', 'day_of_week'))" },
  { kind: "column", table: "income_items", column: "custom_day_of_month", definition: "INTEGER CHECK (custom_day_of_month IS NULL OR custom_day_of_month BETWEEN 1 AND 31)" },
  { kind: "column", table: "income_items", column: "custom_day_of_week", definition: "INTEGER CHECK (custom_day_of_week IS NULL OR custom_day_of_week BETWEEN 0 AND 6)" },
  { kind: "column", table: "income_items", column: "start_date", definition: "TEXT NOT NULL DEFAULT '1970-01-01'" },
  { kind: "column", table: "income_items", column: "end_date", definition: "TEXT" },
  { kind: "rebuild_recurring_expenses", sql: RECURRING_EXPENSES_REBUILD },
  { kind: "column", table: "recurring_expenses", column: "group_id", definition: "INTEGER REFERENCES expense_groups(id)" },
  { kind: "column", table: "recurring_expenses", column: "match_key", definition: "TEXT" }
];

/** The rebuild is needed only on databases from before custom recurrence existed. */
function recurringExpensesNeedRebuild(db: DatabaseSync): boolean {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'recurring_expenses'").get() as
    | { sql: string }
    | undefined;
  return !(row?.sql.includes("'custom'") && row.sql.includes("custom_interval") && row.sql.includes("custom_day_of_week"));
}

export const legacyColumnConvergence: Migration = {
  version: 2,
  name: "0002_legacy_column_convergence",
  mode: "resumable",
  source: JSON.stringify(STEPS),
  up(db) {
    for (const step of STEPS) {
      if (step.kind === "column") {
        ensureColumn(db, step.table, step.column, step.definition);
      } else if (recurringExpensesNeedRebuild(db)) {
        try {
          db.exec(step.sql);
        } catch (error) {
          // Leave the connection as it was found: no open transaction, foreign keys enforced.
          rollbackQuietly(db);
          db.exec("PRAGMA foreign_keys = ON;");
          throw error;
        }
      }
    }
  }
};
