import assert from 'node:assert/strict';

// The real client and dialogs run against deterministic synthetic node data.
// The page never sees a credential, service session or package manager.
export async function testPackages(page) {
  const node = name => ({ key: 'node:' + name, type: 'node', name, node: name, status: 'online' });
  const guest = (node, vmid, name) => ({ key: 'lxc:' + vmid, type: 'lxc', vmid, name, node, status: 'running' });
  const targets = [node('north'), guest('north', 101, 'web'), guest('north', 102, 'db'),
    { ...guest('north', 103, 'atlas'), reason: 'This LXC runs Atlas.' }, node('south'), guest('south', 201, 'api')];
  const worker = 'f'.repeat(32), calls = [];
  const mock = {
    session: { username: 'root@pam' },
    config: { atlas: true, hostAccess: true, persistWorkspace: false, protectedIds: [103],
      configuredNodes: ['north', 'south'], packageBatchEnabled: true },
    resources: targets.map(t => ({ ...t, cpu: 0.2, maxcpu: 4, mem: 2 ** 30, maxmem: 2 ** 32, uptime: 5000 })),
    tasks: [], history: [], 'atlas-release': { status: 'disabled' }, idle: { minutes: 0 },
    addresses: { rows: [], gateways: [], checkedAt: Date.now() },
    'host-session': { connected: true },
    'updates/plan': { review: 'plan', targets },
    'updates/start': { id: 'batch', mode: 'security', state: 'finished',
      targets: [{ ...targets[1], state: 'succeeded', phase: 'complete', exitCode: 0, log: 'Verified security upgrades: 1' }] },
    'updates/previous': { durable: true, items: [
      { ...targets[1], id: worker, mode: 'security', state: 'unknown', started: Date.now() },
      { ...targets[5], id: 'a'.repeat(32), mode: 'refresh', state: 'running', reason: 'Connect host first.', started: Date.now() },
    ] },
    'updates/check': { state: 'succeeded', phase: 'complete', exitCode: 0, log: 'done <img src=x>', rebootRequired: true },
  };
  await page.route('**/api/**', async route => {
    const key = new URL(route.request().url()).pathname.slice(5);
    if (key.startsWith('updates/')) calls.push([key, route.request().postDataJSON()]);
    await route.fulfill({ json: mock[key] ?? {} });
  });
  await page.setViewportSize({ width: 1366, height: 860 });
  await page.goto('/');
  await page.click('aside [data-page=updates]');
  const batch = id => page.locator('[data-batch="' + id + '"]');
  const scope = page.locator('.ub-dialog select');
  const selection = () => page.locator('[data-target]:checked').evaluateAll(rows => rows.map(row => row.dataset.target));
  await page.waitForSelector('[data-hr=checkAll]');
  await batch('open').click();
  assert.equal(await scope.inputValue(), 'north');
  assert.deepEqual(await selection(), ['lxc:101', 'lxc:102']);
  assert.equal(await page.locator('[data-target="lxc:103"]').isDisabled(), true);
  assert.equal(await page.locator('[data-target="lxc:201"]').count(), 0);
  await scope.selectOption(':all');
  assert.deepEqual(await selection(), ['lxc:101', 'lxc:102', 'lxc:201']);
  await page.locator('[data-target="node:south"]').check();
  await scope.selectOption('north');
  assert.deepEqual(await selection(), ['lxc:101', 'lxc:102']);
  await page.locator('input[value=refresh]').check();
  await batch('review').click();
  assert.match(await page.locator('.ub-dialog').textContent(), /No packages will be installed/);
  await batch('close').click();
  await page.locator('[aria-label="Machine or ID"]').fill('web');
  await batch('open').click();
  assert.equal(await scope.inputValue(), ':filtered');
  assert.deepEqual(await selection(), ['lxc:101']);
  await scope.selectOption(':selected');
  assert.deepEqual(await selection(), ['lxc:101']);
  await page.locator('input[value=security]').check();
  await page.setViewportSize({ width: 390, height: 740 });
  assert.ok(await page.locator('.ub-dialog').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await batch('review').click();
  assert.equal(await batch('start').textContent(), 'Install security updates');
  assert.equal(calls.some(([key]) => key === 'updates/start'), false);
  await batch('start').click();
  await page.waitForSelector('.ub-output pre');
  assert.match(await page.locator('.ub-output pre').textContent(), /Verified security upgrades/);
  await batch('done').click();
  const failed = log => ({ state: 'failed', phase: 'refresh', exitCode: 100, log, message: 'APT refresh failed.' });
  mock['updates/start'].mode = 'refresh';
  Object.assign(mock['updates/start'].targets[0], failed('Err:4 [source] stable InRelease\nNO_PUBKEY 1234ABCD0000ABCD'));
  await batch('open').click();
  await scope.selectOption(':selected');
  await page.locator('input[value=refresh]').check();
  await batch('review').click();
  await batch('start').click();
  await page.waitForSelector('.ub-note:has-text("Missing signing key")');
  assert.match(await page.locator('.ub-note').textContent(), /1234ABCD0000ABCD/);
  assert.ok(await page.locator('.ub-note').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await batch('done').click();
  await page.setViewportSize({ width: 1366, height: 860 });
  await batch('previous').click();
  await page.waitForSelector('.ub-history section');
  const checks = page.locator('.ub-history button');
  assert.equal(await checks.nth(1).isDisabled(), true);
  await checks.first().click();
  await page.waitForSelector('.ub-history pre:not([hidden])');
  assert.match(await page.locator('.ub-history').textContent(), /Reboot required/);
  assert.equal(await page.locator('.ub-history img').count(), 0);
  mock['updates/check'] = failed("E: The repository '[source] oracular-security Release' no longer has a Release file.");
  await checks.first().click();
  await page.waitForSelector('.ub-history :text("end of life")');
  assert.match(await page.locator('.ub-history').textContent(), /Oracular.*supported LTS/);
  await page.keyboard.press('Escape');
  await page.click('aside [data-page=tasks]');
  await page.click('[data-action=previousOperations]');
  await page.waitForSelector('.ub-history section');
  assert.deepEqual(calls.filter(([key]) => key === 'updates/start' || key === 'updates/check'), [
    ['updates/start', { review: 'plan', mode: 'security', targets: ['lxc:101'], confirm: true }],
    ['updates/start', { review: 'plan', mode: 'refresh', targets: ['lxc:101'], confirm: true }],
    ['updates/check', { id: worker }],
    ['updates/check', { id: worker }],
  ]);
}
