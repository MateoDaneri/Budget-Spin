"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import {
  CurrencyPrecisionChangeError,
  DefaultExpenseGroupError,
  UnknownCurrencyError,
  deactivateCategory,
  deactivateExpenseGroup,
  deleteFinancialPlan,
  deleteIncomeItem,
  deletePlanItem,
  deleteRecurringExpense,
  getBaseCurrency,
  listCurrencies,
  reorderExpenseCategories,
  saveCurrency,
  setBaseCurrency,
  setPlanItemDone,
  upsertCategory,
  upsertExpenseGroup,
  upsertFinancialPlan,
  upsertIncomeItem,
  upsertPlanItem,
  upsertRecurringExpense,
  type CategoryType,
  type CustomRecurrenceAnchor,
  type CustomRecurrenceUnit,
  type Frequency
} from "@/src/db/repository";
import { parseMoneyToMinor } from "@/src/finance/money";
import { FormError, formErrorCode } from "@/src/actions/error-codes";
import { getCurrentSession } from "@/src/auth/session";

export async function saveCategoryAction(formData: FormData) {
  if (!(await getCurrentSession())) redirect("/login");

  try {
    const id = optionalNumber(formData.get("id"));
    const name = requiredString(formData.get("name"), "Category name");
    const type = requiredEnum<CategoryType>(formData.get("type"), ["income", "expense"], "Category type");

    upsertCategory({ id, name, type });
    revalidatePath("/");
    revalidatePath("/categories");
  } catch (error) {
    redirectWithError("/categories", error);
  }

  redirect("/categories");
}

export async function deactivateCategoryAction(formData: FormData) {
  if (!(await getCurrentSession())) redirect("/login");

  try {
    deactivateCategory(requiredNumber(formData.get("id"), "Category id"));
    revalidatePath("/");
    revalidatePath("/categories");
  } catch (error) {
    redirectWithError("/categories", error);
  }

  redirect("/categories");
}

export async function saveExpenseGroupAction(formData: FormData) {
  if (!(await getCurrentSession())) redirect("/login");

  try {
    upsertExpenseGroup({
      id: optionalNumber(formData.get("id")),
      name: requiredString(formData.get("name"), "Family name")
    });
    revalidatePath("/");
    revalidatePath("/expenses");
  } catch (error) {
    redirectWithError("/expenses", error);
  }

  redirect("/expenses");
}

export async function deactivateExpenseGroupAction(formData: FormData) {
  if (!(await getCurrentSession())) redirect("/login");

  try {
    deactivateExpenseGroup(requiredNumber(formData.get("id"), "Family id"));
    revalidatePath("/");
    revalidatePath("/expenses");
  } catch (error) {
    redirectWithError(
      "/expenses",
      error instanceof DefaultExpenseGroupError ? new FormError("general-family-locked") : error
    );
  }

  redirect("/expenses");
}

export async function saveIncomeAction(formData: FormData) {
  if (!(await getCurrentSession())) redirect("/login");

  try {
    const currencies = listCurrencies();
    const baseCurrency = getBaseCurrency();
    const currencyCode = requiredString(formData.get("currencyCode"), "Currency");
    const currency = requireCurrency(currencies, currencyCode);

    const fxRateToBase = parseFxRate(formData.get("fxRateToBase"), currencyCode, baseCurrency.code);
    const endDate = optionalString(formData.get("endDate"));
    const frequency = requiredEnum<Frequency>(
      formData.get("frequency"),
      ["weekly", "biweekly", "monthly", "quarterly", "yearly", "custom"],
      "Frequency"
    );
    const customRecurrence = parseCustomRecurrence(formData, frequency);

    upsertIncomeItem({
      id: optionalNumber(formData.get("id")),
      categoryId: requiredNumber(formData.get("categoryId"), "Category"),
      description: requiredString(formData.get("description"), "Description"),
      currencyCode,
      amountMinor: parseAmount(formData.get("amount"), "Amount", currency.minorUnit),
      fxRateToBase,
      frequency,
      ...customRecurrence,
      startDate: requiredString(formData.get("startDate"), "Start date"),
      endDate
    });

    revalidatePath("/");
    revalidatePath("/income");
  } catch (error) {
    redirectWithError("/income", error);
  }

  redirect("/income");
}

export async function deleteIncomeAction(formData: FormData) {
  if (!(await getCurrentSession())) redirect("/login");

  try {
    deleteIncomeItem(requiredNumber(formData.get("id"), "Income id"));
    revalidatePath("/");
    revalidatePath("/income");
  } catch (error) {
    redirectWithError("/income", error);
  }

  redirect("/income");
}

export async function saveExpenseAction(formData: FormData) {
  if (!(await getCurrentSession())) redirect("/login");

  try {
    const currencies = listCurrencies();
    const baseCurrency = getBaseCurrency();
    const currencyCode = requiredString(formData.get("currencyCode"), "Currency");
    const currency = requireCurrency(currencies, currencyCode);

    const fxRateToBase = parseFxRate(formData.get("fxRateToBase"), currencyCode, baseCurrency.code);
    const endDate = optionalString(formData.get("endDate"));
    const frequency = requiredEnum<Frequency>(
      formData.get("frequency"),
      ["weekly", "biweekly", "monthly", "quarterly", "yearly", "custom"],
      "Frequency"
    );
    const customRecurrence = parseCustomRecurrence(formData, frequency);

    upsertRecurringExpense({
      id: optionalNumber(formData.get("id")),
      categoryId: requiredNumber(formData.get("categoryId"), "Category"),
      groupId: requiredNumber(formData.get("groupId"), "Family"),
      description: requiredString(formData.get("description"), "Description"),
      currencyCode,
      amountMinor: parseAmount(formData.get("amount"), "Amount", currency.minorUnit),
      fxRateToBase,
      frequency,
      ...customRecurrence,
      isOptional: optionalString(formData.get("isOptional")) === "true",
      startDate: requiredString(formData.get("startDate"), "Start date"),
      endDate
    });

    revalidatePath("/");
    revalidatePath("/expenses");
  } catch (error) {
    redirectWithError("/expenses", error);
  }

  redirect("/expenses");
}

export async function deleteExpenseAction(formData: FormData) {
  if (!(await getCurrentSession())) redirect("/login");

  try {
    deleteRecurringExpense(requiredNumber(formData.get("id"), "Expense id"));
    revalidatePath("/");
    revalidatePath("/expenses");
  } catch (error) {
    redirectWithError("/expenses", error);
  }

  redirect("/expenses");
}

export async function reorderExpenseCategoriesAction(categoryIds: number[]) {
  if (!(await getCurrentSession())) redirect("/login");

  reorderExpenseCategories(categoryIds);
  revalidatePath("/");
  revalidatePath("/expenses");
}

export async function saveCurrencySettingsAction(formData: FormData) {
  if (!(await getCurrentSession())) redirect("/login");

  try {
    // Validate everything before writing, so a rejected request changes nothing.
    const existingCodes = new Set(listCurrencies().map((currency) => currency.code));
    const rawNewCode = optionalString(formData.get("newCode"));
    const newCurrency = rawNewCode
      ? {
          code: parseCurrencyCode(rawNewCode),
          name: boundedString(formData.get("newName"), "Currency name", MAX_CURRENCY_NAME_LENGTH),
          symbol: boundedString(formData.get("newSymbol"), "Currency symbol", MAX_CURRENCY_SYMBOL_LENGTH),
          minorUnit: parseMinorUnit(formData.get("newMinorUnit")),
          isBase: false
        }
      : null;
    // Adding only: an existing currency is never redefined here (its minor unit
    // gives meaning to every stored amount in that currency).
    if (newCurrency && existingCodes.has(newCurrency.code)) {
      throw new FormError("currency-exists", newCurrency.code);
    }

    const baseCurrency = requiredString(formData.get("baseCurrency"), "Base currency");
    if (!existingCodes.has(baseCurrency) && baseCurrency !== newCurrency?.code) {
      throw new FormError("unknown-currency", baseCurrency);
    }

    if (newCurrency) {
      saveCurrency(newCurrency);
    }

    setBaseCurrency(baseCurrency);
    revalidatePath("/");
    revalidatePath("/setup");
  } catch (error) {
    redirectWithError("/setup", currencySettingsError(error));
  }

  redirect("/setup");
}

export async function savePlanAction(formData: FormData) {
  if (!(await getCurrentSession())) redirect("/login");

  try {
    const currencies = listCurrencies();
    const baseCurrency = getBaseCurrency();
    const currencyCode = requiredString(formData.get("currencyCode"), "Currency");
    const currency = requireCurrency(currencies, currencyCode);

    upsertFinancialPlan({
      id: optionalNumber(formData.get("id")),
      name: requiredString(formData.get("name"), "Plan name"),
      targetDate: requiredString(formData.get("targetDate"), "Target date"),
      currencyCode,
      targetAmountMinor: parseAmount(formData.get("targetAmount"), "Target amount", currency.minorUnit),
      fxRateToBase: parseFxRate(formData.get("fxRateToBase"), currencyCode, baseCurrency.code),
      notes: optionalString(formData.get("notes"))
    });

    revalidatePath("/plans");
  } catch (error) {
    redirectWithError("/plans", error);
  }

  redirect("/plans");
}

export async function deletePlanAction(formData: FormData) {
  if (!(await getCurrentSession())) redirect("/login");

  try {
    deleteFinancialPlan(requiredNumber(formData.get("id"), "Plan id"));
    revalidatePath("/plans");
  } catch (error) {
    redirectWithError("/plans", error);
  }

  redirect("/plans");
}

export async function savePlanItemAction(formData: FormData) {
  if (!(await getCurrentSession())) redirect("/login");

  let planId: number;
  try {
    planId = requiredNumber(formData.get("planId"), "Plan id");
    const currencies = listCurrencies();
    const baseCurrency = getBaseCurrency();
    const currencyCode = requiredString(formData.get("currencyCode"), "Currency");
    const currency = requireCurrency(currencies, currencyCode);

    upsertPlanItem({
      id: optionalNumber(formData.get("id")),
      planId,
      description: requiredString(formData.get("description"), "Description"),
      currencyCode,
      amountMinor: parseAmount(formData.get("amount"), "Amount", currency.minorUnit),
      fxRateToBase: parseFxRate(formData.get("fxRateToBase"), currencyCode, baseCurrency.code),
      isDone: optionalString(formData.get("isDone")) === "true"
    });

    revalidatePath("/plans");
  } catch (error) {
    redirectWithError("/plans", error);
  }

  redirect(`/plans#plan-${planId}`);
}

export async function togglePlanItemAction(formData: FormData) {
  if (!(await getCurrentSession())) redirect("/login");

  let planId: number;
  try {
    planId = requiredNumber(formData.get("planId"), "Plan id");
    setPlanItemDone(
      requiredNumber(formData.get("id"), "Plan item id"),
      optionalString(formData.get("isDone")) === "true"
    );
    revalidatePath("/plans");
  } catch (error) {
    redirectWithError("/plans", error);
  }

  redirect(`/plans#plan-${planId}`);
}

export async function deletePlanItemAction(formData: FormData) {
  if (!(await getCurrentSession())) redirect("/login");

  let planId: number;
  try {
    planId = requiredNumber(formData.get("planId"), "Plan id");
    deletePlanItem(requiredNumber(formData.get("id"), "Plan item id"));
    revalidatePath("/plans");
  } catch (error) {
    redirectWithError("/plans", error);
  }

  redirect(`/plans#plan-${planId}`);
}

function parseFxRate(value: FormDataEntryValue | null, currencyCode: string, baseCurrencyCode: string) {
  if (currencyCode === baseCurrencyCode) {
    return null;
  }

  const label = `FX rate from ${currencyCode} to ${baseCurrencyCode}`;
  const raw = optionalString(value);
  if (!raw) {
    throw new FormError("invalid-fx-rate", label);
  }

  const parsed = Number(raw.replace(",", "."));
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new FormError("invalid-fx-rate", label);
  }

  return parsed;
}

function parseCustomRecurrence(formData: FormData, frequency: Frequency) {
  if (frequency !== "custom") {
    return {
      customInterval: null,
      customUnit: null,
      customAnchor: null,
      customDayOfMonth: null,
      customDayOfWeek: null
    };
  }

  const customInterval = requiredNumber(formData.get("customInterval"), "Custom interval");
  if (customInterval < 1 || customInterval > 120) {
    throw new FormError("invalid-recurrence", "Custom interval must be between 1 and 120.");
  }

  const customUnit = requiredEnum<CustomRecurrenceUnit>(formData.get("customUnit"), ["weeks", "months", "years"], "Custom unit");
  const customAnchor = requiredEnum<CustomRecurrenceAnchor>(
    formData.get("customAnchor"),
    ["day_of_month", "day_of_week"],
    "Custom anchor"
  );

  if (customUnit === "weeks" && customAnchor !== "day_of_week") {
    throw new FormError("invalid-recurrence", "Custom weekly recurrence must use a day of week.");
  }

  const customDayOfMonth =
    customAnchor === "day_of_month" ? boundedNumber(formData.get("customDayOfMonth"), "Custom day of month", 1, 31) : null;
  const customDayOfWeek =
    customAnchor === "day_of_week" ? boundedNumber(formData.get("customDayOfWeek"), "Custom day of week", 0, 6) : null;

  return {
    customInterval,
    customUnit,
    customAnchor,
    customDayOfMonth,
    customDayOfWeek
  };
}

// Currency fields from /setup (MEJ-007): fixed codes, never the submitted text.
const CURRENCY_CODE = /^[A-Z]{3}$/;
const MINOR_UNIT = /^[0-6]$/;
const MAX_CURRENCY_NAME_LENGTH = 64;
const MAX_CURRENCY_SYMBOL_LENGTH = 8;

// Repository guards (a concurrent change between validation and write) map to the same fixed codes.
function currencySettingsError(error: unknown): unknown {
  if (error instanceof CurrencyPrecisionChangeError) return new FormError("currency-exists");
  if (error instanceof UnknownCurrencyError) return new FormError("unknown-currency");
  return error;
}

function parseCurrencyCode(value: string) {
  const code = value.toUpperCase();
  if (!CURRENCY_CODE.test(code)) {
    throw new FormError("invalid-currency-code", "Currency code");
  }

  return code;
}

function parseMinorUnit(value: FormDataEntryValue | null) {
  const raw = requiredString(value, "Minor unit");
  if (!MINOR_UNIT.test(raw)) {
    throw new FormError("invalid-minor-unit", "Minor unit");
  }

  return Number(raw);
}

function boundedString(value: FormDataEntryValue | null, label: string, maxLength: number) {
  const parsed = requiredString(value, label);
  if (parsed.length > maxLength) {
    throw new FormError("invalid-currency-details", label);
  }

  return parsed;
}

function requiredString(value: FormDataEntryValue | null, label: string) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new FormError("missing-field", label);
  }

  return value.trim();
}

function optionalString(value: FormDataEntryValue | null) {
  if (typeof value !== "string" || value.trim() === "") {
    return null;
  }

  return value.trim();
}

function requiredNumber(value: FormDataEntryValue | null, label: string) {
  const raw = requiredString(value, label);
  const parsed = Number(raw);
  if (!Number.isInteger(parsed)) {
    throw new FormError("invalid-number", label);
  }

  return parsed;
}

function boundedNumber(value: FormDataEntryValue | null, label: string, min: number, max: number) {
  const parsed = requiredNumber(value, label);
  if (parsed < min || parsed > max) {
    // Only used for the custom recurrence day fields.
    throw new FormError("invalid-recurrence", `${label} must be between ${min} and ${max}.`);
  }

  return parsed;
}

function optionalNumber(value: FormDataEntryValue | null) {
  if (typeof value !== "string" || value.trim() === "") {
    return undefined;
  }

  const parsed = Number(value);
  if (!Number.isInteger(parsed)) {
    throw new FormError("invalid-number", "id");
  }

  return parsed;
}

function requiredEnum<T extends string>(value: FormDataEntryValue | null, allowed: readonly T[], label: string): T {
  const raw = requiredString(value, label);
  if (!allowed.includes(raw as T)) {
    throw new FormError("invalid-option", label);
  }

  return raw as T;
}

function parseAmount(value: FormDataEntryValue | null, label: string, minorUnit: number) {
  const raw = requiredString(value, label);
  try {
    return parseMoneyToMinor(raw, minorUnit);
  } catch {
    throw new FormError("invalid-amount", label);
  }
}

function requireCurrency<T extends { code: string }>(currencies: readonly T[], currencyCode: string): T {
  const currency = currencies.find((item) => item.code === currencyCode);
  if (!currency) {
    throw new FormError("unknown-currency", currencyCode);
  }

  return currency;
}

// Redirects with a fixed code only (MEJ-007). Anything that is not a FormError
// (database errors, bugs) becomes "unexpected"; its text never leaves the server.
function redirectWithError(pathname: string, error: unknown): never {
  redirect(`${pathname}?error=${formErrorCode(error)}`);
}
