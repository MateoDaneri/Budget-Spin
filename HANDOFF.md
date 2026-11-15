# BudgetSpin — Handoff

> Agent-readable mirror of `HANDOFF.html`. Keep both in sync (see `CLAUDE.md`).
> Architecture, current state, and operational context. Roadmap **state** is the
> source of truth in `DEPLOY-ROADMAP` — don't re-derive from code/git.

## Where the project is
Goal: from a local-only Docker app to a self-hosted production app on a personal
server over Tailscale, behind Traefik. One phase per session.

**Phase 2 done · Phase 3 next (3/9).** Phases 0–2 complete: base hygiene, CI
gates, reproducible hardened image. Next: build & publish the image in CI with
scanning as a gate.

| Aspect | Today |
|---|---|
| Development | Mac + Docker Compose (`docker-compose.yml`) |
| Delivery | Git + SSH over Tailscale (server-side build; CD is Phase 4) |
| Production | Traefik + non-root Next.js container (`docker-compose.prod.yml`) |
| State | SQLite in a persistent Docker volume |

## Runtime architecture (as of Phase 2)
- **Image:** multi-stage Dockerfile. Builder runs `npm ci` + `next build`; final
  stage carries only the Next `standalone` output + `.next/static` + `public` +
  an esbuild-bundled `migrate.mjs`. No devDeps, no toolchain, no `src/`. Base
  `node:24-slim` pinned by digest. The runtime stage applies Debian security updates
  and removes npm, npx, yarn and corepack from the base image (since 2026-11-11);
  the dev compose builds the `builder` stage, which keeps npm.
- **Least privilege:** runs as `USER node` (uid 1000); code is root-owned
  read-only, only `/app/data` is writable.
- **Startup:** `node migrate.mjs && node server.js` (no npm at runtime). The prod
  compose wraps it with a guard that aborts if `BUDGETSPIN_AUTH_SECRET` is unset.
- **Routing:** Traefik labels on the app service; private hostname
  `budget-spin.ts.local` over Tailscale; no host port published.
- **Data:** SQLite at `/app/data/budgetspin.sqlite` in volume
  `budgetspin-prod-data`; created/seeded by `migrate()` on first start; persists
  across deploys. The image contains **no** database (see bitácora OBS-008).
- **Result:** image 1.75 GB → 421 MB (−76%), non-root, reproducible. Verified:
  `whoami` = node, `migrate.mjs` runs standalone, `GET /login` 200.

## App capabilities
**Auth:** single local user `mdaneri` (legacy local-user data migrates to it);
first login initializes the password (hash + salt); session as signed HTTP-only
cookie; credential comparison via `timingSafeEqual` (`src/auth/session.ts`);
routes protected by `proxy.ts`; logout in header. 2FA modeled but **not enforced
yet**.

**API auth model:** every `/api/*` route goes through `proxy.ts`; the
allow/deny decision is `decideAccess` in `src/auth/access-policy.ts` (default
closed). Without a session a page redirects to `/login?next=…` and an API path
gets **401 JSON**. Only `/api/ingest/itau` and `/api/ingest/splitwise` skip the
session (exact path match) because they check their own bearer token.
`/api/fx-rate` also checks the session itself. Form and login errors travel as
fixed codes in `?error=` and pages map them to fixed text
(`src/actions/error-codes.ts`); the query value is never rendered.

**Finance:** recurring income (incl. custom recurrences, e.g. aguinaldo) and
recurring expenses (committed vs optional, custom recurrences); expense
categories and families/groups; dashboard (income, committed/optional spend,
net, category & family breakdown, six-month projection); plans with target
date/amount/currency, sub-purchases/checklist, calculation detail; currency
amounts display in source currency and cycle on click, FX stored per record with
automatic lookup in forms.

## UI refresh — in progress (branch `feat/ui-modern-refresh`, uncommitted)
Not a roadmap phase — a UI/architecture change running in parallel with the
deploy roadmap, kept here per the doc-system convention (architecture/state →
HANDOFF) regardless of roadmap fit.

- Layout switched from a single top bar (`page-shell`/`topbar`) to a sidebar
  shell: `app-layout` > `sidebar` (brand, `NavLinks`, theme toggle + logout) +
  `app-content` > `content-inner` (`Breadcrumb` + page content).
- Unauthenticated render path split into its own `auth-shell`/`auth-topbar`
  (previously the same `topbar` handled both states via conditional
  rendering).
- Nav links extracted from inline JSX in `layout.tsx` into
  `app/components/nav-config.ts`: single source of truth for the 6 routes
  (Overview, Income, Recurring, Plans, Categories, Setup) +
  `isNavLinkActive`/`matchNavLink` helpers.
- `app/components/NavLinks.tsx` (client component, `usePathname`): renders the
  sidebar nav, marks the active link (`is-active` class, `aria-current="page"`).
- `app/components/NavIcon.tsx`: inline SVG icon set keyed by route
  (`NavIconKey`), one path set per nav item.
- `app/components/Breadcrumb.tsx` (client component): shows `Budget / <current
  section>` above page content, driven by `matchNavLink(pathname)`.
- `app/globals.css`: large rework (~787 lines changed) adding the new
  layout/sidebar/breadcrumb/nav-icon classes plus incidental visual polish
  (tables, form fields, status pills, charts) not yet isolated from the
  layout change in the diff.
- **Security note:** no auth-logic change — `getCurrentSession()` in
  `layout.tsx` is the same gate as before; the `auth-shell` vs `app-layout`
  split only changes which markup renders *after* that existing check, not
  what's checked.
- **State:** all of the above is unstaged/untracked on `feat/ui-modern-refresh`
  — not committed, not merged, not part of any roadmap phase.

## Finance integrations — branch `claude/feature-conciliacion`

> **State: merged into main via PR 58 and deployed on 2026-11-10.** Lint, typecheck, the test suite (126 tests) and the production build passed under Node 24 on 2026-11-10 at commit `b71b5de`; the logic has not been checked against real bank or Splitwise data.
> Everything below describes the code as written, not observed behavior. Not a roadmap phase; roadmap state stays in `DEPLOY-ROADMAP`.

The branch adds three things on top of the budget plan: importing bank
purchase/transfer notices from e-mail, persisting Splitwise expenses, and an
*observed spending* view on the dashboard that combines both. It also carries
the refined UI (eight navigation entries, including `/transactions` and
`/splitwise`). The monetary rules of observed spending are in
`FINANCIAL-RULES`; they are not repeated here.

### Data flow (conceptual, not measured data)
```
Mailbox (IMAP, read-only)
  → From + Subject candidate filter      ← trust boundary: sender auth recorded, not enforced
  → Itaú parser (purchase / transfer)
      ├─ ok      → transactions (status = pending, dedup by Message-ID,
      │              sender_auth = pass | fail | none, observation only)
      │              → /transactions: confirm or discard (transaction_reviews)
      │              → observed spending on the dashboard
      └─ failure → quarantine (locator + reason code, no body)

Splitwise API (bearer API key)
  → splitwise_imports (incremental by provider updated_at; full pass at least every 7 days)
  → observed spending on the dashboard → rejected pairs in import_pair_exclusions
```
Pending notices count in observed spending until discarded; transfers are
imported but only purchases enter the calculation.

### New modules
| Path | Role |
|---|---|
| `src/ingest/ingest-itau.ts` | One ingest pass over IMAP (the only mail provider; the Gmail API / OAuth path was removed): processes candidates, inserts as `pending` (dedup by Message-ID), writes an `ingest_runs` row |
| `src/ingest/imap.ts`, `imap-quarantine.ts` | Read-only IMAP by UID window (500 UIDs, 1 MiB per message, up to 10 windows per pass); cursor = `UIDVALIDITY` + last UID in `ingest_cursors`; private JSON quarantine (UID + reason, max 1000) |
| `src/ingest/itau-parser.ts`, `itau-transfer.ts` | Pure parsers. Candidate = sender address in the bank's domain + subject pattern. Defines the fixed quarantine reasons |
| `src/ingest/sender-auth.ts` | Pure parser of `Authentication-Results` (8 KB cap per header, 32 instances, linear scanner, bounded regexes) and the per-notice verdict `pass` / `fail` / `none`; trusted authserv-id from `ITAU_IMAP_AUTHSERV_ID`. Observation only (MEJ-002) |
| `src/ingest/trigger-token.ts` | Bearer token for the trigger routes, from `INGEST_TOKEN` or the private file `/app/data/ingest-token`; invalid or placeholder value → routes answer 503 |
| `src/splitwise/*` | Client (pagination with a time budget and page cap, no item ceiling), credential (env or private file), snapshot store, activity/balance store, `syncSplitwise()` (chooses a full or incremental pass; details in `RUNBOOK`) |
| `src/finance/actual-spending.ts`, `src/actions/reconciliation.ts` | Observed spending and pair rejection (see `FINANCIAL-RULES`) |
| `app/api/ingest/itau`, `app/api/ingest/splitwise` | POST trigger routes: 503 not configured, 401 bad token (constant-time compare), 409 already running (per process), 500 generic failure |
| `app/transactions`, `app/splitwise` | Review screen (confirm/discard, category) and Splitwise page (stored expenses, live balances, activity) |

### New tables
| Table | Holds |
|---|---|
| `transactions` | Imported notices; `kind` purchase / transfer_out / transfer_in; `is_bill_payment` for Itaú Pagos payments ("Pago realizado": amount + collection network such as SISTARBANC, not the biller; recurring key `payment:<network>:<CUR>:<amount>`; bill allocation now requires a confirmed payment profile; equal amounts alone do not identify a service); `is_refund` for reversed purchases ("consumo reembolsado"; they subtract from observed spending); `payment_method` credit / debit for purchases (from the notice subject; rows imported before the column existed were backfilled once: card details → credit, none → debit; null when unknown); `counterparty_bank` + `counterparty_last4` for outgoing transfers (destination as Itaú prints it: bank and last four account digits; Itaú masks the rest and sends no payee name; the source account is never stored); unique per user + Message-ID |
| `recurring_expenses.match_key` | Ties a recurring expense to the movements that pay it: `merchant:<merchant key>` for purchases, `transfer-to:<last4>:<CUR>` for outgoing transfers with a readable destination (a changed amount still matches; the bank name is display-only because Itaú has spelled the same bank differently over time), else `transfer:<CUR>:<amount minor>`. Set by "Make recurring" on `/transactions`, which re-reads amount, currency and date from the stored movement; one active expense per key. Null for expenses entered by hand |
| `bills`, `bill_payments` | Monthly checklist of bills paid by hand (`/bills`): a bill repeats every month (optional amount + currency together, optional due day 1-31); paid is one row per bill + month with a server timestamp. Removing a bill hides it from later months but keeps months where it was paid. Never enters the real net or balance (the money is counted by notices and adjustments) |
| `contacts` | Named transfer destinations (`/transactions` → "Name"): last digits (unique per user; the bank name is not part of the key), name, own-account flag. Digits are re-read from the stored transfer. Display only: no effect on totals |
| `card_payments` | "Aviso de pago de tarjeta de crédito" by Message-ID and date only (the notice body is an image, no amount). Shown on `/bills`; never counted |
| `schema_migrations` | Markers of one-time data steps that must not repeat (today: `payment_method_backfill`); see BITACORA OBS-012 |
| `transaction_reviews` | Confirm/discard decision per transaction; the original import row is kept, the effective status is the decision if any |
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
  category is ignored. Transfers and Splitwise payments get no category.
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
- **Limits**: no place-name list, so a trailing location word is removed only
  in the "id then one word" shape; `MERCADO X CENTRO` and `MERCADO X NORTE`
  stay distinct. A name ending in a number after a word collapses to the word
  (`CAFE 1900` → `cafe`), which can merge unrelated merchants with a short
  shared prefix. Processor prefixes (`PROCESSOR*SHOP`) are not stripped, so each
  shop behind one processor is learned separately. A forged notice (see the
  trust boundary below) cannot create rules, but it is filed by them.

### Activation
Two mutually exclusive ways to schedule the trigger routes: the Compose profiles
`ingest` / `splitwise-ingest` (token in `INGEST_TOKEN`), or
`scripts/activate-sync.py` (token file, containers outside Compose; it refuses
to run if the app has `INGEST_TOKEN` set). Pick one. Procedures in `RUNBOOK`;
unifying them is MEJ-005.

### Trust boundary — bank e-mails: sender authentication recorded, not enforced
A notice is accepted as a bank notice when its single `From` address is in the
bank's domain and its subject matches a known pattern (`isItauAviso`,
`isItauTransfer`). Anyone able to deliver mail to the mailbox can forge such a
notice; it is imported as `pending` and **counted in observed spending until
someone discards it** on `/transactions`. Mailbox authentication does not change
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
  ("Sender unverified") per row and counts pending notices that are not `pass`
  in the page header.
- **Still not enforced:** nothing is blocked or quarantined, and totals are
  unchanged by the verdict. A forged notice still counts in observed spending
  until discarded. Compensating control: review pending notices, starting with
  the labelled ones, before relying on the totals. Enforcement is pending a
  decision after checking real notices (MEJ-002).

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

## Data ownership & volumes
| Location | Volume / file | Role |
|---|---|---|
| Mac, original dev | `budgetspin_budgetspin-data` | Historical records |
| Mac, renamed project | `budgetspin-dev_budgetspin-data` | May be seed-only |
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
- **Open improvement:** migration is hand-written idempotent SQL; `schema.ts`
  (Drizzle) is declared but disconnected from it. Drizzle Kit versioned
  migrations tracked as MEJ-001 (deferred to project close).

## Resume next — exact state as of 2026-06-23
Phase 3 PR #15 **merged** 2026-06-22 (the undici `CVE-2026-12151` risk
acceptance in `.trivyignore-gate` unblocked the gate; SARIF/JSON reporting
stayed unfiltered, evidence still visible). First-ever GHCR publish happened —
private package, tagged by SHA. CI on `main` is green end to end.

**Live issue on `main` right now:** a Dependabot PR (#18) bumped the
Dockerfile's base image `node:24-slim → node:26-slim` and got merged without
review catching that Node 26 is Current, not LTS (verified against
endoflife.date: `isLts: false`, `ltsFrom: 2026-10-28`) — the same mistake
explicitly rejected for Node 25 earlier in the project. **`main` is building
production images on a non-LTS Node right now.** The fix is ready but not yet
merged — see below.

- **Branch `chore/node-lts-discipline` (2 commits, pushed, no PR opened yet):**
  reverts the Dockerfile to `node:24-slim` (freshly re-pulled digest — the old
  digest had gone stale); adds an `ignore` rule (`update-types:
  semver-major`) for the `node` dependency in the `docker` ecosystem of
  `dependabot.yml`, mirroring the manual-review discipline already used for
  npm majors (ESLint 10, TypeScript 6) but structurally this time; adds two
  new scheduled workflows: `node-lts-watch.yml` (monthly, queries
  endoflife.date, opens a tracking issue the day the watched major reaches
  LTS) and `repo-activity-watch.yml` (weekly, opens a tracking issue if no
  commit/PR/issue activity in ≥45 days — proactive, because GitHub
  auto-disables scheduled workflows after 60 days of inactivity and a cron
  run itself does not count as activity).
- **Next action:** open the PR for `chore/node-lts-discipline` against `main`,
  confirm CI green (image job rebuilds on node:24-slim, gate should pass —
  same undici acceptance still applies), then merge.
- **Separately open, NOT part of this branch:** Dependabot PR #20 bumps
  `@types/node` 24.12.4 → 26.0.0 — same Current-vs-LTS class of mistake on the
  npm side. Mateo is closing it manually.
- **Still pending from Phase 3 (not done):** the `image` job is **not yet** a
  required check in branch protection — only the original 3 verification jobs
  are required. Add it once confident in its stability (it can only be added
  after it has run at least once, which it now has).
- **Still deferred, undecided:** whether to add `scanners: vuln` to the gate
  step to exclude Trivy's secret scanning from the image gate (gitleaks
  already covers secrets at the source) — raised mid-Phase-3, never applied.

## Payment profiles and bill allocations

`/bills` manages `payment_profiles`: a user-owned bill, name, confirmed/provisional status, active flag and up to eight alternative rules. Rules compare exact normalized merchant descriptors or a destination's last 3–4 digits plus explicit bank alias and currency. Amount and the owner's card do not identify a payee. Generic Itaú Pagos network notices are excluded from merchant matching. Own destinations are excluded using contacts.

`bill_payment_links` ties one transaction to a bill/month and profile. The user explicitly chooses the period. Linking requires an active confirmed profile, an eligible owned transaction and no matching active profile for another bill, including provisional profiles. One transaction can appear in only one link; one bill/month has at most one link. The operation is atomic and preserves an existing manual paid timestamp. No amounts, accounting totals or transaction review states change. Unlinking preserves the paid checklist; unpaying cascades to its link. Editing rules or deactivating a profile preserves earlier allocations. Changing the bill of a linked profile requires unlinking first. A discarded linked notice remains visible with a review warning.

Profile management includes archived bills without reactivating them. Previously reviewed personal mappings are imported once with `scripts/import-payment-profiles.ts`; values stay outside Git. The private JSON is an input to that command, not a runtime data source. Import retries do not overwrite edits or restore deactivated profiles. Operations and verification: `docs/RUNBOOK.html#payment-profiles`.

Import collision rule: a pre-existing bill/profile name is reused only when its status and normalized rules agree with the reviewed draft. Different rules or statuses fail the complete import transaction without marking success.
