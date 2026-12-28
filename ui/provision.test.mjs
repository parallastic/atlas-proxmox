import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { openProvision } from '../public/provision.js';

async function networkStep(t, type = 'lxc') {
  const { window } = new JSDOM('<dialog open></dialog>');
  t.after(() => window.close());
  const overlay = window.document.querySelector('dialog');
  const $ = (selector) => overlay.querySelector(selector);
  const submissions = [];
  const config = { powerEnabled: true };
  const host = {
    overlay,
    esc: String,
    i: () => '',
    bytes: String,
    user: () => 'owner@pam',
    currentNode: () => 'west',
    nodes: () => [{ node: 'west', status: 'online' }, { node: 'east', status: 'online' }],
    guests: () => [],
    config: () => config,
    modal(title, html) { overlay.innerHTML = html; },
    provisionComplete() {},
    async request(path, body) {
      if (path === '/api/provision/options') return {
        ...body,
        nextId: 201,
        maxcpu: 8, maxmem: 16 * 2 ** 30, mem: 2 ** 30,
        storage: [{ storage: 'local-lvm', avail: 96 * 2 ** 30 }],
        media: [{ volid: body.type === 'lxc' ? 'local:vztmpl/debian.tar.zst' : 'local:iso/debian.iso' }],
        bridges: ['vmbr0'],
      };
      if (path === '/api/addresses') return { rows: [], gateways: [], checkedAt: Date.now() };
      if (path === '/api/provision/create') {
        submissions.push(body);
        return { node: body.node, type: body.type, vmid: body.vmid, upid: 'UPID:mock' };
      }
      if (path === '/api/provision/status') return { status: 'stopped', exitstatus: 'OK' };
      assert.fail(path);
    },
  };
  function set(name, value) {
    const field = $('[name="' + name + '"]');
    assert.ok(field, name);
    field.value = value;
    field.dispatchEvent(new window.Event(field.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  }
  async function click(action) {
    const button = $('[data-pv="' + action + '"]');
    assert.ok(button && !button.disabled, action);
    button.click();
    await settle();
  }
  openProvision(host, { type });
  await settle();
  set('name', 'debian-test');
  await click('next');
  await click('next');
  assert.ok($('.pv-stage[aria-label="Network"]'));
  assert.equal($('[name="dns"]'), null);
  if (type === 'lxc') {
    set('addressMode', 'static');
    set('ip', '192.0.2.12/24');
    set('gateway', '192.0.2.1');
    set('password', 'test-only');
    set('passwordConfirm', 'test-only');
  }
  return { $, set, click, submissions, host, config };
}

test('static LXC validates a single IPv4 DNS server and reviews the edited value before submitting', async (t) => {
  const { $, set, click, submissions } = await networkStep(t);
  for (const invalid of [
    '192.0.2.256', '::1', '192.0.2.53 192.0.2.54', '192.0.2.1/24', '0.0.0.0', '127.0.0.53',
    '169.254.10.5', '224.0.0.1', '240.0.0.1', '192.0.2.12', '192.0.2.0', '192.0.2.255',
  ]) {
    set('dns', invalid);
    await click('next');
    assert.ok($('[name="dns"][aria-invalid="true"]:focus'));
    assert.match($('.pv-alert').textContent, /IPv4 DNS server/);
    assert.equal(submissions.length, 0);
  }
  set('dns', '192.0.2.53');
  await click('next');
  assert.match($('.pv-stage').textContent, /DNS server\s*192\.0\.2\.53/);
  assert.doesNotMatch($('.pv-stage').textContent, /test-only/);
  await click('back');
  assert.equal($('[name="dns"]').value, '192.0.2.53');
  set('dns', '192.0.2.54');
  await click('next');
  assert.match($('.pv-stage').textContent, /DNS server\s*192\.0\.2\.54/);
  await click('create');
  assert.equal(submissions.length, 1);
  assert.equal(submissions[0].dns, '192.0.2.54');
  assert.equal(submissions[0].gateway, '192.0.2.1');
  assert.equal(submissions[0].ip, '192.0.2.12/24');
  assert.match($('.pv-result').textContent, /LXC created/);
});

test('selecting another node clears the previous static DNS setting', async (t) => {
  const { $, set, click } = await networkStep(t);
  set('dns', '192.0.2.53');
  await click('step-0');
  set('node', 'east');
  await settle();
  await click('next');
  await click('next');
  assert.equal($('[name="addressMode"]').value, 'dhcp');
  set('addressMode', 'static');
  assert.equal($('[name="dns"]').value, '');
});

test('a late creation result cannot refresh a new sign-in with the same username', async t => {
  const { click, host, config } = await networkStep(t);
  const request = host.request;
  const pending = Promise.withResolvers();
  host.request = (path, body) => path.endsWith('/status') ? pending.promise : request(path, body);
  const completed = [];
  host.provisionComplete = (...args) => completed.push(args);
  await click('next');
  await click('create');
  host.overlay.open = false;
  const newSession = { ...config };
  host.config = () => newSession;
  pending.resolve({ status: 'stopped', exitstatus: 'OK' });
  await settle();
  assert.deepEqual(completed, []);
});

for (const [reason, permissions] of [
  ['a non-owner', { atlasOwner: false }],
  ['a protected ID', { atlasOwner: true, protectedIds: [201] }],
  ['a blocked ID', { atlasOwner: true, consoleBlockedIds: [201] }],
]) {
  test('the creation result omits file setup for ' + reason, async t => {
    const { $, click, host, config } = await networkStep(t);
    host.setupNode = () => assert.fail('Unexpected setup');
    const request = host.request;
    host.request = (path, body) => {
      if (path.endsWith('/status')) Object.assign(config, permissions);
      return request(path, body);
    };
    await click('next');
    await click('create');
    assert.match($('.pv-result').textContent, /LXC created/);
    assert.equal($('[data-pv=setup]'), null);
  });
}

for (const mode of ['blank', 'dhcp', 'disconnected', 'qemu']) {
  test('creation omits the optional DNS server for ' + mode, async (t) => {
    const { $, set, click, submissions } = await networkStep(t, mode === 'qemu' ? 'qemu' : 'lxc');
    if (mode !== 'qemu') {
      set('dns', '192.0.2.53');
      if (mode === 'blank') set('dns', '');
      if (mode === 'dhcp') set('addressMode', 'dhcp');
      if (mode === 'disconnected') set('bridge', '');
      if (mode !== 'blank') assert.equal($('[name="dns"]'), null);
    }
    await click('next');
    const review = $('.pv-stage[aria-label="Review"]').textContent;
    if (mode === 'blank') assert.match(review, /DNS server\s*Proxmox default/);
    else assert.doesNotMatch(review, /DNS server|192\.0\.2\.53/);
    await click('create');
    assert.equal(submissions.length, 1);
    assert.equal('dns' in submissions[0], false);
  });
}
