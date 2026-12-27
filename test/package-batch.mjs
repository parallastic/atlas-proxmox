import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as settle } from 'node:timers/promises';
import { createPackageBatch } from '../src/package-batch.mjs';
import { createAudit } from '../src/audit.mjs';

class Problem extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
function check(condition, status = 400, message = 'Invalid request.') {
  if (!condition) throw new Problem(status, message);
}
const root = () => ({ username: 'root@pam', active: true, ticket: 'private-ticket' });
const success = { state: 'succeeded', log: 'done', exitCode: 0 };
const running = { state: 'running', phase: 'refresh', log: 'in progress' };
const request = (review, targets = ['node:lab', 'lxc:101']) =>
  ({ review, targets, mode: 'upgrade', confirm: true });
const states = job => job.targets.map(t => t.state);

// Controlled inventory, time and SSH responses. No external services or real delays.
function setup() {
  const session = root(), calls = [], entries = [];
  const node = { type: 'node', node: 'lab', status: 'online' };
  const guest = { type: 'lxc', vmid: 101, node: 'lab', name: 'private-name', status: 'running' };
  const rows = [node, guest, { ...node, node: 'lab2' }];
  const config = { consoleEnabled: true, nodeShellEnabled: true }, env = {};
  const fake = {
    time: 0, inventory: () => rows, blocked: () => '', step: () => success, pause: () => {},
  };
  const handle = createPackageBatch({
    config, env, Problem, check, isActive: s => s.active,
    only: (body, allowed) => check(Object.keys(body).every(key => allowed.includes(key))),
    now: () => fake.time, pause: () => fake.pause(),
    audit: createAudit(line => entries.push(JSON.parse(line))),
    pve(path, s) {
      assert.equal(path, '/cluster/resources');
      return fake.inventory(s);
    },
    files: {
      packageBlockReason: (s, target) => fake.blocked(target, s),
      packageStep(s, target, options) {
        calls.push({ key: target.key, ...options });
        return fake.step(options, target, s);
      },
    },
  });
  const call = (path, body = {}, s = session) => handle(s, path, body);
  const review = async (s = session) => (await call('plan', {}, s)).review;
  const status = async (body = {}) => {
    await settle();
    return call('status', body);
  };
  return { session, calls, entries, node, guest, rows, env, config, fake, call, review, status };
}

test('only active root sessions with package, console and host shell access can use any action', async () => {
  for (const disable of [
    f => { f.session.username = 'operator@pam'; f.session.atlasOwner = true; },
    f => { f.env.ENABLE_PACKAGE_UPDATES = '0'; },
    f => { f.config.consoleEnabled = false; },
    f => { f.config.nodeShellEnabled = false; },
    f => { f.session.active = false; },
  ]) {
    const f = setup(), body = request(await f.review());
    disable(f);
    for (const path of ['plan', 'start', 'stop', 'status'])
      await assert.rejects(f.call(path, path === 'start' ? body : {}), { status: f.session.active ? 403 : 401 });
    assert.deepEqual(f.calls, []);
  }
});

test('reviews belong to a session, are replaced by a new plan and cannot be used twice', async () => {
  const { review, call, calls, status } = setup();
  const old = request(await review()), body = request(await review());
  assert.match(body.review, /^[a-f0-9]{32}$/);
  await assert.rejects(call('start', old), { status: 409 });
  await assert.rejects(call('start', body, root()), { status: 409 });
  const [first, second] = await Promise.allSettled([call('start', body), call('start', body)]);
  assert.equal(first.status, 'fulfilled');
  assert.equal(second.reason.status, 409);
  assert.equal((await status()).state, 'finished');
  await assert.rejects(call('start', body), { status: 409 });
  assert.deepEqual(calls.map(c => c.key), ['lxc:101', 'node:lab']);
  assert.deepEqual(await call('status', {}, root()), {});
});

test('review and session must still be valid when the inventory recheck returns', async () => {
  for (const change of ['expired', 'expired during check', 'signed out']) {
    const { fake, rows, call, calls, review, session } = setup();
    const body = request(await review());
    if (change === 'expired') fake.time = 300_000;
    fake.inventory = () => {
      if (change === 'expired') assert.fail('should reject before inventory');
      if (change === 'signed out') session.active = false;
      else fake.time = 300_000;
      return rows;
    };
    await assert.rejects(call('start', body), { status: change === 'signed out' ? 401 : 409 });
    assert.deepEqual(calls, []);
  }
});

test('start accepts only a confirmed fixed mode and 1–128 distinct reviewed keys', async () => {
  const { call, review, calls } = setup(), body = request(await review());
  await assert.rejects(call('plan', { node: 'lab' }), { status: 400 });
  await assert.rejects(call('run'), { status: 404 });
  for (const invalid of [
    { mode: 'dist-upgrade' }, { mode: ['refresh'] }, { confirm: 'true' }, { confirm: false },
    { command: 'arbitrary' }, { targets: [] }, { targets: 'lxc:101' }, { targets: [{ key: 'lxc:101' }] },
    { targets: ['lxc:101', 'lxc:101'] }, { targets: Array.from({ length: 129 }, (_, i) => 'lxc:' + (100 + i)) },
  ]) await assert.rejects(call('start', { ...body, ...invalid }), { status: 400 });
  await assert.rejects(call('start', request(body.review, ['node:lab', 'lxc:999'])), { status: 409 });
  assert.deepEqual(calls, []);
});

test('the plan explains unavailable targets and rejects them even in mixed selections', async () => {
  const { rows, guest, fake, call, calls } = setup();
  rows[2].status = 'offline';
  rows.push({ ...guest, type: 'qemu', vmid: 102 }, { ...guest, vmid: 103, template: 1 },
    { ...guest, vmid: 104, lock: 'backup' }, { ...guest, vmid: 105, status: 'stopped' },
    { ...guest, vmid: 106 }, { ...guest, vmid: 107, node: 'lab2' }, { type: 'storage' });
  fake.blocked = target => target.vmid === 106 ? 'Protected' : '';
  const { targets, review } = await call('plan');
  assert.equal(targets.length, 9);
  assert.deepEqual(targets.filter(t => !t.reason).map(t => t.key), ['node:lab', 'lxc:101']);
  for (const t of targets.slice(2)) {
    assert.ok(t.reason);
    await assert.rejects(call('start', request(review, ['node:lab', t.key])), { status: 403, message: t.reason });
  }
  assert.deepEqual(calls, []);
});

test('ambiguous or changed placement, identity, availability and access invalidate the entire selection', async () => {
  for (const change of [
    f => f.rows.push({ ...f.guest, type: 'qemu', node: 'lab2' }),
    f => f.rows.push({ ...f.node }),
    f => { f.guest.node = 'lab2'; },
    f => { f.guest.name = 'replacement'; },
    f => { f.guest.type = 'qemu'; },
    f => { f.guest.lock = 'migrate'; },
    f => { f.guest.status = 'stopped'; },
    f => { f.guest.template = 1; },
    f => { f.node.status = 'offline'; },
    f => { f.fake.blocked = t => t.vmid ? 'Mapping removed' : ''; },
  ]) {
    const f = setup(), body = request(await f.review());
    change(f);
    await assert.rejects(f.call('start', body), { status: 409 });
    assert.deepEqual(f.calls, []);
  }
});

test('overlapping inventory checks cannot launch parallel batches, stop drains only the current machine', async () => {
  const { call, review, status, fake, rows, calls } = setup(), other = root();
  const body = request(await review()), otherBody = request(await review(other));
  const inventory = Promise.withResolvers(), poll = Promise.withResolvers();
  fake.inventory = s => s === other ? inventory.promise : rows;
  fake.step = ({ action }) => action === 'start' ? running : success;
  fake.pause = () => poll.promise;
  const pending = call('start', otherBody, other);
  const job = await call('start', body);
  inventory.resolve(rows);
  await assert.rejects(pending, { status: 409 });
  await assert.rejects(call('plan'), { status: 409 });
  await assert.rejects(call('stop', { id: job.id }, other), { status: 409 });
  await assert.rejects(call('stop', { id: 'other' }), { status: 409 });
  assert.equal((await call('stop', { id: job.id })).state, 'stopping');
  assert.deepEqual(states(await status()), ['running', 'queued']);
  poll.resolve();
  const done = await status();
  assert.equal(done.state, 'finished');
  assert.deepEqual(states(done), ['succeeded', 'skipped']);
  assert.deepEqual(calls.map(c => c.action), ['start', 'status']);
  assert.equal(calls[0].id, calls[1].id);
  assert.match(calls[0].id, /^[a-f0-9]{32}$/);
  assert.deepEqual(states(job), ['running', 'queued']);
  await review(other);
});

test('known failures continue serially with hosts last, while audit excludes names, logs, messages and tickets', async () => {
  const { fake, rows, guest, calls, entries, review, call, status } = setup();
  rows.push({ ...guest, vmid: 102 });
  fake.step = (_, t) => {
    if (t.vmid === 101) throw new Problem(403, 'private-access-change');
    if (t.vmid === 102) return { state: 'failed', log: 'private-output', exitCode: 100 };
    return success;
  };
  const targets = ['node:lab', 'lxc:101', 'lxc:102'];
  await call('start', { ...request(await review(), targets), mode: 'refresh' });
  const done = await status();
  assert.deepEqual(states(done), ['failed', 'failed', 'succeeded']);
  assert.equal(done.targets[0].message, 'private-access-change');
  assert.equal(done.targets[1].exitCode, 100);
  assert.deepEqual(calls.map(c => c.key), ['lxc:101', 'lxc:102', 'node:lab']);
  assert.ok(calls.every(c => c.mode === 'refresh' && c.action === 'start'));
  assert.equal(new Set(calls.map(c => c.id)).size, 3);
  assert.deepEqual(entries.map(e => e.outcome), states(done));
  assert.deepEqual(entries.map(e => e.target), ['101', '102', undefined]);
  assert.ok(entries.every(e => e.event === 'packages.result' && e.actor === 'root@pam' &&
    e.mode === 'refresh' && e.node === 'lab'));
  assert.doesNotMatch(JSON.stringify(entries), /private-|done/);
});

test('unknown dispatch, invalid responses, monitoring errors and timeouts never retry or advance the queue', async () => {
  for (const scenario of ['dispatch', 'malformed', 'unknown', 'status', 'timeout']) {
    const { fake, calls, entries, review, call, status } = setup();
    fake.step = ({ action }) => {
      if (scenario === 'dispatch') throw new Error('private-detail');
      if (scenario === 'malformed') return { state: 'invalid' };
      if (scenario === 'unknown') return { state: 'unknown', message: 'Lost connection' };
      if (action === 'status') throw new Problem(409, 'private-detail');
      return running;
    };
    if (scenario === 'timeout') fake.pause = () => { fake.time += 7_200_000; };
    await call('start', request(await review()));
    const done = await status();
    assert.deepEqual(states(done), ['unknown', 'skipped']);
    assert.doesNotMatch(JSON.stringify(done), /private-detail/);
    assert.deepEqual(entries.map(e => e.outcome), ['unknown']);
    assert.deepEqual(calls.map(c => c.action), scenario === 'status' ? ['start', 'status'] : ['start']);
  }
});

test('session loss between machines or during monitoring halts further SSH calls and releases the queue', async () => {
  for (const report of [success, running]) {
    const { fake, session, calls, entries, review, call } = setup();
    fake.step = () => { session.active = false; return report; };
    await call('start', request(await review()));
    await settle();
    await assert.rejects(call('status'), { status: 401 });
    assert.deepEqual(calls.map(c => c.action), ['start']);
    assert.deepEqual(entries.map(e => e.outcome), [report === success ? 'succeeded' : 'unknown']);
    await review(root());
  }
});

test('compact polls omit only acknowledged, completed logs for the current job and preserve full snapshots', async () => {
  const { fake, review, call, status } = setup(), poll = Promise.withResolvers();
  fake.step = ({ action }, t) => t.type === 'node' && action === 'start' ? running : success;
  fake.pause = () => poll.promise;
  const { id } = await call('start', request(await review()));
  for (const invalid of [
    { id }, { completed: 1 }, { id: 'wrong', completed: 1 }, { id, completed: -1 },
    { id, completed: '1' }, { id, completed: 0.1 }, { id, completed: 129 }, { id, completed: 1, extra: 1 },
  ]) await assert.rejects(call('status', invalid), { status: 400 });
  const logs = job => job.targets.map(t => t.log);
  const partial = await status({ id, completed: 128 });
  assert.deepEqual(logs(partial), [undefined, running.log]);
  assert.deepEqual(states(partial), ['succeeded', 'running']);
  assert.deepEqual(logs(await status({ id, completed: 0 })), [success.log, running.log]);
  poll.resolve();
  assert.deepEqual(logs(await status({ id, completed: 1 })), [undefined, success.log]);
  assert.deepEqual(logs(await status({ id, completed: 2 })), [undefined, undefined]);
  assert.deepEqual(logs(await status({ id: '0'.repeat(32), completed: 2 })), [success.log, success.log]);
  assert.deepEqual(logs(await status()), [success.log, success.log]);
});
