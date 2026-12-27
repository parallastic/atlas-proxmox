import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const root = new URL('../', import.meta.url);
let temp, server, url, ca, mode, requests;
before(async () => {
  temp = mkdtempSync(join(tmpdir(), 'atlas-setup-tls-'));
  const openssl = (...args) => execFileSync('openssl', args, { cwd: temp, stdio: 'pipe' });
  openssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-days', '2', '-keyout', 'ca.key', '-out', 'ca.pem', '-subj', '/CN=Test CA',
    '-addext', 'basicConstraints=critical,CA:TRUE');
  ca = join(temp, 'ca.pem');
  openssl('req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', 'test.key', '-out', 'server.csr', '-subj', '/CN=localhost');
  writeFileSync(join(temp, 'ext'), 'subjectAltName=DNS:localhost\nbasicConstraints=CA:FALSE\n');
  openssl('x509', '-req', '-in', 'server.csr', '-days', '1', '-CA', 'ca.pem', '-CAkey', 'ca.key',
    '-CAcreateserial', '-extfile', 'ext', '-out', 'test.pem');
  const read = name => readFileSync(join(temp, name));
  server = createServer({ key: read('test.key'), cert: read('test.pem') }, (req, res) => {
    requests++;
    assert.equal(req.url, '/api2/json/version');
    assert.equal(req.method, 'GET');
    assert.equal(req.headers.authorization, undefined);
    assert.equal(req.headers.cookie, undefined);
    if (mode === 'challenge') res.writeHead(401, 'No ticket', { server: 'pve-api-daemon/3.0' });
    if (mode === 'redirect') res.writeHead(302, { location: url + '/unexpected' });
    res.end(mode === 'version' ? '{"data":{"version":"9.0"}}' : '<html>Unrelated application</html>');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  url = 'https://localhost:' + server.address().port;
});
after(() => {
  server?.close();
  if (temp) rmSync(temp, { recursive: true, force: true });
});

// Exercise the menu with deterministic terminal input. No Docker, pct or
// service management programs are invoked, even on the successful path.
function checkout() {
  const dir = mkdtempSync(join(temp, 'checkout-'));
  const file = name => join(dir, name);
  mkdirSync(file('scripts'));
  for (const name of ['setup.sh', 'scripts/setup-connection.sh', 'scripts/setup-ui.sh',
    'Dockerfile', '.env.example', 'compose.yaml', 'package.json'])
    copyFileSync(new URL(name, root), file(name));
  writeFileSync(file('scripts/setup-proxmox.sh'), 'atlas_environment() { echo linux; }\n');
  writeFileSync(file('scripts/setup-ui.sh'), '\natlas_tty=yes\n', { flag: 'a' });
  writeFileSync(file('docker'), '#!/bin/sh\nexit 17\n', { mode: 0o700 });
  async function run(input) {
    const result = exec('/bin/sh', ['setup.sh'], {
      cwd: dir, env: { PATH: dir + ':/usr/bin:/bin', HOME: dir, LC_ALL: 'C' }, timeout: 10_000,
    });
    result.child.stdin.end([...input, ''].join('\n'));
    const { stdout, stderr } = await result;
    assert.deepEqual(readdirSync(dir).filter(n => n.startsWith('.atlas-setup.')), []);
    return stdout + stderr;
  }
  return { file, run };
}

const inputs = ['', '', '', 'atlas.example.invalid'];
const wrongIP = () => url.replace('localhost', '127.0.0.1');

test('sh setup.sh guides address and CA corrections before publishing settings', async () => {
  mode = 'version';
  requests = 0;
  const { file, run } = checkout();
  const output = await run([
    '', '', '', 'https://localhost:8006', 'atlas.example.invalid',
    'https://user@localhost:8006', 'https://localhost:99999', 'localhost:8006/api', wrongIP(),
    '', 'missing-public-ca.pem', join(temp, 'test.pem'), ca, 'a', url, '2',
  ]);
  assert.match(output, /Port 8006 normally belongs to Proxmox/);
  assert.match(output, /Cannot read that PEM/);
  assert.match(output, /issuing CA certificate/);
  assert.match(output, /subjectAltName/);
  assert.match(output, /Proxmox API responded/);
  assert.equal(requests, 1);
  const saved = readFileSync(file('.env'), 'utf8').split('\n');
  assert.ok(saved.includes('PVE_URL=' + url));
  assert.ok(saved.includes('PUBLIC_ORIGIN=https://atlas.example.invalid'));
  assert.ok(saved.includes('PVE_CA_FILE=./certs/pve-root-ca.pem'));
});

test('system trust rejects a private issuer and a trusted PVE login challenge is sufficient', async () => {
  mode = 'challenge';
  requests = 0;
  const { run } = checkout();
  const output = await run([...inputs, url, '', 'system', 'c', ca, '2']);
  assert.match(output, /could not be verified/);
  assert.match(output, /Proxmox requires sign-in/);
  assert.equal(requests, 1);
});

test('unrelated HTTPS endpoints and redirects leave the checkout unconfigured', async () => {
  for (mode of ['other', 'redirect']) {
    requests = 0;
    const { file, run } = checkout();
    const output = await run([...inputs, url, '', ca, 'q']);
    assert.match(output, /without a Proxmox version/);
    assert.doesNotMatch(output, /Unrelated application/);
    assert.equal(requests, 1);
    assert.equal(existsSync(file('.env')), false);
    assert.equal(existsSync(file('certs')), false);
  }
});

test('native Node check verifies issuer, server name, endpoint and PVE responses', async () => {
  const check = (endpoint, certificate) => exec(process.execPath,
    ['scripts/setup-check.mjs', endpoint, certificate], { cwd: root, env: {}, timeout: 10_000 });
  requests = 0;
  mode = 'version';
  await check(url, ca);
  await assert.rejects(check(wrongIP(), ca), /DNS name or IP/);
  await assert.rejects(check(url, ''), /could not verify/);
  await assert.rejects(check(url + '/any', ca), /could not verify/);
  assert.equal(requests, 1);
  mode = 'challenge';
  await check(url, ca);
  for (mode of ['other', 'redirect']) await assert.rejects(check(url, ca), /could not verify/);
  assert.equal(requests, 4);
});

test('review shortcuts opt into power or firewall independently and stay in sync with the full menu', async () => {
  mode = 'version';
  for (const [toggles, power, firewall] of [
    [[], 0, 0],
    [['P'], 1, 0],
    [['f'], 0, 1],
    [['p', 'F'], 1, 1],
    [['P', 'f', '4', '3', '11', ''], 0, 0],
  ]) {
    const { run, file } = checkout();
    const output = await run([...inputs, url, '', ca, ...toggles, '2']);
    assert.match(output, /\[P\] +VM and LXC power +OFF/);
    assert.match(output, /\[F\] +Firewall editing +OFF/);
    if (firewall) assert.match(output, /firewall changes can block access/);
    const saved = readFileSync(file('.env'), 'utf8').split('\n');
    assert.ok(saved.includes('ENABLE_POWER=' + power));
    assert.ok(saved.includes('ENABLE_FIREWALL_ADMIN=' + firewall));
    assert.ok(saved.includes('ENABLE_NODE_RESTART=0'));
    assert.ok(saved.includes('ENABLE_NETWORK_ADMIN=0'));
    assert.ok(saved.includes('ENABLE_USER_ADMIN=0'));
  }
  const { run, file } = checkout();
  await run([...inputs, url, '', ca, 'P', 'F', 'q']);
  assert.equal(existsSync(file('.env')), false);
});

test('Browse VM needs explicit guest privilege consent on fresh setup and stays separate from node power', async () => {
  mode = 'version';
  for (const [consent, enabled] of [['', '0'], ['y', '1']]) {
    const { run, file } = checkout();
    const output = await run([...inputs, url, '', ca, '4', '16', '17', consent, '', '2']);
    assert.match(output, /\[17\] +OFF +Browse VM/);
    assert.match(output, /permanently delete guest files/);
    assert.match(output, /root or SYSTEM/);
    assert.match(output, /Node reboot stays off during installation/);
    const saved = readFileSync(file('.env'), 'utf8').split('\n');
    assert.ok(saved.includes('ENABLE_VM_EXPLORER=' + enabled));
    for (const key of ['ENABLE_NODE_RESTART', 'ENABLE_POWER', 'ENABLE_AGENT_FILES', 'ENABLE_UPLOAD'])
      assert.ok(saved.includes(key + '=0'));
  }
});
