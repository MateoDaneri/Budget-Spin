import { ensureColumn } from "./helpers";
import type { Migration } from "./types";

// Credit/debit per purchase. Before the column existed the method was not stored;
// the owner confirmed that, in the imported history, purchases with card details
// are credit and those without are debit. Later rows are set from the notice
// subject at import and are never rewritten here.
//
// The name is the marker the hand-written migrate() already recorded in
// production: databases that have it skip this step, so it is never renamed.
//
// No wrapping transaction on purpose (OBS-012): with SQLite in WAL mode on btrfs
// an ALTER … CHECK followed by an UPDATE inside one transaction fails with
// "disk I/O error". The column is added on its own, the UPDATE runs in bounded
// chunks that each autocommit, and the marker is written last. An interruption
// anywhere is completed on the next start (`payment_method IS NULL` selects only
// what is left). migrate.mjs runs before the server, so no import interleaves.

const COLUMN_DEFINITION = "TEXT CHECK (payment_method IS NULL OR payment_method IN ('credit', 'debit'))";
const CHUNK_SIZE = 500;
const CHUNK_UPDATE = `UPDATE transactions SET payment_method = CASE WHEN card_last4 IS NOT NULL THEN 'credit' ELSE 'debit' END WHERE id IN (SELECT id FROM transactions WHERE kind = 'purchase' AND payment_method IS NULL ORDER BY id LIMIT ${CHUNK_SIZE})`;

export const paymentMethodBackfill: Migration = {
  version: 3,
  name: "payment_method_backfill",
  mode: "resumable",
  source: JSON.stringify({ column: COLUMN_DEFINITION, update: CHUNK_UPDATE }),
  up(db) {
    ensureColumn(db, "transactions", "payment_method", COLUMN_DEFINITION);
    const update = db.prepare(CHUNK_UPDATE);
    // Each chunk turns every selected NULL into a value, so the loop ends when none is left.
    let changed: number;
    do {
      changed = Number(update.run().changes);
    } while (changed > 0);
  }
};
