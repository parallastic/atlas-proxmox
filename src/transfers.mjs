import { isOwner } from './authority.mjs';
// One upload per Atlas instance. Only an authenticated session may access its own job.
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  accessSync, closeSync, constants, fsyncSync, lstatSync, openSync, readFileSync, renameSync,
  statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { open, statfs, unlink } from 'node:fs/promises';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';

const chunkSize = 4 * 1024 * 1024;
const reserve = 256 * 1024 * 1024;
const extensions = {
  iso: /\.iso$/i,
  vztmpl: /\.tar\.(gz|xz|zst)$/i,
  import: /\.(ova|raw|qcow2|vmdk)$/i,
};

export function transferDefaults(env) {
  const uploadMaxBytes = Number(env.UPLOAD_MAX_BYTES || 64 * 1024 ** 3);
  if (!Number.isSafeInteger(uploadMaxBytes) || uploadMaxBytes <= 0)
    throw new Error('UPLOAD_MAX_BYTES must be a positive integer.');
  return { uploadMaxBytes, listingMaxEntries: 100_000 };
}

// One policy is shared by SFTP and the storage uploader, including already
// connected panes. Store only overrides so resets follow later env changes.
export function createTransferLimits({ env, check, isActive }) {
  const defaults = transferDefaults(env);
  const keys = Object.keys(defaults);
  const limit = n => Number.isSafeInteger(n) && n >= 0;
  const base = env.ATLAS_FILE_POLICY || env.ATLAS_ACCESS_POLICY;
  const path = base && isAbsolute(base) && base + '.transfers';
  const reserved = [env.SFTP_TARGETS_FILE, env.ATLAS_FILE_POLICY, env.ATLAS_ACCESS_POLICY, env.PVE_CA_FILE, env.ATLAS_RELEASE_FILE];
  if (env.ATLAS_ACCESS_POLICY) reserved.push(env.ATLAS_ACCESS_POLICY + '.sign-in', env.ATLAS_ACCESS_POLICY + '.packages');
  if (path && reserved.some(p => p && resolve(p) === resolve(path)))
    throw Error('Use a separate Atlas transfer settings file.');
  function writable() {
    if (!path) return false;
    try {
      const dir = statSync(dirname(path));
      if (!dir.isDirectory() || dir.mode & 0o022 || ![0, process.geteuid()].includes(dir.uid)) return false;
      accessSync(dirname(path), constants.W_OK | constants.X_OK);
      return true;
    } catch { return false; }
  }
  function read() {
    if (!path) return null;
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) return null;
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.geteuid() ||
        (info.mode & 0o777) !== 0o600 || info.size > 1024) throw Error('Invalid transfer settings file.');
    return readFileSync(path, 'utf8');
  }
  let raw, values, revision = randomUUID();
  try {
    raw = read();
    const saved = raw === null ? {} : JSON.parse(raw);
    if (!saved || typeof saved !== 'object' || Array.isArray(saved) ||
        !Object.entries(saved).every(([key, value]) => keys.includes(key) && limit(value))) throw Error();
    values = { ...defaults, ...saved };
  } catch {
    // Never silently widen a previously configured limit.
    throw Error('Cannot load Atlas transfer limits. Check the settings file and its permissions.');
  }
  const enabled = writable();
  const view = session => ({
    ...values,
    ...(isOwner(session) && { transferLimits: { enabled, revision, defaults: { ...defaults } } }),
  });
  function handle(session, body) {
    check(isActive(session), 401, 'Sign in again.');
    check(isOwner(session), 403, 'Only Atlas owners can change transfer limits.');
    check(enabled && writable(), 409, 'Transfer settings need a private writable Atlas state directory.');
    check(
      body && typeof body === 'object' && !Array.isArray(body) && Object.keys(body).length === 3 &&
        typeof body.revision === 'string' && keys.every(k => Object.hasOwn(body, k) && limit(body[k])),
      400, 'Use whole numbers of zero or more for both limits.',
    );
    const conflict = 'Transfer limits changed. Reload Preferences and try again.';
    check(body.revision === revision, 409, conflict);
    let current;
    try {
      current = read();
    } catch {
      check(false, 500, 'Cannot verify saved transfer limits. Check Atlas storage.');
    }
    check(current === raw, 409, conflict);
    const overrides = Object.fromEntries(keys.filter(k => body[k] !== defaults[k]).map(k => [k, body[k]]));
    const encoded = JSON.stringify(overrides) + '\n';
    const temp = path + '.' + randomUUID() + '.tmp';
    // No await between the revision check, atomic replacement and publication.
    let dir, renamed = false;
    try {
      dir = openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY);
      writeFileSync(temp, encoded, { flag: 'wx', mode: 0o600, flush: true });
      renameSync(temp, path);
      renamed = true;
      raw = encoded;
      values = { ...defaults, ...overrides };
      revision = randomUUID();
      fsyncSync(dir);
    } catch {
      if (!renamed) {
        try { unlinkSync(temp); } catch {}
      }
      check(
        false, 500, renamed ? 'Limits changed but persistence could not be confirmed. Reload Preferences.'
          : 'Could not save transfer limits. Check Atlas storage.',
      );
    } finally {
      if (dir !== undefined) closeSync(dir);
    }
    return view(session);
  }
  return {
    get uploadMaxBytes() { return values.uploadMaxBytes; },
    get listingMaxEntries() { return values.listingMaxEntries; },
    view, handle,
  };
}

export function createTransfers({
  base, ca, app, pve, Problem, check, isActive, env, transferLimits = transferDefaults(env),
}) {
  const enabled = env.ENABLE_UPLOAD === '1';
  function checkLimit(size) {
    const cap = transferLimits.uploadMaxBytes;
    check(cap === 0 || size <= cap, 413, 'File exceeds the upload size limit.');
  }
  let current;
  const finished = new WeakMap();

  async function readBody(req, limit) {
    const declared = req.headers['content-length'];
    check(!declared || Number(declared) <= limit, 413, 'Upload request too large.');
    let length = 0;
    const parts = [];
    for await (const part of req.iterator({ destroyOnReturn: false })) {
      length += part.length;
      check(length <= limit, 413, 'Upload request too large.');
      parts.push(part);
    }
    return Buffer.concat(parts, length);
  }
  function exact(obj, keys) {
    check(
      obj &&
        typeof obj === 'object' &&
        !Array.isArray(obj) &&
        Object.keys(obj).length === keys.length &&
        keys.every((k) => Object.hasOwn(obj, k)),
    );
  }
  async function json(req, keys) {
    check(/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || ''), 415, 'Send JSON.');
    const bytes = await readBody(req, 2048);
    let data;
    try {
      data = JSON.parse(bytes.toString());
    } catch {
      throw new Problem(400, 'Invalid JSON.');
    }
    exact(data, keys);
    return data;
  }
  function valid(job) {
    check(current === job && !job.controller.signal.aborted, 409, 'Transfer cancelled.');
    check(isActive(job.session), 401, 'Sign in again.');
  }
  async function release(job) {
    if (current !== job) return;
    current = undefined;
    job.controller.abort();
    await job.file?.close();
  }
  async function prune() {
    if (current && (!isActive(current.session) || Date.now() >= current.expires)) await release(current);
  }

  async function checkSpace(remaining) {
    const stat = await statfs(tmpdir());
    check(stat.bavail * stat.bsize >= remaining + reserve, 507, 'Not enough temporary space on the Atlas server.');
  }
  function checkAvailable(avail, size, location) {
    const bytes = typeof avail === 'string' && /^\d+$/.test(avail) ? Number(avail) : avail;
    check(Number.isSafeInteger(bytes) && bytes >= 0, 502, 'Could not verify free space on ' + location + '.');
    check(
      bytes - reserve >= size,
      507,
      'Not enough space on ' + location + '. Leave at least 256 MiB free after the upload.',
    );
  }
  async function preflight(job) {
    const { session, storage, node, content, filename, size } = job;
    const path = '/storage/' + storage;
    const permissions = await pve('/access/permissions?path=' + encodeURIComponent(path), session);
    // A non-propagating permission can have value 0, while a missing permission has no key.
    check(
      Object.hasOwn(permissions[path] || {}, 'Datastore.AllocateTemplate'),
      403,
      'This account cannot upload to that storage.',
    );
    valid(job);
    // Available bytes exclude filesystem reservations and quotas that the
    // cluster's total-minus-used approximation can miss.
    const target = await pve(job.path + '/status', session);
    valid(job);
    const on = (v) => v === 1 || v === true || v === '1';
    check(on(target?.active) && on(target.enabled), 409, 'Storage is not available.');
    check(
      typeof target.content === 'string' && target.content.split(',').includes(content),
      400,
      'Storage does not support this file type.',
    );
    checkAvailable(target.avail, size, 'the destination storage');
    // Only the host administrator needs the additional node status query.
    // Storage-only accounts may not be allowed to inspect the node.
    if (isOwner(session)) {
      const host = await pve('/nodes/' + node + '/status', session);
      valid(job);
      checkAvailable(host?.rootfs?.avail, size, 'the Proxmox host for temporary files');
    }
    const files = await pve(job.path + '/content?content=' + content, session);
    check(Array.isArray(files), 502, 'Could not verify the destination.');
    check(
      !files.some((item) => item.volid?.split('/').at(-1).toLowerCase() === filename.toLowerCase()),
      409,
      'That name already exists. Choose a different filename.',
    );
    valid(job);
  }

  async function start(req, session) {
    const data = await json(req, ['node', 'storage', 'content', 'filename', 'size']);
    const { node, storage, content, filename, size } = data;
    for (const field of [node, storage]) {
      check(typeof field === 'string' && /^[A-Za-z0-9_][\w.-]{0,252}$/.test(field) && !field.includes('..'));
    }
    check(typeof content === 'string' && Object.hasOwn(extensions, content));
    check(
      typeof filename === 'string' &&
        /^[A-Za-z0-9][\w.-]{1,239}$/.test(filename) &&
        !filename.includes('..') &&
        extensions[content].test(filename),
      400,
      'Use a supported extension and a simple filename without spaces.',
    );
    check(Number.isSafeInteger(size) && size > 0);
    checkLimit(size);
    check(!current, 409, 'Another upload is in progress.');
    const job = (current = {
      ...data,
      session,
      id: randomBytes(24).toString('hex'),
      controller: new AbortController(),
      expires: Date.now() + 120000,
      received: 0,
      sent: 0,
      state: 'starting',
      path: '/nodes/' + node + '/storage/' + storage,
    });
    try {
      await preflight(job);
      await checkSpace(size);
      // Unlink the empty private file immediately. Data stays accessible only via the
      // open descriptor and is reclaimed on close, even if the process crashes.
      const name = join(tmpdir(), 'atlas-' + randomBytes(24).toString('hex'));
      const file = await open(name, 'wx+', 0o600);
      try {
        await unlink(name);
        valid(job);
      } catch (err) {
        await file.close();
        throw err;
      }
      job.file = file;
      job.state = 'receiving';
      return { id: job.id, chunkSize };
    } catch (err) {
      await release(job);
      if (err instanceof Problem) throw err;
      throw new Problem(507, 'Cannot open temporary storage on the Atlas server.');
    }
  }

  async function chunk(req, job, offset) {
    check(
      job.state === 'receiving' && !job.busy && String(job.received) === offset && job.received < job.size,
      409,
      'Unexpected upload offset.',
    );
    job.busy = true;
    try {
      checkLimit(job.size);
      check(/^application\/octet-stream$/i.test(req.headers['content-type'] || ''), 415, 'Send binary file data.');
      const expected = Math.min(chunkSize, job.size - job.received);
      const bytes = await readBody(req, expected);
      check(bytes.length === expected, 400, 'Incomplete file chunk.');
      await checkSpace(job.size - job.received);
      valid(job);
      await job.file.writeFile(bytes);
      valid(job);
      job.received += bytes.length;
      job.expires = Date.now() + 120000;
      return { received: job.received };
    } catch (err) {
      await release(job);
      if (err instanceof Problem) throw err;
      throw new Problem(507, 'Could not stage the upload. Check temporary space or retry.');
    } finally {
      job.busy = false;
    }
  }

  async function forward(job) {
    // Check again immediately before delivery in case the destination changed during staging.
    checkLimit(job.size);
    await preflight(job);
    valid(job);
    checkLimit(job.size);
    const boundary = 'atlas' + randomBytes(24).toString('hex');
    const first = Buffer.from(
      '--' +
        boundary +
        '\r\nContent-Disposition: form-data; name="content"\r\n\r\n' +
        job.content +
        '\r\n--' +
        boundary +
        '\r\nContent-Disposition: form-data; name="filename"; filename="' +
        job.filename +
        '"\r\nContent-Type: application/octet-stream\r\n\r\n',
    );
    const last = Buffer.from('\r\n--' + boundary + '--\r\n');
    async function* body() {
      yield first;
      while (job.sent < job.size) {
        valid(job);
        const block = Buffer.allocUnsafe(Math.min(256 * 1024, job.size - job.sent));
        const { bytesRead } = await job.file.read(block, 0, block.length, job.sent);
        check(bytesRead > 0, 502, 'Incomplete staged file.');
        valid(job);
        yield block.subarray(0, bytesRead);
        job.sent += bytesRead;
        job.expires = Date.now() + 120000;
      }
      yield last;
    }
    const signal = job.controller.signal;
    const upload = request(base + '/api2/json' + job.path + '/upload', {
      method: 'POST',
      ca,
      minVersion: 'TLSv1.2',
      rejectUnauthorized: true,
      signal,
      headers: {
        Accept: 'application/json',
        Cookie: 'PVEAuthCookie=' + job.session.ticket,
        CSRFPreventionToken: job.session.csrf,
        'Content-Type': 'multipart/form-data; boundary=' + boundary,
        'Content-Length': first.length + job.size + last.length,
      },
    });
    async function response() {
      const [res] = await once(upload, 'response', { signal });
      if (res.statusCode !== 200) {
        res.resume();
        if (res.statusCode === 401 || res.statusCode === 403)
          throw new Problem(403, 'Proxmox denied the upload. Check your session and permissions.');
        throw new Problem(502, 'Proxmox rejected the upload. Check the file format and destination.');
      }
      const chunks = [];
      let length = 0;
      for await (const data of res) {
        length += data.length;
        if (length > 65536) throw new Error();
        chunks.push(data);
      }
      const { data } = JSON.parse(Buffer.concat(chunks).toString());
      if (typeof data !== 'string' || !data.startsWith('UPID:') || data.length > 1024) throw new Error();
      return data;
    }
    const [upid] = await Promise.all([response(), pipeline(body(), upload, { signal })]);
    return upid;
  }
  async function deliver(job) {
    let result;
    try {
      result = { state: 'done', upid: await forward(job) };
    } catch (err) {
      result = {
        state: 'failed',
        error:
          err instanceof Problem
            ? err.message
            : 'Upload result unknown. Check Proxmox tasks and storage before retrying.',
      };
    }
    if (current !== job) return;
    if (isActive(job.session))
      finished.set(job.session, { id: job.id, info: { ...result, sent: job.sent, size: job.size } });
    await release(job);
  }
  async function handle(req, session, path, query) {
    check(enabled, 403, 'Uploads are disabled.');
    check(session?.ticket && session.csrf && isActive(session), 401, 'Sign in again.');
    const route = req.method + ' ' + path;
    if (req.method === 'POST') check(req.headers.origin === app, 403, 'Origin mismatch.');
    await prune();
    if (route === 'POST /api/upload/start') {
      exact(query, []);
      return start(req, session);
    }
    let id;
    if (route === 'GET /api/upload/status') {
      exact(query, ['id']);
      id = query.id;
      const last = finished.get(session);
      if (last && last.id === id) return last.info;
    } else if (route === 'POST /api/upload/chunk') {
      exact(query, ['id', 'offset']);
      id = query.id;
    } else if (['POST /api/upload/finish', 'POST /api/upload/cancel'].includes(route)) {
      exact(query, []);
      id = (await json(req, ['id'])).id;
    } else throw new Problem(404, 'Unknown upload route.');
    const job = current;
    check(job && job.session === session && job.id === id, 404, 'Transfer not found or expired.');
    valid(job);
    if (route === 'GET /api/upload/status')
      return { state: job.state, sent: job.sent, received: job.received, size: job.size };
    if (route === 'POST /api/upload/cancel') {
      await release(job);
      return {};
    }
    if (route === 'POST /api/upload/chunk') return chunk(req, job, query.offset);
    check(
      !job.busy && job.state === 'receiving' && job.received === job.size,
      409,
      'Upload is incomplete or already submitted.',
    );
    job.state = 'sending';
    job.expires = Date.now() + 120000;
    void deliver(job).catch(() => console.error('Atlas upload cleanup failed.'));
    return { state: 'sending' };
  }
  return { handle, prune, get maxBytes() { return transferLimits.uploadMaxBytes; }, enabled };
}
