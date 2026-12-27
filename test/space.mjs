import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFolderReader } from '../src/space.mjs';

class Problem extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const check = (condition, status, message) => {
  if (!condition) throw new Problem(status, message);
};
const options = { check, Problem };
const root = { node: 'node1', type: 'lxc', vmid: 101, path: '/', watch: true };
const target = { node: 'node1', container: 101, readOnly: true };
function host(start) {
  const commands = [];
  const client = {
    exec(command, cb) {
      const stream = new EventEmitter();
      stream.close = () => {};
      stream.stderr = { resume() {} };
      stream.done = (payload, code = 0) => {
        if (payload) stream.emit('data', Buffer.from(payload));
        stream.emit('close', code);
      };
      stream.end = (input) => {
        commands.push({ command, input });
        start(stream, commands.length);
      };
      cb(null, stream);
    },
  };
  return { client, commands };
}
test('a slow root scan produces an early, deduplicated preview, then returns cached totals per machine and session', async () => {
  const read = createFolderReader(options);
  let slow;
  const session = host((stream, n) => {
    if (n > 1) return stream.done('F\0\0' + '2048\t.\0');
    slow = stream;
    const stdout = Buffer.from(
      'F\0mshare\0dshare\0dhome\0dvar\0llink\0\0' +
        '256\t./link\0' +
        '8\t./home\0' +
        '30\t./résumé\0' +
        '41\t./var',
    );
    // Split a UTF-8 sequence as well as the final NUL record across chunks.
    const split = stdout.indexOf(0xc3) + 1;
    stream.emit('data', stdout.subarray(0, split));
    stream.emit('data', stdout.subarray(split));
  });
  const [a, b] = await Promise.all([read(session, target, root), read(session, target, root)]);
  for (const data of [a, b]) {
    assert.equal(data.running, true);
    assert.equal(data.total, null);
    assert.deepEqual(data.pending, ['var']);
    assert.deepEqual(
      data.items.map((i) => [i.name, i.directory, i.size]),
      [
        ['résumé', false, 30],
        ['home', true, 8],
      ],
    );
  }
  assert.equal(session.commands.length, 1);
  assert.match(session.commands[0].command, /lxc-attach -n 101 --clear-env/);
  assert.equal(session.commands[0].input, '1\n\n');
  slow.done('\0' + '90\t.\0');
  const final = await read(session, target, root);
  assert.equal(final.total, 90);
  assert.equal(final.partial, false);
  assert.equal(final.items[0].name, 'var');
  assert.deepEqual(await read(session, target, root), final);
  assert.equal(session.commands.length, 1);
  assert.equal((await read(session, target, { ...root, refresh: true })).total, 2048);
  assert.equal(session.commands.length, 2);
  await read(session, { ...target, readOnly: false }, root);
  await read(session, { ...target, container: 102 }, { ...root, vmid: 102 });
  await read(session, { ...target, node: 'node2' }, { ...root, node: 'node2' });
  assert.equal(session.commands.length, 5);
  const second = host((stream) => stream.done('F\0\0' + '70\t.\0'));
  assert.equal((await read(second, target, root)).total, 70);
  assert.equal(second.commands.length, 1);
});
test('timeout before the first result leaves known local folders navigable and refuses truncated or forbidden names', async () => {
  const read = createFolderReader(options);
  const session = host((stream) => stream.done('F\0dvar\0dhome\0d..\0d../wrong\0dlast', 124));
  const data = await read(session, target, root);
  assert.equal(data.timedOut, true);
  assert.equal(data.partial, true);
  assert.equal(data.total, null);
  assert.deepEqual(data.pending, ['var', 'home']);
  assert.deepEqual(data.items, []);
  for (const code of [11, 12, 13]) {
    const blocked = host((stream) => stream.done('F\0dhidden\0', code));
    await assert.rejects(read(blocked, target, root), { status: { 11: 400, 12: 403, 13: 502 }[code] });
  }
});
test('concurrency is bounded and a waiting watch resumes without re-launching either existing scan', async () => {
  const read = createFolderReader(options);
  const pending = [];
  const session = host((s) => pending.push(s));
  const roots = ['/', '/x', '/y'].map((path) => ({ ...root, path }));
  const scans = roots.slice(0, 2).map((body) => read(session, target, body));
  assert.equal((await read(session, target, roots[2])).waiting, true);
  assert.equal(session.commands.length, 2);
  pending[0].done('F\0\0' + '1\t.\0');
  await scans[0];
  const third = read(session, target, roots[2]);
  assert.equal(session.commands.length, 3);
  pending[2].done('F\0\0' + '2\t.\0');
  pending[1].done('F\0\0' + '3\t.\0');
  assert.equal((await third).total, 2);
  assert.equal((await scans[1]).total, 3);
});
test('the live wrapper uses one fixed command through either attachment method and reports allocated blocks', (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'atlas-scan-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const dir = join(tmp, 'flat \u2606 (data) [1]');
  const pct = join(tmp, 'pct'),
    lxc = join(tmp, 'attach');
  mkdirSync(dir);
  mkdirSync(join(dir, 'test'));
  writeFileSync(join(dir, 'test', 'blob'), Buffer.alloc(9000, 7));
  writeFileSync(join(dir, 'top'), Buffer.alloc(16000, 4));
  symlinkSync('test', join(dir, 'pointer'));
  writeFileSync(pct, '#!/bin/sh\n[ "$1 $2 $3" = "exec 101 --" ] || exit 92\nshift 3\nexec "$@"\n', {
    mode: 0o700,
  });
  writeFileSync(lxc, '#!/bin/sh\n[ "$1 $2 $3 $4" = "-n 101 --clear-env --" ] || exit 93\nshift 4\nexec "$@"\n', {
    mode: 0o700,
  });
  const expected = Number(
    spawnSync('/usr/bin/du', ['-sx', '-B1', '--', dir], { encoding: 'utf8' }).stdout.split('\t')[0],
  );
  async function run(route) {
    const session = host((s) => {
      const { command, input } = session.commands[0];
      assert.ok(!command.includes(dir));
      const cmd = command
        .replaceAll('/usr/bin/lxc-attach', '"$TEST_ATTACH"')
        .replaceAll('/usr/sbin/pct', '"$TEST_PCT"');
      assert.ok(!cmd.includes('/usr/bin/lxc-attach') && !cmd.includes('/usr/sbin/pct'));
      const result = spawnSync('/bin/sh', ['-c', cmd], {
        input,
        env: { ...process.env, TEST_ATTACH: route, TEST_PCT: pct },
        timeout: 3000,
      });
      s.done(result.stdout, result.status);
    });
    const report = await createFolderReader(options)(
      session,
      { ...target, readOnly: false },
      { ...root, path: dir },
    );
    assert.equal(report.total, expected);
    assert.equal(report.partial, false);
    assert.deepEqual(report.items.map((i) => i.name).sort(), ['test', 'top']);
    assert.equal(report.items.find((i) => i.name === 'test').directory, true);
  }
  return run(lxc).then(() => run(join(tmp, 'absent')));
});
