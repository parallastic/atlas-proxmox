import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:https';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';
import { createTransferLimits, createTransfers } from '../src/transfers.mjs';
import { buildDisc } from '../public/disc.js';
import { uploadDisc } from '../public/uploads.js';

class Problem extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
function check(condition, status = 400, message = 'Invalid request.') {
  if (!condition) throw new Problem(status, message);
}

test('browser to PVE upload bridge', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'test-atlas-xfer-'));
  const original = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  t.after(() => {
    if (original == null) delete process.env.TMPDIR;
    else process.env.TMPDIR = original;
    rmSync(dir, { recursive: true, force: true });
  });
  const key = join(dir, 'key.pem'),
    cert = join(dir, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-nodes',
      '-newkey',
      'rsa:2048',
      '-days',
      '1',
      '-subj',
      '/CN=example.test',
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
  const seen = [];
  let outcome = 200;
  const upstream = createServer({ key: readFileSync(key), cert: ca }, async (req, res) => {
    const parts = [];
    try {
      for await (const part of req) parts.push(part);
    } catch {
      return;
    }
    seen.push({ url: req.url, method: req.method, headers: req.headers, bytes: Buffer.concat(parts) });
    if (outcome === 'stall') return;
    res.writeHead(outcome, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: outcome === 200 ? 'UPID:node:example' : 'private denial text' }));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => {
    upstream.closeAllConnections();
    upstream.close();
  });
  const base = 'https://127.0.0.1:' + upstream.address().port;
  const app = 'https://atlas.example.test';
  const session = { username: 'operator@pve', ticket: 'PVE:alice:signed', csrf: 'csrf:test' };
  const other = { ...session };
  const reserve = 256 * 1024 * 1024;
  const storage = { active: 1, enabled: 1, content: 'iso,vztmpl,import', avail: 8e9, total: 1e10, used: 0 };
  const calls = [];
  let permitted = true,
    conflict = false,
    target = storage,
    host = { rootfs: { avail: 8e9 } };
  async function pve(path, current) {
    assert.equal(current, session);
    calls.push(path);
    if (path === '/access/permissions?path=%2Fstorage%2Flocal') {
      return { '/storage/local': permitted ? { 'Datastore.AllocateTemplate': 0 } : {} };
    }
    if (path === '/nodes/vmhost/storage/local/status') return target;
    if (path === '/nodes/vmhost/status') {
      assert.equal(current.username, 'root@pam');
      return host;
    }
    assert.match(path, /^\/nodes\/vmhost\/storage\/local\/content\?content=(iso|vztmpl|import)$/);
    return conflict ? [{ volid: 'local:iso/demo.iso' }] : [];
  }
  const env = { ENABLE_UPLOAD: '1', UPLOAD_MAX_BYTES: String(8 * 1024 * 1024) };
  const options = { base, ca, app, pve, Problem, check, isActive: (s) => !s.expired, env };
  const bridge = createTransfers(options);
  const meta = { node: 'vmhost', storage: 'local', content: 'iso', filename: 'demo.iso', size: 3 };
  const bytes = Buffer.from([0, 255, 13]);
  const call = (route, body, query = {}, s = session, target = bridge) => {
    const binary = Buffer.isBuffer(body);
    const data = binary ? body : Buffer.from(JSON.stringify(body ?? {}));
    const req = Readable.from([data]);
    req.method = route === 'status' ? 'GET' : 'POST';
    req.headers = {
      origin: app,
      'content-type': binary ? 'application/octet-stream' : 'application/json',
      'content-length': String(data.length),
    };
    return target.handle(req, s, '/api/upload/' + route, query);
  };
  const status = (id, target) => call('status', null, { id }, session, target);
  async function result(id, target) {
    for (let i = 0; i < 200; i++) {
      const data = await status(id, target);
      if (data.state !== 'sending') return data;
      await wait(10);
    }
    assert.fail('Transfer timeout');
  }
  const expect = (promise, code) =>
    assert.rejects(promise, (err) => err instanceof Problem && err.status === code);

  await t.test('opt in, bounds, type and target validation', async () => {
    assert.equal(createTransfers({ ...options, env: {} }).maxBytes, 68719476736);
    assert.throws(() => createTransfers({ ...options, env: { UPLOAD_MAX_BYTES: '-1' } }));
    await expect(call('start', meta, {}, session, createTransfers({ ...options, env: {} })), 403);
    for (const bad of [
      { node: '..' },
      { storage: '../local' },
      { filename: '../x.iso' },
      { filename: 'test\r\n.iso' },
      { content: 'backup' },
      { filename: 'x.raw' },
      { size: 0 },
      { size: 2.5 },
      { size: '99' },
      { overwrite: true },
    ]) {
      await expect(call('start', { ...meta, ...bad }), 400);
    }
    await expect(call('start', { ...meta, size: bridge.maxBytes + 1 }), 413);
    permitted = false;
    await expect(call('start', meta), 403);
    permitted = true;
    conflict = true;
    await expect(call('start', meta), 409);
    conflict = false;
    assert.equal(seen.length, 0);
  });

  await t.test('zero removes the optional cap and lowering it blocks delivery of an oversized staged upload', async () => {
    const transferLimits = { uploadMaxBytes: 0 };
    const service = createTransfers({ ...options, transferLimits });
    const start = (size) => call('start', { ...meta, size }, {}, session, service);
    await expect(start(64 * 1024 ** 3 + 1), 507); // free space is still required
    await expect(start(Number.MAX_SAFE_INTEGER + 1), 400);
    const { id } = await start(3);
    await call('chunk', bytes, { id, offset: '0' }, session, service);
    transferLimits.uploadMaxBytes = 2;
    await call('finish', { id }, {}, session, service);
    const failed = await result(id, service);
    assert.equal(failed.state, 'failed');
    assert.match(failed.error, /size limit/);
    assert.equal(seen.length, 0);
    await expect(start(3), 413);
    const next = await start(2);
    transferLimits.uploadMaxBytes = 1;
    await expect(call('chunk', bytes.subarray(0, 2), { id: next.id, offset: '0' }, session, service), 413);
    await expect(status(next.id, service), 404);
  });

  await t.test(
    'destination availability, supported content and actual free bytes gate storage-only accounts',
    async () => {
      const exact = reserve + meta.size;
      calls.length = 0;
      for (const [changes, code] of [
        [{ active: 0 }, 409],
        [{ enabled: '0' }, 409],
        [{ content: 'vztmpl' }, 400],
        [{ avail: undefined }, 502],
        [{ avail: 'unknown' }, 502],
        [{ avail: 0 }, 507],
        [{ avail: exact - 1 }, 507],
      ]) {
        target = { ...storage, ...changes };
        await expect(call('start', meta), code);
      }
      target = { ...storage, avail: String(exact) };
      const { id } = await call('start', meta);
      await call('chunk', bytes, { id, offset: '0' });
      target = { ...storage, avail: exact - 1 };
      await call('finish', { id });
      const rejected = await result(id);
      assert.equal(rejected.state, 'failed');
      assert.match(rejected.error, /destination storage.*256 MiB/);
      assert.equal(rejected.sent, 0);
      assert.ok(!calls.includes('/nodes/vmhost/status'));
      assert.equal(seen.length, 0);
      target = storage;
    },
  );

  await t.test(
    'root checks host staging capacity after permissions and again before forwarding',
    async (t) => {
      const login = session.username;
      const original = host;
      t.after(() => {
        session.username = login;
        host = original;
        permitted = true;
      });
      session.username = 'root@pam';
      permitted = false;
      calls.length = 0;
      await expect(call('start', meta), 403);
      assert.deepEqual(calls, ['/access/permissions?path=%2Fstorage%2Flocal']);
      permitted = true;
      host = {};
      await expect(call('start', meta), 502);
      host = { rootfs: { avail: reserve + meta.size - 1, total: 1e10, used: 0 } };
      await expect(call('start', meta), 507);
      calls.length = 0;
      host.rootfs.avail++;
      const { id } = await call('start', meta);
      await call('chunk', bytes, { id, offset: '0' });
      host.rootfs.avail--;
      await call('finish', { id });
      const rejected = await result(id);
      assert.equal(rejected.state, 'failed');
      assert.match(rejected.error, /host.*temporary files.*256 MiB/);
      assert.equal(rejected.sent, 0);
      assert.equal(calls.filter((path) => path === '/nodes/vmhost/status').length, 2);
      assert.equal(seen.length, 0);
    },
  );

  await t.test(
    'single session-bound writer, no visible spool, blocked out-of-order and oversize chunks',
    async () => {
      const { id } = await call('start', meta);
      assert.deepEqual(readdirSync(dir).sort(), ['cert.pem', 'key.pem']);
      await expect(call('start', meta), 409);
      await expect(call('chunk', bytes, { id, offset: '0' }, other), 404);
      await expect(call('cancel', { id }, {}, other), 404);
      await expect(call('status', null, { id }, other), 404);
      await expect(call('chunk', bytes, { id, offset: '1' }), 409);
      await expect(call('finish', { id }), 409);
      await expect(call('chunk', Buffer.alloc(4), { id, offset: '0' }), 413);
      await expect(status(id), 404);
      const next = await call('start', meta);
      await call('cancel', { id: next.id });
      await expect(status(next.id), 404);
    },
  );

  await t.test('expired, short and cancelled streams leave the writer available', async (t) => {
    const now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const one = await call('start', meta);
    await expect(call('chunk', bytes.subarray(0, 2), { id: one.id, offset: '0' }), 400);
    const two = await call('start', meta);
    await call('chunk', bytes, { id: two.id, offset: '0' });
    Date.now.mock.mockImplementation(() => now + 121000);
    await bridge.prune();
    await expect(status(two.id), 404);
    const three = await call('start', meta);
    await call('cancel', { id: three.id });
    assert.equal(seen.length, 0);
  });

  await t.test('overlapping readers cannot claim the same identifier or duplicate a chunk', async () => {
    const results = await Promise.allSettled([call('start', meta), call('start', meta)]);
    assert.equal(results.filter((out) => out.status === 'fulfilled').length, 1);
    assert.equal(results.find((out) => out.status === 'rejected').reason.status, 409);
    const { id } = results.find((out) => out.status === 'fulfilled').value;
    const pending = call('chunk', bytes, { id, offset: '0' });
    await expect(call('chunk', bytes, { id, offset: '0' }), 409);
    await pending;
    await call('cancel', { id });
  });

  await t.test('two exact byte slices become a single authenticated, sized multipart request', async () => {
    const part = Buffer.alloc(4 * 1024 * 1024, 0xa5);
    const { id, chunkSize } = await call('start', { ...meta, size: part.length + bytes.length });
    assert.equal(chunkSize, part.length);
    assert.deepEqual(await call('chunk', part, { id, offset: '0' }), { received: part.length });
    assert.deepEqual(await call('chunk', bytes, { id, offset: String(part.length) }), {
      received: part.length + bytes.length,
    });
    assert.equal((await call('finish', { id })).state, 'sending');
    const info = await result(id);
    assert.equal(info.state, 'done');
    assert.equal(info.upid, 'UPID:node:example');
    assert.equal(info.sent, part.length + bytes.length);
    assert.equal(seen.length, 1);
    const first = seen[0];
    assert.equal(first.method, 'POST');
    assert.equal(first.url, '/api2/json/nodes/vmhost/storage/local/upload');
    assert.equal(first.headers.cookie, 'PVEAuthCookie=' + session.ticket);
    assert.equal(first.headers.csrfpreventiontoken, session.csrf);
    assert.equal(first.headers['content-length'], String(first.bytes.length));
    const boundary = first.headers['content-type'].split('boundary=')[1];
    const count =
      first.bytes.length - Buffer.byteLength('\r\n--' + boundary + '--\r\n') - part.length - bytes.length;
    const head = first.bytes.subarray(0, count).toString();
    assert.match(head, /name="content"\r\n\r\niso\r\n/);
    assert.match(
      head,
      /name="filename"; filename="demo.iso"\r\nContent-Type: application\/octet-stream\r\n\r\n$/i,
    );
    assert.deepEqual(first.bytes.subarray(count, count + part.length), part);
    assert.deepEqual(
      first.bytes.subarray(count + part.length),
      Buffer.concat([bytes, Buffer.from('\r\n--' + boundary + '--\r\n')]),
    );
  });

  await t.test('collision detected after spooling and before forwarding', async () => {
    const { id } = await call('start', meta);
    await call('chunk', bytes, { id, offset: '0' });
    conflict = true;
    await call('finish', { id });
    assert.equal((await result(id)).state, 'failed');
    conflict = false;
    assert.equal(seen.length, 1);
  });

  await t.test('non-ISO templates and images, denial redaction, TLS verification', async () => {
    for (const [content, filename] of [
      ['vztmpl', 'debian-13_amd64.tar.zst'],
      ['import', 'guest.qcow2'],
    ]) {
      const { id } = await call('start', { ...meta, content, filename });
      await call('chunk', bytes, { id, offset: '0' });
      await call('finish', { id });
      assert.equal((await result(id)).state, 'done');
      assert.ok(seen.at(-1).bytes.includes('filename="' + filename + '"'));
    }
    outcome = 403;
    for (const target of [bridge, createTransfers({ ...options, ca: undefined })]) {
      const { id } = await call('start', meta, {}, session, target);
      await call('chunk', bytes, { id, offset: '0' }, session, target);
      await call('finish', { id }, {}, session, target);
      const info = await result(id, target);
      assert.equal(info.state, 'failed');
      assert.doesNotMatch(info.error, /private|csrf|signed|pem|127\.0\.0\.1/i);
    }
    assert.equal(seen.length, 4);
  });

  await t.test('logout and expiry free spool while receiving and while sending', async () => {
    outcome = 'stall';
    for (const send of [false, true]) {
      const { id } = await call('start', meta);
      await call('chunk', bytes, { id, offset: '0' });
      if (send) {
        await call('finish', { id });
        for (let i = 0; i < 100 && seen.length < 5; i++) await wait(10);
        assert.equal(seen.length, 5);
      }
      session.expired = true;
      await bridge.prune();
      session.expired = false;
      await expect(status(id), 404);
    }
    const { id } = await call('start', meta);
    await call('cancel', { id });
    assert.deepEqual(readdirSync(dir).sort(), ['cert.pem', 'key.pem']);
  });

  await t.test('the shared upload policy checks the whole VM ISO and keeps settings separate from staged data', async () => {
    outcome = 200;
    const policy = { ...env, ATLAS_FILE_POLICY: join(dir, 'file-access.json') };
    const transferLimits = createTransferLimits({ ...options, env: policy });
    const service = createTransfers({ ...options, transferLimits });
    const owner = { username: 'root@pam' };
    const setLimit = uploadMaxBytes => transferLimits.handle(owner, {
      revision: transferLimits.view(owner).transferLimits.revision, uploadMaxBytes, listingMaxEntries: 100000,
    });
    const blob = buildDisc([new File(['x'], 'small.txt')]);
    let volid;
    async function request(path, body) {
      const { pathname, searchParams } = new URL(path, app);
      if (pathname === '/api/manage/content') return [{ volid, size: blob.size }];
      if (pathname === '/api/upload/status') return result(searchParams.get('id'), service);
      if (pathname === '/api/upload/start') {
        assert.equal(body.size, blob.size);
        volid = body.storage + ':iso/' + body.filename;
      }
      const data = body instanceof Blob ? Buffer.from(await body.arrayBuffer()) : body;
      return call(pathname.split('/').at(-1), data, Object.fromEntries(searchParams), session, service);
    }
    const upload = () => uploadDisc(request, { node: meta.node, storage: meta.storage, vmid: 101, blob });
    const count = seen.length;
    setLimit(blob.size - 1);
    await expect(upload(), 413);
    assert.equal(seen.length, count);
    setLimit(blob.size);
    assert.equal(await upload(), volid);
    assert.ok(seen.at(-1).bytes.includes(Buffer.from(await blob.arrayBuffer())));
    assert.equal(createTransferLimits({ ...options, env: policy }).uploadMaxBytes, blob.size);
    assert.deepEqual(readdirSync(dir).sort(), ['cert.pem', 'file-access.json.transfers', 'key.pem']);
  });
});
