import type { Migration } from "./types";

const FX_RATES_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS fx_rates (
  rate_date TEXT NOT NULL,
  base_currency TEXT NOT NULL,
  quote_currency TEXT NOT NULL,
  buy_rate REAL,
  sell_rate REAL,
  rate REAL NOT NULL CHECK (rate > 0),
  source TEXT NOT NULL CHECK (source IN ('itau_link', 'itau', 'frankfurter')),
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (rate_date, base_currency, quote_currency, source)
);
CREATE INDEX IF NOT EXISTS fx_rates_pair_date_idx
  ON fx_rates (base_currency, quote_currency, rate_date);
`;

const SWITCH_TO_AUTO_FX_SQL = `
UPDATE commitments SET fx_rate_to_base = NULL WHERE fx_rate_to_base IS NOT NULL;
UPDATE income_items SET fx_rate_to_base = NULL WHERE fx_rate_to_base IS NOT NULL;
UPDATE financial_plans SET fx_rate_to_base = NULL WHERE fx_rate_to_base IS NOT NULL;
UPDATE plan_items SET fx_rate_to_base = NULL WHERE fx_rate_to_base IS NOT NULL;
UPDATE recurring_expenses SET fx_rate_to_base = NULL WHERE fx_rate_to_base IS NOT NULL;
`;

/**
 * Adds persistent daily FX rate history (`fx_rates`) for Itaú Uruguay daily
 * snapshots and Frankfurter historical backfill, and switches existing
 * commitments, incomes, and plans to automatic FX (`fx_rate_to_base = NULL`,
 * with manual override remaining optional on every form).
 */
export const fxRatesHistoryMigration: Migration = {
  version: 12,
  name: "0012_fx_rates_history",
  mode: "transaction",
  source: JSON.stringify({ FX_RATES_TABLE_SQL, SWITCH_TO_AUTO_FX_SQL }),
  up(db) {
    db.exec(FX_RATES_TABLE_SQL);
    db.exec(SWITCH_TO_AUTO_FX_SQL);
  }
};
