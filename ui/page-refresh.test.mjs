import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { watchPage } from '../public/page-refresh.js';

function fixture(t) {
  const { window } = new JSDOM('<div id="pending" hidden></div>', { pretendToBeVisual: true });
  const { document } = window;
  const visits = [], syncs = [];
  const location = {
    href: 'https://atlas.invalid/?keep=1#here',
    replace(url) { visits.push(new URL(url)); },
  };
  Object.assign(globalThis, { window, document, location, AbortController: window.AbortController });
  const notice = document.getElementById('pending');
  let tick, retry, reads = 0;
  window.setInterval = (fn, ms) => { assert.equal(ms, 60000); tick = fn; return 1; };
  window.clearInterval = () => { tick = null; };
  window.setTimeout = (fn, ms) => { assert.equal(ms, 2000); retry = fn; return 2; };
  window.clearTimeout = () => { retry = null; };
  const state = {
    config: { atlasVersion: '5.1.1' }, visits, notice, syncs,
    get reads() { return reads; },
    tick: () => tick?.(),
    retry: () => retry?.(),
    event: name => window.dispatchEvent(new window.Event(name)),
    hidden(value) {
      Object.defineProperty(document, 'hidden', { configurable: true, value });
      document.dispatchEvent(new window.Event('visibilitychange'));
    },
  };
  state.stop = watchPage({
    version: '5.1.1',
    readConfig: async () => { reads++; return state.config; },
    blocked: () => state.reason,
    sync: (config, resumed) => syncs.push([config, resumed]),
    notice,
  });
  t.after(() => { state.stop(); window.close(); });
  return state;
}

test('the visible timer syncs settings and only replaces the page for an installed version change', async t => {
  const tab = fixture(t);
  tab.config.latest = '6.0.0';
  await tab.tick();
  assert.deepEqual(tab.syncs, [[tab.config, false]]);
  tab.config = { atlasVersion: 'invalid' };
  await tab.tick();
  assert.equal(tab.visits.length, 0);
  tab.config = { atlasVersion: '5.1.2' };
  tab.hidden(true);
  await tab.tick();
  assert.equal(tab.reads, 2);
  tab.hidden(false);
  tab.event('focus');
  await settle();
  tab.event('focus');
  await tab.tick();
  assert.equal(tab.reads, 3);
  assert.equal(tab.visits.length, 1);
  const [url] = tab.visits;
  assert.equal(url.origin, 'https://atlas.invalid');
  assert.equal(url.hash, '#here');
  assert.equal(url.searchParams.get('keep'), '1');
  assert.match(url.searchParams.get('atlasRefresh'), /^5\.1\.2-\d+$/);
});

test('a blocked tab rechecks local work and loses its pending reload on logout or a rollback', async t => {
  const tab = fixture(t);
  tab.reason = 'Finish this transfer.';
  tab.config = { atlasVersion: '5.1.2' };
  await tab.tick();
  assert.equal(tab.notice.hidden, false);
  assert.match(tab.notice.textContent, /Finish this transfer/);
  tab.reason = 'Save your draft.';
  tab.retry();
  assert.match(tab.notice.textContent, /Save your draft/);
  tab.config = { atlasVersion: '5.1.1' };
  await tab.tick();
  assert.equal(tab.notice.hidden, true);
  tab.retry();
  assert.equal(tab.visits.length, 0);
  tab.config = { atlasVersion: '5.1.2' };
  await tab.tick();
  tab.stop();
  tab.reason = '';
  tab.retry();
  tab.event('focus');
  await settle();
  assert.equal(tab.notice.hidden, true);
  assert.equal(tab.visits.length, 0);
});

test('offline checks, hidden completions and late replies after sign-out never navigate', async t => {
  const tab = fixture(t);
  tab.config = Promise.reject(new TypeError('offline'));
  await tab.tick();
  tab.config = { atlasVersion: '5.1.2' };
  tab.event('online');
  tab.hidden(true);
  await settle();
  tab.hidden(false);
  tab.stop();
  await settle();
  assert.equal(tab.reads, 3);
  assert.deepEqual(tab.syncs, []);
  assert.deepEqual(tab.visits, []);
});
