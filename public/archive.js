// Flat, uncompressed ZIP downloads for selected guest files. The transfer caps
// keep offsets and sizes well inside the classic (non-ZIP64) format.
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
    if (total > 128 * 1024 ** 2) throw Error('Choose at most 128 MiB of files for a ZIP download.');
    return { file, encoded };
  });
}

// Both the local file header and central directory use the same 24-byte
// metadata section, starting with the minimum version and ending with name length.
function metadata(file, length, crc) {
  const date = new Date(Number.isFinite(file.lastModified) ? file.lastModified : Date.now());
  if (!Number.isFinite(date.getTime()) || date.getFullYear() < 1980) date.setTime(new Date(1980, 0, 1).getTime());
  if (date.getFullYear() > 2107) date.setTime(new Date(2107, 11, 31, 23, 59, 58).getTime());
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  const dosDate = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const data = new DataView(new ArrayBuffer(24));
  data.setUint16(0, 20, true);
  data.setUint16(2, 0x0800, true); // UTF-8 names
  data.setUint16(4, 0, true); // stored
  data.setUint16(6, dosTime, true);
  data.setUint16(8, dosDate, true);
  data.setUint32(10, crc, true);
  data.setUint32(14, file.size, true);
  data.setUint32(18, file.size, true);
  data.setUint16(22, length, true);
  return data.buffer;
}

export async function buildArchive(files) {
  const entries = validate(Array.from(files ?? []));
  const parts = [],
    directory = [];
  let offset = 0,
    directorySize = 0;
  for (const { file, encoded } of entries) {
    const common = new Uint8Array(metadata(file, encoded.length, await checksum(file)));
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    new Uint8Array(local.buffer).set(common, 4);
    parts.push(local.buffer, encoded, file);
    const central = new DataView(new ArrayBuffer(46));
    central.setUint32(0, 0x02014b50, true);
    central.setUint16(4, 0x0314, true);
    new Uint8Array(central.buffer).set(common, 6);
    central.setUint32(38, 0o100600 << 16, true);
    central.setUint32(42, offset, true);
    directory.push(central.buffer, encoded);
    offset += local.byteLength + encoded.length + file.size;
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
