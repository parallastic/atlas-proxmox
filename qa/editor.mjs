import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

// Run on a fresh page with the real Atlas static files, CSP, CSS and syntax
// worker. All API requests stay in this test. No host, key or account needed.
export async function testEditor(page) {
  const original = '\uFEFF{"name":"<img src=x>","size":9007199254740993,"active":true}\r\n';
  const node = 'north';
  const config = { atlas: true, hostAccess: true, sftpEnabled: true, protectedIds: [], configuredNodes: [node], persistWorkspace: false };
  const resources = [
    { type: 'node', node, status: 'online' },
    { type: 'lxc', node, vmid: 101, name: 'web', status: 'running' },
  ].map(r => ({ ...r, cpu: 0.2, maxcpu: 4, mem: 2 ** 30, maxmem: 2 ** 32, uptime: 5000 }));
  const mock = {
    session: { username: 'root@pam' }, config, resources, tasks: [], history: [],
    'atlas-release': { status: 'disabled' }, idle: { minutes: 0 },
    addresses: { rows: [], gateways: [], checkedAt: Date.now() },
    'sftp/targets': { ids: [], hosts: [{ node, session: true, containers: [101] }] },
    'sftp/connect': { cwd: '/' },
    'sftp/list': { cwd: '/', entries: [{ name: 'app.json', type: 'file', size: Buffer.byteLength(original) }] },
    'sftp/read': { data: Buffer.from(original).toString('base64'), revision: 'original' },
    'sftp/copy': { ok: true },
    'sftp/write': { revision: 'committed' },
  };
  const mutations = [];
  // The mock session has no real terminal cookie. Serve the same local font.
  await page.route('**/terminal/mono.woff2', route => route.fulfill({
    path: fileURLToPath(new URL('../node_modules/@fontsource/jetbrains-mono/files/jetbrains-mono-latin-400-normal.woff2', import.meta.url)),
    contentType: 'font/woff2',
  }));
  await page.route('**/api/**', async route => {
    const key = new URL(route.request().url()).pathname.slice(5);
    if (key === 'sftp/copy' || key === 'sftp/write') mutations.push({ key, ...route.request().postDataJSON() });
    await route.fulfill({ json: mock[key] ?? {} });
  });
  await page.setViewportSize({ width: 1366, height: 860 });
  await page.goto('/');
  await page.click('aside [data-page=files]');
  await page.click('.ex-machine[data-id="101"]');
  await page.click('.fileline[title="app.json"]');
  const area = page.locator('[data-part=editor]');
  await page.waitForSelector('.ed-painted .syn-property');
  assert.equal(await page.locator('.syn-number').textContent(), '9007199254740993');
  assert.equal(await page.locator('.ed-code img').count(), 0);
  await page.click('[data-ed=format]');
  assert.match(await area.inputValue(), /^\{\n  "name"/);
  await area.press('Control+z');
  assert.equal(await area.inputValue(), original.slice(1).replace('\r\n', '\n'));
  await page.click('[data-ed=format]');
  await area.press('Control+f');
  const query = page.locator('.ed-find input');
  await query.fill('size');
  await query.press('Escape');
  assert.equal(await area.evaluate(a => a.value.slice(a.selectionStart, a.selectionEnd)), 'size');
  await area.press('Control+s');
  const dialog = page.locator('.atlas-ask[open]');
  await dialog.waitFor();
  assert.equal(await dialog.locator('.ed-diff img').count(), 0);
  assert.match(await dialog.locator('.ed-diff').textContent(), /<img src=x>/);
  await dialog.locator('.thin').click();
  assert.deepEqual(mutations, []);
  await page.click('[data-part=save]');
  await dialog.locator('input[type=checkbox]').check();
  await dialog.locator('.primary').click();
  await page.waitForFunction(() => document.querySelector('.ed-state')?.textContent === 'Editing');
  assert.deepEqual(mutations.map(m => m.key), ['sftp/copy', 'sftp/write']);
  assert.match(mutations[0].destination, /^\/app\.json\.atlas-\d+\.bak$/);
  assert.equal(mutations[1].revision, 'original');
  assert.equal(Buffer.from(mutations[1].data, 'base64').toString(),
    '\uFEFF' + (await area.inputValue()).replaceAll('\n', '\r\n'));

  await area.fill('{}');
  await area.press('Home');
  await area.press('ArrowRight');
  await area.press('Enter');
  assert.equal(await area.inputValue(), '{\n  \n}');
  await area.press('Tab');
  assert.equal(await area.inputValue(), '{\n    \n}');
  await area.press('Shift+Tab');
  assert.equal(await area.inputValue(), '{\n  \n}');
  await area.press('Escape');
  await area.press('Tab');
  assert.ok(await area.evaluate(a => document.activeElement !== a));
  await area.fill(JSON.stringify(Array.from({ length: 90 }, (_, n) => ({ n, line: 'x'.repeat(300) })), null, 2));
  await page.waitForFunction(() => document.querySelectorAll('.ed-painted .syn-number').length === 90);
  await page.setViewportSize({ width: 390, height: 750 });
  await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
  await area.evaluate(a => { a.scrollLeft = 100; a.scrollTop = 900; });
  await page.waitForFunction(() => {
    const layer = document.querySelector('.ed-code pre');
    const a = document.querySelector('[data-part=editor]');
    const p = layer.getBoundingClientRect(), q = a.getBoundingClientRect();
    return a.scrollTop > 0 && a.scrollLeft > 0 && Math.abs(p.y + a.scrollTop - q.y) < 1 &&
      Math.abs(p.x + a.scrollLeft - q.x) < 1;
  });
  assert.ok(await page.locator('.fileedit').evaluate(e => e.scrollWidth <= e.clientWidth + 1));
  const large = 'x'.repeat(2000);
  await area.fill(large);
  assert.equal(await area.inputValue(), large);
  assert.equal(await page.locator('.ed-painted').count(), 0);
  assert.match(await page.locator('.ed-hint').textContent(), /long lines/);
}
