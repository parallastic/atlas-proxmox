import assert from 'node:assert/strict';
import test from 'node:test';
import { archiveJob, planEntries, outputName, readArchiveStream } from '../public/packing.js';
import { packZip } from '../public/archive.js';

const file = (path, value = 'abc') => ({ directory: false, path, blob: new Blob([value]) });
const dir = path => ({ path, directory: true });
const source = [{ type: 'dir', name: 'reports' }];
function fixture() {
  const records = new Map([['reports', null], ['reports/a.txt', new Blob(['hello'])], ['reports/empty', null]]);
  const writes = [], downloads = [];
  const store = (name, blob = null) => {
    assert.ok(!records.has(name));
    records.set(name, blob);
    writes.push(name);
  };
  return {
    records, writes, downloads, listing: source, limit: 128 * 1024 ** 2,
    progress() {}, check() {}, validate() {},
    read(path) { return records.get(path); },
    list(folder) {
      return [...records].filter(([path]) => path.startsWith(folder + '/') && !path.slice(folder.length + 1).includes('/'))
        .map(([path, blob]) => ({ type: blob ? 'file' : 'dir', name: path.split('/').at(-1), size: blob?.size }));
    },
    mkdir: store, write: store, download: (name, data) => downloads.push({ name, data }),
  };
}

for (const format of ['zip', 'tar', 'tar.gz']) {
  test('Round trip with nested and empty folders using ' + format, async () => {
    const io = fixture();
    await archiveJob(source, { format, name: 'group' }, io);
    const name = 'group.' + format;
    const items = [{ name, type: 'file', size: io.records.get(name).size }];
    await archiveJob(items, { name: 'restored', extract: true }, io);
    assert.deepEqual(io.writes, [name, 'restored', 'restored/reports', 'restored/reports/a.txt', 'restored/reports/empty']);
    assert.equal(await io.records.get('restored/reports/a.txt').text(), 'hello');
    assert.equal(outputName(items, true, [{name:'group'}]), 'group-2');
    await archiveJob(source, { name: 'download', format, download: true }, io);
    assert.equal(io.downloads[0].name, 'download.' + format);
    assert.equal(io.writes.length, 5);
  });
}

test('Preflight rejects traversal, special names, aliases and file/directory collisions before writing', () => {
  for (const path of ['/absolute', '../escape', 'doc/../escape', 'a//b', 'a/./b', 'a\\..\\b', 'C:/x', 'a:stream',
                      'a/CON.txt', 'aux', '．.', 'a／b', 'a\u202eb', 'a\u0000b', 'a/'.repeat(32) + 'b'])
    assert.throws(() => planEntries([file(path)]), /Unsafe|long/);
  for (const entries of [[file('a'), file('a')], [file('a/b'), file('a')], [dir('d'), dir('d')],
                         [file('a'), file('a/b')], [file('A/b'), file('a/c')], [file('fi'), file('ﬁ')]])
    assert.throws(() => planEntries(entries), /conflict/);
  assert.deepEqual(planEntries([file('folder/doc'), dir('folder')]).map(f => f.path), ['folder', 'folder/doc']);
  assert.throws(() => planEntries([file('a')], 2), /size limit/);
  assert.throws(() => planEntries(Array.from({length: 3126}, (_, k) => file(k + '/x'.repeat(31)))), /100,000/);
});

test('No writes on invalid members, aliases, existing output, special files, cancellation or a changed size', async () => {
  const io = fixture();
  const zip = await packZip([file('ok'), file('A'), file('a')]);
  io.records.set('in.zip', zip);
  const files = [{ type: 'file', name: 'in.zip', size: zip.size }];
  await assert.rejects(archiveJob(files, { name: 'out', extract: true }, io), /conflict|duplicate/i);
  await assert.rejects(archiveJob(files, { name: 'REPORTS', extract: true }, io), /already exists/);
  for (const row of [{ type: 'other', name: 'link' }, { type: 'file', size: 123, name: 'in.zip' }])
    await assert.rejects(archiveJob([row], { format:'tar', name:'test' }, io), /special|changed/);
  io.check = () => { throw Error('Stopped'); };
  await assert.rejects(archiveJob(source, { format: 'zip', name: 'a' }, io), /Stopped/);
  assert.deepEqual(io.writes, []);
});

test('Interrupted extraction reports what remains and never cleans up by deleting files', async () => {
  const io = fixture();
  const zip = await packZip([file('a'), file('b')]);
  io.records.set('in.zip', zip);
  io.write = () => { throw Error('Read only'); };
  await assert.rejects(archiveJob([{ type: 'file', name: 'in.zip', size: zip.size }],
    { name: 'out', extract: true }, io), /partial results.*Read only/);
  assert.deepEqual(io.writes, ['out']);
});

test('Ticketed downloads validate actual bytes and never follow a redirect', async t => {
  const token = 'a'.repeat(48);
  t.mock.method(globalThis, 'fetch', async (path, opts) => {
    assert.equal(path, '/api/file-download/' + token);
    assert.equal(opts.redirect, 'error');
    return new Response('abc', { headers: { 'Content-Length': '3' } });
  });
  assert.equal(await (await readArchiveStream(token, 3, () => {})).text(), 'abc');
  await assert.rejects(readArchiveStream(token, 2, () => {}), /changed/);
  await assert.rejects(readArchiveStream('bad', 3, () => {}), /ticket/);
  globalThis.fetch.mock.mockImplementation(async () => new Response('abc', { headers: { 'Content-Length': '2' } }));
  await assert.rejects(readArchiveStream(token, 2, () => {}), /grew/);
});

test('Explorer extracts thousands of files and implicit folders into a fresh destination', async () => {
  const io = fixture();
  const zip = await packZip(Array.from({length: 2500}, (_, k) => file('assets/' + k + '.txt')));
  io.records.set('project.zip', zip);
  await archiveJob([{ name: 'project.zip', type: 'file', size: zip.size }], { extract: true, name: 'project' }, io);
  assert.equal(io.writes.length, 2502);
  assert.equal(io.writes.at(-1), 'project/assets/2499.txt');
});

test('batch failure stops extraction without retrying or claiming an uncertain count', async () => {
  const io = fixture();
  const zip = await packZip(Array.from({length: 130}, (_, i) => file(String(i))));
  io.records.set('input.zip', zip);
  let batches = 0;
  io.writeBatch = async (folder, files) => {
    assert.equal(folder, 'output');
    assert.equal(files.length, 64);
    if (++batches === 2) throw Error('Connection lost');
  };
  await assert.rejects(archiveJob([{type:'file', name:'input.zip', size:zip.size}],
    {name:'output', extract:true}, io), /Confirmed 64 of 130.*partial results.*Connection lost/);
  assert.equal(batches, 2);
  assert.deepEqual(io.writes, ['output']);
});
