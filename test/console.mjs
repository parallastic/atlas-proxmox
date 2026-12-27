import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createServer, request } from 'node:http';
import { createServer as createTLS } from 'node:https';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConsole } from '../src/console.mjs';

class Problem extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
function check(ok, status = 400, message = 'Invalid request.') {
  if (!ok) throw new Problem(status, message);
}
const app = 'https://atlas.example.test';
const target = { type: 'qemu', node: 'host-a', vmid: 101 };
const account = (name) => ({
  username: name + '@pve',
  ticket: 'PVE:' + name + '@pve:example',
  expires: Date.now() + 60000,
});
const proxy = { ticket: 'PVEVNC:dummy+/=::sample', port: '5901', password: 'example!' };
const accept = (key) =>
  createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');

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

function dial(front, id, extra = {}, suffix = '') {
  const key = randomBytes(16).toString('base64');
  return new Promise((resolve, reject) => {
    const r = request('http://' + front + '/api/console/ws?id=' + id + suffix, {
      agent: false,
      headers: {
        Cookie: 'app=user',
        Origin: app,
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Protocol': 'binary',
        ...extra,
      },
    });
    r.on('error', reject);
    r.on('upgrade', (res, socket, head) =>
      resolve({ code: res.statusCode, socket, headers: res.headers, head, key }),
    );
    r.on('response', (res) => {
      res.resume();
      resolve({ code: res.statusCode });
    });
    r.end();
  });
}

test('console tickets and WebSocket relay', { timeout: 15000 }, async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'atlas-ws-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const key = join(tmp, 'key.pem'),
    cert = join(tmp, 'cert.pem');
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
  const ca = readFileSync(cert);
  const tls = createTLS({ key: readFileSync(key), cert: ca });
  const upstream = [];
  const greeting = Buffer.from([0x82, 3, 0x41, 0x42, 0x43]);
  const packet = Buffer.from([0x82, 0x83, 1, 2, 3, 4, 0x40, 0x40, 0x40]);
  let badHandshake = false;
  tls.on('upgrade', (req, socket) => {
    upstream.push({ url: new URL(req.url, 'https://local.test'), headers: req.headers });
    socket.on('error', () => socket.destroy());
    socket.on('end', () => socket.end());
    const token = badHandshake ? 'invalid' : accept(req.headers['sec-websocket-key']);
    socket.write(
      Buffer.concat([
        Buffer.from(
          'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
            'Sec-WebSocket-Accept: ' +
            token +
            '\r\nSec-WebSocket-Protocol: binary\r\nSet-Cookie: private=sample\r\n\r\n',
        ),
        greeting,
      ]),
    );
    let all = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      all = Buffer.concat([all, chunk]);
      if (all.equals(packet)) socket.write(greeting);
    });
  });
  const base = 'https://' + (await listen(tls, t));
  const sessions = new Map([
    ['app=user', account('user')],
    ['app=other', account('other')],
  ]);
  const user = sessions.get('app=user');
  const requests = [];
  const options = {
    base,
    ca,
    app,
    Problem,
    check,
    protectedIds: [110],
    pve: async (path, session, form) => {
      requests.push({ path, session, form });
      return proxy;
    },
    getSession: (req) => sessions.get(req.headers.cookie),
  };
  const api = createConsole(options);
  const front = await listen(createServer().on('upgrade', api.upgrade), t);

  await t.test('only allowed guest targets, never a node shell or a protected guest', async () => {
    for (const extra of [
      { type: 'node' },
      { node: '../pve' },
      { vmid: '110' },
      { vmid: 110 },
      { vmid: '101/other' },
      { port: 12 },
    ]) {
      await assert.rejects(api.open(user, { ...target, ...extra }), Problem);
    }
    await assert.rejects(api.open(null, target), Problem);
    assert.equal(requests.length, 0);
  });

  await t.test('limits concurrent reservations per username, including requests still opening', async () => {
    const capped = createConsole(options);
    const reservations = Array.from({ length: 12 }, () => capped.open(account('same'), target));
    await assert.rejects(capped.open(account('same'), target), { status: 429 });
    await Promise.all(reservations);
    const alternate = await capped.open(user, { ...target, type: 'lxc' });
    assert.ok(alternate.id);
    assert.equal(requests.at(-1).path, '/nodes/host-a/lxc/101/vncproxy');
  });

  await t.test('rejects a missing, expired, malformed or cross-session connection', async () => {
    const { id } = await api.open(user, target);
    for (const headers of [
      { Cookie: 'app=other' },
      { Cookie: '' },
      { Origin: 'https://other.example.test' },
      { Origin: '' },
      { 'Sec-WebSocket-Protocol': 'text' },
    ]) {
      assert.ok((await dial(front, id, headers)).code >= 400);
    }
    assert.ok((await dial(front, id, {}, '&port=5902')).code >= 400);
    assert.ok((await dial(front, 'bad')).code >= 400);
    const later = Date.now() + 31000;
    const clock = t.mock.method(Date, 'now', () => later);
    try {
      api.prune();
      assert.ok((await dial(front, id)).code >= 400);
    } finally {
      clock.mock.restore();
    }
    assert.equal(upstream.length, 0);
  });

  await t.test('TLS peer verification and WebSocket accept checks fail closed', async () => {
    const untrusted = createConsole({ ...options, ca: undefined });
    const otherFront = await listen(createServer().on('upgrade', untrusted.upgrade), t);
    assert.equal((await dial(otherFront, (await untrusted.open(user, target)).id)).code, 502);
    assert.equal(upstream.length, 0);
    badHandshake = true;
    try {
      assert.equal((await dial(front, (await api.open(user, target)).id)).code, 502);
    } finally {
      badHandshake = false;
    }
  });

  await t.test('redeems once, relays binary in both directions, closes on logout', async () => {
    const bundle = await api.open(user, target);
    assert.deepEqual(Object.keys(bundle).sort(), ['id', 'password']);
    assert.equal(bundle.password, proxy.password);
    assert.equal(requests.at(-1).path, '/nodes/host-a/qemu/101/vncproxy');
    assert.equal(Number(requests.at(-1).form.websocket), 1);
    const { socket, headers, head, key, code } = await dial(front, bundle.id);
    assert.equal(code, 101);
    assert.equal(headers['sec-websocket-accept'], accept(key));
    assert.equal(headers['sec-websocket-protocol'], 'binary');
    assert.equal(headers['set-cookie'], undefined);
    const last = upstream.at(-1);
    assert.equal(last.url.pathname, '/api2/json/nodes/host-a/qemu/101/vncwebsocket');
    assert.equal(last.url.searchParams.get('vncticket'), proxy.ticket);
    assert.equal(last.url.searchParams.get('port'), proxy.port);
    assert.equal(last.headers.cookie, 'PVEAuthCookie=' + user.ticket);
    assert.ok((await dial(front, bundle.id)).code >= 400);
    let data = head;
    const echoed = new Promise((resolve) =>
      socket.on('data', (chunk) => {
        data = Buffer.concat([data, chunk]);
        if (data.length >= 2 * greeting.length) resolve();
      }),
    );
    socket.write(packet);
    await echoed;
    assert.deepEqual(data, Buffer.concat([greeting, greeting]));
    const closed = once(socket, 'close');
    sessions.delete('app=user');
    api.prune();
    await closed;
  });
});
