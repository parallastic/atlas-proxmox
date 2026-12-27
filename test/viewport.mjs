import test from 'node:test';
import assert from 'node:assert/strict';
import { cancelRestore, restorePosition, savePosition } from '../public/viewport.js';

const pane = (scrollTop = 0, scrollLeft = 0) => ({ scrollTop, scrollLeft });

// Model report replacements without a DOM dependency. Deliver mutations
// explicitly so delayed rendering and user input can be tested in either order.
function viewport(t) {
  const panes = new Map();
  const listeners = new Map();
  const observers = new Set();
  const main = {
    ...pane(),
    isConnected: true,
    querySelectorAll: (selector) => panes.get(selector) || [],
    addEventListener: (event, callback) => listeners.set(event, callback),
    removeEventListener(event, callback) {
      if (listeners.get(event) === callback) listeners.delete(event);
    },
  };
  globalThis.window = {
    MutationObserver: class {
      constructor(callback) {
        this.notify = callback;
      }
      observe(target) {
        assert.equal(target, main);
        observers.add(this);
      }
      disconnect() {
        observers.delete(this);
      }
    },
  };
  t.after(() => {
    cancelRestore();
    delete globalThis.window;
  });
  function mutate() {
    for (const observer of observers) observer.notify();
  }
  function settled() {
    assert.equal(observers.size, 0, 'no further observation');
    assert.equal(listeners.size, 0, 'no stale input listeners');
  }
  return { main, panes, listeners, mutate, settled };
}

test('history entries retain independent page and pane offsets across report replacements', (t) => {
  const { main, panes, settled } = viewport(t);
  const first = { page: 'health' }, second = { page: 'health' };
  Object.assign(main, pane(81, 17));
  panes.set('.hr-backup-layout .hr-section', [pane(), pane(42, 9)]);
  savePosition(main, first);
  Object.assign(main, pane(23));
  panes.set('.hr-backup-layout .hr-section', [pane(12), pane(8)]);
  savePosition(main, second);
  main.hidden = true;
  savePosition(main, first);
  restorePosition(main, first);
  assert.equal(main.scrollTop, 23);
  main.hidden = false;

  const sections = [pane(), pane()];
  panes.set('.hr-backup-layout .hr-section', sections);
  restorePosition(main, first);
  assert.deepEqual([main.scrollTop, main.scrollLeft], [81, 17]);
  assert.deepEqual(sections, [pane(), pane(42, 9)]);
  restorePosition(main, second);
  assert.deepEqual([main.scrollTop, main.scrollLeft], [23, 0]);
  assert.deepEqual(sections, [pane(12), pane(8)]);
  restorePosition(main);
  assert.deepEqual([main.scrollTop, main.scrollLeft], [0, 0]);
  settled();
});

test('late packages finish restoring without disturbing the machine list or later scrolling', (t) => {
  const { main, panes, mutate, settled } = viewport(t);
  const entry = {};
  panes.set('.hr-machines', [pane(120)]);
  panes.set('.hr-versions', [pane(760, 20)]);
  savePosition(main, entry);
  const machines = pane();
  panes.set('.hr-machines', [machines]);
  panes.delete('.hr-versions');
  restorePosition(main, entry);
  assert.equal(machines.scrollTop, 120);
  machines.scrollTop = 31;

  // The first batch has arrived, but the saved row is not reachable yet.
  let limit = 200, top = 0;
  const packages = {
    get scrollTop() { return top; },
    set scrollTop(value) { top = Math.min(value, limit); },
  };
  panes.set('.hr-versions', [packages]);
  mutate();
  assert.equal(packages.scrollTop, 200);
  limit = 900;
  mutate();
  assert.deepEqual([packages.scrollTop, packages.scrollLeft], [760, 20]);
  assert.equal(machines.scrollTop, 31);
  settled();
  packages.scrollTop = 11;
  mutate();
  assert.equal(packages.scrollTop, 11);
});

test('user input, navigation, cancellation and timeout all release a pending restore', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { main, panes, listeners, mutate, settled } = viewport(t);
  const entry = {};
  panes.set('.sv-list', [pane(164)]);
  savePosition(main, entry);
  for (const reason of ['pointerdown', 'wheel', 'keydown', 'touchstart', 'navigate', 'cancel', 'timeout']) {
    panes.clear();
    restorePosition(main, entry);
    assert.ok(listeners.size, 'waiting for list before ' + reason);
    if (reason === 'navigate') restorePosition(main, {});
    else if (reason === 'cancel') cancelRestore();
    else if (reason === 'timeout') t.mock.timers.tick(3000);
    else listeners.get(reason)();
    settled();
    const list = pane(6);
    panes.set('.sv-list', [list]);
    mutate();
    assert.equal(list.scrollTop, 6, reason);
  }
});
