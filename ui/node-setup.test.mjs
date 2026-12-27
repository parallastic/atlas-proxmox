import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { icon } from '../public/icons.js';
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

test('first native mapping can target a different API node and Compose explains the primary-first flow', async () => {
  await cluster();
  assert.equal(all('[data-setup-node]').length, 2);
  $('[data-setup-node=beta]').click();
  assert.match(overlay.querySelector('h2').textContent, /beta/);
  assert.match(overlay.textContent, /replace the suggested address/);
  assert.match(overlay.textContent, /SSH key on your PC/);
  assert.match(overlay.textContent, /bash setup-node.sh --native/);
  assert.equal(overlay.querySelector('input,textarea,form'), null);
  await copy('helper');
  await copy('summary');
  $('[data-install=compose]').click();
  assert.match(overlay.textContent, /primary host in PVE_URL/);
  assert.doesNotMatch(overlay.textContent, /--native/);
  await copy('helper');
  await copy('summary');
  assert.deepEqual(copied, ['bash setup-files.sh --native', summary, 'bash setup-files.sh', summary]);
  assert.deepEqual(calls, [['/api/operations', { view: 'cluster', node: 'alpha' }]]);
});

test('manual host mappings remain connectable while additional hosts get their own setup command', async () => {
  configuredNodes = ['alpha'];
  await cluster();
  assert.ok($('[data-node-card=alpha] [data-action=hostSession]:enabled'));
  assert.equal($('[data-setup-node=alpha]'), null);
  context('beta').click();
  assert.match(overlay.querySelector('h2').textContent, /beta/);
  assert.match(overlay.textContent, /Cluster → beta → Host access/);
  await copy('helper');
  $('[data-install=compose]').click();
  await copy('helper');
  assert.deepEqual(copied, ['bash setup-node.sh --native', 'bash setup-node.sh']);
  assert.equal(calls.length, 1);
  overlay.close();
  context('alpha').click();
  await Promise.resolve();
  assert.deepEqual(calls.at(-1), ['/api/host-session', { node: 'alpha', password: undefined }]);
  assert.match(overlay.textContent, /Connected as root on alpha/);
});

test('only an owner can open guidance for a detected unmapped node', async () => {
  configuredNodes = ['alpha'];
  showNodeSetup('alpha', helpers);
  showNodeSetup('outside', helpers);
  assert.ok(!overlay.open);
  owner = false;
  await cluster();
  assert.ok($('[data-node-card=alpha] [data-action=hostSession]'));
  assert.equal($('[data-setup-node]'), null);
  assert.equal(context('beta'), undefined);
  showNodeSetup('beta', helpers);
  assert.ok(!overlay.open);
});

test('denied clipboard access selects the literal read-only summary without running it', async () => {
  clipboard.writeText = async () => {
    throw Error('Clipboard unavailable');
  };
  showNodeSetup('beta', helpers);
  await copy('summary');
  assert.equal(window.getSelection().toString(), summary);
  assert.match(overlay.querySelector('[role=status]').textContent, /selected/);
  assert.deepEqual(calls, []);
});
