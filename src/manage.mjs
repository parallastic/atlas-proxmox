import { isOwner } from './authority.mjs';
import { posix, win32 } from 'node:path';

const name = (v) =>
  typeof v === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,100}$/.test(v) && !v.includes('..');
const text = (v, n) => typeof v === 'string' && v.length <= n && !v.includes('\0');
const groupNames = (value) =>
  [
    ...new Set(
      (Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[,;\s]+/) : []).filter(
        (g) => typeof g === 'string' && g.length > 0 && g.length <= 128,
      ),
    ),
  ].sort();
const userFields = ['firstname', 'lastname', 'email', 'comment'];
const pick = (obj, keys) =>
  Object.fromEntries(keys.filter((k) => Object.hasOwn(obj, k)).map((k) => [k, obj[k]]));
const opticalKey = /^(?:ide[0-3]|sata[0-5]|scsi(?:[0-9]|[12][0-9]|30))$/;
const isDigest = (value) => typeof value === 'string' && /^[a-f0-9]{40,64}$/i.test(value);
function discStore(volid, vmid) {
  const match =
    typeof volid === 'string' && /^([\w.-]+):iso\/atlas-files-(\d+)-[a-f0-9]{32}\.iso$/.exec(volid);
  if (match && name(match[1]) && match[2] === String(vmid)) return match[1];
}

// Reject ambiguous device definitions. Keep recognized non-media options on
// the same drive while letting Proxmox recalculate the size for the new disc.
function opticalDrive(value) {
  if (typeof value !== 'string') return;
  const [file, ...options] = value.split(',');
  if (!options.includes('media=cdrom')) return;
  const seen = new Set(),
    keep = [];
  for (const field of options) {
    const [key] = field.split('=');
    if (
      seen.has(key) ||
      !/^(?:media|size|aio|cache|backup|replicate|discard|ro|iothread|ssd|serial|vendor|product|model|wwn|scsiblock)=[\w.%+-]+$/.test(
        field,
      )
    )
      return;
    seen.add(key);
    if (key !== 'size') keep.push(field);
  }
  return { volid: file.replace(/^file=/, ''), options: keep };
}
function management({
  authority,
  pve,
  Problem,
  check,
  only,
  guestPath,
  config,
  hash,
  isActive = () => true,
  revokeSessions,
}) {
  const writes = new Set();
  // Account changes use the operator's PVE session. The installation switch and
  // Atlas ownership are additional restrictions on the upstream permissions.
  async function account(session, op, body) {
    const { userid } = body;
    const reset = op === 'password';
    const self = reset && userid === session.username;
    const root = session.username === 'root@pam';
    const form = {};
    try {
      check(config.userAdminEnabled, 403, 'User administration is disabled on this installation.');
      check(self || isOwner(session), 403, 'An Atlas owner must manage other accounts.');
      if (op === 'user-options') {
        only(body, []);
        const groups = await pve('/access/groups', session);
        return { groups: groupNames(groups.map((group) => group.groupid)).filter(name) };
      }
      check(
        typeof userid === 'string' && userid.length <= 64 && /^[a-zA-Z0-9_][\w.+-]*@(pve|pam)$/.test(userid),
        400,
        'Enter a valid Proxmox or Linux username.',
      );
      const [login, realm] = userid.split('@');
      check(login.toLowerCase() !== 'root', 403, 'The root account is protected.');
      form.userid = userid;
      if (reset) {
        only(body, ['userid', 'password', 'confirmPassword', 'currentPassword']);
        check(realm === 'pve', 403, 'Linux passwords must be managed on the host.');
        if (!root) {
          check(
            text(body.currentPassword, 64) && body.currentPassword.length > 0,
            400,
            'Enter your current password.',
          );
          check(body.currentPassword !== body.password, 400, 'Choose a different new password.');
          form['confirmation-password'] = body.currentPassword;
        } else check(!Object.hasOwn(body, 'currentPassword'));
      } else {
        only(body, [
          'userid',
          'groups',
          ...userFields,
          ...(realm === 'pve' ? ['password', 'confirmPassword'] : ['pamExists']),
        ]);
        check(userid !== session.username, 403, 'This is your signed-in account.');
        if (realm === 'pam') check(body.pamExists === true, 400, 'Confirm the Linux login already exists.');
        for (const [key, value] of Object.entries(pick(body, userFields))) {
          check(text(value, key === 'comment' ? 512 : 128) && !/[\r\n]/.test(value));
          if (value.trim()) form[key] = value.trim();
        }
        const groups = body.groups === undefined ? [] : body.groups;
        check(
          Array.isArray(groups) &&
            groups.length <= 64 &&
            groups.every(name) &&
            new Set(groups).size === groups.length,
        );
        if (groups.length) form.groups = groups.join(',');
      }
      if (realm === 'pve') {
        check(
          text(body.password, 64) &&
            body.password.isWellFormed() &&
            !/[\x00-\x1f\x7f]/.test(body.password) &&
            [...body.password].length >= 15 &&
            new Set(body.password).size >= 5,
          400,
          'Use 15–64 characters with at least five different characters.',
        );
        check(body.password === body.confirmPassword, 400, 'The new passwords do not match.');
        form.password = body.password;
      }
      if (!self && !root) {
        // PVE encodes a privilege without propagation as 0. Its presence is what matters.
        for (const [path, right] of [
          ['/access/groups', 'User.Modify'],
          ['/access/realm/' + realm, 'Realm.AllocateUser'],
        ]) {
          const permissions = await pve('/access/permissions?path=' + encodeURIComponent(path), session);
          check(
            [0, 1].includes(permissions?.[path]?.[right]),
            403,
            'Requires ' + right + ' on ' + path + '.',
          );
        }
      }
      if (form.groups) {
        const existing = await pve('/access/groups', session);
        check(
          body.groups.every((id) => existing.some((g) => g.groupid === id)),
          409,
          'A selected group is no longer available.',
        );
      }
      check(isActive(session), 401, 'Session expired. Sign in again.');
      try {
        await pve(reset ? '/access/password' : '/access/users', session, form, reset ? 'PUT' : 'POST');
      } catch (error) {
        // Never include upstream text, form values or URLs containing secrets.
        const message = {
          400: reset
            ? 'Proxmox rejected the password change. Check the current password and password policy.'
            : 'Proxmox rejected the account details. Check the user ID and groups.',
          401: 'Session expired. Sign in again.',
          403: 'Proxmox denied the change. Check permissions and any required current password.',
          404: 'This account or realm is unavailable.',
          429: 'Too many requests. Try again shortly.',
        }[error.status];
        throw new Problem(
          message ? error.status : 502,
          message || 'Proxmox did not confirm the change. Check the account before retrying.',
        );
      }
      if (reset) {
        if (self) revokeSessions?.(userid, session);
        else revokeSessions?.(userid);
      }
      return { ok: true };
    } finally {
      for (const key of ['password', 'confirmPassword', 'currentPassword']) delete body[key];
      delete form.password;
      delete form['confirmation-password'];
    }
  }
  return async function handle(session, path, body) {
    const get = (url) => pve(url, session);
    const enabled = (flag) => check(flag, 403, 'This feature is disabled on this installation.');
    if (['/api/manage/user-options', '/api/manage/create-user', '/api/manage/password'].includes(path))
      return account(session, path.split('/').at(-1), body);
    if (path === '/api/manage/users') {
      only(body, []);
      const full = isOwner(session);
      const users = await get(full ? '/access/users?full=1' : '/access/users');
      // PVE requires User.Modify at the parent path for a metadata-only change
      // that omits groups. Never rewrite membership as part of a profile edit.
      let canEdit = false;
      if (config.profileEnabled) {
        try {
          const perms = await get('/access/permissions?path=%2Faccess%2Fgroups');
          canEdit = Object.hasOwn(perms['/access/groups'] || {}, 'User.Modify');
        } catch (e) {
          if (e.status === 401) throw e;
        }
      }
      return users.map((u) => ({
        ...pick(u, ['userid', 'enable', 'expire', ...userFields]),
        ...(full ? { groups: groupNames(u.groups) } : {}),
        editable: canEdit && (u.userid !== 'root@pam' || session.username === 'root@pam'),
      }));
    }
    if (path === '/api/manage/access') {
      only(body, ['userid']);
      const { userid } = body;
      const root = isOwner(session);
      check(typeof userid === 'string' && /^[^@!\s/\x00-\x1f]{1,128}@[\w.-]{1,64}$/.test(userid));
      check(
        root || session.username === userid,
        403,
        'Only the host administrator can inspect another account.',
      );
      // Ask Proxmox for the final permissions. ACL entries alone cannot tell us
      // how inheritance, explicit user rules and NoAccess combine on a path.
      const permissions = await get('/access/permissions?userid=' + encodeURIComponent(userid));
      check(
        permissions && typeof permissions === 'object' && !Array.isArray(permissions),
        502,
        'No privilege report from Proxmox.',
      );
      const scopes = Object.entries(permissions).filter(
        ([key, value]) => key.startsWith('/') && value && typeof value === 'object',
      );
      const result = {
        partial: scopes.length > 500,
        scopes: scopes.slice(0, 500).map(([path, rights]) => ({
          path,
          privileges: Object.keys(rights)
            .filter((r) => /^[a-zA-Z][a-zA-Z0-9.]+$/.test(r))
            .sort(),
        })),
      };
      if (root) {
        try {
          const profile = await get('/access/users/' + encodeURIComponent(userid));
          const groups = groupNames(profile.groups);
          const acl = await get('/access/acl');
          const assignments = acl.filter((a) =>
            a.type === 'user'
              ? a.ugid === userid
              : a.type === 'group' && groups.includes(String(a.ugid).replace(/^@/, '')),
          );
          result.groups = groups;
          result.partial ||= assignments.length > 500;
          result.assignments = assignments.slice(0, 500).map((a) => ({
            role: a.roleid,
            path: a.path,
            group: a.type === 'group' ? String(a.ugid).replace(/^@/, '') : null,
            propagate: Number(a.propagate) === 1,
          }));
        } catch (err) {
          if (err.status === 401) throw err;
          result.rolesUnavailable = true;
        }
      }
      return result;
    }
    if (path === '/api/manage/tasklog') {
      only(body, ['node', 'upid', 'start']);
      const { node, upid, start } = body;
      check(
        name(node) &&
          typeof upid === 'string' &&
          upid.length <= 512 &&
          upid.startsWith('UPID:' + node + ':') &&
          /^UPID:[\w.-]+:[\dA-Fa-f]+:[\dA-Fa-f]+:[\dA-Fa-f]+:[\w.-]+:[\w.\\-]*:[\w.@!+\\-]+:$/.test(upid),
      );
      check(Number.isInteger(start) && start >= 0 && start <= 1000000);
      // A standard machine task carries its VMID in the UPID's seventh field.
      authority?.requireTarget(session, upid.split(':')[6]);
      const rows = await get(
        '/nodes/' + node + '/tasks/' + encodeURIComponent(upid) + '/log?start=' + start + '&limit=101',
      );
      return {
        lines: rows.slice(0, 100).map((row) => ({ n: row.n, t: String(row.t ?? '').slice(0, 4096) })),
        more: rows.length > 100,
      };
    }
    if (path === '/api/manage/profile') {
      enabled(config.profileEnabled);
      only(body, ['userid', ...userFields]);
      check(typeof body.userid === 'string' && /^[\w.+-]{1,128}@[\w.-]{1,64}$/.test(body.userid));
      check(
        body.userid !== 'root@pam' || session.username === 'root@pam',
        403,
        'Only the host administrator may update this profile.',
      );
      const changes = pick(body, userFields);
      check(
        Object.keys(changes).length &&
          Object.entries(changes).every(([k, v]) => text(v, k === 'comment' ? 512 : 128)),
      );
      const user = '/access/users/' + encodeURIComponent(body.userid);
      await pve(user, session, changes, 'PUT');
      return { ok: true };
    }
    if (path === '/api/manage/content') {
      only(body, ['node', 'storage']);
      check(name(body.node) && name(body.storage));
      const result = await get(`/nodes/${body.node}/storage/${body.storage}/content`);
      return result.map((r) => pick(r, ['volid', 'size', 'format', 'content', 'vmid', 'ctime', 'protected']));
    }
    const guest = guestPath(body),
      keys = ['node', 'type', 'vmid'];
    authority?.requireTarget(session, body.vmid);
    if (['/api/manage/discs', '/api/manage/mount', '/api/manage/eject'].includes(path)) {
      enabled(config.discsEnabled);
      const list = path.endsWith('/discs'),
        mount = path.endsWith('/mount');
      const { node, type, vmid, drive, digest, volid } = body;
      only(body, list ? keys : [...keys, 'drive', 'digest', 'volid']);
      check(type === 'qemu');
      check(!config.protectedIds.includes(+vmid), 403, 'File discs are locked for this machine.');
      const store = discStore(volid, vmid);
      if (!list) check(typeof drive === 'string' && opticalKey.test(drive) && store && isDigest(digest));

      // /config includes pending changes. A new or replaced pending CD-ROM
      // must never make an occupied live drive appear available.
      const readDrives = async () => {
        const [cfg, live] = await Promise.all([get(guest + '/config'), get(guest + '/config?current=1')]);
        check(
          isDigest(cfg.digest) && cfg.digest === live.digest,
          409,
          'VM configuration changed. Refresh the drives.',
        );
        check(
          !Number(cfg.template) && !Number(live.template) && !cfg.lock && !live.lock,
          409,
          'VM is locked or a template.',
        );
        const drives = new Map();
        for (const key of Object.keys(cfg).sort()) {
          if (!opticalKey.test(key) || live[key] !== cfg[key]) continue;
          const disc = opticalDrive(cfg[key]);
          if (disc) drives.set(key, disc);
        }
        return { drives, digest: cfg.digest };
      };
      const [state, resources] = await Promise.all([readDrives(), get('/cluster/resources?type=storage')]);
      const stores = resources
        .filter(
          (s) =>
            s.node === node &&
            name(s.storage) &&
            ['available', 'active'].includes(s.status) &&
            s.content?.split(',').includes('iso'),
        )
        .map((s) => s.storage)
        .sort();
      const empty = [],
        mounted = [];
      for (const [key, disc] of state.drives) {
        if (disc.volid === 'none') empty.push(key);
        else if (stores.includes(discStore(disc.volid, vmid)))
          mounted.push({ drive: key, volid: disc.volid });
      }
      if (list) return { digest: state.digest, empty, mounted, stores };
      check(state.digest === digest, 409, 'VM configuration changed. Refresh the drives.');
      check(stores.includes(store), 409, 'ISO storage is unavailable for this VM.');
      const current = state.drives.get(drive);
      check(
        current?.volid === (mount ? 'none' : volid),
        409,
        'The selected drive or its contents changed. Refresh the drives.',
      );
      if (mount) {
        check(!mounted.some((d) => d.volid === volid), 409, 'This disc is already attached.');
        const files = await get('/nodes/' + node + '/storage/' + store + '/content?content=iso');
        check(
          files.some((f) => f.volid === volid && f.content === 'iso' && Number(f.size) > 0),
          409,
          'Could not find the uploaded disc. Check storage before retrying.',
        );
      }
      const next = mount ? volid : 'none';
      await pve(guest + '/config', session, { digest, [drive]: [next, ...current.options].join(',') }, 'PUT');
      const updated = await readDrives();
      check(
        updated.drives.get(drive)?.volid === next,
        502,
        'Drive change not confirmed. Check the VM in Proxmox before retrying.',
      );
      return { ok: true };
    }
    if (path === '/api/manage/inspect') {
      only(body, keys);
      const [cfg, snap, net] = await Promise.allSettled([
        get(guest + '/config'),
        get(guest + '/snapshot'),
        get(guest + (body.type === 'lxc' ? '/interfaces' : '/agent/network-get-interfaces')),
      ]);
      for (const r of [cfg, snap, net]) if (r.reason?.status === 401) throw r.reason;
      const addresses = [];
      for (const nic of net.value?.result || net.value || []) {
        if (nic.name === 'lo') continue;
        for (const ip of nic['ip-addresses'] || []) {
          const v = ip['ip-address'];
          if (v && !v.startsWith('fe80:') && v !== '::1' && !v.startsWith('127.'))
            addresses.push({ name: nic.name, address: v });
        }
        if (!nic['ip-addresses']?.length && nic.inet) addresses.push({ name: nic.name, address: nic.inet });
      }
      return {
        addresses,
        notes: cfg.value?.description || '',
        digest: cfg.value?.digest || null,
        agent: /^(enabled=)?1(,|$)/.test(String(cfg.value?.agent)),
        hardware: pick(cfg.value || {}, ['ostype', 'arch', 'cores', 'sockets', 'memory', 'onboot', 'tags']),
        snapshots:
          snap.value
            ?.filter((s) => s.name !== 'current')
            .map((s) => pick(s, ['name', 'description', 'snaptime', 'parent'])) ?? null,
      };
    }
    if (path === '/api/manage/notes') {
      enabled(config.notesEnabled);
      only(body, [...keys, 'description', 'digest']);
      check(text(body.description, 8000) && isDigest(body.digest));
      await pve(guest + '/config', session, { description: body.description, digest: body.digest }, 'PUT');
      return { ok: true };
    }
    if (path === '/api/manage/snapshot') {
      enabled(config.snapshotEnabled);
      only(body, [...keys, 'snapname', 'description']);
      check(
        typeof body.snapname === 'string' &&
          /^[A-Za-z][a-zA-Z0-9_-]{0,38}$/.test(body.snapname) &&
          body.snapname !== 'current' &&
          text(body.description, 500),
        400,
        'Choose a short snapshot name starting with a letter.',
      );
      check(!config.protectedIds.includes(+body.vmid), 403, 'Snapshot changes are locked for this machine.');
      const upid = await pve(guest + '/snapshot', session, {
        snapname: body.snapname,
        description: body.description,
      });
      check(
        typeof upid === 'string' && upid.startsWith('UPID:'),
        502,
        'No snapshot task returned. Check task history.',
      );
      return { upid };
    }
    if (path === '/api/manage/read' || path === '/api/manage/write') {
      enabled(config.agentFilesEnabled);
      const write = path.endsWith('write');
      only(body, [...keys, 'path', ...(write ? ['revision', 'data'] : [])]);
      check(
        body.type === 'qemu' &&
          text(body.path, 768) &&
          /^(?:\/|[A-Za-z]:[\\/])/.test(body.path) &&
          !body.path.match(/[\x00-\x1f]/),
        400,
        'Enter a full path within this VM.',
      );
      check(!config.protectedIds.includes(+body.vmid), 403, 'File access is locked.');
      const read = async () => {
        let file;
        try {
          file = await get(
            guest + '/agent/file-read?' + new URLSearchParams({ file: body.path, count: 40961, decode: 0 }),
          );
        } catch (e) {
          if ([401, 403].includes(e.status)) throw e;
          throw new Problem(422, 'Cannot read that path. Check the QEMU agent, permissions and filename.');
        }
        check(
          typeof file?.content === 'string' && !file.truncated,
          413,
          'This editor accepts files up to 40 KiB.',
        );
        // Proxmox may wrap its Base64. Reject malformed bytes that Buffer.from silently drops.
        const content = file.content.replace(/\r?\n/g, '');
        const data = Buffer.from(content, 'base64');
        check(data.length <= 40960, 413, 'This editor accepts files up to 40 KiB.');
        check(data.toString('base64') === content, 502, 'Invalid file data returned by the QEMU agent.');
        return { data: content, revision: hash(data) };
      };
      if (!write) return read();
      check(
        typeof body.data === 'string' &&
          body.data.length <= 54616 &&
          Buffer.from(body.data, 'base64').toString('base64') === body.data &&
          Buffer.from(body.data, 'base64').length <= 40960,
        413,
        'File must fit within 40 KiB.',
      );
      check(
        new URLSearchParams({ file: body.path, content: body.data, encode: '0' }).toString().length < 64000,
        413,
        'The file is too large after encoding.',
      );
      // Serialize Atlas writers across sessions without changing the path sent to the guest.
      const key = body.path.startsWith('/')
        ? posix.normalize(body.path)
        : win32.normalize(body.path).toLowerCase();
      const lock = body.vmid + ':' + key;
      check(!writes.has(lock), 409, 'Another save is in progress.');
      writes.add(lock);
      try {
        check(
          body.revision && (await read()).revision === body.revision,
          409,
          'The file changed. Reload it before saving.',
        );
        await pve(guest + '/agent/file-write', session, { file: body.path, content: body.data, encode: '0' });
        const saved = await read();
        check(
          saved.data === body.data,
          502,
          'Write could not be verified. Check the machine before retrying.',
        );
        return { revision: saved.revision };
      } finally {
        writes.delete(lock);
      }
    }
    throw new Problem(404, 'Unknown operation.');
  };
}

export { management };
