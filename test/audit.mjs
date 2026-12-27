import test from 'node:test';
import assert from 'node:assert/strict';
import { createAudit } from '../src/audit.mjs';

function setup() {
  const entries = [];
  const audit = createAudit((line) => {
    entries.push(JSON.parse(line));
  });
  function begin(path, body = {}) {
    const req = { method: 'POST', headers: { cookie: 'secret-cookie' } };
    audit.begin(req, '/api/' + path, () => ({ username: 'operator@pam', ticket: 'secret-ticket' }));
    audit.fields(req, body);
    return req;
  }
  return { audit, begin, entries };
}

test('machine power audit records all supported commands without accepting arbitrary strings', () => {
  const { audit, begin, entries } = setup();
  const actions = ['start', 'shutdown', 'reboot', 'stop', 'reset', 'suspend', 'resume'];
  for (const action of actions) audit.finish(begin('power', { node: 'lab', vmid: 205, action }), 200);
  audit.finish(begin('power', { node: 'lab', vmid: 205, action: 'unknown-command' }), 400);
  assert.deepEqual(entries.map(e => e.action), [...actions, undefined]);
  assert.ok(entries.every(e => e.event === 'machine.power' && e.node === 'lab' && e.target === '205'));
});

test('node sign-in audit records only the account, node and approved action', () => {
  const { audit, begin, entries } = setup();
  for (const enabled of [true, false, 'secret-value']) {
    const req = begin('host-sign-in', { node: 'lab', enabled, password: 'secret-password' });
    audit.finish(req, typeof enabled === 'boolean' ? 200 : 400);
  }
  assert.deepEqual(entries.map(e => e.action), ['enable', 'disable', undefined]);
  assert.ok(entries.every(e => e.event === 'policy.sign-in' && e.node === 'lab' && e.actor === 'operator@pam'));
  assert.doesNotMatch(JSON.stringify(entries), /secret/);
});

test('sign-ins distinguish attempted, challenged, verified and throttled identities', () => {
  const { audit, begin, entries } = setup();
  const body = { username: 'owner@pam', password: 'secret-password', otp: 'secret-otp' };
  for (const [status, result] of [[200, { tfa: true }], [401], [429], [200, { username: body.username }]]) {
    const req = begin('login', body);
    audit.login(req, body.username);
    audit.finish(req, status, result);
  }
  const bad = begin('login');
  audit.login(bad, 'secret\n@pam');
  audit.finish(bad, 400);
  audit.finish(begin('logout'), 200);
  assert.deepEqual(
    entries.map((r) => r.outcome),
    ['challenge', 'failed', 'throttled', 'success', 'failed', 'success'],
  );
  assert.equal(entries[0].claimed, 'owner@pam');
  assert.equal(entries[2].actor, undefined);
  assert.equal(entries[3].actor, 'owner@pam');
  assert.equal(entries[3].claimed, undefined);
  assert.equal(entries[4].claimed, undefined);
  assert.equal(entries[5].actor, 'operator@pam');
  assert.doesNotMatch(JSON.stringify(entries), /secret/);
});

test('concurrent mutations include the actor and target once, with no paths, raw errors or credentials', () => {
  const { audit, begin, entries } = setup();
  const transfer = begin('sftp/finish', { vmid: 'lxc:101', path: '/secret', token: 'secret-token' });
  const edit = begin('vmfiles/write', { node: 'cluster-1', vmid: 202, data: 'secret-data' });
  const reset = begin('manage/password', { userid: 'colleague@pve', password: 'secret-password' });
  audit.finish(edit, 403, { error: 'secret-cause' });
  audit.finish(reset, 200);
  audit.finish(transfer, 200);
  audit.finish(transfer, 200);
  audit.finish(begin('upload/finish'), 200, { state: 'sending', id: 'secret-token' });
  assert.deepEqual(
    entries.map((r) => [r.event, r.target, r.outcome]),
    [
      ['file.vm.write', '202', 'failed'],
      ['user.password', undefined, 'success'],
      ['file.sftp.commit', 'lxc:101', 'success'],
      ['storage.upload', undefined, 'accepted'],
    ],
  );
  assert.equal(entries[1].subject, 'colleague@pve');
  assert.ok(entries.every((r) => r.actor === 'operator@pam' && r.source === 'atlas-audit'));
  assert.doesNotMatch(JSON.stringify(entries), /secret/);
});

test('only committed or attempted changes are logged on mixed read and write endpoints', () => {
  const { audit, begin, entries } = setup();
  for (const path of [
    'sftp/read',
    'sftp/list',
    'upload/chunk',
    'file-chunk/secret/0',
    'host-session',
    'file-access',
    'host-access',
    'infrastructure',
    'recovery',
    'disk-growth',
    'operations',
    'activity',
    'unknown/secret',
  ])
    audit.finish(begin(path), 200);
  assert.deepEqual(entries, []);
  audit.finish(begin('file-access', { vmid: 101, mode: 'read', revision: 'secret' }), 200);
  audit.finish(begin('host-access', { rows: ['secret'] }), 409);
  audit.finish(begin('recovery', { action: 'restore', token: 'secret', vmid: 101 }), 200, {
    state: 'running',
  });
  assert.deepEqual(
    entries.map((r) => r.event),
    ['policy.files', 'policy.host', 'machine.recovery'],
  );
  assert.equal(entries[0].mode, 'read');
  assert.equal(entries[2].action, 'restore');
  assert.equal(entries[2].outcome, 'accepted');
  assert.doesNotMatch(JSON.stringify(entries), /secret/);
});

test('journal write failures do not break completed operations', () => {
  const audit = createAudit(() => {
    throw Error('journal unavailable');
  });
  const req = { method: 'POST' };
  audit.begin(req, '/api/sftp/delete', () => ({ username: 'admin@pam' }));
  audit.fields(req, { vmid: 'node:cluster-1' });
  assert.doesNotThrow(() => audit.finish(req, 200));
});
