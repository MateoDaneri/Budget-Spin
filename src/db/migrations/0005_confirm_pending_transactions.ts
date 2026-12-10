import type { Migration } from "./types";

// Imported notices no longer require manual confirmation: normalize any
// historical pending rows to confirmed while keeping transaction_reviews
// (discard/restore) intact.
const SQL = `
UPDATE transactions SET status = 'confirmed' WHERE status = 'pending';
`;

export const confirmPendingTransactionsMigration: Migration = {
  version: 5,
  name: "0005_confirm_pending_transactions",
  mode: "transaction",
  source: SQL,
  up(db) {
    db.exec(SQL);
  }
};
