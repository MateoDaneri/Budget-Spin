import { FormError } from "@/src/actions/error-codes";
import {
  isStrictSettlementRuleSet,
  matchesObservationalRule,
  matchesStrictRule,
  validateCommitmentRules,
  type BudgetedCommitment,
  type BudgetRole,
  type Commitment,
  type CommitmentCycle,
  type CommitmentLinkSource,
  type CommitmentPaymentLink,
  type CommitmentRule,
  type CommitmentRuleSet,
  type CommitmentRuleStatus,
  type PaymentMode
} from "@/src/finance/commitments";
import { dateOnly } from "@/src/finance/dates";
import { merchantKey } from "@/src/finance/merchant-key";
import { identityText } from "@/src/finance/payment-profiles";
import { getDb } from "./client";
import {
  LOCAL_USER_ID,
  getBaseCurrency,
  getDefaultExpenseGroupId,
  listContacts,
  listTransactions,
  migrate,
  type CustomRecurrenceAnchor,
  type CustomRecurrenceUnit,
  type Frequency
} from "./repository";

function isRealCalendarDate(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && dateOnly(parsed) === value;
}

const VALID_CUSTOM_UNITS: ReadonlySet<string> = new Set(["weeks", "months", "years"]);
const VALID_CUSTOM_ANCHORS: ReadonlySet<string> = new Set(["day_of_month", "day_of_week"]);

function validateCustomRecurrence(input: SaveCommitmentInput, frequency: Frequency) {
  if (frequency !== "custom") {
    return {
      customInterval: null,
      customUnit: null,
      customAnchor: null,
      customDayOfMonth: null,
      customDayOfWeek: null
    };
  }
  const interval = input.customInterval ?? null;
  const unit = input.customUnit ?? null;
  const anchor = input.customAnchor ?? null;
  if (interval === null || !Number.isInteger(interval) || interval < 1 || interval > 120) {
    throw new FormError("invalid-recurrence", "Custom interval");
  }
  if (!unit || !VALID_CUSTOM_UNITS.has(unit)) {
    throw new FormError("invalid-recurrence", "Custom unit");
  }
  if (!anchor || !VALID_CUSTOM_ANCHORS.has(anchor)) {
    throw new FormError("invalid-recurrence", "Custom anchor");
  }
  if (unit === "weeks" && anchor !== "day_of_week") {
    throw new FormError("invalid-recurrence", "Weekly anchor");
  }
  if (anchor === "day_of_month") {
    const dom = input.customDayOfMonth ?? null;
    if (dom === null || !Number.isInteger(dom) || dom < 1 || dom > 31) {
      throw new FormError("invalid-recurrence", "Day of month");
    }
    return { customInterval: interval, customUnit: unit, customAnchor: anchor, customDayOfMonth: dom, customDayOfWeek: null };
  }
  const dow = input.customDayOfWeek ?? null;
  if (dow === null || !Number.isInteger(dow) || dow < 0 || dow > 6) {
    throw new FormError("invalid-recurrence", "Day of week");
  }
  return { customInterval: interval, customUnit: unit, customAnchor: anchor, customDayOfMonth: null, customDayOfWeek: dow };
}
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const VALID_MODES: ReadonlySet<string> = new Set(["manual", "automatic", "budget_only"]);
const VALID_ROLES: ReadonlySet<string> = new Set(["committed", "optional", "not_budgeted"]);
const VALID_FREQUENCIES: ReadonlySet<string> = new Set([
  "weekly",
  "biweekly",
  "monthly",
  "quarterly",
  "yearly",
  "custom"
]);

type CommitmentRowRecord = {
  id: number;
  user_id: string;
  name: string;
  payment_mode: PaymentMode;
  budget_role: BudgetRole;
  category_id: number;
  category_name: string;
  group_id: number;
  group_name: string;
  currency_code: string | null;
  amount_minor: number | null;
  fx_rate_to_base: number | null;
  frequency: Frequency;
  custom_interval: number | null;
  custom_unit: CustomRecurrenceUnit | null;
  custom_anchor: CustomRecurrenceAnchor | null;
  custom_day_of_month: number | null;
  custom_day_of_week: number | null;
  due_day: number | null;
  start_date: string;
  end_date: string | null;
  is_active: number;
  is_card_payment: number;
  legacy_bill_id: number | null;
  legacy_expense_id: number | null;
  created_at: string;
  updated_at: string;
};

function mapCommitmentRow(row: CommitmentRowRecord): Commitment {
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    paymentMode: row.payment_mode,
    budgetRole: row.budget_role,
    categoryId: row.category_id,
    categoryName: row.category_name,
    groupId: row.group_id,
    groupName: row.group_name,
    currencyCode: row.currency_code,
    amountMinor: row.amount_minor,
    fxRateToBase: row.fx_rate_to_base,
    frequency: row.frequency,
    customInterval: row.custom_interval,
    customUnit: row.custom_unit,
    customAnchor: row.custom_anchor,
    customDayOfMonth: row.custom_day_of_month,
    customDayOfWeek: row.custom_day_of_week,
    dueDay: row.due_day,
    startDate: row.start_date,
    endDate: row.end_date,
    isActive: row.is_active === 1,
    isCardPayment: row.is_card_payment === 1,
    legacyBillId: row.legacy_bill_id,
    legacyExpenseId: row.legacy_expense_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export function listCommitments(includeInactive = true): Commitment[] {
  migrate();
  const defaultGroupId = getDefaultExpenseGroupId();
  const activeClause = includeInactive ? "" : "AND c.is_active = 1";
  const rows = getDb()
    .prepare(`
      SELECT
        c.id, c.user_id, c.name, c.payment_mode, c.budget_role,
        c.category_id, cat.name AS category_name,
        COALESCE(g.id, ?) AS group_id, COALESCE(g.name, 'General') AS group_name,
        c.currency_code, c.amount_minor, c.fx_rate_to_base, c.frequency,
        c.custom_interval, c.custom_unit, c.custom_anchor,
        c.custom_day_of_month, c.custom_day_of_week,
        c.due_day, c.start_date, c.end_date, c.is_active, c.is_card_payment,
        c.legacy_bill_id, c.legacy_expense_id, c.created_at, c.updated_at
      FROM commitments c
      JOIN categories cat ON cat.id = c.category_id
      LEFT JOIN expense_groups g ON g.id = c.group_id
      WHERE c.user_id = ? ${activeClause}
      ORDER BY c.is_active DESC, c.name, c.id
    `)
    .all(defaultGroupId, LOCAL_USER_ID) as CommitmentRowRecord[];

  return rows.map(mapCommitmentRow);
}

export function getCommitment(id: number): Commitment | null {
  migrate();
  const defaultGroupId = getDefaultExpenseGroupId();
  const row = getDb()
    .prepare(`
      SELECT
        c.id, c.user_id, c.name, c.payment_mode, c.budget_role,
        c.category_id, cat.name AS category_name,
        COALESCE(g.id, ?) AS group_id, COALESCE(g.name, 'General') AS group_name,
        c.currency_code, c.amount_minor, c.fx_rate_to_base, c.frequency,
        c.custom_interval, c.custom_unit, c.custom_anchor,
        c.custom_day_of_month, c.custom_day_of_week,
        c.due_day, c.start_date, c.end_date, c.is_active, c.is_card_payment,
        c.legacy_bill_id, c.legacy_expense_id, c.created_at, c.updated_at
      FROM commitments c
      JOIN categories cat ON cat.id = c.category_id
      LEFT JOIN expense_groups g ON g.id = c.group_id
      WHERE c.id = ? AND c.user_id = ?
    `)
    .get(defaultGroupId, id, LOCAL_USER_ID) as CommitmentRowRecord | undefined;

  return row ? mapCommitmentRow(row) : null;
}

/**
 * Projection-ready active commitments formatted as `RecurringExpense[]` so
 * `calculateMonthMetrics`, `plannedExpenseByCurrency`, and `calculatePlanProjection`
 * consume Commitments as the sole runtime source of truth.
 */
export function listBudgetedCommitments(): BudgetedCommitment[] {
  migrate();
  const defaultGroupId = getDefaultExpenseGroupId();
  const rows = getDb()
    .prepare(`
      SELECT
        c.id, c.user_id, c.name, c.budget_role,
        c.category_id, cat.name AS category_name,
        COALESCE(g.id, ?) AS group_id, COALESCE(g.name, 'General') AS group_name,
        c.currency_code, c.amount_minor, c.fx_rate_to_base, c.frequency,
        c.custom_interval, c.custom_unit, c.custom_anchor,
        c.custom_day_of_month, c.custom_day_of_week,
        c.start_date, c.end_date, c.is_active, c.is_card_payment
      FROM commitments c
      JOIN categories cat ON cat.id = c.category_id
      LEFT JOIN expense_groups g ON g.id = c.group_id
      WHERE c.user_id = ?
        AND c.is_active = 1
        AND c.budget_role != 'not_budgeted'
        AND c.amount_minor IS NOT NULL
        AND c.currency_code IS NOT NULL
      ORDER BY c.name, c.id
    `)
    .all(defaultGroupId, LOCAL_USER_ID) as Array<{
    id: number;
    user_id: string;
    name: string;
    budget_role: BudgetRole;
    category_id: number;
    category_name: string;
    group_id: number;
    group_name: string;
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
    is_card_payment: number;
  }>;

  return rows.map((row) => ({
    id: row.id,
    userId: row.user_id,
    categoryId: row.category_id,
    categoryName: row.category_name,
    groupId: row.group_id,
    groupName: row.group_name,
    description: row.name,
    currencyCode: row.currency_code,
    amountMinor: row.amount_minor,
    fxRateToBase: row.fx_rate_to_base,
    frequency: row.frequency,
    customInterval: row.custom_interval,
    customUnit: row.custom_unit,
    customAnchor: row.custom_anchor,
    customDayOfMonth: row.custom_day_of_month,
    customDayOfWeek: row.custom_day_of_week,
    isOptional: row.budget_role === "optional",
    startDate: row.start_date,
    endDate: row.end_date,
    isActive: row.is_active === 1,
    isCardPayment: row.is_card_payment === 1,
    matchKey: null
  }));
}

export type SaveCommitmentInput = {
  id?: number;
  name: string;
  paymentMode: PaymentMode;
  budgetRole: BudgetRole;
  categoryId: number;
  groupId?: number | null;
  currencyCode: string | null;
  amountMinor: number | null;
  fxRateToBase: number | null;
  frequency?: Frequency;
  customInterval?: number | null;
  customUnit?: CustomRecurrenceUnit | null;
  customAnchor?: CustomRecurrenceAnchor | null;
  customDayOfMonth?: number | null;
  customDayOfWeek?: number | null;
  dueDay?: number | null;
  startDate?: string;
  endDate?: string | null;
  isCardPayment?: boolean;
};

export function saveCommitment(input: SaveCommitmentInput): number {
  migrate();
  const db = getDb();
  const name = input.name.trim();
  if (name.length < 1 || name.length > 120) {
    throw new FormError("missing-field", "Commitment name");
  }
  if (!VALID_MODES.has(input.paymentMode)) {
    throw new FormError("invalid-option", "Payment mode");
  }
  if (!VALID_ROLES.has(input.budgetRole)) {
    throw new FormError("invalid-option", "Budget role");
  }
  const frequency: Frequency = input.frequency ?? "monthly";
  if (!VALID_FREQUENCIES.has(frequency)) {
    throw new FormError("invalid-option", "Frequency");
  }

  const category = db
    .prepare("SELECT 1 FROM categories WHERE id = ? AND user_id = ? AND type = 'expense'")
    .get(input.categoryId, LOCAL_USER_ID);
  if (!category) {
    throw new FormError("invalid-option", "Category");
  }

  const groupId = input.groupId ?? getDefaultExpenseGroupId();
  const group = db
    .prepare("SELECT 1 FROM expense_groups WHERE id = ? AND user_id = ?")
    .get(groupId, LOCAL_USER_ID);
  if (!group) {
    throw new FormError("invalid-option", "Expense group");
  }

  const baseCurrency = getBaseCurrency();
  const trimmedCurrency = input.currencyCode ? input.currencyCode.trim().toUpperCase() : "";
  const currencyCode: string | null = trimmedCurrency.length > 0 ? trimmedCurrency : null;
  const amountMinor = input.amountMinor;
  let fxRateToBase = input.fxRateToBase;

  if (currencyCode !== null) {
    const exists = db.prepare("SELECT 1 FROM currencies WHERE code = ?").get(currencyCode);
    if (!exists) {
      throw new FormError("unknown-currency", currencyCode);
    }
  }

  if (input.budgetRole !== "not_budgeted") {
    if (currencyCode === null) {
      throw new FormError("missing-field", "Currency");
    }
    if (amountMinor === null || !Number.isSafeInteger(amountMinor) || amountMinor < 0) {
      throw new FormError("invalid-amount", "Amount");
    }
    if (currencyCode === baseCurrency.code) {
      fxRateToBase = null;
    } else if (fxRateToBase === null || !Number.isFinite(fxRateToBase) || fxRateToBase <= 0) {
      throw new FormError("invalid-fx-rate", currencyCode);
    }
  } else {
    if (amountMinor !== null) {
      if (!Number.isSafeInteger(amountMinor) || amountMinor < 0) {
        throw new FormError("invalid-amount", "Amount");
      }
      if (currencyCode === null) {
        throw new FormError("missing-field", "Currency");
      }
      if (currencyCode === baseCurrency.code) {
        fxRateToBase = null;
      } else if (fxRateToBase !== null && (!Number.isFinite(fxRateToBase) || fxRateToBase <= 0)) {
        throw new FormError("invalid-fx-rate", currencyCode);
      }
    } else {
      fxRateToBase = null;
    }
  }

  const dueDay = input.dueDay ?? null;
  if (dueDay !== null && (!Number.isInteger(dueDay) || dueDay < 1 || dueDay > 31)) {
    throw new FormError("invalid-number", "Due day");
  }

  const startDate = input.startDate ?? new Date().toISOString().slice(0, 10);
  if (!isRealCalendarDate(startDate)) {
    throw new FormError("invalid-date", "Start date");
  }
  const endDate = input.endDate ?? null;
  if (endDate !== null && !isRealCalendarDate(endDate)) {
    throw new FormError("invalid-date", "End date");
  }

  const custom = validateCustomRecurrence(input, frequency);
  const isCardPayment = input.paymentMode === "manual" && Boolean(input.isCardPayment) ? 1 : 0;
  const now = new Date().toISOString();

  db.exec("BEGIN IMMEDIATE");
  try {
    if (input.id !== undefined) {
      const existing = db
        .prepare("SELECT payment_mode FROM commitments WHERE id = ? AND user_id = ?")
        .get(input.id, LOCAL_USER_ID) as { payment_mode: PaymentMode } | undefined;
      if (!existing) {
        throw new FormError("commitment-not-found");
      }

      db.prepare(`
        UPDATE commitments
        SET name = ?, payment_mode = ?, budget_role = ?, category_id = ?, group_id = ?,
          currency_code = ?, amount_minor = ?, fx_rate_to_base = ?, frequency = ?,
          custom_interval = ?, custom_unit = ?, custom_anchor = ?,
          custom_day_of_month = ?, custom_day_of_week = ?,
          due_day = ?, start_date = ?, end_date = ?, is_card_payment = ?, updated_at = ?
        WHERE id = ? AND user_id = ?
      `).run(
        name,
        input.paymentMode,
        input.budgetRole,
        input.categoryId,
        groupId,
        currencyCode,
        amountMinor,
        fxRateToBase,
        frequency,
        custom.customInterval,
        custom.customUnit,
        custom.customAnchor,
        custom.customDayOfMonth,
        custom.customDayOfWeek,
        dueDay,
        startDate,
        endDate,
        isCardPayment,
        now,
        input.id,
        LOCAL_USER_ID
      );

      // Switching automatic/budget_only -> manual downgrades any rule set with non-strict rules to provisional.
      if (existing.payment_mode !== "manual" && input.paymentMode === "manual") {
        const ruleRows = db
          .prepare("SELECT id, status, rules_json FROM commitment_rules WHERE commitment_id = ? AND user_id = ?")
          .all(input.id, LOCAL_USER_ID) as Array<{ id: number; status: CommitmentRuleStatus; rules_json: string }>;
        const downgradeStmt = db.prepare(
          "UPDATE commitment_rules SET status = 'provisional', updated_at = ? WHERE id = ? AND user_id = ?"
        );
        for (const ruleRow of ruleRows) {
          if (ruleRow.status !== "confirmed") continue;
          const parsedRules = validateCommitmentRules(JSON.parse(ruleRow.rules_json));
          if (!isStrictSettlementRuleSet({ rules: parsedRules })) {
            downgradeStmt.run(now, ruleRow.id, LOCAL_USER_ID);
          }
        }
      }

      db.exec("COMMIT");
      return input.id;
    }

    const result = db
      .prepare(`
        INSERT INTO commitments (
          user_id, name, payment_mode, budget_role, category_id, group_id,
          currency_code, amount_minor, fx_rate_to_base, frequency,
          custom_interval, custom_unit, custom_anchor, custom_day_of_month, custom_day_of_week,
          due_day, start_date, end_date, is_active, created_at, updated_at, is_card_payment
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
      `)
      .run(
        LOCAL_USER_ID,
        name,
        input.paymentMode,
        input.budgetRole,
        input.categoryId,
        groupId,
        currencyCode,
        amountMinor,
        fxRateToBase,
        frequency,
        custom.customInterval,
        custom.customUnit,
        custom.customAnchor,
        custom.customDayOfMonth,
        custom.customDayOfWeek,
        dueDay,
        startDate,
        endDate,
        now,
        now,
        isCardPayment
      );

    db.exec("COMMIT");
    return Number(result.lastInsertRowid);
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function archiveCommitment(id: number): void {
  migrate();
  const result = getDb()
    .prepare("UPDATE commitments SET is_active = 0, updated_at = ? WHERE id = ? AND user_id = ?")
    .run(new Date().toISOString(), id, LOCAL_USER_ID);
  if (result.changes !== 1) {
    throw new FormError("commitment-not-found");
  }
}

export function restoreCommitment(id: number): void {
  migrate();
  const result = getDb()
    .prepare("UPDATE commitments SET is_active = 1, updated_at = ? WHERE id = ? AND user_id = ?")
    .run(new Date().toISOString(), id, LOCAL_USER_ID);
  if (result.changes !== 1) {
    throw new FormError("commitment-not-found");
  }
}

export function updateCommitmentExpectedAmount(commitmentId: number, amountMinor: number): void {
  migrate();
  if (!Number.isSafeInteger(amountMinor) || amountMinor < 0) {
    throw new FormError("invalid-amount");
  }
  const db = getDb();
  const existing = db
    .prepare("SELECT currency_code FROM commitments WHERE id = ? AND user_id = ?")
    .get(commitmentId, LOCAL_USER_ID) as { currency_code: string | null } | undefined;
  if (!existing) {
    throw new FormError("commitment-not-found");
  }
  if (!existing.currency_code) {
    throw new FormError("missing-field", "Currency");
  }
  db.prepare("UPDATE commitments SET amount_minor = ?, updated_at = ? WHERE id = ? AND user_id = ?").run(
    amountMinor,
    new Date().toISOString(),
    commitmentId,
    LOCAL_USER_ID
  );
}

export function latestCommitmentFxRate(currencyCode: string): number | null {
  migrate();
  const row = getDb()
    .prepare(
      "SELECT fx_rate_to_base FROM commitments WHERE user_id = ? AND is_active = 1 AND currency_code = ? AND fx_rate_to_base > 0 ORDER BY updated_at DESC LIMIT 1"
    )
    .get(LOCAL_USER_ID, currencyCode) as { fx_rate_to_base: number } | undefined;
  return row?.fx_rate_to_base ?? null;
}

type RuleRecord = {
  id: number;
  commitment_id: number;
  name: string;
  status: CommitmentRuleStatus;
  is_active: number;
  rules_json: string;
  legacy_profile_id: number | null;
};

export function listCommitmentRules(commitmentId?: number): CommitmentRuleSet[] {
  migrate();
  const db = getDb();
  const rows = (
    commitmentId !== undefined
      ? db
          .prepare(
            "SELECT id, commitment_id, name, status, is_active, rules_json, legacy_profile_id FROM commitment_rules WHERE user_id = ? AND commitment_id = ? ORDER BY name, id"
          )
          .all(LOCAL_USER_ID, commitmentId)
      : db
          .prepare(
            "SELECT id, commitment_id, name, status, is_active, rules_json, legacy_profile_id FROM commitment_rules WHERE user_id = ? ORDER BY name, id"
          )
          .all(LOCAL_USER_ID)
  ) as RuleRecord[];

  return rows.map((row) => ({
    id: row.id,
    commitmentId: row.commitment_id,
    name: row.name,
    status: row.status,
    isActive: row.is_active === 1,
    rules: validateCommitmentRules(JSON.parse(row.rules_json)),
    legacyProfileId: row.legacy_profile_id
  }));
}

export function saveCommitmentRuleSet(input: {
  id?: number;
  commitmentId: number;
  name: string;
  status: CommitmentRuleStatus;
  rules: CommitmentRule[];
}): number {
  migrate();
  const db = getDb();
  const commitment = db
    .prepare("SELECT payment_mode FROM commitments WHERE id = ? AND user_id = ?")
    .get(input.commitmentId, LOCAL_USER_ID) as { payment_mode: PaymentMode } | undefined;
  if (!commitment) {
    throw new FormError("commitment-not-found");
  }

  const name = input.name.trim();
  if (name.length < 1 || name.length > 120) {
    throw new FormError("invalid-commitment-rule", "Rule name");
  }
  if (input.status !== "confirmed" && input.status !== "provisional") {
    throw new FormError("invalid-commitment-rule", "Rule status");
  }

  let rules: CommitmentRule[];
  try {
    rules = validateCommitmentRules(input.rules, {
      strictOnly: commitment.payment_mode === "manual" && input.status === "confirmed"
    });
  } catch {
    throw new FormError("invalid-commitment-rule");
  }

  const ownDestinations = new Set(listContacts().filter((c) => c.isOwn).map((c) => c.last4));
  for (const rule of rules) {
    if (!db.prepare("SELECT 1 FROM currencies WHERE code = ?").get(rule.currencyCode)) {
      throw new FormError("unknown-currency", rule.currencyCode);
    }
    if (rule.kind === "transfer" && ownDestinations.has(rule.value)) {
      throw new FormError("invalid-commitment-rule", "Own destination");
    }
  }

  const now = new Date().toISOString();
  if (input.id !== undefined) {
    const previous = db
      .prepare("SELECT commitment_id FROM commitment_rules WHERE id = ? AND user_id = ? AND is_active = 1")
      .get(input.id, LOCAL_USER_ID) as { commitment_id: number } | undefined;
    if (!previous) {
      throw new FormError("invalid-commitment-rule", "Rule not found");
    }
    if (
      previous.commitment_id !== input.commitmentId &&
      db.prepare("SELECT 1 FROM commitment_payment_links WHERE rule_id = ?").get(input.id)
    ) {
      throw new FormError("invalid-commitment-rule", "Unlink payments before changing commitment");
    }

    db.prepare(
      "UPDATE commitment_rules SET commitment_id = ?, name = ?, status = ?, rules_json = ?, updated_at = ? WHERE id = ? AND user_id = ?"
    ).run(input.commitmentId, name, input.status, JSON.stringify(rules), now, input.id, LOCAL_USER_ID);
    return input.id;
  }

  const inserted = db
    .prepare(
      "INSERT INTO commitment_rules (user_id, commitment_id, name, status, rules_json, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)"
    )
    .run(LOCAL_USER_ID, input.commitmentId, name, input.status, JSON.stringify(rules), now, now);
  return Number(inserted.lastInsertRowid);
}

export function archiveCommitmentRuleSet(id: number): void {
  migrate();
  const result = getDb()
    .prepare("UPDATE commitment_rules SET is_active = 0, updated_at = ? WHERE id = ? AND user_id = ?")
    .run(new Date().toISOString(), id, LOCAL_USER_ID);
  if (result.changes !== 1) {
    throw new FormError("invalid-commitment-rule", "Rule not found");
  }
}

export function restoreCommitmentRuleSet(id: number): void {
  migrate();
  const ruleSet = listCommitmentRules().find((r) => r.id === id);
  if (!ruleSet) {
    throw new FormError("invalid-commitment-rule", "Rule not found");
  }
  const ownDestinations = new Set(listContacts().filter((c) => c.isOwn).map((c) => c.last4));
  if (ruleSet.rules.some((r) => r.kind === "transfer" && ownDestinations.has(r.value))) {
    throw new FormError("invalid-commitment-rule", "Own destination");
  }
  getDb()
    .prepare("UPDATE commitment_rules SET is_active = 1, updated_at = ? WHERE id = ? AND user_id = ?")
    .run(new Date().toISOString(), id, LOCAL_USER_ID);
}

export function listCommitmentCycles(month?: string): CommitmentCycle[] {
  migrate();
  const db = getDb();
  const rows = (
    month !== undefined
      ? db
          .prepare(
            "SELECT cc.commitment_id, cc.month, cc.paid_at FROM commitment_cycles cc JOIN commitments c ON c.id = cc.commitment_id WHERE c.user_id = ? AND cc.month = ?"
          )
          .all(LOCAL_USER_ID, month)
      : db
          .prepare(
            "SELECT cc.commitment_id, cc.month, cc.paid_at FROM commitment_cycles cc JOIN commitments c ON c.id = cc.commitment_id WHERE c.user_id = ?"
          )
          .all(LOCAL_USER_ID)
  ) as Array<{ commitment_id: number; month: string; paid_at: string }>;

  return rows.map((row) => ({
    commitmentId: row.commitment_id,
    month: row.month,
    paidAt: row.paid_at
  }));
}

export function setCommitmentPaid(commitmentId: number, month: string, paid: boolean): void {
  migrate();
  if (!MONTH_RE.test(month)) {
    throw new FormError("invalid-date", "Month");
  }
  const db = getDb();
  const owned = db
    .prepare("SELECT 1 FROM commitments WHERE id = ? AND user_id = ?")
    .get(commitmentId, LOCAL_USER_ID);
  if (!owned) {
    throw new FormError("commitment-not-found");
  }

  if (paid) {
    db.prepare(
      "INSERT INTO commitment_cycles (commitment_id, month, paid_at) VALUES (?, ?, ?) ON CONFLICT(commitment_id, month) DO NOTHING"
    ).run(commitmentId, month, new Date().toISOString());
  } else {
    // ON DELETE CASCADE removes any commitment_payment_links row for this (commitment_id, month).
    db.prepare("DELETE FROM commitment_cycles WHERE commitment_id = ? AND month = ?").run(commitmentId, month);
  }
}

export function listCommitmentPaymentLinks(): CommitmentPaymentLink[] {
  migrate();
  const rows = getDb()
    .prepare(`
      SELECT l.commitment_id, l.month, l.transaction_id, l.link_source, l.rule_id, l.linked_at
      FROM commitment_payment_links l
      JOIN commitments c ON c.id = l.commitment_id
      WHERE c.user_id = ?
    `)
    .all(LOCAL_USER_ID) as Array<{
    commitment_id: number;
    month: string;
    transaction_id: number;
    link_source: CommitmentLinkSource;
    rule_id: number | null;
    linked_at: string;
  }>;

  return rows.map((row) => ({
    commitmentId: row.commitment_id,
    month: row.month,
    transactionId: row.transaction_id,
    linkSource: row.link_source,
    ruleId: row.rule_id,
    linkedAt: row.linked_at
  }));
}

export function linkCommitmentPayment(input: {
  commitmentId: number;
  ruleId: number;
  transactionId: number;
  month: string;
}): void {
  migrate();
  if (!MONTH_RE.test(input.month)) {
    throw new FormError("invalid-date", "Month");
  }

  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const commitments = listCommitments(true);
    const commitment = commitments.find(
      (c) => c.id === input.commitmentId && c.isActive && c.paymentMode === "manual"
    );
    if (!commitment) {
      throw new FormError("payment-link-conflict", "Commitment not manual or inactive");
    }

    const allRules = listCommitmentRules();
    const ruleSet = allRules.find(
      (r) =>
        r.id === input.ruleId &&
        r.commitmentId === input.commitmentId &&
        r.isActive &&
        r.status === "confirmed"
    );
    const txn = listTransactions(Number.MAX_SAFE_INTEGER).find((t) => t.id === input.transactionId);
    const ownDestinations = new Set(listContacts().filter((c) => c.isOwn).map((c) => c.last4));

    if (!ruleSet || !txn || !matchesStrictRule(ruleSet, txn, ownDestinations)) {
      throw new FormError("payment-link-conflict", "Payment no longer matches strict rule");
    }

    const activeManualIds = new Set(
      commitments.filter((c) => c.isActive && c.paymentMode === "manual").map((c) => c.id)
    );
    const ambiguous = allRules.some(
      (other) =>
        other.isActive &&
        other.commitmentId !== input.commitmentId &&
        activeManualIds.has(other.commitmentId) &&
        matchesObservationalRule(other, txn, ownDestinations)
    );
    if (ambiguous) {
      throw new FormError("payment-link-conflict", "Ambiguous commitment match");
    }

    const existingForCycle = db
      .prepare("SELECT transaction_id FROM commitment_payment_links WHERE commitment_id = ? AND month = ?")
      .get(input.commitmentId, input.month) as { transaction_id: number } | undefined;
    if (existingForCycle && existingForCycle.transaction_id !== txn.id) {
      throw new FormError("payment-link-conflict", "Cycle already linked");
    }

    const existingForTxn = db
      .prepare("SELECT commitment_id, month FROM commitment_payment_links WHERE transaction_id = ?")
      .get(txn.id) as { commitment_id: number; month: string } | undefined;
    if (
      existingForTxn &&
      (existingForTxn.commitment_id !== input.commitmentId || existingForTxn.month !== input.month)
    ) {
      throw new FormError("payment-link-conflict", "Transaction already linked");
    }

    const now = new Date().toISOString();
    // Preserves earlier paid_at if the cycle was already marked paid manually.
    db.prepare(
      "INSERT INTO commitment_cycles (commitment_id, month, paid_at) VALUES (?, ?, ?) ON CONFLICT(commitment_id, month) DO NOTHING"
    ).run(input.commitmentId, input.month, now);
    db.prepare(
      "INSERT INTO commitment_payment_links (commitment_id, month, transaction_id, link_source, rule_id, linked_at) VALUES (?, ?, ?, 'profile', ?, ?) ON CONFLICT(commitment_id, month) DO NOTHING"
    ).run(input.commitmentId, input.month, txn.id, ruleSet.id, now);

    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function unlinkCommitmentPayment(commitmentId: number, month: string): void {
  migrate();
  const db = getDb();
  if (!db.prepare("SELECT 1 FROM commitments WHERE id = ? AND user_id = ?").get(commitmentId, LOCAL_USER_ID)) {
    throw new FormError("commitment-not-found");
  }
  // Keeps commitment_cycles row so the obligation stays paid until explicitly unchecked.
  db.prepare("DELETE FROM commitment_payment_links WHERE commitment_id = ? AND month = ?").run(commitmentId, month);
}

export type CreateCommitmentFromTransactionInput = {
  transactionId: number;
  name: string;
  paymentMode: PaymentMode;
  budgetRole: BudgetRole;
  categoryId: number;
  groupId?: number | null;
  dueDay?: number | null;
  fxRateToBase?: number | null;
};

export function createCommitmentFromTransaction(input: CreateCommitmentFromTransactionInput): number {
  migrate();
  const db = getDb();

  const name = input.name.trim();
  if (name.length < 1 || name.length > 120) {
    throw new FormError("missing-field", "Commitment name");
  }
  if (!VALID_MODES.has(input.paymentMode)) {
    throw new FormError("invalid-option", "Payment mode");
  }
  if (!VALID_ROLES.has(input.budgetRole)) {
    throw new FormError("invalid-option", "Budget role");
  }

  const txn = listTransactions(Number.MAX_SAFE_INTEGER).find((t) => t.id === input.transactionId);
  if (!txn) {
    throw new FormError("transaction-not-trackable", "Not found");
  }
  if (txn.status === "discarded" || txn.isRefund || txn.kind === "transfer_in" || txn.amountMinor <= 0) {
    throw new FormError("transaction-not-trackable", "Ineligible movement");
  }
  const ownDestinations = new Set(listContacts().filter((c) => c.isOwn).map((c) => c.last4));
  if (txn.kind === "transfer_out" && txn.counterpartyLast4 && ownDestinations.has(txn.counterpartyLast4)) {
    throw new FormError("transaction-not-trackable", "Own account transfer");
  }

  const category = db
    .prepare("SELECT 1 FROM categories WHERE id = ? AND user_id = ? AND type = 'expense' AND is_active = 1")
    .get(input.categoryId, LOCAL_USER_ID);
  if (!category) {
    throw new FormError("invalid-option", "Category");
  }

  const groupId = input.groupId ?? getDefaultExpenseGroupId();
  if (!db.prepare("SELECT 1 FROM expense_groups WHERE id = ? AND user_id = ?").get(groupId, LOCAL_USER_ID)) {
    throw new FormError("invalid-option", "Expense group");
  }

  const dueDay = input.dueDay ?? null;
  if (dueDay !== null && (!Number.isInteger(dueDay) || dueDay < 1 || dueDay > 31)) {
    throw new FormError("invalid-number", "Due day");
  }

  const baseCurrency = getBaseCurrency();
  const fxRateToBase = txn.currencyCode === baseCurrency.code ? null : (input.fxRateToBase ?? null);
  if (input.budgetRole !== "not_budgeted" && txn.currencyCode !== baseCurrency.code) {
    if (fxRateToBase === null || !Number.isFinite(fxRateToBase) || fxRateToBase <= 0) {
      throw new FormError("invalid-fx-rate", txn.currencyCode);
    }
  } else if (fxRateToBase !== null && (!Number.isFinite(fxRateToBase) || fxRateToBase <= 0)) {
    throw new FormError("invalid-fx-rate", txn.currencyCode);
  }

  // Synthesize an identity rule appropriate for the movement and payment mode.
  let synthesizedRule: { status: CommitmentRuleStatus; rules: CommitmentRule[] } | null = null;
  if (input.paymentMode !== "budget_only") {
    if (txn.kind === "purchase" && !txn.isBillPayment) {
      if (input.paymentMode === "manual") {
        const desc = txn.description.trim();
        if (desc.length >= 3 && desc.length <= 120) {
          synthesizedRule = {
            status: "confirmed",
            rules: [{ kind: "merchant", value: desc, bank: "", currencyCode: txn.currencyCode }]
          };
        }
      } else {
        const key = merchantKey(txn.description);
        if (key) {
          synthesizedRule = {
            status: "confirmed",
            rules: [{ kind: "merchant_prefix", value: key, bank: "", currencyCode: txn.currencyCode }]
          };
        } else if (txn.description.trim().length >= 3 && txn.description.trim().length <= 120) {
          synthesizedRule = {
            status: "confirmed",
            rules: [{ kind: "merchant", value: txn.description.trim(), bank: "", currencyCode: txn.currencyCode }]
          };
        }
      }
    } else if (txn.kind === "purchase" && txn.isBillPayment) {
      const network = merchantKey(txn.description) ?? identityText(txn.description);
      if (network.length >= 1 && network.length <= 120) {
        synthesizedRule = {
          status: "provisional",
          rules: [{ kind: "bill_payment", value: network, bank: "", currencyCode: txn.currencyCode, amountMinor: txn.amountMinor }]
        };
      }
    } else if (txn.kind === "transfer_out") {
      if (txn.counterpartyLast4 && /^\d{3,4}$/.test(txn.counterpartyLast4)) {
        const bank = (txn.counterpartyBank ?? "").trim();
        synthesizedRule = {
          status: bank.length > 0 ? "confirmed" : "provisional",
          rules: [{ kind: "transfer", value: txn.counterpartyLast4, bank, currencyCode: txn.currencyCode }]
        };
      } else {
        synthesizedRule = {
          status: "provisional",
          rules: [{ kind: "transfer_amount", value: "", bank: "", currencyCode: txn.currencyCode, amountMinor: txn.amountMinor }]
        };
      }
    }
  }

  const now = new Date().toISOString();
  const startDate = txn.txnDate.slice(0, 10);

  db.exec("BEGIN IMMEDIATE");
  try {
    const inserted = db
      .prepare(`
        INSERT INTO commitments (
          user_id, name, payment_mode, budget_role, category_id, group_id,
          currency_code, amount_minor, fx_rate_to_base, frequency,
          due_day, start_date, end_date, is_active, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'monthly', ?, ?, NULL, 1, ?, ?)
      `)
      .run(
        LOCAL_USER_ID,
        name,
        input.paymentMode,
        input.budgetRole,
        input.categoryId,
        groupId,
        txn.currencyCode,
        txn.amountMinor,
        fxRateToBase,
        dueDay,
        startDate,
        now,
        now
      );
    const commitmentId = Number(inserted.lastInsertRowid);

    if (synthesizedRule) {
      db.prepare(
        "INSERT INTO commitment_rules (user_id, commitment_id, name, status, rules_json, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)"
      ).run(
        LOCAL_USER_ID,
        commitmentId,
        name,
        synthesizedRule.status,
        JSON.stringify(synthesizedRule.rules),
        now,
        now
      );
    }

    db.exec("COMMIT");
    return commitmentId;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
