import { reveal, captureSize, pageMotion, settlePage } from './motion.js';
import { trackActivity } from './activity.js';
import { createReleaseNotice } from './release.js';
import { isOwner, hasHostAccess, canReadErrors, hostName, canUseSudo } from './access.js';
import { showDiskGrowth } from './disk-growth.js';
import { canRecover, showRecovery } from './recovery.js';
import { showOperations, showMetric, showCapacity, connectHost } from './operations.js';
import { showHostAccess } from './host-access.js';
import { showFilePermissions } from './file-permissions.js';
import { createPanels } from './panels.js';
import { editMachine, machineBusy as editorBusy, machineDirty as editorDirty, canLeaveMachine as canLeaveEditor } from './machine.js';
import { openProvision, provisionDirty, provisionBusy, canLeaveProvision } from './provision.js';
import { createDock, pinKeyFor } from './dock.js';
import { renderConsoleTree } from './console-tree.js';
import { installContext, dismissContext, showDockOptions } from './context.js';
import { showServices } from './services.js';
import { showReport, showAddresses, showSpace, clearUpdates } from './health.js';
import { showStorage, clearStorage } from './storage.js';
import { installDialogs, dismissDialogs, ask } from './dialogs.js';
import { createWorkspace } from './consoles.js';
import { createUploads, uploadDisc } from './uploads.js';
import { createTools } from './tools.js';
import { icon as i } from './icons.js';
import { rack } from './rack.js';

const $ = (s) => document.querySelector(s),
  root = $('#root'),
  overlay = $('#overlay'),
  confirmBox = $('#confirm');

const machineBusy = (dialog) => editorBusy(dialog) || provisionBusy(dialog);
const machineDirty = (dialog) => editorDirty(dialog) || provisionDirty(dialog);
const canLeaveMachine = async (dialog) => (await canLeaveEditor(dialog)) && canLeaveProvision(dialog);
const esc = (v) =>
  String(v ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
const cap = (v) => String(v || '').replace(/^./, (c) => c.toUpperCase());
const clamp = (v) => Math.max(0, Math.min(100, v || 0));
const pct = (part, total) => (total ? (100 * part) / total : null);
const fmtPct = (n, d = 1) =>
  Number.isFinite(n) ? (n > 0 && n < 0.01 ? '<0.01%' : Number(n.toFixed(n > 0 && n < 1 ? 2 : d)) + '%') : '—';
const bytes = (n, d = 1) => {
  if (!Number.isFinite(n) || n < 0) return '—';
  let k = 0;
  while (n >= 1024 && k < 5) {
    k++;
    n /= 1024;
  }
  return Number(n.toFixed(d)) + ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'][k];
};
const uptime = (t) => {
  if (!t) return '—';
  const n = Math.floor(t / 60),
    h = Math.floor(n / 60),
    d = Math.floor(h / 24);
  return d ? `${d}d ${h % 24}h` : h ? `${h}h ${n % 60}m` : n ? `${n}m` : `${Math.round(t)}s`;
};
const age = (t) => {
  const m = Math.max(0, Math.floor((Date.now() / 1000 - t) / 60));
  return m < 1
    ? 'Now'
    : m < 60
      ? m + 'm ago'
      : m < 1440
        ? Math.floor(m / 60) + 'h ago'
        : Math.floor(m / 1440) + 'd ago';
};
function read(k, d) {
  try {
    return JSON.parse(localStorage.getItem('atlas.' + k) ?? 'null') ?? d;
  } catch {
    return d;
  }
}
function save(k, v) {
  try {
    localStorage.setItem('atlas.' + k, JSON.stringify(v));
  } catch {}
}
const atlasVersion = '4.8.2';
const brand = () => `<span class="brand"><img src="./logo.svg" alt="">Atlas${canReport()
  ? btn('atlasRelease', 'v' + atlasVersion, 'atlas-version', 'aria-label="Atlas ' + atlasVersion + ' · Check for updates" title="Atlas updates"')
  : `<small class="atlas-version">v${atlasVersion}</small>`}</span>`;
const pages = {
  overview: ['LayoutDashboard', 'Overview'],
  guests: ['Boxes', 'Containers & VMs'],
  consoles: ['SquareTerminal', 'Consoles'],
  files: ['FolderOpen', 'File explorer'],
  services: ['Activity', 'Services'],
  startup: ['ListRestart', 'Startup'],
  storage: ['HardDrive', 'Storage'],
  health: ['ShieldCheck', 'Health & backups'],
  errors: ['TriangleAlert', 'Error logs'],
  updates: ['ArrowDownToLine', 'Updates'],
  tasks: ['History', 'Task history'],
  users: ['UserRound', 'Users'],
  cluster: ['Server', 'Cluster'],
  network: ['Network', 'Network'],
  firewall: ['ShieldCheck', 'Firewall'],
  system: ['ServerCog', 'Node services'],
};
const periods = { hour: '1H', day: '24H', week: '7D', month: '30D', year: '1Y' };
const actions = {
  start: ['Play', 'Start'],
  shutdown: ['Power', 'Shut down'],
  reboot: ['RotateCw', 'Restart'],
  reset: ['Zap', 'Hard reset'],
};
let config = { powerEnabled: false, protectedIds: [] },
  user = '',
  resources = [],
  tasks = [],
  historyData = [],
  taskError = '',
  historyError = '',
  currentNode = '',
  page = 'overview',
  mode = 'usage',
  period = 'hour',
  timer,
  toastTimer,
  refreshed = 0,
  taskTime = 0,
  chartTime = 0,
  chartNode = '',
  serviceFocus = null,
  busy = false,
  seq = 0,
  detailVersion = 0,
  detailGuest = null,
  activeHistory = [],
  pending = false;
const refreshOptions = {
  1: 'Live · 1 second',
  5: '5 seconds',
  10: '10 seconds',
  30: '30 seconds',
  60: '1 minute',
  120: '2 minutes',
};
function refreshRate(value) {
  if (value === 0 || value === '0') return 0;
  return (typeof value === 'number' || typeof value === 'string') && Object.hasOwn(refreshOptions, value)
    ? Number(value)
    : 30;
}
let pinned = [],
  interval = refreshRate(read('refresh', 30)),
  light = read('light', false),
  collapsed = read('collapsed', false);
let filters = defaults();
function defaults() {
  return { search: '', kind: 'all', state: 'all', order: 'vmid', dir: 1 };
}
function theme() {
  document.documentElement.dataset.theme = light ? 'light' : 'dark';
  save('light', light);
}
theme();
function toast(msg) {
  const n = $('#notice');
  n.textContent = msg;
  n.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => n.classList.remove('visible'), 3400);
}
function btn(action, html, cls = '', more = '') {
  return `<button type="button" class="${cls}" data-action="${action}" ${more}>${html}</button>`;
}
function ib(action, ico, label, cls = '', more = '') {
  return btn(action, i(ico), `ib ${cls}`, `aria-label="${esc(label)}" title="${esc(label)}" ${more}`);
}
function link(label, cls = '', suffix = '') {
  return config.nativeUrl
    ? `<a class="${cls}" href="${esc(config.nativeUrl + suffix)}" target="_blank" rel="noopener noreferrer">${label} ${i('ExternalLink', 15)}</a>`
    : '';
}
const empty = (text) => `<div class="empty">${i('Inbox', 22)}<span>${esc(text)}</span></div>`;
const stateBadge = (s) =>
  `<span class="status ${['running', 'online', 'available'].includes(s) ? 'ok' : ''}"><b></b>${esc(cap(s || 'unknown'))}</span>`;
const typeIcon = (g) => i(g.type === 'node' ? 'Server' : g.type === 'qemu' ? 'Monitor' : 'Box', 17);
const displayName = (g) => g.name || `${g.type === 'qemu' ? 'VM' : 'LXC'} ${g.vmid}`;
const nodes = () => resources.filter((r) => r.type === 'node');
const scoped = () => resources.filter((r) => r.node === currentNode);
const guests = () => scoped().filter((r) => ['qemu', 'lxc'].includes(r.type));
const guestsById = (id) => resources.find((g) => g.vmid === Number(id));
const stores = () => scoped().filter((r) => r.type === 'storage');
const taskList = () => {
  const single = nodes().length < 2;
  return tasks.filter((t) => t.node === currentNode || (!t.node && single));
};
const reports = ['health', 'startup', 'errors', 'updates'];
const opsPages = ['cluster', 'network', 'firewall', 'system'];
let hiddenPages = new Set(),
  hostRevision = 0;
const sidebarKey = () => 'sidebar.' + user;
const pageAllowed = (key) =>
  key in pages &&
  (canReport() ||
    (!reports.includes(key) && !opsPages.includes(key)) ||
    (canHost() && ['updates', 'cluster'].includes(key)) ||
    (key === 'errors' && canUseSudo(helpers)));
let logScope = null;
const canReport = () => isOwner(helpers);
const canHost = () => hasHostAccess(helpers);
function setCapacity(rows) {
  if (!Array.isArray(rows)) return;
  for (const [index, s] of stores().entries()) {
    const info = rows.find((r) => r.storage === s.storage);
    if (!Number.isFinite(info?.avail)) continue;
    s.avail = info.avail;
    const txt = $('[data-capacity="' + index + '"]');
    if (txt) txt.textContent = bytes(s.avail) + ' available';
  }
}
const activity = trackActivity({ request, login, read, save });
const helpers = {
  provisionComplete,
  knownAddresses,
  canHostShell: (name) =>
    config.consoleEnabled &&
    config.nodeShellEnabled !== false &&
    nodes().some((n) => n.node === name && n.status === 'online'),
  hostShell(name) {
    const id = 'node:' + name;
    go('consoles', { node: name, tile: desk.primaryId(id) ?? id });
    desk.add({ vmid: id });
  },
  connectNode: (name, ready) => connectHost(name, helpers, ready),
  isNodeConnected: async (node) => !!(await request('/api/host-session', { node })).connected,
  infrastructureFocus: () => trail[position]?.infrastructureFocus,
  setInfrastructureFocus: (focus) => {
    if (trail[position]) trail[position].infrastructureFocus = focus;
  },
  backupLayout: () =>
    config.persistWorkspace === false ? tabBackupLayout : read('backups.view.' + user, null),
  setBackupLayout: (value) => {
    if (config.persistWorkspace === false) tabBackupLayout = value;
    else save('backups.view.' + user, value);
  },
  getDock: () => dock.current(),
  restoreDock: (ids, side) => dock.restore(ids, side),
  returnToConsole,
  idleMinutes: activity.get,
  setIdleMinutes: activity.set,
  startupDrafts: new Map(),
  setCapacity,
  browseStorage: (node, storage) => uploads.browse(node, storage),
  nodes,
  uptime,
  fmtPct,
  pct,
  facts,
  stateBadge,
  displayName,
  metricsInterval: () => (interval === 1 ? 1000 : 5000),
  hostRevision: () => hostRevision,
  hostPolicyChanged() {
    hostRevision++;
    desk.refresh();
    shell();
  },
  hostConnected: (node) => {
    hostRevision++;
    clearStorage(node);
    clearUpdates(node);
  },
  taskName,
  age,
  openErrors(g, options) {
    if (!g || !canReadErrors(helpers, g)) return;
    if (overlay.open) overlay.close();
    const tile = page === 'consoles' && consoleFor(g);
    if (tile) return panels.errors({ ...g, consoleId: tile.vmid }, options);
    expandErrors(g);
  },
  examineSpace(g) {
    return showSpace(g, helpers);
  },
  i,
  esc,
  btn,
  ib,
  bytes,
  toast,
  request,
  config: () => config,
  stores,
  currentNode: () => currentNode,
  refresh,
  modal,
  overlay,
  empty,
  guests: () => resources.filter((g) => g.vmid),
  target,
  user: () => user,
  link,
  select,
  showGuest,
  openMachine,
  canMachine,
  login,
  go,
  consoleChanged,
  fileClipboard: {},
  taskDetail,
  fileNavChanged,
  consoleSelected,
  uploadDisc: (options) => {
    const account = user;
    return uploadDisc((path, body) => {
      if (!account || user !== account) throw Error('Account changed. Transfer stopped.');
      return request(path, body);
    }, options);
  },
  openFiles: (...args) => panels.files(...args),
  canClosePanel: (id, quiet) => panels.canClose(id, quiet),
};
const desk = createWorkspace(helpers),
  releases = createReleaseNotice(helpers, desk, atlasVersion),
  dock = createDock({
    desk,
    page: () => page,
    user: () => user,
    config: () => config,
    read,
    save,
    toast,
    i,
    ib,
    changed: consoleChanged,
    jump: returnToConsole,
    expanded: () => trail[position]?.expanded,
    goFiles: () => go('files'),
    showFiles: () => mainTools.files(),
  }),
  uploads = createUploads(helpers),
  mainTools = createTools({
    ...helpers,
    fileNode: () => (nodes().length > 1 ? currentNode : ''),
    fileNavChanged: () => {
      if (tools === mainTools) fileNavChanged();
    },
  }),
  panels = createPanels(helpers, desk, {
    page: () => page,
    canReport: (g) => g.type !== 'node' && canReadErrors(helpers, g),
    expandErrors,
    selectTools(value) {
      const next = value || mainTools;
      if (tools !== next) {
        tools = next;
        fileDepth = tools.fileDepth();
        restoringFolder = false;
      }
      syncArrows();
    },
    changed: fileNavChanged,
    read,
    save,
  });
let tools = mainTools,
  tabBackupLayout = null;
function destroyFiles() {
  helpers.startupDrafts.clear();
  tabBackupLayout = null;
  panels.destroy();
  mainTools.destroy();
  clearStorage();
  clearUpdates();
  logScope = null;
  tools = mainTools;
}

// History stores opaque indices only. The signed-in tab owns the view data,
// and walking the history can only select screens or existing console tiles.
let trail = [],
  position = 0,
  navId = '',
  nativeHistory = false,
  consoleGroup = read('consoleGroup', true);
// File history stays on this connection. Browser entries contain only page
// and relative step numbers, never machine names, paths or file contents.
let folderStep = 0,
  fileDepth = 0,
  restoringFolder = false;
function filesVisible() {
  return !!user && !!panels.visibleFile();
}
function fileTarget() {
  const el = panels.visibleFile();
  return (
    !!el &&
    (page === 'files' ||
      el.matches(':hover') ||
      el.contains(document.activeElement) ||
      !!el.closest('.panel-current'))
  );
}
function expandErrors(g) {
  if (!g || !canReadErrors(helpers, g)) return;
  logScope = target(g);
  go('errors', { node: g.node });
}
function mountFiles() {
  const el = $('#files');
  panels.mount(el);
  mainTools.mount(el);
  el.querySelector('.ex-title').insertAdjacentHTML(
    'beforeend',
    ib('dockOptions', 'Pin', 'Pin file explorer', 'ac-pin', 'data-id="files"'),
  );
}
function fileNavChanged() {
  if (!filesVisible()) return;
  const depth = tools.fileDepth();
  const delta = depth - fileDepth;
  fileDepth = depth;
  if (restoringFolder) {
    restoringFolder = false;
  } else if (
    nativeHistory &&
    history.state?.atlas === navId &&
    history.state.position === position &&
    !overlay.open
  ) {
    if (delta > 0) {
      trail.splice(position + 1);
      folderStep++;
      writeMarker();
    } else if (delta < 0 && folderStep > 0) {
      const move = Math.min(-delta, folderStep);
      folderStep -= move;
      history.go(-move);
    }
  }
  syncArrows();
}
function stepInside(delta) {
  if (!filesVisible() || document.querySelector('dialog[open]')) return false;
  return tools.navFiles(delta);
}
function browsingKey(e) {
  if (
    !fileTarget() ||
    e.defaultPrevented ||
    e.target.closest?.('.ac-output,dialog') ||
    e.ctrlKey ||
    e.metaKey ||
    e.shiftKey
  )
    return;
  const delta =
    e.key === 'BrowserBack' || (e.altKey && e.key === 'ArrowLeft')
      ? -1
      : e.key === 'BrowserForward' || (e.altKey && e.key === 'ArrowRight')
        ? 1
        : 0;
  if (delta && stepInside(delta)) {
    e.preventDefault();
    e.stopPropagation();
  }
}
document.addEventListener('keydown', browsingKey);
let sideButton;
document.addEventListener(
  'mousedown',
  (e) => {
    if (e.button !== 3 && e.button !== 4) return;
    const delta = e.button === 3 ? -1 : 1;
    sideButton = undefined;
    if (filesVisible() && e.target.closest?.('.file-root') && tools.canNavigateFiles(delta)) {
      e.preventDefault();
      sideButton = delta;
    }
  },
  true,
);
document.addEventListener(
  'mouseup',
  (e) => {
    if (e.button !== 3 && e.button !== 4) return;
    if (sideButton === (e.button === 3 ? -1 : 1)) {
      e.preventDefault();
      stepInside(sideButton);
    }
    sideButton = undefined;
  },
  true,
);
document.addEventListener(
  'auxclick',
  (e) => {
    if ((e.button === 3 || e.button === 4) && e.target.closest?.('.file-root') && filesVisible())
      e.preventDefault();
  },
  true,
);

function writeMarker(replace = false) {
  try {
    history[replace ? 'replaceState' : 'pushState']({ atlas: navId, position, folder: folderStep }, '');
    history.scrollRestoration = 'manual';
    nativeHistory = true;
  } catch {
    nativeHistory = false;
  }
}
function beginHistory() {
  navId = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
  position = 0;
  trail = [{ page, node: currentNode, filters, guest: null, tile: null, y: 0 }];
  writeMarker(true);
}
function arrows() {
  return `<div class="navhistory">${ib('back', 'ChevronRight', 'Back')}${ib('forward', 'ChevronRight', 'Forward')}</div>`;
}
function syncArrows() {
  for (const b of document.querySelectorAll('.navhistory button')) {
    const back = b.dataset.action === 'back';
    const folders = filesVisible() && !overlay.open && tools.canNavigateFiles(back ? -1 : 1);
    b.disabled = !folders && (back ? position === 0 : position >= trail.length - 1);
    b.title = folders ? (back ? 'Previous folder' : 'Next folder') : back ? 'Back' : 'Forward';
  }
}
function remember(next, { node = currentNode, guest = null, tile = null, expanded = false } = {}) {
  const here = trail[position];
  if (
    !here ||
    (next === here.page &&
      here.node === node &&
      here.guest === guest &&
      here.tile === tile &&
      (here.expanded || false) === expanded)
  )
    return;
  here.filters = { ...filters };
  here.y = window.scrollY;
  folderStep = 0;
  restoringFolder = false;
  trail.splice(++position);
  trail.push({
    page: next,
    expanded,
    node,
    guest,
    tile,
    filters: next === page && node === currentNode ? { ...filters } : defaults(),
    y: next === page ? window.scrollY : 0,
  });
  writeMarker();
  syncArrows();
}
function moveHistory(direction) {
  if (!trail[position + direction]) return;
  if (nativeHistory && history.state?.atlas === navId && history.state.position === position)
    history.go(direction);
  else restore(position + direction);
}
function restore(index) {
  if (!user || !trail[index]) return;
  const old = trail[position],
    entry = trail[index];
  old.filters = { ...filters };
  old.y = window.scrollY;
  position = index;
  const changed = entry.node !== currentNode && nodes().some((n) => n.node === entry.node);
  if (changed) changeNode(entry.node);
  page = entry.page;
  filters = { ...entry.filters };
  $('.layout')?.classList.remove('open');
  detailVersion++;
  detailGuest = null;
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
  shell();
  render(true);
  scrollTo(0, entry.y);
  if (page === 'consoles') {
    if (entry.tile && desk.list().some((t) => String(t.vmid) === String(entry.tile))) desk.jump(entry.tile);
    else desk.grid();
  }
  refreshOnEntry(changed);
  if (entry.guest) showGuest(guestsById(entry.guest), true);
}
window.addEventListener('popstate', async (event) => {
  if (!user) return;
  if (overlay.open && (machineDirty(overlay) || machineBusy(overlay)) && event.state?.atlas === navId) {
    const oldKey = navId;
    if (!(await canLeaveMachine(overlay))) {
      if (oldKey === navId)
        history.go(position - event.state.position + folderStep - (event.state.folder || 0));
      return;
    }
  }
  if (event.state?.atlas !== navId) {
    nativeHistory = false;
    return;
  }
  const marker = event.state.folder || 0;
  const before = folderStep;
  folderStep = marker;
  if (event.state.position === position) {
    if (marker === before) return;
    const delta = marker < before ? -1 : 1;
    if (fileTarget() && tools.canNavigateFiles(delta) && !document.querySelector('dialog[open]')) {
      restoringFolder = true;
      if (stepInside(delta)) return;
      restoringFolder = false;
    }
    // Skip markers left behind by an old or closed connection.
    if (delta < 0 && position > 0) history.go(-marker - 1);
    else if (delta > 0 && position < trail.length - 1) history.forward();
    return;
  }
  if (
    fileTarget() &&
    !document.querySelector('dialog[open]') &&
    Math.abs(event.state.position - position) === 1
  ) {
    const delta = Math.sign(event.state.position - position);
    if (tools.canNavigateFiles(delta)) {
      folderStep = before;
      history.go(-delta);
      restoringFolder = true;
      if (stepInside(delta)) return;
      restoringFolder = false;
    }
  }
  restoringFolder = false;
  dismissContext();
  dismissDialogs();
  restore(event.state.position);
});
function resetChart() {
  historyData = [];
  chartNode = historyError = '';
  chartTime = nextLive = 0;
}
function changeNode(name) {
  // Reject late inventory, task and chart replies, even on a page with no polling.
  seq++;
  busy = false;
  currentNode = name;
  resetChart();
  if (config.persistWorkspace !== false) save('node.' + user, name);
}
function go(next, { node = currentNode, tile = null, expanded = false, scope } = {}) {
  dismissContext();
  remember(next, { node, tile, expanded });
  if (trail[position] && ['network', 'firewall'].includes(next)) trail[position].infrastructureFocus = scope;
  const switched = currentNode !== node;
  page = next;
  if (switched) changeNode(node);
  filters = trail[position]?.filters || defaults();
  shell();
  render();
  scrollTo(0, 0);
  if (next === 'consoles' && !tile) desk.grid();
  refreshOnEntry(switched);
}
function consoleFor(g) {
  const matches = desk.list().filter((t) => t.machineId === g.vmid && t.type === g.type && t.node === g.node);
  if (g.consoleId != null) return matches.find((t) => String(t.vmid) === String(g.consoleId));
  return matches.find((t) => t.active) || matches.find((t) => t.primary) || matches[0];
}
function returnToConsole(id) {
  const tile = desk.list().find((t) => String(t.vmid) === String(id));
  if (!tile) return false;
  if (page !== 'consoles') go('consoles', { tile: tile.vmid, node: tile.node });
  return desk.jump(tile.vmid);
}
function consoleSelected(id) {
  if (page !== 'consoles' || !user || overlay.open) return;
  const tile = desk.list().find((t) => String(t.vmid) === String(id));
  remember('consoles', { tile: tile?.vmid ?? null });
}
function consoleChanged() {
  const group = $('#openConsoles');
  if (!user || !group) return;
  const tiles = desk.list();
  const nav = $('aside nav'),
    offset = nav.scrollTop;
  $('#consoleCount').textContent = tiles.length || '';
  $('#toggleConsoles').setAttribute('aria-expanded', String(consoleGroup));
  $('#addConsole').disabled = desk.slots() >= 12 || !config.consoleEnabled;
  group.hidden = !consoleGroup;
  dock.sync(tiles);
  panels.reconcile(tiles);
  renderConsoleTree(group, tiles, { btn, ib, esc, i, typeIcon, page, dock: dock.current() });
  nav.scrollTop = offset;
}
const pinKey = () => `pins.${user}`;
const accounts = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('atlas-sessions') : null;
if (accounts)
  accounts.onmessage = () => {
    if (user) login('Your session changed in another tab. Reload to use the current account.');
  };
async function request(path, body, expected = user) {
  const account = user;
  const binary = body instanceof Blob;
  const res = await fetch(path, {
    method: body ? 'POST' : 'GET',
    body: binary ? body : body ? JSON.stringify(body) : undefined,
    headers: {
      ...(expected ? { 'X-Atlas-Account': encodeURIComponent(expected) } : {}),
      ...(interval === 1 &&
      canReport() &&
      ['/api/resources', '/api/metrics', '/api/workspace-metrics'].includes(path)
        ? {
            'X-Atlas-Live':
              path === '/api/resources'
                ? (overlay.open && detailGuest ? detailGuest.node : currentNode) || '*'
                : '*',
          }
        : {}),
      ...(body ? { 'Content-Type': binary ? 'application/octet-stream' : 'application/json' } : {}),
    },
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(
      binary ? 100000 : path.startsWith('/api/vmfiles/') ? 95000 : path.startsWith('/api/sftp/') ? 75000 : 35000,
    ),
  });
  const data = await res.json().catch(() => null);
  if (account !== user) throw Error('Your session changed.');
  if (res.status === 401 && user) login(data?.error || 'Your session expired. Sign in again.');
  if (!res.ok || !data)
    throw Object.assign(Error(data?.error || 'Couldn’t load this page. Refresh and try again.'), {
      status: res.status,
    });
  if (path === '/api/addresses' && Array.isArray(data.rows) && canReport()) rememberAddresses(data, body.node);
  if (path === '/api/login' || path === '/api/logout') accounts?.postMessage('changed');
  return data;
}
function login(error = '', two = false) {
  releases.stop();
  activity.stop();
  dismissContext();
  dismissDialogs();
  restoringFolder = false;
  folderStep = fileDepth = 0;
  trail = [];
  navId = '';
  dock.destroy();
  desk.destroy();
  uploads.destroy();
  destroyFiles();
  clearInterval(timer);
  seq++;
  user = '';
  // Forget all capabilities and target names before rendering a new form.
  ipIndex.clear();
  overviewIps=false;
  ipPending.clear();
  config = { fileSessionEnabled: !!config.fileSessionEnabled, protectedIds: [] };
  busy = false;
  resources = [];
  tasks = [];
  historyData = [];
  detailGuest = null;
  activeHistory = [];
  pinned = [];
  currentNode = '';
  page = 'overview';
  filters = defaults();
  refreshed = taskTime = chartTime = 0;
  chartNode = historyError = taskError = '';
  serviceFocus = null;
  overlay.close();
  confirmBox.close();
  overlay.replaceChildren();
  confirmBox.replaceChildren();
  document.title = 'Sign in · Atlas';
  root.innerHTML = `<main class="signin">
    <div class="authhead">${brand()}${ib('theme', light ? 'Moon' : 'Sun', 'Toggle theme')}</div>
    <section class="authbody"><div class="loginbox">
    <p class="eyebrow">${i(two ? 'ShieldCheck' : 'Server', 15)} PROXMOX VE</p>
    <h1>${two ? 'Verify your login' : 'Sign in to Atlas'}</h1>
    <p>${two ? 'Enter the code from your authenticator app.' : 'Use your Proxmox username and password.'}</p>
    <form id="sign" method="post">
    ${
      two
        ? `<label>Verification code<input required name="otp" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6,8}" maxlength="8" placeholder="000000"></label>`
        : `<label>Username<span class="entry">${i('UserRound')}<input required name="username" placeholder="user@pam" autocomplete="username" autocapitalize="none" spellcheck="false"></span></label>
    <label>Password<span class="entry">${i('LockKeyhole')}<input type="password" name="password" required autocomplete="current-password">${ib('show', 'Eye', 'Show password')}</span></label>`
    }
    <div role="alert" id="err">${esc(error)}</div>
    <button class="primary wide" type="submit">${two ? 'Verify code' : 'Sign in'}</button></form>
    <div class="authlinks">${two ? btn('cancelOtp', 'Back to sign in', 'textbtn') : ''}</div></div>
    <div class="art" aria-hidden="true">${rack()}</div></section></main>`;
  if (two) $('input[name=otp]').focus();
  $('#sign').onsubmit = async (e) => {
    e.preventDefault();
    const f = e.currentTarget,
      b = f.querySelector('button[type=submit]'),
      body = Object.fromEntries(new FormData(f));
    if (body.username) {
      body.username = body.username.trim();
      if (!body.username.includes('@')) body.username += '@pam';
    }
    b.disabled = true;
    b.textContent = 'Checking…';
    $('#err').textContent = '';
    try {
      const result = await request('/api/login', body);
      if (!f.isConnected) return;
      if (result.tfa && config.fileSessionEnabled && body.username?.endsWith('@pam') && !f.elements.otp) {
        // Keep the original form while this user verifies the second factor.
        // Submit both factors together. Never cache the password in a session.
        f.elements.password.type = 'password';
        f.elements.password.readOnly = true;
        f.elements.username.readOnly = true;
        f.querySelector('[data-action=show]')?.remove();
        $('#err').insertAdjacentHTML(
          'beforebegin',
          '<label>Verification code<input required name="otp" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6,8}" maxlength="8" placeholder="000000"></label>',
        );
        $('.authlinks').innerHTML = btn('cancelOtp', 'Back to sign in', 'textbtn');
        b.disabled = false;
        b.textContent = 'Verify code';
        f.elements.otp.focus();
        setTimeout(() => {
          if (f.isConnected && !b.disabled) {
            f.reset();
            login('Verification expired. Sign in again.');
          }
        }, 120000);
        return;
      }
      f.reset();
      if (result.tfa) return login('', true);
      const signedIn = await request('/api/config', undefined, result.username);
      if (!f.isConnected) return;
      config = signedIn;
      await start(result.username, true);
    } catch (e) {
      if (!f.isConnected) return;
      if (f.elements.otp && f.elements.password) {
        f.reset();
        return login(e.message);
      }
      if (two && /expired/i.test(e.message)) return login(e.message);
      if ($('#err')) $('#err').textContent = e.message;
      b.disabled = false;
      b.textContent = two ? 'Verify code' : 'Sign in';
    }
  };
}
function start(username, fresh = false) {
  user = username;
  activity.start(username, fresh);
  releases.start();
  const hidden = read(sidebarKey(), []);
  hiddenPages = new Set(Array.isArray(hidden) ? hidden : []);
  beginHistory();
  pinned = config.persistWorkspace === false ? [] : read(pinKey(), []);
  if (!Array.isArray(pinned)) pinned = [];
  root.innerHTML = `<div class="layout"><div class="scrim" data-action="nav"></div><aside id="atlasSidebar"></aside><div class="workspace"><header></header><main id="main"><div class="loading">Loading resources…</div></main><div id="desk" hidden></div><div id="files" hidden></div></div></div>`;
  desk.mount($('#desk'));
  dock.mount($('#desk'));
  mountFiles();
  shell();
  schedule();
  return refresh();
}
function shell() {
  if (!user) return;
  const navScroll = $('aside nav')?.scrollTop || 0;
  const layout = $('.layout');
  layout.classList.toggle('collapsed', collapsed);
  layout.classList.toggle('console-page', page === 'consoles');
  const oldFocus = document.activeElement;
  const previous = oldFocus?.matches('aside button, header button') ? oldFocus.dataset : null;
  const pins = resources.filter((g) => g.vmid && pinned.includes(g.vmid));
  $('aside').innerHTML = `<div class="sidehead">${brand()}${ib('nav', 'X', 'Close menu', 'mobile')}</div>
    <nav>${Object.entries({
      Workspace: ['overview', 'guests', 'consoles', 'files', 'storage'],
      Operations: ['startup', 'services', 'system', 'updates', 'health', 'errors', 'tasks'],
      Administration: ['cluster', 'network', 'firewall', 'users'],
    })
      .map(([label, keys]) => {
        const items = keys
          .map((k) => [k, pages[k]])
          .filter(([v]) => pageAllowed(v) && !hiddenPages.has(v))
          .map(([v, [ico, title]]) =>
            btn(
              'page',
              i(ico) + `<span>${title}</span>` + (v === 'guests' ? `<small>${guests().length}</small>` : ''),
              page === v ? 'selected' : '',
              `data-page="${v}" ${page === v ? 'aria-current="page"' : ''}`,
            ),
          )
          .join('');
        return items ? '<h3>' + label + '</h3>' + items : '';
      })
      .join('')}
    <div class="sidegroup">
      ${btn('toggleConsoles', i('ChevronDown', 14) + '<span>Open consoles</span><small id="consoleCount"></small>', 'sidegrouptitle', 'id="toggleConsoles" aria-controls="openConsoles"')}
      ${btn('addConsole', '+', 'sideadd', 'id="addConsole" aria-label="Add console" title="Add console"')}
    </div><div id="openConsoles"></div>
    <h3>Nodes</h3>${
      nodes()
        .map((n) =>
          btn(
            'node',
            i('Server') +
              `<span>${esc(n.node)}</span><b class="light ${n.status === 'online' ? 'on' : ''}" title="${esc(n.status)}"></b>`,
            currentNode === n.node ? 'current' : '',
            `data-node="${esc(n.node)}"`,
          ),
        )
        .join('') || '<p>No nodes visible</p>'
    }
    <h3>Pinned</h3>${pins.map((g) => btn('guest', typeIcon(g) + `<span>${esc(displayName(g))}</span><b class="light ${g.status === 'running' ? 'on' : ''}"></b>`, 'pinlink', `data-id="${g.vmid}"`)).join('') || `<p>Pin a container or VM here.</p>`}</nav>
    <div class="sidefoot">${link('Proxmox VE', 'native')}${btn('settings', i('Settings') + 'Preferences')}
    <div class="profile"><div class="avatar">${esc(user[0].toUpperCase())}</div><div><strong>${esc(user.split('@')[0])}</strong><small>${esc(user.split('@').slice(1).join('@'))}</small></div>${ib('logout', 'LogOut', 'Sign out')}</div></div>`;
  $('header').innerHTML =
    `${ib('nav', 'PanelLeft', collapsed ? 'Expand sidebar' : 'Collapse sidebar', 'desktop', `aria-expanded="${!collapsed}" aria-controls="atlasSidebar"`)}${ib('nav', 'Menu', 'Open menu', 'mobile', `aria-expanded="${layout.classList.contains('open')}" aria-controls="atlasSidebar"`)}${arrows()}<div class="divider"></div>
    <span class="crumb">Datacenter</span>${i('ChevronRight', 14)}${(['files', 'consoles'].includes(page) && nodePicker()) || `<span class="crumb end">${esc(currentNode || 'Cluster')}</span>`}
    ${btn('search', i('Search', 16) + '<span>Search by name or ID…</span><kbd>Ctrl K</kbd>', 'searchbar', 'aria-label="Search containers & VMs"')}
    ${ib('refresh', 'RefreshCw', 'Refresh data', busy ? 'spinning' : '')}${ib('theme', light ? 'Moon' : 'Sun', 'Toggle theme')}`;
  releases.paint();
  consoleChanged();
  syncArrows();
  $('aside nav').scrollTop = navScroll;
  if (oldFocus?.id === 'overviewNode' && !oldFocus.isConnected)
    $('header #overviewNode')?.focus({ preventScroll: true });
  if (previous) {
    const matching = Array.from(document.querySelectorAll('aside button, header button')).find(
      (b) =>
        Object.keys(previous).every((k) => b.dataset[k] === previous[k]) &&
        b.className === oldFocus.className,
    );
    matching?.focus({ preventScroll: true });
  }
  document.title = `${pages[page][1]} · Atlas`;
}
const periodicPage = () => ['overview', 'guests', 'tasks'].includes(page);
const refreshLabel = () =>
  periodicPage() && interval ? (interval === 1 ? 'Live · 1s' : interval + 's') : 'Manual';
function applyRefreshRate(rate) {
  if (interval === rate) return;
  interval = rate;
  if (!user) return;
  schedule();
  desk.refresh();
  const button = $('#main .sync [data-action=settings]');
  if (button) button.innerHTML = i('SlidersHorizontal', 15) + refreshLabel();
  const source=$('#detail .reading-source');
  if(source && detailGuest)source.textContent=readingSource(detailGuest);
  const picker = $('#interval');
  if (picker) picker.value = String(interval || 'all');
}
// Read the latest value even when several other tabs changed it while this tab was asleep.
window.addEventListener('storage', (event) => {
  if (event.key === 'atlas.refresh' || event.key === null) applyRefreshRate(refreshRate(read('refresh', 30)));
});
window.addEventListener('pageshow', (event) => {
  if (event.persisted) applyRefreshRate(refreshRate(read('refresh', interval)));
});
function refreshOnEntry(switched) {
  if (!user || document.hidden || (busy && !switched)) return;
  const cutoff = Date.now() - 1000 * (interval || 60);
  if (
    (switched && periodicPage()) ||
    (page === 'overview' && (chartNode !== currentNode || chartTime < cutoff)) ||
    (page === 'tasks' && taskTime < cutoff) ||
    (periodicPage() && interval && refreshed < cutoff)
  )
    refresh();
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && interval && !document.querySelector('dialog[open]')) refreshOnEntry(false);
});
function schedule() {
  clearInterval(timer);
  if ([1, 5, 10, 30, 60, 120].includes(interval))
    timer = setInterval(() => {
      if (user && !document.hidden && overlay.open && detailGuest && $('#detail .machine-stats')) {
        if (!busy && !document.querySelector('dialog[open]:not(#overlay)')) refreshDetail();
        return;
      }
      if (
        user &&
        periodicPage() &&
        !document.hidden &&
        !busy &&
        !document.querySelector('dialog[open]') &&
        !document.querySelector('.atlas-context') &&
        !document.querySelector('.select.open')
      ) {
        if (interval === 1) liveTick();
        else refresh();
      }
    }, 1000 * interval);
}
// Update data cells in place. Keep selectors, scroll positions, open menus
// and canvas connections intact. RRD samples have a slower source cadence.
let nextLive = 0;
async function liveTick() {
  if (Date.now() < nextLive) return;
  if (page === 'overview' && Date.now() - chartTime >= 60000) updateNodeChart(true,true);
  const token = seq,
    view = page,
    node = currentNode;
  busy = true;
  try {
    if (view === 'tasks') {
      const updates = await request('/api/tasks');
      if (
        token !== seq ||
        page !== 'tasks' ||
        node !== currentNode ||
        document.hidden ||
        document.querySelector('dialog[open]')
      )
        return;
      const old = $('#main .log');
      if (!old || old.contains(document.activeElement)) return;
      const next = updates.sort((a, b) => b.starttime - a.starttime);
      if (JSON.stringify(tasks) !== JSON.stringify(next) || taskError) {
        tasks = next;
        taskError = '';
        old.outerHTML = taskPage();
      }
      taskTime = Date.now();
      const time = $('.sync time');
      if (time) time.textContent = 'Updated ' + new Date(taskTime).toLocaleTimeString();
      return;
    }
    const fetchTasks = page === 'overview' && Date.now() - taskTime >= 10000;
    const [data, jobs] = await Promise.all([
      request('/api/resources'),
      fetchTasks ? request('/api/tasks').catch(() => null) : null,
    ]);
    if (
      seq !== token ||
      node !== currentNode ||
      view !== page ||
      document.hidden ||
      document.querySelector('dialog[open]')
    )
      return;
    const same = JSON.stringify(nodes().map((n) => [n.node, n.status]));
    resources = data;
    refreshed = Date.now();
    const n = nodes().find((n) => n.node === node);
    if (!n || same !== JSON.stringify(nodes().map((n) => [n.node, n.status]))) return refresh();
    if (jobs) {
      tasks = jobs.sort((a, b) => b.starttime - a.starttime);
      taskTime = Date.now();
      taskError = '';
      const recentList = $('#main .grid > :last-child');
      if (recentList) recentList.outerHTML = recent();
    }
    if (view === 'overview') {
      const metricRoot = $('#main .metrics');
      if (metricRoot) {
        const temp = document.createElement('template');
        temp.innerHTML = metrics(n);
        Array.from(metricRoot.children).forEach((c, i) => {
          const fresh = temp.content.firstElementChild.children[i];
          if (fresh && c.innerHTML !== fresh.innerHTML) c.innerHTML = fresh.innerHTML;
        });
      }
    }
    const table = $('#main .guests tbody');
    if (table) updateFleet(table);
    const count = $('aside [data-page=guests] small');
    if (count) count.textContent = guests().length;
    const time = $('.sync time');
    if (time) {
      time.textContent = (n.live ? 'Live' : 'Proxmox') + ' · ' + new Date(refreshed).toLocaleTimeString();
      time.title = n.live ? 'Direct host CPU and memory. Other readings use Proxmox.' : 'Checked now. Proxmox may repeat a sample.';
    }
  } catch {
    nextLive = Date.now() + 5000;
    const time = $('.sync time');
    if (time && token === seq) time.textContent = 'Stale · retrying';
  } finally {
    if (token === seq) busy = false;
  }
}
function target(g) {
  return { node: g.node, type: g.type, ...(g.vmid ? { vmid: g.vmid } : {}) };
}
// Bound drawing cost on high-resolution nodes, leaving missing intervals empty.
function reduceSamples(data) {
  if (data.length <= 300) return data;
  const step = Math.ceil(data.length / 300),
    out = [];
  for (let j = 0; j < data.length; j += step) {
    const group = data.slice(j, j + step),
      point = { time: group[0].time };
    for (const key of ['cpu', 'mem', 'maxmem', 'memused', 'memtotal', 'netin', 'netout']) {
      const nums = group.map((d) => d[key]).filter(Number.isFinite);
      if (nums.length) point[key] = nums.reduce((x, y) => x + y, 0) / nums.length;
    }
    out.push(point);
  }
  return out;
}
const series = async (n, p) =>
  reduceSamples(await request('/api/history?' + new URLSearchParams({ ...target(n), period: p })));
async function refresh(manual = false) {
  if (!user) return;
  const token = ++seq;
  busy = true;
  $('header [data-action=refresh]')?.classList.add('spinning');
  try {
    const data = await request('/api/resources');
    if (token !== seq) return;
    const preferred = currentNode || (config.persistWorkspace !== false && read('node.' + user, ''));
    const n =
      data.find((r) => r.type === 'node' && r.node === preferred && (currentNode || r.status === 'online')) ||
      data.find((r) => r.type === 'node' && r.status === 'online') ||
      data.find((r) => r.type === 'node');
    const withTasks = ['overview', 'tasks'].includes(page),
      withChart = page === 'overview';
    const [a, b] = await Promise.allSettled([
      withTasks ? request('/api/tasks') : null,
      withChart && n?.status === 'online' ? series(n, period) : [],
    ]);
    if (token !== seq) return;
    resources = data;
    const selected = n?.node || data.find((g) => g.node)?.node || '';
    if (selected !== currentNode) resetChart();
    currentNode = selected;
    if (trail[position]) trail[position].node = currentNode;
    if (withTasks) {
      tasks = (a.value || []).sort((a, b) => b.starttime - a.starttime);
      taskError = a.reason?.message || '';
      taskTime = Date.now();
    }
    if (withChart) {
      historyData = b.value || [];
      historyError = b.reason?.message || (n?.status === 'offline' ? 'Node is offline.' : '');
      chartTime = Date.now();
      chartNode = currentNode;
    }
    refreshed = Date.now();
    busy = false;
    shell();
    render();
    if ((page === 'overview' && !withChart) || (page === 'tasks' && !withTasks)) return refresh(manual);
    if (manual && showFleetIps()) fetchFleetIps(true);
    if (manual) toast('Data refreshed');
  } catch (e) {
    if (!user || token !== seq) return;
    busy = false;
    shell();
    if (refreshed) render();
    else $('#main').innerHTML = '';
    $('#main').insertAdjacentHTML(
      'afterbegin',
      `<div class="warning">${i('TriangleAlert')}${esc(e.message)} ${refreshed ? 'Showing the last update.' : ''} ${btn('refresh', 'Retry', 'textbtn')}</div>`,
    );
  } finally {
    if (token === seq) busy = false;
  }
}

function canCreate(name) {
  return !!config.machineCreateEnabled && nodes().some((n) => n.node === name && n.status === 'online');
}
function createMachine(node, type) {
  if (!canCreate(node)) return toast('Select an online node to create a machine.');
  if (overlay.open) return;
  return openProvision(helpers, { node, type });
}
async function provisionComplete(node, vmid, action) {
  if (!user) return;
  if (action === 'refresh') return refresh();
  if (action === 'tasks') return go('tasks', { node });
  const account = user;
  go('guests', { node });
  const stillHere = () => user === account && page === 'guests' && currentNode === node && !overlay.open;
  // Cluster inventory can trail the successful task by a few seconds.
  for (let attempt = 0; attempt < 4; attempt++) {
    if (!stillHere()) return;
    const machine = guestsById(vmid);
    if (machine?.node === node && canMachine(vmid, action)) return openMachine(vmid, action);
    if (attempt === 3) break;
    if (attempt || busy) await new Promise((resolve) => setTimeout(resolve, 1250));
    if (!stillHere()) return;
    if (!busy) await refresh();
  }
  if (!stillHere()) return;
  if (guestsById(vmid)?.node === node) {
    toast('Console unavailable. Check the machine status.');
    return openMachine(vmid, 'details');
  }
  toast('Created on ' + node + '. Refresh in a moment to see machine ' + vmid + '.');
}
function nodePicker() {
  const choices = [...new Map(nodes().map((n) => [n.node, n])).values()];
  if (choices.length < 2) return '';
  choices.sort((a, b) => a.node.localeCompare(b.node, undefined, { numeric: true }));
  return `<div class="select node-picker">${i('Server', 15)}
    <select id="overviewNode" aria-label="Select node">${choices.map(({ node, status }) =>
      `<option value="${esc(node)}" ${node === currentNode ? 'selected' : ''}>${esc(node)}${status === 'online' ? '' : ' (' + esc(status || 'unknown') + ')'}</option>`,
    ).join('')}</select>${i('ChevronDown', 14)}</div>`;
}
function createActions() {
  const restart =
    page === 'overview' && canNode(currentNode)
      ? btn(
          'restartOverview',
          i('RotateCw', 15) + '<span>Reboot node</span>',
          'thin overview-reboot',
          `data-node="${esc(currentNode)}" title="Reboot ${esc(currentNode)}…" aria-label="Reboot node ${esc(currentNode)}"`,
        )
      : '';
  if (!config.machineCreateEnabled) return restart;
  const attrs = canCreate(currentNode) ? '' : 'disabled title="Choose an online node"';
  return `<div class="create-actions">
    ${btn('createMachine', i('Monitor', 16) + 'Create VM', 'primary', `data-type="qemu" ${attrs}`)}
    ${btn('createMachine', i('Box', 16) + 'Create LXC', 'thin', `data-type="lxc" ${attrs}`)}
    ${restart}
  </div>`;
}
function render(keepReport = false) {
  if (!user) return;
  $('#main').hidden = page === 'consoles' || page === 'files';
  dock.sync();
  if (page !== 'consoles') {
    desk.exitGrid();
    if (document.fullscreenElement && $('#desk').contains(document.fullscreenElement))
      document.exitFullscreen().catch(() => {});
  }
  panels.update(trail[position]?.expanded);
  desk.refresh();
  const rootTools =
    page === 'files'
      ? panels.pageTools() || mainTools
      : $('#files')?.dataset.dockMain === 'true'
        ? mainTools
        : null;
  rootTools?.files();
  if (filesVisible()) {
    if (tools !== rootTools) tools.files();
    fileDepth = tools.fileDepth();
    syncArrows();
  }
  pageMotion($('.workspace'), page, currentNode);
  // Release a previous report (including its in-flight service queue) when hidden.
  if (page === 'consoles' || page === 'files') {
    $('#main').replaceChildren();
    delete $('#main').dataset.view;
    return;
  }
  // History, pins and preferences must not re-scan a node behind a dialog.
  if (
    keepReport &&
    $('#main').dataset.view === JSON.stringify([page, currentNode]) &&
    ((reports.includes(page) && $('#report-' + page)) ||
      (page === 'services' && $('#services')) ||
      (page === 'storage' && $('#diskMap')) ||
      (opsPages.includes(page) && $('#operations')) ||
      (page === 'users' && $('#users')))
  )
    return;
  const main = $('#main'),
    view = JSON.stringify([page, currentNode]);
  const changedView=main.dataset.view !== view;
  if (changedView) main.dataset.view = view;
  main.dataset.node = currentNode;
  const f = document.activeElement,
    search = ['filter', 'taskSearch'].includes(f?.id) ? '#' + f.id : null,
    pos = f?.selectionStart;
  const n = nodes().find((r) => r.node === currentNode);
  const inventory = page === 'overview' || page === 'guests';
  const globalView = page === 'users' || page === 'cluster';
  const offline = n?.status === 'offline' && ['storage', 'services', 'system', 'network', 'firewall', 'health', 'startup', 'updates'].includes(page);
  $('#main').innerHTML = `<div class="title${inventory ? ' inventory-title' : ''}"><div>
    <div class="page-heading"><h1>${pages[page][1]}</h1>${nodePicker()}</div>
    <div class="sub">${globalView ? (page === 'users' ? 'Cluster-wide accounts and permissions' : 'All nodes in this cluster') : n ? `${stateBadge(n.status)}${n.status === 'online' ? `<span>·</span>Uptime ${uptime(n.uptime)}` : ''}` : esc(currentNode)}</div></div>
    <div class="page-tools"><div class="sync"><time>${refreshed ? 'Updated ' + new Date(refreshed).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : ''}</time>
    ${btn('settings', i('SlidersHorizontal', 15) + refreshLabel(), 'thin', 'aria-label="Refresh preferences"')}</div>${inventory ? createActions() : ''}</div></div>
    ${offline ? `<div class="card empty">${i('Server', 22)}<span>${esc(currentNode)} is offline. Select an online node or refresh to check again.</span>${btn('refresh', 'Refresh', 'thin')}</div>` : page === 'overview' ? `${n ? metrics(n) : ''}<div class="grid">${chartPanel(historyData, historyError)}${recent()}</div>${guestTable()}` : opsPages.includes(page) ? '<div id="operations"></div>' : page === 'guests' ? guestTable() : page === 'storage' ? storagePage() + '<div id="uploads"></div>' : reports.includes(page) && pageAllowed(page) ? '<div id="report-' + page + '"></div>' : page === 'services' ? '<div id="services"></div>' : page === 'users' ? '<div id="users"></div>' : taskPage()}`;
  if (f?.id === 'overviewNode') $('#overviewNode')?.focus({ preventScroll: true });
  if (offline) return;
  if (changedView && showFleetIps() && n?.status==='online') fetchFleetIps();
  if (reports.includes(page) && pageAllowed(page)) {
    if (logScope?.node !== currentNode) logScope = null;
    const report = $('#report-' + page);
    settlePage(report, showReport(report, page, helpers, logScope, (g) => {
      logScope = g ? target(g) : null;
    }));
  }
  if (page === 'storage') {
    uploads.render($('#uploads'));
    const map = $('#diskMap');
    settlePage(map, showStorage(map, helpers));
  }
  if (page === 'services') {
    showServices($('#services'), helpers, serviceFocus?.id, serviceFocus?.ports);
    serviceFocus = null;
  }
  if (opsPages.includes(page)) {
    const operations = $('#operations');
    settlePage(operations, showOperations(operations, page, helpers));
  }
  if (page === 'users') {
    const users = $('#users');
    settlePage(users, mainTools.users(users));
  }
  if (search && $(search)) {
    $(search).focus({ preventScroll: true });
    $(search).setSelectionRange(pos, pos);
  }
}
function smallChart(values, color) {
  if (values.length < 2) return '';
  const arr = values.slice(-50),
    lo = Math.min(...arr),
    range = Math.max(0.001, Math.max(...arr) - lo);
  const line = arr
    .map(
      (v, j) =>
        (j ? 'L' : 'M') +
        ((j / (arr.length - 1)) * 106).toFixed(1) +
        ',' +
        (36 - ((v - lo) / range) * 31).toFixed(1),
    )
    .join(' ');
  return `<svg class="spark" viewBox="0 0 106 45" preserveAspectRatio="none" aria-hidden="true" style="color:var(--${color})"><defs><linearGradient id="${color}mini" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="currentColor" stop-opacity=".31"/><stop offset="1" stop-color="currentColor" stop-opacity="0"/></linearGradient></defs><path d="${line} L106,45 H0Z" fill="url(#${color}mini)"/><path d="${line}" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" vector-effect="non-scaling-stroke"/></svg>`;
}
function metrics(n) {
  const gs = guests().filter((g) => !g.template),
    run = gs.filter((g) => g.status === 'running').length;
  const used = n.disk,
    max = n.maxdisk;
  const metric = (ico, title, value, detail, color, viz) =>
    `<button type="button" data-action="metric" data-metric="${ico}" class="card metric" style="--color:var(--${color})"><div>${i(ico, 17)}${title}</div><strong>${value}</strong><small>${detail}</small>${viz}</button>`;
  return `<div class="metrics">
    ${metric('Cpu', 'CPU usage', fmtPct(n.cpu * 100), `${n.maxcpu || '—'} logical CPUs`, 'orange', smallChart(historyData.map((d) => d.cpu).filter(Number.isFinite), 'orange'))}
    ${metric('MemoryStick', 'Memory', fmtPct(pct(n.mem, n.maxmem)), `${bytes(n.mem)} / ${bytes(n.maxmem)}`, 'purple', smallChart(historyData.map((d) => pct(d.memused, d.memtotal)).filter(Number.isFinite), 'purple'))}
    ${metric('HardDrive', 'Root disk', fmtPct(pct(used, max)), `${bytes(used)} / ${bytes(max)}`, 'blue', `<div class="segments"><div style="width:${clamp(pct(used, max))}%"></div></div>`)}
    ${metric('Boxes', 'Running now', `${run}<em> / ${gs.length}</em>`, `${gs.filter((g) => g.type === 'qemu').length} VMs · ${gs.filter((g) => g.type === 'lxc').length} containers`, 'green', `<div class="donut" style="--p:${clamp(pct(run, gs.length))}%"></div>`)}
    </div>`;
}
function chartPanel(arr, error, detail = false) {
  const values = arr.map((d) =>
    mode === 'usage' ? [d.cpu * 100, pct(d.memused ?? d.mem, d.memtotal ?? d.maxmem)] : [d.netin, d.netout],
  );
  const labels = mode === 'usage' ? ['CPU', 'Memory'] : ['Inbound', 'Outbound'];
  const peak = Math.max(4, ...values.flat().filter(Number.isFinite));
  const high = mode === 'usage' ? (detail ? [10,25,50,100].find(top=>peak<=top) || 100 : 100) : peak * 1.08;
  const format = (v) => (mode === 'usage' ? fmtPct(v) : Number.isFinite(v) ? bytes(v) + '/s' : '—');
  const time = (t) =>
    new Date(t * 1000).toLocaleString(
      [],
      ['hour', 'day'].includes(period)
        ? { hour: '2-digit', minute: '2-digit', hour12: false }
        : { month: 'short', day: 'numeric' },
    );
  const enough = values.length > 1 && values.some((pair) => pair.some(Number.isFinite));
  const paths = ['orange', 'purple']
    .map((color, k) => {
      const id = (detail ? 'detail' : 'node') + color;
      let line = '',
        fill = '',
        sx,
        last;
      for (let j = 0; j <= values.length; j++) {
        const v = values[j]?.[k];
        if (!Number.isFinite(v)) {
          if (sx !== undefined) {
            fill += `L${last},200L${sx},200Z`;
            sx = undefined;
          }
          continue;
        }
        const x = ((j / (values.length - 1)) * 760).toFixed(1),
          y = (200 - clamp((v * 100) / high) * 2).toFixed(1);
        const mid = (Number(last) + Number(x)) / 2;
        const segment =
          sx === undefined
            ? `M${x},${y}`
            : `C${mid},${(200 - clamp((values[j - 1][k] * 100) / high) * 2).toFixed(1)} ${mid},${y} ${x},${y}`;
        sx ??= x;
        last = x;
        line += segment;
        fill += segment;
      }
      return `<g style="color:var(--${color})"><defs><linearGradient id="${id}" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="currentColor" stop-opacity=".24"/><stop offset="1" stop-color="currentColor" stop-opacity=".005"/></linearGradient></defs><path d="${fill}" fill="url(#${id})"/><path d="${line}" stroke="currentColor" stroke-width="2" fill="none" vector-effect="non-scaling-stroke"/></g>`;
    })
    .reverse()
    .join('');
  const ticks = (n, f) => Array.from({ length: n + 1 }, (_, j) => f(j / n)).join('');
  return `<section class="card chart ${mode}"><div class="panelhead">
    <h2 title="Historical Proxmox samples. Changing the refresh rate updates the readings above.">Performance</h2><div class="switch">${Object.entries(periods)
      .map(([v, l]) =>
        btn('period', l, period === v ? 'active' : '', `data-period="${v}" aria-pressed="${period === v}"`),
      )
      .join('')}</div></div>
    <div class="legend"><span>${labels[0]}</span><span>${labels[1]}</span>${btn('mode', i(mode === 'usage' ? 'Network' : 'Cpu', 15) + (mode === 'usage' ? 'Network' : 'Resources'), 'textbtn')}</div>
    ${
      !enough
        ? empty(error || 'No samples for this period')
        : `<div class="plot">
    ${ticks(4, (f) => `<div class="gridline" style="bottom:${f * 100}%"><span>${esc(format(high * f))}</span></div>`)}
    <svg viewBox="0 0 760 200" preserveAspectRatio="none" role="img" aria-label="${labels.join(' and ')} over ${periods[period]}">${paths}</svg>
    <div class="xaxis">${ticks(4, (f) => `<span>${time(arr[Math.round(f * (arr.length - 1))].time)}</span>`)}</div>
    <div class="tracker" hidden><div></div></div></div>`
    }</section>`;
}
document.addEventListener('pointermove', (e) => {
  const plot = e.target.closest('.plot');
  if (!plot) return;
  const arr = plot.closest('dialog') ? activeHistory : historyData;
  const r = plot.getBoundingClientRect(),
    j = Math.round((clamp(((e.clientX - r.left) * 100) / r.width) / 100) * (arr.length - 1)),
    d = arr[j];
  if (!d) return;
  const el = plot.querySelector('.tracker');
  el.hidden = false;
  el.style.left = (100 * j) / (arr.length - 1) + '%';
  el.classList.toggle('flip', j > arr.length / 2);
  el.firstElementChild.innerHTML =
    `<small>${new Date(d.time * 1000).toLocaleString()}</small>` +
    (mode === 'usage'
      ? `CPU ${fmtPct(d.cpu * 100)}<br>Memory ${fmtPct(pct(d.memused ?? d.mem, d.memtotal ?? d.maxmem))}`
      : `In ${bytes(d.netin)}/s<br>Out ${bytes(d.netout)}/s`);
});
document.addEventListener('pointerout', (e) => {
  const p = e.target.closest('.plot');
  if (p && !p.contains(e.relatedTarget)) p.querySelector('.tracker').hidden = true;
});
const names = {
  push_file: 'File transfer',
  qmrollback: 'Restore snapshot',
  vzrollback: 'Restore snapshot',
  vzdump: 'Backup',
  vncproxy: 'Console',
  vncshell: 'Shell',
  spiceproxy: 'Console',
  termproxy: 'Terminal',
  aptupdate: 'Package update',
  imgcopy: 'Disk copy',
  download: 'Download',
  startall: 'Start all',
  stopall: 'Stop all',
};
function taskName(t) {
  return (
    names[t.type] ||
    cap(
      t.type
        .replace(/^(qm|vz)/, '')
        .replace('shutdown', 'shut down')
        .replace('rollback', 'restore snapshot')
        .replaceAll('_', ' ')
        .replace('config', 'configuration'),
    )
  );
}
function result(t) {
  return !t.endtime
    ? ['Clock', 'Active', 'blue']
    : t.status === 'OK'
      ? ['CircleCheck', 'Success', 'green']
      : t.status?.startsWith('WARN')
        ? ['TriangleAlert', 'Warning', 'orange']
        : ['CircleAlert', 'Error', 'red'];
}
function taskRow(t, full) {
  const [ico, msg, c] = result(t),
    g = guestsById(t.id);
  return btn(
    'task',
    `<span style="color:var(--${c})" title="${msg}">${i(ico, 17)}</span><span class="taskname">${esc(taskName(t))}<small>${esc(g ? displayName(g) : t.id || t.node)}</small></span>${full ? `<span class="who">${esc(t.user)}</span><span class="outcome" style="color:var(--${c})">${msg}</span>` : ''}<time title="${esc(new Date(t.starttime * 1000).toLocaleString())}">${age(t.starttime)}</time>`,
    'taskrow',
    `data-task="${tasks.indexOf(t)}"`,
  );
}
function recent() {
  return `<section class="card recent"><div class="panelhead"><h2>Recent tasks</h2>${btn('page', 'View all', 'textbtn', 'data-page="tasks"')}</div>
  ${
    taskList()
      .slice(0, 5)
      .map((t) => taskRow(t, false))
      .join('') || empty(taskError || 'No recent tasks')
  }</section>`;
}
function taskMatches() {
  const q = filters.search.trim().toLowerCase();
  return taskList().filter(
    (t) =>
      (filters.state === 'all' || result(t)[1] === filters.state) &&
      [t.user, t.type, t.id, t.status, t.node, t.upid, taskName(t), guestsById(t.id)?.name]
        .join(' ')
        .toLowerCase()
        .includes(q),
  );
}
function taskRows(list) {
  return list.map((t) => taskRow(t, true)).join('') || empty(taskError || 'No matching tasks');
}
function taskPage() {
  const list = taskMatches();
  return `<section class="card log"><div class="panelhead taskfilter"><h2>Recent tasks <small id="taskCount">${list.length}</small></h2><label class="filter">${i('Search', 15)}<input id="taskSearch" type="search" placeholder="Task, user or machine" aria-label="Filter task history" value="${esc(filters.search)}"></label>${select('taskFilter', 'All results', { Success: 'Success', Active: 'Active', Warning: 'Warning', Error: 'Error' }, filters.state)}</div><div id="taskRows">${taskRows(list)}</div></section>`;
}
const meter = (v, c = 'orange') =>
  `<div class="meter"><b style="width:${clamp(v)}%;background:var(--${v > 90 ? 'red' : c})"></b></div>`;
function storagePage() {
  return `<div id="diskMap"></div><h2 class="st-title">Proxmox storage</h2><div class="storage">${
    stores()
      .map(
        (
          s,
          index,
        ) => `<section class="card" data-volume="${esc(s.storage)}"><div class="panelhead">${i('Database')}<h2>${esc(s.storage)}</h2>${stateBadge(s.status)}</div><strong>${fmtPct(pct(s.disk, s.maxdisk))}</strong>
  ${meter(pct(s.disk, s.maxdisk), 'blue')}<div class="sub">${bytes(s.disk)} used of ${bytes(s.maxdisk)} · <span data-capacity="${index}">${Number.isFinite(s.avail) ? bytes(s.avail) + ' available' : bytes(s.maxdisk - s.disk) + ' unallocated'}</span></div>
  ${facts([
    ['Backend', s.plugintype],
    ['Scope', s.shared ? 'Shared' : 'Local'],
    ['Content', s.content?.split(',').join(', ')],
  ])}<div class="volume-actions">
  ${btn('storageFiles', i('FolderOpen', 14) + 'Files', 'thin', 'data-volume-id="' + esc(s.storage) + '"')}
  ${canReport() ? btn('capacity', i('HardDrive', 14) + 'Capacity', 'thin', 'data-volume-id="' + esc(s.storage) + '"') : ''}</div></section>`,
      )
      .join('') || empty('No visible storage')
  }</div>`;
}
function select(id, label, opts, value) {
  return `<div class="select"><select aria-label="${label}" id="${id}">${Object.entries({
    all: label,
    ...opts,
  })
    .map(([v, n]) => `<option value="${v}" ${v === String(value) ? 'selected' : ''}>${n}</option>`)
    .join('')}</select>${i('ChevronDown', 14)}</div>`;
}
// Per-sign-in only. Inventory refreshes never turn into a cluster-wide IP poll.
const ipIndex=new Map(), ipPending=new Map();
let overviewIps=false;
function showFleetIps() {
  return canReport() && (page === 'guests' || (page === 'overview' && overviewIps));
}
function knownAddresses(g) {
  return ipIndex.get(g.node)?.machines.get(g.type + ':' + g.vmid) || [];
}
function rememberAddresses(data, scope) {
  const at = data.checkedAt || Date.now();
  const collected = new Map((scope === '*' ? nodes().map((n) => n.node) : [scope]).map((n) => [n, new Map()]));
  for (const r of data.rows) {
    if (!r.vmid || !r.address || !collected.has(r.node)) continue;
    const map = collected.get(r.node),
      key = r.type + ':' + r.vmid;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(r);
  }
  for (const [node, machines] of collected) {
    if (ipIndex.get(node)?.at > at) continue;
    for (const rows of machines.values())
      rows.sort(
        (a, b) =>
          Number(a.address.includes(':')) - Number(b.address.includes(':')) ||
          Number(a.source === 'configured') - Number(b.source === 'configured'),
      );
    ipIndex.set(node, { at, machines });
  }
}
async function fetchFleetIps(refresh = false) {
  const node = currentNode,
    account = config;
  if (!showFleetIps() || !node || ipPending.has(node) || (!refresh && Date.now() - ipIndex.get(node)?.at < 20000))
    return;
  ipPending.set(node, account);
  try {
    await request('/api/addresses', { node, refresh });
  } catch {
    if (config === account && refresh && node === currentNode) toast('IP addresses could not be refreshed.');
  } finally {
    if (ipPending.get(node) === account) ipPending.delete(node);
  }
  const body = $('.fleet-table tbody');
  if (config !== account || node !== currentNode || !showFleetIps() || !body) return;
  if (filters.search) {
    const list = listed();
    body.innerHTML = rows(list);
    $('.guests .total').textContent = list.length;
  } else
    for (const row of body.querySelectorAll('tr[data-id]')) {
      const guest = guestsById(row.dataset.id),
        slot = row.querySelector('.fleet-ip');
      if (guest && slot && guest.node === node) slot.innerHTML = fleetIp(guest);
    }
  reveal(body);
}
function fleetIp(g) {
  const items = knownAddresses(g);
  if (!items.length) return `<span>${!ipIndex.has(g.node) && ipPending.has(g.node) ? 'Checking…' : '—'}</span>`;
  const ip = items[0].address;
  const since = new Date(ipIndex.get(g.node).at).toLocaleTimeString();
  return btn(
    'copyIp',
    esc(ip) + (items.length > 1 ? ' +' + (items.length - 1) : ''),
    '',
    `title="Copy ${esc(ip)} · ${items[0].source === 'configured' ? 'Configured' : 'Last seen'} ${esc(since)}" data-ip="${esc(ip)}"`,
  );
}
const match = (g, q) =>
  [
    displayName(g),
    g.vmid,
    g.tags,
    g.node,
    g.type,
    g.type === 'qemu' ? 'vm' : 'ct',
    ...knownAddresses(g).map((r) => r.address),
  ]
    .join(' ')
    .toLowerCase()
    .includes(q.trim().toLowerCase());
// Only use measurements supplied by the inventory. VM disk size is allocated
// storage, not a filesystem reading. A stopped LXC has no current reading.
function fleetUsage(g, field) {
  if (g.status !== 'running' || g.template || (field === 'disk' && g.type !== 'lxc')) return null;
  const value = g[field],
    total = field === 'cpu' ? 1 : g['max' + field];
  return Number.isFinite(value) && value >= 0 && Number.isFinite(total) && total > 0 ? pct(value, total) : null;
}

// A configuration belongs to one sign-in. Record at most one CPU sample per
// inventory refresh, even when the same rows are sorted or filtered repeatedly.
const fleetHistory = new WeakMap();
function fleetTrends() {
  const last = fleetHistory.get(config);
  if (last?.source === resources && last.node === currentNode) return last.samples;
  const samples = new Map();
  const consecutive = last?.node === currentNode && refreshed - last.time < 300000;
  for (const g of guests()) {
    const value = fleetUsage(g, 'cpu');
    if (value === null) continue;
    const old = consecutive && last.samples.get(g.vmid);
    const points = old && old.type === g.type && !(g.uptime < old.uptime) ? old.points.slice(-19) : [];
    points.push(value);
    samples.set(g.vmid, { type: g.type, uptime: g.uptime, points });
  }
  fleetHistory.set(config, { source: resources, node: currentNode, time: refreshed, samples });
  return samples;
}
function fleetSpark(points) {
  const scale = Math.max(10, ...points);
  const line = points
    .map((v, j) => ((j * 100) / (points.length - 1)).toFixed(1) + ',' + (19 - (v / scale) * 17).toFixed(1))
    .join(' ');
  return `<svg class="fleet-trend" viewBox="0 0 100 21" preserveAspectRatio="none" aria-hidden="true"><polygon points="0,21 ${line} 100,21" fill="currentColor" opacity=".1"/><polyline points="${line}" stroke="currentColor" fill="none" stroke-width="1.6" stroke-linejoin="round" vector-effect="non-scaling-stroke"/></svg>`;
}
function listed() {
  const { state, kind, search, order, dir } = filters;
  const metric = ['cpu', 'mem', 'disk'].includes(order);
  const value = (g) => (metric ? fleetUsage(g, order) : order === 'name' ? displayName(g) : g[order]);
  return guests()
    .filter(
      (g) =>
        match(g, search) &&
        (kind === 'all' || g.type === kind) &&
        (state === 'all' || g.status === state || (state === 'pinned' && pinned.includes(g.vmid))),
    )
    .sort((a, b) => {
      const x = value(a),
        y = value(b);
      if (x == null || y == null) return Number(x == null) - Number(y == null);
      return dir * (typeof x === 'number' ? x - y : String(x).localeCompare(y));
    });
}
function guestTable() {
  const sort = (key, label) => {
    const selected = filters.order === key;
    const order = selected ? (filters.dir === 1 ? 'ascending' : 'descending') : 'none';
    return `<th scope="col" aria-sort="${order}">${btn(
      'sort',
      label + i(selected ? (filters.dir === 1 ? 'ArrowUp' : 'ArrowDown') : 'ArrowUpDown', 13),
      '',
      `data-order="${key}"`,
    )}</th>`;
  };
  const list = listed();
  return `<section class="card guests fleet"><div class="panelhead"><h2>Containers &amp; VMs <span class="total">${list.length}</span></h2><div class="controls">${page==='overview'&&canReport()?btn('toggleIps',i('Network',15)+' IPs','thin ip-toggle',`aria-pressed="${overviewIps}" title="Show machine IPs"`):''}<label class="filter">${i('Search', 16)}<input id="filter" aria-label="Filter by name or ID" value="${esc(filters.search)}" placeholder="${showFleetIps()?'Name, ID or IP…':'Filter by name or ID…'}" type="search"></label>
  ${select('kind', 'All types', { qemu: 'VMs', lxc: 'Containers' }, filters.kind)}${select('state', 'All states', { running: 'Running', stopped: 'Stopped', pinned: 'Pinned' }, filters.state)}</div></div>
  <div class="scroll"><table class="fleet-table" aria-label="Containers and VMs on ${esc(currentNode)}"><thead><tr>${sort('name', 'Machine')}${sort('vmid', 'ID')}${sort('status', 'State')}${sort('cpu', 'CPU')}${sort('mem', 'Memory')}${sort('disk', 'Root disk')}${sort('uptime', 'Uptime')}<th scope="col">Actions</th></tr></thead>
  <tbody>${rows(list)}</tbody></table></div></section>`;
}
function updateFleet(table) {
  const machines = listed();
  const list = document.createElement('tbody');
  list.innerHTML = rows(machines);
  $('#main .guests .total').textContent = machines.length;
  // Snapshot before moving any rows. A live HTMLCollection shifts during a sort.
  const fresh = Array.from(list.rows);
  const focus = document.activeElement;
  // Keep the row order stable during keyboard navigation, but keep updating all readings.
  const byId = table.contains(focus) && new Map(fresh.map((row) => [row.dataset.id, row]));
  if (!byId && table.rows.length !== fresh.length) return table.replaceChildren(...fresh);
  Array.from(table.rows).forEach((current, k) => {
    const id = current.dataset.id;
    const row = byId ? byId.get(id) : fresh[k];
    if (byId) byId.delete(id);
    if (!row) {
      if (current.contains(focus)) $('#filter')?.focus({ preventScroll: true });
      return current.remove();
    }
    if (id !== row.dataset.id) return current.replaceWith(row);
    Array.from(current.cells).forEach((cell, j) => {
      const next = row.cells[j];
      if (!next || cell.innerHTML === next.innerHTML) return;
      const restore = cell.contains(focus);
      cell.innerHTML = next.innerHTML;
      if (restore) {
        const replacement = Array.from(cell.querySelectorAll('button')).find(
          (b) => b.dataset.action === focus.dataset.action && b.dataset.kind === focus.dataset.kind,
        );
        (replacement || current.querySelector('button'))?.focus({ preventScroll: true });
      }
    });
  });
  if (byId && byId.size) table.append(...byId.values());
}
function rows(list = listed()) {
  const trends = fleetTrends();
  function reading(g, field, label, color) {
    const value = fleetUsage(g, field);
    const usage = field === 'cpu' ? '' : bytes(g[field]) + ' / ' + bytes(g['max' + field]);
    if (value === null) {
      const reason =
        field === 'disk' && g.type === 'qemu'
          ? 'Proxmox doesn’t report how much space files use inside a VM.'
          : g.status !== 'running'
            ? 'No live reading while offline.'
            : 'No measurement available.';
      const known = field === 'mem' && g.status === 'running' ? bytes(g.mem) : '—';
      return `<td><div class="fleet-missing" title="${reason}">${known}</div></td>`;
    }
    const points = field === 'cpu' && trends.get(g.vmid)?.points;
    const trend = points?.length >= 2;
    const info = trend ? ' · Last ' + points.length + ' readings, peak ' + fmtPct(Math.max(...points)) : '';
    const title = label + ' ' + fmtPct(value) + (usage ? ' · ' + usage : '') + info +
      (interval===1 ? (field!=='disk' && g.live?' · Live host reading':' · Proxmox sample'):'');
    return `<td><div class="fleet-load" title="${title}" aria-label="${title}">
      ${trend ? fleetSpark(points) : meter(value, color)}
      <span>${fmtPct(value)}</span>${usage ? '<small>' + usage + '</small>' : ''}
    </div></td>`;
  }
  return (
    list
      .map((g) => {
        const name = displayName(g);
        const restricted = config.consoleBlockedIds?.includes(g.vmid);
        const locked = g.lock
          ? 'Proxmox lock · ' + g.lock
          : config.protectedIds.includes(g.vmid)
            ? 'Protected machine'
            : '';
        const action = (key, icon, title) =>
          ib(
            'infraMachine',
            icon,
            title + ' · ' + name,
            'fleet-' + key,
            `data-id="${g.vmid}" data-kind="${key}"`,
          );
        const active = !restricted && !g.template && g.status === 'running';
        const files =
          config.sftpEnabled ||
          (g.type === 'qemu' &&
            config.vmExplorerEnabled &&
            canReport() &&
            !config.protectedIds.includes(g.vmid));
        return `<tr data-action="guest" data-id="${g.vmid}">
      <td><button type="button" title="Open details · ${esc(name)}"><span class="type ${g.type}">${typeIcon(g)}</span><span class="name">${esc(name)}</span>${pinned.includes(g.vmid) ? i('Pin', 13) : ''}${locked ? `<span class="fleet-lock" title="${esc(locked)}" aria-label="${esc(locked)}">${i('LockKeyhole', 13)}</span>` : ''}</button></td>
      <td>${g.type === 'qemu' ? 'VM' : 'LXC'} ${g.vmid}${showFleetIps()?`<div class="fleet-ip">${fleetIp(g)}</div>`:''}</td><td>${stateBadge(g.template ? 'template' : g.status)}</td>
      ${reading(g, 'cpu', 'CPU', 'green')}${reading(g, 'mem', 'Memory', 'purple')}${reading(g, 'disk', 'Root filesystem', 'blue')}
      <td>${uptime(g.uptime)}</td><td><div class="fleet-actions">
        ${active && config.consoleEnabled ? action('console', 'SquareTerminal', 'Open console') : ''}
        ${active && files ? action('files', 'FolderOpen', 'Open files') : ''}
        ${active && g.type === 'lxc' && canUseSudo(helpers) ? action('services', 'Activity', 'Services') : ''}
        ${action('details', 'ChevronRight', 'Open details')}
      </div></td></tr>`;
      })
      .join('') ||
    `<tr><td colspan="8">${empty('No matching containers or VMs')}${btn('clear', 'Clear filters', 'textbtn')}</td></tr>`
  );
}

function facts(data) {
  return `<dl>${data.map(([k, v]) => `<div><dt>${k}</dt><dd>${esc(v ?? '—')}</dd></div>`).join('')}</dl>`;
}
function modal(title, body, cls = '', extra = '') {
  const resize=overlay.open && overlay.className===cls ? captureSize(overlay) : null;
  overlay.className = cls;
  overlay.innerHTML = `<div class="modalhead"><h2 id="modalTitle">${title}</h2>${extra}${ib('close', 'X', 'Close')}</div><div class="modalbody">${body}</div>`;
  if (!overlay.open) overlay.showModal();
  else { resize?.(); reveal(overlay.querySelector('.modalbody')); }
}
function search() {
  modal(
    'Jump to',
    `<label class="filter finder">${i('Search')}<input id="find" placeholder="Page, node, name, ID or tag" aria-label="Search pages, nodes and machines" autocomplete="off"></label><div class="results"></div>`,
    'palette',
  );
  const f = $('#find');
  f.oninput = () => {
    const q = f.value.trim().toLowerCase();
    const shortcuts = Object.entries(pages)
      .filter(([key, [, title]]) => pageAllowed(key) && title.toLowerCase().includes(q))
      .map(([key, [ico, title]]) =>
        btn('page', i(ico) + '<span>' + title + '</span><small>Page</small>', '', 'data-page="' + key + '"'),
      )
      .join('');
    const servers = nodes()
      .filter((n) => n.node.toLowerCase().includes(q))
      .map((n) =>
        btn(
          'pickNode',
          i('Server') + '<span>' + esc(n.node) + '</span><small>Node</small>' + stateBadge(n.status),
          '',
          'data-node="' + esc(n.node) + '"',
        ),
      )
      .join('');
    const hits = resources
      .filter((g) => g.vmid && match(g, f.value))
      .map((g) =>
        btn(
          'guest',
          typeIcon(g) +
            `<span>${esc(displayName(g))}</span><small>${esc(g.node)} · ${g.vmid}</small>${stateBadge(g.status)}`,
          '',
          `data-id="${g.vmid}"`,
        ),
      )
      .join('');
    $('.results').innerHTML =
      (q ? shortcuts + servers + hits : hits + servers + shortcuts) || empty('No matching pages or machines');
  };
  f.onkeydown = (e) => {
    if (e.key === 'Enter') $('.results button')?.click();
    if (e.key === 'ArrowDown') $('.results button')?.focus();
  };
  f.oninput();
  f.focus();
}
function sidebarSettings() {
  modal(
    'Sidebar pages',
    `<p>Choose which pages appear in this browser. Hiding a page doesn’t change access or delete data.</p>
  <div class="op-choices">${Object.entries(pages)
    .filter(([k]) => pageAllowed(k))
    .map(
      ([k, [ico, title]]) =>
        `<label>${i(ico, 16)}${title}<input type="checkbox" data-visibility="${k}" ${hiddenPages.has(k) ? '' : 'checked'}></label>`,
    )
    .join('')}</div>
  <div class="setting">${btn('settings', 'Back to preferences', 'thin')}${btn('showPages', 'Show all', 'thin')}</div>`,
  );
}
function togglePin(id) {
  pinned = pinned.includes(id) ? pinned.filter((v) => v !== id) : [...pinned, id];
  if (config.persistWorkspace !== false) save(pinKey(), pinned);
  shell();
  render(true);
}
function settings() {
  const idleOptions = new Map([
    [5, '5 minutes'],
    [10, '10 minutes'],
    [15, '15 minutes'],
    [30, '30 minutes'],
    [45, '45 minutes'],
    [60, '1 hour'],
    [90, '90 minutes'],
    [120, '2 hours'],
    [240, '4 hours'],
    [480, '8 hours'],
    [720, '12 hours'],
    [1440, '24 hours'],
    [0, 'Never'],
  ]);
  const idleValue = helpers.idleMinutes?.() ?? 60;
  const named = canHost() && user !== 'root@pam';
  const access = named
    ? `<div class="setting">Host access<span>${isOwner(helpers) ? 'Atlas owner' : canUseSudo(helpers) ? 'Operator' : 'Linux login'} · ${esc(user)}</span></div>
    <p>Host files and folder scans use your Linux permissions. ${canUseSudo(helpers) ? 'Atlas uses sudo for approved container operations.' : 'Sudo is off for this account.'}${isOwner(helpers) ? ' Choose Administrator files in the host explorer for elevated access.' : ''}</p>`
    : '';
  modal(
    'Preferences',
    `<div class="setting">Refresh interval${select('interval', 'Manual', refreshOptions, interval || 'all')}</div>
    <p>Live checks every second. Connected Linux hosts can report CPU and RAM directly for the node and LXCs. VMs and other hosts use Proxmox readings, which may repeat. History uses slower samples. Outside Live, console meters check every five seconds. Refresh Storage and Services manually.</p>
    <div class="setting"><label for="idleMinutes">Sign out when idle</label><div class="select">
      <select id="idleMinutes" aria-label="Sign out when idle">${Array.from(idleOptions, ([minutes, label]) => `<option value="${minutes}"${minutes === idleValue ? ' selected' : ''}>${label}</option>`).join('')}</select>${i('ChevronDown', 14)}
    </div></div>
    <p>This browser remembers your choice for this account. Only your input resets the timer. Console output and automatic refreshes don’t count. Even with Never, sessions end after 24 hours. Proxmox, the proxy or an Atlas restart can sign you out sooner.</p>
    <div class="setting">Appearance${btn('theme', i(light ? 'Sun' : 'Moon') + (light ? 'Light' : 'Dark'), 'thin')}</div>
    <div class="setting">Sidebar pages${btn('pages', 'Customize', 'thin')}</div>
    ${user === 'root@pam' && config.hostPolicyEnabled ? `<div class="setting">Host access${btn('hostAccess', 'Manage accounts', 'thin')}</div>` : access}
    ${config.atlasOwner ? `<div class="setting">Create VMs and LXCs<span title="ENABLE_MACHINE_CREATE">${config.machineCreateEnabled ? 'Enabled' : 'Disabled on server'}</span></div>` : ''}
    <div class="setting">Power controls<span>${config.powerEnabled ? 'Enabled' : 'Disabled'}</span></div>
    ${canReport() && config.filePermissionsEnabled ? `<div class="setting">File permissions${btn('filePermissions', 'Manage access', 'thin')}</div>` : ''}
    <div class="setting">Clear pinned items${btn('unpin', 'Clear pins', 'thin')}</div>
    <p>Press Ctrl+K or ⌘K to find a page, node, container or VM.</p>
    ${canReport() ? `<div class="setting">Atlas v${atlasVersion}${btn('atlasRelease', 'Update status' + i('ChevronRight', 14), 'thin')}</div>` : `<p class="version">Atlas ${atlasVersion}</p>`}`,
  );
  const idle = overlay.querySelector('#idleMinutes');
  idle.onchange = async () => {
    if (!idle.value || !idleOptions.has(Number(idle.value)) || !idle.isConnected) return;
    idle.disabled = true;
    try {
      await helpers.setIdleMinutes(Number(idle.value));
    } catch (err) {
      if (idle.isConnected) {
        idle.value = String(helpers.idleMinutes());
        toast(err.message || 'Could not update the idle timer.');
      }
    } finally {
      idle.disabled = false;
    }
  };
}
function taskDetail(t) {
  const g = guestsById(t.id);
  modal(
    esc(taskName(t)),
    facts([
      ['Node', t.node],
      ['Target', g ? `${displayName(g)} (${t.id})` : t.id || '—'],
      ['Result', t.status || 'Active'],
      ['Account', t.user],
      ['Started', new Date(t.starttime * 1000).toLocaleString()],
      ['Duration', t.endtime ? t.endtime - t.starttime + 's' : 'In progress'],
      ['Task ID', t.upid],
    ]) +
      (g ? btn('guest', 'View details', 'thin', `data-id="${g.vmid}"`) : '') +
      '<section class="tasklog"><div><strong>Task output</strong><button type="button" class="textbtn" data-log="copy">Copy page</button><button class="textbtn" type="button" data-log="refresh">Refresh</button></div><pre tabindex="0" aria-label="Task output"></pre><div><button type="button" class="thin" data-log="prev">Previous</button><button type="button" class="thin" data-log="next">Next</button></div></section>',
  );
  const log = overlay.querySelector('.tasklog'),
    output = log.querySelector('pre');
  const prev = log.querySelector('[data-log="prev"]'),
    next = log.querySelector('[data-log="next"]');
  let start = 0;
  async function readLog() {
    log.querySelectorAll('button').forEach((b) => (b.disabled = true));
    prev.hidden = start === 0;
    next.hidden = true;
    output.textContent = 'Reading output…';
    try {
      const response = await request('/api/manage/tasklog', { node: t.node, upid: t.upid, start });
      output.textContent = response.lines.map((row) => row.n + '  ' + row.t).join('\n') || 'No output yet.';
      next.hidden = !response.more;
      output.scrollTop = 0;
    } catch (e) {
      output.textContent = e.message;
    } finally {
      log.querySelectorAll('button').forEach((b) => (b.disabled = false));
    }
  }
  log.onclick = async (e) => {
    const action = e.target.dataset.log;
    if (!action) return;
    if (action === 'copy') {
      try {
        await navigator.clipboard.writeText(output.textContent);
        toast('Task output copied');
      } catch {
        const range = document.createRange();
        range.selectNodeContents(output);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        toast('Press Ctrl+C to copy task output.');
      }
      return;
    }
    start += action === 'prev' ? -100 : action === 'next' ? 100 : 0;
    readLog();
  };
  readLog();
}
function canMachine(id, action) {
  const g = guestsById(id);
  if (!g || !user) return false;
  if (config.consoleBlockedIds?.includes(Number(g.vmid)) && !['details', 'pin'].includes(action))
    return false;
  if (['snapshot', 'backup', 'restore'].includes(action)) return canRecover(g, action, helpers);
  if (action === 'checkUpdates' || action === 'folderSizes')
    return canUseSudo(helpers) && g.type === 'lxc' && !g.template && g.status === 'running';
  if (action === 'grow')
    return (
      !g.template &&
      !config.protectedIds.includes(+g.vmid) &&
      canReport() &&
      config.growEnabled &&
      config.machineSettingsEnabled
    );
  if (action === 'details' || action === 'pin') return true;
  if (action === 'errors') return !g.template && canReadErrors(helpers, g);
  if (g.template) return false;
  if (['network', 'firewall'].includes(action)) return canReport();
  if (action === 'ports')
    return g.type === 'lxc' && g.status === 'running' && canReport() && canUseSudo(helpers)
      && config.configuredNodes?.includes(g.node);
  if (action === 'services') return g.type === 'lxc' && canUseSudo(helpers);
  if (Object.hasOwn(actions, action)) {
    if (!config.powerEnabled || config.protectedIds.includes(Number(g.vmid))) return false;
    if (action === 'start') return g.status === 'stopped';
    return g.status === 'running' && (action !== 'reset' || (g.type === 'qemu' && canReport()));
  }
  if (action === 'edit') return !g.template && config.machineSettingsEnabled && canReport();
  return (
    !g.template &&
    g.status === 'running' &&
    (action === 'files' || (action === 'console' && config.consoleEnabled))
  );
}
async function openMachine(id, action, consoleId) {
  if (!canMachine(id, action)) return;
  const g = guestsById(id);
  if (consoleId != null && (action === 'errors' || action === 'files')) {
    const tile = consoleFor({ ...g, consoleId });
    if (!tile) return;
    if (overlay.open) overlay.close();
    if (page !== 'consoles') go('consoles', { node: g.node, tile: tile.vmid });
    desk.jump(tile.vmid);
    const scoped = { ...g, consoleId: tile.vmid };
    return action === 'files' ? helpers.openFiles(scoped) : helpers.openErrors(scoped);
  }
  if (['snapshot', 'backup', 'restore'].includes(action)) {
    detailVersion++;
    return showRecovery(g, action, helpers);
  }
  if (action === 'grow') {
    detailVersion++;
    return showDiskGrowth(g, helpers);
  }
  if (['network', 'firewall'].includes(action)) {
    if (overlay.open) overlay.close();
    return go(action, { node: g.node, scope: String(g.vmid) });
  }
  if (action === 'folderSizes') return helpers.examineSpace(g);
  if (action === 'checkUpdates') {
    if (overlay.open) overlay.close();
    go('updates', { node: g.node });
    const select = $('#report-updates [data-check-id="' + g.vmid + '"]');
    if (select) {
      select.click();
      $('#report-updates [data-hr=checkOne]')?.click();
    }
    return;
  }
  if (action === 'pin') {
    togglePin(g.vmid);
    return;
  }
  if (action === 'details') return showGuest(g);
  if (action === 'errors') return helpers.openErrors(g);
  if (action === 'services' || action === 'ports') {
    if (overlay.open) overlay.close();
    serviceFocus = {id:Number(id),ports:action==='ports'};
    go('services', { node: g.node });
    return;
  }
  if (Object.hasOwn(actions, action)) return powerDialog(action, g);
  if (action === 'edit') {
    if (!overlay.open) remember(page, { guest: g.vmid, tile: trail[position]?.tile || null });
    detailVersion++;
    detailGuest = g;
    return editMachine(g, helpers);
  }
  overlay.close();
  if (action === 'console') {
    go('consoles', { node: g.node, tile: desk.primaryId(g.vmid) ?? g.vmid });
    desk.add(g);
  } else if (page === 'consoles' && consoleFor(g))
    await helpers.openFiles({ ...g, consoleId: consoleFor(g).vmid });
  else {
    go('files', { node: g.node });
    await mainTools.pick(g);
  }
}
function canNode(name) {
  return (
    canReport() &&
    config.powerEnabled &&
    config.nodeRestartEnabled &&
    nodes().some((n) => n.node === name && n.status === 'online')
  );
}
function restartNode(name) {
  if (!canNode(name) || pending || confirmBox.open) return;
  const affected = resources.filter(g=>g.node===name && ['lxc','qemu'].includes(g.type) && g.status==='running').length;
  const phrase = 'RESTART ' + name,
    account = user;
  confirmBox.innerHTML =
    '<div class="modalhead"><h2 id="confirmTitle">Restart node ' +
    esc(name) +
    '?</h2></div>' +
    '<div class="modalbody"><p>Every running VM and container on this node will be interrupted. Atlas may disconnect.</p>' +
    '<p class="restart-impact">' + affected +
    (affected === 1 ? ' running machine visible on ' : ' running machines visible on ') + esc(name) + '</p>' +
    '<label class="restart-label">Type <strong>' +
    esc(phrase) +
    '</strong> to continue<input autocomplete="off" spellcheck="false"></label>' +
    '<div class="power">' +
    btn('cancel', 'Cancel', 'thin') +
    '<button type="button" class="restart-confirm" disabled>Restart node</button></div><div role="alert" id="actionError"></div></div>';
  const input = confirmBox.querySelector('input'),
    send = confirmBox.querySelector('.restart-confirm'),
    cancel = confirmBox.querySelector('[data-action=cancel]');
  input.oninput = () => {
    send.disabled = input.value !== phrase;
  };
  send.onclick = async () => {
    if (!canNode(name) || account !== user || pending || input.value !== phrase || !confirmBox.open) return;
    pending = input.disabled = send.disabled = cancel.disabled = true;
    try {
      await request('/api/node/reboot', { node: name, confirmation: input.value });
      confirmBox.close();
      toast('Restart requested for ' + name + '.');
    } catch (e) {
      if (send.isConnected) {
        confirmBox.querySelector('#actionError').textContent = e.message;
        cancel.disabled = false;
      }
    } finally {
      pending = false;
    }
  };
  confirmBox.showModal();
  input.focus();
}
function pinButton(g) {
  return ib(
    'pin',
    'Pin',
    pinned.includes(g.vmid) ? 'Unpin from sidebar' : 'Pin to sidebar',
    pinned.includes(g.vmid) ? 'pinned' : '',
    `data-id="${g.vmid}"`,
  );
}
function machineStats(d) {
  const active = d.status === 'running';
  const cpus = d.cpus || d.maxcpu;
  const cpu = active ? d.cpu * 100 : null;
  const mem = active ? pct(d.mem, d.maxmem) : null;
  const disk = d.type === 'lxc' && active && Number.isFinite(d.disk) ? pct(d.disk, d.maxdisk) : null;
  const cell = (label, icon, color, value, description) =>
    `<div style="--series:var(--${color})"><span>${i(icon, 14)}${label}</span>
      <strong>${fmtPct(value)}</strong>${meter(value, color)}<small>${description}</small></div>`;
  return (
    cell('CPU', 'Cpu', 'orange', cpu, esc(cpus || '—') + (cpus === 1 ? ' vCPU' : ' vCPUs')) +
    cell('Memory', 'MemoryStick', 'purple', mem, (active ? bytes(d.mem) + ' / ' : '') + bytes(d.maxmem)) +
    (Number.isFinite(disk)
      ? cell('Root disk', 'HardDrive', 'blue', disk, bytes(d.disk) + ' / ' + bytes(d.maxdisk))
      : `<div style="--series:var(--blue)"><span>${i('HardDrive', 14)}Disk</span><strong>${bytes(d.maxdisk)}</strong><small>Allocated</small></div>`)
  );
}
function machineIO(d) {
  return [
    ['ArrowDown', 'Received', d.netin],
    ['ArrowUp', 'Sent', d.netout],
    ['ArrowDownToLine', 'Disk reads', d.diskread],
    ['ArrowUpFromLine', 'Disk writes', d.diskwrite],
  ]
    .map(([icon, label, value]) => `<div>${i(icon, 14)}${label}<b>${bytes(value)}</b></div>`)
    .join('');
}
function readingSource(d) {
  return interval === 1
    ? d.live
      ? 'Live CPU & RAM'
      : 'Proxmox sample'
    : interval
      ? `Every ${interval}s`
      : 'Manual';
}
function updateDetail(d) {
  const stats = $('#detail .machine-stats');
  if (!stats) return;
  const tmp = document.createElement('template');
  tmp.innerHTML = machineStats(d);
  Array.from(stats.children).forEach((cell, k) => {
    const changed = tmp.content.children[k];
    if (!changed || cell.innerHTML === changed.innerHTML) return;
    if (cell.children.length !== changed.children.length) cell.innerHTML = changed.innerHTML;
    else {
      for (const key of ['strong', 'small'])
        cell.querySelector(key).textContent = changed.querySelector(key).textContent;
      const bar = cell.querySelector('.meter b');
      if (bar) bar.style.cssText = changed.querySelector('.meter b').style.cssText;
    }
  });
  const io = $('#detail .machine-io');
  const html = machineIO(d);
  if (io._html !== html) {
    io.innerHTML = html;
    io._html = html;
  }
  $('#detail-uptime').textContent = uptime(d.uptime);
  $('#detail .reading-source').textContent = readingSource(d);
}
let readingDetail = false;
async function refreshDetail() {
  const g = detailGuest,
    panel = $('#detail'),
    account = config;
  if (!g || !panel || readingDetail || !interval || panel.hasAttribute('data-detached')) return;
  readingDetail = true;
  try {
    const rows = await request('/api/resources');
    if (account !== config || detailGuest !== g || !panel.isConnected || !overlay.open || document.hidden) return;
    const d = rows.find((r) => r.node === g.node && r.type === g.type && r.vmid === g.vmid);
    if (!d || d.status !== g.status) {
      panel.setAttribute('data-detached', '');
      panel.querySelector('.reading-source').textContent = 'Status changed · reopen details';
      panel.querySelectorAll('[data-power]').forEach((btn) => (btn.disabled = true));
      return;
    }
    updateDetail(d);
  } catch {
    if (panel.isConnected) panel.querySelector('.reading-source').textContent = 'Stale · retrying';
  } finally {
    readingDetail = false;
  }
}
// History has a much slower cadence. Redraw only its plot on a background
// update, preserving focus, table selection and the rest of the dashboard.
async function updateNodeChart(load, background = false) {
  const panel = $('#main .grid .chart'),
    n = nodes().find((row) => row.node === currentNode);
  if (!panel || n?.status !== 'online' || panel.getAttribute('aria-busy') === 'true') return;
  const requested = period;
  if (load) {
    panel.setAttribute('aria-busy', 'true');
    let next, error;
    try {
      next = await series(n, requested);
    } catch (e) {
      next = [];
      error = e.message;
    }
    panel.removeAttribute('aria-busy');
    if (!panel.isConnected || n.node !== currentNode || page !== 'overview') return;
    if (requested !== period) return updateNodeChart(true);
    historyData = next;
    historyError = error || '';
    chartNode = currentNode;
    chartTime = Date.now();
  }
  const template = document.createElement('template');
  template.innerHTML = chartPanel(historyData, historyError);
  const fresh = template.content.firstElementChild;
  const focus = panel.contains(document.activeElement);
  const selected = document.activeElement?.dataset?.action;
  if (background && fresh.className === panel.className) {
    panel.lastElementChild.replaceWith(fresh.lastElementChild);
    return;
  }
  panel.replaceWith(fresh);
  if (focus)
    fresh
      .querySelector(selected === 'mode' ? '[data-action=mode]' : '.switch .active')
      ?.focus({ preventScroll: true });
  reveal(fresh.lastElementChild);
}
async function changeDetailChart(load) {
  const old = $('#detail .chart'),
    g = detailGuest;
  if (!old || !g) return;
  const version = ++detailVersion;
  const focus = old.contains(document.activeElement);
  let next = activeHistory,
    error;
  if (load) {
    chartTime = 0;
    old.setAttribute('aria-busy', 'true');
    old.querySelectorAll('button').forEach((b) => (b.disabled = true));
    try {
      next = await series(g, period);
    } catch (e) {
      next = [];
      error = e.message;
    }
  }
  if (!old.isConnected || version !== detailVersion || !overlay.open) return;
  activeHistory = next;
  old.outerHTML = chartPanel(next, error, true);
  const chart = $('#detail .chart');
  if (focus && (document.activeElement === document.body || document.activeElement === overlay))
    chart.querySelector(load ? '.switch .active' : '[data-action=mode]')?.focus({ preventScroll: true });
  reveal(chart.querySelector('.plot') || chart);
}
async function showGuest(g, restored = false) {
  if (!g) return;
  if (!restored) remember(page, { guest: Number(g.vmid), tile: trail[position]?.tile || null });
  const version = ++detailVersion;
  detailGuest = g;
  activeHistory = [];
  modal(
    esc(displayName(g)),
    `<div class="sub machine-meta">${typeIcon(g)}${g.type === 'qemu' ? 'VM' : 'LXC'} ${g.vmid} · ${esc(g.node)} ${stateBadge(g.status)}
    <span>${i('Clock', 14)}<span id="detail-uptime">${uptime(g.uptime)}</span></span></div>
    <div id="detail" data-machine-id="${g.vmid}"></div>`,
    'drawer',
    arrows() + pinButton(g),
  );
  syncArrows();
  const panel = $('#detail'),
    network = canReport() && !g.template;
  const quick = (permission, action, icon, label, cls = 'thin') =>
    canMachine(g.vmid, permission) ? btn(action, i(icon, 16) + label, cls) : '';
  const tabs = [['summary', 'Overview'], ...(network ? [['links', 'Network']] : []), ['disks', 'Recovery']];
  const actionsForRecovery = ['snapshot', 'backup', 'restore', 'grow']
    .filter((k) => canMachine(g.vmid, k))
    .map((k) => {
      const [icon, title] = {
        snapshot: ['Layers', 'Take snapshot'],
        backup: ['Archive', 'Back up'],
        restore: ['History', 'Restore snapshot'],
        grow: ['HardDrive', 'Grow disk'],
      }[k];
      return btn('recover', i(icon, 16) + title, 'thin', `data-id="${g.vmid}" data-kind="${k}"`);
    })
    .join('');
  panel.innerHTML = `<div class="machine-power">
      <div data-controls>${i('ShieldCheck', 14)}Checking status…</div>
      ${link('Open in Proxmox', 'textbtn', `/#v1:0:=${g.type}%2F${g.vmid}:4:5:::::::`)}</div>
    <div class="guesttools machine-quick">${quick('console', 'console', 'SquareTerminal', 'Console', 'primary')}${quick('files', 'files', 'FolderOpen', 'Files')}${quick('edit', 'editMachine', 'SlidersHorizontal', 'Settings')}${quick('services', 'machineServices', 'Activity', 'Services')}</div>
    <div class="machine-access">${network ? '<div id="networkAccess"></div>' : ''}
      ${quick('errors', 'machineErrors', 'TriangleAlert', 'Error logs', 'textbtn')}</div>
    <div class="machine-tabs" role="group" aria-label="Machine details">${tabs.map(([key, label]) => btn('detailTab', label, '', `data-section="${key}" aria-controls="detail-${key}" aria-pressed="${key === 'summary'}"`)).join('')}</div>
    <div class="machine-pages">
    <section id="detail-summary">
      <div class="machine-stats">${machineStats(g)}</div>
      <div class="card chart" aria-busy="true"><div class="panelhead"><h2>Performance</h2></div><div class="empty">Loading history…</div></div>
      <div class="machine-io">${machineIO(g)}</div>
    </section>
    ${
      network
        ? `<section id="detail-links" hidden>
      <div class="machine-options">${['network', 'firewall'].map((k) => btn('infraMachine', i(pages[k][0], 16) + (k === 'network' ? 'Adapters' : 'Firewall'), 'thin', `data-id="${g.vmid}" data-kind="${k}"`)).join('')}</div>
<div class="machine-addresses"></div></section>`
        : ''
    }
    <section id="detail-disks" hidden>
      <h3>Snapshots & backups</h3>
      <div class="machine-options">${btn('inspect', i('Archive', 16) + 'Snapshots & notes', 'thin')}${actionsForRecovery}</div>
      <h3>Storage</h3>
      <div class="machine-options">${quick('folderSizes', 'folderSizes', 'FolderOpen', 'Folder sizes')}</div>
      ${facts([
        ['Disk allocation', bytes(g.maxdisk)],
        ['Disk reads', bytes(g.diskread)],
        ['Disk writes', bytes(g.diskwrite)],
      ])}
    </section></div>
    <div class="machine-foot"><div class="tags">${(g.tags || '')
      .split(/[;, ]/)
      .filter(Boolean)
      .map((t) => `<span>${esc(t)}</span>`)
      .join('')}</div><small class="reading-source">${readingSource(g)}</small></div>`;
  if (network) showAddresses($('#networkAccess'), g, helpers);
  const current = () => panel.isConnected && overlay.open && detailGuest === g;
  const status = request('/api/status?' + new URLSearchParams(target(g)))
    .then((s) => {
      if (!current()) return;
      const d = { ...g, ...s };
      if (s.status) g.status = s.status;
      overlay.querySelector('.sub .status').outerHTML = stateBadge(d.status);
      const controls = panel.querySelector('[data-controls]');
      controls.innerHTML = config.protectedIds.includes(+g.vmid)
        ? i('ShieldCheck', 15) + 'Power locked'
        : !config.powerEnabled
          ? 'Power controls disabled'
          : `<div class="power">${['start', 'reboot', 'shutdown']
              .filter((k) => canMachine(g.vmid, k))
              .map((k) => btn('power', i(actions[k][0], 15) + actions[k][1], 'thin', `data-power="${k}"`))
              .join('')}</div>`;
      updateDetail(d);
      reveal(controls);
    })
    .catch((e) => {
      if (current()) panel.querySelector('[data-controls]').textContent = e.message;
    });
  const h = await series(g, period).then(
    (data) => ({ data }),
    (e) => ({ data: [], error: e.message }),
  );
  if (current() && detailVersion === version) {
    activeHistory = h.data;
    panel.querySelector('.chart').outerHTML = chartPanel(activeHistory, h.error, true);
    reveal(panel.querySelector('.chart'));
  }
  await status;
}
function powerDialog(a, g = detailGuest) {
  if (!g || pending || confirmBox.open || !canMachine(g.vmid, a)) return;
  confirmBox.innerHTML = `<div class="modalhead"><h2 id="confirmTitle">${actions[a][1]} ${esc(displayName(g))}?</h2></div>
    <div class="modalbody"><p>${esc(g.node)} · ${g.type === 'qemu' ? 'VM' : 'LXC'} ${g.vmid}</p><p>${a === 'reset' ? 'A hard reset skips shutdown. Unsaved work may be lost and files can be damaged. ' : ''}${a === 'start' ? 'This will power on the selected machine.' : 'Running services will be interrupted.'}</p>
    <div class="power">${btn('cancel', 'Cancel', 'thin')}${btn('sendPower', actions[a][1], a === 'reset' ? 'restart-confirm' : 'primary', `data-power="${a}" data-id="${g.vmid}" data-node="${esc(g.node)}" data-kind="${g.type}"`)}</div><div role="alert" id="actionError"></div></div>`;
  confirmBox.showModal();
}
async function issuePower(a, d) {
  if (pending || !confirmBox.open) return;
  const g = guestsById(d.id);
  if (!canMachine(d.id, a) || g.node !== d.node || g.type !== d.kind) {
    confirmBox.close();
    toast('The machine’s status changed. Refresh and try again.');
    return;
  }
  pending = true;
  confirmBox.querySelectorAll('button').forEach((b) => (b.disabled = true));
  try {
    await request('/api/power', { ...target(g), action: a });
    confirmBox.close();
    overlay.close();
    toast(`${actions[a][1]} requested. Check Task history for the result.`);
    await refresh();
    setTimeout(() => {
      if (user && !overlay.open) refresh();
    }, 4000);
  } catch (e) {
    if (!$('#actionError')) return;
    $('#actionError').textContent = e.message;
    $('#confirm [data-action=cancel]').disabled = false;
  } finally {
    pending = false;
  }
}
overlay.onclose = () => {
  if (overlay.open) return;
  if (user && trail[position]?.guest && position > 0) moveHistory(-1);
  detailGuest = null;
  activeHistory = [];
  detailVersion++;
  const exit = overlay.getAnimations?.().find(animation=>animation.transitionProperty==='opacity');
  if(exit) exit.finished.catch(()=>{}).then(()=>{if(!overlay.open)overlay.replaceChildren();});
  else overlay.replaceChildren();
};
overlay.oncancel = (e) => {
  if (machineBusy(overlay) || machineDirty(overlay)) {
    e.preventDefault();
    canLeaveMachine(overlay).then((ok) => {
      if (ok) overlay.close();
    });
  }
};
window.addEventListener('beforeunload', (e) => {
  if (
    machineDirty(overlay) ||
    machineBusy(overlay) ||
    helpers.startupDrafts.size ||
    mainTools.unsaved() ||
    panels.unsaved()
  ) {
    e.preventDefault();
    e.returnValue = true;
  }
});
confirmBox.oncancel = (e) => {
  if (pending) e.preventDefault();
};
for (const el of [overlay, confirmBox])
  el.onclick = async (e) => {
    if (e.target !== el || pending) return;
    const r = el.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) {
      if (el !== overlay || (await canLeaveMachine(overlay))) el.close();
    }
  };
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    $('.layout')?.classList.remove('open');
    $('header .mobile')?.setAttribute('aria-expanded', 'false');
  }
  if (
    !overlay.open &&
    !document.querySelector('dialog[open]') &&
    (e.ctrlKey || e.metaKey) &&
    e.key.toLowerCase() === 'k' &&
    user &&
    !confirmBox.open
  ) {
    e.preventDefault();
    detailVersion++;
    detailGuest = null;
    search();
  }
});
document.addEventListener('input', (e) => {
  if (e.target.id === 'taskSearch') {
    filters.search = e.target.value;
    const matches = taskMatches();
    $('#taskCount').textContent = matches.length;
    $('#taskRows').innerHTML = taskRows(matches);
    reveal($('#taskRows'));
  }
  if (e.target.id === 'filter') {
    filters.search = e.target.value;
    $('.fleet-table tbody').innerHTML = rows();
    reveal($('.fleet-table tbody'));
    $('.guests .total').textContent = listed().length;
  }
});
document.addEventListener('change', (e) => {
  const { id, value } = e.target;
  if (id === 'overviewNode') {
    if (value !== currentNode && nodes().some((n) => n.node === value)) {
      go(page, { node: value });
      $('#overviewNode')?.focus({ preventScroll: true });
    }
    return;
  }
  if (e.target.hasAttribute('data-visibility')) {
    const key = e.target.dataset.visibility;
    if (!pageAllowed(key)) return;
    if (e.target.checked) hiddenPages.delete(key);
    else hiddenPages.add(key);
    save(sidebarKey(), [...hiddenPages]);
    shell();
    return;
  }
  if (id === 'interval') {
    const rate = value === 'all' ? 0 : refreshRate(value);
    save('refresh', rate);
    applyRefreshRate(rate);
  }
  if (['state', 'kind', 'taskFilter'].includes(id)) {
    filters[id === 'kind' ? 'kind' : 'state'] = value;
    render();
  }
});
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-action]');
  if (!b || b.disabled) return;
  const d = b.dataset,
    id = d.action === 'jumpConsole' || d.action === 'closeConsole' ? d.id : Number(d.id),
    a = d.action;
  if (!['nav', 'toggleConsoles', 'closeConsole', 'dockOptions', 'toggleConsoleTree'].includes(a)) {
    $('.layout')?.classList.remove('open');
    $('header .mobile')?.setAttribute('aria-expanded', 'false');
  }
  switch (a) {
    case 'atlasRelease':
      await releases.show();
      break;
    case 'show': {
      const f = $('input[name=password]'),
        show = f.type === 'password';
      f.type = show ? 'text' : 'password';
      b.innerHTML = i(show ? 'EyeOff' : 'Eye');
      b.setAttribute('aria-label', (b.title = show ? 'Hide password' : 'Show password'));
      break;
    }
    case 'cancelOtp':
      login();
      break;
    case 'theme':
      light = !light;
      theme();
      if (!user) {
        b.innerHTML = i(light ? 'Moon' : 'Sun');
        break;
      }
      shell();
      if (overlay.open) settings();
      break;
    case 'back':
    case 'forward':
      if (!stepInside(a === 'back' ? -1 : 1)) moveHistory(a === 'back' ? -1 : 1);
      break;
    case 'expandFiles':
    case 'returnFiles':
    case 'returnErrors':
    case 'expandErrors':
    case 'hideFiles':
      await panels.action(b);
      break;
    case 'dockOptions': {
      const id = pinKeyFor(b);
      const tile =
        id === 'files'
          ? { vmid: id, name: 'File explorer' }
          : desk.list().find((t) => String(t.vmid) === id.replace(/^panel:/, ''));
      if (tile) showDockOptions(b, tile, dock.current(), dock.pin, id);
      break;
    }
    case 'showMainFiles':
      go('files');
      break;
    case 'unpinMainFiles':
      dock.pin('files', 'none');
      break;
    case 'swapDock':
    case 'unpinConsole':
    case 'backToConsoles':
    case 'flipDock':
      dock.action(a);
      break;
    case 'toggleConsoles':
      consoleGroup = !consoleGroup;
      save('consoleGroup', consoleGroup);
      consoleChanged();
      break;
    case 'addConsole':
      if (page !== 'consoles') go('consoles');
      desk.picker();
      break;
    case 'jumpConsole': {
      const tile = desk.list().find((t) => String(t.vmid) === id);
      if (!tile) break;
      go('consoles', { tile: tile.vmid, node: tile.node });
      desk.jump(tile.vmid);
      break;
    }
    case 'closeConsole':
      desk.close(id);
      break;
    case 'nav':
      if (matchMedia('(max-width: 900px)').matches) {
        const open = $('.layout').classList.toggle('open');
        $('header .mobile').setAttribute('aria-expanded', String(open));
      } else {
        collapsed = !collapsed;
        save('collapsed', collapsed);
        shell();
      }
      break;
    case 'refresh':
      await refresh(true);
      break;
    case 'restartOverview':
      if(page==='overview' && currentNode===d.node) restartNode(d.node);
      break;
    case 'infraMachine':
    case 'recover':
      return openMachine(id, d.kind);
    case 'storageFiles':
      return uploads.browse(currentNode, d.volumeId);
    case 'capacity':
      return showCapacity(
        stores().find((s) => s.storage === d.volumeId),
        helpers,
      );
    case 'metric':
      return showMetric(d.metric, helpers);
    case 'hostSession':
      return connectHost(d.node, helpers);
    case 'showPages':
      hiddenPages.clear();
      save(sidebarKey(), []);
      shell();
      sidebarSettings();
      break;
    case 'pages':
      sidebarSettings();
      break;
    case 'openHost':
      return helpers.hostShell(d.node);
    case 'pickNode':
      if (overlay.open) overlay.close();
      go('overview', { node: d.node });
      break;
    case 'page':
      if (!pageAllowed(d.page)) return;
      if (overlay.open) overlay.close();
      if (d.page === 'errors') logScope = null;
      go(d.page);
      break;
    case 'console': {
      const g = detailGuest;
      overlay.close();
      go('consoles', { node: g.node, tile: desk.primaryId(g.vmid) ?? Number(g.vmid) });
      desk.add(g);
      break;
    }
    case 'files': {
      const g = detailGuest;
      overlay.close();
      go('files', { node: g.node });
      mainTools.pick(g);
      break;
    }
    case 'machineErrors':
      if (detailGuest) await openMachine(detailGuest.vmid, 'errors');
      break;
    case 'machineServices':
      if (detailGuest) await openMachine(detailGuest.vmid, 'services');
      break;
    case 'editMachine':
      if (detailGuest) await openMachine(detailGuest.vmid, 'edit');
      break;
    case 'inspect':
      await tools.inspect(detailGuest);
      break;
    case 'createMachine':
      await createMachine(currentNode, d.type);
      break;
    case 'node':
      go(page, { node: d.node });
      break;
    case 'folderSizes':
      if (detailGuest) await openMachine(detailGuest.vmid,'folderSizes');
      break;
    case 'detailTab': {
      const root = b.closest('#detail');
      if (!root || b.getAttribute('aria-pressed') === 'true') break;
      const section = root.querySelector('#detail-' + d.section);
      if (!section) break;
      const resize = captureSize(root.querySelector('.machine-pages'));
      root
        .querySelectorAll('.machine-tabs button')
        .forEach((el) => el.setAttribute('aria-pressed', String(el === b)));
      root.querySelectorAll('.machine-pages>section').forEach((el) => (el.hidden = el !== section));
      resize?.();
      reveal(section);
      break;
    }
    case 'period':
    case 'mode':
      if (a === 'mode') mode = mode === 'usage' ? 'network' : 'usage';
      else period = d.period;
      if (overlay.open && detailGuest) {
        await changeDetailChart(a === 'period');
      } else await updateNodeChart(a === 'period');
      break;
    case 'clear':
      filters = defaults();
      render();
      break;
    case 'sort':
      filters.dir =
        filters.order === d.order
          ? -filters.dir
          : ['cpu', 'mem', 'disk', 'uptime'].includes(d.order)
            ? -1
            : 1;
      filters.order = d.order;
      render();
      break;
    case 'search':
      search();
      break;
    case 'copyIp':
      try { await navigator.clipboard.writeText(d.ip); toast('Copied '+d.ip); }
      catch { const range=document.createRange();range.selectNodeContents(b);window.getSelection().removeAllRanges();window.getSelection().addRange(range);toast('Press Ctrl+C to copy.'); }
      break;
    case 'toggleIps':
      overviewIps=!overviewIps;
      render();
      reveal($('.fleet-table'));
      if(overviewIps) fetchFleetIps();
      break;
    case 'guest':
      await showGuest(guestsById(id));
      break;
    case 'hostAccess':
      if (user === 'root@pam' && config.hostPolicyEnabled) await showHostAccess(helpers, settings);
      break;
    case 'filePermissions':
      if (canReport() && config.filePermissionsEnabled) {
        const account = user;
        await showFilePermissions(
          helpers,
          (snapshot, vmid) => {
            if (account !== user) return;
            mainTools.applyFileAccess(snapshot, vmid);
            panels.applyFileAccess(snapshot, vmid);
          },
          settings,
        );
      }
      break;
    case 'settings':
      settings();
      break;
    case 'task':
      taskDetail(tasks[d.task]);
      break;
    case 'pin':
      pinned = pinned.includes(id) ? pinned.filter((v) => v !== id) : [...pinned, id];
      if (config.persistWorkspace !== false) save(pinKey(), pinned);
      b.outerHTML = pinButton(guestsById(id));
      shell();
      render(true);
      break;
    case 'unpin':
      pinned = [];
      if (config.persistWorkspace !== false) save(pinKey(), pinned);
      shell();
      render(true);
      overlay.close();
      toast('Pins cleared');
      break;
    case 'power':
      powerDialog(d.power);
      break;
    case 'sendPower':
      await issuePower(d.power, d);
      break;
    case 'cancel':
      confirmBox.close();
      break;
    case 'close':
      if (await canLeaveMachine(overlay)) overlay.close();
      break;

    case 'logout':
      if (
        (mainTools.unsaved() || panels.unsaved() || helpers.startupDrafts.size) &&
        !(await ask('Sign out and discard unsaved changes?'))
      )
        break;

      try {
        await request('/api/logout', {});
        login();
      } catch {
        login('Could not confirm sign-out. Close this window and sign out again.');
      }
      break;
  }
});
async function init() {
  try {
    const session = await request('/api/session').catch(() => null);
    config = await request('/api/config', undefined, session?.username);
    if (session) return start(session.username);
    login();
  } catch {
    root.innerHTML = `<main class="loading">Atlas could not reach the gateway. <a href="./">Try again</a></main>`;
  }
}
installDialogs();
installContext({
  toast,
  canCreate,
  createMachine,
  pinConsole: dock.pin,
  currentDock: dock.current,
  canDuplicateShell: (id) => desk.canDuplicateShell(id),
  duplicateShell(id) {
    if (!desk.canDuplicateShell(id)) return;
    const tile = desk.list().find((t) => String(t.vmid) === id);
    if (!tile) return;
    if (page !== 'consoles') go('consoles', { node: tile.node });
    const key = desk.add({ vmid: tile.machineId }, { duplicate: true });
    if (key != null) consoleSelected(key);
  },
  openMachine,
  canMachine,
  canNode,
  restartNode,
  canReport,
  canHost,
  canInspectContainers: () => canUseSudo(helpers),
  isPinned: (id) => pinned.includes(id),
  canHostShell: helpers.canHostShell,
  hostShell: helpers.hostShell,
  goNode: (name, view) => go(view, { node: name }),
  connectNode: (name, ready) => connectHost(name, helpers, ready),
  isMapped: (name) => config.configuredNodes?.includes(name),
  hidePage: (key) => {
    hiddenPages.add(key);
    save(sidebarKey(), [...hiddenPages]);
    shell();
    toast('Page hidden. Restore it in Preferences.');
  },
  sidebarSettings,
  showSpace: () => helpers.examineSpace({ type: 'node', node: currentNode }),
  refresh,
});
init();
