import { ask } from './dialogs.js';
import { setDisabled } from './page-help.js';

// Keep file contents, undo history, assistive technology and IME input in the
// native textarea. A local worker paints a non-interactive copy underneath.
const languages = {
  plain: ['Plain text'],
  shell: ['Shell', 'sh', 'bash', 'bashrc', 'bash_profile', 'profile', 'zsh', 'zshrc', 'ksh'],
  properties: ['INI / Config', 'ini', 'cfg', 'conf', 'config', 'properties', 'env', 'service',
    'socket', 'target', 'timer', 'network', 'mount', 'cnf', 'desktop'],
  yaml: ['YAML', 'yml', 'yaml'],
  toml: ['TOML', 'toml'],
  json: ['JSON', 'json', 'jsonc', 'jsonl', 'ipynb', 'geojson'],
  dockerFile: ['Dockerfile', 'dockerfile', 'containerfile'],
  nginx: ['Nginx'],
  python: ['Python', 'py', 'pyw', 'pyi'],
  javascript: ['JavaScript', 'js', 'mjs', 'cjs', 'jsx'],
  typescript: ['TypeScript', 'ts', 'mts', 'cts', 'tsx'],
  css: ['CSS', 'css'],
  html: ['HTML', 'html', 'htm'],
  xml: ['XML', 'xml', 'svg', 'xhtml'],
  powerShell: ['PowerShell', 'ps1', 'psm1', 'psd1'],
  c: ['C', 'c', 'h'],
  cpp: ['C++', 'cpp', 'hpp', 'cc', 'cxx'],
  csharp: ['C#', 'cs'],
  java: ['Java', 'java'],
  go: ['Go', 'go'],
  rust: ['Rust', 'rs'],
};

export function languageFor(path, value) {
  const name = path.split(/[\\/]/).at(-1).toLowerCase();
  if (name === 'nginx.conf' || /\/nginx\/(conf\.d|sites-(enabled|available))\//.test(path)) return 'nginx';
  if (/^\.env(\.|$)/.test(name)) return 'properties';
  if (/^(dockerfile|containerfile)(\.|$)/.test(name)) return 'dockerFile';
  const extension = name.split('.').at(-1);
  for (const [key, [, ...extensions]] of Object.entries(languages))
    if (extensions.includes(extension)) return key;
  if (value.startsWith('#!')) {
    const first = value.slice(0, 256).split('\n')[0];
    if (/\bpython[0-9.]*\b/.test(first)) return 'python';
    if (/\b(bash|[zkd]?sh|dash)\b/.test(first)) return 'shell';
    if (/\bnode(js)?\b/.test(first)) return 'javascript';
  }
  return 'plain';
}

function indentFor(value, language) {
  const widths = value.slice(0, 8192).match(/^(?:\t+| +)(?=\S)/gm) || [];
  const tabs = widths.filter(s => s.startsWith('\t')).length;
  if (tabs > widths.length / 2 || (!widths.length && language === 'go')) return 'tabs';
  if (widths.some(s => s.length % 4 === 2)) return '2';
  if (widths.some(s => s.length === 4) || ['python', 'rust', 'java', 'csharp'].includes(language)) return '4';
  return '2';
}

export function codeControls(icon) {
  const select = (key, label, options) =>
    `<span class="select"><select data-ed="${key}" aria-label="${label}" title="${label}">${options}</select>${icon('ChevronDown', 13)}</span>`;
  return `<div class="ed-controls">
    ${select('language', 'Syntax highlighting', Object.entries(languages)
      .map(([key, [label]]) => `<option value="${key}">${label}</option>`).join(''))}
    ${select('indent', 'Indentation', '<option value="2">2 spaces</option><option value="4">4 spaces</option><option value="tabs">Tabs</option>')}
    <button class="thin" type="button" data-ed="format" hidden>Format JSON</button>
    <button class="thin" type="button" data-ed="terminal">${icon('SquareTerminal', 14)} Nano / Vim</button>
    <span class="ed-hint" role="status"></span>
  </div>`;
}

function paintLine(row, line, tokens) {
  const children = [];
  let from = 0;
  for (const [start, end, style] of tokens) {
    if (start > from) children.push(line.slice(from, start));
    const span = document.createElement('span');
    span.className = 'syn-' + style;
    span.textContent = line.slice(start, end);
    children.push(span);
    from = end;
  }
  if (from < line.length) children.push(line.slice(from));
  row.replaceChildren(...children);
}

function syntaxLayer(area, hint) {
  const box = area.parentElement;
  const layer = box.querySelector('pre');
  let worker, timer, job = 0, source, previous = [], previousTokens = [];
  function release() {
    clearTimeout(timer);
    worker?.terminate();
    worker = undefined;
  }
  function plain(reason = '') {
    release();
    previous = [];
    previousTokens = [];
    layer.replaceChildren();
    box.classList.remove('ed-painted');
    hint.textContent = reason;
  }
  function scroll() {
    layer.style.transform = `translate(${-area.scrollLeft}px, ${-area.scrollTop}px)`;
  }
  function render(value, language, indent) {
    if (source === value) return;
    source = value;
    const id = ++job;
    if (language === 'plain') return plain();
    if (value.length > 131072) return plain('Colors paused for large files.');
    const lines = value.split('\n');
    if (lines.length > 3500 || lines.some(line => line.length > 1800))
      return plain('Colors paused for large files or very long lines.');
    const unavailable = () => plain('Colors unavailable. Plain text editing still works.');
    try {
      // Avoid stale text under the caret while new colors are calculated.
      if (box.classList.contains('ed-painted')) {
        while (layer.childElementCount > lines.length) layer.lastChild.remove();
        for (let n = 0; n < lines.length; n++) {
          if (lines[n] === previous[n]) continue;
          if (!layer.children[n]) layer.append(document.createElement('div'));
          layer.children[n].textContent = lines[n];
          previousTokens[n] = null;
        }
      }
      previous = lines;
      worker ??= new Worker(new URL('./code-syntax.js', import.meta.url), { type: 'module' });
      worker.onerror = unavailable;
      worker.onmessage = ({ data }) => {
        if (data.id !== id || !worker) return;
        if (!area.isConnected) return plain();
        if (!data.tokens) return plain('Colors paused for complex syntax.');
        clearTimeout(timer);
        timer = setTimeout(release, 15000);
        data.tokens.forEach((tokens, n) => {
          const key = JSON.stringify(tokens);
          if (key === previousTokens[n]) return;
          if (!layer.children[n]) layer.append(document.createElement('div'));
          paintLine(layer.children[n], lines[n], tokens);
          previousTokens[n] = key;
        });
        previousTokens.length = lines.length;
        scroll();
        box.classList.add('ed-painted');
        hint.textContent = '';
      };
      clearTimeout(timer);
      timer = setTimeout(() => plain('Colors paused. Parsing took too long.'), 1600);
      worker.postMessage({ id, lines, language, indent });
    } catch {
      unavailable();
    }
  }
  area.addEventListener('scroll', scroll);
  area.addEventListener('compositionstart', () => box.classList.add('ed-composing'));
  area.addEventListener('compositionend', () => box.classList.remove('ed-composing'));
  return { render, reset() { source = undefined; plain(); } };
}

// Use the browser's undo stack where available. No rich text or HTML input.
function replace(area, from, to, text, select = false) {
  area.focus();
  area.setSelectionRange(from, to);
  const old = area.value;
  if (!document.execCommand?.('insertText', false, text) && area.value === old) {
    area.setRangeText(text, from, to, 'end');
    area.dispatchEvent(new Event('input', { bubbles: true }));
  }
  area.setSelectionRange(select ? from : from + text.length, from + text.length);
}

function indentSelection(area, unit, outdent) {
  const { value, selectionStart: start, selectionEnd: end } = area;
  if (start === end && !outdent) return replace(area, start, end, unit);
  const first = start ? value.lastIndexOf('\n', start - 1) + 1 : 0;
  const last = end > start && value[end - 1] === '\n' ? end - 1 : end;
  const block = value.slice(first, last);
  const trim = unit === '\t' ? /^\t/ : new RegExp('^(?:\\t| {1,' + unit.length + '})');
  const result = block.split('\n').map(s => outdent ? s.replace(trim, '') : unit + s).join('\n');
  if (block !== result) replace(area, first, last, result, start !== end);
}

// Validate with the native parser but preserve the original tokens verbatim.
// Reserializing the parsed object would lose duplicate keys and large integers.
export function formatJSON(value, unit) {
  if (value.length > 131072) throw Error('Format JSON supports up to 128 KiB of text.');
  try {
    JSON.parse(value);
  } catch {
    throw Error('Check JSON syntax before formatting. Comments and trailing commas are unsupported.');
  }
  const tokens = value.match(/"(?:[^"\\]|\\.)*"|[{}[\],:]|[^\s{}[\],:"]+/g);
  let depth = 0, result = '';
  const newline = () => '\n' + unit.repeat(depth);
  for (let n = 0; n < tokens.length; n++) {
    const token = tokens[n];
    if (token === '{' || token === '[') {
      const close = token === '{' ? '}' : ']';
      if (tokens[n + 1] === close) { result += token + close; n++; }
      else {
        if (++depth > 64) throw Error('JSON is too deeply nested to format.');
        result += token + newline();
      }
    } else if (token === '}' || token === ']') {
      depth--;
      result += newline() + token;
    } else if (token === ',') result += token + newline();
    else result += token === ':' ? ': ' : token;
    if (result.length > 1048576) throw Error('Formatted JSON exceeds the editor size limit.');
  }
  return result + (value.endsWith('\n') ? '\n' : '');
}

export function terminalCommand(program, path) {
  if (!['nano', 'vim'].includes(program) || !path.startsWith('/') ||
      /[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069\uFFFD]/.test(path)) return '';
  return program + " -- '" + path.replaceAll("'", "'\\''") + "'";
}

async function terminalDialog(file, canOpen, machine) {
  const form = document.createElement('form');
  form.className = 'ed-terminal';
  form.innerHTML = `<label><input type="radio" name="editor" value="nano" checked> Nano</label>
    <label><input type="radio" name="editor" value="vim"> Vim</label>
    <code></code><small>Use an installed editor. Check the shell and account before pasting.
    Reload this file in Atlas after saving elsewhere.</small>`;
  const code = form.querySelector('code');
  form.onchange = () => { code.textContent = terminalCommand(form.elements.editor.value, file.path); };
  form.onchange();
  const info = canOpen ? 'Atlas will copy the command and open the console. Paste it when ready.'
    : 'The console is unavailable. Copy the command to use in a shell on this machine.';
  const ok = await ask(machine + '\n\n' + info,
    { title: 'Edit in a terminal', form, confirmLabel: canOpen ? 'Copy & open console' : 'Copy command' });
  return ok && code.textContent;
}

export function attachCodeEditor(panel, area, file, { toast, terminal, canOpen, canEditInShell, machine, indentStyle }) {
  const control = key => panel.querySelector('[data-ed="' + key + '"]');
  const syntax = control('language');
  const indent = control('indent');
  const format = control('format');
  const shell = control('terminal');
  const layer = syntaxLayer(area, panel.querySelector('.ed-hint'));
  syntax.value = languageFor(file.path, area.value);
  indent.value = ['2', '4', 'tabs'].includes(indentStyle) ? indentStyle : indentFor(area.value, syntax.value);
  const unit = () => indent.value === 'tabs' ? '\t' : ' '.repeat(Number(indent.value));
  const shellReason = () =>
    !canEditInShell() ? 'Use a Linux host or LXC with a writable SSH connection.' :
    file.locked || area.readOnly ? 'Terminal editing requires write access.' :
    file.dirty || file.revision === null ? 'Save the file before opening it in a terminal.' :
    !terminalCommand('nano', file.path) ? 'This path cannot be safely pasted in a shell.' : '';
  function refresh() {
    const width = Number(indent.value) || 4;
    panel.style.setProperty('--ed-tab', width);
    layer.render(area.value, syntax.value, width);
    format.hidden = syntax.value !== 'json';
    setDisabled(format, area.readOnly && 'Formatting requires write access.');
    format.title = format.disabled ? '' : 'Format JSON using the selected indentation';
    setDisabled(shell, shellReason());
    shell.title = shell.disabled ? '' : 'Copy a command for Nano or Vim';
  }
  syntax.onchange = indent.onchange = () => {
    layer.reset();
    refresh();
    area.focus();
  };
  format.onclick = () => {
    if (area.readOnly) return;
    try {
      const formatted = formatJSON(area.value, unit());
      if (formatted === area.value) return toast('JSON is already formatted.');
      replace(area, 0, area.value.length, formatted);
      area.setSelectionRange(0, 0);
      area.scrollTop = area.scrollLeft = 0;
    } catch (error) { toast(error.message); }
  };
  shell.onclick = async () => {
    if (shellReason()) return toast(shellReason());
    const open = canOpen();
    const command = await terminalDialog(file, open, machine());
    if (!command || shellReason() || !area.isConnected) return;
    try { await navigator.clipboard.writeText(command); }
    catch { return toast('Clipboard unavailable. Select and copy the command in the Nano / Vim dialog.'); }
    if (!area.isConnected || shellReason()) return;
    toast('Command copied. Paste it in the correct shell when ready.');
    if (open && canOpen()) terminal();
  };
  let escape = false;
  area.setAttribute('aria-description', 'Tab indents. Shift+Tab removes indentation. Press Escape then Tab to leave the editor.');
  area.addEventListener('keydown', e => {
    if (area.readOnly || e.isComposing || e.defaultPrevented || e.altKey || e.key === 'Shift') return;
    const leaving = escape && e.key === 'Tab';
    escape = e.key === 'Escape';
    if (escape && panel.querySelector('.ed-find').hidden) {
      e.stopPropagation();
      return;
    }
    const mod = e.ctrlKey || e.metaKey;
    if ((!mod && e.key === 'Tab' && !leaving) || (mod && ['[', ']'].includes(e.key))) {
      e.preventDefault();
      e.stopPropagation();
      indentSelection(area, unit(), mod ? e.key === '[' : e.shiftKey);
    } else if (!mod && e.key === 'Enter' && !e.shiftKey && syntax.value !== 'plain') {
      const { value, selectionStart: start, selectionEnd: end } = area;
      const before = value.slice(start ? value.lastIndexOf('\n', start - 1) + 1 : 0, start);
      const base = before.match(/^[ \t]*/)[0];
      const pair = { '{': '}', '[': ']', '(': ')' }[before.at(-1)];
      const nested = pair || (['yaml', 'python'].includes(syntax.value) && before.trimEnd().endsWith(':'));
      if (!nested && !base) return;
      e.preventDefault();
      const row = '\n' + base + (nested ? unit() : '');
      const tail = pair && value[end] === pair ? '\n' + base : '';
      replace(area, start, end, row + tail);
      if (tail) area.setSelectionRange(start + row.length, start + row.length);
    }
  });
  return refresh;
}

// Trim unchanged boundaries and cap the comparison matrix and DOM. A pair of
// widely separated edits on a huge log must never lock up the save dialog.
export function reviewLines(original, draft) {
  const lines = text => text === '' ? [] : text.split('\n');
  const a = lines(original), b = lines(draft);
  let first = 0, endA = a.length, endB = b.length;
  while (first < endA && a[first] === b[first]) first++;
  while (endA > first && endB > first && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const m = endA - first, n = endB - first;
  const coarse = (m + 1) * (n + 1) > 250000 || m + n > 12000;
  const matrix = coarse ? null : new Uint16Array((m + 1) * (n + 1));
  const index = (i, j) => i * (n + 1) + j;
  if (matrix) {
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        matrix[index(i, j)] = a[i + first] === b[j + first]
          ? 1 + matrix[index(i + 1, j + 1)] : Math.max(matrix[index(i + 1, j)], matrix[index(i, j + 1)]);
      }
    }
  }
  let i = 0, j = 0, added = 0, removed = 0, truncated = false;
  const rows = [];
  while (i < m || j < n) {
    if (matrix && i < m && j < n && a[i + first] === b[j + first]) { i++; j++; continue; }
    const del = j === n || (i < m && (!matrix || matrix[index(i + 1, j)] >= matrix[index(i, j + 1)]));
    const line = first + (del ? i++ : j++);
    const content = (del ? a : b)[line];
    if (del) removed++; else added++;
    if (rows.length >= 240 || content.length > 600) truncated = true;
    if (rows.length < 240) rows.push({ del, line: line + 1, content: content.slice(0, 600) });
  }
  return { rows, added, removed, truncated, coarse };
}

export async function reviewSave(file, value, machine, sftp, backupEdits = false) {
  const create = file.revision === null;
  // A distinct sibling for each save. The server uses create-only SFTP staging.
  const backup = !create && sftp ? file.path + '.atlas-' + Date.now() + '.bak' : '';
  const form = document.createElement('form');
  form.className = 'ed-review';
  form.innerHTML = `<details open>
    <summary>Review changes <span></span></summary>
    <div class="ed-diff" tabindex="0" role="region" aria-label="Changes by line"></div>
    <small></small></details>
    ${backup ? `<label><input type="checkbox" autocomplete="off" ${backupEdits ? 'checked' : ''}> Back up the original before saving</label>` : ''}
    <small class="ed-backup"></small>`;
  const { rows, added, removed, truncated, coarse } = reviewLines(file.original, value);
  const details = form.querySelector('details');
  details.hidden = !rows.length;
  details.querySelector('summary span').textContent = coarse ? 'Changed region' : `+${added}   −${removed}`;
  const diff = details.querySelector('.ed-diff');
  for (const { del, line, content } of rows) {
    const row = document.createElement('div');
    row.className = del ? 'ed-minus' : 'ed-plus';
    row.textContent = (del ? '− ' : '+ ') + line + '  ' + content;
    diff.append(row);
  }
  details.querySelector('small').textContent = [
    coarse && 'Large edit. The full changed region includes unchanged lines.',
    truncated && 'Preview shortened. Check the file in the editor before saving.',
  ].filter(Boolean).join(' ');
  form.querySelector('.ed-backup').textContent = backup
    ? 'New copy in this folder. Avoid public directories or secrets. ' + backup
    : create ? 'New file. There is no original to back up.' : 'Backups require SFTP. Download your draft before saving if needed.';
  const confirmed = await ask(`${create ? 'Create' : 'Replace'} ${file.path} on ${machine}?`, { form });
  return confirmed ? { backup: form.querySelector('input')?.checked ? backup : '' } : null;
}
