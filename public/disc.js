import { formatLimit } from './archive-limits.js';
import { defaults } from './personal-settings.js';

// A flat, non-bootable ISO 9660 data disc. Both directory trees reference
// the same file extents. Blob parts keep the source files out of JS memory.
const BLOCK = 2048;
const blocks = (size) => Math.max(1, Math.ceil(size / BLOCK));
const label = 'ATLAS_FILES';

function validate(files, { discFiles = defaults.discFiles, discBytes = defaults.discBytes }) {
  if (discFiles && (!files.length || files.length > discFiles))
    throw Error('Choose between 1 and ' + discFiles + ' files for a data disc.');
  if (!files.length) throw Error('Choose at least one file for a data disc.');
  const seen = new Set();
  let total = 0;
  for (const file of files) {
    if (!(file instanceof Blob) || typeof file.name !== 'string' || !file.name || file.webkitRelativePath)
      throw Error('Select individual files. Folders are not supported.');
    const name = file.name;
    if (name.length > 64 || /[\ud800-\udfff\ufffe\uffff]/.test(name))
      throw Error('Use names up to 64 characters without emoji or other characters outside the Unicode BMP.');
    if (
      /[\x00-\x1f\x7f-\x9f<>:"/\\|?*]|[. ]$/.test(name) ||
      /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(name)
    )
      throw Error('Rename “' + name + '” to a valid Windows filename.');
    const key = name.normalize('NFC').toUpperCase();
    if (/^AUTORUN\.INF(?:;\d+)?$/.test(key)) throw Error('AutoRun files are not allowed on transfer discs.');
    if (seen.has(key)) throw Error('Duplicate filename “' + name + '”. Choose unique names, ignoring case.');
    seen.add(key);
    total += file.size;
    // Single extents use an unsigned 32-bit byte count in both directories.
    if (file.size > 0xffffffff) throw Error('Each ISO file must be smaller than 4 GiB.');
    if (discBytes && total > discBytes)
      throw Error('The combined file size must be at most ' + formatLimit(discBytes, 'bytes') + '.');
  }
}

// Produce unique Level 1 identifiers for readers that do not support Joliet.
function shortName(name, used) {
  const dot = name.lastIndexOf('.');
  const clean = (s) => s.toUpperCase().replace(/[^A-Z0-9_]/g, '_');
  const base = clean(dot > 0 ? name.slice(0, dot) : name);
  const ext = dot > 0 ? clean(name.slice(dot + 1)).slice(0, 3) : '';
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? '' : '_' + n;
    if (suffix.length > 8) throw Error('Too many files share the same ISO short name.');
    const id = base.slice(0, 8 - suffix.length) + suffix + '.' + ext + ';1';
    if (!used.has(id)) {
      used.add(id);
      return id;
    }
  }
}

function encode(text, wide = false) {
  if (!wide) return new TextEncoder().encode(text);
  const bytes = new Uint8Array(text.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < text.length; i++) view.setUint16(i * 2, text.charCodeAt(i));
  return bytes;
}

// A directory record must fit within one sector. Reserve two 34-byte
// records for '.' and '..' before packing the regular files.
function directory(entries, joliet, start, table) {
  let end = 68;
  const rows = entries.map((item) => ({ item, name: joliet ? item.file.name : item.alias }));
  rows.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const row of rows) {
    row.id = encode(row.name, joliet);
    const len = 33 + row.id.length + (row.id.length % 2 === 0 ? 1 : 0);
    if ((end % BLOCK) + len > BLOCK) end = blocks(end) * BLOCK;
    row.offset = end;
    end += len;
  }
  return { joliet, start, table, rows, size: blocks(end) * BLOCK };
}

export function buildDisc(files, settings = {}) {
  const selected = Array.from(files ?? []);
  validate(selected, settings);
  const used = new Set(['AUTORUN.INF;1']);
  const entries = selected.map((file) => ({ file, alias: shortName(file.name, used), size: file.size }));
  // 0–15 reserved, 16–18 volume descriptors, 19–22 root path tables.
  const iso = directory(entries, false, 23, 19);
  const joliet = directory(entries, true, iso.start + iso.size / BLOCK, 21);
  let next = joliet.start + joliet.size / BLOCK;
  if (iso.size > 0xffffffff || joliet.size > 0xffffffff ||
      entries.reduce((n, item) => n + blocks(item.size), next) > 0xffffffff)
    throw Error('The volume exceeds the ISO 9660 format limit.');
  const bytes = new Uint8Array(next * BLOCK);
  const view = new DataView(bytes.buffer);
  const parts = [bytes];
  for (const item of entries) {
    item.start = next;
    const length = blocks(item.size);
    next += length;
    parts.push(item.file);
    const padding = length * BLOCK - item.size;
    if (padding) parts.push(new Uint8Array(padding));
  }
  const both16 = (at, n) => {
    view.setUint16(at, n, true);
    view.setUint16(at + 2, n);
  };
  const both32 = (at, n) => {
    view.setUint32(at, n, true);
    view.setUint32(at + 4, n);
  };
  const now = new Date();
  const timestamp = now.toISOString().replace(/\D/g, '').slice(0, 16);
  function record(at, item, id) {
    bytes[at] = 33 + id.length + (id.length % 2 === 0 ? 1 : 0);
    both32(at + 2, item.start);
    both32(at + 10, item.size);
    const modified = new Date(item.file?.lastModified);
    const date = modified.getUTCFullYear() >= 1900 && modified.getUTCFullYear() <= 2155 ? modified : now;
    bytes.set(
      [
        date.getUTCFullYear() - 1900,
        date.getUTCMonth() + 1,
        date.getUTCDate(),
        date.getUTCHours(),
        date.getUTCMinutes(),
        date.getUTCSeconds(),
        0,
      ],
      at + 18,
    );
    bytes[at + 25] = item.file ? 0 : 2;
    both16(at + 28, 1);
    bytes[at + 32] = id.length;
    bytes.set(id, at + 33);
  }
  function descriptor(sector, type) {
    const at = sector * BLOCK;
    bytes[at] = type;
    bytes.set(encode('CD001'), at + 1);
    bytes[at + 6] = 1;
    return at;
  }
  function volume(root) {
    const wide = root.joliet;
    const at = wide ? descriptor(17, 2) : descriptor(16, 1);
    const field = (offset, size, value = '') =>
      bytes.set(encode(value.padEnd(wide ? size >> 1 : size, ' '), wide), at + offset);
    field(8, 32);
    field(40, 32, label);
    both32(at + 80, next);
    if (wide) bytes.set(encode('%/E'), at + 88);
    both16(at + 120, 1);
    both16(at + 124, 1);
    both16(at + 128, BLOCK);
    both32(at + 132, 10);
    for (const little of [true, false]) {
      const table = root.table + (little ? 0 : 1);
      view.setUint32(at + (little ? 140 : 148), table, little);
      bytes[table * BLOCK] = 1;
      view.setUint32(table * BLOCK + 2, root.start, little);
      view.setUint16(table * BLOCK + 6, 1, little);
    }
    record(at + 156, root, [0]);
    field(190, 384);
    field(574, 128, 'ATLAS');
    for (const offset of [702, 739, 776]) field(offset, 37);
    for (const offset of [813, 830, 847, 864])
      bytes.set(encode(offset === 847 ? '0000000000000000' : timestamp), at + offset);
    bytes[at + 881] = 1;
    const base = root.start * BLOCK;
    record(base, root, [0]);
    record(base + 34, root, [1]);
    for (const row of root.rows) record(base + row.offset, row.item, row.id);
  }
  volume(iso);
  volume(joliet);
  descriptor(18, 255);
  return new Blob(parts, { type: 'application/x-iso9660-image' });
}
