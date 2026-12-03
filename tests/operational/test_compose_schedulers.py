"""Security invariants of the Compose schedulers and the trigger-token installer.

Stdlib only. The Compose checks read the YAML as text (no parser in stdlib);
when `docker compose` is available they also check the resolved config.
"""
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

    def run_main(self, directory, argv, app=None, exec_rc=0):
        calls = []

        def fake(args, input=None, **kwargs):
            calls.append((args, input, kwargs))
            if args[1] == "inspect":
                return subprocess.CompletedProcess(args, 0, json.dumps([app or self.APP_OK]).encode())
            return subprocess.CompletedProcess(args, exec_rc, b"")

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
        self.assertEqual([p.name for p in Path(directory).iterdir()], [".ingest-token"])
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
        self.assertEqual([p.name for p in Path(directory).iterdir()], [".ingest-token"])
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
        self.assertEqual(list(Path(directory).iterdir()), [])

    def test_app_failure_leaves_host_untouched(self):
        directory = self.private_dir()
        with self.assertRaisesRegex(RuntimeError, "Could not stage"):
            self.run_main(directory, [], exec_rc=1)
        self.assertEqual(list(Path(directory).iterdir()), [])

    def test_docker_wrapper_refuses_creating_anything(self):
        for verb in ("run", "network", "create", "compose", "rm"):
            with self.assertRaises(RuntimeError):
                installer.docker(verb, "x")


@unittest.skipUnless(shutil.which("node"), "node not available")
class InstallerInContainerScript(unittest.TestCase):
    """Run the in-app Node snippet against a temporary path."""

    def script(self, directory):
        target = Path(directory) / "ingest-token"
        return target, installer.INSTALL.replace("'/app/data/ingest-token'", json.dumps(str(target)))

    def node(self, script, mode, data):
        return subprocess.run(["node", "-e", script, mode], input=data, capture_output=True, timeout=30)

    def test_install_refuse_and_replace(self):
        with tempfile.TemporaryDirectory() as directory:
            target, script = self.script(directory)
            first, second = b"A" * 64, b"B" * 64
            self.assertEqual(self.node(script, "install", first).returncode, 0)
            self.assertEqual(target.stat().st_mode & 0o777, 0o600)
            self.assertNotEqual(self.node(script, "install", second).returncode, 0)
            self.assertEqual(target.read_bytes(), first)
            self.assertEqual(self.node(script, "replace", second).returncode, 0)
            self.assertEqual(target.read_bytes(), second)
            target.chmod(0o644)
            self.assertNotEqual(self.node(script, "replace", first).returncode, 0)
            self.assertEqual(target.read_bytes(), second)
            self.assertEqual([p.name for p in Path(directory).iterdir()], ["ingest-token"])

    def test_rejects_malformed_token(self):
        with tempfile.TemporaryDirectory() as directory:
            target, script = self.script(directory)
            self.assertNotEqual(self.node(script, "install", b"short").returncode, 0)
            self.assertNotEqual(self.node(script, "install", b"x" * 40 + b"\n").returncode, 0)
            self.assertFalse(target.exists())


if __name__ == "__main__":
    unittest.main()
