import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { attachCodeEditor, codeControls, formatJSON, languageFor, reviewLines, terminalCommand } from '../public/code-editor.js';
import { tokenize } from '../public/code-syntax.js';

const samples = {
  'app.json': ['json', '{"enabled":true,"name":"app"}'],
  'compose.yml': ['yaml', 'services:\n  web:\n    image: my-server'],
  'server.service': ['properties', '[Service]\nExecStart=/bin/task'],
  'config.toml': ['toml', '[server]\nname="demo"'],
  '.bashrc': ['shell', 'export PATH="/usr/bin"'],
  'nginx.conf': ['nginx', 'server {\n listen 80;\n}'],
  'Dockerfile': ['dockerFile', 'FROM debian:stable'],
  'main.py': ['python', 'def main():\n    return True'],
  'main.js': ['javascript', 'const answer = 42;'],
  'module.ts': ['typescript', 'let counter: number = 2;'],
  'index.html': ['html', '<main>Hello</main>'],
  'app.css': ['css', 'h1 { color: red; }'],
  'document.xml': ['xml', '<app name="hello"/>'],
  'run.ps1': ['powerShell', 'Write-Host "Hello"'],
  'main.go': ['go', 'package main'],
  'lib.rs': ['rust', 'pub fn main() {}'],
  'App.java': ['java', 'public class App {}'],
  'main.c': ['c', 'int main(void) { return 0; }'],
  'lib.cpp': ['cpp', 'int main() { return 0; }'],
  'App.cs': ['csharp', 'public class App {}'],
};

test('all bundled modes detect the expected files and give ordered, bounded tokens', () => {
  for (const [name, [language, source]] of Object.entries(samples)) {
    assert.equal(languageFor('/opt/' + name, source), language);
    const lines = source.split('\n');
    const tokens = tokenize({ language, lines, indent: 2 });
    assert.equal(tokens.length, lines.length);
    assert.ok(tokens.flat().length > 0, language);
    tokens.forEach((row, n) => {
      let pos = 0;
      for (const [from, to, style] of row) {
        assert.ok(from >= pos && to > from && to <= lines[n].length, language);
        assert.match(style, /^[\w-]+$/);
        pos = to;
      }
    });
  }
  assert.equal(languageFor('/etc/nginx/sites-enabled/proxy', ''), 'nginx');
  assert.equal(languageFor('.env.local', ''), 'properties');
  assert.equal(languageFor('/bin/run', '#!/usr/bin/env python3'), 'python');
  assert.equal(languageFor('/unknown', ''), 'plain');
  assert.equal(tokenize({ language: '__proto__' }), undefined);
  assert.equal(tokenize({ language: 'javascript', lines: Array(2000).fill('let a = 123, b = 0, c = 1, d = 2;'), indent: 4 }), undefined);
});

test('JSON formatting preserves large numbers, duplicate keys, escapes and the final newline', () => {
  const input = String.raw`{"id":9007199254740993,"id":-1.00e+99,"a":["x\"}","\\",true,null,{},[]]}`;
  const formatted = formatJSON(input + '\n', '\t');
  assert.equal(formatted.replace(/[\n\t ]/g, ''), input);
  assert.ok(formatted.endsWith('}\n'));
  assert.equal(formatJSON(input, '  ').at(-1), '}');
  assert.equal(formatJSON(' "a b"  ', '  '), '"a b"');
  assert.equal(formatJSON('null', '  '), 'null');
  assert.throws(() => formatJSON('{"id":,}', '  '), /syntax/);
  assert.throws(() => formatJSON('['.repeat(99) + ']'.repeat(99), '  '), /deeply/);
  assert.throws(() => formatJSON(' '.repeat(131073), '  '), /128 KiB/);
});

test('line review labels edits on both sides, strips common lines and bounds large previews', () => {
  const review = reviewLines('name\nalpha\nsame\nbeta\n', 'name\nnew\nsame\nedit\n');
  assert.deepEqual(review.rows, [
    { line: 2, content: 'alpha', del: true }, { line: 2, content: 'new', del: false },
    { line: 4, content: 'beta', del: true }, { line: 4, content: 'edit', del: false },
  ]);
  assert.equal(review.added, 2);
  assert.equal(review.removed, 2);
  assert.equal(reviewLines('', 'line').removed, 0);
  assert.equal(reviewLines('line', '').added, 0);
  assert.equal(reviewLines('line', 'line\n').added, 1);
  const large = reviewLines('old\n'.repeat(5000), 'new\n'.repeat(5000));
  assert.ok(large.coarse && large.truncated);
  assert.equal(large.rows.length, 240);
  assert.equal(reviewLines('', 'x'.repeat(610)).rows[0].content.length, 600);
});

test('terminal shortcuts build a single quoted argument only for safe absolute paths', () => {
  assert.equal(terminalCommand('nano', "/a'b $(echo text)"), "nano -- '/a'\\''b $(echo text)'");
  assert.equal(terminalCommand('vim', '/-file'), "vim -- '/-file'");
  for (const path of ['relative', '/a\nb', '/a\rb', '/a\u001bb', '/a\u202eb', '/a\u0085b', '/nul\0'])
    assert.equal(terminalCommand('nano', path), '');
  assert.equal(terminalCommand('unknown', '/etc/config'), '');
});

function fixture(t) {
  const { window } = new JSDOM(`<section>${codeControls(() => '')}
    <div class="ed-find" hidden></div><div class="ed-code"><pre></pre><textarea></textarea></div></section>`);
  const { document } = window;
  const workers = [];
  class MockWorker {
    constructor() { workers.push(this); }
    postMessage(data) { this.last = data; }
    finish({ id, ...data } = this.last) { this.onmessage({ data: { id, tokens: tokenize(data) } }); }
    terminate() { this.stopped = true; }
  }
  const prior = { document: globalThis.document, Event: globalThis.Event, Worker: globalThis.Worker };
  Object.assign(globalThis, { document, Event: window.Event, Worker: MockWorker });
  const panel = document.querySelector('section');
  const area = panel.querySelector('textarea');
  const file = { path: '/etc/app.json', revision: 'r1' };
  area.value = '{}';
  const refresh = attachCodeEditor(panel, area, file, { canEditInShell: () => true });
  area.addEventListener('input', refresh);
  const key = (key, extra) => {
    const event = new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra });
    area.dispatchEvent(event);
    return event.defaultPrevented;
  };
  const set = value => { area.value = value; refresh(); };
  t.after(() => {
    set('x'.repeat(2100));
    window.close();
    Object.assign(globalThis, prior);
  });
  return { workers, area, panel, key, set, refresh };
}

test('native fallback handles multiline indent, unindent, Enter, IME and read-only state', t => {
  const { area, key, set, panel, refresh } = fixture(t);
  set('one\ntwo\nthree');
  area.setSelectionRange(0, 8);
  assert.ok(key('Tab'));
  assert.equal(area.value, '  one\n  two\nthree');
  key('Tab', { shiftKey: true });
  assert.equal(area.value, 'one\ntwo\nthree');
  set('{}');
  area.setSelectionRange(1, 1);
  key('Enter');
  assert.equal(area.value, '{\n  \n}');
  assert.equal(area.selectionStart, 4);
  assert.ok(!key('Enter', { isComposing: true }));
  key('Escape');
  assert.ok(!key('Tab'));
  area.readOnly = true;
  refresh();
  assert.ok(!key('Tab'));
  assert.ok(panel.querySelector('[data-ed=terminal]').disabled);
  assert.ok(panel.querySelector('[data-ed=format]').disabled);
});

test('rendering treats file text as data, ignores delayed replies and degrades without losing edits', t => {
  const { panel, area, set, workers } = fixture(t);
  const value = '{"html":"<iframe src=/demo>","size":10}';
  set(value);
  const worker = workers[0], first = worker.last;
  worker.finish();
  assert.equal(panel.querySelector('iframe'), null);
  assert.equal(panel.querySelector('pre').textContent, value);
  assert.equal(panel.querySelector('.syn-property').textContent, '"html"');
  set('{"fresh":42}');
  worker.finish(first);
  assert.equal(panel.querySelector('pre').textContent, area.value);
  worker.finish();
  assert.equal(panel.querySelector('.syn-number').textContent, '42');
  worker.onerror();
  assert.ok(worker.stopped);
  assert.equal(panel.querySelector('.ed-painted'), null);
  assert.equal(area.value, '{"fresh":42}');
  set('a'.repeat(131073));
  assert.equal(workers.length, 1);
  assert.equal(area.value.length, 131073);
});
