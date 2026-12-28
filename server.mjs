import { createAlerts } from './src/alerts.mjs';
import { createLimit } from './src/login-limit.mjs';
import { createAudit } from './src/audit.mjs';
import { controlPower, createMachineDeletion } from './src/power.mjs';
import { createAddresses } from './src/addresses.mjs';
import { createInfrastructure } from './src/infrastructure.mjs';
import { createIdle, hasOwnerRights } from './src/idle.mjs';
import { isRoot, isOwner, canUseHost, createAuthority } from './src/authority.mjs';
import { createDiskGrowth } from './src/disk-growth.mjs';
import { createOperations } from './src/operations.mjs';
import { createRecovery } from './src/recovery.mjs';
import { readAtlasRelease, requestAtlasReleaseCheck } from './src/release.mjs';
import { createHealth } from './src/health.mjs';
import { createPackageBatch, packageBatchReason } from './src/package-batch.mjs';
import { createMediaLibrary } from './src/media.mjs';
import { createProvision } from './src/provision.mjs';
import { createMachineSettings, readStartup } from './src/machine.mjs';
import { createStorage } from './src/storage.mjs';
// Atlas never has its own Proxmox account. Every request uses the signed-in user's ticket.
import { createConsole } from './src/console.mjs';
import { createVmFiles } from './src/vm-files.mjs';
import { createTerminal } from './src/terminal.mjs';
import { createTransferLimits, createTransfers } from './src/transfers.mjs';
import { createFiles } from './src/sftp.mjs';
import { management } from './src/manage.mjs';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { request } from 'node:https';
import { pathToFileURL } from 'node:url';

const audit = createAudit();
const atlasVersion = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
if (!/^\d+\.\d+\.\d+$/.test(atlasVersion)) throw Error('Invalid Atlas package version.');
const assetRoot = '/assets/' + atlasVersion + '/';
const loginAssets = '/assets/login/';
const assets = new Map([
  ['index.html', 'text/html; charset=utf-8'],
  ...[
    'dock.css',
    'console-tree.css',
    'services.css',
    'editor.css',
    'folders.css',
    'health.css',
    'infrastructure.css',
    'operations.css',
    'recovery.css',
    'file-permissions.css',
    'preferences.css',
    'motion.css',
    'explorers.css',
    'overview-nodes.css',
    'viewport.css',
    'updates.css',
    'workspace.css',
    'machine.css',
    'provision.css',
    'context.css',
    'storage.css',
    'dialogs.css',
    'consoles.css',
    'uploads.css',
    'tools.css',
    'management.css',
  ].map((name) => [name, 'text/css; charset=utf-8']),
  ['styles.css', 'text/css; charset=utf-8'],
  ['logo.svg', 'image/svg+xml'],
  ...[
    'page-help.js',
    'app.js',
    'page-refresh.js',
    'overview-nodes.js',
    'cluster.js',
    'provision.js',
    'addresses.js',
    'ipv4.js',
    'motion.js',
    'nav.js',
    'react.js',
    'react-ui.js',
    'explorers.js',
    'explorer-picker.js',
    'viewport.js',
    'updates-ui.js',
    'package-batch.js',
    'workspace.js', 'restart.js', 'code-editor.js', 'code-syntax.js',
    'dock.js',
    'console-tree.js',
    'access.js',
    'activity.js',
    'host-access.js',
    'dialogs.js',
    'services.js',
    'health.js',
    'infrastructure.js',
    'operations.js',
    'disk-growth.js',
    'recovery.js',
    'release.js',
    'file-permissions.js',
    'preferences.js',
    'personal-settings.js',
    'panels.js',
    'machine.js',
    'context.js',
    'storage.js',
    'icons.js',

    'rack.js',
    'consoles.js',
    'console-tools.js',
    'disc.js',
    'archive.js',
    'archive-limits.js',
    'packing.js',
    'tar.js',
    'explorer.js',
    'file-tree.js',
    'local-folders.js',
    'uploads.js',
    'tools.js',
    'management.js',
  ].map((name) => [name, 'text/javascript; charset=utf-8']),
]);
const terminalAssets = new Map([
  ['/terminal/xterm.mjs', ['@xterm/xterm/lib/xterm.mjs', 'text/javascript']],
  ['/terminal/fit.mjs', ['@xterm/addon-fit/lib/addon-fit.mjs', 'text/javascript']],
  ['/terminal/search.mjs', ['@xterm/addon-search/lib/addon-search.mjs', 'text/javascript']],
  ['/terminal/xterm.css', ['@xterm/xterm/css/xterm.css', 'text/css']],
  [
    '/terminal/mono.woff2',
    ['@fontsource/jetbrains-mono/files/jetbrains-mono-latin-400-normal.woff2', 'font/woff2'],
  ],
  [
    '/terminal/mono-bold.woff2',
    ['@fontsource/jetbrains-mono/files/jetbrains-mono-latin-600-normal.woff2', 'font/woff2'],
  ],
  ...['@fontsource/jetbrains-mono', '@xterm/addon-fit', '@xterm/addon-search', '@xterm/xterm'].map((pkg) => [
    '/terminal/' + pkg.split('/')[1] + '.txt',
    [pkg + '/LICENSE', 'text/plain'],
  ]),
]);
const headers = {
  'Cache-Control': 'private, no-store',
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};
class Problem extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
function check(condition, status = 400, message = 'Invalid request.') {
  if (!condition) throw new Problem(status, message);
}
function only(object, allowed) {
  check(Object.keys(object).every((key) => allowed.includes(key)));
}
function origin(value, local = false) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Missing or invalid origin. Check PUBLIC_ORIGIN, PVE_URL and NATIVE_URL.');
  }
  const dev = local && url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if ((!dev && url.protocol !== 'https:') || url.username || url.password || url.href !== url.origin + '/') {
    throw new Error('Use HTTPS origins without credentials, paths, queries or fragments.');
  }
  return url.origin;
}

function validId(id) {
  return (typeof id === 'string' || typeof id === 'number') && /^[1-9]\d{2,8}$/.test(id);
}
function guestPath({ node, type, vmid }, allowNode = false) {
  check(typeof node === 'string' && /^[\w][\w.-]{0,252}$/.test(node) && !node.includes('..'));
  if (allowNode && type === 'node') {
    check(vmid === undefined);
    return '/nodes/' + node;
  }
  check(['qemu', 'lxc'].includes(type) && validId(vmid));
  return '/nodes/' + node + '/' + type + '/' + vmid;
}
async function jsonBody(req, limit = 8192) {
  check(/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || ''), 415, 'Send a JSON object.');
  const parts = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    check(length <= limit, 413, 'Request too large.');
    parts.push(chunk);
  }
  let result;
  try {
    result = JSON.parse(Buffer.concat(parts).toString());
  } catch {
    throw new Problem(400, 'Invalid JSON.');
  }
  check(result && typeof result === 'object' && !Array.isArray(result));
  audit.fields(req, result);
  return result;
}

// Never forward arbitrary headers, URLs, redirects, response headers or upstream error bodies.
function client(base, ca) {
  return async function pve(path, session, form, method = form ? 'POST' : 'GET', withChanges = false) {
    const body =
      form &&
      new URLSearchParams(
        Object.entries(form).flatMap(([name, val]) =>
          (Array.isArray(val) ? val : [val]).map((item) => [name, item]),
        ),
      ).toString();
    const fields = { Accept: 'application/json' };
    if (session) fields.Cookie = 'PVEAuthCookie=' + session.ticket;
    if (form) {
      fields['Content-Type'] = 'application/x-www-form-urlencoded';
      fields['Content-Length'] = Buffer.byteLength(body);
      if (session) fields.CSRFPreventionToken = session.csrf;
    }
    try {
      const response = await new Promise((resolve, reject) => {
        const r = request(
          base + '/api2/json' + path,
          {
            ca,
            rejectUnauthorized: true,
            minVersion: 'TLSv1.2',
            signal: AbortSignal.timeout(15000),
            headers: fields,
            method,
          },
          resolve,
        );
        r.on('error', reject);
        r.end(body);
      });
      const code = response.statusCode;
      if (code !== 200) {
        response.resume();
        if (code === 401)
          throw new Problem(
            401,
            session
              ? 'Session expired. Sign in again.'
              : 'Sign-in failed. Check your account, password and verification code.',
          );
        if (code === 403) throw new Problem(403, 'Proxmox denied access.');
        if (code === 404) throw new Problem(404, 'Proxmox could not find this resource.');
        if (code === 429) throw new Problem(429, 'Too many requests. Try again shortly.');
        if (code === 400) throw new Problem(400, 'Proxmox rejected the request.');
        throw new Error();
      }
      const chunks = [];
      let size = 0;
      for await (const part of response) {
        size += part.length;
        if (size > 16 * 1024 * 1024) throw new Error();
        chunks.push(part);
      }
      const parsed = JSON.parse(Buffer.concat(chunks).toString());
      if (!Object.hasOwn(parsed, 'data')) throw new Error();
      const { data } = parsed;
      if (data == null && method === 'GET') throw new Error();
      if (withChanges)
        return { links: data, changes: typeof parsed.changes === 'string' ? parsed.changes : null };
      return data;
    } catch (err) {
      if (err instanceof Problem) throw err;
      if (session && form)
        throw new Problem(502, 'Operation not confirmed. Check Proxmox tasks before retrying.');
      if (session && form === undefined && err.name !== 'AbortError' && !err.code)
        throw new Problem(502, 'Proxmox could not return the requested data.');
      throw new Problem(
        err.name === 'AbortError' ? 504 : 502,
        'Cannot reach Proxmox. Check the server address and TLS trust.',
      );
    }
  };
}

export function createAtlas(env = process.env) {
  const base = origin(env.PVE_URL);
  const app = origin(env.PUBLIC_ORIGIN, true);
  const secure = app.startsWith('https:');
  const config = {
    atlas: true,
    persistWorkspace: env.PERSIST_WORKSPACE !== '0',
    nativeUrl: origin(env.NATIVE_URL || base),
    powerEnabled: env.ENABLE_POWER === '1',
    nodeRestartEnabled: env.ENABLE_POWER === '1' && env.ENABLE_NODE_RESTART === '1',
    protectedIds: env.PROTECTED_IDS?.trim()
      ? env.PROTECTED_IDS.split(',').map((s) => {
          if (!validId(s.trim()))
            throw new Error('PROTECTED_IDS must be comma-separated numeric machine IDs.');
          return Number(s);
        })
      : [],
  };
  const ca = env.PVE_CA_FILE ? readFileSync(env.PVE_CA_FILE) : undefined;
  const pve = client(base, ca);
  const sessions = new Map();
  const throttle = createLimit(env.ATLAS_LOCAL_PROXY === '1', env.ATLAS_TRUSTED_PROXY_IP);
  const cookie = secure ? '__Host-atlas' : 'atlas-dev';

  const getId = (req) =>
    req.headers.cookie
      ?.split(/;\s*/)
      .find((p) => p.startsWith(cookie + '='))
      ?.slice(cookie.length + 1);
  const idle = createIdle({ sessions, check, pve, sweep: () => sweep() });
  const { isActive } = idle;
  const getSession = (req) => {
    const s = sessions.get(getId(req));
    return isActive(s) ? s : null;
  };
  const hash = (data) => createHash('sha256').update(data).digest('hex');
  const authority = createAuthority(env, check, (modified) => {
    for (const [key, s] of sessions) if (modified(s.username)) idle.remove(key);
    sweep();
  });
  Object.defineProperty(config, 'nodeShellEnabled', { enumerable: true, get: () => authority.shell });
  const options = {
    authority,
    transferLimits: createTransferLimits({ env, check, isActive }),
    revokeSessions(username, keepSession) {
      for (const [key, s] of sessions) if (s.username === username && s !== keepSession) idle.remove(key);
      sweep();
    },
    base,
    ca,
    app,
    env,
    pve,
    check,
    Problem,
    only,
    config,
    isActive,
    getSession,
    guestPath,
    hash,
  };
  const consoles = createConsole({ ...options, protectedIds: [] });
  const files = createFiles(options);
  const alerts = createAlerts(env);
  const packageBatch = createPackageBatch({ ...options, files, audit: {
    packageResult(session, item, mode) {
      audit.packageResult(session, item, mode);
      alerts.packages(item);
    },
  } });
  const terminals = createTerminal({ ...options, files });
  const infrastructure = createInfrastructure(options);
  const addresses = createAddresses(options);
  const vmFiles = createVmFiles(options);
  const machineSettings = createMachineSettings(options);
  const deleteMachine = createMachineDeletion(options);
  const provision = createProvision(options);
  const media = createMediaLibrary(options);
  const storage = createStorage({ ...options, files });
  const recovery = createRecovery(options);
  const diskGrowth = createDiskGrowth(options);
  const operations = createOperations({ ...options, files });
  const health = createHealth({ ...options, files });
  // Only active requests use slots. There is no background service discovery.
  const scans = new WeakMap();
  async function getServices(session, body, ports = false) {
    if (ports) check(isOwner(session), 403, 'Atlas owner access required.');
    check(canUseHost(session), 403, 'Host access is required to view container services.');
    only(body, ['node', 'vmid']);
    authority.requireTarget(session, body.vmid);
    const path = guestPath({ ...body, type: 'lxc' });
    const count = scans.get(session) || 0;
    check(count < 4, 429, 'Service checks are busy. Try again soon.');
    scans.set(session, count + 1);
    try {
      const [cfg, live] = await Promise.all([
        pve(path + '/config', session),
        pve(path + '/status/current', session),
      ]).catch(error => {
        if (error.status === 403)
          throw new Problem(403, 'Check Proxmox VM.Audit access to this container’s configuration and status.');
        if (error.status === 404)
          throw new Problem(404, 'Proxmox could not find this LXC on this node. Refresh Overview to check its location.');
        throw error;
      });
      check(isActive(session), 401);
      if (ports) {
        check(live.status === 'running' && !Number(cfg.template), 409, 'Choose a running container.');
        const result = await files.runningPorts(session, body.node, Number(body.vmid));
        check(isActive(session), 401);
        return result || { status: 'unavailable', ports: [] };
      }
      const boot = readStartup(cfg.startup);
      const services = Number(cfg.template)
        ? { status: 'unavailable', services: [], reason: 'Templates do not run services.' }
        : live.status === 'stopped'
          ? { status: 'stopped', services: [] }
          : live.status === 'running'
            ? await files.runningServices(session, body.node, Number(body.vmid))
            : { status: 'unavailable', services: [], reason: 'Wait for the container to be running, then refresh.' };
      check(isActive(session), 401);
      return {
        onboot: [true, 1, '1'].includes(cfg.onboot),
        order: boot?.startupOrder ?? null,
        up: boot?.startupDelay ?? null,
        down: boot?.shutdownTimeout ?? null,
        ...services,
      };
    } finally {
      scans.set(session, scans.get(session) - 1);
    }
  }
  const transfers = createTransfers(options);
  const manage = management(options);
  Object.assign(config, {
    consoleEnabled: env.ENABLE_CONSOLE !== '0',
    consoleBlockedIds: [],
    snapshotEnabled: env.ENABLE_SNAPSHOT === '1',
    independentShellEnabled: env.ENABLE_EXTRA_SHELLS === '1' && files.sessionEnabled,
    networkAdminEnabled: env.ENABLE_NETWORK_ADMIN === '1',
    firewallAdminEnabled: env.ENABLE_FIREWALL_ADMIN === '1',
    serviceAdminEnabled: env.ENABLE_SERVICE_ADMIN === '1',
    userAdminEnabled: env.ENABLE_USER_ADMIN === '1',
    profileEnabled: env.ENABLE_PROFILE === '1',
    notesEnabled: env.ENABLE_NOTES === '1',
    agentFilesEnabled: env.ENABLE_AGENT_FILES === '1',
    mediaDeleteEnabled: env.ENABLE_MEDIA_DELETE === '1',
    machineCreateEnabled: env.ENABLE_MACHINE_CREATE === '1',
    machineSettingsEnabled: env.ENABLE_MACHINE_SETTINGS === '1',
    vmExplorerEnabled: env.ENABLE_VM_EXPLORER === '1',
    sftpEnabled: files.enabled,
    backupEnabled: env.ENABLE_BACKUP === '1',
    rollbackEnabled: env.ENABLE_ROLLBACK === '1' && env.ENABLE_SNAPSHOT === '1' && config.powerEnabled,
    growEnabled: env.ENABLE_STORAGE_GROW === '1',
    configuredNodes: files.configuredNodes,
    filePermissionsEnabled: files.policyEnabled,
    fileSessionEnabled: files.sessionEnabled,
    uploadEnabled: transfers.enabled,
    discsEnabled: transfers.enabled && env.ENABLE_FILE_DISCS === '1',
  });
  const sweep = () => {
    consoles.prune();
    terminals.prune();
    Promise.resolve(files.prune()).catch(() => {});
    transfers.prune().catch(() => {});
  };

  async function api(req, res, path, params) {
    const method = req.method;
    check(['GET', 'POST'].includes(method), 405, 'Method not allowed.');
    check(!req.headers.origin || req.headers.origin === app, 403, 'Origin mismatch.');
    check(!['cross-site', 'same-site'].includes(req.headers['sec-fetch-site']), 403, 'Origin mismatch.');
    if (method === 'POST') check(req.headers.origin === app, 403, 'Origin mismatch.');
    const query = Object.fromEntries(params);
    check(Object.keys(query).length === params.size);
    if (!['/api/history', '/api/status', '/api/upload/status', '/api/upload/chunk'].includes(path))
      only(query, []);
    const route = method + ' ' + path;
    const id = getId(req);
    const session = sessions.get(id);
    // A browser shares its cookie across tabs. A control opened before an
    // account switch must never act under the new user's permissions.
    const expected = req.headers['x-atlas-account'];
    if (expected !== undefined && session) {
      check(
        expected === encodeURIComponent(session.username),
        401,
        'Account changed in another tab. Reload to continue.',
      );
    }
    if (route === 'GET /api/config') {
      const viewer = getSession(req);
      if (!viewer) return { atlas: true, fileSessionEnabled: config.fileSessionEnabled };
      const batchReason = packageBatchReason(viewer, config, env);
      return {
        ...config,
        ...options.transferLimits.view(viewer),
        atlasVersion,
        packageBatchEnabled: !batchReason,
        packageBatchReason: batchReason,
        consoleBlockedIds: isOwner(viewer)
          ? config.consoleBlockedIds
          : [...config.consoleBlockedIds, ...authority.serviceIds],
        protectedIds: isOwner(viewer)
          ? config.protectedIds
          : [...new Set([...config.protectedIds, ...authority.serviceIds])],
        independentShellEnabled: config.independentShellEnabled && isOwner(viewer),
        hostAccess: canUseHost(viewer),
        ...(canUseHost(viewer) ? {
          filePolicyRevision: files.policyRevision,
          hostSignInEnabled: files.hostSignInEnabled,
          primarySignInNode: env.FILE_SESSION_NODE || '',
          automaticNodes: files.automaticNodes(viewer),
        } : {}),
        atlasOwner: isOwner(viewer),
        ...(isOwner(viewer) ? {
          atlasServiceIds: authority.serviceIds,
          standaloneLxc: import.meta.url === 'file:///opt/atlas/server.mjs',
          nativeLxc: import.meta.url.startsWith('file:///opt/atlas/releases/'),
        } : {}),
        mediaDeleteEnabled: config.mediaDeleteEnabled && isOwner(viewer),
        machineCreateEnabled: config.machineCreateEnabled && isOwner(viewer),
        sudoEnabled: viewer.sudoEnabled === true,
        hostPolicyEnabled: isRoot(viewer) && authority.enabled,
        configuredNodes: canUseHost(viewer) ? config.configuredNodes : [],
      };
    }
    function setSession(next) {
      idle.remove(id);
      sweep();
      const key = next ? randomBytes(32).toString('hex') : '';
      if (next) idle.start(key, next);
      // A completed sign-in uses a browser session cookie. The server alone
      // controls its rolling idle deadline and upstream ticket rotation.
      const lifetime = !next ? '; Max-Age=0' : next.challenge ? '; Max-Age=120' : '';
      res.setHeader(
        'Set-Cookie',
        cookie + '=' + key + '; Path=/; HttpOnly; SameSite=Strict' + lifetime + (secure ? '; Secure' : ''),
      );
      return sessions.get(key);
    }

    if (route === 'POST /api/logout') {
      only(await jsonBody(req), []);
      setSession(null);
      return {};
    }
    if (route === 'POST /api/login') {
      const data = await jsonBody(req);
      only(data, ['username', 'password', 'otp']);
      const { otp } = data;
      if (otp != null && otp !== '')
        check(typeof otp === 'string' && /^\d{6,8}$/.test(otp), 400, 'Enter a valid verification code.');
      let username, challenge;
      if ('username' in data || 'password' in data) {
        username = data.username;
        check(
          typeof username === 'string' && /^[^\s@/:!\x00-\x1f]{1,128}@[\w.-]{1,64}$/.test(username),
          400,
          'Use a username and realm, for example user@pam.',
        );
        check(typeof data.password === 'string' && data.password.length > 0 && data.password.length <= 4096);
      } else {
        check(
          session?.challenge && session.expires > Date.now() && otp,
          401,
          'Verification expired. Sign in again.',
        );
        ({ username, challenge } = session);
      }
      audit.login(req, username);
      const wait = throttle(req, username);
      if (wait) {
        res.setHeader('Retry-After', String(wait));
        throw new Problem(429, 'Too many sign-in attempts. Try again in ' + wait + ' seconds.');
      }
      const ticket = (fields) => pve('/access/ticket', null, { username, 'new-format': '1', ...fields });
      let auth;
      if (!challenge) {
        auth = await ticket({ password: data.password });
        if (auth.NeedTFA || auth.ticket?.startsWith('PVE:!tfa!')) challenge = auth.ticket;
      }
      if (challenge) {
        check(
          challenge.startsWith('PVE:!tfa!'),
          403,
          'Use the native Proxmox interface for this sign-in method.',
        );
        if (!otp) {
          setSession({ username, challenge });
          return { tfa: true };
        }
        auth = await ticket({ password: 'totp:' + otp, 'tfa-challenge': challenge });
        if (!data.password)
          check(
            sessions.get(id) === session && session.expires > Date.now(),
            401,
            'Verification expired. Sign in again.',
          );
      }
      check(
        auth.ticket?.startsWith('PVE:') &&
          !auth.ticket.startsWith('PVE:!') &&
          !auth.NeedTFA &&
          typeof auth.CSRFPreventionToken === 'string' &&
          auth.CSRFPreventionToken.length,
        401,
        'Sign-in incomplete. Use the native Proxmox interface for other sign-in methods.',
      );
      check(!auth.username || auth.username === username, 401, 'The verified Proxmox account changed.');
      const verified = setSession({ username, ticket: auth.ticket, csrf: auth.CSRFPreventionToken });
      const mode = authority.role(username);
      if (auth.username === username && mode !== 'off' && mode !== 'root') {
        verified.hostAccess = true;
        verified.sudoEnabled = mode === 'sudo' || mode === 'owner';
        if (mode === 'owner') {
          // A named owner must also have actual Proxmox administrative rights.
          const rights = await pve('/access/permissions?path=%2F', verified).catch(() => null);
          verified.atlasOwner = hasOwnerRights(rights);
        }
      }
      if (files.sessionEnabled && auth.username === username && canUseHost(verified) && data.password) {
        // Approved host connections finish independently of the dashboard.
        // No password is stored on the Atlas session.
        void files.signIn(verified, data.password).catch(() => {});
      }
      data.password = '';
      return { username };
    }

    check(isActive(session), 401, 'Sign in to continue.');
    try {
      if (route === 'POST /api/alerts') {
        check(isOwner(session), 403, 'Atlas owner access is required.');
        const data = await jsonBody(req, 1024);
        only(data, ['node', 'minutes']);
        const names = (await pve('/cluster/resources', session)).filter(r => r.type === 'node').map(r => r.node);
        check(isActive(session) && isOwner(session), 401, 'Session expired.');
        if (Object.keys(data).length) {
          check(names.includes(data.node) && [0, 15, 60, 240].includes(data.minutes));
          alerts.maintenance(data.node, data.minutes);
        }
        return alerts.status(names);
      }
      if (route === 'POST /api/atlas-release/check') {
        check(isOwner(session), 403, 'Atlas owner access is required.');
        only(await jsonBody(req), []);
        check(isActive(session), 401, 'Session expired.');
        const result = await requestAtlasReleaseCheck(env.ATLAS_RELEASE_FILE);
        check(isActive(session), 401, 'Session expired.');
        return result;
      }
      if (route === 'GET /api/atlas-release') {
        check(isOwner(session), 403, 'Atlas owner access is required.');
        check(!req.headers['transfer-encoding'] && Number(req.headers['content-length'] || 0) === 0);
        const result = await readAtlasRelease(env.ATLAS_RELEASE_FILE);
        check(isActive(session), 401, 'Session expired.');
        return result;
      }
      if (route === 'GET /api/idle') return idle.report(session);
      if (route === 'POST /api/activity') return idle.report(session, await jsonBody(req));
      if (route === 'POST /api/host-access') {
        const body = await jsonBody(req);
        check(isActive(session), 401);
        return authority.handle(session, body);
      }
      if (method === 'POST' && path === '/api/file-access')
        return await files.access(session, await jsonBody(req));
      if (route === 'POST /api/transfer-limits')
        return options.transferLimits.handle(session, await jsonBody(req, 1024));
      if (route === 'POST /api/disk-growth') return await diskGrowth(session, await jsonBody(req));
      if (route === 'POST /api/recovery') return await recovery(session, await jsonBody(req));
      if (route === 'POST /api/addresses') return await addresses(session, await jsonBody(req, 1024));
      if (route === 'POST /api/infrastructure')
        return await infrastructure(session, await jsonBody(req, 16384));
      if (method === 'POST' && /^\/api\/file-chunk\/[a-f0-9]{48}\/\d{1,16}$/.test(path)) {
        check(config.sftpEnabled, 403);
        return await files.chunk(session, path, req);
      }
      if (method === 'GET' && /^\/api\/file-download\/[a-f0-9]{48}$/.test(path)) {
        check(config.sftpEnabled, 403);
        return await files.download(session, path, res, headers);
      }
      if (route === 'POST /api/operations') return await operations(session, await jsonBody(req));
      if (route === 'POST /api/host-session') return await files.hostSession(session, await jsonBody(req));
      if (route === 'POST /api/host-sign-in') return await files.hostSignIn(session, await jsonBody(req));
      if (path.startsWith('/api/upload/')) return await transfers.handle(req, session, path, query);
      if (method === 'POST' && path.startsWith('/api/library/'))
        return await media(session, path, await jsonBody(req));
      if (method === 'POST' && path.startsWith('/api/provision/'))
        return await provision(session, path, await jsonBody(req, 8192));
      if (method === 'POST' && path.startsWith('/api/machine/delete'))
        return await deleteMachine(session, path, await jsonBody(req));
      if (method === 'POST' && path.startsWith('/api/machine/'))
        return await machineSettings(session, path, await jsonBody(req, 65536));
      if (method === 'POST' && path === '/api/updates')
        return await files.packageUpdates(session, await jsonBody(req));
      if (method === 'POST' && path.startsWith('/api/updates/'))
        return await packageBatch(session, path.slice('/api/updates/'.length), await jsonBody(req, 36 * 1024));
      if (method === 'POST' && path === '/api/space')
        return await files.diskUsage(session, await jsonBody(req));
      if (
        method === 'POST' &&
        ['/api/health', '/api/startup', '/api/interfaces', '/api/errors'].includes(path)
      )
        return await health.handle(session, path.slice(5), await jsonBody(req));
      if (method === 'POST' && path === '/api/storage') return await storage(session, await jsonBody(req));
      if (method === 'POST' && path.startsWith('/api/sftp/')) {
        check(config.sftpEnabled, 403, 'SFTP is not configured.');
        return await files.handle(
          session,
          path,
          await jsonBody(req, path === '/api/sftp/write' ? 12582912 : path === '/api/sftp/create-files' ? 2097152 : 24576),
        );
      }
      if (method === 'POST' && path.startsWith('/api/vmfiles/')) {
        check(config.vmExplorerEnabled && isOwner(session), 403, 'VM file browsing is unavailable.');
        return await vmFiles(
          session,
          path,
          await jsonBody(req, path === '/api/vmfiles/write' ? 1425000 : 70000),
        );
      }
      if (method === 'POST' && path.startsWith('/api/manage/'))
        return await manage(session, path, await jsonBody(req, 70000));
      if (route === 'POST /api/terminal') {
        check(config.consoleEnabled, 403, 'Consoles are disabled.');
        return await terminals.open(session, await jsonBody(req));
      }
      if (route === 'POST /api/console') {
        check(config.consoleEnabled, 403, 'Consoles are disabled.');
        return await consoles.open(session, await jsonBody(req));
      }
      switch (route) {
        case 'GET /api/session':
          return { username: session.username };
        case 'GET /api/resources': {
          const rows = await pve('/cluster/resources', session);
          if (isOwner(session) && isActive(session)) alerts.resources(rows);
          return files.liveMetrics(session, rows, req.headers['x-atlas-live']);
        }
        case 'GET /api/workspace-metrics':
        case 'GET /api/metrics': {
          const withNodes = path === '/api/workspace-metrics' && config.nodeShellEnabled;
          const rows = await pve(withNodes ? '/cluster/resources' : '/cluster/resources?type=vm', session);
          const readings = await files.liveMetrics(session, rows, req.headers['x-atlas-live']);
          return readings
            .filter((r) => ['lxc', 'qemu'].includes(r.type) || (withNodes && r.type === 'node'))
            .map(({ node, type, vmid, cpu, mem, maxmem, status, live }) => ({
              live,
              node,
              type,
              vmid,
              cpu,
              mem,
              maxmem,
              status,
            }));
        }
        case 'POST /api/ports':
          return await getServices(session, await jsonBody(req, 1024), true);
        case 'POST /api/services':
          return await getServices(session, await jsonBody(req));
        case 'POST /api/node/reboot': {
          check(config.nodeRestartEnabled && isOwner(session), 403, 'Node restart is disabled.');
          const data = await jsonBody(req);
          only(data, ['node', 'confirmation']);
          const path = guestPath({ node: data.node, type: 'node' }, true);
          check(data.confirmation === 'RESTART ' + data.node, 400, 'Enter the exact restart phrase.');
          await pve(path + '/status', session, { command: 'reboot' });
          return { ok: true };
        }
        case 'GET /api/tasks': {
          const jobs = await pve('/cluster/tasks', session);
          if (isOwner(session) && isActive(session)) alerts.tasks(jobs);
          return jobs;
        }
        case 'GET /api/history':
          only(query, ['type', 'node', 'vmid', 'period']);
          check(['hour', 'day', 'week', 'month', 'year'].includes(query.period));
          return await pve(guestPath(query, true) + '/rrddata?timeframe=' + query.period, session);
        case 'GET /api/status':
          only(query, ['type', 'node', 'vmid']);
          return await pve(guestPath(query) + '/status/current', session);
        case 'POST /api/power': {
          check(config.powerEnabled, 403, 'Power controls are disabled.');
          return await controlPower(session, await jsonBody(req), options);
        }
        default:
          throw new Problem(404, 'Unknown API route.');
      }
    } catch (err) {
      if (session && isActive(session))
        health.record(
          path.startsWith('/api/file-') ? path.split('/').slice(0, 3).join('/') : path,
          err.status || 500,
        );
      if (err.status === 401) {
        idle.remove(id);
        sweep();
      }
      throw err;
    }
  }

  const server = createServer({ requestTimeout: 105000, headersTimeout: 10000 }, async (req, res) => {
    if (secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    function send(status, data, mime) {
      if (res.headersSent || res.destroyed) return;
      const csp = headers['Content-Security-Policy'].replace(
        "connect-src 'self'",
        "connect-src 'self' " + app.replace(/^http/, 'ws'),
      );
      res.writeHead(status, {
        ...headers,
        'Content-Security-Policy': csp,
        'Content-Type': mime || 'application/json; charset=utf-8',
      });
      res.end(mime ? data : JSON.stringify(data));
    }
    try {
      const [path, query] = req.url.split(/\?(.*)/s);
      if (path.startsWith('/api/')) {
        audit.begin(req, path, getSession);
        const result = await api(req, res, path, new URLSearchParams(query));
        audit.finish(req, 200, result);
        return send(200, result);
      }
      check(req.method === 'GET' || req.method === 'HEAD', 405, 'Method not allowed.');
      if (terminalAssets.has(path)) {
        check(getSession(req), 401, 'Sign in to use consoles.');
        const [file, mime] = terminalAssets.get(path);
        return send(200, await readFile(new URL('./node_modules/' + file, import.meta.url)), mime);
      }
      if (path.startsWith('/novnc/')) {
        check(getSession(req), 401, 'Sign in to use consoles.');
        check(
          /^\/novnc\/(core|vendor)\/(?:[\w-]+\/)*[\w.-]+\.js$/.test(path) && !path.includes('..'),
          404,
          'Not found.',
        );
        const bytes = await readFile(new URL('./node_modules/@novnc' + path, import.meta.url));
        return send(200, bytes, 'text/javascript; charset=utf-8');
      }
      // Prefix the whole module graph, including relative imports loaded later.
      // Preserve the old top-level URLs for browsers holding a pre-upgrade index.
      const asset = /^\/assets\/(?:login|\d+\.\d+\.\d+)\/([\w.-]+)$/.exec(path);
      const name = asset ? asset[1] : path === '/' ? 'index.html' : path.slice(1);
      const type = assets.get(name) || (/^[\w.-]+\.woff2$/.test(name) && 'font/woff2');
      check(path.startsWith('/') && type && !(asset && name === 'index.html'), 404, 'Not found.');
      const prefix = getSession(req) ? assetRoot : loginAssets;
      if (asset && !path.startsWith(loginAssets) && !path.startsWith(prefix)) {
        // An old page can still request a module during a server restart.
        res.writeHead(307, { ...headers, Location: prefix + name });
        return res.end();
      }
      const bytes = await readFile(new URL('./public/' + name, import.meta.url));
      if (name === 'index.html') {
        const html = bytes.toString('utf8')
          .replace('<html ', prefix === loginAssets ? '<html ' : `<html data-atlas-version="${atlasVersion}" `)
          .replace(/\b(href|src)="\.\//g, `$1="${prefix}`);
        return send(200, html, type);
      }
      send(200, bytes, type);
    } catch (err) {
      audit.finish(req, err instanceof Problem ? err.status : err.code === 'ENOENT' ? 404 : 500);
      if (res.headersSent || res.destroyed) return res.destroy();
      if (err instanceof Problem) send(err.status, { error: err.message, code: err.publicCode });
      else if (err.code === 'ENOENT') send(404, { error: 'Not found.' });
      else send(500, { error: 'Internal server error.' });
    }
  });
  server.on('upgrade', (req, socket, head) =>
    req.url.startsWith('/api/terminal/ws?')
      ? terminals.upgrade(req, socket, head)
      : consoles.upgrade(req, socket, head),
  );
  const prune = setInterval(idle.prune, 4000);
  prune.unref();
  server.once('close', () => {
    clearInterval(prune);
    for (const key of sessions.keys()) idle.remove(key);
    sweep();
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT || 8787);
  createAtlas().listen(port, host, () => console.log('Atlas listening on ' + host + ':' + port));
}
