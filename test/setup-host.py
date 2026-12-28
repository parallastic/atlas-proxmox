"""Native host setup integration fixtures. No real service or network access."""
import base64
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location('setup_host', Path(__file__).resolve().parents[1] / 'scripts/setup-host.py')
host = importlib.util.module_from_spec(spec)
spec.loader.exec_module(host)
key = 'SHA256:' + base64.b64encode(b'a' * 32).decode().rstrip('=')
key2 = 'SHA256:' + base64.b64encode(b'b' * 32).decode().rstrip('=')
first = 'pve ' + key + ' 100,101,119'
second = 'peer ' + key2 + ' 200'
raw = (b'ATLAS_BIND_IP=127.0.0.1\nATLAS_PORT=8787\nPVE_URL=https://pve.test:8006\n'
       b'ATLAS_SERVICE_IDS=119\nPROTECTED_IDS=100,101\nENABLE_POWER=0\n')


class Native(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        host.SFTP = root / 'sftp-server'
        host.SFTP.touch(mode=0o755)
        host.BASE = root / 'atlas'
        host.MAP = host.BASE / 'certs/targets.json'
        host.ENV = root / 'atlas.env'
        host.UNIT = root / 'atlas.service'
        target = 'releases/0123456789'
        for path in [host.BASE, host.MAP.parent, host.BASE / 'releases', host.BASE / target]:
            path.mkdir()
            path.chmod(0o755)
        (host.BASE / 'current').symlink_to(target)
        (host.BASE / target / 'certs').symlink_to('../../certs')
        host.save(host.ENV, raw, 0o600)
        host.save(host.UNIT, b'fixture', 0o644)
        marker = hashlib.sha256(b'fixture').hexdigest() + '  ' + str(host.UNIT) + '\n'
        host.save(host.BASE / '.atlas-native-v1', marker.encode(), 0o600)
        host.systemctl = Mock(return_value=Mock(stdout=bytes(host.UNIT)))
        host.healthy = Mock(return_value=True)
        host.restart = Mock(return_value=True)

    def run_setup(self, primary, *answers):
        with patch('builtins.input', side_effect=answers):
            host.configure(primary)

    def wizard(self, *answers, source=('119', 'pve', key, '100 media\n101 backup\n119 atlas')):
        with patch('builtins.input', side_effect=answers):
            host.configure('access', source)

    def standalone(self):
        (host.BASE / 'current').unlink()
        (host.BASE / '.atlas-native-v1').unlink()
        host.MAP = host.BASE / 'targets.json'
        self.addCleanup(setattr, host, 'SETTING', host.SETTING)
        host.SETTING = str(host.MAP)
        host.save(host.BASE / 'package.json', b'{"name":"atlas","version":"4.9.3"}', 0o644)
        host.save(host.BASE / 'server.mjs', b'fixture', 0o644)
        env = (b'HOST=127.0.0.1\nPORT=8787\nPVE_URL=https://pve.test:8006\nPROTECTED_IDS=119\n'
               b'SFTP_TARGETS_FILE=' + bytes(host.MAP) + b'\nFILE_SESSION_NODE=pve\n')
        host.save(host.ENV, env, 0o600)
        node = dict(host='pve.test', port=22, hostKey=key, containers=[100,119], writableProtected=[119])
        host.save(host.MAP, json.dumps({'node:pve': node}).encode(), 0o644)
        host.systemctl.side_effect = lambda *args: Mock(stdout={
            'FragmentPath': bytes(host.UNIT), 'WorkingDirectory': bytes(host.BASE),
            'EnvironmentFiles': bytes(host.ENV) + b' (ignore_errors=no)'}[args[2]])

    def test_standalone_existing_mapping_requires_consent_and_survives_rollback(self):
        self.standalone()
        before = host.snapshot()
        self.wizard('y', 'a', 'n')
        self.assertEqual(host.snapshot(), before)
        host.restart.side_effect = [False, True, True]
        with self.assertRaises(SystemExit):
            self.wizard('y', 'a', 'y')
        self.assertEqual(host.snapshot(), before)
        self.wizard('y', 'a', 'y')
        env, data, _ = host.snapshot()
        self.assertIn(b'ATLAS_SERVICE_IDS=119\n', env)
        self.assertIn(b'PROTECTED_IDS=119\n', env)
        entry = json.loads(data)['node:pve']
        self.assertEqual(entry['serviceReadOnly'], [119])
        self.assertEqual(entry['containers'], [100,101])
        self.assertEqual(entry['writableProtected'], [])
        self.assertFalse(list(host.BASE.glob('.host-backup-*')))
        self.assertTrue(list(host.BASE.parent.glob('.host-backup-*')))

    def test_standalone_rejects_wrong_layout_older_runtime_or_custom_binding(self):
        self.standalone()
        host.save(host.BASE / 'package.json', b'{"name":"atlas","version":"4.9.2"}', 0o644)
        with self.assertRaises(SystemExit):
            host.snapshot()
        host.save(host.BASE / 'package.json', b'{"name":"atlas","version":"4.9.3"}', 0o644)
        with self.assertRaises(SystemExit):
            host.settings(host.ENV.read_bytes().replace(b'127.0.0.1', b'0.0.0.0'))
        (host.BASE / 'current').symlink_to('missing')
        with self.assertRaises(SystemExit):
            host.snapshot()
        host.restart.assert_not_called()

    def test_quick_setup_pins_key_and_keeps_atlas_separate(self):
        self.wizard('a', 'y', 'y')
        entry = json.loads(host.MAP.read_bytes())['node:pve']
        self.assertEqual(entry, dict(host='pve.test', port=22, hostKey=key, containers=[100, 101], serviceReadOnly=[119]))
        self.assertIn(b'FILE_SESSION_NODE=pve\n', host.ENV.read_bytes())
        saved = host.snapshot()
        self.wizard('')
        self.assertEqual(saved, host.snapshot())
        host.restart.assert_called_once()
        self.wizard('', '', '', '1', 'y', source=())
        self.assertNotIn(b'FILE_SESSION_NODE=', host.ENV.read_bytes())
        self.assertEqual(host.MAP.read_bytes(), saved[1])

    def test_prior_session_can_add_self_and_enable_login_without_new_summary(self):
        self.run_setup(True, '', first, 'all', '', '', 'y')
        self.wizard('', '', '119', '2', 'y', source=())
        data = json.loads(host.MAP.read_bytes())
        self.assertEqual(data['node:pve']['serviceReadOnly'], [119])
        self.assertEqual(data['node:pve']['containers'], [100, 101])
        self.assertIn(b'FILE_SESSION_NODE=pve\n', host.ENV.read_bytes())

    def test_saved_node_requires_id_and_can_revoke_self_access(self):
        self.run_setup(True, '', first, 'all', '', '', 'y')
        self.wizard(second, 'peer.test', 'all', 'y', source=('remote',))
        self.wizard('2', '', 'y', '', source=())
        self.assertNotIn('serviceReadOnly', json.loads(host.MAP.read_bytes())['node:peer'])
        self.wizard('1', '', '119', '', 'y', source=())
        self.wizard('1', '', 'y', '', 'y', source=())
        self.assertNotIn('serviceReadOnly', json.loads(host.MAP.read_bytes())['node:pve'])

    def test_refresh_saved_node_only_adds_chosen_ids(self):
        env = raw.replace(b'=119\n', b'=111,119\n') + b'SFTP_TARGETS_FILE=./certs/targets.json\nFILE_SESSION_NODE=pve\n'
        host.ENV.write_bytes(env)
        data = {'node:pve': dict(host='pve.test', hostKey=key, containers=[200]),
                'node:panel': dict(host='panel.test', port=2222, hostKey=key2, containers=[100, 105],
                                   writableProtected=[100], pythonReadOnly=[101], serviceReadOnly=[111]),
                '300': dict(host='files.test', hostKey=key)}
        host.MAP.write_text(json.dumps(data))
        summary = f'panel {key2} 100,101,111,112,113,119,200,300'
        with patch('sys.stdout', new_callable=io.StringIO) as output:
            self.wizard('2', summary, '111', '119', '200', '300', '999', '112', 'y', source=())
        self.assertIn('Saved IDs absent from this list (kept)  ·  105', output.getvalue())
        self.assertIn('Already mapped elsewhere (skipped)  ·  200, 300', output.getvalue())
        self.assertIn('New approvals  112', output.getvalue())
        data['node:panel']['containers'].append(112)
        self.assertEqual(json.loads(host.MAP.read_bytes()), data)
        self.assertEqual(host.ENV.read_bytes(), env)
        host.restart.assert_called_once()

    def test_refresh_matching_host_needs_fresh_summary_and_consent(self):
        self.wizard('a', 'y', 'y')
        original = host.snapshot()
        host.restart.reset_mock()
        for summary in (second, first.replace('pve', 'PVE'), first.replace(key, key2), first + ',101'):
            with self.assertRaises(SystemExit):
                self.wizard('', summary, source=())
        for answers in (('', first), ('', first + ',112', ''), ('', first + ',112', 'all', 'n')):
            self.wizard(*answers, source=())
        with self.assertRaises(host.Cancelled):
            self.wizard('', first + ',112', 'q', source=())
        with patch('sys.stdout', new_callable=io.StringIO) as output:
            self.wizard('', '', '', '', source=())
        self.assertIn('Showing saved approvals only', output.getvalue())
        self.assertEqual(host.snapshot(), original)
        host.restart.assert_not_called()
        host.restart.side_effect = [False, True]
        with self.assertRaises(SystemExit):
            self.wizard('', first + ',112', '112', 'y', source=())
        self.assertEqual(host.snapshot(), original)

    def test_local_auto_inventory_and_remote_summary_detect_new_guests(self):
        self.wizard('a', 'y', 'y')
        env = host.ENV.read_bytes()
        self.wizard('c', '112', '', 'y', source=('119', 'pve', key, '100 media\n101 backup\n119 atlas\n112 fresh'))
        self.wizard(second, 'peer.test', 'all', 'y', source=('remote',))
        self.wizard(second + ',113,119', 'all', 'y', source=('remote',))
        self.assertEqual(host.ENV.read_bytes(), env)
        data = json.loads(host.MAP.read_bytes())
        self.assertEqual(data['node:pve']['containers'], [100, 101, 112])
        self.assertEqual(data['node:pve']['serviceReadOnly'], [119])
        self.assertEqual(data['node:peer']['containers'], [200, 113])

    def test_no_consent_no_write_and_no_auto_login(self):
        self.wizard('c', '119', '100, 101', '', '', '')
        self.assertFalse(host.MAP.exists())
        self.wizard('c', '999', '119', '101', '', '', 'y')
        entry = json.loads(host.MAP.read_bytes())['node:pve']
        self.assertEqual(entry['containers'], [101])
        self.assertNotIn('serviceReadOnly', entry)
        self.assertNotIn(b'FILE_SESSION_NODE', host.ENV.read_bytes())
        self.wizard('a', '', 'y')
        self.assertEqual(json.loads(host.MAP.read_bytes())['node:pve']['containers'], [101, 100])
        self.assertIn(b'FILE_SESSION_NODE=pve', host.ENV.read_bytes())

    def test_no_sftp_helper_never_offers_broken_reader(self):
        host.SFTP.unlink()
        self.wizard('a', 'y')
        self.assertNotIn('serviceReadOnly', json.loads(host.MAP.read_bytes())['node:pve'])

    def test_service_id_detection_and_host_only_mode(self):
        host.ENV.write_bytes(raw.replace(b'ATLAS_SERVICE_IDS=119\n', b''))
        self.wizard('', '', '', '', 'y')
        self.assertIn(b'ATLAS_SERVICE_IDS=119\n', host.ENV.read_bytes())
        self.assertEqual(json.loads(host.MAP.read_bytes())['node:pve']['containers'], [])
        self.wizard(second, 'peer.test', 'all', 'y', source=('remote',))
        self.assertEqual(json.loads(host.MAP.read_bytes())['node:peer']['containers'], [200])
        self.assertNotIn(b'FILE_SESSION_NODE', host.ENV.read_bytes())

    def test_direct_install_requires_local_identity_and_keeps_service_out_of_all(self):
        host.ENV.write_bytes(raw.replace(b'ATLAS_SERVICE_IDS=119\n', b''))
        original = host.snapshot()
        with self.assertRaises(SystemExit):
            self.wizard('pve ' + key, source=('install',))
        with self.assertRaises(host.Cancelled):
            self.wizard(first, '', '999', 'q', source=('install',))
        self.assertEqual(host.snapshot(), original)
        host.restart.assert_not_called()
        self.wizard(first, '', '119', 'a', '', 'y', source=('install',))
        self.assertIn(b'ATLAS_SERVICE_IDS=119\n', host.ENV.read_bytes())
        self.assertIn(b'FILE_SESSION_NODE=pve\n', host.ENV.read_bytes())
        self.assertEqual(json.loads(host.MAP.read_bytes())['node:pve'],
                         dict(host='pve.test', port=22, hostKey=key, containers=[100, 101]))

    def test_direct_install_defaults_do_not_connect_or_save_credentials(self):
        self.wizard(first, '', '', '', '', '', source=('install',))
        self.assertFalse(host.MAP.exists())
        self.assertEqual(host.ENV.read_bytes(), raw)
        host.restart.assert_not_called()
        self.wizard(first, '', '', '', '', 'y', source=('install',))
        self.assertEqual(host.ENV.read_bytes(), raw + b'SFTP_TARGETS_FILE=./certs/targets.json\n')
        self.assertEqual(json.loads(host.MAP.read_bytes())['node:pve'],
                         dict(host='pve.test', port=22, hostKey=key, containers=[]))

    def test_mismatch_preserves_saved_pins_and_service_permissions(self):
        self.wizard('a', 'y', 'y')
        saved = host.snapshot()
        for source in [('119', 'pve', key2, '119 atlas'), ('119', 'pve', key, '100 media'),
                       ('119', 'pve', key, '119 atlas\n119 duplicate'), ('119', 'pve', key, '119 $(id)')]:
            with self.assertRaises(SystemExit):
                self.wizard(source=source)
        self.assertEqual(saved, host.snapshot())
        host.restart.assert_called_once()
        for invalid in ([100], [888], [119,119]):
            data = json.loads(host.MAP.read_bytes())
            data['node:pve']['serviceReadOnly'] = invalid
            with self.assertRaises(SystemExit):
                host.validate(data, host.settings(saved[0]))

    def test_manual_and_rollback_for_already_configured_host(self):
        self.wizard(first, '', 'all', '', '', 'y', source=())
        saved = host.snapshot()
        host.restart.side_effect = [False, True]
        with self.assertRaises(SystemExit):
            self.wizard('', '', '119', '2', 'y', source=())
        self.assertEqual(saved, host.snapshot())

    def features(self, choices, *answers):
        run = subprocess.run

        def menu(args, **kwargs):
            self.assertEqual(args[0], '/bin/bash')
            return run(args, **kwargs, input=choices, stderr=subprocess.PIPE)

        with patch.object(host.subprocess, 'run', side_effect=menu):
            self.run_setup(None, *answers)

    def test_features_keep_other_values_and_map(self):
        self.run_setup(True, '', first, 'all', '', '', 'y')
        original = host.ENV.read_bytes() + b'# Keep this comment\nENABLE_NODE_RESTART=0\nENABLE_BACKUP=1\n'
        host.ENV.write_bytes(original)
        mapping = host.MAP.stat()
        self.features('3\n11\n14\n\n', 'y')
        updated = original.replace(b'ENABLE_POWER=0', b'ENABLE_POWER=1')
        self.assertEqual(host.ENV.read_bytes(), updated + b'ENABLE_FIREWALL_ADMIN=1\nENABLE_MACHINE_CREATE=1\n')
        self.assertEqual(host.MAP.stat().st_ino, mapping.st_ino)
        backup, = host.BASE.glob('.feature-backup-*')
        self.assertEqual((backup / 'atlas.env').read_bytes(), original)
        self.assertEqual(host.ENV.stat().st_mode & 0o777, 0o600)
        self.features('3\n11\n14\n\n', 'y')
        self.assertEqual(host.ENV.read_bytes(), original + b'ENABLE_FIREWALL_ADMIN=0\nENABLE_MACHINE_CREATE=0\n')

    def test_features_cancel_or_no_change(self):
        for choices in ['\n', '3\n3\n\n', '11\nq\n']:
            self.features(choices)
        self.features('3\n\n', '')
        self.features('3\n16\n\n', 'n')
        self.assertEqual(host.ENV.read_bytes(), raw)
        host.restart.assert_not_called()
        self.assertFalse(list(host.BASE.glob('.feature-backup-*')))

    def test_vm_browser_requires_consent_and_preserves_other_switches(self):
        self.features('17\n\n\n')
        self.assertEqual(host.ENV.read_bytes(), raw)
        host.restart.assert_not_called()
        self.features('17\ny\n\n', 'y')
        self.assertEqual(host.ENV.read_bytes(), raw + b'ENABLE_VM_EXPLORER=1\n')
        self.features('17\n\n', 'y')
        self.assertEqual(host.ENV.read_bytes(), raw + b'ENABLE_VM_EXPLORER=0\n')

    def test_extended_feature_menu_and_agent_consent(self):
        self.features('18 21\nn\n\n')
        host.restart.assert_not_called()
        self.assertEqual(host.ENV.read_bytes(), raw)
        self.features('18 19 20 21 22 23\ny\n\n', 'y')
        self.assertEqual(host.ENV.read_bytes(), raw +
                         b'ENABLE_FILE_DISCS=1\nENABLE_NOTES=1\nENABLE_PROFILE=1\n'
                         b'ENABLE_AGENT_FILES=1\nENABLE_ROLLBACK=1\nENABLE_STORAGE_GROW=1\n')
        self.assertEqual(host.restart.call_count, 1)

    def test_node_reboot_requires_separate_confirmation(self):
        self.features('3\n16\n\n', 'ALOW REBOOT', 'q')
        self.assertEqual(host.ENV.read_bytes(), raw)
        host.restart.assert_not_called()
        self.features('3\n16\n\n', 'ALOW REBOOT', 'ALLOW REBOOT', 'oops', 'yes')
        self.assertEqual(host.ENV.read_bytes(), raw.replace(b'ENABLE_POWER=0', b'ENABLE_POWER=1') + b'ENABLE_NODE_RESTART=1\n')
        self.features('3\n\n', 'y')
        # Power also reactivates a previously enabled but inactive node reboot setting.
        self.features('3\n\n', '')
        self.assertEqual(host.ENV.read_bytes(), raw + b'ENABLE_NODE_RESTART=1\n')
        self.assertEqual(host.restart.call_count, 2)

    def test_features_rollback_and_invalid_setting(self):
        host.restart.side_effect = [False, True]
        with self.assertRaises(SystemExit):
            self.features('14\n\n', 'y')
        self.assertEqual(host.ENV.read_bytes(), raw)
        self.assertFalse(host.MAP.exists())
        host.ENV.write_bytes(raw + b'ENABLE_BACKUP=unrecognized\n')
        with self.assertRaises(SystemExit):
            self.features('14\n\n', 'y')
        self.assertEqual(host.restart.call_count, 2)

    def test_generated_config(self):
        example = Path(__file__).resolve().parents[1] / '.env.example'
        generated = (example.read_bytes().replace(b'pve.invalid', b'pve.test')
                     .replace(b'http://localhost:8787', b'https://dashboard.test'))
        host.ENV.write_bytes(generated)
        self.run_setup(True, '', 'pve ' + key, '', 'y')
        self.assertEqual(host.ENV.read_bytes(), generated.rstrip(b'\n') + b'\nSFTP_TARGETS_FILE=./certs/targets.json\n')

    def test_manual_primary(self):
        self.run_setup(True, '', first, 'all', '', '', 'y')
        data = json.loads(host.MAP.read_bytes())
        self.assertEqual(data, {'node:pve': dict(host='pve.test', port=22, hostKey=key, containers=[100, 101])})
        self.assertEqual(host.ENV.read_bytes(), raw + b'SFTP_TARGETS_FILE=./certs/targets.json\n')
        self.assertEqual(host.MAP.stat().st_mode & 0o777, 0o644)
        self.assertEqual(host.ENV.stat().st_mode & 0o777, 0o600)
        backup, = host.BASE.glob('.host-backup-*')
        self.assertEqual(backup.stat().st_mode & 0o777, 0o700)
        self.assertEqual((backup / 'atlas.env').read_bytes(), raw)
        with self.assertRaises(SystemExit):
            self.run_setup(True)

    def test_manual_alternate_address_and_no_guests(self):
        self.run_setup(True, '10.0.0.5', 'pve ' + key, 'y')
        self.assertNotIn(b'FILE_SESSION_NODE', host.ENV.read_bytes())
        self.assertEqual(json.loads(host.MAP.read_bytes())['node:pve']['containers'], [])

    def test_auto_and_extra_preserve_policy(self):
        self.run_setup(True, '', first, 'all', '', '2', 'y')
        env = host.ENV.read_bytes()
        self.assertIn(b'FILE_SESSION_NODE=pve\n', env)
        entry = dict(host='pve.test', port=22, hostKey=key, containers=[100], writableProtected=[100], pythonReadOnly=[101])
        host.MAP.write_text(json.dumps({'node:pve': entry}))
        self.run_setup(False, 'peer.test', second, 'all', 'y')
        data = json.loads(host.MAP.read_bytes())
        self.assertEqual(data['node:pve'], entry)
        self.assertEqual(data['node:peer']['containers'], [200])
        self.assertEqual(host.ENV.read_bytes(), env)

    def test_cancel_and_invalid(self):
        self.run_setup(True, '', first, 'all', '', '', '')
        for address, summary in [('http://localhost', first), ('', 'pve bad-key'), ('', first + ',101')]:
            with self.assertRaises(SystemExit):
                self.run_setup(True, address, summary)
        self.assertFalse(host.MAP.exists())
        self.assertEqual(host.ENV.read_bytes(), raw)
        host.restart.assert_not_called()

    def test_collisions_and_existing_map_errors(self):
        self.run_setup(True, '', first, 'all', '', '', 'y')
        for address, summary in [('pve.test', second), ('peer', second.replace(key2, key)),
                                 ('peer', second.replace('200', '101')), ('peer', second.replace('peer', 'PVE'))]:
            with self.assertRaises(SystemExit):
                self.run_setup(False, address, summary)
        host.MAP.write_text('{"node:pve":{}, "node:pve":{}}')
        with self.assertRaises(SystemExit):
            self.run_setup(False)
        host.restart.assert_called_once()

    def test_unsafe_files_and_stale_input(self):
        host.MAP.symlink_to(host.ENV)
        with self.assertRaises(SystemExit):
            self.run_setup(True)
        host.MAP.unlink()
        host.ENV.chmod(0o644)
        with self.assertRaises(SystemExit):
            self.run_setup(True)
        host.ENV.chmod(0o600)
        host.healthy.side_effect = lambda _: host.ENV.write_bytes(raw + b'# new config\n')
        with self.assertRaises(SystemExit):
            self.run_setup(True, '', first, 'all', '', '', 'y')
        self.assertFalse(host.MAP.exists())
        host.restart.assert_not_called()

    def test_rollback(self):
        host.restart.side_effect = [False, True, True, False, True]
        with self.assertRaises(SystemExit):
            self.run_setup(True, '', first, 'all', '', '2', 'y')
        self.assertFalse(host.MAP.exists())
        self.assertEqual(host.ENV.read_bytes(), raw)
        self.run_setup(True, '', first, 'all', '', '', 'y')
        original = host.snapshot()
        with self.assertRaises(SystemExit):
            self.run_setup(False, 'peer.test', second, 'all', 'y')
        self.assertEqual(host.snapshot(), original)
        self.assertEqual(host.restart.call_count, 5)


class Compose(unittest.TestCase):
    """Exercise the real shell transaction with a local Docker stub."""
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        project = Path(__file__).resolve().parents[1]
        (self.root / 'certs').mkdir()
        (self.root / 'scripts').mkdir()
        for file in ('setup-node.sh', 'scripts/setup-host.py', 'compose.yaml'):
            shutil.copyfile(project / file, self.root / file)
        (self.root / '.env').write_text('SFTP_TARGETS_FILE=./certs/targets.json\nFILE_SESSION_NODE=pve\n')
        self.targets = self.root / 'certs/targets.json'
        self.data = {'node:pve': dict(host='pve.test', hostKey=key, port=2222, containers=[100],
                                     writableProtected=[100], pythonReadOnly=[101], serviceReadOnly=[119])}
        self.targets.write_text(json.dumps(self.data))
        self.calls = self.root / 'restarts'
        self.calls.touch()
        docker = self.root / 'docker'
        docker.write_text("""#!/bin/bash
set -eu
[[ "$1 $2 $3 $4 $5" == 'compose --env-file .env -f compose.yaml' ]] || exit 2
shift 5
case "$1" in
  config) ;;
  exec)
    if [[ $5 == '-e' ]]; then
      echo '{"ATLAS_SERVICE_IDS":"119,120","PROTECTED_IDS":"100,101,112"}'
    else
      cmp -s - certs/targets.json
    fi ;;
  restart)
    echo "$2" >> restarts
    [[ $FAIL != yes || $(wc -l < restarts) -gt 1 ]] ;;
  *) exit 2 ;;
esac
""")
        docker.chmod(0o755)

    def run_setup(self, *answers, fail='no', success=True):
        result = subprocess.run(['/bin/bash', 'setup-node.sh'], cwd=self.root, text=True,
                                input='\n'.join(answers) + '\n', capture_output=True, timeout=8,
                                env={'PATH': str(self.root) + os.pathsep + '/usr/bin:/bin', 'FAIL': fail})
        self.assertEqual(result.returncode == 0, success, result.stdout + result.stderr)
        self.assertEqual(list(self.targets.parent.iterdir()), [self.targets])
        return result.stdout

    def test_add_then_refresh_keeps_service_and_other_nodes_separate(self):
        self.run_setup('peer.test', second, 'y')
        self.data['node:peer'] = dict(host='peer.test', hostKey=key2, port=22, containers=[200])
        summary = first + ',112,120,200'
        output = self.run_setup('', summary, 'all', 'y')
        self.assertIn('protected, read-only', output)
        self.assertIn('New approvals  ·  112', output)
        self.data['node:pve']['containers'].append(112)
        self.assertEqual(json.loads(self.targets.read_bytes()), self.data)
        self.run_setup('pve.test', summary)
        self.assertEqual(self.calls.read_text(), 'atlas\natlas\n')

    def test_rejects_wrong_identity_and_restores_on_failure(self):
        original = self.targets.read_bytes()
        summary = first + ',112'
        for address, line in (('different', summary), ('', summary.replace(key, key2)), ('', second)):
            self.run_setup(address, line, success=False)
        self.run_setup('', summary, '')
        self.run_setup('', summary, '112', 'n')
        self.assertEqual(self.calls.read_text(), '')
        self.run_setup('pve.test', summary, '112', 'y', fail='yes', success=False)
        self.assertEqual(self.calls.read_text(), 'atlas\natlas\n')
        self.assertEqual(self.targets.read_bytes(), original)


if __name__ == '__main__':
    unittest.main()
