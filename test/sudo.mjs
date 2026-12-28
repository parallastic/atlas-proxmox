import { testHostKey } from './ssh-host-key.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import ssh2 from 'ssh2';
import { SFTP } from 'ssh2/lib/protocol/SFTP.js';
import { createServer } from 'node:https';
import { execFileSync } from 'node:child_process';
import { createAuthority } from '../src/authority.mjs';
import { createAtlas } from '../server.mjs';
import { createFiles } from '../src/sftp.mjs';
import { volumeCommand } from '../src/operations.mjs';
import { updateCommand } from '../src/updates.mjs';

class Problem extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
function check(ok, status = 400, message = 'Invalid request.') {
  if (!ok) throw new Problem(status, message);
}

// This host only speaks the SSH wire protocol on loopback. It never executes
// commands, reads user credentials or opens the system's SFTP server.
const helper = '/usr/bin/sudo -n -- /usr/local/libexec/atlas-host ';
// createFiles receives server-side session records from Atlas. HTTP tests
// below also exercise the full login and role assignment path.
const normal = { username: 'operator@pam', hostAccess: true, sudoEnabled: true };
const ownerSession = () => ({ ...normal, username: 'owner@pam', atlasOwner: true });
const host = { vmid: 'node:pve' };
const lxc = { vmid: 'lxc:101' };
const machine = { node: 'pve', type: 'lxc', vmid: 101 };
function serve(sftp, cwd) {
  sftp.on('error', () => {});
  sftp.on('REALPATH', (id, path) =>
    sftp.name(id, [{ filename: path === '.' ? cwd : path, longname: '', attrs: { mode: 0o40755 } }]),
  );
  sftp.on('OPENDIR', (id) => sftp.handle(id, Buffer.from('test')));
  sftp.on('READDIR', (id) => sftp.status(id, 1));
  sftp.on('CLOSE', (id) => sftp.status(id, 0));
  sftp.on('MKDIR', (id) => sftp.status(id, 0));
}
function bridge(channel) {
  const protocol = {
    _remoteIdentRaw: 'SSH-2.0-Test',
    channelData: (_, data) => channel.write(data),
    channelClose: () => channel.close(),
  };
  const outgoing = { state: 'open', id: 0, window: Number.MAX_SAFE_INTEGER, packetSize: 32768 };
  const sftp = new SFTP({ _protocol: protocol }, { type: 'session', incoming: {}, outgoing }, { server: true });
  serve(sftp, '/');
  channel.on('data', (b) => sftp.push(b));
  channel.once('end', () => sftp.push(null));
}
const packages = {
  metadata: Math.floor(Date.now() / 1000),
  packages: [],
  packageCount: 0,
  partial: false,
  history: [],
  historyCount: 0,
  historyTruncated: false,
  historyAvailable: true,
  inventory: [['test:all', '1.0']],
  installedCount: 1,
  issues: [],
  issueCount: 0,
};
async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-local-user-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pair = testHostKey();
  const hostKey =
    'SHA256:' +
    createHash('sha256')
      .update(Buffer.from(pair.public.trim().split(/\s+/)[1], 'base64'))
      .digest('base64')
      .replace(/=+$/, '');
  const peers = new Set();
  const gate = {
    host: true,
    admin: true,
    vm: true,
    deny: false,
    mapping: { write: [101, 102], readOnly: [103], pythonReadOnly: [104] },
  };
  const auth = [],
    commands = [],
    reads = [];
  const server = new ssh2.Server({ hostKeys: [pair.private] }, (client) => {
    let name;
    client.setNoDelay(true);
    peers.add(client);
    client.on('close', () => peers.delete(client));
    client.on('error', () => {});
    client.on('authentication', (ctx) => {
      name = ctx.username;
      auth.push(name);
      if (
        ctx.method === 'password' &&
        ['operator', 'owner', 'root'].includes(name) &&
        ctx.password === name + '-sample'
      )
        ctx.accept();
      else ctx.reject();
    });
    client.on('ready', () =>
      client.on('session', (accept) => {
        const session = accept();
        session.on('sftp', (open) => serve(open(), '/home/' + name));
        session.on('exec', (open, reject, { command }) => {
          commands.push(command);
          const ch = open();
          ch.on('error', () => {});
          const reply = (value, status = 0) => {
            if (status) ch.stderr.write('private failure');
            ch.write(typeof value === 'string' ? value : JSON.stringify(value));
            ch.exit(status);
            ch.end();
          };
          if (command === updateCommand({})) return reply(packages);
          if (command.startsWith('LC_ALL=C /usr/bin/lsblk '))
            return reply({ blockdevices: [{ name: 'example' }] });
          if (command.startsWith('/usr/sbin/pct exec ') && name === 'root') return bridge(ch);
          if (!command.startsWith(helper) || gate.deny) return reply('', 1);
          const action = command.slice(helper.length);
          if (action === 'check') return reply({ ok: true, owner: name === 'owner', ...gate.mapping });
          if (/^files(-ro)? \d+$/.test(action) || action === 'host-files') return bridge(ch);
          if (action === 'lvs') return reply({ report: [{ lv: [{ lv_name: 'example' }] }] });
          if (action === 'services 101') return reply([{ unit: 'example.service', sub: 'running' }]);
          if (action === 'errors 101')
            return reply({ PRIORITY: '3', MESSAGE: 'test error', __REALTIME_TIMESTAMP: '1000000' });
          if (action === 'updates 101') return reply(packages);
          if (['read 104', 'scan 101', 'scan-watch 101', 'volume'].includes(action)) {
            const chunks = [];
            ch.on('data', (b) => chunks.push(b));
            ch.once('end', () => {
              reads.push(Buffer.concat(chunks).toString());
              if (action === 'volume') return reply({ ok: true });
              reply(action === 'read 104' ? { cwd: '/' } : ['F', '', '4096\t.', ''].join('\0'));
            });
            return;
          }
          reply('', 1);
        });
      }),
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const p of peers) p.end();
    server.close();
  });
  const target = {
    host: '127.0.0.1',
    port: server.address().port,
    hostKey,
    containers: [101, 102, 103, 105],
    pythonReadOnly: [104],
  };
  const file = join(dir, 'map.json');
  const map = (changes = {}) => writeFileSync(file, JSON.stringify({ 'node:pve': { ...target, ...changes } }));
  map();
  const env = {
    SFTP_TARGETS_FILE: file,
    FILE_SESSION_NODE: 'pve',
    PROTECTED_IDS: '102,104',
    ATLAS_SUDO_USERS: 'operator@pam,owner@pam',
    ATLAS_OWNERS: 'owner@pam',
  };
  async function pve(path) {
    if (path === '/cluster/resources?type=vm')
      return [101, 102, 103, 104, 105].map((vmid) => ({ vmid, node: 'pve', type: 'lxc', status: 'running' }));
    if (path === '/cluster/resources') return [{ node: 'pve', type: 'node', status: 'online' }];
    if (path.startsWith('/access/permissions?path=')) {
      const acl = decodeURIComponent(path.split('=')[1]);
      if (acl === '/')
        return {
          '/': gate.admin ? { 'Sys.Console': 1, 'Sys.Modify': 1, 'Permissions.Modify': 1, 'VM.Console': 1 } : {},
        };
      if (acl === '/nodes/pve') return { [acl]: gate.host ? { 'Sys.Console': 0 } : {} };
      if (acl.startsWith('/vms/')) return { [acl]: gate.vm ? { 'VM.Console': 1 } : {} };
    }
    throw Error('Unexpected API call: ' + path);
  }
  const make = () =>
    createFiles({ base: 'https://127.0.0.1:8006', env, Problem, check, pve, isActive: (s) => !!s && !s.expired });
  const api = make(),
    user = { ...normal };
  const call = (op, body = {}, session = user) => api.handle(session, '/api/sftp/' + op, { ...body });
  return { auth, commands, gate, api, make, map, user, call, reads, pve, env, dir };
}

test('named SSH sessions require an approved PAM identity, a pinned host and Sys.Console', async (t) => {
  const { api, auth, gate, make, map, user, call } = await fixture(t);
  for (const username of ['unknown@pam', 'operator@pve', 'operator@other', 'owner@pve']) {
    const other = { username };
    assert.equal(await api.signIn(other, 'operator-sample'), false);
    await assert.rejects(call('connect', host, other), { status: 403 });
  }
  assert.equal(await api.signIn({ ...user, expired: true }, 'operator-sample'), false);
  assert.equal(await api.signIn(user, 'PVE:operator@pam:ticket'), false);
  gate.host = false;
  assert.equal(await api.signIn(user, 'operator-sample'), false);
  gate.host = true;
  map({ hostKey: 'SHA256:' + 'A'.repeat(43) });
  assert.equal(await make().signIn(user, 'operator-sample'), false);
  assert.deepEqual(auth, []);
  map();
  assert.equal(await api.signIn(user, 'invalid-sample'), false);
  assert.deepEqual(auth, ['operator']);
});

test('normal host access stays unprivileged and only fixed LXC commands invoke sudo', async (t) => {
  const { api, auth, commands, user, call, reads } = await fixture(t);
  assert.equal(await api.signIn(user, 'operator-sample'), true);
  assert.deepEqual(await call('connect', host), { cwd: '/home/operator' });
  assert.equal((await api.packageUpdates(user, { node: 'pve', type: 'node' })).installedCount, 1);
  assert.deepEqual(commands, [updateCommand({})]);
  assert.deepEqual(await call('connect', lxc), { cwd: '/' });
  assert.ok(commands.includes(helper + 'files 101'));
  assert.deepEqual(
    (await api.runningServices(user, 'pve', 101)).services.map((r) => r.name),
    ['example.service'],
  );
  assert.equal((await api.containerErrors(user, 'pve', 101))[0].message, 'test error');
  assert.equal((await api.packageUpdates(user, machine)).verified, true);
  const path = '/home/project folder';
  assert.equal((await api.diskUsage(user, { ...machine, path })).total, 4096);
  let watched;
  for (let i = 0; i < 10; i++) {
    watched = await api.diskUsage(user, { ...machine, path, watch: true });
    if (!watched.running) break;
  }
  assert.equal(watched.total, 4096);
  assert.equal(reads.length, 2);
  assert.ok(reads.every((input) => input === '0\nhome\nproject folder\n\n'));
  for (const action of ['services', 'errors', 'updates', 'scan', 'scan-watch'])
    assert.ok(commands.includes(helper + action + ' 101'), action);
  assert.deepEqual(await call('connect', { vmid: 'lxc:104' }), { cwd: '/' });
  assert.ok(commands.includes(helper + 'read 104'));
  assert.deepEqual(JSON.parse(reads.at(-1)), { action: 'connect', path: '/' });
  assert.ok(commands.every((c) => !c.includes('project folder') && !c.includes('operator-sample')));
  assert.deepEqual(auth, ['operator']);
});

test('storage uses direct lsblk, scoped LVM queries and a separate owner-only volume probe', async (t) => {
  const { api, user, commands, reads } = await fixture(t);
  const owner = ownerSession();
  assert.equal(await api.signIn(user, 'operator-sample'), true);
  assert.equal(await api.signIn(owner, 'owner-sample'), true);
  assert.deepEqual(await api.storageFacts(owner, 'pve'), {
    blocks: [{ name: 'example' }],
    volumes: [{ lv_name: 'example' }],
  });
  assert.ok(commands.some((c) => c.startsWith('LC_ALL=C /usr/bin/lsblk ')));
  assert.ok(commands.includes(helper + 'lvs'));
  const path = '/mnt/example';
  const probe = volumeCommand(path, null);
  await assert.rejects(api.runStorageProbe(user, 'pve', probe), { status: 403 });
  assert.ok(!commands.includes(helper + 'volume'));
  assert.deepEqual(await api.runStorageProbe(owner, 'pve', probe), { ok: true });
  assert.equal(commands.at(-1), helper + 'volume');
  assert.deepEqual(JSON.parse(Buffer.from(reads.at(-1), 'base64').toString()), {
    path,
    change: null,
    expectedMount: null,
  });
});

test('effective LXC write access is the intersection of the host policy and Atlas policy', async (t) => {
  const { api, user, call, commands } = await fixture(t);
  assert.equal(await api.signIn(user, 'operator-sample'), true);
  const node = (await call('targets')).hosts[0];
  assert.deepEqual(node.containers, [101, 102, 103, 104]);
  assert.deepEqual([...node.readOnly].sort(), [102, 103, 104]);
  for (const id of [102, 103]) {
    const vmid = 'lxc:' + id;
    await call('connect', { vmid });
    assert.ok(commands.includes(helper + 'files-ro ' + id));
    await assert.rejects(call('mkdir', { vmid, path: '/example' }), { status: 403 });
  }
  await assert.rejects(call('connect', { vmid: 'lxc:105' }), { status: 403 });
  assert.ok(!commands.some((c) => c.endsWith(' 105')));
  await assert.rejects(call('connect', { ...lxc, username: 'root', password: 'root-sample' }), (e) =>
    [400, 403].includes(e.status),
  );
});

test('service IDs reserve direct and bridged files, services and diagnostics despite helper write grants', async (t) => {
  const { env, commands, make, user, gate } = await fixture(t);
  const map = JSON.parse(readFileSync(env.SFTP_TARGETS_FILE, 'utf8'));
  const { host, port, hostKey } = map['node:pve'];
  map[101] = { host, port, hostKey };
  map['node:pve'].writableProtected = [102];
  writeFileSync(env.SFTP_TARGETS_FILE, JSON.stringify(map));
  env.ATLAS_SERVICE_IDS = '101, 102,104';
  const api = make();
  const call = (session, op, body = {}) => api.handle(session, '/api/sftp/' + op, { ...body });
  assert.equal(await api.signIn(user, 'operator-sample'), true);
  assert.deepEqual(await call(user, 'targets'), {
    ids: [],
    hosts: [{ node: 'pve', session: true, containers: [103], readOnly: [103], helperReadOnly: [103] }],
  });
  for (const vmid of [101, '101', 'lxc:101', 'lxc:102', 'lxc:104']) {
    await assert.rejects(call(user, 'connect', { vmid }), { status: 403 });
    await assert.rejects(call(user, 'mkdir', { vmid, path: '/test' }), { status: 403 });
  }
  await assert.rejects(api.extraShell(user, 'pve', 101, true), { status: 403 });
  await assert.rejects(api.diskUsage(user, { ...machine, path: '/' }), { status: 403 });
  await assert.rejects(api.packageUpdates(user, machine), { status: 403 });
  assert.match((await api.runningServices(user, 'pve', 101)).reason, /Owner access/);
  assert.equal(await api.containerErrors(user, 'pve', 101), null);
  assert.deepEqual(commands, [helper + 'check']);
  const owner = ownerSession();
  assert.equal(await api.signIn(owner, 'owner-sample'), true);
  assert.deepEqual((await call(owner, 'targets')).ids, [101]);
  assert.deepEqual(await call(owner, 'connect', lxc), { cwd: '/' });
  assert.ok(commands.includes(helper + 'files 101'));
  const root = { username: 'root@pam' };
  assert.equal(await api.signIn(root, 'root-sample'), true);
  assert.deepEqual(await call(root, 'connect', lxc), { cwd: '/' });
  gate.mapping.owner = false;
  const missingGrant = ownerSession();
  assert.equal(await api.signIn(missingGrant, 'owner-sample'), true);
  await assert.rejects(call(missingGrant, 'connect', lxc), { status: 403 });
});

test('PVE rights loss invalidates active LXC and host channels without a root retry', async (t) => {
  const { api, auth, gate, user, call, commands } = await fixture(t);
  assert.equal(await api.signIn(user, 'operator-sample'), true);
  await call('connect', lxc);
  const path = '/example';
  gate.vm = false;
  const n = commands.length;
  await assert.rejects(call('mkdir', { ...lxc, path }), { status: 403 });
  await assert.rejects(api.packageUpdates(user, machine), { status: 403 });
  assert.match((await api.runningServices(user, 'pve', 101)).reason, /VM\.Console/);
  assert.equal(commands.length, n);
  gate.vm = true;
  await assert.rejects(call('mkdir', { ...lxc, path }), { status: 409 });
  await call('connect', host);
  gate.host = false;
  await assert.rejects(call('mkdir', { ...host, path }), { status: 403 });
  assert.deepEqual(auth, ['operator']);
  user.expired = true;
  api.prune();
  await assert.rejects(call('connect', host), { status: 401 });
});

test('sudo rejection cannot open container files, expose stderr, or switch to root', async (t) => {
  const { api, auth, gate, user, call, commands } = await fixture(t);
  assert.equal(await api.signIn(user, 'operator-sample'), true);
  gate.deny = true;
  await assert.rejects(
    call('connect', lxc),
    (e) => [403, 502].includes(e.status) && !e.message.includes('private failure'),
  );
  assert.deepEqual(auth, ['operator']);
  assert.ok(commands.every((c) => c.startsWith(helper)));
  assert.deepEqual(await call('connect', host), { cwd: '/home/operator' });
});

test('untrusted, ambiguous or denied helper responses leave the ordinary SSH session usable', async (t) => {
  const { api, gate, user, call, commands } = await fixture(t);
  assert.equal(await api.signIn(user, 'operator-sample'), true);
  for (const invalid of [{ ok: false }, { write: ['101'] }, { readOnly: [101] }, { owner: 'yes' }]) {
    gate.mapping = { write: [101], readOnly: [], pythonReadOnly: [], ...invalid };
    await assert.rejects(call('connect', lxc), { status: 403 });
    assert.deepEqual(await call('connect', host), { cwd: '/home/operator' });
  }
  assert.deepEqual(commands, Array(4).fill(helper + 'check'));
  gate.mapping = { write: [101], readOnly: [], pythonReadOnly: [] };
  assert.deepEqual(await call('connect', lxc), { cwd: '/' });
  gate.deny = true;
  await assert.rejects(
    call('connect', lxc),
    (e) => [403, 502].includes(e.status) && !e.message.includes('private failure'),
  );
});

test('root still uses direct pct, while a named owner gets an independent SSH session', async (t) => {
  const { api, auth, call, commands } = await fixture(t);
  const owner = ownerSession(),
    root = { username: 'root@pam' };
  assert.equal(await api.signIn(root, 'root-sample'), true);
  await call('connect', lxc, root);
  assert.deepEqual(commands, ['/usr/sbin/pct exec 101 -- /usr/lib/openssh/sftp-server -d /']);
  assert.equal(await api.signIn(owner, 'owner-sample'), true);
  await call('connect', lxc, owner);
  assert.deepEqual(auth, ['root', 'owner']);
  assert.ok(commands.includes(helper + 'files 101'));
});

test('host escalation needs an explicit request and owner approval on both systems', async (t) => {
  const { api, call, user, gate, commands } = await fixture(t);
  const elevated = { ...host, elevated: true };
  assert.equal(await api.signIn(user, 'operator-sample'), true);
  await assert.rejects(call('connect', elevated), (e) => [400, 403].includes(e.status));
  const denied = ownerSession();
  gate.mapping.owner = false;
  assert.equal(await api.signIn(denied, 'owner-sample'), true);
  await assert.rejects(call('connect', elevated, denied), { status: 403 });
  assert.ok(!commands.includes(helper + 'host-files'));
  gate.mapping.owner = true;
  const owner = ownerSession();
  assert.equal(await api.signIn(owner, 'owner-sample'), true);
  assert.deepEqual(await call('connect', host, owner), { cwd: '/home/owner' });
  assert.ok(!commands.includes(helper + 'host-files'));
  assert.deepEqual(await call('connect', elevated, owner), { cwd: '/' });
  assert.equal(commands.at(-1), helper + 'host-files');
  const elevatedList = { ...elevated, path: '/' };
  assert.deepEqual(await call('list', elevatedList, owner), { cwd: '/', entries: [] });
  await assert.rejects(call('list', { ...host, path: '/' }, owner), { status: 409 });
  await assert.rejects(call('mkdir', { ...host, path: '/must-not-run' }, owner), { status: 409 });
  assert.deepEqual(await call('connect', host, owner), { cwd: '/home/owner' });
  await assert.rejects(call('list', elevatedList, owner), { status: 409 });
  assert.equal(commands.filter((c) => c === helper + 'host-files').length, 1);
});

// Test the HTTP login path too. The only external process is OpenSSL, for
// a disposable TLS identity. The HTTPS API and SSH host both use loopback.
async function gateway(t, settings = {}) {
  const { auth, commands, pve, env, dir, gate } = await fixture(t);
  async function listen(server) {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => {
      server.close();
      server.closeAllConnections();
    });
    return '127.0.0.1:' + server.address().port;
  }
  const key = join(dir, 'key.pem'),
    cert = join(dir, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-new',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:P-256',
      '-x509',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
      '-keyout',
      key,
      '-out',
      cert,
    ],
    { stdio: 'ignore' },
  );
  const upstream = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, async (req, res) => {
    function send(data, status = 200) {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data }));
    }
    const path = req.url.slice('/api2/json'.length);
    if (path === '/access/ticket') {
      let raw = '';
      for await (const part of req) raw += part;
      const { username, password, 'tfa-challenge': challenge } = Object.fromEntries(new URLSearchParams(raw));
      const pending = 'PVE:!tfa!example:00000000::pending';
      if (password === username.split('@')[0] + '-sample') return send({ ticket: pending, NeedTFA: 1, username });
      if (challenge === pending && password === 'totp:123456')
        return send({ username, ticket: 'PVE:' + username + ':00000000::sample', CSRFPreventionToken: 'test' });
      return send(null, 401);
    }
    if (!req.headers.cookie) return send(null, 401);
    try {
      return send(await pve(path));
    } catch {
      return send(null, 404);
    }
  });
  const origin = 'https://atlas.example.test';
  const endpoint =
    'http://' +
    (await listen(
      createAtlas({
        ...env,
        ...settings,
        ATLAS_ACCESS_POLICY: join(dir, 'policy.json'),
        PVE_CA_FILE: cert,
        PVE_URL: 'https://' + (await listen(upstream)),
        PUBLIC_ORIGIN: origin,
      }),
    ));
  async function request(path, body, cookie, status = 200) {
    const res = await fetch(endpoint + '/api/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { Origin: origin, 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json();
    assert.equal(res.status, status, path + ': ' + JSON.stringify(data));
    return { cookie: res.headers.get('set-cookie')?.split(';')[0], data };
  }
  const login = async (username) =>
    (await request('login', { username, password: username.split('@')[0] + '-sample', otp: '123456' })).cookie;
  return { request, auth, commands, login, gate, dir };
}

test('service machine policy checks dedicated console, task, management and recovery APIs', async (t) => {
  const { request, login, gate } = await gateway(t, {
    ATLAS_SERVICE_IDS: '101',
    ENABLE_POWER: '1',
    ENABLE_SNAPSHOT: '1',
  });
  const operator = await login('operator@pam');
  const owner = await login('owner@pam');
  const root = await login('root@pam');
  const config = (await request('config', null, operator)).data;
  assert.deepEqual(config.consoleBlockedIds, [101]);
  assert.ok(config.protectedIds.includes(101));
  for (const cookie of [owner, root]) {
    const config = (await request('config', null, cookie)).data;
    assert.deepEqual(config.consoleBlockedIds, []);
    assert.ok(!config.protectedIds.includes(101));
    assert.deepEqual((await request('sftp/connect', lxc, cookie)).data, { cwd: '/' });
  }
  const upid = 'UPID:pve:01:AB:11:vzstart:101:operator@pam:';
  for (const [api, body] of [
    ['terminal', { ...machine, vmid: '101' }],
    ['console', machine],
    ['sftp/connect', lxc],
    ['manage/tasklog', { node: 'pve', upid, start: 0 }],
    ['manage/inspect', machine],
    ['services', { node: 'pve', vmid: 101 }],
    ['power', { ...machine, action: 'start' }],
    ['errors', machine],
    ['recovery', { ...machine, action: 'review', kind: 'snapshot' }],
  ]) {
    const result = await request(api, body, operator, 403);
    assert.match(JSON.stringify(result.data), /runs Atlas/);
  }
  gate.admin = false;
  const demoted = await login('owner@pam');
  await request('sftp/connect', lxc, demoted, 403);
});

test('service ID parsing rejects ambiguous values and leaves non-service machines alone', () => {
  for (const value of ['0101', '-1', '101, 101', '120,', '2e3', 'unknown', '1000000000']) {
    assert.throws(() => createAuthority({ ATLAS_SERVICE_IDS: value }, check), /ATLAS_SERVICE_IDS/);
  }
  const policy = createAuthority({ ATLAS_SERVICE_IDS: '101,102' }, check);
  assert.equal(policy.canTarget(normal, 103), true);
  assert.equal(policy.canTarget(normal, '101'), false);
  assert.equal(policy.canTarget({ ...normal, atlasOwner: true }, 102), false);
  assert.equal(policy.canTarget({ username: 'root@pam' }, 102), true);
});

test('MFA completion, per-session owner state and SSH identity agree across the HTTP gateway', async (t) => {
  const { auth, commands, request, login, gate } = await gateway(t);
  const username = 'owner@pam',
    password = 'owner-sample';
  const pending = await request('login', { username, password });
  assert.ok(pending.data.tfa);
  await request('sftp/targets', {}, pending.cookie, 401);
  assert.deepEqual(auth, []);
  const { cookie } = await request('login', { username, password, otp: '123456' }, pending.cookie);
  const config = (await request('config', undefined, cookie)).data;
  assert.equal(config.atlasOwner, true);
  assert.equal(config.hostAccess, true);
  assert.doesNotMatch(JSON.stringify(config), /operator@pam|owner-sample/);
  assert.equal((await request('sftp/connect', host, cookie)).data.cwd, '/home/owner');
  assert.deepEqual(commands, []);
  assert.equal((await request('sftp/connect', lxc, cookie)).data.cwd, '/');
  assert.ok(commands.includes(helper + 'files 101'));
  const other = await request('login', { username: 'owner@pve', password, otp: '123456' });
  const limited = (await request('config', undefined, other.cookie)).data;
  assert.ok(!limited.atlasOwner && !limited.hostAccess);
  await request('sftp/connect', host, other.cookie, 403);
  assert.deepEqual(auth, ['owner']);
  await request('logout', {}, cookie);
  await request('sftp/targets', {}, cookie, 401);
  gate.admin = false;
  const demoted = await login('owner@pam');
  assert.ok(!(await request('config', undefined, demoted)).data.atlasOwner);
});

test('only root controls host policy, within configured ceilings and with stale session invalidation', async (t) => {
  const { request, login, dir } = await gateway(t);
  const root = await login('root@pam'),
    owner = await login('owner@pam'),
    operator = await login('operator@pam');
  assert.equal((await request('config', undefined, root)).data.hostPolicyEnabled, true);
  await request('host-access', {}, owner, 403);
  await request('host-access', {}, operator, 403);
  await request('sftp/connect', lxc, operator);
  const load = async () => (await request('host-access', {}, root)).data;
  const before = await load();
  assert.equal(before.rows.find((r) => r.userid === 'owner@pam').canOwn, true);
  assert.equal(before.rows.find((r) => r.userid === 'operator@pam').canOwn, false);
  const { enabled, sudo, shell, revision } = before;
  const change = (mode) => ({
    enabled,
    sudo,
    shell,
    revision,
    confirm: true,
    rows: before.rows.map((r) => ({ userid: r.userid, mode: r.userid === 'operator@pam' ? mode : r.mode })),
  });
  await request('host-access', { ...change('off'), confirm: false }, root, 400);
  await request('host-access', change('owner'), root, 400);
  await request('host-access', { ...change('off'), rows: [] }, root, 400);
  await request(
    'host-access',
    { ...change('off'), rows: [...change('off').rows, { userid: 'outsider@pam', mode: 'sudo' }] },
    root,
    400,
  );
  await request('host-access', change('off'), root);
  await request('host-access', change('off'), root, 409);
  const after = await load();
  assert.notEqual(after.revision, before.revision);
  assert.equal(after.rows.find((r) => r.userid === 'operator@pam').mode, 'off');
  assert.doesNotMatch(readFileSync(join(dir, 'policy.json'), 'utf8'), /PVE:|operator-sample|owner-sample/);
  await request('sftp/targets', {}, operator, 401);
  const locked = await login('operator@pam');
  assert.ok(!(await request('config', undefined, locked)).data.hostAccess);
  await request('sftp/connect', host, locked, 403);
  await request('host-access', { ...change('login'), sudo: false, shell: false, revision: after.revision }, root);
  const fresh = await login('owner@pam');
  const ordinary = (await request('config', undefined, fresh)).data;
  assert.equal(ordinary.sudoEnabled, false);
  assert.equal(ordinary.hostAccess, true);
  assert.equal(ordinary.atlasOwner, false);
  assert.equal(ordinary.nodeShellEnabled, false);
  await request('terminal', { type: 'node', node: 'pve' }, fresh, 403);
  assert.equal((await request('sftp/connect', host, fresh)).data.cwd, '/home/owner');
  await request('sftp/connect', lxc, fresh, 403);
  await request('sftp/connect', { ...host, elevated: true }, fresh, 403);
});

test('invalid local account lists fail closed and saved policy cannot extend configured limits', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-policy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'access.json');
  const setup = (env) => createAuthority({ ATLAS_ACCESS_POLICY: path, ...env }, check);
  for (const name of ['root@pam', 'operator@pve', 'user@pam,', 'a@pam,a@pam', 'operator@pam,example'])
    assert.throws(() => setup({ ATLAS_SUDO_USERS: name }));
  assert.throws(() => setup({ ATLAS_SUDO_USERS: 'user@pam', ATLAS_OWNERS: 'owner@pam' }));
  const old = {
    enabled: true,
    sudo: true,
    shell: true,
    rows: [
      { userid: 'retired@pam', mode: 'owner' },
      { userid: 'user@pam', mode: 'owner' },
    ],
  };
  writeFileSync(path, JSON.stringify(old));
  const policy = setup({ ATLAS_SUDO_USERS: 'user@pam,newuser@pam', ENABLE_NODE_SHELL: '0' });
  assert.equal(policy.shell, false);
  for (const name of ['retired@pam', 'user@pam', 'newuser@pam']) assert.equal(policy.role(name), 'off');
  assert.equal(policy.role('root@pam'), 'root');
});
