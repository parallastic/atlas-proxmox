import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { syncBuiltinESMExports } from 'node:module';
import fs from 'node:fs/promises';
import { readAtlasRelease, requestAtlasReleaseCheck } from '../src/release.mjs';

const installed = JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version;
const [major, minor, patch] = installed.split('.').map(Number);
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-release-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'release.json');
  const checkedAt = Date.now();
  t.mock.method(Date, 'now', () => checkedAt);
  const record = {
    latest: installed,
    checkedAt,
    commit: 'c'.repeat(40),
    node: 'node-2',
    vmid: 203,
    mode: 'lxc',
  };
  const update = (fields) => {
    writeFileSync(path, JSON.stringify({ ...record, ...fields }));
    return readAtlasRelease(path);
  };
  return { record, update, path, dir };
}

test('compares stable release numbers with the running package and exposes only expected fields', async (t) => {
  const { record, update } = fixture(t);
  assert.deepEqual(await update({ debug: 'internal' }), { installed, status: 'current', ...record });
  for (const latest of [`${major + 1}.0.0`, `${major}.${minor + 10}.0`, `${major}.${minor}.${patch + 10}`]) {
    for (const mode of ['native', 'compose', 'lxc']) {
      const fields = { latest, mode, node: null, vmid: null };
      assert.deepEqual(await update(fields), { installed, status: 'available', ...record, ...fields });
    }
  }
  assert.equal((await update({ latest: '0.0.0' })).status, 'ahead');
});

test('disabled, stale and failed upstream checks never offer an update or expose a command target', async (t) => {
  const { record, update, path } = fixture(t);
  const empty = {
    installed,
    latest: null,
    commit: null,
    checkedAt: null,
    mode: null,
    node: null,
    vmid: null,
  };
  for (const file of [path, 'off'])
    assert.deepEqual(await readAtlasRelease(file), { ...empty, status: 'disabled' });
  const checkedAt = record.checkedAt - 3 * 60 * 60 * 1000;
  assert.equal((await update({ checkedAt })).status, 'current');
  assert.deepEqual(await update({ checkedAt: checkedAt - 1 }), {
    ...empty,
    status: 'stale',
    checkedAt: checkedAt - 1,
  });
  writeFileSync(path, JSON.stringify({ error: true, checkedAt, detail: 'internal' }));
  assert.deepEqual(await readAtlasRelease(path), { ...empty, status: 'unavailable', checkedAt });
  for (const fields of [
    { checkedAt: record.checkedAt + 1 },
    { checkedAt: null },
    { checkedAt: 1.5 },
    { node: null },
    { vmid: null },
    { vmid: '203' },
    { vmid: 99 },
    { vmid: 1e9 },
    { vmid: 300.5 },
    { node: '-bad' },
    { node: 'node\n' },
    { node: 'a'.repeat(64) },
    { mode: 'git' },
    { commit: 'A'.repeat(40) },
    { commit: 'f'.repeat(39) },
    { commit: '0'.repeat(40) },
    { commit: 'a'.repeat(40) + ' extra' },
    { commit: ['b'.repeat(40)] },
    { error: 'error' },
    ...['v5.0.0', '5.00.0', '5.0.0-rc.1', '5.0.0+abc', '6.1', '9007199254740992.0.0', 8].map((latest) => ({
      latest,
    })),
  ])
    assert.deepEqual(await update(fields), { ...empty, status: 'unavailable' }, JSON.stringify(fields));
});

test('rejects invalid JSON, oversized files, directories, and links even to valid status files', async (t) => {
  const { dir, path, update } = fixture(t);
  for (const text of ['', 'invalid', '[]', 'null', '{"error":"private"}']) {
    writeFileSync(path, text);
    assert.equal((await readAtlasRelease(path)).status, 'unavailable');
  }
  assert.equal((await update({ debug: 'a'.repeat(4096) })).status, 'unavailable');
  assert.equal((await update({})).status, 'current');
  symlinkSync(path, join(dir, 'link'));
  symlinkSync(dir, join(dir, 'alias'));
  for (const file of [dir, join(dir, 'link'), join(dir, 'alias', 'release.json'), 'relative.json'])
    assert.equal((await readAtlasRelease(file)).status, 'unavailable');
});

test('new checkers describe trust and never offer source commands for a tag behind main', async (t) => {
  const { record, update, path } = fixture(t);
  const signed = { helper: 2, signed: true, docsOnly: true, latest: (major + 1) + '.0.0' };
  assert.deepEqual(await update(signed), { ...record, ...signed, status: 'available', installed });
  for (const mode of ['native', 'compose']) {
    const result = await update({ ...signed, mode, vmid: null, node: null });
    assert.equal(result.status, 'pending');
    assert.equal(result.commit, null);
  }
  for (const fields of [{ signed:'yes' }, { helper:9 }, { docsOnly:2 }, { signed:false }, { mode:'native' }]) {
    const result = await update({ ...signed, ...fields });
    assert.equal(result.status, 'unavailable');
    assert.equal(result.commit, null);
  }
  const failure = await update({ helper: 2, error: true, reason: 'signature', detail: 'hidden' });
  assert.equal(failure.reason, 'signature');
  assert.equal(failure.commit, null);
  assert.ok(!Object.hasOwn(failure, 'detail'));
  assert.ok(!Object.hasOwn(await update({ helper: 2, error: true, reason: 'secret' }), 'reason'));
  assert.deepEqual(await requestAtlasReleaseCheck(path), {state:'unavailable'});
  assert.deepEqual(await requestAtlasReleaseCheck('off'), {state:'unavailable'});
});

test('helper 3 accepts signed wizard and standalone releases with an optional validated LXC target', async t => {
  const { record, update } = fixture(t);
  const report = { helper: 3, signed: true, docsOnly: true, latest: (major + 1) + '.0.0', mode: 'native' };
  const none = { node: null, vmid: null };
  for (const mode of ['native', 'lxc']) {
    for (const target of [none, { node: 'node-1', vmid: 100 }]) {
      const fields = { ...report, mode, ...target };
      assert.deepEqual(await update({ ...fields, extra: 'private' }), {
        ...record, ...fields, status: 'available', installed,
      });
    }
    const pending = await update({ ...report, mode, signed: false, docsOnly: false });
    assert.equal(pending.status, 'pending');
    assert.equal(pending.helper, 3);
    assert.equal(pending.commit, null);
    assert.equal(pending.node, null);
  }
  const compose = { ...report, ...none, mode: 'compose' };
  assert.equal((await update(compose)).status, 'pending');
  assert.equal((await update({ ...compose, docsOnly: false })).status, 'available');
  for (const bad of [
    { helper: 2 }, { helper: '3' }, { mode: 'compose' }, { node: null }, { vmid: null },
    { node: 'node.1' }, { vmid: '111' }, { vmid: 0 }, { signed: false }, { signed: undefined },
    { docsOnly: undefined }, { commit: '0'.repeat(40) }, { node: undefined, vmid: undefined },
  ]) {
    const result = await update({ ...report, ...bad });
    assert.equal(result.status, 'unavailable', JSON.stringify(bad));
    assert.equal(result.commit, null);
  }
  const failure = await update({ helper: 3, error: true, reason: 'connection' });
  assert.equal(failure.reason, 'connection');
  assert.equal(failure.helper, 3);
  const stale = await update({ ...report, checkedAt: record.checkedAt - 3 * 60 * 60 * 1000 - 1 });
  assert.equal(stale.status, 'stale');
  assert.equal(stale.helper, 3);
  assert.equal(stale.commit, null);
});

test('Enter confirmation is advertised only by a supporting LXC helper', async t => {
  const { update } = fixture(t);
  const base = { node: null, vmid: null, signed: true, docsOnly: false, enterToConfirm: true };
  for (const [mode, helper] of [['native', 3], ['lxc', 2]]) {
    const fields = { ...base, mode, helper };
    assert.equal((await update(fields)).enterToConfirm, true);
    for (const value of [false, undefined, 'true', 1])
      assert.equal((await update({ ...fields, enterToConfirm: value })).enterToConfirm, undefined);
  }
  for (const [mode, helper] of [['compose', 2], ['native', 2], ['lxc', undefined]])
    assert.equal((await update({ ...base, mode, helper })).enterToConfirm, undefined);
});

test('manual checks only signal the designated local file and share a cooldown', async (t) => {
  // Substitute the system files entirely. Never read or signal the installed service.
  const cache = '/var/cache/atlas-release/status.json';
  const trigger = '/var/lib/atlas-release-trigger/check';
  const now = Date.now();
  let clock = now, owner = 0;
  const data = { helper: 2, checkedAt: now, reason: 'connection', error: true };
  const writes = [];
  const read = {
    stat: async () => ({isFile:()=>true, size:Buffer.byteLength(JSON.stringify(data))}),
    read: async buf => ({bytesRead:buf.write(JSON.stringify(data))}),
    close: async () => {},
  };
  const file = {
    stat: async () => ({isFile:()=>true, mode:0o100620, uid:owner, nlink:1}),
    write: async (...args) => writes.push(args),
    close: async () => {},
  };
  t.mock.method(Date, 'now', () => clock);
  t.mock.method(fs, 'realpath', async p => p);
  t.mock.method(fs, 'access', async p => assert.equal(p, trigger));
  t.mock.method(fs, 'open', async (p, flags) => {
    assert.ok(flags & fs.constants.O_NOFOLLOW);
    if (p === cache) return read;
    assert.equal(p, trigger);
    assert.ok(flags & fs.constants.O_WRONLY);
    return file;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  assert.equal((await readAtlasRelease()).manual, true);
  Object.assign(data, { helper: 3, error: undefined, signed: true, docsOnly: true,
    latest: (major + 1) + '.0.0', mode: 'native', node: null, vmid: null, commit: 'a'.repeat(40) });
  const result = await readAtlasRelease();
  assert.equal(result.helper, 3);
  assert.equal(result.manual, true);
  assert.equal(result.status, 'available');
  assert.deepEqual(await requestAtlasReleaseCheck(), {state:'cooldown',retryAfter:60});
  clock += 61000;
  assert.deepEqual(await requestAtlasReleaseCheck(), {state:'queued'});
  assert.deepEqual(await requestAtlasReleaseCheck(), {state:'cooldown',retryAfter:60});
  clock += 61000;
  owner = 12;
  assert.deepEqual(await requestAtlasReleaseCheck(), {state:'unavailable'});
  assert.deepEqual(writes, [['1',0,'utf8']]);
});
