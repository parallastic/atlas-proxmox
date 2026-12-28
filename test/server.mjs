import { testHostKey } from './ssh-host-key.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import ssh2 from 'ssh2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:https';
import { createAtlas } from '../server.mjs';

const origin = 'https://atlas.example.test';
const credentials = { username: 'operator@pve', password: 'sample-for-tests' };
const token = (user) => 'PVE:' + user + ':00000000::sample';
const login = (user) => ({ username: user, ticket: token(user), CSRFPreventionToken: 'sample-csrf' });
const challenge = 'PVE:!tfa!sample:00000000::pending';

async function listen(server, t) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return '127.0.0.1:' + server.address().port;
}

function localImports(body, url) {
  const imports = body.matchAll(/(?:import\s*\(?|from)\s*['"](\.{1,2}\/[^'"\n]+\.js)['"]/g);
  return Array.from(imports, ([, path]) => new URL(path, url));
}

test('the sign-in page serves its styles and complete local module graph before authentication', async (t) => {
  const server = createAtlas({ PVE_URL: 'https://pve.example.test', PUBLIC_ORIGIN: origin });
  const root = 'http://' + (await listen(server, t));
  const page = await fetch(root);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /^text\/html\b/);
  assert.match(page.headers.get('cache-control'), /no-store/);
  const html = await page.text();
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
  const prefix = '/assets/login/';
  assert.ok(!html.includes(version) && !html.includes('data-atlas-version'));
  const current = await fetch(root + '/assets/' + version + '/app.js', { redirect: 'manual' });
  assert.equal(current.status, 307);
  assert.equal(current.headers.get('location'), prefix + 'app.js');
  assert.ok(html.includes(`src="${prefix}app.js"`));
  assert.equal(await (await fetch(root + '/index.html?atlasRefresh=test')).text(), html);
  const assets = html.matchAll(/<(?:link|script)\b[^>]*?\b(?:href|src)=['"]([^'"]+)['"]/g);
  const pending = Array.from(assets, ([, path]) => new URL(path, root));
  const visited = new Set();
  const types = { js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml' };
  while (pending.length) {
    const url = pending.pop();
    assert.equal(url.origin, root, 'UI resources must be local');
    assert.ok(url.pathname.startsWith(prefix), 'unversioned asset: ' + url.pathname);
    if (visited.has(url.pathname)) continue;
    visited.add(url.pathname);
    const response = await fetch(url);
    assert.equal(response.status, 200, url.pathname);
    assert.equal(response.redirected, false, url.pathname);
    assert.match(response.headers.get('cache-control'), /no-store/);
    const extension = url.pathname.split('.').at(-1);
    assert.equal(response.headers.get('content-type')?.split(';')[0], types[extension], url.pathname);
    const body = await response.text();
    assert.ok(body.trim(), 'empty ' + url.pathname);
    if (extension === 'js') pending.push(...localImports(body, url));
  }
  // Guard against dropping an entry point as well as missing server allowlist entries.
  const required = [
    'page-help.js', 'archive.js', 'tar.js', 'workspace.js', 'workspace.css', 'restart.js', 'code-editor.js',
    'app.js', 'page-refresh.js', 'nav.js', 'react.js', 'react-ui.js',
    'explorers.js', 'explorer-picker.js', 'explorers.css',
    'overview-nodes.js', 'overview-nodes.css', 'cluster.js',
    'viewport.js', 'viewport.css', 'updates-ui.js', 'package-batch.js', 'updates.css',
  ];
  for (const file of required)
    assert.ok(visited.has(prefix + file), 'not reachable from index.html: ' + file);
  const worker = await fetch(root + prefix + 'code-syntax.js');
  assert.equal(worker.status, 200);
  assert.match(worker.headers.get('content-type'), /^text\/javascript/);
  const stale = await fetch(root + '/assets/0.0.1/app.js', { redirect: 'manual' });
  assert.equal(stale.status, 307);
  assert.equal(stale.headers.get('location'), prefix + 'app.js');
  assert.match(stale.headers.get('cache-control'), /no-store/);
  for (const path of ['index.html', 'server.mjs', 'package.json', 'terminal/mono.woff2', 'api/config', '%2e%2e%2fserver.mjs'])
    assert.equal((await fetch(root + prefix + path)).status, 404, path);
  const legacy = await fetch(root + '/app.js');
  assert.equal(legacy.status, 200);
  assert.equal(await legacy.text(), await (await fetch(root + prefix + 'app.js')).text());
});

test('constrained Proxmox gateway', async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'atlas-test-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const key = join(tmp, 'test-key.pem');
  const cert = join(tmp, 'test-cert.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-new',
      '-newkey',
      'rsa:2048',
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

  const calls = [];
  let powerState = { status: 'running' };
  let powerResult = 'UPID:test';
  let deletionFixture;
  let rootMfa = false;
  let hostConsole = true;
  const upstream = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, async (req, res) => {
    let payload = '';
    for await (const part of req) payload += part;
    const body = Object.fromEntries(new URLSearchParams(payload));
    calls.push({ path: req.url, method: req.method, headers: req.headers, body });
    function send(data, code = 200) {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data }));
    }
    if (req.url === '/api2/json/access/ticket') {
      if (body['new-format'] !== '1' || req.method !== 'POST') return send(null, 400);
      if (body.username === 'mfa@pve' || (body.username === 'root@pam' && rootMfa)) {
        if (body['tfa-challenge'] === challenge && body.password === 'totp:123456')
          return send(login(body.username));
        if (body.password === credentials.password)
          return send({ ticket: challenge, username: body.username, NeedTFA: 1 });
      } else if (body.password === credentials.password) return send(login(body.username));
      return send({ message: 'private error detail' }, 401);
    }
    const user = decodeURIComponent(req.headers.cookie || '').split(':')[1];
    if (!user || user === 'expired@pve') return send(null, 401);
    if (deletionFixture) return deletionFixture(req, send);
    if (user === 'limited@pve') return send('private permission details', 403);
    if (req.url === '/api2/json/access/permissions?path=%2F' && user === 'maintainer@pam')
      return send({ '/': { 'Sys.Console': 1, 'Sys.Modify': 1, 'Permissions.Modify': 1, 'VM.Console': 1 } });
    if (req.url === '/api2/json/access/permissions?path=%2Fnodes%2Fpve')
      return send({ '/nodes/pve': user === 'root@pam' && hostConsole ? { 'Sys.Console': 1 } : {} });
    if (req.url.startsWith('/api2/json/access/permissions?path=%2Fvms%2F')) {
      const acl = decodeURIComponent(req.url.split('path=')[1]);
      return send({ [acl]: acl === '/vms/107' ? {} : { 'VM.Console': 1 } });
    }
    if (/^\/api2\/json\/nodes\/pve\/lxc\/10[5-9]\/config$/.test(req.url))
      return send({ onboot: 1, startup: 'order=2,up=30', template: Number(req.url.endsWith('/108/config')) });
    if (req.url === '/api2/json/nodes/pve/lxc/106/status/current') return send({ status: 'stopped' });
    if (req.url === '/api2/json/nodes/pve/disks/list?include-partitions=1')
      return send([{ devpath: '/dev/sda', size: 1000, type: 'ssd', serial: 'private' }]);
    if (req.url === '/api2/json/nodes/pve/disks/lvm')
      return send({ children: [{ name: 'lab', free: 10, children: [{ name: '/dev/sda2' }] }] });
    if (req.url === '/api2/json/nodes/pve/disks/lvmthin')
      return send([{ vg: 'lab', lv: 'pool', lv_size: 700, used: 85 }]);
    if (req.url === '/api2/json/nodes/pve/storage')
      return send([{ storage: 'local-lvm', active: 1, content: 'rootdir' }]);
    if (req.url === '/api2/json/storage')
      return send([{ storage: 'local-lvm', type: 'lvmthin', vgname: 'lab', thinpool: 'pool' }]);
    if (req.url === '/api2/json/nodes/pve/storage/local-lvm/content')
      return send([{ content: 'rootdir', vmid: 105, volid: 'local-lvm:vm-105-disk-0', size: 200 }]);
    if (req.url === '/api2/json/cluster/resources?type=vm')
      return send([
        {
          node: 'pve',
          type: 'lxc',
          vmid: 105,
          status: 'running',
          cpu: 0.127,
          mem: 128,
          maxmem: 256,
          name: 'private',
          tags: 'private',
        },
        { node: 'lab', type: 'qemu', vmid: 205, status: 'stopped', cpu: 0, mem: 0, maxmem: 1024, pool: 'private' },
      ]);
    if (req.url === '/api2/json/nodes/lab/lxc/105/config')
      return send({ onboot: 1, startup: 'order=0,up=15,down=90', description: 'private', net0: 'private' });
    if (req.url === '/api2/json/nodes/lab/lxc/106/config') return send({ onboot: 0, description: 'private' });
    if (req.url === '/api2/json/nodes/lab/lxc/106/status/current') return send({ status: 'stopped' });
    if (
      req.url === '/api2/json/nodes/lab/status' &&
      req.method === 'POST' &&
      req.headers.csrfpreventiontoken === 'sample-csrf'
    )
      return send(null);
    if (req.url === '/api2/json/cluster/resources')
      return send([{ type: 'lxc', vmid: 105, user }, { type: 'node', node: 'pve', status: 'online' }]);
    if (req.url === '/api2/json/cluster/tasks') return send([{ type: 'vzstart', id: '105' }]);
    if (req.url.includes('/rrddata?')) return send([{ time: 123456 }]);
    if (req.url.endsWith('/status/current')) return send(powerState);
    if (req.method === 'POST' && req.headers.csrfpreventiontoken === 'sample-csrf' && req.url.includes('/status/'))
      return send(powerResult);
    if (req.method === 'POST' && req.headers.csrfpreventiontoken === 'sample-csrf') return send('UPID:test');
    return send('private error detail', 404);
  });

  const env = {
    PVE_URL: 'https://' + (await listen(upstream, t)),
    PUBLIC_ORIGIN: origin,
    NATIVE_URL: 'https://pve.example.test',
    PVE_CA_FILE: cert,
    ENABLE_POWER: '1',
    PROTECTED_IDS: '110, 111',
  };
  async function launch(opts = {}) {
    const url = 'http://' + (await listen(createAtlas({ ...env, ...opts }), t));
    return async (path, { cookie, body, headers = {}, method = body ? 'POST' : 'GET' } = {}) => {
      const r = await fetch(url + '/api/' + path, {
        method,
        headers: {
          ...(cookie ? { Cookie: cookie } : {}),
          ...(body ? { 'Content-Type': 'application/json', Origin: origin } : {}),
          ...headers,
        },
        body: body && JSON.stringify(body),
      });
      const set = r.headers.get('set-cookie');
      return { status: r.status, data: await r.json(), headers: r.headers, cookie: set?.split(';')[0] };
    };
  }
  const api = await launch();

  await t.test('requires explicit safe origins, trusted upstream and valid protection list', async () => {
    for (const overrides of [
      { PUBLIC_ORIGIN: '' },
      { PUBLIC_ORIGIN: 'http://app.test' },
      { PVE_URL: 'http://pve.local:8006' },
      { NATIVE_URL: 'https://name:pass@example.test' },
      { PROTECTED_IDS: 'abc' },
    ]) {
      assert.throws(() => createAtlas({ ...env, ...overrides }));
    }
    const untrusted = await launch({ PVE_CA_FILE: '' });
    assert.equal((await untrusted('login', { body: credentials })).status, 502);
    assert.equal(calls.length, 0);
  });

  await t.test(
    'rejects anonymous requests, cross-origin writes, unsupported types and arbitrary routes locally',
    async () => {
      assert.equal((await api('resources')).status, 401);
      assert.equal((await api('power', { body: {} })).status, 401);
      assert.equal(
        (await api('login', { body: credentials, headers: { Origin: 'https://other.example.test' } })).status,
        403,
      );
      assert.equal(
        (await api('login', { body: credentials, headers: { 'Content-Type': 'text/plain' } })).status,
        415,
      );
      assert.equal((await api('login', { body: { ...credentials, password: 'a'.repeat(12000) } })).status, 413);
      assert.equal(calls.length, 0);
      const config = await api('config');
      assert.deepEqual(config.data, { atlas: true, fileSessionEnabled: false });
      assert.ok(config.headers.get('content-security-policy').includes("frame-ancestors 'none'"));
      assert.ok(config.headers.get('cache-control').includes('no-store'));
    },
  );

  await t.test('owner transfer limits are shared, versioned and durable without exposing owner controls', async () => {
    const policy = {
      ATLAS_FILE_POLICY: join(tmp, 'transfer-policy.json'),
      ATLAS_SUDO_USERS: 'maintainer@pam,limited@pam',
      ATLAS_OWNERS: 'maintainer@pam,limited@pam',
      UPLOAD_MAX_BYTES: '2048',
      ENABLE_UPLOAD: '1',
    };
    const read = await launch(policy);
    const login = async (api, username) => (await api('login', { body: { ...credentials, username } })).cookie;
    const request = (cookie, body, headers) => read('transfer-limits', { cookie, body, headers });
    const cookie = await login(read, 'root@pam');
    const initial = (await read('config', { cookie })).data;
    const defaults = { uploadMaxBytes: 2048, listingMaxEntries: 100000 };
    assert.deepEqual(initial.transferLimits.defaults, defaults);
    assert.equal(initial.transferLimits.enabled, true);
    const edit = { revision: initial.transferLimits.revision, uploadMaxBytes: 1, listingMaxEntries: 0 };
    assert.equal((await request(null, edit)).status, 401);
    for (const username of ['limited@pam', 'operator@pve']) {
      const other = await login(read, username);
      const { data } = await read('config', { cookie: other });
      assert.equal(data.transferLimits, undefined);
      assert.equal(data.uploadMaxBytes, defaults.uploadMaxBytes);
      assert.equal((await request(other, edit)).status, 403);
    }
    assert.equal((await request(cookie, edit, { Origin: 'https://other.test' })).status, 403);
    assert.equal((await request(cookie, edit, { 'X-Atlas-Account': 'other%40pam' })).status, 401);
    for (const invalid of [{}, { ...edit, other: 1 }, { ...edit, uploadMaxBytes: '2' }, { ...edit, listingMaxEntries: -1 }])
      assert.equal((await request(cookie, invalid)).status, 400);
    const owner = await login(read, 'maintainer@pam');
    const saved = await request(owner, edit);
    assert.equal(saved.status, 200);
    assert.notEqual(saved.data.transferLimits.revision, edit.revision);
    assert.equal(saved.data.listingMaxEntries, 0);
    assert.equal((await request(cookie, edit)).status, 409);
    const client = await login(read, 'operator@pve');
    assert.equal((await read('config', { cookie: client })).data.uploadMaxBytes, 1);
    const body = { node: 'pve', storage: 'local', content: 'iso', filename: 'test.iso', size: 2 };
    assert.equal((await read('upload/start', { cookie: client, body })).status, 413);
    const restarted = await launch(policy);
    const next = await login(restarted, 'root@pam');
    const { data } = await restarted('config', { cookie: next });
    assert.equal(data.uploadMaxBytes, 1);
    assert.equal(data.listingMaxEntries, 0);
    assert.equal((await restarted('transfer-limits', {
      cookie: next, body: { revision: data.transferLimits.revision, ...defaults },
    })).status, 200);
    const reset = await launch({ ...policy, UPLOAD_MAX_BYTES: '8192' });
    assert.equal((await reset('config', { cookie: await login(reset, 'root@pam') })).data.uploadMaxBytes, 8192);
  });

  await t.test('only owners can pause alerts, on visible nodes and for preset durations', async () => {
    const read = await launch();
    const pause = async (cookie, body) => read('alerts', { cookie, body });
    assert.equal((await pause(null,{})).status,401);
    const operator = await read('login',{body:credentials});
    assert.equal((await pause(operator.cookie,{})).status,403);
    const {cookie} = await read('login',{body:{...credentials,username:'root@pam'}});
    for (const body of [{node:'other',minutes:60},{node:'pve',minutes:-1},{node:'pve',minutes:'60'},
        {node:'pve',minutes:60,webhook:'bad'},{minutes:0}])
      assert.equal((await pause(cookie,body)).status,400);
    const result = await pause(cookie,{node:'pve',minutes:15});
    assert.equal(result.status,200);
    assert.ok(result.data.nodes[0].until > Date.now());
    assert.equal((await pause(cookie,{node:'pve',minutes:0})).data.nodes[0].until,0);
  });

  await t.test('Atlas release polling is local, read-only and restricted to verified owners', async (t) => {
    const path = join(tmp, 'release.json');
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    writeFileSync(path, JSON.stringify({
      checkedAt: now, latest: '1000.0.0', commit: 'b'.repeat(40), mode: 'lxc', node: 'north', vmid: 144,
    }));
    const route = 'atlas-release';
    const read = await launch({
      ATLAS_RELEASE_FILE: path, ATLAS_OWNERS: 'maintainer@pam,limited@pam',
      ATLAS_SUDO_USERS: 'maintainer@pam,limited@pam,support@pam',
    });
    assert.equal((await read(route)).status, 401);
    const checkRoute = route + '/check';
    assert.equal((await read(checkRoute, { body: {} })).status, 401);
    for (const username of ['mfa@pve', 'operator@pve', 'limited@pam', 'support@pam', 'maintainer@pam', 'root@pam']) {
      const { cookie } = await read('login', { body: { ...credentials, username } });
      const count = calls.length;
      const result = await read(route, { cookie });
      const owner = ['root@pam', 'maintainer@pam'].includes(username);
      assert.equal(result.status, owner ? 200 : username === 'mfa@pve' ? 401 : 403);
      assert.match(result.headers.get('cache-control'), /no-store/);
      if (!owner) {
        assert.equal((await read(checkRoute, { cookie, body: {} })).status, result.status);
        assert.equal(result.data.commit, undefined);
        continue;
      }
      assert.equal(result.data.status, 'available');
      assert.equal(result.data.vmid, 144);
      assert.equal((await read(checkRoute, { cookie, body: { ref: 'main' } })).status, 400);
      assert.equal((await read(checkRoute, { cookie, body: {}, headers: { Origin: 'https://other.invalid' } })).status, 403);
      assert.equal((await read(checkRoute, { cookie, body: {}, headers: { 'X-Atlas-Account': 'other%40pam' } })).status, 401);
      assert.equal((await read(checkRoute, { cookie, body: {} })).status, 200);
      assert.equal((await read(route + '?ref=main', { cookie })).status, 400);
      assert.equal((await read(route, { cookie, body: {} })).status, 404);
      assert.equal((await read(route, { cookie, headers: { 'X-Atlas-Account': 'diff%40pam' } })).status, 401);
      now += 60_000;
      assert.equal((await read(route, { cookie })).status, 200);
      assert.equal((await read('idle', { cookie })).data.remainingMs, 59 * 60_000);
      assert.equal(calls.length, count);
      await read('logout', { cookie, body: {} });
      assert.equal((await read(route, { cookie })).status, 401);
    }
  });

  await t.test('keeps session state per browser and honours upstream permissions', async () => {
    const owner = await api('login', { body: credentials });
    assert.deepEqual(owner.data, { username: credentials.username });
    const cookie = owner.cookie;
    const config = await api('config', { cookie });
    assert.equal(config.data.atlasVersion, JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version);
    assert.equal(config.data.nativeUrl, env.NATIVE_URL);
    assert.equal(config.data.powerEnabled, true);
    assert.deepEqual(config.data.protectedIds, [110, 111]);
    assert.equal(config.data.uploadEnabled, false);
    assert.equal(config.data.profileEnabled, false);

    const set = owner.headers.get('set-cookie');
    for (const attr of ['Secure', 'HttpOnly', 'SameSite=', 'Path=/', '__Host-']) assert.ok(set.includes(attr));
    assert.doesNotMatch(set, /operator|secret|PVE:|sample/);
    const second = await api('login', { body: { ...credentials, username: 'other@pam' } });
    assert.notEqual(second.cookie, cookie);
    const stale = {
      cookie: second.cookie,
      headers: { 'X-Atlas-Account': encodeURIComponent(credentials.username) },
    };
    const count = calls.length;
    assert.equal(
      (await api('power', { ...stale, body: { node: 'pve', type: 'qemu', vmid: 123, action: 'start' } })).status,
      401,
    );
    assert.equal((await api('logout', { ...stale, body: {} })).status, 401);
    assert.equal(calls.length, count);
    assert.equal(
      (await api('session', { cookie: second.cookie, headers: { 'X-Atlas-Account': 'other%40pam' } })).status,
      200,
    );
    const users = await Promise.all(
      [owner, second].map(async (s) => (await api('resources', { cookie: s.cookie })).data[0].user),
    );
    assert.deepEqual(users, ['operator@pve', 'other@pam']);
    const limited = await api('login', { body: { ...credentials, username: 'limited@pve' } });
    const denied = await api('tasks', { cookie: limited.cookie });
    assert.equal(denied.status, 403);
    assert.doesNotMatch(JSON.stringify(denied.data), /private/);
    const expired = await api('login', { body: { ...credentials, username: 'expired@pve' } });
    assert.equal((await api('resources', { cookie: expired.cookie })).status, 401);
    assert.equal((await api('session', { cookie: expired.cookie })).status, 401);
    assert.equal((await api('logout', { cookie, body: {} })).status, 200);
    assert.equal((await api('resources', { cookie })).status, 401);
    assert.equal((await api('session', { cookie: second.cookie })).data.username, 'other@pam');
  });

  await t.test(
    'keeps TOTP challenge server-side, denies pending sessions and rotates session after verification',
    async () => {
      const body = { ...credentials, username: 'mfa@pve' };
      const pending = await api('login', { body });
      assert.equal((await api('config', { cookie: pending.cookie })).data.nativeUrl, undefined);
      assert.deepEqual(pending.data, { tfa: true });
      assert.equal((await api('resources', { cookie: pending.cookie })).status, 401);
      assert.equal((await api('login', { body: { otp: '123456' } })).status, 401);
      const verified = await api('login', { cookie: pending.cookie, body: { otp: '123456' } });
      assert.equal(verified.data.username, body.username);
      assert.notEqual(verified.cookie, pending.cookie);
      assert.equal((await api('session', { cookie: pending.cookie })).status, 401);
      assert.equal((await api('session', { cookie: verified.cookie })).status, 200);
      assert.equal((await api('login', { body: { ...body, otp: '123456' } })).data.username, body.username);
    },
  );
  await t.test(
    'verified Proxmox sign-in opens only the pinned host and logout closes the transport',
    async (caseTest) => {
      const events = [];
      // Respond to exact command strings as data. The fixture never starts a shell.
      const commands = [];
      const replies = new Map([
        [
          '/usr/bin/timeout -k 1s 5s /usr/bin/lxc-attach -n 105 --clear-env -- /usr/bin/systemctl list-units --state=running --type=service --no-pager -o json',
          [
            { unit: 'web.service', sub: 'running', description: 'Web server', private: 'private' },
            { unit: 'old.service', sub: 'dead', description: 'private' },
            { unit: 'other.socket', sub: 'running', description: 'private' },
          ],
        ],
        [
          'LC_ALL=C /usr/bin/lsblk -blJ -o KNAME,NAME,PATH,TYPE,PKNAME,SIZE,FSUSED,FSAVAIL,MOUNTPOINT,FSTYPE',
          {
            blockdevices: [
              {
                kname: 'sda1',
                pkname: 'sda',
                type: 'part',
                size: 200,
                fsused: 25,
                fsavail: 170,
                fstype: 'ext4',
                mountpoint: '/',
              },
              { kname: 'sda2', pkname: 'sda', type: 'part', size: 800 },
            ],
          },
        ],
        [
          'LC_ALL=C /usr/sbin/lvs --reportformat json --units b --nosuffix -o vg_name,lv_name,lv_size,lv_attr,pool_lv,data_percent,origin',
          {
            report: [
              {
                lv: [
                  {
                    vg_name: 'lab',
                    lv_name: 'vm-105-disk-0',
                    lv_size: '200',
                    pool_lv: 'pool',
                    data_percent: '40',
                    origin: 'private',
                  },
                ],
              },
            ],
          },
        ],
      ]);
      let connected;
      async function endpoint(name) {
        const key = testHostKey();
        const fingerprint = createHash('sha256')
          .update(Buffer.from(key.public.trim().split(/\s+/)[1], 'base64'))
          .digest('base64')
          .replace(/=+$/, '');
        const server = new ssh2.Server({ hostKeys: [key.private] }, (client) => {
          client.setNoDelay(true);
          client.on('error', () => {});
          client.on('authentication', (ctx) => {
            events.push([name, ctx.username, ctx.method]);
            if (
              name !== 'node' ||
              ctx.username !== 'root' ||
              ctx.method !== 'password' ||
              ctx.password !== credentials.password
            )
              return ctx.reject();
            connected = client;
            ctx.accept();
          });
          client.on('ready', () =>
            client.on('session', (accept) => {
              const channel = accept();
              channel.on('exec', (open, reject, { command }) => {
                commands.push(command);
                if (!replies.has(command)) return reject();
                const stream = open();
                stream.on('error', () => {});
                stream.write(JSON.stringify(replies.get(command)));
                stream.exit(0);
                stream.end();
              });
              channel.on('sftp', (open) => {
                const stream = open();
                stream.on('error', () => {});
                stream.on('REALPATH', (id) => stream.name(id, [{ filename: '/root', longname: '', attrs: {} }]));
              });
            }),
          );
        });
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        caseTest.after(() => {
          connected?.end();
          server.close();
        });
        return { host: '127.0.0.1', port: server.address().port, hostKey: 'SHA256:' + fingerprint };
      }
      const file = join(tmp, 'targets.json');
      writeFileSync(
        file,
        JSON.stringify({
          'node:pve': { ...(await endpoint('node')), containers: [105, 106, 107, 108] },
          105: await endpoint('container'),
        }),
      );
      const browser = await launch({ FILE_SESSION_NODE: 'pve', SFTP_TARGETS_FILE: file });
      const root = { ...credentials, username: 'root@pam' };
      const target = { vmid: 'node:pve' };
      const denied = await browser('login', { body: { ...root, password: 'rejected' } });
      assert.equal(denied.status, 401);
      const other = await browser('login', { body: credentials });
      assert.equal(other.status, 200);
      assert.equal((await browser('sftp/connect', { cookie: other.cookie, body: target })).status, 403);
      assert.deepEqual(events, []);
      async function verify(owner) {
        const { cookie } = owner;
        assert.deepEqual(owner.data, { username: root.username });
        const targets = await browser('sftp/targets', { cookie, body: {} });
        assert.deepEqual(targets.data, {
          ids: [105],
          hosts: [{ node: 'pve', containers: [105], readOnly: [], session: true }],
        });
        const response = await browser('sftp/connect', { cookie, body: target });
        assert.equal(response.status, 200);
        assert.deepEqual(response.data, { cwd: '/root' });
        assert.equal((await browser('sftp/connect', { cookie, body: { vmid: 105 } })).status, 400);
        const service = (vmid, node = 'pve') => browser('services', { cookie, body: { node, vmid } });
        const hostStatus = (node) => browser('host-session', { cookie, body: { node } });
        assert.deepEqual((await hostStatus('pve')).data, { connected: true });
        assert.equal((await hostStatus('lab')).data.code, 'HOST_NOT_MAPPED');
        for (const vmid of [106, 107, 108, 109]) {
          const result = await service(vmid);
          assert.equal(result.data.status, vmid === 106 ? 'stopped' : 'unavailable');
          assert.deepEqual(result.data.services, []);
          if (vmid === 107) assert.match(result.data.reason, /VM\.Console/);
          if (vmid === 108) assert.match(result.data.reason, /Templates/);
          assert.equal(result.data.access, vmid === 109 ? 'setup' : undefined);
        }
        assert.equal((await service(105, 'lab')).data.status, 'unavailable');
        hostConsole = false;
        try {
          assert.match((await hostStatus('pve')).data.error, /Sys\.Console/);
          const denied = (await service(105)).data;
          assert.equal(denied.status, 'unavailable');
          assert.match(denied.reason, /Sys\.Console/);
          assert.equal(denied.access, undefined);
        } finally {
          hostConsole = true;
        }
        assert.deepEqual(commands, []);
        const units = await service(105);
        assert.deepEqual(units.data, {
          status: 'ok',
          onboot: true,
          order: 2,
          up: 30,
          down: null,
          services: [{ name: 'web.service', description: 'Web server', state: 'running' }],
        });
        const storage = await browser('storage', { cookie, body: { node: 'pve' } });
        assert.equal(storage.status, 200);
        assert.equal(storage.data.partial, false);
        assert.equal(storage.data.drives[0].used, 110);
        assert.equal(storage.data.volumes[0].used, 80);
        assert.doesNotMatch(JSON.stringify(storage.data), /private/);
        assert.deepEqual(commands.sort(), [...replies.keys()].sort());
        commands.length = 0;
        assert.deepEqual(events, [['node', 'root', 'password']]);
        for (const r of [owner, targets, response, await browser('session', { cookie })]) {
          assert.doesNotMatch(
            JSON.stringify([r.data, [...r.headers]]),
            /sample-for-tests|PVE:|sample-csrf|SHA256:/,
          );
        }
        const closed = once(connected, 'close', { signal: AbortSignal.timeout(2500) });
        assert.equal((await browser('logout', { cookie, body: {} })).status, 200);
        await closed;
        assert.equal((await browser('sftp/connect', { cookie, body: target })).status, 401);
        events.length = 0;
      }
      await verify(await browser('login', { body: root }));
      rootMfa = true;
      try {
        const pending = await browser('login', { body: root });
        assert.deepEqual(pending.data, { tfa: true });
        assert.equal((await browser('sftp/connect', { cookie: pending.cookie, body: target })).status, 401);
        assert.deepEqual(events, []);
        await verify(await browser('login', { cookie: pending.cookie, body: { ...root, otp: '123456' } }));
      } finally {
        rootMfa = false;
      }

      await caseTest.test('personal host sign-in waits for MFA and requires a verified shared connection', async () => {
        const managed = await launch({
          SFTP_TARGETS_FILE: file,
          ATLAS_ACCESS_POLICY: join(tmp, 'sign-in-access.json'),
        });
        const node = { node: 'pve' };
        const body = { ...node, enabled: true };
        assert.equal((await managed('host-sign-in', { body })).status, 401);
        const limited = await managed('login', { body: credentials });
        assert.equal((await managed('host-sign-in', { cookie: limited.cookie, body })).status, 403);
        const first = await managed('login', { body: root });
        const { cookie } = first;
        const config = (await managed('config', { cookie })).data;
        assert.equal(config.hostSignInEnabled, true);
        assert.deepEqual(config.automaticNodes, []);
        assert.equal((await managed('host-sign-in', { cookie, body })).status, 403);
        assert.deepEqual(events, []);
        assert.equal((await managed('host-session', { cookie, body: { ...node, password: root.password } })).status, 200);
        assert.deepEqual((await managed('host-sign-in', { cookie, body })).data, { automaticNodes: ['pve'] });
        const close = async cookie => {
          const closed = once(connected, 'close', { signal: AbortSignal.timeout(2500) });
          assert.equal((await managed('logout', { cookie, body: {} })).status, 200);
          await closed;
        };
        await close(cookie);
        events.length = 0;
        rootMfa = true;
        try {
          const pending = await managed('login', { body: root });
          assert.deepEqual(pending.data, { tfa: true });
          assert.equal((await managed('host-sign-in', { cookie: pending.cookie, body })).status, 401);
          assert.deepEqual(events, []);
          const next = await managed('login', { cookie: pending.cookie, body: { ...root, otp: '123456' } });
          assert.equal(next.status, 200);
          assert.deepEqual((await managed('host-session', { cookie: next.cookie, body: node })).data, { connected: true });
          assert.equal((await managed('sftp/connect', { cookie: next.cookie, body: target })).status, 200);
          assert.deepEqual(events, [['node', 'root', 'password']]);
          assert.deepEqual((await managed('config', { cookie: next.cookie })).data.automaticNodes, ['pve']);
          await close(next.cookie);
        } finally {
          rootMfa = false;
        }
      });
    },
  );

  await t.test('maps allowed reads and explicit power operations only', async () => {
    const { cookie } = await api('login', { body: credentials });
    const target = { type: 'lxc', node: 'pve-1', vmid: 105, action: 'reboot' };
    for (const [path, expected] of [
      ['tasks', '/cluster/tasks'],
      ['history?node=pve-1&period=day&type=node', '/nodes/pve-1/rrddata?timeframe=day'],
      ['history?node=pve-1&period=week&type=qemu&vmid=105', '/nodes/pve-1/qemu/105/rrddata?timeframe=week'],
      ['status?type=lxc&node=pve-1&vmid=105', '/nodes/pve-1/lxc/105/status/current'],
    ]) {
      assert.equal((await api(path, { cookie })).status, 200);
      assert.equal(calls.at(-1).path, '/api2/json' + expected);
    }
    for (const action of ['reboot', 'start', 'shutdown']) {
      const body = action === 'start' ? { ...target, action, node: 'lab', vmid: 106 } : { ...target, action };
      assert.deepEqual((await api('power', { cookie, body })).data, { upid: 'UPID:test' });
      assert.equal(calls.at(-1).path, '/api2/json/nodes/' + body.node + '/lxc/' + body.vmid + '/status/' + action);
      assert.deepEqual(calls.at(-1).body, {});
    }
    const count = calls.length;
    for (const overrides of [
      { type: 'node' },
      { action: 'stop' },
      { node: '../bad' },
      { vmid: 110 },
      { vmid: '111' },
      { vmid: [110] },
      { forceStop: 1 },
    ]) {
      assert.ok((await api('power', { cookie, body: { ...target, ...overrides } })).status >= 400);
    }
    for (const path of [
      'access/ticket',
      'resources?extra=true',
      'status?node=pve&type=lxc&vmid=105&vmid=111',
      'history?node=..%2Fbad&period=day&type=node',
      'history?node=pve&period=bad&type=node',
    ]) {
      assert.ok((await api(path, { cookie })).status >= 400);
    }
    assert.equal(calls.length, count);
    const readOnly = await launch({ ENABLE_POWER: '' });
    const session = await readOnly('login', { body: credentials });
    assert.equal((await readOnly('power', { cookie: session.cookie, body: target })).status, 403);
  });

  const rootCredentials = { ...credentials, username: 'root@pam' };
  await t.test('machine deletion is a separate, owner-only operation with both local switches', async () => {
    const target = { node: 'lab', type: 'qemu', vmid: 210 };
    for (const overrides of [{}, { ENABLE_MACHINE_SETTINGS: '1', ENABLE_POWER: '0' }]) {
      const disabled = await launch(overrides);
      const { cookie } = await disabled('login', { body: rootCredentials });
      const start = calls.length;
      assert.equal((await disabled('machine/delete-preview', { cookie, body: target })).status, 403);
      assert.equal((await disabled('machine/delete', { cookie, body: target })).status, 403);
      assert.equal(calls.length, start);
    }
    const app = await launch({ ENABLE_MACHINE_SETTINGS: '1', ATLAS_SERVICE_IDS: '211' });
    const { cookie } = await app('login', { body: rootCredentials });
    const other = await app('login', { body: credentials });
    const before = calls.length;
    assert.equal((await app('machine/delete-preview', { body: target })).status, 401);
    assert.equal((await app('machine/delete-preview', { cookie: other.cookie, body: target })).status, 403);
    assert.equal((await app('power', { cookie, body: { ...target, action: 'delete' } })).status, 400);
    for (const patch of [{ vmid: 110 }, { vmid: 211 }, { vmid: '210' }, { node: '../lab' }, { type: 'node' }]) {
      const body = { ...target, ...patch };
      assert.ok((await app('machine/delete-preview', { cookie, body })).status >= 400);
    }
    assert.equal(calls.length, before);
  });
  await t.test('VM and LXC deletion recheck identity and state and send one empty, authenticated DELETE', async (t) => {
    const app = await launch({ ENABLE_MACHINE_SETTINGS: '1' });
    const { cookie } = await app('login', { body: rootCredentials });
    const second = await app('login', { body: rootCredentials });
    const journal = [];
    t.mock.method(console, 'log', line => journal.push(JSON.parse(line)));
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    t.after(() => { deletionFixture = undefined; });
    for (const type of ['qemu', 'lxc']) {
      const vm = type === 'qemu', vmid = vm ? 210 : 212, node = 'lab';
      const id = { node, type, vmid };
      const guest = { ...id, name: 'sensitive-name', status: 'stopped' };
      const digest = 'b'.repeat(40);
      const live = { ...guest, uid: 'guest-identity', ha: { managed: 0 } };
      const cfg = { digest, [vm ? 'name' : 'hostname']: guest.name, description: 'private' };
      const base = '/api2/json/nodes/lab/' + type + '/' + vmid;
      const upid = 'UPID:lab:ABC:A:9000:' + (vm ? 'qmdestroy' : 'vzdestroy') + ':' + vmid + ':root@pam:';
      const start = calls.length;
      let state = {};
      deletionFixture = (req, send) => {
        if (req.url === '/api2/json/access/permissions?path=%2Fvms%2F' + vmid)
          return send({ ['/vms/' + vmid]: state.denied ? {} : { 'VM.Allocate': 0 } });
        if (req.url === '/api2/json/cluster/resources?type=vm') return send([{ ...guest, ...state.guest }]);
        if (req.url === base + '/config') return send({ ...cfg, ...state.cfg });
        if (req.url === base + '/status/current') return send({ ...live, ...state.live });
        if (req.url === base && req.method === 'DELETE') return send(upid);
        if (req.url === '/api2/json/nodes/lab/tasks/' + encodeURIComponent(upid) + '/status')
          return send({ status: 'stopped', exitstatus: 'OK', log: 'private' });
        return send(null, 404);
      };
      const preview = async () => {
        const reply = await app('machine/delete-preview', { cookie, body: id });
        assert.equal(reply.status, 200);
        assert.deepEqual(reply.data, { ...id, name: guest.name, digest, confirmation: 'DELETE ' + (vm ? 'VM ' : 'LXC ') + vmid });
        return reply.data;
      };
      const remove = (body, owner = cookie) => app('machine/delete', { cookie: owner, body });
      const body = await preview();
      for (const patch of [{ confirmation: 'DELETE' }, { confirmation: body.confirmation + ' ' },
        { name: 'other' }, { digest: 'a'.repeat(40) }, { node: 'other' }, { purge: 1 }, { force: 1 },
        { skiplock: true }, { 'destroy-unreferenced-disks': 1 }])
        assert.ok((await remove({ ...body, ...patch })).status >= 400);
      assert.equal((await remove(body, second.cookie)).status, 409);
      now += 300001;
      assert.equal((await remove(body)).status, 409);
      for (const stale of [
        { denied: true }, { guest: { node: 'other' } }, { guest: { type: vm ? 'lxc' : 'qemu' } },
        { guest: { template: 1 } }, { guest: { hastate: 'stopped' } }, { cfg: { lock: 'backup' } },
        { cfg: { protection: '1' } }, { cfg: { digest: 'f'.repeat(40) } }, { live: { name: 'other' } },
        { live: { uid: 'replacement' } }, { live: { status: 'running' } }, { live: { qmpstatus: 'paused' } },
        { live: { ha: { managed: 1 } } }, { live: { ha: null } }, { live: { vmid: 215 } },
      ]) {
        const verified = await preview();
        state = stale;
        assert.equal((await remove(verified)).status, stale.denied ? 403 : 409);
        state = {};
      }
      assert.equal(calls.slice(start).some(req => req.method !== 'GET'), false);
      const verified = await preview();
      const replies = await Promise.all([remove(verified), remove(verified)]);
      assert.deepEqual(replies.map(r => r.status).sort(), [200, 409]);
      assert.deepEqual(replies.find(r => r.status === 200).data, { upid });
      const writes = calls.slice(start).filter(req => req.method !== 'GET');
      assert.equal(writes.length, 1);
      assert.equal(writes[0].path, base);
      assert.equal(writes[0].method, 'DELETE');
      assert.equal(writes[0].headers.csrfpreventiontoken, 'sample-csrf');
      assert.equal(writes[0].headers.cookie, 'PVEAuthCookie=' + token('root@pam'));
      assert.deepEqual(writes[0].body, {});
      const status = (cookie) => app('machine/delete-status', { cookie, body: { node, upid } });
      assert.equal((await status(second.cookie)).status, 403);
      assert.deepEqual((await status(cookie)).data, { status: 'stopped', exitstatus: 'OK' });
    }
    assert.equal(journal.filter(r => r.event === 'machine.delete' && r.outcome === 'accepted').length, 2);
    assert.doesNotMatch(JSON.stringify(journal), /sensitive-name|private|sample-csrf|guest-identity|DELETE VM/);
  });
  await t.test(
    'metrics request returns only the permitted live CPU, RAM and machine identity fields',
    async () => {
      const app = await launch();
      assert.equal((await app('metrics')).status, 401);
      const { cookie } = await app('login', { body: credentials });
      const before = calls.length;
      assert.ok((await app('metrics?type=all', { cookie })).status >= 400);
      assert.ok((await app('metrics', { cookie, body: {} })).status >= 400);
      const result = await app('metrics', { cookie });
      assert.equal(result.status, 200);
      assert.deepEqual(result.data, [
        { node: 'pve', type: 'lxc', vmid: 105, status: 'running', cpu: 0.127, mem: 128, maxmem: 256 },
        { node: 'lab', type: 'qemu', vmid: 205, status: 'stopped', cpu: 0, mem: 0, maxmem: 1024 },
      ]);
      assert.deepEqual(
        calls.slice(before).map(({ path, method }) => [path, method]),
        [['/api2/json/cluster/resources?type=vm', 'GET']],
      );
    },
  );
  await t.test(
    'node reboot needs both flags, exact confirmation and a root session, with no shutdown route',
    async () => {
      const body = { node: 'lab', confirmation: 'RESTART lab' };
      for (const overrides of [{}, { ENABLE_NODE_RESTART: '1', ENABLE_POWER: '0' }]) {
        const disabled = await launch(overrides);
        const { cookie } = await disabled('login', { body: rootCredentials });
        const count = calls.length;
        assert.equal((await disabled('node/reboot', { cookie, body })).status, 403);
        assert.equal(calls.length, count);
      }
      const app = await launch({ ENABLE_NODE_RESTART: '1' });
      const { cookie } = await app('login', { body: rootCredentials });
      const other = await app('login', { body: credentials });
      const before = calls.length;
      assert.equal((await app('node/reboot', { body })).status, 401);
      assert.equal((await app('node/reboot', { cookie: other.cookie, body })).status, 403);
      for (const bad of [
        { node: 'lab' },
        { ...body, confirmation: 'restart lab' },
        { ...body, confirmation: 'RESTART other' },
        { ...body, confirmation: 'RESTART lab ' },
        { node: '../lab', confirmation: 'RESTART ../lab' },
        { ...body, command: 'shutdown' },
        { ...body, vmid: 105 },
        { ...body, force: true },
      ])
        assert.ok((await app('node/reboot', { cookie, body: bad })).status >= 400);
      assert.ok((await app('node/shutdown', { cookie, body })).status >= 400);
      assert.ok((await app('node/reboot', { cookie })).status >= 400);
      assert.ok(
        (await app('power', { cookie, body: { type: 'node', node: 'lab', action: 'shutdown' } })).status >= 400,
      );
      assert.equal(calls.length, before);
      const result = await app('node/reboot', { cookie, body });
      assert.equal(result.status, 200);
      assert.deepEqual(result.data, { ok: true });
      assert.equal(calls.length, before + 1);
      const c = calls.at(-1);
      assert.equal(c.path, '/api2/json/nodes/lab/status');
      assert.equal(c.method, 'POST');
      assert.equal(c.headers.csrfpreventiontoken, 'sample-csrf');
      assert.deepEqual(c.body, { command: 'reboot' });
    },
  );
  await t.test('hard power and suspend controls require owner access and never accept force flags', async () => {
    const body = { node: 'lab', vmid: 205, type: 'qemu', action: 'reset' };
    const disabled = await launch({ ENABLE_POWER: '0' });
    const off = await disabled('login', { body: rootCredentials });
    const app = await launch();
    const { cookie } = await app('login', { body: rootCredentials });
    const other = await app('login', { body: credentials });
    const before = calls.length;
    for (const action of ['reset', 'stop', 'suspend', 'resume']) {
      const request = { ...body, action };
      assert.equal((await disabled('power', { cookie: off.cookie, body: request })).status, 403);
      assert.equal((await app('power', { cookie: other.cookie, body: request })).status, 403);
      assert.equal((await app('power', { cookie, body: { ...request, vmid: 110 } })).status, 403);
    }
    for (const override of [
      { type: 'lxc' },
      { type: 'node' },
      { vmid: 110 },
      { vmid: '111' },
      { action: 'destroy' },
      { action: 'reset/../start' },
      { action: ['stop'] },
      { skiplock: 1 },
      { todisk: true },
      { action: 'stop', 'overrule-shutdown': true },
      { force: true },
    ])
      assert.ok((await app('power', { cookie, body: { ...body, ...override } })).status >= 400);
    assert.equal(calls.length, before);
    assert.deepEqual((await app('power', { cookie, body })).data, { upid: 'UPID:test' });
    assert.equal(calls.length, before + 2);
    assert.equal(calls.at(-2).path, '/api2/json/nodes/lab/qemu/205/status/current');
    assert.equal(calls.at(-1).path, '/api2/json/nodes/lab/qemu/205/status/reset');
    assert.equal(calls.at(-1).method, 'POST');
    assert.deepEqual(calls.at(-1).body, {});
  });
  await t.test('power commands recheck live state and send a single native operation for the selected guest', async (t) => {
    const app = await launch();
    const { cookie } = await app('login', { body: rootCredentials });
    t.after(() => {
      powerState = { status: 'running' };
      powerResult = 'UPID:test';
    });
    async function run(type, state, action, expectedStatus = 200) {
      powerState = state;
      const body = { node: 'lab', vmid: 205, type, action };
      const before = calls.length;
      const result = await app('power', { cookie, body });
      assert.equal(result.status, expectedStatus, JSON.stringify({ type, state, action, result: result.data }));
      const base = '/api2/json/nodes/lab/' + type + '/205/status/';
      const expected = [['GET', base + 'current', {}]];
      if (expectedStatus !== 409) expected.push(['POST', base + action, {}]);
      assert.deepEqual(calls.slice(before).map(c => [c.method, c.path, c.body]), expected);
      if (expectedStatus === 200) assert.deepEqual(result.data, { upid: 'UPID:test' });
    }
    for (const type of ['qemu', 'lxc']) {
      for (const action of ['stop', 'shutdown', 'reboot', 'suspend'])
        await run(type, { status: 'running' }, action);
      await run(type, { status: 'stopped' }, 'start');
      await run(type, { status: 'suspended' }, 'resume');
      await run(type, { status: 'running' }, 'start', 409);
      await run(type, { status: 'running' }, 'resume', 409);
      await run(type, { status: 'stopped' }, 'reboot', 409);
      await run(type, { status: 'running', lock: 'backup' }, 'stop', 409);
      await run(type, { status: 'running', lock: 'migrate' }, 'suspend', 409);
      await run(type, { status: 'stopped', template: 1 }, 'start', 409);
      await run(type, { status: 'unknown' }, 'stop', 409);
      await run(type, {}, 'shutdown', 409);
    }
    await run('lxc', { status: 'stopped' }, 'resume');
    const paused = { status: 'running', qmpstatus: 'paused' };
    for (const action of ['shutdown', 'reboot', 'reset', 'suspend']) await run('qemu', paused, action, 409);
    await run('qemu', paused, 'resume');
    await run('qemu', paused, 'stop');
    await run('qemu', { status: 'running', qmpstatus: 'suspended' }, 'resume');
    await run('qemu', { status: 'stopped', lock: 'suspended' }, 'resume');
    await run('qemu', { status: 'stopped', lock: 'suspended' }, 'start', 409);
    powerResult = null;
    await run('qemu', { status: 'running' }, 'stop', 502);
  });
  await t.test('service inventory reads LXC status and boot settings but never accepts commands', async () => {
    const app = await launch();
    const { cookie } = await app('login', { body: rootCredentials });
    const other = await app('login', { body: credentials });
    const body = { node: 'lab', vmid: 105 };
    const before = calls.length;
    assert.equal((await app('services', { body })).status, 401);
    assert.equal((await app('services', { cookie: other.cookie, body })).status, 403);
    for (const override of [
      { type: 'qemu' },
      { type: 'lxc' },
      { command: 'restart' },
      { action: 'stop' },
      { service: 'daemon' },
      { vmid: '../105' },
      { node: '../lab' },
    ])
      assert.ok((await app('services', { cookie, body: { ...body, ...override } })).status >= 400);
    assert.equal(calls.length, before);
    for (const [vmid, expected] of [
      [105, { onboot: true, order: 0, up: 15, down: 90, status: 'unavailable', services: [],
        access: 'setup', reason: 'Include this LXC in the file map for its current node in Host access.' }],
      [106, { onboot: false, order: null, up: null, down: null, status: 'stopped', services: [] }],
    ]) {
      const count = calls.length;
      const result = await app('services', { cookie, body: { node: 'lab', vmid } });
      assert.equal(result.status, 200);
      assert.deepEqual(result.data, expected);
      assert.deepEqual(
        calls
          .slice(count)
          .map(({ path, method }) => method + ' ' + path)
          .sort(),
        [
          'GET /api2/json/nodes/lab/lxc/' + vmid + '/config',
          'GET /api2/json/nodes/lab/lxc/' + vmid + '/status/current',
        ],
      );
    }
  });
  await t.test('bounds failed logins and does not leak upstream errors', async () => {
    const isolated = await launch();
    for (let i = 0; i < 15; i++) {
      const denied = await isolated('login', { body: { ...credentials, password: 'invalid' } });
      assert.doesNotMatch(JSON.stringify(denied.data), /private|invalid secret/);
      if (denied.status === 429) return;
      assert.equal(denied.status, 401);
    }
    assert.fail('Expected rate limit');
  });
  await t.test('serves all noVNC module imports only to authenticated Atlas browsers', async () => {
    const root = 'http://' + (await listen(createAtlas(env), t));
    const url = new URL('/novnc/core/rfb.js', root);
    assert.equal((await fetch(url)).status, 401);
    const owner = await fetch(root + '/api/login', {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...credentials, username: 'preview@pve' }),
    });
    assert.equal(owner.status, 200);
    const cookie = owner.headers.get('set-cookie').split(';')[0];
    const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
    const signedIn = await (await fetch(root, { headers: { cookie } })).text();
    assert.ok(signedIn.includes(`data-atlas-version="${version}"`));
    assert.ok(signedIn.includes(`src="/assets/${version}/app.js"`));
    const stale = await fetch(root + '/assets/0.0.1/app.js', { headers: { cookie }, redirect: 'manual' });
    assert.equal(stale.headers.get('location'), `/assets/${version}/app.js`);
    const pending = [url],
      seen = new Set();
    while (pending.length) {
      const current = pending.pop();
      if (seen.has(current.href)) continue;
      seen.add(current.href);
      assert.equal(current.origin, root);
      const r = await fetch(current, { headers: { cookie } });
      assert.equal(r.status, 200, current.pathname);
      assert.match(r.headers.get('content-type'), /javascript/);
      const body = await r.text();
      pending.push(...localImports(body, current));
    }
    assert.ok(seen.size >= 40, 'full RFB import graph');
    const releaseUi = await fetch(root + '/release.js');
    assert.equal(releaseUi.status, 200);
    assert.match(releaseUi.headers.get('content-type'), /javascript/);
    for (const name of ['targets.json', 'ca.pem', 'server.mjs', 'release.mjs', 'src/release.mjs', 'src/authority.mjs', 'status.json', 'node_modules/ssh2/package.json', '.env']) {
      assert.equal((await fetch(root + '/' + name, { headers: { cookie } })).status, 404);
    }
    const out = await fetch(root + '/api/logout', {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json', cookie },
      body: '{}',
    });
    assert.equal(out.status, 200);
    assert.equal((await fetch(url, { headers: { cookie } })).status, 401);
  });
});
