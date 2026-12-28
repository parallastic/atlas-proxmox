import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { packZip } from '../public/archive.js';
import { applyArchiveLimits } from '../public/archive-limits.js';
import { dismissContext, installContext } from '../public/context.js';
import { dismissDialogs } from '../public/dialogs.js';
import { directoryState } from '../public/explorer.js';
import { createTools } from '../public/tools.js';

const file = (name, size) => ({ type: 'file', name, size, mtime: size + 10 });
const guest = { type: 'lxc', node: 'alpha', name: 'web', vmid: 101, status: 'running' };

async function pane(t, preferences = {}, { readOnly = false, disc = false, archive } = {}) {
  const { window } = new JSDOM('<main class="file-root"></main>', { url: 'https://atlas.invalid' });
  const { document, localStorage } = window;
  Object.assign(globalThis, { window, document, localStorage });
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  window.HTMLDialogElement.prototype.close = function () { this.open = false; };
  const root = document.querySelector('main');
  const find = selector => document.querySelector(selector);
  const config = { sftpEnabled: true, hostAccess: true, atlasOwner: true, discsEnabled: disc };
  const machine = disc ? { ...guest, type: 'qemu' } : guest;
  const requests = [], notices = [];
  const entries = [{ type: 'dir', name: 'docs' }, file('.secret', 7), file('alpha', 1), file('beta', 3)];
  if (archive) entries.push(file('bundle.zip', archive.length));
  const tools = createTools({
    config: () => config, preferences: () => preferences, guests: () => [machine],
    user: () => 'admin', target: g => g, toast: value => notices.push(value),
    i: () => '', bytes: String, empty: String, esc: String,
    async request(route, body) {
      requests.push({ route, ...body });
      if (route === '/api/sftp/targets') return {
        ids: [], hosts: [{ node: 'alpha', session: true, containers: [101], readOnly: readOnly ? [101] : [] }],
      };
      if (route === '/api/sftp/connect') return { cwd: '/' };
      if (route === '/api/sftp/list') return {
        cwd: body.path, entries: body.path === '/' ? entries : [file('.nested', 2)],
      };
      if (route === '/api/sftp/read')
        return { data: body.path === '/bundle.zip' ? archive.toString('base64') : btoa('a'), revision: 'a' };
      if (route === '/api/sftp/copy' || route === '/api/sftp/mkdir') return { ok: true };
      if (route === '/api/sftp/write') return { revision: 'b' };
      if (route === '/api/manage/discs') return { stores: ['local'], empty: ['ide2'], mounted: [] };
      throw Error('Unexpected route ' + route);
    },
  });
  tools.mount(root);
  t.after(() => {
    dismissDialogs();
    tools.destroy();
    applyArchiveLimits();
    window.close();
  });
  await tools.pick(machine);
  const click = async selector => {
    const el = find(selector);
    assert.ok(el, selector + ' missing. ' + find('[data-part=fileError]').textContent);
    el.click();
    await settle();
  };
  const choose = async files => {
    const input = find('[data-part=fileIn]');
    Object.defineProperty(input, 'files', { configurable: true, value: files });
    input.dispatchEvent(new window.Event('change', { bubbles: true }));
    await settle();
  };
  return { find, click, choose, requests, notices, config, tools, root };
}

test('pane defaults apply on opening, toggles work, and select all follows visible matches across pages', async t => {
  const { find, click, notices } = await pane(t, {
    showHidden: false, fileSort: 'size', fileDescending: true, filePageSize: 2, fileView: 'grid',
  });
  assert.ok(find('.ex-tiles'));
  assert.match(find('[data-f=toggleHidden]').textContent, /Show hidden \(1\)/);
  assert.equal(find('.filerow:last-child .fileline').title, 'beta');
  assert.match(find('[data-part=exCount]').textContent, /1–2 of 3/);
  await click('[data-f=listview]');
  assert.equal(find('.ex-tiles'), null);
  applyArchiveLimits({ maxEntries: 2 });
  await click('[data-part=exAll]');
  assert.match(notices.at(-1), /2 items/);
  assert.equal(find('.picked'), null);
  applyArchiveLimits({ maxEntries: 3 });
  find('.filelist').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true }));
  assert.equal(find('[data-part=exSelection]').dataset.count, '3');
  await click('[data-f=folderPage][data-page="1"]');
  assert.equal(find('.picked .fileline').title, 'alpha');
  await click('[data-f=toggleHidden]');
  assert.equal(find('[data-part=exSelection]').dataset.count, '0');
  assert.equal(find('.filerow:last-child .fileline').title, '.secret');
});

test('reopening uses current view preferences and last-used mode respects explicit toggles', async t => {
  const preferences = { fileView: 'list' };
  const { root, tools, click, find } = await pane(t, preferences);
  const reopen = async () => {
    tools.destroy();
    tools.mount(root);
    await tools.pick(guest);
  };
  await click('[data-f=gridview]');
  assert.ok(find('.ex-tiles'));
  preferences.fileView = 'remember';
  await reopen();
  assert.ok(find('.ex-tiles'));
  preferences.fileView = 'list';
  preferences.filePageSize = 1;
  await reopen();
  assert.equal(find('.ex-tiles'), null);
  assert.match(find('[data-part=exCount]').textContent, /1–1 of 4/);
});

test('hidden contents are still reviewed before recursive deletes and limited by live item settings', async t => {
  const { find, click, requests } = await pane(t, { showHidden: false });
  applyArchiveLimits({ maxEntries: 1 });
  await click('.filerow[data-folder="/docs"] [data-f=delete]');
  assert.match(find('[data-part=fileError]').textContent, /1 item/);
  assert.equal(find('dialog'), null);
  applyArchiveLimits({ maxEntries: 0 });
  await click('.filerow[data-folder="/docs"] [data-f=delete]');
  assert.match(find('dialog').textContent, /include hidden/);
  assert.match(find('.ex-review-paths').textContent, /\/docs\/\.nested/);
  await click('dialog .thin');
  assert.equal(requests.some(r => r.route.endsWith('/delete')), false);
  await click('.fileline[title="docs"]');
  assert.match(find('[data-part=entries]').textContent, /Only hidden/);
});

test('read-only panes can change the filter and show live archive limits', async t => {
  const { find, click } = await pane(t, { showHidden: false }, { readOnly: true });
  await click('[data-f=toggleHidden]');
  assert.ok(find('.fileline[title=".secret"]'));
  assert.equal(find('[data-f=delete]'), null);
  applyArchiveLimits({ maxEntries: 6, maxBytes: 4096, maxDepth: 4 });
  await click('[data-pick="0"]');
  await click('[data-f=compress]');
  assert.match(find('dialog').textContent, /6 items and 4 KiB unpacked.*4 levels/);
  await click('dialog .thin');
});

test('read-only files, folders and selections explain Delete without exposing a write action', async t => {
  const { find, click, requests } = await pane(t, {}, { readOnly: true });
  window.HTMLElement.prototype.getClientRects = function () { return this.isConnected ? [{}] : []; };
  installContext();
  const checkMenu = (selector, label) => {
    find(selector).dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }));
    const menu = find('.atlas-context[open]');
    const item = menu.querySelector('[role=menuitem][aria-disabled=true]');
    assert.ok(item.textContent.startsWith(label));
    assert.match(item.querySelector('small').textContent, /Read only.*browsing and downloads only/);
    menu.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    assert.equal(document.activeElement, item);
    item.click();
    assert.equal(menu.open, true);
    menu.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    assert.equal(document.activeElement, menu.querySelector('[role=menuitem]'));
    dismissContext();
  };
  checkMenu('.fileline[title="docs"]', 'Delete folder');
  checkMenu('.fileline[title="alpha"]', 'Delete file');
  await click('[data-pick="0"]');
  const locked = find('[data-part=exSelection] .ex-delete');
  assert.equal(locked.disabled, true);
  assert.match(locked.textContent, /Delete.*Read only/);
  locked.click();
  await click('[data-pick="2"]');
  checkMenu('.fileline[title="alpha"]', 'Delete selected');
  checkMenu('[data-part=exSelection] strong', 'Delete selected');
  await settle();
  assert.equal(find('dialog[open]'), null);
  assert.equal(requests.some(r => r.route.endsWith('/delete')), false);
});

test('SFTP writes honor low byte limits, zero removes the optional cap, and staged files are rechecked', async t => {
  const { config, find, tools, choose } = await pane(t);
  config.uploadMaxBytes = 2;
  await choose([new File(['abc'], 'small')]);
  assert.match(find('[data-part=fileError]').textContent, /2 bytes/);
  assert.equal(tools.hasQueue(), false);
  config.uploadMaxBytes = 0;
  tools.files();
  assert.match(find('[data-part=fileDropHint]').textContent, /unlimited/);
  await choose([{ name: 'large', size: 65 * 1024 ** 3 }]);
  assert.equal(find('[data-f=send]').disabled, false);
  config.uploadMaxBytes = 1024;
  tools.files();
  assert.equal(find('[data-f=send]').disabled, true);
  assert.match(find('.filequeuefoot').textContent, /1 KiB/);
});

test('SFTP upload limits apply to each extracted member before mkdir, not the larger source archive', async t => {
  const zip = await packZip([{ path: 'data', directory: false, blob: new Blob(['ab']) }]);
  const { config, find, click, requests, tools } = await pane(t, {}, { archive: Buffer.from(await zip.arrayBuffer()) });
  const extract = async () => {
    if (!find('[data-pick="4"]').checked) await click('[data-pick="4"]');
    await click('[data-f=extract]');
    await click('dialog .primary');
    for (let n = 0; n < 100 && tools.isBusy(); n++) await settle();
    assert.equal(tools.isBusy(), false);
  };
  config.uploadMaxBytes = 1;
  await extract();
  assert.match(find('[data-part=fileError]').textContent, /size limit/);
  assert.equal(requests.some(r => r.route.endsWith('/mkdir')), false);
  config.uploadMaxBytes = 2;
  await extract();
  assert.deepEqual(requests.filter(r => r.route.endsWith('/write')).map(r => r.path), ['/bundle/data']);
});

test('backup defaults are overridable and UTF-8 save limits are checked before any writing', async t => {
  const { config, find, click, requests } = await pane(t, { backupEdits: true });
  await click('.fileline[title="alpha"]');
  const editor = find('[data-part=editor]');
  editor.value = 'é';
  editor.dispatchEvent(new window.Event('input', { bubbles: true }));
  config.uploadMaxBytes = 1;
  await click('[data-part=save]');
  assert.match(find('[data-part=fileError]').textContent, /1 byte/);
  assert.equal(find('dialog'), null);
  config.uploadMaxBytes = 2;
  await click('[data-part=save]');
  assert.equal(find('.ed-review input').checked, true);
  await click('.ed-review input');
  await click('dialog .primary');
  assert.deepEqual(requests.filter(r => /\/(write|copy)$/.test(r.route)).map(r => r.route), ['/api/sftp/write']);
});

test('data disc limits are independent and rechecked for existing queued files', async t => {
  const prefs = { discFiles: 1, discBytes: 0 };
  const { choose, find, tools } = await pane(t, prefs, { disc: true });
  const files = [new File(['ab'], 'one'), new File(['cd'], 'two')];
  await choose(files);
  assert.match(find('[data-part=fileError]').textContent, /1 file/);
  prefs.discFiles = 0;
  prefs.discBytes = 3;
  await choose(files);
  assert.match(find('[data-part=fileError]').textContent, /3 bytes/);
  prefs.discBytes = 0;
  await choose(files);
  assert.equal(find('[data-f=send]').disabled, false);
  applyArchiveLimits({ maxEntries: 1 });
  tools.files();
  assert.equal(find('[data-f=send]').disabled, true);
  assert.match(find('[data-part=discHint]').textContent, /1 file.*unlimited/);
});

test('folder history settings cap shortcuts without clearing stored folders when switched off', async () => {
  const context = { account: 'user', ...guest, backend: 'sftp' };
  const storage = new Map();
  const getStore = () => ({
    getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  });
  const view = directoryState(getStore, { folderHistory: 2 });
  for (const path of ['/', '/a', '/b', '/c']) await view.visit(path, undefined, context);
  assert.deepEqual(view.recent, ['/c', '/b']);
  const saved = new Map(storage);
  view.historyLimit(0);
  await view.visit('/private', undefined, context);
  assert.deepEqual(view.recent, []);
  assert.equal(view.step(-1).path, '/c');
  assert.deepEqual(storage, saved);
  view.historyLimit(2);
  assert.deepEqual(view.recent, ['/c', '/b']);
});

test('clipboard total is independent from the per-file server limit and checked before reads', async t => {
  const prefs = { clipboardBytes: 3 };
  const { find, click, requests } = await pane(t, prefs);
  await click('[data-pick="2"]');
  await click('[data-pick="3"]');
  await click('[data-f=transfer]');
  assert.match(find('[data-part=fileError]').textContent, /total clipboard/);
  assert.ok(!requests.some(r => r.route.endsWith('/read')));
});

test('default editor indentation can be overridden without rewriting original text', async t => {
  const { find, click } = await pane(t, { indentStyle: 'tabs' });
  await click('.fileline[title="alpha"]');
  const ctrl = find('[data-ed=indent]');
  assert.equal(ctrl.value, 'tabs');
  ctrl.value = '4';
  ctrl.dispatchEvent(new window.Event('change', { bubbles:true }));
  assert.equal(find('[data-part=editor]').value, 'a');
});
