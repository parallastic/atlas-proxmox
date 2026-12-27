import test from 'node:test';
import assert from 'node:assert/strict';
import { createStorage } from '../src/storage.mjs';
class Problem extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
function check(ok, status = 400, message) {
  if (!ok) throw new Problem(status, message);
}
const base = '/nodes/lab';
const diskRoute = base + '/disks/list?include-partitions=1';
const storageRoute = base + '/storage';
const lvmRoute = base + '/disks/lvm';
const poolRoute = base + '/disks/lvmthin';
function fixture() {
  const session = { username: 'root@pam', active: true };
  const routes = {
    [diskRoute]: [
      {
        devpath: '/dev/nvme0n1',
        model: 'Sample SSD',
        serial: 'secret',
        size: 10000,
        health: 'PASSED',
        type: 'nvme',
        partitions: [
          { devpath: '/dev/nvme0n1p1', size: 100 },
          { devpath: '/dev/nvme0n1p3', size: 9400 },
        ],
      },
      {
        devpath: '/dev/sdb',
        model: 'Other',
        size: 20000,
        type: 'ssd',
        partitions: [{ devpath: '/dev/sdb1', size: 20000 }],
      },
    ],
    [lvmRoute]: {
      children: [
        { name: 'lab', free: 200, size: 9400, children: [{ name: '/dev/nvme0n1p3', free: 200, size: 9400 }] },
        { name: 'big', free: 0, size: 20000, children: [{ name: '/dev/sdb1', size: 20000 }] },
      ],
    },
    [poolRoute]: [
      { vg: 'lab', lv: 'data', lv_size: '7000', used: '1700', metadata_size: '45', metadata_used: 5 },
      { vg: 'big', lv: 'more', lv_size: 19000, used: 5000 },
    ],
    [storageRoute]: [
      { storage: 'local', active: 1, content: 'iso,backup' },
      { storage: 'other-iso', active: 1, content: 'iso' },
      { storage: 'local-lvm', active: 1, content: 'images,rootdir' },
      { storage: 'other', active: 1, content: 'images' },
      { storage: 'offline', active: 0, content: 'images' },
      { storage: '../secret', active: 1, content: 'images' },
    ],
    '/storage': [
      { storage: 'local', type: 'dir', path: '/var/lib/vz', password: 'secret' },
      { storage: 'other-iso', type: 'dir', path: '/var/secret/iso' },
      { storage: 'local-lvm', type: 'lvmthin', vgname: 'lab', thinpool: 'data' },
      { storage: 'other', type: 'lvmthin', vgname: 'big', thinpool: 'more' },
    ],
    [storageRoute + '/local-lvm/content']: [
      { volid: 'local-lvm:vm-101-disk-0', vmid: 101, size: 7000, content: 'images', private: 'secret' },
      { volid: 'local-lvm:vm-102-disk-0', vmid: '102', size: 6000, content: 'rootdir' },
      { volid: 'other:secret', vmid: 103, content: 'images' },
      { volid: 'local-lvm:../secret', vmid: 103, content: 'rootdir' },
      { volid: 'local-lvm:secret', vmid: 101, content: 'backup' },
    ],
    [storageRoute + '/other/content']: [
      { volid: 'other:vm-103-disk-0', vmid: 103, size: 5000, content: 'images' },
    ],
  };
  const facts = {
    blocks: [
      { type: 'disk', kname: 'nvme0n1', size: '10000' },
      {
        type: 'part',
        kname: 'nvme0n1p1',
        pkname: 'nvme0n1',
        size: '100',
        mountpoint: '/boot/efi',
        fstype: 'vfat',
        fsused: '9',
        fsavail: 89,
      },
      { type: 'part', kname: 'nvme0n1p3', pkname: 'nvme0n1', size: '9400', mountpoint: null },
      {
        type: 'lvm',
        kname: 'dm-1',
        name: 'lab-root',
        pkname: 'nvme0n1p3',
        size: '1700',
        fsused: '451',
        fsavail: 1150,
        mountpoint: '/',
        fstype: 'ext4',
      },
      {
        type: 'lvm',
        kname: 'dm-2',
        name: 'lab-swap',
        pkname: 'nvme0n1p3',
        size: 300,
        fsused: null,
        fsavail: null,
        mountpoint: '[SWAP]',
        fstype: 'swap',
      },
      {
        type: 'lvm',
        kname: 'dm-3',
        name: 'lab-vm--101--disk--0',
        pkname: 'dm-4',
        size: 7000,
        fsused: 900,
        mountpoint: '/mnt/container',
        fstype: 'ext4',
      },
      { type: 'disk', kname: 'sdb', size: 20000 },
    ],
    volumes: [
      {
        vg_name: 'lab',
        lv_name: 'vm-101-disk-0',
        pool_lv: 'data',
        lv_size: '7000.00',
        data_percent: '20.50',
        origin: 'secret',
      },
      { vg_name: 'lab', lv_name: 'vm-102-disk-0', pool_lv: 'data', lv_size: '6000', data_percent: '0.00' },
      {
        vg_name: 'lab',
        lv_name: 'snap_vm-101-disk-0_secret',
        pool_lv: 'data',
        lv_size: '7000',
        data_percent: '10.0',
      },
      { vg_name: 'big', lv_name: 'vm-103-disk-0', pool_lv: 'more', lv_size: '5000', data_percent: '' },
    ],
  };
  const calls = [];
  const handler = createStorage({
    check,
    Problem,
    isActive: (s) => s === session && s.active,
    guestPath: (body, node) => {
      assert.deepEqual(body, { node: body.node, type: 'node' });
      check(node && body.node === 'lab');
      return base;
    },
    only: (value, keys) => check(Object.keys(value).every((k) => keys.includes(k))),
    async pve(path, s, ...rest) {
      assert.equal(s, session);
      assert.deepEqual(rest, []);
      calls.push(path);
      const reply = routes[path];
      if (reply instanceof Error) throw reply;
      return reply;
    },
    files: {
      async storageFacts(s, node) {
        assert.equal(s, session);
        assert.equal(node, 'lab');
        if (facts.expire) session.active = false;
        return facts.absent ? null : facts;
      },
    },
  });
  return { routes, facts, calls, session, run: (body = { node: 'lab' }) => handler(session, body) };
}

test('physical usage counts each pool and mounted filesystem once, independent of logical capacity', async () => {
  const f = fixture();
  const report = await f.run();
  assert.equal(report.partial, false);
  assert.equal(report.drives.length, 2);
  const [a, b] = report.drives;
  assert.equal(a.path, '/dev/nvme0n1');
  assert.equal(a.size, 10000);
  assert.equal(a.assigned, 9300);
  assert.equal(a.unallocated, 700);
  assert.equal(a.used, 2160);
  assert.equal(b.used, 5000);
  assert.equal(b.assigned, 20000);
  assert.equal(b.unallocated, 0);
  assert.equal(a.parts.length, 4);
  assert.deepEqual(
    a.parts.find((p) => p.name === 'lab/data'),
    {
      name: 'lab/data',
      kind: 'LVM thin',
      size: 7000,
      used: 1700,
      available: 5300,
      stores: ['local-lvm'],
      allocated: 13000,
      metadataUsed: 5,
      metadataSize: 45,
    },
  );
  const root = a.parts.find((p) => p.name === '/');
  assert.deepEqual(root.stores, ['local', 'other-iso']);
  assert.equal(root.kind, 'ext4');
  assert.equal(root.available, 1150);
  assert.equal(a.parts.find((p) => p.kind === 'swap').used, null);
  assert.equal(a.parts.find((p) => p.kind === 'vfat').used, 9);
  assert.equal(report.volumes.length, 3);
  assert.deepEqual(report.volumes[0], {
    storage: 'local-lvm',
    vmid: 101,
    name: 'vm-101-disk-0',
    size: 7000,
    used: 1435,
  });
  assert.equal(report.volumes[1].used, 0);
  assert.equal(report.volumes[2].used, null);
  assert.doesNotMatch(JSON.stringify(report), /secret/);
  assert.equal(f.calls.filter((s) => s.endsWith('/content')).length, 2);
  assert.ok(!f.calls.some((p) => p.includes('offline') || p.includes('..')));
});

test('aliases for a single thin pool deduplicate virtual sizes and per-machine estimates', async () => {
  const f = fixture();
  f.routes['/storage'].push({ storage: 'alias', type: 'lvmthin', vgname: 'lab', thinpool: 'data' });
  f.routes[storageRoute].push({ storage: 'alias', active: 1, content: 'images' });
  f.routes[storageRoute + '/alias/content'] = [
    { content: 'images', vmid: 101, volid: 'alias:vm-101-disk-0', size: 7000 },
  ];
  f.routes[poolRoute].push(f.routes[poolRoute][0]);
  const report = await f.run();
  assert.equal(report.drives[0].used, 2160);
  const pool = report.drives[0].parts.find((p) => p.kind === 'LVM thin');
  assert.equal(pool.allocated, 13000);
  assert.deepEqual(pool.stores, ['local-lvm', 'alias']);
  assert.equal(report.volumes.length, 3);
});

test('directory stores map to the longest exact path ancestor, never a matching prefix', async () => {
  const f = fixture();
  f.facts.blocks.push({
    type: 'part',
    kname: 'sdb2',
    pkname: 'sdb',
    size: 0,
    mountpoint: '/var/lib',
    fstype: 'xfs',
    fsused: 0,
    fsavail: 0,
  });
  f.routes['/storage'][1].path = '/var/library/iso';
  const { drives } = await f.run();
  assert.deepEqual(drives[0].parts.find((p) => p.name === '/').stores, ['other-iso']);
  assert.deepEqual(drives[1].parts.find((p) => p.name === '/var/lib').stores, ['local']);
});

test('missing measurements stay unknown and shared VGs are not assigned to one drive', async () => {
  const f = fixture();
  f.facts.absent = true;
  f.routes[poolRoute] = new Problem(502, 'private');
  const result = await f.run();
  assert.ok(result.partial);
  assert.equal(result.drives[0].used, null);
  assert.equal(result.volumes[0].used, null);
  assert.equal(result.volumes[0].size, 7000);
  const shared = fixture();
  shared.routes[lvmRoute].children = [
    { name: 'lab', free: 110, children: [{ name: '/dev/nvme0n1p3' }, { name: '/dev/sdb1' }] },
  ];
  const report = await shared.run();
  assert.ok(report.partial);
  assert.equal(report.drives[0].unallocated, 500);
  assert.ok(!report.drives.some((d) => d.parts.some((p) => p.kind === 'LVM thin')));
});

test('host storage report enforces session, request and upstream authorization', async () => {
  const f = fixture();
  await assert.rejects(f.run({ node: 'lab', type: 'qemu' }), { status: 400 });
  await assert.rejects(f.run({ node: '../x' }), { status: 400 });
  f.session.username = 'operator@pve';
  await assert.rejects(f.run(), { status: 403 });
  f.session.active = false;
  await assert.rejects(f.run(), { status: 401 });
  assert.deepEqual(f.calls, []);
  for (const status of [401, 403]) {
    const fail = fixture();
    fail.routes[poolRoute] = new Problem(status);
    await assert.rejects(fail.run(), { status });
  }
  const race = fixture();
  race.facts.expire = true;
  await assert.rejects(race.run(), { status: 401 });
});

test('flat PVE partitions resolve NVMe and SATA parents without lsblk or duplicate physical drives', async () => {
  const f = fixture();
  const rows = f.routes[diskRoute];
  const parts = rows.flatMap((d) => d.partitions);
  for (const row of rows) delete row.partitions;
  rows.unshift(...parts);
  for (const absent of [true, false]) {
    f.facts.absent = absent;
    const report = await f.run();
    assert.deepEqual(
      report.drives.map(({ path, assigned, unallocated }) => [path, assigned, unallocated]),
      [
        ['/dev/nvme0n1', 9300, 700],
        ['/dev/sdb', 20000, 0],
      ],
    );
    assert.equal(report.drives[0].used, absent ? 1700 : 2160);
    assert.equal(report.drives[1].used, 5000);
  }
});
