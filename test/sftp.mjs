import { testHostKey } from './ssh-host-key.js';
import test from 'node:test';
import { Readable, Writable } from 'node:stream';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, symlinkSync, mkdirSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import ssh2 from 'ssh2';
import { SFTP } from 'ssh2/lib/protocol/SFTP.js';
import { createServer } from 'node:https';
import { createAtlas } from '../server.mjs';
import { createFiles } from '../src/sftp.mjs';
import { packageCommand } from '../src/package-runner.mjs';
import { readerProgram } from '../src/lxc-read-only.mjs';

const { Server, Client, utils } = ssh2;
class Problem extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
function check(ok, status = 400, message = 'Invalid request.') {
  if (!ok) throw new Problem(status, message);
}

// In-memory SFTP fixture. No system accounts, shell access or guest filesystem.
const attrs = (size = 0, mode = 0o100644) => ({ size, mode, uid: 123, gid: 456, mtime: 100, atime: 100 });
function serve(s, files, gate) {
  const handles = new Map();
  let next = 0;
  const handle = (id, path) => {
    const h = String(++next);
    handles.set(h, path);
    s.handle(id, Buffer.from(h));
  };
  const stat = (id, path) =>
    files.has(path) ? s.attrs(id, files.get(path).attrs) : s.status(id, 2, 'private error');
  s.on('error', () => {});
  s.on('REALPATH', (id, path) =>
    s.name(id, [
      {
        filename: path === '.' ? '/home' : gate.redirect?.(path) ?? path.replace(/^\/alias(?=\/|$)/, '/home'),
        longname: '',
        attrs: attrs(0, 0o40755),
      },
    ]),
  );
  s.on('OPENDIR', (id, path) => path === '/lost+found' ? s.status(id, 3) : handle(id, path));
  s.on('READDIR', (id, h) => {
    const dir = handles.get(String(h));
    if (dir === 'listed') return s.status(id, 1);
    handles.set(String(h), 'listed');
    const prefix = dir === '/' ? '/' : dir + '/';
    const entries = [...files]
      .filter(([path]) => path.startsWith(prefix) && path.lastIndexOf('/') === prefix.length - 1)
      .map(([path, f]) => ({
        filename: path.slice(prefix.length),
        longname: path === '/home/test.txt' ? '-rw-r--r--    1 demo  www-data   3 Feb  3 12:00 test.txt' : '',
        attrs: f.attrs,
      }));
    gate.onList?.(dir, entries);
    if (!entries.length) return s.status(id, 1);
    s.name(id, entries);
  });
  s.on('LSTAT', (id, path) => {
    if (path === '/home/no-permission') return s.status(id, 3);
    if (path === '/home/connection-lost') return s.status(id, 7, 'private error');
    gate.onStat?.(path);
    stat(id, path);
  });
  s.on('MKDIR', (id, path, options) => {
    if (files.has(path)) return s.status(id, 4);
    files.set(path, { attrs: attrs(0, 0o40000 | options.mode) });
    s.status(id, 0);
  });
  s.on('FSTAT', (id, h) => stat(id, handles.get(String(h))));
  s.on('FSETSTAT', (id, h, values) => {
    const file = files.get(handles.get(String(h)));
    for (const key of ['uid', 'gid', 'mode']) if (values[key] != null) file.attrs[key] = values[key];
    file.attrs.mode |= 0o100000;
    s.status(id, 0);
  });
  s.on('OPEN', (id, path, flags, values) => {
    if (flags & utils.sftp.OPEN_MODE.CREAT) {
      if (files.has(path) || !(flags & utils.sftp.OPEN_MODE.EXCL)) return s.status(id, 4);
      files.set(path, { attrs: attrs(0, 0o100000 | values.mode), data: Buffer.alloc(0) });
    }
    if (!files.has(path)) return s.status(id, 2);
    handle(id, path);
  });
  s.on('READ', async (id, h, offset, length) => {
    const f = files.get(handles.get(String(h)));
    if (gate.pause && (await gate.pause(offset, length)) === false) return;
    if (offset >= f.data.length) return s.status(id, 1);
    s.data(id, f.data.subarray(offset, offset + length));
  });
  s.on('WRITE', (id, h, offset, data) => {
    const f = files.get(handles.get(String(h)));
    if (gate.denyWriteAt !== undefined && offset >= gate.denyWriteAt) return s.status(id, 3);
    if (offset !== f.data.length) return s.status(id, 4);
    if (gate.buffer) {
      data.copy(gate.buffer, offset);
      f.data = gate.buffer.subarray(0, offset + data.length);
    } else f.data = Buffer.concat([f.data, data]);
    f.attrs.size = f.data.length;
    s.status(id, 0);
  });
  s.on('CLOSE', (id, h) => {
    handles.delete(String(h));
    s.status(id, 0);
  });
  s.on('RENAME', (id, from, to) => {
    if (to === '/home/concurrent') files.set(to, { attrs: attrs(4), data: Buffer.from('kept') });
    if (to === '/mnt/external') return s.status(id, 4);
    if (!files.has(from)) return s.status(id, 2);
    if (files.has(to)) return s.status(id, 4);
    files.set(to, files.get(from));
    files.delete(from);
    s.status(id, 0);
  });
  s.on('EXTENDED', (id, ext, data) => {
    if (ext !== 'posix-rename@openssh.com') return s.status(id, 8);
    const n = data.readUInt32BE(0);
    const from = data.subarray(4, 4 + n).toString(),
      to = data.subarray(8 + n).toString();
    if (!files.has(from)) return s.status(id, 2);
    files.set(to, files.get(from));
    files.delete(from);
    s.status(id, 0);
  });
  s.on('REMOVE', (id, path) => {
    if (!files.get(path)?.removable) assert.match(path, /^\/home\/(?:nested\/)?\.atlas-[a-f0-9]+\.tmp$/);
    if (gate.denyRemoval) return s.status(id, 3, 'private error');
    s.status(id, files.delete(path) ? 0 : 2);
  });
  s.on('RMDIR', (id, path) => {
    assert.equal(files.get(path)?.attrs.mode & 0o170000, 0o040000);
    if (gate.denyRemoval) return s.status(id, 3, 'private error');
    if ([...files.keys()].some((name) => name.startsWith(path + '/'))) return s.status(id, 4);
    files.delete(path);
    s.status(id, 0);
  });
}

test('guest file bridge', { timeout: 20000 }, async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'atlas-sftp-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const pair = testHostKey();
  const hostKey =
    'SHA256:' +
    createHash('sha256').update(Buffer.from(pair.public.trim().split(/\s+/)[1], 'base64')).digest('base64').replace(/=+$/, '');
  const files = new Map([
    ['/home/test.txt', { attrs: attrs(3), data: Buffer.from('one') }],
    ['/home/other', { attrs: attrs(0, 0o120777) }],
    ['/home/large', { attrs: attrs(64 * 1024 ** 3 + 1) }],
  ]);
  const peers = new Set();
  const gate = {};
  const commands = [];
  let lastRoot;
  let auth = 0,
    running = true,
    permitted = true;
  const server = new Server({ hostKeys: [pair.private] }, (client) => {
    client.setNoDelay(true);
    peers.add(client);
    client.on('close', () => peers.delete(client));
    client.on('error', () => {});
    client.on('authentication', (ctx) => {
      auth++;
      if (ctx.method === 'password' && ['tester', 'root'].includes(ctx.username) && ctx.password === 'sample') {
        if (ctx.username === 'root') lastRoot = client;
        ctx.accept();
      } else ctx.reject();
    });
    client.on('ready', () =>
      client.on('session', (accept) => {
        const session = accept();
        session.on('pty', (accept, _reject, pty) => {
          gate.pty = pty;
          accept();
        });
        session.on('sftp', (acceptSftp) => serve(acceptSftp(), files, gate));
        session.on('exec', (open, reject, info) => {
          commands.push(info.command);
          const channel = open();
          channel.on('error', () => {});
          if (
            info.command === '/usr/bin/lxc-attach -n 102 --clear-env -- /usr/bin/script -qec /bin/login /dev/null' ||
            info.command === '/usr/bin/sudo -n -- /usr/local/libexec/atlas-host login 102' ||
            /^(?:\/usr\/sbin\/pct enter|\/usr\/bin\/sudo -n -- \/usr\/local\/libexec\/atlas-host shell) [0-9]+$/.test(
              info.command,
            )
          ) {
            channel.on('data', (data) => channel.write(data));
            channel.on('end', () => channel.close());
            return;
          }
          if (gate.helper && info.command.endsWith('atlas-host check')) {
            channel.write(JSON.stringify(gate.helper));
            channel.exit(0);
            channel.end();
            return;
          }
          if (gate.disk) {
            const parts = [];
            channel.on('data', (part) => parts.push(part));
            channel.on('end', () => {
              const run = gate.disk(info.command, Buffer.concat(parts).toString());
              channel.stderr.write('private failure details');
              channel.write(run.stdout);
              channel.exit(run.status);
              channel.end();
            });
            return;
          }
          if (gate.report !== undefined) {
            channel.write(gate.report);
            channel.exit(0);
            channel.end();
            return;
          }
          if (gate.python) {
            assert.equal(
              info.command,
              "/usr/sbin/pct exec 102 -- /usr/bin/python3 -I -S -c '" + readerProgram + "'",
            );
            let input = '';
            channel.on('data', (data) => {
              input += data.toString();
              if (!input.endsWith('\n')) return;
              channel.write(JSON.stringify(gate.python(JSON.parse(input))));
              channel.exit(0);
              channel.end();
            });
            return;
          }
          if (gate.fail) {
            channel.stderr.write('private failure');
            channel.exit(1);
            channel.end();
            return;
          }
          const transport = {
            _protocol: {
              _remoteIdentRaw: 'SSH-2.0-Test',
              channelData: (_, data) => channel.write(data),
              channelClose: () => channel.close(),
            },
          };
          const endpoint = new SFTP(
            transport,
            {
              type: 'session',
              incoming: {},
              outgoing: { state: 'open', id: 0, window: Number.MAX_SAFE_INTEGER, packetSize: 32768 },
            },
            { server: true },
          );
          serve(endpoint, files, gate);
          channel.on('data', (data) => endpoint.push(data));
          channel.once('end', () => endpoint.push(null));
        });
      }),
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const peer of peers) peer.end();
    server.close();
  });
  const target = { host: '127.0.0.1', port: server.address().port, hostKey };
  const file = join(tmp, 'guests.json');
  const opts = {
    env: { SFTP_TARGETS_FILE: file, PROTECTED_IDS: '102' },
    Problem,
    check,
    isActive: (s) => s && !s.expired,
    async pve(path) {
      if (path === '/cluster/resources?type=vm')
        return [101, 102, 201].map((vmid) => ({ type: 'lxc', vmid, status: running ? 'running' : 'stopped' }));
      if (path === '/access/permissions?path=%2Fvms%2F101')
        return { '/vms/101': permitted ? { 'VM.Console': 0 } : {} };
      throw new Error('Unexpected call');
    },
  };
  const session = { username: 'admin@pve' };
  const creds = { vmid: 101, username: 'tester', password: 'sample' };
  const path = '/home/test.txt';
  const data = Buffer.from('two').toString('base64');
  const send = (api, op, body = {}, s = session) => api.handle(s, '/api/sftp/' + op, { ...body });
  writeFileSync(file, JSON.stringify({ 101: { ...target, password: 'invalid' } }));
  assert.throws(() => createFiles(opts), /Invalid SFTP_TARGETS_FILE/);
  writeFileSync(file, JSON.stringify({ 101: target, 102: target, 103: target }));
  const api = createFiles(opts);
  const call = (op, body = {}, s) => send(api, op, body, s);
  t.after(() => call('close'));
  await t.test('filters protected/hidden guests and checks guest visibility and console permission', async () => {
    assert.equal(createFiles({ ...opts, env: {} }).enabled, false);
    assert.deepEqual(await call('targets'), { ids: [101] });
    for (const vmid of [102, 201]) await assert.rejects(call('connect', { ...creds, vmid }), { status: 403 });
    await assert.rejects(call('connect', { ...creds, host: 'example.test' }), { status: 400 });
    permitted = false;
    await assert.rejects(call('connect', creds), { status: 403 });
    permitted = true;
    running = false;
    await assert.rejects(call('connect', creds), { status: 409 });
    running = true;
    assert.equal(auth, 0);
  });
  await t.test(
    'mismatched pin stops before authentication and wrong password cannot open a file session',
    async () => {
      writeFileSync(file, JSON.stringify({ 101: { ...target, hostKey: 'SHA256:' + 'A'.repeat(43) } }));
      await assert.rejects(send(createFiles(opts), 'connect', creds), {
        status: 502,
        message: /machine identity/,
      });
      assert.equal(auth, 0);
      await assert.rejects(call('connect', { ...creds, password: 'wrong' }), { status: 403 });
      await assert.rejects(call('list', { vmid: 101, path: '/home' }), { status: 409 });
    },
  );
  await t.test('lists and reads only through the active session, enforces file and path limits', async () => {
    assert.deepEqual(await call('connect', creds), { cwd: '/home' });
    await assert.rejects(call('read', { vmid: 101, path }, { ...session }), { status: 409 });
    await assert.rejects(call('list', { vmid: 101, path: '/lost+found' }), {
      status: 403, message: 'The filesystem denied access to this folder.',
    });
    const list = await call('list', { vmid: 101, path: '/home' });
    assert.deepEqual(list.entries[0], {
      name: 'test.txt', type: 'file', size: 3, mtime: 100,
      mode: 0o100644, uid: 123, gid: 456, owner: 'demo', group: 'www-data',
    });
    assert.equal(list.entries[1].type, 'other');
    assert.equal(list.entries[1].mode, 0o120777);
    assert.equal(list.entries[1].uid, 123);
    assert.equal(list.entries[1].owner, undefined);
    assert.equal(list.incomplete, undefined);
    const omitted = ['/home/.', '/home/..', '/home/private\nbad'];
    try {
      for (const name of omitted) files.set(name, { attrs: attrs() });
      const partial = await call('list', { vmid: 101, path: '/home' });
      assert.deepEqual(partial, { ...list, incomplete: true });
      files.delete(omitted[2]);
      assert.deepEqual(await call('list', { vmid: 101, path: '/home' }), list);
    } finally {
      for (const name of omitted) files.delete(name);
    }
    assert.equal((await call('read', { vmid: 101, path })).data, Buffer.from('one').toString('base64'));
    await assert.rejects(call('read', { vmid: 101, path: '/home/other' }), { status: 400 });
    await assert.rejects(call('read', { vmid: 101, path: '/home/large' }), { status: 413 });
    await assert.rejects(call('read', { vmid: 101, path: '/home/../bad' }), { status: 400 });
    await assert.rejects(call('delete', { vmid: 101, path }), { status: 400 });
  });
  await t.test('small file batches validate before creating and never replace existing files', async () => {
    const batch = entries => call('create-files', { vmid: 101, path: '/home', files: entries });
    const one = { name: 'asset.dat', data: 'YWJj' };
    for (const bad of [one, null, { ...one, name: '../escape' }, { ...one, name: '..' },
                       { name: 'second', data: '?' }, { ...one, name: 'x', revision: null }]) {
      await assert.rejects(batch([one, bad]), { status: 400 });
      assert.equal(files.has('/home/asset.dat'), false);
    }
    await assert.rejects(batch(Array(65).fill(one)), { status: 400 });
    await assert.rejects(batch([{...one, data: Buffer.alloc(65537).toString('base64')}]), { status: 413 });
    assert.deepEqual(await batch([one, { name: 'empty.dat', data: '' }]), { created: 2 });
    assert.equal(files.get('/home/asset.dat').data.toString(), 'abc');
    assert.equal(files.get('/home/empty.dat').attrs.size, 0);
    await assert.rejects(batch([{...one, data: ''}]), { status: 409 });
    assert.equal(files.get('/home/asset.dat').data.toString(), 'abc');
    files.delete('/home/asset.dat');
    files.delete('/home/empty.dat');
  });
  await t.test(
    'large files use bounded preview pages, ordered binary chunks and single-use downloads',
    async () => {
      await call('connect', creds);
      assert.deepEqual(await call('preview', { vmid: 101, path }), await call('read', { vmid: 101, path }));
      await assert.rejects(call('preview', { vmid: 101, path: '/home/other' }), { status: 400 });
      const large = { vmid: 101, path: '/home/large log.txt' };
      const data = Buffer.alloc(9 * 1024 * 1024 + 73, 'x');
      data.write('first line\n');
      data.write('🦊', 256 * 1024 - 2);
      data.write('last line\n', data.length - 10);
      const { token, chunkSize } = await call('begin', { ...large, size: data.length });
      const part = (offset, bytes, user = session) => {
        const req = Readable.from([bytes.subarray(0, 123), bytes.subarray(123)]);
        req.headers = { 'content-type': 'application/octet-stream', 'content-length': String(bytes.length) };
        return api.chunk(user, '/api/file-chunk/' + token + '/' + offset, req);
      };
      assert.equal(files.has(large.path), false);
      await assert.rejects(part(1, data), { status: 409 });
      await assert.rejects(part(0, data, { ...session }), { status: 409 });
      await assert.rejects(part(0, data), { status: 400 });
      await assert.rejects(call('finish', { ...large, token }), { status: 409 });
      await assert.rejects(call('cancel', { ...large, token, pane: 'console' }), { status: 409 });
      gate.buffer = Buffer.alloc(data.length);
      try {
        for (let offset = 0; offset < data.length; offset += chunkSize) {
          const bytes = data.subarray(offset, offset + chunkSize);
          const { received } = await part(offset, bytes);
          assert.equal(received, offset + bytes.length);
          assert.equal(files.has(large.path), false);
        }
      } finally {
        delete gate.buffer;
      }
      assert.deepEqual(await call('finish', { ...large, token }), { ok: true });
      assert.deepEqual(files.get(large.path).data, data);
      assert.equal(files.get(large.path).attrs.mode, 0o100600);
      await assert.rejects(call('begin', { ...large, size: data.length }), { status: 409 });
      const first = await call('preview', large);
      assert.equal(first.size, data.length);
      assert.equal(first.offset, 0);
      assert.equal(first.pageSize, 256 * 1024);
      assert.deepEqual(Buffer.from(first.data, 'base64'), data.subarray(0, first.pageSize + 3));
      const last = await call('preview', { ...large, offset: 'tail' });
      assert.equal(last.offset, data.length - first.pageSize);
      assert.deepEqual(Buffer.from(last.data, 'base64'), data.subarray(last.offset));
      for (const offset of [-1, null, true, '10', Number.MAX_SAFE_INTEGER + 1]) {
        await assert.rejects(call('preview', { ...large, offset }), { status: 400 });
      }
      await assert.rejects(call('preview', { ...large, offset: data.length }), { status: 409 });
      const download = '/api/file-download/' + (await call('download', large)).token;
      await assert.rejects(api.download({ ...session }, download), { status: 409 });
      const digest = createHash('sha256');
      const res = new Writable({
        highWaterMark: 1024,
        write(chunk, encoding, done) {
          assert.ok(chunk.length <= first.pageSize);
          digest.update(chunk);
          setImmediate(done);
        },
      });
      res.writeHead = (status, headers) => {
        assert.equal(status, 200);
        assert.equal(headers['Content-Length'], data.length);
        assert.match(headers['Content-Disposition'], /^attachment; .*large%20log.txt$/);
        assert.equal(headers['Content-Type'], 'application/octet-stream');
      };
      await api.download(session, download, res);
      assert.equal(digest.digest('hex'), createHash('sha256').update(data).digest('hex'));
      await assert.rejects(api.download(session, download, res), { status: 409 });
      files.delete(large.path);
      await call('close');
    },
  );
  await t.test(
    'browser routes stream binary data through the Atlas gateway without an inline response',
    async (tt) => {
      writeFileSync(file, JSON.stringify({ 101: target, 102: target, 103: target }));
      const listen = async (service) => {
        service.listen(0, '127.0.0.1');
        await once(service, 'listening');
        tt.after(() => {
          service.close();
          service.closeAllConnections();
        });
        return '127.0.0.1:' + service.address().port;
      };
      const key = join(tmp, 'server-key.pem'),
        cert = join(tmp, 'server-cert.pem');
      const tls = spawnSync('openssl', [
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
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
      ]);
      assert.equal(tls.status, 0);
      const upstream = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
        req.resume();
        const data = req.url.endsWith('/access/ticket')
          ? { ticket: 'PVE:tester@pve:00000000::example', CSRFPreventionToken: 'testing' }
          : req.url.endsWith('/cluster/resources?type=vm')
            ? [{ type: 'lxc', vmid: 101, status: 'running' }]
            : { '/vms/101': { 'VM.Console': 1 } };
        res.end(JSON.stringify({ data }));
      });
      const origin = 'https://atlas.example.test';
      const endpoint =
        'http://' +
        (await listen(
          createAtlas({
            ...opts.env,
            PUBLIC_ORIGIN: origin,
            PVE_CA_FILE: cert,
            PVE_URL: 'https://' + (await listen(upstream)),
          }),
        ));
      let cookie = '';
      const post = async (endpointPath, body, status = 200) => {
        const binary = Buffer.isBuffer(body);
        const response = await fetch(endpoint + '/api/' + endpointPath, {
          method: 'POST',
          headers: { origin, cookie, 'content-type': binary ? 'application/octet-stream' : 'application/json' },
          body: binary ? body : JSON.stringify(body),
        });
        if (response.headers.has('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
        const result = await response.json();
        assert.equal(response.status, status, JSON.stringify(result));
        return result;
      };
      await post('login', { username: 'tester@pve', password: 'sample' });
      const pane = 'console-3',
        metadata = { pane, vmid: 101, path: '/home/http.bin' };
      assert.deepEqual(await post('sftp/read', metadata, 409), {
        code: 'SFTP_PANE_CLOSED', error: 'Reconnect to the machine.',
      });
      await post('sftp/connect', { ...creds, pane });
      assert.deepEqual(await post('sftp/delete', { ...metadata, vmid: 103, confirm: true }, 409), {
        code: 'SFTP_PANE_CHANGED', error: 'File pane changed. Reconnect to the machine.',
      });
      assert.deepEqual(await post('sftp/read', { ...metadata, path: '/home/no-permission' }, 403),
        { error: 'SSH account lacks permission.' });
      const failed = await post('sftp/read', { ...metadata, path: '/home/connection-lost' }, 502);
      assert.equal(failed.code, 'SFTP_INTERRUPTED');
      assert.doesNotMatch(failed.error, /private/);
      assert.equal((await post('sftp/read', metadata, 409)).code, 'SFTP_PANE_CLOSED');
      await post('sftp/connect', { ...creds, pane });
      const batch = { ...metadata, path: '/home', files: Array.from({length: 32}, (_, n) => ({
        name: 'item-' + n, data: Buffer.alloc(1024, n).toString('base64'),
      })) };
      assert.deepEqual(await post('sftp/create-files', batch), {created: 32});
      assert.deepEqual(files.get('/home/item-31').data, Buffer.alloc(1024, 31));
      for (const {name} of batch.files) files.delete('/home/' + name);
      const data = Buffer.alloc(8 * 1024 ** 2 + 511, 0xa5);
      const { token, chunkSize } = await post('sftp/begin', { ...metadata, size: data.length });
      gate.buffer = Buffer.alloc(data.length);
      try {
        for (let off = 0; off < data.length; off += chunkSize) {
          const { received } = await post('file-chunk/' + token + '/' + off, data.subarray(off, off + chunkSize));
          assert.equal(received, Math.min(off + chunkSize, data.length));
        }
        await post('sftp/finish', { ...metadata, token });
        const download = endpoint + '/api/file-download/' + (await post('sftp/download', metadata)).token;
        assert.equal((await fetch(download)).status, 401);
        const res = await fetch(download, { headers: { cookie } });
        assert.equal(res.status, 200);
        assert.match(res.headers.get('content-disposition'), /^attachment;/);
        assert.equal(Number(res.headers.get('content-length')), data.length);
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        assert.deepEqual(Buffer.from(await res.arrayBuffer()), data);
        assert.equal((await fetch(download, { headers: { cookie } })).status, 409);
        await post('logout', {});
      } finally {
        files.delete(metadata.path);
        delete gate.buffer;
      }
    },
  );
  await t.test('cancelled, interrupted and conflicting staged uploads never replace existing files', async () => {
    const body = { vmid: 101, path: '/home/stream.bin' };
    for (const mode of ['cancel', 'close', 'conflict', 'short']) {
      await call('connect', creds);
      const { token } = await call('begin', { ...body, size: 7 });
      const req = Readable.from([Buffer.from(mode === 'short' ? 'x' : 'payload')]);
      req.headers = { 'content-type': 'application/octet-stream', 'content-length': '7' };
      const part = api.chunk(session, '/api/file-chunk/' + token + '/0', req);
      if (mode === 'short') await assert.rejects(part, { status: 409 });
      else {
        await part;
        if (mode === 'conflict') {
          files.set(body.path, { attrs: attrs(4), data: Buffer.from('kept') });
          await assert.rejects(call('finish', { ...body, token }), { status: 409 });
          assert.equal(files.get(body.path).data.toString(), 'kept');
          files.delete(body.path);
        } else if (mode === 'close') await call('close');
        else await call('cancel', { ...body, token });
      }
      assert.equal(files.has(body.path), false);
      assert.equal(
        [...files.keys()].some((name) => name.includes('.atlas-')),
        false,
      );
      await call('close');
    }
  });
  await call('connect', creds);
  await t.test('live limits cover SFTP lists, small writes, batches, copies and streamed uploads', async () => {
    const transferLimits = { uploadMaxBytes: 2, listingMaxEntries: 1 };
    const limited = createFiles({ ...opts, transferLimits });
    const op = (action, fields) => send(limited, action, { vmid: 101, ...fields });
    const dest = '/home/limits-test';
    const write = () => op('write', { path: dest, data, revision: null });
    const copy = () => op('copy', { path, destination: dest });
    const begin = (size) => op('begin', { path: dest, size });
    const list = () => op('list', { path: '/home' });
    await send(limited, 'connect', creds);
    try {
      for (const request of [list, write, copy, () => begin(3)]) await assert.rejects(request(), { status: 413 });
      await assert.rejects(op('create-files', {
        path: '/home', files: [{ name: 'limits-test', data: '' }, { name: 'limits-second', data }],
      }), { status: 413 });
      assert.equal(files.has(dest), false);
      const { revision } = await op('read', { path });
      await assert.rejects(op('write', { path, data, revision }), { status: 413 });
      transferLimits.uploadMaxBytes = 0;
      transferLimits.listingMaxEntries = 0;
      const { entries } = await list();
      assert.ok(entries.length > 1);
      transferLimits.listingMaxEntries = entries.length;
      assert.equal((await list()).entries.length, entries.length);
      await write();
      assert.equal(files.get(dest).data.toString(), 'two');
      files.delete(dest);
      await copy();
      assert.deepEqual(files.get(dest).data, files.get(path).data);
      files.delete(dest);
      const large = await begin(64 * 1024 ** 3 + 1);
      await op('cancel', { path: dest, token: large.token });
      await assert.rejects(begin(Number.MAX_SAFE_INTEGER + 1), { status: 413 });
      const { token } = await begin(3);
      const req = Readable.from([Buffer.from('abc')]);
      req.headers = { 'content-type': 'application/octet-stream' };
      await limited.chunk(session, '/api/file-chunk/' + token + '/0', req);
      transferLimits.uploadMaxBytes = 2;
      await assert.rejects(op('finish', { path: dest, token }), { status: 413 });
      assert.equal(files.has(dest), false);
      assert.ok(![...files.keys()].some(p => p.includes('.atlas-')));
    } finally {
      files.delete(dest);
      files.delete('/home/limits-second');
      await send(limited, 'close');
    }
  });
  await t.test('safe creation and refusal to replace without OpenSSH rename', async () => {
    const { revision } = await call('read', { vmid: 101, path });
    await assert.rejects(call('write', { vmid: 101, path, data, revision }), { status: 409 });
    await assert.rejects(call('write', { vmid: 101, path, data, revision: null }), { status: 409 });
    const fresh = { vmid: 101, path: '/home/new.txt', data, revision: null };
    await assert.rejects(call('write', { ...fresh, data: '?' }), { status: 400 });
    await assert.rejects(call('write', { ...fresh, data: Buffer.alloc(8388609).toString('base64') }), {
      status: 413,
    });
    const result = await call('write', fresh);
    assert.equal(files.get(fresh.path).data.toString(), 'two');
    assert.equal(result.revision, (await call('read', { vmid: 101, path: fresh.path })).revision);
    await assert.rejects(call('write', fresh), { status: 409 });
    const chunks = Buffer.alloc(98304, 0xe7).toString('base64');
    await call('write', { ...fresh, path: '/home/chunks', data: chunks });
    assert.equal((await call('read', { vmid: 101, path: '/home/chunks' })).data, chunks);
    await call('close');
  });
  await t.test(
    'edit preserves mode and refuses stale revisions, including same-size external changes',
    async (t2) => {
      // ssh2's fixture server accepts EXTENDED but does not advertise extensions.
      const original = Client.prototype.sftp;
      t2.mock.method(Client.prototype, 'sftp', function (cb) {
        original.call(this, (err, s) => {
          if (s) s._extensions['posix-rename@openssh.com'] = '1';
          cb(err, s);
        });
      });
      await call('connect', creds);
      const { revision } = await call('read', { vmid: 101, path });
      const saved = await call('write', { vmid: 101, path, data, revision });
      assert.equal(files.get(path).data.toString(), 'two');
      assert.equal(files.get(path).attrs.mode, 0o100644);
      assert.equal(saved.revision, (await call('read', { vmid: 101, path })).revision);
      files.get(path).data = Buffer.from('xyz');
      await assert.rejects(call('write', { vmid: 101, path, data, revision: saved.revision }), { status: 409 });
      assert.equal(files.get(path).data.toString(), 'xyz');
      assert.equal(files.size, 5);
    },
  );
  await t.test(
    'create folders, rename, and transfer without changing original permissions or copying to the browser',
    async () => {
      const mkdir = (path) => call('mkdir', { vmid: 101, path });
      const move = (path, destination) => call('move', { vmid: 101, path, destination });
      assert.deepEqual(await mkdir('/home/new folder'), { ok: true });
      assert.equal(files.get('/home/new folder').attrs.mode, 0o40700);
      await assert.rejects(mkdir('/home/new folder'), { status: 409 });
      assert.deepEqual(await move('/home/new folder', '/home/nested'), { ok: true });
      assert.equal(files.has('/home/new folder'), false);
      const source = files.get(path);
      const target = '/home/nested/test copy.txt';
      assert.deepEqual(await call('copy', { vmid: 101, path, destination: target }), { ok: true });
      assert.equal(files.get(path), source);
      assert.deepEqual(files.get(target).data, source.data);
      assert.equal(files.get(target).attrs.mode, 0o100600);
      assert.equal(source.attrs.mode, 0o100644);
      assert.deepEqual(await move(target, '/home/copy.txt'), { ok: true });
      assert.equal(files.has(target), false);
      assert.deepEqual(files.get('/home/copy.txt').data, source.data);
    },
  );
  await t.test(
    'same-machine copy streams beyond the editor limit up to the configured transfer limit',
    async () => {
      const source = '/home/video.bin';
      const destination = '/home/nested/video.bin';
      const payload = Buffer.alloc(9 * 1024 ** 2 + 73, 0x67);
      for (let i = 0; i < payload.length; i += 16381) payload[i] = i & 255;
      const limited = createFiles({ ...opts, env: { ...opts.env, UPLOAD_MAX_BYTES: String(payload.length) } });
      await send(limited, 'connect', creds);
      const copy = () => send(limited, 'copy', { vmid: 101, path: source, destination });
      const file = { data: payload, attrs: attrs(payload.length + 1) };
      files.set(source, file);
      let ahead = 0;
      gate.buffer = Buffer.alloc(payload.length);
      gate.pause = (offset, length) => {
        const staged = [...files].find(([name]) => name.includes('.atlas-'));
        ahead = Math.max(ahead, offset + length - (staged?.[1].attrs.size || 0));
      };
      try {
        await assert.rejects(copy(), { status: 413 });
        assert.equal(ahead, 0);
        file.attrs.size = payload.length;
        await assert.rejects(send(limited, 'read', { vmid: 101, path: source }), { status: 413 });
        assert.deepEqual(await copy(), { ok: true });
        assert.equal(ahead, 256 * 1024);
        assert.deepEqual(files.get(destination).data, payload);
        assert.equal(files.get(destination).attrs.mode, 0o100600);
        assert.equal(files.get(source), file);
        await assert.rejects(copy(), { status: 409 });
      } finally {
        delete gate.buffer;
        delete gate.pause;
        files.delete(source);
        files.delete(destination);
        await send(limited, 'close');
      }
    },
  );
  await t.test('failed or stale copies discard the staged file and release both paths', async () => {
    const source = '/home/changing.bin';
    const destination = '/home/nested/copied.bin';
    const payload = Buffer.alloc(256 * 1024 + 1, 0x67);
    const file = { data: payload, attrs: attrs(payload.length) };
    files.set(source, file);
    const copy = () => call('copy', { vmid: 101, path: source, destination });
    const unpublished = () => {
      assert.equal(files.has(destination), false);
      assert.equal(files.get(source), file);
      assert.ok(![...files.keys()].some(name => name.includes('.atlas-')));
    };
    try {
      gate.denyWriteAt = 256 * 1024;
      await assert.rejects(copy(), { status: 403 });
      delete gate.denyWriteAt;
      unpublished();
      for (const mutate of [() => file.attrs.mtime++, temp => temp.attrs.size--]) {
        gate.onStat = name => {
          if (name.includes('.atlas-')) mutate(files.get(name));
        };
        await assert.rejects(copy(), { status: 409 });
        unpublished();
      }
      delete gate.onStat;
      file.attrs.size = 0;
      file.data = Buffer.alloc(0);
      assert.deepEqual(await copy(), { ok: true });
      assert.equal(files.get(destination).attrs.size, 0);
    } finally {
      delete gate.denyWriteAt;
      delete gate.onStat;
      files.delete(source);
      files.delete(destination);
    }
  });
  await t.test('closing a pane during a stalled copy removes its private staging file', async () => {
    const pane = 'console-4';
    const destination = '/home/nested/cancelled.bin';
    await call('connect', { ...creds, pane });
    const pending = Promise.withResolvers();
    gate.pause = () => {
      pending.resolve();
      return false;
    };
    const copy = call('copy', { vmid: 101, pane, path, destination });
    try {
      await Promise.race([pending.promise, copy]);
      assert.ok([...files.keys()].some(name => name.includes('.atlas-')));
      const interrupted = assert.rejects(copy, { status: 409 });
      await call('close', { pane });
      await interrupted;
      assert.equal(files.has(destination), false);
      assert.ok(![...files.keys()].some(name => name.includes('.atlas-')));
    } finally {
      delete gate.pause;
      await call('close', { pane });
    }
  });
  await t.test(
    'refuse invalid paths, symlinks, root, self-moves, nested destinations and unexpected options',
    async () => {
      const sendChange = (action, extra) =>
        call(action, { vmid: 101, path, destination: '/home/target', ...extra });
      for (const action of ['move', 'copy']) {
        for (const malformed of [
          '/',
          '/home/../x',
          '/home/./x',
          '/dir//x',
          'relative',
          '/x\0y',
          '/bad\ud800',
          undefined,
        ]) {
          await assert.rejects(sendChange(action, { path: malformed }), { status: 400 });
          await assert.rejects(sendChange(action, { destination: malformed }), { status: 400 });
        }
        await assert.rejects(sendChange(action, { path: '/home/other' }), { status: 400 });
        await assert.rejects(sendChange(action, { force: true }), { status: 400 });
        await assert.rejects(sendChange(action, { destination: '/alias/test.txt' }), { status: 409 });
        await assert.rejects(sendChange(action, { destination: '/home/no-permission' }), { status: 403 });
        await assert.rejects(sendChange(action, { destination: '/home/other' }), { status: 409 });
      }
      await assert.rejects(sendChange('copy', { path: '/home/large' }), { status: 413 });
      await assert.rejects(sendChange('copy', { path: '/home/nested' }), { status: 400 });
      await assert.rejects(sendChange('move', { path: '/home/nested', destination: '/alias/nested/folder' }), {
        status: 409,
      });
      await assert.rejects(call('mkdir', { vmid: 101, path: '/' }), { status: 400 });
      await assert.rejects(call('mkdir', { vmid: 101, path: '/home/private', mode: 0o777 }), { status: 400 });
      assert.equal(files.has('/home/target'), false);
    },
  );
  await t.test('when a move or a staged copy fails, leave both existing objects intact', async () => {
    const original = files.get(path);
    for (const action of ['move', 'copy']) {
      files.delete('/home/concurrent');
      await assert.rejects(call(action, { vmid: 101, path, destination: '/home/concurrent' }));
      assert.equal(files.get('/home/concurrent').data.toString(), 'kept');
      assert.equal(files.get(path), original);
      assert.ok(![...files.keys()].some((x) => x.includes('.atlas-')));
    }
    await assert.rejects(call('move', { vmid: 101, path, destination: '/mnt/external' }), { status: 409 });
    assert.equal(files.get(path), original);
    assert.equal(files.has('/mnt/external'), false);
  });
  await t.test('delete requires explicit confirmation for one canonical regular file', async () => {
    const request = { vmid: 101, path: '/home/delete file.txt', confirm: true };
    files.set(request.path, { attrs: attrs(3), data: Buffer.from('one'), removable: true });
    files.set('/home/fifo', { attrs: attrs(0, 0o10644) });
    for (const confirm of [false, 1, 'true', null])
      await assert.rejects(call('delete', { ...request, confirm }), { status: 400 });
    for (const path of ['/', '/home/../bad', '/home/nested', '/home/other', '/home/fifo'])
      await assert.rejects(call('delete', { ...request, path }), { status: 400 });
    await assert.rejects(call('delete', { ...request, recursive: true }), { status: 400 });
    await assert.rejects(call('delete', { ...request, path: '/alias/delete file.txt' }), { status: 409 });
    await assert.rejects(call('delete', { ...request, vmid: 102 }), { status: 403 });
    await assert.rejects(call('delete', { ...request, pane: 'console' }), { status: 409 });
    await assert.rejects(call('delete', request, { ...session }), { status: 409 });
    gate.denyRemoval = true;
    try {
      await assert.rejects(call('delete', request), { status: 403, message: 'SSH account lacks permission.' });
    } finally {
      delete gate.denyRemoval;
    }
    assert.ok(files.has(request.path));
    assert.deepEqual(await call('delete', request), { ok: true });
    assert.ok(!files.has(request.path));
    await assert.rejects(call('delete', request), { status: 404 });
    for (const size of [0, 8 * 1024 * 1024 + 1]) {
      files.set(request.path, { attrs: attrs(size), removable: true });
      assert.deepEqual(await call('delete', request), { ok: true });
      assert.ok(!files.has(request.path));
    }
  });
  await t.test('folder deletion removes only empty directories and explicitly reviewed files', async () => {
    const folder = { vmid: 101, path: '/home/deletion test' };
    const child = { ...folder, path: folder.path + '/empty' };
    const file = { ...folder, path: folder.path + '/.hidden' };
    const inspect = (entry) => call('list', { ...entry, forDelete: true });
    const remove = (entry) => call('delete', { ...entry, confirm: true, kind: 'dir' });
    try {
      await call('mkdir', folder);
      await call('mkdir', child);
      files.set(file.path, { attrs: attrs(42), removable: true });
      const { entries, cwd } = await inspect(folder);
      assert.equal(cwd, folder.path);
      assert.deepEqual(entries.map((e) => [e.name, e.type]), [['empty', 'dir'], ['.hidden', 'file']]);
      assert.deepEqual((await inspect(child)).entries, []);
      await assert.rejects(remove(folder), { status: 409, message: /empty/ });
      assert.ok(files.has(child.path) && files.has(file.path) && files.has(folder.path));
      const expected = { size: 42, mtime: 100 };
      const unlink = (expected) => call('delete', { ...file, confirm: true, expected });
      for (const bad of [1, null, {}, { ...expected, size: -1 }, { ...expected, mtime: '100' },
        { ...expected, mtime: 1.5 }, { ...expected, extra: true }])
        await assert.rejects(unlink(bad), { status: 400 });
      for (const changed of [{ ...expected, size: 41 }, { ...expected, mtime: 99 }])
        await assert.rejects(unlink(changed), { status: 409, message: /changed/ });
      assert.ok(files.has(file.path));
      assert.deepEqual(await unlink(expected), { ok: true });
      assert.deepEqual(await remove(child), { ok: true });
      files.set(folder.path + '/new', { attrs: attrs() });
      await assert.rejects(remove(folder), { status: 409 });
      assert.ok(files.has(folder.path + '/new'));
      files.delete(folder.path + '/new');
      assert.deepEqual(await remove(folder), { ok: true });
      await assert.rejects(remove(folder), { status: 404 });
    } finally {
      for (const key of [folder.path, file.path, child.path, folder.path + '/new']) files.delete(key);
    }
  });
  await t.test('delete preflight blocks redirects, incomplete or unsafe entries and changing directories', async () => {
    const path = '/home/preflight';
    const scan = (extra = {}) => call('list', { vmid: 101, path, forDelete: true, ...extra });
    const item = path + '/item';
    await call('mkdir', { vmid: 101, path });
    try {
      for (const forDelete of [1, 'true', null, false]) await assert.rejects(scan({ forDelete }), { status: 400 });
      for (const bad of ['/', '/C:', '/home/test.txt', '/home/other', '/home/fifo', '/home/\u202e', '/home/\\name'])
        await assert.rejects(scan({ path: bad }), { status: 400 });
      await assert.rejects(scan({ path: '/alias/preflight' }), { status: 409 });
      for (const [name, mode] of [['link', 0o120777], ['pipe', 0o10644], ['bad\nname'], ['\\'], ['\u202e'], ['  ']]) {
        const key = path + '/' + name;
        files.set(key, { attrs: attrs(0, mode) });
        try { await assert.rejects(scan(), { status: 409 }); }
        finally { files.delete(key); }
      }
      files.set(item, { attrs: attrs() });
      gate.onList = (_, entries) => entries.push(entries[0]);
      await assert.rejects(scan(), { status: 409 });
      gate.onList = () => files.get(path).attrs.mtime++;
      await assert.rejects(scan(), { status: 409 });
      gate.onList = () => { gate.redirect = (name) => name === path ? '/home' : name; };
      await assert.rejects(scan(), { status: 409 });
      assert.ok(files.has(path) && files.has(item));
    } finally {
      delete gate.onList;
      delete gate.redirect;
      files.delete(item);
      files.delete(path);
    }
  });
  await t.test('folder deletion requires an explicit kind, confirmation and unchanged canonical directory', async () => {
    const path = '/home/remove-me';
    const request = { vmid: 101, path, confirm: true, kind: 'dir' };
    const remove = (extra = {}) => call('delete', { ...request, ...extra });
    await call('mkdir', { vmid: 101, path });
    try {
      for (const kind of [undefined, 'file', 'directory', 1, null])
        await assert.rejects(remove({ kind }), { status: 400 });
      for (const confirm of [undefined, false, 1, 'true', null])
        await assert.rejects(remove({ confirm }), { status: 400 });
      for (const bad of ['/', '/C:', '/home/test.txt', '/home/other', '/home/fifo', '/home/../bad'])
        await assert.rejects(remove({ path: bad }), { status: 400 });
      await assert.rejects(remove({ recursive: true }), { status: 400 });
      await assert.rejects(remove({ expected: { size: 0, mtime: 100 } }), { status: 400 });
      await assert.rejects(remove({ vmid: 102 }), { status: 403 });
      await assert.rejects(remove({ path: '/alias/remove-me' }), { status: 409 });
      gate.denyRemoval = true;
      await assert.rejects(remove(), { status: 403 });
      delete gate.denyRemoval;
      gate.redirect = (p) => p === path ? '/home' : p;
      await assert.rejects(remove(), { status: 409 });
      delete gate.redirect;
      files.set(path, { attrs: attrs(), removable: true });
      await assert.rejects(remove(), { status: 400 });
      assert.ok(files.has(path));
    } finally {
      delete gate.denyRemoval;
      delete gate.redirect;
      files.delete(path);
    }
  });
  await t.test('delete checks current guest state, ACL and session before unlinking', async () => {
    const user = { ...session };
    const request = { vmid: 101, path, confirm: true };
    try {
      await call('connect', creds, user);
      running = false;
      await assert.rejects(call('delete', request, user), { status: 409, message: /machine is stopped/ });
      running = true;
      await call('connect', creds, user);
      permitted = false;
      await assert.rejects(call('delete', request, user), { status: 403 });
      permitted = true;
      await call('connect', creds, user);
      gate.onStat = () => {
        user.expired = true;
      };
      await assert.rejects(call('delete', request, user), { status: 409, message: /session ended/ });
      await assert.rejects(call('delete', request, user), { status: 401 });
      assert.ok(files.has(path));
    } finally {
      running = permitted = true;
      delete gate.onStat;
      api.prune();
    }
  });
  await t.test(
    'a concurrent session cannot delete or rename a source during a copy through a path alias',
    async () => {
      const second = { username: 'second@pve' };
      await call('connect', creds, second);
      const pane = 'console-2';
      await call('connect', { ...creds, pane });
      const pause = Promise.withResolvers(),
        resume = Promise.withResolvers();
      gate.pause = () => {
        pause.resolve();
        return resume.promise;
      };
      const copy = call('copy', { vmid: 101, path, destination: '/alias/nested/copied' });
      try {
        await Promise.race([pause.promise, copy]);
        await assert.rejects(call('delete', { vmid: 101, path, confirm: true }, second), {
          status: 409,
          message: /Another operation/,
        });
        await assert.rejects(call('delete', { vmid: 101, path, confirm: true, pane }), {
          status: 409,
          message: /Another operation/,
        });
        const directory = { vmid: 101, path: '/home/nested', pane };
        await assert.rejects(call('list', { ...directory, forDelete: true }), { status: 409, message: /Another operation/ });
        await assert.rejects(call('delete', { ...directory, kind: 'dir', confirm: true }), { status: 409, message: /Another operation/ });
        for (const source of ['/alias/test.txt', '/home/nested']) {
          await assert.rejects(
            call('move', { vmid: 101, path: source, destination: '/home/unexpected' }, second),
            { status: 409 },
          );
        }
      } finally {
        delete gate.pause;
        resume.resolve();
        await call('close', {}, second);
        await call('close', { pane });
      }
      assert.deepEqual(await copy, { ok: true });
      assert.ok(files.has('/home/nested/copied'));
      assert.equal(files.has('/home/unexpected'), false);
    },
  );
  await t.test('node targets accept only unambiguous pinned hosts and numeric container lists', () => {
    for (const invalid of [
      { 'node:bad name': target },
      { 'node:ok': { ...target, containers: ['101'] } },
      { 'node:ok': { ...target, containers: [101, 101] } },
      { 'node:ok': { ...target, pythonReadOnly: [101] } },
      { 'node:ok': { ...target, pythonReadOnly: [102, 102] } },
      { 'node:ok': { ...target, containers: [102], pythonReadOnly: [102] } },
      { 'node:ok': { ...target, pythonReadOnly: [102] }, 102: target },
      { 'node:ok': { ...target, pythonReadOnly: [102] }, 'node:second': { ...target, containers: [102] } },
      { 'node:ok': { ...target, containers: [101], command: 'other' } },
      { 'node:ok': { ...target, containers: [101] }, 'node:other': { ...target, containers: [101] } },
      { 101: { ...target, containers: [101] } },
    ]) {
      writeFileSync(file, JSON.stringify(invalid));
      assert.throws(() => createFiles(opts), /Invalid SFTP_TARGETS_FILE/);
    }
  });
  const root = { username: 'root@pam' },
    operator = { username: 'operator@pve' };
  const guestList = [101, 102, 103, 104, 105, 106].map((vmid) => ({
    vmid,
    node: vmid === 103 ? 'other' : 'pve',
    type: vmid === 104 ? 'qemu' : 'lxc',
    status: vmid === 105 ? 'stopped' : 'running',
    template: vmid === 106 ? 1 : 0,
  }));
  let nodeAllowed = true,
    guestAllowed = true;
  writeFileSync(
    file,
    JSON.stringify({
      101: target,
      102: target,
      'node:pve': { ...target, containers: [101, 102, 103, 104, 105, 106] },
    }),
  );
  const hostOptions = {
    ...opts,
    async pve(path) {
      if (path === '/cluster/resources?type=vm') return guestList;
      const acl = decodeURIComponent(path.split('path=')[1]);
      if (acl === '/nodes/pve') return { [acl]: nodeAllowed ? { 'Sys.Console': 0 } : {} };
      if (acl.startsWith('/vms/')) return { [acl]: guestAllowed ? { 'VM.Console': 0 } : {} };
      throw new Error('Unexpected permission');
    },
  };
  const hostApi = createFiles(hostOptions);
  const host = (op, body = {}, s = root) => send(hostApi, op, body, s);
  const nodeCreds = { ...creds, vmid: 'node:pve' };
  const through = { ...creds, username: 'root', vmid: 'lxc:101' };
  const cmd = '/usr/sbin/pct exec 101 -- /usr/lib/openssh/sftp-server -d /';
  t.after(() => host('close'));
  await t.test(
    'host access requires real root@pam, Sys.Console and a pinned target, VM.Console for containers',
    async () => {
      const before = auth;
      assert.deepEqual(await host('targets', {}, operator), { ids: [101] });
      assert.deepEqual(await host('targets'), {
        ids: [101],
        hosts: [{ node: 'pve', containers: [101, 102], readOnly: [102] }],
      });
      await assert.rejects(host('connect', nodeCreds, operator), { status: 403 });
      await assert.rejects(host('connect', through, operator), { status: 403 });
      for (const vmid of ['lxc:999', 'lxc:101 test', 'lxc:0101', 'node:other', 102])
        await assert.rejects(host('connect', { ...through, vmid }), { status: 403 });
      await assert.rejects(host('connect', { ...through, username: 'tester' }), { status: 403 });
      await assert.rejects(host('connect', { ...through, command: 'other' }), { status: 400 });
      nodeAllowed = false;
      assert.deepEqual(await host('targets'), { ids: [101] });
      await assert.rejects(host('connect', nodeCreds), { status: 403 });
      await assert.rejects(host('connect', through), { status: 403 });
      nodeAllowed = true;
      guestAllowed = false;
      assert.deepEqual(await host('targets'), {
        ids: [101],
        hosts: [{ node: 'pve', containers: [], readOnly: [] }],
      });
      await assert.rejects(host('connect', through), { status: 403 });
      guestAllowed = true;
      for (const vmid of ['lxc:103', 'lxc:104', 'lxc:105', 'lxc:106'])
        await assert.rejects(host('connect', { ...through, vmid }), { status: 409 });
      assert.equal(before, auth);
      assert.deepEqual(commands, []);
    },
  );
  await t.test('host subsystem, scoped LXC channels, file transfer and authorization rechecks', async () => {
    await host('connect', nodeCreds);
    assert.equal((await host('read', { vmid: 'node:pve', path })).data, files.get(path).data.toString('base64'));
    assert.deepEqual(commands, []);
    await host('connect', through);
    assert.deepEqual(commands, [cmd]);
    const vmid = 'lxc:101';
    await assert.rejects(host('read', { vmid: 101, path }), { status: 409 });
    await assert.rejects(host('read', { vmid: 'node:pve', path }), { status: 409 });
    const transfer = { vmid, path: '/home/from client.txt' };
    const payload = Buffer.alloc(302000, 123).toString('base64');
    await host('write', { ...transfer, data: payload, revision: null });
    assert.equal((await host('read', transfer)).data, payload);
    guestList[0].node = 'other';
    await assert.rejects(host('read', transfer), { status: 409 });
    guestList[0].node = 'pve';
    await assert.rejects(host('read', transfer), { status: 409 });
  });
  await t.test('protected LXC uses read-only server and independently blocks all mutations', async () => {
    const vmid = 'lxc:102';
    await host('connect', { ...through, vmid });
    assert.equal(commands.at(-1), cmd.replace('101', '102') + ' -R');
    assert.ok((await host('list', { vmid, path: '/home' })).entries.length);
    assert.ok((await host('read', { vmid, path })).data);
    for (const action of ['copy', 'move', 'mkdir', 'write', 'create-files'])
      await assert.rejects(host(action, { vmid, path }), { status: 403 });
    await assert.rejects(host('delete', { vmid, path, confirm: true }), { status: 403 });
    await assert.rejects(host('list', { vmid, path: '/home/nested', forDelete: true }), { status: 403 });
    await assert.rejects(host('delete', { vmid, path: '/home/nested', kind: 'dir', confirm: true }), { status: 403 });
    nodeAllowed = false;
    await assert.rejects(host('read', { vmid, path }), { status: 403 });
    nodeAllowed = true;
    await assert.rejects(host('read', { vmid, path }), { status: 409 });
  });
  await t.test('the node-specific write exception keeps protected IDs blocked on every other route', async () => {
    const map = join(tmp, 'one-container.json');
    const env = { ...opts.env, PROTECTED_IDS: '101,102', SFTP_TARGETS_FILE: map };
    const make = () => createFiles({ ...hostOptions, env });
    for (const bad of [[103], [101, 105], ['102'], true, [102, 99]]) {
      writeFileSync(
        map,
        JSON.stringify({ 'node:pve': { ...target, containers: [101, 102, 103], writableProtected: bad } }),
      );
      assert.throws(make, /Invalid SFTP_TARGETS_FILE/);
    }
    writeFileSync(
      map,
      JSON.stringify({ 102: target, 'node:pve': { ...target, containers: [101, 102], writableProtected: [102] } }),
    );
    const app = make(),
      vmid = 'lxc:102';
    const run = (op, body) => send(app, op, body, root);
    try {
      const list = await run('targets', {});
      assert.deepEqual(list.ids, []);
      assert.deepEqual(list.hosts[0].readOnly, [101]);
      assert.deepEqual(list.hosts[0].writableProtected, [102]);
      await assert.rejects(run('connect', { ...through, vmid: 102 }), { status: 403 });
      await assert.rejects(send(app, 'connect', { ...through, vmid }, operator), { status: 403 });
      await run('connect', { ...through, vmid });
      assert.equal(commands.at(-1), cmd.replace('101', '102'));
      const file = { vmid, path: '/home/node-exception.txt' };
      await run('write', { ...file, revision: null, data: 'dGVzdA==' });
      assert.equal((await run('read', file)).data, 'dGVzdA==');
      files.get(file.path).removable = true;
      assert.deepEqual(await run('delete', { ...file, confirm: true }), { ok: true });
      await run('connect', { ...through, vmid: 'lxc:101' });
      await assert.rejects(run('mkdir', { vmid: 'lxc:101', path: '/home/protected' }), { status: 403 });
    } finally {
      await run('close', {});
    }
  });
  await t.test('host and LXC deletion require root and recheck console access for each target', async () => {
    for (const credentials of [nodeCreds, through]) {
      const vmid = credentials.vmid;
      const request = { vmid, path: '/home/delete-host.txt', confirm: true };
      files.set(request.path, { attrs: attrs(), removable: true });
      await host('connect', credentials);
      await assert.rejects(host('delete', request, operator), { status: 403 });
      if (credentials === nodeCreds) nodeAllowed = false;
      else guestAllowed = false;
      try {
        await assert.rejects(host('delete', request), { status: 403 });
      } finally {
        nodeAllowed = guestAllowed = true;
      }
      await assert.rejects(host('delete', request), { status: 409 });
      assert.ok(files.has(request.path));
      await host('connect', credentials);
      assert.deepEqual(await host('delete', request), { ok: true });
      assert.ok(!files.has(request.path));
      const directory = { vmid, path: '/home/empty directory' };
      await host('mkdir', directory);
      assert.deepEqual((await host('list', { ...directory, forDelete: true })).entries, []);
      assert.deepEqual(await host('delete', { ...directory, confirm: true, kind: 'dir' }), { ok: true });
      assert.ok(!files.has(directory.path));
    }
  });
  await t.test('unavailable container subsystem fails closed without private error details', async () => {
    gate.fail = true;
    try {
      await assert.rejects(
        host('connect', through),
        (e) => e.status === 502 && !e.message.includes('private failure'),
      );
      await assert.rejects(host('read', { vmid: 'lxc:101', path }), { status: 409 });
    } finally {
      delete gate.fail;
    }
  });
  const autoOptions = {
    ...hostOptions,
    base: 'https://127.0.0.1:8006',
    env: { ...opts.env, FILE_SESSION_NODE: 'pve' },
  };
  const hostTarget = { vmid: 'node:pve' },
    lxcTarget = { vmid: 'lxc:101' },
    protectedTarget = { vmid: 'lxc:102' };
  await t.test('Atlas readers must be separate, explicitly registered service LXCs', () => {
    const env = { ...autoOptions.env, ATLAS_SERVICE_IDS: '102', SFTP_TARGETS_FILE: join(tmp, 'service.json') };
    const node = { ...target, serviceReadOnly: [102] };
    for (const invalid of [
      { 'node:pve': { ...target, serviceReadOnly: null } },
      { 'node:pve': { ...target, serviceReadOnly: [101] } },
      { 'node:pve': { ...target, serviceReadOnly: ['102'] } },
      { 'node:pve': { ...target, serviceReadOnly: [102, 102] } },
      { 'node:pve': { ...node, containers: [102] } },
      { 'node:pve': { ...node, pythonReadOnly: [102] } },
      { 'node:pve': { ...node, writableProtected: [102] } },
      { 'node:pve': node, 102: target },
      { 'node:pve': node, 'node:other': { ...target, containers: [102] } },
    ]) {
      writeFileSync(env.SFTP_TARGETS_FILE, JSON.stringify(invalid));
      assert.throws(() => createFiles({ ...autoOptions, env }), /Invalid SFTP_TARGETS_FILE/);
    }
  });
  await t.test('Atlas file access ignores old write grants, stays locked and adds no host commands', async () => {
    const env = {
      ...autoOptions.env, ATLAS_SERVICE_IDS: '101,102', ENABLE_EXTRA_SHELLS: '1',
      SFTP_TARGETS_FILE: join(tmp, 'self.json'), ATLAS_FILE_POLICY: join(tmp, 'self-policy.json'),
    };
    const make = (mapping) => {
      writeFileSync(env.SFTP_TARGETS_FILE, JSON.stringify({ 'node:pve': { ...target, ...mapping } }));
      return createFiles({ ...autoOptions, env });
    };
    const legacy = make({ containers: [101, 102] });
    const grant = { node: 'pve', vmid: 102, mode: 'write', confirm: true };
    const old = await legacy.access(root, {});
    const saved = await legacy.access(root, { ...grant, revision: old.revision });
    assert.ok(saved.rows.every((row) => row.writable));
    const app = make({ serviceReadOnly: [101, 102] });
    const user = { ...root };
    const run = (action, body) => send(app, action, body, user);
    try {
      const { rows, revision } = await app.access(user, {});
      assert.ok(rows.every((r) => r.locked && !r.writable && r.mode === 'default'));
      await assert.rejects(app.access(user, { ...grant, revision }), { status: 403 });
      assert.ok(await app.signIn(user, 'sample'));
      assert.deepEqual((await run('targets')).hosts[0].readOnly, [101, 102]);
      for (const vmid of [101, 102]) {
        const body = { vmid: 'lxc:' + vmid };
        await run('connect', body);
        assert.equal(commands.at(-1), cmd.replace('101', String(vmid)) + ' -R');
        assert.ok((await run('read', { ...body, path })).data);
        const before = commands.length;
        for (const action of ['begin', 'write', 'delete', 'move', 'mkdir', 'copy'])
          await assert.rejects(run(action, { ...body, path }), { status: 403 });
        await assert.rejects(app.extraShell(user, 'pve', vmid, true), { status: 403 });
        await assert.rejects(app.packageUpdates(user, { node: 'pve', type: 'lxc', vmid }), { status: 403 });
        const services = await app.runningServices(user, 'pve', vmid);
        assert.equal(services.status, 'unavailable');
        assert.match(services.reason, /read-only/);
        assert.equal(services.access, undefined);
        assert.equal(commands.length, before);
      }
      guestAllowed = false;
      await assert.rejects(run('read', { ...protectedTarget, path }), { status: 403 });
    } finally {
      guestAllowed = true;
      user.expired = true;
      app.prune();
    }
  });
  await t.test('a manually connected host can open the Atlas reader without automatic sign-in', async () => {
    const env = { ...opts.env, ATLAS_SERVICE_IDS: '101', SFTP_TARGETS_FILE: join(tmp, 'self-manual.json') };
    writeFileSync(env.SFTP_TARGETS_FILE, JSON.stringify({ 'node:pve': { ...target, serviceReadOnly: [101] } }));
    const app = createFiles({
      ...hostOptions,
      env,
      async pve(url) {
        if (url === '/cluster/resources') return [{ node: 'pve', type: 'node', status: 'online' }];
        return hostOptions.pve(url);
      },
    });
    const user = { ...root };
    try {
      assert.equal(app.sessionEnabled, false);
      assert.equal((await app.hostSession(user, { node: 'pve', password: 'sample' })).connected, true);
      const before = auth;
      const [host] = (await send(app, 'targets', {}, user)).hosts;
      assert.deepEqual(host, { node: 'pve', containers: [101], readOnly: [101], session: true });
      await send(app, 'connect', lxcTarget, user);
      assert.equal(commands.at(-1), cmd + ' -R');
      assert.ok((await send(app, 'read', { ...lxcTarget, path }, user)).data);
      assert.equal(auth, before);
    } finally {
      user.expired = true;
      app.prune();
    }
  });
  await t.test('Atlas service reads require both Atlas and host owner grants for named users', async () => {
    const env = {
      ...autoOptions.env, ATLAS_SERVICE_IDS: '101', ATLAS_OWNERS: 'tester@pam', ATLAS_SUDO_USERS: 'tester@pam',
      SFTP_TARGETS_FILE: join(tmp, 'self-owner.json'),
    };
    writeFileSync(env.SFTP_TARGETS_FILE, JSON.stringify({ 'node:pve': { ...target, serviceReadOnly: [101] } }));
    const app = createFiles({ ...autoOptions, env });
    for (const [atlasOwner, owner] of [[false, true], [true, false], [true, true]]) {
      const user = { username: 'tester@pam', hostAccess: true, sudoEnabled: true, atlasOwner };
      gate.helper = { ok: true, owner, write: [101], readOnly: [], pythonReadOnly: [] };
      try {
        assert.ok(await app.signIn(user, 'sample'));
        const [host] = (await send(app, 'targets', {}, user)).hosts;
        if (!atlasOwner || !owner) {
          assert.deepEqual(host.containers, []);
          await assert.rejects(send(app, 'connect', lxcTarget, user), { status: 403 });
        } else {
          assert.deepEqual(host.readOnly, [101]);
          await send(app, 'connect', lxcTarget, user);
          assert.equal(commands.at(-1), '/usr/bin/sudo -n -- /usr/local/libexec/atlas-host files-ro 101');
          assert.ok((await send(app, 'read', { ...lxcTarget, path }, user)).data);
          await assert.rejects(send(app, 'write', { ...lxcTarget, path }, user), { status: 403 });
        }
      } finally {
        user.expired = true;
        app.prune();
        delete gate.helper;
      }
    }
  });
  await t.test(
    'independent shells use a checked PTY per live, writable LXC and refuse stale permissions',
    async () => {
      const app = createFiles(autoOptions);
      const user = { ...root };
      const open = (id = 101, dry = false) => app.extraShell(user, 'pve', id, dry);
      const before = commands.length;
      try {
        await assert.rejects(open(), { status: 409 });
        await assert.rejects(app.extraShell(operator, 'pve', 101), { status: 403 });
        assert.ok(await app.signIn(user, 'sample'));
        for (const id of ['101', '101; command', 99, -1, null]) await assert.rejects(open(id), { status: 400 });
        for (const id of [102, 999]) await assert.rejects(open(id), { status: 403 });
        for (const id of [103, 104, 105, 106]) await assert.rejects(open(id), { status: 409 });
        guestAllowed = false;
        await assert.rejects(open(), { status: 403 });
        guestAllowed = true;
        nodeAllowed = false;
        await assert.rejects(open(), { status: 403 });
        nodeAllowed = true;
        assert.equal(await open(101, true), true);
        assert.equal(commands.length, before);
        const first = await open();
        const second = await open();
        assert.notEqual(first, second);
        assert.deepEqual(commands.slice(before), ['/usr/sbin/pct enter 101', '/usr/sbin/pct enter 101']);
        assert.deepEqual([gate.pty.term, gate.pty.cols, gate.pty.rows], ['xterm-256color', 100, 30]);
        const reply = once(first, 'data');
        first.write('test pty');
        assert.equal((await reply)[0].toString(), 'test pty');
        first.close();
        second.close();
      } finally {
        nodeAllowed = guestAllowed = true;
        user.expired = true;
        app.prune();
        delete gate.pty;
      }
    },
  );
  await t.test('protected LXC terminals use isolated login prompts and never inherit root or another PTY', async () => {
    const env = { ...autoOptions.env, ENABLE_EXTRA_SHELLS: '1', ATLAS_OWNERS: 'tester@pam', ATLAS_SUDO_USERS: 'tester@pam' };
    const app = createFiles({ ...autoOptions, env });
    const owner = { username: 'tester@pam', atlasOwner: true, hostAccess: true, sudoEnabled: true };
    for (const user of [{ ...root }, owner]) {
      try {
        gate.helper = { ok: true, owner: true, shells: true, logins: true, write: [], readOnly: [102], pythonReadOnly: [] };
        assert.ok(await app.signIn(user, 'sample'));
        const start = commands.length;
        const open = () => app.extraShell(user, 'pve', 102);
        const first = await open();
        const second = await open();
        const expected = user === owner
          ? '/usr/bin/sudo -n -- /usr/local/libexec/atlas-host login 102'
          : '/usr/bin/lxc-attach -n 102 --clear-env -- /usr/bin/script -qec /bin/login /dev/null';
        assert.deepEqual(commands.slice(start).filter((c) => !c.endsWith('atlas-host check')), [expected, expected]);
        const echoed = [once(first, 'data'), once(second, 'data')];
        first.write('left\x03');
        second.write('right\x1a');
        assert.deepEqual((await Promise.all(echoed)).map(([v]) => v.toString()), ['left\x03', 'right\x1a']);
        first.close();
        second.close();
      } finally {
        user.expired = true;
        app.prune();
        delete gate.helper;
        delete gate.pty;
      }
    }
  });
  await t.test('named owners require current, explicitly shell-enabled host helpers', async () => {
    const env = { ...autoOptions.env, ATLAS_OWNERS: 'tester@pam', ATLAS_SUDO_USERS: 'tester@pam' };
    const app = createFiles({ ...autoOptions, env });
    for (const flags of [{}, { shells: false }, { shells: true, owner: false }, { shells: true }]) {
      const user = { username: 'tester@pam', atlasOwner: true, hostAccess: true, sudoEnabled: true };
      gate.helper = { ok: true, owner: true, write: [101], readOnly: [], pythonReadOnly: [], ...flags };
      try {
        assert.ok(await app.signIn(user, 'sample'));
        if (!flags.shells)
          await assert.rejects(app.extraShell(user, 'pve', 101), { status: 403, message: /helper/ });
        else if (!gate.helper.owner) await assert.rejects(app.extraShell(user, 'pve', 101), { status: 403 });
        else {
          const channel = await app.extraShell(user, 'pve', 101);
          assert.equal(commands.at(-1), '/usr/bin/sudo -n -- /usr/local/libexec/atlas-host shell 101');
          channel.resume();
          const closed = once(channel, 'close');
          user.sudoEnabled = false;
          app.prune();
          await closed;
          await assert.rejects(app.extraShell(user, 'pve', 101), { status: 403 });
        }
      } finally {
        user.expired = true;
        app.prune();
        delete gate.helper;
      }
    }
  });
  await t.test('automatic sign-in requires a configured node on the exact Proxmox host', () => {
    assert.throws(() => createFiles({ ...autoOptions, env: { ...opts.env, FILE_SESSION_NODE: 'other' } }));
    assert.throws(() => createFiles({ ...autoOptions, env: { FILE_SESSION_NODE: 'pve' } }));
    assert.throws(() => createFiles({ ...autoOptions, base: 'https://other.example:8006' }));
  });
  await t.test(
    'root file changes persist, invalidate old channels and leave direct and power protection alone',
    async () => {
      const env = { ...autoOptions.env, ATLAS_FILE_POLICY: join(tmp, 'policy.json') };
      const make = () => createFiles({ ...autoOptions, env });
      const auto = make(),
        user = { ...root };
      const run = (action, body) => send(auto, action, body, user);
      try {
        assert.equal(auto.policyEnabled, true);
        await assert.rejects(hostApi.access(root, {}), { status: 403 });
        await assert.rejects(auto.access(operator, {}), { status: 403 });
        const { revision, rows } = await auto.access(user, {});
        assert.equal(auto.policyRevision, revision);
        assert.deepEqual(
          rows.map((r) => [r.vmid, r.writable, r.protected]),
          [
            [101, true, false],
            [102, false, true],
            [105, true, false],
          ],
        );
        const body = { revision, vmid: 102, node: 'pve', mode: 'write', confirm: true };
        for (const bad of [{ confirm: false }, { mode: 'all' }, { extra: 1 }, { vmid: '102' }])
          await assert.rejects(auto.access(user, { ...body, ...bad }), { status: 400 });
        for (const bad of [{ node: 'else' }, { vmid: 103 }, { vmid: 104 }, { vmid: 106 }])
          await assert.rejects(auto.access(user, { ...body, ...bad }), { status: 403 });
        nodeAllowed = false;
        await assert.rejects(auto.access(user, body), { status: 403 });
        nodeAllowed = true;
        guestAllowed = false;
        await assert.rejects(auto.access(user, body), { status: 403 });
        guestAllowed = true;
        assert.equal(await auto.signIn(user, 'sample'), true);
        await run('connect', protectedTarget);
        assert.equal(commands.at(-1), cmd.replace('101', '102') + ' -R');
        const saved = await auto.access(user, body);
        assert.notEqual(auto.policyRevision, revision);
        assert.equal(auto.policyRevision, saved.revision);
        assert.equal(saved.rows[1].writable, true);
        assert.equal(saved.rows[1].defaultWritable, false);
        await assert.rejects(run('read', { ...protectedTarget, path }), { status: 409 });
        await assert.rejects(auto.access(user, body), { status: 409 });
        await run('connect', protectedTarget);
        assert.equal(commands.at(-1), cmd.replace('101', '102'));
        const stored = make();
        assert.equal((await stored.access(user, {})).rows[1].mode, 'write');
        const discovered = await send(stored, 'targets', {}, user);
        assert.deepEqual(discovered.hosts[0].writableProtected, [102]);
        assert.deepEqual(discovered.ids, [101]);
        const reset = await auto.access(user, { ...body, revision: saved.revision, mode: 'default' });
        assert.equal(reset.rows[1].writable, false);
        await assert.rejects(run('write', { ...protectedTarget, path }), { status: 403 });
        const attempts = await Promise.allSettled(
          [101, 105].map((vmid) => auto.access(user, { ...body, vmid, revision: reset.revision, mode: 'read' })),
        );
        assert.deepEqual(attempts.map((v) => v.reason?.status || 200).sort(), [200, 409]);
        writeFileSync(env.ATLAS_FILE_POLICY, '{bad');
        assert.throws(make, /ATLAS_FILE_POLICY/);
      } finally {
        nodeAllowed = guestAllowed = true;
        user.expired = true;
        auto.prune();
      }
    },
  );
  await t.test('a named owner still sees the host helper restriction after enabling file writes', async () => {
    const env = {
      ...autoOptions.env, ATLAS_OWNERS: 'tester@pam', ATLAS_SUDO_USERS: 'tester@pam',
      ATLAS_FILE_POLICY: join(tmp, 'named-policy.json'),
    };
    const app = createFiles({ ...autoOptions, env });
    const user = { username: 'tester@pam', atlasOwner: true, hostAccess: true, sudoEnabled: true };
    gate.helper = { ok: true, owner: true, write: [101], readOnly: [102], pythonReadOnly: [] };
    try {
      assert.ok(await app.signIn(user, 'sample'));
      const { revision } = await app.access(user, {});
      const saved = await app.access(user, { revision, vmid: 102, node: 'pve', mode: 'write', confirm: true });
      assert.ok(saved.rows.find(r => r.vmid === 102).writable);
      const [host] = (await send(app, 'targets', {}, user)).hosts;
      assert.deepEqual(host.readOnly, [102]);
      assert.deepEqual(host.helperReadOnly, [102]);
      assert.equal(host.writableProtected, undefined);
      await send(app, 'connect', protectedTarget, user);
      assert.match(commands.at(-1), /files-ro 102$/);
      await assert.rejects(send(app, 'write', { ...protectedTarget, path }, user), { status: 403 });
    } finally {
      user.expired = true;
      app.prune();
      delete gate.helper;
    }
  });
  await t.test('automatic sign-in never submits credentials when the SSH fingerprint changes', async () => {
    const map = join(tmp, 'mismatch.json');
    writeFileSync(map, JSON.stringify({ 'node:pve': { ...target, hostKey: 'SHA256:' + 'A'.repeat(43) } }));
    const auto = createFiles({ ...autoOptions, env: { ...autoOptions.env, SFTP_TARGETS_FILE: map } });
    const before = auth;
    assert.equal(await auto.signIn(root, 'sample'), false);
    assert.equal(auth, before);
    await assert.rejects(send(auto, 'connect', hostTarget, root), { status: 409 });
  });
  await t.test('only active authorized root sessions can establish a host connection', async () => {
    const auto = createFiles(autoOptions);
    const before = auth;
    assert.equal(await auto.signIn(root, 'PVE:root@pam:ticket'), false);
    assert.equal(await auto.signIn(operator, 'sample'), false);
    assert.equal(await auto.signIn({ ...root, expired: true }, 'sample'), false);
    assert.deepEqual(await send(auto, 'targets', {}, operator), { ids: [101] });
    await assert.rejects(send(auto, 'connect', hostTarget, operator), { status: 403 });
    nodeAllowed = false;
    try {
      assert.equal(await auto.signIn(root, 'sample'), false);
      assert.deepEqual(await send(auto, 'targets', {}, root), { ids: [101] });
    } finally {
      nodeAllowed = true;
    }
    assert.equal(auth, before);
    assert.equal(await auto.signIn(root, 'wrong'), false);
    assert.deepEqual(await send(auto, 'targets', {}, root), {
      ids: [101],
      hosts: [{ node: 'pve', containers: [101, 102], readOnly: [102], session: true }],
    });
    await assert.rejects(send(auto, 'connect', hostTarget, root), { status: 409 });
    await assert.rejects(send(auto, 'connect', lxcTarget, root), { status: 409 });
  });
  await t.test(
    'a pinned secondary node gets its own host login, permissions, channels and lifetime',
    async (t) => {
      const pair = testHostKey();
      const fingerprint =
        'SHA256:' +
        createHash('sha256')
          .update(Buffer.from(pair.public.trim().split(/\s+/)[1], 'base64'))
          .digest('base64')
          .replace(/=+$/, '');
      const remoteFiles = new Map([[path, { attrs: attrs(6), data: Buffer.from('second') }]]);
      const clients = new Set(),
        remoteCommands = [];
      let secondAuth = 0,
        connection,
        secondaryPassword = 'secondary-only',
        online = true,
        allowed = true;
      const otherServer = new Server({ hostKeys: [pair.private] }, (client) => {
        client.setNoDelay(true);
        clients.add(client);
        client.on('error', () => {});
        client.once('close', () => clients.delete(client));
        client.on('authentication', (context) => {
          secondAuth++;
          if (
            context.method === 'password' &&
            ['root', 'tester'].includes(context.username) &&
            context.password === secondaryPassword
          ) {
            connection = client;
            context.accept();
          } else context.reject();
        });
        client.on('ready', () =>
          client.on('session', (accept) => {
            const shell = accept();
            shell.on('sftp', (accept) => serve(accept(), remoteFiles, {}));
            shell.on('exec', (accept, reject, info) => {
              remoteCommands.push(info.command);
              const channel = accept();
              channel.on('error', () => {});
              channel.write(
                JSON.stringify([{ unit: 'second.service', sub: 'running', description: 'Secondary only' }]),
              );
              channel.exit(0);
              channel.end();
            });
          }),
        );
      });
      await new Promise((resolve) => otherServer.listen(0, '127.0.0.1', resolve));
      t.after(() => {
        for (const c of clients) c.end();
        otherServer.close();
      });
      const map = join(tmp, 'two-nodes.json');
      const make = (hostKey = fingerprint, settings = {}) => {
        writeFileSync(
          map,
          JSON.stringify({
            101: target,
            'node:pve': { ...target, containers: [101] },
            'node:other': { ...target, port: otherServer.address().port, hostKey, containers: [103] },
          }),
        );
        return createFiles({
          ...autoOptions,
          env: { ...autoOptions.env, SFTP_TARGETS_FILE: map, ...settings },
          async pve(url) {
            if (url === '/cluster/resources')
              return [
                { node: 'other', type: 'lxc', vmid: 103, status: 'running' },
                { node: 'pve', type: 'node', status: 'online' },
                { node: 'other', type: 'node', status: online ? 'online' : 'offline' },
              ];
            if (decodeURIComponent(url.split('path=')[1]) === '/nodes/other')
              return { '/nodes/other': allowed ? { 'Sys.Console': 1 } : {} };
            return hostOptions.pve(url);
          },
        });
      };
      const app = make(),
        user = { ...root },
        other = { ...root };
      const secondary = { node: 'other' };
      const status = (account = user) => app.hostSession(account, secondary);
      const connect = () => app.hostSession(user, { ...secondary, password: 'secondary-only' });
      const primary = { vmid: 'node:pve' },
        extra = { vmid: 'node:other', pane: 'console-1' };
      const run = (action, body = {}) => send(app, action, body, user);
      const read = async (target) =>
        Buffer.from((await run('read', { ...target, path })).data, 'base64').toString();
      try {
        assert.deepEqual(app.configuredNodes, ['pve', 'other']);
        assert.equal(await app.signIn(user, 'sample'), true);
        assert.equal((await app.hostSession(user, { node: 'pve' })).connected, true);
        assert.equal((await status()).connected, false);
        assert.deepEqual(app.connections(user), [{ node: 'pve', connected: true }]);
        assert.deepEqual(await app.nodeAccess(user, 'other'), { connected: false });
        assert.deepEqual(app.connections(other), []);
        await assert.rejects(app.nodeAccess(operator, 'other'), { status: 403 });
        await run('connect', primary);
        const original = await read(primary);
        assert.notEqual(original, 'second');
        assert.equal((await run('targets')).hosts[1].session, undefined);
        assert.equal((await app.runningServices(user, 'other', 103)).access, 'connect');
        assert.equal(secondAuth, 0);
        await assert.rejects(app.hostSession(operator, secondary), { status: 403 });
        await assert.rejects(app.hostSession(user, { node: 'unknown', password: 'sample' }), {
          status: 403, publicCode: 'HOST_NOT_MAPPED',
        });
        await assert.rejects(app.hostSession(user, { ...secondary, host: 'elsewhere' }), { status: 400 });
        await assert.rejects(app.hostSession(user, { ...secondary, password: 'PVE:ticket' }), { status: 403 });
        online = false;
        await assert.rejects(connect(), { status: 409, message: /offline/ });
        online = true;
        allowed = false;
        await assert.rejects(connect(), { status: 403, message: /Sys\.Console/ });
        allowed = true;
        const wrong = make(hostKey);
        await assert.rejects(wrong.hostSession(user, { ...secondary, password: 'secondary-only' }), {
          status: 403, message: /identity/,
        });
        assert.equal(secondAuth, 0, 'never submit passwords before verifying the pinned node');
        const body = { ...secondary, password: 'secondary-only' };
        assert.deepEqual(await app.hostSession(user, body), { connected: true });
        assert.equal(body.password, '');
        assert.equal(secondAuth, 1);
        assert.equal((await status()).connected, true);
        assert.equal((await status(other)).connected, false);
        assert.deepEqual(await app.nodeAccess(user, 'other'), {
          connected: true, running: 1, files: 1, readOnly: 0, services: 1,
        });
        assert.deepEqual(await app.nodeAccess(other, 'other'), { connected: false });
        assert.equal(secondAuth, 1, 'access reports must never try an additional sign-in');
        assert.deepEqual(
          (await run('targets')).hosts.map((h) => [h.node, h.containers, h.session]),
          [
            ['pve', [101], true],
            ['other', [103], true],
          ],
        );
        await run('connect', extra);
        assert.equal(await read(extra), 'second');
        assert.equal(await read(primary), original);
        await assert.rejects(run('read', { ...extra, vmid: primary.vmid, path }), { status: 409 });
        assert.equal((await app.runningServices(user, 'other', 101)).access, 'setup');
        assert.equal((await app.runningServices(user, 'pve', 103)).access, 'setup');
        assert.equal((await app.runningServices(other, 'other', 103)).access, 'connect');
        assert.deepEqual(
          (await app.runningServices(user, 'other', 103)).services.map((v) => v.name),
          ['second.service'],
        );
        assert.match(remoteCommands[0], /lxc-attach -n 103 /);
        allowed = false;
        await assert.rejects(app.nodeAccess(user, 'other'), { status: 403 });
        assert.match((await app.runningServices(user, 'other', 103)).reason, /Sys\.Console/);
        await assert.rejects(read(extra), { status: 403 });
        assert.equal(await read(primary), original);
        allowed = true;
        await run('connect', extra);
        const closed = once(connection, 'close');
        connection.end();
        await closed;
        for (let n = 0; n < 50 && (await status()).connected; n++) await new Promise((r) => setTimeout(r, 10));
        assert.equal((await status()).connected, false);
        assert.equal(await read(primary), original);
        await connect();
        assert.equal(secondAuth, 2);
        const logout = once(connection, 'close');
        user.expired = true;
        app.prune();
        await logout;
        assert.deepEqual(app.connections(user), []);
        await assert.rejects(status(), { status: 403 });
        assert.match((await app.runningServices(user, 'other', 103)).reason, /Sign in/);
        await assert.rejects(read(primary), { status: 401 });
        user.expired = false;
        assert.equal((await status()).connected, false);
        assert.equal((await app.hostSession(user, { node: 'pve' })).connected, false);
        await assert.rejects(read(primary), { status: 409 });
      } finally {
        user.expired = true;
        app.prune();
      }

      secondaryPassword = 'sample';
      const optIn = { ...secondary, enabled: true };
      const tester = { username: 'tester@pam', hostAccess: true, sudoEnabled: true };
      const enroll = async (name, options = {}, user = root) => {
        const env = { ATLAS_ACCESS_POLICY: join(tmp, name), ATLAS_SUDO_USERS: tester.username, ...options };
        const api = make(fingerprint, env);
        const account = { ...user };
        try {
          await api.hostSession(account, { ...secondary, password: 'sample' });
          await api.hostSignIn(account, optIn);
          return env;
        } finally {
          account.expired = true;
          api.prune();
        }
      };
      await t.test('saving a host requires a live connection and current node permission', async () => {
        const api = make(fingerprint, { ATLAS_ACCESS_POLICY: join(tmp, 'consent') });
        const account = { ...root };
        const before = secondAuth;
        try {
          assert.deepEqual(api.automaticNodes(account), ['pve']);
          await assert.rejects(api.hostSignIn(account, optIn), { status: 403 });
          await assert.rejects(api.hostSignIn(operator, optIn), { status: 403 });
          await assert.rejects(api.hostSignIn(account, { ...optIn, host: 'elsewhere' }), { status: 400 });
          await assert.rejects(api.hostSignIn(account, { ...optIn, node: 'lxc:103' }), { status: 403 });
          assert.equal(secondAuth, before);
          await send(api, 'connect', { ...extra, username: 'root', password: 'sample' }, account);
          await assert.rejects(api.hostSignIn(account, optIn), { status: 403 }, 'a file pane is not a host login');
          await api.hostSession(account, { ...secondary, password: 'sample' });
          await assert.rejects(api.hostSignIn({ ...root }, optIn), { status: 403 });
          allowed = false;
          await assert.rejects(api.hostSignIn(account, optIn), { status: 403 });
          allowed = true;
          assert.deepEqual(api.automaticNodes(account), ['pve']);
          const saved = await api.hostSignIn(account, optIn);
          assert.deepEqual(saved.automaticNodes, ['pve', 'other']);
          assert.equal(secondAuth, before + 2);
        } finally {
          allowed = true;
          account.expired = true;
          api.prune();
        }
      });
      await t.test('a fresh PAM login shares each opted-in host across tools for this user only', async () => {
        const env = await enroll('two-hosts');
        const api = make(fingerprint, env);
        const account = { ...root }, named = { ...tester };
        const before = secondAuth;
        try {
          assert.deepEqual(api.automaticNodes(named), ['pve']);
          assert.equal(await api.signIn(named, 'sample'), true);
          assert.equal(await api.signIn(account, 'PVE:root@pam:ticket'), false);
          assert.equal(await api.signIn({ ...account, expired: true }, 'sample'), false);
          assert.equal(secondAuth, before);
          const first = auth;
          assert.deepEqual(api.automaticNodes(account), ['pve', 'other']);
          // The first file pane can open before all the SSH handshakes finish.
          const [signedIn] = await Promise.all([
            api.signIn(account, 'sample'),
            send(api, 'connect', extra, account),
          ]);
          assert.equal(signedIn, true);
          assert.equal((await api.hostSession(account, { node: 'pve' })).connected, true);
          assert.equal((await api.hostSession(account, secondary)).connected, true);
          assert.equal((await api.hostSession(named, secondary)).connected, false);
          const file = await send(api, 'read', { ...extra, path }, account);
          assert.equal(Buffer.from(file.data, 'base64').toString(), 'second');
          assert.equal((await api.runningServices(account, 'other', 103)).services[0].name, 'second.service');
          guestAllowed = false;
          assert.match((await api.runningServices(account, 'other', 103)).reason, /VM\.Console/);
          assert.equal(auth, first + 1);
          assert.equal(secondAuth, before + 1);
          const logout = once(connection, 'close');
          account.expired = true;
          api.prune();
          await logout;
          await assert.rejects(send(api, 'read', { ...extra, path }, account), { status: 401 });
          assert.equal((await api.hostSession(named, { node: 'pve' })).connected, true);
        } finally {
          guestAllowed = true;
          named.expired = account.expired = true;
          api.prune();
        }
      });
      await t.test('a named account can opt in without a default host and retains its service restrictions', async () => {
        const env = await enroll('named-host', { FILE_SESSION_NODE: '', ATLAS_SERVICE_IDS: '103' }, tester);
        const api = make(fingerprint, env);
        const named = { ...tester };
        const before = secondAuth, first = auth, commands = remoteCommands.length;
        try {
          assert.deepEqual(api.automaticNodes(root), []);
          assert.equal(await api.signIn({ ...named, hostAccess: false }, 'sample'), false);
          assert.equal(secondAuth, before);
          assert.deepEqual(api.automaticNodes(named), ['other']);
          assert.equal(await api.signIn(named, 'sample'), true);
          assert.equal((await api.hostSession(named, secondary)).connected, true);
          assert.match((await api.runningServices(named, 'other', 103)).reason, /Owner access/);
          assert.equal(remoteCommands.length, commands);
          assert.equal(auth, first, 'no login to a guest or unselected primary');
          assert.equal(secondAuth, before + 1);
        } finally {
          named.expired = true;
          api.prune();
        }
      });
      await t.test('a changed pin, missing ACL or offline node never receives the PAM password', async () => {
        const env = await enroll('guarded-host');
        const before = secondAuth;
        for (const reason of ['pin', 'permission', 'offline']) {
          const api = make(reason === 'pin' ? hostKey : fingerprint, env);
          const account = { ...root };
          try {
            allowed = reason !== 'permission';
            online = reason !== 'offline';
            if (reason === 'pin') assert.deepEqual(api.automaticNodes(account), ['pve']);
            assert.equal(await api.signIn(account, 'sample'), true, reason);
            assert.equal((await api.hostSession(account, { node: 'pve' })).connected, true);
            assert.equal(secondAuth, before, reason);
          } finally {
            online = allowed = true;
            account.expired = true;
            api.prune();
          }
        }
      });
      await t.test('one rejected password leaves the primary usable and allows manual recovery and removal', async () => {
        const env = await enroll('recover-host');
        const api = make(fingerprint, env);
        const account = { ...root };
        const before = secondAuth;
        try {
          secondaryPassword = 'secondary-only';
          assert.equal(await api.signIn(account, 'sample'), true);
          assert.equal((await api.hostSession(account, { node: 'pve' })).connected, true);
          const failed = await api.hostSession(account, secondary);
          assert.equal(failed.connected, false);
          assert.match(failed.failure, /\S/);
          assert.doesNotMatch(failed.failure, /sample|secondary-only/);
          assert.equal(secondAuth, before + 1);
          await api.hostSession(account, { ...secondary, password: secondaryPassword });
          assert.deepEqual(await api.hostSession(account, secondary), { connected: true });
          online = false;
          const removed = await api.hostSignIn(account, { ...secondary, enabled: false });
          assert.deepEqual(removed.automaticNodes, ['pve']);
          online = true;
          assert.deepEqual(make(fingerprint, env).automaticNodes(account), ['pve']);
          assert.equal(secondAuth, before + 2);
        } finally {
          online = true;
          secondaryPassword = 'sample';
          account.expired = true;
          api.prune();
        }
      });
    },
  );
  await t.test('logout while permissions are being checked cancels host authentication', async () => {
    const wait = Promise.withResolvers();
    const auto = createFiles({ ...autoOptions, pve: () => wait.promise });
    const user = { ...root };
    const before = auth;
    const pending = auto.signIn(user, 'sample');
    user.expired = true;
    auto.prune();
    wait.resolve({ '/nodes/pve': { 'Sys.Console': 1 } });
    assert.equal(await pending, false);
    assert.equal(auth, before);
  });
  await t.test('closing and reusing a pane during host login cancels its first connection', async () => {
    const wait = Promise.withResolvers();
    let initial = true;
    const auto = createFiles({
      ...autoOptions,
      pve(path) {
        if (!initial) return hostOptions.pve(path);
        initial = false;
        return wait.promise;
      },
    });
    const user = { ...root };
    const pane = 'console-4';
    const open = (op, body = {}) => send(auto, op, { ...body, pane }, user);
    try {
      const login = auto.signIn(user, 'sample');
      const cancelled = assert.rejects(open('connect', hostTarget), { status: 409 });
      await open('close');
      const active = open('connect', lxcTarget);
      wait.resolve({ '/nodes/pve': { 'Sys.Console': 1 } });
      assert.equal(await login, true);
      await cancelled;
      assert.deepEqual(await active, { cwd: '/home' });
      assert.ok((await open('read', { ...lxcTarget, path })).data);
      await assert.rejects(open('read', { ...hostTarget, path }), { status: 409 });
    } finally {
      user.expired = true;
      auto.prune();
    }
  });
  await t.test('idle copy endpoints can be reopened without overwriting a different pane or retrying a write', async () => {
    const auto = createFiles(autoOptions);
    const user = { ...root };
    const call = (op, body) => send(auto, op, body, user);
    const source = { ...lxcTarget, pane: 'explorer-1' };
    const destination = { ...hostTarget, pane: 'explorer-2' };
    const direct = { ...creds, pane: 'explorer-3' };
    const read = () => call('read', { ...source, path });
    const target = '/home/idle-copy.txt';
    const write = data => call('write', { ...destination, path: target, data, revision: null });
    const closed = { status: 409, publicCode: 'SFTP_PANE_CLOSED' };
    try {
      await assert.rejects(call('connect', source), { status: 409, publicCode: 'SFTP_HOST_REQUIRED' });
      assert.ok(await auto.signIn(user, 'sample'));
      for (const info of [source, destination, direct]) await call('connect', info);
      const before = auth;
      const { data } = await read();
      const future = Date.now() + 600001;
      const clock = t.mock.method(Date, 'now', () => future);
      try { auto.prune(); } finally { clock.mock.restore(); }
      await assert.rejects(read(), closed);
      await assert.rejects(write(data), closed);
      await assert.rejects(call('read', { pane: direct.pane, vmid: 101, path }), closed);
      assert.ok(!files.has(target));
      await call('connect', { ...hostTarget, pane: source.pane });
      await assert.rejects(read(), { status: 409, publicCode: 'SFTP_PANE_CHANGED' });
      for (const info of [source, destination]) await call('connect', info);
      await write((await read()).data);
      assert.equal(files.get(target).data.toString('base64'), data);
      await assert.rejects(write(data), e => e.status === 409 && !e.publicCode);
      assert.equal(auth, before);
    } finally {
      files.delete(target);
      user.expired = true;
      auto.prune();
    }
  });
  await t.test('a reused tab slot blocks file and folder deletion until explicit reconnection', async () => {
    const app = createFiles(autoOptions);
    const user = { ...root };
    const call = (op, body) => send(app, op, body, user);
    const changed = { status: 409, publicCode: 'SFTP_PANE_CHANGED' };
    const file = { ...lxcTarget, path: '/home/tab-file', confirm: true, expected: { size: 0, mtime: 100 } };
    const folder = { ...lxcTarget, path: '/home/tab-folder' };
    files.set(file.path, { attrs: attrs(), removable: true });
    files.set(folder.path, { attrs: attrs(0, 0o40755) });
    try {
      assert.ok(await app.signIn(user, 'sample'));
      await call('connect', lxcTarget);
      await call('connect', hostTarget);
      await assert.rejects(call('delete', file), changed);
      await assert.rejects(call('list', { ...folder, forDelete: true }), changed);
      await assert.rejects(call('delete', { ...folder, confirm: true, kind: 'dir' }), changed);
      await assert.rejects(call('list', { ...lxcTarget, path: '/home' }), changed);
      assert.ok((await call('read', { ...hostTarget, path })).data);
      await call('connect', lxcTarget);
      assert.ok(files.has(file.path) && files.has(folder.path));
      assert.deepEqual(await call('delete', file), { ok: true });
      assert.deepEqual((await call('list', { ...folder, forDelete: true })).entries, []);
      assert.deepEqual(await call('delete', { ...folder, confirm: true, kind: 'dir' }), { ok: true });
    } finally {
      user.expired = true;
      app.prune();
      files.delete(file.path);
      files.delete(folder.path);
    }
  });
  await t.test('a switch in host privilege requires explicit reconnection in both directions', async () => {
    const env = { ...autoOptions.env, ATLAS_OWNERS: 'tester@pam', ATLAS_SUDO_USERS: 'tester@pam' };
    const app = createFiles({ ...autoOptions, env });
    const user = { username: 'tester@pam', hostAccess: true, sudoEnabled: true, atlasOwner: true };
    const call = (op, body) => send(app, op, body, user);
    const elevated = { ...hostTarget, elevated: true };
    gate.helper = { ok: true, owner: true, write: [101], readOnly: [102], pythonReadOnly: [] };
    try {
      assert.ok(await app.signIn(user, 'sample'));
      for (const [current, stale] of [[hostTarget, elevated], [elevated, hostTarget]]) {
        await call('connect', current);
        await assert.rejects(call('delete', { ...stale, path, confirm: true }),
          { status: 409, publicCode: 'SFTP_PANE_CHANGED' });
        assert.ok((await call('read', { ...current, path })).data);
      }
    } finally {
      user.expired = true;
      app.prune();
      delete gate.helper;
    }
  });
  await t.test('explorers on one node isolate the same target from console files and each other', async () => {
    const auto = createFiles(autoOptions);
    const user = { ...root };
    const call = (action, body) => send(auto, action, body, user);
    try {
      assert.equal(await auto.signIn(user, 'sample'), true);
      const names = ['main', 'explorer-1', 'explorer-11', 'console-0'];
      for (const pane of ['explorer-0', 'explorer-01', 'explorer-12', 'explorer-1 ', ['explorer-1']])
        await assert.rejects(call('connect', { ...lxcTarget, pane }), { status: 400 });
      for (const pane of names) await call('connect', { ...lxcTarget, pane });
      await call('close', { pane: 'explorer-1' });
      const read = pane => call('read', { ...lxcTarget, pane, path });
      await assert.rejects(read('explorer-1'), { status: 409 });
      for (const pane of ['main', 'explorer-11', 'console-0']) assert.ok((await read(pane)).data);
      await call('connect', { ...hostTarget, pane: 'explorer-1' });
      await assert.rejects(read('explorer-1'), { status: 409 });
      await assert.rejects(send(auto, 'read', { ...lxcTarget, pane: 'explorer-11', path }, { ...user }), { status: 409 });
      assert.ok((await read('explorer-11')).data);
    } finally {
      user.expired = true;
      auto.prune();
    }
  });
  await t.test(
    'six console pairs share one login with main and legacy panes, with independent lifetimes',
    async () => {
      const auto = createFiles(autoOptions);
      const user = { ...root };
      const open = (op, body) => send(auto, op, body, user);
      const read = (body) => open('read', { ...body, path });
      const slots = Array.from({ length: 6 }, (_, i) => ({
        ...(i === 5 ? protectedTarget : lxcTarget),
        pane: 'console-' + i,
      }));
      const all = [hostTarget, { ...lxcTarget, pane: 'console' }, ...slots];
      const before = auth;
      try {
        assert.equal(await auto.signIn(user, 'sample'), true);
        for (const pane of ['console-6', 'console--1', 'console-01', '__proto__', 'main ', ['main'], null])
          await assert.rejects(open('connect', { ...hostTarget, pane }), { status: 400 });
        await Promise.all(all.map((body) => open('connect', body)));
        assert.ok((await Promise.all(all.map(read))).every((result) => result.data));
        await assert.rejects(open('delete', { ...slots[5], path, confirm: true }), { status: 403 });
        await assert.rejects(read({ ...slots[0], ...hostTarget }), { status: 409 });
        await assert.rejects(send(auto, 'read', { ...slots[0], path }, { ...user }), { status: 409 });
        await open('close', { pane: slots[0].pane });
        await assert.rejects(read(slots[0]), { status: 409 });
        const replacement = { ...hostTarget, pane: slots[0].pane };
        await open('connect', replacement);
        assert.ok((await read(replacement)).data);
        assert.ok((await read(slots[1])).data);
        await assert.rejects(read(slots[0]), { status: 409 });
        const start = Date.now();
        let now = start + 300000;
        const clock = t.mock.method(Date, 'now', () => now);
        try {
          assert.ok((await read(slots[1])).data);
          now = start + 600001;
          auto.prune();
          await assert.rejects(read(replacement), { status: 409 });
          assert.ok((await read(slots[1])).data);
        } finally {
          clock.mock.restore();
        }
        assert.equal(auth, before + 1);
        user.expired = true;
        auto.prune();
        user.expired = false;
        await assert.rejects(read(slots[1]), { status: 409 });
      } finally {
        user.expired = true;
        auto.prune();
      }
    },
  );
  await t.test(
    'a single host login opens independent host and container channels, preserving protection',
    async () => {
      const auto = createFiles(autoOptions);
      const user = { ...root };
      const open = (op, body = {}) => send(auto, op, body, user);
      const before = auth;
      try {
        assert.equal(await auto.signIn(user, 'sample'), true);
        assert.equal(auth, before + 1);
        for (const credentials of [nodeCreds, through, { ...hostTarget, password: 'sample' }])
          await assert.rejects(open('connect', credentials), { status: 400 });
        await assert.rejects(open('connect', { vmid: 101 }), { status: 400 });
        await assert.rejects(send(auto, 'connect', hostTarget, { ...user }), { status: 409 });
        assert.deepEqual(await open('connect', hostTarget), { cwd: '/home' });
        assert.ok((await open('read', { ...hostTarget, path })).data);
        await assert.rejects(open('close', { pane: 'other' }), { status: 400 });
        await open('connect', { ...lxcTarget, pane: 'console' });
        assert.ok((await open('read', { ...lxcTarget, path, pane: 'console' })).data);
        const request = { ...lxcTarget, path: '/home/delete-console.txt', confirm: true };
        files.set(request.path, { attrs: attrs(), removable: true });
        await assert.rejects(open('delete', request), { status: 409 });
        assert.deepEqual(await open('delete', { ...request, pane: 'console' }), { ok: true });
        assert.ok(!files.has(request.path));
        await assert.rejects(open('read', { ...lxcTarget, path }), { status: 409 });
        assert.ok((await open('read', { ...hostTarget, path })).data);
        await open('close');
        assert.ok((await open('read', { ...lxcTarget, path, pane: 'console' })).data);
        await open('close', { pane: 'console' });
        await assert.rejects(open('read', { ...hostTarget, path }), { status: 409 });
        await open('connect', lxcTarget);
        assert.equal(commands.at(-1), cmd);
        assert.ok((await open('read', { ...lxcTarget, path })).data);
        const future = Date.now() + 600001;
        const clock = t.mock.method(Date, 'now', () => future);
        try {
          auto.prune();
        } finally {
          clock.mock.restore();
        }
        await assert.rejects(open('read', { ...lxcTarget, path }), { status: 409 });
        await open('connect', lxcTarget);
        await open('connect', protectedTarget);
        assert.equal(commands.at(-1), cmd.replace('101', '102') + ' -R');
        await assert.rejects(open('read', { ...lxcTarget, path }), { status: 409 });
        assert.ok((await open('list', { ...protectedTarget, path: '/home' })).entries.length);
        await assert.rejects(open('mkdir', { ...protectedTarget, path: '/home/blocked' }), { status: 403 });
        await open('connect', hostTarget);
        assert.ok((await open('read', { ...hostTarget, path })).data);
        assert.equal(auth, before + 1);
        await open('connect', creds);
        assert.ok((await open('read', { vmid: 101, path })).data);
        await open('connect', lxcTarget);
        assert.equal(auth, before + 2, 'Only the separate direct container login should reauthenticate');
        guestAllowed = false;
        await assert.rejects(open('read', { ...lxcTarget, path }), { status: 403 });
        guestAllowed = true;
        await open('connect', hostTarget);
        nodeAllowed = false;
        await assert.rejects(open('read', { ...hostTarget, path }), { status: 403 });
      } finally {
        guestAllowed = nodeAllowed = true;
        user.expired = true;
        auto.prune();
      }
    },
  );
  await t.test('folder scans require the pinned login, both console rights and a running mapped LXC', async () => {
    const auto = createFiles(autoOptions);
    const user = { ...root };
    const node = { node: 'pve', type: 'node', path: '/' };
    const lxc = { ...node, type: 'lxc', vmid: 101 };
    const run = (payload, session = user) => auto.diskUsage(session, payload);
    const count = commands.length;
    try {
      await assert.rejects(run(node), { status: 409 });
      await assert.rejects(run(node, operator), { status: 403 });
      await assert.rejects(run(node, { ...root, expired: true }), { status: 401 });
      assert.equal(await auto.signIn(user, 'sample'), true);
      await assert.rejects(run(lxc, { ...user }), { status: 409 });
      for (const body of [
        { ...node, vmid: 101 },
        { ...node, command: 'other' },
        { ...lxc, type: 'qemu' },
        { ...lxc, vmid: '101' },
        { ...lxc, vmid: 101.3 },
        { ...lxc, vmid: '101 --' },
        { ...node, path: '../' },
        { ...node, path: '/etc/../tmp' },
        { ...node, path: '/home\n/test' },
        { ...node, path: '/foo//bar' },
        { ...node, path: '/' + 'x'.repeat(4096) },
      ])
        await assert.rejects(run(body), { status: 400 });
      for (const path of ['/proc', '/dev/null', '/sys/fs', '/run/secrets'])
        await assert.rejects(run({ ...lxc, path }), { status: 403 });
      await assert.rejects(run({ ...node, node: 'other' }), { status: 403 });
      await assert.rejects(run({ ...lxc, vmid: 999 }), { status: 403 });
      for (const vmid of [103, 104, 105, 106]) await assert.rejects(run({ ...lxc, vmid }), { status: 409 });
      nodeAllowed = false;
      await assert.rejects(run(node), { status: 403 });
      await assert.rejects(run(lxc), { status: 403 });
      nodeAllowed = true;
      guestAllowed = false;
      await assert.rejects(run(lxc), { status: 403 });
      guestAllowed = true;
      assert.equal(commands.length, count);
      gate.disk = (command, input) => {
        assert.match(command, /pct exec 102 --/);
        assert.equal(input, '1\n\n');
        return { status: 0, stdout: 'dhome\0\0' + '4096\t./home\0' + '8192\t.\0' };
      };
      const first = run({ ...lxc, vmid: 102 });
      await assert.rejects(run(node), { status: 409 });
      assert.deepEqual(await first, {
        path: '/',
        total: 8192,
        partial: false,
        items: [{ name: 'home', directory: true, size: 4096 }],
      });
    } finally {
      delete gate.disk;
      nodeAllowed = guestAllowed = true;
      user.expired = true;
      auto.prune();
    }
  });
  await t.test(
    'disk usage runs a fixed, noninteractive scanner through SSH and simulated pct with data on stdin',
    async () => {
      const auto = createFiles(autoOptions);
      const user = { ...root };
      const folder = join(tmp, "data ' $() ; [*] — test");
      const child = join(folder, 'subfolder');
      const link = join(folder, 'link');
      const pct = join(tmp, 'fake-pct');
      mkdirSync(folder);
      mkdirSync(child);
      writeFileSync(join(folder, 'large file'), Buffer.alloc(32000, 7));
      writeFileSync(join(child, 'inside'), Buffer.alloc(4000, 8));
      symlinkSync(child, link);
      writeFileSync(
        pct,
        '#!/bin/sh\n[ ! -t 0 ] && [ "$1 $2 $3" = "exec 101 --" ] || exit 94\nshift 3\nexec "$@"\n',
        { mode: 0o700 },
      );
      const run = (path, id) =>
        auto.diskUsage(
          user,
          id ? { node: 'pve', type: 'lxc', vmid: id, path } : { node: 'pve', type: 'node', path },
        );
      try {
        assert.equal(await auto.signIn(user, 'sample'), true);
        gate.disk = (command, input) => {
          assert.ok(!command.includes(folder));
          assert.ok(input.includes(folder.slice(1).replaceAll('/', '\n')) && input.endsWith('\n\n'));
          assert.ok(command.includes('timeout') && command.includes('nice -n') && command.includes('ionice'));
          const local = command.replace('/usr/sbin/pct', '"$MOCK_PCT"');
          assert.ok(!local.includes('/usr/sbin/pct'));
          const result = spawnSync('/bin/sh', ['-c', local], {
            input,
            env: { ...process.env, MOCK_PCT: pct },
            timeout: 3000,
          });
          assert.ok([0, 11].includes(result.status), String(result.stderr));
          return result;
        };
        const host = await run(folder);
        assert.equal(host.path, folder);
        assert.equal(host.partial, false);
        assert.ok(host.total >= 36000);
        assert.deepEqual(
          host.items.map((item) => [item.name, item.directory]),
          [
            ['large file', false],
            ['subfolder', true],
          ],
        );
        assert.deepEqual(await run(folder, 101), host);
        assert.match(commands.at(-1), /pct exec 101 --/);
        await assert.rejects(run(link), { status: 400 });
        await assert.rejects(run(join(link, 'fake'), 101), { status: 400 });
        await assert.rejects(run(join(folder, 'large file')), { status: 400 });
      } finally {
        delete gate.disk;
        user.expired = true;
        auto.prune();
      }
    },
  );
  await t.test('disk scan output is bounded, sorted, redacted and scoped until delivery', async () => {
    const auto = createFiles(autoOptions);
    const user = { ...root };
    const run = () => auto.diskUsage(user, { node: 'pve', type: 'node', path: '/' });
    try {
      assert.equal(await auto.signIn(user, 'sample'), true);
      const rows = Array.from({ length: 80 }, (_, i) => 'name' + i);
      const stdout =
        rows.map((name) => 'f' + name + '\0').join('') +
        '\0' +
        rows.map((name, n) => n + 1 + '\t./' + name + '\0').join('');
      gate.disk = () => ({ status: 124, stdout: stdout + '9\t./truncated' });
      const partial = await run();
      assert.equal(partial.partial, true);
      assert.equal(partial.total, null);
      assert.equal(partial.items.length, 60);
      assert.equal(partial.items[0].size, 80);
      assert.equal(partial.items[59].name, 'name20');
      gate.disk = () => ({ status: 0, stdout: 'f../private\0\0' + '42\t./../private\0' + '99\t.\0' });
      assert.deepEqual(await run(), { path: '/', total: 99, partial: true, items: [] });
      for (const [status, expected] of [
        [124, 504],
        [127, 502],
        [12, 403],
      ]) {
        gate.disk = () => ({ status, stdout: 'malformed response' });
        await assert.rejects(run(), (e) => e.status === expected && !/private|malformed/.test(e.message));
      }
      gate.disk = () => ({ status: 0, stdout: Buffer.alloc(2097153, 0x65) });
      await assert.rejects(run(), { status: 413 });
      gate.disk = () => {
        user.expired = true;
        return { status: 0, stdout: '\0' + '1000\t.\0' };
      };
      await assert.rejects(run(), { status: 409 });
    } finally {
      delete gate.disk;
      user.expired = true;
      auto.prune();
    }
  });
  await t.test('package jobs require a pinned root session and writable, non-service targets', async () => {
    const map = join(tmp, 'package-targets.json');
    const env = {
      SFTP_TARGETS_FILE: map, ATLAS_SERVICE_IDS: '111,112', PROTECTED_IDS: '102,113',
      ATLAS_FILE_POLICY: join(tmp, 'package-policy.json'),
    };
    writeFileSync(map, JSON.stringify({
      'node:pve': { ...target, containers: [101, 102, 111], writableProtected: [102], serviceReadOnly: [112], pythonReadOnly: [113] },
      'node:other': { ...target, containers: [103] },
    }));
    const online = { type: 'node', node: 'pve', status: 'online' };
    const options = {
      ...hostOptions, env,
      async pve(path) {
        if (path === '/cluster/resources') return [online, ...guestList];
        if (path === '/access/permissions?path=%2Fnodes%2Fother') return {};
        return hostOptions.pve(path);
      },
    };
    const app = createFiles(options);
    const user = { ...root };
    const host = { type: 'node', node: 'pve', name: 'pve' };
    const lxc = { type: 'lxc', node: 'pve', name: '', vmid: 101 };
    const start = { id: 'a'.repeat(32), action: 'start', mode: 'upgrade' };
    const count = commands.length;
    const blocked = (g, account = user) => app.packageBlockReason(account, g);
    try {
      for (const flag of ['ENABLE_PACKAGE_UPDATES', 'ENABLE_CONSOLE', 'ENABLE_NODE_SHELL']) {
        const off = createFiles({ ...options, env: { ...env, [flag]: '0' } });
        assert.match(off.packageBlockReason(user, host), /disabled|Enable consoles/);
      }
      assert.match(blocked(host), /Connect/);
      await assert.rejects(app.packageStep(user, host, start), { status: 403 });
      assert.equal((await app.hostSession(user, { node: 'pve', password: 'sample' })).connected, true);
      assert.equal(blocked(host), '');
      assert.equal(blocked(lxc), '');
      assert.match(blocked(host, { username: 'tester@pam', hostAccess: true, atlasOwner: true }), /root@pam/);
      assert.match(blocked(host, { ...root }), /Connect/);
      assert.match(blocked({ ...lxc, node: 'other', vmid: 103 }), /Connect/);
      for (const vmid of [102, 103, 111, 112, 113, 999, '101']) {
        const guest = { ...lxc, vmid };
        assert.ok(blocked(guest));
        await assert.rejects(app.packageStep(user, guest, start), { status: 403 });
      }
      for (const g of [{ ...host, vmid: 101 }, { ...host, name: 'other' }, { ...lxc, type: 'qemu' }])
        await assert.rejects(app.packageStep(user, g, start), { status: 403 });
      for (const extra of [{ command: 'extra' }, { id: 'bad' }, { action: 'bad' }, { mode: 'bad' }])
        await assert.rejects(app.packageStep(user, lxc, { ...start, ...extra }), { status: 400 });
      const { revision } = await app.access(user, {});
      await app.access(user, { node: 'pve', vmid: 101, mode: 'read', revision, confirm: true });
      assert.match(blocked(lxc), /read-only/);
      await assert.rejects(app.packageStep(user, lxc, start), { status: 403 });
      assert.equal(commands.length, count);
    } finally {
      user.expired = true;
      app.prune();
    }
  });
  await t.test('package jobs bind each dispatch to fresh PVE placement, permissions and fixed commands', async () => {
    const host = { type: 'node', node: 'pve', name: 'pve' };
    const lxc = { type: 'lxc', node: 'pve', name: 'app', vmid: 101 };
    const start = { id: 'f'.repeat(32), action: 'start', mode: 'upgrade' };
    const status = { ...start, action: 'status' };
    const user = { ...root };
    let guest = { ...lxc, status: 'running' }, online = true, expire = false, extra = [];
    const app = createFiles({
      ...autoOptions,
      async pve(path) {
        if (path !== '/cluster/resources') return hostOptions.pve(path);
        if (expire) user.expired = true;
        return [{ ...host, status: online ? 'online' : 'offline' }, guest, ...extra];
      },
    });
    const count = commands.length;
    try {
      assert.equal(await app.signIn(user, 'sample'), true);
      nodeAllowed = false;
      await assert.rejects(app.packageStep(user, host, start), { status: 403 });
      await assert.rejects(app.packageStep(user, lxc, start), { status: 403 });
      nodeAllowed = true;
      guestAllowed = false;
      await assert.rejects(app.packageStep(user, lxc, start), { status: 403 });
      guestAllowed = true;
      online = false;
      await assert.rejects(app.packageStep(user, host, start), { status: 409 });
      online = true;
      for (const change of [{ node: 'other' }, { name: 'renamed' }, { lock: 'migrate' }, { template: 1 }, { status: 'stopped' }, { type: 'qemu' }]) {
        guest = { ...lxc, status: 'running', ...change };
        await assert.rejects(app.packageStep(user, lxc, start), { status: 409 });
      }
      guest = { ...lxc, status: 'running' };
      for (const duplicate of [{ ...guest, node: 'other' }, { ...guest, type: 'qemu' }, { ...host, status: 'online' }]) {
        extra = [duplicate];
        await assert.rejects(app.packageStep(user, lxc, start), { status: 409 });
      }
      extra = [];
      assert.equal(commands.length, count);
      const running = { state: 'running', phase: 'starting', log: '' };
      const done = { state: 'succeeded', phase: 'complete', log: 'done', exitCode: 0, rebootRequired: true };
      gate.report = JSON.stringify(running);
      assert.deepEqual(await app.packageStep(user, lxc, start), running);
      assert.equal(commands.at(-1), packageCommand({ ...start, vmid: 101 }));
      guestAllowed = false;
      await assert.rejects(app.packageStep(user, lxc, status), { status: 403 });
      guestAllowed = true;
      gate.report = JSON.stringify(done);
      assert.deepEqual(await app.packageStep(user, lxc, status), done);
      assert.equal(commands.at(-1), packageCommand({ ...status, vmid: 101 }));
      const refresh = { ...start, mode: 'refresh', id: 'b'.repeat(32) };
      assert.deepEqual(await app.packageStep(user, host, refresh), done);
      assert.equal(commands.at(-1), packageCommand(refresh));
      gate.report = 'private response';
      const uncertain = await app.packageStep(user, host, status);
      assert.equal(uncertain.state, 'unknown');
      assert.doesNotMatch(JSON.stringify(uncertain), /private/);
      delete gate.report;
      gate.fail = true;
      assert.equal((await app.packageStep(user, lxc, start)).state, 'unknown');
      expire = true;
      await assert.rejects(app.packageStep(user, lxc, start), { status: 409 });
      assert.equal(commands.length, count + 5);
    } finally {
      delete gate.report;
      delete gate.fail;
      nodeAllowed = guestAllowed = true;
      user.expired = true;
      app.prune();
    }
  });
  await t.test('package inspection requires a pinned node and an active, authorized, running target', async () => {
    const auto = createFiles(autoOptions);
    const user = { ...root };
    const host = { type: 'node', node: 'pve' };
    const lxc = { type: 'lxc', node: 'pve', vmid: 101 };
    const read = (body, session = user) => auto.packageUpdates(session, body);
    const count = commands.length;
    try {
      await assert.rejects(read(host), { status: 409 });
      await assert.rejects(read(host, operator), { status: 403 });
      await assert.rejects(read(host, { ...user, expired: true }), { status: 401 });
      assert.equal(await auto.signIn(user, 'sample'), true);
      for (const body of [
        null,
        [],
        {},
        { ...host, vmid: 101 },
        { ...host, command: 'extra' },
        { ...lxc, type: 'qemu' },
        { ...lxc, vmid: '101' },
        { ...lxc, vmid: 101.3 },
        { ...lxc, path: '/' },
      ])
        await assert.rejects(read(body), { status: 400 });
      await assert.rejects(read({ ...host, node: 'other' }), { status: 403 });
      await assert.rejects(read({ ...lxc, vmid: 999 }), { status: 403 });
      for (const vmid of [103, 104, 105, 106]) await assert.rejects(read({ ...lxc, vmid }), { status: 409 });
      nodeAllowed = false;
      await assert.rejects(read(host), { status: 403 });
      await assert.rejects(read(lxc), { status: 403 });
      nodeAllowed = true;
      guestAllowed = false;
      await assert.rejects(read(lxc), { status: 403 });
      guestAllowed = true;
      assert.equal(commands.length, count);
      gate.report = JSON.stringify({
        metadata: null,
        partial: true,
        packages: [],
        history: [],
        packageCount: 0,
        historyCount: 0,
        historyAvailable: false,
        historyTruncated: false,
        settings: 'private',
      });
      const pending = read(host);
      await assert.rejects(read(lxc), { status: 429 });
      assert.equal((await pending).verified, false);
      assert.doesNotMatch(commands.at(-1), /pct exec/);
      const result = await read(lxc);
      assert.equal(result.metadataState, 'missing');
      assert.doesNotMatch(JSON.stringify(result), /private/);
      assert.match(commands.at(-1), /pct exec 101 -- \/usr\/bin\/python3 -I -B/);
      gate.report = 'bad package metadata';
      await assert.rejects(read(lxc), { status: 422 });
    } finally {
      delete gate.report;
      nodeAllowed = guestAllowed = true;
      user.expired = true;
      auto.prune();
    }
  });
  await t.test(
    'container journal is pinned, permission checked, bounded and reduced to display fields',
    async () => {
      const auto = createFiles(autoOptions);
      const user = { ...root };
      const errors = (id = 101, node = 'pve') => auto.containerErrors(user, node, id);
      const count = commands.length;
      try {
        assert.equal(await errors(), null);
        assert.equal(await auto.signIn(user, 'sample'), true);
        assert.equal(await auto.containerErrors(operator, 'pve', 101), null);
        assert.equal(await errors(101, 'other'), null);
        for (const id of ['101', 999, '101 test', 101.5]) assert.equal(await errors(id), null);
        nodeAllowed = false;
        assert.equal(await errors(), null);
        nodeAllowed = true;
        guestAllowed = false;
        assert.equal(await errors(), null);
        guestAllowed = true;
        assert.equal(commands.length, count);
        const warning = {
          PRIORITY: '4',
          __REALTIME_TIMESTAMP: '1771234567890000',
          _SYSTEMD_UNIT: 'example.service',
          SYSLOG_IDENTIFIER: 'example',
          MESSAGE: 'Low space',
          _CMDLINE: 'private',
        };
        gate.report = [
          warning,
          { ...warning, PRIORITY: '6', MESSAGE: 'not a warning' },
          { ...warning, PRIORITY: '2', _SYSTEMD_UNIT: undefined, MESSAGE: 'Failure' },
          { ...warning, __REALTIME_TIMESTAMP: 'unknown' },
        ]
          .map((row) => JSON.stringify(row))
          .join('\n');
        assert.deepEqual(await errors(), [
          { source: 'example.service', time: 1771234567, message: 'Low space', warning: true },
          { source: 'example', time: 1771234567, message: 'Failure', warning: false },
        ]);
        assert.equal(
          commands.at(-1),
          '/usr/bin/timeout -k 1s 5s /usr/bin/nice -n 15 /usr/sbin/pct exec 101 -- /usr/bin/journalctl -p warning -n 120 --no-pager -o json --output-fields=PRIORITY,_SYSTEMD_UNIT,SYSLOG_IDENTIFIER,_COMM,MESSAGE',
        );
        gate.report = (JSON.stringify({ ...warning, MESSAGE: 'x'.repeat(3000) }) + '\n').repeat(125);
        const rows = await errors();
        assert.equal(rows.length, 120);
        assert.equal(rows[0].message.length, 2048);
        gate.report = '\n';
        assert.deepEqual(await errors(), []);
        gate.report = 'unsupported response';
        assert.equal(await errors(), null);
        delete gate.report;
        gate.fail = true;
        assert.equal(await errors(), null);
        user.expired = true;
        assert.equal(await errors(), null);
      } finally {
        delete gate.report;
        delete gate.fail;
        nodeAllowed = guestAllowed = true;
        user.expired = true;
        auto.prune();
      }
    },
  );
  await t.test('host login isolation and logout close the correct underlying connection', async () => {
    const auto = createFiles(autoOptions);
    const user = { ...root },
      other = { ...root };
    try {
      assert.equal(await auto.signIn(user, 'sample'), true);
      const first = lastRoot;
      assert.equal(await auto.signIn(other, 'sample'), true);
      assert.notEqual(lastRoot, first);
      await send(auto, 'connect', hostTarget, user);
      await send(auto, 'connect', lxcTarget, other);
      const closed = once(first, 'close', { signal: AbortSignal.timeout(2500) });
      user.expired = true;
      auto.prune();
      await closed;
      await assert.rejects(send(auto, 'read', { ...hostTarget, path }, user), { status: 401 });
      user.expired = false;
      await assert.rejects(send(auto, 'connect', hostTarget, user), { status: 409 });
      assert.ok((await send(auto, 'read', { ...lxcTarget, path }, other)).data);
    } finally {
      user.expired = other.expired = true;
      auto.prune();
    }
  });
  await t.test('read-only fallback channels and host folders share just one sign-in', async () => {
    const map = join(tmp, 'fallback.json');
    writeFileSync(map, JSON.stringify({ 'node:pve': { ...target, pythonReadOnly: [102] } }));
    const auto = createFiles({ ...autoOptions, env: { ...autoOptions.env, SFTP_TARGETS_FILE: map } });
    const user = { ...root };
    const before = auth;
    gate.python = ({ action }) => ({ connect: { cwd: '/' }, list: { entries: [] } })[action];
    try {
      assert.equal(await auto.signIn(user, 'sample'), true);
      assert.deepEqual(await send(auto, 'connect', protectedTarget, user), { cwd: '/' });
      assert.deepEqual(await send(auto, 'list', { ...protectedTarget, path: '/' }, user), {
        cwd: '/',
        entries: [],
        incomplete: true, // A legacy reader cannot attest that the listing is complete.
      });
      await assert.rejects(send(auto, 'mkdir', { ...protectedTarget, path }, user), { status: 403 });
      assert.deepEqual(await send(auto, 'connect', hostTarget, user), { cwd: '/home' });
      assert.equal(auth, before + 1);
    } finally {
      delete gate.python;
      user.expired = true;
      auto.prune();
    }
  });
  await t.test(
    'opt-in Python reader authenticates on the pinned host and sends requests only through stdin',
    async () => {
      const vmid = 'lxc:102';
      writeFileSync(file, JSON.stringify({ 'node:pve': { ...target, pythonReadOnly: [102] } }));
      const api = createFiles({
        ...opts,
        async pve(path) {
          if (path === '/cluster/resources?type=vm') return guestList;
          return { '/nodes/pve': { 'Sys.Console': 1 }, '/vms/102': guestAllowed ? { 'VM.Console': 1 } : {} };
        },
      });
      const request = (op, body = {}) => send(api, op, body, root);
      assert.deepEqual(await request('targets'), {
        ids: [],
        hosts: [{ node: 'pve', containers: [102], readOnly: [102], pythonReadOnly: [102] }],
      });
      const name = "a 'quoted' $file.txt";
      const row = { name, type: 'file', size: 3, mtime: 12, mode: 0o100640, uid: 0, gid: 123 };
      const reply = {
        connect: { cwd: '/' },
        list: { entries: [row], incomplete: false },
        read: { data: Buffer.from('yes').toString('base64') },
      };
      const received = [];
      gate.python = (req) => {
        received.push(req);
        return reply[req.action];
      };
      try {
        assert.deepEqual(await request('connect', { ...through, vmid }), { cwd: '/' });
        assert.deepEqual(await request('list', { vmid, path: '/' }), { cwd: '/', entries: [row] });
        assert.equal((await request('read', { vmid, path: '/' + name })).data, reply.read.data);
        assert.deepEqual(received, [
          { action: 'connect', path: '/' },
          { action: 'list', path: '/' },
          { action: 'read', path: '/' + name },
        ]);
        for (const action of ['write', 'copy', 'move', 'mkdir'])
          await assert.rejects(request(action, { vmid, path }), { status: 403 });
        for (const path of ['/sys/a', '/proc', '/dev/x'])
          await assert.rejects(request('list', { vmid, path }), { status: 403 });
        assert.equal(received.length, 3);
        reply.read = { error: 413 };
        await assert.rejects(request('read', { vmid, path }), { status: 413 });
        reply.read = { data: Buffer.alloc(32769).toString('base64') };
        await assert.rejects(request('read', { vmid, path }), { status: 502 });
        reply.list = { entries: [{ ...row, name: '../invalid' }] };
        await assert.rejects(request('list', { vmid, path: '/' }), { status: 502 });
        guestAllowed = false;
        await assert.rejects(request('read', { vmid, path }), { status: 403 });
      } finally {
        delete gate.python;
        guestAllowed = true;
        await request('close');
      }
    },
  );
  await t.test('guest connections expire on idle or logout', async () => {
    const future = Date.now() + 600001;
    const mock = t.mock.method(Date, 'now', () => future);
    try {
      api.prune();
    } finally {
      mock.mock.restore();
    }
    await assert.rejects(call('read', { vmid: 101, path }), { status: 409 });
    await call('connect', creds);
    session.expired = true;
    api.prune();
    await assert.rejects(call('read', { vmid: 101, path }), { status: 401 });
    session.expired = false;
    await assert.rejects(call('read', { vmid: 101, path }), { status: 409 });
  });
});

test('Python reader uses only regular files in the same local mount and enforces size limits', (t) => {
  if (process.platform !== 'linux' || spawnSync('python3', ['-V']).status !== 0)
    return t.skip('Requires Linux and Python 3');
  const tmp = mkdtempSync(join(tmpdir(), 'atlas-read-only-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  mkdirSync(join(tmp, 'items'));
  writeFileSync(join(tmp, 'items', 'file'), 'test data');
  writeFileSync(join(tmp, 'items', 'oversized'), Buffer.alloc(32769));
  symlinkSync('file', join(tmp, 'items', 'symlink'));
  symlinkSync('items', join(tmp, 'alias'));
  // Exercise the program under a fixture directory and synthetic mount table.
  const fixture = readerProgram
    .replace('os.open("/",flags', 'os.open(".",flags')
    .replace(
      'open("/proc/self/mountinfo","rb")',
      '__import__("io").BytesIO(b"1 2 0:1 / / rw - ext4 root rw\\n2 3 0:2 / /network rw - nfs net rw\\n")',
    );
  const run = (action, path) => {
    const result = spawnSync('python3', ['-I', '-S', '-c', fixture], {
      cwd: tmp,
      input: JSON.stringify({ action, path }),
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.deepEqual(run('connect', '/'), { cwd: '/' });
  const items = run('list', '/items');
  assert.equal(items.incomplete, true, 'a symlink was skipped by the restricted reader');
  const listed = items.entries.find((e) => e.name === 'file');
  const source = statSync(join(tmp, 'items', 'file'));
  for (const key of ['mode', 'uid', 'gid']) assert.equal(listed[key], source[key]);
  assert.deepEqual(
    run('list', '/items')
      .entries.map((e) => e.name)
      .sort(),
    ['file', 'oversized'],
  );
  assert.equal(run('read', '/items/file').data, Buffer.from('test data').toString('base64'));
  assert.deepEqual(run('read', '/items/oversized'), { error: 413 });
  for (const path of [
    '/network/file',
    '/items/symlink',
    '/alias/file',
    '/items/../file',
    '/dev/null',
    '/sys/x',
    '/proc/x',
  ])
    assert.deepEqual(run('read', path), { error: 403 });
  assert.deepEqual(run('write', '/items/file'), { error: 403 });
});

test('directory metadata never trusts unbounded IDs or unstructured SFTP name text', async () => {
  const { fileAttributes } = await import('../src/file-attributes.mjs');
  assert.deepEqual(fileAttributes({ uid: -1, gid: 4294967295, mode: 1.5 }), {});
  const ids = { uid: 10, gid: 11, mode: 0o100444 };
  for (const invalid of [
    '-r--r--r-- 1 <svg> staff 90 Dec 25 2025 hi',
    '-r--r--r-- 1 admin users staff 90 Dec 25 2025 hi',
    '-r--r--r-- 1 10 11 90 Dec 25 2025 hi',
  ]) assert.deepEqual(fileAttributes(ids, invalid), ids);
  assert.deepEqual(fileAttributes({ ...ids, owner: 'extra', group: 'data' }), ids);
});
