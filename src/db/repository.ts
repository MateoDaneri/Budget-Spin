import { validStatementSummary } from '@/src/ingest/itau-statement';
import { getDb } from "./client";
import { runMigrations } from "./migrator";
import { merchantKey } from "../finance/merchant-key";
import { isSenderAuthVerdict, type SenderAuthVerdict } from "../ingest/sender-auth";
import type { PaymentMethod } from "../ingest/itau-parser";
import type { BalanceAdjustment, OpeningBalance } from "../finance/cash-position";
import type { Bill, BillPayment } from "../finance/bills";
import { recurringMatchKey } from "../finance/recurring-match";

export const LOCAL_USER_ID = "mdaneri";
const LEGACY_LOCAL_USER_ID = "local-user";

export type CategoryType = "income" | "expense";
export type Frequency = "weekly" | "biweekly" | "monthly" | "quarterly" | "yearly" | "custom";
export type CustomRecurrenceUnit = "weeks" | "months" | "years";
export type CustomRecurrenceAnchor = "day_of_month" | "day_of_week";

export type Currency = {
  code: string;
  name: string;
  symbol: string;
  minorUnit: number;
  isBase: boolean;
};

export type Category = {
  id: number;
  userId: string;
  name: string;
  type: CategoryType;
  isActive: boolean;
  sortOrder: number;
  createdAt: string;
};

export type IncomeItem = {
  id: number;
  userId: string;
  categoryId: number;
  categoryName: string;
  description: string;
  currencyCode: string;
  amountMinor: number;
  fxRateToBase: number | null;
  frequency: Frequency;
  customInterval: number | null;
  customUnit: CustomRecurrenceUnit | null;
  customAnchor: CustomRecurrenceAnchor | null;
  customDayOfMonth: number | null;
  customDayOfWeek: number | null;
  startDate: string;
  endDate: string | null;
  isActive: boolean;
};

export type RecurringExpense = {
  id: number;
  userId: string;
  categoryId: number;
  categoryName: string;
  description: string;
  currencyCode: string;
  amountMinor: number;
  fxRateToBase: number | null;
  frequency: Frequency;
  customInterval: number | null;
  customUnit: CustomRecurrenceUnit | null;
  customAnchor: CustomRecurrenceAnchor | null;
  customDayOfMonth: number | null;
  customDayOfWeek: number | null;
  isOptional: boolean;
  startDate: string;
  endDate: string | null;
  isActive: boolean;
  /** Ties the expense to the bank movements that pay it (see recurring-match.ts); null when entered by hand. */
  matchKey: string | null;
};

export type FinancialPlan = {
  id: number;
  userId: string;
  name: string;
  targetDate: string;
  currencyCode: string;
  targetAmountMinor: number;
  fxRateToBase: number | null;
  notes: string | null;
  isActive: boolean;
};

export type PlanItem = {
  id: number;
  userId: string;
  planId: number;
  description: string;
  currencyCode: string;
  amountMinor: number;
  fxRateToBase: number | null;
  isDone: boolean;
  isActive: boolean;
};

export type TransactionKind = "purchase" | "transfer_out" | "transfer_in";
export type TransactionStatus = "confirmed" | "discarded";

export type Transaction = {
  id: number;
  userId: string;
  txnDate: string;
  description: string;
  currencyCode: string;
  amountMinor: number;
  categoryId: number | null;
  kind: TransactionKind;
  cardNetwork: string | null;
  cardLast4: string | null;
  /** Credit or debit card; null for transfers and notices that did not state it. */
  paymentMethod: PaymentMethod | null;
  /** A reversed purchase ("consumo reembolsado"): same merchant and card, amount returned to the owner. */
  isRefund: boolean;
  /** A bill paid through Itaú Pagos ("Pago realizado"); the description is the collection network. */
  isBillPayment: boolean;
  /** Outgoing transfers: destination bank and last four account digits from the notice; null otherwise. */
  counterpartyBank: string | null;
  counterpartyLast4: string | null;
  source: string;
  messageId: string | null;
  rawExcerpt: string | null;
  status: TransactionStatus;
  createdAt: string;
  /** Sender authentication recorded at import (MEJ-002); null for rows imported before it existed. */
  senderAuth: SenderAuthVerdict | null;
};

/**
 * Brings the database to the current schema and seeds defaults. Safe to call on
 * every request and on every start (migrate.mjs runs it before the server).
 *
 * 1. Versioned migrations (src/db/migrator.ts): each one runs once, in order,
 *    and is recorded with its checksum in schema_migrations.
 * 2. Convergence steps below: idempotent data fixes that run on every call
 *    because their input can appear at any time (a legacy user row, a purchase
 *    without category). They change nothing when there is nothing to fix.
 */
export function migrate() {
  const db = getDb();
  runMigrations(db);

  migrateLegacyLocalUser();
  assignInitialCategorySortOrder();
  seedDefaults();
  const uncategorized = db.prepare("SELECT id, description FROM transactions WHERE user_id=? AND kind='purchase' AND category_id IS NULL").all(LOCAL_USER_ID) as Array<{ id: number; description: string }>;
  const updateCategory = db.prepare("UPDATE transactions SET category_id=? WHERE id=? AND user_id=? AND category_id IS NULL");
  for (const row of uncategorized) updateCategory.run(automaticImportCategory(row.description), row.id, LOCAL_USER_ID);
}

function migrateLegacyLocalUser() {
  const db = getDb();
  const now = nowIso();
  const legacy = db.prepare("SELECT id FROM users WHERE id = ?").get(LEGACY_LOCAL_USER_ID) as { id: string } | undefined;

  db.prepare(`
    INSERT OR IGNORE INTO users (id, email, display_name, username, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(LOCAL_USER_ID, "mdaneri@budgetspin.local", "mdaneri", "mdaneri", now);

  db.prepare("UPDATE users SET username = COALESCE(username, ?) WHERE id = ?").run("mdaneri", LOCAL_USER_ID);

  if (!legacy) {
    return;
  }

  db.exec("PRAGMA foreign_keys = OFF;");
  const childTables = [
    "categories",
    "expense_groups",
    "income_items",
    "recurring_expenses",
    "commitments",
    "commitment_rules",
    "financial_plans",
    "plan_items",
    "bills",
    "payment_profiles",
    "balance_adjustments"
  ];
  const uniqueScopedTables = [
    "monthly_snapshots",
    "transactions",
    "contacts",
    "opening_balances",
    "card_statements",
    "card_payments"
  ];

  for (const tableName of childTables) {
    db.prepare(`UPDATE ${tableName} SET user_id = ? WHERE user_id = ?`).run(LOCAL_USER_ID, LEGACY_LOCAL_USER_ID);
  }
  for (const tableName of uniqueScopedTables) {
    db.prepare(`UPDATE OR IGNORE ${tableName} SET user_id = ? WHERE user_id = ?`).run(LOCAL_USER_ID, LEGACY_LOCAL_USER_ID);
    db.prepare(`DELETE FROM ${tableName} WHERE user_id = ?`).run(LEGACY_LOCAL_USER_ID);
  }

  db.prepare("DELETE FROM users WHERE id = ?").run(LEGACY_LOCAL_USER_ID);
  db.exec("PRAGMA foreign_keys = ON;");
}

/** Gives existing categories a stable order once, when none has one yet (databases from before sort_order). */
function assignInitialCategorySortOrder() {
  const db = getDb();
  const stats = db.prepare(`
    SELECT COUNT(*) AS total, COUNT(CASE WHEN sort_order != 0 THEN 1 END) AS assigned
    FROM categories
    WHERE user_id = ?
  `).get(LOCAL_USER_ID) as { total: number; assigned: number };

  if (stats.total === 0 || stats.assigned > 0) {
    return;
  }

  const rows = db.prepare(`
    SELECT id
    FROM categories
    WHERE user_id = ?
    ORDER BY type, created_at, id
  `).all(LOCAL_USER_ID) as Array<{ id: number }>;

  const updateStmt = db.prepare("UPDATE categories SET sort_order = ? WHERE id = ? AND user_id = ?");
  rows.forEach((row, index) => {
    updateStmt.run(index, row.id, LOCAL_USER_ID);
  });
}

function nowIso() {
  return new Date().toISOString();
}

function seedDefaults() {
  const db = getDb();
  const now = nowIso();

  db.prepare(`
    INSERT OR IGNORE INTO users (id, email, display_name, created_at)
    VALUES (?, ?, ?, ?)
  `).run(LOCAL_USER_ID, "mdaneri@budgetspin.local", "mdaneri", now);

  db.prepare("UPDATE users SET username = COALESCE(username, ?) WHERE id = ?").run("mdaneri", LOCAL_USER_ID);

  const currencies = [
    ["UYU", "Uruguayan Peso", "$U", 2, 1],
    ["USD", "US Dollar", "US$", 2, 0],
    ["EUR", "Euro", "€", 2, 0],
    ["ARS", "Argentine Peso", "AR$", 2, 0]
  ] as const;

  const currencyStmt = db.prepare(`
    INSERT OR IGNORE INTO currencies (code, name, symbol, minor_unit, is_base)
    VALUES (?, ?, ?, ?, ?)
  `);

  for (const currency of currencies) {
    currencyStmt.run(...currency);
  }

  const categoryCount = db
    .prepare("SELECT COUNT(*) AS count FROM categories WHERE user_id = ?")
    .get(LOCAL_USER_ID) as { count: number };

  if (categoryCount.count === 0) {
    const stmt = db.prepare(`
      INSERT INTO categories (user_id, name, type, is_active, sort_order, created_at)
      VALUES (?, ?, ?, 1, ?, ?)
    `);

    let sortOrder = 0;

    for (const name of ["Salary", "Freelance", "Investments"]) {
      stmt.run(LOCAL_USER_ID, name, "income", sortOrder, now);
      sortOrder += 1;
    }

    for (const name of ["Housing", "Utilities", "Subscriptions", "Transport", "Food", "Health"]) {
      stmt.run(LOCAL_USER_ID, name, "expense", sortOrder, now);
      sortOrder += 1;
    }
  }
}

export function getLocalUserId() {
  migrate();
  return LOCAL_USER_ID;
}

export function listCurrencies(): Currency[] {
  migrate();
  const rows = getDb()
    .prepare("SELECT code, name, symbol, minor_unit, is_base FROM currencies ORDER BY is_base DESC, code")
    .all() as Array<{
    code: string;
    name: string;
    symbol: string;
    minor_unit: number;
    is_base: number;
  }>;

  return rows.map((row) => ({
    code: row.code,
    name: row.name,
    symbol: row.symbol,
    minorUnit: row.minor_unit,
    isBase: row.is_base === 1
  }));
}

export function getBaseCurrency() {
  const base = listCurrencies().find((currency) => currency.isBase);
  if (!base) {
    throw new Error("No base currency configured.");
  }

  return base;
}

/** A currency code that is not configured (e.g. a base currency that does not exist). */
export class UnknownCurrencyError extends Error {}

/**
 * Changing the minor unit of an existing currency would reinterpret every stored
 * `amount_minor` in that currency (e.g. 12345 cents = 123.45 would become 12.345),
 * so it is refused; only the name and symbol can be updated.
 */
export class CurrencyPrecisionChangeError extends Error {}

export function saveCurrency(input: Currency) {
  migrate();
  const db = getDb();
  const code = input.code.toUpperCase();
  db.exec("BEGIN IMMEDIATE");
  try {
    const existing = db.prepare("SELECT minor_unit FROM currencies WHERE code = ?").get(code) as { minor_unit: number } | undefined;
    if (existing && existing.minor_unit !== input.minorUnit) {
      throw new CurrencyPrecisionChangeError(`Minor unit of ${code} cannot change.`);
    }
    db.prepare(`
      INSERT INTO currencies (code, name, symbol, minor_unit, is_base)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(code) DO UPDATE SET
        name = excluded.name,
        symbol = excluded.symbol
    `).run(code, input.name, input.symbol, input.minorUnit, input.isBase ? 1 : 0);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** Moves the base flag atomically; an unknown code leaves the current base untouched. */
export function setBaseCurrency(code: string) {
  migrate();
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!db.prepare("SELECT 1 FROM currencies WHERE code = ?").get(code)) {
      throw new UnknownCurrencyError(`Unknown currency ${code}.`);
    }
    db.exec("UPDATE currencies SET is_base = 0");
    db.prepare("UPDATE currencies SET is_base = 1 WHERE code = ?").run(code);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function listCategories(type?: CategoryType, activeOnly = true): Category[] {
  migrate();
  const clauses = ["user_id = ?"];
  const params: Array<string | number> = [LOCAL_USER_ID];

  if (type) {
    clauses.push("type = ?");
    params.push(type);
  }

  if (activeOnly) {
    clauses.push("is_active = 1");
  }

  const rows = getDb()
    .prepare(`
      SELECT id, user_id, name, type, is_active, created_at
      , sort_order
      FROM categories
      WHERE ${clauses.join(" AND ")}
      ORDER BY type, sort_order, name
    `)
    .all(...params) as Array<{
    id: number;
    user_id: string;
    name: string;
    type: CategoryType;
    is_active: number;
    sort_order: number;
    created_at: string;
  }>;

  return rows.map((row) => ({
    id: row.id,
    userId: row.user_id,
    name: row.name,
    type: row.type,
    isActive: row.is_active === 1,
    sortOrder: row.sort_order,
    createdAt: row.created_at
  }));
}

export function upsertCategory(input: {
  id?: number;
  name: string;
  type: CategoryType;
  isActive?: boolean;
}) {
  migrate();
  const db = getDb();

  if (input.id) {
    db.prepare(`
      UPDATE categories
      SET name = ?, type = ?, is_active = ?
      WHERE id = ? AND user_id = ?
    `).run(input.name, input.type, input.isActive === false ? 0 : 1, input.id, LOCAL_USER_ID);
    return;
  }

  db.prepare(`
    INSERT INTO categories (user_id, name, type, is_active, created_at)
    VALUES (?, ?, ?, 1, ?)
  `).run(LOCAL_USER_ID, input.name, input.type, nowIso());
}

export function deactivateCategory(id: number) {
  migrate();
  getDb()
    .prepare("UPDATE categories SET is_active = 0 WHERE id = ? AND user_id = ?")
    .run(id, LOCAL_USER_ID);
}

export function reorderExpenseCategories(categoryIds: number[]) {
  migrate();
  const db = getDb();
  const expenseCategories = listCategories("expense", false);
  const allowedIds = new Set(expenseCategories.map((category) => category.id));

  if (categoryIds.length === 0 || categoryIds.some((id) => !allowedIds.has(id))) {
    throw new Error("Invalid expense category order.");
  }

  const requestedIds = new Set(categoryIds);
  const orderedIds = [
    ...categoryIds,
    ...expenseCategories.filter((category) => !requestedIds.has(category.id)).map((category) => category.id)
  ];
  const updateStmt = db.prepare("UPDATE categories SET sort_order = ? WHERE id = ? AND user_id = ?");
  orderedIds.forEach((id, index) => {
    updateStmt.run(index, id, LOCAL_USER_ID);
  });
}

export function listIncomeItems(): IncomeItem[] {
  migrate();
  const rows = getDb()
    .prepare(`
      SELECT i.id, i.user_id, i.category_id, c.name AS category_name, i.description,
        i.currency_code, i.amount_minor, i.fx_rate_to_base, i.frequency,
        i.custom_interval, i.custom_unit, i.custom_anchor, i.custom_day_of_month,
        i.custom_day_of_week, i.start_date, i.end_date, i.is_active
      FROM income_items i
      JOIN categories c ON c.id = i.category_id
      WHERE i.user_id = ? AND i.is_active = 1
      ORDER BY i.description
    `)
    .all(LOCAL_USER_ID) as Array<{
    id: number;
    user_id: string;
    category_id: number;
    category_name: string;
    description: string;
    currency_code: string;
    amount_minor: number;
    fx_rate_to_base: number | null;
    frequency: Frequency;
    custom_interval: number | null;
    custom_unit: CustomRecurrenceUnit | null;
    custom_anchor: CustomRecurrenceAnchor | null;
    custom_day_of_month: number | null;
    custom_day_of_week: number | null;
    start_date: string;
    end_date: string | null;
    is_active: number;
  }>;

  return rows.map((row) => ({
    id: row.id,
    userId: row.user_id,
    categoryId: row.category_id,
    categoryName: row.category_name,
    description: row.description,
    currencyCode: row.currency_code,
    amountMinor: row.amount_minor,
    fxRateToBase: row.fx_rate_to_base,
    frequency: row.frequency,
    customInterval: row.custom_interval,
    customUnit: row.custom_unit,
    customAnchor: row.custom_anchor,
    customDayOfMonth: row.custom_day_of_month,
    customDayOfWeek: row.custom_day_of_week,
    startDate: row.start_date,
    endDate: row.end_date,
    isActive: row.is_active === 1
  }));
}

export function upsertIncomeItem(input: {
  id?: number;
  categoryId: number;
  description: string;
  currencyCode: string;
  amountMinor: number;
  fxRateToBase: number | null;
  frequency?: Frequency;
  customInterval?: number | null;
  customUnit?: CustomRecurrenceUnit | null;
  customAnchor?: CustomRecurrenceAnchor | null;
  customDayOfMonth?: number | null;
  customDayOfWeek?: number | null;
  startDate?: string;
  endDate?: string | null;
}) {
  migrate();
  const db = getDb();
  const now = nowIso();
  const frequency = input.frequency ?? "monthly";
  const startDate = input.startDate ?? "1970-01-01";

  if (input.id) {
    db.prepare(`
      UPDATE income_items
      SET category_id = ?, description = ?, currency_code = ?, amount_minor = ?,
        fx_rate_to_base = ?, frequency = ?, custom_interval = ?, custom_unit = ?,
        custom_anchor = ?, custom_day_of_month = ?, custom_day_of_week = ?,
        start_date = ?, end_date = ?, updated_at = ?
      WHERE id = ? AND user_id = ?
    `).run(
      input.categoryId,
      input.description,
      input.currencyCode,
      input.amountMinor,
      input.fxRateToBase,
      frequency,
      input.customInterval ?? null,
      input.customUnit ?? null,
      input.customAnchor ?? null,
      input.customDayOfMonth ?? null,
      input.customDayOfWeek ?? null,
      startDate,
      input.endDate ?? null,
      now,
      input.id,
      LOCAL_USER_ID
    );
    return;
  }

  db.prepare(`
    INSERT INTO income_items (
      user_id, category_id, description, currency_code, amount_minor,
      fx_rate_to_base, frequency, custom_interval, custom_unit, custom_anchor,
      custom_day_of_month, custom_day_of_week, start_date, end_date,
      is_active, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
  `).run(
    LOCAL_USER_ID,
    input.categoryId,
    input.description,
    input.currencyCode,
    input.amountMinor,
    input.fxRateToBase,
    frequency,
    input.customInterval ?? null,
    input.customUnit ?? null,
    input.customAnchor ?? null,
    input.customDayOfMonth ?? null,
    input.customDayOfWeek ?? null,
    startDate,
    input.endDate ?? null,
    now,
    now
  );
}

export function deleteIncomeItem(id: number) {
  migrate();
  getDb()
    .prepare("UPDATE income_items SET is_active = 0, updated_at = ? WHERE id = ? AND user_id = ?")
    .run(nowIso(), id, LOCAL_USER_ID);
}

export function listRecurringExpenses(): RecurringExpense[] {
  migrate();
  const rows = getDb()
    .prepare(`
      SELECT e.id, e.user_id, e.category_id, c.name AS category_name,
        e.description,
        e.currency_code, e.amount_minor, e.fx_rate_to_base, e.frequency,
        e.custom_interval, e.custom_unit, e.custom_anchor, e.custom_day_of_month,
        e.custom_day_of_week, e.is_optional,
        e.start_date, e.end_date, e.is_active, e.match_key
      FROM recurring_expenses e
      JOIN categories c ON c.id = e.category_id
      WHERE e.user_id = ? AND e.is_active = 1
      ORDER BY e.description
    `)
    .all(LOCAL_USER_ID) as Array<{
    id: number;
    user_id: string;
    category_id: number;
    category_name: string;
    description: string;
    currency_code: string;
    amount_minor: number;
    fx_rate_to_base: number | null;
    frequency: Frequency;
    custom_interval: number | null;
    custom_unit: CustomRecurrenceUnit | null;
    custom_anchor: CustomRecurrenceAnchor | null;
    custom_day_of_month: number | null;
    custom_day_of_week: number | null;
    is_optional: number;
    start_date: string;
    end_date: string | null;
    is_active: number;
    match_key: string | null;
  }>;

  return rows.map((row) => ({
    id: row.id,
    userId: row.user_id,
    categoryId: row.category_id,
    categoryName: row.category_name,
    description: row.description,
    currencyCode: row.currency_code,
    amountMinor: row.amount_minor,
    fxRateToBase: row.fx_rate_to_base,
    frequency: row.frequency,
    customInterval: row.custom_interval,
    customUnit: row.custom_unit,
    customAnchor: row.custom_anchor,
    customDayOfMonth: row.custom_day_of_month,
    customDayOfWeek: row.custom_day_of_week,
    isOptional: row.is_optional === 1,
    startDate: row.start_date,
    endDate: row.end_date,
    isActive: row.is_active === 1,
    matchKey: row.match_key
  }));
}

export function upsertRecurringExpense(input: {
  id?: number;
  categoryId: number;
  description: string;
  currencyCode: string;
  amountMinor: number;
  fxRateToBase: number | null;
  frequency: Frequency;
  customInterval?: number | null;
  customUnit?: CustomRecurrenceUnit | null;
  customAnchor?: CustomRecurrenceAnchor | null;
  customDayOfMonth?: number | null;
  customDayOfWeek?: number | null;
  isOptional: boolean;
  startDate: string;
  endDate: string | null;
}) {
  migrate();
  const db = getDb();
  const now = nowIso();

  if (input.id) {
    db.prepare(`
      UPDATE recurring_expenses
      SET category_id = ?, description = ?, currency_code = ?, amount_minor = ?,
        fx_rate_to_base = ?, frequency = ?, custom_interval = ?, custom_unit = ?,
        custom_anchor = ?, custom_day_of_month = ?, custom_day_of_week = ?,
        is_optional = ?, start_date = ?, end_date = ?, updated_at = ?
      WHERE id = ? AND user_id = ?
    `).run(
      input.categoryId,
      input.description,
      input.currencyCode,
      input.amountMinor,
      input.fxRateToBase,
      input.frequency,
      input.customInterval ?? null,
      input.customUnit ?? null,
      input.customAnchor ?? null,
      input.customDayOfMonth ?? null,
      input.customDayOfWeek ?? null,
      input.isOptional ? 1 : 0,
      input.startDate,
      input.endDate,
      now,
      input.id,
      LOCAL_USER_ID
    );
    return;
  }

  db.prepare(`
    INSERT INTO recurring_expenses (
      user_id, category_id, description, currency_code, amount_minor,
      fx_rate_to_base, frequency, custom_interval, custom_unit, custom_anchor,
      custom_day_of_month, custom_day_of_week, is_optional, start_date, end_date,
      is_active, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
  `).run(
    LOCAL_USER_ID,
    input.categoryId,
    input.description,
    input.currencyCode,
    input.amountMinor,
    input.fxRateToBase,
    input.frequency,
    input.customInterval ?? null,
    input.customUnit ?? null,
    input.customAnchor ?? null,
    input.customDayOfMonth ?? null,
    input.customDayOfWeek ?? null,
    input.isOptional ? 1 : 0,
    input.startDate,
    input.endDate,
    now,
    now
  );
}

export function deleteRecurringExpense(id: number) {
  migrate();
  getDb()
    .prepare("UPDATE recurring_expenses SET is_active = 0, updated_at = ? WHERE id = ? AND user_id = ?")
    .run(nowIso(), id, LOCAL_USER_ID);
}

export function listFinancialPlans(): FinancialPlan[] {
  migrate();
  const rows = getDb()
    .prepare(`
      SELECT id, user_id, name, target_date, currency_code, target_amount_minor,
        fx_rate_to_base, notes, is_active
      FROM financial_plans
      WHERE user_id = ? AND is_active = 1
      ORDER BY target_date, name
    `)
    .all(LOCAL_USER_ID) as Array<{
    id: number;
    user_id: string;
    name: string;
    target_date: string;
    currency_code: string;
    target_amount_minor: number;
    fx_rate_to_base: number | null;
    notes: string | null;
    is_active: number;
  }>;

  return rows.map((row) => ({
    id: row.id,
    userId: row.user_id,
    name: row.name,
    targetDate: row.target_date,
    currencyCode: row.currency_code,
    targetAmountMinor: row.target_amount_minor,
    fxRateToBase: row.fx_rate_to_base,
    notes: row.notes,
    isActive: row.is_active === 1
  }));
}

export function upsertFinancialPlan(input: {
  id?: number;
  name: string;
  targetDate: string;
  currencyCode: string;
  targetAmountMinor: number;
  fxRateToBase: number | null;
  notes: string | null;
}) {
  migrate();
  const db = getDb();
  const now = nowIso();

  if (input.id) {
    db.prepare(`
      UPDATE financial_plans
      SET name = ?, target_date = ?, currency_code = ?, target_amount_minor = ?,
        fx_rate_to_base = ?, notes = ?, updated_at = ?
      WHERE id = ? AND user_id = ?
    `).run(
      input.name,
      input.targetDate,
      input.currencyCode,
      input.targetAmountMinor,
      input.fxRateToBase,
      input.notes,
      now,
      input.id,
      LOCAL_USER_ID
    );
    return;
  }

  db.prepare(`
    INSERT INTO financial_plans (
      user_id, name, target_date, currency_code, target_amount_minor,
      fx_rate_to_base, notes, is_active, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
  `).run(
    LOCAL_USER_ID,
    input.name,
    input.targetDate,
    input.currencyCode,
    input.targetAmountMinor,
    input.fxRateToBase,
    input.notes,
    now,
    now
  );
}

export function deleteFinancialPlan(id: number) {
  migrate();
  const db = getDb();
  const now = nowIso();
  db.prepare("UPDATE financial_plans SET is_active = 0, updated_at = ? WHERE id = ? AND user_id = ?").run(
    now,
    id,
    LOCAL_USER_ID
  );
  db.prepare("UPDATE plan_items SET is_active = 0, updated_at = ? WHERE plan_id = ? AND user_id = ?").run(
    now,
    id,
    LOCAL_USER_ID
  );
}

export function listPlanItems(planId?: number): PlanItem[] {
  migrate();
  const clauses = ["user_id = ?", "is_active = 1"];
  const params: Array<string | number> = [LOCAL_USER_ID];

  if (planId) {
    clauses.push("plan_id = ?");
    params.push(planId);
  }

  const rows = getDb()
    .prepare(`
      SELECT id, user_id, plan_id, description, currency_code, amount_minor,
        fx_rate_to_base, is_done, is_active
      FROM plan_items
      WHERE ${clauses.join(" AND ")}
      ORDER BY is_done, description
    `)
    .all(...params) as Array<{
    id: number;
    user_id: string;
    plan_id: number;
    description: string;
    currency_code: string;
    amount_minor: number;
    fx_rate_to_base: number | null;
    is_done: number;
    is_active: number;
  }>;

  return rows.map((row) => ({
    id: row.id,
    userId: row.user_id,
    planId: row.plan_id,
    description: row.description,
    currencyCode: row.currency_code,
    amountMinor: row.amount_minor,
    fxRateToBase: row.fx_rate_to_base,
    isDone: row.is_done === 1,
    isActive: row.is_active === 1
  }));
}

export function upsertPlanItem(input: {
  id?: number;
  planId: number;
  description: string;
  currencyCode: string;
  amountMinor: number;
  fxRateToBase: number | null;
  isDone: boolean;
}) {
  migrate();
  const db = getDb();
  const now = nowIso();

  if (input.id) {
    db.prepare(`
      UPDATE plan_items
      SET description = ?, currency_code = ?, amount_minor = ?, fx_rate_to_base = ?,
        is_done = ?, updated_at = ?
      WHERE id = ? AND plan_id = ? AND user_id = ?
    `).run(
      input.description,
      input.currencyCode,
      input.amountMinor,
      input.fxRateToBase,
      input.isDone ? 1 : 0,
      now,
      input.id,
      input.planId,
      LOCAL_USER_ID
    );
    return;
  }

  db.prepare(`
    INSERT INTO plan_items (
      user_id, plan_id, description, currency_code, amount_minor,
      fx_rate_to_base, is_done, is_active, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
  `).run(
    LOCAL_USER_ID,
    input.planId,
    input.description,
    input.currencyCode,
    input.amountMinor,
    input.fxRateToBase,
    input.isDone ? 1 : 0,
    now,
    now
  );
}

export function setPlanItemDone(id: number, isDone: boolean) {
  migrate();
  getDb()
    .prepare("UPDATE plan_items SET is_done = ?, updated_at = ? WHERE id = ? AND user_id = ?")
    .run(isDone ? 1 : 0, nowIso(), id, LOCAL_USER_ID);
}

export function deletePlanItem(id: number) {
  migrate();
  getDb()
    .prepare("UPDATE plan_items SET is_active = 0, updated_at = ? WHERE id = ? AND user_id = ?")
    .run(nowIso(), id, LOCAL_USER_ID);
}

/**
 * Inserts an imported transaction, skipping it if its Message-ID was already
 * recorded for this user (idempotent re-processing). Returns whether a row was
 * actually inserted so the ingest run can report inserted vs skipped.
 */
/**
 * Keys stored in import_category_rules.description_key:
 *  - exact rule:    the trimmed, whitespace-collapsed, lower-cased description;
 *  - merchant rule: MERCHANT_RULE_PREFIX + merchantKey(description).
 * The prefix starts with a tab. An exact key is trim()med, and trim() removes
 * exactly the characters \s matches, so an exact key can never start with a
 * tab: the two kinds cannot collide and no schema change is needed.
 */
const MERCHANT_RULE_PREFIX = "\tmerchant:";
const TRANSFER_RULE_PREFIX = "\ttransfer:";
const TRANSFER_LAST4_RE = /^\d{3,4}$/;

function exactRuleKey(description: string): string {
  return description.trim().replace(/\s+/g, " ").toLocaleLowerCase("es");
}

function merchantRuleKey(description: string): string | null {
  const key = merchantKey(description);
  return key === null ? null : MERCHANT_RULE_PREFIX + key;
}

function transferRuleKey(last4: string | null | undefined): string | null {
  if (typeof last4 !== "string") return null;
  const trimmed = last4.trim();
  return TRANSFER_LAST4_RE.test(trimmed) ? TRANSFER_RULE_PREFIX + trimmed : null;
}

function ruleCategory(key: string): number | undefined {
  const rule = getDb().prepare(`SELECT c.id FROM import_category_rules r JOIN categories c ON c.id=r.category_id
    WHERE r.description_key=? AND c.user_id=? AND c.type='expense' AND c.is_active=1`).get(key, LOCAL_USER_ID) as { id: number } | undefined;
  return rule?.id;
}

/**
 * Call after migrate. Looks up a learned category rule for an outgoing transfer
 * by destination account `last4`. Returns null when no valid destination exists,
 * when the destination is marked as an own account, or when no active expense
 * rule exists — never falls back to "Other".
 */
export function automaticTransferCategory(last4: string | null | undefined): number | null {
  const key = transferRuleKey(last4);
  if (key === null) return null;
  const trimmed = last4!.trim();
  const contact = getDb()
    .prepare("SELECT is_own FROM contacts WHERE user_id = ? AND last4 = ?")
    .get(LOCAL_USER_ID, trimmed) as { is_own: number } | undefined;
  if (contact?.is_own === 1) return null;
  return ruleCategory(key) ?? null;
}

/**
 * Call after migrate. Lookup order: exact-description rule, then merchant-key
 * rule, then the "Other" expense category. Rules are learned only from explicit
 * edits; this only chooses a category for a row being created or still NULL.
 */
export function automaticImportCategory(description: string): number {
  const db = getDb();
  const exact = ruleCategory(exactRuleKey(description));
  if (exact !== undefined) return exact;
  const merchantRule = merchantRuleKey(description);
  const byMerchant = merchantRule === null ? undefined : ruleCategory(merchantRule);
  if (byMerchant !== undefined) return byMerchant;
  let other = db.prepare("SELECT id FROM categories WHERE user_id=? AND type='expense' AND is_active=1 AND lower(name)='other' ORDER BY id LIMIT 1").get(LOCAL_USER_ID) as { id: number } | undefined;
  if (!other) {
    const result = db.prepare("INSERT INTO categories (user_id, name, type, is_active, sort_order, created_at) VALUES (?, 'Other', 'expense', 1, 9999, ?)").run(LOCAL_USER_ID, nowIso());
    other = { id: Number(result.lastInsertRowid) };
  }
  return other.id;
}

/**
 * Remembers an explicit choice for the exact description and, when the
 * description yields a non-generic merchant key, for that merchant (last choice
 * wins). Only rules are written: categories already stored on other movements
 * are never rewritten here.
 */
export function rememberImportCategory(description: string, categoryId: number) {
  const db = getDb();
  const valid = db.prepare("SELECT id FROM categories WHERE id=? AND user_id=? AND type='expense' AND is_active=1").get(categoryId, LOCAL_USER_ID);
  if (!valid) throw new Error("Invalid category.");
  const key = exactRuleKey(description);
  if (!key) throw new Error("Empty description.");
  const upsert = db.prepare("INSERT INTO import_category_rules (description_key, category_id) VALUES (?, ?) ON CONFLICT(description_key) DO UPDATE SET category_id=excluded.category_id");
  upsert.run(key, categoryId);
  const merchantRule = merchantRuleKey(description);
  if (merchantRule !== null) upsert.run(merchantRule, categoryId);
}

export function setTransactionCategory(id: number, categoryId: number | null) {
  migrate();
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const row = db
      .prepare(`
        SELECT t.kind, t.description, t.counterparty_last4,
          COALESCE(r.decision, t.status) AS effective_status
        FROM transactions t
        LEFT JOIN transaction_reviews r ON r.transaction_id = t.id
        WHERE t.id = ? AND t.user_id = ?
      `)
      .get(id, LOCAL_USER_ID) as
      | {
          kind: TransactionKind;
          description: string;
          counterparty_last4: string | null;
          effective_status: string;
        }
      | undefined;

    if (!row || row.kind === "transfer_in" || row.effective_status === "discarded") {
      throw new Error("Invalid transaction.");
    }

    if (row.kind === "purchase") {
      if (categoryId === null || !Number.isSafeInteger(categoryId) || categoryId <= 0) {
        throw new Error("Invalid category.");
      }
      rememberImportCategory(row.description, categoryId);
      db.prepare("UPDATE transactions SET category_id = ? WHERE id = ? AND user_id = ?").run(
        categoryId,
        id,
        LOCAL_USER_ID
      );
      db.exec("COMMIT");
      return;
    }

    // kind === "transfer_out"
    if (row.counterparty_last4) {
      const contact = db
        .prepare("SELECT is_own FROM contacts WHERE user_id = ? AND last4 = ?")
        .get(LOCAL_USER_ID, row.counterparty_last4) as { is_own: number } | undefined;
      if (contact?.is_own === 1) {
        throw new Error("Cannot categorize own-account transfer.");
      }
    }

    const settlementLink = db
      .prepare("SELECT 1 FROM splitwise_settlement_links WHERE transaction_id = ?")
      .get(id);
    if (settlementLink) {
      throw new Error("Cannot categorize Splitwise settlement transfer.");
    }

    const key = transferRuleKey(row.counterparty_last4);
    if (categoryId === null) {
      db.prepare("UPDATE transactions SET category_id = NULL WHERE id = ? AND user_id = ?").run(id, LOCAL_USER_ID);
      if (key !== null) {
        db.prepare("DELETE FROM import_category_rules WHERE description_key = ?").run(key);
      }
      db.exec("COMMIT");
      return;
    }

    if (!Number.isSafeInteger(categoryId) || categoryId <= 0) {
      throw new Error("Invalid category.");
    }
    const valid = db
      .prepare("SELECT id FROM categories WHERE id = ? AND user_id = ? AND type = 'expense' AND is_active = 1")
      .get(categoryId, LOCAL_USER_ID);
    if (!valid) {
      throw new Error("Invalid category.");
    }

    db.prepare("UPDATE transactions SET category_id = ? WHERE id = ? AND user_id = ?").run(
      categoryId,
      id,
      LOCAL_USER_ID
    );
    if (key !== null) {
      db.prepare(
        "INSERT INTO import_category_rules (description_key, category_id) VALUES (?, ?) ON CONFLICT(description_key) DO UPDATE SET category_id = excluded.category_id"
      ).run(key, categoryId);
    }
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export function insertImportedTransaction(input: {
  txnDate: string;
  description: string;
  currencyCode: string;
  amountMinor: number;
  categoryId?: number | null;
  kind?: TransactionKind;
  cardNetwork?: string | null;
  cardLast4?: string | null;
  paymentMethod?: PaymentMethod | null;
  counterpartyBank?: string | null;
  counterpartyLast4?: string | null;
  isRefund?: boolean;
  isBillPayment?: boolean;
  source: string;
  messageId: string;
  rawExcerpt?: string | null;
  senderAuth?: SenderAuthVerdict | null;
}): { inserted: boolean } {
  migrate();
  const result = getDb()
    .prepare(`
      INSERT INTO transactions (
        user_id, txn_date, description, currency_code, amount_minor, category_id,
        card_network, card_last4, source, message_id, raw_excerpt, status, created_at, kind, sender_auth, payment_method,
        counterparty_bank, counterparty_last4, is_refund, is_bill_payment
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, message_id) DO NOTHING
    `)
    .run(
      LOCAL_USER_ID,
      input.txnDate,
      input.description,
      input.currencyCode,
      input.amountMinor,
      input.categoryId !== undefined
        ? input.categoryId
        : input.kind === "transfer_out"
          ? automaticTransferCategory(input.counterpartyLast4)
          : input.kind === "transfer_in"
            ? null
            : automaticImportCategory(input.description),
      input.cardNetwork ?? null,
      input.cardLast4 ?? null,
      input.source,
      input.messageId,
      input.rawExcerpt ?? null,
      "confirmed",
      nowIso(),
      input.kind ?? "purchase",
      input.senderAuth ?? null,
      input.kind === "transfer_out" || input.kind === "transfer_in" ? null : input.paymentMethod ?? null,
      input.kind === "transfer_out" ? input.counterpartyBank ?? null : null,
      input.kind === "transfer_out" ? input.counterpartyLast4 ?? null : null,
      (input.kind ?? "purchase") === "purchase" && input.isRefund ? 1 : 0,
      (input.kind ?? "purchase") === "purchase" && input.isBillPayment ? 1 : 0
    );

  return { inserted: result.changes > 0 };
}

export function listTransactions(limit = 200): Transaction[] {
  migrate();
  const rows = getDb()
    .prepare(`
      SELECT t.id, t.user_id, t.txn_date, t.description, t.currency_code, t.amount_minor, t.category_id,
        t.card_network, t.card_last4, t.source, t.message_id, t.raw_excerpt, t.kind,
        CASE WHEN COALESCE(r.decision, t.status) = 'discarded' THEN 'discarded' ELSE 'confirmed' END AS status, t.created_at, t.sender_auth, t.payment_method,
        t.counterparty_bank, t.counterparty_last4, t.is_refund, t.is_bill_payment
      FROM transactions t
      LEFT JOIN transaction_reviews r ON r.transaction_id = t.id
      WHERE t.user_id = ?
      ORDER BY t.txn_date DESC, t.id DESC
      LIMIT ?
    `)
    .all(LOCAL_USER_ID, limit) as Array<{
    id: number;
    user_id: string;
    txn_date: string;
    description: string;
    currency_code: string;
    amount_minor: number;
    category_id: number | null;
    kind: TransactionKind;
    card_network: string | null;
    card_last4: string | null;
    source: string;
    message_id: string | null;
    raw_excerpt: string | null;
    status: TransactionStatus;
    created_at: string;
    sender_auth: string | null;
    payment_method: string | null;
    counterparty_bank: string | null;
    counterparty_last4: string | null;
    is_refund: number;
    is_bill_payment: number;
  }>;

  return rows.map((row) => ({
    id: row.id,
    userId: row.user_id,
    txnDate: row.txn_date,
    description: row.description,
    currencyCode: row.currency_code,
    amountMinor: row.amount_minor,
    categoryId: row.category_id,
    kind: row.kind,
    cardNetwork: row.card_network,
    cardLast4: row.card_last4,
    source: row.source,
    messageId: row.message_id,
    rawExcerpt: row.raw_excerpt,
    status: row.status,
    createdAt: row.created_at,
    senderAuth: isSenderAuthVerdict(row.sender_auth) ? row.sender_auth : null,
    paymentMethod: row.payment_method === "credit" || row.payment_method === "debit" ? row.payment_method : null,
    counterpartyBank: row.counterparty_bank,
    counterpartyLast4: row.counterparty_last4,
    isRefund: row.is_refund === 1,
    isBillPayment: row.is_bill_payment === 1
  }));
}

/** Keep review decisions without deleting the original import or its idempotency key. */
export function reviewImportedTransaction(id: number, decision: "confirmed" | "discarded") {
  if (!Number.isSafeInteger(id) || id <= 0 || !["confirmed", "discarded"].includes(decision)) {
    throw new Error("Invalid review decision.");
  }
  migrate();
  const result = getDb().prepare(`
    INSERT INTO transaction_reviews (transaction_id, decision, reviewed_at)
    SELECT id, ?, ? FROM transactions WHERE id = ? AND user_id = ?
    ON CONFLICT(transaction_id) DO UPDATE SET decision = excluded.decision, reviewed_at = excluded.reviewed_at
  `).run(decision, nowIso(), id, LOCAL_USER_ID);
  if (result.changes !== 1) throw new Error("Transaction not found.");
}

/** Records the outcome of an ingest run for observability and the staleness watchdog. */
export function recordIngestRun(input: {
  source: string;
  startedAt: string;
  messagesSeen: number;
  inserted: number;
  skipped: number;
  status: "ok" | "error";
  error?: string | null;
}) {
  migrate();
  getDb()
    .prepare(`
      INSERT INTO ingest_runs (
        source, started_at, finished_at, messages_seen, inserted, skipped, status, error
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .run(
      input.source,
      input.startedAt,
      nowIso(),
      input.messagesSeen,
      input.inserted,
      input.skipped,
      input.status,
      input.error ?? null
    );
}

export function getIngestCursor(mailboxKey: string): { uidValidity: string; lastUid: number } | null {
  migrate();
  const row = getDb().prepare("SELECT uid_validity, last_uid FROM ingest_cursors WHERE mailbox_key = ?").get(mailboxKey) as { uid_validity: string; last_uid: number } | undefined;
  return row ? { uidValidity: row.uid_validity, lastUid: row.last_uid } : null;
}

export function saveIngestCursor(mailboxKey: string, uidValidity: string, lastUid: number): void {
  if (!Number.isSafeInteger(lastUid) || lastUid < 0) throw new Error("Invalid ingest cursor.");
  migrate();
  getDb().prepare(`INSERT INTO ingest_cursors (mailbox_key, uid_validity, last_uid) VALUES (?, ?, ?)
    ON CONFLICT(mailbox_key) DO UPDATE SET uid_validity = excluded.uid_validity, last_uid = excluded.last_uid`).run(mailboxKey, uidValidity, lastUid);
}

export function latestItauIngestRun(): { finishedAt: string | null; status: string; messagesSeen: number; inserted: number; skipped: number } | null {
  migrate();
  // Only IMAP runs (`itau_email`). Rows from the removed Gmail API path (`gmail_api`) stay in the table but are not read.
  const row = getDb().prepare("SELECT finished_at, status, messages_seen, inserted, skipped FROM ingest_runs WHERE source = ? ORDER BY id DESC LIMIT 1").get("itau_email") as { finished_at: string | null; status: string; messages_seen: number; inserted: number; skipped: number } | undefined;
  return row ? { finishedAt: row.finished_at, status: row.status, messagesSeen: row.messages_seen, inserted: row.inserted, skipped: row.skipped } : null;
}

export function listOpeningBalances(): OpeningBalance[] {
  migrate();
  const rows = getDb()
    .prepare("SELECT currency_code, amount_minor, as_of_date FROM opening_balances WHERE user_id = ? ORDER BY currency_code")
    .all(LOCAL_USER_ID) as Array<{ currency_code: string; amount_minor: number; as_of_date: string }>;
  return rows.map((row) => ({ currencyCode: row.currency_code, amountMinor: row.amount_minor, asOfDate: row.as_of_date }));
}

/** One opening balance per currency: saving again replaces it. */
export function setOpeningBalance(input: OpeningBalance): void {
  migrate();
  getDb().prepare(`
    INSERT INTO opening_balances (user_id, currency_code, amount_minor, as_of_date, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(user_id, currency_code) DO UPDATE SET amount_minor = excluded.amount_minor, as_of_date = excluded.as_of_date, updated_at = excluded.updated_at
  `).run(LOCAL_USER_ID, input.currencyCode, input.amountMinor, input.asOfDate, nowIso());
}

export function clearOpeningBalance(currencyCode: string): void {
  migrate();
  getDb().prepare("DELETE FROM opening_balances WHERE user_id = ? AND currency_code = ?").run(LOCAL_USER_ID, currencyCode);
}

export function listBalanceAdjustments(): BalanceAdjustment[] {
  migrate();
  const rows = getDb()
    .prepare("SELECT id, currency_code, amount_minor, adjustment_date, note, created_at FROM balance_adjustments WHERE user_id = ? ORDER BY adjustment_date DESC, id DESC")
    .all(LOCAL_USER_ID) as Array<{ id: number; currency_code: string; amount_minor: number; adjustment_date: string; note: string; created_at: string }>;
  return rows.map((row) => ({
    id: row.id,
    currencyCode: row.currency_code,
    amountMinor: row.amount_minor,
    adjustmentDate: row.adjustment_date,
    note: row.note,
    createdAt: row.created_at
  }));
}

export function addBalanceAdjustment(input: Omit<BalanceAdjustment, "id" | "createdAt">): number {
  migrate();
  const result = getDb()
    .prepare("INSERT INTO balance_adjustments (user_id, currency_code, amount_minor, adjustment_date, note, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(LOCAL_USER_ID, input.currencyCode, input.amountMinor, input.adjustmentDate, input.note, nowIso());
  return Number(result.lastInsertRowid);
}

export function deleteBalanceAdjustment(id: number): void {
  migrate();
  getDb().prepare("DELETE FROM balance_adjustments WHERE id = ? AND user_id = ?").run(id, LOCAL_USER_ID);
}

export function listBills(): Bill[] {
  migrate();
  const rows = getDb()
    .prepare("SELECT id, name, amount_minor, currency_code, due_day, is_active, created_at FROM bills WHERE user_id = ? ORDER BY id")
    .all(LOCAL_USER_ID) as Array<{ id: number; name: string; amount_minor: number | null; currency_code: string | null; due_day: number | null; is_active: number; created_at: string }>;
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    amountMinor: row.amount_minor,
    currencyCode: row.currency_code,
    dueDay: row.due_day,
    isActive: row.is_active === 1,
    createdAt: row.created_at
  }));
}

/** Creates a bill (no id) or updates an active one. Amount and currency go together or not at all. */
export function upsertBill(input: { id?: number; name: string; amountMinor: number | null; currencyCode: string | null; dueDay: number | null }): number {
  migrate();
  const db = getDb();
  const now = nowIso();
  if (input.id === undefined) {
    const result = db
      .prepare("INSERT INTO bills (user_id, name, amount_minor, currency_code, due_day, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(LOCAL_USER_ID, input.name, input.amountMinor, input.currencyCode, input.dueDay, now, now);
    return Number(result.lastInsertRowid);
  }
  const result = db
    .prepare("UPDATE bills SET name = ?, amount_minor = ?, currency_code = ?, due_day = ?, updated_at = ? WHERE id = ? AND user_id = ? AND is_active = 1")
    .run(input.name, input.amountMinor, input.currencyCode, input.dueDay, now, input.id, LOCAL_USER_ID);
  if (result.changes !== 1) throw new Error("Bill not found.");
  return input.id;
}

/** Removes a bill from future months; months where it was paid keep showing it. */
export function archiveBill(id: number): void {
  migrate();
  getDb().prepare("UPDATE bills SET is_active = 0, updated_at = ? WHERE id = ? AND user_id = ?").run(nowIso(), id, LOCAL_USER_ID);
}

export function listBillPayments(month: string): BillPayment[] {
  migrate();
  const rows = getDb()
    .prepare("SELECT p.bill_id, p.month, p.paid_at FROM bill_payments p JOIN bills b ON b.id = p.bill_id WHERE b.user_id = ? AND p.month = ?")
    .all(LOCAL_USER_ID, month) as Array<{ bill_id: number; month: string; paid_at: string }>;
  return rows.map((row) => ({ billId: row.bill_id, month: row.month, paidAt: row.paid_at }));
}

/** Marks or unmarks a bill as paid for a month. Only the owner's bills; paid_at is set by the server. */
export function setBillPaid(billId: number, month: string, paid: boolean): void {
  migrate();
  const db = getDb();
  const owned = db.prepare("SELECT 1 FROM bills WHERE id = ? AND user_id = ?").get(billId, LOCAL_USER_ID);
  if (!owned) throw new Error("Bill not found.");
  if (paid) {
    db.prepare("INSERT INTO bill_payments (bill_id, month, paid_at) VALUES (?, ?, ?) ON CONFLICT(bill_id, month) DO NOTHING").run(billId, month, nowIso());
  } else {
    db.prepare("DELETE FROM bill_payments WHERE bill_id = ? AND month = ?").run(billId, month);
  }
}

/**
 * Creates a monthly recurring expense from one bank movement (purchase or outgoing transfer).
 * Amount, currency and start date are re-read from the stored movement, never taken from the form.
 * The expense keeps the movement's match key so later movements can be recognised as its payments.
 * Refuses when the movement has no stable key or an active expense already uses that key.
 */
export function createRecurringExpenseFromTransaction(input: { transactionId: number; description: string; categoryId: number; fxRateToBase: number | null }): number {
  migrate();
  const db = getDb();
  const row = db
    .prepare("SELECT kind, description, currency_code, amount_minor, txn_date, counterparty_bank, counterparty_last4, is_bill_payment FROM transactions WHERE id = ? AND user_id = ? AND is_refund = 0")
    .get(input.transactionId, LOCAL_USER_ID) as { kind: TransactionKind; description: string; currency_code: string; amount_minor: number; txn_date: string; counterparty_bank: string | null; counterparty_last4: string | null; is_bill_payment: number } | undefined;
  if (!row) throw new Error("Transaction not found.");
  const matchKey = recurringMatchKey({ kind: row.kind, description: row.description, currencyCode: row.currency_code, amountMinor: row.amount_minor, counterpartyBank: row.counterparty_bank, counterpartyLast4: row.counterparty_last4, isBillPayment: row.is_bill_payment === 1 });
  if (!matchKey) throw new Error("This movement cannot become recurring.");
  if (db.prepare("SELECT 1 FROM recurring_expenses WHERE user_id = ? AND is_active = 1 AND match_key = ?").get(LOCAL_USER_ID, matchKey)) {
    throw new Error("Already recurring.");
  }
  const category = db.prepare("SELECT 1 FROM categories WHERE id = ? AND user_id = ? AND type = 'expense' AND is_active = 1").get(input.categoryId, LOCAL_USER_ID);
  if (!category) throw new Error("Invalid category.");
  const base = getBaseCurrency();
  const fxRateToBase = row.currency_code === base.code ? null : input.fxRateToBase;
  if (row.currency_code !== base.code && !(fxRateToBase && fxRateToBase > 0 && Number.isFinite(fxRateToBase))) throw new Error("FX rate required.");
  const now = nowIso();
  const result = db.prepare(`
    INSERT INTO recurring_expenses (
      user_id, category_id, description, currency_code, amount_minor, fx_rate_to_base, frequency,
      is_optional, start_date, end_date, is_active, created_at, updated_at, match_key
    ) VALUES (?, ?, ?, ?, ?, ?, 'monthly', 0, ?, NULL, 1, ?, ?, ?)
  `).run(LOCAL_USER_ID, input.categoryId, input.description, row.currency_code, row.amount_minor, fxRateToBase, row.txn_date.slice(0, 10), now, now, matchKey);
  return Number(result.lastInsertRowid);
}

/** Active match keys, to show which movements already belong to a recurring expense. */
export function listRecurringMatchKeys(): Set<string> {
  migrate();
  const rows = getDb().prepare("SELECT match_key FROM recurring_expenses WHERE user_id = ? AND is_active = 1 AND match_key IS NOT NULL").all(LOCAL_USER_ID) as Array<{ match_key: string }>;
  return new Set(rows.map((row) => row.match_key));
}

/** Most recent FX rate used by an active expense in that currency, to prefill the form. */
export function latestExpenseFxRate(currencyCode: string): number | null {
  migrate();
  const row = getDb()
    .prepare("SELECT fx_rate_to_base FROM recurring_expenses WHERE user_id = ? AND is_active = 1 AND currency_code = ? AND fx_rate_to_base > 0 ORDER BY updated_at DESC LIMIT 1")
    .get(LOCAL_USER_ID, currencyCode) as { fx_rate_to_base: number } | undefined;
  return row?.fx_rate_to_base ?? null;
}

export type Contact = { id: number; last4: string; name: string; isOwn: boolean; splitwiseCounterpartyId: number | null };

export function listContacts(): Contact[] {
  migrate();
  const rows = getDb().prepare("SELECT id, last4, name, is_own, splitwise_counterparty_id FROM contacts WHERE user_id = ? ORDER BY name").all(LOCAL_USER_ID) as Array<{ id: number; last4: string; name: string; is_own: number; splitwise_counterparty_id: number | null }>;
  return rows.map((row) => ({ id: row.id, last4: row.last4, name: row.name, isOwn: row.is_own === 1, splitwiseCounterpartyId: row.splitwise_counterparty_id ?? null }));
}

/** Names the destination of a stored outgoing transfer. The digits are re-read from the transfer, never from the form. */
export function saveContactForTransaction(transactionId: number, name: string, isOwn: boolean): void {
  migrate();
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const row = db
      .prepare("SELECT counterparty_last4 FROM transactions WHERE id = ? AND user_id = ? AND kind = 'transfer_out'")
      .get(transactionId, LOCAL_USER_ID) as { counterparty_last4: string | null } | undefined;
    if (!row?.counterparty_last4) throw new Error("Transfer without destination.");
    const now = nowIso();
    db.prepare(`
      INSERT INTO contacts (user_id, last4, name, is_own, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, last4) DO UPDATE SET
        name = excluded.name,
        is_own = excluded.is_own,
        splitwise_counterparty_id = CASE WHEN excluded.is_own = 1 THEN NULL ELSE contacts.splitwise_counterparty_id END,
        updated_at = excluded.updated_at
    `).run(LOCAL_USER_ID, row.counterparty_last4, name, isOwn ? 1 : 0, now, now);

    if (isOwn) {
      db.prepare(
        "UPDATE transactions SET category_id = NULL WHERE user_id = ? AND kind = 'transfer_out' AND counterparty_last4 = ?"
      ).run(LOCAL_USER_ID, row.counterparty_last4);
      const key = transferRuleKey(row.counterparty_last4);
      if (key !== null) {
        db.prepare("DELETE FROM import_category_rules WHERE description_key = ?").run(key);
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export function deleteContact(id: number): void {
  migrate();
  getDb().prepare("DELETE FROM contacts WHERE id = ? AND user_id = ?").run(id, LOCAL_USER_ID);
}

/** Records a card statement payment notice (date only). Idempotent per Message-ID. */
export function insertCardPayment(messageId: string, paidAt: string): { inserted: boolean } {
  migrate();
  const result = getDb().prepare("INSERT INTO card_payments (user_id, message_id, paid_at) VALUES (?, ?, ?) ON CONFLICT(user_id, message_id) DO NOTHING").run(LOCAL_USER_ID, messageId, paidAt);
  return { inserted: result.changes === 1 };
}

/** Card statement payments whose timestamp falls in the month (YYYY-MM prefix, UTC as stored). */
export function listCardPayments(month: string): string[] {
  migrate();
  const rows = getDb().prepare("SELECT paid_at FROM card_payments WHERE user_id = ? AND substr(paid_at, 1, 7) = ? ORDER BY paid_at").all(LOCAL_USER_ID, month) as Array<{ paid_at: string }>;
  return rows.map((row) => row.paid_at);
}


export class StatementConflictError extends Error {}

type StoredCardStatement = {
  issuedOn: string;
  dueDate: string;
  totalUyuMinor: number | null;
  totalUsdMinor: number | null;
};

/** Store only summary data, not PDFs or individual card lines. */
export function insertCardStatement(messageId: string, summary: StoredCardStatement): { inserted: boolean } {
  if (!messageId || messageId.length > 998 || /[\r\n]/.test(messageId) || !validStatementSummary(summary)) {
    throw new Error("Invalid statement.");
  }
  migrate();
  const db = getDb();
  const prior = db.prepare(`SELECT issued_on, due_date, total_uyu_minor, total_usd_minor
    FROM card_statements WHERE user_id=? AND message_id=?`).get(LOCAL_USER_ID, messageId) as {
      issued_on: string; due_date: string; total_uyu_minor: number | null; total_usd_minor: number | null;
    } | undefined;
  if (prior) {
    if (prior.issued_on !== summary.issuedOn || prior.due_date !== summary.dueDate ||
        prior.total_uyu_minor !== summary.totalUyuMinor || prior.total_usd_minor !== summary.totalUsdMinor) {
      throw new StatementConflictError("Conflicting statement ID.");
    }
    return { inserted: false };
  }
  const result = db.prepare(`INSERT INTO card_statements
    (user_id, message_id, issued_on, due_date, total_uyu_minor, total_usd_minor) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(LOCAL_USER_ID, messageId, summary.issuedOn, summary.dueDate, summary.totalUyuMinor, summary.totalUsdMinor);
  return { inserted: result.changes === 1 };
}

export function listCardStatements(): StoredCardStatement[] {
  migrate();
  return getDb().prepare(`SELECT DISTINCT issued_on AS issuedOn, due_date AS dueDate,
    total_uyu_minor AS totalUyuMinor, total_usd_minor AS totalUsdMinor
    FROM card_statements WHERE user_id=? ORDER BY issued_on DESC, due_date DESC LIMIT 120`)
    .all(LOCAL_USER_ID) as StoredCardStatement[];
}

export function latestCardStatementRun(): { status: string; error: string | null } | null {
  migrate();
  return (getDb().prepare("SELECT status, error FROM ingest_runs WHERE source='itau_statement' ORDER BY id DESC LIMIT 1")
    .get() as { status: string; error: string | null } | undefined) ?? null;
}

export function latestReceiptIngestRun(): { status: string; error: string | null } | null {
  migrate();
  return (getDb().prepare("SELECT status, error FROM ingest_runs WHERE source='itau_receipt' ORDER BY id DESC LIMIT 1")
    .get() as { status: string; error: string | null } | undefined) ?? null;
}
