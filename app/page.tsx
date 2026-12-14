import {
  OverviewWorkspace,
  type OverviewAttentionItem,
  type OverviewCategoryMix,
  type OverviewCurrencyCard,
  type OverviewPlanBar,
  type OverviewPlanCurrencyBreakdown,
  type OverviewTrendPoint
} from "@/app/components/OverviewWorkspace";
import { isGeminiConfigured } from "@/src/categorize/gemini";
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
  latestItauIngestRun,
  latestReceiptIngestRun,
  listBalanceAdjustments,
  listCardPayments,
  listCardStatements,
  listCategories,
  listContacts,
  listCurrencies,
  listIncomeItems,
  listOpeningBalances,
  listTransactions
} from "@/src/db/repository";
import { calculateActualMonth, suggestPairs } from "@/src/finance/actual-spending";
import { balanceByCurrency, monthlyNetByCurrency } from "@/src/finance/cash-position";
import {
  categorySpendFromContributions,
  commitmentsForMonth,
  deductCardBilledCommitments,
  detectCardBilledCommitmentIds
} from "@/src/finance/commitments";
import { addMonths, currentMonthKey, dateOnly, formatMonthLabel, trailingMonths } from "@/src/finance/dates";
import { formatDisplayMoneyFromBase, getDisplayMoneyContext } from "@/src/finance/display-money";
import { calculateMonthMetrics } from "@/src/finance/metrics";
import { formatMoney } from "@/src/finance/money";
import { comparePlanWithObserved, plannedExpenseByCurrency } from "@/src/finance/plan-vs-actual";
import { countOccurrencesInMonth } from "@/src/finance/recurrence";
import { buildMonthlySpendingReport } from "@/src/finance/spending-analytics";
import { listPairConfirmations, listPairExclusions, listSplitwiseImports } from "@/src/splitwise/store";

export const dynamic = "force-dynamic";

type Props = {
  searchParams?:
    | { month?: string; range?: string; currency?: string }
    | Promise<{ month?: string; range?: string; currency?: string }>;
};

export default async function DashboardPage({ searchParams }: Props) {
  const params = searchParams ? await searchParams : {};
  const month = params.month && /^\d{4}-(0[1-9]|1[0-2])$/.test(params.month) ? params.month : currentMonthKey();
  const monthsCount = params.range === "12" ? 12 : 6;
  const today = dateOnly(new Date());

  const currencies = listCurrencies();
  const baseCurrency = getBaseCurrency();
  const expenseCategories = listCategories("expense", true).map((c) => ({ id: c.id, name: c.name }));
  const displayMoneyContext = await getDisplayMoneyContext(currencies);
  const incomes = listIncomeItems();
  const budgetedCommitments = listBudgetedCommitments();
  const allCommitments = listCommitments(true);
  const commitmentRules = listCommitmentRules();
  const ownDestinations = new Set(listContacts().filter((c) => c.isOwn).map((c) => c.last4));

  const transactions = listTransactions(Number.MAX_SAFE_INTEGER);
  const splitwiseImport = listSplitwiseImports(Number.MAX_SAFE_INTEGER);
  const shared = splitwiseImport.expenses;
  const exclusions = listPairExclusions();
  const confirmations = listPairConfirmations();
  const minorUnits = new Map(currencies.map((c) => [c.code, c.minorUnit]));

  const cardBilledIds = detectCardBilledCommitmentIds({
    commitments: allCommitments,
    rules: commitmentRules,
    transactions,
    ownDestinations
  });
  const { adjusted: adjustedMonthCommitments, deductions: monthDeductions } = deductCardBilledCommitments({
    month,
    budgetedCommitments,
    cardBilledIds
  });

  const metrics = calculateMonthMetrics({
    month,
    incomes,
    expenses: adjustedMonthCommitments,
    currencies,
    baseCurrency
  });

  const actual = calculateActualMonth(month, transactions, shared, minorUnits, exclusions, confirmations);
  const suggestions = suggestPairs(month, transactions, shared, minorUnits, exclusions, confirmations);
  const planComparison = comparePlanWithObserved(plannedExpenseByCurrency(month, adjustedMonthCommitments), actual.totals);

  const realNet = monthlyNetByCurrency(month, incomes, actual);
  const { balances, quality } = balanceByCurrency({
    today,
    openings: listOpeningBalances(),
    incomes,
    adjustments: listBalanceAdjustments(),
    actualForMonth: (key) =>
      key === month ? actual : calculateActualMonth(key, transactions, shared, minorUnits, exclusions, confirmations)
  });

  const showAmount = (currency: string, amountMinor: number) => {
    const unit = currencies.find((c) => c.code === currency);
    return unit ? formatMoney(amountMinor, unit) : `${currency} ${amountMinor}`;
  };

  const netByCode = new Map(realNet.map((r) => [r.currency, r]));
  const balByCode = new Map(balances.map((b) => [b.currency, b]));
  const netReviewCount = actual.ambiguous + actual.omitted;
  const balanceReviewCount = balances.length > 0 ? quality.ambiguous + quality.omitted : 0;

  const currencyCards: OverviewCurrencyCard[] = [...new Set([...netByCode.keys(), ...balByCode.keys()])]
    .sort()
    .map((code) => {
      const net = netByCode.get(code);
      const bal = balByCode.get(code);
      return {
        currency: code,
        netFormatted: net ? showAmount(code, net.netMinor) : showAmount(code, 0),
        netPositive: (net?.netMinor ?? 0) >= 0,
        balanceFormatted: bal ? showAmount(code, bal.balanceMinor) : null,
        balanceAsOf: bal?.asOfDate ?? null,
        provisional: netReviewCount > 0 || balanceReviewCount > 0
      };
    });

  // Commitments month rows for Needs Attention + Inspector Summary.
  const categorySpend = categorySpendFromContributions(actual, transactions, shared);
  const cardPaidDates = listCardPayments(month);
  const commitmentRows = commitmentsForMonth({
    month,
    today,
    commitments: allCommitments,
    cycles: listCommitmentCycles(),
    rules: commitmentRules,
    links: listCommitmentPaymentLinks(),
    transactions,
    ownDestinations,
    categorySpendByCurrency: categorySpend,
    cardPaidDates
  });

  const manualRows = commitmentRows.filter((r) => r.commitment.paymentMode === "manual");
  const autoRows = commitmentRows.filter((r) => r.commitment.paymentMode === "automatic");

  const attention: OverviewAttentionItem[] = [];
  for (const row of manualRows) {
    if (!row.paidAt && row.detectedCandidates.length > 0) {
      attention.push({
        key: `cand-${row.commitment.id}`,
        label: `Detected payment for ${row.commitment.name}`,
        detail: `${row.detectedCandidates.length} matching movement(s) ready to confirm`,
        tone: "accent",
        href: `/commitments?tab=due&id=${row.commitment.id}&month=${month}`
      });
    }
  }
  for (const row of autoRows) {
    if (row.status === "price_changed" && row.priceDeltaMinor !== null && row.commitment.currencyCode) {
      const sign = row.priceDeltaMinor > 0 ? "+" : "";
      attention.push({
        key: `price-${row.commitment.id}`,
        label: `Price change on ${row.commitment.name}`,
        detail: `Charged ${showAmount(row.commitment.currencyCode, row.observedAmountMinor)} (${sign}${showAmount(row.commitment.currencyCode, row.priceDeltaMinor)})`,
        tone: "warn",
        href: `/commitments?tab=auto&id=${row.commitment.id}&month=${month}`
      });
    } else if (row.status === "missed") {
      attention.push({
        key: `missed-${row.commitment.id}`,
        label: `Missed charge: ${row.commitment.name}`,
        detail: "No matching charge observed yet for this cycle",
        tone: "danger",
        href: `/commitments?tab=auto&id=${row.commitment.id}&month=${month}`
      });
    }
  }
  if (suggestions.length > 0) {
    attention.push({
      key: "sw-pairs",
      label: `${suggestions.length} Splitwise pair suggestion${suggestions.length === 1 ? "" : "s"}`,
      detail: "Confirm shared expenses so real net counts only your share",
      tone: "accent",
      href: `/transactions?tab=splitwise&month=${month}`
    });
  }
  const unverifiedNotices = transactions.filter(
    (t) => t.status !== "discarded" && (t.senderAuth === "fail" || t.senderAuth === "none")
  );
  if (unverifiedNotices.length > 0) {
    attention.push({
      key: "unverified-notices",
      label: `${unverifiedNotices.length} unverified bank notice${unverifiedNotices.length === 1 ? "" : "s"}`,
      detail: "Sender authentication failed or was missing — review in Activity",
      tone: "danger",
      href: "/transactions?filter=unverified"
    });
  }

  const planBars: OverviewPlanBar[] = planComparison.map((c) => ({
    currency: c.currency,
    plannedFormatted: c.plannedMinor !== null ? showAmount(c.currency, c.plannedMinor) : null,
    observedFormatted: showAmount(c.currency, c.observedMinor),
    differenceFormatted: c.differenceMinor !== null ? showAmount(c.currency, Math.abs(c.differenceMinor)) : null,
    status: c.status,
    plannedPercent: c.plannedPercent,
    observedPercent: c.observedPercent
  }));

  const planBreakdowns: OverviewPlanCurrencyBreakdown[] = planComparison.map((c) => {
    const items = budgetedCommitments
      .filter((item) => item.currencyCode === c.currency)
      .flatMap((item) => {
        const occ = countOccurrencesInMonth({ ...item, month });
        if (occ === 0) return [];
        const grossMinor = occ * item.amountMinor;
        const deduction = monthDeductions.get(item.id);
        const netMinor = deduction ? deduction.netMinor : grossMinor;
        return [
          {
            id: item.id,
            name: item.description,
            categoryName: item.categoryName,
            isOptional: item.isOptional,
            isCardPayment: Boolean(item.isCardPayment),
            isCardBilled: cardBilledIds.has(item.id),
            grossFormatted: showAmount(c.currency, grossMinor),
            deductedFormatted: deduction ? showAmount(c.currency, deduction.deductedMinor) : null,
            netFormatted: showAmount(c.currency, netMinor),
            netMinor
          }
        ];
      })
      .sort((a, b) => b.netMinor - a.netMinor || a.name.localeCompare(b.name));

    return {
      currency: c.currency,
      status: c.status,
      plannedFormatted: c.plannedMinor !== null ? showAmount(c.currency, c.plannedMinor) : null,
      observedFormatted: showAmount(c.currency, c.observedMinor),
      differenceFormatted: c.differenceMinor !== null ? showAmount(c.currency, Math.abs(c.differenceMinor)) : null,
      plannedItems: items
    };
  });

  const spendingReport = buildMonthlySpendingReport({
    month,
    monthsCount,
    baseCurrencyCode: baseCurrency.code,
    transactions,
    sharedExpenses: shared,
    categories: expenseCategories,
    minorUnits,
    exclusions,
    confirmations
  });

  const requestedCurrency = params.currency?.trim().toUpperCase();
  const initialSpendingCurrency =
    requestedCurrency && spendingReport.reports.some((r) => r.currency === requestedCurrency)
      ? requestedCurrency
      : (spendingReport.reports[0]?.currency ?? baseCurrency.code);

  const trendMetrics = trailingMonths(month, 6).map((m) =>
    calculateMonthMetrics({
      month: m,
      incomes,
      expenses: deductCardBilledCommitments({ month: m, budgetedCommitments, cardBilledIds }).adjusted,
      currencies,
      baseCurrency
    })
  );
  const maxTrend = Math.max(
    ...trendMetrics.flatMap((m) => [m.incomeBaseMinor, m.expenseBaseMinor + m.optionalExpenseBaseMinor]),
    1
  );
  const trend: OverviewTrendPoint[] = trendMetrics.map((m) => ({
    month: m.month,
    label: formatMonthLabel(m.month),
    incomeValues: formatDisplayMoneyFromBase({
      amountMinor: m.incomeBaseMinor,
      baseCurrency,
      context: displayMoneyContext
    }),
    expenseValues: formatDisplayMoneyFromBase({
      amountMinor: m.expenseBaseMinor + m.optionalExpenseBaseMinor,
      baseCurrency,
      context: displayMoneyContext
    }),
    netValues: formatDisplayMoneyFromBase({
      amountMinor: m.netBaseMinor,
      baseCurrency,
      context: displayMoneyContext
    }),
    incomePct: Math.round((m.incomeBaseMinor / maxTrend) * 100),
    expensePct: Math.round(((m.expenseBaseMinor + m.optionalExpenseBaseMinor) / maxTrend) * 100)
  }));

  const maxCat = Math.max(...metrics.expenseWithOptionalByCategory.map((c) => c.amountBaseMinor), 1);
  const categoryMix: OverviewCategoryMix[] = metrics.expenseWithOptionalByCategory.map((c) => ({
    name: c.categoryName,
    values: formatDisplayMoneyFromBase({
      amountMinor: c.amountBaseMinor,
      baseCurrency,
      context: displayMoneyContext
    }),
    pct: Math.max(4, Math.round((c.amountBaseMinor / maxCat) * 100))
  }));

  // Visa statements due this month & sync health.
  const statements = listCardStatements().filter((s) => s.dueDate.startsWith(month));
  const uyuCurrency = currencies.find((c) => c.code === "UYU");
  const usdCurrency = currencies.find((c) => c.code === "USD");
  const visaSummary =
    statements.length > 0
      ? [
          statements[0].totalUyuMinor !== null && uyuCurrency
            ? formatMoney(statements[0].totalUyuMinor, uyuCurrency)
            : null,
          statements[0].totalUsdMinor !== null && usdCurrency
            ? formatMoney(statements[0].totalUsdMinor, usdCurrency)
            : null
        ]
          .filter(Boolean)
          .join(" + ")
      : null;

  const itauRun = latestItauIngestRun();
  const stmtRun = latestCardStatementRun();
  const receiptRun = latestReceiptIngestRun();

  return (
    <OverviewWorkspace
      month={month}
      monthLabel={formatMonthLabel(month)}
      prevMonth={addMonths(month, -1)}
      nextMonth={addMonths(month, 1)}
      todayMonth={currentMonthKey()}
      baseCurrencyCode={baseCurrency.code}
      currencyCards={currencyCards}
      attention={attention}
      planBars={planBars}
      planBreakdowns={planBreakdowns}
      spendingReport={spendingReport}
      currencies={currencies}
      expenseCategories={expenseCategories}
      initialSpendingCurrency={initialSpendingCurrency}
      geminiConfigured={isGeminiConfigured()}
      trend={trend}
      categoryMix={categoryMix}
      incomeSummary={formatDisplayMoneyFromBase({
        amountMinor: metrics.incomeBaseMinor,
        baseCurrency,
        context: displayMoneyContext
      })}
      committedExpenseSummary={formatDisplayMoneyFromBase({
        amountMinor: metrics.expenseBaseMinor,
        baseCurrency,
        context: displayMoneyContext
      })}
      projectedNetSummary={formatDisplayMoneyFromBase({
        amountMinor: metrics.netBaseMinor,
        baseCurrency,
        context: displayMoneyContext
      })}
      inspector={{
        monthLabel: formatMonthLabel(month),
        obligationsPaid: manualRows.filter((r) => r.paidAt !== null).length,
        obligationsTotal: manualRows.length,
        obligationsOverdue: manualRows.filter((r) => r.status === "overdue").length,
        visaStatementsCount: statements.length,
        visaSummary,
        autoCharged: autoRows.filter((r) => r.observedTransactions.length > 0).length,
        autoTotal: autoRows.length,
        autoPriceChanged: autoRows.filter((r) => r.status === "price_changed").length,
        autoMissed: autoRows.filter((r) => r.status === "missed").length,
        syncHealth: [
          {
            label: "Itaú Email",
            status: !itauRun ? "idle" : itauRun.status === "ok" ? "ok" : "error",
            detail: !itauRun ? "Never run" : itauRun.status === "ok" ? `OK (${itauRun.finishedAt?.slice(0, 10) ?? ""})` : "Error"
          },
          {
            label: "PDF Receipts",
            status: !receiptRun ? "idle" : receiptRun.status === "ok" ? "ok" : "error",
            detail: !receiptRun ? "Never run" : receiptRun.status === "ok" ? "OK" : "Needs review"
          },
          {
            label: "Visa Statements",
            status: !stmtRun ? "idle" : stmtRun.status === "ok" ? "ok" : "warn",
            detail: !stmtRun ? "Never run" : stmtRun.status === "ok" ? "OK" : "Retained"
          },
          {
            label: "Splitwise",
            status: splitwiseImport.syncedAt ? "ok" : "idle",
            detail: splitwiseImport.syncedAt ? `Synced ${splitwiseImport.syncedAt.slice(0, 10)}` : "Not synced"
          }
        ]
      }}
    />
  );
}
