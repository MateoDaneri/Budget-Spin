import { ensureColumn } from "./helpers";
import type { Migration } from "./types";

const COLUMN_STEPS = [
  {
    table: "splitwise_imports",
    column: "counterparty_id",
    definition: "INTEGER CHECK (counterparty_id IS NULL OR counterparty_id > 0)"
  },
  {
    table: "contacts",
    column: "splitwise_counterparty_id",
    definition: "INTEGER CHECK (splitwise_counterparty_id IS NULL OR splitwise_counterparty_id > 0)"
  }
] as const;

const TABLES_SQL = `
CREATE TABLE IF NOT EXISTS splitwise_counterparties (
  account_id INTEGER NOT NULL,
  counterparty_id INTEGER NOT NULL CHECK (counterparty_id > 0),
  display_name TEXT NOT NULL CHECK (length(display_name) BETWEEN 1 AND 80),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (account_id, counterparty_id)
);

CREATE TABLE IF NOT EXISTS splitwise_settlement_links (
  transaction_id INTEGER NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  account_id INTEGER NOT NULL,
  expense_id INTEGER NOT NULL,
  linked_at TEXT NOT NULL,
  PRIMARY KEY (transaction_id, account_id, expense_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS splitwise_settlement_links_transaction_idx
  ON splitwise_settlement_links(transaction_id);
CREATE UNIQUE INDEX IF NOT EXISTS splitwise_settlement_links_expense_idx
  ON splitwise_settlement_links(account_id, expense_id);

CREATE TABLE IF NOT EXISTS splitwise_settlement_exclusions (
  transaction_id INTEGER NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  account_id INTEGER NOT NULL,
  expense_id INTEGER NOT NULL,
  PRIMARY KEY (transaction_id, account_id, expense_id)
);
`;

const RESET_FULL_SYNC_SQL = "UPDATE splitwise_sync_account SET full_synced_at = NULL WHERE singleton = 1;";

export const splitwiseSettlementLinksMigration: Migration = {
  version: 11,
  name: "0011_splitwise_settlement_links",
  mode: "resumable",
  source: JSON.stringify({ COLUMN_STEPS, TABLES_SQL, RESET_FULL_SYNC_SQL }),
  up(db) {
    for (const step of COLUMN_STEPS) {
      ensureColumn(db, step.table, step.column, step.definition);
    }
    db.exec(TABLES_SQL);
    db.exec(RESET_FULL_SYNC_SQL);
  }
};
