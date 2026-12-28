import { droppedItems } from './local-folders.js';
import { pageHelp, disabledAttrs, setDisabled } from './page-help.js';
import { capturePanes } from './motion.js';
import { ask } from './dialogs.js';
import { canReadErrors } from './access.js';
import {
  getPrefs,
  displaySettings,
  configure,
  releaseTerminal,
  watchPointer,
  focusConsole,
  openTerminal,
  displayPrefs,
} from './console-tools.js';
// Only tiles own noVNC clients. Refreshing the rest of the dashboard must not
// replace their canvases, request new tickets or move keyboard focus.
export function createWorkspace({
  i,
  esc,
  request,
  toast,
  guests,
  nodes = () => [],
  currentNode = () => '',
  machinePowerButton = () => '',
  config,
  user,
  openFiles,
  openErrors,
  connectNode,
  isNodeConnected,
  getDock = () => null,
  restoreDock = () => {},
  returnToConsole = () => {},
  metricsInterval = () => 5000,
  canClosePanel = () => true,
  consoleChanged = () => {},
  consoleSelected = () => {},
}) {
  const errorsAllowed = (g) => g.type !== 'node' && canReadErrors({ user, config }, g);
  const limit = 12,
    tiles = new Map();
  let desk, grid, picker, focus, chooser, choices, hooks, monitor, readingPending, drag;
  let docked = null,
    gridScroll = 0;
  const prefs = getPrefs();
  const actions = configure({ prefs, toast, esc, tiles, reconnect: connect });
  const nodeKey = (id) => /^node:[a-zA-Z0-9][a-zA-Z0-9-]{0,62}$/.test(id);
  // Keep a machine's original ID for its first console. Numbered keys identify
  // separate shells, never Proxmox resources or API request targets.
  const panelKey = (id) => (/^\d+$/.test(id) ? Number(id) : String(id));
  const machineKey = (id) => String(id).split('#')[0];
  // Main is a UI role, independent of the immutable ID, PTY and associated
  // files. A promoted shell must never reconnect or inherit another session.
  const primaryFor = (vmid) =>
    [...tiles.values()].find((t) => t.primary && String(t.g.vmid) === String(vmid));
  const validKey = (id) => {
    const base = machineKey(id);
    return (
      (nodeKey(base) || /^\d+$/.test(base)) &&
      (base === id || /^#([2-9]|1[0-3])$/.test(id.slice(base.length)))
    );
  };
  // Proxmox attaches repeat LXC termproxy requests to the same dtach session.
  // Numbered tiles must use their own host PTY, including restored layouts.
  const canDuplicate = (g) => g.type === 'node' || canUseHostPty(g);
  const protectedLogin = (g) => !!config().protectedIds?.includes(Number(g.vmid));
  const ptyLabel = (g) => protectedLogin(g) ? 'Independent container login' : 'Independent root shell via host';
  function canUseHostPty(g) {
    return (
      g.type === 'lxc' &&
      config().independentShellEnabled &&
      config().configuredNodes?.includes(g.node)
    );
  }
  const newTerminalLabel = (g) =>
    g.type === 'qemu'
      ? 'Add terminal · choose a host or container'
      : canUseHostPty(g)
        ? 'Add terminal · ' + ptyLabel(g) + ' · ' + g.node
        : g.type === 'node' ? 'Add terminal · ' + name(g) : 'Add terminal · choose another machine';
  const titleFor = (t) => name(t.g) + (t.shell ? ' #' + t.shell : '');
  const panelTarget = (t) => (t.shell ? { ...t.g, consoleId: t.id } : t.g);
  const hostRows = () =>
    config().nodeShellEnabled === false
      ? []
      : nodes()
          .filter((n) => n.status === 'online' && nodeKey('node:' + n.node))
          .map((n) => ({ ...n, vmid: 'node:' + n.node, status: 'running', name: n.node }));
  const name = (g) =>
    g.type === 'node' ? 'Host Shell · ' + g.node : g.name || (g.type === 'qemu' ? 'VM ' : 'LXC ') + g.vmid;
  const kind = (g) => (g.type === 'qemu' ? 'VM' : 'LXC');
  const enabled = () => config().consoleEnabled !== false;
  const locked = (g) => (config().consoleBlockedIds || []).some((id) => Number(id) === Number(g.vmid));
  const available = (g) =>
    g &&
    ['qemu', 'lxc', 'node'].includes(g.type) &&
    !g.template &&
    g.status === 'running' &&
    enabled() &&
    !locked(g);
  function find(id) {
    const base = machineKey(id);
    const g = (nodeKey(base) ? hostRows() : guests()).find((g) => String(g.vmid) === base);
    if (g && (String(id) === base || canDuplicate(g))) return g;
  }
  const label = (g) =>
    g.type === 'node' ? 'Proxmox VE · Linux terminal' : `${kind(g)} ${g.vmid} · ${g.node}`;
  const button = (action, html, title, cls = 'ib') =>
    `<button type="button" class="${cls}" data-desk="${action}" aria-label="${esc(title)}" title="${esc(title)}">${html}</button>`;
  const addButton = () =>
    button('add', '<span aria-hidden="true">+</span> Add console', 'Add console', 'primary ac-add');
  const tileButton = (t, action) => t.el.querySelector('[data-desk="' + action + '"]');
  const slots = () => tiles.size + [...tiles.values()].filter((t) => t.panel).length;
  const full = () => toast('All 12 slots are full. Close a console or panel to make room.');

  function mount(el) {
    destroy();
    desk = el;
    hooks = new AbortController();
    desk.innerHTML = `<div class="title"><div><div class="page-label"><h1>Consoles</h1>${pageHelp('consoles')}</div>
      <div class="sub"><span class="ac-count"></span></div>
      </div><div class="ac-actions">${button('restore', i('ListRestart', 16) + 'Restore layout', 'Restore saved layout', 'thin')}${button('save', i('Pin', 16) + 'Save layout', 'Save layout', 'thin')}${button('grid', i('LayoutDashboard', 16) + ' All consoles', 'Show all consoles', 'thin')}${button('wall', i('Scan', 16) + 'Full grid', 'Fill page with consoles', 'thin ac-wall')}${addButton()}</div></div>
      <section class="card ac-empty">
        <div class="ac-illustration" aria-hidden="true">${i('SquareTerminal', 38)}${i('Monitor', 38)}</div>
        <h2></h2><p></p>${addButton()}
      </section>
      <div class="ac-grid" aria-label="Open consoles"></div>
      <dialog class="ac-picker" aria-labelledby="ac-title"><div class="modalhead">
        <h2 id="ac-title">Add console</h2>${button('dismiss', i('X'), 'Close console picker')}</div>
        <div class="modalbody"><label class="filter finder">${i('Search', 17)}<input type="search" placeholder="Find a host, container or VM" aria-label="Find a host, container or VM" autocomplete="off"></label>
        <div class="select ac-scope" hidden><select id="consoleNode" aria-label="Filter consoles by node"></select>${i('ChevronDown', 14)}</div>
        <div class="ac-hosts"></div><div class="ac-choices"></div><p class="ac-note"></p></div></dialog>`;
    grid = desk.querySelector('.ac-grid');
    picker = desk.querySelector('.ac-picker');
    chooser = picker.querySelector('input');
    choices = picker.querySelector('.ac-choices');
    grid.addEventListener('focusin', () => consoleChanged(), { signal: hooks.signal });
    const options = { signal: hooks.signal };
    grid.addEventListener('pointerdown', startDrag, options);
    grid.addEventListener('pointermove', moveDrag, options);
    grid.addEventListener('pointerup', endDrag, options);
    grid.addEventListener('lostpointercapture', endDrag, options);
    grid.addEventListener('pointercancel', endDrag, options);
    grid.addEventListener('keydown', moveByKey, options);
    window.addEventListener('blur', cancelDrag, options);
    grid.addEventListener(
      'focusout',
      () =>
        queueMicrotask(() => {
          if (desk) consoleChanged();
        }),
      { signal: hooks.signal },
    );
    chooser.oninput = renderChoices;
    picker.querySelector('#consoleNode').onchange = renderChoices;
    chooser.onkeydown = (e) => {
      if (e.key === 'Enter') {
        const match = choices.querySelector('button:not(:disabled)');
        if (match) match.click();
        else if (chooser.value.trim()) picker.querySelector('.ac-hosts button:not(:disabled)')?.click();
      }
    };
    desk.addEventListener('click', click, { signal: hooks.signal });
    desk.addEventListener(
      'keydown',
      (e) => {
        // Let noVNC handle guest keystrokes. Don't let them reach Atlas shortcuts.
        if (e.target.closest('.ac-output,dialog')) e.stopPropagation();
      },
      { signal: hooks.signal },
    );
    document.addEventListener(
      'keydown',
      (e) => {
        if (drag && e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          cancelDrag();
          return;
        }
        if (
          e.key !== 'Escape' ||
          !desk.classList.contains('wall-mode') ||
          document.fullscreenElement ||
          document.querySelector('dialog[open]') ||
          // Shells, editors and VM desktops own Escape while they have focus.
          e.target.closest('.ac-output,.ac-find,.ac-companion,.ac-command')
        )
          return;
        e.preventDefault();
        e.stopPropagation();
        setWall(false);
      },
      { signal: hooks.signal, capture: true },
    );
    navigator.connection?.addEventListener?.('change', actions.apply, { signal: hooks.signal });
    document.addEventListener('fullscreenchange', updateFullscreen, { signal: hooks.signal });
    document.addEventListener('visibilitychange', syncMonitor, { signal: hooks.signal });
    refresh();
  }

  function identify(t) {
    const meta = t.el.querySelector('.ac-meta');
    meta.querySelector('h2').textContent = titleFor(t);
    t.target.setAttribute('aria-label', 'Switch console · ' + titleFor(t));
    const mode = t.hostPty ? ptyLabel(t.g) : t.native ? 'Proxmox terminal' : 'Display';
    meta.title = titleFor(t) + ' · ' + label(t.g) + ' · ' + mode;
  }

  const switchLabel = (g, shell = '') =>
    g.type === 'node' ? g.node + shell + ' · Host' : name(g) + shell + ' · ' + label(g);
  const switchKind = g => g.type === 'node' ? 'Host' : kind(g) + ' ' + g.vmid;

  function switchOptions(open) {
    const active = new Set(open.map(t => String(t.g.vmid)));
    const group = (title, items) => items.length ? `<optgroup label="${title}">${items.join('')}</optgroup>` : '';
    const option = (g, id, reason = '', shell = '') => {
      const text = switchLabel(g, shell) + (reason ? ' · ' + reason : '');
      const primary = (g.type === 'node' ? g.node : name(g)) + shell;
      const detail = [g.type === 'node' ? '' : g.node, reason].filter(Boolean).join(' · ');
      return `<option value="${esc(id)}" data-kind="${esc(switchKind(g))}" data-name="${esc(primary)}" data-detail="${esc(detail)}"${reason ? ' disabled' : ''}>${esc(text)}</option>`;
    };
    const running = open.map(t => option(t.g, t.id, t.parked ? 'Offline' : '', t.shell ? ' #' + t.shell : ''));
    const hosts = [], containers = [], vms = [];
    for (const n of nodes()) {
      const id = 'node:' + n.node;
      if (nodeKey(id) && !active.has(id))
        hosts.push(option({ ...n, type: 'node' }, id, !enabled() || config().nodeShellEnabled === false
          ? 'Host shell disabled' : n.status !== 'online' ? 'Offline' : ''));
    }
    for (const g of guests()) {
      const id = String(g.vmid);
      if (active.has(id) || !['lxc', 'qemu'].includes(g.type)) continue;
      const reason = !enabled() ? 'Consoles disabled' : locked(g) ? 'Restricted' :
        g.template ? 'Template' : g.status !== 'running' ? 'Not running' : '';
      (g.type === 'lxc' ? containers : vms).push(option(g, id, reason));
    }
    return group('Open consoles', running) + group('Proxmox hosts', hosts) +
      group('Containers', containers) + group('Virtual machines', vms);
  }

  // Swap the positions of two live consoles without changing either PTY.
  // A new target instead takes the outgoing slot with entirely fresh state.
  function exchange(source, target, replace) {
    const order = [...tiles.values()].map(t => t === source ? target : t === target ? source : t);
    const pinned = getDock();
    if (focus === source) focus = target;
    if (replace) remove(source);
    tiles.clear();
    for (const t of order) tiles.set(t.id, t);
    if (pinned?.ids.includes(source.id)) {
      const ids = pinned.ids.map(id => id === source.id ? target.id : id === target.id ? source.id : id);
      restoreDock(ids, pinned.side);
    }
  }

  async function switchConsole(t) {
    const option = t.target.selectedOptions[0];
    t.target.value = t.id;
    if (!option || option.disabled || option.value === t.id || tiles.get(t.id) !== t) return;
    const id = option.value;
    const existing = tiles.get(id);
    if (existing) {
      const settle = capturePanes(grid);
      if (document.fullscreenElement === t.el) document.exitFullscreen();
      exchange(t, existing, false);
      layout();
      t.target.blur();
      focusConsole(existing);
      settle?.();
    } else {
      const canLeave = () => {
        if (t.editor?.input?.value) {
          toast('Send or discard your command draft before switching consoles.');
          return false;
        }
        return canClosePanel(panelKey(t.id));
      };
      if (!canLeave()) return;
      const state = t.el.dataset.state;
      const idle = state === 'Connected' && t.atPrompt?.();
      if (!idle && (t.panel || state === 'Connected' || state === 'Connecting')) {
        const message = `Disconnect ${titleFor(t)} and open ${option.label} in its place?` +
          (t.native && state === 'Connected' ? ' Running commands may stop.' : '') +
          (t.panel ? ' Its companion panel will also close.' : '');
        if (!await ask(message, { title: 'Switch console?', confirmLabel: 'Switch console' })) return;
        if (tiles.get(t.id) !== t || !canLeave()) return;
      }
      const next = find(id);
      if (!available(next) || primaryFor(id) || switchLabel(next) !== option.textContent)
        return toast('That machine changed or is already open. Choose a console again.');
      add(next, { replace: t });
    }
    consoleSelected(panelKey(id));
  }

  // Only update text and meter widths. Never touch a terminal or its focus.
  function reading(element, fraction) {
    const valid = Number.isFinite(fraction) && fraction >= 0;
    const percent = valid ? Math.min(100, Math.round(fraction * 100)) : 0;
    const text = !valid ? '—' : !percent && fraction > 0 ? '<1%' : percent + '%';
    if (element.textContent === text) return;
    element.textContent = text;
    element.style.setProperty('--usage', percent + '%');
  }

  function updateUsage(t, g) {
    if (!g || g.node !== t.g.node || g.type !== t.g.type || g.status !== 'running') g = null;
    const badge = t.cpu?.closest('.ac-usage');
    const source = !g ? 'Waiting for CPU and RAM' : g.live ? 'Live CPU and RAM' : 'Proxmox sample · readings may repeat';
    if (badge && badge.title !== source) badge.title = source;
    reading(t.cpu, g?.cpu);
    reading(
      t.ram,
      Number.isFinite(g?.mem) && Number.isFinite(g.maxmem) && g.maxmem > 0 ? g.mem / g.maxmem : null,
    );
  }

  const visible = () =>
    desk?.isConnected &&
    !desk.hidden &&
    !document.hidden &&
    tiles.size &&
    (!docked || docked.some((key) => tiles.has(key))) &&
    user();
  function stopMonitor() {
    if (!monitor) return;
    clearInterval(monitor.timer);
    monitor = null;
    for (const t of tiles.values()) updateUsage(t);
  }

  function syncMonitor() {
    if (!visible()) return stopMonitor();
    const pollMs = metricsInterval();
    if (monitor?.period === pollMs) return;
    if (monitor) stopMonitor();
    const run = (monitor = { account: user(), period: pollMs });
    // A single cluster snapshot feeds every open tile, including layouts
    // restored together. Discard late responses from an old page or account.
    async function poll() {
      if (monitor !== run) return;
      if (!visible() || user() !== run.account) return stopMonitor();
      if (readingPending) {
        if (Date.now() - run.started >= pollMs) {
          run.data = null;
          for (const t of tiles.values()) updateUsage(t);
        }
        return;
      }
      readingPending = true;
      run.started = Date.now();
      let data;
      try {
        data = await request(
          Array.from(tiles.values()).some((t) => t.g.type === 'node')
            ? '/api/workspace-metrics'
            : '/api/metrics',
        );
      } catch {
        // No estimate is better than showing a previous reading as current.
      } finally {
        readingPending = false;
      }
      if (monitor !== run) return;
      if (!visible() || user() !== run.account) return stopMonitor();
      const fresh = Array.isArray(data) && Date.now() - run.started < 2 * pollMs;
      run.data = fresh
        ? new Map(
            data
              .filter((g) => g?.vmid || g?.type === 'node')
              .map((g) =>
                g.type === 'node'
                  ? ['node:' + g.node, { ...g, status: g.status === 'online' ? 'running' : g.status }]
                  : [String(g.vmid), g],
              ),
          )
        : null;
      for (const t of tiles.values()) updateUsage(t, run.data?.get(String(t.g.vmid)));
    }
    run.timer = setInterval(poll, pollMs);
    poll();
  }

  function renderChoices() {
    const q = chooser.value.trim().toLowerCase();
    const select = picker.querySelector('#consoleNode');
    const names = [...new Set(nodes().map((n) => n.node))].sort();
    const markup = '<option value="">All nodes</option>' +
      names.map((name) => `<option value="${esc(name)}">${esc(name)}</option>`).join('');
    if (!picker.open || select._html !== markup) {
      const selected = picker.open ? select.value : currentNode();
      select.innerHTML = markup;
      select._html = markup;
      select.value = names.length > 1 && names.includes(selected) ? selected : '';
      select.parentElement.hidden = names.length < 2;
    }
    const inScope = (g) => !select.value || select.value === g.node;
    const hosts = picker.querySelector('.ac-hosts');
    const htmlHosts = hostRows()
      .filter(inScope)
      .filter((g) => (name(g) + ' ' + label(g)).toLowerCase().includes(q))
      .map((g) => {
        const exists = !!primaryFor(g.vmid);
        return `<button type="button" data-desk="choose" data-ac-id="${esc(g.vmid)}" aria-label="${exists ? 'New shell' : 'Host Shell'} · ${esc(g.node)}">
      <span class="type node">${i('SquareTerminal', 17)}</span><span>Host Shell<small>${esc(g.node)} · Proxmox VE</small></span>${exists ? '<small class="ac-again">+ New shell</small>' : i('ChevronRight', 16)}</button>`;
      })
      .join('');
    if (hosts.source !== htmlHosts) {
      hosts.innerHTML = htmlHosts;
      hosts.source = htmlHosts;
    }
    hosts.hidden = !htmlHosts;
    const rows = guests()
      .filter(inScope)
      .filter((g) => ['qemu', 'lxc'].includes(g.type) && !g.template && g.status === 'running')
      .sort((a, b) => a.vmid - b.vmid)
      .filter((g) => (name(g) + ' ' + label(g)).toLowerCase().includes(q));
    const html =
      rows
        .map((g) => {
          const exists = !!primaryFor(g.vmid);
          const reason = locked(g) ? 'Atlas restricts console access to this machine.'
            : !exists || canDuplicate(g) ? ''
            : g.type === 'qemu' ? 'This VM display is already open. Select its existing console.'
            : !config().independentShellEnabled ? 'An extra LXC shell is unavailable for this sign-in. Select the existing console.'
            : 'Extra LXC shells require host access configured for ' + g.node + '.';
          return `<button type="button" data-desk="choose" data-ac-id="${esc(g.vmid)}" ${disabledAttrs(reason, esc)}>
        <span class="type ${g.type}">${i(g.type === 'node' ? 'Server' : g.type === 'qemu' ? 'Monitor' : 'Box', 16)}</span>
        <span>${esc(name(g))}<small>${esc(label(g))}${exists && !reason ? ' · ' + ptyLabel(g) : ''}</small></span>
        ${reason ? `<small>${locked(g) ? 'Restricted' : 'Open'}</small>` : exists ? '<small class="ac-again">+ New shell</small>' : i('ChevronRight', 16)}</button>`;
        })
        .join('') || (htmlHosts ? '' : '<div class="empty">No online hosts or running machines match</div>');
    // Updating a modal on each poll would interrupt keyboard navigation.
    if (choices.source !== html) {
      const selected = document.activeElement?.dataset.acId;
      choices.innerHTML = html;
      choices.source = html;
      if (selected)
        Array.from(choices.children)
          .find((b) => b.dataset.acId === selected)
          ?.focus();
    }
    picker.querySelector('.ac-note').textContent = 'Your Proxmox permissions determine which consoles you can open.';
  }

  function refresh() {
    if (!desk) return;
    for (const [id, t] of tiles) {
      const next = find(id);
      if (
        !available(next) ||
        next.node !== t.g.node ||
        next.type !== t.g.type ||
        (t.hostPty && !canUseHostPty(next))
      ) {
        if (!canClosePanel(panelKey(id), true)) {
          if (!t.parked) {
            disconnect(t);
            t.parked = true;
            state(
              t,
              'Offline',
              'Console unavailable. Save your edits or download your draft before closing.',
            );
            tileButton(t, 'retry').disabled = true;
          }
          continue;
        }
        remove(t);
        toast(`Closed ${titleFor(t)}. It moved, stopped or became unavailable.`);
      } else if (t.parked) {
        t.parked = false;
        t.g = next;
        state(t, 'Offline', 'The machine is back online. You can reconnect now.');
      } else if (name(t.g) !== name(next)) {
        t.g = next;
        identify(t);
      }
    }
    if (picker.open) renderChoices();
    layout();
  }

  let tabLayout;
  const layoutKey = () => 'atlas.layout.' + user();
  function savedLayout() {
    try {
      const ids =
        config().persistWorkspace === false
          ? tabLayout || []
          : JSON.parse(localStorage.getItem(layoutKey()) || '[]');
      if (!Array.isArray(ids)) return [];
      // Older layouts contain just the machine IDs.
      const saved = new Map();
      let used = 0;
      for (const entry of ids.slice(0, limit)) {
        const id = String(entry?.vmid ?? entry);
        if (!validKey(id) || saved.has(id)) continue;
        const panel = ['files', 'errors'].includes(entry?.panel) ? entry.panel : null;
        used += panel ? 2 : 1;
        if (used > limit) break;
        const dock = ['left', 'right'].includes(entry?.dock) ? entry.dock : null;
        const order = entry?.dockOrder === 1 ? 1 : 0;
        const companion = panel && ['left', 'right'].includes(entry?.panelDock) ? entry.panelDock : null;
        const standalone = ['left', 'right'].includes(entry?.filesDock) ? entry.filesDock : null;
        saved.set(id, {
          id,
          panel,
          dock,
          order,
          companion,
          companionOrder: entry?.panelOrder === 1 ? 1 : 0,
          standalone,
          filesOrder: entry?.filesOrder === 1 ? 1 : 0,
          primary: entry?.primary === true,
        });
      }
      return [...saved.values()];
    } catch {
      return [];
    }
  }
  // The same grid and clients stay mounted across pages. Docking is a
  // presentation override, never a destructive change to the saved focus.
  function dockView(ids) {
    if (!desk) return false;
    const next = ids?.length ? ids : null;
    if (
      (!next && !docked) ||
      (next && docked && next.length === docked.length && next.every((key, n) => docked[n] === key))
    )
      return true;
    cancelDrag();
    if (!docked) gridScroll = grid.scrollTop;
    docked = next;
    layout(false);
    grid.scrollTop = next ? 0 : gridScroll;
    for (const tile of tiles.values()) if (!tile.el.hidden) tile.resize?.();
    return true;
  }
  function layout(notify = true) {
    const count = tiles.size;
    const used = slots();
    desk.querySelector('[data-desk="restore"]').hidden = !!count || !savedLayout().length || !enabled();
    desk.querySelector('[data-desk="save"]').hidden = !count;
    if (count < 2) focus = null;
    desk.querySelector('[data-desk="wall"]').hidden = !count;
    if (!count) setWall(false);
    grid.hidden = !count && !docked;
    const empty = desk.querySelector('.ac-empty');
    empty.hidden = !!docked || count !== 0;
    empty.querySelector('h2').textContent = enabled() ? 'Open your first console' : 'Consoles are disabled';
    empty.querySelector('p').textContent = !enabled()
      ? 'Ask your Atlas administrator to enable consoles.'
      : 'Open up to 12 consoles. Hover to type, drag a title bar to swap panes, or drop files to upload.';
    desk.querySelector('.ac-count').textContent = used + ' of ' + limit + ' slots';
    desk.querySelector('[data-desk="grid"]').hidden = !focus;
    desk.querySelectorAll('[data-desk="add"]').forEach((b) => {
      b.hidden = !enabled() || used >= limit || (!count && !empty.contains(b));
    });
    const visibleTile = docked || focus;
    grid.dataset.size = String(docked ? docked.length : focus ? (focus.panel ? 2 : 1) : used);
    grid.classList.toggle('ac-paired', !docked && (focus ? !!focus.panel : used > count));
    // Preserve terminal nodes and focus. CSS order places each companion
    // immediately beside its console, even if it opened after other rows.
    const ordered = [...tiles.values()];
    const options = count && switchOptions(ordered);
    let half = false;
    for (const [index, t] of ordered.entries()) {
      if (options !== t.options) {
        t.options = options;
        t.target.innerHTML = options;
        t.target.value = t.id;
      }
      t.el.hidden = docked ? !docked.includes(t.id) : !!focus && focus !== t;
      t.el.style.order = String(docked ? docked.indexOf(t.id) : index * 2);
      const next = visibleTile ? null : ordered[index + 1];
      t.el.classList.toggle('ac-wide', !t.panel && !half && (!next || !!next.panel));
      if (!t.el.hidden) half = !t.panel && !half;
      if (t.panel) {
        t.panel.hidden = docked ? !docked.includes('panel:' + t.id) : t.el.hidden;
        t.panel.style.order = String(docked ? docked.indexOf('panel:' + t.id) : index * 2 + 1);
      }
      t.grip.hidden = count < 2 || !!visibleTile;
      t.grip.setAttribute('aria-label', 'Swap ' + titleFor(t) + ' using arrow keys');
      const another = t.el.querySelector('.ac-new-shell');
      setDisabled(another, t.parked ? 'This console’s machine is unavailable.'
        : !enabled() ? 'Consoles are turned off in Atlas.'
        : used >= limit && 'All 12 console slots are in use. Close one to open another.');
      const hint = used >= limit ? 'All 12 slots are in use' : newTerminalLabel(t.g);
      if (another.title !== hint) {
        another.title = hint;
        another.setAttribute('aria-label', hint);
      }
      t.grip.setAttribute('aria-valuenow', index + 1);
      t.grip.setAttribute('aria-valuemax', count);
      t.grip.setAttribute('aria-valuetext', 'Position ' + (index + 1) + ' of ' + count);
      const b = tileButton(t, 'focus');
      b.hidden = count === 1 || !!docked;
      const title = focus === t ? 'Show all consoles' : 'Focus this console';
      b.title = title;
      b.setAttribute('aria-label', title);
      b.setAttribute('aria-pressed', String(focus === t));
      const icon = i(focus === t ? 'LayoutDashboard' : 'Monitor', 16);
      if (b.dataset.icon !== title) {
        b.innerHTML = icon;
        b.dataset.icon = title;
      }
    }
    syncMonitor();
    if (notify) consoleChanged();
  }
  function list() {
    return [...tiles.values()].map((t) => ({
      vmid: panelKey(t.id),
      machineId: panelKey(t.g.vmid),
      node: t.g.node,
      name: titleFor(t),
      machineName: name(t.g),
      primary: t.primary,
      shell: t.shell,
      type: t.g.type,
      state: t.el.dataset.state || 'Connecting',
      panel: t.panel,
      active:
        t.el.contains(document.activeElement) ||
        !!t.panel?.contains(document.activeElement) ||
        (docked ? docked.includes(t.id) : !!focus && focus === t),
    }));
  }
  function jump(vmid) {
    const t = tiles.get(String(vmid)) || primaryFor(vmid);
    if (!t) return false;
    if (focus) focus = t;
    layout();
    t.el.scrollIntoView({ block: 'nearest' });
    focusConsole(t);
    return true;
  }
  function showGrid() {
    if (desk) {
      const settle = focus ? capturePanes(grid) : null;
      focus = null;
      layout();
      settle?.();
    }
  }
  function close(vmid) {
    const t = tiles.get(String(vmid));
    if (!t || !canClosePanel(panelKey(t.id))) return false;
    const settle = capturePanes(grid);
    remove(t);
    layout();
    settle?.();
    return true;
  }
  function attach(vmid, panel) {
    const id = String(vmid);
    const t = tiles.get(id);
    if (!t) return false;
    if (panel && !t.panel && slots() >= limit) {
      full();
      return false;
    }
    const settle = t.panel !== panel ? capturePanes(grid) : null;
    if (t.panel !== panel) {
      t.panel?.remove();
      t.panel = panel;
      if (panel) {
        panel.classList.add('ac-companion');
        panel.dataset.acFor = id;
        grid.append(panel);
      }
    }
    if (panel && focus) focus = t;
    layout();
    settle?.();
    return true;
  }
  // CSS order keeps the existing transport, focus and file editor intact.
  // Animate transforms once at drop time, never during the pointer-move loop.
  function move(t, position, anchor = t.el) {
    const order = [...tiles.values()];
    const current = order.indexOf(t);
    if (current < 0 || current === position || position < 0 || position >= order.length) return;
    const settle = capturePanes(grid);
    [order[current], order[position]] = [order[position], order[current]];
    tiles.clear();
    for (const item of order) tiles.set(item.id, item);
    layout();
    anchor.scrollIntoView({ behavior: 'instant', block: 'nearest', inline: 'nearest' });
    settle?.();
  }
  function moveByKey(e) {
    if (docked || !e.target.matches('.ac-grip') || e.altKey || e.metaKey || e.ctrlKey || drag || focus)
      return;
    const t = tiles.get(e.target.closest('.ac-tile').dataset.acId);
    const index = [...tiles.values()].indexOf(t);
    const positions = {
      ArrowLeft: index - 1,
      ArrowUp: index - 1,
      ArrowRight: index + 1,
      ArrowDown: index + 1,
      Home: 0,
      End: tiles.size - 1,
    };
    if (!Object.hasOwn(positions, e.key)) return;
    e.preventDefault();
    e.stopPropagation();
    move(t, positions[e.key]);
  }

  // Either header moves the whole pair. Buttons, editors, terminal selections,
  // file drops and the resize handle retain their own pointer behavior.
  function startDrag(e) {
    if (
      docked ||
      tiles.size < 2 ||
      focus ||
      drag ||
      e.button !== 0 ||
      e.isPrimary === false ||
      document.fullscreenElement
    )
      return;
    if (e.target.closest('button, input, select, textarea, a, dialog, [contenteditable], [role="button"]'))
      return;
    const bar = e.target.closest('.ac-bar, .pane-bar');
    const anchor = bar?.parentElement;
    if (anchor?.parentElement !== grid) return;
    const t = tiles.get(anchor.dataset.acId || anchor.dataset.acFor);
    if (!t || t.grip.hidden) return;
    e.preventDefault();
    if (anchor === t.el) t.grip.focus({ preventScroll: true });
    grid.setPointerCapture(e.pointerId);
    drag = { t, anchor, id: e.pointerId, x: e.clientX, y: e.clientY };
  }
  function mark(t, className, on) {
    t?.el.classList.toggle(className, on);
    t?.panel?.classList.toggle(className, on);
  }
  function dragPreview(t) {
    const preview = document.createElement('div');
    preview.className = 'ac-drag-preview';
    preview.setAttribute('aria-hidden', 'true');
    const paired = t.panel?.dataset.kind;
    const companion = paired ? i(paired === 'errors' ? 'TriangleAlert' : 'FolderOpen', 15) : '';
    // Display the title and pane type only. Never copy terminal or file content.
    preview.innerHTML = `${i(t.native ? 'SquareTerminal' : 'Monitor', 16)}<strong>${esc(titleFor(t))}</strong>${companion}<small></small>`;
    document.body.append(preview);
    return preview;
  }
  function dragTarget() {
    const el = document.elementFromPoint(drag.x, drag.y)?.closest('.ac-tile, .ac-companion');
    const t = el?.parentElement === grid && tiles.get(el.dataset.acId || el.dataset.acFor);
    const target = t && t !== drag.t ? t : null;
    if (target !== drag.target) {
      mark(drag.target, 'ac-destination', false);
      drag.target = target;
      mark(target, 'ac-destination', true);
      drag.preview.querySelector('small').textContent = target
        ? 'Swap with ' + titleFor(target)
        : 'Drop on another pane';
    }
  }
  function dragFrame() {
    drag.frame = null;
    const { left, right, top, bottom } = grid.getBoundingClientRect();
    const { x, y } = drag;
    if (x >= left && x < right && y >= top && y < bottom) {
      const delta = Math.max(0, 36 - (bottom - y)) - Math.max(0, 36 - (y - top));
      const before = grid.scrollTop;
      if (delta) grid.scrollTop += Math.sign(delta) * Math.ceil(Math.abs(delta) / 2);
      if (grid.scrollTop !== before) drag.frame = requestAnimationFrame(dragFrame);
    }
    dragTarget();
    const leftEdge = Math.max(6, Math.min(x + 14, window.innerWidth - 236));
    const topEdge = y > 78 ? y - 72 : Math.max(6, y + 16);
    drag.preview.style.transform = `translate3d(${leftEdge}px, ${topEdge}px, 0)`;
  }
  function moveDrag(e) {
    if (!drag || drag.id !== e.pointerId) return;
    if (!drag.active) {
      if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 5) return;
      drag.active = true;
      drag.preview = dragPreview(drag.t);
      grid.classList.add('ac-sorting');
      mark(drag.t, 'ac-moving', true);
    }
    drag.x = e.clientX;
    drag.y = e.clientY;
    if (!drag.frame) drag.frame = requestAnimationFrame(dragFrame);
  }
  function endDrag(e) {
    if (!drag || drag.id !== e.pointerId) return;
    // A touch may hand its implicit capture from a header child to the grid.
    if (e.type === 'lostpointercapture' && e.target !== grid) return;
    if (drag.active && e.type === 'pointerup') {
      drag.x = e.clientX;
      drag.y = e.clientY;
      dragTarget();
      const { t, target, anchor } = drag;
      cancelDrag();
      if (target) move(t, [...tiles.values()].indexOf(target), anchor);
    } else cancelDrag();
  }
  function cancelDrag() {
    if (!drag) return;
    const { id, frame, t, target } = drag;
    drag.preview?.remove();
    drag = null;
    if (frame) cancelAnimationFrame(frame);
    if (grid.hasPointerCapture(id)) grid.releasePointerCapture(id);
    grid.classList.remove('ac-sorting');
    mark(t, 'ac-moving', false);
    mark(target, 'ac-destination', false);
  }
  function openPicker() {
    if (!desk || picker.open) return;
    if (slots() >= limit) return full();
    chooser.value = '';
    renderChoices();
    picker.showModal();
    chooser.focus();
  }
  function setWall(show) {
    desk.classList.toggle('wall-mode', show);
    const button = desk.querySelector('[data-desk="wall"]');
    button.title = show ? 'Exit grid' : 'Fill page with consoles';
    button.setAttribute('aria-label', button.title);
    button.setAttribute('aria-pressed', String(show));
    if (show) button.blur();
  }
  function theater() {
    if (!tiles.size) return;
    showGrid();
    setWall(!desk.classList.contains('wall-mode'));
  }

  function add(g, { restore = false, duplicate = false, savedId, savedMain = false, replace } = {}) {
    if (!desk) return;
    g = g && find(g.vmid);
    if (!available(g))
      return toast(
        g && locked(g)
          ? 'This machine is protected.'
          : 'Console unavailable. Choose an online host, running container or VM.',
      );
    const base = String(g.vmid);
    const main = primaryFor(base);
    let id = main?.id || base;
    if (restore && savedId && validKey(savedId) && machineKey(savedId) === base) id = savedId;
    else if (duplicate && main && canDuplicate(g)) {
      if (slots() >= limit) return full();
      // If the original shell was closed, all twelve sessions can have
      // numbered IDs (2 through 13). Never reuse an in-use session key.
      let next = 2;
      while (tiles.has(base + '#' + next)) next++;
      id = base + '#' + next;
    }
    if (id !== base && !canDuplicate(g)) return;
    const existing = tiles.get(id);
    if (existing) {
      if (focus) focus = existing;
      layout();
      existing.el.scrollIntoView({ block: 'nearest' });
      focusConsole(existing);
      return panelKey(id);
    }
    if (!replace && slots() >= limit) return full();
    if (!replace) focus = null;
    const el = document.createElement('article');
    el.className = 'card ac-tile';
    el.dataset.acId = id;
    el.dataset.machineId = base;
    el.innerHTML = `<div class="ac-bar">
      <span class="ac-grip" tabindex="0" role="slider" aria-valuemin="1" title="Drag onto a pane or use arrow keys to swap"></span>
      <span class="ac-indicator" role="status"></span><div class="ac-meta">
        <div class="select ac-switch" data-type="${g.type}">
          ${i(g.type === 'node' ? 'Server' : g.type === 'qemu' ? 'Monitor' : 'Box', 15)}
          <h2></h2>${g.type === 'node' ? '' : '<small>' + esc(switchKind(g)) + '</small>'}
          <select class="ac-target"></select>${i('ChevronDown', 14)}</div>
        <span class="ac-usage"><span>CPU <b>—</b></span><span>RAM <b>—</b></span></span>
      </div>
<div class="ac-quick">
       ${button('edit-command', i('SquareTerminal', 15) + '<span>Edit command</span>', 'Edit command', 'ib ac-edit')}
       ${button('find', i('Search', 14), 'Find in terminal', 'ac-mini')}
       ${button('copy', i('Copy', 14) + ' Copy', 'Copy selection or remote clipboard', 'ac-mini')}
       ${button('paste', i('ArrowDownToLine', 14) + ' Paste', 'Paste text', 'ac-mini')}
      </div>
      ${button(canDuplicate(g) ? 'new-shell' : 'add-terminal', i('Plus', 15) + '<span>Add terminal</span>', newTerminalLabel(g), 'ib ac-new-shell')}
      ${errorsAllowed(g) ? button('errors', i('TriangleAlert', 16), 'Errors for ' + label(g) + (g.type === 'qemu' ? ' · Proxmox tasks' : ' · Journal and Proxmox tasks'), 'ib ac-errors') : ''}
      ${g.type !== 'node' || config().hostAccess ? button('files', i('FolderOpen', 16), 'Open file explorer') : ''}
      <button type="button" class="ib ac-pin" data-action="dockOptions" aria-label="Pin console" title="Pin console">${i('Pin', 16)}</button>
      ${g.type === 'node' ? '' : machinePowerButton(g)}
      ${button('options', i('SlidersHorizontal', 16), 'Console settings and reconnect')}
      ${button('focus', i('Monitor', 16), 'Focus this console')}
      ${button('full', i('Scan', 17), 'Full screen')}
      ${button('close', i('X', 17), 'Close console')}</div>
      <div class="ac-screen"><div class="ac-output"></div><div class="ac-message"></div></div>
      <div class="ac-find" hidden><input type="search" placeholder="Find in scrollback" aria-label="Find in scrollback">
      <button type="button" aria-label="Previous match" data-prev>↑</button><button type="button" aria-label="Next match" data-next>↓</button><button type="button" aria-label="Close search" data-end>✕</button></div>
      <dialog class="ac-config" aria-label="Console tools"></dialog>`;
    const t = {
      id,
      shell: Number(id.split('#')[1]) || null,
      hostPty: id !== base && g.type === 'lxc',
      loginOnly: id !== base && g.type === 'lxc' && protectedLogin(g),
      primary: !main || (restore && (id === base || (savedMain && main.shell !== null))),
      g,
      el,
      grip: el.querySelector('.ac-grip'),
      target: el.querySelector('.ac-target'),
      panel: null,
      native: g.type !== 'qemu',
      actual: false,
      cpu: el.querySelector('.ac-usage span:first-child b'),
      ram: el.querySelector('.ac-usage span:last-child b'),
      output: el.querySelector('.ac-output'),
      message: el.querySelector('.ac-message'),
      dialog: el.querySelector('dialog'),
      version: 0,
    };
    t.target.onchange = () => switchConsole(t);
    t.dialog.addEventListener('close', () => {
      if (!t.dialog.open) t.dialog.replaceChildren();
    });
    watchPointer(t, prefs);
    const dataFiles = (e) => e.dataTransfer?.types.includes('Files') || e.dataTransfer?.files?.length;
    el.addEventListener('dragover', (e) => {
      if (!dataFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      el.classList.add('ac-drop');
      e.dataTransfer.dropEffect = 'copy';
    });
    el.addEventListener('dragleave', (e) => {
      if (!el.contains(e.relatedTarget)) el.classList.remove('ac-drop');
    });
    el.addEventListener('drop', (e) => {
      el.classList.remove('ac-drop');
      if (!dataFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (t.g.type === 'node' && !config().hostAccess)
        return toast('Host files are not enabled for this account.');
      const machine = t.g;
      const check = () => {
        if (t.g !== machine || !t.el.isConnected) throw Error('The target console changed. Drop the files again.');
      };
      droppedItems(e.dataTransfer, check).then(files => {
        if (!files.length) return;
        check();
        if (docked?.includes(t.id)) returnToConsole(t.id);
        if (t.el.isConnected) return openFiles(panelTarget(t), files);
      }).catch(error => toast(error.message));
    });
    updateUsage(t, monitor?.data?.get(base));
    if (t.primary && main) main.primary = false;
    const settle = restore ? null : capturePanes(grid);
    grid.append(el);
    if (replace) exchange(replace, t, true);
    else tiles.set(id, t);
    layout();
    updateFullscreen();
    // The confirmation can leave the pointer above a different terminal.
    // Keep focus on the new selector while connecting so hover cannot send
    // keyboard input to that other session when the dialog disappears.
    if (replace) {
      t.target.focus({ preventScroll: true });
      t.focusOnConnect = true;
    }
    connect(t);
    if (!restore) el.scrollIntoView({ block: 'nearest' });
    settle?.();
    return panelKey(id);
  }

  function state(t, status, msg = '') {
    const busy = status === 'Connecting',
      live = status === 'Connected';
    t.el.dataset.state = status;
    const indicator = t.el.querySelector('[role=status]');
    indicator.textContent = status;
    indicator.title = status;
    consoleChanged();
    for (const key of ['copy', 'paste']) setDisabled(tileButton(t, key), !live && 'Clipboard actions require a connected console.');
    tileButton(t, 'find').hidden = !t.term || !live;
    const edit = tileButton(t, 'edit-command');
    edit.hidden = !t.editor || !live;
    edit.setAttribute('aria-expanded', String(!!t.editor?.input));
    identify(t);
    t.el.classList.toggle('ac-native', t.native);
    t.message.hidden = !msg;
    t.message.innerHTML = msg
      ? `${i(busy ? 'Cable' : 'WifiOff', 24)}<p>${esc(msg)}</p>${busy ? '' : button('retry', 'Reconnect', 'Reconnect', 'thin')}`
      : '';
    if (!busy && t.focusOnConnect) {
      t.focusOnConnect = false;
      if (live && document.activeElement === t.target) {
        t.target.blur();
        focusConsole(t);
      }
    } else if (live && prefs.hover && t.inside && t.el.matches(':hover') && document.hasFocus()) focusConsole(t);
  }

  function disconnect(t) {
    ++t.version;
    clearTimeout(t.timer);
    if (t.dialog.open) t.dialog.close();
    releaseTerminal(t);
    t.el.querySelector('.ac-find').hidden = true;
    t.el.querySelector('.ac-find input').value = '';
    t.client?.disconnect();
    t.client = null;
    t.output.replaceChildren();
  }

  async function connect(t) {
    disconnect(t);
    const version = t.version;
    const { type, vmid, node } = t.g;

    state(t, 'Connecting', 'Connecting to Proxmox…');
    const fail = (msg) => {
      if (t.version !== version) return;
      disconnect(t);
      state(t, 'Disconnected', msg);
      // Successful sessions need no extra host inventory request. Only offer
      // the host login if this shell failed and the host is disconnected.
      if (t.hostPty && connectNode) {
        const attempt = t.version;
        Promise.resolve(isNodeConnected?.(node))
          .catch(() => false)
          .then((connected) => {
            if (connected || t.version !== attempt || !t.el.isConnected) return;
            t.message.insertAdjacentHTML(
              'beforeend',
              '<small>Connect to the host, then reopen this terminal.</small>' +
                button('connect-node', 'Connect to ' + esc(node), 'Connect to host ' + node, 'primary'),
            );
          });
      }
    };
    try {
      t.timer = setTimeout(() => fail('Connection timed out. Check the machine and reconnect.'), 25000);
      if (t.native) {
        await openTerminal(t, {
          request,
          prefs,
          fail,
          valid: () => t.version === version,
          ready: () => {
            clearTimeout(t.timer);
            state(t, 'Connected');
          },
          ...actions,
        });
        return;
      }
      const { default: RFB } = await import('/novnc/core/rfb.js');
      if (t.version !== version) return;
      const ticket = await request('/api/console', { type, vmid, node });
      if (t.version !== version) return;
      const url = new URL('/api/console/ws', location.origin);
      url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      url.searchParams.set('id', ticket.id);
      const view = document.createElement('div');
      t.output.append(view);
      const client = (t.client = new RFB(view, url.href, {
        credentials: { password: ticket.password },
        shared: true,
        wsProtocols: ['binary'],
      }));
      client.resizeSession = false;
      displayPrefs(t, prefs);
      actions.bindDisplay(t, view);
      client.addEventListener('connect', () => {
        if (t.version !== version) return;
        clearTimeout(t.timer);
        state(t, 'Connected');
      });
      client.addEventListener('disconnect', () => fail('Console connection closed.'));
      client.addEventListener('securityfailure', () => fail('Proxmox rejected the console ticket.'));
      client.addEventListener('credentialsrequired', () =>
        fail('The console rejected this login. Reconnect to try again.'),
      );
    } catch (error) {
      fail(error.message || 'Could not open this console.');
    }
  }

  function updateFullscreen() {
    if (!desk) return;
    for (const t of tiles.values()) {
      const b = tileButton(t, 'full'),
        full = document.fullscreenElement === t.el;
      b.hidden = !document.fullscreenEnabled;
      b.title = full ? 'Exit full screen' : 'Full screen';
      b.setAttribute('aria-label', b.title);
      b.setAttribute('aria-pressed', String(full));
      if (full) focusConsole(t);
    }
  }

  function remove(t) {
    if (focus === t) focus = null;
    if (drag) cancelDrag();
    disconnect(t);
    t.panel?.remove();
    t.el.remove();
    tiles.delete(t.id);
    if (t.primary) {
      const next = [...tiles.values()].find((item) => item.g.vmid === t.g.vmid);
      if (next) next.primary = true;
    }
  }

  function consoleDirectory(id) {
    const t = tiles.get(String(id));
    if (t?.native && t.el.dataset.state === 'Connected' && t.stream?.readyState === WebSocket.OPEN)
      return t.locationHint?.read();
  }

  async function click(e) {
    const b = e.target.closest('[data-desk]');
    if (!b || b.disabled) return;
    const t = tiles.get(b.closest('.ac-tile')?.dataset.acId);
    if (
      t &&
      docked?.includes(t.id) &&
      ['files', 'errors', 'focus', 'new-shell', 'add-terminal'].includes(b.dataset.desk)
    ) {
      returnToConsole(t.id);
      if (!t.el.isConnected || docked) return;
    }
    switch (b.dataset.desk) {
      case 'add':
        openPicker();
        break;
      case 'wall':
        theater();
        break;
      case 'save':
        try {
          const pinned = getDock();
          const entries = [...tiles].map(([vmid, t]) => {
            const entry = { vmid };
            const panel = t.panel?.dataset.kind;
            if (['files', 'errors'].includes(panel)) entry.panel = panel;
            if (t.primary && t.shell) entry.primary = true;
            if (pinned) {
              const store = (key, field, order) => {
                const slot = pinned.ids.indexOf(key);
                if (slot < 0) return;
                entry[field] = pinned.side;
                if (slot === 1) entry[order] = 1;
              };
              store(vmid, 'dock', 'dockOrder');
              if (panel) store('panel:' + vmid, 'panelDock', 'panelOrder');
              if (tiles.keys().next().value === vmid) store('files', 'filesDock', 'filesOrder');
            }
            return Object.keys(entry).length === 1 ? vmid : entry;
          });
          if (config().persistWorkspace === false) {
            tabLayout = entries;
            toast('Layout saved until you sign out or reload.');
          } else {
            localStorage.setItem(layoutKey(), JSON.stringify(entries));
            toast('Layout saved on this browser.');
          }
        } catch {
          toast('This browser cannot save layouts.');
        }
        break;
      case 'restore': {
        if (tiles.size) return;
        const saved = savedLayout();
        const ready = saved.map((entry) => ({ ...entry, g: find(entry.id) })).filter(({ g }) => available(g));
        for (const { g, id, primary } of ready)
          add(g, { restore: true, savedId: id, savedMain: primary });
        const pins = saved
          .flatMap((e) => [
            [e.id, e.dock, e.order],
            ['panel:' + e.id, e.companion, e.companionOrder],
            ['files', e.standalone, e.filesOrder],
          ])
          .filter(([, side]) => side)
          .sort((a, b) => a[2] - b[2]);
        grid.scrollTop = 0;
        if (ready.length < saved.length) toast('Some saved consoles are stopped or unavailable.');
        const opening = Promise.all(
          ready.map(async ({ id, panel }) => {
            const tile = tiles.get(id);
            if (!tile) return;
            const g = panelTarget(tile);
            if (panel === 'files') await openFiles(g, undefined, { restore: true });
            if (panel === 'errors' && errorsAllowed(g)) await openErrors?.(g, { restore: true });
          }),
        );
        // Companions attach synchronously before loading remote content.
        if (pins.length)
          restoreDock(
            pins.map(([id]) => id),
            pins[0][1],
          );
        await opening;
        break;
      }
      case 'dismiss':
        picker.close();
        break;
      case 'choose': {
        picker.close();
        const id = add(find(b.dataset.acId), { duplicate: true });
        if (tiles.has(String(id))) consoleSelected(id);
        break;
      }
      case 'add-terminal':
      case 'new-shell': {
        if (document.fullscreenElement) await document.exitFullscreen();
        if (!t?.el.isConnected || t.parked) return;
        if (!canDuplicate(t.g)) return openPicker();
        const id = add(t.g, { duplicate: true });
        if (tiles.has(String(id))) consoleSelected(id);
        break;
      }
      case 'close':
        close(t.id);
        break;
      case 'options':
        actions.settings(t);
        break;
      case 'files':
        if (document.fullscreenElement) await document.exitFullscreen();
        if (t.el.isConnected) {
          const directory = consoleDirectory(t.id);
          await openFiles(panelTarget(t), undefined, directory ? { directory } : undefined);
        }
        break;
      case 'errors':
        if (!t || !errorsAllowed(t.g)) return;
        if (document.fullscreenElement) await document.exitFullscreen();
        if (!t.el.isConnected) return;
        await openErrors?.(panelTarget(t));
        break;
      case 'edit-command':
        t?.editor?.toggle();
        break;
      case 'copy':
        await actions.copy(t);
        break;
      case 'paste':
        await actions.readClipboard(t);
        break;
      case 'find':
        actions.search(t);
        break;
      case 'retry':
        connect(t);

        break;
      case 'connect-node':
        if (!t?.hostPty || !connectNode) return;
        try {
          if (document.fullscreenElement) await document.exitFullscreen();
          if (t.el.isConnected) await connectNode(t.g.node);
        } catch (err) {
          toast(err.message || 'Could not open the host login.');
        }
        break;
      case 'grid':
        showGrid();
        consoleSelected(null);
        break;
      case 'focus': {
        const settle = capturePanes(grid);
        focus = focus === t ? null : t;
        layout();
        focusConsole(t);
        consoleSelected(focus ? panelKey(focus.id) : null);
        settle?.();
        break;
      }
      case 'full':
        try {
          if (document.fullscreenElement) await document.exitFullscreen();
          else await t.el.requestFullscreen();
        } catch {
          toast('Your browser blocked full screen.');
        }
        break;
    }
  }

  function destroy() {
    tabLayout = null;
    docked = null;
    gridScroll = 0;
    stopMonitor();
    hooks?.abort();
    for (const t of tiles.values()) remove(t);
    if (picker?.open) picker.close();
    desk?.classList.remove('wall-mode');
    desk?.replaceChildren();
    desk = grid = picker = chooser = choices = hooks = focus = null;
  }

  return {
    mount,
    refresh,
    add,
    consoleDirectory,
    display: () => ({ ...prefs }),
    setDisplay(values) {
      Object.assign(prefs, displaySettings({ ...prefs, ...values }));
      return actions.apply();
    },
    dockView,
    primaryId(vmid) {
      const t = primaryFor(vmid);
      return t ? panelKey(t.id) : undefined;
    },
    canDuplicateShell(id) {
      const t = tiles.get(String(id));
      return !!t && !t.parked && slots() < limit && canDuplicate(t.g);
    },
    destroy,
    list,
    slots,
    attach,
    jump,
    close,
    picker: openPicker,
    grid: showGrid,
    theater,
    exitGrid: () => {
      if (desk) setWall(false);
    },
  };
}
