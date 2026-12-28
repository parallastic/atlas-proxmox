import { spawn } from 'node:child_process';

const messages = {
  offline: 'A node went offline. Check Overview.',
  backup: 'A backup failed. Check Task history.',
  task: 'A Proxmox task failed. Check Task history.',
  packages: 'A package operation failed or lost contact. Check Previous operations.',
};
const minute = 60000;
function sendMail(to, message) {
  return new Promise((resolve, reject) => {
    const child = spawn('/usr/sbin/sendmail', ['-i', '--', to], {
      stdio: ['pipe','ignore','ignore'], timeout: 5000, env: { PATH: '/usr/bin:/bin' },
    });
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error('Mail unavailable')));
    child.stdin.on('error', reject);
    child.stdin.end('To: ' + to + '\nSubject: Atlas alert\n\n' + message + '\n');
  });
}

// Only observe calls Atlas already makes. No stored account, polling job or raw
// Proxmox output in a notification. Delivery must never block management work.
export function createAlerts(env, { now = Date.now, post = fetch, mail = sendMail } = {}) {
  const to = env.ATLAS_ALERT_EMAIL;
  const address = env.ATLAS_ALERT_WEBHOOK;
  let hook;
  try {
    const url = new URL(address);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.hash) hook = url;
  } catch {}
  const email = typeof to === 'string' && to.length <= 254 && /^[a-z0-9][a-z0-9._+-]*@[a-z0-9.-]+\.[a-z]{2,}$/i.test(to);
  const muted = new Map(), health = new Map(), seen = new Map(), cooldown = new Map();
  const delivery = { webhook: hook ? 'Ready' : address ? 'Invalid URL' : 'Off',
    email: email ? 'Ready' : to ? 'Invalid address' : 'Off' };
  const recent = [];
  let latestTask = now(), nextDelivery = 0;
  function until(node) {
    if (muted.get(node) > now()) return muted.get(node);
    muted.delete(node);
    return 0;
  }
  function deliver(channel, run) {
    delivery[channel] = 'Sending';
    void Promise.resolve().then(run).then(() => { delivery[channel] = 'Delivered'; },
      () => { delivery[channel] = 'Delivery failed'; });
  }
  function event(node, kind) {
    if (typeof node !== 'string' || !node || until(node)) return;
    const key = node + '/' + kind;
    const time = now();
    if (cooldown.get(key) > time) return;
    cooldown.set(key, time + 5 * minute);
    if (cooldown.size > 512) cooldown.delete(cooldown.keys().next().value);
    const message = messages[kind];
    const throttled = time < nextDelivery && !!(hook || email);
    recent.unshift({ node, message, time, throttled });
    recent.splice(20);
    if (throttled) return;
    nextDelivery = time + 10000;
    if (hook) deliver('webhook', async () => {
      const response = await post(hook, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'Atlas · ' + message }),
      });
      await response.body?.cancel();
      if (!response.ok) throw new Error('Webhook unavailable');
    });
    if (email) deliver('email', () => mail(to, message));
  }
  function tasks(rows) {
    const since = Math.max(latestTask - 1000, now() - 5 * minute);
    for (const task of rows) {
      const end = Number(task.endtime) * 1000;
      if (!task.upid || !task.status || !Number.isFinite(end) || end < since || end > now() + minute ||
          ['OK','RUNNING'].includes(task.status) || /^WARNINGS:/.test(task.status) || seen.has(task.upid)) continue;
      seen.set(task.upid, end);
      if (seen.size > 2000) seen.delete(seen.keys().next().value);
      event(task.node, task.type === 'vzdump' ? 'backup' : 'task');
    }
    latestTask = now();
  }
  function resources(rows) {
    for (const { type, node, status } of rows) {
      if (type !== 'node' || !['online','offline'].includes(status)) continue;
      if (health.get(node) === 'online' && status === 'offline') event(node, 'offline');
      health.set(node, status);
    }
  }
  return {
    resources, tasks,
    packages(item) { if (['failed','unknown'].includes(item.state)) event(item.node, 'packages'); },
    maintenance(node, minutes) {
      if (minutes) muted.set(node, now() + minutes * minute);
      else muted.delete(node);
    },
    status(nodes) {
      const names = new Set(nodes);
      return { delivery: { ...delivery }, recent: recent.filter(row => names.has(row.node)),
        nodes: Array.from(names, node => ({ node, until: until(node) })) };
    },
  };
}
