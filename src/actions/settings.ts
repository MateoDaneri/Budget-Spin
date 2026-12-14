"use server";

import { revalidatePath } from "next/cache";
import { FormError, formErrorCode, type ActionResult } from "@/src/actions/error-codes";
import { getCurrentSession } from "@/src/auth/session";
import {
  CurrencyPrecisionChangeError,
  DefaultExpenseGroupError,
  UnknownCurrencyError,
  addBalanceAdjustment,
  clearOpeningBalance,
  deactivateCategory,
  deactivateExpenseGroup,
  deleteBalanceAdjustment,
  deleteFinancialPlan,
  deleteIncomeItem,
  deletePlanItem,
  getBaseCurrency,
  listCategories,
  listCurrencies,
  saveCurrency,
  setBaseCurrency,
  setOpeningBalance,
  setPlanItemDone,
  upsertCategory,
  upsertExpenseGroup,
  upsertFinancialPlan,
  upsertIncomeItem,
  upsertPlanItem,
  type CategoryType,
  type Currency,
  type Frequency
} from "@/src/db/repository";
import { dateOnly } from "@/src/finance/dates";
import { parseMoneyToMinor, parseSignedMoneyToMinor } from "@/src/finance/money";

function revalidateWorkspace() {
  revalidatePath("/");
  revalidatePath("/commitments");
  revalidatePath("/transactions");
  revalidatePath("/plans");
  revalidatePath("/settings");
}

function requireCurrency(code: string): Currency {
  const trimmed = code.trim().toUpperCase();
  if (!trimmed) throw new FormError("missing-field", "Currency");
  const currency = listCurrencies().find((c) => c.code === trimmed);
  if (!currency) throw new FormError("unknown-currency");
  return currency;
}

const STANDARD_FREQUENCIES: ReadonlySet<string> = new Set([
  "weekly",
  "biweekly",
  "monthly",
  "quarterly",
  "yearly"
]);

function requireCalendarDate(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new FormError("invalid-date");
  const parsed = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || dateOnly(parsed) !== value) {
    throw new FormError("invalid-date");
  }
  return value;
}

function requirePastDate(value: string): string {
  const valid = requireCalendarDate(value);
  if (valid > dateOnly(new Date())) {
    throw new FormError("invalid-date");
  }
  return valid;
}

function parsePositiveAmount(raw: string, minorUnit: number): number {
  const trimmed = raw.trim();
  if (!trimmed) throw new FormError("missing-field", "Amount");
  try {
    return parseMoneyToMinor(trimmed, minorUnit);
  } catch {
    throw new FormError("invalid-amount");
  }
}

function parseFx(raw: string | null | undefined, currencyCode: string, baseCode: string): number | null {
  if (currencyCode === baseCode) return null;
  const trimmed = (raw ?? "").trim();
  if (!trimmed) throw new FormError("invalid-fx-rate");
  const n = Number(trimmed.replace(",", "."));
  if (!Number.isFinite(n) || n <= 0) throw new FormError("invalid-fx-rate");
  return n;
}

// ---------- Balance ----------

export async function saveOpeningBalanceInlineAction(input: {
  currencyCode: string;
  amountRaw: string;
  asOfDate: string;
}): Promise<ActionResult> {
  if (!(await getCurrentSession())) return { ok: false, errorCode: "unauthorized" };
  try {
    const currency = requireCurrency(input.currencyCode);
    let amountMinor: number;
    try {
      amountMinor = parseSignedMoneyToMinor(input.amountRaw.trim(), currency.minorUnit);
    } catch {
      throw new FormError("invalid-signed-amount");
    }
    setOpeningBalance({
      currencyCode: currency.code,
      amountMinor,
      asOfDate: requirePastDate(input.asOfDate)
    });
    revalidateWorkspace();
    return { ok: true };
  } catch (error) {
    return { ok: false, errorCode: formErrorCode(error) };
  }
}

export async function clearOpeningBalanceInlineAction(currencyCode: string): Promise<ActionResult> {
  if (!(await getCurrentSession())) return { ok: false, errorCode: "unauthorized" };
  try {
    clearOpeningBalance(requireCurrency(currencyCode).code);
    revalidateWorkspace();
    return { ok: true };
  } catch (error) {
    return { ok: false, errorCode: formErrorCode(error) };
  }
}

export async function addBalanceAdjustmentInlineAction(input: {
  currencyCode: string;
  amountRaw: string;
  adjustmentDate: string;
  note: string;
}): Promise<ActionResult> {
  if (!(await getCurrentSession())) return { ok: false, errorCode: "unauthorized" };
  try {
    const currency = requireCurrency(input.currencyCode);
    const note = input.note.trim();
    if (!note) throw new FormError("missing-field", "Note");
    let amountMinor: number;
    try {
      amountMinor = parseSignedMoneyToMinor(input.amountRaw.trim(), currency.minorUnit);
    } catch {
      throw new FormError("invalid-signed-amount");
    }
    if (amountMinor === 0) throw new FormError("invalid-signed-amount");
    addBalanceAdjustment({
      currencyCode: currency.code,
      amountMinor,
      adjustmentDate: requirePastDate(input.adjustmentDate),
      note: note.slice(0, 500)
    });
    revalidateWorkspace();
    return { ok: true };
  } catch (error) {
    return { ok: false, errorCode: formErrorCode(error) };
  }
}

export async function deleteBalanceAdjustmentInlineAction(id: number): Promise<ActionResult> {
  if (!(await getCurrentSession())) return { ok: false, errorCode: "unauthorized" };
  if (!Number.isSafeInteger(id) || id <= 0) return { ok: false, errorCode: "invalid-number" };
  try {
    deleteBalanceAdjustment(id);
    revalidateWorkspace();
    return { ok: true };
  } catch (error) {
    return { ok: false, errorCode: formErrorCode(error) };
  }
}

// ---------- Income ----------

export async function saveIncomeInlineAction(input: {
  id?: number;
  categoryId: number;
  description: string;
  currencyCode: string;
  amountRaw: string;
  fxRateRaw?: string | null;
  frequency: Frequency;
  startDate: string;
  endDate?: string | null;
}): Promise<ActionResult> {
  if (!(await getCurrentSession())) return { ok: false, errorCode: "unauthorized" };
  try {
    const description = input.description.trim();
    if (!description) throw new FormError("missing-field", "Description");
    if (!STANDARD_FREQUENCIES.has(input.frequency)) throw new FormError("invalid-option", "Frequency");
    const validIncomeCat = listCategories("income", true).some((c) => c.id === input.categoryId);
    if (!validIncomeCat) throw new FormError("invalid-category");
    const startDate = input.startDate ? requireCalendarDate(input.startDate) : "1970-01-01";
    const endDate = input.endDate?.trim() ? requireCalendarDate(input.endDate.trim()) : null;
    const currency = requireCurrency(input.currencyCode);
    const base = getBaseCurrency();
    const amountMinor = parsePositiveAmount(input.amountRaw, currency.minorUnit);
    const fxRateToBase = parseFx(input.fxRateRaw, currency.code, base.code);
    upsertIncomeItem({
      id: input.id,
      categoryId: input.categoryId,
      description,
      currencyCode: currency.code,
      amountMinor,
      fxRateToBase,
      frequency: input.frequency,
      startDate,
      endDate
    });
    revalidateWorkspace();
    return { ok: true };
  } catch (error) {
    return { ok: false, errorCode: formErrorCode(error) };
  }
}

export async function deleteIncomeInlineAction(id: number): Promise<ActionResult> {
  if (!(await getCurrentSession())) return { ok: false, errorCode: "unauthorized" };
  if (!Number.isSafeInteger(id) || id <= 0) return { ok: false, errorCode: "invalid-number" };
  try {
    deleteIncomeItem(id);
    revalidateWorkspace();
    return { ok: true };
  } catch (error) {
    return { ok: false, errorCode: formErrorCode(error) };
  }
}

// ---------- Categories & Families ----------

export async function saveCategoryInlineAction(input: {
  id?: number;
  name: string;
  type: CategoryType;
}): Promise<ActionResult> {
  if (!(await getCurrentSession())) return { ok: false, errorCode: "unauthorized" };
  try {
    const name = input.name.trim();
    if (!name) throw new FormError("missing-field", "Category name");
    if (input.type !== "income" && input.type !== "expense") throw new FormError("invalid-option");
    upsertCategory({ id: input.id, name, type: input.type });
    revalidateWorkspace();
    return { ok: true };
  } catch (error) {
    return { ok: false, errorCode: formErrorCode(error) };
  }
}

export async function deactivateCategoryInlineAction(id: number): Promise<ActionResult> {
  if (!(await getCurrentSession())) return { ok: false, errorCode: "unauthorized" };
  if (!Number.isSafeInteger(id) || id <= 0) return { ok: false, errorCode: "invalid-number" };
  try {
    deactivateCategory(id);
    revalidateWorkspace();
    return { ok: true };
  } catch (error) {
    return { ok: false, errorCode: formErrorCode(error) };
  }
}

export async function saveExpenseGroupInlineAction(input: { id?: number; name: string }): Promise<ActionResult> {
  if (!(await getCurrentSession())) return { ok: false, errorCode: "unauthorized" };
  try {
    const name = input.name.trim();
    if (!name) throw new FormError("missing-field", "Family name");
    upsertExpenseGroup({ id: input.id, name });
    revalidateWorkspace();
    return { ok: true };
  } catch (error) {
    return { ok: false, errorCode: formErrorCode(error) };
  }
}

export async function deactivateExpenseGroupInlineAction(id: number): Promise<ActionResult> {
  if (!(await getCurrentSession())) return { ok: false, errorCode: "unauthorized" };
  if (!Number.isSafeInteger(id) || id <= 0) return { ok: false, errorCode: "invalid-number" };
  try {
    deactivateExpenseGroup(id);
    revalidateWorkspace();
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      errorCode: error instanceof DefaultExpenseGroupError ? "general-family-locked" : formErrorCode(error)
    };
  }
}

// ---------- Currencies ----------

export async function saveCurrencySettingsInlineAction(input: {
  baseCurrency: string;
  newCode?: string;
  newName?: string;
  newSymbol?: string;
  newMinorUnit?: string;
}): Promise<ActionResult> {
  if (!(await getCurrentSession())) return { ok: false, errorCode: "unauthorized" };
  try {
    const existing = listCurrencies();
    const baseCode = input.baseCurrency.trim().toUpperCase();
    if (!baseCode) throw new FormError("missing-field", "Base currency");

    const rawCode = (input.newCode ?? "").trim().toUpperCase();
    let pendingCurrency: Currency | null = null;
    if (rawCode) {
      if (!/^[A-Z]{3}$/.test(rawCode)) throw new FormError("invalid-currency-code");
      const newName = (input.newName ?? "").trim();
      const newSymbol = (input.newSymbol ?? "").trim();
      const rawUnit = (input.newMinorUnit ?? "").trim();
      if (!newName || !newSymbol || !rawUnit) throw new FormError("missing-field");
      if (newName.length > 64 || newSymbol.length > 8) throw new FormError("invalid-currency-details");
      if (!/^[0-6]$/.test(rawUnit)) throw new FormError("invalid-minor-unit");
      const minorUnit = Number(rawUnit);
      const found = existing.find((c) => c.code === rawCode);
      if (found) throw new FormError("currency-exists");
      pendingCurrency = { code: rawCode, name: newName, symbol: newSymbol, minorUnit, isBase: false };
    }

    if (!existing.some((c) => c.code === baseCode) && baseCode !== rawCode) {
      throw new FormError("unknown-currency");
    }

    if (pendingCurrency) {
      saveCurrency(pendingCurrency);
    }
    setBaseCurrency(baseCode);
    revalidateWorkspace();
    return { ok: true };
  } catch (error) {
    if (error instanceof CurrencyPrecisionChangeError) return { ok: false, errorCode: "currency-exists" };
    if (error instanceof UnknownCurrencyError) return { ok: false, errorCode: "unknown-currency" };
    return { ok: false, errorCode: formErrorCode(error) };
  }
}

// ---------- Plans ----------

export async function savePlanInlineAction(input: {
  id?: number;
  name: string;
  targetDate: string;
  currencyCode: string;
  targetAmountRaw: string;
  fxRateRaw?: string | null;
  notes?: string | null;
}): Promise<ActionResult> {
  if (!(await getCurrentSession())) return { ok: false, errorCode: "unauthorized" };
  try {
    const name = input.name.trim();
    if (!name) throw new FormError("missing-field", "Plan name");
    const targetDate = requireCalendarDate(input.targetDate);
    const currency = requireCurrency(input.currencyCode);
    const base = getBaseCurrency();
    const targetAmountMinor = parsePositiveAmount(input.targetAmountRaw, currency.minorUnit);
    const fxRateToBase = parseFx(input.fxRateRaw, currency.code, base.code);
    upsertFinancialPlan({
      id: input.id,
      name,
      targetDate,
      currencyCode: currency.code,
      targetAmountMinor,
      fxRateToBase,
      notes: input.notes?.trim() || null
    });
    revalidateWorkspace();
    return { ok: true };
  } catch (error) {
    return { ok: false, errorCode: formErrorCode(error) };
  }
}

export async function deletePlanInlineAction(id: number): Promise<ActionResult> {
  if (!(await getCurrentSession())) return { ok: false, errorCode: "unauthorized" };
  if (!Number.isSafeInteger(id) || id <= 0) return { ok: false, errorCode: "invalid-number" };
  try {
    deleteFinancialPlan(id);
    revalidateWorkspace();
    return { ok: true };
  } catch (error) {
    return { ok: false, errorCode: formErrorCode(error) };
  }
}

export async function savePlanItemInlineAction(input: {
  id?: number;
  planId: number;
  description: string;
  currencyCode: string;
  amountRaw: string;
  fxRateRaw?: string | null;
  isDone?: boolean;
}): Promise<ActionResult> {
  if (!(await getCurrentSession())) return { ok: false, errorCode: "unauthorized" };
  try {
    if (!Number.isSafeInteger(input.planId) || input.planId <= 0) throw new FormError("invalid-number");
    const description = input.description.trim();
    if (!description) throw new FormError("missing-field", "Description");
    const currency = requireCurrency(input.currencyCode);
    const base = getBaseCurrency();
    const amountMinor = parsePositiveAmount(input.amountRaw, currency.minorUnit);
    const fxRateToBase = parseFx(input.fxRateRaw, currency.code, base.code);
    upsertPlanItem({
      id: input.id,
      planId: input.planId,
      description,
      currencyCode: currency.code,
      amountMinor,
      fxRateToBase,
      isDone: Boolean(input.isDone)
    });
    revalidateWorkspace();
    return { ok: true };
  } catch (error) {
    return { ok: false, errorCode: formErrorCode(error) };
  }
}

export async function togglePlanItemInlineAction(input: { id: number; isDone: boolean }): Promise<ActionResult> {
  if (!(await getCurrentSession())) return { ok: false, errorCode: "unauthorized" };
  if (!Number.isSafeInteger(input.id) || input.id <= 0) return { ok: false, errorCode: "invalid-number" };
  try {
    setPlanItemDone(input.id, Boolean(input.isDone));
    revalidateWorkspace();
    return { ok: true };
  } catch (error) {
    return { ok: false, errorCode: formErrorCode(error) };
  }
}

export async function deletePlanItemInlineAction(id: number): Promise<ActionResult> {
  if (!(await getCurrentSession())) return { ok: false, errorCode: "unauthorized" };
  if (!Number.isSafeInteger(id) || id <= 0) return { ok: false, errorCode: "invalid-number" };
  try {
    deletePlanItem(id);
    revalidateWorkspace();
    return { ok: true };
  } catch (error) {
    return { ok: false, errorCode: formErrorCode(error) };
  }
}
