import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const native = readFileSync(new URL('../scripts/setup-native.sh', import.meta.url), 'utf8');

// Redirect every system path into a disposable tree and expose only the
// commands below. No package manager, service manager, SSH or Git runs.
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'atlas-check-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = file => join(root, file);
  const read = file => readFileSync(path(file), 'utf8');
  for (const dir of ['bin', 'run/systemd/system', 'etc/systemd/system', 'usr/local/sbin', 'opt/atlas'])
    mkdirSync(path(dir), { recursive: true });
  for (const tool of ['cat', 'cut', 'dirname', 'grep', 'head', 'chmod'])
    symlinkSync('/usr/bin/' + tool, path('bin/' + tool));
  const stub = (tool, body) => writeFileSync(path('bin/' + tool), '#!/bin/bash\nset -eu\n' + body, { mode: 0o700 });
  for (const tool of ['python3', 'runuser']) stub(tool, 'exit 1');
  stub('chown', 'echo "chown $*" >>calls');
  stub('apt-get', `
    echo "apt $*" >>calls
    [[ "$FAIL" != apt ]]
    if [[ "$*" == *install* ]]; then
      /usr/bin/ln -s /usr/bin/false bin/git
      /usr/bin/ln -s /usr/bin/false bin/ssh-keygen
    fi`);
  stub('systemctl', `
    echo "systemctl $*" >>calls
    case "$*" in
      'is-enabled atlas-release.timer') echo "$TIMER"; exit 1 ;;
      'is-enabled '*) echo not-found; exit 4 ;;
      'show -p WorkingDirectory --value atlas.service') echo "$HOME/opt/atlas" ;;
      *) [[ "$FAIL" != service ]] ;;
    esac`);
  stub('systemd-detect-virt', 'echo lxc');
  stub('mv', 'echo --exchange');
  stub('install', `
    args=()
    while (( $# )); do
      case "$1" in
        -o|-g) shift 2 ;;
        *) args+=("$1"); shift ;;
      esac
    done
    exec /usr/bin/install "\${args[@]}"`);
  stub('stat', `
    case "$2" in
      %U:%a:%h) echo atlas-release:600:1 ;;
      %U:%G:%a:%h) echo root:atlas-check:620:1 ;;
      %U:%G) echo root:atlas-check ;;
      *) exec /usr/bin/stat "$@" ;;
    esac`);
  stub('getent', `
    [[ -f $1-$2 ]] || exit 2
    echo "$2:x:989:989::/nonexistent:/usr/sbin/nologin"`);
  stub('id', 'if [[ $1 == -u ]]; then echo 989; else echo "$2"; fi');
  stub('useradd', 'echo "$*" >>calls; : > "passwd-${!#}"; : > "group-${!#}"');
  stub('groupadd', 'echo "$*" >>calls; : > "group-${!#}"');
  writeFileSync(path('atlas-release.py'), '# checker fixture');
  writeFileSync(path('opt/atlas/server.mjs'), '');
  const script = readFileSync(new URL('../setup-release.sh', import.meta.url), 'utf8')
    .replace(/^export PATH=.*$/m, 'export PATH="$HOME/bin"')
    .replace('$EUID == 0', '1 == 1')
    .replace(/\/(?:etc|run|var|opt|usr\/local|usr\/sbin\/pveversion)\b/g, m => root + m);
  writeFileSync(path('setup-release.sh'), script);
  function run(args, { timer = 'not-found', fail = '' } = {}) {
    const result = spawnSync('/bin/bash', ['setup-release.sh', ...args.split(' ')], {
      cwd: root, encoding: 'utf8', env: { HOME: root, PATH: path('bin'), TIMER: timer, FAIL: fail }, timeout: 5000,
    });
    assert.ifError(result.error);
    return result;
  }
  return { run, read, path };
}

test('wizard checks public signed releases automatically and refreshes without a deploy key', t => {
  const { run, read, path } = fixture(t);
  const install = run('--native --automatic');
  assert.equal(install.status, 0, install.stderr);
  assert.equal(read('etc/atlas-release/target'), 'native\n\n\n');
  assert.equal(read('etc/atlas-release/transport'), 'https\n');
  assert.equal(existsSync(path('etc/atlas-release/github')), false);
  assert.match(read('etc/atlas-release/allowed_signers'), /^atlas-release namespaces="git" ssh-ed25519 /);
  assert.match(read('calls'), /install -y --no-remove --no-install-recommends git openssh-client/);
  assert.match(read('calls'), /enable --now atlas-release.path/);
  assert.match(read('calls'), /start --no-block atlas-release.service/);
  const unit = name => read('etc/systemd/system/' + name);
  assert.match(unit('atlas-release.service'), /User=atlas-release[\s\S]*--check\n/);
  assert.match(unit('atlas-release.timer'), /OnUnitActiveSec=12min/);
  assert.match(unit('atlas.service.d/atlas-release.conf'), /SupplementaryGroups=atlas-check/);
  assert.equal(statSync(path('var/lib/atlas-release-trigger/check')).mode & 0o777, 0o620);
  for (const mode of ['--refresh', '--native --automatic']) {
    const again = run(mode, { timer: 'enabled' });
    assert.equal(again.status, 0, again.stderr);
  }
  assert.equal((read('calls').match(/-M -d .* atlas-release\n/g) || []).length, 1);
});

test('disabled wizard checks stay off until manually enabled, and unrelated accounts are refused', t => {
  const { run, path } = fixture(t);
  for (const timer of ['disabled', 'masked']) {
    const result = run('--native --automatic', { timer });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /left disabled/);
    assert.equal(existsSync(path('etc/atlas-release')), false);
  }
  writeFileSync(path('passwd-atlas-release'), 'unrelated');
  assert.match(run('--native').stderr, /unrelated atlas-release account/);
  assert.equal(existsSync(path('etc/atlas-release')), false);
  rmSync(path('passwd-atlas-release'));
  assert.equal(run('--native', { timer: 'disabled' }).status, 0);
  rmSync(path('etc/atlas-release/transport'));
  symlinkSync(path('atlas-release.py'), path('etc/atlas-release/transport'));
  assert.match(run('--refresh').stderr, /Unexpected file/);
});

test('a detached update refuses a stale release after acquiring the lock', () => {
  const guard = native.slice(native.indexOf('  old=$(readlink'), native.indexOf('  [[ $old =~'));
  assert.ok(native.indexOf('flock -n 9') < native.indexOf(guard));
  assert.ok(native.indexOf(guard) < native.indexOf('stage=$(mktemp'));
  for (const expected of [undefined, 'releases/0123456789', 'releases/changed123', '', '*']) {
    const result = spawnSync('/bin/bash', ['-c', `
      set -eu
      base=/nonexistent
      fail() { echo "$*"; exit 9; }
      readlink() { echo releases/0123456789; }
      ${guard}
    `], { env: { PATH: '/nonexistent', ATLAS_EXPECT_CURRENT: expected }, encoding: 'utf8' });
    const allowed = expected === undefined || expected === 'releases/0123456789';
    assert.equal(result.status, allowed ? 0 : 9, result.stderr);
    if (!allowed) assert.match(result.stdout, /changed/);
  }
});

test('checker setup failure leaves the native service startup path available', t => {
  const { path } = fixture(t);
  symlinkSync('/bin/bash', path('bin/bash'));
  const block = native.match(/^if regular "\$release\/setup-release.sh"; then[\s\S]*?^fi$/m)[0];
  assert.ok(native.indexOf(block) < native.indexOf('switch_to "$next"'));
  for (const failure of ['apt', 'service']) {
    const result = spawnSync('/bin/bash', ['-c', `
      set -euo pipefail
      release=$HOME
      status() { echo "$*"; }
      regular() { [[ -f $1 && ! -L $1 ]]; }
      ${block}
      echo continued
    `], { env: { PATH: path('bin'), HOME: path('.'), FAIL: failure, TIMER: 'not-found' }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /setup will continue[\s\S]+setup-release.sh --native[\s\S]+continued/);
  }
});

for (const mode of ['native', 'compose', 'lxc']) {
  test('refresh preserves the ' + mode + ' target and only migrates native SSH installs', t => {
    const { run, read, path } = fixture(t);
    const target = mode === 'lxc' ? 'lxc\npve\n119\n' : mode + '\n\n\n';
    mkdirSync(path('etc/atlas-release'));
    writeFileSync(path('etc/atlas-release/target'), target);
    writeFileSync(path('etc/atlas-release/github'), 'old-key');
    for (const tool of ['git', 'ssh-keygen']) symlinkSync('/usr/bin/false', path('bin/' + tool));
    for (let i = 0; i < 2; i++) {
      const result = run('--refresh');
      assert.equal(result.status, 0, result.stderr);
      assert.equal(read('etc/atlas-release/transport'), mode === 'native' ? 'https\n' : 'ssh\n');
      assert.equal(read('etc/atlas-release/target'), target);
      assert.equal(read('etc/atlas-release/github'), 'old-key');
      assert.equal(existsSync(path('etc/systemd/system/atlas-release.path')), mode !== 'compose');
    }
  });
}
