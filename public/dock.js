// Keys identify existing UI panes only. They never become Proxmox IDs.
export function pinKeyFor(button) {
  const panel = button.closest('.ac-companion');
  if (panel) return 'panel:' + panel.dataset.acFor;
  return button.dataset.id || button.closest('.ac-tile')?.dataset.acId || 'files';
}
export function pinChange(choice, id, side, mode = 'normal') {
  const ids = choice?.ids || [];
  if (side === 'none') {
    if (!ids.includes(id)) return choice;
    const left = ids.filter((key) => key !== id);
    return left.length ? { side: choice.side, ids: left } : null;
  }
  if (mode === 'pair') {
    const key = id.replace(/^panel:/, '');
    return { side, ids: [key, 'panel:' + key] };
  }
  if (ids.includes(id)) return { ...choice, side };
  if (!choice || choice.side !== side) return { side, ids: [id] };
  if (ids.length === 1) return { side, ids: [...ids, id] };
  if (mode === 'upper' || mode === 'lower')
    return { side, ids: mode === 'upper' ? [id, ids[1]] : [ids[0], id] };
  return choice;
}

// The pinned console stays in the same grid and retains its transport, canvas
// and scrollback. Only visibility and the surrounding workspace grid change.
export function createDock({
  desk,
  page,
  user,
  config,
  read,
  save,
  toast,
  i,
  ib,
  changed,
  jump,
  expanded = () => null,
  showFiles = () => {},
  goFiles = () => {},
}) {
  let splitter, split, holder, fileRoot;
  let choice = null,
    workspace,
    surface,
    bar,
    grip,
    compact,
    disposeEvents,
    size = 39,
    drag;
  const key = () => 'dock.width.' + user();
  const current = () => choice;
  const bounded = (value) => Math.min(62, Math.max(25, Math.round(value)));
  function resize(value, store = false) {
    size = bounded(value);
    workspace.style.setProperty('--dock-share', size + '%');
    grip.setAttribute('aria-valuenow', size);
    grip.setAttribute('aria-valuetext', size + '% of workspace, subject to minimum pane widths');
    if (store && config().persistWorkspace !== false) save(key(), size);
  }
  function endDrag(event) {
    if (!drag || (event && event.pointerId !== drag.id)) return;
    const { id } = drag;
    drag = null;
    workspace.classList.remove('sizing-dock');
    if (grip.hasPointerCapture?.(id)) grip.releasePointerCapture(id);
    resize(size, true);
  }
  function destroy() {
    endDrag();
    stopMove();
    disposeEvents?.abort();
    placeMain(-1);
    holder?.remove();
    splitter?.remove();
    holder = fileRoot = splitter = null;
    choice = workspace = surface = bar = grip = compact = disposeEvents = null;
  }
  function mount(el) {
    destroy();
    surface = el;
    workspace = el.closest('.workspace');
    compact = matchMedia('(max-width: 980px)');
    disposeEvents = new AbortController();
    const options = { signal: disposeEvents.signal };
    bar = document.createElement('div');
    bar.className = 'dock-bar';
    bar.hidden = true;
    bar.innerHTML = `<span>${i('Pin', 14)} Pinned</span><small></small>
       ${ib('swapDock', 'ArrowUpDown', 'Swap upper and lower panes')}
       ${ib('backToConsoles', 'Maximize2', 'Show in Consoles')}
       ${ib('flipDock', 'PanelLeft', 'Move pinned console')}
       ${ib('unpinConsole', 'PinOff', 'Unpin all without closing')}`;
    grip = document.createElement('div');
    grip.className = 'dock-divider';
    grip.hidden = true;
    grip.tabIndex = 0;
    grip.setAttribute('role', 'separator');
    grip.setAttribute('aria-orientation', 'vertical');
    grip.setAttribute('aria-controls', 'desk');
    grip.setAttribute('aria-valuemin', '25');
    grip.setAttribute('aria-valuemax', '62');
    grip.setAttribute('aria-label', 'Resize pinned area');
    grip.title = 'Drag or use the arrow keys to resize. Double-click to reset.';
    prepareMain();
    bindSplit(options);
    bindStack(options);
    surface.prepend(bar);
    surface.append(grip);
    const stored = config().persistWorkspace === false ? 39 : read(key(), 39);
    resize(Number.isFinite(stored) ? stored : 39);
    grip.addEventListener(
      'pointerdown',
      (ev) => {
        if (!choice || ev.button !== 0 || compact.matches || !ev.isPrimary || drag) return;
        ev.preventDefault();
        drag = { id: ev.pointerId, rect: workspace.getBoundingClientRect() };
        grip.setPointerCapture(ev.pointerId);
        workspace.classList.add('sizing-dock');
      },
      options,
    );
    grip.addEventListener(
      'pointermove',
      (ev) => {
        if (!drag || ev.pointerId !== drag.id) return;
        const { rect } = drag;
        const w = choice.side === 'left' ? ev.clientX - rect.left : rect.right - ev.clientX;
        if (rect.width > 0) resize((100 * w) / rect.width);
      },
      options,
    );
    for (const event of ['pointerup', 'lostpointercapture', 'pointercancel'])
      grip.addEventListener(event, endDrag, options);
    grip.addEventListener('dblclick', () => resize(39, true), options);
    grip.addEventListener(
      'keydown',
      (ev) => {
        if (!choice) return;
        const dir = choice.side === 'left' ? 1 : -1;
        const next = { ArrowLeft: size - dir * 3, ArrowRight: size + dir * 3, Home: 25, End: 62, Enter: 39 }[
          ev.key
        ];
        if (!Number.isFinite(next)) return;
        ev.preventDefault();
        resize(next, true);
      },
      options,
    );
    compact.addEventListener?.(
      'change',
      () => {
        endDrag();
        sync();
      },
      options,
    );
  }
  // Swap only the presentation order. Each client remains in its original node.
  function stackItems() {
    return Array.from(
      surface.querySelectorAll('.ac-grid > :is(.ac-tile,.ac-companion,.ac-global):not([hidden])'),
    );
  }
  let moving = null;
  function stopMove(e) {
    if (!moving || (e?.pointerId != null && moving.id !== e.pointerId)) return;
    const { id, handle, from, to, ready } = moving;
    moving = null;
    if (handle.hasPointerCapture?.(id)) handle.releasePointerCapture(id);
    from.classList.remove('stack-source');
    to.classList.remove('stack-target');
    if (e?.type === 'pointerup' && ready && surface.classList.contains('ac-dual')) action('swapDock');
  }
  function bindStack(options) {
    surface.addEventListener(
      'pointerdown',
      (e) => {
        if (
          !surface.classList.contains('ac-dual') ||
          moving ||
          e.button ||
          e.isPrimary === false ||
          document.fullscreenElement
        )
          return;
        if (e.target.closest('button,a,input,select,textarea,[contenteditable]')) return;
        const handle = e.target.closest('.ac-bar,.pane-bar');
        if (!handle) return;
        const from = handle.parentElement,
          to = stackItems().find((item) => item !== from);
        if (!to) return;
        e.preventDefault();
        handle.setPointerCapture(e.pointerId);
        moving = { handle, from, to, id: e.pointerId, start: e.clientY };
      },
      options,
    );
    surface.addEventListener(
      'pointermove',
      (e) => {
        if (!moving || moving.id !== e.pointerId) return;
        const { from, to, start } = moving;
        if (!moving.dragged && Math.abs(e.clientY - start) < 5) return;
        moving.dragged = true;
        const rect = to.getBoundingClientRect();
        moving.ready =
          e.clientY >= rect.top &&
          e.clientY <= rect.bottom &&
          e.clientX >= rect.left &&
          e.clientX <= rect.right;
        from.classList.add('stack-source');
        to.classList.toggle('stack-target', moving.ready);
      },
      options,
    );
    for (const event of ['pointerup', 'pointercancel', 'lostpointercapture'])
      surface.addEventListener(event, stopMove, options);
    window.addEventListener('blur', stopMove, options);
    window.addEventListener(
      'keydown',
      (e) => {
        if (moving && e.key === 'Escape') {
          e.preventDefault();
          stopMove();
        }
      },
      options,
    );
  }
  function swap() {
    const items = stackItems();
    const animate = !matchMedia('(prefers-reduced-motion: reduce)').matches;
    const tops = animate ? items.map((item) => item.getBoundingClientRect().top) : [];
    choice = { ...choice, ids: choice.ids.slice().reverse() };
    changed();
    if (animate)
      items.forEach((item, index) => {
        const offset = tops[index] - item.getBoundingClientRect().top;
        if (offset)
          item.animate?.([{ transform: 'translateY(' + offset + 'px)' }, { transform: 'translateY(0)' }], {
            duration: 175,
            easing: 'ease-out',
          });
      });
  }

  function setSplit(percent, store = false) {
    split = Math.max(25, Math.min(75, Math.round(percent)));
    surface.style.setProperty('--upper-share', split + '%');
    splitter.setAttribute('aria-valuenow', String(split));
    if (store && config().persistWorkspace !== false) save('dock.split.' + user(), split);
  }
  function bindSplit(options) {
    const grid = surface.querySelector('.ac-grid');
    splitter = document.createElement('div');
    splitter.className = 'dock-split';
    splitter.tabIndex = 0;
    splitter.hidden = true;
    splitter.setAttribute('role', 'separator');
    splitter.setAttribute('aria-orientation', 'horizontal');
    splitter.setAttribute('aria-valuemin', '25');
    splitter.setAttribute('aria-valuemax', '75');
    splitter.setAttribute('aria-label', 'Resize stacked panes');
    splitter.title = 'Drag or use arrow keys to resize. Double-click to reset.';
    grid.append(splitter);
    const saved = config().persistWorkspace === false ? 50 : read('dock.split.' + user(), 50);
    setSplit(Number.isFinite(saved) ? saved : 50);
    splitter.addEventListener(
      'keydown',
      (e) => {
        const next = { ArrowUp: split - 3, ArrowDown: split + 3, Home: 25, End: 75, Enter: 50 }[e.key];
        if (!Number.isFinite(next)) return;
        e.preventDefault();
        setSplit(next, true);
      },
      options,
    );
    splitter.addEventListener('dblclick', () => setSplit(50, true), options);
    splitter.addEventListener(
      'pointerdown',
      (e) => {
        if (e.button || e.isPrimary === false || splitter.hidden) return;
        e.preventDefault();
        splitter.setPointerCapture(e.pointerId);
        surface.classList.add('sizing-stack');
      },
      options,
    );
    splitter.addEventListener(
      'pointermove',
      (e) => {
        if (!splitter.hasPointerCapture(e.pointerId)) return;
        const box = grid.getBoundingClientRect();
        if (box.height) setSplit(((e.clientY - box.top) * 100) / box.height);
      },
      options,
    );
    splitter.addEventListener(
      'lostpointercapture',
      () => {
        surface.classList.remove('sizing-stack');
        setSplit(split, true);
      },
      options,
    );
  }
  function prepareMain() {
    fileRoot = workspace.querySelector('#files');
    holder = document.createElement('section');
    holder.className = 'ac-global file-split';
    holder.hidden = true;
    holder.innerHTML = `<div class="pane-bar"><span>${i('FolderOpen', 15)} File explorer</span><small></small>${ib('dockOptions', 'Pin', 'Pin file explorer', 'ac-pin', 'data-id="files"')}${ib('showMainFiles', 'Maximize2', 'Expand file explorer')}${ib('unpinMainFiles', 'X', 'Unpin file explorer')}</div>`;
    surface.querySelector('.ac-grid').append(holder);
  }
  function placeMain(slot) {
    if (!fileRoot) return;
    const visible = slot >= 0;
    holder.hidden = !visible;
    if (visible) holder.style.order = String(slot);
    if (visible === fileRoot.hasAttribute('data-dock-main')) return;
    if (!visible) delete fileRoot.dataset.dockMain;
    if (visible) {
      fileRoot.dataset.dockMain = 'true';
      holder.append(fileRoot);
      fileRoot.hidden = false;
      showFiles();
    } else {
      surface.after(fileRoot);
      fileRoot.hidden = true;
    }
  }
  const source = (id, tiles = desk.list()) => tiles.find((t) => String(t.vmid) === id.replace(/^panel:/, ''));
  function exists(id, tiles) {
    if (id === 'files') return !!fileRoot;
    const t = source(id, tiles);
    return id.startsWith('panel:') ? !!t?.panel : !!t;
  }
  function sync(tiles = desk.list()) {
    if (!surface || !user()) return;
    if (choice) {
      const ids = choice.ids.filter((id) => exists(id, tiles));
      if (ids.length !== choice.ids.length) choice = ids.length ? { side: choice.side, ids } : null;
    }
    const grid = page() === 'consoles';
    const ids = grid
      ? []
      : (choice?.ids || []).filter(
          (id) => page() !== 'files' || (id !== 'files' && id !== 'panel:' + expanded()),
        );
    const show = !!ids.length;
    if (!show) endDrag();
    if (ids.length !== 2) stopMove();
    if (show) workspace.dataset.dock = choice.side;
    else delete workspace.dataset.dock;
    surface.hidden = !grid && !show;
    surface.classList.toggle('ac-docked', show);
    surface.classList.toggle('ac-dual', ids.length === 2);
    bar.hidden = !show;
    grip.hidden = !show || compact.matches;
    splitter.hidden = ids.length !== 2 || compact.matches;
    bar.querySelector('[data-action=swapDock]').hidden = ids.length !== 2;
    placeMain(ids.indexOf('files'));
    if (show) {
      const label =
        ids.length === 2
          ? '2 panes'
          : ids[0] === 'files'
            ? 'File explorer'
            : source(ids[0], tiles)?.name || '';
      if (bar.querySelector('small').textContent !== label) bar.querySelector('small').textContent = label;
      const move = bar.querySelector('[data-action=flipDock]');
      const other = choice.side === 'left' ? 'right' : 'left';
      move.hidden = compact.matches;
      move.title = 'Move pinned panes to the ' + other;
      move.setAttribute('aria-label', move.title);
      move.dataset.to = other;
      const reveal = bar.querySelector('[data-action=backToConsoles]');
      reveal.title = ids[0] === 'files' ? 'Expand file explorer' : 'Show in Consoles';
      reveal.setAttribute('aria-label', reveal.title);
    }
    for (const b of workspace.querySelectorAll('.ac-pin')) {
      const key = pinKeyFor(b);
      const side = choice?.ids.includes(key) ? choice.side : '';
      if (b.dataset.side === side) continue;
      b.dataset.side = side;
      const label = key.startsWith('panel:') ? 'panel' : key === 'files' ? 'file explorer' : 'console';
      b.title = side ? 'Pinned ' + side + ' · Pin options' : 'Pin ' + label;
      b.setAttribute('aria-pressed', String(!!side));
      b.setAttribute('aria-haspopup', 'menu');
      b.setAttribute('aria-label', b.title);
      b.innerHTML = i(side ? 'PinOff' : 'Pin', 16);
    }
    desk.dockView(show ? ids : null);
  }
  function pin(id, side, quiet = false, mode = 'normal') {
    id = String(id);
    if (!user() || !['left', 'right', 'none'].includes(side) || !exists(id)) return;
    const paired = id.startsWith('panel:') ? id.slice(6) : 'panel:' + id;
    if (mode === 'pair' && !exists(paired)) return;
    const next = pinChange(choice, id, side, mode);
    if (next === choice) return;
    endDrag();
    choice = next;
    if (!quiet) {
      workspace.closest('.layout')?.classList.remove('open');
      workspace.querySelector('header .mobile')?.setAttribute('aria-expanded', 'false');
    }
    changed();
    if (!quiet)
      toast(
        side === 'none'
          ? 'Unpinned · Session kept open'
          : (choice.ids.length === 2 ? 'Two panes pinned' : 'Pinned') +
              (compact.matches ? ' above other pages' : ' ' + side) +
              (page() === 'consoles' ? ' · Open another page to view' : ''),
      );
  }
  function action(action) {
    if (!choice) return;
    if (action === 'backToConsoles') {
      const first = choice.ids.find(
        (id) => page() !== 'files' || (id !== 'files' && id !== 'panel:' + expanded()),
      );
      return first === 'files' ? goFiles() : jump((first || choice.ids[0]).replace(/^panel:/, ''));
    }
    if (action === 'unpinConsole') choice = null;
    else if (action === 'flipDock') choice = { ...choice, side: choice.side === 'left' ? 'right' : 'left' };
    else if (action === 'swapDock' && choice.ids.length === 2) return swap();
    else return;
    changed();
  }
  function restore(ids, side) {
    if (!user() || !['left', 'right'].includes(side)) return;
    const kept = [...new Set(ids)].filter((id) => typeof id === 'string' && exists(id)).slice(0, 2);
    if (kept.length) {
      choice = { side, ids: kept };
      changed();
    }
  }
  return { mount, destroy, sync, pin, current, action, restore };
}
