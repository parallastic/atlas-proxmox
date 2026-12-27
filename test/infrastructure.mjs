import test from 'node:test';
import assert from 'node:assert/strict';
import { createInfrastructure } from '../src/infrastructure.mjs';

const host = { node: 'west', type: 'node' };
const ct = { node: host.node, type: 'lxc', vmid: 120 };
const vm = { node: host.node, type: 'qemu', vmid: 121 };
const dc = { node: host.node, type: 'cluster' };
const base = '/nodes/west';
const ctPath = base + '/lxc/120';
const vmPath = base + '/qemu/121';
const digest = 'a'.repeat(40);
const system = { ...host, view: 'system' };
const restart = { ...system, change: { kind: 'restart', service: 'cron' } };
const adapter = { kind: 'adapter', key: 'net0', tag: '37', firewall: true, bridge: 'vmbr2' };
const basic = { type: 'in', action: 'ACCEPT', proto: 'tcp', dport: '8000:8010,443' };
const apply = ({ token, confirmation }) => ({ view: 'apply', token, confirmation });
function check(ok, status = 400) {
  if (!ok) throw Object.assign(new Error('Rejected request'), { status });
}

// Immutable snapshots of stub PVE reads. Mutations go only to the test log.
function fixture() {
  const f = {
    session: { username: 'root@pam', active: true },
    config: {
      networkAdminEnabled: true,
      machineSettingsEnabled: true,
      firewallAdminEnabled: true,
      serviceAdminEnabled: true,
      protectedIds: [],
    },
    reads: [],
    writes: [],
    data: {
      [base + '/services']: [
        { service: 'cron', state: 'running', desc: 'Scheduler', secret: 1 },
        { service: 'chrony', state: 'stopped', 'active-state': 'inactive' },
        { service: 'pveproxy', state: 'running' },
        { service: 'postfix', state: 'starting', 'active-state': 'activating' },
      ],
      [base + '/network']: {
        links: [
          { iface: 'vmbr0', type: 'bridge', active: 1, secret: 1 },
          { iface: 'vmbr1', type: 'bridge', active: 0 },
          { iface: 'vmbr2', type: 'OVSBridge', active: '1' },
          { iface: 'eno1', type: 'eth', active: true },
        ],
        changes: null,
      },
      [base + '/dns']: { dns1: '192.0.2.53', secret: 1 },
      [ctPath + '/config']: {
        digest,
        net0: 'name=eth0,bridge=vmbr0,ip=dhcp,hwaddr=02:00:00:00:00:01,rate=4,firewall=0',
      },
      [vmPath + '/config']: {
        digest,
        net0: 'virtio=02:00:00:00:00:02,tag=16,bridge=vmbr0,queues=2,link_down=1',
      },
    },
  };
  for (const target of [base, ctPath, vmPath, '/cluster']) {
    f.data[target + '/firewall/options'] = { digest, enable: 1, secret: 1 };
    f.data[target + '/firewall/rules'] = [
      { ...basic, pos: 0, digest, enable: 1, source: '192.0.2.0/24', secret: 1 },
      { pos: 1, type: 'in', action: 'ACCEPT', macro: 'SSH', digest, enable: 0 },
    ];
  }
  const handle = createInfrastructure({
    config: f.config,
    check,
    isActive: (s) => s.active,
    only: (obj, keys) => check(Object.keys(obj).every((k) => keys.includes(k))),
    guestPath: (g, allow) => {
      check(g.node === host.node);
      if (allow && g.type === 'node') return base;
      check(['qemu', 'lxc'].includes(g.type) && Number.isInteger(g.vmid));
      return base + '/' + g.type + '/' + g.vmid;
    },
    async pve(path, s, form, method = 'GET', includeChanges = false) {
      if (method !== 'GET') {
        f.writes.push({ path, method, form });
        if (f.writeWait) await f.writeWait;
        return f.writeResult;
      }
      assert.equal(form, undefined);
      assert.equal(includeChanges, path === base + '/network');
      f.reads.push(path);
      if (f.expire) s.active = false;
      assert.ok(Object.hasOwn(f.data, path), 'Missing mock read ' + path);
      const value = f.data[path];
      if (value instanceof Error) throw value;
      return structuredClone(value);
    },
  });
  f.call = (body, s = f.session) => handle(s, body);
  f.review = async (view, g, change, s = f.session) => {
    const body = { ...g, view };
    const { revision } = await f.call(body, s);
    return f.call({ ...body, revision, change }, s);
  };
  return f;
}

test('owners only, closed request schemas and explicit target scopes', async () => {
  const f = fixture();
  await assert.rejects(f.call(system, { ...f.session, active: false }), { status: 401 });
  await assert.rejects(
    f.call(system, { username: 'operator@pam', active: true, hostAccess: true, sudoEnabled: true }),
    { status: 403 },
  );
  for (const req of [
    { ...system, extra: true },
    { ...system, change: [] },
    { ...ct, view: 'system' },
    { ...dc, view: 'network' },
    { ...host, view: 'firewall', vmid: 121 },
    { ...host, view: 'other' },
  ])
    await assert.rejects(f.call(req), { status: 400 });
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.writes, []);
  const approved = { username: 'owner@pam', active: true, atlasOwner: true };
  const { units } = await f.call(system, approved);
  assert.deepEqual(
    units.map((u) => u.actions),
    [['restart'], ['start'], [], []],
  );
  assert.doesNotMatch(JSON.stringify(units), /secret/);
});

test('service actions are limited to known safe operations and the current state', async () => {
  const f = fixture();
  for (const [service, kind] of [
    ['cron', 'stop'],
    ['pveproxy', 'restart'],
    ['postfix', 'start'],
    ['unknown', 'restart'],
  ]) {
    await assert.rejects(f.call({ ...system, change: { service, kind } }), { status: 409 });
  }
  const plan = await f.call(restart);
  assert.equal(plan.confirmation, 'APPLY west');
  for (const key of ['path', 'method', 'form', 'guard']) assert.ok(!Object.hasOwn(plan, key));
  assert.equal(f.writes.length, 0);
  f.data[base + '/services'][0].state = 'stopped';
  await assert.rejects(f.call(apply(plan)), { status: 409 });
  f.config.serviceAdminEnabled = false;
  assert.ok((await f.call(system)).units.every((u) => !u.actions.length));
  await assert.rejects(f.call(restart), { status: 403 });
  assert.equal(f.writes.length, 0);
});

test('review requires the same sign-in, exact confirmation, latest token and a single use', async (t) => {
  const f = fixture();
  const old = await f.call(restart),
    plan = await f.call(restart);
  await assert.rejects(f.call(apply(old)), { status: 409 });
  await assert.rejects(f.call(apply(plan), { ...f.session }), { status: 409 });
  await assert.rejects(f.call({ ...apply(plan), confirmation: 'APPLY east' }), { status: 409 });
  assert.equal(f.writes.length, 0);
  f.writeResult = 'UPID:west:abc';
  assert.deepEqual(await f.call(apply(plan)), { ok: true, task: f.writeResult });
  assert.deepEqual(f.writes, [{ path: base + '/services/cron/restart', method: 'POST', form: {} }]);
  await assert.rejects(f.call(apply(plan)), { status: 409 });
  const expired = await f.call(restart);
  t.mock.method(Date, 'now', () => expired.expires);
  await assert.rejects(f.call(apply(expired)), { status: 409 });
  assert.equal(f.writes.length, 1);
});

test('service and machine firewall logs are bounded and expose text only', async () => {
  const f = fixture();
  const logs = Array.from({ length: 130 }, (_, i) => ({ t: String(i), secret: 1 }));
  logs.at(-1).t = 'x'.repeat(5100);
  f.data[base + '/syslog?limit=120&service=chrony'] = logs;
  f.data[ctPath + '/firewall/log?limit=120'] = logs;
  for (const req of [
    { ...host, view: 'serviceLog', service: 'chrony' },
    { ...ct, view: 'firewallLog' },
  ]) {
    const { lines } = await f.call(req);
    assert.equal(lines.length, 120);
    assert.equal(lines[0], '10');
    assert.equal(lines.at(-1).length, 4096);
  }
  await assert.rejects(f.call({ ...host, view: 'serviceLog', service: 'missing' }), { status: 400 });
  await assert.rejects(f.call({ ...dc, view: 'firewallLog' }), { status: 400 });
  assert.equal(f.writes.length, 0);
});

test('bridge creation stages an isolated interface, refusing duplicates and pending edits', async () => {
  const f = fixture();
  const change = { kind: 'bridge', iface: 'vmbr8', vlan: true };
  const state = await f.call({ ...host, view: 'network' });
  assert.deepEqual(state.bridges, ['vmbr0', 'vmbr2']);
  assert.deepEqual(state.dns, { dns1: '192.0.2.53' });
  assert.doesNotMatch(JSON.stringify(state), /secret/);
  await assert.rejects(f.review('network', host, { ...change, iface: 'vmbr0' }), { status: 409 });
  await assert.rejects(f.review('network', host, { ...change, iface: 'eno9' }), { status: 400 });
  const old = await f.review('network', host, change);
  f.data[base + '/network'].changes = 'Pending network change';
  await assert.rejects(f.call(apply(old)), { status: 409 });
  await assert.rejects(f.review('network', host, change), { status: 409 });
  f.data[base + '/network'].changes = null;
  const next = await f.review('network', host, change);
  await f.call(apply(next));
  assert.deepEqual(f.writes, [
    {
      path: base + '/network',
      method: 'POST',
      form: { iface: 'vmbr8', type: 'bridge', bridge_vlan_aware: 1, autostart: 1 },
    },
  ]);
});

test('adapter edits preserve all other VM and LXC options and submit the digest', async () => {
  for (const [g, expected] of [
    [ct, 'name=eth0,ip=dhcp,hwaddr=02:00:00:00:00:01,rate=4,bridge=vmbr2,firewall=1,tag=37'],
    [vm, 'virtio=02:00:00:00:00:02,queues=2,link_down=1,bridge=vmbr2,firewall=1,tag=37'],
  ]) {
    const f = fixture();
    const plan = await f.review('network', g, adapter);
    assert.equal(plan.confirmation, 'APPLY ' + g.vmid);
    assert.match(plan.warning, /connectivity/);
    assert.equal(f.writes.length, 0);
    await f.call(apply(plan));
    assert.deepEqual(f.writes, [
      {
        path: (g.type === 'lxc' ? ctPath : vmPath) + '/config',
        method: 'PUT',
        form: { digest, net0: expected },
      },
    ]);
  }
});

test('network summaries explain the same gates used for adapter changes', async () => {
  const f = fixture();
  const cfg = f.data[ctPath + '/config'];
  const check = async (reason, target = ct) => {
    const result = await f.call({ ...target, view: 'network' });
    assert.equal(result.readOnlyReason, reason);
    assert.equal(result.writable, reason === null);
  };
  await check(null);
  f.config.machineSettingsEnabled = false;
  await check('settings');
  await check(null, host);
  f.config.networkAdminEnabled = false;
  await check('disabled', host);
  cfg.lock = 'backup';
  await check('locked');
  cfg.template = 1;
  await check('template');
  f.config.protectedIds = [ct.vmid];
  await check('protected');
  assert.equal(f.writes.length, 0);
});

test('reject locked, protected, unchanged or stale adapters and invalid network options', async () => {
  const f = fixture();
  for (const overrides of [
    { tag: '4095' },
    { tag: '0' },
    { tag: 32 },
    { bridge: 'vmbr1' },
    { key: 'net2' },
    { firewall: 1 },
    { bridge: 'vmbr0', firewall: false, tag: '' },
  ]) {
    await assert.rejects(f.review('network', ct, { ...adapter, ...overrides }), { status: 400 });
  }
  const cfg = f.data[ctPath + '/config'];
  const review = await f.review('network', ct, adapter);
  cfg.digest = 'c'.repeat(40);
  await assert.rejects(f.call(apply(review)), { status: 409 });
  for (const field of ['lock', 'template']) {
    cfg[field] = 1;
    await assert.rejects(f.review('network', ct, adapter), { status: 403 });
    delete cfg[field];
  }
  f.config.protectedIds = [120];
  await assert.rejects(f.review('network', ct, adapter), { status: 403 });
  await assert.rejects(f.review('firewall', ct, { kind: 'toggle', pos: 0 }), { status: 403 });
  assert.equal(f.writes.length, 0);
});

test('container adapter names never masquerade as a MAC address or device model', async () => {
  const f = fixture();
  f.data[ctPath + '/config'].net0 = 'name=eth0,bridge=vmbr0,ip=dhcp';
  const [nic] = (await f.call({ ...ct, view: 'network' })).adapters;
  assert.equal(nic.name, 'eth0');
  assert.notEqual(nic.model, 'name');
  assert.ok(!nic.mac);
  const [virtual] = (await f.call({ ...vm, view: 'network' })).adapters;
  assert.equal(virtual.model, 'virtio');
  assert.equal(virtual.mac, '02:00:00:00:00:02');
  assert.equal(virtual.down, true);
});

test('firewall scopes show effective prerequisites without exporting raw config', async () => {
  const f = fixture();
  f.data['/cluster/firewall/options'].enable = 0;
  const report = await f.call({ ...ct, view: 'firewall' });
  assert.deepEqual([report.dc, report.host, report.options.enable], [0, 1, 1]);
  assert.deepEqual(
    report.rules.map((r) => r.simple),
    [true, false],
  );
  assert.doesNotMatch(JSON.stringify(report), /secret|digest/);
  f.data['/cluster/firewall/options'] = Object.assign(new Error(), { status: 403 });
  assert.equal((await f.call({ ...ct, view: 'firewall' })).dc, undefined);
  f.data['/cluster/firewall/options'].status = 401;
  await assert.rejects(f.call({ ...ct, view: 'firewall' }), { status: 401 });
});

test('new rules are disabled on creation and policy edits are confined to machines', async () => {
  const f = fixture();
  const add = await f.review('firewall', dc, { kind: 'create', rule: basic });
  assert.equal(add.confirmation, 'APPLY DATACENTER');
  assert.equal(f.writes.length, 0);
  await f.call(apply(add));
  const change = { kind: 'policy', enable: true, policy_in: 'DROP', policy_out: 'ACCEPT' };
  for (const target of [host, dc]) await assert.rejects(f.review('firewall', target, change), { status: 400 });
  const plan = await f.review('firewall', vm, change);
  await f.call(apply(plan));
  assert.deepEqual(f.writes, [
    { path: '/cluster/firewall/rules', method: 'POST', form: { ...basic, enable: 0 } },
    {
      path: vmPath + '/firewall/options',
      method: 'PUT',
      form: { digest, enable: 1, policy_in: 'DROP', policy_out: 'ACCEPT' },
    },
  ]);
});

test('rule edits retain the existing enable state and only clear intentionally omitted fields', async () => {
  const f = fixture(),
    rulePath = base + '/firewall/rules';
  const edit = await f.review('firewall', host, { kind: 'edit', pos: 0, rule: basic });
  await f.call(apply(edit));
  assert.deepEqual(f.writes, [
    { path: rulePath + '/0', method: 'PUT', form: { ...basic, delete: 'source', digest } },
  ]);
  for (const [kind, pos, form] of [
    ['toggle', 1, { enable: 1 }],
    ['up', 1, { moveto: 0 }],
    ['down', 0, { moveto: 2 }],
  ]) {
    const review = await f.review('firewall', host, { kind, pos });
    await f.call(apply(review));
    assert.deepEqual(f.writes.at(-1), { path: rulePath + '/' + pos, method: 'PUT', form: { digest, ...form } });
  }
  const remove = await f.review('firewall', host, { kind: 'remove', pos: 0 });
  await f.call(apply(remove));
  assert.deepEqual(f.writes.at(-1), { path: rulePath + '/0?digest=' + digest, method: 'DELETE', form: {} });
});

test('reject malformed numeric ports, unsupported edits and actions outside the list', async () => {
  const f = fixture();
  for (const changes of [
    { dport: '0' },
    { dport: '9000:8000' },
    { sport: '65536' },
    { sport: '100:' },
    { proto: '' },
    { proto: 'unsupported' },
    { enable: true },
    { action: 'invalid' },
  ]) {
    await assert.rejects(f.review('firewall', vm, { kind: 'create', rule: { ...basic, ...changes } }), {
      status: 400,
    });
  }
  for (const change of [
    { kind: 'edit', rule: basic, pos: 1 },
    { kind: 'up', pos: 0 },
    { kind: 'down', pos: 1 },
  ]) {
    await assert.rejects(f.review('firewall', vm, change), { status: 400 });
  }
  await assert.rejects(f.review('firewall', vm, { kind: 'toggle', pos: 99 }), { status: 409 });
  assert.equal(f.writes.length, 0);
});

test('stale firewall rules, disabled controls and expired sessions prevent writes after review', async () => {
  const f = fixture();
  const change = { kind: 'toggle', pos: 0 };
  const rules = f.data[vmPath + '/firewall/rules'];
  let plan = await f.review('firewall', vm, change);
  rules[0].digest = 'd'.repeat(40);
  await assert.rejects(f.call(apply(plan)), { status: 409 });
  plan = await f.review('firewall', vm, change);
  f.config.firewallAdminEnabled = false;
  await assert.rejects(f.call(apply(plan)), { status: 403 });
  f.config.firewallAdminEnabled = true;
  plan = await f.review('firewall', vm, change);
  f.expire = true;
  await assert.rejects(f.call(apply(plan)), { status: 401 });
  assert.equal(f.writes.length, 0);
});

test('edits to the same ruleset cannot overlap across owners', async () => {
  const f = fixture();
  const other = { ...f.session };
  const review = async (pos, s) => apply(await f.review('firewall', host, { kind: 'toggle', pos }, s));
  const first = await review(0),
    second = await review(1, other);
  const gate = Promise.withResolvers();
  f.writeWait = gate.promise;
  const pending = f.call(first);
  try {
    await assert.rejects(f.call(second, other), { status: 409 });
  } finally {
    gate.resolve();
    await pending;
  }
  assert.equal(f.writes.length, 1);
  await f.call(await review(1, other), other);
  assert.equal(f.writes.length, 2);
});
