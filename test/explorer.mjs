import test from 'node:test';
import assert from 'node:assert/strict';
import { directoryState, makeExplorer } from '../public/explorer.js';
import { safePaste, effectiveProfile } from '../public/console-tools.js';

test('directory history branches and selections stay on their machine', () => {
  const v = directoryState();
  v.visit('/home');
  v.visit('/home/demo');
  v.visit('/home/demo/tmp');
  const back = v.step(-1);
  v.visit(back.path, back.index);
  assert.equal(v.step(1).path, '/home/demo/tmp');
  v.query = 'file';
  v.selected.add(0);
  v.basket = { folder: '/home/demo', items: [{ name: 'a' }] };
  v.visit('/etc');
  assert.equal(v.step(1).path, undefined);
  assert.equal(v.step(-1).path, '/home/demo');
  assert.equal(v.home, '/home');
  assert.equal(v.recent.filter((s) => s === '/home/demo').length, 1);
  assert.equal(v.selected.size, 0);
  assert.equal(v.query, '');
  assert.equal(v.basket.folder, '/home/demo');
  const other = directoryState();
  assert.equal(other.basket, null);
  assert.deepEqual(other.recent, []);
});

test('sorting and filtering preserve source keys and keep folders first', () => {
  const v = directoryState();
  const files = [
    { type: 'file', name: 'Log10', size: 2 },
    { type: 'dir', name: 'logs', size: 99 },
    { type: 'file', name: 'log2', size: 17 },
    { type: 'file', name: 'ignore', size: 1 },
  ];
  v.query = 'LOG';
  const keys = () => v.rows(files).map((r) => r.k);
  assert.deepEqual(keys(), [1, 2, 0]);
  v.sort('size');
  assert.deepEqual(keys(), [1, 0, 2]);
  v.sort('size');
  assert.deepEqual(keys(), [1, 2, 0]);
});

test('protected folders offer downloads without write controls or upload prompts', () => {
  const v = directoryState();
  v.visit('/');
  const files = [{ name: 'data.txt', type: 'file', size: 100 }];
  v.selected.add(0);
  const passthrough = (s) => s;
  const ex = makeExplorer({
    button: (action) => '[' + action + ']',
    icon: (action) => '[' + action + ']',
    i: () => '',
    esc: passthrough,
    bytes: passthrough,
    empty: passthrough,
    join: passthrough,
    parent: passthrough,
    demo: false,
    readOnly: () => true,
  });
  const html = ex.frame('/', v) + ex.selection(v, files) + ex.items(v, v.rows(files), '/', false);
  assert.match(html, /\[get\]/);
  assert.match(html, /\[take\]/);
  assert.doesNotMatch(html, /\[(upload|new|mkdir|copy|move|cut|duplicate)\]|draggable="true"/);
  assert.doesNotMatch(ex.items(v, [], '/', false), /upload|drop/i);
});

test('console paste caps UTF-8 bytes and rejects escape codes', () => {
  assert.ok(safePaste('hello\nsecond line'));
  assert.ok(safePaste('é'.repeat(16384)));
  assert.ok(!safePaste('é'.repeat(16385)));
  assert.ok(!safePaste('test\x1b[2J'));
  assert.ok(!safePaste('a\x00b'));
});
test('adaptive console respects the selected profile and connection', () => {
  assert.equal(effectiveProfile('auto', { saveData: true }), 'limited');
  assert.equal(effectiveProfile('auto', { rtt: 230 }), 'fast');
  assert.equal(effectiveProfile('auto'), 'auto');
  assert.equal(effectiveProfile('detail', { saveData: true }), 'detail');
});

const connection = {
  account: 'user@pam',
  demo: false,
  node: 'lab',
  type: 'lxc',
  vmid: 101,
  backend: 'sftp',
  connectedAs: 'operator',
};
function storeFixture() {
  const items = new Map();
  const store = {
    getItem: (k) => items.get(k),
    setItem: (k, v) => items.set(k, v),
    removeItem: (k) => items.delete(k),
  };
  const view = () => directoryState(() => store);
  return { items, store, view };
}
const renderedPlaces = (v) =>
  makeExplorer({
    esc: (s) => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;'),
    i: () => '',
    button: (a, label, css, attrs) => '<button data-action="' + a + '" ' + attrs + '>' + label + '</button>',
  }).places(v.step(0).path, v);

test('folder shortcuts are bounded, deduplicated and ranked by visit count without counting refreshes', async () => {
  const { items, view } = storeFixture();
  const v = view();
  const visit = (p) => v.visit(p, undefined, connection);
  await visit('/home');
  for (let n = 0; n < 36; n++) await visit('/dir' + n);
  for (const p of ['/a', '/b', '/c', '/d', '/a', '/b', '/c', '/d', '/a', '/b', '/b', '/b']) await visit(p);
  assert.deepEqual(v.frequent, ['/b', '/a', '/d']);
  const rows = JSON.parse([...items.values()][0]);
  assert.equal(rows.length, 24);
  assert.deepEqual(rows[0], ['/b', 3]);
  const markup = renderedPlaces(v);
  const paths = Array.from(markup.matchAll(/data-folder="([^"]+)"/g), (m) => m[1]);
  assert.deepEqual(paths, [
    '/home',
    '/',
    '/b',
    '/a',
    '/d',
    '/c',
    '/dir35',
    '/dir34',
    '/dir33',
    '/dir32',
    '/dir31',
  ]);
  assert.match(markup, /clearFolders/);
  const restored = view();
  await restored.visit('/home', undefined, connection);
  assert.deepEqual(restored.step(0), { path: '/home', index: 0 });
  assert.equal(restored.step(-1).path, undefined);
  assert.deepEqual(restored.frequent, v.frequent);
  assert.deepEqual(restored.recent, v.recent);
  restored.clearFolders();
  await restored.visit('/home', undefined, connection);
  assert.equal(items.size, 0);
  assert.doesNotMatch(renderedPlaces(restored), /clearFolders|Frequent folders|Recent folders/);
});

test('browser folder shortcuts isolate users, identities, machines and backends and never save file data', async () => {
  const { items, view } = storeFixture();
  const v = view();
  const context = { ...connection, password: 'secret' };
  await v.visit('/', undefined, context);
  v.basket = { items: [{ name: 'sensitive-file', content: 'private' }] };
  await v.visit('/opt', undefined, context);
  assert.equal(items.size, 1);
  const [[key, rows]] = items;
  assert.match(key, /^atlas\.folders\.v1\.[0-9a-f]{64}$/);
  assert.deepEqual(JSON.parse(rows), [['/opt', 1]]);
  for (const diff of [
    { account: 'reader@pam' },
    { demo: true },
    { node: 'other' },
    { type: 'qemu' },
    { type: 'node', vmid: 'node:lab' },
    { vmid: 102 },
    { backend: 'bridge' },
    { connectedAs: 'admin' },
    { connectedAs: null },
  ]) {
    await v.visit('/', undefined, { ...context, ...diff });
    assert.deepEqual(v.recent, []);
    assert.equal(v.basket, null);
    assert.equal(v.step(-1).path, undefined);
    v.clearFolders();
    assert.equal(items.size, 1);
  }
  await v.visit('/', undefined, connection);
  assert.deepEqual(v.recent, ['/opt']);
  v.clearFolders();
  assert.equal(items.size, 0);
});

test('malformed or blocked local storage cannot break navigation or insert markup', async () => {
  const { items, store, view } = storeFixture();
  const first = view();
  await first.visit('/', undefined, connection);
  await first.visit('/tmp', undefined, connection);
  const [key] = items.keys();
  items.set(key, 'broken');
  const broken = view();
  await broken.visit('/', undefined, connection);
  assert.deepEqual(broken.recent, []);
  const unsafe = '/a"><img src=x>';
  items.set(
    key,
    JSON.stringify([
      [unsafe, 2],
      [unsafe, 2],
      ['../file', 1],
      ['/../folder', 1],
      ['/etc', -1],
      ['/foo', 'x'],
      ['/dir', 3, 4],
    ]),
  );
  const restored = view();
  await restored.visit('/', undefined, connection);
  assert.deepEqual(restored.frequent, [unsafe]);
  assert.doesNotMatch(renderedPlaces(restored), /<img/);
  store.setItem = () => {
    throw Error('Quota');
  };
  await restored.visit('/home', undefined, connection);
  restored.clearFolders();
  assert.equal(items.size, 0);
  const local = directoryState(() => {
    throw Error('Blocked');
  });
  for (const p of ['/', '/one', '/two', '/one']) await local.visit(p, undefined, connection);
  assert.deepEqual(local.frequent, ['/one']);
  assert.equal(local.step(-1).path, '/two');
});
