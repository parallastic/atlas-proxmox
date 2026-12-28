import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { createNodeOverview } from '../public/overview-nodes.js';

const GiB = 2 ** 30;

function panel(t) {
  const { window } = new JSDOM('<main></main>');
  t.after(() => window.close());
  const root = window.document.querySelector('main');
  const overview = createNodeOverview({
    i: () => '', esc: String, bytes: value => Number((value / GiB).toFixed(1)) + ' GiB', stateBadge: String,
  });
  const nodes = [
    { node: 'alpha', type: 'node', status: 'online', cpu: .5, maxcpu: 2, mem: 3 * GiB, maxmem: 4 * GiB },
    { node: 'beta', type: 'node', status: 'online', cpu: .2, maxcpu: 16, mem: 6 * GiB, maxmem: 32 * GiB },
    { node: 'gamma', type: 'node', status: 'offline', cpu: .9, maxcpu: 32, mem: 31 * GiB, maxmem: 32 * GiB },
  ];
  const find = selector => root.querySelector(selector);
  const refresh = () => overview.update(root, nodes);
  root.innerHTML = overview.render(nodes);
  refresh();
  return {
    find, refresh, nodes, overview,
    order: () => [...root.querySelectorAll('[data-node-card]')].map(el => el.dataset.nodeCard),
    reading(node, metric) {
      const cell = find(`[data-node-card=${node}] [data-reading=${metric}]`);
      return [cell.querySelector('small').textContent, cell.querySelector('strong').textContent, cell.querySelector('b').style.width];
    },
    unit: unit => find(`[data-node-unit=mem][value="${unit}"]`).click(),
  };
}

test('CPU compares host utilization only, regardless of logical CPU count', t => {
  const { find, order, reading, nodes, refresh } = panel(t);
  assert.equal(find('[data-node-unit=cpu]'), null);
  const cpu = find('[data-node-order=cpu]');
  cpu.click();
  assert.deepEqual(order(), ['alpha', 'beta', 'gamma']);
  assert.deepEqual(reading('alpha', 'cpu'), ['', '50%', '50%']);
  assert.deepEqual(reading('beta', 'cpu'), ['', '20%', '20%']);
  assert.deepEqual(reading('gamma', 'cpu'), ['Unavailable', '—', '0%']);
  cpu.click();
  assert.deepEqual(order(), ['beta', 'alpha', 'gamma']);
  assert.equal(find('[data-node-column=cpu]').getAttribute('aria-sort'), 'ascending');
  delete nodes[0].maxcpu;
  nodes[0].cpu = .00001;
  nodes[1].cpu = 0;
  refresh();
  assert.deepEqual(reading('alpha', 'cpu'), ['', '<0.01%', '0%']);
  assert.deepEqual(reading('beta', 'cpu'), ['', '0%', '0%']);
  cpu.click();
  assert.deepEqual(order(), ['alpha', 'beta', 'gamma']);
  nodes[0].cpu = null;
  refresh();
  assert.deepEqual(order(), ['beta', 'alpha', 'gamma']);
});

test('RAM sort changes rank while both layouts keep used / total, percentage and meter', t => {
  const { find, order, reading, unit, overview, refresh } = panel(t);
  const card = find('[data-node-card=beta]');
  const checkReadings = () => {
    assert.deepEqual(reading('alpha', 'mem'), ['3 GiB / 4 GiB', '75%', '75%']);
    assert.deepEqual(reading('beta', 'mem'), ['6 GiB / 32 GiB', '18.8%', '18.75%']);
    assert.deepEqual(reading('gamma', 'mem'), ['Unavailable', '—', '0%']);
  };
  unit('%');
  assert.deepEqual(order(), ['alpha', 'beta', 'gamma']);
  assert.equal(find('[data-node-column=mem]').getAttribute('aria-sort'), 'descending');
  checkReadings();
  unit('GiB');
  assert.deepEqual(order(), ['beta', 'alpha', 'gamma']);
  assert.equal(find('[data-node-unit=mem][aria-pressed=true]').value, 'GiB');
  checkReadings();
  find('[data-node-layout=table]').click();
  assert.equal(find('[data-node-card=beta]'), card);
  find('[data-node-order=mem]').click();
  assert.deepEqual(order(), ['alpha', 'beta', 'gamma']);
  checkReadings();
  unit('%');
  assert.deepEqual(order(), ['beta', 'alpha', 'gamma']);
  assert.equal(find('[data-node-column=mem]').getAttribute('aria-sort'), 'ascending');
  checkReadings();
  unit('GiB');
  overview.reset();
  refresh();
  assert.equal(find('[data-node-unit=mem][aria-pressed=true]').value, '%');
  checkReadings();
});

test('live RAM sorting uses exact bytes and preserves partial readings with unavailable values last', t => {
  const { nodes, order, unit, find, reading, refresh } = panel(t);
  unit('GiB');
  nodes[1].mem = nodes[0].mem + 1;
  nodes[1].maxmem = nodes[0].maxmem;
  refresh();
  assert.deepEqual(reading('alpha', 'mem'), reading('beta', 'mem'));
  assert.deepEqual(order(), ['beta', 'alpha', 'gamma']);
  nodes[1].maxmem = 0;
  refresh();
  assert.deepEqual(reading('beta', 'mem'), ['3 GiB / —', '—', '0%']);
  assert.deepEqual(order(), ['beta', 'alpha', 'gamma']);
  unit('%');
  assert.deepEqual(reading('beta', 'mem'), ['3 GiB / —', '—', '0%']);
  assert.deepEqual(order(), ['alpha', 'beta', 'gamma']);
  find('[data-node-order=mem]').click();
  assert.deepEqual(order(), ['alpha', 'beta', 'gamma']);
  nodes[0].mem = null;
  nodes[1].mem = 0;
  refresh();
  assert.deepEqual(reading('alpha', 'mem'), ['— / 4 GiB', '—', '0%']);
  assert.deepEqual(reading('beta', 'mem'), ['0 GiB / —', '—', '0%']);
  unit('GiB');
  assert.deepEqual(order(), ['beta', 'alpha', 'gamma']);
  assert.deepEqual(reading('alpha', 'mem'), ['— / 4 GiB', '—', '0%']);
  assert.deepEqual(reading('beta', 'mem'), ['0 GiB / —', '—', '0%']);
  find('[data-node-order=mem]').click();
  assert.deepEqual(order(), ['beta', 'alpha', 'gamma']);
});
