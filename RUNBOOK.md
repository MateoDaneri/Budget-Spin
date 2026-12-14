# BudgetSpin — Runbook

> Agent-readable mirror of `RUNBOOK.html`. Keep both in sync (see `CLAUDE.md`).
> Operational commands, deployment flow, SQLite backup/restore, data promotion,
> and failure diagnosis for the self-hosted service (Tailscale + Traefik).
> Placeholders: `$DEPLOY_USER`, `$SERVER_TS_HOST` (server Tailscale name),
> `/path/to/...` — no real infra identifiers in the repo.

## Assumptions
- Docker and Docker Compose installed and running.
- Supported app path is the repository root.
- Local dev uses `docker-compose.yml`; production uses `docker-compose.prod.yml`.
- App listens on port 3000 inside the container; data is SQLite.
- Local data in Docker volume `budgetspin_budgetspin-data`; production data in
  `budgetspin-prod-data`.
- `BUDGETSPIN_AUTH_SECRET` signs session cookies — keep it stable between
  restarts; changing it logs out existing sessions.
- Automatic FX lookup needs outbound HTTPS to `https://api.frankfurter.dev`.

## Local development
```bash
docker compose up --build        # run; open http://localhost:3000
docker compose down              # stop
docker compose restart app       # restart
docker compose logs -f app       # logs
docker compose run --rm app npm run db:migrate   # migrations
docker compose run --rm app npm test             # tests
docker compose run --rm app npm run typecheck    # typecheck
docker compose build             # production build check
docker compose down -v && docker compose up --build   # reset local data (destroys it)
```
On first run after auth is enabled, open `/login` and create the password for
user `mdaneri`. Do not run the reset (`down -v`) if you need to keep local data.

## Production topology
Request path: Mac browser → `budget-spin.ts.local` → `/etc/hosts` resolves to
the server Tailscale IP → Traefik on the server → Docker router
`Host(budget-spin.ts.local)` → app container on Docker network `proxy`.

Defaults encoded in `docker-compose.prod.yml` (override in `.env.production` on
the server): pinned Compose project `name: budget-spin` (container
`budget-spin-app-1` regardless of checkout directory), Traefik network `proxy`,
entrypoint `websecure`, TLS enabled, hostname `budget-spin.ts.local`, no host
port published.

## Production first setup
Production runs the immutable image built and scanned by CI (`ghcr.io/mateodaneri/budget-spin:sha-<short>`). The server never builds images.

```bash
cd /opt/budgetspin                # deploy dir on the server
cp .env.production.example .env.production
# edit .env.production: set a long random BUDGETSPIN_AUTH_SECRET
# if needed: TRAEFIK_DOCKER_NETWORK / TRAEFIK_ENTRYPOINT=web / TRAEFIK_TLS=false
docker network inspect proxy      # confirm the Traefik network exists

# Authenticate to GHCR with a fine-grained PAT (read:packages only):
printf '%s\n' "$GHCR_READ_PAT" | docker login ghcr.io -u <github-user> --password-stdin

# Install the server-side deploy script (root-owned, not writable by $DEPLOY_USER):
sudo install -o root -g root -m 0755 scripts/server-deploy.sh /opt/budgetspin/deploy.sh

# First deploy (backup is skipped cleanly when no DB exists yet):
/opt/budgetspin/deploy.sh sha-<7-char-commit>

docker compose --env-file .env.production -f docker-compose.prod.yml ps
docker compose --env-file .env.production -f docker-compose.prod.yml logs --tail=100 app
```

### Mac hostname
Add the server Tailscale IP to `/etc/hosts` on the Mac
(`100.x.y.z budget-spin.ts.local`, and optionally `uptime.ts.local` for Phase 7 monitoring), then verify:
```bash
curl -k -I https://budget-spin.ts.local/login    # or http:// if TRAEFIK_TLS=false
```

## Deployments

> **Status (2026-12-03):** Repo-side automation (`scripts/server-deploy.sh`, `scripts/deploy-prod.sh`, `docker-compose.prod.yml`, `.github/workflows/deploy.yml`, `docker-compose.monitoring.yml`, and `tests/operational/test_server_deploy.py`) is implemented and verified locally with stubbed tests. One-time live server setup (`deploy` user, restricted SSH key, GHCR `read:packages` PAT, GitHub `production` secrets, `BUDGETSPIN_CD_ENABLED=true`) and live rehearsals are **pending execution on the server**.

### Normal flow (CI → CD)
1. Push / merge a PR to `main`.
2. `.github/workflows/ci.yml` runs `checks`, `secrets-scan`, `dependency-scan`, then `image` (amd64 build → Trivy SARIF/JSON + SBOM + Trivy gate → push `ghcr.io/mateodaneri/budget-spin:sha-<7hex>` and `:latest`).
3. `.github/workflows/deploy.yml` triggers via `workflow_run` on successful `CI` for a `push` to `main` in this repository, gated by repository variable `BUDGETSPIN_CD_ENABLED == 'true'`.
4. The `deploy` job (`permissions: contents: read`, `environment: production`, `concurrency: deploy-production` with `cancel-in-progress: false`, no repo checkout) joins the tailnet ephemerally via SHA-pinned `tailscale/github-action` (OAuth client scoped to `tag:ci-deploy`), connects over native `openssh-client` with `StrictHostKeyChecking=yes` + pinned `DEPLOY_KNOWN_HOSTS`, and passes only `sha-<7hex>` to the server's forced command `/opt/budgetspin/deploy.sh`.

### Server-side deploy sequence (`scripts/server-deploy.sh`)
Every deploy — CI or break-glass — runs the exact same script (`/opt/budgetspin/deploy.sh`), passing `--project-name "${BUDGETSPIN_COMPOSE_PROJECT:-budget-spin}"` (matching top-level `name: budget-spin` in `docker-compose.prod.yml` so any checkout path targets the same `budget-spin-app-1` container and never spawns a duplicate against `budgetspin-prod-data`) and exporting `BUDGETSPIN_IMAGE` + `BUDGETSPIN_TAG`:
1. **Validate input:** allowlist `^sha-[0-9a-f]{7,40}$` (rejects any other string before touching Docker, never echoing untrusted input), plus validation of `BUDGETSPIN_COMPOSE_PROJECT` and `BUDGETSPIN_IMAGE`. `--no-pull` is allowed **only** in local mode (`SSH_ORIGINAL_COMMAND` unset) and rejected in SSH forced-command mode.
2. **Lock:** creates `/opt/budgetspin/.deploy.lock` so CI and human break-glass cannot overlap.
3. **Pre-deploy SQLite backup (Phase 6):** runs `VACUUM INTO` via `node:sqlite` (through the running container, or a one-shot container with `traefik.enable=false` and `--pull never` in `--no-pull` mode if stopped) into a unique per-invocation temp file `/app/data/backups/.budgetspin-predeploy-<UTC>-<pid>-<rand>.tmp.sqlite`, sets mode `0600` (dir `0700`), verifies `PRAGMA integrity_check`, and publishes atomically without overwriting (`linkSync`) to `/app/data/backups/budgetspin-predeploy-<UTC>-<tag>-<rand>.sqlite`. On any error, cleanup removes **only** this invocation's temp file and never touches pre-existing backups; on success, older pre-deploy files are pruned keeping the newest `${BUDGETSPIN_BACKUP_KEEP:-10}`. Skips cleanly on a first-ever deploy with no database yet.
4. **Pull & resolve immutable image ID (Phase 4):** `docker compose --project-name budget-spin --env-file .env.production -f docker-compose.prod.yml pull --quiet app`, then resolves the exact immutable `sha256:...` image ID via `docker image inspect --format '{{.Id}}' "$IMAGE:$TAG"`. In local `--no-pull` mode, the local image and its `sha256:...` ID are verified up front before backup, pull is skipped, and `--pull never` is passed to both `compose run` and `compose up` so Docker never contacts GHCR.
5. **Explicit one-shot migration (Phase 6):** `docker compose ... run --rm --no-deps -T --label traefik.enable=false app node migrate.mjs` (with `--pull never` in `--no-pull` mode). Removing `node migrate.mjs &&` from `command:` stops startup-time migration so `deploy.sh` runs `backup → migrate.mjs → up -d` explicitly. If migration fails, the deploy aborts before `up -d` so the old container keeps running; the backup from step 3 is the restore point. *(Note: request-path helpers in `src/db/repository.ts` still call idempotent `migrate()` as an in-app safeguard, so starting the container directly without `deploy.sh` can still trigger schema updates on first request; fully separating app runtime from DDL is a future multi-replica concern.)*
6. **Start & verify:** `up -d --remove-orphans app` (with `--pull never` in `--no-pull` mode) → bounded Docker healthcheck wait (`BUDGETSPIN_HEALTH_RETRIES`, default `36` × `5s`) → verify running container's immutable `.Image` ID equals the resolved `sha256:...` ID (and `.Config.Image` matches the requested ref) → internal `GET http://127.0.0.1:3000/login` smoke check (`200`) → append timestamped result to `/opt/budgetspin/deploy-history.log`.

| Exit code | Step failed | Operator action |
|---|---|---|
| `2` | Usage / tag / config | Fix tag (`sha-<7..40 lowercase hex>`) or missing `.env.production` / compose file |
| `3` | Pre-deploy backup | Nothing was changed; check disk space and SQLite integrity on server |
| `4` | Pull / local image check | Verify GHCR `read:packages` login and tag existence (or local image for `--no-pull`) |
| `5` | Migration | App was **not** restarted; inspect migration error on server, restore from `/app/data/backups/` if schema mutated |
| `6` | `compose up` / image mismatch | Check `docker compose ps` and `docker inspect` on server |
| `7` | Healthcheck timeout / unhealthy | Inspect `docker compose logs --tail=100 app`; roll back to previous tag |
| `8` | Smoke check (`GET /login`) | App started healthy but `/login` did not return `200`; inspect logs and roll back |
| `9` | Deploy lock busy | Wait for active deploy; if confirmed stale, `rmdir /opt/budgetspin/.deploy.lock` |

### Break-glass deploy (human workstation or server shell)
Use when GitHub Actions is unavailable or for an emergency rollback. Uses a **human** SSH account (not the CI deploy key):

```bash
# From workstation (pull from GHCR):
BUDGETSPIN_SSH_TARGET=<human-user>@$SERVER_TS_HOST BUDGETSPIN_TAG=sha-<hex> ./scripts/deploy-prod.sh

# From workstation when GitHub/GHCR is down (image already cached on server):
BUDGETSPIN_NO_PULL=1 BUDGETSPIN_SSH_TARGET=<human-user>@$SERVER_TS_HOST BUDGETSPIN_TAG=sha-<hex> ./scripts/deploy-prod.sh

# Directly on the server:
/opt/budgetspin/deploy.sh sha-<hex>
/opt/budgetspin/deploy.sh --no-pull sha-<hex>
```

### CD: one-time server setup (pending live execution)
1. **Dedicated deploy user & immutable script:** create `$DEPLOY_USER` on the server with access to `/opt/budgetspin` and Docker. Copy `scripts/server-deploy.sh` to `/opt/budgetspin/deploy.sh` owned by `root:root`, mode `0755` (must **not** be writable by `$DEPLOY_USER`).
2. **Restricted SSH key:** generate a dedicated ed25519 keypair for CI. In `~$DEPLOY_USER/.ssh/authorized_keys`, restrict it so the key can only invoke `/opt/budgetspin/deploy.sh`:
   ```text
   restrict,command="/opt/budgetspin/deploy.sh" ssh-ed25519 AAAA... budgetspin-ci
   ```
   Verify that `ssh -i <ci-key> $DEPLOY_USER@$SERVER_TS_HOST bash` is rejected (exit `2`, no shell).
3. **GHCR pull-only auth:** create a fine-grained GitHub PAT with **`read:packages` only** and run `docker login ghcr.io` as `$DEPLOY_USER` on the server.
4. **Tailscale ephemeral access (`tag:ci-deploy`):** in the Tailscale admin policy, define `tag:ci-deploy` and an ACL rule allowing `tag:ci-deploy` **only** to `<server-tailscale-ip>:<deploy-port>` (TCP; use a dedicated OpenSSH port such as `2222` when Tailscale SSH is enabled on port `22`, because Tailscale SSH bypasses `authorized_keys` forced commands). Create a Tailscale OAuth client with **`auth_keys` (write)** scoped exclusively to `tag:ci-deploy`.
5. **GitHub environment & secrets:** in Settings → Environments → `production`, configure:
   - `SSH_DEPLOY_KEY` (private key matching step 2)
   - `DEPLOY_KNOWN_HOSTS` (pinned server host key line, e.g. `[<server-tailscale-ip>]:2222 ssh-ed25519 ...` when using a non-default port — verified out-of-band, never TOFU in Actions)
   - `DEPLOY_HOST` (server Tailscale IP), `DEPLOY_USER`, and optional `DEPLOY_PORT` (defaults to `22`)
   - `TAILSCALE_OAUTH_CLIENT_ID` and `TAILSCALE_OAUTH_SECRET` (from step 4)
6. **Enable automatic CD:** set repository variable `BUDGETSPIN_CD_ENABLED=true` once steps 1–5 are verified.

## CI image gate and accepted risks
The image job reports vulnerabilities before enforcing the CRITICAL/HIGH gate.
SARIF goes to GitHub code scanning, Trivy JSON is retained for manual
DefectDojo import, and syft produces the SBOM.

Risk acceptances live in `.trivyignore-gate` and apply **only** to the blocking
gate through the workflow's explicit `trivyignores` input. Before adding one:

1. Verify the advisory and the exact package path reported by Trivy.
2. Document why the vulnerable path is not reachable in BudgetSpin.
3. Add an expiry (`exp:YYYY-MM-DD`) that forces re-review.
4. Keep SARIF and JSON reporting unfiltered so the accepted risk remains
   visible. Never move this file back to the default `.trivyignore` name unless
   suppressing the finding from reports is intentional.

At expiry Trivy stops honoring the entry and the gate becomes red again. Remove
the entry earlier if a base-image update or runtime change eliminates the
finding.

## Rollback
Every pushed `main` build produces an immutable image tag (`sha-<7hex>`) in GHCR and stays cached on the server after deploy. Rollback re-deploys a known-good tag without rebuilding.

### Primary path (GitHub Actions UI — Phase 5)
1. Identify the last known-good tag from `/opt/budgetspin/deploy-history.log` on the server or from GHCR / previous green `Deploy` runs.
2. In GitHub: **Actions → Deploy → Run workflow** → enter `tag = sha-<7hex>` → **Run workflow**.
   *(Deliberately not gated by `BUDGETSPIN_CD_ENABLED`, so rollback still works if automatic CD is turned off during an incident.)*

### Break-glass path (GitHub Actions or GHCR down)
```bash
# On the server, check recent deployed tags and locally cached images:
tail -n 10 /opt/budgetspin/deploy-history.log
docker images ghcr.io/mateodaneri/budget-spin

# Roll back locally without hitting GHCR:
/opt/budgetspin/deploy.sh --no-pull sha-<known-good>

# Or remotely from a human workstation:
BUDGETSPIN_NO_PULL=1 BUDGETSPIN_SSH_TARGET=<human-user>@$SERVER_TS_HOST BUDGETSPIN_TAG=sha-<known-good> ./scripts/deploy-prod.sh
```

### Schema compatibility (expand/contract — Phase 6)
Because migrations run in a separate one-shot step while the old container still serves, and rollback re-starts an older app image against the current SQLite schema, keep migrations **expand/contract**:
1. **Expand:** add new nullable columns/tables first so both old and new app versions work against the schema.
2. **Migrate & deploy:** ship the new app code using the new schema.
3. **Contract:** drop obsolete columns/tables only in a later release after rollback to the pre-expand image is no longer needed.

If a release already applied an incompatible schema change, restore the matching pre-deploy backup from `/app/data/backups/` (see [Production backup / restore](#production-backup--restore)) before starting the older tag.

> **Migration `0007_commitments_model.ts` rollback note:** Legacy tables (`bills`, `bill_payments`, `payment_profiles`, `bill_payment_links`, `bill_receipt_links`, `recurring_expenses`) remain intact after `0007`, so rolling back to a pre-0007 image (`sha-(N-1)`) boots cleanly against the upgraded database. However, runtime writes under `0007` go exclusively to `commitments*` (there is no dual-write back to legacy tables), so rolling back after new writes will display the pre-v7 bills/expenses state unless you restore from the pre-deploy backup. Note also that `scripts/import-payment-profiles.ts` targets the legacy `payment_profiles` table.

> **Live rehearsal (pending):** timed rollback drill (`sha-N` → `sha-N-1` via `workflow_dispatch` and `--no-pull` break-glass) has not yet been executed on the live server. Record observed MTTR here once rehearsed.

## Promote dev data to production
**Replaces the entire production database — does not merge. Back up production
first and avoid writing new records during promotion.** Compose derives its
project name from the directory; renaming to `BudgetSpin-Dev` created
`budgetspin-dev_budgetspin-data` while historical records stayed in
`budgetspin_budgetspin-data`. Validate the source volume before export.

1. **Validate the original volume** (read-only) — expected: income 2,
   expenses 12, plans 2, `has_password: 1`. A throwaway `node:24-slim` container
   runs a `node:sqlite` query against the mounted volume. Don't continue if
   records are missing.
2. **Export** with SQLite `VACUUM INTO` from `/path/to/BudgetSpin-Dev` (repo
   root), mounting the source volume read-only and binding `$PWD` as `/export`,
   producing `budgetspin-original-<ts>.sqlite`.
3. **Transfer:** `scp "$EXPORT" "$DEPLOY_USER@$SERVER_TS_HOST:/path/to/budgetspin/"`.
4. **Restore on the server:** `down` → remove the existing
   `budgetspin.sqlite`/`-wal`/`-shm` in the volume → `create app` →
   `compose cp "$EXPORT" app:/app/data/budgetspin.sqlite`.
5. **Verify before starting:** run `PRAGMA integrity_check` + the counts query;
   expect `ok`, income 2, expenses 12, plans 2, `has_password 1`.
6. **Start and verify:** `up -d` → `ps` → `logs`. If prod shows "Create your
   password", the imported DB lacks `password_hash`/`password_salt` for
   `users.id = 'mdaneri'` — re-check the source volume instead of creating a new
   password.

## Production backup / restore

### Automatic pre-deploy backups (Phase 6)
Before every deploy, `/opt/budgetspin/deploy.sh` runs SQLite `VACUUM INTO` via `node:sqlite` into a unique per-invocation temp file inside `/app/data/backups/`, sets mode `0600` (dir `0700`), verifies `PRAGMA integrity_check`, and publishes atomically without overwriting (`linkSync`) to `/app/data/backups/budgetspin-predeploy-<UTC>-<tag>-<rand>.sqlite` inside `budgetspin-prod-data`, keeping the newest `${BUDGETSPIN_BACKUP_KEEP:-10}` files. If backup fails when an existing DB is present, only the temp staging file is cleaned up (pre-existing backups are never deleted or modified) and the deploy aborts before `pull` and `migrate`.

> Volume-local backups protect against failed migrations or app bugs, **not** host disk loss. Copy snapshots off-host separately for disaster recovery.

List and copy out a pre-deploy backup:
```bash
docker compose --env-file .env.production -f docker-compose.prod.yml exec -T app ls -la /app/data/backups
docker compose --env-file .env.production -f docker-compose.prod.yml cp \
  "app:/app/data/backups/budgetspin-predeploy-<UTC>-<tag>-<rand>.sqlite" ./restore.sqlite
```

### Ad-hoc manual backup and restore
Backup uses SQLite `VACUUM INTO` via Node's `node:sqlite` (no `sqlite3` CLI in
the image):
```bash
BACKUP="budgetspin-backup-$(date +%F-%H%M%S).sqlite"
docker compose --env-file .env.production -f docker-compose.prod.yml exec -T app \
  node --input-type=module -e "import { DatabaseSync } from 'node:sqlite'; const db = new DatabaseSync('/app/data/budgetspin.sqlite'); db.exec(\"VACUUM INTO '/app/data/$BACKUP'\"); db.close();"
docker compose --env-file .env.production -f docker-compose.prod.yml cp "app:/app/data/$BACKUP" "./$BACKUP"
```
Restore (works for both ad-hoc and pre-deploy backups): `down` → remove existing sqlite files in the volume (`budgetspin.sqlite`, `-wal`, `-shm`) → `create app` → `compose cp ./<backup>.sqlite app:/app/data/budgetspin.sqlite` → `up -d`.

## Itaú email import (experimental)

Keep the `ingest` profile disabled until the email format, matching, review and
reconciliation have been validated for the intended account. An email notice is
not a bank statement or proof that a transaction settled. The importer is not
guaranteed to capture every transaction.

For a personal Gmail account, IMAP is already enabled. Google documents
`imap.gmail.com` on port `993` with TLS. The importer reads mail over IMAP only,
authenticated with a password (the Gmail API / OAuth path was removed). Enable
2-Step Verification, open
[Google App Passwords](https://myaccount.google.com/apppasswords), and create a
dedicated app password. Google recommends OAuth over app passwords; they may be
unavailable for Advanced Protection, security-key-only 2-Step Verification or
organization accounts, and are revoked when the Google account password changes.
See [Google's app password guidance](https://support.google.com/mail/answer/185833)
and [Gmail IMAP settings](https://support.google.com/mail/answer/7126229).
Prefer a dedicated mailbox: read-only IMAP mode does not restrict the authority
of a stolen credential. Never put the password in a command, chat or tracked file.

Set `ITAU_IMAP_HOST`, `ITAU_IMAP_PORT`, `ITAU_IMAP_USER` and
`ITAU_IMAP_PASSWORD` in the protected, untracked `.env.production` (or stage the
private IMAP file, below); the default mailbox is `INBOX`. The trigger token is
**not** a variable: stage it once with `python3 scripts/install-ingest-token.py`
(see [Scheduler activation](#scheduler-activation-single-path)), then start the
profile:

```sh
docker compose --env-file .env.production -f docker-compose.prod.yml --profile ingest up -d
docker compose --env-file .env.production -f docker-compose.prod.yml --profile ingest ps
docker compose --env-file .env.production -f docker-compose.prod.yml --profile ingest logs --tail=50 ingest
docker compose --env-file .env.production -f docker-compose.prod.yml stop ingest
```

The scheduler receives only `INGEST_INTERVAL` and the read-only token file, runs
hardened (non-root, read-only filesystem, no capabilities, PID limit) and uses a
dedicated internal network to reach the app over HTTP. This is not encryption
between containers; trusted Docker host and network access are required. The
endpoint remains reachable wherever the app is reachable and the token grants
the ability to trigger imports. The overlap guard applies to one Node process
only: do not run multiple app replicas without a shared lock. A concurrent call
returns 409. Errors returned by the endpoint are generic; inspect operational
records with care.

The importer stores IMAP `UIDVALIDITY` and the last processed UID in SQLite,
keyed by mailbox identity. With no cursor, or when UIDVALIDITY changes, it starts
at UID 1. Each trigger processes at most ten batches of 500 UID positions, reading
headers first and downloading only matching candidate bodies, limited to 1 MiB.
Checkpoints are saved after a complete batch. A candidate notice that cannot be
imported (any reason in [Quarantine](#quarantine)) is retained in a private
quarantine by UID and UIDVALIDITY with a reason code, retried in bounded batches
and surfaced as a sync error for review; the rest of the batch continues.
Deleted or archived notices and locators from an earlier UIDVALIDITY remain
pending for manual review. Oversized (over 1 MiB) or incomplete candidates are
quarantined too instead of failing the batch. Messages
removed before processing cannot be recovered. Reprocessing uses Message-ID to
avoid reinserting the same email, but does not reconcile distinct notices for the
same purchase. Imported entries start as pending.
The supported debit purchase format requires an approved debit-card subject,
merchant after `Realizado en`, and an amount with decimal dot in pesos or dollars;
comma thousands groups are accepted. Other formats remain in the quarantine.

An interactive local installer can stage a Gmail address and app password in a
mode-0600 file without putting either in shell arguments or logs:
`python3 scripts/install-imap-secret.py` (use `--replace` for an existing file).
Run it on the Docker host with Docker access; it does not start a scheduler. The
read-only probe `python3 scripts/probe-imap-secret.py` checks the login and opens
`INBOX` read-only without reading messages.

Files left in the data volume by the removed Gmail API path are no longer read:
`/app/data/gmail-oauth.json` (OAuth client and refresh token; treat as a secret),
`/app/data/ingest-state/gmail-state.json` (checkpoint and quarantined Gmail IDs)
and the provider selector `/app/data/ingest-provider`. They are not deleted
automatically; remove them deliberately, keeping backups in mind.

The scheduler image is pinned by digest in Compose. Review and verify a new
digest when updating it. Avoid `compose config`
output where other people or logs can see it: it expands the app's `env_file`, which holds secrets.

### Splitwise synchronization and imported categories

The optional `splitwise-ingest` Compose profile triggers a separate authenticated
endpoint every 3600 seconds by default (`SPLITWISE_INGEST_INTERVAL`); it uses
the same trigger token file as the `ingest` profile. It is disabled until
explicitly started. Install the key at `/app/data/splitwise-api-key`. The file must be owner-only. Install the personal API key over a private stdin
stream, for example from the computer that holds the file, with Docker access on
the server:

```sh
docker exec -i --user 0 budget-spin-app-1 node /app/install-provider-secret.mjs splitwise < /private/path/splitwise-key
```

The installer refuses to overwrite an existing file. Do not put credentials in
shell arguments, chat, logs or the repository. Configure the app and recreate it
using the verified production image before starting either scheduler; do not
rebuild an older checkout during activation. Protect the data volume and any
backups containing provider files. Rotate credentials explicitly when needed.

Before starting either profile, the provider credential must be in place: for
Itaú the private IMAP file `/app/data/imap-credentials.json` or, if it is absent,
`ITAU_IMAP_USER` / `ITAU_IMAP_PASSWORD` in the app; for Splitwise
`/app/data/splitwise-api-key`. The sidecars never receive provider credentials.
Activation is in [Scheduler activation](#scheduler-activation-single-path).

Splitwise records are stored separately by account and expense ID and are not
added to budget totals. The dashboard's observed-spending view can pair them
with bank notices; the rules are in `FINANCIAL-RULES`. The authenticated user's paid
and owed shares are stored as decimal strings. Payments and deletion flags are
preserved when supplied by Splitwise; records absent from a response are not
assumed deleted. The page shows the latest 200 stored records and last
successful synchronization. Real-account behavior and provider rate limits
still need verification.

Each run is either a full pass or an incremental pass:

| Pass | When | What it requests | Saved state |
|---|---|---|---|
| Full | no watermark yet (first run, or a database from before this change), or the last full pass is 7 days old or older | every expense updated before the run start | rows, `updated_watermark`, `full_synced_at` |
| Incremental | otherwise (normally every hourly run) | expenses with `updated_after` = watermark minus 5 minutes, and `updated_before` = run start | rows, `updated_watermark` |

- The **watermark** (`splitwise_sync_account.updated_watermark`) is the latest
  provider `updated_at` seen in a committed pass, never the local clock. It is
  written in the same transaction as the rows and never moves backwards. The
  5-minute overlap re-reads a few already-stored expenses; the upsert by account
  and expense ID makes that harmless and keeps owner-set categories.
- A deletion is stored only when Splitwise returns the expense with `deleted_at`.
  The official API reference does not state whether `get_expenses` returns
  deleted expenses, so this is not guaranteed; a full pass does not infer
  deletions from absence either.
- Pages are 20 expenses, with no item ceiling. A pass stops with an explicit
  reason after 5 minutes (`time-budget`) or 1,000 pages (`page-cap`). A failed
  or stopped pass saves nothing and leaves the watermark unchanged; the next run
  repeats the same window.

Inspect the sync state:

```sh
docker compose --env-file .env.production -f docker-compose.prod.yml exec -T app \
  node --input-type=module -e "import { DatabaseSync } from 'node:sqlite'; const db = new DatabaseSync('/app/data/budgetspin.sqlite', { readOnly: true }); console.table(db.prepare('SELECT synced_at, updated_watermark, full_synced_at FROM splitwise_sync_account').all()); db.close();"
```

To force a full pass on the next run, clear the watermark (rows and categories
are kept):

```sh
docker compose --env-file .env.production -f docker-compose.prod.yml exec -T app \
  node --input-type=module -e "import { DatabaseSync } from 'node:sqlite'; const db = new DatabaseSync('/app/data/budgetspin.sqlite'); db.prepare('UPDATE splitwise_sync_account SET updated_watermark = NULL').run(); db.close();"
```

The optional activity extension records the most recent 100 Splitwise
notifications at each successful check, retaining only supported event types
linked to a stored expense where the authenticated account participates. It
stores provider event IDs and times, never notification HTML. This feed is
bounded and can miss earlier events. It also records each returned friend/currency
balance with the observation time; it does not reconstruct earlier balances or
interpret an absent balance as zero. Previously recorded observations are
retained, and identical notification IDs are not duplicated. If the activity or
balance API request fails, the separate expense snapshot already saved remains
available, but that scheduler run reports an error and retries later.

Imported purchases receive an editable category. A prior explicit choice is
reused for the same whitespace-normalized, case-insensitive description; an
unknown description is assigned `Other`. Payments and transfers are not treated
as purchases. Categories do not cause imports to be counted in budget totals.

## Import and sync operations

> Merged into main via PR 58 and deployed on 2026-11-10. Lint, typecheck, the test suite (126 tests) and the production build passed under Node 24 on 2026-11-10 at commit `b71b5de`; the logic has not been checked against real bank or Splitwise data.
> The commands below follow the code as
> written and have not been exercised one by one.
> Architecture and the trust boundary (bank e-mail sender authentication is
> recorded but not enforced) are in `HANDOFF`; observed-spending rules in `FINANCIAL-RULES`.

### Environment variables (names only — values live in the untracked `.env.production`)
| Variable | Read by | Notes |
|---|---|---|
| `INGEST_TOKEN_FILE` | Compose (interpolation) and `install-ingest-token.py` | Host path of the trigger token file mounted into both schedulers; default `./.ingest-token` next to `docker-compose.prod.yml` (git- and docker-ignored). Mode 0600, owner uid 1000. Custom token paths must live outside the repository checkout (the installer refuses non-`.ingest-token` paths inside the checkout). An exported empty `INGEST_TOKEN_FILE=""` while `.env.production` defines a non-empty path is rejected as ambiguous |
| `BUDGETSPIN_APP_CONTAINER` | `install-ingest-token.py` (optional) | Target app container name; defaults to `budget-spin-app-1` (matching `name: budget-spin` pinned in `docker-compose.prod.yml`) |
| `BUDGETSPIN_INSTALL_LOCK_FILE` | `install-ingest-token.py` (optional) | Override path for the app-scoped exclusive lock (default `~/.local/share/budgetspin/install-token.lock`, mode `0700` dir / `0600` file, `O_NOFOLLOW`) |
| `INGEST_TOKEN` | app only (legacy override) | **Do not set.** If present it wins over `/app/data/ingest-token`, so the schedulers (which read the file) get 401; `install-ingest-token.py` refuses to run while it is set. Token format: 32–256 chars of `[A-Za-z0-9_-]`; anything else, or the old example placeholder, makes the routes answer 503 |
| `INGEST_INTERVAL` | `ingest` scheduler | Seconds between Itaú passes (default 900) |
| `SPLITWISE_INGEST_INTERVAL` | `splitwise-ingest` scheduler | Seconds between Splitwise syncs (default 3600) |
| `ITAU_IMAP_HOST`, `ITAU_IMAP_PORT`, `ITAU_IMAP_USER`, `ITAU_IMAP_PASSWORD`, `ITAU_IMAP_MAILBOX` | app (IMAP) | Port defaults to 993, mailbox to `INBOX` |
| `ITAU_IMAP_CREDENTIALS_PATH` | app (IMAP) | Private JSON `{"user","password"}` used when the user/password variables are unset (default `/app/data/imap-credentials.json`) |
| `ITAU_IMAP_STATE_DIR` | app (IMAP) | Quarantine directory (default `/app/data/ingest-state`) |
| `ITAU_IMAP_AUTHSERV_ID` | app (IMAP) | Optional. authserv-id of the mailbox provider's own `Authentication-Results` header; see [Sender authentication](#sender-authentication-observation-mode-mej-002). Unset = topmost header only (weaker) |
| `ITAU_IMAP_SENDER_AUTH_MODE` | app (IMAP) | Optional. `observe` (default when unset or blank) or `enforce` (quarantine notices whose verdict is not `pass`); any other value makes the pass fail. See [Sender authentication](#sender-authentication-observation-mode-mej-002) |
| `SPLITWISE_API_KEY` | app (Splitwise) | Read by the code but **not listed** in `.env.production.example`. Preferred: the private file `/app/data/splitwise-api-key` |

### Scheduler activation (single path)
One way to run the schedulers: the Compose profiles `ingest` (Itaú,
`/api/ingest/itau`) and `splitwise-ingest` (`/api/ingest/splitwise`). Both
sidecars share the same hardening and the same token file:

| | Value |
|---|---|
| Image | `curlimages/curl:8.11.1`, pinned by digest |
| Runtime | `user: "1000:1000"`, `read_only: true`, `cap_drop: [ALL]`, `no-new-privileges`, `pids_limit: 64` |
| Network | only `ingest-internal` (`internal: true`, isolates schedulers from external egress and the `proxy` network; internal peers on `ingest-internal` can reach each other) |
| Volumes | only the token file, read-only at `/run/ingest-token`; never the data volume |
| Token | host file `${INGEST_TOKEN_FILE:-./.ingest-token}` (mode 0600, uid 1000) + the same value in `/app/data/ingest-token` for the app; never an environment variable, so `docker inspect` does not show it |
| Visible in `docker compose ps` | yes |

On the Docker host, from the deploy checkout, with the app running:
```sh
python3 scripts/install-ingest-token.py            # once: creates both token files (0600)
docker compose --env-file .env.production -f docker-compose.prod.yml --profile ingest up -d
docker compose --env-file .env.production -f docker-compose.prod.yml --profile splitwise-ingest up -d
```
The production Compose file pins top-level `name: budget-spin`, keeping the app
container identity `budget-spin-app-1` stable regardless of the deploy checkout
directory name (overridable in the installer with `BUDGETSPIN_APP_CONTAINER`).
The installer resolves the host path with precedence `--token-file` >
`INGEST_TOKEN_FILE` process env > `INGEST_TOKEN_FILE` in `.env.production` >
`./.ingest-token`; if `INGEST_TOKEN_FILE` is exported empty/whitespace while
`.env.production` defines a non-empty path, the installer refuses with an
ambiguity error instead of silently diverging from Compose's
`${INGEST_TOKEN_FILE:-./.ingest-token}` expansion. It refuses custom paths
inside the repository checkout (unless directly at root as `.ingest-token` or
`.ingest-token.*`) so a token cannot leak into Git or the Docker build context.
It serializes concurrent runs with a single app-scoped private exclusive lock
(`~/.local/share/budgetspin/install-token.lock`, mode `0700` dir / `0600` file,
`O_NOFOLLOW`, overridable via `BUDGETSPIN_INSTALL_LOCK_FILE`) so invocations
targeting different `--token-file` paths still serialize against the same app
container. It stages the host file in a mode-0600 sibling temp file before
touching the app, sends the generated token only over `docker exec -i` stdin
(as the app's unprivileged user), commits the host file atomically with
`os.replace`, and performs a best-effort rollback of `/app/data/ingest-token`
if the host replace fails. If the container `docker exec` install itself fails
or times out, the installer runs a best-effort reconciliation probe (constant-time
comparison over stdin) checking whether `/app/data/ingest-token` now equals the
newly generated token: if it does (before host publication), it removes the
container token in non-replace mode, restores previous bytes if captured, or
emits an explicit `WARNING` with the exact `python3 scripts/install-ingest-token.py --replace`
re-run command when previous bytes are unknown or the probe fails. It uses only
`docker inspect` and `docker exec`, never creates containers or networks, and
refuses: an existing token without `--replace`, a token directory writable by
group/others, an existing file with group/other permissions, running as a uid
other than 1000 or root, and an app with `INGEST_TOKEN` set. The base `up -d`
(no profile) never needs the token file; a profile started without it fails to
start (`create_host_path: false`) instead of mounting an empty directory.

**Rotate:** `python3 scripts/install-ingest-token.py --replace`, then
`docker compose --env-file .env.production -f docker-compose.prod.yml --profile ingest --profile splitwise-ingest up -d --force-recreate ingest splitwise-ingest`.
The bind mount follows the old file's inode, so running sidecars keep the old
token (401) until recreated.

**Migrating from `scripts/activate-sync.py` (retired, MEJ-005).** Those
schedulers ran outside Compose; remove them before starting the profiles, or
both would trigger the same routes (the second call gets 409):
```sh
docker rm -f budgetspin-gmail-scheduler budgetspin-splitwise-scheduler
docker network disconnect budgetspin-ingest-internal budget-spin-app-1
docker network rm budgetspin-ingest-internal
python3 scripts/install-ingest-token.py --replace   # new token for app + host file
```
Then start the profiles as above. The old host token file under the operator's
`~/.local/share/budgetspin/` is no longer used; delete it deliberately (leave
`install-token.lock`, which the installer uses as its app-scoped lock). Also
remove any `INGEST_TOKEN` line from `.env.production` and recreate the app.

### Trigger a run by hand
Same curl form as the scheduler: the token file is read inside the container and
reaches curl as config on stdin, never as a process argument. Single quotes keep
the command unexpanded on the host.
```sh
docker compose --env-file .env.production -f docker-compose.prod.yml --profile ingest exec ingest \
  sh -c 'printf "header = \"Authorization: Bearer %s\"\n" "$(cat /run/ingest-token)" | curl -K - -fsS -X POST --connect-timeout 10 --max-time 600 http://app:3000/api/ingest/itau'
docker compose --env-file .env.production -f docker-compose.prod.yml --profile splitwise-ingest exec splitwise-ingest \
  sh -c 'printf "header = \"Authorization: Bearer %s\"\n" "$(cat /run/ingest-token)" | curl -K - -fsS -X POST --connect-timeout 10 --max-time 600 http://app:3000/api/ingest/splitwise'
```
An Itaú pass answers `{"ok":true,"messagesSeen":…,"inserted":…,"skipped":…}`;
Splitwise answers `{"ok":true}`.

### Where to see results
- **`/transactions`**: last Itaú check (completed/failed, time, imported count),
  pending count among the latest 200 imports, and Confirm / Discard per notice.
  Pending notices count in observed spending until discarded. Sender
  authentication labels: see [Sender authentication](#sender-authentication-observation-mode-mej-002).
- **`ingest_runs`** (one row per Itaú pass, source `itau_email`; errors are fixed
  strings, never provider text. Older `gmail_api` rows from the removed Gmail API
  path may remain and are no longer read by the app):
  ```sh
  docker compose --env-file .env.production -f docker-compose.prod.yml exec -T app \
    node --input-type=module -e "import { DatabaseSync } from 'node:sqlite'; const db = new DatabaseSync('/app/data/budgetspin.sqlite'); console.table(db.prepare('SELECT id, source, started_at, finished_at, messages_seen, inserted, skipped, status, error FROM ingest_runs ORDER BY id DESC LIMIT 10').all()); db.close();"
  ```
- **Splitwise** writes no `ingest_runs` row. `/splitwise` shows the last
  successful sync (`splitwise_sync_account.synced_at`); the trigger's HTTP status,
  the scheduler log and the app log are the only per-run signal. A pass stopped
  by its own bound logs `[splitwise-sync] <full|incremental> pass stopped
  (time-budget|page-cap); nothing saved, watermark unchanged.` in the app log.
- **Scheduler logs**: a failed trigger prints `[ingest] trigger failed`,
  `[splitwise-ingest] trigger failed` (Compose) or `sync trigger failed` (script).

### Quarantine
A message that passed the sender/subject filter but cannot be imported is set
aside with a fixed reason code; only its locator is stored (IMAP UID +
UIDVALIDITY in `imap-quarantine-<mailbox-hash>.json` under the state directory),
never the body. Each pass first retries up to 20 retained items; one that now
imports is removed.

| Reason | Meaning |
|---|---|
| `unrecognized` | body format not understood, or no Message-ID |
| `non_positive_amount` | amount is zero or negative |
| `unconfigured_currency` | currency not configured in the app (add it, the retry can then import it) |
| `unsupported_precision` | more decimals than the currency's minor unit |
| `invalid_amount` | amount could not be converted |
| `oversized` | message over 1 MiB |
| `incomplete` | download incomplete or malformed headers |
| `unauthenticated` | sender verdict is not `pass` while `ITAU_IMAP_SENDER_AUTH_MODE=enforce` (imports on retry once the mode is back to `observe`) |

While anything is retained, the pass is recorded with `status = 'error'` and
`Unrecognized notices retained for review.`, **but the route still answers
200 `{"ok":true}`**, so the scheduler logs nothing: check `ingest_runs` or
`/transactions`. Once 1000 items are retained, a pass that needs to retain one
more fails. The code has no
command to remove an entry by hand.

### Sender authentication (observation mode, MEJ-002)
Since PR 65 (deployed on 2026-11-11), each imported notice
records a verdict in `transactions.sender_auth` from the `Authentication-Results`
header written by the mailbox provider. In the default observation mode **nothing
is blocked and totals do not change**; the verdict is only shown (opt-in
enforcement: see below).

```
Message headers, top to bottom (conceptual)
  Authentication-Results: <mailbox-provider-authserv-id>; dkim=…; dmarc=…   ← added on receipt: trusted
  Received: …
  Authentication-Results: <anything>; dkim=pass …                          ← may come from the sender: ignored
  From: …@<bank-domain>
```

**Find the trusted authserv-id** (once per mailbox provider):
1. In the mailbox web UI, open a real bank notice and choose "Show original"
   (or "View source" / "View message source").
2. Find the **topmost** `Authentication-Results:` header. Do not use
   `ARC-Authentication-Results`. The authserv-id is the first token, before
   the first `;`.
3. Check two or three notices, and one message from an unrelated sender: the
   topmost authserv-id should be the same in all of them (it identifies the
   provider, not the sender). If it differs between messages, leave the
   variable unset and note it in MEJ-002.

**Set it** in the untracked `.env.production`, then recreate the app so it
reads the file again:
```sh
# .env.production
ITAU_IMAP_AUTHSERV_ID=<mailbox-provider-authserv-id>

docker compose --env-file .env.production -f docker-compose.prod.yml up -d --force-recreate app
```
Unset or blank: only the topmost header is used, which is weaker (it relies on
the provider always adding its own header). Set: only the topmost header with
that authserv-id is used; any other is ignored. The verdict is computed once, at
import; changing the variable does not recompute older rows.

**Read the verdicts:**

| `sender_auth` | Meaning | `/transactions` |
|---|---|---|
| `pass` | `dmarc=pass` for the From domain, or `dkim=pass` signed by the From domain or a parent of it | nothing |
| `fail` | `dmarc=fail`, `dmarc=pass` for another domain, or dkim results without an aligned pass | "Sender check failed" |
| `none` | no trusted header, or it has no dkim/dmarc result | "Sender unverified" |
| NULL | imported before this change | nothing |

The page header shows "N pending unverified" when any pending notice is `fail`
or `none` (among the latest 200 imports). Discard a forged notice with Discard,
as before. Counts by verdict and review state:
```sh
docker compose --env-file .env.production -f docker-compose.prod.yml exec -T app \
  node --input-type=module -e "import { DatabaseSync } from 'node:sqlite'; const db = new DatabaseSync('/app/data/budgetspin.sqlite'); console.table(db.prepare('SELECT t.sender_auth, COALESCE(r.decision, t.status) AS status, COUNT(*) AS notices FROM transactions t LEFT JOIN transaction_reviews r ON r.transaction_id = t.id GROUP BY t.sender_auth, status ORDER BY t.sender_auth, status').all()); db.close();"
```
If real bank notices come out `fail` or `none`, record what the topmost header
showed (results only, no addresses) in MEJ-002 before deciding on enforcement.

#### Enforcement mode (opt-in, `ITAU_IMAP_SENDER_AUTH_MODE`)
Merged into local `main` (pending CI/server validation and deploy). The default
stays observation; enforcement only starts when the variable says so.

| `ITAU_IMAP_SENDER_AUTH_MODE` | Effect |
|---|---|
| unset, blank or `observe` | as above: verdict recorded and shown, nothing blocked |
| `enforce` | every bank notice (purchase, transfer, bill payment, card payment) whose verdict is not `pass` is quarantined with reason `unauthenticated` **before** it is parsed or inserted; `pass` notices import as usual |
| anything else (e.g. `enforced`) | the pass fails before fetching any mail, records a failed `ingest_runs` row, and the route answers 500 `Ingest failed.` (fail closed, never a silent fallback to `observe`) |

Spaces and case are ignored. Only turn it on after the counts above show real
bank notices as `pass` (otherwise every notice is retained):
```sh
# .env.production
ITAU_IMAP_SENDER_AUTH_MODE=enforce

docker compose --env-file .env.production -f docker-compose.prod.yml up -d --force-recreate app
```
Retained `unauthenticated` notices are retried every pass like the rest of the
quarantine: they stay retained while the mode is `enforce`, and import on the
next pass after switching back to `observe` (remove the line or set
`observe`, then recreate the app). Mail that is not a bank notice is still
ignored, never quarantined.

### Enable / disable the schedulers
```sh
docker compose --env-file .env.production -f docker-compose.prod.yml --profile ingest up -d
docker compose --env-file .env.production -f docker-compose.prod.yml --profile splitwise-ingest up -d
docker compose --env-file .env.production -f docker-compose.prod.yml stop ingest splitwise-ingest
docker compose --env-file .env.production -f docker-compose.prod.yml rm -f ingest splitwise-ingest
```
Stopping a scheduler does not revoke the token: the routes still accept it from
anything that can reach the app. Rotate the token (`--replace`) or remove
`/app/data/ingest-token` to fully disable.

### When a run fails
| Trigger answer | Meaning | Check |
|---|---|---|
| 503 `Ingest is not configured.` | no usable token in the app | `/app/data/ingest-token` exists, is an owner-only regular file (not a symlink, `mode & 0o077 === 0`, recommended `0600`), at most 512 bytes, valid format; or a stray `INGEST_TOKEN` in the app that is invalid |
| 401 `Unauthorized.` | scheduler token ≠ app token | `INGEST_TOKEN` set in the app (wins over the file); sidecars not recreated after `--replace`; `INGEST_TOKEN_FILE` pointing at another file |
| 409 `Ingest already running.` | a pass is still running in that process | wait; do not run several app replicas |
| 500 `Ingest failed.` | the pass threw | latest `ingest_runs` row: `IMAP synchronization failed.` → credential, connection or provider; also cursor errors and a full quarantine. **No new row** → it failed before the pass: IMAP not configured, or an IMAP credential file that is not private or not valid. The route does not log the exception |
| 500 on Splitwise | sync threw | `/splitwise` banner (not configured / rejected credential / rate limited / unavailable); key file private; a changed Splitwise account is refused and the existing imports are kept; app log `[splitwise-sync] … pass stopped (time-budget)` → provider slow or throttled, retried next run with the same window; `(page-cap)` → more than 20,000 expenses in one window, the cap needs raising. Nothing is saved and the watermark does not move on any failure |
| 200 but `status = 'error'` | items in quarantine | see Quarantine |
| 200, `inserted = 0` for days | possibly a changed bank e-mail format | no automatic watchdog exists; compare with the mailbox |

## Observability and log rotation (Phase 7)

### Container log rotation
`docker-compose.prod.yml` (`app`, `ingest`, `splitwise-ingest`) and `docker-compose.monitoring.yml` (`uptime-kuma`) enforce Docker's `json-file` driver with `max-size: "10m"` and `max-file: "5"` (50 MB max per container), keeping logs as bounded operational evidence without risking disk exhaustion.

### Uptime Kuma (`docker-compose.monitoring.yml`)
Uptime Kuma runs as a **separate** Compose project (`-p budgetspin-monitoring`) so monitoring stays online across app deploys. It publishes no host port, sits behind Traefik at `${UPTIME_KUMA_HOSTNAME:-uptime.ts.local}`, sets `no-new-privileges:true`, and persists monitors and alert channel tokens in the `uptime-kuma-data` volume (treat that volume as sensitive and back it up).

> **One-time live server setup (pending execution):**
> 1. Resolve and pin the image digest on the server before first start (never copy an unverified digest):
>    ```bash
>    docker buildx imagetools inspect louislam/uptime-kuma:1.23.16
>    # Update docker-compose.monitoring.yml image: to louislam/uptime-kuma:1.23.16@sha256:<verified-digest>
>    ```
> 2. Add `100.x.y.z uptime.ts.local` (matching `UPTIME_KUMA_HOSTNAME`) to `/etc/hosts` on the Mac.
> 3. Start the monitoring stack on the server:
>    ```bash
>    docker compose -p budgetspin-monitoring --env-file .env.production \
>      -f docker-compose.monitoring.yml up -d
>    ```
> 4. In the Uptime Kuma UI, configure an HTTP(S) monitor for BudgetSpin's `/login` endpoint and attach a free notification channel (Telegram or email).
> 5. **Verification drill (pending live):** stop the `app` container (`docker compose --env-file .env.production -f docker-compose.prod.yml stop app`), verify the alert arrives, then bring `app` back up.

*Future option noted:* Loki + Grafana for centralized log retention and querying.

## Troubleshooting
```bash
docker compose --env-file .env.production -f docker-compose.prod.yml config   # rendered config
docker inspect budget-spin-app-1 --format '{{json .Config.Labels}}'           # Traefik labels
# hit the app from inside the container namespace:
docker compose --env-file .env.production -f docker-compose.prod.yml exec app \
  node -e "fetch('http://127.0.0.1:3000/login').then(r => { console.log(r.status); process.exit(r.status < 500 ? 0 : 1); }).catch(e => { console.error(e); process.exit(1); })"
```
Common failures:
- `network proxy ... could not be found` → set `TRAEFIK_DOCKER_NETWORK` to the
  server's actual Traefik network, or create `proxy`.
- `BUDGETSPIN_AUTH_SECRET missing` → create `.env.production` and set a stable
  random secret.
- Browser can't resolve `budget-spin.ts.local` → update `/etc/hosts` with the
  server Tailscale IP.
- Resolves but Traefik 404 → verify hostname, entrypoint, TLS, labels, network.

## Database migrations and recovery

Schema changes are applied by `src/db/migrator.ts` (bundled into `/app/migrate.mjs` with zero external `.sql` files) and recorded in `schema_migrations(name, applied_at, checksum)`. Each `checksum` is the SHA-256 digest of the migration's declared canonical descriptor (`migration.source` — its SQL or serialized declarative step list); it catches accidental edits to an applied migration's declared source or ledger tampering, while full code/bundle integrity rests on the immutable container image. Legacy rows written before checksums existed (such as `payment_method_backfill`) keep `checksum = NULL` and are not re-verified or re-run.

Inspect the applied schema ledger on the server (read-only):

```bash
docker compose --env-file .env.production -f docker-compose.prod.yml exec -T app \
  node --input-type=module -e "import { DatabaseSync } from 'node:sqlite'; const db = new DatabaseSync('/app/data/budgetspin.sqlite', { readOnly: true }); console.table(db.prepare('SELECT name, applied_at, checksum FROM schema_migrations ORDER BY applied_at, rowid').all()); db.close();"
```

Run migrations explicitly (for example on a rehearsal copy before upgrading production):

```bash
docker compose --env-file .env.production -f docker-compose.prod.yml exec -T app node /app/migrate.mjs
```

Failure modes and recovery:
- **`MigrationChecksumError` (startup fails closed):** an already-applied migration's declared `source` in the image does not match the `checksum` stored in `schema_migrations`. **Never** overwrite the stored checksum in SQLite to silence the error. Instead:
  1. Confirm which image SHA/commit is deployed (`git log -1` / container image metadata) and inspect `schema_migrations` with the read-only query above.
  2. If a released migration's `source` was edited by mistake in a new build, revert that edit and ship the intended change as a new numbered migration instead.
  3. If the database ledger itself was altered unexpectedly, stop the app, preserve a forensic copy of the current SQLite file (`-wal`/`-shm` included via `VACUUM INTO` or while stopped), and restore the latest verified pre-deploy backup.
- **Interrupted resumable migration (e.g., `payment_method_backfill`, OBS-012):** non-transactional migrations process bounded chunks (500 rows) and record their `schema_migrations` marker only after all remaining rows are processed. If the container stops mid-pass, no corrupt partial transaction is left behind; re-running `node /app/migrate.mjs` (or restarting the container) safely resumes the remaining rows until the marker is recorded.
- **Failed transactional migration:** every transactional migration executes inside `BEGIN IMMEDIATE … COMMIT` and rolls back completely on error, leaving `schema_migrations` unchanged. Take a backup before retrying or rolling back the image.
- **Image rollback with newer ledger rows:** `schema_migrations` rows whose names are unknown to an older image build are preserved and ignored so rolling back to a previous compatible image does not fail on unknown future markers.

## Visa statement summaries

The Itaú IMAP pass also scans Visa statement emails using a **separate** mailbox
cursor and quarantine, so enabling it does not rewind or replace the purchase
cursor. A fresh cursor starts at UID 1; up to five statement attachments are
processed per window, with a bounded number per pass, and later windows resume from the saved checkpoint. Only
INBOX is scanned; archived or deleted messages cannot be recovered. Candidates
that are missing, oversized, unreadable, ambiguous or inconsistent with the
supported template are retained by UID and retried. The Bills page displays a
separate statement-sync warning if a pass fails or items remain retained.

The email is limited to 8 MiB and its single PDF attachment to 4 MiB. The PDF
worker accepts at most 12 pages and 40,000 text items, has a 128 MiB V8 old-generation limit, 1.5 GiB virtual address limit, CPU limit and
10-second time limit, receives no provider credentials or other parent
variables, and has no filesystem write access. A Linux seccomp filter blocks
network socket and io_uring creation; Node's permission model limits file reads
to the worker and PDF.js package. PDF.js is pinned to 6.5.438, newer than the
fixes in Mozilla advisories [GHSA-wgrm-67xf-hhpq](https://github.com/mozilla/pdf.js/security/advisories/GHSA-wgrm-67xf-hhpq)
and [GHSA-hq66-cqwq-w95j](https://github.com/mozilla/pdf.js/security/advisories/GHSA-hq66-cqwq-w95j).
The process is defense in depth, not a claim of a perfect sandbox.

Only the message ID, issue date, current due date and printed totals in UYU and
USD are retained. The issue month is a statement reference, not an inferred
closing range. The current due date is checked against its repeated occurrence
and the following due date. These are printed figures, not an independently
reconstructed ledger: a naive previous-balance-plus-lines check did not reconcile
all tested real samples, so no arithmetic reconciliation is claimed. Identical
summaries are grouped in the view; the database uses Message-ID for idempotence.
PDFs, attachment names, body text and individual statement lines are not saved.
Nothing imported from the statement creates expenses, payments or balances.

## Payment profiles

Use `/bills` to recognize recipients, review matching movements and assign a payment to a specific bill month. Recognition alone does not settle a bill or change accounting totals (`1. Recognize` → `2. Review` → `3. Allocate`).

### Migration and rehearsal
Migration `0004_payment_profiles` adds `payment_profiles` and `bill_payment_links`. Before migrating production, take a consistent SQLite backup (`VACUUM INTO`, never a raw file copy with an active WAL) and rehearse on a private copy outside the public repository:

```bash
# On the server, inside the source/toolchain environment.
# DATABASE_PATH must point to the rehearsal copy first.
export DATABASE_PATH=<private-database-path>
npm run db:migrate
npm run typecheck
npm run lint
npm test
npm run build
```

This feature adds no service, worker or scheduled job, and does not automatically import a private draft or reactivate archived bills.

### Import reviewed profiles once
A private operator-reviewed JSON draft contains a `profiles` array where each entry has `service`, `billId`, `currency`, and either `last4` + `banks` or exact `descriptions` (plus `uncertainPurpose: true` for provisional entries). Bill IDs must belong to the local account. Rehearse on a private copy first:

```bash
DATABASE_PATH=<private-database-path> node --import tsx \
  scripts/import-payment-profiles.ts <private-reviewed-draft.json>
```

The command runs in the source/toolchain environment (not the stripped production image) inside one transaction, checking bill ownership, currency, rule shape and own-account destinations. Invalid entries roll back the entire batch. A `schema_migrations` marker (`payment_profiles_reviewed_import_v1`) makes retries no-ops without overwriting later edits. The draft is not read by the app at runtime.

Import collision rule: a pre-existing bill/profile name is reused only when its status and normalized rules agree with the reviewed draft; differing rules or statuses fail the complete transaction without marking success.

### Operate from `/bills`
| Task | Expected result |
|---|---|
| Add or edit a profile | Choose a bill, status and up to eight alternative rules. Transfers require an explicit bank alias, currency and destination digits. Merchant rules use exact text and an empty bank. |
| Confirm a match | Expand matching payments, choose the bill month and link. An existing manual paid timestamp is preserved. Bank review status and accounting totals do not change. |
| Deactivate or restore | The profile stops recognizing payments while inactive. Historical links remain. Reactivation is available in the inactive list. |
| Correct an allocation | Unlink first. The paid checkbox remains until explicitly unchecked; unchecking removes the payment link too. |
| Review an archived bill | Its profile remains editable and visible. Creating or importing a profile does not reactivate the bill. |

### Diagnose, verify and roll back
- Provisional, own-account, discarded, refunded, incoming and zero-amount movements cannot settle a bill.
- A payment matching active profiles for multiple bills is ambiguous; the app refuses allocation, including overlaps with provisional profiles.
- A transaction can support at most one bill/month and a bill/month has at most one link (split payments and automatic installments are outside this version).
- A previously linked transaction discarded later shows a review warning. Profile edits preserve historical allocations.
- Acceptance check: edit a synthetic profile, confirm a match, link to a month, verify reuse is rejected, unlink and uncheck, confirm totals are unchanged, and confirm unauthenticated mutations redirect to `/login` without writes.
- Rollback: the added tables do not replace existing columns; preserve them when rolling back to a compatible image rather than dropping tables or clearing migration markers.

## Itaú PDF receipt ingest

### 1. Stage the dedicated receipt token on the server
The receipt endpoint (`/api/ingest/receipts`) uses its own bearer token at `/app/data/receipt-ingest-token`, isolated from `/app/data/ingest-token`. Generate a random URL-safe token (32–256 chars of `[A-Za-z0-9_-]`) and install it over stdin:

```bash
# First install (refuses to overwrite an existing token):
docker exec -i --user 0 budget-spin-app-1 \
  node /app/install-provider-secret.mjs receipts < /private/path/receipt-bearer-token

# Rotation (atomic replace):
docker exec -i --user 0 budget-spin-app-1 \
  node /app/install-provider-secret.mjs receipts --replace < /private/path/new-receipt-bearer-token
```

### 2. Configure the Mac client (private, outside Git and iCloud)
Store configuration and secrets in `~/.config/budgetspin-receipts/` (`chmod 700` on the directory, `chmod 600` on every file). Never place config or secrets inside a Git checkout or `~/Library/Mobile Documents` (the client refuses both).

1. Create two distinct secrets (`0600`):
   - `bearer-token`: matches `/app/data/receipt-ingest-token` on the server.
   - `hmac-secret`: at least 32 random characters, **strictly distinct** from `bearer-token`.
2. Copy `scripts/receipt-sync/config.example.json` to `~/.config/budgetspin-receipts/config.json` (`chmod 600`) and set `endpoint`, `expectedHostIp` (Tailscale `100.64.0.0/10`), `caCertPath` (and/or `pinnedCertSha256`), `sinceDate`, `watchDirs`, and `services`.
   - **Self-signed reverse-proxy certs without `keyCertSign` (macOS Python/LibreSSL):** if Traefik serves a self-signed leaf cert whose `Key Usage` omits `keyCertSign`, `/usr/bin/python3` (LibreSSL) rejects it as a CA anchor even when passed via `caCertPath`. Compute the leaf cert's DER SHA-256 fingerprint out-of-band (`openssl x509 -in ~/.config/budgetspin-receipts/ca.crt -noout -fingerprint -sha256`, stripped of `:` and lowercased) and set `"pinnedCertSha256"` (64 lowercase hex chars) in `config.json`. When both `caCertPath` and `pinnedCertSha256` are set, the client cross-checks them at startup and verifies the peer leaf DER SHA-256 immediately after the TLS handshake before sending any HTTP bytes or Bearer token. When Traefik rotates its cert, update `ca.crt` and `pinnedCertSha256` together.
3. Optionally compile the Swift PDF extractor once for faster runs:
   ```bash
   mkdir -p ~/.local/bin
   swiftc -O -o ~/.local/bin/budgetspin-pdf-extract scripts/receipt-sync/extract_pdf_lines.swift
   ```
4. Verify locally without touching the network or state files:
   ```bash
   /usr/bin/python3 scripts/receipt-sync/sync_receipts.py --dry-run
   ```
5. Install the `launchd` agent from `scripts/receipt-sync/com.budgetspin.receipt-sync.plist.example` into `~/Library/LaunchAgents/com.budgetspin.receipt-sync.plist`, replacing `<HOME>`, `<SCRIPT_PATH>`, and `<WATCH_DIR_1>`, then load it with `launchctl load -w ~/Library/LaunchAgents/com.budgetspin.receipt-sync.plist`.
   - **macOS TCC (`~/Documents` inside `launchd`):** if `watchDirs` live inside `~/Documents` (including iCloud Drive Documents), macOS TCC blocks raw `/usr/bin/python3` launched by `launchd` with `EPERM` (causing `sync_receipts.py` to fail closed with `WatchDirError` rather than wiping state). Instead of granting Full Disk Access to system `python3`, wrap the launcher once in a minimal `.app` bundle compiled from `scripts/receipt-sync/receipt_sync_launcher.swift` (`LSUIElement=true`, `NSDocumentsFolderUsageDescription`, `BudgetSpinSyncScript`, `BudgetSpinConfigPath`), sign it once (`codesign --force --sign -`), launch it once via `open` to click **Allow** for **Documents folder only**, and point the LaunchAgent's `ProgramArguments` to `BudgetSpinReceiptSync.app/Contents/MacOS/BudgetSpinReceiptSync`. Because the compiled wrapper binary does not change when `sync_receipts.py` updates, its CDHash and TCC grant stay stable.

### 3. Rotating `bearerToken` vs keeping `hmacSecret`
- **Rotate `bearerToken`** freely: install the new token on the server with `--replace` and update `~/.config/budgetspin-receipts/bearer-token` (`0600`).
- **Keep `hmacSecret` stable:** changing `hmacSecret` changes the derived `receiptKey` for previously synced PDFs, which would cause re-imported files to appear as new transactions. Back up `hmac-secret` securely offline.

### 4. Troubleshooting `/bills` receipt alerts
| Alert on `/bills` | Cause | Action |
|---|---|---|
| `Some receipts conflicted with existing imports.` | A `receiptKey` already exists in `transactions` with different date, amount, currency, or service. | Inspect `transactions` for `source = 'itau_receipt'` and verify the local PDF; the existing row was not overwritten. |
| `Some PDF receipts could not be read.` | One or more PDFs failed extraction or strict template/amount validation. | Run `sync_receipts.py --dry-run` on the Mac to inspect `parseFailures` counts. Once fixed or removed, the next sync sends a clean batch and clears the alert. |
| `Some imported receipts could not be linked to a bill.` | Target bill is missing, archived, ambiguous (`billName`), or the bill/month already has a payment or receipt link. | The transaction was still inserted for `/balance` accuracy. Review `/bills` and `services` in `config.json`. |
