import { baselineTables } from "./0001_baseline_tables";
import { legacyColumnConvergence } from "./0002_legacy_column_convergence";
import { paymentMethodBackfill } from "./0003_payment_method_backfill";
import { paymentProfilesMigration } from "./0004_payment_profiles";
import { confirmPendingTransactionsMigration } from "./0005_confirm_pending_transactions";
import { receiptLinksMigration } from "./0006_receipt_links";
import { commitmentsModelMigration } from "./0007_commitments_model";
import { cardPaymentCommitmentMigration } from "./0008_card_payment_commitment";
import { mergeExpenseGroupsIntoCategoriesMigration } from "./0009_merge_expense_groups_into_categories";
import { budgetMigratedBillsMigration } from "./0010_budget_migrated_bills";
import { splitwiseSettlementLinksMigration } from "./0011_splitwise_settlement_links";
import { fxRatesHistoryMigration } from "./0012_fx_rates_history";
import type { Migration } from "./types";

/**
 * The ordered migration registry. Append only: a new schema change is a new
 * module with the next version; a released entry is never edited, reordered or
 * removed (its checksum is verified on every start).
 */
export const MIGRATIONS: readonly Migration[] = [
  baselineTables,
  legacyColumnConvergence,
  paymentMethodBackfill,
  paymentProfilesMigration,
  confirmPendingTransactionsMigration,
  receiptLinksMigration,
  commitmentsModelMigration,
  cardPaymentCommitmentMigration,
  mergeExpenseGroupsIntoCategoriesMigration,
  budgetMigratedBillsMigration,
  splitwiseSettlementLinksMigration,
  fxRatesHistoryMigration
];

export type { Migration } from "./types";
