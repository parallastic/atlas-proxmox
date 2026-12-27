import assert from 'node:assert/strict';
import test from 'node:test';
import {
  addressAdvice,
  addressConflicts,
  addressLabel,
  candidateIPv4,
  ipv4,
  networkLabel,
} from '../public/addresses.js';

const base = {
  node: 'north',
  type: 'lxc',
  name: 'media',
  vmid: 101,
  bridge: 'vmbr0',
  iface: 'eth0',
  tag: null,
  address: '192.0.2.10',
  prefix: 24,
  source: 'both',
};
const form = { bridge: 'vmbr0', addressMode: 'static', vlan: '', ip: '', gateway: '' };
const suggest = (rows, values = {}, gateways = []) =>
  candidateIPv4({ rows, gateways }, 'north', { ...form, ...values });
const advise = (data, ip, values = {}) => addressAdvice(data, 'north', { ...form, ip, ...values });

test('labels distinguish untagged, unknown, IPv6, and zero-length prefixes', () => {
  assert.equal(addressLabel(base), '192.0.2.10/24');
  assert.equal(addressLabel({ address: '2001:db8::1', prefix: 64 }), '2001:db8::1/64');
  assert.equal(addressLabel({ ...base, prefix: null }), '192.0.2.10');
  assert.equal(addressLabel({ ...base, prefix: 0 }), '192.0.2.10/0');
  assert.equal(addressLabel({ address: '' }), 'Unknown');
  assert.equal(networkLabel(base), 'vmbr0 · Untagged');
  assert.equal(networkLabel({ ...base, tag: 4 }), 'vmbr0 · VLAN 4');
  assert.equal(networkLabel({ ...base, bridge: '' }), 'Unknown bridge');
});

test('a static address uses exactly four canonical decimal octets', () => {
  for (const ip of ['0.0.0.0', '192.0.2.0', '255.255.255.255']) assert.equal(ipv4(ip), true);
  for (const ip of [
    '',
    ' 192.0.2.1',
    '192.0.02.1',
    '192.0.2',
    '192.0.2.1.1',
    '-1.0.0.0',
    '256.0.0.0',
    '192.0.2.1/24',
    '::1',
  ])
    assert.equal(ipv4(ip), false);
});

test('conflicts require distinct adapters with the same node, bridge, VLAN, and address', () => {
  const unrelated = [
    { ...base, source: 'live' },
    { ...base, vmid: 102, node: 'south' },
    { ...base, vmid: 103, bridge: 'vmbr1' },
    { ...base, vmid: 104, tag: 10 },
    { ...base, vmid: 105, address: '' },
    { ...base, vmid: 106, address: '' },
    { ...base, vmid: 107, bridge: '' },
    { ...base, vmid: 108, bridge: '' },
  ];
  assert.equal(addressConflicts([base, ...unrelated]).size, 0);
  const second = { ...base, vmid: 102, type: 'qemu', prefix: 25 };
  const third = { ...base, iface: 'eth1' };
  const host = { ...base, vmid: null, type: 'node', address: '2001:db8::1' };
  const vm = { ...second, address: '2001:DB8::1' };
  assert.deepEqual(addressConflicts([base, second, third, host, vm]), new Set([base, second, third, host, vm]));
});

test('suggestions skip every known IP, the draft, gateways and the first host, even on a partial list', () => {
  const rows = [
    { ...base, address: '192.0.2.2', source: 'configured', status: 'stopped' },
    { ...base, address: '192.0.2.3', node: 'south' },
    { ...base, address: '192.0.2.4', tag: 10 },
    { ...base, address: '', source: 'unknown' },
  ];
  const data = { rows, gateways: [{ ...base, address: '192.0.2.5' }], partial: true };
  assert.equal(candidateIPv4(data, 'north', { ...form, gateway: '192.0.2.6' }), '192.0.2.7/24');
  assert.equal(candidateIPv4(data, 'north', { ...form, ip: '192.0.2.254/24' }), '192.0.2.6/24');
  assert.equal(candidateIPv4(data, 'north', { ...form, ip: '192.0.2.6/24' }), '192.0.2.7/24');
});

test('only local adapters establish a subnet, and conflicting prefixes need an explicit choice', () => {
  const other = { ...base, address: '198.51.100.70', prefix: 26 };
  const rows = [base, other];
  assert.equal(suggest(rows), '');
  assert.equal(suggest(rows, { gateway: '198.51.100.65' }), '198.51.100.66/26');
  assert.equal(suggest(rows, { ip: '198.51.100.94/26' }), '198.51.100.95/26');
  assert.equal(suggest(rows, { ip: '198.51.100.94/24' }), '');
  assert.equal(suggest(rows, { ip: '198.51.100.94/26', gateway: '192.0.2.1' }), '');
  assert.equal(suggest([base], { gateway: '192.0.' }), '');
  assert.equal(suggest([base, { ...base, prefix: 25 }], { ip: '192.0.2.12' }), '');
  assert.equal(suggest([base, { ...base, prefix: 25 }], { ip: '192.0.2.12/25' }), '192.0.2.13/25');
  assert.equal(suggest([base], {}, [other]), '192.0.2.2/24');
  assert.equal(suggest([base], { ip: '198.51.100.94/26' }, [other]), '');
  for (const off of [{ node: 'south' }, { tag: 42 }, { bridge: 'vmbr1' }])
    assert.equal(suggest([{ ...base, ...off }]), '');
  assert.equal(suggest([{ ...base, tag: 42 }], { vlan: '42' }), '192.0.2.2/24');
});

test('subnet edges and full, malformed, reserved, or point-to-point ranges never produce an invalid suggestion', () => {
  const router = { ...base, address: '192.0.2.253', prefix: 30 };
  assert.equal(suggest([router]), '192.0.2.254/30');
  assert.equal(suggest([router, { ...router, address: '192.0.2.254' }]), '');
  assert.equal(suggest([router], { gateway: '192.0.2.254' }), '');
  assert.equal(suggest([router], { ip: '192.0.2.254/30' }), '');
  for (const prefix of [null, 7, 31, 32, 33]) assert.equal(suggest([{ ...base, prefix }]), '');
  for (const address of ['0.0.0.5', '127.0.0.1', '169.254.14.3', '224.0.0.1', '240.1.2.3', '2001:db8::1'])
    assert.equal(suggest([{ ...base, address }]), '');
  for (const ip of ['192.0.2.1/24/99', '192.0.2.', '203.0.113.2/24']) assert.equal(suggest([base], { ip }), '');
  // A final octet of 255 is still a host address within this larger subnet.
  assert.equal(suggest([{ ...base, prefix: 23 }], { ip: '192.0.2.254/23' }), '192.0.2.255/23');
});

test('warnings name a local owner or identify a potential cross-node conflict without promising availability', () => {
  const remote = { ...base, node: 'south', type: 'qemu', vmid: 210, name: 'backup' };
  const data = { rows: [remote, { ...base, status: 'stopped', source: 'configured' }] };
  const ip = '192.0.2.10/24';
  assert.match(advise(data, ip), /media \(LXC 101\)/);
  assert.doesNotMatch(advise(data, ip), /backup/);
  assert.match(advise({ rows: [remote] }, ip), /backup \(VM 210 · south\).*share a network/);
  for (const change of [{ addressMode: 'dhcp' }, { bridge: 'vmbr1' }, { bridge: '' }, { vlan: '20' }])
    assert.equal(advise(data, ip, change), '');
  assert.equal(advise(data, '192.0.2.55/24'), '');
  assert.equal(advise({ rows: [] }, ip), '');
});

test('network, broadcast and gateway warnings still work when the inventory is pending', () => {
  assert.match(advise(undefined, '192.0.2.128/25'), /network address/);
  assert.match(advise(undefined, '192.0.2.127/25'), /broadcast address/);
  for (const ip of ['192.0.2.0/31', '192.0.2.1/31', '192.0.2.0/32', '192.0.2.255/23', '192.0.2.1/24'])
    assert.equal(advise(undefined, ip), '');
  assert.match(advise(undefined, '127.0.0.1/8'), /reserved/);
  assert.match(advise(undefined, '192.0.2.1/24', { gateway: '192.0.2.1' }), /gateway/);
  const gateway = (extra) => advise({ rows: [], gateways: [{ ...base, ...extra }] }, '192.0.2.10/24');
  assert.match(gateway({}), /gateway/);
  assert.match(gateway({ node: 'south' }), /gateway on south/);
  assert.equal(gateway({ tag: 41 }), '');
});
