import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createOperations, volumeCommand } from '../src/operations.mjs';

const GiB = 2 ** 30;
const node = 'beta',
  storage = 'local',
  base = '/nodes/' + node;
const review = { node, storage, view: 'capacity' };
const apply = (token, amount = 2) => ({
  node,
  storage,
  view: 'grow',
  token,
  amount,
  confirmation: 'GROW ' + node + '/' + storage + ' +' + amount + ' GiB',
});
const access = (ok, status = 400, message) => {
  if (!ok) throw Object.assign(new Error(message), { status });
};

function make() {
  const session = { active: true, username: 'root@pam' };
  const f = {
    session,
    config: { growEnabled: true },
    requests: [],
    probes: [],
    routes: {
      ['/storage/' + storage]: {
        path: '/var/lib/vz',
        type: 'dir',
        shared: 0,
        digest: 'b'.repeat(40),
        nodes: node,
      },
      [base + '/storage/' + storage + '/status']: { active: 1, enabled: 1, type: 'dir' },
    },
    info: {
      ok: true,
      device: '/dev/lab/root',
      mount: '/',
      size: 40 * GiB,
      total: 39 * GiB,
      limit: 5,
      available: 6 * GiB,
      used: 33 * GiB,
      free: 13 * GiB,
      identity: 'f'.repeat(64),
      sensitive: 'secret',
    },
  };
  const api = createOperations({
    config: f.config,
    check: access,
    isActive: (s) => s.active,
    only: (obj, keys) => access(Object.keys(obj).every((k) => keys.includes(k))),
    guestPath: (g, allow) => {
      access(allow && g.type === 'node' && /^[a-z]+$/.test(g.node));
      return '/nodes/' + g.node;
    },
    async pve(url, s, ...args) {
      f.requests.push(url);
      assert.equal(args.length, 0);
      if (f.expire) s.active = false;
      const value = f.routes[url];
      if (value instanceof Error) throw value;
      if (!value) throw Error('Missing test endpoint ' + url);
      return value;
    },
    files: {
      async nodeAccess(account, which) {
        f.probes.push([account, which]);
        return { connected: false };
      },
      async runStorageProbe(s, which, command) {
        assert.equal(which, node);
        const payload = JSON.parse(Buffer.from(command.split(' ').at(-1), 'base64'));
        f.probes.push(payload);
        if (f.gate) await f.gate;
        if (f.afterProbe) s.active = false;
        return payload.change ? { ...f.info, size: 42 * GiB, total: 41 * GiB, ...f.post } : f.info;
      },
    },
  });
  f.call = (data, user = session) => api(user, data);
  return f;
}

test('operations reject unavailable sessions, unsolicited keys and unsupported sources before any reads', async () => {
  const f = make();
  await assert.rejects(f.call(review, { active: false, username: 'root@pam' }), { status: 401 });
  await assert.rejects(f.call(review, { active: true, username: 'auditor@pve' }), { status: 403 });
  for (const req of [
    { node, view: 'constructor' },
    { node, view: '__proto__' },
    { node, view: 'network', path: '/etc' },
    { ...review, node: '../alpha' },
    { ...review, storage: '../alpha' },
    { ...review, amount: 1 },
    { ...review, storage: '/dev/sdc' },
  ])
    await assert.rejects(f.call(req), { status: 400 });
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.probes, []);
});

test('access reports only accept the signed-in host user and one validated node, never credentials', async () => {
  const f = make();
  const query = { view: 'access', node };
  const operator = { username: 'helper@pam', active: true, hostAccess: true };
  await assert.rejects(f.call(query, { ...operator, hostAccess: false }), { status: 403 });
  await assert.rejects(f.call(query, { ...operator, active: false }), { status: 401 });
  await assert.rejects(f.call({ ...query, password: 'ignored' }, operator), { status: 400 });
  await assert.rejects(f.call({ ...query, node: '../other' }, operator), { status: 400 });
  assert.deepEqual(await f.call(query, operator), { connected: false });
  assert.deepEqual(f.probes, [[operator, node]]);
  assert.deepEqual(f.requests, []);
});

test('node status exposes only documented metrics and three load averages', async () => {
  const f = make(),
    privateData = { private: 'secret' };
  f.routes[base + '/status'] = {
    cpu: 0.41,
    cpuinfo: { cores: 8, model: 'lab', ...privateData },
    loadavg: ['0.02', '1', '3', '4'],
    rootfs: { total: 1040, avail: 600, ...privateData },
    memory: { used: 420 },
    swap: { free: 12 },
    ...privateData,
  };
  assert.deepEqual(await f.call({ node, view: 'status' }), {
    cpu: 0.41,
    cpuinfo: { cores: 8, model: 'lab' },
    loadavg: [0.02, 1, 3],
    rootfs: { total: 1040, avail: 600 },
    memory: { used: 420 },
    swap: { free: 12 },
  });
  f.expire = true;
  await assert.rejects(f.call({ node, view: 'status' }), { status: 401 });
});

test('cluster views preserve partial reads, filter sensitive keys, select the requested node and propagate session loss', async () => {
  const f = make();
  const denied = Object.assign(Error('secret'), { status: 403 });
  const row = { secret: 'private', password: 'private' };
  Object.assign(f.routes, {
    '/cluster/status': [
      { name: 'cluster', quorate: 1, ...row },
      { name: node, online: true, ...row },
    ],
    '/cluster/ha/resources': denied,
    '/cluster/replication': [],
    [base + '/network']: [{ iface: 'vmbr0', active: 1, comments: 'x'.repeat(600), ...row }],
    [base + '/services']: [{ service: 'pveproxy', state: 'running', ...row }],
    '/cluster/firewall/options': { enable: 1, policy_in: 'DROP', ...row },
    '/cluster/firewall/rules': [{ type: 'in', proto: 'tcp', action: 'ACCEPT', ...row }],
    [base + '/firewall/options']: denied,
    [base + '/firewall/rules']: [],
  });
  const call = (view) => f.call({ view, node });
  assert.deepEqual(await call('cluster'), {
    membership: [
      { name: 'cluster', quorate: 1 },
      { name: node, online: true },
    ],
    ha: null,
    replication: [],
  });
  assert.deepEqual(await call('network'), { links: [{ iface: 'vmbr0', active: 1, comments: 'x'.repeat(512) }] });
  assert.deepEqual(await call('system'), { units: [{ service: 'pveproxy', state: 'running' }] });
  assert.deepEqual(await call('firewall'), {
    cluster: [{ enable: 1, policy_in: 'DROP' }],
    host: null,
    clusterRules: [{ type: 'in', proto: 'tcp', action: 'ACCEPT' }],
    nodeRules: [],
  });
  f.routes['/cluster/replication'] = Object.assign(Error(), { status: 401 });
  await assert.rejects(call('cluster'), { status: 401 });
  f.expire = true;
  await assert.rejects(call('network'), { status: 401 });
  assert.deepEqual(f.probes, []);
});

test('growth is opt-in, session-scoped, single-use, exact, and restricted to reviewed capacity', async () => {
  const f = make();
  const info = await f.call(review);
  const { token } = info;
  assert.equal(info.applied, false);
  assert.equal(info.identity, undefined);
  assert.equal(info.sensitive, undefined);
  assert.deepEqual(f.probes, [{ path: '/var/lib/vz', expectedMount: null, change: null }]);
  f.config.growEnabled = false;
  await assert.rejects(f.call(apply(token)), { status: 403 });
  f.config.growEnabled = true;
  for (const invalid of [
    ...[0, -1, 1.3, '1', 1025].map((amount) => apply(token, amount)),
    { ...apply(token), confirmation: 'GROW beta/local +1 GiB' },
  ])
    await assert.rejects(f.call(invalid), { status: 403 });
  for (const invalid of [
    apply('wrong'),
    apply(token, 6),
    { ...apply(token), node: 'other', confirmation: 'GROW other/local +2 GiB' },
  ])
    await assert.rejects(f.call(invalid), { status: 409 });
  await assert.rejects(f.call(apply(token), { ...f.session }), { status: 409 });
  const result = await f.call(apply(token));
  assert.equal(result.applied, true);
  assert.equal(result.size, 42 * GiB);
  assert.equal(result.total, 41 * GiB);
  assert.equal(f.probes.length, 2);
  assert.deepEqual(f.probes[1], {
    path: '/var/lib/vz',
    expectedMount: null,
    change: { identity: f.info.identity, amount: 2 },
  });
  await assert.rejects(f.call(apply(token)), { status: 409 });
  await assert.rejects(f.call(apply(result.token)), { status: 409 });
});

test('read-only validation blocks shared, disabled, unexpected paths, incompatible and changed storage', async () => {
  for (const change of [
    { type: 'nfs' },
    { nodes: 'alpha,other' },
    { digest: null },
    { digest: '' },
    { type: 'lvmthin' },
    { shared: 1 },
    { disable: 1 },
    { path: '../bad' },
    { path: '/bad/../name' },
    { path: '/path space' },
  ]) {
    const f = make();
    Object.assign(f.routes['/storage/local'], change);
    await assert.rejects(f.call(review), { status: 409 });
    assert.equal(f.probes.length, 0);
  }
  for (const change of [{ path: '/new/path' }, { digest: 'c'.repeat(40) }]) {
    const f = make(),
      { token } = await f.call(review);
    Object.assign(f.routes['/storage/local'], change);
    await assert.rejects(f.call(apply(token)), { status: 409 });
    assert.equal(f.probes.length, 1);
  }
  for (const change of [{ total: 39 * GiB }, { size: 41 * GiB }, { ok: false }]) {
    const f = make(),
      { token } = await f.call(review);
    f.post = change;
    await assert.rejects(f.call(apply(token)), { status: 409 });
    await assert.rejects(f.call(apply(token)), { status: 409 });
  }
  const f = make();
  f.afterProbe = true;
  await assert.rejects(f.call(review), { status: 401 });
});

test('capacity rechecks active storage and honors configured mount expectations', async () => {
  for (const data of [{ active: 0 }, { active: '0' }, { enabled: 0 }, { enabled: '0' }]) {
    const f = make();
    Object.assign(f.routes[base + '/storage/' + storage + '/status'], data);
    await assert.rejects(f.call(review), { status: 409 });
    assert.equal(f.probes.length, 0);
  }
  for (const [setting, expected] of [
    [1, '/var/lib/vz'],
    ['yes', '/var/lib/vz'],
    ['/var/lib', '/var/lib'],
    ['0', null],
    [false, null],
  ]) {
    const f = make();
    Object.assign(f.routes['/storage/local'], { nodes: 'alpha,beta', is_mountpoint: setting });
    const { token } = await f.call(review);
    await f.call(apply(token));
    assert.deepEqual(
      f.probes.map((p) => p.expectedMount),
      [expected, expected],
    );
  }
});

test('only one growth request can be active per node', async () => {
  const f = make(),
    user2 = { ...f.session };
  const a = await f.call(review),
    b = await f.call(review, user2);
  const lock = Promise.withResolvers();
  f.gate = lock.promise;
  const first = f.call(apply(a.token));
  await new Promise((r) => setImmediate(r));
  try {
    await assert.rejects(f.call(apply(b.token), user2), { status: 409 });
  } finally {
    lock.resolve();
  }
  assert.equal((await first).applied, true);
  assert.equal(f.probes.length, 3);
});

// Run the embedded probe with a synthetic filesystem and process recorder.
// Audit hooks prohibit real files, subprocesses and sockets even if the probe changes.
const harness = String.raw`
import base64, contextlib, fcntl, hashlib, io, json, os, re, subprocess, sys, types
data=json.load(sys.stdin)
G=1024**3
state=dict(size=40*G,free=13*G,total=39*G)
runs=[]
def audit(event,args):
    if event=='open' or event.startswith(('os.','socket.','subprocess.')):
        raise RuntimeError('unexpected system access')
sys.addaudithook(audit)
def fake_read(cmd,**kw):
    if cmd[0]=='/usr/bin/findmnt':
        return json.dumps(dict(filesystems=[dict(source='/dev/dm-0',target='/',fstype='ext4',options='rw,relatime',**{})|data.get('mount',{})])).encode()
    assert cmd[0]=='/usr/sbin/lvs'
    record=dict(lv_path='/dev/lab/root',lv_uuid='demo',lv_attr='-wi-ao----',lv_size=str(state['size']),vg_free=str(state['free']),segtype='linear',vg_extent_size=str(4*1024**2))
    return json.dumps(dict(report=[dict(lv=[record|data.get('lvm',{})])])).encode()
def fake_run(cmd,**kw):
    runs.append(cmd)
    state.update(size=42*G,free=11*G,total=41*G)
def fake_stat(path):
    return types.SimpleNamespace(f_blocks=state['total']//4096,f_frsize=4096,f_bavail=4096,f_bfree=4096)
subprocess.check_output=fake_read
subprocess.run=fake_run
os.statvfs=fake_stat
os.path.realpath=lambda path:path
os.path.isdir=lambda path:True
os.path.samefile=lambda a,b:True
os.open=lambda *a,**kw:999
fcntl.flock=lambda *a,**kw:None
sys.argv=['test',data['payload']]
out=io.StringIO()
try:
    with contextlib.redirect_stdout(out): exec(data['code'],{})
    print(json.dumps(dict(runs=runs,result=json.loads(out.getvalue()))))
except ValueError:
    print(json.dumps(dict(runs=runs,rejected=True)))
`;
function simulate(change = null, overrides = {}) {
  const command = volumeCommand('/var/lib/vz', change, overrides.expectedMount);
  const [_, code, payload] = command.match(/^\/usr\/bin\/python3 -I -B -c '([^']+)' ([A-Za-z0-9+/=]+)$/);
  const proc = spawnSync('python3', ['-I', '-B', '-c', harness], {
    input: JSON.stringify({ code, payload, ...overrides }),
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.equal(proc.status, 0, proc.stderr);
  return JSON.parse(proc.stdout);
}
test('synthetic LVM probe preserves 8 GiB, rejects device drift or incompatible layout and always expands by absolute size', () => {
  const preview = simulate();
  assert.deepEqual(preview.runs, []);
  assert.equal(preview.result.limit, 5);
  const growth = { identity: preview.result.identity, amount: 2 };
  for (const changed of [
    { mount: { options: 'ro' } },
    { expectedMount: '/var/lib/vz' },
    { mount: { fstype: 'zfs' } },
    { lvm: { lv_attr: 'twi-a-tz--' } },
    { lvm: { segtype: 'thin' } },
    { lvm: { lv_uuid: 'replacement' } },
    { lvm: { vg_free: String(12 * GiB) } },
    { lvm: { lv_size: String(42 * GiB) } },
  ])
    assert.deepEqual(simulate(growth, changed), { rejected: true, runs: [] });
  for (const amount of [false, 0, -2, 6])
    assert.deepEqual(simulate({ ...growth, amount }), { rejected: true, runs: [] });
  const result = simulate(growth, { expectedMount: '/' });
  assert.equal(result.result.size, 42 * GiB);
  assert.equal(result.result.total, 41 * GiB);
  assert.deepEqual(result.runs, [
    ['/usr/sbin/lvextend', '--resizefs', '--yes', '--size', String(42 * GiB) + 'B', '/dev/lab/root'],
  ]);
});

test('restart review projects only membership and active job details under owner permissions', async () => {
  const f = make();
  const query = { node, view: 'restart' };
  await assert.rejects(f.call(query), { status: 403 });
  f.config.nodeRestartEnabled = true;
  await assert.rejects(f.call(query, { active: true, username: 'admin@pam', hostAccess: true }), { status: 403 });
  await assert.rejects(f.call({ ...query, command: 'reboot' }), { status: 400 });
  assert.deepEqual(f.requests, []);
  const active = base + '/tasks?source=active&limit=100';
  f.routes['/cluster/status'] = [{ type: 'cluster', nodes: 2, quorate: 1, ip: 'private' }];
  f.routes[active] = [{ type: 'vzdump', id: '104', upid: 'private', user: 'private' }];
  assert.deepEqual(await f.call(query), {
    membership: [{ type: 'cluster', nodes: 2, quorate: 1 }],
    tasks: [{ type: 'vzdump', id: '104' }],
  });
  f.routes[active] = Object.assign(new Error('denied'), { status: 403 });
  assert.equal((await f.call(query)).tasks, null);
  f.routes[active].status = 401;
  await assert.rejects(f.call(query), { status: 401 });
  assert.deepEqual(f.probes, []);
});
