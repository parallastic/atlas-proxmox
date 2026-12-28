import test from 'node:test';
import assert from 'node:assert/strict';
import { createHealth } from '../src/health.mjs';
import { showReport } from '../public/health.js';

const machineList = '/cluster/resources?type=vm';
const base = '/nodes/lab';
const tasks = base + '/tasks?errors=1&limit=100';
const journal = base + '/journal?lastentries=200&priority=4&structured=1';
const host = { node: 'lab' };
const ct = { ...host, type: 'lxc', vmid: 101 };
const vm = { ...host, type: 'qemu', vmid: 102 };
const inventory = [
  { ...vm, status: 'stopped', name: 'desktop', info: 'private' },
  { ...ct, status: 'running', name: 'web', extra: 'private' },
  { ...ct, vmid: 103, node: 'other' },
  { ...vm, vmid: 104, template: 1 },
  { ...ct, vmid: 'invalid' },
];
const start = 1700000000;
const failure = (status) => Object.assign(new Error('private error'), { status });
function check(condition, status = 400, message = 'Invalid request') {
  if (!condition) throw Object.assign(new Error(message), { status });
}
function guestPath({ node, type, vmid }, allowNode = false) {
  check(typeof node === 'string' && /^[\w][\w.-]{0,252}$/.test(node) && !node.includes('..'));
  if (allowNode && type === 'node') {
    check(vmid === undefined);
    return '/nodes/' + node;
  }
  check(
    ['lxc', 'qemu'].includes(type) && ['string', 'number'].includes(typeof vmid) && /^[1-9]\d{2,8}$/.test(vmid),
  );
  return '/nodes/' + node + '/' + type + '/' + vmid;
}

function fixture(t, overrides = {}, flags = {}) {
  const session = { username: 'root@pam', active: true };
  const calls = [],
    lxcCalls = [],
    unexpected = [];
  const replies = {
    [machineList]: inventory,
    [base + '/status']: {
      rootfs: { total: 1e9, used: 600000000, avail: 350000000, extra: 'private' },
      ticket: 'private',
    },
    [base + '/storage']: [],
    ['/cluster/backup']: [],
    [base + '/qemu/102/config']: {
      agent: 'type=virtio,enabled=1',
      vga: 'std,clipboard=vnc',
      serial0: 'socket',
      ide2: 'file=none,media=cdrom',
      cipassword: 'private',
      sshkeys: 'private',
      args: 'private',
    },
    [base + '/lxc/101/config']: { onboot: 1, startup: 'order=1,up=6,down=30', description: 'private' },
    [tasks]: [],
    [journal]: [],
    [tasks + '&vmid=101']: [],
    [tasks + '&vmid=102']: [],
    ...overrides,
  };
  t.after(() => assert.deepEqual(unexpected, []));
  const files = {
    hasDirectTarget: (id) => id === 102,
    async containerErrors(s, node, id) {
      assert.equal(s, session);
      lxcCalls.push({ node, id });
      return [];
    },
  };
  const health = createHealth({
    check,
    guestPath,
    files,
    config: { protectedIds: [102], ...flags },
    isActive: (current) => current === session && session.active,
    only: (obj, allowed) => check(Object.keys(obj).every((k) => allowed.includes(k))),
    async pve(path, current, ...args) {
      calls.push(path);
      if (current !== session || args.length || !Object.hasOwn(replies, path)) {
        unexpected.push(path);
        throw failure(500);
      }
      const answer = replies[path];
      if (answer instanceof Error) throw answer;
      return typeof answer === 'function' ? await answer() : answer;
    },
  });
  return {
    session,
    calls,
    lxcCalls,
    files,
    replies,
    record: health.record,
    run: (action, body = host) => health.handle(session, action, body),
  };
}

test('health reports reject signed-out users, non-root accounts and invalid scopes before querying PVE', async (t) => {
  const { run, session, calls } = fixture(t);
  for (const action of ['health', 'startup', 'interfaces', 'errors']) {
    session.active = false;
    await assert.rejects(run(action), { status: 401 });
    session.active = true;
    session.username = 'reader@pve';
    await assert.rejects(run(action), { status: 403 });
    session.username = 'root@pam';
    await assert.rejects(run(action, { ...host, command: 'other' }), { status: 400 });
    await assert.rejects(run(action, { node: '../other' }), { status: 400 });
  }
  for (const body of [
    { ...ct, vmid: 1 },
    { ...vm, type: 'node' },
    { ...ct, vmid: '101&other' },
    { ...host, vmid: 101 },
    { ...host, type: 'lxc' },
  ]) {
    await assert.rejects(run('interfaces', body), { status: 400 });
    await assert.rejects(run('errors', body), { status: 400 });
  }
  await assert.rejects(run('startup', ct), { status: 400 });
  await assert.rejects(run('health', vm), { status: 400 });
  await assert.rejects(run('unknown'), { status: 404 });
  assert.deepEqual(calls, []);
});

test('in-flight reports coalesce only in the same scope, stop on logout and release the slot on failure', async (t) => {
  const pending = Promise.withResolvers();
  const { run, replies, calls, session } = fixture(t, { [machineList]: pending.promise });
  const first = run('startup'),
    second = run('startup');
  await assert.rejects(run('startup', { node: 'other' }), { status: 429 });
  assert.deepEqual(calls, [machineList]);
  session.active = false;
  pending.resolve(inventory);
  await Promise.all([first, second].map((p) => assert.rejects(p, { status: 401 })));
  assert.deepEqual(calls, [machineList]);
  session.active = true;
  replies[machineList] = failure(401);
  await assert.rejects(run('startup'), { status: 401 });
  replies[machineList] = [];
  assert.deepEqual(await run('startup'), { machines: [] });
});

test('backup coverage selects the newest matching type across PVE and PBS and signals incomplete scans', async (t) => {
  const { run, calls } = fixture(t, {
    [base + '/storage']: [
      { storage: 'local', active: 1, content: 'iso,backup' },
      { storage: 'pbs', active: 1, enabled: 1, content: 'backup' },
      { storage: 'busy', active: 1, content: 'backup' },
      { storage: 'disabled', enabled: 0, active: 1, content: 'backup' },
      { storage: 'offline', active: 0, content: 'backup' },
      { storage: 'other', active: 1, content: 'rootdir' },
      { storage: '../hidden', active: 1, content: 'backup' },
    ],
    [base + '/storage/busy/content?content=backup']: failure(403),
    [base + '/storage/local/content?content=backup']: [
      { volid: 'local:backup/vzdump-lxc-101-2023.tar.zst', ctime: start, size: 42, notes: 'private' },
      { volid: 'local:backup/vzdump-qemu-101-2025.vma.zst', ctime: start + 200, size: 500 },
      { volid: 'local:backup/vzdump-qemu-102-2025.vma.zst', ctime: start - 5, size: 9 },
      { content: 'iso', vmid: 102, ctime: start + 300, size: 25 },
    ],
    [base + '/storage/pbs/content?content=backup']: [
      { volid: 'pbs:backup/ct/101/2024', ctime: (start + 10) * 1000, size: 22 },
      { volid: 'pbs:backup/vm/102/2024', ctime: (start + 8) * 1e6, size: 88 },
      { volid: 'pbs:backup/ct/101/2025', ctime: start + 1, size: 4 },
    ],
    ['/cluster/backup']: [
      {
        node: 'lab',
        storage: 'pbs',
        all: 1,
        exclude: '103',
        schedule: 'daily',
        'next-run': (start + 60) * 1000,
        password: 'private',
      },
      { node: 'all', storage: 'local', pool: 'web', enabled: 0, schedule: 'monthly', mail: 'private' },
      { node: 'other', storage: 'private', enabled: 1, all: 1 },
    ],
  });
  const result = await run('health');
  assert.equal(result.partial, true);
  assert.deepEqual(result.names, ['local', 'pbs']);
  assert.deepEqual(result.root, { total: 1e9, used: 600000000, avail: 350000000 });
  assert.deepEqual(
    result.machines.map((m) => m.vmid),
    [101, 102],
  );
  assert.deepEqual(
    result.machines.map((m) => m.backup),
    [
      { time: start + 10, size: 22, store: 'pbs' },
      { time: start + 8, size: 88, store: 'pbs' },
    ],
  );
  assert.deepEqual(result.machines[1].access, {
    agent: true,
    clipboard: true,
    serial: true,
    direct: true,
    protected: true,
    emptyDrive: true,
  });
  assert.deepEqual(result.schedules, [
    { storage: 'pbs', schedule: 'daily', enabled: true, scope: 'All machines except 103', next: start + 60 },
    { storage: 'local', schedule: 'monthly', enabled: false, scope: 'Pool web', next: null },
  ]);
  assert.ok(!calls.some((p) => p.includes('/lxc/')));
  assert.doesNotMatch(JSON.stringify(result), /private/);
});

test('missing and contradictory backups never become successful coverage', async (t) => {
  const path = base + '/storage/local/content?content=backup';
  const { run, replies } = fixture(t, {
    [base + '/storage']: [{ storage: 'local', active: 1, content: 'backup' }],
    [path]: [],
    [base + '/status']: failure(403),
    ['/cluster/backup']: failure(404),
    [base + '/qemu/102/config']: failure(403),
  });
  const empty = await run('health');
  assert.equal(empty.partial, false);
  assert.equal(empty.root, null);
  assert.equal(empty.schedules, null);
  assert.equal(empty.machines[1].access, undefined);
  assert.ok(empty.machines.every((m) => m.backup === null));
  replies[path] = [
    { volid: 'local:backup/vzdump-qemu-999-bad.vma', vmid: 102, ctime: start + 1, size: 5 },
    { volid: 'local:backup/vzdump-lxc-101-future.tar.zst', ctime: Date.now() / 1000 + 3600 },
    { volid: 'local:unparseable', ctime: start },
  ];
  const unknown = await run('health');
  assert.ok(unknown.machines.every((m) => m.backup === null));
  assert.equal(unknown.partial, true);
  replies[path] = failure(401);
  await assert.rejects(run('health'), { status: 401 });
  replies[base + '/storage'] = failure(403);
  assert.equal((await run('health')).partial, true);
});

test('startup returns only valid machine metadata and parsed boot fields', async (t) => {
  const { run, replies } = fixture(t, {
    [base + '/qemu/102/config']: { onboot: 0, startup: 'order=2,up=5,up=10', cipassword: 'private' },
  });
  assert.deepEqual(await run('startup'), {
    machines: [
      {
        type: 'lxc',
        vmid: 101,
        name: 'web',
        status: 'running',
        boot: { on: true, parsed: { startupOrder: 1, startupDelay: 6, shutdownTimeout: 30 } },
      },
      { type: 'qemu', vmid: 102, name: 'desktop', status: 'stopped', boot: { on: false, parsed: null } },
    ],
  });
  replies[base + '/lxc/101/config'] = failure(403);
  replies[base + '/qemu/102/config'] = { template: 1, onboot: 1 };
  const result = await run('startup');
  assert.ok(result.machines.every((m) => m.boot === undefined));
});

test('network responses normalize addresses, omit invalid links, deduplicate and cap results', async (t) => {
  const lxc = base + '/lxc/101/interfaces',
    qemu = base + '/qemu/102/agent/network-get-interfaces';
  const { run, replies } = fixture(t, {
    [lxc]: [
      { name: 'lo', inet: '127.0.0.1/8', inet6: '::1/128' },
      { name: 'eth0', inet: '10.0.0.5/24', inet6: '2001:db8::7/64', hwaddr: 'private' },
      { name: 'bridge', inet: '10.0.0.5/24', inet6: 'fe80::abc/64' },
      { name: 'invalid', inet: 'not-an-ip', inet6: '::' },
      { name: 'link', inet: '169.254.10.1/16' },
    ],
    [qemu]: {
      result: [
        {
          name: 'ens18',
          'ip-addresses': [
            { 'ip-address': '10.0.0.7', prefix: 24, secret: 'private' },
            { 'ip-address': '0.0.0.0' },
            { 'ip-address': 'fe80::1' },
            { 'ip-address': 'invalid' },
          ],
        },
      ],
    },
  });
  assert.deepEqual(await run('interfaces', ct), {
    addresses: [
      { name: 'eth0', ip: '10.0.0.5' },
      { name: 'eth0', ip: '2001:db8::7' },
    ],
  });
  assert.deepEqual(await run('interfaces', vm), { addresses: [{ name: 'ens18', ip: '10.0.0.7' }] });
  replies[lxc] = Array.from({ length: 50 }, (_, n) => ({ name: 'eth0', inet: '10.0.0.' + (n + 1) }));
  assert.equal((await run('interfaces', ct)).addresses.length, 32);
  replies[qemu] = failure(403);
  await assert.rejects(run('interfaces', vm), (e) => e.status === 502 && !e.message.includes('private'));
  replies[qemu] = failure(401);
  await assert.rejects(run('interfaces', vm), { status: 401 });
});

const task = {
  ...host,
  id: '101',
  type: 'vzdump',
  user: 'backup@pve',
  upid: 'UPID:lab:example',
  status: 'failed',
  starttime: start,
  endtime: start + 10,
};
test('host logging reduces tasks and structured journal fields without forwarding credentials', async (t) => {
  const secrets = [
    'Authorization: Bearer private-secret',
    'Authorization: Basic private-secret',
    'PVEAuthCookie=private-secret',
    'PVEAPIToken=private-secret',
    'password="two private words"',
    '{"password":"private-secret"}',
    'api_key: private-secret',
    'https://someone:private-secret@example.test/path',
    'PVEVNC:private-secret',
  ];
  const { run, record, replies } = fixture(t, {
    [tasks]: [
      { ...task, details: 'private' },
      { ...task, node: 'elsewhere', status: 'private' },
      { ...task, status: 'OK' },
      { ...task, starttime: null },
      { ...task, status: 'authorization: Bearer private-secret' },
    ],
    [journal]: [
      { t: start * 1e6, p: 4, id: 'systemd', msg: 'warning', ticket: 'private' },
      { t: (start + 1) * 1000, p: 3, id: 'kernel', msg: 'bad\u202eentry\u0007' },
      { t: start, p: 5, id: 'systemd', msg: 'private' },
      { p: 0, id: 'missing time', msg: 'private' },
      ...secrets.map((msg) => ({ t: start, p: 3, id: 'service', msg })),
    ],
  });
  for (const path of ['/api/login', '/api/private', '/api/sftp/list?path=private', '/api/sftp/list/secret'])
    record(path, 500);
  record('/api/services', 200);
  record('/api/services', 401);
  record('/api/services', 502);
  record('/api/services', 502);
  const report = await run('errors');
  assert.deepEqual(report.tasks[0], task);
  assert.equal(report.tasks.length, 2);
  assert.deepEqual(report.journal.slice(0, 2), [
    { time: start, warning: true, source: 'systemd', message: 'warning' },
    { time: start + 1, warning: false, source: 'kernel', message: 'badentry' },
  ]);
  assert.equal(report.journal.length, 2 + secrets.length);
  for (const row of report.journal.slice(2)) assert.match(row.message, /\[redacted\]/);
  assert.equal(report.atlas.length, 1);
  assert.deepEqual(report.atlas[0], {
    operation: '/api/services',
    status: 502,
    count: 2,
    time: report.atlas[0].time,
  });
  assert.doesNotMatch(JSON.stringify(report), /private/);
  report.atlas[0].count = 1000;
  replies[journal] = ['unstructured private output'];
  replies[tasks] = failure(403);
  const unavailable = await run('errors');
  assert.equal(unavailable.journal, null);
  assert.equal(unavailable.tasks, null);
  assert.equal(unavailable.atlas[0].count, 2);
  for (let n = 0; n < 130; n++) record('/api/health', n % 2 ? 502 : 503);
  assert.equal((await run('errors')).atlas.length, 100);
});

test('machine logs verify current node and type, isolate task IDs and only read running LXC journals', async (t) => {
  const { run, replies, calls, lxcCalls, record, files } = fixture(t, {
    [tasks + '&vmid=101']: [task, { ...task, id: '202' }, { ...task, node: 'other' }, { ...task, status: 'OK' }],
    [tasks + '&vmid=102']: [{ ...task, id: '102' }, task],
  });
  record('/api/health', 503);
  for (const body of [
    { ...ct, vmid: 103 },
    { ...vm, vmid: 104 },
    { ...vm, vmid: 101 },
    { ...ct, vmid: 555 },
  ]) {
    await assert.rejects(run('errors', body), { status: 409 });
  }
  assert.ok(calls.every((p) => p === machineList));
  assert.deepEqual(lxcCalls, []);
  const lxc = await run('errors', ct);
  assert.deepEqual(lxc, { tasks: [task], container: [], journal: [], atlas: [] });
  assert.deepEqual(lxcCalls, [{ node: 'lab', id: 101 }]);
  const desktop = await run('errors', vm);
  assert.deepEqual(desktop, { tasks: [{ ...task, id: '102' }], container: [], journal: [], atlas: [] });
  replies[machineList] = [{ ...ct, status: 'stopped' }];
  const stopped = await run('errors', ct);
  assert.equal(stopped.container, null);
  assert.deepEqual(stopped.tasks, [task]);
  assert.equal(lxcCalls.length, 1);
  assert.ok(!calls.includes(journal) && !calls.includes(tasks));
  replies[machineList] = inventory;
  files.containerErrors = async () =>
    Array.from({ length: 145 }, (_, n) => ({
      time: (start + n) * 1e6,
      source: 'backup.service',
      message: 'token=private',
      warning: n % 2 === 0,
      details: 'private',
    }));
  const entries = await run('errors', ct);
  assert.equal(entries.container.length, 120);
  assert.deepEqual(entries.container[0], {
    source: 'backup.service',
    message: '[redacted]',
    time: start + 25,
    warning: false,
  });
  assert.doesNotMatch(JSON.stringify(entries), /private/);
  files.containerErrors = async () => {
    throw failure(403);
  };
  assert.equal((await run('errors', ct)).container, null);
  files.containerErrors = async () => {
    throw failure(401);
  };
  await assert.rejects(run('errors', ct), { status: 401 });
});

test('errors view combines repeated journal messages and preserves pre-grouped Atlas occurrence counts', async (t) => {
  const { run, record } = fixture(t, {
    [journal]: [
      { id: 'kernel', t: start, p: 3, msg: 'same' },
      { id: 'kernel', t: start + 1, p: 3, msg: 'same' },
      { id: 'kernel', t: start + 2, p: 4, msg: 'same' },
    ],
  });
  record('/api/services', 502);
  record('/api/services', 502);
  record('/api/storage', 403);
  record('/api/services', 502);
  record('/api/services', 502);
  const result = await run('errors');
  assert.deepEqual(
    result.atlas.map((e) => e.count),
    [2, 1, 2],
  );
  // The renderer only needs its filter values and output containers.
  const elements = new Map();
  const root = {
    isConnected: true,
    querySelector(selector) {
      if (!elements.has(selector)) elements.set(selector, {
        value: selector === 'input' ? '' : 'all',
        setAttribute(key, value) { this[key] = value; },
        removeAttribute(key) { delete this[key]; },
      });
      return elements.get(selector);
    },
  };
  const helpers = {
    currentNode: () => host.node,
    user: () => 'root@pam',
    guests: () => [],
    i: () => '',
    age: () => '',
    esc: String,
    select: () => '',
    request: async () => result,
  };
  await showReport(root, 'errors', helpers);
  const summary = root.querySelector('.hr-summary').innerHTML;
  assert.match(summary, /6 errors/);
  assert.match(summary, /2 warnings/);
  assert.match(summary, /4 groups/);
  const html = root.querySelector('.hr-events').innerHTML;
  assert.match(html, /×4/);
  assert.match(html, /×2/);
  const source = root.querySelector('#logSource');
  source.value = 'host';
  source.onchange();
  assert.match(root.querySelector('.hr-summary').innerHTML, /2 errors.*1 warnings.*2 groups/);
  const copy = root.querySelector('[data-hr="copyAll"]');
  assert.equal(copy.disabled, false);
  source.value = 'tasks';
  source.onchange();
  assert.equal(copy.disabled, true);
  assert.match(copy['aria-description'], /No matching log entries/);
  source.value = 'all';
  source.onchange();
  assert.equal(copy.disabled, false);
  assert.equal(copy['aria-description'], undefined);
});

test('startup exposes edit versions only for eligible mapped machines on the selected node', async (t) => {
  const digest = 'd'.repeat(40);
  const { run, replies } = fixture(
    t,
    {
      [base + '/lxc/101/config']: { onboot: 'yes', startup: 'order=0,up=7', digest },
      [base + '/qemu/102/config']: { onboot: true, startup: 'order=1', digest },
    },
    { machineSettingsEnabled: true },
  );
  let data = await run('startup');
  assert.equal(data.machines.length, 2);
  assert.equal(data.machines[0].boot.digest, digest);
  assert.equal(data.machines[0].boot.on, true);
  assert.equal(data.machines[1].boot.digest, undefined);
  replies[machineList] = inventory.map((g) => ({ ...g, hastate: 'started' }));
  data = await run('startup');
  assert.equal(data.machines[0].boot.ha, true);
  assert.equal(data.machines[0].boot.digest, undefined);
  replies[machineList] = inventory;
  replies[base + '/lxc/101/config'].lock = 'backup';
  data = await run('startup');
  assert.equal(data.machines[0].boot.locked, true);
  assert.equal(data.machines[0].boot.digest, undefined);
});

test('snapshot integrity is tied to the selected PBS snapshot, not the newest timestamp alone', async t => {
  const list = base + '/storage/pbs/content?content=backup';
  const row = (volid, time, state) => ({
    volid, ctime: time, verification: { state, upid: 'private' }, notes: 'private',
  });
  const { run, replies } = fixture(t, {
    [base + '/storage']: [{ storage: 'pbs', active: 1, content: 'backup' }],
    [list]: [
      row('pbs:backup/ct/101/a', start, 'ok'),
      row('pbs:backup/ct/101/b', start + 1, 'failed'),
      row('pbs:backup/ct/101/c', start + 1, 'ok'),
      row('pbs:backup/vm/102/a', start, 'ok'),
      row('pbs:backup/vm/101/d', start + 3, 'ok'),
    ],
  });
  const report = await run('health');
  assert.deepEqual(report.machines.map(g => g.backup.verification), ['failed', 'ok']);
  assert.ok(!JSON.stringify(report).includes('private'));
  replies[list].push(row('pbs:backup/ct/101/d', start + 2, 'finished'),
    row('pbs:backup/vzdump-qemu-102-2025.vma.zst', start + 2, 'ok'));
  const updated = await run('health');
  assert.ok(updated.machines.every(g => g.backup.time === start + 2 && !g.backup.verification));
});

test('restart coverage requires an owner and enabled restart, skips VM configuration and unrelated reports', async t => {
  const body = { ...host, restart: true };
  const disabled = fixture(t);
  await assert.rejects(disabled.run('health', body), { status: 403 });
  assert.deepEqual(disabled.calls, []);
  const { session, run, calls } = fixture(t, {}, { nodeRestartEnabled: true });
  session.username = 'admin@pam';
  session.hostAccess = true;
  await assert.rejects(run('health', body), { status: 403 });
  session.username = 'root@pam';
  await assert.rejects(run('health', { ...host, restart: 1 }), { status: 400 });
  const report = await run('health', body);
  assert.deepEqual(calls, [machineList, base + '/storage']);
  assert.deepEqual(report.machines.map(g => g.vmid), [101, 102]);
  assert.deepEqual(Object.keys(report).sort(), ['machines', 'names', 'partial']);
  assert.ok(!JSON.stringify(report).includes('private'));
});
