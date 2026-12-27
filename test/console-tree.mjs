import { test } from 'node:test';
import assert from 'node:assert/strict';
import { consoleBranches, renderConsoleTree } from '../public/console-tree.js';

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

// These doubles cover disclosure state and the HTML produced before mounting.
const helpers = {
  esc: (s) => String(s).replaceAll('<', '&lt;').replaceAll('>', '&gt;'),
  i: () => '',
  typeIcon: () => '',
  page: 'consoles',
  dock: null,
  btn: (key, content, cls, attrs) =>
    '<button data-action="' + key + '" ' + attrs + '>' + content + '</button>',
  ib: (key, ico, title, cls, attrs) => '<button data-action="' + key + '" ' + attrs + '></button>',
};
function render(tiles, sidebar = {}) {
  const button = {
    nextElementSibling: { hidden: false },
    setAttribute(k, v) {
      this[k] = v;
    },
  };
  const root = {
    closest: () => sidebar,
    dataset: {},
    querySelectorAll: (q) => (q === '.console-disclosure' ? [button] : []),
  };
  renderConsoleTree(root, tiles, helpers);
  return { html: root.innerHTML, button };
}
test('promoted main keeps its independent pin and close target, without presenting the closed machine ID as a session', () => {
  const { html } = render([session(lxc, 2, true), session(lxc, 3)]);
  assert.match(html, />Main<\/span><small>#2<\/small>/);
  assert.match(html, />Shell 3<\/span>/);
  assert.match(html, /data-action="dockOptions" data-id="101#2"/);
  assert.match(html, /data-action="closeConsole" data-id="101#3"/);
  assert.doesNotMatch(html, /data-id="101"|mail<box>/);
  assert.match(html, /mail&lt;box&gt;/);
  const single = render([session(lxc, 3, true)]).html;
  assert.doesNotMatch(single, /console-children|Shell 3/);
  assert.match(single, /data-action="jumpConsole" data-id="101#3"/);
});
test('shell disclosure survives sidebar rebuilds but resets for new accounts and groups', () => {
  const sidebar = {},
    tiles = [session(host, 1), session(host, 2)];
  const { button } = render(tiles, sidebar);
  button.onclick();
  assert.equal(button['aria-expanded'], 'false');
  assert.ok(button.nextElementSibling.hidden);
  assert.match(render(tiles, sidebar).html, /aria-expanded="false"/);
  assert.match(render(tiles).html, /aria-expanded="true"/);
  render([tiles[0]], sidebar);
  assert.match(render(tiles, sidebar).html, /aria-expanded="true"/);
});
