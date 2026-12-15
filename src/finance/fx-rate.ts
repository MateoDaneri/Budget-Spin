export type LatestFxRate = {
  base: string;
  quote: string;
  rate: number;
  date: string;
  source: "frankfurter";
};

type FrankfurterRate = {
  date: string;
  base: string;
  quote: string;
  rate: number;
};

const FX_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const FX_CACHE_MAX_ENTRIES = 32;
const FX_FETCH_TIMEOUT_MS = 5_000;
const CURRENCY_CODE_RE = /^[A-Z]{3}$/;

const fxCache = new Map<string, { value: LatestFxRate; expiresAt: number }>();
const inFlight = new Map<string, Promise<LatestFxRate>>();

export function clearFxRateCacheForTests(): void {
  fxCache.clear();
  inFlight.clear();
}

export async function fetchLatestFxRate(base: string, quote: string): Promise<LatestFxRate> {
  if (!CURRENCY_CODE_RE.test(base) || !CURRENCY_CODE_RE.test(quote)) {
    throw new Error(`Invalid currency pair ${base}/${quote}.`);
  }
  const cacheKey = `${base}:${quote}`;
  const now = Date.now();
  const cached = fxCache.get(cacheKey);
  if (cached) {
    if (cached.expiresAt > now) {
      return cached.value;
    }
    fxCache.delete(cacheKey);
  }

  const pending = inFlight.get(cacheKey);
  if (pending) {
    return pending;
  }

  const request = (async (): Promise<LatestFxRate> => {
    const url = new URL(`https://api.frankfurter.dev/v2/rate/${base}/${quote}`);

    const response = await fetch(url, {
      headers: {
        accept: "application/json"
      },
      cache: "no-store",
      signal: AbortSignal.timeout(FX_FETCH_TIMEOUT_MS)
    });

    if (!response.ok) {
      throw new Error(`FX provider returned HTTP ${response.status}.`);
    }

    const payload = (await response.json()) as unknown;
    const rate = parseFrankfurterRate(payload, base, quote);

    if (!Number.isFinite(rate.rate) || rate.rate <= 0) {
      throw new Error(`Invalid FX rate for ${base} to ${quote}.`);
    }

    const value: LatestFxRate = {
      base: rate.base,
      quote: rate.quote,
      rate: rate.rate,
      date: rate.date,
      source: "frankfurter"
    };

    if (fxCache.size >= FX_CACHE_MAX_ENTRIES) {
      const oldestKey = fxCache.keys().next().value;
      if (oldestKey !== undefined) fxCache.delete(oldestKey);
    }
    fxCache.set(cacheKey, { value, expiresAt: Date.now() + FX_CACHE_TTL_MS });
    return value;
  })().finally(() => {
    if (inFlight.get(cacheKey) === request) {
      inFlight.delete(cacheKey);
    }
  });

  inFlight.set(cacheKey, request);
  return request;
}

export function parseFrankfurterRate(payload: unknown, base: string, quote: string): FrankfurterRate {
  if (!payload || typeof payload !== "object") {
    throw new Error("Unexpected FX provider response.");
  }

  const candidate = payload as Partial<FrankfurterRate>;

  if (candidate.base !== base || candidate.quote !== quote || typeof candidate.rate !== "number") {
    throw new Error(`FX rate for ${base} to ${quote} is unavailable.`);
  }

  if (typeof candidate.date !== "string") {
    throw new Error("Unexpected FX provider response.");
  }

  return {
    date: candidate.date,
    base: candidate.base,
    quote: candidate.quote,
    rate: candidate.rate
  };
}
