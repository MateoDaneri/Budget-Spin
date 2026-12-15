import { SettingsWorkspace, type SettingsTab } from "@/app/settings/SettingsWorkspace";
import { formErrorMessage } from "@/src/actions/error-codes";
import {
  getBaseCurrency,
  latestCardStatementRun,
  latestItauIngestRun,
  latestReceiptIngestRun,
  listBalanceAdjustments,
  listCategories,
  listCurrencies,
  listIncomeItems,
  listOpeningBalances
} from "@/src/db/repository";
import { dateOnly } from "@/src/finance/dates";
import { resolveMonthFxLookup } from "@/src/finance/fx-resolver";
import { listSplitwiseImports } from "@/src/splitwise/store";

export const dynamic = "force-dynamic";

const VALID_TABS: ReadonlySet<string> = new Set(["balance", "income", "categories", "setup"]);

type Props = {
  searchParams?: { tab?: string; error?: string } | Promise<{ tab?: string; error?: string }>;
};

export default async function SettingsPage({ searchParams }: Props) {
  const params = searchParams ? await searchParams : {};
  const initialTab: SettingsTab =
    params.tab && VALID_TABS.has(params.tab) ? (params.tab as SettingsTab) : "balance";
  const errorBanner = formErrorMessage(params.error);

  const currencies = listCurrencies();
  const baseCurrency = getBaseCurrency();
  const itau = latestItauIngestRun();
  const receipts = latestReceiptIngestRun();
  const statements = latestCardStatementRun();
  const splitwise = listSplitwiseImports(1);

  const today = dateOnly(new Date());
  const fxLookup = await resolveMonthFxLookup({
    months: [today.slice(0, 7)],
    currencies,
    baseCurrencyCode: baseCurrency.code,
    today
  });

  return (
    <SettingsWorkspace
      key={initialTab}
      initialTab={initialTab}
      currencies={currencies}
      baseCurrencyCode={baseCurrency.code}
      autoFxHints={fxLookup.latestAutoHints}
      openings={listOpeningBalances()}
      adjustments={listBalanceAdjustments()}
      incomes={listIncomeItems()}
      categories={listCategories(undefined, false)}
      today={today}
      errorBanner={errorBanner}
      syncSummary={[
        {
          label: "Itaú Email (IMAP)",
          status: itau?.status ?? "idle",
          detail: itau ? `${itau.finishedAt?.slice(0, 16) ?? "running"} · ${itau.inserted} inserted` : "No runs yet"
        },
        {
          label: "PDF Receipt Sync",
          status: receipts?.status ?? "idle",
          detail: receipts?.error ?? (receipts ? "Healthy" : "No runs yet")
        },
        {
          label: "Visa Statements",
          status: statements?.status ?? "idle",
          detail: statements?.error ?? (statements ? "Healthy" : "No runs yet")
        },
        {
          label: "Splitwise",
          status: splitwise.syncedAt ? "ok" : "idle",
          detail: splitwise.syncedAt ? `Synced ${splitwise.syncedAt}` : "Not synced yet"
        }
      ]}
    />
  );
}
