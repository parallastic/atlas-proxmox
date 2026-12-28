import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:https';
import { createServer as local } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, firefox } from 'playwright';
import { createAtlas } from '../server.mjs';
import { testLayouts } from './layouts.mjs';
import { testEditor } from './editor.mjs';
import { testFolders } from './folders.mjs';
import { testPackages } from './packages.mjs';
import { testPreferences } from './preferences.mjs';
import { testInsights } from './insights.mjs';

const version = JSON.parse(readFileSync(new URL('../package.json',import.meta.url))).version;
const base = { cpu: .1, maxcpu: 2, mem: 1e9, maxmem: 4e9, disk: 2e9, maxdisk: 16e9, uptime: 7200 };
const nodes = ['north', 'south'].map(node => ({ ...base, maxcpu: node === 'north' ? 16 : 8, node, type: 'node', status: 'online' }));
const guests = nodes.map(({node},i) => ({ ...base,
  cpu: i ? .03 : .01, maxcpu: i ? 1 : 8,
  mem: (i ? 1 : 4) * 2 ** 30, maxmem: (i ? 2 : 16) * 2 ** 30, vmid: 101 + i, name: i ? 'cache' : 'web', node, type: 'lxc', status: 'running' }));
let count = 1;
const folder = mkdtempSync(join(tmpdir(), 'atlas-browser-'));
const key = join(folder, 'test.key'), cert = join(folder, 'test.pem');
const listen = async server => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return '127.0.0.1:' + server.address().port;
};
const close = server => { server?.close(); server?.closeAllConnections(); };
let upstream, proxy, atlas;
const faults = [];
async function launch() {
  execFileSync('openssl', ['req','-new','-newkey','rsa:2048','-x509','-nodes','-days','1','-subj',
    '/CN=localhost','-addext','subjectAltName=IP:127.0.0.1','-keyout',key,'-out',cert],{stdio:'ignore'});
  upstream = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, async (req,res) => {
    const url = new URL(req.url, 'https://localhost');
    const path = url.pathname.slice('/api2/json'.length);
    const send = data => { res.setHeader('Content-Type','application/json'); res.end(JSON.stringify({data})); };
    if (path === '/access/ticket' && req.method === 'POST') {
      let data = '';
      for await (const chunk of req) data += chunk;
      const username = new URLSearchParams(data).get('username');
      return send({ username, ticket: 'PVE:' + username + ':00000000::fixture', CSRFPreventionToken:'test' });
    }
    if (req.method === 'GET') {
      if (path === '/cluster/resources') return send([...nodes.slice(0,count), ...guests.slice(0,count)]);
      if (path === '/cluster/tasks') return send([]);
      if (path === '/access/permissions') return send({});
      if (path.endsWith('/rrddata')) return send([0,1,2].map(i => ({ time: Math.floor(Date.now()/1000) - (2-i)*60,
        cpu: .1, mem: 1e9+i*1e8, maxmem: 4e9, disk: 2e9+i*1e7 })));
    }
    faults.push(req.method + ' ' + path);
    res.writeHead(404); res.end();
  });
  const pve = 'https://' + await listen(upstream);
  proxy = local((req,res) => atlas.emit('request',req,res));
  const origin = 'http://' + await listen(proxy);
  // Each scenario gets the real limiter and its own empty session store.
  // A complete run signs in eight times from the same loopback address.
  return function startScenario() {
    close(atlas);
    atlas = createAtlas({ PUBLIC_ORIGIN:origin, PVE_URL:pve, PVE_CA_FILE:cert,
      ATLAS_FILE_POLICY:join(folder, 'file-access.json'), ENABLE_POWER:'1', ENABLE_CONSOLE:'1', PERSIST_WORKSPACE:'1' });
    return origin;
  };
}

async function installedUpdate(page, withDialog) {
  if (withDialog) {
    await page.click('aside [data-action=settings]');
    await page.fill('#prefSearch', 'limits');
  }
  // Only the mounted tab sees a changed version. The next document boots
  // from the unmodified fixture so it can check the real session again.
  const next = (Number(version.split('.')[0]) + 1) + '.0.0';
  await page.route('**/api/config', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), atlasVersion: next } });
  }, { times: 1 });
  const documents = [];
  const record = req => {
    if (req.isNavigationRequest() && req.frame() === page.mainFrame()) documents.push(req.url());
  };
  page.on('request', record);
  const focus = async () => {
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    if (withDialog) {
      await page.waitForSelector('#refreshPending:not([hidden])');
      assert.equal(await page.inputValue('dialog.preferences[open] #prefSearch'), 'limits');
      assert.equal(documents.length, 0);
      await page.click('#overlay [data-action=close]');
    }
  };
  await Promise.all([page.waitForEvent('load'), focus()]);
  await page.waitForSelector('html[data-atlas-version="' + version + '"] .fleet-table tr[data-id="101"]');
  page.off('request', record);
  assert.equal(documents.length, 1);
  assert.doesNotMatch(page.url(), /atlasRefresh/);
}

async function dashboard(page, multi) {
  count = multi ? 2 : 1;
  await page.addInitScript(() => localStorage.setItem('atlas.refresh','0'));
  await page.goto('/');
  assert.equal(await page.locator('html').getAttribute('data-atlas-version'), null);
  const login = async () => {
    await page.fill('#sign [name=username]', 'root@pam');
    await page.fill('#sign [name=password]', 'browser-test');
    await page.press('#sign [name=password]', 'Enter');
    await page.waitForSelector('.fleet-table tbody tr[data-id="101"]');
    assert.equal(await page.locator('html').getAttribute('data-atlas-version'),version);
    assert.doesNotMatch(page.url(), /atlasRefresh/);
  };
  await login();
  const previous = await page.request.get('/assets/4.9.10/app.js', { maxRedirects:0 });
  assert.equal(previous.status(),307);
  assert.equal(previous.headers().location, '/assets/' + version + '/app.js');
  // Simulate a stale document in front of a newly upgraded server.
  await page.route('**/', async route => {
    const res = await route.fetch();
    await route.fulfill({ response:res, body:(await res.text()).replace('data-atlas-version="' + version + '"','data-atlas-version="4.9.10"') });
  }, {times:1});
  await page.reload({waitUntil:'commit'});
  await page.waitForSelector('html[data-atlas-version="' + version + '"] .fleet-table tr[data-id="101"]');
  if (multi) await page.waitForSelector('.fleet-table tr[data-id="102"]');
  const click = s => page.click(s);
  const closeModal = () => click('#overlay [data-action=close]');
  const settings = async action => {
    await click('aside [data-action=settings]');
    await click('[data-pref-nav=' + (action === 'groups' ? 'workspace' : 'system') + ']');
    await click('#overlay [data-action=' + action + ']');
  };
  const sort = (key, unit) => click(`.fleet-table [data-sort-key=${key}][data-unit=${unit}]`);
  const ids = () => page.locator('.fleet-table tbody tr[data-id]').evaluateAll(rows => rows.map(r => r.dataset.id));
  const web = page.locator('.fleet-table tr[data-id="101"]');
  const memory = web.locator('.fleet-memory');
  const ram = await memory.innerText();
  assert.match(ram, /25%\s*4 GiB \/ 16 GiB/);
  await sort('cpu','guest');
  assert.deepEqual(await ids(), multi ? ['102','101'] : ['101']);
  await sort('cpu','host');
  assert.deepEqual(await ids(), multi ? ['101','102'] : ['101']);
  assert.equal(await web.locator('.fleet-load').first().locator('span').last().textContent(), '0.5%');
  if (multi) assert.equal(await page.locator('.fleet-table tr[data-id="102"] .fleet-load').first().locator('span').last().textContent(), '0.38%');
  if (multi) {
    // The original action must stay under the pointer until it leaves the controls.
    const live = value => page.evaluate(rate => {
      localStorage.setItem('atlas.refresh', rate);
      window.dispatchEvent(new StorageEvent('storage', {key:'atlas.refresh'}));
    }, value);
    const original = guests[0].cpu;
    await web.locator('.fleet-console').hover();
    try {
      guests[0].cpu = .002;
      await live('1');
      await web.locator('.fleet-load[title^="Host CPU 0.1%"]').waitFor();
      assert.deepEqual(await ids(), ['101','102']);
      await page.mouse.move(0, 0);
      await page.waitForSelector('.fleet-table tbody tr[data-id="102"]:first-child');
    } finally {
      await live('0');
      guests[0].cpu = original;
    }
  }
  await sort('mem','percent');
  assert.deepEqual(await ids(), multi ? ['102','101'] : ['101']);
  await sort('mem','amount');
  assert.deepEqual(await ids(), multi ? ['101','102'] : ['101']);
  assert.equal(await memory.innerText(), ram);
  for (const width of [1110, 900, 390]) {
    await page.setViewportSize({width,height:844});
    assert.ok(await memory.locator('small').isVisible());
    assert.equal(await memory.locator('small').textContent(), '4 GiB / 16 GiB');
    assert.ok(await page.locator('.fleet .scroll').evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'Table fits ' + width);
  }
  await sort('cpu', 'guest');
  await page.setViewportSize({width:1440,height:900});
  await click('[data-action=trends]');
  await page.waitForSelector('.trend-list svg');
  await page.selectOption('.resource-trends [aria-label="Rank by"]', 'disk');
  await page.waitForSelector('.trend-list svg');
  await closeModal();
  await settings('groups');
  await page.fill('.collections [name=title]', 'Media');
  await page.check('.collection-members input[value="0"]');
  await click('.collections [type=submit]');
  await page.waitForSelector('[data-open="0"]');
  await closeModal();
  await page.selectOption('#state','group-0');
  assert.equal(await page.locator('.fleet-table tbody tr[data-id]').count(),1);
  await page.selectOption('#state','all');
  await settings('alerts');
  await click('[data-maintenance="0"]');
  await page.waitForSelector('.maintenance-row:has-text("Paused until")');
  await click('[data-maintenance="0"]');
  await page.waitForSelector('.maintenance-row:has-text("north") select');
  await closeModal();
  await settings('diagnostics');
  const snapshot = await page.textContent('.snapshot');
  assert.equal(JSON.parse(snapshot).nodes,count);
  assert.doesNotMatch(snapshot,/north|web"|pam|cache|south|127\.0\.0\.1/);
  await closeModal();
  await installedUpdate(page, multi);
  await page.keyboard.press('Control+k');
  await page.fill('#find','web');
  assert.equal(await page.locator('.quick-action').count(),4);
  await click('.quick-action[data-kind=reboot]');
  await page.waitForSelector('#confirm[open]');
  await click('#confirm [data-action=cancel]');
  await page.route('**/api/terminal', route => route.fulfill({ json:{ id:'fixture' } }));
  let terminal;
  await page.routeWebSocket('**/api/terminal/ws*', ws => {
    terminal = ws;
    ws.send('ready');
    ws.onMessage(data => {
      if (typeof data === 'string' && data.includes('flow')) ws.send(Buffer.from('root@web:~# '));
    });
  });
  await click('header [data-action=search]');
  await page.fill('#find','web');
  await click('.quick-action[data-kind=console]');
  await page.waitForSelector('.ac-target', {state:'attached'});
  await page.waitForSelector('.xterm-screen');
  assert.equal(await page.locator('.ac-switch h2').first().textContent(),'web');
  if (multi) {
    await page.waitForSelector('.xterm-rows:has-text("web")');
    await page.selectOption('.ac-target', '102');
    await page.waitForSelector('.ac-switch h2:has-text("cache")');
    assert.equal(await page.locator('dialog.atlas-ask[open]').count(),0);
    await page.waitForSelector('.xterm-rows:has-text("web")');
    terminal.send(Buffer.from('long-job\\r\\nworking'));
    await page.waitForSelector('.xterm-rows:has-text("working")');
    await page.selectOption('.ac-target', '101');
    await page.waitForSelector('dialog.atlas-ask[open]');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('.ac-switch h2').first().textContent(),'cache');
  }
  await click('aside [data-page=overview]');
  // A console still running behind Overview must also delay a refresh.
  await page.route('**/api/config', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), atlasVersion: version + '0' } });
  }, { times: 1 });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.locator('#refreshPending').filter({ hasText: 'Close your consoles' }).waitFor();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.waitForSelector('#refreshPending[hidden]', { state: 'attached' });
  assert.equal(await page.locator('.xterm-screen').count(), 1);
  await page.setViewportSize({width:390,height:844});
  await page.waitForSelector('.fleet-table tr[data-id="101"]');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  await page.setViewportSize({width:1440,height:900});
  await click('aside [data-action=logout]');
  await page.waitForSelector('#sign');
  await login();
  assert.equal(await page.locator('#state [value=group-0]').count(),1);
  if (multi) {
    // A gateway restart loses the in-memory session. Do not replay credentials.
    await page.context().clearCookies();
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  } else await click('aside [data-action=logout]');
  await page.waitForSelector('#sign');
  assert.deepEqual(faults,[]);
}

const cases = {
  single: page => dashboard(page,false),
  multi: page => dashboard(page,true),
  layouts: testLayouts,
  editor: testEditor,
  folders: testFolders,
  packages: testPackages,
  insights: testInsights,
  preferences: testPreferences,
};
try {
  for (const key of process.argv.slice(2)) assert.ok(Object.hasOwn(cases,key), 'Unknown scenario ' + key);
  const startScenario = await launch();
  for (const engine of [chromium,firefox]) {
    const browser = await engine.launch(engine === chromium && process.env.ATLAS_TEST_CHROMIUM
      ? { executablePath:process.env.ATLAS_TEST_CHROMIUM, args:['--disable-gpu'] } : {});
    try {
      for (const [name,test] of Object.entries(cases)) {
        if (process.argv.length > 2 && !process.argv.slice(2).includes(name)) continue;
        const baseURL = startScenario();
        const page = await browser.newPage({baseURL,viewport:{width:1440,height:900}});
        const errors = [];
        page.setDefaultTimeout(9000);
        page.on('pageerror', err => errors.push(err.message));
        page.on('request', req => { if (!req.url().startsWith(baseURL) && /^https?:/.test(req.url())) errors.push('Unexpected external request'); });
        try {
          await test(page);
          assert.deepEqual(errors,[]);
          console.log(engine.name(),name,'passed');
        } catch (error) {
          console.error(engine.name(),name,errors,faults, (await page.locator('body').innerText()).slice(-460));
          throw error;
        } finally { await page.close(); }
      }
    } finally { await browser.close(); }
  }
} finally {
  close(proxy); close(atlas); close(upstream);
  rmSync(folder,{force:true,recursive:true});
}
