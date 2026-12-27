import assert from 'node:assert/strict';
import { after, afterEach, test } from 'node:test';
import { readFileSync } from 'node:fs';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { JSDOM } from 'jsdom';

// Exercise the same delegated events, status refresh and confirmation dialog
// as the browser. All gateway access is local to this test process.
const { window } = new JSDOM(readFileSync(new URL('../public/index.html', import.meta.url), 'utf8'), {
  url: 'https://atlas.invalid/',
  pretendToBeVisual: true,
});
const { document, Event } = window;
window.matchMedia = query => Object.assign(new window.EventTarget(), { matches: query.includes(': reduce') });
window.ResizeObserver = class {
  observe() {}
  disconnect() {}
};
window.HTMLElement.prototype.scrollIntoView = () => {};
window.HTMLElement.prototype.getClientRects = function () {
  return this.isConnected ? [{}] : [];
};
window.HTMLDialogElement.prototype.showModal = function () {
  this.open = true;
};
window.HTMLDialogElement.prototype.close = function () {
  if (!this.open) return;
  this.open = false;
  this.dispatchEvent(new Event('close'));
};
Object.assign(globalThis, { window, document, BroadcastChannel: undefined });
for (const key of [
  'localStorage',
  'location',
  'history',
  'Event',
  'FormData',
  'HTMLElement',
  'AbortController',
  'MutationObserver',
  'ResizeObserver',
  'matchMedia',
  'innerHeight',
  'innerWidth',
])
  globalThis[key] = window[key];
for (const key of ['requestAnimationFrame', 'cancelAnimationFrame', 'getComputedStyle'])
  globalThis[key] = window[key].bind(window);
localStorage.setItem('atlas.refresh', '0');
const $ = selector => document.querySelector(selector);
const all = selector => Array.from(document.querySelectorAll(selector));
const errors = [];
window.addEventListener('error', e => errors.push(e.error || e.message));

const host = { type: 'node', node: 'lab', status: 'online' };
const vm = { type: 'qemu', node: 'lab', name: 'db', vmid: 101, status: 'running', qmpstatus: 'running' };
const lxc = { type: 'lxc', node: 'lab', name: 'mail', vmid: 102, status: 'running' };
const commands = ['start', 'reboot', 'shutdown', 'suspend', 'resume', 'stop', 'reset'];
const sent = [];
let guests = [],
  account = 'root@pam',
  settings = {},
  latest = {},
  rejectPower = false;
globalThis.fetch = async (path, options = {}) => {
  const url = new URL(path, window.location.href);
  const json = data => Response.json(data);
  switch (url.pathname) {
    case '/api/session':
      return Response.json({ error: 'Signed out' }, { status: 401 });
    case '/api/login':
      return json({ username: account });
    case '/api/logout':
      return json({});
    case '/api/config':
      return json({
        atlas: true,
        protectedIds: [],
        consoleEnabled: true,
        powerEnabled: true,
        configuredNodes: ['lab'],
        persistWorkspace: false,
        ...settings,
      });
    case '/api/activity':
    case '/api/idle':
      return json({ minutes: 0 });
    case '/api/atlas-release':
      return json({ status: 'disabled' });
    case '/api/resources':
      return json([host, ...guests]);
    case '/api/metrics':
      return json(guests);
    case '/api/services':
      return json({ status: 'ok', services: [] });
    case '/api/host-session':
      return json({ connected: true });
    case '/api/tasks':
    case '/api/history':
      return json([]);
    case '/api/interfaces':
      return json({ addresses: [] });
    case '/api/addresses':
      return json({ rows: [], gateways: [], checkedAt: Date.now() });
    case '/api/status':
      if (!latest) return Response.json({ error: 'No current status' }, { status: 503 });
      return json({ ...guests.find(g => g.vmid === Number(url.searchParams.get('vmid'))), ...latest });
    case '/api/power':
      sent.push(JSON.parse(options.body));
      if (rejectPower) return Response.json({ error: 'Machine is locked' }, { status: 409 });
      return json({ upid: 'UPID:lab:mock' });
    default:
      errors.push(new Error('Unexpected gateway call ' + path));
      return Response.json({ error: 'Unexpected call' }, { status: 500 });
  }
};

async function settle() {
  await nextTurn();
  if (errors.length) throw errors.shift();
}
async function signIn(machines, config = {}, username = 'root@pam') {
  guests = machines;
  account = username;
  settings = config;
  latest = {};
  rejectPower = false;
  sent.length = 0;
  const form = $('#sign');
  form.elements.username.value = username;
  form.elements.password.value = 'mock';
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await settle();
}
async function click(selector) {
  const el = $(selector);
  assert.ok(el && !el.disabled && !el.hasAttribute('aria-disabled'), 'Unavailable control ' + selector);
  el.click();
  await settle();
}
const row = id => '.fleet-table tr[data-id="' + id + '"]';
const menu = '.atlas-context[open]';
const drawer = '#detail .machine-power';
const send = '#confirm [data-action=sendPower]';
function expectControls(root, allowed) {
  const buttons = all(root + ' [data-power]');
  assert.deepEqual(
    buttons.map(b => b.dataset.power),
    commands,
  );
  for (const b of buttons) {
    const disabled = b.disabled || b.getAttribute('aria-disabled') === 'true';
    assert.equal(disabled, !allowed.includes(b.dataset.power), b.dataset.power);
    if (disabled) assert.ok(b.title, 'Disabled actions explain the restriction');
  }
}
async function openMenu(id) {
  await click(row(id) + ' .machine-power-menu');
}
async function dismissMenu() {
  $(menu).dispatchEvent(
    new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
  );
  await settle();
}

await import('../public/app.js');
await settle();
afterEach(async () => {
  if ($(menu)) await dismissMenu();
  $('#confirm').close();
  $('#overlay').close();
  if ($('aside [data-action=logout]')) await click('aside [data-action=logout]');
  assert.ok($('#sign'));
  assert.deepEqual(errors, []);
});
after(() => window.close());

test('VM row, context menu and drawer keep all commands and require explicit confirmation', async () => {
  await signIn([vm, lxc]);
  const allowed = ['reboot', 'shutdown', 'suspend', 'stop', 'reset'];
  await openMenu(101);
  expectControls(menu, allowed);
  await click(menu + ' [data-power=stop]');
  assert.match($('#confirm').textContent, /without a clean shutdown/);
  assert.equal($('#confirm').open, true);
  assert.deepEqual(sent, []);
  await click('#confirm [data-action=cancel]');
  $(row(101)).dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  await settle();
  expectControls(menu, allowed);
  await dismissMenu();
  await click(row(101));
  expectControls(drawer, allowed);
  await click(drawer + ' [data-power=reset]');
  assert.match($('#confirm').textContent, /Unsaved work/);
  assert.deepEqual(sent, []);
  $(send).click();
  $(send).click();
  await settle();
  assert.deepEqual(sent, [{ node: 'lab', type: 'qemu', vmid: 101, action: 'reset' }]);
});

test('containers use their own ID, explain checkpoint limits and never enable hard reset', async () => {
  await signIn([vm, lxc, { ...lxc, vmid: 103, status: 'stopped' }]);
  await openMenu(103);
  expectControls(menu, ['start', 'resume']);
  await click(menu + ' [data-power=resume]');
  assert.match($('#confirm').textContent, /experimental.*checkpoint/);
  await click('#confirm [data-action=cancel]');
  await click(row(102));
  expectControls(drawer, ['reboot', 'shutdown', 'suspend', 'stop']);
  await click(drawer + ' [data-power=suspend]');
  assert.match($('#confirm').textContent, /experimental/);
  await click('#confirm [data-action=cancel]');
  await click(drawer + ' [data-power=stop]');
  rejectPower = true;
  await click(send);
  assert.deepEqual(sent, [{ node: 'lab', type: 'lxc', vmid: 102, action: 'stop' }]);
  assert.match($('#actionError').textContent, /locked/);
  assert.ok($(send).disabled);
});

test('machine locks, protection, templates, unknown status and access restrictions block commands', async () => {
  await signIn(
    [
      { ...vm, lock: 'backup' },
      lxc,
      { ...lxc, vmid: 103, template: 1 },
      { ...vm, vmid: 104, status: 'unknown' },
      { ...lxc, vmid: 105 },
    ],
    { protectedIds: [102], consoleBlockedIds: [105] },
  );
  for (const id of [101, 102, 103, 104, 105]) {
    await openMenu(id);
    expectControls(menu, []);
    $(menu + ' [data-power=stop]').click();
    assert.equal($('#confirm').open, false);
    await dismissMenu();
  }
  assert.deepEqual(sent, []);
});

test('VM pause and saved-state locks allow only matching recovery commands', async () => {
  await signIn([
    vm,
    { ...vm, vmid: 102, status: 'stopped', lock: 'suspended' },
    { ...vm, vmid: 103, status: 'stopped' },
  ]);
  await openMenu(102);
  expectControls(menu, ['resume']);
  await dismissMenu();
  await openMenu(103);
  expectControls(menu, ['start']);
  await dismissMenu();
  latest = { qmpstatus: 'paused' };
  await click(row(101));
  expectControls(drawer, ['resume', 'stop']);
  assert.match($('.machine-meta .status').textContent, /Paused/);
});

test('non-owners retain ordinary power commands without forced actions or suspension', async () => {
  await signIn([vm, lxc], {}, 'viewer@pve');
  await openMenu(101);
  expectControls(menu, ['reboot', 'shutdown']);
  await dismissMenu();
  await click(row(102));
  expectControls(drawer, ['reboot', 'shutdown']);
});

test('a disabled gateway keeps the drawer visible but inactive', async () => {
  await signIn([vm], { powerEnabled: false });
  await click(row(101));
  expectControls(drawer, []);
  assert.match($(drawer).textContent, /disabled/);
});

test('a fresh status lock overrides the inventory when opening details', async () => {
  await signIn([vm]);
  latest = { lock: 'snapshot' };
  await click(row(101));
  expectControls(drawer, []);
  assert.match($(drawer).textContent, /snapshot/);
});

test('failed status verification also disables shortcuts in the drawer context menu', async () => {
  await signIn([vm]);
  latest = null;
  await click(row(101));
  expectControls(drawer, []);
  $('#detail').dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  await settle();
  expectControls(menu, []);
  assert.deepEqual(sent, []);
});

test('service and console panels target the machine behind their own Power buttons', async () => {
  await signIn([vm, lxc]);
  await click('aside [data-page=services]');
  await click('.sv-item .machine-power-menu');
  expectControls(menu, ['reboot', 'shutdown', 'suspend', 'stop']);
  await click(menu + ' [data-power=shutdown]');
  assert.equal($(send).dataset.id, '102');
  await click('#confirm [data-action=cancel]');
  await click('aside [data-page=guests]');
  await click(row(101) + ' .fleet-console');
  await click('.ac-tile .machine-power-menu');
  expectControls(menu, ['reboot', 'shutdown', 'suspend', 'stop', 'reset']);
  await click(menu + ' [data-power=reset]');
  assert.equal($(send).dataset.id, '101');
  assert.deepEqual(sent, []);
});
