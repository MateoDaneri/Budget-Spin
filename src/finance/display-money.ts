import type { Currency } from "@/src/db/repository";
import { resolveAutoFxRate } from "./fx-resolver";
import { formatMoney, toBaseMinor } from "./money";

export type DisplayMoneyValue = {
  currencyCode: string;
  value: string;
};

export type DisplayMoneyContext = {
  currencies: Currency[];
  usdToUyuRate: number | null;
  usdToUyuDate?: string | null;
};

export async function getDisplayMoneyContext(
  currencies: Currency[],
  preResolvedUsdToUyu?: { rate: number | null; date?: string | null }
): Promise<DisplayMoneyContext> {
  if (preResolvedUsdToUyu !== undefined) {
    return {
      currencies,
      usdToUyuRate: preResolvedUsdToUyu.rate,
      usdToUyuDate: preResolvedUsdToUyu.date ?? null
    };
  }

  let usdToUyuRate: number | null = null;
  let usdToUyuDate: string | null = null;

  try {
    const latest = await resolveAutoFxRate({ base: "USD", quote: "UYU", direction: "expense" });
    usdToUyuRate = latest.rate;
    usdToUyuDate = latest.date;
  } catch {
    usdToUyuRate = null;
    usdToUyuDate = null;
  }

  return { currencies, usdToUyuRate, usdToUyuDate };
}

export function formatDisplayMoney(input: {
  amountMinor: number;
  currencyCode: string;
  fxRateToBase: number | null;
  preferredCurrencyCode?: string;
  preferredFxRateToBase?: number | null;
  context: DisplayMoneyContext;
}) {
  const currencyByCode = new Map(input.context.currencies.map((currency) => [currency.code, currency]));
  const sourceCurrency = requireCurrency(currencyByCode, input.currencyCode);
  const usd = requireCurrency(currencyByCode, "USD");
  const uyu = requireCurrency(currencyByCode, "UYU");
  const output: DisplayMoneyValue[] = [];
  const preferredCurrency = input.preferredCurrencyCode ? requireCurrency(currencyByCode, input.preferredCurrencyCode) : null;

  if (preferredCurrency) {
    addDisplayValue(
      output,
      preferredCurrency.code,
      formatMaybeMoney(convertToPreferredMinor(input, sourceCurrency, preferredCurrency, uyu), preferredCurrency)
    );
  }
  addDisplayValue(output, sourceCurrency.code, formatMoney(input.amountMinor, sourceCurrency));
  addDisplayValue(output, usd.code, formatMaybeMoney(convertToUsdMinor(input, sourceCurrency, usd, uyu), usd));
  addDisplayValue(output, uyu.code, formatMoney(convertToUyuMinor(input, sourceCurrency, uyu), uyu));

  return output;
}

export function formatDisplayMoneyFromUyu(input: { amountMinor: number; context: DisplayMoneyContext }) {
  const currencyByCode = new Map(input.context.currencies.map((currency) => [currency.code, currency]));
  const usd = requireCurrency(currencyByCode, "USD");
  const uyu = requireCurrency(currencyByCode, "UYU");

  return [
    { currencyCode: uyu.code, value: formatMoney(input.amountMinor, uyu) },
    {
      currencyCode: usd.code,
      value: formatMaybeMoney(convertUyuToUsdMinor(input.amountMinor, uyu, usd, input.context.usdToUyuRate), usd)
    }
  ];
}

export function formatDisplayMoneyFromBase(input: {
  amountMinor: number;
  baseCurrency: Currency;
  preferredCurrencyCode?: string;
  preferredFxRateToBase?: number | null;
  context: DisplayMoneyContext;
}) {
  const currencyByCode = new Map(input.context.currencies.map((currency) => [currency.code, currency]));
  const usd = requireCurrency(currencyByCode, "USD");
  const uyu = requireCurrency(currencyByCode, "UYU");
  const output: DisplayMoneyValue[] = [];
  const preferredCurrency = input.preferredCurrencyCode ? requireCurrency(currencyByCode, input.preferredCurrencyCode) : null;

  if (preferredCurrency) {
    addDisplayValue(
      output,
      preferredCurrency.code,
      formatMaybeMoney(
        convertBaseToPreferredMinor(input.amountMinor, input.baseCurrency, preferredCurrency, input.preferredFxRateToBase),
        preferredCurrency
      )
    );
  }

  addDisplayValue(output, input.baseCurrency.code, formatMoney(input.amountMinor, input.baseCurrency));

  if (input.baseCurrency.code === "UYU") {
    addDisplayValue(output, usd.code, formatMaybeMoney(convertUyuToUsdMinor(input.amountMinor, uyu, usd, input.context.usdToUyuRate), usd));
    addDisplayValue(output, uyu.code, formatMoney(input.amountMinor, uyu));
  } else if (input.baseCurrency.code === "USD") {
    addDisplayValue(output, usd.code, formatMoney(input.amountMinor, usd));
    addDisplayValue(output, uyu.code, formatMaybeMoney(convertUsdToUyuMinor(input.amountMinor, usd, uyu, input.context.usdToUyuRate), uyu));
  }

  return output;
}

function convertToUyuMinor(
  input: {
    amountMinor: number;
    currencyCode: string;
    fxRateToBase: number | null;
  },
  sourceCurrency: Currency,
  uyu: Currency
) {
  if (sourceCurrency.code === "UYU") {
    return input.amountMinor;
  }

  return toBaseMinor({
    amountMinor: input.amountMinor,
    currency: sourceCurrency,
    baseCurrency: uyu,
    fxRateToBase: input.fxRateToBase
  });
}

function convertToPreferredMinor(
  input: {
    amountMinor: number;
    currencyCode: string;
    fxRateToBase: number | null;
    preferredFxRateToBase?: number | null;
    context: DisplayMoneyContext;
  },
  sourceCurrency: Currency,
  preferredCurrency: Currency,
  uyu: Currency
) {
  if (sourceCurrency.code === preferredCurrency.code) {
    return input.amountMinor;
  }

  const uyuMinor = convertToUyuMinor(input, sourceCurrency, uyu);
  return convertUyuToCurrencyMinor(
    uyuMinor,
    uyu,
    preferredCurrency,
    input.preferredFxRateToBase ?? (preferredCurrency.code === "USD" ? input.context.usdToUyuRate : null)
  );
}

function convertToUsdMinor(
  input: {
    amountMinor: number;
    currencyCode: string;
    fxRateToBase: number | null;
    context: DisplayMoneyContext;
  },
  sourceCurrency: Currency,
  usd: Currency,
  uyu: Currency
): number | null {
  if (sourceCurrency.code === "USD") {
    return input.amountMinor;
  }

  const uyuMinor = convertToUyuMinor(input, sourceCurrency, uyu);
  return convertUyuToUsdMinor(uyuMinor, uyu, usd, input.context.usdToUyuRate);
}

function convertBaseToPreferredMinor(
  amountMinor: number,
  baseCurrency: Currency,
  preferredCurrency: Currency,
  preferredFxRateToBase: number | null | undefined
) {
  if (baseCurrency.code === preferredCurrency.code) {
    return amountMinor;
  }

  if (!preferredFxRateToBase || preferredFxRateToBase <= 0) {
    return null;
  }

  const baseMajor = amountMinor / 10 ** baseCurrency.minorUnit;
  const preferredMajor = baseMajor / preferredFxRateToBase;
  return Math.round(preferredMajor * 10 ** preferredCurrency.minorUnit);
}

export function convertUyuToUsdMinor(uyuMinor: number, uyu: Currency, usd: Currency, usdToUyuRate: number | null) {
  if (!usdToUyuRate || usdToUyuRate <= 0) {
    return null;
  }

  const uyuMajor = uyuMinor / 10 ** uyu.minorUnit;
  const usdMajor = uyuMajor / usdToUyuRate;
  return Math.round(usdMajor * 10 ** usd.minorUnit);
}

function convertUyuToCurrencyMinor(uyuMinor: number, uyu: Currency, target: Currency, fxRateToBase: number | null) {
  if (target.code === "UYU") {
    return uyuMinor;
  }

  if (!fxRateToBase || fxRateToBase <= 0) {
    return null;
  }

  const uyuMajor = uyuMinor / 10 ** uyu.minorUnit;
  const targetMajor = uyuMajor / fxRateToBase;
  return Math.round(targetMajor * 10 ** target.minorUnit);
}

export function convertUsdToUyuMinor(usdMinor: number, usd: Currency, uyu: Currency, usdToUyuRate: number | null) {
  if (!usdToUyuRate || usdToUyuRate <= 0) {
    return null;
  }

  const usdMajor = usdMinor / 10 ** usd.minorUnit;
  const uyuMajor = usdMajor * usdToUyuRate;
  return Math.round(uyuMajor * 10 ** uyu.minorUnit);
}

export type UnifiedUyuUsdAmount = {
  unifiedUyuMinor: number | null;
  unifiedUsdMinor: number | null;
  native: Array<{ currency: string; amountMinor: number }>;
  unconverted: Array<{ currency: string; amountMinor: number }>;
};

function sortCurrencyEntries(entries: Array<{ currency: string; amountMinor: number }>) {
  const rank = (code: string) => (code === "UYU" ? 0 : code === "USD" ? 1 : 2);
  return [...entries].sort((a, b) => rank(a.currency) - rank(b.currency) || a.currency.localeCompare(b.currency));
}

/**
 * Combines UYU and USD amounts into unified UYU and USD totals using `usdToUyuRate`.
 * Fail-closed: if USD is non-zero and `usdToUyuRate` is null/invalid, returns null for
 * both unified totals instead of fabricating a sum. Other currencies stay in `unconverted`.
 */
export function unifyUyuUsdMinor(
  amounts: ReadonlyArray<{ currency: string; amountMinor: number }>,
  currencies: readonly Currency[],
  usdToUyuRate: number | null
): UnifiedUyuUsdAmount {
  const sums = new Map<string, number>();
  for (const item of amounts) {
    sums.set(item.currency, (sums.get(item.currency) ?? 0) + item.amountMinor);
  }

  const native = sortCurrencyEntries([...sums.entries()].map(([currency, amountMinor]) => ({ currency, amountMinor })));
  const unconverted = native.filter((item) => item.currency !== "UYU" && item.currency !== "USD" && item.amountMinor !== 0);

  const uyu = currencies.find((c) => c.code === "UYU") ?? null;
  const usd = currencies.find((c) => c.code === "USD") ?? null;
  const uyuMinor = sums.get("UYU") ?? 0;
  const usdMinor = sums.get("USD") ?? 0;

  if (usdMinor !== 0) {
    if (!uyu || !usd || !usdToUyuRate || usdToUyuRate <= 0) {
      return { unifiedUyuMinor: null, unifiedUsdMinor: null, native, unconverted };
    }
    const usdAsUyu = convertUsdToUyuMinor(usdMinor, usd, uyu, usdToUyuRate);
    const uyuAsUsd = convertUyuToUsdMinor(uyuMinor, uyu, usd, usdToUyuRate);
    return {
      unifiedUyuMinor: usdAsUyu !== null ? uyuMinor + usdAsUyu : null,
      unifiedUsdMinor: uyuAsUsd !== null ? usdMinor + uyuAsUsd : null,
      native,
      unconverted
    };
  }

  const unifiedUsdMinor = uyu && usd ? convertUyuToUsdMinor(uyuMinor, uyu, usd, usdToUyuRate) : null;
  return {
    unifiedUyuMinor: uyuMinor,
    unifiedUsdMinor,
    native,
    unconverted
  };
}

function formatMaybeMoney(amountMinor: number | null, currency: Currency) {
  if (amountMinor === null) {
    return `${currency.code} unavailable`;
  }

  return formatMoney(amountMinor, currency);
}

function addDisplayValue(output: DisplayMoneyValue[], currencyCode: string, value: string) {
  if (output.some((item) => item.currencyCode === currencyCode)) {
    return;
  }

  output.push({ currencyCode, value });
}

function requireCurrency(currencies: Map<string, Currency>, code: string) {
  const currency = currencies.get(code);
  if (!currency) {
    throw new Error(`Currency ${code} must be configured.`);
  }

  return currency;
}
