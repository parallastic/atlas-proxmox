"""Offline tests for the Atlas release helper. Run with python3 test/release-helper.py."""
import contextlib
import importlib.util
import io
import json
import os
import pty
import select
from pathlib import Path
import sys
import subprocess
import shutil
import tarfile
import tempfile
import unittest
from unittest.mock import Mock, patch

# Load the standalone helper without installing it, executing main or writing .pyc files.
spec = importlib.util.spec_from_file_location('release', Path(__file__).resolve().parents[1] / 'atlas-release.py')
release = importlib.util.module_from_spec(spec)
with patch.object(sys, 'dont_write_bytecode', True):
    spec.loader.exec_module(release)

SHA = 'a' * 40
OTHER = 'b' * 40
HEAD = SHA + '\trefs/heads/main\n'
TAG = SHA + '\trefs/tags/v'
LATEST = '4.10.0'


def archive(extra=(), version=LATEST):
    manifest = json.dumps(dict(name='atlas', version=version)).encode()
    files = [('package.json', manifest), ('package-lock.json', manifest),
             ('server.mjs', b'// server'), ('src/release.mjs', b'// release'), ('public/index.html', b'<html>'),
             ('public/app.js', b'// app'), ('public/styles.css', b'body{}'),
             ('LICENSE-Lucide.txt', b'license')]
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode='w') as stream:
        for name, body in files + list(extra):
            item = tarfile.TarInfo(name)
            if isinstance(body, bytes):
                item.size = len(body)
                stream.addfile(item, io.BytesIO(body))
            else:
                item.type, item.linkname = body
                stream.addfile(item)
    return buf.getvalue()


class TestRelease(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.app = self.root / 'installed'
        self.stage = self.root / 'stage'
        self.backup = self.root / 'previous'
        for path in [self.app, self.stage]:
            path.mkdir()
        (self.app / 'package.json').write_text('{"version":"4.9.0"}')
        (self.root / 'target').write_text('lxc\nnorth\n203\n')
        patches = patch.multiple(release, APP=self.app, CACHE=self.root, ETC=self.root,
                                 run=Mock(side_effect=AssertionError('unexpected subprocess')),
                                 healthy=Mock(side_effect=AssertionError('unexpected network call')))
        patches.start()
        self.addCleanup(patches.stop)

    def test_latest_tag_resolves_peeled_commit_and_retains_the_tag_object(self):
        refs = HEAD + TAG + '4.9.0\n' + OTHER + '\trefs/tags/v4.10.0\n' + TAG + '4.10.0^{}\n'
        self.assertEqual(release.parse_refs(refs), (LATEST, SHA, SHA, OTHER))
        self.assertEqual(release.parse_refs(HEAD + TAG + LATEST), (LATEST, SHA, SHA, SHA))
        for invalid in ['9.0.0-rc.1', '9.0.0+build', '009.0.0', '9.1', '9.0.0-installer', '9.0.0^{}']:
            with self.subTest(invalid=invalid):
                self.assertEqual(release.parse_refs(refs + OTHER + '\trefs/tags/v' + invalid), (LATEST, SHA, SHA, OTHER))
                with self.assertRaises(RuntimeError):
                    release.parse_refs(HEAD + TAG + invalid)
        for invalid in [HEAD, TAG + LATEST, HEAD + OTHER + '\trefs/tags/v' + LATEST,
                        HEAD + '0' * 40 + '\trefs/tags/v' + LATEST]:
            with self.subTest(invalid=invalid), self.assertRaises(RuntimeError):
                release.parse_refs(invalid)

    def test_exact_reviewed_commit_and_forward_version_required(self):
        with patch.object(release, 'lookup', return_value=(LATEST, SHA)) as lookup:
            for invalid in [SHA[:12], SHA.upper(), '0' * 40, SHA + ' ']:
                with self.subTest(invalid=invalid), self.assertRaises(RuntimeError):
                    release.verify_candidate(invalid)
            lookup.assert_not_called()
            self.assertEqual(release.verify_candidate(SHA), ('4.9.0', LATEST))
            for invalid in [(LATEST, OTHER), ('4.9.0', SHA), ('4.8.99', SHA), ('5.0.0-rc.1', SHA)]:
                lookup.return_value = invalid
                with self.subTest(invalid=invalid), self.assertRaises(RuntimeError):
                    release.verify_candidate(SHA)

    def test_monitor_cooldown_and_actionable_failure(self):
        with patch.object(release.pwd, 'getpwnam') as account, \
             patch.object(release, 'remote_refs', return_value=(LATEST, SHA, SHA, SHA)) as query:
            account.return_value.pw_uid = os.geteuid()
            with self.assertRaisesRegex(RuntimeError, 'signed annotated tag'):
                release.monitor()
            report = json.loads((self.root / 'status.json').read_text())
            self.assertEqual(report['reason'], 'signature')
            self.assertTrue(report['error'])
            self.assertNotIn('commit', report)
            release.monitor()
            query.assert_called_once()

    def test_old_releases_are_never_presented_as_signed(self):
        with patch.object(release, 'remote_refs', return_value=('4.9.0', SHA, SHA, SHA)):
            progress = {}
            self.assertEqual(release.lookup(progress), ('4.9.0', SHA))
            self.assertFalse(progress['signed'])
            with self.assertRaisesRegex(RuntimeError, 'Legacy'):
                release.verify_candidate(SHA)

    @unittest.skipUnless(shutil.which('git') and shutil.which('ssh-keygen'), 'Requires Git and OpenSSH')
    def test_real_ssh_signatures_and_documentation_drift(self):
        # Local-only Git transport, transient signing keys, no Atlas service or root operations.
        home = self.root
        repo = home / 'fixture'
        env = dict(PATH='/usr/bin:/bin', HOME=str(home), LC_ALL='C', GIT_ALLOW_PROTOCOL='file',
                   GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL='/dev/null', GIT_DEFAULT_HASH='sha1')
        def command(*args, cwd=home, timeout=10, unprivileged=False, data=None):
            return subprocess.run(args, cwd=cwd, env=env, check=True, input=data, stdin=None if data else subprocess.DEVNULL,
                                  capture_output=True, timeout=timeout).stdout

        def git(*args):
            return command('git', *args, cwd=repo).decode().strip()

        command('git', 'init', '-b', 'main', str(repo))
        git('config', 'user.name', 'Atlas Test')
        git('config', 'user.email', 'atlas@example.invalid')
        git('config', 'gpg.format', 'ssh')
        git('config', 'uploadpack.allowFilter', 'true')
        for key in ['fixture', 'other']:
            command('ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', key + '.key')
        (home / 'allowed_signers').write_text('atlas-release namespaces="git" ' +
                                              (home / 'fixture.key.pub').read_text())
        git('config', 'user.signingkey', str(home / 'fixture.key'))
        with tarfile.open(fileobj=io.BytesIO(archive([('LICENSE',b'License')])), mode='r:') as stream:
            for member in stream:
                dest = repo / member.name
                dest.parent.mkdir(exist_ok=True)
                dest.write_bytes(stream.extractfile(member).read())
        # Give the signed commit a parent that a depth-one clone will omit.
        git('commit', '--allow-empty', '-m', 'initial')
        for name in release.NATIVE_PATHS:
            (repo / name).parent.mkdir(exist_ok=True)
            (repo / name).write_text('# installer fixture')
        (repo / 'scripts/stray.sh').write_text('unexpected')
        (repo / '.env').write_text('unexpected')
        git('add', '.')
        git('commit', '-m', 'stable')
        commit = git('rev-parse', 'HEAD')
        tag = 'v' + LATEST
        git('tag', '-s', tag, '-m', 'signed')
        signed = git('rev-parse', tag)
        with patch.object(release, 'REPO', repo.as_uri()), patch.object(release, 'run', command), \
             patch.object(release.os, 'geteuid', return_value=1000):
            metadata = {}
            self.assertEqual(release.lookup(metadata), (LATEST, commit))
            self.assertTrue(metadata['signed'])
            self.assertFalse(metadata['docsOnly'])
            native = self.root / 'native'
            native.mkdir()
            names = release.fetch_candidate(commit, native, LATEST, native=True)
            self.assertTrue(set(release.NATIVE_PATHS) <= names)
            self.assertFalse((native / 'scripts/stray.sh').exists())
            self.assertFalse((native / '.env').exists())
            (repo / 'README.md').write_text('Docs only')
            git('add', '.')
            git('commit', '-m', 'docs')
            self.assertEqual(release.lookup(metadata), (LATEST, commit))
            self.assertTrue(metadata['docsOnly'])
            self.assertIn('server.mjs', release.fetch_candidate(commit, self.stage, LATEST))
            self.assertFalse((self.stage / 'README.md').exists())
            self.assertFalse((self.stage / 'setup-release.sh').exists())
            native2 = self.root / 'native2'
            native2.mkdir()
            self.assertEqual(release.fetch_candidate(commit, native2, LATEST, native=True), names)
            with self.assertRaisesRegex(RuntimeError, 'release changed'):
                release.fetch_candidate(git('rev-parse', 'HEAD'), self.stage, LATEST)
            (repo / 'server.mjs').write_text('// unreleased code')
            git('commit', '-am', 'code')
            with self.assertRaisesRegex(RuntimeError, 'outside the documentation'):
                release.lookup()
            git('branch', '-m', 'draft')
            git('branch', 'main', commit)
            git('update-ref', 'refs/tags/v5.0.0', signed)
            with self.assertRaisesRegex(RuntimeError, 'exact version'):
                release.lookup()
            git('tag', '-d', 'v5.0.0')
            git('tag', '-f', '-a', tag, commit, '-m', 'unsigned')
            with self.assertRaisesRegex(RuntimeError, 'SSH-signed'):
                release.lookup()
            git('config', 'user.signingkey', str(home / 'other.key'))
            git('tag', '-f', '-s', tag, commit, '-m', 'wrong signer')
            with self.assertRaises(subprocess.CalledProcessError):
                release.lookup()
            git('tag', '-f', tag, commit)
            with self.assertRaisesRegex(RuntimeError, 'signed annotated'):
                release.lookup()

    def test_transport_is_fixed_and_migration_keeps_selected_deploy_key(self):
        self.assertEqual(release.repository(), 'https://github.com/parallastic/atlas-proxmox.git')
        transport = self.root / 'transport'
        transport.write_text('ssh\n')
        self.assertEqual(release.repository(), 'git@github.com:parallastic/atlas-proxmox.git')
        transport.write_text('https://other.example/atlas.git')
        with self.assertRaisesRegex(RuntimeError, 'transport'):
            release.remote_refs()

    def test_only_native_reports_advertise_the_new_installer(self):
        with patch.object(release.pwd, 'getpwnam') as account, \
             patch.object(release, 'checked_fetch') as verify, \
             patch.object(release, 'remote_refs', return_value=(LATEST, SHA, SHA, OTHER)):
            account.return_value.pw_uid = os.geteuid()
            status = self.root / 'status.json'
            for mode, helper in [('native', 3), ('lxc', 2), ('compose', 2)]:
                (self.root / 'target').write_text(mode + '\n\n\n')
                release.monitor()
                report = json.loads(status.read_text())
                self.assertEqual((report['mode'], report['helper'], report['vmid'], report['node']),
                                 (mode, helper, None, None))
                self.assertTrue(report['signed'])
                self.assertFalse(report['docsOnly'])
                self.assertEqual(report.get('enterToConfirm'), True if mode != 'compose' else None)
                status.unlink()
            self.assertEqual(verify.call_count, 3)

    def test_native_requires_a_complete_regular_installer(self):
        for extra, reason in [([], 'Incomplete native installer'),
                              ([('scripts/setup-native.sh', (tarfile.SYMTYPE, 'server.mjs'))], 'Unexpected release')]:
            with tempfile.TemporaryDirectory(dir=self.root) as stage, self.assertRaisesRegex(RuntimeError, reason):
                release.extract(archive(extra), Path(stage), LATEST, native=True)

    def native_layout(self):
        target = 'releases/abcdefghij'
        (self.root / 'target').write_text('native\n\n\n')
        (self.app / target).mkdir(parents=True)
        (self.app / target / 'package.json').write_text('{"version":"4.9.2"}')
        (self.app / 'current').symlink_to(target)
        return target

    def test_native_rechecks_current_and_runs_fixed_installer_in_private_stage(self):
        old, new = self.native_layout(), 'releases/klmnopqrst'

        def stage_release(sha, stage, latest, *, native):
            self.assertEqual((sha, latest, native), (SHA, LATEST, True))
            self.assertEqual(stage.parent.stat().st_mode & 0o077, 0)
            entries = [(f, b'test') for f in (*release.NATIVE_PATHS, 'LICENSE')]
            release.extract(archive(entries), stage, latest, native=True)

        def activate(args, *, cwd, env, stdin, check):
            self.assertEqual(args, ['/bin/bash', 'scripts/setup-native.sh', '--update'])
            self.assertTrue((cwd / args[1]).is_file())
            self.assertEqual(env, dict(PATH=release.ENV['PATH'], HOME='/root', LC_ALL='C', ATLAS_EXPECT_CURRENT=old))
            self.assertEqual(stdin, subprocess.DEVNULL)
            self.assertTrue(check)
            (self.app / new).mkdir()
            shutil.copy(cwd / 'package.json', self.app / new)
            (self.app / 'current').unlink()
            (self.app / 'current').symlink_to(new)

        with patch.object(release, 'check_native', side_effect=[old, old, new]), \
             patch.object(release, 'lookup', return_value=(LATEST, SHA)), \
             patch.object(release, 'fetch_candidate', side_effect=stage_release), \
             patch.object(subprocess, 'run', side_effect=activate) as installer:
            release.install_native(SHA)
            installer.assert_called_once()
            self.assertFalse(installer.call_args.kwargs['cwd'].parent.exists())
            self.assertEqual(release.installed_version(True), LATEST)
            self.assertTrue((self.app / old).is_dir())

    def test_native_aborts_before_activation_on_drift_or_failed_verification(self):
        old = self.native_layout()
        with patch.object(release, 'check_native', return_value=old) as current, \
             patch.object(release, 'lookup', return_value=(LATEST, SHA)) as lookup, \
             patch.object(release, 'fetch_candidate') as fetch, patch.object(subprocess, 'run') as installer:
            with self.assertRaisesRegex(RuntimeError, 'commit changed'):
                release.install_native(OTHER)
            lookup.return_value = ('4.9.4', SHA)
            with self.assertRaisesRegex(RuntimeError, '4.9.5'):
                release.install_native(SHA)
            fetch.assert_not_called()
            lookup.return_value = (LATEST, SHA)
            fetch.side_effect = RuntimeError('signature failed')
            with self.assertRaisesRegex(RuntimeError, 'signature failed'):
                release.install_native(SHA)
            fetch.side_effect = None
            current.side_effect = [old, 'releases/klmnopqrst']
            with self.assertRaisesRegex(RuntimeError, 'changed during'):
                release.install_native(SHA)
            installer.assert_not_called()
            self.assertEqual(release.installed_version(True), '4.9.2')

    def test_extract_runtime_only(self):
        extra = [(name, b'ignored') for name in (
            '../outside', 'public/../outside.js', 'setup.sh', 'test/fake.mjs', 'src/a/b.mjs', 'src/../mock.mjs',
            'src/test.sh', 'docs/images/overview.webp', 'stray.mjs', 'targets.json',
            '.env', 'ca.pem', '.github/file', 'node_modules/dependency.js')]
        extra.append(('public/logo.svg', b'<svg/>'))
        names = release.extract(archive(extra), self.stage, LATEST)
        self.assertEqual(names, {'package.json', 'package-lock.json', 'server.mjs', 'src/release.mjs', 'public/index.html',
                                 'public/app.js', 'public/styles.css', 'LICENSE-Lucide.txt', 'public/logo.svg'})
        self.assertEqual((self.stage / 'public/logo.svg').read_bytes(), b'<svg/>')
        self.assertFalse((self.root / 'outside').exists())
        self.assertEqual({str(p.relative_to(self.stage)) for p in self.stage.rglob('*') if p.is_file()}, names)

    def test_private_umask_keeps_server_modules_readable(self):
        old = os.umask(0o077)
        try:
            release.extract(archive(), self.stage, LATEST)
        finally:
            os.umask(old)
        for folder in ['src', 'public']:
            self.assertEqual((self.stage / folder).stat().st_mode & 0o777, 0o755)
        self.assertEqual((self.stage / 'src/release.mjs').stat().st_mode & 0o777, 0o644)

    def test_extract_refuses_links_duplicates_and_manifest_drift(self):
        items = [
            archive([('src/other.mjs', (tarfile.SYMTYPE, '../../outside'))]),
            archive([('public/other.js', (tarfile.SYMTYPE, '../../outside'))]),
            archive([('public/other.js', (tarfile.LNKTYPE, 'public/app.js'))]),
            archive([('public/app.js', b'duplicate')]),
            archive(version='4.9.0'),
        ]
        for index, item in enumerate(items):
            stage = self.stage / str(index)
            stage.mkdir()
            with self.subTest(index=index), self.assertRaises(RuntimeError):
                release.extract(item, stage, LATEST)
            self.assertFalse((stage / 'public/other.js').exists())

    def test_promote_and_rollback(self):
        # Model the directory swap entirely inside the disposable fixture.
        def exchange(stage):
            hold = self.root / 'exchange'
            self.app.rename(hold)
            stage.rename(self.app)
            hold.rename(stage)

        release.extract(archive(), self.stage, LATEST)
        with patch.object(release, 'exchange', exchange), patch.object(release, 'restart') as restart:
            restart.side_effect = [RuntimeError('startup failed'), None]
            with contextlib.redirect_stderr(io.StringIO()), self.assertRaisesRegex(RuntimeError, 'startup failed'):
                release.promote(self.stage, self.backup)
            self.assertEqual(restart.call_count, 2)
            self.assertEqual(json.loads((self.app / 'package.json').read_text())['version'], '4.9.0')
            self.assertTrue((self.stage / 'server.mjs').exists())
            self.assertFalse(self.backup.exists())
            restart.reset_mock(side_effect=True)
            release.promote(self.stage, self.backup)
            restart.assert_called_once()
            self.assertEqual(json.loads((self.app / 'package.json').read_text())['version'], LATEST)
            self.assertEqual(json.loads((self.backup / 'package.json').read_text())['version'], '4.9.0')
            self.assertFalse(self.stage.exists())

    def test_update_prompt_interactive_and_scripted_confirmation(self):
        # Stand in for root, systemd and both LXC layouts. No host commands run.
        def command(*args, **kwargs):
            if args == ('systemd-detect-virt', '--container'):
                return b'lxc'
            if args[:2] == ('systemctl', 'show'):
                return bytes(self.app)
            self.assertEqual(args[0], 'systemd-run')
            return b''

        class OwnedPath(type(self.app)):
            def stat(self, **kwargs):
                fields = list(super().stat(**kwargs))
                fields[4] = 0  # st_uid
                return os.stat_result(fields)

        fake_app = OwnedPath(self.app)
        with patch.object(release, 'APP', fake_app), \
             patch.object(release, 'Path', return_value=self.root / 'not-pve'), \
             patch.object(release.os, 'umask'), patch.object(release.os, 'geteuid', return_value=0), \
             patch.object(release, 'healthy', return_value=True), patch.object(release, 'run', side_effect=command) as run, \
             patch.object(release, 'lookup', return_value=(LATEST, SHA)), \
             patch.object(release, 'install', side_effect=AssertionError('unexpected install')), \
             contextlib.redirect_stdout(io.StringIO()):
            for mode in ('lxc', 'native'):
                if mode == 'native':
                    self.native_layout()
                with patch.object(release, 'check_native', return_value='releases/abcdefghij'):
                    self.check_confirmation(run, mode)
            (self.root / 'target').write_text('compose\n\n\n')
            with self.assertRaisesRegex(RuntimeError, 'inside the Atlas LXC'):
                release.main(['--expect', SHA])

    def test_enter_before_prompt_does_not_approve_a_restart(self):
        # Preload a real terminal line before starting the confirmation routine.
        for answer, approved in ((b'\n', True), (b'q\n', False)):
            master, slave = pty.openpty()
            with os.fdopen(master, 'rb+', buffering=0) as terminal, os.fdopen(slave, 'rb') as tty:
                terminal.write(b'\n')
                script = 'import runpy, sys; confirm = runpy.run_path(sys.argv[1])["confirm_update"]; sys.exit(0 if confirm("4.9.8") else 1)'
                with subprocess.Popen([sys.executable, '-IBc', script, release.__file__],
                                      stdin=tty, stdout=tty, stderr=tty) as proc:
                    try:
                        output = b''
                        while b'Q to cancel' not in output:
                            self.assertTrue(select.select([terminal], [], [], 5)[0], output)
                            output += terminal.read(4096)
                        with self.assertRaises(subprocess.TimeoutExpired):
                            proc.wait(timeout=0.2)
                        terminal.write(answer)
                        self.assertEqual(proc.wait(timeout=5), 0 if approved else 1)
                    finally:
                        if proc.poll() is None:
                            proc.kill()

    def test_unavailable_input_flush_requires_exact_confirmation(self):
        with patch.object(sys.stdin, 'isatty', return_value=True), patch.object(sys.stdout, 'isatty', return_value=True), \
             patch.object(release.termios, 'tcflush', side_effect=OSError), patch('builtins.input', return_value=''):
            self.assertFalse(release.confirm_update(LATEST))

    def check_confirmation(self, run, mode):
        exact = 'UPDATE ' + LATEST
        cases = [
            (True, True, [''], True), (True, True, ['yes'], True), (True, True, [exact], True),
            (True, True, ['UPDTAE ' + LATEST, ''], True),
            (True, True, ['UPDATE 4.9.0', ' ', 'q'], False),
            (True, True, ['NO'], False), (True, True, ['cancel'], False),
            (True, True, [EOFError], False), (True, True, [KeyboardInterrupt], False),
            (False, True, [''], False), (True, False, [''], False),
            (False, False, ['yes'], False), (False, False, [exact], True),
            (False, False, ['UPDATE 4.9.0'], False),
        ]
        with self.subTest(mode=mode):
            for terminal_in, terminal_out, answers, approved in cases:
                run.reset_mock()
                release.lookup.reset_mock()
                with self.subTest(answers=answers), patch('builtins.input', side_effect=answers) as prompt, \
                     patch.object(sys.stdin, 'isatty', return_value=terminal_in), \
                     patch.object(sys.stdout, 'isatty', return_value=terminal_out), \
                     patch.object(release.termios, 'tcflush') as flush:
                    release.main(['--expect', SHA])
                    if terminal_in and terminal_out:
                        self.assertEqual(flush.call_count, len(answers))
                        flush.assert_called_with(sys.stdin, release.termios.TCIFLUSH)
                    else:
                        flush.assert_not_called()
                    release.lookup.assert_called_once()
                    self.assertEqual(prompt.call_count, len(answers))
                    self.assertIn('Press Enter to update' if terminal_in and terminal_out else 'Type ' + exact,
                                  prompt.call_args.args[0])
                    launches = [c for c in run.call_args_list if c.args[0] == 'systemd-run']
                    self.assertEqual(len(launches), int(approved))
                    if launches:
                        self.assertEqual(launches[0].args[-3:], ('/usr/local/sbin/atlas-upgrade', '--apply', SHA))
                        seconds = 1800 if mode == 'native' else 600
                        self.assertIn(f'--property=RuntimeMaxSec={seconds}', launches[0].args)
            with patch.dict(os.environ, {}, clear=True), self.assertRaises(RuntimeError):
                release.main(['--apply', SHA])


if __name__ == '__main__':
    unittest.main()
