import { isPowerAction } from './power.mjs';

// Only fixed operation names and validated identifiers can enter the journal.
// Never stringify a request, session, result, path, transfer token or exception.
const events = new Map([
  ['/api/login', 'auth.login'],
  ['/api/logout', 'auth.logout'],
  ['/api/host-session', 'auth.host'],
  ['/api/host-sign-in', 'policy.sign-in'],
  ['/api/host-access', 'policy.host'],
  ['/api/file-access', 'policy.files'],
  ['/api/transfer-limits', 'policy.transfers'],
  ['/api/manage/create-user', 'user.create'],
  ['/api/manage/password', 'user.password'],
  ['/api/manage/profile', 'user.profile'],
  ['/api/sftp/connect', 'auth.files'],
  ['/api/sftp/create-files', 'file.sftp.create-files'],
  ['/api/sftp/finish', 'file.sftp.commit'],
  ['/api/manage/write', 'file.agent.write'],
  ['/api/upload/finish', 'storage.upload'],
  ['/api/node/reboot', 'node.reboot'],
  ['/api/alerts', 'alerts.settings'],
  ['/api/updates/start', 'packages.start'],
  ['/api/updates/stop', 'packages.stop'],
  ['/api/power', 'machine.power'],
  ['/api/library/remove', 'storage.remove'],
  ['/api/provision/create', 'machine.create'],
  ['/api/machine/save', 'machine.settings'],
  ['/api/machine/delete', 'machine.delete'],
  ['/api/manage/mount', 'machine.mount'],
  ['/api/manage/eject', 'machine.eject'],
  ['/api/manage/notes', 'machine.notes'],
  ['/api/manage/snapshot', 'machine.snapshot'],
  ['/api/disk-growth', 'machine.grow'],
  ['/api/operations', 'storage.grow'],
  ['/api/recovery', 'machine.recovery'],
  ['/api/infrastructure', 'infrastructure.apply'],
  ['/api/terminal', 'terminal.request'],
  ['/api/console', 'console.request'],
]);
for (const action of ['write', 'mkdir', 'copy', 'move', 'delete']) {
  events.set('/api/sftp/' + action, 'file.sftp.' + action);
  events.set('/api/vmfiles/' + action, 'file.vm.' + action);
}

function account(value) {
  if (typeof value === 'string' && /^[\w.+-]{1,128}@[\w.-]{1,64}$/.test(value)) return value;
}

function target(record, body) {
  const { event } = record;
  if (event === 'policy.transfers') return;
  if (event.startsWith('user.')) {
    record.subject = account(body.userid);
    return;
  }
  if (event === 'auth.login' || event === 'auth.logout') return;
  const { node, vmid } = body;
  if (typeof node === 'string' && /^[a-z0-9][\w.-]{0,62}$/i.test(node)) record.node = node;
  if (
    ['number', 'string'].includes(typeof vmid) &&
    /^(lxc:[1-9]\d{2,8}|[1-9]\d{2,8}|node:[\w.-]{1,63})$/.test(vmid)
  )
    record.target = String(vmid);
  if (event === 'policy.files' && ['read', 'write', 'default'].includes(body.mode)) record.mode = body.mode;
  if (event === 'policy.sign-in' && typeof body.enabled === 'boolean') record.action = body.enabled ? 'enable' : 'disable';
  if (event === 'machine.power' && isPowerAction(body.action)) record.action = body.action;
  if (event === 'machine.recovery') record.action = body.action;
}

// Several POST endpoints also serve reads and previews. No poll, file content,
// individual chunk, or unconfirmed review needs to create an audit record.
function mutation(event, body) {
  switch (event) {
    case 'auth.host':
      return Object.hasOwn(body, 'password');
    case 'alerts.settings':
    case 'policy.files':
    case 'policy.host':
      return Object.keys(body).length > 0;
    case 'infrastructure.apply':
      return body.view === 'apply';
    case 'storage.grow':
      return body.view === 'grow';
    case 'machine.grow':
      return body.action === 'grow';
    case 'machine.recovery':
      return ['backup', 'restore', 'snapshot', 'safety'].includes(body.action);
    default:
      return true;
  }
}

export function createAudit(write = (line) => console.log(line)) {
  const pending = new WeakMap();

  function begin(req, path, getSession) {
    if (req.method !== 'POST') return;
    const event = events.get(path);
    if (!event) return;
    const actor = event === 'auth.login' ? undefined : account(getSession(req)?.username);
    if (event === 'auth.logout' && !actor) return;
    pending.set(req, { event, actor });
  }

  function fields(req, body) {
    const record = pending.get(req);
    if (!record) return;
    if (!mutation(record.event, body)) return pending.delete(req);
    target(record, body);
  }

  function login(req, username) {
    const record = pending.get(req);
    if (record?.event === 'auth.login') record.claimed = account(username);
  }

  function finish(req, status, result) {
    const record = pending.get(req);
    if (!record) return;
    pending.delete(req);
    if (!Number.isInteger(status) || status < 200 || status > 599) status = 500;
    let outcome = status === 429 ? 'throttled' : status >= 400 ? 'failed' : 'success';
    if (outcome === 'success') {
      if (record.event === 'auth.login') {
        if (result?.tfa === true) outcome = 'challenge';
        else {
          record.actor = account(result?.username);
          delete record.claimed;
        }
      } else if (result?.upid || result?.task || ['running', 'sending'].includes(result?.state))
        outcome = 'accepted';
    }
    // A journal write failure must not turn a committed change into a failed request.
    try {
      write(
        JSON.stringify({ source: 'atlas-audit', time: new Date().toISOString(), ...record, outcome, status }),
      );
    } catch {}
  }
  function packageResult(session, machine, mode) {
    const record = { event: 'packages.result', actor: account(session.username) };
    target(record, machine);
    if (['refresh', 'upgrade', 'security'].includes(mode)) record.mode = mode;
    const outcome = ['succeeded', 'failed'].includes(machine.state) ? machine.state : 'unknown';
    try {
      write(JSON.stringify({ source: 'atlas-audit', time: new Date().toISOString(), ...record, outcome }));
    } catch {}
  }
  return { begin, fields, login, finish, packageResult };
}
