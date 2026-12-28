// Inventory and Live CPU are both fractions of a machine's own allocation.
// Convert through its assigned capacity, never the host's current load.
export function cpuPercent(fraction) {
  return Number.isFinite(fraction) && fraction >= 0 ? fraction * 100 : null;
}
export function hostCpuPercent(guest, host) {
  if (guest.status !== 'running' || guest.template || host?.status !== 'online' || guest.node !== host.node)
    return null;
  const percent = cpuPercent(guest.cpu);
  const assigned = guest.maxcpu ?? guest.cpus;
  if (percent == null || !Number.isFinite(assigned) || assigned <= 0 ||
      !Number.isFinite(host.maxcpu) || host.maxcpu <= 0) return null;
  const share = percent * assigned / host.maxcpu;
  return Number.isFinite(share) ? share : null;
}

// Missing readings stay unknown. Averaging per-host percentages would give
// a four-core machine the same weight as a sixty-four-core host.
function total(rows, read) {
  if (!rows.length) return undefined;
  let sum = 0;
  for (const row of rows) {
    const value = read(row);
    if (!Number.isFinite(value) || value < 0) return undefined;
    sum += value;
  }
  return sum;
}
function weightedCpu(rows) {
  const cores = total(rows, r => r.maxcpu > 0 ? r.maxcpu : undefined);
  const busy = total(rows, r => Number.isFinite(r.cpu) ? r.cpu * r.maxcpu : undefined);
  return cores && busy !== undefined ? busy / cores : undefined;
}
export function summarize(hosts) {
  const online = hosts.filter(h => h.status === 'online');
  return {
    cpu: weightedCpu(online),
    maxcpu: total(online, h => h.maxcpu),
    mem: total(online, h => h.mem),
    maxmem: total(online, h => h.maxmem),
    disk: total(online, h => h.disk),
    maxdisk: total(online, h => h.maxdisk),
  };
}

// Align original RRD samples by timestamp before downsampling. A missing
// value on one host leaves a gap only in the affected series.
export async function clusterHistory(hosts, load) {
  const online = hosts.filter(h => h.status === 'online');
  if (!online.length) throw new Error('No nodes online.');
  const aligned = new Map();
  let next = 0, failed = false;
  async function worker() {
    while (!failed && next < online.length) {
      const host = online[next++];
      try {
        const samples = await load(host);
        for (const point of samples) {
          if (!Number.isFinite(point.time)) continue;
          if (!aligned.has(point.time)) aligned.set(point.time, new Map());
          aligned.get(point.time).set(host.node, { ...point, maxcpu: host.maxcpu });
        }
      } catch {
        failed = true;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, online.length) }, worker));
  if (failed) throw new Error('History is unavailable for one or more nodes. Select a node to view its chart.');
  return [...aligned].sort(([a], [b]) => a - b).map(([time, readings]) => {
    if (readings.size !== online.length) return { time };
    const samples = [...readings.values()];
    return {
      time, cpu: weightedCpu(samples),
      memused: total(samples, r => r.memused ?? r.mem),
      memtotal: total(samples, r => r.memtotal ?? r.maxmem),
      netin: total(samples, r => r.netin),
      netout: total(samples, r => r.netout),
    };
  });
}
