import assert from 'node:assert/strict';
import { after, afterEach, test } from 'node:test';
import { JSDOM } from 'jsdom';
import xterm from '@xterm/xterm';
import { commandEditor, releaseTerminal, terminalDirectory } from '../public/console-tools.js';

const { window } = new JSDOM('', { url: 'https://atlas.invalid/', pretendToBeVisual: true });
const { document, localStorage } = window;
Object.assign(globalThis, { window, document, localStorage });
afterEach(() => document.body.replaceChildren());
after(() => window.close());

function pane(name) {
  const el = document.createElement('article');
  el.innerHTML = '<h2></h2><button data-desk="edit-command"></button><div tabindex="0"></div>';
  el.querySelector('h2').textContent = name;
  document.body.append(el);
  const output = el.querySelector('div');
  output.getClientRects = () => [{}];
  const term = { modes: {}, focus: () => output.focus(), dispose() {} };
  const t = { el, output, term, dialog: { open: false }, sent: [] };
  t.editor = commandEditor(t, () => t.term === term, value => t.sent.push(value));
  t.editor.toggle();
  return t;
}
function type(input, value) {
  input.setRangeText(value, input.selectionStart, input.selectionEnd, 'end');
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
}
function key(input, event, key = 'Enter', options = {}) {
  input.dispatchEvent(new window.KeyboardEvent(event, { bubbles: true, cancelable: true, key, ...options }));
}

test('each editor keeps its own selection and only sends to its own terminal on explicit submission', () => {
  const a = pane('web'), b = pane('db');
  type(b.editor.input, 'pwd');
  const input = a.editor.input;
  input.focus();
  type(input, 'echo wrong');
  input.setSelectionRange(5, 10);
  type(input, 'right');
  assert.equal(input.value, 'echo right');
  assert.match(input.getAttribute('aria-label'), /web/);
  assert.equal(input.autocomplete, 'off');
  for (const options of [{ shiftKey: true }, { ctrlKey: true }, { isComposing: true }, { repeat: true }]) {
    key(input, 'keydown', 'Enter', options);
    key(input, 'keyup', 'Enter', options);
  }
  key(input, 'keydown');
  key(input, 'keydown', 'Enter', { repeat: true });
  assert.deepEqual(a.sent, []);
  key(input, 'keyup');
  assert.deepEqual(a.sent, ['echo right\r']);
  assert.equal(input.value, '');
  assert.equal(document.activeElement, a.output);
  assert.deepEqual(b.sent, []);
  b.term.modes.bracketedPasteMode = true;
  b.el.querySelector('.ac-command .primary').click();
  assert.deepEqual(b.sent, ['\x1b[200~pwd\x1b[201~\r']);
  assert.equal(localStorage.length, 0);
});

test('paste rejects multiple lines and controls before normalization and validates length in bytes', () => {
  const t = pane('web'), input = t.editor.input;
  const submit = t.el.querySelector('.ac-command .primary');
  assert.ok(submit.disabled);
  type(input, 'echo ');
  for (const text of ['x\ry', 'x\ny', '\u2028', 'x\t', '\x1b[201~', '\x03', '\x7f', '\x9b']) {
    const paste = new window.Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(paste, 'clipboardData', { value: { getData: () => text } });
    input.dispatchEvent(paste);
    assert.ok(paste.defaultPrevented);
    assert.equal(input.value, 'echo ');
    assert.ok(submit.disabled);
    submit.click();
  }
  t.editor.insert('🍎'.repeat(1000));
  assert.ok(submit.disabled);
  assert.match(t.el.querySelector('small').textContent, /4,000/);
  input.select();
  t.editor.insert('echo 🍎');
  assert.equal(submit.disabled, false);
  key(input, 'keydown', 'Escape');
  assert.equal(input.value, '');
  assert.deepEqual(t.sent, []);
  assert.equal(document.activeElement, t.output);
});

test('disconnect erases the draft and stale callbacks cannot send to a new shell', () => {
  const t = pane('web');
  const { input, insert } = t.editor;
  const submit = t.el.querySelector('.ac-command .primary');
  type(input, 'pwd');
  key(input, 'keydown');
  releaseTerminal(t);
  t.term = { modes: {} };
  insert('ignored');
  key(input, 'keyup');
  submit.click();
  assert.equal(input.value, '');
  assert.equal(t.editor, null);
  assert.equal(t.el.querySelector('.ac-command'), null);
  assert.deepEqual(t.sent, []);
});

// Use xterm's real buffer and OSC parser without opening a socket or mounting a renderer.
function shell(t, guest) {
  const term = new xterm.Terminal();
  const hint = terminalDirectory(term, guest);
  t.after(() => { hint.dispose(); term.dispose(); });
  const write = text => new Promise(resolve => term.write(text, resolve));
  return { ...hint, write };
}

test('directory follows a local idle prompt only, never a typed command, scrollback, SSH destination or app', async t => {
  const { read, write, reset } = shell(t, { name: 'guest.example', type: 'lxc', node: 'pve' });
  await write('root@guest:/var/log# ');
  assert.equal(read(), '/var/log');
  await write('cd /opt');
  assert.equal(read(), undefined);
  await write('\x1b[7D');
  assert.equal(read(), undefined);
  await write('\r\nroot@guest:~# ');
  assert.equal(read(), '/root');
  reset(); // A command was submitted and the terminal has not echoed it yet.
  assert.equal(read(), undefined);
  await write('\r\nalex@guest.example:~/My Files$ ');
  assert.equal(read(), '/home/alex/My Files');
  for (const line of ['root@pve:/tmp# ', 'root@guest.fake:/tmp# ', 'Password: ', 'root@guest:/../tmp# ']) {
    await write('\r\n' + line);
    assert.equal(read(), undefined);
  }
  await write('\x1b[?1049h\r\nroot@guest:/tmp# ');
  assert.equal(read(), undefined);
});

test('OSC 7 accepts a validated local path, resets on output or reconnect and ignores foreign or malformed URLs', async t => {
  const { read, reset, write } = shell(t, { type: 'node', node: 'pve' });
  const report = value => write('\x1b]7;' + value + '\x07');
  await report('file://pve/var/My%20Files/');
  assert.equal(read(), '/var/My Files');
  reset();
  assert.equal(read(), undefined);
  await report('file://pve/');
  assert.equal(read(), '/');
  await write('\r\n');
  assert.equal(read(), undefined);
  for (const value of ['file://other/var', 'file://pve/..', 'file://pve/foo%2fbar', 'file://pve/%1b',
    'file://pve/%', 'file://pve/a?b', 'file://user@pve/tmp', 'https://pve/tmp']) {
    await report(value);
    assert.equal(read(), undefined);
  }
});

test('switching can skip the warning only at a local empty prompt on the live cursor line', async t => {
  const { write, atPrompt, reset } = shell(t, { type: 'lxc', name: 'jellyfin' });
  assert.equal(atPrompt(), false);
  await write('\x1b[32mroot@jellyfin\x1b[0m:~# ');
  assert.equal(atPrompt(), true);
  reset(); // A submitted line has not been echoed back yet.
  assert.equal(atPrompt(), false);
  await write('\r\nalex@jellyfin:~/App Data$ ');
  assert.equal(atPrompt(), true);
  await write('ls -l');
  assert.equal(atPrompt(), false);
  await write('\x1b[5D'); // The cursor is before a pending command.
  assert.equal(atPrompt(), false);
  await write('\r\n\x1b]7;file://jellyfin/root\x07');
  assert.equal(atPrompt(), false);
  for (const line of ['Password: ', 'root@remote:~# ', 'custom> ', 'root@jellyfin:~# sleep 60', '']) {
    await write('\r\n' + line);
    assert.equal(atPrompt(), false);
  }
  await write('\x1b[?1049h\r\nroot@jellyfin:~# ');
  assert.equal(atPrompt(), false);
});

test('host shell prompt recognition supports a short local hostname and an absolute directory', async t => {
  const { write, atPrompt } = shell(t, { type: 'node', node: 'pve.example' });
  await write('root@pve:/etc/pve# ');
  assert.equal(atPrompt(), true);
  await write('apt-get update\r\n');
  assert.equal(atPrompt(), false);
  await write('Fetched lists\r\nroot@pve:/etc/pve# ');
  assert.equal(atPrompt(), true);
});
