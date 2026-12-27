// Local role ceilings are independent of the PVE account and the Unix helper.
// A saved switch can reduce a ceiling but can never add an account.
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';

export const isRoot = (s) => s?.username === 'root@pam';
export const isOwner = (s) => isRoot(s) || s?.atlasOwner === true;
export const canUseHost = (s) => isRoot(s) || s?.hostAccess === true;

function users(value) {
  const names = value?.trim() ? value.split(',').map((s) => s.trim()) : [];
  if (
    new Set(names).size !== names.length ||
    names.some((n) => !/^[a-z_][a-z0-9_-]{0,31}@pam$/.test(n) || n === 'root@pam')
  )
    throw Error('Use exact, unique non-root PAM names like operator@pam in the Atlas account lists.');
  return new Set(names);
}
export function createAuthority(env, check, changed = () => {}) {
  // A service machine is a trust boundary, independent of the file policy.
  // PVE IDs stay the same when a machine moves between nodes.
  const entries = env.ATLAS_SERVICE_IDS?.trim()
    ? env.ATLAS_SERVICE_IDS.split(',').map((v) => v.trim())
    : [];
  if (new Set(entries).size !== entries.length || entries.some((v) => !/^[1-9]\d{2,8}$/.test(v)))
    throw Error('ATLAS_SERVICE_IDS must be comma-separated, unique machine IDs.');
  const serviceIds = Object.freeze(entries.map(Number));
  const service = new Set(serviceIds);
  const canTarget = (session, id) =>
    !service.has(Number(id)) ||
    isRoot(session) ||
    (isOwner(session) && role(session.username) === 'owner');
  function requireTarget(session, id) {
    check(canTarget(session, id), 403, 'This machine runs Atlas. Owner access is required.');
  }
  const allowed = users(env.ATLAS_SUDO_USERS),
    owners = users(env.ATLAS_OWNERS);
  for (const user of owners)
    if (!allowed.has(user)) throw Error('ATLAS_OWNERS must be a subset of ATLAS_SUDO_USERS.');
  const path = env.ATLAS_ACCESS_POLICY;
  const shellAllowed = env.ENABLE_NODE_SHELL !== '0';
  const defaults = () => ({
    enabled: true,
    sudo: true,
    shell: shellAllowed,
    rows: Array.from(allowed, (userid) => ({ userid, mode: owners.has(userid) ? 'owner' : 'sudo' })),
  });
  let state = defaults(),
    revision = randomUUID();
  const validRow = (r) =>
    r &&
    Object.keys(r).length === 2 &&
    allowed.has(r.userid) &&
    (['login', 'sudo', 'off'].includes(r.mode) || (r.mode === 'owner' && owners.has(r.userid)));
  const exact = (rows) =>
    Array.isArray(rows) &&
    rows.length === allowed.size &&
    rows.every(validRow) &&
    new Set(rows.map((r) => r.userid)).size === allowed.size;
  if (path) {
    if (!isAbsolute(path) || [env.SFTP_TARGETS_FILE, env.ATLAS_FILE_POLICY, env.PVE_CA_FILE].includes(path))
      throw Error('Set a separate absolute ATLAS_ACCESS_POLICY path.');
    try {
      const saved = JSON.parse(readFileSync(path, 'utf8'));
      if (!['enabled', 'sudo', 'shell'].every((k) => typeof saved[k] === 'boolean') || !Array.isArray(saved.rows))
        throw Error();
      for (const row of state.rows) {
        const prior = saved.rows.find((r) => r.userid === row.userid);
        row.mode = validRow(prior) ? prior.mode : 'off';
      }
      Object.assign(state, { enabled: saved.enabled, sudo: saved.sudo, shell: saved.shell && shellAllowed });
    } catch (e) {
      if (e.code !== 'ENOENT') throw Error('Could not load the Atlas host access settings.');
    }
  }
  function role(username, snapshot = state) {
    if (username === 'root@pam') return 'root';
    const mode = snapshot.enabled && snapshot.rows.find((r) => r.userid === username)?.mode;
    return !mode || mode === 'off' ? 'off' : !snapshot.sudo ? 'login' : mode;
  }
  const view = () => ({
    ...state,
    shellAllowed,
    revision,
    rows: state.rows.map((r) => ({ ...r, canOwn: owners.has(r.userid) })),
  });
  function handle(session, body) {
    check(isRoot(session) && path, 403, 'Only root@pam can set host access.');
    check(body && typeof body === 'object' && !Array.isArray(body));
    if (!Object.keys(body).length) return view();
    check(body.revision === revision, 409, 'Host access settings have changed. Reopen Preferences.');
    check(
      Object.keys(body).length === 6 &&
        body.confirm === true &&
        ['enabled', 'sudo', 'shell'].every((k) => typeof body[k] === 'boolean') &&
        (!body.shell || shellAllowed) &&
        exact(body.rows),
      400,
      'Check the account list and allowed modes.',
    );
    const { enabled, sudo, shell, rows } = body;
    const next = { enabled, sudo, shell, rows: rows.map(({ userid, mode }) => ({ userid, mode })) };
    const tmp = path + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(tmp, JSON.stringify(next) + '\n', { flag: 'wx', mode: 0o600, flush: true });
      renameSync(tmp, path);
    } catch {
      try {
        unlinkSync(tmp);
      } catch {}
      check(false, 500, 'Unable to save host access settings.');
    }
    const old = state;
    state = next;
    revision = randomUUID();
    changed((user) => role(user, old) !== role(user, state));
    return view();
  }
  return {
    serviceIds,
    canTarget,
    requireTarget,
    role,
    handle,
    enabled: !!path,
    get shell() {
      return state.shell;
    },
  };
}
