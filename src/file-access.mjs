import { isOwner } from './authority.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';

// Only the Via host LXC bridge uses this policy. A change cannot introduce a
// target, grant a Proxmox privilege or change a power or configuration lock.
export function createFileAccess({ env, targets, permitted, check, isActive, pve, channels, close }) {
  const path = env.ATLAS_FILE_POLICY;
  const blocked = new Set((env.PROTECTED_IDS || '').split(',').map(Number));
  const mapped = new Map();
  for (const target of targets.values()) {
    if (!target.container) continue;
    const { node, hostKey, container: vmid } = target;
    const key = createHash('sha256')
      .update(JSON.stringify([node, hostKey, vmid]))
      .digest('hex');
    const locked = target.python || target.serviceReadOnly;
    mapped.set(vmid, { key, target, locked, defaultWritable: !target.readOnly });
  }
  const enabled = !!path && !!mapped.size;
  let revision = randomUUID();
  let overrides = {};
  if (enabled) {
    if (!isAbsolute(path) || path === env.SFTP_TARGETS_FILE)
      throw Error('Use a separate absolute ATLAS_FILE_POLICY path.');
    try {
      overrides = JSON.parse(readFileSync(path, 'utf8'));
      if (
        !overrides ||
        Array.isArray(overrides) ||
        typeof overrides !== 'object' ||
        !Object.entries(overrides).every(
          ([key, value]) => /^[a-f0-9]{64}$/.test(key) && ['read', 'write'].includes(value),
        )
      )
        throw Error();
    } catch (err) {
      if (err.code !== 'ENOENT') throw Error('Cannot load ATLAS_FILE_POLICY. Check its contents and permissions.');
    }
  }
  function apply({ target, key, locked, defaultWritable }) {
    target.readOnly = locked || (overrides[key] ? overrides[key] === 'read' : !defaultWritable);
    target.fileOverride = !target.readOnly && blocked.has(target.container);
  }
  for (const entry of mapped.values()) apply(entry);
  function snapshot(visible) {
    const rows = visible
      .map(({ key, target, locked, defaultWritable }) => ({
        vmid: target.container,
        node: target.node,
        mode: locked ? 'default' : overrides[key] || 'default',
        writable: !target.readOnly,
        defaultWritable,
        protected: blocked.has(target.container),
        locked,
      }))
      .sort((a, b) => a.vmid - b.vmid);
    return { revision, rows };
  }
  async function handle(session, body) {
    const authorize = () =>
      check(
        enabled && isActive(session) && isOwner(session),
        403,
        'Only the host administrator can manage file permissions.',
      );
    authorize();
    check(body && typeof body === 'object' && !Array.isArray(body));
    const change = !!Object.keys(body).length;
    if (change)
      check(
        Object.keys(body).every((k) => ['revision', 'vmid', 'node', 'mode', 'confirm'].includes(k)) &&
          body.confirm === true &&
          Number.isSafeInteger(body.vmid) &&
          typeof body.node === 'string' &&
          typeof body.revision === 'string' &&
          ['default', 'write', 'read'].includes(body.mode),
        400,
        'Confirm one container and its file permission.',
      );
    const guests = await pve('/cluster/resources?type=vm', session);
    const allowed = new Set();
    for (const node of new Set([...mapped.values()].map((e) => e.target.node))) {
      if (await permitted(session, '/nodes/' + node, 'Sys.Console')) allowed.add(node);
    }
    const visible = [...mapped.values()].filter(
      ({ target }) =>
        allowed.has(target.node) &&
        guests.some(
          (g) => g.node === target.node && g.type === 'lxc' && !g.template && Number(g.vmid) === target.container,
        ),
    );
    authorize();
    if (!change) return snapshot(visible);
    const entry = mapped.get(body.vmid);
    check(
      visible.includes(entry) &&
        entry.target.node === body.node &&
        !entry.locked &&
        (await permitted(session, '/vms/' + body.vmid, 'VM.Console')),
      403,
      'File permissions cannot be changed for this container.',
    );
    // No await between the last checks, durable rename and channel invalidation.
    authorize();
    check(revision === body.revision, 409, 'File permissions changed. Reload and try again.');
    const affected = [];
    for (const links of channels.values())
      for (const [owner, link] of links) {
        if (link.id !== 'lxc:' + body.vmid) continue;
        check(!link.busy, 409, 'A file operation is running. Wait for it to finish and try again.');
        affected.push([owner, links]);
      }
    const next = { ...overrides };
    if (body.mode === 'default') delete next[entry.key];
    else next[entry.key] = body.mode;
    const temp = path + '.' + randomUUID();
    try {
      writeFileSync(temp, JSON.stringify(next) + '\n', { mode: 0o600, flag: 'wx' });
      renameSync(temp, path);
    } catch {
      try {
        unlinkSync(temp);
      } catch {}
      check(false, 500, 'Cannot save file permissions. Check Atlas storage.');
    }
    overrides = next;
    revision = randomUUID();
    apply(entry);
    for (const [owner, links] of affected) close(owner, links);
    return snapshot(visible);
  }
  return { enabled, handle, get revision() { return revision; } };
}
