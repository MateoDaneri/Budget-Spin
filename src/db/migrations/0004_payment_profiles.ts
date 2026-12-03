import type { Migration } from "./types";

// Payment profiles and explicit bill-payment allocations (from perfiles-pagos).
// Keep comments outside the table bodies: SQLite stores the body text in
// sqlite_master, and the schema parity test reads it.
const SQL = `
CREATE TABLE IF NOT EXISTS payment_profiles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bill_id INTEGER NOT NULL REFERENCES bills(id),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  status TEXT NOT NULL CHECK (status IN ('confirmed', 'provisional')),
  rules_json TEXT NOT NULL CHECK (json_valid(rules_json)),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS payment_profiles_owner ON payment_profiles(user_id, bill_id);

CREATE TABLE IF NOT EXISTS bill_payment_links (
  bill_id INTEGER NOT NULL,
  month TEXT NOT NULL,
  transaction_id INTEGER NOT NULL UNIQUE REFERENCES transactions(id),
  profile_id INTEGER NOT NULL REFERENCES payment_profiles(id),
  linked_at TEXT NOT NULL,
  PRIMARY KEY (bill_id, month),
  FOREIGN KEY (bill_id, month) REFERENCES bill_payments(bill_id, month) ON DELETE CASCADE
);
`;

export const paymentProfilesMigration: Migration = {
  version: 4,
  name: "0004_payment_profiles",
  mode: "transaction",
  source: SQL,
  up(db) {
    db.exec(SQL);
  }
};
