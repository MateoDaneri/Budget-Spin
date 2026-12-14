import { ensureColumn } from "./helpers";
import type { Migration } from "./types";

const STEP = {
  kind: "column",
  table: "commitments",
  column: "is_card_payment",
  definition: "INTEGER NOT NULL DEFAULT 0 CHECK (is_card_payment IN (0, 1))"
} as const;

export const cardPaymentCommitmentMigration: Migration = {
  version: 8,
  name: "0008_card_payment_commitment",
  mode: "resumable",
  source: JSON.stringify(STEP),
  up(db) {
    ensureColumn(db, STEP.table, STEP.column, STEP.definition);
  }
};
