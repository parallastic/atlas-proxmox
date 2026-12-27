import { isOwner } from './authority.mjs';
import { createHash, randomUUID } from 'node:crypto';

const keys = ['type', 'vmid', 'node', 'action'];
const phases = ['snapshot', 'backup', 'restore'];
const snapName = (v) => typeof v === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(v) && v !== 'current';
const ready = (s) => s && snapName(s.name) && Number.isSafeInteger(s.snaptime) && s.snaptime > 0 && !s.pending;
const flag = (v) => v === true || Number(v) === 1;
function backupSpace(cfg, live) {
  const allocations = Object.entries(cfg)
    .filter(
      ([k, v]) =>
        /^(?:rootfs|(?:scsi|sata|virtio|ide|mp)\d+)$/.test(k) && !/(?:^|,)(?:backup=0|media=cdrom)(?:,|$)/.test(v),
    )
    .map(([, v]) => {
      const m = String(v).match(/(?:^|,)size=(\d+(?:\.\d+)?)([KMGT]?)(?:,|$)/i);
      return m ? +m[1] * 1024 ** ' KMGT'.indexOf(m[2].toUpperCase()) : 0;
    });
  return Math.max(
    allocations.reduce((n, k) => n + k, 0),
    Number(live.maxdisk) || 0,
  );
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// One review per machine and session. Only status reads are polled. Even after
// a successful safety snapshot, rollback requires a separate human confirmation.
export function createRecovery({ config, pve, isActive, guestPath, only, check, authority }) {
  const reviews = new WeakMap();
  const busy = new Set();
  return async function recovery(session, body) {
    const active = () => check(isActive(session), 401, 'Sign in again.');
    active();
    const path = guestPath(body);
    const { action, node, vmid, type } = body;
    authority?.requireTarget(session, vmid);
    const base = '/nodes/' + node;
    const admin = isOwner(session);
    const protectedId = config.protectedIds.includes(+vmid);
    const rollback = admin && config.rollbackEnabled && config.powerEnabled && config.snapshotEnabled;
    const enabled = { snapshot: config.snapshotEnabled, backup: admin && config.backupEnabled, restore: rollback };
    const requireWrite = (kind) =>
      check(enabled[kind] && !protectedId, 403, 'This operation is locked for this machine.');
    const read = (url) => pve(url, session);
    const stale = 'The machine or its snapshots changed. Reopen the menu and review the current state.';
    let records = reviews.get(session);
    if (!records) reviews.set(session, (records = new Map()));
    function issue(info, ttl = 300000) {
      if (records.size >= 24 && !records.has(path)) records.delete(records.keys().next().value);
      const token = randomUUID();
      records.set(path, { ...info, token, until: Date.now() + ttl });
      return token;
    }
    async function inspect(kind) {
      const backup = kind === 'backup';
      const [live, cfg, items, inventory] = await Promise.all([
        read(path + '/status/current'),
        read(path + '/config'),
        read(backup ? base + '/storage?content=backup&enabled=1' : path + '/snapshot'),
        read('/cluster/resources?type=vm'),
      ]);
      active();
      check(
        Array.isArray(inventory) &&
          inventory.some((v) => v.node === node && v.type === type && +v.vmid === +vmid && !flag(v.template)),
        409,
        'Machine moved or no longer available. Refresh the inventory.',
      );
      check(
        !flag(live.template) && !flag(cfg.template) && (!live.vmid || +live.vmid === +vmid),
        409,
        'This machine is a template or its identity has changed.',
      );
      check(Array.isArray(items), 502, 'Proxmox returned incomplete recovery information.');
      const status = live.status;
      const name = String(live.name || cfg.name || cfg.hostname || vmid);
      const unavailable = !!(live.lock || cfg.lock || !cfg.digest || !['running', 'stopped'].includes(status));
      const allocated = backup ? backupSpace(cfg, live) : 0;
      const stores = backup
        ? items
            .filter(
              (s) =>
                flag(s.active) &&
                (s.enabled == null || flag(s.enabled)) &&
                (!s.node || s.node === node) &&
                typeof s.storage === 'string' &&
                /^[a-zA-Z][\w.-]*$/.test(s.storage) &&
                String(s.content).split(',').includes('backup'),
            )
            .map((s) => ({
              id: s.storage,
              kind: s.type,
              free: s.avail == null ? null : Number(s.avail),
              low: !allocated || s.avail == null || Number(s.avail) < Math.max(allocated, 10 * 1024 ** 3),
            }))
            .sort((a, b) => a.id.localeCompare(b.id))
        : [];
      const snapshots = backup
        ? []
        : items
            .filter((v) => v.name !== 'current')
            .map((s) => ({
              name: String(s.name),
              description: String(s.description || ''),
              snaptime: Number(s.snaptime) || 0,
              ram: type === 'qemu' && !!s.vmstate && s.vmstate !== '0',
              pending: !!s.snapstate,
            }))
            .sort((a, b) => b.snaptime - a.snaptime || a.name.localeCompare(b.name));
      const result = {
        status,
        name,
        unavailable,
        allocated,
        stores,
        snapshots: snapshots.map((s) => ({ ...s, ready: !!ready(s) })),
      };
      const version = createHash('sha256')
        .update(JSON.stringify([cfg.digest, status, name, snapshots, stores.map((s) => [s.id, s.kind])]))
        .digest('hex');
      return { result, version };
    }
    if (action === 'review') {
      only(body, [...keys, 'kind']);
      check(phases.includes(body.kind));
      if (body.kind !== 'restore') requireWrite(body.kind);
      const { result, version } = await inspect(body.kind);
      return { ...result, token: issue({ kind: body.kind, version }) };
    }
    const previous = records.get(path);
    const current = () =>
      check(
        previous && records.get(path) === previous && previous.token === body.token && previous.until > Date.now(),
        409,
        'Review expired. Check Task history and reopen this machine before continuing.',
      );
    current();
    if (action === 'status') {
      only(body, [...keys, 'token']);
      check(previous.upid);
      const task = await read(base + '/tasks/' + encodeURIComponent(previous.upid) + '/status');
      active();
      current();
      if (task.status === 'running') return { state: 'running' };
      check(task.status === 'stopped', 502, 'Check Task history to verify the outcome.');
      if (task.exitstatus !== 'OK') return { state: 'failed' };
      if (previous.kind !== 'safety') return { state: 'complete' };
      const { result, version } = await inspect('restore');
      current();
      const target = result.snapshots.find((s) => s.name === previous.target.name);
      const safety = result.snapshots.find((s) => s.name === previous.safety);
      check(
        !result.unavailable &&
          ready(safety) &&
          same(target, previous.target) &&
          result.status === previous.status &&
          result.name === previous.name,
        409,
        stale,
      );
      return {
        state: 'complete',
        safety: safety.name,
        token: issue({ kind: 'restore', version, safety: safety.name, source: target.name }),
      };
    }

    const kind = action === 'safety' ? 'restore' : action;
    check(phases.includes(kind) && !previous.upid && previous.kind === kind);
    requireWrite(kind);
    const extra = {
      backup: ['storage', 'acceptSpaceRisk'],
      snapshot: ['snapname', 'description'],
      safety: ['snapname'],
      restore: ['snapname', 'skipSafety', 'confirmation'],
    };
    only(body, [...keys, 'token', 'confirm', ...extra[action]]);
    check(body.confirm === true);
    if (kind === 'restore') {
      check(snapName(body.snapname));
      if (action === 'restore') {
        check(
          body.confirmation === 'RESTORE ' + vmid + ' ' + body.snapname,
          400,
          'Type the exact restore phrase.',
        );
        check(
          previous.safety
            ? previous.source === body.snapname && body.skipSafety === false
            : body.skipSafety === true,
          400,
          'Choose a safety snapshot or explicitly skip it.',
        );
      }
    }
    if (kind === 'snapshot')
      check(
        snapName(body.snapname) &&
          body.snapname.length >= 2 &&
          typeof body.description === 'string' &&
          body.description.length <= 500 &&
          !body.description.includes('\0'),
        400,
        'Use a short snapshot name starting with a letter.',
      );
    check(!busy.has(+vmid), 409, 'Another operation is starting for this machine.');
    busy.add(+vmid);
    try {
      const { result, version } = await inspect(kind);
      current();
      check(!result.unavailable && previous.version === version, 409, stale);
      let url, form, safety;
      const target = result.snapshots.find((s) => s.name === body.snapname);
      if (kind === 'restore') check(ready(target), 409, stale);
      if (action === 'backup') {
        const store = result.stores.find((s) => s.id === body.storage);
        check(
          store && (store.free === null || store.free > 0),
          409,
          'Select an active backup destination with free space on this node.',
        );
        check(
          !store.low || body.acceptSpaceRisk === true,
          409,
          'Free space may be insufficient. Reopen the menu and check the destination.',
        );
        url = base + '/vzdump';
        form = {
          vmid: String(vmid),
          storage: store.id,
          mode: 'snapshot',
          remove: 0,
          ...(store.kind === 'pbs' ? {} : { compress: 'zstd' }),
        };
      } else if (action === 'restore') {
        url = path + '/snapshot/' + body.snapname + '/rollback';
        form = {};
      } else {
        if (action === 'safety') safety = 'AtlasBefore_' + randomUUID().slice(0, 8);
        else check(!target, 409, 'This snapshot name already exists.');
        url = path + '/snapshot';
        form = {
          snapname: safety || body.snapname,
          description: safety ? 'Before restoring ' + body.snapname + ' in Atlas' : body.description,
        };
      }
      // Consume before dispatch. An ambiguous response must never auto-retry a change.
      active();
      current();
      requireWrite(kind);
      records.delete(path);
      const upid = await pve(url, session, form);
      active();
      check(
        typeof upid === 'string' &&
          upid.startsWith('UPID:' + node + ':') &&
          upid.length < 512 &&
          /^UPID:[^/\s?#]+:$/.test(upid),
        502,
        'No valid task returned. Check Task history before retrying.',
      );
      return {
        state: 'running',
        safety,
        token: issue({ kind: action, upid, target, safety, status: result.status, name: result.name }, 3600000),
      };
    } finally {
      busy.delete(+vmid);
    }
  };
}
