#!/usr/bin/env python3
"""Create the scheduler trigger token and stage it in both places it is read.

1. Host file (precedence: --token-file > INGEST_TOKEN_FILE env >
   INGEST_TOKEN_FILE in .env.production > ./.ingest-token next to
   docker-compose.prod.yml; an exported empty INGEST_TOKEN_FILE while
   .env.production sets a non-empty value is rejected as ambiguous):
   bind-mounted read-only into the `ingest` and `splitwise-ingest` Compose
   sidecars at /run/ingest-token.
2. /app/data/ingest-token inside the running app container (default
   `budget-spin-app-1`, overridable via `BUDGETSPIN_APP_CONTAINER`), read by
   the trigger routes (src/ingest/trigger-token.ts).

The token is generated here and only travels through `docker exec -i` stdin:
never argv, environment, logs or stdout. Both files are mode 0600; concurrent
runs are serialized by a single app-scoped private exclusive lock
(`~/.local/share/budgetspin/install-token.lock`, mode 0700 dir / 0600 file,
O_NOFOLLOW, overridable via `BUDGETSPIN_INSTALL_LOCK_FILE` for tests) so
invocations targeting different `--token-file` paths still serialize against
the same app container. The host file is staged before touching the app and
committed atomically via os.replace (with best-effort rollback of
/app/data/ingest-token if the host replace fails). If the container `docker
exec` install fails or times out, a best-effort reconciliation probe checks
whether /app/data/ingest-token now matches the newly generated token and
removes it in non-replace mode or emits an explicit `--replace` recovery
command when previous bytes are unknown. Custom token filenames inside the
repository checkout are refused to avoid leaking into Git or the Docker build
context. Docker is used only for `inspect` and `exec`: no container, network or
image is created. Starting the schedulers is a separate, explicit
`docker compose --profile ...` step.
Run on the Docker host, from the deploy checkout, with Docker access.
"""
import argparse
import base64
import contextlib
import fcntl
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import stat
import subprocess
import sys

APP = "budget-spin-app-1"
CONTAINER_NAME_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]*")
# Owner of the host file: the sidecars run as `user: "1000:1000"` and read it.
SCHEDULER_UID = 1000
SCHEDULER_GID = 1000
ROOT = Path(__file__).resolve().parents[1]
DEFAULT_TOKEN_FILE = "./.ingest-token"
DEFAULT_LOCK_REL = Path(".local") / "share" / "budgetspin" / "install-token.lock"
LOCK_FILENAME = ".ingest-token.lock"
MAX_TOKEN_FILE_BYTES = 512
TOKEN_FORMAT = re.compile(rb"[A-Za-z0-9_-]{32,256}")

# Runs inside the app as its default unprivileged user (node, uid 1000), which
# owns /app/data. Same install/replace pattern as install-imap-secret.py: write a
# private sibling, then link (refuses an existing file) or rename (replace).
# In replace mode, captures any previous private file (bounded to 512 bytes) and
# emits JSON on stdout so the caller can roll back if the host commit fails.
INSTALL = r'''const fs = require('fs');
const crypto = require('crypto');
const p = '/app/data/ingest-token';
const MAX_BYTES = 512;
const replace = process.argv[1] === 'replace';
const token = fs.readFileSync(0);
if (!/^[A-Za-z0-9_-]{32,256}$/.test(token.toString('utf8'))) throw Error('Invalid token');
let prev = null;
if (replace) {
  let rfd = null;
  try {
    rfd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  if (rfd !== null) {
    try {
      const st = fs.fstatSync(rfd);
      if (!st.isFile() || (st.mode & 0o077)) throw Error('Existing token is not a private regular file');
      if (st.size > MAX_BYTES) throw Error('Existing token file is too large');
      const buf = Buffer.alloc(MAX_BYTES + 1);
      let off = 0;
      while (off < buf.length) {
        const n = fs.readSync(rfd, buf, off, buf.length - off, null);
        if (n === 0) break;
        off += n;
      }
      if (off > MAX_BYTES) throw Error('Existing token file is too large');
      prev = buf.subarray(0, off);
    } finally {
      fs.closeSync(rfd);
    }
  }
}
const tmp = p + '.' + crypto.randomUUID() + '.tmp';
let created = false;
try {
  const fd = fs.openSync(tmp, 'wx', 0o600); created = true;
  try { fs.writeFileSync(fd, token); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  if (replace) {
    fs.renameSync(tmp, p); created = false;
  } else {
    fs.linkSync(tmp, p); fs.unlinkSync(tmp); created = false;
  }
} finally { if (created) try { fs.unlinkSync(tmp); } catch {} }
process.stdout.write(JSON.stringify(prev === null ? { existed: false } : { existed: true, data: prev.toString('base64') }));
'''

# Best-effort rollback helper executed inside the app only when host os.replace
# fails after INSTALL succeeded.
ROLLBACK = r'''const fs = require('fs');
const crypto = require('crypto');
const p = '/app/data/ingest-token';
const MAX_BYTES = 512;
const mode = process.argv[1];
if (mode === 'remove') {
  try { fs.unlinkSync(p); } catch (e) { if (e.code !== 'ENOENT') throw e; }
} else if (mode === 'restore') {
  const prev = fs.readFileSync(0);
  if (prev.length > MAX_BYTES) throw Error('Previous token too large');
  const tmp = p + '.' + crypto.randomUUID() + '.tmp';
  let created = false;
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600); created = true;
    try { fs.writeFileSync(fd, prev); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, p); created = false;
  } finally { if (created) try { fs.unlinkSync(tmp); } catch {} }
} else {
  throw Error('Unknown rollback mode');
}
'''


# Best-effort reconciliation probe executed when `docker exec` for INSTALL fails
# or times out. Compares /app/data/ingest-token against the candidate token on
# stdin using constant-time comparison; in `remove-if-match` mode unlinks it
# only when it matches the newly generated token. Never echoes token bytes.
RECONCILE = r'''const fs = require('fs');
const crypto = require('crypto');
const p = '/app/data/ingest-token';
const MAX_BYTES = 512;
const mode = process.argv[1];
if (mode !== 'remove-if-match' && mode !== 'check-match') throw Error('Unknown reconcile mode');
const expected = fs.readFileSync(0);
if (!/^[A-Za-z0-9_-]{32,256}$/.test(expected.toString('utf8'))) throw Error('Invalid token');
let rfd = null;
try {
  rfd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
} catch (e) {
  if (e.code === 'ENOENT') {
    process.stdout.write(JSON.stringify({ matched: false, action: 'absent' }));
    process.exit(0);
  }
  throw e;
}
let actual = null;
try {
  const st = fs.fstatSync(rfd);
  if (st.isFile() && !(st.mode & 0o077) && st.size <= MAX_BYTES) {
    const buf = Buffer.alloc(MAX_BYTES + 1);
    let off = 0;
    while (off < buf.length) {
      const n = fs.readSync(rfd, buf, off, buf.length - off, null);
      if (n === 0) break;
      off += n;
    }
    if (off <= MAX_BYTES) actual = buf.subarray(0, off);
  }
} finally {
  fs.closeSync(rfd);
}
const matched = actual !== null && actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
if (!matched) {
  process.stdout.write(JSON.stringify({ matched: false, action: 'unchanged' }));
} else if (mode === 'remove-if-match') {
  try { fs.unlinkSync(p); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  process.stdout.write(JSON.stringify({ matched: true, action: 'removed' }));
} else {
  process.stdout.write(JSON.stringify({ matched: true, action: 'matched' }));
}
'''


def app_container():
    override = os.environ.get("BUDGETSPIN_APP_CONTAINER")
    if override is None:
        return APP
    name = override.strip()
    if not name or not CONTAINER_NAME_RE.fullmatch(name):
        raise RuntimeError("BUDGETSPIN_APP_CONTAINER must be a valid Docker container name")
    return name


def docker(*args, data=None, timeout=60):
    if args[0] not in ("inspect", "exec"):
        raise RuntimeError("Refusing Docker operation: " + args[0])
    return subprocess.run(["docker", *args], input=data, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, check=False, timeout=timeout)


def read_env_file_var(env_path, key):
    """Read a single variable from a Compose-style .env file, or None if unset."""
    try:
        text = env_path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return None
    found = None
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export ") and len(line) > 7:
            line = line[7:].lstrip()
        if "=" not in line:
            continue
        k, val = line.split("=", 1)
        if k.strip() != key:
            continue
        val = val.strip()
        if len(val) >= 2 and val[0] == val[-1] == "'":
            val = val[1:-1]
        elif len(val) >= 2 and val[0] == val[-1] == '"':
            val = val[1:-1].replace('\\"', '"').replace("\\\\", "\\")
        else:
            val = re.split(r"\s+#", val, maxsplit=1)[0].strip()
        found = val
    return found if (found and found.strip()) else None


def token_path(option, env_file=None):
    if option is not None:
        raw = option.strip()
        if not raw:
            raise RuntimeError("Token file path cannot be empty")
    else:
        ef = env_file if env_file is not None else ROOT / ".env.production"
        if "INGEST_TOKEN_FILE" in os.environ:
            env_val = os.environ["INGEST_TOKEN_FILE"].strip()
            if env_val:
                raw = env_val
            else:
                dotenv_val = read_env_file_var(ef, "INGEST_TOKEN_FILE")
                if dotenv_val:
                    raise RuntimeError(
                        "Ambiguous INGEST_TOKEN_FILE: environment sets an empty value while "
                        ".env.production sets a non-empty path; unset INGEST_TOKEN_FILE or "
                        "pass --token-file explicitly (Compose treats an exported empty "
                        "variable as overriding .env.production and falling back to ./.ingest-token)"
                    )
                raw = DEFAULT_TOKEN_FILE
        else:
            raw = read_env_file_var(ef, "INGEST_TOKEN_FILE") or DEFAULT_TOKEN_FILE
    path = Path(raw)
    # Compose resolves a relative bind source against the compose file's directory.
    return path if path.is_absolute() else ROOT / path


def check_checkout_path(path):
    """Refuse custom token paths inside the repository checkout.

    Only root-level .ingest-token (and .ingest-token.* siblings, excluding lock
    and temporary files) are covered by both .gitignore and .dockerignore.
    """
    checkout = ROOT.resolve()
    resolved = path.resolve(strict=False)
    try:
        rel = resolved.relative_to(checkout)
    except ValueError:
        return
    if len(rel.parts) == 1 and (
        rel.name == ".ingest-token"
        or (rel.name.startswith(".ingest-token.")
            and rel.name != LOCK_FILENAME
            and not rel.name.endswith(".lock")
            and not rel.name.endswith(".tmp"))
    ):
        return
    raise RuntimeError(
        "Refusing custom token path inside the repository checkout (would risk leaking "
        "into Git or the Docker build context); use ./.ingest-token or place custom "
        "token files outside the repository checkout"
    )


def check_app(container=None):
    target = container or app_container()
    result = docker("inspect", target)
    if result.returncode:
        raise RuntimeError("App container not found: " + target)
    app = json.loads(result.stdout)[0]
    if not app["State"]["Running"]:
        raise RuntimeError("App container is not running")
    # An INGEST_TOKEN variable takes precedence over the file in the app, so the
    # sidecars would get 401. Fail here instead of later.
    if any(e.startswith("INGEST_TOKEN=") for e in app.get("Config", {}).get("Env") or []):
        raise RuntimeError("The app has INGEST_TOKEN set; remove it from .env.production and recreate the app")


def check_host_dir(path):
    if os.geteuid() not in (0, SCHEDULER_UID):
        raise RuntimeError(f"Run as uid {SCHEDULER_UID} (the sidecar user) or root so the sidecars can read the file")
    parent = path.parent.lstat()
    if not stat.S_ISDIR(parent.st_mode) or parent.st_mode & 0o022:
        raise RuntimeError("Token directory must be a directory not writable by group or others")


def check_host_target(path, replace):
    try:
        st = path.lstat()
    except FileNotFoundError:
        return
    if not replace:
        raise RuntimeError("Token file already exists; use --replace to rotate it")
    if not stat.S_ISREG(st.st_mode) or st.st_mode & 0o077:
        raise RuntimeError("Existing token file is not a private regular file")


def lock_file_path():
    override = os.environ.get("BUDGETSPIN_INSTALL_LOCK_FILE")
    if override is not None:
        raw = override.strip()
        if not raw:
            raise RuntimeError("BUDGETSPIN_INSTALL_LOCK_FILE cannot be empty")
        return Path(raw)
    return Path.home() / DEFAULT_LOCK_REL


def _open_lock_dir(lock_dir):
    try:
        os.lstat(lock_dir)
    except FileNotFoundError:
        lock_dir.parent.mkdir(parents=True, exist_ok=True)
        try:
            os.mkdir(lock_dir, 0o700)
        except FileExistsError:
            pass
    dir_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    try:
        dir_fd = os.open(lock_dir, dir_flags)
    except OSError as err:
        raise RuntimeError(f"Lock directory is not an accessible real directory: {lock_dir}") from err
    try:
        st = os.fstat(dir_fd)
        if not stat.S_ISDIR(st.st_mode):
            raise RuntimeError("Lock directory must be a real directory")
        if st.st_uid != os.geteuid():
            raise RuntimeError("Lock directory must be owned by the current user")
        if st.st_mode & 0o077:
            raise RuntimeError("Lock directory must be private (mode 0700)")
        return dir_fd
    except BaseException:
        os.close(dir_fd)
        raise


@contextlib.contextmanager
def app_lock():
    """Serialize concurrent runs with a single app-scoped private exclusive flock."""
    lock_path = lock_file_path()
    if not lock_path.name or lock_path.name in (".", ".."):
        raise RuntimeError("Invalid lock file path")
    dir_fd = _open_lock_dir(lock_path.parent)
    try:
        fd = os.open(
            lock_path.name,
            os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW,
            0o600,
            dir_fd=dir_fd,
        )
    finally:
        os.close(dir_fd)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_mode & 0o077:
            raise RuntimeError("Lock file is not a private regular file")
        if st.st_uid != os.geteuid():
            raise RuntimeError("Lock file must be owned by the current user")
        fcntl.flock(fd, fcntl.LOCK_EX)
        try:
            yield lock_path
        finally:
            fcntl.flock(fd, fcntl.LOCK_UN)
    finally:
        os.close(fd)


def stage_host(path, token):
    """Stage the host token into a private mode-0600 sibling file before touching the app."""
    tmp = path.with_name(path.name + "." + secrets.token_hex(8) + ".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        try:
            view = memoryview(token)
            written = 0
            while written < len(view):
                written += os.write(fd, view[written:])
            if os.geteuid() == 0:
                os.fchown(fd, SCHEDULER_UID, SCHEDULER_GID)
            os.fsync(fd)
        finally:
            os.close(fd)
        if os.lstat(tmp).st_uid != SCHEDULER_UID:
            raise RuntimeError(f"Token file must be owned by uid {SCHEDULER_UID} (the sidecar user); run as that user or root")
        return tmp
    except BaseException:
        try:
            os.unlink(tmp)
        except FileNotFoundError:
            pass
        raise


def rollback_app(previous_token, container=None):
    """Best-effort rollback of /app/data/ingest-token when host commit fails."""
    target = container or app_container()
    if previous_token is not None:
        result = docker("exec", "-i", target, "node", "-e", ROLLBACK, "restore", data=previous_token, timeout=15)
    else:
        result = docker("exec", "-i", target, "node", "-e", ROLLBACK, "remove", data=b"", timeout=15)
    return result.returncode == 0


def parse_previous_token(stdout):
    """Return ('absent', None), ('present', bytes), or ('unknown', None)."""
    if not stdout:
        return ("unknown", None)
    try:
        meta = json.loads(stdout.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return ("unknown", None)
    if not isinstance(meta, dict) or "existed" not in meta:
        return ("unknown", None)
    if meta["existed"] is False:
        return ("absent", None)
    if meta["existed"] is True and isinstance(meta.get("data"), str):
        try:
            return ("present", base64.b64decode(meta["data"], validate=True))
        except (ValueError, TypeError):
            return ("unknown", None)
    return ("unknown", None)


def format_rerun_command(token_file_arg, container):
    parts = []
    if container != APP:
        parts.append(f"BUDGETSPIN_APP_CONTAINER={shlex.quote(container)}")
    parts.extend(["python3", "scripts/install-ingest-token.py", "--replace"])
    if token_file_arg is not None:
        parts.extend(["--token-file", shlex.quote(token_file_arg)])
    return " ".join(parts)


def reconcile_failed_install(token, replace, container, token_file_arg=None, result=None, install_err=None):
    """Reconcile container state when `docker exec` for INSTALL fails or times out."""
    rerun_cmd = format_rerun_command(token_file_arg, container)
    reason = (
        f"interrupted ({type(install_err).__name__})"
        if install_err is not None
        else f"exit status {result.returncode}"
    )
    prev_state, previous_token = ("absent", None)
    if replace:
        prev_state, previous_token = (
            parse_previous_token(result.stdout) if result is not None else ("unknown", None)
        )
    probe_mode = "remove-if-match" if prev_state == "absent" else "check-match"
    try:
        probe = docker(
            "exec", "-i", container, "node", "-e", RECONCILE, probe_mode,
            data=token, timeout=15,
        )
    except Exception:
        return (
            f"App token install failed ({reason}); WARNING: reconciliation probe failed and "
            f"container state is unknown; re-run: {rerun_cmd}"
        )
    if probe.returncode != 0:
        return (
            f"App token install failed ({reason}); WARNING: reconciliation probe failed and "
            f"container state is unknown; re-run: {rerun_cmd}"
        )
    try:
        meta = json.loads(probe.stdout.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return (
            f"App token install failed ({reason}); WARNING: reconciliation probe returned "
            f"unreadable output; re-run: {rerun_cmd}"
        )
    if not isinstance(meta, dict) or not meta.get("matched"):
        if install_err is not None:
            return f"App token install failed ({reason}); container token unchanged"
        if not replace:
            return "Could not stage the app token; it may already exist (use --replace)"
        return "Could not stage the app token (container token unchanged)"
    if meta.get("action") == "removed":
        return (
            f"App token install failed ({reason}); newly staged container token detected "
            "and rolled back"
        )
    if prev_state == "present" and previous_token is not None:
        rolled_back = False
        try:
            rolled_back = rollback_app(previous_token, container=container)
        except Exception:
            rolled_back = False
        if rolled_back:
            return (
                f"App token install failed ({reason}); newly staged container token detected "
                "and rolled back to previous token"
            )
        return (
            f"App token install failed ({reason}); WARNING: /app/data/ingest-token in {container} "
            f"was updated and rollback failed; re-run: {rerun_cmd}"
        )
    return (
        f"App token install failed ({reason}); WARNING: /app/data/ingest-token in {container} "
        f"was updated to the new token while the host file was not updated (previous token "
        f"unknown); re-run: {rerun_cmd}"
    )


def main(argv=None):
    parser = argparse.ArgumentParser(description="Stage the scheduler trigger token privately.")
    parser.add_argument("--replace", action="store_true", help="rotate an existing token")
    parser.add_argument("--token-file", help="host token path (default: INGEST_TOKEN_FILE, .env.production, or ./.ingest-token)")
    args = parser.parse_args(argv)
    container = app_container()
    path = token_path(args.token_file)
    check_checkout_path(path)
    check_host_dir(path)
    with app_lock():
        check_host_target(path, args.replace)
        check_app(container)
        token = secrets.token_urlsafe(48).encode()
        if not TOKEN_FORMAT.fullmatch(token):
            raise RuntimeError("Generated token has an unexpected format")
        staged = stage_host(path, token)
        try:
            install_err = None
            result = None
            try:
                result = docker("exec", "-i", container, "node", "-e", INSTALL,
                                "replace" if args.replace else "install", data=token)
            except BaseException as err:
                install_err = err
            if install_err is not None or result.returncode:
                message = reconcile_failed_install(
                    token=token,
                    replace=args.replace,
                    container=container,
                    token_file_arg=args.token_file,
                    result=result,
                    install_err=install_err,
                )
                if install_err is not None:
                    raise RuntimeError(message) from install_err
                raise RuntimeError(message)
            prev_state, previous_token = (
                parse_previous_token(result.stdout) if args.replace else ("absent", None)
            )
            try:
                os.replace(staged, path)
                staged = None
            except BaseException as commit_err:
                rerun_cmd = format_rerun_command(args.token_file, container)
                if prev_state == "unknown":
                    note = (
                        f"WARNING: /app/data/ingest-token in {container} was updated and previous "
                        f"token bytes are unknown; re-run: {rerun_cmd}"
                    )
                else:
                    rolled_back = False
                    try:
                        rolled_back = rollback_app(previous_token, container=container)
                    except Exception:
                        rolled_back = False
                    note = (
                        "app token rolled back"
                        if rolled_back
                        else f"WARNING: app token rollback failed; re-run: {rerun_cmd}"
                    )
                raise RuntimeError(f"Failed to commit host token ({commit_err}); {note}") from commit_err
        finally:
            if staged is not None:
                try:
                    os.unlink(staged)
                except FileNotFoundError:
                    pass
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
