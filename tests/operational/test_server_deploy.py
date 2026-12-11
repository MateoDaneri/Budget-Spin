"""Operational tests for the deploy pipeline (Phases 4-7).

Nothing here touches Docker, SSH or the network: `docker` and `ssh` are fake
executables placed first in PATH that record every call. Run with:

    python3 -m unittest discover -s tests/operational -v
"""
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import tempfile
import textwrap
import unittest

ROOT = Path(__file__).resolve().parents[2]
SERVER_DEPLOY = ROOT / 'scripts/server-deploy.sh'
DEPLOY_PROD = ROOT / 'scripts/deploy-prod.sh'
PROD_COMPOSE = ROOT / 'docker-compose.prod.yml'
MONITORING_COMPOSE = ROOT / 'docker-compose.monitoring.yml'
DEPLOY_WORKFLOW = ROOT / '.github/workflows/deploy.yml'
CI_WORKFLOW = ROOT / '.github/workflows/ci.yml'
IMAGE = 'ghcr.io/mateodaneri/budget-spin'
TAG = 'sha-1a2b3c4'
IMAGE_ID = 'sha256:' + 'a' * 64

FAKE_DOCKER = textwrap.dedent('''\
    #!/usr/bin/env python3
    import json, os, subprocess, sys
    argv = sys.argv[1:]
    joined = ' '.join(argv)
    step = 'other'
    if argv[:1] == ['compose']:
        sub = next((a for a in argv if a in ('ps', 'exec', 'run', 'pull', 'up')), None)
        if any(a.startswith('BUDGETSPIN_BACKUP_KEEP=') for a in argv):
            step = 'backup'
        elif sub == 'run' and 'migrate.mjs' in argv:
            step = 'migrate'
        elif sub == 'exec' and '/login' in joined:
            step = 'smoke'
        elif sub == 'ps':
            step = 'ps-running' if '--status' in argv else 'ps'
        elif sub in ('pull', 'up'):
            step = sub
    elif argv[:2] == ['image', 'inspect']:
        step = 'image-inspect'
    elif argv[:1] == ['inspect']:
        if 'Health' in joined:
            step = 'health'
        elif '{{.Image}}' in joined:
            step = 'inspect-image-id'
        else:
            step = 'inspect-image'
    with open(os.environ['FAKE_LOG'], 'a') as log:
        log.write(json.dumps({
            'step': step,
            'argv': argv,
            'env': {
                'BUDGETSPIN_IMAGE': os.environ.get('BUDGETSPIN_IMAGE'),
                'BUDGETSPIN_TAG': os.environ.get('BUDGETSPIN_TAG'),
            },
        }) + '\\n')
    if step == os.environ.get('FAKE_FAIL'):
        sys.exit(1)
    if step == 'ps-running':
        print(os.environ.get('FAKE_RUNNING_CID', ''))
    elif step == 'ps':
        print('cid123')
    elif step == 'health':
        print(os.environ.get('FAKE_HEALTH', 'healthy'))
    elif step == 'inspect-image-id':
        print(os.environ.get('FAKE_CONTAINER_IMAGE_ID', ''))
    elif step == 'inspect-image':
        print(os.environ.get('FAKE_IMAGE', ''))
    elif step == 'image-inspect':
        if os.environ.get('FAKE_IMAGE_PRESENT', '1') != '1':
            sys.exit(1)
        print(os.environ.get('FAKE_RESOLVED_IMAGE_ID', ''))
    elif step == 'backup' and os.environ.get('FAKE_DATA_DIR'):
        # Execute the real backup script locally against a temp data dir.
        env = dict(os.environ, BUDGETSPIN_DATA_DIR=os.environ['FAKE_DATA_DIR'])
        for i, a in enumerate(argv):
            if a == '-e' and '=' in argv[i + 1]:
                k, v = argv[i + 1].split('=', 1)
                env[k] = v
        script = argv[argv.index('-e', argv.index('node')) + 1]
        sys.exit(subprocess.call(['node', '--input-type=module', '-e', script], env=env))
''')

FAKE_SSH = textwrap.dedent('''\
    #!/usr/bin/env python3
    import json, os, sys
    with open(os.environ['FAKE_LOG'], 'a') as log:
        log.write(json.dumps({'step': 'ssh', 'argv': sys.argv[1:]}) + '\\n')
''')


def node_has_sqlite():
    if not shutil.which('node'):
        return False
    probe = subprocess.run(['node', '-e', "require('node:sqlite')"], capture_output=True)
    return probe.returncode == 0


class Harness:
    def __init__(self):
        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name)
        self.bin = base / 'bin'
        self.bin.mkdir()
        for name, body in (('docker', FAKE_DOCKER), ('ssh', FAKE_SSH)):
            path = self.bin / name
            path.write_text(body)
            path.chmod(0o755)
        self.deploy_dir = base / 'deploy'
        self.deploy_dir.mkdir()
        shutil.copy(PROD_COMPOSE, self.deploy_dir / 'docker-compose.prod.yml')
        (self.deploy_dir / '.env.production').write_text('')
        self.data_dir = base / 'data'
        self.data_dir.mkdir()
        self.log = base / 'calls.jsonl'

    def env(self, **extra):
        env = {k: v for k, v in os.environ.items() if k != 'SSH_ORIGINAL_COMMAND' and not k.startswith('BUDGETSPIN_')}
        env.update({
            'PATH': f'{self.bin}{os.pathsep}{os.environ["PATH"]}',
            'FAKE_LOG': str(self.log),
            'FAKE_IMAGE': f'{IMAGE}:{TAG}',
            'FAKE_IMAGE_PRESENT': '1',
            'FAKE_RESOLVED_IMAGE_ID': IMAGE_ID,
            'FAKE_CONTAINER_IMAGE_ID': IMAGE_ID,
            'BUDGETSPIN_DIR': str(self.deploy_dir),
            'BUDGETSPIN_HEALTH_RETRIES': '3',
            'BUDGETSPIN_HEALTH_INTERVAL': '0',
        })
        env.update(extra)
        return env

    def run(self, script, *args, **env):
        return subprocess.run(['sh', str(script), *args], env=self.env(**env), capture_output=True, text=True, timeout=60)

    def calls(self):
        if not self.log.exists():
            return []
        return [json.loads(line) for line in self.log.read_text().splitlines()]

    def steps(self):
        out = []
        for call in self.calls():
            if call['step'] not in ('backup', 'pull', 'migrate', 'up', 'health', 'smoke', 'image-inspect'):
                continue
            if out and out[-1] == call['step']:
                continue
            out.append(call['step'])
        return out

    def install_fixed_date(self, stamp='20261203T120000Z', iso='2026-12-03T12:00:00Z'):
        script = textwrap.dedent(f'''\
            #!/bin/sh
            case "$*" in
              *%Y%m%dT%H%M%SZ*) printf '%s\\n' '{stamp}' ;;
              *) printf '%s\\n' '{iso}' ;;
            esac
        ''')
        path = self.bin / 'date'
        path.write_text(script)
        path.chmod(0o755)

    def close(self):
        self.tmp.cleanup()


class ShellSyntaxTests(unittest.TestCase):
    def test_scripts_parse_with_sh_n(self):
        for script in (SERVER_DEPLOY, DEPLOY_PROD):
            result = subprocess.run(['sh', '-n', str(script)], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, f'{script.name}: {result.stderr}')

    def test_server_deploy_is_executable(self):
        self.assertTrue(SERVER_DEPLOY.stat().st_mode & stat.S_IXUSR)


class ServerDeployTests(unittest.TestCase):
    def setUp(self):
        self.h = Harness()

    def tearDown(self):
        self.h.close()

    BAD_TAGS = [
        '', 'latest', 'sha-', 'sha-abc12', 'sha-ABCDEF1', 'sha-1a2b3c4g', 'SHA-1a2b3c4',
        'sha-' + 'a' * 41, 'sha-1a2b3c4; rm -rf /', 'sha-1a2b3c4 && id', '$(id)', '`id`',
        'sha-1a2b3c4\nsha-1a2b3c5', 'sha-1a2b3c4 ', ' sha-1a2b3c4', '--no-pull sha-1a2b3c4',
        '../sha-1a2b3c4', 'sha-1a2b3c4/../x',
    ]

    EXPECTED_REJECT_ERR = '[deploy] ERROR (init): rejected tag (expected sha-<7..40 lowercase hex>)'

    def test_rejects_bad_tags_over_ssh_without_calling_docker(self):
        for bad in self.BAD_TAGS:
            with self.subTest(tag=bad):
                result = self.h.run(SERVER_DEPLOY, SSH_ORIGINAL_COMMAND=bad)
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertEqual(result.stdout, '')
                self.assertEqual(result.stderr.strip(), self.EXPECTED_REJECT_ERR)
        self.assertEqual(self.h.calls(), [])

    def test_rejects_bad_tags_as_local_argument(self):
        for bad in self.BAD_TAGS:
            with self.subTest(tag=bad):
                result = self.h.run(SERVER_DEPLOY, bad)
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertEqual(result.stdout, '')
                self.assertEqual(result.stderr.strip(), self.EXPECTED_REJECT_ERR)
        self.assertEqual(self.h.calls(), [])

    def test_accepts_full_length_sha(self):
        tag = 'sha-' + '0123456789abcdef0123456789abcdef01234567'
        result = self.h.run(SERVER_DEPLOY, SSH_ORIGINAL_COMMAND=tag, FAKE_IMAGE=f'{IMAGE}:{tag}')
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_ssh_deploy_runs_steps_in_order(self):
        result = self.h.run(SERVER_DEPLOY, SSH_ORIGINAL_COMMAND=TAG)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.h.steps(), ['backup', 'pull', 'image-inspect', 'migrate', 'up', 'health', 'smoke'])
        calls = {c['step']: c['argv'] for c in self.h.calls()}
        self.assertEqual(calls['migrate'][-2:], ['node', 'migrate.mjs'])
        for flag in ('--rm', '--no-deps', '-T'):
            self.assertIn(flag, calls['migrate'])
        self.assertIn('traefik.enable=false', calls['migrate'])
        self.assertNotIn('--pull', calls['migrate'])
        self.assertIn('--remove-orphans', calls['up'])
        self.assertNotIn('--pull', calls['up'])
        self.assertEqual(calls['up'][-1], 'app')
        self.assertIn('-d', calls['up'])
        self.assertEqual(calls['image-inspect'], ['image', 'inspect', '--format', '{{.Id}}', f'{IMAGE}:{TAG}'])
        self.assertEqual(calls['inspect-image-id'], ['inspect', '--format', '{{.Image}}', 'cid123'])
        # No app run uses a build; every compose call pins project name and targets prod files.
        for call in self.h.calls():
            self.assertNotIn('build', call['argv'])
            if call['argv'][:1] == ['compose']:
                self.assertIn('docker-compose.prod.yml', call['argv'])
                idx = call['argv'].index('--project-name')
                self.assertEqual(call['argv'][idx + 1], 'budget-spin')
                self.assertEqual(call['env']['BUDGETSPIN_IMAGE'], IMAGE)
                self.assertEqual(call['env']['BUDGETSPIN_TAG'], TAG)
        history = (self.h.deploy_dir / 'deploy-history.log').read_text()
        self.assertRegex(history, rf'Z {TAG} ok\n$')
        self.assertFalse((self.h.deploy_dir / '.deploy.lock').exists())

    def test_compose_project_override_and_validation(self):
        result = self.h.run(SERVER_DEPLOY, TAG, BUDGETSPIN_COMPOSE_PROJECT='custom_proj-1')
        self.assertEqual(result.returncode, 0, result.stderr)
        compose_calls = [c['argv'] for c in self.h.calls() if c['argv'][:1] == ['compose']]
        self.assertTrue(compose_calls)
        for argv in compose_calls:
            idx = argv.index('--project-name')
            self.assertEqual(argv[idx + 1], 'custom_proj-1')
        for bad in ('-bad', 'Upper', 'a b', 'a;id'):
            with self.subTest(project=bad):
                res = self.h.run(SERVER_DEPLOY, TAG, BUDGETSPIN_COMPOSE_PROJECT=bad)
                self.assertEqual(res.returncode, 2)

    def test_backup_uses_running_container_when_up(self):
        result = self.h.run(SERVER_DEPLOY, TAG, FAKE_RUNNING_CID='cid-old')
        self.assertEqual(result.returncode, 0, result.stderr)
        backup = [c['argv'] for c in self.h.calls() if c['step'] == 'backup'][0]
        self.assertIn('exec', backup)
        self.assertNotIn('run', backup)

    def test_ssh_mode_rejects_no_pull(self):
        result = self.h.run(SERVER_DEPLOY, SSH_ORIGINAL_COMMAND=f'--no-pull {TAG}')
        self.assertEqual(result.returncode, 2)
        result = self.h.run(SERVER_DEPLOY, '--no-pull', TAG, SSH_ORIGINAL_COMMAND=TAG)
        self.assertEqual(result.returncode, 2)
        self.assertEqual(self.h.calls(), [])

    def test_local_no_pull_skips_pull_and_enforces_pull_never(self):
        result = self.h.run(SERVER_DEPLOY, '--no-pull', TAG, FAKE_IMAGE_PRESENT='1')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.h.steps(), ['image-inspect', 'backup', 'migrate', 'up', 'health', 'smoke'])
        calls = {c['step']: c['argv'] for c in self.h.calls()}
        for step in ('backup', 'migrate', 'up'):
            argv = calls[step]
            idx = argv.index('--pull')
            self.assertEqual(argv[idx + 1], 'never', f'{step}: {argv}')

    def test_local_no_pull_aborts_when_image_missing(self):
        result = self.h.run(SERVER_DEPLOY, '--no-pull', TAG, FAKE_IMAGE_PRESENT='0')
        self.assertEqual(result.returncode, 4)
        self.assertEqual(self.h.steps(), ['image-inspect'])

    def test_backup_failure_aborts_before_pull(self):
        result = self.h.run(SERVER_DEPLOY, TAG, FAKE_FAIL='backup')
        self.assertEqual(result.returncode, 3)
        self.assertEqual(self.h.steps(), ['backup'])
        self.assertIn('failed:backup', (self.h.deploy_dir / 'deploy-history.log').read_text())

    def test_failed_migration_aborts_before_up(self):
        result = self.h.run(SERVER_DEPLOY, TAG, FAKE_FAIL='migrate')
        self.assertEqual(result.returncode, 5)
        self.assertEqual(self.h.steps(), ['backup', 'pull', 'image-inspect', 'migrate'])

    def test_failed_pull_aborts_before_migrate(self):
        result = self.h.run(SERVER_DEPLOY, TAG, FAKE_FAIL='pull')
        self.assertEqual(result.returncode, 4)
        self.assertEqual(self.h.steps(), ['backup', 'pull'])

    def test_invalid_resolved_image_id_aborts_before_migrate(self):
        result = self.h.run(SERVER_DEPLOY, TAG, FAKE_RESOLVED_IMAGE_ID='not-a-digest')
        self.assertEqual(result.returncode, 4)
        self.assertEqual(self.h.steps(), ['backup', 'pull', 'image-inspect'])

    def test_unhealthy_aborts_before_smoke(self):
        result = self.h.run(SERVER_DEPLOY, TAG, FAKE_HEALTH='unhealthy')
        self.assertEqual(result.returncode, 7)
        self.assertNotIn('smoke', self.h.steps())

    def test_health_times_out(self):
        result = self.h.run(SERVER_DEPLOY, TAG, FAKE_HEALTH='starting')
        self.assertEqual(result.returncode, 7)
        self.assertEqual(sum(c['step'] == 'health' for c in self.h.calls()), 3)

    def test_image_mismatch_fails(self):
        result = self.h.run(SERVER_DEPLOY, TAG, FAKE_IMAGE=f'{IMAGE}:sha-ffffff0')
        self.assertEqual(result.returncode, 6)
        self.assertNotIn('smoke', self.h.steps())

    def test_container_image_id_mismatch_fails_even_when_tag_matches(self):
        result = self.h.run(
            SERVER_DEPLOY, TAG,
            FAKE_IMAGE=f'{IMAGE}:{TAG}',
            FAKE_RESOLVED_IMAGE_ID='sha256:' + 'a' * 64,
            FAKE_CONTAINER_IMAGE_ID='sha256:' + 'b' * 64,
        )
        self.assertEqual(result.returncode, 6)
        self.assertIn('image ID does not match', result.stderr)
        self.assertNotIn('smoke', self.h.steps())

    def test_custom_budgetspin_image_propagated_and_validated(self):
        custom = 'ghcr.io/example/budget-spin'
        result = self.h.run(SERVER_DEPLOY, TAG, BUDGETSPIN_IMAGE=custom, FAKE_IMAGE=f'{custom}:{TAG}')
        self.assertEqual(result.returncode, 0, result.stderr)
        calls = {c['step']: c for c in self.h.calls()}
        self.assertEqual(calls['image-inspect']['argv'][-1], f'{custom}:{TAG}')
        self.assertEqual(calls['up']['env']['BUDGETSPIN_IMAGE'], custom)
        bad = self.h.run(SERVER_DEPLOY, TAG, BUDGETSPIN_IMAGE='ghcr.io/x;id')
        self.assertEqual(bad.returncode, 2)

    def test_failed_smoke_exits_8(self):
        result = self.h.run(SERVER_DEPLOY, TAG, FAKE_FAIL='smoke')
        self.assertEqual(result.returncode, 8)

    def test_concurrent_deploy_is_refused(self):
        (self.h.deploy_dir / '.deploy.lock').mkdir()
        result = self.h.run(SERVER_DEPLOY, TAG)
        self.assertEqual(result.returncode, 9)
        self.assertEqual(self.h.calls(), [])
        self.assertTrue((self.h.deploy_dir / '.deploy.lock').exists())

    def test_invalid_keep_is_rejected(self):
        for keep in ('0', '-1', 'abc', '3;id'):
            with self.subTest(keep=keep):
                result = self.h.run(SERVER_DEPLOY, TAG, BUDGETSPIN_BACKUP_KEEP=keep)
                self.assertEqual(result.returncode, 2)

    def test_missing_env_file_fails_cleanly(self):
        (self.h.deploy_dir / '.env.production').unlink()
        result = self.h.run(SERVER_DEPLOY, TAG)
        self.assertEqual(result.returncode, 2)
        self.assertEqual(self.h.calls(), [])


@unittest.skipUnless(node_has_sqlite(), 'local node with node:sqlite required')
class BackupScriptTests(unittest.TestCase):
    """Runs the real embedded node backup script against a temp data dir."""

    def setUp(self):
        self.h = Harness()

    def tearDown(self):
        self.h.close()

    def make_db(self):
        db = self.h.data_dir / 'budgetspin.sqlite'
        subprocess.run([
            'node', '--input-type=module', '-e',
            f"import {{ DatabaseSync }} from 'node:sqlite'; const d = new DatabaseSync({json.dumps(str(db))});"
            " d.exec('CREATE TABLE t (x); INSERT INTO t VALUES (1)'); d.close();",
        ], check=True, capture_output=True)

    def test_backup_written_0600_and_pruned_to_keep(self):
        self.make_db()
        backups = self.h.data_dir / 'backups'
        backups.mkdir(mode=0o700)
        for i in range(1, 10):
            (backups / f'budgetspin-predeploy-2026010{i}T000000Z-sha-aaaaaaa.sqlite').write_text('old')
        (backups / 'keep-me.txt').write_text('unrelated')
        result = self.h.run(SERVER_DEPLOY, TAG, FAKE_DATA_DIR=str(self.h.data_dir), BUDGETSPIN_BACKUP_KEEP='3')
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        files = sorted(p.name for p in backups.iterdir() if p.name.startswith('budgetspin-predeploy-'))
        self.assertEqual(len(files), 3)
        self.assertEqual(files[:2], [
            'budgetspin-predeploy-20260108T000000Z-sha-aaaaaaa.sqlite',
            'budgetspin-predeploy-20260109T000000Z-sha-aaaaaaa.sqlite',
        ])
        newest = backups / files[-1]
        self.assertRegex(newest.name, rf'^budgetspin-predeploy-\d{{8}}T\d{{6}}Z-{re.escape(TAG)}-[0-9a-f]{{8}}\.sqlite$')
        self.assertEqual(newest.stat().st_mode & 0o777, 0o600)
        self.assertEqual(newest.read_bytes()[:16], b'SQLite format 3\x00')
        self.assertTrue((backups / 'keep-me.txt').exists())
        self.assertEqual([p.name for p in backups.iterdir() if p.name.startswith('.')], [])
        self.assertEqual(self.h.steps(), ['backup', 'pull', 'image-inspect', 'migrate', 'up', 'health', 'smoke'])

    def test_first_deploy_without_database_skips_backup(self):
        result = self.h.run(SERVER_DEPLOY, TAG, FAKE_DATA_DIR=str(self.h.data_dir))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('nothing to back up', result.stdout)
        self.assertFalse((self.h.data_dir / 'backups').exists())
        self.assertFalse((self.h.data_dir / 'budgetspin.sqlite').exists())

    def test_backup_error_aborts_deploy(self):
        # A non-SQLite file at the DB path makes VACUUM INTO fail.
        (self.h.data_dir / 'budgetspin.sqlite').write_text('not a database')
        result = self.h.run(SERVER_DEPLOY, TAG, FAKE_DATA_DIR=str(self.h.data_dir))
        self.assertEqual(result.returncode, 3)
        self.assertEqual(self.h.steps(), ['backup'])
        backups = self.h.data_dir / 'backups'
        if backups.exists():
            self.assertEqual(list(backups.iterdir()), [])

    def test_backup_collision_safety_preserves_existing_backup_on_failure_and_success(self):
        stamp = '20261203T120000Z'
        self.h.install_fixed_date(stamp=stamp)
        backups = self.h.data_dir / 'backups'
        backups.mkdir(mode=0o700)
        existing = backups / f'budgetspin-predeploy-{stamp}-{TAG}.sqlite'
        existing_payload = b'SQLite-existing-valid-backup-sentinel'
        existing.write_bytes(existing_payload)
        existing.chmod(0o600)

        # 1. Failed backup with the exact same second-level timestamp must NEVER
        #    delete or modify the existing valid backup, and leaves no temp file.
        (self.h.data_dir / 'budgetspin.sqlite').write_text('corrupt database')
        fail_res = self.h.run(SERVER_DEPLOY, TAG, FAKE_DATA_DIR=str(self.h.data_dir))
        self.assertEqual(fail_res.returncode, 3)
        self.assertTrue(existing.exists())
        self.assertEqual(existing.read_bytes(), existing_payload)
        self.assertEqual([p.name for p in backups.iterdir()], [existing.name])

        # 2. Successful backups in the exact same second must publish to unique
        #    filenames without overwriting or touching the existing backup.
        (self.h.data_dir / 'budgetspin.sqlite').unlink()
        self.make_db()
        ok1 = self.h.run(SERVER_DEPLOY, TAG, FAKE_DATA_DIR=str(self.h.data_dir))
        self.assertEqual(ok1.returncode, 0, ok1.stderr + ok1.stdout)
        ok2 = self.h.run(SERVER_DEPLOY, TAG, FAKE_DATA_DIR=str(self.h.data_dir))
        self.assertEqual(ok2.returncode, 0, ok2.stderr + ok2.stdout)

        self.assertTrue(existing.exists())
        self.assertEqual(existing.read_bytes(), existing_payload)
        published = sorted(p for p in backups.iterdir() if p.name.startswith('budgetspin-predeploy-'))
        self.assertEqual(len(published), 3)
        new_files = [p for p in published if p.name != existing.name]
        self.assertEqual(len(new_files), 2)
        for p in new_files:
            self.assertRegex(p.name, rf'^budgetspin-predeploy-{stamp}-{re.escape(TAG)}-[0-9a-f]{{8}}\.sqlite$')
            self.assertEqual(p.stat().st_mode & 0o777, 0o600)
            self.assertEqual(p.read_bytes()[:16], b'SQLite format 3\x00')
        self.assertEqual([p.name for p in backups.iterdir() if p.name.startswith('.')], [])


class DeployProdTests(unittest.TestCase):
    def setUp(self):
        self.h = Harness()

    def tearDown(self):
        self.h.close()

    def test_rejects_bad_tag_without_ssh(self):
        for bad in ('latest', 'sha-1a2b3c4;id', 'sha-ABCDEF1', ''):
            with self.subTest(tag=bad):
                result = self.h.run(DEPLOY_PROD, BUDGETSPIN_SSH_TARGET='ops@server', BUDGETSPIN_TAG=bad)
                self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.h.calls(), [])

    def test_rejects_unsafe_remote_dir(self):
        result = self.h.run(DEPLOY_PROD, BUDGETSPIN_SSH_TARGET='ops@server', BUDGETSPIN_TAG=TAG,
                            BUDGETSPIN_REMOTE_DIR='/opt/x;id')
        self.assertEqual(result.returncode, 2)
        self.assertEqual(self.h.calls(), [])

    def test_rejects_ssh_target_option_injection(self):
        result = self.h.run(DEPLOY_PROD, BUDGETSPIN_SSH_TARGET='-oProxyCommand=id', BUDGETSPIN_TAG=TAG)
        self.assertEqual(result.returncode, 2)
        self.assertEqual(self.h.calls(), [])

    def test_invokes_server_script_with_tag(self):
        result = self.h.run(DEPLOY_PROD, BUDGETSPIN_SSH_TARGET='ops@server', BUDGETSPIN_TAG=TAG)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.h.calls()[0]['argv'],
                         ['ops@server', f'BUDGETSPIN_DIR=/opt/budgetspin /opt/budgetspin/deploy.sh {TAG}'])

    def test_no_pull_flag_passed_through(self):
        self.h.run(DEPLOY_PROD, BUDGETSPIN_SSH_TARGET='ops@server', BUDGETSPIN_TAG=TAG, BUDGETSPIN_NO_PULL='1')
        self.assertTrue(self.h.calls()[0]['argv'][1].endswith(f'deploy.sh --no-pull {TAG}'))

    def test_never_builds(self):
        text = DEPLOY_PROD.read_text()
        self.assertNotRegex(text, r'compose[^\n]*\bbuild\b')
        self.assertNotIn('git pull', text)


def service_block(text, name):
    match = re.search(rf'^  {re.escape(name)}:\n((?:    .*\n|\s*\n)+)', text, re.M)
    if not match:
        raise AssertionError(f'service {name} not found')
    return match.group(1)


class ComposeStructureTests(unittest.TestCase):
    def test_prod_compose_pins_project_name(self):
        text = PROD_COMPOSE.read_text()
        self.assertRegex(text, r'(?m)^name:\s*budget-spin\s*$')

    def test_prod_app_uses_published_image(self):
        text = PROD_COMPOSE.read_text()
        app = service_block(text, 'app')
        self.assertIn('image: ${BUDGETSPIN_IMAGE:-ghcr.io/mateodaneri/budget-spin}:${BUDGETSPIN_TAG:-latest}', app)
        self.assertNotRegex(app, r'^\s*build:', 'app must not build on the server')
        self.assertIn(f'IMAGE="${{BUDGETSPIN_IMAGE:-{IMAGE}}}"', SERVER_DEPLOY.read_text())

    def test_prod_app_command_does_not_migrate_but_keeps_secret_guard(self):
        app = service_block(PROD_COMPOSE.read_text(), 'app')
        command = app.split('command:', 1)[1].split('volumes:', 1)[0]
        self.assertNotIn('migrate', command)
        self.assertIn('BUDGETSPIN_AUTH_SECRET is required', command)
        self.assertIn('node server.js', command)

    def test_prod_log_rotation_on_every_service(self):
        text = PROD_COMPOSE.read_text()
        anchor = re.search(r'^x-logging: &default-logging\n((?:  .*\n)+)', text, re.M).group(1)
        self.assertIn('driver: json-file', anchor)
        self.assertIn('max-size: "10m"', anchor)
        self.assertIn('max-file: "5"', anchor)
        for name in ('app', 'ingest', 'splitwise-ingest'):
            self.assertIn('logging: *default-logging', service_block(text, name), name)

    def test_monitoring_compose(self):
        text = MONITORING_COMPOSE.read_text()
        kuma = service_block(text, 'uptime-kuma')
        self.assertIn('image: louislam/uptime-kuma:1.23.16', kuma)
        self.assertIn('no-new-privileges:true', kuma)
        self.assertIn('logging: *default-logging', kuma)
        self.assertIn('uptime-kuma-data:/app/data', kuma)
        self.assertIn('${UPTIME_KUMA_HOSTNAME:-uptime.ts.local}', kuma)
        self.assertNotIn('ports:', kuma)
        self.assertIn('max-size: "10m"', text)
        self.assertIn('pin', text.lower())


class DeployWorkflowTests(unittest.TestCase):
    def setUp(self):
        self.text = DEPLOY_WORKFLOW.read_text()

    def test_triggers(self):
        self.assertRegex(self.text, r'workflow_run:\n\s+workflows: \[CI\]\n\s+types: \[completed\]\n\s+branches: \[main\]')
        self.assertRegex(self.text, r'workflow_dispatch:\n\s+inputs:\n\s+tag:')
        self.assertRegex(self.text, r'tag:\n(?:\s+.*\n)*?\s+required: true')
        self.assertIn("vars.BUDGETSPIN_CD_ENABLED == 'true'", self.text)
        self.assertIn("github.event.workflow_run.conclusion == 'success'", self.text)
        self.assertIn("github.event.workflow_run.event == 'push'", self.text)
        self.assertIn('github.event.workflow_run.head_repository.full_name == github.repository', self.text)

    def test_least_privilege_and_serialization(self):
        perms = re.search(r'^permissions:\n((?:  .*\n)+)', self.text, re.M).group(1)
        self.assertEqual(perms.strip(), 'contents: read')
        self.assertNotIn('write', perms)
        self.assertIn('environment: production', self.text)
        self.assertRegex(self.text, r'concurrency:\n\s+group: deploy-production\n\s+cancel-in-progress: false')

    def test_ssh_is_strict_and_uses_secrets(self):
        self.assertIn('StrictHostKeyChecking=yes', self.text)
        self.assertNotIn('StrictHostKeyChecking=no', self.text)
        self.assertNotIn('accept-new', self.text)
        for secret in ('SSH_DEPLOY_KEY', 'DEPLOY_KNOWN_HOSTS', 'DEPLOY_HOST', 'DEPLOY_USER', 'DEPLOY_PORT'):
            self.assertIn(f'secrets.{secret}', self.text)
        self.assertIn('-p "$PORT"', self.text)
        self.assertNotIn('ssh-keyscan', self.text)

    def test_tag_validated_and_never_interpolated_into_run(self):
        self.assertIn('^sha-[0-9a-f]{7,40}$', self.text)
        run_blocks = re.findall(r'run: \|\n((?:\s{10,}.*\n|\s*\n)+)', self.text)
        self.assertTrue(run_blocks)
        for block in run_blocks:
            self.assertNotIn('${{', block)

    def test_actions_pinned_to_sha_and_tailscale_ephemeral_oauth(self):
        refs = re.findall(r'uses:\s*(\S+)', self.text)
        self.assertEqual(len(refs), 1)
        self.assertRegex(refs[0], r'^tailscale/github-action@[0-9a-f]{40}$')
        self.assertIn('oauth-client-id: ${{ secrets.TAILSCALE_OAUTH_CLIENT_ID }}', self.text)
        self.assertIn('oauth-secret: ${{ secrets.TAILSCALE_OAUTH_SECRET }}', self.text)
        self.assertIn('tags: tag:ci-deploy', self.text)
        self.assertNotIn('authkey:', self.text)
        self.assertNotIn('actions/checkout', self.text)


if __name__ == '__main__':
    unittest.main()
