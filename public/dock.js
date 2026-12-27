// The pinned console stays in the same grid and retains its transport, canvas
// and scrollback. Only visibility and the surrounding workspace grid change.
export function createDock({ desk, page, user, config, read, save, toast, i, ib, changed, jump }) {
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
  const present = (id, tiles = desk.list()) => tiles.find((t) => String(t.vmid) === String(id));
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
    disposeEvents?.abort();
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
       ${ib('backToConsoles', 'Maximize2', 'Show in Consoles')}
       ${ib('flipDock', 'PanelLeft', 'Move pinned console')}
       ${ib('unpinConsole', 'PinOff', 'Unpin without closing')}`;
    grip = document.createElement('div');
    grip.className = 'dock-divider';
    grip.hidden = true;
    grip.tabIndex = 0;
    grip.setAttribute('role', 'separator');
    grip.setAttribute('aria-orientation', 'vertical');
    grip.setAttribute('aria-controls', 'desk');
    grip.setAttribute('aria-valuemin', '25');
    grip.setAttribute('aria-valuemax', '62');
    grip.setAttribute('aria-label', 'Resize pinned console');
    grip.title = 'Drag or use the arrow keys to resize. Double-click to reset.';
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
  function sync(tiles = desk.list()) {
    if (!surface || !user()) return;
    const tile = choice && present(choice.id, tiles);
    if (!tile) choice = null;
    const grid = page() === 'consoles',
      show = !!tile && !grid;
    // Reconcile on a close or history transition without rerendering a report.
    if (!show) endDrag();
    if (show) workspace.dataset.dock = choice.side;
    else delete workspace.dataset.dock;
    surface.hidden = !grid && !show;
    surface.classList.toggle('ac-docked', show);
    bar.hidden = !show;
    grip.hidden = !show || compact.matches;
    if (show) {
      const label = tile.type === 'node' ? tile.node : 'ID ' + tile.machineId + ' · ' + tile.node;
      if (bar.querySelector('small').textContent !== label) bar.querySelector('small').textContent = label;
      const move = bar.querySelector('[data-action=flipDock]');
      const other = choice.side === 'left' ? 'right' : 'left';
      move.hidden = compact.matches;
      move.title = 'Move console to the ' + other;
      move.setAttribute('aria-label', move.title);
      move.dataset.to = other;
    }
    desk.dockView(show ? choice.id : null);
  }
  function pin(id, side, quiet = false) {
    if (!user() || !['left', 'right', 'none'].includes(side) || !present(id)) return;
    if (side === 'none' && String(id) !== choice?.id) return;
    endDrag();
    choice = side === 'none' ? null : { id: String(id), side };
    if (!quiet) {
      workspace.closest('.layout')?.classList.remove('open');
      workspace.querySelector('header .mobile')?.setAttribute('aria-expanded', 'false');
    }
    changed();
    if (!quiet)
      toast(
        !choice
          ? 'Unpinned · Still open in Consoles'
          : compact.matches
            ? 'Pinned above other pages'
            : page() === 'consoles'
              ? 'Pinned ' + side + ' · Open another page to work alongside it'
              : 'Console pinned ' + side,
      );
  }
  function action(action) {
    if (!choice) return;
    if (action === 'backToConsoles') return jump(choice.id);
    if (action === 'unpinConsole') return pin(choice.id, 'none');
    if (action === 'flipDock') return pin(choice.id, choice.side === 'left' ? 'right' : 'left');
  }
  return { mount, destroy, sync, pin, current, action };
}
