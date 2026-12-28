import { openPreferences, preferencesDirty, leavePreferences } from './preferences.js';
import { personalSettings } from './personal-settings.js';
import { applyArchiveLimits } from './archive-limits.js';
import { createPersonalWorkspace } from './workspace.js';
import { reviewRestart } from './restart.js';
import { showPreviousOperations } from './package-batch.js';
import { pageHelp, installPageHelp, disabledAttrs, setDisabled } from './page-help.js';
import { createNodeOverview } from './overview-nodes.js';
import { summarize, clusterHistory, cpuPercent, hostCpuPercent } from './cluster.js';
import { savePosition, restorePosition, cancelRestore } from './viewport.js';
import { reveal, captureSize, pageMotion, settlePage, switchPage, stopPageSwitch } from './motion.js';
import { watchPage, validVersion, freshPage } from './page-refresh.js';
import { trackActivity } from './activity.js';
import { createReleaseNotice } from './release.js';
import { isOwner, hasHostAccess, canReadErrors, hostName, canUseSudo, atlasContainer, featureCommand, featureShortcut, copyToConsole } from './access.js';
import { showDiskGrowth } from './disk-growth.js';
import { recoveryRestriction, showRecovery } from './recovery.js';
import { showOperations, showMetric, showCapacity, connectHost, showNodeSetup, showHostSignIn } from './operations.js';
import { showHostAccess } from './host-access.js';
import { showFilePermissions } from './file-permissions.js';
import { createPanels } from './panels.js';
import { editMachine, machineBusy as editorBusy, machineDirty as editorDirty, canLeaveMachine as canLeaveEditor } from './machine.js';
import { openProvision, provisionDirty, provisionBusy, canLeaveProvision } from './provision.js';
import { createDock, pinKeyFor } from './dock.js';
import { renderNavigation, updateNavigation, disposeNavigation } from './nav.js';
import { installContext, dismissContext, showDockOptions, showPowerOptions } from './context.js';
import { showServices } from './services.js';
import { showReport, showAddresses, showSpace, clearUpdates, unmountUpdates } from './health.js';
import { showStorage, clearStorage } from './storage.js';
import { installDialogs, dismissDialogs, ask } from './dialogs.js';
import { createWorkspace } from './consoles.js';
import { createUploads, uploadDisc } from './uploads.js';
import { createExplorers } from './explorers.js';
import { icon as i } from './icons.js';
import { rack } from './rack.js';

const $ = (s) => document.querySelector(s),
  root = $('#root'),
  overlay = $('#overlay'),
  confirmBox = $('#confirm');

const machineBusy = (dialog) => editorBusy(dialog) || provisionBusy(dialog);
const machineDirty = (dialog) => editorDirty(dialog) || provisionDirty(dialog);
const canLeaveMachine = async (dialog) =>
  (await leavePreferences(dialog)) && (await canLeaveEditor(dialog)) && canLeaveProvision(dialog);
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
const atlasVersion = document.documentElement.dataset.atlasVersion;
const pages = {
  overview: ['LayoutDashboard', 'Overview'],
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
  reboot: ['RotateCw', 'Restart'],
  shutdown: ['Power', 'Shut down'],
  suspend: ['Pause', 'Suspend'],
  resume: ['CirclePlay', 'Resume'],
  stop: ['CircleStop', 'Stop'],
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
  return { search: '', kind: 'all', state: 'all', order: 'vmid', dir: 1, cpuUnit: 'guest', memUnit: 'percent' };
}
const colors = window.matchMedia?.('(prefers-color-scheme: light)');
let followSystem = read('systemTheme', false) === true;
if (followSystem) light = !!colors?.matches;
colors?.addEventListener?.('change', () => {
  if (!followSystem) return;
  light = colors.matches;
  theme();
  if (user) shell();
});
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
// Browser links only. Atlas API requests always use the server's configured origin.
const webKey = () => 'proxmoxWeb.' + user;
let webOverride = '';
function webOrigin(value) {
  if (typeof value !== 'string') return '';
  const input = value.trim();
  if (!/^(?:https:\/\/)?[^/?#@\\\s]+\/?$/i.test(input)) return '';
  try {
    const url = new URL(/^https:\/\//i.test(input) ? input : 'https://' + input);
    return url.protocol === 'https:' && url.hostname && url.port !== '0' &&
      !url.username && !url.password && url.pathname === '/' && url.origin !== location.origin ? url.origin : '';
  } catch {
    return '';
  }
}
const proxmoxWeb = () => webOverride || config.nativeUrl || '';
function link(label, cls = '', suffix = '') {
  const base = proxmoxWeb();
  return base
    ? `<a class="${cls}" href="${esc(base + suffix)}" title="${esc(base)}" target="_blank" rel="noopener noreferrer">${label} ${i('ExternalLink', 15)}</a>`
    : '';
}
const empty = (text) => `<div class="empty">${i('Inbox', 22)}<span>${esc(text)}</span></div>`;
const stateBadge = (s) =>
  `<span class="status ${['running', 'online', 'available'].includes(s) ? 'ok' : ''}"><b></b>${esc(cap(s || 'unknown'))}</span>`;
const typeIcon = (g) => i(g.type === 'node' ? 'Server' : g.type === 'qemu' ? 'Monitor' : 'Box', 17);
const displayName = (g) => g.name || `${g.type === 'qemu' ? 'VM' : 'LXC'} ${g.vmid}`;
const nodes = () => resources.filter((r) => r.type === 'node');
// Scope is a display preference. Keep currentNode a real target for host operations.
let allNodes = true;
// Older shortcuts target the former standalone inventory.
const canonicalPage = key => key === 'guests' ? 'overview' : key;
const canCombine = view => view === 'overview' || view === 'tasks';
const combined = () => allNodes && canCombine(page) && nodes().length > 1;
const viewNode = () => combined() ? '*' : currentNode;
const scoped = () => resources.filter((r) => r.node === currentNode);
const guests = () => (combined() ? resources : scoped()).filter((r) => ['qemu', 'lxc'].includes(r.type));
const guestsById = (id) => resources.find((g) => g.vmid === Number(id));
const stores = () => scoped().filter((r) => r.type === 'storage');
const taskList = () => {
  if (combined()) return tasks;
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
let personalOptions = personalSettings();
function applyPersonal(settings) {
  personalOptions = personalSettings(settings);
  applyArchiveLimits(personalOptions);
  document.documentElement.toggleAttribute('data-reduce-motion', personalOptions.reduceMotion);
}
const preferenceKey = () => 'preferences.' + user;
const helpers = {
  preferences: () => personalOptions,
  canEditorConsole(g) {
    if (!g || helpers.consoleCapacityReason(g)) return false;
    if (g.type === 'node') return !!helpers.canHostShell(g.node);
    const current = guestsById(g.vmid);
    return !!current && current.node === g.node && current.type === g.type &&
      (current.name ?? '') === (g.name ?? '') && canMachine(g.vmid, 'console');
  },
  openEditorConsole(g) {
    if (!helpers.canEditorConsole(g)) return toast('Console unavailable. Check the machine and your access.');
    if (overlay.open) overlay.close();
    return g.type === 'node' ? helpers.hostShell(g.node) : openMachine(g.vmid, 'console');
  },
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
  openPackageConsoles(targets) {
    const machines = [];
    for (const t of targets) {
      if (!helpers.canHostShell(t.node)) return toast('Host Shell is unavailable on ' + t.node + '.');
      if (t.type === 'node') {
        machines.push({ vmid: 'node:' + t.node, node: t.node });
        continue;
      }
      const g = guestsById(t.vmid);
      if (!g || g.type !== 'lxc' || g.node !== t.node || (g.name ?? '') !== t.name)
        return toast('The container changed. Refresh the inventory before opening its console.');
      const reason = machineRestriction(t.vmid, 'console');
      if (reason) return toast(reason);
      machines.push(g);
    }
    const needed = machines.filter(g => desk.primaryId(g.vmid) == null).length;
    if (desk.slots() + needed > 12)
      return toast('The workspace fits 12 consoles. Close unused panes or open individual shells.');
    if (!machines.length) return;
    const first = machines[0];
    const tile = machines.length === 1 ? desk.primaryId(first.vmid) ?? first.vmid : undefined;
    go('consoles', { node: first.node, tile });
    for (const g of machines) desk.add(g);
    if (machines.length > 1) desk.grid();
  },
  connectNode: (name, ready) => connectHost(name, helpers, ready),
  setupNode: (name, vmid) => showNodeSetup(name, helpers, vmid),
  copyToConsole: (g, command, source) => copyToConsole(helpers, g, command, source),
  consoleCapacityReason(g) {
    const id = g.type === 'node' ? 'node:' + g.node : g.vmid;
    return desk.primaryId(id) == null && desk.slots() >= 12 ? 'All 12 console slots are in use. Close a pane first.' : '';
  },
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
  machineRestriction,
  powerOptions,
  machinePowerButton,
  login,
  go,
  consoleChanged,
  fileClipboard: {},
  taskDetail,
  fileNavChanged,
  consoleSelected,
  uploadDisc: (options) => {
    if (config.uploadMaxBytes && options.blob.size > config.uploadMaxBytes)
      throw Error('The completed ISO, including headers, exceeds the ' + bytes(config.uploadMaxBytes) + ' upload limit.');
    const account = user;
    return uploadDisc((path, body) => {
      if (!account || user !== account) throw Error('Account changed. Transfer stopped.');
      return request(path, body);
    }, options);
  },
  openFiles: (...args) => panels.files(...args),
  canClosePanel: (id, quiet) => panels.canClose(id, quiet),
};
const personal = createPersonalWorkspace(helpers, {
  read, save, rawSeries: (...args) => rawSeries(...args),
  version: atlasVersion, tasks: () => tasks, refreshed: () => refreshed,
  updateGroups() {
    if (filters.state.startsWith('group-')) filters.state = 'all';
    if (page === 'overview') render();
  },
});
helpers.personal = personal;
const nodeOverview = createNodeOverview({
  i, esc, bytes, uptime, stateBadge,
  focus: name => selectScope(name || '*'),
  machines: node => go('overview', { node, inventory: true }),
  storage: node => go('storage', { node }),
});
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
  mainTools = createExplorers({
    ...helpers,
    filePaneChanged() {
      if (tools !== mainTools) return;
      fileDepth = tools.fileDepth();
      restoringFolder = false;
      syncArrows();
    },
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
function refreshFileViews() {
  if (!$('#files').closest('[hidden]')) mainTools.files();
  panels.refreshFiles();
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
  trail = [{ page, node: currentNode, all: allNodes, filters, guest: null, tile: null }];
  writeMarker(true);
}
function arrows() {
  return `<div class="navhistory">${ib('back', 'ChevronRight', 'Back')}${ib('forward', 'ChevronRight', 'Forward')}</div>`;
}
function syncArrows() {
  for (const b of document.querySelectorAll('.navhistory button')) {
    const back = b.dataset.action === 'back';
    const folders = filesVisible() && !overlay.open && tools.canNavigateFiles(back ? -1 : 1);
    const end = !folders && (back ? position === 0 : position >= trail.length - 1);
    setDisabled(b, end && (back ? 'There is no earlier view in this session.' : 'There is no later view in this session.'));
    b.title = folders ? (back ? 'Previous folder' : 'Next folder') : back ? 'Back' : 'Forward';
  }
}
function remember(next, { node = currentNode, all = allNodes, guest = null, tile = null, expanded = false } = {}) {
  const here = trail[position];
  if (
    !here ||
    (next === here.page &&
      here.node === node && here.all === all &&
      here.guest === guest &&
      here.tile === tile &&
      (here.expanded || false) === expanded)
  )
    return;
  here.filters = { ...filters };
  savePosition($('#main'), here);
  folderStep = 0;
  restoringFolder = false;
  trail.splice(++position);
  trail.push({
    page: next,
    all,
    expanded,
    node,
    guest,
    tile,
    filters: next === page && (canCombine(page) || node === currentNode) ? { ...filters } : defaults(),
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
  if (canonicalPage(trail[index].page) === page || trail[index].guest || overlay.open) {
    stopPageSwitch();
    return applyHistory(index);
  }
  switchPage($('.workspace'), () => applyHistory(index));
}
function applyHistory(index) {
  if (!user || !trail[index]) return;
  const old = trail[position],
    entry = trail[index];
  old.filters = { ...filters };
  savePosition($('#main'), old);
  position = index;
  const changed = entry.node !== currentNode && nodes().some((n) => n.node === entry.node);
  const scopeChange = entry.all !== allNodes;
  allNodes = entry.all;
  if (changed || scopeChange) changeNode(changed ? entry.node : currentNode);
  page = canonicalPage(entry.page);
  filters = { ...entry.filters };
  $('.layout')?.classList.remove('open');
  detailVersion++;
  detailGuest = null;
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
  shell();
  render(true);
  restorePosition($('#main'), entry);
  if (page === 'files') syncFileAccess();
  if (page === 'consoles') {
    if (entry.tile && desk.list().some((t) => String(t.vmid) === String(entry.tile))) desk.jump(entry.tile);
    else desk.grid();
  }
  refreshOnEntry(changed || scopeChange);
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
  chartFlight = null;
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
function selectScope(value) {
  if (value === '*') {
    if (nodes().length > 1) go(canCombine(page) ? page : 'overview', { all: true });
  } else if (nodes().some(n => n.node === value)) {
    go(page, { node: value, all: false });
  }
}
function go(destination, options = {}) {
  const next = canonicalPage(destination);
  const { node = currentNode, tile = null, expanded = false, scope, inventory = destination !== next,
    all = options.node && canCombine(next) ? false : allNodes } = options;
  dismissContext();
  remember(next, { node, tile, expanded, all });
  if (trail[position] && ['network', 'firewall'].includes(next)) trail[position].infrastructureFocus = scope;
  const switched = currentNode !== node || all !== allNodes;
  allNodes = all;
  page = next;
  if (switched) changeNode(node);
  filters = trail[position]?.filters || defaults();
  shell();
  render();
  restorePosition($('#main'));
  if (next === 'files') syncFileAccess();
  if (next === 'consoles' && !tile) desk.grid();
  refreshOnEntry(switched);
  if (inventory && next === 'overview') {
    const table = $('#main .fleet');
    table?.querySelector('h2')?.focus({ preventScroll: true });
    table?.scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
  }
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
function consoleNavigation() {
  const tiles = desk.list();
  dock.sync(tiles);
  panels.reconcile(tiles);
  return {
    tiles, dock: dock.current(), expanded: consoleGroup,
    restriction: !config.consoleEnabled ? 'Consoles are turned off in Atlas.'
      : desk.slots() >= 12 ? 'All 12 console slots are in use. Close one to open another.' : '',
  };
}
function consoleChanged() {
  if (user && $('#openConsoles')) {
    updateNavigation({ consoles: consoleNavigation(), mobileOpen: $('.layout').classList.contains('open') });
  }
}
const pinKey = () => `pins.${user}`;
const accounts = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('atlas-sessions') : null;
if (accounts)
  accounts.onmessage = () => {
    if (user) login('Your session changed in another tab. Reload to use the current account.');
  };
let stopPageRefresh, pendingActions = 0;
async function request(path, body, expected = user) {
  const action = body && path !== '/api/activity';
  if (action) pendingActions++;
  try {
    return await sendRequest(path, body, expected);
  } finally {
    if (action) pendingActions--;
  }
}
async function sendRequest(path, body, expected) {
  const account = user;
  const binary = body instanceof Blob;
  const fileChannel = path.startsWith('/api/sftp/') || path.startsWith('/api/file-chunk/');
  const interrupted = (status) => Object.assign(
    Error('File connection interrupted. Check the folder before retrying.'), { status, code: 'SFTP_INTERRUPTED' });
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
                ? (overlay.open && detailGuest ? detailGuest.node : viewNode()) || '*'
                : '*',
          }
        : {}),
      ...(body ? { 'Content-Type': binary ? 'application/octet-stream' : 'application/json' } : {}),
    },
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(
      // An SFTP copy stays on the server. It has its own inactivity timeout
      // that is refreshed per block and can outlive a normal JSON request.
      path === '/api/sftp/copy' ? 6 * 60 * 60 * 1000 :
        binary ? 100000 : path.startsWith('/api/vmfiles/') ? 95000 : path.startsWith('/api/sftp/') ? 75000 : 35000,
    ),
  }).catch(error => {
    if (account !== user) throw Error('Your session changed.');
    if (fileChannel && ['TimeoutError', 'TypeError', 'AbortError'].includes(error.name)) throw interrupted(0);
    throw error;
  });
  const data = await res.json().catch(() => null);
  if (account !== user) throw Error('Your session changed.');
  if (res.status === 401 && user) login(data?.error || 'Your session expired. Sign in again.');
  // A proxy timeout or a truncated success response can hide an already completed write.
  if (fileChannel && !data && (res.ok || [408, 502, 503, 504].includes(res.status))) throw interrupted(res.status);
  if (!res.ok || !data)
    throw Object.assign(Error(data?.error || 'Couldn’t load this page. Refresh and try again.'), {
      status: res.status,
      code: data?.code,
    });
  if (path === '/api/addresses' && Array.isArray(data.rows) && canReport()) rememberAddresses(data, body.node);
  if (path === '/api/login' || path === '/api/logout') accounts?.postMessage('changed');
  return data;
}
function login(error = '', two = false) {
  stopPageSwitch();
  cancelRestore();
  unmountUpdates();
  disposeNavigation();
  stopPageRefresh?.();
  stopPageRefresh = null;
  releases.stop();
  activity.stop();
  dismissContext();
  dismissDialogs();
  restoringFolder = false;
  folderStep = fileDepth = 0;
  trail = [];
  navId = '';
  personal.clear();
  chartFlight = taskFlight = null;
  taskFailures = taskRetry = nextLive = 0;
  dock.destroy();
  desk.destroy();
  uploads.destroy();
  destroyFiles();
  clearInterval(timer);
  seq++;
  user = '';
  applyPersonal();
  webOverride = '';
  // Forget all capabilities and target names before rendering a new form.
  ipIndex.clear();
  deletions.clear();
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
  allNodes = true;
  closePageHelp();
  nodeOverview.reset();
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
    <div class="authhead"><span class="brand"><img src="./logo.svg" alt="">Atlas</span>${ib('theme', light ? 'Moon' : 'Sun', 'Toggle theme')}</div>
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
function syncFileAccess() {
  if (!user || document.hidden) return;
  mainTools.refreshFileAccess();
  panels.refreshFileAccess();
}
function syncGateway(data, resumed) {
  // An Atlas restart ends the server session. Require a fresh login as usual.
  if (atlasVersion && data.atlas === true && !data.atlasVersion && !Array.isArray(data.protectedIds))
    return login('Sign in again to reconnect to Atlas.');
  if (data?.atlasVersion !== atlasVersion) return;
  // Discovery checks each mapped guest with Proxmox. Skip that work on
  // routine interval ticks unless the server's file policy actually changed.
  const changed = config.filePolicyRevision !== data.filePolicyRevision;
  config.filePolicyRevision = data.filePolicyRevision;
  if (changed || (resumed && filesVisible())) syncFileAccess();
  if (overlay.open || uploads.busy() || mainTools.filesBusy() || panels.filesBusy()) return;
  if (Number.isSafeInteger(data.uploadMaxBytes) && Number.isSafeInteger(data.listingMaxEntries) &&
      (data.transferLimits?.revision !== config.transferLimits?.revision ||
       data.uploadMaxBytes !== config.uploadMaxBytes || data.listingMaxEntries !== config.listingMaxEntries)) {
    for (const key of ['transferLimits', 'uploadMaxBytes', 'listingMaxEntries']) config[key] = data[key];
    uploads.limitsChanged();
    refreshFileViews();
  }
}
function refreshBlocker() {
  if (pending || pendingActions || deletions.size || uploads.busy() || mainTools.filesBusy() || panels.filesBusy())
    return 'Finish any transfers or operations first.';
  if (helpers.startupDrafts.size || mainTools.unsaved() || panels.unsaved() ||
      $('form[data-part=create], form[data-part=relocate]') ||
      [...document.querySelectorAll('form[data-part=guestLogin] input[type=password]')].some(input => input.value))
    return 'Finish or discard your edits and queued files first.';
  if (desk.slots()) return 'Close your consoles when ready.';
  if ($('dialog[open]') || document.activeElement?.matches('input, textarea, [contenteditable=true]'))
    return 'Finish editing and close any open dialogs first.';
}
// Check the initial document before opening any workspace.
// The URL bounds automatic retries even if session storage is unavailable.
function start(username, fresh = false) {
  const expected = config.atlasVersion;
  if (validVersion(expected)) {
    const url = new URL(location.href);
    const marker = url.searchParams.get('atlasRefresh');
    const loginKey = 'atlas.loginRefresh';
    if (fresh || atlasVersion !== expected) {
      const freshUrl = freshPage(expected);
      if (!fresh && marker?.startsWith(expected + '-')) {
        root.innerHTML = '<main class="loading">The browser received a different Atlas version. ' +
          '<a>Retry with fresh files</a></main>';
        root.querySelector('a').href = freshUrl.href;
        return;
      }
      // Carry the fresh-login idle preference through this navigation only.
      if (fresh) {
        try { sessionStorage.setItem(loginKey, freshUrl.searchParams.get('atlasRefresh')); } catch {}
      }
      location.replace(freshUrl.href);
      return;
    }
    if (marker !== null) {
      url.searchParams.delete('atlasRefresh');
      history.replaceState(history.state, '', url.href);
      try {
        fresh = sessionStorage.getItem(loginKey) === marker;
        sessionStorage.removeItem(loginKey);
      } catch {}
    }
  }
  user = username;
  applyPersonal(read(preferenceKey(), null));
  period = personalOptions.chartPeriod;
  mode = personalOptions.chartMode;
  webOverride = webOrigin(read(webKey(), ''));
  activity.start(username, fresh);
  releases.start();
  const hidden = read(sidebarKey(), []);
  hiddenPages = new Set(Array.isArray(hidden) ? hidden : []);
  // Hiding the old duplicate should never also hide Overview.
  if (hiddenPages.delete('guests')) save(sidebarKey(), [...hiddenPages]);
  beginHistory();
  pinned = config.persistWorkspace === false ? [] : read(pinKey(), []);
  if (!Array.isArray(pinned)) pinned = [];
  root.innerHTML = `<div class="layout"><div class="scrim" data-action="nav"></div><aside id="atlasSidebar"></aside><div class="workspace"><header></header><main id="main"><div class="loading">Loading resources…</div></main><div id="desk" hidden></div><div id="files" hidden></div></div></div>`;
  desk.mount($('#desk'));
  dock.mount($('#desk'));
  mountFiles();
  stopPageRefresh = watchPage({
    version: atlasVersion,
    notice: $('#refreshPending'),
    readConfig: () => request('/api/config', undefined, username),
    sync: syncGateway,
    blocked: refreshBlocker,
  });
  shell();
  schedule();
  return refresh();
}
function shell() {
  if (!user) return;
  const layout = $('.layout');
  layout.classList.toggle('collapsed', collapsed);
  layout.classList.toggle('console-page', page === 'consoles');
  const focus = document.activeElement;
  const activeNode = viewNode();
  const visiblePages = Object.fromEntries(Object.entries(pages)
    .filter(([key]) => pageAllowed(key) && !hiddenPages.has(key)));
  const pins = resources.filter(g => g.vmid && pinned.includes(g.vmid))
    .map(g => ({ vmid: g.vmid, type: g.type, status: g.status, name: displayName(g) }));
  renderNavigation($('#atlasSidebar'), $('header'), {
    page, pages: visiblePages, user, owner: canReport(), version: atlasVersion,
    nativeUrl: proxmoxWeb(), nodes: nodes(), activeNode, currentNode: activeNode, pins,
    guestCount: guests().length, consoles: consoleNavigation(),
    light, busy, collapsed, mobileOpen: layout.classList.contains('open'),
  });
  releases.paint();
  syncArrows();
  // Keyed controls normally retain focus. A console can move into or out
  // of a nested group, and the node selector can move between regions.
  if (focus && !focus.isConnected) {
    if (focus.id === 'overviewNode') $('header #overviewNode')?.focus({ preventScroll: true });
    else if (focus.matches('button[data-action]')) {
      const replacement = Array.from(document.querySelectorAll('aside button, header button')).find(b =>
        b.className === focus.className && Object.keys(focus.dataset).every(k => b.dataset[k] === focus.dataset[k]));
      replacement?.focus({ preventScroll: true });
    }
  }
  document.title = pages[page][1] + ' · Atlas';
}
const periodicPage = () => page === 'overview' || page === 'tasks';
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
    (page === 'overview' && (chartNode !== viewNode() || chartTime < cutoff)) ||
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
// Tasks are global. Share one request across views, never across sessions.
let taskFlight, taskRetry = 0, taskFailures = 0;
async function refreshTasks(manual = false) {
  if (taskFlight || !user || (!manual && Date.now() < taskRetry)) return;
  const ticket = taskFlight = {};
  try {
    const result = await request('/api/tasks');
    if (ticket !== taskFlight) return;
    const next = result.sort((a, b) => b.starttime - a.starttime);
    const unchanged = !taskError && taskTime && JSON.stringify(tasks) === JSON.stringify(next);
    tasks = next;
    taskTime = Date.now();
    taskFailures = taskRetry = 0;
    taskError = '';
    const time = page === 'tasks' && $('.sync time');
    if (time) time.textContent = 'Updated ' + new Date(taskTime).toLocaleTimeString();
    if (unchanged) return;
  } catch {
    if (ticket !== taskFlight) return;
    taskRetry = Date.now() + Math.min(60000, 10000 * 2 ** Math.min(3, taskFailures++));
    taskError = taskTime ? 'Last checked ' + new Date(taskTime).toLocaleTimeString() + ' · Refresh failed' : 'Tasks unavailable';
  } finally {
    if (ticket === taskFlight) taskFlight = null;
  }
  if (page === 'tasks' && $('#taskRows')) updateTasks();
  const card = page === 'overview' && $('#main .recent');
  if (card) card.outerHTML = recent();
}
async function liveTick() {
  if (page === 'tasks') return refreshTasks();
  if (page === 'overview' && Date.now() - taskTime >= 10000) refreshTasks();
  if (Date.now() < nextLive) return;
  if (page === 'overview' && Date.now() - chartTime >= 60000) updateNodeChart(true,true);
  const token = seq,
    view = page,
    node = currentNode;
  busy = true;
  try {
    const data = await request('/api/resources');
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
    refreshFileViews();
    if (view === 'overview') {
      nodeOverview.update($('#main'), resources, combined() ? '' : currentNode);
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
    if (combined()) {
      const status = $('#main .title .sub');
      const summary = clusterStatus();
      if (status && status.innerHTML !== summary) status.innerHTML = summary;
    }
    const table = $('#main .guests tbody');
    if (table) updateFleet(table);
    updateNavigation({ guestCount: guests().length });
    const time = $('.sync time');
    if (time) {
      const direct = combined() ? nodes().every(host => host.live) : n.live;
      time.textContent = (direct ? 'Live' : 'Proxmox') + ' · ' + new Date(refreshed).toLocaleTimeString();
      time.title = direct ? 'Direct host CPU and memory. Other readings use Proxmox.' : 'Checked now. Proxmox may repeat a sample.';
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
const rawSeries = (n, p) => request('/api/history?' + new URLSearchParams({ ...target(n), period: p }));
const series = async (n, p) => reduceSamples(await rawSeries(n, p));
const chartScope = (hosts) => JSON.stringify(hosts.filter(h => h.status === 'online')
  .map(h => [h.node, h.maxcpu]).sort());
let historyHosts = '';
// A refresh may replace the rows beneath the pointer. Keep navigation history
// independent of this redraw, and never carry offsets to a different node.
function redrawCurrentPage(keepReport = false) {
  const main = $('#main');
  const samePage = main.dataset.view === JSON.stringify([page, viewNode()]);
  const snapshot = {};
  if (samePage) savePosition(main, snapshot);
  render(keepReport);
  if (samePage) restorePosition(main, snapshot);
}

async function refresh(manual = false, keepReport = false) {
  if (!user) return;
  const token = ++seq;
  busy = true;
  updateNavigation({ busy: true });
  try {
    const data = await request('/api/resources');
    if (token !== seq) return;
    const preferred = currentNode || (config.persistWorkspace !== false && read('node.' + user, ''));
    const n =
      data.find((r) => r.type === 'node' && r.node === preferred && (currentNode || r.status === 'online')) ||
      data.find((r) => r.type === 'node' && r.status === 'online') ||
      data.find((r) => r.type === 'node');
    const hosts = data.filter(r => r.type === 'node');
    resources = data;
    const selected = n?.node || data.find((g) => g.node)?.node || '';
    if (selected !== currentNode) resetChart();
    currentNode = selected;
    if (trail[position]) trail[position].node = currentNode;
    if (chartNode && (chartNode !== viewNode() || (combined() && historyHosts !== chartScope(hosts)))) resetChart();
    if (!combined() && n?.status === 'offline') {
      resetChart();
      historyError = 'Node is offline.';
    }
    refreshed = Date.now();
    busy = false;
    shell();
    redrawCurrentPage(keepReport);
    if (page === 'tasks' || page === 'overview') refreshTasks(manual);
    if (page === 'overview' && (manual || Date.now() - chartTime >= 60000 || !chartNode)) updateNodeChart(true, true);
    if (manual && showFleetIps()) fetchFleetIps(true);
    if (manual) toast('Data refreshed');
  } catch (e) {
    if (!user || token !== seq) return;
    busy = false;
    shell();
    if (refreshed) redrawCurrentPage(keepReport);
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
async function provisionComplete(node, vmid, action, type, start) {
  if (!user) return;
  const account = config;
  const background = action === 'refresh';
  if (!background) go('overview', { node, inventory: true });
  const stillHere = () => user && config === account &&
    (background || (page === 'overview' && currentNode === node && !combined() && !overlay.open));
  const created = () => resources.find(g => g.vmid === vmid && g.node === node && g.type === type && !g.template);
  // A successful task can precede both the inventory row and the running
  // state. Keep the user's current view and wait for Proxmox to publish them.
  for (const delay of [0, 1250, 2500, 5000, 7500]) {
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    if (!stillHere()) return;
    if (!busy && (background || !created() || action === 'console')) await refresh(false, true);
    if (!stillHere()) return;
    const machine = created();
    if (!machine) continue;
    if (background) {
      if (!start || machine.status === 'running') return;
    } else if (action === 'setup') {
      if (type === 'lxc' && canReport() && !config.protectedIds?.includes(vmid) &&
          !config.consoleBlockedIds?.includes(vmid)) return helpers.setupNode(node, vmid);
      return toast('File access is restricted for this machine.');
    } else if (canMachine(vmid, action)) return openMachine(vmid, action);
  }
  if (created()) {
    if (background) return;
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
    <select id="overviewNode" aria-label="Select node">${canCombine(page) ? `<option value="*" ${combined() ? 'selected' : ''}>All nodes</option>` : ''}${choices.map(({ node, status }) =>
      `<option value="${esc(node)}" ${node === viewNode() ? 'selected' : ''}>${esc(node)}${status === 'online' ? '' : ' (' + esc(status || 'unknown') + ')'}</option>`,
    ).join('')}</select>${i('ChevronDown', 14)}</div>`;
}
const creationNode = () => combined() && !canCreate(currentNode)
  ? nodes().find(n => canCreate(n.node))?.node : currentNode;
const featureOptions = {
  create: ['Create VMs and LXCs', 'machineCreateEnabled', 'ENABLE_MACHINE_CREATE=1'],
  power: ['Power controls', 'powerEnabled', 'ENABLE_POWER=1'],
  restart: ['Node reboot', 'nodeRestartEnabled', 'ENABLE_POWER=1 and ENABLE_NODE_RESTART=1'],
  firewall: ['Firewall changes', 'firewallAdminEnabled', 'ENABLE_FIREWALL_ADMIN=1'],
  consoles: ['Consoles', 'consoleEnabled', 'ENABLE_CONSOLE=1'],
  shell: ['Host Shell', 'nodeShellEnabled', 'ENABLE_NODE_SHELL=1'],
  machines: ['Machine settings', 'machineSettingsEnabled', 'ENABLE_MACHINE_SETTINGS=1'],
  snapshots: ['Snapshots', 'snapshotEnabled', 'ENABLE_SNAPSHOT=1'],
  backups: ['Backups', 'backupEnabled', 'ENABLE_BACKUP=1'],
  uploads: ['Uploads', 'uploadEnabled', 'ENABLE_UPLOAD=1'],
  network: ['Network changes', 'networkAdminEnabled', 'ENABLE_NETWORK_ADMIN=1'],
  services: ['Service actions', 'serviceAdminEnabled', 'ENABLE_SERVICE_ADMIN=1'],
  accounts: ['User accounts', 'userAdminEnabled', 'ENABLE_USER_ADMIN=1'],
  browse: ['Browse VM', 'vmExplorerEnabled', 'ENABLE_VM_EXPLORER=1'],
  extra: ['Extra LXC shells', 'independentShellEnabled', 'ENABLE_EXTRA_SHELLS=1'],
  workspace: ['Remember layout', 'persistWorkspace', 'PERSIST_WORKSPACE=1'],
  discs: ['VM data discs', 'discsEnabled', 'ENABLE_FILE_DISCS=1 and ENABLE_UPLOAD=1'],
  notes: ['Machine notes', 'notesEnabled', 'ENABLE_NOTES=1'],
  profile: ['Account profile', 'profileEnabled', 'ENABLE_PROFILE=1'],
  agent: ['VM agent files', 'agentFilesEnabled', 'ENABLE_AGENT_FILES=1'],
  rollback: ['Snapshot rollback', 'rollbackEnabled', 'ENABLE_ROLLBACK=1, ENABLE_SNAPSHOT=1 and ENABLE_POWER=1'],
  grow: ['Storage growth', 'growEnabled', 'ENABLE_STORAGE_GROW=1'],
  media: ['Delete media', 'mediaDeleteEnabled', 'ENABLE_MEDIA_DELETE=1'],
};
function featureSettings() {
  const primary = ['create', 'power', 'restart', 'firewall'];
  const render = key => {
    const [label, state] = featureOptions[key];
    return `<div class="setting">${label}${config[state] ? '<span>Enabled</span>' :
      btn('featureHelp', i('LockKeyhole', 14) + 'Disabled · Setup', 'thin', `data-feature="${key}"`)}</div>`;
  };
  return primary.map(render).join('') + `<details class="feature-options"><summary>More setup options</summary>
    ${Object.keys(featureOptions).filter(k => !primary.includes(k)).map(render).join('')}</details>`;
}
function featureHelp(key) {
  if (!canReport() || !Object.hasOwn(featureOptions, key)) return;
  const [name, , flags] = featureOptions[key];
  const notes = {
    shell: 'Enable Consoles too. Ask root to check Allow Proxmox node shells under Preferences → Host access.',
    extra: 'Extra shells require a mapped container and an active root connection to its host.',
    discs: 'Enable Uploads too. Mounting requires ISO storage and an empty virtual optical drive.',
    rollback: 'This can permanently replace current guest data. It requires Power controls and Snapshots.',
    agent: 'This allows privileged guest file access by path. Enable the QEMU agent on the VM first.',
    grow: 'Disk growth cannot be undone. Enable Machine settings too for guest disks.',
    browse: 'Enable Consoles and the QEMU guest agent and start the agent inside the VM.',
    restart: 'Enable Power controls too. Restarting the node interrupts all of its guests.',
    machines: 'Combined with Power controls this lets owners delete eligible stopped machines after confirmation.',
  };
  modal('Set up ' + name, `<p>This option applies to every node. ${notes[key] || ''}</p>
    <h3>Native LXC</h3><p>${config.nativeLxc ? 'Inside the Atlas container' : 'From an updated Atlas source directory inside the Atlas container'}, run the command as root. Select <strong>${name}</strong> and review the change before confirming.</p>
    ${featureShortcut(helpers)}
    <h3>Docker Compose</h3><p>In the project’s <code>.env</code>, set <code>${flags}</code> and recreate the Atlas service.</p>
    <p>Restarting Atlas disconnects open consoles. Proxmox permissions and machine protections still apply.</p>
    ${btn('settings', 'Back to preferences', 'thin')}`);
}
function createActions() {
  if (!canReport()) return '<div class="create-actions"><small class="access-note">' + i('LockKeyhole', 13) +
    'Creating machines and rebooting nodes require an Atlas owner.</small></div>';
  const all = combined();
  const reboot = config.powerEnabled && config.nodeRestartEnabled;
  const creation = config.machineCreateEnabled;
  const lock = (label, feature, cls = 'thin') => btn('featureHelp', i('LockKeyhole', 14) + label, cls,
    `data-feature="${feature}" title="Disabled on this installation. Show setup instructions"`);
  const restart = !reboot
    ? lock('Reboot node', 'restart', 'thin overview-reboot')
    : btn('restartOverview', i('RotateCw', 15) + '<span>Reboot node</span>', 'thin overview-reboot',
        all ? 'title="Choose a node to reboot…" aria-haspopup="dialog"'
          : `data-node="${esc(currentNode)}" title="Reboot ${esc(currentNode)}…" ${disabledAttrs(!canNode(currentNode) && 'This node must be online before you can reboot it.', esc)}`);
  const attrs = disabledAttrs(!canCreate(creationNode()) && 'Choose an online node to create a machine.', esc);
  return `<div class="create-actions">
    ${creation ? btn('createMachine', i('Monitor', 16) + 'Create VM', 'primary', `data-type="qemu" ${attrs}`) : lock('Create VM', 'create')}
    ${creation ? btn('createMachine', i('Box', 16) + 'Create LXC', 'thin', `data-type="lxc" ${attrs}`) : lock('Create LXC', 'create')}
    ${restart}
  </div>`;
}
function chooseRestartNode() {
  if (!canReport() || !combined() || !config.nodeRestartEnabled) return;
  modal('Choose a node to reboot', '<p>Only the node you confirm will restart.</p>' +
    nodes().map(n => `<div class="setting"><strong>${esc(n.node)}</strong>${canNode(n.node)
      ? btn('restartTarget', 'Review reboot' + i('ChevronRight', 14), 'thin', `data-node="${esc(n.node)}"`)
      : stateBadge(n.status)}</div>`).join(''));
}
function render(keepReport = false) {
  closePageHelp();
  if (!user) return;
  $('#main').dataset.page = page;
  $('#main').hidden = page === 'consoles' || page === 'files';
  dock.sync();
  if (page !== 'consoles') {
    desk.exitGrid();
    if (document.fullscreenElement && $('#desk').contains(document.fullscreenElement))
      document.exitFullscreen().catch(() => {});
  }
  panels.update(trail[position]?.expanded);
  desk.refresh();
  refreshFileViews();
  if (filesVisible()) {
    fileDepth = tools.fileDepth();
    syncArrows();
  }
  pageMotion($('.workspace'), page, viewNode());
  // Release a previous report (including its in-flight service queue) when hidden.
  if (page === 'consoles' || page === 'files') {
    cancelRestore();
    unmountUpdates();
    $('#main').replaceChildren();
    delete $('#main').dataset.view;
    return;
  }
  // History, pins and preferences must not re-scan a node behind a dialog.
  if (
    keepReport &&
    $('#main').dataset.view === JSON.stringify([page, viewNode()]) &&
    ((reports.includes(page) && $('#report-' + page)) ||
      (page === 'services' && $('#services')) ||
      (page === 'storage' && $('#diskMap')) ||
      (opsPages.includes(page) && $('#operations')) ||
      (page === 'users' && $('#users')))
  )
    return;
  cancelRestore();
  unmountUpdates();
  const main = $('#main'),
    view = JSON.stringify([page, viewNode()]);
  const changedView=main.dataset.view !== view;
  if (changedView) main.dataset.view = view;
  main.dataset.node = viewNode();
  const f = document.activeElement,
    search = ['filter', 'taskSearch'].includes(f?.id) ? '#' + f.id : null,
    pos = f?.selectionStart;
  const n = nodes().find((r) => r.node === currentNode);
  const inventory = page === 'overview';
  const globalView = page === 'users' || page === 'cluster';
  const offline = n?.status === 'offline' && ['storage', 'services', 'system', 'network', 'firewall', 'health', 'startup', 'updates'].includes(page);
  $('#main').innerHTML = `<div class="title${inventory ? ' inventory-title' : ''}"><div>
    <div class="page-heading"><div class="page-label"><h1>${pages[page][1]}</h1>${pageHelp(page)}</div>${nodePicker()}</div>
    <div class="sub">${combined() ? clusterStatus() : globalView ? (page === 'users' ? 'Cluster-wide accounts and permissions' : 'All nodes in this cluster') : n ? `${stateBadge(n.status)}${n.status === 'online' ? `<span>·</span>Uptime ${uptime(n.uptime)}` : ''}` : esc(currentNode)}</div></div>
    <div class="page-tools"><div class="sync"><time>${refreshed ? 'Updated ' + new Date(refreshed).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : ''}</time>
    ${btn('settings', i('SlidersHorizontal', 15) + refreshLabel(), 'thin', 'aria-label="Refresh preferences"')}</div>${inventory ? createActions() : ''}</div></div>
    ${offline ? `<div class="card empty">${i('Server', 22)}<span>${esc(currentNode)} is offline. Select an online node or refresh to check again.</span>${btn('refresh', 'Refresh', 'thin')}</div>` : page === 'overview' ? `${n ? metrics(n) : ''}${nodeOverview.render(resources, combined() ? '' : currentNode)}<div class="grid">${chartPanel(historyData, historyError)}${recent()}</div>${guestTable()}` : opsPages.includes(page) ? '<div id="operations"></div>' : page === 'storage' ? storagePage() + '<div id="uploads"></div>' : reports.includes(page) && pageAllowed(page) ? '<div id="report-' + page + '"></div>' : page === 'services' ? '<div id="services"></div>' : page === 'users' ? '<div id="users"></div>' : taskPage()}`;
  if (page === 'overview') nodeOverview.update(main, resources, combined() ? '' : currentNode);
  if (f?.id === 'overviewNode') $('#overviewNode')?.focus({ preventScroll: true });
  if (offline) return;
  if (changedView && showFleetIps() && (combined() || n?.status === 'online')) fetchFleetIps();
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
function clusterStatus() {
  const hosts = nodes();
  const online = hosts.filter(h => h.status === 'online').length;
  const count = guests().filter(g => !g.template).length;
  return `<span class="status ${online === hosts.length ? 'ok' : ''}"><b></b>${online} / ${hosts.length} nodes online</span><span>·</span>${count} machine${count === 1 ? '' : 's'}`;
}
function metricDetails(key) {
  if (!combined()) return showMetric(key, helpers);
  const labels = { Cpu: 'CPU usage', MemoryStick: 'Memory', HardDrive: 'Root disks', Boxes: 'Running now' };
  const rows = nodes().map(host => {
    const online = host.status === 'online';
    const machines = guests().filter(g => g.node === host.node && !g.template);
    const value = {
      Cpu: fmtPct(cpuPercent(host.cpu)),
      MemoryStick: fmtPct(pct(host.mem, host.maxmem)),
      HardDrive: fmtPct(pct(host.disk, host.maxdisk)),
      Boxes: machines.filter(g => g.status === 'running').length + ' / ' + machines.length,
    }[key];
    return `<div class="setting"><span>${i('Server', 16)} ${esc(host.node)}</span>${online
      ? btn('nodeMetric', value + i('ChevronRight', 14), 'thin',
        `data-node="${esc(host.node)}" data-metric="${key}" aria-label="Show ${labels[key]} on ${esc(host.node)}"`)
      : stateBadge(host.status)}</div>`;
  });
  modal(labels[key] + ' · All nodes', rows.join(''));
}
function metrics(n) {
  if (combined()) n = summarize(nodes());
  const gs = guests().filter((g) => !g.template),
    run = gs.filter((g) => g.status === 'running').length;
  const used = n.disk,
    max = n.maxdisk;
  const metric = (ico, title, value, detail, color, viz) =>
    `<button type="button" data-action="metric" data-metric="${ico}" class="card metric" style="--color:var(--${color})"><div>${i(ico, 17)}${title}</div><strong>${value}</strong><small>${detail}</small>${viz}</button>`;
  return `<div class="metrics">
    ${metric('Cpu', 'CPU usage', fmtPct(cpuPercent(n.cpu)), combined() ? 'Across online nodes' : 'Host · ' + esc(currentNode), 'orange', smallChart(historyData.map((d) => d.cpu).filter(Number.isFinite), 'orange'))}
    ${metric('MemoryStick', 'Memory', fmtPct(pct(n.mem, n.maxmem)), `${bytes(n.mem)} / ${bytes(n.maxmem)}`, 'purple', smallChart(historyData.map((d) => pct(d.memused, d.memtotal)).filter(Number.isFinite), 'purple'))}
    ${metric('HardDrive', combined() ? 'Root disks' : 'Root disk', fmtPct(pct(used, max)), `${bytes(used)} / ${bytes(max)}`, 'blue', `<div class="segments"><div style="width:${clamp(pct(used, max))}%"></div></div>`)}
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
        : `${error ? '<small class="task-stale">Earlier samples · Refresh failed</small>' : ''}<div class="plot">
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
  qmdestroy: 'Delete VM',
  vzdestroy: 'Delete LXC',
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
    `<span style="color:var(--${c})" title="${msg}">${i(ico, 17)}</span><span class="taskname">${esc(taskName(t))}<small>${esc(g ? displayName(g) : t.id || t.node)}${combined() && t.node && (g || t.id) ? ' · ' + esc(t.node) : ''}</small></span>${full ? `<span class="who">${esc(t.user)}</span><span class="outcome" style="color:var(--${c})">${msg}</span>` : ''}<time title="${esc(new Date(t.starttime * 1000).toLocaleString())}">${age(t.starttime)}</time>`,
    'taskrow',
    `data-task="${tasks.indexOf(t)}"`,
  );
}
function taskNotice() {
  return taskError ? `<div class="task-stale" role="status">${esc(taskError)} ${btn('retryTasks','Retry','textbtn')}</div>` : '';
}
function recent() {
  return `<section class="card recent"><div class="panelhead"><h2>Recent tasks</h2>${btn('page', 'View all', 'textbtn', 'data-page="tasks"')}</div>
  ${taskNotice()}${
    taskList()
      .slice(0, 5)
      .map((t) => taskRow(t, false))
      .join('') || (taskError ? '' : empty(taskTime ? 'No recent tasks' : 'Loading tasks…'))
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
  return taskNotice() + (list.map((t) => taskRow(t, true)).join('') || (taskError ? '' : empty(taskTime ? 'No matching tasks' : 'Loading tasks…')));
}
function taskPage() {
  const list = taskMatches();
  return `<section class="card log"><div class="panelhead taskfilter"><h2>Recent tasks <small id="taskCount">${list.length}</small></h2>${user === 'root@pam' && config.packageBatchEnabled ? btn('previousOperations','Previous operations','thin') : ''}<label class="filter">${i('Search', 15)}<input id="taskSearch" type="search" placeholder="Task, user or machine" aria-label="Filter task history" value="${esc(filters.search)}"></label>${select('taskFilter', 'All results', { Success: 'Success', Active: 'Active', Warning: 'Warning', Error: 'Error' }, filters.state)}</div><div id="taskRows">${taskRows(list)}</div></section>`;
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
  return canReport() && page === 'overview' && overviewIps;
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
  const node = viewNode(),
    account = config;
  const fresh = name => Date.now() - ipIndex.get(name)?.at < 20000;
  if (!showFleetIps() || !node || ipPending.has(node) ||
      (!refresh && (node === '*' ? nodes().every(n => fresh(n.node)) : fresh(node))))
    return;
  ipPending.set(node, account);
  try {
    await request('/api/addresses', { node, refresh });
  } catch {
    if (config === account && refresh && node === viewNode()) toast('IP addresses could not be refreshed.');
  } finally {
    if (ipPending.get(node) === account) ipPending.delete(node);
  }
  const body = $('.fleet-table tbody');
  if (config !== account || node !== viewNode() || !showFleetIps() || !body) return;
  if (filters.search) {
    const list = listed();
    body.innerHTML = rows(list);
    $('.guests .total').textContent = list.length;
  } else
    for (const row of body.querySelectorAll('tr[data-id]')) {
      const guest = guestsById(row.dataset.id),
        slot = row.querySelector('.fleet-ip');
      if (guest && slot && (node === '*' || guest.node === node)) slot.innerHTML = fleetIp(guest);
    }
  reveal(body);
}
function fleetIp(g) {
  const items = knownAddresses(g);
  if (!items.length) return `<span>${!ipIndex.has(g.node) && (ipPending.has(g.node) || ipPending.has('*')) ? 'Checking…' : '—'}</span>`;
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
  if (field === 'cpu') return cpuPercent(g.cpu);
  const value = g[field],
    total = g['max' + field];
  return Number.isFinite(value) && value >= 0 && Number.isFinite(total) && total > 0 ? pct(value, total) : null;
}

// Both Live and Proxmox report CPU relative to the guest's allocation.
// Keep both series per refresh so changing the sort never changes the history.
const fleetHistory = new WeakMap();
function fleetTrends() {
  const last = fleetHistory.get(config);
  const node = viewNode();
  if (last?.source === resources && last.node === node) return last.samples;
  const samples = new Map();
  const hosts = new Map(nodes().map(h => [h.node, h]));
  const consecutive = last?.node === node && refreshed - last.time < 300000;
  for (const g of guests()) {
    const percent = fleetUsage(g, 'cpu');
    if (percent == null) continue;
    const parent = hosts.get(g.node);
    const total = parent?.status === 'online' ? parent.maxcpu : null;
    const maxcpu = g.maxcpu ?? g.cpus;
    const share = hostCpuPercent(g, parent);
    const old = consecutive && last.samples.get(g.vmid);
    const same = old && old.node === g.node && old.type === g.type && !(g.uptime < old.uptime) &&
      old.maxcpu === maxcpu && old.total === total;
    const guest = same ? old.guest.slice(-19) : [];
    const host = same && share != null ? old.host.slice(-19) : [];
    guest.push(percent);
    if (Number.isFinite(share)) host.push(share);
    samples.set(g.vmid, { node: g.node, type: g.type, uptime: g.uptime, maxcpu, total, guest, host });
  }
  fleetHistory.set(config, { source: resources, node, time: refreshed, samples });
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
  const trends = order === 'cpu' && fleetTrends();
  const value = g => {
    if (order === 'cpu') return trends.get(g.vmid)?.[filters.cpuUnit]?.at(-1);
    if (order === 'mem' && filters.memUnit === 'amount')
      return g.status === 'running' && !g.template && Number.isFinite(g.mem) && g.mem >= 0 ? g.mem : null;
    if (order === 'mem' || order === 'disk') return fleetUsage(g, order);
    return order === 'name' ? displayName(g) : g[order];
  };
  const membership = personal.membership(state);
  return guests()
    .filter(
      (g) =>
        match(g, search) &&
        (kind === 'all' || g.type === kind) &&
        (membership ? membership(g) : state === 'all' || g.status === state || (state === 'pinned' && pinned.includes(g.vmid))),
    )
    .sort((a, b) => {
      const x = value(a),
        y = value(b);
      if (x == null || y == null) return Number(x == null) - Number(y == null) || a.vmid - b.vmid;
      if (order === 'node')
        return dir * String(x).localeCompare(y, undefined, { numeric: true }) || a.vmid - b.vmid;
      return dir * (typeof x === 'number' ? x - y : String(x).localeCompare(y)) || a.vmid - b.vmid;
    });
}
function fleetHeader(cluster) {
  const sort = (key, label) => {
    const selected = filters.order === key;
    const order = selected ? (filters.dir === 1 ? 'ascending' : 'descending') : 'none';
    const direction = btn(
      'sort',
      label + i(selected ? (filters.dir === 1 ? 'ArrowUp' : 'ArrowDown') : 'ArrowUpDown', 13),
      '',
      `data-order="${key}"`,
    );
    let content = direction;
    if (key === 'cpu' || key === 'mem') {
      const choice = filters[key + 'Unit'];
      const unit = (id, text, hint) => btn('sort', text, '',
        `data-sort-key="${key}" data-unit="${id}" aria-pressed="${choice === id}" title="${hint}" aria-label="${hint}"`);
      const options = key === 'cpu'
        ? unit('guest', 'Guest', 'Sort by percentage of each VM or container’s allocated CPU') +
          unit('host', 'Host', 'Sort by percentage of the whole host’s CPU used by each machine')
        : unit('percent', '%', 'Sort by percentage of allocated memory used') +
          unit('amount', 'GiB', 'Sort by amount of memory in use');
      content = `<div class="fleet-sort">${direction}<span class="fleet-units" role="group" aria-label="Sort ${label} by">${options}</span></div>`;
    }
    return `<th scope="col" aria-sort="${order}">${content}</th>`;
  };
  return sort('name', 'Machine') + sort('vmid', 'ID') + (cluster ? sort('node', 'Node') : '') +
    sort('status', 'State') + sort('cpu', 'CPU') + sort('mem', 'Memory') +
    sort('disk', 'Root disk') + sort('uptime', 'Uptime') + '<th scope="col">Actions</th>';
}
function guestTable() {
  const cluster = nodes().length > 1;
  const hint = cluster ? (showFleetIps() ? 'Name, ID, IP or node' : 'Name, ID or node')
    : showFleetIps() ? 'Name, ID or IP' : 'Filter by name or ID';
  const list = listed();
  return `<section class="card guests fleet"><div class="panelhead"><h2 tabindex="-1">Containers &amp; VMs <span class="total">${list.length}</span></h2><div class="controls">${btn('trends',i('Activity',15)+' Trends','thin','title="Compare memory and disk usage for these machines"')}${canReport()?btn('toggleIps',i('Network',15)+' IPs','thin ip-toggle',`aria-pressed="${overviewIps}" title="Show machine IPs"`):''}<label class="filter">${i('Search', 16)}<input id="filter" aria-label="${hint}" value="${esc(filters.search)}" placeholder="${hint}…" type="search"></label>
  ${select('kind', 'All types', { qemu: 'VMs', lxc: 'Containers' }, filters.kind)}${select('state', 'All states', { running: 'Running', stopped: 'Stopped', pinned: 'Pinned', ...personal.groupOptions() }, filters.state)}</div></div>
  <div class="scroll"><table class="fleet-table${cluster ? ' fleet-cluster' : ''}" aria-label="Containers and VMs on ${combined() ? 'all nodes' : esc(currentNode)}"><thead><tr>${fleetHeader(cluster)}</tr></thead>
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
  // Keep the same target under a pointer or keyboard focus while readings change.
  const holdOrder = table.contains(focus) || table.querySelector('.fleet-actions:hover');
  const byId = holdOrder && new Map(fresh.map((row) => [row.dataset.id, row]));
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
  const cluster = nodes().length > 1;
  const trends = fleetTrends();
  function reading(g, field, label, color) {
    const cpu = field === 'cpu';
    const memory = field === 'mem';
    const sample = cpu ? trends.get(g.vmid) : null;
    const host = filters.cpuUnit === 'host';
    const points = sample?.[filters.cpuUnit];
    const value = cpu ? points?.at(-1) : fleetUsage(g, field);
    const total = g['max' + field];
    const usage = cpu ? '' : bytes(g[field]) + ' / ' + bytes(total > 0 ? total : null);
    if (value == null) {
      const active = g.status === 'running' && !g.template;
      const reason = field === 'disk' && g.type === 'qemu'
        ? 'Proxmox doesn’t report how much space files use inside a VM.'
        : !active ? 'No live reading while offline.'
        : cpu && host && sample ? 'Host share needs an online node and both CPU allocations.'
        : 'No measurement available.';
      const known = memory && active && usage !== '— / —' ? usage : '—';
      return `<td><div class="fleet-missing" title="${reason}">${esc(known)}</div></td>`;
    }
    const trend = points?.length >= 2;
    const info = trend ? ' · Last ' + points.length + ' readings, peak ' + fmtPct(Math.max(...points)) : '';
    const cpuTitle = cpu && (host
      ? 'Host CPU ' + fmtPct(value) + ' on ' + g.node + info + ' · Guest CPU ' + fmtPct(sample.guest.at(-1))
      : 'Guest CPU ' + fmtPct(value) + info + (sample.host.length ? ' · Host CPU ' + fmtPct(sample.host.at(-1)) + ' on ' + g.node : ''));
    const title = (cpuTitle || label + ' ' + fmtPct(value) + ' · ' + usage) +
      (interval===1 ? (field!=='disk' && g.live?' · Live host reading':' · Proxmox sample'):'');
    return `<td><div class="fleet-load${memory ? ' fleet-memory' : ''}" title="${esc(title)}" aria-label="${esc(title)}">
      ${trend ? fleetSpark(points) : meter(value, color)}
      <span>${esc(fmtPct(value))}</span>${usage ? '<small>' + esc(usage) + '</small>' : ''}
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
        return `<tr data-action="guest" data-id="${g.vmid}">
      <td><button type="button" title="Open details · ${esc(name)}"><span class="type ${g.type}">${typeIcon(g)}</span><span class="name">${esc(name)}</span>${pinned.includes(g.vmid) ? i('Pin', 13) : ''}${locked ? `<span class="fleet-lock" title="${esc(locked)}" aria-label="${esc(locked)}">${i('LockKeyhole', 13)}</span>` : ''}</button></td>
      <td>${g.type === 'qemu' ? 'VM' : 'LXC'} ${g.vmid}${showFleetIps()?`<div class="fleet-ip">${fleetIp(g)}</div>`:''}</td>${cluster ? `<td class="fleet-node"><span>${esc(g.node)}</span></td>` : ''}<td>${stateBadge(g.template ? 'template' : g.status)}</td>
      ${reading(g, 'cpu', 'CPU', 'green')}${reading(g, 'mem', 'Memory', 'purple')}${reading(g, 'disk', 'Root filesystem', 'blue')}
      <td>${uptime(g.uptime)}</td><td><div class="fleet-actions">
        ${active && config.consoleEnabled ? action('console', 'SquareTerminal', 'Open console') : ''}
        ${active ? action('files', 'FolderOpen', 'Open files') : ''}
        ${active && g.type === 'lxc' && canUseSudo(helpers) ? action('services', 'Activity', 'Services') : ''}
        ${machinePowerButton(g)}
        ${action('details', 'ChevronRight', 'Open details')}
      </div></td></tr>`;
      })
      .join('') ||
    `<tr><td colspan="${cluster ? 9 : 8}">${empty('No matching containers or VMs')}${btn('clear', 'Clear filters', 'textbtn')}</td></tr>`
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
    const inventory = q.length >= 2 && ['containers & vms', 'virtual machines', 'lxcs'].some(label => label.includes(q));
    const shortcuts = Object.entries(pages)
      .filter(([key, [, title]]) => pageAllowed(key) && (title.toLowerCase().includes(q) || (inventory && key === 'overview')))
      .map(([key, [ico, title]]) => {
        const machines = inventory && key === 'overview';
        return btn('page', i(ico) + '<span>' + title + '</span><small>' + (machines ? 'Machine list' : 'Page') + '</small>',
          '', 'data-page="' + key + '"' + (machines ? ' data-inventory' : ''));
      })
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
      .map((g) => {
        const open = btn('guest', typeIcon(g) +
          `<span>${esc(displayName(g))}</span><small>${esc(g.node)} · ${g.vmid}</small>${stateBadge(g.status)}`,
          '', `data-id="${g.vmid}"`);
        if (!q) return open;
        const quick = [['console','Console','SquareTerminal'], ['files','Files','FolderOpen'],
          ['errors','Logs','FileText'], ['reboot','Restart','RotateCw']].map(([kind, label, icon]) => {
          const reason = machineRestriction(g.vmid, kind);
          return btn('quickAction', i(icon, 15), 'quick-action',
            `data-id="${g.vmid}" data-kind="${kind}" title="${esc(reason || label)}" aria-label="${esc(label + ' · ' + displayName(g))}" ${reason ? 'disabled' : ''}`);
        }).join('');
        return `<div class="quick-result">${open}${quick}</div>`;
      })
      .join('');
    $('.results').innerHTML =
      (q ? shortcuts + servers + hits : hits + servers + shortcuts) || empty('No matching pages or machines');
  };
  f.onkeydown = (e) => {
    if (e.key === 'Enter') $('.results button')?.click();
    if (e.key === 'ArrowDown') $('.results button')?.focus();
  };
  $('.results').onkeydown = e => {
    if (!['ArrowUp','ArrowDown','ArrowRight','ArrowLeft'].includes(e.key)) return;
    const buttons = [...$('.results').querySelectorAll('button:not(:disabled)')];
    const index = buttons.indexOf(e.target);
    if (index < 0) return;
    e.preventDefault();
    const next = index + (['ArrowUp','ArrowLeft'].includes(e.key) ? -1 : 1);
    if (next < 0) f.focus();
    else buttons[next]?.focus();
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
  openPreferences(helpers, {
    desk, interval, refreshOptions, featureSettings, atlasVersion, web: proxmoxWeb(),
    theme: followSystem ? 'system' : light ? 'light' : 'dark',
    setTheme(value) {
      followSystem = value === 'system';
      save('systemTheme', followSystem);
      light = followSystem ? !!colors?.matches : value === 'light';
      theme();
      shell();
    },
    filesBusy: () => mainTools.filesBusy() || panels.filesBusy(),
    savePersonal(patch) {
      // Keep unrelated edits made in other tabs. Apply only this tab's
      // choices here so another tab cannot change a running job's limits.
      const stored = personalSettings({ ...personalSettings(read(preferenceKey(), personalOptions)), ...patch });
      applyPersonal({ ...personalOptions, ...patch });
      save(preferenceKey(), stored);
      if (Object.keys(patch).some(key => key.startsWith('max') || key.startsWith('disc') ||
          key === 'folderHistory' || key === 'clipboardBytes')) refreshFileViews();
      return JSON.stringify(read(preferenceKey(), null)) === JSON.stringify(stored);
    },
    transfersChanged() { uploads.limitsChanged(); refreshFileViews(); },
    setupNode: name => showNodeSetup(name, helpers),
  });
  const web = overlay.querySelector('#webLink');
  const field = web.elements.web;
  const feedback = web.querySelector('#webFeedback');
  field.oninput = () => {
    web.toggleAttribute('data-dirty', field.value !== proxmoxWeb());
    field.removeAttribute('aria-invalid');
    feedback.textContent = '';
  };
  web.onsubmit = e => {
    e.preventDefault();
    const value = webOrigin(field.value);
    if (field.value.trim() && !value) {
      field.setAttribute('aria-invalid', 'true');
      feedback.textContent = 'Enter the Proxmox HTTPS address without a path or credentials, such as https://pve.example.net:8006.';
      field.focus();
      return;
    }
    webOverride = value === config.nativeUrl ? '' : value;
    save(webKey(), webOverride);
    web.removeAttribute('data-dirty');
    field.removeAttribute('aria-invalid');
    field.value = proxmoxWeb();
    feedback.textContent = read(webKey(), null) !== webOverride ? 'Applied for this session. Browser storage is unavailable.'
      : webOverride ? 'Saved for this account on this browser.' : 'Using the server default.';
    shell();
  };
  web.querySelector('[data-default]').onclick = () => {
    field.value = '';
    web.requestSubmit();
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
function machinePowerButton(g) {
  if (!g || !['lxc', 'qemu'].includes(g.type)) return '';
  return ib('machinePower', 'Power', 'Power controls · ' + displayName(g), 'machine-power-menu',
    `data-id="${g.vmid}" data-node="${esc(g.node)}" data-kind="${g.type}" aria-haspopup="menu"`);
}
function powerState(g) {
  if (g.lock === 'suspended') return 'suspended';
  if (g.type === 'qemu' && ['paused', 'suspended'].includes(g.qmpstatus)) return g.qmpstatus;
  return g.status;
}
function powerBlock(g) {
  if (!user || !g || !['qemu', 'lxc'].includes(g.type)) return 'Machine unavailable';
  if (deletions.get(g.vmid)?.submitted) return 'Deletion is in progress.';
  if (!config.powerEnabled) return 'Power controls disabled in Atlas';
  if (g.template) return 'Templates do not have power controls';
  if (config.protectedIds.includes(+g.vmid)) return 'Atlas protects this machine from power changes.';
  if (config.consoleBlockedIds?.includes(+g.vmid)) return 'Atlas restricts access to this machine for this sign-in.';
  if (g.lock && g.lock !== 'suspended') return 'Proxmox lock · ' + g.lock;
  if (nodes().find(n => n.node === g.node)?.status !== 'online') return 'Power actions require an online host.';
  if (overlay.open && detailGuest?.vmid === g.vmid) {
    if ($('#detail[data-detached]')) return 'Status changed · reopen details';
    const waiting = $('#detail [data-controls]')?.dataset.unverified;
    if (waiting) return waiting;
  }
  if (!['running', 'stopped', 'paused', 'suspended'].includes(g.status)) return 'Machine state unknown';
  return '';
}
function powerReason(g, action, blocked = powerBlock(g)) {
  if (blocked) return blocked;
  if (action === 'reset' && g.type !== 'qemu') return 'Hard reset is only available for VMs';
  if (['stop', 'reset', 'suspend', 'resume'].includes(action) && !canReport())
    return 'Requires Atlas owner access';
  const state = powerState(g);
  if (action === 'start') return state === 'stopped' ? '' : 'Requires a stopped machine';
  if (action === 'stop') return ['running', 'paused'].includes(state) ? '' : 'Requires a running or paused machine';
  if (action === 'resume') {
    // Cluster inventory may omit QMP state. The gateway checks the current VM
    // state and Proxmox verifies an LXC checkpoint before resuming.
    if (['paused', 'suspended'].includes(state) ||
        (g.type === 'qemu' && state === 'running' && !g.qmpstatus) ||
        (g.type === 'lxc' && state === 'stopped')) return '';
    return g.type === 'lxc' ? 'Requires a suspended container' : 'Requires a paused or suspended VM';
  }
  if (g.qmpstatus && g.qmpstatus !== 'running') return 'Requires a running VM';
  return state === 'running' ? '' : 'Requires a running machine';
}
function powerOptions(id) {
  const g = guestsById(id);
  if (!g) return [];
  const blocked = powerBlock(g);
  return Object.entries(actions).map(([key, [symbol, label]]) => ({
    key, symbol, label, reason: powerReason(g, key, blocked), danger: key === 'reset' || key === 'stop',
  }));
}
// A single decision governs both the available action and its explanation.
function machineRestriction(id, action) {
  const g = guestsById(id);
  if (!g || !user) return 'Machine unavailable. Refresh the inventory.';
  if (Object.hasOwn(actions, action)) return powerReason(g, action);
  if (action === 'details' || action === 'pin') return '';
  if (deletions.get(g.vmid)?.submitted) return 'Deletion is in progress.';
  if (config.consoleBlockedIds?.includes(Number(g.vmid)))
    return 'Atlas restricts access to this machine for this sign-in.';
  if (g.template) return 'This action requires a VM or container. This item is a template.';
  if (['snapshot', 'backup', 'restore'].includes(action)) return recoveryRestriction(g, action, helpers);
  const owner = 'This action requires an Atlas owner.';
  const running = 'This tool requires a running machine.';
  if (action === 'grow') {
    if (config.protectedIds.includes(+g.vmid)) return 'Atlas protects this machine from disk changes.';
    if (!canReport()) return owner;
    if (!config.growEnabled) return 'Disk growth is turned off in Atlas.';
  }
  if (action === 'edit' || action === 'grow') {
    if (!canReport()) return owner;
    return config.machineSettingsEnabled ? '' : 'Machine settings are turned off in Atlas.';
  }
  if (action === 'network' || action === 'firewall') return canReport() ? '' : owner;
  if (action === 'errors') {
    if (canReadErrors(helpers, g)) return '';
    if (g.type !== 'lxc') return owner;
  }
  if (['services', 'ports', 'folderSizes', 'checkUpdates', 'errors'].includes(action)) {
    if (g.type !== 'lxc') return 'This tool works only with Linux containers.';
    if (action === 'ports' && !canReport()) return owner;
    if (!canHost()) return 'This tool needs a Linux account with Atlas host access.';
    if (!canUseSudo(helpers)) return 'This tool needs sudo access in Atlas for this account.';
    if (action === 'services') return '';
    if (g.status !== 'running') return running;
    if (action === 'ports' && !config.configuredNodes?.includes(g.node))
      return 'Set up host access for ' + g.node + ' in Cluster to see listening ports.';
    return '';
  }
  if (action === 'console' && !config.consoleEnabled) return 'Consoles are turned off in Atlas.';
  if (action === 'console' || action === 'files') return g.status === 'running' ? '' : running;
  return 'Unknown machine action.';
}
function canMachine(id, action) {
  return !machineRestriction(id, action);
}
async function openMachine(id, action, consoleId) {
  const reason = machineRestriction(id, action);
  if (reason) return toast(reason);
  const g = guestsById(id);
  if (consoleId != null && (action === 'errors' || action === 'files')) {
    const tile = consoleFor({ ...g, consoleId });
    if (!tile) return;
    if (overlay.open) overlay.close();
    if (page !== 'consoles') go('consoles', { node: g.node, tile: tile.vmid });
    desk.jump(tile.vmid);
    const scoped = { ...g, consoleId: tile.vmid };
    return action === 'files' ? helpers.openFiles(scoped, undefined, { directory: desk.consoleDirectory?.(tile.vmid) }) : helpers.openErrors(scoped);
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
    await helpers.openFiles({ ...g, consoleId: consoleFor(g).vmid }, undefined, { directory: desk.consoleDirectory?.(consoleFor(g).vmid) });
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
    setDisabled(send, input.value !== phrase && 'Type the exact confirmation shown above to restart this node.');
  };
  input.oninput();
  send.onclick = async () => {
    if (!impact.valid() || !canNode(name) || account !== user || pending || input.value !== phrase || !confirmBox.open) return;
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
  const impact = reviewRestart(confirmBox, name, helpers);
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
  const cpu = active ? cpuPercent(d.cpu) : null;
  const share = hostCpuPercent(d, nodes().find(n => n.node === d.node));
  const mem = active ? pct(d.mem, d.maxmem) : null;
  const disk = d.type === 'lxc' && active && Number.isFinite(d.disk) ? pct(d.disk, d.maxdisk) : null;
  const cell = (label, icon, color, value, description) =>
    `<div style="--series:var(--${color})"><span>${i(icon, 14)}${label}</span>
      <strong>${fmtPct(value)}</strong>${meter(value, color)}<small>${description}</small></div>`;
  return (
    cell('Guest CPU', 'Cpu', 'orange', cpu, share == null ? 'Host share unavailable' : esc(fmtPct(share)) + ' of host') +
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
    if (!d || d.status !== g.status || d.template || (d.lock && d.lock !== g.lock) ||
        d.name !== g.name || (deletionGuard(d) && !deletionGuard(g)) ||
        (d.qmpstatus && powerState(d) !== powerState(g))) {
      panel.setAttribute('data-detached', '');
      panel.querySelector('.reading-source').textContent = 'Status changed · reopen details';
      panel.querySelector('[data-controls]').innerHTML = powerControls(g, 'Status changed · reopen details');
      updateDeletion(g, panel);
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
let chartFlight, sampledPeriod;
async function updateNodeChart(load, background = false) {
  let panel = $('#main .grid .chart');
  const n = nodes().find(row => row.node === currentNode);
  if (!panel || !n || (!combined() && n.status !== 'online')) return;
  const requested = period, scope = viewNode(), account = config, inventory = chartScope(nodes());
  if (load) {
    // Keep a single in-flight read even when a timed refresh or a filter
    // replaces the chart DOM. Recheck scope before publishing any result.
    if (chartFlight && chartFlight.account === account && chartFlight.scope === scope &&
        chartFlight.inventory === inventory && chartFlight.requested === requested) return;
    const ticket = chartFlight = { account, scope, inventory, requested };
    panel.setAttribute('aria-busy', 'true');
    const current = () => chartFlight === ticket && account === config && scope === viewNode() &&
      page === 'overview' && requested === period && inventory === chartScope(nodes());
    let next, error;
    try {
      if (combined()) {
        next = reduceSamples(await clusterHistory(nodes(), host => {
          if (!current()) throw new Error('View changed');
          return rawSeries(host, requested);
        }));
      } else next = await series(n, requested);
    } catch (e) {
      error = e.message || 'History unavailable.';
    }
    const publish = current();
    if (chartFlight === ticket) {
      chartFlight = null;
      panel.removeAttribute('aria-busy');
    }
    if (!publish) return;
    panel = $('#main .grid .chart');
    if (!panel) return;
    panel.removeAttribute('aria-busy');
    if (!error) historyData = next;
    else if (sampledPeriod !== requested) historyData = [];
    sampledPeriod = requested;
    historyError = error || '';
    chartNode = scope;
    historyHosts = inventory;
    chartTime = Date.now();
  }
  const template = document.createElement('template');
  template.innerHTML = chartPanel(historyData, historyError);
  const fresh = template.content.firstElementChild;
  const focus = panel.contains(document.activeElement);
  const selected = document.activeElement?.dataset?.action;
  if (background && fresh.className === panel.className && !panel.querySelector('.task-stale') && !fresh.querySelector('.task-stale')) {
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
function powerControls(g, notice = powerBlock(g)) {
  const buttons = powerOptions(g.vmid).map(({ key, symbol, label, reason, danger }) => {
    const disabled = notice || reason;
    return btn('power', i(symbol, 15) + label, 'thin' + (danger ? ' power-force' : ''),
      `data-power="${key}"` + (disabled ? ` disabled title="${esc(disabled)}" aria-description="${esc(disabled)}"` : ''));
  });
  return `<div class="power" role="group" aria-label="Power controls">${buttons.join('')}</div>` +
    (notice ? `<small role="status">${i('ShieldCheck', 14)}${esc(notice)}</small>` : '');
}
const deletions = new Map();
function deletionGuard(g) {
  const active = value => value && value !== '0';
  if (config.atlasServiceIds?.includes(+g.vmid)) return 'This container runs Atlas.';
  if (config.protectedIds.includes(+g.vmid) || active(g.protection)) return 'This machine is protected.';
  if (g.hastate || active(g.ha?.managed) || g.ha?.state) return 'High availability manages this machine in Proxmox.';
  if (g.lock) return 'Proxmox has locked this machine.';
  return '';
}
function deletionBlock(g) {
  if (!canReport()) return 'Only an Atlas owner can delete machines.';
  if (g.template) return 'Templates cannot be deleted here.';
  const guard = deletionGuard(g);
  if (guard) return guard;
  if (!config.powerEnabled || !config.machineSettingsEnabled) return 'Enable Power controls and Machine settings in Atlas.';
  const blocked = powerBlock(g);
  if (blocked) return blocked;
  return g.status === 'stopped' && (!g.qmpstatus || g.qmpstatus === 'stopped')
    ? '' : 'Shut down this machine before deleting it.';
}
function updateDeletion(g, panel, error = '') {
  const box = panel.querySelector('.machine-delete');
  if (!box) return;
  const reason = deletions.get(g.vmid)?.stage || deletionBlock(g);
  setDisabled(box.querySelector('button'), reason);
  box.querySelector('small').textContent = error || reason || 'Permanently removes this machine and its managed disks.';
  box.classList.toggle('failed', !!error);
}
async function deleteMachine(g, panel) {
  if (pending || deletions.has(g.vmid) || confirmBox.open || deletionBlock(g)) return;
  const account = config, owner = user, { node, type, vmid } = g;
  const kind = type === 'qemu' ? 'VM' : 'LXC';
  const name = g.name;
  const action = { stage: 'Checking Proxmox permissions and configuration…' };
  const signedIn = () => user === owner && config === account;
  const current = () => signedIn() && overlay.open && panel.isConnected && detailGuest === g;
  const matches = () => {
    const row = guestsById(vmid);
    return current() && row?.node === node && row.type === type && row.name === name &&
      !deletionBlock(g) && !deletionBlock(row);
  };
  if (!matches()) return;
  deletions.set(vmid, action);
  updateDeletion(g, panel);
  let error = '';
  try {
    const preview = await request('/api/machine/delete-preview', { node, type, vmid });
    if (!current()) return;
    const phrase = `DELETE ${kind} ${vmid}`;
    if (!matches() || preview.node !== node || preview.type !== type || preview.vmid !== vmid ||
        typeof preview.name !== 'string' || !preview.name || (name && preview.name !== name) ||
        typeof preview.digest !== 'string' || !/^[a-f0-9]{40}$/i.test(preview.digest) ||
        preview.confirmation !== phrase)
      throw Error('Machine details changed. Refresh the inventory before deleting.');
    const form = document.createElement('form');
    form.innerHTML = `<label class="restart-label">Type <strong>${esc(phrase)}</strong> to confirm
      <input required autocomplete="off" autocapitalize="off" spellcheck="false"></label>`;
    const input = form.querySelector('input');
    input.pattern = phrase;
    const confirm = ask(
      `${preview.name} · ${kind} ${vmid} · ${node}\n\n` +
      'Proxmox will permanently delete this machine, its managed disks, snapshots, firewall rules and machine-specific permissions. ' +
      'Existing backups and unreferenced volumes are kept. This cannot be undone.',
      { title: `Delete ${kind} ${vmid}?`, confirmLabel: 'Delete permanently', danger: true, form },
    );
    const accept = form.closest('dialog')?.querySelector('.primary');
    if (accept) {
      input.oninput = () => setDisabled(accept, input.value !== phrase && 'Type the exact confirmation shown above.');
      input.oninput();
      input.focus();
    }
    if (!(await confirm) || input.value !== phrase || !current()) return;
    if (!matches() || pending || confirmBox.open)
      throw Error('Status changed. Reopen machine details before deleting.');
    action.stage = 'Submitting deletion…';
    action.submitted = true;
    panel.querySelector('[data-controls]').innerHTML = powerControls(g);
    updateDeletion(g, panel);
    const { upid } = await request('/api/machine/delete', {
      node, type, vmid, name: preview.name, digest: preview.digest, confirmation: input.value,
    });
    if (!signedIn()) return;
    const fields = typeof upid === 'string' ? upid.split(':') : [];
    if (fields[0] !== 'UPID' || fields[1] !== node || fields[5] !== (type === 'qemu' ? 'qmdestroy' : 'vzdestroy') ||
        fields[6] !== String(vmid))
      throw Error('Proxmox did not confirm the deletion task.');
    action.stage = 'Deletion in progress. You can follow it in Task history.';
    if (current()) updateDeletion(g, panel);
    for (let i = 0; i < 20; i++) {
      if (i) await new Promise(resolve => setTimeout(resolve, 2000));
      if (!signedIn()) return;
      const task = await request('/api/machine/delete-status', { node, upid });
      if (!signedIn()) return;
      if (task.status === 'running') continue;
      if (task.status !== 'stopped' || task.exitstatus !== 'OK') throw Error('Deletion did not complete successfully.');
      if (detailGuest?.vmid === vmid && $('#detail')) overlay.close();
      if (pinned.includes(vmid)) {
        pinned = pinned.filter(id => id !== vmid);
        if (config.persistWorkspace !== false) save(pinKey(), pinned);
      }
      toast(`Deleted ${kind} ${vmid} on ${node}.`);
      if (!overlay.open) await refresh();
      return;
    }
    throw Error('The deletion task is still running.');
  } catch (e) {
    error = e.message + (action.submitted && !/task history/i.test(e.message) ? ' Check Task history before trying again.' : '');
    if (signedIn() && !current()) toast(error);
  } finally {
    if (deletions.get(vmid) === action) deletions.delete(vmid);
    if (signedIn() && overlay.open && detailGuest?.vmid === vmid && $('#detail')) {
      if (action.submitted) $('#detail [data-controls]').innerHTML = powerControls(detailGuest);
      updateDeletion(detailGuest, $('#detail'), current() ? error : '');
    }
  }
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
  // Locked tools stay focusable for touch and keyboard help. They carry no
  // action attributes, so no delegated handler can launch the restricted tool.
  const quick = (permission, action, icon, label, cls = 'thin', attrs = '') => {
    const reason = machineRestriction(g.vmid, permission);
    return reason
      ? `<button type="button" class="thin locked-tool" aria-disabled="true" aria-description="${esc(reason)}">${i('LockKeyhole', 14)}${label}</button>`
      : btn(action, i(icon, 16) + label, cls, attrs);
  };
  const tabs = [['summary', 'Overview'], ...(network ? [['links', 'Network']] : []), ['disks', 'Recovery']];
  const actionsForRecovery = ['snapshot', 'backup', 'restore', 'grow']
    .map((k) => {
      const [icon, title] = {
        snapshot: ['Layers', 'Take snapshot'],
        backup: ['Archive', 'Back up'],
        restore: ['History', 'Restore snapshot'],
        grow: ['HardDrive', 'Grow disk'],
      }[k];
      return quick(k, 'recover', icon, title, 'thin', `data-id="${g.vmid}" data-kind="${k}"`);
    })
    .join('');
  panel.innerHTML = `<div class="machine-power">
      <strong>Power</strong>
      <div data-controls data-unverified="Checking status…">${powerControls(g, 'Checking status…')}</div>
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
      .join('')}</div><small class="reading-source">${readingSource(g)}</small></div>
    <div class="machine-delete"><small role="status">Checking status…</small>
      <button type="button" class="restart-confirm" disabled>${i('Trash2', 15)}Delete ${g.type === 'qemu' ? 'VM' : 'LXC'}</button>
    </div>`;
  panel.querySelector('.machine-delete button').onclick = () => deleteMachine(g, panel);
  if (network) showAddresses($('#networkAccess'), g, helpers);
  const current = () => panel.isConnected && overlay.open && detailGuest === g;
  const status = request('/api/status?' + new URLSearchParams(target(g)))
    .then((s) => {
      if (!current()) return;
      const d = { ...g, ...s };
      if (s.status) g.status = s.status;
      if (s.lock) g.lock = s.lock;
      if (s.qmpstatus) g.qmpstatus = s.qmpstatus;
      if (s.template) g.template = s.template;
      for (const key of ['ha', 'hastate', 'protection']) if (s[key]) g[key] = s[key];
      overlay.querySelector('.sub .status').outerHTML = stateBadge(powerState(g));
      const controls = panel.querySelector('[data-controls]');
      if (s.status) delete controls.dataset.unverified;
      else controls.dataset.unverified = 'Cannot verify machine status';
      controls.innerHTML = powerControls(g);
      updateDeletion(g, panel);
      updateDetail(d);
      reveal(controls);
    })
    .catch((e) => {
      if (!current()) return;
      const controls = panel.querySelector('[data-controls]');
      controls.dataset.unverified = 'Cannot verify machine status';
      controls.innerHTML = powerControls(g, e.message || controls.dataset.unverified);
      updateDeletion(g, panel);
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
function powerWarning(action, g) {
  if (action === 'start') return 'This will power on the selected machine.';
  if (action === 'stop') return 'Stop cuts power immediately without a clean shutdown. Unsaved work may be lost and files can be damaged.';
  if (action === 'reset') return 'A hard reset restarts the VM without a clean shutdown. Unsaved work may be lost and files can be damaged.';
  if (action === 'suspend') return g.type === 'lxc'
    ? 'Container suspension is experimental. Services will stop while Proxmox saves the container state. A later resume may fail.'
    : 'Pause the VM in memory. Services will be unavailable until it resumes.';
  if (action === 'resume') return g.type === 'lxc'
    ? 'Container resume is experimental and requires a saved checkpoint from an earlier suspension.'
    : 'Resume the VM from its paused or suspended state. Proxmox will check its current status.';
  return action === 'reboot' ? 'Restart the machine and interrupt running services.' : 'Request a clean shutdown. Running services will stop.';
}
function powerDialog(a, g = detailGuest) {
  if (!g || !Object.hasOwn(actions, a) || pending || confirmBox.open || !canMachine(g.vmid, a)) return;
  const force = a === 'reset' || a === 'stop';
  confirmBox.innerHTML = `<div class="modalhead"><h2 id="confirmTitle">${actions[a][1]} ${esc(displayName(g))}?</h2></div>
    <div class="modalbody"><p>${esc(g.node)} · ${g.type === 'qemu' ? 'VM' : 'LXC'} ${g.vmid}</p><p>${powerWarning(a, g)}</p>
    <div class="power">${btn('cancel', 'Cancel', 'thin', 'autofocus')}${btn('sendPower', actions[a][1], force ? 'restart-confirm' : 'primary', `data-power="${a}" data-id="${g.vmid}" data-node="${esc(g.node)}" data-kind="${g.type}" data-state="${esc(powerState(g))}"`)}</div><div role="alert" id="actionError"></div></div>`;
  confirmBox.showModal();
}
async function issuePower(a, d) {
  if (pending || !confirmBox.open) return;
  const g = guestsById(d.id);
  if (!Object.hasOwn(actions, a) || !canMachine(d.id, a) || g.node !== d.node || g.type !== d.kind || powerState(g) !== d.state) {
    confirmBox.close();
    toast('The machine’s status changed. Refresh and try again.');
    return;
  }
  pending = true;
  confirmBox.querySelectorAll('button').forEach((b) => (b.disabled = true));
  const account = config;
  try {
    await request('/api/power', { ...target(g), action: a });
    if (account !== config || !confirmBox.open) return;
    confirmBox.close();
    overlay.close();
    toast(`${actions[a][1]} requested. Check Task history for the result.`);
    await refresh();
    setTimeout(() => {
      if (user && account === config && !overlay.open) refresh();
    }, 4000);
  } catch (e) {
    if (account !== config || !confirmBox.open || !$('#actionError')) return;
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
  if (preferencesDirty(overlay) || machineBusy(overlay) || machineDirty(overlay)) {
    e.preventDefault();
    canLeaveMachine(overlay).then((ok) => {
      if (ok) overlay.close();
    });
  }
};
window.addEventListener('beforeunload', (e) => {
  if (
    preferencesDirty(overlay) ||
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
    updateNavigation({ mobileOpen: false });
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
function updateTasks(animate = false) {
  const matches = taskMatches();
  $('#taskCount').textContent = matches.length;
  const rows = $('#taskRows');
  rows.innerHTML = taskRows(matches);
  if (animate) reveal(rows);
}
document.addEventListener('input', (e) => {
  if (e.target.id === 'taskSearch') {
    filters.search = e.target.value;
    updateTasks();
  }
  if (e.target.id === 'filter') {
    filters.search = e.target.value;
    $('.fleet-table tbody').innerHTML = rows();
    $('.guests .total').textContent = listed().length;
  }
});
document.addEventListener('change', (e) => {
  const { id, value } = e.target;
  if (id === 'overviewNode') {
    if (value !== viewNode()) {
      selectScope(value);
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
  if (id === 'taskFilter') {
    filters.state = value;
    return updateTasks(true);
  }
  if (['state', 'kind'].includes(id)) {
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
  if (a !== 'close' && b.closest('.preferences') && preferencesDirty(overlay) && !await leavePreferences(overlay)) return;
  if (!['nav', 'toggleConsoles', 'closeConsole', 'dockOptions', 'toggleConsoleTree'].includes(a)) {
    $('.layout')?.classList.remove('open');
    updateNavigation({ mobileOpen: false });
  }
  switch (a) {
    case 'previousOperations':
      if (user === 'root@pam' && config.packageBatchEnabled) return showPreviousOperations(helpers);
      break;
    case 'retryTasks':
      return refreshTasks(true);
    case 'groups':
      return personal.groups();
    case 'diagnostics':
      return personal.diagnostics();
    case 'alerts':
      return personal.alerts();
    case 'trends':
      return personal.trends(listed());
    case 'quickAction':
      if (!overlay.open || !overlay.contains(b) || !$('#find')) return;
      overlay.close();
      return openMachine(id, d.kind);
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
      followSystem = false;
      save('systemTheme', false);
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
        updateNavigation({ mobileOpen: open });
      } else {
        collapsed = !collapsed;
        save('collapsed', collapsed);
        shell();
      }
      break;
    case 'refresh':
      await refresh(true);
      break;
    case 'copyFeatures': {
      if (!canReport()) return;
      const atlas = atlasContainer(helpers);
      if (d.ct && atlas?.vmid !== Number(d.ct)) return toast('The Atlas container changed. Reopen the setup guide.');
      return helpers.copyToConsole(d.ct ? atlas : null, featureCommand(helpers), b);
    }
    case 'featureHelp':
      return featureHelp(d.feature);
    case 'restartOverview':
      if (page !== 'overview') return;
      if (combined()) return chooseRestartNode();
      if (currentNode === d.node) restartNode(d.node);
      break;
    case 'restartTarget':
      if (page === 'overview' && combined() && canNode(d.node)) {
        overlay.close();
        restartNode(d.node);
      }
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
      return metricDetails(d.metric);
    case 'nodeMetric':
      if (nodes().some(n => n.node === d.node && n.status === 'online')) {
        const node = d.node;
        return showMetric(d.metric, { ...helpers, currentNode: () => node,
          stores: () => resources.filter(r => r.type === 'storage' && r.node === node),
          go: (view, opts) => go(view, { node, ...opts }) });
      }
      break;
    case 'hostSession':
      return connectHost(d.node, helpers);
    case 'hostSignIn':
      return showHostSignIn(helpers);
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
    case 'page': {
      const next = canonicalPage(d.page);
      if (!pageAllowed(next)) return;
      if (overlay.open) overlay.close();
      if (next === 'errors') logScope = null;
      const visit = () => go(next, { inventory: next !== d.page || b.hasAttribute('data-inventory') });
      if (next === page) {
        stopPageSwitch();
        visit();
      } else switchPage($('.workspace'), visit);
      break;
    }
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
      await createMachine(creationNode(), d.type);
      break;
    case 'allNodes':
      selectScope('*');
      break;
    case 'node':
      selectScope(d.node);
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
    case 'sort': {
      const key = d.order || d.sortKey;
      const unit = key + 'Unit';
      if (filters.order !== key) filters.dir = ['cpu', 'mem', 'disk', 'uptime'].includes(key) ? -1 : 1;
      else if (!d.unit) filters.dir = -filters.dir;
      if (d.unit) filters[unit] = d.unit;
      filters.order = key;
      const head = $('.fleet-table thead tr');
      const offset = head.scrollLeft;
      head.innerHTML = fleetHeader(nodes().length > 1);
      const body = $('.fleet-table tbody');
      body.innerHTML = rows();
      head.scrollLeft = offset;
      const selector = d.unit ? `[data-sort-key="${key}"][data-unit="${d.unit}"]` : `[data-order="${key}"]`;
      head.querySelector(selector)?.focus({ preventScroll: true });
      reveal(body);
      break;
    }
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
            config.filePolicyRevision = snapshot.revision;
            mainTools.applyFileAccess(snapshot, vmid);
            panels.applyFileAccess(snapshot, vmid);
          },
          settings,
          d.accessId,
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
    case 'machinePower': {
      const g = guestsById(id);
      if (g && g.node === d.node && g.type === d.kind)
        showPowerOptions(b, id, 'Power · ' + displayName(g) + ' · ' + g.vmid, helpers);
      break;
    }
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
async function init(attempt = 0) {
  let session;
  try {
    session = await request('/api/session').catch(error => {
      if (error.status !== 401) throw error;
      return null;
    });
    config = await request('/api/config', undefined, session?.username);
  } catch (error) {
    // Only repeat the two startup reads. Never resubmit a password or action.
    const delay = [1500, 3000, 6000, 12000][attempt];
    if (delay && (!error.status || error.status >= 500)) {
      root.innerHTML = '<main class="loading" role="status">Reconnecting to Atlas… <a href="./">Try now</a></main>';
      window.setTimeout(() => init(attempt + 1), delay);
      return;
    }
    root.innerHTML = '<main class="loading">Atlas could not reach the gateway. <a href="./">Try again</a></main>';
    return;
  }
  if (session && Array.isArray(config.protectedIds)) return start(session.username);
  login();
}
const closePageHelp = installPageHelp();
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
  machineRestriction,
  powerOptions,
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
  setupNode: name => showNodeSetup(name, helpers),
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
