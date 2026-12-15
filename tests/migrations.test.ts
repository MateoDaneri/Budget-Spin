import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { is } from "drizzle-orm";
import { SQLiteTable, getTableConfig } from "drizzle-orm/sqlite-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDb, getDb } from "@/src/db/client";
import { MIGRATIONS, type Migration } from "@/src/db/migrations";
import {
  MigrationChecksumError,
  getSchemaVersion,
  listAppliedMigrations,
  migrationChecksum,
  runMigrations
} from "@/src/db/migrator";
import {
  LOCAL_USER_ID,
  listCategories,
  listIncomeItems,
  listRecurringExpenses,
  listTransactions,
  migrate,
  upsertCategory
} from "@/src/db/repository";
import * as schema from "@/src/db/schema";

let dbPath: string;
const extraDbPaths: string[] = [];

function removeSqliteFiles(filePath: string) {
  for (const suffix of ["", "-shm", "-wal"]) {
    fs.rmSync(`${filePath}${suffix}`, { force: true });
  }
}

beforeEach(() => {
  dbPath = path.join(os.tmpdir(), `budgetspin-migrations-${crypto.randomUUID()}.sqlite`);
  process.env.DATABASE_PATH = dbPath;
  closeDb();
});

afterEach(() => {
  closeDb();
  removeSqliteFiles(dbPath);
  while (extraDbPaths.length > 0) {
    const extra = extraDbPaths.pop();
    if (extra) removeSqliteFiles(extra);
  }
  delete process.env.DATABASE_PATH;
});

function expectedSqliteDefault(hasDefault: boolean, value: unknown): string | null {
  // Drizzle marks integer().primaryKey({ autoIncrement: true }) as hasDefault=true with default=undefined.
  if (!hasDefault || value === undefined) return null;
  if (typeof value === "boolean") return value ? "1" : "0";
  if (typeof value === "number") return String(value);
  if (typeof value === "string") return `'${value}'`;
  throw new Error(`Unsupported schema default value: ${String(value)}`);
}

function sqlRawExpression(value: { readonly queryChunks: readonly unknown[] }): string {
  return value.queryChunks
    .map((chunk) => {
      if (typeof chunk === "object" && chunk !== null && "value" in chunk && Array.isArray(chunk.value)) {
        return chunk.value.join("");
      }
      throw new Error("Expected sql.raw() string chunk in schema CHECK");
    })
    .join("");
}

function indexColumnName(column: unknown): string {
  if (typeof column === "object" && column !== null && "name" in column && typeof column.name === "string") {
    return column.name;
  }
  throw new Error("Expected named column in schema index");
}

describe("versioned SQLite migrations", () => {
  it("applies every migration once with SHA-256 checksums and is idempotent on re-run", () => {
    expect(listAppliedMigrations()).toEqual([]);
    expect(getSchemaVersion()).toBe(0);

    migrate();

    expect(getSchemaVersion()).toBe(MIGRATIONS.length);
    const firstLedger = listAppliedMigrations();
    expect(firstLedger).toHaveLength(MIGRATIONS.length);

    firstLedger.forEach((entry, index) => {
      const migration = MIGRATIONS[index];
      expect(entry.name).toBe(migration.name);
      expect(entry.version).toBe(migration.version);
      expect(entry.checksum).toBe(migrationChecksum(migration));
      expect(entry.checksum).toMatch(/^[a-f0-9]{64}$/);
      expect(Number.isNaN(Date.parse(entry.appliedAt))).toBe(false);
    });

    expect(runMigrations(getDb())).toEqual([]);
    migrate();
    expect(listAppliedMigrations()).toEqual(firstLedger);
  });

  it("upgrades a legacy pre-versioned database while preserving data and existing payment_method_backfill", () => {
    const db = getDb();
    const legacyTimestamp = "2026-11-14T12:00:00.000Z";

    db.exec(`
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE currencies (
        code TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        symbol TEXT NOT NULL,
        minor_unit INTEGER NOT NULL,
        is_base INTEGER NOT NULL DEFAULT 0 CHECK (is_base IN (0, 1))
      );

      CREATE TABLE categories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        type TEXT NOT NULL CHECK (type IN ('income', 'expense')),
        is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
        created_at TEXT NOT NULL
      );

      CREATE TABLE expense_groups (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
        created_at TEXT NOT NULL
      );

      CREATE TABLE income_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        category_id INTEGER NOT NULL REFERENCES categories(id),
        description TEXT NOT NULL,
        currency_code TEXT NOT NULL REFERENCES currencies(code),
        amount_minor INTEGER NOT NULL CHECK (amount_minor >= 0),
        fx_rate_to_base REAL,
        is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE recurring_expenses (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        category_id INTEGER NOT NULL REFERENCES categories(id),
        description TEXT NOT NULL,
        currency_code TEXT NOT NULL REFERENCES currencies(code),
        amount_minor INTEGER NOT NULL CHECK (amount_minor >= 0),
        fx_rate_to_base REAL,
        frequency TEXT NOT NULL CHECK (frequency IN ('weekly', 'biweekly', 'monthly', 'quarterly', 'yearly')),
        start_date TEXT NOT NULL,
        end_date TEXT,
        is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE transactions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        txn_date TEXT NOT NULL,
        description TEXT NOT NULL,
        currency_code TEXT NOT NULL REFERENCES currencies(code),
        amount_minor INTEGER NOT NULL CHECK (amount_minor >= 0),
        category_id INTEGER REFERENCES categories(id),
        card_network TEXT,
        card_last4 TEXT,
        source TEXT NOT NULL DEFAULT 'itau_email',
        message_id TEXT,
        raw_excerpt TEXT,
        status TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed', 'pending')),
        created_at TEXT NOT NULL,
        payment_method TEXT CHECK (payment_method IS NULL OR payment_method IN ('credit', 'debit'))
      );

      CREATE TABLE splitwise_sync_account (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        account_id INTEGER NOT NULL,
        synced_at TEXT NOT NULL
      );

      CREATE TABLE splitwise_imports (
        account_id INTEGER NOT NULL,
        expense_id INTEGER NOT NULL,
        txn_date TEXT NOT NULL,
        description TEXT NOT NULL,
        currency TEXT NOT NULL,
        total TEXT NOT NULL,
        paid TEXT,
        owed TEXT,
        payment INTEGER NOT NULL CHECK (payment IN (0, 1)),
        deleted INTEGER NOT NULL CHECK (deleted IN (0, 1)),
        PRIMARY KEY (account_id, expense_id)
      );

      CREATE TABLE schema_migrations (
        name TEXT PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
    `);

    db.prepare("INSERT INTO currencies (code, name, symbol, minor_unit, is_base) VALUES (?, ?, ?, ?, ?)").run(
      "UYU",
      "Uruguayan Peso",
      "$U",
      2,
      1
    );
    db.prepare("INSERT INTO users (id, email, display_name, created_at) VALUES (?, ?, ?, ?)").run(
      "local-user",
      "legacy@budgetspin.local",
      "Legacy User",
      legacyTimestamp
    );
    db.prepare("INSERT INTO users (id, email, display_name, created_at) VALUES (?, ?, ?, ?)").run(
      LOCAL_USER_ID,
      "mdaneri@budgetspin.local",
      "mdaneri",
      legacyTimestamp
    );
    db.prepare("INSERT INTO categories (user_id, name, type, is_active, created_at) VALUES (?, ?, ?, 1, ?)").run(
      "local-user",
      "Legacy Salary",
      "income",
      legacyTimestamp
    );
    db.prepare("INSERT INTO categories (user_id, name, type, is_active, created_at) VALUES (?, ?, ?, 1, ?)").run(
      "local-user",
      "Legacy Housing",
      "expense",
      legacyTimestamp
    );

    const incomeCat = db.prepare("SELECT id FROM categories WHERE name = ?").get("Legacy Salary") as { id: number };
    const expenseCat = db.prepare("SELECT id FROM categories WHERE name = ?").get("Legacy Housing") as { id: number };

    db.prepare(
      "INSERT INTO income_items (user_id, category_id, description, currency_code, amount_minor, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)"
    ).run("local-user", incomeCat.id, "Legacy Paycheck", "UYU", 5000000, legacyTimestamp, legacyTimestamp);

    db.prepare(
      "INSERT INTO recurring_expenses (user_id, category_id, description, currency_code, amount_minor, frequency, start_date, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)"
    ).run("local-user", expenseCat.id, "Legacy Rent", "UYU", 2500000, "monthly", "2026-01-01", legacyTimestamp, legacyTimestamp);

    // Purchase with card_last4 but payment_method = 'debit': must NOT be overwritten because
    // payment_method_backfill is already recorded in schema_migrations.
    db.prepare(
      "INSERT INTO transactions (user_id, txn_date, description, currency_code, amount_minor, card_last4, message_id, created_at, payment_method) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(LOCAL_USER_ID, "2026-11-10", "CORNER SHOP", "UYU", 12000, "4321", "<legacy-1@example.test>", legacyTimestamp, "debit");

    db.prepare("INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)").run("payment_method_backfill", legacyTimestamp);

    migrate();

    // Ledger upgraded in place; legacy marker preserved without checksum and not re-run.
    expect(getSchemaVersion()).toBe(MIGRATIONS.length);
    const ledger = listAppliedMigrations();
    const legacyEntry = ledger.find((row) => row.name === "payment_method_backfill");
    expect(legacyEntry).toEqual({
      name: "payment_method_backfill",
      appliedAt: legacyTimestamp,
      checksum: null,
      version: 3
    });
    expect(ledger.find((row) => row.name === "0001_baseline_tables")?.checksum).toMatch(/^[a-f0-9]{64}$/);
    expect(ledger.find((row) => row.name === "0002_legacy_column_convergence")?.checksum).toMatch(/^[a-f0-9]{64}$/);

    // Legacy user data migrated to LOCAL_USER_ID and preserved.
    expect(db.prepare("SELECT id FROM users WHERE id = ?").get("local-user")).toBeUndefined();
    expect(listCategories("expense", false).some((c) => c.name === "Legacy Housing" && c.userId === LOCAL_USER_ID)).toBe(true);
    expect(listIncomeItems().some((item) => item.description === "Legacy Paycheck" && item.amountMinor === 5000000)).toBe(true);
    const rent = listRecurringExpenses().find((item) => item.description === "Legacy Rent");
    expect(rent).toBeDefined();

    // recurring_expenses was rebuilt with custom recurrence support and match_key.
    const recurringSql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'recurring_expenses'").get() as {
      sql: string;
    };
    expect(recurringSql.sql).toContain("'custom'");
    expect(recurringSql.sql).toContain("match_key");

    // Pre-existing purchase payment_method was untouched because backfill was skipped.
    const txn = db.prepare("SELECT payment_method FROM transactions WHERE message_id = ?").get("<legacy-1@example.test>") as {
      payment_method: string | null;
    };
    expect(txn.payment_method).toBe("debit");

    // Newer tables exist and SQLite integrity holds.
    for (const tableName of ["bills", "bill_payments", "contacts", "card_statements", "card_payments", "balance_adjustments"]) {
      expect(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName)).toBeDefined();
    }
    const integrity = db.prepare("PRAGMA integrity_check").get() as { integrity_check: string };
    expect(integrity.integrity_check).toBe("ok");
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

    // Re-running migrate() is a clean no-op.
    expect(runMigrations(db)).toEqual([]);
  });

  it("backfills payment_method once in chunks on databases without the legacy marker", () => {
    const db = getDb();
    const ts = "2026-11-10T10:00:00.000Z";

    db.exec(`
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        username TEXT,
        password_hash TEXT,
        password_salt TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE currencies (
        code TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        symbol TEXT NOT NULL,
        minor_unit INTEGER NOT NULL,
        is_base INTEGER NOT NULL DEFAULT 0 CHECK (is_base IN (0, 1))
      );
      CREATE TABLE transactions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        txn_date TEXT NOT NULL,
        description TEXT NOT NULL,
        currency_code TEXT NOT NULL REFERENCES currencies(code),
        amount_minor INTEGER NOT NULL CHECK (amount_minor >= 0),
        category_id INTEGER,
        card_network TEXT,
        card_last4 TEXT,
        source TEXT NOT NULL DEFAULT 'itau_email',
        message_id TEXT,
        raw_excerpt TEXT,
        status TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed', 'pending')),
        created_at TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'purchase' CHECK (kind IN ('purchase', 'transfer_out', 'transfer_in'))
      );
    `);

    db.prepare("INSERT INTO currencies (code, name, symbol, minor_unit, is_base) VALUES (?, ?, ?, ?, ?)").run(
      "UYU",
      "Uruguayan Peso",
      "$U",
      2,
      1
    );
    db.prepare("INSERT INTO users (id, email, display_name, username, created_at) VALUES (?, ?, ?, ?, ?)").run(
      LOCAL_USER_ID,
      "mdaneri@budgetspin.local",
      "mdaneri",
      "mdaneri",
      ts
    );
    const insertTxn = db.prepare(
      "INSERT INTO transactions (user_id, txn_date, description, currency_code, amount_minor, card_last4, message_id, created_at, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
    );
    insertTxn.run(LOCAL_USER_ID, "2026-11-01", "CARD SHOP", "UYU", 1000, "9999", "<m1@example.test>", ts, "purchase");
    insertTxn.run(LOCAL_USER_ID, "2026-11-02", "DEBIT SHOP", "UYU", 2000, null, "<m2@example.test>", ts, "purchase");
    insertTxn.run(LOCAL_USER_ID, "2026-11-03", "BANK TRANSFER", "UYU", 3000, null, "<m3@example.test>", ts, "transfer_out");

    migrate();

    const rows = (
      db
        .prepare("SELECT message_id, payment_method FROM transactions ORDER BY message_id")
        .all() as Array<{ message_id: string; payment_method: string | null }>
    ).map((row) => ({ message_id: row.message_id, payment_method: row.payment_method }));
    expect(rows).toEqual([
      { message_id: "<m1@example.test>", payment_method: "credit" },
      { message_id: "<m2@example.test>", payment_method: "debit" },
      { message_id: "<m3@example.test>", payment_method: null }
    ]);

    const marker = listAppliedMigrations().find((entry) => entry.name === "payment_method_backfill");
    expect(marker?.checksum).toMatch(/^[a-f0-9]{64}$/);
  });

  it("normalizes historical pending transactions to confirmed while keeping discarded reviews", () => {
    migrate();
    const db = getDb();
    const ts = "2026-11-15T10:00:00.000Z";
    db.prepare("DELETE FROM schema_migrations WHERE name = '0005_confirm_pending_transactions'").run();
    const insertTxn = db.prepare(
      "INSERT INTO transactions (user_id, txn_date, description, currency_code, amount_minor, message_id, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    );
    const pendingId = Number(insertTxn.run(LOCAL_USER_ID, "2026-11-15", "ACTIVE SHOP", "UYU", 5000, "<pending-1@example.test>", "pending", ts).lastInsertRowid);
    const discardedId = Number(insertTxn.run(LOCAL_USER_ID, "2026-11-15", "DISCARDED SHOP", "UYU", 7000, "<pending-2@example.test>", "pending", ts).lastInsertRowid);
    db.prepare("INSERT INTO transaction_reviews (transaction_id, decision, reviewed_at) VALUES (?, 'discarded', ?)").run(discardedId, ts);

    migrate();

    const raw = Object.fromEntries(
      (db.prepare("SELECT id, status FROM transactions").all() as Array<{ id: number; status: string }>).map((row) => [row.id, row.status])
    );
    expect(raw[pendingId]).toBe("confirmed");
    expect(raw[discardedId]).toBe("confirmed");
    const listed = Object.fromEntries(listTransactions().map((row) => [row.id, row.status]));
    expect(listed[pendingId]).toBe("confirmed");
    expect(listed[discardedId]).toBe("discarded");
  });

  it("merges active expense families into expense categories in 0009 with collision, Unicode, sort_order, and idempotency guarantees", () => {
    migrate();
    const db = getDb();
    const ts = "2026-11-20T10:00:00.000Z";

    // Prepare a state just before 0009:
    // - Add an active "Other" category at sort_order 9999
    // - Add an inactive expense category "Travel" (plus a newer duplicate inactive "TRAVEL" to confirm oldest id wins)
    // - Add an active income category "Bonus" (must NOT block expense family "Bonus")
    // - Add an active expense category "Educación" (must block Unicode/case collision "EDUCACIÓN" and NFD "Educacio\u0301n")
    db.prepare("DELETE FROM schema_migrations WHERE name = '0009_merge_expense_groups_into_categories'").run();
    const insertCat = db.prepare(
      "INSERT INTO categories (user_id, name, type, is_active, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    );
    insertCat.run(LOCAL_USER_ID, "Other", "expense", 1, 9999, ts);
    const oldestTravelId = Number(insertCat.run(LOCAL_USER_ID, "Travel", "expense", 0, 20, ts).lastInsertRowid);
    const newerTravelId = Number(insertCat.run(LOCAL_USER_ID, "TRAVEL", "expense", 0, 21, ts).lastInsertRowid);
    insertCat.run(LOCAL_USER_ID, "Bonus", "income", 1, 5, ts);
    insertCat.run(LOCAL_USER_ID, "Educación", "expense", 1, 22, ts);

    // Seed expense_groups covering every rule:
    const insertGroup = db.prepare(
      "INSERT INTO expense_groups (user_id, name, is_active, created_at) VALUES (?, ?, ?, ?)"
    );
    insertGroup.run(LOCAL_USER_ID, "General", 1, ts); // skip default
    insertGroup.run(LOCAL_USER_ID, "  gEnErAl  ", 1, ts); // skip case-insensitive/padded default
    insertGroup.run(LOCAL_USER_ID, "   ", 1, ts); // skip blank
    insertGroup.run(LOCAL_USER_ID, "Inactive Family", 0, ts); // skip inactive
    insertGroup.run(LOCAL_USER_ID, "Car", 1, ts); // promote
    insertGroup.run(LOCAL_USER_ID, "  car  ", 1, ts); // collapse internal duplicate
    insertGroup.run(LOCAL_USER_ID, "  Kids  ", 1, ts); // promote trimmed
    insertGroup.run(LOCAL_USER_ID, "EDUCACIÓN", 1, ts); // skip Unicode case collision with active
    insertGroup.run(LOCAL_USER_ID, "Educacio\u0301n", 1, ts); // skip NFD/NFC collision with active
    insertGroup.run(LOCAL_USER_ID, "  travel ", 1, ts); // reactivate oldest inactive Travel
    insertGroup.run(LOCAL_USER_ID, "Bonus", 1, ts); // promote as expense despite existing income category

    // Also verify per-user scoping with a second user who has no "Other" category yet:
    db.prepare("INSERT INTO users (id, email, display_name, created_at) VALUES (?, ?, ?, ?)").run(
      "other-user",
      "other@budgetspin.local",
      "Other User",
      ts
    );
    insertGroup.run("other-user", "Other", 1, ts); // literal "Other" -> sort_order 9999
    insertGroup.run("other-user", "Pets", 1, ts); // promoted -> sort_order 0 (before Other)

    migrate();

    const expenseCats = listCategories("expense", false);
    const activeExpenseNames = expenseCats.filter((c) => c.isActive).map((c) => c.name);

    expect(activeExpenseNames).toContain("Car");
    expect(activeExpenseNames).toContain("Kids");
    expect(activeExpenseNames).toContain("Bonus");
    expect(activeExpenseNames).toContain("Travel");
    expect(activeExpenseNames).not.toContain("General");
    expect(activeExpenseNames).not.toContain("Inactive Family");

    // Internal duplicate "  car  " did not create a second Car category.
    expect(expenseCats.filter((c) => c.name.trim().toLowerCase() === "car")).toHaveLength(1);
    // Unicode collisions did not create duplicate Educación categories.
    expect(expenseCats.filter((c) => c.name.normalize("NFC").toLowerCase() === "educación")).toHaveLength(1);
    // Oldest inactive "Travel" was reactivated in place; newer inactive stayed inactive; no 3rd row inserted.
    const travelRows = expenseCats.filter((c) => c.name.toLowerCase() === "travel");
    expect(travelRows).toHaveLength(2);
    expect(travelRows.find((c) => c.id === oldestTravelId)?.isActive).toBe(true);
    expect(travelRows.find((c) => c.id === newerTravelId)?.isActive).toBe(false);

    // Promoted categories stay strictly before "Other" (sort_order < 9999).
    const otherCat = expenseCats.find((c) => c.name === "Other")!;
    const carCat = expenseCats.find((c) => c.name === "Car")!;
    const kidsCat = expenseCats.find((c) => c.name === "Kids")!;
    const bonusCat = expenseCats.find((c) => c.name === "Bonus")!;
    expect(otherCat.sortOrder).toBe(9999);
    expect(carCat.sortOrder).toBeLessThan(9999);
    expect(kidsCat.sortOrder).toBeLessThan(9999);
    expect(bonusCat.sortOrder).toBeLessThan(9999);
    expect(carCat.sortOrder).toBeLessThan(kidsCat.sortOrder);
    expect(kidsCat.sortOrder).toBeLessThan(bonusCat.sortOrder);

    // Second user's rows were scoped to "other-user" with literal "Other" at 9999 and "Pets" before it.
    const otherUserCats = db
      .prepare("SELECT name, type, is_active, sort_order FROM categories WHERE user_id = ? ORDER BY sort_order, name")
      .all("other-user") as Array<{ name: string; type: string; is_active: number; sort_order: number }>;
    expect(otherUserCats).toEqual([
      { name: "Pets", type: "expense", is_active: 1, sort_order: 0 },
      { name: "Other", type: "expense", is_active: 1, sort_order: 9999 }
    ]);

    // Idempotency: deleting the 0009 marker and re-running migrate() changes nothing and preserves DB integrity.
    const snapshotBefore = db
      .prepare("SELECT id, user_id, name, type, is_active, sort_order FROM categories ORDER BY id")
      .all();
    db.prepare("DELETE FROM schema_migrations WHERE name = '0009_merge_expense_groups_into_categories'").run();
    migrate();
    const snapshotAfter = db
      .prepare("SELECT id, user_id, name, type, is_active, sort_order FROM categories ORDER BY id")
      .all();
    expect(snapshotAfter).toEqual(snapshotBefore);
    expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("preserves legacy sort_order = 0 in 0009 for pre-sort_order DBs and scopes to legacy local-user", () => {
    const db = getDb();
    const ts = "2026-11-14T12:00:00.000Z";

    // Run migrations 0001..0008 only, simulating a DB from before sort_order was populated on legacy 'local-user'.
    runMigrations(db, MIGRATIONS.slice(0, 8));
    db.prepare("INSERT INTO users (id, email, display_name, created_at) VALUES (?, ?, ?, ?)").run(
      "local-user",
      "legacy@budgetspin.local",
      "Legacy User",
      ts
    );
    db.prepare("INSERT INTO categories (user_id, name, type, is_active, sort_order, created_at) VALUES (?, ?, ?, 1, 0, ?)").run(
      "local-user",
      "Housing",
      "expense",
      "2026-01-01T00:00:00.000Z"
    );
    db.prepare("INSERT INTO expense_groups (user_id, name, is_active, created_at) VALUES (?, ?, 1, ?)").run(
      "local-user",
      "Auto",
      "2026-02-01T00:00:00.000Z"
    );

    // Run 0009 directly first: promoted "Auto" must keep sort_order = 0 because all existing rows have sort_order = 0.
    runMigrations(db, MIGRATIONS);
    const beforeAssign = db
      .prepare("SELECT name, sort_order FROM categories WHERE user_id = 'local-user' ORDER BY id")
      .all() as Array<{ name: string; sort_order: number }>;
    expect(beforeAssign).toEqual([
      { name: "Housing", sort_order: 0 },
      { name: "Auto", sort_order: 0 }
    ]);

    // Now run full migrate(): migrateLegacyLocalUser moves them to LOCAL_USER_ID and assignInitialCategorySortOrder assigns 0, 1.
    migrate();
    const afterMigrate = listCategories("expense", false).map((c) => ({ name: c.name, sortOrder: c.sortOrder }));
    expect(afterMigrate).toEqual([
      { name: "Housing", sortOrder: 0 },
      { name: "Auto", sortOrder: 1 }
    ]);
    expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("promotes active migrated bills with valid amount & FX to committed in 0010 without duplicating budgeted commitments", () => {
    migrate();
    const db = getDb();
    const ts = "2026-12-10T12:00:00.000Z";
    const expenseCat = listCategories("expense", true)[0]!;

    // Delete 0010 marker so we can test it cleanly against seeded rows.
    db.prepare("DELETE FROM schema_migrations WHERE name = '0010_budget_migrated_bills'").run();

    const insertCommitment = db.prepare(`
      INSERT INTO commitments (
        user_id, name, payment_mode, budget_role, category_id, currency_code, amount_minor,
        fx_rate_to_base, frequency, start_date, is_active, is_card_payment, legacy_bill_id,
        created_at, updated_at
      ) VALUES (?, ?, 'manual', ?, ?, ?, ?, ?, 'monthly', '2026-01-01', ?, ?, ?, ?, ?)
    `);

    // 1. Active UYU migrated bill with amount -> MUST promote to committed
    insertCommitment.run(LOCAL_USER_ID, "DGI", "not_budgeted", expenseCat.id, "UYU", 2750000, null, 1, 0, 2, ts, ts);
    // 2. Active USD migrated bill WITH valid fx_rate_to_base -> MUST promote to committed
    insertCommitment.run(LOCAL_USER_ID, "Cloud Server", "not_budgeted", expenseCat.id, "USD", 2000, 40, 1, 0, 3, ts, ts);
    // 3. Active USD migrated bill WITHOUT fx_rate_to_base -> MUST stay not_budgeted (crash safety)
    insertCommitment.run(LOCAL_USER_ID, "Foreign No FX", "not_budgeted", expenseCat.id, "USD", 1500, null, 1, 0, 4, ts, ts);
    // 4. Active UYU migrated bill with NULL amount -> MUST stay not_budgeted
    insertCommitment.run(LOCAL_USER_ID, "Variable Reminder", "not_budgeted", expenseCat.id, null, null, null, 1, 0, 5, ts, ts);
    // 5. Archived migrated bill -> MUST stay not_budgeted
    insertCommitment.run(LOCAL_USER_ID, "Old Archived", "not_budgeted", expenseCat.id, "UYU", 50000, null, 0, 0, 6, ts, ts);
    // 6. Card payment migrated bill -> MUST stay not_budgeted
    insertCommitment.run(LOCAL_USER_ID, "Card Reminder", "not_budgeted", expenseCat.id, "UYU", 100000, null, 1, 1, 7, ts, ts);
    // 7. Non-migrated (legacy_bill_id IS NULL) not_budgeted commitment -> MUST stay not_budgeted
    insertCommitment.run(LOCAL_USER_ID, "Manual Reminder", "not_budgeted", expenseCat.id, "UYU", 80000, null, 1, 0, null, ts, ts);
    // 8. Already-budgeted "Casmu" + migrated duplicate " casmu " -> migrated duplicate MUST stay not_budgeted
    insertCommitment.run(LOCAL_USER_ID, "Casmu", "committed", expenseCat.id, "UYU", 320000, null, 1, 0, null, ts, ts);
    insertCommitment.run(LOCAL_USER_ID, " casmu ", "not_budgeted", expenseCat.id, "UYU", 320000, null, 1, 0, 8, ts, ts);

    migrate();

    const rolesByName = new Map(
      (
        db
          .prepare("SELECT name, budget_role FROM commitments WHERE user_id = ?")
          .all(LOCAL_USER_ID) as Array<{ name: string; budget_role: string }>
      ).map((r) => [r.name, r.budget_role])
    );

    expect(rolesByName.get("DGI")).toBe("committed");
    expect(rolesByName.get("Cloud Server")).toBe("committed");
    expect(rolesByName.get("Foreign No FX")).toBe("not_budgeted");
    expect(rolesByName.get("Variable Reminder")).toBe("not_budgeted");
    expect(rolesByName.get("Old Archived")).toBe("not_budgeted");
    expect(rolesByName.get("Card Reminder")).toBe("not_budgeted");
    expect(rolesByName.get("Manual Reminder")).toBe("not_budgeted");
    expect(rolesByName.get("Casmu")).toBe("committed");
    expect(rolesByName.get(" casmu ")).toBe("not_budgeted");

    // Re-running 0010 is a clean idempotent no-op.
    db.prepare("DELETE FROM schema_migrations WHERE name = '0010_budget_migrated_bills'").run();
    migrate();
    expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("creates fx_rates history table and switches existing rows to automatic FX (NULL) in 0012", () => {
    migrate();
    const db = getDb();
    const ts = "2026-12-15T12:00:00.000Z";
    const expenseCat = listCategories("expense", true)[0]!;

    db.prepare("DELETE FROM schema_migrations WHERE name = '0012_fx_rates_history'").run();
    db.prepare(`
      INSERT INTO commitments (
        user_id, name, payment_mode, budget_role, category_id, currency_code, amount_minor,
        fx_rate_to_base, frequency, start_date, is_active, is_card_payment, created_at, updated_at
      ) VALUES (?, 'Legacy USD FX', 'automatic', 'committed', ?, 'USD', 30200, 4000, 'monthly', '2026-01-01', 1, 0, ?, ?)
    `).run(LOCAL_USER_ID, expenseCat.id, ts, ts);

    migrate();

    const row = db
      .prepare("SELECT fx_rate_to_base FROM commitments WHERE user_id = ? AND name = 'Legacy USD FX'")
      .get(LOCAL_USER_ID) as { fx_rate_to_base: number | null };
    expect(row.fx_rate_to_base).toBeNull();

    // Verify fx_rates constraints accept valid quotes and reject invalid source/rate.
    db.prepare(`
      INSERT INTO fx_rates (rate_date, base_currency, quote_currency, buy_rate, sell_rate, rate, source, fetched_at)
      VALUES ('2026-12-15', 'USD', 'UYU', 40.9, 42.6, 42.6, 'itau_link', ?)
    `).run(ts);
    expect(() =>
      db.prepare(`
        INSERT INTO fx_rates (rate_date, base_currency, quote_currency, rate, source, fetched_at)
        VALUES ('2026-12-15', 'USD', 'UYU', -1, 'itau_link', ?)
      `).run(ts)
    ).toThrow();
    expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  });

  it("fails closed with MigrationChecksumError when a recorded checksum drifts", () => {
    migrate();
    const db = getDb();
    db.prepare("UPDATE schema_migrations SET checksum = ? WHERE name = ?").run("0".repeat(64), "0001_baseline_tables");

    expect(() => runMigrations(db)).toThrow(MigrationChecksumError);
    expect(() => migrate()).toThrow(MigrationChecksumError);
  });

  it("rolls back a failing transactional migration without recording it in the ledger", () => {
    migrate();
    const db = getDb();
    const failing: Migration = {
      version: MIGRATIONS.length + 1,
      name: "0004_failing_migration",
      mode: "transaction",
      source: "CREATE TABLE ephemeral_should_rollback (id INTEGER PRIMARY KEY); INVALID SQL;",
      up(database) {
        database.exec("CREATE TABLE ephemeral_should_rollback (id INTEGER PRIMARY KEY);");
        database.exec("THIS IS INVALID SQL;");
      }
    };

    expect(() => runMigrations(db, [...MIGRATIONS, failing])).toThrow(/rolled back/i);
    expect(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ephemeral_should_rollback'").get()).toBeUndefined();
    expect(db.prepare("SELECT 1 FROM schema_migrations WHERE name = ?").get(failing.name)).toBeUndefined();
    expect(getSchemaVersion(db)).toBe(MIGRATIONS.length);
  });

  it("tolerates unknown future ledger rows so rolling back to an older image still starts", () => {
    migrate();
    const db = getDb();
    db.prepare("INSERT INTO schema_migrations (name, applied_at, checksum) VALUES (?, ?, ?)").run(
      "0099_future_feature",
      "2027-01-01T00:00:00.000Z",
      "f".repeat(64)
    );

    expect(runMigrations(db)).toEqual([]);
    const future = listAppliedMigrations(db).find((row) => row.name === "0099_future_feature");
    expect(future).toEqual({
      name: "0099_future_feature",
      appliedAt: "2027-01-01T00:00:00.000Z",
      checksum: "f".repeat(64),
      version: null
    });
    expect(getSchemaVersion(db)).toBe(MIGRATIONS.length);
  });

  it("supports switching DATABASE_PATH across distinct SQLite files", () => {
    migrate();
    upsertCategory({ name: "Only In First DB", type: "expense" });
    expect(listCategories("expense", false).some((c) => c.name === "Only In First DB")).toBe(true);

    const secondPath = path.join(os.tmpdir(), `budgetspin-migrations-b-${crypto.randomUUID()}.sqlite`);
    extraDbPaths.push(secondPath);
    process.env.DATABASE_PATH = secondPath;

    migrate();
    expect(getSchemaVersion()).toBe(MIGRATIONS.length);
    expect(listCategories("expense", false).some((c) => c.name === "Only In First DB")).toBe(false);
  });

  it("maintains exact bidirectional parity between src/db/schema.ts and migrated SQLite schema", () => {
    migrate();
    const db = getDb();

    const schemaExports: readonly unknown[] = Object.values(schema);
    const schemaTables = schemaExports.filter((entry): entry is SQLiteTable => is(entry, SQLiteTable));
    const schemaConfigs = schemaTables.map((table) => getTableConfig(table));

    const dbTables = db
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as Array<{ name: string; sql: string }>;
    const dbTableSql = new Map(dbTables.map((row) => [row.name, row.sql]));

    // 1. Bidirectional table set equality.
    expect(schemaConfigs.map((cfg) => cfg.name).sort()).toEqual(dbTables.map((row) => row.name).sort());

    for (const cfg of schemaConfigs) {
      const tableSql = dbTableSql.get(cfg.name);
      expect(tableSql, `Missing table ${cfg.name} in sqlite_master`).toBeDefined();

      // 2. Columns: names, order, SQL types, NOT NULL, PRIMARY KEY ordinals, defaults.
      const dbCols = db.prepare(`PRAGMA table_info(${cfg.name})`).all() as Array<{
        cid: number;
        name: string;
        type: string;
        notnull: number;
        dflt_value: string | null;
        pk: number;
      }>;
      expect(cfg.columns.map((col) => col.name), `Column mismatch in ${cfg.name}`).toEqual(dbCols.map((col) => col.name));

      const compositePkCols = cfg.primaryKeys.flatMap((pk) => pk.columns.map((col) => col.name));

      for (const col of cfg.columns) {
        const dbCol = dbCols.find((candidate) => candidate.name === col.name);
        expect(dbCol, `Missing column ${cfg.name}.${col.name}`).toBeDefined();
        if (!dbCol) continue;

        expect(dbCol.type.toUpperCase(), `Type mismatch on ${cfg.name}.${col.name}`).toBe(col.getSQLType().toUpperCase());

        // SQLite reports notnull=0 on single-column PRIMARY KEY without redundant NOT NULL,
        // whereas Drizzle marks .primaryKey() columns as notNull=true internally.
        if (!col.primary) {
          expect(Boolean(dbCol.notnull), `NOT NULL mismatch on ${cfg.name}.${col.name}`).toBe(col.notNull);
        }

        const expectedPk = col.primary
          ? 1
          : compositePkCols.includes(col.name)
            ? compositePkCols.indexOf(col.name) + 1
            : 0;
        expect(dbCol.pk, `PRIMARY KEY mismatch on ${cfg.name}.${col.name}`).toBe(expectedPk);

        expect(dbCol.dflt_value, `DEFAULT mismatch on ${cfg.name}.${col.name}`).toBe(
          expectedSqliteDefault(col.hasDefault, col.default)
        );
      }

      // 3. Foreign keys (columns, target table/column, ON DELETE).
      const dbFks = (
        db.prepare(`PRAGMA foreign_key_list(${cfg.name})`).all() as Array<{
          from: string;
          table: string;
          to: string;
          on_delete: string;
        }>
      )
        .map((fk) => `${fk.from}->${fk.table}.${fk.to}:${fk.on_delete.toLowerCase()}`)
        .sort();

      const schemaFks = cfg.foreignKeys
        .flatMap((fk) => {
          const ref = fk.reference();
          const targetTable = getTableConfig(ref.foreignTable).name;
          const onDelete = (fk.onDelete ?? "no action").toLowerCase();
          return ref.columns.map((fromCol, i) => `${fromCol.name}->${targetTable}.${ref.foreignColumns[i].name}:${onDelete}`);
        })
        .sort();
      expect(schemaFks, `Foreign key mismatch in ${cfg.name}`).toEqual(dbFks);

      // 4. Named indexes (CREATE [UNIQUE] INDEX) and inline UNIQUE constraints.
      const dbIndexList = db.prepare(`PRAGMA index_list(${cfg.name})`).all() as Array<{
        name: string;
        unique: number;
        origin: string;
      }>;

      const indexColumns = (indexName: string) =>
        (db.prepare(`PRAGMA index_info(${indexName})`).all() as Array<{ seqno: number; name: string }>)
          .sort((a, b) => a.seqno - b.seqno)
          .map((col) => col.name)
          .join(",");

      const dbNamedIndexes = dbIndexList
        .filter((idx) => idx.origin === "c")
        .map((idx) => `${idx.name}:${idx.unique}:${indexColumns(idx.name)}`)
        .sort();

      const schemaNamedIndexes = cfg.indexes
        .map((idx) => `${idx.config.name}:${idx.config.unique ? 1 : 0}:${idx.config.columns.map(indexColumnName).join(",")}`)
        .sort();
      expect(schemaNamedIndexes, `Index mismatch in ${cfg.name}`).toEqual(dbNamedIndexes);

      const dbUniques = dbIndexList
        .filter((idx) => idx.origin === "u")
        .map((idx) => indexColumns(idx.name))
        .sort();

      const schemaUniques = [
        ...cfg.columns.filter((col) => col.isUnique).map((col) => col.name),
        ...cfg.uniqueConstraints.map((constraint) => constraint.columns.map((col) => col.name).join(","))
      ].sort();
      expect(schemaUniques, `UNIQUE constraint mismatch in ${cfg.name}`).toEqual(dbUniques);

      // 5. CHECK constraints (exact count and verbatim expressions).
      const normalizedSql = (tableSql ?? "").replace(/\s+/g, " ");
      const dbCheckCount = (normalizedSql.match(/CHECK\s*\(/gi) ?? []).length;
      expect(cfg.checks.length, `CHECK count mismatch in ${cfg.name}`).toBe(dbCheckCount);
      for (const chk of cfg.checks) {
        const expression = sqlRawExpression(chk.value);
        expect(normalizedSql, `Missing CHECK (${expression}) in ${cfg.name}`).toContain(`CHECK (${expression})`);
      }
    }
  });
});
