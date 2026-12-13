import type { Migration } from "./types";

// Direct receipt-to-bill links for imported PDF receipts (mutually exclusive with
// bill_payment_links at the application layer). Keep comments outside the table
// body: SQLite stores the body text in sqlite_master, and the schema parity test reads it.
const SQL = `
CREATE TABLE IF NOT EXISTS bill_receipt_links (
  bill_id INTEGER NOT NULL,
  month TEXT NOT NULL,
  transaction_id INTEGER NOT NULL UNIQUE REFERENCES transactions(id),
  linked_at TEXT NOT NULL,
  PRIMARY KEY (bill_id, month),
  FOREIGN KEY (bill_id, month) REFERENCES bill_payments(bill_id, month) ON DELETE CASCADE
);
`;

export const receiptLinksMigration: Migration = {
  version: 6,
  name: "0006_receipt_links",
  mode: "transaction",
  source: SQL,
  up(db) {
    db.exec(SQL);
  }
};
