import { redirect } from "next/navigation";
import { SpendingWorkspace } from "@/app/spending/SpendingWorkspace";
import { getCurrentSession } from "@/src/auth/session";
import { isGeminiConfigured } from "@/src/categorize/gemini";
import { getBaseCurrency, listCategories, listCurrencies, listTransactions } from "@/src/db/repository";
import { addMonths, currentMonthKey, formatMonthLabel } from "@/src/finance/dates";
import { buildMonthlySpendingReport } from "@/src/finance/spending-analytics";
import { listPairConfirmations, listPairExclusions, listSplitwiseImports } from "@/src/splitwise/store";

export const dynamic = "force-dynamic";

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

type Props = {
  searchParams?:
    | { month?: string; range?: string; currency?: string }
    | Promise<{ month?: string; range?: string; currency?: string }>;
};

export default async function SpendingPage({ searchParams }: Props) {
  const session = await getCurrentSession();
  if (!session) redirect("/login");

  const params = searchParams ? await searchParams : {};
  const month = params.month && MONTH_RE.test(params.month) ? params.month : currentMonthKey();
  const monthsCount = params.range === "12" ? 12 : 6;

  const currencies = listCurrencies();
  const baseCurrency = getBaseCurrency();
  const minorUnits = new Map(currencies.map((c) => [c.code, c.minorUnit]));
  const categories = listCategories("expense", true).map((c) => ({ id: c.id, name: c.name }));
  const transactions = listTransactions(Number.MAX_SAFE_INTEGER);
  const sharedExpenses = listSplitwiseImports(Number.MAX_SAFE_INTEGER).expenses;
  const exclusions = listPairExclusions();
  const confirmations = listPairConfirmations();

  const report = buildMonthlySpendingReport({
    month,
    monthsCount,
    baseCurrencyCode: baseCurrency.code,
    transactions,
    sharedExpenses,
    categories,
    minorUnits,
    exclusions,
    confirmations
  });

  const requestedCurrency = params.currency?.trim().toUpperCase();
  const initialCurrency =
    requestedCurrency && report.reports.some((r) => r.currency === requestedCurrency)
      ? requestedCurrency
      : (report.reports[0]?.currency ?? baseCurrency.code);

  return (
    <SpendingWorkspace
      key={`${month}:${monthsCount}`}
      report={report}
      monthLabel={formatMonthLabel(month)}
      prevMonth={addMonths(month, -1)}
      nextMonth={addMonths(month, 1)}
      todayMonth={currentMonthKey()}
      currencies={currencies}
      categories={categories}
      initialCurrency={initialCurrency}
      geminiConfigured={isGeminiConfigured()}
    />
  );
}
