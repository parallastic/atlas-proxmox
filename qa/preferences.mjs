import assert from 'node:assert/strict';

export async function testPreferences(page) {
  await page.addInitScript(() => localStorage.setItem('atlas.refresh', '0'));
  await page.goto('/');
  await page.fill('#sign [name=username]', 'root@pam');
  await page.fill('#sign [name=password]', 'browser-test');
  await page.press('#sign [name=password]', 'Enter');
  const open = () => page.click('aside [data-action=settings]');
  const close = () => page.click('#overlay [data-action=close]');
  const section = id => page.click('[data-pref-nav=' + id + ']');
  await open();
  const dialog = page.locator('dialog.preferences');
  await dialog.waitFor();
  const saved = () => page.evaluate(() => JSON.parse(localStorage.getItem('atlas.preferences.root@pam')));
  const archives = page.locator('[data-policy=archives]');
  const server = page.locator('[data-policy=server]');
  const confirm = () => page.click('.atlas-ask[open] .primary');
  const commit = async () => {
    await server.locator('[type=submit]').click();
    await confirm();
    await page.waitForSelector('[data-policy=server]:not([aria-busy]):not([data-dirty])');
  };
  await page.selectOption('#atlasTheme', 'light');
  assert.equal(await page.getAttribute('html', 'data-theme'), 'light');
  await page.check('#reduceMotion');
  await page.selectOption('#idleMinutes', '15');
  await page.waitForSelector('#idleMinutes:enabled');
  await page.fill('#prefSearch', 'unzip');
  assert.equal(await dialog.locator('.pref-group:visible').count(), 1);
  await page.fill('#maxEntries', '0');
  await archives.locator('button[type=submit]').click();
  await page.waitForSelector('#maxEntries[aria-invalid=true]');
  assert.equal((await saved()).maxEntries, 100000);
  await page.fill('#maxEntries', '1234567');
  await page.fill('#maxBytes', '24.5');
  await page.check('[data-quota=maxDepth] input[type=checkbox]');
  assert.equal(await page.isDisabled('#maxDepth'), true);
  await section('files');
  await close();
  await page.waitForSelector('dialog.atlas-ask[open]');
  await page.keyboard.press('Escape');
  await section('limits');
  assert.equal(await page.inputValue('#maxBytes'), '24.5');
  await archives.locator('button[type=submit]').click();
  const current = await saved();
  assert.equal(current.maxEntries, 1234567);
  assert.equal(current.maxBytes, 24.5 * 1024 ** 3);
  assert.equal(current.maxDepth, 0);
  await section('files');
  await page.selectOption('#fileSort', 'size');
  await page.uncheck('#showHidden');
  await page.fill('#filePageSize', '19');
  await page.press('#filePageSize', 'Tab');
  await section('consoles');
  await page.selectOption('#fontSize', '18');
  await page.fill('#scrollback', '24000');
  await page.press('#scrollback', 'Tab');
  await section('limits');
  await page.click('[data-pref-jump="1"]');
  assert.equal(await page.inputValue('#uploadMaxBytes'), '64');
  await page.fill('#listingMaxEntries', '300000');
  await page.check('[data-quota=uploadMaxBytes] input[type=checkbox]');
  await server.locator('[type=submit]').click();
  await page.waitForSelector('.atlas-ask[open]');
  await page.keyboard.press('Escape');
  assert.equal(await server.getAttribute('data-dirty'), '');
  await commit();
  // A second site owner saves while the first owner's form is still open.
  const other = await page.context().browser().newPage({ baseURL: page.url(), storageState: await page.context().storageState() });
  other.setDefaultTimeout(9000);
  try {
    await other.goto('/');
    await other.click('aside [data-action=settings]');
    await other.click('[data-pref-nav=limits]');
    assert.equal(await other.isChecked('[data-quota=uploadMaxBytes] input[type=checkbox]'), true);
    assert.equal(await other.inputValue('#listingMaxEntries'), '300000');
    await other.fill('#listingMaxEntries', '250000');
    await other.click('[data-policy=server] [type=submit]');
    await other.click('.atlas-ask[open] .primary');
    await other.waitForSelector('[data-policy=server]:not([aria-busy]):not([data-dirty])');
  } finally { await other.close(); }
  await page.fill('#listingMaxEntries', '400000');
  await server.locator('[type=submit]').click();
  await confirm();
  await server.locator('[data-reload]').click();
  await page.waitForSelector('[data-policy=server]:not([aria-busy]):not([data-dirty])');
  assert.equal(await page.inputValue('#listingMaxEntries'), '250000');
  await server.locator('[data-reset]').click();
  await commit();
  await close();
  await page.reload();
  await open();
  await section('files');
  assert.equal(await page.inputValue('#filePageSize'), '19');
  assert.equal(await page.inputValue('#fileSort'), 'size');
  assert.equal(await page.isChecked('#showHidden'), false);
  await section('consoles');
  assert.equal(await page.inputValue('#fontSize'), '18');
  assert.equal(await page.inputValue('#scrollback'), '24000');
  await page.click('[data-console-reset]');
  assert.equal(await page.inputValue('#scrollback'), '8000');
  await section('limits');
  assert.equal(await page.inputValue('#listingMaxEntries'), '100000');
  assert.equal(await page.inputValue('#maxEntries'), '1234567');
  await archives.locator('[data-reset]').click();
  await archives.locator('[data-undo]').click();
  assert.equal(await page.inputValue('#maxEntries'), '1234567');
  await archives.locator('[data-reset]').click();
  await archives.locator('[type=submit]').click();
  assert.equal((await saved()).maxBytes, 8 * 1024 ** 3);
  for (const width of [820, 390, 320]) {
    await page.setViewportSize({ width, height: 740 });
    for (const id of ['general', 'files', 'limits', 'workspace', 'access', 'system', 'consoles']) {
      await section(id);
      assert.equal(await dialog.locator('#pref-' + id).isVisible(), true);
      assert.equal(await dialog.evaluate(d => {
        const view = d.querySelector('.pref-pages');
        return d.scrollWidth <= d.clientWidth && view.scrollWidth <= view.clientWidth;
      }), true, 'Settings overflow on ' + id + ' at ' + width);
    }
  }

  // An ordinary PVE viewer can choose browser limits only. Logging in as a
  // different account must not inherit the owner's clipboard or archive caps.
  await page.setViewportSize({ width: 1440, height: 900 });
  await section('limits');
  await page.fill('#maxEntries', '76543');
  await archives.locator('[type=submit]').click();
  await close();
  await page.click('aside [data-action=logout]');
  await page.fill('#sign [name=username]', 'viewer@pve');
  await page.fill('#sign [name=password]', 'browser-test');
  await page.press('#sign [name=password]', 'Enter');
  await open();
  await section('limits');
  assert.equal(await page.inputValue('#maxEntries'), '100000');
  assert.equal(await server.count(), 0);
  assert.match(await dialog.innerText(), /Only an Atlas owner/);
  await page.fill('#maxEntries', '200000');
  await archives.locator('[type=submit]').click();
  assert.equal((await saved()).maxEntries, 76543);
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('atlas.preferences.viewer@pve')).maxEntries), 200000);
}
