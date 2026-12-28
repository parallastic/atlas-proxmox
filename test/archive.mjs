import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { crc32 } from 'node:zlib';
import { buildArchive, packZip, unpackZip } from '../public/archive.js';
import { maxArchive, maxBytes, maxEntries, maxOverhead } from '../public/archive-limits.js';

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

test('Flat ZIP downloads share the new entry and size limits and validate before reading content', async () => {
  const items = Array.from({ length: 1025 }, (_, i) => new File([], String(i)));
  await assert.rejects(buildArchive([]), /at least one file/);
  await assert.rejects(buildArchive(Array(maxEntries + 1).fill(items[0])), /100,000/);
  const blob = await buildArchive(items);
  assert.equal(Buffer.from(await blob.slice(-22).arrayBuffer()).readUInt16LE(10), items.length);
  const oversized = Object.defineProperty(new File([], 'test'), 'size', { value: maxBytes });
  oversized.slice = () => assert.fail('must validate before reading');
  await assert.rejects(buildArchive([oversized, new File(['X'], 'extra')]), /8 GiB/);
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
  assert.equal(maxEntries, 100_000);
  assert.equal(maxBytes, 8 * 1024 ** 3);
  assert.equal(maxOverhead, 256 * 1024 ** 2);
  assert.equal(maxArchive, maxBytes + maxOverhead);
  await assert.rejects(packZip(Array(maxEntries + 1).fill(asFolder('extra'))), /100,000/);
  await assert.rejects(packZip([asFolder('é'.repeat(32768))]), /headers/);
  const tooLarge = Object.defineProperty(new Blob(), 'size', { value: maxBytes + 1 });
  await assert.rejects(packZip([{ path: 'x', directory: false, blob: tooLarge }]), /8 GiB/);
  const oversized = Object.defineProperty(new Blob(), 'size', { value: maxArchive + 1 });
  oversized.slice = () => assert.fail('should reject before reading');
  await assert.rejects(unpackZip(oversized), /8.25 GiB/);

  const bytes = Buffer.from(await (await packZip([asFile('x', 'a'.repeat(1024 * 1024))])).arrayBuffer());
  const end = bytes.length - 22;
  const central = bytes.readUInt32LE(end + 16);
  const corrupt = Buffer.from(bytes);
  corrupt[31] = 0xff;
  await assert.rejects(unpackZip(new Blob([corrupt])), /compression/);
  for (const [size, reason] of [[0, /expanded size/], [1048577, /expanded size/], [128 * 1024 ** 2 + 1, /expanded size/]]) {
    bytes.writeUInt32LE(size, 22);
    bytes.writeUInt32LE(size, central + 24);
    await assert.rejects(unpackZip(new Blob([bytes])), reason);
  }
});

test('ZIP64 round trips 100,000 entries and Python reads the emitted end records', async () => {
  const rows = Array.from({ length: maxEntries }, (_, i) => asFolder('d' + i));
  const zip = await packZip(rows);
  const tail = Buffer.from(await zip.slice(-98).arrayBuffer());
  assert.equal(tail.readUInt32LE(0), 0x06064b50);
  assert.equal(tail.readBigUInt64LE(32), BigInt(maxEntries));
  assert.equal(tail.readUInt32LE(56), 0x07064b50);
  assert.equal(tail.readUInt16LE(86), 0xffff);
  const entries = await unpackZip(zip);
  assert.equal(entries.length, maxEntries);
  assert.deepEqual(entries.at(-1), rows.at(-1));
  pythonZip(`
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as z:
    assert len(z.infolist()) == 100000
    assert z.read('d99999/') == b''
`, Buffer.from(await zip.arrayBuffer()));
});

test('ZIP packs and expands more than 128 MiB in chunks and honors smaller destination limits', async () => {
  const block = new Blob([new Uint8Array(1024 ** 2).fill(97)]);
  const blob = new Blob([...Array(129).fill(block), 'end']);
  blob.arrayBuffer = () => assert.fail('must not allocate the entire source at once');
  const zip = await packZip([{ path: 'large', directory: false, blob }]);
  assert.ok(zip.size < 1024 ** 2);
  await assert.rejects(unpackZip(zip, { limit: blob.size - 1 }), /connection/);
  const [entry] = await unpackZip(zip, { limit: blob.size });
  assert.equal(entry.blob.size, blob.size);
  assert.equal(await entry.blob.slice(-4).text(), 'aend');
});

test('ZIP reads forced ZIP64 local sizes, single-disk end records, offsets and streaming descriptors', async () => {
  for (const stream of [false, true]) {
    const zip = pythonZip(`
class Output(io.BytesIO):
    def seek(self, *args):
        if ${stream ? 'True' : 'False'}:
            raise io.UnsupportedOperation()
        return super().seek(*args)
out = Output()
zipfile.ZIP64_LIMIT = 20
zipfile.ZIP_FILECOUNT_LIMIT = 1
with zipfile.ZipFile(out, 'w') as z:
    z.writestr('data', b'a' * 10000, zipfile.ZIP_DEFLATED)
    z.writestr('x', b'xy')
sys.stdout.buffer.write(out.getvalue())
`);
    const [data, x] = await unpackZip(new Blob([zip]));
    assert.equal(await data.blob.text(), 'a'.repeat(10000));
    assert.equal(await x.blob.text(), 'xy');
    if (stream) {
      const descriptor = zip.indexOf(Buffer.from('504b0708', 'hex'));
      assert.ok(descriptor > 0);
      zip[descriptor + 20] ^= 1;
      await assert.rejects(unpackZip(new Blob([zip])), /ZIP/);
    }
  }
  const localOnly = pythonZip(`
out = io.BytesIO()
with zipfile.ZipFile(out, 'w') as z, z.open('small', 'w', force_zip64=True) as f:
    f.write(b'hello')
sys.stdout.buffer.write(out.getvalue())
`);
  const [small] = await unpackZip(new Blob([localOnly]));
  assert.equal(await small.blob.text(), 'hello');
});

test('ZIP64 rejects corrupt records, oversized and conflicting sizes and unsupported metadata', async () => {
  const zip = pythonZip(`
zipfile.ZIP64_LIMIT = 5
out = io.BytesIO()
with zipfile.ZipFile(out, 'w') as z:
    z.writestr('x', b'X' * 500, zipfile.ZIP_DEFLATED)
    z.writestr('y', b'Y')
sys.stdout.buffer.write(out.getvalue())
`);
  const end = zip.length - 98;
  const central = Number(zip.readBigUInt64LE(end + 48));
  const extra = central + 46 + 1;
  const second = extra + 20;
  const reject = async (change, reason = /ZIP/) => {
    const copy = Buffer.from(zip);
    change(copy);
    await assert.rejects(unpackZip(new Blob([copy])), reason);
  };
  await reject(b => b.writeUInt32LE(1, end + 60), /Multi-disk/);
  await reject(b => b.writeUInt32LE(2, end + 72), /Multi-disk/);
  await reject(b => b.writeUInt32LE(1, end + 16), /Multi-disk/);
  await reject(b => b.writeBigUInt64LE(0n, end + 64));
  await reject(b => b.writeBigUInt64LE(45n, end + 4));
  await reject(b => b.writeBigUInt64LE(1n, end + 48), /Conflicting/);
  await reject(b => b.writeBigUInt64LE(1n << 63n, end + 48), /size or offset/);
  await reject(b => {
    b.writeBigUInt64LE(BigInt(maxEntries + 1), end + 24);
    b.writeBigUInt64LE(BigInt(maxEntries + 1), end + 32);
    b.fill(0xff, end + 84, end + 88);
  }, /100,000/);
  await reject(b => b.writeBigUInt64LE(0n, second + 46 + 1 + 4)); // Overlap the first local header.
  await reject(b => b.writeBigUInt64LE(BigInt(maxBytes + 1), extra + 4), /8 GiB/);
  await reject(b => b.writeBigUInt64LE(BigInt(maxBytes), extra + 4), /8 GiB/); // Plus y.
  await reject(b => b.writeBigUInt64LE(499n, 31 + 4)); // Conflicting local size.
  await reject(b => b.writeUInt16LE(0x756e, extra), /metadata/);
  await reject(b => b.writeUInt16LE(0x756e, 31), /metadata/);
  await reject(b => b.writeUInt16LE(8, extra + 2));
  await reject(b => b.writeUInt16LE(0o120777, central + 40), /Links/);
});

test('ZIP checks cancellation during compression and extraction, before returning any files', async () => {
  const entry = asFile('data', 'b'.repeat(3 * 1024 ** 2));
  const stopped = Error('Cancelled.');
  const cancelDuring = action => {
    let checks = 0, started = false;
    return {
      progress(text) {
        if (text.includes(action)) started = true;
      },
      check() {
        if (started && ++checks >= 3) throw stopped;
      },
    };
  };
  await assert.rejects(packZip([entry], cancelDuring('Packing')), stopped);
  const zip = await packZip([entry]);
  await assert.rejects(unpackZip(zip, cancelDuring('Reading')), stopped);
});
