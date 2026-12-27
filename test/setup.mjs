import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { rootCertificates } from 'node:tls';

const answers = ['127.0.0.1', '', 'Atlas.example.invalid/', 'pve.example.invalid', '', ''];

function project(t) {
  const dir = mkdtempSync(join(tmpdir(), 'atlas setup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = (name) => join(dir, name);
  const read = (name) => readFileSync(file(name), 'utf8');
  const source = new URL('../', import.meta.url);
  mkdirSync(file('scripts'));
  const scripts = [
    ...readdirSync(source).filter((name) => /^setup.*\.sh$/.test(name)),
    ...readdirSync(new URL('scripts/', source)).filter((name) => /^setup-.*\.sh$/.test(name)).map((name) => 'scripts/' + name),
  ];
  for (const name of [...scripts, 'compose.yaml', 'Dockerfile', '.env.example', 'package.json']) {
    // A downloaded ZIP may lose all executable bits. Never copy a local .env.
    let text = readFileSync(new URL(name, source), 'utf8');
    // A developer running the tests on PVE or inside LXC has real markers outside PATH.
    if (name === 'scripts/setup-proxmox.sh') {
      text = text.replaceAll('/run/systemd/container', './container-marker').replaceAll('/etc/pve/local', './pve-marker');
    }
    writeFileSync(file(name), text, { mode: 0o600 });
  }

  // Use an isolated PATH so a missing or non-executable stub can never run real Docker or curl.
  for (const tool of 'cat chmod cmp dirname grep ln mkdir mktemp openssl rm rmdir sed wc'.split(' ')) {
    symlinkSync(join('/usr/bin', tool), file(tool));
  }
  const stub = (name, body) => writeFileSync(file(name), '#!/bin/bash\nset -eu\n' + body, { mode: 0o700 });
  stub('docker', `
    echo "docker $*" >> calls
    [[ "$*" == 'compose version' ]] && exit 0
    [[ "$*" == 'compose --env-file .env -f compose.yaml up --build -d' ]]
    [[ ! -v ENABLE_POWER && ! -v PUBLIC_ORIGIN ]]
    [[ $SCENARIO != build-error ]]
  `);
  stub('curl', `
    echo "curl \${!#}" >> calls
    while [[ $# -gt 0 && "$1" != -o ]]; do shift; done
    if [[ $SCENARIO == wrong-service ]]; then echo '{}' > "$2"
    else echo '{"atlas":true}' > "$2"; fi
    printf 200
  `);
  stub('sleep', 'exit 0');
  const run = (lines, args = [], scenario = 'ok', extraEnv = {}) => {
    const result = spawnSync('/bin/bash', ['setup.sh', ...args], {
      cwd: dir,
      env: {
        PATH: dir, HOME: dir, SCENARIO: scenario, ...extraEnv,
        ENABLE_POWER: '1', PUBLIC_ORIGIN: 'https://override.invalid',
      },
      input: lines.length ? lines.join('\n') + '\n' : '',
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.ifError(result.error);
    assert.doesNotMatch(result.stdout + result.stderr, /\x1b\[|Guided install|Save and start/);
    assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith('.atlas-setup.')), []);
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, output: result.stdout + result.stderr };
  };
  return { run, file, read, stub };
}

function assertDetected({ run, file }, expected) {
  const state = () => readdirSync(file('.')).map((name) => {
    const { mode, size, mtimeMs } = statSync(file(name));
    return [name, mode, size, mtimeMs];
  });
  const before = state();
  const { status, stdout, stderr } = run([], ['--detect']);
  assert.equal(status, 0, stderr);
  assert.equal(stdout, expected + '\n');
  assert.equal(stderr, '');
  assert.deepEqual(state(), before);
}

const pveTools = ['pct', 'pvesh', 'pveversion'];

test('the standalone download script retries typos and accepts Enter only in a terminal', t => {
  function joinAtlas(input, terminal = true) {
    const { file, stub } = project(t);
    writeFileSync(file('Atlas-Join.sh'), readFileSync(new URL('../Atlas-Join.sh', import.meta.url)));
    symlinkSync('/bin/bash', file('bash'));
    stub('git', 'mkdir atlas-proxmox && echo "echo launched" >atlas-proxmox/setup.sh');
    const [exe, args] = terminal
      ? ['/usr/bin/script', ['-qec', 'bash Atlas-Join.sh', '/dev/null']]
      : ['/bin/bash', ['Atlas-Join.sh']];
    const r = spawnSync(exe, args, { cwd: file('.'), env: { PATH: file('.'), SHELL: '/bin/bash' },
      input, encoding: 'utf8', timeout: 5000 });
    assert.ifError(r.error);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return { output: r.stdout, downloaded: existsSync(file('atlas-proxmox')) };
  }
  assert.match(joinAtlas('oops\n\nwrong\n\n').output, /Try again[\s\S]*Try again[\s\S]*launched/);
  assert.equal(joinAtlas('q\n').downloaded, false);
  assert.match(joinAtlas('\nn\n').output, /When ready/);
  assert.equal(joinAtlas('\n\n', false).downloaded, false);
  assert.doesNotMatch(joinAtlas('y\n', false).output, /launched/);
});

// Exercise the actual terminal default without exposing any host or service tools.
function wizard(t, commands, input) {
  const { file } = project(t);
  symlinkSync('/usr/bin/stty', file('stty'));
  writeFileSync(file('prompt.sh'), `
    set -euo pipefail
    fail() { echo "$*" >&2; exit 1; }
    source scripts/setup-ui.sh
    source scripts/setup-proxmox.sh
    [[ $atlas_tty == yes ]]
    pct() {
      case "$1 \${2:-}" in
        'list ') echo '119 running atlas' ;;
        'status 119'|'status 121') echo 'status: running' ;;
        'status 120') echo 'status: stopped' ;;
        'config 119') echo 'hostname: atlas' ;;
        'config 121') echo 'hostname: other' ;;
        'exec 119') : ;;
        *) return 1 ;;
      esac
    }
    ${commands}
    echo 'continued'
  `);
  const result = spawnSync('/usr/bin/script', ['-qec', '/bin/bash prompt.sh', '/dev/null'], {
    cwd: file('.'), encoding: 'utf8', input, timeout: 5000,
    env: { PATH: file('.'), SHELL: '/bin/bash', TERM: 'dumb', LC_ALL: 'C' },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout;
}

test('native host review offers Enter on PVE and direct installs, with a safe skip and retry path', t => {
  const fresh = `
    operation=install
    atlas_host_access() { echo "PVE:$*"; }
    atlas_access_inside() { echo "LXC:$*"; }
  `;
  const pve = wizard(t, fresh + 'atlas_offer_host_access 119', 'typo\n\n');
  assert.match(pve, /Choose 1 to review or S to skip/);
  assert.match(pve, /PVE:119 install/);
  assert.match(pve, /bash setup.sh --host-access 119/);
  assert.doesNotMatch(pve, /LXC:/);
  const direct = wizard(t, fresh + 'atlas_offer_host_access', '\n');
  assert.match(direct, /LXC:install/);
  assert.match(direct, /bash \/opt\/atlas\/current\/setup.sh --host-access/);
  const skipped = wizard(t, fresh + 'atlas_offer_host_access 119', 's\n');
  assert.match(skipped, /Host access skipped/);
  assert.doesNotMatch(skipped, /PVE:|LXC:/);
  const failed = wizard(t, fresh + 'atlas_host_access() { return 1; }; atlas_offer_host_access 119', '\n');
  assert.match(failed, /Atlas was installed.*did not finish/);
  assert.match(failed, /continued/);
  for (const setup of ['operation=update', 'atlas_tty=no']) {
    const output = wizard(t, fresh + setup + '; atlas_offer_host_access 119', '1\n');
    assert.doesNotMatch(output, /PVE:|LXC:|Review access/);
  }
});

for (const action of ['install', 'update']) {
  test(`existing LXC ${action} retries invalid IDs and confirmations at the same step`, t => {
    const commands = `operation=${action}; atlas_existing_lxc; [[ $atlas_ctid == 119 ]]`;
    const input = `typo\n120\n121\n119\n \n${action.toUpperCase()} 120\n\n`;
    const output = wizard(t, commands, input);
    assert.match(output, /numeric LXC ID/);
    assert.match(output, /LXC 121 \(other\)/);
    assert.match(output, /choose a running container/);
    assert.equal(output.match(/LXC 119  \/  atlas/g).length, 1);
    assert.equal(output.match(/Press Enter to .* Atlas in LXC 119 or Q to cancel/g).length, 3);
    assert.match(output, /continued/);
    assert.doesNotMatch(wizard(t, commands, '119\nwrong\nNO\n'), /continued/);
    assert.match(wizard(t, commands, `119\n${action.toUpperCase()} 119\n`), /continued/);
  });
}

test('inside an LXC, Enter confirms a routine step and explicit cancellation always exits', t => {
  const step = "atlas_continue 'update and restart Atlas' UPDATE";
  assert.match(wizard(t, step, '\n'), /continued/);
  assert.match(wizard(t, step, 'UPDATE\n'), /continued/);
  assert.match(wizard(t, "atlas_continue 'check prerequisites and install missing tools'", 'oops\n\n'), /continued/);
  for (const cancel of ['Q', 'cancel', 'no'])
    assert.doesNotMatch(wizard(t, step, cancel + '\n'), /continued/);
});

test('redirected Compose input never treats blank lines, whitespace or EOF as approval', t => {
  for (const extra of [[], [''], ['   ', 'q'], ['typo', 'cancel'], ['typo', 'yes']]) {
    const { run, file } = project(t);
    const result = run([...answers, ...extra]);
    assert.equal(result.status, extra.length ? 0 : 1, result.output);
    assert.ok(!existsSync(file('calls')));
  }
  const { run, read } = project(t);
  const result = run([...answers, 'yes']);
  assert.equal(result.status, 0, result.output);
  assert.match(read('calls'), /compose .* up --build -d/);
});

for (const operation of ['install', 'update'])
test(`LXC ${operation} stages the nested installer and complete runtime without local settings`, () => {
  const root = new URL('../', import.meta.url);
  // Intercept each container operation. Inspect the tar stream without extracting it.
  const result = spawnSync('/bin/bash', ['-c', `
    set -euo pipefail
    source ./scripts/setup-proxmox.sh
    operation=${operation}
    openssl() { :; }
    fail() { echo "$*" >&2; exit 1; }
    atlas_title() { :; }
    atlas_note() { :; }
    atlas_ok() { :; }
    atlas_text() { :; }
    pct() {
      [[ "$1 $2 $3 $4 $5" == 'exec 103 --keep-env 0 --' ]] || exit 1
      case "$6" in
        /bin/tar) tar -tf - ;;
        /usr/bin/env) [[ "$*" == *'${operation === 'install' ? '/setup.sh --native' : '/scripts/setup-native.sh --update'}' ]] || exit 1 ;;
        /bin/sh|/bin/mkdir|/bin/rm) : ;;
        *) exit 1 ;;
      esac
    }
    atlas_send_lxc 103
  `], { cwd: root, env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8', timeout: 5000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const files = new Set(result.stdout.trim().split('\n'));
  const modules = readdirSync(new URL('src/', root)).filter((name) => name.endsWith('.mjs'));
  const assets = readdirSync(new URL('public/', root)).filter((name) => /\.(?:js|css|html|svg)$/.test(name));
  for (const name of ['setup.sh', 'setup-release.sh', 'atlas-release.py', 'scripts/setup-ui.sh', 'scripts/setup-proxmox.sh', 'scripts/setup-native.sh',
    'scripts/setup-connection.sh', 'scripts/setup-check.mjs', 'scripts/setup-host.py', 'server.mjs', 'package.json', 'package-lock.json',
    ...assets.map((name) => 'public/' + name), ...modules.map((name) => 'src/' + name)]) assert.ok(files.has(name), name);
  for (const name of ['.env', 'targets.json', 'ca.pem', 'setup-native.sh', ...modules])
    assert.ok(!files.has(name), name);
});

for (const [virt, tools, expected] of [
  ['none', [], 'linux'],
  ['none', pveTools, 'proxmox'],
  ['lxc', [], 'lxc'],
  ['lxc', pveTools, 'lxc'],
]) {
  test(`--detect reports ${expected} ${tools.length ? 'with' : 'without'} Proxmox tools and leaves files alone`, (t) => {
    const fixture = project(t);
    // systemd-detect-virt prints 'none' and exits nonzero outside a container.
    fixture.stub('systemd-detect-virt', `echo ${virt}\nexit ${virt === 'none' ? 1 : 0}`);
    for (const tool of tools) fixture.stub(tool, 'exit 0');
    assertDetected(fixture, expected);
  });
}

test('--detect honors local markers without tools and gives the container marker priority', (t) => {
  const fixture = project(t);
  mkdirSync(fixture.file('pve-marker'));
  assertDetected(fixture, 'proxmox');
  writeFileSync(fixture.file('container-marker'), 'lxc\n');
  assertDetected(fixture, 'lxc');
});

test('--preview explains the connection without input or local changes', (t) => {
  const { run, file, read } = project(t);
  const before = readdirSync(file('.'));
  const { status, output } = run([], ['--preview']);
  assert.equal(status, 0, output);
  assert.ok(output.includes(JSON.parse(read('package.json')).version));
  assert.match(output, /Pangolin/);
  assert.match(output, /Proxmox/);
  assert.deepEqual(readdirSync(file('.')), before);
});

test('--prepare takes six answers without a menu, sets private defaults and protects an existing .env', (t) => {
  const { run, file, read } = project(t);
  const { status, output } = run(answers, ['--prepare']);
  assert.equal(status, 0, output);
  assert.match(output, /http:\/\/127\.0\.0\.1:8787/);
  assert.match(output, /https:\/\/atlas\.example\.invalid/);
  assert.equal(statSync(file('.env')).mode & 0o777, 0o600);
  const saved = read('.env');
  const defaults = (text) => text.split('\n').filter((line) => /^(ENABLE_[A-Z_]+|PERSIST_WORKSPACE)=/.test(line));
  assert.deepEqual(defaults(saved), defaults(read('.env.example')));
  for (const line of [
    'ATLAS_BIND_IP=127.0.0.1', 'ATLAS_PORT=8787', 'PUBLIC_ORIGIN=https://atlas.example.invalid',
    'PVE_URL=https://pve.example.invalid:8006', 'NATIVE_URL=', 'PVE_CA_FILE=', 'ENABLE_POWER=0',
  ]) assert.ok(saved.split('\n').includes(line), line);
  assert.equal(run(['127.0.0.1', '9000', ...answers.slice(2)], ['--prepare']).status, 1);
  assert.equal(read('.env'), saved);
  assert.ok(!existsSync(file('calls')));
});

test('redirected input retries invalid addresses and ports, accepts a public CA, and respects no', (t) => {
  const { run, file, read } = project(t);
  // Node's bundled public roots need no network, generated keys or personal trust store.
  const pem = rootCertificates.find((certificate) => {
    const root = new X509Certificate(certificate);
    return root.ca && Date.parse(root.validTo) > Date.now();
  });
  assert.ok(pem);
  const { status, output } = run([
    '0.0.0.0', '127.0.0.1', '65536', '9000', 'http://atlas.invalid', 'atlas.invalid',
    'https://pve.invalid/path', 'https://pve.invalid:8443', 'native.invalid', 'paste', pem, 'DONE', 'n',
  ]);
  assert.equal(status, 0, output);
  assert.match(read('.env'), /^ATLAS_PORT=9000$/m);
  assert.match(read('.env'), /^PVE_URL=https:\/\/pve\.invalid:8443$/m);
  assert.match(read('.env'), /^NATIVE_URL=https:\/\/native\.invalid$/m);
  assert.match(read('.env'), /^PVE_CA_FILE=\.\/certs\/pve-root-ca\.pem$/m);
  assert.deepEqual(new X509Certificate(read('certs/pve-root-ca.pem')).raw, new X509Certificate(pem).raw);
  assert.ok(!existsSync(file('calls')));
});

test('incomplete input, conflicting origins and invalid certificates never publish configuration', (t) => {
  const { run, file } = project(t);
  for (const lines of [
    answers.slice(0, 3),
    [...answers.slice(0, 4), 'atlas.example.invalid', ''],
    [...answers.slice(0, 5), 'paste', 'invalid', 'DONE'],
  ]) {
    assert.equal(run(lines, ['--prepare']).status, 1);
    assert.ok(!existsSync(file('.env')));
    assert.ok(!existsSync(file('certs/pve-root-ca.pem')));
    assert.ok(!existsSync(file('calls')));
  }
});

for (const scenario of ['ok', 'wrong-service', 'build-error']) {
  test(`redirected yes starts Compose and verifies Atlas locally (${scenario})`, (t) => {
    const { run, read } = project(t);
    const { status, output } = run([...answers, 'y'], [], scenario);
    assert.equal(status, scenario === 'ok' ? 0 : 1, output);
    assert.match(read('.env'), /^ENABLE_POWER=0$/m);
    const calls = read('calls');
    assert.match(calls, /^docker compose --env-file .env -f compose.yaml up --build -d$/m);
    if (scenario === 'build-error') assert.doesNotMatch(calls, /^curl /m);
    else assert.match(calls, /^curl http:\/\/127\.0\.0\.1:8787\/api\/config$/m);
  });
}

test('installer prefers loopback, registers the service container and rejects malformed IDs', t=>{
 const {run,read,file}=project(t);
 const args=['',...answers.slice(1)];
 // Validation exits before the first prompt. Writing answers can race the closed pipe.
 const invalid=run([],['--prepare'],'ok',{ATLAS_INSTALL_CT:'101/'});
 assert.equal(invalid.status,1);
 assert.match(invalid.output,/Invalid Atlas LXC ID/);
 assert.ok(!existsSync(file('.env')));
 const response=run(args,['--prepare'],'ok',{ATLAS_INSTALL_CT:'120'});
 assert.equal(response.status,0,response.output);
 assert.match(read('.env'),/^ATLAS_SERVICE_IDS=120$/m);
 assert.match(read('.env'),/^ATLAS_BIND_IP=127\.0\.0\.1$/m);
 assert.match(read('.env'),/^ATLAS_LOCAL_PROXY=0$/m);
 assert.match(read('.env'),/^ATLAS_TRUSTED_PROXY_IP=$/m);
});

test('PVE file setup reads the local public fingerprint and uses a trusted helper in the selected LXC', () => {
  const root = new URL('../', import.meta.url);
  const probe = (mode, id = '119', input = '') => spawnSync('/bin/bash', ['-c', `
    set -euo pipefail
    source ./scripts/setup-proxmox.sh
    fail() { echo "$*" >&2; exit 1; }
    ask() { answer=$MODE; }
    atlas_title() { :; }
    atlas_text() { :; }
    hostname() { [[ "$1" == -s ]] && echo pve; }
    ssh-keygen() {
      [[ "$*" == '-E sha256 -lf /etc/ssh/ssh_host_ed25519_key.pub' ]] || exit 2
      [[ "$MODE" != 2 ]] || exit 3
      if [[ "$MODE" == badkey ]]; then echo '256 bad'; else echo '256 SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA abc'; fi
    }
    pct() {
      case "$1" in
        list) printf 'VMID Status Lock Name\\n100 running media\\n119 running atlas\\n200 stopped $(false)\\n' ;;
        status) [[ $2 == 119 ]] && echo 'status: running' ;;
        exec)
          [[ "$2 $3 $4 $5" == '119 --keep-env 0 --' ]] || exit 1
          shift 5
          case "$1" in
            test) [[ $MODE != missing && ( $MODE != standalone || $3 == /opt/atlas/server.mjs ) ]] ;;
            /bin/mkdir|/bin/rm|/bin/rmdir) [[ $MODE == standalone ]] && echo "$1" >&2 ;;
            /bin/sh) [[ $MODE == standalone ]] && cmp - scripts/setup-host.py ;;

            /usr/bin/python3)
              if [[ "$3" == -c ]]; then return 0; fi
              [[ "$2 $4" == '-ISB access' ]] || exit 1
              if [[ "$MODE" == standalone ]]; then
                [[ $3 == /root/.atlas-host-*/setup-host.py ]] || exit 1
              else
                [[ $3 == /opt/atlas/current/scripts/setup-host.py ]] || exit 1
              fi
              shift 4
              printf '%s\\n' "$@" ;;
            *) exit 1 ;;
          esac ;;
        *) exit 1 ;;
      esac
    }
    [[ "$MODE" != badkey && "$MODE" != standalone ]] || ask() { answer=1; }
    [[ "$MODE" != interactive ]] || ask() { IFS= read -r answer || exit 4; }
    if [[ $MODE == install ]]; then
      ask() { exit 9; }
      atlas_host_access "$ID" install
    else
      atlas_host_access "$ID"
    fi
  `], { cwd: root, env: { PATH: '/usr/bin:/bin', MODE: mode, ID: id }, input, encoding: 'utf8', timeout: 5000 });
  const local = probe('1');
  assert.equal(local.status, 0, local.stderr);
  const fresh = probe('install');
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.equal(fresh.stdout, local.stdout);
  assert.equal(local.stdout, '119\npve\nSHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n100 media\n119 atlas\n200 -\n');
  assert.equal(probe('2').stdout, 'remote\n');
  const retry = probe('interactive', '', 'typo\n100\n119\n3\n2\n');
  assert.equal(retry.status, 0, retry.stderr);
  assert.match(retry.stdout, /remote\n$/);
  const cancel = probe('interactive', '119', '3\nq\n');
  assert.equal(cancel.status, 0, cancel.stderr);
  assert.equal(cancel.stdout, '');
  const standalone = probe('standalone');
  assert.equal(standalone.status, 0, standalone.stderr);
  assert.equal(standalone.stdout, local.stdout);
  assert.equal(standalone.stderr, '/bin/mkdir\n/bin/rm\n/bin/rmdir\n');
  for (const invalid of [probe('missing'), probe('badkey'), probe('1', '119;false'), probe('1', '118')]) {
    assert.equal(invalid.status, 1);
    assert.equal(invalid.stdout, '');
  }
});
