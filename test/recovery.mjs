import test from 'node:test';
import assert from 'node:assert/strict';
import { createRecovery } from '../src/recovery.mjs';
import { canRecover } from '../public/recovery.js';

const GiB = 1024 ** 3;
function fixture(type = 'lxc', node = 'east') {
  const g = { type, node, vmid: 203 },
    route = '/nodes/' + node + '/' + type + '/203';
  const config = {
    backupEnabled: true,
    snapshotEnabled: true,
    rollbackEnabled: true,
    powerEnabled: true,
    protectedIds: [],
  };
  const session = { username: 'root@pam', active: true };
  const f = {
    g,
    route,
    config,
    session,
    live: { vmid: 203, status: 'running', name: 'test' },
    inventory: [{ ...g }, { node: 'west', vmid: 300, type: 'qemu' }],
    cfg: {
      digest: 'a'.repeat(40),
      [type === 'lxc' ? 'rootfs' : 'virtio0']: 'pool:disk,size=15G',
      scsi1: 'disk,size=512M',
      ide0: 'cd,media=cdrom,size=4G',
      scsi2: 'other,backup=0,size=2G',
    },
    snapshots: [
      { name: 'current' },
      { name: 'baseline', snaptime: 123, description: 'before', vmstate: type === 'qemu' ? 1 : 0 },
      { name: 'after', snaptime: 456 },
    ],
    stores: [
      { storage: 'local', type: 'dir', content: 'iso,backup', active: 1, enabled: 1, avail: 9 * GiB },
      { storage: 'offsite', type: 'pbs', content: 'backup', active: 1, enabled: 1, avail: 250 * GiB },
      { storage: 'bad', type: 'dir', content: 'images', active: 1 },
      { storage: 'else', type: 'dir', content: 'backup', node: 'remote', active: 1 },
      { storage: 'missing', type: 'dir', content: 'backup', active: 0 },
      { storage: 'disabled', type: 'dir', content: 'backup', active: 1, enabled: 0 },
    ],
    posted: [],
    task: { status: 'running' },
    upid: 'UPID:' + node + ':0023:86A0:9A32:vzdump:203:root@pam:',
  };
  const check = (ok, status = 400, message) => {
    if (!ok) throw Object.assign(new Error(message), { status });
  };
  const handler = createRecovery({
    config,
    check,
    isActive: (s) => s.active,
    only: (obj, keys) => check(Object.keys(obj).every((k) => keys.includes(k))),
    guestPath: ({ node, vmid, type }) => '/nodes/' + node + '/' + type + '/' + vmid,
    async pve(url, user, form) {
      if (form) {
        f.posted.push({ url, form });
        if (f.fail) throw Error('Unknown outcome');
        return f.upid;
      }
      if (f.expire) user.active = false;
      if (url === route + '/status/current') return f.live;
      if (url === route + '/config') return f.cfg;
      if (url === route + '/snapshot') return f.snapshots;
      if (url === '/cluster/resources?type=vm') return f.inventory;
      if (url === '/nodes/' + node + '/tasks/' + encodeURIComponent(f.upid) + '/status') return f.task;
      if (url === '/nodes/' + node + '/storage?content=backup&enabled=1') return f.stores;
      throw Error('Unexpected endpoint ' + url);
    },
  });
  f.send = (body, user = session) => handler(user, { ...g, ...body });
  f.review = (kind) => f.send({ action: 'review', kind });
  f.poll = (token) => f.send({ action: 'status', token });
  f.safety = (token) => f.send({ action: 'safety', token, confirm: true, snapname: 'baseline' });
  f.restore = (token, skipSafety = false, extra = {}) =>
    f.send({
      action: 'restore',
      token,
      snapname: 'baseline',
      confirm: true,
      confirmation: 'RESTORE 203 baseline',
      skipSafety,
      ...extra,
    });
  return f;
}

for (const [type, node] of [
  ['lxc', 'east'],
  ['qemu', 'west'],
]) {
  test(type + ' snapshot on the selected node requires a fresh, scoped review and has no retry', async () => {
    const f = fixture(type, node);
    const { token, snapshots } = await f.review('snapshot');
    assert.deepEqual(
      snapshots.map((s) => s.name),
      ['after', 'baseline'],
    );
    assert.equal(snapshots[1].ram, type === 'qemu');
    const body = { action: 'snapshot', snapname: 'upgrade', token, description: 'before upgrade', confirm: true };
    for (const bad of [
      { snapname: 'current' },
      { snapname: 'bad/name' },
      { description: 'a'.repeat(501) },
      { confirm: false },
      { vmstate: 1 },
    ])
      await assert.rejects(f.send({ ...body, ...bad }), { status: 400 });
    await assert.rejects(f.send({ ...body, snapname: 'after' }), { status: 409 });
    await assert.rejects(f.send({ ...body, node: 'other' }), { status: 409 });
    await assert.rejects(f.send(body, { ...f.session }), { status: 409 });
    const result = await f.send(body);
    assert.equal(result.state, 'running');
    await assert.rejects(f.send(body), { status: 409 });
    assert.deepEqual(f.posted, [
      { url: f.route + '/snapshot', form: { snapname: 'upgrade', description: 'before upgrade' } },
    ]);
    assert.equal((await f.poll(result.token)).state, 'running');
    f.task = { status: 'stopped', exitstatus: 'OK' };
    assert.equal((await f.poll(result.token)).state, 'complete');
  });

  test(type + ' rollback needs a second typed action after a verified safety snapshot', async () => {
    const f = fixture(type, node);
    const { token } = await f.review('restore');
    await assert.rejects(f.restore(token), { status: 400 });
    const first = await f.safety(token);
    assert.match(first.safety, /^AtlasBefore_/);
    assert.equal((await f.poll(first.token)).state, 'running');
    await assert.rejects(f.restore(first.token, true), { status: 400 });
    f.task = { status: 'stopped', exitstatus: 'OK' };
    await assert.rejects(f.poll(first.token), { status: 409 });
    f.snapshots.push({ name: first.safety, snaptime: 777 });
    f.cfg.digest = 'b'.repeat(40);
    const done = await f.poll(first.token);
    assert.equal(done.safety, first.safety);
    assert.equal(f.posted.length, 1);
    await assert.rejects(f.restore(done.token, true), { status: 400 });
    await assert.rejects(f.restore(done.token, false, { confirmation: 'RESTORE 204 baseline' }), { status: 400 });
    await assert.rejects(f.restore(done.token, false, { snapname: 'after', confirmation: 'RESTORE 203 after' }), {
      status: 400,
    });
    await f.restore(done.token);
    assert.deepEqual(f.posted[1], { url: f.route + '/snapshot/baseline/rollback', form: {} });
    await assert.rejects(f.restore(done.token), { status: 409 });
  });

  test(
    type + ' backup verifies node storage, rejects low capacity without acknowledgement and disables pruning',
    async () => {
      const f = fixture(type, node);
      const { token, stores, allocated } = await f.review('backup');
      assert.equal(allocated, 15.5 * GiB);
      assert.deepEqual(
        stores.map((s) => [s.id, s.low]),
        [
          ['local', true],
          ['offsite', false],
        ],
      );
      const body = { action: 'backup', token, confirm: true, storage: 'local' };
      await assert.rejects(f.send(body), { status: 409 });
      await assert.rejects(f.send({ ...body, storage: 'missing' }), { status: 409 });
      await assert.rejects(f.send({ ...body, script: 'bad' }), { status: 400 });
      f.stores[0].avail = 0;
      await assert.rejects(f.send({ ...body, acceptSpaceRisk: true }), { status: 409 });
      f.stores[0].avail = 8 * GiB;
      await f.send({ ...body, acceptSpaceRisk: true });
      const next = await f.review('backup');
      await f.send({ ...body, storage: 'offsite', token: next.token });
      assert.deepEqual(f.posted, [
        {
          url: '/nodes/' + node + '/vzdump',
          form: { vmid: '203', storage: 'local', mode: 'snapshot', remove: 0, compress: 'zstd' },
        },
        {
          url: '/nodes/' + node + '/vzdump',
          form: { vmid: '203', storage: 'offsite', mode: 'snapshot', remove: 0 },
        },
      ]);
    },
  );
}

test('restore requires an explicit choice, valid phrase and complete unchanged snapshot', async () => {
  for (const mutate of [
    (f) => (f.live.status = 'stopped'),
    (f) => (f.live.lock = 'migrate'),
    (f) => (f.live.template = 1),
    (f) => (f.cfg.lock = 'snapshot'),
    (f) => (f.cfg.digest = 'new'),
    (f) => (f.inventory[0].node = 'other'),
    (f) => (f.inventory[0].type = 'qemu'),
    (f) => f.snapshots.pop(),
    (f) => f.snapshots[1].snaptime++,
    (f) => (f.snapshots[1].snapstate = 'prepare'),
  ]) {
    const f = fixture(),
      { token } = await f.review('restore');
    mutate(f);
    await assert.rejects(f.restore(token, true), { status: 409 });
    assert.equal(f.posted.length, 0);
  }
  const f = fixture(),
    { token } = await f.review('restore');
  await assert.rejects(f.restore(token, true, { confirmation: 'restore 203 baseline' }), { status: 400 });
  await assert.rejects(f.restore(token, true, { snapname: 'bogus', confirmation: 'RESTORE 203 bogus' }), {
    status: 409,
  });
  await assert.rejects(f.restore(token, true, { start: 1 }), { status: 400 });
  const results = await Promise.allSettled([f.restore(token, true), f.restore(token, true)]);
  assert.equal(results.filter((o) => o.status === 'fulfilled').length, 1);
  assert.equal(f.posted.length, 1);
});

test('failed or changed safety snapshot cannot be used to submit any rollback', async () => {
  const f = fixture(),
    { token } = await f.review('restore');
  const first = await f.safety(token);
  f.task = { status: 'stopped', exitstatus: 'ERROR' };
  assert.equal((await f.poll(first.token)).state, 'failed');
  await assert.rejects(f.restore(first.token, true), { status: 400 });
  f.task.exitstatus = 'OK';
  f.snapshots.push({ name: first.safety, snaptime: 777 });
  f.snapshots[1].snaptime++;
  await assert.rejects(f.poll(first.token), { status: 409 });
  assert.equal(f.posted.length, 1);
});

test('session expiry, protected machines, missing privilege and disabled features prevent mutation', async () => {
  for (const change of [
    (f) => (f.session.username = 'operator@pve'),
    (f) => f.config.protectedIds.push(203),
    (f) => (f.config.rollbackEnabled = false),
    (f) => (f.config.powerEnabled = false),
    (f) => (f.config.snapshotEnabled = false),
  ]) {
    const f = fixture();
    change(f);
    const { token } = await f.review('restore');
    await assert.rejects(f.safety(token), { status: 403 });
    await assert.rejects(f.restore(token, true), { status: 403 });
    if (f.config.protectedIds.length || !f.config.snapshotEnabled)
      await assert.rejects(f.review('snapshot'), { status: 403 });
    if (f.config.protectedIds.length || f.session.username !== 'root@pam')
      await assert.rejects(f.review('backup'), { status: 403 });
    assert.equal(f.posted.length, 0);
  }
  const f = fixture(),
    { token } = await f.review('restore');
  f.config.backupEnabled = false;
  await assert.rejects(f.review('backup'), { status: 403 });
  f.expire = true;
  await assert.rejects(f.restore(token, true), { status: 401 });
  assert.equal(f.posted.length, 0);
});

test('ambiguous responses consume the review before the mutation is sent', async () => {
  for (const change of [(f) => (f.fail = true), (f) => (f.upid = 'UPID:other:AAA:'), (f) => (f.upid = null)]) {
    const f = fixture(),
      { token } = await f.review('restore');
    change(f);
    await assert.rejects(f.restore(token, true));
    await assert.rejects(f.restore(token, true), { status: 409 });
    assert.equal(f.posted.length, 1);
  }
});

test('machine actions hide disabled or protected writes and retain the read-only list', () => {
  const f = fixture(),
    helpers = { user: () => f.session.username, config: () => f.config };
  for (const kind of ['snapshot', 'backup', 'restore']) assert.equal(canRecover(f.g, kind, helpers), true);
  f.config.protectedIds.push(f.g.vmid);
  assert.equal(canRecover(f.g, 'backup', helpers), false);
  assert.equal(canRecover(f.g, 'snapshot', helpers), false);
  assert.equal(canRecover(f.g, 'restore', helpers), true);
  assert.equal(canRecover({ ...f.g, template: 1 }, 'restore', helpers), false);
});
