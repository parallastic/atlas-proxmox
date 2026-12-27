import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLive } from '../src/live.mjs';

const host = { node: 'lab', type: 'node', status: 'online', cpu: 0.7, mem: 101 };
const lxc = { ...host, type: 'lxc', status: 'running', vmid: 101, maxcpu: 2 };

function fixture() {
  const record = { node: host.node };
  const calls = [];
  let now = 0;
  const sample = createLive(() => now);
  function read(time, text, rows = [host, lxc], session = record) {
    now = time;
    return sample(session, rows, (command, parse) => {
      calls.push(command);
      if (text instanceof Error) throw text;
      return text ? parse(text) : null;
    });
  }
  return { read, calls };
}

test('one host sample shared across callers overlays only current authorized PVE rows', async () => {
  const { read, calls } = fixture();
  const a = '0 500 800 3000\n101 4100 0 700\n';
  const b = '0 525 900 3200\n101 1004100 0 850\n';
  assert.deepEqual(await read(0, a), [host, lxc]);
  const renamed = { ...lxc, name: 'new name' };
  const [full, limited] = await Promise.all([read(1000, b), read(1000, null, [renamed])]);
  assert.deepEqual(full, [
    { ...host, cpu: 0.25, mem: 3200, live: true },
    { ...lxc, cpu: 0.5, mem: 850, live: true },
  ]);
  assert.deepEqual(limited, [{ ...renamed, cpu: 0.5, mem: 850, live: true }]);
  assert.deepEqual(await read(1749, null, [host]), [full[0]]);
  assert.equal(calls.length, 2);
  assert.deepEqual(await read(1750, b, [lxc], { node: 'lab' }), [lxc]);
  assert.equal(calls.length, 3);
});

test('only running visible containers on this node contribute bounded integer arguments', async () => {
  const { read, calls } = fixture();
  const ignored = [
    { ...lxc, vmid: 102, status: 'stopped' },
    { ...lxc, vmid: 103, node: 'other' },
    { ...lxc, type: 'qemu' },
    { ...lxc, template: 1 },
    { ...lxc, maxcpu: 0 },
    ...[99, 1e9, 102.5, '101', '101; echo foo'].map((vmid) => ({ ...lxc, vmid })),
  ];
  assert.deepEqual(await read(0, null, ignored), ignored);
  assert.equal(calls.length, 0);
  const rows = [...ignored, { ...lxc, name: 'ignored; echo foo' }];
  await read(0, '101 0 0 300', rows);
  const result = await read(1000, '101 10000 0 200', rows);
  assert.match(calls[0], /^LC_ALL=C \/usr\/bin\/awk -v ids='101' /);
  assert.doesNotMatch(calls[0], /echo foo/);
  assert.deepEqual(result.slice(0, -1), ignored);
  assert.equal(result.at(-1).cpu, 0.005);
  await read(
    2000,
    null,
    Array.from({ length: 300 }, (_, i) => ({ ...lxc, vmid: i + 100 })),
  );
  assert.equal(calls[2].match(/ids='([^']+)'/)[1].split(' ').length, 256);
});

test('missing counters, reset CPU usage and long pauses retain PVE readings', async () => {
  const { read } = fixture();
  await read(0, '0 10 50 700\n101 700 0 20');
  assert.deepEqual(await read(1000, '0 10 50 700\n101 10 0 25'), [host, lxc]);
  assert.deepEqual(await read(2000, '0 11 60 701', [lxc]), [lxc]);
  assert.deepEqual(await read(3000, '101 50 0 25', [lxc]), [lxc]);
  assert.deepEqual(await read(20000, '101 20000 0 25', [lxc]), [lxc]);
});

test('errors and malformed output fall back, back off and require fresh counter pairs', async () => {
  for (const failure of [
    null,
    Error('closed'),
    'invalid',
    '0 110 100 5',
    '100 10 0 900',
    '101 1 0 3\n101 2 0 3',
  ]) {
    const { read, calls } = fixture();
    await read(0, '0 10 50 700');
    assert.deepEqual(await read(1000, failure), [host, lxc]);
    await read(10999, null);
    assert.equal(calls.length, 2);
    assert.deepEqual(await read(11000, '0 50 130 50'), [host, lxc]);
    assert.equal((await read(12000, '0 100 230 40'))[0].cpu, 0.5);
  }
});

test(
  'awk reads Linux counters in a single process and tolerates a vanished container',
  {
    skip: !existsSync('/usr/bin/awk'),
  },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'atlas-live-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const base = join(dir, 'lxc/101');
    mkdirSync(base, { recursive: true });
    writeFileSync(join(dir, 'stat'), 'cpu 10 20 30 40 50 60 70 80 90 100\n');
    writeFileSync(join(dir, 'meminfo'), 'MemTotal:  16000 kB\nMemFree: 50 kB\nMemAvailable: 6000 kB\n');
    writeFileSync(join(base, 'cpu.stat'), 'usage_usec 12345678901\n');
    writeFileSync(join(base, 'memory.current'), '1092276224\n');
    writeFileSync(join(base, 'memory.stat'), 'anon 6000\nfile 2140\n');
    const { read, calls } = fixture();
    await read(0, null, [host, lxc, { ...lxc, vmid: 102 }]);
    const [, ids, script] = calls[0].match(/-v (ids=)'101 102' '([^']+)'$/);
    const fixtureScript = script.replaceAll('/proc/', './').replaceAll('/sys/fs/cgroup/', './');
    const output = execFileSync('/usr/bin/awk', ['-v', ids + '101 102', fixtureScript], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(output, '0 270 360 10240000\n101 12345678901 0 1092274084\n');
  },
);
