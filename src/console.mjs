// A browser redeems a short-lived console ID in its own authenticated session.
// The Proxmox authentication cookie and full VNC connection ticket stay here.
import { createHash, randomBytes } from 'node:crypto';
import { STATUS_CODES } from 'node:http';
import { request } from 'node:https';

function reject(socket, code) {
  if (socket.destroyed) return;
  socket.end(
    'HTTP/1.1 ' +
      code +
      ' ' +
      STATUS_CODES[code] +
      '\r\nConnection: close\r\nContent-Length: 0\r\nCache-Control: no-store\r\n\r\n',
  );
  socket.destroySoon();
}

export function createConsole({ base, ca, app, pve, getSession, check, authority, protectedIds = [] }) {
  const consoles = new Map();
  const valid = (session) => session?.ticket && session.expires > Date.now();

  function prune() {
    for (const [id, entry] of consoles) {
      if (
        !valid(entry.session) ||
        entry.expires <= Date.now() ||
        (entry.request && getSession(entry.request) !== entry.session)
      ) {
        consoles.delete(id);
        entry.close?.();
      }
    }
  }

  async function open(session, target) {
    check(valid(session), 401, 'Sign in to open a console.');
    check(target && Object.keys(target).every((k) => ['type', 'node', 'vmid'].includes(k)));
    const { type, node, vmid } = target;
    check(['qemu', 'lxc'].includes(type));
    check(typeof node === 'string' && /^[\w][\w.-]{0,252}$/.test(node) && !node.includes('..'));
    check(['number', 'string'].includes(typeof vmid) && /^[1-9]\d{2,8}$/.test(vmid));
    authority?.requireTarget(session, vmid);
    check(!protectedIds.includes(Number(vmid)), 403, 'This machine is protected.');
    prune();
    let count = 0;
    for (const entry of consoles.values()) if (entry.session.username === session.username) count++;
    check(count < 12, 429, 'Close another console or wait 30 seconds.');
    const id = randomBytes(32).toString('base64url');
    const guest = '/nodes/' + node + '/' + type + '/' + vmid;
    // Reserve before contacting Proxmox, including simultaneous opens in other tabs.
    const entry = { session, expires: Date.now() + 30000 };
    consoles.set(id, entry);
    try {
      const { ticket, port, password } = await pve(guest + '/vncproxy', session, { websocket: '1' });
      check(
        typeof ticket === 'string' &&
          ticket &&
          ticket !== session.ticket &&
          typeof password === 'string' &&
          password &&
          password !== session.ticket &&
          password !== ticket &&
          /^\d{1,5}$/.test(String(port)) &&
          Number(port) > 0 &&
          Number(port) <= 65535,
        502,
        'No console credentials returned. Try the native Proxmox interface.',
      );
      check(valid(session) && consoles.has(id), 401, 'Session expired.');
      const query = new URLSearchParams({ port, vncticket: ticket });
      entry.path = '/api2/json' + guest + '/vncwebsocket?' + query;
      entry.expires = Date.now() + 30000;
      return { id, password };
    } catch (err) {
      consoles.delete(id);
      throw err;
    }
  }

  function upgrade(req, socket, head) {
    socket.on('error', () => socket.destroy());
    const match = /^\/api\/console\/ws\?id=([\w-]{43})$/.exec(req.url);
    if (!match || req.method !== 'GET') return reject(socket, 404);
    const h = req.headers;
    if (h.origin !== app) return reject(socket, 403);
    const key = h['sec-websocket-key'];
    const protocol = h['sec-websocket-protocol'];
    if (
      h.upgrade?.toLowerCase() !== 'websocket' ||
      h['sec-websocket-version'] !== '13' ||
      !/^[A-Za-z0-9+/]{22}==$/.test(key) ||
      (protocol && !protocol.split(/,\s*/).includes('binary'))
    ) {
      return reject(socket, 400);
    }
    const id = match[1];
    const entry = consoles.get(id);
    const session = getSession(req);
    if (!valid(session) || !entry?.path || entry.expires <= Date.now() || entry.session !== session) {
      return reject(socket, 403);
    }

    const path = entry.path;
    delete entry.path; // Single-use, even if Proxmox refuses the connection.
    entry.request = req;
    socket.setNoDelay(true);
    socket.pause();
    let client,
      upstream,
      done = false,
      connected = false;
    const timer = setTimeout(() => finish(504), 10000);
    timer.unref();
    function finish(code) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      consoles.delete(id);
      client?.destroy();
      upstream?.destroy();
      if (code && !connected) reject(socket, code);
      else socket.destroy();
    }
    entry.close = () => finish();
    socket.once('close', entry.close);
    socket.once('end', entry.close);
    try {
      client = request(base + path, {
        agent: false,
        ca,
        rejectUnauthorized: true,
        minVersion: 'TLSv1.2',
        headers: {
          Cookie: 'PVEAuthCookie=' + session.ticket,
          Origin: base,
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Version': '13',
          'Sec-WebSocket-Key': key,
          'Sec-WebSocket-Protocol': 'binary',
        },
      });
    } catch {
      return finish(502);
    }
    client.once('error', () => finish(502));
    client.once('response', (res) => {
      res.destroy();
      finish([401, 403].includes(res.statusCode) ? res.statusCode : 502);
    });
    client.once('upgrade', (response, remote, early) => {
      if (done) return remote.destroy();
      upstream = remote;
      remote.setNoDelay(true);
      remote.once('error', entry.close);
      remote.once('close', entry.close);
      const headers = response.headers;
      const expected = createHash('sha1')
        .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
        .digest('base64');
      if (
        response.statusCode !== 101 ||
        headers.upgrade?.toLowerCase() !== 'websocket' ||
        headers['sec-websocket-accept'] !== expected ||
        headers['sec-websocket-extensions'] ||
        (headers['sec-websocket-protocol'] && headers['sec-websocket-protocol'] !== 'binary')
      ) {
        return finish(502);
      }
      if (!valid(session) || getSession(req) !== session || entry.expires <= Date.now()) return finish(403);
      connected = true;
      entry.expires = Infinity; // Reservation redeemed. Follow the session’s rolling idle deadline.
      clearTimeout(timer);
      // Relay uncompressed frames and only the headers needed by the browser.
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' +
          'Sec-WebSocket-Accept: ' +
          expected +
          '\r\n' +
          (protocol ? 'Sec-WebSocket-Protocol: binary\r\n' : '') +
          '\r\n',
      );
      if (early.length) socket.write(early);
      if (head.length) remote.write(head);
      socket.pipe(remote);
      remote.pipe(socket);
    });
    client.end();
  }

  return { open, upgrade, prune };
}
