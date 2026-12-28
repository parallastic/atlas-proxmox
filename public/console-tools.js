import { icon } from './icons.js';
import { setDisabled } from './page-help.js';

let loading;
const encoder = new TextEncoder();
const ascii = [];
const inputLimit = 16 * 1024;
const pasteLimit = 32 * 1024;
const ackInterval = 128 * 1024;

function inputBytes(data, binary) {
  // Reuse the same immutable byte for ordinary keystrokes across all panes.
  if (data.length === 1 && data.charCodeAt(0) < 128) {
    const code = data.charCodeAt(0);
    return (ascii[code] ??= Uint8Array.of(code));
  }
  if (!binary) return encoder.encode(data);
  // xterm's legacy binary mouse reports already contain one byte per character.
  const bytes = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) bytes[i] = data.charCodeAt(i);
  return bytes;
}

async function loadTerminal() {
  if (!loading) {
    const sheet = document.createElement('link');
    sheet.rel = 'stylesheet';
    sheet.href = '/terminal/xterm.css';
    const css = new Promise((ok, fail) => {
      sheet.onload = ok;
      sheet.onerror = () => fail(Error('Could not load terminal styles.'));
    });
    document.head.append(sheet);
    loading = Promise.all([
      import('/terminal/xterm.mjs'),
      import('/terminal/fit.mjs'),
      import('/terminal/search.mjs'),
      css,
      document.fonts.load('14px "Atlas Mono"').catch(() => {}),
    ]).catch((error) => {
      sheet.remove();
      loading = null;
      throw error;
    });
  }
  return loading;
}
export const profiles = {
  auto: ['Adaptive', 8, 2],
  detail: ['Sharper text', 9, 2],
  fast: ['Low latency', 6, 1],
  limited: ['Low bandwidth', 4, 6],
};
function effectiveProfile(key, link) {
  if (key !== 'auto' && Object.hasOwn(profiles, key)) return key;
  if (link?.saveData || ['slow-2g', '2g'].includes(link?.effectiveType) || link?.downlink < 1.5)
    return 'limited';
  if (link?.rtt >= 170 || link?.downlink < 4) return 'fast';
  return 'auto';
}
function selected(t) {
  const draft = t.editor?.input;
  if (draft && draft.selectionStart !== draft.selectionEnd &&
      (document.activeElement === draft || !t.term?.hasSelection()))
    return draft.value.slice(draft.selectionStart, draft.selectionEnd);
  if (t.term) return t.term.getSelection();
  if (t.client) return t.clip || '';
  const s = window.getSelection();
  return s && t.output.contains(s.anchorNode) && t.output.contains(s.focusNode) ? s.toString() : '';
}
function editingField() {
  const el = document.activeElement;
  return (
    el &&
    (el.matches('input,textarea,select,[contenteditable]:not([contenteditable=false])') ||
      el.isContentEditable) &&
    !el.closest('.ac-output,[hidden],dialog:not([open])')
  );
}
function focusConsole(t) {
  if (
    editingField() ||
    t.dialog.open ||
    !t.output.getClientRects().length ||
    document.querySelector('dialog[open]')
  )
    return;
  if (t.client) t.client.focus({ preventScroll: true });
  else if (t.term) t.term.focus();
}
function modal(t, title, body) {
  const dialog = t.dialog;
  dialog.innerHTML = `<div class="modalhead"><h2>${title}</h2><button type="button" class="ib" aria-label="Close" data-ac-close>${icon('X')}</button></div><div class="modalbody">${body}<p class="ac-error" role="alert"></p></div>`;
  dialog.setAttribute('aria-label', dialog.querySelector('h2').textContent);
  dialog.querySelector('[data-ac-close]').onclick = () => dialog.close();
  if (!dialog.open) dialog.showModal();
  return dialog;
}
function safePaste(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= pasteLimit &&
    !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(value) &&
    // UTF-8 needs at most three bytes per UTF-16 code unit.
    (value.length <= pasteLimit / 3 ||
      !/[^\x00-\x7f]/.test(value) ||
      encoder.encode(value).length <= pasteLimit)
  );
}

// Local prompt hints for folder navigation and switching terminals. The
// Files API still checks the machine and path. Never send a probe to a PTY.
export function terminalDirectory(term, guest) {
  const host = (guest.type === 'node' ? guest.node : guest.name)?.toLowerCase();
  const local = name => host && [host, host.split('.')[0]].includes(name.toLowerCase());
  function directory(path) {
    if (!path.startsWith('/') || /[\\\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069\ufffd]/.test(path) ||
        path.includes('//') || path.split('/').some(part => part === '..' || part === '.') ||
        encoder.encode(path).length > 4096) return;
    return path === '/' ? path : path.replace(/\/$/, '');
  }
  let reported, pending = false;
  const reset = () => { reported = undefined; pending = true; };
  const osc = term.parser.registerOscHandler(7, value => {
    reset();
    const match = value.length <= 12544 && /^file:\/\/([a-z\d.-]+)(\/[^?#]*)$/i.exec(value);
    if (match && local(match[1]) && !/%2f/i.test(match[2]) && term.buffer.active.type === 'normal') {
      try { reported = directory(decodeURIComponent(match[2])); } catch { /* malformed URI */ }
      pending = !reported;
    }
    return true;
  });
  const lineFeed = term.onLineFeed(() => { reported = undefined; pending = false; });
  const switched = term.buffer.onBufferChange(reset);
  function read(promptOnly = false) {
    const buffer = term.buffer.active;
    if (pending || buffer.type !== 'normal') return;
    // Only examine the live cursor line, never scrollback, commands or titles.
    const row = buffer.getLine(buffer.baseY + buffer.cursorY);
    if (!row || row.isWrapped) return promptOnly ? undefined : reported;
    const line = row.translateToString(false, 0, buffer.cursorX);
    const prompt = /^([a-z_][a-z0-9_-]{0,31})@([a-z\d.-]+):(\/[^#$]*|~(?:\/[^#$]*)?)([#$]) $/i.exec(line);
    if (!prompt) return promptOnly || /^[^ @]+@[^ :]+:/.test(line) ? undefined : reported;
    const [, user, hostname, path, end] = prompt;
    if (!local(hostname) || (user === 'root') !== (end === '#') ||
        row.translateToString(true).trimEnd() !== line.trimEnd()) return;
    const home = user === 'root' ? '/root' : '/home/' + user;
    return (!promptOnly && reported) || directory(path.startsWith('~') ? home + path.slice(1) : path);
  }
  return {
    read, reset,
    // An OSC 7 directory on its own does not imply an idle shell.
    atPrompt: () => !!read(true),
    dispose() { reset(); osc.dispose(); lineFeed.dispose(); switched.dispose(); },
  };
}
// A PTY cannot tell us what the shell has buffered or when a program
// is asking for a password. Never infer a command from remote output.
export function commandEditor(t, active, send) {
  const toggle = t.el.querySelector('[data-desk="edit-command"]');
  const hint = 'Start at an empty prompt. Type passwords directly in the terminal.';
  const invalid = 'Use one line of plain text without tabs or control characters.';
  const printable = text => typeof text === 'string' && !/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069\ud800-\udfff]/u.test(text);
  let panel, input, insert;
  function close(focus = true) {
    if (!panel) return;
    input.value = '';
    panel.remove();
    panel = input = insert = null;
    toggle.setAttribute('aria-expanded', 'false');
    if (focus) focusConsole(t);
  }
  function open() {
    if (!active() || !t.term || !t.el.isConnected) return;
    if (panel) return close();
    const bar = document.createElement('div');
    bar.className = 'ac-command';
    bar.innerHTML = '<div><input type="text" placeholder="Edit a command…" autocomplete="off" spellcheck="false" ' +
      'autocapitalize="off" autocorrect="off" enterkeyhint="send">' +
      '<button type="button" class="primary" title="Send command (Enter)">Send ↵</button>' +
      '<button type="button" class="ib" aria-label="Discard command" title="Discard command (Esc)">' +
      icon('X', 15) + '</button></div><small role="status"></small>';
    const field = bar.querySelector('input');
    const submit = bar.querySelector('.primary');
    const info = bar.querySelector('small');
    field.setAttribute('aria-label', 'Edit command for ' + (t.el.querySelector('h2')?.textContent || t.id));
    const current = () => panel === bar && bar.isConnected && active();
    let enter = false;
    function check(error = '') {
      const text = field.value;
      if (!printable(text)) error = invalid;
      else if (encoder.encode(text).length > 4000) error = 'Shorten the line to 4,000 bytes or fewer.';
      info.textContent = error || hint;
      field.setAttribute('aria-invalid', String(!!error));
      setDisabled(submit, error || (!text.trim() && 'Enter a command first.'));
    }
    function run() {
      if (!current() || submit.disabled || document.hidden || document.querySelector('dialog[open]')) return;
      check();
      if (submit.disabled) return;
      const line = field.value;
      // Match xterm's bracketed paste mode. Send one bounded frame including
      // Enter, so a rejected paste cannot submit an unrelated command.
      const payload = t.term.modes.bracketedPasteMode ? '\x1b[200~' + line + '\x1b[201~' : line;
      close();
      if (active()) send(payload + '\r');
    }
    field.onpaste = e => {
      e.stopPropagation();
      // A text input would silently join pasted lines. Check the original.
      if (!printable(e.clipboardData?.getData('text/plain'))) {
        e.preventDefault();
        check(invalid);
      }
    };
    field.onbeforeinput = e => {
      if (e.data != null && !printable(e.data)) {
        e.preventDefault();
        check(invalid);
      }
    };
    field.ondrop = e => e.preventDefault();
    field.oninput = () => { enter = false; check(); };
    field.onblur = () => { enter = false; };
    bar.onkeydown = e => {
      e.stopPropagation();
      if (!current() || e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        close();
      } else if (e.key === 'Enter' && e.target === field) {
        e.preventDefault();
        if (!e.repeat) enter = !e.altKey && !e.ctrlKey && !e.shiftKey && !e.metaKey;
      }
    };
    // Return focus on release, so a held Enter cannot repeat into the shell.
    field.onkeyup = e => {
      if (e.key !== 'Enter') return;
      if (enter && !e.isComposing && document.activeElement === field) run();
      enter = false;
    };
    submit.onclick = run;
    bar.querySelector('.ib').onclick = () => { if (current()) close(); };
    panel = bar;
    input = field;
    insert = text => {
      if (!current() || document.activeElement !== field) return;
      if (!printable(text)) return check(invalid);
      enter = false;
      field.setRangeText(text, field.selectionStart, field.selectionEnd, 'end');
      check();
    };
    t.el.append(bar);
    toggle.setAttribute('aria-expanded', 'true');
    check();
    field.focus({ preventScroll: true });
  }
  return { toggle: open, close, get input() { return input; }, get insert() { return insert; } };
}

function displayPrefs(t, prefs) {
  if (t.term && t.term.options.cursorBlink !== prefs.cursorBlink) t.term.options.cursorBlink = prefs.cursorBlink;
  if (t.term && t.term.options.fontSize !== prefs.fontSize) {
    t.term.options.fontSize = prefs.fontSize;
    t.resize?.();
  }
  t.output.style.setProperty('--ac-font', prefs.fontSize + 'px');
  if (t.client) {
    const [, quality, compression] = profiles[effectiveProfile(prefs.video, navigator.connection)];
    t.client.qualityLevel = quality;
    t.client.compressionLevel = compression;
    t.client.scaleViewport = !t.actual;
  }
}
function watchPointer(t, prefs) {
  const { el, output } = t;
  const hover = (e) => {
    if (e.pointerType !== 'mouse' || e.buttons || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
    t.inside = true;
    if (
      !prefs.hover ||
      el.hidden ||
      t.typing ||
      output.contains(document.activeElement) ||
      !document.hasFocus()
    )
      return;
    if (e.target.closest('button, select, input, dialog, [contenteditable=true]')) return;
    focusConsole(t);
  };
  el.addEventListener('pointerenter', hover);
  output.addEventListener('pointermove', hover);
  el.addEventListener('pointerleave', (e) => {
    if (e.pointerType !== 'mouse') return;
    t.inside = false;
    if (prefs.hover && !e.buttons && output.contains(document.activeElement)) document.activeElement.blur();
  });
}
async function openTerminal(t, { request, prefs, ready, fail, valid, paste, copy, search }) {
  const [{ Terminal }, { FitAddon }, { SearchAddon }] = await loadTerminal();
  if (!valid()) return;
  const { type, node, vmid } = t.g;
  const term = (t.term = new Terminal({
    cursorStyle: 'bar',
    cursorBlink: prefs.cursorBlink,
    cursorWidth: 2,
    cursorInactiveStyle: 'outline',
    allowTransparency: false,
    fontFamily: '"Atlas Mono", ui-monospace, Consolas, monospace',
    fontSize: prefs.fontSize,
    fontWeightBold: 600,
    lineHeight: 1.22,
    letterSpacing: 0,
    scrollback: prefs.scrollback,
    scrollOnUserInput: true,
    rightClickSelectsWord: true,
    minimumContrastRatio: 4.5,
    theme: {
      background: '#080b10',
      foreground: '#e1e8f0',
      cursor: '#ffa372',
      cursorAccent: '#080b10',
      selectionBackground: '#395374',
      black: '#161c27',
      red: '#ff8080',
      green: '#79e6ae',
      yellow: '#ffd08b',
      blue: '#75afff',
      magenta: '#c498ff',
      cyan: '#7bdde8',
      white: '#e6edf5',
      brightBlack: '#8995ab',
      brightRed: '#ff9992',
      brightGreen: '#98edbd',
      brightYellow: '#ffdaa3',
      brightBlue: '#99c6ff',
      brightMagenta: '#dfbaff',
      brightCyan: '#99edfa',
      brightWhite: '#ffffff',
    },
  }));
  const fit = new FitAddon();
  t.search = new SearchAddon();
  term.loadAddon(fit);
  term.loadAddon(t.search);
  const box = document.createElement('div');
  box.className = 'ac-tty';
  t.output.replaceChildren(box);
  term.open(box);
  const locationHint = t.locationHint = terminalDirectory(term, t.g);
  term.textarea?.setAttribute(
    'aria-label',
    'Terminal for ' + (t.g.name || vmid) + (t.shell ? ' #' + t.shell : ''),
  );
  const fitNow = () => {
    if (valid() && box.clientWidth >= 60 && box.clientHeight >= 48) fit.fit();
  };
  fitNow();
  t.resize = () => {
    if (!valid() || t.fitFrame != null) return;
    t.fitFrame = requestAnimationFrame(() => {
      t.fitFrame = null;
      fitNow();
    });
  };
  t.observer = new ResizeObserver(t.resize);
  t.observer.observe(box);
  const ticket = await request(
    '/api/terminal',
    type === 'node' ? { type, node } : { type, node, vmid, ...(t.hostPty ? { independent: true } : {}) },
  );
  if (!valid()) return;
  const url = new URL('/api/terminal/ws', location.origin);
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('id', ticket.id);
  const ws = (t.stream = new WebSocket(url));
  ws.binaryType = 'arraybuffer';
  let live = false,
    lastCols,
    lastRows,
    unacknowledged = 0;
  const active = () => valid() && live && ws.readyState === WebSocket.OPEN;
  // The displayed prompt can lag behind input or queued terminal output.
  // Only trust it once xterm has parsed output after the latest activity.
  let activity = 0, parsed = -1;
  t.atPrompt = () => active() && !ws.bufferedAmount && parsed === activity && locationHint.atPrompt();
  function size() {
    if (!active()) return;
    const { cols, rows } = term;
    if (cols === lastCols && rows === lastRows) return;
    ws.send(JSON.stringify({ cols, rows }));
    lastCols = cols;
    lastRows = rows;
  }
  const send = (data, binary = false) => {
    if (!active() || !data.length) return;
    activity++;
    if (!binary && /[\r\n\x03\x04]/.test(data)) locationHint.reset();
    const bytes = inputBytes(data, binary);
    if (ws.bufferedAmount + bytes.length > 256 * 1024)
      return fail('The terminal can’t keep up with your input. Reconnect before typing again.');
    // Send keys immediately. Pipeline large pastes in 16 KiB writes so the
    // gateway can start forwarding the first part while receiving the rest.
    if (bytes.length <= inputLimit) return ws.send(bytes);
    for (let i = 0; i < bytes.length; i += inputLimit) ws.send(bytes.subarray(i, i + inputLimit));
  };
  term.onResize(size);
  term.onData(send);
  term.onBinary((data) => send(data, true));
  term.attachCustomKeyEventHandler((e) => {
    if (!e.ctrlKey && !e.metaKey) return true;
    const key = e.key.toLowerCase();
    if (key === 'c' && (e.shiftKey || e.metaKey || term.hasSelection())) {
      if (e.type === 'keydown') {
        e.preventDefault();
        copy(t);
      }
      return false;
    }
    if (key === 'f' && (e.shiftKey || e.metaKey)) {
      if (e.type === 'keydown') {
        e.preventDefault();
        search(t);
      }
      return false;
    }
    // Let the browser deliver the actual clipboard to the paste listener.
    if (key === 'v') return false;
    return true;
  });
  box.addEventListener(
    'paste',
    (e) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      const value = e.clipboardData?.getData('text/plain');
      if (value && active()) paste(t, value);
    },
    true,
  );
  ws.onmessage = (e) => {
    if (!valid()) return;
    if (!live) {
      if (e.data !== 'ready') return fail('Unexpected terminal response.');
      live = true;
      ws.send('{"flow":1}');
      t.editor = commandEditor(t, active, send);
      fitNow();
      size();
      ready();
      return;
    }
    if (typeof e.data === 'string' || !e.data.byteLength) return;
    const bytes = new Uint8Array(e.data);
    const frame = ++activity;
    unacknowledged += bytes.byteLength;
    // xterm parses writes in order. Acknowledge only when it finishes this
    // checkpoint, so the relay can pause a fast source behind a slow pane.
    const ack = unacknowledged >= ackInterval ? unacknowledged : 0;
    if (ack) unacknowledged = 0;
    term.write(bytes, () => {
      parsed = frame;
      if (ack && active()) ws.send(JSON.stringify({ ack }));
    });
  };
  const retryHint =
    t.loginOnly
      ? 'Check that the container has /usr/bin/script and /bin/login, then reconnect.'
      : type === 'lxc' && !t.hostPty
        ? 'Reconnect or switch to the graphical console.'
        : 'Reconnect to open a new shell.';
  ws.onerror = () => fail('Terminal unavailable. ' + retryHint);
  ws.onclose = () => fail('Terminal disconnected. ' + retryHint);
}
function releaseTerminal(t) {
  t.editor?.close(false);
  t.editor = null;
  t.locationHint?.dispose();
  t.locationHint = null;
  t.atPrompt = null;
  t.releaseDisplay?.();
  t.releaseDisplay = null;
  t.observer?.disconnect();
  if (t.fitFrame != null) cancelAnimationFrame(t.fitFrame);
  t.fitFrame = null;
  if (t.stream) {
    t.stream.onclose = t.stream.onerror = t.stream.onmessage = null;
    t.stream.close();
  }
  t.term?.dispose();
  t.search = t.stream = t.observer = t.resize = t.term = null;
  t.clip = '';
  t.typing = false;
}

function getPrefs() {
  let p;
  try {
    p = JSON.parse(localStorage.getItem('atlas.display'));
  } catch {}
  return displaySettings(p);
}
export function displaySettings(p) {
  return {
    hover: p?.hover !== false,
    cursorBlink: p?.cursorBlink !== false,
    scrollback: Number.isSafeInteger(p?.scrollback) && p.scrollback >= 0 && p.scrollback <= 1_000_000 ? p.scrollback : 8000,
    fontSize: Number.isInteger(p?.fontSize) && p.fontSize >= 11 && p.fontSize <= 24 ? p.fontSize : 15,
    video: Object.hasOwn(profiles, p?.video) ? p.video : 'auto',
  };
}
function configure({ prefs, toast, esc, tiles, reconnect }) {
  let clipboardRequest = 0;
  function apply() {
    let stored = false;
    try {
      localStorage.setItem('atlas.display', JSON.stringify(prefs));
      stored = true;
    } catch {}
    for (const tile of tiles.values()) displayPrefs(tile, prefs);
    return stored;
  }
  function settings(t) {
    const native = t.native;
    const dialog = modal(
      t,
      'Console settings',
      `
      <div class="setting">Keyboard follows pointer<input type="checkbox" aria-label="Keyboard follows pointer" ${prefs.hover ? 'checked' : ''}></div>
      ${
        native
          ? `<div class="setting">Text size<div class="ac-font"><button class="thin" data-delta="-1" aria-label="Smaller text">−</button>
        <output>${prefs.fontSize} px</output><button class="thin" data-delta="1" aria-label="Larger text">+</button></div></div>
        <p>Ctrl+C copies selected text or interrupts the running command. Ctrl+V pastes. Ctrl+Shift+F searches the terminal.</p>
        <p>At an empty prompt, use Edit command to draft a line. Click to place the cursor or select text to replace it. Enter sends the line and Esc discards it. Use the terminal itself for passwords.</p>`
          : `<div class="setting">Stream quality<select aria-label="Stream quality">${Object.entries(profiles)
              .map(
                ([value, [label]]) =>
                  `<option value="${value}" ${prefs.video === value ? 'selected' : ''}>${label}</option>`,
              )
              .join('')}</select></div>
      <div class="setting">View at original size<input type="checkbox" data-pixels aria-label="View at original size" ${t.actual ? 'checked' : ''}></div>
      <p>Adaptive adjusts to your connection when possible. At original size, scroll to see the rest of a large desktop.</p>
      <p>Ctrl+C copies inside the remote desktop. Use Ctrl+V to paste from this device, or Shift+Insert to paste the remote clipboard where supported. If sharing fails, choose Paste and type a short line directly.</p>`
      }
      ${t.loginOnly ? '<p>Independent login on a protected container. Use your container account. Reconnecting opens a new login prompt.</p>' : t.hostPty ? '<p>Independent root shell via the host. Reconnecting opens a new session.</p>' : ''}
      <div class="ac-commands">${t.g.type === 'lxc' && !t.shell ? `<button class="thin" data-switch>Use ${native ? 'graphical console' : 'text terminal'}</button>` : ''}
        <button class="thin" data-reconnect>Reconnect</button>${native ? '' : '<button class="thin" data-cad>Ctrl+Alt+Del</button>'}</div>`,
    );
    const el = (s) => dialog.querySelector(s);
    el('input').onchange = (e) => {
      prefs.hover = e.target.checked;
      apply();
    };
    dialog.querySelectorAll('[data-delta]').forEach(
      (b) =>
        (b.onclick = () => {
          prefs.fontSize = Math.max(11, Math.min(24, prefs.fontSize + Number(b.dataset.delta)));
          el('output').textContent = prefs.fontSize + ' px';
          apply();
        }),
    );
    if (!native) {
      el('select').onchange = (e) => {
        prefs.video = e.target.value;
        apply();
      };
      el('[data-pixels]').onchange = (e) => {
        t.actual = e.target.checked;
        apply();
      };
      el('[data-cad]').onclick = () => {
        modal(
          t,
          'Send Ctrl+Alt+Del?',
          `<p>This may restart ${esc(t.g.name || (t.g.type === 'qemu' ? 'VM ' : 'LXC ') + t.g.vmid)} or interrupt its session.</p><button type="button" class="primary" data-go>Send keys</button>`,
        );
        el('[data-go]').onclick = () => {
          dialog.close();
          t.client?.sendCtrlAltDel();
          focusConsole(t);
        };
      };
    }
    if (el('[data-switch]'))
      el('[data-switch]').onclick = () => {
        t.native = !native;
        dialog.close();
        reconnect(t);
      };
    el('[data-reconnect]').onclick = () => {
      dialog.close();
      reconnect(t);
    };
  }
  function search(t) {
    if (!t.search) return;
    const panel = t.el.querySelector('.ac-find');
    const input = panel.querySelector('input');
    panel.hidden = false;
    const look = (prev = false) => {
      const ok = prev ? t.search?.findPrevious(input.value) : t.search?.findNext(input.value);
      input.setAttribute('aria-invalid', String(!!input.value && !ok));
    };
    const hide = () => {
      panel.hidden = true;
      focusConsole(t);
    };
    input.onkeydown = (e) => {
      if (e.key === 'Escape') hide();
      if (e.key === 'Enter') look(e.shiftKey);
      e.stopPropagation();
    };
    panel.querySelector('[data-prev]').onclick = () => look(true);
    panel.querySelector('[data-next]').onclick = () => look(false);
    panel.querySelector('[data-end]').onclick = hide;
    input.focus();
    input.select();
  }
  async function copy(t) {
    const value = selected(t);
    if (!value) {
      toast(
        t.client
          ? 'No clipboard text received. The VM must support VNC clipboard sharing.'
          : 'Select text in the terminal to copy it.',
      );
      return;
    }
    const version = t.version;
    try {
      await navigator.clipboard.writeText(value);
      if (t.version === version) toast('Copied from ' + (t.g.name || t.g.vmid));
    } catch {
      if (version !== t.version) return;
      const dialog = modal(
        t,
        'Copy text',
        '<p>Use Ctrl+C or the device copy menu.</p><textarea readonly aria-label="Selected text"></textarea>',
      );
      const field = dialog.querySelector('textarea');
      field.value = value;
      field.select();
    }
  }
  const formatError = 'Enter up to 32 KiB of plain text without control characters.';
  function paste(t, value) {
    ++clipboardRequest;
    if (!safePaste(value)) return toast(formatError);
    if (!t.term || editingField() || document.querySelector('dialog[open]')) return;
    // xterm applies bracketed paste when the receiving program requests it.
    t.term.paste(value);
    focusConsole(t);
  }
  function displayFocused(t, client) {
    return (
      t.client === client &&
      !client.viewOnly &&
      !document.hidden &&
      document.hasFocus() &&
      t.output.contains(document.activeElement) &&
      t.output.getClientRects().length &&
      !document.querySelector('dialog[open]')
    );
  }
  function pasteRemote(client) {
    client.sendKey(0xffe3, 'ControlLeft', true);
    try {
      client.sendKey(0x76, 'KeyV');
    } finally {
      client.sendKey(0xffe3, 'ControlLeft', false);
    }
  }
  function bindDisplay(t, view) {
    const { client, version } = t;
    const hooks = new AbortController();
    const { signal } = hooks;
    const current = () => t.version === version && t.client === client;
    const focused = () => current() && displayFocused(t, client);
    let timer, expected, reading;
    function cancel() {
      clearTimeout(timer);
      timer = expected = reading = null;
      t.typing = false;
    }
    const held = new Set();
    function releaseKeys(canvas) {
      // noVNC releases held modifiers on window blur, but switching canvases
      // or opening a dialog can also take away the matching keyup.
      for (const code of held)
        canvas.dispatchEvent(new KeyboardEvent('keyup', { code, bubbles: true, cancelable: true }));
      held.clear();
    }
    function received(e) {
      if (!current()) return;
      t.clip = String(e.detail?.text || '').slice(0, 65536);
      // Only an exact echo of a pending single-line request permits Ctrl+V.
      if (!expected || t.clip !== expected) return;
      cancel();
      if (focused()) pasteRemote(client);
    }
    function offer(value) {
      cancel();
      if (!focused()) return;
      if (!value) return pasteDialog(t);
      if (!safePaste(value)) return toast(formatError);
      // Legacy VNC can replace characters outside Latin-1. Never inject line
      // breaks or tab characters into an unknown focused application.
      if (/[\t\r\n]|[^\x00-\xff]/.test(value)) return pasteDialog(t, value);
      expected = value;
      timer = setTimeout(() => {
        cancel();
        if (focused()) pasteDialog(t, value, true);
      }, 550);
      client.clipboardPasteFrom(value);
    }
    function key(e) {
      const stopTyping = t.typing && e.key === 'Escape';
      if (timer || reading || t.typing) cancel();
      if (stopTyping) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (
        (!e.ctrlKey && !e.metaKey) ||
        e.altKey ||
        e.shiftKey ||
        e.isComposing ||
        e.key.toLowerCase() !== 'v' ||
        !focused()
      ) {
        if (e.code) held.add(e.code);
        return;
      }
      // Let the browser deliver a paste event first, without a permission
      // prompt. Stop noVNC from pasting an old clipboard in the meantime.
      e.stopPropagation();
      if (e.repeat) return e.preventDefault();
      releaseKeys(e.target);
      timer = setTimeout(async () => {
        if (!focused()) return cancel();
        const id = (reading = ++clipboardRequest);
        let value;
        try {
          value = await navigator.clipboard.readText();
        } catch {}
        if (reading === id && clipboardRequest === id) offer(value);
      }, 120);
    }
    client.addEventListener('clipboard', received);
    view.addEventListener('keydown', key, { capture: true, signal });
    view.addEventListener('keyup', (e) => held.delete(e.code), { capture: true, signal });
    view.addEventListener(
      'paste',
      (e) => {
        if (!focused()) return;
        e.preventDefault();
        e.stopPropagation();
        offer(e.clipboardData?.getData('text/plain'));
      },
      { capture: true, signal },
    );
    view.addEventListener('pointerdown', cancel, { capture: true, signal });
    view.addEventListener(
      'focusout',
      (e) => {
        cancel();
        releaseKeys(e.target);
      },
      { signal },
    );
    document.addEventListener('visibilitychange', cancel, { signal });
    window.addEventListener(
      'blur',
      () => {
        held.clear();
        cancel();
      },
      { signal },
    );
    t.releaseDisplay = () => {
      cancel();
      hooks.abort();
      client.removeEventListener('clipboard', received);
    };
  }
  function pasteDialog(t, value = '', unconfirmed = false) {
    const { version, client } = t;
    const typeLabel =
      t.g.type === 'node' ? 'Type into host' : t.g.type === 'qemu' ? 'Type into VM' : 'Type into container';
    const guest = esc(t.g.name || (t.g.type === 'qemu' ? 'VM ' : 'LXC ') + t.g.vmid);
    const d = modal(
      t,
      'Paste into ' + guest,
      `
      <p>${t.native ? 'Use Ctrl+V or the device paste menu in the box below.' : unconfirmed ? 'Clipboard sharing was not confirmed. Check the remote field before typing.' : 'Send text to the remote clipboard, then paste inside the desktop. Some VNC servers only support Latin-1 text.'}</p>
      <textarea placeholder="Paste text here" aria-label="Text to send" spellcheck="false" autocomplete="off" autocapitalize="off"></textarea>
      ${t.native ? '' : `<p class="ac-type-hint"><strong>${typeLabel}</strong> works without an agent. Use one line of up to 512 printable US keyboard characters. Press Esc to stop typing.</p>`}
      <div class="ac-commands"><button class="thin" data-read>Read clipboard</button>
      ${t.native ? '' : `<button class="thin" data-type>${typeLabel}</button>`}
      <button class="primary" data-send>${t.native ? 'Paste text' : 'Send clipboard'}</button></div>`,
    );
    const area = d.querySelector('textarea'),
      error = d.querySelector('.ac-error');
    const current = () => t.version === version && d.open && area.isConnected;
    area.value = value;
    area.focus();
    area.oninput = () => {
      ++clipboardRequest;
      error.textContent = '';
    };
    d.querySelector('[data-read]').onclick = async () => {
      const id = ++clipboardRequest;
      try {
        const value = await navigator.clipboard.readText();
        if (id !== clipboardRequest || !current()) return;
        if (!safePaste(value)) {
          error.textContent = formatError;
          return;
        }
        area.value = value;
        error.textContent = '';
      } catch {
        if (id === clipboardRequest && current())
          error.textContent = 'Use Ctrl+V or the device paste menu inside the box.';
      }
    };
    const send = async (type) => {
      if (!current()) return;
      const text = area.value;
      if (!safePaste(text)) {
        error.textContent = formatError;
        return;
      }
      if (type && (/[^ -~]/.test(text) || text.length > 512)) {
        error.textContent = typeLabel + ' accepts one line of up to 512 printable US keyboard characters.';
        return;
      }
      d.close();

      focusConsole(t);
      if (t.term) t.term.paste(text);
      else if (!client || !displayFocused(t, client)) return toast('Return to the console and try again.');
      else if (!type) {
        client.clipboardPasteFrom(text);
      } else {
        const attempt = (t.typing = {});
        try {
          for (let i = 0; i < text.length; i++) {
            // A graphical guest gives no per-key acknowledgement. Keep the
            // inter-key delay, but finish immediately after the final key.
            if (i) await new Promise((ok) => setTimeout(ok, 15));
            const ch = text[i];
            if (
              t.typing !== attempt ||
              t.version !== version ||
              t.client !== client ||
              document.hidden ||
              !t.output.contains(document.activeElement) ||
              !document.hasFocus()
            )
              break;
            const shift = /[A-Z~!@#$%^&*()_+{}|:"<>?]/.test(ch);
            if (shift) client.sendKey(0xffe1, 'ShiftLeft', true);
            client.sendKey(ch.charCodeAt(0));
            if (shift) client.sendKey(0xffe1, 'ShiftLeft', false);
          }
        } finally {
          if (t.typing === attempt) t.typing = false;
        }
      }
    };
    d.querySelector('[data-send]').onclick = () => send(false);
    if (!t.native) d.querySelector('[data-type]').onclick = () => send(true);
  }
  async function readClipboard(t) {
    const id = ++clipboardRequest;
    const draft = t.editor?.input;
    if ((!draft && editingField()) || document.querySelector('dialog[open]')) return;
    if (!t.term) return pasteDialog(t);
    const { version, term } = t;
    const output = draft || t.output;
    if (draft) draft.focus({ preventScroll: true });
    else focusConsole(t);
    if (!output.contains(document.activeElement)) return;
    // Permission prompts can outlive the tab, the pane or its connection.
    // A switch away cancels this read even if focus later comes back.
    const cancel = () => {
      if (id === clipboardRequest) ++clipboardRequest;
    };
    // A permission popup alone can blur the window without changing the
    // target. Only cancel for another field or a real tab switch.
    const changed = (e) => {
      if (!output.contains(e.target)) cancel();
    };
    document.addEventListener('focusin', changed, true);
    document.addEventListener('visibilitychange', cancel);
    draft?.addEventListener('input', cancel);
    let value;
    try {
      value = await navigator.clipboard.readText();
    } catch {
      // Browsers without clipboard reads still allow pasting in a text field.
    } finally {
      document.removeEventListener('focusin', changed, true);
      document.removeEventListener('visibilitychange', cancel);
      draft?.removeEventListener('input', cancel);
    }
    if (
      id !== clipboardRequest ||
      version !== t.version ||
      term !== t.term ||
      document.hidden ||
      !output.contains(document.activeElement) ||
      !output.getClientRects().length ||
      document.querySelector('dialog[open]')
    )
      return;
    if (draft) {
      if (draft !== t.editor?.input) return;
      if (value) t.editor.insert(value);
      else toast('Use Ctrl+V or the paste menu in the command editor.');
    } else if (value) paste(t, value);
    else pasteDialog(t);
  }
  return { settings, copy, search, paste, readClipboard, bindDisplay, apply };
}

export {
  getPrefs,
  configure,
  releaseTerminal,
  watchPointer,
  focusConsole,
  openTerminal,
  displayPrefs,
  safePaste,
  effectiveProfile,
};
