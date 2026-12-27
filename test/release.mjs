import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readAtlasRelease } from '../src/release.mjs';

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
