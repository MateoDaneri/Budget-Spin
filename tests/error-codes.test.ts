import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// redirect() throws in Next.js; the mock throws this so the action stops there.
const { RedirectSignal } = vi.hoisted(() => {
  class RedirectSignal extends Error {
    readonly url: string;

    constructor(url: string) {
      super("redirect");
      this.url = url;
    }
  }
  return { RedirectSignal };
});

vi.mock("next/navigation", () => ({
  redirect: vi.fn((url: string) => {
    throw new RedirectSignal(url);
  })
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/src/db/repository", () => ({
  CurrencyPrecisionChangeError: class CurrencyPrecisionChangeError extends Error {},
  DefaultExpenseGroupError: class DefaultExpenseGroupError extends Error {},
  UnknownCurrencyError: class UnknownCurrencyError extends Error {},
  deactivateCategory: vi.fn(),
  deactivateExpenseGroup: vi.fn(),
  deleteFinancialPlan: vi.fn(),
  deleteIncomeItem: vi.fn(),
  deletePlanItem: vi.fn(),
  deleteRecurringExpense: vi.fn(),
  listCurrencies: vi.fn(),
  getBaseCurrency: vi.fn(),
  reorderExpenseCategories: vi.fn(),
  saveCurrency: vi.fn(),
  setBaseCurrency: vi.fn(),
  setPlanItemDone: vi.fn(),
  upsertCategory: vi.fn(),
  upsertExpenseGroup: vi.fn(),
  upsertFinancialPlan: vi.fn(),
  upsertIncomeItem: vi.fn(),
  upsertPlanItem: vi.fn(),
  upsertRecurringExpense: vi.fn()
}));
vi.mock("@/src/auth/session", () => ({
  getCurrentSession: vi.fn(),
  isPasswordConfigured: vi.fn(),
  setUserPassword: vi.fn(),
  signIn: vi.fn(),
  signOut: vi.fn(),
  verifyCredentials: vi.fn()
}));

import * as repository from "@/src/db/repository";
import {
  CurrencyPrecisionChangeError,
  UnknownCurrencyError,
  getBaseCurrency,
  listCurrencies,
  saveCurrency,
  setBaseCurrency,
  upsertCategory,
  upsertPlanItem,
  upsertRecurringExpense
} from "@/src/db/repository";
import { getCurrentSession, setUserPassword, isPasswordConfigured, verifyCredentials } from "@/src/auth/session";
import {
  FORM_ERROR_MESSAGES,
  FormError,
  GENERIC_FORM_ERROR,
  GENERIC_LOGIN_ERROR,
  LOGIN_ERROR_MESSAGES,
  formErrorCode,
  formErrorMessage,
  loginErrorMessage
} from "@/src/actions/error-codes";
import * as forms from "@/src/actions/forms";
import {
  deletePlanItemAction,
  reorderExpenseCategoriesAction,
  saveCategoryAction,
  saveCurrencySettingsAction,
  saveExpenseAction,
  savePlanItemAction,
  togglePlanItemAction
} from "@/src/actions/forms";
import { initializePasswordAction, loginAction } from "@/src/actions/auth";

const CRAFTED = "Your session expired. Call +00 000 000 to verify your account.";
const CODE = /^[a-z-]{1,40}$/;

const USD = { code: "USD", name: "Dollar", symbol: "$", minorUnit: 2, isBase: true };

async function redirectedTo(action: Promise<unknown>): Promise<string> {
  const error = await action.then(
    () => {
      throw new Error("expected a redirect");
    },
    (reason: unknown) => reason
  );
  if (!(error instanceof RedirectSignal)) throw error;
  return error.url;
}

function form(fields: Record<string, string>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
}

function expenseForm(overrides: Record<string, string> = {}) {
  return form({
    currencyCode: "USD",
    frequency: "monthly",
    categoryId: "1",
    groupId: "1",
    description: "Rent",
    amount: "100",
    startDate: "2026-01-01",
    ...overrides
  });
}

beforeEach(() => {
  vi.mocked(getCurrentSession).mockResolvedValue({ userId: "test-user", username: "tester" });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("error code mapping", () => {
  it("returns nothing when there is no error", () => {
    expect(formErrorMessage(undefined)).toBeNull();
    expect(formErrorMessage("")).toBeNull();
    expect(loginErrorMessage(undefined)).toBeNull();
  });

  it("maps known codes to their fixed messages", () => {
    expect(formErrorMessage("invalid-amount")).toBe(FORM_ERROR_MESSAGES["invalid-amount"]);
    expect(loginErrorMessage("invalid-credentials")).toBe(LOGIN_ERROR_MESSAGES["invalid-credentials"]);
  });

  it("never echoes crafted or unknown values", () => {
    for (const value of [CRAFTED, "unexpected", "__proto__", "toString", "constructor", ["invalid-amount", "x"], 42]) {
      expect(formErrorMessage(value)).toBe(GENERIC_FORM_ERROR);
      expect(loginErrorMessage(value)).toBe(GENERIC_LOGIN_ERROR);
    }
  });

  it("only produces short slug codes", () => {
    for (const code of [...Object.keys(FORM_ERROR_MESSAGES), ...Object.keys(LOGIN_ERROR_MESSAGES)]) {
      expect(code).toMatch(CODE);
    }
    expect(formErrorCode(new FormError("missing-field", "Amount"))).toBe("missing-field");
    expect(formErrorCode(new Error("SQLITE_CONSTRAINT: internal detail"))).toBe("unexpected");
    expect(formErrorCode("not an error")).toBe("unexpected");
  });
});

describe("form actions redirect with codes", () => {
  it("uses invalid-amount for a malformed amount", async () => {
    vi.mocked(listCurrencies).mockReturnValue([USD]);
    vi.mocked(getBaseCurrency).mockReturnValue(USD);
    const url = await redirectedTo(saveExpenseAction(expenseForm({ amount: CRAFTED })));
    expect(url).toBe("/expenses?error=invalid-amount");
    expect(upsertRecurringExpense).not.toHaveBeenCalled();
  });

  it("uses missing-field and unknown-currency for validation failures", async () => {
    vi.mocked(listCurrencies).mockReturnValue([USD]);
    vi.mocked(getBaseCurrency).mockReturnValue(USD);
    expect(await redirectedTo(saveExpenseAction(expenseForm({ description: " " })))).toBe("/expenses?error=missing-field");
    expect(await redirectedTo(saveExpenseAction(expenseForm({ currencyCode: "XXX" })))).toBe(
      "/expenses?error=unknown-currency"
    );
  });

  it("does not leak internal exception text", async () => {
    vi.mocked(upsertCategory).mockImplementationOnce(() => {
      throw new Error("SQLITE_CONSTRAINT: UNIQUE constraint failed: categories.name");
    });
    const url = await redirectedTo(saveCategoryAction(form({ name: "Food", type: "expense" })));
    expect(url).toBe("/categories?error=unexpected");
  });
});

describe("login actions redirect with codes", () => {
  it("uses one code for any failed login", async () => {
    vi.mocked(verifyCredentials).mockReturnValue(false);
    const url = await redirectedTo(loginAction(form({ username: "nobody", password: "wrong-password" })));
    expect(url).toBe("/login?error=invalid-credentials");
    expect(await redirectedTo(loginAction(form({ username: "", password: "x" })))).toBe("/login?error=missing-field");
  });

  it("uses fixed codes when setting the first password", async () => {
    vi.mocked(isPasswordConfigured).mockReturnValue(false);
    expect(await redirectedTo(initializePasswordAction(form({ password: "abcdefgh", confirmPassword: "abcdefgX" })))).toBe(
      "/login?error=password-mismatch"
    );
    expect(await redirectedTo(initializePasswordAction(form({ password: "short", confirmPassword: "short" })))).toBe(
      "/login?error=weak-password"
    );
    vi.mocked(setUserPassword).mockImplementationOnce(() => {
      throw new Error("database is locked");
    });
    expect(await redirectedTo(initializePasswordAction(form({ password: "abcdefgh", confirmPassword: "abcdefgh" })))).toBe(
      "/login?error=setup-failed"
    );
  });
});

describe("form actions require a session (defense in depth behind the proxy)", () => {
  it("covers every exported action in src/actions/forms.ts", () => {
    expect(Object.keys(forms).sort()).toEqual([
      "deactivateCategoryAction", "deactivateExpenseGroupAction", "deleteExpenseAction", "deleteIncomeAction",
      "deletePlanAction", "deletePlanItemAction", "reorderExpenseCategoriesAction", "saveCategoryAction",
      "saveCurrencySettingsAction", "saveExpenseAction", "saveExpenseGroupAction", "saveIncomeAction",
      "savePlanAction", "savePlanItemAction", "togglePlanItemAction"
    ]);
  });

  it("redirects every action to /login and writes nothing without a session", async () => {
    vi.mocked(getCurrentSession).mockResolvedValue(null);
    vi.mocked(listCurrencies).mockReturnValue([USD]);
    vi.mocked(getBaseCurrency).mockReturnValue(USD);
    const valid = form({
      id: "1", planId: "1", name: "Food", type: "expense", currencyCode: "USD", frequency: "monthly", categoryId: "1",
      groupId: "1", description: "Rent", amount: "100", startDate: "2026-01-01", targetDate: "2026-12-31",
      targetAmount: "100", newCode: "GBP", newName: "Pound", newSymbol: "£", newMinorUnit: "2", baseCurrency: "USD"
    });
    for (const [name, action] of Object.entries(forms)) {
      const call = name === "reorderExpenseCategoriesAction"
        ? reorderExpenseCategoriesAction([1, 2])
        : (action as (data: FormData) => Promise<unknown>)(valid);
      expect(await redirectedTo(call), name).toBe("/login");
    }
    expect(getCurrentSession).toHaveBeenCalledTimes(Object.keys(forms).length);
    for (const [name, fn] of Object.entries(repository)) {
      if (typeof fn === "function" && vi.isMockFunction(fn)) expect(fn, name).not.toHaveBeenCalled();
    }
  });
});

describe("currency settings redirect with codes", () => {
  const currencyForm = (overrides: Record<string, string> = {}) =>
    form({ baseCurrency: "USD", newCode: "gbp", newName: "Pound Sterling", newSymbol: "£", newMinorUnit: "2", ...overrides });

  beforeEach(() => {
    vi.mocked(listCurrencies).mockReturnValue([USD]);
  });

  it("saves a valid currency, upper-casing the code", async () => {
    expect(await redirectedTo(saveCurrencySettingsAction(currencyForm()))).toBe("/setup");
    expect(saveCurrency).toHaveBeenCalledWith({ code: "GBP", name: "Pound Sterling", symbol: "£", minorUnit: 2, isBase: false });
    expect(setBaseCurrency).toHaveBeenCalledWith("USD");
  });

  it("only changes the base currency when no new code is given", async () => {
    expect(await redirectedTo(saveCurrencySettingsAction(form({ baseCurrency: "USD" })))).toBe("/setup");
    expect(saveCurrency).not.toHaveBeenCalled();
    expect(setBaseCurrency).toHaveBeenCalledWith("USD");
  });

  it("rejects invalid codes, minor units, names and symbols with fixed codes", async () => {
    for (const newCode of ["GB", "GBPX", "G1P", "G P", "ÑAN", CRAFTED]) {
      expect(await redirectedTo(saveCurrencySettingsAction(currencyForm({ newCode }))), newCode).toBe("/setup?error=invalid-currency-code");
    }
    for (const newMinorUnit of ["7", "-1", "1.5", "2e0", "abc", "10"]) {
      expect(await redirectedTo(saveCurrencySettingsAction(currencyForm({ newMinorUnit }))), newMinorUnit).toBe("/setup?error=invalid-minor-unit");
    }
    expect(await redirectedTo(saveCurrencySettingsAction(currencyForm({ newMinorUnit: " " })))).toBe("/setup?error=missing-field");
    expect(await redirectedTo(saveCurrencySettingsAction(currencyForm({ newName: " " })))).toBe("/setup?error=missing-field");
    expect(await redirectedTo(saveCurrencySettingsAction(currencyForm({ newSymbol: "" })))).toBe("/setup?error=missing-field");
    expect(await redirectedTo(saveCurrencySettingsAction(currencyForm({ newName: "x".repeat(65) })))).toBe("/setup?error=invalid-currency-details");
    expect(await redirectedTo(saveCurrencySettingsAction(currencyForm({ newSymbol: "x".repeat(9) })))).toBe("/setup?error=invalid-currency-details");
    expect(await redirectedTo(saveCurrencySettingsAction(form({ baseCurrency: "" })))).toBe("/setup?error=missing-field");
    expect(saveCurrency).not.toHaveBeenCalled();
    expect(setBaseCurrency).not.toHaveBeenCalled();
  });

  it("accepts the minor unit bounds 0 and 6", async () => {
    for (const newMinorUnit of ["0", "6"]) {
      expect(await redirectedTo(saveCurrencySettingsAction(currencyForm({ newMinorUnit })))).toBe("/setup");
    }
    expect(vi.mocked(saveCurrency).mock.calls.map(([currency]) => currency.minorUnit)).toEqual([0, 6]);
  });

  it("does not leak internal exception text", async () => {
    vi.mocked(setBaseCurrency).mockImplementationOnce(() => {
      throw new Error("Unknown currency: <script>");
    });
    expect(await redirectedTo(saveCurrencySettingsAction(currencyForm()))).toBe("/setup?error=unexpected");
  });

  it("refuses to redefine an existing currency and an unknown base currency before writing", async () => {
    expect(await redirectedTo(saveCurrencySettingsAction(currencyForm({ newCode: "usd", newMinorUnit: "3" })))).toBe("/setup?error=currency-exists");
    expect(await redirectedTo(saveCurrencySettingsAction(currencyForm({ baseCurrency: "XXX" })))).toBe("/setup?error=unknown-currency");
    expect(await redirectedTo(saveCurrencySettingsAction(form({ baseCurrency: CRAFTED })))).toBe("/setup?error=unknown-currency");
    expect(saveCurrency).not.toHaveBeenCalled();
    expect(setBaseCurrency).not.toHaveBeenCalled();
  });

  it("allows making the currency added in the same request the base", async () => {
    expect(await redirectedTo(saveCurrencySettingsAction(currencyForm({ baseCurrency: "GBP" })))).toBe("/setup");
    expect(setBaseCurrency).toHaveBeenCalledWith("GBP");
  });

  it("maps repository guards to the same fixed codes", async () => {
    vi.mocked(saveCurrency).mockImplementationOnce(() => {
      throw new CurrencyPrecisionChangeError("race");
    });
    expect(await redirectedTo(saveCurrencySettingsAction(currencyForm()))).toBe("/setup?error=currency-exists");
    vi.mocked(setBaseCurrency).mockImplementationOnce(() => {
      throw new UnknownCurrencyError("race");
    });
    expect(await redirectedTo(saveCurrencySettingsAction(form({ baseCurrency: "USD" })))).toBe("/setup?error=unknown-currency");
  });
});

describe("plan item actions redirect with codes for an invalid plan id", () => {
  it("uses invalid-number or missing-field instead of throwing", async () => {
    vi.mocked(listCurrencies).mockReturnValue([USD]);
    vi.mocked(getBaseCurrency).mockReturnValue(USD);
    const item = (planId: string) => form({ planId, id: "3", currencyCode: "USD", description: "Flight", amount: "10", isDone: "true" });
    for (const action of [savePlanItemAction, togglePlanItemAction, deletePlanItemAction]) {
      expect(await redirectedTo(action(item("abc"))), action.name).toBe("/plans?error=invalid-number");
      expect(await redirectedTo(action(item("1.5"))), action.name).toBe("/plans?error=invalid-number");
      expect(await redirectedTo(action(item(" "))), action.name).toBe("/plans?error=missing-field");
    }
    expect(upsertPlanItem).not.toHaveBeenCalled();
  });

  it("still redirects to the plan anchor on success", async () => {
    vi.mocked(listCurrencies).mockReturnValue([USD]);
    vi.mocked(getBaseCurrency).mockReturnValue(USD);
    const item = form({ planId: "7", currencyCode: "USD", description: "Flight", amount: "10" });
    expect(await redirectedTo(savePlanItemAction(item))).toBe("/plans#plan-7");
    expect(await redirectedTo(togglePlanItemAction(form({ planId: "7", id: "3", isDone: "true" })))).toBe("/plans#plan-7");
    expect(await redirectedTo(deletePlanItemAction(form({ planId: "7", id: "3" })))).toBe("/plans#plan-7");
  });
});
