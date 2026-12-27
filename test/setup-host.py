"""Native host setup integration fixtures. No real service or network access."""
import base64
import hashlib
import importlib.util
import json
from pathlib import Path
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

    def features(self, choices, *answers):
        run = subprocess.run

        def menu(args, **kwargs):
            self.assertEqual(args[0], '/bin/bash')
            return run(args, **kwargs, input=choices, stderr=subprocess.PIPE)

        with patch.object(host.subprocess, 'run', side_effect=menu):
            self.run_setup(None, *answers)

    def test_features_keep_other_values_and_map(self):
        self.run_setup(True, '', first, '', 'y')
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

    def test_node_reboot_requires_separate_confirmation(self):
        self.features('3\n16\n\n', 'ALLOW REBOOT', 'y')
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
        self.run_setup(True, '', first, '', 'y')
        self.assertEqual(host.ENV.read_bytes(), generated.rstrip(b'\n') + b'\nSFTP_TARGETS_FILE=./certs/targets.json\n')

    def test_manual_primary(self):
        self.run_setup(True, '', first, '', 'y')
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
        self.run_setup(True, '', first, 'y', 'y')
        env = host.ENV.read_bytes()
        self.assertIn(b'FILE_SESSION_NODE=pve\n', env)
        entry = dict(host='pve.test', port=22, hostKey=key, containers=[100], writableProtected=[100], pythonReadOnly=[101])
        host.MAP.write_text(json.dumps({'node:pve': entry}))
        self.run_setup(False, 'peer.test', second, 'y')
        data = json.loads(host.MAP.read_bytes())
        self.assertEqual(data['node:pve'], entry)
        self.assertEqual(data['node:peer']['containers'], [200])
        self.assertEqual(host.ENV.read_bytes(), env)

    def test_cancel_and_invalid(self):
        self.run_setup(True, '', first, '', '')
        for address, summary in [('http://localhost', first), ('', 'pve bad-key'), ('', first + ',101')]:
            with self.assertRaises(SystemExit):
                self.run_setup(True, address, summary)
        self.assertFalse(host.MAP.exists())
        self.assertEqual(host.ENV.read_bytes(), raw)
        host.restart.assert_not_called()

    def test_collisions_and_existing_map_errors(self):
        self.run_setup(True, '', first, '', 'y')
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
            self.run_setup(True, '', first, '', 'y')
        self.assertFalse(host.MAP.exists())
        host.restart.assert_not_called()

    def test_rollback(self):
        host.restart.side_effect = [False, True, True, False, True]
        with self.assertRaises(SystemExit):
            self.run_setup(True, '', first, 'y', 'y')
        self.assertFalse(host.MAP.exists())
        self.assertEqual(host.ENV.read_bytes(), raw)
        self.run_setup(True, '', first, '', 'y')
        original = host.snapshot()
        with self.assertRaises(SystemExit):
            self.run_setup(False, 'peer.test', second, 'y')
        self.assertEqual(host.snapshot(), original)
        self.assertEqual(host.restart.call_count, 5)


if __name__ == '__main__':
    unittest.main()
