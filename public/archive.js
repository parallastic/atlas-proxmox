// Classic, single-disk ZIP. Explorer validates paths and collisions for every
// archive format. The original flat download keeps its own filename policy.
const maxEntries = 1024;
const maxBytes = 128 * 1024 ** 2;
const maxOverhead = 4 * 1024 ** 2;

const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let bit = 0; bit < 8; bit++) n = (n >>> 1) ^ (n & 1 ? 0xedb88320 : 0);
  return n;
});

async function checksum(file) {
  let crc = 0xffffffff;
  // Bound transient memory. The output can reference the original Blob parts.
  const chunk = 1024 ** 2;
  for (let offset = 0; offset < file.size; offset += chunk) {
    const bytes = new Uint8Array(await file.slice(offset, offset + chunk).arrayBuffer());
    for (let i = 0; i < bytes.length; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[i]) & 255];
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function validate(files) {
  if (!files.length || files.length > 64) throw Error('Choose between 1 and 64 files for a ZIP download.');
  const encoder = new TextEncoder();
  const seen = new Set();
  let total = 0;
  return files.map((file) => {
    if (!(file instanceof Blob) || typeof file.name !== 'string' || file.webkitRelativePath)
      throw Error('Select individual files. Folders are not supported in ZIP downloads.');
    const name = file.name;
    // Keep the exact name for extraction, but also check its compatibility
    // normalization for separators, device names and case-insensitive collisions.
    const normalized = name.normalize('NFKC');
    if (
      !normalized ||
      /[\u0000-\u001f\u007f-\u009f\ud800-\udfff<>:"/\\|?*]|[. ]$/u.test(normalized) ||
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9]) *(?:\.|$)/i.test(normalized)
    )
      throw Error('Choose plain filenames without paths, reserved names or unsupported characters.');
    const key = normalized.toUpperCase();
    if (seen.has(key)) throw Error('Duplicate filename “' + name + '”. Select files with unique names.');
    seen.add(key);
    const encoded = encoder.encode(name);
    if (encoded.length > 255) throw Error('Each ZIP filename must fit in 255 UTF-8 bytes.');
    total += file.size;
    if (total > maxBytes) throw Error('Choose at most 128 MiB of files for a ZIP download.');
    return { file, encoded };
  });
}

// Both the local file header and central directory use the same 24-byte
// metadata section, starting with the minimum version and ending with name length.
function metadata(file, length, crc, packed) {
  const date = new Date(Number.isFinite(file.lastModified) ? file.lastModified : Date.now());
  if (!Number.isFinite(date.getTime()) || date.getFullYear() < 1980) date.setTime(new Date(1980, 0, 1).getTime());
  if (date.getFullYear() > 2107) date.setTime(new Date(2107, 11, 31, 23, 59, 58).getTime());
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  const dosDate = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const data = new DataView(new ArrayBuffer(24));
  data.setUint16(0, 20, true);
  data.setUint16(2, 0x0800, true); // UTF-8 names
  data.setUint16(4, packed === file ? 0 : 8, true); // stored or raw DEFLATE
  data.setUint16(6, dosTime, true);
  data.setUint16(8, dosDate, true);
  data.setUint32(10, crc, true);
  data.setUint32(14, packed.size, true);
  data.setUint32(18, file.size, true);
  data.setUint16(22, length, true);
  return data.buffer;
}

export async function buildArchive(files) {
  return writeZip(validate(Array.from(files ?? [])), false);
}

export async function packZip(entries) {
  if (!Array.isArray(entries) || entries.length > maxEntries) throw Error('A ZIP can contain at most 1024 entries.');
  let total = 0, overhead = 22;
  const encoder = new TextEncoder();
  const empty = new Blob();
  const items = entries.map(({ path, directory, blob }) => {
    if (typeof path !== 'string' || !path || path.endsWith('/') || path.length > 65535 ||
        /[\0\r\n\ud800-\udfff]/u.test(path) ||
        typeof directory !== 'boolean' || (directory ? blob != null && blob.size !== 0 : !(blob instanceof Blob)))
      throw Error('Expected a ZIP file or folder.');
    const encoded = encoder.encode(path + (directory ? '/' : ''));
    overhead += 30 + 46 + encoded.length * 2;
    if (encoded.length > 65535 || overhead > maxOverhead) throw Error('ZIP names or headers are too large.');
    const file = directory ? empty : blob;
    total += file.size;
    if (total > maxBytes) throw Error('Choose at most 128 MiB of files for a ZIP archive.');
    return { file, encoded, folder: directory };
  });
  return writeZip(items, true);
}

async function compressFile(file) {
  let stream;
  try {
    stream = new CompressionStream('deflate-raw');
  } catch {
    return file; // Older browsers can still create a stored ZIP.
  }
  const packed = await new Response(file.stream().pipeThrough(stream)).blob();
  return packed.size < file.size ? packed : file;
}

async function writeZip(entries, compress) {
  const parts = [],
    directory = [];
  let offset = 0,
    directorySize = 0;
  for (const { file, encoded, folder } of entries) {
    const packed = compress && file.size ? await compressFile(file) : file;
    const common = new Uint8Array(metadata(file, encoded.length, await checksum(file), packed));
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    new Uint8Array(local.buffer).set(common, 4);
    parts.push(local.buffer, encoded, packed);
    const central = new DataView(new ArrayBuffer(46));
    central.setUint32(0, 0x02014b50, true);
    central.setUint16(4, 0x0314, true);
    new Uint8Array(central.buffer).set(common, 6);
    central.setUint32(38, folder ? (0o040700 << 16) | 0x10 : 0o100600 << 16, true);
    central.setUint32(42, offset, true);
    directory.push(central.buffer, encoded);
    offset += local.byteLength + encoded.length + packed.size;
    directorySize += central.byteLength + encoded.length;
  }
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, directorySize, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...directory, end.buffer], { type: 'application/zip' });
}

const read = async (file, start, end) => new DataView(await file.slice(start, end).arrayBuffer());
const u16 = (view, offset) => view.getUint16(offset, true);
const u32 = (view, offset) => view.getUint32(offset, true);
function check(ok, reason = 'Invalid or incomplete ZIP archive.') {
  if (!ok) throw Error(reason);
}

// Ignore known timestamp and ownership metadata. Unknown fields can override
// names, sizes or file types (including links), so reject both copies.
const safeExtras = new Set([0x000a, 0x5455, 0x5855, 0x7855, 0x7875]);
function checkExtras(view, start, end) {
  while (start < end) {
    check(start + 4 <= end);
    check(safeExtras.has(u16(view, start)), 'Unsupported ZIP metadata. Use a standard ZIP without links or ZIP64.');
    start += 4 + u16(view, start + 2);
  }
  check(start === end);
}

async function directoryIndex(file) {
  check(file instanceof Blob && file.size >= 22);
  check(file.size <= maxBytes + maxOverhead, 'ZIP exceeds the 132 MiB archive limit.');
  // A standard ZIP ends in a 22-byte record and up to 65535 bytes of comment.
  const tail = await read(file, Math.max(0, file.size - 22 - 65535), file.size);
  let end = tail.byteLength - 22;
  while (end >= 0 && (u32(tail, end) !== 0x06054b50 || end + 22 + u16(tail, end + 20) !== tail.byteLength)) end--;
  check(end >= 0);
  const count = u16(tail, end + 10);
  const length = u32(tail, end + 12);
  const start = u32(tail, end + 16);
  check(!u32(tail, end + 4) && u16(tail, end + 8) === count, 'Multi-disk ZIP archives are unsupported.');
  check(count <= maxEntries, 'A ZIP can contain at most 1024 entries.');
  check(length <= maxOverhead && start + length === file.size - tail.byteLength + end);
  const index = await read(file, start, start + length);
  const entries = [];
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let pos = 0, total = 0, payload = 0;
  for (let i = 0; i < count; i++) {
    check(pos + 46 <= length && u32(index, pos) === 0x02014b50);
    const flags = u16(index, pos + 8);
    const method = u16(index, pos + 10);
    const crc = u32(index, pos + 16);
    const packed = u32(index, pos + 20);
    const size = u32(index, pos + 24);
    const nameLength = u16(index, pos + 28);
    const nameEnd = pos + 46 + nameLength;
    const extraEnd = nameEnd + u16(index, pos + 30);
    const next = extraEnd + u16(index, pos + 32);
    const attributes = u32(index, pos + 38);
    const offset = u32(index, pos + 42);
    check(nameLength && next <= length && offset + 30 <= start && !u16(index, pos + 34));
    check(!(flags & 1), 'Encrypted ZIP archives are unsupported.');
    check(method === 0 || method === 8, 'Only stored or DEFLATE ZIP entries are supported.');
    check(!(flags & ~(method === 8 ? 0x080e : 0x0808)) && u16(index, pos + 6) <= 20,
      'Unsupported ZIP flags or version.');
    check(method === 8 || size === packed);
    checkExtras(index, nameEnd, extraEnd);
    const name = new Uint8Array(index.buffer, pos + 46, nameLength);
    check((flags & 0x0800) || name.every(b => b < 128), 'ZIP names must use UTF-8 or ASCII.');
    let decoded;
    try {
      decoded = decoder.decode(name);
    } catch {
      throw Error('Invalid UTF-8 in ZIP filename.');
    }
    const directory = decoded.endsWith('/');
    const path = directory ? decoded.slice(0, -1) : decoded;
    const type = (attributes >>> 16) & 0o170000;
    // Reject Unix device, socket, pipe and link types, DOS volume labels
    // and Windows reparse points, even if the creator OS claims otherwise.
    check((!type || type === (directory ? 0o040000 : 0o100000)) &&
      !(attributes & 0x0408) && (directory || !(attributes & 0x10)),
      'Only regular files and folders are allowed in a ZIP. Links are unsupported.');
    check(path && !path.endsWith('/') && !path.includes('\0') && (!directory || (!size && !crc)));
    total += size;
    payload += packed;
    check(total <= maxBytes, 'ZIP contents exceed 128 MiB.');
    check(payload <= start);
    entries.push({ path, directory, flags, method, size, packed, crc, offset, name, pos });
    pos = next;
  }
  check(pos === length);
  check(file.size - payload <= maxOverhead, 'ZIP metadata exceeds 4 MiB.');
  return { entries, index, start };
}

async function checkLocal(file, index, entry, next) {
  const { offset, pos, packed, name, flags } = entry;
  const descriptor = !!(flags & 8);
  check(offset + 30 + name.length + packed <= next);
  const header = await read(file, offset, offset + 30);
  check(u32(header, 0) === 0x04034b50 && u16(header, 26) === name.length);
  // Version, flags, method and DOS timestamp must match the central record.
  for (let i = 0; i < 10; i += 2) check(u16(header, 4 + i) === u16(index, pos + 6 + i));
  for (let i = 0; i < 12; i += 4) {
    const field = u32(header, 14 + i);
    check((descriptor && !field) || field === u32(index, pos + 16 + i));
  }
  const data = offset + 30 + name.length + u16(header, 28);
  const end = data + packed;
  check(end <= next);
  const fields = await read(file, offset + 30, data);
  check(name.every((byte, i) => byte === fields.getUint8(i)));
  checkExtras(fields, name.length, fields.byteLength);
  // Streaming writers append CRC and sizes, with an optional signature.
  if (descriptor) {
    check(next - end === 12 || next - end === 16);
    const trailer = await read(file, end, next);
    const base = trailer.byteLength - 12;
    check(!base || u32(trailer, 0) === 0x08074b50);
    for (let i = 0; i < 12; i += 4) check(u32(trailer, base + i) === u32(index, pos + 16 + i));
  } else check(end === next);
  return file.slice(data, end);
}

async function inflate(source, size) {
  let decoder;
  try {
    decoder = new DecompressionStream('deflate-raw');
  } catch {
    throw Error('This browser cannot extract DEFLATE ZIP entries.');
  }
  // Feed bounded chunks even when the source is one large in-memory Blob.
  // Stop the stream on overrun, before buffering an untrusted expanded file.
  let offset = 0, produced = 0;
  const input = new ReadableStream({
    async pull(controller) {
      if (offset === source.size) return controller.close();
      const chunk = source.slice(offset, offset + 8192);
      offset += chunk.size;
      controller.enqueue(new Uint8Array(await chunk.arrayBuffer()));
    },
  });
  const limit = new TransformStream({
    transform(chunk, controller) {
      produced += chunk.byteLength;
      check(produced <= size, 'Invalid ZIP expanded size.');
      controller.enqueue(chunk);
    },
  });
  try {
    const result = await new Response(input.pipeThrough(decoder).pipeThrough(limit)).blob();
    check(result.size === size);
    return result;
  } catch {
    throw Error('Invalid ZIP compression data or expanded size.');
  }
}

export async function unpackZip(file) {
  const { entries, index, start } = await directoryIndex(file);
  // Validate every local header and require a contiguous, non-overlapping
  // layout before decompressing. Preserve central directory order on return.
  const physical = [...entries].sort((a, b) => a.offset - b.offset);
  check((physical[0]?.offset ?? start) === 0);
  for (const [i, entry] of physical.entries()) {
    entry.source = await checkLocal(file, index, entry, physical[i + 1]?.offset ?? start);
  }
  const result = [];
  for (const { path, directory, method, source, size, crc } of entries) {
    const blob = method === 8 ? await inflate(source, size) : source;
    check(await checksum(blob) === crc, 'ZIP checksum mismatch. The archive may be damaged.');
    result.push(directory ? { path, directory } : { path, directory, blob });
  }
  return result;
}
