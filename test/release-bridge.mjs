import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const root = new URL('../', import.meta.url);
const version = 'v' + JSON.parse(readFileSync(new URL('package.json', root))).version;

// Real Git history, signatures, installer prompts and tar transport. Only file:
// transport is allowed. Stop at the LXC boundary without running privileged code.
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'atlas bridge-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const upstream = join(home, 'origin'), local = join(home, 'main'), bin = join(home, 'bin');
  const stage = join(home, 'container');
  mkdirSync(bin);
  mkdirSync(stage);
  const env = {
    HOME: home, SHELL: '/bin/bash', PATH: bin, TERM: 'dumb',
    GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0', GIT_DEFAULT_HASH: 'sha1',
  };
  for (const tool of ['bash', 'dirname', 'flock', 'grep', 'sed', 'ssh-keygen', 'stty', 'tar']) {
    symlinkSync('/usr/bin/' + tool, join(bin, tool));
  }
  function mock(tool, body) {
    writeFileSync(join(bin, tool), '#!/bin/bash\nset -euo pipefail\n' + body, { mode: 0o700 });
  }
  mock('git', `
    if [[ "$*" == 'remote get-url origin' ]]; then
      echo https://github.com/parallastic/atlas-proxmox.git
    else
      exec /usr/bin/git "$@"
    fi`);
  for (const name of ['pvesh', 'pveversion', 'openssl']) mock(name, 'exit 1');
  mock('pct', `
    echo "$*" >> "$HOME/calls"
    case "$*" in
      list) echo '119 running atlas' ;;
      'status 119') echo 'status: running' ;;
      'config 119') echo 'hostname: atlas' ;;
      'exec 119 --keep-env 0 -- test -f /opt/atlas/.atlas-native-v1') [[ ! -f "$HOME/unmanaged" ]] ;;
      'exec 119 --keep-env 0 -- /bin/tar '*) tar -xf - -C "$HOME/container" ;;
      'exec 119 --keep-env 0 -- /usr/bin/env ATLAS_INSTALL_CT=119 '*' /bin/bash /root/.atlas-install-'*'/scripts/setup-native.sh --update')
        [[ -f "$HOME/container/scripts/setup-native.sh" ]]
        echo updated >> "$HOME/updates" ;;
      'exec 119 --keep-env 0 -- /bin/sh '*|'exec 119 --keep-env 0 -- /bin/mkdir '*|'exec 119 --keep-env 0 -- /bin/rm '*) : ;;
      *) echo "Unexpected pct operation: $*" >&2; exit 1 ;;
    esac`);
  const git = (cwd, ...args) => execFileSync('/usr/bin/git', args, {
    cwd, env, encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  git(home, 'init', '-b', 'main', upstream);
  git(upstream, 'config', 'user.name', 'Fixture');
  git(upstream, 'config', 'user.email', 'fixture@example.invalid');
  function commit(message) {
    git(upstream, 'add', '.');
    git(upstream, 'commit', '-m', message);
    return git(upstream, 'rev-parse', 'HEAD');
  }
  // 4.9.2 and 4.9.4 shipped the same source updater. Detect a stale launch.
  for (const name of ['update.sh', '.gitignore']) copyFileSync(new URL(name, root), join(upstream, name));
  writeFileSync(join(upstream, 'setup.sh'), 'echo stale > "$HOME/stale"; exit 1\n');
  const old = commit('legacy wizard');
  const url = pathToFileURL(upstream).href;
  git(home, 'clone', url, local);
  for (const name of ['setup.sh', 'setup-release.sh', 'atlas-release.py', 'Dockerfile', 'compose.yaml',
    '.env.example', 'package.json', 'package-lock.json', 'LICENSE', 'LICENSE-Lucide.txt', 'server.mjs'])
    copyFileSync(new URL(name, root), join(upstream, name));
  for (const dir of ['scripts', 'src', 'public']) {
    mkdirSync(join(upstream, dir));
    for (const name of readdirSync(new URL(dir + '/', root)).filter(f => /\.(js|mjs|sh|py|html|css|svg)$/.test(f)))
      copyFileSync(new URL(dir + '/' + name, root), join(upstream, dir, name));
  }
  // Isolate placement detection and the root check from the test machine.
  const file = join(upstream, 'scripts/setup-proxmox.sh');
  writeFileSync(file, readFileSync(file, 'utf8').replaceAll('/run/systemd/container', './mock-container')
    .replaceAll('/etc/pve/local', './mock-pve').replace('$EUID == 0', '0 == 0'));
  const pin = commit('wizard upgrade');
  function run(cwd, command, input, expected = 0) {
    const r = spawnSync('/usr/bin/script', ['-qec', command, '/dev/null'], {
      env: { ...env, PIN: pin, TAG: version }, cwd, encoding: 'utf8', input, timeout: 15000,
    });
    assert.ifError(r.error);
    assert.equal(r.status, expected, r.stdout + r.stderr);
    assert.equal(existsSync(join(home, 'stale')), false, 'never start the old wizard');
    return r.stdout;
  }
  function staged() {
    assert.equal(readFileSync(join(home, 'updates'), 'utf8'), 'updated\n');
    assert.match(readFileSync(join(home, 'calls'), 'utf8'), /-- test -f \/opt\/atlas\/\.atlas-native-v1/);
    for (const name of ['scripts/setup-native.sh', 'atlas-release.py', 'setup-release.sh', 'package.json', 'server.mjs'])
      assert.deepEqual(readFileSync(join(stage, name)), readFileSync(join(upstream, name)), name);
    for (const privateName of ['.env', 'certs', 'targets.json', '.git', 'signer'])
      assert.equal(existsSync(join(stage, privateName)), false, privateName);
  }
  return { git, run, staged, home, env, local, upstream, old, pin, url };
}

const bridge = 'bash update.sh --source-only --expect "$PIN" && test "$(git rev-parse HEAD)" = "$PIN" && bash setup.sh --update-lxc';

test('source-only bridge never runs setup after cancellation or a wrong pin, then stages only the confirmed release', t => {
  const { git, run, staged, home, local, old, pin } = fixture(t);
  writeFileSync(join(local, '.env'), 'PRIVATE=fixture\n');
  writeFileSync(join(local, 'targets.json'), '{}');
  assert.match(run(local, bridge, 'n\n', 1), /No update applied/);
  assert.match(run(local, 'PIN=' + old + '; ' + bridge, 'y\n', 1), /fetched main commit differs/);
  assert.equal(git(local, 'rev-parse', 'HEAD'), old);
  assert.equal(existsSync(join(home, 'calls')), false);
  run(local, bridge, 'y\n119\nUPDATE 119\n');
  assert.equal(git(local, 'rev-parse', 'HEAD'), pin);
  assert.equal(readFileSync(join(local, '.env'), 'utf8'), 'PRIVATE=fixture\n');
  staged();
});

test('a detached shallow release clone can update a managed LXC only after the tag, pin and target are verified', t => {
  const { git, run, staged, home, env, upstream, pin, url } = fixture(t);
  const signer = join(home, 'signer'), clone = join(home, 'release');
  execFileSync('/usr/bin/ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', signer], { env });
  writeFileSync(join(home, 'allowed_signers'), 'atlas-release namespaces="git" ' + readFileSync(signer + '.pub', 'utf8'));
  git(upstream, '-c', 'gpg.format=ssh', '-c', 'user.signingkey=' + signer, 'tag', '-s', version, '-m', 'release');
  git(home, 'clone', '--depth=1', '--branch', version, url, clone);
  assert.equal(git(clone, 'rev-parse', '--is-shallow-repository'), 'true');
  assert.equal(git(clone, 'branch', '--show-current'), '');
  assert.equal(git(clone, 'rev-parse', 'HEAD'), pin);
  assert.equal(git(clone, 'status', '--porcelain'), '');
  const command = 'git -c gpg.ssh.allowedSignersFile="$HOME/allowed_signers" -c gpg.minTrustLevel=fully verify-tag "refs/tags/$TAG" && ' +
    'test "$(git rev-parse "refs/tags/$TAG^{commit}")" = "$PIN" && test "$(git rev-parse HEAD)" = "$PIN" && bash setup.sh --update-lxc';
  run(clone, 'PIN=' + 'a'.repeat(40) + '; ' + command, '119\nUPDATE 119\n', 1);
  assert.equal(existsSync(join(home, 'calls')), false);
  writeFileSync(join(home, 'unmanaged'), '');
  assert.match(run(clone, command, '119\nq\n'), /native Atlas installer[\s\S]*Cancelled/);
  rmSync(join(home, 'unmanaged'));
  assert.match(run(clone, command, '119\nUPDATE 123\nq\n'), /Cancelled/);
  assert.equal(existsSync(join(home, 'updates')), false);
  run(clone, command, '119\nUPDTAE 119\n\n');
  staged();
  // The newly installed helper must also be able to stage the signed release
  // without a checkout. Exercise the shallow fetch and second verification in
  // the private bare repository. Never invoke systemd or the installer as root.
  execFileSync('/usr/bin/python3', ['-ISB', '-c', `
from pathlib import Path
from unittest.mock import patch
import os, runpy, sys
home = Path(os.environ['HOME'])
stage = home / 'signed'
stage.mkdir()
fetch = runpy.run_path('atlas-release.py')['fetch_candidate']
fetch.__globals__.update(ETC=home, REPO=sys.argv[1])
fetch.__globals__['ENV']['GIT_ALLOW_PROTOCOL'] = 'file'
with patch('os.geteuid', return_value=1000):
    fetch(sys.argv[2], stage, sys.argv[3], native=True)
`, url, pin, version.slice(1)], { cwd: clone, env, stdio: 'pipe', timeout: 15000 });
  for (const file of ['scripts/setup-native.sh', 'setup-release.sh', 'atlas-release.py', 'public/app.js'])
    assert.deepEqual(readFileSync(join(home, 'signed', file)), readFileSync(join(clone, file)));
  git(clone, 'tag', '-f', version, pin);
  run(clone, command, '119\nUPDATE 119\n', 1);
  staged();
});
