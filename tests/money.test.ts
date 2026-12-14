import { describe, expect, it } from "vitest";
import type { Currency } from "@/src/db/repository";
import { formatDisplayMoney, formatDisplayMoneyFromBase, formatDisplayMoneyFromUyu } from "@/src/finance/display-money";
import { parseFrankfurterRate } from "@/src/finance/fx-rate";
import { formatMoney, parseMoneyToMinor, parseSignedMoneyToMinor, toBaseMinor } from "@/src/finance/money";

const uyu: Currency = {
  code: "UYU",
  name: "Uruguayan Peso",
  symbol: "$U",
  minorUnit: 2,
  isBase: true
};

const usd: Currency = {
  code: "USD",
  name: "US Dollar",
  symbol: "US$",
  minorUnit: 2,
  isBase: false
};

const ars: Currency = {
  code: "ARS",
  name: "Argentine Peso",
  symbol: "AR$",
  minorUnit: 2,
  isBase: false
};

describe("money conversion", () => {
  it("parses decimal amounts into minor units", () => {
    expect(parseMoneyToMinor("123.45", 2)).toBe(12345);
  });

  it("keeps base currency amounts unchanged", () => {
    expect(toBaseMinor({ amountMinor: 10000, currency: uyu, baseCurrency: uyu, fxRateToBase: null })).toBe(10000);
  });

  it("uses manual FX rate for foreign currency", () => {
    expect(toBaseMinor({ amountMinor: 10000, currency: usd, baseCurrency: uyu, fxRateToBase: 40 })).toBe(400000);
  });

  it("rejects foreign currency without an FX rate", () => {
    expect(() => toBaseMinor({ amountMinor: 10000, currency: usd, baseCurrency: uyu, fxRateToBase: null })).toThrow(
      "Missing FX rate"
    );
  });
});

describe("formatMoney", () => {
  it("formats UYU with $ and USD with USD prefix, preserving sign", () => {
    expect(formatMoney(3000000, uyu)).toBe("$30,000.00");
    expect(formatMoney(-5850000, uyu)).toBe("-$58,500.00");
    expect(formatMoney(0, uyu)).toBe("$0.00");
    expect(formatMoney(17477, usd)).toBe("USD\u00a0174.77");
    expect(formatMoney(-100000, usd)).toBe("-USD\u00a01,000.00");
    expect(formatMoney(1000000, ars)).toBe("ARS\u00a010,000.00");
  });
});

describe("display money", () => {
  it("starts base-normalized amounts in UYU and keeps USD as a cycle option", () => {
    expect(formatDisplayMoneyFromUyu({ amountMinor: 4000000, context: { currencies: [uyu, usd], usdToUyuRate: 40 } })).toEqual([
      { currencyCode: "UYU", value: "$40,000.00" },
      { currencyCode: "USD", value: "USD\u00a01,000.00" }
    ]);
  });

  it("starts item amounts in their original currency before conversion options", () => {
    expect(
      formatDisplayMoney({
        amountMinor: 1000000,
        currencyCode: "ARS",
        fxRateToBase: 0.04,
        context: { currencies: [uyu, usd, ars], usdToUyuRate: 40 }
      })
    ).toEqual([
      { currencyCode: "ARS", value: "ARS\u00a010,000.00" },
      { currencyCode: "USD", value: "USD\u00a010.00" },
      { currencyCode: "UYU", value: "$400.00" }
    ]);
  });

  it("can start base-normalized plan totals in the plan currency", () => {
    expect(
      formatDisplayMoneyFromBase({
        amountMinor: 8020000,
        baseCurrency: uyu,
        preferredCurrencyCode: "USD",
        preferredFxRateToBase: 40.1,
        context: { currencies: [uyu, usd], usdToUyuRate: 40 }
      })
    ).toEqual([
      { currencyCode: "USD", value: "USD\u00a02,000.00" },
      { currencyCode: "UYU", value: "$80,200.00" }
    ]);
  });

  it("can start plan item amounts in the parent plan currency", () => {
    expect(
      formatDisplayMoney({
        amountMinor: 8020000,
        currencyCode: "UYU",
        fxRateToBase: null,
        preferredCurrencyCode: "USD",
        preferredFxRateToBase: 40.1,
        context: { currencies: [uyu, usd], usdToUyuRate: 40 }
      })
    ).toEqual([
      { currencyCode: "USD", value: "USD\u00a02,000.00" },
      { currencyCode: "UYU", value: "$80,200.00" }
    ]);
  });
});

describe("FX provider parsing", () => {
  it("extracts the requested Frankfurter pair", () => {
    expect(
      parseFrankfurterRate({ date: "2026-05-29", base: "USD", quote: "UYU", rate: 40.1234 }, "USD", "UYU")
    ).toEqual({ date: "2026-05-29", base: "USD", quote: "UYU", rate: 40.1234 });
  });

  it("rejects missing Frankfurter pairs", () => {
    expect(() => parseFrankfurterRate({ date: "2026-05-29", base: "USD", quote: "EUR", rate: 0.9 }, "USD", "UYU")).toThrow(
      "unavailable"
    );
  });
});

describe("parseSignedMoneyToMinor", () => {
  it("accepts a leading minus and either decimal separator", () => {
    expect(parseSignedMoneyToMinor("-12.5", 2)).toBe(-1250);
    expect(parseSignedMoneyToMinor("12.50", 2)).toBe(1250);
    expect(parseSignedMoneyToMinor("12,5", 2)).toBe(1250);
    expect(parseSignedMoneyToMinor("1500", 0)).toBe(1500);
  });

  it("rejects any digits beyond the currency's decimals, so a thousands separator is never read as decimals", () => {
    expect(() => parseSignedMoneyToMinor("1.000", 2)).toThrow();
    expect(() => parseSignedMoneyToMinor("1,000", 2)).toThrow();
    expect(() => parseSignedMoneyToMinor("12.345", 2)).toThrow();
    expect(() => parseSignedMoneyToMinor("1500.00", 0)).toThrow();
    expect(() => parseSignedMoneyToMinor("600.5", 0)).toThrow();
  });

  it("rejects malformed and unsafe values", () => {
    for (const value of ["abc", "", "--1", "-", "1e3", "99999999999999999"]) {
      expect(() => parseSignedMoneyToMinor(value, 2)).toThrow();
    }
  });
});
