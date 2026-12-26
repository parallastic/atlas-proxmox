import { icon } from './icons.js';

let current, installed;

export function dismissContext() {
  current?.();
}

// Only offer commands available on the current surface. Check the source
// again when clicked, since a refresh may replace a row under an open menu.
function available(el) {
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
  return !bar || window.getComputedStyle(bar).opacity !== '0';
}

function commands(target, helpers) {
  const rows = [];
  let heading = '';
  const add = (label, symbol, element, run = () => element.click(), allowed = () => true, tone = '') => {
    const active = () => available(element) && allowed();
    if (active()) rows.push({ label, symbol, active, run, tone });
  };
  const machineActions = (source, id) => {
    if (!Number.isSafeInteger(id) || id < 1 || !helpers.openMachine || !helpers.canMachine) return;
    const action = (key, label, symbol, tone) =>
      add(
        label,
        symbol,
        source,
        () => helpers.openMachine(id, key),
        () => helpers.canMachine(id, key),
        tone,
      );
    if (source.matches('.sideconsole,.ac-tile')) action('details', 'Open details', 'Info');
    else action('console', 'Open console', 'SquareTerminal');
    if (!source.matches('.ac-tile')) action('files', 'Open files', 'FolderOpen');
    action('errors', 'Error logs', 'TriangleAlert');
    if (!source.matches('.sv-item')) action('services', 'Services', 'Activity');
    action('edit', 'Edit settings', 'Settings');
    action('start', 'Start…', 'Play', 'power');
    action('reboot', 'Restart…', 'RotateCw', 'power');
    action('shutdown', 'Shut down…', 'Power', 'power');
    action('reset', 'Hard reset…', 'Zap', 'power danger');
  };
  const node = target.closest('[data-action=node][data-node]');
  const drive = target.closest('.st-drive');
  const machine = target.closest('tr[data-action="guest"], .pinlink[data-id], .sideconsole');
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
      const group = toolbar || (checked?.checked && list.querySelectorAll('[data-pick]:checked').length > 1);
      if (group) {
        heading = list.querySelector('[data-part=exSelection] strong')?.textContent;
        add('Download ZIP', 'Download', file('take'));
        add('Cut selected', 'Scissors', file('cut'));
        add('Copy selected', 'Copy', file('duplicate'));
        add('Copy to another machine', 'Copy', list.querySelector('[data-part=exSelection] [data-f=transfer]'));
        add('Clear selection', 'X', file('deselect'));
        add('Delete selected…', 'Trash2', file('deleteSelected'), undefined, undefined, 'danger');
      } else {
        add(row.hasAttribute('data-folder') ? 'Open folder' : 'Open file', 'FolderOpen', control('open'));
        add('Download', 'Download', control('get'));
        add('Copy to…', 'Copy', control('copy'));
        add('Copy to another machine', 'Copy', control('transfer'));
        add('Rename or move…', 'FolderInput', control('move'));
        add(checked?.checked ? 'Deselect' : 'Select', 'Check', checked);
        add('Delete file…', 'Trash2', control('delete'), undefined, undefined, 'danger');
      }
    } else if (target.closest('.ex-main,.ex-body,.ex-foot,.ex-actions,.ex-path')) {
      heading = 'This folder';
      add('Paste here', 'ClipboardPaste', file('paste'));
      add('Paste files from clipboard', 'ClipboardPaste', file('clipboard'));
      add('Clear clipboard', 'X', file('release'));
      add('Upload files…', 'Upload', file('upload'));
      add('New folder', 'FolderPlus', file('mkdir'));
      add('New file', 'FilePlus', file('new'));
      add('Refresh', 'RefreshCw', file('reload'));
      add('Edit path', 'FolderOpen', file('address'));
      add('Copy folder path', 'Copy', file('copyPath'));
      if (list.classList.contains('ex-tiles')) add('Details view', 'List', file('listview'));
      else add('Icon view', 'Grid2x2', file('gridview'));
    }
  } else if (tile) {
    heading = tile.querySelector('h2')?.textContent;
    const button = (name) => tile.querySelector('[data-desk="' + name + '"]');
    add('Open files', 'FolderOpen', button('files'));
    add('Find in terminal', 'Search', button('find'));
    add('Copy', 'Copy', button('copy'));
    add('Paste…', 'ClipboardPaste', button('paste'));
    add('Console settings', 'SlidersHorizontal', button('options'));
    add(button('focus')?.getAttribute('aria-label') || 'Focus console', 'Monitor', button('focus'));
    add(button('full')?.getAttribute('aria-label') || 'Full screen', 'Scan', button('full'));
    machineActions(tile, Number(tile.dataset.acId));
    add('Close console', 'X', button('close'));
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
    heading = machine.querySelector('.name,.sidejump span,.pinlink span')?.textContent;
    const id = Number(machine.dataset.id || machine.dataset.tile);
    if (!Number.isSafeInteger(id) || id < 1) return;
    if (side) add('Show console', 'SquareTerminal', machine.querySelector('[data-action=jumpConsole]'));
    else add('Open details', 'Info', machine);
    machineActions(machine, id);
    if (side) add('Close console', 'X', machine.querySelector('[data-action=closeConsole]'));
  } else if (node) {
    heading = node.dataset.node;
    add('Open node', 'Server', node);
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
  } else if (drive) {
    heading = drive.querySelector('strong,h3')?.textContent || 'Storage';
    for (const button of drive.querySelectorAll('button[data-store]')) {
      const label = button.getAttribute('aria-label') || button.title || button.textContent.trim();
      if (label) add(label, 'HardDrive', button);
    }
  } else if (storage) {
    heading = storage.querySelector('button')?.title;
    add('File details', 'Info', storage);
    const parent = storage.closest('.uploads');
    add('Upload files…', 'Upload', parent?.querySelector('[data-upload=browse]'));
    add('Refresh files', 'RefreshCw', parent?.querySelector('[data-upload=reload]'));
  } else if (task) {
    heading = task.querySelector('.taskname')?.firstChild?.textContent;
    add('View task output', 'History', task);
    add('Refresh tasks', 'RefreshCw', document.querySelector('header [data-action=refresh]'));
  } else if (account) {
    heading = account.querySelector('strong')?.textContent;
    add('Open profile', 'UserRound', account);
    add('Switch account…', 'LogIn', account.closest('.mg-accounts')?.querySelector('[data-mg=switch]'));
  }
  return rows.length ? { rows, heading } : null;
}

function showMenu({ rows, heading }, x, y) {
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
    if (menu.open) menu.close();
    menu.remove();
  };
  const buttons = rows.map(({ symbol, label, active, run, tone }) => {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = tone;
    item.setAttribute('role', 'menuitem');
    item.tabIndex = -1;
    item.innerHTML = icon(symbol, 16);
    item.append(document.createTextNode(label));
    item.onclick = () => {
      close();
      if (active()) run();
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
    if (
      e.defaultPrevented ||
      !t.closest ||
      t.closest('input,textarea,select,option,[contenteditable],a,dialog,canvas') ||
      t.closest('.ac-output')?.querySelector('.xterm-selection > *') ||
      document.querySelector('dialog[open]')
    )
      return;
    const selection = window.getSelection();
    if (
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
    const rect = t.getBoundingClientRect();
    showMenu(details, e.clientX || rect.left + 6, e.clientY || rect.bottom);
  }
  // Before xterm selects the word under a right click. Existing selections
  // and Shift+right-click still reach its normal clipboard handlers.
  document.addEventListener(
    'contextmenu',
    (e) => {
      if (!e.shiftKey) open(e);
    },
    true,
  );
  document.addEventListener('keydown', (e) => {
    if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) open(e);
  });
}
