import { archiveType } from './packing.js';
import { personalSettings, ranges } from './personal-settings.js';

// Browser shortcuts contain only paths and visit counts. The opaque key keeps
// account names out of storage. Never restore a connection, selection, clipboard
// or current directory from these optional shortcuts.
function folderScope(c) {
  if (!c || !c.account || !c.node || !c.type || !c.backend || (c.type !== 'node' && !c.vmid)) return null;
  return JSON.stringify([
    false,
    c.account ?? null,
    c.node,
    c.type,
    String(c.vmid ?? ''),
    c.backend,
    c.connectedAs ?? null,
  ]);
}
async function storageKey(scope) {
  try {
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(scope));
    return (
      'atlas.folders.v1.' + Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('')
    );
  } catch {
    return null;
  }
}
function folderPath(path) {
  return (
    typeof path === 'string' &&
    path.length <= 1024 &&
    path.startsWith('/') &&
    !/[\\\x00-\x1f\x7f]/u.test(path) &&
    path
      .slice(1)
      .split('/')
      .every((s) => s && s !== '.' && s !== '..')
  );
}

const maxHistory = ranges.folderHistory[1];
function savedFolders(value, limit) {
  // Bound the worst-case JSON escaping of a 1,024-character path. Read
  // older, larger histories even if the user just reduced their limit.
  if (!value || value.length > maxHistory * 6200) return [];
  let list;
  try {
    list = JSON.parse(value);
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  return list.slice(0, limit).filter((row) => {
    if (!Array.isArray(row) || row.length !== 2) return false;
    const [path, count] = row;
    if (!folderPath(path) || seen.has(path) || !Number.isSafeInteger(count) || count <= 0) return false;
    seen.add(path);
    return true;
  });
}

export function directoryState(getStore = () => localStorage, preferences = {}) {
  const { folderHistory, fileSort, fileDescending, showHidden } = personalSettings(preferences);
  let limit = folderHistory;
  let paths = [],
    at = -1,
    scope = null,
    key = null,
    memoryOnly = false,
    records = [];
  function shortcuts(path, remap) {
    if (!limit) return;
    if (key && !memoryOnly) {
      try {
        records = savedFolders(getStore().getItem(key), limit);
      } catch {
        memoryOnly = true;
      }
    }
    let changed = false;
    if (remap) {
      // Other panes may have visited a folder since our last navigation.
      // Update the latest saved records without counting a new visit.
      const next = new Map();
      for (const [old, visits] of records) {
        const name = remap(old);
        if (name !== old) changed = true;
        if (folderPath(name)) next.set(name, Math.max(visits, next.get(name) || 0));
      }
      records = [...next];
    } else if (path !== state.home && folderPath(path)) {
      const previous = records.find(([p]) => p === path)?.[1] || 0;
      records = [[path, Math.min(1000000, previous + 1)], ...records.filter(([p]) => p !== path)].slice(0, limit);
      changed = true;
    }
    if (changed && key && !memoryOnly) {
      try {
        if (records.length) getStore().setItem(key, JSON.stringify(records));
        else getStore().removeItem(key);
      } catch {
        memoryOnly = true;
      }
    }
    const candidates = records.filter(([p]) => p !== state.home);
    state.frequent = candidates
      .filter(([, n]) => n >= 2)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([p]) => p);
    state.recent = candidates.slice(0, 9).map(([p]) => p);
  }
  function editPaths(remap, basketHandled = false) {
    if (state.home) state.home = remap(state.home) || '/';
    const next = [];
    let index = -1;
    for (let i = 0; i < paths.length; i++) {
      const path = remap(paths[i]);
      if (path && path !== next.at(-1)) next.push(path);
      if (i === at) index = next.length - 1;
    }
    paths = next;
    at = index;
    shortcuts(null, remap);
    const basket = state.basket;
    if (!basket?.folder || basketHandled) return;
    const folder = remap(basket.folder);
    if (!folder) state.basket = null;
    else if (folder !== basket.folder) basket.folder = folder;
    else {
      const prefix = folder === '/' ? '/' : folder + '/';
      basket.items = basket.items.filter(({ name }) => remap(prefix + name) === prefix + name);
      if (!basket.items.length) state.basket = null;
    }
  }
  const state = {
    home: null,
    recent: [],
    frequent: [],
    selected: new Set(),
    basket: null,
    order: fileSort,
    direction: fileDescending ? -1 : 1,
    showHidden,
    query: '',
    async visit(path, index, context) {
      const next = folderScope(context);
      if (next !== scope) {
        scope = next;
        memoryOnly = false;
        key = state.home = state.basket = null;
        records = [];
        paths = [];
        at = -1;
        state.recent = [];
        state.frequent = [];
        state.selected.clear();
        if (scope) {
          const loaded = await storageKey(scope);
          if (scope !== next) return;
          key = loaded;
        }
      }
      const changed = paths[at] !== path;
      if (!state.home) state.home = context?.home || path;
      if (index !== undefined && paths[index] === path) at = index;
      else if (changed) {
        paths.splice(at + 1);
        paths.push(path);
        if (paths.length > 80) paths.shift();
        at = paths.length - 1;
      }
      if (changed) shortcuts(path);
      state.selected.clear();
      state.query = '';
    },
    historyLimit(value) {
      limit = personalSettings({ folderHistory: value }).folderHistory;
      // Turning shortcuts off pauses storage access. Preserve saved paths
      // until the user explicitly clears them, and keep back/forward working.
      records = records.slice(0, limit);
      state.recent = [];
      state.frequent = [];
      shortcuts(null);
    },
    clearFolders() {
      if (!limit) return;
      records = [];
      state.recent = [];
      state.frequent = [];
      if (key) {
        try {
          getStore().removeItem(key);
        } catch {
          memoryOnly = true;
        }
      }
    },
    removed(path) {
      // Apply a batch of confirmed deletions in one pass, including partial
      // results. Only match complete path components, never sibling prefixes.
      const removed = path instanceof Set ? path : new Set(Array.isArray(path) ? path : [path]);
      if (!removed.size) return;
      editPaths((name) => {
        for (let p = name; p; p = p.slice(0, p.lastIndexOf('/'))) {
          if (removed.has(p)) return null;
        }
        return name;
      });
    },
    moved(path, destination, basketHandled = false) {
      editPaths((name) => name === path || name.startsWith(path + '/')
        ? destination + name.slice(path.length) : name, basketHandled);
    },
    step(delta) {
      return { path: paths[at + delta], index: at + delta };
    },
    sort(key) {
      if (!['name', 'size', 'mtime', 'mode', 'owner'].includes(key)) return;
      state.direction = state.order === key ? -state.direction : 1;
      state.order = key;
    },
    rows(entries) {
      const query = state.query.toLowerCase();
      return entries
        .map((f, k) => ({ f, k }))
        .filter(({ f }) => (state.showHidden || !f.name.startsWith('.')) && f.name.toLowerCase().includes(query))
        .sort(
          ({ f: a }, { f: b }) =>
            (a.type !== 'dir') - (b.type !== 'dir') ||
            state.direction * (compareAttribute(state.order, a, b) || collate.compare(a.name, b.name)),
        );
    },
  };
  return state;
}
const collate = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const hasAttributes = ({ f }) => f.mode != null || f.uid != null || f.gid != null;
const owners = (f) => `${f.owner ?? f.uid ?? '—'}:${f.group ?? f.gid ?? '—'}`;
const bits = (f) => (f.mode == null ? -1 : f.mode & 0o7777);
function compareAttribute(key, a, b) {
  if (key === 'owner') return collate.compare(owners(a), owners(b));
  if (key === 'mode') return bits(a) - bits(b);
  if (key === 'name') return 0;
  return (a[key] || 0) - (b[key] || 0);
}

// The file type comes from stat, independently of whether Atlas can open it.
const kinds = { 1: 'p', 2: 'c', 4: 'd', 6: 'b', 8: '-', 10: 'l', 12: 's' };
const rwx = ['---', '--x', '-w-', '-wx', 'r--', 'r-x', 'rw-', 'rwx'];
function permissions(f) {
  if (f.mode == null) return '—';
  let text = kinds[f.mode >> 12] ?? (f.type === 'dir' ? 'd' : f.type === 'file' ? '-' : '?');
  for (const shift of [6, 3, 0]) {
    const triplet = rwx[(f.mode >> shift) & 7];
    const special = shift ? 's' : 't';
    const mask = shift === 6 ? 0o4000 : shift === 3 ? 0o2000 : 0o1000;
    text += f.mode & mask ? triplet.slice(0, 2) + (triplet[2] === 'x' ? special : special.toUpperCase()) : triplet;
  }
  return text;
}
function symbol(f) {
  if (f.type === 'dir') return 'Folder';
  if (/\.(png|webp|jpe?g|svg|gif|ico|avif|bmp|tiff)$/i.test(f.name)) return 'Image';
  if (/\.(zip|tar|gz|xz|rar|7z|zst|iso|deb|rpm)$/i.test(f.name)) return 'Archive';
  if (
    /\.(js|json|mjs|ts|jsx|py|sh|css|html|yaml|yml|xml|conf|toml|ini|go|php|c|rs|sql|java|rb|cpp)$/i.test(f.name)
  )
    return 'FileCode';
  if (/\.(txt|md|log|rtf|csv|pdf|docx?)$/i.test(f.name)) return 'FileText';
  return 'File';
}
export function makeExplorer({
  button,
  icon,
  i,
  esc,
  bytes,
  empty,
  join,
  parent,
  readOnly = () => false,
  windowsRoot = () => false,
  multi = false,
  canDelete = () => false,
  machineRoot = () => '',
  suffix = '',
  part = (name) => `id="${name}" data-part="${name}"`,
}) {
  const attr = (path) => 'data-folder="' + esc(path) + '"';
  const jump = (path, label, image, cwd) =>
    button(
      'folder',
      i(image, 16) + '<span>' + esc(label) + '</span>',
      'ex-link',
      attr(path) +
        ' title="' +
        esc(path) +
        '" aria-label="' +
        esc(label === path ? path : label + ', ' + path) +
        '" ' +
        (path === cwd ? 'aria-current="location"' : ''),
    );
  function places(cwd, v) {
    const recent = v.recent.filter((p) => !v.frequent.includes(p)).slice(0, 6);
    const shortcuts = [...v.frequent, ...recent];
    const label = (path) => {
      const leaf = path.split('/').at(-1);
      return shortcuts.some((p) => p !== path && p.split('/').at(-1) === leaf) ? path : leaf;
    };
    const group = (paths, name, image) =>
      paths.length ? '<h3>' + name + '</h3>' + paths.map((p) => jump(p, label(p), image, cwd)).join('') : '';
    return (
      '<h3>Locations</h3>' +
      (v.home === '/' ? '' : jump(v.home, 'Home', 'House', cwd)) +
      jump('/', 'File system', 'HardDrive', cwd) +
      group(v.frequent, 'Frequent folders', 'Star') +
      group(recent, 'Recent folders', 'Clock') +
      (shortcuts.length
        ? button(
            'clearFolders',
            'Clear history',
            'textbtn ex-clear-history',
            'title="Forget recent and frequent folders for this connection in this browser"',
          )
        : '')
    );
  }
  function frame(cwd, v) {
    let path = '';
    const parts = cwd.split('/').filter(Boolean);
    const crumbs =
      button(
        parts.length ? 'folder' : 'address',
        '<span>' + esc(machineRoot()) + '</span> /',
        'ex-root',
        attr('/') +
          ' aria-label="Root folder of ' +
          esc(machineRoot()) +
          '"' +
          (parts.length
            ? ' title="Open the root of this machine"'
            : ' aria-current="location" title="Select the full path"'),
      ) +
      parts
        .map((part, n) => {
          path += '/' + part;
          return (
            i('ChevronRight', 13) +
            button(
              n === parts.length - 1 ? 'address' : 'folder',
              esc(part),
              'ex-segment',
              attr(path) +
                ' title="' +
                esc(path) +
                '"' +
                (n === parts.length - 1 ? ' aria-current="location"' : ''),
            )
          );
        })
        .join('');
    return `<section class="card filelist" tabindex="-1" aria-label="Files in ${esc(cwd)}" aria-describedby="fileDropHint${suffix}">
      <div class="ex-nav">
        ${icon('older', 'ArrowLeft', 'Previous folder', v.step(-1).path ? '' : 'disabled')}
        ${icon('newer', 'ArrowRight', 'Next folder', v.step(1).path ? '' : 'disabled')}
        ${icon('up', 'ArrowUp', 'Parent directory', cwd === '/' ? 'disabled' : attr(parent(cwd)))}
        ${icon('reload', 'RefreshCw', 'Refresh folder')}
        <form ${part('browse')}>
          <div class="ex-path">${i('FolderOpen', 17)}<div class="ex-crumbs">${crumbs}</div>${icon('copyPath', 'Copy', 'Copy folder path')}</div>
          <input hidden aria-label="Current folder" name="path" value="${esc(cwd)}" autocomplete="off" spellcheck="false" required>
          <button type="submit" hidden class="thin">Go</button>
          ${icon('cancelAddress', 'X', 'Cancel path editing', 'hidden')}
        </form>
        <label class="ex-search">${i('Search', 16)}<input ${part('fileQuery')} aria-label="Search this folder" placeholder="Search folder" type="search" autocomplete="off"></label>
      </div>
      <div class="ex-actions">
        ${
          readOnly() || windowsRoot()
            ? ''
            : `${button('upload', i('Upload', 16) + 'Upload', 'primary', `aria-describedby="fileDropHint${suffix}"`)}
        ${typeof document !== 'undefined' && 'webkitdirectory' in document.createElement('input')
          ? button('uploadFolder', i('FolderInput', 16) + 'Upload folder', 'ex-tool', 'title="Upload folder" aria-label="Upload folder"') +
            `<input type="file" hidden multiple webkitdirectory ${part('folderIn')} aria-label="Select a folder to upload">`
          : ''}
        <input type="file" hidden multiple ${part('fileIn')} aria-label="Select files to upload">
        ${button('mkdir', i('FolderPlus', 16) + 'New folder', 'ex-tool', 'title="New folder"')}${button('new', i('FilePlus', 16) + 'New file', 'ex-tool', 'title="New file"')}${button('clipboard', i('ClipboardPaste', 15) + 'Paste files', 'ex-tool', 'title="Paste files from this device"')}
        ${button('trash', i('Trash2', 15) + 'Delete', 'ex-tool ex-delete', 'disabled title="Select files or folders to delete"')}`
        }
        <span class="ex-spacer"></span>
        ${windowsRoot() ? '' : button('toggleHidden', v.showHidden ? 'Hide dotfiles' : 'Show hidden', 'ex-tool')}
        <span class="ex-layout">${icon('listview', 'List', 'Details view')}${icon('gridview', 'Grid2x2', 'Icon view')}</span>
        ${button('disconnect', 'Disconnect', 'textbtn')}
      </div>
      <div class="ex-body">
        <div class="ex-places" role="navigation" aria-label="Folder shortcuts">${places(cwd, v)}</div>
        <div class="ex-main">
          <div ${part('exSelection')}></div>
          <div ${part('exHeader')}></div><div ${part('entries')}></div>
        </div>
      </div>
      <div class="ex-foot"><span ${part('exCount')}></span><span ${part('fileDropHint')}>${windowsRoot() ? 'Open a drive to browse files.' : readOnly() ? 'Read only' : 'Drop files to upload · Drag items into folders to move them'}</span></div>
    </section>`;
  }
  function selection(v, entries) {
    if (windowsRoot()) return '';
    const total = v.selected.size;
    const single = total === 1 && entries[[...v.selected][0]];
    const basket = v.basket;
    return (
      (total
        ? `<strong>${total} selected</strong>
      ${button('take', i('Download', 15) + (single?.type === 'file' ? 'Download' : 'Download ZIP'), 'ex-tool')}
      ${button('compress', i('Archive', 15) + 'Compress…', 'ex-tool', 'title="Create a ZIP, TAR or TAR.GZ archive"')}
      ${single?.type === 'file' && archiveType(single.name) ? button('extract', i('FolderOpen', 15) + 'Extract…', 'ex-tool',
        readOnly() ? 'disabled title="Extraction creates a new folder. This connection is read-only."' : '') : ''}
      ${
        readOnly()
          ? ''
          : `${button('cut', i('Scissors', 15) + 'Cut', 'ex-tool')}
      ${button('duplicate', i('Copy', 15) + 'Copy', 'ex-tool')}`
      }
      ${button('transfer', i('FolderInput', 16) + 'Copy across machines', 'ex-tool')}
      ${readOnly()
        ? `<button type="button" class="ex-tool ex-delete" disabled>${i('Trash2', 15)}Delete · Read only</button>`
        : [...v.selected].every((k) => canDelete(entries[k]))
          ? button('deleteSelected', i('Trash2', 15) + 'Delete', 'ex-tool ex-delete')
          : ''}
      ${icon('deselect', 'X', 'Clear selection')}`
        : '') +
      (basket
        ? `<div class="ex-clipboard">${button('paste', i('ClipboardPaste', 16) + 'Paste ' + basket.items.length + ' here', 'thin')}
        <small>${basket.mode === 'copy' ? 'Copy' : 'Move'} from ${esc(basket.folder)}</small>
        ${icon('release', 'X', 'Clear file clipboard')}</div>`
        : '')
    );
  }
  function heading(v, rows) {
    const col = (key, label) =>
      button(
        'sort',
        label + (v.order === key ? i(v.direction > 0 ? 'ArrowUp' : 'ArrowDown', 12) : ''),
        'ex-sort',
        'data-order="' + key + '"',
      );
    const details = rows.some(hasAttributes) ? col('mode', 'Permissions') + col('owner', 'Owner & group') : '';
    return `<div class="ex-columns"><input type="checkbox" aria-label="Select all matching items" ${part('exAll')} ${rows.length && !windowsRoot() ? '' : 'disabled'}>${col('name', 'Name')}${col('size', 'Size')}${col('mtime', 'Modified')}${details}<span></span></div>`;
  }
  function attributes(f) {
    const symbol = permissions(f);
    const octal = f.mode == null ? '' : bits(f).toString(8).padStart(4, '0');
    const label = `Permissions ${symbol} ${octal} · Owner ${f.owner ?? ''} (UID ${f.uid ?? 'unknown'}) · Group ${f.group ?? ''} (GID ${f.gid ?? 'unknown'})`;
    return `<samp class="ex-access" title="${esc(label)}" aria-label="${esc(label)}"><code>${symbol} <b>${octal}</b></code><bdi>${esc(owners(f))}</bdi></samp>`;
  }
  function items(v, rows, cwd, tiles, hiddenCount = 0) {
    const details = rows.some(hasAttributes);
    const drives = windowsRoot();
    return (
      rows
        .map(({ f, k }) => {
          const dir = f.type === 'dir',
            regular = f.type === 'file',
            openable = dir || regular,
            movable = openable && !drives;
          const key = 'data-key="' + k + '"',
            image = symbol(f);
          const meta = drives ? 'Drive' : dir ? 'Folder' : regular ? bytes(f.size) : 'Special';
          const selected = movable && v.selected.has(k);
          return `<div class="filerow ${selected ? 'picked' : ''}" ${key} draggable="${movable && (!readOnly() || multi)}" ${drives ? 'data-drive' : ''} ${dir ? attr(join(cwd, f.name)) : ''} ${regular && !readOnly() && archiveType(f.name) ? 'data-extract' : ''}>
        <input type="checkbox" data-pick="${k}" aria-label="Select ${esc(f.name)}" ${selected ? 'checked' : ''} ${movable ? '' : 'disabled'}>
        ${button('open', i(image, tiles ? 40 : 19) + '<span>' + esc(f.name) + '</span><small>' + meta + '</small><time>' + (f.mtime ? new Date(f.mtime * 1000).toLocaleDateString() : '') + '</time>' + (details ? attributes(f) : ''), 'fileline ex-' + image, key + ' title="' + esc(f.name) + '"' + (openable ? '' : ' disabled'))}
        <div class="fileactions">${movable ? icon('get', 'Download', (dir ? 'Download ZIP of ' : 'Download ') + f.name, key) + icon('transfer', 'FolderInput', 'Copy ' + f.name + ' to another machine', key) + (readOnly() ? '' : icon('copy', 'Copy', 'Copy ' + f.name, key)) : ''}
        ${movable && !readOnly() ? button('move', i('MoveRight', 16), 'ib', key + ' title="Rename or move" aria-label="Rename or move ' + esc(f.name) + '"') : ''}
        ${movable && !readOnly() && canDelete(f) ? button('delete', i('Trash2', 16) + '<b>Delete</b>', 'ib ex-delete', key + ' title="Delete ' + esc(f.name) + '" aria-label="Delete ' + esc(f.name) + '"') : ''}</div>
      </div>`;
        })
        .join('') ||
      empty(
        hiddenCount
          ? (v.query ? 'No visible matches.' : 'Only hidden items in this folder.') + ' Choose “Show hidden” to see dotfiles.'
          : v.query
            ? 'No matching items'
            : drives
              ? 'No available drives.'
              : readOnly()
                ? 'This folder is empty.'
                : 'This folder is empty. Drop files here or choose Upload.',
      )
    );
  }
  return { frame, places, selection, heading, items };
}
