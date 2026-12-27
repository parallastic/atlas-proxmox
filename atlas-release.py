#!/usr/bin/python3 -I
"""Read release tags without web credentials. Update either LXC layout only after root confirmation."""
import fcntl
import http.client
import io
import json
import os
import pwd
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import termios
import time
from pathlib import Path

ETC = Path('/etc/atlas-release')
CACHE = Path('/var/cache/atlas-release')
APP = Path('/opt/atlas')
SERVICE = 'atlas-release'
SIGNED_FROM = (4, 9, 1)
MIN_CHECK_INTERVAL = 60
DOC_PATH = re.compile(rb'(?:README\.md|docs/(?:[a-zA-Z0-9_-]+/)*[a-zA-Z0-9_.-]+\.(?:md|webp|png|jpg|svg))')
REPO = 'https://github.com/parallastic/atlas-proxmox.git'
SSH_REPO = 'git@github.com:parallastic/atlas-proxmox.git'
RUNTIME_PATHS = ('server.mjs', 'src', 'public', 'package.json', 'package-lock.json', 'LICENSE', 'LICENSE-Lucide.txt')
# Native updates reuse the installer's existing health checks, switch and rollback.
# No checkout, local configuration, hooks, or arbitrary paths enter the installer.
NATIVE_PATHS = ('setup.sh', '.env.example', 'setup-release.sh', 'atlas-release.py',
                'scripts/setup-native.sh', 'scripts/setup-connection.sh', 'scripts/setup-check.mjs',
                'scripts/setup-host.py', 'scripts/setup-proxmox.sh', 'scripts/setup-ui.sh')
SSH = ('/usr/bin/ssh -F /dev/null -i /etc/atlas-release/github -o IdentitiesOnly=yes '
       '-o BatchMode=yes -o PasswordAuthentication=no -o StrictHostKeyChecking=yes '
       '-o GlobalKnownHostsFile=/dev/null -o UserKnownHostsFile=/etc/atlas-release/known_hosts '
       '-o HostKeyAlgorithms=ssh-ed25519 -o ConnectTimeout=8 -o ServerAliveInterval=8 '
       '-o ServerAliveCountMax=2 -o LogLevel=ERROR')
ENV = dict(PATH='/usr/sbin:/usr/bin:/sbin:/bin', HOME='/nonexistent', LC_ALL='C',
           GIT_TERMINAL_PROMPT='0', GIT_SSH_COMMAND=SSH, GIT_CONFIG_NOSYSTEM='1',
           GIT_ALLOW_PROTOCOL='https:ssh', GIT_NO_REPLACE_OBJECTS='1', GIT_CONFIG_GLOBAL='/dev/null')
SHA = re.compile('[0-9a-f]{40}')
VER = re.compile(r'(?:0|[1-9][0-9]{0,8})(?:\.(?:0|[1-9][0-9]{0,8})){2}')
RUNTIME = re.compile(r'(?:server\.mjs|src/[a-z0-9-]+\.mjs|package(?:-lock)?\.json|LICENSE|LICENSE-Lucide\.txt|public/[a-z0-9-]+\.(?:js|css|svg|html))')


def require(ok, message):
    if not ok:
        raise RuntimeError(message)


def version(s):
    require(isinstance(s, str) and VER.fullmatch(s), 'Expected a stable three-part version.')
    return tuple(map(int, s.split('.')))


def repository():
    # Existing standalone deployments may retain a registered read-only deploy key.
    # No URL, credentials or fetch arguments come from the browser or cache.
    source = ETC / 'transport'
    mode = source.read_text().strip() if source.exists() else 'https'
    require(mode in ('https', 'ssh'), 'Unknown Atlas release transport.')
    return REPO if mode == 'https' else SSH_REPO


def run(*args, cwd='/', timeout=40, unprivileged=False, data=None):
    if unprivileged and os.geteuid() == 0:
        args = ('runuser', '-u', SERVICE, '--', *args)
    return subprocess.run(args, cwd=cwd, env=ENV, input=data, stdin=subprocess.DEVNULL if data is None else None,
                          check=True, stdout=subprocess.PIPE, timeout=timeout).stdout


def git(*args, cwd='/', private=False, data=None):
    options = {} if data is None else {'data': data}
    return run('git', '-c', 'fetch.fsckObjects=true', '-c', 'core.hooksPath=/dev/null',
               '-c', 'http.followRedirects=false', '-c', 'http.sslVerify=true',
               *args, cwd=cwd, timeout=35, unprivileged=not private, **options)


def parse_refs(refs):
    # Git reports a second, peeled line for annotated tags. Never infer a
    # release from a branch name, an installer suffix or a prerelease.
    head, tags, peeled = None, {}, {}
    for line in refs.splitlines():
        sha, sep, name = line.partition('\t')
        if not sep or not SHA.fullmatch(sha) or sha == '0' * 40:
            continue
        if name == 'refs/heads/main':
            head = sha
        if name.startswith('refs/tags/v'):
            value = name[11:].removesuffix('^{}')
            if VER.fullmatch(value):
                (peeled if name.endswith('^{}') else tags)[value] = sha
    require(tags, 'No stable Atlas tags found.')
    latest = max(tags, key=version)
    commit = peeled.get(latest, tags[latest])
    require(head, 'Missing main branch.')
    require(head == commit or (latest in peeled and version(latest) >= SIGNED_FROM),
            'An unverified release must match main.')
    return latest, commit, head, tags[latest]


def verify_tag(repo, name, sha, tag_oid, *, private=False):
    # Bind both the tag's internal name and the object it signs. A valid
    # signature from a different release must not authorize a renamed tag.
    obj = git('cat-file', 'tag', tag_oid, cwd=repo, private=private)
    header = f'object {sha}\ntype commit\ntag {name}\n'.encode()
    require(obj.startswith(header) and b'\n-----BEGIN SSH SIGNATURE-----\n' in obj,
            'Expected an SSH-signed annotated release tag for this exact version and commit.')
    git('-c', 'gpg.ssh.allowedSignersFile=' + str(ETC / 'allowed_signers'),
        '-c', 'gpg.ssh.program=/usr/bin/ssh-keygen', '-c', 'gpg.minTrustLevel=fully',
        '-c', 'gpg.program=/bin/false', '-c', 'gpg.x509.program=/bin/false',
        'verify-tag', tag_oid, cwd=repo, private=private)


def stage_native(repo, stage, refs):
    # The fetch account owns its temporary repo. Import just the Git objects
    # into a private bare repo, then verify the tag again there before using
    # any installer code. Never run Git as root in a checker-writable tree.
    latest, sha, _, tag_oid = refs
    with tempfile.TemporaryDirectory(prefix='objects-', dir=stage.parent) as private:
        git('init', '--bare', '-q', cwd=private, private=True)
        pack = git('pack-objects', '--stdout', '--all', cwd=repo)
        git('index-pack', '--stdin', '--fsck-objects', cwd=private, private=True, data=pack)
        verify_tag(private, 'v' + latest, sha, tag_oid, private=True)
        archive = git('archive', '--format=tar', sha, '--', *RUNTIME_PATHS, *NATIVE_PATHS,
                      cwd=private, private=True)
    return extract(archive, stage, latest, native=True)


def checked_fetch(refs, stage=None, progress=None, *, native=False):
    latest, sha, head, tag_oid = refs
    tag = 'v' + latest
    tag_ref = 'refs/tags/' + tag
    require(tag_oid != sha, 'New Atlas releases require a signed annotated tag.')
    with tempfile.TemporaryDirectory(prefix='atlas-fetch-', dir='/var/tmp') as repo:
        if os.geteuid() == 0:
            shutil.chown(repo, SERVICE, SERVICE)
        git('init', '--bare', '-q', cwd=repo)
        # Polls need tags and trees only. Installation gets full blobs.
        options = ['--filter=blob:none'] if stage is None else []
        if progress is not None:
            progress['reason'] = 'connection'
        git('fetch', '-q', '--no-tags', '--depth=1' if head == sha else '--depth=24',
            *options, repository(), tag_ref + ':' + tag_ref, 'refs/heads/main:refs/heads/main', cwd=repo)
        if progress is not None:
            progress['reason'] = 'changed'
        for ref, expected in ((tag_ref, tag_oid), (tag_ref + '^{commit}', sha), ('refs/heads/main', head)):
            require(git('rev-parse', '--verify', ref, cwd=repo).decode().strip() == expected,
                    'The fetched references changed. Check the release again.')
        if progress is not None:
            progress['reason'] = 'signature'
        verify_tag(repo, tag, sha, tag_oid)
        if head != sha:
            if progress is not None:
                progress['reason'] = 'changed'
            git('merge-base', '--is-ancestor', sha, head, cwd=repo)
            paths = git('diff', '--no-renames', '--name-only', '-z', sha, head, '--', cwd=repo)
            require(all(DOC_PATH.fullmatch(path) for path in paths.split(b'\0') if path),
                    'Main contains changes outside the documentation. Wait for a matching release.')
        if stage is not None:
            if native:
                return stage_native(repo, stage, refs)
            return extract(git('archive', '--format=tar', sha, '--', *RUNTIME_PATHS, cwd=repo), stage, latest)


def remote_refs():
    refs = git('ls-remote', repository(), 'refs/heads/main', 'refs/tags/v*')
    return parse_refs(refs.decode('utf8', 'replace'))


def lookup(progress=None):
    refs = remote_refs()
    latest, sha, head, _ = refs
    if progress is not None:
        progress['reason'] = 'signature'
    if version(latest) >= SIGNED_FROM:
        checked_fetch(refs, progress=progress)
    else:
        require(head == sha, 'Legacy tags must match main.')
    if progress is not None:
        progress.update(signed=version(latest) >= SIGNED_FROM, docsOnly=head != sha)
    return latest, sha


def config():
    mode, node, vmid = (ETC / 'target').read_text().splitlines()
    require(mode in ('native', 'lxc', 'compose'), 'Unknown installation type.')
    if node or vmid:
        require(mode in ('native', 'lxc') and re.fullmatch('[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?', node)
                and re.fullmatch('[1-9][0-9]{2,8}', vmid), 'Invalid node or container ID.')
    return dict(mode=mode, node=node or None, vmid=int(vmid) if vmid else None)


def monitor():
    require(os.geteuid() == pwd.getpwnam(SERVICE).pw_uid, 'Use systemctl start atlas-release.service.')
    # Timer and explicit requests share a single systemd unit and cooldown.
    status = CACHE / 'status.json'
    if status.exists():
        last = status.stat().st_mtime
        if last >= Path(__file__).stat().st_mtime and 0 <= time.time() - last < MIN_CHECK_INTERVAL:
            return
    report = dict(error=True, helper=2, reason='configuration')
    try:
        target = config()
        # Only native mode needs the new capability. Existing standalone and
        # Compose dashboards also understand the older compatible report.
        if target['mode'] == 'native':
            report['helper'] = 3
        report['reason'] = 'connection'
        latest, sha = lookup(report)
        report.pop('reason')
        report.pop('error')
        report.update(latest=latest, commit=sha, **target)
        # The standalone helper can be older than the running dashboard.
        if target['mode'] in ('native', 'lxc'):
            report['enterToConfirm'] = True
        print('Latest stable Atlas version', latest, sha)
    finally:
        report['checkedAt'] = int(time.time() * 1000)
        with tempfile.NamedTemporaryFile('w', dir=CACHE, delete=False) as out:
            json.dump(report, out)
            os.fchmod(out.fileno(), 0o644)
        os.replace(out.name, status)


def verify_candidate(expected, *, native=False):
    require(SHA.fullmatch(expected) and expected != '0' * 40, 'Supply the full commit ID.')
    latest, sha = lookup()
    require(version(latest) >= SIGNED_FROM, 'Legacy releases cannot be installed by this helper.')
    require(sha == expected, 'The GitHub commit changed. Recheck the release and its commit ID.')
    if native:
        require(version(latest) >= (4, 9, 5), 'Native signed installs require Atlas 4.9.5 or later.')
    current = installed_version(native)
    require(version(latest) > version(current), 'No newer stable version is available.')
    return current, latest


def installed_version(native):
    runtime = APP / 'current' if native else APP
    return json.loads((runtime / 'package.json').read_bytes())['version']


def extract(data, stage, latest, *, native=False):
    # Copy regular allowlisted files only. Do not restore owners or permissions.
    names = set()
    total = 0
    with tarfile.open(fileobj=io.BytesIO(data), mode='r:') as archive:
        for item in archive:
            if not RUNTIME.fullmatch(item.name) and not (native and item.name in NATIVE_PATHS):
                continue
            total += item.size
            require(item.isfile() and item.name not in names and 0 <= item.size <= 4 * 1024**2
                    and total <= 20 * 1024**2, 'Unexpected release entry.')
            dest = stage / item.name
            dest.parent.mkdir(exist_ok=True)
            with dest.open('xb') as f:
                f.write(archive.extractfile(item).read())
                os.fchmod(f.fileno(), 0o644)
            names.add(item.name)
    require({'package.json', 'package-lock.json', 'server.mjs', 'src/release.mjs', 'public/index.html',
             'public/app.js', 'public/styles.css', 'LICENSE-Lucide.txt'} <= names, 'Incomplete release.')
    if native:
        require((set(NATIVE_PATHS) | {'LICENSE'}) <= names, 'Incomplete native installer.')
    for directory in ('public', 'src'):
        (stage / directory).chmod(0o755)
    for manifest in ('package.json', 'package-lock.json'):
        obj = json.loads((stage / manifest).read_bytes())
        require(obj['name'] == 'atlas' and obj['version'] == latest, 'Tag and package version differ.')
    return names


def fetch_candidate(sha, stage, latest, *, native=False):
    refs = remote_refs()
    require(refs[:2] == (latest, sha) and version(latest) >= SIGNED_FROM,
            'The release changed after confirmation. Check the version and commit again.')
    return checked_fetch(refs, stage, native=native)


def manifest(directory):
    pkg = json.loads((directory / 'package.json').read_bytes())
    lock = json.loads((directory / 'package-lock.json').read_bytes())
    for item in [pkg, lock, lock['packages']['']]:
        item.pop('version', None)
        item.pop("license", None)
    return pkg, lock


def dependencies(stage):
    if manifest(stage) == manifest(APP):
        shutil.copytree(APP / 'node_modules', stage / 'node_modules', symlinks=True)
        return
    # Only accept dependency updates locked to HTTPS npm tarballs with integrity.
    pkg, lock = manifest(stage)
    require(lock.get('lockfileVersion') == 3 and not pkg.get('workspaces'), 'Review the new dependency layout.')
    for path, entry in lock['packages'].items():
        if path:
            require(path.startswith('node_modules/') and '..' not in path.split('/') and
                    re.fullmatch(r'https://registry\.npmjs\.org/[-A-Za-z0-9@_./+%]+\.tgz', entry.get('resolved', ''))
                    and re.fullmatch(r'sha512-[a-zA-Z0-9+/]+=*', entry.get('integrity', '')),
                    'Review non-registry dependencies manually.')
    # A separate, unprivileged builder cannot read the GitHub key or Atlas settings.
    with tempfile.TemporaryDirectory(prefix='atlas-deps-', dir='/var/tmp') as build:
        for name in ('package.json', 'package-lock.json'):
            shutil.copyfile(stage / name, Path(build) / name)
            os.chmod(Path(build) / name, 0o644)
        shutil.chown(build, 'atlas-build', 'atlas-build')
        run('runuser', '-u', 'atlas-build', '--', 'env', '-i', 'PATH=/usr/bin:/bin', 'HOME=' + build, 'npm', 'ci',
            '--ignore-scripts', '--omit=optional', '--no-fund', '--no-audit', cwd=build, timeout=240)
        modules = Path(build) / 'node_modules'
        require(modules.is_dir() and not modules.is_symlink(), 'Unexpected dependency directory.')
        for path in modules.rglob('*'):
            require(not path.is_symlink() or path.resolve().is_relative_to(modules),
                    'Dependency links outside the build are not supported.')
        shutil.copytree(modules, stage / 'node_modules', symlinks=True)
        run('chmod', '-R', 'a+rX,go-w', stage / 'node_modules')


def healthy():
    conn = http.client.HTTPConnection('127.0.0.1', 8787, timeout=2)
    try:
        conn.request('GET', '/api/config')
        response = conn.getresponse()
        return response.status == 200 and json.loads(response.read(4096)).get('atlas') is True
    except (OSError, ValueError, http.client.HTTPException):
        return False
    finally:
        conn.close()


def restart():
    run('systemctl', 'restart', 'atlas.service', timeout=100)
    for _ in range(30):
        if healthy():
            return
        time.sleep(0.5)
    raise RuntimeError('Atlas failed its startup health check.')


def exchange(stage):
    run('mv', '--exchange', '-T', stage, APP)


def promote(stage, backup):
    exchange(stage)
    try:
        restart()
    except BaseException:
        print('Startup failed. Restoring the previous release.', file=sys.stderr)
        exchange(stage)
        restart()
        raise
    stage.rename(backup)


def check_native():
    require(run('systemctl', 'show', 'atlas.service', '-p', 'WorkingDirectory', '--value').strip()
            == bytes(APP / 'current'), 'This updater expects a wizard-managed Atlas service.')
    target = os.readlink(APP / 'current')
    require(re.fullmatch(r'releases/[a-zA-Z0-9]{10}', target), 'Unexpected Atlas release link.')
    for path in (APP / 'releases', APP / target, APP / '.atlas-native-v1', APP / target / 'package.json'):
        stat = path.lstat()
        require(not path.is_symlink() and stat.st_uid == 0 and not (stat.st_mode & 0o022),
                'Check the owner and permissions of the native installation.')
    run('systemctl', 'is-active', '--quiet', 'atlas.service')
    return target


def install_native(sha):
    old = check_native()
    current, latest = verify_candidate(sha, native=True)
    with tempfile.TemporaryDirectory(prefix='.atlas-signed-', dir=APP.parent) as tmp:
        stage = Path(tmp) / 'source'
        stage.mkdir(mode=0o700)
        fetch_candidate(sha, stage, latest, native=True)
        require(check_native() == old and installed_version(True) == current,
                'Atlas changed during the download. Recheck the installed version.')
        # No checkout or terminal is required. The installer independently
        # validates the unit/marker and settings under its usual /opt lock.
        subprocess.run(['/bin/bash', 'scripts/setup-native.sh', '--update'], cwd=stage,
                       env={'PATH': ENV['PATH'], 'HOME': '/root', 'LC_ALL': 'C',
                            'ATLAS_EXPECT_CURRENT': old}, stdin=subprocess.DEVNULL, check=True)
        require(check_native() != old and installed_version(True) == latest,
                'Unexpected active Atlas version. Inspect the service journal.')
        print('Atlas', latest, 'is healthy. Previous release:', old)


def install(sha):
    # The web session can disconnect during restart. Run the switch and
    # rollback in their own systemd service, independent of the user's PTY.
    with open('/run/atlas-upgrade.lock', 'a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if config()['mode'] == 'native':
            return install_native(sha)
        current, latest = verify_candidate(sha)
        backups = APP.parent / '.atlas-rollback'
        backups.mkdir(mode=0o700, exist_ok=True)
        require(not backups.is_symlink() and backups.stat().st_uid == 0 and
                backups.stat().st_mode & 0o077 == 0, 'Unsafe rollback directory.')
        backup = backups / (current + '-' + str(int(time.time())))
        require(not backup.exists(), 'Backup path already in use.')
        with tempfile.TemporaryDirectory(prefix='.atlas-next-', dir=APP.parent) as tmp:
            stage = Path(tmp) / 'atlas'
            stage.mkdir()
            files = fetch_candidate(sha, stage, latest)
            for name in ('ca.pem', 'targets.json'):
                path = APP / name
                if path.exists():
                    require(path.is_file() and not path.is_symlink(), 'Invalid local configuration.')
                    shutil.copy2(path, stage / name)
            dependencies(stage)
            stage.chmod(0o755)
            for name in files:
                if name.endswith(('.js', '.mjs')):
                    run('/usr/bin/node', '--check', stage / name)
            require(verify_candidate(sha) == (current, latest) and healthy(), 'Current release changed or unhealthy.')
            # Never let a temporary cleanup delete the previous runtime.
            ready = backups / ('prepared-' + backup.name)
            stage.rename(ready)
            promote(ready, backup)
        print('Atlas', latest, 'is healthy. Rollback copy:', backup)
        try:
            run('systemctl', 'start', '--no-block', 'atlas-release.service')
        except (OSError, subprocess.SubprocessError):
            print('Atlas updated. The release report will refresh on the next timer run.', file=sys.stderr)


def confirm_update(latest):
    # Only a visible terminal may treat a blank line as approval. Keep the
    # exact versioned answer for existing scripts and redirected terminals.
    interactive = sys.stdin.isatty() and sys.stdout.isatty()
    expected = 'UPDATE ' + latest
    while True:
        try:
            if interactive:
                try:
                    termios.tcflush(sys.stdin, termios.TCIFLUSH)
                except (termios.error, OSError, ValueError):
                    # Never allow a buffered newline to approve a restart.
                    interactive = False
            prompt = (f'Press Enter to update to {latest} or Q to cancel: ' if interactive
                      else f'Type {expected} to proceed, or press Enter to cancel: ')
            answer = input(prompt)
        except (EOFError, KeyboardInterrupt):
            print()
            return False
        if answer == expected:
            return True
        if not interactive:
            return False
        if answer == '' or answer.lower() in ('y', 'yes'):
            return True
        if answer.strip().lower() in ('n', 'no', 'q', 'quit', 'cancel'):
            return False
        print('Unrecognized answer. Please try again.')


def main(args):
    os.umask(0o077)
    if args == ['--check']:
        return monitor()
    require(os.geteuid() == 0, 'Use a root terminal or authorized sudo inside the Atlas container.')
    require(len(args) == 2 and args[0] in ('--expect', '--apply') and SHA.fullmatch(args[1]),
            'Usage: atlas-upgrade --expect FULL_COMMIT_ID')
    mode = config()['mode']
    require(mode in ('lxc', 'native') and not APP.is_symlink() and APP.stat().st_uid == 0
            and not (APP.stat().st_mode & 0o022)
            and not Path('/etc/pve').exists() and not Path('/usr/sbin/pveversion').exists()
            and run('systemd-detect-virt', '--container').strip() in (b'lxc', b'lxc-libvirt'),
            'Use this command inside the Atlas LXC.')
    native = mode == 'native'
    if native:
        check_native()
    else:
        require(not os.path.lexists(APP / 'current')
                and run('systemctl', 'show', 'atlas.service', '-p', 'WorkingDirectory', '--value').strip() == bytes(APP)
                and healthy(), 'Expected a healthy flat Atlas LXC on loopback port 8787.')
    sha = args[1]
    if args[0] == '--apply':
        require(os.environ.get('INVOCATION_ID') and not sys.stdin.isatty() and
                '/atlas-upgrade.service' in Path('/proc/self/cgroup').read_text(), 'Use --expect in a terminal.')
        install(sha)
        return
    old, new = verify_candidate(sha, native=native)
    print(f'Atlas {old} → {new}\nCommit {sha}\nVerified the pinned Atlas SSH signature on v{new}.')
    print('Compare this commit ID with a trusted independent source before confirming.')
    print('Only Atlas restarts. All sessions, consoles and transfers disconnect. Settings and a rollback copy stay on disk.')
    if not confirm_update(new):
        print('No changes made.')
        return
    run('systemd-run', '--unit=atlas-upgrade', '--collect', '--quiet', '--property=RuntimeMaxSec=1800' if native else '--property=RuntimeMaxSec=600',
        '/usr/local/sbin/atlas-upgrade', '--apply', sha)
    print('Update started. Sign in again after restart. Check journalctl -u atlas-upgrade for details.')


if __name__ == '__main__':
    try:
        main(sys.argv[1:])
    except (OSError, EOFError, KeyError, TypeError, ValueError, RuntimeError, tarfile.TarError,
            subprocess.SubprocessError) as e:
        sys.exit('Atlas update stopped. ' + str(e))
