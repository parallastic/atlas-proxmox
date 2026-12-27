import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createTLS } from 'node:https';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { createAtlas } from '../server.mjs';

async function listen(server, t) {
  const sockets = new Set();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    for (const s of sockets) s.destroy();
    server.close();
  });
  return '127.0.0.1:' + server.address().port;
}

test('container and node terminals through the Atlas API and two WebSockets', { timeout: 15000 }, async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'atlas-term-'));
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
  const target = { node: 'lab', type: 'lxc', vmid: 123 };
  const origin = 'https://atlas.example.test';
  const login = 'PVE:operator@pve:fixture';
  const ticket = 'PVEVNC:fixture+/=::opaque';
  const proxy = { user: 'operator@pve', ticket, port: '5901' };
  const requests = [],
    streams = [];
  let reply = proxy,
    status = 200,
    acl = {},
    badGreeting = false;
  const tls = createTLS({ key: readFileSync(key), cert: readFileSync(cert) }, async (req, res) => {
    let body = '';
    for await (const bytes of req) body += bytes;
    if (req.url === '/api2/json/access/ticket') {
      const username = new URLSearchParams(body).get('username');
      return res.end(
        JSON.stringify({
          data: { ticket: 'PVE:' + username + ':fixture', username, CSRFPreventionToken: 'csrf' },
        }),
      );
    }
    requests.push({ method: req.method, path: req.url, headers: req.headers, body });
    res.writeHead(status);
    res.end(JSON.stringify({ data: req.url.startsWith('/api2/json/access/permissions?') ? acl : reply }));
  });
  const wss = new WebSocketServer({ server: tls, perMessageDeflate: false });
  wss.on('connection', (socket, req) => {
    const input = [];
    streams.push({ socket, headers: req.headers, path: req.url, input });
    socket.on('error', () => {});
    socket.on('message', (data) => {
      input.push(data);
      if (input.length === 1) {
        if (badGreeting) return socket.send(Buffer.from('DENIED ' + ticket));
        socket.send(Buffer.from('O'));
        socket.send(Buffer.from('Klogin: '));
      } else socket.send(data);
    });
  });
  const pve = 'https://' + (await listen(tls, t));
  const env = {
    PUBLIC_ORIGIN: origin,
    PVE_CA_FILE: cert,
    PVE_URL: pve,
    ENABLE_CONSOLE: '1',
    ENABLE_NODE_SHELL: '1',
    ATLAS_ACCESS_POLICY: join(tmp, 'shell-policy.json'),
  };
  const host = await listen(createAtlas(env), t);
  const api = async (path, body, cookie = '', domain = host) => {
    const response = await fetch('http://' + domain + '/api/' + path, {
      method: 'POST',
      headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return {
      status: response.status,
      data: await response.json(),
      cookie: response.headers.get('set-cookie')?.split(';')[0],
    };
  };
  const signIn = async (domain = host) =>
    (await api('login', { username: proxy.user, password: 'fixture' }, '', domain)).cookie;
  const cookie = await signIn(),
    alternate = await signIn();
  const reserve = async () => (await api('terminal', target, cookie)).data;
  function connect(id, token = cookie, site = origin) {
    return new WebSocket('ws://' + host + '/api/terminal/ws?id=' + id, {
      headers: { Origin: site, Cookie: token },
    });
  }

  await t.test(
    'serves the terminal renderer, fit add-on, fonts and licenses locally only after sign-in',
    async () => {
      const prefix = 'http://' + host + '/terminal/';
      for (const [file, mime] of Object.entries({
        'xterm.mjs': 'text/javascript',
        'fit.mjs': 'text/javascript',
        'xterm.css': 'text/css',
        'mono.woff2': 'font/woff2',
        'mono-bold.woff2': 'font/woff2',
        'jetbrains-mono.txt': 'text/plain',
        'xterm.txt': 'text/plain',
        'addon-fit.txt': 'text/plain',
      })) {
        const anon = await fetch(prefix + file);
        assert.equal(anon.status, 401);
        await anon.arrayBuffer();
        const live = await fetch(prefix + file, { headers: { Cookie: cookie } });
        assert.equal(live.status, 200, file);
        assert.equal(live.headers.get('content-type').split(';')[0], mime, file);
        assert.ok((await live.arrayBuffer()).byteLength > 128);
      }
    },
  );

  await t.test('allows only enabled LXC console access through PVE', async () => {
    for (const changes of [
      { type: 'qemu' },
      { type: 'node' },
      { vmid: '../bad' },
      { node: '..' },
      { port: 5900 },
      { command: 'extra' },
    ])
      assert.equal((await api('terminal', { ...target, ...changes }, cookie)).status, 400);
    assert.equal((await api('terminal', target)).status, 401);
    const disabled = await listen(createAtlas({ ...env, ENABLE_CONSOLE: '0' }), t);
    assert.equal((await api('terminal', target, await signIn(disabled), disabled)).status, 403);
    assert.equal(requests.length, 0);
    status = 403;
    const denied = await api('terminal', target, cookie);
    assert.equal(denied.status, 403);
    assert.ok(!JSON.stringify(denied.data).includes(ticket));
    status = 200;
    for (const invalid of [{ ticket: login }, { ticket: 'bad\nvalue' }, { user: '' }, { port: 'bad' }]) {
      reply = { ...proxy, ...invalid };
      assert.equal((await api('terminal', target, cookie)).status, 502);
    }
    reply = proxy;
    assert.equal(streams.length, 0);
    const req = requests.at(-1);
    assert.equal(req.path, '/api2/json/nodes/lab/lxc/123/termproxy');
    assert.equal(req.method, 'POST');
    assert.equal(req.body, '');
    assert.equal(req.headers.cookie, 'PVEAuthCookie=' + login);
    assert.equal(req.headers.csrfpreventiontoken, 'csrf');
  });
  await t.test('rejects a foreign origin, another session, query changes and expired reservations', async () => {
    const { id } = await reserve();
    for (const args of [
      [id, alternate],
      [id, ''],
      [id, cookie, 'https://other.example.test'],
      [id + '&vmid=234'],
    ]) {
      const ws = connect(...args);
      const [err] = await once(ws, 'error');
      assert.match(err.message, /403/);
    }
    const later = Date.now() + 31000;
    const clock = t.mock.method(Date, 'now', () => later);
    try {
      assert.match((await once(connect(id), 'error'))[0].message, /403/);
    } finally {
      clock.mock.restore();
    }
    assert.equal(streams.length, 0);
  });
  await t.test('does not forward authentication failure text', async () => {
    badGreeting = true;
    const ws = connect((await reserve()).id);
    const messages = [];
    ws.on('message', (data) => messages.push(data));
    await once(ws, 'close');
    assert.deepEqual(messages, []);
    badGreeting = false;
  });
  await t.test('concurrent openings share the twelve-reservation cap per account across tabs', async () => {
    const separate = await listen(createAtlas(env), t);
    const a = await signIn(separate),
      b = await signIn(separate);
    const results = await Promise.all(
      Array.from({ length: 13 }, (_, index) => api('terminal', target, index % 2 ? a : b, separate)),
    );
    assert.deepEqual(results.map((r) => r.status).sort(), [...Array(12).fill(200), 429]);
    await api('logout', {}, a, separate);
    assert.equal((await api('terminal', target, b, separate)).status, 200);
    await api('logout', {}, b, separate);
  });
  await t.test('forwards only terminal data after auth and encodes input and geometry', async () => {
    const reservation = await reserve();
    assert.deepEqual(Object.keys(reservation), ['id']);
    const ws = connect(reservation.id);
    const messages = [];
    const greeting = new Promise((resolve) =>
      ws.on('message', (chunk, binary) => {
        messages.push([chunk.toString(), binary]);
        if (messages.length === 2) resolve();
      }),
    );
    await greeting;
    assert.deepEqual(messages, [
      ['ready', false],
      ['login: ', true],
    ]);
    assert.match((await once(connect(reservation.id), 'error'))[0].message, /403/);
    const upstream = streams.at(-1);
    const url = new URL(upstream.path, pve);
    assert.equal(url.pathname, '/api2/json/nodes/lab/lxc/123/vncwebsocket');
    assert.equal(url.searchParams.get('vncticket'), ticket);
    assert.equal(url.searchParams.get('port'), '5901');
    assert.equal(upstream.headers.cookie, 'PVEAuthCookie=' + login);
    assert.equal(upstream.headers['sec-websocket-protocol'], 'binary');
    assert.equal(upstream.input[0].toString(), proxy.user + ':' + ticket + '\n');
    ws.send(JSON.stringify({ cols: 118, rows: 40 }));
    assert.equal((await once(ws, 'message'))[0].toString(), '1:118:40:');
    ws.send(Buffer.from('Ω✓'));
    assert.equal((await once(ws, 'message'))[0].toString(), '0:5:Ω✓');
    const pasted = Buffer.alloc(4100, 97);
    const echoed = [];
    const finished = new Promise((resolve) =>
      ws.on('message', (chunk) => {
        echoed.push(chunk);
        if (echoed.length === 3) resolve();
      }),
    );
    ws.send(pasted);
    await finished;
    assert.deepEqual(
      echoed.map((b) => b.toString().slice(0, 7)),
      ['0:2048:', '0:2048:', '0:4:aaa'],
    );
    const count = upstream.input.length;
    ws.send(JSON.stringify({ cols: 120, rows: -3 }));
    await once(ws, 'close');
    assert.equal(upstream.input.length, count);
  });
  await t.test('fast keys preserve every byte, Ctrl+C, split UTF-8 and 32 KiB bracketed pastes', async () => {
    const ws = connect((await reserve()).id);
    const first = await once(ws, 'message');
    assert.equal(first[0].toString(), 'ready');
    const upstream = streams.at(-1);
    ws.send(JSON.stringify({ flow: 1 }));
    let offset = 1;
    const inputs = [
      ...Array.from({ length: 256 }, (_, n) => Buffer.from([n])),
      Buffer.from('\x1b[200~' + 'x'.repeat(2039) + '🦋🌿'.repeat(3800) + '\n\x1b[201~'),
      Buffer.alloc(32768, 117),
      Buffer.alloc(65536, 99),
    ];
    const seen = new Promise((resolve) => {
      const total = inputs.reduce((n, b) => n + Math.ceil(b.length / 2048), 0);
      upstream.socket.on('message', () => {
        if (upstream.input.length === total + 1) resolve();
      });
    });
    for (const b of inputs) ws.send(b);
    await seen;
    for (const value of inputs) {
      for (let i = 0; i < value.length; i += 2048) {
        const part = value.subarray(i, i + 2048);
        assert.deepEqual(upstream.input[offset++], Buffer.concat([Buffer.from('0:' + part.length + ':'), part]));
      }
    }
    ws.close();
    await once(ws, 'close');
  });
  await t.test('parser pressure pauses large output, still accepts interrupts and resumes in order', async () => {
    const ws = connect((await reserve()).id);
    const upstreamReady = once(ws, 'message');
    const received = [];
    let size = 0;
    let ready, firstWindow;
    const banner = new Promise((r) => (ready = r));
    const stalled = new Promise((r) => (firstWindow = r));
    const step = 128 * 1024;
    const incoming = Buffer.alloc(4 * step, 97);
    ws.on('message', (chunk, binary) => {
      if (!binary) return;
      if (chunk.toString('utf8', 0, 7) === 'login: ') {
        ready();
        return;
      }
      received.push(chunk);
      size += chunk.length;
      if (size >= 4 * step) firstWindow();
    });
    await upstreamReady;
    await banner;
    const upstream = streams.at(-1).socket;
    const resize = once(ws, 'message');
    ws.send(JSON.stringify({ flow: 1 }));
    ws.send(JSON.stringify({ cols: 99, rows: 35 }));
    assert.equal((await resize)[0].toString(), '1:99:35:');
    const previous = 7 + size;
    received.length = size = 0;
    upstream.send(incoming);
    await stalled;
    const interrupt = once(upstream, 'message');
    ws.send(Buffer.from([3]));
    assert.deepEqual((await interrupt)[0], Buffer.from('0:1:\x03'));

    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(size, 4 * step);
    const resumed = once(ws, 'message');
    ws.send(JSON.stringify({ ack: 4 * step + previous }));
    await resumed;
    assert.deepEqual(Buffer.concat(received), Buffer.concat([incoming, Buffer.from('0:1:\x03')]));
    ws.send(JSON.stringify({ ack: 6 }));
    await once(ws, 'close');
  });
  await t.test('racing reservations cannot mirror the same LXC even across sessions', async () => {
    const [a, b] = await Promise.all([reserve(), reserve()]);
    const first = connect(a.id);
    await once(first, 'message');
    assert.match((await once(connect(b.id), 'error'))[0].message, /403/);
    assert.equal((await api('terminal', target, alternate)).status, 409);
    first.close();
    await once(first, 'close');
  });
  await t.test('logout closes both ends and invalidates unused reservations', async () => {
    const ws = connect((await reserve()).id);
    await once(ws, 'message');
    assert.equal((await api('terminal', target, alternate)).status, 409);
    const reserved = (await api('terminal', { ...target, vmid: 124 }, cookie)).data;
    assert.match(reserved.id, /^[\w-]{43}$/);
    const done = Promise.all([once(ws, 'close'), once(streams.at(-1).socket, 'close')]);
    assert.equal((await api('logout', {}, cookie)).status, 200);
    await done;
    assert.match((await once(connect(reserved.id), 'error'))[0].message, /403/);
  });

  const node = { node: 'lab-2', type: 'node' };
  const nodePath = '/nodes/lab-2';
  const permissions = '/api2/json/access/permissions?path=%2Fnodes%2Flab-2';
  const shell = () => api('terminal', node, alternate);
  await t.test(
    'node shells need both switches and a valid node, accepting no command or identity overrides',
    async () => {
      const before = requests.length;
      for (const change of [
        { vmid: 101 },
        { username: 'root' },
        { cmd: 'login' },
        { 'cmd-opts': 'extra' },
        { port: 5902 },
        ...['', 'a..b', '../other', '_bad', 'foo-', '127.0.0.1', 'x'.repeat(64), null, ['lab']].map((node) => ({
          node,
        })),
      ])
        assert.equal((await api('terminal', { ...node, ...change }, alternate)).status, 400);
      for (const disabled of [{ ENABLE_NODE_SHELL: '0' }, { ENABLE_CONSOLE: '0' }]) {
        const endpoint = await listen(createAtlas({ ...env, ...disabled }), t);
        assert.equal((await api('terminal', node, await signIn(endpoint), endpoint)).status, 403);
      }
      assert.equal(requests.length, before);
    },
  );
  await t.test(
    'only the node-specific Sys.Console grant and the same Proxmox identity can open a shell',
    async () => {
      const before = requests.length;
      for (const invalid of [
        {},
        { '/nodes/lab': { 'Sys.Console': 1 } },
        { [nodePath]: { 'VM.Console': 1 } },
        { [nodePath]: { 'Sys.Console': null } },
      ]) {
        acl = invalid;
        assert.equal((await shell()).status, 403);
      }
      assert.ok(requests.slice(before).every((req) => req.path === permissions && req.method === 'GET'));
      acl = { [nodePath]: { 'Sys.Console': 0 } };
      for (const invalid of [{ user: 'root@pam' }, { port: 22 }, { ticket: login }]) {
        reply = { ...proxy, ...invalid };
        assert.equal((await shell()).status, 502);
      }
      reply = proxy;
      const { status: code, data } = await shell();
      assert.equal(code, 200);
      assert.deepEqual(Object.keys(data), ['id']);
      const req = requests.at(-1);
      assert.equal(req.path, '/api2/json/nodes/lab-2/termproxy');
      assert.equal(req.method, 'POST');
      assert.equal(req.body, '');
      assert.equal(req.headers.cookie, 'PVEAuthCookie=' + login);
      assert.equal(req.headers.csrfpreventiontoken, 'csrf');
      const count = streams.length;
      acl = {};
      assert.match((await once(connect(data.id, alternate), 'error'))[0].message, /403/);
      assert.equal(requests.at(-1).path, permissions);
      acl = { [nodePath]: { 'Sys.Console': 1 } };
      assert.match((await once(connect(data.id, alternate), 'error'))[0].message, /403/);
      assert.equal(streams.length, count);
    },
  );
  await t.test(
    'the native node login is relayed without automated input and disabling shells drops only node connections',
    async () => {
      const admin = (await api('login', { username: 'root@pam', password: 'fixture' })).cookie;
      const toggle = async (shell) => {
        const { data: current } = await api('host-access', {}, admin);
        const saved = await api(
          'host-access',
          {
            revision: current.revision,
            enabled: current.enabled,
            sudo: current.sudo,
            shell,
            rows: current.rows.map(({ userid, mode }) => ({ userid, mode })),
            confirm: true,
          },
          admin,
        );
        assert.equal(saved.status, 200);
      };
      const guest = connect((await api('terminal', target, alternate)).data.id, alternate);
      await once(guest, 'message');
      const { id } = (await shell()).data;
      const ws = connect(id, alternate);
      const got = [];
      await new Promise((resolve) =>
        ws.on('message', (chunk, binary) => {
          got.push([chunk.toString(), binary]);
          if (got.length === 2) resolve();
        }),
      );
      assert.deepEqual(got, [
        ['ready', false],
        ['login: ', true],
      ]);
      assert.equal(requests.at(-1).path, permissions);
      const upstream = streams.at(-1);
      const url = new URL(upstream.path, pve);
      assert.equal(url.pathname, '/api2/json/nodes/lab-2/vncwebsocket');
      assert.equal(url.searchParams.get('vncticket'), ticket);
      assert.equal(upstream.headers.cookie, 'PVEAuthCookie=' + login);
      assert.deepEqual(upstream.input, [Buffer.from(proxy.user + ':' + ticket + '\n')]);
      ws.send(Buffer.from('a'));
      assert.equal((await once(ws, 'message'))[0].toString(), '0:1:a');
      const pending = (await shell()).data.id;
      const closed = Promise.all([once(ws, 'close'), once(upstream.socket, 'close')]);
      await toggle(false);
      await closed;
      assert.equal((await shell()).status, 403);
      assert.match((await once(connect(pending, alternate), 'error'))[0].message, /403/);
      guest.send(Buffer.from('b'));
      assert.equal((await once(guest, 'message'))[0].toString(), '0:1:b');
      guest.close();
      await toggle(true);
      assert.equal((await shell()).status, 200);
      await api('logout', {}, alternate);
    },
  );
});
