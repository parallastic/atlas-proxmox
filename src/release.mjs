// Only the separate updater contacts GitHub. Atlas reads its local status
// without a deploy key, access to a privileged shell or a network request.
import { constants, readFileSync } from 'node:fs';
import { access, open, realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

// Keep the running version even if the checkout changes before the restart.
const installed = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const maxAge = 3 * 60 * 60 * 1000;
const maxBytes = 4096;
const cache = '/var/cache/atlas-release/status.json';
const trigger = '/var/lib/atlas-release-trigger/check';
const cooldown = 60_000;
const reasons = new Set(['connection', 'changed', 'configuration', 'signature']);
const signedHelper = helper => helper === 2 || helper === 3;
let nextRequest = 0;

function version(text) {
  if (typeof text !== 'string') return;
  const parts = text.split('.');
  if (parts.length !== 3 || !parts.every((p) => /^(0|[1-9]\d*)$/.test(p))) return;
  const numbers = parts.map(Number);
  if (numbers.every(Number.isSafeInteger)) return numbers;
}
const running = version(installed);

function empty(status, checkedAt = null) {
  return { installed, status, latest: null, commit: null, checkedAt, node: null, vmid: null, mode: null };
}

function report(data) {
  const now = Date.now();
  const { latest, commit, checkedAt, node, vmid, mode } = data ?? {};
  if (!Number.isSafeInteger(checkedAt) || checkedAt <= 0 || checkedAt > now) return empty('unavailable');
  const modern = signedHelper(data.helper);
  const helper = modern ? { helper: data.helper } : {};
  if (now - checkedAt > maxAge) return { ...empty('stale', checkedAt), ...helper };
  if (data.error === true) {
    const failure = { ...empty('unavailable', checkedAt), ...helper };
    if (modern && reasons.has(data.reason)) failure.reason = data.reason;
    return failure;
  }
  const remote = version(latest);
  // Helper 3 installs native releases directly from the verified tag. Older
  // native and all Compose updaters still operate on the source checkout.
  const direct = mode === 'lxc' || (mode === 'native' && data.helper === 3);
  const validHost =
    (node === null && vmid === null) ||
    (typeof node === 'string' &&
      /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(node) &&
      Number.isInteger(vmid) &&
      vmid >= 100 &&
      vmid <= 999999999);
  if (
    !running ||
    !remote ||
    (!direct && (node !== null || vmid !== null)) ||
    (Object.hasOwn(data, 'helper') && !modern) ||
    (modern && (typeof data.signed !== 'boolean' || typeof data.docsOnly !== 'boolean' ||
      (data.docsOnly && !data.signed))) ||
    !validHost ||
    !['lxc', 'native', 'compose'].includes(mode) ||
    typeof commit !== 'string' ||
    !/^[a-f0-9]{40}$/.test(commit) ||
    /^0+$/.test(commit) ||
    Object.hasOwn(data, 'error')
  )
    return empty('unavailable');
  const i = remote.findIndex((part, index) => part !== running[index]);
  const status = i < 0 ? 'current' : remote[i] > running[i] ? 'available' : 'ahead';
  if (modern) {
    if (status === 'available' && (!data.signed || (data.docsOnly && !direct))) {
      // Source checkouts require main itself to match the reviewed commit.
      return { ...empty('pending', checkedAt), ...helper, latest, docsOnly: data.docsOnly, signed: data.signed };
    }
    Object.assign(helper, { signed: data.signed, docsOnly: data.docsOnly });
    if (direct && data.enterToConfirm === true) helper.enterToConfirm = true;
  }
  // Project the allowed fields explicitly. The file is never returned verbatim.
  return { installed, status, latest, commit, checkedAt, node, vmid, mode, ...helper };
}

async function readCache(path) {
  if (path === 'off') return empty('disabled');
  try {
    if (!isAbsolute(path) || (await realpath(path)) !== path) return empty('unavailable');
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || !stat.size || stat.size > maxBytes) return empty('unavailable');
      const buffer = Buffer.alloc(stat.size + 1);
      const { bytesRead } = await file.read(buffer);
      if (bytesRead !== stat.size) return empty('unavailable');
      return report(JSON.parse(buffer.toString('utf8', 0, bytesRead)));
    } finally {
      await file.close();
    }
  } catch (err) {
    return empty(err.code === 'ENOENT' ? 'disabled' : 'unavailable');
  }
}

// Only a local systemd installation has this group-writable notification
// file. No paths, commit IDs or commands come from the HTTP request.
export async function readAtlasRelease(path = cache) {
  const result = await readCache(path);
  if (path === cache && result.mode !== 'compose' && (signedHelper(result.helper) || result.status === 'disabled')) {
    try {
      if ((await realpath(trigger)) === trigger) {
        await access(trigger, constants.W_OK);
        result.manual = true;
        result.helper ??= 2;
      }
    } catch { /* A previous helper or a service awaiting restart can only poll. */ }
  }
  return result;
}

export async function requestAtlasReleaseCheck(path = cache) {
  const status = await readAtlasRelease(path);
  if (!status.manual) return { state: 'unavailable' };
  const now = Date.now();
  const wait = Math.max(nextRequest, status.checkedAt + cooldown) - now;
  if (wait > 0) return { state: 'cooldown', retryAfter: Math.ceil(wait / 1000) };
  nextRequest = now + cooldown;
  try {
    const handle = await open(trigger, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.uid !== 0 || stat.nlink !== 1 || (stat.mode & 0o7777) !== 0o620)
        return { state: 'unavailable' };
      await handle.write('1', 0, 'utf8');
    } finally {
      await handle.close();
    }
    return { state: 'queued' };
  } catch {
    return { state: 'unavailable' };
  }
}
