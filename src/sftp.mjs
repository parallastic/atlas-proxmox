import { createLive } from './live.mjs';
import { createAuthority, isRoot, isOwner } from './authority.mjs';
import { createHostSignIn } from './host-sign-in.mjs';
// The server chooses a pinned endpoint. Guest and node sessions use the SFTP
// subsystem. A node can also run a fixed SFTP server inside an allowed LXC.
import { createFileAccess } from './file-access.mjs';
import { transferDefaults } from './transfers.mjs';
import { fileAttributes } from './file-attributes.mjs';
import { Client } from 'ssh2';
import { SFTP } from 'ssh2/lib/protocol/SFTP.js';
import { readProtected } from './lxc-read-only.mjs';
import { createFolderReader } from './space.mjs';
import { updateCommand, updateReport } from './updates.mjs';
import { packageCommand, parsePackageResult } from './package-runner.mjs';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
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
// Use only unambiguous names in a destructive review. validPath checks the
// byte limit, separators and dot components before these additional checks.
const deleteName = (name) => name.trim() !== '' && !/[\\\x80-\x9f\u2028-\u202e\u2066-\u2069]/u.test(name);
const fileStamp = ({ size, mtime }) => Number.isSafeInteger(size) && size >= 0 && Number.isSafeInteger(mtime);
const keyPrint = (key) => 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
const attributes = (s) => [s.size, s.mtime, s.uid, s.gid, s.mode].join(':');
const revision = (path, s, data) =>
  createHash('sha256')
    .update(JSON.stringify([path, attributes(s)]))
    .update(data)
    .digest('hex');

function loadTargets(env, serviceIds) {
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
            ? ['host', 'port', 'hostKey', 'containers', 'pythonReadOnly', 'serviceReadOnly', 'writableProtected']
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
        const { containers = [], pythonReadOnly: extra = [], serviceReadOnly = [] } = item;
        if (![containers, extra, serviceReadOnly].every(Array.isArray)) throw new Error();
        // A file-only exception applies exclusively to the explicit node
        // bridge. Direct SFTP and every other PROTECTED_IDS guard stay intact.
        const writes = item.writableProtected ?? [];
        if (
          !Array.isArray(writes) ||
          writes.some((cid) => !blocked.has(cid) || !containers.includes(cid) || extra.includes(cid))
        )
          throw new Error();
        const target = { host, port, hostKey, node, containers: [...containers, ...extra, ...serviceReadOnly] };
        targets.set(id, target);
        for (const cid of target.containers) {
          if (!Number.isSafeInteger(cid) || !vmid(cid) || targets.has('lxc:' + cid)) throw new Error();
          const python = extra.includes(cid);
          if (python && (!blocked.has(cid) || Object.hasOwn(file, String(cid)))) throw new Error();
          const service = serviceReadOnly.includes(cid);
          if (service && (!serviceIds.includes(cid) || Object.hasOwn(file, String(cid)))) throw new Error();
          targets.set('lxc:' + cid, {
            ...target,
            container: cid,
            protected: blocked.has(cid),
            readOnly: service || (blocked.has(cid) && !writes.includes(cid)),
            serviceReadOnly: service,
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
      'shell',
      'login',
      'files',
      'files-ro',
      'host-files',
      'services',
      'ports',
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
  transferLimits = transferDefaults(env),
}) {
  const sample = createLive();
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
          shells: v.shells === true,
          logins: v.logins === true,
          ports: v.ports === true,
          write: new Set(v.write),
          readOnly: new Set(v.readOnly),
          python: new Set(v.pythonReadOnly),
        };
      });
    const result = await record.capabilities;
    if (!result) record.capabilities = null;
    return isActive(session) && hostFor(session, record.node) === record ? result : null;
  }
  function bounded(session, target, policy) {
    const id = target.container;
    if (!policy || (target.python ? !policy.python.has(id) : !policy.write.has(id) && !policy.readOnly.has(id)))
      return null;
    // A legacy helper can advertise the service LXC even to operators.
    // Require both the Atlas and Unix owner grants on this specific target.
    if (!authority.canTarget(session, id) || (!policy.owner && authority.serviceIds.includes(id))) return null;
    return {
      ...target,
      readOnly: target.readOnly || !policy.write.has(id),
      fileOverride: target.fileOverride && policy.write.has(id),
      sudo: true,
    };
  }

  const targets = loadTargets(env, authority.serviceIds);
  const node = env.FILE_SESSION_NODE;
  const hostTarget = node && targets.get('node:' + node);
  if (
    node &&
    (!hostTarget || hostTarget.host.toLowerCase() !== new URL(base).hostname.replace(/^\[|\]$/g, '').toLowerCase())
  )
    throw Error('FILE_SESSION_NODE must be a pinned node on the Proxmox API host.');
  const signIns = createHostSignIn({ env, base, targets, check });
  function automaticNodes(session) {
    if (!isActive(session) || !hostAllowed(session)) return [];
    return [...(hostTarget ? [node] : []), ...signIns.nodes(session.username)];
  }
  // Each completed Atlas login owns a transport per connected host. Only a file channel is
  // replaced when changing folders, opening a different machine or going idle.
  const hosts = new Map();
  const shells = new Set();
  const hostFor = (session, name) => hosts.get(session)?.get(name);
  const sharedTarget = (target, session) =>
    !!target.node && (!!hostFor(session, target.node) || automaticNodes(session).includes(target.node));
  const reconnect = 'Host file access ended. Reconnect to the node in Host access.';
  // Codes are explicitly public. Never forward library or remote SSH errors.
  const connectionError = (publicCode, message, status = 409) =>
    Object.assign(new Problem(status, message), { publicCode });
  const hostRequired = () => connectionError('SFTP_HOST_REQUIRED', reconnect);
  const interrupted = (status = 409) => connectionError('SFTP_INTERRUPTED',
    'The file session ended during the operation. Reconnect and check the folder before retrying.', status);
  // Fixed slots keep open channels bounded per login. Keep the legacy console
  // slot for older clients. Every slot shares the host transport and write locks.
  const channels = new Map([
    ['main', new Map()],
    ['console', new Map()],
  ]);
  for (let i = 0; i < 6; i++) channels.set('console-' + i, new Map());
  // The original explorer uses main. Extra panes are independent of the
  // paired console channels and allocate a connection only when opened.
  for (let i = 1; i < 12; i++) channels.set('explorer-' + i, new Map());
  const policy = createFileAccess({ env, targets, permitted, check, isActive, pve, channels, close });
  const attempts = new Map();
  const writes = new Set();
  const conflict = () => new Problem(409, 'The file changed or already exists. Reload before saving.');

  function close(session, links) {
    const link = links.get(session);
    links.delete(session);
    if (!link) return;
    const destroy = () => (link.shared ? link.sftp?.destroy() : link.client.destroy());
    if (link.upload || link.staging) return discard(link).then(destroy);
    destroy();
  }
  function dropHost(session, record) {
    if (hostFor(session, record.node) !== record) return;
    hosts.get(session).delete(record.node);
    if (!hosts.get(session).size) hosts.delete(session);
    const closing = [];
    for (const links of channels.values())
      if (links.get(session)?.shared && links.get(session).client === record.client)
        closing.push(close(session, links));
    if (closing.length) Promise.allSettled(closing).then(() => record.client.destroy());
    else record.client.destroy();
  }
  function prune() {
    const now = Date.now();
    for (const entry of shells)
      if (!entry.authorized()) {
        shells.delete(entry);
        entry.channel.close();
      }
    for (const [session, records] of hosts)
      if (!isActive(session)) for (const record of records.values()) dropHost(session, record);
    for (const links of channels.values())
      for (const [session, link] of links)
        if (!isActive(session) || now - link.last >= IDLE || link.upload?.expires <= now) close(session, links);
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

  const failures = new WeakMap();
  // Only the configured API host and this PAM user's individually approved
  // node identities can participate. Inventory can veto, never add, a target.
  async function signIn(session, password) {
    if (!password || typeof password !== 'string' || password.startsWith('PVE:')) return false;
    const names = automaticNodes(session);
    if (!names.length) return false;
    const inventory = names.some(name => name !== node)
      ? Promise.resolve().then(() => pve('/cluster/resources', session)).catch(() => null)
      : null;
    // Reserve each pending transport before any await. Opening Files or
    // Updates immediately after login joins the existing connection attempt.
    const pending = names.map(name =>
      connectNode(session, password, targets.get('node:' + name), name === node ? null : inventory));
    password = undefined;
    return (await Promise.all(pending)).some(Boolean);
  }

  async function hostSignIn(session, body) {
    check(isActive(session) && hostAllowed(session) && signIns.enabled, 403,
      'Personal node sign-in is unavailable for this account or installation.');
    check(fields(body, ['node', 'enabled']) && typeof body.node === 'string' && typeof body.enabled === 'boolean');
    const target = targets.get('node:' + body.node);
    check(target && target.node === body.node && !target.container, 403, 'Set up this host first.');
    check(body.node !== node, 403, 'Use the host setup guide to change automatic sign-in for the API host.');
    if (body.enabled) {
      // Require proof on this user's shared node session. A file-only login,
      // even as another user on the same host, never grants this permission.
      const connected = await hostSession(session, { node: body.node });
      const record = hostFor(session, body.node);
      check(connected.connected && record?.username === session.username.slice(0, -4), 403,
        'Connect to this node with your own PAM account first.');
    }
    check(isActive(session) && hostAllowed(session), 403, 'Host access changed. Sign in again.');
    signIns.set(session.username, body.node, body.enabled);
    failures.get(session)?.delete(body.node);
    return { automaticNodes: automaticNodes(session) };
  }

  function onlineNode(list, name) {
    check(Array.isArray(list), 502, 'Proxmox did not return a node inventory. Refresh and try again.');
    const nodes = list.filter(n => n?.type === 'node' && n.node === name);
    check(nodes.length === 1, 409, 'Proxmox could not identify this node. Refresh Overview and check node access.');
    check(nodes[0].status === 'online', 409, 'This node is offline. Reconnect when it is online.');
  }
  function hostAttempt(session, name) {
    const key = session.username + ':node:' + name;
    prune();
    const limit = attempts.get(key) || { count: 0, until: Date.now() + 60000 };
    check(++limit.count <= 6, 429, 'Too many attempts. Wait a minute.');
    attempts.set(key, limit);
    return limit;
  }
  async function hostSession(session, body) {
    check(isActive(session) && hostAllowed(session), 403, 'Host access is disabled for this account.');
    check(fields(body, ['node', 'password']) && typeof body.node === 'string');
    const target = targets.get('node:' + body.node);
    if (!target || target.node !== body.node)
      throw connectionError('HOST_NOT_MAPPED', 'Set up this node in Host access before connecting.', 403);
    // Use the same inventory as Overview. A running guest on this host must
    // never be mistaken for an online node. Check the ACL in parallel.
    const [list, allowed] = await Promise.all([
      pve('/cluster/resources', session),
      permitted(session, '/nodes/' + body.node, 'Sys.Console'),
    ]);
    check(isActive(session), 401, 'Session expired. Sign in again.');
    onlineNode(list, body.node);
    check(allowed, 403, 'Proxmox requires Sys.Console on this node. Check the node permissions.');
    if (body.password === undefined) {
      const record = hostFor(session, body.node);
      const ready = await record?.ready;
      check(isActive(session), 401, 'Session expired. Sign in again.');
      const connected = !!ready && record === hostFor(session, body.node);
      const failure = !connected && failures.get(session)?.get(body.node);
      return failure ? { connected, failure } : { connected };
    }
    check(typeof body.password === 'string' && body.password.length > 0 && body.password.length <= 4096);
    const limit = hostAttempt(session, body.node);
    const pending = connectNode(session, body.password, target);
    const record = hostFor(session, body.node);
    body.password = '';
    check(
      (await pending) && isActive(session) && record === hostFor(session, body.node),
      403,
      record?.failure || 'Could not connect. Check the node password and pinned host identity.',
    );
    limit.count--;
    return { connected: true };
  }
  async function connectNode(session, password, hostTarget, inventory = null) {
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
        if (inventory) onlineNode(await inventory, node);
        check(await permitted(session, '/nodes/' + node, 'Sys.Console'), 403,
          'Proxmox requires Sys.Console on this node.');
        check(isActive(session) && hostAllowed(session) && hostFor(session, node) === record, 403);
        if (inventory) check(signIns.nodes(session.username).includes(node), 403, 'Node sign-in changed.');
        const limit = inventory && hostAttempt(session, node);
        const username = session.username.slice(0, -4);
        await authenticate(client, hostTarget, username, secret, true);
        if (limit) limit.count--;
        if (isActive(session) && hostFor(session, node) === record) {
          failures.get(session)?.delete(node);
          record.username = username;
          return true;
        }
      } catch (error) {
        // The rest of Atlas must remain available if the node cannot open files.
        // Never surface raw SSH errors or connection parameters.
        if (error instanceof Problem) record.failure = error.message;
        if (inventory && isActive(session) && !hostFor(session, node)?.username) {
          if (!failures.has(session)) failures.set(session, new Map());
          failures.get(session).set(node, record.failure || 'Automatic sign-in failed. Check this node’s host access.');
        }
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

  async function list(call, path, forDelete = false) {
    const checkCount = count => {
      const cap = transferLimits.listingMaxEntries;
      if (cap && count > cap)
        throw new Problem(413, 'This directory exceeds ' + cap.toLocaleString('en-US') + ' entries. Open a subfolder directly.');
    };
    const cwd = await call('realpath', path);
    check(validPath(cwd), 400, 'Unsupported directory name.');
    let before;
    const seen = forDelete ? new Set() : null;
    if (forDelete) {
      check(cwd === path, 409, 'The folder changed or is a link. Refresh before deleting.');
      before = await call('lstat', path);
      check(before.isDirectory(), 400, 'Only folders can be reviewed for deletion.');
    }
    const handle = await call('opendir', cwd);
    const entries = [];
    let incomplete = false;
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
        for (const { filename: name, attrs, longname } of page) {
          if (name === '.' || name === '..') continue;
          if (!name || name.includes('/') || !validPath((cwd === '/' ? '/' : cwd + '/') + name)) {
            incomplete = true;
            continue;
          }
          checkCount(entries.length + 1);
          const type = attrs.isDirectory() ? 'dir' : attrs.isFile() ? 'file' : 'other';
          if (forDelete) {
            check(
              deleteName(name) && !seen.has(name) && (type === 'dir' || (type === 'file' && fileStamp(attrs))),
              409,
              'Cannot delete a folder containing links, special items or ambiguous entries.',
            );
            seen.add(name);
          }
          entries.push({
            name,
            type,
            size: attrs.size ?? null,
            mtime: attrs.mtime ?? null,
            ...fileAttributes(attrs, longname),
          });
        }
      }
    } finally {
      await call('close', handle);
    }
    if (forDelete) {
      check(!incomplete, 409, 'Cannot delete a folder with an incomplete listing.');
      check(
        (await call('realpath', path)) === path && attributes(await call('lstat', path)) === attributes(before),
        409,
        'The folder changed during review. Refresh before deleting.',
      );
    }
    checkCount(entries.length);
    return incomplete ? { cwd, entries, incomplete } : { cwd, entries };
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

  async function stage(call, link, id, path, { bytes, expected = null, source }) {
    const edit = expected !== null;
    const size = source ? source.attrs.size : bytes.length;
    checkLimit(size);
    const temp = posix.join(posix.dirname(path), '.atlas-' + randomBytes(16).toString('hex') + '.tmp');
    const release = reserve(id, temp);
    try {
      let previous;
      if (edit) {
        check(
          link.sftp._extensions?.['posix-rename@openssh.com'] === '1',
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
      const job = { h, temp, release };
      link.staging = job;
      let written;
      try {
        if (source) {
          // Keep just one page in memory, even for multi-gigabyte copies.
          for (let offset = 0; offset < size; offset += pageSize) {
            checkLimit(size);
            const page = await block(call, source.h, offset, Math.min(pageSize, size - offset));
            await writeBlock(call, h, page, offset);
          }
          written = await call('fstat', h);
        } else if (size) await call('write', h, bytes, 0, size, 0);
        if (edit) {
          const s = await call('fstat', h);
          if (previous.uid !== s.uid || previous.gid !== s.gid)
            await call('fchown', h, previous.uid, previous.gid);
          await call('fchmod', h, previous.mode & 0o777);
        }
      } finally {
        await call('close', h);
        job.h = null;
      }
      const staged = await call('lstat', temp);
      check(
        staged.isFile() &&
          staged.size === size &&
          (!source || attributes(staged) === attributes(written)) &&
          (edit
            ? staged.uid === previous.uid && staged.gid === previous.gid && staged.mode === previous.mode
            : (staged.mode & 0o077) === 0),
        409,
        'Could not verify staged file size and permissions.',
      );
      if (edit) {
        if ((await snapshot(call, path, true)).revision !== expected) throw conflict();
        checkLimit(size);
        await call('ext_openssh_rename', temp, path);
      } else {
        if (source) {
          const original = attributes(source.attrs);
          if (attributes(await call('fstat', source.h)) !== original ||
              attributes(await call('lstat', source.path)) !== original) throw conflict();
          check((await entry(call, path)) === path, 409, 'The destination changed. Reopen this folder.');
          await unused(call, path);
        }
        // SFTP v3 RENAME fails if another file has appeared at the destination.
        checkLimit(size);
        await call('rename', temp, path);
      }
      delete link.staging;
      if (!source) return { revision: revision(path, staged, bytes) };
    } finally {
      if (link.staging) await discard(link);
      else release();
    }
  }

  async function change(call, link, id, action, body) {
    const path = await entry(call, body.path);
    if (action === 'mkdir' || (action === 'write' && body.revision === null))
      check(path === body.path, 409, 'The destination changed. Reopen this folder.');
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
        const folder = body.kind === 'dir';
        check(folder ? attrs.isDirectory() : attrs.isFile(), 400, 'The item is not the expected file or folder.');
        if (body.expected)
          check(
            attrs.size === body.expected.size && attrs.mtime === body.expected.mtime,
            409,
            'The file changed. Refresh before deleting.',
          );
        check((await call('realpath', path)) === path, 409, 'The path changed. Refresh before deleting.');
        // RMDIR fails if any unreviewed child has appeared. Never enumerate
        // or delete additional entries as part of this request.
        await call(folder ? 'rmdir' : 'unlink', path);
      } else if (action === 'move') {
        const attrs = await call('lstat', path);
        check(attrs.isFile() || attrs.isDirectory(), 400, 'Only regular files and folders can be moved.');
        await unused(call, destination);
        // Use standard SFTP v3 RENAME. POSIX rename can replace a destination.
        // Never fall back to copy-and-delete on a cross-filesystem failure.
        await call('rename', path, destination);
      } else if (action === 'copy') {
        await openedFile(call, path, (h, attrs, before) => {
          if (attributes(before) !== attributes(attrs)) throw conflict();
          return stage(call, link, id, destination, { source: { h, attrs, path } });
        });
      } else {
        const { data, revision: expected } = body;
        check(expected === null || (typeof expected === 'string' && /^[0-9a-f]{64}$/.test(expected)));
        check(typeof data === 'string');
        check(data.length <= Math.ceil(MAX_BYTES / 3) * 4, 413, 'Files must be at most 8 MiB.');
        const bytes = Buffer.from(data, 'base64');
        check(bytes.length <= MAX_BYTES, 413, 'Files must be at most 8 MiB.');
        check(bytes.toString('base64') === data, 400, 'Invalid file content.');
        return await stage(call, link, id, path, { bytes, expected });
      }
      return { ok: true };
    } finally {
      release();
    }
  }

  // Many small files in one directory share a single permission check.
  // Validate the entire request first. Each create still reserves its own
  // canonical path, stages an exclusive file and checks the active session.
  async function createFilesInFolder(call, link, id, { path, files }) {
    check(Array.isArray(files) && files.length > 0 && files.length <= 64);
    const seen = new Set();
    let total = 0;
    const planned = files.map(file => {
      check(fields(file, ['name', 'data']));
      const { name, data } = file;
      check(typeof name === 'string' && name.length && !name.includes('/') && !seen.has(name));
      seen.add(name);
      const dest = (path === '/' ? '/' : path + '/') + name;
      check(validPath(dest) && Buffer.byteLength(name) <= 255);
      check(typeof data === 'string' && data.length <= 87384);
      const bytes = Buffer.from(data, 'base64');
      check(bytes.toString('base64') === data);
      total += bytes.length;
      checkLimit(bytes.length);
      check(bytes.length <= 65536 && total <= 1024 ** 2, 413, 'File batch too large.');
      return { path: dest, data, revision: null };
    });
    for (const item of planned) await change(call, link, id, 'write', item);
    return { created: planned.length };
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
  async function discover(session, scopedNode) {
    if (!targets.size) return { ids: [] };
    const guests = await pve('/cluster/resources?type=vm', session);
    const ids = scopedNode ? [] : guests
      .filter(
        (g) =>
          ['qemu', 'lxc'].includes(g.type) &&
          !g.template &&
          targets.has(Number(g.vmid)) &&
          authority.canTarget(session, g.vmid),
      )
      .map((g) => Number(g.vmid));
    const hosts = [];
    if (hostAllowed(session)) {
      for (const target of targets.values()) {
        if (!target.node || target.container || (scopedNode && target.node !== scopedNode)) continue;
        const { node } = target;
        if (!(await permitted(session, '/nodes/' + node, 'Sys.Console'))) continue;
        const record = hostFor(session, node);
        if (!isRoot(session) && !record) continue;
        const ceiling = await limits(session, record);
        const mapped = (cid) =>
          isRoot(session) ? targets.get('lxc:' + cid) : bounded(session, targets.get('lxc:' + cid), ceiling);
        const running = target.containers.filter((cid) => mapped(cid) && runningContainer(guests, node, cid));
        const containers = [];
        for (let i = 0; i < running.length; i += 4) {
          const batch = running.slice(i, i + 4);
          const allowed = await Promise.all(batch.map((cid) => permitted(session, '/vms/' + cid, 'VM.Console')));
          containers.push(...batch.filter((_, index) => allowed[index]));
        }
        const writableProtected = containers.filter((cid) => mapped(cid).fileOverride);
        const pythonReadOnly = containers.filter((cid) => mapped(cid).python);
        const helperReadOnly = containers.filter((cid) => ceiling?.readOnly.has(cid));
        hosts.push({
          node,
          ...(scopedNode ? { running: guests.filter(g =>
            g.node === node && g.type === 'lxc' && !g.template && g.status === 'running').length } : {}),
          ...(namedOwner(session) ? { elevatedAvailable: ceiling?.owner === true } : {}),
          ...(sharedTarget(target, session) ? { session: true } : {}),
          containers,
          readOnly: containers.filter((cid) => mapped(cid).readOnly),
          ...(writableProtected.length ? { writableProtected } : {}),
          ...(pythonReadOnly.length ? { pythonReadOnly } : {}),
          ...(helperReadOnly.length ? { helperReadOnly } : {}),
        });
      }
    }
    return hosts.length ? { ids, hosts } : { ids };
  }

  // A user-initiated access check reads the existing session only. Never
  // authenticate, open a file channel or enter a container to build a card.
  async function nodeAccess(session, node) {
    const state = await hostSession(session, { node });
    if (!state.connected) return state;
    const current = hostFor(session, node);
    const result = await discover(session, node);
    check(isActive(session), 401);
    check(current && current === hostFor(session, node), 409, reconnect);
    const host = result.hosts?.find(h => h.node === node);
    check(host, 403, 'Check the Sys.Console permission on this node.');
    return {
      connected: true,
      running: host.running,
      files: host.containers.length,
      readOnly: host.readOnly.length,
      services: host.containers.filter(id => !targets.get('lxc:' + id).serviceReadOnly).length,
    };
  }

  // Below ssh2's conservative 31,952-byte non-OpenSSH packet ceiling.
  const packetSize = 30 * 1024;
  const pageSize = 256 * 1024;
  const chunkSize = 4 * 1024 * 1024;
  function checkLimit(size) {
    const cap = transferLimits.uploadMaxBytes;
    check(cap === 0 || size <= cap, 413, 'File exceeds the configured transfer size limit.');
  }

  // Several small requests in flight hide round-trip latency without queuing a whole file.
  async function block(call, h, start, length) {
    const buffer = Buffer.alloc(length);
    const parts = [];
    async function read(offset, end) {
      while (offset < end) {
        const n = await call('read', h, buffer, offset, end - offset, start + offset);
        if (!n) throw conflict();
        offset += n;
      }
    }
    for (let i = 0; i < length; i += packetSize) parts.push(read(i, Math.min(length, i + packetSize)));
    await Promise.all(parts);
    return buffer;
  }
  async function writeBlock(call, h, buffer, offset) {
    const work = [];
    for (let i = 0; i < buffer.length; i += packetSize)
      work.push(call('write', h, buffer, i, Math.min(packetSize, buffer.length - i), offset + i));
    await Promise.all(work);
  }
  async function openedFile(call, path, use) {
    const before = await call('lstat', path);
    check(before.isFile(), 400, 'Only regular files are supported.');
    const h = await call('open', path, 'r');
    try {
      const attrs = await call('fstat', h);
      check(attrs.isFile() && Number.isSafeInteger(attrs.size) && attrs.size >= 0, 409, 'Unknown file size.');
      // Active logs may grow between lstat and open.
      if (attrs.mode !== before.mode || attrs.uid !== before.uid || attrs.gid !== before.gid) throw conflict();
      return await use(h, attrs, before);
    } finally {
      await call('close', h);
    }
  }
  async function preview(call, body) {
    const path = await entry(call, body.path);
    const offset = body.offset;
    check(offset === undefined || offset === 'tail' || (Number.isSafeInteger(offset) && offset >= 0));
    return openedFile(call, path, async (h, attrs) => {
      const { size } = attrs;
      if (offset === undefined && size <= 1024 * 1024) {
        const data = Buffer.alloc(size);
        for (let i = 0; i < size; i += pageSize)
          (await block(call, h, i, Math.min(pageSize, size - i))).copy(data, i);
        if (attributes(await call('fstat', h)) !== attributes(attrs)) throw conflict();
        return { data: data.toString('base64'), revision: revision(path, attrs, data) };
      }
      const start = offset === 'tail' ? Math.max(0, size - pageSize) : (offset ?? 0);
      check(start < size || start === 0, 409, 'File shrank or rotated. Return to Start or Tail.');
      // Up to three extra bytes complete a UTF-8 sequence split by a page boundary.
      const data = await block(call, h, start, Math.min(pageSize + 3, size - start));
      return { data: data.toString('base64'), offset: start, size, pageSize };
    });
  }

  // A capability stays on the original session and pane. It has no authority
  // outside that channel. Each request still checks Proxmox and local policy.
  function ticket(session, kind, token) {
    check(isActive(session), 401, 'Sign in again.');
    for (const links of channels.values()) {
      const link = links.get(session);
      const job = link?.[kind];
      if (job && job.token === token && job.expires > Date.now()) return { link, job };
    }
    throw new Problem(409, 'This transfer expired. Start it again.');
  }
  async function download(session, path, res, headers) {
    const { link, job } = ticket(session, 'download', path.split('/').at(-1));
    delete link.download;
    return handle(session, '/api/sftp/download', job.body, { link, res, headers });
  }
  async function stream(call, path, { res, headers }, active) {
    return openedFile(call, path, async (h, { size }) => {
      const name = encodeURIComponent(posix.basename(path)).replace(
        /['()*]/g,
        (c) => '%' + c.charCodeAt(0).toString(16),
      );
      const abort = new AbortController();
      res.once('close', () => abort.abort());
      res.writeHead(200, {
        ...headers,
        'Cache-Control': 'private, no-store',
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': "attachment; filename*=UTF-8''" + name,
        'Content-Length': size,
        'X-Content-Type-Options': 'nosniff',
        'X-Accel-Buffering': 'no',
      });
      for (let off = 0; off < size; off += pageSize) {
        check(!res.destroyed, 409, 'Download cancelled.');
        const data = await block(call, h, off, Math.min(pageSize, size - off));
        check(active() && !res.destroyed, 409, 'Download cancelled.');
        if (!res.write(data)) await once(res, 'drain', { signal: abort.signal });
      }
      res.end();
    });
  }

  // Cleanup also runs when the link has just been revoked. Its only possible
  // operations are closing our own handle and removing our private staging file.
  function discard(link) {
    const job = link.upload || link.staging;
    if (!job) return;
    delete link.upload;
    delete link.staging;
    job.release();
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, 2500);
      timer.unref();
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      try {
        if (job.h) link.sftp.close(job.h, () => {});
        link.sftp.unlink(job.temp, done);
      } catch {
        done();
      }
    });
  }
  async function begin(call, link, id, body, pane, active) {
    const { size } = body;
    check(Number.isSafeInteger(size) && size > 0, 413, 'Choose a valid upload size.');
    checkLimit(size);
    const path = await entry(call, body.path);
    check(path === body.path, 409, 'The destination changed. Reopen this folder.');
    const temp = posix.join(posix.dirname(path), '.atlas-' + randomBytes(16).toString('hex') + '.tmp');
    const release = reserve(id, path, temp);
    const token = randomBytes(24).toString('hex');
    try {
      await unused(call, path);
      const h = await call('open', temp, 'wx', 0o600);
      link.upload = {
        token,
        h,
        release,
        temp,
        size,
        received: 0,
        expires: Date.now() + IDLE,
        body: { pane, vmid: body.vmid, path, ...(body.elevated ? { elevated: true } : {}) },
      };
      check(active(), 409, 'The SFTP session ended.');
      return { token, chunkSize };
    } catch (err) {
      if (link.upload) await discard(link);
      else release();
      throw err;
    }
  }
  async function chunk(session, path, req) {
    const [, , , token, offset] = path.split('/');
    const { link, job } = ticket(session, 'upload', token);
    return handle(session, '/api/sftp/chunk', { ...job.body, token }, { link, req, offset: Number(offset) });
  }
  async function uploadPart(call, link, job, { req, offset }) {
    check(req.headers['content-type'] === 'application/octet-stream', 415, 'Expected a binary file chunk.');
    const size = Math.min(chunkSize, job.size - job.received);
    check(offset === job.received && size > 0, 409, 'Unexpected upload offset.');
    const declared = req.headers['content-length'];
    check(declared === undefined || Number(declared) === size, 400, 'Unexpected upload chunk length.');
    try {
      // Coalesce incoming network fragments into bounded SFTP batches.
      checkLimit(job.size);
      let batch = Buffer.allocUnsafe(Math.min(pageSize, size));
      let sent = 0,
        filled = 0;
      for await (const part of req.iterator({ destroyOnReturn: false })) {
        check(sent + filled + part.length <= size, 413, 'Upload chunk too large.');
        let from = 0;
        while (from < part.length) {
          const n = part.copy(batch, filled, from);
          filled += n;
          from += n;
          if (filled === batch.length) {
            await writeBlock(call, job.h, batch, offset + sent);
            sent += filled;
            filled = 0;
            if (size - sent < batch.length) batch = batch.subarray(0, size - sent);
          }
        }
      }
      check(sent === size && link.upload === job, 409, 'Upload interrupted.');
      job.received += sent;
      job.expires = Date.now() + IDLE;
      return { received: job.received };
    } catch (err) {
      await discard(link);
      throw err;
    }
  }
  async function finish(call, link, job) {
    check(job.received === job.size, 409, 'The upload is incomplete.');
    const { path } = job.body;
    try {
      const before = await call('fstat', job.h);
      await call('close', job.h);
      job.h = null;
      const staged = await call('lstat', job.temp);
      check(
        staged.isFile() &&
          staged.size === job.size &&
          !(staged.mode & 0o077) &&
          attributes(staged) === attributes(before),
        409,
        'Cannot verify uploaded file.',
      );
      check((await entry(call, path)) === path, 409, 'The destination changed.');
      await unused(call, path);
      checkLimit(job.size);
      await call('rename', job.temp, path);
      delete link.upload;
      job.release();
      return { ok: true };
    } catch (err) {
      await discard(link);
      throw err;
    }
  }

  async function handle(session, path, body, io) {
    const { pane = 'main', ...parameters } = body;
    const links = channels.get(pane);
    check(links);
    body = parameters;
    check(isActive(session), 401, 'Sign in again.');
    prune();
    const action =
      /^\/api\/sftp\/(targets|connect|list|read|write|create-files|mkdir|move|copy|delete|close|preview|download|begin|chunk|finish|cancel)$/.exec(
        path,
      )?.[1];
    check(action, 404, 'Unknown file operation.');
    const allowed = {
      targets: [],
      close: [],
      connect: ['vmid', 'username', 'password', 'elevated'],
      list: ['vmid', 'path', 'forDelete'],
      read: ['vmid', 'path'],
      preview: ['vmid', 'path', 'offset'],
      download: ['vmid', 'path'],
      begin: ['vmid', 'path', 'size'],
      chunk: ['vmid', 'path', 'token'],
      finish: ['vmid', 'path', 'token'],
      cancel: ['vmid', 'path', 'token'],
      write: ['vmid', 'path', 'data', 'revision'],
      'create-files': ['vmid', 'path', 'files'],
      mkdir: ['vmid', 'path'],
      move: ['vmid', 'path', 'destination'],
      copy: ['vmid', 'path', 'destination'],
      delete: ['vmid', 'path', 'confirm', 'kind', 'expected'],
    };
    check(
      fields(
        body,
        action !== 'connect' && action !== 'close' ? [...allowed[action], 'elevated'] : allowed[action],
      ),
    );
    if (Object.hasOwn(body, 'forDelete')) check(body.forDelete === true);
    if (action === 'chunk') check(io?.req);
    if (action === 'close') {
      await close(session, links);
      return {};
    }
    if (action === 'targets') return discover(session);
    const id = vmid(body.vmid) ? Number(body.vmid) : body.vmid;
    let target = targets.get(id);
    check(target && (!target.node || hostAllowed(session)), 403, 'SFTP is unavailable for this machine.');
    if (target.container || !target.node) authority.requireTarget(session, target.container || id);
    const elevated = body.elevated === true;
    if (Object.hasOwn(body, 'elevated'))
      check(
        elevated && target.node && !target.container && namedOwner(session),
        403,
        'Administrator files require a named owner.',
      );
    if (target.node && !isRoot(session)) {
      const current = hostFor(session, target.node);
      if (!current) throw hostRequired();
      check(
        !Object.hasOwn(body, 'username') && !Object.hasOwn(body, 'password'),
        403,
        'Use your signed-in account.',
      );
      if (target.container || elevated) {
        check(await permitted(session, '/nodes/' + target.node, 'Sys.Console'), 403);
        const ceiling = await limits(session, current);
        if (elevated) check(ceiling?.owner, 403, 'This host has not enabled administrator files.');
        if (target.container) target = bounded(session, target, ceiling);
        check(
          target,
          403,
          'This container is unavailable to your Atlas sudo helper. Check host access and the installed policy.',
        );
      }
    }
    if (target.python) check(['connect', 'list', 'read'].includes(action), 403, 'Use the restricted file reader.');
    check(
      !target.readOnly || (!body.forDelete && ['connect', 'list', 'read', 'preview', 'download'].includes(action)),
      403,
      'Via host file access is read-only for this container.',
    );
    const connecting = action === 'connect';
    const shared =
      sharedTarget(target, session) && (!connecting || body.password === undefined || automaticNodes(session).includes(target.node));
    const record = shared ? hostFor(session, target.node) : null;
    let link = links.get(session);
    check(!link?.busy, 409, 'Another file operation is in progress.');
    if (io) check(link && link === io.link, 409, 'File pane changed.');
    if (['chunk', 'finish', 'cancel'].includes(action))
      check(
        link?.upload && link.upload.token === body.token && link.upload.body.path === body.path,
        409,
        'Unknown upload.',
      );
    else check(!link?.upload || connecting, 409, 'Finish the upload or reconnect to this folder.');
    if (!connecting && link && !!link.elevated !== elevated)
      throw connectionError('SFTP_PANE_CHANGED', 'Host access mode changed. Reconnect this pane before continuing.');
    if (connecting) {
      if (shared) {
        check(fields(body, ['vmid', 'elevated']));
        if (!record) throw hostRequired();
      } else {
        if (target.node && body.username === undefined && body.password === undefined) throw hostRequired();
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
      // Only signal a closed pane before any file operation has started.
      // Never let a stale tab automatically replace a different active target.
      if (!link) {
        if (shared && !record) throw hostRequired();
        throw connectionError('SFTP_PANE_CLOSED', shared ? 'Reopen this folder.' : 'Reconnect to the machine.');
      }
      // Another tab can occupy this slot with a different target. Keep its
      // connection intact until the user explicitly reopens this pane.
      if (link.id !== id || !(link.sftp || link.reader))
        throw connectionError('SFTP_PANE_CHANGED', 'File pane changed. Reconnect to the machine.');
      check(validPath(body.path) && (action === 'list' || action === 'create-files' || body.path !== '/'), 400, 'Use a valid absolute path.');
      if (action === 'delete' || body.forDelete)
        check(
          !/^\/(?:[A-Za-z]:)?$/.test(body.path) && body.path.slice(1).split('/').every(deleteName),
          400,
          'Choose an unambiguous file or folder path below the root.',
        );
      if (action === 'delete') {
        check(body.confirm === true, 400, 'Confirm deletion.');
        if (Object.hasOwn(body, 'kind')) check(body.kind === 'dir');
        if (Object.hasOwn(body, 'expected'))
          check(!body.kind && fields(body.expected, ['size', 'mtime']) && fileStamp(body.expected));
      }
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
    const requireActive = () => {
      check(isActive(session), 409, 'The SFTP session ended.');
      if (links.get(session) !== link) throw interrupted();
    };
    const call = (method, ...args) =>
      new Promise((resolve, reject) => {
        requireActive();
        if (io?.res || action === 'copy') {
          timer.refresh();
          link.last = Date.now();
        }
        link.sftp[method](...args, (err, result) => (err ? reject(err) : resolve(result)));
      });

    async function operation() {
      // Claim the slot before waiting for login so closing/reusing an opening
      // console cannot resurrect its pending connection.
      if (connecting && shared) {
        if (!(await record.ready) || hostFor(session, record.node) !== record) throw hostRequired();
        requireActive();
      }
      const guest = target.container || (!target.node && id);
      if (
        (target.node && !(await permitted(session, '/nodes/' + target.node, 'Sys.Console'))) ||
        (guest && !(await permitted(session, '/vms/' + guest, 'VM.Console')))
      ) {
        if (active()) close(session, links);
        throw new Problem(403, 'Proxmox console permission is required.');
      }
      if (target.container || ((connecting || action === 'delete' || body.forDelete) && guest)) {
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
        requireActive();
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
        requireActive();
        link.sftp = await openChannel(session, links, link, target);
      }
      if (target.python) {
        requireActive();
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
      if (action === 'list') {
        if (!body.forDelete) return list(call, body.path);
        const release = reserve(target.container || id, body.path);
        try {
          return await list(call, body.path, true);
        } finally {
          release();
        }
      }
      if (action === 'create-files') return createFilesInFolder(call, link, target.container || id, body);
      if (action === 'preview') return preview(call, body);
      if (action === 'download') {
        const file = await entry(call, body.path);
        if (io?.res) return stream(call, file, io, active);
        await openedFile(call, file, () => {});
        const token = randomBytes(24).toString('hex');
        link.download = { token, body: { ...body, pane, path: file }, expires: Date.now() + 60000 };
        return { token };
      }
      if (action === 'begin') return begin(call, link, target.container || id, body, pane, active);
      if (action === 'chunk') return uploadPart(call, link, link.upload, io);
      if (action === 'finish') return finish(call, link, link.upload);
      if (action === 'cancel') {
        await discard(link);
        return { ok: true };
      }
      if (action === 'read') {
        const { data, revision } = await snapshot(call, await entry(call, body.path));
        return { data: data.toString('base64'), revision };
      }
      return change(call, link, target.container || id, action, body);
    }

    let timer;
    try {
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(
          () => {
            if (active()) close(session, links);
            reject(connectionError('SFTP_INTERRUPTED',
              'SFTP operation timed out. Reconnect and check the machine before retrying.', 504));
          },
          connecting ? 30000 : io?.req ? 90000 : 60000,
        );
        timer.unref();
      });
      const result = await Promise.race([operation(), timeout]);
      requireActive();
      return result;
    } catch (err) {
      if (connecting && active()) close(session, links);
      if (err instanceof Problem) throw err;
      // SSH_FX_NO_CONNECTION / SSH_FX_CONNECTION_LOST may precede close.
      if (!connecting && isActive(session) &&
          (links.get(session) !== link || err.code === 6 || err.code === 7)) {
        if (active()) close(session, links);
        throw interrupted(502);
      }
      if (err.code === 2) throw new Problem(404, 'File path not found.');
      if (err.code === 3) {
        // Paths stay in the local UI and out of the audit stream.
        if (action === 'list') throw new Problem(403, 'The filesystem denied access to this folder.');
        throw new Problem(403, 'SSH account lacks permission.');
      }
      if (err.code === 4 && action === 'delete' && body.kind === 'dir')
        throw new Problem(409, 'Folder may not be empty. Refresh and check permissions.');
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

  // A serviceReadOnly entry authorizes only the SFTP reader. Keep it out of
  // all other container commands, including login shells on protected IDs.
  async function inspectContainerAccess(session, node, id) {
    if (!isActive(session) || !hostAllowed(session))
      return { reason: 'Sign in with an account approved for host access.' };
    if (!Number.isSafeInteger(id) || !authority.canTarget(session, id))
      return { reason: 'Owner access is required for this container.' };
    const target = targets.get('lxc:' + id);
    if (target?.serviceReadOnly)
      return { reason: 'This Atlas container only permits read-only file access. Service checks are disabled.' };
    if (!target || target.node !== node || target.container !== id)
      return { reason: 'Include this LXC in the file map for its current node in Host access.', access: 'setup' };
    const record = hostFor(session, node);
    const disconnected = { reason: 'Connect to this node in Host access, then refresh.', access: 'connect' };
    if (!record || !(await record.ready)) return disconnected;
    const [hostRight, guestRight] = await Promise.all([
      permitted(session, '/nodes/' + node, 'Sys.Console'),
      permitted(session, '/vms/' + id, 'VM.Console'),
    ]);
    if (!hostRight) return { reason: 'Proxmox requires Sys.Console on this node. Check the node permissions.' };
    if (!guestRight) return { reason: 'Proxmox requires VM.Console on this LXC. Check the container permissions.' };
    if (!isActive(session) || hostFor(session, node) !== record) return disconnected;
    if (isRoot(session)) return { target, record };
    if (!canSudo(session)) return { reason: 'This account needs Atlas sudo access for container checks.' };
    const ceiling = await limits(session, record);
    if (!isActive(session) || hostFor(session, node) !== record) return disconnected;
    if (!ceiling) return { reason: 'Check that the Atlas sudo helper is installed and enabled for this account on the node.' };
    const effective = bounded(session, target, ceiling);
    return effective ? { target: effective, record } :
      { reason: 'The Atlas sudo helper on the node does not allow this account to inspect this LXC.' };
  }
  async function containerAccess(session, node, id) {
    const access = await inspectContainerAccess(session, node, id);
    return access.target ? access : null;
  }

  // Independent terminals use one PTY per channel on the signed-in user's
  // pinned host connection. A protected file exception never grants a shell.
  async function extraShell(session, node, id, dryRun = false) {
    const owner = () => isRoot(session) || namedOwner(session);
    check(typeof node === 'string' && Number.isSafeInteger(id) && vmid(id) && typeof dryRun === 'boolean');
    check(isActive(session) && owner(), 403, 'An Atlas owner with host access is required.');
    check(hostFor(session, node), 409, 'Connect to this host in Cluster before opening an independent shell.');
    const access = await containerAccess(session, node, id);
    check(access, 403, 'Check the LXC mapping, host access, Sys.Console and VM.Console permissions.');
    const { target, record } = access;
    // Never elevate a protected LXC through a file permission override.
    // Its independent PTY starts the container's own login program.
    const loginOnly = target.protected && env.ENABLE_EXTRA_SHELLS === '1';
    const authorized = () => {
      const mapped = targets.get('lxc:' + id);
      return (
        isActive(session) &&
        owner() &&
        hostFor(session, node) === record &&
        mapped?.node === node &&
        (loginOnly
          ? mapped.protected
          : !mapped.protected && !target.readOnly && !mapped.readOnly && !mapped.python && !mapped.fileOverride)
      );
    };
    check(authorized(), 403, 'Independent shells require a writable, unprotected LXC.');
    if (!isRoot(session)) {
      const status = await limits(session, record);
      check(
        status?.owner && (loginOnly || status.write.has(id)),
        403,
        'This host has not enabled owner access to this LXC.',
      );
      check(
        loginOnly ? status.logins : status.shells,
        403,
        'Update the Atlas host helper and sign in again to open independent terminals.',
      );
    }
    const guests = await pve('/cluster/resources?type=vm', session);
    check(
      runningContainer(guests, node, id),
      409,
      'This LXC is stopped or no longer running on the selected node.',
    );
    check(authorized(), 403, 'Host or LXC access changed. Reconnect to this host.');
    if (dryRun) return true;
    const command = !isRoot(session)
      ? sudoCommand(loginOnly ? 'login' : 'shell', id)
      : loginOnly
        ? '/usr/bin/lxc-attach -n ' + id + ' --clear-env -- /usr/bin/script -qec /bin/login /dev/null'
        : '/usr/sbin/pct enter ' + id;
    return new Promise((resolve, reject) => {
      let expired = false;
      const timer = setTimeout(() => {
        expired = true;
        reject(new Problem(504, 'Opening the independent shell timed out.'));
      }, 12000);
      timer.unref();
      record.client.exec(command, { pty: { term: 'xterm-256color', cols: 100, rows: 30 } }, (err, channel) => {
        clearTimeout(timer);
        if (err) return reject(new Problem(502, 'The host could not open an interactive shell.'));
        if (expired || !authorized()) {
          channel.close();
          return reject(new Problem(403, 'Host or LXC access changed.'));
        }
        const entry = { channel, authorized };
        shells.add(entry);
        channel.once('close', () => shells.delete(entry));
        resolve(channel);
      });
    });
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
    const access = await inspectContainerAccess(session, requestedNode, id);
    if (!access.target) return { status: 'unavailable', services: [], ...access };
    const { target, record } = access;
    const units = await readJSON(
      record,
      target.sudo
        ? sudoCommand('services', id)
        : '/usr/bin/timeout -k 1s 5s /usr/bin/lxc-attach -n ' +
            target.container +
            ' --clear-env -- /usr/bin/systemctl list-units --state=running --type=service --no-pager -o json',
    );
    if (!isActive(session) || hostFor(session, record.node) !== record)
      return { status: 'unavailable', services: [], access: 'connect', reason: 'The host connection ended. Reconnect and refresh.' };
    if (!Array.isArray(units))
      return { status: 'unsupported', services: [], reason: 'Could not list services. Check that this LXC runs systemd and systemctl responds.' };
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

  // ss -H -lntup runs inside the selected LXC. Keep only the local endpoint
  // and the short process name, never peer addresses, PIDs or raw output.
  function portRows(output) {
    const seen = new Map();
    for (const line of output.split('\n')) {
      const [protocol, state, , , endpoint, , users] = line.trim().split(/\s+/, 7);
      if (!(protocol === 'tcp' && state === 'LISTEN') && !(protocol === 'udp' && state === 'UNCONN')) continue;
      const fields = /^(\S{1,96}):(\d{1,5})$/.exec(endpoint);
      if (!fields) continue;
      const address = fields[1].replace(/%[\w.:-]+(?=\]?$)/, '').replace(/^\[(.*)\]$/, '$1');
      const port = Number(fields[2]);
      if ((!isIP(address) && address !== '*') || !port || port > 65535) continue;
      const process = /^users:\(\("([\w.@:+-]{1,48})",pid=\d+/.exec(users)?.[1] || '';
      const key = protocol + '/' + address + '/' + port;
      if (!seen.get(key)?.process) seen.set(key, { protocol, address, port, process });
      if (seen.size === 1024) break;
    }
    if (!seen.size && output.trim()) return null;
    return [...seen.values()].sort((a, b) => a.port - b.port || a.protocol.localeCompare(b.protocol));
  }

  async function runningPorts(session, node, id) {
    const unavailable = { status: 'unavailable', ports: [] };
    const unsupported = { status: 'unsupported', ports: [] };
    const allowed = () =>
      isActive(session) && (isRoot(session) || namedOwner(session)) && authority.canTarget(session, id);
    if (!allowed()) return unavailable;
    const access = await containerAccess(session, node, id);
    if (!access) return unavailable;
    const { target, record } = access;
    if (target.sudo) {
      const policy = await limits(session, record);
      if (!policy?.owner) return unavailable;
      if (!policy.ports) return unsupported;
    }
    const current = () => allowed() && hostFor(session, node) === record;
    if (!current()) return unavailable;
    const ports = await readJSON(
      record,
      target.sudo
        ? sudoCommand('ports', id)
        : '/usr/bin/timeout -k 1s 5s /usr/bin/nice -n 15 /usr/bin/lxc-attach -n ' +
            target.container +
            ' --clear-env -- /usr/bin/ss -H -lntup',
      portRows,
    );
    if (!current()) return unavailable;
    return ports ? { status: 'ok', ports } : unsupported;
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
        (hostFor(session, node) || automaticNodes(session).includes(node)),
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

  // Package installs require an already authenticated, pinned host session.
  // A file-only grant or the read-only sudo probe cannot authorize a write.
  function packageBlockReason(session, target) {
    if (!isRoot(session) || !isActive(session)) return 'Sign in as root@pam to update packages.';
    if (env.ENABLE_PACKAGE_UPDATES === '0') return 'Package updates are disabled in Atlas.';
    if (env.ENABLE_CONSOLE === '0' || !authority.shell) return 'Enable consoles and Host Shell to update packages.';
    const { type, node, vmid: id } = target || {};
    if (type !== 'node' && type !== 'lxc') return 'Only Proxmox hosts and Linux containers are supported.';
    if (typeof node !== 'string' || !targets.has('node:' + node)) return 'Set up host access on this node first.';
    if (type === 'lxc') {
      if (!Number.isSafeInteger(id) || !vmid(id)) return 'Invalid LXC ID.';
      if (authority.serviceIds.includes(id)) return 'This LXC runs Atlas. Update it separately.';
      const mapped = targets.get('lxc:' + id);
      if (mapped?.node !== node) return 'Add this LXC to the host access map on its current node.';
      if (mapped.protected || mapped.fileOverride) return 'This LXC is protected. File access cannot override this restriction.';
      if (mapped.readOnly || mapped.python || mapped.serviceReadOnly) return 'This LXC has read-only access.';
    } else if (id !== undefined || target.name !== node) return 'The selected host changed. Review the machines again.';
    if (hostFor(session, node)?.username !== 'root') return 'Connect to this node as root in Host access.';
    return '';
  }

  async function packageStep(session, target, options) {
    const reason = packageBlockReason(session, target);
    check(!reason, 403, reason);
    check(fields(options, ['action', 'mode', 'id']));
    const { action, mode, id } = options;
    check(['start', 'status'].includes(action) && ['refresh', 'upgrade', 'security'].includes(mode) &&
      typeof id === 'string' && /^[a-f0-9]{32}$/.test(id));
    const { node, vmid: cid, name } = target;
    const record = hostFor(session, node);
    const current = () => hostFor(session, node) === record && !packageBlockReason(session, target);
    check(await permitted(session, '/nodes/' + node, 'Sys.Console'), 403, 'Host console permission is required.');
    if (cid !== undefined)
      check(await permitted(session, '/vms/' + cid, 'VM.Console'), 403, 'Container console permission is required.');
    const inventory = await pve('/cluster/resources', session);
    const hosts = inventory.filter(g => g.node === node && g.type === 'node');
    check(hosts.length === 1 && hosts[0].status === 'online',
      409, 'This host is offline or its inventory changed.');
    if (cid !== undefined) {
      const guests = inventory.filter(g => ['lxc', 'qemu'].includes(g.type) && Number(g.vmid) === cid);
      const [guest] = guests;
      check(
        guests.length === 1 && guest.type === 'lxc' && guest.node === node && (guest.name ?? '') === name &&
          !guest.template && guest.status === 'running' && (action !== 'start' || !guest.lock),
        409, 'This LXC moved, changed, stopped or is locked. Review the machines again.',
      );
    }
    // Do not yield between rechecking the mapping/transport and issuing the
    // command. If SSH drops after dispatch, the detached job may still run.
    check(current(), 409, 'Host access changed. Reconnect and review the machines again.');
    const result = await readJSON(record, packageCommand({ vmid: cid, id, mode, action }), parsePackageResult, 15000);
    if (result && current()) return result;
    return {
      state: 'unknown',
      message: 'Could not verify the package job. Check this machine before retrying. The update may still be running.',
    };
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
        (hostFor(session, node) || automaticNodes(session).includes(node)),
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
    chunk,
    download,
    extraShell,
    prune,
    signIn,
    automaticNodes,
    hostSignIn,
    get hostSignInEnabled() { return signIns.enabled; },
    storageFacts,
    hostSession,
    nodeAccess,
    // The username is set only after SSH authentication succeeds.
    connections(session) {
      if (!isActive(session) || !hostAllowed(session)) return [];
      return Array.from(hosts.get(session)?.values() || [], r => ({ node: r.node, connected: !!r.username }));
    },
    configuredNodes: [...targets.values()].filter((t) => t.node && !t.container).map((t) => t.node),
    // Only enrich records already returned under this user's Proxmox ticket.
    // No automatic sign-in, elevation, or calls into individual containers.
    async liveMetrics(session, rows, requested) {
      if (!requested || !isActive(session) || !(isRoot(session) || namedOwner(session))) return rows;
      const enriched = new Map();
      const records = hosts.get(session);
      if (!records) return rows;
      await Promise.all(
        [...records].map(async ([node, record]) => {
          if (requested !== node && requested !== '*') return;
          const visible = rows.filter(
            (r) =>
              r.node === node && (r.type === 'node' || (r.type === 'lxc' && authority.canTarget(session, r.vmid))),
          );
          if (!visible.length || !(await record.ready)) return;
          if (hostFor(session, node) !== record || !isActive(session)) return;
          const recent = await sample(record, visible, (command, parse) => readJSON(record, command, parse, 1200));
          if (hostFor(session, node) !== record || !isActive(session)) return;
          visible.forEach((r, j) => {
            if (recent[j]?.live) enriched.set(r, recent[j]);
          });
        }),
      );
      return rows.map((row) => enriched.get(row) || row);
    },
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
    runningPorts,
    containerErrors,
    packageUpdates,
    packageBlockReason,
    packageBinding(node) {
      const endpoint = targets.get('node:' + node);
      return endpoint && [endpoint.host, endpoint.port, endpoint.hostKey];
    },
    packageStep,
    hasDirectTarget: (id) => targets.has(Number(id)),
    policyEnabled: policy.enabled,
    get policyRevision() { return policy.enabled ? policy.revision : undefined; },
    access: policy.handle,
    sessionEnabled: !!hostTarget || signIns.enabled,
    enabled: targets.size > 0,
  };
}
