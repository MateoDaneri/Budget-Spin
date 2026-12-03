import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { getDb } from "./client";
import { MIGRATIONS, type Migration } from "./migrations";
import { hasColumn, rollbackQuietly } from "./migrations/helpers";

/**
 * Ordered, versioned migration runner backed by `schema_migrations`.
 *
 * Ledger: one row per applied migration (name, applied_at, checksum). Databases
 * created by the old hand-written migrate() have the table without `checksum`
 * and may hold the `payment_method_backfill` marker; the column is added in
 * place and that row keeps its original applied_at and a NULL checksum (nobody
 * can attest which code produced it, so it is not verified).
 *
 * On every run, before applying anything, each recorded migration that has a
 * checksum is compared against the SHA-256 of its declared canonical descriptor
 * (`migration.source` — its SQL or serialized declarative step list): any
 * difference throws (fail closed), catching accidental edits to an applied
 * migration's declared DDL/steps or tampering in `schema_migrations`. Checksums
 * cover `migration.source` only; they do not hash arbitrary TypeScript helper
 * code outside `source` (bundle integrity is enforced by the immutable image).
 * Ledger rows for names this build does not know (a newer release, then a
 * rollback) are kept and ignored, so a previous image can still start.
 */

export type AppliedMigration = {
  name: string;
  appliedAt: string;
  checksum: string | null;
  /** Position in this build's registry; null for a name this build does not know. */
  version: number | null;
};

export class MigrationChecksumError extends Error {
  constructor(name: string, recorded: string, current: string) {
    super(
      `Migration "${name}" was applied with source checksum ${recorded} but this build has ${current}. ` +
        "The applied migration's declared source or the schema_migrations ledger changed; " +
        "do not overwrite the checksum—verify the deployed image version or add a new migration."
    );
    this.name = "MigrationChecksumError";
  }
}

const checksums = new WeakMap<Migration, string>();

export function migrationChecksum(migration: Migration): string {
  let value = checksums.get(migration);
  if (value === undefined) {
    value = crypto.createHash("sha256").update(migration.source, "utf8").digest("hex");
    checksums.set(migration, value);
  }
  return value;
}

function assertRegistry(migrations: readonly Migration[]): void {
  const names = new Set<string>();
  migrations.forEach((migration, index) => {
    if (migration.version !== index + 1) {
      throw new Error(`Migration registry out of order: "${migration.name}" has version ${migration.version}, expected ${index + 1}.`);
    }
    if (names.has(migration.name)) throw new Error(`Duplicate migration name "${migration.name}".`);
    names.add(migration.name);
  });
}

function ledgerExists(db: DatabaseSync): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get() !== undefined;
}

/** Creates the ledger, or upgrades the pre-versioned (name, applied_at) one in place. */
function ensureLedger(db: DatabaseSync): void {
  db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL, checksum TEXT)");
  if (!hasColumn(db, "schema_migrations", "checksum")) {
    db.exec("ALTER TABLE schema_migrations ADD COLUMN checksum TEXT");
  }
}

function readLedger(db: DatabaseSync): Map<string, string | null> {
  const rows = db.prepare("SELECT name, checksum FROM schema_migrations").all() as Array<{ name: string; checksum: string | null }>;
  return new Map(rows.map((row) => [row.name, row.checksum]));
}

function record(db: DatabaseSync, migration: Migration): void {
  db.prepare("INSERT OR IGNORE INTO schema_migrations (name, applied_at, checksum) VALUES (?, ?, ?)").run(
    migration.name,
    new Date().toISOString(),
    migrationChecksum(migration)
  );
}

function applyInTransaction(db: DatabaseSync, migration: Migration): boolean {
  // IMMEDIATE takes the write lock up front: a second process blocks here instead
  // of failing halfway, and sees the row the first one committed.
  db.exec("BEGIN IMMEDIATE");
  try {
    if (db.prepare("SELECT 1 FROM schema_migrations WHERE name = ?").get(migration.name) !== undefined) {
      db.exec("COMMIT");
      return false;
    }
    migration.up(db);
    record(db, migration);
    db.exec("COMMIT");
    return true;
  } catch (error) {
    rollbackQuietly(db);
    throw new Error(`Migration "${migration.name}" failed and was rolled back: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error
    });
  }
}

/**
 * Verifies recorded checksums, then applies every registered migration that is
 * not in the ledger, in registry order. Returns the names applied in this call.
 */
export function runMigrations(db: DatabaseSync = getDb(), migrations: readonly Migration[] = MIGRATIONS): string[] {
  assertRegistry(migrations);
  ensureLedger(db);

  const ledger = readLedger(db);
  for (const migration of migrations) {
    const recorded = ledger.get(migration.name);
    if (recorded === undefined || recorded === null) continue;
    const current = migrationChecksum(migration);
    if (recorded !== current) throw new MigrationChecksumError(migration.name, recorded, current);
  }

  const applied: string[] = [];
  for (const migration of migrations) {
    if (ledger.has(migration.name)) continue;
    if (migration.mode === "transaction") {
      if (applyInTransaction(db, migration)) applied.push(migration.name);
    } else {
      // Idempotent steps, recorded only once they all succeeded (resumable).
      migration.up(db);
      record(db, migration);
      applied.push(migration.name);
    }
  }
  return applied;
}

/** The ledger, oldest first. Empty for a database that was never migrated. */
export function listAppliedMigrations(db: DatabaseSync = getDb(), migrations: readonly Migration[] = MIGRATIONS): AppliedMigration[] {
  if (!ledgerExists(db)) return [];
  const checksumColumn = hasColumn(db, "schema_migrations", "checksum") ? "checksum" : "NULL";
  const rows = db
    .prepare(`SELECT name, applied_at AS appliedAt, ${checksumColumn} AS checksum FROM schema_migrations ORDER BY applied_at, rowid`)
    .all() as Array<{ name: string; appliedAt: string; checksum: string | null }>;
  const versions = new Map(migrations.map((migration) => [migration.name, migration.version]));
  return rows.map((row) => ({ ...row, version: versions.get(row.name) ?? null }));
}

/**
 * Highest version N such that migrations 1..N are all applied: the schema
 * version the database can be trusted to have. 0 when none (or only a legacy
 * marker out of order) is recorded.
 */
export function getSchemaVersion(db: DatabaseSync = getDb(), migrations: readonly Migration[] = MIGRATIONS): number {
  const applied = new Set(listAppliedMigrations(db, migrations).map((row) => row.name));
  let version = 0;
  for (const migration of migrations) {
    if (!applied.has(migration.name)) break;
    version = migration.version;
  }
  return version;
}
