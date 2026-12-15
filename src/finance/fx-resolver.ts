import {
  findFxRateOnOrBefore,
  findNearestFxRate,
  latestItauFxSnapshot,
  upsertFxRate,
  upsertFxRates,
  type FxRateSource,
  type StoredFxRate
} from "@/src/db/fx-rates";
import { currentMonthKey, dateOnly, monthBounds, parseDateOnly } from "./dates";
import { fetchHistoricalFxRate, fetchItauUruguayRates, fetchLatestFxRate, type LatestFxRate } from "./fx-rate";

export type FxDirection = "expense" | "income";

export type FxRateResolver = (input: {
  currencyCode: string;
  baseCurrencyCode: string;
  month: string;
  direction: FxDirection;
}) => number | null;

export type ResolvedFxDisplayHint = {
  currencyCode: string;
  rate: number;
  buyRate: number | null;
  sellRate: number | null;
  date: string;
  source: FxRateSource;
  sourceLabel: string;
};

const ITAU_REFRESH_INTERVAL_MS = 2 * 60 * 60 * 1000;
const FRESH_HISTORY_WINDOW_DAYS = 5;
const ITAU_SOURCES: readonly FxRateSource[] = ["itau_link", "itau"];

function daysBetween(olderIso: string, newerIso: string): number {
  const older = parseDateOnly(olderIso).getTime();
  const newer = parseDateOnly(newerIso).getTime();
  return Math.round((newer - older) / (24 * 60 * 60 * 1000));
}

/**
 * Picks the effective rate from a stored quote according to payment direction:
 *   - `expense` (commitments, plans, card payments): Itaú sell rate (`venta`)
 *   - `income`: Itaú buy rate (`compra`)
 *   - Mid-only providers (Frankfurter): `rate`
 */
export function effectiveRateForDirection(stored: StoredFxRate, direction: FxDirection): number {
  if (direction === "income" && stored.buyRate !== null && stored.buyRate > 0) {
    return stored.buyRate;
  }
  if (direction === "expense" && stored.sellRate !== null && stored.sellRate > 0) {
    return stored.sellRate;
  }
  return stored.rate;
}

export function formatFxSourceLabel(source: FxRateSource): string {
  if (source === "itau_link") return "Itaú Link";
  if (source === "itau") return "Itaú";
  return "Frankfurter";
}

/**
 * Fetches Itaú Uruguay's live `cotiz.xml` and persists today's quotes into
 * `fx_rates` at most once per 2 hours (or when the calendar day rolls over).
 * Network failures never throw so pages degrade gracefully to cached DB rates.
 */
export async function syncTodayItauFxRates(today = dateOnly(new Date())): Promise<boolean> {
  try {
    const latest = latestItauFxSnapshot();
    if (latest && latest.rateDate >= today) {
      const ageMs = Date.now() - Date.parse(latest.fetchedAt);
      if (Number.isFinite(ageMs) && ageMs >= 0 && ageMs < ITAU_REFRESH_INTERVAL_MS) {
        return false;
      }
    }

    const quotes = await fetchItauUruguayRates();
    upsertFxRates(quotes);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves and caches the best FX quote for `(baseCurrency -> quoteCurrency)`
 * as of `targetDate` (clamped to `today` for future dates).
 *
 * Precedence:
 *   1. Stored Itaú snapshot (`itau_link` > `itau`) on or shortly before `anchorDate`
 *   2. Stored historical quote (`frankfurter`) on or shortly before `anchorDate`
 *   3. Live fetch: Itaú XML for today (when quote is `UYU`), Frankfurter historical
 *      for past dates or currencies not covered by Itaú (e.g. `ARS`)
 *   4. Offline fallback: nearest stored quote in `fx_rates` (never throws)
 */
export async function ensureHistoricalFxRate(input: {
  baseCurrency: string;
  quoteCurrency: string;
  targetDate: string;
  today?: string;
}): Promise<StoredFxRate | null> {
  const baseCurrency = input.baseCurrency.trim().toUpperCase();
  const quoteCurrency = input.quoteCurrency.trim().toUpperCase();
  const today = input.today ?? dateOnly(new Date());

  if (baseCurrency === quoteCurrency) {
    return {
      rateDate: today,
      baseCurrency,
      quoteCurrency,
      buyRate: 1,
      sellRate: 1,
      rate: 1,
      source: "itau_link",
      fetchedAt: new Date().toISOString()
    };
  }

  const anchorDate = input.targetDate > today ? today : input.targetDate;
  const isCurrentOrFuture = anchorDate === today;

  // Refresh today's Itaú snapshot when querying current/future UYU rates.
  if (isCurrentOrFuture && quoteCurrency === "UYU") {
    await syncTodayItauFxRates(today);
  }

  // 1. Prefer an Itaú snapshot within the freshness window (covers weekends/holidays).
  const itauStored = findFxRateOnOrBefore({
    baseCurrency,
    quoteCurrency,
    date: anchorDate,
    sources: ITAU_SOURCES
  });
  if (itauStored && daysBetween(itauStored.rateDate, anchorDate) <= FRESH_HISTORY_WINDOW_DAYS) {
    return itauStored;
  }

  // 2. Check any cached rate (including immutable Frankfurter historical rows) within window.
  const anyStored = findFxRateOnOrBefore({
    baseCurrency,
    quoteCurrency,
    date: anchorDate
  });
  if (anyStored && daysBetween(anyStored.rateDate, anchorDate) <= FRESH_HISTORY_WINDOW_DAYS) {
    return anyStored;
  }

  // 3. Backfill from Frankfurter (historical for past dates, latest for today's non-Itaú pairs like ARS).
  try {
    const fetched = isCurrentOrFuture
      ? await fetchLatestFxRate(baseCurrency, quoteCurrency)
      : await fetchHistoricalFxRate(baseCurrency, quoteCurrency, anchorDate);
    const stored: StoredFxRate = {
      rateDate: fetched.date || anchorDate,
      baseCurrency,
      quoteCurrency,
      buyRate: fetched.buyRate ?? null,
      sellRate: fetched.sellRate ?? null,
      rate: fetched.rate,
      source: fetched.source,
      fetchedAt: new Date().toISOString()
    };
    upsertFxRate(stored);
    return stored;
  } catch {
    // 4. Offline graceful fallback: return the best available cached rate.
    return itauStored ?? anyStored ?? findNearestFxRate({ baseCurrency, quoteCurrency, date: anchorDate });
  }
}

function anchorDateForMonth(month: string, currentMonth: string, today: string): string {
  if (month >= currentMonth) return today;
  return dateOnly(monthBounds(month).end);
}

/**
 * Pre-fetches and caches historical FX rates for a set of months and currencies,
 * returning a synchronous `resolveFxRate` callback for pure calculators
 * (`calculateMonthMetrics`, `calculatePlanProjection`).
 */
export async function resolveMonthFxLookup(input: {
  months: readonly string[];
  currencies: ReadonlyArray<{ code: string }>;
  baseCurrencyCode: string;
  today?: string;
}): Promise<{
  resolveFxRate: FxRateResolver;
  getStoredQuote: (currencyCode: string, month: string) => StoredFxRate | null;
  latestAutoHints: Record<string, ResolvedFxDisplayHint>;
}> {
  const today = input.today ?? dateOnly(new Date());
  const currentMonth = currentMonthKey(parseDateOnly(today));
  const uniqueMonths = [...new Set([...input.months, currentMonth])];
  const nonBaseCodes = [
    ...new Set(
      input.currencies
        .map((c) => c.code.trim().toUpperCase())
        .filter((code) => code !== input.baseCurrencyCode)
    )
  ];

  // Sync today's Itaú snapshot once upfront before fanning out per-month queries.
  if (input.baseCurrencyCode === "UYU" && nonBaseCodes.length > 0) {
    await syncTodayItauFxRates(today);
  }

  const quoteByKey = new Map<string, StoredFxRate | null>();
  await Promise.all(
    uniqueMonths.flatMap((month) => {
      const targetDate = anchorDateForMonth(month, currentMonth, today);
      return nonBaseCodes.map(async (currencyCode) => {
        const quote = await ensureHistoricalFxRate({
          baseCurrency: currencyCode,
          quoteCurrency: input.baseCurrencyCode,
          targetDate,
          today
        });
        quoteByKey.set(`${month}:${currencyCode}`, quote);
      });
    })
  );

  const getStoredQuote = (currencyCode: string, month: string): StoredFxRate | null => {
    const code = currencyCode.trim().toUpperCase();
    return quoteByKey.get(`${month}:${code}`) ?? quoteByKey.get(`${currentMonth}:${code}`) ?? null;
  };

  const resolveFxRate: FxRateResolver = ({ currencyCode, baseCurrencyCode, month, direction }) => {
    const code = currencyCode.trim().toUpperCase();
    if (code === baseCurrencyCode) return 1;
    const stored = getStoredQuote(code, month);
    if (!stored) return null;
    return effectiveRateForDirection(stored, direction);
  };

  const latestAutoHints: Record<string, ResolvedFxDisplayHint> = {};
  for (const code of nonBaseCodes) {
    const stored = quoteByKey.get(`${currentMonth}:${code}`);
    if (!stored) continue;
    latestAutoHints[code] = {
      currencyCode: code,
      rate: effectiveRateForDirection(stored, "expense"),
      buyRate: stored.buyRate,
      sellRate: stored.sellRate,
      date: stored.rateDate,
      source: stored.source,
      sourceLabel: formatFxSourceLabel(stored.source)
    };
  }

  return { resolveFxRate, getStoredQuote, latestAutoHints };
}

/**
 * Resolves a single auto rate for `/api/fx-rate` and display helpers, preferring
 * Itaú Link for UYU pairs with transparent fallback to Frankfurter.
 */
export async function resolveAutoFxRate(input: {
  base: string;
  quote: string;
  date?: string;
  direction?: FxDirection;
  today?: string;
}): Promise<LatestFxRate> {
  const today = input.today ?? dateOnly(new Date());
  const targetDate = input.date ?? today;
  const direction = input.direction ?? "expense";
  const stored = await ensureHistoricalFxRate({
    baseCurrency: input.base,
    quoteCurrency: input.quote,
    targetDate,
    today
  });
  if (!stored) {
    throw new Error(`Could not resolve FX rate for ${input.base}/${input.quote}.`);
  }
  return {
    base: stored.baseCurrency,
    quote: stored.quoteCurrency,
    rate: effectiveRateForDirection(stored, direction),
    buyRate: stored.buyRate,
    sellRate: stored.sellRate,
    date: stored.rateDate,
    source: stored.source
  };
}
