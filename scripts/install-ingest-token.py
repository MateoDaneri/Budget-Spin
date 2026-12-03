#!/usr/bin/env python3
"""Create the scheduler trigger token and stage it in both places it is read.

1. Host file (default ./.ingest-token next to docker-compose.prod.yml, or
   INGEST_TOKEN_FILE / --token-file): bind-mounted read-only into the
   `ingest` and `splitwise-ingest` Compose sidecars at /run/ingest-token.
2. /app/data/ingest-token inside the running app container, read by the
   trigger routes (src/ingest/trigger-token.ts).

The token is generated here and only travels through `docker exec -i` stdin:
never argv, environment, logs or stdout. Both files are mode 0600; an existing
token is replaced only with --replace (atomic rename). Docker is used only for
`inspect` and `exec`: no container, network or image is created. Starting the
schedulers is a separate, explicit `docker compose --profile ...` step.
Run on the Docker host, from the deploy checkout, with Docker access.
"""
import argparse
import json
import os
from pathlib import Path
import re
import secrets
import stat
import subprocess
import sys

APP = "budget-spin-app-1"
# Owner of the host file: the sidecars run as `user: "1000:1000"` and read it.
SCHEDULER_UID = 1000
SCHEDULER_GID = 1000
ROOT = Path(__file__).resolve().parents[1]
DEFAULT_TOKEN_FILE = "./.ingest-token"
TOKEN_FORMAT = re.compile(rb"[A-Za-z0-9_-]{32,256}")

# Runs inside the app as its default unprivileged user (node, uid 1000), which
# owns /app/data. Same install/replace pattern as install-imap-secret.py: write a
# private sibling, then link (refuses an existing file) or rename (replace).
INSTALL = r'''const fs = require('fs');
const crypto = require('crypto');
const p = '/app/data/ingest-token';
const replace = process.argv[1] === 'replace';
const token = fs.readFileSync(0);
if (!/^[A-Za-z0-9_-]{32,256}$/.test(token.toString('utf8'))) throw Error('Invalid token');
const tmp = p + '.' + crypto.randomUUID() + '.tmp';
let created = false;
try {
  const fd = fs.openSync(tmp, 'wx', 0o600); created = true;
  try { fs.writeFileSync(fd, token); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  if (replace) {
    let st;
    try { st = fs.lstatSync(p); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (st && (!st.isFile() || (st.mode & 0o077))) throw Error('Existing token is not a private regular file');
    fs.renameSync(tmp, p); created = false;
  } else {
    fs.linkSync(tmp, p); fs.unlinkSync(tmp); created = false;
  }
} finally { if (created) try { fs.unlinkSync(tmp); } catch {} }
'''


def docker(*args, data=None):
    if args[0] not in ("inspect", "exec"):
        raise RuntimeError("Refusing Docker operation: " + args[0])
    return subprocess.run(["docker", *args], input=data, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, check=False, timeout=60)


def token_path(option):
    raw = option or os.environ.get("INGEST_TOKEN_FILE") or DEFAULT_TOKEN_FILE
    path = Path(raw)
    # Compose resolves a relative bind source against the compose file's directory.
    return path if path.is_absolute() else ROOT / path


def check_app():
    result = docker("inspect", APP)
    if result.returncode:
        raise RuntimeError("App container not found: " + APP)
    app = json.loads(result.stdout)[0]
    if not app["State"]["Running"]:
        raise RuntimeError("App container is not running")
    # An INGEST_TOKEN variable takes precedence over the file in the app, so the
    # sidecars would get 401. Fail here instead of later.
    if any(e.startswith("INGEST_TOKEN=") for e in app.get("Config", {}).get("Env") or []):
        raise RuntimeError("The app has INGEST_TOKEN set; remove it from .env.production and recreate the app")


def check_host(path, replace):
    if os.geteuid() not in (0, SCHEDULER_UID):
        raise RuntimeError(f"Run as uid {SCHEDULER_UID} (the sidecar user) or root so the sidecars can read the file")
    parent = path.parent.lstat()
    if not stat.S_ISDIR(parent.st_mode) or parent.st_mode & 0o022:
        raise RuntimeError("Token directory must be a directory not writable by group or others")
    try:
        st = path.lstat()
    except FileNotFoundError:
        return
    if not replace:
        raise RuntimeError("Token file already exists; use --replace to rotate it")
    if not stat.S_ISREG(st.st_mode) or st.st_mode & 0o077:
        raise RuntimeError("Existing token file is not a private regular file")


def write_host(path, token, replace):
    tmp = path.with_name(path.name + "." + secrets.token_hex(8) + ".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        try:
            os.write(fd, token)
            if os.geteuid() == 0:
                os.fchown(fd, SCHEDULER_UID, SCHEDULER_GID)
            os.fsync(fd)
        finally:
            os.close(fd)
        if os.lstat(tmp).st_uid != SCHEDULER_UID:
            raise RuntimeError(f"Token file must be owned by uid {SCHEDULER_UID} (the sidecar user); run as that user or root")
        if replace:
            os.replace(tmp, path)
        else:
            os.link(tmp, path)  # fails if the file appeared meanwhile
            os.unlink(tmp)
    except BaseException:
        try:
            os.unlink(tmp)
        except FileNotFoundError:
            pass
        raise


def main(argv=None):
    parser = argparse.ArgumentParser(description="Stage the scheduler trigger token privately.")
    parser.add_argument("--replace", action="store_true", help="rotate an existing token")
    parser.add_argument("--token-file", help="host token path (default: INGEST_TOKEN_FILE or ./.ingest-token)")
    args = parser.parse_args(argv)
    path = token_path(args.token_file)
    check_host(path, args.replace)
    check_app()
    token = secrets.token_urlsafe(48).encode()
    if not TOKEN_FORMAT.fullmatch(token):
        raise RuntimeError("Generated token has an unexpected format")
    result = docker("exec", "-i", APP, "node", "-e", INSTALL,
                    "replace" if args.replace else "install", data=token)
    if result.returncode:
        raise RuntimeError("Could not stage the app token; it may already exist (use --replace)")
    write_host(path, token, args.replace)
    print("Trigger token staged for the app and the sidecars.")
    if args.replace:
        print("Recreate running sidecars so they mount the new file: "
              "docker compose ... up -d --force-recreate ingest splitwise-ingest")


if __name__ == "__main__":
    try:
        main()
    except (Exception, KeyboardInterrupt) as error:
        print("Stopped:", str(error), file=sys.stderr)
        sys.exit(1)
