import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { createTools } from '../public/tools.js';
import { chooseExplorer } from '../public/explorer-picker.js';

function pane(t, config = {}, ids = []) {
  const { window } = new JSDOM('<main class="file-root"></main><dialog></dialog>', { url: 'https://atlas.invalid/' });
  const { document, localStorage } = window;
  Object.assign(globalThis, { window, document, localStorage });
  const el = document.querySelector('main'), overlay = document.querySelector('dialog');
  overlay.close = () => { overlay.open = false; };
  const ct = { type: 'lxc', vmid: 101, name: 'automation', node: 'beta', status: 'running' };
  const vm = { ...ct, type: 'qemu', vmid: 102, name: 'service' };
  const state = { hosts: [], requests: [], setups: [], connections: [] };
  const h = {
    i: () => '', esc: String, bytes: String, empty: String, user: () => 'admin@pam',
    config: () => ({ atlasOwner: true, hostAccess: true, sudoEnabled: true,
      sftpEnabled: true, configuredNodes: [], persistWorkspace: false, ...config }),
    guests: () => [ct, vm], target: g => g, toast: msg => { state.notice = msg; },
    nodes: () => ['alpha','beta'].map(node => ({ node, status: 'online', type: 'node' })),
    setupNode: node => state.setups.push(node),
    connectNode: (node, ready) => { state.connections.push(node); state.ready = ready; },
    overlay, modal: (_, body) => { overlay.open = true; overlay.innerHTML = body; },
    request: async (path, body) => {
      state.requests.push([path, body.vmid]);
      if (path === '/api/sftp/targets') return { hosts: state.hosts, ids };
      if (path === '/api/sftp/connect') return { cwd: '/' };
      if (path === '/api/sftp/list') return { cwd: '/', entries: [] };
      throw Error('Unexpected request ' + path);
    },
  };
  const tools = createTools(h);
  tools.mount(el);
  t.after(() => { tools.destroy(); window.close(); });
  return { h, ct, vm, el, state, tools, find: selector => el.querySelector(selector) };
}

test('the owner can set up the selected host from a container and the second explorer picker', async t => {
  const { h, ct, el, tools, state, find } = pane(t);
  await tools.pick(ct);
  assert.match(find('.ex-access-guide').textContent, /LXC 101/);
  find('[data-f=setupNode]').click();
  let chosen;
  await chooseExplorer(h, [{ el, tools }], g => { chosen = g; }, 12);
  const host = [...h.overlay.querySelectorAll('.xp-row')].find(row => row.querySelector('strong').textContent === 'beta');
  assert.match(host.textContent, /Set up host access/);
  host.click();
  await tools.pick(chosen);
  find('[data-f=setupNode]').click();
  assert.deepEqual(state.setups, ['beta', 'beta']);
});

test('connecting a mapped node refreshes and opens the original container only', async t => {
  const { tools, ct, state, find } = pane(t, { configuredNodes: ['beta'] });
  await tools.pick(ct);
  find('[data-f=connectNode]').click();
  assert.deepEqual(state.connections, ['beta']);
  state.hosts = [{ node: 'beta', session: true, containers: [101] }];
  await state.ready();
  assert.deepEqual(state.requests.slice(-2), [['/api/sftp/connect', 'lxc:101'], ['/api/sftp/list', 'lxc:101']]);
  assert.ok(find('.filelist'), find('[data-part=fileError]').textContent);
});

test('a stale host login cannot replace VM guidance after a target switch', async t => {
  const { tools, ct, vm, state, find } = pane(t, { configuredNodes: ['beta'] });
  await tools.pick(ct);
  find('[data-f=connectNode]').click();
  await tools.pick(vm);
  await state.ready();
  assert.equal(tools.getTarget(), vm);
  const text = find('.ex-access-guide').textContent;
  for (const step of ['bash setup.sh --features', 'ENABLE_VM_EXPLORER', 'QEMU guest agent', 'Python 3', 'PowerShell'])
    assert.ok(text.includes(step));
  assert.ok(!find('[data-f=connectNode], [data-f=setupNode]'));
  assert.equal(state.requests.length, 1);
});

test('restricted machines stay locked and authorised direct login remains available', async t => {
  const { tools, ct, vm, find } = pane(t, { protectedIds: [101] }, [101, 102]);
  await tools.pick(ct);
  assert.match(find('.ex-access-guide').textContent, /restricted/);
  assert.ok(!find('[data-f=setupNode], [data-f=connectNode], [data-f=sftp]'));
  await tools.pick(vm);
  assert.ok(find('.filelogin form'));
});

test('a non-owner cannot configure an unmapped host', async t => {
  const { tools, ct, find } = pane(t, { atlasOwner: false });
  await tools.pick(ct);
  assert.match(find('.ex-access-guide').textContent, /Ask the Atlas owner/);
  assert.ok(!find('[data-f=setupNode], [data-f=connectNode]'));
});

test('By path remains available alongside full browser setup', async t => {
  const { tools, vm, find } = pane(t, { agentFilesEnabled: true });
  await tools.pick(vm);
  assert.ok(find('.fileagent form'));
  assert.match(find('.ex-help').textContent, /ENABLE_VM_EXPLORER/);
});

test('a mapped container protected for read-only access still opens through the authorised bridge', async t => {
  const { tools, ct, state, find } = pane(t, { configuredNodes: ['beta'], protectedIds: [101] });
  state.hosts = [{ node: 'beta', session: true, containers: [101], readOnly: [101] }];
  await tools.pick(ct);
  assert.ok(find('.filelist'));
  assert.match(find('[data-f=bridge]').textContent, /Read only/);
  assert.ok(!find('[data-f=sftp]'));
});
