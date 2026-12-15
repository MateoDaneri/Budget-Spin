import { PlanVsActualWorkspace } from "@/app/plan-vs-actual/PlanVsActualWorkspace";
import {
  listBudgetedCommitments,
  listCommitmentCycles,
  listCommitmentPaymentLinks,
  listCommitmentRules,
  listCommitments
} from "@/src/db/commitments";
import {
  getBaseCurrency,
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
  commitmentsForMonth,
  detectCardBilledCommitmentIds
} from "@/src/finance/commitments";
import { addMonths, currentMonthKey, dateOnly, formatMonthLabel } from "@/src/finance/dates";
import { buildPlanVsActualBreakdowns, resolveCardBillingCycle } from "@/src/finance/plan-vs-actual-breakdown";
import { listPairConfirmations, listPairExclusions, listSettlementLinks, listSplitwiseImports } from "@/src/splitwise/store";

export const dynamic = "force-dynamic";

type Props = {
  searchParams?:
    | { month?: string; currency?: string; bucket?: string; category?: string; day?: string; method?: string }
    | Promise<{ month?: string; currency?: string; bucket?: string; category?: string; day?: string; method?: string }>;
};

export default async function PlanVsActualPage({ searchParams }: Props) {
  const params = searchParams ? await searchParams : {};
  const month =
    params.month && /^\d{4}-(0[1-9]|1[0-2])$/.test(params.month) ? params.month : currentMonthKey();
  const today = dateOnly(new Date());

  const currencies = listCurrencies();
  const baseCurrency = getBaseCurrency();
  const allExpenseCategories = listCategories("expense", false);
  const expenseCategories = allExpenseCategories
    .filter((c) => c.isActive)
    .map((c) => ({ id: c.id, name: c.name }));

  const budgetedCommitments = listBudgetedCommitments();
  const allCommitments = listCommitments(true);
  const commitmentRules = listCommitmentRules();
  const commitmentLinks = listCommitmentPaymentLinks();
  const linkedTransferIds = new Set(commitmentLinks.map((l) => l.transactionId));
  const ownDestinations = new Set(listContacts().filter((c) => c.isOwn).map((c) => c.last4));
  const settlementTransferIds = new Set(listSettlementLinks().map((l) => l.bankId));
  const transferGuards = { ownDestinations, settlementTransferIds };

  const transactions = listTransactions(Number.MAX_SAFE_INTEGER);
  const shared = listSplitwiseImports(Number.MAX_SAFE_INTEGER).expenses;
  const exclusions = listPairExclusions();
  const confirmations = listPairConfirmations();
  const minorUnits = new Map(currencies.map((c) => [c.code, c.minorUnit]));

  const cardBilledIds = detectCardBilledCommitmentIds({
    commitments: allCommitments,
    rules: commitmentRules,
    transactions,
    ownDestinations
  });

  const actual = calculateActualMonth(
    month,
    transactions,
    shared,
    minorUnits,
    exclusions,
    confirmations,
    linkedTransferIds,
    transferGuards
  );
  const categorySpend = categorySpendFromContributions(actual, transactions, shared);
  const cardPaidDates = listCardPayments(month);
  const cardStatements = listCardStatements();
  const cardCycleWindow = resolveCardBillingCycle(month, cardStatements);
  const prevMonthActual = cardCycleWindow.needsPrevMonth
    ? calculateActualMonth(
        addMonths(month, -1),
        transactions,
        shared,
        minorUnits,
        exclusions,
        confirmations,
        linkedTransferIds,
        transferGuards
      )
    : undefined;
  const nextMonthActual = cardCycleWindow.needsNextMonth
    ? calculateActualMonth(
        addMonths(month, 1),
        transactions,
        shared,
        minorUnits,
        exclusions,
        confirmations,
        linkedTransferIds,
        transferGuards
      )
    : undefined;
  const commitmentRows = commitmentsForMonth({
    month,
    today,
    commitments: allCommitments,
    cycles: listCommitmentCycles(),
    rules: commitmentRules,
    links: commitmentLinks,
    transactions,
    ownDestinations,
    categorySpendByCurrency: categorySpend,
    cardPaidDates
  });

  const breakdowns = buildPlanVsActualBreakdowns({
    month,
    budgetedCommitments,
    cardBilledIds,
    commitmentRows,
    actual,
    prevMonthActual,
    nextMonthActual,
    transactions,
    shared,
    categories: allExpenseCategories.map((c) => ({ id: c.id, name: c.name })),
    cardStatements
  });

  const requestedCurrency =
    typeof params.currency === "string" ? params.currency.trim().toUpperCase() : "";
  const initialCurrency =
    breakdowns.find((b) => b.currency === requestedCurrency)?.currency ??
    breakdowns.find((b) => b.currency === baseCurrency.code)?.currency ??
    breakdowns[0]?.currency ??
    baseCurrency.code;

  const initialBucketId =
    typeof params.bucket === "string" && params.bucket.length <= 64 ? params.bucket : null;
  const initialCategoryKey =
    typeof params.category === "string" && (params.category === "uncat" || /^\d+$/.test(params.category))
      ? params.category
      : null;
  const initialDay =
    typeof params.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(params.day) && params.day.startsWith(month)
      ? params.day
      : null;
  const validMethods = new Set(["credit", "debit", "transfer", "splitwise"]);
  const initialMethod =
    typeof params.method === "string" && validMethods.has(params.method)
      ? (params.method as "credit" | "debit" | "transfer" | "splitwise")
      : "all";

  return (
    <PlanVsActualWorkspace
      month={month}
      monthLabel={formatMonthLabel(month)}
      prevMonth={addMonths(month, -1)}
      nextMonth={addMonths(month, 1)}
      todayMonth={currentMonthKey()}
      initialCurrency={initialCurrency}
      initialBucketId={initialBucketId}
      initialCategoryKey={initialCategoryKey}
      initialDay={initialDay}
      initialMethod={initialMethod}
      currencies={currencies}
      categories={expenseCategories}
      breakdowns={breakdowns}
    />
  );
}
