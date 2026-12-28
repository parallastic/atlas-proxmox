import { personalSettings, units } from './personal-settings.js';

// All consumers import live bindings. A new login replaces the whole policy,
// including missing settings, so one server's overrides never leak to another.
export let maxEntries, maxBytes, maxOverhead, maxDepth, maxArchive;
const unlimited = Number.MAX_SAFE_INTEGER;
export function applyArchiveLimits(settings) {
  const values = personalSettings(settings);
  maxEntries = values.maxEntries || unlimited;
  maxBytes = values.maxBytes || unlimited;
  maxOverhead = values.maxOverhead || unlimited;
  maxDepth = values.maxDepth || unlimited;
  // A combined size is bounded only when both components are bounded.
  maxArchive = Math.min(unlimited, maxBytes + maxOverhead);
}
applyArchiveLimits();

export function formatLimit(value, unit = 'items') {
  if (value === 0 || value >= unlimited) return 'unlimited';
  if (unit === 'bytes') {
    // Keep the displayed value exact, even for custom limits below 1 KiB.
    for (let scale = units.length - 1; scale > 0; scale--) {
      const bytes = 1024 ** scale;
      if (value >= bytes && value % (bytes / 8) === 0)
        return (value / bytes).toLocaleString('en-US') + ' ' + units[scale];
    }
  }
  const label = value !== 1 ? unit : unit === 'entries' ? 'entry' : unit.replace(/s$/, '');
  return value.toLocaleString('en-US') + ' ' + label;
}

export function checkEntryCount(count) {
  if (count > maxEntries)
    throw Error('Choose up to ' + formatLimit(maxEntries) + ' including folders and their contents.');
}

export function addContentSize(total, size) {
  if (!Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(total + size))
    throw Error('Archive contents have an unknown or unsupported size.');
  if (total + size > maxBytes)
    throw Error('Unpacked files must fit in ' + formatLimit(maxBytes, 'bytes') + '.');
  return total + size;
}

// Apply the same portable name and path policy before ZIP inflation, while
// parsing TARs and while building the destination plan.
const encoder = new TextEncoder();
export function safeName(value) {
  if (!value) throw Error('Unsafe archive name. Empty path components are blocked.');
  if (typeof value !== 'string' || value.length > 255 || encoder.encode(value).length > 255)
    throw Error('Each archive name must fit in 255 UTF-8 bytes.');
  const name = value.normalize('NFKC');
  if (/[\u0000-\u001f\u007f-\u009f\ud800-\udfff\u2028-\u202e\u2066-\u2069\ufffd<>:"/\\|?*]|[. ]$/u.test(name) ||
      /^(con|prn|aux|nul|conin\$|conout\$|com[0-9]|lpt[0-9]) *(?:\.|$)/i.test(name))
    throw Error('Unsafe archive name. Absolute paths, parent references and reserved characters are blocked.');
}

export function checkPath(path) {
  if (path.length > 2048 || encoder.encode(path).length > 2048)
    throw Error('An archive path is too long. Use up to 2,048 UTF-8 bytes.');
  const parts = path.split('/');
  if (parts.length > maxDepth)
    throw Error('An archive path is too long. Use up to ' + formatLimit(maxDepth, 'levels') + '.');
  for (const part of parts) safeName(part);
  return parts;
}

// Count parent folders even when an archive has no separate directory
// records. A later explicit entry for an inferred parent costs nothing.
export function archivePathTracker() {
  const seen = new Set();
  return path => {
    checkPath(path);
    if (maxEntries === unlimited) return;
    while (!seen.has(path)) {
      seen.add(path);
      checkEntryCount(seen.size);
      const slash = path.lastIndexOf('/');
      if (slash < 0) break;
      path = path.slice(0, slash);
    }
  };
}
