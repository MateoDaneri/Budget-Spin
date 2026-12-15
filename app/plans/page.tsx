import { PlansWorkspace, type PlanCardView } from "@/app/plans/PlansWorkspace";
import { formErrorMessage } from "@/src/actions/error-codes";
import { listBudgetedCommitments, listCommitmentRules, listCommitments } from "@/src/db/commitments";
import {
  getBaseCurrency,
  listContacts,
  listCurrencies,
  listFinancialPlans,
  listIncomeItems,
  listPlanItems,
  listTransactions
} from "@/src/db/repository";
import { detectCardBilledCommitmentIds } from "@/src/finance/commitments";
import { currentMonthKey, dateOnly, formatMonthLabel } from "@/src/finance/dates";
import { formatDisplayMoneyFromBase, getDisplayMoneyContext } from "@/src/finance/display-money";
import { resolveMonthFxLookup } from "@/src/finance/fx-resolver";
import { calculatePlanProjection, monthsInclusive } from "@/src/finance/plans";

export const dynamic = "force-dynamic";

type Props = {
  searchParams?: { error?: string } | Promise<{ error?: string }>;
};

export default async function PlansPage({ searchParams }: Props) {
  const params = searchParams ? await searchParams : {};
  const errorBanner = formErrorMessage(params.error);

  const currencies = listCurrencies();
  const baseCurrency = getBaseCurrency();
  const plans = listFinancialPlans();
  const items = listPlanItems();
  const incomes = listIncomeItems();
  const budgetedCommitments = listBudgetedCommitments();
  const ownDestinations = new Set(listContacts().filter((c) => c.isOwn).map((c) => c.last4));
  const cardBilledIds = detectCardBilledCommitmentIds({
    commitments: listCommitments(true),
    rules: listCommitmentRules(),
    transactions: listTransactions(Number.MAX_SAFE_INTEGER),
    ownDestinations
  });
  const today = dateOnly(new Date());
  const currentMonth = currentMonthKey();
  const allPlanMonths = [
    currentMonth,
    ...plans.flatMap((plan) => monthsInclusive(currentMonth, plan.targetDate.slice(0, 7)))
  ];
  const fxLookup = await resolveMonthFxLookup({
    months: allPlanMonths,
    currencies,
    baseCurrencyCode: baseCurrency.code,
    today
  });
  const displayMoneyContext = await getDisplayMoneyContext(currencies, {
    rate: fxLookup.latestAutoHints.USD?.rate ?? null,
    date: fxLookup.latestAutoHints.USD?.date ?? null
  });

  const planViews: PlanCardView[] = plans.map((plan) => {
    const planItems = items.filter((item) => item.planId === plan.id);
    const projection = calculatePlanProjection({
      plan,
      items: planItems,
      incomes,
      expenses: budgetedCommitments,
      cardBilledIds,
      currencies,
      baseCurrency,
      currentMonth,
      resolveFxRate: fxLookup.resolveFxRate
    });

    const progressPct =
      projection.targetBaseMinor > 0
        ? Math.min(100, Math.round((projection.itemDoneBaseMinor / projection.targetBaseMinor) * 100))
        : 0;

    const preferredFx =
      plan.fxRateToBase ??
      fxLookup.resolveFxRate({
        currencyCode: plan.currencyCode,
        baseCurrencyCode: baseCurrency.code,
        month: currentMonth,
        direction: "expense"
      });

    const fmt = (amountMinor: number) =>
      formatDisplayMoneyFromBase({
        amountMinor,
        baseCurrency,
        preferredCurrencyCode: plan.currencyCode,
        preferredFxRateToBase: preferredFx,
        context: displayMoneyContext
      });

    return {
      plan,
      items: planItems,
      targetValues: fmt(projection.targetBaseMinor),
      doneValues: fmt(projection.itemDoneBaseMinor),
      remainingValues: fmt(projection.remainingBaseMinor),
      monthlyRequiredValues: fmt(projection.monthlyRequiredBaseMinor),
      committedGapValues: fmt(projection.committedGapBaseMinor),
      withOptionalGapValues: fmt(projection.withOptionalGapBaseMinor),
      committedFits: projection.committedGapBaseMinor >= 0,
      withOptionalFits: projection.withOptionalGapBaseMinor >= 0,
      progressPct,
      monthsCount: projection.monthsToTarget.length,
      monthlyRows: projection.monthlyInputs.map((m) => ({
        month: m.month,
        label: formatMonthLabel(m.month),
        committedNet: fmt(m.committedNetBaseMinor),
        withOptionalNet: fmt(m.netWithOptionalBaseMinor)
      }))
    };
  });

  return (
    <PlansWorkspace
      plans={planViews}
      currencies={currencies}
      baseCurrencyCode={baseCurrency.code}
      autoFxHints={fxLookup.latestAutoHints}
      errorBanner={errorBanner}
    />
  );
}
