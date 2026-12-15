export type LatestFxRate = {
  base: string;
  quote: string;
  rate: number;
  date: string;
  source: "frankfurter" | "itau_link" | "itau";
  buyRate?: number | null;
  sellRate?: number | null;
};

export type ItauQuote = {
  rateDate: string;
  baseCurrency: string;
  quoteCurrency: "UYU";
  buyRate: number;
  sellRate: number;
  rate: number;
  source: "itau_link" | "itau";
};

type FrankfurterRate = {
  date: string;
  base: string;
  quote: string;
  rate: number;
};

const FX_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const ITAU_CACHE_TTL_MS = 2 * 60 * 60 * 1000;
const FX_CACHE_MAX_ENTRIES = 64;
const FX_FETCH_TIMEOUT_MS = 5_000;
const ITAU_MAX_XML_BYTES = 16_384;
const CURRENCY_CODE_RE = /^[A-Z]{3}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const ITAU_COTIZ_URL = "https://www.itau.com.uy/inst/aci/cotiz.xml";

const ITAU_CODE_MAP: Readonly<Record<string, { baseCurrency: string; source: "itau_link" | "itau" }>> = {
  LINK: { baseCurrency: "USD", source: "itau_link" },
  "US.D": { baseCurrency: "USD", source: "itau" },
  EUR: { baseCurrency: "EUR", source: "itau" },
  CRUZ: { baseCurrency: "BRL", source: "itau" }
};

const fxCache = new Map<string, { value: LatestFxRate; expiresAt: number }>();
const inFlight = new Map<string, Promise<LatestFxRate>>();

let itauCache: { value: ItauQuote[]; expiresAt: number } | null = null;
let itauInFlight: Promise<ItauQuote[]> | null = null;

export function clearFxRateCacheForTests(): void {
  fxCache.clear();
  inFlight.clear();
  itauCache = null;
  itauInFlight = null;
}

function parseItauDecimal(raw: string): number | null {
  const normalized = raw.trim().replace(",", ".");
  const parts = normalized.split(".");
  if (parts.length > 2 || !/^\d{1,6}$/.test(parts[0])) {
    return null;
  }
  if (parts.length === 2 && !/^\d{1,6}$/.test(parts[1])) {
    return null;
  }
  const parsed = Number(normalized);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function isValidCalendarDate(isoDate: string): boolean {
  if (!ISO_DATE_RE.test(isoDate)) return false;
  const parsed = new Date(`${isoDate}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === isoDate;
}

/**
 * Parses Itaú Uruguay's public `cotiz.xml` feed without an XML parser (zero
 * entity expansion / XXE surface, strict size and numeric bounds).
 *
 * Maps:
 *   - `LINK` -> `USD/UYU` (`itau_link`, online payment rate)
 *   - `US.D` -> `USD/UYU` (`itau`, pizarra rate)
 *   - `EUR`  -> `EUR/UYU` (`itau`)
 *   - `CRUZ` -> `BRL/UYU` (`itau`)
 *
 * Intentionally skips `ARGP` (10x physical banknote spread vs card/interbank ARS)
 * and `URGI` (Unidad Indexada, not an ISO currency).
 */
export function parseItauUruguayXml(xml: string): ItauQuote[] {
  if (typeof xml !== "string" || xml.length === 0 || xml.length > ITAU_MAX_XML_BYTES) {
    throw new Error("Unexpected Itaú FX XML payload size.");
  }

  const fechaMatch = /<fecha>\s*(\d{4})(\d{2})(\d{2})\d{6}\s*<\/fecha>/i.exec(xml);
  if (!fechaMatch) {
    throw new Error("Missing or invalid <fecha> in Itaú FX XML.");
  }
  const rateDate = `${fechaMatch[1]}-${fechaMatch[2]}-${fechaMatch[3]}`;
  if (!isValidCalendarDate(rateDate)) {
    throw new Error("Invalid calendar date in Itaú FX XML.");
  }

  const quotes: ItauQuote[] = [];
  const blockRe = /<cotizacion>([\s\S]{1,300}?)<\/cotizacion>/gi;
  let match: RegExpExecArray | null;

  while ((match = blockRe.exec(xml)) !== null) {
    const block = match[1];
    const monedaMatch = /<moneda>\s*([^<]{1,16})\s*<\/moneda>/i.exec(block);
    const compraMatch = /<compra>\s*([^<]{1,20})\s*<\/compra>/i.exec(block);
    const ventaMatch = /<venta>\s*([^<]{1,20})\s*<\/venta>/i.exec(block);
    if (!monedaMatch || !compraMatch || !ventaMatch) continue;

    const code = monedaMatch[1].trim().toUpperCase();
    if (!Object.hasOwn(ITAU_CODE_MAP, code)) continue;
    const mapped = ITAU_CODE_MAP[code];

    const buyRate = parseItauDecimal(compraMatch[1]);
    const sellRate = parseItauDecimal(ventaMatch[1]);
    if (buyRate === null || sellRate === null) continue;

    quotes.push({
      rateDate,
      baseCurrency: mapped.baseCurrency,
      quoteCurrency: "UYU",
      buyRate,
      sellRate,
      rate: sellRate,
      source: mapped.source
    });
  }

  if (quotes.length === 0) {
    throw new Error("No recognized FX quotes in Itaú XML.");
  }

  return quotes;
}

export async function fetchItauUruguayRates(): Promise<ItauQuote[]> {
  const now = Date.now();
  if (itauCache) {
    if (itauCache.expiresAt > now) {
      return itauCache.value;
    }
    itauCache = null;
  }

  if (itauInFlight) {
    return itauInFlight;
  }

  const request = (async (): Promise<ItauQuote[]> => {
    const response = await fetch(ITAU_COTIZ_URL, {
      headers: { accept: "application/xml, text/xml" },
      cache: "no-store",
      signal: AbortSignal.timeout(FX_FETCH_TIMEOUT_MS)
    });

    if (!response.ok) {
      throw new Error(`Itaú FX feed returned HTTP ${response.status}.`);
    }

    const xml = await response.text();
    const quotes = parseItauUruguayXml(xml);
    itauCache = { value: quotes, expiresAt: Date.now() + ITAU_CACHE_TTL_MS };
    return quotes;
  })().finally(() => {
    if (itauInFlight === request) {
      itauInFlight = null;
    }
  });

  itauInFlight = request;
  return request;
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

export async function fetchHistoricalFxRate(base: string, quote: string, date: string): Promise<LatestFxRate> {
  if (!CURRENCY_CODE_RE.test(base) || !CURRENCY_CODE_RE.test(quote)) {
    throw new Error(`Invalid currency pair ${base}/${quote}.`);
  }
  if (!isValidCalendarDate(date)) {
    throw new Error(`Invalid FX date ${date}.`);
  }

  const cacheKey = `${base}:${quote}:${date}`;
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
    url.searchParams.set("date", date);

    const response = await fetch(url, {
      headers: {
        accept: "application/json"
      },
      cache: "no-store",
      signal: AbortSignal.timeout(FX_FETCH_TIMEOUT_MS)
    });

    if (!response.ok) {
      throw new Error(`Historical FX provider returned HTTP ${response.status}.`);
    }

    const payload = (await response.json()) as unknown;
    const rate = parseFrankfurterRate(payload, base, quote);

    if (!Number.isFinite(rate.rate) || rate.rate <= 0) {
      throw new Error(`Invalid historical FX rate for ${base} to ${quote} on ${date}.`);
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
