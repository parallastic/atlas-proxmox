// Fictional, in-memory inventory. This module never opens a network connection.
const GiB = 2 ** 30;
const node = 'pve-01';
const now = () => Math.floor(Date.now() / 1000);
const bytes = (n) => Math.round(n * GiB);
const periods = {
  hour: [3600, 60],
  day: [86400, 96],
  week: [604800, 112],
  month: [2592000, 120],
  year: [31536000, 146],
};

// Name, kind, vCPUs, CPU share, used / assigned GiB, root disk GiB, uptime, tags.
const machines = [
  ['jellyfin', 'lxc', 4, 0.312, 3.1, 6, 32, 1191032, 'media;streaming'],
  ['home-assistant', 'qemu', 2, 0.045, 2.25, 4, 64, 1803842, 'home;automation'],
  ['ubuntu-server', 'qemu', 4, 0.15, 5.12, 8, 128, 685540, 'linux;dev'],
  ['pi-hole', 'lxc', 1, 0.012, 0.19, 1, 8, 2106213, 'network;dns'],
  ['plex', 'lxc', 4, 0.087, 1.36, 4, 32, 416410, 'media;streaming'],
  ['docker', 'qemu', 4, 0.159, 5.72, 8, 128, 132801, 'dev;services'],
  ['gitea', 'lxc', 2, 0.034, 0.87, 2, 32, 85200, 'dev;git'],
  ['grafana', 'lxc', 2, 0.035, 1.16, 2, 16, 1829790, 'monitoring'],
  ['truenas', 'qemu', 4, 0.029, 6.7, 8, 64, 2106212, 'storage'],
  ['windows-11', 'qemu', 6, 0.17, 5.84, 8, 160, 0, 'desktop'],
  ['mosquitto', 'lxc', 1, 0.007, 0.12, 0.5, 4, 1282799, 'home;iot'],
  ['minecraft', 'qemu', 4, 0.177, 6.2, 8, 96, 21710, 'gaming'],
  ['alpine-test', 'lxc', 1, 0.023, 0.38, 1, 8, 0, 'test'],
  ['postgres', 'lxc', 2, 0.03, 2.3, 4, 64, 1856856, 'database;dev'],
  ['paperless', 'lxc', 2, 0.02, 0.79, 2, 24, 13620, 'documents'],
  ['debian-stage', 'qemu', 2, 0.077, 1.84, 4, 48, 0, 'staging;dev'],
];

const storage = [
  ['local', 'dir', 57, 112, 'iso,vztmpl,backup'],
  ['local-lvm', 'lvmthin', 482, 896, 'images,rootdir'],
  ['media', 'zfspool', 2456, 3686, 'images,rootdir'],
].map(([name, plugintype, used, capacity, content]) => ({
  id: 'storage/' + node + '/' + name,
  type: 'storage',
  storage: name,
  node,
  plugintype,
  content,
  shared: 0,
  disk: bytes(used),
  maxdisk: bytes(capacity),
  status: 'available',
}));
const networks = ['vmbr0', 'vmbr1'].map((network) => ({
  type: 'network',
  network,
  node,
  id: 'network/' + node + '/' + network,
  'network-type': 'bridge',
  status: 'available',
}));

const hex = (n) => n.toString(16).toUpperCase().padStart(8, '0');
let guests, tasks, started;
function task(type, id, starttime, duration, status = 'OK') {
  const user = 'admin@pve',
    pid = 10000 + tasks.length,
    pstart = pid * 154;
  const upid = ['UPID', node, hex(pid), hex(pstart), hex(starttime), type, id, user, ''].join(':');
  return { upid, node, pid, pstart, type, id: String(id), user, starttime, endtime: starttime + duration, status };
}

export function resetDemo() {
  started = now();
  guests = machines.map(([name, type, maxcpu, cpu, mem, maxmem, disk, uptime, tags], i) => ({
    name,
    vmid: 100 + i,
    node,
    type,
    id: type + '/' + (100 + i),
    tags,
    maxcpu,
    cpu,
    mem: bytes(mem),
    maxmem: bytes(maxmem),
    maxdisk: bytes(disk),
    disk: type === 'qemu' ? 0 : bytes(disk * (0.19 + ((i * 13) % 51) / 100)),
    since: uptime ? started - uptime : 0,
  }));
  tasks = [];
  for (const [type, id, age, duration, status] of [
    ['vzdump', 100, 186, 85],
    ['qmshutdown', 109, 402, 19],
    ['qmstart', 109, 536, 4, 'WARNINGS: 1'],
    ['vncproxy', 102, 985, 245],
    ['qmsnapshot', 105, 1452, 10],
    ['vzdump', 107, 2100, 75],
    ['vzshutdown', 112, 3132, 8],
    ['vzsnapshot', 103, 3640, 3],
    ['vzdump', 104, 6200, 140],
    ['qmconfig', 115, 9275, 2],
    ['vzstart', 114, 13620, 3],
    ['qmstart', 111, 21710, 7],
    ['vzdump', 108, 28344, 282, 'WARNINGS: 1'],
    ['vzdump', 105, 31960, 192],
    ['qmshutdown', 115, 46227, 15],
    ['vzstart', 106, 85200, 4],
  ])
    tasks.push(task(type, id, started - age, duration, status));
}
resetDemo();

function resource(guest, at) {
  const { since, ...data } = guest;
  const uptime = since ? Math.max(1, at - since) : 0;
  const cpu = since ? data.cpu : 0,
    mem = since ? data.mem : 0;
  return {
    ...data,
    uptime,
    cpu,
    mem,
    status: since ? 'running' : 'stopped',
    netin: Math.floor(uptime * cpu * 952173),
    netout: Math.floor(uptime * cpu * 2186100),
    diskread: Math.floor(uptime * cpu * 1530200),
    diskwrite: Math.floor(uptime * cpu * 493888),
  };
}
function server(at) {
  const running = guests.filter((g) => g.since);
  return {
    node,
    id: 'node/' + node,
    type: 'node',
    status: 'online',
    uptime: at - started + 2106420,
    maxcpu: 16,
    cpu: running.reduce((n, g) => n + g.cpu * g.maxcpu, 0.22) / 16,
    maxmem: bytes(64),
    mem: running.reduce((n, g) => n + g.mem, bytes(2.5)),
    disk: storage[0].disk,
    maxdisk: storage[0].maxdisk,
  };
}

function history(item, period, at) {
  if (!Object.hasOwn(periods, period)) throw new Error('Unknown time range.');
  const [span, count] = periods[period];
  let seed = 317 + count + (item.vmid || 0);
  function noise() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32 - 0.5;
  }
  const host = item.type === 'node',
    base = host ? 1 : item.cpu * 0.45;
  const phase = (item.vmid || 0) % 7;
  // Retain historical samples from before a node reboot.
  const justStarted = !host && at - item.uptime >= started - 1;
  return Array.from({ length: count + 1 }, (_, i) => {
    const t = i / count,
      time = at - span + Math.round(t * span);
    if (item.status === 'stopped' || (justStarted && time < at - item.uptime)) return { time };
    const peak = (x, width) => Math.exp(-(((t - x) / width) ** 2));
    const wave = Math.sin(t * 34 + phase);
    const load =
      0.79 +
      0.17 * wave +
      0.12 * Math.cos(t * 77) +
      noise() * 0.34 +
      0.81 * peak(0.17, 0.034) +
      1.38 * peak(0.48, 0.026) +
      1.04 * peak(0.78, 0.047) +
      0.51 * peak(0.92, 0.022);
    const pressure =
      0.955 +
      0.045 * Math.sin(t * 14 + phase) +
      0.018 * wave +
      0.14 * peak(0.32, 0.063) +
      0.11 * peak(0.71, 0.082) +
      noise() * 0.036;
    const cpu = Math.min(1, item.cpu * (i === count ? 1 : load));
    const mem = Math.min(item.maxmem, Math.round(item.mem * (i === count ? 1 : pressure)));
    return {
      time,
      cpu,
      ...(host
        ? {
            memused: mem,
            memtotal: item.maxmem,
            rootused: item.disk,
            roottotal: item.maxdisk,
            iowait: cpu / 28,
            loadavg: cpu * item.maxcpu,
          }
        : { mem, maxmem: item.maxmem, disk: item.disk, maxdisk: item.maxdisk }),
      netin: Math.floor(base * 1480000 * (load + 0.4 + noise() + 3.8 * peak(0.39, 0.032))),
      netout: Math.floor(base * 3160000 * (1.2 + wave / 2 + noise() + 4.6 * peak(0.83, 0.054))),
      diskread: Math.floor(base * 4200000 * load),
      diskwrite: Math.floor(base * 1720000 * pressure),
    };
  });
}

function power(guest, action, at) {
  if (!['start', 'shutdown', 'reboot'].includes(action) && !(action === 'reset' && guest.type === 'qemu'))
    throw new Error('Invalid action.');
  if (Boolean(guest.since) === (action === 'start'))
    throw new Error('Power state changed. Refresh and try again.');
  guest.since = action === 'shutdown' ? 0 : at;
  const entry = task((guest.type === 'qemu' ? 'qm' : 'vz') + action, guest.vmid, at, 0);
  tasks.unshift(entry);
  return { upid: entry.upid };
}

export async function demoRequest(path, body) {
  const { pathname, searchParams } = new URL(path, 'https://demo.invalid');
  const at = now();
  if (pathname === '/api/resources')
    return structuredClone([server(at), ...guests.map((g) => resource(g, at)), ...storage, ...networks]);
  if (pathname === '/api/tasks') return structuredClone(tasks);
  const params = body || Object.fromEntries(searchParams);
  if (params.node !== node) throw new Error('Unknown demo node.');
  if (pathname === '/api/history' && params.type === 'node') return history(server(at), params.period, at);
  const guest = guests.find((g) => g.type === params.type && g.vmid === Number(params.vmid));
  if (!guest) throw new Error('Unknown demo machine.');
  if (pathname === '/api/history') return history(resource(guest, at), params.period, at);
  if (pathname === '/api/power') return power(guest, params.action, at);
  if (pathname === '/api/status') {
    const data = resource(guest, at);
    return {
      ...data,
      cpus: data.maxcpu,
      pid: guest.since ? 2500 + guest.vmid : 0,
      ...(guest.type === 'qemu' ? { qmpstatus: data.status } : { swap: 0, maxswap: bytes(0.5) }),
    };
  }
  throw new Error('Unavailable in the demo.');
}

export function updateDemoMachine(vmid, fields) {
  const machine = guests.find((g) => g.vmid === vmid);
  if (machine) Object.assign(machine, fields);
}
