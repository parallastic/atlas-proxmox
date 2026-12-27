import assert from 'node:assert/strict';
import { after, afterEach, test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<main></main>', { url: 'https://atlas.invalid/', pretendToBeVisual: true });
const { document, Event } = window;
Object.assign(globalThis, { window, document, requestAnimationFrame: window.requestAnimationFrame.bind(window),
  cancelAnimationFrame: window.cancelAnimationFrame.bind(window) });
const { showReport, clearUpdates, unmountUpdates } = await import('../public/health.js');
const { flushSync } = await import('../public/react.js');
const find = selector => document.querySelector(selector);
const root = find('main');
const targets = () => Array.from(root.querySelectorAll('[data-check-id]:not([hidden])'), b => Number(b.dataset.checkId));
const state = () => find('[data-access]')?.dataset.access;
const checked = () => find('[data-scope=all] b')?.textContent;
const errors = [];
window.addEventListener('error', e => errors.push(e.error || e.message));
afterEach(() => {
  unmountUpdates();
  clearUpdates();
  root.replaceChildren();
  assert.deepEqual(errors.splice(0), []);
});
after(() => window.close());

async function settle() {
  // Host verification and package reads finish in separate React commits.
  await nextTurn();
  await nextTurn();
  if (errors.length) throw errors.shift();
}
async function click(selector) {
  const b = find(selector);
  assert.ok(b && !b.hidden && !b.disabled, 'Unavailable control ' + selector);
  flushSync(() => b.click());
  await settle();
}
const guest = (vmid, name, node = 'west') => ({ type: 'lxc', node, vmid, name, status: 'running' });
const guests = [
  guest(103, 'mirror'), guest(101, 'web'), guest(201, 'mail', 'east'),
  { ...guest(104, 'vm'), type: 'qemu' }, { ...guest(105, 'old'), status: 'stopped' },
  { ...guest(106, 'template'), template: true },
];
function report({ node, vmid }) {
  const stamp = Math.floor(Date.now() / 1000);
  const name = node + '-' + (vmid || 'host') + '-package';
  return {
    checked: stamp, metadata: stamp, metadataState: 'fresh', verified: true, packageCount: 1,
    packages: [{ name, installed: '1', candidate: '2', security: vmid === 101 }],
    inventory: [[name, '1']], installedCount: 1, holds: [], history: [],
  };
}

// Drive the real report, queue and package UI. Only gateway calls and
// actions opening the separate host setup and sign-in dialogs are replaced.
function fixture(config = {}) {
  const f = {
    node: 'west', user: 'reader@pam', connected: true, checks: [], probes: [], setup: [], connections: [],
    config: { hostAccess: true, atlasOwner: true, sudoEnabled: true, configuredNodes: ['west', 'east'], ...config },
  };
  const helpers = {
    currentNode: () => f.node, user: () => f.user, config: () => f.config,
    guests: () => guests, target: ({ type, node, vmid }) => ({ type, node, ...(vmid ? { vmid } : {}) }),
    setupNode: node => f.setup.push(node),
    connectNode: (node, ready) => f.connections.push({ node, ready }),
    async request(path, body) {
      if (path === '/api/host-session') {
        f.probes.push(body.node);
        if (f.verify) return f.verify(body.node);
        return { connected: f.connected };
      }
      if (path === '/api/updates') {
        f.checks.push(body);
        return f.read ? f.read(body) : report(body);
      }
      errors.push(new Error('Unexpected request ' + path));
    },
  };
  f.open = async (node = f.node) => {
    f.node = node;
    await showReport(root, 'updates', helpers);
    await settle();
  };
  return f;
}

test('unmapped nodes offer setup only to owners and never launch a package scan', async () => {
  const f = fixture({ configuredNodes: ['west'] });
  await f.open('east');
  assert.equal(state(), 'setup');
  assert.deepEqual(targets(), [0, 201]);
  assert.equal(find('[data-hr=checkAll], [data-hr=checkOne], [data-hr=connectNode]'), null);
  await click('[data-hr=setupNode]');
  assert.deepEqual(f.setup, ['east']);
  f.config.atlasOwner = false;
  await f.open();
  assert.equal(find('[data-hr=setupNode]'), null);
  assert.match(root.textContent, /ask the atlas owner/i);
  assert.deepEqual(f.probes, []);
  assert.deepEqual(f.checks, []);
});

test('connect and check starts only after sign-in and targets the selected LXC on its own host', async () => {
  const f = fixture();
  f.connected = false;
  await f.open('east');
  assert.equal(state(), 'connect');
  await click('[data-check-id="201"]');
  await click('[data-hr=connectNode]');
  assert.deepEqual(f.connections.map(c => c.node), ['east']);
  assert.deepEqual(f.checks, []);
  f.connected = true;
  f.connections[0].ready();
  await settle();
  assert.deepEqual(f.checks, [{ type: 'lxc', node: 'east', vmid: 201 }]);
  assert.equal(checked(), '1 / 2');
  assert.match(root.textContent, /east-201-package/);
  await f.open('west');
  assert.deepEqual(targets(), [0, 101, 103]);
  assert.equal(checked(), '0 / 3');
  assert.doesNotMatch(root.textContent, /east-201-package/);
});

test('a late sign-in callback or host-session check cannot affect another node', async () => {
  const f = fixture();
  f.connected = false;
  await f.open();
  await click('[data-hr=connectNode]');
  const delay = Promise.withResolvers();
  f.verify = node => node === 'west' ? delay.promise : { connected: false };
  await f.open();
  assert.equal(state(), 'checking');
  await click('[data-check-id="101"]');
  await f.open('east');
  f.connections[0].ready();
  delay.resolve({ connected: true });
  await settle();
  assert.equal(state(), 'connect');
  assert.deepEqual(targets(), [0, 201]);
  assert.deepEqual(f.checks, []);
});

test('a ready host scans the selected filter and only exposes eligible guests to authorized operators', async () => {
  const f = fixture();
  await f.open();
  assert.deepEqual(targets(), [0, 101, 103]);
  assert.deepEqual(f.probes, ['west']);
  assert.deepEqual(f.checks, []);
  const search = find('.hr-target-controls input');
  search.value = 'no matching target';
  search.dispatchEvent(new Event('input', { bubbles: true }));
  assert.equal(find('[data-hr=checkAll]').disabled, true);
  assert.match(find('[data-hr=checkAll]').getAttribute('aria-description'), /No machines match/);
  search.value = 'web';
  search.dispatchEvent(new Event('input', { bubbles: true }));
  assert.deepEqual(targets(), [101]);
  assert.equal(find('[data-hr=checkAll]').getAttribute('aria-description'), null);
  await click('[data-hr=checkAll]');
  assert.deepEqual(f.checks, [{ type: 'lxc', node: 'west', vmid: 101 }]);
  await click('[data-scope=all]');
  await click('[data-hr=checkRemaining]');
  assert.deepEqual(f.checks.slice(1), [{ type: 'node', node: 'west' }, { type: 'lxc', node: 'west', vmid: 103 }]);
  assert.equal(checked(), '3 / 3');
  await click('[data-scope=security]');
  assert.deepEqual(targets(), [101]);
  f.user = 'operator@pam';
  f.config.atlasOwner = f.config.sudoEnabled = false;
  await f.open();
  assert.deepEqual(targets(), [0]);
  assert.equal(checked(), '0 / 1');
  await click('[data-hr=checkAll]');
  assert.deepEqual(f.checks.at(-1), { type: 'node', node: 'west' });
  f.config.hostAccess = false;
  await f.open();
  assert.match(root.textContent, /requires administrator access/i);
  assert.equal(find('[data-hr=checkAll]'), null);
});

test('an empty machine search hides stale actions and cancels a deferred check', async () => {
  const f = fixture();
  const delay = Promise.withResolvers();
  f.verify = () => delay.promise;
  await f.open();
  await click('[data-check-id="101"]');
  const search = find('.hr-target-controls input');
  search.value = 'no matching machine';
  search.dispatchEvent(new Event('input', { bubbles: true }));
  assert.deepEqual(targets(), []);
  delay.resolve({ connected: true });
  await settle();
  assert.deepEqual(f.checks, []);
  assert.ok(!find('[data-hr=checkOne], [data-hr=inspect], [data-hr=terminal], .hr-commands'));
  await click('[data-hr=clearMachineFilters]');
  assert.deepEqual(targets(), [0, 101, 103]);
  assert.ok(find('[data-hr=checkOne]'));
});

test('Not checked follows the remaining targets without automatically scanning them', async () => {
  const f = fixture();
  await f.open();
  const scope = find('#updateScope');
  scope.value = 'unchecked';
  flushSync(() => scope.dispatchEvent(new Event('change', { bubbles: true })));
  await click('[data-hr=checkOne]');
  assert.deepEqual(targets(), [101, 103]);
  assert.equal(find('[data-check-id="101"]').getAttribute('aria-pressed'), 'true');
  assert.match(find('.hr-update-main h2').textContent, /web/);
  assert.deepEqual(f.checks.map(g => g.vmid), [undefined]);
  await click('[data-hr=checkAll]');
  assert.deepEqual(f.checks.map(g => g.vmid), [undefined, 101, 103]);
  assert.deepEqual(targets(), []);
  assert.ok(!find('[data-hr=checkOne]'));
  await click('[data-hr=clearMachineFilters]');
  assert.equal(checked(), '3 / 3');
});

test('host verification can be retried, with only the last selection checked when verification finishes', async () => {
  const f = fixture();
  f.verify = () => { throw Error('Host unavailable'); };
  await f.open();
  assert.equal(state(), 'unavailable');
  const delay = Promise.withResolvers();
  f.verify = () => delay.promise;
  await click('[data-hr=verifyNode]');
  assert.equal(state(), 'checking');
  await click('[data-check-id="101"]');
  await click('[data-check-id="103"]');
  assert.deepEqual(f.checks, []);
  delay.resolve({ connected: true });
  await settle();
  assert.deepEqual(f.checks, [{ type: 'lxc', node: 'west', vmid: 103 }]);
  assert.match(root.textContent, /west-103-package/);
});

test('a lost host session stops the queue and hides cached results until reconnected', async () => {
  const f = fixture();
  f.read = g => {
    if (!g.vmid) return report(g);
    f.connected = false;
    throw Error('Connection closed');
  };
  await f.open();
  await click('[data-hr=checkAll]');
  assert.deepEqual(f.checks.map(g => g.vmid), [undefined, 101]);
  assert.deepEqual(f.probes, ['west', 'west']);
  assert.equal(state(), 'connect');
  assert.equal(find('[data-hr=checkAll]'), null);
  assert.doesNotMatch(root.textContent, /west-host-package/);
  assert.doesNotMatch(find('.hr-machines').textContent, /Check failed/);
  f.read = null;
  f.connected = true;
  await click('[data-hr=connectNode]');
  f.connections[0].ready();
  await settle();
  await click('[data-hr=checkRemaining]');
  assert.deepEqual(f.checks.slice(-2).map(g => g.vmid), [101, 103]);
  assert.equal(checked(), '3 / 3');
});

test('losing host access under a result filter keeps the exact reconnect target available', async () => {
  const f = fixture();
  await f.open();
  await click('[data-hr=checkAll]');
  await click('[data-scope=security]');
  assert.deepEqual(targets(), [101]);
  f.read = () => {
    f.connected = false;
    throw Error('Connection closed');
  };
  await click('[data-hr=checkOne]');
  assert.equal(state(), 'connect');
  assert.equal(find('#updateScope').value, 'all');
  assert.match(find('.hr-update-main h2').textContent, /web/);
  await click('[data-hr=connectNode]');
  f.read = null;
  f.connected = true;
  f.connections[0].ready();
  await settle();
  assert.deepEqual(f.checks.at(-1), { type: 'lxc', node: 'west', vmid: 101 });
});

test('an individual package error leaves the queue running when the host is still connected', async () => {
  const f = fixture();
  f.read = g => {
    if (g.vmid === 101) throw Error('Package list unavailable');
    return report(g);
  };
  await f.open();
  await click('[data-hr=checkAll]');
  assert.equal(checked(), '2 / 3');
  assert.deepEqual(f.checks.map(g => g.vmid), [undefined, 101, 103]);
  assert.match(find('[data-check-id="101"]').textContent, /failed/i);
});

test('navigating away cancels queued reads and discards late results even when returning to the same host', async () => {
  const f = fixture();
  const inFlight = Promise.withResolvers();
  f.read = () => inFlight.promise;
  await f.open();
  await click('[data-hr=checkAll]');
  assert.equal(f.checks.length, 1);
  await f.open('east');
  await f.open('west');
  inFlight.resolve(report(f.checks[0]));
  await settle();
  assert.equal(f.checks.length, 1);
  assert.equal(checked(), '0 / 3');
  await f.open('west');
  assert.equal(checked(), '0 / 3');
});

test('without the host-session service, the direct check still works without a setup or connection probe', async () => {
  const f = fixture({ configuredNodes: undefined });
  await f.open('east');
  await click('[data-hr=checkOne]');
  assert.deepEqual(f.probes, []);
  assert.deepEqual(f.checks, [{ node: 'east', type: 'node' }]);
  assert.match(root.textContent, /east-host-package/);
});

test('clearing the node cache during an in-flight read prevents stale writes and further queue work', async () => {
  const f = fixture();
  const inFlight = Promise.withResolvers();
  f.read = () => inFlight.promise;
  await f.open();
  await click('[data-hr=checkAll]');
  clearUpdates('west');
  inFlight.resolve(report(f.checks[0]));
  await settle();
  assert.equal(f.checks.length, 1);
  assert.equal(checked(), '0 / 3');
  assert.doesNotMatch(root.textContent, /west-host-package/);
});
