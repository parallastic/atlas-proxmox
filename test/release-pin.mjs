import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// Real, disposable Git repositories. Only local file transport is enabled.
function checkout(t, compose = false) {
  const home = mkdtempSync(join(tmpdir(), 'atlas update-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const source = join(home, 'upstream');
  const local = join(home, 'installed');
  const bin = join(home, 'bin');
  mkdirSync(bin);
  const env = {
    PATH: bin + ':/usr/bin:/bin',
    HOME: home,
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_DEFAULT_HASH: 'sha1',
    GIT_TERMINAL_PROMPT: '0',
  };
  const git = (cwd, ...args) => {
    const result = spawnSync('git', args, { cwd, env, encoding: 'utf8', timeout: 5000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git(home, 'init', '-b', 'main', source);
  copyFileSync(new URL('../update.sh', import.meta.url), join(source, 'update.sh'));
  if (compose) {
    writeFileSync(join(source, '.gitignore'), '.env\ncerts/\n');
    writeFileSync(join(source, 'compose.yaml'), 'services: {}\n');
  }
  const commit = (label) => {
    writeFileSync(join(source, 'version'), label + '\n');
    git(source, 'add', '.');
    git(source, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-m', label);
    return git(source, 'rev-parse', 'HEAD');
  };
  const installed = commit('installed');
  git(home, 'clone', '--no-local', source, local);
  const next = commit('candidate');
  // Simulate the repository URL check. All Git operations use the local fixture.
  writeFileSync(join(bin, 'git'), `#!/bin/bash
if [[ "$*" == 'remote get-url origin' ]]; then
  echo https://github.com/parallastic/atlas-proxmox.git
else
  exec /usr/bin/git "$@"
fi
`, { mode: 0o700 });
  if (compose) {
    writeFileSync(join(local, '.env'), 'EXAMPLE=fixture\n');
    mkdirSync(join(local, 'certs'));
    writeFileSync(join(bin, 'docker'), `#!/bin/bash
case "$*" in
  'compose version'|*' config --quiet'|*' exec -T atlas node '*) ;;
  *' ps -q atlas') echo abc ;;
  'inspect '*) echo 'sha256:abc atlas:latest' ;;
  'image tag '*|*' build atlas'|*' up -d '*) touch "$HOME/docker-changed" ;;
  *) echo "Unexpected Docker operation: $*" >&2; exit 1 ;;
esac
`, { mode: 0o700 });
  } else {
    writeFileSync(join(bin, 'docker'), '#!/bin/bash\ntouch "$HOME/docker-called"\nexit 1\n', { mode: 0o700 });
  }
  const run = (args, input = '', tty = false) => {
    // An invalid pin exits before reading stdin. Preload the answer so an
    // early exit cannot race a pipe writer, while still testing a supplied yes.
    const answer = join(home, 'response');
    writeFileSync(answer, input);
    const fd = openSync(answer, 'r');
    let r;
    try {
      const cmd = tty ? ['/usr/bin/script', '-qec', 'bash update.sh ' + args.join(' '), '/dev/null']
        : ['/bin/bash', 'update.sh', ...args];
      r = spawnSync(cmd[0], cmd.slice(1), {
        cwd: local, env, encoding: 'utf8', stdio: [fd, 'pipe', 'pipe'], timeout: 5000,
      });
    } finally {
      closeSync(fd);
    }
    assert.ifError(r.error);
    assert.equal(existsSync(join(home, 'docker-called')), false, 'Docker must not run');
    return { ...r, head: git(local, 'rev-parse', 'HEAD'), changed: existsSync(join(home, 'docker-changed')) };
  };
  return { run, commit, installed, next };
}

test('unpinned checks disclose trust in GitHub and leave the checkout unchanged', (t) => {
  const { run, installed, next } = checkout(t);
  const r = run(['--check']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /Trusting GitHub/);
  assert.ok(r.stdout.includes(next));
  assert.equal(r.head, installed);
});

test('reject an absent, short, malformed or repeated pin before fetching', (t) => {
  const { run, installed, next } = checkout(t);
  for (const args of [['--source-only'], ['--expect'], ['--expect', next.slice(0, 12)],
    ['--expect', 'x'.repeat(40)], ['--expect', next, '--expect', next]]) {
    const r = run(args, 'y\n');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--expect/);
    assert.equal(r.head, installed);
    assert.doesNotMatch(r.stdout, /Checking/);
  }
});

test('a pin mismatch stops both deployment paths even if main changed after a successful check', (t) => {
  const { run, commit, installed, next } = checkout(t);
  const check = run(['--check', '--expect', next.toUpperCase()]);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /matches your supplied commit ID/);
  assert.equal(check.head, installed);
  commit('newer');
  for (const extra of [[], ['--source-only'], ['--check']]) {
    const r = run(['--expect', next, ...extra], 'y\n');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /fetched main commit differs/);
    assert.equal(r.head, installed);
  }
});

test('source-only fast-forwards to the pinned commit only after confirmation', (t) => {
  const { run, installed, next } = checkout(t);
  const args = ['--source-only', '--expect', next];
  assert.equal(run(args, 'n\n').head, installed);
  const r = run(args, 'yes\n');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.head, next);
  assert.match(r.stdout, /setup.sh --update-lxc/);
  // Enforce a pin even if main and HEAD already match.
  assert.equal(run(['--check', '--expect', installed]).status, 1);
});

for (const compose of [false, true]) {
  test(`${compose ? 'Compose' : 'Checkout'} retries typos and accepts Enter only in a visible terminal`, (t) => {
    const { run, installed, next } = checkout(t, compose);
    const args = compose ? ['--expect', next] : ['--source-only', '--expect', next];
    for (const [input, tty] of [['', false], ['\nyes\n', false], ['  \nyes\n', false],
      ['n\n', true], ['NO\n', true], ['bad\nQ\n', true], [' \ncancel\n', true]]) {
      const r = run(args, input, tty);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.head, installed);
      assert.equal(r.changed, false);
      assert.match(r.stdout, /No update applied/);
    }
    const applied = run(args, 'yea\n\n', true);
    assert.equal(applied.status, 0, applied.stdout + applied.stderr);
    assert.match(applied.stdout, /Enter to continue, N to cancel/);
    assert.match(applied.stdout, /try again/);
    assert.equal((applied.stdout.match(/Checking the Atlas main branch/g) || []).length, 1);
    assert.equal(applied.head, next);
    assert.equal(applied.changed, compose);
  });
}
