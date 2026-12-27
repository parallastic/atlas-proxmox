import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { management } from '../src/manage.mjs';

const vm = { type: 'qemu', node: 'lab', vmid: 201 };
const file = { ...vm, path: '/srv/test & notes.txt' };
const digest = 'c'.repeat(40);
const hash = (data) => createHash('sha256').update(data).digest('hex');
const encode = (text) => Buffer.from(text).toString('base64');
class Problem extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
function check(ok, status = 400, message) {
  if (!ok) throw new Problem(status, message);
}
function fixture(reply, flags = {}) {
  const session = { username: 'tester@pve', ticket: 'fixture', csrf: 'fixture' };
  const calls = [];
  const handle = management({
    config: { protectedIds: [299], ...flags },
    Problem,
    check,
    hash,
    only: (obj, keys) => check(Object.keys(obj).every((k) => keys.includes(k))),
    guestPath: ({ node, type, vmid }) => {
      check(node === 'lab' && ['lxc', 'qemu'].includes(type) && [201, 299].includes(Number(vmid)));
      return '/nodes/' + node + '/' + type + '/' + vmid;
    },
    async pve(path, identity, body, method = body ? 'POST' : 'GET') {
      assert.equal(identity, session);
      calls.push({ path, body, method });
      return reply(path, body, method);
    },
  });
  return { calls, run: (op, data = {}) => handle(session, '/api/manage/' + op, data) };
}

test('disabled features, locked guests and unexpected fields stay local', async () => {
  const denied = fixture(assert.fail);
  for (const op of ['profile', 'notes', 'snapshot', 'read', 'write']) {
    await assert.rejects(denied.run(op, op === 'profile' ? {} : vm), { status: 403 });
  }
  const { run, calls } = fixture(assert.fail, {
    agentFilesEnabled: true,
    snapshotEnabled: true,
    profileEnabled: true,
  });
  await assert.rejects(run('snapshot', { ...vm, vmid: '299', snapname: 'safe', description: '' }), {
    status: 403,
  });
  for (const op of ['read', 'write']) await assert.rejects(run(op, { ...file, vmid: 299 }), { status: 403 });
  await assert.rejects(run('read', { ...file, type: 'lxc' }), { status: 400 });
  await assert.rejects(run('read', { ...file, path: 'relative.txt' }), { status: 400 });
  await assert.rejects(run('profile', { userid: 'tester@pve', enable: 0 }), { status: 400 });
  await assert.rejects(run('inspect', { ...vm, extra: true }), { status: 400 });
  await assert.rejects(run('content', { node: 'lab', storage: '../other' }), { status: 400 });
  assert.equal(denied.calls.length + calls.length, 0);
});

test('user and storage responses are filtered and profile writes are limited to supplied metadata', async () => {
  const user = { userid: 'tester@pve', firstname: 'Alex' };
  const { run, calls } = fixture(
    (path) =>
      path === '/access/users'
        ? [{ ...user, tokens: ['private'] }]
        : path.startsWith('/access/permissions?')
          ? { '/access/groups': { 'User.Modify': 0 } }
          : path.endsWith('/content')
            ? [{ volid: 'local:iso/sample.iso', path: 'private' }]
            : null,
    { profileEnabled: true },
  );
  assert.deepEqual(await run('users'), [{ ...user, editable: true }]);
  assert.deepEqual(await run('content', { node: 'lab', storage: 'local' }), [
    { volid: 'local:iso/sample.iso' },
  ]);
  assert.equal(calls.at(-1).path, '/nodes/lab/storage/local/content');
  assert.deepEqual(await run('profile', user), { ok: true });
  assert.deepEqual(calls.at(-1), {
    path: '/access/users/tester%40pve',
    method: 'PUT',
    body: { firstname: 'Alex' },
  });
  const denied = fixture(
    () => {
      throw new Problem(403);
    },
    { profileEnabled: true },
  );
  await assert.rejects(denied.run('profile', user), { status: 403 });
});

test('account listing is read-only without metadata edit privileges', async () => {
  const { run } = fixture((path) => (path === '/access/users' ? [{ userid: 'guest@pve' }] : {}), {
    profileEnabled: true,
  });
  assert.deepEqual(await run('users'), [{ userid: 'guest@pve', editable: false }]);
});
test('task logs are limited to one validated UPID and a page of 100 lines', async () => {
  const { run, calls } = fixture(() =>
    Array.from({ length: 101 }, (_, n) => ({ n, t: 'output', hidden: true })),
  );
  const item = { node: 'lab', upid: 'UPID:lab:001F:00000001:00000000:vzstart:135:user@pve:', start: 100 };
  const page = await run('tasklog', item);
  assert.equal(page.lines.length, 100);
  assert.equal(page.more, true);
  assert.deepEqual(page.lines[0], { n: 0, t: 'output' });
  assert.equal(
    calls[0].path,
    '/nodes/lab/tasks/' + encodeURIComponent(item.upid) + '/log?start=100&limit=101',
  );
  for (const bad of [{ node: 'other' }, { upid: item.upid + '../foo' }, { start: -1 }, { limit: 0 }])
    await assert.rejects(run('tasklog', { ...item, ...bad }), { status: 400 });
  assert.equal(calls.length, 1);
});
test('inspect combines snapshots, guest config, QGA and LXC address formats', async () => {
  const { run } = fixture((path) => {
    if (path.endsWith('/config'))
      return { description: 'Fixture', digest, agent: '1', cores: 4, private: true };
    if (path.endsWith('/snapshot')) return [{ name: 'current' }, { name: 'before', private: true }];
    if (path.endsWith('/lxc/201/interfaces'))
      return [
        { name: 'lo', inet: '127.0.0.1' },
        { name: 'eth0', inet: '192.0.2.6/24' },
      ];
    assert.equal(path, '/nodes/lab/qemu/201/agent/network-get-interfaces');
    return {
      result: [
        { name: 'ens18', 'ip-addresses': ['fe80::2', '192.0.2.5'].map((ip) => ({ 'ip-address': ip })) },
      ],
    };
  });
  const info = await run('inspect', vm);
  assert.deepEqual(info.addresses, [{ name: 'ens18', address: '192.0.2.5' }]);
  assert.deepEqual(info.snapshots, [{ name: 'before' }]);
  assert.deepEqual(info.hardware, { cores: 4 });
  assert.equal(info.notes, 'Fixture');
  assert.equal(info.digest, digest);
  assert.equal(info.agent, true);
  assert.deepEqual((await run('inspect', { ...vm, type: 'lxc' })).addresses, [
    { name: 'eth0', address: '192.0.2.6/24' },
  ]);
  const limited = fixture((path) => {
    if (path.endsWith('/config')) return { description: 'Visible' };
    throw new Problem(403);
  });
  assert.equal((await limited.run('inspect', vm)).snapshots, null);
  const expired = fixture(() => {
    throw new Problem(401);
  });
  await assert.rejects(expired.run('inspect', vm), { status: 401 });
});

test('note updates include the current digest and snapshot creation returns a task ID', async () => {
  const { run, calls } = fixture(() => 'UPID:example', { snapshotEnabled: true, notesEnabled: true });
  await assert.rejects(run('notes', { ...vm, description: 'text' }), { status: 400 });
  await assert.rejects(run('snapshot', { ...vm, snapname: 'current', description: '' }), { status: 400 });
  const fields = { description: 'Testing\nnotes', digest };
  await run('notes', { ...vm, ...fields });
  const snap = { snapname: 'before_update', description: 'Checkpoint' };
  assert.deepEqual(await run('snapshot', { ...vm, ...snap }), { upid: 'UPID:example' });
  assert.deepEqual(calls, [
    { path: '/nodes/lab/qemu/201/config', body: fields, method: 'PUT' },
    { path: '/nodes/lab/qemu/201/snapshot', body: snap, method: 'POST' },
  ]);
});

test('guest file writes check revisions, preserve bytes, and verify readback', async () => {
  let stored = encode('before'),
    ignore = false;
  const { run, calls } = fixture(
    (path, body) => {
      if (body) {
        if (!ignore) stored = body.content;
        return null;
      }
      const url = new URL(path, 'https://example.invalid');
      assert.equal(url.pathname, '/nodes/lab/qemu/201/agent/file-read');
      assert.equal(url.searchParams.get('file'), file.path);
      assert.equal(url.searchParams.get('decode'), '0');
      return { content: stored, truncated: false };
    },
    { agentFilesEnabled: true },
  );
  const data = encode('after ✓\r\n');
  const { revision } = await run('read', file);
  assert.equal(revision, hash('before'));
  await assert.rejects(run('write', { ...file, data, revision: 'stale' }), { status: 409 });
  assert.ok(calls.every((c) => c.method === 'GET'));
  const saved = await run('write', { ...file, data, revision });
  assert.equal(saved.revision, hash('after ✓\r\n'));
  assert.deepEqual(
    calls.slice(-3).map((c) => c.method),
    ['GET', 'POST', 'GET'],
  );
  assert.deepEqual(calls.at(-2), {
    method: 'POST',
    path: '/nodes/lab/qemu/201/agent/file-write',
    body: { file: file.path, content: data, encode: '0' },
  });
  ignore = true;
  await assert.rejects(run('write', { ...file, data: encode('unsaved'), revision: saved.revision }), {
    status: 502,
  });
});

test('guest files reject truncation, invalid payloads and denied access without a write', async () => {
  for (const [reply, status] of [
    [{ content: '', truncated: true }, 413],
    [{ content: encode(Buffer.alloc(40961)) }, 413],
    [401, 401],
    [403, 403],
    [502, 422],
  ]) {
    const { run, calls } = fixture(
      () => {
        if (typeof reply === 'number') throw new Problem(reply);
        return reply;
      },
      { agentFilesEnabled: true },
    );
    await assert.rejects(run('read', file), { status });
    await assert.rejects(run('write', { ...file, data: 'invalid!', revision: 'x' }), { status: 413 });
    assert.deepEqual(
      calls.map((c) => c.method),
      ['GET'],
    );
  }
});

test('guest files accept wrapped Base64 but reject corrupt responses before writing', async () => {
  let content = 'YWJj\r\nZA==\n';
  const { run, calls } = fixture(() => ({ content }), { agentFilesEnabled: true });
  assert.deepEqual(await run('read', file), { data: encode('abcd'), revision: hash('abcd') });
  content = '';
  assert.deepEqual(await run('read', file), { data: '', revision: hash('') });
  for (content of ['!!!', 'YQ', 'YQ===', 'Y Q==', 'YR==', 'YWJj___=']) {
    await assert.rejects(run('read', file), { status: 502 });
  }
  content = '!!!';
  await assert.rejects(run('write', { ...file, revision: hash(''), data: encode('edit') }), { status: 502 });
  assert.ok(calls.every((c) => c.method === 'GET'));
});

test('guest file saves serialize the revision check through readback and release on error', async () => {
  for (const [path, alias] of [
    ['/tmp/note', '/tmp/./note'],
    ['C:\\Temp\\Note', 'c:/temp/note'],
  ]) {
    let stored = encode('before');
    const { run, calls } = fixture(
      (_, body) => {
        if (!body) return { content: stored };
        stored = body.content;
      },
      { agentFilesEnabled: true },
    );
    const edit = { ...file, path, revision: hash('before'), data: encode('first') };
    const [first, second] = await Promise.allSettled([
      run('write', edit),
      run('write', { ...edit, vmid: '201', path: alias, data: encode('second') }),
    ]);
    assert.equal(second.reason?.status, 409);
    assert.equal(first.value?.revision, hash('first'));
    assert.equal(calls.filter((c) => c.method === 'POST').length, 1);
    await assert.rejects(run('write', edit), { status: 409 });
    const retry = await run('write', { ...edit, revision: hash('first'), data: encode('retry') });
    assert.equal(retry.revision, hash('retry'));
  }
});

const discId = 'local:iso/atlas-files-201-' + 'a'.repeat(32) + '.iso';
const discRequest = { ...vm, digest, drive: 'ide2', volid: discId };
const isoStore = { storage: 'local', node: 'lab', status: 'available', content: 'iso,backup' };
const emptyDrive = 'none,media=cdrom';
const drivePath = '/nodes/lab/qemu/201/config';
function discFixture(overrides = {}) {
  let cfg = { digest, ide2: emptyDrive, ...overrides.config };
  return fixture(
    (path, body, method) => {
      if (path === '/cluster/resources?type=storage') return overrides.stores ?? [isoStore];
      if (path === '/nodes/lab/storage/local/content?content=iso')
        return overrides.files ?? [{ volid: discId, size: 32768, content: 'iso' }];
      if (path === drivePath + '?current=1') return { ...cfg, ...overrides.current };
      assert.equal(path, drivePath);
      if (method === 'PUT') {
        if (overrides.deny) throw new Problem(403);
        if (!overrides.ignore) cfg = { ...cfg, ...body, digest: 'd'.repeat(40) };
        return null;
      }
      return cfg;
    },
    { discsEnabled: true },
  );
}

test('lists only current empty CD-ROMs and matching Atlas discs on this VM and node', async () => {
  const { run } = discFixture({
    config: {
      ide0: 'file=' + discId + ',media=cdrom,size=14M',
      ide1: 'local:iso/install.iso,media=cdrom',
      ide3: 'none,media=disk',
      sata1: 'file=none,media=cdrom',
      sata3: emptyDrive,
      sata4: 'none,media=cdrom,media=disk',
      sata5: 'none,media=cdrom,file=other',
      scsi0: discId.replace('-201-', '-202-') + ',media=cdrom',
      scsi1: 'local:vm-201-cloudinit,media=cdrom',
      scsi30: 'none,media=cdrom,cache=none',
      scsi31: emptyDrive,
      virtio0: emptyDrive,
      unused0: emptyDrive,
      notes: 'private',
    },
    current: { sata3: 'local:iso/live.iso,media=cdrom' },
    stores: [
      isoStore,
      { ...isoStore, storage: 'offline', status: 'unavailable' },
      { ...isoStore, storage: 'unrelated', node: 'other' },
      { ...isoStore, storage: 'data', content: 'images' },
    ],
  });
  assert.deepEqual(await run('discs', vm), {
    digest,
    empty: ['ide2', 'sata1', 'scsi30'],
    mounted: [{ drive: 'ide0', volid: discId }],
    stores: ['local'],
  });
});

test('file discs mount and eject only through digest-checked PUTs with readback, keeping drive options', async () => {
  const { run, calls } = discFixture({ config: { ide2: 'none,media=cdrom,cache=none' } });
  assert.deepEqual(await run('mount', discRequest), { ok: true });
  const info = await run('discs', vm);
  assert.deepEqual(info.mounted, [{ drive: 'ide2', volid: discId }]);
  await assert.rejects(run('eject', discRequest), { status: 409 });
  assert.deepEqual(await run('eject', { ...discRequest, digest: info.digest }), { ok: true });
  assert.deepEqual((await run('discs', vm)).empty, ['ide2']);
  assert.deepEqual(
    calls.filter((c) => c.method !== 'GET'),
    [
      { method: 'PUT', path: drivePath, body: { digest, ide2: discId + ',media=cdrom,cache=none' } },
      { method: 'PUT', path: drivePath, body: { digest: info.digest, ide2: 'none,media=cdrom,cache=none' } },
    ],
  );
  const existing = discFixture({ config: { ide2: discId + ',media=cdrom,size=32K' } });
  await existing.run('eject', discRequest);
  assert.deepEqual(existing.calls.find((c) => c.method === 'PUT').body, { digest, ide2: emptyDrive });
});

test('file disc checks reject untrusted inputs, protected guests and disabled access before contacting PVE', async () => {
  const disabled = fixture(assert.fail);
  const { run, calls } = fixture(assert.fail, { discsEnabled: true });
  for (const op of ['discs', 'mount', 'eject']) {
    const request = op === 'discs' ? vm : discRequest;
    await assert.rejects(disabled.run(op, request), { status: 403 });
    await assert.rejects(run(op, { ...request, vmid: '299' }), { status: 403 });
    await assert.rejects(run(op, { ...request, type: 'lxc' }), { status: 400 });
    await assert.rejects(run(op, { ...request, delete: 'ide2' }), { status: 400 });
  }
  for (const change of [
    { drive: 'scsi31' },
    { drive: 'boot' },
    { drive: ['ide2'] },
    { digest: 'stale' },
    { volid: 'local:iso/file.iso' },
    { volid: discId.replace('-201-', '-202-') },
    { volid: discId.replace('-201-a', '-201-A') },
    { volid: discId + ',media=cdrom' },
    { volid: discId + '\n' },
    { volid: '../' + discId },
    { volid: discId.replace('iso/', 'images/') },
    { volid: discId.replace('local:', '..:') },
  ])
    await assert.rejects(run('mount', { ...discRequest, ...change }), { status: 400 });
  assert.equal(calls.length + disabled.calls.length, 0);
});

test('file disc checks refuse pending, occupied or absent hardware and unavailable or missing media', async () => {
  for (const settings of [
    { config: { ide2: undefined } },
    { config: { ide2: 'local:iso/installer.iso,media=cdrom' } },
    { config: { ide2: 'none,media=disk' } },
    { config: { template: 1 } },
    { config: { lock: 'snapshot' } },
    { config: { digest: 'b'.repeat(40) } },
    { current: { ide2: undefined } },
    { current: { ide2: 'local:iso/live.iso,media=cdrom' } },
    { current: { digest: 'b'.repeat(40) } },
    { config: { sata4: discId + ',media=cdrom' } },
    { stores: [] },
    { files: [] },
    { files: [{ volid: discId, size: 0, content: 'iso' }] },
  ]) {
    const { run, calls } = discFixture(settings);
    await assert.rejects(run('mount', discRequest), { status: 409 });
    assert.ok(calls.every((c) => c.method === 'GET'));
  }
  const other = discFixture({ config: { ide2: discId.replace('aaaa', 'bbbb') + ',media=cdrom' } });
  await assert.rejects(other.run('eject', discRequest), { status: 409 });
  assert.ok(other.calls.every((c) => c.method === 'GET'));
  await assert.rejects(discFixture({ ignore: true }).run('mount', discRequest), { status: 502 });
  await assert.rejects(discFixture({ deny: true }).run('mount', discRequest), { status: 403 });
});

test('account reports keep tokens and unrelated grants out and distinguish direct from inherited privileges', async () => {
  const root = { username: 'root@pam' };
  const rows = [
    { userid: 'ops@pve', groups: 'site,team', tokens: ['secret'], filename: 'private', keys: 'private' },
    { userid: 'misc@pve', groups: ['site', 'aux'] },
  ];
  const calls = [];
  const view = management({
    config: { profileEnabled: false },
    check,
    only: (obj, keys) => check(Object.keys(obj).every((k) => keys.includes(k))),
    async pve(path, session) {
      assert.equal(session, root);
      calls.push(path);
      if (path === '/access/users?full=1') return rows;
      if (path === '/access/permissions?userid=ops%40pve')
        return { '/vms/101': { 'VM.PowerMgmt': 0, 'VM.Audit': 1 } };
      if (path === '/access/users/ops%40pve') return rows[0];
      if (path === '/access/acl')
        return [
          { path: '/vms/101', type: 'user', ugid: 'ops@pve', roleid: 'Operator', propagate: 0 },
          { path: '/', type: 'group', ugid: '@site', roleid: 'Auditor', propagate: 1 },
          { path: '/vms/102', type: 'group', ugid: 'other', roleid: 'secret' },
          { path: '/vms/101', type: 'token', ugid: 'ops@pve', roleid: 'secret' },
        ];
      throw Error('Unexpected request');
    },
  });
  assert.deepEqual(await view(root, '/api/manage/users', {}), [
    { userid: 'ops@pve', groups: ['site', 'team'], editable: false },
    { userid: 'misc@pve', groups: ['aux', 'site'], editable: false },
  ]);
  assert.deepEqual(await view(root, '/api/manage/access', { userid: 'ops@pve' }), {
    partial: false,
    scopes: [{ path: '/vms/101', privileges: ['VM.Audit', 'VM.PowerMgmt'] }],
    groups: ['site', 'team'],
    assignments: [
      { role: 'Operator', group: null, path: '/vms/101', propagate: false },
      { role: 'Auditor', group: 'site', path: '/', propagate: true },
    ],
  });
  assert.equal(calls.length, 4);
});

test('users may inspect their own effective rights, with no access to the cluster ACL or other users', async () => {
  const { run, calls } = fixture(
    (path) =>
      path === '/access/permissions?userid=tester%40pve' ? { '/': { 'Sys.Console': 0 } } : assert.fail(),
    { profileEnabled: true },
  );
  for (const userid of ['a/b@pve', 'tester@pve!token', 'guest@pve/..', 1])
    await assert.rejects(run('access', { userid }), { status: 400 });
  await assert.rejects(run('access', { userid: 'root@pam' }), { status: 403 });
  await assert.rejects(run('profile', { userid: 'root@pam', firstname: 'Example' }), { status: 403 });
  assert.deepEqual(await run('access', { userid: 'tester@pve' }), {
    partial: false,
    scopes: [{ path: '/', privileges: ['Sys.Console'] }],
  });
  assert.equal(calls.length, 1);
});

function accounts(username, { owner = false, enabled = true, active = true, deny, fail } = {}) {
  const session = { username, atlasOwner: owner };
  const writes = [],
    revoked = [];
  const handle = management({
    config: { userAdminEnabled: enabled },
    Problem,
    check,
    only: (obj, keys) => check(Object.keys(obj).every((k) => keys.includes(k))),
    isActive: () => active,
    revokeSessions: (...args) => revoked.push(args),
    async pve(path, actor, form, method) {
      assert.equal(actor, session);
      if (path === '/access/groups')
        return [{ groupid: 'operators', users: ['private'] }, { groupid: '../invalid' }];
      if (path.startsWith('/access/permissions?path=')) {
        const scope = decodeURIComponent(path.split('=')[1]);
        if (scope === deny) return {};
        return { [scope]: scope === '/access/groups' ? { 'User.Modify': 0 } : { 'Realm.AllocateUser': 1 } };
      }
      writes.push({ path, method, form: { ...form } });
      if (fail) throw new Problem(fail, form.password + form['confirmation-password']);
      return { password: 'upstream data must not escape' };
    },
  });
  const run = (op, body) => handle(session, '/api/manage/' + op, body);
  return { run, writes, revoked, session };
}

const newPass = 'Use a unique sample phrase!';
const credentials = { password: newPass, confirmPassword: newPass };

test('owners can create a PVE account in one PVE request with optional group membership', async () => {
  const { run, writes } = accounts('operator@pam', { owner: true });
  assert.deepEqual(await run('user-options', {}), { groups: ['operators'] });
  const body = { userid: 'tech@pve', ...credentials, groups: ['operators'], firstname: ' Alex ' };
  assert.deepEqual(await run('create-user', body), { ok: true });
  assert.deepEqual(writes, [
    {
      path: '/access/users',
      method: 'POST',
      form: { userid: 'tech@pve', password: newPass, groups: 'operators', firstname: 'Alex' },
    },
  ]);
  assert.ok(!('password' in body || 'confirmPassword' in body));
});

test('PAM registration requires confirmation and never accepts or changes a Linux password', async () => {
  const { run, writes } = accounts('root@pam');
  const pam = { userid: 'user@pam', pamExists: true };
  await assert.rejects(run('create-user', { ...pam, ...credentials }), { status: 400 });
  await assert.rejects(run('create-user', { userid: pam.userid }), { status: 400 });
  await assert.rejects(run('password', { userid: pam.userid, ...credentials }), { status: 403 });
  await assert.rejects(run('password', { userid: 'root@pam', ...credentials }), { status: 403 });
  await run('create-user', pam);
  assert.deepEqual(writes, [{ path: '/access/users', method: 'POST', form: { userid: pam.userid } }]);
});

test('invalid IDs, unconfirmed or weak passwords, extra fields and stale groups never reach a write', async () => {
  const { run, writes } = accounts('root@pam');
  for (const patch of [
    { userid: 'operator@ldap' },
    { userid: 'o/p@pve' },
    { userid: 'x@pve!api' },
    { userid: 'root@pve' },
    { password: 'short', confirmPassword: 'short' },
    { password: ' '.repeat(15), confirmPassword: ' '.repeat(15) },
    { confirmPassword: 'different' },
    { groups: ['ops,admins'] },
    { groups: ['missing'] },
    { enable: 1 },
    { groups: ['operators', 'operators'] },
    { password: 'x'.repeat(65) },
  ])
    await assert.rejects(run('create-user', { userid: 'new@pve', ...credentials, ...patch }));
  assert.equal(writes.length, 0);
});

test('the feature switch, Atlas role, current PVE rights and live session are required before writes', async () => {
  for (const flags of [
    { enabled: false },
    { owner: false },
    { deny: '/access/groups' },
    { deny: '/access/realm/pve' },
    { active: false },
  ]) {
    const { run, writes, revoked } = accounts('operator@pam', { owner: true, ...flags });
    const target = { userid: 'other@pve', ...credentials };
    await assert.rejects(run('create-user', { ...target }), { status: flags.active === false ? 401 : 403 });
    await assert.rejects(run('password', { ...target, currentPassword: 'sample' }), {
      status: flags.active === false ? 401 : 403,
    });
    assert.equal(writes.length + revoked.length, 0);
  }
});

test('self-service and named admin password changes require the current actor password and revoke other sessions', async () => {
  for (const username of ['member@pve', 'operator@pam', 'root@pam']) {
    const { run, writes, session, revoked } = accounts(username, { owner: username === 'operator@pam' });
    const userid = 'member@pve';
    const root = username === 'root@pam';
    if (!root) await assert.rejects(run('password', { userid, ...credentials }), { status: 400 });
    const body = { userid, ...credentials, ...(root ? {} : { currentPassword: 'sample' }) };
    assert.deepEqual(await run('password', body), { ok: true });
    assert.deepEqual(body, { userid });
    assert.deepEqual(writes, [
      {
        path: '/access/password',
        method: 'PUT',
        form: { userid, password: newPass, ...(root ? {} : { 'confirmation-password': 'sample' }) },
      },
    ]);
    assert.deepEqual(revoked, [username === userid ? [userid, session] : [userid]]);
  }
});

test('PVE error text and credentials never reach the response or invalidate sessions on failure', async () => {
  for (const fail of [400, 401, 403, 404, 429, 500]) {
    const { run, revoked } = accounts('member@pve', { fail });
    const body = { userid: 'member@pve', ...credentials, currentPassword: 'example current' };
    await assert.rejects(
      run('password', body),
      (error) =>
        error.status === (fail === 500 ? 502 : fail) &&
        !error.message.includes(newPass) &&
        !error.message.includes('example current'),
    );
    assert.deepEqual(body, { userid: 'member@pve' });
    assert.equal(revoked.length, 0);
  }
});
