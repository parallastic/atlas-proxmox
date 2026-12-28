import { checkEntryCount } from './archive-limits.js';
import { safeComponent, checkTransferPath } from './file-tree.js';

const unreadable = () => Error('Could not read the entire selection. Check access and choose it again.');
function child(parent, name) {
  if (!safeComponent(name)) throw Error('Choose files and folders with safe names.');
  const path = parent ? parent + '/' + name : name;
  checkTransferPath('/' + path);
  return path;
}

// Keep the actual File references. Walking a directory must not load its bytes.
function selection(progress) {
  const roots = new Map(), paths = new Map();
  const room = count => checkEntryCount(paths.size + count);
  function add(path, kind, contents) {
    if (paths.has(path)) {
      if (kind === 'parent' && paths.get(path)) return;
      throw Error('The selection contains duplicate or conflicting paths.');
    }
    room(1);
    const directory = kind !== 'file';
    if (!directory && (!(contents instanceof File) || contents.name !== path.slice(path.lastIndexOf('/') + 1) ||
      !Number.isSafeInteger(contents.size) || contents.size < 0)) throw unreadable();
    paths.set(path, directory);
    if (paths.size === 1 || paths.size % 100 === 0) progress?.(paths.size);
    const slash = path.indexOf('/');
    if (slash === -1) {
      roots.set(path, directory ? { name: path, type: 'dir', size: 0, tree: [] } : contents);
      return;
    }
    const root = roots.get(path.slice(0, slash));
    const relative = path.slice(slash + 1);
    if (directory) root.tree.push({ relative, directory, size: 0 });
    else {
      root.size += contents.size;
      if (!Number.isSafeInteger(root.size)) throw unreadable();
      root.tree.push({ relative, directory, size: contents.size, contents });
    }
  }
  return { add, room, items: () => [...roots.values()] };
}

// A directory input reports only files. Reconstruct shared parents once.
export function pickedFolders(files) {
  checkEntryCount(files.length);
  const plan = selection();
  for (const file of files) {
    const relative = file?.webkitRelativePath;
    if (typeof relative !== 'string' || !relative.includes('/'))
      throw Error('Folder paths are missing. Try dropping the folder instead.');
    checkTransferPath('/' + relative);
    const parts = relative.split('/');
    let path = '';
    for (const part of parts.slice(0, -1)) {
      path = child(path, part);
      plan.add(path, 'parent');
    }
    plan.add(child(path, parts.at(-1)), 'file', file);
  }
  const items = plan.items();
  if (!items.length) throw Error('No files selected. Drop a folder to include empty folders.');
  return items;
}

export async function droppedItems(dataTransfer, check = () => {}, progress) {
  check();
  // DataTransfer is protected once the event returns. Capture every top-level
  // handle and the plain file fallback before yielding to the first reader.
  checkEntryCount(dataTransfer.files?.length);
  const files = Array.from(dataTransfer.files || []);
  const entries = Array.from(dataTransfer.items || [])
    .filter((item) => item.kind !== 'string')
    .map((item) => item.webkitGetAsEntry?.());
  const plan = selection(progress);
  if (!entries.some(Boolean)) {
    if ((entries.length && entries.length !== files.length) ||
      (!files.length && dataTransfer.types?.includes('Files'))) throw unreadable();
    plan.room(files.length);
    for (const file of files) {
      check();
      plan.add(child('', file?.name), 'file', file);
    }
  } else {
    if (entries.some((entry) => !entry) || files.length > entries.length) throw unreadable();
    await walk(entries, '');
  }
  check();
  return plan.items();

  async function walk(rows, parent) {
    plan.room(rows.length);
    for (const entry of rows) {
      check();
      const path = child(parent, entry?.name);
      if ((entry.isFile === true) === (entry.isDirectory === true)) throw unreadable();
      if (entry.isFile === true) {
        const file = await new Promise((resolve, reject) => entry.file(resolve, () => reject(unreadable())));
        check();
        plan.add(path, 'file', file);
      } else {
        plan.add(path, 'dir');
        const reader = entry.createReader();
        // Browsers may return only 100 entries per call. Only [] signals EOF.
        for (;;) {
          check();
          const page = await new Promise((resolve, reject) => reader.readEntries(resolve, () => reject(unreadable())));
          check();
          if (!Array.isArray(page)) throw unreadable();
          if (!page.length) break;
          await walk(page, path);
        }
      }
    }
  }
}
