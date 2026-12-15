# BudgetSpin — Handoff

> Agent-readable mirror of `HANDOFF.html`. Keep both in sync (see `CLAUDE.md`).
> Architecture, current state, and operational context. Roadmap **state** is the
> source of truth in `DEPLOY-ROADMAP` — don't re-derive from code/git.

## Where the project is
Goal: from a local-only Docker app to a self-hosted production app on a personal
server over Tailscale, behind Traefik. One phase per session.

**Phase 3 done · Phase 4 next (4/9 phases, 44%).** Phases 0–3 complete: base
hygiene, CI gates, reproducible hardened image, and build & publish in CI
(Trivy gate, SBOM, private GHCR package tagged by SHA). Next: CD — CI triggers
the deploy. Full detail in `DEPLOY-ROADMAP`; do not re-derive state from
code/git.

| Aspect | Today |
|---|---|
| Development | Workstation holds code and orchestrates work; builds, deployment tests, and deploys run on the server (optional local Docker Compose dev setup in `docker-compose.yml`) |
| Delivery | CI builds, scans and publishes `ghcr.io/mateodaneri/budget-spin:sha-<hex>` to GHCR (Phase 3); `docker-compose.prod.yml` now pulls the published image and Phases 4–7 CD/rollback/backup/monitoring templates (`scripts/server-deploy.sh`, `.github/workflows/deploy.yml`, `docker-compose.monitoring.yml`) are merged in local `main` (pending push, CI/server verification, one-time server/GitHub CD setup and live rehearsal) |
| Production | Traefik + non-root Next.js container (`docker-compose.prod.yml`) |
| State | SQLite in a persistent Docker volume |

## Runtime architecture (Phase 2 design, updated to `main`)
- **Image:** multi-stage Dockerfile. Builder runs `npm ci` + `next build`; final
  stage carries only the Next `standalone` output + `.next/static` + `public` +
  an esbuild-bundled `migrate.mjs`. No devDeps, no toolchain, no `src/`. Base
  `node:24-slim` pinned by digest (`sha256:6f7b03f…` on both stages). The
  runtime stage applies Debian security updates and removes npm, npx, yarn and
  corepack from the base image (since 2026-11-11); the dev compose builds the
  `builder` stage, which keeps npm.
- **Statement worker (PR #81):** the builder also installs `gcc` + `libc6-dev`,
  bundles `scripts/statement-worker.ts` into `statement-worker.mjs` with esbuild
  and compiles `scripts/pdf-sandbox.c` into `pdf-sandbox`. The runtime stage
  receives only those two outputs plus `node_modules/pdfjs-dist`; the compiler
  stays in the builder. It also carries `install-provider-secret.mjs`.
- **Least privilege:** runs as `USER node` (uid 1000); app code is root-owned
  read-only so `node` cannot overwrite it, and `/app/data` is the writable
  persistent data directory (container rootfs is not set to `read_only: true`,
  so standard temp paths such as `/tmp` remain writable).
- **Startup:** `docker-compose.prod.yml` wraps `exec node server.js` with a
  guard that aborts if `BUDGETSPIN_AUTH_SECRET` is unset (no npm at runtime);
  `scripts/server-deploy.sh` runs `backup -> node migrate.mjs -> up -d`
  explicitly (Phase 6), while `Dockerfile` keeps `node migrate.mjs && node server.js`
  as its default CMD and request-path helpers in `repository.ts` still invoke
  idempotent `migrate()` as an in-app safeguard.
- **Routing:** Traefik labels on the app service; private hostname
  `budget-spin.ts.local` over Tailscale; no host port published.
- **Data:** SQLite at `/app/data/budgetspin.sqlite` in volume
  `budgetspin-prod-data`; created/seeded by `migrate()` on first start; persists
  across deploys. The image contains **no** database (see bitácora OBS-008).
- **Result (measured at Phase 2 close, 2026-06-15):** image 1.75 GB → 421 MB
  (−76%), non-root, reproducible. Verified: `whoami` = node, `migrate.mjs` runs
  standalone, `GET /login` 200. The size has not been re-measured since the
  integrations and the statement worker were added.

## App capabilities
**Auth:** single local user (`<local-user>`; legacy local-user data migrates to it);
first login initializes the password (hash + salt); session as signed HTTP-only
cookie; credential comparison via `timingSafeEqual` (`src/auth/session.ts`);
routes protected by `proxy.ts`; logout in header. 2FA modeled but **not enforced
yet**.

**API auth model:** every `/api/*` route goes through `proxy.ts`; the
allow/deny decision is `decideAccess` in `src/auth/access-policy.ts` (default
closed). Without a session a page redirects to `/login?next=…` and an API path
gets **401 JSON**. Only `/api/ingest/itau` and `/api/ingest/splitwise` skip the
session (exact path match) because they check their own bearer token.
`/api/fx-rate` also checks the session itself. The proxy verifies the session
cookie's HMAC with `crypto.subtle.verify` (constant time; strict base64url
decoding in `src/auth/session-token.ts`, malformed values fail closed). Every
protected server action, including all of `src/actions/forms.ts`, checks
`getCurrentSession()` itself (auth actions intentionally do not require a prior
session; defense in depth behind the proxy; branch
merged into local `main`, pending CI/server validation). Form and login errors travel as
fixed codes in `?error=` and pages map them to fixed text
(`src/actions/error-codes.ts`); the query value is never rendered.

**Finance:** recurring income (incl. custom recurrences, e.g. aguinaldo) and
recurring expenses (committed vs optional, custom recurrences); unified income
and expense categories (former expense families promoted into expense categories
via expand-only migration `0009_merge_expense_groups_into_categories`, keeping
the legacy `expense_groups` table and nullable `group_id` columns intact for
rollback safety); legacy migrated bills with amounts and valid FX promoted into
`committed` via expand-only migration `0010_budget_migrated_bills`; dashboard (income, committed/optional spend, net, category
breakdown, six-month projection); plans with target date/amount/currency,
sub-purchases/checklist, calculation detail; currency amounts display in source
currency and cycle on click, FX stored per record with automatic lookup in forms.

## UI layout & navigation
Not a roadmap phase. Updated on branch `neon/feature-commitments-gui` (pending CI verification and deployment) to **Paradigm B — Master-Detail Split Workspace**.

- **Two render paths** in `app/layout.tsx`, chosen by `getCurrentSession()`:
  without a session, `auth-shell` > `auth-topbar` (brand + theme toggle) + the
  page (login); with a session, `ToastProvider` > `app-layout` > `sidebar`
  (brand, `NavLinks` with live pending manual-obligation badge, theme toggle +
  sign-out form) + `mobile-navigation` (`MobileNav` 5-tab fixed bottom bar) +
  `app-content` (2-pane `SplitWorkspace`: scrollable center pane + persistent
  right Inspector on desktop, full-screen slide-over sheet on mobile `< 680px`),
  with a "Skip to main content" link first.
- **Single source of truth:** `app/components/nav-config.ts` defines the **5
  top-level destinations** (4 daily workspaces + Settings) and the
  `isNavLinkActive` / `matchNavLink` helpers:

| # | Route | Label | Role | Legacy redirects (`force-dynamic`) |
|---|---|---|---|---|
| 1 | `/` | Overview | Unified dashboard: Real net & balance, Needs Attention queue, Planned projection, clickable Spent vs Plan (opens dedicated full-page `/plan-vs-actual?month=…&currency=…` reconciliation view with variance bridge & movement explorer), embedded Observed Spending analytics (category donut, 6m/12m stacked month-over-month chart with category focus mode, daily cumulative pace, top merchants, inline `CategoryPill` recategorization, Gemini Flash trigger), 6-month trend & Month Summary Inspector | `/spending` → `/?…#spending-breakdown` |
| 2 | `/commitments` | Commitments | Unified Obligations (`Due`), Auto Subscriptions (`Auto`), and Category Budgets (`Budgets`) + Visa statements & Month Evidence Inspector | `/bills` → `/commitments?tab=due`, `/expenses` → `/commitments?tab=auto` |
| 3 | `/transactions` | Activity | Bank & Receipts (Latest 200, search incl. `?q=`, filter pills, `sender_auth` badges, inline auto-save `CategoryPill`) + on-demand `Splitwise` tab (balances, pair reconciliation, `BalanceHistory`) | `/splitwise` → `/transactions?tab=splitwise` |
| 4 | `/plans` | Plans | Savings goals & purchase checklists projected against `listBudgetedCommitments()` | — |
| 5 | `/settings` | Settings | Tabbed workspace for `Balance`, `Income`, `Categories`, and `Setup & Sync` | `/balance` → `/settings?tab=balance`, `/income` → `/settings?tab=income`, `/categories` → `/settings?tab=categories`, `/setup` → `/settings?tab=setup` |

- **Zero-dependency UI kit (`app/components/ui/`) & stylesheet (`app/globals.css`):**
  - `Icons.tsx`: 24×24 stroke SVG icons (replaces removed `NavIcon.tsx`).
  - `ToastProvider.tsx`: accessible `role="status"` toast stack with optional Undo callback.
  - `CategoryPill.tsx`: inline category pill with color dot and fixed-coordinate popover calling `setCategoryInlineAction` via `useTransition` (zero per-row `Save` buttons).
  - `SplitWorkspace.tsx` & `AppShell.tsx`: collapsible left sidebar (icon rail persisted in `localStorage`) and collapsible desktop right inspector (`expandSignal` auto-expands on drill-down), plus mobile Inspector sheet with `← Back`.
  - `app/globals.css`: modular Swiss Precision dark-first + crisp light mode token system (`100dvh` 3-column desktop, `58px` icon rail at `680px–1023px`, 5-tab mobile bottom nav with `safe-area-inset-bottom` at `< 680px`).
- Legacy redirect pages validate `month` (`/^\d{4}-(0[1-9]|1[0-2])$/`) and allowlist `error` codes (`FORM_ERROR_MESSAGES` / `"unexpected"`) before redirecting.
- `/login` lives outside the nav; `/` is active on `/` and its `/plan-vs-actual` drill-down, other links also match their sub-paths.
- **Security note:** navigation is presentation only; hiding a link does not protect a route. Access is decided by `proxy.ts` / `decideAccess` (matcher covers every path except Next static assets and the favicon). All Server Actions in `commitments.ts`, `settings.ts`, `balance.ts`, `bills.ts`, `transactions.ts`, `reconciliation.ts`, `import-categories.ts`, and `forms.ts` verify `await getCurrentSession()` server-side. On `/transactions`, `getSplitwiseBalances()` runs only when `tab === "splitwise"` and after confirming the session.

## Finance integrations — branch `claude/feature-conciliacion`

> **State: merged into main via PR 58 and deployed on 2026-11-10.** Lint, typecheck, the test suite (126 tests) and the production build passed under Node 24 on 2026-11-10 at commit `b71b5de`; the logic has not been checked against real bank or Splitwise data.
> Everything below describes the code as written, not observed behavior. Not a roadmap phase; roadmap state stays in `DEPLOY-ROADMAP`.

The branch adds three things on top of the budget plan: importing bank
purchase/transfer notices from e-mail, persisting Splitwise expenses, and an
*observed spending* view on the dashboard that combines both. It also carried
the refined UI (eight navigation entries at the time, including `/transactions`
and `/splitwise`; ten on `main` today, see "UI layout & navigation"). The monetary rules of observed spending are in
`FINANCIAL-RULES`; they are not repeated here.

### Data flow (conceptual diagram, not measured data)
```
Mailbox (IMAP, read-only)
  → From + Subject candidate filter      ← trust boundary: sender auth recorded, not enforced
  → Itaú parser (purchase / transfer)
      ├─ ok      → transactions (status = confirmed, dedup by Message-ID,
      │              sender_auth = pass | fail | none, observation only)
      │              → /transactions: discard or restore (transaction_reviews)
      │              → observed spending on the dashboard
      └─ failure → quarantine (locator + reason code, no body)

Splitwise API (bearer API key)
  → splitwise_imports (incremental by provider updated_at; full pass at least every 7 days)
  → observed spending on the dashboard → rejected pairs in import_pair_exclusions
```
Imported notices count in observed spending immediately unless discarded; transfers are
imported but only purchases enter the calculation.

### New modules
| Path | Role |
|---|---|
| `src/ingest/ingest-itau.ts` | One ingest pass over IMAP (the only mail provider; the Gmail API / OAuth path was removed): processes candidates, inserts directly as `confirmed` (dedup by Message-ID), writes an `ingest_runs` row |
| `src/ingest/imap.ts`, `imap-quarantine.ts` | Read-only IMAP by UID window (500 UIDs, 1 MiB per message, up to 10 windows per pass); cursor = `UIDVALIDITY` + last UID in `ingest_cursors`; private JSON quarantine (UID + reason, max 1000) |
| `src/ingest/itau-parser.ts`, `itau-transfer.ts` | Pure parsers. Candidate = sender address in the bank's domain + subject pattern. Defines the fixed quarantine reasons |
| `src/ingest/sender-auth.ts` | Pure parser of `Authentication-Results` (8 KB cap per header, 32 instances, linear scanner, bounded regexes) and the per-notice verdict `pass` / `fail` / `none`; trusted authserv-id from `ITAU_IMAP_AUTHSERV_ID`. Mode from `ITAU_IMAP_SENDER_AUTH_MODE`: `observe` (default) or opt-in `enforce` (MEJ-002) |
| `src/ingest/trigger-token.ts` | Bearer token for the trigger routes, from the private file `/app/data/ingest-token` (opened with `O_NOFOLLOW \| O_NONBLOCK`, must be an owner-only regular file — `mode & 0o077 === 0`, recommended `0600` — with a bounded read up to 512 bytes); `INGEST_TOKEN` still wins as a legacy override and must not be set; invalid, oversized, or placeholder value → routes answer 503 |
| `src/splitwise/*` | Client (pagination with a time budget and page cap, no item ceiling), credential (env or private file), snapshot store, activity/balance store, `syncSplitwise()` (chooses a full or incremental pass; details in `RUNBOOK`) |
| `src/finance/actual-spending.ts`, `src/actions/reconciliation.ts` | Observed spending and pair rejection (see `FINANCIAL-RULES`) |
| `app/api/ingest/itau`, `app/api/ingest/splitwise` | POST trigger routes: 503 not configured, 401 bad token (constant-time compare), 409 already running (per process), 500 generic failure |
| `app/transactions`, `app/splitwise` | Imported activity screen (discard/restore, category, recurring, contacts) and Splitwise page (stored expenses, live balances, activity) |

### New tables
| Table | Holds |
|---|---|
| `transactions` | Imported notices; `kind` purchase / transfer_out / transfer_in; `is_bill_payment` for Itaú Pagos payments ("Pago realizado": amount + collection network such as SISTARBANC, not the biller; recurring key `payment:<network>:<CUR>:<amount>`; bill allocation now requires a confirmed payment profile; equal amounts alone do not identify a service); `is_refund` for reversed purchases ("consumo reembolsado"; they subtract from observed spending); `payment_method` credit / debit for purchases (from the notice subject; rows imported before the column existed were backfilled once: card details → credit, none → debit; null when unknown); `counterparty_bank` + `counterparty_last4` for outgoing transfers (destination as Itaú prints it: bank and last four account digits; Itaú masks the rest and sends no payee name; the source account is never stored); unique per user + Message-ID |
| `recurring_expenses.match_key` | Ties a recurring expense to the movements that pay it: `merchant:<merchant key>` for purchases, `transfer-to:<last4>:<CUR>` for outgoing transfers with a readable destination (a changed amount still matches; the bank name is display-only because Itaú has spelled the same bank differently over time), else `transfer:<CUR>:<amount minor>`. Set by "Make recurring" on `/transactions`, which re-reads amount, currency and date from the stored movement; one active expense per key. Null for expenses entered by hand |
| `bills`, `bill_payments` | Monthly checklist of bills paid by hand (`/bills`): a bill repeats every month (optional amount + currency together, optional due day 1-31); paid is one row per bill + month with a server timestamp. Removing a bill hides it from later months but keeps months where it was paid. Never enters the real net or balance (the money is counted by notices and adjustments) |
| `contacts` | Named transfer destinations (`/transactions` → "Name"): last digits (unique per user; the bank name is not part of the key), name, own-account flag. Digits are re-read from the stored transfer. Display only: no effect on totals |
| `card_payments` | "Aviso de pago de tarjeta de crédito" by Message-ID and date only (the notice body is an image, no amount). Shown on `/bills`; never counted |
| `card_statements` | Visa statement summaries (PR #81): issue date, due date and printed totals in UYU and/or USD, primary key user + Message-ID. Shown on `/bills`; never counted. See "Visa statement summaries" below |
| `schema_migrations` | Versioned migration ledger (`name`, `applied_at`, `checksum`) owned by `src/db/migrator.ts`. Records ordered TS migrations (`0001_baseline_tables`, `0002_legacy_column_convergence`, `payment_method_backfill`, `0004_payment_profiles`, `0005_confirm_pending_transactions`) with SHA-256 checksums over each migration's declared `source` descriptor (DDL/step spec; not arbitrary TS helpers outside `source`), failing closed on drift; preserves legacy `payment_method_backfill` rows with `checksum = NULL` (see BITACORA OBS-012) |
| `payment_profiles`, `bill_payment_links` | User-owned recipient recognition rules (exact merchant text, or destination last 3–4 digits + explicit bank alias + currency) and explicit one-to-one links from an eligible transaction to a bill month (`/bills`). See "Payment profiles and bill allocations" below |
| `transaction_reviews` | Discard/restore decision per transaction (`discarded` / `confirmed`); the original import row and its `message_id` deduplication key are kept, and the effective status is `discarded` only when discarded |
| `ingest_cursors`, `ingest_runs` | IMAP cursor per mailbox identity hash; one row per ingest pass (counts, `ok`/`error`, fixed error text) |
| `splitwise_sync_account`, `splitwise_imports` | Pinned Splitwise account + last sync time, update watermark (`updated_watermark`) and last full pass (`full_synced_at`); expenses by account and expense ID (shares as decimal strings) |
| `splitwise_activity_events`, `splitwise_activity_sync`, `splitwise_balance_observations` | Bounded activity feed and balance observations |
| `import_category_rules` | Remembered category per normalized description, plus merchant-level rules (see below) |
| `import_pair_exclusions` | Rejected bank ↔ Splitwise pairs |

### Automatic categorisation
Imported bank purchases and Splitwise expenses get a category on arrival; there
is no suggestion queue. The owner changes it on `/transactions` or `/splitwise`.

- **Lookup order** (`automaticImportCategory`): exact-description rule →
  merchant rule → the expense category "Other". A rule pointing at an inactive
  category is ignored. Incoming transfers (`transfer_in`) and Splitwise payments
  get no category; outgoing transfers (`transfer_out`, non-own and non-settlement)
  can be tagged explicitly and auto-apply future rules by destination
  `\ttransfer:<last4>` (`automaticTransferCategory`, never falling back to "Other").
- **Merchant key** (`src/finance/merchant-key.ts`, pure function): input capped
  at 256 characters, Unicode NFKC, lower-case, split into word tokens
  (punctuation and `*` are separators). Drops one trailing letters-only word
  when it follows a token with digits (location after an id, e.g.
  `…*TEST*00 ABCDE`), then trailing tokens containing digits (store/branch
  numbers, reference or terminal ids). Fewer than 3 characters or no letter →
  no merchant lookup.
- **Learning** (`rememberImportCategory`): only an explicit category change by
  the owner writes rules — one for the exact description, one for the merchant
  key. Last choice wins. Rules never rewrite categories stored on other rows,
  neither for exact nor for merchant matches; they only apply to rows created
  later (or to bank rows still without a category when `migrate()` runs).
- **Storage**: same table, no schema change. Merchant rules use the key
  `"\tmerchant:" + merchantKey`; exact keys are trimmed, so they never start
  with a tab and the two kinds cannot collide.
- **Hardened Gemini Flash categorizer (`src/categorize/gemini.ts`, `src/categorize/run-categorize.ts`):**
  optional Layer-2 classification for uncategorized (`NULL` / `"Other"`) Itaú email purchases.
  Enforces strict trust boundaries:
  - Only `source = 'itau_email'`, `kind = 'purchase'`, `status != 'discarded'`, `is_refund = 0`, `is_bill_payment = 0`, AND `sender_auth = 'pass'` (unverified notices are never sent to the LLM).
  - Zero new npm packages (native `fetch` to Gemini REST API, default model `gemini-3.5-flash-lite`; API key only in `x-goog-api-key` header with `redirect: "error"`, 30s timeout, single bounded retry on transient 503, and typed 401/403/404/429/503 error codes).
  - Sends only sanitized unique merchant names (max 20/batch, max 60 chars, control/bidi/framing chars stripped) — never amounts, dates, card digits, or raw email excerpts.
  - Closed `enum` `responseSchema` (`temperature: 0`, no tools) + fail-closed server-side validation against submitted IDs, active categories, and `GEMINI_MIN_CONFIDENCE` (default `0.75`).
  - Updates only `NULL`/`"Other"` rows (never overwrites human edits), caches accepted decisions in `import_category_rules`, and retroactively applies newly learned rules to historical `NULL`/`"Other"` rows of the same merchant across prior months (`sender_auth = 'pass'` or legacy `NULL`; never `fail`/`none`). Triggered manually from `/` (`categorizeItauWithGeminiAction`) or opt-in after `runItauIngest` via `GEMINI_AUTO_CATEGORIZE=true`.
- **Limits**: no place-name list, so a trailing location word is removed only
  in the "id then one word" shape; `MERCADO X CENTRO` and `MERCADO X NORTE`
  stay distinct. A name ending in a number after a word collapses to the word
  (`CAFE 1900` → `cafe`), which can merge unrelated merchants with a short
  shared prefix. Processor prefixes (`PROCESSOR*SHOP`) are not stripped, so each
  shop behind one processor is learned separately. A forged notice (see the
  trust boundary below) cannot create rules, but it is filed by them.

### Activation
One path (MEJ-005, merged into local `main`, pending CI/server validation and deploy):
the Compose profiles `ingest` / `splitwise-ingest` in `docker-compose.prod.yml`
(which pins top-level `name: budget-spin` so the app container stays
`budget-spin-app-1` regardless of checkout directory name). Both sidecars run as
uid 1000 with a read-only filesystem, no capabilities, `no-new-privileges`, a
PID limit, the digest-pinned curl image and only the internal `ingest-internal`
network (`internal: true`, isolating schedulers from external egress and the
`proxy` network; internal peers on `ingest-internal` can reach each other);
they never mount the data volume or receive provider credentials. The trigger
token is a private host file (`${INGEST_TOKEN_FILE:-./.ingest-token}`) mounted
read-only and passed to curl on stdin; `scripts/install-ingest-token.py`
defaults to `budget-spin-app-1` (overridable via `BUDGETSPIN_APP_CONTAINER`),
resolves the host path (`--token-file` > `INGEST_TOKEN_FILE` env >
`.env.production` > `./.ingest-token`, rejecting an exported empty
`INGEST_TOKEN_FILE=""` when `.env.production` sets a non-empty path), refuses
custom paths inside the repository checkout, serializes runs with a single
app-scoped private exclusive lock
(`~/.local/share/budgetspin/install-token.lock`, mode `0700` dir / `0600` file,
`O_NOFOLLOW`, overridable via `BUDGETSPIN_INSTALL_LOCK_FILE`), stages the host
file before updating `/app/data/ingest-token`, reconciles ambiguous/interrupted
container `docker exec` installs (removing a newly staged token in non-replace
mode or printing an explicit `--replace` recovery command when previous bytes
are unknown), and performs a best-effort rollback of the app token if the final
atomic replace fails. The retired `scripts/activate-sync.py` containers must be
removed before the profiles are started (migration in `RUNBOOK`).

### Trust boundary — bank e-mails: sender authentication recorded, not enforced
A notice is accepted as a bank notice when its single `From` address is in the
bank's domain and its subject matches a known pattern (`isItauAviso`,
`isItauTransfer`). Anyone able to deliver mail to the mailbox can forge such a
notice; it is imported directly as `confirmed` and **counted in observed spending
until someone discards it** on `/transactions`. Mailbox authentication does not change
this: it authenticates access to the mailbox, not the sender.

Merged via PR 65 and deployed on 2026-11-11 (MEJ-002 in
observation mode):

- **Recorded now:** each imported notice gets `transactions.sender_auth` =
  `pass` | `fail` | `none` (NULL for rows imported earlier), computed by
  `src/ingest/sender-auth.ts` from the `Authentication-Results` header of the
  receiving mailbox provider. The header itself is not stored.
- **Which header is trusted:** with `ITAU_IMAP_AUTHSERV_ID` set, the topmost
  instance carrying that authserv-id; instances with any other authserv-id are
  never used. Unset, only the topmost instance (weaker: it relies on the
  provider always adding its own header above anything the sender wrote).
- **Verdict:** `pass` = `dmarc=pass` for the `From` domain, or `dkim=pass`
  signed by the `From` domain or a parent of it; `fail` = `dmarc=fail`,
  `dmarc=pass` for another domain, or dkim results with no aligned pass;
  `none` = no trusted header or no dkim/dmarc result.
- **Shown:** `/transactions` labels `fail` ("Sender check failed") and `none`
  ("Sender unverified") per row and counts non-discarded notices that are not
  `pass` in the page header.
- **Not enforced by default:** in the default `observe` mode nothing is blocked
  or quarantined, and totals are unchanged by the verdict. A forged notice still
  counts in observed spending until discarded. Compensating control: inspect
  labelled unverified notices on `/transactions` and discard any forged one.
- **Opt-in enforcement** (merged into local `main`, pending CI/server validation
  and deploy): `ITAU_IMAP_SENDER_AUTH_MODE=enforce` quarantines every bank notice
  (purchase, transfer, bill payment, card payment) whose verdict is not `pass`,
  with reason `unauthenticated`, before it is parsed or inserted. Unset/blank =
  `observe`; any other value fails the pass before fetching mail and records a
  failed `ingest_runs` row. Turning it on
  is pending a decision after checking real notices (MEJ-002, `RUNBOOK`).

- Other boundaries in the code: the trigger token can only start a pass (it
  never reads data); provider error text is not persisted (fixed strings in
  `ingest_runs`); quarantine stores locators and reason codes, never bodies;
  credential files must be owner-only or they are rejected.
- Closed by PR 63 (merged into main and deployed on 2026-11-11):
  `/api/fx-rate` now requires a session and the proxy no longer skips `api*`
  paths (MEJ-006); `?error=` carries fixed codes, not free text (MEJ-007).

## Real net and balance — branch `claude/feature-neto-y-saldo`

> **State: merged via PR 70 (`792588d`) and deployed on 2026-11-14.** Migration rehearsal added only the two new tables and the previous image left the migrated database unchanged. The rules are in `FINANCIAL-RULES` section 9; this section only maps the code.

Adds, per currency and without exchange rates, the month's **real net**
(fixed income − observed spending) and a **running balance** from an opening
balance. Both are computed on every read; no balance is stored, so they can
never drift from their sources.

Refactors that came with it (one rule, one implementation):
- `src/finance/recurrence.ts`: `listOccurrences(schedule, from, to)` returns
  dates; `countOccurrencesInMonth` is now its length.
- `src/finance/actual-spending.ts`: `calculateActualMonth` returns dated
  `contributions`; `totals` is derived from them.

| Path / table | Role |
|---|---|
| `src/finance/cash-position.ts` | `monthlyNetByCurrency`, `balanceByCurrency` (pure) |
| `src/actions/balance.ts` | Server actions: session check, server-side parsing (`parseSignedMoneyToMinor` rejects extra precision), fixed error codes |
| `app/balance` | Opening balance per currency and adjustments; nav entry "Balance" |
| `app/page.tsx` | "Real net and balance" block with provisional counts |
| `opening_balances` | One row per user + currency: amount at the end of `as_of_date` |
| `balance_adjustments` | Signed, non-zero amount, date and mandatory note; add or delete only |

## Visa statement summaries — PR #81

> **State: merged into `main` via PR #81 (`bc30c61`, 2026-11-14).** Deployment of
> this change is not recorded in the repo docs. Rules in `FINANCIAL-RULES`
> ("Visa statement summaries"); limits and operation in `RUNBOOK`. This section
> only maps the code.

Reads the Visa statement PDF that Itaú e-mails and keeps only its summary: issue
date, current due date and the printed totals per currency. Informational: it
creates no expense, payment or balance movement.

### Flow (conceptual diagram, not measured data)
```
runItauIngest() (purchase pass ends)
  → runStatementIngest()            own cursor + own quarantine; a failure does not rewind purchases
      → statement-imap: read-only configured mailbox (default INBOX), From @itau.com.uy + subject "Envío de estado de cuenta Visa Itaú"
                        mail ≤ 8 MiB, exactly one PDF ≤ 4 MiB, ≤ 5 candidates per window
      → statement-pdf:  spawn pdf-sandbox → node --permission → statement-worker.mjs (PDF.js)
                        stdin = PDF, stdout = summary JSON (≤ 2 KB), 10 s timeout
      → card_statements (user + Message-ID); unreadable → quarantine by UID, retried
  → ingest_runs (source = itau_statement) → warning on /bills
```
Runs at the end of each Itaú pass with its own cursor and quarantine, so a
failure here never rewinds the purchase cursor; the last run's status
(`ingest_runs`, source `itau_statement`) is shown as a warning on `/bills`.

| Path | Role |
|---|---|
| `src/ingest/ingest-statement.ts` | `runStatementIngest()`: retries up to 5 quarantined UIDs, then scans IMAP windows until 5 candidates were handled, the mailbox end, or 10 windows; saves the cursor only after insert or quarantine; writes an `ingest_runs` row (`Statements retained for review.` / `Statement synchronization failed.`) |
| `src/ingest/statement-imap.ts` | Read-only IMAP fetch on the configured mailbox (default `INBOX`); cursor key = SHA-256 of `visa-statement:` + mailbox key, so it never touches the purchase cursor |
| `src/ingest/itau-statement.ts` | Pure: `isItauStatement` (sender + subject), `parseStatementItems` (fixed template, independent anchors, due date must repeat), `validStatementSummary` |
| `src/ingest/statement-pdf.ts` | `readStatementPdf()`: spawns the sandbox with env `NODE_ENV` only, `cwd /tmp`, stderr ignored, generic errors |
| `scripts/statement-worker.ts` | Child process: ≤ 4 MiB input, ≤ 12 pages, ≤ 40,000 text items; PDF.js with eval, scripting, XFA and font loading off |
| `scripts/pdf-sandbox.c` | Launcher: `RLIMIT_AS` 1.5 GiB, CPU 8/10 s, no core dumps, no file writes, 64 fds; `no_new_privs` + seccomp denying sockets and `io_uring_setup` (x86-64 / aarch64 only), then `execv` |
| `src/db/repository.ts` | `card_statements` table, `insertCardStatement` (same Message-ID with different data → `StatementConflictError`), `listCardStatements` (distinct summaries, max 120), `latestCardStatementRun` |
| `app/bills/page.tsx` | "Visa statements" panel: statements due in the month shown, plus the last run's warning |

- **Why a sandbox:** a PDF from an e-mail is untrusted input to a large parser.
  The worker gets no provider credentials (clean env), can read only itself
  and `pdfjs-dist` (Node permission model), cannot write files or open
  sockets, and is killed on time, CPU or output limits. Defense in depth, not a
  guarantee.
- **Not stored:** the PDF, attachment names, body text and statement lines.
- **Limits:** totals are printed figures, not reconciled against the lines;
  identical summaries from different cards collapse into one row on `/bills`.
  Only the Linux image runs it (the sandbox fails closed on other CPU
  architectures and needs Linux seccomp).

## Data ownership & volumes
| Location | Volume / file | Role |
|---|---|---|
| Workstation, original dev | `budgetspin_budgetspin-data` | Historical records |
| Workstation, renamed project | `budgetspin-dev_budgetspin-data` | May be seed-only |
| Server, production | `budgetspin-prod-data` | Production database |

Backups and the dev→prod promotion procedure live in `RUNBOOK`. The database is
the one thing that can't be rebuilt — back up before destructive operations.

## Known constraints & security notes
- Private self-hosting over Tailscale, not public exposure. Still use a strong,
  stable `BUDGETSPIN_AUTH_SECRET` (changing it invalidates sessions) and a strong
  password.
- Never commit `.env.production`. No secrets or personal data in the repo (it is
  public) — see the PII rule in `CLAUDE.md`.
- Single instance behind Traefik; migrate-on-start is fine for one replica.
  Multi-instance would need migrations as a separate step (Phase 6).
- If ever exposed beyond Tailscale: add HTTPS, stricter headers, 2FA (future).
- **Versioned migrations (MEJ-001, merged into local `main`, pending CI/server validation):**
  `migrate()` now delegates DDL and one-time backfills to `src/db/migrator.ts`
  and ordered TypeScript modules in `src/db/migrations/` (bundled directly into
  `migrate.mjs` with zero external `.sql` files). Transactional migrations use
  `BEGIN IMMEDIATE … COMMIT`, resumable migrations preserve OBS-012 chunked
  execution, SHA-256 checksums over each migration's declared `source`
  descriptor fail closed on drift (bundle integrity of helper code remains
  enforced by the immutable image), and `tests/migrations.test.ts` enforces
  bidirectional parity between `src/db/schema.ts` and SQLite. Operational
  inspection and recovery steps are in `RUNBOOK`.

## Pending GitHub settings & open decisions
The node LTS discipline is merged on `main`: the Dockerfile pins
`node:24-slim@sha256:6f7b03f…` on both stages; `.github/dependabot.yml` ignores
`version-update:semver-major` for `node` in the `docker` ecosystem; and the
scheduled workflows `node-lts-watch.yml` (monthly) and `repo-activity-watch.yml`
(weekly) are in `.github/workflows/`. What remains is outside the code and was
not checked against GitHub in this pass (last recorded state):

| Item | Where it lives | State |
|---|---|---|
| Make the `image` job a required check in the `protect-main` ruleset (today the 3 original verification jobs are) | GitHub Settings → Rules | Pending (Phase 3 follow-up) |
| Dependabot Malware alerts | GitHub Settings → Code security | Pending (Phase 1 follow-up in `DEPLOY-ROADMAP`) |
| Native Secret scanning + push protection | GitHub Settings → Code security | Pending (Phase 1 follow-up in `DEPLOY-ROADMAP`) |
| `scanners: vuln` on the Trivy gate step, to leave secrets to gitleaks | `.github/workflows/ci.yml` | Undecided; not applied (no `scanners:` input in `ci.yml`) |

## Payment profiles and bill allocations

`/bills` manages `payment_profiles`: a user-owned bill, name, confirmed/provisional status, active flag and up to eight alternative rules. Rules compare exact normalized merchant descriptors or a destination's last 3–4 digits plus explicit bank alias and currency. Amount and the owner's card do not identify a payee. Generic Itaú Pagos network notices are excluded from merchant matching. Own destinations are excluded using contacts.

`bill_payment_links` ties one transaction to a bill/month and profile. The user explicitly chooses the period. Linking requires an active confirmed profile, an eligible owned transaction and no matching active profile for another bill, including provisional profiles. One transaction can appear in only one link; one bill/month has at most one link. The operation is atomic and preserves an existing manual paid timestamp. No amounts, accounting totals or transaction review states change. Unlinking preserves the paid checklist; unpaying cascades to its link. Editing rules or deactivating a profile preserves earlier allocations. Changing the bill of a linked profile requires unlinking first. A discarded linked notice remains visible with a review warning.

Profile management includes archived bills without reactivating them. Previously reviewed personal mappings are imported once with `scripts/import-payment-profiles.ts`; values stay outside Git. The private JSON is an input to that command, not a runtime data source. Import retries do not overwrite edits or restore deactivated profiles. Operations and verification: `RUNBOOK.html#payment-profiles`.

Import collision rule: a pre-existing bill/profile name is reused only when its status and normalized rules agree with the reviewed draft. Different rules or statuses fail the complete import transaction without marking success.

## Itaú PDF receipt ingest

Local macOS extraction (`scripts/receipt-sync/`) reads `Itaúpagos` and `Pago DGI` PDFs using Apple `PDFKit` (`extract_pdf_lines.swift`, stdin-only, bounded 4 MiB / 5 pages / 40k chars / rotation 0) and pushes minimal sanitized metadata (never PDF bytes, account numbers, references, or local paths) over HTTPS pinned to a verified Tailscale `100.64.0.0/10` IPv4 address (`sync_receipts.py`).

| Component / table | Role |
|---|---|
| `src/ingest/trigger-token.ts` | Dedicated receipt token `receiptIngestToken()` from `/app/data/receipt-ingest-token` (env override `RECEIPT_INGEST_TOKEN`), isolated from `/app/data/ingest-token` (`INGEST_TOKEN`); same fail-closed checks (`O_NOFOLLOW \| O_NONBLOCK`, owner-only `mode & 0o077 === 0`, ≤ 512 bytes) |
| `scripts/install-provider-secret.mjs` | Atomic `0600` secret installer supporting `splitwise` and `receipts` with optional `--replace` (temp file + `fsync` + `link`/`rename`, cleans up temp files on failure) |
| `src/auth/access-policy.ts` | Adds exact route `/api/ingest/receipts` to `TOKEN_AUTHENTICATED_ROUTES` |
| `src/db/migrations/0006_receipt_links.ts` | Adds `bill_receipt_links(bill_id, month, transaction_id UNIQUE, linked_at)` with `ON DELETE CASCADE` from `bill_payments(bill_id, month)` (in parity with `src/db/schema.ts`) |
| `src/ingest/ingest-receipts.ts` | Strict allowlist schema validator (max 50 receipts, fixed `parseFailures` codes), synchronous per-receipt `BEGIN IMMEDIATE` ingest, automatic categorisation, mutual exclusion with `bill_payment_links`, and `ingest_runs` logging (`source = 'itau_receipt'`) |
| `app/api/ingest/receipts/route.ts` | POST-only endpoint: 503 unconfigured → 401 constant-time bearer check → 415 Content-Type → 413 streaming > 64 KiB cap → 400 schema → 409 in-process mutex → 200 summary |
| `app/bills/page.tsx`, `app/bills/PaymentProfiles.tsx`, `app/transactions/page.tsx` | Unified display and unlinking of profile + receipt links on `/bills`, allowlisted receipt-run error alert on `/bills`, and `Receipt` + short date display on `/transactions` |
| `scripts/receipt-sync/` | `extract_pdf_lines.swift`, `sync_receipts.py` (Python 3.9+ stdlib), `config.example.json`, `com.budgetspin.receipt-sync.plist.example` |

## Unified Commitments domain — branch `neon/feature-commitments-gui`

> **State: implemented on branch `neon/feature-commitments-gui` (pending CI verification and deployment).**

Unifies manual obligations (`bills*`), automatic subscriptions (`recurring_expenses` with `match_key`), and category budgets into a single Commitments domain with three orthogonal axes: `payment_mode` (`manual` | `automatic` | `budget_only`), `budget_role` (`committed` | `optional` | `not_budgeted`), and cadence/amount/identity rules.

| Component / table | Role |
|---|---|
| `src/db/migrations/0007_commitments_model.ts` | Expand-only transactional migration adding `commitments`, `commitment_rules`, `commitment_cycles`, and `commitment_payment_links` (mirrored 1:1 in `src/db/schema.ts`, legacy tables preserved for rollback safety). Lossless backfill copies `bills` first preserving `commitments.id = bills.id` and bumps `sqlite_sequence`, copies cycles/profiles/links, and migrates `recurring_expenses` synthesizing rules for all 4 legacy `match_key` formats (`merchant:`, `transfer-to:`, `transfer:<CUR>:<AMT>`, `payment:<net>:<cur>:<amt>`). |
| `src/finance/commitments.ts` | Pure domain engine: rule validation, strict settlement guard (`isStrictSettlementRule`, `matchesStrictRule`) vs observational matching (`matchesObservationalRule`), `categorySpendFromContributions()` from `calculateActualMonth().contributions`, `commitmentsForMonth()`, and 6-month `commitmentHistory()`. |
| `src/db/commitments.ts` | DB layer: CRUD, `listBudgetedCommitments()` (`RecurringExpense[]`-compatible source for Overview & Plans projections), FX/amount & custom-recurrence validation, automatic rule downgrade to `provisional` on `automatic → manual` switch, strict atomic `linkCommitmentPayment()`, `unlinkCommitmentPayment()`, `updateCommitmentExpectedAmount()`, and `createCommitmentFromTransaction()`. |
| `src/ingest/ingest-receipts.ts` | Cutover to resolve active `payment_mode = 'manual'` rows in `commitments` (`billId` / unique normalized `billName`) and write `commitment_cycles` + `commitment_payment_links` (`link_source = 'receipt'`, `rule_id = NULL`), preserving the exact `POST /api/ingest/receipts` contract. |
| `src/actions/commitments.ts`, `src/actions/settings.ts` | Authenticated structured-return (`ActionResult<T>`) Server Actions using fixed error codes in `src/actions/error-codes.ts` (never leaking raw exception text), alongside inline helpers in `transactions.ts`, `import-categories.ts`, and `reconciliation.ts`. |

## Splitwise settlement transfer linking (migration `0011`)

Links outgoing Splitwise settlements (`payment = 1`, `paid > 0`, `owed = 0`) to outgoing Itaú bank transfers (`kind = 'transfer_out'`) for traceability and rounding-delta visibility, with zero accounting effect on observed spending, real net, or running balance.

| Component / table | Role |
|---|---|
| `src/db/migrations/0011_splitwise_settlement_links.ts` | Resumable expand-only migration (mirrored 1:1 in `src/db/schema.ts`) adding `splitwise_imports.counterparty_id`, `contacts.splitwise_counterparty_id`, `splitwise_counterparties`, `splitwise_settlement_links` (1:1 unique indexes + `ON DELETE CASCADE`), and `splitwise_settlement_exclusions`; clears `splitwise_sync_account.full_synced_at` so the next Splitwise sync performs one full pass to backfill historical `counterparty_id` values. |
| `src/splitwise/client.ts`, `src/splitwise/store.ts` | Extracts only the numeric `counterpartyId` on single-recipient active outgoing Splitwise payments (never storing provider names/emails); adds atomic `confirmSettlementLink()`, `removeSettlementLink()`, `setSettlementExclusion()`, and listing helpers scoped to `splitwise_sync_account (singleton = 1)` and `LOCAL_USER_ID`. |
| `src/finance/splitwise-settlements.ts` | Pure integer minor-unit matching engine: `settlementToleranceMinor()` (5% clamped to `[50, 200]` UYU / `[2, 10]` other), `confirmableSettlementLink()` (±3 UTC days), and 3-pass `matchSplitwiseSettlements()` (`confirmed` → `auto-mapped` → `auto-anonymous`) with mutual 1:1 uniqueness and `is_own` / commitment / wrong-counterparty guards. |
| `src/actions/reconciliation.ts`, `app/transactions/page.tsx`, `app/transactions/ActivityWorkspace.tsx` | Authenticated inline actions (`confirmSettlementLinkInlineAction`, `excludeSettlementLinkInlineAction`, `undoSettlementLinkInlineAction`), Bank tab badges + rounding delta + Inspector naming/association flow (disabling commitment tracking on settlement-linked transfers), and Splitwise tab **Settlement transfers** + **Excluded settlements** cards including stale confirmation recovery. |

## Outgoing Transfer Tags & Unified UYU/USD Overview — branch `neon/feature-transfer-tags-overview-uyu`

Enables tagging non-own, non-settlement outgoing bank transfers with expense categories (auto-applied to future transfers by destination `\ttransfer:<last4>`), counts tagged transfers in spending/balance with strict guards, fixes FX caching for non-root containers, and redesigns Overview around unified `UYU` with live `Cmd + Ctrl` USD preview.

| Component / file | Role |
|---|---|
| `src/db/repository.ts`, `src/splitwise/store.ts`, `src/actions/import-categories.ts` | Adds `automaticTransferCategory()`, updates `insertImportedTransaction()` and transactional `setTransactionCategory(id, categoryId \| null)` to learn/delete `\ttransfer:<last4>` (never generic description), rejects discarded/own/`transfer_in`/settlement-linked rows, and clears transfer tags + rules when marking `is_own = 1` or confirming a Splitwise settlement link. |
| `src/finance/actual-spending.ts`, `src/finance/spending-analytics.ts`, `app/{page,plan-vs-actual/page,commitments/page,transactions/page}.tsx` | Adds `ActualMonthTransferGuards` (`ownDestinations`, `settlementTransferIds`) as 8th arg to `calculateActualMonth()` and forwards it from all production call sites; single-pass `inMonthSpendingTransfer` prevents double-counting when a transfer is both commitment-linked and categorized. |
| `src/finance/fx-rate.ts`, `src/finance/display-money.ts`, `src/finance/cash-position.ts`, `src/finance/spending-analytics.ts` | Replaces Next.js filesystem revalidate cache with a 6h in-memory TTL cache + 5s timeout + in-flight deduplication (`clearFxRateCacheForTests`); adds fail-closed `unifyUyuUsdMinor()`, `unifiedBalancePosition()`, and `buildUnifiedSpendingOverview()`. |
| `app/components/ui/CategoryPill.tsx`, `app/transactions/ActivityWorkspace.tsx`, `app/plan-vs-actual/PlanVsActualWorkspace.tsx`, `app/components/OverviewWorkspace.tsx`, `app/components/SpendingAnalyticsSection.tsx`, `app/globals.css` | Adds `allowClear` ("Remove tag (exclude)") on transfer pills, transfer tagging in Activity & Inspector, global `Cmd + Ctrl` USD preview + clickable header pill, and the 6-section Overview hierarchy (2 Hero cards → Where your money went → Needs attention → Spent vs plan → Spending trends & movements → Planned projection & 6-month trend). |

## Overview Native UYU / USD Account Switching — branch `neon/fix-overview-account-switch`

Changes Overview's `Cmd + Ctrl` hold and header pill from FX-translating unified expenses to switching strictly between the native `UYU` account and the native `USD` account with zero cross-currency conversion or silent fallback.

| Component / file | Role |
|---|---|
| `src/finance/overview-account.ts`, `tests/overview-account.test.ts` | Pure account-switch helpers (`resolveInitialOverviewAccount`, `resolveActiveOverviewAccount`, `selectOverviewAccountSlice`) isolating native `UYU` and `USD` balance/spending slices with zero FX dependency and no cross-currency fallback when an account is empty. |
| `app/page.tsx`, `app/components/OverviewWorkspace.tsx`, `app/components/SpendingAnalyticsSection.tsx` | Wires `Cmd + Ctrl` hold and header pill (always enabled, FX-independent) to toggle strictly between `UYU` and `USD` accounts across Hero Balance, Hero Spent, *Where your money went* donut & categories, *Spent vs plan*, and *Spending trends & movements* (synced with Section 5 currency tabs and month links). |
