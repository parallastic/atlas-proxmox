import { createTools } from './tools.js';
import { showConsoleErrors, clearConsoleErrors } from './health.js';

// An explorer belongs to a console for its whole lifetime. Swapping the
// visible side leaves the other DOM (including editors) and connection intact.
export function createPanels(h, desk, { page, canReport, expandErrors, selectTools, changed, read, save }) {
  const { btn, ib, i, esc, toast } = h;
  const panes = new Map(),
    closing = new Map(),
    targets = new Map();
  let current = null,
    expanded = null,
    previousPage,
    main,
    pendingInventory;
  const open = (p) => p?.el.isConnected && !p.el.closest('[hidden]');
  const panelId = (id) => (/^\d+$/.test(id) ? Number(id) : String(id));
  const get = (id) => panes.get(panelId(id));
  const panelFor = (el) => get(el?.closest?.('.ac-companion')?.dataset.acFor);
  const owner = (p) => {
    const machine = h.guests().find((g) => g.vmid === p.g.vmid && g.type === p.g.type) || p.g;
    return p.g.consoleId ? { ...machine, consoleId: p.id } : machine;
  };
  const card = (p) => document.querySelector('.ac-tile[data-ac-id="' + p.id + '"]');
  const onFiles = (p) => p?.el.dataset.kind === 'files';
  // A docked explorer can be open beside a different full-sized explorer.
  // Route history and navigation to the selected channel, never by machine ID.
  const pageTools = () => (page() === 'files' ? expanded?.tools : null);
  const mainPinned = () => main?.dataset.dockMain === 'true';
  const activeMain = () =>
    mainPinned() && !main.closest('[hidden]') && !!main.closest('.ac-global.panel-current');
  const activeFiles = () => open(current) && onFiles(current) && current !== expanded;
  const visibleFile = () => {
    if (activeFiles()) return current.files;
    if (page() === 'files') return expanded?.files || main;
    return activeMain() ? main : null;
  };
  const select = (p) => {
    current = p;
    selectTools(activeFiles() ? current.tools : pageTools() || null);
  };
  function highlight(el) {
    const old = document.querySelector('.panel-current');
    if (old === el) return;
    old?.classList.remove('panel-current');
    el?.classList.add('panel-current');
  }
  function activate(e) {
    const el = e.target.closest?.('.ac-tile,.ac-companion,.ac-global,.workspace > .file-root');
    if (e.target.closest?.('dialog')) return;
    if (!el) {
      // Clicking back into the report returns Back/Forward to page history.
      if ((current || activeMain()) && e.type !== 'pointerover' && e.target.closest?.('#main')) {
        highlight(null);
        select(null);
      }
      return;
    }
    if (el.closest('[hidden]')) return;
    if (e.type === 'mousedown' && e.button === 0) return;
    if (e.type === 'pointerover') {
      if (
        e.buttons ||
        e.pointerType === 'touch' ||
        el.contains(e.relatedTarget) ||
        document.querySelector('dialog[open]')
      )
        return;
      const editing = document.activeElement;
      if (
        !el.contains(editing) &&
        !editing.closest('[hidden]') &&
        (editing.matches('input,textarea,select,[contenteditable=true]') || editing.closest('.ac-output'))
      )
        return;
    }
    const changedPane = !el.classList.contains('panel-current');
    highlight(el);
    const p = panelFor(el) || null;
    if (changedPane || p !== current) select(p);
  }
  for (const type of ['pointerover', 'pointerdown', 'focusin', 'mousedown'])
    document.addEventListener(type, activate, true);
  function mount(root) {
    main = root;
    root.classList.add('file-root');
    setWidth(Number(read('fileShare', 50)) || 50);
  }
  function setWidth(value) {
    const ratio = Math.min(68, Math.max(32, Math.round(value)));
    document.querySelector('#desk')?.style.setProperty('--file-share', ratio + '%');
    for (const p of panes.values()) p.handle.setAttribute('aria-valuenow', String(ratio));
    return ratio;
  }
  function bindHandle(handle) {
    handle.setAttribute(
      'aria-valuenow',
      String(parseInt(document.querySelector('#desk').style.getPropertyValue('--file-share')) || 50),
    );
    const persist = () => save('fileShare', Number(handle.getAttribute('aria-valuenow')));
    handle.onpointerdown = (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      handle.setPointerCapture(e.pointerId);
    };
    handle.onpointermove = (e) => {
      if (!handle.hasPointerCapture(e.pointerId)) return;
      const bounds = handle.closest('.ac-grid').getBoundingClientRect();
      if (bounds.width) setWidth((100 * (bounds.right - e.clientX)) / bounds.width);
    };
    handle.onlostpointercapture = persist;
    handle.ondblclick = () => {
      setWidth(50);
      persist();
    };
    handle.onkeydown = (e) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
      e.preventDefault();
      setWidth(
        e.key === 'Home'
          ? 32
          : e.key === 'End'
            ? 68
            : Number(handle.getAttribute('aria-valuenow')) + (e.key === 'ArrowLeft' ? 3 : -3),
      );
      persist();
    };
  }
  function canClose(id, quiet = false) {
    const p = get(id);
    if (!p) return true;
    if (p.tools.isBusy() || p.tools.unsaved() || p.tools.hasQueue()) {
      if (quiet) return false;
      toast(
        p.tools.isBusy()
          ? 'Wait for the file operation to finish.'
          : p.tools.hasQueue()
            ? 'Upload or clear the queued files first.'
            : 'Save or discard your file changes first.',
      );
      if (open(p)) reveal(p, 'files');
      return false;
    }
    return true;
  }
  // Keep at most six pairs, including hidden explorers retained for quick
  // reopening. Reclaim only a closed, clean pane. A reused SFTP slot waits
  // for the previous close to finish, even if its console was just removed.
  function dispose(p, release = true) {
    if (current === p) select(null);
    if (expanded === p) {
      expanded = null;
      p.files.remove();
      if (main && page() === 'files') {
        main.hidden = false;
        if (!activeFiles()) selectTools(null);
      }
    }
    panes.delete(p.id);
    clearConsoleErrors(p.body);
    if (release && p.tools.usesChannel()) {
      const done = h
        .request('/api/sftp/close', { pane: p.channel })
        .catch(() => {})
        .finally(() => {
          if (closing.get(p.channel) === done) closing.delete(p.channel);
        });
      closing.set(p.channel, done);
    }
    p.tools.destroy();
    p.el.remove();
  }
  function inventory(key) {
    // Simultaneously restored pairs share the same ACL discovery call.
    if (!pendingInventory || pendingInventory.key !== key) {
      const promise = h.request('/api/sftp/targets', {}).finally(() => {
        if (pendingInventory?.promise === promise) pendingInventory = null;
      });
      pendingInventory = { key, promise };
    }
    return pendingInventory.promise;
  }
  function ensure(g) {
    const id = panelId(g.consoleId ?? g.vmid);
    if (
      !desk
        .list()
        .some((t) => t.vmid === id && t.type === g.type && (t.machineId ?? t.vmid) === panelId(g.vmid))
    )
      return;
    const old = get(id);
    if (old?.el.isConnected) return old;
    if (desk.slots() >= 12) {
      toast('All 12 slots are in use. Close a pane or console first.');
      return;
    }
    if (old) return old;
    if (panes.size >= 6) {
      const parked = [...panes.values()].find(
        (p) => !p.el.isConnected && !p.tools.isBusy() && !p.tools.unsaved() && !p.tools.hasQueue(),
      );
      if (!parked) {
        toast('Finish a file operation before opening another panel.');
        return;
      }
      dispose(parked);
    }
    const used = new Set([...panes.values()].map((p) => p.channel));
    let slot = 0;
    while (used.has('console-' + slot)) slot++;
    const channel = 'console-' + slot;
    const el = document.createElement('section');
    el.className = 'ac-companion file-split';
    el.dataset.acFor = id;
    const suffix = String(id).split('#')[1];
    const label =
      (g.type === 'node' ? 'Host · ' + g.node : (g.type === 'qemu' ? 'VM ' : 'LXC ') + g.vmid) +
      (suffix ? ' #' + suffix : '');
    el.setAttribute('aria-label', label + ' panel');
    const tab = (key, icon, text, controls) =>
      btn(key, i(icon, 15) + text, 'pane-tab', 'aria-controls="' + controls + '"');
    el.innerHTML = `<div role="separator" class="pane-handle" tabindex="0" aria-label="File pane width" aria-orientation="vertical" aria-valuemin="32" aria-valuemax="68"></div>
    <div class="pane-bar">
     <div role="group" aria-label="Console panel">${tab('returnFiles', 'FolderOpen', 'Files', 'files-' + id)}${canReport(g) ? tab('returnErrors', 'TriangleAlert', 'Errors', 'consoleErrors-' + id) : ''}</div>
     <small>${esc(label)}</small>
     ${ib('dockOptions', 'Pin', 'Pin panel', 'ac-pin', 'aria-haspopup="menu"')}
     ${btn('expandFiles', i('Scan', 15) + '<span>Expand</span>', 'thin pane-expand')}
     ${ib('hideFiles', 'X', 'Close file pane')}</div>
    <div class="file-root" id="files-${id}" hidden></div>
    <section id="consoleErrors-${id}" class="console-errors" aria-label="Errors for ${esc(label)}" hidden><div class="console-error-body"></div></section>`;
    const p = {
      g,
      id,
      el,
      channel,
      files: el.querySelector('.file-root'),
      logs: el.querySelector('.console-errors'),
      body: el.querySelector('.console-error-body'),
      handle: el.querySelector('.pane-handle'),
    };
    p.tools = createTools({
      ...h,
      fileSuffix: '-p' + String(id).replace(':', '-').replace('#', '_'),
      request: async (path, body, key) => {
        if (path === '/api/sftp/targets') return inventory(key);
        if (!path.startsWith('/api/sftp/')) return h.request(path, body);
        if (closing.has(channel)) await closing.get(channel);
        if (get(id) !== p) throw Error('File pane closed.');
        return h.request(path, { ...body, pane: channel });
      },
      fileNavChanged: () => {
        if (get(id) !== p) return;
        if (!p.changing) {
          const dest = p.tools.getTarget();
          if (dest) targets.set(id, dest);
          else targets.delete(id);
        }
        if (visibleFile() === p.files) changed();
      },
    });
    panes.set(id, p);
    p.tools.mount(p.files);
    bindHandle(p.handle);
    return p;
  }
  function buttons(p) {
    const files = onFiles(p);
    for (const [kind, action] of [
      ['files', 'returnFiles'],
      ['errors', 'returnErrors'],
    ]) {
      const active = kind === p.el.dataset.kind;
      const tab = p.el.querySelector('[data-action=' + action + ']');
      if (tab) {
        tab.disabled = active;
        tab.setAttribute('aria-pressed', String(active));
      }
      const b = card(p)?.querySelector('[data-desk=' + kind + ']');
      if (!b) continue;
      b.setAttribute('aria-expanded', String(active && p.el.isConnected));
      if (p.el.isConnected) b.setAttribute('aria-controls', (kind === 'files' ? p.files : p.logs).id);
      else b.removeAttribute('aria-controls');
    }
    const expand = p.el.querySelector('.pane-expand'),
      close = p.el.querySelector('[data-action=hideFiles]');
    expand.dataset.action = files ? 'expandFiles' : 'expandErrors';
    expand.setAttribute('aria-label', (expand.title = files ? 'Expand files' : 'Expand errors'));
    close.setAttribute('aria-label', (close.title = files ? 'Close file pane' : 'Close errors pane'));
  }
  function reveal(p, kind, restore = false) {
    const files = kind === 'files';
    const switching = open(p) && p.el.dataset.kind !== kind;
    p.el.dataset.kind = kind;
    if (!open(p) && !desk.attach(p.id, p.el)) return false;
    p.files.hidden = !files;
    p.logs.hidden = files;
    buttons(p);
    if (!restore || !current) {
      select(p);
      highlight(p.el);
    }
    if (!files) {
      p.reading = true;
      void showConsoleErrors(p.body, h, owner(p));
    } else if (p.reading) {
      p.reading = false;
      clearConsoleErrors(p.body);
    }
    if (!restore && page() === 'consoles') p.el.scrollIntoView({ block: 'nearest' });
    if (switching) h.consoleChanged?.();
    return true;
  }
  function available(g) {
    if (page() === 'consoles') return ensure(g);
    const p = get(g.consoleId ?? g.vmid);
    // Only tabs in a visible companion may switch views from another page.
    if (open(p) && p !== expanded && g.type === p.g.type && g.vmid === p.g.vmid) return p;
  }
  function errors(g, { restore = false } = {}) {
    if (!g || !canReport(g)) return;
    const p = available(g);
    if (p) reveal(p, 'errors', restore);
  }
  async function files(g, incoming, { restore = false, directory } = {}) {
    if (document.fullscreenElement) await document.exitFullscreen();
    if (!h.user() || !g) return;
    const p = available(g);
    if (!p || !reveal(p, 'files', restore)) return;
    if (p.changing || p.tools.isBusy()) {
      if (incoming?.length) toast('Wait for the file operation to finish before dropping files.');
      else if (directory) toast('Wait for the current file operation before opening the terminal folder.');
      return;
    }
    if (restore || incoming?.length) directory = undefined;
    if (!incoming?.length && !directory && p.tools.getTarget()) return;
    if (directory && (p.tools.hasQueue() || p.tools.unsaved())) {
      toast('Finish or clear your current file changes before opening the terminal folder.');
      return;
    }
    const choice = targets.get(p.id);
    const saved =
      choice?.type === 'node'
        ? choice
        : choice &&
          h
            .guests()
            .find(
              (row) =>
                row.vmid === choice.vmid &&
                row.node === choice.node &&
                row.type === choice.type &&
                row.status === 'running',
            );
    const dest = incoming?.length || directory ? g : saved || g;
    p.changing = true;
    try {
      await p.tools.pick(dest, incoming, directory);
      if (get(p.id) !== p) return;
      const actual = p.tools.getTarget();
      if (actual && !incoming?.length) targets.set(p.id, actual);
    } finally {
      p.changing = false;
    }
  }
  function action(button) {
    const p = panelFor(button);
    if (!p) return;
    switch (button.dataset.action) {
      case 'returnFiles':
        return files(owner(p));
      case 'returnErrors':
        return errors(owner(p));
      case 'expandFiles':
        return h.go('files', { expanded: p.id });
      case 'expandErrors':
        return expandErrors(owner(p));
      case 'hideFiles':
        if (!canClose(p.id)) return;
        p.reading = false;
        clearConsoleErrors(p.body);
        p.files.hidden = p.logs.hidden = true;
        if (current === p) select(null);
        p.el.classList.remove('panel-current');
        desk.attach(p.id, null);
        buttons(p);
        const tile = card(p);
        if (tile && !tile.closest('[hidden]')) highlight(tile);
        else if (page() === 'files') highlight(expanded?.files || main);
    }
  }
  function update(expandId) {
    const next = page() === 'files' && expandId ? get(expandId) : null;
    const enteringFiles = page() === 'files' && (previousPage !== 'files' || next !== expanded);
    previousPage = page();
    if (expanded && expanded !== next) {
      expanded.el.insertBefore(expanded.files, expanded.logs);
      expanded.files.hidden = !onFiles(expanded);
      if (expanded.files.classList.contains('panel-current')) {
        current = open(expanded) ? expanded : null;
        highlight(current?.el || null);
      }
      expanded = null;
    }
    main.hidden = !mainPinned() && (page() !== 'files' || !!next);
    if (next && !expanded) {
      expanded = next;
      main.after(next.files);
      next.files.hidden = false;
    }
    if (enteringFiles) {
      select(null);
      highlight(next?.files || main);
    } else {
      select(open(current) ? current : null);
      reconcileFocus();
    }
    syncLogs();
  }
  function reconcileFocus() {
    if (current && !open(current)) select(null);
    const active = document.querySelector('.panel-current');
    if (active === main && mainPinned()) {
      highlight(main.closest('.ac-global'));
      select(null);
      return;
    }
    if (active && !active.closest('[hidden]')) return;
    if (page() === 'files') highlight(expanded?.files || main);
    else if (page() === 'consoles')
      highlight(current?.el || document.querySelector('.ac-tile:not([hidden])'));
    else highlight(current?.el || null);
  }
  function syncLogs() {
    for (const p of panes.values()) {
      const shown = open(p) && !p.logs.hidden && !onFiles(p);
      if (p.reading && !shown) {
        p.reading = false;
        clearConsoleErrors(p.body);
      } else if (shown && !p.reading) {
        p.reading = true;
        void showConsoleErrors(p.body, h, owner(p));
      }
    }
  }
  function reconcile(tiles) {
    for (const p of panes.values())
      if (!tiles.some((t) => t.vmid === p.id)) {
        dispose(p);
        targets.delete(p.id);
      }
    reconcileFocus();
    syncLogs();
  }
  function destroy() {
    for (const p of panes.values()) dispose(p, false);
    closing.clear();
    targets.clear();
    current = expanded = main = pendingInventory = previousPage = null;
  }
  return {
    mount,
    update,
    action,
    files,
    errors,
    destroy,
    canClose,
    reconcile,
    visibleFile,
    refreshFiles() {
      for (const p of panes.values())
        if (p.files.isConnected && !p.files.closest('[hidden]')) p.tools.files();
    },
    applyFileAccess(snapshot, id) {
      for (const p of panes.values()) p.tools.applyFileAccess(snapshot, id);
    },
    refreshFileAccess: () => Promise.all([...panes.values()].map(p => p.tools.refreshFileAccess())),
    filesBusy: () => [...panes.values()].some(p => p.tools.isBusy()),
    unsaved: () => [...panes.values()].some((p) => p.tools.unsaved() || p.tools.hasQueue()),
  };
}
