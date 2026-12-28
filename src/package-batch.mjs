import { randomBytes } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { createPackageReceipts } from './package-receipts.mjs';
import { isRoot } from './authority.mjs';

const token = () => randomBytes(16).toString('hex');
const reviewMs = 5 * 60_000;
const monitorMs = 2 * 60 * 60_000;
const unknown = 'Atlas lost contact with this job. Inspect the machine before retrying. The job may still be running.';

export function packageBatchReason(session, config, env) {
  if (!isRoot(session)) return 'Sign in as root@pam to run package updates.';
  if (env.ENABLE_PACKAGE_UPDATES === '0') return 'Package updates are disabled by ENABLE_PACKAGE_UPDATES on this installation.';
  if (!config.consoleEnabled || !config.nodeShellEnabled) return 'Enable consoles and Host Shell to run package updates.';
  return '';
}

// The browser selects keys from a short-lived inventory, never commands or
// machine details. The SSH bridge rechecks access and placement at dispatch.
export function createPackageBatch({ pve, files, isActive, check, Problem, only, config, env, audit, base,
  now = Date.now, pause = () => wait(2000, undefined, { ref: false }) }) {
  const reviews = new WeakMap(), jobs = new WeakMap();
  const receipts = createPackageReceipts({ base, files, env, now });
  let running = null;
  function authorize(session) {
    check(isActive(session), 401, 'Sign in again.');
    const why = packageBatchReason(session, config, env);
    check(!why, 403, why);
  }
  async function inventory(session) {
    const rows = await pve('/cluster/resources', session);
    authorize(session);
    check(Array.isArray(rows), 502, 'Could not read cluster inventory.');
    const nodes = new Map(), guests = new Set();
    for (const g of rows) {
      if (g.type === 'node') {
        check(typeof g.node === 'string' && /^[\w][\w.-]{0,252}$/.test(g.node) && !nodes.has(g.node),
          409, 'Check the Proxmox node inventory and try again.');
        nodes.set(g.node, g.status);
      }
    }
    const targets = new Map();
    for (const g of rows) {
      const { node, type } = g;
      if (!['node', 'lxc', 'qemu'].includes(type)) continue;
      const host = type === 'node';
      const vmid = host ? undefined : Number(g.vmid);
      if (!host) {
        check(typeof node === 'string' && Number.isSafeInteger(vmid) && /^[1-9]\d{2,8}$/.test(String(vmid)) &&
          !guests.has(vmid), 409, 'The guest inventory changed. Wait for migrations to finish, then try again.');
        guests.add(vmid);
      }
      const name = host ? node : (g.name ?? '');
      check(typeof name === 'string' && name.length <= 256, 409, 'Check the machine names and try again.');
      const key = host ? 'node:' + node : type + ':' + vmid;
      const target = { key, node, type, name, ...(host ? {} : { vmid }) };
      const reason = type === 'qemu' ? 'Update this VM from inside its guest operating system.'
        : nodes.get(node) !== 'online' ? 'The node is offline or unavailable.'
        : g.template ? 'Templates cannot run package jobs.'
        : !host && g.status !== 'running' ? 'Start this container before updating.'
        : !host && g.lock ? 'The container is locked.'
        : files.packageBlockReason(session, target);
      if (reason) target.reason = reason;
      if (host && reason && g.status === 'online')
        target.access = files.configuredNodes?.includes(node) ? 'connect' : 'setup';
      targets.set(key, target);
    }
    return targets;
  }

  function snapshot(job, completed = 0) {
    if (!job) return {};
    // A poll that races with a transition must see a consistent response.
    const targets = job.targets.map((t, i) => {
      const copy = { ...t };
      if (i < completed && t.state !== 'running' && t.state !== 'queued') delete copy.log;
      return copy;
    });
    return { id: job.id, mode: job.mode, state: job.state, targets };
  }
  async function updateOne(session, item, mode) {
    const id = token(), until = now() + monitorMs;
    item.state = 'running';
    item.phase = 'starting';
    const receipt = receipts.record(session, item, mode, id);
    const result = await monitor(session, item, mode, id, until);
    receipts.finish(receipt, result.state);
    return result;
  }
  async function monitor(session, item, mode, id, until) {
    let action = 'start';
    try {
      for (;;) {
        authorize(session);
        if (now() >= until) return { state: 'unknown', message: unknown };
        const report = await files.packageStep(session, item, { id, action, mode });
        if (!report || !['running', 'succeeded', 'failed', 'unknown'].includes(report.state))
          return { state: 'unknown', message: unknown };
        if (report.state !== 'running') return report;
        item.phase = report.phase;
        item.log = report.log;
        action = 'status';
        await pause();
      }
    } catch (error) {
      // A validation error before dispatch is distinct from losing status
      // after APT started. Never launch a second worker to "check" a job.
      if (action === 'start' && error instanceof Problem)
        return { state: 'failed', message: error.message };
      return { state: 'unknown', message: unknown };
    }
  }
  async function execute(session, job) {
    let skipped = 'Stopped before this machine started.';
    try {
      for (const item of job.targets) {
        if (job.state === 'stopping') break;
        if (!isActive(session) || packageBatchReason(session, config, env)) {
          skipped = 'The session ended or access changed before this machine started.';
          break;
        }
        const result = await updateOne(session, item, job.mode);
        Object.assign(item, result);
        audit?.packageResult(session, item, job.mode);
        if (item.state === 'unknown') {
          skipped = 'Stopped because Atlas could not verify the previous job.';
          break;
        }
      }
    } finally {
      for (const item of job.targets) {
        if (item.state === 'queued') Object.assign(item, { state: 'skipped', message: skipped });
        if (item.state === 'running') Object.assign(item, { state: 'unknown', message: unknown });
      }
      job.state = 'finished';
      running = null;
    }
  }

  return async function handle(session, path, body) {
    authorize(session);
    const job = jobs.get(session);
    if (path === 'previous' || path === 'check') {
      only(body, path === 'previous' ? [] : ['id']);
      if (path === 'check')
        check(typeof body.id === 'string' && /^[a-f0-9]{32}$/.test(body.id), 400, 'Invalid operation.');
      const history = receipts.list(session, await inventory(session));
      if (path === 'previous') return history;
      const target = history.items.find(t => t.id === body.id);
      check(target, 409, 'The operation expired or the machine changed. Check it directly.');
      check(!target.reason, 403, target.reason);
      // No start path, retries or queue restoration. The bridge checks the
      // current SSH session, console permissions and identity again.
      const report = await files.packageStep(session, target, { id: target.id, mode: target.mode, action: 'status' });
      authorize(session);
      return report;
    }
    if (path === 'status') {
      if ('summary' in body) {
        only(body, ['summary']);
        check(body.summary === true, 400, 'Invalid update summary.');
        const active = running?.targets.filter(t => t.state === 'running' || t.state === 'queued') || [];
        return { activeNodes: [...new Set(active.map(t => t.node))] };
      }
      only(body, ['id', 'completed']);
      if ('id' in body || 'completed' in body) {
        check(typeof body.id === 'string' && /^[a-f0-9]{32}$/.test(body.id) &&
          Number.isInteger(body.completed) && body.completed >= 0 && body.completed <= 128, 400, 'Invalid update progress.');
      }
      return snapshot(job, job && job.id === body.id ? body.completed : 0);
    }
    if (path === 'stop') {
      only(body, ['id']);
      check(job && body.id === job.id, 409, 'This batch is no longer current.');
      if (job.state === 'running') job.state = 'stopping';
      return snapshot(job);
    }
    check(['plan', 'start'].includes(path), 404, 'Unknown package action.');
    const free = () => check(!running, 409, 'A package batch is already running. Wait for it to finish.');
    free();
    if (path === 'plan') {
      only(body, []);
      const targets = await inventory(session);
      free();
      const review = token();
      reviews.set(session, { review, targets, until: now() + reviewMs });
      return { review, targets: [...targets.values()] };
    }
    only(body, ['review', 'targets', 'mode', 'confirm']);
    const { targets, mode } = body;
    check(body.confirm === true && ['refresh', 'upgrade', 'security'].includes(mode), 400, 'Review and confirm the package operation.');
    check(Array.isArray(targets) && targets.length > 0 && targets.length <= 128 &&
      targets.every(key => typeof key === 'string') && new Set(targets).size === targets.length,
      400, 'Choose between 1 and 128 distinct machines.');
    const plan = reviews.get(session);
    check(plan && plan.review === body.review && plan.until > now(), 409, 'Review expired. Choose the machines again.');
    const selected = targets.map(key => {
      const machine = plan.targets.get(key);
      check(machine, 409, 'Select only machines from the current review.');
      check(!machine.reason, 403, machine.reason);
      return machine;
    });
    reviews.delete(session);
    const current = await inventory(session);
    free();
    check(plan.until > now(), 409, 'Review expired. Choose the machines again.');
    for (const machine of selected) {
      const latest = current.get(machine.key);
      check(latest && !latest.reason && latest.node === machine.node && latest.name === machine.name,
        409, 'A machine or its access changed. Review the selection again.');
    }
    // Run hosts last. Package scripts on a host can restart network services.
    selected.sort((a, b) => Number(a.type === 'node') - Number(b.type === 'node'));
    const next = { id: token(), mode, state: 'running', targets: selected.map(t => ({ ...t, state: 'queued' })) };
    running = next;
    jobs.set(session, next);
    void execute(session, next).catch(() => {}); // finally records interrupted work and releases the queue
    return snapshot(next);
  };
}
