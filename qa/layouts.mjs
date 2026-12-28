import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

// Two synthetic nodes sharing a Proxmox inventory. Tie every read to the SFTP
// channel that opened it, including restored panes and reused explorer slots.
export async function testLayouts(page) {
  const hosts = ['north', 'south'].map((node, i) => ({ node, session: true, containers: [101 + i] }));
  const resources = hosts.flatMap(({ node, containers }, i) => [
    { node, type: 'node', status: 'online' },
    { node, type: 'lxc', vmid: containers[0], name: i === 0 ? 'web' : 'media', status: 'running' },
  ]).map(g => ({ ...g, cpu: 0.2, maxcpu: 4, mem: 2 ** 30, maxmem: 2 ** 32, uptime: 5900 }));
  const responses = {
    session: { username: 'root@pam' }, resources, tasks: [], history: [],
    config: { atlas: true, protectedIds: [], hostAccess: true, sftpEnabled: true,
      configuredNodes: ['north', 'south'], persistWorkspace: true },
    'atlas-release': { status: 'disabled' }, idle: { minutes: 0 },
    addresses: { rows: [], gateways: [], checkedAt: Date.now() },
    'sftp/targets': { ids: [], hosts },
  };
  const channels = new Map(), errors = [];
  await page.route('**/terminal/mono.woff2', route => route.fulfill({
    path: fileURLToPath(new URL('../node_modules/@fontsource/jetbrains-mono/files/jetbrains-mono-latin-400-normal.woff2', import.meta.url)),
    contentType: 'font/woff2',
  }));
  await page.route('**/api/**', async route => {
    const key = new URL(route.request().url()).pathname.slice(5);
    const { pane = 'main', vmid, path } = route.request().postDataJSON() ?? {};
    let json = responses[key] ?? {};
    if (key === 'sftp/close') channels.delete(pane);
    if (key === 'sftp/connect') {
      channels.set(pane, vmid);
      json = { cwd: '/' };
    }
    if (key === 'sftp/list' || key === 'sftp/read') {
      if (channels.get(pane) !== vmid) errors.push('Wrong session on ' + pane);
      const name = vmid === 'lxc:101' ? 'site files' : 'host logs';
      if (path !== '/' && !path.startsWith('/' + name)) errors.push('Unexpected path on ' + vmid);
      json = key === 'sftp/read'
        ? { data: Buffer.from('private file body').toString('base64'), revision: 'test' }
        : { cwd: path, entries: path === '/' ? [{ name, type: 'dir' }] : [{ name: 'demo.txt', type: 'file', size: 17 }] };
    }
    await route.fulfill({ json });
  });
  const panes = page.locator('.xf-grid > .xf-pane');
  const selector = '[data-part=fileGuest]';
  const first = panes.nth(0), second = panes.nth(1);
  const dialog = page.locator('#overlay[open] .collections');
  const readLayouts = () => page.evaluate(() => JSON.parse(localStorage.getItem('atlas.layouts.root@pam')));
  const fields = async p => {
    await p.locator('.fileline[title="demo.txt"]').waitFor();
    const options = await p.locator(selector + ' option').evaluateAll(all => all.map(o => o.value));
    for (const id of ['node:north', 'node:south', '101', '102']) assert.ok(options.includes(id), id);
    return [await p.locator(selector).inputValue(), await p.locator('[data-part=browse] input').inputValue()];
  };
  await page.setViewportSize({ width: 1380, height: 940 });
  await page.goto('/');
  await page.click('aside [data-page=files]');
  await first.locator('.ex-machine[data-id="node:north"]').waitFor();
  await first.locator(selector).click();
  await page.fill('.atlas-menu input', 'south');
  await page.press('.atlas-menu input', 'Enter');
  await first.locator('.fileline[title="host logs"]').click();
  assert.deepEqual(await fields(first), ['node:south', '/host logs']);
  await page.click('[data-xf-add]');
  await page.fill('.xp-picker input', 'web north');
  await page.press('.xp-picker input', 'Enter');
  await second.locator('.fileline[title="site files"]').click();
  assert.deepEqual(await fields(second), ['101', '/site files']);
  await second.locator('.xf-number').press('Alt+ArrowLeft');
  await first.locator('.fileline[title="demo.txt"]').click();
  await first.locator('[data-part=editor]').fill('private draft');
  await page.click('[data-xf-layouts]');
  await dialog.locator('input[name=title]').fill('App & logs');
  await dialog.locator('.primary').click();
  await dialog.locator('[data-open]').waitFor();
  const saved = await readLayouts();
  assert.deepEqual(saved, [{ name: 'App & logs', items: [
    { target: JSON.stringify(['north', 'lxc', 101, 'web']), path: '/site files' },
    { target: JSON.stringify(['south', 'node', 'node:south', 'south']), path: '/host logs' },
  ] }]);
  await dialog.locator('input[name=title]').fill('app & logs');
  await dialog.locator('.primary').click();
  assert.match(await dialog.locator('[role=alert]').textContent(), /already in use/);
  await dialog.locator('[data-open]').click();
  assert.deepEqual(await fields(panes.nth(2)), ['101', '/site files']);
  assert.deepEqual(await fields(panes.nth(3)), ['node:south', '/host logs']);
  assert.equal(await first.locator('[data-part=editor]').inputValue(), 'private draft');
  assert.deepEqual(await fields(second), ['node:south', '/host logs']);

  await page.setViewportSize({ width: 390, height: 700 });
  await page.click('[data-xf-layouts]');
  await dialog.locator('[data-open]').waitFor();
  assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await dialog.locator('[data-open]').click();
  assert.deepEqual(await fields(panes.nth(4)), ['101', '/site files']);
  assert.deepEqual(await fields(panes.nth(5)), ['node:south', '/host logs']);
  assert.ok(await page.locator('.xf-grid').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));

  // A reused VMID must not receive a folder hint meant for a different guest.
  await page.setViewportSize({ width: 1380, height: 940 });
  resources[1].name = 'reused';
  await page.reload();
  await page.click('aside [data-page=files]');
  await page.click('[data-xf-layouts]');
  await dialog.locator('[data-open]').click();
  assert.deepEqual(await fields(second), ['node:south', '/host logs']);
  assert.equal(await panes.count(), 2);
  await page.click('[data-xf-layouts]');
  await dialog.locator('[data-forget]').click();
  await page.click('.atlas-ask[open] .thin');
  assert.deepEqual(await readLayouts(), saved);
  await dialog.locator('[data-forget]').click();
  await page.click('.atlas-ask[open] .primary');
  await dialog.locator('[data-open]').waitFor({ state: 'detached' });
  assert.deepEqual(await readLayouts(), []);
  assert.deepEqual(errors, []);
}
