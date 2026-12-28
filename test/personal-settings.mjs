import test from 'node:test';
import assert from 'node:assert/strict';
import { defaults, displayAmount, parseAmount, personalSettings } from '../public/personal-settings.js';
import { displaySettings } from '../public/console-tools.js';
import { buildDisc } from '../public/disc.js';

test('preferences ignore unknown, invalid, out-of-range and role fields, including after switching accounts', () => {
  assert.deepEqual(personalSettings({ filePageSize: 0, storagePageSize: 10001, folderHistory: -1, fileSort: 'toString',
    showHidden: 'false', backupEdits: 1, maxBytes: -5, maxEntries: 0.5, maxDepth: '0', uploadMaxBytes: 0,
    atlasOwner: true, chartPeriod: 'all', savedItems: 2 ** 53, indentStyle: 2, clipboardBytes: Infinity }), defaults);
  const valid = { maxEntries: 0, maxBytes: 0, maxDepth: 0, maxOverhead: 0, discFiles: 0,
    discBytes: 0, folderHistory: 0, clipboardBytes: 0, groupSize: 0, savedItems: 0, fileView: 'list',
    showHidden: false, filePageSize: 10000, backupEdits: true, fileDescending: true, indentStyle: 'tabs' };
  assert.deepEqual(personalSettings(valid), { ...defaults, ...valid });
  assert.deepEqual(personalSettings(null), defaults);
});
test('byte inputs round-trip exactly, including fractional units and custom deployment defaults', () => {
  for (const bytes of [1, 17, 1024, 2 ** 32, 3 * 2 ** 40, 2 ** 50, Number.MAX_SAFE_INTEGER])
    assert.equal(parseAmount(...displayAmount(bytes)), bytes);
  assert.equal(parseAmount('0.25', 'GiB'), 256 * 1024 ** 2);
  assert.equal(parseAmount('1.5', 'TiB'), 1536 * 1024 ** 3);
  for (const text of ['', ' ', '0', '1.2', '-1', '1e3', '1_000', 'Infinity', '01x', '1,000', '9007199254740992'])
    assert.equal(parseAmount(text), null);
  for (const [text, suffix] of [['1.1','KiB'], ['1','GB'], ['8','PiB'], ['0.99999999999999999999','B']])
    assert.equal(parseAmount(text,suffix), null);
});
test('legacy display settings retain quality, font and focus, new terminal options validate on load', () => {
  assert.deepEqual(displaySettings({ video:'fast', fontSize:16, hover:false }),
    { video:'fast', fontSize:16, hover:false, cursorBlink:true, scrollback:8000 });
  assert.equal(displaySettings({ scrollback:0, cursorBlink:false }).scrollback, 0);
  assert.deepEqual(displaySettings({ scrollback:Infinity, video:'unknown', fontSize:25 }), displaySettings());
});
test('custom disc counts above 64, no size cap, exact boundary and single-extent ISO restriction', () => {
  const files = Array.from({length: 100}, (_, i) => new File(['a'], 'file-' + i));
  assert.ok(buildDisc(files, {discFiles:100, discBytes:100}).size > 100);
  assert.throws(() => buildDisc(files, {discFiles:0, discBytes:99}), /99 bytes/);
  assert.throws(() => buildDisc(files, {discFiles:99, discBytes:0}), /99 files/);
  assert.ok(buildDisc(files, {discFiles:0, discBytes:0}).size > 100);
  const huge = Object.defineProperty(new File([], 'huge'), 'size', {value:2 ** 32});
  assert.throws(() => buildDisc([huge], {discBytes:0}), /4 GiB/);
  assert.throws(() => buildDisc([new File([], 'AUTORUN.INF')], {discFiles:0, discBytes:0}), /AutoRun/);
});
