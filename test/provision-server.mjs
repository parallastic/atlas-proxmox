// Exercise Atlas's real HTTP boundary, including the HTTPS, cookie and form encoding used for PVE.
// This test never opens a connection outside loopback or creates real machines.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:https';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAtlas } from '../server.mjs';

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return '127.0.0.1:' + server.address().port;
}

test('Atlas submits VM and LXC tasks to the chosen PVE node with the authenticated owner ticket', async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'atlas-provision-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const cert = join(tmp, 'cert.pem'),
    key = join(tmp, 'key.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-new',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:P-256',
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

  const owner = 'operator@pam',
    ticket = 'PVE:' + owner + ':00000000::sample';
  const origin = 'https://atlas.example.test';
  const iso = 'local:iso/linux.iso',
    template = 'local:vztmpl/debian.tar.zst';
  const task = (id) =>
    'UPID:node2:123A:B123:456C:' + (id === 220 ? 'qmcreate' : 'vzcreate') + ':' + id + ':' + owner + ':';
  const GiB = 1024 ** 3;
  const writes = [],
    journal = [];
  t.mock.method(console, 'log', (line) => journal.push(line));
  let deny = false;
  const deletion = 'UPID:node2:123:ABC:1234:imgdel:local:operator@pam:';
  let removed;
  const pve = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, async (req, res) => {
    let raw = '';
    for await (const part of req) raw += part;
    const path = req.url.slice('/api2/json'.length);
    function send(data, status = 200) {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data }));
    }
    if (path === '/access/ticket') return send({ username: owner, ticket, CSRFPreventionToken: 'sample-csrf' });
    if (req.headers.cookie !== 'PVEAuthCookie=' + ticket) return send(null, 401);
    if (path === '/access/permissions?path=%2F')
      return send({ '/': { 'Sys.Console': 1, 'Sys.Modify': 1, 'Permissions.Modify': 1, 'VM.Console': 1 } });
    if (path === '/nodes')
      return send(
        ['node1', 'node2'].map((node) => ({ node, status: 'online', maxcpu: 8, maxmem: 8 * GiB, mem: GiB })),
      );
    if (path === '/nodes/node2/storage?enabled=1')
      return send([
        {
          storage: 'local',
          active: 1,
          enabled: 1,
          content: 'iso,vztmpl,vm-vol,ct-vol',
          avail: 64 * GiB,
          total: 128 * GiB,
        },
      ]);
    if (path === '/nodes/node2/network?type=any_bridge')
      return send([{ iface: 'vmbr1', type: 'bridge', active: 1 }]);
    if (path === '/nodes/node2/storage/local/content?content=iso')
      return send([{ volid: iso, format: 'iso', size: GiB, content: 'iso', ctime: 1700000000 }]);
    if (path === '/nodes/node2/storage/local/status')
      return send({ enabled: 1, active: 1, shared: 0, content: 'iso,vztmpl' });
    if (path === '/cluster/resources?type=vm') return send([]);
    if (path === '/cluster/resources')
      return send([
        { node: 'node2', type: 'node', status: 'online' },
        { node: 'node2', type: 'lxc', vmid: 222, name: 'books', status: 'running' },
      ]);
    if (path === '/nodes/node2/network') return send([]);
    if (path === '/nodes/node2/lxc/222/config') return send({ net0: 'name=eth0,ip=dhcp,bridge=vmbr0' });
    if (path === '/nodes/node2/lxc/222/status/current') return send({ status: 'running' });
    if (path === '/nodes/node2/lxc/222/interfaces') return send([{ name: 'eth0', inet: '198.51.100.20/24' }]);
    if (path === '/nodes/node2/storage/local/content/' + encodeURIComponent(iso) && req.method === 'DELETE') {
      if (req.headers.csrfpreventiontoken !== 'sample-csrf' || raw) return send(null, 403);
      removed = path;
      return send(deletion);
    }
    if (path === '/nodes/node2/tasks/' + encodeURIComponent(deletion) + '/status')
      return send({ status: 'stopped', exitstatus: 'OK' });
    if (path === '/nodes/node2/storage/local/content?content=vztmpl')
      return send([{ volid: template, format: 'tzst', size: GiB }]);
    if (path === '/cluster/nextid') return send('220');
    if (path.startsWith('/cluster/nextid?vmid=')) return send(Number(path.split('=')[1]));
    if (['/nodes/node2/qemu', '/nodes/node2/lxc'].includes(path)) {
      if (
        req.method !== 'POST' ||
        req.headers.csrfpreventiontoken !== 'sample-csrf' ||
        req.headers['content-type'] !== 'application/x-www-form-urlencoded'
      )
        return send(null, 403);
      const body = Object.fromEntries(new URLSearchParams(raw));
      writes.push({ path, body });
      if (deny) return send({ message: 'private detail', body }, 403);
      return send(task(+body.vmid));
    }
    if (path === '/nodes/node2/tasks/' + encodeURIComponent(task(221)) + '/status')
      return send({ status: 'stopped', exitstatus: 'OK', info: 'private detail' });
    return send(null, 404);
  });
  const atlas = createAtlas({
    PVE_URL: 'https://' + (await listen(t, pve)),
    PVE_CA_FILE: cert,
    PUBLIC_ORIGIN: origin,
    ENABLE_MACHINE_CREATE: '1',
    ENABLE_MEDIA_DELETE: '1',
    ENABLE_POWER: '1',
    ATLAS_OWNERS: owner,
    ATLAS_SUDO_USERS: owner,
    PROTECTED_IDS: '217',
    ATLAS_SERVICE_IDS: '218',
  });
  const address = 'http://' + (await listen(t, atlas)) + '/api/';
  let cookie = '';
  async function request(path, body, status = 200) {
    const response = await fetch(address + path, {
      method: body ? 'POST' : 'GET',
      headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    if (response.headers.has('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
    const data = await response.json();
    assert.equal(response.status, status);
    assert.doesNotMatch(JSON.stringify(data), /private detail|sample-csrf|ct-secret|192\.0\.2\./);
    return data;
  }
  await request('login', { username: owner, password: 'sample-for-tests' });
  assert.equal((await request('config')).machineCreateEnabled, true);
  const node = 'node2';
  const inventory = await request('addresses', { node });
  assert.equal(inventory.rows[0].address, '198.51.100.20');
  assert.equal(inventory.rows[0].vmid, 222);
  await request('addresses', { node, unused: true }, 400);
  assert.deepEqual(await request('ports', { node, vmid: 222 }), { status: 'unavailable', ports: [] });
  await request('ports', { node, vmid: 222, extra: true }, 400);
  const scoped = await request('resources');
  assert.equal(scoped.length, 2);
  assert.equal(scoped[1].live, undefined);
  const options = await request('provision/options', { node, type: 'qemu' });
  assert.equal(options.nextId, 220);
  assert.equal(options.media[0].volid, iso);
  const common = {
    node,
    name: 'web',
    storage: 'local',
    disk: 8,
    memory: 1024,
    cores: 1,
    bridge: 'vmbr1',
    vlan: null,
    start: true,
    onboot: false,
  };
  const vm = {
    ...common,
    type: 'qemu',
    vmid: 220,
    confirm: 'qemu:node2:220',
    media: iso,
    os: 'linux',
    bios: 'seabios',
    tpm: false,
    model: 'virtio',
  };
  for (const vmid of [217, 218])
    await request('provision/create', { ...vm, vmid, confirm: 'qemu:node2:' + vmid }, 403);
  const accepted = await request('provision/create', vm);
  assert.equal(accepted.upid, task(220));
  assert.equal(writes[0].path, '/nodes/node2/qemu');
  assert.equal(writes[0].body.scsi0, 'local:8');
  assert.equal(writes[0].body.boot, 'order=scsi0;ide2');
  const ct = {
    ...common,
    type: 'lxc',
    vmid: 221,
    confirm: 'lxc:node2:221',
    media: template,
    ip: '192.0.2.5/24',
    gateway: '192.0.2.1',
    swap: 512,
    nesting: false,
    password: 'ct-secret + & % = å',
  };
  const { upid } = await request('provision/create', ct);
  assert.equal(writes[1].path, '/nodes/node2/lxc');
  assert.equal(writes[1].body.password, ct.password);
  assert.equal(writes[1].body.unprivileged, '1');
  assert.deepEqual(await request('provision/status', { node, upid }), {
    status: 'stopped',
    exitstatus: 'OK',
  });
  deny = true;
  await request('provision/create', { ...ct, vmid: 222, confirm: 'lxc:node2:222' }, 403);
  assert.equal(writes.length, 3);
  assert.equal((await request('config')).mediaDeleteEnabled, true);
  const media = { node, storage: 'local', volid: iso, confirm: iso, size: GiB, ctime: 1700000000 };
  await request('library/remove', { ...media, size: 12 }, 409);
  assert.equal(removed, undefined);
  assert.deepEqual(await request('library/remove', media), { ok: true, upid: deletion });
  assert.equal(removed, '/nodes/node2/storage/local/content/local%3Aiso%2Flinux.iso');
  assert.deepEqual(await request('library/status', { node, upid: deletion }), {
    status: 'stopped',
    exitstatus: 'OK',
  });
  assert.ok(journal.some((line) => line.includes('storage.remove')));
  assert.doesNotMatch(journal.join(' '), /linux\.iso/);
  assert.doesNotMatch(journal.join(' '), /private detail|ct-secret|192\.0\.2\.|sample-csrf|sample-for-tests/);
  assert.ok(journal.some((line) => line.includes('machine.create') && line.includes('accepted')));
});
