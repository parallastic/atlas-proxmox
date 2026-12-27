import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { createReleaseNotice } from '../public/release.js';

const commit = 'a'.repeat(40);
const direct = '/usr/local/sbin/atlas-upgrade --expect ' + commit;
const command = 'pct exec 111 -- ' + direct;
const { version: installed } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
const lxc = { type: 'lxc', name: 'Atlas', vmid: 111, node: 'north', status: 'running' };
const report = {
  helper: 3, mode: 'native', signed: true, docsOnly: true, status: 'available', installed,
  latest: installed.replace(/\d+$/, patch => Number(patch) + 1), commit, node: null, vmid: null, checkedAt: Date.now(), manual: true,
};

function fixture(t) {
  const { window } = new JSDOM('<header><button class="searchbar"></button></header><dialog></dialog>', {
    pretendToBeVisual: true,
  });
  const { document, AbortController } = window;
  Object.assign(globalThis, { window, document, AbortController });
  const $ = selector => document.querySelector(selector);
  const overlay = $('dialog');
  overlay.close = () => { overlay.open = false; };
  const state = {
    user: 'root@pam', config: { atlasServiceIds: [111] }, guests: [lxc], slots: 0,
    report, requests: [], copied: [], opened: [], calls: [], $, text: () => overlay.textContent,
    command: () => $('code[aria-label="Update command"]')?.textContent,
  };
  navigator.clipboard = { async writeText(value) { state.copied.push(value); await state.onCopy?.(); } };
  const h = {
    user: () => state.user, config: () => state.config, guests: () => state.guests,
    canHostShell: node => ['north', 'south'].includes(node),
    i: () => '', esc: text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;'),
    btn: (_, text, cls, attrs) => `<button class="${cls}" ${attrs}>${text}</button>`,
    overlay, modal(title, html) { overlay.innerHTML = html; overlay.open = true; },
    async request(path) { state.requests.push(path); return state.report; },
    go: (...args) => state.calls.push(args), toast() {},
  };
  const notice = createReleaseNotice(h, {
    slots: () => state.slots,
    add: (...args) => { state.opened.push(args); },
  }, report.installed);
  t.after(() => { notice.stop(); window.close(); delete navigator.clipboard; });
  state.show = () => {
    if (!state.requests.length) notice.start();
    return notice.show();
  };
  state.start = () => notice.start();
  return state;
}

test('single and multi-node native installations use the Atlas LXC and require manual paste and confirmation', async t => {
  const f = fixture(t);
  await f.show();
  assert.equal(f.command(), command);
  assert.match(f.text(), /SSH signature verified.*Only documentation/);
  assert.match(f.text(), /Paste the command.*confirm/);
  assert.ok(f.text().includes('UPDATE ' + report.latest + ' to confirm or press Enter to cancel'));
  assert.match(f.$('[data-ar-refresh]').textContent, /Check now/);
  assert.equal(f.$('[data-ar-target]'), null);
  assert.equal(f.opened.length, 0);
  f.guests = [{ ...lxc, name: 'other', vmid: 222 }, { ...lxc, node: 'south' }];
  await f.$('[data-ar-shell]').onclick();
  assert.deepEqual(f.copied, [], 'placement changed before copying');
  assert.match(f.text(), /root on south/);
  await f.$('[data-ar-shell]').onclick();
  assert.deepEqual(f.copied, [command]);
  assert.deepEqual(f.calls, [['consoles', { node: 'south' }]]);
  assert.deepEqual(f.opened, [[{ vmid: 'node:south' }, { duplicate: true }]]);
  assert.ok(f.requests.every(path => path === '/api/atlas-release'));
});

test('missing IDs offer a session-only, explicit choice of running, uniquely placed containers', async t => {
  const f = fixture(t);
  delete f.config.atlasServiceIds;
  f.guests = [lxc, { ...lxc, vmid: 222, node: 'south', name: 'a<b>' },
    { ...lxc, vmid: 333, type: 'qemu' }, { ...lxc, vmid: 444, status: 'stopped' },
    { ...lxc, vmid: 555, template: true }, { ...lxc, vmid: 666 }, { ...lxc, vmid: 666, node: 'south' }];
  await f.show();
  assert.equal(f.command(), direct);
  assert.equal(f.$('[data-ar-shell]'), null);
  const picker = f.$('[data-ar-target]');
  assert.deepEqual([...picker.options].map(o => o.text), ['Run inside Atlas', 'Atlas · LXC 111 · north', 'a<b> · LXC 222 · south']);
  picker.value = '222';
  picker.dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.equal(f.command(), 'pct exec 222 -- ' + direct);
  assert.match(f.text(), /root on south/);
  assert.ok(f.$('[data-ar-shell]'));
  await f.show();
  assert.equal(f.command(), direct);
  assert.equal(f.$('[data-ar-target]').value, '');
});

test('ambiguous, stale and malformed inventory cannot select a shell target', async t => {
  const f = fixture(t);
  for (const [ids, guests] of [
    [[111, 222], [lxc]], [['111'], [lxc]], [[111], []], [[111], [lxc, { ...lxc, node: 'south' }]],
    [[111], [{ ...lxc, node: 'bad node' }]], [[111], [{ ...lxc, status: 'stopped' }]],
    [[111], [{ ...lxc, type: 'qemu' }]], [[111], [{ ...lxc, template: 1 }]], [[99], [{ ...lxc, vmid: 99 }]],
  ]) {
    f.config.atlasServiceIds = ids;
    f.guests = guests;
    await f.show();
    assert.equal(f.command(), direct);
    assert.equal(f.$('[data-ar-shell]'), null);
  }
});

test('refreshing a report retains only a still-valid explicit target in the open dialog', async t => {
  const f = fixture(t);
  delete f.config.atlasServiceIds;
  f.report = { ...report, manual: false };
  await f.show();
  const picker = f.$('[data-ar-target]');
  picker.value = String(lxc.vmid);
  picker.dispatchEvent(new window.Event('change'));
  assert.equal(f.command(), command);
  await f.$('[data-ar-refresh]').onclick();
  assert.equal(f.command(), command);
  assert.equal(f.$('[data-ar-target]').value, String(lxc.vmid));
  f.guests = [{ ...lxc, node: 'south' }];
  await f.$('[data-ar-refresh]').onclick();
  assert.equal(f.command(), direct);
  assert.equal(f.$('[data-ar-shell]'), null);
  f.guests = [lxc];
  await f.$('[data-ar-refresh]').onclick();
  assert.equal(f.command(), direct);
});

test('explicit native and standalone targets use the validated report, never a guessed shell', async t => {
  const f = fixture(t);
  for (const [mode, helper] of [['native', 3], ['lxc', 2], ['lxc', 3]]) {
    f.report = { ...report, node: 'south', vmid: 245, mode, helper };
    await f.show();
    assert.equal(f.command(), 'pct exec 245 -- ' + direct);
    assert.match(f.text(), /root on south/);
    assert.ok(f.$('[data-ar-shell]'));
  }
  f.slots = 12;
  await f.show();
  assert.equal(f.$('[data-ar-shell]'), null);
  await f.$('[data-ar-copy]').onclick();
  assert.deepEqual(f.copied, ['pct exec 245 -- ' + direct]);
  assert.equal(f.opened.length, 0);
});

test('the confirmation hint follows the installed helper even after a dashboard upgrade', async t => {
  const f = fixture(t);
  for (const [mode, helper] of [['native', 3], ['lxc', 2]]) {
    for (const enterToConfirm of [true, false, undefined, 'true']) {
      f.report = { ...report, mode, helper, enterToConfirm };
      await f.show();
      assert.equal(f.text().includes('Press Enter to confirm or Q to cancel'), enterToConfirm === true);
      assert.equal(f.text().includes('UPDATE ' + report.latest), enterToConfirm !== true);
      assert.ok(f.command().endsWith(direct));
    }
  }
});

test('migration or sign-out while awaiting clipboard permission cancels shell navigation', async t => {
  const f = fixture(t);
  await f.show();
  f.onCopy = () => { f.guests = [{ ...lxc, node: 'south' }]; };
  await f.$('[data-ar-shell]').onclick();
  assert.match(f.text(), /root on south/);
  f.onCopy = () => { f.user = 'viewer@pam'; };
  await f.$('[data-ar-shell]').onclick();
  assert.deepEqual(f.opened, []);
  const reads = f.requests.length;
  f.start();
  await f.show();
  assert.equal(f.requests.length, reads);
  assert.equal(f.$('.atlas-upgrade'), null);
});

test('older native and Compose checkers keep their checkout commands, with no shell inference', async t => {
  const f = fixture(t);
  const old = { ...report, docsOnly: false };
  delete old.helper;
  delete old.signed;
  for (const fields of [old, { ...old, helper: 2, signed: true }]) {
    f.report = fields;
    await f.show();
    assert.equal(f.command(), `bash update.sh --source-only --expect ${commit} && test "$(git rev-parse HEAD)" = ${commit} && bash setup.sh --update-lxc`);
    assert.equal(f.$('[data-ar-shell]'), null);
    f.report = { ...fields, mode: 'compose' };
    await f.show();
    assert.equal(f.command(), 'bash update.sh --expect ' + commit);
    f.report = { ...fields, mode: 'lxc' };
    await f.show();
    assert.equal(f.command(), direct);
  }
});

test('invalid or unsigned reports never offer update actions, and missing checkers explain setup', async t => {
  const f = fixture(t);
  for (const bad of [
    { signed: false }, { docsOnly: 'yes' }, { commit: commit + ' extra' }, { helper: 9 }, { node: 'unknown' },
    { node: 'bad node', vmid: 111 }, { mode: 'compose' }, { status: 'pending' }, { helper: 2 },
    { node: 'north', vmid: '111' }, { node: undefined }, { error: true }, { status: 'unavailable' },
  ]) {
    f.report = { ...report, ...bad };
    await f.show();
    assert.equal(f.command(), undefined, JSON.stringify(bad));
    assert.equal(f.$('[data-ar-shell],[data-ar-copy],.atlas-upgrade'), null);
  }
  f.report = { installed: report.installed, status: 'disabled' };
  await f.show();
  assert.equal(f.$('code').textContent, 'bash /opt/atlas/current/setup-release.sh --native');
  assert.match(f.text(), /as root inside the Atlas LXC/);
  assert.match(f.text(), /no GitHub account or deploy key/);
  f.config.standaloneLxc = true;
  await f.show();
  assert.equal(f.$('code').textContent, 'bash setup-release.sh --lxc');
  assert.match(f.text(), /--compose.*Docker host/);
});
