import { dismissDialog } from './motion.js';
import { icon } from './icons.js';

let menu, question, installed;

function outside(dialog, event) {
  if (event.target !== dialog) return false;
  const { top, bottom, left, right } = dialog.getBoundingClientRect();
  return event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom;
}

export function dismissDialogs() {
  menu?.();
  question?.(false);
}

const actions = {
  'Sign out': 'Sign out',
  'Upload and mount': 'Upload and mount',
  Upload: 'Upload',
  Mount: 'Mount',
  Eject: 'Eject',
  Replace: 'Replace file',
  Create: 'Create file',
  Clear: 'Clear queue',
  Move: 'Move',
  Copy: 'Copy',
  Discard: 'Discard changes',
};

export async function ask(message, options = {}) {
  if (question) return false;
  const dialog = document.createElement('dialog');
  if (!dialog.showModal) return !options.form && !!globalThis.confirm?.(message);
  menu?.();
  const verb = Object.keys(actions).find((v) => message.startsWith(v + ' '));
  const label = options.confirmLabel || actions[verb] || 'Continue';
  const danger = options.danger ?? ['Discard', 'Sign out', 'Replace', 'Clear'].includes(verb);
  dialog.className = 'atlas-ask';
  dialog.setAttribute('aria-labelledby', 'atlas-question');
  dialog.setAttribute('aria-describedby', 'atlas-message');
  dialog.innerHTML = `<div class="modalhead">${icon(danger ? 'TriangleAlert' : 'FolderOpen', 19)}
    <h2 id="atlas-question"></h2><button class="ib" aria-label="Close" type="button">${icon('X')}</button></div>
    <div class="modalbody"><div id="atlas-message"></div>
    <div class="power"><button type="button" class="thin" autofocus></button>
    <button type="button" class="primary"></button></div></div>`;
  dialog.classList.toggle('atlas-danger', danger);
  dialog.querySelector('h2').textContent = options.title || (verb ? actions[verb] : 'Confirm action');
  const content = dialog.querySelector('#atlas-message');
  for (const text of message.split('\n\n')) {
    const p = document.createElement('p');
    p.textContent = text;
    content.append(p);
  }
  const [close, cancel, accept] = dialog.querySelectorAll('button');
  if (options.form) {
    content.after(options.form);
    options.form.onsubmit = event => {
      event.preventDefault();
      accept.click();
    };
  }
  cancel.textContent = options.cancelLabel || 'Cancel';
  accept.textContent = label;
  document.body.append(dialog);
  return new Promise((resolve) => {
    const finish = (result) => {
      if (question !== finish) return;
      question = null;
      dismissDialog(dialog);
      resolve(result);
    };
    question = finish;
    cancel.onclick = close.onclick = dialog.onclose = () => finish(false);
    accept.onclick = () => {
      if (!options.form || options.form.reportValidity()) finish(true);
    };
    dialog.onclick = (e) => {
      if (outside(dialog, e)) finish(false);
    };
    dialog.oncancel = (e) => {
      e.preventDefault();
      finish(false);
    };
    dialog.showModal();
  });
}

// Leave the original select in the form. Its label, current value, disabled
// state and input/change handlers stay authoritative across inventory updates.
export function installDialogs() {
  if (installed || !document.createElement('dialog').showModal) return;
  installed = true;
  document.documentElement.classList.add('atlas-controls');
  function source(e) {
    // A second modal cannot open while a confirmation owns the form.
    if (question) return;
    const s =
      e.target.closest?.('select') || e.target.closest?.('.select, .ac-config .setting')?.querySelector('select');
    if (s && !s.multiple && s.size < 2 && !s.matches(':disabled') && s.options.length) return s;
  }
  document.addEventListener(
    'mousedown',
    (e) => {
      if (!e.button && source(e)) e.preventDefault();
    },
    true,
  );
  document.addEventListener(
    'click',
    (e) => {
      const s = source(e);
      if (!s || e.button) return;
      e.preventDefault();
      e.stopPropagation();
      openMenu(s);
    },
    true,
  );
  document.addEventListener(
    'keydown',
    (e) => {
      const s = source(e);
      if (!s || e.ctrlKey || e.metaKey || e.isComposing) return;
      const printable = !e.altKey && e.key.length === 1 && e.key !== ' ';
      if (!printable && ![' ', 'Enter', 'F4', 'ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
      e.preventDefault();
      e.stopPropagation();
      openMenu(s, printable ? e.key : '', e.altKey ? '' : e.key);
    },
    true,
  );
}

function labelOf(select) {
  const label = select.labels?.[0]?.cloneNode(true);
  label?.querySelector('select')?.remove();
  return select.getAttribute('aria-label') || label?.textContent.trim() || 'Choose an option';
}

function openMenu(select, initial = '', key = '') {
  if (question || menu || select.matches(':disabled')) return;
  const terminal = select.classList.contains('ac-target');
  const machine = terminal || select.dataset.part === 'fileGuest' || select.id === 'fileGuest';
  const pane = machine ? select.closest(terminal ? '.ac-tile' : '.xf-pane') : null;
  const grid = pane?.closest(terminal ? '.ac-grid' : '.xf-grid');
  const search = machine || select.options.length >= 8;
  const dialog = document.createElement('dialog');
  dialog.className = terminal ? 'atlas-menu ac-menu' : 'atlas-menu';
  const label = labelOf(select);
  dialog.setAttribute('aria-label', label);
  dialog.innerHTML = `${
    search
      ? `<div class="atlas-find">${icon('Search', 17)}
    <input type="search" role="combobox" aria-expanded="true" aria-autocomplete="list" aria-controls="atlas-options"
    placeholder="${machine ? 'Find a machine by name or ID' : 'Search options'}" autocomplete="off" spellcheck="false"></div>`
      : ''
  }
    <div id="atlas-options" role="listbox" tabindex="0"></div>`;
  const input = dialog.querySelector('input');
  const list = dialog.querySelector('[role=listbox]');
  list.setAttribute('aria-label', label);
  input?.setAttribute('aria-label', machine ? 'Find a machine by name or ID' : 'Search ' + label);
  const owner = select.closest('dialog');
  const hooks = new window.AbortController();
  const listen = (el, event, handler) => el?.addEventListener(event, handler, { signal: hooks.signal });
  let rows = [],
    active,
    prefix = initial.toLowerCase(),
    typed = Date.now();

  function position() {
    const box = select.getBoundingClientRect();
    const vp = window.visualViewport;
    const width = vp?.width || window.innerWidth;
    const height = vp?.height || window.innerHeight;
    const x = vp?.offsetLeft || 0,
      y = vp?.offsetTop || 0;
    // A top-layer dialog escapes the pane's clipping and scroll container.
    // Keep it inside the visible pane even as the grid splits or reflows.
    let start = x + 10,
      end = x + width - 10,
      top = y + 10,
      bottom = y + height - 10;
    for (const area of [grid, pane]) {
      const rect = area?.getBoundingClientRect();
      if (!rect?.width || !rect.height) continue;
      start = Math.max(start, rect.left + 5);
      end = Math.min(end, rect.right - 5);
      top = Math.max(top, rect.top + 5);
      bottom = Math.min(bottom, rect.bottom - 5);
    }
    if (pane && box.width && (end <= start || bottom <= top ||
        box.right < start || box.left > end || box.bottom < top || box.top > bottom))
      return close();
    const ideal = Math.max(box.width + 2, terminal ? 372 : machine ? 330 : search ? 252 : 176);
    const w = Math.min(end - start, pane ? 520 : Infinity, ideal);
    const above = box.top - top - 7,
      below = bottom - box.bottom - 7;
    const up = below < Math.min(330, select.options.length * 38 + 18 + (search ? 48 : 0)) && above > below;
    const room = up ? above : below;
    const overlap = room < 165;
    const left = pane || box.left - 1 + w <= end ? box.left - 1 : box.right - w + 1;
    dialog.style.width = w + 'px';
    dialog.style.left = Math.max(start, Math.min(left, end - w)) + 'px';
    dialog.style.maxHeight = Math.min(430, overlap ? bottom - top : room) + 'px';
    dialog.style.top = (overlap ? top : up ? box.top - dialog.offsetHeight - 7 : box.bottom + 7) + 'px';
    reveal();
  }
  function reveal() {
    if (!active) return;
    const a = active.getBoundingClientRect(),
      b = list.getBoundingClientRect();
    if (a.top < b.top + 4) list.scrollTop -= b.top - a.top + 5;
    else if (a.bottom > b.bottom - 4) list.scrollTop += a.bottom - b.bottom + 5;
  }
  function highlight(row) {
    active?.classList.remove('is-active');
    active = row;
    for (const control of [list, input]) {
      if (row) control?.setAttribute('aria-activedescendant', row.id);
      else control?.removeAttribute('aria-activedescendant');
    }
    row?.classList.add('is-active');
    reveal();
  }
  function render() {
    rows = [];
    list.replaceChildren();
    const query = input?.value.trim().toLowerCase() || '';
    let group, parent, selected;
    for (const option of select.options) {
      const g = option.closest('optgroup');
      const name = option.label;
      if (option.hidden || g?.hidden || ![name, g?.label, option.value].join(' ').toLowerCase().includes(query))
        continue;
      if (group !== g) {
        group = g;
        parent = list;
        if (g) {
          parent = document.createElement('div');
          parent.setAttribute('role', 'group');
          parent.setAttribute('aria-label', g.label);
          const title = document.createElement('div');
          title.className = 'atlas-section';
          title.setAttribute('aria-hidden', 'true');
          title.textContent = g.label;
          parent.append(title);
          list.append(parent);
        }
      }
      const row = document.createElement('div');
      row.id = 'atlas-option-' + option.index;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(option.selected));
      row.dataset.index = option.index;
      row.title = name;
      const parts = terminal && option.dataset.kind
        ? [name, option.dataset.name, option.dataset.kind]
        : machine && name.match(/^(.*?) · (LXC \d+|VM \d+|Host)( · [\w.-]+)?$/);
      const symbol = !parts
        ? 'Boxes'
        : parts[2] === 'Host'
          ? 'Server'
          : parts[2].startsWith('VM')
            ? 'Monitor'
            : 'Box';
      row.innerHTML = `${machine ? icon(symbol, 16) : ''}<span></span>${parts ? '<small></small>' : ''}${icon('Check', 16)}`;
      row.querySelector('span').textContent = parts ? parts[1] + (parts[3] || '') : name;
      if (terminal) {
        row.dataset.symbol = symbol;
        row.setAttribute('aria-label', name);
        if (option.dataset.detail) {
          const detail = document.createElement('small');
          detail.textContent = option.dataset.detail;
          row.querySelector('span').append(detail);
        }
      }
      if (parts) row.querySelector(':scope > small').textContent = parts[2];
      (parent || list).append(row);
      if (option.disabled || g?.disabled) row.setAttribute('aria-disabled', 'true');
      else {
        rows.push(row);
        if (option.selected) selected = row;
      }
    }
    if (!list.childElementCount) {
      const empty = document.createElement('div');
      empty.className = 'atlas-none';
      empty.setAttribute('role', 'status');
      empty.textContent = machine ? 'No matching machines' : 'No matching options';
      list.append(empty);
    }
    highlight(selected || rows[0]);
    position();
  }
  function close() {
    if (menu !== close) return;
    menu = null;
    observer.disconnect();
    resize?.disconnect();
    hooks.abort();
    select.removeAttribute('aria-expanded');
    select.removeAttribute('aria-controls');
    dismissDialog(dialog);
    if (select.isConnected) select.focus({ preventScroll: true });
  }
  function commit(row) {
    if (!row || !rows.includes(row) || !select.isConnected || select.matches(':disabled')) return;
    const option = select.options[Number(row.dataset.index)];
    if (!option || option.disabled || option.closest('optgroup')?.disabled) return;
    close();
    if (option.selected) return;
    select.selectedIndex = option.index;
    select.dispatchEvent(new window.Event('input', { bubbles: true }));
    select.dispatchEvent(new window.Event('change', { bubbles: true }));
    const next = select.id && document.getElementById(select.id);
    if (next && !select.isConnected && document.activeElement === document.body)
      next.focus({ preventScroll: true });
  }
  function jump(key) {
    const n = rows.indexOf(active);
    const step = Math.max(1, Math.floor(list.clientHeight / 38) - 1);
    const dest = {
      ArrowDown: n + 1,
      ArrowUp: n - 1,
      Home: 0,
      End: rows.length - 1,
      PageDown: n + step,
      PageUp: n - step,
    }[key];
    if (!Number.isInteger(dest)) return false;
    highlight(rows[Math.max(0, Math.min(rows.length - 1, dest))]);
    return true;
  }
  const typeAhead = () => highlight(rows.find((row) => row.title.toLowerCase().startsWith(prefix)) || active);
  const observer = new window.MutationObserver((changes) => {
    if (!select.isConnected || select.matches(':disabled') || select.closest('[hidden]')) return close();
    if (changes.some((change) => select.contains(change.target))) render();
  });
  dialog.onkeydown = (e) => {
    if (e.isComposing) return;
    e.stopPropagation();
    const editing = e.target === input;
    if (e.key === 'Escape' || e.key === 'Tab') {
      if (e.key === 'Escape') e.preventDefault();
      close();
      return;
    }
    if (e.key === 'Enter' || (!editing && e.key === ' ')) {
      e.preventDefault();
      commit(active);
    } else if (!(editing && ['Home', 'End'].includes(e.key)) && jump(e.key)) e.preventDefault();
    else if (!editing && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      if (input) {
        input.value += e.key;
        input.focus({ preventScroll: true });
        render();
      } else {
        prefix = (Date.now() - typed > 700 ? '' : prefix) + e.key.toLowerCase();
        typed = Date.now();
        typeAhead();
      }
    }
  };
  list.onclick = (e) => commit(e.target.closest('[role=option]'));
  dialog.onclick = (e) => {
    if (outside(dialog, e)) close();
  };
  dialog.oncancel = (e) => {
    e.preventDefault();
    close();
  };
  dialog.onclose = close;
  if (input) {
    input.value = initial;
    input.oninput = render;
  }
  const resize = pane && window.ResizeObserver ? new window.ResizeObserver(position) : null;
  menu = close;
  select.focus({ preventScroll: true });
  select.setAttribute('aria-expanded', 'true');
  select.setAttribute('aria-controls', 'atlas-options');
  // Put autofocus on the list before showModal on touch devices. Focusing
  // the search field first would cover many of the options with the keyboard.
  const focus = input && (!window.matchMedia?.('(pointer:coarse)').matches || initial) ? input : list;
  focus.autofocus = true;
  document.body.append(dialog);
  dialog.showModal();
  render();
  if (menu !== close) return;
  if (!input && initial) typeAhead();
  if (key) jump(key);
  focus.focus({ preventScroll: true });
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['disabled', 'selected', 'hidden', 'label'],
  });
  listen(owner, 'close', close);
  if (pane) {
    for (const element of [select, pane, grid]) {
      if (!element) continue;
      resize?.observe(element);
      listen(element, 'scroll', position);
    }
    for (const animation of pane.getAnimations?.() || [])
      animation.finished.then(() => { if (menu === close) position(); }, () => {});
  }
  listen(window, 'resize', position);
  listen(window.visualViewport, 'resize', position);
  listen(window.visualViewport, 'scroll', position);
}
