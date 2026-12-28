import assert from 'node:assert/strict';
import test from 'node:test';
import { maxEntries } from '../public/archive-limits.js';
import { droppedItems, pickedFolders } from '../public/local-folders.js';

function picked(path, text = '', name = path.split('/').at(-1)) {
  const file = new File([text], name);
  Object.defineProperty(file, 'webkitRelativePath', { value: path });
  return file;
}
const entry = (file) => ({ name: file.name, isFile: true, file: (ok) => ok(file) });
const directory = (name, ...pages) => ({
  name,
  isDirectory: true,
  createReader: () => ({
    readEntries(ok, fail) {
      const page = pages.shift();
      if (page instanceof Error) fail(page);
      else ok(page === undefined ? [] : page);
    },
  }),
});
const drop = (...entries) => ({ items: entries.map((e) => ({ kind: 'file', webkitGetAsEntry: () => e })) });

test('drop captures all entries synchronously, reads every page and preserves empty and hidden items', async () => {
  const first = new File(['page one'], 'one.txt');
  const last = new File(['last'], '.hidden');
  const loose = new File(['outside'], 'file.txt');
  const pages = directory('root', [entry(first), directory('empty')], [directory('sub', [entry(last)])]);
  const source = drop(pages, entry(loose), directory('other'));
  source.items.unshift({ kind: 'string', webkitGetAsEntry: () => assert.fail('not a file') });
  const pending = droppedItems(source, () => {});
  for (const item of source.items) item.webkitGetAsEntry = () => null;
  source.items.length = 0;
  const items = await pending;
  assert.deepEqual(items, [
    {
      name: 'root', type: 'dir', size: 12,
      tree: [
        { relative: 'one.txt', directory: false, size: 8, contents: first },
        { relative: 'empty', directory: true, size: 0 },
        { relative: 'sub', directory: true, size: 0 },
        { relative: 'sub/.hidden', directory: false, size: 4, contents: last },
      ],
    },
    loose,
    { name: 'other', type: 'dir', size: 0, tree: [] },
  ]);
  assert.equal(items[0].tree[3].contents, last);
  assert.equal(items[1], loose);
});

test('ordinary file drops and pastes work without the directory entry API', async () => {
  const file = new File([], 'zero');
  for (const items of [undefined, [], [{ kind: 'file' }], drop(null).items]) {
    const files = [file];
    const captured = droppedItems({ files, items });
    files.length = 0;
    const result = await captured;
    assert.equal(result.length, 1);
    assert.equal(result[0], file);
  }
});

test('directory input groups roots and inserts missing parents exactly once before their children', () => {
  const files = [picked('a/b/c/x', '1'), picked('d/y', '2'), picked('a/b/z', '33')];
  assert.deepEqual(pickedFolders(files), [
    { name: 'a', type: 'dir', size: 3, tree: [
      { relative: 'b', directory: true, size: 0 },
      { relative: 'b/c', directory: true, size: 0 },
      { relative: 'b/c/x', directory: false, size: 1, contents: files[0] },
      { relative: 'b/z', directory: false, size: 2, contents: files[2] },
    ] },
    { name: 'd', type: 'dir', size: 1, tree: [
      { relative: 'y', directory: false, size: 1, contents: files[1] },
    ] },
  ]);
});

test('malformed picker paths, ambiguous names, file and folder conflicts and duplicates are rejected', () => {
  for (const path of ['no-directory', '/root/file', 'root//file', 'r/../f', 'r/./f', 'r/\\a/f', 'r/\u202eb/f', ' /f'])
    assert.throws(() => pickedFolders([picked(path)]));
  for (const paths of [['a/f', 'a/f'], ['a/f', 'a/f/x'], ['a/f/x', 'a/f']])
    assert.throws(() => pickedFolders(paths.map((path) => picked(path))));
  assert.throws(() => pickedFolders([picked('a/one', '', 'two')]));
  assert.throws(() => pickedFolders([]), /empty/i);
});

test('one failed capture rejects the whole drop, including earlier successful pages', async () => {
  const good = entry(new File(['data'], 'good'));
  for (const source of [
    drop(good, null),
    drop(null),
    { types: ['Files'], files: [] },
    drop(directory('folder', [good], new Error('denied'))),
    drop(directory('folder', null)),
    drop(directory('folder', [good], [good])),
    drop(directory('folder', [directory('a/b')])),
    drop(directory('folder', [directory('..')])),
    drop(directory('folder', [{ name: 'special' }])),
    drop(directory('folder', [{ ...good, isDirectory: true }])),
    drop(directory('folder', [{ ...good, file: (_, fail) => fail(new Error('denied')) }])),
    drop(directory('folder', [{ ...good, file: (ok) => ok(null) }])),
    drop(directory('folder', [{ ...good, name: 'changed' }])),
    { items: [{ kind: 'file' }, { kind: 'file' }], files: [new File([], 'one')] },
    { files: [new File([], '../bad')] },
  ]) await assert.rejects(droppedItems(source));
});

test('cancellation after an async read prevents more reads and partial results', async () => {
  let stopped = false;
  const folder = directory('root');
  folder.createReader = () => ({ readEntries(ok) {
    stopped = true;
    ok([{ name: 'file', isFile: true, file: () => assert.fail('read after cancel') }]);
  } });
  const stop = () => { if (stopped) throw Error('Stopped'); };
  await assert.rejects(droppedItems(drop(folder), stop), /Stopped/);
  await assert.rejects(droppedItems({ files: [new File([], 'x')] }, stop), /Stopped/);
});

test('the shared entry ceiling counts root and inferred folders without a lower file limit', async () => {
  function* files(count) {
    for (let i = 0; i < count; i++) yield picked('root/sub/f' + i);
  }
  const result = pickedFolders(files(maxEntries - 2));
  assert.equal(result[0].tree.length, maxEntries - 1);
  await assert.rejects(droppedItems(drop(directory('r', Array(maxEntries).fill(directory('folder'))))), /100,000/);
});
