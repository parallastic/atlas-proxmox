// Archives never run shell commands on guests. Both formats use the same
// portable path rules and the explorer's existing per-pane file operations.
import { maxBytes as maxTotal, maxEntries, maxArchive } from './archive-limits.js';
const encoder = new TextEncoder();
const extension = /\.(zip|tar\.gz|tgz|tar)$/i;
export const archiveType = name => extension.exec(name)?.[1].toLowerCase();
const key = text => text.normalize('NFKC').toUpperCase();

function safeName(value) {
  if (!value) throw Error('Unsafe archive name. Empty path components are blocked.');
  if (typeof value !== 'string' || encoder.encode(value).length > 255)
    throw Error('Each archive name must fit in 255 UTF-8 bytes.');
  const name = value.normalize('NFKC');
  if (/[\u0000-\u001f\u007f-\u009f\ud800-\udfff\u202a-\u202e\u2066-\u2069\ufffd<>:"/\\|?*]|[. ]$/u.test(name) ||
      /^(con|prn|aux|nul|conin\$|conout\$|com[0-9]|lpt[0-9]) *(?:\.|$)/i.test(name))
    throw Error('Unsafe archive name. Absolute paths, parent references and reserved characters are blocked.');
}

function checkPath(path) {
  if (path.length > 2048) throw Error('An archive path is too deep or long.');
  const parts = path.split('/');
  if (parts.length > 32 || encoder.encode(path).length > 2048) throw Error('An archive path is too deep or long.');
  for (const part of parts) safeName(part);
  return parts;
}

// Build every implicit parent before writing anything. Reject names that
// would merge on case-insensitive filesystems, even in parent directories.
export function planEntries(entries, perFile = maxTotal) {
  const result = new Map();
  let total = 0;
  if (!entries.length) throw Error('This archive is empty.');
  if (entries.length > maxEntries) throw Error('An archive can contain at most 100,000 items.');
  for (const entry of entries) {
    const parts = checkPath(entry.path);
    let path = '';
    for (let i = 0; i < parts.length; i++) {
      const last = i === parts.length - 1;
      path += (path ? '/' : '') + parts[i];
      const normalized = key(path), prior = result.get(normalized);
      if (prior && (prior.path !== path || !prior.directory || (last && (!entry.directory || !prior.implicit))))
        throw Error('This archive has duplicate or conflicting paths.');
      if (last) result.set(normalized, entry);
      else if (!prior) result.set(normalized, { path, directory: true, implicit: true });
      if (result.size > maxEntries) throw Error('An archive can contain at most 100,000 items including folders.');
    }
    if (!entry.directory) {
      if (!(entry.blob instanceof Blob)) throw Error('Unsupported archive entry.');
      if (entry.blob.size > perFile) throw Error('A file exceeds the size limit of this connection.');
      total += entry.blob.size;
      if (total > maxTotal) throw Error('Unpacked files must fit in 8 GiB.');
    }
  }
  return [...result.values()];
}

export async function collectEntries(items, io) {
  const entries = [];
  let total = 0;
  async function walk(rows, parent) {
    for (const item of rows) {
      io.check();
      safeName(item.name);
      const path = parent ? parent + '/' + item.name : item.name;
      checkPath(path);
      if (entries.length >= maxEntries) throw Error('Select at most 100,000 files and folders including their contents.');
      io.progress('Reading ' + path);
      if (item.type === 'dir') {
        entries.push({ path, directory: true });
        await walk(await io.list(path), path);
      } else {
        if (item.type !== 'file') throw Error('Links and special files cannot be archived. Check ' + path + '.');
        if (!Number.isSafeInteger(item.size) || item.size < 0 || (total += item.size) > maxTotal)
          throw Error('Choose files with known sizes totaling at most 8 GiB.');
        const blob = await io.read(path, item.size);
        if (blob.size !== item.size) throw Error('A file changed. Refresh the folder and try again.');
        entries.push({ path, directory: false, blob });
      }
    }
  }
  await walk(items, '');
  return planEntries(entries);
}

async function encode(entries, format, io) {
  if (format === 'zip') return (await import('./archive.js')).packZip(entries, io);
  if (format === 'tar' || format === 'tar.gz') return (await import('./tar.js')).packTar(entries, format !== 'tar', io);
  throw Error('Choose ZIP, TAR or TAR.GZ.');
}

async function decode(item, io) {
  const format = archiveType(item.name);
  if (!format || item.type !== 'file') throw Error('Choose a ZIP, TAR, TAR.GZ or TGZ file.');
  safeName(item.name);
  if (!Number.isSafeInteger(item.size) || item.size <= 0 || item.size > maxArchive)
    throw Error('The archive is empty, has no known size or exceeds 8.25 GiB.');
  const file = await io.read(item.name, item.size);
  io.check();
  if (file.size !== item.size) throw Error('The archive changed. Refresh before extracting.');
  io.progress('Checking archive contents…');
  const entries = format === 'zip' ? await (await import('./archive.js')).unpackZip(file, io)
    : await (await import('./tar.js')).unpackTar(file, format !== 'tar', io);
  return planEntries(entries, io.limit);
}

export function outputName(items, extract, listing) {
  const name = items.length === 1 ? items[0].name : 'Archive';
  const base = (extract ? name.replace(extension, '') : name) || 'Archive';
  const used = new Set(listing.map(f => key(f.name)));
  let n = 1, next = base;
  while (used.has(key(next + (extract ? '' : '.zip')))) next = base + '-' + ++n;
  return next;
}

export async function archiveJob(items, options, io) {
  const { extract, format, download } = options;
  const output = options.name + (extract ? '' : '.' + format);
  safeName(output);
  io.check();
  if (!download && io.listing.some(f => key(output) === key(f.name)))
    throw Error('A file or folder with that name already exists. Choose a different name.');
  if (!extract) {
    const entries = await collectEntries(items, io);
    io.check();
    io.progress('Creating ' + output + '…');
    const archive = await encode(entries, format, io);
    io.check();
    if (download) return io.download(output, archive);
    if (archive.size > io.limit) throw Error('The archive exceeds this connection’s file size limit. Choose Download instead.');
    await io.write(output, archive);
    return;
  }
  if (items.length !== 1 || download) throw Error('Select one archive to extract.');
  const entries = await decode(items[0], io);
  io.check();
  // Never merge with an existing folder. All writes are exclusive creates.
  for (const entry of entries) io.validate(output + '/' + entry.path);
  await io.mkdir(output);
  let done = 0;
  try {
    while (done < entries.length) {
      io.check();
      const entry = entries[done];
      const path = output + '/' + entry.path;
      io.progress(`Extracting ${done + 1} of ${entries.length} · ${entry.path}`);
      if (entry.directory) await io.mkdir(path);
      else {
        // Limit each HTTP request, never the number of batches. Never replay
        // a failed write since the server may have created some of the files.
        const batch = [];
        const dir = path.slice(0, path.lastIndexOf('/'));
        let bytes = 0;
        if (io.writeBatch) for (let i = done; i < entries.length && batch.length < 64; i++) {
          const next = entries[i], dest = output + '/' + next.path;
          if (next.directory || next.blob.size > 65536 || (bytes += next.blob.size) > 1024 ** 2 ||
              dest.slice(0, dest.lastIndexOf('/')) !== dir) break;
          batch.push({ name: dest.slice(dir.length + 1), blob: next.blob });
        }
        if (batch.length > 1) {
          await io.writeBatch(dir, batch);
          done += batch.length;
          continue;
        }
        await io.write(path, entry.blob);
      }
      done++;
    }
  } catch (error) {
    throw Error(`Extraction stopped. Confirmed ${done} of ${entries.length} items. Check “${output}” for partial results. ${error.message}`);
  }
}

// The current pane owns the selection and destination throughout the dialog.
export function archiveOptions(items, extract, listing, readOnly) {
  const form = document.createElement('form');
  form.className = 'ex-pack';
  form.innerHTML = `<label>${extract ? 'New folder' : 'Archive name'}
    <input name="filename" required autocomplete="off" maxlength="255"></label>
    ${extract ? '' : `<label>Format<select name="format">
      <option value="zip">ZIP (.zip)</option><option value="tar.gz">Compressed TAR (.tar.gz)</option>
      <option value="tar">TAR (.tar)</option></select></label>
    ${readOnly ? '' : '<label>Destination<select name="where"><option value="here">This folder</option><option value="download">Download to this device</option></select></label>'}`}
    <small></small>`;
  const { filename, format, where } = form.elements;
  filename.value = outputName(items, extract, listing);
  function values() {
    return { name: filename.value.trim(), format: format?.value, extract, download: readOnly || where?.value === 'download' };
  }
  function update() {
    const result = values();
    const name = result.name + (extract ? '' : '.' + result.format);
    let issue = '';
    try {
      safeName(name);
      if (!result.name) issue = 'Enter a name.';
      if (!result.download && listing.some(f => key(f.name) === key(name))) issue = 'That name already exists here.';
    } catch (e) { issue = e.message; }
    filename.setCustomValidity(issue);
    form.querySelector('small').textContent = issue || (result.download ? 'Download ' : 'Create ') + name + (extract ? '/' : '');
  }
  form.oninput = form.onchange = update;
  update();
  return { form, values };
}

// Use the existing single-use SFTP ticket for files over the inline read
// limit. Re-check the transferred bytes even when the listing looked small.
export async function readArchiveStream(token, size, check, signal, progress) {
  if (!/^[a-f0-9]{48}$/.test(token)) throw Error('Invalid file download ticket.');
  const response = await fetch('/api/file-download/' + token, {
    credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal,
  });
  if (!response.body || !response.ok || response.headers.get('Content-Length') !== String(size)) {
    await response.body?.cancel();
    throw Error('The file changed or could not be downloaded. Refresh and try again.');
  }
  // Let the browser back a large Blob with temporary storage instead of
  // retaining every network chunk in JavaScript until the download ends.
  let received = 0, next = 0;
  const stream = response.body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      check();
      received += chunk.byteLength;
      if (received > size) throw Error('The file grew during download.');
      if (received >= next || received === size) {
        progress?.(received);
        next = received + 1024 ** 2;
      }
      controller.enqueue(chunk);
    },
  }));
  const blob = await new Response(stream).blob();
  check();
  if (blob.size !== size) throw Error('The download ended early.');
  return blob;
}
