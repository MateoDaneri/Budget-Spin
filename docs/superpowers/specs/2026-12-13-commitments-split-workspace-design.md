# Design Spec: Unified Commitments Domain & Paradigm B Split Workspace GUI

**Date:** 2026-12-13  
**Branch:** `neon/feature-commitments-gui`  
**Status:** Approved direction + Advisor review (`@thread:thr_u5deiv2eui`) incorporated — ready for implementation

---

## 1. Intent & Goals

BudgetSpin currently suffers from two coupled problems:
1. **Fragmented domain model:** Obligations/reminders (`bills` + `bill_payments` + `payment_profiles` + `bill_receipt_links`) and recurring expenses/subscriptions (`recurring_expenses` + `match_key`) are completely disconnected. An item that is both a fixed monthly cost and a manual payment reminder (e.g. a car installment) must be entered and maintained twice, while automatic subscriptions have no monthly observed-vs-expected tracking panel.
2. **Dated, high-friction GUI:** 10 flat top-level routes, 3,500+ lines of hand-rolled CSS, inline `<select>` + explicit `[Save]` buttons on every transaction row, loud solid-red `[Discard]`/`[Delete]` buttons on every row, `<details><summary>` accordions for every create/edit/confirm action, and no search/filtering on activity lists.

### Goals
- Unify obligations, automatic subscriptions, and category budgets into a single **Commitments** domain with three orthogonal axes: `payment_mode`, `budget_role`, and cadence/amount/identity rules.
- Preserve **100% of existing financial-integrity invariants** (`FINANCIAL-RULES`):
  - Ledger (`transactions`, `splitwise_imports`, `opening_balances`, `balance_adjustments`, `income_items`) remains the **single accounting source of truth**. Marking a commitment paid or observing an automatic subscription **never** alters real net or running balance.
  - **Strict payment evidence** for `payment_mode = 'manual'` obligations: a bank notice or transfer **never** auto-marks an obligation paid silently — only explicit user confirmation/linking, manual toggle, or verified PDF receipt ingest (`itau_receipt`) marks it paid.
  - **Observational tracking** for `payment_mode = 'automatic'` subscriptions: observed transactions populate charged amount, charge date, price-delta warnings, and missing-charge cues without modifying obligations or balances.
- Preserve **rollback-safe expand/contract schema evolution** (`RUNBOOK.md` Phase 6) via additive migration `0007_commitments_model.ts` with lossless backfill and zero drops of legacy tables in this release.
- Preserve **100% backward compatibility** with the macOS PDF receipt sync (`scripts/receipt-sync/` → `POST /api/ingest/receipts`).
- Replace the legacy GUI across **all views** with **Paradigm B — Master-Detail Split Workspace** (Mercury / Linear style):
  - 4 primary daily destinations (**Overview**, **Commitments**, **Activity**, **Plans**) + **Settings** (`Balance`, `Income`, `Categories`, `Integrations`).
  - 3-column desktop workspace (sidebar/rail + scrollable center pane + persistent right Inspector), compact icon rail on medium viewports (`680px–960px`), and 5-tab mobile bottom nav + full-screen slide-over Inspector sheet on `< 680px`.
  - Zero `<details>` form hacks, zero per-row `[Save]` buttons, zero loud red `[Discard]` buttons on rows; instant auto-save category pills, quiet overflow menus, and Undo toasts.
  - Zero new npm runtime dependencies (crisp inline Lucide-style SVG icons + accessible React 19 primitives in `app/components/ui/`), avoiding lockfile churn and supply-chain expansion.

### Non-Goals
- Dropping legacy tables (`bills`, `recurring_expenses`, etc.) — deferred to a later Contract release after rollback window closes.
- Changing real-net / running-balance / Splitwise-pairing math (`src/finance/actual-spending.ts`, `src/finance/cash-position.ts`).
- Introducing multi-user auth, 2FA, or modifying `scripts/receipt-sync/` on macOS.

---

## 2. Domain & Data Model (`0007_commitments_model.ts`)

### 2.1 New Tables (Expand-Only, Mirrored 1:1 in `src/db/schema.ts`)

#### `commitments`
| Column | Type / Constraints | Meaning |
|---|---|---|
| `id` | `INTEGER PRIMARY KEY AUTOINCREMENT` | Commitment ID |
| `user_id` | `TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE` | Owner (`local-user`) |
| `name` | `TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120)` | Display name |
| `payment_mode` | `TEXT NOT NULL CHECK (payment_mode IN ('manual', 'automatic', 'budget_only'))` | `manual` = Obligation/Reminder; `automatic` = Auto Subscription; `budget_only` = Category/Plan envelope without single payee |
| `budget_role` | `TEXT NOT NULL CHECK (budget_role IN ('committed', 'optional', 'not_budgeted'))` | `committed`/`optional` enter projections & Plans; `not_budgeted` = Reminder only (e.g. credit card statement) |
| `category_id` | `INTEGER NOT NULL REFERENCES categories(id)` | Expense category (default `"Other"` for migrated bills) |
| `group_id` | `INTEGER REFERENCES expense_groups(id)` | Expense family (default `"General"`) |
| `currency_code` | `TEXT REFERENCES currencies(code)` | ISO currency; required whenever `amount_minor IS NOT NULL` |
| `amount_minor` | `INTEGER CHECK (amount_minor IS NULL OR amount_minor >= 0)` | Fixed/expected amount in minor units; `NULL` when variable/unknown |
| `fx_rate_to_base` | `REAL` | Stored FX rate when `currency_code != base` and `amount_minor IS NOT NULL` |
| `frequency` | `TEXT NOT NULL DEFAULT 'monthly' CHECK (frequency IN ('weekly', 'biweekly', 'monthly', 'quarterly', 'yearly', 'custom'))` | Recurrence cadence (supports yearly, quarterly, custom, etc.) |
| `custom_interval` | `INTEGER CHECK (custom_interval IS NULL OR custom_interval > 0)` | Custom recurrence interval |
| `custom_unit` | `TEXT CHECK (custom_unit IS NULL OR custom_unit IN ('weeks', 'months', 'years'))` | Custom unit |
| `custom_anchor` | `TEXT CHECK (custom_anchor IS NULL OR custom_anchor IN ('day_of_month', 'day_of_week'))` | Custom anchor |
| `custom_day_of_month` | `INTEGER CHECK (custom_day_of_month IS NULL OR custom_day_of_month BETWEEN 1 AND 31)` | Custom day of month |
| `custom_day_of_week` | `INTEGER CHECK (custom_day_of_week IS NULL OR custom_day_of_week BETWEEN 0 AND 6)` | Custom day of week |
| `due_day` | `INTEGER CHECK (due_day IS NULL OR due_day BETWEEN 1 AND 31)` | Day of month due (used for `manual` reminders) |
| `start_date` | `TEXT NOT NULL` | `YYYY-MM-DD` active start |
| `end_date` | `TEXT` | Optional `YYYY-MM-DD` active end (e.g. installment end) |
| `is_active` | `INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1))` | Soft-archive flag |
| `legacy_bill_id` | `INTEGER` | Optional provenance pointer to migrated `bills.id` |
| `legacy_expense_id` | `INTEGER` | Optional provenance pointer to migrated `recurring_expenses.id` |
| `created_at` | `TEXT NOT NULL` | ISO timestamp |
| `updated_at` | `TEXT NOT NULL` | ISO timestamp |

Additional table CHECK: `(amount_minor IS NULL OR currency_code IS NOT NULL)`.  
Indexes:
- `CREATE INDEX IF NOT EXISTS commitments_owner_idx ON commitments(user_id, is_active)`
- `CREATE UNIQUE INDEX IF NOT EXISTS commitments_legacy_bill_idx ON commitments(user_id, legacy_bill_id)` (SQLite allows multiple NULLs while enforcing 1:1 provenance)
- `CREATE UNIQUE INDEX IF NOT EXISTS commitments_legacy_expense_idx ON commitments(user_id, legacy_expense_id)`
- **Schema parity note (`tests/migrations.test.ts`):** zero SQL comments inside `CREATE TABLE (...)` bodies; exact verbatim CHECK expressions and column ordering mirrored in `src/db/schema.ts`.

#### `commitment_rules`
Unifies `payment_profiles` and `recurring_expenses.match_key` into one identity layer:
| Column | Type / Constraints | Meaning |
|---|---|---|
| `id` | `INTEGER PRIMARY KEY AUTOINCREMENT` | Rule set ID |
| `user_id` | `TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE` | Owner |
| `commitment_id` | `INTEGER NOT NULL REFERENCES commitments(id) ON DELETE CASCADE` | Target commitment |
| `name` | `TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120)` | Rule label |
| `status` | `TEXT NOT NULL CHECK (status IN ('confirmed', 'provisional'))` | Provisional rules display candidates but cannot settle a manual obligation |
| `rules_json` | `TEXT NOT NULL CHECK (json_valid(rules_json))` | Array of 1–8 `CommitmentRule` objects |
| `is_active` | `INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1))` | Soft-deactivate flag |
| `legacy_profile_id` | `INTEGER` | Provenance pointer to migrated `payment_profiles.id` |
| `created_at` | `TEXT NOT NULL` | ISO timestamp |
| `updated_at` | `TEXT NOT NULL` | ISO timestamp |

Index: `commitment_rules_owner_idx(user_id, commitment_id)`.

**Rule JSON union (`CommitmentRule`):**
1. `{ kind: "merchant", value: string, bank: "", currencyCode: string }` — exact normalized merchant descriptor (`identityText`), `value.length >= 3`, excludes `isBillPayment`. **Strict-eligible** (valid for both manual obligation confirmation and auto-subscription observation).
2. `{ kind: "transfer", value: string (3–4 digits), bank: string, currencyCode: string }` — outgoing transfer to `counterpartyLast4` (excluding `contacts.is_own = 1`). **Strict-eligible ONLY when `bank` is non-empty** and matches normalized `counterpartyBank`; bank-less migrated `transfer-to:<last4>:<cur>` rules are **observational-only** and stored as `provisional`.
3. `{ kind: "merchant_prefix", value: string, bank: "", currencyCode: string }` — normalized leading words (`merchantKey()`), e.g. `spotify *subscr`. **Observational-only** (never eligible for strict manual obligation settlement).
4. `{ kind: "bill_payment", value: string, bank: "", currencyCode: string, amountMinor: number }` — legacy migrated `payment:<net>:<cur>:<amt>` (parsed from right: last two segments = `cur`, `amt`, guarded `Number.isSafeInteger && > 0`). **Observational-only** (never eligible for strict manual settlement).
5. `{ kind: "transfer_amount", value: "", bank: "", currencyCode: string, amountMinor: number }` — legacy migrated `transfer:<CUR>:<AMT>` (for transfers without readable `counterparty_last4`). **Observational-only** (`provisional`, never eligible for strict manual settlement).

**Strict settlement guard (`isStrictSettlementRule`):**
- Only `kind === "merchant"` (`bank === "" && value.length >= 3`) or `kind === "transfer"` (`/^\d{3,4}$/.test(value) && bank.length >= 1`) are strict-eligible.
- `linkCommitmentPayment()` requires `commitment.paymentMode === "manual"`, `ruleSet.isActive`, `ruleSet.status === "confirmed"`, `matchesStrictRule(ruleSet, txn, ownDestinations)`, and **no** other active `manual` commitment's active rule set (even `provisional`) matching `txn`.
- Switching `automatic` → `manual` automatically downgrades any rule set containing non-strict rules to `status = 'provisional'`. Switching `manual` → `automatic`/`budget_only` preserves historical `commitment_cycles`.

#### `commitment_cycles`
Records paid state per `(commitment_id, month)` for `manual` obligations:
- `commitment_id INTEGER NOT NULL REFERENCES commitments(id) ON DELETE CASCADE`
- `month TEXT NOT NULL` (`YYYY-MM`)
- `paid_at TEXT NOT NULL`
- `PRIMARY KEY (commitment_id, month)`

#### `commitment_payment_links`
Unified 1:1 link between a settled obligation cycle and a transaction (`profile` or `receipt`), enforcing mutual exclusion natively at the schema level:
- `commitment_id INTEGER NOT NULL`
- `month TEXT NOT NULL`
- `transaction_id INTEGER NOT NULL UNIQUE REFERENCES transactions(id)`
- `link_source TEXT NOT NULL CHECK (link_source IN ('profile', 'receipt'))`
- `rule_id INTEGER REFERENCES commitment_rules(id)`
- `linked_at TEXT NOT NULL`
- `PRIMARY KEY (commitment_id, month)`
- `FOREIGN KEY (commitment_id, month) REFERENCES commitment_cycles(commitment_id, month) ON DELETE CASCADE`
- `CHECK ((link_source = 'profile' AND rule_id IS NOT NULL) OR (link_source = 'receipt' AND rule_id IS NULL))`

### 2.2 Lossless Backfill in `0007_commitments_model.ts`
`0007_commitments_model.ts` uses `mode: "transaction"` (wrapped in `BEGIN IMMEDIATE … COMMIT` by `migrator.ts` — `up(db)` MUST NOT start a nested transaction). `migration.source` includes both the DDL SQL and a canonical backfill descriptor so the SHA-256 checksum covers both.

Backfill sequence:
1. **Repository lifecycle integration (`src/db/repository.ts`):**
   - Add `"commitments"` and `"commitment_rules"` to `childTables` in `migrateLegacyLocalUser()` (runs after `runMigrations(db)`).
   - Update `assignDefaultExpenseGroup()` and `deactivateExpenseGroup()` to update `commitments` alongside `recurring_expenses`.
2. **Scoped fallback category/group creation (never touching empty DBs so `seedDefaults()` stays intact):**
   - Resolve/create `"Other"` (`type = 'expense'`, `is_active = 1`, `lower(name) = 'other'`, `sort_order = 9999`) **only** for `DISTINCT user_id FROM bills`.
   - Resolve/create `"General"` **only** for users present in `bills` or `recurring_expenses WHERE group_id IS NULL`.
3. **Backfill `bills` first preserving `commitments.id = bills.id`:**
   - `INSERT INTO commitments (id, ...) SELECT id, ... FROM bills`: `payment_mode = 'manual'`, `budget_role = 'not_budgeted'`, `frequency = 'monthly'`, `due_day = bills.due_day`, `start_date = CASE WHEN created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*' THEN substr(created_at, 1, 10) ELSE '1970-01-01' END`, `is_active = bills.is_active`, `legacy_bill_id = bills.id`.
   - Bump `sqlite_sequence` for `commitments` to at least `COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'bills'), 0)` so previously deleted bill IDs are never reused.
4. Migrate `bill_payments` → `commitment_cycles` (1:1 via `bill_id = commitments.id`).
5. Migrate `payment_profiles` → `commitment_rules` (preserving `status`, `rules_json`, `is_active`, `legacy_profile_id`).
6. Migrate `bill_payment_links` → `commitment_payment_links` (`link_source = 'profile'`, mapping `profile_id` via `legacy_profile_id`).
7. Migrate `bill_receipt_links` → `commitment_payment_links` (`link_source = 'receipt'`, `rule_id = NULL`, `INSERT OR IGNORE`).
8. **Backfill `recurring_expenses` without explicit `id`:**
   - Normalize `description` into `1..120` chars (`CASE WHEN length(trim(description)) = 0 THEN 'Recurring #' || id ELSE substr(trim(description), 1, 120) END`), and apply the same cap to synthesized `commitment_rules.name`.
   - `payment_mode = CASE WHEN match_key IS NOT NULL THEN 'automatic' ELSE 'budget_only' END`, `budget_role = CASE WHEN is_optional = 1 THEN 'optional' ELSE 'committed' END`, `group_id = COALESCE(re.group_id, defaultGroupId)`, `legacy_expense_id = re.id`.
   - Synthesize active `commitment_rules` when `match_key IS NOT NULL`:
     - `merchant:<key>` → `status = 'confirmed'`, `[{ kind: "merchant_prefix", value: key, bank: "", currencyCode }]`
     - `transfer-to:<last4>:<cur>` → `status = 'provisional'`, `[{ kind: "transfer", value: last4, bank: "", currencyCode: cur }]`
     - `transfer:<cur>:<amt>` → `status = 'provisional'`, `[{ kind: "transfer_amount", value: "", bank: "", currencyCode: cur, amountMinor }]`
     - `payment:<net>:<cur>:<amt>` (parsed from right) → `status = 'provisional'`, `[{ kind: "bill_payment", value: net, bank: "", currencyCode: cur, amountMinor }]`

### 2.3 Projections, Observed Tracking, FX Validation & Receipt Ingest
- **Sole runtime source of truth:** All app pages, new Server Actions, and `ingestReceipts()` read/write `commitments*`. No UI path writes to `bills*` or `recurring_expenses`.
- **FX & amount enforcement (`saveCommitment`):** Whenever `budget_role !== 'not_budgeted'`, require `amount_minor !== null`, `currency_code !== null`, and when `currency_code !== baseCurrency.code`, require finite `fx_rate_to_base > 0` (fixed error codes `missing-field` / `invalid-amount` / `invalid-fx-rate`). Prevents 500 crashes in `calculateMonthMetrics()` / `calculatePlanProjection()`.
- **Projections (`calculateMonthMetrics`, `plannedExpenseByCurrency`, `calculatePlanProjection`):**
  - Read via `listBudgetedCommitments()` (`is_active = 1 AND budget_role != 'not_budgeted' AND amount_minor IS NOT NULL AND currency_code IS NOT NULL`).
- **Monthly Commitments Engine (`src/finance/commitments.ts`, pure functions):**
  - `commitmentsForMonth({ month, today, commitments, cycles, rules, links, transactions, ownDestinations, categorySpendByCurrency })`:
    - Visibility: `(commitment.isActive && occurrences > 0) || hasCycleInMonth` (archived commitments never leak into future months; paid historical cycles remain visible).
    - For `manual`: returns cycle `paidAt`, `link` (`profile` or `receipt`, with discarded-transaction warning if linked txn was later discarded), and `detectedCandidates` (unlinked eligible transactions matching an active rule, flagging ambiguous multi-commitment matches).
    - For `automatic`: excludes `status === "discarded"`, `isRefund`, `kind === "transfer_in"`, `amountMinor <= 0`, `ownDestinations`, and (for `merchant`/`merchant_prefix`) `isBillPayment`; only sums `observedTransactions` matching `commitment.currencyCode`; compares `actualAmountMinor` against `commitment.amountMinor * occurrencesInMonth`; classifies `expected` vs `missed` deterministically using `today` (`YYYY-MM-DD`).
    - For `budget_only`: uses per-`(categoryId, currency)` observed spend computed from `calculateActualMonth().contributions` (so refunds subtract and Splitwise pairs count owed share, reconciling 1:1 with Overview's `Spent vs plan`).
    - Computes 6-month trailing history per commitment (`trailingMonths(month, 6)`) using full transaction history (`listTransactions(Number.MAX_SAFE_INTEGER)`).
- **PDF Receipt Ingest (`src/ingest/ingest-receipts.ts`):**
  - Keeps the exact `POST /api/ingest/receipts` JSON contract and security controls.
  - Because `0007` preserves `commitments.id = bills.id` and bumps `sqlite_sequence`, `billId` resolves purely by `WHERE id = ? AND user_id = ? AND is_active = 1 AND payment_mode = 'manual'` (zero cross-commitment collision risk).
  - `billName` resolves by unique active `commitments` (`payment_mode = 'manual'`) matching normalized `name`.
  - Inserts into `commitment_cycles` (`ON CONFLICT DO NOTHING`) and `commitment_payment_links` (`link_source = 'receipt'`, `rule_id = NULL`), returning `linkWarnings++` if already linked.
- **Next.js 16 / React 19 & Server Action guardrails:**
  - Auth check `if (!(await getCurrentSession())) redirect("/login")` runs **outside** `try/catch` (or returns `{ ok: false, errorCode: "unauthorized" }` for structured client actions) so `NEXT_REDIRECT` is never swallowed.
  - All error codes (redirect and structured) use fixed slug keys in `src/actions/error-codes.ts` (never raw `error.message`).
  - On `/transactions`, call `getSplitwiseBalances()` **only** when `tab === "splitwise"` and after confirming `getCurrentSession()`.
  - Never use `useSearchParams()` without `<Suspense>`; read `await searchParams` in each `force-dynamic` `page.tsx` and pass plain serializable props (no `Map`/`Set`, no `src/db/*` imports in `"use client"`).
  - Never sync props into `useState` via `useEffect` (avoids `react-hooks/set-state-in-effect` under `eslint . --max-warnings 0`); derive active selection from props and key Inspector edit forms by `selected.id`.
  - Legacy redirect pages (`/bills`, `/expenses`, `/splitwise`, `/balance`, `/income`, `/categories`, `/setup`) are `force-dynamic` and forward validated `month` and allowlisted `error` codes.
  - Preserve `GET /login` HTTP 200 smoke check styling, `MoneyStack` accessibility, `app/splitwise/Activity` export, `RECEIPT_RUN_ALERTS` / `latestCardStatementRun()` warnings on `/commitments`, and `sender_auth` badges directly on Activity rows.

---

## 3. Paradigm B Split Workspace GUI Architecture

### 3.1 Navigation & Routes
4 daily destinations + Settings (with clean server redirects from legacy URLs so bookmarks never 404):

| Primary Route | Label | Legacy Redirects | Center Pane | Right Inspector |
|---|---|---|---|---|
| `/` | **Overview** | — | Real net & balance by currency, Needs Attention queue (deep links), Spent vs Plan bars, 6-month trend & spend mix | December summary (Obligations progress, Subscriptions charged/alerts, Sync health) |
| `/commitments` | **Commitments** | `/bills` → `/commitments?tab=due`, `/expenses` → `/commitments?tab=auto` | Month picker, tabs (`All`, `Due`, `Auto`, `Budgets`), search, grouped rows (`Pending`, `Paid`, `Auto Subscriptions`, `Budgets`), Visa statements section on `Due` | Selected commitment details, December evidence & primary CTA (`Confirm & link` / `Mark paid` / `Update expected amount`), inline edit mode, identity rules manager, 6-month history bars, or Create New Commitment form |
| `/transactions` | **Activity** | `/splitwise` → `/transactions?tab=splitwise` | Tabs (`Bank & Receipts`, `Splitwise`), live search, filter pills (`All`, `Untracked`, `Tracked`, `Unverified`), clean rows with **instant auto-saving Category pill popover** (no `Save` button) | Full transaction metadata, sender-auth verdict (`pass`/`fail`/`none`), auto-saving category select, transfer contact naming, 1-click **Track as Obligation / Auto Sub**, quiet Discard + Undo toast; on Splitwise tab: pair confirmation (`Same expense` / `Not the same`) |
| `/plans` | **Plans** | — | Goal cards with progress bars & interactive purchase checklist | Selected plan scenario fit (Base vs Optional), 6-month inputs breakdown, add purchase / edit / create plan forms |
| `/settings` | **Settings** | `/balance` → `/settings?tab=balance`, `/income` → `/settings?tab=income`, `/categories` → `/settings?tab=categories`, `/setup` → `/settings?tab=setup` | Tabs (`Balance`, `Income`, `Categories & Families`, `Setup & Sync`) | Selected item editor / create form / integration health & security overview |

### 3.2 Layout, Responsive Behavior & Interaction Primitives
- **Shell (`app/layout.tsx` + `app/components/AppShell.tsx`):**
  - Desktop (`>= 1024px`): 3-column fixed-viewport Split Workspace (`196px` sidebar + scrollable center pane + `320px` right Inspector).
  - Medium (`680px–1023px`): `56px` icon rail + scrollable center pane + `280px` right Inspector.
  - Mobile (`< 680px`): single-column scrollable view + fixed 5-tab bottom navigation (`Overview`, `Commit`, `Activity`, `Plans`, `Settings`) + tapping any item opens the Inspector as a full-screen slide-over sheet with a `← Back` header button.
- **UI Kit (`app/components/ui/` — zero external UI dependencies):**
  - `Icons.tsx`: crisp 24×24 stroke Lucide-style SVG icons.
  - `ToastProvider.tsx`: accessible `role="status"` toast stack with optional **Undo** callback (used for category save, discard/restore, mark paid/pending, unlink).
  - `CategoryPill.tsx`: inline category pill with color dot + keyboard-accessible popover that immediately invokes the authenticated Server Action via `useTransition` (no `Save` button, optimistic visual state, error rollback + toast).
  - `SplitWorkspace.tsx`: reusable 2-pane (`center` + `inspector`) layout component managing mobile sheet open/close state cleanly.
- **Design System (`app/globals.css`):**
  - Replaces the 3,532-line legacy stylesheet with a clean, compact, modular CSS token & component system (~500–700 lines) implementing the Paradigm B Swiss Precision dark-first + crisp light mode palette (`--bg`, `--bg-sub`, `--surface`, `--surface-2`, `--line`, `--accent`, `--ok`, `--warn`, `--danger`, `--purple`), `tabular-nums`, and accessible focus rings.
- **Security Invariants in UI & Actions:**
  - Every new or updated Server Action in `src/actions/commitments.ts`, `src/actions/transactions.ts`, `src/actions/forms.ts`, `src/actions/balance.ts`, `src/actions/import-categories.ts`, `src/actions/reconciliation.ts` calls `await getCurrentSession()` server-side and returns structured `{ ok: true } | { ok: false, errorCode }` (or fixed-code redirects) — never trusting client amounts or rendering raw error strings from URL params.
  - `src/auth/access-policy.ts` continues default-closed protection for `/commitments`, `/settings`, and all legacy paths; `/api/ingest/receipts`, `/api/ingest/itau`, `/api/ingest/splitwise` keep their exact bearer-token boundaries.
  - Unverified bank notices (`sender_auth = 'fail' | 'none'`) remain prominently flagged in both **Overview → Needs Attention** and **Activity**.

---

## 4. Verification & Deployment Plan

1. **Automated checks on `omarchy` / CI (`TZ=America/Montevideo`, Node 24):**
   - `npm run typecheck`
   - `npm run lint` (`--max-warnings 0`)
   - `npm test` (all existing tests updated + new tests covering migration `0007` backfill & schema parity, commitments domain engine, strict manual evidence vs observational auto tracking, receipt ingest to commitments, and new server actions)
   - `npm run build`
2. **Migration rehearsal against a realistic / production-shaped SQLite snapshot:**
   - Verify `0007_commitments_model` upgrades a v6 DB containing bills, bill_payments, payment_profiles, bill_payment_links, bill_receipt_links, recurring_expenses, and transactions cleanly, idempotently, with `PRAGMA integrity_check = ok` and zero data loss.
3. **Advisor review** of both the design spec (now) and the final implementation diff (before PR merge).
4. **Docs sync (HTML + MD):** update `HANDOFF`, `FINANCIAL-RULES`, and `RUNBOOK` in the same PR.
5. **PR → Green CI → Merge → Live CD Deploy verification** (`gh run watch` on CI + Deploy workflows, confirming live container health on `omarchy`), then worktree cleanup and Projects Dashboard handoff in `review`.
