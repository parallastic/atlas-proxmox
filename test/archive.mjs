import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { crc32 } from 'node:zlib';
import { buildArchive, packZip, unpackZip } from '../public/archive.js';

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

const asFile = (path, data) => ({ path, directory: false, blob: new Blob([data]) });
const asFolder = path => ({ path, directory: true });
const pythonZip = (code, input) => execFileSync('python3', [
  '-ISB', '-c', 'import io, sys, zipfile\n' + code,
], { input });

test('ZIP round trips mixed stored and compressed entries, Unicode names, empty directories and files', async () => {
  const entries = [
    asFolder('資料'),
    asFolder('資料/empty'),
    asFile('資料/a.txt', 'repeat'.repeat(10000)),
    asFile('b.bin', Uint8Array.of(0, 1, 255)),
    asFile('empty', ''),
  ];
  const zip = await packZip(entries);
  assert.equal(zip.type, 'application/zip');
  assert.ok(zip.size < 1024);
  const opened = await unpackZip(zip);
  assert.deepEqual(opened.map(({ path, directory }) => ({ path, directory })),
    entries.map(({ path, directory }) => ({ path, directory })));
  for (const [i, { blob, directory }] of opened.entries()) {
    if (directory) assert.equal(blob, undefined);
    else assert.deepEqual(await blob.arrayBuffer(), await entries[i].blob.arrayBuffer());
  }
  pythonZip(`
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as z:
    assert z.testzip() is None
    assert z.namelist() == ['資料/', '資料/empty/', '資料/a.txt', 'b.bin', 'empty']
    assert z.getinfo('資料/empty/').is_dir()
    assert z.getinfo('資料/a.txt').compress_type == zipfile.ZIP_DEFLATED
    assert z.read('資料/a.txt') == b'repeat' * 10000
    assert z.getinfo('b.bin').compress_type == zipfile.ZIP_STORED
    assert z.read('b.bin') == bytes([0, 1, 255])
    assert z.read('empty') == b''
`, Buffer.from(await zip.arrayBuffer()));
  assert.deepEqual(await unpackZip(await packZip([])), []);
  const [flat] = await unpackZip(await buildArchive([new File(['old'], 'file.txt')]));
  assert.equal(await flat.blob.text(), 'old');
});

test('ZIP reads Python zipfile stored and deflated data, comments and streaming descriptors', async () => {
  const zip = pythonZip(`
class Output(io.BytesIO):
    def seek(self, *args):
        raise io.UnsupportedOperation()
out = Output()
with zipfile.ZipFile(out, 'w') as z:
    z.comment = b'archive comment'
    z.writestr('folder/', b'', zipfile.ZIP_DEFLATED)
    z.writestr('folder/é.txt', b'abc' * 10000, zipfile.ZIP_DEFLATED)
    info = zipfile.ZipInfo('plain')
    info.comment = b'file comment'
    info.extra = bytes.fromhex('555405000100000000')
    z.writestr(info, b'xyz')
sys.stdout.buffer.write(out.getvalue())
`);
  const [folder, large, plain] = await unpackZip(new Blob([zip]));
  assert.deepEqual(folder, asFolder('folder'));
  assert.equal(large.path, 'folder/é.txt');
  assert.equal(await large.blob.text(), 'abc'.repeat(10000));
  assert.equal(await plain.blob.text(), 'xyz');
  const descriptor = zip.indexOf(Buffer.from('504b0708', 'hex'));
  assert.ok(descriptor > 0);
  zip[descriptor + 4] ^= 1;
  await assert.rejects(unpackZip(new Blob([zip])), /ZIP/);
});

test('ZIP rejects links, pipes, unsupported methods and malformed local and central records', async () => {
  const bytes = Buffer.from(await (await packZip([asFile('plain', 'abc')])).arrayBuffer());
  const end = bytes.length - 22;
  const central = bytes.readUInt32LE(end + 16);
  const reject = async (change, reason = /ZIP/) => {
    const copy = Buffer.from(bytes);
    change(copy);
    await assert.rejects(unpackZip(new Blob([copy])), reason);
  };
  for (const type of [0o120777, 0o010600, 0o020600, 0o140600, 0o040700])
    await reject(b => b.writeUInt16LE(type, central + 40), /regular files/);
  for (const attr of [0x0400, 0x08, 0x10])
    await reject(b => b.writeUInt16LE(attr, central + 38), /regular files/);
  await reject(b => { b[central + 8] |= 1; }, /Encrypted/);
  await reject(b => b.writeUInt16LE(99, central + 10), /DEFLATE/);
  await reject(b => b.writeUInt16LE(45, central + 6), /version/);
  await reject(b => b.writeUInt16LE(1, end + 4), /Multi-disk/);
  await reject(b => b.writeUInt32LE(0xffffffff, central + 42));
  await reject(b => b.writeUInt16LE(65535, 28));
  await reject(b => b.writeUInt16LE(65535, central + 30));
  await reject(b => { b[30] ^= 1; });
  await reject(b => { b[central + 46] = 0xff; }, /UTF-8/);
  await reject(b => { b[14] ^= 1; });
  await reject(b => { b[35] ^= 1; }, /checksum/);
  await reject(b => { b[6] ^= 1; });
  await reject(b => { b[end] ^= 1; });
  await assert.rejects(unpackZip(new Blob([bytes.subarray(0, -1)])), /ZIP/);
  await assert.rejects(unpackZip(new Blob([bytes, 'trailing'])), /ZIP/);
  const linked = pythonZip(`
out = io.BytesIO()
with zipfile.ZipFile(out, 'w') as z:
    info = zipfile.ZipInfo('link')
    info.create_system = 3
    info.external_attr = 0o120777 << 16
    z.writestr(info, 'elsewhere')
sys.stdout.buffer.write(out.getvalue())
`);
  await assert.rejects(unpackZip(new Blob([linked])), /Links/);
});

test('ZIP rejects overlapping records and extra fields that can change entry identity', async () => {
  const bytes = pythonZip(`
out = io.BytesIO()
with zipfile.ZipFile(out, 'w') as z:
    info = zipfile.ZipInfo('first')
    info.extra = bytes.fromhex('555405000100000000')
    z.writestr(info, 'body')
    z.writestr('second', 'more')
sys.stdout.buffer.write(out.getvalue())
`);
  const central = bytes.readUInt32LE(bytes.length - 6);
  const second = central + 46 + 5 + 9;
  const overlap = Buffer.from(bytes);
  overlap.writeUInt32LE(0, second + 42);
  await assert.rejects(unpackZip(new Blob([overlap])), /ZIP/);
  for (const field of [30 + 5, central + 46 + 5]) {
    const changed = Buffer.from(bytes);
    changed.writeUInt16LE(0x756e, field); // ASi Unix can carry a symbolic link.
    await assert.rejects(unpackZip(new Blob([changed])), /metadata/);
  }
});

test('ZIP validates entry and content limits before reading payload and stops deflate overruns', async () => {
  const folders = Array.from({ length: 1024 }, (_, i) => asFolder('folder' + i));
  const full = await packZip(folders);
  assert.equal((await unpackZip(full)).length, 1024);
  await assert.rejects(packZip([...folders, asFolder('extra')]), /1024/);
  await assert.rejects(packZip(Array(100).fill(asFolder('a'.repeat(24000)))), /headers/);
  const tooLarge = Object.defineProperty(new Blob(), 'size', { value: 128 * 1024 ** 2 + 1 });
  await assert.rejects(packZip([{ path: 'x', directory: false, blob: tooLarge }]), /128 MiB/);
  const oversized = Object.defineProperty(new Blob(), 'size', { value: 132 * 1024 ** 2 + 1 });
  oversized.slice = () => assert.fail('should reject before reading');
  await assert.rejects(unpackZip(oversized), /132 MiB/);

  const bytes = Buffer.from(await (await packZip([asFile('x', 'a'.repeat(1024 * 1024))])).arrayBuffer());
  const end = bytes.length - 22;
  const central = bytes.readUInt32LE(end + 16);
  const corrupt = Buffer.from(bytes);
  corrupt[31] = 0xff;
  await assert.rejects(unpackZip(new Blob([corrupt])), /compression/);
  for (const [size, reason] of [[0, /expanded size/], [1048577, /expanded size/], [128 * 1024 ** 2 + 1, /128 MiB/]]) {
    bytes.writeUInt32LE(size, 22);
    bytes.writeUInt32LE(size, central + 24);
    await assert.rejects(unpackZip(new Blob([bytes])), reason);
  }
  bytes.writeUInt16LE(1025, end + 8);
  bytes.writeUInt16LE(1025, end + 10);
  await assert.rejects(unpackZip(new Blob([bytes])), /1024/);
});
