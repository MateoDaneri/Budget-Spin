import { sql } from "drizzle-orm";
import { check, foreignKey, index, integer, primaryKey, real, sqliteTable, text, unique, uniqueIndex } from "drizzle-orm/sqlite-core";

// Declarative description of the schema the versioned migrations in
// src/db/migrations/ produce: every table, column, default, foreign key, CHECK,
// unique constraint and index. The runtime does not import this file; the
// migrations are the source of truth and tests/migrations.test.ts compares the
// two in both directions (getTableConfig vs sqlite_master + PRAGMA), so a
// migration without the matching change here (or the reverse) fails CI.
//
// CHECK expressions are written exactly as in the migration SQL: the parity test
// looks for `CHECK (<expression>)` in the stored table definition.

const rule = (name: string, expression: string) => check(name, sql.raw(expression));

export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  email: text("email").notNull().unique(),
  displayName: text("display_name").notNull(),
  username: text("username"),
  passwordHash: text("password_hash"),
  passwordSalt: text("password_salt"),
  createdAt: text("created_at").notNull()
});

export const currencies = sqliteTable(
  "currencies",
  {
    code: text("code").primaryKey(),
    name: text("name").notNull(),
    symbol: text("symbol").notNull(),
    minorUnit: integer("minor_unit").notNull(),
    isBase: integer("is_base", { mode: "boolean" }).notNull().default(false)
  },
  () => [rule("currencies_is_base_check", "is_base IN (0, 1)")]
);

export const categories = sqliteTable(
  "categories",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    type: text("type", { enum: ["income", "expense"] }).notNull(),
    isActive: integer("is_active", { mode: "boolean" }).notNull().default(true),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: text("created_at").notNull()
  },
  () => [rule("categories_type_check", "type IN ('income', 'expense')"), rule("categories_is_active_check", "is_active IN (0, 1)")]
);

export const expenseGroups = sqliteTable(
  "expense_groups",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    isActive: integer("is_active", { mode: "boolean" }).notNull().default(true),
    createdAt: text("created_at").notNull()
  },
  () => [rule("expense_groups_is_active_check", "is_active IN (0, 1)")]
);

const FREQUENCIES = ["weekly", "biweekly", "monthly", "quarterly", "yearly", "custom"] as const;

/** CHECKs shared by income_items and recurring_expenses (same recurrence columns). */
const recurrenceRules = (table: string) => [
  rule(`${table}_amount_minor_check`, "amount_minor >= 0"),
  rule(`${table}_frequency_check`, "frequency IN ('weekly', 'biweekly', 'monthly', 'quarterly', 'yearly', 'custom')"),
  rule(`${table}_custom_interval_check`, "custom_interval IS NULL OR custom_interval > 0"),
  rule(`${table}_custom_unit_check`, "custom_unit IS NULL OR custom_unit IN ('weeks', 'months', 'years')"),
  rule(`${table}_custom_anchor_check`, "custom_anchor IS NULL OR custom_anchor IN ('day_of_month', 'day_of_week')"),
  rule(`${table}_custom_day_of_month_check`, "custom_day_of_month IS NULL OR custom_day_of_month BETWEEN 1 AND 31"),
  rule(`${table}_custom_day_of_week_check`, "custom_day_of_week IS NULL OR custom_day_of_week BETWEEN 0 AND 6"),
  rule(`${table}_is_active_check`, "is_active IN (0, 1)")
];

export const incomeItems = sqliteTable(
  "income_items",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    categoryId: integer("category_id").notNull().references(() => categories.id),
    description: text("description").notNull(),
    currencyCode: text("currency_code").notNull().references(() => currencies.code),
    amountMinor: integer("amount_minor").notNull(),
    fxRateToBase: real("fx_rate_to_base"),
    frequency: text("frequency", { enum: FREQUENCIES }).notNull().default("monthly"),
    customInterval: integer("custom_interval"),
    customUnit: text("custom_unit", { enum: ["weeks", "months", "years"] }),
    customAnchor: text("custom_anchor", { enum: ["day_of_month", "day_of_week"] }),
    customDayOfMonth: integer("custom_day_of_month"),
    customDayOfWeek: integer("custom_day_of_week"),
    startDate: text("start_date").notNull().default("1970-01-01"),
    endDate: text("end_date"),
    isActive: integer("is_active", { mode: "boolean" }).notNull().default(true),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull()
  },
  () => recurrenceRules("income_items")
);

export const recurringExpenses = sqliteTable(
  "recurring_expenses",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    categoryId: integer("category_id").notNull().references(() => categories.id),
    groupId: integer("group_id").references(() => expenseGroups.id),
    description: text("description").notNull(),
    currencyCode: text("currency_code").notNull().references(() => currencies.code),
    amountMinor: integer("amount_minor").notNull(),
    fxRateToBase: real("fx_rate_to_base"),
    frequency: text("frequency", { enum: FREQUENCIES }).notNull(),
    customInterval: integer("custom_interval"),
    customUnit: text("custom_unit", { enum: ["weeks", "months", "years"] }),
    customAnchor: text("custom_anchor", { enum: ["day_of_month", "day_of_week"] }),
    customDayOfMonth: integer("custom_day_of_month"),
    customDayOfWeek: integer("custom_day_of_week"),
    isOptional: integer("is_optional", { mode: "boolean" }).notNull().default(false),
    startDate: text("start_date").notNull(),
    endDate: text("end_date"),
    isActive: integer("is_active", { mode: "boolean" }).notNull().default(true),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    /** Ties the expense to the bank movements that pay it (recurring-match.ts); null when entered by hand. */
    matchKey: text("match_key")
  },
  () => [...recurrenceRules("recurring_expenses"), rule("recurring_expenses_is_optional_check", "is_optional IN (0, 1)")]
);

export const monthlySnapshots = sqliteTable(
  "monthly_snapshots",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    month: text("month").notNull(),
    totalIncomeBaseMinor: integer("total_income_base_minor").notNull(),
    totalExpenseBaseMinor: integer("total_expense_base_minor").notNull(),
    netBaseMinor: integer("net_base_minor").notNull(),
    createdAt: text("created_at").notNull()
  },
  // Inline UNIQUE(user_id, month) in the SQL, not a named index.
  (table) => [unique().on(table.userId, table.month)]
);

export const financialPlans = sqliteTable(
  "financial_plans",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    targetDate: text("target_date").notNull(),
    currencyCode: text("currency_code").notNull().references(() => currencies.code),
    targetAmountMinor: integer("target_amount_minor").notNull(),
    fxRateToBase: real("fx_rate_to_base"),
    notes: text("notes"),
    isActive: integer("is_active", { mode: "boolean" }).notNull().default(true),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull()
  },
  () => [rule("financial_plans_target_amount_minor_check", "target_amount_minor >= 0"), rule("financial_plans_is_active_check", "is_active IN (0, 1)")]
);

export const planItems = sqliteTable(
  "plan_items",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    planId: integer("plan_id").notNull().references(() => financialPlans.id, { onDelete: "cascade" }),
    description: text("description").notNull(),
    currencyCode: text("currency_code").notNull().references(() => currencies.code),
    amountMinor: integer("amount_minor").notNull(),
    fxRateToBase: real("fx_rate_to_base"),
    isDone: integer("is_done", { mode: "boolean" }).notNull().default(false),
    isActive: integer("is_active", { mode: "boolean" }).notNull().default(true),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull()
  },
  () => [
    rule("plan_items_amount_minor_check", "amount_minor >= 0"),
    rule("plan_items_is_done_check", "is_done IN (0, 1)"),
    rule("plan_items_is_active_check", "is_active IN (0, 1)")
  ]
);

export const transactions = sqliteTable(
  "transactions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    txnDate: text("txn_date").notNull(),
    description: text("description").notNull(),
    currencyCode: text("currency_code").notNull().references(() => currencies.code),
    amountMinor: integer("amount_minor").notNull(),
    categoryId: integer("category_id").references(() => categories.id),
    cardNetwork: text("card_network"),
    cardLast4: text("card_last4"),
    source: text("source").notNull().default("itau_email"),
    messageId: text("message_id"),
    rawExcerpt: text("raw_excerpt"),
    status: text("status", { enum: ["confirmed", "pending"] }).notNull().default("confirmed"),
    createdAt: text("created_at").notNull(),
    kind: text("kind", { enum: ["purchase", "transfer_out", "transfer_in"] }).notNull().default("purchase"),
    // MEJ-002 observation mode: NULL for rows imported before the verdict was recorded.
    senderAuth: text("sender_auth", { enum: ["pass", "fail", "none"] }),
    // NULL for transfers and for notices that did not state it (backfilled once by payment_method_backfill).
    paymentMethod: text("payment_method", { enum: ["credit", "debit"] }),
    isBillPayment: integer("is_bill_payment", { mode: "boolean" }).notNull().default(false),
    isRefund: integer("is_refund", { mode: "boolean" }).notNull().default(false),
    counterpartyBank: text("counterparty_bank"),
    counterpartyLast4: text("counterparty_last4")
  },
  (table) => [
    uniqueIndex("transactions_user_message_idx").on(table.userId, table.messageId),
    rule("transactions_amount_minor_check", "amount_minor >= 0"),
    rule("transactions_status_check", "status IN ('confirmed', 'pending')"),
    rule("transactions_kind_check", "kind IN ('purchase', 'transfer_out', 'transfer_in')"),
    rule("transactions_sender_auth_check", "sender_auth IS NULL OR sender_auth IN ('pass', 'fail', 'none')"),
    rule("transactions_payment_method_check", "payment_method IS NULL OR payment_method IN ('credit', 'debit')"),
    rule("transactions_is_bill_payment_check", "is_bill_payment IN (0, 1)"),
    rule("transactions_is_refund_check", "is_refund IN (0, 1)"),
    rule("transactions_counterparty_bank_check", "counterparty_bank IS NULL OR length(counterparty_bank) BETWEEN 1 AND 60"),
    rule(
      "transactions_counterparty_last4_check",
      "counterparty_last4 IS NULL OR (length(counterparty_last4) BETWEEN 3 AND 4 AND counterparty_last4 NOT GLOB '*[^0-9]*')"
    )
  ]
);

export const transactionReviews = sqliteTable(
  "transaction_reviews",
  {
    transactionId: integer("transaction_id").primaryKey().references(() => transactions.id, { onDelete: "cascade" }),
    decision: text("decision", { enum: ["confirmed", "discarded"] }).notNull(),
    reviewedAt: text("reviewed_at").notNull()
  },
  () => [rule("transaction_reviews_decision_check", "decision IN ('confirmed', 'discarded')")]
);

export const ingestCursors = sqliteTable(
  "ingest_cursors",
  {
    mailboxKey: text("mailbox_key").primaryKey(),
    uidValidity: text("uid_validity").notNull(),
    lastUid: integer("last_uid").notNull()
  },
  () => [rule("ingest_cursors_last_uid_check", "last_uid >= 0")]
);

export const ingestRuns = sqliteTable(
  "ingest_runs",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    source: text("source").notNull(),
    startedAt: text("started_at").notNull(),
    finishedAt: text("finished_at"),
    messagesSeen: integer("messages_seen").notNull().default(0),
    inserted: integer("inserted").notNull().default(0),
    skipped: integer("skipped").notNull().default(0),
    status: text("status", { enum: ["ok", "error"] }).notNull(),
    error: text("error")
  },
  () => [rule("ingest_runs_status_check", "status IN ('ok', 'error')")]
);

export const importPairExclusions = sqliteTable(
  "import_pair_exclusions",
  {
    transactionId: integer("transaction_id").notNull().references(() => transactions.id, { onDelete: "cascade" }),
    accountId: integer("account_id").notNull(),
    expenseId: integer("expense_id").notNull()
  },
  (table) => [primaryKey({ columns: [table.transactionId, table.accountId, table.expenseId] })]
);

export const importPairConfirmations = sqliteTable(
  "import_pair_confirmations",
  {
    transactionId: integer("transaction_id").notNull().references(() => transactions.id, { onDelete: "cascade" }),
    accountId: integer("account_id").notNull(),
    expenseId: integer("expense_id").notNull()
  },
  (table) => [
    primaryKey({ columns: [table.transactionId, table.accountId, table.expenseId] }),
    uniqueIndex("import_pair_confirmations_transaction_idx").on(table.transactionId),
    uniqueIndex("import_pair_confirmations_expense_idx").on(table.accountId, table.expenseId)
  ]
);

export const splitwiseSyncAccount = sqliteTable(
  "splitwise_sync_account",
  {
    singleton: integer("singleton").primaryKey(),
    accountId: integer("account_id").notNull(),
    syncedAt: text("synced_at").notNull(),
    updatedWatermark: text("updated_watermark"),
    fullSyncedAt: text("full_synced_at")
  },
  () => [rule("splitwise_sync_account_singleton_check", "singleton = 1")]
);

export const splitwiseImports = sqliteTable(
  "splitwise_imports",
  {
    accountId: integer("account_id").notNull(),
    expenseId: integer("expense_id").notNull(),
    txnDate: text("txn_date").notNull(),
    description: text("description").notNull(),
    currency: text("currency").notNull(),
    total: text("total").notNull(),
    paid: text("paid"),
    owed: text("owed"),
    payment: integer("payment", { mode: "boolean" }).notNull(),
    deleted: integer("deleted", { mode: "boolean" }).notNull(),
    categoryId: integer("category_id").references(() => categories.id),
    counterpartyId: integer("counterparty_id")
  },
  (table) => [
    primaryKey({ columns: [table.accountId, table.expenseId] }),
    rule("splitwise_imports_payment_check", "payment IN (0, 1)"),
    rule("splitwise_imports_deleted_check", "deleted IN (0, 1)"),
    rule("splitwise_imports_counterparty_id_check", "counterparty_id IS NULL OR counterparty_id > 0")
  ]
);

export const splitwiseCounterparties = sqliteTable(
  "splitwise_counterparties",
  {
    accountId: integer("account_id").notNull(),
    counterpartyId: integer("counterparty_id").notNull(),
    displayName: text("display_name").notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull()
  },
  (table) => [
    primaryKey({ columns: [table.accountId, table.counterpartyId] }),
    rule("splitwise_counterparties_counterparty_id_check", "counterparty_id > 0"),
    rule("splitwise_counterparties_display_name_check", "length(display_name) BETWEEN 1 AND 80")
  ]
);

export const splitwiseSettlementLinks = sqliteTable(
  "splitwise_settlement_links",
  {
    transactionId: integer("transaction_id").notNull().references(() => transactions.id, { onDelete: "cascade" }),
    accountId: integer("account_id").notNull(),
    expenseId: integer("expense_id").notNull(),
    linkedAt: text("linked_at").notNull()
  },
  (table) => [
    primaryKey({ columns: [table.transactionId, table.accountId, table.expenseId] }),
    uniqueIndex("splitwise_settlement_links_transaction_idx").on(table.transactionId),
    uniqueIndex("splitwise_settlement_links_expense_idx").on(table.accountId, table.expenseId)
  ]
);

export const splitwiseSettlementExclusions = sqliteTable(
  "splitwise_settlement_exclusions",
  {
    transactionId: integer("transaction_id").notNull().references(() => transactions.id, { onDelete: "cascade" }),
    accountId: integer("account_id").notNull(),
    expenseId: integer("expense_id").notNull()
  },
  (table) => [primaryKey({ columns: [table.transactionId, table.accountId, table.expenseId] })]
);

export const importCategoryRules = sqliteTable("import_category_rules", {
  descriptionKey: text("description_key").primaryKey(),
  categoryId: integer("category_id").notNull().references(() => categories.id)
});

export const splitwiseBalanceObservations = sqliteTable(
  "splitwise_balance_observations",
  {
    accountId: integer("account_id").notNull(),
    observedAt: text("observed_at").notNull(),
    friendId: integer("friend_id").notNull(),
    person: text("person").notNull(),
    currency: text("currency").notNull(),
    amount: text("amount").notNull()
  },
  (table) => [primaryKey({ columns: [table.accountId, table.observedAt, table.friendId, table.currency] })]
);

export const splitwiseActivityEvents = sqliteTable(
  "splitwise_activity_events",
  {
    accountId: integer("account_id").notNull(),
    eventId: integer("event_id").notNull(),
    occurredAt: text("occurred_at").notNull(),
    observedAt: text("observed_at").notNull(),
    eventType: integer("event_type").notNull(),
    expenseId: integer("expense_id").notNull(),
    actorId: integer("actor_id")
  },
  (table) => [primaryKey({ columns: [table.accountId, table.eventId] })]
);

export const splitwiseActivitySync = sqliteTable("splitwise_activity_sync", {
  accountId: integer("account_id").primaryKey(),
  firstObservedAt: text("first_observed_at").notNull(),
  lastObservedAt: text("last_observed_at").notNull()
});

export const openingBalances = sqliteTable(
  "opening_balances",
  {
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    currencyCode: text("currency_code").notNull().references(() => currencies.code),
    amountMinor: integer("amount_minor").notNull(),
    asOfDate: text("as_of_date").notNull(),
    updatedAt: text("updated_at").notNull()
  },
  (table) => [primaryKey({ columns: [table.userId, table.currencyCode] })]
);

export const bills = sqliteTable(
  "bills",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    amountMinor: integer("amount_minor"),
    currencyCode: text("currency_code").references(() => currencies.code),
    dueDay: integer("due_day"),
    isActive: integer("is_active", { mode: "boolean" }).notNull().default(true),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull()
  },
  () => [
    rule("bills_name_check", "length(name) BETWEEN 1 AND 120"),
    rule("bills_amount_minor_check", "amount_minor IS NULL OR amount_minor > 0"),
    rule("bills_due_day_check", "due_day IS NULL OR due_day BETWEEN 1 AND 31"),
    rule("bills_is_active_check", "is_active IN (0, 1)"),
    // Amount and currency come together or not at all.
    rule("bills_amount_currency_check", "(amount_minor IS NULL) = (currency_code IS NULL)")
  ]
);

export const billPayments = sqliteTable(
  "bill_payments",
  {
    billId: integer("bill_id").notNull().references(() => bills.id, { onDelete: "cascade" }),
    month: text("month").notNull(),
    paidAt: text("paid_at").notNull()
  },
  (table) => [primaryKey({ columns: [table.billId, table.month] })]
);

export const contacts = sqliteTable(
  "contacts",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    last4: text("last4").notNull(),
    name: text("name").notNull(),
    isOwn: integer("is_own", { mode: "boolean" }).notNull().default(false),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    splitwiseCounterpartyId: integer("splitwise_counterparty_id")
  },
  (table) => [
    unique().on(table.userId, table.last4),
    rule("contacts_last4_check", "length(last4) BETWEEN 3 AND 4 AND last4 NOT GLOB '*[^0-9]*'"),
    rule("contacts_name_check", "length(name) BETWEEN 1 AND 80"),
    rule("contacts_is_own_check", "is_own IN (0, 1)"),
    rule("contacts_splitwise_counterparty_id_check", "splitwise_counterparty_id IS NULL OR splitwise_counterparty_id > 0")
  ]
);

export const cardStatements = sqliteTable(
  "card_statements",
  {
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    messageId: text("message_id").notNull(),
    issuedOn: text("issued_on").notNull(),
    dueDate: text("due_date").notNull(),
    totalUyuMinor: integer("total_uyu_minor"),
    totalUsdMinor: integer("total_usd_minor")
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.messageId] }),
    rule("card_statements_total_check", "total_uyu_minor IS NOT NULL OR total_usd_minor IS NOT NULL")
  ]
);

export const cardPayments = sqliteTable(
  "card_payments",
  {
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    messageId: text("message_id").notNull(),
    paidAt: text("paid_at").notNull()
  },
  (table) => [primaryKey({ columns: [table.userId, table.messageId] })]
);

export const balanceAdjustments = sqliteTable(
  "balance_adjustments",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    currencyCode: text("currency_code").notNull().references(() => currencies.code),
    amountMinor: integer("amount_minor").notNull(),
    adjustmentDate: text("adjustment_date").notNull(),
    note: text("note").notNull(),
    createdAt: text("created_at").notNull()
  },
  () => [rule("balance_adjustments_amount_minor_check", "amount_minor <> 0")]
);

export const paymentProfiles = sqliteTable(
  "payment_profiles",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    billId: integer("bill_id").notNull().references(() => bills.id),
    name: text("name").notNull(),
    status: text("status", { enum: ["confirmed", "provisional"] }).notNull(),
    rulesJson: text("rules_json").notNull(),
    isActive: integer("is_active", { mode: "boolean" }).notNull().default(true),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull()
  },
  (table) => [
    index("payment_profiles_owner").on(table.userId, table.billId),
    rule("payment_profiles_name_check", "length(name) BETWEEN 1 AND 120"),
    rule("payment_profiles_status_check", "status IN ('confirmed', 'provisional')"),
    rule("payment_profiles_rules_json_check", "json_valid(rules_json)"),
    rule("payment_profiles_is_active_check", "is_active IN (0, 1)")
  ]
);

export const billPaymentLinks = sqliteTable(
  "bill_payment_links",
  {
    billId: integer("bill_id").notNull(),
    month: text("month").notNull(),
    transactionId: integer("transaction_id").notNull().unique().references(() => transactions.id),
    profileId: integer("profile_id").notNull().references(() => paymentProfiles.id),
    linkedAt: text("linked_at").notNull()
  },
  (table) => [
    primaryKey({ columns: [table.billId, table.month] }),
    foreignKey({
      columns: [table.billId, table.month],
      foreignColumns: [billPayments.billId, billPayments.month]
    }).onDelete("cascade")
  ]
);

export const billReceiptLinks = sqliteTable(
  "bill_receipt_links",
  {
    billId: integer("bill_id").notNull(),
    month: text("month").notNull(),
    transactionId: integer("transaction_id").notNull().unique().references(() => transactions.id),
    linkedAt: text("linked_at").notNull()
  },
  (table) => [
    primaryKey({ columns: [table.billId, table.month] }),
    foreignKey({
      columns: [table.billId, table.month],
      foreignColumns: [billPayments.billId, billPayments.month]
    }).onDelete("cascade")
  ]
);

export const commitments = sqliteTable(
  "commitments",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    paymentMode: text("payment_mode", { enum: ["manual", "automatic", "budget_only"] }).notNull(),
    budgetRole: text("budget_role", { enum: ["committed", "optional", "not_budgeted"] }).notNull(),
    categoryId: integer("category_id").notNull().references(() => categories.id),
    groupId: integer("group_id").references(() => expenseGroups.id),
    currencyCode: text("currency_code").references(() => currencies.code),
    amountMinor: integer("amount_minor"),
    fxRateToBase: real("fx_rate_to_base"),
    frequency: text("frequency", { enum: FREQUENCIES }).notNull().default("monthly"),
    customInterval: integer("custom_interval"),
    customUnit: text("custom_unit", { enum: ["weeks", "months", "years"] }),
    customAnchor: text("custom_anchor", { enum: ["day_of_month", "day_of_week"] }),
    customDayOfMonth: integer("custom_day_of_month"),
    customDayOfWeek: integer("custom_day_of_week"),
    dueDay: integer("due_day"),
    startDate: text("start_date").notNull(),
    endDate: text("end_date"),
    isActive: integer("is_active", { mode: "boolean" }).notNull().default(true),
    legacyBillId: integer("legacy_bill_id"),
    legacyExpenseId: integer("legacy_expense_id"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    isCardPayment: integer("is_card_payment", { mode: "boolean" }).notNull().default(false)
  },
  (table) => [
    index("commitments_owner_idx").on(table.userId, table.isActive),
    uniqueIndex("commitments_legacy_bill_idx").on(table.userId, table.legacyBillId),
    uniqueIndex("commitments_legacy_expense_idx").on(table.userId, table.legacyExpenseId),
    rule("commitments_name_check", "length(name) BETWEEN 1 AND 120"),
    rule("commitments_payment_mode_check", "payment_mode IN ('manual', 'automatic', 'budget_only')"),
    rule("commitments_budget_role_check", "budget_role IN ('committed', 'optional', 'not_budgeted')"),
    rule("commitments_amount_minor_check", "amount_minor IS NULL OR amount_minor >= 0"),
    rule("commitments_frequency_check", "frequency IN ('weekly', 'biweekly', 'monthly', 'quarterly', 'yearly', 'custom')"),
    rule("commitments_custom_interval_check", "custom_interval IS NULL OR custom_interval > 0"),
    rule("commitments_custom_unit_check", "custom_unit IS NULL OR custom_unit IN ('weeks', 'months', 'years')"),
    rule("commitments_custom_anchor_check", "custom_anchor IS NULL OR custom_anchor IN ('day_of_month', 'day_of_week')"),
    rule("commitments_custom_day_of_month_check", "custom_day_of_month IS NULL OR custom_day_of_month BETWEEN 1 AND 31"),
    rule("commitments_custom_day_of_week_check", "custom_day_of_week IS NULL OR custom_day_of_week BETWEEN 0 AND 6"),
    rule("commitments_due_day_check", "due_day IS NULL OR due_day BETWEEN 1 AND 31"),
    rule("commitments_is_active_check", "is_active IN (0, 1)"),
    rule("commitments_amount_currency_check", "amount_minor IS NULL OR currency_code IS NOT NULL"),
    rule("commitments_is_card_payment_check", "is_card_payment IN (0, 1)")
  ]
);

export const commitmentRules = sqliteTable(
  "commitment_rules",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    commitmentId: integer("commitment_id").notNull().references(() => commitments.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    status: text("status", { enum: ["confirmed", "provisional"] }).notNull(),
    rulesJson: text("rules_json").notNull(),
    isActive: integer("is_active", { mode: "boolean" }).notNull().default(true),
    legacyProfileId: integer("legacy_profile_id"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull()
  },
  (table) => [
    index("commitment_rules_owner_idx").on(table.userId, table.commitmentId),
    rule("commitment_rules_name_check", "length(name) BETWEEN 1 AND 120"),
    rule("commitment_rules_status_check", "status IN ('confirmed', 'provisional')"),
    rule("commitment_rules_rules_json_check", "json_valid(rules_json)"),
    rule("commitment_rules_is_active_check", "is_active IN (0, 1)")
  ]
);

export const commitmentCycles = sqliteTable(
  "commitment_cycles",
  {
    commitmentId: integer("commitment_id").notNull().references(() => commitments.id, { onDelete: "cascade" }),
    month: text("month").notNull(),
    paidAt: text("paid_at").notNull()
  },
  (table) => [primaryKey({ columns: [table.commitmentId, table.month] })]
);

export const commitmentPaymentLinks = sqliteTable(
  "commitment_payment_links",
  {
    commitmentId: integer("commitment_id").notNull(),
    month: text("month").notNull(),
    transactionId: integer("transaction_id").notNull().unique().references(() => transactions.id),
    linkSource: text("link_source", { enum: ["profile", "receipt"] }).notNull(),
    ruleId: integer("rule_id").references(() => commitmentRules.id),
    linkedAt: text("linked_at").notNull()
  },
  (table) => [
    primaryKey({ columns: [table.commitmentId, table.month] }),
    foreignKey({
      columns: [table.commitmentId, table.month],
      foreignColumns: [commitmentCycles.commitmentId, commitmentCycles.month]
    }).onDelete("cascade"),
    rule("commitment_payment_links_link_source_check", "link_source IN ('profile', 'receipt')"),
    rule(
      "commitment_payment_links_rule_source_check",
      "(link_source = 'profile' AND rule_id IS NOT NULL) OR (link_source = 'receipt' AND rule_id IS NULL)"
    )
  ]
);

/** Daily historical FX quotes (Itaú Uruguay snapshots + Frankfurter backfill). */
export const fxRates = sqliteTable(
  "fx_rates",
  {
    rateDate: text("rate_date").notNull(),
    baseCurrency: text("base_currency").notNull(),
    quoteCurrency: text("quote_currency").notNull(),
    buyRate: real("buy_rate"),
    sellRate: real("sell_rate"),
    rate: real("rate").notNull(),
    source: text("source", { enum: ["itau_link", "itau", "frankfurter"] }).notNull(),
    fetchedAt: text("fetched_at").notNull()
  },
  (table) => [
    primaryKey({ columns: [table.rateDate, table.baseCurrency, table.quoteCurrency, table.source] }),
    index("fx_rates_pair_date_idx").on(table.baseCurrency, table.quoteCurrency, table.rateDate),
    rule("fx_rates_rate_check", "rate > 0"),
    rule("fx_rates_source_check", "source IN ('itau_link', 'itau', 'frankfurter')")
  ]
);

/** Migration ledger, owned by src/db/migrator.ts. `checksum` is NULL for rows written before it existed. */
export const schemaMigrations = sqliteTable("schema_migrations", {
  name: text("name").primaryKey(),
  appliedAt: text("applied_at").notNull(),
  checksum: text("checksum")
});
