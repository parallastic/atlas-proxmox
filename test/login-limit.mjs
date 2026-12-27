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
  assert.equal(loginSource(req('203.0.113.1', '::ffff:127.0.0.1'), true), '203.0.113.1');
  assert.equal(loginSource(req('203.0.113.1', '::1'), true), '203.0.113.1');
});
test('a remote proxy must match the exact peer and append one valid final address', () => {
  const proxy = '192.0.2.42';
  const header = '203.0.113.1, 2001:db8::1';
  assert.equal(loginSource(req(header, proxy), false), proxy);
  assert.equal(loginSource(req(header, proxy), false, proxy), '2001:db8::1');
  assert.equal(loginSource(req(header, '::ffff:c000:22a'), false, proxy), '2001:db8::1');
  for (const peer of ['192.0.2.41', '127.0.0.1', '::1', '::ffff:0:c000:22a'])
    assert.equal(loginSource(req(header, peer), false, proxy), peer);
  for (const value of [undefined, ['192.0.2.101'], '', 'unknown', '203.0.113.1, ', '203.0.113.1, text',
    '203.0.113.1:1234', '[2001:db8::1]', 'fe80::1%eth0'])
    assert.equal(loginSource(req(value, proxy), false, proxy), proxy);
});
test('invalid or conflicting proxy settings fail at startup before accepting connections', () => {
  const env = { PVE_URL: 'https://pve.example.test', PUBLIC_ORIGIN: 'https://atlas.example.test' };
  for (const literal of ['proxy.test', '10.0.0.0/8', '192.0.2.1:443', '192.0.2.2,192.0.2.3',
    ' 192.0.2.2', '192.0.2.2 ', '::', '0.0.0.0', '127.0.0.1', '::1', '::ffff:127.0.0.1',
    '224.0.0.1', 'ff02::1', 'fe80::1%eth0', '[2001:db8::2]'])
    assert.throws(() => createAtlas({ ...env, ATLAS_TRUSTED_PROXY_IP: literal }), /ATLAS_TRUSTED_PROXY_IP/);
  assert.throws(() => createAtlas({ ...env, ATLAS_LOCAL_PROXY: '1', ATLAS_TRUSTED_PROXY_IP: '10.0.0.42' }),
    /ATLAS_LOCAL_PROXY/);
});
test('trusted proxy clients share account, source and global limits across equivalent IP spellings', () => {
  const take = createLimit(false, '2001:0db8:0:0:0:0:0:aa');
  const client = ip => req(ip, '2001:db8::aa');
  for (let i = 0; i < 6; i++) assert.equal(take(client('192.0.2.1'), 'first'), 0);
  assert.ok(take(client('::ffff:192.0.2.1'), 'FIRST') > 0);
  for (let i = 0; i < 2; i++) assert.equal(take(client('192.0.2.2'), 'first'), 0);
  assert.ok(take(client('192.0.2.3'), 'first') > 0);
  for (let i = 0; i < 40; i++) assert.equal(take(client('2001:0db8::2'), 'user' + i), 0);
  assert.ok(take(client('2001:db8::2'), 'another') > 0);
  for (let i = 0; i < 72; i++) assert.equal(take(client('203.0.113.' + i), 'different' + i), 0);
  assert.ok(take(client('192.0.2.99'), 'last') > 0);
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
