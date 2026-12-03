#!/usr/bin/env sh
# Break-glass deploy from a human workstation (pull mode).
#
# The normal path is CI -> .github/workflows/deploy.yml. Use this only when
# Actions is unavailable or for a manual rollback. It never builds: it asks the
# server-side deploy script (/opt/budgetspin/deploy.sh, installed from
# scripts/server-deploy.sh) to deploy an image CI already built and scanned,
# so backup -> pull -> migrate -> up -> health -> smoke stay identical.
#
#   BUDGETSPIN_SSH_TARGET=<human-user>@<server> BUDGETSPIN_TAG=sha-<hex> ./scripts/deploy-prod.sh
#   BUDGETSPIN_NO_PULL=1 ...   # GHCR down: use an image already on the server
#
# Uses a HUMAN SSH account, not the CI deploy key (that key is restricted to a
# forced command and cannot pass --no-pull).
set -eu
LC_ALL=C
export LC_ALL

: "${BUDGETSPIN_SSH_TARGET:?Set BUDGETSPIN_SSH_TARGET to user@host or an SSH alias.}"
case $BUDGETSPIN_SSH_TARGET in -*) echo "BUDGETSPIN_SSH_TARGET must not start with '-'" >&2; exit 2 ;; esac
: "${BUDGETSPIN_TAG:?Set BUDGETSPIN_TAG to the image tag to deploy (sha-<7..40 hex>).}"

REMOTE_DIR="${BUDGETSPIN_REMOTE_DIR:-/opt/budgetspin}"

# Same allowlist as the server: the tag is interpolated into a remote command.
hex=${BUDGETSPIN_TAG#sha-}
case $BUDGETSPIN_TAG in sha-*) ;; *) echo "BUDGETSPIN_TAG rejected (expected sha-<7..40 lowercase hex>)" >&2; exit 2 ;; esac
case $hex in '' | *[!0-9a-f]*) echo "BUDGETSPIN_TAG rejected (expected sha-<7..40 lowercase hex>)" >&2; exit 2 ;; esac
if [ "${#hex}" -lt 7 ] || [ "${#hex}" -gt 40 ]; then
  echo "BUDGETSPIN_TAG rejected (expected sha-<7..40 lowercase hex>)" >&2
  exit 2
fi

# The remote dir is also interpolated: allow only a conservative path charset.
case $REMOTE_DIR in /*) ;; *) echo "BUDGETSPIN_REMOTE_DIR must be absolute" >&2; exit 2 ;; esac
case $REMOTE_DIR in *[!A-Za-z0-9/._-]*) echo "BUDGETSPIN_REMOTE_DIR has unsupported characters" >&2; exit 2 ;; esac

FLAG=""
if [ "${BUDGETSPIN_NO_PULL:-0}" = "1" ]; then
  FLAG="--no-pull "
fi

ssh "$BUDGETSPIN_SSH_TARGET" "BUDGETSPIN_DIR=$REMOTE_DIR $REMOTE_DIR/deploy.sh $FLAG$BUDGETSPIN_TAG"
