# Financial rules for imported activity

> Agent-readable mirror of `FINANCIAL-RULES.html`. Keep both in sync (see `CLAUDE.md`).
> Describes the "Observed spending" estimate on the dashboard, as implemented in
> `src/finance/actual-spending.ts` (`calculateActualMonth`) and wired in `app/page.tsx`.

**Status:** this logic was merged into main via PR 58 and deployed on 2026-11-10. Lint, typecheck, the test suite (126 tests) and the production build passed under Node 24 on 2026-11-10 at commit `b71b5de`; the logic has not been checked against real bank or Splitwise data. Everything below describes what the code says, not observed
results. Suggestions and manual confirmation (section 7) were added by PR 66;
lint, typecheck, 188 tests and the build passed on the server on 2026-11-11.
The real net and the running balance (section 9) were merged via PR 70
(`792588d`) and deployed on 2026-11-14 after lint, typecheck, 258 tests and
the build passed on the server; not yet checked against real data.

## 1. What observed spending is — and is not

- The recurring budget is a **projection**. Observed spending is a separate,
  **incomplete estimate** for one month. It is shown next to the planned
  expenses and is never subtracted from them. The only place where planned
  and observed figures meet is section 9: the fixed **income** minus observed
  spending.
- It is not a bank statement and not a cash balance. An e-mail notice does not
  prove that a payment settled, and the rules below do not check whether a
  notice is authentic.
- Totals are kept **per original currency**. No exchange rate is applied or
  invented.
- Meaning of each amount: a bank purchase is cash that left the account; a
  Splitwise *paid share* is what the user fronted; an *owed share* is the
  user's own consumption. A settlement between people changes a debt, not the
  expense, so it is never counted again as spending.
- Splitwise balances are shown as the provider returns them; their sign has not
  been independently established and they do not enter the estimate.

## 2. Which records enter the calculation

Both sources are filtered to the selected month by the **first seven
characters** (`YYYY-MM`) of the stored timestamp.

| Source | Included | Excluded before any matching |
|---|---|---|
| Bank notices (`transactions`) | `kind = purchase`, amount > 0, not `discarded`; a **refund** (`is_refund`, from "Aviso de consumo reembolsado") **subtracts** its amount on its own date and never takes part in pairing; an **Itaú Pagos** payment ("Pago realizado", `is_bill_payment`) counts like a purchase; an outgoing transfer (`transfer_out`) **explicitly linked to a commitment** in `commitment_payment_links`, **or explicitly tagged** with a numeric `category_id` (excluding own accounts and Splitwise settlement-linked transfers), counts once on its date (never enters Splitwise pairing). A **card statement payment** notice is recorded by date only (`card_payments`) and never counts: the purchases it pays were already counted | unlinked and untagged transfers (`transfer_out` without a commitment link or category tag, own-account and Splitwise settlement-linked `transfer_out`, and all `transfer_in`), notices discarded on `/transactions`, zero amounts |
| Splitwise (`splitwise_imports`, current account only) | expenses that are not payments and not deleted | payments (settlements) and deleted records |

**Imported notices count immediately.** A bank notice is imported directly as `confirmed` (no manual confirmation step) and stays in the estimate unless someone discards it on `/transactions` (which can be restored).

## 3. Decision flow (conceptual diagram, not measured data)

The HTML version draws this as two flowcharts. They show the automatic rule;
pairs confirmed by hand (section 7) are applied before it, and their two
records skip these flows. Text equivalent:

**One bank purchase** (already inside the included set of section 2):

0. Is it in a pair confirmed by hand (section 7)?
   - Yes, amounts still valid → **paired**: count the **owed share**.
   - Yes, amounts no longer valid → count the **full bank amount** and count
     the pair as omitted.
   - Either way the automatic rule is skipped.
1. Is there **exactly one** Splitwise expense that meets every pairing
   condition of section 4, and the pair has not been rejected?
   - No → count the **full bank amount**.
2. Are the candidate's shares usable — owed share and total convertible,
   owed ≤ total, bank amount ≤ total — and does that Splitwise expense match
   **only this** bank purchase?
   - No → count the **full bank amount**.
   - Yes → **paired**: count the user's **owed share** instead of the bank
     amount (in the bank purchase's currency).

**One Splitwise expense:**

1. Payment (settlement) or deleted? → **never an expense** (dropped in section 2).
2. Already paired with a bank purchase (automatic or by hand)? → counted
   through that pair; nothing more. In a confirmed pair that is no longer
   valid → **omitted**.
3. Are the amounts usable? The user's paid share, owed share and total must all
   convert to the currency's minor unit (section 5), with owed ≤ total and
   paid ≤ total. If the user does not participate, the shares are empty and
   the expense fails here.
   - No → **omitted** (counted in the "unavailable or unsupported" figure).
4. Did the user pay **nothing**, and is there **no** bank purchase with the
   same date prefix, same normalised description and same currency (amount is
   not compared here)?
   - Yes → count the user's **owed share**.
5. Otherwise, if the user paid or owes anything → **ambiguous, left out**
   (counted in the "need a clear match" figure). If both shares are zero,
   nothing is counted or flagged.

Consequences worth knowing:

- An unpaired Splitwise expense that the user paid is left out as ambiguous,
  because the same money may already be in a bank purchase.
- When a pair is rejected, the bank purchase goes back to its full amount and
  the Splitwise expense (whose paid share is > 0) becomes ambiguous.
- If two bank purchases fit the same Splitwise expense, neither pairs: both
  count at full amount and the Splitwise expense becomes ambiguous.
- A pair confirmed by hand wins over the automatic rule. If the bank purchase
  had an automatic candidate, that Splitwise expense is left unpaired and, if
  the user paid part of it, becomes ambiguous.

## 4. Pairing conditions (all required)

| Condition | How the code checks it |
|---|---|
| Same day | the first ten characters of both stored timestamps are equal. The bank's is the e-mail `Date` header converted to UTC; Splitwise's is stored as the provider returns it |
| Same description | after Unicode NFKC normalisation, trimming, collapsing whitespace and lower-casing, both texts are identical and not empty |
| Same currency | identical ISO code |
| Same amount | the user's Splitwise paid share, converted to minor units, equals the bank amount and is > 0 |
| Not rejected | the pair is not in `import_pair_exclusions` |
| Not paired by hand | neither record is in a pair confirmed by hand (`import_pair_confirmations`) |
| Unique on both sides | one candidate for the bank purchase, and that candidate fits only one bank purchase |

## 5. Converting Splitwise amounts

Splitwise amounts are decimal strings. They are converted to integer minor
units using the **minor unit configured for that currency** in the
`currencies` table — the same scale the bank amounts use — without
floating-point arithmetic.

- A currency that is not configured, or whose minor unit is outside 0–6,
  cannot be converted.
- Digits beyond the currency's minor unit are accepted only when they are
  zeros (`1500.00` in a 0-decimal currency). Anything finer is **not rounded**:
  the value is treated as unusable and the expense is omitted.
- Negative values (including refunds) are not converted and are omitted.

## 6. What the dashboard shows

| Figure | Meaning |
|---|---|
| Totals per currency | sum of full bank amounts, paired owed shares and unpaid owed shares |
| Possible matches | pairs where the owed share replaced the bank amount, automatic or confirmed by hand |
| Suggested | near matches waiting for a decision; they do not change any total |
| Need a clear match | Splitwise expenses left out as ambiguous |
| Unavailable or unsupported | Splitwise expenses omitted because the amounts could not be used, plus confirmed pairs that are no longer valid |

## 7. Reviewing pairs

"Review matches" on the dashboard has three short lists. It opens by itself
when there is a suggestion.

| List | Buttons | Effect on totals |
|---|---|---|
| Suggested | **"Same expense"** stores a manual pair; **"Not the same"** stores a rejection | none while suggested |
| Confirmed | **"Undo"** removes the manual pair | owed share replaces the bank amount; "Not applied" when the pair is no longer valid |
| Matched | **"Not the same expense"** on automatic pairs; **"Allow matching again"** on rejected ones | automatic pairs count the owed share |

### When a pair is suggested (all required)

- Both records are in the month's included set (section 2) and the automatic
  rule did not pair them.
- Same currency, and the user's paid share equals the bank amount and is
  above zero.
- The date prefixes (first ten characters of the stored timestamps) are at most **one day** apart. The description is not
  compared.
- Neither record is in an automatic or manual pair, and this pair is not
  rejected.
- The shares are usable (owed ≤ total, bank amount ≤ total).
- **Unique on both sides:** the bank purchase has exactly one such candidate
  and that expense has exactly one such bank purchase. Otherwise nothing is
  suggested.

### Manual confirmation

- Stored in `import_pair_confirmations` (bank transaction, Splitwise account,
  expense), kept across Splitwise syncs and deleted with the bank transaction.
- The server re-reads both records before saving: both must exist, the
  expense must belong to the current Splitwise account, both must be in the
  selected month, in the same currency, at most one day apart, with paid share
  equal to the bank amount and usable shares. Amounts are never taken from the
  form.
- A bank purchase or a Splitwise expense can be in **at most one** confirmed
  pair; a second confirmation for either side is refused.
- Confirmation and rejection of the same pair exclude each other: confirming
  removes the rejection, and rejecting removes the confirmation.
- A confirmed pair counts exactly like an automatic one (owed share instead of
  the bank amount) and takes priority over the automatic rule. It is
  re-checked on every calculation: if the paid share no longer equals the bank
  amount, the shares are no longer usable, or one record left the month, it is
  **not applied**, the bank purchase counts in full and the pair is counted as
  omitted.
- "Undo" returns both records to the automatic rule and to suggestions.

Bank notices are managed separately on `/transactions` (discard or restore).

## 8. Limitations (true in the current code)

- **The automatic rule is exact.** A different spelling of the merchant, or a
  Splitwise date on another day than the bank's UTC date (for example near
  midnight in local time), prevents an automatic pair; such cases appear only
  as suggestions, and only when unique and at most one day apart. Duplicate
  amounts, installments, partial payments and currency conversions are not
  inferred.
- **Month and day boundaries use the stored timestamps' text**, not local time.
  A purchase made late in the evening locally can land in the next UTC day or
  month. Suggestions never cross a month boundary.
- **A manual confirmation is trusted.** Suggestions ignore the description, so
  a wrong "Same expense" replaces the bank amount with the owed share and
  **underestimates** spending until it is undone.
- **Totals are an estimate.** They can be incomplete and need review whenever
  ambiguous or omitted counts are non-zero.
- **Amounts finer than the currency's minor unit are omitted**, not rounded.
- **Imported notices count immediately.** Every imported notice — including
  one that is not genuine — enters the total until discarded on
  `/transactions`. Bank e-mails are accepted by sender address and subject
  when sender authentication is in observation mode (see `HANDOFF`).
- Categories (saved per normalised description and editable on the source
  screens) and the payment method (credit or debit, shown on `/transactions`)
  never change the monetary calculation: a purchase counts on its date either
  way.
- A changed or deleted Splitwise record is recalculated after the next
  successful snapshot; records missing from a provider response are kept, not
  assumed deleted.
- **Editing or deleting an income rewrites past balances.** Incomes have no
  history: an edit changes every past occurrence (a raise entered by editing
  the amount adds the difference to months already in the balance), and a
  deleted income disappears from every month. To change or stop an income, set
  an end date on it and add a new one.
- **The opening date is a UTC day.** It ends at 21:00 Uruguay time (UTC−3),
  like every other date here. A purchase after 21:00 local on the opening day
  is dated the next UTC day and counts; take the bank balance at 21:00 or
  enter the difference as an adjustment.
- **A false imported notice lowers the balance** until it is discarded on
  `/transactions`, because imported notices count immediately (section 2) and
  the sender check is in observation mode. Unverified sender labels on
  `/transactions` are the cue to inspect and discard if needed.
- **Unlinked and untagged transfers do not count** in the net or the balance (so transfers to
  own accounts or friend reimbursements are never miscounted as expenses). Once
  an outgoing transfer (`transfer_out`) is explicitly linked to a commitment in
  `commitment_payment_links`, or explicitly tagged with an expense category
  (when not an own account or Splitwise settlement), it enters spending, net,
  and running balance once on its date. Any other bank transfer must still be
  entered as an adjustment.

## 9. Real net and balance

Implemented in `src/finance/cash-position.ts` (pure functions) and shown in
the "Real net and balance" block of the dashboard. Nothing is stored: both
figures are recomputed from their sources on every page load, so discarding a
notice or confirming a pair changes them immediately.

Both use the observed spending of this document **per original currency**,
with no exchange rate. Each counted amount carries a date: the bank date for a
purchase or a pair, the Splitwise date for an unpaid shared expense (the first
ten characters of the stored timestamp, as in section 8).

| Figure | Formula | Window |
|---|---|---|
| Net this month | fixed income of the month − observed spending of the month | the whole selected month; income dated later in the current month counts (it is fixed) |
| Balance today | opening balance + income − observed spending + adjustments | after the opening date, up to and including today (UTC date) |

- **Opening balance:** one per currency, set on `/balance` with an amount
  (negative allowed) and a date. It is the amount at the **end** of that UTC
  day (21:00 Uruguay time),
  so movements on the opening date itself are not counted again. A currency
  without an opening balance shows no balance. An opening date after today
  shows the opening amount unchanged.
- **Income:** the configured incomes (`/income`), each counted on the dates its
  recurrence produces. It is not confirmed by any notice.
- **Adjustments:** signed amounts with a mandatory note, for anything the
  notices miss (cash, other banks, transfers, refunds). They can be added or
  deleted, not edited.
- **Provisional:** the net shows the month's ambiguous and omitted counts;
  the balance shows the same counts summed over every month since the earliest
  opening date (the first month may include records dated before the opening
  date, so it errs towards flagging).
- **Input checks** (server side): known currency; a real date not after today;
  amounts with at most the currency's decimals (any extra digit is rejected,
  so `1.000` is not read as 1.00); adjustments different from zero.


## Visa statement summaries

A Visa statement is an informational bank document, not a balance adjustment or
ledger transaction: it never alters **Real net & running balance**
(`cash-position.ts`) or **Observed Spending Analytics** (`Where your money went`),
which remain on itemized `calculateActualMonth()` purchases. The app retains the
printed current due date and totals per currency; the issue month is a reference
and does not assert a closing range. Matching values across different currencies
does not convert or sum them. The printed totals are not independently
reconstructed from the statement lines; those lines and the PDF are not persisted.
Identical summaries are grouped for display, so distinct cards with identical
summaries cannot be distinguished; each source email remains idempotent by
Message-ID.

In **Plan vs Observed** (Overview's `Spent vs plan` bar and `/plan-vs-actual`),
the credit card bucket always counts itemized credit-card purchases (never the
statement payment date). When ingested Visa statements provide real closing dates
(`issued_on`), `resolveCardBillingCycle()` windows credit-card purchases by the
card's actual billing cycle (e.g. a closing on `2026-12-03` closes November's
cycle `2026-11-04..2026-12-03`, and December's open cycle starts `2026-12-04`),
guaranteeing zero overlap and zero gaps across months while non-card spending
stays on the calendar month. The printed Visa statement total and closing date
remain informational references only.

## Unified Commitments: Obligations vs Auto Subscriptions vs Category Budgets

Commitments (`commitments`, `commitment_rules`, `commitment_cycles`, `commitment_payment_links`) unify obligations, automatic subscriptions, and category budgets using two orthogonal axes:

- **`payment_mode`:**
  - `manual` (Obligation / Reminder): paid per cycle (`commitment_cycles`) only by explicit user toggle, confirmed strict link, or verified PDF receipt ingest. Bank notices never silently mark an obligation paid.
  - `automatic` (Auto Subscription): observational monthly tracking. Matching transactions populate observed amount, charge date, `price_changed` deltas, and `missed` cues without creating obligations or modifying balances. Excludes discarded notices, refunds, incoming transfers, `<= 0` amounts, own accounts, and (for merchant rules) generic Itaú Pagos notices; only sums transactions matching the commitment's `currency_code`.
  - `budget_only` (Category Budget): compares planned amount against per-`(categoryId, currency)` observed spend computed directly from `calculateActualMonth().contributions` (`categorySpendFromContributions`), so refunds subtract and Splitwise pairs count only the owner's owed share.
- **`budget_role`:** `committed` and `optional` enter monthly projections and Plans (`listBudgetedCommitments()`, requiring non-null amount, currency, and FX rate when non-base); `not_budgeted` tracks reminders (e.g. variable statements) outside planned totals.
- **Credit card payment obligations (`is_card_payment`):** A `manual` commitment can be flagged `is_card_payment = 1` (cleared automatically if switched to another mode). When an Itaú card payment notice (`card_payments`) exists for the month, the obligation is automatically shown as paid with that notice date. When budgeted, `detectCardBilledCommitmentIds()` inspects each active `automatic` subscription's most recent matched eligible transaction (`payment_method = 'credit'`), and `deductCardBilledCommitments()` deducts those credit-card-billed subscriptions per currency from the card payment estimate in `Planned` (`Spent vs plan`, `Planned projection`, 6-month trend, and `Plans`) so total planned equals `max(card_payment_estimate, card_billed_subs)` with zero double-counting across currencies.
- **Currency display (`formatMoney`):** `UYU` renders with `$` (e.g. `$30,000.00`), `USD` renders with `USD` prefix (e.g. `USD 174.77`), and other currencies use standard `Intl.NumberFormat("en")` currency formatting.
- **Ledger-only accounting invariant (unchanged):** Marking a commitment paid, linking a payment, or observing an automatic subscription never alters real net or running balance. The ledger (`transactions`, `splitwise_imports`, `opening_balances`, `balance_adjustments`, `income_items`) remains the sole accounting source of truth.

## Payment identity and explicit commitment allocation

Identity rules (`commitment_rules`) separate **strict settlement** from **observational matching**:

- **Strict settlement (`isStrictSettlementRule`):** Required for `confirmed` rules settling `manual` obligations. Only exact normalized `merchant` descriptors (`bank = ""`, length `3..120`, excluding generic Itaú Pagos notices) or outgoing `transfer` rules with destination last 3–4 digits **plus** non-empty bank alias and currency are strict-eligible. Amount and the owner's card never identify a payee.
- **Observational matching (`matchesObservationalRule`):** Used for `automatic` subscriptions and provisional hints. Supports `merchant_prefix`, `bill_payment`, `transfer_amount`, and bank-less `transfer` rules, none of which can settle a `manual` obligation. Switching a commitment from `automatic` to `manual` automatically downgrades any rule set with non-strict rules to `provisional`.
- **Explicit 1:1 allocation (`commitment_payment_links`):** Linking requires an active `manual` commitment, an active `confirmed` strict rule set, an eligible owned transaction (not discarded, not refund, not incoming, not own account, amount > 0), and no overlapping active rule set on any other active `manual` commitment (even `provisional`). Each transaction supports at most one commitment/month and each commitment/month holds at most one link (`profile` or `receipt`, mutually exclusive at the schema level).
- Linking preserves an existing `paid_at` timestamp; no ledger values or review statuses change. Unlinking removes the link while keeping the cycle paid; unchecking deletes the cycle and cascades its link. A linked notice discarded later is flagged (`linkedDiscarded`) for review without silently unpaying the cycle.

## Itaú PDF receipt ingest (`itau_receipt`)

Imported PDF payment receipts (`Itaúpagos` and `Pago DGI`) are stored in `transactions` with `source = 'itau_receipt'`, `kind = 'purchase'`, `is_bill_payment = 0`, `status = 'confirmed'`, and `txn_date` set to the receipt's local payment date anchored at noon UTC (`YYYY-MM-DDT12:00:00.000Z`) so the calendar day and month never shift across UTC boundaries. On `/transactions` they display as `Receipt` with the short date `YYYY-MM-DD`.

- **Deduplication and immutability:** Each receipt's idempotency key is `"receipt:" + HMAC-SHA256(hmacSecret, canonicalTemplateId)` (never storing raw bank transaction numbers). Re-sending an identical receipt is a pure skip: it does not re-check a commitment that the owner unchecked and does not restore a discarded transaction. A matching key with a different date, amount, currency, or service is recorded as a conflict without overwriting the existing row.
- **One-to-one commitment linking (`commitment_payment_links`):** `ingestReceipts()` resolves active `payment_mode = 'manual'` rows in `commitments` by `billId` (preserving legacy `bills.id` through migration `0007`) or unique normalized `billName`, marks `commitment_cycles` paid (preserving any earlier `paid_at`), and inserts into `commitment_payment_links` (`link_source = 'receipt'`, `rule_id = NULL`). Mutual exclusion with `link_source = 'profile'` is enforced natively by the table's `PRIMARY KEY (commitment_id, month)` and `UNIQUE(transaction_id)`. If the target is missing, archived, ambiguous, or already linked, the transaction is still kept so balance calculations stay accurate and a link warning is surfaced on `/commitments`.
- **Unlinking and unchecking:** Unlinking from `/commitments` removes the `commitment_payment_links` row while keeping `commitment_cycles` marked paid. Unchecking deletes `commitment_cycles` and cascades to `commitment_payment_links`.
- **Double-counting caution:** PDF receipts are not automatically deduplicated against bank e-mail notices. If an e-mail notice also arrives for the same payment, discard one of the two entries on `/transactions` to avoid counting the expense twice in observed spending and balance calculations.

## Splitwise settlement transfer linking

Implemented in `src/finance/splitwise-settlements.ts` (pure engine) and persisted via migration `0011_splitwise_settlement_links`. Links outgoing Splitwise settlements (`payment = 1`, `deleted = 0`, `paid > 0`, `owed = 0`) to outgoing Itaú bank transfers (`kind = 'transfer_out'`, not discarded, not refund, `amount_minor > 0`, not an own account, and not linked to a commitment in `commitment_payment_links`).

- **Zero accounting effect:** Neither Splitwise settlements nor linked settlement transfers enter `calculateActualMonth()` or `balanceByCurrency()`. The owner's owed share was already counted when the underlying Splitwise expenses occurred; linking provides traceability on `/transactions` and surfaces the signed rounding delta (`transferMinor - splitwiseMinor`).
- **Tolerance and date window:** Same currency only, using integer minor-unit arithmetic. Amount tolerance is `5%` of the Splitwise paid share clamped to `[50, 200]` in `UYU` and `[2, 10]` in other currencies (e.g. a `$1,273` UYU settlement matches transfers from `$1,209.35` to `$1,336.65`, covering `$1,270` and `$1,300`). Date window is at most `±3` UTC calendar days.
- **Three-pass deterministic matching (`matchSplitwiseSettlements`):**
  1. `confirmed`: explicit pairs in `splitwise_settlement_links` (unless excluded or invalidated; invalidated confirmations surface as `Stale` so the owner can unlink them).
  2. `auto-mapped`: unlocked pairs where the transfer's `counterparty_last4` is mapped in `contacts.splitwise_counterparty_id` to the settlement's numeric `counterparty_id`, applied only when mutually unique 1:1 on both sides.
  3. `auto-anonymous`: unlocked pairs not mapped to a *different* `splitwise_counterparty_id`, applied only when mutually unique 1:1 on both sides. Provisional anonymous matches never auto-write `contacts.splitwise_counterparty_id`.
- **Anonymous-first naming and explicit learning:** From Splitwise `get_expenses`, only the numeric `counterparty_id` is retained (never provider names or emails). Recipients display as `Anonymous` until the owner names or confirms the link, which atomically persists `splitwise_counterparties` and binds `contacts.splitwise_counterparty_id` (supporting multiple `last4` bank accounts per recipient). Marking a contact `is_own = 1` clears `splitwise_counterparty_id`.
- **Mutual exclusion:** `splitwise_settlement_links` and `splitwise_settlement_exclusions` are mutually exclusive; rejecting a match prevents automatic re-linking until explicitly allowed again.

## Outgoing transfer tags (`\ttransfer:<last4>`) and spending inclusion

Outgoing bank transfers (`kind = 'transfer_out'`) remain excluded from spending by default, but the owner can explicitly tag non-own, non-settlement outgoing transfers with an active expense category so they count toward monthly spending and balance calculations:

- **Destination-keyed rules (`\ttransfer:<last4>`):** Tagging an outgoing transfer stores a rule keyed by `"\ttransfer:" + counterparty_last4` (3–4 digits only) in `import_category_rules`, **never** by the generic description (e.g. `"Transferencia enviada"`). Future imported `transfer_out` rows to the same destination auto-apply that active expense category (`automaticTransferCategory`), and never fall back to `"Other"`.
- **Clearing a tag (`null`):** Setting a transfer's category to `null` clears `transactions.category_id` and removes `\ttransfer:<last4>` from `import_category_rules`, excluding the transfer from spending again.
- **Strict exclusions & automatic cleanup:**
  - Discarded transactions, incoming transfers (`transfer_in`), `Own account` transfers (`contacts.is_own = 1`), and Splitwise settlement-linked transfers (`splitwise_settlement_links`) cannot be categorized.
  - Marking a destination `is_own = 1` (`saveContactForTransaction`) atomically clears `category_id` on all `transfer_out` rows for that `last4` and deletes `\ttransfer:<last4>`.
  - Confirming a Splitwise settlement link (`confirmSettlementLink`) atomically clears `category_id` on the linked transfer and deletes `\ttransfer:<last4>`.
- **Single-pass spending accounting (`calculateActualMonth`):** An outgoing transfer enters `contributions` exactly once when it is in `commitment_payment_links`, **or** when it has a numeric `categoryId`, is not an own-account destination (`ownDestinations`), and is not in `settlementTransferIds`. A transfer that is both commitment-linked and categorized is counted once (no double counting). Unlinked categorized transfers roll into their matching `budget_only` category budget or `Unplanned / Outside plan` in Plan vs Actual.

## Overview UYU / USD Account Switching & FX fail-closed rules

- **In-memory FX cache (`src/finance/fx-rate.ts`):** `fetchLatestFxRate` uses `cache: "no-store"` with a 5 s `AbortSignal.timeout` and a bounded in-memory 6-hour TTL cache (max 64 entries, in-flight deduplication), avoiding Next.js filesystem cache writes (`EACCES` in non-root containers).
- **Per-account UYU / USD Overview (`src/finance/overview-account.ts`, `OverviewWorkspace.tsx`):**
  - Overview displays **native per-account figures** for the selected currency (`UYU` by default); holding `Cmd + Ctrl` (or clicking the header pill / Section 5 currency tabs) switches live between the **`UYU` account** and the **`USD` account** — **never** translating or summing UYU expenses into USD (or vice versa).
  - Switching updates Hero Balance (`Balance · UYU/USD`), Hero Spent (`Spent this month · UYU/USD`), *Where your money went* donut and categories, *Spent vs plan*, and *Spending trends & movements* in lockstep, with zero FX dependency (works even when FX is unavailable).
  - Fail-closed currency isolation: when the selected account (`UYU` or `USD`) has no balance or spending records, Overview renders an explicit empty/setup state for that account instead of silently falling back to the other currency.
- **Unification helpers (`unifyUyuUsdMinor`, `unifiedBalancePosition`, `buildUnifiedSpendingOverview`):**
  - Remain available as fail-closed primitives: if USD activity is non-zero and FX is unavailable, unified totals return `null` instead of fabricating a sum.
  - When at least one opening balance is configured, `unifiedBalancePosition` computes native rows for anchored currencies from their own `asOfDate` and any unanchored `UYU`/`USD` currency's net movements strictly in `(earliestAsOfDate, today]`.

## Automatic historical FX (Itaú Link + Frankfurter backfill, migration `0012`)

Implemented in `src/db/fx-rates.ts`, `src/finance/fx-rate.ts`, and `src/finance/fx-resolver.ts`. Manual `fx_rate_to_base` is now **optional** across Commitments, Income, and Plans (`NULL` = Automatic historical FX; a positive number acts as an explicit manual override). Migration `0012_fx_rates_history` creates the `fx_rates` table and resets existing hardcoded FX overrides to `NULL`.

- **Primary source (Itaú Uruguay first-party XML):** `fetchItauUruguayRates()` fetches `https://www.itau.com.uy/inst/aci/cotiz.xml` (5 s timeout, ≤ 16 KB body limit, strict allowlisted tag extraction with zero XML entity expansion) and snapshots daily quotes into `fx_rates` at most once every 2 hours:
  - `LINK` (`itau_link`) for `USD → UYU` (the online Itaú Link rate applied to payments): **sell rate (`venta`)** is used for expenses/commitments/plans and **buy rate (`compra`)** is used for USD income.
  - `US.D` (`itau`) as secondary USD pizarra quote; `EUR` and `CRUZ` (`BRL`) as Itaú pizarra quotes.
  - `ARGP` (`ARS`) is intentionally skipped because Itaú's physical banknote spread (`0.02 / 0.20`) is ~10× wider than card/interbank ARS; `ARS` resolves via Frankfurter.
- **Historical backfill & offline resilience:** When viewing past months (`month < currentMonth`, anchored at month-end) or currencies not covered by Itaú, `ensureHistoricalFxRate()` checks `fx_rates` first (preferring stored Itaú snapshots on or within 5 days before the anchor date), backfills once from `api.frankfurter.dev/v2/rate/{base}/{quote}?date=YYYY-MM-DD`, and persists the quote to SQLite. If offline, it falls back cleanly to the nearest cached quote without throwing.
