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

test('removing a tree cleans up navigation and saved shortcuts without matching sibling prefixes', async () => {
  const { view } = storeFixture();
  const v = view();
  const visit = (p, index) => v.visit(p, index, connection);
  for (const path of ['/', '/old', '/old/logs', '/old-other', '/old/logs', '/', '/old/data', '/next'])
    await visit(path);
  await visit('/', 5);
  assert.deepEqual(v.frequent, ['/old/logs']);
  v.basket = { mode: 'copy', folder: '/old/logs', items: [{ name: 'app' }] };
  v.removed('/old');
  assert.equal(v.basket, null);
  assert.equal(v.step(-1).path, '/old-other');
  assert.equal(v.step(0).path, '/');
  assert.equal(v.step(1).path, '/next');
  assert.deepEqual(v.frequent, []);
  assert.deepEqual(v.recent, ['/next', '/old-other']);
  const restored = view();
  await restored.visit('/', undefined, connection);
  assert.deepEqual(restored.recent, v.recent);
});

test('moving a folder remaps child paths, home and basket while preserving visits from another pane', async () => {
  const { view } = storeFixture();
  const v = view();
  for (const path of ['/old/home', '/old/logs', '/old-other', '/old/logs', '/'])
    await v.visit(path, undefined, connection);
  const second = view();
  await second.visit('/', undefined, connection);
  await second.visit('/elsewhere', undefined, connection);
  v.basket = { mode: 'move', folder: '/old/logs', items: [{ name: 'app' }] };
  v.moved('/old', '/new');
  assert.equal(v.home, '/new/home');
  assert.equal(v.basket.folder, '/new/logs');
  assert.equal(v.step(-1).path, '/new/logs');
  assert.equal(v.step(-2).path, '/old-other');
  assert.deepEqual(v.frequent, ['/new/logs']);
  assert.deepEqual(v.recent, ['/elsewhere', '/new/logs', '/old-other']);
  const restored = view();
  await restored.visit('/', undefined, connection);
  assert.deepEqual(restored.recent, v.recent);
  v.removed('/new');
  assert.equal(v.home, '/');
  assert.equal(v.basket, null);
});

test('a partial operation removes only confirmed direct clipboard entries and skips unrelated files', async () => {
  const v = directoryState();
  await v.visit('/');
  v.basket = { folder: '/', items: ['a', 'b', 'c', 'cc'].map(name => ({ name })) };
  v.removed(['/a', '/nested/b', '/c']);
  assert.deepEqual(v.basket.items, [{ name: 'b' }, { name: 'cc' }]);
  v.moved('/b', '/new');
  assert.deepEqual(v.basket.items, [{ name: 'cc' }]);
  v.removed('/cc');
  assert.equal(v.basket, null);
});

const controls = options => makeExplorer({
  button: (a, label, css, attrs = '') => '<button data-f="' + a + '" ' + attrs + '>' + label + '</button>',
  icon: (a, symbol, label) => '<button data-f="' + a + '">' + label + '</button>',
  i: () => '',
  esc: String,
  bytes: String,
  join: (path, name) => path.replace(/\/$/, '') + '/' + name,
  canDelete: () => true,
  multi: true,
  ...options,
});
test('folder rows offer ZIP download, transfer, copy and delete in both views with read-only restrictions', () => {
  const v = directoryState(), entries = [{ type: 'dir', name: 'docs' }];
  v.selected.add(0);
  for (const locked of [false, true]) {
    const ex = controls({ readOnly: () => locked, canDelete: () => !locked });
    const selected = ex.selection(v, entries);
    assert.match(selected, /Download ZIP/);
    assert.match(selected, /data-f="transfer"/);
    assert.equal(selected.includes('data-f="deleteSelected"'), !locked);
    assert.equal(/data-f="duplicate"[^>]*>Copy/.test(selected), !locked);
    assert.doesNotMatch(selected, /data-f="duplicate"[^>]*disabled/);
    for (const tiles of [false, true]) {
      const html = ex.items(v, v.rows(entries), '/', tiles);
      assert.match(html, /draggable="true"/);
      assert.match(html, /data-f="get"[^>]*>Download ZIP/);
      assert.match(html, /data-f="transfer"/);
      for (const name of ['copy', 'move', 'delete']) assert.equal(html.includes('data-f="' + name + '"'), !locked);
    }
  }
});

test('Windows drive picker keeps navigation but never allows operations on a drive', async () => {
  const v = directoryState(), entries = [{ type: 'dir', name: 'C:' }];
  await v.visit('/');
  v.basket = { folder: '/C:/old', items: [{ name: 'file' }] };
  const ex = controls({ windowsRoot: () => true });
  const html = ex.frame('/', v) + ex.heading(v, v.rows(entries)) +
    ex.selection(v, entries) + ex.items(v, v.rows(entries), '/', false);
  assert.match(html, /data-drive/);
  assert.match(html, /data-folder="\/C:"/);
  assert.match(html, /data-f="open"[^>]*>/);
  assert.match(html, /data-pick="0"[^>]*disabled/);
  assert.doesNotMatch(html, /draggable="true"|data-f="open"[^>]*disabled/);
  assert.doesNotMatch(html, /data-f="(upload|mkdir|new|paste|clipboard|trash|get|transfer|delete|move|copy)"/);
});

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

test('POSIX metadata in both explorer views preserves zeroes, links and special bits, with sortable columns', () => {
  const v = directoryState();
  const entries = [
    { name: 'app', type: 'file', mode: 0o104750, owner: 'demo', group: 'www-data', uid: 104, gid: 33 },
    { name: 'config', type: 'file', mode: 0o100000, uid: 0, gid: 0 },
    { name: 'drop', type: 'dir', mode: 0o43754, uid: 1000, gid: 100 },
    { name: 'target', type: 'other', mode: 0o120777, uid: 1000, gid: 1000 },
    { name: 'special', type: 'other', mode: 0o106644 },
    { name: 'missing', type: 'other' },
  ];
  const ex = makeExplorer({
    button: (action, label) => label,
    icon: () => '',
    i: () => '',
    esc: String,
    bytes: () => '',
    join: (path, name) => path + name,
  });
  const rows = v.rows(entries);
  assert.match(ex.heading(v, rows), /Permissions.*Owner & group/);
  for (const tiles of [false, true]) {
    const html = ex.items(v, rows, '/', tiles);
    assert.match(html, /-rwsr-x--- <b>4750<\/b>.*demo:www-data/);
    assert.match(html, /---------- <b>0000<\/b>.*0:0/);
    assert.match(html, /drwxr-sr-T <b>3754<\/b>.*1000:100/);
    assert.match(html, /lrwxrwxrwx <b>0777/);
    assert.match(html, /-rwSr-Sr-- <b>6644/);
    assert.match(html, /UID 104.*GID 33/);
    assert.match(html, /UID unknown/);
  }
  v.sort('mode');
  assert.deepEqual(v.rows(entries.slice(0, 3)).map((r) => r.k), [2, 1, 0]);
  v.sort('owner');
  v.sort('owner');
  assert.deepEqual(v.rows(entries.slice(0, 3)).map((r) => r.k), [2, 0, 1]);
  const windows = v.rows([{ type: 'dir', name: 'C:' }]);
  assert.doesNotMatch(ex.heading(v, windows) + ex.items(v, windows, '/', false), /Permissions|ex-access/);
});
