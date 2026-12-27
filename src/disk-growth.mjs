import { isOwner } from './authority.mjs';
import { randomUUID } from 'node:crypto';

const G = 2 ** 30;
const fields = ['type', 'node', 'vmid', 'action'];
const volume = /^(?:file=|volume=)?([a-zA-Z][\w.-]*):(?:(\d+)\/)?(vm|subvol)-(\d+)-disk-\d+(?:\.(?:raw|qcow2))?$/;
const vmSlot = /^(?:ide[0-3]|sata[0-5]|virtio(?:[0-9]|1[0-5])|scsi(?:[0-9]|[12][0-9]|30))$/;
const containerSlot = /^(?:rootfs|mp(?:0|[1-9]\d?|1\d\d|2[0-4]\d|25[0-5]))$/;
function parse(disk, value, body) {
  const lxc = body.type === 'lxc';
  if (!(lxc ? containerSlot : vmSlot).test(disk) || typeof value !== 'string') return;
  const [first, ...options] = value.split(',');
  const match = first.match(volume);
  if (
    !match ||
    +match[4] !== +body.vmid ||
    (match[2] && +match[2] !== +body.vmid) ||
    (!lxc && match[3] === 'subvol')
  )
    return;
  const attrs = new Map();
  for (const option of options) {
    const eq = option.indexOf('=');
    const key = option.slice(0, eq);
    if (eq < 1 || attrs.has(key) || ['file', 'volume', 'parent', 'base'].includes(key)) return;
    attrs.set(key, option.slice(eq + 1));
  }
  if (
    ['shared', 'ro', 'readonly'].some((k) => attrs.has(k) && attrs.get(k) !== '0') ||
    (attrs.has('media') && attrs.get('media') !== 'disk')
  )
    return;
  const size = /^(\d+(?:\.\d+)?)([KMGT]?)$/.exec(attrs.get('size'));
  if (!size) return;
  const bytes = Number(size[1]) * 1024 ** ' KMGT'.indexOf(size[2]);
  if (!Number.isSafeInteger(bytes) || bytes <= 0) return;
  return { disk, size: bytes, storage: match[1], volid: first.replace(/^(?:file|volume)=/, '') };
}
const compatible = (v, d, id, type) =>
  v.volid === d.volid &&
  Number(v.vmid) === +id &&
  !v.parent &&
  !v.backing &&
  !v['backing-file'] &&
  ['base', 'isbase', 'readonly', 'linked'].every((k) => v[k] == null || Number(v[k]) === 0) &&
  v.content === type &&
  Number(v.size) === d.size &&
  (type === 'images' ? ['raw', 'qcow2'] : ['raw', 'subvol']).includes(v.format);

export function createDiskGrowth({ pve, config, guestPath, isActive, check, only }) {
  const pending = new Set(),
    sessions = new WeakMap();
  return async function grow(session, body) {
    const auth = () => {
      check(isActive(session), 401, 'Sign in again.');
      check(
        isOwner(session) &&
          config.machineSettingsEnabled &&
          config.growEnabled &&
          !config.protectedIds.includes(+body.vmid),
        403,
        'Disk changes are locked for this machine.',
      );
    };
    auth();
    const path = guestPath(body);
    const { action, node, vmid, type, token } = body;
    const base = '/nodes/' + node;
    const get = (url) => pve(url, session);
    check(['review', 'grow', 'status'].includes(action));
    let records = sessions.get(session);
    if (!records) sessions.set(session, (records = new Map()));
    const saved = records.get(path);
    const valid = () =>
      check(
        saved &&
          records.get(path) === saved &&
          saved.token === token &&
          saved.path === path &&
          saved.until > Date.now(),
        409,
        'Review expired. Check Task history and reopen the machine.',
      );
    const save = (info, seconds) => {
      const token = randomUUID();
      if (records.size >= 24 && !records.has(path)) records.delete(records.keys().next().value);
      records.set(path, { ...info, path, token, until: Date.now() + seconds * 1000 });
      return token;
    };
    const content = type === 'lxc' ? 'rootdir' : 'images';
    const volumes = (store) => get(base + '/storage/' + store + '/content?vmid=' + vmid);
    if (action === 'status') {
      only(body, [...fields, 'token']);
      valid();
      check(saved.upid);
      const task = await get(base + '/tasks/' + encodeURIComponent(saved.upid) + '/status');
      auth();
      valid();
      if (task.status === 'running') return { state: 'running' };
      check(
        task.status === 'stopped' && task.exitstatus === 'OK',
        409,
        'Disk growth did not finish successfully. Check Task history and the current disk size.',
      );
      const [cfg, rows] = await Promise.all([get(path + '/config'), volumes(saved.expected.storage)]);
      auth();
      valid();
      const disk = parse(saved.expected.disk, cfg[saved.expected.disk], body);
      check(
        disk &&
          disk.volid === saved.expected.volid &&
          disk.size === saved.expected.size &&
          rows.some((v) => compatible(v, disk, vmid, content)),
        409,
        'The task ended but the new size could not be verified. Check the disk in Proxmox before retrying.',
      );
      records.delete(path);
      return { state: 'complete', size: disk.size };
    }
    const apply = action === 'grow';
    const { amount, disk } = body;
    only(body, apply ? [...fields, 'token', 'amount', 'disk', 'confirmation'] : fields);
    if (apply) {
      valid();
      check(
        !saved.upid &&
          Number.isSafeInteger(amount) &&
          amount >= 1 &&
          amount <= 1024 &&
          saved.disks.some((d) => d.disk === disk && amount <= d.limit),
      );
      check(
        body.confirmation === 'GROW ' + node + '/' + vmid + '/' + disk + ' +' + amount + ' GiB',
        400,
        'Type the exact growth confirmation.',
      );
    }
    check(!pending.has(+vmid), 409, 'Another disk operation is starting.');
    if (apply) pending.add(+vmid);
    try {
      const [cfg, inventory, stores] = await Promise.all([
        get(path + '/config'),
        get('/cluster/resources?type=vm'),
        get(base + '/storage'),
      ]);
      auth();
      check(
        !cfg.lock &&
          !Number(cfg.template) &&
          typeof cfg.digest === 'string' &&
          /^[a-f0-9]{40}$/i.test(cfg.digest) &&
          inventory.some(
            (v) =>
              v.node === node &&
              v.type === type &&
              +v.vmid === +vmid &&
              !Number(v.template) &&
              ['running', 'stopped'].includes(v.status),
          ),
        409,
        'Machine moved, locked or unavailable. Refresh the inventory.',
      );
      const entries = Object.entries(cfg)
        .map(([key, value]) => parse(key, value, body))
        .filter(Boolean);
      const disks = [];
      for (const store of stores) {
        const items = entries.filter((d) => d.storage === store.storage && (!apply || d.disk === disk));
        if (
          !items.length ||
          (store.node && store.node !== node) ||
          Number(store.active) !== 1 ||
          Number(store.enabled) !== 1 ||
          !String(store.content).split(',').includes(content) ||
          !Number.isSafeInteger(+store.avail) ||
          +store.avail < 0
        )
          continue;
        const rows = await volumes(store.storage);
        auth();
        for (const d of items) {
          if (
            entries.filter((other) => other.volid === d.volid).length !== 1 ||
            rows.filter((v) => v.volid === d.volid).length !== 1 ||
            !rows.some((v) => compatible(v, d, vmid, content))
          )
            continue;
          disks.push({
            ...d,
            free: +store.avail,
            limit: Math.max(0, Math.min(1024, Math.floor(+store.avail / G) - 8)),
          });
        }
      }
      if (!apply) return { disks, token: save({ disks, digest: cfg.digest }, 120) };
      const current = disks.find((d) => d.disk === disk),
        old = saved.disks.find((d) => d.disk === disk);
      valid();
      check(
        current &&
          old.volid === current.volid &&
          old.size === current.size &&
          amount <= current.limit &&
          cfg.digest === saved.digest,
        409,
        'The disk, configuration or available space changed. Review it again.',
      );
      auth();
      records.delete(path);
      const upid = await pve(
        path + '/resize',
        session,
        { disk, size: '+' + amount + 'G', digest: cfg.digest },
        'PUT',
      );
      auth();
      check(
        typeof upid === 'string' && upid.startsWith('UPID:' + node + ':') && /^UPID:[^/\s?#]+:$/.test(upid),
        502,
        'Growth request could not be verified. Check Task history before retrying.',
      );
      return {
        state: 'running',
        token: save({ upid, expected: { ...current, size: current.size + amount * G } }, 1800),
      };
    } finally {
      if (apply) pending.delete(+vmid);
    }
  };
}
