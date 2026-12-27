import test from 'node:test';
import assert from 'node:assert/strict';
import { createAddresses } from '../src/addresses.mjs';

const east = { type: 'node', node: 'east', status: 'online' };
const lxc = { node: 'east', type: 'lxc', vmid: 101, status: 'running', name: 'media' };
const vm = { node: 'east', type: 'qemu', vmid: 105, status: 'running', name: 'portal' };
const eastBase = '/nodes/east';
const lxcBase = eastBase + '/lxc/101';
const vmBase = eastBase + '/qemu/105';
const owner = () => ({ username: 'admin@pam', atlasOwner: true });
const a = '02:00:00:00:00:AA',
  b = '02:00:00:00:00:BB';
const guestAgent = vmBase + '/agent/network-get-interfaces';
const bridge = { iface: 'vmbr0', type: 'bridge', active: 1, cidr: '192.0.2.1/24', gateway: '192.0.2.254' };
const failure = (status) => Object.assign(Error('private failure'), { status });

function fixture(resources = [east, lxc], extra = {}, authority) {
  const session = owner();
  const calls = [];
  const data = {
    '/cluster/resources': resources,
    [eastBase + '/network']: [bridge],
    [lxcBase + '/config']: { net0: 'name=eth0,ip=dhcp,bridge=vmbr0,hwaddr=' + a },
    [lxcBase + '/interfaces']: [{ name: 'eth0', inet: '192.0.2.2/24' }],
    ...extra,
  };
  function check(ok, status = 400) {
    if (!ok) throw failure(status);
  }
  const handle = createAddresses({
    check,
    authority,
    isActive: (s) => !s.expired,
    only: (b, keys) => check(Object.keys(b).every((k) => keys.includes(k))),
    guestPath(g, host) {
      check(typeof g.node === 'string' && /^[a-z]+$/.test(g.node));
      return '/nodes/' + g.node + (host ? '' : '/' + g.type + '/' + g.vmid);
    },
    async pve(url, s, ...rest) {
      calls.push({ url, s, rest });
      const value = data[url];
      if (value instanceof Error) throw value;
      return typeof value === 'function' ? value(s) : value;
    },
  });
  return { session, calls, data, run: (body = { node: 'east' }, user = session) => handle(user, body) };
}

test('host, VLAN and LXC addresses retain interface scope, merge static/live, omit internal links and metadata', async () => {
  const f = fixture(undefined, {
    [eastBase + '/network']: [
      bridge,
      { iface: 'vmbr0.10', type: 'vlan', active: 1, address: '198.51.100.1', netmask: '255.255.255.128' },
      { iface: 'lo', address: '127.0.0.1' },
    ],
    [lxcBase + '/config']: {
      net0: 'name=eth0,hwaddr=' + a + ',ip=192.0.2.2/24,gw=192.0.2.254,bridge=vmbr0,ip6=2001:db8::10/64',
      net1: 'name=eth1,hwaddr=' + b + ',ip=dhcp,tag=10,bridge=vmbr0',
      description: 'private',
      rootfs: 'private',
    },
    [lxcBase + '/interfaces']: [
      {
        name: 'eth0',
        hwaddr: a.toLowerCase(),
        inet: '192.0.2.2/24',
        inet6: 'fe80::5/64',
        'ip-addresses': [
          { 'ip-address': '192.0.2.2', prefix: '24' },
          { 'ip-address': '2001:0DB8:0:0::10', prefix: '64' },
          { 'ip-address': '127.0.0.1' },
          { 'ip-address': '169.254.2.1' },
          { 'ip-address': '::1' },
          { 'ip-address': '::' },
          { 'ip-address': '0.0.0.0' },
          { 'ip-address': '192.0.2.6', prefix: '45' },
          { 'ip-address': 'fe80::2%eth0', prefix: 64 },
        ],
      },
      { name: 'eth1', 'hardware-address': b, 'ip-addresses': [{ 'ip-address': '198.51.100.9', prefix: '25' }] },
      { name: 'docker0', inet: '172.17.0.1/16' },
      { name: 'wg0', inet: '198.51.100.25/24' },
    ],
  });
  const result = await f.run();
  assert.deepEqual(
    result.rows.map((r) => [r.type, r.iface, r.bridge, r.tag, r.address, r.prefix, r.source]),
    [
      ['node', 'vmbr0', 'vmbr0', null, '192.0.2.1', 24, 'configured'],
      ['node', 'vmbr0.10', 'vmbr0', 10, '198.51.100.1', 25, 'configured'],
      ['lxc', 'eth0', 'vmbr0', null, '192.0.2.2', 24, 'both'],
      ['lxc', 'eth0', 'vmbr0', null, '2001:db8::10', 64, 'both'],
      ['lxc', 'eth1', 'vmbr0', 10, '198.51.100.9', 25, 'live'],
    ],
  );
  assert.deepEqual(result.gateways, [
    { node: 'east', bridge: 'vmbr0', tag: null, address: '192.0.2.254', prefix: 24 },
  ]);
  assert.equal(result.partial, false);
  assert.equal(result.rows.at(-1).name, 'media');
  assert.doesNotMatch(JSON.stringify(result), /private|hwaddr|02:00:00/);
  assert.ok(f.calls.every((c) => c.s === f.session && c.rest.length === 0));
});

test('VMs match QEMU agent addresses by MAC instead of array order and show distinct configured Cloud-Init addresses', async () => {
  const f = fixture([east, vm], {
    [vmBase + '/config']: {
      net0: 'virtio=' + a + ',bridge=vmbr1,tag=42',
      net1: 'e1000=' + b + ',bridge=vmbr0',
      ipconfig0: 'ip=198.51.100.7/24,gw=198.51.100.254',
      ipconfig1: 'ip=dhcp',
      agent: 'type=virtio,enabled=1',
      cipassword: 'private',
    },
    [guestAgent]: {
      result: [
        {
          name: 'ens20',
          'hardware-address': b.toLowerCase(),
          'ip-addresses': [{ 'ip-address': '192.0.2.6', prefix: 24 }],
        },
        { name: 'ens18', 'hardware-address': a, 'ip-addresses': [{ 'ip-address': '198.51.100.8', prefix: 24 }] },
        {
          name: 'docker0',
          'hardware-address': '02:00:00:00:00:11',
          'ip-addresses': [{ 'ip-address': '172.17.0.1', prefix: 16 }],
        },
      ],
    },
  });
  const report = await f.run();
  assert.deepEqual(
    report.rows.filter((r) => r.vmid === 105).map((r) => [r.iface, r.bridge, r.tag, r.address, r.source]),
    [
      ['ens18', 'vmbr1', 42, '198.51.100.7', 'configured'],
      ['ens18', 'vmbr1', 42, '198.51.100.8', 'live'],
      ['ens20', 'vmbr0', null, '192.0.2.6', 'live'],
    ],
  );
  assert.equal(report.gateways.at(-1).address, '198.51.100.254');
  assert.doesNotMatch(JSON.stringify(report), /private/);
});

test('stopped and agent-disabled machines retain static assignments. DHCP with no IPv4 is explicit', async () => {
  const f = fixture([east, { ...lxc, status: 'stopped' }, vm], {
    [lxcBase + '/config']: {
      net0: 'name=eth0,ip=192.0.2.2/24,bridge=vmbr0',
      net1: 'name=eth1,bridge=vmbr2,ip=dhcp',
    },
    [vmBase + '/config']: {
      net0: 'virtio=' + a + ',bridge=vmbr0',
      ipconfig0: 'ip=192.0.2.3/24',
      agent: 'enabled=0,fstrim_cloned_disks=1',
      net1: 'virtio=' + b + ',bridge=vmbr2',
    },
  });
  const result = await f.run();
  assert.deepEqual(
    result.rows.slice(1).map((r) => [r.address, r.source, r.reason]),
    [
      ['192.0.2.2', 'configured', undefined],
      ['', 'unknown', 'Stopped'],
      ['192.0.2.3', 'configured', undefined],
      ['', 'unknown', 'Guest agent disabled'],
    ],
  );
  assert.ok(!f.calls.some((c) => c.url.endsWith('interfaces')));
  assert.ok(result.partial);
});

test('inventory is scoped, owner-only, filtered by host policy and rechecks on session expiry', async () => {
  const f = fixture([east, lxc, vm, { ...lxc, vmid: 200, template: 1 }], {}, { canTarget: (_, id) => id !== 105 });
  await assert.rejects(f.run({ node: 'east' }, {}), { status: 403 });
  for (const body of [{ node: '../east' }, { node: 'east', refresh: 1 }, { node: '*', path: '/host' }])
    await assert.rejects(f.run(body), { status: 400 });
  assert.equal(f.calls.length, 0);
  await assert.rejects(f.run({ node: 'west' }), { status: 404 });
  const result = await f.run();
  assert.equal(result.rows.length, 2);
  assert.ok(!f.calls.some((c) => /105|200|west/.test(c.url)));
  f.session.expired = true;
  await assert.rejects(f.run(), { status: 401 });
  f.data[lxcBase + '/config'] = (s) => {
    s.expired = true;
    return { net0: 'name=eth0,ip=dhcp' };
  };
  await assert.rejects(f.run({ node: 'east' }, owner()), { status: 401 });
  f.data[lxcBase + '/config'] = failure(401);
  await assert.rejects(f.run({ node: 'east' }, owner()), { status: 401 });
});

test('partial results survive missing agents, denied network reads, offline nodes and DHCP with only IPv6', async () => {
  const f = fixture(
    [east, lxc, vm, { ...east, node: 'west', status: 'offline' }, { ...lxc, vmid: 204, node: 'west' }],
    {
      [eastBase + '/network']: failure(403),
      [lxcBase + '/interfaces']: [{ name: 'eth0', inet6: '2001:db8::5/64' }],
      [vmBase + '/config']: { net0: 'virtio=' + a + ',bridge=vmbr0', agent: '1' },
      [guestAgent]: failure(502),
    },
  );
  const result = await f.run({ node: '*' });
  assert.ok(result.partial);
  assert.deepEqual(
    result.rows.map((r) => r.reason || r.address),
    ['2001:db8::5', 'DHCP address unknown', 'Guest agent unavailable', 'Node offline'],
  );
  assert.equal(result.warnings.length, 3);
  assert.doesNotMatch(JSON.stringify(result), /private/);
  assert.ok(!f.calls.some((c) => c.url.startsWith('/nodes/west')));
});

test('node and cluster reads share in-flight work and a short cache, isolated by session with explicit refresh', async () => {
  const f = fixture([east, lxc, { ...east, node: 'west' }], {
    '/nodes/west/network': [{ ...bridge, cidr: '192.0.2.3/24' }],
  });
  const [all, one] = await Promise.all([f.run({ node: '*' }), f.run({ node: 'east', refresh: true })]);
  assert.equal(all.rows.length, 3);
  assert.equal(one.rows.length, 2);
  assert.equal(f.calls.length, 5);
  await f.run();
  assert.equal(f.calls.length, 5);
  await f.run({ node: 'east' }, owner());
  assert.equal(f.calls.length, 9);
  f.data[lxcBase + '/interfaces'] = [{ name: 'eth0', inet: '192.0.2.15/24' }];
  assert.equal((await f.run({ node: 'east', refresh: true })).rows[1].address, '192.0.2.15');
  assert.equal(f.calls.length, 13);
});

test('a large node list bounds concurrent reads across sessions', async () => {
  let pending = 0,
    peak = 0;
  const guests = Array.from({ length: 18 }, (_, i) => ({ ...lxc, vmid: 101 + i, status: 'stopped' }));
  const delayed = async () => {
    peak = Math.max(peak, ++pending);
    await new Promise((r) => setImmediate(r));
    pending--;
    return { net0: 'name=eth0,bridge=vmbr0,ip=dhcp' };
  };
  const f = fixture(
    [east, ...guests],
    Object.fromEntries(guests.map((g) => [eastBase + '/lxc/' + g.vmid + '/config', delayed])),
  );
  const reports = await Promise.all([f.run(), f.run({ node: '*' }, owner())]);
  assert.equal(peak, 6);
  assert.ok(reports.every((r) => r.rows.length === 19));
});

test('a node refresh discards stale addresses in other scopes after a migration', async () => {
  const west = { ...east, node: 'west' };
  const f = fixture([east, west, lxc], {
    '/nodes/west/network': [],
    '/nodes/west/lxc/101/config': { net0: 'name=eth0,bridge=vmbr1,ip=dhcp' },
    '/nodes/west/lxc/101/interfaces': [{ name: 'eth0', inet: '198.51.100.3/24' }],
  });
  assert.equal((await f.run()).rows[1].address, '192.0.2.2');
  f.data['/cluster/resources'] = [east, west, { ...lxc, node: 'west' }];
  await f.run({ node: 'west', refresh: true });
  const moved = (await f.run({ node: '*' })).rows.filter((r) => r.vmid === 101);
  assert.deepEqual(
    moved.map((r) => [r.node, r.address]),
    [['west', '198.51.100.3']],
  );
});

test('per-interface limits mark the report incomplete and drop malformed entries', async () => {
  const f = fixture(undefined, {
    [lxcBase + '/interfaces']: [
      { name: 'eth1', hwaddr: [a], inet: '192.0.2.240/24' },
      {
        name: 'eth0',
        'ip-addresses': Array.from({ length: 70 }, (_, i) => ({
          'ip-address': '192.0.2.' + (i + 2),
          prefix: 24,
        })),
      },
    ],
  });
  const result = await f.run();
  assert.equal(result.rows.filter((r) => r.type === 'lxc').length, 64);
  assert.ok(result.partial);
  assert.equal(result.warnings.length, 1);
  assert.ok(!result.rows.some((r) => r.address === '192.0.2.240'));
});
