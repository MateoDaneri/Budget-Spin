import {
  CommitmentsWorkspace,
  type CommitmentsTab,
  type CommitmentWorkspaceItem,
  type SerializedVisaStatement
} from "@/app/commitments/CommitmentsWorkspace";
import { formErrorMessage } from "@/src/actions/error-codes";
import {
  listBudgetedCommitments,
  listCommitmentCycles,
  listCommitmentPaymentLinks,
  listCommitmentRules,
  listCommitments
} from "@/src/db/commitments";
import {
  getBaseCurrency,
  latestCardStatementRun,
  latestReceiptIngestRun,
  listCardPayments,
  listCardStatements,
  listCategories,
  listContacts,
  listCurrencies,
  listTransactions
} from "@/src/db/repository";
import { calculateActualMonth } from "@/src/finance/actual-spending";
import {
  categorySpendFromContributions,
  commitmentHistory,
  commitmentsForMonth,
  deductCardBilledCommitments,
  detectCardBilledCommitmentIds
} from "@/src/finance/commitments";
import { addMonths, currentMonthKey, dateOnly, formatMonthLabel, trailingMonths } from "@/src/finance/dates";
import { resolveMonthFxLookup } from "@/src/finance/fx-resolver";
import { formatMoney } from "@/src/finance/money";
import { listPairConfirmations, listPairExclusions, listSettlementLinks, listSplitwiseImports } from "@/src/splitwise/store";

export const dynamic = "force-dynamic";

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const VALID_TABS: ReadonlySet<string> = new Set(["all", "due", "auto", "budgets"]);

const RECEIPT_RUN_ALERTS: Record<string, string> = {
  "Some receipts conflicted with existing imports.":
    "Some receipts conflicted with existing imports. Review recent transactions.",
  "Some receipts could not be read.":
    "Some PDF receipts could not be read. Check the local receipt sync logs.",
  "Some receipts could not be linked to a bill.":
    "Some imported receipts could not be linked to a commitment. Review obligations and transactions."
};

type Props = {
  searchParams?:
    | { month?: string; tab?: string; id?: string; error?: string; q?: string }
    | Promise<{ month?: string; tab?: string; id?: string; error?: string; q?: string }>;
};

export default async function CommitmentsPage({ searchParams }: Props) {
  const params = searchParams ? await searchParams : {};
  const month = params.month && MONTH_RE.test(params.month) ? params.month : currentMonthKey();
  const initialTab: CommitmentsTab =
    params.tab && VALID_TABS.has(params.tab) ? (params.tab as CommitmentsTab) : "all";
  const parsedId = params.id && /^\d+$/.test(params.id) ? Number(params.id) : null;
  const initialQuery = typeof params.q === "string" ? params.q.trim().slice(0, 80) : "";
  const errorBanner = formErrorMessage(params.error);

  const currencies = listCurrencies();
  const baseCurrency = getBaseCurrency();
  const categories = listCategories("expense", true).map((c) => ({ id: c.id, name: c.name }));
  const transactions = listTransactions(Number.MAX_SAFE_INTEGER);
  const shared = listSplitwiseImports(Number.MAX_SAFE_INTEGER).expenses;
  const exclusions = listPairExclusions();
  const confirmations = listPairConfirmations();
  const minorUnits = new Map(currencies.map((c) => [c.code, c.minorUnit]));
  const ownDestinations = new Set(listContacts().filter((c) => c.isOwn).map((c) => c.last4));
  const settlementTransferIds = new Set(listSettlementLinks().map((l) => l.bankId));
  const transferGuards = { ownDestinations, settlementTransferIds };

  const commitments = listCommitments(true);
  const cycles = listCommitmentCycles();
  const rules = listCommitmentRules();
  const links = listCommitmentPaymentLinks();
  const linkedTransferIds = new Set(links.map((l) => l.transactionId));

  // Compute category spend for the 6-month trailing window so budget_only sparkbars & current month reconcile 1:1.
  const windowMonths = trailingMonths(month, 6);
  const categorySpendByMonth = new Map<string, Map<string, number>>();
  for (const m of windowMonths) {
    const actual = calculateActualMonth(m, transactions, shared, minorUnits, exclusions, confirmations, linkedTransferIds, transferGuards);
    categorySpendByMonth.set(m, categorySpendFromContributions(actual, transactions, shared));
  }

  const cardPaidDates = listCardPayments(month);
  const cardPaidMonths = new Set(windowMonths.filter((m) => listCardPayments(m).length > 0));
  const cardBilledIds = detectCardBilledCommitmentIds({
    commitments,
    rules,
    transactions,
    ownDestinations
  });
  const { deductions } = deductCardBilledCommitments({
    month,
    budgetedCommitments: listBudgetedCommitments(),
    cardBilledIds
  });

  const today = dateOnly(new Date());
  const fxLookup = await resolveMonthFxLookup({
    months: [month],
    currencies,
    baseCurrencyCode: baseCurrency.code,
    today
  });

  const rows = commitmentsForMonth({
    month,
    today,
    commitments,
    cycles,
    rules,
    links,
    transactions,
    ownDestinations,
    categorySpendByCurrency: categorySpendByMonth.get(month),
    cardPaidDates
  });

  const items: CommitmentWorkspaceItem[] = rows.map((row) => ({
    row,
    rules: rules.filter((r) => r.commitmentId === row.commitment.id),
    history: commitmentHistory(row.commitment, month, 6, {
      cycles,
      rules,
      links,
      transactions,
      ownDestinations,
      categorySpendByMonth,
      cardPaidMonths
    }),
    cardDeduction: deductions.get(row.commitment.id) ?? null
  }));

  const uyu = currencies.find((c) => c.code === "UYU");
  const usd = currencies.find((c) => c.code === "USD");
  const visaStatements: SerializedVisaStatement[] = listCardStatements()
    .filter((s) => s.dueDate.startsWith(month))
    .map((s) => ({
      key: `${s.issuedOn}:${s.dueDate}:${s.totalUyuMinor}:${s.totalUsdMinor}`,
      issuedOn: s.issuedOn,
      dueDate: s.dueDate,
      uyuFormatted: s.totalUyuMinor !== null && uyu ? formatMoney(s.totalUyuMinor, uyu) : null,
      usdFormatted: s.totalUsdMinor !== null && usd ? formatMoney(s.totalUsdMinor, usd) : null
    }));

  const cardPaidOn = cardPaidDates.map((paidAt) => paidAt.slice(0, 10));
  const receiptRun = latestReceiptIngestRun();
  const receiptRunAlert =
    receiptRun?.status === "error"
      ? receiptRun.error && Object.hasOwn(RECEIPT_RUN_ALERTS, receiptRun.error)
        ? RECEIPT_RUN_ALERTS[receiptRun.error]
        : "Receipt synchronization reported an error. Review commitments and transactions."
      : null;

  const statementRun = latestCardStatementRun();
  const statementRunAlert =
    statementRun?.status === "error"
      ? statementRun.error === "Statements retained for review."
        ? "Some Visa statements could not be read. They are retained for review and retried."
        : "Could not check Visa statements. The next sync will retry."
      : null;

  return (
    <CommitmentsWorkspace
      key={`${month}:${initialTab}:${parsedId ?? ""}`}
      month={month}
      monthLabel={formatMonthLabel(month)}
      prevMonth={addMonths(month, -1)}
      nextMonth={addMonths(month, 1)}
      todayMonth={currentMonthKey()}
      initialTab={initialTab}
      initialSelectedId={parsedId}
      initialQuery={initialQuery}
      items={items}
      currencies={currencies}
      baseCurrencyCode={baseCurrency.code}
      autoFxHints={fxLookup.latestAutoHints}
      categories={categories}
      visaStatements={visaStatements}
      cardPaidOn={cardPaidOn}
      errorBanner={errorBanner}
      receiptRunAlert={receiptRunAlert}
      statementRunAlert={statementRunAlert}
    />
  );
}
