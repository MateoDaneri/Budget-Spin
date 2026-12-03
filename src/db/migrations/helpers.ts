import type { DatabaseSync } from "node:sqlite";

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

/** Identifiers come from migration constants, never from input; the check keeps it that way. */
function assertIdentifier(value: string): string {
  if (!IDENTIFIER.test(value)) throw new Error(`Invalid SQL identifier in migration: ${value}`);
  return value;
}

export function hasColumn(db: DatabaseSync, tableName: string, columnName: string): boolean {
  const columns = db.prepare(`PRAGMA table_info(${assertIdentifier(tableName)})`).all() as Array<{ name: string }>;
  return columns.some((column) => column.name === columnName);
}

/** Adds a column only when missing. Each ALTER autocommits on its own (no wrapping transaction). */
export function ensureColumn(db: DatabaseSync, tableName: string, columnName: string, definition: string): void {
  if (!hasColumn(db, tableName, columnName)) {
    db.exec(`ALTER TABLE ${assertIdentifier(tableName)} ADD COLUMN ${assertIdentifier(columnName)} ${definition}`);
  }
}

/**
 * Rolls back an open transaction without masking the error that caused it. When
 * SQLite has already closed the transaction (OBS-012: "cannot rollback - no
 * transaction is active"), a second error here would hide the original one.
 */
export function rollbackQuietly(db: DatabaseSync): void {
  try {
    if (db.isTransaction) db.exec("ROLLBACK");
  } catch {
    // The original error is the one worth reporting; it is rethrown by the caller.
  }
}
