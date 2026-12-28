import { createHash, randomUUID } from 'node:crypto';
import { accessSync, constants, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';

// An index for looking up existing worker reports, never an execution queue.
// Keep names, transport details, output, credentials and pending work off disk.
const limit = 128, retention = 24 * 60 * 60_000;
const valid = r => r && Object.keys(r).length === 5 &&
  typeof r.id === 'string' && /^[a-f0-9]{32}$/.test(r.id) &&
  typeof r.binding === 'string' && /^[a-f0-9]{64}$/.test(r.binding) &&
  ['security', 'refresh', 'upgrade'].includes(r.mode) &&
  ['unknown', 'running', 'failed', 'succeeded'].includes(r.state) &&
  Number.isSafeInteger(r.started) && r.started >= 0;

export function createPackageReceipts({ env, base, files, now }) {
  const path = env.ATLAS_ACCESS_POLICY && env.ATLAS_ACCESS_POLICY + '.packages';
  const reserved = [env.SFTP_TARGETS_FILE, env.ATLAS_FILE_POLICY, env.PVE_CA_FILE, env.ATLAS_RELEASE_FILE];
  function binding(session, t) {
    return createHash('sha256').update(JSON.stringify([session.username, base, t.node, t.type, t.vmid,
      t.name, files.packageBinding?.(t.node)])).digest('hex');
  }
  function load() {
    if (!base || !files.packageBinding || !path || !isAbsolute(path) ||
        reserved.some(file => file && resolve(file) === resolve(path))) return null;
    try {
      const dir = lstatSync(dirname(path));
      if (!dir.isDirectory() || dir.mode & 0o022 || ![0, process.geteuid()].includes(dir.uid)) return null;
      accessSync(dirname(path), constants.W_OK | constants.X_OK);
      const info = lstatSync(path, { throwIfNoEntry: false });
      if (!info) return [];
      if (!info.isFile() || info.nlink !== 1 || info.uid !== process.geteuid() ||
          (info.mode & 0o777) !== 0o600 || info.size > 100000) return null;
      const saved = JSON.parse(readFileSync(path, 'utf8'));
      if (!Array.isArray(saved) || saved.length > limit || !saved.every(valid) ||
          new Set(saved.map(r => r.id)).size !== saved.length) return null;
      return saved;
    } catch { return null; }
  }
  let entries = load(), durable = entries !== null;
  entries ??= [];
  const recent = () => entries.filter(r => r.started <= now() && now() - r.started < retention);
  function save() {
    if (!durable) return;
    const temp = path + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(temp, JSON.stringify(entries) + '\n', { flag: 'wx', mode: 0o600, flush: true });
      renameSync(temp, path);
    } catch {
      try { unlinkSync(temp); } catch {}
      durable = false;
    }
  }
  return {
    record(session, item, mode, id) {
      const receipt = { id, mode, started: now(), binding: binding(session, item), state: 'running' };
      entries = [receipt, ...recent()].slice(0, limit);
      save();
      return receipt;
    },
    finish(receipt, state) {
      receipt.state = state;
      save();
    },
    list(session, inventory) {
      const items = [];
      const current = new Map([...inventory.values()].map(t => [binding(session, t), t]));
      for (const r of recent()) {
        const t = current.get(r.binding);
        if (t)
          items.push({ ...t, id: r.id, mode: r.mode, started: r.started, state: r.state });
      }
      return { items, durable };
    },
  };
}
