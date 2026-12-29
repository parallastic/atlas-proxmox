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
Object.assign(globalThis, { window, document, File: window.File, BroadcastChannel: undefined });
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

function fixture(multi, readMode) {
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
    ...(readMode === 'python' ? { pythonReadOnly: [103] } : {}),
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
      atlas: true, sftpEnabled: true, vmExplorerEnabled: true, hostAccess: true,
      protectedIds: readMode ? [103] : [], atlasServiceIds: readMode === 'atlas' ? [103] : [],
      filePermissionsEnabled: true,
      machineCreateEnabled: true, powerEnabled: true,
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
    if (route === '/api/file-access') return {
      rows: [102, 103].map(vmid => ({ vmid, locked: true, writable: false, node: other })),
    };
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
          entries.push({ name: file.split('/').at(-1), type: text === null ? 'dir' : 'file', size: text?.length ?? 0, mtime: 123 });
      }
      return { cwd: body.path, entries };
    }
    if (route.endsWith('/read')) return { data: Buffer.from(storage.get(body.path)).toString('base64'), revision: 'r1' };
    if (route.endsWith('/delete')) {
      assert.notEqual(body.vmid, 'lxc:103');
      assert.equal(body.confirm, true);
      assert.ok(storage.has(body.path));
      assert.equal(storage.get(body.path) === null, body.kind === 'dir');
      if ([...storage.keys()].some(p => p.startsWith(body.path + '/')))
        return Response.json({ error: 'Not empty' }, {status:409});
      storage.delete(body.path);
      return {ok:true};
    }
    if (route.endsWith('/copy')) {
      assert.ok(storage.has(body.path) && !storage.has(body.destination));
      assert.notEqual(storage.get(body.path), null);
      storage.set(body.destination, storage.get(body.path));
      return {ok:true};
    }
    if (route.endsWith('/move')) {
      assert.ok(storage.has(body.path));
      assert.ok(!storage.has(body.destination));
      storage.set(body.destination, storage.get(body.path));
      storage.delete(body.path);
      return {};
    }
    if (route.endsWith('/mkdir')) {
      assert.notEqual(body.vmid, 'lxc:103');
      assert.ok(!storage.has(body.path));
      storage.set(body.path, null);
      return { ok: true };
    }
    if (route === '/api/sftp/create-files') {
      assert.notEqual(body.vmid, 'lxc:103');
      assert.ok(body.files.length <= 64);
      for (const { name, data } of body.files) {
        const path = body.path + '/' + name;
        assert.ok(!storage.has(path), 'Unexpected batch overwrite');
        storage.set(path, Buffer.from(data, 'base64').toString());
      }
      return { created: body.files.length };
    }
    if (route.endsWith('/write')) {
      assert.notEqual(body.vmid, 'lxc:103', 'Read-only destination');
      assert.equal(body.revision, null, 'Copy must be create-only');
      assert.ok(!storage.has(body.path), 'Unexpected overwrite');
      const bytes = Buffer.from(body.data, 'base64');
      storage.set(body.path, /\.(zip|tar|tgz|tar\.gz)$/.test(body.path) ? bytes : bytes.toString());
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
async function openExplorer(multi = false, readMode) {
  server = fixture(multi, readMode);
  const form = $('#sign');
  form.elements.username.value = 'root@pam';
  form.elements.password.value = 'mock';
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await settle();
  await click('aside [data-page=files]');
  checkGrid(1);
  return panes()[0];
}
async function signIn(multi, readMode) {
  const first = await openExplorer(multi, readMode);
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

async function createContainer({ start = true, running = true, lag = false } = {}) {
  const respond = server.respond;
  let polls = 0, reads = 0, complete = false;
  server.respond = async (route, body) => {
    if (route === '/api/provision/options') return {
      ...body, nextId: 201, maxcpu: 8, maxmem: 16 * 2 ** 30,
      storage: [{ storage: 'local-lvm', avail: 96 * 2 ** 30 }],
      media: [{ volid: 'local:vztmpl/debian.tar.zst' }], bridges: ['vmbr0'],
    };
    if (route === '/api/provision/create') {
      const { node, vmid, type } = body;
      assert.deepEqual([node, vmid, type, body.start], ['south', 201, 'lxc', start]);
      return { node, vmid, type, upid: 'UPID:mock' };
    }
    if (route === '/api/provision/status') {
      assert.deepEqual(body, { node: 'south', upid: 'UPID:mock' });
      if (running && !polls++) return { status: 'running' };
      complete = true;
      return { status: 'stopped', exitstatus: 'OK' };
    }
    const answer = await respond(route, body);
    if (route === '/api/resources' && complete) {
      reads++;
      if (lag && reads === 1) return answer;
      const status = !start || (lag && reads === 2) ? 'stopped' : 'running';
      answer.push({ ...answer.find(g => g.vmid === 102), vmid: 201, name: 'new-guest', status });
    }
    return answer;
  };
  await click('aside [data-page=overview]');
  await click('[data-action=createMachine][data-type=lxc]');
  const node = $('#pv-node');
  node.value = 'south';
  node.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
  input($('#pv-name'), 'new-guest');
  await click('[data-pv=next]');
  await click('[data-pv=next]');
  input($('#pv-password'), 'test-only');
  input($('#pv-passwordConfirm'), 'test-only');
  if (start) await click('.pv-form [name=start]');
  await click('[data-pv=next]');
  await click('[data-pv=create]');
}

test('creation follows a closed wizard through delayed cluster inventory and refreshes all open explorers', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const landing = await openExplorer(true);
  const connected = await add('web north');
  await createContainer({ lag: true });
  assert.match($('.pv-result').textContent, /Creating LXC/);
  await click('.pv-actions [data-action=close]');
  await click('aside [data-page=files]');
  await click('[data-xf-add]');
  await click('[data-xp-filter=lxc]');
  const search = $('.xp-picker input');
  input(search, 'new-guest south');
  assert.equal($('.xp-row'), null);
  t.mock.timers.tick(1250);
  await settle();
  assert.equal($('.xp-row'), null);
  t.mock.timers.tick(1250);
  await settle();
  assert.match($('.xp-row:disabled').textContent, /Stopped/);
  t.mock.timers.tick(2500);
  await settle();
  assert.equal($('.xp-picker input'), search);
  assert.equal(search.value, 'new-guest south');
  assert.ok($('[data-xp-filter=lxc][aria-pressed=true]'));
  assert.match($('.xp-row:enabled').textContent, /new-guest.*201.*south/s);
  assert.match($('.ex-machine[data-id="201"]', landing).textContent, /new-guest/);
  for (const pane of [landing, connected]) assert.ok($('[data-part=fileGuest] option[value="201"]', pane));
  assert.equal(target(connected), '101');
  assert.ok(row(connected, '101.txt'));
  await click('.xp-row');
  const guide = panes().at(-1);
  assert.ok($('[data-f=setupNode]', guide));
  assert.match($('.ex-access-guide', guide).textContent, /LXC 201/);
  assert.deepEqual([...server.channels.values()], ['lxc:101']);
  await click('aside [data-page=overview]');
  assert.match($('.guests').textContent, /new-guest/);
});

test('a pending landing and Add explorer lookup recheck the inventory after a successful create', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const landing = await signIn(true);
  await createContainer();
  await click('.pv-actions [data-action=close]');
  await click('aside [data-page=files]');
  const stale = Promise.withResolvers();
  const respond = server.respond;
  let reads = 0;
  server.respond = async (route, body) => {
    if (route === '/api/sftp/targets' && !reads++) return stale.promise;
    return respond(route, body);
  };
  await click('[data-f=disconnect]', landing);
  await click('[data-xf-add]');
  assert.equal(reads, 1);
  t.mock.timers.tick(1250);
  await settle();
  stale.resolve({ ids: [201], hosts: [] });
  await settle();
  assert.equal(reads, 2);
  assert.match($('.ex-machine[data-id="201"]', landing).textContent, /new-guest/);
  input($('.xp-picker input'), '201');
  await click('.xp-row');
  assert.ok($('[data-f=setupNode]', panes().at(-1)));
  assert.equal(server.channels.size, 0);
});

test('a stopped new container is listed and the result links the owner to setup for the selected node', async () => {
  await openExplorer(true);
  await createContainer({ start: false, running: false });
  assert.match($('.pv-result').textContent, /Start the container/);
  await click('[data-pv=setup]');
  assert.match($('#modalTitle').textContent, /south/);
  assert.match($('.op-setup').textContent, /LXC 201/);
  await click('#overlay [data-action=close]');
  await click('aside [data-page=files]');
  assert.match($('.ex-machine[data-id="201"]').textContent, /Stopped/);
  assert.equal(server.channels.size, 0);
});

test('machine menu follows its own explorer across splits, scrolling, reordering and closing', async t => {
  const first = await signIn(true);
  const second = await add('mirror south');
  const last = await add('archive');
  const grid = $('.xf-grid');
  const rect = (left, top, width, height) => () => new window.DOMRect(left, top, width, height);
  grid.getBoundingClientRect = rect(10, 80, 1000, 670);
  let resize;
  const original = window.ResizeObserver;
  window.ResizeObserver = class {
    constructor(fn) { resize = fn; }
    observe() {}
    disconnect() { resize = null; }
  };
  t.after(() => { window.ResizeObserver = original; });
  const anchor = (pane, x, y, width, triggerWidth = width - 90) => {
    pane.getBoundingClientRect = rect(x, y, width, 325);
    $('[data-part=fileGuest]', pane).getBoundingClientRect = rect(x + 45, y + 8, triggerWidth, 30);
  };
  // A stale trigger measurement from the unsplit grid must never spill across a second explorer.
  anchor(first, 10, 80, 492, 910);
  anchor(second, 518, 80, 492);
  anchor(last, 10, 417, 1000);
  const menu = () => $('.atlas-menu[open]');
  function check(pane) {
    const bounds = pane.getBoundingClientRect();
    const style = menu().style;
    assert.ok(parseFloat(style.left) >= bounds.left);
    assert.ok(parseFloat(style.left) + parseFloat(style.width) <= bounds.right);
    assert.ok(parseFloat(style.top) >= bounds.top);
    assert.ok(parseFloat(style.top) + parseFloat(style.maxHeight) <= bounds.bottom);
  }
  await click('[data-part=fileGuest]', first);
  check(first);
  anchor(first, 10, 80, 303);
  resize();
  check(first);
  anchor(first, 10, 100, 303);
  grid.dispatchEvent(new Event('scroll'));
  check(first);
  const search = $('.atlas-menu input');
  assert.equal(document.activeElement, search);
  input(search, 'web');
  assert.equal($('#atlas-options [role=option] small').textContent, 'LXC 101');
  key(search, 'Escape');
  assert.equal(document.activeElement, $('[data-part=fileGuest]', first));
  assert.equal(resize, null);
  await click('[data-part=fileGuest]', second);
  check(second);
  input($('.atlas-menu input'), 'archive');
  key($('.atlas-menu input'), 'Enter');
  await settle();
  assert.equal(target(second), '103');
  assert.equal(target(first), '101');
  await click('[data-part=fileGuest]', last);
  check(last);
  assert.ok(parseFloat(menu().style.width) <= 520);
  key($('.atlas-menu input'), 'Escape');
  await click('[data-xf-close]', second);
  key($('.xf-number', last), 'ArrowLeft', true);
  anchor(last, 10, 80, 492);
  await click('[data-part=fileGuest]', last);
  check(last);
  await click('[data-xf-close]', last);
  assert.equal(menu(), null);
  assert.equal(resize, null);
});

test('preferences explains the Atlas and Python locks without granting a write switch', async () => {
  await signIn(true, 'atlas');
  await click('aside [data-action=settings]');
  await click('#overlay [data-action=filePermissions]');
  assert.match($('.fp-row[data-vmid="103"] .fp-locked').textContent, /runs Atlas/);
  assert.match($('.fp-row[data-vmid="102"] .fp-locked').textContent, /Python reader/);
  assert.equal($('.fp-row select'), null);
  await click('#overlay [data-action=close]');
});

function editablePolicy() {
  const respond = server.respond;
  const policy = { mode: 'default', helper: false, revision: 0 };
  policy.set = mode => {
    policy.mode = mode;
    policy.revision++;
    for (const [pane, target] of server.channels)
      if (target === 'lxc:103') server.channels.delete(pane);
  };
  server.respond = async (route, body) => {
    if (route === '/api/file-access') {
      if (body.confirm) {
        assert.equal(body.vmid, 103);
        assert.equal(body.node, 'south');
        assert.equal(body.revision, String(policy.revision));
        policy.set(body.mode);
      }
      return { revision: String(policy.revision), rows: [
        { vmid: 103, node: 'south', mode: policy.mode, protected: true,
          writable: policy.mode === 'write', locked: false, defaultWritable: false },
      ] };
    }
    const result = await respond(route, body);
    if (route !== '/api/sftp/targets') return result;
    const fresh = structuredClone(result);
    const host = fresh.hosts.find(h => h.node === 'south');
    if (policy.helper) host.helperReadOnly = [103];
    else if (policy.mode === 'write') {
      host.readOnly = [];
      host.writableProtected = [103];
    }
    return fresh;
  };
  return policy;
}

async function changeFileAccess(mode) {
  await click('aside [data-action=settings]');
  await click('#overlay [data-action=filePermissions]');
  const select = $('.fp-row[data-vmid="103"] select');
  select.value = mode;
  select.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
  await click('.atlas-ask[open] .primary');
  await click('#overlay [data-action=close]');
}

test('Manage access opens the exact protected LXC and clearing the filter shows all rows', async () => {
  await signIn(true, 'protected');
  const pane = await add('archive');
  const respond = server.respond;
  server.respond = async (route, body) => {
    const result = await respond(route, body);
    if (route === '/api/file-access') {
      result.rows[1].locked = false;
      result.rows.push({ ...result.rows[0], vmid: 1030 });
    }
    return result;
  };
  await click('.ex-read-reason [data-action=filePermissions][data-access-id="103"]', pane);
  const filter = $('.fp-controls input');
  const rows = () => all('.fp-row:not([hidden])').map(el => el.dataset.vmid);
  assert.equal(filter.value, '103');
  assert.deepEqual(rows(), ['103']);
  assert.ok($('.fp-row:not([hidden]) select'));
  input(filter, '');
  assert.deepEqual(rows(), ['102', '103', '1030']);
  await click('#overlay [data-action=close]');
});

test('owner changes reconnect both protected panes and a refresh keeps host restrictions', async () => {
  const first = await signIn(true, 'protected');
  const left = await add('archive'), right = await add('archive');
  const policy = editablePolicy();
  await click('[data-f=open][title=docs]', right);
  const start = server.calls.length;
  await changeFileAccess('write');
  assert.equal(server.calls.slice(start).filter(c => c.route === '/api/sftp/targets').length, 1);
  assert.equal(server.calls.slice(start).filter(c => c.route === '/api/sftp/connect').length, 2);
  assert.equal(path(first), '/');
  assert.equal(path(right), '/docs');
  for (const pane of [left, right]) assert.ok($('[data-f=upload]', pane));
  policy.set('read');
  await click('[data-f=reload]', right);
  assert.equal(path(right), '/docs');
  assert.ok($('.ex-read-reason', right));
  assert.equal($('[data-f=upload]', right), null);
  policy.helper = true;
  await changeFileAccess('write');
  for (const pane of [left, right]) {
    assert.match($('.ex-read-reason', pane).textContent, /host helper/i);
    assert.equal($('[data-f=upload]', pane), null);
    assert.equal($('.ex-read-reason [data-action=filePermissions]', pane), null);
  }
});

test('focus and restored pages adopt another tab’s permissions without reopening unchanged channels', async () => {
  await signIn(true, 'protected');
  const pane = await add('archive');
  const policy = editablePolicy();
  const connections = () => server.calls.filter(c => c.route === '/api/sftp/connect').length;
  const start = connections();
  policy.set('write');
  window.dispatchEvent(new Event('focus'));
  await settle();
  assert.equal(connections(), start + 1);
  assert.ok($('[data-f=upload]', pane));
  window.dispatchEvent(new Event('focus'));
  await settle();
  assert.equal(connections(), start + 1);
  policy.set('read');
  window.dispatchEvent(new window.PageTransitionEvent('pageshow', { persisted: true }));
  await settle();
  assert.equal(connections(), start + 2);
  assert.ok($('.ex-read-reason', pane));
  assert.equal($('[data-f=upload]', pane), null);
});

test('read-only changes preserve a draft and restore Save without replaying the edit', async () => {
  await signIn(true, 'protected');
  const pane = await add('archive');
  editablePolicy();
  await changeFileAccess('write');
  await click('.fileline[title="103.txt"]', pane);
  const draft = $('[data-part=editor]', pane);
  input(draft, 'Keep this draft');
  await changeFileAccess('read');
  assert.equal(draft.readOnly, true);
  assert.equal($('[data-part=save]', pane), null);
  assert.match($('.ed-state', pane).textContent, /draft/i);
  await changeFileAccess('write');
  assert.equal($('[data-part=editor]', pane), draft);
  assert.equal(draft.value, 'Keep this draft');
  assert.equal(draft.readOnly, false);
  assert.ok($('[data-part=save]', pane));
  assert.equal(server.calls.some(c => c.route.endsWith('/write')), false);
});

for (const [mode, reason] of [
  ['atlas', /runs Atlas/], ['protected', /protected/], ['python', /Python file reader/],
  [undefined, /host connection/],
]) test('read-only folder and editor explain the restriction for ' + (mode || 'host access'), async () => {
  const first = await signIn(true, mode);
  const locked = await add('archive');
  assert.equal($('.ex-read-reason', first), null);
  assert.match($('.ex-read-reason', locked).textContent, reason);
  assert.equal($('[data-f=upload]', locked), null);
  await click('.fileline[title="103.txt"]', locked);
  assert.ok($('[data-part=editor]', locked).readOnly);
  assert.match($('.ed-state', locked).textContent, reason);
  assert.equal($('[data-part=save]', locked), null);
});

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

test('the first explorer opens either host and switches across nodes without adding a pane', async () => {
  const first = await openExplorer(true);
  const select = $('[data-part=fileGuest]', first);
  assert.equal(select.options[0].textContent, 'All machines');
  for (const id of ['node:north', 'node:south', '101', '102', '104']) {
    assert.ok($(`.ex-machine[data-id="${id}"]`, first), 'Missing connection ' + id);
    assert.ok($(`option[value="${id}"]`, select), 'Missing menu option ' + id);
  }
  assert.equal($('.ex-machine[data-id="106"]', first), null, 'Templates stay hidden');
  assert.equal($('option[value="105"]', select), null, 'Stopped guests cannot be opened');
  await click('.ex-machine[data-id="node:south"]', first);
  assert.ok(row(first, 'south.txt'));
  for (const [query, id, name] of [['north', 'node:north', 'north'], ['mirror', '102', '102'],
    ['workstation', '104', '104'], ['web', '101', '101']]) {
    await click('[data-part=fileGuest]', first);
    const search = $('.atlas-menu input');
    input(search, query);
    key(search, 'Enter');
    await settle();
    checkGrid(1);
    assert.equal(target(first), id);
    assert.ok(row(first, name + '.txt'));
  }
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
  const choices = pane => all('[data-part=fileGuest] option', pane).map(o => o.value);
  assert.deepEqual(choices(first), choices(other));
  assert.ok(choices(first).includes('node:north') && choices(first).includes('node:south'));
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

test('read-only folders search beyond page one and select all matching files for transfer', async () => {
  const pane = await openExplorer(true);
  const files = server.files.get('lxc:103');
  for (let n = 1; n <= 252; n++) files.set('/sample-' + n + '.txt', 'x');
  await click('.ex-machine[data-id="103"]', pane);
  const query = $('[data-part=fileQuery]', pane);
  assert.equal(all('.filerow', pane).length, 250);
  assert.equal(row(pane, 'sample-252.txt'), undefined);
  input(query, 'sample-252.txt');
  assert.ok(row(pane, 'sample-252.txt'));
  assert.equal($('.ex-paging', pane), null);
  input(query, 'sample-');
  await click('[data-part=exAll]', pane);
  assert.match($('[data-part=exSelection]', pane).textContent, /252 selected/);
  await click('[data-f=folderPage][data-page="1"]', pane);
  assert.equal($('[data-part=fileError]', pane).textContent, '');
  assert.equal(all('.filerow.picked', pane).length, 2);
  assert.ok($('[data-part=exAll]', pane).checked);
  assert.ok($('[data-pick]', row(pane, 'sample-252.txt')).checked);
  await click('[data-part=exSelection] [data-f=transfer]', pane);
  assert.equal(server.calls.filter(c => c.route.endsWith('/read')).length, 252);
  await click('.ex-transfer summary', pane);
  await click('[data-f=transferPage][data-page="1"]', pane);
  assert.ok($('.ex-transfer details', pane).open);
  assert.equal(all('.ex-transfer [data-f=omit]', pane).length, 2);
  await click('.ex-transfer [aria-label="Remove sample-251.txt"]', pane);
  assert.match($('.ex-transfer strong', pane).textContent, /251 files/);
  assert.equal($('.ex-transfer .fileitems span', pane).textContent, 'sample-252.txt');
  assert.equal(server.calls.some(c => c.route.endsWith('/write')), false);
  await click('.ex-transfer [data-f=release]', pane);
});

test('upload queue checks conflicts across pages and removes the correct file on page two', async () => {
  const pane = await signIn();
  const files = Array.from({ length: 250 }, (_, n) => new window.File(['x'], 'queue-' + n + '.txt'));
  files.push(new window.File(['conflict'], '101.txt'));
  drag($('.filelist', pane), 'drop', { files, types: ['Files'] });
  await settle();
  const tray = $('[data-part=fileQueue]', pane);
  assert.match($('.filebar strong', tray).textContent, /251 queued/);
  assert.equal(all('[data-f=remove]', tray).length, 250);
  assert.ok($('[data-f=send]', tray).disabled);
  await click('[data-f=queuePage][data-page="1"]', tray);
  assert.equal(all('[data-f=remove]', tray).length, 1);
  assert.match($('.fileitems', tray).textContent, /101\.txt.*Already exists/);
  await click('[data-f=remove]', tray);
  assert.equal($('.ex-paging', tray), null);
  assert.match($('.filebar strong', tray).textContent, /250 queued/);
  assert.equal(all('[data-f=remove]', tray).length, 250);
  assert.equal($('.fileitems span', tray).textContent, 'queue-0.txt');
  assert.equal($('[data-f=send]', tray).disabled, false);
  assert.equal(server.calls.some(c => c.route.endsWith('/write')), false);
  await click('[data-f=clear]', tray);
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

function loseConnection(pane, action, code, status = 409) {
  const respond = server.respond;
  server.respond = async (route, body) => {
    if (route !== '/api/sftp/' + action || (body.pane || 'main') !== pane) return respond(route, body);
    server.respond = respond;
    server.calls.push({ route, pane, ...body });
    if (code) server.channels.delete(pane);
    return Response.json({ code, error: code ? 'Reopen this folder.' : 'The destination changed.' }, { status });
  };
}

test('idle copy destination keeps its folder, search and clipboard until an explicit, confirmed paste', async () => {
  const first = await signIn(true);
  const other = await add('mirror');
  await click('[data-f=open][title=docs]', other);
  input($('[data-part=fileQuery]', other), 'notes');
  await click('[data-pick]', other);
  loseConnection('explorer-1', 'write', 'SFTP_PANE_CLOSED');
  await drop(row(first, '101.txt'), $('.filelist', other));
  await click('.atlas-ask[open] .primary');
  const writes = () => server.calls.filter(c => c.route.endsWith('/write'));
  const panel = $('[data-part=fileReopen]', other);
  assert.equal(writes().length, 1);
  assert.match(panel.textContent, /destination.*mirror.*10 idle minutes.*Reconnect/s);
  assert.equal($('[data-f=reopen]', first), null);
  assert.equal($('[data-f=paste]', other), null);
  assert.match($('.ex-transfer', other).textContent, /Reconnect/);
  assert.equal(await drop(row(first, '101.txt'), $('.filelist', other)), 'none');
  assert.match($('#notice').textContent, /Reconnect the destination/);
  await click('[data-f=reopen]', other);
  assert.equal(writes().length, 1);
  assert.equal(path(other), '/docs');
  assert.equal($('[data-part=fileQuery]', other).value, 'notes');
  assert.ok($('[data-pick]', other).checked);
  assert.ok(panel.hidden);
  await click('.ex-transfer [data-f=paste]', other);
  assert.equal(writes().length, 1);
  await click('.atlas-ask[open] .primary');
  assert.equal(writes().length, 2);
  assert.equal(server.files.get('lxc:102').get('/docs/101.txt'), 'From lxc:101');
});

test('a non-JSON gateway timeout after a committed copy checks the destination and never duplicates the write', async () => {
  const first = await signIn(true);
  const other = await add('mirror');
  const respond = server.respond;
  server.respond = async (route, body) => {
    const result = await respond(route, body);
    if (route !== '/api/sftp/write') return result;
    server.respond = respond;
    return new Response(null, { status: 504 });
  };
  await drop(row(first, '101.txt'), $('.filelist', other));
  await click('.atlas-ask[open] .primary');
  assert.match($('[data-part=fileReopen]', other).textContent, /destination.*interrupted.*Check the folder/);
  assert.ok(server.files.get('lxc:102').has('/101.txt'));
  assert.equal(row(other, '101.txt'), undefined);
  await click('[data-f=reopen]', other);
  assert.ok(row(other, '101.txt'));
  assert.match($('.ex-transfer', other).textContent, /already exists/);
  assert.equal($('.ex-transfer [data-f=paste]', other), null);
  assert.equal(server.calls.filter(c => c.route.endsWith('/write')).length, 1);
});

test('direct login reconnect preserves the draft, clears the password and never repeats an uncertain save', async () => {
  await signIn(true);
  const other = await pickPane('direct');
  const form = $('[data-part=guestLogin]', other);
  form.elements.username.value = 'reader';
  form.elements.password.value = 'mock';
  await click('button.primary', form);
  await click('.fileline[title="direct.txt"]', other);
  const editor = $('[data-part=editor]', other);
  input(editor, 'unsaved draft');
  loseConnection('explorer-1', 'write', 'SFTP_INTERRUPTED', 504);
  await click('[data-part=save]', other);
  await click('.atlas-ask[open] .primary');
  assert.ok(editor.readOnly);
  assert.match($('[data-part=fileReopen]', other).textContent, /interrupted.*Check the folder/);
  const again = $('[data-part=guestLogin]', other);
  assert.equal(again.elements.username.value, 'reader');
  assert.equal(again.elements.password.value, '');
  again.elements.password.value = 'new password';
  await click('button.primary', again);
  assert.equal(again.elements.password.value, '');
  assert.equal(editor, $('[data-part=editor]', other));
  assert.equal(editor.value, 'unsaved draft');
  assert.equal(editor.readOnly, false);
  assert.match($('.ed-state', other).textContent, /Unsaved changes/);
  assert.equal(server.calls.filter(c => c.route.endsWith('/write')).length, 1);
});

test('an expired source host sign-in asks for the correct node, then restores just that pane', async () => {
  const first = await signIn(true);
  const other = await add('mirror');
  const respond = server.respond;
  server.respond = async (route, body) => {
    if (route !== '/api/host-session') return respond(route, body);
    assert.equal(body.node, 'north');
    return { connected: body.password === 'mock' };
  };
  loseConnection('main', 'read', 'SFTP_HOST_REQUIRED');
  await drop(row(first, '101.txt'), $('.filelist', other));
  assert.match($('[data-part=fileReopen]', first).textContent, /source.*Host sign-in expired/);
  assert.ok($('[data-part=fileReopen]', other).hidden);
  await click('[data-f=reopen]', first);
  const hostForm = $('#overlay .op-host form');
  $('input', hostForm).value = 'mock';
  await click('.primary', hostForm);
  assert.equal($('[data-part=fileReopen]', first).hidden, true);
  assert.ok(row(first, '101.txt'));
  assert.equal(server.calls.filter(c => c.route.endsWith('/write')).length, 0);
});

test('only a closed shared channel on a safe read reopens automatically, ordinary conflicts stay visible', async () => {
  const first = await signIn();
  loseConnection('main', 'list', 'SFTP_PANE_CLOSED');
  await click('[data-f=open][title=docs]', first);
  assert.equal(path(first), '/docs');
  loseConnection('main', 'list');
  await click('[data-f=reload]', first);
  assert.match($('[data-part=fileError]', first).textContent, /destination changed/);
  assert.equal($('[data-part=fileReopen]', first).hidden, true);
  assert.equal(server.calls.filter(c => c.route.endsWith('/connect')).length, 2);
});

test('a reconnected pane can leave a missing or inaccessible destination without replaying the copy', async () => {
  const first = await signIn(true);
  const vm = await add('workstation');
  const other = await add('mirror');
  const respond = server.respond;
  for (const status of [404, 403]) {
    await click('[data-f=open][title=docs]', other);
    loseConnection('explorer-2', 'write', 'SFTP_INTERRUPTED', 504);
    await drop(row(vm, '104.txt'), $('.filelist', other));
    await click('.atlas-ask[open] .primary');
    let denied = 0;
    server.respond = async (route, body) => {
      if (route === '/api/sftp/list' && body.pane === 'explorer-2' && body.path === '/docs') {
        denied++;
        return Response.json({ error: status === 404 ? 'File path not found.' : 'The filesystem denied access to this folder.' }, { status });
      }
      return respond(route, body);
    };
    await click('[data-f=reopen]', other);
    assert.equal(denied, 1);
    assert.equal(path(other), '/');
    assert.match($('[data-part=fileError]', other).textContent, /\/docs/);
    assert.ok($('[data-part=fileReopen]', other).hidden);
    assert.ok($('.ex-transfer [data-f=paste]', other));
    assert.ok(row(vm, '104.txt') && row(first, '101.txt'));
    assert.ok(!server.files.get('lxc:102').has('/104.txt'));
    assert.equal($('.atlas-ask[open]'), null);
    server.respond = respond;
  }
  assert.equal(server.calls.filter(c => c.route.endsWith('/write')).length, 2);
});

test('cross-host drag confirms a copy, preserves originals, and refuses duplicates or read-only destinations', async () => {
  const first = await signIn(true);
  const other = await add('mirror');
  const archive = await add('archive');
  const writes = () => server.calls.filter(c => c.route.endsWith('/write'));
  const copy = () => drop(row(first, '101.txt'), $('.filelist', other));
  assert.equal(await drop(row(first, '101.txt'), $('.filelist', archive)), 'none');
  assert.equal(await drop(row(first, 'docs'), $('.filelist', other)), 'copy');
  assert.match($('[data-part=fileError]', other).textContent, /already exists/);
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

async function archiveMenu(pane, name) {
  const item = row(pane, name);
  assert.ok(item, 'Expected ' + name);
  for (const b of all('button', item)) b.getClientRects = () => [new window.DOMRect(50, 50, 25, 25)];
  $('.fileline', item).dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }));
  await settle();
  return all('.atlas-context[open] [role=menuitem]');
}

async function archiveDone(pane) {
  for (let n = 0; n < 200 && pane.matches('.filebusy'); n++) await new Promise(r => setTimeout(r, 5));
  assert.equal($('[data-part=fileError]', pane).textContent, '');
  assert.equal(pane.matches('.filebusy'), false);
}

test('right-click a folder to compress it and extract beside the original in the correct pane', async () => {
  const first = await signIn(true);
  const second = await add('mirror south');
  const menu = await archiveMenu(second, 'docs');
  menu.find(b => b.textContent.includes('Compress')).click();
  await settle();
  const dialog = $('.atlas-ask[open]');
  assert.equal($('input[name=filename]', dialog).value, 'docs');
  const format = $('select[name=format]', dialog);
  format.value = 'tar.gz';
  format.dispatchEvent(new Event('change', { bubbles: true }));
  await click('.primary', dialog);
  await archiveDone(second);
  assert.ok(row(second, 'docs.tar.gz'));
  assert.ok(!row(first, 'docs.tar.gz'));
  const files = server.files.get('lxc:102');
  const extract = (await archiveMenu(second, 'docs.tar.gz')).find(b => b.textContent.includes('Extract'));
  extract.click();
  await settle();
  const unpack = $('.atlas-ask[open]');
  assert.equal($('input[name=filename]', unpack).value, 'docs-2');
  await click('.primary', unpack);
  await archiveDone(second);
  assert.equal(files.get('/docs-2/docs/notes.txt'), 'Notes');
  assert.equal(files.get('/docs/notes.txt'), 'Notes');
});

test('archive selection offers formats, respects cancellation and never enables writes for a protected Atlas reader', async () => {
  const pane = await signIn(true, 'atlas');
  await click('[data-pick]', row(pane, 'docs'));
  await click('[data-f=compress]', pane);
  assert.equal(all('.ex-pack select[name=format] option').length, 3);
  await click('.atlas-ask[open] .thin');
  const readOnly = await add('archive');
  await click('[data-pick]', row(readOnly, 'docs'));
  await click('[data-f=compress]', readOnly);
  assert.ok($('.ex-pack'));
  assert.equal($('.ex-pack select[name=where]'), null);
  assert.match($('.atlas-ask[open]').textContent, /runs Atlas/);
  await click('.atlas-ask[open] .thin');
  assert.ok(!server.calls.some(c => /\/(write|mkdir|begin)$/.test(c.route)));
});

test('editor review is local, preserves BOM and mixed newlines, and keeps the revision guard after a backup', async () => {
  const first = await openExplorer(true);
  const files = server.files.get('lxc:101');
  const original = '\uFEFF# web\r\nport=8080\nname=api\r\n';
  files.set('/web.conf', original);
  await click('.ex-machine[data-id="101"]', first);
  await click('.fileline[title="web.conf"]', first);
  const area = $('[data-part=editor]', first);
  assert.equal(area.value, '# web\nport=8080\nname=api\n');
  assert.equal($('[data-ed=language]', first).value, 'properties');
  const draft = area.value.replace('8080', '443').replace('api', '<script>unsafe</script>');
  input(area, draft);
  assert.ok($('[data-ed=terminal]', first).disabled);
  await click('[data-part=save]', first);
  const form = $('.ed-review');
  assert.match(form.textContent, /port=443/);
  assert.equal($('script', form), null);
  assert.equal($('input', form).checked, false);
  await click('.atlas-ask[open] .thin');
  assert.equal(area.value, draft);
  assert.equal(server.calls.filter(c => /\/(copy|write)$/.test(c.route)).length, 0);

  const respond = server.respond;
  const changes = [];
  server.respond = async (route, body) => {
    if (route === '/api/sftp/copy') {
      changes.push('copy');
      assert.equal(body.path, '/web.conf');
      assert.equal(body.vmid, 'lxc:101');
      assert.match(body.destination, /^\/web\.conf\.atlas-\d+\.bak$/);
      assert.ok(!files.has(body.destination));
      files.set(body.destination, files.get(body.path));
      return { ok: true };
    }
    if (route === '/api/sftp/write') {
      changes.push('write');
      assert.equal(body.path, '/web.conf');
      assert.equal(body.revision, 'r1');
      assert.equal(Buffer.from(body.data, 'base64').toString(),
        original.replace('8080', '443').replace('api', '<script>unsafe</script>'));
      return Response.json({ error: 'File changed externally.' }, { status: 409 });
    }
    return respond(route, body);
  };
  await click('[data-part=save]', first);
  await click('.atlas-ask[open] .ed-review input');
  await click('.atlas-ask[open] .primary');
  assert.deepEqual(changes, ['copy', 'write']);
  assert.match($('[data-part=fileError]', first).textContent, /changed externally/);
  assert.equal(area.value, draft);
  assert.equal(files.get('/web.conf'), original);
  assert.ok(!$('[data-part=save]', first).disabled);
});

test('declined or failed backups never replace a file, and VM saves explain the SFTP requirement', async () => {
  const first = await signIn(true);
  await click('.fileline[title="101.txt"]', first);
  const area = $('[data-part=editor]', first);
  const respond = server.respond;
  let attempts = 0;
  server.respond = async (route, body) => {
    if (route === '/api/sftp/copy') {
      attempts++;
      return Response.json({ error: 'The destination already exists.' }, { status: 409 });
    }
    return respond(route, body);
  };
  input(area, 'v1');
  await click('[data-part=save]', first);
  input(area, 'new draft');
  await click('.atlas-ask[open] .primary');
  assert.match($('[data-part=fileError]', first).textContent, /text changed/);
  await click('[data-part=save]', first);
  await click('.atlas-ask[open] .ed-review input');
  await click('.atlas-ask[open] .primary');
  assert.equal(attempts, 1);
  assert.equal(server.calls.filter(c => c.route.endsWith('/write')).length, 0);
  assert.match($('[data-part=fileError]', first).textContent, /Original not replaced.*already exists/);
  assert.equal(area.value, 'new draft');
  assert.ok(!area.readOnly);
  const vm = await add('workstation');
  await click('.fileline[title="104.txt"]', vm);
  input($('[data-part=editor]', vm), 'unsaved text');
  await click('[data-part=save]', vm);
  assert.equal($('.atlas-ask[open] .ed-review input'), null);
  assert.match($('.atlas-ask[open] .ed-backup').textContent, /SFTP/);
  await click('.atlas-ask[open] .thin');
});

test('terminal shortcuts preview the exact machine and never paste or open anything on cancel', async () => {
  const first = await signIn(true);
  await click('.fileline[title="101.txt"]', first);
  await click('[data-ed=terminal]', first);
  const form = $('.atlas-ask[open] .ed-terminal');
  assert.match($('#atlas-message').textContent, /web.*101/);
  assert.equal($('code', form).textContent, "nano -- '/101.txt'");
  await click('input[value=vim]', form);
  assert.equal($('code', form).textContent, "vim -- '/101.txt'");
  await click('.atlas-ask[open] .thin');
  assert.ok($('[data-part=editor]', first));
  assert.equal(server.calls.filter(c => c.route.includes('console')).length, 0);
});


test('right-click Extract handles a ZIP over 1,024 entries in the correct host pane', async () => {
  const { packZip } = await import('../public/archive.js');
  const first = await signIn(true);
  const storage = server.files.get('lxc:102');
  const archive = await packZip(Array.from({ length: 2050 }, (_, i) =>
    ({ path: 'assets/' + i, directory: false, blob: new Blob([String(i)]) })));
  storage.set('/bundle.zip', Buffer.from(await archive.arrayBuffer()));
  const second = await add('mirror south');
  const extract = (await archiveMenu(second, 'bundle.zip')).find(b => b.textContent.includes('Extract'));
  extract.click();
  await settle();
  const dialog = $('.atlas-ask[open]');
  assert.match(dialog.textContent, /100,000 items and 8 GiB/);
  await click('.primary', dialog);
  await archiveDone(second);
  assert.ok(row(second, 'bundle'));
  assert.ok(!row(first, 'bundle'));
  assert.equal(storage.get('/bundle/assets/2049'), '2049');
  const batches = server.calls.filter(c => c.route.endsWith('/create-files'));
  assert.equal(batches.length, Math.ceil(2050 / 64));
  assert.ok(batches.every(c => c.vmid === 'lxc:102' && c.path === '/bundle/assets'));
});


test('large files cross panes by download ticket and ordered chunks after confirmation', async t => {
  const source = await signIn(true);
  const destination = await add('mirror');
  const bytes = Buffer.alloc(9 * 1024 ** 2 + 71, 42);
  server.files.get('lxc:101').set('/large.bin', bytes);
  await click('[data-f=reload]', source);
  const original = globalThis.fetch, ticket = 'a'.repeat(48), upload = 'b'.repeat(48);
  let received = 0, committed = false;
  t.mock.method(globalThis, 'fetch', async (path, options) => {
    if (path === '/api/sftp/download') {
      assert.equal(JSON.parse(options.body).vmid, 'lxc:101');
      return Response.json({token: ticket});
    }
    if (path === '/api/file-download/' + ticket) {
      return new Response(bytes, { headers: { 'Content-Length': String(bytes.length) } });
    }
    if (path === '/api/sftp/begin') {
      const body = JSON.parse(options.body);
      assert.equal(body.vmid, 'lxc:102');
      assert.equal(body.size, bytes.length);
      return Response.json({token: upload, chunkSize: 4 * 1024 ** 2});
    }
    if (path.startsWith('/api/file-chunk/')) {
      assert.equal(path, '/api/file-chunk/' + upload + '/' + received);
      const chunk = Buffer.from(await options.body.arrayBuffer());
      assert.deepEqual(chunk, bytes.subarray(received, received + chunk.length));
      received += chunk.length;
      return Response.json({received});
    }
    if (path === '/api/sftp/finish') {
      assert.equal(received, bytes.length);
      assert.equal(JSON.parse(options.body).token, upload);
      committed = true;
      return Response.json({ok: true});
    }
    return original(path, options);
  });
  await drop(row(source, 'large.bin'), $('.filelist', destination));
  assert.equal(received, 0);
  await click('.atlas-ask[open] .primary');
  await archiveDone(destination);
  assert.equal(committed, true);
  assert.equal($('.ex-transfer', source), null);
});

test('folder Delete previews hidden files and empty folders, cancels, then deletes only reviewed items', async () => {
  const pane = await signIn(true);
  const files = server.files.get('lxc:101');
  files.set('/project', null);
  files.set('/project/empty', null);
  files.set('/project/.env', 'private');
  files.set('/project/sub', null);
  files.set('/project/sub/notes.txt', 'test');
  await click('[data-f=reload]', pane);
  await click('[data-f=delete]', row(pane, 'project'));
  const dialog = $('.atlas-ask[open]');
  assert.match(dialog.textContent, /2 files/);
  assert.match(dialog.textContent, /3 folders/);
  assert.match(dialog.textContent, /\/project\/.env/);
  await click('.thin', dialog);
  assert.equal(server.calls.filter(c => c.route.endsWith('/delete')).length, 0);
  await click('[data-pick]', row(pane, 'project'));
  await click('[data-pick]', row(pane, '101.txt'));
  key($('.filelist', pane), 'Delete');
  await settle();
  assert.match($('.atlas-ask[open]').textContent, /3 files/);
  await click('.atlas-ask[open] .primary');
  await archiveDone(pane);
  const calls = server.calls.filter(c => c.route.endsWith('/delete'));
  assert.equal(calls.length, 6);
  assert.ok(calls.every(c => c.confirm === true && c.vmid === 'lxc:101'));
  assert.equal(calls.filter(c => c.kind === 'dir').length, 3);
  assert.deepEqual(calls.find(c => c.path === '/project/.env').expected, {size:7,mtime:123});
  assert.ok(!row(pane, 'project'));
  assert.equal(files.get('/docs/notes.txt'), 'Notes');
});

test('deleting a folder refreshes matching listings without replacing drafts or touching another machine', async () => {
  const source = await signIn(true);
  const files = server.files.get('lxc:101');
  files.set('/project', null);
  files.set('/project/a.txt', 'one');
  await click('[data-f=reload]', source);
  const same = await add('web'), editing = await add('web'), other = await add('mirror');
  await click('.fileline', row(editing, '101.txt'));
  const editor = $('[data-part=editor]', editing);
  input(editor, 'Keep this draft');
  const unrelated = row(other, '102.txt');
  assert.ok(row(same, 'project'));
  const start = server.calls.length;
  await click('[data-f=delete]', row(source, 'project'));
  await click('.atlas-ask[open] .primary');
  await settle();
  assert.ok(!row(source, 'project'));
  assert.ok(!row(same, 'project'));
  assert.ok(row(same, '101.txt'));
  assert.equal($('[data-part=editor]', editing), editor);
  assert.equal(editor.value, 'Keep this draft');
  assert.equal(row(other, '102.txt'), unrelated);
  assert.ok(!server.calls.slice(start).some(c => c.vmid === 'lxc:102'));
  assert.deepEqual(server.calls.slice(start).filter(c => c.route.endsWith('/delete')).map(c => c.path),
    ['/project/a.txt', '/project']);
});

test('a recreated file stays visible with a warning and is never deleted again automatically', async () => {
  const pane = await signIn();
  const files = server.files.get('lxc:101');
  const respond = server.respond;
  server.respond = async (route, body) => {
    const result = await respond(route, body);
    if (route.endsWith('/delete')) files.set(body.path, 'new generation');
    return result;
  };
  await click('[data-f=delete]', row(pane, '101.txt'));
  await click('.atlas-ask[open] .primary');
  assert.equal(server.calls.filter(c => c.route.endsWith('/delete')).length, 1);
  assert.equal(files.get('/101.txt'), 'new generation');
  assert.ok(row(pane, '101.txt'));
  assert.match($('[data-part=fileError]', pane).textContent, /still present|recreated|still listed/i);
});

test('a changed file is refreshed before confirmation and needs a new deletion review', async () => {
  const pane = await signIn();
  const files = server.files.get('lxc:101');
  files.set('/101.txt', 'Changed since the initial listing');
  const deletes = () => server.calls.filter(c => c.route.endsWith('/delete'));
  await click('[data-f=delete]', row(pane, '101.txt'));
  assert.equal($('.atlas-ask[open]'), null);
  assert.equal(deletes().length, 0);
  assert.match($('[data-part=fileError]', pane).textContent, /changed/i);
  await click('[data-f=delete]', row(pane, '101.txt'));
  assert.match($('.atlas-ask[open]').textContent, /101\.txt/);
  assert.equal(deletes().length, 0);
  const size = files.get('/101.txt').length;
  await click('.atlas-ask[open] .primary');
  assert.deepEqual(deletes().map(c => c.expected), [{ size, mtime: 123 }]);
  assert.ok(!files.has('/101.txt'));
});

test('a tab taking the channel after confirmation prompts for reconnect and never replays Delete', async () => {
  const pane = await signIn();
  await click('[data-f=delete]', row(pane, '101.txt'));
  loseConnection('main', 'delete', 'SFTP_PANE_CHANGED');
  const start = server.calls.length;
  await click('.atlas-ask[open] .primary');
  assert.match($('[data-part=fileReopen]', pane).textContent, /Another tab/);
  assert.deepEqual(server.calls.slice(start).map(c => c.route), ['/api/sftp/delete']);
  await click('[data-f=reopen]', pane);
  assert.ok($('[data-part=fileReopen]', pane).hidden);
  assert.ok(row(pane, '101.txt'));
  assert.equal(server.calls.filter(c => c.route.endsWith('/delete')).length, 1);
  assert.equal($('.atlas-ask[open]'), null);
});

test('an idle Via host pane safely reconnects on a read before a single file delete', async () => {
  const pane = await signIn();
  const start = server.calls.length;
  loseConnection('main', 'list', 'SFTP_PANE_CLOSED');
  await click('[data-f=delete]', row(pane, '101.txt'));
  const ops = () => server.calls.slice(start).map(c => c.route.split('/').at(-1));
  assert.deepEqual(ops().filter(op => ['list', 'connect', 'delete'].includes(op)), ['list', 'connect', 'list']);
  assert.match($('.atlas-ask[open]').textContent, /101\.txt/);
  assert.equal(server.channels.get('main'), 'lxc:101');
  await click('.atlas-ask[open] .primary');
  assert.equal(ops().filter(op => op === 'delete').length, 1);
  assert.ok(!row(pane, '101.txt'));
  assert.equal($('[data-f=reopen]', pane), null);
});

test('archive dropdowns still accept native keyboard and mouse events inside a confirmation', async () => {
  const pane = await signIn(true);
  await click('[data-pick]', row(pane, 'docs'));
  await click('[data-f=compress]', pane);
  for (const select of all('.ex-pack select')) {
    assert.ok(select.dispatchEvent(new window.MouseEvent('mousedown', { bubbles:true, cancelable:true })));
    assert.ok(select.dispatchEvent(new KeyboardEvent('keydown', { key:'ArrowDown', bubbles:true, cancelable:true })));
  }
});

test('copy folder to a new name includes empty and hidden entries, with no merge or self-copy', async () => {
  const pane = await signIn(true);
  const storage = server.files.get('lxc:101');
  storage.set('/docs/.cache', null);
  storage.set('/docs/.notes', 'secret');
  await click('[data-f=copy]', row(pane, 'docs'));
  const form = $('[data-part=relocate]', pane);
  assert.match(form.parentElement.textContent, /Copy folder/);
  input(form.elements.destination, '/docs/duplicate');
  await click('button.primary', form);
  assert.match($('[data-part=fileError]', pane).textContent, /different absolute path|outside/);
  assert.ok(!$('.atlas-ask[open]'));
  input(form.elements.destination, '/docs-backup');
  await click('button.primary', form);
  assert.match($('.atlas-ask[open]').textContent, /4 items.*web/);
  await click('.atlas-ask[open] .primary');
  await archiveDone(pane);
  assert.equal(storage.get('/docs-backup'), null);
  assert.equal(storage.get('/docs-backup/.cache'), null);
  assert.equal(storage.get('/docs-backup/.notes'), 'secret');
  assert.equal(storage.get('/docs-backup/notes.txt'), 'Notes');
  assert.equal(storage.get('/docs/notes.txt'), 'Notes');
  await click('[data-f=copy]', row(pane, 'docs'));
  input($('[data-part=relocate] input', pane), '/docs-backup');
  await click('[data-part=relocate] .primary', pane);
  assert.match($('[data-part=fileError]', pane).textContent, /already exists/);
  assert.equal(server.calls.filter(c => c.route.endsWith('/copy')).length, 2);
});

test('a folder can be copied from a read-only LXC to a VM, keeping empty directories and descendants', async () => {
  const destination = await signIn(true);
  const source = await add('archive');
  const vm = await add('workstation');
  const origin = server.files.get('lxc:103');
  const target = server.files.get('vm:104');
  origin.set('/photos', null);
  origin.set('/photos/empty', null);
  origin.set('/photos/sub', null);
  origin.set('/photos/sub/image', 'data');
  await click('[data-f=reload]', source);
  assert.equal($('[data-f=delete]', row(source,'photos')), null);
  assert.equal(await drop(row(source,'photos'), $('.filelist',vm)), 'copy');
  assert.match($('.atlas-ask[open]').textContent, /photos/);
  assert.ok(!target.has('/photos'));
  await click('.atlas-ask[open] .primary');
  await archiveDone(vm);
  assert.equal(target.get('/photos/empty'), null);
  assert.equal(target.get('/photos/sub/image'), 'data');
  assert.ok(row(vm, 'photos') && row(source,'photos') && !row(destination, 'photos'));
  assert.ok(!server.calls.some(c => c.vmid === 'lxc:103' && /\/(write|mkdir|delete)$/.test(c.route)));
});

test('a partial copy leaves a visible destination and cannot silently merge on retry', async () => {
  const pane = await signIn();
  const storage = server.files.get('lxc:101');
  storage.set('/example', null);
  storage.set('/example/a', 'a');
  storage.set('/example/b', 'b');
  await click('[data-f=reload]', pane);
  await click('[data-pick]', row(pane,'example'));
  await click('[data-f=duplicate]', pane);
  await click('.fileline', row(pane, 'docs'));
  const respond = server.respond;
  server.respond = async (route, body) => route.endsWith('/copy') && body.path === '/example/b'
    ? Response.json({error:'Permission denied'}, {status:403}) : respond(route,body);
  await click('[data-f=paste]', pane);
  await click('.atlas-ask[open] .primary');
  assert.match($('[data-part=fileError]', pane).textContent, /partial results.*Permission denied/);
  assert.ok(row(pane,'example'));
  assert.equal(storage.get('/docs/example/a'), 'a');
  assert.ok(!storage.has('/docs/example/b'));
  await click('[data-f=paste]', pane);
  assert.match($('[data-part=fileError]', pane).textContent, /already exists/);
  assert.equal($('.atlas-ask[open]'), null);
});

test('multi-select drag moves every selected item in the same pane only after approval', async () => {
  const pane = await signIn();
  const storage = server.files.get('lxc:101');
  storage.set('/second.txt', 'hello');
  await click('[data-f=reload]', pane);
  for (const name of ['101.txt','second.txt']) await click('[data-pick]', row(pane,name));
  await drop(row(pane, '101.txt'), row(pane, 'docs'));
  assert.match($('.atlas-ask[open]').textContent, /2 items/);
  assert.ok(storage.has('/101.txt') && storage.has('/second.txt'));
  await click('.atlas-ask[open] .primary');
  assert.ok(storage.has('/docs/101.txt') && storage.has('/docs/second.txt'));
  assert.equal(server.calls.filter(c => c.route.endsWith('/move')).length, 2);
});

test('OS folder drop queues without writing, then preserves empty directories and nested files', async () => {
  const pane = await signIn();
  const storage = server.files.get('lxc:101');
  const folder = (name, children) => ({ name, isDirectory:true, createReader:() => {
    const items = [...children];
    return { readEntries: done => done(items.splice(0,1)) };
  }});
  const file = new window.File(['content'], 'note');
  file.arrayBuffer = async () => Buffer.from('content');
  const root = folder('incoming',[folder('empty',[]),folder('more',[{name:'note', isFile:true, file: fn => fn(file)}])]);
  drag($('.filelist',pane), 'drop', {files:[],types:['Files'],items:[{webkitGetAsEntry:()=>root}]});
  await settle();
  assert.match($('[data-part=fileQueue]',pane).textContent,/4 queued/);
  await click('[data-f=send]',pane);
  assert.ok(!storage.has('/incoming'));
  await click('.atlas-ask[open] .primary');
  await archiveDone(pane);
  assert.equal(storage.get('/incoming/empty'),null);
  assert.equal(storage.get('/incoming/more/note'),'content');
  assert.ok(row(pane,'incoming'));
});

test('delete across pages keeps the context selection, path review pages and the current page', async () => {
  const pane = await signIn();
  const storage = server.files.get('lxc:101');
  for (let i=0;i<255;i++) storage.set('/many-' + i,'x');
  await click('[data-f=reload]',pane);
  input($('[data-part=fileQuery]',pane),'many-');
  await click('[data-pick]',row(pane,'many-0'));
  await click('[data-f=folderPage][data-page="1"]',pane);
  await click('[data-pick]',row(pane,'many-252'));
  for (const b of all('[data-part=exSelection] button',pane)) b.getClientRects = () => [new window.DOMRect(50,50,25,25)];
  const menu = await archiveMenu(pane, 'many-252');
  menu.find(b => b.textContent.includes('Delete selected')).click();
  await settle();
  assert.match($('.atlas-ask[open]').textContent,/2 files/);
  await click('.atlas-ask[open] .primary');
  assert.equal($('[data-part=fileQuery]',pane).value,'many-');
  assert.ok(row(pane,'many-254'));
  assert.equal(all('.filerow',pane).length,3);
  await click('[data-part=exAll]',pane);
  await click('[data-f=trash]',pane);
  const dialog = $('.atlas-ask[open]');
  assert.match(dialog.textContent,/253 files/);
  assert.match(dialog.textContent,/1–100 of 253/);
  await click('.ex-review-paths button:enabled',dialog);
  assert.match(dialog.textContent,/101–200 of 253/);
  await click('.power .thin',dialog);
  assert.equal(server.calls.filter(c => c.route.endsWith('/delete')).length,2);
});

test('an uncertain response stops deletion without replay, even when refresh fails too', async () => {
  const pane = await signIn();
  const storage = server.files.get('lxc:101');
  storage.set('/tmp-dir',null);
  storage.set('/tmp-dir/file','x');
  await click('[data-f=reload]',pane);
  const respond = server.respond;
  let attempts = 0;
  server.respond = async (route,body) => {
    if (route.endsWith('/delete')) {
      attempts++;
      storage.delete(body.path);
      return Response.json({error:'Connection lost'}, {status:502});
    }
    if (attempts && route.endsWith('/list')) return Response.json({error:'Offline'}, {status:502});
    return respond(route,body);
  };
  await click('[data-f=delete]',row(pane,'tmp-dir'));
  await click('.atlas-ask[open] .primary');
  assert.equal(attempts,1);
  assert.equal(storage.get('/tmp-dir'),null);
  assert.match($('[data-part=fileError]',pane).textContent,/0 of 2.*Connection lost.*Refresh failed/);
});

test('folder copies between two views of one machine cannot be pasted inside the source', async () => {
  const first = await signIn();
  const second = await add('web');
  await click('.fileline',row(second,'docs'));
  await drop(row(first,'docs'),$('.filelist',second));
  assert.match($('[data-part=fileError]',second).textContent,/outside the selected folder/);
  assert.equal($('.atlas-ask[open]'),null);
  assert.ok(!server.calls.some(c => /\/(write|mkdir|copy)$/.test(c.route)));
});

test('a later name collision stops a multi-item drag before moving the first file', async () => {
  const pane = await signIn();
  server.files.get('lxc:101').set('/notes.txt','another');
  await click('[data-f=reload]',pane);
  for (const name of ['101.txt','notes.txt']) await click('[data-pick]',row(pane,name));
  await drop(row(pane,'101.txt'),row(pane,'docs'));
  assert.match($('[data-part=fileError]',pane).textContent,/already exists/);
  assert.equal($('.atlas-ask[open]'),null);
  assert.ok(!server.calls.some(c => c.route.endsWith('/move')));
});

test('cancelling a directory scan keeps the original queue intact', async () => {
  const pane = await signIn();
  drag($('.filelist',pane),'drop',{files:[new window.File(['a'],'original')],types:['Files']});
  await settle();
  let finish;
  const folder = {name:'incoming',isDirectory:true,createReader:()=>({readEntries:done=>{finish=done;}})};
  drag($('.filelist',pane),'drop',{files:[],types:['Files'],items:[{webkitGetAsEntry:()=>folder}]});
  await click('[data-f=stop]',pane);
  finish([]);
  await settle();
  assert.match($('[data-part=fileQueue]',pane).textContent,/1 queued.*original/s);
  assert.ok(!server.calls.some(c => /\/(write|mkdir)$/.test(c.route)));
});

test('an incomplete folder listing blocks review and cannot delete the ordinary files in the same batch', async () => {
  const pane = await signIn();
  const respond = server.respond;
  server.respond = async (route,body) => body.forDelete
    ? {cwd:body.path, entries:[], incomplete:true} : respond(route,body);
  await click('[data-part=exAll]',pane);
  await click('[data-f=trash]',pane);
  assert.match($('[data-part=fileError]',pane).textContent,/Incomplete/);
  assert.equal($('.atlas-ask[open]'),null);
  assert.ok(!server.calls.some(c=>c.route.endsWith('/delete')));
});
