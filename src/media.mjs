import { isOwner } from './authority.mjs';

// Match a single known content directory and one filename, never an arbitrary PVE drive string.
export function mediaStore(type, value) {
  if (typeof value !== 'string' || value.length > 255 || value.includes('..')) return null;
  const match =
    type === 'image'
      ? /^([a-z][\w.-]*):iso\/[a-z0-9_][\w.+~-]*\.img$/i.exec(value)
      : type === 'qemu'
        ? /^([a-z][\w.-]*):iso\/[a-z0-9_][\w.+~-]*\.iso$/i.exec(value)
        : /^([a-z][\w.-]*):vztmpl\/[a-z0-9_][\w.+~-]*\.tar(?:\.(?:gz|xz|zst|bz2))?$/i.exec(value);
  return match?.[1] ?? null;
}

const optical = /^(?:ide|scsi|sata)\d+$|^cdrom$/;
const flag = (v) => v === 1 || v === '1' || v === true;
const mounted = (disk, volid) =>
  typeof disk === 'string' && disk.split(',').some((value) => value === volid || value === 'file=' + volid);

export function createMediaLibrary({ check, only, guestPath, pve, isActive, config }) {
  const pending = new Set();
  const tasks = new WeakMap();

  return async function library(session, path, b) {
    function authorize() {
      check(isActive(session), 401, 'Sign in again.');
      check(isOwner(session) && config.mediaDeleteEnabled, 403, 'Media deletion is disabled for this account.');
    }
    authorize();
    const { node, storage, volid, size, ctime } = b;
    const base = guestPath({ node, type: 'node' }, true);
    const get = (url) => pve(url, session);
    const unknown = 'Deletion was not confirmed. Check Task history before retrying.';
    if (path === '/api/library/status') {
      only(b, ['node', 'upid']);
      const task = tasks.get(session)?.get(b.upid);
      check(task?.node === node && task.until > Date.now(), 403, 'Check Task history for this operation.');
      const r = await get(base + '/tasks/' + encodeURIComponent(b.upid) + '/status');
      authorize();
      if (r?.status === 'running') return { status: 'running' };
      check(r?.status === 'stopped', 502, unknown);
      return { status: 'stopped', exitstatus: r.exitstatus === 'OK' ? 'OK' : 'Failed' };
    }
    check(path === '/api/library/remove', 404);
    only(b, ['node', 'storage', 'volid', 'size', 'ctime', 'confirm']);
    const kind =
      typeof storage === 'string' &&
      storage &&
      (mediaStore('qemu', volid) === storage || mediaStore('image', volid) === storage
        ? 'iso'
        : mediaStore('lxc', volid) === storage
          ? 'vztmpl'
          : '');
    check(
      kind && b.confirm === volid,
      400,
      'Confirm one installation image or LXC template by its exact volume ID.',
    );
    check(
      Number.isSafeInteger(size) && size >= 0 && Number.isSafeInteger(ctime) && ctime > 0,
      400,
      'Refresh the file list first.',
    );
    check(!pending.has(volid), 409, 'Deletion is already in progress.');
    pending.add(volid);
    try {
      const store = base + '/storage/' + storage;
      const status = await get(store + '/status');
      check(
        flag(status?.active) && flag(status.enabled) && status.content?.split(',').includes(kind),
        409,
        'Storage unavailable.',
      );
      authorize();
      if (kind === 'iso') {
        // A stopped VM may need this ISO on the next boot. Pending hardware
        // changes and all visible nodes using shared media count too.
        const all = await get('/cluster/resources?type=vm');
        check(Array.isArray(all), 502, 'Cannot check attached media.');
        const shared = ![0, '0', false].includes(status.shared);
        const machines = all.filter((g) => g.type === 'qemu' && (shared || g.node === node));
        for (let start = 0; start < machines.length; start += 4) {
          authorize();
          await Promise.all(
            machines.slice(start, start + 4).map(async (g) => {
              const rows = await get(guestPath(g) + '/pending');
              check(Array.isArray(rows) && rows.length, 409, 'Unable to check all VM drives.');
              const used = rows.some(
                (r) => optical.test(r.key) && (mounted(r.value, volid) || mounted(r.pending, volid)),
              );
              check(!used, 409, 'Eject this ISO from VM ' + g.vmid + ' on ' + g.node + ' before deleting it.');
            }),
          );
        }
      }
      authorize();
      const items = await get(store + '/content?content=' + kind);
      const matches = Array.isArray(items) && items.filter((r) => r.volid === volid);
      const file = matches?.length === 1 && matches[0];
      check(
        file &&
          file.content === kind &&
          !flag(file.protected) &&
          file.vmid == null &&
          file.size != null &&
          Number(file.size) === size &&
          Number(file.ctime) === ctime,
        409,
        'The selected file changed, is protected or is missing. Refresh before deleting.',
      );
      authorize();
      // No force flag, paths, user-provided API parameters or host shell.
      const upid = await pve(store + '/content/' + encodeURIComponent(volid), session, {}, 'DELETE');
      authorize();
      if (upid === null) return { ok: true };
      check(
        typeof upid === 'string' &&
          upid.length <= 512 &&
          upid.startsWith('UPID:' + node + ':') &&
          upid.split(':')[5] === 'imgdel' &&
          !/[\u0000-\u001f]/.test(upid),
        502,
        unknown,
      );
      if (!tasks.has(session)) tasks.set(session, new Map());
      const recent = tasks.get(session);
      if (recent.size >= 24) recent.delete(recent.keys().next().value);
      recent.set(upid, { node, until: Date.now() + 3600000 });
      return { ok: true, upid };
    } finally {
      pending.delete(volid);
    }
  };
}
