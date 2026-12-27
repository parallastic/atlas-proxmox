import test from 'node:test';
import assert from 'node:assert/strict';
import { createMachineSettings } from '../src/machine.mjs';

const vm = { type: 'qemu', vmid: 201, node: 'lab' };
const container = { type: 'lxc', vmid: 202, node: 'lab' };
const digest = 'c'.repeat(40);
class Problem extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
function check(ok, status = 400, message) {
  if (!ok) throw new Problem(status, message);
}
function fixture(cfg = {}, options = {}) {
  const session = { username: options.username ?? 'root@pam', active: true };
  const calls = [];
  const handle = createMachineSettings({
    config: { machineSettingsEnabled: options.enabled ?? true, protectedIds: options.protectedIds ?? [] },
    isActive: (s) => s === session && s.active,
    check,
    Problem,
    only: (obj, fields) => check(Object.keys(obj).every((key) => fields.includes(key))),
    guestPath: ({ type, vmid, node }) => {
      check(['qemu', 'lxc'].includes(type) && node === 'lab' && /^\d{3}$/.test(vmid));
      return '/nodes/' + node + '/' + type + '/' + vmid;
    },
    async pve(url, user, body, method = 'GET') {
      assert.equal(user, session);
      calls.push({ url, method, body });
      if (method === 'GET') {
        if (options.expire) session.active = false;
        return { digest, ...cfg };
      }
      if (options.writeError) throw options.writeError;
      return null;
    },
  });
  const api = (op, body) => handle(session, '/api/machine/' + op, body);
  const get = (target) => api('get', target);
  const save = (target, changes) => api('save', { ...target, digest, changes });
  return { api, get, save, calls, session };
}

test('machine settings require an enabled installation and active root account', async () => {
  for (const flags of [{ enabled: false }, { username: 'root@pve' }, { username: 'operator@pam' }]) {
    const f = fixture({}, flags);
    await assert.rejects(f.get(vm), { status: 403 });
    await assert.rejects(f.save(container, { name: 'web' }), { status: 403 });
    assert.deepEqual(f.calls, []);
  }
  const f = fixture();
  f.session.active = false;
  await assert.rejects(f.get(vm), { status: 401 });
  assert.deepEqual(f.calls, []);
});

test('machine settings return only supported fields and sanitized hardware summaries', async () => {
  const f = fixture({
    name: 'work',
    memory: 'current=4096',
    sockets: 2,
    cores: 4,
    balloon: 1024,
    onboot: 1,
    tags: 'work;test',
    cipassword: 'private',
    sshkeys: 'private',
    args: 'private',
    hookscript: 'private',
    serial0: 'private',
    scsi0: 'local:private,serial=private,size=16G',
    ide2: 'none,media=cdrom',
    net0: 'virtio=private,bridge=vmbr0,tag=12,password=private',
    net1: 'model=private,bridge=private/unsupported',
  });
  const state = await f.get(vm);
  assert.deepEqual(state.values, {
    startupOrder: null,
    startupDelay: null,
    shutdownTimeout: null,
    name: 'work',
    description: '',
    tags: 'work;test',
    memory: 4096,
    sockets: 2,
    cores: 4,
    balloon: 1024,
    onboot: true,
  });
  assert.equal(state.protected, false);
  assert.equal(state.digest, digest);
  assert.deepEqual(new Set(state.editable), new Set(Object.keys(state.values)));
  assert.doesNotMatch(JSON.stringify(state), /private/);
  assert.ok(state.devices.some((d) => d.label === 'scsi0' && d.value.includes('16G')));
  assert.ok(state.devices.some((d) => d.label === 'net0' && d.value.includes('vmbr0')));
  assert.deepEqual(f.calls, [{ url: '/nodes/lab/qemu/201/config', method: 'GET', body: undefined }]);
});

test('LXC uses hostname, safe defaults, and hides bind sources and unsupported network details', async () => {
  const f = fixture({
    hostname: 'web',
    name: 'private',
    rootfs: 'local:private,size=8G',
    mp0: '/private,mp=/opt/private',
    net0: 'name=eth0,bridge=vmbr0,ip=192.0.2.5/24,ip6=auto,hwaddr=private',
    lxc: 'private',
  });
  const state = await f.get(container);
  assert.deepEqual(state.values, {
    startupOrder: null,
    startupDelay: null,
    shutdownTimeout: null,
    name: 'web',
    tags: '',
    description: '',
    onboot: false,
    cores: null,
    memory: 512,
    swap: 512,
    cpulimit: 0,
  });
  assert.doesNotMatch(JSON.stringify(state), /private/);
  assert.ok(state.devices.some((d) => d.value.includes('192.0.2.5/24')));
  await f.save(container, {
    name: 'web-2',
    memory: 1024,
    cores: 4,
    swap: 0,
    cpulimit: 1.5,
    onboot: true,
    tags: 'demo, home;other',
  });
  assert.deepEqual(f.calls.at(-1), {
    url: '/nodes/lab/lxc/202/config',
    method: 'PUT',
    body: {
      digest,
      hostname: 'web-2',
      memory: 1024,
      cores: 4,
      swap: 0,
      cpulimit: 1.5,
      onboot: 1,
      tags: 'demo;home;other',
    },
  });
});

test('protected containers permit descriptive changes and resource increases only, even for numeric strings', async () => {
  const target = { ...container, vmid: '202' };
  const f = fixture({ hostname: 'web', memory: 1024 }, { protectedIds: [202] });
  const s = await f.get(target);
  assert.equal(s.protected, true);
  assert.deepEqual(s.editable, ['name', 'tags', 'description', 'memory', 'swap']);
  assert.deepEqual(s.increaseOnly, ['memory', 'swap']);
  for (const changes of [
    { onboot: false },
    { memory: 512 },
    { tags: 'test', swap: 0 },
    { cores: null },
    { cpulimit: 1 },
  ])
    await assert.rejects(f.save(target, changes), { status: 403 });
  await f.save(target, { name: 'edge', tags: 'admin', description: 'two\nlines' });
  assert.deepEqual(
    f.calls.filter((c) => c.method !== 'GET'),
    [
      {
        url: '/nodes/lab/lxc/202/config',
        method: 'PUT',
        body: { digest, hostname: 'edge', tags: 'admin', description: 'two\nlines' },
      },
    ],
  );
});

test('VM saves only changed fields and supports restoring defaults without power operations', async () => {
  const f = fixture({
    name: 'vm-1',
    memory: '4096',
    onboot: 1,
    balloon: 2048,
    cores: 2,
    sockets: 2,
    tags: 'old',
    description: 'old',
  });
  assert.deepEqual(await f.save(vm, { name: 'vm-1', memory: 4096, onboot: true }), { ok: true });
  assert.equal(f.calls.length, 1);
  assert.deepEqual(await f.save(vm, { name: 'lab.test', memory: 1024, balloon: 0, onboot: false, cores: 2 }), {
    ok: true,
  });
  assert.deepEqual(f.calls.at(-1).body, { digest, name: 'lab.test', memory: 1024, balloon: 0, onboot: 0 });
  await f.save(vm, { tags: '', description: '', balloon: null });
  assert.deepEqual(f.calls.at(-1).body, { digest, delete: 'tags,description,balloon' });
  assert.ok(f.calls.every((c) => c.url === '/nodes/lab/qemu/201/config' && ['GET', 'PUT'].includes(c.method)));
  const lxc = fixture({ cores: 8 });
  await lxc.save(container, { cores: null });
  assert.deepEqual(lxc.calls.at(-1).body, { digest, delete: 'cores' });
});

test('invalid changes never reach PVE, including cross-type settings and unconstrained options', async () => {
  const f = fixture();
  for (const changes of [
    null,
    [],
    {},
    'bad',
    { cores: 0 },
    { cores: 1.2 },
    { cores: '4' },
    { cores: null },
    { sockets: 0 },
    { cpulimit: 4 },
    { swap: 0 },
    { memory: 15 },
    { balloon: -1 },
    { onboot: 'true' },
    { name: 'bad name' },
    { name: '-abc' },
    { name: 'bad..name' },
    { tags: 'bad/tag' },
    { description: 'a'.repeat(8001) },
    { description: 'bad\0text' },
    { delete: 'rootfs' },
    { hookscript: 'a' },
    { password: 'x' },
    { lock: 'x' },
    { args: 'x' },
    JSON.parse('{"__proto__":true}'),
  ])
    await assert.rejects(f.save(vm, changes), { status: 400 });
  for (const changes of [
    { cores: 8193 },
    { swap: -1 },
    { balloon: 0 },
    { sockets: 2 },
    { cpulimit: 8193 },
    { cpulimit: '2' },
    { hostname: 'x' },
  ])
    await assert.rejects(f.save(container, changes), { status: 400 });
  await assert.rejects(f.api('save', { ...vm, digest: 'bad', changes: { onboot: true } }), { status: 400 });
  await assert.rejects(f.get({ ...vm, secret: true }), { status: 400 });
  await assert.rejects(f.api('start', vm), { status: 404 });
  assert.deepEqual(f.calls, []);
});

test('minimum memory and virtual CPU checks account for the resulting settings', async () => {
  const f = fixture({ memory: '4096', balloon: 2048, cores: 2, sockets: 2, vcpus: 4 });
  for (const change of [{ memory: 1024 }, { balloon: 4097 }, { sockets: 1 }, { cores: 1 }])
    await assert.rejects(f.save(vm, change), { status: 400 });
  assert.ok(f.calls.every((c) => c.method === 'GET'));
  await f.save(vm, { memory: 1024, balloon: 512, sockets: 1, cores: 4 });
  assert.deepEqual(f.calls.at(-1).body, { digest, memory: 1024, balloon: 512, sockets: 1, cores: 4 });
  const advanced = fixture({ memory: 'current=2048,max=4096' });
  assert.ok(!(await advanced.get(vm)).editable.includes('memory'));
  await assert.rejects(advanced.save(vm, { memory: 3072 }), { status: 409 });
  assert.ok(advanced.calls.every((c) => c.method === 'GET'));
});

test('templates, locks, stale versions and expired sessions block writes', async () => {
  for (const [cfg, options, status] of [
    [{ template: 1 }, {}, 409],
    [{ lock: 'backup' }, {}, 409],
    [{ digest: 'd'.repeat(40) }, {}, 409],
    [{ digest: 'bad' }, {}, 502],
    [{}, { expire: true }, 401],
  ]) {
    const f = fixture(cfg, options);
    await assert.rejects(f.save(vm, { memory: 256 }), { status });
    assert.deepEqual(
      f.calls.map((c) => c.method),
      ['GET'],
    );
  }
  const failed = fixture({}, { writeError: new Problem(409, 'Version changed') });
  await assert.rejects(failed.save(vm, { memory: 768 }), { status: 409 });
  assert.deepEqual(
    failed.calls.map((c) => c.method),
    ['GET', 'PUT'],
  );
});

test('protected containers permit an explicit cores and RAM increase without enabling power actions', async () => {
  const f = fixture({ hostname: 'gateway', cores: 1, memory: 512, swap: 512 }, { protectedIds: [202] });
  const target = { ...container, vmid: 202 };
  await f.save(target, { cores: 2, memory: 1024 });
  assert.deepEqual(f.calls.at(-1).body, { digest, cores: 2, memory: 1024 });
  await assert.rejects(f.save(target, { memory: 256 }), { status: 403 });
  await assert.rejects(f.save(target, { onboot: true }), { status: 403 });
});

test('host startup order works for VMs and containers, preserving omitted fields, explicit zero and the power state', async () => {
  for (const target of [container, vm]) {
    for (const startup of ['1,up=30,down=180', 'order=1,down=180,up=30']) {
      const f = fixture({ startup, onboot: 1 });
      const { values, editable, startupAdvanced } = await f.get(target);
      assert.equal(startupAdvanced, false);
      assert.ok(editable.includes('startupOrder'));
      assert.equal(values.startupOrder, 1);
      assert.equal(values.startupDelay, 30);
      assert.equal(values.shutdownTimeout, 180);
      await f.save(target, { startupDelay: 0 });
      assert.deepEqual(f.calls.at(-1).body, { digest, startup: 'order=1,up=0,down=180' });
      await f.save(target, { startupOrder: null });
      assert.deepEqual(f.calls.at(-1).body, { digest, startup: 'up=30,down=180' });
      await f.save(target, { onboot: false, startupOrder: null, startupDelay: null, shutdownTimeout: null });
      assert.deepEqual(f.calls.at(-1).body, { digest, onboot: 0, delete: 'startup' });
      await f.save(target, { startupOrder: 1 });
      assert.equal(f.calls.at(-1).method, 'GET');
      assert.ok(f.calls.every((row) => row.url.endsWith('/config') && ['GET', 'PUT'].includes(row.method)));
    }
    const blank = fixture();
    await blank.save(target, { startupOrder: 0, startupDelay: 12, onboot: true });
    assert.deepEqual(blank.calls.at(-1).body, { digest, onboot: 1, startup: 'order=0,up=12' });
    const noOrder = fixture({ startup: 'up=20' });
    await noOrder.save(target, { shutdownTimeout: 60 });
    assert.deepEqual(noOrder.calls.at(-1).body, { digest, startup: 'up=20,down=60' });
  }
});

test('future or ambiguous startup formats are never sent to the browser or overwritten', async () => {
  for (const startup of [
    'order=1,special=private',
    'order=1,up=3,up=4',
    'down=1,2',
    'order=-1',
    'order=3.5',
    'up=',
    '1,order=2',
    'up=2147483648',
    { value: 'private' },
  ]) {
    const f = fixture({ startup });
    const state = await f.get(vm);
    assert.equal(state.startupAdvanced, true);
    assert.ok(!state.editable.includes('startupOrder'));
    assert.doesNotMatch(JSON.stringify(state), /private/);
    await assert.rejects(f.save(vm, { startupOrder: 1 }), { status: 409 });
    await f.save(vm, { tags: 'other' });
    assert.deepEqual(f.calls.at(-1).body, { digest, tags: 'other' });
  }
});

test('protected startup values stay visible and locked, and the request cannot supply raw startup strings', async () => {
  for (const target of [container, vm]) {
    const locked = fixture({ startup: '2,up=30' }, { protectedIds: [target.vmid] });
    const state = await locked.get(target);
    assert.equal(state.values.startupOrder, 2);
    assert.equal(state.values.startupDelay, 30);
    for (const field of ['startupOrder', 'startupDelay', 'shutdownTimeout', 'onboot']) {
      assert.ok(!state.editable.includes(field));
      await assert.rejects(locked.save(target, { [field]: field === 'onboot' ? true : 42 }), { status: 403 });
    }
    assert.equal(locked.calls.length, 1);
    const normal = fixture();
    for (const field of ['startupOrder', 'startupDelay', 'shutdownTimeout']) {
      for (const v of [false, -1, 1.2, '1', 2147483648, {}, '1,up=2'])
        await assert.rejects(normal.save(target, { [field]: v }), { status: 400 });
    }
    await assert.rejects(normal.save(target, { startup: 'order=1,up=30' }), { status: 400 });
    assert.equal(normal.calls.length, 0);
  }
});
