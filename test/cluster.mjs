import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clusterHistory, summarize } from '../public/cluster.js';

const hosts = [
  { node: 'one', status: 'online', maxcpu: 2, cpu: .5, mem: 2, maxmem: 4, disk: 3, maxdisk: 6 },
  { node: 'two', status: 'online', maxcpu: 6, cpu: 0, mem: 1, maxmem: 8, disk: 1, maxdisk: 8 },
  { node: 'three', status: 'offline', maxcpu: 8, cpu: 1, mem: 9, maxmem: 9, disk: 5, maxdisk: 5 },
];

test('cluster totals weight CPU by cores, exclude offline machines and preserve missing readings', () => {
  assert.deepEqual(summarize(hosts), { cpu: .125, maxcpu: 8, mem: 3, maxmem: 12, disk: 4, maxdisk: 14 });
  const partial = summarize([...hosts, { status: 'online', maxcpu: 4, mem: 0, maxmem: 3 }]);
  assert.equal(partial.cpu, undefined);
  assert.equal(partial.disk, undefined);
  assert.equal(partial.mem, 3);
  assert.equal(partial.maxmem, 15);
  assert.equal(summarize([]).cpu, undefined);
});

test('host history aligns original timestamps and leaves gaps instead of drawing partial totals', async () => {
  const series = await clusterHistory(hosts, async host => {
    assert.notEqual(host.node, 'three');
    return host.node === 'one'
      ? [{ time: 20, cpu: .5, mem: 2, maxmem: 8, netin: 8, netout: 2 }, { time: 10, cpu: 1 }]
      : [{ time: 20, cpu: 0, memused: 1, memtotal: 4, netin: 3 }, { time: 30, cpu: 1 }];
  });
  assert.deepEqual(series, [{ time: 10 }, { time: 20, cpu: .125, memused: 3, memtotal: 12, netin: 11, netout: undefined }, { time: 30 }]);
  await assert.rejects(clusterHistory(hosts, () => { throw new Error(); }), /unavailable/);
  await assert.rejects(clusterHistory([], () => []), /No nodes online/);
});

test('larger clusters load at most three histories concurrently', async () => {
  let active = 0, peak = 0;
  const series = await clusterHistory(Array.from({ length: 15 }, (_, i) => ({ ...hosts[0], node: 'host-' + i })), async () => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    --active;
    return [{ time: 20, cpu: .5, netin: 1 }];
  });
  assert.equal(peak, 3);
  assert.equal(series[0].netin, 15);
});
