import { redirect } from "next/navigation";
import { SplitwiseActivity } from "@/app/splitwise/Activity";
import {
  ActivityWorkspace,
  type ActivityConfirmedPair,
  type ActivityPairSuggestion,
  type ActivityRejectedPair,
  type ActivityTab,
  type ActivityTransactionRow,
  type BankFilter
} from "@/app/transactions/ActivityWorkspace";
import { formErrorMessage } from "@/src/actions/error-codes";
import { getCurrentSession } from "@/src/auth/session";
import {
  listCommitmentPaymentLinks,
  listCommitmentRules,
  listCommitments
} from "@/src/db/commitments";
import { listCommitmentPaymentLinks } from "@/src/db/commitments";
import {
  getBaseCurrency,
  listCategories,
  listContacts,
  listCurrencies,
  listTransactions
} from "@/src/db/repository";
import { calculateActualMonth, suggestPairs } from "@/src/finance/actual-spending";
import { matchesObservationalRule } from "@/src/finance/commitments";
import { currentMonthKey, formatMonthLabel } from "@/src/finance/dates";
import { formatMoney } from "@/src/finance/money";
import { getSplitwiseBalances, SplitwiseError, type SplitwiseBalance } from "@/src/splitwise/client";
import { splitwiseCredential } from "@/src/splitwise/credential";
import { listPairConfirmations, listPairExclusions, listSplitwiseImports } from "@/src/splitwise/store";

export const dynamic = "force-dynamic";

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const VALID_FILTERS: ReadonlySet<string> = new Set([
  "all",
  "untracked",
  "tracked",
  "receipts",
  "transfers",
  "unverified"
]);

type Props = {
  searchParams?:
    | { tab?: string; filter?: string; month?: string; q?: string; error?: string }
    | Promise<{ tab?: string; filter?: string; month?: string; q?: string; error?: string }>;
};

export default async function TransactionsPage({ searchParams }: Props) {
  const session = await getCurrentSession();
  if (!session) redirect("/login");

  const params = searchParams ? await searchParams : {};
  const tab: ActivityTab = params.tab === "splitwise" ? "splitwise" : "bank";
  const initialFilter: BankFilter =
    params.filter && VALID_FILTERS.has(params.filter) ? (params.filter as BankFilter) : "all";
  const month = params.month && MONTH_RE.test(params.month) ? params.month : currentMonthKey();
  const initialQuery = typeof params.q === "string" ? params.q.trim().slice(0, 100) : "";
  const errorBanner = formErrorMessage(params.error);

  const currencies = listCurrencies();
  const baseCurrency = getBaseCurrency();
  const categories = listCategories("expense", true).map((c) => ({ id: c.id, name: c.name }));
  const contacts = listContacts();
  const contactByLast4 = new Map(contacts.map((c) => [c.last4, c]));
  const ownDestinations = new Set(contacts.filter((c) => c.isOwn).map((c) => c.last4));

  const showAmount = (currencyCode: string, amountMinor: number) => {
    const unit = currencies.find((c) => c.code === currencyCode);
    return unit ? formatMoney(amountMinor, unit) : `${currencyCode} ${amountMinor}`;
  };

  // Bank & Receipts data (latest 200).
  const latestTxns = listTransactions(200);
  const activeCommitments = listCommitments(false);
  const commitmentById = new Map(activeCommitments.map((c) => [c.id, c]));
  const activeRules = listCommitmentRules().filter((r) => r.isActive && commitmentById.has(r.commitmentId));
  const linkByTxnId = new Map(listCommitmentPaymentLinks().map((l) => [l.transactionId, l]));

  const transactionRows: ActivityTransactionRow[] = latestTxns.map((txn) => {
    const link = linkByTxnId.get(txn.id);
    let tracked: ActivityTransactionRow["tracked"] = null;
    if (link) {
      const c = commitmentById.get(link.commitmentId);
      if (c) tracked = { commitmentId: c.id, name: c.name, mode: c.paymentMode };
    }
    if (!tracked) {
      const matchedRule = activeRules.find((r) => matchesObservationalRule(r, txn, ownDestinations));
      if (matchedRule) {
        const c = commitmentById.get(matchedRule.commitmentId);
        if (c) tracked = { commitmentId: c.id, name: c.name, mode: c.paymentMode };
      }
    }

    return {
      txn,
      amountFormatted: showAmount(txn.currencyCode, txn.amountMinor),
      contact: txn.counterpartyLast4 ? (contactByLast4.get(txn.counterpartyLast4) ?? null) : null,
      tracked
    };
  });

  // Splitwise data — call getSplitwiseBalances() ONLY when tab === "splitwise" and session verified.
  let splitwiseBalances: SplitwiseBalance[] = [];
  let splitwiseError: string | null = null;
  let splitwiseSyncedAt: string | null = null;
  let splitwiseExpenses: ReturnType<typeof listSplitwiseImports>["expenses"] = [];
  let suggestions: ActivityPairSuggestion[] = [];
  let confirmedPairs: ActivityConfirmedPair[] = [];
  let rejectedPairs: ActivityRejectedPair[] = [];

  if (tab === "splitwise") {
    const imported = listSplitwiseImports(Number.MAX_SAFE_INTEGER);
    splitwiseSyncedAt = imported.syncedAt;
    splitwiseExpenses = imported.expenses;

    try {
      splitwiseBalances = await getSplitwiseBalances(await splitwiseCredential());
    } catch (caught) {
      const kind = caught instanceof SplitwiseError ? caught.kind : "unavailable";
      splitwiseError = {
        unconfigured: "Splitwise is not configured.",
        unauthorized: "Splitwise rejected the credential or access.",
        "rate-limit": "Splitwise is limiting requests. Try again later.",
        unavailable: "Could not load Splitwise data. Try again later."
      }[kind];
    }

    const allTxns = listTransactions(Number.MAX_SAFE_INTEGER);
    const minorUnits = new Map(currencies.map((c) => [c.code, c.minorUnit]));
    const exclusions = listPairExclusions();
    const confirmations = listPairConfirmations();
    const linkedTransferIds = new Set(listCommitmentPaymentLinks().map((l) => l.transactionId));
    const actual = calculateActualMonth(month, allTxns, splitwiseExpenses, minorUnits, exclusions, confirmations, linkedTransferIds);

    suggestions = suggestPairs(month, allTxns, splitwiseExpenses, minorUnits, exclusions, confirmations).map((s) => ({
      bankId: s.bankId,
      splitwiseId: s.splitwiseId,
      bankDescription: s.bankDescription,
      splitwiseDescription: s.splitwiseDescription,
      bankDate: s.bankDate,
      splitwiseDate: s.splitwiseDate,
      currency: s.currency,
      paidFormatted: showAmount(s.currency, s.paidMinor),
      owedFormatted: showAmount(s.currency, s.owedMinor)
    }));

    const autoPairs: ActivityConfirmedPair[] = actual.pairs
      .filter((p) => !p.manual)
      .map((p) => {
        const bankTxn = allTxns.find((t) => t.id === p.bankId);
        return {
          bankId: p.bankId,
          splitwiseId: p.splitwiseId,
          description: p.description,
          date: bankTxn?.txnDate.slice(0, 10) ?? month,
          currency: p.currency,
          owedFormatted: showAmount(p.currency, p.owedMinor),
          manual: false,
          applied: true
        };
      });

    const manualPairs: ActivityConfirmedPair[] = confirmations.flatMap((entry) => {
      const bankTxn = allTxns.find((t) => t.id === entry.bankId);
      const swExp = splitwiseExpenses.find((e) => e.id === entry.splitwiseId);
      if (!bankTxn || !swExp || !(bankTxn.txnDate.startsWith(month) || swExp.date.startsWith(month))) {
        return [];
      }
      const applied = actual.pairs.find(
        (p) => p.manual && p.bankId === entry.bankId && p.splitwiseId === entry.splitwiseId
      );
      return [
        {
          bankId: entry.bankId,
          splitwiseId: entry.splitwiseId,
          description: bankTxn.description,
          date: bankTxn.txnDate.slice(0, 10),
          currency: bankTxn.currencyCode,
          owedFormatted: applied ? showAmount(applied.currency, applied.owedMinor) : null,
          manual: true,
          applied: Boolean(applied)
        }
      ];
    });

    confirmedPairs = [...manualPairs, ...autoPairs];

    rejectedPairs = exclusions.flatMap((entry) => {
      const bankTxn = allTxns.find((t) => t.id === entry.bankId && t.txnDate.startsWith(month));
      const swExp = splitwiseExpenses.find((e) => e.id === entry.splitwiseId);
      if (!bankTxn || !swExp) return [];
      return [
        {
          bankId: entry.bankId,
          splitwiseId: entry.splitwiseId,
          bankDescription: bankTxn.description,
          splitwiseDescription: swExp.description,
          bankDate: bankTxn.txnDate.slice(0, 10)
        }
      ];
    });
  }

  return (
    <ActivityWorkspace
      key={`${month}:${tab}:${initialFilter}:${initialQuery}`}
      tab={tab}
      initialFilter={initialFilter}
      initialQuery={initialQuery}
      month={month}
      monthLabel={formatMonthLabel(month)}
      currencies={currencies}
      baseCurrencyCode={baseCurrency.code}
      categories={categories}
      transactions={transactionRows}
      splitwiseBalances={splitwiseBalances}
      splitwiseError={splitwiseError}
      splitwiseSyncedAt={splitwiseSyncedAt}
      splitwiseExpenses={splitwiseExpenses}
      suggestions={suggestions}
      confirmedPairs={confirmedPairs}
      rejectedPairs={rejectedPairs}
      splitwiseHistorySlot={tab === "splitwise" ? <SplitwiseActivity /> : null}
      errorBanner={errorBanner}
    />
  );
}
