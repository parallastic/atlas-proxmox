import assert from 'node:assert/strict';

// Exercise the shipped explorer and dialogs against an in-memory LXC.
// File requests never leave this page, including failed or unexpected writes.
export async function testFolders(page) {
  const node = 'north', vmid = 'lxc:101';
  const resources = [
    { type: 'node', node, status: 'online' },
    { type: 'lxc', node, vmid: 101, name: 'web', status: 'running' },
  ].map(r => ({ ...r, cpu: .2, maxcpu: 4, mem: 2 ** 30, maxmem: 2 ** 32, uptime: 5000 }));
  const mock = {
    session: { username: 'root@pam' }, resources, tasks: [], history: [],
    config: { atlas: true, hostAccess: true, sftpEnabled: true, filePermissionsEnabled: true, protectedIds: [101],
      configuredNodes: [node], persistWorkspace: false },
    'atlas-release': { status: 'disabled' }, idle: { minutes: 0 },
    addresses: { rows: [], gateways: [], checkedAt: Date.now() },
    'sftp/targets': { ids: [], hosts: [{ node, session: true, containers: [101], readOnly: [101] }] },
    'sftp/connect': { cwd: '/' },
  };
  const tree = new Map([
    ['/project', 'dir'], ['/project/.env', 'file'], ['/project/empty', 'dir'],
    ['/project/docs', 'dir'], ['/project/docs/notes.txt', 'file'], ['/project-old', 'dir'],
  ]);
  const children = path => [...tree].filter(([key]) => (key.slice(0, key.lastIndexOf('/')) || '/') === path);
  const removals = [], reviews = [], faults = [];
  await page.route('**/api/**', async route => {
    const key = new URL(route.request().url()).pathname.slice(5);
    if (!key.startsWith('sftp/') || Object.hasOwn(mock, key))
      return route.fulfill({ json: mock[key] ?? {} });
    const body = route.request().postDataJSON();
    const { path } = body;
    if (body.vmid === vmid && key === 'sftp/list' && (path === '/' || tree.get(path) === 'dir')) {
      if (body.forDelete === true) reviews.push(path);
      const entries = children(path).map(([file, type]) => ({
        name: file.split('/').at(-1), type, size: type === 'dir' ? 0 : 7, mtime: 123,
      }));
      return route.fulfill({ json: { cwd: path, entries } });
    }
    if (body.vmid === vmid && key === 'sftp/delete' && body.confirm === true &&
        (path === '/project' || path.startsWith('/project/')) && tree.has(path) &&
        (tree.get(path) === 'dir'
          ? body.kind === 'dir' && children(path).length === 0
          : !body.kind && body.expected?.size === 7 && body.expected?.mtime === 123)) {
      removals.push(path);
      tree.delete(path);
      return route.fulfill({ json: { ok: true } });
    }
    faults.push({ key, body });
    return route.fulfill({ status: 409, json: { error: 'Unexpected file request.' } });
  });

  await page.goto('/');
  await page.click('aside [data-page=files]');
  await page.click('.ex-machine[data-id="101"]');
  const row = page.locator('.filerow[data-folder="/project"]');
  const dialog = page.locator('.atlas-ask[open]');
  const remove = row.locator('[data-f=delete]');
  await page.getByRole('button', { name: 'Manage access' }).waitFor();
  await row.locator('.fileline').click({ button: 'right' });
  const locked = page.getByRole('menuitem', { name: /Delete folder/ });
  assert.ok(await locked.isDisabled());
  assert.match(await locked.innerText(), /protected against changes/);
  await page.keyboard.press('Escape');
  await row.locator('[data-pick]').check();
  assert.ok(await page.getByRole('button', { name: 'Delete · Read only' }).isDisabled());
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  await page.setViewportSize({ width: 1440, height: 900 });
  // Another tab grants write access. Keep this page and its selection in place.
  Object.assign(mock['sftp/targets'].hosts[0], { readOnly: [], writableProtected: [101] });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await remove.waitFor();
  assert.ok(await row.locator('[data-pick]').isChecked());
  assert.ok(await page.locator('.ex-actions [data-f=trash]').isEnabled());
  assert.deepEqual(removals, []);
  // A refresh can replace the action while the menu still points at the old row.
  await row.locator('.fileline').click({ button: 'right' });
  await remove.evaluate(el => el.replaceWith(el.cloneNode(true)));
  await page.getByRole('menuitem', { name: 'Delete folder…' }).click();
  await page.locator('#notice.visible').filter({ hasText: 'File actions changed' }).waitFor();
  assert.equal(await dialog.count(), 0);
  // A different tab now holds this connection. Reconnect only on request.
  await page.route('**/api/sftp/list', route => route.fulfill({
    status: 409, json: { code: 'SFTP_PANE_CHANGED', error: 'File pane changed. Reconnect to the machine.' },
  }), { times: 1 });
  await remove.click();
  const reconnect = page.locator('[data-part=fileReopen]');
  await reconnect.waitFor();
  assert.match(await reconnect.innerText(), /Another tab/);
  assert.equal(await dialog.count(), 0);
  await reconnect.locator('[data-f=reopen]').click();
  await remove.waitFor();
  assert.ok(await row.locator('[data-pick]').isChecked());
  assert.deepEqual(removals, []);
  await row.locator('.fileline').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Delete folder…' }).waitFor();
  await page.getByRole('menuitem', { name: 'Download ZIP' }).waitFor();
  await page.getByRole('menuitem', { name: 'Compress…' }).click();
  // Native arrow keys must work inside the confirmation. Calling
  // selectOption here would silently bypass the global picker handlers.
  const format = dialog.locator('select[name=format]');
  await format.press('ArrowDown');
  assert.equal(await format.inputValue(), 'tar.gz');
  const where = dialog.locator('select[name=where]');
  await where.press('ArrowDown');
  assert.equal(await where.inputValue(), 'download');
  await dialog.locator('.thin').click();
  await row.locator('[data-pick]').check();
  await row.locator('[data-pick]').press('Delete');
  await dialog.waitFor();
  assert.match(await dialog.innerText(), /2 files and 3 folders/);
  assert.match(await dialog.innerText(), /\/project\/\.env/);
  assert.doesNotMatch(await dialog.innerText(), /project-old/);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  assert.deepEqual(removals, []);
  assert.deepEqual([...reviews].sort(), ['/project', '/project/docs', '/project/empty']);

  // A file appearing while the dialog is open invalidates the whole plan,
  // including the previously reviewed files. Require a new review.
  await row.locator('.fileline').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Delete folder…' }).click();
  await dialog.waitFor();
  tree.set('/project/docs/late.txt', 'file');
  await dialog.getByRole('button', { name: 'Delete permanently' }).click();
  await page.locator('[data-part=fileError]').filter({ hasText: 'changed' }).waitFor();
  assert.deepEqual(removals, []);
  assert.ok(tree.has('/project/docs/late.txt'));

  await page.setViewportSize({ width: 390, height: 844 });
  await remove.scrollIntoViewIfNeeded();
  assert.ok(await remove.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth;
  }), 'Delete button fits the phone viewport');
  await remove.click();
  await dialog.waitFor();
  assert.match(await dialog.innerText(), /\/project\/docs\/late\.txt/);
  assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  await dialog.getByRole('button', { name: 'Delete permanently' }).click();
  await row.waitFor({ state: 'detached' });
  await page.locator('.filerow[data-folder="/project-old"]').waitFor();
  assert.deepEqual(faults, []);
  assert.deepEqual([...tree.keys()], ['/project-old']);
  assert.equal(removals.length, 6);
  assert.equal(removals.at(-1), '/project');
  assert.ok(removals.indexOf('/project/docs/notes.txt') < removals.indexOf('/project/docs'));
}
