import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ssh2 from 'ssh2';
import { testHostKey } from './ssh-host-key.js';
import { createFiles } from '../src/sftp.mjs';

// A loopback fixture records SSH requests. No command is executed.
async function fixture(t) {
  const key = testHostKey();
  const fingerprint = createHash('sha256')
    .update(Buffer.from(key.public.split(' ')[1], 'base64'))
    .digest('base64')
    .replace(/=+$/, '');
  const dir = mkdtempSync(join(tmpdir(), 'atlas-ports-'));
  const peers = new Set();
  const commands = [];
  const state = {
    stdout: '',
    code: 0,
    allow: true,
    helper: { ok: true, owner: true, ports: true, write: [101], readOnly: [102], pythonReadOnly: [] },
  };
  const ssh = new ssh2.Server({ hostKeys: [key.private] }, (client) => {
    peers.add(client);
    client.on('error', () => {});
    client.once('close', () => peers.delete(client));
    client.on('authentication', (ctx) => (ctx.method === 'password' ? ctx.accept() : ctx.reject()));
    client.on('ready', () =>
      client.on('session', (accept) =>
        accept().on('exec', (start, reject, info) => {
          commands.push(info.command);
          const channel = start();
          channel.on('error', () => {});
          const capabilities = info.command.endsWith(' check');
          if (!capabilities) state.onRead?.();
          channel.write(capabilities ? JSON.stringify(state.helper) : state.stdout);
          channel.exit(capabilities ? 0 : state.code);
          channel.end();
        }),
      ),
    );
  });
  t.after(() => {
    for (const peer of peers) peer.end();
    ssh.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise((resolve) => ssh.listen(0, '127.0.0.1', resolve));
  const file = join(dir, 'targets.json');
  writeFileSync(
    file,
    JSON.stringify({
      'node:lab': {
        host: '127.0.0.1',
        port: ssh.address().port,
        hostKey: 'SHA256:' + fingerprint,
        containers: [101, 102],
      },
    }),
  );
  class Problem extends Error {
    constructor(status, message) {
      super(message);
      this.status = status;
    }
  }
  const files = createFiles({
    Problem,
    check(ok, status = 400, message = 'Invalid request.') {
      if (!ok) throw new Problem(status, message);
    },
    env: {
      SFTP_TARGETS_FILE: file,
      FILE_SESSION_NODE: 'lab',
      PROTECTED_IDS: '102',
      ATLAS_SERVICE_IDS: '102',
      ATLAS_SUDO_USERS: 'operator@pam,owner@pam',
      ATLAS_OWNERS: 'owner@pam',
    },
    base: 'https://127.0.0.1',
    isActive: (s) => !s.expired,
    async pve(url) {
      const path = decodeURIComponent(url.split('=')[1]);
      return state.allow ? { [path]: { 'Sys.Console': 1, 'VM.Console': 1 } } : {};
    },
  });
  async function signIn(name) {
    const s = { username: name + '@pam', hostAccess: true, sudoEnabled: true, atlasOwner: name === 'owner' };
    assert.equal(await files.signIn(s, 'sample'), true);
    return s;
  }
  return { files, state, commands, signIn };
}

test('listener inventory includes local TCP and UDP bindings only and deduplicates without disclosing process details', async (t) => {
  const { files, state, commands, signIn } = await fixture(t);
  const session = await signIn('root');
  state.stdout = [
    'tcp LISTEN 0 4096 *:443 *:* users:(("nginx",pid=2345,fd=15),("nginx",pid=2346,fd=15))',
    'tcp LISTEN 0 128 *:443 *:*',
    'tcp LISTEN 0 4096 0.0.0.0:8080 0.0.0.0:* users:(("app",pid=12,fd=6))',
    'udp UNCONN 0 0 127.0.0.53%lo:53 0.0.0.0:* users:(("systemd-resolve",pid=123,fd=8))',
    'tcp LISTEN 0 128 [::]:22 [::]:* users:(("sshd",pid=99,fd=4))',
    'udp UNCONN 0 0 [fe80::2%eth0]:123 [::]:*',
    'tcp LISTEN 0 128 [2001:db8::3]:8090 [::]:* users:(("untrusted command",pid=100,fd=1))',
    'tcp ESTAB 0 0 192.0.2.1:443 192.0.2.2:12345 users:(("private",pid=1,fd=2))',
    'udp UNCONN 0 0 *:65536 *:*',
    'tcp LISTEN 0 0 invalid:443 *:*',
  ].join('\n');
  assert.deepEqual(await files.runningPorts(session, 'lab', 101), {
    status: 'ok',
    ports: [
      { protocol: 'tcp', address: '::', port: 22, process: 'sshd' },
      { protocol: 'udp', address: '127.0.0.53', port: 53, process: 'systemd-resolve' },
      { protocol: 'udp', address: 'fe80::2', port: 123, process: '' },
      { protocol: 'tcp', address: '*', port: 443, process: 'nginx' },
      { protocol: 'tcp', address: '0.0.0.0', port: 8080, process: 'app' },
      { protocol: 'tcp', address: '2001:db8::3', port: 8090, process: '' },
    ],
  });
  assert.deepEqual(commands, [
    '/usr/bin/timeout -k 1s 5s /usr/bin/nice -n 15 /usr/bin/lxc-attach -n 101 --clear-env -- /usr/bin/ss -H -lntup',
  ]);
  state.stdout = '';
  assert.deepEqual(await files.runningPorts(session, 'lab', 101), { status: 'ok', ports: [] });
  state.stdout = Array.from({ length: 1100 }, (_, i) => 'tcp LISTEN 0 50 *:' + (i + 1) + ' *:*').join('\n');
  assert.equal((await files.runningPorts(session, 'lab', 101)).ports.length, 1024);
  state.code = 127;
  assert.deepEqual(await files.runningPorts(session, 'lab', 101), { status: 'unsupported', ports: [] });
});

test('listener reads require the correct connected node, mapped ID, owner rights and a current helper', async (t) => {
  const { files, state, commands, signIn } = await fixture(t);
  const unavailable = { status: 'unavailable', ports: [] };
  assert.deepEqual(await files.runningPorts({ username: 'root@pam' }, 'lab', 101), unavailable);
  const user = await signIn('operator');
  assert.deepEqual(await files.runningPorts(user, 'lab', 101), unavailable);
  const owner = await signIn('owner');
  for (const [node, id] of [
    ['lab', 103],
    ['other', 101],
    ['lab', '101'],
    ['lab', '102 -a'],
  ])
    assert.deepEqual(await files.runningPorts(owner, node, id), unavailable);
  state.allow = false;
  assert.deepEqual(await files.runningPorts(owner, 'lab', 101), unavailable);
  assert.deepEqual(commands, []);
  state.allow = true;
  assert.equal((await files.runningPorts(owner, 'lab', 102)).status, 'ok');
  const helper = '/usr/bin/sudo -n -- /usr/local/libexec/atlas-host ';
  assert.deepEqual(commands, [helper + 'check', helper + 'ports 102']);
  state.helper.ports = false;
  assert.deepEqual(await files.runningPorts(await signIn('owner'), 'lab', 101), {
    status: 'unsupported',
    ports: [],
  });
  assert.equal(commands.at(-1), helper + 'check');
  state.helper.owner = false;
  assert.deepEqual(await files.runningPorts(await signIn('owner'), 'lab', 101), unavailable);
  state.onRead = () => {
    owner.expired = true;
  };
  assert.deepEqual(await files.runningPorts(owner, 'lab', 101), unavailable);
});

test('direct readings reuse an owner connection and cannot expand the current node or visible inventory', async (t) => {
  const { files, signIn, commands, state } = await fixture(t);
  const session = await signIn('root');
  const ct = { node: 'lab', vmid: 101, type: 'lxc', cpu: 0.3, maxcpu: 2, status: 'running', mem: 10 };
  const rows = [
    { node: 'lab', type: 'node', status: 'online' },
    ct,
    { ...ct, node: 'other', vmid: 110 },
    { ...ct, type: 'qemu', vmid: 109 },
  ];
  for (const value of [undefined, 'other']) assert.deepEqual(await files.liveMetrics(session, rows, value), rows);
  assert.deepEqual(await files.liveMetrics(await signIn('operator'), rows, '*'), rows);
  assert.deepEqual(commands, []);
  state.stdout = '0 15 100 1234\n101 100 0 50\n';
  await Promise.all([files.liveMetrics(session, rows, 'lab'), files.liveMetrics(session, rows, '*')]);
  assert.equal(commands.length, 1);
  assert.match(commands[0], /awk -v ids='101'/);
  await new Promise((resolve) => setTimeout(resolve, 810));
  state.stdout = '0 25 120 2345\n101 100100 0 60\n';
  const next = await files.liveMetrics(session, rows, 'lab');
  assert.equal(next[0].cpu, 0.5);
  assert.equal(next[0].mem, 2345);
  assert.equal(next[1].live, true);
  assert.equal(next[1].mem, 60);
  assert.deepEqual(next.slice(2), rows.slice(2));
  assert.equal(ct.mem, 10);
  session.expired = true;
  assert.deepEqual(await files.liveMetrics(session, rows, 'lab'), rows);
  assert.equal(commands.length, 2);
});
