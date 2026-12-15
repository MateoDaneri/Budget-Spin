import {
  OverviewWorkspace,
  type OverviewAttentionItem,
  type OverviewCategoryMix,
  type OverviewPlanBar,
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
import { unifiedBalancePosition } from "@/src/finance/cash-position";
import {
  categorySpendFromContributions,
  commitmentsForMonth,
  deductCardBilledCommitments,
  detectCardBilledCommitmentIds
} from "@/src/finance/commitments";
import { addMonths, currentMonthKey, dateOnly, formatMonthLabel, trailingMonths } from "@/src/finance/dates";
import { formatDisplayMoneyFromBase, getDisplayMoneyContext } from "@/src/finance/display-money";
import { effectiveRateForDirection, resolveMonthFxLookup } from "@/src/finance/fx-resolver";
import { calculateMonthMetrics } from "@/src/finance/metrics";
import { formatMoney } from "@/src/finance/money";
import { buildPlanVsActualBreakdowns, resolveCardBillingCycle } from "@/src/finance/plan-vs-actual-breakdown";
import { buildMonthlySpendingReport, buildUnifiedSpendingOverview } from "@/src/finance/spending-analytics";
import {
  listPairConfirmations,
  listPairExclusions,
  listSettlementLinks,
  listSplitwiseImports
} from "@/src/splitwise/store";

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
  const allExpenseCategories = listCategories("expense", false);
  const expenseCategories = allExpenseCategories
    .filter((c) => c.isActive)
    .map((c) => ({ id: c.id, name: c.name }));
  const trendWindow = trailingMonths(month, 6);
  const fxLookup = await resolveMonthFxLookup({
    months: [month, ...trendWindow],
    currencies,
    baseCurrencyCode: baseCurrency.code,
    today
  });
  const monthUsdQuote = fxLookup.getStoredQuote("USD", month);
  const displayMoneyContext = await getDisplayMoneyContext(currencies, {
    rate: monthUsdQuote ? effectiveRateForDirection(monthUsdQuote, "expense") : (fxLookup.latestAutoHints.USD?.rate ?? null),
    date: monthUsdQuote?.rateDate ?? fxLookup.latestAutoHints.USD?.date ?? null
  });
  const incomes = listIncomeItems();
  const budgetedCommitments = listBudgetedCommitments();
  const allCommitments = listCommitments(true);
  const commitmentRules = listCommitmentRules();
  const commitmentLinks = listCommitmentPaymentLinks();
  const linkedTransferIds = new Set(commitmentLinks.map((l) => l.transactionId));
  const ownDestinations = new Set(listContacts().filter((c) => c.isOwn).map((c) => c.last4));
  const settlementTransferIds = new Set(listSettlementLinks().map((l) => l.bankId));
  const transferGuards = { ownDestinations, settlementTransferIds };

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
  const { adjusted: adjustedMonthCommitments } = deductCardBilledCommitments({
    month,
    budgetedCommitments,
    cardBilledIds
  });

  const metrics = calculateMonthMetrics({
    month,
    incomes,
    expenses: adjustedMonthCommitments,
    currencies,
    baseCurrency,
    resolveFxRate: fxLookup.resolveFxRate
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
  const suggestions = suggestPairs(month, transactions, shared, minorUnits, exclusions, confirmations);

  const unifiedBalance = unifiedBalancePosition({
    today,
    openings: listOpeningBalances(),
    incomes,
    adjustments: listBalanceAdjustments(),
    actualForMonth: (key) =>
      key === month
        ? actual
        : calculateActualMonth(
            key,
            transactions,
            shared,
            minorUnits,
            exclusions,
            confirmations,
            linkedTransferIds,
            transferGuards
          ),
    currencies,
    usdToUyuRate: displayMoneyContext.usdToUyuRate
  });

  const showAmount = (currency: string, amountMinor: number) => {
    const unit = currencies.find((c) => c.code === currency);
    return unit ? formatMoney(amountMinor, unit) : `${currency} ${amountMinor}`;
  };

  // Commitments month rows for Needs Attention + Inspector Summary.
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
      detail: "Confirm shared expenses so spending counts only your share",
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

  const planBreakdowns = buildPlanVsActualBreakdowns({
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

  const cardCycleLabel =
    cardCycleWindow.isCycleAligned && cardCycleWindow.isClosed && cardCycleWindow.closedOn
      ? `Card cycle ${cardCycleWindow.startDate.slice(5)} – ${cardCycleWindow.endDate.slice(5)} · closed ${cardCycleWindow.closedOn}`
      : cardCycleWindow.isCycleAligned && cardCycleWindow.lastClosedOn
        ? `Card cycle ${cardCycleWindow.startDate.slice(5)} – open · last closed ${cardCycleWindow.lastClosedOn}`
        : null;
  const cardClosedOn = cardCycleWindow.closedOn ?? cardCycleWindow.lastClosedOn;

  const planBars: OverviewPlanBar[] = planBreakdowns.map((b) => ({
    currency: b.currency,
    plannedFormatted: b.hasPlan ? showAmount(b.currency, b.plannedTotalMinor) : null,
    observedFormatted: showAmount(b.currency, b.observedTotalMinor),
    differenceFormatted: b.varianceMinor !== null ? showAmount(b.currency, Math.abs(b.varianceMinor)) : null,
    status: b.status,
    plannedPercent: b.plannedPercent,
    observedPercent: b.observedPercent
  }));

  const spendingReport = buildMonthlySpendingReport({
    month,
    monthsCount,
    baseCurrencyCode: baseCurrency.code,
    transactions,
    sharedExpenses: shared,
    categories: expenseCategories,
    minorUnits,
    exclusions,
    confirmations,
    linkedTransferIds,
    ownDestinations,
    settlementTransferIds
  });

  const unifiedSpending = buildUnifiedSpendingOverview(
    spendingReport,
    currencies,
    displayMoneyContext.usdToUyuRate
  );

  const requestedCurrency = params.currency?.trim().toUpperCase();
  const initialSpendingCurrency =
    requestedCurrency && spendingReport.reports.some((r) => r.currency === requestedCurrency)
      ? requestedCurrency
      : (spendingReport.reports[0]?.currency ?? baseCurrency.code);

  const trendMetrics = trendWindow.map((m) =>
    calculateMonthMetrics({
      month: m,
      incomes,
      expenses: deductCardBilledCommitments({ month: m, budgetedCommitments, cardBilledIds }).adjusted,
      currencies,
      baseCurrency,
      resolveFxRate: fxLookup.resolveFxRate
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
  const statements = cardStatements.filter((s) => s.dueDate.startsWith(month));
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
  const prevMonthKey = addMonths(month, -1);
  const prevMonthShortLabel = formatMonthLabel(prevMonthKey).split(" ")[0] ?? prevMonthKey;

  return (
    <OverviewWorkspace
      month={month}
      monthLabel={formatMonthLabel(month)}
      prevMonth={prevMonthKey}
      prevMonthShortLabel={prevMonthShortLabel}
      nextMonth={addMonths(month, 1)}
      todayMonth={currentMonthKey()}
      baseCurrencyCode={baseCurrency.code}
      usdToUyuRate={displayMoneyContext.usdToUyuRate}
      usdToUyuDate={displayMoneyContext.usdToUyuDate ?? null}
      unifiedBalance={unifiedBalance}
      unifiedSpending={unifiedSpending}
      spendingProvisional={actual.ambiguous + actual.omitted > 0}
      attention={attention}
      planBars={planBars}
      cardCycleLabel={cardCycleLabel}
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
        cardClosedOn,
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
