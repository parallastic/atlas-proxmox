import { pageHelp } from './page-help.js';
import { createTools } from './tools.js';
import { createManagement } from './management.js';
import { chooseExplorer } from './explorer-picker.js';
import { capturePanes, reveal } from './motion.js';

const maxPanes = 12;
const sameTarget = (a, b) => a && a.node === b.node && a.type === b.type && a.vmid === b.vmid;

// A pane keeps its own session, draft, upload queue and history for its entire
// lifetime. The visual order never determines which connection handles a request.
export function createExplorers(h) {
  const panes = [];
  const closing = new Map();
  const fileClipboard = h.fileClipboard || {};
  const management = createManagement(h);
  let root, grid, active, inventory, refreshPicker, moving, drag, hot;

  function activate(p) {
    if (!p || active === p) return;
    active?.el.classList.remove('xf-active');
    active = p;
    p.el.classList.add('xf-active');
    h.filePaneChanged?.();
  }
  function mount(el) {
    root = el;
    root.innerHTML = `<div class="title ex-title xf-title"><div><div class="page-label"><h1>File explorer</h1>${pageHelp('files')}</div>
      <div class="sub">Drag files between explorers to copy them. Drag a pane’s number to reorder.</div></div>
      ${h.personal ? '<button type="button" class="thin" data-xf-layouts>Layouts</button>' : ''}
      <button type="button" class="primary" data-xf-add>${h.i('Plus', 16)}Add explorer</button></div>
      <div class="xf-grid"></div>`;
    grid = root.querySelector('.xf-grid');
    root.querySelector('[data-xf-add]').onclick = async () => {
      const refresh = await chooseExplorer(h, panes, add, maxPanes);
      if (!refresh) return;
      refreshPicker = refresh;
      h.overlay.addEventListener('close', () => {
        if (refreshPicker === refresh) refreshPicker = null;
      }, { once: true });
    };
    if (h.personal) root.querySelector('[data-xf-layouts]').onclick = () => h.personal.layouts(panes, add, maxPanes);
    add();
  }
  function controls() {
    grid.dataset.count = String(panes.length);
    root.querySelector('[data-xf-add]').disabled = panes.length >= maxPanes;
    panes.forEach(({ el }, index) => {
      const n = index + 1;
      const grip = el.querySelector('.xf-number');
      grip.textContent = n;
      grip.setAttribute('aria-label', 'Reorder explorer ' + n);
      const close = el.querySelector('[data-xf-close]');
      close.hidden = panes.length === 1;
      close.setAttribute('aria-label', 'Close explorer ' + n);
      el.setAttribute('aria-label', 'Explorer ' + n);
    });
  }
  function focus(p) {
    p.el.scrollIntoView?.({
      block: 'nearest',
      behavior: globalThis.matchMedia?.('(prefers-reduced-motion: no-preference)').matches
        ? 'smooth'
        : 'instant',
    });
    const target =
      p.el.querySelector('.filelist, [data-part=editor], [data-part=guestLogin] input') ||
      p.el.querySelector('[data-part=fileGuest]:enabled, .xf-number');
    target?.focus({ preventScroll: true });
  }
  function close(p) {
    if (!panes.includes(p) || panes.length === 1) return;
    if (p.tools.isBusy()) return h.toast('Wait for the file operation to finish.');
    if (p.tools.unsaved()) return h.toast('Save or discard your file changes first.');
    if (p.tools.hasQueue()) return h.toast('Upload or clear the queued files first.');
    clear();
    const animate = capturePanes(grid);
    const index = panes.indexOf(p);
    panes.splice(index, 1);
    if (active === p) activate(panes[Math.min(index, panes.length - 1)]);
    if (p.tools.usesChannel()) {
      const done = h
        .request('/api/sftp/close', p.channel ? { pane: p.channel } : {})
        .catch(() => {})
        .finally(() => {
          if (closing.get(p.channel) === done) closing.delete(p.channel);
        });
      closing.set(p.channel, done);
    }
    p.tools.destroy();
    p.el.remove();
    controls();
    animate?.();
    focus(active);
  }
  function swap(from, to) {
    const a = panes.indexOf(from),
      b = panes.indexOf(to);
    if (a < 0 || b < 0 || a === b) return;
    const animate = capturePanes(grid);
    [panes[a], panes[b]] = [to, from];
    const marker = document.createComment('swap');
    from.el.replaceWith(marker);
    to.el.replaceWith(from.el);
    marker.replaceWith(to.el);
    controls();
    activate(from);
    animate?.();
  }
  function clearHot() {
    hot?.classList.remove('xf-target');
    hot = null;
  }
  function mark(el) {
    if (hot === el) return;
    clearHot();
    hot = el;
    hot?.classList.add('xf-target');
  }
  function clear() {
    moving?.p.el.classList.remove('xf-lifting');
    drag?.p.el.classList.remove('xf-sending');
    moving = drag = null;
    clearHot();
  }
  function wireBar(p) {
    const bar = p.el.querySelector('.ex-title');
    bar.firstElementChild.remove();
    bar.insertAdjacentHTML(
      'afterbegin',
      '<button type="button" class="xf-number" title="Drag to swap explorers, or use Alt and the arrow keys"></button>',
    );
    bar.insertAdjacentHTML(
      'beforeend',
      `<button type="button" class="ib" title="Close explorer" data-xf-close>${h.i('X', 16)}</button>`,
    );
    bar.querySelector('[data-xf-close]').onclick = () => close(p);
    bar.addEventListener('keydown', e => {
      if (!e.target.matches('.xf-number') || !e.altKey || !['ArrowLeft', 'ArrowRight'].includes(e.key))
        return;
      e.preventDefault();
      e.stopPropagation();
      const other = panes[panes.indexOf(p) + (e.key === 'ArrowLeft' ? -1 : 1)];
      if (other) {
        swap(p, other);
        e.target.focus();
      }
    });
    bar.addEventListener('pointerdown', e => {
      if (
        e.button !== 0 ||
        panes.length < 2 ||
        e.target.closest('.select,[data-part=methods],[data-xf-close]')
      )
        return;
      e.preventDefault();
      bar.setPointerCapture(e.pointerId);
      moving = { p, x: e.clientX, y: e.clientY };
    });
    const other = e =>
      panes.find(q => q !== p && q.el.contains(document.elementFromPoint(e.clientX, e.clientY)));
    bar.addEventListener('pointermove', e => {
      if (moving?.p !== p || !bar.hasPointerCapture(e.pointerId)) return;
      if (Math.hypot(moving.x - e.clientX, moving.y - e.clientY) < 5) return;
      p.el.classList.add('xf-lifting');
      mark(other(e)?.el);
    });
    bar.addEventListener('pointerup', e => {
      if (moving?.p !== p || !bar.hasPointerCapture(e.pointerId)) return;
      const destination = other(e);
      bar.releasePointerCapture(e.pointerId);
      clear();
      if (destination) swap(p, destination);
      bar.querySelector('.xf-number').focus({ preventScroll: true });
    });
    bar.addEventListener('lostpointercapture', () => {
      if (moving?.p === p) clear();
    });
  }
  function wireFiles(p) {
    const { el, tools } = p;
    el.addEventListener('dragstart', e => {
      const row = e.target.closest('.filerow[draggable=true]');
      if (!row || !e.dataTransfer) return;
      const source = tools.dragSource(row.dataset.key);
      if (!source) return e.preventDefault();
      drag = { p, source };
      e.dataTransfer.effectAllowed = 'copyMove';
      e.dataTransfer.setData('application/x-atlas-file', String(row.dataset.key));
      el.classList.add('xf-sending');
    });
    el.addEventListener('dragend', clear);
    el.addEventListener('dragleave', e => {
      if (!el.contains(e.relatedTarget)) clearHot();
    });
    for (const type of ['dragover', 'drop'])
      el.addEventListener(type, e => {
        // In-pane moves and uploads from the system stay with createTools.
        if (!drag || drag.p === p || !e.dataTransfer || e.defaultPrevented) return;
        e.preventDefault();
        const sub = e.target.closest('[data-folder]');
        const folder = sub?.dataset.folder;
        const ready = tools.acceptsDrop(folder) && !document.querySelector('dialog[open]');
        if (type === 'dragover') {
          if (!drag.source.regular && !drag.warned) {
            drag.warned = true;
            h.toast('Only individual files can be copied between explorers.');
          }
          mark(ready && drag.source.regular ? sub || el : null);
          e.dataTransfer.dropEffect = ready && drag.source.regular ? 'copy' : 'none';
          return;
        }
        const { source } = drag;
        clear();
        if (!ready) return h.toast(tools.needsReconnect()
          ? 'Reconnect the destination explorer before copying files.'
          : 'Open a writable destination folder first.');
        activate(p);
        tools.dropFiles(source, folder);
      });
  }
  async function request(p, path, body, key) {
    if (!panes.includes(p)) throw Error('File pane closed.');
    if (path === '/api/sftp/targets') {
      if (!inventory || inventory.key !== key) {
        const task = h.request(path, {}).finally(() => {
          if (inventory?.task === task) inventory = null;
        });
        inventory = { key, task };
      }
      return inventory.task;
    }
    if (!path.startsWith('/api/sftp/')) return h.request(path, body);
    // Do not let a late close from a formerly occupied slot tear down its replacement.
    if (closing.has(p.channel)) await closing.get(p.channel);
    if (!panes.includes(p)) throw Error('File pane closed.');
    return h.request(path, p.channel ? { ...body, pane: p.channel } : body);
  }
  function add(target, directory) {
    if (!grid || panes.length >= maxPanes) return;
    const first = panes.length === 0;
    const animate = first ? null : capturePanes(grid);
    const used = new Set(panes.map(p => p.slot));
    let slot = 0;
    while (used.has(slot)) slot++;
    const el = document.createElement('section');
    const p = { el, slot, channel: slot ? 'explorer-' + slot : '' };
    el.className = 'file-root xf-pane';
    grid.append(el);
    panes.push(p);
    p.tools = createTools({
      ...h,
      fileClipboard,
      management,
      fileSuffix: slot ? '-explorer-' + slot : '',
      multipleExplorers: () => panes.length > 1,
      isActivePane: () => active === p,
      request: (path, body, key) => request(p, path, body, key),
      fileNavChanged: () => {
        if (p === active) h.fileNavChanged?.();
      },
      folderShown: reveal,
    });
    p.tools.mount(el);
    wireBar(p);
    wireFiles(p);
    for (const type of ['pointerdown', 'focusin', 'mousedown', 'pointerover'])
      el.addEventListener(
        type,
        e => {
          if (
            type === 'pointerover' &&
            (e.buttons ||
              e.pointerType === 'touch' ||
              el.contains(e.relatedTarget) ||
              document.querySelector('dialog[open]') ||
              document.activeElement?.matches('input,textarea,select,[contenteditable]'))
          )
            return;
          activate(p);
        },
        true,
      );
    controls();
    activate(p);
    animate?.();
    if (target) {
      focus(p);
      p.ready = p.tools.pick(target, [], directory).then(() => {
        if (
          p === active &&
          !el.closest('[hidden]') &&
          !document.querySelector('dialog[open]') &&
          (document.activeElement === document.body ||
            document.activeElement === el.querySelector('.xf-number'))
        )
          focus(p);
      });
    }
    return p;
  }
  async function pick(g, openExtra = false) {
    if (!g || !grid) return;
    if (openExtra) {
      const p = add(g);
      if (!p) return h.toast('Close an explorer to open another one.');
      return p.ready;
    }
    const p = panes.find(p => sameTarget(p.tools.getTarget(), g)) || active;
    activate(p);
    focus(p);
    return p.tools.pick(g);
  }
  function destroy() {
    clear();
    management.destroy();
    panes[0]?.tools.clearTransfer();
    for (const p of panes.splice(0)) p.tools.destroy();
    root?.replaceChildren();
    inventory = refreshPicker = active = root = grid = null;
    closing.clear();
  }
  return {
    mount,
    pick,
    destroy,
    files() {
      panes.forEach(p => p.tools.files());
      refreshPicker?.();
    },
    users: management.users,
    inspect: management.inspect,
    fileDepth: () => active?.tools.fileDepth() || 0,
    canNavigateFiles: delta => active?.tools.canNavigateFiles(delta),
    navFiles: delta => active?.tools.navFiles(delta),
    applyFileAccess: (...args) => panes.forEach(p => p.tools.applyFileAccess(...args)),
    unsaved: () => panes.some(p => p.tools.unsaved() || p.tools.hasQueue()),
  };
}
