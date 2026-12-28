import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { JSDOM, VirtualConsole } from 'jsdom';
import { createAtlas } from '../server.mjs';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('a packaged release opens Overview after sign-in and reload and bounds stale-tab refreshes', async t => {
  const origin = 'https://atlas.invalid';
  const server = createAtlas({ PVE_URL: 'https://pve.invalid', PUBLIC_ORIGIN: origin });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const getPage = fetch;
  const username = 'reader@pam';
  const errors = [], accounts = [], activity = [];
  let failOnce = false;
  let signedIn = false, boots = 0, url = new URL(origin), storage = {}, release = version;
  t.mock.method(globalThis, 'fetch', async (path, options) => {
    switch (new URL(path, location.href).pathname) {
      case '/api/session':
        if (failOnce) {
          failOnce = false;
          return Response.json({}, { status: 503 });
        }
        return signedIn ? Response.json({ username }) : Response.json({}, { status: 401 });
      case '/api/login':
        signedIn = true;
        return Response.json({ username });
      case '/api/config':
        // Like server.mjs, only authenticated config reports the package release.
        if (!signedIn) return Response.json({ atlas: true });
        accounts.push(options.headers['X-Atlas-Account']);
        return Response.json({ atlas: true, atlasVersion: release, persistWorkspace: false, protectedIds: [] });
      case '/api/activity':
      case '/api/idle':
        activity.push(path);
        return Response.json({ minutes: 0 });
      case '/api/resources':
        boots++;
        return Response.json([{ type: 'node', node: 'lab', status: 'online' }]);
      case '/api/tasks':
      case '/api/history': return Response.json([]);
      case '/api/addresses': return Response.json({ rows: [], gateways: [], checkedAt: Date.now() });
      default:
        errors.push(path);
        return Response.json({}, { status: 500 });
    }
  });

  const phases = ['login', 'restore', 'reload', 'stale', 'guard'];
  for (const phase of phases) {
    // Simulate a gateway updated one patch ahead of the browser's cached HTML.
    if (phase === 'stale') release = version.replace(/\d+$/, patch => Number(patch) + 1);
    const page = await getPage(`http://127.0.0.1:${server.address().port}${url.pathname}${url.search}`);
    assert.equal(page.status, 200);
    const virtualConsole = new VirtualConsole().on('jsdomError', error => errors.push(error.message));
    const entry = await page.text();
    assert.ok(!entry.includes(version));
    // The mock login has no real server cookie. Model the signed-in document
    // verified against an actual session in test/server.mjs.
    const html = signedIn ? entry.replace('<html ', `<html data-atlas-version="${version}" `)
      .replaceAll('/assets/login/', '/assets/' + version + '/') : entry;
    const { window } = new JSDOM(html, { url: url.href, pretendToBeVisual: true, virtualConsole });
    try {
      window.matchMedia = query => Object.assign(new window.EventTarget(), { matches: query.includes(': reduce') });
      window.ResizeObserver = class { observe() {} disconnect() {} };
      window.HTMLElement.prototype.scrollIntoView = () => {};
      window.HTMLDialogElement.prototype.close = function () { this.open = false; };
      let redirect;
      const location = Object.assign(new URL(url), { replace(path) { redirect = new URL(path, url); } });
      Object.assign(globalThis, { window, location, BroadcastChannel: undefined });
      for (const key of ['document', 'localStorage', 'sessionStorage', 'history', 'Event', 'FormData',
        'HTMLElement', 'AbortController', 'MutationObserver', 'ResizeObserver', 'matchMedia', 'innerHeight', 'innerWidth'])
        globalThis[key] = window[key];
      for (const key of ['requestAnimationFrame', 'cancelAnimationFrame', 'getComputedStyle'])
        globalThis[key] = window[key].bind(window);
      localStorage.setItem('atlas.refresh', '0');
      Object.assign(sessionStorage, storage);
      assert.equal(document.documentElement.dataset.atlasVersion, signedIn ? version : undefined);
      assert.equal(document.querySelector('script[type=module]').src, origin + '/assets/' + (signedIn ? version : 'login') + '/app.js');
      // Simulate one read during a restart without repeating the sign-in.
      let retry;
      const shown = new Promise(resolve => window.addEventListener('pageshow', resolve, { once: true }));
      if (phase === 'restore') {
        failOnce = true;
        const schedule = window.setTimeout.bind(window);
        window.setTimeout = (fn, ms, ...args) => {
          if (ms !== 1500) return schedule(fn, ms, ...args);
          retry = fn;
        };
      }
      await import('../public/app.js?' + phase);
      await nextTurn();
      if (phase === 'restore') {
        assert.match(document.querySelector('#root').textContent, /Reconnecting/);
        assert.equal(redirect, undefined);
        await shown;
        await retry();
        await nextTurn();
      }
      if (phase === 'login') {
        assert.equal(document.querySelector('.authhead .brand')?.textContent, 'Atlas');
        assert.equal(document.querySelector('.atlas-version'), null);
        const form = document.querySelector('#sign');
        assert.ok(form, document.body.textContent.trim());
        form.elements.username.value = username;
        form.elements.password.value = 'mock';
        form.requestSubmit();
        await nextTurn();
      }
      assert.deepEqual(errors, []);
      if (phase === 'login' || phase === 'stale') {
        assert.equal(redirect?.origin, origin);
        assert.ok(redirect.searchParams.get('atlasRefresh')?.startsWith(release + '-'));
        url = redirect;
        continue;
      }
      assert.equal(redirect, undefined, phase + ' tried to reload release ' + release);
      if (phase === 'guard') {
        const link = document.querySelector('#root .loading a[href]');
        assert.match(link?.textContent, /Retry/);
        assert.equal(link.origin, origin);
        assert.ok(new URL(link.href).searchParams.get('atlasRefresh')?.startsWith(release + '-'));
        assert.equal(document.querySelector('#main'), null);
        continue;
      }
      url = new URL(window.location.href);
      assert.equal(url.searchParams.has('atlasRefresh'), false);
      assert.equal(sessionStorage.getItem('atlas.loginRefresh'), null);
      assert.equal(document.querySelector('aside .atlas-version')?.textContent, 'v' + version);
      assert.ok(document.querySelector('aside [data-page=overview][aria-current=page]:enabled'));
      assert.equal(document.querySelector('#main[data-page=overview]:not([hidden]) h1')?.textContent, 'Overview');
    } finally {
      storage = { ...sessionStorage };
      window.close();
    }
  }
  assert.deepEqual(accounts, phases.map(() => encodeURIComponent(username)));
  assert.deepEqual(activity, ['/api/activity', '/api/idle']);
  assert.equal(boots, 2);
});
