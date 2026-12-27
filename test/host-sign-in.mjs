import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createHostSignIn } from '../src/host-sign-in.mjs';

const root = 'root@pam', operator = 'admin@pam';
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-sign-in-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ATLAS_ACCESS_POLICY: join(dir, 'host-access.json'), FILE_SESSION_NODE: 'first' };
  const path = env.ATLAS_ACCESS_POLICY + '.sign-in';
  const endpoint = { host: '192.0.2.25', port: 22, hostKey: 'SHA256:' + 'a'.repeat(43) };
  const targets = new Map([
    ['node:first', { ...endpoint, node: 'first' }],
    ['node:second', { ...endpoint, node: 'second' }],
    ['node:third', { ...endpoint, host: 'third.example', node: 'third' }],
    ['lxc:101', { ...endpoint, node: 'second', container: 101 }],
    [102, endpoint],
  ]);
  const create = overrides => createHostSignIn({
    env, base: 'https://pve.example:8006', targets,
    check(ok, status, message) { if (!ok) throw Object.assign(Error(message), { status }); },
    ...overrides,
  });
  return { create, dir, env, targets, path, endpoint };
}

test('connections are remembered per exact PAM account and pinned node, with independent revocation', t => {
  const { create, path, dir, endpoint } = fixture(t);
  const store = create();
  assert.ok(store.enabled);
  assert.deepEqual(store.nodes(root), []);
  assert.deepEqual(store.set(root, 'second', true), ['second']);
  assert.deepEqual(store.set(operator, 'third', true), ['third']);
  assert.deepEqual(store.set(root, 'third', true), ['second', 'third']);
  const saved = readFileSync(path, 'utf8');
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(dir), ['host-access.json.sign-in']);
  assert.ok(!saved.includes(endpoint.host) && !saved.includes(endpoint.hostKey) && !saved.includes('.example'));
  const reopened = create();
  assert.deepEqual(reopened.nodes(root), ['second', 'third']);
  assert.deepEqual(reopened.nodes(operator), ['third']);
  assert.deepEqual(reopened.nodes('admin@pve'), []);
  assert.deepEqual(reopened.set(root, 'third', false), ['second']);
  assert.deepEqual(create().nodes(root), ['second']);
  assert.deepEqual(create().nodes(operator), ['third']);
});

test('automatic host consent cannot cross accounts, origins or changed SSH targets', t => {
  const { create, targets } = fixture(t);
  const store = create();
  for (const [user, node, enabled] of [
    ['admin@pve', 'second', true], ['admin', 'second', true], [root, 'second', 1],
    [root, 'first', true], [root, 'missing', true], [root, 'lxc:101', true], [root, 102, true],
  ]) assert.throws(() => store.set(user, node, enabled), { status: 400 });
  store.set(root, 'second', true);
  store.set(root, 'third', true);
  assert.deepEqual(create({ base: 'https://other.example:8006' }).nodes(root), []);
  for (const change of [{ host: '192.0.2.2' }, { port: 2022 }, { hostKey: 'SHA256:' + 'b'.repeat(43) }]) {
    const changed = new Map(targets);
    changed.set('node:second', { ...targets.get('node:second'), ...change });
    assert.deepEqual(create({ targets: changed }).nodes(root), ['third']);
  }
  targets.delete('node:second');
  assert.deepEqual(create().nodes(root), ['third']);
});

test('absent or unsafe paths disable only the optional sign-in store', t => {
  const { create, env, path, dir } = fixture(t);
  const unavailable = store => {
    assert.equal(store.enabled, false);
    assert.deepEqual(store.nodes(root), []);
    assert.throws(() => store.set(root, 'second', true), { status: 409 });
  };
  unavailable(create({ env: {} }));
  unavailable(create({ env: { ATLAS_ACCESS_POLICY: 'local.json' } }));
  for (const field of ['SFTP_TARGETS_FILE', 'ATLAS_FILE_POLICY', 'PVE_CA_FILE', 'ATLAS_RELEASE_FILE'])
    unavailable(create({ env: { ...env, [field]: path } }));
  const other = join(dir, 'other');
  writeFileSync(other, '[]', { mode: 0o600 });
  symlinkSync(other, path);
  unavailable(create());
  assert.equal(readFileSync(other, 'utf8'), '[]');
});

test('private storage rejects malformed, duplicate and relabelled grants without overwriting them', t => {
  const { create, path } = fixture(t);
  create().set(root, 'second', true);
  const [row] = JSON.parse(readFileSync(path, 'utf8'));
  for (const invalid of ['{', '{}', '[null]', JSON.stringify([row, row]), JSON.stringify([row, [root, 'third', 'bad']])]) {
    writeFileSync(path, invalid);
    const store = create();
    assert.equal(store.enabled, false);
    assert.deepEqual(store.nodes(root), []);
    assert.equal(readFileSync(path, 'utf8'), invalid);
  }
  writeFileSync(path, JSON.stringify([[operator, row[1], row[2]], [root, 'third', row[2]]]));
  assert.deepEqual(create().nodes(operator), []);
  assert.deepEqual(create().nodes(root), []);
  chmodSync(path, 0o644);
  assert.equal(create().enabled, false);
});

test('a failed atomic write disables additional sign-in and cleans temporary files', t => {
  const { create, path, dir } = fixture(t);
  const store = create();
  store.set(root, 'second', true);
  rmSync(path);
  mkdirSync(path);
  assert.throws(() => store.set(root, 'second', false), { status: 500 });
  assert.deepEqual(store.nodes(root), []);
  assert.equal(store.enabled, false);
  assert.deepEqual(readdirSync(dir), ['host-access.json.sign-in']);
});
