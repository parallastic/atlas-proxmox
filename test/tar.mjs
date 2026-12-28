import { maxEntries, maxBytes, maxOverhead, maxArchive } from '../public/archive-limits.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, statSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { packTar, unpackTar } from '../public/tar.js';

const file = (path, data = '') => ({ path, directory: false, blob: new Blob([data]) });
const folder = path => ({ path, directory: true });
const bytes = async blob => Buffer.from(await blob.arrayBuffer());
const unpack = (data, gzip) => unpackTar(new Blob([data]), gzip);

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-tar-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const name = 'reports/' + '資料'.repeat(19) + '.txt';
const entries = [folder('reports'), folder('empty'), file(name, '東京'), file('blank'), file('record', Buffer.of(0, 255))];
for (const gzip of [false, true]) {
  test('TAR round trip preserves directories, empty files, binary data and UTF-8 paths, gzip=' + gzip, async () => {
    const tar = await packTar(entries, gzip);
    assert.equal(tar.type, gzip ? 'application/gzip' : 'application/x-tar');
    const result = await unpackTar(tar, gzip);
    assert.deepEqual(result.map(({ path, directory }) => [path, directory]), entries.map(e => [e.path, e.directory]));
    for (const [i, entry] of entries.entries())
      if (!entry.directory) assert.deepEqual(await bytes(result[i].blob), await bytes(entry.blob));
  });

  test('system tar can extract archives created in Atlas, gzip=' + gzip, { skip: process.platform === 'win32' }, async t => {
    const cwd = temporary(t);
    const tar = await packTar(entries, gzip);
    execFileSync('tar', [gzip ? '-xzf' : '-xf', '-'], { cwd, input: await bytes(tar) });
    for (const entry of entries) {
      if (entry.directory) assert.ok(statSync(join(cwd, entry.path)).isDirectory());
      else assert.deepEqual(readFileSync(join(cwd, entry.path)), await bytes(entry.blob));
    }
  });
}

for (const format of ['gnu', 'pax', 'ustar']) {
  test('Atlas reads system ' + format + ' archives, directory prefixes and long names',
    { skip: process.platform !== 'linux' }, async t => {
      const cwd = temporary(t);
      const dir = 'd'.repeat(80);
      const path = dir + '/' + (format === 'ustar' ? 'f'.repeat(40) : '漢字'.repeat(30));
      mkdirSync(join(cwd, dir));
      writeFileSync(join(cwd, path), 'hello');
      const data = execFileSync('tar', ['--format=' + format, '-cf', '-', '.'], { cwd });
      const [first, last] = await unpack(data);
      assert.deepEqual(first, folder(dir));
      assert.equal(last.path, path);
      assert.equal(await last.blob.text(), 'hello');
    });
}

function checksum(data, offset = 0) {
  data.fill(32, offset + 148, offset + 156);
  const sum = data.subarray(offset, offset + 512).reduce((n, byte) => n + byte, 0);
  data.write(sum.toString(8).padStart(6, '0') + '\0 ', offset + 148);
  return data;
}

test('reject damaged gzip, checksums, invalid numbers, truncation, non-zero padding and hidden data', async () => {
  const valid = await bytes(await packTar([file('hello', 'world')]));
  for (const data of [
    valid.subarray(0, -512), valid.subarray(0, -1), Buffer.alloc(0),
    Buffer.from(valid).fill(1, 0, 1), Buffer.from(valid).fill(1, 519, 520),
    checksum(Buffer.from(valid).fill(0xff, 0, 1)), checksum(Buffer.from(valid).fill(57, 124, 125)),
    checksum(Buffer.from(valid).fill(1, 257, 258)), Buffer.concat([valid, valid]),
  ]) await assert.rejects(unpack(data), /damaged/);
  const corrupt = gzipSync(valid);
  corrupt[corrupt.length - 5] ^= 1;
  await assert.rejects(unpack(corrupt, true), /gzip/);
  await assert.rejects(unpack(valid, true), /gzip/);
});

test('reject links, devices, sparse records, global metadata and unsafe extended header contents', async () => {
  const valid = await bytes(await packTar([file('hello', 'world')]));
  for (const flag of '1234567gKSM')
    await assert.rejects(unpack(checksum(Buffer.from(valid).fill(flag, 156, 157))));
  await assert.rejects(unpack(checksum(Buffer.from(valid).fill(120, 157, 158))));
  const long = await bytes(await packTar([file(name)]));
  const pax = long.indexOf(' path=');
  assert.ok(pax >= 512);
  await assert.rejects(unpack(Buffer.from(long).fill('size', pax + 1, pax + 5)));
  await assert.rejects(unpack(Buffer.from(long).fill(48, 512, 513)));
  await assert.rejects(unpack(Buffer.from(long).fill('../', pax + 6, pax + 9)));
  await assert.rejects(unpack(Buffer.concat([long.subarray(0, 1024), long])));
  await assert.rejects(unpack(Buffer.concat([long.subarray(0, 1024), Buffer.alloc(1024)])));
});

test('TAR size, overhead and entry limits apply to packing and unpacking', async () => {
  const over = /8 GiB/;
  const oversized = Object.defineProperty(new Blob(), 'size', { value: maxBytes + 1 });
  await assert.rejects(packTar([{ path: 'file', blob: oversized, directory: false }]), over);
  await assert.rejects(packTar([{ ...file('folder', 'body'), directory: true }]), /file or folder/);
  await assert.rejects(unpackTar({ size: maxArchive + 1 }, true), over);
  await assert.rejects(unpackTar({size: maxOverhead + 512, slice: () => new Blob([Buffer.alloc(512)])}), over);
  const data = await bytes(await packTar([file('test')]));
  data.write((maxBytes + 1).toString(8).padStart(11, '0'), 124);
  await assert.rejects(unpack(checksum(data)), over);
  const many = Array.from({ length: 2050 }, (_, i) => folder('folder-' + i));
  for (const gzip of [false, true]) {
    const tar = await packTar(many, gzip);
    assert.equal((await unpackTar(tar, gzip)).length, many.length);
    await assert.rejects(unpackTar(tar, gzip, { check() { throw Error('Cancelled'); } }), /Cancelled/);
  }
  await assert.rejects(packTar(Array(maxEntries + 1)), over);
  const boundary = Object.defineProperty(new Blob(), 'size', { value: maxBytes });
  await assert.rejects(packTar([{ path: 'eight', blob: boundary, directory: false }]), /Use ZIP/);
});

test('TAR stops reading a gzip stream when the decompressed limit is exceeded', async () => {
  let cancelled = false;
  const reader = {
    read: async () => ({ value: { byteLength: maxArchive + 1 } }),
    cancel: async () => { cancelled = true; },
  };
  const stream = () => ({ pipeThrough: () => ({ getReader: () => reader }) });
  await assert.rejects(unpackTar({ size: 1024, stream }, true), /8 GiB/);
  assert.ok(cancelled);
});
