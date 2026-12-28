import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { reviewRestart } from '../public/restart.js';
import { showReport } from '../public/health.js';
import { showOperations } from '../public/operations.js';

const { window } = new JSDOM('<main></main><dialog open></dialog>');
const { document } = window;
Object.assign(globalThis, { window, document });
after(() => window.close());
const main = document.querySelector('main');
const dialog = document.querySelector('dialog');
const esc = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
const alpha = { type: 'node', node: 'alpha', status: 'online' };
const beta = { ...alpha, node: 'beta' };
const web = { node: 'alpha', type: 'lxc', vmid: 101, status: 'running', name: 'web <img src=x>' };
const vm = { ...web, vmid: 102, type: 'qemu', name: 'db' };
const helpers = {
  esc, user: () => 'root@pam', currentNode: () => 'alpha',
  nodes: () => [alpha, beta], guests: () => [web, vm, { ...web, vmid: 103, node: 'beta' }],
  config: () => ({ atlasServiceIds: [101], packageBatchEnabled: true }),
  bytes: String, i: () => '', age: () => 'just now', uptime: () => '1d',
  stateBadge: String, pct: () => null, fmtPct: () => '—',
  btn: (key, name, cls, attrs) => '<button data-action="' + key + '" class="' + cls + '" ' + attrs + '>' + name + '</button>',
  select: (id, label, choices) => '<select id="' + id + '"><option value="all">' + label + '</option>' +
    Object.entries(choices).map(([v, l]) => '<option value="' + v + '">' + l + '</option>').join('') + '</select>',
};

function review(h) {
  dialog.innerHTML = '<p class="restart-impact"></p><input><button class="restart-confirm" disabled></button>';
  dialog.open = true;
  const input = dialog.querySelector('input'), submit = dialog.querySelector('button');
  input.oninput = () => { submit.disabled = input.value !== 'RESTART alpha'; };
  return { input, submit, ...reviewRestart(dialog, 'alpha', { ...helpers, ...h }) };
}
const type = (input, text = 'RESTART alpha') => {
  input.value = text;
  input.dispatchEvent(new window.Event('input'));
};

test('restart reviews live data without granting permission or resubmitting the typed phrase', async () => {
  const calls = [];
  const r = review({
    async request(path, body) {
      calls.push([path, body]);
      if (path === '/api/operations') return {
        membership: [{ type: 'cluster', nodes: 2, quorate: 1 }],
        tasks: [{ type: 'vzdump', id: '<img src=x>' }, { type: 'completed', endtime: 1 }],
      };
      if (path === '/api/health') return {
        machines: [{ ...web, backup: { time: 100, verification: 'failed' } }, { ...vm, status: 'stopped' }],
        names: ['pbs'], partial: true,
      };
      return { activeNodes: ['alpha'] };
    },
  });
  type(r.input);
  assert.equal(r.submit.disabled, true);
  assert.equal(r.valid(), false);
  await r.ready;
  assert.equal(r.submit.disabled, false);
  assert.equal(r.valid(), true);
  assert.deepEqual(calls, [
    ['/api/operations', { node: 'alpha', view: 'restart' }],
    ['/api/health', { node: 'alpha', restart: true }],
    ['/api/updates/status', { summary: true }],
  ]);
  for (const phrase of ['LXC 101 · web', 'Atlas service LXC 101', 'Two nodes', 'Backup <img src=x>',
    'updating packages', 'over 7 days', 'partial scan', 'failed verification']) assert.ok(dialog.textContent.includes(phrase), phrase);
  assert.doesNotMatch(dialog.textContent, /VM 102|completed/);
  assert.equal(dialog.querySelector('img'), null);
  type(r.input, 'RESTART beta');
  assert.equal(r.submit.disabled, true);
  dialog.open = false;
  assert.equal(r.valid(), false);
});

test('an unreachable report shows last known guests, preserves explicit confirmation and never says idle', async () => {
  const r = review({
    config: () => ({}),
    async request() { throw Error('private'); },
  });
  await r.ready;
  const text = dialog.textContent;
  for (const phrase of ['last known inventory', 'VM 102', 'Proxmox jobs unknown', 'Package activity unknown',
    'Backup coverage unknown', 'service location unknown', 'break quorum']) assert.ok(text.includes(phrase), phrase);
  assert.doesNotMatch(text, /private|103|No active/);
  assert.equal(r.submit.disabled, true);
  type(r.input);
  assert.equal(r.submit.disabled, false);
});

test('a slow storage scan times out without hiding a quorum risk or allowing late replacements', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const health = Promise.withResolvers();
  const r = review({
    nodes: () => [alpha, beta, { ...beta, node: 'gamma' }],
    request: async path => path === '/api/health' ? health.promise : path === '/api/updates/status' ? { activeNodes: [] } : {
      membership: [{ type: 'cluster', nodes: 3, quorate: 1 }, { type: 'node', name: 'alpha', online: 1 },
        { type: 'node', name: 'beta', online: 0 }, { type: 'node', name: 'gamma', online: 1 }],
      tasks: [],
    },
  });
  t.mock.timers.tick(5000);
  await r.ready;
  assert.equal(r.valid(), true);
  assert.match(dialog.textContent, /Quorum at risk/);
  assert.match(dialog.textContent, /No active Proxmox jobs visible/);
  assert.match(dialog.textContent, /No active Atlas package job/);
  health.resolve({ machines: [{ ...vm, name: 'late' }] });
  await Promise.resolve();
  assert.doesNotMatch(dialog.textContent, /late/);
});

test('restart review cannot overwrite a replacement dialog or another user’s controls', async () => {
  let account = 'root@pam';
  const r = review({ user: () => account, request: async () => ({}) });
  account = 'other@pam';
  await r.ready;
  assert.equal(r.valid(), false);
  assert.equal(r.submit.disabled, true);
  const late = review({ request: async () => ({}) });
  dialog.innerHTML = '<p>Another action</p>';
  await late.ready;
  assert.equal(dialog.textContent, 'Another action');
  assert.equal(late.valid(), false);
});

// A details toggle queues a task. Wait for a newly painted report rather
// than assuming the task and its request will both finish in 10 ms.
async function checkAccess(panel, trigger = 'summary') {
  const before = panel.querySelector('[data-recheck]');
  const rendered = new Promise((resolve, reject) => {
    const observer = new window.MutationObserver(() => {
      const after = panel.querySelector('[data-recheck]');
      if (!after || after === before) return;
      clearTimeout(timer);
      observer.disconnect();
      resolve();
    });
    const timer = setTimeout(() => {
      observer.disconnect();
      reject(Error('Host access report did not render'));
    }, 2000);
    observer.observe(panel, { childList: true, subtree: true });
  });
  panel.querySelector(trigger).click();
  await rendered;
}

test('cluster checks one selected host on demand and separates SSH state from automatic sign-in', async () => {
  const calls = [];
  const config = { configuredNodes: ['alpha', 'beta'], automaticNodes: ['alpha'] };
  const responses = [
    { connected: false, failure: 'Sign-in failed <img src=x>' },
    { connected: true, running: 1, files: 1, readOnly: 1, services: 0 },
  ];
  await showOperations(main, 'cluster', { ...helpers, config: () => config, async request(path, body) {
    calls.push([path, body]);
    if (body.view === 'cluster') return { connections: [{ node: 'beta', connected: true }] };
    return responses.shift();
  } });
  const [a, b] = main.querySelectorAll('.op-access');
  assert.match(a.textContent, /SSH · Disconnected.*Automatic sign-in/);
  assert.match(b.textContent, /SSH · Connected.*Manual sign-in/);
  assert.equal(calls.length, 1);
  await checkAccess(a);
  assert.match(a.textContent, /Sign-in failed/);
  assert.equal(a.querySelector('img'), null);
  await checkAccess(a, '[data-recheck]');
  assert.match(a.textContent, /SSH · Connected/);
  assert.match(a.textContent, /1 of 1 running LXCs · 1 read-only/);
  assert.match(a.textContent, /Files-only mappings/);
  assert.ok(a.querySelector('[data-jump=updates][data-origin=alpha]'));
  assert.deepEqual(calls.slice(1), Array(2).fill(['/api/operations', { view: 'access', node: 'alpha' }]));
});

test('an operator gets scoped host checks, an actionable ACL error and no owner setup controls', async () => {
  await showOperations(main, 'cluster', { ...helpers, user: () => 'operator@pam',
    config: () => ({ configuredNodes: ['alpha'], hostAccess: true }),
    async request(_, body) {
      if (body.view === 'cluster') return { connections: [] };
      throw Error('Check Sys.Console.');
    },
  });
  await checkAccess(main.querySelector('.op-access'));
  assert.match(main.textContent, /SSH · Unknown/);
  assert.match(main.textContent, /Check Sys.Console/);
  assert.match(main.textContent, /Ask an owner to set up SSH/);
  assert.equal(main.querySelector('[data-manage-node],[data-setup-node]'), null);
});

test('backup layouts never use a recent timestamp as evidence of integrity', async () => {
  const backup = { time: Date.now() / 1000, size: 100, store: 'pbs' };
  const machines = [{ ...web, backup }, { ...vm, backup: { ...backup, verification: 'failed' } },
    { ...vm, vmid: 103, backup: { ...backup, verification: 'ok' } }];
  await showReport(main, 'health', { ...helpers, backupLayout: () => 'table',
    request: async () => ({ machines, partial: false, names: ['pbs'], schedules: [] }),
  });
  assert.equal(main.querySelectorAll('.hr-backup time').length, 3, main.textContent);
  assert.equal(main.querySelector('.hr-backup time').className, '');
  assert.match(main.querySelector('time.hr-red').textContent, /Verification failed/);
  assert.match(main.querySelector('time.hr-green').textContent, /Verified/);
  assert.match(main.textContent, /Restores haven’t been tested/);
  const filter = main.querySelector('#reportFilter');
  filter.value = 'failed';
  filter.dispatchEvent(new window.Event('change'));
  assert.equal(main.querySelectorAll('.hr-backup time').length, 1);
  const layout = main.querySelector('#backupView');
  layout.value = 'inspector';
  layout.dispatchEvent(new window.Event('change'));
  assert.match(main.querySelector('.hr-inspector').textContent, /Verification failed/);
  layout.value = 'compact';
  layout.dispatchEvent(new window.Event('change'));
  assert.match(main.querySelector('.hr-last').textContent, /Verification failed/);
});
