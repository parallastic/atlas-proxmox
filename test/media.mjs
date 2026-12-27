import test from 'node:test';
import assert from 'node:assert/strict';
import { createMediaLibrary } from '../src/media.mjs';

const iso = 'local:iso/install.iso';
const image = 'local:iso/cloud.img';
const template = 'local:vztmpl/debian.tar.zst';
const upid = 'UPID:n1:12:34:56:imgdel:local:user@pam:';
function fixture(volid = iso) {
  const config = { mediaDeleteEnabled: true };
  const session = { username: 'operator@pam', atlasOwner: true };
  const file = { volid, size: 1234, ctime: 1700000000 };
  const body = { node: 'n1', storage: 'local', ...file, confirm: volid };
  const row = { ...file, content: volid === template ? 'vztmpl' : 'iso' };
  const connected = { enabled: 1, active: 1, shared: 0, content: 'iso,vztmpl' };
  const routes = {
    '/nodes/n1/storage/local/status': connected,
    ['/nodes/n1/storage/local/content?content=' + row.content]: [row],
    '/cluster/resources?type=vm': [
      { node: 'n1', type: 'lxc', vmid: 101 },
      { node: 'n1', type: 'qemu', vmid: 102, status: 'stopped' },
      { node: 'n2', type: 'qemu', vmid: 203, status: 'running' },
    ],
    '/nodes/n1/qemu/102/pending': [{ key: 'ide2', value: 'none,media=cdrom' }],
    '/nodes/n2/qemu/203/pending': [{ key: 'sata1', pending: volid + ',media=cdrom' }],
    ['/nodes/n1/tasks/' + encodeURIComponent(upid) + '/status']: { status: 'stopped', exitstatus: 'OK' },
  };
  const writes = [];
  const check = (ok, status = 400, message = 'Invalid') => {
    if (!ok) throw Object.assign(Error(message), { status });
  };
  const handler = createMediaLibrary({
    config,
    isActive: (s) => !s.expired,
    check,
    only: (obj, keys) => check(Object.keys(obj).every((k) => keys.includes(k))),
    guestPath: (g) => '/nodes/' + g.node + (g.type === 'node' ? '' : '/' + g.type + '/' + g.vmid),
    pve: async (path, s, data, method) => {
      assert.equal(s, session);
      if (method === 'DELETE') {
        writes.push(path);
        return upid;
      }
      assert.ok(Object.hasOwn(routes, path), path);
      return routes[path];
    },
  });
  const submit = (change = {}) => handler(session, '/api/library/remove', { ...body, ...change });
  const poll = (change = {}, s = session) =>
    handler(s, '/api/library/status', { node: body.node, upid, ...change });
  return { config, session, submit, poll, connected, routes, writes, row };
}

test('media deletion requires owner, exact ID, opt-in, fresh unprotected bytes and timestamp', async () => {
  const f = fixture();
  f.config.mediaDeleteEnabled = false;
  await assert.rejects(f.submit(), { status: 403 });
  f.config.mediaDeleteEnabled = true;
  f.session.atlasOwner = false;
  await assert.rejects(f.submit(), { status: 403 });
  f.session.atlasOwner = true;
  for (const volid of [
    'local:backup/test.iso',
    'other:iso/image.iso',
    'local:iso/../x.iso',
    'local:vm-101-disk-0',
    'local:iso/a%2Fb.iso',
    'local:images/123/cloud.img',
    'local:vztmpl/data.raw',
    'local:iso/a.iso?force=1',
  ]) {
    await assert.rejects(f.submit({ volid, confirm: volid }), { status: 400 });
  }
  for (const change of [{ confirm: 'yes' }, { force: true }, { size: null }, { ctime: 0 }])
    await assert.rejects(f.submit(change), { status: 400 });
  for (const change of [{ size: 2345 }, { ctime: 1700000001 }])
    await assert.rejects(f.submit(change), { status: 409 });
  f.row.protected = 1;
  await assert.rejects(f.submit(), { status: 409 });
  f.row.protected = 0;
  f.connected.active = 0;
  await assert.rejects(f.submit(), { status: 409 });
  assert.deepEqual(f.writes, []);
});

test('mounted, pending, unavailable and shared-store VM configurations block ISO deletion', async () => {
  const f = fixture();
  const path = '/nodes/n1/qemu/102/pending';
  for (const rows of [
    [],
    [{ key: 'scsi2', value: 'file=' + iso + ',media=cdrom' }],
    [{ key: 'ide2', pending: iso }],
  ]) {
    f.routes[path] = rows;
    await assert.rejects(f.submit(), { status: 409 });
  }
  f.routes[path] = [{ key: 'cdrom', value: 'none' }];
  f.connected.shared = 1;
  await assert.rejects(f.submit(), /VM 203 on n2/);
  f.connected.shared = 0;
  f.routes[path] = Promise.resolve().then(() => {
    f.session.expired = true;
    return [{ key: 'ide2', value: 'none' }];
  });
  await assert.rejects(f.submit(), { status: 401 });
  assert.deepEqual(f.writes, []);
});

test('each confirmed deletion submits once and returns a task bound to this owner session and node', async () => {
  for (const volid of [iso, image, template]) {
    const f = fixture(volid);
    await assert.rejects(f.poll(), { status: 403 });
    const accepted = f.submit();
    await assert.rejects(f.submit(), { status: 409 });
    assert.deepEqual(await accepted, { ok: true, upid });
    assert.deepEqual(f.writes, ['/nodes/n1/storage/local/content/' + encodeURIComponent(volid)]);
    await assert.rejects(f.poll({ node: 'n2' }), { status: 403 });
    await assert.rejects(f.poll({}, { ...f.session }), { status: 403 });
    assert.deepEqual(await f.poll(), { status: 'stopped', exitstatus: 'OK' });
  }
});
