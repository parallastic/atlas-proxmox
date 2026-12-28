import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTransferLimits } from '../src/transfers.mjs';
import { createAudit } from '../src/audit.mjs';

const owner = { username: 'root@pam' };
const check = (ok, status, message) => {
  if (!ok) throw Object.assign(Error(message), { status });
};
const create = env => createTransferLimits({ env, check, isActive: s => s === owner });
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-limits-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const base = join(dir, 'files.json');
  return { dir, base, path: base + '.transfers' };
}

test('only overrides persist, including explicit zero, and revised settings cannot be overwritten by a stale form', t => {
  const { dir, base, path } = fixture(t);
  const env = { ATLAS_FILE_POLICY: base, UPLOAD_MAX_BYTES: '500' };
  const policy = create(env);
  const { revision } = policy.view(owner).transferLimits;
  const body = { revision, uploadMaxBytes: 500, listingMaxEntries: 0 };
  assert.throws(() => policy.handle({ ...owner }, body), { status: 401 });
  for (const value of [-1, 1.5, null, false, '5', [], {}, Number.MAX_SAFE_INTEGER + 1]) {
    for (const k of ['uploadMaxBytes', 'listingMaxEntries'])
      assert.throws(() => policy.handle(owner, { ...body, [k]: value }), { status: 400 });
  }
  assert.deepEqual(readdirSync(dir), []);
  const updated = policy.handle(owner, body);
  assert.deepEqual(JSON.parse(readFileSync(path)), { listingMaxEntries: 0 });
  assert.deepEqual(readdirSync(dir), ['files.json.transfers']);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.throws(() => policy.handle(owner, body), { status: 409 });
  const other = create({ ...env, UPLOAD_MAX_BYTES: '999' });
  assert.equal(other.uploadMaxBytes, 999);
  assert.equal(other.listingMaxEntries, 0);
  const otherRevision = other.view(owner).transferLimits.revision;
  other.handle(owner, { revision: otherRevision, uploadMaxBytes: 0, listingMaxEntries: 100000 });
  assert.throws(() => policy.handle(owner, { ...body, revision: updated.transferLimits.revision }), { status: 409 });
  assert.deepEqual(JSON.parse(readFileSync(path)), { uploadMaxBytes: 0 });
  assert.equal(create(env).uploadMaxBytes, 0);
});

test('missing or unsafe settings storage does not accept writes or overwrite another file', t => {
  const { dir, base, path } = fixture(t);
  assert.equal(create({}).view(owner).transferLimits.enabled, false);
  assert.equal(create({ ATLAS_ACCESS_POLICY: base }).view(owner).transferLimits.enabled, true);
  const env = { ATLAS_FILE_POLICY: base };
  assert.throws(() => create({ ...env, SFTP_TARGETS_FILE: path }), /separate/);
  const policy = create(env);
  const { revision } = policy.view(owner).transferLimits;
  const edit = () => policy.handle(owner, { revision, uploadMaxBytes: 0, listingMaxEntries: 0 });
  chmodSync(dir, 0o777);
  assert.throws(edit, { status: 409 });
  chmodSync(dir, 0o700);
  writeFileSync(base, 'keep', { mode: 0o600 });
  symlinkSync(base, path);
  assert.throws(edit, { status: 500 });
  assert.equal(readFileSync(base, 'utf8'), 'keep');
  assert.throws(() => create(env), /Cannot load/);
  rmSync(path);
  for (const invalid of ['{', 'null', '[]', '{"invalid":1}', '{"uploadMaxBytes":-1}']) {
    writeFileSync(path, invalid, { mode: 0o600 });
    assert.throws(() => create(env), /Cannot load/);
  }
  assert.equal(policy.uploadMaxBytes, 64 * 1024 ** 3);
  assert.equal(policy.listingMaxEntries, 100000);
});

test('transfer settings survive the native private state link and Compose upload volume layouts', t => {
  const { dir } = fixture(t);
  const native = join(dir, 'atlas');
  const target = join(dir, 'private', 'atlas');
  const spool = join(dir, 'atlas-spool', 'uploads');
  for (const parent of [target, spool]) mkdirSync(parent, { recursive: true, mode: 0o700 });
  symlinkSync(target, native, 'dir');
  for (const folder of [native, spool]) {
    const env = {
      ATLAS_FILE_POLICY: join(folder, 'file-access.json'),
      ATLAS_ACCESS_POLICY: join(folder, 'host-access.json'),
    };
    const before = create(env);
    const { revision, enabled } = before.view(owner).transferLimits;
    assert.equal(enabled, true);
    before.handle(owner, { revision, uploadMaxBytes: 0, listingMaxEntries: 999999 });
    const after = create(env);
    assert.equal(after.uploadMaxBytes, 0);
    assert.equal(after.listingMaxEntries, 999999);
    assert.deepEqual(readdirSync(folder), ['file-access.json.transfers']);
    assert.equal(statSync(folder).mode & 0o777, 0o700);
  }
});

test('transfer policy audit records the actor and outcome without echoing request data', () => {
  const rows = [];
  const audit = createAudit(line => rows.push(JSON.parse(line)));
  for (const status of [200, 403, 409]) {
    const req = { method: 'POST' };
    audit.begin(req, '/api/transfer-limits', () => owner);
    audit.fields(req, { revision: 'secret', vmid: 123, node: 'private' });
    audit.finish(req, status);
  }
  assert.deepEqual(rows.map(row => row.outcome), ['success', 'failed', 'failed']);
  assert.ok(rows.every(row => row.actor === owner.username && row.event === 'policy.transfers'));
  assert.doesNotMatch(JSON.stringify(rows), /secret|target|private/);
});
