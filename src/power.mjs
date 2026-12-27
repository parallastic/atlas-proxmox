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
