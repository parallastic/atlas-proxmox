import { test } from 'node:test';
import assert from 'node:assert/strict';
import { consoleBranches } from '../public/console-tree.js';

const host = { machineId: 'node:east', node: 'east', type: 'node', machineName: 'Host Shell · east' };
const lxc = { machineId: 101, node: 'east', type: 'lxc', machineName: 'mail<box>' };
const session = (g, n, primary = n === 1) => ({
  ...g,
  name: g.machineName + (n > 1 ? ' #' + n : ''),
  vmid: n === 1 ? g.machineId : g.machineId + '#' + n,
  shell: n === 1 ? null : n,
  primary,
  state: 'Connected',
});

test('shell branches distinguish hosts, types and machines and retain manual order within each branch', () => {
  const tiles = [
    session(host, 2),
    session(lxc, 1),
    session({ ...host, node: 'west', machineId: 'node:west' }, 1),
    session(host, 1),
    session(lxc, 2),
    session({ ...lxc, machineId: 202 }, 1),
  ];
  assert.deepEqual(
    Array.from(consoleBranches(tiles).values(), (branch) => branch.map((t) => t.vmid)),
    [['node:east#2', 'node:east'], [101, '101#2'], ['node:west'], [202]],
  );
  assert.deepEqual(
    tiles.map((t) => t.vmid),
    ['node:east#2', 101, 'node:west', 'node:east', '101#2', 202],
  );
});
