import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { loginSource, createLimit } from '../src/login-limit.mjs';
import { createAtlas } from '../server.mjs';
const req = (ip, peer = '127.0.0.1') => ({
  socket: { remoteAddress: peer },
  headers: { 'x-forwarded-for': ip },
});

test('only the local proxy can supply the final network hop when explicitly enabled', () => {
  assert.equal(loginSource(req('203.0.113.1'), false), '127.0.0.1');
  assert.equal(loginSource(req('203.0.113.1', '192.0.2.2'), true), '192.0.2.2');
  assert.equal(loginSource(req('203.0.113.1, 2001:db8::1'), true), '2001:db8::1');
  assert.equal(loginSource(req('203.0.113.1, unknown'), true), '127.0.0.1');
});
test('a throttled source cannot spend other clients’ allowance or extend a fixed window', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const take = createLimit(true),
    first = req('192.0.2.1'),
    second = req('192.0.2.2');
  for (let i = 0; i < 6; i++) assert.equal(take(first, 'a@pam'), 0);
  for (let i = 0; i < 150; i++) assert.equal(take(first, 'A@pam'), 60);
  for (let i = 0; i < 2; i++) assert.equal(take(second, 'a@pam'), 0);
  assert.equal(take(req('192.0.2.3'), 'a@pam'), 60);
  assert.equal(take(second, 'b@pam'), 0);
  t.mock.timers.tick(59001);
  assert.equal(take(first, 'a@pam'), 1);
  t.mock.timers.tick(999);
  assert.equal(take(first, 'a@pam'), 0);
});
test('HSTS follows the configured origin on success and errors', async (t) => {
  for (const secure of [true, false]) {
    const app = createAtlas({
      PVE_URL: 'https://pve.example.test',
      PUBLIC_ORIGIN: secure ? 'https://atlas.example.test' : 'http://localhost:8787',
    });
    app.listen(0, '127.0.0.1');
    await once(app, 'listening');
    t.after(() => {
      app.close();
      app.closeAllConnections();
    });
    for (const path of ['/api/config', '/absent']) {
      const res = await fetch('http://127.0.0.1:' + app.address().port + path);
      assert.equal(res.headers.get('strict-transport-security'), secure ? 'max-age=31536000' : null);
      await res.text();
    }
  }
});
