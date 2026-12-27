import { isOwner } from './authority.mjs';

const standard = ['start', 'shutdown', 'reboot'];
const ownerOnly = ['reset', 'stop', 'suspend', 'resume'];
export const isPowerAction = action => standard.includes(action) || ownerOnly.includes(action);

function available(type, action, current) {
  const { status, qmpstatus, lock } = current;
  if (!['running', 'stopped', 'paused', 'suspended'].includes(status)) return false;

  // A VM suspended to disk has a saved state and an intentional 'suspended'
  // lock. Only Proxmox's resume operation is allowed to consume that state.
  if (lock === 'suspended') return action === 'resume';
  const paused = status === 'paused' || (type === 'qemu' && qmpstatus === 'paused');
  const suspended = status === 'suspended' || (type === 'qemu' && qmpstatus === 'suspended');
  if (action === 'resume') {
    // LXC checkpoint/restore is experimental. A checkpointed container can
    // appear stopped. Proxmox verifies that a checkpoint actually exists.
    return paused || suspended || (type === 'lxc' && status === 'stopped');
  }
  if (suspended) return false;
  if (paused) return action === 'stop';
  if (action === 'start') return status === 'stopped';
  return status === 'running' && (!qmpstatus || qmpstatus === 'running' || action === 'stop');
}

export async function controlPower(session, target, options) {
  const { authority, check, config, guestPath, isActive, only, pve } = options;
  only(target, ['type', 'node', 'vmid', 'action']);
  const { type, vmid, action } = target;
  const resource = guestPath(target);
  authority.requireTarget(session, vmid);
  check(!config.protectedIds.includes(Number(vmid)), 403, 'Power controls are disabled for this machine.');
  check(isPowerAction(action));
  check(action !== 'reset' || type === 'qemu', 400, 'Only virtual machines support hard reset.');
  if (ownerOnly.includes(action)) check(isOwner(session), 403, 'Atlas owner access is required for this action.');

  // The inventory can be stale and can report a paused VM as running.
  // Recheck with the user's ticket, then send only the selected operation.
  const current = await pve(resource + '/status/current', session);
  check(isActive(session), 401, 'Session expired. Sign in again.');
  check(!current?.template, 409, 'Templates cannot be powered on or off.');
  check(!current?.lock || current.lock === 'suspended', 409, 'This machine is locked.');
  check(current && available(type, action, current), 409, 'Machine state changed. Refresh and try again.');
  const upid = await pve(resource + '/status/' + action, session, {});
  check(
    typeof upid === 'string' && upid.startsWith('UPID:'),
    502,
    'Action result unknown. Check Proxmox tasks before retrying.',
  );
  return { upid };
}

// Deletion is separate from power actions. A short-lived review belongs to
// one login and is consumed before the first asynchronous write check.
export function createMachineDeletion({ authority, check, config, guestPath, isActive, only, pve }) {
  const reviews = new WeakMap();
  const tasks = new WeakMap();
  const pending = new Set();
  const identity = ['node', 'type', 'vmid'];
  const inactive = value => value === false || value === 0 || value === '0';
  const changed = 'Machine details changed. Refresh and review the machine again.';
  const unknown = 'Deletion was not confirmed. Check Task history before retrying.';

  function authorize(session) {
    check(isActive(session), 401, 'Session expired. Sign in again.');
    check(isOwner(session), 403, 'Only Atlas owners can delete machines.');
    check(config.powerEnabled && config.machineSettingsEnabled, 403, 'Enable Power controls and Machine settings first.');
  }

  async function inspect(session, resource, { node, type, vmid }) {
    const scope = '/vms/' + vmid;
    const [permissions, rows, cfg, live] = await Promise.all([
      pve('/access/permissions?path=' + encodeURIComponent(scope), session),
      pve('/cluster/resources?type=vm', session),
      pve(resource + '/config', session),
      pve(resource + '/status/current', session),
    ]);
    authorize(session);
    // A value of zero denotes an effective, non-propagating PVE privilege.
    check(Object.hasOwn(permissions?.[scope] || {}, 'VM.Allocate'), 403, 'VM.Allocate is required on this machine.');
    const matches = Array.isArray(rows) ? rows.filter(row => Number(row?.vmid) === vmid) : [];
    const guest = matches[0];
    check(matches.length === 1 && guest.node === node && guest.type === type &&
      Number(live?.vmid) === vmid && (!live.type || live.type === type), 409, changed);
    check(guest.status === 'stopped' && live.status === 'stopped' && (!live.qmpstatus || live.qmpstatus === 'stopped'),
      409, 'Stop the machine before deleting it.');
    check(!guest.hastate && inactive(live.ha?.managed) && !live.ha.state,
      409, 'Check high availability in Proxmox. Only unmanaged machines can be deleted.');
    check(typeof cfg?.digest === 'string' && /^[a-f0-9]{40}$/i.test(cfg.digest), 502, 'Cannot verify machine configuration.');
    for (const item of [guest, cfg, live]) {
      check(!item.lock && (item.template == null || inactive(item.template)) &&
        (item.protection == null || inactive(item.protection)), 409, 'Locked machines, protected machines and templates cannot be deleted.');
    }
    const name = type === 'qemu' ? cfg.name || 'VM ' + vmid : cfg.hostname || 'CT' + vmid;
    check(typeof name === 'string' && name === live.name && (!guest.name || name === guest.name) &&
      (!guest.uid || !live.uid || guest.uid === live.uid), 409, changed);
    return { name, digest: cfg.digest, uid: live.uid ?? guest.uid };
  }

  return async function deletion(session, path, body) {
    authorize(session);
    const { node, type, vmid } = body;
    if (path === '/api/machine/delete-status') {
      only(body, ['node', 'upid']);
      const task = tasks.get(session)?.get(body.upid);
      check(task && task.node === node && task.until > Date.now(), 403, 'Check Task history for this operation.');
      const result = await pve('/nodes/' + node + '/tasks/' + encodeURIComponent(body.upid) + '/status', session);
      authorize(session);
      if (result?.status === 'running') return { status: 'running' };
      check(result?.status === 'stopped', 502, unknown);
      return { status: 'stopped', exitstatus: result.exitstatus === 'OK' ? 'OK' : 'Failed' };
    }
    const preview = path === '/api/machine/delete-preview';
    check(preview || path === '/api/machine/delete', 404);
    only(body, preview ? identity : [...identity, 'name', 'digest', 'confirmation']);
    check(Number.isSafeInteger(vmid));
    const resource = guestPath(body);
    check(!config.protectedIds.includes(vmid) && !authority.serviceIds.includes(vmid), 403,
      'Protected machines and Atlas service containers cannot be deleted.');
    check(!pending.has(vmid), 409, 'A deletion is already in progress for this machine.');
    const confirmation = 'DELETE ' + (type === 'qemu' ? 'VM ' : 'LXC ') + vmid;
    if (preview) {
      const { name, digest, uid } = await inspect(session, resource, body);
      const details = { node, type, vmid, name, digest, confirmation };
      reviews.set(session, { ...details, uid, until: Date.now() + 300000 });
      return details;
    }
    check(body.confirmation === confirmation, 400, 'Type the exact confirmation phrase.');
    const review = reviews.get(session);
    check(review && review.until > Date.now() && review.node === node && review.type === type &&
      review.vmid === vmid && review.name === body.name && review.digest === body.digest,
      409, 'Review this machine again before deleting it.');
    reviews.delete(session);
    pending.add(vmid);
    try {
      const current = await inspect(session, resource, body);
      check(review.until > Date.now() && review.digest === current.digest && review.name === current.name &&
        review.uid === current.uid, 409, changed);
      authorize(session);
      // PVE DELETE has no digest parameter. An empty form carries the CSRF
      // header without force, skiplock, purge or destroy-unreferenced-disks.
      const upid = await pve(resource, session, {}, 'DELETE');
      authorize(session);
      const match = typeof upid === 'string' && upid.length <= 512 &&
        /^UPID:([\w.-]+):[\da-fA-F]+:[\da-fA-F]+:[\da-fA-F]+:(qmdestroy|vzdestroy):(\d+):[\w.@!+\\-]+:$/.exec(upid);
      check(match && match[1] === node && match[2] === (type === 'qemu' ? 'qmdestroy' : 'vzdestroy') &&
        match[3] === String(vmid), 502, unknown);
      if (!tasks.has(session)) tasks.set(session, new Map());
      const recent = tasks.get(session);
      if (recent.size >= 24) recent.delete(recent.keys().next().value);
      recent.set(upid, { node, until: Date.now() + 3600000 });
      return { upid };
    } finally {
      pending.delete(vmid);
    }
  };
}
