import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { showServices } from '../public/services.js';

const { window } = new JSDOM('<main></main>');
const { document } = window;
Object.assign(globalThis, { document, window });
const main = document.querySelector('main');
const find = selector => main.querySelector(selector);
const button = op => find('[data-sv="' + op + '"]');
const problem = (message, status, code) => Object.assign(Error(message), { status, code });
const guest = vmid => ({ node: 'alpha', type: 'lxc', vmid, name: 'demo-' + vmid, status: 'running' });
const ok = { status: 'ok', services: [{ name: 'app.service', state: 'running' }] };
const esc = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
beforeEach(() => main.replaceChildren());
after(() => window.close());

function fixture() {
  const f = {
    node: 'alpha', user: 'root@pam', guests: [guest(101)], calls: [], setup: [], connects: [], console: [],
    config: { configuredNodes: ['alpha'], atlasOwner: true, hostAccess: true, sudoEnabled: true },
    status: () => true,
    services: () => ok,
    addresses: () => ({ rows: [] }),
  };
  f.helpers = {
    i: () => '', esc, user: () => f.user, config: () => f.config, currentNode: () => f.node, guests: () => f.guests,
    canMachine: () => true, machineRestriction: () => f.denied,
    copyToConsole: (g, cmd) => f.console.push([g, cmd]),
    setupNode: (...args) => f.setup.push(args),
    connectNode: (node, ready) => { f.connects.push(node); f.ready = ready; },
    isNodeConnected: async node => { f.calls.push(['host', node]); return f.status(); },
    async request(path, { node, vmid }) {
      if (path === '/api/addresses') return f.addresses();
      assert.equal(path, '/api/services');
      f.calls.push(['services', node, vmid]);
      return f.services(vmid);
    },
  };
  f.show = focus => showServices(main, f.helpers, focus);
  return f;
}

test('an unconfigured node offers setup to owners only, without repeated connection probes', async () => {
  const f = fixture();
  f.config.configuredNodes = [];
  await f.show();
  button('setup').click();
  assert.deepEqual(f.setup, [['alpha']]);
  assert.equal(button('connect'), null);
  f.user = 'operator@pam';
  f.config.atlasOwner = false;
  await f.show();
  assert.equal(button('setup'), null);
  assert.match(find('.sv-note').textContent, /Ask an Atlas owner/);
  assert.deepEqual(f.calls, []);
});

test('host errors show the server reason safely and retry only when asked after a permission denial', async () => {
  const f = fixture();
  f.status = () => { throw problem('Sys.Console required on <img src=x>.', 403); };
  await f.show(101);
  assert.match(find('.sv-note').textContent, /Sys\.Console required/);
  assert.match(find('.sv-message').textContent, /Sys\.Console required/);
  assert.equal(find('img'), null);
  assert.equal(button('connect'), null);
  assert.equal(button('setup'), null);
  assert.deepEqual(f.calls, [['host', 'alpha']]);
  f.status = () => true;
  button('retry').click();
  await f.show();
  assert.deepEqual(f.calls.at(-1), ['services', 'alpha', 101]);
  assert.equal(find('.sv-warning'), null);
  assert.equal(find('.sv-unit code').textContent, 'app.service');
});

test('stale mapping offers setup and a transient host check retries just once', async () => {
  const f = fixture();
  f.status = () => { throw problem('Server unavailable.', 503); };
  await f.show();
  assert.equal(f.calls.length, 2);
  assert.match(find('.sv-note').textContent, /Server unavailable/);
  f.status = () => { throw problem('Host map changed.', 403, 'HOST_NOT_MAPPED'); };
  button('retry').click();
  await f.show();
  button('setup').click();
  assert.deepEqual(f.setup, [['alpha']]);
  assert.equal(f.calls.length, 3);
});

test('host reconnection starts a new scan without waiting for old addresses, and ignores stale IPs', async () => {
  const f = fixture();
  const old = Promise.withResolvers();
  const rows = address => ({ rows: [{ ...guest(101), address }] });
  f.status = () => false;
  f.addresses = () => old.promise;
  const initial = f.show();
  await turn();
  button('connect').click();
  assert.deepEqual(f.connects, ['alpha']);
  f.status = () => true;
  f.addresses = () => rows('192.0.2.33');
  f.ready();
  await f.show();
  assert.equal(find('.sv-total').textContent, '1 running');
  old.resolve(rows('192.0.2.20'));
  await initial;
  assert.equal(find('.sv-ip').dataset.ip, '192.0.2.33');
});

test('a container mapping repair targets the right LXC and no setup is offered for a read-only or denied guest', async () => {
  const f = fixture();
  f.guests.push(guest(102), guest(103));
  f.services = id => {
    if (id === 103) throw problem('Missing VM.Console.', 403);
    return id === 101 ? { status: 'unavailable', reason: 'Missing LXC mapping.', access: 'setup' }
      : { status: 'unavailable', reason: 'Atlas only allows read-only file access.' };
  };
  await f.show();
  button('all').click();
  assert.match(main.textContent, /Missing LXC mapping/);
  assert.match(main.textContent, /read-only file access/);
  assert.match(main.textContent, /Missing VM.Console/);
  assert.equal(main.querySelectorAll('[data-sv=setup]').length, 1);
  button('setup').click();
  assert.deepEqual(f.setup, [['alpha', 101]]);
  assert.equal(button('connect'), null);
  assert.equal(button('systemd'), null);
});

test('unsupported service checks can open only an authorized LXC console with a fixed read-only command', async () => {
  const f = fixture();
  f.services = () => ({ status: 'unsupported', reason: 'Check systemd.' });
  await f.show(101);
  button('systemd').click();
  assert.deepEqual(f.console, [[f.guests[0], 'systemctl list-units --state=running --type=service --no-pager']]);
  assert.equal(find('.sv-command code').textContent, f.console[0][1]);
  f.denied = 'Console disabled.';
  button('systemd').click();
  assert.equal(f.console.length, 1);
  button('refresh').click();
  await f.show();
  assert.equal(button('systemd'), null);
});

test('a delayed connection callback cannot send a service scan to a different node', async () => {
  const f = fixture();
  f.services = () => ({ status: 'unavailable', reason: 'Host connection ended.', access: 'connect' });
  await f.show(101);
  button('connect').click();
  f.node = 'beta';
  f.ready();
  await turn();
  assert.deepEqual(f.calls, [['host', 'alpha'], ['services', 'alpha', 101]]);
});

test('a reconnect while another LXC is loading schedules one fresh scan when the queue drains', async () => {
  const f = fixture();
  f.guests.push(guest(102));
  const late = Promise.withResolvers();
  f.services = id => id === 102 ? late.promise : { status: 'unavailable', reason: 'Reconnect.', access: 'connect' };
  const before = f.show(101);
  await turn();
  button('connect').click();
  f.services = () => ok;
  f.ready();
  late.resolve(ok);
  await before;
  assert.deepEqual(f.calls.filter(c => c[0] === 'host'), [['host', 'alpha'], ['host', 'alpha']]);
  assert.equal(button('connect'), null);
  assert.equal(find('.sv-unit code').textContent, 'app.service');
});

test('failed address discovery explains the failure independently of a successful service scan', async () => {
  const f = fixture();
  f.addresses = () => { throw problem('Inventory timeout on <b>alpha</b>.', 504); };
  await f.show(101);
  assert.match(find('.sv-address-status').textContent, /Inventory timeout/);
  assert.equal(find('.sv-address-status b'), null);
  assert.equal(find('.sv-unit code').textContent, 'app.service');
});
