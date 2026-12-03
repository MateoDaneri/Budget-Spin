#!/bin/sh
# BudgetSpin server-side deploy (Phases 4-6).
#
# Install on the server as /opt/budgetspin/deploy.sh (owned by root, mode 0755,
# NOT writable by the deploy user). It is the ONLY thing the CI deploy key can
# run, via a forced command in the deploy user's authorized_keys:
#
#   restrict,command="/opt/budgetspin/deploy.sh" ssh-ed25519 AAAA... budgetspin-ci
#
# Invocation modes
#   SSH (CI):  ssh $DEPLOY_USER@$SERVER_TS_HOST sha-<hex>
#              sshd puts the client's command in SSH_ORIGINAL_COMMAND. It must
#              be exactly one tag; nothing else (no flags, no extra words).
#   Local:     /opt/budgetspin/deploy.sh [--no-pull] sha-<hex>
#              Break-glass from a human shell on the server. --no-pull deploys
#              an image already present locally (GitHub/GHCR down). It is
#              rejected in SSH mode so the CI key cannot use it.
#
# Steps: validate tag -> lock -> SQLite backup (VACUUM INTO via unique temp
#        file + integrity check + atomic non-overwriting publish, retention N) ->
#        pull & resolve immutable image ID -> one-shot migration -> up -d ->
#        wait healthy -> verify running image ID -> smoke GET /login.
#        Any failure aborts with a distinct exit code.
#
# Exit codes: 2 usage/tag/config · 3 backup · 4 pull/image · 5 migration ·
#             6 up/image mismatch · 7 health · 8 smoke · 9 lock busy
#
# Output reaches the GitHub Actions log (public repo): this script never
# prints app logs, env values or data — only step status.

set -eu
umask 077
LC_ALL=C
export LC_ALL

DIR="${BUDGETSPIN_DIR:-/opt/budgetspin}"
COMPOSE_PROJECT="${BUDGETSPIN_COMPOSE_PROJECT:-budget-spin}"
IMAGE="${BUDGETSPIN_IMAGE:-ghcr.io/mateodaneri/budget-spin}"
KEEP="${BUDGETSPIN_BACKUP_KEEP:-10}"
RETRIES="${BUDGETSPIN_HEALTH_RETRIES:-36}"
INTERVAL="${BUDGETSPIN_HEALTH_INTERVAL:-5}"

STEP=init
HISTORY=""
LOCK=""

log() { printf '[deploy] %s\n' "$*"; }

record() {
  if [ -n "$HISTORY" ]; then
    printf '%s %s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${TAG:-?}" "$1" >>"$HISTORY" || true
  fi
}

fail() {
  code=$1
  shift
  printf '[deploy] ERROR (%s): %s\n' "$STEP" "$*" >&2
  record "failed:$STEP"
  exit "$code"
}

# Allowlist, not a denylist: sha- followed by 7..40 lowercase hex chars.
# Implemented with case patterns (not grep) so an embedded newline cannot
# smuggle a second line past a line-oriented matcher.
valid_tag() {
  case $1 in sha-*) ;; *) return 1 ;; esac
  hex=${1#sha-}
  case $hex in '' | *[!0-9a-f]*) return 1 ;; esac
  [ "${#hex}" -ge 7 ] && [ "${#hex}" -le 40 ]
}

valid_image_id() {
  case $1 in sha256:*) ;; *) return 1 ;; esac
  hex=${1#sha256:}
  case $hex in '' | *[!0-9a-f]*) return 1 ;; esac
  [ "${#hex}" -eq 64 ]
}

valid_project() {
  case $1 in [a-z0-9]*) ;; *) return 1 ;; esac
  case $1 in *[!a-z0-9_-]*) return 1 ;; esac
}

positive_int() {
  case $1 in '' | *[!0-9]*) return 1 ;; esac
  [ "$1" -ge 1 ]
}

usage() {
  fail 2 "usage: deploy.sh [--no-pull] sha-<7..40 lowercase hex>"
}

# ── 1. Parse and validate input (before touching anything) ────────────────
NO_PULL=0
if [ -n "${SSH_ORIGINAL_COMMAND+x}" ]; then
  # Forced-command mode: the whole client command must be one valid tag.
  [ "$#" -eq 0 ] || fail 2 "unexpected arguments in SSH mode"
  TAG=$SSH_ORIGINAL_COMMAND
else
  if [ "${1:-}" = "--no-pull" ]; then
    NO_PULL=1
    shift
  fi
  [ "$#" -eq 1 ] || usage
  TAG=$1
fi

# Never echo the rejected value: it is attacker-controlled input.
valid_tag "$TAG" || { TAG=rejected; fail 2 "rejected tag (expected sha-<7..40 lowercase hex>)"; }
valid_project "$COMPOSE_PROJECT" || fail 2 "BUDGETSPIN_COMPOSE_PROJECT must match ^[a-z0-9][a-z0-9_-]*$"
case $IMAGE in '' | -* | *[!A-Za-z0-9._:/-]*) fail 2 "BUDGETSPIN_IMAGE has unsupported characters" ;; esac
positive_int "$KEEP" || fail 2 "BUDGETSPIN_BACKUP_KEEP must be a positive integer"
positive_int "$RETRIES" || fail 2 "BUDGETSPIN_HEALTH_RETRIES must be a positive integer"
case $INTERVAL in '' | *[!0-9]*) fail 2 "BUDGETSPIN_HEALTH_INTERVAL must be a non-negative integer" ;; esac

cd "$DIR" || fail 2 "deploy directory not found"
[ -f docker-compose.prod.yml ] || fail 2 "docker-compose.prod.yml missing in deploy directory"
[ -f .env.production ] || fail 2 ".env.production missing in deploy directory"

# ── 2. Lock: one deploy at a time (CI and a human break-glass can collide) ─
LOCK="$DIR/.deploy.lock"
mkdir "$LOCK" 2>/dev/null || fail 9 "another deploy is running (or a stale lock: rmdir $LOCK after checking)"
trap 'rmdir "$LOCK" 2>/dev/null || true' EXIT
trap 'exit 130' HUP INT TERM
HISTORY="$DIR/deploy-history.log"

# Shell env wins over --env-file, so this pins the image for every compose call.
BUDGETSPIN_IMAGE=$IMAGE
BUDGETSPIN_TAG=$TAG
export BUDGETSPIN_IMAGE BUDGETSPIN_TAG
IMAGE_REF="$IMAGE:$TAG"
# Explicit --project-name matches top-level `name: budget-spin` in
# docker-compose.prod.yml so any checkout directory targets the exact same
# Compose project (`budget-spin-app-1`) and never spawns duplicate containers
# against `budgetspin-prod-data`.
compose() {
  docker compose --project-name "$COMPOSE_PROJECT" --env-file .env.production -f docker-compose.prod.yml "$@"
}
compose_run() {
  if [ "$NO_PULL" -eq 1 ]; then
    compose run --rm --no-deps --pull never -T --label traefik.enable=false "$@"
  else
    compose run --rm --no-deps -T --label traefik.enable=false "$@"
  fi
}
compose_up() {
  if [ "$NO_PULL" -eq 1 ]; then
    compose up -d --pull never --remove-orphans "$@"
  else
    compose up -d --remove-orphans "$@"
  fi
}

log "tag=$TAG mode=$([ -n "${SSH_ORIGINAL_COMMAND+x}" ] && echo ssh || echo local) pull=$([ "$NO_PULL" -eq 1 ] && echo no || echo yes)"

EXPECTED_IMAGE_ID=""
if [ "$NO_PULL" -eq 1 ]; then
  STEP=image-check
  EXPECTED_IMAGE_ID=$(docker image inspect --format '{{.Id}}' "$IMAGE_REF" 2>/dev/null || true)
  valid_image_id "$EXPECTED_IMAGE_ID" \
    || fail 4 "--no-pull: image $IMAGE_REF is not present locally"
fi

# ── 3. Pre-deploy backup (Phase 6) ────────────────────────────────────────
# VACUUM INTO stages to a unique per-invocation temp file inside backups/,
# sets mode 0600, verifies PRAGMA integrity_check, and publishes atomically
# via linkSync (fail-if-exists) to a unique filename so an existing backup can
# never be overwritten or deleted on error. Copying off-host is a separate task.
STEP=backup
BACKUP_JS='
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { chmodSync, existsSync, linkSync, mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
const dataDir = process.env.BUDGETSPIN_DATA_DIR || "/app/data";
const db = dataDir + "/budgetspin.sqlite";
const dir = dataDir + "/backups";
const keep = Number(process.env.BUDGETSPIN_BACKUP_KEEP);
const stamp = process.env.BUDGETSPIN_BACKUP_STAMP;
const tag = process.env.BUDGETSPIN_BACKUP_TAG;
if (!Number.isInteger(keep) || keep < 1) throw new Error("invalid BUDGETSPIN_BACKUP_KEEP");
if (!/^\d{8}T\d{6}Z$/.test(stamp) || !/^sha-[0-9a-f]{7,40}$/.test(tag)) throw new Error("invalid backup name parts");
if (!existsSync(db) || statSync(db).size === 0) {
  console.log("[backup] no existing database: first deploy, nothing to back up");
  process.exit(0);
}
process.umask(0o077);
mkdirSync(dir, { recursive: true, mode: 0o700 });
chmodSync(dir, 0o700);
const tmp = dir + "/.budgetspin-predeploy-" + stamp + "-" + process.pid + "-" + randomBytes(6).toString("hex") + ".tmp.sqlite";
let out = "";
try {
  const src = new DatabaseSync(db);
  try { src.prepare("VACUUM INTO ?").run(tmp); } finally { src.close(); }
  chmodSync(tmp, 0o600);
  const check = new DatabaseSync(tmp, { readOnly: true });
  try {
    const row = check.prepare("PRAGMA integrity_check").get();
    if (Object.values(row)[0] !== "ok") throw new Error("backup failed integrity_check");
  } finally { check.close(); }
  for (let attempt = 0; attempt < 8; attempt++) {
    const nonce = randomBytes(4).toString("hex");
    const candidate = dir + "/budgetspin-predeploy-" + stamp + "-" + tag + "-" + nonce + ".sqlite";
    try {
      linkSync(tmp, candidate);
      out = candidate;
      break;
    } catch (err) {
      if (err && err.code === "EEXIST") continue;
      throw err;
    }
  }
  if (!out) throw new Error("could not allocate unique backup filename");
} finally {
  try { if (existsSync(tmp)) unlinkSync(tmp); } catch {}
}
const outName = out.split("/").pop();
const pattern = /^budgetspin-predeploy-(\d{8}T\d{6}Z)-sha-[0-9a-f]{7,40}(?:-[0-9a-f]{4,16})?\.sqlite$/;
const prev = readdirSync(dir)
  .filter((f) => f !== outName && pattern.test(f))
  .map((f) => ({
    name: f,
    stamp: pattern.exec(f)[1],
    mtimeNs: statSync(dir + "/" + f, { bigint: true }).mtimeNs,
  }))
  .sort((a, b) => (a.stamp < b.stamp ? -1 : a.stamp > b.stamp ? 1 : a.mtimeNs < b.mtimeNs ? -1 : a.mtimeNs > b.mtimeNs ? 1 : a.name.localeCompare(b.name)));
const drop = prev.slice(0, Math.max(0, prev.length - (keep - 1)));
for (const item of drop) unlinkSync(dir + "/" + item.name);
console.log("[backup] wrote backups/" + outName + " (integrity ok; pruned " + drop.length + ", keeping newest " + keep + ")");
'
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
if [ -n "$(compose ps --status running -q app 2>/dev/null || true)" ]; then
  # Back up through the running (current) container.
  compose exec -T \
    -e BUDGETSPIN_BACKUP_KEEP="$KEEP" -e BUDGETSPIN_BACKUP_STAMP="$STAMP" -e BUDGETSPIN_BACKUP_TAG="$TAG" \
    app node --input-type=module -e "$BACKUP_JS" \
    || fail 3 "pre-deploy backup failed; nothing was changed"
else
  # App not running (first deploy or stopped): one-shot container, no writer
  # competes. traefik.enable=false keeps Traefik from routing to it.
  compose_run \
    -e BUDGETSPIN_BACKUP_KEEP="$KEEP" -e BUDGETSPIN_BACKUP_STAMP="$STAMP" -e BUDGETSPIN_BACKUP_TAG="$TAG" \
    app node --input-type=module -e "$BACKUP_JS" \
    || fail 3 "pre-deploy backup failed; nothing was changed"
fi

# ── 4. Pull the immutable artifact built and scanned by CI (Phase 4) ──────
if [ "$NO_PULL" -eq 0 ]; then
  STEP=pull
  compose pull --quiet app || fail 4 "pull of $IMAGE_REF failed (GHCR login? tag exists?)"
  EXPECTED_IMAGE_ID=$(docker image inspect --format '{{.Id}}' "$IMAGE_REF" 2>/dev/null || true)
  valid_image_id "$EXPECTED_IMAGE_ID" \
    || fail 4 "could not resolve immutable image ID for $IMAGE_REF"
fi

# ── 5. Migrate as an explicit one-shot step, BEFORE starting (Phase 6) ────
# The old container keeps serving during the migration, so migrations must be
# backward compatible (expand/contract). If this fails, the old version stays
# up and the backup above is the restore point.
STEP=migrate
compose_run app node migrate.mjs \
  || fail 5 "migration failed; app NOT restarted (old version still running). Restore point: latest file in backups/"

# ── 6. Start the new version ──────────────────────────────────────────────
STEP=up
compose_up app || fail 6 "compose up failed"
CID=$(compose ps -q app)
[ -n "$CID" ] || fail 6 "app container not found after up"

# ── 7. Wait for the Docker healthcheck ────────────────────────────────────
STEP=health
i=0
status=unknown
while [ "$i" -lt "$RETRIES" ]; do
  status=$(docker inspect --format '{{.State.Health.Status}}' "$CID" 2>/dev/null || echo unknown)
  case $status in
    healthy) break ;;
    unhealthy) break ;;
  esac
  i=$((i + 1))
  [ "$i" -lt "$RETRIES" ] && sleep "$INTERVAL"
done
[ "$status" = healthy ] || fail 7 "app not healthy (last status: $status). Inspect logs on the server; roll back by redeploying the previous tag"
log "health: healthy"

# The running container must be running the exact immutable image ID resolved
# for the requested artifact (not merely a mutable .Config.Image tag string).
STEP=verify-image
running_id=$(docker inspect --format '{{.Image}}' "$CID" 2>/dev/null || true)
[ "$running_id" = "$EXPECTED_IMAGE_ID" ] \
  || fail 6 "running container image ID does not match resolved ID for $IMAGE_REF"
running_ref=$(docker inspect --format '{{.Config.Image}}' "$CID" 2>/dev/null || true)
[ "$running_ref" = "$IMAGE_REF" ] || fail 6 "running image does not match $IMAGE_REF"

# ── 8. Smoke test: the real route answers 200 ─────────────────────────────
STEP=smoke
SMOKE_JS='fetch("http://127.0.0.1:3000/login", { redirect: "manual" }).then((r) => { console.log("[smoke] GET /login -> " + r.status); process.exit(r.status === 200 ? 0 : 1); }).catch((e) => { console.error("[smoke] " + e.message); process.exit(1); });'
compose exec -T app node -e "$SMOKE_JS" || fail 8 "smoke test GET /login failed"

STEP=done
record ok
log "deployed $IMAGE_REF"
