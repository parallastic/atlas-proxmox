import { createHash, randomUUID } from 'node:crypto';
import { accessSync, constants, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';

const pam = user => typeof user === 'string' && /^[a-z_][a-z0-9_-]{0,31}@pam$/.test(user);
const nodeName = node => typeof node === 'string' && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(node);

// A preference authorizes a future attempt, never host access. The caller still
// verifies the PAM login, node permissions and pinned SSH identity each time.
export function createHostSignIn({ env, base, targets, check }) {
  const path = env.ATLAS_ACCESS_POLICY && env.ATLAS_ACCESS_POLICY + '.sign-in';
  const hosts = new Map();
  for (const [id, target] of targets) {
    if (target.node !== env.FILE_SESSION_NODE && nodeName(target.node) && id === 'node:' + target.node &&
        !target.container && target.host && target.hostKey && target.port) hosts.set(target.node, target);
  }

  // Bind each choice to the exact account, cluster and administrator-approved
  // endpoint. Changing a name, address, port or fingerprint requires new consent.
  function binding(user, node) {
    const { host, port, hostKey } = hosts.get(node);
    return createHash('sha256').update(JSON.stringify([user, base, node, host, port, hostKey])).digest('hex');
  }
  function load() {
    const reserved = [env.SFTP_TARGETS_FILE, env.ATLAS_FILE_POLICY, env.PVE_CA_FILE, env.ATLAS_RELEASE_FILE];
    if (!path || !isAbsolute(path) || !base || !hosts.size ||
        reserved.some(file => file && resolve(file) === resolve(path))) return null;
    try {
      accessSync(dirname(path), constants.W_OK | constants.X_OK);
      const info = lstatSync(path, { throwIfNoEntry: false });
      if (!info) return [];
      if (!info.isFile() || info.nlink !== 1 || info.uid !== process.geteuid() || (info.mode & 0o777) !== 0o600)
        return null;
      const saved = JSON.parse(readFileSync(path, 'utf8'));
      if (!Array.isArray(saved)) return null;
      const seen = new Set();
      for (const row of saved) {
        if (!Array.isArray(row) || row.length !== 3 || !pam(row[0]) || !nodeName(row[1]) ||
            typeof row[2] !== 'string' || !/^[a-f0-9]{64}$/.test(row[2])) return null;
        const id = row[0] + ':' + row[1];
        if (seen.has(id)) return null;
        seen.add(id);
      }
      return saved.filter(([user, node, key]) => hosts.has(node) && binding(user, node) === key);
    } catch {
      // A damaged optional preference must not prevent Atlas or the original
      // primary host from starting. Leave the file untouched for recovery.
      return null;
    }
  }

  let grants = load();
  const nodes = user => grants?.filter(([account]) => account === user).map(([, node]) => node) ?? [];
  function set(user, node, enabled) {
    check(grants !== null, 409, 'Host sign-in preferences are unavailable. Check Atlas storage.');
    check(pam(user) && hosts.has(node) && typeof enabled === 'boolean', 400, 'Choose a configured Proxmox host.');
    const next = grants.filter(([account, name]) => account !== user || name !== node);
    if (enabled) next.push([user, node, binding(user, node)]);
    const temp = path + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(temp, JSON.stringify(next) + '\n', { flag: 'wx', mode: 0o600, flush: true });
      renameSync(temp, path);
    } catch {
      try { unlinkSync(temp); } catch {}
      grants = null;
      check(false, 500, 'Could not save host sign-in preferences. Check Atlas storage and try again after restart.');
    }
    grants = next;
    return nodes(user);
  }
  return { get enabled() { return grants !== null; }, nodes, set };
}
