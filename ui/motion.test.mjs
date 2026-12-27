import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { pageMotion, stopPageSwitch, switchPage } from '../public/motion.js';

function workspace(t, reduced = false) {
  const { window } = new JSDOM('<section><main id="main"></main><div id="desk"></div><div id="files"></div></section>',
    { pretendToBeVisual: true });
  globalThis.document = window.document;
  globalThis.matchMedia = () => ({ matches: !reduced });
  t.after(() => {
    stopPageSwitch();
    window.close();
    delete globalThis.document;
    delete globalThis.matchMedia;
  });
  const effects = [], transitions = [];
  window.HTMLElement.prototype.animate = function (frames, options) {
    const effect = { id: this.id, frames, options, cancel() { this.canceled = true; } };
    effects.push(effect);
    return effect;
  };
  document.startViewTransition = update => {
    const end = Promise.withResolvers();
    const transition = {
      update, ready: Promise.resolve(), finished: end.promise,
      finish: end.resolve, skipTransition() { this.skipped = true; end.resolve(); },
    };
    transitions.push(transition);
    return transition;
  };
  const area = document.querySelector('section');
  const render = route => pageMotion(area, route, 'one');
  render('overview');
  effects.length = 0;
  return { area, render, effects, transitions };
}

test('only the last page change may commit, even if a skipped callback runs late', async t => {
  const { area, render, effects, transitions } = workspace(t);
  const commits = [];
  for (const route of ['updates', 'files']) {
    switchPage(area, () => { commits.push(route); render(route); });
  }
  const [first, last] = transitions;
  assert.ok(first.skipped);
  assert.equal(area.querySelector('[data-atlas-surface]').id, 'main');
  last.update();
  first.update();
  await first.finished;
  assert.deepEqual(commits, ['files']);
  assert.deepEqual([...area.querySelectorAll('[data-atlas-surface]')].map(el => el.id), ['files']);
  render('files');
  assert.equal(effects.length, 0);
  last.finish();
  await last.finished;
  assert.equal(document.querySelector('[data-atlas-switch], [data-atlas-surface]'), null);
});

test('logout invalidates queued navigation, including capture callbacks that have not run', t => {
  const { area, transitions } = workspace(t);
  switchPage(area, () => assert.fail('stale navigation'));
  stopPageSwitch();
  transitions[0].update();
  assert.ok(transitions[0].skipped);
  assert.equal(document.querySelector('[data-atlas-switch], [data-atlas-surface]'), null);
});

test('without native snapshots the active surface animates once and terminals stay stationary', t => {
  const { area, render, effects } = workspace(t);
  delete document.startViewTransition;
  switchPage(area, () => render('consoles'));
  render('consoles');
  assert.equal(effects.length, 1);
  assert.equal(effects[0].id, 'desk');
  assert.equal(effects[0].frames.translate, undefined);
  document.startViewTransition = () => { throw new Error('capture unavailable'); };
  switchPage(area, () => render('files'));
  assert.ok(effects[0].canceled);
  assert.equal(effects[1].id, 'files');
  assert.equal(document.querySelector('[data-atlas-switch], [data-atlas-surface]'), null);
});

test('reduced motion commits synchronously without capturing or animating', t => {
  const { area, render, effects, transitions } = workspace(t, true);
  let applied = false;
  switchPage(area, () => { render('files'); applied = true; });
  assert.ok(applied);
  assert.equal(transitions.length, 0);
  assert.equal(effects.length, 0);
});
