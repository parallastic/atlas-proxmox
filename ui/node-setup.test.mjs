import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { icon } from '../public/icons.js';
import { copyToConsole } from '../public/access.js';
import { dismissContext, installContext } from '../public/context.js';
import { connectHost, showHostSignIn, showNodeSetup, showOperations } from '../public/operations.js';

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
  assert.match(overlay.textContent, /Refresh containers on alpha/);
  await copy('helper');
  await copy('summary');
  assert.deepEqual(copied.slice(-2), ['bash setup-node.sh', summary]);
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

function personalSignIn(overrides = {}) {
  const config = {
    ...helpers.config(), configuredNodes: ['alpha', 'beta'], hostSignInEnabled: true,
    automaticNodes: ['alpha'], primarySignInNode: 'alpha', ...overrides,
  };
  return {
    ...helpers,
    config: () => config,
    hostConnected: node => calls.push(['connected', node]),
    request: async (path, body) => {
      calls.push([path, body]);
      if (path === '/api/host-session') return { connected: body.password === 'correct' };
      assert.equal(path, '/api/host-sign-in');
      return { automaticNodes: body.enabled ? ['alpha', 'beta'] : ['alpha'] };
    },
  };
}

function submitPassword(password) {
  $('.op-host [type=password]').value = password;
  return $('.op-host form').onsubmit({ preventDefault() {} });
}

test('a PAM operator can use a manual session first and opt in or out from the connected host', async () => {
  owner = false;
  const h = personalSignIn();
  await connectHost('beta', h);
  assert.equal($('[name=automatic]').checked, false);
  assert.match(overlay.textContent, /same PAM username and password/);
  assert.match(overlay.textContent, /verifies each SSH host key/);
  assert.match(overlay.textContent, /never saves your password/);
  await submitPassword('correct');
  assert.deepEqual(calls.map(([route]) => route), ['/api/host-session', '/api/host-session', 'connected']);
  assert.match(overlay.textContent, /Connected as operator on beta/);
  await $('[data-toggle-sign-in]').onclick();
  assert.deepEqual(calls.at(-1), ['/api/host-sign-in', { node: 'beta', enabled: true }]);
  assert.match(overlay.textContent, /Automatic sign-in is on/);
  await $('[data-toggle-sign-in]').onclick();
  assert.deepEqual(calls.at(-1), ['/api/host-sign-in', { node: 'beta', enabled: false }]);
  assert.deepEqual(h.config().automaticNodes, ['alpha']);
  assert.equal($('[data-manage-files]'), null);
});

test('the host form enrolls only after connection and waits for approval before resuming work', async () => {
  const h = personalSignIn();
  let resumed = false;
  await connectHost('beta', h, () => {
    assert.deepEqual(h.config().automaticNodes, ['alpha', 'beta']);
    resumed = true;
  });
  $('[name=automatic]').click();
  await submitPassword('wrong');
  assert.equal(resumed, false);
  assert.equal(calls.length, 2);
  assert.equal($('[name=automatic]').disabled, false);
  const pending = submitPassword('correct');
  assert.equal($('.op-host [type=password]').value, '');
  assert.equal($('[name=automatic]').disabled, true);
  await pending;
  assert.deepEqual(calls.slice(-2), [['connected', 'beta'], ['/api/host-sign-in', { node: 'beta', enabled: true }]]);
  assert.equal(resumed, true);
  assert.equal(overlay.open, false);
});

test('a failed automatic attempt offers manual sign-in and keeps remote text inert', async () => {
  const h = personalSignIn({ automaticNodes: ['alpha', 'beta'] });
  const request = h.request;
  h.request = async (path, body) => !body.password
    ? { connected: false, failure: '<em>Check the password.</em>' } : request(path, body);
  await connectHost('beta', h);
  assert.match(overlay.textContent, /Check the password.*connect manually/);
  assert.equal(overlay.querySelector('em, [name=automatic]'), null);
  await submitPassword('correct');
  assert.match(overlay.textContent, /Connected as root on beta/);
  assert.equal(calls.length, 2);
});

test('an offline saved node can be removed without connecting while the primary stays managed by setup', async () => {
  const h = personalSignIn({ automaticNodes: ['alpha', 'beta'] });
  h.nodes = () => [nodes[0]];
  showHostSignIn(h);
  assert.equal($('.op-sign-ins [data-node=alpha] button'), null);
  const disable = $('.op-sign-ins [data-node=beta] [data-disable-sign-in]');
  await $('.op-sign-ins').onclick({ target: disable });
  assert.deepEqual(calls, [['/api/host-sign-in', { node: 'beta', enabled: false }]]);
  assert.match($('.op-sign-ins [data-node=beta]').textContent, /Manual/);
  await connectHost('alpha', h);
  assert.equal($('[name=automatic]'), null);
  await submitPassword('correct');
  assert.equal($('[data-toggle-sign-in]'), null);
  assert.match(overlay.textContent, /managed by setup/);
});

test('a preference error allows the requested work to continue with the current connection', async () => {
  const h = personalSignIn(), request = h.request;
  h.request = (path, body) => {
    if (path === '/api/host-sign-in') throw Error('Permission denied.');
    return request(path, body);
  };
  let resumed = false;
  await connectHost('beta', h, () => { resumed = true; });
  $('[name=automatic]').click();
  await submitPassword('correct');
  assert.match($('.op-host [role=alert]').textContent, /Permission denied/);
  assert.equal(resumed, false);
  $('[data-continue]').click();
  assert.equal(resumed, true);
  assert.deepEqual(h.config().automaticNodes, ['alpha']);
});

test('leaving the prompt before host verification prevents enrollment and stale callbacks', async () => {
  const h = personalSignIn();
  await connectHost('beta', h, () => assert.fail('stale callback'));
  $('[name=automatic]').click();
  const pending = submitPassword('correct');
  showHostSignIn(h);
  await pending;
  assert.ok($('.op-sign-ins'));
  assert.equal(calls.some(([route]) => route === '/api/host-sign-in'), false);
});

test('manual connections remain available when the sign-in preference is unsupported', async () => {
  const h = personalSignIn({ hostSignInEnabled: false });
  showHostSignIn(h);
  assert.equal(overlay.open, false);
  await connectHost('beta', h);
  assert.equal($('[name=automatic], [data-action=hostSignIn]'), null);
  assert.match(overlay.textContent, /Automatic sign-in is unavailable/);
  await submitPassword('correct');
  assert.match(overlay.textContent, /Connected as root on beta/);
  assert.equal($('[data-toggle-sign-in]'), null);
  assert.equal(calls.some(([route]) => route === '/api/host-sign-in'), false);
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
