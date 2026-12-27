import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// No host tools are on PATH, even if a command is added or a mock is missing.
// Record pct's actual argument boundaries so a split option cannot pass as one.
const program = `
  set -euo pipefail
  umask 077
  fail() { echo "$*" >&2; exit 1; }
  source ./scripts/setup-ui.sh
  source ./scripts/setup-connection.sh
  source ./scripts/setup-create.sh
  dpkg() { [[ "$*" == --print-architecture ]] && echo amd64; }
  pvesh() {
    case "$*" in
      'get /cluster/nextid'|'get /cluster/nextid --vmid 123') echo 123 ;;
      *) return 1 ;;
    esac
  }
  pvesm() {
    case "$*" in
      'status --content rootdir') echo 'local-lvm lvmthin active' ;;
      'status --content vztmpl') echo 'local dir active' ;;
      *) return 1 ;;
    esac
  }
  ip() {
    case "$*" in
      '-o link show type bridge') echo '5: vmbr0: <UP> mtu 1500' ;;
      '-o -4 addr show') echo '5: vmbr0 inet 10.2.3.22/24 scope global vmbr0' ;;
      *) echo "$*" >> unexpected; return 1 ;;
    esac
  }
  pveam() {
    case "$*" in
      'list local') if [[ $CATALOG == no ]]; then echo 'local:vztmpl/debian-13-standard_13.1-1_amd64.tar.zst'; fi ;;
      'available --section system') echo 'system debian-13-standard_13.1-1_amd64.tar.zst' ;;
      *) echo "$*" >> unexpected; return 1 ;;
    esac
  }
  pct() {
    [[ $(umask) == 0022 ]] || exit 91
    if [[ $1 == create ]]; then mkdir etc; fi
    printf '%s\\0' "$@" '' >> calls
  }
  atlas_create_lxc
  [[ $atlas_ctid == 123 && $(umask) == 0077 ]]
  : > settings
`;

function run(t, network, confirmation = 'CREATE 123', catalog = false) {
  const dir = mkdtempSync(join(tmpdir(), 'atlas ipv4-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = name => join(dir, name);
  mkdirSync(path('scripts'));
  for (const file of ['setup-ui.sh', 'setup-connection.sh', 'setup-create.sh'])
    copyFileSync(new URL('../scripts/' + file, import.meta.url), path('scripts/' + file));
  for (const bin of ['awk', 'cut', 'grep', 'mkdir', 'sed', 'sort']) symlinkSync('/usr/bin/' + bin, path(bin));
  const result = spawnSync('/bin/bash', ['-c', program], {
    cwd: dir,
    env: { PATH: dir, HOME: dir, LC_ALL: 'C', CATALOG: catalog ? 'yes' : 'no' },
    // Container ID, hostname, storage, bridge, then VLAN and IPv4 settings.
    input: ['', '', '', '', ...network, confirmation, ''].join('\n'),
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(existsSync(path('unexpected')), false, 'Unexpected host operation');
  assert.equal(existsSync(path('evaluated')), false, 'Shell syntax in user input was evaluated');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const calls = existsSync(path('calls'))
    ? readFileSync(path('calls'), 'utf8').split('\0\0').slice(0, -1).map(s => s.split('\0'))
    : [];
  if (calls.length) {
    assert.equal(statSync(path('etc')).mode & 0o777, 0o755, 'guest /etc must allow resolver access');
    assert.equal(statSync(path('settings')).mode & 0o777, 0o600, 'installer settings must stay private');
  }
  assert.match(result.stdout, /Review new CT 123/);
  assert.match(result.stderr, /CREATE 123/);
  assert.doesNotMatch(result.stderr, /command not found|No such file|syntax error/);
  return { calls, review: result.stdout.split('Review new CT 123').at(-1) };
}

function created({ calls }, network, dns) {
  assert.equal(calls.length, 2, JSON.stringify(calls));
  const [create, start] = calls;
  assert.deepEqual(create.slice(0, 3), ['create', '123', 'local:vztmpl/debian-13-standard_13.1-1_amd64.tar.zst']);
  const options = {};
  for (let i = 3; i < create.length; i += 2) {
    assert.equal(Object.hasOwn(options, create[i]), false, 'Duplicate pct option');
    options[create[i]] = create[i + 1];
  }
  assert.deepEqual(options, {
    '--unprivileged': '1', '--hostname': 'atlas', '--arch': 'amd64', '--rootfs': 'local-lvm:8',
    '--cores': '1', '--memory': '768', '--onboot': '1', '--net0': network,
    ...(dns ? { '--nameserver': dns } : {}),
  });
  assert.deepEqual(start, ['start', '123']);
}

const cidr = '10.2.3.4/24';
const gateway = '10.2.3.1';
const dns = '10.2.3.53';
const tagged = 'name=eth0,bridge=vmbr0,ip=10.2.3.4/24,gw=10.2.3.1,tag=7';

test('new LXC keeps DHCP by default and supports explicit DHCP on a VLAN', t => {
  const defaulted = run(t, ['', '']);
  assert.match(defaulted.review, /DHCP/i);
  created(defaulted, 'name=eth0,bridge=vmbr0,ip=dhcp');
  created(run(t, ['7', '1']), 'name=eth0,bridge=vmbr0,ip=dhcp,tag=7');
});

test('new LXC reviews and passes static IPv4, gateway, VLAN and DNS separately', t => {
  const result = run(t, ['7', '2', cidr, gateway, dns]);
  assert.match(result.review, /VLAN 7/);
  for (const field of [cidr, gateway, dns]) assert.ok(result.review.includes(field), result.review);
  created(result, tagged, dns);
});

test('new LXC uses the CIDR prefix to validate host and gateway across a /23', t => {
  created(run(t, ['', '2', '10.2.2.0/23', '10.2.3.255/23', '10.2.3.0/23',
    '10.2.2.0', '10.2.3.255', '10.2.4.1', '10.2.2.1', dns]),
  'name=eth0,bridge=vmbr0,ip=10.2.3.0/23,gw=10.2.2.1', dns);
});

test('new LXC permits boundary prefixes and a resolver outside the local subnet', t => {
  for (const [host, gw] of [['172.24.99.2/30', '172.24.99.1'], ['10.2.3.4/1', '10.2.3.1']]) {
    created(run(t, ['', '2', host, gw, '1.1.1.1']), 'name=eth0,bridge=vmbr0,ip=' + host + ',gw=' + gw, '1.1.1.1');
  }
});

test('static DNS cannot be the local network or broadcast address, including on a /23', t => {
  created(run(t, ['7', '2', cidr, gateway, '10.2.3.0', '10.2.3.255', dns]), tagged, dns);
  created(run(t, ['', '2', '10.2.2.5/23', gateway, '10.2.2.0', '10.2.3.255', '10.2.3.0']),
    'name=eth0,bridge=vmbr0,ip=10.2.2.5/23,gw=10.2.3.1', '10.2.3.0');
});

test('new LXC rejects the local Proxmox server address', t => {
  const result = run(t, ['7', '2', '10.2.3.22/24', cidr, gateway, dns]);
  created(result, tagged, dns);
});

const literal = '$(printf bad >evaluated)';
for (const [label, invalid, pos] of [
  ['IPv4 mode', ['9', literal], 1],
  ['static IPv4 address and prefix', [
    '', '10.2.3.4', '10.2.3.4/0', '10.2.3.4/31', '10.2.3.4/32', '10.2.3.4/33', '10.2.3.4/24/1', '10.2.300.4/24', '10.02.3.4/24',
    '203.0.113.1/24', '172.32.1.2/24', '169.254.2.3/16', '0.0.0.0/24', '127.0.0.1/8', '224.0.0.1/24', '10.2.3.0/24', '10.2.3.255/24',
    cidr + ',tag=8', literal + '/24', '10.2.3.4/' + literal,
  ], 2],
  ['gateway', [
    '', 'bad', '10.2.3.0', '10.2.3.255', '10.2.3.4', '10.2.4.1', gateway + ',tag=8', literal,
  ], 3],
  ['required DNS IPv4 address', [
    '', 'dns.example.org', '10.2.3.500', '0.0.0.0', '127.0.0.1', '10.2.3.4', '169.254.3.4', '224.0.0.1', '255.255.255.255',
    dns + ' --privileged 1', literal,
  ], 4],
]) {
  test('new LXC retries invalid ' + label + ' without changing other settings', t => {
    const answers = ['7', '2', cidr, gateway, dns];
    answers.splice(pos, 0, ...invalid);
    created(run(t, answers), tagged, dns);
  });
}

test('a typo in CREATE retries at the same review without losing network settings', t => {
  const result = run(t, ['7', '2', cidr, gateway, dns], 'yes\nCREATE 124\nCREATE 123');
  created(result, tagged, dns);
  assert.equal(result.review.match(/Try again/g).length, 2);
});

test('cancelling a static LXC at review skips template downloads, creation and startup', t => {
  for (const confirmation of ['', 'CREATE 124\nq', '  \nno', 'cancel']) {
    const result = run(t, ['7', '2', cidr, gateway, dns], confirmation, true);
    assert.deepEqual(result.calls, []);
    assert.match(result.review, /cancel/i);
  }
});

const native = readFileSync(new URL('../scripts/setup-native.sh', import.meta.url), 'utf8');
function dnsCheck(successAttempt, route, id = '123') {
  // Exercise only the preflight. This cannot invoke APT or modify a container.
  const probe = native.match(/^atlas_check_dns\(\) \{[\s\S]*?^\}/m)[0];
  const script = `
    set -euo pipefail
    status() { echo "$*"; }
    fail() { echo "$*" >&2; exit 1; }
    sleep() { :; }
    attempts=0
    timeout() {
      [[ "$*" == "4 getent ahosts registry.npmjs.org" ]] || exit 2
      (( ++attempts == SUCCESS ))
    }
    ip() { [[ "$*" == "-4 route show default" ]] || exit 2; echo "$ROUTE"; }
    ${probe}
    atlas_check_dns
    echo "Ready on attempt $attempts"
  `;
  const result = spawnSync('/bin/bash', ['-c', script], {
    env: { PATH: '/nonexistent', SUCCESS: String(successAttempt), ROUTE: route, ATLAS_INSTALL_CT: id },
    encoding: 'utf8', timeout: 1500,
  });
  return { code: result.status, output: result.stdout + result.stderr };
}

test('native LXC setup waits for first-boot DNS and proceeds once a lookup works', () => {
  const result = dnsCheck(2, 'default via 10.2.3.1');
  assert.equal(result.code, 0);
  assert.match(result.output, /Ready on attempt 2/);
});

test('missing DNS explains a missing gateway and how to retry with the same CT', () => {
  const result = dnsCheck(0, '');
  assert.equal(result.code, 1);
  assert.match(result.output, /No default IPv4 route/);
  assert.match(result.output, /pct exec 123 -- getent/);
  assert.match(result.output, /Existing LXC and reuse CT 123/);
  const standalone = dnsCheck(0, 'default via 10.2.3.1', '');
  assert.equal(standalone.code, 1);
  assert.match(standalone.output, /this LXC cannot resolve/);
  assert.doesNotMatch(standalone.output, /No default IPv4 route|pct exec/);
});

function aptAccess(blocked) {
  const probe = native.match(/^atlas_check_apt_access\(\) \{[\s\S]*?^\}/m)[0];
  return spawnSync('/bin/bash', ['-c', `
    set -euo pipefail
    status() { echo "$*"; }
    fail() { echo "$*"; exit 1; }
    getent() { [[ "$*" == "passwd _apt" ]]; }
    stat() { echo '700:0:0'; }
    runuser() {
      [[ "$1 $2 $3 $4" == "-u _apt -- test" ]] || exit 5
      [[ "$6" != "$BLOCKED" ]]
    }
    ${probe}
    atlas_check_apt_access
  `], { env: { PATH: '/nonexistent', BLOCKED: blocked }, encoding: 'utf8', timeout: 1500 });
}

test('a successful root lookup cannot hide missing _apt access to the container resolver', () => {
  assert.equal(aptAccess('').status, 0);
  const directory = aptAccess('/etc');
  assert.equal(directory.status, 1);
  assert.match(directory.stdout, /cannot enter \/etc/);
  assert.match(directory.stdout, /chmod 0755 \/etc inside the CT only/);
  const file = aptAccess('/etc/resolv.conf');
  assert.equal(file.status, 1);
  assert.match(file.stdout, /cannot read \/etc\/resolv.conf/);
  assert.doesNotMatch(file.stdout, /chmod 0755/);
});
