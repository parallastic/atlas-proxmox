import test from 'node:test';
import assert from 'node:assert/strict';
import { createProvision } from '../src/provision.mjs';

const GiB = 1024 ** 3;
const target = { node: 'east', type: 'qemu' };
const base = {
  ...target,
  vmid: 241,
  name: 'web-1.lab',
  cores: 2,
  memory: 2048,
  disk: 16,
  storage: 'pool',
  bridge: 'vmbr2',
  vlan: null,
  onboot: true,
  start: false,
};
const vm = {
  ...base,
  confirm: 'qemu:east:241',
  os: 'linux',
  bios: 'seabios',
  tpm: false,
  model: 'virtio',
  media: 'local:iso/installer-amd64.iso',
};
const ct = {
  ...base,
  type: 'lxc',
  confirm: 'lxc:east:241',
  swap: 512,
  vlan: 20,
  ip: 'dhcp',
  gateway: '',
  nesting: true,
  password: 'example & % + "',
  media: 'local:vztmpl/debian-12-standard_12.7-1_amd64.tar.zst',
};
const worker = (type, id) =>
  'UPID:east:00001A53:12B3C:67FF54C3:' + (type === 'qemu' ? 'qmcreate' : 'vzcreate') + ':' + id + ':operator@pam:';

function check(ok, status = 400, message = 'Invalid input.') {
  if (!ok) throw Object.assign(new Error(message), { status });
}
function fixture() {
  const session = { username: 'operator@pam', atlasOwner: true, active: true };
  const config = { protectedIds: [232], machineCreateEnabled: true, powerEnabled: true };
  const calls = [];
  const responses = {
    '/nodes': [
      { node: 'west', status: 'online', maxcpu: 32, maxmem: 256 * GiB },
      { node: 'east', status: 'online', maxcpu: '4', maxmem: 8 * GiB, mem: 7 * GiB },
    ],
    '/nodes/east/storage?enabled=1': [
      {
        storage: 'pool',
        content: 'images,rootdir',
        enabled: 1,
        active: 1,
        avail: 24 * GiB,
        total: 100 * GiB,
      },
      { storage: 'local', content: 'backup,iso,vztmpl', enabled: 1, active: 1 },
      { storage: 'offline', content: 'images,iso', active: 0, avail: 24 * GiB, total: 100 * GiB },
      {
        storage: 'remote',
        node: 'west',
        content: 'images,iso',
        active: 1,
        avail: 24 * GiB,
        total: 100 * GiB,
      },
    ],
    '/nodes/east/network?type=any_bridge': [
      { type: 'bridge', iface: 'vmbr2', active: 1, address: '192.0.2.1' },
      { type: 'eth', iface: 'eth0', active: 1 },
      { type: 'OVSBridge', iface: 'vmbr3', active: 0 },
      { type: 'bridge', iface: 'vmbr0', active: 1, node: 'west' },
    ],
    '/nodes/east/storage/local/content?content=iso': [
      { volid: vm.media, content: 'iso', size: GiB, notes: 'private' },
      { volid: 'local:iso/empty.iso', content: 'iso', size: 0 },
      { volid: 'local:iso/boot.iso,cache=directsync', content: 'iso', size: GiB },
      { volid: 'other:iso/other.iso', content: 'iso', size: GiB },
      { volid: 'local:iso/other.iso', content: 'vztmpl', size: GiB },
    ],
    '/nodes/east/storage/local/content?content=vztmpl': [{ volid: ct.media, content: 'vztmpl', size: GiB }],
    '/cluster/nextid': '241',
    '/cluster/nextid?vmid=241': 241,
    '/nodes/east/qemu': worker('qemu', 241),
    '/nodes/east/lxc': worker('lxc', 241),
  };
  const handle = createProvision({
    config,
    authority: { serviceIds: [233] },
    check,
    only: (obj, fields) => check(Object.keys(obj).every((key) => fields.includes(key))),
    guestPath: ({ node, type }, allowNode) => {
      check(allowNode && type === 'node' && typeof node === 'string' && /^\w+$/.test(node));
      return '/nodes/' + node;
    },
    isActive: (s) => s.active,
    async pve(url, user, body, method = 'GET') {
      calls.push({ url, user, body, method });
      assert.ok(Object.hasOwn(responses, url), 'Unexpected PVE request to ' + url);
      const value = responses[url];
      return typeof value === 'function' ? value() : value;
    },
  });
  const api = (action, body, s = session) => handle(s, '/api/provision/' + action, body);
  const submit = (body, s) => api('create', body, s);
  const writes = () => calls.filter((c) => c.method !== 'GET');
  return { api, submit, calls, writes, responses, config, session };
}

test('creation requires an enabled installation and an active owner session, including inventory and polling', async () => {
  for (const block of [
    (f) => {
      f.config.machineCreateEnabled = false;
    },
    (f) => {
      f.session.atlasOwner = false;
    },
    (f) => {
      f.session.active = false;
    },
  ]) {
    const f = fixture();
    block(f);
    const status = f.session.active ? 403 : 401;
    await assert.rejects(f.api('options', target), { status });
    await assert.rejects(f.submit(vm), { status });
    await assert.rejects(f.api('status', { node: 'east', upid: worker('qemu', 241) }), { status });
    assert.deepEqual(f.calls, []);
  }
});

test('options select an online node, exact disk type, active bridges and only local installation media', async () => {
  const f = fixture();
  const options = await f.api('options', target);
  assert.deepEqual(options, {
    ...target,
    nextId: 241,
    maxcpu: 4,
    maxmem: 8 * GiB,
    mem: 7 * GiB,
    storage: [{ storage: 'pool', avail: 24 * GiB, total: 100 * GiB }],
    bridges: ['vmbr2'],
    media: [{ volid: vm.media, size: GiB }],
    warnings: [],
  });
  f.responses['/nodes/east/storage?enabled=1'][0].content = 'images';
  f.responses['/cluster/nextid'] = 233;
  const container = await f.api('options', { ...target, type: 'lxc' });
  assert.equal(container.nextId, null);
  assert.equal(container.warnings.length, 1);
  assert.deepEqual(container.storage, []);
  assert.deepEqual(container.media, [{ volid: ct.media, size: GiB }]);
  assert.ok(
    f.calls.every((c) => c.user === f.session && c.method === 'GET' && !/west|offline|remote/.test(c.url)),
  );
});

test('missing optional permissions give actionable warnings without disclosing private details', async () => {
  const f = fixture();
  f.responses['/nodes/east/storage/local/content?content=iso'] = () => check(false, 403, 'private');
  f.responses['/nodes/east/network?type=any_bridge'] = () => check(false, 403, 'private');
  const options = await f.api('options', target);
  assert.deepEqual(options.media, []);
  assert.deepEqual(options.bridges, []);
  assert.equal(options.warnings.length, 2);
  assert.doesNotMatch(JSON.stringify(options), /private/);
  f.responses['/nodes/east/network?type=any_bridge'] = () => check(false, 401);
  await assert.rejects(f.api('options', target), { status: 401 });
});

test('Linux VMs use a VirtIO SCSI boot disk, installer CD and only the selected network', async () => {
  const f = fixture();
  const result = await f.submit({ ...vm, vlan: 15, start: true });
  assert.deepEqual(result, { ...target, vmid: 241, upid: worker('qemu', 241) });
  assert.deepEqual(f.writes(), [
    {
      url: '/nodes/east/qemu',
      method: 'POST',
      user: f.session,
      body: {
        vmid: 241,
        name: vm.name,
        cores: 2,
        memory: 2048,
        onboot: 1,
        start: 1,
        ostype: 'l26',
        scsihw: 'virtio-scsi-single',
        scsi0: 'pool:16',
        ide2: vm.media + ',media=cdrom',
        boot: 'order=scsi0;ide2',
        bios: 'seabios',
        net0: 'virtio,bridge=vmbr2,tag=15',
      },
    },
  ]);
});

test('Windows VMs use SATA and can request UEFI with TPM 2.0 and an emulated NIC', async () => {
  const f = fixture();
  f.session.username = 'root@pam';
  f.session.atlasOwner = false;
  await f.submit({ ...vm, os: 'windows', bios: 'ovmf', tpm: true, model: 'e1000' });
  assert.deepEqual(f.writes()[0].body, {
    vmid: 241,
    name: vm.name,
    cores: 2,
    memory: 2048,
    onboot: 1,
    start: 0,
    ostype: 'win11',
    bios: 'ovmf',
    machine: 'q35',
    cpu: 'x86-64-v2-AES',
    efidisk0: 'pool:1,efitype=4m,pre-enrolled-keys=1',
    tpmstate0: 'pool:1,version=v2.0',
    sata0: 'pool:16',
    ide2: vm.media + ',media=cdrom',
    boot: 'order=sata0;ide2',
    net0: 'e1000,bridge=vmbr2',
  });
});

test('containers are always unprivileged, accept DHCP or static IPv4 and never return passwords or IP data', async () => {
  for (const values of [
    { ip: 'dhcp', gateway: '' },
    { ip: '192.0.2.100/24', gateway: '192.0.2.1' },
    { ip: '192.0.2.100/24', gateway: '192.0.2.1', dns: '' },
    { ip: '192.0.2.100/24', gateway: '192.0.2.1', dns: '192.0.2.53' },
    { ip: '192.0.2.100/24', gateway: '', dns: '192.0.2.53' },
    { ip: '192.0.2.100/24', gateway: '192.0.2.1', dns: '192.0.2.1' },
    { ip: '192.0.2.100/26', gateway: '192.0.2.65', dns: '1.1.1.1' },
    { ip: '192.0.2.100/31', gateway: '', dns: '192.0.2.101' },
  ]) {
    const f = fixture();
    const result = await f.submit({ ...ct, ...values, start: true });
    assert.deepEqual(result, { node: 'east', type: 'lxc', vmid: 241, upid: worker('lxc', 241) });
    assert.deepEqual(f.writes(), [
      {
        url: '/nodes/east/lxc',
        method: 'POST',
        user: f.session,
        body: {
          vmid: 241,
          hostname: ct.name,
          cores: 2,
          memory: 2048,
          onboot: 1,
          start: 1,
          swap: 512,
          unprivileged: 1,
          rootfs: 'pool:16',
          ostemplate: ct.media,
          password: ct.password,
          features: 'nesting=1',
          ...(values.dns ? { nameserver: values.dns } : {}),
          net0:
            'name=eth0,type=veth,bridge=vmbr2,tag=20,ip=' +
            values.ip +
            (values.gateway ? ',gw=' + values.gateway : ''),
        },
      },
    ]);
    assert.ok(f.calls.every((c) => !/password|example|192\.0\.2/.test(c.url)));
  }
});

test('DNS is limited to one IPv4 resolver on a static container network', async () => {
  const f = fixture();
  const dns = '192.0.2.53';
  await assert.rejects(f.submit({ ...vm, dns }), { status: 400 });
  await assert.rejects(f.submit({ ...ct, dns }), { status: 400 });
  await assert.rejects(f.submit({ ...ct, bridge: '', vlan: null, ip: '', dns }), { status: 400 });
  for (const invalid of [
    null, 53, [dns], 'resolver.example', '::1', '192.0.2.256', '192.0.2.53/24',
    '192.0.2.53 192.0.2.54', '192.0.2.53,tag=50', '192.0.2.53\n',
    '0.0.0.0', '0.1.2.3', '127.0.0.53', '169.254.1.1', '224.0.0.1', '239.255.255.250',
    '240.0.0.1', '255.255.255.255', '192.0.2.100', '192.0.2.0', '192.0.2.255',
  ]) {
    await assert.rejects(f.submit({ ...ct, ip: '192.0.2.100/24', dns: invalid }), { status: 400 });
  }
  for (const dns of ['192.0.2.64', '192.0.2.127'])
    await assert.rejects(f.submit({ ...ct, ip: '192.0.2.100/26', dns }), { status: 400, message: /broadcast/ });
  assert.deepEqual(f.calls, []);
});

test('an isolated machine has no network device and never requires bridge enumeration', async () => {
  for (const b of [vm, { ...ct, nesting: false, ip: '' }]) {
    const f = fixture();
    await f.submit({ ...b, bridge: '', vlan: null });
    const form = f.writes()[0].body;
    assert.equal(form.net0, undefined);
    assert.equal(form.features, undefined);
    assert.equal(
      f.calls.some((c) => c.url.includes('/network')),
      false,
    );
  }
});

test('unknown fields, unsafe identifiers, malformed resources and mismatched confirmations fail before any calls', async () => {
  const f = fixture();
  for (const change of [
    { force: 1 },
    { restore: 1 },
    { hookscript: 'other' },
    { type: 'node' },
    { node: '../west' },
    { confirm: 'qemu:west:241' },
    { name: 'host,tag=other' },
    { name: '-web' },
    { name: 'a..b' },
    { vmid: 99, confirm: 'qemu:east:99' },
    { vmid: '241' },
    { cores: 0 },
    { memory: 255 },
    { disk: 0.5 },
    { storage: 'pool,cache=writeback' },
    { media: 'local:iso/../file.iso' },
    { media: vm.media + ',media=disk' },
    { media: ct.media },
    { bridge: 'vmbr2,tag=55' },
    { bridge: '', vlan: 1 },
    { vlan: 4095 },
    { vlan: '20' },
    { model: 'unknown' },
    { tpm: true },
    { start: 1 },
    { onboot: '1' },
    { os: 'unsupported' },
    { bios: 'other' },
  ])
    await assert.rejects(f.submit({ ...vm, ...change }), { status: 400 });
  for (const change of [
    { unprivileged: 0 },
    { features: 'mount=nfs' },
    { password: 'short' },
    { password: '        ' },
    { password: 'invalid\npassword' },
    { password: 'invalid\ud800password' },
    { password: 'x'.repeat(129) },
    { ip: '192.0.2.1/33' },
    { ip: '192.0.2.1/24,gw=x' },
    { ip: '999.0.0.1/24' },
    { gateway: '192.0.2.1' },
    { ip: '192.0.2.2/24', gateway: '192.0.2.1,tag=1' },
    { bridge: '', vlan: null },
    { nesting: 1 },
    { swap: -1 },
  ])
    await assert.rejects(f.submit({ ...ct, ...change }), { status: 400 });
  for (const vmid of [232, 233])
    await assert.rejects(f.submit({ ...vm, vmid, confirm: 'qemu:east:' + vmid }), { status: 403 });
  f.config.powerEnabled = false;
  await assert.rejects(f.submit({ ...vm, start: true }), { status: 403 });
  assert.deepEqual(f.calls, []);
});

test('submission rechecks online node, available media, network, CPU, memory and disk space including EFI and TPM', async () => {
  const f = fixture();
  await f.api('options', target);
  for (const [change, status] of [
    [{ bridge: 'vmbr0' }, 409],
    [{ media: 'local:iso/removed.iso' }, 409],
    [{ storage: 'remote' }, 409],
    [{ cores: 5 }, 400],
    [{ memory: 8193 }, 400],
    [{ disk: 25 }, 409],
    [{ disk: 24, bios: 'ovmf' }, 409],
    [{ disk: 24, bios: 'ovmf', tpm: true }, 409],
  ])
    await assert.rejects(f.submit({ ...vm, ...change }), { status });
  f.responses['/nodes'][1].status = 'offline';
  await assert.rejects(f.submit(vm), { status: 409 });
  await assert.rejects(f.api('options', target), { status: 409 });
  await assert.rejects(f.submit({ ...vm, node: 'gone', confirm: 'qemu:gone:241' }), { status: 409 });
  assert.deepEqual(f.writes(), []);
});

test('cluster ID errors and session expiration during preflight fail closed', async () => {
  const f = fixture();
  for (const response of [() => check(false, 400), 234, null]) {
    f.responses['/cluster/nextid?vmid=241'] = response;
    await assert.rejects(f.submit(vm), { status: 409 });
  }
  f.responses['/cluster/nextid?vmid=241'] = () => {
    f.session.active = false;
    return 241;
  };
  await assert.rejects(f.submit(vm), { status: 401 });
  assert.deepEqual(f.writes(), []);
});

test('simultaneous requests for one ID cannot both reach PVE and rejected submissions release their slot', async () => {
  const f = fixture();
  f.responses['/nodes/east/qemu'] = () => check(false, 403, 'Proxmox denied access.');
  const first = f.submit(vm);
  await Promise.all([
    assert.rejects(f.submit(ct, { ...f.session }), { status: 409 }),
    assert.rejects(first, { status: 403 }),
  ]);
  assert.equal(f.writes().length, 1);
  await f.submit(ct);
  assert.equal(f.writes().length, 2);
});

test('missing or unexpected worker IDs never prompt another write or grant task access', async () => {
  for (const upid of [
    null,
    worker('lxc', 241),
    worker('qemu', 242),
    worker('qemu', 241).replace('east', 'west'),
    'invalid',
  ]) {
    const f = fixture();
    f.responses['/nodes/east/qemu'] = upid;
    await assert.rejects(f.submit(vm), { status: 502, message: /before retrying/ });
    await assert.rejects(f.api('status', { node: 'east', upid }), { status: 403 });
    assert.equal(f.writes().length, 1);
  }
});

test('status belongs to the submitting session, node and task and does not echo task details', async () => {
  const f = fixture();
  const { node, upid } = await f.submit(ct);
  const url = '/nodes/east/tasks/' + encodeURIComponent(upid) + '/status';
  const before = f.calls.length;
  await assert.rejects(f.api('status', { node, upid }, { ...f.session }), { status: 403 });
  await assert.rejects(f.api('status', { node: 'west', upid }), { status: 403 });
  await assert.rejects(f.api('status', { node, upid: '../other' }), { status: 403 });
  assert.equal(f.calls.length, before);
  for (const [raw, result] of [
    [{ status: 'running', info: 'private' }, { status: 'running' }],
    [
      { status: 'stopped', exitstatus: 'OK' },
      { status: 'stopped', exitstatus: 'OK' },
    ],
    [
      { status: 'stopped', exitstatus: 'private error ' + ct.password },
      { status: 'stopped', exitstatus: 'Failed' },
    ],
  ]) {
    f.responses[url] = raw;
    assert.deepEqual(await f.api('status', { node, upid }), result);
  }
  f.responses[url] = { status: 'unknown' };
  await assert.rejects(f.api('status', { node, upid }), { status: 502 });
});

test('the status list per session is bounded', async () => {
  const f = fixture();
  const { node, upid } = await f.submit(vm);
  for (let id = 242; id <= 265; id++) {
    f.responses['/cluster/nextid?vmid=' + id] = id;
    f.responses['/nodes/east/qemu'] = worker('qemu', id);
    await f.submit({ ...vm, vmid: id, confirm: 'qemu:east:' + id });
  }
  await assert.rejects(f.api('status', { node, upid }), { status: 403 });
});
