import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/src/auth/session", () => ({
  getCurrentSession: vi.fn()
}));

import { revalidatePath } from "next/cache";
import {
  archiveCommitmentAction,
  createCommitmentFromTransactionAction,
  linkCommitmentPaymentAction,
  restoreCommitmentAction,
  saveCommitmentAction,
  saveCommitmentRuleAction,
  setCommitmentPaidAction,
  unlinkCommitmentPaymentAction,
  updateCommitmentAmountAction
} from "@/src/actions/commitments";
import { setCategoryInlineAction } from "@/src/actions/import-categories";
import {
  deleteContactInlineAction,
  reviewTransactionInlineAction,
  saveContactInlineAction
} from "@/src/actions/transactions";
import { getCurrentSession } from "@/src/auth/session";
import { closeDb, getDb } from "@/src/db/client";
import {
  archiveCommitment,
  createCommitmentFromTransaction,
  getCommitment,
  linkCommitmentPayment,
  listBudgetedCommitments,
  listCommitmentCycles,
  listCommitmentPaymentLinks,
  listCommitmentRules,
  listCommitments,
  saveCommitment,
  saveCommitmentRuleSet,
  setCommitmentPaid,
  unlinkCommitmentPayment,
  updateCommitmentExpectedAmount
} from "@/src/db/commitments";
import { MIGRATIONS } from "@/src/db/migrations";
import { runMigrations } from "@/src/db/migrator";
import {
  LOCAL_USER_ID,
  insertImportedTransaction,
  listCategories,
  listContacts,
  listTransactions,
  migrate,
  reviewImportedTransaction,
  saveContactForTransaction
} from "@/src/db/repository";
import { calculateActualMonth } from "@/src/finance/actual-spending";
import {
  categorySpendFromContributions,
  categorySpendKey,
  commitmentHistory,
  commitmentsForMonth,
  deductCardBilledCommitments,
  detectCardBilledCommitmentIds,
  isStrictSettlementRule,
  matchesObservationalRule,
  matchesStrictRule,
  type CommitmentRule
} from "@/src/finance/commitments";
import { plannedExpenseByCurrency } from "@/src/finance/plan-vs-actual";

let dbPath: string;

function cleanupDb(filePath: string) {
  for (const suffix of ["", "-wal", "-shm"]) {
    fs.rmSync(filePath + suffix, { force: true });
  }
}

beforeEach(() => {
  dbPath = path.join(os.tmpdir(), `commitments-${crypto.randomUUID()}.sqlite`);
  process.env.DATABASE_PATH = dbPath;
  closeDb();
  vi.mocked(getCurrentSession).mockResolvedValue({ userId: LOCAL_USER_ID, username: "mdaneri" });
});

afterEach(() => {
  vi.clearAllMocks();
  closeDb();
  cleanupDb(dbPath);
  delete process.env.DATABASE_PATH;
});

describe("migration 0007_commitments_model backfill", () => {
  it("keeps empty DB seeding intact so seedDefaults populates all default categories", () => {
    migrate();
    const expenseNames = listCategories("expense", true).map((c) => c.name);
    expect(expenseNames).toEqual(["Housing", "Utilities", "Subscriptions", "Transport", "Food", "Health"]);
    const incomeNames = listCategories("income", true).map((c) => c.name);
    expect(incomeNames).toEqual(["Salary", "Freelance", "Investments"]);
  });

  it("backfills bills, payments, profiles, links, and all 4 recurring match_key formats losslessly", () => {
    const db = getDb();
    runMigrations(db, MIGRATIONS.slice(0, 6));
    const ts = "2026-10-05T12:00:00.000Z";

    db.prepare("INSERT INTO currencies (code, name, symbol, minor_unit, is_base) VALUES ('UYU', 'Uruguayan Peso', '$U', 2, 1)").run();
    db.prepare("INSERT INTO currencies (code, name, symbol, minor_unit, is_base) VALUES ('USD', 'US Dollar', 'US$', 2, 0)").run();
    db.prepare("INSERT INTO users (id, email, display_name, username, created_at) VALUES ('local-user', 'legacy@test', 'Legacy', 'legacy', ?)").run(ts);

    const catId = Number(
      db.prepare("INSERT INTO categories (user_id, name, type, is_active, sort_order, created_at) VALUES ('local-user', 'Subscriptions', 'expense', 1, 1, ?)").run(ts).lastInsertRowid
    );

    // Insert 3 bills and delete #2 so sqlite_sequence is 3 while active/archived ids are 1 and 3.
    const bill1 = Number(
      db.prepare("INSERT INTO bills (user_id, name, amount_minor, currency_code, due_day, is_active, created_at, updated_at) VALUES ('local-user', 'Electricity', 350000, 'UYU', 15, 1, ?, ?)").run(ts, ts).lastInsertRowid
    );
    const bill2 = Number(
      db.prepare("INSERT INTO bills (user_id, name, amount_minor, currency_code, due_day, is_active, created_at, updated_at) VALUES ('local-user', 'Deleted Bill', 10000, 'UYU', 1, 1, ?, ?)").run(ts, ts).lastInsertRowid
    );
    const bill3 = Number(
      db.prepare("INSERT INTO bills (user_id, name, amount_minor, currency_code, due_day, is_active, created_at, updated_at) VALUES ('local-user', 'Archived Bill', NULL, NULL, NULL, 0, 'not-a-date', ?)").run(ts).lastInsertRowid
    );
    db.prepare("DELETE FROM bills WHERE id = ?").run(bill2);

    // Bill payments, profile, payment link, and receipt link.
    db.prepare("INSERT INTO bill_payments (bill_id, month, paid_at) VALUES (?, '2026-10', ?)").run(bill1, ts);
    db.prepare("INSERT INTO bill_payments (bill_id, month, paid_at) VALUES (?, '2026-11', ?)").run(bill1, ts);
    const profileId = Number(
      db.prepare("INSERT INTO payment_profiles (user_id, bill_id, name, status, rules_json, is_active, created_at, updated_at) VALUES ('local-user', ?, 'UTE Rule', 'confirmed', ?, 1, ?, ?)").run(
        bill1,
        JSON.stringify([{ kind: "merchant", value: "UTE ELECTRICIDAD", bank: "", currencyCode: "UYU" }]),
        ts,
        ts
      ).lastInsertRowid
    );
    const txn1 = Number(
      db.prepare("INSERT INTO transactions (user_id, txn_date, description, currency_code, amount_minor, message_id, created_at) VALUES ('local-user', '2026-10-15T12:00:00.000Z', 'UTE ELECTRICIDAD', 'UYU', 350000, 'm1', ?)").run(ts).lastInsertRowid
    );
    const txn2 = Number(
      db.prepare("INSERT INTO transactions (user_id, txn_date, description, currency_code, amount_minor, source, message_id, created_at) VALUES ('local-user', '2026-11-15T12:00:00.000Z', 'UTE', 'UYU', 350000, 'itau_receipt', 'receipt:1', ?)").run(ts).lastInsertRowid
    );
    db.prepare("INSERT INTO bill_payment_links (bill_id, month, transaction_id, profile_id, linked_at) VALUES (?, '2026-10', ?, ?, ?)").run(bill1, txn1, profileId, ts);
    db.prepare("INSERT INTO bill_receipt_links (bill_id, month, transaction_id, linked_at) VALUES (?, '2026-11', ?, ?)").run(bill1, txn2, ts);

    // Recurring expenses: all 4 match_key formats + budget_only + empty & >120 char descriptions.
    const insertRe = db.prepare(`
      INSERT INTO recurring_expenses (
        user_id, category_id, group_id, description, currency_code, amount_minor, fx_rate_to_base,
        frequency, is_optional, start_date, end_date, is_active, created_at, updated_at, match_key
      ) VALUES ('local-user', ?, NULL, ?, ?, ?, ?, 'monthly', ?, '2026-01-01', NULL, 1, ?, ?, ?)
    `);
    insertRe.run(catId, "Spotify", "USD", 1299, 40, 0, ts, ts, "merchant:spotify subscr");
    insertRe.run(catId, "Landlord", "UYU", 2500000, null, 0, ts, ts, "transfer-to:4321:UYU");
    insertRe.run(catId, "   ", "UYU", 150000, null, 1, ts, ts, "transfer:UYU:150000");
    insertRe.run(catId, "A".repeat(150), "UYU", 42000, null, 0, ts, ts, "payment:net:with:colon:UYU:42000");
    insertRe.run(catId, "Groceries Budget", "UYU", 800000, null, 1, ts, ts, null);

    // Upgrade via migrate() (runs 0007..0010 + migrateLegacyLocalUser).
    migrate();

    expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

    // Bills preserved their exact IDs and sqlite_sequence was bumped >= 3.
    const commitments = listCommitments(true);
    const migratedBill1 = commitments.find((c) => c.legacyBillId === bill1)!;
    const migratedBill3 = commitments.find((c) => c.legacyBillId === bill3)!;
    expect(migratedBill1.id).toBe(bill1);
    expect(migratedBill1.paymentMode).toBe("manual");
    // Migration 0010 promotes active migrated base-currency bills with amount > 0 to committed.
    expect(migratedBill1.budgetRole).toBe("committed");
    expect(migratedBill1.startDate).toBe("2026-10-05");
    expect(migratedBill1.categoryName).toBe("Other");
    expect(migratedBill1.userId).toBe(LOCAL_USER_ID);

    expect(migratedBill3.id).toBe(bill3);
    expect(migratedBill3.isActive).toBe(false);
    expect(migratedBill3.budgetRole).toBe("not_budgeted");
    expect(migratedBill3.startDate).toBe("1970-01-01");

    // No recurring expense reused deleted bill2's ID!
    expect(commitments.some((c) => c.id === bill2)).toBe(false);
    const recurringCommitments = commitments.filter((c) => c.legacyExpenseId !== null);
    expect(recurringCommitments).toHaveLength(5);
    expect(recurringCommitments.every((c) => c.id > bill3)).toBe(true);

    // Normalized empty & >120 char descriptions.
    expect(recurringCommitments.some((c) => c.name.startsWith("Recurring #"))).toBe(true);
    expect(recurringCommitments.some((c) => c.name === "A".repeat(120))).toBe(true);
    expect(recurringCommitments.find((c) => c.name === "Groceries Budget")?.paymentMode).toBe("budget_only");
    expect(recurringCommitments.find((c) => c.name === "Groceries Budget")?.budgetRole).toBe("optional");

    // Cycles and links migrated with exact provenance.
    const cycles = listCommitmentCycles();
    expect(cycles).toHaveLength(2);
    const links = listCommitmentPaymentLinks();
    expect(links).toHaveLength(2);
    expect(links.find((l) => l.month === "2026-10")).toMatchObject({ linkSource: "profile", transactionId: txn1 });
    expect(links.find((l) => l.month === "2026-11")).toMatchObject({ linkSource: "receipt", ruleId: null, transactionId: txn2 });

    // Synthesized rules for all 4 match_key formats.
    const rules = listCommitmentRules();
    const spotifyRule = rules.find((r) => r.name === "Spotify")!;
    expect(spotifyRule.status).toBe("confirmed");
    expect(spotifyRule.rules).toEqual([{ kind: "merchant_prefix", value: "spotify subscr", bank: "", currencyCode: "USD" }]);

    const landlordRule = rules.find((r) => r.name === "Landlord")!;
    expect(landlordRule.status).toBe("provisional");
    expect(landlordRule.rules).toEqual([{ kind: "transfer", value: "4321", bank: "", currencyCode: "UYU" }]);

    const transferAmtRule = rules.find((r) => r.name.startsWith("Recurring #"))!;
    expect(transferAmtRule.status).toBe("provisional");
    expect(transferAmtRule.rules).toEqual([{ kind: "transfer_amount", value: "", bank: "", currencyCode: "UYU", amountMinor: 150000 }]);

    const billPayRule = rules.find((r) => r.name === "A".repeat(120))!;
    expect(billPayRule.status).toBe("provisional");
    expect(billPayRule.rules).toEqual([{ kind: "bill_payment", value: "net:with:colon", bank: "", currencyCode: "UYU", amountMinor: 42000 }]);
  });
});

describe("commitments domain engine & strict vs observational rules", () => {
  it("distinguishes strict settlement rules from observational rules", () => {
    const strictMerchant: CommitmentRule = { kind: "merchant", value: "NETFLIX.COM", bank: "", currencyCode: "USD" };
    const strictTransfer: CommitmentRule = { kind: "transfer", value: "4321", bank: "Itau", currencyCode: "UYU" };
    const banklessTransfer: CommitmentRule = { kind: "transfer", value: "4321", bank: "", currencyCode: "UYU" };
    const prefixRule: CommitmentRule = { kind: "merchant_prefix", value: "netflix", bank: "", currencyCode: "USD" };
    const billPayRule: CommitmentRule = { kind: "bill_payment", value: "sistarbanc", bank: "", currencyCode: "UYU", amountMinor: 10000 };
    const transferAmtRule: CommitmentRule = { kind: "transfer_amount", value: "", bank: "", currencyCode: "UYU", amountMinor: 10000 };

    expect(isStrictSettlementRule(strictMerchant)).toBe(true);
    expect(isStrictSettlementRule(strictTransfer)).toBe(true);
    expect(isStrictSettlementRule(banklessTransfer)).toBe(false);
    expect(isStrictSettlementRule(prefixRule)).toBe(false);
    expect(isStrictSettlementRule(billPayRule)).toBe(false);
    expect(isStrictSettlementRule(transferAmtRule)).toBe(false);

    migrate();
    insertImportedTransaction({
      txnDate: "2026-11-10T12:00:00.000Z",
      description: "Transfer",
      currencyCode: "UYU",
      amountMinor: 50000,
      kind: "transfer_out",
      counterpartyBank: "Itau",
      counterpartyLast4: "4321",
      source: "itau_email",
      messageId: "t-1"
    });
    const txn = listTransactions()[0];

    expect(matchesStrictRule({ isActive: true, rules: [strictTransfer] }, txn, new Set())).toBe(true);
    expect(matchesStrictRule({ isActive: true, rules: [banklessTransfer] }, txn, new Set())).toBe(false);
    expect(matchesObservationalRule({ isActive: true, rules: [banklessTransfer] }, txn, new Set())).toBe(true);
    expect(matchesStrictRule({ isActive: true, rules: [strictTransfer] }, txn, new Set(["4321"]))).toBe(false);
  });

  it("enforces FX validation, downgrades non-strict rules on automatic->manual, and computes month rows + history", () => {
    migrate();
    const foodCat = listCategories("expense", true).find((c) => c.name === "Food")!;
    const subCat = listCategories("expense", true).find((c) => c.name === "Subscriptions")!;

    // Budgeted USD commitment with non-positive manual FX override must fail, while null (Auto FX) is allowed.
    expect(() =>
      saveCommitment({
        name: "Bad FX",
        paymentMode: "automatic",
        budgetRole: "committed",
        categoryId: subCat.id,
        currencyCode: "USD",
        amountMinor: 1000,
        fxRateToBase: -5,
        startDate: "2026-01-01"
      })
    ).toThrow(/invalid-fx-rate/);

    const autoFxId = saveCommitment({
      name: "Auto FX Sub",
      paymentMode: "automatic",
      budgetRole: "committed",
      categoryId: subCat.id,
      currencyCode: "USD",
      amountMinor: 500,
      fxRateToBase: null,
      startDate: "2026-01-01"
    });
    expect(getCommitment(autoFxId)?.fxRateToBase).toBeNull();
    archiveCommitment(autoFxId);

    // Automatic subscription with merchant_prefix rule.
    const autoId = saveCommitment({
      name: "Streaming",
      paymentMode: "automatic",
      budgetRole: "committed",
      categoryId: subCat.id,
      currencyCode: "USD",
      amountMinor: 1000,
      fxRateToBase: 40,
      startDate: "2026-01-05"
    });
    const autoRuleId = saveCommitmentRuleSet({
      commitmentId: autoId,
      name: "Streaming Prefix",
      status: "confirmed",
      rules: [{ kind: "merchant_prefix", value: "streamco sub", bank: "", currencyCode: "USD" }]
    });

    // Budget-only category envelope.
    const budgetId = saveCommitment({
      name: "Food Envelope",
      paymentMode: "budget_only",
      budgetRole: "optional",
      categoryId: foodCat.id,
      currencyCode: "UYU",
      amountMinor: 100000,
      fxRateToBase: null,
      startDate: "2026-01-01"
    });

    // Manual obligation (not budgeted -> nullable amount allowed).
    const manualId = saveCommitment({
      name: "Card Statement",
      paymentMode: "manual",
      budgetRole: "not_budgeted",
      categoryId: subCat.id,
      currencyCode: null,
      amountMinor: null,
      fxRateToBase: null,
      dueDay: 10,
      startDate: "2026-01-01"
    });

    // listBudgetedCommitments excludes not_budgeted.
    const budgeted = listBudgetedCommitments();
    expect(budgeted.map((b) => b.description).sort()).toEqual(["Food Envelope", "Streaming"]);
    expect(budgeted.find((b) => b.description === "Food Envelope")?.isOptional).toBe(true);

    // Transactions: price hike on Streaming, plus Food purchase & partial refund.
    insertImportedTransaction({
      txnDate: "2026-11-05T12:00:00.000Z",
      description: "STREAMCO *SUB 9981",
      currencyCode: "USD",
      amountMinor: 1200,
      source: "itau_email",
      messageId: "s-1"
    });
    insertImportedTransaction({
      txnDate: "2026-11-06T12:00:00.000Z",
      description: "SUPERMARKET",
      currencyCode: "UYU",
      amountMinor: 80000,
      categoryId: foodCat.id,
      source: "itau_email",
      messageId: "f-1"
    });
    insertImportedTransaction({
      txnDate: "2026-11-07T12:00:00.000Z",
      description: "SUPERMARKET",
      currencyCode: "UYU",
      amountMinor: 20000,
      categoryId: foodCat.id,
      isRefund: true,
      source: "itau_email",
      messageId: "f-2"
    });

    const txns = listTransactions(Number.MAX_SAFE_INTEGER);
    const minorUnits = new Map([["UYU", 2], ["USD", 2]]);
    const actual = calculateActualMonth("2026-11", txns, [], minorUnits);
    const catSpend = categorySpendFromContributions(actual, txns, []);
    expect(catSpend.get(categorySpendKey(foodCat.id, "UYU"))).toBe(60000);

    const rows = commitmentsForMonth({
      month: "2026-11",
      today: "2026-11-15",
      commitments: listCommitments(true),
      cycles: listCommitmentCycles(),
      rules: listCommitmentRules(),
      links: listCommitmentPaymentLinks(),
      transactions: txns,
      ownDestinations: new Set(),
      categorySpendByCurrency: catSpend
    });

    const autoRow = rows.find((r) => r.commitment.id === autoId)!;
    expect(autoRow.status).toBe("price_changed");
    expect(autoRow.observedAmountMinor).toBe(1200);
    expect(autoRow.priceDeltaMinor).toBe(200);

    const budgetRow = rows.find((r) => r.commitment.id === budgetId)!;
    expect(budgetRow.status).toBe("on_track");
    expect(budgetRow.observedAmountMinor).toBe(60000);
    expect(budgetRow.budgetUsedPercent).toBe(60);

    const manualRow = rows.find((r) => r.commitment.id === manualId)!;
    expect(manualRow.status).toBe("overdue"); // dueDay 10 < today 2026-11-15

    // Missed vs expected for automatic in months without charges.
    const decRows = commitmentsForMonth({
      month: "2026-12",
      today: "2026-12-03",
      commitments: listCommitments(true),
      cycles: [],
      rules: listCommitmentRules(),
      links: [],
      transactions: txns,
      ownDestinations: new Set()
    });
    expect(decRows.find((r) => r.commitment.id === autoId)?.status).toBe("expected");
    const decLateRows = commitmentsForMonth({
      month: "2026-12",
      today: "2026-12-10",
      commitments: listCommitments(true),
      cycles: [],
      rules: listCommitmentRules(),
      links: [],
      transactions: txns,
      ownDestinations: new Set()
    });
    expect(decLateRows.find((r) => r.commitment.id === autoId)?.status).toBe("missed");

    // 6-month trailing history.
    const hist = commitmentHistory(getCommitment(autoId)!, "2026-11", 6, {
      cycles: [],
      rules: listCommitmentRules(),
      links: [],
      transactions: txns,
      ownDestinations: new Set()
    });
    expect(hist).toHaveLength(6);
    expect(hist[5]).toEqual({ month: "2026-11", amountMinor: 1200, paid: true, priceDeltaMinor: 200 });

    // Switching automatic -> manual automatically downgrades non-strict merchant_prefix rule to provisional.
    saveCommitment({
      id: autoId,
      name: "Streaming",
      paymentMode: "manual",
      budgetRole: "committed",
      categoryId: subCat.id,
      currencyCode: "USD",
      amountMinor: 1000,
      fxRateToBase: 40,
      startDate: "2026-01-05"
    });
    expect(listCommitmentRules(autoId).find((r) => r.id === autoRuleId)?.status).toBe("provisional");

    // Updating expected amount works cleanly.
    updateCommitmentExpectedAmount(autoId, 1200);
    expect(getCommitment(autoId)?.amountMinor).toBe(1200);

    // Archived manual commitment with a paid cycle stays visible in paid month, hidden in next month.
    setCommitmentPaid(manualId, "2026-11", true);
    archiveCommitment(manualId);
    const novAfterArchive = commitmentsForMonth({
      month: "2026-11",
      today: "2026-11-20",
      commitments: listCommitments(true),
      cycles: listCommitmentCycles(),
      rules: listCommitmentRules(),
      links: listCommitmentPaymentLinks(),
      transactions: txns,
      ownDestinations: new Set()
    });
    expect(novAfterArchive.some((r) => r.commitment.id === manualId && r.status === "paid")).toBe(true);
    const decAfterArchive = commitmentsForMonth({
      month: "2026-12",
      today: "2026-12-01",
      commitments: listCommitments(true),
      cycles: listCommitmentCycles(),
      rules: listCommitmentRules(),
      links: listCommitmentPaymentLinks(),
      transactions: txns,
      ownDestinations: new Set()
    });
    expect(decAfterArchive.some((r) => r.commitment.id === manualId)).toBe(false);
  });

  it("enforces strict linking, cross-commitment ambiguity rejection, and createCommitmentFromTransaction guards", () => {
    migrate();
    const cat = listCategories("expense", true)[0];

    const c1 = saveCommitment({
      name: "Bill A",
      paymentMode: "manual",
      budgetRole: "not_budgeted",
      categoryId: cat.id,
      currencyCode: "UYU",
      amountMinor: 10000,
      fxRateToBase: null,
      startDate: "2026-01-01"
    });
    const c2 = saveCommitment({
      name: "Bill B",
      paymentMode: "manual",
      budgetRole: "not_budgeted",
      categoryId: cat.id,
      currencyCode: "UYU",
      amountMinor: 10000,
      fxRateToBase: null,
      startDate: "2026-01-01"
    });

    const r1 = saveCommitmentRuleSet({
      commitmentId: c1,
      name: "Rule A",
      status: "confirmed",
      rules: [{ kind: "merchant", value: "SHARED VENDOR", bank: "", currencyCode: "UYU" }]
    });
    // Provisional rule on c2 still causes ambiguity and blocks strict settlement!
    saveCommitmentRuleSet({
      commitmentId: c2,
      name: "Rule B",
      status: "provisional",
      rules: [{ kind: "merchant", value: "SHARED VENDOR", bank: "", currencyCode: "UYU" }]
    });

    insertImportedTransaction({
      txnDate: "2026-11-12T12:00:00.000Z",
      description: "SHARED VENDOR",
      currencyCode: "UYU",
      amountMinor: 10000,
      source: "itau_email",
      messageId: "amb-1"
    });
    const txn = listTransactions()[0];

    expect(() =>
      linkCommitmentPayment({ commitmentId: c1, ruleId: r1, transactionId: txn.id, month: "2026-11" })
    ).toThrow(/payment-link-conflict/);

    // Archive c2 so c1 is unambiguous, mark paid earlier, then link -> preserves earlier paid_at.
    archiveCommitment(c2);
    setCommitmentPaid(c1, "2026-11", true);
    const earlierPaidAt = listCommitmentCycles("2026-11")[0].paidAt;
    linkCommitmentPayment({ commitmentId: c1, ruleId: r1, transactionId: txn.id, month: "2026-11" });
    expect(listCommitmentCycles("2026-11")[0].paidAt).toBe(earlierPaidAt);
    expect(listCommitmentPaymentLinks()).toHaveLength(1);

    unlinkCommitmentPayment(c1, "2026-11");
    expect(listCommitmentPaymentLinks()).toEqual([]);
    expect(listCommitmentCycles("2026-11")).toHaveLength(1);

    // createCommitmentFromTransaction rejects discarded, refund, transfer_in, and own-account transfers.
    insertImportedTransaction({
      txnDate: "2026-11-13T12:00:00.000Z",
      description: "OWN TRANSFER",
      currencyCode: "UYU",
      amountMinor: 50000,
      kind: "transfer_out",
      counterpartyBank: "Itau",
      counterpartyLast4: "9999",
      source: "itau_email",
      messageId: "own-1"
    });
    const ownTxn = listTransactions().find((t) => t.messageId === "own-1")!;
    saveContactForTransaction(ownTxn.id, "My Savings", true);
    expect(() =>
      createCommitmentFromTransaction({
        transactionId: ownTxn.id,
        name: "Savings",
        paymentMode: "manual",
        budgetRole: "not_budgeted",
        categoryId: cat.id
      })
    ).toThrow(/transaction-not-trackable/);

    reviewImportedTransaction(txn.id, "discarded");
    expect(() =>
      createCommitmentFromTransaction({
        transactionId: txn.id,
        name: "Discarded",
        paymentMode: "automatic",
        budgetRole: "committed",
        categoryId: cat.id
      })
    ).toThrow(/transaction-not-trackable/);
  });
});

describe("Phase A Server Actions (auth guard & structured results)", () => {
  it("returns unauthorized without writing when session is missing", async () => {
    migrate();
    const cat = listCategories("expense", true)[0];
    vi.mocked(getCurrentSession).mockResolvedValue(null);

    expect(
      await saveCommitmentAction({
        name: "Test",
        paymentMode: "manual",
        budgetRole: "not_budgeted",
        categoryId: cat.id,
        currencyCode: "UYU",
        amountMinor: 1000
      })
    ).toEqual({ ok: false, errorCode: "unauthorized" });
    expect(await archiveCommitmentAction(1)).toEqual({ ok: false, errorCode: "unauthorized" });
    expect(await restoreCommitmentAction(1)).toEqual({ ok: false, errorCode: "unauthorized" });
    expect(await setCommitmentPaidAction({ commitmentId: 1, month: "2026-11", paid: true })).toEqual({
      ok: false,
      errorCode: "unauthorized"
    });
    expect(
      await linkCommitmentPaymentAction({ commitmentId: 1, ruleId: 1, transactionId: 1, month: "2026-11" })
    ).toEqual({ ok: false, errorCode: "unauthorized" });
    expect(await unlinkCommitmentPaymentAction({ commitmentId: 1, month: "2026-11" })).toEqual({
      ok: false,
      errorCode: "unauthorized"
    });
    expect(
      await saveCommitmentRuleAction({
        commitmentId: 1,
        name: "R",
        status: "confirmed",
        rules: [{ kind: "merchant", value: "ABC", bank: "", currencyCode: "UYU" }]
      })
    ).toEqual({ ok: false, errorCode: "unauthorized" });
    expect(await updateCommitmentAmountAction({ commitmentId: 1, amountMinor: 1000 })).toEqual({
      ok: false,
      errorCode: "unauthorized"
    });
    expect(
      await createCommitmentFromTransactionAction({
        transactionId: 1,
        name: "X",
        paymentMode: "automatic",
        budgetRole: "committed",
        categoryId: cat.id
      })
    ).toEqual({ ok: false, errorCode: "unauthorized" });
    expect(await reviewTransactionInlineAction({ id: 1, decision: "discarded" })).toEqual({
      ok: false,
      errorCode: "unauthorized"
    });
    expect(await saveContactInlineAction({ transactionId: 1, name: "Alice", isOwn: false })).toEqual({
      ok: false,
      errorCode: "unauthorized"
    });
    expect(await deleteContactInlineAction({ contactId: 1 })).toEqual({ ok: false, errorCode: "unauthorized" });
    expect(await setCategoryInlineAction({ source: "transaction", id: 1, categoryId: cat.id })).toEqual({
      ok: false,
      errorCode: "unauthorized"
    });

    expect(listCommitments(true)).toEqual([]);
  });

  it("executes commitment and inline activity actions cleanly with path revalidation", async () => {
    migrate();
    const cat = listCategories("expense", true)[0];

    const created = await saveCommitmentAction({
      name: "Internet",
      paymentMode: "manual",
      budgetRole: "committed",
      categoryId: cat.id,
      currencyCode: "UYU",
      amountRaw: "1990.50",
      dueDay: 12,
      startDate: "2026-01-01"
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(getCommitment(created.data.id)?.amountMinor).toBe(199050);
    expect(revalidatePath).toHaveBeenCalledWith("/commitments");

    insertImportedTransaction({
      txnDate: "2026-11-09T12:00:00.000Z",
      description: "CAFE CENTRO",
      currencyCode: "UYU",
      amountMinor: 45000,
      kind: "purchase",
      source: "itau_email",
      messageId: "act-purchase-1"
    });
    insertImportedTransaction({
      txnDate: "2026-11-10T12:00:00.000Z",
      description: "ANTEL FIBRA",
      currencyCode: "UYU",
      amountMinor: 199050,
      kind: "transfer_out",
      counterpartyBank: "BROU",
      counterpartyLast4: "5555",
      source: "itau_email",
      messageId: "act-1"
    });
    const allTxns = listTransactions();
    const purchaseTxn = allTxns.find((t) => t.kind === "purchase")!;
    const transferTxn = allTxns.find((t) => t.kind === "transfer_out")!;

    expect(await setCategoryInlineAction({ source: "transaction", id: purchaseTxn.id, categoryId: cat.id })).toEqual({
      ok: true
    });
    expect(await saveContactInlineAction({ transactionId: transferTxn.id, name: "Antel", isOwn: false })).toEqual({ ok: true });
    const contact = listContacts().find((c) => c.last4 === "5555")!;
    expect(contact.name).toBe("Antel");

    expect(await deleteContactInlineAction({ contactId: contact.id })).toEqual({ ok: true });
    expect(listContacts().some((c) => c.id === contact.id)).toBe(false);

    expect(await reviewTransactionInlineAction({ id: transferTxn.id, decision: "discarded" })).toEqual({ ok: true });
    expect(listTransactions().find((t) => t.id === transferTxn.id)?.status).toBe("discarded");
  });
});

describe("credit card payment commitment & deduplication", () => {
  it("persists isCardPayment on manual commitments and clears it when switching away from manual", () => {
    migrate();
    const cat = listCategories("expense", true)[0];

    const id = saveCommitment({
      name: "Pago de tarjeta",
      paymentMode: "manual",
      budgetRole: "committed",
      categoryId: cat.id,
      currencyCode: "UYU",
      amountMinor: 3_000_000,
      fxRateToBase: null,
      dueDay: 10,
      startDate: "2026-01-01",
      isCardPayment: true
    });
    expect(getCommitment(id)?.isCardPayment).toBe(true);

    saveCommitment({
      id,
      name: "Pago de tarjeta",
      paymentMode: "automatic",
      budgetRole: "committed",
      categoryId: cat.id,
      currencyCode: "UYU",
      amountMinor: 3_000_000,
      fxRateToBase: null,
      startDate: "2026-01-01",
      isCardPayment: true
    });
    expect(getCommitment(id)?.isCardPayment).toBe(false);
  });

  it("detects credit-card billed auto subscriptions from latest transaction history and prevents double-counting per currency", () => {
    migrate();
    const cat = listCategories("expense", true)[0];

    const cardId = saveCommitment({
      name: "Pago de tarjeta",
      paymentMode: "manual",
      budgetRole: "committed",
      categoryId: cat.id,
      currencyCode: "UYU",
      amountMinor: 3_000_000, // $30,000.00 UYU
      fxRateToBase: null,
      dueDay: 10,
      startDate: "2026-01-01",
      isCardPayment: true
    });
    const creditSubUyu = saveCommitment({
      name: "Gym Visa",
      paymentMode: "automatic",
      budgetRole: "committed",
      categoryId: cat.id,
      currencyCode: "UYU",
      amountMinor: 250_000, // $2,500.00 UYU on credit
      fxRateToBase: null,
      startDate: "2026-01-01"
    });
    const debitSubUyu = saveCommitment({
      name: "Debit Service",
      paymentMode: "automatic",
      budgetRole: "committed",
      categoryId: cat.id,
      currencyCode: "UYU",
      amountMinor: 390_000, // $3,900.00 UYU on debit
      fxRateToBase: null,
      startDate: "2026-01-01"
    });
    const creditSubUsd = saveCommitment({
      name: "Cloud USD",
      paymentMode: "automatic",
      budgetRole: "committed",
      categoryId: cat.id,
      currencyCode: "USD",
      amountMinor: 10_000, // USD 100.00 on credit
      fxRateToBase: 40,
      startDate: "2026-01-01"
    });

    saveCommitmentRuleSet({
      commitmentId: creditSubUyu,
      name: "Gym",
      status: "confirmed",
      rules: [{ kind: "merchant", value: "GYM CLUB", bank: "", currencyCode: "UYU" }]
    });
    saveCommitmentRuleSet({
      commitmentId: debitSubUyu,
      name: "Debit",
      status: "confirmed",
      rules: [{ kind: "merchant", value: "DEBIT SVC", bank: "", currencyCode: "UYU" }]
    });
    saveCommitmentRuleSet({
      commitmentId: creditSubUsd,
      name: "Cloud",
      status: "confirmed",
      rules: [{ kind: "merchant", value: "CLOUD INC", bank: "", currencyCode: "USD" }]
    });

    insertImportedTransaction({
      txnDate: "2026-10-05T12:00:00.000Z",
      description: "GYM CLUB",
      currencyCode: "UYU",
      amountMinor: 250_000,
      kind: "purchase",
      paymentMethod: "debit",
      source: "itau_email",
      messageId: "card-dedup-1"
    });
    // Latest charge for GYM CLUB moved to credit card:
    insertImportedTransaction({
      txnDate: "2026-11-05T12:00:00.000Z",
      description: "GYM CLUB",
      currencyCode: "UYU",
      amountMinor: 250_000,
      kind: "purchase",
      paymentMethod: "credit",
      source: "itau_email",
      messageId: "card-dedup-2"
    });
    insertImportedTransaction({
      txnDate: "2026-11-06T12:00:00.000Z",
      description: "DEBIT SVC",
      currencyCode: "UYU",
      amountMinor: 390_000,
      kind: "purchase",
      paymentMethod: "debit",
      source: "itau_email",
      messageId: "card-dedup-3"
    });
    insertImportedTransaction({
      txnDate: "2026-11-07T12:00:00.000Z",
      description: "CLOUD INC",
      currencyCode: "USD",
      amountMinor: 10_000,
      kind: "purchase",
      paymentMethod: "credit",
      source: "itau_email",
      messageId: "card-dedup-4"
    });

    const commitments = listCommitments(true);
    const rules = listCommitmentRules();
    const txns = listTransactions(Number.MAX_SAFE_INTEGER);
    const own = new Set<string>();

    const cardBilledIds = detectCardBilledCommitmentIds({ commitments, rules, transactions: txns, ownDestinations: own });
    expect(cardBilledIds.has(creditSubUyu)).toBe(true);
    expect(cardBilledIds.has(creditSubUsd)).toBe(true);
    expect(cardBilledIds.has(debitSubUyu)).toBe(false);

    const { adjusted, deductions } = deductCardBilledCommitments({
      month: "2026-11",
      budgetedCommitments: listBudgetedCommitments(),
      cardBilledIds
    });

    expect(deductions.get(cardId)).toEqual({
      grossMinor: 3_000_000,
      deductedMinor: 250_000,
      netMinor: 2_750_000,
      coveredItems: [{ id: creditSubUyu, name: "Gym Visa", amountMinor: 250_000 }]
    });

    // UYU planned = $30,000 card ceiling (including $2,500 Gym Visa) + $3,900 Debit Service = $33,900 (no double counting!)
    // USD planned = USD 100.00 untouched because card obligation is in UYU.
    expect(plannedExpenseByCurrency("2026-11", adjusted)).toEqual([
      { currency: "USD", amountMinor: 10_000 },
      { currency: "UYU", amountMinor: 3_390_000 }
    ]);

    // When credit-card auto subs exceed the card estimate, net added is 0 (total stays at the subs sum).
    saveCommitment({
      id: cardId,
      name: "Pago de tarjeta",
      paymentMode: "manual",
      budgetRole: "committed",
      categoryId: cat.id,
      currencyCode: "UYU",
      amountMinor: 100_000,
      fxRateToBase: null,
      dueDay: 10,
      startDate: "2026-01-01",
      isCardPayment: true
    });
    const overCovered = deductCardBilledCommitments({
      month: "2026-11",
      budgetedCommitments: listBudgetedCommitments(),
      cardBilledIds
    });
    expect(overCovered.deductions.get(cardId)?.netMinor).toBe(0);
    expect(plannedExpenseByCurrency("2026-11", overCovered.adjusted)).toEqual([
      { currency: "USD", amountMinor: 10_000 },
      { currency: "UYU", amountMinor: 640_000 } // 250k credit sub + 390k debit sub
    ]);
  });

  it("auto-marks card payment obligations paid when an Itaú card payment notice arrives for the month", () => {
    migrate();
    const cat = listCategories("expense", true)[0];
    const cardId = saveCommitment({
      name: "Pago de tarjeta",
      paymentMode: "manual",
      budgetRole: "committed",
      categoryId: cat.id,
      currencyCode: "UYU",
      amountMinor: 3_000_000,
      fxRateToBase: null,
      dueDay: 10,
      startDate: "2026-01-01",
      isCardPayment: true
    });

    const rows = commitmentsForMonth({
      month: "2026-11",
      today: "2026-11-15",
      commitments: listCommitments(true),
      cycles: listCommitmentCycles(),
      rules: listCommitmentRules(),
      links: listCommitmentPaymentLinks(),
      transactions: [],
      ownDestinations: new Set(),
      cardPaidDates: ["2026-11-08T14:20:00.000Z"]
    });
    const cardRow = rows.find((r) => r.commitment.id === cardId)!;
    expect(cardRow.status).toBe("paid");
    expect(cardRow.paidAt).toBe("2026-11-08T14:20:00.000Z");
    expect(cardRow.cardPaymentNoticeDate).toBe("2026-11-08T14:20:00.000Z");

    const hist = commitmentHistory(cardRow.commitment, "2026-11", 2, {
      cycles: [],
      rules: [],
      links: [],
      transactions: [],
      ownDestinations: new Set(),
      cardPaidMonths: new Set(["2026-11"])
    });
    expect(hist.find((h) => h.month === "2026-11")?.paid).toBe(true);
    expect(hist.find((h) => h.month === "2026-10")?.paid).toBe(false);
  });
});
