import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { EventEmitter, once } from 'node:events';
import { WebSocket } from 'ws';
import { createTerminal } from '../src/terminal.mjs';

const target = { type: 'lxc', node: 'lab', vmid: 123, independent: true };
const app = 'https://atlas.example.invalid';
const deadline = { timeout: 5000 };

class Pty extends EventEmitter {
  writableLength = 0;
  destroyed = false;
  paused = false;
  write(bytes) {
    this.emit('input', bytes);
  }
  setWindow(...size) {
    this.emit('window', ...size);
  }
  isPaused() {
    return this.paused;
  }
  pause() {
    this.paused = true;
    this.emit('paused');
  }
  resume() {
    this.paused = false;
    this.emit('resumed');
  }
  close() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit('close');
  }
}

function check(ok, status = 400, message) {
  if (!ok) throw Object.assign(new Error(message), { status });
}

async function fixture(t) {
  const session = { username: 'operator@pam', atlasOwner: true, active: true };
  const config = { independentShellEnabled: true, consoleEnabled: true, nodeShellEnabled: true };
  const channels = [],
    calls = [],
    browsers = [];
  const files = {
    allowed: true,
    async extraShell(actor, node, id, probe = false) {
      assert.equal(actor, session);
      assert.equal(node, target.node);
      assert.equal(id, target.vmid);
      calls.push(probe);
      check(this.allowed, 403, 'Container access denied.');
      if (probe) return true;
      const channel = new Pty();
      channels.push(channel);
      return channel;
    },
  };
  const terminal = createTerminal({
    app,
    config,
    files,
    check,
    pve: () => assert.fail('An independent shell cannot use termproxy'),
    isActive: (actor) => actor === session && actor.active,
    getSession: (req) => (req.headers.cookie === 'atlas=test' ? session : null),
    only: (obj, allowed) => check(Object.keys(obj).every((key) => allowed.includes(key))),
    guestPath: (g) => {
      check(g.node === target.node && Number(g.vmid) === target.vmid);
      return '/nodes/lab/lxc/123';
    },
  });
  const server = createServer();
  server.on('upgrade', terminal.upgrade);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    session.active = false;
    terminal.prune();
    for (const browser of browsers) browser.terminate();
    server.close();
  });
  const reserve = async (override = {}) => terminal.open(session, { ...target, ...override });
  const socket = (id, headers = {}) => {
    const url = 'ws://127.0.0.1:' + server.address().port + '/api/terminal/ws?id=' + id;
    const browser = new WebSocket(url, { headers: { Origin: app, Cookie: 'atlas=test', ...headers } });
    browsers.push(browser);
    return browser;
  };
  const connect = async () => {
    const { id } = await reserve();
    const browser = socket(id);
    const [message, binary] = await once(browser, 'message');
    assert.equal(binary, false);
    assert.equal(message.toString(), 'ready');
    return { browser, channel: channels.at(-1), id };
  };
  return { terminal, session, config, files, calls, channels, reserve, socket, connect };
}

test(
  'independent shell reservations require ownership, valid LXC input, host permission and a free slot',
  deadline,
  async (t) => {
    const { config, files, session, calls, channels, reserve } = await fixture(t);
    config.independentShellEnabled = false;
    await assert.rejects(reserve(), { status: 403 });
    config.independentShellEnabled = true;
    session.atlasOwner = false;
    await assert.rejects(reserve(), { status: 403 });
    session.atlasOwner = true;
    config.consoleBlockedIds = [123];
    await assert.rejects(reserve(), { status: 403 });
    config.consoleBlockedIds = [];
    for (const extra of [
      { type: 'qemu' },
      { type: 'node' },
      { independent: 1 },
      { vmid: '123#2' },
      { command: 'ignored' },
    ])
      await assert.rejects(reserve(extra), { status: 400 });
    assert.deepEqual(calls, []);
    files.allowed = false;
    await assert.rejects(reserve(), { status: 403 });
    files.allowed = true;
    const reserved = await Promise.all(Array.from({ length: 12 }, () => reserve()));
    assert.equal(new Set(reserved.map((r) => r.id)).size, 12);
    assert.ok(reserved.every((entry) => Object.keys(entry).join() === 'id'));
    await assert.rejects(reserve(), { status: 429 });
    assert.ok(calls.every(Boolean));
    assert.equal(channels.length, 0);
  },
);

test(
  'one-time IDs are bound to the origin and session, and access is rechecked before opening a PTY',
  deadline,
  async (t) => {
    const { reserve, socket, files, calls, channels } = await fixture(t);
    const { id } = await reserve();
    for (const headers of [{ Origin: 'https://other.example.invalid' }, { Cookie: 'atlas=other' }])
      assert.match((await once(socket(id, headers), 'error'))[0].message, /403/);
    assert.deepEqual(calls, [true]);
    files.allowed = false;
    await once(socket(id), 'close');
    assert.deepEqual(calls, [true, false]);
    assert.equal(channels.length, 0);
    files.allowed = true;
    assert.match((await once(socket(id), 'error'))[0].message, /403/);
  },
);

test(
  'same-LXC shells keep raw keyboard input, window size, output and disconnects independent',
  deadline,
  async (t) => {
    const { connect, session, terminal, calls, socket } = await fixture(t);
    const a = await connect(),
      b = await connect();
    assert.deepEqual(calls, [true, false, true, false]);
    assert.notEqual(a.channel, b.channel);
    assert.match((await once(socket(a.id), 'error'))[0].message, /403/);
    const aKey = once(a.channel, 'input'),
      bKey = once(b.channel, 'input');
    const aSize = once(a.channel, 'window'),
      bSize = once(b.channel, 'window');
    const keys = Buffer.from('text\t\x03\x1a');
    a.browser.send(keys);
    b.browser.send(Buffer.from('different'));
    a.browser.send(JSON.stringify({ rows: 31, cols: 96 }));
    b.browser.send(JSON.stringify({ rows: 60, cols: 130 }));
    assert.deepEqual((await aKey)[0], keys);
    assert.equal((await bKey)[0].toString(), 'different');
    assert.deepEqual(await aSize, [31, 96, 0, 0]);
    assert.deepEqual(await bSize, [60, 130, 0, 0]);

    const aOutput = once(a.browser, 'message'),
      bOutput = once(b.browser, 'message');
    a.channel.emit('data', Buffer.from('one'));
    b.channel.emit('data', Buffer.from('two'));
    assert.deepEqual(await aOutput, [Buffer.from('one'), true]);
    assert.deepEqual(await bOutput, [Buffer.from('two'), true]);
    const firstClosed = once(a.channel, 'close');
    a.browser.close();
    await firstClosed;
    assert.equal(b.channel.destroyed, false);
    const lastClosed = once(b.browser, 'close');
    session.active = false;
    terminal.prune();
    await lastClosed;
    assert.equal(b.channel.destroyed, true);
  },
);

test(
  'a large printout pauses only its PTY, allows interruption and resumes on acknowledgement',
  deadline,
  async (t) => {
    const { connect } = await fixture(t);
    const a = await connect(),
      b = await connect();
    const sync = once(a.channel, 'window');
    a.browser.send(JSON.stringify({ flow: 1 }));
    a.browser.send(JSON.stringify({ rows: 24, cols: 80 }));
    await sync;
    const payload = Buffer.alloc(512 * 1024, 65);
    const data = once(a.browser, 'message');
    a.channel.emit('data', payload);
    assert.deepEqual((await data)[0], payload);
    assert.equal(a.channel.isPaused(), true);
    assert.equal(b.channel.isPaused(), false);
    const interrupt = once(a.channel, 'input');
    a.browser.send(Buffer.from([3]));
    assert.deepEqual((await interrupt)[0], Buffer.from([3]));
    const resumed = once(a.channel, 'resumed');
    a.browser.send(JSON.stringify({ ack: payload.length }));
    await resumed;
    const invalid = once(a.channel, 'close');
    a.browser.send(JSON.stringify({ ack: 1 }));
    await invalid;
    assert.equal(b.channel.destroyed, false);
  },
);
