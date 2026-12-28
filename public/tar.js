// TAR stores files in 512-byte blocks. Keep file bodies as Blob slices so the
// parser only needs to read headers, padding and small per-file name records.
const block = 512;
import {
  maxEntries as maxFiles, maxBytes as maxContent, maxOverhead, maxArchive, formatLimit,
  addContentSize, archivePathTracker,
} from './archive-limits.js';
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const pad = size => (block - (size % block)) % block;
const limit = () => Error('TAR limit exceeded (' + formatLimit(maxFiles) + ', ' +
  formatLimit(maxContent, 'bytes') + ' of files, ' + formatLimit(maxOverhead, 'bytes') + ' of headers and padding).');
const invalid = () => Error('This TAR archive is damaged or uses an unsupported format.');
function check(valid) {
  if (!valid) throw invalid();
}

// The total archive cap alone cannot protect the remaining quota when the
// owner disables either content or overhead limits. Check declared lengths
// as gzip yields data, without waiting for a complete expanded Blob. The
// regular parser still verifies every path, header, body and padding byte.
function expandingTar(io) {
  const header = new Uint8Array(block);
  let next = 0, content = 0, count = 0, ended = false;
  return (chunk, end) => {
    const start = end - chunk.byteLength;
    while (!ended && next < end) {
      const from = Math.max(next, start);
      header.set(chunk.subarray(from - start, next + block - start), from - next);
      if (end < next + block) break;
      if (!header.some(Boolean)) {
        ended = true;
        break;
      }
      check(octal(header.subarray(148, 156)) === checksum(header));
      const size = octal(header.subarray(124, 136));
      const type = String.fromCharCode(header[156]);
      if (type === 'L' || type === 'x') check(size > 0 && size <= 16 * 1024);
      else {
        content = addContentSize(content, size);
        if (++count > maxFiles) throw limit();
        if (size > (io.limit ?? maxContent)) throw Error('A file exceeds the size limit of this connection.');
      }
      next += block + size + pad(size);
      if (next - content > maxOverhead) throw limit();
    }
    if (end - content > maxOverhead) throw limit();
  };
}

async function transform(file, compress, io) {
  const Codec = compress ? globalThis.CompressionStream : globalThis.DecompressionStream;
  if (!Codec) throw Error('This browser cannot process gzip. Use an uncompressed TAR archive.');
  const reader = file.stream().pipeThrough(new Codec('gzip')).getReader();
  const scan = compress ? null : expandingTar(io);
  const parts = [];
  let total = 0, batch = [], buffered = 0;
  try {
    while (true) {
      io.check?.();
      const { value, done } = await reader.read().catch(() => {
        io.check?.();
        throw Error(compress ? 'Could not create the gzip archive.' : 'This gzip archive is damaged or incomplete.');
      });
      if (done) break;
      total += value.byteLength;
      if (total > maxArchive) throw limit();
      check(Number.isSafeInteger(total));
      scan?.(value, total);
      batch.push(value);
      buffered += value.byteLength;
      if (buffered >= 8 * 1024 ** 2 || batch.length >= 512) {
        parts.push(new Blob(batch));
        batch = [];
        buffered = 0;
        io.progress?.((compress ? 'Compressing' : 'Expanding') + ' TAR · ' + Math.floor(total / 1024 ** 2) + ' MiB');
      }
    }
    if (batch.length) parts.push(new Blob(batch));
    return new Blob(parts, { type: compress ? 'application/gzip' : 'application/x-tar' });
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  }
}

function checksum(bytes) {
  let sum = 0;
  for (let i = 0; i < block; i++) sum += i >= 148 && i < 156 ? 32 : bytes[i];
  return sum;
}

function header(name, type, size) {
  const bytes = new Uint8Array(block);
  const octal = (at, digits, n) => bytes.set(encoder.encode(n.toString(8).padStart(digits, '0')), at);
  bytes.set(name);
  octal(100, 7, type === '5' ? 0o700 : 0o600);
  octal(108, 7, 0);
  octal(116, 7, 0);
  octal(124, 11, size);
  octal(136, 11, Math.floor(Date.now() / 1000));
  bytes[156] = type.charCodeAt(0);
  bytes.set(encoder.encode('ustar\0' + '00'), 257);
  octal(329, 7, 0);
  octal(337, 7, 0);
  octal(148, 6, checksum(bytes));
  bytes[155] = 32;
  return bytes;
}

function paxName(name) {
  // The decimal length counts its own digits and the trailing newline.
  const body = ' path=' + name + '\n';
  const size = encoder.encode(body).length;
  let length = size + 1;
  while (size + String(length).length !== length) length = size + String(length).length;
  return encoder.encode(length + body);
}

export async function packTar(entries, gzip = false, io = {}) {
  if (entries.length > maxFiles || 2 * block > maxOverhead) throw limit();
  const parts = [];
  let batch = [];
  const member = archivePathTracker();
  const empty = new Blob();
  let total = 0, overhead = 2 * block, count = 0;
  function append(name, type, body) {
    overhead += block + pad(body.size) + (type === 'x' ? body.size : 0);
    if (overhead > maxOverhead) throw limit();
    check(Number.isSafeInteger(total + overhead));
    batch.push(header(name, type, body.size), body, new Uint8Array(pad(body.size)));
    if (batch.length >= 512) {
      parts.push(new Blob(batch));
      batch = [];
    }
  }
  for (const { path, directory, blob } of entries) {
    if (++count > maxFiles) throw limit();
    if (count % 1024 === 0) {
      io.progress?.('Packing TAR · ' + count + ' items');
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    io.check?.();
    if (typeof path !== 'string' || !path || path.endsWith('/') || path.length > 4096 ||
        /[\0\r\n\ud800-\udfff]/u.test(path) || typeof directory !== 'boolean' ||
        (directory ? blob != null && blob.size !== 0 : !(blob instanceof Blob)))
      throw Error('Expected a TAR file or folder.');
    member(path);
    const body = directory ? empty : blob;
    total = addContentSize(total, body.size);
    if (body.size >= 8 * 1024 ** 3) throw Error('A single TAR file must be smaller than 8 GiB. Use ZIP instead.');
    const name = path + (directory ? '/' : '');
    let encoded = encoder.encode(name);
    if (encoded.length > 100 || encoded.length !== name.length) {
      append(encoder.encode('PaxHeaders/' + count), 'x', new Blob([paxName(name)]));
      encoded = encoder.encode('entry-' + count + (directory ? '/' : ''));
    }
    append(encoded, directory ? '5' : '0', body);
  }
  const tar = new Blob([...parts, ...batch, new Uint8Array(2 * block)], { type: 'application/x-tar' });
  return gzip ? transform(tar, true, io) : tar;
}

function decode(bytes) {
  try {
    return decoder.decode(bytes);
  } catch {
    throw invalid();
  }
}

function text(bytes) {
  const end = bytes.indexOf(0);
  if (end < 0) return decode(bytes);
  check(!bytes.subarray(end).some(Boolean));
  return decode(bytes.subarray(0, end));
}

function octal(field) {
  const match = /^ *([0-7]+)[ \0]*$/.exec(decode(field));
  check(match);
  return parseInt(match[1], 8);
}

function parseHeader(bytes, override) {
  check(octal(bytes.subarray(148, 156)) === checksum(bytes));
  const magic = decode(bytes.subarray(257, 265));
  const gnu = magic === 'ustar  \0';
  check(gnu || magic === 'ustar\0' + '00');
  const type = String.fromCharCode(bytes[156]);
  if (!['0', '\0', '5', 'L', 'x'].includes(type) || bytes.subarray(157, 257).some(Boolean))
    throw Error('TAR supports regular files and folders only. Remove links and special entries.');
  check(!bytes.subarray(gnu ? 345 : 500).some(Boolean));
  for (const pos of [100, 108, 116]) octal(bytes.subarray(pos, pos + 8));
  octal(bytes.subarray(136, 148));
  for (const pos of [329, 337]) {
    const device = bytes.subarray(pos, pos + 8);
    check(!device.some(Boolean) || octal(device) === 0);
  }
  const size = octal(bytes.subarray(124, 136));
  const prefix = gnu ? '' : text(bytes.subarray(345, 500));
  // Extended names can replace a legacy field truncated mid-UTF-8 sequence.
  const name = override ?? text(bytes.subarray(0, 100));
  check(name && (!override || !prefix));
  return { type, size, path: prefix ? prefix + '/' + name : name };
}

function extendedName(bytes, type) {
  if (type === 'L') {
    check(bytes.length > 1 && bytes.at(-1) === 0 && bytes.indexOf(0) === bytes.length - 1);
    return decode(bytes.subarray(0, -1));
  }
  let path;
  const seen = new Set();
  for (let pos = 0; pos < bytes.length;) {
    const space = bytes.indexOf(32, pos);
    check(space > pos && space - pos <= 5);
    const count = decode(bytes.subarray(pos, space));
    check(/^[1-9]\d*$/.test(count));
    const end = pos + Number(count);
    check(end > space + 3 && end <= bytes.length && bytes[end - 1] === 10);
    const record = decode(bytes.subarray(space + 1, end - 1));
    const match = /^(path|atime|ctime|mtime)=([^\r\n\0]+)$/.exec(record);
    check(match && !seen.has(match[1]));
    seen.add(match[1]);
    if (match[1] === 'path') path = match[2];
    else check(/^-?\d+(\.\d+)?$/.test(match[2]));
    pos = end;
  }
  return path;
}

export async function unpackTar(file, gzip = false, io = {}) {
  if (file.size > maxArchive) throw limit();
  check(Number.isSafeInteger(file.size) && file.size >= 0);
  const tar = gzip ? await transform(file, false, io) : file;
  check(tar.size % block === 0);
  const read = async (start, end) => new Uint8Array(await tar.slice(start, end).arrayBuffer());
  const member = archivePathTracker();
  const entries = [];
  let offset = 0, total = 0, count = 0, pending = false, override;
  while (offset < tar.size) {
    if (count && count % 1024 === 0 && !pending) {
      io.progress?.('Checking TAR · ' + count + ' items');
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    io.check?.();
    const bytes = await read(offset, offset + block);
    if (!bytes.some(Boolean)) {
      check(!pending && tar.size - offset >= 2 * block);
      if (tar.size - total > maxOverhead) throw limit();
      for (let at = offset + block; at < tar.size; at += 1024 ** 2) {
        io.check?.();
        check(!(await read(at, Math.min(tar.size, at + 1024 ** 2))).some(Boolean));
      }
      return entries;
    }
    const { type, size, path } = parseHeader(bytes, override);
    const start = offset + block, end = start + size;
    offset = end + pad(size);
    const metadata = type === 'L' || type === 'x';
    if (!metadata) {
      total = addContentSize(total, size);
      if (++count > maxFiles) throw limit();
      if (size > (io.limit ?? maxContent)) throw Error('A file exceeds the size limit of this connection.');
    }
    if (offset - total > maxOverhead) throw limit();
    check(offset <= tar.size);
    if (offset !== end) check(!(await read(end, offset)).some(Boolean));
    if (metadata) {
      check(!pending && size > 0 && size <= 16 * 1024);
      override = extendedName(await read(start, end), type);
      pending = true;
      continue;
    }
    pending = false;
    override = undefined;
    const directory = type === '5';
    check(directory ? size === 0 : !path.endsWith('/'));
    // System tar commonly includes a root './' entry and prefixes each name.
    if (directory && (path === './' || path === '.')) continue;
    const relative = path.replace(/^(\.\/)+/, '').replace(/\/$/, '');
    member(relative);
    entries.push(directory ? { path: relative, directory } : { path: relative, directory, blob: tar.slice(start, end) });
  }
  throw invalid();
}
