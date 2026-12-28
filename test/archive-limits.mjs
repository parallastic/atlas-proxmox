import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import {
  applyArchiveLimits, maxEntries, maxBytes, maxOverhead, maxArchive, maxDepth, formatLimit,
} from '../public/archive-limits.js';
import { buildArchive, packZip, unpackZip } from '../public/archive.js';
import { packTar, unpackTar } from '../public/tar.js';
import { archiveJob, collectEntries, planEntries, readArchiveStream } from '../public/packing.js';
import { checkDestination, filePlan, groupPlan } from '../public/file-tree.js';
import { droppedItems, pickedFolders } from '../public/local-folders.js';

const file = (path, text = 'abc') => ({ path, directory: false, blob: new Blob([text]) });
const settings = () => [maxEntries, maxBytes, maxOverhead, maxDepth, maxArchive];
const defaults = [100_000, 8 * 1024 ** 3, 256 * 1024 ** 2, 32, 8.25 * 1024 ** 3];
const unlimited = { maxEntries: 0, maxBytes: 0, maxOverhead: 0, maxDepth: 0 };
afterEach(() => applyArchiveLimits());

test('replacing the policy updates imported limits and resets missing or invalid fields', () => {
  assert.deepEqual(settings(), defaults);
  applyArchiveLimits({ maxEntries: 3, maxBytes: 12, maxOverhead: 20, maxDepth: 1 });
  assert.deepEqual(settings(), [3, 12, 20, 1, 32]);
  assert.equal(formatLimit(maxDepth, 'levels'), '1 level');
  assert.equal(formatLimit(maxArchive, 'bytes'), '32 bytes');
  applyArchiveLimits({ maxEntries: 4 });
  assert.deepEqual(settings(), [4, ...defaults.slice(1)]);
  assert.equal(formatLimit(maxArchive, 'bytes'), '8.25 GiB');
  applyArchiveLimits({ maxEntries: -1, maxBytes: '0', maxOverhead: 0.5, maxDepth: 2 ** 53 });
  assert.deepEqual(settings(), defaults);
  applyArchiveLimits(unlimited);
  assert.ok(settings().every(value => value === Number.MAX_SAFE_INTEGER && formatLimit(value) === 'unlimited'));
  applyArchiveLimits({ maxBytes: Number.MAX_SAFE_INTEGER - 1, maxOverhead: 10 });
  assert.equal(maxArchive, Number.MAX_SAFE_INTEGER);
  applyArchiveLimits(null);
  assert.deepEqual(settings(), defaults);
});

for (const [name, pack, unpack] of [
  ['ZIP', packZip, unpackZip],
  ['TAR', packTar, unpackTar],
  ['TAR.GZ', rows => packTar(rows, true), blob => unpackTar(blob, true)],
]) {
  test(name + ' enforces changed item, content, depth and header limits in both directions', async () => {
    const rows = [file('a'), file('d/b')];
    const archive = await pack(rows);
    const checkBoth = async (settings, message) => {
      applyArchiveLimits(settings);
      await assert.rejects(pack(rows), message);
      await assert.rejects(unpack(archive), message);
    };
    await checkBoth({ maxEntries: 1 }, /1 (entry|item)/);
    await checkBoth({ maxDepth: 1 }, /1 level/);
    await checkBoth({ maxBytes: 5, maxOverhead: 0 }, /5 bytes/);
    await checkBoth({ maxBytes: 0, maxOverhead: 21 }, /21 bytes/);
    applyArchiveLimits({ maxEntries: 3, maxDepth: 2, maxBytes: 6, maxOverhead: 4096 });
    assert.equal((await unpack(await pack(rows))).length, 2);
    applyArchiveLimits(unlimited);
    const deep = file('d/'.repeat(33) + 'x');
    assert.equal((await unpack(await pack([deep])))[0].path, deep.path);
    assert.equal(planEntries([deep]).length, 34);
    applyArchiveLimits();
    await assert.rejects(pack([deep]), /32 levels/);
  });

  test(name + ' charges inferred folders before opening payloads or creating the extraction root', async () => {
    const rows = [file('d/.hidden'), file('d/b')];
    const archive = await pack(rows);
    const source = [{ type: 'file', name: 'test.' + name.toLowerCase(), size: archive.size }];
    const written = [];
    const io = {
      listing: [], check() {}, progress() {}, validate() {}, read: () => archive,
      mkdir: path => written.push(path), write: path => written.push(path),
    };
    applyArchiveLimits({ maxEntries: 2 });
    await assert.rejects(pack(rows), /2 items/);
    await assert.rejects(unpack(archive), /2 items/);
    await assert.rejects(archiveJob(source, { extract: true, name: 'out' }, io), /2 items/);
    assert.deepEqual(written, []);
    applyArchiveLimits({ maxEntries: 3 });
    const lateParent = [...rows, { path: 'd', directory: true }];
    assert.equal((await unpack(await pack(lateParent))).length, 3);
    await archiveJob(source, { extract: true, name: 'out' }, io);
    assert.deepEqual(written, ['out', 'out/d', 'out/d/.hidden', 'out/d/b']);
    applyArchiveLimits(unlimited);
    for (const path of ['../file', 'dir//file', 'a／b', 'dir/' + 'x'.repeat(256)])
      await assert.rejects(pack([file(path)]), /Unsafe|255/);
  });
}

test('gzip header checks stop expansion early even with one quota disabled and split headers', async () => {
  const source = new Uint8Array(await (await packTar([file('a'), file('b')])).arrayBuffer());
  for (const [settings, error] of [
    [{ maxBytes: 5, maxOverhead: 0 }, /5 bytes/],
    [{ maxBytes: 0, maxOverhead: 1500 }, /1,500 bytes/],
  ]) {
    applyArchiveLimits(settings);
    const chunks = [source.slice(0, 1), source.slice(1, 125), source.slice(125, 1100), source.slice(1100, 1536)];
    let stopped = false;
    const reader = {
      async read() {
        assert.ok(chunks.length, 'must stop before reading the second payload');
        return { value: chunks.shift(), done: false };
      },
      async cancel() { stopped = true; },
    };
    const stream = () => ({ pipeThrough: () => ({ getReader: () => reader }) });
    await assert.rejects(unpackTar({ size: 100, stream }, true), error);
    assert.equal(stopped, true);
  }
});

test('flat ZIP and archive preflight enforce small and exact byte budgets before reading or writing', async () => {
  const input = new File(['abc'], 'x');
  const archive = await buildArchive([input]);
  const headers = archive.size - input.size;
  applyArchiveLimits({ maxBytes: 3, maxOverhead: headers, maxEntries: 1 });
  assert.equal((await buildArchive([input])).size, archive.size);
  await assert.rejects(buildArchive([input, input]), /1 entry/);
  applyArchiveLimits({ maxBytes: 2 });
  await assert.rejects(buildArchive([input]), /2 bytes/);
  const io = { check() {}, progress() {}, listing: [], read: () => assert.fail('read before validation') };
  await assert.rejects(collectEntries([{ type: 'file', name: 'x', size: 3 }], io), /2 bytes/);
  assert.throws(() => planEntries([file('x')]), /2 bytes/);
  applyArchiveLimits({ maxBytes: 3, maxOverhead: headers - 1 });
  await assert.rejects(buildArchive([input]), /headers/);
  await assert.rejects(archiveJob([{ type: 'file', name: 'input.zip', size: archive.size }],
    { name: 'out', extract: true }, io), new RegExp((archive.size - 1) + ' bytes'));
});

test('folder plans, uploads, destinations and implicit archive parents include folders in the item count', async () => {
  const nested = Object.defineProperty(new File(['abc'], 'x'), 'webkitRelativePath', { value: 'r/d/x' });
  const roots = [{ type: 'dir', name: 'r' }];
  const io = { check() {}, progress() {}, list: cwd => ({ cwd, entries: cwd === '/r' ?
    [{ type: 'dir', name: 'd' }] : [{ type: 'file', name: 'x', size: 3 }] }) };
  applyArchiveLimits({ maxEntries: 3, maxBytes: 1, maxDepth: 1 });
  // Ordinary folder uploads and copies use their connection's byte limits.
  const plan = await filePlan('/', roots, io);
  const items = pickedFolders([nested]);
  assert.equal(groupPlan(plan, 3)[0].size, 3);
  checkDestination('/', items, false);
  applyArchiveLimits({ maxEntries: 2 });
  await assert.rejects(filePlan('/', roots, io), /2 items/);
  assert.throws(() => groupPlan(plan, 3), /2 items/);
  assert.throws(() => checkDestination('/', items, false), /2 items/);
  assert.throws(() => pickedFolders([nested]), /2 items/);
  await assert.rejects(droppedItems({ files: [nested, nested, nested] }), /2 items/);
  assert.throws(() => planEntries([file('r/d/x')]), /2 items/);
});

test('removing optional caps retains safe arithmetic, connection, TAR and path constraints', async () => {
  applyArchiveLimits(unlimited);
  const large = file('large');
  Object.defineProperty(large.blob, 'size', { value: Number.MAX_SAFE_INTEGER });
  assert.throws(() => planEntries([large, file('other')]), /size/);
  await assert.rejects(packZip([large, file('other')]), /size/);
  await assert.rejects(packTar([large]), /Use ZIP/);
  assert.throws(() => planEntries([file('a')], 1), /connection/);
  assert.throws(() => planEntries([file('../x')]), /Unsafe/);
  assert.throws(() => planEntries([file('x/'.repeat(1024) + 'y')]), /long/);
  assert.throws(() => groupPlan([Number.MAX_SAFE_INTEGER, 1].map((size, i) =>
    ({ relative: String(i), item: { size, name: String(i) } })), Infinity), /total/);
});

test('unbounded directory walks still stop at unsupported source paths and invalid download sizes', async () => {
  applyArchiveLimits(unlimited);
  const sub = [{ name: 'x'.repeat(255), type: 'dir' }];
  let reads = 0;
  await assert.rejects(filePlan('/', sub, {
    check() {}, progress() {},
    list(cwd) {
      assert.ok(++reads <= 16);
      return { cwd, entries: sub };
    },
  }), /too long/);
  assert.equal(reads, 16);
  const picked = new File([], 'x');
  Object.defineProperty(picked, 'webkitRelativePath', { value: '子/'.repeat(1024) + 'x' });
  assert.throws(() => pickedFolders([picked]), /too long/);
  for (const size of [-1, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity])
    await assert.rejects(readArchiveStream('a'.repeat(48), size, () => {}), /size/);
});

test('flat ZIP refuses an oversized iterable before consuming its tail', async () => {
  applyArchiveLimits({ maxEntries: 1 });
  function* files() {
    yield new File([], 'a');
    yield new File([], 'b');
    assert.fail('read beyond the configured item count');
  }
  await assert.rejects(buildArchive(files()), /1 entry/);
});
