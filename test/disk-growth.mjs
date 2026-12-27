import test from 'node:test';
import assert from 'node:assert/strict';
import { createDiskGrowth } from '../src/disk-growth.mjs';
const G = 2 ** 30;
function make(type = 'lxc') {
  const node = type === 'lxc' ? 'east' : 'west',
    disk = type === 'lxc' ? 'rootfs' : 'scsi0',
    target = { node, type, vmid: 123 };
  const path = '/nodes/' + node + '/' + type + '/123',
    storage = '/nodes/' + node + '/storage';
  const volid = type === 'lxc' ? 'pool:vm-123-disk-0' : 'pool:123/vm-123-disk-1.qcow2';
  const volume = {
    volid,
    vmid: 123,
    size: 16 * G,
    format: type === 'lxc' ? 'raw' : 'qcow2',
    content: type === 'lxc' ? 'rootdir' : 'images',
  };
  const f = {
    disk,
    path,
    node,
    target,
    session: { username: 'root@pam', active: true },
    config: { protectedIds: [], growEnabled: true, machineSettingsEnabled: true },
    cfg: { digest: 'a'.repeat(40), [disk]: volid + ',size=16G' },
    rows: [volume],
    writes: [],
    inventory: [{ ...target, status: 'running' }],
    store: { active: 1, enabled: 1, storage: 'pool', content: 'images,rootdir', avail: 12 * G },
    task: { status: 'running' },
  };
  const check = (ok, status = 400, message) => {
    if (!ok) throw Object.assign(Error(message), { status });
  };
  const api = createDiskGrowth({
    config: f.config,
    isActive: (s) => s.active,
    guestPath: ({ node, type, vmid }) => '/nodes/' + node + '/' + type + '/' + vmid,
    check,
    only: (obj, keys) => check(Object.keys(obj).every((k) => keys.includes(k))),
    async pve(url, user, form, method) {
      if (f.expire) user.active = false;
      if (form) {
        f.writes.push({ url, form, method });
        return 'UPID:' + node + ':012:abc:123:resize:123:root@pam:';
      }
      if (url === path + '/config') return f.cfg;
      if (url === '/cluster/resources?type=vm') return f.inventory;
      if (url === storage) return [f.store];
      if (url === storage + '/pool/content?vmid=123') return f.rows;
      if (url.startsWith('/nodes/' + node + '/tasks/')) return f.task;
      throw Error(url);
    },
  });
  f.call = (body, user = f.session) => api(user, { ...target, ...body });
  f.review = () => f.call({ action: 'review' });
  f.apply = (token, amount = 2, extra = {}) =>
    f.call({
      action: 'grow',
      token,
      amount,
      disk,
      confirmation: 'GROW ' + node + '/123/' + disk + ' +' + amount + ' GiB',
      ...extra,
    });
  f.poll = (token) => f.call({ action: 'status', token });
  return f;
}
for (const type of ['lxc', 'qemu']) {
  test(
    type +
      ' managed disk extension uses the reviewed digest and positive delta, then verifies disk and volume independently',
    async () => {
      const f = make(type),
        { token, disks } = await f.review();
      assert.equal(disks.length, 1);
      assert.equal(disks[0].limit, 4);
      const job = await f.apply(token);
      assert.deepEqual(f.writes, [
        { url: f.path + '/resize', method: 'PUT', form: { size: '+2G', disk: f.disk, digest: f.cfg.digest } },
      ]);
      await assert.rejects(f.apply(token), { status: 409 });
      assert.equal((await f.poll(job.token)).state, 'running');
      f.task = { status: 'stopped', exitstatus: 'OK' };
      await assert.rejects(f.poll(job.token), { status: 409 });
      f.cfg[f.disk] = f.cfg[f.disk].replace('16G', '18G');
      await assert.rejects(f.poll(job.token), { status: 409 });
      f.rows[0].size = 18 * G;
      assert.deepEqual(await f.poll(job.token), { state: 'complete', size: 18 * G });
      await assert.rejects(f.poll(job.token), { status: 409 });
      assert.equal(f.writes.length, 1);
    },
  );
  test(type + ' rejects stale, linked, unavailable, protected or poorly sized volumes', async () => {
    for (const mutate of [
      (f) => (f.cfg.digest = 'c'.repeat(40)),
      (f) => (f.cfg.lock = 'migrate'),
      (f) => (f.store.active = '0'),
      (f) => (f.store.enabled = 0),
      (f) => (f.store.content = 'iso'),
      (f) => (f.store.avail = 9 * G),
      (f) => (f.inventory[0].node = 'other'),
      (f) => (f.cfg.template = 1),
      (f) => (f.rows[0].parent = 'vm-123-base'),
      (f) => (f.rows[0].size = 20 * G),
      (f) => (f.rows[0].vmid = 987),
      (f) => (f.rows[0].isbase = 1),
      (f) => (f.rows[0].base = 'another'),
      (f) => (f.rows[0].linked = 1),
      (f) => (f.store.node = 'other'),
      (f) => f.rows.push({ ...f.rows[0] }),
      (f) => (f.config.protectedIds = [123]),
      (f) => (f.config.growEnabled = false),
      (f) => (f.config.machineSettingsEnabled = false),
      (f) => (f.session.username = 'operator@pve'),
      (f) => (f.expire = true),
      (f) => (f.cfg[f.disk] += ',ro=1'),
    ]) {
      const f = make(type),
        { token } = await f.review();
      mutate(f);
      await assert.rejects(f.apply(token));
      assert.equal(f.writes.length, 0);
    }
  });
}
test('no shrinking, wrong disk, skiplock, broad targets, reused approvals or unchecked amounts', async () => {
  const f = make(),
    { token } = await f.review();
  for (const amount of [0, -3, 0.5, '1', 5, 1025]) await assert.rejects(f.apply(token, amount), { status: 400 });
  for (const extra of [
    { disk: 'mp0' },
    { confirmation: 'yes' },
    { skiplock: 1 },
    { size: '+400G' },
    { vmid: 124 },
    { token: 'unknown' },
  ])
    await assert.rejects(f.apply(token, 2, extra));
  assert.equal(f.writes.length, 0);
  const results = await Promise.allSettled([f.apply(token), f.apply(token)]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(f.writes.length, 1);
});
test('only storage-managed mounts owned by the selected machine are shown', async () => {
  for (const type of ['qemu', 'lxc']) {
    const f = make(type);
    for (const v of [
      'none,media=cdrom,size=16G',
      'pool:iso/test.iso,size=16G',
      '/dev/disk/path,size=16G',
      '/data,mp=/test,size=16G',
      'pool:base-123-disk-0,size=16G',
      'pool:vm-124-disk-0,size=16G',
      'pool:vm-123-cloudinit,size=16G',
      'pool:vm-123-disk-0,size=16G,size=8G',
    ]) {
      f.cfg[f.disk] = v;
      assert.deepEqual((await f.review()).disks, []);
    }
  }
  const f = make();
  f.cfg.mp0 = 'pool:subvol-123-disk-1,mp=/vault,size=5G';
  f.cfg.mp1 = '/data,mp=/shared';
  f.rows.push({ ...f.rows[0], volid: 'pool:subvol-123-disk-1', format: 'subvol', size: 5 * G });
  assert.deepEqual(
    (await f.review()).disks.map((d) => d.disk),
    ['rootfs', 'mp0'],
  );
});
