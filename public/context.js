import { dismissDialog } from './motion.js';
import { icon } from './icons.js';

let current, installed;

export function dismissContext() {
  current?.();
}

// Only offer commands available on the current surface. Check the source
// again when clicked, since a refresh may replace a row under an open menu.
function available(el, fromTerminal = false) {
  if (
    !el?.isConnected ||
    el.closest('[hidden], [inert], [aria-disabled=true], .filebusy') ||
    el.matches(':disabled') ||
    !el.getClientRects().length
  )
    return false;
  const style = window.getComputedStyle(el);
  if (style.visibility !== 'visible' || style.display === 'none') return false;
  const bar = el.closest('.ac-bar');
  // In full grid and full screen the terminal toolbar fades out. Its
  // enabled actions are still reachable from the terminal surface.
  return fromTerminal || !bar || window.getComputedStyle(bar).opacity !== '0';
}

export function pins(id, dock, kind) {
  const rows = [],
    ids = dock?.ids || [],
    pinned = ids.includes(id),
    panel = id.startsWith('panel:'),
    title = id === 'files' ? 'file explorer' : panel ? 'panel' : 'console';
  for (const side of ['left', 'right']) {
    const symbol = side === 'left' ? 'PanelLeft' : 'PanelRight';
    if (pinned) {
      if (side !== dock.side)
        rows.push({ side, symbol, label: (ids.length === 2 ? 'Move both to ' : 'Move to ') + side });
    } else if (dock?.side === side && ids.length === 2) {
      rows.push(
        { side, symbol: 'ArrowUp', label: 'Replace upper pane', mode: 'upper' },
        { side, symbol: 'ArrowDown', label: 'Replace lower pane', mode: 'lower' },
      );
    } else {
      rows.push({
        side,
        symbol,
        label:
          dock?.side === side ? 'Stack below on ' + side : dock ? 'Pin alone on ' + side : 'Pin to ' + side,
      });
    }
  }
  if (kind && id !== 'files' && ids.length < 2) {
    const side = dock?.side || 'right';
    rows.push({
      side: 'pair',
      symbol: kind === 'files' ? 'FolderOpen' : 'TriangleAlert',
      label: 'Pin console + ' + kind + ' on ' + side,
      mode: 'pair',
      place: side,
    });
  }
  if (pinned) rows.push({ side: 'none', symbol: 'PinOff', label: 'Unpin ' + title });
  return rows;
}
export function showDockOptions(trigger, tile, dock, pin, id = String(tile.vmid)) {
  dismissContext();
  const rect = trigger.getBoundingClientRect();
  const kind = tile.panel?.dataset.kind;
  const rows = pins(id, dock, kind).map((row) => ({
    ...row,
    tone: '',
    active: () => trigger.isConnected,
    run: () => pin(id, row.place || row.side, false, row.mode),
  }));
  showMenu(
    {
      rows,
      heading: (id.startsWith('panel:') ? (kind === 'errors' ? 'Errors' : 'Files') + ' · ' : '') + tile.name,
    },
    rect.right + 6,
    rect.top,
  );
}
function machinePowerRows(source, id, helpers) {
  const controls = helpers.powerOptions?.(id) || [];
  return controls.map(({ key, symbol, label, reason, danger }) => ({
    symbol,
    label: label + '…',
    tone: danger ? 'power danger' : 'power',
    reason,
    power: key,
    active: () => !reason && available(source) && helpers.canMachine(id, key),
    run: () => helpers.openMachine(id, key),
  }));
}
export function showPowerOptions(trigger, id, heading, helpers) {
  dismissContext();
  const rows = machinePowerRows(trigger, id, helpers);
  if (!rows.length) return;
  const rect = trigger.getBoundingClientRect();
  showMenu({ rows, heading, explain: true }, rect.left, rect.bottom + 4);
}
function commands(target, helpers) {
  const rows = [];
  const terminal = target.closest('.ac-tile.ac-native .ac-screen');
  let heading = '';
  const add = (label, symbol, element, run = () => element.click(), allowed = () => true, tone = '') => {
    const active = () => available(element, !!terminal) && allowed();
    if (active()) rows.push({ label, symbol, active, run, tone });
  };
  const dockActions = (el, id) => {
    if (!helpers.pinConsole) return;
    for (const { side, label, symbol, mode } of pins(id, helpers.currentDock?.()))
      add(label, symbol, el, () => helpers.pinConsole(id, side, false, mode));
  };
  const machineActions = (source, id) => {
    if (!Number.isSafeInteger(id) || id < 1 || !helpers.openMachine || !helpers.canMachine) return;
    const action = (key, label, symbol, tone) =>
      add(
        label,
        symbol,
        source,
        () => helpers.openMachine(id, key, source.dataset.acId || source.dataset.tile),
        () => helpers.canMachine(id, key),
        tone,
      );
    if (source.matches('.sideconsole,.ac-tile')) action('details', 'Open details', 'Info');
    else action('console', 'Open console', 'SquareTerminal');
    if (!source.matches('.ac-tile')) action('files', 'Open files', 'FolderOpen');
    action('errors', 'Error logs', 'TriangleAlert');
    if (!source.matches('.sv-item')) action('services', 'Services', 'Activity');
    action('ports', 'Listening ports', 'Network');
    action('edit', 'Edit settings', 'Settings');
    action('network', 'Network adapters', 'Network');
    action('firewall', 'Firewall rules', 'ShieldCheck');
    action(
      'pin',
      helpers.isPinned?.(id) ? 'Unpin' : 'Pin to sidebar',
      helpers.isPinned?.(id) ? 'PinOff' : 'Pin',
    );
    action('folderSizes', 'Top folders…', 'Folder');
    action('checkUpdates', 'Check packages', 'ArrowDownToLine');
    action('grow', 'Grow disk…', 'HardDrive');
    action('snapshot', 'Take snapshot…', 'Archive');
    action('backup', 'Back up…', 'Database');
    action('restore', 'Snapshots & restore…', 'History');
    rows.push(...machinePowerRows(source, id, helpers));
  };
  const node =
    target.closest('[data-action=node][data-node]') ||
    target.closest('[data-node-card]')?.querySelector('[data-node-focus], [data-action=node]');
  const volume = target.closest('[data-volume]');
  const boot = target.closest('.hr-boot .hr-row[data-vmid]');
  const reportMachine = target.closest('.hr-row')?.querySelector('[data-detail], [data-hr="inspect"]');
  const sidebar = target.closest('aside button[data-page]');
  const metric = target.closest('[data-action=metric]');
  const detail = target.closest('#detail[data-machine-id]');
  const copyRow = target.closest('[data-copy-row]');
  const drive = target.closest('.st-drive');
  const machine = target.closest(
    'tr[data-action="guest"], .pinlink[data-id], .sideconsole, .op-line[data-id]',
  );
  const service = target.closest('.sv-item[data-vmid]');
  const tile = target.closest('.ac-tile');
  const list = target.closest('.filelist');
  const row = target.closest('.filerow');
  const storage = target.closest('.up-table [data-row]');
  const account = target.closest('[data-mg-user]');
  const task = target.closest('[data-action=task]');
  if (list) {
    const file = (name) => list.querySelector('[data-f="' + name + '"]');
    const toolbar = target.closest('[data-part=exSelection]');
    if (row || toolbar) {
      heading = row?.querySelector('.fileline span')?.textContent;
      const control = (name) => row.querySelector('[data-f="' + name + '"]');
      const checked = row?.querySelector('[data-pick]');
      const group = toolbar || (checked?.checked && Number(list.querySelector('[data-part=exSelection]')?.dataset.count) > 1);
      const addDelete = (label, control) => {
        if (!list.classList.contains('ex-readonly')) return add(label, 'Trash2', control, undefined, undefined, 'danger');
        if (!available(group ? file('deselect') : checked)) return;
        const reason = list.querySelector('.ex-read-reason span')?.textContent || 'Read only · Reconnect to continue.';
        rows.push({ label, symbol: 'Trash2', tone: '', reason });
      };
      if (group) {
        heading = list.querySelector('[data-part=exSelection] strong')?.textContent;
        add(file('take')?.textContent.trim(), 'Download', file('take'));
        add('Compress selected…', 'Archive', file('compress'));
        add('Extract…', 'FolderOpen', file('extract'));
        add('Cut selected', 'Scissors', file('cut'));
        add('Copy selected', 'Copy', file('duplicate'));
        add(
          'Copy to another machine',
          'Copy',
          list.querySelector('[data-part=exSelection] [data-f=transfer]'),
        );
        add('Clear selection', 'X', file('deselect'));
        addDelete('Delete selected…', file('deleteSelected'));
      } else {
        add(row.hasAttribute('data-folder') ? 'Open folder' : 'Open file', 'FolderOpen', control('open'));
        add(row.hasAttribute('data-folder') ? 'Download ZIP' : 'Download', 'Download', control('get'));
        const archive = mode => control('open').dispatchEvent(new window.CustomEvent('atlas-archive', { bubbles: true, detail: mode }));
        if (!row.hasAttribute('data-drive')) add('Compress…', 'Archive', control('open'), () => archive('compress'));
        if (row.hasAttribute('data-extract')) add('Extract…', 'FolderOpen', control('open'), () => archive('extract'));
        add('Copy to…', 'Copy', control('copy'));
        add('Copy to another machine', 'Copy', control('transfer'));
        add('Rename or move…', 'FolderInput', control('move'));
        add(checked?.checked ? 'Deselect' : 'Select', 'Check', checked);
        addDelete(row.hasAttribute('data-folder') ? 'Delete folder…' : 'Delete file…', control('delete'));
      }
    } else if (target.closest('.ex-main,.ex-body,.ex-foot,.ex-actions,.ex-path')) {
      heading = 'This folder';
      add('Paste here', 'ClipboardPaste', file('paste'));
      add('Paste files from clipboard', 'ClipboardPaste', file('clipboard'));
      add('Clear clipboard', 'X', file('release'));
      add('Upload files…', 'Upload', file('upload'));
      add('Upload folder…', 'FolderInput', file('uploadFolder'));
      add('New folder', 'FolderPlus', file('mkdir'));
      add('New file', 'FilePlus', file('new'));
      add('Refresh', 'RefreshCw', file('reload'));
      add('Edit path', 'FolderOpen', file('address'));
      add('Copy folder path', 'Copy', file('copyPath'));
      if (list.classList.contains('ex-tiles')) add('Details view', 'List', file('listview'));
      else add('Icon view', 'Grid2x2', file('gridview'));
    }
  } else if (target.closest('.pane-bar')) {
    const bar = target.closest('.pane-bar');
    const panel = bar.closest('.ac-companion');
    const key = panel ? 'panel:' + panel.dataset.acFor : 'files';
    heading = panel?.dataset.kind === 'errors' ? 'Errors' : 'Files';
    dockActions(bar, key);
    add('Expand', 'Maximize2', bar.querySelector('.pane-expand,[data-action=showMainFiles]'));
    add('Close panel', 'X', bar.querySelector('[data-action=hideFiles]'));
  } else if (tile) {
    heading = tile.querySelector('h2')?.textContent;
    const button = (name) => tile.querySelector('[data-desk="' + name + '"]');
    const another = button('new-shell') || button('add-terminal');
    const clipboard = () => {
      const edit = button('edit-command');
      if (edit && !edit.hidden) add(edit.getAttribute('aria-expanded') === 'true' ? 'Discard command' : 'Edit command', 'SquareTerminal', edit);
      add('Copy', 'Copy', button('copy'));
      add(terminal ? 'Paste' : 'Paste…', 'ClipboardPaste', button('paste'));
      add('Find in terminal', 'Search', button('find'));
    };
    if (terminal) clipboard();
    add(another?.dataset.desk === 'add-terminal' ? 'Add terminal…' : 'Add terminal', 'Plus', another);
    dockActions(tile, tile.dataset.acId);
    add('Open files', 'FolderOpen', button('files'));
    if (terminal) add('Error logs', 'TriangleAlert', button('errors'));
    else clipboard();
    add('Console settings', 'SlidersHorizontal', button('options'));
    add(button('focus')?.getAttribute('aria-label') || 'Focus console', 'Monitor', button('focus'));
    add(button('full')?.getAttribute('aria-label') || 'Full screen', 'Scan', button('full'));
    if (!terminal && !tile.dataset.acId.startsWith('node:'))
      machineActions(tile, Number(tile.dataset.machineId || tile.dataset.acId));
    add('Close console', 'X', button('close'));
  } else if (boot || reportMachine) {
    const el = boot || reportMachine;
    heading = el.querySelector('.hr-name')?.textContent || el.textContent;
    if (boot) {
      for (const k of ['toggle', 'earlier', 'later', 'undo']) {
        const b = boot.querySelector('[data-boot=' + k + ']');
        add(b?.title || k, k === 'earlier' ? 'ArrowUp' : k === 'later' ? 'ArrowDown' : 'ListRestart', b);
      }
    }
    const reportId = Number(boot?.dataset.vmid || reportMachine?.dataset.detail || reportMachine?.dataset.id);
    if (reportMachine?.dataset.hr === 'inspect')
      add('Open details', 'Info', reportMachine, () => helpers.openMachine(reportId, 'details'));
    else add('Open details', 'Info', reportMachine);
    machineActions(el, reportId);
  } else if (detail) {
    heading = detail.closest('dialog')?.querySelector('h2')?.textContent;
    machineActions(detail, Number(detail.dataset.machineId));
  } else if (service) {
    heading = service.querySelector('.sv-machine strong')?.textContent;
    const toggle = service.querySelector('.sv-summary');
    add(
      toggle?.getAttribute('aria-expanded') === 'true' ? 'Collapse services' : 'Show services',
      'Activity',
      toggle,
    );
    add('Open details', 'Info', service.querySelector('[data-sv="details"]'));
    machineActions(service, Number(service.dataset.vmid));
  } else if (machine) {
    const side = machine.matches('.sideconsole');
    heading =
      machine.dataset.title || machine.querySelector('.name,.sidejump span,.pinlink span')?.textContent;
    if (side) dockActions(machine, machine.dataset.tile);
    const id = Number(machine.dataset.id || machine.dataset.machineId || machine.dataset.tile);
    if (side && helpers.canDuplicateShell?.(machine.dataset.tile)) {
      add(
        'Add terminal',
        'Plus',
        machine,
        () => helpers.duplicateShell(machine.dataset.tile),
        () => helpers.canDuplicateShell(machine.dataset.tile),
      );
    }
    if (side && machine.dataset.tile?.startsWith('node:')) {
      add('Show host shell', 'SquareTerminal', machine.querySelector('[data-action=jumpConsole]'));
      add('Close host shell', 'X', machine.querySelector('[data-action=closeConsole]'));
    } else {
      if (!Number.isSafeInteger(id) || id < 1) return;
      if (side) add('Show console', 'SquareTerminal', machine.querySelector('[data-action=jumpConsole]'));
      else add('Open details', 'Info', machine);
      machineActions(machine, id);
      if (side) add('Close console', 'X', machine.querySelector('[data-action=closeConsole]'));
    }
  } else if (node) {
    heading = node.dataset.node;
    add('Open node', 'Server', node);
    if (helpers.canCreate?.(heading)) {
      add('Create VM…', 'Monitor', node, () => helpers.createMachine(heading, 'qemu'));
      add('Create LXC…', 'Box', node, () => helpers.createMachine(heading, 'lxc'));
    }
    if (helpers.canHostShell?.(heading))
      add('Host Shell', 'SquareTerminal', node, () => helpers.hostShell(node.dataset.node));
    if (helpers.goNode) {
      const links = helpers.canReport?.()
        ? {
            overview: 'Overview',
            storage: 'Storage',
            startup: 'Startup',
            network: 'Network',
            firewall: 'Firewall',
            system: 'Node services',
            updates: 'Updates',
            errors: 'Error logs',
          }
        : {
            overview: 'Overview',
            storage: 'Storage',
            ...(helpers.canHost?.() ? { updates: 'Updates' } : {}),
            ...(helpers.canInspectContainers?.() ? { errors: 'Container errors' } : {}),
          };
      for (const [key, title] of Object.entries(links))
        add(title, 'ChevronRight', node, () => helpers.goNode(node.dataset.node, key));
    }
    if (helpers.isMapped?.(heading) && helpers.connectNode)
      add('Host access…', 'KeyRound', node, () => helpers.connectNode(heading));
    else if (helpers.canReport?.() && helpers.setupNode)
      add('Set up host access…', 'KeyRound', node, () => helpers.setupNode(heading));
    if (helpers.restartNode && helpers.canNode) {
      add(
        'Restart node…',
        'RotateCw',
        node,
        () => helpers.restartNode(heading),
        () => helpers.canNode(heading),
        'power danger',
      );
    }
  } else if (volume) {
    heading = volume.dataset.volume;
    add('Capacity & expansion…', 'HardDrive', volume.querySelector('[data-action=capacity]'));
    const store = Array.from(document.querySelectorAll('#diskMap [data-store]')).find(
      (b) => b.dataset.store === heading,
    );
    add('Browse files', 'FolderOpen', volume.querySelector('[data-action=storageFiles]'));
    add('View volumes', 'Database', store);
    if (helpers.canHost?.() || helpers.canReport?.())
      add('Host folder sizes', 'Folder', volume, helpers.showSpace);
    add('Refresh storage', 'RefreshCw', document.querySelector('header [data-action=refresh]'));
  } else if (metric) {
    heading = metric.firstElementChild.textContent;
    add('Show details', 'ChartArea', metric);
    add('Refresh readings', 'RefreshCw', document.querySelector('header [data-action=refresh]'));
  } else if (sidebar) {
    heading = sidebar.querySelector('span')?.textContent;
    add('Open page', 'ArrowRight', sidebar);
    add('Hide from sidebar', 'EyeOff', sidebar, () => helpers.hidePage(sidebar.dataset.page));
    add('Customize sidebar…', 'Settings', sidebar, helpers.sidebarSettings);
  } else if (copyRow) {
    for (const b of copyRow.querySelectorAll('[data-ix]'))
      add(b.title || b.textContent.trim(), 'ChevronRight', b);
    const text = Array.from(copyRow.cells)
      .map((c) => c.textContent)
      .join('\t');
    heading = copyRow.cells[0]?.textContent;
    add('Copy row', 'Copy', copyRow, async () => {
      try {
        await navigator.clipboard.writeText(text);
        helpers.toast?.('Row copied');
      } catch {
        helpers.toast?.('Clipboard access unavailable');
      }
    });
    add('Refresh', 'RefreshCw', document.querySelector('header [data-action=refresh]'));
  } else if (drive) {
    heading = drive.querySelector('strong,h3')?.textContent || 'Storage';
    for (const button of drive.querySelectorAll('button[data-store]')) {
      const label = button.getAttribute('aria-label') || button.title || button.textContent.trim();
      if (label) add(label, 'HardDrive', button);
      const capacity = Array.from(document.querySelectorAll('[data-volume-id]')).find(
        (b) => b.dataset.volumeId === button.dataset.store,
      );
      if (capacity) add('Capacity · ' + button.dataset.store, 'HardDrive', capacity);
    }
  } else if (storage) {
    heading = storage.querySelector('button')?.title;
    add('File details', 'Info', storage);
    const parent = storage.closest('.uploads');
    add('Upload files…', 'Upload', parent?.querySelector('[data-upload=browse]'));
    add('Refresh files', 'RefreshCw', parent?.querySelector('[data-upload=reload]'));
    add('Delete file…', 'Trash2', storage.querySelector('[data-upload=remove]'), undefined, undefined, 'danger');
  } else if (task) {
    heading = task.querySelector('.taskname')?.firstChild?.textContent;
    add('View task output', 'History', task);
    add('Refresh tasks', 'RefreshCw', document.querySelector('header [data-action=refresh]'));
  } else if (account) {
    heading = account.querySelector('strong')?.textContent;
    add('Open profile', 'UserRound', account);
    add('Access & roles', 'ShieldCheck', account.closest('.mg-person')?.querySelector('[data-mg-access]'));
    add(
      'Change password…',
      'LockKeyhole',
      account.closest('.mg-person')?.querySelector('[data-mg-password]'),
    );
    add('Add user…', 'Plus', account.closest('.mg-accounts')?.querySelector('[data-mg=add]'));
    add('Switch account…', 'LogIn', account.closest('.mg-accounts')?.querySelector('[data-mg=switch]'));
  }
  return rows.length ? { rows, heading, explain: !!list, toast: helpers.toast } : null;
}

function showMenu({ rows, heading, explain = false, toast }, x, y) {
  const menu = document.createElement('dialog');
  menu.className = 'atlas-context';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', heading || 'Actions');
  if (heading) {
    const title = document.createElement('div');
    title.textContent = heading;
    title.setAttribute('aria-hidden', 'true');
    menu.append(title);
  }
  const close = () => {
    if (current !== close) return;
    current = null;
    window.removeEventListener('resize', close);
    window.removeEventListener('blur', close);
    dismissDialog(menu);
  };
  const buttons = rows.map(({ symbol, label, active, run, tone, side, reason, power }) => {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = tone;
    item.setAttribute('role', 'menuitem');
    item.tabIndex = -1;
    item.innerHTML = icon(symbol, 16);
    item.append(document.createTextNode(label));
    if (power) item.dataset.power = power;
    if (reason) {
      item.setAttribute('aria-disabled', 'true');
      item.setAttribute('aria-description', reason);
      item.title = reason;
      if (explain) {
        const detail = document.createElement('small');
        detail.textContent = reason;
        item.append(detail);
      }
    }
    if (side) {
      item.dataset.action = 'pinConsole';
      item.dataset.side = side;
    }
    item.onclick = (ev) => {
      if (reason) return;
      if (side) ev.stopPropagation();
      close();
      if (active()) run();
      else if (explain) toast?.('File actions changed. Check the folder and select the item again.');
    };
    menu.append(item);
    return item;
  });
  menu.onkeydown = (e) => {
    const index = buttons.indexOf(document.activeElement);
    const n = buttons.length;
    const next = { ArrowDown: (index + 1) % n, ArrowUp: (index + n - 1) % n, Home: 0, End: n - 1 }[e.key];
    if (e.key === 'Escape' || e.key === 'Tab') {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (Number.isInteger(next)) {
      e.preventDefault();
      buttons[next].focus();
    }
  };
  menu.onpointerdown = (e) => {
    if (e.target !== menu) return;
    const b = menu.getBoundingClientRect();
    if (e.clientX < b.left || e.clientX > b.right || e.clientY < b.top || e.clientY > b.bottom) close();
  };
  menu.oncancel = menu.onclose = close;
  current = close;
  document.body.append(menu);
  menu.showModal();
  const vp = window.visualViewport;
  const width = vp?.width || window.innerWidth,
    height = vp?.height || window.innerHeight;
  menu.style.left = (vp?.offsetLeft || 0) + Math.max(6, Math.min(x, width - menu.offsetWidth - 6)) + 'px';
  menu.style.top = (vp?.offsetTop || 0) + Math.max(6, Math.min(y, height - menu.offsetHeight - 6)) + 'px';
  window.addEventListener('resize', close);
  window.addEventListener('blur', close);
  buttons[0].focus({ preventScroll: true });
}

export function installContext(helpers = {}) {
  if (installed || !document.createElement('dialog').showModal) return;
  installed = true;
  function open(e) {
    const t = e.target;
    const terminal = t.closest?.('.ac-tile.ac-native .ac-screen');
    if (
      e.defaultPrevented ||
      !t.closest ||
      (!terminal && t.closest('input,textarea,select,option,[contenteditable],a,canvas')) ||
      t.closest('.ac-tile:not(.ac-native) .ac-output') ||
      (document.querySelector('dialog[open]') &&
        !t.closest('dialog[open] .op-line[data-id],dialog[open] #detail[data-machine-id]'))
    )
      return;
    const selection = window.getSelection();
    if (
      !terminal &&
      selection &&
      !selection.isCollapsed &&
      (t.contains(selection.anchorNode) ||
        t.contains(selection.focusNode) ||
        t.closest('.ac-output')?.contains(selection.anchorNode))
    )
      return;
    const details = commands(t, helpers);
    if (!details) return;
    e.preventDefault();
    e.stopPropagation();
    terminal?.querySelector('.ac-output textarea')?.focus({ preventScroll: true });
    const rect = t.getBoundingClientRect();
    showMenu(details, e.clientX || rect.left + 6, e.clientY || rect.bottom);
  }
  // Firefox's xterm handler selects a word and relocates a hidden textarea
  // on mousedown, before contextmenu. Preserve the user's existing selection.
  document.addEventListener(
    'mousedown',
    (e) => {
      if (e.button === 2 && !e.shiftKey && e.target.closest?.('.ac-tile.ac-native .ac-screen'))
        e.stopPropagation();
    },
    true,
  );
  document.addEventListener(
    'contextmenu',
    (e) => {
      if (!e.shiftKey) open(e);
    },
    true,
  );
  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) open(e);
    },
    true,
  );
}
