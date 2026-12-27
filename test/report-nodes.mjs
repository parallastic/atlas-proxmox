import test from 'node:test';
import assert from 'node:assert/strict';
import { showReport } from '../public/health.js';
import { createUploads } from '../public/uploads.js';

function view() {
  const elements = new Map();
  const handlers = {};
  return {
    handlers,
    isConnected: true,
    addEventListener(name, fn) {
      handlers[name] = fn;
    },
    querySelectorAll() {
      return [];
    },
    querySelector(selector) {
      if (!elements.has(selector))
        elements.set(selector, {
          value: selector === 'input' ? '' : 'all',
          setAttribute(key, value) { this[key] = value; },
          removeAttribute(key) { delete this[key]; },
          classList: { toggle() {}, remove() {} },
        });
      return elements.get(selector);
    },
  };
}

test('rapid report switches skip intermediate nodes and ignore late replies without triggering overlapping scans', async () => {
  for (const page of ['health', 'startup', 'errors']) {
    const root = view(),
      seen = [];
    let node = 'east',
      resume;
    const helpers = {
      user: () => 'root@pam',
      currentNode: () => node,
      esc: String,
      i: () => '',
      async request(path, b) {
        seen.push([path, b.node]);
        if (b.node === 'east')
          await new Promise((resolve) => {
            resume = resolve;
          });
        throw Error('Response from ' + b.node);
      },
    };
    const east = showReport(root, page, helpers);
    node = 'west';
    const west = showReport(root, page, helpers);
    node = 'north';
    const north = showReport(root, page, helpers);
    assert.deepEqual(seen, [['/api/' + page, 'east']]);
    resume();
    await Promise.all([east, west, north]);
    assert.deepEqual(seen, [
      ['/api/' + page, 'east'],
      ['/api/' + page, 'north'],
    ]);
    assert.match(root.innerHTML, /Response from north/);
    assert.doesNotMatch(root.innerHTML, /east|west/);
  }
});

test('error details keep task data local to the selected node and mark global Atlas errors', async () => {
  const root = view();
  const helpers = {
    user: () => 'root@pam',
    currentNode: () => 'east',
    guests: () => [],
    esc: String,
    select: () => '',
    i: () => '',
    age: String,
    taskName: (t) => t.type,
    request: async () => ({
      tasks: ['east', 'west'].map((node) => ({
        node,
        status: 'ERROR',
        starttime: 1700000000,
        type: node + '-task',
      })),
      atlas: [{ time: 1700000000, status: 500, operation: '/api/storage', count: 1 }],
      journal: [],
    }),
  };
  await showReport(root, 'errors', helpers);
  const events = root.querySelector('.hr-events').innerHTML;
  assert.match(events, /east-task/);
  assert.doesNotMatch(events, /west-task/);
  assert.match(events, /Atlas · all nodes/);
});

test('media deletion stays bound to node, storage and listing, even when two nodes have the same storage ID', async (t) => {
  const section = view();
  const original = { document: globalThis.document, confirm: globalThis.confirm };
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  });
  const prompts = [];
  globalThis.document = { createElement: (tag) => (tag === 'section' ? section : {}) };
  globalThis.confirm = (text) => {
    prompts.push(text);
    return true;
  };
  let node = 'east',
    allow = true;
  const calls = [],
    toasts = [];
  const helpers = {
    currentNode: () => node,
    config: () => ({ mediaDeleteEnabled: allow }),
    i: () => '',
    esc: String,
    bytes: String,
    empty: String,
    refresh: () => {},
    toast: (m) => toasts.push(m),
    stores: () =>
      ['east', 'west'].map((node) => ({
        node,
        storage: 'local',
        status: 'available',
        content: 'iso,vztmpl',
      })),
    request: async (path, body) => {
      calls.push([path, body]);
      if (path === '/api/library/remove') return { ok: true, upid: 'sample' };
      if (path === '/api/library/status') return { status: 'stopped', exitstatus: 'OK' };
      const sample = { ctime: '1700000000', size: '1024', content: 'iso' };
      return [
        { ...sample, volid: 'local:iso/' + body.node + '.iso' },
        { ...sample, volid: 'local:vztmpl/base.tar.zst', content: 'vztmpl' },
        { ...sample, volid: 'local:iso/protected.iso', protected: 1 },
        { ...sample, volid: 'local:iso/missing-time.iso', ctime: null },
        { ...sample, volid: 'local:images/vm-disk', content: 'images' },
        { ...sample, volid: 'local:backup/vm-backup', content: 'backup' },
        { ...sample, volid: 'other:iso/another.iso' },
      ];
    },
  };
  const uploads = createUploads(helpers);
  const render = () => uploads.render({ replaceChildren() {} });
  const table = () => section.querySelector('.up-table').innerHTML;
  const remove = (idx) =>
    section.handlers.click({
      target: {
        closest: () => ({
          dataset: { upload: 'remove' },
          closest: () => ({ dataset: { row: String(idx) } }),
        }),
      },
    });
  render();
  await new Promise((r) => setImmediate(r));
  assert.equal(table().match(/data-upload="remove"/g).length, 2);
  assert.doesNotMatch(table(), /another.iso/);
  const pending = remove(0);
  node = 'west';
  render();
  await pending;
  assert.match(prompts[0], /east.iso.*east \/ local/);
  assert.equal(calls.filter(([path]) => path === '/api/library/remove').length, 0);
  await remove(1);
  assert.match(prompts[1], /base.tar.zst.*west \/ local/);
  assert.deepEqual(
    calls.filter(([path]) => path.startsWith('/api/library/')),
    [
      [
        '/api/library/remove',
        {
          node: 'west',
          storage: 'local',
          volid: 'local:vztmpl/base.tar.zst',
          size: 1024,
          ctime: 1700000000,
          confirm: 'local:vztmpl/base.tar.zst',
        },
      ],
      ['/api/library/status', { node: 'west', upid: 'sample' }],
    ],
  );
  allow = false;
  render();
  await new Promise((r) => setImmediate(r));
  assert.doesNotMatch(table(), /data-upload="remove"/);
});
