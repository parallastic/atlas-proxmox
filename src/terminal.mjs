import { isOwner } from './authority.mjs';
// Relay native Proxmox LXC terminals and opt-in node shells. The browser gets
// a single-use session ID. Both Proxmox tickets and authentication stay here.
import { randomBytes } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';

const wsPath = /^\/api\/terminal\/ws\?id=([\w-]{43})$/;
const DIM_LIMIT = 4096;
const QUEUE_LIMIT = 512 * 1024;
const HEARTBEAT = 25_000;

function reject(socket) {
  socket.end(
    'HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\nCache-Control: no-store\r\n\r\n',
  );
  socket.destroySoon();
}

// Each key is framed and sent immediately. The table contains every possible
// byte, shared across connections, never strings typed by a user.
const single = Array.from({ length: 256 }, (_, byte) => Buffer.from([48, 58, 49, 58, byte]));
const chunkSize = 2048;
const fullHeader = Buffer.from('0:' + chunkSize + ':');
function input(remote, transport, bytes) {
  if (remote.pty) return remote.pty.write(bytes);
  if (bytes.length === 1) return remote.send(single[bytes[0]]);
  // A single paste may contain many termproxy records. Preserve the short
  // records for older proxies but flush them together in this same turn.
  const batch = bytes.length > chunkSize;
  if (batch) transport?.cork();
  try {
    for (let from = 0; from < bytes.length; from += chunkSize) {
      const length = Math.min(bytes.length - from, chunkSize);
      const header = length === chunkSize ? fullHeader : Buffer.from('0:' + length + ':');
      const record = Buffer.allocUnsafe(header.length + length);
      header.copy(record);
      bytes.copy(record, header.length, from, from + length);
      remote.send(record);
    }
  } finally {
    if (batch) transport?.uncork();
  }
}

function control(remote, bytes, window) {
  if (bytes.length > 128) throw new Error('Invalid resize.');
  const msg = JSON.parse(bytes.toString());
  // The client may only acknowledge bytes this session already received.
  if (msg && Object.keys(msg).length === 1) {
    if (msg.flow === 1 && !window.enabled) {
      window.enabled = true;
      return;
    }
    if (window.enabled && Number.isSafeInteger(msg.ack) && msg.ack > 0 && msg.ack <= window.pending) {
      window.pending -= msg.ack;
      return;
    }
    throw new Error('Invalid terminal flow message.');
  }
  if (
    !msg ||
    Object.keys(msg).length !== 2 ||
    ![msg.rows, msg.cols].every((n) => Number.isInteger(n) && n > 0 && n <= DIM_LIMIT)
  )
    throw new Error('Invalid resize.');
  if (remote.pty) return remote.pty.setWindow(msg.rows, msg.cols, 0, 0);
  remote.send('1:' + msg.cols + ':' + msg.rows + ':');
}

export function createTerminal({
  authority,
  base,
  ca,
  app,
  pve,
  isActive,
  getSession,
  guestPath,
  check,
  only,
  config,
  files,
}) {
  const streams = new Map();
  const gateway = new WebSocketServer({
    noServer: true,
    clientTracking: false,
    perMessageDeflate: false,
    maxPayload: 64 * 1024,
  });

  const enabled = (node) => config.consoleEnabled && (!node || config.nodeShellEnabled === true);
  async function checkNode(session, path) {
    const acl = await pve('/access/permissions?path=' + encodeURIComponent(path), session);
    // Zero means granted on this node with propagation disabled.
    const right = acl?.[path]?.['Sys.Console'];
    check(right === 1 || right === 0, 403, 'Host shell requires Sys.Console on the selected node.');
  }

  function prune() {
    for (const [id, entry] of streams) {
      if (!enabled(entry.node) || !isActive(entry.session) || Date.now() >= entry.expires) {
        streams.delete(id);
        entry.close?.();
      }
    }
  }

  // One native attachment per LXC, even across Atlas tabs and accounts.
  // The browser explicitly requests host PTYs for all extra shells.
  const attached = (path) => {
    for (const entry of streams.values()) if (entry.nativeGuest === path) return true;
    return false;
  };

  async function open(session, target) {
    check(isActive(session), 401, 'Sign in to open a console.');
    check(config.consoleEnabled, 403, 'Consoles are disabled.');
    const node = target.type === 'node';
    only(target, node ? ['type', 'node'] : ['type', 'node', 'vmid', 'independent']);
    if ('independent' in target) {
      check(!node && target.independent === true);
      check(
        config.independentShellEnabled && isOwner(session),
        403,
        'Independent LXC shells require owner access.',
      );
    }
    check(node || target.type === 'lxc');
    if (node) {
      check(typeof target.node === 'string' && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(target.node));
      check(enabled(node), 403, 'Host shells are disabled.');
    }
    const guest = guestPath(target, node);
    if (!node) authority?.requireTarget(session, target.vmid);
    if (!node)
      check(!config.consoleBlockedIds?.includes(Number(target.vmid)), 403, 'This console is disabled.');
    prune();
    let count = 0;
    for (const entry of streams.values()) if (entry.session.username === session.username) count++;
    check(count < 12, 429, 'Close another terminal or wait 30 seconds.');
    const id = randomBytes(32).toString('base64url');
    const entry = { session, node, expires: Date.now() + 30_000 };
    streams.set(id, entry);
    try {
      if (node) {
        await checkNode(session, guest);
        check(isActive(session) && streams.has(id), 401, 'Session expired.');
        check(enabled(node), 403, 'Host shells are disabled.');
      }
      if (target.independent) {
        await files.extraShell(session, target.node, Number(target.vmid), true);
        check(isActive(session) && streams.has(id), 401, 'Session expired.');
        entry.connection = { independent: true, host: target.node, vmid: Number(target.vmid) };
        entry.expires = Date.now() + 30000;
        return { id };
      }
      check(node || !attached(guest), 409, 'Console already in use. Use Add terminal for an independent login.');
      // Empty form only. Proxmox chooses the login prompt for the signed-in
      // account. No node shell accepts a command or login from the browser.
      const { user, ticket, port } = (await pve(guest + '/termproxy', session, {})) || {};
      check(
        typeof user === 'string' &&
          user &&
          !/[\s:\0]/.test(user) &&
          typeof ticket === 'string' &&
          ticket &&
          ticket !== session.ticket &&
          !/[\r\n\0]/.test(ticket) &&
          /^\d{1,5}$/.test(String(port)) &&
          Number(port) > 0 &&
          Number(port) <= 65535 &&
          (!node || (user === session.username && /^59\d{2}$/.test(String(port)) && ticket.length <= 512)),
        502,
        'Proxmox did not return a terminal session.',
      );
      check(isActive(session) && streams.has(id), 401, 'Session expired.');
      check(enabled(node), 403, 'Console access is disabled.');
      entry.connection = { user, ticket, guest, port };
      entry.expires = Date.now() + 30_000;
      return { id };
    } catch (error) {
      streams.delete(id);
      throw error;
    }
  }

  async function upgrade(req, socket, head) {
    socket.on('error', () => socket.destroy());
    const id = wsPath.exec(req.url)?.[1];
    const entry = streams.get(id);
    if (
      req.method !== 'GET' ||
      req.headers.origin !== app ||
      !entry?.connection ||
      entry.expires <= Date.now() ||
      !isActive(entry.session) ||
      getSession(req) !== entry.session
    )
      return reject(socket);
    const details = entry.connection;
    // Claim the reservation before another upgrade can race the ACL lookup.
    delete entry.connection;
    if (entry.node) {
      try {
        check(enabled(true), 403);
        await checkNode(entry.session, details.guest);
        check(enabled(true) && streams.get(id) === entry && entry.expires > Date.now(), 403);
        check(!socket.destroyed && isActive(entry.session) && getSession(req) === entry.session, 403);
      } catch {
        streams.delete(id);
        if (!socket.destroyed) reject(socket);
        return;
      }
    } else if (!enabled(false)) {
      streams.delete(id);
      return reject(socket);
    }
    if (!entry.node && !details.independent) {
      // Two tabs can reserve before either has finished opening a socket.
      if (attached(details.guest)) {
        streams.delete(id);
        return reject(socket);
      }
      entry.nativeGuest = details.guest;
    }
    gateway.handleUpgrade(req, socket, head, (browser) => {
      const { user, ticket, guest, port } = details;
      const { session } = entry;
      // The upgrade above bound this socket to one immutable session. isActive
      // rechecks both expiry and session-map identity on every message.
      const valid = () => enabled(entry.node) && isActive(session) && streams.get(id) === entry;
      const output = { enabled: false, pending: 0 };
      let remote,
        transport,
        pulse,
        ready = false,
        ended = false,
        alive = true,
        matched = 0;
      const deadline = setTimeout(close, 10_000);
      deadline.unref();
      function close() {
        if (ended) return;
        ended = true;
        clearTimeout(deadline);
        clearInterval(pulse);
        streams.delete(id);
        remote?.terminate();
        browser.terminate();
      }
      // Limit output both on the wire and in the terminal's parser. Pausing
      // upstream reads still allows Ctrl+C and other input to reach the PTY.
      function pressure() {
        if (ended) return;
        const backlog = Math.max(browser.bufferedAmount, output.enabled ? output.pending : 0);
        if (backlog >= QUEUE_LIMIT && !remote.isPaused) remote.pause();
        else if (backlog <= QUEUE_LIMIT / 2 && remote.isPaused) remote.resume();
      }
      function sent(error) {
        if (error) close();
        else if (remote.isPaused) pressure();
      }
      entry.close = close;
      browser.once('close', close);
      browser.on('error', close);
      browser.on('pong', () => {
        alive = true;
      });
      browser.on('message', (bytes, binary) => {
        if (!ready || !valid() || remote.readyState !== WebSocket.OPEN || remote.bufferedAmount > QUEUE_LIMIT)
          return close();
        try {
          if (binary) input(remote, transport, bytes);
          else {
            control(remote, bytes, output);
            pressure();
          }
        } catch {
          close();
        }
      });

      // A second native LXC termproxy can attach to the same dtach session.
      // A dedicated SSH channel provides a separate PTY and flow control.
      if (details.independent) {
        files
          .extraShell(session, details.host, details.vmid)
          .then((pty) => {
            pty.on('error', close);
            if (ended || !valid() || !config.independentShellEnabled || !isOwner(session)) {
              pty.close();
              return close();
            }
            remote = {
              pty,
              get readyState() {
                return pty.destroyed ? WebSocket.CLOSED : WebSocket.OPEN;
              },
              get bufferedAmount() {
                return pty.writableLength;
              },
              get isPaused() {
                return pty.isPaused();
              },
              pause: () => pty.pause(),
              resume: () => pty.resume(),
              terminate: () => pty.close(),
            };
            pty.once('close', close);
            pty.once('end', close);
            pty.stderr?.resume();
            receive(Buffer.from('OK'));
            pty.on('data', receive);
          })
          .catch(close);
        return;
      }
      try {
        const path =
          '/api2/json' + guest + '/vncwebsocket?' + new URLSearchParams({ port, vncticket: ticket });
        remote = new WebSocket(base.replace(/^https:/, 'wss:') + path, 'binary', {
          origin: base,
          headers: { Cookie: 'PVEAuthCookie=' + session.ticket },
          ca,
          rejectUnauthorized: true,
          minVersion: 'TLSv1.2',
          perMessageDeflate: false,
          maxPayload: 1024 * 1024,
          handshakeTimeout: 8000,
          followRedirects: false,
        });
      } catch {
        return close();
      }
      remote.once('upgrade', (response) => {
        transport = response.socket;
      });
      remote.on('error', close);
      remote.once('close', close);
      remote.once('open', () => {
        if (!valid()) return close();
        remote.send(user + ':' + ticket + '\n');
      });
      remote.on('message', receive);
      function receive(bytes) {
        if (!valid() || browser.readyState !== WebSocket.OPEN) return close();
        if (!ready) {
          // Consume Proxmox's two auth bytes even if split over frames.
          // Never forward a failed authentication response to the browser.
          let index = 0;
          while (matched < 2 && index < bytes.length) {
            if (bytes[index++] !== 'OK'.charCodeAt(matched++)) return close();
          }
          if (matched < 2) return;
          bytes = bytes.subarray(index);
          ready = true;
          clearTimeout(deadline);
          entry.expires = Infinity; // Reservation redeemed. Follow the session’s rolling idle deadline.
          browser.send('ready');
          pulse = setInterval(() => {
            if (
              !alive ||
              !valid() ||
              browser.readyState !== WebSocket.OPEN ||
              remote.readyState !== WebSocket.OPEN
            )
              return close();
            alive = false;
            browser.ping();
            if (!remote.pty) remote.send('2');
          }, HEARTBEAT);
          pulse.unref();
        }
        if (!bytes.length) return;
        // Include greeting bytes that can precede the client's flow opt-in.
        output.pending += bytes.length;
        browser.send(bytes, sent);
        pressure();
      }
    });
  }
  return { open, upgrade, prune };
}
