import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb } from "@/src/db/client";
import { listStoredFxRates, upsertFxRate } from "@/src/db/fx-rates";
import { getBaseCurrency, listCurrencies, migrate } from "@/src/db/repository";
import { clearFxRateCacheForTests, parseItauUruguayXml } from "@/src/finance/fx-rate";
import { effectiveRateForDirection, resolveMonthFxLookup } from "@/src/finance/fx-resolver";
import { calculateMonthMetrics } from "@/src/finance/metrics";

const SAMPLE_ITAU_XML = `<root>
  <fecha>20261215122612</fecha>
  <cotizacion>
    <moneda>US.D</moneda>
    <compra>40,60</compra>
    <venta>42,90</venta>
  </cotizacion>
  <cotizacion>
    <moneda>ARGP</moneda>
    <compra>0,02</compra>
    <venta>0,20</venta>
  </cotizacion>
  <cotizacion>
    <moneda>CRUZ</moneda>
    <compra>6,65</compra>
    <venta>8,35</venta>
  </cotizacion>
  <cotizacion>
    <moneda>EUR </moneda>
    <compra>42,70</compra>
    <venta>47,30</venta>
  </cotizacion>
  <cotizacion>
    <moneda>URGI</moneda>
    <compra>6,73</compra>
    <venta>6,73</venta>
  </cotizacion>
  <cotizacion>
    <moneda>LINK</moneda>
    <compra>40,90</compra>
    <venta>42,60</venta>
  </cotizacion>
</root>`;

describe("Itaú XML parser and automatic historical FX resolver", () => {
  const originalFetch = globalThis.fetch;
  let tempDir: string;
  let originalDbPath: string | undefined;

  beforeEach(() => {
    clearFxRateCacheForTests();
    originalDbPath = process.env.BUDGETSPIN_DB_PATH;
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "budgetspin-fx-"));
    process.env.BUDGETSPIN_DB_PATH = path.join(tempDir, "test.sqlite");
    closeDb();
    migrate();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    clearFxRateCacheForTests();
    closeDb();
    if (originalDbPath === undefined) {
      delete process.env.BUDGETSPIN_DB_PATH;
    } else {
      process.env.BUDGETSPIN_DB_PATH = originalDbPath;
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("parses Itaú Uruguay cotiz.xml into LINK (itau_link), US.D, EUR, and BRL while skipping ARGP and URGI", () => {
    const quotes = parseItauUruguayXml(SAMPLE_ITAU_XML);
    expect(quotes).toEqual([
      {
        rateDate: "2026-12-15",
        baseCurrency: "USD",
        quoteCurrency: "UYU",
        buyRate: 40.6,
        sellRate: 42.9,
        rate: 42.9,
        source: "itau"
      },
      {
        rateDate: "2026-12-15",
        baseCurrency: "BRL",
        quoteCurrency: "UYU",
        buyRate: 6.65,
        sellRate: 8.35,
        rate: 8.35,
        source: "itau"
      },
      {
        rateDate: "2026-12-15",
        baseCurrency: "EUR",
        quoteCurrency: "UYU",
        buyRate: 42.7,
        sellRate: 47.3,
        rate: 47.3,
        source: "itau"
      },
      {
        rateDate: "2026-12-15",
        baseCurrency: "USD",
        quoteCurrency: "UYU",
        buyRate: 40.9,
        sellRate: 42.6,
        rate: 42.6,
        source: "itau_link"
      }
    ]);

    const link = quotes.find((q) => q.source === "itau_link")!;
    expect(effectiveRateForDirection({ ...link, fetchedAt: "" }, "expense")).toBe(42.6);
    expect(effectiveRateForDirection({ ...link, fetchedAt: "" }, "income")).toBe(40.9);
  });

  it("uses Itaú Link sell/buy rates for current month, Frankfurter historical rates for past months, caches in SQLite, and respects manual overrides", async () => {
    let itauCalls = 0;
    let frankfurterCalls = 0;

    globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("itau.com.uy/inst/aci/cotiz.xml")) {
        itauCalls += 1;
        return new Response(SAMPLE_ITAU_XML, { status: 200, headers: { "content-type": "application/xml" } });
      }
      if (url.includes("api.frankfurter.dev/v2/rate/USD/UYU")) {
        frankfurterCalls += 1;
        return new Response(
          JSON.stringify({ base: "USD", quote: "UYU", rate: 40.5, date: "2026-11-30" }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url.includes("api.frankfurter.dev/v2/rate/ARS/UYU")) {
        frankfurterCalls += 1;
        return new Response(
          JSON.stringify({ base: "ARS", quote: "UYU", rate: 0.026, date: "2026-12-15" }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const currencies = listCurrencies();
    const baseCurrency = getBaseCurrency();

    const lookup = await resolveMonthFxLookup({
      months: ["2026-11", "2026-12"],
      currencies,
      baseCurrencyCode: baseCurrency.code,
      today: "2026-12-15"
    });

    expect(itauCalls).toBe(1);
    expect(lookup.latestAutoHints.USD).toMatchObject({
      rate: 42.6,
      buyRate: 40.9,
      sellRate: 42.6,
      source: "itau_link"
    });

    // Current month (2026-12): USD expense uses Itaú Link sell (42.60), USD income uses Itaú Link buy (40.90),
    // and manual override (50) wins when explicitly provided.
    const decMetrics = calculateMonthMetrics({
      month: "2026-12",
      currencies,
      baseCurrency,
      resolveFxRate: lookup.resolveFxRate,
      incomes: [
        {
          id: 1,
          userId: "local",
          categoryId: 1,
          categoryName: "Salary",
          description: "USD Salary",
          currencyCode: "USD",
          amountMinor: 100_00,
          fxRateToBase: null,
          frequency: "monthly",
          customInterval: null,
          customUnit: null,
          customAnchor: null,
          customDayOfMonth: null,
          customDayOfWeek: null,
          startDate: "2026-01-01",
          endDate: null,
          isActive: true
        }
      ],
      expenses: [
        {
          id: 1,
          userId: "local",
          categoryId: 2,
          categoryName: "Subscriptions",
          description: "Auto FX Expense",
          currencyCode: "USD",
          amountMinor: 100_00,
          fxRateToBase: null,
          frequency: "monthly",
          customInterval: null,
          customUnit: null,
          customAnchor: null,
          customDayOfMonth: null,
          customDayOfWeek: null,
          isOptional: false,
          startDate: "2026-01-01",
          endDate: null,
          isActive: true,
          matchKey: null
        },
        {
          id: 2,
          userId: "local",
          categoryId: 2,
          categoryName: "Subscriptions",
          description: "Manual Override Expense",
          currencyCode: "USD",
          amountMinor: 10_00,
          fxRateToBase: 50,
          frequency: "monthly",
          customInterval: null,
          customUnit: null,
          customAnchor: null,
          customDayOfMonth: null,
          customDayOfWeek: null,
          isOptional: false,
          startDate: "2026-01-01",
          endDate: null,
          isActive: true,
          matchKey: null
        }
      ]
    });

    expect(decMetrics.incomeBaseMinor).toBe(4_090_00); // 100 USD * 40.90 (Itaú Link buy)
    expect(decMetrics.expenseBaseMinor).toBe(4_260_00 + 500_00); // 100 * 42.60 + 10 * 50 manual override

    // Past month (2026-11): uses historical rate for Nov 2026 (40.50), NOT Dec's 42.60!
    const novMetrics = calculateMonthMetrics({
      month: "2026-11",
      currencies,
      baseCurrency,
      resolveFxRate: lookup.resolveFxRate,
      incomes: [],
      expenses: [
        {
          id: 1,
          userId: "local",
          categoryId: 2,
          categoryName: "Subscriptions",
          description: "Auto FX Expense",
          currencyCode: "USD",
          amountMinor: 100_00,
          fxRateToBase: null,
          frequency: "monthly",
          customInterval: null,
          customUnit: null,
          customAnchor: null,
          customDayOfMonth: null,
          customDayOfWeek: null,
          isOptional: false,
          startDate: "2026-01-01",
          endDate: null,
          isActive: true,
          matchKey: null
        }
      ]
    });
    expect(novMetrics.expenseBaseMinor).toBe(4_050_00);

    // Persisted in SQLite fx_rates: second call with network offline makes 0 network calls and still resolves!
    expect(listStoredFxRates().length).toBeGreaterThanOrEqual(4);
    const prevItau = itauCalls;
    const prevFrank = frankfurterCalls;
    clearFxRateCacheForTests();
    globalThis.fetch = vi.fn(async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;

    const offlineLookup = await resolveMonthFxLookup({
      months: ["2026-11", "2026-12"],
      currencies,
      baseCurrencyCode: baseCurrency.code,
      today: "2026-12-15"
    });
    expect(itauCalls).toBe(prevItau);
    expect(frankfurterCalls).toBe(prevFrank);
    expect(
      offlineLookup.resolveFxRate({
        currencyCode: "USD",
        baseCurrencyCode: "UYU",
        month: "2026-12",
        direction: "expense"
      })
    ).toBe(42.6);
    expect(
      offlineLookup.resolveFxRate({
        currencyCode: "USD",
        baseCurrencyCode: "UYU",
        month: "2026-11",
        direction: "expense"
      })
    ).toBe(40.5);
  });

  it("prefers stored Itaú historical snapshots over Frankfurter on the same past date", async () => {
    upsertFxRate({
      rateDate: "2026-11-30",
      baseCurrency: "USD",
      quoteCurrency: "UYU",
      buyRate: 40.8,
      sellRate: 42.4,
      rate: 42.4,
      source: "itau_link"
    });
    upsertFxRate({
      rateDate: "2026-11-30",
      baseCurrency: "USD",
      quoteCurrency: "UYU",
      rate: 40.5,
      source: "frankfurter"
    });

    globalThis.fetch = vi.fn(async () => {
      throw new Error("should not call network when Itaú snapshot is cached");
    }) as unknown as typeof fetch;

    const lookup = await resolveMonthFxLookup({
      months: ["2026-11"],
      currencies: [{ code: "UYU" }, { code: "USD" }],
      baseCurrencyCode: "UYU",
      today: "2026-12-15"
    });
    expect(
      lookup.resolveFxRate({
        currencyCode: "USD",
        baseCurrencyCode: "UYU",
        month: "2026-11",
        direction: "expense"
      })
    ).toBe(42.4);
  });
});
