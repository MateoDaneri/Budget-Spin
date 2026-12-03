/* eslint-disable security/detect-non-literal-fs-filename -- Test-only temporary files. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
vi.mock("@/src/auth/session", () => ({ getCurrentSession: vi.fn() }));

import { getCurrentSession } from "@/src/auth/session";
import { saveCurrencySettingsAction } from "@/src/actions/forms";
import { closeDb } from "@/src/db/client";
import {
  CurrencyPrecisionChangeError,
  getBaseCurrency,
  listCurrencies,
  migrate,
  saveCurrency,
  setBaseCurrency,
  UnknownCurrencyError
} from "@/src/db/repository";

let dbPath: string;

function form(fields: Record<string, string>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
}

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

function snapshot() {
  return listCurrencies().map(({ code, name, symbol, minorUnit, isBase }) => ({ code, name, symbol, minorUnit, isBase }));
}

beforeEach(() => {
  dbPath = path.join(os.tmpdir(), `currency-${crypto.randomUUID()}.sqlite`);
  process.env.DATABASE_PATH = dbPath;
  closeDb();
  migrate();
  vi.mocked(getCurrentSession).mockResolvedValue({ userId: "test-user", username: "tester" });
});

afterEach(() => {
  vi.clearAllMocks();
  closeDb();
  for (const suffix of ["", "-shm", "-wal"]) fs.rmSync(dbPath + suffix, { force: true });
  delete process.env.DATABASE_PATH;
});

describe("base currency (SQLite)", () => {
  it("keeps the existing base currency when the requested one does not exist", async () => {
    const before = snapshot();
    const base = getBaseCurrency().code;
    expect(() => setBaseCurrency("XXX")).toThrow(UnknownCurrencyError);
    expect(getBaseCurrency().code).toBe(base);
    expect(await redirectedTo(saveCurrencySettingsAction(form({ baseCurrency: "XXX" })))).toBe("/setup?error=unknown-currency");
    expect(snapshot()).toEqual(before);
    expect(listCurrencies().filter((currency) => currency.isBase)).toHaveLength(1);
  });

  it("moves the base flag to exactly one existing currency", async () => {
    expect(await redirectedTo(saveCurrencySettingsAction(form({ baseCurrency: "USD" })))).toBe("/setup");
    expect(listCurrencies().filter((currency) => currency.isBase).map((currency) => currency.code)).toEqual(["USD"]);
  });

  it("adds a currency and makes it the base in one request", async () => {
    const url = await redirectedTo(
      saveCurrencySettingsAction(form({ baseCurrency: "GBP", newCode: "gbp", newName: "Pound Sterling", newSymbol: "£", newMinorUnit: "2" }))
    );
    expect(url).toBe("/setup");
    expect(getBaseCurrency()).toMatchObject({ code: "GBP", minorUnit: 2 });
  });
});

describe("currency precision (SQLite)", () => {
  it("refuses to change the minor unit of an existing currency", () => {
    const usd = listCurrencies().find((currency) => currency.code === "USD");
    expect(usd?.minorUnit).toBe(2);
    expect(() => saveCurrency({ code: "usd", name: "Changed", symbol: "X", minorUnit: 3, isBase: false })).toThrow(CurrencyPrecisionChangeError);
    expect(listCurrencies().find((currency) => currency.code === "USD")).toEqual(usd);
  });

  it("still lets the name and symbol of an existing currency change with the same minor unit", () => {
    saveCurrency({ code: "USD", name: "Dollar", symbol: "U$S", minorUnit: 2, isBase: false });
    expect(listCurrencies().find((currency) => currency.code === "USD")).toMatchObject({ name: "Dollar", symbol: "U$S", minorUnit: 2 });
  });

  it("rejects re-adding an existing code from /setup and keeps its stored precision", async () => {
    const before = snapshot();
    const url = await redirectedTo(
      saveCurrencySettingsAction(form({ baseCurrency: "UYU", newCode: "USD", newName: "US Dollar", newSymbol: "US$", newMinorUnit: "3" }))
    );
    expect(url).toBe("/setup?error=currency-exists");
    expect(snapshot()).toEqual(before);
  });
});
