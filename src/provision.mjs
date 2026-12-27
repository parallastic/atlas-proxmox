import { isIPv4 } from 'node:net';
import { mediaStore } from './media.mjs';
import { isOwner } from './authority.mjs';

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;
const integer = (n, min, max) => Number.isSafeInteger(n) && n >= min && n <= max;
const flag = (v) => v === true || v === 1 || v === '1';
const validId = (id) => integer(id, 100, 999999999);
const name = (s) =>
  typeof s === 'string' &&
  s.length <= 253 &&
  s.split('.').every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part));
const diskStore = (s) => typeof s === 'string' && /^[a-z][\w.-]{0,252}$/i.test(s) && !s.includes('..');
const device = (s) => typeof s === 'string' && /^[a-z0-9][\w.-]{0,14}$/i.test(s) && !s.includes('..');
const capacity = (v) => {
  const n = typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v;
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
};
const identity = ['type', 'node'];
const common = [
  ...identity,
  'vmid',
  'name',
  'cores',
  'memory',
  'disk',
  'storage',
  'media',
  'bridge',
  'vlan',
  'onboot',
  'start',
  'confirm',
];
const fields = {
  qemu: [...common, 'os', 'bios', 'model', 'tpm'],
  lxc: [...common, 'swap', 'ip', 'gateway', 'dns', 'password', 'nesting'],
};

// A Proxmox volume ID also becomes part of a comma-separated drive property.
function makeForm(b) {
  const { vmid, name, cores, memory, storage, disk, media, bridge, vlan, type } = b;
  const form = { vmid, cores, memory, onboot: Number(b.onboot), start: Number(b.start) };
  const network = 'bridge=' + bridge + (vlan === null ? '' : ',tag=' + vlan);
  const allocation = storage + ':' + disk;
  if (type === 'lxc') {
    form.hostname = name;
    form.ostemplate = media;
    form.rootfs = allocation;
    form.swap = b.swap;
    form.unprivileged = 1;
    form.password = b.password;
    if (b.nesting) form.features = 'nesting=1';
    if (b.dns) form.nameserver = b.dns;
    if (bridge)
      form.net0 = 'name=eth0,type=veth,' + network + ',ip=' + b.ip + (b.gateway ? ',gw=' + b.gateway : '');
  } else {
    const windows = b.os === 'windows';
    const drive = windows ? 'sata0' : 'scsi0';
    form.name = name;
    form.ostype = windows ? (b.tpm ? 'win11' : 'win10') : b.os === 'linux' ? 'l26' : 'other';
    form.bios = b.bios;
    if (b.bios === 'ovmf') {
      form.machine = 'q35';
      form.efidisk0 = storage + ':1,efitype=4m,pre-enrolled-keys=' + Number(windows);
      if (b.tpm) form.tpmstate0 = storage + ':1,version=v2.0';
    }
    if (bridge) form.net0 = b.model + ',' + network;
    // Match the Proxmox x86 GUI CPU model for modern Windows installers.
    if (windows) form.cpu = 'x86-64-v2-AES';
    else form.scsihw = 'virtio-scsi-single';
    form[drive] = allocation;
    form.ide2 = media + ',media=cdrom';
    // An empty drive falls through to the installer. Reboots prefer the installed system.
    form.boot = 'order=' + drive + ';ide2';
  }
  return form;
}

export function createProvision({ check, only, guestPath, pve, isActive, config, authority }) {
  const starting = new Set();
  const tasks = new WeakMap();
  const reserved = (id) => config.protectedIds.includes(id) || authority?.serviceIds?.includes(id);
  const uncertain = 'Creation was not confirmed. Check Task history and the machine list before retrying.';

  function validate(b) {
    only(b, fields[b.type]);
    check(
      validId(b.vmid) && b.confirm === b.type + ':' + b.node + ':' + b.vmid,
      400,
      'Confirm this machine and target node.',
    );
    check(!reserved(b.vmid), 403, 'This machine ID is reserved. Choose another ID.');
    check(name(b.name), 400, 'Enter a valid hostname using letters, digits, hyphens and dots.');
    check(
      integer(b.cores, 1, 512) && integer(b.memory, b.type === 'lxc' ? 64 : 256, Number.MAX_SAFE_INTEGER),
      400,
      'Check the core count and memory size.',
    );
    check(integer(b.disk, 1, 131072) && diskStore(b.storage), 400, 'Check the disk size and target storage.');
    check(mediaStore(b.type, b.media), 400, 'Select a valid installation image.');
    check(typeof b.onboot === 'boolean' && typeof b.start === 'boolean');
    check(!b.start || config.powerEnabled, 403, 'Starting machines is disabled. Clear Start after creation.');
    check(b.bridge === '' || device(b.bridge), 400, 'Choose a valid network bridge or no network.');
    check(
      b.vlan === null || (b.bridge && integer(b.vlan, 1, 4094)),
      400,
      'Use a VLAN from 1 to 4094 with a network bridge.',
    );
    if (b.type === 'qemu') {
      check(['linux', 'windows', 'other'].includes(b.os) && ['virtio', 'e1000'].includes(b.model));
      check(['ovmf', 'seabios'].includes(b.bios) && typeof b.tpm === 'boolean');
      check(!b.tpm || b.bios === 'ovmf', 400, 'Choose UEFI firmware for TPM 2.0.');
      return;
    }
    check(typeof b.nesting === 'boolean' && integer(b.swap, 0, 1048576));
    check(
      typeof b.password === 'string' &&
        b.password.length >= 8 &&
        b.password.length <= 128 &&
        b.password.trim() &&
        b.password.isWellFormed() &&
        !/[\x00-\x1f\x7f]/.test(b.password),
      400,
      'Use an 8–128 character root password without control characters.',
    );
    if (b.dns !== undefined && b.dns !== '') {
      check(b.bridge && b.ip !== 'dhcp', 400, 'A DNS server can only be set with a static IPv4 address.');
      check(typeof b.dns === 'string' && isIPv4(b.dns), 400, 'Enter one IPv4 DNS server address.');
    }
    if (!b.bridge || b.ip === 'dhcp') {
      check(b.gateway === '' && (b.bridge || b.ip === ''), 400, 'Clear unused IP and gateway settings.');
    } else {
      const address = typeof b.ip === 'string' && /^([\d.]+)\/(?:[0-9]|[12]\d|3[0-2])$/.exec(b.ip);
      check(address && isIPv4(address[1]), 400, 'Enter a static IPv4 address with prefix length.');
      check(
        b.gateway === '' || (typeof b.gateway === 'string' && isIPv4(b.gateway)),
        400,
        'Check the IPv4 gateway.',
      );
    }
  }

  return async function provision(session, path, body) {
    const active = () => {
      check(isActive(session), 401, 'Sign in again.');
      check(
        isOwner(session) && config.machineCreateEnabled,
        403,
        'Machine creation requires an Atlas owner and an enabled installation.',
      );
    };
    active();
    const { node, type, vmid } = body;
    const base = guestPath({ node, type: 'node' }, true);
    const read = (url) => pve(url, session);
    if (path === '/api/provision/status') {
      only(body, ['node', 'upid']);
      const task = tasks.get(session)?.get(body.upid);
      check(task && task.node === node && task.until > Date.now(), 403, 'Open Task history to check this task.');
      const result = await read(base + '/tasks/' + encodeURIComponent(body.upid) + '/status');
      active();
      if (result?.status === 'running') return { status: 'running' };
      check(result?.status === 'stopped', 502, uncertain);
      return { status: 'stopped', exitstatus: result.exitstatus === 'OK' ? 'OK' : 'Failed' };
    }
    const create = path === '/api/provision/create';
    check(create || path === '/api/provision/options', 404);
    check(type === 'qemu' || type === 'lxc');
    if (create) validate(body);
    else only(body, identity);

    const warnings = [];
    async function optionalList(url, warning) {
      try {
        const rows = await read(url);
        if (Array.isArray(rows)) return rows;
      } catch (err) {
        if (err.status === 401) throw err;
      }
      warnings.push(warning);
      return [];
    }

    async function inventory() {
      const list = await read('/nodes');
      active();
      const host = Array.isArray(list) && list.find((n) => n.node === node);
      check(
        host && host.status === 'online',
        409,
        'This node is offline or no longer visible. Choose an online node.',
      );
      const maxcpu = capacity(host.maxcpu),
        maxmem = capacity(host.maxmem);
      check(maxcpu && maxmem, 502, 'Could not read the CPU or memory capacity of this node.');
      const [stores, links] = await Promise.all([
        read(base + '/storage?enabled=1'),
        create && !body.bridge
          ? []
          : optionalList(
              base + '/network?type=any_bridge',
              'Could not list network bridges. Check node permissions.',
            ),
      ]);
      active();
      check(Array.isArray(stores), 502, 'Could not read storage for this node.');
      const bridges = links
        .filter(
          (r) =>
            (!r.node || r.node === node) &&
            ['bridge', 'OVSBridge'].includes(r.type) &&
            flag(r.active) &&
            device(r.iface),
        )
        .map((r) => r.iface)
        .sort();
      const diskTypes = type === 'lxc' ? ['rootdir', 'ct-vol'] : ['images', 'vm-vol'];
      const mediaType = type === 'lxc' ? 'vztmpl' : 'iso';
      const storage = [],
        sources = [];
      for (const s of stores) {
        if (
          (s.node && s.node !== node) ||
          !diskStore(s.storage) ||
          !flag(s.active) ||
          (s.enabled != null && !flag(s.enabled))
        )
          continue;
        const content = String(s.content).split(',');
        const avail = capacity(s.avail),
          total = capacity(s.total);
        if (diskTypes.some((t) => content.includes(t)) && avail >= GiB && total)
          storage.push({ storage: s.storage, avail, total });
        if (content.includes(mediaType) && (!create || s.storage === mediaStore(type, body.media)))
          sources.push(s.storage);
      }
      const media = [];
      // Bound simultaneous content queries, and only read the selected source again on submit.
      async function inspect(id) {
        const rows = await optionalList(
          base + '/storage/' + id + '/content?content=' + mediaType,
          'Could not list media on ' + id + '.',
        );
        active();
        for (const r of rows) {
          if (
            (r.node && r.node !== node) ||
            (r.content != null && r.content !== mediaType) ||
            mediaStore(type, r.volid) !== id
          )
            continue;
          const size = capacity(r.size);
          if (size !== 0) media.push({ volid: r.volid, size });
        }
      }
      for (let i = 0; i < sources.length; i += 4) await Promise.all(sources.slice(i, i + 4).map(inspect));
      storage.sort((a, b) => a.storage.localeCompare(b.storage));
      media.sort((a, b) => a.volid.localeCompare(b.volid));
      return { node, type, storage, media, bridges, maxcpu, maxmem, mem: capacity(host.mem), warnings };
    }

    if (!create) {
      const [options, raw] = await Promise.all([
        inventory(),
        read('/cluster/nextid').catch((err) => {
          if (err.status === 401) throw err;
          return null;
        }),
      ]);
      active();
      const next = capacity(raw);
      const nextId = validId(next) && !reserved(next) && !starting.has(next) ? next : null;
      if (!nextId) warnings.push('No suggested ID is available. Enter an unused machine ID.');
      return { ...options, nextId };
    }

    check(!starting.has(vmid), 409, 'This machine ID is already being submitted.');
    starting.add(vmid);
    try {
      const fresh = await inventory();
      check(
        body.cores <= fresh.maxcpu && body.memory * MiB <= fresh.maxmem,
        400,
        'The requested resources exceed this node’s capacity.',
      );
      check(
        !body.bridge || fresh.bridges.includes(body.bridge),
        409,
        'The selected network bridge is unavailable on this node.',
      );
      check(
        fresh.media.some((m) => m.volid === body.media),
        409,
        'This installation image is no longer available. Refresh the list.',
      );
      const destination = fresh.storage.find((s) => s.storage === body.storage);
      const extras = type === 'qemu' && body.bios === 'ovmf' ? (body.tpm ? 8 : 4) * MiB : 0;
      check(
        destination && destination.avail >= body.disk * GiB + extras,
        409,
        'This storage is unavailable or has insufficient free space.',
      );

      // Proxmox checks the entire cluster, including machines this account cannot see.
      // Never set force or restore. PVE reserves the ID atomically at creation.
      const free = await read('/cluster/nextid?vmid=' + vmid).catch((err) => {
        if (err.status !== 400) throw err;
        return null;
      });
      active();
      check(
        capacity(free) === vmid,
        409,
        'This machine ID is already in use or outside the allowed range. Choose another ID.',
      );
      const upid = await pve(base + '/' + type, session, makeForm(body), 'POST');
      active();
      const parts =
        typeof upid === 'string' &&
        upid.length <= 512 &&
        /^UPID:([\w.-]+):[\da-fA-F]+:[\da-fA-F]+:[\da-fA-F]+:(qmcreate|vzcreate):(\d+):[\w.@!+\\-]+:$/.exec(upid);
      check(
        parts &&
          parts[1] === node &&
          parts[2] === (type === 'qemu' ? 'qmcreate' : 'vzcreate') &&
          parts[3] === String(vmid),
        502,
        uncertain,
      );
      let recent = tasks.get(session);
      if (!recent) tasks.set(session, (recent = new Map()));
      if (recent.size >= 24) recent.delete(recent.keys().next().value);
      recent.set(upid, { node, until: Date.now() + 60 * 60 * 1000 });
      return { upid, node, type, vmid };
    } finally {
      starting.delete(vmid);
    }
  };
}
