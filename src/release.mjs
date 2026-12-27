// Only the separate updater contacts GitHub. Atlas reads its local status
// without a deploy key, access to a privileged shell or a network request.
import { constants, readFileSync } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

// Keep the running version even if the checkout changes before the restart.
const installed = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const maxAge = 3 * 60 * 60 * 1000;
const maxBytes = 4096;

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
  if (now - checkedAt > maxAge) return empty('stale', checkedAt);
  if (data.error === true) return empty('unavailable', checkedAt);
  const remote = version(latest);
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
  // Project the allowed fields explicitly. The file is never returned verbatim.
  return { installed, status, latest, commit, checkedAt, node, vmid, mode };
}

export async function readAtlasRelease(path = '/var/cache/atlas-release/status.json') {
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
