import { checkEntryCount } from './archive-limits.js';

export function safeComponent(name) {
  return typeof name === 'string' && name.trim() && name !== '.' && name !== '..' &&
    name.isWellFormed() && !/[\\/\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069\ufffd]/u.test(name);
}

// The longest supported remote path is 4,096 UTF-8 bytes. Stop recursive
// scans at this boundary even if the optional item cap is off.
const encoder = new TextEncoder();
export function checkTransferPath(path) {
  if (path.length > 4096 || (path.length * 3 > 4096 && encoder.encode(path).length > 4096))
    throw Error('The file path is too long. Choose a shorter path.');
}

export function under(path, root, windows = false) {
  if (windows) {
    path = path.toLowerCase();
    root = root.toLowerCase();
  }
  return path === root || path.startsWith(root + '/');
}

// Take a complete inventory before any mutation. Every path component comes
// from a listing, never from a shell command or an interpreted relative path.
// Parents precede their children so reverse order is safe for empty rmdir.
export async function filePlan(folder, items, { list, check, progress, deleting = false }) {
  const plan = [];
  async function walk(rows, from) {
    if (!Array.isArray(rows)) throw Error('Missing folder listing. Refresh before retrying.');
    checkEntryCount(rows.length + plan.length);
    const seen = new Set();
    for (const item of rows) {
      check();
      if (!safeComponent(item?.name) || seen.has(item.name))
        throw Error('A name is unsafe or repeated. Refresh the source folder.');
      seen.add(item.name);
      const relative = from ? from + '/' + item.name : item.name;
      const path = (folder === '/' ? '' : folder) + '/' + relative;
      checkTransferPath(path);
      checkEntryCount(plan.length + 1);
      if (!['file', 'dir'].includes(item.type))
        throw Error('Links and special entries are unsupported. Check ' + path + '.');
      const directory = item.type === 'dir';
      if (!directory && deleting && (!Number.isSafeInteger(item.size) || item.size < 0 || !Number.isSafeInteger(item.mtime)))
        throw Error('Missing file information. Refresh before deleting ' + path + '.');
      plan.push({ path, relative, directory, item });
      if (!directory) continue;
      progress('Checking ' + path);
      const info = await list(path);
      check();
      if (info?.cwd !== path || info.incomplete)
        throw Error('Incomplete or redirected folder. Refresh before continuing with ' + path + '.');
      await walk(info.entries, relative);
    }
  }
  await walk(items, '');
  check();
  return plan;
}

export function samePlan(before, after) {
  if (before.length !== after.length) return false;
  const rows = new Map(before.map(row => [row.path, row.item]));
  return after.every(({path, item}) => {
    const original = rows.get(path);
    return original && original.type === item.type && original.size === item.size && original.mtime === item.mtime;
  });
}

export function countItems(plan) {
  const folders = plan.reduce((n, row) => n + Number(row.directory), 0);
  const files = plan.length - folders;
  return [files && (files + (files === 1 ? ' file' : ' files')),
    folders && (folders + (folders === 1 ? ' folder' : ' folders'))].filter(Boolean).join(' and ');
}

// Do not insert the entire selection into the dialog. All paths, including
// hidden files and empty directories, remain reviewable before confirmation.
export function reviewPaths(plan) {
  const form = document.createElement('form');
  form.className = 'ex-review-paths';
  const size = 100;
  let start = 0;
  const show = () => {
    const page = plan.slice(start, start + size);
    const paths = document.createElement('pre');
    paths.tabIndex = 0;
    paths.textContent = page.map(row => row.path + (row.directory ? '/' : '')).join('\n');
    form.replaceChildren(paths);
    if (plan.length <= size) return;
    const button = (text, delta) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'thin';
      b.textContent = text;
      b.disabled = start + delta < 0 || start + delta >= plan.length;
      b.onclick = () => { start += delta; show(); form.querySelector('pre').focus(); };
      return b;
    };
    form.append(button('Previous', -size), ' ' + (start + 1) + '–' + (start + page.length) + ' of ' + plan.length + ' ',
      button('Next', size));
  };
  show();
  return form;
}

// A clipboard entry owns its descendants. Removing a folder from the queue
// cannot accidentally turn its remaining children into loose top-level files.
export function groupPlan(plan, perFile, totalLimit = Infinity) {
  checkEntryCount(plan.length);
  const groups = [];
  let total = 0, parent;
  for (const {path, relative, directory, item} of plan) {
    const size = directory ? 0 : item.size;
    if (!Number.isSafeInteger(size) || size < 0 || size > perFile)
      throw Error('File exceeds this connection’s size limit or has an unknown size. Check ' + path + '.');
    total += size;
    if (!Number.isSafeInteger(total) || total > totalLimit)
      throw Error('These items exceed the total clipboard transfer limit.');
    if (!relative.includes('/')) {
      parent = { name: item.name, size, path, ...(directory && { tree: [] }) };
      groups.push(parent);
    } else {
      parent.tree.push({ relative: relative.slice(parent.name.length + 1), directory, size, path });
      parent.size += size;
    }
  }
  return groups;
}

export const entryCount = items => items.reduce((n, item) => n + 1 + (item.tree?.length || 0), 0);
export const tooLarge = (item, limit) => item.tree
  ? item.tree.some(row => row.size > limit)
  : item.size > limit;

export function checkDestination(folder, items, vm) {
  checkEntryCount(entryCount(items));
  const windows = vm && /^\/[A-Za-z]:($|\/)/.test(folder);
  const seen = new Set();
  const check = name => {
    const path = (folder === '/' ? '' : folder) + '/' + name;
    if (!name.split('/').every(s => safeComponent(s) && encoder.encode(s).length <= 255 &&
        (!windows || (!/[<>:"|?*]|[. ]$/.test(s) &&
          !/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(s)))))
      throw Error('Unsupported destination name. Check ' + name + '.');
    if (vm ? path.length > (windows ? 248 : 1024) : encoder.encode(path).length > 4096)
      throw Error('The destination path is too long. Check ' + name + '.');
    const key = windows ? name.toLowerCase() : name;
    if (seen.has(key)) throw Error('Duplicate destination. Check ' + name + '.');
    seen.add(key);
  };
  for (const item of items) {
    if (!safeComponent(item.name)) throw Error('Invalid destination name.');
    check(item.name);
    for (const child of item.tree || []) check(item.name + '/' + child.relative);
  }
}
