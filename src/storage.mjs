import { isOwner } from './authority.mjs';
import { posix } from 'node:path';

const array = (value) => (Array.isArray(value) ? value : []);
const str = (value) => (typeof value === 'string' ? value.trim() : '');
const label = (value) => (/^[\w+.-]{1,100}$/.test(str(value)) && !value.includes('..') ? str(value) : '');
const device = (value) => {
  const key = label(str(value).replace(/^\/dev\//, ''));
  return key ? '/dev/' + key : null;
};
// Some PVE versions return partition rows alongside their parent drives.
const parentPath = (path) =>
  /^([/]dev[/](?:nvme\d+(?:c\d+)?n\d+|mmcblk\d+|md\d+|loop\d+))p\d+$/.exec(path)?.[1] ??
  /^([/]dev[/](?:sd|hd|vd|xvd)[a-z]+)\d+$/.exec(path)?.[1];
const count = (value) => {
  if (typeof value !== 'number' && !/^\d+(\.\d+)?$/.test(str(value))) return null;
  const n = Math.round(Number(value));
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
};
const sum = (values) => (values.length && !values.includes(null) ? values.reduce((a, b) => a + b, 0) : null);
const diskPart = (name, kind, size, used = null, available = null) => ({
  name,
  kind,
  size,
  used,
  available,
  stores: [],
  allocated: null,
  metadataUsed: null,
  metadataSize: null,
});
const includesPath = (parent, path) => parent === '/' || path === parent || path.startsWith(parent + '/');
const mountPath = (value) =>
  typeof value === 'string' && /^\/[a-zA-Z0-9_ .+\/-]{0,500}$/.test(value) && !value.split('/').includes('..')
    ? posix.normalize(value).replace(/\/$/, '') || '/'
    : null;
const contentTypes = (value) => (Array.isArray(value) ? value : str(value).split(/[,\s]+/));
const listed = (item) =>
  item &&
  label(item.storage) &&
  item.enabled != 0 &&
  (item.active == 1 || (item.active == null && ['available', 'active'].includes(item.status)));
const needsVolumes = (item) => contentTypes(item.content).some((c) => c === 'images' || c === 'rootdir');
function estimate(lv) {
  const size = count(lv?.lv_size);
  if (size === null || !/^\d+(?:\.\d+)?$/.test(String(lv.data_percent).trim())) return null;
  const percent = Number(lv.data_percent);
  return percent <= 100 ? Math.round((size * percent) / 100) : null;
}

export function createStorage({ pve, check, isActive, guestPath, only, files }) {
  return async function report(session, body) {
    const active = () => check(isActive(session), 401, 'Sign in again.');
    active();
    check(isOwner(session), 403, 'Host storage details require an administrator.');
    only(body, ['node']);
    const base = guestPath({ type: 'node', node: body.node }, true);
    let partial = false;
    async function optional(read) {
      active();
      try {
        const data = await read();
        if (data == null) partial = true;
        return data;
      } catch (err) {
        if (err?.status === 401 || err?.status === 403) throw err;
        partial = true;
        return null;
      }
    }
    const get = (path) => optional(() => pve(path, session));
    const [disks, groups, thin, stores, settings, facts] = await Promise.all([
      get(base + '/disks/list?include-partitions=1'),
      get(base + '/disks/lvm'),
      get(base + '/disks/lvmthin'),
      get(base + '/storage'),
      get('/storage'),
      optional(() => files?.storageFacts?.(session, body.node)),
    ]);
    active();
    if (![disks, groups?.children, thin, stores, settings, facts?.blocks, facts?.volumes].every(Array.isArray))
      partial = true;
    const configured = new Map(
      array(settings)
        .filter((s) => label(s?.storage))
        .map((s) => [s.storage, s]),
    );
    const locations = new Map();
    for (const item of array(stores).filter(listed))
      locations.set(item.storage, { ...configured.get(item.storage), ...item });
    const content = new Map();
    const imageStores = [...locations.values()].filter(needsVolumes);
    for (let index = 0; index < imageStores.length; index += 4) {
      await Promise.all(
        imageStores.slice(index, index + 4).map(async ({ storage }) => {
          const rows = await get(base + '/storage/' + storage + '/content');
          if (Array.isArray(rows)) content.set(storage, rows);
          else partial = true;
        }),
      );
    }
    active();

    const drives = new Map(),
      partitions = new Map(),
      owners = new Map(),
      blocks = new Map();
    function addDrive(raw, path) {
      if (!path || drives.has(path)) return;
      const model = str(raw.model);
      const drive = {
        path,
        model: /^[a-z\d_ .()\/+:-]{1,120}$/i.test(model) ? model : null,
        type: label(raw.type) || null,
        health: label(raw.health) || null,
        size: count(raw.size),
        assigned: null,
        used: null,
        unallocated: null,
        parts: [],
      };
      drives.set(path, drive);
      owners.set(path, drive);
      partitions.set(drive, new Map());
    }
    const flatParts = [];
    for (const d of array(disks)) {
      const path = device(d?.devpath ?? d?.path);
      if (!path) continue;
      const parent = parentPath(path);
      if (parent || d.type === 'part' || d.type === 'partition') flatParts.push({ parent, path, size: d.size });
      else addDrive(d, path);
    }
    for (const b of array(facts?.blocks)) {
      if (!b) continue;
      const path = device(b.kname ?? b.name ?? b.path);
      if (!path) continue;
      blocks.set(path, b);
      if (b.type === 'disk') addDrive(b, path);
    }
    const partition = (drive, path, size) => {
      if (!drive || !path || path === drive.path) return;
      owners.set(path, drive);
      partitions.get(drive).set(path, count(size) ?? partitions.get(drive).get(path) ?? null);
    };
    for (const item of flatParts)
      partition(drives.get(item.parent ?? device(blocks.get(item.path)?.pkname)), item.path, item.size);
    for (const d of array(disks)) {
      const drive = drives.get(device(d?.devpath ?? d?.path));
      for (const item of array(d?.partitions))
        partition(drive, device(item?.devpath ?? item?.path ?? item?.name), item?.size);
    }
    for (const [path, b] of blocks) if (b.type === 'part') partition(drives.get(device(b.pkname)), path, b.size);

    // With multiple physical volumes in one VG, the aggregate free space
    // and thin-pool usage cannot be attributed to one drive.
    const vgDrives = new Map(),
      physical = new Set(),
      vgFree = new Map();
    for (const vg of array(groups?.children)) {
      const pvs = array(vg?.children);
      for (const pv of pvs) physical.add(device(pv?.name));
      if (pvs.length !== 1 || !label(vg?.name)) {
        partial = true;
        continue;
      }
      const path = device(pvs[0]?.name),
        drive = owners.get(path);
      if (!drive) {
        partial = true;
        continue;
      }
      vgDrives.set(vg.name, drive);
      const free = count(vg.free) ?? count(pvs[0].free);
      if (free === null) partial = true;
      else vgFree.set(drive, (vgFree.get(drive) ?? 0) + free);
    }
    const volumesById = new Map(),
      thinDevices = new Set(),
      lvDrives = new Map();
    for (const lv of array(facts?.volumes)) {
      const vg = label(lv?.vg_name),
        name = label(lv?.lv_name);
      if (!vg || !name) continue;
      volumesById.set(vg + '/' + name, lv);
      const key = vg.replaceAll('-', '--') + '-' + name.replaceAll('-', '--');
      if (lv.pool_lv) thinDevices.add(key);
      if (vgDrives.has(vg)) lvDrives.set(key, vgDrives.get(vg));
    }
    const pools = new Map();
    for (const row of array(thin)) {
      const vg = label(row?.vg),
        lv = label(row?.lv);
      if (!vg || !lv) continue;
      const id = vg + '/' + lv;
      if (pools.has(id)) continue;
      const drive = vgDrives.get(vg);
      if (!drive) {
        partial = true;
        continue;
      }
      const size = count(row.lv_size),
        used = count(row.used);
      const part = diskPart(
        id,
        'LVM thin',
        size,
        used,
        size !== null && used !== null ? Math.max(0, size - used) : null,
      );
      part.metadataUsed = count(row.metadata_used);
      part.metadataSize = count(row.metadata_size);
      pools.set(id, part);
      drive.parts.push(part);
    }

    const mounts = [];
    for (const [path, b] of blocks) {
      const mount = mountPath(b.mountpoint);
      const swap = b.mountpoint === '[SWAP]' || b.fstype === 'swap';
      if (!mount && !swap) continue;
      const drive = owners.get(path) ?? lvDrives.get(b.name) ?? owners.get(device(b.pkname));
      if (!drive) {
        partial = true;
        continue;
      }
      // Mapped thin LVs share the pool's physical data. Their filesystems
      // may also be mounted by the host. Never add them a second time.
      if (b.type === 'lvm' && thinDevices.has(b.name)) continue;
      const part = swap
        ? diskPart('Swap', 'swap', count(b.size))
        : diskPart(mount, label(b.fstype) || 'Filesystem', count(b.size), count(b.fsused), count(b.fsavail));
      drive.parts.push(part);
      if (mount) mounts.push({ mount, part });
    }
    mounts.sort((a, b) => b.mount.length - a.mount.length);
    for (const drive of drives.values()) {
      const sizes = [...partitions.get(drive).values()];
      drive.assigned = sizes.length
        ? sum(sizes)
        : physical.has(drive.path) || drive.parts.length
          ? drive.size
          : Array.isArray(disks) && Array.isArray(facts?.blocks)
            ? 0
            : null;
      if (drive.size !== null && drive.assigned !== null) {
        // Extents still free inside a VG are part of its physical partition.
        drive.assigned = Math.min(drive.size, Math.max(0, drive.assigned - (vgFree.get(drive) ?? 0)));
        drive.unallocated = drive.size - drive.assigned;
      }
      const measured = drive.parts.map((p) => p.used).filter((n) => n !== null);
      drive.used = sum(measured);
    }

    const volumes = [],
      seen = new Set();
    for (const store of locations.values()) {
      const storage = store.storage,
        vg = label(store.vgname),
        pool = label(store.thinpool);
      const path = store.type === 'dir' ? mountPath(store.path) : null;
      const part =
        vg && pool
          ? pools.get(vg + '/' + pool)
          : path
            ? mounts.find((m) => includesPath(m.mount, path))?.part
            : null;
      if (part) part.stores.push(storage);
      if (!content.has(storage)) continue;
      if (part) part.allocated ??= 0;
      for (const row of content.get(storage)) {
        if (!['images', 'rootdir'].includes(row?.content)) continue;
        const vmid = count(row.vmid),
          volid = str(row.volid);
        if (!vmid || !volid.startsWith(storage + ':')) continue;
        const name = volid.slice(storage.length + 1).replace(/^\d+\//, '');
        if (!label(name)) continue;
        const id = (vg ? 'vg:' + vg : path ? 'dir:' + path : 'store:' + storage) + '/' + name;
        if (seen.has(id)) continue;
        seen.add(id);
        const lv = vg ? volumesById.get(vg + '/' + name) : null;
        const size = count(row.size) ?? count(lv?.lv_size);
        const used = lv && (!pool || lv.pool_lv === pool) ? estimate(lv) : null;
        volumes.push({ storage, vmid, name, size, used });
        if (part && size !== null) part.allocated += size;
      }
    }
    const capacity = array(stores)
      .filter(listed)
      .map((s) => ({ storage: s.storage, used: count(s.used), total: count(s.total), avail: count(s.avail) }));
    return { drives: [...drives.values()], volumes, capacity, partial };
  };
}
