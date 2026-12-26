import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDisc } from '../public/disc.js';

const block = 2048;
function directory(image, wide) {
  const descriptor = (wide ? 17 : 16) * block;
  assert.equal(image[descriptor], wide ? 2 : 1);
  assert.equal(image.toString('ascii', descriptor + 1, descriptor + 6), 'CD001');
  assert.equal(image.readUInt32LE(descriptor + 80), image.length / block);
  assert.equal(image.readUInt32BE(descriptor + 84), image.length / block);
  if (wide) assert.equal(image.toString('ascii', descriptor + 88, descriptor + 91), '%/E');
  const base = image.readUInt32LE(descriptor + 158) * block;
  const size = image.readUInt32LE(descriptor + 166);
  const littleTable = image.readUInt32LE(descriptor + 140) * block;
  const bigTable = image.readUInt32BE(descriptor + 148) * block;
  assert.equal(image.readUInt32LE(littleTable + 2) * block, base);
  assert.equal(image.readUInt32BE(bigTable + 2) * block, base);
  const files = new Map();
  const decode = new TextDecoder(wide ? 'utf-16be' : 'ascii');
  for (let sector = base; sector < base + size; sector += block) {
    for (let i = sector; i < sector + block && image[i]; i += image[i]) {
      assert.ok(i + image[i] <= sector + block);
      if (image[i + 25] === 2) continue;
      const start = image.readUInt32LE(i + 2) * block,
        len = image.readUInt32LE(i + 10);
      assert.equal(image.readUInt32BE(i + 6) * block, start);
      assert.equal(image.readUInt32BE(i + 14), len);
      const name = decode.decode(image.subarray(i + 33, i + 33 + image[i + 32]));
      assert.ok(!files.has(name));
      assert.ok(start >= base + size && start + len <= image.length);
      files.set(name, { start, data: image.subarray(start, start + len) });
    }
  }
  return files;
}

test('flat data disc shares file extents across ISO and Joliet and preserves bytes and Unicode names', async () => {
  const files = Array.from(
    { length: 64 },
    (_, i) =>
      new File(
        [Buffer.alloc(i * 131, i)],
        ['empty', 'café 東京.txt', 'autorun.information', 'setup.exe'][i] ??
          'a'.repeat(58) + String(i).padStart(2, '0') + '.dat',
      ),
  );
  const disc = buildDisc(files);
  assert.ok(disc instanceof Blob);
  assert.equal(disc.type, 'application/x-iso9660-image');
  assert.equal(disc.size % block, 0);
  const image = Buffer.from(await disc.arrayBuffer());
  assert.equal(image[18 * block], 255);
  assert.equal(image.toString('ascii', 16 * block + 40, 16 * block + 72).trim(), 'ATLAS_FILES');
  const iso = directory(image, false),
    joliet = directory(image, true);
  assert.equal(iso.size, 64);
  assert.equal(joliet.size, 64);
  for (const name of iso.keys()) assert.match(name, /^[A-Z0-9_]{1,8}\.[A-Z0-9_]{0,3};1$/);
  assert.ok(!iso.has('AUTORUN.INF;1'));
  const shared = new Set(Array.from(iso.values(), (v) => v.start));
  for (const file of files) {
    const item = joliet.get(file.name);
    assert.ok(shared.delete(item.start));
    assert.deepEqual(item.data, Buffer.from(await file.arrayBuffer()));
  }
});

test('data disc rejects duplicate, invalid, reserved, oversized and directory inputs', () => {
  const file = (name) => new File([], name);
  assert.throws(() => buildDisc([]), /64 files/);
  assert.throws(() => buildDisc(Array.from({ length: 65 }, (_, i) => file(String(i)))), /64 files/);
  for (const name of [
    '',
    '../readme',
    'bad\\path',
    'file:ads',
    'AUX.txt',
    'doc?',
    'a.',
    'a ',
    'a\0b',
    '😀',
    'a'.repeat(65),
  ])
    assert.throws(() => buildDisc([file(name)]));
  for (const name of ['AutoRun.InF', 'autorun.inf;1']) assert.throws(() => buildDisc([file(name)]), /AutoRun/);
  assert.throws(() => buildDisc([file('Résumé.txt'), file('re\u0301sume\u0301.TXT')]), /Duplicate/);
  assert.throws(() => buildDisc([Object.assign(file('item'), { webkitRelativePath: 'folder/item' })]), /Folders/);
  const fake = Object.defineProperty(file('large'), 'size', { value: 512 * 1024 ** 2 });
  assert.throws(() => buildDisc([fake, new File(['a'], 'extra')]), /512 MiB/);
});

test('building a data disc does not load file contents into JavaScript', async () => {
  const file = new File(['payload'], 'payload.txt');
  for (const method of ['arrayBuffer', 'text', 'stream', 'bytes'])
    file[method] = () => assert.fail('input was read');
  const image = Buffer.from(await buildDisc([file]).arrayBuffer());
  assert.equal(directory(image, true).get(file.name).data.toString(), 'payload');
});
