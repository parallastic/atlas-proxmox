import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  symlinkSync,
  linkSync,
  statSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createVmFiles } from '../src/vm-files.mjs';
class Problem extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
function check(value, status = 400, message) {
  if (!value) throw new Problem(status, message);
}
const hash = (data) => createHash('sha256').update(data).digest('hex');
const encode = (s) => Buffer.from(s).toString('base64');
const vm = { type: 'qemu', node: 'lab', vmid: 123 };
const prefix = '/nodes/lab/qemu/123';
const maxFile = 1024 * 1024;
function fixture(opts = {}) {
  const session = { username: 'root@pam', active: true, ...opts.session };
  const calls = [],
    commands = [];
  const config = { vmExplorerEnabled: true, protectedIds: [125], ...opts.config };
  let output,
    polls = 0;
  const handler = createVmFiles({
    config,
    check,
    Problem,
    hash,
    isActive: (s) => s.active,
    guestPath: () => prefix,
    only: (body, keys) => check(Object.keys(body).every((k) => keys.includes(k))),
    pve: async (path, s, form) => {
      calls.push(path);
      assert.equal(s, session);
      if (path === prefix + '/config')
        return { agent: 'enabled=1,freeze-fs-on-backup=1', ostype: 'l26', ...opts.vm };
      if (path === prefix + '/agent/exec') {
        const { command, 'input-data': input } = form;
        commands.push({ command, input });
        assert.deepEqual(Object.keys(form).sort(), ['command', 'input-data']);
        if (opts.guest) output = opts.guest(command, input);
        return { pid: opts.pid ?? 62 };
      }
      assert.equal(path, prefix + '/agent/exec-status?pid=62');
      if (opts.wait && !polls++) return { exited: 0 };
      return { exited: 1, exitcode: 0, 'out-data': output, ...opts.response };
    },
  });
  return {
    commands,
    calls,
    session,
    run: (op, path, extra = {}) => handler(session, '/api/vmfiles/' + op, { ...vm, path, ...extra }),
  };
}
function temp(t) {
  const path = mkdtempSync(join(tmpdir(), 'atlas-vm-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}
function python(command, input) {
  assert.deepEqual(command.slice(0, 4), ['/usr/bin/python3', '-I', '-S', '-c']);
  return execFileSync(command[0], command.slice(1), {
    input,
    encoding: 'utf8',
    maxBuffer: 3 * maxFile,
    timeout: 3000,
  });
}

test('Linux helper handles local file operations and binary data while all arguments remain constant', async (t) => {
  const dir = temp(t);
  const { run, commands } = fixture({ guest: python, wait: true });
  const file = join(dir, 'a $; Ω.txt'),
    dest = join(dir, 'folder');
  const data = encode(Buffer.from([1, 2, 0, 4]));
  assert.deepEqual(await run('mkdir', dest), { ok: true });
  const saved = await run('write', file, { data, revision: null });
  assert.deepEqual(await run('read', file), { data, ...saved });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const listing = (await run('list', dir)).entries;
  assert.deepEqual(listing.map((x) => x.type).sort(), ['dir', 'file']);
  for (const item of listing) {
    const source = statSync(join(dir, item.name));
    for (const key of ['mode', 'uid', 'gid']) assert.equal(item[key], source[key]);
  }
  const edit = await run('write', file, { data: encode('hi'), revision: saved.revision });
  assert.equal(edit.revision, hash('hi'));
  assert.equal(readFileSync(file, 'utf8'), 'hi');
  await assert.rejects(run('write', file, { data, revision: null }), { status: 409 });
  await assert.rejects(run('write', file, { data, revision: saved.revision }), { status: 409 });
  const duplicate = join(dir, 'copy'),
    moved = join(dest, 'moved');
  await run('copy', file, { destination: duplicate });
  await assert.rejects(run('move', file, { destination: duplicate }), { status: 409 });
  await run('move', duplicate, { destination: moved });
  assert.equal(readFileSync(moved, 'utf8'), 'hi');
  await run('move', dest, { destination: join(dir, 'moved-folder') });
  assert.equal(readFileSync(join(dir, 'moved-folder', 'moved'), 'utf8'), 'hi');
  await assert.rejects(run('read', moved), { status: 404 });
  for (const { command } of commands) {
    assert.deepEqual(command, commands[0].command);
    assert.ok(!command.join(' ').includes(dir));
  }
});

test('a 32 KiB binary upload fits the form body even with maximum Base64 slash density', async (t) => {
  const path = join(temp(t), 'data.bin');
  const { run, commands } = fixture({ guest: python });
  const data = encode(Buffer.alloc(32768, 255));
  const saved = await run('write', path, { data, revision: null });
  assert.deepEqual(await run('read', path), { data, ...saved });
  const form = new URLSearchParams({ 'input-data': commands[0].input });
  for (const arg of commands[0].command) form.append('command', arg);
  assert.ok(form.toString().length < 64000);
});

test('the fixed helpers leave room for 32 KiB creates and edits at maximum Unicode path length', async () => {
  for (const [ostype, path] of [
    ['l26', ('/' + 'Ω'.repeat(127)).repeat(8)],
    ['win11', '/C:/' + 'Ω'.repeat(244)],
  ]) {
    const { run, commands } = fixture({ vm: { ostype }, guest: () => '{"ok":true}' });
    for (const revision of [null, hash('old')])
      await run('write', path, { data: encode(Buffer.alloc(32768, 255)), revision });
    checkForms(commands);
  }
});

test('Linux helper refuses symbolic links, hard links and oversized reads', async (t) => {
  const dir = temp(t);
  const { run } = fixture({ guest: python });
  const file = join(dir, 'regular'),
    link = join(dir, 'soft'),
    duplicate = join(dir, 'hard'),
    folder = join(dir, 'link-dir');
  writeFileSync(file, Buffer.alloc(maxFile + 1));
  await assert.rejects(run('read', file), { status: 413 });
  symlinkSync(file, link);
  symlinkSync(dir, folder);
  linkSync(file, duplicate);
  for (const path of [link, duplicate, join(folder, 'regular')])
    await assert.rejects(run('read', path), { status: 400 });
  await assert.rejects(run('write', link, { revision: null, data: encode('abc') }), { status: 409 });
  await assert.rejects(run('move', folder, { destination: join(dir, 'other') }), { status: 400 });
  assert.equal(statSync(file).size, maxFile + 1);
});

test('confirmed Linux delete removes one regular file of any size, using only literal paths', async (t) => {
  const dir = temp(t);
  const file = join(dir, 'Ω * $() [x] ;.bin');
  const keep = join(dir, 'keep');
  writeFileSync(file, Buffer.alloc(maxFile + 1, 42));
  writeFileSync(keep, 'unchanged');
  const { run, commands } = fixture({ guest: python });
  assert.deepEqual(await run('delete', file, { confirm: true }), { ok: true });
  assert.deepEqual(readdirSync(dir), ['keep']);
  assert.deepEqual(JSON.parse(commands[0].input), { op: 'delete', path: file, confirm: true });
  await assert.rejects(run('delete', file, { confirm: true }), { status: 404 });
  const unconfirmed = JSON.stringify({ op: 'delete', path: keep });
  assert.equal(JSON.parse(python(commands[0].command, unconfirmed)).error, 'path');
  assert.equal(readFileSync(keep, 'utf8'), 'unchanged');
  checkForms(commands);
});

test('Linux file delete refuses folders, links, special files and protected permissions', async (t) => {
  const dir = temp(t);
  const file = join(dir, 'file');
  const symlink = join(dir, 'symlink');
  const folder = join(dir, 'folder');
  const hardlink = join(dir, 'hardlink');
  const fifo = join(dir, 'fifo');
  writeFileSync(file, 'keep');
  symlinkSync(file, symlink);
  symlinkSync(dir, folder);
  execFileSync('mkfifo', [fifo]);
  const { run } = fixture({ guest: python });
  const refuse = (path) => assert.rejects(run('delete', path, { confirm: true }), { status: 400 });
  for (const path of [dir, symlink, join(folder, 'file'), fifo]) await refuse(path);
  for (const mode of [0o444, 0o4600]) {
    chmodSync(file, mode);
    await refuse(file);
    assert.equal(statSync(file).mode & 0o7777, mode);
  }
  chmodSync(file, 0o600);
  linkSync(file, hardlink);
  await refuse(file);
  await refuse(hardlink);
  assert.equal(statSync(file).nlink, 2);
  assert.equal(readFileSync(file, 'utf8'), 'keep');
});

const folderDelete = { confirm: true, kind: 'dir' };
const preview = { forDelete: true };

test('VM folder deletion requires a separate explicit kind and removes only an empty directory', async (t) => {
  const dir = temp(t);
  const folder = join(dir, 'Ω $() [1];');
  const file = join(folder, '.hidden');
  const keep = join(dir, 'untouched');
  mkdirSync(folder);
  writeFileSync(file, 'original');
  writeFileSync(keep, 'keep');
  const { run, commands } = fixture({ guest: python });
  const { entries: [{ name, size, mtime }] } = await run('list', folder, preview);
  assert.equal(name, '.hidden');
  await assert.rejects(run('delete', file, folderDelete), { status: 400 });
  await assert.rejects(run('delete', folder, folderDelete), { status: 409 });
  for (const expected of [{ size: size + 1, mtime }, { size, mtime: mtime - 1 }])
    await assert.rejects(run('delete', file, { confirm: true, expected }), { status: 409 });
  assert.equal(readFileSync(file, 'utf8'), 'original');
  assert.deepEqual(await run('delete', file, { confirm: true, expected: { size, mtime } }), { ok: true });
  assert.deepEqual((await run('list', folder, preview)).entries, []);
  await assert.rejects(run('delete', folder, { confirm: true }), { status: 400 });
  const unconfirmed = JSON.stringify({ op: 'delete', kind: 'dir', path: folder });
  assert.equal(JSON.parse(python(commands[0].command, unconfirmed)).error, 'path');
  writeFileSync(file, 'new arrival');
  await assert.rejects(run('delete', folder, folderDelete), { status: 409 });
  assert.equal(readFileSync(file, 'utf8'), 'new arrival');
  rmSync(file);
  assert.deepEqual(await run('delete', folder, folderDelete), { ok: true });
  assert.deepEqual(readdirSync(dir), ['untouched']);
  await assert.rejects(run('delete', folder, folderDelete), { status: 404 });
  checkForms(commands);
});

test('VM folder preflight refuses unsupported children, read-only items and symlink paths before deletion', async (t) => {
  const dir = temp(t);
  const folder = join(dir, 'sub');
  const file = join(dir, 'keep');
  const bad = join(folder, 'bad');
  mkdirSync(folder);
  writeFileSync(file, 'keep');
  const { run } = fixture({ guest: python });
  for (const add of [
    () => symlinkSync(dir, bad),
    () => linkSync(file, bad),
    () => execFileSync('mkfifo', [bad]),
    () => writeFileSync(bad, 'protected', { mode: 0o444 }),
    () => mkdirSync(bad, 0o555),
  ]) {
    add();
    await assert.rejects(run('list', folder, preview), { status: 400 });
    await assert.rejects(run('delete', bad, folderDelete), { status: 400 });
    assert.equal((await run('list', folder)).entries.length, 1);
    rmSync(bad, { recursive: true });
  }
  symlinkSync(dir, bad);
  for (const path of [bad, join(bad, 'sub')]) {
    await assert.rejects(run('list', path, preview), { status: 400 });
    await assert.rejects(run('delete', path, folderDelete), { status: 400 });
  }
  assert.equal(readFileSync(file, 'utf8'), 'keep');
});

test('Linux delete and preflight refuse bind mounts even on the same device', async (t) => {
  const dir = temp(t);
  const mount = join(dir, 'fake mount');
  mkdirSync(mount);
  const { run } = fixture({
    guest(command, input) {
      // A local bind mount can have the same device ID as its parent.
      const line = '1 2 3:4 /src ' + mount.replaceAll(' ', '\\040') + ' rw - ext4 /dev/a rw';
      const args = [...command];
      args[4] = args[4].replace('for line in mounts:', 'for line in [*mounts, ' + JSON.stringify(line) + ']:');
      return python(args, input);
    },
  });
  assert.equal((await run('list', dir)).entries[0].type, 'dir');
  for (const path of [dir, mount]) await assert.rejects(run('list', path, preview), { status: 400 });
  await assert.rejects(run('delete', mount, folderDelete), { status: 400 });
  assert.equal(statSync(mount).isDirectory(), true);
});

test('VM deletion preview and confirmation reject ambiguous options and roots', async () => {
  const { run, calls, commands } = fixture();
  for (const kind of ['file', 'directory', true, null, 1, ''])
    await assert.rejects(run('delete', '/x', { confirm: true, kind }), { status: 400 });
  for (const forDelete of [false, 'true', 1, null])
    await assert.rejects(run('list', '/x', { forDelete }), { status: 400 });
  const expected = { size: 0, mtime: 0 };
  for (const value of [null, true, 42, [], {}, { size: -1, mtime: 0 }, { size: 1, mtime: 0.5 }, { ...expected, x: 1 }])
    await assert.rejects(run('delete', '/x', { confirm: true, expected: value }), { status: 400 });
  await assert.rejects(run('delete', '/x', { ...folderDelete, expected }), { status: 400 });
  await assert.rejects(run('delete', '/x', { kind: 'dir' }), { status: 400 });
  assert.deepEqual(calls, []);
  for (const path of ['/', '/  ', '/a\u202e', '/a\u2066/b', '/bad\ufffd']) {
    await assert.rejects(run('delete', path, folderDelete), { status: 400 });
    await assert.rejects(run('list', path, preview), { status: 400 });
  }
  assert.equal(commands.length, 0);
});

test('VM deletion preview rejects incomplete or ambiguous agent listings', async () => {
  const file = { name: 'readme', type: 'file', size: 1, mtime: 0 };
  for (const [result, status] of [
    [{ entries: [file], incomplete: true }, 502],
    [{ entries: [file, file] }, 400],
    [{ entries: [file, { ...file, name: 'README' }] }, 400],
    [{ entries: [{ ...file, name: 'hidden\u202edoc' }] }, 400],
    [{ entries: [{ ...file, type: 'other' }] }, 400],
  ]) {
    const { run } = fixture({ vm: { ostype: 'win11' }, guest: () => JSON.stringify(result) });
    await assert.rejects(run('list', '/C:/work', preview), { status });
  }
});

test('Linux delete rechecks the selected file after locking it', async (t) => {
  const dir = temp(t);
  const file = join(dir, 'file');
  writeFileSync(file, 'keep original');
  writeFileSync(join(dir, 'replacement'), 'keep replacement');
  const { run } = fixture({
    guest(command, input) {
      // Simulate another process renaming both files after the original handle is open.
      const args = [...command];
      args[4] = args[4].replace(
        'req = json.load(sys.stdin)',
        `
req = json.load(sys.stdin)
lock = fcntl.flock
def swap(fd, mode):
    lock(fd,mode)
    path = req['path']
    os.rename(path,path+'.old')
    os.rename(os.path.join(os.path.dirname(path),'replacement'),path)
fcntl.flock = swap
`,
      );
      return python(args, input);
    },
  });
  await assert.rejects(run('delete', file, { confirm: true }), { status: 409 });
  assert.equal(readFileSync(file + '.old', 'utf8'), 'keep original');
  assert.equal(readFileSync(file, 'utf8'), 'keep replacement');
});

test('Linux folder delete detects a replacement after opening the directory', async (t) => {
  const dir = temp(t);
  const path = join(dir, 'folder');
  mkdirSync(path);
  const { run } = fixture({
    guest(command, input) {
      const args = [...command];
      args[4] = args[4].replace('again, leaf = parent(path)', [
        "os.rename(path,path+'.old')",
        '    os.mkdir(path)',
        '    again, leaf = parent(path)',
      ].join('\n'));
      return python(args, input);
    },
  });
  await assert.rejects(run('delete', path, folderDelete), { status: 409 });
  assert.deepEqual(readdirSync(dir).sort(), ['folder', 'folder.old']);
});

test('delete requires explicit confirmation for a single path and an unambiguous agent reply', async () => {
  const { run, calls } = fixture();
  for (const confirm of [undefined, false, null, 1, 'true', {}, []])
    await assert.rejects(run('delete', '/file', { confirm }), { status: 400 });
  for (const field of ['destination', 'paths', 'recursive', 'command', 'token'])
    await assert.rejects(run('delete', '/file', { confirm: true, [field]: true }), { status: 400 });
  assert.deepEqual(calls, []);
  for (const vm of [{ template: 1 }, { agent: 0 }]) {
    const disabled = fixture({ vm });
    await assert.rejects(disabled.run('delete', '/file', { confirm: true }), { status: 422 });
    assert.equal(disabled.commands.length, 0);
  }
  for (const result of [{}, { ok: false }, { ok: 'true' }, { ok: true, error: 'unknown' }])
    await assert.rejects(
      fixture({ guest: () => JSON.stringify(result) }).run('delete', '/file', { confirm: true }),
      { status: 502 },
    );
});

test('account, feature, protected guest and request restrictions apply before the agent runs', async () => {
  for (const opts of [
    { session: { username: 'operator@pve' } },
    { config: { vmExplorerEnabled: false } },
    { config: { protectedIds: [123] } },
    { session: { active: false } },
  ]) {
    const { run, calls } = fixture(opts);
    await assert.rejects(run('list', '/'), { status: opts.session?.active === false ? 401 : 403 });
    await assert.rejects(run('delete', '/file', { confirm: true }), {
      status: opts.session?.active === false ? 401 : 403,
    });
    assert.deepEqual(calls, []);
  }
  const { run, commands } = fixture();
  for (const path of [
    '/',
    '/../a',
    '/sys',
    '/proc/1/status',
    '/dev/random',
    '/a/./b',
    '//server/share',
    'abc',
    '/a\0b',
    '/foo//bar',
    '/foo/',
  ]) {
    await assert.rejects(run('read', path), { status: 400 });
    await assert.rejects(run('delete', path, { confirm: true }), { status: 400 });
  }
  await assert.rejects(run('list', '/', { command: 'extra' }), { status: 400 });
  await assert.rejects(run('list', '/', { type: 'lxc' }), { status: 403 });
  await assert.rejects(run('remove', '/file'), { status: 404 });
  await assert.rejects(run('write', '/file', { revision: null, data: encode(Buffer.alloc(maxFile + 1)) }), {
    status: 413,
  });
  await assert.rejects(run('write', '/file', { revision: hash('old'), data: encode(Buffer.alloc(32769)) }), {
    status: 413,
  });
  await assert.rejects(run('discard', '/file'), { status: 404 });
  for (const field of ['token', 'identity', 'offset', 'total', 'digest'])
    await assert.rejects(run('write', '/file', { revision: null, data: '', [field]: 'x' }), { status: 400 });
  await assert.rejects(run('write', '/file', { data: '' }), { status: 400 });
  await assert.rejects(run('copy', '/file', { destination: '/file/child' }), { status: 400 });
  assert.equal(commands.length, 0);
});

test('Windows fixture validates local paths, drive root, fixed command and isolated input', async () => {
  const { run, commands } = fixture({
    vm: { ostype: 'win11' },
    guest: (_, input) =>
      JSON.stringify(
        JSON.parse(input).op === 'read'
          ? { data: encode('ok') }
          : { entries: [{ type: 'dir', name: 'C:', size: 0, mtime: 0 }] },
      ),
  });
  for (const path of [
    '/',
    '/C:',
    '/C:/../file',
    '/C:/a:b',
    '/C:/con.txt',
    '/C:/LPT1',
    '/C:/foo.',
    '/C:/bad|name',
    '/D:/x ',
    '//host/share',
    '/foo/bar',
    '/C:/a\\b',
    '/C:/AUX',
    '/C:/NUL',
    '/C:/COM¹.dat',
  ]) {
    await assert.rejects(run('read', path), { status: 400 });
    await assert.rejects(run('delete', path, { confirm: true }), { status: 400 });
  }
  assert.equal(commands.length, 0);
  assert.equal((await run('list', '/')).entries[0].name, 'C:');
  const name = '/C:/Users/Work/$a; hello Ω.txt';
  assert.deepEqual(await run('read', name), { data: encode('ok'), revision: hash('ok') });
  assert.deepEqual(commands[0].command, commands[1].command);
  assert.deepEqual(commands[0].command.slice(0, 5), [
    'powershell.exe',
    '-NoLogo',
    '-NonInteractive',
    '-NoProfile',
    '-Command',
  ]);
  assert.equal(JSON.parse(commands[1].input).path, name);
  assert.ok(!commands[1].command.join(' ').includes(name));
});

test('Windows delete sends confirmed filenames as JSON only and maps refused files to a safe error', async () => {
  const path = '/C:/Users/Work/$report [1]; Ω.bin';
  const { run, commands } = fixture({
    vm: { ostype: 'win11' },
    guest(command, input) {
      assert.equal(command[0], 'powershell.exe');
      assert.deepEqual(JSON.parse(input), { op: 'delete', path, confirm: true });
      return commands.length === 1 ? '{"ok":true}' : '{"error":"path"}';
    },
  });
  assert.deepEqual(await run('delete', path, { confirm: true }), { ok: true });
  await assert.rejects(run('delete', path, { confirm: true }), { status: 400 });
  checkForms(commands);
});

test('Windows deletion preview stays off drive roots and the fixed command never deletes recursively', async () => {
  const path = '/C:/Users/Work/$folder [1]; Ω';
  const expected = { size: 17, mtime: 40 };
  const responses = [
    { entries: [{ type: 'file', name: 'test', ...expected }] },
    { error: 'changed' },
    { error: 'nonempty' },
    { ok: true },
  ];
  const { run, commands } = fixture({
    vm: { ostype: 'win11' },
    guest: () => JSON.stringify(responses.shift()),
  });
  for (const root of ['/', '/C:', '/D:/']) {
    await assert.rejects(run('list', root, preview), { status: 400 });
    await assert.rejects(run('delete', root, folderDelete), { status: 400 });
  }
  assert.equal(commands.length, 0);
  assert.equal((await run('list', path, preview)).entries[0].name, 'test');
  await assert.rejects(run('delete', path + '/test', { confirm: true, expected }), { status: 409 });
  await assert.rejects(run('delete', path, folderDelete), { status: 409 });
  assert.deepEqual(await run('delete', path, folderDelete), { ok: true });
  assert.deepEqual(JSON.parse(commands[0].input), { op: 'list', path, forDelete: true });
  assert.deepEqual(JSON.parse(commands[1].input), { op: 'delete', path: path + '/test', confirm: true, expected });
  assert.deepEqual(JSON.parse(commands[2].input), { op: 'delete', path, ...folderDelete });
  const program = commands[0].command.at(-1);
  assert.match(program, /\[IO\.Directory\]::Delete\(\$p,\$false\)/);
  assert.doesNotMatch(program, /-Recurse|::Delete\([^)]*,\$true\)/i);
  checkForms(commands);
});

test('agent failures, truncation and malformed output do not surface guest errors or untrusted data', async () => {
  for (const response of [
    { exitcode: 2, 'err-data': 'private output' },
    { 'out-truncated': 1 },
    { 'out-data': 'broken' },
    { 'out-data': '{"entries":[{"type":"file","name":"a/b"}]}' },
    { 'out-data': '{"error":"private output"}' },
  ]) {
    await assert.rejects(
      fixture({ response }).run('list', '/'),
      (e) => e.status === 502 && !e.message.includes('private output'),
    );
  }
  await assert.rejects(fixture({ pid: -2 }).run('list', '/'), { status: 502 });
  await assert.rejects(fixture({ vm: { agent: 0 } }).run('list', '/'), { status: 422 });
  const f = fixture({ guest: () => '{"entries":[]}' });
  const first = f.run('list', '/');
  await assert.rejects(f.run('list', '/'), { status: 409 });
  await first;
  assert.deepEqual(await f.run('list', '/'), { cwd: '/', entries: [] });
});

function checkForms(commands) {
  for (const { command, input } of commands) {
    const encoded = new URLSearchParams({ 'input-data': input });
    for (const arg of command) encoded.append('command', arg);
    assert.ok(encoded.toString().length < 64000);
    assert.deepEqual(command, commands[0].command);
    assert.ok(!command.join(' ').includes(JSON.parse(input).path));
  }
}

test('Linux uploads 1 MiB without exposing a partial destination, then reads and copies it', async (t) => {
  const dir = temp(t);
  const file = join(dir, 'binary — demo.bin');
  const copy = join(dir, 'second');
  const expected = Buffer.alloc(maxFile, 255);
  for (let i = 0; i < expected.length; i += 2003) expected[i] = i % 251;
  const data = encode(expected);
  const revision = hash(expected);
  let chunks = 0;
  const { run, commands } = fixture({
    vm: { agent: 'type=virtio,enabled=1,freeze-fs-on-backup=1' },
    guest(command, input) {
      const payload = JSON.parse(input);
      const output = python(command, input);
      if (payload.op === 'write' && payload.revision === null) {
        chunks++;
        assert.equal(payload.total, maxFile);
        assert.equal(payload.digest, revision);
        const result = JSON.parse(output);
        if (result.identity) {
          const stage = '.atlas-' + payload.token + '.part';
          assert.deepEqual(readdirSync(dir), [stage]);
          assert.equal(statSync(join(dir, stage)).mode & 0o777, 0o600);
        }
      }
      return output;
    },
  });
  assert.deepEqual(await run('write', file, { data, revision: null }), { revision });
  assert.ok(chunks > 1 && chunks <= 44);
  assert.deepEqual(readdirSync(dir), ['binary — demo.bin']);
  assert.deepEqual(await run('read', file), { data, revision });
  assert.deepEqual(await run('copy', file, { destination: copy }), { ok: true });
  assert.ok(readFileSync(copy).equals(expected));
  await assert.rejects(run('copy', file, { destination: copy }), { status: 409 });
  await assert.rejects(run('write', file, { revision, data: encode('shorter') }), { status: 413 });
  assert.ok(readFileSync(file).equals(expected));
  checkForms(commands);
});

test('Linux empty files and 32 KiB edits retain revisions, file mode and original identity', async (t) => {
  const file = join(temp(t), 'empty');
  const { run, commands } = fixture({ guest: python });
  const empty = await run('write', file, { data: '', revision: null });
  assert.deepEqual(await run('read', file), { ...empty, data: '' });
  const before = statSync(file);
  const bytes = Buffer.alloc(32768, 255);
  const result = await run('write', file, { data: encode(bytes), revision: empty.revision });
  assert.equal(result.revision, hash(bytes));
  assert.equal(statSync(file).mode, before.mode);
  assert.equal(statSync(file).ino, before.ino);
  assert.ok(readFileSync(file).equals(bytes));
  checkForms(commands);
});

test('Linux checks staged contents, refuses late conflicts, and cleans up failed transfers', async (t) => {
  for (const failure of ['interrupted', 'changed', 'exists', 'replaced']) {
    const dir = temp(t);
    const file = join(dir, 'upload');
    let staged;
    const { run, commands } = fixture({
      guest(command, input) {
        const payload = JSON.parse(input);
        if (payload.op === 'write' && payload.offset > 0 && failure === 'interrupted')
          throw new Problem(502, 'private output');
        const response = python(command, input);
        if (payload.op === 'write' && !payload.offset) {
          staged = join(dir, '.atlas-' + payload.token + '.part');
          if (failure === 'changed') writeFileSync(staged, Buffer.alloc(statSync(staged).size, 1));
          if (failure === 'exists') writeFileSync(file, 'created by someone else');
          if (failure === 'replaced') {
            renameSync(staged, join(dir, 'previous'));
            writeFileSync(staged, 'do not remove');
          }
        }
        return response;
      },
    });
    const expected = failure === 'interrupted' ? 502 : 409;
    await assert.rejects(
      run('write', file, { data: encode(Buffer.alloc(66000, 42)), revision: null }),
      (err) => err.status === expected && !err.message.includes('private output'),
    );
    assert.equal(JSON.parse(commands.at(-1).input).op, 'discard');
    if (failure === 'exists') {
      assert.equal(readFileSync(file, 'utf8'), 'created by someone else');
      assert.deepEqual(readdirSync(dir), ['upload']);
    } else if (failure === 'replaced') {
      assert.equal(readFileSync(staged, 'utf8'), 'do not remove');
      assert.ok(!readdirSync(dir).includes('upload'));
    } else assert.deepEqual(readdirSync(dir), []);
  }
});

test('Windows protocol fixture assembles and verifies 1 MiB, routes edits separately, and cleans up interrupted uploads', async () => {
  const path = '/C:/Users/Work/a — $report; (v2).bin';
  const bytes = Buffer.alloc(maxFile, 255);
  const identity = '638882142861537511';
  let staged = Buffer.alloc(0),
    token,
    fail = false,
    cleaned = false;
  const { run, commands } = fixture({
    vm: { ostype: 'win11' },
    guest(command, input) {
      const p = JSON.parse(input);
      assert.equal(p.path, path);
      assert.equal(command[0], 'powershell.exe');
      assert.ok(!/[^\x20-\x7e]/.test(input));
      if (p.op === 'read') return JSON.stringify({ data: encode(bytes) });
      if (p.op === 'discard') {
        assert.equal(p.token, token);
        assert.equal(p.identity, identity);
        cleaned = true;
        return '{"ok":true}';
      }
      assert.equal(p.op, 'write');
      if (p.revision !== null) {
        assert.equal(p.revision, hash('old'));
        assert.ok(!p.token && !p.identity);
        return '{"ok":true}';
      }
      if (!p.offset) {
        token = p.token;
        assert.match(token, /^[a-f0-9]{32}$/);
        staged = Buffer.alloc(0);
      } else {
        assert.equal(p.token, token);
        assert.equal(p.identity, identity);
        if (fail) throw new Problem(502, 'private output');
      }
      assert.equal(p.offset, staged.length);
      assert.equal(p.total, bytes.length);
      assert.equal(p.digest, hash(bytes));
      staged = Buffer.concat([staged, Buffer.from(p.data, 'base64url')]);
      if (staged.length < p.total) return JSON.stringify({ ok: true, identity });
      assert.equal(hash(staged), p.digest);
      return '{"ok":true}';
    },
  });
  const result = await run('write', path, { revision: null, data: encode(bytes) });
  assert.deepEqual(result, { revision: hash(bytes) });
  assert.ok(staged.equals(bytes));
  assert.deepEqual(await run('read', path), { ...result, data: encode(bytes) });
  assert.deepEqual(await run('write', path, { revision: hash('old'), data: encode('new') }), {
    revision: hash('new'),
  });
  fail = true;
  await assert.rejects(run('write', path, { revision: null, data: encode(bytes) }), { status: 502 });
  assert.equal(cleaned, true);
  checkForms(commands);
});

test('temporary commands stay internal and stop immediately if the session or agent permissions are lost', async () => {
  for (const code of [401, 403]) {
    const { session, run, commands } = fixture({
      guest(command, input) {
        if (JSON.parse(input).offset > 0) {
          if (code === 401) session.active = false;
          else throw new Problem(403, 'Proxmox denied access.');
        }
        return '{"ok":true,"identity":"24:123"}';
      },
    });
    await assert.rejects(run('write', '/tmp/new', { revision: null, data: encode(Buffer.alloc(90000)) }), {
      status: code,
    });
    assert.deepEqual(
      commands.map(({ input }) => JSON.parse(input).op),
      ['write', 'write'],
    );
  }
  for (const agent of ['0,enabled=1', 'type=virtio,enabled=0', 'type=virtio', 'enabled=10']) {
    const { run, commands } = fixture({ vm: { agent } });
    await assert.rejects(run('list', '/'), { status: 422 });
    assert.equal(commands.length, 0);
  }
  for (const identity of ['not-an-inode', 1, '0'.repeat(128)]) {
    const { run, commands } = fixture({ guest: () => JSON.stringify({ ok: true, identity }) });
    await assert.rejects(run('write', '/sample', { revision: null, data: encode(Buffer.alloc(50000)) }), {
      status: 502,
    });
    assert.equal(commands.length, 1);
  }
});
