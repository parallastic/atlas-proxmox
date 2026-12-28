import assert from 'node:assert/strict';

// The shipped app and styles with two synthetic hosts. No login, SSH session,
// package operation or reboot ever reaches the server.
export async function testInsights(page) {
  const config = {
    atlas: true, protectedIds: [], hostAccess: true, sftpEnabled: true, persistWorkspace: false,
    configuredNodes: ['north', 'south'], automaticNodes: ['south'], atlasServiceIds: [141],
    powerEnabled: true, nodeRestartEnabled: true, packageBatchEnabled: true,
  };
  const resources = [
    { node: 'north', type: 'node', status: 'online' },
    { node: 'south', type: 'node', status: 'online' },
    { node: 'north', type: 'qemu', vmid: 109, name: 'database', status: 'running' },
    { node: 'south', type: 'lxc', vmid: 141, name: 'atlas', status: 'running' },
    { node: 'south', type: 'lxc', vmid: 142, name: 'web', status: 'running' },
  ].map(g => ({ ...g, cpu: 0.2, maxcpu: 4, mem: 2 ** 30, maxmem: 2 ** 32, uptime: 5900 }));
  const defaults = {
    session: { username: 'root@pam' }, config, resources, tasks: [], history: [],
    'atlas-release': { status: 'disabled' }, idle: { minutes: 0 },
    addresses: { rows: [], gateways: [], checkedAt: Date.now() },
    'updates/status': { activeNodes: ['south'] },
  };
  const replies = {
    cluster: { connections: [{ node: 'north', connected: true }], membership: [], ha: [], replication: [] },
    access: { connected: false, failure: 'Reconnect this account.' },
    restart: { membership: [{ type: 'cluster', nodes: 2, quorate: 1 }], tasks: [{ type: 'vzdump', id: '142' }] },
  };
  const unexpected = [];
  await page.route('**/api/**', async route => {
    const req = route.request();
    const key = new URL(req.url()).pathname.slice(5);
    const body = req.postDataJSON();
    let json = defaults[key];
    if (key === 'operations') json = replies[body.view];
    if (key === 'health') {
      const machines = resources.filter(g => g.node === body.node && g.vmid).map(g => ({
        ...g, backup: { time: Math.floor(Date.now() / 1000), store: 'pbs', size: 1000, verification: 'failed' },
      }));
      json = { machines, names: ['pbs'], partial: false, schedules: [] };
    }
    if (['host-session', 'node/reboot', 'sftp/connect', 'updates/start'].includes(key)) unexpected.push(key);
    await route.fulfill({ json: json ?? {} });
  });
  await page.setViewportSize({ width: 1366, height: 820 });
  await page.goto('/');
  await page.click('aside [data-page=cluster]');
  const access = page.locator('[data-node-card=south] .op-access');
  await access.locator('summary').filter({ hasText: 'Disconnected' }).waitFor();
  assert.match(await access.textContent(), /Automatic sign-in/);
  await access.locator('summary').click();
  await access.getByText('Reconnect this account.').waitFor();
  assert.match(await page.locator('[data-node-card=north]').textContent(), /SSH · Connected/);
  await page.click('aside [data-page=health]');
  await page.selectOption('#reportFilter', 'failed');
  await page.selectOption('#backupView', 'table');
  await page.locator('.hr-backup time.hr-red').first().waitFor();
  assert.equal(await page.locator('.hr-backup time.hr-green').count(), 0);
  await page.click('aside [data-page=overview]');
  await page.click('#main [data-action=restartOverview]');
  const target = page.locator('[data-action=restartTarget][data-node=south]');
  await target.click();
  const dialog = page.locator('#confirm[open]');
  await dialog.locator('.restart-review li').first().waitFor();
  const messages = await dialog.textContent();
  for (const phrase of ['Atlas service LXC 141', 'Backup 142', 'break quorum', 'updating packages', 'failed verification'])
    assert.ok(messages.includes(phrase), phrase);
  assert.doesNotMatch(messages, /database/);
  await page.setViewportSize({ width: 390, height: 650 });
  assert.equal(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
  const input = dialog.locator('input');
  await input.fill('RESTART north');
  assert.equal(await dialog.locator('.restart-confirm').isEnabled(), false);
  await input.fill('RESTART south');
  assert.equal(await dialog.locator('.restart-confirm').isEnabled(), true);
  await dialog.locator('[data-action=cancel]').click();
  assert.deepEqual(unexpected, []);
}
