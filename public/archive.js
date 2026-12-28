// Classic and ZIP64, single disk only. Explorer checks paths and collisions for
// every format. The original flat download keeps its own filename policy.
import {
  maxArchive, maxBytes, maxEntries, maxOverhead, formatLimit, addContentSize, archivePathTracker, safeName,
} from './archive-limits.js';

const MiB = 1024 ** 2;
const max16 = 0xffff, max32 = 0xffffffff;
const singleDisk = 'Multi-disk ZIP archives are unsupported.';

function checkCount(count) {
  if (count > maxEntries) throw Error('A ZIP can contain at most ' + formatLimit(maxEntries, 'entries') + '.');
}
function checkOverhead(bytes) {
  if (bytes > maxOverhead) throw Error('ZIP names and headers exceed ' + formatLimit(maxOverhead, 'bytes') + '.');
}

function check(ok, reason = 'Invalid or incomplete ZIP archive.') {
  if (!ok) throw Error(reason);
}

// Yield to the Cancel button during both large files and long runs of tiny
// entries. Throttle status updates even if all input is already in memory.
function progress(io, action, count) {
  let last = -Infinity;
  return async (i, bytes = 0, size = 0) => {
    io?.check?.();
    const now = performance.now();
    if (now - last < 80) return;
    const percent = size ? ` · ${Math.floor(100 * bytes / size)}%` : '';
    io?.progress?.(`${action} ${i + 1} of ${count}${percent}`);
    if (last !== -Infinity) await new Promise(resolve => setTimeout(resolve, 0));
    last = now;
    io?.check?.();
  };
}

const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let bit = 0; bit < 8; bit++) n = (n >>> 1) ^ (n & 1 ? 0xedb88320 : 0);
  return n;
});

function updateCRC(crc, bytes) {
  for (let i = 0; i < bytes.length; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[i]) & 255];
  return crc;
}

// Never materialize a multi-GiB file as one ArrayBuffer. Small input slices
// also cap the output of each DEFLATE step before we can check its size.
function inputStream(file, step, onRead) {
  let offset = 0;
  return new ReadableStream({
    async pull(controller) {
      if (offset === file.size) return controller.close();
      const bytes = new Uint8Array(await file.slice(offset, offset + step).arrayBuffer());
      check(bytes.length === Math.min(step, file.size - offset));
      offset += bytes.length;
      await onRead(bytes, offset);
      controller.enqueue(bytes);
    },
  });
}

// Batch byte arrays before they grow into a whole file or directory.
// Existing Blob parts can be referenced directly without copying the bytes.
function blobParts() {
  const parts = [];
  let batch = [], buffered = 0;
  return {
    push(value) {
      batch.push(value);
      buffered += value.byteLength ?? 0;
      if (buffered >= 8 * MiB || batch.length >= 512) {
        parts.push(new Blob(batch));
        batch = [];
        buffered = 0;
      }
    },
    finish: () => new Blob([...parts, ...batch]),
  };
}

async function outputBlob(stream, onWrite) {
  const reader = stream.getReader();
  const parts = blobParts();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (onWrite) await onWrite(value);
      parts.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return parts.finish();
}

// Stored entries can reference their original slices. Compute CRC while
// feeding the compressor, avoiding a second read of large source files.
async function encodeFile(file, compress, tick) {
  let crc = max32, compressor, packed = file;
  if (compress && file.size >= 6) {
    try {
      compressor = new CompressionStream('deflate-raw');
    } catch {
      // Older browsers can still create stored ZIPs.
    }
  }
  if (compressor) {
    const stream = inputStream(file, MiB, (bytes, offset) => {
      crc = updateCRC(crc, bytes);
      return tick(offset, file.size);
    });
    const result = await outputBlob(stream.pipeThrough(compressor));
    if (result.size < file.size) packed = result;
  } else {
    for (let offset = 0; offset < file.size; offset += MiB) {
      const bytes = new Uint8Array(await file.slice(offset, offset + MiB).arrayBuffer());
      check(bytes.length === Math.min(MiB, file.size - offset));
      crc = updateCRC(crc, bytes);
      await tick(offset + bytes.length, file.size);
    }
  }
  return { crc: (crc ^ max32) >>> 0, blob: packed };
}

function validate(files) {
  check(files.length, 'Choose at least one file for a ZIP download.');
  checkCount(files.length);
  const encoder = new TextEncoder();
  const seen = new Set();
  let total = 0, overhead = 22;
  return files.map((file) => {
    if (!(file instanceof Blob) || typeof file.name !== 'string' || file.webkitRelativePath)
      throw Error('Select individual files. Folders are not supported in ZIP downloads.');
    const name = file.name;
    safeName(name);
    const key = name.normalize('NFKC').toUpperCase();
    if (seen.has(key)) throw Error('Duplicate filename “' + name + '”. Select files with unique names.');
    seen.add(key);
    const encoded = encoder.encode(name);
    overhead += 30 + 46 + encoded.length * 2;
    checkOverhead(overhead);
    total = addContentSize(total, file.size);
    return { file, encoded };
  });
}

// Both the local file header and central directory use the same 24-byte
// metadata section, starting with the minimum version and ending with name length.
function metadata(file, length, crc, packed, version, wide) {
  const date = new Date(Number.isFinite(file.lastModified) ? file.lastModified : Date.now());
  if (!Number.isFinite(date.getTime()) || date.getFullYear() < 1980) date.setTime(new Date(1980, 0, 1).getTime());
  if (date.getFullYear() > 2107) date.setTime(new Date(2107, 11, 31, 23, 59, 58).getTime());
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  const dosDate = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const data = new DataView(new ArrayBuffer(24));
  data.setUint16(0, version, true);
  data.setUint16(2, 0x0800, true); // UTF-8 names
  data.setUint16(4, packed === file ? 0 : 8, true); // stored or raw DEFLATE
  data.setUint16(6, dosTime, true);
  data.setUint16(8, dosDate, true);
  data.setUint32(10, crc, true);
  data.setUint32(14, wide ? max32 : packed.size, true);
  data.setUint32(18, wide ? max32 : file.size, true);
  data.setUint16(22, length, true);
  return data.buffer;
}

export async function buildArchive(files, io) {
  io?.check?.();
  checkCount(files?.length);
  const inputs = Array.from(files ?? [], (file, i) => {
    checkCount(i + 1);
    return file;
  });
  return writeZip(validate(inputs), false, io);
}

export async function packZip(entries, io) {
  check(Array.isArray(entries));
  checkCount(entries.length);
  let total = 0, overhead = 22;
  const encoder = new TextEncoder(), empty = new Blob(), items = [];
  const member = archivePathTracker();
  const tick = progress(io, 'Checking ZIP entry', entries.length);
  for (const [i, { path, directory, blob }] of entries.entries()) {
    if (!(i % 256)) await tick(i);
    if (typeof path !== 'string' || !path || path.endsWith('/') || path.length > max16 ||
        /[\0\r\n\ud800-\udfff]/u.test(path) ||
        typeof directory !== 'boolean' || (directory ? blob != null && blob.size !== 0 : !(blob instanceof Blob)))
      throw Error('Expected a ZIP file or folder.');
    const encoded = encoder.encode(path + (directory ? '/' : ''));
    overhead += 30 + 46 + encoded.length * 2;
    check(encoded.length <= max16, 'ZIP names or headers are too large.');
    member(path);
    checkOverhead(overhead);
    const file = directory ? empty : blob;
    total = addContentSize(total, file.size);
    items.push({ file, encoded, folder: directory });
  }
  return writeZip(items, true, io);
}

function set64(view, offset, value) {
  view.setBigUint64(offset, BigInt(value), true);
}

// The ZIP64 extra contains only fields marked with all ones in the fixed
// header, in order: uncompressed size, compressed size, local offset.
function header(length, encoded, extra) {
  const size = extra.length ? 4 + 8 * extra.length : 0;
  const view = new DataView(new ArrayBuffer(length + encoded.length + size));
  new Uint8Array(view.buffer).set(encoded, length);
  if (size) {
    const pos = length + encoded.length;
    view.setUint16(length === 30 ? 28 : 30, size, true);
    view.setUint16(pos, 1, true);
    view.setUint16(pos + 2, size - 4, true);
    extra.forEach((value, i) => set64(view, pos + 4 + i * 8, value));
  }
  return view;
}

function endRecords(count, length, start) {
  const zip64 = count >= max16 || length >= max32 || start >= max32;
  const end = new DataView(new ArrayBuffer(zip64 ? 98 : 22));
  const pos = zip64 ? 76 : 0;
  if (zip64) {
    end.setUint32(0, 0x06064b50, true);
    set64(end, 4, 44);
    end.setUint16(12, 0x032d, true);
    end.setUint16(14, 45, true);
    set64(end, 24, count);
    set64(end, 32, count);
    set64(end, 40, length);
    set64(end, 48, start);
    end.setUint32(56, 0x07064b50, true);
    set64(end, 64, start + length);
    end.setUint32(72, 1, true);
  }
  end.setUint32(pos, 0x06054b50, true);
  end.setUint16(pos + 8, Math.min(count, max16), true);
  end.setUint16(pos + 10, Math.min(count, max16), true);
  end.setUint32(pos + 12, Math.min(length, max32), true);
  end.setUint32(pos + 16, Math.min(start, max32), true);
  return end.buffer;
}

async function writeZip(entries, compress, io) {
  const parts = blobParts(), directory = blobParts();
  const tick = progress(io, 'Packing ZIP entry', entries.length);
  let offset = 0, directorySize = 0, payload = 0;
  for (const [i, { file, encoded, folder }] of entries.entries()) {
    await tick(i);
    const { blob: packed, crc } = await encodeFile(file, compress, (done, size) => tick(i, done, size));
    const wide = file.size >= max32;
    const version = wide || offset >= max32 ? 45 : 20;
    const sizes = wide ? [file.size, packed.size] : [];
    const common = new Uint8Array(metadata(file, encoded.length, crc, packed, version, wide));
    const local = header(30, encoded, sizes);
    local.setUint32(0, 0x04034b50, true);
    new Uint8Array(local.buffer).set(common, 4);
    parts.push(local.buffer);
    if (packed.size) parts.push(packed);
    const central = header(46, encoded, offset >= max32 ? [...sizes, offset] : sizes);
    central.setUint32(0, 0x02014b50, true);
    central.setUint16(4, 0x0300 | version, true);
    new Uint8Array(central.buffer).set(common, 6);
    central.setUint32(38, folder ? (0o040700 << 16) | 0x10 : 0o100600 << 16, true);
    central.setUint32(42, Math.min(offset, max32), true);
    directory.push(central.buffer);
    offset += local.byteLength + packed.size;
    payload += packed.size;
    directorySize += central.byteLength;
    check(Number.isSafeInteger(offset + directorySize), 'Unsupported ZIP size.');
    checkOverhead(offset - payload + directorySize + 22);
  }
  io?.check?.();
  const end = endRecords(entries.length, directorySize, offset);
  check(Number.isSafeInteger(offset + directorySize + end.byteLength), 'Unsupported ZIP size.');
  checkOverhead(offset - payload + directorySize + end.byteLength);
  return new Blob([parts.finish(), directory.finish(), end], { type: 'application/zip' });
}

const u16 = (view, offset) => view.getUint16(offset, true);
const u32 = (view, offset) => view.getUint32(offset, true);
function u64(view, offset) {
  const value = Number(view.getBigUint64(offset, true));
  check(Number.isSafeInteger(value), 'Invalid ZIP64 size or offset.');
  return value;
}

// Read nearby records together without keeping a whole directory in RAM.
function pageReader(file, limit) {
  let base = 0, buffer = new ArrayBuffer(0);
  return async (start, end) => {
    check(start >= 0 && end >= start && end <= limit);
    if (start < base || end > base + buffer.byteLength) {
      base = start;
      const stop = Math.min(limit, Math.max(end, start + 65536));
      buffer = await file.slice(start, stop).arrayBuffer();
      check(buffer.byteLength === stop - start);
    }
    return new DataView(buffer, start - base, end - start);
  };
}

// Ignore only known timestamps and ownership metadata. Reject unknown
// fields (including alternate names or links) and conflicting ZIP64 copies.
const safeExtras = new Set([0x000a, 0x5455, 0x5855, 0x7855, 0x7875]);
function readExtras(view, start, end, fields) {
  const pending = Object.keys(fields).filter(key => fields[key] === (key === 'disk' ? max16 : max32));
  let zip64 = false;
  while (start < end) {
    check(start + 4 <= end);
    const tag = u16(view, start);
    const next = start + 4 + u16(view, start + 2);
    check(next <= end);
    if (tag === 1) {
      check(!zip64 && pending.length, 'Unexpected ZIP64 metadata.');
      zip64 = true;
      let cursor = start + 4;
      for (const key of pending) {
        const width = key === 'disk' ? 4 : 8;
        check(cursor + width <= next);
        fields[key] = width === 4 ? u32(view, cursor) : u64(view, cursor);
        cursor += width;
      }
      check(cursor === next);
    } else check(safeExtras.has(tag), 'Unsupported ZIP metadata. Use a standard ZIP without links.');
    start = next;
  }
  check(zip64 || !pending.length, 'Missing ZIP64 metadata.');
  return zip64;
}

async function directoryInfo(file) {
  check(file instanceof Blob && Number.isSafeInteger(file.size) && file.size >= 22);
  if (file.size > maxArchive) throw Error('ZIP exceeds the ' + formatLimit(maxArchive, 'bytes') + ' archive limit.');
  // Include room for the fixed ZIP64 end, locator and longest possible comment.
  const base = Math.max(0, file.size - 98 - max16);
  const tail = new DataView(await file.slice(base).arrayBuffer());
  let end = tail.byteLength - 22;
  while (end >= 0 && (u32(tail, end) !== 0x06054b50 || end + 22 + u16(tail, end + 20) !== tail.byteLength)) end--;
  check(end >= 0);
  let count = u16(tail, end + 10);
  let length = u32(tail, end + 12);
  let start = u32(tail, end + 16);
  check(!u32(tail, end + 4) && u16(tail, end + 8) === count, singleDisk);
  if (start + length !== base + end) {
    // The locator must point exactly to a fixed, single-disk ZIP64 end.
    // Refuse extension data, spanned archives and mismatched legacy fields.
    end -= 76;
    check(end >= 0 && u32(tail, end + 56) === 0x07064b50 && u64(tail, end + 64) === base + end);
    check(!u32(tail, end + 60) && u32(tail, end + 72) === 1, singleDisk);
    check(u32(tail, end) === 0x06064b50 && u64(tail, end + 4) === 44 && u16(tail, end + 14) === 45);
    check(!u32(tail, end + 16) && !u32(tail, end + 20) && u64(tail, end + 24) === u64(tail, end + 32), singleDisk);
    const reconcile = (value, pos, sentinel) => {
      const wide = u64(tail, end + pos);
      check(value === sentinel || value === wide, 'Conflicting ZIP64 directory records.');
      return wide;
    };
    count = reconcile(count, 32, max16);
    length = reconcile(length, 40, max32);
    start = reconcile(start, 48, max32);
  }
  checkCount(count);
  checkOverhead(length);
  // Even a ZIP with no entry cap needs a central record and a name per entry.
  check(count <= Math.floor(length / 47) && start + length === base + end);
  return { count, length, start };
}

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
function readName(view, length, flags) {
  const name = new Uint8Array(view.buffer, view.byteOffset, length);
  check((flags & 0x0800) || name.every(b => b < 128), 'ZIP names must use UTF-8 or ASCII.');
  try {
    return decoder.decode(name);
  } catch {
    throw Error('Invalid UTF-8 in ZIP filename.');
  }
}

async function directoryIndex(file, io) {
  const { count, start, length } = await directoryInfo(file);
  const read = pageReader(file, start + length);
  const entries = [];
  const member = archivePathTracker();
  const tick = progress(io, 'Checking ZIP entry', count);
  let pos = start, total = 0, payload = 0;
  for (let i = 0; i < count; i++) {
    await tick(i);
    const index = await read(pos, pos + 46);
    check(u32(index, 0) === 0x02014b50);
    const version = u16(index, 6);
    const flags = u16(index, 8);
    const method = u16(index, 10);
    const stamp = u32(index, 12);
    const crc = u32(index, 16);
    const nameLength = u16(index, 28);
    const extraEnd = pos + 46 + nameLength + u16(index, 30);
    const next = extraEnd + u16(index, 32);
    const attributes = u32(index, 38);
    check(nameLength && next <= start + length);
    check(!(flags & 1), 'Encrypted ZIP archives are unsupported.');
    check(method === 0 || method === 8, 'Only stored or DEFLATE ZIP entries are supported.');
    check(!(flags & ~(method === 8 ? 0x080e : 0x0808)) && (version <= 20 || version === 45),
      'Unsupported ZIP flags or version.');
    const fields = await read(pos + 46, extraEnd);
    const values = { size: u32(index, 24), packed: u32(index, 20), offset: u32(index, 42), disk: u16(index, 34) };
    const wide = values.size === max32 || values.packed === max32;
    const zip64 = readExtras(fields, nameLength, fields.byteLength, values);
    const { size, packed, offset, disk } = values;
    check(!disk, singleDisk);
    check(!zip64 || version === 45, 'Invalid ZIP64 version.');
    check(offset + 30 <= start && (method === 8 || size === packed));
    const name = readName(fields, nameLength, flags);
    const directory = name.endsWith('/');
    const path = directory ? name.slice(0, -1) : name;
    const type = (attributes >>> 16) & 0o170000;
    // Reject Unix device, socket, pipe and link types, DOS volume labels
    // and Windows reparse points, even if the creator OS claims otherwise.
    check((!type || type === (directory ? 0o040000 : 0o100000)) &&
      !(attributes & 0x0408) && (directory || !(attributes & 0x10)),
      'Only regular files and folders are allowed in a ZIP. Links are unsupported.');
    check(path && !path.endsWith('/') && !path.includes('\0') && (!directory || (!size && !crc)));
    member(path);
    total = addContentSize(total, size);
    payload += packed;
    check(size <= (io?.limit ?? maxBytes), 'A file exceeds the size limit of this connection.');
    check(payload <= start);
    entries.push({ path, directory, flags, method, size, packed, crc, offset, nameLength, version, stamp, zip64, wide });
    pos = next;
  }
  check(pos === start + length);
  checkOverhead(file.size - payload);
  return { entries, start };
}

async function checkLocal(read, entry, next) {
  const { offset, packed, nameLength, flags, version, size, crc } = entry;
  const descriptor = !!(flags & 8);
  check(offset + 30 + nameLength + packed <= next);
  const header = await read(offset, offset + 30);
  check(u32(header, 0) === 0x04034b50 && u16(header, 26) === nameLength);
  // An offset-only ZIP64 upgrade can be made after writing a classic
  // local header. In all other cases the two versions must agree.
  const localVersion = u16(header, 4);
  check(localVersion === version || (entry.zip64 && !entry.wide && localVersion <= 20), 'Invalid ZIP version.');
  check(u16(header, 6) === flags && u16(header, 8) === entry.method && u32(header, 10) === entry.stamp);
  const data = offset + 30 + nameLength + u16(header, 28);
  const end = data + packed;
  check(end <= next);
  const fields = await read(offset + 30, data);
  check(readName(fields, nameLength, flags) === entry.path + (entry.directory ? '/' : ''));
  const values = { size: u32(header, 22), packed: u32(header, 18) };
  const zip64 = readExtras(fields, nameLength, fields.byteLength, values);
  check(!zip64 || localVersion === 45, 'Invalid ZIP64 version.');
  const matches = (value, expected) => value === expected || (descriptor && value === 0);
  check(matches(u32(header, 14), crc) && matches(values.size, size) && matches(values.packed, packed));
  // Streaming writers append CRC and sizes, with an optional signature.
  if (descriptor) {
    const wide = zip64 || entry.wide;
    const base = next - end - (wide ? 20 : 12);
    check(base === 0 || base === 4);
    const trailer = await read(end, next);
    check(!base || u32(trailer, 0) === 0x08074b50);
    const value = wide ? u64 : u32;
    check(u32(trailer, base) === crc && value(trailer, base + 4) === packed &&
      value(trailer, base + (wide ? 12 : 8)) === size);
  } else check(end === next);
  return data;
}

async function inflate(source, size, tick, io) {
  let stream;
  try {
    stream = new DecompressionStream('deflate-raw');
  } catch {
    throw Error('This browser cannot extract DEFLATE ZIP entries.');
  }
  let produced = 0, crc = max32;
  const input = inputStream(source, 8192, () => io?.check?.());
  let blob;
  try {
    blob = await outputBlob(input.pipeThrough(stream), bytes => {
      produced += bytes.length;
      check(produced <= size, 'Invalid ZIP expanded size.');
      crc = updateCRC(crc, bytes);
      return tick(produced, size);
    });
    check(produced === size);
  } catch {
    io?.check?.();
    throw Error('Invalid ZIP compression data or expanded size.');
  }
  return { blob, crc: (crc ^ max32) >>> 0 };
}

export async function unpackZip(file, io) {
  io?.check?.();
  const { entries, start } = await directoryIndex(file, io);
  // Validate every local header and require a contiguous, non-overlapping
  // layout before decompressing. Preserve central directory order on return.
  const physical = [...entries].sort((a, b) => a.offset - b.offset);
  check((physical[0]?.offset ?? start) === 0);
  const read = pageReader(file, start);
  const validate = progress(io, 'Verifying ZIP header', entries.length);
  for (const [i, entry] of physical.entries()) {
    await validate(i);
    entry.data = await checkLocal(read, entry, physical[i + 1]?.offset ?? start);
  }
  const result = [], empty = new Blob(), tick = progress(io, 'Reading ZIP entry', entries.length);
  for (const [i, { path, directory, method, data, packed, size, crc }] of entries.entries()) {
    await tick(i);
    const source = packed ? file.slice(data, data + packed) : empty;
    const report = (done, total) => tick(i, done, total);
    const entry = method === 8 ? await inflate(source, size, report, io) : await encodeFile(source, false, report);
    check(entry.crc === crc, 'ZIP checksum mismatch. The archive may be damaged.');
    result.push(directory ? { path, directory } : { path, directory, blob: entry.blob });
  }
  io?.check?.();
  return result;
}
