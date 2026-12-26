import assert from 'node:assert/strict';
import test from 'node:test';
import { crc32 } from 'node:zlib';
import { buildArchive } from '../public/archive.js';

test('ZIP directory and local records match the original files and independently computed checksums', async () => {
  const when = new Date(2026, 11, 20, 14, 33, 45).getTime();
  const inputs = [
    new File(['123456789'], 'status.txt', { lastModified: when }),
    new File([], 'résumé 東京 🚀.md', { lastModified: 0 }),
    Object.assign(new Blob([new Uint8Array(2 * 1024 ** 2 + 137).fill(201)]), { name: 'large.bin' }),
    new File(['one'], 'future.txt', { lastModified: new Date(2140, 1, 1).getTime() }),
  ];
  const zip = await buildArchive(inputs);
  assert.equal(zip.type, 'application/zip');
  const bytes = Buffer.from(await zip.arrayBuffer());
  const end = bytes.length - 22;
  assert.equal(bytes.readUInt32LE(end), 0x06054b50);
  assert.equal(bytes.readUInt16LE(end + 8), inputs.length);
  assert.equal(bytes.readUInt16LE(end + 10), inputs.length);
  const start = bytes.readUInt32LE(end + 16);
  assert.equal(start + bytes.readUInt32LE(end + 12), end);
  let central = start,
    local = 0;
  for (const file of inputs) {
    assert.equal(bytes.readUInt32LE(central), 0x02014b50);
    assert.equal(bytes.readUInt32LE(central + 42), local);
    assert.equal(bytes.readUInt32LE(local), 0x04034b50);
    assert.equal(bytes.readUInt16LE(local + 6), 0x0800);
    assert.equal(bytes.readUInt16LE(local + 8), 0);
    assert.deepEqual(bytes.subarray(central + 6, central + 30), bytes.subarray(local + 4, local + 28));
    if (file.name === 'status.txt') {
      assert.equal(bytes.readUInt16LE(local + 10), (14 << 11) | (33 << 5) | 22);
      assert.equal(bytes.readUInt16LE(local + 12), (46 << 9) | (12 << 5) | 20);
    }
    if (file.lastModified === 0) assert.equal(bytes.readUInt16LE(local + 12), 33);
    if (file.name === 'future.txt') assert.equal(bytes.readUInt16LE(local + 12), (127 << 9) | (12 << 5) | 31);
    const length = bytes.readUInt16LE(local + 26);
    assert.equal(length, Buffer.byteLength(file.name));
    assert.equal(bytes.toString('utf8', local + 30, local + 30 + length), file.name);
    assert.equal(bytes.toString('utf8', central + 46, central + 46 + length), file.name);
    assert.equal(bytes.readUInt32LE(local + 18), file.size);
    assert.equal(bytes.readUInt32LE(local + 22), file.size);
    const content = Buffer.from(await file.arrayBuffer());
    assert.equal(bytes.readUInt32LE(local + 14), crc32(content));
    assert.deepEqual(bytes.subarray(local + 30 + length, local + 30 + length + file.size), content);
    local += 30 + length + file.size;
    central += 46 + length;
  }
  assert.equal(local, start);
  assert.equal(central, end);
});

test('ZIP rejects traversal, unsafe filename encodings, Windows devices, directories and duplicate names', async () => {
  const item = (name) => Object.assign(new Blob(), { name });
  for (const name of [
    '',
    '..',
    '.',
    '../x',
    'x/../a',
    '..\\file',
    '/root',
    'dir/file',
    'a\0b',
    'x\ny',
    'a:stream',
    'a.',
    'hidden ',
    'COM1.log',
    '?',
    'PRN',
    'fork／name',
    'bad\ud800',
    'é'.repeat(128),
  ])
    await assert.rejects(buildArchive([item(name)]));
  for (const pair of [
    ['a', 'A'],
    ['café', 'CAFE\u0301'],
    ['abc', 'ＡＢＣ'],
  ])
    await assert.rejects(buildArchive(pair.map(item)), /Duplicate/);
  await assert.rejects(buildArchive([Object.assign(item('x'), { webkitRelativePath: 'folder/x' })]), /Folders/);
  await assert.rejects(buildArchive([new Blob()]), /individual files/);
});

test('ZIP validates limits before reading content and accepts 64 files', async () => {
  const items = Array.from({ length: 65 }, (_, i) => new File([], String(i)));
  await assert.rejects(buildArchive([]), /64 files/);
  await assert.rejects(buildArchive(items), /64 files/);
  const blob = await buildArchive(items.slice(0, 64));
  assert.equal(Buffer.from(await blob.slice(-22).arrayBuffer()).readUInt16LE(10), 64);
  const oversized = Object.defineProperty(new File([], 'test'), 'size', { value: 128 * 1024 ** 2 });
  oversized.slice = () => assert.fail('must validate before reading');
  await assert.rejects(buildArchive([oversized, new File(['X'], 'extra')]), /128 MiB/);
});
