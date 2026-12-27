import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { createNodeOverview, usageAmountLabel } from '../public/overview-nodes.js';

const GiB = 2 ** 30;

test('usage labels use GiB and fractional cores without rounding tiny samples to zero', () => {
  assert.equal(usageAmountLabel('cpu', 1.0001), '1 core');
  assert.equal(usageAmountLabel('cpu', .001), '<0.01 cores');
  assert.equal(usageAmountLabel('mem', 1), '<0.01 GiB');
  assert.equal(usageAmountLabel('mem', 9.5 * GiB), '9.5 GiB');
  assert.equal(usageAmountLabel('mem', null), '—');
  assert.equal(usageAmountLabel('cpu', Infinity), '—');
});

function panel(t) {
  const { window } = new JSDOM('<main></main>');
  t.after(() => window.close());
  const root = window.document.querySelector('main');
  const overview = createNodeOverview({
    i: () => '', esc: String, bytes: value => value / GiB + ' GiB', stateBadge: String,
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
    value: (node, metric) => find(`[data-node-card=${node}] [data-reading=${metric}] strong`).textContent,
    unit: (metric, unit) => find(`[data-node-unit=${metric}][value="${unit}"]`).click(),
  };
}

test('node sorting switches CPU and RAM units independently and keeps the chosen direction', t => {
  const { find, order, value, unit, overview, refresh } = panel(t);
  const card = find('[data-node-card=beta]');
  unit('cpu', '%');
  assert.deepEqual(order(), ['alpha', 'beta', 'gamma']);
  assert.equal(value('alpha', 'cpu'), '50%');
  unit('cpu', 'Cores');
  assert.deepEqual(order(), ['beta', 'alpha', 'gamma']);
  assert.equal(value('alpha', 'cpu'), '1 core');
  assert.equal(value('beta', 'cpu'), '3.2 cores');
  assert.equal(value('gamma', 'cpu'), '—');
  find('[data-node-order=cpu]').click();
  assert.deepEqual(order(), ['alpha', 'beta', 'gamma']);
  unit('cpu', '%');
  assert.deepEqual(order(), ['beta', 'alpha', 'gamma']);
  assert.equal(find('[data-node-column=cpu]').getAttribute('aria-sort'), 'ascending');
  unit('cpu', 'Cores');
  find('[data-node-layout=table]').click();
  unit('mem', '%');
  assert.deepEqual(order(), ['alpha', 'beta', 'gamma']);
  assert.equal(find('[data-node-column=mem]').getAttribute('aria-sort'), 'descending');
  unit('mem', 'GiB');
  assert.deepEqual(order(), ['beta', 'alpha', 'gamma']);
  assert.equal(value('beta', 'mem'), '6 GiB');
  assert.equal(value('beta', 'cpu'), '3.2 cores');
  assert.equal(find('[data-node-card=beta]'), card);
  find('[data-node-order=mem]').click();
  assert.deepEqual(order(), ['alpha', 'beta', 'gamma']);
  overview.reset();
  refresh();
  assert.equal(value('beta', 'cpu'), '20%');
  assert.equal(value('alpha', 'mem'), '75%');
  assert.equal(find('[data-node-unit=mem][aria-pressed=true]').value, '%');
});

test('live sorting uses unrounded values and keeps missing readings last in both directions', t => {
  const { nodes, order, unit, find, value, refresh } = panel(t);
  unit('mem', 'GiB');
  nodes[1].mem = nodes[0].mem + 1;
  refresh();
  assert.equal(value('alpha', 'mem'), value('beta', 'mem'));
  assert.deepEqual(order(), ['beta', 'alpha', 'gamma']);
  nodes[1].maxmem = 0;
  refresh();
  assert.equal(value('beta', 'mem'), '3 GiB');
  unit('mem', '%');
  assert.equal(value('beta', 'mem'), '—');
  nodes[0].maxcpu = 0;
  nodes[1].cpu = 0;
  refresh();
  unit('cpu', 'Cores');
  assert.equal(value('alpha', 'cpu'), '—');
  assert.equal(value('beta', 'cpu'), '0 cores');
  assert.deepEqual(order(), ['beta', 'alpha', 'gamma']);
  find('[data-node-order=cpu]').click();
  assert.deepEqual(order(), ['beta', 'alpha', 'gamma']);
  nodes[0].maxcpu = 2;
  nodes[1].cpu = 1.0001 / 16;
  refresh();
  assert.deepEqual(order(), ['alpha', 'beta', 'gamma']);
  find('[data-node-order=cpu]').click();
  assert.deepEqual(order(), ['beta', 'alpha', 'gamma']);
});
