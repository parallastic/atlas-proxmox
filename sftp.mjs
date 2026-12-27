import { createAuthority, isRoot, isOwner } from './authority.mjs';
// The server chooses a pinned endpoint. Guest and node sessions use the SFTP
// subsystem. A node can also run a fixed SFTP server inside an allowed LXC.
import { createFileAccess } from './file-access.mjs';
import { Client } from 'ssh2';
import { SFTP } from 'ssh2/lib/protocol/SFTP.js';
import { readProtected } from './lxc-read-only.mjs';
import { createFolderReader } from './space.mjs';
import { updateCommand, updateReport } from './updates.mjs';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { posix } from 'node:path';

const MAX_BYTES = 8 * 1024 * 1024;
const IDLE = 600_000;
const vmid = (value) => ['string', 'number'].includes(typeof value) && /^[1-9]\d{2,8}$/.test(value);
const fields = (object, names) =>
  object &&
  typeof object === 'object' &&
  !Array.isArray(object) &&
  Object.keys(object).every((name) => names.includes(name));
const validPath = (path) =>
  typeof path === 'string' &&
  path.startsWith('/') &&
  path.isWellFormed() &&
  !/[\x00-\x1f\x7f\uFFFD]/.test(path) &&
  Buffer.byteLength(path) <= 4096 &&
  (path === '/' ||
    path
      .slice(1)
      .split('/')
      .every((s) => s && s !== '.' && s !== '..'));
const keyPrint = (key) => 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
const attributes = (s) => [s.size, s.mtime, s.uid, s.gid, s.mode].join(':');
const revision = (path, s, data) =>
  createHash('sha256')
    .update(JSON.stringify([path, attributes(s)]))
    .update(data)
    .digest('hex');

function loadTargets(env) {
  const targets = new Map();
  if (!env.SFTP_TARGETS_FILE) return targets;
  const blocked = new Set((env.PROTECTED_IDS || '').split(',').map(Number));
  try {
    const file = JSON.parse(readFileSync(env.SFTP_TARGETS_FILE, 'utf8'));
    if (!file || Array.isArray(file) || typeof file !== 'object') throw new Error();
    for (const [id, item] of Object.entries(file)) {
      const node = /^node:([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)$/.exec(id)?.[1];
      if (!node && !vmid(id)) throw new Error();
      if (
        !fields(
          item,
          node
            ? ['host', 'port', 'hostKey', 'containers', 'pythonReadOnly', 'writableProtected']
            : ['host', 'port', 'hostKey'],
        )
      )
        throw new Error();
      const { host, port = 22, hostKey } = item;
      if (
        typeof host !== 'string' ||
        !host ||
        host.length > 253 ||
        (!isIP(host) && !host.split('.').every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part))) ||
        !Number.isInteger(port) ||
        port < 1 ||
        port > 65535 ||
        typeof hostKey !== 'string' ||
        !/^SHA256:[A-Za-z0-9+/]{43}$/.test(hostKey)
      )
        throw new Error();
      if (node) {
        const containers = item.containers === undefined ? [] : item.containers;
        const extra = item.pythonReadOnly === undefined ? [] : item.pythonReadOnly;
        if (!Array.isArray(containers) || !Array.isArray(extra)) throw new Error();
        // A file-only exception applies exclusively to the explicit node
        // bridge. Direct SFTP and every other PROTECTED_IDS guard stay intact.
        const writes = item.writableProtected ?? [];
        if (
          !Array.isArray(writes) ||
          writes.some((cid) => !blocked.has(cid) || !containers.includes(cid) || extra.includes(cid))
        )
          throw new Error();
        const target = { host, port, hostKey, node, containers: [...containers, ...extra] };
        targets.set(id, target);
        for (const cid of target.containers) {
          if (!Number.isSafeInteger(cid) || !vmid(cid) || targets.has('lxc:' + cid)) throw new Error();
          const python = extra.includes(cid);
          if (python && (!blocked.has(cid) || Object.hasOwn(file, String(cid)))) throw new Error();
          targets.set('lxc:' + cid, {
            ...target,
            container: cid,
            readOnly: blocked.has(cid) && !writes.includes(cid),
            fileOverride: writes.includes(cid),
            python,
          });
        }
      } else if (!blocked.has(Number(id))) targets.set(Number(id), { host, port, hostKey });
    }
  } catch {
    throw new Error(
      'Invalid SFTP_TARGETS_FILE. Check the machine IDs, addresses, ports and public host key fingerprints.',
    );
  }
  return targets;
}

// ssh2 1.17's SFTP codec normally attaches to a subsystem channel. Here the
// exec channel already handles SSH flow control, so expose a virtual window.
// No input from the request (including paths or option strings) enters exec.
function sudoCommand(action, id) {
  if (
    ![
      'check',
      'files',
      'files-ro',
      'host-files',
      'services',
      'updates',
      'errors',
      'read',
      'scan',
      'scan-watch',
      'volume',
      'lvs',
      'host-scan',
      'host-scan-watch',
    ].includes(action) ||
    (id !== undefined && (!Number.isSafeInteger(id) || !vmid(id)))
  )
    throw Error('Invalid host action.');
  return '/usr/bin/sudo -n -- /usr/local/libexec/atlas-host ' + action + (id === undefined ? '' : ' ' + id);
}
function containerSftp(client, container, readOnly, callback, privileged) {
  if (!privileged && !container) return callback(new Error('Missing container'));
  if (container !== undefined && (!Number.isSafeInteger(container) || !vmid(container)))
    return callback(new Error('Invalid container'));
  const command = privileged
    ? sudoCommand(container ? (readOnly ? 'files-ro' : 'files') : 'host-files', container)
    : '/usr/sbin/pct exec ' + container + ' -- /usr/lib/openssh/sftp-server -d /' + (readOnly ? ' -R' : '');
  client.exec(command, (err, channel) => {
    if (err) return callback(err);
    channel.stderr.resume();
    const protocol = {
      _remoteIdentRaw: 'SSH-2.0-OpenSSH_9.0',
      channelData: (_, data) => channel.write(data),
      channelClose: () => channel.close(),
    };
    const info = { id: 0, state: 'open', window: Number.MAX_SAFE_INTEGER, packetSize: 32768 };
    const sftp = new SFTP(
      { _protocol: protocol },
      { type: 'session', incoming: { ...info }, outgoing: { ...info } },
    );
    let closed = false,
      ready = false;
    function end() {
      if (closed) return;
      closed = true;
      sftp.outgoing.state = 'closed';
      sftp.push(null);
      if (!ready) callback(new Error('SFTP unavailable in this container'));
      client.removeListener('close', end);
      sftp.emit('close');
    }
    channel.on('error', end).once('end', end).once('close', end);
    client.once('close', end);
    sftp.on('error', end);
    sftp.once('ready', () => {
      if (closed) return;
      ready = true;
      callback(null, sftp);
    });
    channel.on('data', (chunk) => {
      if (closed) return;
      try {
        sftp.push(chunk);
      } catch {
        end();
      }
    });
    sftp._init();
  });
}

export function createFiles({
  check,
  Problem,
  pve,
  env,
  isActive,
  base,
  authority = createAuthority(env, check),
}) {
  const role = (s) => authority.role(s?.username);
  const named = (s) => !isRoot(s) && role(s) !== 'off' && s.hostAccess === true;
  const hostAllowed = (s) => isRoot(s) || named(s);
  const canSudo = (s) => named(s) && ['sudo', 'owner'].includes(role(s)) && s.sudoEnabled === true;
  const namedOwner = (s) => canSudo(s) && role(s) === 'owner' && s.atlasOwner === true;
  // The helper is needed only when a named user asks for privileged work.
  // Cache its explicit ceiling per SSH connection. Every actual helper command
  // still rechecks Unix identity and its installed policy independently.
  async function limits(session, record) {
    if (!record || !canSudo(session) || !(await record.ready) || !isActive(session)) return null;
    if (!record.capabilities)
      record.capabilities = readJSON(record, sudoCommand('check')).then((v) => {
        if (
          v?.ok !== true ||
          typeof v.owner !== 'boolean' ||
          !['write', 'readOnly', 'pythonReadOnly'].every(
            (k) => Array.isArray(v[k]) && v[k].every((n) => Number.isSafeInteger(n) && vmid(n)),
          )
        )
          return null;
        const all = [...v.write, ...v.readOnly, ...v.pythonReadOnly];
        if (new Set(all).size !== all.length) return null;
        return {
          owner: v.owner,
          write: new Set(v.write),
          readOnly: new Set(v.readOnly),
          python: new Set(v.pythonReadOnly),
        };
      });
    const result = await record.capabilities;
    if (!result) record.capabilities = null;
    return isActive(session) && hostFor(session, record.node) === record ? result : null;
  }
  function bounded(target, policy) {
    const id = target.container;
    if (!policy || (target.python ? !policy.python.has(id) : !policy.write.has(id) && !policy.readOnly.has(id)))
      return null;
    return {
      ...target,
      readOnly: target.readOnly || !policy.write.has(id),
      fileOverride: target.fileOverride && policy.write.has(id),
      sudo: true,
    };
  }

  const targets = loadTargets(env);
  const node = env.FILE_SESSION_NODE;
  const hostTarget = node && targets.get('node:' + node);
  if (
    node &&
    (!hostTarget || hostTarget.host.toLowerCase() !== new URL(base).hostname.replace(/^\[|\]$/g, '').toLowerCase())
  )
    throw Error('FILE_SESSION_NODE must be a pinned node on the Proxmox API host.');
  // Each completed Atlas login owns a transport. Only a file channel is
  // replaced when changing folders, opening a different machine or going idle.
  const hosts = new Map();
  const hostFor = (session, name) => hosts.get(session)?.get(name);
  const sharedTarget = (target, session) =>
    !!target.node && ((!!hostTarget && target.node === node) || !!hostFor(session, target.node));
  const reconnect = 'Host file access ended. Sign out of Atlas and sign back in.';
  // Fixed slots keep open channels bounded per login. Keep the legacy console
  // slot for older clients. Every slot shares the host transport and write locks.
  const channels = new Map([
    ['main', new Map()],
    ['console', new Map()],
  ]);
  for (let i = 0; i < 6; i++) channels.set('console-' + i, new Map());
  const policy = createFileAccess({ env, targets, permitted, check, isActive, pve, channels, close });
  const attempts = new Map();
  const writes = new Set();
  const conflict = () => new Problem(409, 'The file changed or already exists. Reload before saving.');

  function close(session, links) {
    const link = links.get(session);
    links.delete(session);
    if (link?.shared) link.sftp?.destroy();
    else link?.client.destroy();
  }
  function dropHost(session, record) {
    if (hostFor(session, record.node) !== record) return;
    hosts.get(session).delete(record.node);
    if (!hosts.get(session).size) hosts.delete(session);
    for (const links of channels.values())
      if (links.get(session)?.shared && links.get(session).client === record.client) close(session, links);
    record.client.destroy();
  }
  function prune() {
    const now = Date.now();
    for (const links of channels.values())
      for (const [session, link] of links)
        if (!isActive(session) || now - link.last >= IDLE) close(session, links);
    for (const [session, records] of hosts)
      if (!isActive(session)) for (const record of records.values()) dropHost(session, record);
    for (const [key, limit] of attempts) if (limit.until <= now) attempts.delete(key);
  }

  function authenticate(client, { host, port, hostKey }, username, secret, shared = false) {
    let mismatched = false;
    return new Promise((resolve, reject) => {
      const failed = (err) =>
        reject(
          err?.level === 'client-authentication'
            ? new Problem(403, 'The machine rejected this username or password.')
            : new Problem(
                502,
                mismatched
                  ? 'The machine identity has changed. Ask the administrator to verify it.'
                  : 'Cannot reach the file service. Check the machine and sign-in details.',
              ),
        );
      client.once('close', failed);
      client.once('error', failed);
      client.once('ready', () => {
        client.removeListener('close', failed);
        client.removeListener('error', failed);
        client.setNoDelay(true);
        resolve();
      });
      client.connect({
        host,
        port,
        username,
        readyTimeout: 10000,
        keepaliveInterval: shared ? 30000 : 0,
        keepaliveCountMax: 3,
        authHandler: [{ type: 'password', username, password: secret }],
        hostVerifier: (key) => {
          mismatched = keyPrint(key) !== hostKey;
          return !mismatched;
        },
      });
    }).finally(() => secret.fill(0));
  }

  // Only a completed, TLS-validated, approved PAM login can bootstrap this
  // connection. Never forward these credentials to an LXC, VM or other node.
  function signIn(session, password) {
    return connectNode(session, password, hostTarget);
  }
  async function hostSession(session, body) {
    check(isActive(session) && hostAllowed(session), 403, 'Host access is disabled for this account.');
    check(fields(body, ['node', 'password']) && typeof body.node === 'string');
    const target = targets.get('node:' + body.node);
    check(target && target.node === body.node, 403, 'Add this node to the local file map first.');
    const list = await pve('/cluster/resources?type=node', session);
    check(
      list.some((n) => n.type === 'node' && n.node === body.node && n.status === 'online'),
      409,
      'This node is offline or no longer available.',
    );
    check(isActive(session) && (await permitted(session, '/nodes/' + body.node, 'Sys.Console')), 403);
    if (body.password === undefined) return { connected: !!(await hostFor(session, body.node)?.ready) };
    check(typeof body.password === 'string' && body.password.length > 0 && body.password.length <= 4096);
    const limitKey = session.username + ':node:' + body.node;
    prune();
    const limit = attempts.get(limitKey) || { count: 0, until: Date.now() + 60000 };
    check(++limit.count <= 6, 429, 'Too many attempts. Wait a minute.');
    attempts.set(limitKey, limit);
    const pending = connectNode(session, body.password, target);
    body.password = '';
    check(
      (await pending) && isActive(session),
      403,
      'Could not connect. Check the node password and pinned host identity.',
    );
    limit.count--;
    return { connected: true };
  }
  async function connectNode(session, password, hostTarget) {
    const node = hostTarget?.node;
    if (
      !hostTarget ||
      !hostAllowed(session) ||
      !isActive(session) ||
      typeof password !== 'string' ||
      !password ||
      password.startsWith('PVE:')
    )
      return false;
    if (hostFor(session, node)) return hostFor(session, node).ready;
    const secret = Buffer.from(password);
    password = undefined;
    const client = new Client();
    const record = { client, node };
    const release = () => dropHost(session, record);
    client.on('error', release);
    client.once('close', release);
    if (!hosts.has(session)) hosts.set(session, new Map());
    hosts.get(session).set(node, record);
    record.ready = (async () => {
      try {
        if (
          (await permitted(session, '/nodes/' + node, 'Sys.Console')) &&
          isActive(session) &&
          hostFor(session, record.node) === record
        ) {
          await authenticate(client, hostTarget, session.username.slice(0, -4), secret, true);
          if (isActive(session) && hostFor(session, record.node) === record) return true;
        }
      } catch {
        // The rest of Atlas must remain available if the node cannot open files.
      } finally {
        secret.fill(0);
      }
      release();
      return false;
    })();
    return record.ready;
  }

  function openChannel(session, links, link, { container, readOnly, python }) {
    if (python) return Promise.resolve(null);
    const { client } = link;
    return new Promise((resolve, reject) => {
      const release = () => {
        if (links.get(session) === link) close(session, links);
      };
      const opened = (err, sftp) => {
        if (err)
          return reject(
            new Problem(
              502,
              container
                ? 'Could not start SFTP inside this container. Check that OpenSSH SFTP server is installed.'
                : 'Could not open the file service on this machine.',
            ),
          );
        sftp.on('error', release);
        sftp.once('close', release);
        if (!isActive(session) || links.get(session) !== link) {
          sftp.destroy();
          return reject(new Problem(409, 'The file session ended.'));
        }
        resolve(sftp);
      };
      if (container || link.elevated) containerSftp(client, container, readOnly, opened, link.sudo);
      else client.sftp(opened);
    });
  }

  async function list(call, path) {
    const cwd = await call('realpath', path);
    check(validPath(cwd), 400, 'Unsupported directory name.');
    const handle = await call('opendir', cwd);
    const entries = [];
    try {
      while (true) {
        let page;
        try {
          page = await call('readdir', handle, { full: true });
        } catch (err) {
          if (err.code === 1) break;
          throw err;
        } // SFTP EOF
        if (!page || !page.length) break;
        for (const { filename: name, attrs } of page) {
          if (name.includes('/') || !validPath('/' + name)) continue;
          check(entries.length < 4096, 413, 'This directory exceeds the 4096-entry limit.');
          const type = attrs.isDirectory() ? 'dir' : attrs.isFile() ? 'file' : 'other';
          entries.push({ name, type, size: attrs.size ?? null, mtime: attrs.mtime ?? null });
        }
      }
    } finally {
      await call('close', handle);
    }
    return { cwd, entries };
  }

  async function snapshot(call, path, edit = false) {
    const attrs = await call('lstat', path);
    check(attrs.isFile(), 400, 'Only regular files are supported.');
    check(
      Number.isSafeInteger(attrs.size) && attrs.size >= 0 && attrs.size <= MAX_BYTES,
      413,
      'Files must be at most 8 MiB.',
    );
    // Confirm file-level write permission separately from directory rename permission.
    const h = await call('open', path, edit ? 'r+' : 'r');
    try {
      const before = await call('fstat', h);
      if (!before.isFile() || attributes(attrs) !== attributes(before)) throw conflict();
      const data = Buffer.alloc(attrs.size);
      for (let offset = 0; offset < data.length; ) {
        const n = await call('read', h, data, offset, Math.min(data.length - offset, 32768), offset);
        if (!n) throw conflict();
        offset += n;
      }
      if (attributes(await call('fstat', h)) !== attributes(attrs)) throw conflict();
      return { data, attrs, revision: revision(path, attrs, data) };
    } finally {
      await call('close', h);
    }
  }

  // Resolve the parent only. The last component must remain visible to lstat
  // so a symlink is never mistaken for a regular file or an unused name.
  async function entry(call, path) {
    const dir = await call('realpath', posix.dirname(path));
    check(validPath(dir));
    const name = posix.join(dir, posix.basename(path));
    check(validPath(name));
    return name;
  }

  // A directory move must not race an Atlas save in that directory, even
  // when the requests arrive through different guest sessions.
  function reserve(id, ...paths) {
    const keys = paths.map((path) => id + ':' + path);
    for (const key of keys) {
      for (const active of writes) {
        check(
          key !== active && !key.startsWith(active + '/') && !active.startsWith(key + '/'),
          409,
          'Another operation is using this path.',
        );
      }
    }
    keys.forEach((key) => writes.add(key));
    return () => keys.forEach((key) => writes.delete(key));
  }

  async function unused(call, path) {
    try {
      await call('lstat', path);
    } catch (err) {
      if (err.code === 2) return;
      throw err;
    }
    throw new Problem(409, 'The destination already exists. Choose another name.');
  }

  async function stage(call, sftp, id, path, bytes, expected) {
    const edit = expected !== null;
    const temp = posix.join(posix.dirname(path), '.atlas-' + randomBytes(16).toString('hex') + '.tmp');
    const release = reserve(id, temp);
    let created = false;
    try {
      let previous;
      if (edit) {
        check(
          sftp._extensions?.['posix-rename@openssh.com'] === '1',
          409,
          'This server does not support safe replacement. Save a new file instead.',
        );
        const current = await snapshot(call, path, true);
        if (current.revision !== expected) throw conflict();
        previous = current.attrs;
        check(
          [previous.mode, previous.uid, previous.gid].every(Number.isInteger) && !(previous.mode & 0o7000),
          409,
          'Cannot preserve these file permissions safely.',
        );
      } else {
        await unused(call, path);
      }

      // Stage beside the target. Never truncate the destination, even on failure.
      const h = await call('open', temp, 'wx', 0o600);
      created = true;
      try {
        if (bytes.length) await call('write', h, bytes, 0, bytes.length, 0);
        if (edit) {
          const s = await call('fstat', h);
          if (previous.uid !== s.uid || previous.gid !== s.gid)
            await call('fchown', h, previous.uid, previous.gid);
          await call('fchmod', h, previous.mode & 0o777);
        }
      } finally {
        await call('close', h);
      }
      const staged = await call('lstat', temp);
      check(
        staged.isFile() &&
          staged.size === bytes.length &&
          (edit
            ? staged.uid === previous.uid && staged.gid === previous.gid && staged.mode === previous.mode
            : (staged.mode & 0o077) === 0),
        409,
        'Could not verify staged file size and permissions.',
      );
      if (edit) {
        if ((await snapshot(call, path, true)).revision !== expected) throw conflict();
        await call('ext_openssh_rename', temp, path);
      } else {
        // SFTP v3 RENAME fails if another file has appeared at the destination.
        await call('rename', temp, path);
      }
      created = false;
      return { revision: revision(path, staged, bytes) };
    } finally {
      if (created) await call('unlink', temp).catch(() => {});
      release();
    }
  }

  async function change(call, sftp, id, action, body) {
    const path = await entry(call, body.path);
    const destination = body.destination && (await entry(call, body.destination));
    if (destination) {
      check(
        destination !== path && !destination.startsWith(path + '/'),
        409,
        'Choose a different destination outside the source.',
      );
    }
    const release = reserve(id, ...[path, destination].filter(Boolean));
    try {
      if (action === 'mkdir') {
        await unused(call, path);
        await call('mkdir', path, { mode: 0o700 });
      } else if (action === 'delete') {
        // Listings return the canonical directory. Refuse a redirected parent,
        // and inspect the final component itself without following symlinks.
        check(path === body.path, 409, 'The folder changed. Refresh it before deleting.');
        const attrs = await call('lstat', path);
        check(attrs.isFile(), 400, 'Only regular files can be deleted.');
        await call('unlink', path);
      } else if (action === 'move') {
        const attrs = await call('lstat', path);
        check(attrs.isFile() || attrs.isDirectory(), 400, 'Only regular files and folders can be moved.');
        await unused(call, destination);
        // Use standard SFTP v3 RENAME. POSIX rename can replace a destination.
        // Never fall back to copy-and-delete on a cross-filesystem failure.
        await call('rename', path, destination);
      } else if (action === 'copy') {
        const { data } = await snapshot(call, path);
        await stage(call, sftp, id, destination, data, null);
      } else {
        const { data, revision: expected } = body;
        check(expected === null || (typeof expected === 'string' && /^[0-9a-f]{64}$/.test(expected)));
        check(typeof data === 'string');
        check(data.length <= Math.ceil(MAX_BYTES / 3) * 4, 413, 'Files must be at most 8 MiB.');
        const bytes = Buffer.from(data, 'base64');
        check(bytes.length <= MAX_BYTES, 413, 'Files must be at most 8 MiB.');
        check(bytes.toString('base64') === data, 400, 'Invalid file content.');
        return await stage(call, sftp, id, path, bytes, expected);
      }
      return { ok: true };
    } finally {
      release();
    }
  }

  async function permitted(session, path, right) {
    const perms = await pve('/access/permissions?path=' + encodeURIComponent(path), session);
    // A direct grant can have propagation flag zero.
    return Object.hasOwn(perms[path] || {}, right);
  }
  function runningContainer(guests, node, id) {
    return guests.some(
      (g) => g.node === node && g.type === 'lxc' && Number(g.vmid) === id && !g.template && g.status === 'running',
    );
  }
  async function discover(session) {
    if (!targets.size) return { ids: [] };
    const guests = await pve('/cluster/resources?type=vm', session);
    const ids = guests
      .filter((g) => ['qemu', 'lxc'].includes(g.type) && !g.template && targets.has(Number(g.vmid)))
      .map((g) => Number(g.vmid));
    const hosts = [];
    if (hostAllowed(session)) {
      for (const target of targets.values()) {
        if (!target.node || target.container) continue;
        const { node } = target;
        if (!(await permitted(session, '/nodes/' + node, 'Sys.Console'))) continue;
        const record = hostFor(session, node);
        if (!isRoot(session) && !record) continue;
        const ceiling = await limits(session, record);
        const mapped = (cid) =>
          isRoot(session) ? targets.get('lxc:' + cid) : bounded(targets.get('lxc:' + cid), ceiling);
        const running = target.containers.filter((cid) => mapped(cid) && runningContainer(guests, node, cid));
        const containers = [];
        for (let i = 0; i < running.length; i += 4) {
          const batch = running.slice(i, i + 4);
          const allowed = await Promise.all(batch.map((cid) => permitted(session, '/vms/' + cid, 'VM.Console')));
          containers.push(...batch.filter((_, index) => allowed[index]));
        }
        const writableProtected = containers.filter((cid) => mapped(cid).fileOverride);
        const pythonReadOnly = containers.filter((cid) => mapped(cid).python);
        hosts.push({
          node,
          ...(namedOwner(session) ? { elevatedAvailable: ceiling?.owner === true } : {}),
          ...(sharedTarget(target, session) ? { session: true } : {}),
          containers,
          readOnly: containers.filter((cid) => mapped(cid).readOnly),
          ...(writableProtected.length ? { writableProtected } : {}),
          ...(pythonReadOnly.length ? { pythonReadOnly } : {}),
        });
      }
    }
    return hosts.length ? { ids, hosts } : { ids };
  }

  async function handle(session, path, body) {
    const { pane = 'main', ...parameters } = body;
    const links = channels.get(pane);
    check(links);
    body = parameters;
    check(isActive(session), 401, 'Sign in again.');
    prune();
    const action = /^\/api\/sftp\/(targets|connect|list|read|write|mkdir|move|copy|delete|close)$/.exec(path)?.[1];
    check(action, 404, 'Unknown file operation.');
    const allowed = {
      targets: [],
      close: [],
      connect: ['vmid', 'username', 'password', 'elevated'],
      list: ['vmid', 'path'],
      read: ['vmid', 'path'],
      write: ['vmid', 'path', 'data', 'revision'],
      mkdir: ['vmid', 'path'],
      move: ['vmid', 'path', 'destination'],
      copy: ['vmid', 'path', 'destination'],
      delete: ['vmid', 'path', 'confirm'],
    };
    check(
      fields(
        body,
        action !== 'connect' && action !== 'close' ? [...allowed[action], 'elevated'] : allowed[action],
      ),
    );
    if (action === 'close') {
      close(session, links);
      return {};
    }
    if (action === 'targets') return discover(session);
    const id = vmid(body.vmid) ? Number(body.vmid) : body.vmid;
    let target = targets.get(id);
    check(target && (!target.node || hostAllowed(session)), 403, 'SFTP is unavailable for this machine.');
    const elevated = body.elevated === true;
    if (Object.hasOwn(body, 'elevated'))
      check(
        elevated && target.node && !target.container && namedOwner(session),
        403,
        'Administrator files require a named owner.',
      );
    if (target.node && !isRoot(session)) {
      const current = hostFor(session, target.node);
      check(current, 409, 'Connect your own host account in Cluster first.');
      check(
        !Object.hasOwn(body, 'username') && !Object.hasOwn(body, 'password'),
        403,
        'Use your signed-in account.',
      );
      if (target.container || elevated) {
        check(await permitted(session, '/nodes/' + target.node, 'Sys.Console'), 403);
        const ceiling = await limits(session, current);
        if (elevated) check(ceiling?.owner, 403, 'This host has not enabled administrator files.');
        if (target.container) target = bounded(target, ceiling);
        check(
          target,
          403,
          'This container is unavailable to your Atlas sudo helper. Check host access and the installed policy.',
        );
      }
    }
    check(
      !target.readOnly || ['connect', 'list', 'read'].includes(action),
      403,
      'Via host file access is read-only for this container.',
    );
    const connecting = action === 'connect';
    const shared =
      sharedTarget(target, session) && (!connecting || body.password === undefined || target.node === node);
    const record = shared ? hostFor(session, target.node) : null;
    let link = links.get(session);
    check(!link?.busy, 409, 'Another file operation is in progress.');
    if (!connecting && link && !!link.elevated !== elevated)
      check(false, 409, 'Host access mode changed. Reconnect this pane before continuing.');
    if (connecting) {
      if (shared) {
        check(fields(body, ['vmid', 'elevated']));
        check(record, 409, reconnect);
      } else {
        check(
          typeof body.username === 'string' &&
            /^[^\x00-\x20\x7f]{1,128}$/.test(body.username) &&
            typeof body.password === 'string' &&
            body.password.length > 0 &&
            body.password.length <= 4096,
        );
        check(
          !target.container || body.username === 'root',
          403,
          'Container access through the node requires its root account.',
        );
      }
      close(session, links);
      link = {
        client: shared ? record.client : new Client(),
        shared,
        id,
        elevated,
        sudo: !!target.sudo || elevated,
        last: Date.now(),
      };
      links.set(session, link);
      if (!shared) {
        const release = () => {
          if (links.get(session) === link) close(session, links);
        };
        link.client.on('error', release);
        link.client.once('close', release);
      }
    } else {
      check(
        link?.id === id && (link.sftp || link.reader),
        409,
        shared ? (record ? 'Reopen this folder.' : reconnect) : 'Reconnect to the machine.',
      );
      check(validPath(body.path) && (action === 'list' || body.path !== '/'), 400, 'Use a valid absolute path.');
      if (action === 'delete') check(body.confirm === true, 400, 'Confirm file deletion.');
      if (action === 'move' || action === 'copy')
        check(
          validPath(body.destination) && body.destination !== '/',
          400,
          'Use an absolute destination including the new name.',
        );
    }
    link.busy = true;
    link.last = Date.now();
    const active = () => isActive(session) && links.get(session) === link;
    const call = (method, ...args) =>
      new Promise((resolve, reject) => {
        check(active(), 409, 'The SFTP session ended.');
        link.sftp[method](...args, (err, result) => (err ? reject(err) : resolve(result)));
      });

    async function operation() {
      // Claim the slot before waiting for login so closing/reusing an opening
      // console cannot resurrect its pending connection.
      if (connecting && shared)
        check((await record.ready) && active() && hostFor(session, record.node) === record, 409, reconnect);
      const guest = target.container || (!target.node && id);
      if (
        (target.node && !(await permitted(session, '/nodes/' + target.node, 'Sys.Console'))) ||
        (guest && !(await permitted(session, '/vms/' + guest, 'VM.Console')))
      ) {
        if (active()) close(session, links);
        throw new Problem(403, 'Proxmox console permission is required.');
      }
      if (target.container || ((connecting || action === 'delete') && guest)) {
        const guests = await pve('/cluster/resources?type=vm', session);
        const running = target.container
          ? runningContainer(guests, target.node, target.container)
          : guests.some(
              (g) =>
                Number(g.vmid) === id && ['qemu', 'lxc'].includes(g.type) && !g.template && g.status === 'running',
            );
        if (!running) {
          if (active()) close(session, links);
          throw new Problem(409, 'This machine is stopped or no longer available on this node.');
        }
      }
      if (connecting && !shared) {
        check(active(), 409, 'The SFTP session ended.');
        const key = session.username + ':' + (target.node ? 'node:' + target.node : id);
        const limit = attempts.get(key) || { count: 0, until: Date.now() + 60000 };
        check(++limit.count <= 6, 429, 'Too many SFTP attempts. Wait a minute.');
        attempts.set(key, limit);
        const secret = Buffer.from(body.password);
        body.password = '';
        await authenticate(link.client, target, body.username, secret);
        if (attempts.get(key) === limit) limit.count--;
      }
      if (connecting) {
        check(active(), 409, 'The file session ended.');
        link.sftp = await openChannel(session, links, link, target);
      }
      if (target.python) {
        check(active(), 409, 'The SFTP session ended.');
        const result = await readProtected(link.client, target, action, connecting ? '/' : body.path, {
          check,
          Problem,
          validPath,
          command: target.sudo ? sudoCommand('read', target.container) : undefined,
        });
        link.reader = true;
        return result;
      }
      if (connecting) {
        const cwd = await call('realpath', '.');
        check(validPath(cwd), 400, 'Unsupported SSH home path.');
        return { cwd };
      }
      if (action === 'list') return list(call, body.path);
      if (action === 'read') {
        const { data, revision } = await snapshot(call, await entry(call, body.path));
        return { data: data.toString('base64'), revision };
      }
      return change(call, link.sftp, target.container || id, action, body);
    }

    let timer;
    try {
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(
          () => {
            if (active()) close(session, links);
            reject(new Problem(504, 'SFTP operation timed out. Reconnect and check the machine before retrying.'));
          },
          connecting ? 30000 : 60000,
        );
        timer.unref();
      });
      const result = await Promise.race([operation(), timeout]);
      check(active(), 409, 'The SFTP session ended.');
      return result;
    } catch (err) {
      if (connecting && active()) close(session, links);
      if (err instanceof Problem) throw err;
      if (err.code === 2) throw new Problem(404, 'File path not found.');
      if (err.code === 3) throw new Problem(403, 'SSH account lacks permission.');
      if (err.code === 4 && action === 'delete')
        throw new Problem(409, 'Delete failed. Refresh the folder and check permissions.');
      if (err.code === 4 && action === 'move')
        throw new Problem(409, 'Move failed. Check permissions and choose an unused name on the same filesystem.');
      throw new Problem(502, 'SFTP operation failed. Check the machine before retrying.');
    } finally {
      clearTimeout(timer);
      link.busy = false;
      link.last = Date.now();
    }
  }
  function readJSON(record, command, parse = JSON.parse, timeout = 7000, input) {
    return new Promise((resolve) => {
      let stream,
        complete = false;
      function done(result) {
        if (complete) return;
        complete = true;
        clearTimeout(timer);
        stream?.close();
        resolve(result);
      }
      const timer = setTimeout(() => done(null), timeout);
      timer.unref();
      record.client.exec(command, (err, s) => {
        if (err || complete) {
          s?.close();
          done(null);
          return;
        }
        stream = s;
        const buffers = [];
        let size = 0;
        s.stderr.resume();
        s.on('error', () => done(null));
        if (input !== undefined) s.end(input);
        s.on('data', (chunk) => {
          if ((size += chunk.length) > 2097152) return done(null);
          buffers.push(chunk);
        });
        s.on('close', (code) => {
          if (code !== 0 || complete) return done(null);
          try {
            done(parse(Buffer.concat(buffers).toString('utf8')));
          } catch {
            done(null);
          }
        });
      });
    }).catch(() => null);
  }

  // Services and journal reads share the same authenticated, pinned host
  // connection. Only the integer from the configured map enters a command.
  async function containerAccess(session, requestedNode, id) {
    const node = requestedNode;
    if (!Number.isSafeInteger(id)) return null;
    const target = targets.get('lxc:' + id);
    const record = hostFor(session, node);
    if (
      !record ||
      !hostAllowed(session) ||
      !isActive(session) ||
      !target ||
      target.node !== node ||
      target.container !== id ||
      !(await record.ready)
    )
      return null;
    const rights = await Promise.all([
      permitted(session, '/nodes/' + node, 'Sys.Console'),
      permitted(session, '/vms/' + id, 'VM.Console'),
    ]);
    if (!rights.every(Boolean) || !isActive(session) || hostFor(session, record.node) !== record) return null;
    if (isRoot(session)) return { target, record };
    const effective = bounded(target, await limits(session, record));
    return effective ? { target: effective, record } : null;
  }

  function journalRows(output) {
    const rows = [];
    for (const line of output.trim().split('\n').slice(-120)) {
      if (!line.trim()) continue;
      const row = JSON.parse(line);
      if (!/^[0-4]$/.test(String(row?.PRIORITY)) || typeof row?.MESSAGE !== 'string') continue;
      const stamp = Number(row.__REALTIME_TIMESTAMP);
      if (!Number.isSafeInteger(stamp) || stamp < 1) continue;
      const source = [row._SYSTEMD_UNIT, row.SYSLOG_IDENTIFIER, row._COMM].find(
        (value) => typeof value === 'string' && /^[a-zA-Z0-9_.:@+-]{1,256}$/.test(value),
      );
      rows.push({
        time: Math.floor(stamp / 1000000),
        source: source?.slice(0, 80) || 'Container',
        message: row.MESSAGE.slice(0, 2048),
        warning: Number(row.PRIORITY) === 4,
      });
    }
    return rows;
  }

  async function containerErrors(session, requestedNode, id) {
    const access = await containerAccess(session, requestedNode, id);
    if (!access) return null;
    const { target, record } = access;
    const rows = await readJSON(
      record,
      target.sudo
        ? sudoCommand('errors', id)
        : '/usr/bin/timeout -k 1s 5s /usr/bin/nice -n 15 /usr/sbin/pct exec ' +
            target.container +
            ' -- /usr/bin/journalctl -p warning -n 120 --no-pager -o json' +
            ' --output-fields=PRIORITY,_SYSTEMD_UNIT,SYSLOG_IDENTIFIER,_COMM,MESSAGE',
      journalRows,
    );
    return isActive(session) && hostFor(session, record.node) === record ? rows : null;
  }

  async function runningServices(session, requestedNode, id) {
    const access = await containerAccess(session, requestedNode, id);
    if (!access) return null;
    const { target, record } = access;
    const units = await readJSON(
      record,
      target.sudo
        ? sudoCommand('services', id)
        : '/usr/bin/timeout -k 1s 5s /usr/bin/lxc-attach -n ' +
            target.container +
            ' --clear-env -- /usr/bin/systemctl list-units --state=running --type=service --no-pager -o json',
    );
    if (!isActive(session) || hostFor(session, record.node) !== record) return null;
    if (!Array.isArray(units)) return { status: 'unsupported', services: [] };
    const services = units
      .filter((u) => typeof u?.unit === 'string' && u.unit.endsWith('.service') && u.sub === 'running')
      .slice(0, 1024)
      .map((u) => ({
        name: u.unit.slice(0, 256),
        description: typeof u.description === 'string' ? u.description.slice(0, 350) : '',
        state: 'running',
      }));
    return { status: 'ok', services };
  }

  async function inspectionTarget(session, body, record) {
    const node = body.node,
      hostTarget = targets.get('node:' + node);
    const active = () => check(isActive(session) && hostFor(session, record.node) === record, 409, reconnect);
    let target = hostTarget;
    if (body.type === 'lxc') {
      const access = await containerAccess(session, node, body.vmid);
      active();
      check(access?.record === record, 403, 'Host and container console permissions are required.');
      target = access.target;
      const guests = await pve('/cluster/resources?type=vm', session);
      active();
      check(runningContainer(guests, node, body.vmid), 409, 'Choose a running container on this host.');
    } else {
      check(await record.ready, 409, reconnect);
      active();
      check(
        await permitted(session, '/nodes/' + node, 'Sys.Console'),
        403,
        'Host console permission is required.',
      );
      active();
    }
    return { target, active };
  }

  let readingUpdates = false;
  async function packageUpdates(session, body) {
    check(isActive(session), 401, 'Sign in again.');
    check(hostAllowed(session), 403, 'Only a connected host user can check packages.');
    const container = body?.type === 'lxc';
    const keys = container ? ['node', 'type', 'vmid'] : ['node', 'type'];
    check(fields(body, keys) && keys.every((key) => Object.hasOwn(body, key)));
    check(container ? Number.isSafeInteger(body.vmid) && vmid(body.vmid) : body.type === 'node');
    const node = body.node;
    check(
      typeof node === 'string' &&
        targets.has('node:' + node) &&
        (hostFor(session, node) || node === env.FILE_SESSION_NODE),
      403,
      'This host is not configured for package checks.',
    );
    const record = hostFor(session, node);
    check(record, 409, reconnect);
    check(!readingUpdates, 429, 'Another package check is running. Try again when it finishes.');
    readingUpdates = true;
    try {
      const { target, active } = await inspectionTarget(session, body, record);
      active();
      const data = await readJSON(
        record,
        target.sudo ? sudoCommand('updates', target.container) : updateCommand(target),
        JSON.parse,
        12000,
      );
      active();
      return updateReport(data, check);
    } finally {
      readingUpdates = false;
    }
  }

  const readFolder = createFolderReader({ check, Problem });
  let scanning = false;
  async function diskUsage(session, body) {
    check(isActive(session), 401, 'Sign in again.');
    check(hostAllowed(session), 403, 'Only a connected host user can scan folders.');
    const container = body?.type === 'lxc';
    const keys = container ? ['node', 'type', 'vmid', 'path'] : ['node', 'type', 'path'];
    check(fields(body, [...keys, 'watch', 'refresh']) && keys.every((key) => Object.hasOwn(body, key)));
    check(!Object.hasOwn(body, 'watch') || body.watch === true);
    check(!Object.hasOwn(body, 'refresh') || (body.watch && body.refresh === true));
    check(container ? Number.isSafeInteger(body.vmid) && vmid(body.vmid) : body.type === 'node');
    check(validPath(body.path), 400, 'Choose an absolute folder path.');
    check(!/^\/(?:dev|proc|run|sys)(?:\/|$)/.test(body.path), 403, 'Choose a folder outside system mounts.');
    const node = body.node;
    check(
      typeof node === 'string' &&
        targets.has('node:' + node) &&
        (hostFor(session, node) || node === env.FILE_SESSION_NODE),
      403,
      'This host is not configured for disk scans.',
    );
    const record = hostFor(session, node);
    check(record, 409, reconnect);
    // Synchronous clients keep the original single-flight API. The explorer
    // watches one bounded job across several short, re-authorized requests.
    if (!body.watch) {
      check(!scanning, 409, 'A disk scan is already running. Try again when it finishes.');
      scanning = true;
    }
    try {
      const { target, active } = await inspectionTarget(session, body, record);
      active();
      const restricted = target.readOnly;
      const scan = target.sudo
        ? { ...target, scanCommand: sudoCommand(body.watch ? 'scan-watch' : 'scan', target.container) }
        : target;
      const usage = await readFolder(record, scan, body);
      active();
      check(restricted === target.readOnly, 409, 'File permissions changed. Refresh the folder.');
      return usage;
    } finally {
      if (!body.watch) scanning = false;
    }
  }

  // Commands are fixed strings. Neither paths nor arguments from the request
  // are passed to the shell. The results are reduced to drive information by
  // the storage API and never forwarded in full to the browser.
  async function storageFacts(session, requestedNode) {
    const node = requestedNode,
      hostTarget = targets.get('node:' + node);
    const record = hostFor(session, node);
    if (
      !hostTarget ||
      !record ||
      !hostAllowed(session) ||
      !isActive(session) ||
      !(await record.ready) ||
      !(await permitted(session, '/nodes/' + node, 'Sys.Console')) ||
      hostFor(session, record.node) !== record ||
      !isActive(session)
    )
      return null;
    const [blk, lvs] = await Promise.all([
      readJSON(
        record,
        'LC_ALL=C /usr/bin/lsblk -blJ -o KNAME,NAME,PATH,TYPE,PKNAME,SIZE,FSUSED,FSAVAIL,MOUNTPOINT,FSTYPE',
      ),
      readJSON(
        record,
        !isRoot(session) && canSudo(session)
          ? sudoCommand('lvs')
          : 'LC_ALL=C /usr/sbin/lvs --reportformat json --units b --nosuffix -o vg_name,lv_name,lv_size,lv_attr,pool_lv,data_percent,origin',
      ),
    ]);
    if (!isActive(session) || hostFor(session, record.node) !== record) return null;
    return { blocks: blk?.blockdevices || [], volumes: lvs?.report?.[0]?.lv || [] };
  }

  return {
    handle,
    prune,
    signIn,
    storageFacts,
    hostSession,
    configuredNodes: [...targets.values()].filter((t) => t.node && !t.container).map((t) => t.node),
    async runStorageProbe(session, node, command) {
      const record = hostFor(session, node);
      check(
        isActive(session) && isOwner(session) && record && (await record.ready),
        403,
        'Connect this host in Cluster first.',
      );
      check(
        (await permitted(session, '/nodes/' + node, 'Sys.Console')) &&
          isActive(session) &&
          hostFor(session, node) === record,
        403,
      );
      if (isRoot(session)) return readJSON(record, command, JSON.parse, 35000);
      check(
        namedOwner(session) && (await limits(session, record))?.owner,
        403,
        'This node has not enabled administrative volume access.',
      );
      const payload = command.slice(command.lastIndexOf(' ') + 1);
      check(/^[a-zA-Z0-9+/]+=*$/.test(payload) && payload.length < 32768, 400);
      return readJSON(record, sudoCommand('volume'), JSON.parse, 35000, payload + '\n');
    },
    diskUsage,
    runningServices,
    containerErrors,
    packageUpdates,
    hasDirectTarget: (id) => targets.has(Number(id)),
    policyEnabled: policy.enabled,
    access: policy.handle,
    sessionEnabled: !!hostTarget,
    enabled: targets.size > 0,
  };
}
