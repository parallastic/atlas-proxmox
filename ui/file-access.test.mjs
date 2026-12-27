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
    setupNode: (node, vmid) => { state.setups.push(node); state.setupId = vmid; },
    connectNode: (node, ready) => { state.connections.push(node); state.ready = ready; },
    overlay, modal: (_, body) => { overlay.open = true; overlay.innerHTML = body; },
    request: async (path, body) => {
      state.requests.push([path, body.vmid]);
      if (path === '/api/sftp/targets') return { hosts: state.hosts, ids };
      if (path === '/api/sftp/connect') return { cwd: state.home || '/' };
      if (path === '/api/sftp/list') {
        (state.folders ??= []).push(body.path);
        if (body.path === '/missing') throw Error('Folder unavailable.');
        return { cwd: body.path, entries: [] };
      }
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
  assert.ok(find('[data-f=setupNode]'));
  find('[data-f=connectNode]').click();
  assert.deepEqual(state.connections, ['beta']);
  state.hosts = [{ node: 'beta', session: true, containers: [101] }];
  await state.ready();
  assert.deepEqual(state.requests.slice(-2), [['/api/sftp/connect', 'lxc:101'], ['/api/sftp/list', 'lxc:101']]);
  assert.ok(find('.filelist'), find('[data-part=fileError]').textContent);
});

test('an owner can set up a missing LXC on an already connected node without reconnecting', async t => {
  const { tools, ct, state, find } = pane(t, { configuredNodes: ['beta'] });
  state.hosts = [{ node: 'beta', session: true, containers: [104] }];
  await tools.pick(ct);
  assert.match(find('.ex-access-guide').textContent, /Check container access on beta/);
  assert.equal(find('[data-f=connectNode]'), null);
  assert.equal(find('[data-f=setupNode]').textContent, 'Set up file access');
  find('[data-f=setupNode]').click();
  assert.deepEqual(state.setups, ['beta']);
  assert.equal(state.setupId, 101);
  assert.deepEqual(state.connections, []);
  assert.deepEqual(state.requests, [['/api/sftp/targets', undefined]]);
});

test('owners can open read-only setup help for an unmapped Atlas LXC, even when protected', async t => {
  const { tools, ct, state, find } = pane(t, {
    configuredNodes: ['beta'], protectedIds: [101], atlasServiceIds: [101],
  });
  state.hosts = [{ node: 'beta', session: true, containers: [] }];
  const target = (await tools.explorerTargets()).find(({ g }) => g === ct);
  assert.equal(target.guide, true);
  assert.equal(target.score, 1);
  await tools.pick(ct);
  assert.match(find('.ex-access-guide').textContent, /LXC 101 runs Atlas.*Only Atlas owners.*read-only/);
  assert.equal(find('[data-f=sftp], [data-f=bridge]'), null);
  find('[data-f=setupNode]').click();
  assert.deepEqual(state.setups, ['beta']);
  assert.deepEqual(state.connections, []);
});

test('non-owners cannot set up a missing container on a connected node', async t => {
  const { tools, ct, state, find } = pane(t, {
    configuredNodes: ['beta'], atlasOwner: false, atlasServiceIds: [101],
  });
  state.hosts = [{ node: 'beta', session: true, containers: [] }];
  await tools.pick(ct);
  assert.doesNotMatch(find('.ex-access-guide').textContent, /runs Atlas/);
  assert.equal(find('[data-f=setupNode]'), null);
});

test('an owner without sudo sees setup guidance without gaining file privileges', async t => {
  const { tools, ct, state, find } = pane(t, { configuredNodes: ['beta'], sudoEnabled: false });
  await tools.pick(ct);
  assert.match(find('.ex-access-guide').textContent, /sudo helper/);
  assert.equal(find('[data-f=sftp], [data-f=bridge]'), null);
  find('[data-f=setupNode]').click();
  assert.deepEqual(state.setups, ['beta']);
  assert.equal(state.setupId, 101);
});

test('a blocked Atlas LXC stays restricted for the owner', async t => {
  const { tools, ct, find } = pane(t, { atlasServiceIds: [101], consoleBlockedIds: [101] });
  await tools.pick(ct);
  assert.match(find('.ex-access-guide').textContent, /restricted/);
  assert.equal(find('[data-f=setupNode], [data-f=connectNode], [data-f=sftp]'), null);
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

test('the console folder button follows a current directory on first connection and on an open panel', async t => {
  const { tools, ct, state, find } = pane(t, { configuredNodes: ['beta'] });
  state.hosts = [{ node: 'beta', session: true, containers: [101] }];
  state.home = '/root';
  await tools.pick(ct, [], '/etc/atlas projects');
  assert.match(find('.ex-places [data-folder="/root"]')?.textContent || '', /Home/);
  await tools.pick(ct, [], '/var/log');
  assert.deepEqual(state.folders, ['/etc/atlas projects', '/var/log']);
  assert.equal(find('[data-part=browse] input').value, '/var/log');
  await tools.pick(ct, [], '/some/../elsewhere');
  assert.equal(state.folders.length, 2);
  assert.equal(state.requests.filter(([url]) => url.endsWith('/connect')).length, 1);
  assert.ok(state.requests.every(([url]) => /\/(targets|connect|list)$/.test(url)));
});

test('the requested terminal directory survives manual connect and a missing path falls back to home', async t => {
  const { tools, ct, state, find } = pane(t, { configuredNodes: ['beta'] });
  await tools.pick(ct, [], '/missing');
  find('[data-f=connectNode]').click();
  state.hosts = [{ node: 'beta', session: true, containers: [101] }];
  await state.ready();
  assert.deepEqual(state.folders, ['/missing', '/']);
  assert.match(find('[data-part=fileError]').textContent, /Folder unavailable/);
  assert.ok(find('.filelist'));
});

test('a saved directory hint never reaches a different target', async t => {
  const { tools, ct, state, find, vm } = pane(t, { configuredNodes: ['beta'] });
  state.hosts = [{ node: 'beta', session: true, containers: [101] }];
  await tools.pick(vm, [], '/service/data');
  await tools.pick(ct);
  assert.deepEqual(state.folders, ['/']);
  assert.ok(find('.filelist'));
});
