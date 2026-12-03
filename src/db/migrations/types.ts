import type { DatabaseSync } from "node:sqlite";

/**
 * One versioned schema step. Migrations are TypeScript modules (not .sql files) so
 * esbuild bundles them into migrate.mjs: the runtime image ships no src/ and no
 * loose SQL that could be swapped on disk.
 *
 * - `transaction`: runs inside BEGIN IMMEDIATE … COMMIT together with its
 *   schema_migrations row. Must not issue BEGIN/COMMIT or PRAGMA foreign_keys
 *   (that pragma is a no-op inside a transaction).
 * - `resumable`: runs without a wrapping transaction and is recorded only at the
 *   end. Every statement must be idempotent so an interrupted run is completed on
 *   the next start. Used where SQLite on the production disk cannot do the work
 *   in one transaction (OBS-012) or where a step manages its own transaction.
 *
 * `source` is the migration's declared canonical DDL/step descriptor (its SQL,
 * or a JSON rendering of its declarative steps). Its SHA-256 is recorded on
 * apply and verified on every start to detect edits to an applied migration's
 * declared source or ledger tampering (fail closed). The checksum covers
 * `source` only and does not hash arbitrary TypeScript helper code outside
 * `source`. Never edit a released migration; add a new one.
 */
export type Migration = {
  version: number;
  name: string;
  mode: "transaction" | "resumable";
  source: string;
  up(db: DatabaseSync): void;
};
