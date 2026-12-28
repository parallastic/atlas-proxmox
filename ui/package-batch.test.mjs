import assert from 'node:assert/strict';
import { test, after, afterEach } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<main></main>', { url: 'https://atlas.invalid/', pretendToBeVisual: true });
const { document, Event } = window;
Object.assign(globalThis, { window, document, requestAnimationFrame: window.requestAnimationFrame.bind(window),
  cancelAnimationFrame: window.cancelAnimationFrame.bind(window) });
window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
window.HTMLDialogElement.prototype.close = function () { this.open = false; };
const { mountUpdates } = await import('../public/updates-ui.js');
const { flushSync } = await import('../public/react.js');
const errors = [];
window.addEventListener('error', e => errors.push(e.error || e.message));
const find = selector => document.querySelector(selector);
const all = selector => [...document.querySelectorAll(selector)];
const control = key => find('[data-batch="' + key + '"]');
const target = key => find('[data-target="' + key + '"]');
function changeScope(value) {
  const scope = find('dialog select');
  scope.value = value;
  assert.equal(scope.value, value, 'Unavailable scope ' + value);
  flushSync(() => scope.dispatchEvent(new Event('change', { bubbles: true })));
}
const selected = () => all('[data-target]:checked').map(el => el.dataset.target);
const settle = async () => { await turn(); await turn(); };
async function click(el) {
  const b = typeof el === 'string' ? control(el) : el;
  assert.ok(b && !b.disabled && !b.hidden, 'Unavailable control ' + el);
  flushSync(() => b.click());
  await settle();
}
const host = node => ({ key: 'node:' + node, type: 'node', name: node, node });
const machine = (node, vmid) => ({ key: 'lxc:' + vmid, vmid, node, type: 'lxc', name: 'app-' + vmid });
const inventory = [host('alpha'), machine('alpha', 101), { ...machine('alpha', 102), reason: 'Protected machine' },
  host('beta'), machine('beta', 201), { ...machine('beta', 202), type: 'qemu', key: 'qemu:202', reason: 'Open the VM console.' }];
const makeJob = (items, state = 'running') => ({
  id: 'job', mode: 'upgrade', state,
  targets: items.map((t, i) => ({ ...t, state: state === 'finished' ? 'succeeded' : i ? 'queued' : 'running' })),
});
const failedRefresh = log => ({
  state: 'failed', phase: 'refresh', exitCode: 100, log,
  message: 'APT refresh failed. Review the output before retrying.',
});
let view;
afterEach(() => {
  view?.unmount();
  view = undefined;
  assert.ok(!find('dialog'), 'Unexpected open package dialog');
  assert.deepEqual(errors.splice(0), []);
});
after(() => window.close());

async function fixture(user = 'root@pam', config = { packageBatchEnabled: true }) {
  const f = { user, config, inventory, calls: [], job: {}, invalidations: [], shells: [], scans: [] };
  const model = {
    node: 'alpha', active: () => true, owner: true, mapped: false, machines: [host('alpha')],
    label: t => t.name, invalidateReports: job => f.invalidations.push(job.id), results: () => null,
    scan: indices => { f.scans.push(indices); },
    openPackageShell: t => f.shells.push([t.key]), openAllPackageShells: rows => f.shells.push(rows.map(t => t.key)),
    helpers: {
      user: () => f.user, config: () => f.config,
      async request(path, body) {
        const action = path.slice('/api/updates/'.length);
        f.calls.push([action, body]);
        if (action === 'plan') return f.plan ? f.plan() : { review: 'review', targets: f.inventory };
        if (action === 'status') return f.job;
        if (action === 'stop') return f.job = { ...f.job, state: 'stopping' };
        assert.equal(action, 'start');
        f.job = { ...makeJob(f.inventory.filter(t => body.targets.includes(t.key))), mode: body.mode };
        if (f.start) return f.start();
        return f.job;
      },
    },
  };
  f.model = model;
  f.open = async () => {
    view?.unmount();
    view = mountUpdates(find('main'), model);
    await settle();
  };
  await f.open();
  return f;
}

const refreshLists = () => find('[data-hr=refreshLists]');
async function staleLists(overrides = {}) {
  const f = await fixture();
  const checked = Math.floor(Date.now() / 1000);
  const report = {
    checked, metadata: checked - 74 * 3600, metadataBasis: 'index', metadataState: 'stale',
    refreshed: null, verified: false, partial: true, incomplete: false, issues: [],
    packages: [], packageCount: 0, inventory: [['example:amd64', '1.0']], installedCount: 1,
    ...overrides,
  };
  f.model.mapped = undefined;
  f.model.machines = inventory.slice(0, 2);
  f.model.results = g => g.vmid === 101 ? report : undefined;
  f.calls.length = 0;
  await f.open();
  await click(find('[data-check-id="101"]'));
  return f;
}

test('old lists alone show their age and a cancellable refresh for just this LXC', async () => {
  const f = await staleLists();
  const info = find('.hr-info');
  assert.match(info.textContent, /74 hours/);
  assert.doesNotMatch(info.textContent, /Needs verification|Update status uncertain/);
  assert.equal(info.querySelector('.hr-why'), null);
  await click(refreshLists());
  assert.match(find('dialog').textContent, /app-101/);
  assert.match(find('dialog').textContent, /No packages will be installed/);
  assert.doesNotMatch(find('dialog').textContent, /app-201|Install upgrades/);
  assert.equal(find('dialog input[type=radio]'), null);
  assert.ok(control('start'));
  await click('back');
  assert.ok(!find('dialog'), 'Unexpected open package dialog');
  assert.deepEqual(f.calls, [['status', {}], ['plan', {}]]);
  assert.deepEqual(f.scans, []);
});

test('confirmed list refresh never upgrades and automatically checks only the refreshed LXC', async () => {
  const f = await staleLists();
  await click(refreshLists());
  await click('start');
  assert.deepEqual(f.calls.filter(([op]) => op === 'start'), [
    ['start', { review: 'review', mode: 'refresh', targets: ['lxc:101'], confirm: true }],
  ]);
  assert.deepEqual(f.scans, []);
  f.job = { ...makeJob([inventory[1]], 'finished'), mode: 'refresh' };
  // The request callback can run before React commits the dialog close.
  // Wait for both observations and bound failures without dumping a DOM tree.
  for (let attempts = 0; (!f.scans.length || find('dialog')) && attempts < 60; attempts++)
    await new Promise(resolve => setTimeout(resolve, 60));
  assert.deepEqual(f.invalidations, ['job']);
  assert.deepEqual(f.scans, [[1]]);
  assert.ok(!find('dialog'), 'Unexpected open package dialog');
});

test('a failed list refresh keeps its error in view without scheduling another check', async () => {
  const f = await staleLists();
  f.start = () => {
    f.job.state = 'finished';
    Object.assign(f.job.targets[0], { state: 'failed', exitCode: 100, log: 'APT could not contact the mirror.' });
    return f.job;
  };
  await click(refreshLists());
  await click('start');
  assert.match(find('dialog pre').textContent, /could not contact the mirror/);
  assert.deepEqual(f.scans, []);
});

test('refresh guidance stays with the failing machine across grid, focus and shell views', async () => {
  const f = await fixture();
  f.job = makeJob([machine('alpha', 101), machine('beta', 201), host('alpha')], 'finished');
  const keyLog = 'Hit:1 [source] bookworm InRelease\nErr:4 [source] stable InRelease\n' +
    '  The following signatures couldn’t be verified because the public key is not available: NO_PUBKEY 0123456789ABCDEF\n' +
    'W: GPG error: [source] stable InRelease NO_PUBKEY 0123456789ABCDEF <img src=x>';
  Object.assign(f.job.targets[0], failedRefresh(keyLog));
  Object.assign(f.job.targets[1], failedRefresh('Err:2 [source] oracular-updates Release\n  404  Not Found\n' +
    "E: The repository '[source] oracular-security Release' no longer has a Release file."));
  Object.assign(f.job.targets[2], failedRefresh('Hit:1 [source] oracular InRelease\n' +
    "E: The repository '[source] stable Release' does not have a Release file."));
  await f.open();
  await click('output');
  const [key, oracular, other] = all('.ub-note').map(el => el.textContent);
  assert.match(key, /Missing signing key 0123456789ABCDEF.*repository.*fingerprint.*vendor/);
  assert.doesNotMatch(key, /Oracular|img|\[source\]/);
  assert.equal(find('dialog img'), null);
  assert.equal(find('dialog pre').textContent, keyLog);
  assert.match(oracular, /Ubuntu 24\.10.*Oracular.*end of life.*back up.*supported LTS/);
  assert.match(other, /Release file.*repository URL.*suite.*os-release/);
  assert.doesNotMatch(other, /Oracular|01234567/);
  await click(all('[data-batch=focus]')[1]);
  assert.equal(find('.ub-note').textContent, oracular);
  await click('shell');
  assert.deepEqual(f.shells, [['lxc:201']]);
  assert.deepEqual(f.calls.map(([op]) => op), ['status', 'status']);
});

test('only failed refreshes with matching diagnostics replace the original message', async () => {
  const f = await fixture();
  const cases = [
    [failedRefresh('Err:1 [source] oracular Release\n  404  Not Found [IP: 192.0.2.1 80]'), /Oracular/],
    [failedRefresh("E: The repository '[source] oracular-security Release' no longer has a Release file."), /Oracular/],
    [failedRefresh("Temporary failure resolving 'mirror.invalid'"), /DNS/],
    [failedRefresh('E: Could not get lock /var/lib/apt/lists/lock. It is held by process 42'), /Wait.*lock files/],
    [failedRefresh('Err:4 [source] stable InRelease\n  404 Not Found\nTemporary failure resolving mirror.invalid'), /DNS/],
    [failedRefresh('Missing key 0123456789abcdef0123456789abcdef01234567, which is needed to verify signature'), /Missing signing key 0123456789ABCDEF/],
    [failedRefresh('NO_PUBKEY invalid\nE: Failed to fetch [source] 404 Not Found'), /Review the output/],
    [{ ...failedRefresh('NO_PUBKEY 0123456789ABCDEF'), phase: 'upgrade', message: 'Upgrade failed.' }, /^Upgrade failed\.$/],
    [{ ...failedRefresh('Could not resolve'), state: 'unknown', message: 'Check this machine.' }, /^Check this machine\.$/],
  ];
  f.job = makeJob(cases.map((_, i) => machine('alpha', 101 + i)), 'finished');
  cases.forEach(([report], i) => Object.assign(f.job.targets[i], report));
  await f.open();
  await click('output');
  await click('layout');
  const notes = all('.ub-note');
  cases.forEach(([, pattern], i) => assert.match(notes[i].textContent, pattern));
});

test('a changed or protected LXC cannot be refreshed from its previous report', async () => {
  for (const change of [{ node: 'beta' }, { name: 'replacement' }, { reason: 'Protected machine' }]) {
    const f = await staleLists();
    f.inventory = inventory.map(t => t.vmid === 101 ? { ...t, ...change } : t);
    await click(refreshLists());
    assert.match(find('dialog').textContent, change.reason ? /Protected machine/ : /machine changed/i);
    assert.ok(!control('start') || control('start').disabled);
    assert.deepEqual(f.calls, [['status', {}], ['plan', {}]]);
  }
});

test('a successful refresh supersedes unchanged package timestamps but preserves real errors', async () => {
  const fresh = { refreshed: Math.floor(Date.now() / 1000) - 30, metadataState: 'fresh',
    verified: true, partial: false };
  await staleLists(fresh);
  assert.doesNotMatch(find('.hr-info').textContent, /74 hours|Needs verification|Update status uncertain/);
  assert.equal(find('.hr-info .hr-why'), null);
  const issue = 'A repository release has expired.';
  await staleLists({ ...fresh, verified: false, partial: true, incomplete: true, issues: [issue] });
  assert.ok(find('.hr-info .hr-why').textContent.includes(issue));
  await staleLists({ incomplete: true, issues: [issue] });
  assert.ok(find('.hr-info .hr-why').textContent.includes(issue));
});

test('connect a missing host in the chooser and keep the original selection and mode', async () => {
  const f = await fixture();
  f.inventory = inventory.map(t => t.node === 'beta'
    ? { ...t, reason: 'Connect first', access: t.type === 'node' ? 'connect' : undefined } : t);
  f.model.helpers.connectNode = (name, ready) => {
    assert.equal(name, 'beta');
    f.inventory = inventory;
    ready();
  };
  await click('open');
  changeScope(':all');
  await click(find('input[value="refresh"]'));
  await click(target('node:alpha'));
  await click('access');
  assert.ok(find('input[value="refresh"]').checked);
  assert.deepEqual(selected(), ['node:alpha', 'lxc:101']);
  assert.ok(!target('lxc:201').disabled);
  assert.deepEqual(f.calls.map(([op]) => op), ['status', 'plan', 'plan']);
});

test('review spans nodes, excludes disabled machines and requires explicit host selection and final confirmation', async () => {
  const f = await fixture();
  assert.ok(find('[data-access=setup]'), 'a missing host on the current page must not hide other nodes');
  await click('open');
  changeScope(':all');
  assert.deepEqual(selected(), ['lxc:101', 'lxc:201']);
  assert.ok(target('lxc:102').disabled && target('qemu:202').disabled);
  assert.match(find('dialog').textContent, /Protected machine/);
  await click('containers');
  assert.ok(control('review').disabled);
  await click('containers');
  await click(target('node:alpha'));
  await click('review');
  assert.match(find('dialog').textContent, /3 machines across 2 nodes/);
  assert.match(find('dialog').textContent, /Services may restart/);
  await click('back');
  await click('review');
  assert.deepEqual(f.calls, [['status', {}], ['plan', {}]]);
  await click('start');
  assert.deepEqual(f.calls[2], ['start', { review: 'review', targets: ['node:alpha', 'lxc:101', 'lxc:201'], mode: 'upgrade', confirm: true }]);
  assert.equal(all('.ub-output').length, 3);
  await click('done');
  assert.ok(!find('dialog'), 'Unexpected open package dialog');
  assert.equal(control('open'), null);
  await click('output');
  await click('stop');
  assert.deepEqual(f.calls[3], ['stop', { id: 'job' }]);
  assert.ok(control('stop').disabled);
});

test('changing scope removes hidden targets and deselects hosts, refresh-only is distinct from upgrade', async () => {
  const f = await fixture();
  await click('open');
  changeScope(':all');
  await click(target('node:alpha'));
  await click(target('node:beta'));
  changeScope('beta');
  assert.deepEqual(selected(), ['lxc:201']);
  await click(find('input[value=refresh]'));
  await click('review');
  assert.match(find('dialog').textContent, /No packages will be installed/);
  assert.doesNotMatch(find('dialog').textContent, /alpha/);
  await click('start');
  assert.deepEqual(f.calls[2][1], { review: 'review', targets: ['lxc:201'], mode: 'refresh', confirm: true });
  await click('shell');
  assert.ok(!find('dialog'), 'Unexpected open package dialog');
  assert.deepEqual(f.shells, [['lxc:201']]);
});

test('owner and capability checks explain disabled controls without network requests', async () => {
  const f = await fixture('operator@pam');
  assert.ok(control('open').disabled);
  assert.match(control('open').getAttribute('aria-description'), /root@pam/);
  f.user = 'root@pam';
  f.config = { packageBatchEnabled: false, packageBatchReason: 'Disabled on this server.' };
  await f.open();
  assert.ok(control('open').disabled);
  assert.match(control('open').getAttribute('aria-description'), /Disabled on this server/);
  assert.deepEqual(f.calls, []);
});

test('a lost start response checks the existing job without resubmitting or executing a second start', async () => {
  const f = await fixture();
  const post = Promise.withResolvers();
  f.start = () => post.promise;
  await click('open');
  changeScope(':all');
  await click('review');
  const start = control('start');
  flushSync(() => { start.click(); start.click(); });
  post.reject(Error('Gateway timeout'));
  await settle();
  assert.match(find('[role=alert]').textContent, /Gateway timeout/);
  assert.equal(control('start'), null);
  await click('status');
  assert.equal(all('.ub-output').length, 2);
  assert.deepEqual(f.calls.map(c => c[0]), ['status', 'plan', 'start', 'status']);
});

test('a failed inventory can be retried and dismissing a pending review ignores its late result', async () => {
  const f = await fixture();
  f.plan = () => { throw Error('Inventory unavailable'); };
  await click('open');
  assert.match(find('[role=alert]').textContent, /Inventory unavailable/);
  const post = Promise.withResolvers();
  f.plan = () => post.promise;
  await click('retry');
  await click('close');
  f.plan = null;
  await click('open');
  post.reject(Error('Late failure'));
  await settle();
  assert.deepEqual(selected(), ['lxc:101']);
  assert.equal(find('[role=alert]'), null);
  assert.deepEqual(f.calls.map(c => c[0]), ['status', 'plan', 'plan', 'plan']);
});

test('a restored job preserves independent logs, exit codes, restart notices and shell targets', async () => {
  const f = await fixture();
  f.job = makeJob([machine('east', 101), machine('west', 201)], 'finished');
  Object.assign(f.job.targets[0], { log: '<img src=x onerror=alert(1)>', exitCode: 0, rebootRequired: true });
  Object.assign(f.job.targets[1], { log: 'Package lock held', exitCode: 100, state: 'failed', message: 'APT failed.' });
  await f.open();
  assert.deepEqual(f.invalidations, ['job']);
  await click('output');
  assert.equal(find('dialog img'), null);
  assert.match(all('.ub-output')[0].textContent, /Reboot required/);
  assert.match(all('.ub-output')[1].textContent, /Exit 100/);
  await click(all('[data-batch=focus]')[1]);
  assert.equal(all('.ub-output').length, 1);
  assert.equal(find('pre').textContent, 'Package lock held');
  const focused = find('.ub-list [aria-pressed=true]');
  focused.focus();
  flushSync(() => focused.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })));
  assert.equal(document.activeElement, find('.ub-list button'));
  assert.match(find('pre').textContent, /img src=x/);
  await click('layout');
  await click('shells');
  assert.deepEqual(f.shells, [['lxc:101', 'lxc:201']]);
});

test('live status follows the current job while hidden, stops polling on completion and clears cached reports', async () => {
  const f = await fixture();
  f.start = () => {
    f.job.targets[0] = { ...f.job.targets[0], state: 'succeeded', log: 'Finished earlier.' };
    f.job.targets[1].state = 'running';
    return f.job;
  };
  await click('open');
  changeScope(':all');
  await click('review');
  await click('start');
  await click('done');
  f.job = makeJob([machine('alpha', 101), machine('beta', 201)], 'finished');
  f.job.targets[1].state = 'skipped';
  for (let attempts = 0; !control('open') && attempts < 60; attempts++)
    await new Promise(resolve => setTimeout(resolve, 60));
  assert.deepEqual(f.invalidations, ['job']);
  assert.deepEqual(f.calls.map(c => c[0]), ['status', 'plan', 'start', 'status']);
  assert.deepEqual(f.calls.at(-1)[1], { id: 'job', completed: 1 });
  assert.ok(control('open'));
  await click('output');
  assert.match(find('dialog').textContent, /1 skipped/);
  assert.match(find('dialog').textContent, /Finished earlier/);
  assert.equal(control('stop'), null);
});

test('single-machine shortcut and post-update recheck use the exact target on this node', async () => {
  const f = await fixture();
  f.model.mapped = undefined;
  f.model.machines.push(machine('alpha', 101));
  await f.open();
  await click('open');
  await click('only');
  assert.deepEqual(selected(), ['node:alpha']);
  await click('review');
  await click('start');
  assert.deepEqual(f.calls.at(-1)[1].targets, ['node:alpha']);
  f.job = makeJob([host('alpha'), host('beta')], 'finished');
  await f.open();
  await click('output');
  await click('recheck');
  assert.ok(!find('dialog'), 'Unexpected open package dialog');
  assert.deepEqual(f.scans, [[0]]);
});

test('large selections enforce server and shell limits separately from the output grid', async () => {
  const f = await fixture();
  f.model.node = 'east';
  f.inventory = Array.from({ length: 129 }, (_, i) => machine('east', i + 100));
  await click('open');
  assert.ok(control('review').disabled);
  await click(target('lxc:101'));
  await click('review');
  await click('start');
  assert.equal(all('.ub-output').length, 1);
  assert.ok(control('shells').disabled);
  assert.match(control('shells').getAttribute('aria-description'), /12 consoles/);
  await click('layout');
  assert.equal(all('.ub-output').length, 128);
});

test('new reviews are local, only a deliberate All nodes choice includes another node and hosts stay opt-in', async () => {
  const f = await fixture();
  await click('open');
  assert.equal(find('dialog select').value, 'alpha');
  assert.deepEqual(selected(), ['lxc:101']);
  assert.equal(target('lxc:201'), null);
  changeScope(':all');
  assert.deepEqual(selected(), ['lxc:101', 'lxc:201']);
  await click(target('node:beta'));
  changeScope('alpha');
  assert.deepEqual(selected(), ['lxc:101']);
  await click('review');
  await click('start');
  assert.deepEqual(f.calls.at(-1)[1].targets, ['lxc:101']);
});

test('filtered review binds to exact visible identities and never falls back to other eligible LXCs', async () => {
  const f = await fixture();
  f.model.mapped = undefined;
  f.model.machines = inventory.slice(0, 3);
  f.inventory = [...inventory, machine('alpha', 103)];
  await f.open();
  const search = find('[aria-label="Machine or ID"]');
  const narrow = term => {
    search.value = term;
    flushSync(() => search.dispatchEvent(new Event('input', { bubbles: true })));
  };
  narrow('app-101');
  assert.equal(control('open').textContent, 'Update filtered');
  await click('open');
  assert.equal(find('dialog select').value, ':filtered');
  assert.deepEqual(selected(), ['lxc:101']);
  assert.equal(target('lxc:103'), null);
  changeScope(':selected');
  assert.deepEqual(selected(), ['lxc:101']);
  changeScope(':all');
  assert.deepEqual(selected(), ['lxc:101', 'lxc:103', 'lxc:201']);
  changeScope(':filtered');
  assert.deepEqual(selected(), ['lxc:101']);
  await click('close');
  f.inventory = f.inventory.map(t => t.vmid === 101 ? { ...t, name: 'replacement' } : t);
  await click('open');
  assert.equal(control('review').disabled, true);
  assert.equal(control('only'), null);
  assert.deepEqual(selected(), []);
  await click('close');
  narrow('absent');
  await click('open');
  assert.equal(control('review').disabled, true);
  assert.deepEqual(selected(), []);
  assert.ok(!f.calls.some(([op]) => op === 'start'));
});

test('list refresh and security filters select the corresponding operation until explicitly changed', async () => {
  const f = await staleLists();
  await click(find('[data-scope=refresh]'));
  await click('open');
  assert.ok(find('input[value=refresh]').checked);
  assert.deepEqual(selected(), ['lxc:101']);
  await click('close');
  f.model.results(inventory[1]).packages.push({ name: 'sample', security: true });
  await click(find('[data-scope=security]'));
  await click('open');
  assert.ok(find('input[value=security]').checked);
  assert.match(find('dialog').textContent, /python3-apt/);
  assert.deepEqual(selected(), ['lxc:101']);
  await click('review');
  assert.match(find('dialog').textContent, /verified security upgrades only/);
  assert.equal(control('start').textContent, 'Install security updates');
  await click('start');
  assert.deepEqual(f.calls.at(-1), ['start', { targets: ['lxc:101'], review: 'review', mode: 'security', confirm: true }]);
  assert.match(find('dialog').textContent, /Security only/);
});

test('previous operations checks only the requested worker, leaves denied targets disabled and renders logs as text', async () => {
  const f = await fixture();
  const overlay = document.createElement('dialog');
  document.body.append(overlay);
  try {
    const original = f.model.helpers.request;
    const id = 'a'.repeat(32);
    let report = { state: 'succeeded', log: '<img src=x onerror=alert(1)>', rebootRequired: true };
    Object.assign(f.model.helpers, {
      modal: (_, markup) => { overlay.innerHTML = markup; overlay.showModal(); },
      overlay,
      request: async (path, body) => {
        if (path.endsWith('/status')) return original(path, body);
        f.calls.push([path, body]);
        if (path.endsWith('/previous')) return { durable: false, items: [
          { ...machine('alpha', 101), id, state: 'unknown', started: 1234, mode: 'security' },
          { ...host('beta'), id: 'b'.repeat(32), state: 'running', started: 5678, mode: 'refresh', reason: 'Connect first' },
        ] };
        return report;
      },
    });
    await f.open();
    await click('previous');
    assert.match(overlay.textContent, /clears when Atlas restarts/);
    const buttons = all('.ub-history button');
    assert.equal(buttons[1].disabled, true);
    await click(buttons[0]);
    assert.match(overlay.textContent, /img src=x/);
    assert.match(overlay.textContent, /Reboot required/);
    assert.equal(overlay.querySelector('img'), null);
    assert.deepEqual(f.calls.slice(2), [['/api/updates/previous', {}], ['/api/updates/check', { id }]]);
    report = failedRefresh('NO_PUBKEY 0123456789ABCDEF');
    await click(buttons[0]);
    assert.match(overlay.querySelector('section [role=status]').textContent, /Missing signing key 0123456789ABCDEF/);
    assert.doesNotMatch(overlay.textContent, /Reboot required|Review the output/);
  } finally {
    overlay.remove();
  }
});
