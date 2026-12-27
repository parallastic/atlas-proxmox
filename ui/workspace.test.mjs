import assert from 'node:assert/strict';
import { test, after, afterEach } from 'node:test';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<aside></aside><header></header><main></main>', {
  url: 'https://atlas.invalid/',
});
const { document } = window;
const frames = new Map();
let seq = 0;
Object.assign(globalThis, {
  window, document,
  requestAnimationFrame: fn => { frames.set(++seq, fn); return seq; },
  cancelAnimationFrame: id => frames.delete(id),
});
const { renderNavigation, disposeNavigation, updateNavigation } = await import('../public/nav.js');
const { mountUpdates } = await import('../public/updates-ui.js');
const { flushSync } = await import('../public/react.js');
const find = selector => document.querySelector(selector);
const click = selector => flushSync(() => find(selector).click());
const session = (n, primary = false) => ({
  machineId: 101, node: 'east', type: 'lxc', machineName: 'mail<box>',
  name: 'mail<box> #' + n, vmid: '101#' + n, shell: n, state: 'Connected', primary,
});
const shells = [session(2, true), session(3)];
function render(tiles = shells, user = 'one@pam') {
  renderNavigation(find('aside'), find('header'), {
    page: 'consoles', user, pins: [], nodes: [{ node: 'east', status: 'online' }],
    currentNode: 'east', pages: { consoles: ['SquareTerminal', 'Consoles'] },
    consoles: { expanded: true, tiles },
  });
}

afterEach(disposeNavigation);
after(() => window.close());

test('a promoted main shell keeps its own pin, jump and close targets', () => {
  render();
  assert.ok(find('.console-disclosure').textContent.includes('mail<box>'));
  assert.equal(find('box'), null);
  assert.match(find('[data-action="jumpConsole"][data-id="101#2"]').textContent, /Main#2/);
  assert.match(find('[data-action="jumpConsole"][data-id="101#3"]').textContent, /Shell 3/);
  assert.ok(find('[data-action="dockOptions"][data-id="101#2"]'));
  assert.ok(find('[data-action="closeConsole"][data-id="101#3"]'));
  assert.equal(find('[data-id="101"]'), null);
  render([session(3, true)]);
  assert.equal(find('.console-children'), null);
  assert.ok(find('[data-action="jumpConsole"][data-id="101#3"]'));
});

test('disclosure survives status updates, and resets for another account or a new group', () => {
  render();
  click('.console-disclosure');
  updateNavigation({ busy: true });
  render();
  assert.equal(find('.console-disclosure').getAttribute('aria-expanded'), 'false');
  assert.equal(find('.console-children').hidden, true);
  render(shells, 'two@pam');
  assert.equal(find('.console-children').hidden, false);
  click('.console-disclosure');
  render([shells[0]], 'two@pam');
  render(shells, 'two@pam');
  assert.equal(find('.console-children').hidden, false);
});

test('large inventories render in batches and a machine switch cancels stale rows', t => {
  const inventory = Array.from({ length: 5300 }, (_, i) => ['pkg' + i, '1.' + i]);
  const stamp = Math.floor(Date.now() / 1000);
  const common = {
    checked: stamp, metadata: stamp, metadataState: 'fresh', verified: true, packages: [],
    history: [], packageCount: 0, holds: [],
  };
  const host = { ...common, inventory, installedCount: inventory.length };
  const lxc = { ...common, inventory: [['other', '2.0']], installedCount: 1 };
  const app = mountUpdates(find('main'), {
    node: 'east', includeContainers: true, helpers: {}, active: () => true,
    machines: [{ node: 'east' }, { vmid: 101, name: 'web' }],
    results: g => g.vmid ? lxc : host, label: g => g.name || g.node,
  });
  t.after(() => app.unmount());
  click('[data-hr="installed"]');
  assert.ok(frames.size);
  const rows = () => find('.hr-versions').querySelectorAll('.hr-row:not(.hr-columns)').length;
  assert.ok(rows() > 0 && rows() < inventory.length);
  click('[data-check-id="101"]');
  assert.equal(frames.size, 0);
  assert.equal(rows(), 1);
  assert.match(find('.hr-versions').textContent, /other/);
  assert.doesNotMatch(find('.hr-versions').textContent, /pkg0/);
});
