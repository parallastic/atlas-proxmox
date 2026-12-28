import assert from 'node:assert/strict';
import { after, afterEach, test } from 'node:test';
import { readFileSync } from 'node:fs';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { JSDOM } from 'jsdom';

// Use the shipped app so React sidebar changes and delegated table events
// exercise the same state, history and request paths as a signed-in session.
const { window } = new JSDOM(readFileSync(new URL('../public/index.html', import.meta.url), 'utf8'), {
  url: 'https://atlas.invalid/', pretendToBeVisual: true,
});
const { document, Event } = window;
window.matchMedia = query => Object.assign(new window.EventTarget(), { matches: query.includes(': reduce') });
window.ResizeObserver = class { observe() {} disconnect() {} };
window.HTMLElement.prototype.scrollIntoView = () => {};
window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
window.HTMLDialogElement.prototype.close = function () { this.open = false; };
Object.assign(globalThis, { window, document, BroadcastChannel: undefined });
for (const key of ['localStorage', 'location', 'history', 'Event', 'FormData', 'HTMLElement', 'AbortController',
  'MutationObserver', 'ResizeObserver', 'matchMedia', 'innerHeight', 'innerWidth']) globalThis[key] = window[key];
for (const key of ['requestAnimationFrame', 'cancelAnimationFrame', 'getComputedStyle'])
  globalThis[key] = window[key].bind(window);
localStorage.setItem('atlas.refresh', '0');
const $ = selector => document.querySelector(selector);
const all = selector => Array.from(document.querySelectorAll(selector));
const errors = [];
window.addEventListener('error', e => errors.push(e.error || e.message));

// Alternate IDs between hosts so the Node sort cannot accidentally pass
// with the default machine order. Include a stopped guest and an offline host.
const base = { cpu: .15, maxcpu: 4, mem: 2 ** 30, maxmem: 2 ** 32, disk: 2 ** 32, maxdisk: 2 ** 36, uptime: 600 };
const hosts = [
  { ...base, type: 'node', node: 'zeta', status: 'online' },
  { ...base, type: 'node', node: 'alpha', status: 'online', cpu: .4 },
  { type: 'node', node: 'gamma', status: 'offline' },
];
const guests = [
  { ...base, node: 'zeta', vmid: 101, name: 'mail', type: 'lxc', status: 'running' },
  { ...base, node: 'alpha', vmid: 102, name: 'db', type: 'qemu', status: 'running' },
  { ...base, node: 'zeta', vmid: 103, name: 'web', type: 'qemu', status: 'running' },
  { node: 'alpha', vmid: 104, name: 'mirror', type: 'lxc', status: 'stopped' },
  { node: 'gamma', vmid: 105, name: 'store', type: 'lxc', status: 'unknown' },
];
let nodes = [], controls = false;
globalThis.fetch = async (path, options = {}) => {
  const url = new URL(path, window.location.href);
  const body = JSON.parse(options.body || '{}');
  const included = guest => nodes.some(n => n.node === guest.node);
  const json = data => Response.json(data);
  switch (url.pathname) {
    case '/api/session': return Response.json({ error: 'Signed out' }, { status: 401 });
    case '/api/login': return json({ username: 'root@pam' });
    case '/api/logout': return json({});
    case '/api/config': return json({
      atlas: true, nativeUrl: 'https://internal.invalid:8006', protectedIds: [], hostAccess: true, consoleEnabled: true,
      machineCreateEnabled: controls, powerEnabled: controls, nodeRestartEnabled: controls,
      persistWorkspace: false, configuredNodes: nodes.map(n => n.node),
      hostSignInEnabled: true, automaticNodes: ['zeta'], primarySignInNode: 'zeta',
    });
    case '/api/idle':
    case '/api/activity': return json({ minutes: 0 });
    case '/api/atlas-release': return json({ status: 'disabled' });
    case '/api/resources': return json([...nodes, ...guests.filter(included)]);
    case '/api/tasks': return json([]);
    case '/api/operations': return json({ membership: [], ha: [], replication: [] });
    case '/api/health':
      assert.equal(body.restart, true);
      return json({ machines: guests.filter(g => g.node === body.node), names: [], partial: true });
    case '/api/interfaces': return json({ addresses: [] });
    case '/api/status': return json(guests.find(g => g.vmid === Number(url.searchParams.get('vmid'))) || {});
    case '/api/history':
      if (!nodes.some(n => n.node === url.searchParams.get('node') && n.status === 'online'))
        errors.push(new Error('Invalid history target ' + url.search));
      return json([]);
    case '/api/addresses': return json({
      rows: guests.filter(g => included(g) && g.status === 'running' && (body.node === '*' || body.node === g.node))
        .map(({ node, vmid, type }) => ({ node, vmid, type, address: '192.0.2.' + vmid })),
      gateways: [], checkedAt: Date.now(),
    });
    default:
      errors.push(new Error('Unexpected gateway call ' + path));
      return Response.json({ error: 'Unexpected call' }, { status: 500 });
  }
};

async function settle() {
  await nextTurn();
  if (errors.length) throw errors.shift();
}
async function signIn(count) {
  nodes = hosts.slice(0, count);
  const form = $('#sign');
  form.elements.username.value = 'root@pam';
  form.elements.password.value = 'mock';
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await settle();
  assert.equal($('#main').dataset.page, 'overview');
}
async function click(selector) {
  const el = $(selector);
  assert.ok(el && !el.disabled, 'Unavailable control ' + selector);
  el.click();
  await settle();
}
async function select(selector, value) {
  const el = $(selector);
  el.value = value;
  assert.equal(el.value, value, 'Missing option ' + value);
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}
function search(query) {
  const el = $('#filter');
  el.value = query;
  el.dispatchEvent(new Event('input', { bubbles: true }));
}
const sortNode = '.fleet-table th [data-order=node]';
const rows = () => all('.fleet-table tbody tr[data-id]');
function expectFleet(...ids) {
  const visible = rows();
  assert.deepEqual(visible.map(r => Number(r.dataset.id)).sort((a, b) => a - b), ids);
  assert.equal($('.guests .total').textContent, String(ids.length));
  const columns = all('.fleet-table th').length;
  if (!ids.length) assert.equal($('.fleet-table tbody td').colSpan, columns);
  const heading = $(sortNode);
  if (nodes.length === 1) assert.equal(heading, null);
  else assert.equal(heading?.textContent.trim(), 'Node');
  for (const row of visible) {
    assert.equal(row.cells.length, columns);
    const g = guests.find(g => g.vmid === Number(row.dataset.id));
    assert.equal(row.querySelector('.name').textContent, g.name);
    if (heading) assert.equal(row.cells[heading.closest('th').cellIndex].textContent.trim(), g.node);
  }
}
function expectScope(node) {
  assert.equal(all('#overviewNode').length, 1);
  assert.equal($('#overviewNode').value, node);
  assert.equal($('aside [data-action=allNodes].current') ? '*' : $('aside [data-action=node].current')?.dataset.node, node);
  const count = guests.filter(g => nodes.some(n => n.node === g.node) && (node === '*' || g.node === node)).length;
  assert.equal($('aside [data-page=overview] small').textContent, String(count));
}
function expectPanel() {
  const cards = all('.node-overview [data-node-card]');
  assert.equal(cards.length, nodes.length);
  for (const node of nodes) {
    const card = cards.find(el => el.dataset.nodeCard === node.node);
    assert.ok(card, 'Missing comparison for ' + node.node);
    assert.equal(card.querySelector('[data-node-status]').dataset.nodeStatus, node.status);
    const cpu = card.querySelector('[data-reading=cpu] strong').textContent;
    const machines = card.querySelector('[data-node-machines]').textContent.trim();
    if (node.status === 'offline') {
      assert.equal(cpu, '—');
      assert.equal(machines, '1 machine');
    } else {
      assert.equal(cpu, Math.round(node.cpu * 100) + '%');
      assert.equal(machines, node.node === 'zeta' ? '2 / 2 running' : '1 / 2 running');
    }
  }
  const view = nodes.length === 2 ? 'table' : 'cards';
  assert.equal($('.node-overview').dataset.nodeView, view);
  assert.equal($('[data-node-layout][aria-pressed=true]').dataset.nodeLayout, view);
  assert.doesNotMatch($('.node-overview').textContent, /NaN|undefined|Infinity/);
}
await import('../public/app.js');
await settle();
afterEach(async () => {
  controls = false;
  if ($('aside [data-action=logout]')) await click('aside [data-action=logout]');
  assert.ok($('#sign'));
  assert.deepEqual(errors, []);
});
after(() => window.close());

test('one Overview inventory with console shortcuts and no duplicate page or node controls', async () => {
  await signIn(1);
  assert.ok($('.metrics'));
  assert.equal($('aside [data-page=guests]'), null);
  assert.equal(all('#main .fleet-table').length, 1);
  assert.equal($('#overviewNode, .node-overview, aside [data-action=allNodes]'), null);
  expectFleet(101, 103);
  assert.equal(all('.fleet-console').length, 2);
  search('missing');
  expectFleet();
  await click('.fleet-table [data-action=clear]');
  expectFleet(101, 103);
});

test('narrow layout keeps node readings and actions available in the comparison table', async () => {
  await signIn(2);
  const cells = all('[data-node-card] td');
  assert.ok(cells.length);
  // JSDOM does not evaluate viewport queries. Check the responsive hide
  // rules against the actual cells, including the mobile stacked layout.
  const style = document.createElement('style');
  style.textContent = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
  document.head.append(style);
  try {
    for (const block of style.sheet.cssRules) {
      if (!block.conditionText?.includes('max-width')) continue;
      for (const rule of block.cssRules) {
        if (rule.style?.display !== 'none') continue;
        assert.ok(!cells.some(cell => cell.matches(rule.selectorText)), rule.selectorText);
      }
    }
  } finally {
    style.remove();
  }
});

const fleetIds = () => rows().map(r => Number(r.dataset.id));
const unit = (key, mode) => `.fleet-table [data-sort-key="${key}"][data-unit="${mode}"]`;
const reading = (id, field) => $(`.fleet-table tr[data-id="${id}"]`).cells[
  $(`.fleet-table [data-order=${field}]`).closest('th').cellIndex].firstElementChild;

test('one percent of a larger guest can outweigh three percent of a smaller one on the same host', async () => {
  const saved = guests.slice(), host = hosts[0];
  const gib = 2 ** 30;
  try {
    hosts[0] = { ...host, maxcpu: 16, cpu: 0 };
    guests[0] = { ...guests[0], mem: gib, maxmem: 2 * gib, cpu: .03, maxcpu: 1 };
    guests[2] = { ...guests[2], mem: 4 * gib, maxmem: 16 * gib, cpu: .01, maxcpu: 8 };
    await signIn(1);
    assert.doesNotMatch($('.fleet-table').innerHTML, /cores?|vcpu/i);
    const memory = () => reading(103, 'mem').outerHTML;
    const before = memory();
    assert.equal(reading(103, 'mem').querySelector('small').textContent, '4 GiB / 16 GiB');
    assert.equal(reading(103, 'mem').querySelector('span').textContent, '25%');
    for (const [key, first, second] of [['mem', 'percent', 'amount'], ['cpu', 'guest', 'host']]) {
      const heading = '.fleet-table [data-order=' + key + ']';
      await click(heading);
      assert.deepEqual(fleetIds(), [101, 103]);
      await click(unit(key, second));
      assert.equal(document.activeElement, $(unit(key, second)));
      assert.equal($(heading).closest('th').getAttribute('aria-sort'), 'descending');
      assert.deepEqual(fleetIds(), [103, 101]);
      assert.equal(memory(), before);
      await click(heading);
      assert.deepEqual(fleetIds(), [101, 103]);
      await click(unit(key, first));
      assert.deepEqual(fleetIds(), [103, 101]);
      await click(unit(key, second));
      assert.deepEqual(fleetIds(), [101, 103]);
    }
    assert.equal(reading(101, 'cpu').textContent.trim(), '0.19%');
    assert.equal(reading(103, 'cpu').textContent.trim(), '0.5%');
    assert.match(reading(103, 'cpu').title, /Host CPU 0.5% on zeta · Guest CPU 1%/);
    assert.equal($(unit('mem','amount')).getAttribute('aria-pressed'), 'true');
    search('web');
    expectFleet(103);
    search('');
    assert.deepEqual(fleetIds(), [101, 103]);
    guests[2] = { ...guests[2], cpu: .005, live: true };
    await click('header [data-action=refresh]');
    assert.match(reading(103, 'cpu').title, /Last 2 readings, peak 0.5%/);
    await click(unit('cpu','guest'));
    assert.match(reading(103, 'cpu').title, /Last 2 readings, peak 1%/);
    guests[2] = { ...guests[2], maxcpu: 4 };
    await click('header [data-action=refresh]');
    assert.doesNotMatch(reading(103, 'cpu').title, /peak/);
  } finally {
    hosts[0] = host;
    guests.splice(0, guests.length, ...saved);
  }
});

test('CPU detail bars and rankings use the same host percentages as Overview', async () => {
  const saved = guests.slice(), host = hosts[0];
  try {
    hosts[0] = { ...host, maxcpu: 16, cpu: null };
    guests[0] = { ...guests[0], cpu: .03, maxcpu: 1 };
    guests[2] = { ...guests[2], cpu: .01, maxcpu: 8 };
    await signIn(2);
    await click('.metrics [data-metric=Cpu]');
    assert.equal($('#overlay [data-node=zeta]').textContent.trim(), '—');
    await click('#overlay [data-node=zeta]');
    const lines = () => all('#overlay .op-list [data-id]');
    assert.deepEqual(lines().map(el => el.dataset.id), ['103', '101']);
    assert.match(lines()[0].textContent, /Host 0\.5% · Guest 1%/);
    assert.equal(lines()[0].querySelector('[role=meter]').getAttribute('aria-valuenow'), '0.5');
    assert.doesNotMatch($('#overlay').textContent, /cores|logical CPUs|NaN|undefined/i);
    guests[2] = { ...guests[2], maxcpu: undefined };
    await click('#overlay [data-sample]');
    assert.deepEqual(lines().map(el => el.dataset.id), ['101', '103']);
    assert.match(lines()[1].textContent, /Host — · Guest 1%/);
    assert.equal(lines()[1].querySelector('[role=meter]'), null);
    await click('#overlay [data-action=close]');
  } finally {
    hosts[0] = host;
    guests.splice(0, guests.length, ...saved);
  }
});

test('host share uses the right node, ignores stopped machines and handles missing capacities', async () => {
  const saved = guests.slice(), host = hosts[0];
  try {
    hosts[0] = { ...host, maxcpu: 32 };
    guests[0] = { ...guests[0], cpu: .25, maxcpu: 4 };
    guests[1] = { ...guests[1], cpu: .2, maxcpu: 1 };
    guests[2] = { ...guests[2], cpu: 0, maxcpu: 1 };
    guests[3] = { ...guests[3], cpu: .98, maxcpu: 16 };
    guests[4] = { ...guests[4], status: 'running', cpu: .08, maxcpu: 1 };
    await signIn(3);
    await click(unit('cpu', 'guest'));
    assert.deepEqual(fleetIds(), [101,102,105,103,104]);
    await click(unit('cpu', 'host'));
    assert.deepEqual(fleetIds(), [102,101,103,104,105]);
    assert.equal(reading(102, 'cpu').textContent.trim(), '5%');
    assert.equal(reading(101, 'cpu').textContent.trim(), '3.1%');
    assert.match(reading(105, 'cpu').title, /online node/);
    await click('.fleet-table [data-order=cpu]');
    assert.deepEqual(fleetIds(), [103,101,102,104,105]);
    nodes[0] = { ...host, maxcpu: 0 };
    await click('header [data-action=refresh]');
    assert.deepEqual(fleetIds(), [102,101,103,104,105]);
    assert.doesNotMatch($('.fleet-table').innerHTML, /NaN|Infinity|undefined/);
  } finally {
    hosts[0] = host;
    guests.splice(0, guests.length, ...saved);
  }
});

test('RAM sorts exact bytes even without a limit and guest CPU needs no allocation data', async () => {
  const saved = guests.slice();
  try {
    guests[0] = { ...guests[0], maxcpu: undefined, cpu: .4 };
    guests[2] = { ...guests[2], mem: guests[0].mem + 1, maxmem: undefined };
    await signIn(1);
    await click(unit('mem', 'amount'));
    assert.deepEqual(fleetIds(), [103,101]);
    assert.equal(reading(103, 'mem').textContent, '1 GiB / —');
    await click(unit('mem', 'percent'));
    assert.deepEqual(fleetIds(), [101,103]);
    assert.equal(reading(103, 'mem').textContent, '1 GiB / —');
    await click(unit('cpu', 'guest'));
    assert.deepEqual(fleetIds(), [101,103]);
    await click(unit('cpu', 'host'));
    assert.deepEqual(fleetIds(), [103,101]);
    await click('.fleet-table [data-order=cpu]');
    assert.deepEqual(fleetIds(), [103,101]);
    assert.match(reading(101, 'cpu').title, /CPU allocations/);
  } finally {
    guests.splice(0, guests.length, ...saved);
  }
});

test('host share sorts before rounding and breaks ties by ID regardless of inventory order', async () => {
  const saved = guests.slice();
  try {
    guests[0] = { ...guests[0], cpu: .00001 };
    guests[2] = { ...guests[2], cpu: .00002 };
    guests.reverse();
    await signIn(1);
    await click(unit('cpu','host'));
    assert.deepEqual(fleetIds(), [103,101]);
    for (const id of fleetIds()) assert.equal(reading(id, 'cpu').textContent.trim(), '<0.01%');
    guests.find(g => g.vmid === 103).cpu = .00001;
    await click('header [data-action=refresh]');
    assert.deepEqual(fleetIds(), [101,103]);
    await click('.fleet-table [data-order=cpu]');
    assert.deepEqual(fleetIds(), [101,103]);
  } finally {
    guests.splice(0, guests.length, ...saved);
  }
});

test('Overview sorts and searches all hosts by node, type, state, ID and IP', async () => {
  await signIn(2);
  expectPanel();
  expectScope('*');
  assert.equal($('#overviewNode option:checked').textContent.trim(), 'All nodes');
  expectFleet(101, 102, 103, 104);
  for (const order of ['ascending', 'descending']) {
    await click(sortNode);
    const th = $(sortNode).closest('th');
    assert.equal(th.getAttribute('aria-sort'), order);
    const values = rows().map(r => r.cells[th.cellIndex].textContent.trim());
    const sorted = ['alpha', 'alpha', 'zeta', 'zeta'];
    assert.deepEqual(values, order === 'ascending' ? sorted : sorted.reverse());
  }
  search('ALpha');
  expectFleet(102, 104);
  await select('#state', 'stopped');
  expectFleet(104);
  await select('#kind', 'qemu');
  expectFleet();
  await click('.fleet-table [data-action=clear]');
  expectFleet(101, 102, 103, 104);
  assert.equal($('#filter').value, '');
  assert.equal($('#kind').value, 'all');
  assert.equal($('#state').value, 'all');
  search('103');
  expectFleet(103);
  await click('[data-action=toggleIps]');
  search('192.0.2.102');
  expectFleet(102);
  assert.equal($('.fleet-ip button').textContent, '192.0.2.102');
});

test('node scope follows both selectors and Overview history preserves filters', async () => {
  await signIn(2);
  await select('#overviewNode', 'alpha');
  expectScope('alpha');
  expectPanel();
  expectFleet(102, 104);
  search('zeta');
  expectFleet();
  search('');
  await click('aside [data-action=node][data-node=zeta]');
  expectScope('zeta');
  expectFleet(101, 103);
  search('mail');
  const previous = history.state;
  await click('aside [data-page=consoles]');
  window.dispatchEvent(new window.PopStateEvent('popstate', { state: previous }));
  await settle();
  assert.equal($('#main').dataset.page, 'overview');
  expectScope('zeta');
  assert.equal($('#filter').value, 'mail');
  expectFleet(101);
  search('');
  await select('#overviewNode', '*');
  expectScope('*');
  expectFleet(101, 102, 103, 104);
  await click('aside [data-action=node][data-node=alpha]');
  await click('aside [data-action=allNodes]');
  expectScope('*');
  expectFleet(101, 102, 103, 104);
});

test('sidebar preferences, search and old shortcuts resolve to the sole Overview inventory', async t => {
  const key = 'atlas.sidebar.root@pam';
  localStorage.setItem(key, JSON.stringify(['guests', 'services']));
  t.after(() => localStorage.removeItem(key));
  await signIn(2);
  assert.deepEqual(JSON.parse(localStorage.getItem(key)), ['services']);
  assert.ok($('aside [data-page=overview]'));
  await click('aside [data-action=settings]');
  await click('#overlay [data-action=pages]');
  assert.equal($('[data-visibility=guests]'), null);
  assert.equal($('[data-visibility=overview]').checked, true);
  await click('#overlay [data-action=close]');
  await click('aside [data-page=consoles]');
  await click('header [data-action=search]');
  $('#find').value = 'containers';
  $('#find').dispatchEvent(new Event('input', { bubbles: true }));
  assert.equal($('.results [data-page=guests]'), null);
  await click('.results [data-page=overview][data-inventory]');
  assert.equal($('#main').dataset.page, 'overview');
  expectFleet(101, 102, 103, 104);
  await click('aside [data-page=cluster]');
  assert.equal($('[data-jump=guests]'), null);
  await click('[data-jump=overview][data-origin=alpha]');
  expectScope('alpha');
  expectFleet(102, 104);
  await click('aside [data-page=consoles]');
  const old = document.createElement('button');
  Object.assign(old.dataset, { action: 'page', page: 'guests' });
  document.body.append(old);
  old.click();
  old.remove();
  await settle();
  assert.equal($('#main').dataset.page, 'overview');
  expectFleet(102, 104);
});

test('three nodes use the comparison grid and keep offline inventory separate from online machines', async () => {
  await signIn(3);
  expectPanel();
  expectScope('*');
  expectFleet(101, 102, 103, 104, 105);
  assert.match($('#overviewNode option[value=gamma]').textContent, /offline/i);
  await select('#overviewNode', 'gamma');
  expectScope('gamma');
  expectPanel();
  expectFleet(105);
  await click('[data-node-machines=gamma]');
  expectFleet(105);
  await select('#overviewNode', '*');
  expectScope('*');
  expectFleet(101, 102, 103, 104, 105);
});

test('comparison controls reorder live readings, leave missing metrics last, and open only the selected host', async () => {
  await signIn(3);
  const order = () => all('[data-node-card]').map(el => el.dataset.nodeCard);
  const firstCard = $('[data-node-card=alpha]');
  await click('[data-node-layout=table]');
  assert.equal($('.node-overview').dataset.nodeView, 'table');
  await click('[data-node-order=cpu]');
  assert.deepEqual(order(), ['alpha', 'zeta', 'gamma']);
  assert.equal($('[data-node-column=cpu]').getAttribute('aria-sort'), 'descending');
  await click('[data-node-order=cpu]');
  assert.deepEqual(order(), ['zeta', 'alpha', 'gamma']);
  assert.equal($('[data-node-column=cpu]').getAttribute('aria-sort'), 'ascending');
  await click('[data-node-layout=cards]');
  assert.equal($('.node-overview').dataset.nodeView, 'cards');
  assert.ok($('[data-node-card=alpha]') === firstCard);
  expectFleet(101, 102, 103, 104, 105);
  await click('[data-node-focus=alpha]');
  expectScope('alpha');
  expectFleet(102, 104);
  assert.ok($('[data-node-card=alpha][aria-current=true]'));
  await click('[data-node-focus=""]');
  expectScope('*');
  expectFleet(101, 102, 103, 104, 105);
  await click('[data-node-machines=zeta]');
  assert.equal($('#main').dataset.page, 'overview');
  expectScope('zeta');
  expectFleet(101, 103);
});

test('Preferences opens file access setup for the selected node without changing the active scope', async () => {
  await signIn(2);
  await click('aside [data-action=settings]');
  assert.equal(all('#fileSetupNode option').length, 2);
  await select('#fileSetupNode', 'alpha');
  await click('#fileSetup button[type=submit]');
  assert.match($('#modalTitle').textContent, /Manage file access · alpha/);
  assert.equal($('.op-command code').textContent, 'bash setup.sh --host-access');
  await click('#overlay [data-action=close]');
  expectScope('*');
});

test('Preferences distinguishes automatic and manual node sign-in without changing scope', async () => {
  await signIn(2);
  await click('aside [data-action=settings]');
  await click('#overlay [data-action=hostSignIn]');
  assert.match($('.op-sign-ins [data-node=zeta]').textContent, /Automatic.*Managed by setup/);
  assert.ok($('.op-sign-ins [data-node=alpha] [data-connect-sign-in]'));
  await click('#overlay [data-action=settings]');
  assert.equal($('#modalTitle').textContent, 'Preferences');
  await click('#overlay [data-action=close]');
  expectScope('*');
});

test('Proxmox link preference validates origins, preserves machine routes and resets to the server URL', async () => {
  await signIn(2);
  const native = () => $('aside a.native').href;
  const open = async () => click('aside [data-action=settings]');
  const submit = async value => {
    $('#proxmoxWeb').value = value;
    await click('#webLink [type=submit]');
  };
  assert.equal(native(), 'https://internal.invalid:8006/');
  await open();
  for (const value of ['http://pve.invalid', 'https://atlas.invalid', 'https://user@pve.invalid', 'javascript:alert(1)',
    'https://pve.invalid/a', 'https://pve.invalid?x', 'https://pve.invalid/#x']) {
    await submit(value);
    assert.equal(native(), 'https://internal.invalid:8006/');
    assert.equal($('#proxmoxWeb').getAttribute('aria-invalid'), 'true');
  }
  await submit('https://web.invalid:9443/');
  assert.equal(native(), 'https://web.invalid:9443/');
  await click('#overlay [data-action=close]');
  await click('.fleet-table tr[data-id="102"] button');
  const deepLink = $('#detail a[href*="#v1:"]');
  assert.equal(deepLink.origin, 'https://web.invalid:9443');
  assert.ok(deepLink.hash.includes('qemu%2F102'));
  await click('#overlay [data-action=close]');
  await click('aside [data-action=logout]');
  await signIn(2);
  assert.equal(native(), 'https://web.invalid:9443/');
  await open();
  await click('#webLink [data-default]');
  assert.equal(native(), 'https://internal.invalid:8006/');
  await click('#overlay [data-action=close]');
});

test('disabled installation switches lead to setup help with no privileged requests', async () => {
  await signIn(2);
  assert.equal(all('#main [data-feature=create]').length, 2);
  await click('#main [data-feature=create]');
  assert.match($('#overlay').textContent, /ENABLE_MACHINE_CREATE=1/);
  await click('#overlay [data-action=close]');
  await click('#main [data-feature=restart]');
  assert.match($('#overlay').textContent, /ENABLE_NODE_RESTART=1/);
  await click('#overlay [data-action=close]');
  await click('aside [data-action=settings]');
  await click('#overlay .feature-options summary');
  await click('#overlay [data-feature=services]');
  assert.match($('#overlay').textContent, /ENABLE_SERVICE_ADMIN=1/);
  assert.equal($('#overlay .op-command code').textContent, 'bash setup.sh --features');
  assert.equal($('#overlay [data-action=copyFeatures]').textContent, 'Copy command');
  await click('#overlay [data-action=close]');
});
for (const count of [1, 2, 3]) {
  test('creation and node reboot remain available with ' + count + ' node(s)', async () => {
    controls = true;
    await signIn(count);
    for (const type of ['lxc','qemu']) assert.equal($('#main [data-action=createMachine][data-type='+ type +']').disabled, false);
    await click('#main [data-action=restartOverview]');
    if (count > 1) {
      assert.equal($('#confirm').open, false);
      assert.equal(all('#overlay [data-action=restartTarget]').length, 2);
      assert.equal($('#overlay [data-node=gamma]'), null);
      await click('#overlay [data-action=restartTarget][data-node=alpha]');
    }
    assert.equal($('#confirm').open, true);
    assert.equal($('#confirm .restart-confirm').disabled, true);
    assert.equal($('#confirm strong').textContent, 'RESTART ' + (count > 1 ? 'alpha' : 'zeta'));
    const impact = $('#confirm .restart-review');
    assert.match(impact.textContent, count > 1 ? /VM 102 · db/ : /LXC 101 · mail/);
    assert.doesNotMatch(impact.textContent, count > 1 ? /mail|mirror/ : /db/);
    assert.match(impact.textContent, /Backup coverage unknown/);
    if (count === 2) assert.match(impact.textContent, /break quorum/);
    const input = $('#confirm input');
    input.value = $('#confirm strong').textContent;
    input.dispatchEvent(new Event('input'));
    assert.equal($('#confirm .restart-confirm').disabled, false);
    await click('#confirm [data-action=cancel]');
  });
}

test('page help works with hover, Escape, focus and click, including explorer and consoles', async () => {
  await signIn(2);
  for (const [page, phrase] of [['overview', /node health.*virtual machines/], ['consoles', /terminals/]]) {
    if (page !== 'overview') await click('aside [data-page='+page+']');
    const trigger = $('[data-page-help='+page+']');
    trigger.dispatchEvent(new Event('pointerover', {bubbles:true}));
    assert.match($('#atlas-page-help').textContent, phrase);
    trigger.dispatchEvent(new window.KeyboardEvent('keydown', {key:'Escape', bubbles:true}));
    assert.equal($('#atlas-page-help'), null);
    trigger.focus();
    assert.equal(trigger.getAttribute('aria-describedby'), 'atlas-page-help');
    trigger.click();
    trigger.click();
    assert.equal($('#atlas-page-help'), null);
  }
  assert.ok($('[data-page-help=files]'));
});

test('slow tasks and RRD cannot block inventory, and repeated refreshes share the same reads', async t => {
  const fetch = globalThis.fetch;
  const calls = { tasks:0, history:0 };
  const pending = [];
  t.after(() => { globalThis.fetch = fetch; });
  globalThis.fetch = async (path, opts) => {
    const key = new URL(path, location.href).pathname.slice(5);
    if (!(key in calls)) return fetch(path, opts);
    calls[key]++;
    return new Promise(resolve => pending.push(() => resolve(Response.json(key === 'history'
      ? [{time:1,cpu:.4},{time:2,cpu:.3}] : [{type:'vzdump',node:'zeta',id:'101',status:'OK',starttime:1}]))));
  };
  await signIn(1);
  expectFleet(101,103);
  assert.match($('.recent').textContent,/Loading tasks/);
  await click('header [data-action=refresh]');
  assert.deepEqual(calls,{tasks:1,history:1});
  pending.forEach(done => done());
  await settle();
  assert.match($('.recent').textContent,/Backup/);
  assert.ok($('.chart .plot'));
});

test('Live keeps checking resources during task failures, backs off, and Retry bypasses the delay', async t => {
  const fetch = globalThis.fetch;
  const clock = Date.now;
  let now = clock(), tick, calls = 0, inventory = 0, failed = false;
  const interval = globalThis.setInterval;
  t.after(() => {
    globalThis.fetch = fetch;
    Date.now = clock;
    globalThis.setInterval = interval;
    localStorage.setItem('atlas.refresh','0');
    window.dispatchEvent(new window.StorageEvent('storage',{key:'atlas.refresh'}));
  });
  Date.now = () => now;
  globalThis.setInterval = (fn, ms, ...rest) => {
    if (ms === 1000) { tick = fn; return 0; }
    return interval(fn,ms,...rest);
  };
  globalThis.fetch = async (path, opts) => {
    if (path === '/api/resources') inventory++;
    if (path === '/api/tasks') {
      calls++;
      if (failed) return Response.json({error:'down'},{status:502});
      return Response.json([{type:'vzdump',node:'zeta',id:'101',status:'OK',starttime:1}]);
    }
    return fetch(path,opts);
  };
  await signIn(1);
  localStorage.setItem('atlas.refresh','1');
  window.dispatchEvent(new window.StorageEvent('storage',{key:'atlas.refresh'}));
  assert.ok(tick);
  failed = true;
  calls = inventory = 0;
  for (let i = 0; i < 120; i++) { now += 1000; tick(); await settle(); }
  assert.equal(inventory,120);
  assert.equal(calls,4);
  assert.match($('.recent').textContent,/Refresh failed/);
  assert.match($('.recent').textContent,/Backup/);
  failed = false;
  await click('[data-action=retryTasks]');
  assert.equal(calls,5);
  assert.equal($('.task-stale'),null);
});

test('machine groups are exact and tab-only sessions forget them at sign-out', async () => {
  await signIn(2);
  await click('aside [data-action=settings]');
  await click('#overlay [data-action=groups]');
  $('.collections input[name=title]').value = 'DB <test>';
  $('.collection-members input[value="1"]').checked = true;
  await click('.collections [type=submit]');
  await click('#overlay [data-action=close]');
  assert.equal($('#state option[value="group-0"]').textContent,'Group · DB <test>');
  await select('#state','group-0');
  expectFleet(102);
  assert.equal(localStorage.getItem('atlas.groups.root@pam'),null);
  await click('aside [data-action=logout]');
  await signIn(2);
  assert.equal($('#state option[value="group-0"]'),null);
});
