import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./types";

const STEP_DESCRIPTOR = [
  "data:0010_budget_migrated_bills:v1",
  "1.select_base_currencies",
  "2.scan_active_budgeted_commitments_by_user_for_name_dedup",
  "3.promote_active_migrated_bills_with_amount_and_valid_fx_to_committed"
].join("\n");

function normalizeCommitmentName(name: string): string {
  return name.trim().normalize("NFC").replace(/\s+/g, " ").toLowerCase();
}

function promoteMigratedBillsToCommitted(db: DatabaseSync): void {
  const baseCurrencyRows = db
    .prepare("SELECT code FROM currencies WHERE is_base = 1")
    .all() as Array<{ code: string }>;
  const baseCurrencies = new Set(baseCurrencyRows.map((row) => row.code));

  const candidates = db
    .prepare(`
      SELECT id, user_id, name, currency_code, amount_minor, fx_rate_to_base
      FROM commitments
      WHERE legacy_bill_id IS NOT NULL
        AND is_active = 1
        AND budget_role = 'not_budgeted'
        AND is_card_payment = 0
        AND amount_minor IS NOT NULL
        AND amount_minor > 0
        AND currency_code IS NOT NULL
      ORDER BY user_id, id
    `)
    .all() as Array<{
    id: number;
    user_id: string;
    name: string;
    currency_code: string;
    amount_minor: number;
    fx_rate_to_base: number | null;
  }>;

  if (candidates.length === 0) return;

  const existingBudgetedRows = db
    .prepare(`
      SELECT user_id, name
      FROM commitments
      WHERE is_active = 1
        AND budget_role != 'not_budgeted'
    `)
    .all() as Array<{ user_id: string; name: string }>;

  const budgetedNamesByUser = new Map<string, Set<string>>();
  for (const row of existingBudgetedRows) {
    let names = budgetedNamesByUser.get(row.user_id);
    if (!names) {
      names = new Set<string>();
      budgetedNamesByUser.set(row.user_id, names);
    }
    names.add(normalizeCommitmentName(row.name));
  }

  const promoteStmt = db.prepare(
    "UPDATE commitments SET budget_role = 'committed', updated_at = ? WHERE id = ?"
  );
  const now = new Date().toISOString();

  for (const candidate of candidates) {
    const isBase = baseCurrencies.has(candidate.currency_code);
    const hasValidFx =
      typeof candidate.fx_rate_to_base === "number" &&
      Number.isFinite(candidate.fx_rate_to_base) &&
      candidate.fx_rate_to_base > 0;
    if (!isBase && !hasValidFx) continue;

    const normalized = normalizeCommitmentName(candidate.name);
    let userNames = budgetedNamesByUser.get(candidate.user_id);
    if (!userNames) {
      userNames = new Set<string>();
      budgetedNamesByUser.set(candidate.user_id, userNames);
    }
    if (normalized !== "" && userNames.has(normalized)) continue;

    promoteStmt.run(now, candidate.id);
    if (normalized !== "") userNames.add(normalized);
  }
}

export const budgetMigratedBillsMigration: Migration = {
  version: 10,
  name: "0010_budget_migrated_bills",
  mode: "transaction",
  source: STEP_DESCRIPTOR,
  up(db) {
    promoteMigratedBillsToCommitted(db);
  }
};
