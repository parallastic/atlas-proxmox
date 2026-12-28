// Only these fields are read from browser storage. Never merge a stored object
// into the server configuration, or carry a previous user's settings forward.
export const defaults = Object.freeze({
  fileView: 'remember', fileSort: 'name', fileDescending: false, showHidden: true,
  indentStyle: 'auto', backupEdits: false, filePageSize: 250, folderHistory: 24, storagePageSize: 50,
  maxEntries: 100_000, maxDepth: 32, maxBytes: 8 * 1024 ** 3, maxOverhead: 256 * 1024 ** 2,
  clipboardBytes: 64 * 1024 ** 3, discFiles: 64, discBytes: 512 * 1024 ** 2,
  savedItems: 24, groupSize: 5000, chartPeriod: 'hour', chartMode: 'usage', reduceMotion: false,
});
export const choices = {
  indentStyle: { auto: 'Detect from file', 2: '2 spaces', 4: '4 spaces', tabs: 'Tabs' },
  fileView: { remember: 'Last used', list: 'Details', grid: 'Icons' },
  fileSort: { name: 'Name', mtime: 'Modified', size: 'Size' },
  chartPeriod: { hour: '1 hour', day: '24 hours', week: '7 days', month: '30 days', year: '1 year' },
  chartMode: { usage: 'CPU & memory', network: 'Network' },
};
export const ranges = {
  filePageSize: [1, 10_000], storagePageSize: [1, 10_000], folderHistory: [0, 1000],
  fontSize: [11, 24], scrollback: [0, 1_000_000],
};
export function personalSettings(raw) {
  const result = { ...defaults };
  for (const [key, fallback] of Object.entries(defaults)) {
    const value = raw?.[key];
    if (typeof value !== typeof fallback) continue;
    if (typeof value === 'string' && !Object.hasOwn(choices[key], value)) continue;
    if (typeof value === 'number') {
      const [min, max] = ranges[key] || [0, Number.MAX_SAFE_INTEGER];
      if (!Number.isSafeInteger(value) || value < min || value > max) continue;
    }
    result[key] = value;
  }
  return result;
}

export const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
export function displayAmount(bytes) {
  // Leave odd byte counts intact. A save with no edits must be lossless.
  let unit = 0;
  while (unit < units.length - 1 && bytes > 0 && bytes % 1024 === 0) {
    unit++;
    bytes /= 1024;
  }
  return [String(bytes), units[unit]];
}

// Zero is an explicit "No limit" choice. Empty text, fractional entries and
// rounded or overflowing byte counts must never disable a limit by accident.
export function parseAmount(input, unit) {
  const text = String(input).trim();
  if (text.length > 48 || !(unit ? /^\d+(?:\.\d+)?$/ : /^\d+$/).test(text)) return null;
  const scale = unit ? units.indexOf(unit) : 0;
  if (scale < 0) return null;
  const [whole, part = ''] = text.split('.');
  const numerator = BigInt(whole + part) * 1024n ** BigInt(scale);
  const denominator = 10n ** BigInt(part.length);
  if (numerator % denominator) return null;
  const result = Number(numerator / denominator);
  return result > 0 && Number.isSafeInteger(result) ? result : null;
}
