import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:https';
import { execFileSync } from 'node:child_process';
import { setImmediate as turn } from 'node:timers/promises';
import { WebSocket, WebSocketServer } from 'ws';
import { createIdle } from '../src/idle.mjs';
import { createAtlas } from '../server.mjs';

const minute = 60000;
const check = (allowed, status) => {
  if (!allowed) throw Object.assign(new Error('Denied'), { status });
};
const identity = { username: 'tech@pam', ticket: 'PVE:tech@pam:initial', csrf: 'first' };
const refreshed = { username: identity.username, ticket: 'PVE:tech@pam:next', CSRFPreventionToken: 'second' };
function clock(t, pve = () => assert.fail('unexpected renewal')) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const sessions = new Map(),
    calls = [];
  const policy = createIdle({ check, pve, sessions, sweep: () => calls.push(Date.now()) });
  const session = policy.start('a', { ...identity });
  return { policy, session, calls, sessions, advance: (n) => t.mock.timers.tick(n) };
}
test('only explicit interaction extends idle time, with a separate two-minute pending challenge', (t) => {
  const { policy, session, calls, sessions, advance } = clock(t);
  const challenge = policy.start('b', { username: 'tech@pam', challenge: 'PVE:!tfa!test' });
  assert.deepEqual(policy.report(session), { minutes: 60, remainingMs: 60 * minute });
  assert.throws(() => policy.report(challenge, { minutes: 0 }), { status: 401 });
  for (const minutes of [0, 5, 10, 15, 30, 45, 60, 90, 120, 240, 480, 720, 1440]) {
    assert.deepEqual(policy.report(session, { minutes }), {
      minutes,
      remainingMs: (minutes || 1440) * minute,
    });
  }
  policy.report(session, { minutes: 5 });
  advance(2 * minute);
  assert.ok(!sessions.has('b'));
  assert.equal(policy.report(session).remainingMs, 3 * minute);
  for (const body of [
    {},
    { minutes: 4 },
    { minutes: 16 },
    { minutes: '60' },
    { minutes: true },
    { minutes: null },
    { minutes: 5, extra: 0 },
  ]) {
    assert.throws(() => policy.report(session, body), { status: 400 });
  }
  advance(3 * minute - 1);
  assert.equal(policy.report(session).remainingMs, 1);
  assert.equal(policy.report(session, { minutes: 10 }).remainingMs, 10 * minute);
  advance(10 * minute);
  assert.equal(sessions.size, 0);
  assert.equal(calls.length, 2);
  assert.throws(() => policy.report(session, { minutes: 0 }), { status: 401 });
  assert.equal(session.ticket, undefined);
});
test('Never renews one ticket per active session without retaining a password or reviving a revoked session', async (t) => {
  const requests = [],
    gates = [];
  const { policy, session, advance, sessions } = clock(t, (...args) => {
    requests.push(args);
    return new Promise((resolve) => gates.push(resolve));
  });
  policy.report(session, { minutes: 0 });
  advance(90 * minute - 1);
  policy.prune();
  assert.equal(requests.length, 0);
  advance(1);
  policy.prune();
  policy.prune();
  assert.deepEqual(requests, [
    ['/access/ticket', null, { username: identity.username, password: identity.ticket, 'new-format': '1' }],
  ]);
  gates.shift()(refreshed);
  await turn();
  assert.equal(session.ticket, refreshed.ticket);
  assert.equal(session.csrf, refreshed.CSRFPreventionToken);
  assert.equal(session.password, undefined);
  advance(90 * minute);
  assert.deepEqual(policy.report(session), { minutes: 0, remainingMs: 1260 * minute });
  policy.prune();
  assert.equal(requests.at(-1)[2].password, refreshed.ticket);
  policy.remove('a');
  gates.shift()(identity);
  await turn();
  assert.ok(!sessions.size);
  assert.equal(session.ticket, undefined);
});
test('ticket renewal refuses challenges, account changes, malformed responses, upstream failures or revoked owner rights', async (t) => {
  let reply,
    grants = {};
  const { policy, advance, sessions } = clock(t, (path) => {
    if (path.endsWith('%2F')) return grants;
    if (reply instanceof Error) throw reply;
    return reply;
  });
  for (const invalid of [
    null,
    new Error('denied'),
    { ...refreshed, username: 'other@pam' },
    { ...refreshed, ticket: identity.ticket },
    { ...refreshed, ticket: 'PVE:!tfa!pending' },
    { ...refreshed, NeedTFA: 1 },
    { ...refreshed, CSRFPreventionToken: '' },
    refreshed,
  ]) {
    const session = sessions.get('a') ?? policy.start('a', { ...identity });
    session.atlasOwner = invalid === refreshed;
    reply = invalid;
    policy.report(session, { minutes: 0 });
    advance(90 * minute);
    policy.prune();
    await turn();
    assert.ok(!policy.isActive(session));
    assert.equal(sessions.size, 0);
  }
});
test('decouples the renewable ticket lifetime from finite idle time and rejects an expired upstream ticket', async (t) => {
  const { policy, session, advance, sessions } = clock(t, async () => refreshed);
  policy.report(session, { minutes: 120 });
  advance(90 * minute);
  policy.prune();
  await turn();
  assert.equal(policy.report(session).remainingMs, 30 * minute);
  advance(30 * minute);
  assert.equal(sessions.size, 0);
  const expired = policy.start('c', { ...identity });
  policy.report(expired, { minutes: 0 });
  advance(121 * minute);
  assert.ok(!policy.isActive(expired));
  assert.equal(sessions.size, 0);
});

async function listen(server, t) {
  const sockets = new Set();
  server.on('connection', (s) => {
    sockets.add(s);
    s.once('close', () => sockets.delete(s));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    for (const s of sockets) s.destroy();
    server.close();
  });
  return '127.0.0.1:' + server.address().port;
}

test(
  'HTTP activity, expiry, upstream renewal and both console relays follow the same clock',
  { timeout: 12000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'atlas-idle-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const key = join(dir, 'key.pem'),
      cert = join(dir, 'cert.pem');
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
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
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    t.mock.timers.enable({ apis: ['setInterval'] });
    const origin = 'https://atlas.example.test';
    const requests = [];
    const upstream = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, async (req, res) => {
      let payload = '';
      for await (const part of req) payload += part;
      const form = Object.fromEntries(new URLSearchParams(payload));
      requests.push({
        url: req.url,
        form,
        cookie: req.headers.cookie,
        csrf: req.headers.csrfpreventiontoken,
      });
      function reply(data) {
        res.end(JSON.stringify({ data }));
      }
      if (req.url.endsWith('/access/ticket')) {
        if (form.username === 'mfa@pam') return reply({ NeedTFA: 1, ticket: 'PVE:!tfa!mock' });
        if (form.password === identity.ticket) return reply(refreshed);
        if (form.password === 'test-only')
          return reply({
            username: identity.username,
            ticket: identity.ticket,
            CSRFPreventionToken: identity.csrf,
          });
      }
      if (req.url.endsWith('/termproxy'))
        return reply({ user: identity.username, ticket: 'PVEVNC:terminal', port: 5900 });
      if (req.url.endsWith('/vncproxy'))
        return reply({ ticket: 'PVEVNC:console', password: 'vnc-fixture', port: 5901 });
      if (req.url.endsWith('/status/current')) return reply({ status: 'stopped' });
      if (req.url.endsWith('/status/start')) return reply('UPID:demo');
      return reply([]);
    });
    const sockets = new WebSocketServer({ server: upstream, perMessageDeflate: false });
    sockets.on('connection', (ws, req) => {
      ws.on('error', () => {});
      if (req.url.includes('/lxc/')) ws.once('message', () => ws.send('OK'));
      else ws.send(Buffer.from('RFB'));
    });
    const address = await listen(
      createAtlas({
        PVE_URL: 'https://' + (await listen(upstream, t)),
        PVE_CA_FILE: cert,
        PUBLIC_ORIGIN: origin,
        ENABLE_POWER: '1',
      }),
      t,
    );
    let cookie = '';
    async function api(path, body, headers = {}) {
      const response = await fetch('http://' + address + '/api/' + path, {
        headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json', ...headers },
        method: body === undefined ? 'GET' : 'POST',
        body: JSON.stringify(body),
      });
      return { code: response.status, data: await response.json(), set: response.headers.get('set-cookie') };
    }
    assert.equal((await api('idle')).code, 401);
    assert.equal((await api('activity', { minutes: 5 })).code, 401);
    const challenge = await api('login', { username: 'mfa@pam', password: 'test-only' });
    assert.match(challenge.set, /Max-Age=120/);
    cookie = challenge.set.split(';')[0];
    assert.equal((await api('activity', { minutes: 0 })).code, 401);
    now += 2 * minute;
    assert.equal((await api('login', { otp: '123456' })).code, 401);
    const login = await api('login', { username: identity.username, password: 'test-only' });
    assert.match(login.set, /HttpOnly; SameSite=Strict; Secure/);
    assert.doesNotMatch(login.set, /Max-Age|Expires|PVE:/i);
    cookie = login.set.split(';')[0];
    assert.deepEqual((await api('idle')).data, { minutes: 60, remainingMs: 60 * minute });
    const machine = { type: 'lxc', node: 'lab', vmid: 100 };
    async function open(path, type) {
      const { data } = await api(path, { ...machine, type });
      const ws = new WebSocket('ws://' + address + '/api/' + path + '/ws?id=' + data.id, 'binary', {
        headers: { Origin: origin, Cookie: cookie },
      });
      assert.equal((await once(ws, 'message'))[0].toString(), type === 'lxc' ? 'ready' : 'RFB');
      return ws;
    }
    const terminal = await open('terminal', 'lxc'),
      vm = await open('console', 'qemu');
    now += 30 * minute;
    for (const path of ['resources', 'session', 'metrics', 'config', 'idle'])
      assert.equal((await api(path)).code, 200);
    assert.equal((await api('activity', { minutes: '60' })).code, 400);
    assert.equal((await api('activity', { minutes: 0 }, { Origin: 'https://other.invalid' })).code, 403);
    assert.equal((await api('activity', { minutes: 0 }, { 'X-Atlas-Account': 'other%40pam' })).code, 401);
    assert.equal((await api('idle')).data.remainingMs, 30 * minute);
    assert.deepEqual((await api('activity', { minutes: 120 })).data, {
      minutes: 120,
      remainingMs: 120 * minute,
    });
    now += 61 * minute;
    t.mock.timers.tick(4000);
    for (let i = 0; i < 50; i++) {
      await api('resources');
      if (requests.at(-1).cookie === 'PVEAuthCookie=' + refreshed.ticket) break;
    }
    assert.equal(requests.at(-1).cookie, 'PVEAuthCookie=' + refreshed.ticket);
    assert.equal(requests.filter((r) => r.form.password === identity.ticket).length, 1);
    now += 30 * minute;
    t.mock.timers.tick(4000);
    assert.equal((await api('power', { ...machine, action: 'start' })).code, 200);
    assert.equal(requests.at(-1).csrf, refreshed.CSRFPreventionToken);
    assert.equal((await api('idle')).data.remainingMs, 29 * minute);
    assert.equal(terminal.readyState, WebSocket.OPEN);
    assert.equal(vm.readyState, WebSocket.OPEN);
    const closed = Promise.all([once(terminal, 'close'), once(vm, 'close')]);
    now += 29 * minute;
    t.mock.timers.tick(4000);
    await closed;
    assert.equal((await api('session')).code, 401);
    assert.equal((await api('activity', { minutes: 0 })).code, 401);
    assert.match((await api('logout', {})).set, /Max-Age=0/);
  },
);

test('activity and successful ticket renewals cannot extend a session past 24 hours', async (t) => {
  let i = 0;
  const { policy, session, advance, sessions } = clock(t, async () => ({
    ...refreshed,
    ticket: refreshed.ticket + ++i,
  }));
  policy.report(session, { minutes: 0 });
  for (let step = 0; step < 15; step++) {
    advance(90 * minute);
    policy.prune();
    await turn();
    assert.equal(policy.isActive(session), true);
  }
  advance(90 * minute - 1);
  assert.equal(policy.report(session, { minutes: 1440 }).remainingMs, 1);
  assert.equal(policy.report(session, { minutes: 0 }).remainingMs, 1);
  advance(1);
  assert.equal(policy.isActive(session), false);
  assert.equal(sessions.size, 0);
  assert.equal(session.ticket, undefined);
});
