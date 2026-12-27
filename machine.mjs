import { isOwner } from './authority.mjs';
import { isIP } from 'node:net';

const identity = ['node', 'type', 'vmid'];
const metadata = ['name', 'tags', 'description'];
const startup = { startupOrder: 'order', startupDelay: 'up', shutdownTimeout: 'down' };
const startupKeys = Object.keys(startup);
const settings = {
  lxc: [...metadata, 'onboot', ...startupKeys, 'cores', 'memory', 'swap', 'cpulimit'],
  qemu: [...metadata, 'onboot', ...startupKeys, 'cores', 'memory', 'sockets', 'balloon'],
};
const validDigest = (v) => typeof v === 'string' && /^[a-f0-9]{40}$/i.test(v);
const integer = (n, low, high) => Number.isSafeInteger(n) && n >= low && n <= high;
const validName = (s) =>
  typeof s === 'string' &&
  s.length <= 253 &&
  s.split('.').every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part));
const text = (s) => (typeof s === 'string' ? s : '');
const tags = (s) => s.split(/[;,\s]+/).filter(Boolean);
const truth = (value) => value === true || value === 'on' || value === 'yes' || Number(value) === 1;

// Return only formatted summaries, never complete PVE device definitions,
// backing file paths, serial numbers, cloud-init secrets or remote URIs.
function deviceRows(cfg) {
  const rows = [];
  for (const key of Object.keys(cfg).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))) {
    const nic = /^net\d{1,3}$/.test(key);
    if (!nic && !/^(?:rootfs|(?:mp|virtio|scsi|sata|ide)\d{1,3})$/.test(key)) continue;
    const value = cfg[key];
    if (typeof value !== 'string') continue;
    const parts = value.split(',');
    const option = (name) => parts.find((s) => s.startsWith(name + '='))?.slice(name.length + 1);
    const summary = [];
    if (nic) {
      const model = option('model') ?? parts[0].split('=')[0];
      if (/^(virtio|e1000e?|rtl8139|vmxnet3|veth)$/.test(model)) summary.push(model);
      const bridge = option('bridge');
      if (bridge && /^[A-Za-z0-9_.-]{1,15}$/.test(bridge)) summary.push(bridge);
      const vlan = option('tag');
      if (vlan && /^\d{1,4}$/.test(vlan)) summary.push('VLAN ' + vlan);
      for (const field of ['ip', 'ip6']) {
        const ip = option(field);
        if (ip === 'dhcp' || ip === 'auto') summary.push(ip === 'auto' ? 'SLAAC' : 'DHCP');
        else if (ip && /^[a-f\d.:]+(?:\/\d{1,3})?$/i.test(ip) && isIP(ip.split('/')[0])) summary.push(ip);
      }
      if (truth(option('link_down'))) summary.push('Disconnected');
      if (!summary.length) summary.push('Network adapter');
    } else {
      const cd = option('media') === 'cdrom';
      summary.push(
        cd
          ? parts[0].replace(/^file=/, '') === 'none'
            ? 'Empty CD/DVD drive'
            : 'CD/DVD drive'
          : key === 'rootfs'
            ? 'Root disk'
            : key.startsWith('mp')
              ? 'Mount point'
              : 'Disk',
      );
      const size = option('size');
      if (size && /^\d+(?:\.\d+)?[KMGTPE]?$/i.test(size)) summary.push(size);
      if (truth(option('ro'))) summary.push('Read only');
    }
    rows.push({ label: key, value: summary.join(' · ') });
  }
  return rows;
}

// The three startup values share one PVE property. Do not rewrite any part
// of it when the server returns syntax this version cannot round-trip.
export function readStartup(raw) {
  const result = { startupOrder: null, startupDelay: null, shutdownTimeout: null };
  if (raw == null || raw === '') return result;
  if (typeof raw !== 'string' && !integer(raw, 0, 2147483647)) return null;
  const parts = String(raw).split(',');
  for (const [index, part] of parts.entries()) {
    const match = /^(?:(order|up|down)=)?([0-9]+)$/.exec(part);
    if (!match || (!match[1] && index !== 0)) return null;
    const key = startupKeys.find((field) => startup[field] === (match[1] || 'order'));
    const n = Number(match[2]);
    if (result[key] !== null || !integer(n, 0, 2147483647)) return null;
    result[key] = n;
  }
  return result;
}

function view(cfg, lxc, protectedId) {
  const memory = /^(?:current=)?(\d+)(?:,|$)/.exec(String(cfg.memory ?? 512));
  const boot = readStartup(cfg.startup);
  const values = {
    ...boot,
    name: text(lxc ? cfg.hostname : cfg.name),
    tags: text(cfg.tags),
    description: text(cfg.description),
    onboot: truth(cfg.onboot),
    cores: lxc && cfg.cores == null ? null : Number(cfg.cores ?? 1),
    memory: memory ? Number(memory[1]) : null,
    ...(lxc
      ? { swap: Number(cfg.swap ?? 512), cpulimit: Number(cfg.cpulimit ?? 0) }
      : { sockets: Number(cfg.sockets ?? 1), balloon: cfg.balloon == null ? null : Number(cfg.balloon) }),
  };
  const increaseOnly =
    protectedId && lxc ? ['cores', 'memory', 'swap'].filter((field) => Number.isFinite(values[field])) : [];
  const fields = protectedId ? [...metadata, ...increaseOnly] : settings[lxc ? 'lxc' : 'qemu'];
  // Never silently replace advanced VM memory options with a bare MiB count.
  const advanced = !memory || memory[0].endsWith(',');
  const editable = fields.filter(
    (key) => (boot || !startupKeys.includes(key)) && !(advanced && (key === 'memory' || key === 'balloon')),
  );
  return {
    values,
    startupAdvanced: !boot,
    editable,
    increaseOnly,
    digest: cfg.digest,
    protected: protectedId,
    devices: deviceRows(cfg),
  };
}

function validate(changes, check) {
  for (const [key, value] of Object.entries(changes)) {
    switch (key) {
      case 'name':
        check(validName(value), 400, 'Use a DNS name with letters, digits and internal hyphens.');
        break;
      case 'tags': {
        check(typeof value === 'string' && value.length <= 4096, 400, 'Use a tag list up to 4,096 characters.');
        const list = tags(value);
        check(
          list.every((t) => /^[a-z0-9_][a-z0-9_.+-]*$/i.test(t)),
          400,
          'One or more tags contain unsupported characters.',
        );
        changes.tags = [...new Set(list)].join(';');
        break;
      }
      case 'description':
        check(
          typeof value === 'string' &&
            value.isWellFormed() &&
            !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value) &&
            value.length <= 8000,
          400,
          'Use plain text up to 8,000 characters for notes.',
        );
        break;
      case 'startupOrder':
      case 'startupDelay':
      case 'shutdownTimeout':
        check(
          value === null || integer(value, 0, 2147483647),
          400,
          'Use a nonnegative whole number for startup settings, or clear the field for the default.',
        );
        break;
      case 'onboot':
        check(typeof value === 'boolean', 400, 'Choose whether to start at boot.');
        break;
      case 'cpulimit':
        check(Number.isFinite(value) && value >= 0 && value <= 8192, 400, 'Set the CPU limit between 0 and 8192.');
        break;
      case 'cores':
      case 'sockets':
        check(integer(value, 1, 8192), 400, 'Choose between 1 and 8192 cores or sockets.');
        break;
      case 'memory':
      case 'swap':
      case 'balloon':
        check(
          integer(value, key === 'memory' ? 16 : 0, 2147483647),
          400,
          'Use whole MiB values with at least 16 MiB of memory.',
        );
        break;
    }
  }
}

export function createMachineSettings({ pve, config, isActive, only, check, guestPath }) {
  return async function handle(session, path, body) {
    const active = () => check(isActive(session), 401, 'Sign in again.');
    active();
    check(config.machineSettingsEnabled && isOwner(session), 403, 'Machine settings are restricted.');
    const save = path === '/api/machine/save';
    check(save || path === '/api/machine/get', 404, 'Unknown settings operation.');
    only(body, save ? [...identity, 'digest', 'changes'] : identity);
    const url = guestPath(body) + '/config';
    const lxc = body.type === 'lxc';
    const protectedId = config.protectedIds.includes(+body.vmid);
    const changes = {};
    const clearable = lxc ? 'cores' : 'balloon';
    if (save) {
      check(validDigest(body.digest), 400, 'Reload settings before saving.');
      const input = body.changes;
      check(
        input && typeof input === 'object' && !Array.isArray(input) && Object.keys(input).length,
        400,
        'Choose settings to change.',
      );
      only(input, settings[body.type]);
      for (const [key, value] of Object.entries(input)) {
        check(
          !protectedId ||
            metadata.includes(key) ||
            (lxc && ['cores', 'memory', 'swap'].includes(key) && value !== null),
          403,
          'This setting is locked on protected machines.',
        );
        if (key !== clearable || value !== null) changes[key] = value;
      }
      validate(changes, check);
      if (input[clearable] === null) changes[clearable] = null;
    }

    // Default /config includes pending settings. The same digest goes in the
    // PUT so a second writer cannot win between our read and the PVE write.
    const cfg = await pve(url, session);
    active();
    check(validDigest(cfg?.digest), 502, 'Proxmox did not return a configuration version.');
    check(!truth(cfg.template) && !cfg.lock, 409, 'This machine is a template or is currently locked.');
    const state = view(cfg, lxc, protectedId);
    if (!save) return state;
    check(body.digest === cfg.digest, 409, 'Settings changed in Proxmox. Reload before saving.');
    const next = { ...state.values, ...changes };
    if (!lxc && ('memory' in changes || 'balloon' in changes))
      check(
        next.balloon == null || next.balloon <= next.memory,
        400,
        'Minimum memory cannot exceed total memory.',
      );
    if (!lxc && ('cores' in changes || 'sockets' in changes))
      check(
        next.cores * next.sockets >= Number(cfg.vcpus ?? 1),
        400,
        'The VM needs enough cores for its configured virtual CPUs.',
      );

    const patch = { digest: cfg.digest };
    const remove = [];
    let startupChanged = false;
    for (const [key, value] of Object.entries(changes)) {
      if (protectedId && !metadata.includes(key))
        check(
          state.increaseOnly.includes(key) && value >= state.values[key],
          403,
          'Protected containers only allow resource increases.',
        );
      check(state.editable.includes(key), 409, 'Use Proxmox to edit this advanced setting.');
      if (value === state.values[key]) continue;
      if (Object.hasOwn(startup, key)) {
        startupChanged = true;
        continue;
      }
      const field = lxc && key === 'name' ? 'hostname' : key;
      if (value === null || value === '') remove.push(field);
      else patch[field] = key === 'onboot' ? Number(value) : value;
    }
    if (startupChanged) {
      const parts = startupKeys.filter((key) => next[key] !== null).map((key) => startup[key] + '=' + next[key]);
      if (parts.length) patch.startup = parts.join(',');
      else remove.push('startup');
    }
    if (remove.length) patch.delete = remove.join(',');
    if (Object.keys(patch).length > 1) await pve(url, session, patch, 'PUT');
    return { ok: true };
  };
}
