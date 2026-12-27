import assert from 'node:assert/strict';
import { after, afterEach, test } from 'node:test';
import { readFileSync } from 'node:fs';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { JSDOM } from 'jsdom';

// Boot the shipped app, including its history, dialogs and global file handlers.
// The mock gateway ties each SFTP channel to its most recent successful connect.
const { window } = new JSDOM(readFileSync(new URL('../public/index.html', import.meta.url), 'utf8'), {
  url: 'https://atlas.invalid/', pretendToBeVisual: true,
});
const { document, Event, KeyboardEvent, localStorage } = window;
window.matchMedia = query => Object.assign(new window.EventTarget(), { matches: query.includes(': reduce') });
window.ResizeObserver = class { observe() {} disconnect() {} };
window.HTMLElement.prototype.scrollIntoView = () => {};
window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
window.HTMLDialogElement.prototype.close = function () {
  if (!this.open) return;
  this.open = false;
  this.dispatchEvent(new Event('close'));
};
Object.assign(globalThis, { window, document, BroadcastChannel: undefined });
for (const key of ['localStorage', 'location', 'history', 'Event', 'KeyboardEvent', 'FormData', 'HTMLElement',
  'AbortController', 'MutationObserver', 'ResizeObserver', 'matchMedia', 'innerHeight', 'innerWidth'])
  globalThis[key] = window[key];
for (const key of ['requestAnimationFrame', 'cancelAnimationFrame', 'getComputedStyle'])
  globalThis[key] = window[key].bind(window);
localStorage.setItem('atlas.refresh', '0');

const $ = (selector, root = document) => root.querySelector(selector);
const all = (selector, root = document) => Array.from(root.querySelectorAll(selector));
const panes = () => all('#files .xf-pane');
const target = pane => $('[data-part=fileGuest]', pane)?.value;
const path = pane => $('[data-part=browse] input', pane)?.value;
const row = (pane, name) => all('.filerow', pane).find(r => $('.fileline', r).title === name);
const errors = [];
window.addEventListener('error', e => errors.push(e.error || e.message));

function fixture(multi) {
  const base = { cpu: .1, maxcpu: 4, mem: 2 ** 30, maxmem: 2 ** 32, disk: 2 ** 32, maxdisk: 2 ** 36, uptime: 600 };
  const nodes = (multi ? ['north', 'south'] : ['north']).map(node =>
    ({ ...base, node, type: 'node', status: 'online' }));
  const guest = (vmid, name, node, type = 'lxc') => ({ ...base, vmid, name, node, type, status: 'running' });
  const other = multi ? 'south' : 'north';
  const guests = [
    guest(101, 'web', 'north'), guest(102, 'mirror', other), guest(103, 'archive', other),
    guest(104, 'workstation', other, 'qemu'), guest(107, 'direct', other),
    { ...guest(105, 'offline', other), status: 'stopped' },
    { ...guest(106, 'template', other), template: 1 },
  ];
  const hosts = nodes.map(({ node }) => ({
    node, session: true, readOnly: [103],
    containers: guests.filter(g => g.node === node && g.type === 'lxc' && g.vmid !== 107 && g.status === 'running' && !g.template)
      .map(g => g.vmid),
  }));
  const channels = new Map(), calls = [], files = new Map();
  for (const id of ['lxc:101', 'lxc:102', 'lxc:103', 'vm:104', ...nodes.map(n => 'node:' + n.node)])
    files.set(id, new Map([['/' + id.split(':')[1] + '.txt', 'From ' + id], ['/docs/notes.txt', 'Notes']]));

  files.set(107, new Map([['/direct.txt', 'Direct login']]));

  async function respond(route, body) {
    const pane = body.pane ?? 'main';
    if (route === '/api/session') return Response.json({ error: 'Signed out' }, { status: 401 });
    if (route === '/api/login') return { username: 'root@pam' };
    if (route === '/api/config') return {
      atlas: true, sftpEnabled: true, vmExplorerEnabled: true, protectedIds: [], hostAccess: true,
      consoleEnabled: true, persistWorkspace: false, configuredNodes: nodes.map(n => n.node),
    };
    if (route === '/api/logout') { channels.clear(); return {}; }
    if (route === '/api/idle' || route === '/api/activity') return { minutes: 0 };
    if (route === '/api/atlas-release') return { status: 'disabled' };
    if (route === '/api/resources') return [...nodes, ...guests];
    if (route === '/api/history' || route === '/api/tasks') return [];
    if (route === '/api/addresses') return { rows: [], gateways: [], checkedAt: Date.now() };
    calls.push({ route, pane, ...body });
    if (route === '/api/sftp/targets') return { ids: [107], hosts };
    if (route === '/api/sftp/close') {
      await server.beforeClose?.(pane);
      channels.delete(pane);
      return {};
    }
    if (route === '/api/sftp/connect') {
      assert.match(pane, /^(main|explorer-([1-9]|1[01]))$/);
      assert.ok(files.has(body.vmid), 'Unknown file target ' + body.vmid);
      channels.set(pane, body.vmid);
      return { cwd: '/' };
    }
    const vm = route.startsWith('/api/vmfiles/');
    if (vm) {
      assert.equal(body.vmid, 104);
      assert.equal(body.node, other);
      assert.equal(body.type, 'qemu');
    } else {
      assert.ok(route.startsWith('/api/sftp/'), 'Unexpected API call ' + route);
      assert.equal(channels.get(pane), body.vmid, 'Crossed file channels for ' + pane);
    }
    const storage = files.get(vm ? 'vm:104' : body.vmid);
    if (route.endsWith('/list')) {
      const entries = body.path === '/' ? [{ name: 'docs', type: 'dir' }] : [];
      for (const [file, text] of storage) {
        if ((file.slice(0, file.lastIndexOf('/')) || '/') === body.path)
          entries.push({ name: file.split('/').at(-1), type: 'file', size: text.length });
      }
      return { cwd: body.path, entries };
    }
    if (route.endsWith('/read')) return { data: Buffer.from(storage.get(body.path)).toString('base64'), revision: 'r1' };
    if (route.endsWith('/move')) {
      assert.ok(storage.has(body.path));
      assert.ok(!storage.has(body.destination));
      storage.set(body.destination, storage.get(body.path));
      storage.delete(body.path);
      return {};
    }
    if (route.endsWith('/write')) {
      assert.notEqual(body.vmid, 'lxc:103', 'Read-only destination');
      assert.equal(body.revision, null, 'Copy must be create-only');
      assert.ok(!storage.has(body.path), 'Unexpected overwrite');
      storage.set(body.path, Buffer.from(body.data, 'base64').toString());
      return {};
    }
    assert.fail('Unexpected API call ' + route);
  }
  return { calls, files, channels, respond };
}

let server = fixture(false);
globalThis.fetch = async (path, options = {}) => {
  const url = new URL(path, window.location.href);
  try {
    assert.equal(url.origin, window.location.origin);
    const result = await server.respond(url.pathname, JSON.parse(options.body || '{}'));
    return result instanceof Response ? result : Response.json(result);
  } catch (error) {
    errors.push(error);
    return Response.json({ error: error.message }, { status: 500 });
  }
};

async function settle() {
  await nextTurn();
  if (errors.length) throw errors.shift();
}
async function click(selector, root = document) {
  const button = $(selector, root);
  assert.ok(button && !button.disabled, 'Unavailable control ' + selector);
  button.focus();
  button.click();
  await settle();
}
function input(field, text) {
  field.value = text;
  field.dispatchEvent(new Event('input', { bubbles: true }));
}
function key(el, key, altKey = false) {
  const event = new KeyboardEvent('keydown', { key, altKey, bubbles: true, cancelable: true });
  el.dispatchEvent(event);
  assert.ok(event.defaultPrevented, 'Unhandled key ' + key);
}
async function signIn(multi = false) {
  server = fixture(multi);
  const form = $('#sign');
  form.elements.username.value = 'root@pam';
  form.elements.password.value = 'mock';
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await settle();
  await click('aside [data-page=files]');
  checkGrid(1);
  const [first] = panes();
  if (multi) assert.equal($('.ex-machine[data-id="102"]', first), null, 'Initial picker must respect node scope');
  await click('.ex-machine[data-id="101"]', first);
  assert.ok(row(first, '101.txt'));
  return first;
}
function checkGrid(count) {
  assert.equal(panes().length, count);
  assert.equal($('.xf-grid').dataset.count, String(count));
  assert.equal(all('.xf-active').length, 1);
  assert.equal($('[data-xf-add]').disabled, count === 12);
  const ids = all('#files [id]').map(el => el.id);
  assert.equal(new Set(ids).size, ids.length, 'Duplicate explorer control IDs');
  panes().forEach((pane, i) => {
    assert.equal($('.xf-number', pane).textContent, String(i + 1));
    assert.equal($('[data-xf-close]', pane).hidden, count === 1);
  });
}
async function pickPane(name, keyboard = false) {
  const count = panes().length;
  await click('[data-xf-add]');
  const search = $('.xp-picker input');
  input(search, name);
  const buttons = all('.xp-list [data-xp-target]:enabled');
  assert.equal(buttons.length, 1, 'Expected a single match for ' + name);
  if (keyboard) key(search, 'Enter');
  else buttons[0].click();
  await settle();
  checkGrid(count + 1);
  return panes().at(-1);
}
async function add(name, keyboard = false) {
  const pane = await pickPane(name, keyboard);
  assert.equal(path(pane), '/', $('[data-part=fileError]', pane).textContent);
  return pane;
}
await import('../public/app.js');
await settle();
afterEach(async () => {
  if ($('aside [data-action=logout]')) {
    $('.atlas-ask[open] .thin')?.click();
    await settle();
    await click('aside [data-action=logout]');
    if ($('.atlas-ask[open]')) await click('.atlas-ask[open] .primary');
  }
  assert.ok($('#sign'));
  assert.deepEqual(errors, []);
});
after(() => window.close());

test('single host: duplicate connections keep independent folders and history through reordering and docking', async () => {
  const first = await signIn();
  const second = await add('web', true);
  assert.deepEqual([...server.channels], [['main', 'lxc:101'], ['explorer-1', 'lxc:101']]);
  await click('[data-f=open][title=docs]', second);
  assert.equal(path(first), '/');
  assert.equal(path(second), '/docs');
  await click('header [data-action=back]');
  assert.equal(path(second), '/');
  await click('header [data-action=forward]');
  assert.equal(path(second), '/docs');
  key($('.xf-number', second), 'ArrowLeft', true);
  assert.ok(panes()[0] === second && panes()[1] === first);
  assert.equal(path(second), '/docs');
  assert.equal(path(first), '/');
  await click('#files [data-action=dockOptions]');
  await click('.atlas-context [data-side=right]');
  await click('aside [data-page=overview]');
  assert.ok($('#desk #files')?.contains(second));
  await click('aside [data-page=files]');
  assert.ok($('.workspace > #files')?.contains(first));
  assert.equal(path(second), '/docs');
  await click('[data-xf-close]', second);
  checkGrid(1);
  assert.ok(panes()[0] === first);
  assert.deepEqual([...server.channels], [['main', 'lxc:101']]);
});

test('cluster: picker finds another node, VM and host while stopped targets stay disconnected', async () => {
  const first = await signIn(true);
  await click('[data-xf-add]');
  assert.doesNotMatch($('.xp-list').textContent, /template/);
  input($('.xp-picker input'), 'offline');
  assert.ok($('.xp-row:disabled'));
  key($('.xp-picker input'), 'Enter');
  assert.equal(panes().length, 1);
  await click('.xp-foot [data-action=close]');
  const other = await add('mirror south');
  assert.ok(row(other, '102.txt'));
  const vm = await add('workstation');
  assert.equal(target(vm), '104');
  assert.ok(row(vm, '104.txt'));
  await click('[data-xf-add]');
  await click('[data-xp-filter=node]');
  await click('.xp-row', all('.xp-list')[0]);
  const host = panes().at(-1);
  assert.match(target(host), /^node:(north|south)$/);
  assert.ok(row(host, target(host).slice(5) + '.txt'));
  await click('aside [data-page=overview]');
  const node = $('#overviewNode');
  node.value = 'south';
  node.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
  await click('aside [data-page=files]');
  assert.equal(target(first), '101');
  assert.equal(target(other), '102');
  assert.ok(row(first, '101.txt') && row(other, '102.txt'));
  await click('[data-xf-close]', other);
  checkGrid(3);
  assert.ok(!other.isConnected && panes()[1] === vm && panes()[2] === host);
  assert.equal(server.channels.get('main'), 'lxc:101');
});

test('a draft and a local upload queue protect only their own panes from closing', async () => {
  const first = await signIn();
  const editor = await add('mirror');
  await click('.fileline[title="102.txt"]', editor);
  const area = $('[data-part=editor]', editor);
  assert.equal(area.value, 'From lxc:102');
  input(area, 'Work in progress');
  await click('[data-xf-close]', editor);
  checkGrid(2);
  assert.ok(editor.isConnected);
  assert.ok(!window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
  const upload = await add('web');
  const file = new window.File(['Contents'], 'upload.txt');
  drag($('.filelist', upload), 'drop', { files: [file], types: ['Files'] });
  await settle();
  assert.match($('[data-part=fileQueue]', upload).textContent, /upload.txt/);
  assert.equal($('[data-part=fileQueue]', first).textContent, '');
  assert.equal($('[data-part=fileQueue]', editor).textContent, '');
  await click('[data-xf-close]', upload);
  checkGrid(3);
  await click('[data-f=clear]', upload);
  await click('[data-xf-close]', upload);
  checkGrid(2);
  await click('aside [data-page=overview]');
  await click('aside [data-page=files]');
  assert.equal($('[data-part=editor]', editor).value, 'Work in progress');
  input(area, 'From lxc:102');
  await click('[data-xf-close]', editor);
  checkGrid(1);
  assert.ok(!editor.isConnected && first.isConnected);
  assert.ok(window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
});

test('twelve panes stay independent when a released slot is reused before its close resolves', async () => {
  const first = await signIn(true);
  for (let i = 1; i < 12; i++) await add('web');
  assert.equal(server.channels.size, 12);
  const old = panes()[5];
  let finishClose;
  const closing = new Promise(resolve => { finishClose = resolve; });
  server.beforeClose = pane => pane === 'explorer-5' ? closing : undefined;
  try {
    await click('[data-xf-close]', old);
    checkGrid(11);
    assert.ok(!old.isConnected);
    await pickPane('mirror');
    assert.equal(server.channels.get('explorer-5'), 'lxc:101', 'Reconnected while previous close was pending');
  } finally {
    finishClose();
  }
  await settle();
  const replacement = panes().at(-1);
  assert.equal(server.channels.get('explorer-5'), 'lxc:102');
  assert.ok(row(replacement, '102.txt'));
  assert.ok(row(first, '101.txt'));
  await click('[data-f=open][title=docs]', replacement);
  assert.equal(path(replacement), '/docs');
  assert.ok(panes().slice(0, -1).every(p => path(p) === '/'));
});

function drag(element, type, dataTransfer) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
  element.dispatchEvent(event);
}
async function drop(source, destination) {
  const data = { files: [], types: [], setData(type) { this.types.push(type); } };
  drag(source, 'dragstart', data);
  drag(destination, 'dragover', data);
  drag(destination, 'drop', data);
  drag(source, 'dragend', data);
  await settle();
  assert.equal($('.xf-sending, .xf-target'), null);
  return data.dropEffect;
}

test('cross-host drag confirms a copy, preserves originals, and refuses duplicates or read-only destinations', async () => {
  const first = await signIn(true);
  const other = await add('mirror');
  const archive = await add('archive');
  const writes = () => server.calls.filter(c => c.route.endsWith('/write'));
  const copy = () => drop(row(first, '101.txt'), $('.filelist', other));
  assert.equal(await drop(row(first, '101.txt'), $('.filelist', archive)), 'none');
  assert.equal(await drop(row(first, 'docs'), $('.filelist', other)), 'none');
  assert.equal($('.atlas-ask[open]'), null);
  assert.equal(await copy(), 'copy');
  const dialog = $('.atlas-ask[open]');
  assert.match(dialog.textContent, /101.txt/);
  assert.match(dialog.textContent, /mirror/);
  assert.equal(writes().length, 0);
  await click('.thin', dialog);
  assert.equal(writes().length, 0);
  assert.equal(await copy(), 'copy');
  await click('.atlas-ask[open] .primary');
  assert.equal(writes().length, 1);
  assert.equal(writes()[0].pane, 'explorer-1');
  assert.equal(writes()[0].path, '/101.txt');
  assert.equal(server.files.get('lxc:102').get('/101.txt'), 'From lxc:101');
  assert.equal(server.files.get('lxc:101').get('/101.txt'), 'From lxc:101');
  assert.ok(row(other, '101.txt') && row(first, '101.txt'));
  await copy();
  assert.match($('[data-part=fileError]', other).textContent, /already exists/);
  assert.equal($('.atlas-ask[open]'), null);
  assert.equal(writes().length, 1);
});

test('dragging into a folder moves within a pane and copies across panes, including from read-only sources', async () => {
  const first = await signIn(true);
  const other = await add('archive');
  assert.equal(await drop(row(first, '101.txt'), row(first, 'docs')), 'move');
  assert.match($('.atlas-ask[open]').textContent, /Move.*web/);
  await click('.atlas-ask[open] .primary');
  const web = server.files.get('lxc:101');
  assert.ok(!web.has('/101.txt'));
  assert.equal(web.get('/docs/101.txt'), 'From lxc:101');
  assert.equal(await drop(row(other, '103.txt'), row(first, 'docs')), 'copy');
  assert.match($('.atlas-ask[open]').textContent, /\/docs/);
  await click('.atlas-ask[open] .primary');
  assert.equal(web.get('/docs/103.txt'), 'From lxc:103');
  assert.ok(row(first, '103.txt') && row(other, '103.txt'));
  assert.equal(path(first), '/docs');
  assert.equal(path(other), '/');
});

test('two direct login forms preserve their own credentials and session after the original pane closes', async () => {
  const first = await signIn(true);
  const second = await pickPane('direct');
  const third = await pickPane('direct');
  const a = $('[data-part=guestLogin]', second);
  const b = $('[data-part=guestLogin]', third);
  a.elements.username.value = 'first-user';
  b.elements.username.value = 'second-user';
  a.elements.password.value = 'pending';
  b.elements.password.value = 'mock';
  await click('button.primary', b);
  assert.equal(a.elements.password.value, 'pending');
  assert.equal(b.elements.password.value, '');
  assert.ok(row(third, 'direct.txt'));
  await click('[data-xf-close]', first);
  assert.equal(server.channels.has('main'), false);
  await click('button.primary', a);
  const logins = server.calls.filter(c => c.route.endsWith('/connect') && c.vmid === 107);
  assert.deepEqual(logins.map(c => [c.pane, c.username]), [['explorer-2', 'second-user'], ['explorer-1', 'first-user']]);
  await click('[data-xf-close]', third);
  checkGrid(1);
  assert.deepEqual([...server.channels], [['explorer-1', 107]]);
  assert.ok(row(second, 'direct.txt'));
});
