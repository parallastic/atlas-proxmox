import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { showOperations } from '../public/operations.js';
import { createInfrastructure } from '../src/infrastructure.mjs';

// Connect the shipped scope picker, review dialog and gateway in memory.
// Only the Proxmox reads and writes are simulated.
const hosts = ['west', 'east'];
const guests = hosts.flatMap((node, i) => [
  { node, type: 'lxc', vmid: 101 + i * 10, name: 'web' },
  { node, type: 'qemu', vmid: 102 + i * 10, name: 'mail' },
]);
function fixture(t, enabled) {
  const { window } = new JSDOM('<main></main><dialog></dialog>');
  t.after(() => window.close());
  const $ = q => window.document.querySelector(q);
  const overlay = $('dialog');
  overlay.close = () => { overlay.open = false; };
  const writes = [], requests = [];
  const session = { username: 'owner@pam', atlasOwner: true };
  const config = { firewallAdminEnabled: enabled, protectedIds: [] };
  const locks = new Set();
  const check = (ok, status, message) => {
    if (!ok) throw Object.assign(new Error(message || 'Invalid request'), { status });
  };
  const api = createInfrastructure({
    config, check, isActive: () => true,
    only: (body, fields) => check(Object.keys(body).every(k => fields.includes(k))),
    guestPath({ node, type, vmid }) {
      assert.ok(hosts.includes(node));
      if (type === 'node') return '/nodes/' + node;
      assert.ok(guests.some(g => g.node === node && g.vmid === vmid && g.type === type));
      return '/nodes/' + node + '/' + type + '/' + vmid;
    },
    async pve(path, account, form, method = 'GET') {
      assert.equal(account, session);
      if (method !== 'GET') return void writes.push({ path, method, form });
      if (path.endsWith('/firewall/rules')) return [];
      if (path.endsWith('/firewall/options')) return { enable: 0 };
      if (path.endsWith('/config')) return locks.has(path) ? { lock: 'backup' } : {};
      assert.fail('Unexpected read ' + path);
    },
  });
  const helpers = {
    overlay, i: () => '', esc: String, displayName: g => g.name, toast() {},
    nodes: () => hosts.map(node => ({ node })), guests: () => guests,
    user: () => session.username, config: () => ({ ...config, atlasOwner: true }),
    modal(title, html) {
      overlay.innerHTML = '<h2>' + title + '</h2>' + html;
      overlay.open = true;
    },
    async request(path, body) {
      assert.equal(path, '/api/infrastructure');
      requests.push(body);
      return api(session, body);
    },
  };
  async function mount(node) {
    await showOperations($('main'), 'firewall', { ...helpers, currentNode: () => node });
  }
  async function select(scope) {
    const picker = $('[name=scope]');
    picker.value = scope;
    assert.equal(picker.value, scope);
    picker.dispatchEvent(new window.Event('change', { bubbles: true }));
    await settle();
  }
  return { $, window, config, locks, overlay, writes, requests, mount, select };
}

for (const enabled of [false, true]) {
  test('two-node firewall shows Add rule on every scope with editing ' + (enabled ? 'on' : 'off'), async t => {
    const { $, window, overlay, mount, select, writes, requests } = fixture(t, enabled);
    t.mock.property(globalThis, 'FormData', window.FormData);
    for (const node of hosts) {
      await mount(node);
      const local = guests.filter(g => g.node === node);
      const scopes = [
        ['node', '/nodes/' + node, node],
        ['cluster', '/cluster', 'DATACENTER'],
        ...local.map(g => [String(g.vmid), '/nodes/' + node + '/' + g.type + '/' + g.vmid, String(g.vmid)]),
      ];
      assert.deepEqual(Array.from($('[name=scope]').options, o => o.value), scopes.map(([id]) => id));
      for (const [scope, path, confirmation] of scopes) {
        await select(scope);
        assert.equal(requests.at(-1).node, node);
        const add = $('[data-ix=create]');
        assert.equal(add?.textContent.trim(), 'Add rule');
        const before = requests.length;
        add.click();
        assert.ok(overlay.open);
        if (!enabled) {
          assert.match(overlay.textContent, /ENABLE_FIREWALL_ADMIN=1/);
          assert.match(overlay.textContent, /\/etc\/atlas.env/);
          assert.equal($('dialog form, [data-ix=policy]'), null);
          assert.equal(requests.length, before);
          assert.deepEqual(writes, []);
          overlay.close();
          continue;
        }
        const count = writes.length;
        $('dialog [name=proto]').value = 'tcp';
        $('dialog [name=dport]').value = '443';
        $('dialog [type=submit]').click();
        await settle();
        const field = $('dialog [name=confirmation]');
        assert.ok(field && $('dialog [type=submit]').disabled);
        assert.equal(writes.length, count);
        field.value = 'APPLY ' + confirmation;
        field.dispatchEvent(new window.Event('input', { bubbles: true }));
        $('dialog [type=submit]').click();
        await settle();
        assert.equal(overlay.open, false);
        assert.equal(writes.length, count + 1);
        assert.deepEqual(writes.at(-1), {
          method: 'POST', path: path + '/firewall/rules',
          form: { enable: 0, type: 'in', action: 'ACCEPT', proto: 'tcp', dport: '443' },
        });
      }
    }
  });
}

test('a protected or busy guest explains the restriction without suggesting a configuration override', async t => {
  const { $, mount, select, locks, config, overlay, writes } = fixture(t, true);
  config.protectedIds = [111];
  locks.add('/nodes/east/qemu/112/config');
  await mount('east');
  for (const [id, reason] of [['111', /protects/], ['112', /locked/]]) {
    await select(id);
    $('[data-ix=create]').click();
    assert.match(overlay.textContent, reason);
    assert.doesNotMatch(overlay.textContent, /ENABLE_FIREWALL_ADMIN/);
    assert.equal($('dialog form, [data-ix=policy]'), null);
    overlay.close();
  }
  assert.deepEqual(writes, []);
});
