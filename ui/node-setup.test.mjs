import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { icon } from '../public/icons.js';
import { copyToConsole } from '../public/access.js';
import { dismissContext, installContext } from '../public/context.js';
import { connectHost, showNodeSetup, showOperations } from '../public/operations.js';

const { window } = new JSDOM('<main></main><dialog id="overlay"></dialog>');
const { document } = window;
Object.assign(globalThis, { window, document });
window.HTMLDialogElement.prototype.showModal = function () {
  this.open = true;
};
window.HTMLDialogElement.prototype.close = function () {
  this.open = false;
};
window.HTMLElement.prototype.getClientRects = function () {
  return this.isConnected ? [{}] : [];
};
const main = document.querySelector('main');
const overlay = document.querySelector('#overlay');
const $ = key => document.querySelector(key);
const all = key => [...document.querySelectorAll(key)];
const nodes = ['alpha', 'beta'].map(node => ({ type: 'node', status: 'online', node }));
const native = 'bash setup.sh --host-access';
const summary = readFileSync(new URL('../setup-node.sh', import.meta.url), 'utf8')
  .split('\n')
  .find(line => line.startsWith("printf '%s %s %s"));
assert.ok(summary);
const copied = [];
const calls = [];
const clipboard = { writeText: async line => copied.push(line) };
Object.defineProperty(window.navigator, 'clipboard', { value: clipboard });
Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true });
let owner, configuredNodes;
const helpers = {
  i: icon,
  overlay,
  nodes: () => nodes,
  currentNode: () => 'alpha',
  guests: () => [],
  config: () => ({
    hostAccess: true,
    configuredNodes,
    fileSessionEnabled: false,
    sftpEnabled: !!configuredNodes.length,
  }),
  user: () => (owner ? 'root@pam' : 'operator@pam'),
  esc: value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;'),
  bytes: String,
  pct: () => null,
  fmtPct: () => '—',
  uptime: () => '—',
  stateBadge: String,
  btn: (key, content, cls, attrs) =>
    '<button data-action="' + key + '" class="' + cls + '" ' + attrs + '>' + content + '</button>',
  request: async (path, params) => {
    calls.push([path, params]);
    if (path === '/api/operations') return {};
    if (path === '/api/host-session') return { connected: true };
    throw Error('Unexpected request ' + path);
  },
  modal(title, body) {
    overlay.innerHTML = '<h2>' + title + '</h2>' + body;
    overlay.showModal();
  },
};
installContext({
  canReport: () => owner,
  isMapped: name => configuredNodes.includes(name),
  setupNode: name => showNodeSetup(name, helpers),
  connectNode: name => connectHost(name, helpers),
});
beforeEach(() => {
  dismissContext();
  main.replaceChildren();
  overlay.close();
  overlay.replaceChildren();
  owner = true;
  configuredNodes = [];
  copied.length = calls.length = 0;
  clipboard.writeText = async line => copied.push(line);
});
after(() => window.close());
const cluster = () => showOperations(main, 'cluster', helpers);
function context(name) {
  $('[data-node-card=' + name + ']').dispatchEvent(
    new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
  );
  return all('.atlas-context button').find(b => /host access/i.test(b.textContent));
}
async function copy(key) {
  $('[data-copy-setup=' + key + ']').click();
  await Promise.resolve();
}

test('one local node has one visible command and the public summary stays optional', async () => {
  showNodeSetup('alpha', { ...helpers, nodes: () => [nodes[0]] });
  assert.equal($('[data-install=native]').getAttribute('aria-pressed'), 'true');
  assert.equal(all('.op-setup li').length, 3);
  assert.match(overlay.textContent, /node running Atlas/);
  assert.match(overlay.textContent, /Select the Atlas container/);
  assert.match(overlay.textContent, /fingerprint and containers automatically/);
  assert.match(overlay.textContent, /Connect at sign-in.*primary API host.*pinned/);
  assert.match(overlay.textContent, /never saves passwords/);
  assert.match(overlay.textContent, /read-only and limited to owners/);
  assert.match(overlay.textContent, /manual sign-in/);
  assert.match(overlay.textContent, /Saving restarts Atlas/);
  assert.match(overlay.textContent, /Cluster → alpha → Host access/);
  assert.equal($('[data-copy-setup=helper]').closest('details'), null);
  assert.equal($('[data-copy-setup=installed]').closest('details').open, false);
  assert.equal($('[data-copy-setup=summary]').closest('details').open, false);
  await copy('helper');
  assert.deepEqual(copied, [native]);
  assert.equal($('.op-setup-status').textContent, 'Command copied.');
  assert.deepEqual(calls, []);
});

test('first native mapping can target another node and Compose explains the primary-first flow', async () => {
  await cluster();
  assert.equal(all('[data-setup-node]').length, 2);
  $('[data-setup-node=beta]').click();
  assert.match(overlay.querySelector('h2').textContent, /beta/);
  assert.match(overlay.textContent, /SSH key on your PC/);
  assert.doesNotMatch(overlay.textContent, /setup-(files|node)\.sh/);
  assert.equal(overlay.querySelector('input,textarea,form'), null);
  await copy('helper');
  $('[data-summary-help] summary').click();
  assert.equal($('[data-summary-help]').open, true);
  assert.match($('[data-summary-help]').textContent, /trusted Proxmox shell on beta/);
  await copy('summary');
  $('[data-install=compose]').click();
  assert.equal($('.op-setup-status').textContent, '');
  assert.match(overlay.textContent, /primary host in PVE_URL/);
  assert.doesNotMatch(overlay.textContent, /--native|--host-access/);
  assert.equal($('[data-copy-setup=summary]').closest('details'), null);
  await copy('helper');
  await copy('summary');
  assert.deepEqual(copied, [native, summary, 'bash setup-files.sh', summary]);
  assert.deepEqual(calls, [['/api/operations', { view: 'cluster', node: 'alpha' }]]);
});

test('manual host mappings remain connectable and only Compose changes the command for another host', async () => {
  configuredNodes = ['alpha'];
  await cluster();
  assert.ok($('[data-node-card=alpha] [data-action=hostSession]:enabled'));
  assert.equal($('[data-setup-node=alpha]'), null);
  context('beta').click();
  assert.match(overlay.querySelector('h2').textContent, /beta/);
  assert.match(overlay.textContent, /Cluster → beta → Host access/);
  await copy('helper');
  $('[data-install=compose]').click();
  assert.match(overlay.textContent, /LAN IP or DNS name of beta without a URL or port/);
  await copy('helper');
  assert.deepEqual(copied, [native, 'bash setup-node.sh']);
  assert.equal(calls.length, 1);
  overlay.close();
  context('alpha').click();
  await Promise.resolve();
  assert.deepEqual(calls.at(-1), ['/api/host-session', { node: 'alpha', password: undefined }]);
  assert.match(overlay.textContent, /Connected as root on alpha/);
  $('[data-manage-files]').click();
  assert.match(overlay.textContent, /Manage file access · alpha/);
  assert.match(overlay.textContent, /without a new node summary/);
  $('[data-copy-setup=installed]').closest('details').querySelector('summary').click();
  await copy('installed');
  assert.equal(copied.at(-1), 'bash /opt/atlas/current/setup.sh --host-access');
  $('[data-install=compose]').click();
  assert.match(overlay.textContent, /Keep the existing file map/);
  assert.equal($('[data-copy-setup]'), null);
});

test('an owner can manage an existing connection without entering a password', async () => {
  configuredNodes = ['beta'];
  await connectHost('beta', { ...helpers, request: async () => ({ connected: false }) });
  assert.ok($('.op-host [type=password]'));
  $('[data-manage-files]').click();
  assert.match(overlay.textContent, /Manage file access · beta/);
  assert.equal(overlay.querySelector('input,textarea,form'), null);
  await copy('helper');
  assert.deepEqual(copied, [native]);
  assert.deepEqual(calls, []);
});

test('a late connection check cannot overwrite a setup guide', async () => {
  configuredNodes = ['beta'];
  let finish;
  const waiting = connectHost('beta', {
    ...helpers, request: () => new Promise(resolve => { finish = resolve; }),
  });
  $('[data-manage-files]').click();
  finish({ connected: true });
  await waiting;
  assert.match(overlay.textContent, /Manage file access · beta/);
  assert.doesNotMatch(overlay.textContent, /Connected as/);
});

test('the guide keeps the selected LXC in view and reserves read-only Atlas access for owners', async () => {
  const guide = {
    ...helpers,
    config: () => ({ configuredNodes: ['alpha'], atlasServiceIds: [111] }),
    guests: () => [101, 111].map(vmid => ({ type: 'lxc', node: 'alpha', vmid })),
  };
  showNodeSetup('alpha', guide, 101);
  assert.match(overlay.textContent, /Include LXC 101/);
  showNodeSetup('alpha', guide, 111);
  assert.match(overlay.textContent, /read-only access to Atlas LXC 111.*Only Atlas owners/);
  await copy('helper');
  assert.deepEqual(copied, [native + ' 111']);
  showNodeSetup('beta', guide, 111);
  assert.doesNotMatch(overlay.textContent, /Include LXC 111|read-only access to Atlas LXC 111/);
});

function accessGuide() {
  const opened = [];
  const atlas = { type: 'lxc', vmid: 119, node: 'alpha', status: 'running', name: 'atlas' };
  const h = {
    ...helpers, guests: () => [atlas],
    config: () => ({ ...helpers.config(), atlasServiceIds: [119], nativeLxc: true }),
    canHostShell: () => true, hostShell: node => opened.push(node),
    openMachine: (id, op) => opened.push([id, op]), toast: () => {},
    copyToConsole: (...args) => copyToConsole(h, ...args),
  };
  return { opened, show: () => showNodeSetup('beta', h) };
}

test('copy and open uses the Atlas host, the requested node and the registered container separately', async () => {
  const { opened, show } = accessGuide();
  for (const key of ['helper', 'summary', 'installed']) {
    show();
    $('[data-open-setup=' + key + ']').click();
    await Promise.resolve();
    assert.equal(overlay.open, false);
  }
  assert.deepEqual(opened, ['alpha', 'beta', [119, 'console']]);
  assert.deepEqual(copied, [native + ' 119', summary, 'bash /opt/atlas/current/setup.sh --host-access']);
});

test('clipboard denial or a replaced guide never opens a console', async () => {
  const { opened, show } = accessGuide();
  show();
  clipboard.writeText = async () => { throw Error('Denied'); };
  $('[data-open-setup=helper]').click();
  await Promise.resolve();
  assert.equal(window.getSelection().toString(), native + ' 119');
  assert.match($('.op-setup-status').textContent, /Ctrl\+C/);
  clipboard.writeText = async line => copied.push(line);
  $('[data-open-setup=summary]').click();
  show();
  await Promise.resolve();
  assert.deepEqual(opened, []);
  assert.equal(overlay.open, true);
});

test('only owners can open guidance, and only for known nodes', async () => {
  configuredNodes = ['alpha'];
  showNodeSetup('outside', helpers);
  assert.ok(!overlay.open);
  owner = false;
  await cluster();
  assert.ok($('[data-node-card=alpha] [data-action=hostSession]'));
  assert.equal($('[data-setup-node]'), null);
  assert.equal(context('beta'), undefined);
  showNodeSetup('beta', helpers);
  showNodeSetup('alpha', helpers);
  assert.ok(!overlay.open);
  await connectHost('alpha', helpers);
  assert.match(overlay.textContent, /Connected as operator/);
  assert.equal($('[data-manage-files]'), null);
});

test('denied clipboard access selects the literal read-only summary without running it', async () => {
  clipboard.writeText = async () => {
    throw Error('Clipboard unavailable');
  };
  showNodeSetup('beta', helpers);
  $('[data-summary-help] summary').click();
  await copy('summary');
  assert.equal(window.getSelection().toString(), summary);
  assert.match(overlay.querySelector('[role=status]').textContent, /selected/);
  assert.deepEqual(calls, []);
});

test('changing installation type discards pending clipboard feedback and resets optional help', async () => {
  let complete;
  clipboard.writeText = () => new Promise(resolve => { complete = resolve; });
  showNodeSetup('alpha', helpers);
  $('[data-summary-help] summary').click();
  await copy('summary');
  $('[data-install=compose]').click();
  complete();
  await Promise.resolve();
  assert.equal($('.op-setup-status').textContent, '');
  $('[data-install=native]').click();
  assert.equal($('[data-summary-help]').open, false);
  assert.equal($('.op-command code').textContent, native);
});

test('offline and custom map notices persist and inventory stays out of shell commands', async () => {
  const node = '<em>test</em> $(hostname)';
  showNodeSetup(node, {
    ...helpers,
    nodes: () => [{ node, status: 'offline' }],
    config: () => ({ configuredNodes: [], sftpEnabled: true }),
  });
  assert.equal(overlay.querySelector('em'), null);
  assert.ok(overlay.textContent.includes(node));
  $('[data-summary-help] summary').click();
  await copy('helper');
  await copy('summary');
  $('[data-install=compose]').click();
  await copy('helper');
  await copy('summary');
  assert.deepEqual(copied, [native, summary, 'bash setup-files.sh', summary]);
  assert.match(overlay.textContent, /Bring this node online/);
  assert.match(overlay.textContent, /Preserve its entries/);
  assert.deepEqual(calls, []);
});

test('standalone owners get commands for a trusted source folder without an installed wizard', async () => {
  showNodeSetup('alpha', { ...helpers, config: () => ({ ...helpers.config(), standaloneLxc: true }) });
  assert.match(overlay.textContent, /standalone updater/);
  assert.doesNotMatch(overlay.textContent, /\/opt\/atlas\/current/);
  await copy('installed');
  assert.equal(copied.at(-1), 'bash setup.sh --host-access');
});
