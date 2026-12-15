import { getDb } from "./client";
import { migrate } from "./repository";

export type FxRateSource = "itau_link" | "itau" | "frankfurter";

export type StoredFxRate = {
  rateDate: string;
  baseCurrency: string;
  quoteCurrency: string;
  buyRate: number | null;
  sellRate: number | null;
  rate: number;
  source: FxRateSource;
  fetchedAt: string;
};

type FxRateRow = {
  rate_date: string;
  base_currency: string;
  quote_currency: string;
  buy_rate: number | null;
  sell_rate: number | null;
  rate: number;
  source: FxRateSource;
  fetched_at: string;
};

function mapRow(row: FxRateRow): StoredFxRate {
  return {
    rateDate: row.rate_date,
    baseCurrency: row.base_currency,
    quoteCurrency: row.quote_currency,
    buyRate: row.buy_rate,
    sellRate: row.sell_rate,
    rate: row.rate,
    source: row.source,
    fetchedAt: row.fetched_at
  };
}

/** Source preference order: Itaú Link (online payment rate) > Itaú Pizarra > Frankfurter. */
const SOURCE_PRIORITY_SQL = `
  CASE source
    WHEN 'itau_link' THEN 1
    WHEN 'itau' THEN 2
    ELSE 3
  END
`;

export function upsertFxRate(input: {
  rateDate: string;
  baseCurrency: string;
  quoteCurrency: string;
  buyRate?: number | null;
  sellRate?: number | null;
  rate: number;
  source: FxRateSource;
  fetchedAt?: string;
}): void {
  upsertFxRates([input]);
}

export function upsertFxRates(
  inputs: ReadonlyArray<{
    rateDate: string;
    baseCurrency: string;
    quoteCurrency: string;
    buyRate?: number | null;
    sellRate?: number | null;
    rate: number;
    source: FxRateSource;
    fetchedAt?: string;
  }>
): void {
  if (inputs.length === 0) return;
  migrate();
  const db = getDb();
  const stmt = db.prepare(`
    INSERT INTO fx_rates (
      rate_date, base_currency, quote_currency, buy_rate, sell_rate, rate, source, fetched_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(rate_date, base_currency, quote_currency, source)
    DO UPDATE SET
      buy_rate = excluded.buy_rate,
      sell_rate = excluded.sell_rate,
      rate = excluded.rate,
      fetched_at = excluded.fetched_at
  `);
  const now = new Date().toISOString();

  db.exec("BEGIN IMMEDIATE");
  try {
    for (const item of inputs) {
      if (!Number.isFinite(item.rate) || item.rate <= 0) continue;
      stmt.run(
        item.rateDate,
        item.baseCurrency,
        item.quoteCurrency,
        item.buyRate ?? null,
        item.sellRate ?? null,
        item.rate,
        item.source,
        item.fetchedAt ?? now
      );
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function findFxRateOnOrBefore(input: {
  baseCurrency: string;
  quoteCurrency: string;
  date: string;
  sources?: readonly FxRateSource[];
}): StoredFxRate | null {
  migrate();
  const db = getDb();
  if (input.sources && input.sources.length > 0) {
    const placeholders = input.sources.map(() => "?").join(", ");
    const row = db
      .prepare(`
        SELECT rate_date, base_currency, quote_currency, buy_rate, sell_rate, rate, source, fetched_at
        FROM fx_rates
        WHERE base_currency = ? AND quote_currency = ? AND rate_date <= ?
          AND source IN (${placeholders})
        ORDER BY rate_date DESC, ${SOURCE_PRIORITY_SQL} ASC
        LIMIT 1
      `)
      .get(input.baseCurrency, input.quoteCurrency, input.date, ...input.sources) as FxRateRow | undefined;
    return row ? mapRow(row) : null;
  }

  const row = db
    .prepare(`
      SELECT rate_date, base_currency, quote_currency, buy_rate, sell_rate, rate, source, fetched_at
      FROM fx_rates
      WHERE base_currency = ? AND quote_currency = ? AND rate_date <= ?
      ORDER BY rate_date DESC, ${SOURCE_PRIORITY_SQL} ASC
      LIMIT 1
    `)
    .get(input.baseCurrency, input.quoteCurrency, input.date) as FxRateRow | undefined;

  return row ? mapRow(row) : null;
}

export function findNearestFxRate(input: {
  baseCurrency: string;
  quoteCurrency: string;
  date: string;
}): StoredFxRate | null {
  migrate();
  const row = getDb()
    .prepare(`
      SELECT rate_date, base_currency, quote_currency, buy_rate, sell_rate, rate, source, fetched_at
      FROM fx_rates
      WHERE base_currency = ? AND quote_currency = ?
      ORDER BY ABS(julianday(rate_date) - julianday(?)) ASC, ${SOURCE_PRIORITY_SQL} ASC
      LIMIT 1
    `)
    .get(input.baseCurrency, input.quoteCurrency, input.date) as FxRateRow | undefined;

  return row ? mapRow(row) : null;
}

export function latestItauFxSnapshot(): { rateDate: string; fetchedAt: string } | null {
  migrate();
  const row = getDb()
    .prepare(`
      SELECT rate_date, fetched_at
      FROM fx_rates
      WHERE source IN ('itau_link', 'itau')
      ORDER BY rate_date DESC, fetched_at DESC
      LIMIT 1
    `)
    .get() as { rate_date: string; fetched_at: string } | undefined;

  return row ? { rateDate: row.rate_date, fetchedAt: row.fetched_at } : null;
}

export function listStoredFxRates(limit = 60): StoredFxRate[] {
  migrate();
  const rows = getDb()
    .prepare(`
      SELECT rate_date, base_currency, quote_currency, buy_rate, sell_rate, rate, source, fetched_at
      FROM fx_rates
      ORDER BY rate_date DESC, base_currency ASC, ${SOURCE_PRIORITY_SQL} ASC
      LIMIT ?
    `)
    .all(limit) as FxRateRow[];

  return rows.map(mapRow);
}
