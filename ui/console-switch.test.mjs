import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<main></main>', { url: 'https://atlas.invalid/' });
const { document, AbortController } = window;
Object.assign(globalThis, { window, document, AbortController });
document.fonts = { load: async () => {} };
window.HTMLElement.prototype.scrollIntoView = () => {};
window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
window.HTMLDialogElement.prototype.close = function () { this.open = false; };
const { createWorkspace } = await import('../public/consoles.js');
const { installDialogs, dismissDialogs } = await import('../public/dialogs.js');
installDialogs();
after(() => window.close());

const find = selector => document.querySelector(selector);
const tile = id => find(`.ac-tile[data-ac-id="${id}"]`);
const target = id => tile(id).querySelector('.ac-target');
const tick = () => new Promise(resolve => setImmediate(resolve));
function select(id, next) {
  const field = target(id);
  field.value = next;
  assert.equal(field.value, String(next));
  field.dispatchEvent(new window.Event('change', { bubbles: true }));
}
function workspace(t) {
  const guests = Array.from({ length: 16 }, (_, index) => ({
    name: 'box' + index, vmid: 100 + index, type: index === 13 ? 'qemu' : 'lxc',
    node: index % 2 ? 'west' : 'east', status: index === 15 ? 'stopped' : 'running',
  }));
  const h = { guests, blocked: false, messages: [] };
  const desk = createWorkspace({
    i: () => '', esc: String, toast: text => h.messages.push(text), user: () => 'root@pam',
    request: () => { throw Error('No live requests'); },
    guests: () => guests, config: () => ({ consoleBlockedIds: [114] }),
    nodes: () => ['east', 'west'].map(node => ({ node, type: 'node', status: 'online' })),
    getDock: () => h.dock,
    restoreDock(ids, side) { h.dock = { ids, side }; desk.dockView(ids); },
    canClosePanel: () => !h.blocked,
    consoleSelected: id => { h.selected = id; },
  });
  desk.mount(find('main'));
  t.after(() => { dismissDialogs(); desk.destroy(); });
  return Object.assign(h, { desk, order: () => desk.list().map(row => row.vmid) });
}

test('search, unavailable reasons, cancel, then replace a pinned console at capacity', async t => {
  const h = workspace(t);
  for (const g of h.guests.slice(0, 12)) h.desk.add(g);
  h.dock = { ids: ['104', '103'], side: 'left' };
  h.desk.dockView(h.dock.ids);
  const before = tile(103);
  target(103).click();
  const menu = find('.atlas-menu');
  assert.match(menu.textContent, /Host/);
  assert.match(menu.textContent, /Restricted/);
  assert.match(menu.textContent, /Not running/);
  const search = menu.querySelector('input');
  search.value = '113';
  search.dispatchEvent(new window.Event('input'));
  const results = menu.querySelectorAll('[role=option]');
  assert.equal(results.length, 1);
  assert.match(results[0].title, /box13 · VM 113 · west/);
  results[0].click();
  assert.equal(target(103).value, '103');
  find('.atlas-ask .thin').click();
  await tick();
  assert.equal(tile(103), before);
  before.dataset.state = 'Connected';
  select(103, 113);
  find('.atlas-ask .primary').click();
  await tick();
  assert.equal(h.order()[3], 113);
  assert.equal(h.selected, 113);
  assert.deepEqual(h.dock, { ids: ['104', '113'], side: 'left' });
  assert.equal(h.desk.slots(), 12);
  assert.equal(tile(113).style.order, '1');
  assert.equal(document.activeElement, target(113));
  assert.equal(before.isConnected, false);
});

test('already open shells trade positions without disconnecting or dropping another pin', t => {
  const h = workspace(t);
  const host = { vmid: 'node:west' };
  h.desk.add(host);
  h.desk.add(h.guests[1]);
  h.desk.add(host, { duplicate: true });
  h.dock = { ids: ['101', 'node:west#2'], side: 'right' };
  h.desk.dockView(h.dock.ids);
  const original = tile('node:west'), shell = tile('node:west#2');
  select('node:west#2', 'node:west');
  assert.deepEqual(h.order(), ['node:west#2', 101, 'node:west']);
  assert.deepEqual(h.dock.ids, ['101', 'node:west']);
  assert.equal(tile('node:west'), original);
  assert.equal(tile('node:west#2'), shell);
  select('node:west', 101);
  assert.deepEqual(h.dock.ids, ['node:west', '101']);
  assert.equal(find('.atlas-ask'), null);
});

test('preserve drafts or active transfers, and revalidate the target after confirming', async t => {
  const h = workspace(t);
  h.desk.add(h.guests[0]);
  const files = document.createElement('article');
  h.desk.attach(100, files);
  h.blocked = true;
  select(100, 101);
  assert.equal(find('.atlas-ask'), null);
  h.blocked = false;
  select(100, 101);
  h.guests[1].node = 'east';
  find('.atlas-ask .primary').click();
  await tick();
  assert.deepEqual(h.order(), [100]);
  assert.ok(files.isConnected);
  assert.match(h.messages.pop(), /changed/);
  select(100, 102);
  h.guests[2].name = 'new owner';
  find('.atlas-ask .primary').click();
  await tick();
  assert.deepEqual(h.order(), [100]);
  assert.match(h.messages.pop(), /changed/);
  select(100, 'node:west');
  h.blocked = true;
  find('.atlas-ask .primary').click();
  await tick();
  assert.ok(files.isConnected);
});

test('a disconnected tile switches in one step and keeps its focus slot', t => {
  const h = workspace(t);
  h.desk.add(h.guests[0]);
  h.desk.add(h.guests[1]);
  tile(100).querySelector('[data-desk=focus]').click();
  tile(100).dataset.state = 'Disconnected';
  select(100, 'node:east');
  assert.deepEqual(h.order(), ['node:east', 101]);
  assert.equal(tile('node:east').hidden, false);
  assert.equal(tile(101).hidden, true);
  assert.equal(find('.atlas-ask'), null);
});

test('connected terminals without a recognized empty prompt still warn before disconnecting', async t => {
  const h = workspace(t);
  h.desk.add(h.guests[0]);
  tile(100).dataset.state = 'Connected';
  select(100, 101);
  assert.match(find('.atlas-ask').textContent, /Running commands may stop/);
  find('.atlas-ask .thin').click();
  await tick();
  assert.deepEqual(h.order(), [100]);
});
