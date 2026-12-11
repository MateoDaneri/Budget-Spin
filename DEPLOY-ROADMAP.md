# BudgetSpin — Deploy Roadmap

> Agent-readable mirror of `DEPLOY-ROADMAP.html`. Keep both in sync (see the
> sync rule in `CLAUDE.md`). From "SSH and pray" to a real production pipeline,
> incrementally, OSS/free only, one phase per session, security integrated.

**Progress: 4 / 9 phases live-verified (44%).** Started 2026-06-09. Phases 4–7
repo automation, templates, operational tests, and runbook updates implemented
2026-12-03 — pending one-time live server setup and rehearsals.

Legend: ✅ done · ▶ next (live cutover) · ◻ pending (live setup/rehearsal) · ◌ future (not yet detailed).

## ✅ Phase 0 — Base hygiene · done 2026-06-09
*Sensitive data never travels with the code · main as source of truth.*

- `.gitignore` widened: `*.sqlite`/`-shm`/`-wal` at any path (not just `data/`),
  so root exports with financial data are uncommittable.
- Created `DEPLOY-ROADMAP.html` as the permanent tracker.
- `main` clean and pushed.
- **Security:** what enters git history is compromised forever (clones, reflogs,
  caches). The right control is preventive, not corrective; gitleaks (Phase 1)
  is the second line.

## ✅ Phase 1 — CI: verification on every push · done 2026-06-11
*Mechanical gates, not discipline · change audit trail.*

- `.github/workflows/ci.yml`: `npm ci` → typecheck → vitest → `next build`, on
  every push/PR to `main`.
- gitleaks (secret scan) + osv-scanner (deps vs OSV) on every push.
- `engines` in `package.json` + `.nvmrc` (Node 24 LTS): same Node on Mac, CI,
  Docker.
- Branch protection on `main`: CI check becomes required.
- **Extras:** real ESLint + eslint-plugin-security with documented triage ·
  Actions pinned by commit SHA · Dependabot (daily, grouped to avoid serial
  lockfile conflicts) · repo made **public** (protection on private needed a
  paid plan) · ruleset `protect-main` with no bypass (PR + 3 checks + strict
  up-to-date) · inverse test: PR #11 with a broken test → merge blocked.
- **Security:** a control that depends on a human remembering to run it is not a
  control. Secrets and vulnerable deps scanned on every push, no exception.
- Tools: GitHub Actions, gitleaks, osv-scanner. Files: `ci.yml`,
  `package.json`, `.nvmrc`.
- **Follow-up identified 2026-06-23 · pending:** two native GitHub features
  left unenabled, complementing (not replacing) the above — free on a public
  repo, pure Settings toggle, no workflow changes. **Dependabot Malware
  alerts** (packages *confirmed* malicious — typosquats, compromised
  maintainer accounts — distinct from osv-scanner, which only matches
  already-reported CVEs) and **native Secret scanning + push protection**
  (provider-validated patterns, and can block the push before a secret ever
  enters history — gitleaks in CI only warns after the fact). Fits here
  because it's the same family as gitleaks/osv-scanner (Phase 1 gates), not
  image-related (Phase 3). No dependency on any future phase — can be
  enabled whenever, via Settings → Code security.

## ✅ Phase 2 — Reproducible & hardened image · done 2026-06-15
*Attack surface · reproducibility · least privilege at runtime.*

- `next.config.ts`: `output: "standalone"` (traced runtime: 319 → 12 packages).
- Multi-stage Dockerfile: builder with `npm ci`; final stage only standalone +
  static + public + `migrate.mjs` (no devDeps, no toolchain, no `src/`).
- Base **Node 24 slim pinned by digest** (`sha256:2c87…`) instead of the
  floating `node:25-slim` tag.
- `USER node` (uid 1000): no longer root; code stays root-owned read-only, only
  `data/` is writable.
- `db:migrate` without devDependencies: `migrate.ts` bundled with **esbuild**
  into a self-contained `migrate.mjs`.
- Deploy unchanged: server still does `build:` — zero conflict.
- **Extras:** detected that the standalone trace leaked the **dev sqlite** into
  the artifact → two-layer fix (`outputFileTracingExcludes` + `rm` in the
  builder, defense in depth) · `docker-compose.prod.yml` CMD →
  `node migrate.mjs && node server.js` (no npm at runtime) · `docker` ecosystem
  added to Dependabot (digest pin needs patch alerts) · `ENV HOSTNAME=0.0.0.0`
  to preserve the standalone `server.js` binding.
- **Security:** single-stage as root with full toolchain = max attack surface;
  multi-stage non-root with pinned base = min. `npm ci` + digest pin = artifact
  integrity.
- Tools: Docker multi-stage, esbuild. Files: `Dockerfile`, `next.config.ts`,
  `docker-compose.prod.yml`, `dependabot.yml`.
- **Verified:** image 1.75 GB → 421 MB (−76%) · `whoami` = node (uid 1000) ·
  `migrate.mjs` runs standalone · GET `/login` 200.

## ✅ Phase 3 — Build & publish in CI · done 2026-06-22
*Build-once · immutable artifact · scanning as a gate.*

- CI builds the image after tests (buildx + Actions cache).
- Immutable tags: `ghcr.io/mateodaneri/budget-spin:sha-<short>` + `:latest`.
- **Trivy** scans the image BEFORE push — gate on CRITICAL/HIGH (`ignore-unfixed`,
  with explicit risk acceptances via `.trivyignore-gate`, justified and expiring).
- **syft** generates SBOM (SPDX JSON) as a run artifact.
- Reporting decoupled from the gate: SARIF → GitHub code scanning (Security
  tab) and Trivy JSON → artifact for DefectDojo import — neither filters the
  risk acceptances, so accepted risk stays visible.
- Push to GHCR (**private** package) with `GITHUB_TOKEN` (`packages: write`,
  scoped to the job) — main only, never from a PR.
- Server untouched: images wait "on hold" in the registry.
- **Extras:** caught that Dependabot had merged a base-image major bump alone
  (`node:24-slim → node:26-slim`, Node 26 was *Current*, not LTS — PR #18)
  because the `docker` ecosystem had no major-version guard, unlike npm →
  reverted + structural `ignore` by `update-types` in `dependabot.yml` ·
  **2 new watch workflows**: `node-lts-watch.yml` (queries the endoflife.date
  API, opens an issue the day the next major reaches LTS) and
  `repo-activity-watch.yml` (warns before GitHub auto-disables scheduled
  workflows after 60 days of inactivity — verified that a cron run itself
  doesn't count as activity).
- **Security:** the image that passed tests and scan is bit-for-bit what runs in
  prod. SBOM = knowing what's inside when the next dependency CVE drops. An
  image scanned clean today can fail the gate tomorrow with no code change —
  the world discovers new CVEs against binaries you never touched (happened
  twice this phase: esbuild, then undici).
- Tools: GHCR, Trivy, syft, buildx, code scanning. Files: `ci.yml`,
  `.trivyignore-gate`, `dependabot.yml`, `node-lts-watch.yml`,
  `repo-activity-watch.yml`.
- **Verified:** image visible in GHCR (private) tagged by SHA · Trivy gate green
  on the `main` run · SBOM and JSON downloadable as artifacts · Security tab
  populated with SARIF.

## ▶ Phase 4 — CD: CI triggers the deploy · repo ready (2026-12-03), pending live setup
*Human access ≠ machine access · blast radius per credential.*

- **Implemented in repo (verified locally):**
  - `scripts/server-deploy.sh` (installed on server as root-owned `0755`
    `/opt/budgetspin/deploy.sh`): strict `^sha-[0-9a-f]{7,40}$` allowlist on
    `$SSH_ORIGINAL_COMMAND` / `$1`, lockfile serialization, explicit
    `--project-name "${BUDGETSPIN_COMPOSE_PROJECT:-budget-spin}"` on every
    `docker compose` call, unified `BUDGETSPIN_IMAGE` + `BUDGETSPIN_TAG`
    exports, backup → pull + immutable `sha256:...` image ID resolution
    (`docker image inspect --format '{{.Id}}'`) → migrate →
    `up -d --remove-orphans app` → bounded healthcheck → running container
    `.Image` ID + `.Config.Image` verification → internal `GET /login` smoke
    check, distinct exit codes (`2`–`9`), `deploy-history.log`. `--no-pull` is
    local-only (rejected in SSH forced-command mode) and passes `--pull never`
    to both `compose run` and `compose up` so Docker never contacts GHCR.
  - `docker-compose.prod.yml`: pinned top-level `name: budget-spin` (matching
    `budget-spin-app-1` regardless of checkout directory so duplicate
    containers cannot spawn against `budgetspin-prod-data`) and switched `app`
    from `build: .` to
    `image: ${BUDGETSPIN_IMAGE:-ghcr.io/mateodaneri/budget-spin}:${BUDGETSPIN_TAG:-latest}`
    (server never builds).
  - `.github/workflows/deploy.yml`: `workflow_run` on successful `CI` push to
    `main` in this repo, gated by `vars.BUDGETSPIN_CD_ENABLED == 'true'`,
    `permissions: contents: read`, `environment: production`,
    `concurrency: { group: deploy-production, cancel-in-progress: false }`,
    ephemeral Tailscale join via SHA-pinned `tailscale/github-action` (OAuth
    client scoped to `tag:ci-deploy`), and native `openssh-client` with
    `StrictHostKeyChecking=yes` + `DEPLOY_KNOWN_HOSTS` (no checkout, no TOFU).
  - `scripts/deploy-prod.sh`: updated to pull-mode break-glass validating
    `BUDGETSPIN_TAG` (`^sha-[0-9a-f]{7,40}$`) and invoking `/opt/budgetspin/deploy.sh`
    (optional `BUDGETSPIN_NO_PULL=1`).
  - `tests/operational/test_server_deploy.py`: `sh -n` + stubbed-`docker`/
    `ssh` end-to-end tests and structural checks for scripts, workflow, and
    compose files.
- **Pending live on server (one-time setup):**
  - Create dedicated `deploy` user + install `scripts/server-deploy.sh` as
    root-owned `0755` `/opt/budgetspin/deploy.sh` (not writable by `deploy`).
  - Add restricted SSH key in `authorized_keys`:
    `restrict,command="/opt/budgetspin/deploy.sh" ssh-ed25519 ...`.
  - Configure fine-grained PAT (**`read:packages` only**) on server for
    `docker login ghcr.io`.
  - Configure Tailscale `tag:ci-deploy` ACL (`<server>:22` only) + OAuth client
    (`auth_keys` write, `tag:ci-deploy`), GitHub `production` environment
    secrets (`SSH_DEPLOY_KEY`, `DEPLOY_KNOWN_HOSTS`, `DEPLOY_HOST`,
    `DEPLOY_USER`, `TAILSCALE_OAUTH_CLIENT_ID`, `TAILSCALE_OAUTH_SECRET`), and
    set `vars.BUDGETSPIN_CD_ENABLED=true`.
  - Verify end-to-end push-to-`main` deploy and confirm interactive SSH
    (`ssh $DEPLOY_USER@$SERVER_TS_HOST bash`) is rejected.
- **Security:** if the CI secret leaks, the attacker can only trigger a deploy of
  an image already published to GHCR — no shell, no `--no-pull`, no data read.
  Blast radius proportional to each credential's function.
- Files: `.github/workflows/deploy.yml`, `scripts/server-deploy.sh`,
  `scripts/deploy-prod.sh`, `docker-compose.prod.yml`,
  `tests/operational/test_server_deploy.py`.

## ◻ Phase 5 — Instant rollback · repo ready (2026-12-03), pending live rehearsal
*Rollback as a rehearsed capability, not theory · MTTR.*

- **Implemented in repo (verified locally):**
  - `.github/workflows/deploy.yml`: `workflow_dispatch` with required `tag`
    input validated against `^sha-[0-9a-f]{7,40}$` (intentionally not gated by
    `BUDGETSPIN_CD_ENABLED`, so rollback works even while auto-CD is off).
  - `scripts/server-deploy.sh` (`--no-pull` local mode) and
    `scripts/deploy-prod.sh` (`BUDGETSPIN_NO_PULL=1`): break-glass rollback
    using an image already cached on the server when GitHub/GHCR is down.
  - `RUNBOOK.md` / `RUNBOOK.html`: step-by-step Actions rollback and break-glass
    procedures, including schema compatibility caveats.
- **Pending live on server:**
  - **Real rehearsal:** deploy `sha-N`, roll back to `sha-N−1` via
    `workflow_dispatch` (and test `--no-pull` break-glass), time it, and record
    observed MTTR in `RUNBOOK`.
- **Concept:** a rollback never rehearsed doesn't exist. The question for every
  deploy: how do I go back in 30 seconds?
- Files: `.github/workflows/deploy.yml`, `scripts/server-deploy.sh`,
  `scripts/deploy-prod.sh`, `RUNBOOK.html`, `RUNBOOK.md`.

## ◻ Phase 6 — Migrations as an explicit step + backup · repo ready (2026-12-03), pending live verification
*Migrate ≠ start · backup before any irreversible change.*

- **Implemented in repo (verified locally):**
  - `docker-compose.prod.yml`: removed `node migrate.mjs &&` from `app`
    `command:` while keeping the `BUDGETSPIN_AUTH_SECRET` guard
    (`exec node server.js`), stopping startup-time migration so `deploy.sh`
    runs `backup → migrate.mjs → up -d` explicitly. *(Note: request-path
    helpers in `src/db/repository.ts` still call idempotent `migrate()` as an
    in-app safeguard, so direct container startup without `deploy.sh` can still
    trigger schema updates on first request; fully separating app runtime from
    DDL is a future multi-replica concern.)*
  - `scripts/server-deploy.sh`: pre-deploy SQLite `VACUUM INTO` backup via
    `node:sqlite` staged to a unique per-invocation temp file inside
    `/app/data/backups/` (`.budgetspin-predeploy-<UTC>-<pid>-<rand>.tmp.sqlite`),
    set to mode `0600` (dir `0700`), verified with `PRAGMA integrity_check`,
    and published atomically via non-overwriting hard-link (`linkSync`) to
    `budgetspin-predeploy-<UTC>-<tag>-<rand>.sqlite` (on error, cleanup removes
    only this invocation's temp file and never touches pre-existing backups;
    prunes oldest beyond `${BUDGETSPIN_BACKUP_KEEP:-10}`, handles first-ever
    empty DB cleanly) → pull → explicit one-shot
    `docker compose ... run --rm --no-deps -T --label traefik.enable=false app node migrate.mjs`
    (with `--pull never` in `--no-pull` mode) → only then `up -d`. Aborts
    before `pull` if backup fails and before `up -d` if migration fails.
  - `tests/operational/test_server_deploy.py`: real `node:sqlite` backup tests
    (mode `0600`, SQLite header, retention pruning, same-second collision
    safety on both failure and success, empty DB skip, abort & temp cleanup on
    corrupt DB) + `--project-name`, `--pull never`, immutable `.Image` ID
    verification, and abort-before-`up` migration tests.
  - `RUNBOOK.md` / `RUNBOOK.html`: automatic pre-deploy backup restore steps
    and expand/contract migration guidance.
- **Pending live on server:**
  - Verify a live deploy creates the `0600` pre-deploy backup and runs the
    separate `migrate.mjs` step cleanly, and rehearse restoring a backup into a
    throwaway container/volume.
- **Security:** a failed migration without a backup is data loss. The pre-deploy
  backup is the safety net for the one part that can't be rebuilt: the data.
- Files: `docker-compose.prod.yml`, `scripts/server-deploy.sh`,
  `tests/operational/test_server_deploy.py`, `RUNBOOK.html`, `RUNBOOK.md`.

## ◻ Phase 7 — Observability · repo ready (2026-12-03), pending live setup
*Find out before the user does · logs as evidence.*

- **Implemented in repo (verified locally):**
  - `docker-compose.prod.yml`: `x-logging` anchor (`json-file`,
    `max-size: "10m"`, `max-file: "5"`) applied to `app`, `ingest`, and
    `splitwise-ingest`.
  - `docker-compose.monitoring.yml`: **Uptime Kuma** (OSS) as a separate
    Compose project (`-p budgetspin-monitoring`) behind Traefik
    (`${UPTIME_KUMA_HOSTNAME:-uptime.ts.local}`, no published host port),
    `no-new-privileges:true`, persistent `uptime-kuma-data` volume, same log
    rotation, and explicit instructions to resolve and pin the verified
    `sha256` digest on the server before first start.
  - `RUNBOOK.md` / `RUNBOOK.html`: setup, digest-pinning, alerting, and
    failure-drill instructions. Future noted: Loki + Grafana for centralized
    logs.
- **Pending live on server:**
  - Resolve and pin the verified Uptime Kuma image digest on the server
    (`docker buildx imagetools inspect louislam/uptime-kuma:1.23.16`), start the
    monitoring stack, configure the `/login` monitor + free alert channel
    (Telegram/email), and run the failure drill (stop `app` → confirm alert
    arrives).
- **Security:** logs are evidence; without rotation they're lost or fill the
  disk. Deliberate retention, not accidental.
- Tools: Uptime Kuma, Docker log rotation. Files: `docker-compose.prod.yml`,
  `docker-compose.monitoring.yml`, `RUNBOOK.html`, `RUNBOOK.md`.

## ◌ Phase 8 — Pull-based GitOps + secrets management · future
*Nobody holds credentials toward prod · desired state declared in git.*

- Watchtower or a systemd timer polling GHCR: inverts credential direction (the
  server reaches out; nothing comes in).
- SOPS + age: encrypted, versioned `.env.production` in the repo.
- Planned in detail when we get there; with a single server the cost/benefit is
  evaluated then.
- Candidate tools: Watchtower, SOPS, age.

---

## Learning backlog

Topics that surfaced and stayed open. They block no phase; resume when there's
energy/context. On closing one: strike through and date it.

- **npm/npx low-level** — binary resolution (`node_modules/.bin`, symlinks, PATH
  in scripts), npx download fallback and typosquatting risk, `npx --no-install`.
  *(skimmed 2026-06-09; revisit)*
- ~~**OOM in `repository.test.ts`**~~ — *resolved 2026-06-09 (`09405ff`)*:
  timezone bug in `addMonths` (built a UTC date, read it with local getters →
  no-op in UTC−3 → infinite loop). Lesson: it passed on UTC runners — CI alone
  wouldn't have caught it; run tests with a non-UTC TZ in CI.
- ~~**Triage of the first lint's 8 findings**~~ — *resolved 2026-06-09
  (`5542048`)*: 1 real fix, 5 documented FPs, object-injection off globally with
  rationale. Lint with `--max-warnings 0` as a gate.
- **Linter vs real SAST** — where eslint-plugin-security ends and Semgrep/CodeQL
  begins.
- **Timing attacks on credential comparison** — why `===` leaks info, how
  `timingSafeEqual` works.
- **ReDoS** — catastrophic backtracking in regex.
- **Expand/contract migrations** — the full pattern (touched in Phase 6).
- **Zero-downtime / rolling deploys** — Swarm/K8s, and simulating it with
  compose+Traefik.
- **Node lifecycle (Current/LTS/EOL)** — why prod uses LTS only.
- **Secrets beyond .env** — SOPS+age, Vault, Actions environment protection
  (touched in Phases 4 and 8).
- **12-factor app** — what BudgetSpin complies with and what it doesn't.
- **What each GitHub Action we use does** — deep dive of `actions/checkout`,
  `setup-node`, `docker/setup-buildx-action`, `build-push-action`,
  `metadata-action`, `login-action`, `aquasecurity/trivy-action`,
  `anchore/sbom-action`, `gitleaks-action`, `osv-scanner-action`: what each runs
  internally, key inputs, and why each is a supply-chain dependency (third-party
  code in the runner). *(surfaced in Phase 3)*
- **The `GITHUB_TOKEN`** — what it is, how it's minted per-job and ephemeral, its
  permissions model (`contents: read` default, `packages: write` scoped to the
  `image` job), how it differs from a PAT, and its relation to the
  `read:packages` PAT the server will use in Phase 4. *(surfaced in Phase 3)*

## Principles governing the roadmap

- **Build once, deploy everywhere:** the artifact is built once in CI; prod
  never compiles.
- **No spending:** given alternatives, always the OSS/free one if the learning
  goal is the same.
- **Anti-conflict ordering:** image hardening (P2) before publishing (P3); the
  compose switches to `image:` only with CD (P4); migrations (P6) after the
  definitive deploy script exists.
- **One phase per session,** system working at the end, RUNBOOK and this roadmap
  updated in the same turn.
- **Security integrated:** each phase names its angle (supply chain, attack
  surface, least privilege, integrity, evidence).
