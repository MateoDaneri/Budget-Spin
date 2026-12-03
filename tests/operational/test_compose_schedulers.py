"""Security invariants of the Compose schedulers and the trigger-token installer.

Stdlib only. The Compose checks read the YAML as text (no parser in stdlib);
when `docker compose` is available they also check the resolved config.
Run directly with `python3 -m unittest discover -s tests/operational -v`
(`.github/workflows/ci.yml` runs only the JS/TS suite via `npm test`).
"""
import base64
import fcntl
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
COMPOSE = ROOT / "docker-compose.prod.yml"
SCHEDULERS = {"ingest": "itau", "splitwise-ingest": "splitwise"}
IMAGE = "curlimages/curl:8.11.1@sha256:c1fe1679c34d9784c1b0d1e5f62ac0a79fca01fb6377cdd33e90473c6f9f9a69"

spec = importlib.util.spec_from_file_location("install_token", ROOT / "scripts" / "install-ingest-token.py")
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)


def service_blocks(text):
    """Map each service name to its raw text block (two-space indented keys)."""
    body = ("\n" + text).split("\nservices:\n", 1)[1].split("\nvolumes:\n", 1)[0]
    blocks, name = {}, None
    for line in body.splitlines():
        if line.startswith("  ") and not line.startswith("   ") and line.rstrip().endswith(":") and not line.lstrip().startswith("#"):
            name = line.strip()[:-1]
            blocks[name] = []
        elif name:
            blocks[name].append(line)
    return {k: "\n".join(v) for k, v in blocks.items()}


class ComposeSchedulerText(unittest.TestCase):
    def setUp(self):
        self.text = COMPOSE.read_text()
        self.blocks = service_blocks(self.text)

    def test_both_schedulers_are_hardened(self):
        for name, endpoint in SCHEDULERS.items():
            with self.subTest(name):
                block = self.blocks[name]
                for line in ('user: "1000:1000"', "read_only: true", "cap_drop:\n      - ALL",
                             "security_opt:\n      - no-new-privileges:true", "pids_limit: 64",
                             "image: " + IMAGE, "profiles:\n      - " + name,
                             "networks:\n      - ingest-internal\n"):
                    self.assertIn(line, block)
                self.assertIn("http://app:3000/api/ingest/" + endpoint, block)

    def test_token_is_a_read_only_file_never_env_or_argv(self):
        for name in SCHEDULERS:
            with self.subTest(name):
                block = self.blocks[name]
                self.assertNotIn("INGEST_TOKEN:", block)
                self.assertNotIn("$$INGEST_TOKEN", block)
                self.assertIn("source: ${INGEST_TOKEN_FILE:-./.ingest-token}\n"
                              "        target: /run/ingest-token\n"
                              "        read_only: true\n"
                              "        bind:\n"
                              "          create_host_path: false", block)
                self.assertIn("token=$$(cat /run/ingest-token)", block)
                self.assertIn("| curl -K - ", block)
                self.assertNotIn(" -H ", block)

    def test_schedulers_never_mount_the_data_volume(self):
        for name in SCHEDULERS:
            self.assertNotIn("budgetspin-prod-data", self.blocks[name])
            self.assertNotIn("/app/data", self.blocks[name])

    def test_internal_network(self):
        self.assertIn("  ingest-internal:\n    internal: true", self.text)

    def test_retired_activation_script_is_gone(self):
        self.assertFalse((ROOT / "scripts" / "activate-sync.py").exists())

    def test_ignore_files_cover_default_token_and_siblings(self):
        for filename in (".gitignore", ".dockerignore"):
            lines = {line.strip() for line in (ROOT / filename).read_text().splitlines()}
            with self.subTest(filename):
                self.assertIn(".ingest-token", lines)
                self.assertIn(".ingest-token.*", lines)

    def test_ci_workflow_exists_and_runs_npm_test(self):
        ci = (ROOT / ".github" / "workflows" / "ci.yml").read_text()
        self.assertIn("run: npm test", ci)


@unittest.skipUnless(shutil.which("docker") and subprocess.run(
    ["docker", "compose", "version"], capture_output=True).returncode == 0, "docker compose not available")
class ComposeResolvedConfig(unittest.TestCase):
    """Resolve the file against an empty project directory: no .env, no token file."""

    def config(self, *profiles):
        with tempfile.TemporaryDirectory() as directory:
            args = ["docker", "compose", "-f", str(COMPOSE), "--project-directory", directory]
            for profile in profiles:
                args += ["--profile", profile]
            env = {k: v for k, v in os.environ.items() if not k.startswith(("INGEST", "SPLITWISE"))}
            result = subprocess.run(args + ["config", "--format", "json"], capture_output=True, env=env, timeout=60)
            self.assertEqual(result.returncode, 0, result.stderr.decode(errors="replace"))
            return json.loads(result.stdout), directory

    def test_base_starts_only_the_app_without_a_token_file(self):
        config, _ = self.config()
        self.assertEqual(set(config["services"]), {"app"})

    def test_profiles_resolve_hardened(self):
        config, directory = self.config(*SCHEDULERS)
        self.assertTrue(config["networks"]["ingest-internal"]["internal"])
        for name in SCHEDULERS:
            service = config["services"][name]
            self.assertEqual(service["user"], "1000:1000")
            self.assertTrue(service["read_only"])
            self.assertEqual(service["cap_drop"], ["ALL"])
            self.assertEqual(service["security_opt"], ["no-new-privileges:true"])
            self.assertEqual(service["pids_limit"], 64)
            self.assertEqual(list(service["networks"]), ["ingest-internal"])
            self.assertFalse(any(k.startswith("INGEST_TOKEN") for k in service.get("environment", {})))
            self.assertEqual(len(service["volumes"]), 1)
            volume = service["volumes"][0]
            self.assertEqual((volume["type"], volume["target"], volume["read_only"]), ("bind", "/run/ingest-token", True))
            self.assertFalse(volume["bind"]["create_host_path"])
            self.assertEqual(Path(volume["source"]).name, ".ingest-token")


class InstallerTests(unittest.TestCase):
    APP_OK = {"State": {"Running": True}, "Config": {"Env": ["NODE_ENV=production"]}}

    def run_main(self, directory, argv, app=None, exec_rc=0, exec_stdout=b""):
        calls = []

        def fake(args, input=None, **kwargs):
            calls.append((args, input, kwargs))
            if args[1] == "inspect":
                return subprocess.CompletedProcess(args, 0, json.dumps([app or self.APP_OK]).encode())
            return subprocess.CompletedProcess(args, exec_rc, exec_stdout)

        target = Path(directory) / ".ingest-token"
        with patch.object(installer.subprocess, "run", side_effect=fake), \
                patch.object(installer, "SCHEDULER_UID", os.geteuid()), \
                patch.object(installer, "SCHEDULER_GID", os.getegid()), \
                patch.dict(os.environ):
            os.environ.pop("INGEST_TOKEN_FILE", None)
            installer.main(["--token-file", str(target), *argv])
        return target, calls

    def private_dir(self):
        directory = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, directory)
        os.chmod(directory, 0o700)
        return directory

    def test_token_only_on_stdin_and_private_on_host(self):
        directory = self.private_dir()
        target, calls = self.run_main(directory, [])
        token = target.read_bytes()
        self.assertRegex(token.decode(), r"^[A-Za-z0-9_-]{32,256}$")
        self.assertEqual(target.stat().st_mode & 0o777, 0o600)
        lock_file = Path(directory) / ".ingest-token.lock"
        self.assertEqual(lock_file.stat().st_mode & 0o777, 0o600)
        self.assertEqual(sorted(p.name for p in Path(directory).iterdir()), [".ingest-token", ".ingest-token.lock"])
        self.assertEqual({args[1] for args, _, _ in calls}, {"inspect", "exec"})
        for args, _, kwargs in calls:
            self.assertNotIn(token.decode(), repr(args))
            self.assertEqual(kwargs["stderr"], subprocess.DEVNULL)
            self.assertNotIn("--user", args)
        exec_call = [c for c in calls if c[0][1] == "exec"][0]
        self.assertEqual(exec_call[1], token)
        self.assertEqual(exec_call[0][-1], "install")

    def test_refuses_overwrite_without_replace(self):
        directory = self.private_dir()
        target = Path(directory) / ".ingest-token"
        target.write_bytes(b"x" * 40)
        target.chmod(0o600)
        with self.assertRaisesRegex(RuntimeError, "--replace"):
            self.run_main(directory, [])
        self.assertEqual(target.read_bytes(), b"x" * 40)

    def test_replace_rotates_atomically(self):
        directory = self.private_dir()
        target = Path(directory) / ".ingest-token"
        target.write_bytes(b"x" * 40)
        target.chmod(0o600)
        _, calls = self.run_main(directory, ["--replace"])
        self.assertNotEqual(target.read_bytes(), b"x" * 40)
        self.assertEqual(target.stat().st_mode & 0o777, 0o600)
        self.assertEqual(sorted(p.name for p in Path(directory).iterdir()), [".ingest-token", ".ingest-token.lock"])
        self.assertEqual([c for c in calls if c[0][1] == "exec"][0][0][-1], "replace")

    def test_refuses_broad_permissions(self):
        directory = self.private_dir()
        target = Path(directory) / ".ingest-token"
        target.write_bytes(b"x" * 40)
        target.chmod(0o644)
        with self.assertRaisesRegex(RuntimeError, "not a private"):
            self.run_main(directory, ["--replace"])
        os.chmod(directory, 0o777)
        target.unlink()
        with self.assertRaisesRegex(RuntimeError, "not writable by group"):
            self.run_main(directory, [])

    def test_refuses_app_with_token_variable(self):
        app = {"State": {"Running": True}, "Config": {"Env": ["INGEST_TOKEN=abc"]}}
        directory = self.private_dir()
        with self.assertRaisesRegex(RuntimeError, "INGEST_TOKEN"):
            self.run_main(directory, [], app=app)
        self.assertFalse((Path(directory) / ".ingest-token").exists())
        self.assertEqual([p.name for p in Path(directory).iterdir() if p.name.endswith(".tmp")], [])

    def test_app_failure_leaves_host_untouched(self):
        directory = self.private_dir()
        with self.assertRaisesRegex(RuntimeError, "Could not stage"):
            self.run_main(directory, [], exec_rc=1)
        self.assertFalse((Path(directory) / ".ingest-token").exists())
        self.assertEqual([p.name for p in Path(directory).iterdir() if p.name.endswith(".tmp")], [])

    def test_host_staging_runs_before_app_mutation(self):
        directory = self.private_dir()
        calls = []

        def fake(args, input=None, **kwargs):
            calls.append(args)
            return subprocess.CompletedProcess(args, 0, json.dumps([self.APP_OK]).encode())

        target = Path(directory) / ".ingest-token"
        with patch.object(installer.subprocess, "run", side_effect=fake), \
                patch.object(installer, "SCHEDULER_UID", os.geteuid()), \
                patch.object(installer, "SCHEDULER_GID", os.getegid()), \
                patch.object(installer, "stage_host", side_effect=PermissionError("read-only dir")):
            with self.assertRaises(PermissionError):
                installer.main(["--token-file", str(target)])
        self.assertEqual([args[1] for args in calls], ["inspect"])

    def test_exclusive_lock_is_held_during_install(self):
        directory = self.private_dir()
        lock_file = Path(directory) / ".ingest-token.lock"
        lock_blocked = []

        def fake(args, input=None, **kwargs):
            if args[1] == "exec":
                fd = os.open(lock_file, os.O_RDWR)
                try:
                    try:
                        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        lock_blocked.append(False)
                    except BlockingIOError:
                        lock_blocked.append(True)
                finally:
                    os.close(fd)
                return subprocess.CompletedProcess(args, 0, b'{"existed":false}')
            return subprocess.CompletedProcess(args, 0, json.dumps([self.APP_OK]).encode())

        target = Path(directory) / ".ingest-token"
        with patch.object(installer.subprocess, "run", side_effect=fake), \
                patch.object(installer, "SCHEDULER_UID", os.geteuid()), \
                patch.object(installer, "SCHEDULER_GID", os.getegid()):
            installer.main(["--token-file", str(target)])
        self.assertEqual(lock_blocked, [True])

    def test_rollback_removes_app_token_when_host_replace_fails_on_install(self):
        directory = self.private_dir()
        calls = []

        def fake(args, input=None, **kwargs):
            calls.append((args, input, kwargs))
            if args[1] == "inspect":
                return subprocess.CompletedProcess(args, 0, json.dumps([self.APP_OK]).encode())
            return subprocess.CompletedProcess(args, 0, b'{"existed":false}')

        target = Path(directory) / ".ingest-token"
        with patch.object(installer.subprocess, "run", side_effect=fake), \
                patch.object(installer, "SCHEDULER_UID", os.geteuid()), \
                patch.object(installer, "SCHEDULER_GID", os.getegid()), \
                patch.object(installer.os, "replace", side_effect=OSError("simulated replace failure")):
            with self.assertRaisesRegex(RuntimeError, "app token rolled back"):
                installer.main(["--token-file", str(target)])
        exec_calls = [c for c in calls if c[0][1] == "exec"]
        self.assertEqual(len(exec_calls), 2)
        self.assertEqual(exec_calls[0][0][-1], "install")
        self.assertEqual(exec_calls[1][0][-1], "remove")
        self.assertFalse(target.exists())
        self.assertEqual([p.name for p in Path(directory).iterdir() if p.name.endswith(".tmp")], [])

    def test_rollback_restores_previous_app_token_when_host_replace_fails_on_replace(self):
        directory = self.private_dir()
        target = Path(directory) / ".ingest-token"
        previous_token = b"Previous_Synthetic_Token-0123456789abcdef"
        target.write_bytes(previous_token)
        target.chmod(0o600)
        calls = []
        replace_stdout = json.dumps({
            "existed": True,
            "data": base64.b64encode(previous_token).decode("ascii"),
        }).encode("utf-8")

        def fake(args, input=None, **kwargs):
            calls.append((args, input, kwargs))
            if args[1] == "inspect":
                return subprocess.CompletedProcess(args, 0, json.dumps([self.APP_OK]).encode())
            if args[-1] == "replace":
                return subprocess.CompletedProcess(args, 0, replace_stdout)
            return subprocess.CompletedProcess(args, 0, b"")

        with patch.object(installer.subprocess, "run", side_effect=fake), \
                patch.object(installer, "SCHEDULER_UID", os.geteuid()), \
                patch.object(installer, "SCHEDULER_GID", os.getegid()), \
                patch.object(installer.os, "replace", side_effect=OSError("simulated replace failure")):
            with self.assertRaisesRegex(RuntimeError, "app token rolled back"):
                installer.main(["--replace", "--token-file", str(target)])
        exec_calls = [c for c in calls if c[0][1] == "exec"]
        self.assertEqual(len(exec_calls), 2)
        self.assertEqual(exec_calls[0][0][-1], "replace")
        self.assertEqual(exec_calls[1][0][-1], "restore")
        self.assertEqual(exec_calls[1][1], previous_token)
        self.assertNotIn(previous_token.decode(), repr(exec_calls[1][0]))
        self.assertEqual(target.read_bytes(), previous_token)
        self.assertEqual([p.name for p in Path(directory).iterdir() if p.name.endswith(".tmp")], [])

    def test_token_path_precedence_with_env_production(self):
        fake_root = Path(self.private_dir())
        env_file = fake_root / ".env.production"
        with patch.object(installer, "ROOT", fake_root), patch.dict(os.environ):
            os.environ.pop("INGEST_TOKEN_FILE", None)
            # Default when .env.production is absent.
            self.assertEqual(installer.token_path(None), fake_root / ".ingest-token")
            # .env.production sets an absolute custom path (with inline comment).
            env_file.write_text("# comment\nINGEST_TOKEN_FILE=/var/lib/budgetspin/token # inline\n")
            self.assertEqual(installer.token_path(None), Path("/var/lib/budgetspin/token"))
            # Quoted relative path + export prefix resolves against ROOT.
            env_file.write_text('export INGEST_TOKEN_FILE="./.ingest-token.alt"\n')
            self.assertEqual(installer.token_path(None), fake_root / ".ingest-token.alt")
            # Empty value in .env.production falls back to default.
            env_file.write_text("INGEST_TOKEN_FILE=\n")
            self.assertEqual(installer.token_path(None), fake_root / ".ingest-token")
            # Process env overrides .env.production.
            env_file.write_text("INGEST_TOKEN_FILE=/from/dotenv\n")
            os.environ["INGEST_TOKEN_FILE"] = "/from/process-env"
            self.assertEqual(installer.token_path(None), Path("/from/process-env"))
            # CLI --token-file overrides both process env and .env.production.
            self.assertEqual(installer.token_path("/from/cli"), Path("/from/cli"))

    def test_refuses_custom_token_path_inside_checkout(self):
        fake_root = Path(self.private_dir())
        outside_dir = Path(self.private_dir())
        with patch.object(installer, "ROOT", fake_root):
            # Allowed: root .ingest-token, root .ingest-token.<suffix>, and path outside checkout.
            installer.check_checkout_path(fake_root / ".ingest-token")
            installer.check_checkout_path(fake_root / ".ingest-token.staging")
            installer.check_checkout_path(outside_dir / "custom-token")
            # Refused: arbitrary filename inside checkout, subdirectory inside checkout, lock file.
            for bad in (
                fake_root / "my-custom-token",
                fake_root / "secrets" / ".ingest-token",
                fake_root / ".ingest-token.lock",
                fake_root / ".ingest-token.abc.tmp",
            ):
                with self.subTest(bad=str(bad)):
                    with self.assertRaisesRegex(RuntimeError, "outside the repository checkout"):
                        installer.check_checkout_path(bad)

    def test_docker_wrapper_refuses_creating_anything(self):
        for verb in ("run", "network", "create", "compose", "rm"):
            with self.assertRaises(RuntimeError):
                installer.docker(verb, "x")


@unittest.skipUnless(shutil.which("node"), "node not available")
class InstallerInContainerScript(unittest.TestCase):
    """Run the in-app Node snippets against a temporary path."""

    def script(self, directory, template=None):
        target = Path(directory) / "ingest-token"
        src = template if template is not None else installer.INSTALL
        return target, src.replace("'/app/data/ingest-token'", json.dumps(str(target)))

    def node(self, script, mode, data):
        return subprocess.run(["node", "-e", script, mode], input=data, capture_output=True, timeout=30)

    def test_install_refuse_and_replace(self):
        with tempfile.TemporaryDirectory() as directory:
            target, script = self.script(directory)
            first, second = b"A" * 64, b"B" * 64
            res_install = self.node(script, "install", first)
            self.assertEqual(res_install.returncode, 0)
            self.assertEqual(json.loads(res_install.stdout.decode()), {"existed": False})
            self.assertEqual(target.stat().st_mode & 0o777, 0o600)
            self.assertNotEqual(self.node(script, "install", second).returncode, 0)
            self.assertEqual(target.read_bytes(), first)
            res_replace = self.node(script, "replace", second)
            self.assertEqual(res_replace.returncode, 0)
            meta = json.loads(res_replace.stdout.decode())
            self.assertTrue(meta["existed"])
            self.assertEqual(base64.b64decode(meta["data"]), first)
            self.assertEqual(target.read_bytes(), second)
            target.chmod(0o644)
            self.assertNotEqual(self.node(script, "replace", first).returncode, 0)
            self.assertEqual(target.read_bytes(), second)
            self.assertEqual([p.name for p in Path(directory).iterdir()], ["ingest-token"])

    def test_rollback_script_restores_and_removes(self):
        with tempfile.TemporaryDirectory() as directory:
            target, script = self.script(directory, installer.ROLLBACK)
            original, replacement = b"C" * 64, b"D" * 64
            target.write_bytes(replacement)
            target.chmod(0o600)
            res_restore = self.node(script, "restore", original)
            self.assertEqual(res_restore.returncode, 0)
            self.assertEqual(target.read_bytes(), original)
            self.assertEqual(target.stat().st_mode & 0o777, 0o600)
            self.assertEqual([p.name for p in Path(directory).iterdir()], ["ingest-token"])
            res_remove = self.node(script, "remove", b"")
            self.assertEqual(res_remove.returncode, 0)
            self.assertFalse(target.exists())
            # Idempotent remove when already absent.
            self.assertEqual(self.node(script, "remove", b"").returncode, 0)

    def test_rejects_malformed_token(self):
        with tempfile.TemporaryDirectory() as directory:
            target, script = self.script(directory)
            self.assertNotEqual(self.node(script, "install", b"short").returncode, 0)
            self.assertNotEqual(self.node(script, "install", b"x" * 40 + b"\n").returncode, 0)
            self.assertFalse(target.exists())


if __name__ == "__main__":
    unittest.main()
