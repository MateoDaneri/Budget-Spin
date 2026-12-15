import type { Currency, IncomeItem, RecurringExpense } from "@/src/db/repository";
import type { FxRateResolver } from "./fx-resolver";
import { toBaseMinor } from "./money";
import { countOccurrencesInMonth } from "./recurrence";

export type MonthMetrics = {
  month: string;
  incomeBaseMinor: number;
  expenseBaseMinor: number;
  optionalExpenseBaseMinor: number;
  expenseWithOptionalBaseMinor: number;
  netBaseMinor: number;
  netWithOptionalBaseMinor: number;
  expenseByCategory: Array<{ categoryName: string; amountBaseMinor: number }>;
  optionalExpenseByCategory: Array<{ categoryName: string; amountBaseMinor: number }>;
  expenseWithOptionalByCategory: Array<{ categoryName: string; amountBaseMinor: number }>;
};

export function calculateMonthMetrics(input: {
  month: string;
  incomes: IncomeItem[];
  expenses: RecurringExpense[];
  currencies: Currency[];
  baseCurrency: Currency;
  resolveFxRate?: FxRateResolver;
}): MonthMetrics {
  const currencyByCode = new Map(input.currencies.map((currency) => [currency.code, currency]));
  let incomeBaseMinor = 0;
  let expenseBaseMinor = 0;
  let optionalExpenseBaseMinor = 0;
  const expenseByCategory = new Map<string, number>();
  const optionalExpenseByCategory = new Map<string, number>();

  for (const income of input.incomes) {
    const occurrences = countOccurrencesInMonth({
      frequency: income.frequency,
      customInterval: income.customInterval,
      customUnit: income.customUnit,
      customAnchor: income.customAnchor,
      customDayOfMonth: income.customDayOfMonth,
      customDayOfWeek: income.customDayOfWeek,
      startDate: income.startDate,
      endDate: income.endDate,
      month: input.month
    });
    if (occurrences === 0) {
      continue;
    }
    const currency = requireCurrency(currencyByCode, income.currencyCode);
    const effectiveFx =
      income.fxRateToBase ??
      input.resolveFxRate?.({
        currencyCode: income.currencyCode,
        baseCurrencyCode: input.baseCurrency.code,
        month: input.month,
        direction: "income"
      }) ??
      null;
    if (currency.code !== input.baseCurrency.code && effectiveFx === null && input.resolveFxRate) {
      continue;
    }
    incomeBaseMinor +=
      occurrences *
      toBaseMinor({
        amountMinor: income.amountMinor,
        currency,
        baseCurrency: input.baseCurrency,
        fxRateToBase: effectiveFx
      });
  }

  for (const expense of input.expenses) {
    const occurrences = countOccurrencesInMonth({
      frequency: expense.frequency,
      customInterval: expense.customInterval,
      customUnit: expense.customUnit,
      customAnchor: expense.customAnchor,
      customDayOfMonth: expense.customDayOfMonth,
      customDayOfWeek: expense.customDayOfWeek,
      startDate: expense.startDate,
      endDate: expense.endDate,
      month: input.month
    });
    if (occurrences === 0) {
      continue;
    }
    const currency = requireCurrency(currencyByCode, expense.currencyCode);
    const effectiveFx =
      expense.fxRateToBase ??
      input.resolveFxRate?.({
        currencyCode: expense.currencyCode,
        baseCurrencyCode: input.baseCurrency.code,
        month: input.month,
        direction: "expense"
      }) ??
      null;
    if (currency.code !== input.baseCurrency.code && effectiveFx === null && input.resolveFxRate) {
      continue;
    }
    const amountBaseMinor =
      occurrences *
      toBaseMinor({
        amountMinor: expense.amountMinor,
        currency,
        baseCurrency: input.baseCurrency,
        fxRateToBase: effectiveFx
      });

    if (amountBaseMinor === 0) {
      continue;
    }

    const targetCategoryTotal = expense.isOptional ? optionalExpenseByCategory : expenseByCategory;

    if (expense.isOptional) {
      optionalExpenseBaseMinor += amountBaseMinor;
    } else {
      expenseBaseMinor += amountBaseMinor;
    }

    targetCategoryTotal.set(expense.categoryName, (targetCategoryTotal.get(expense.categoryName) ?? 0) + amountBaseMinor);
  }

  const expenseWithOptionalByCategory = mergeTotals(expenseByCategory, optionalExpenseByCategory);

  return {
    month: input.month,
    incomeBaseMinor,
    expenseBaseMinor,
    optionalExpenseBaseMinor,
    expenseWithOptionalBaseMinor: expenseBaseMinor + optionalExpenseBaseMinor,
    netBaseMinor: incomeBaseMinor - expenseBaseMinor,
    netWithOptionalBaseMinor: incomeBaseMinor - expenseBaseMinor - optionalExpenseBaseMinor,
    expenseByCategory: sortCategoryTotals(expenseByCategory),
    optionalExpenseByCategory: sortCategoryTotals(optionalExpenseByCategory),
    expenseWithOptionalByCategory: sortCategoryTotals(expenseWithOptionalByCategory)
  };
}

function mergeTotals(...totals: Array<Map<string, number>>) {
  const merged = new Map<string, number>();

  for (const total of totals) {
    for (const [name, amountBaseMinor] of total) {
      merged.set(name, (merged.get(name) ?? 0) + amountBaseMinor);
    }
  }

  return merged;
}

function sortCategoryTotals(totals: Map<string, number>) {
  return Array.from(totals.entries())
    .filter(([, amountBaseMinor]) => amountBaseMinor !== 0)
    .map(([categoryName, amountBaseMinor]) => ({ categoryName, amountBaseMinor }))
    .sort((a, b) => b.amountBaseMinor - a.amountBaseMinor);
}

function requireCurrency(currencies: Map<string, Currency>, code: string) {
  const currency = currencies.get(code);
  if (!currency) {
    throw new Error(`Unknown currency: ${code}`);
  }

  return currency;
}
