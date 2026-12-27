// The cluster inventory can repeat a single CPU reading for several seconds.
// Read the host and visible cgroup v2 counters in one short-lived SSH channel.
// The only command arguments are bounded integer IDs from the PVE inventory.
const limit = 256;
const counters = String.raw`
function field(path, key, value) {
  value = -1
  while ((getline < path) > 0) {
    if (key == "" || $1 == key) {
      value = key == "" ? $1 : $2
      break
    }
  }
  close(path)
  return value
}
BEGIN {
  if ((getline < "/proc/stat") > 0 && $1 == "cpu" && NF >= 9) {
    busy = $2 + $3 + $4 + $7 + $8 + $9
    total = busy + $5 + $6
    ram = field("/proc/meminfo", "MemTotal:")
    avail = field("/proc/meminfo", "MemAvailable:")
    if (ram > 0 && avail >= 0 && ram >= avail)
      printf "0 %.0f %.0f %.0f\n", busy, total, (ram - avail) * 1024
  }
  n = split(ids, id, " ")
  for (i = 1; i <= n; i++) {
    dir = "/sys/fs/cgroup/lxc/" id[i] "/"
    cpu = field(dir "cpu.stat", "usage_usec")
    mem = field(dir "memory.current", "")
    file = field(dir "memory.stat", "file")
    if (cpu >= 0 && file >= 0 && mem >= file)
      printf "%s %.0f 0 %.0f\n", id[i], cpu, mem - file
  }
}`;

function parseCounters(text, ids) {
  if (!text || text.length > 32768) return null;
  const values = new Map();
  for (const line of text.trim().split('\n')) {
    if (!/^\d{1,9}(?: \d{1,16}){3}$/.test(line)) return null;
    const [id, cpu, total, mem] = line.split(' ').map(Number);
    if (values.has(id) || (id !== 0 && !ids.has(id)) || ![cpu, total, mem].every(Number.isSafeInteger))
      return null;
    if (id === 0 ? !total || cpu > total : total !== 0) return null;
    values.set(id, { cpu, total, mem });
  }
  return values.size ? values : null;
}

function key(record, row) {
  if (record.node !== row.node) return;
  if (row.type === 'node' && row.status === 'online') return 0;
  if (
    row.type === 'lxc' &&
    row.status === 'running' &&
    !row.template &&
    Number.isSafeInteger(row.vmid) &&
    row.vmid >= 100 &&
    row.vmid <= 999999999 &&
    Number.isFinite(row.maxcpu) &&
    row.maxcpu > 0
  )
    return row.vmid;
}

export function createLive(now = () => performance.now()) {
  // Keep only counter pairs on the authenticated connection. Each caller
  // overlays its own authorized rows, including after visibility changes.
  const cache = new WeakMap();
  return async function sample(record, rows, run) {
    if (!record) return rows;
    const ids = new Set();
    let host = false;
    for (const row of rows) {
      const id = key(record, row);
      if (id === 0) host = true;
      else if (id && ids.size < limit) ids.add(id);
    }
    if (!host && !ids.size) return rows;
    let state = cache.get(record);
    if (!state) cache.set(record, (state = { next: 0 }));
    const start = now();
    if (!state.pending && start >= state.next) {
      const command = `LC_ALL=C /usr/bin/awk -v ids='${[...ids].join(' ')}' '${counters}'`;
      state.pending = Promise.resolve()
        .then(() => run(command, (text) => parseCounters(text, ids)))
        .catch(() => null)
        .then((values) => {
          const end = now();
          state.previous = state.current;
          state.current = values ? { values, time: (start + end) / 2 } : null;
          state.next = values ? start + 750 : end + 10000;
          state.pending = null;
        });
    }
    await state.pending;
    const { previous, current } = state;
    if (!current || !previous) return rows;
    const ms = current.time - previous.time;
    if (ms < 250 || ms > 3500) return rows;
    return rows.map((row) => {
      const id = key(record, row);
      const last = previous.values.get(id);
      const value = current.values.get(id);
      if (!value || !last || value.cpu < last.cpu) return row;
      const elapsed = id === 0 ? value.total - last.total : ms * 1000 * row.maxcpu;
      if (elapsed <= 0) return row;
      const cpu = Math.min(1, (value.cpu - last.cpu) / elapsed);
      return { ...row, cpu, mem: value.mem, live: true };
    });
  };
}
