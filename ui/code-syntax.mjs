// This file only runs in a dedicated worker. Remote file contents can be
// malformed or expensive to parse. Never return HTML, CSS or scripts.
import { StringStream } from '@codemirror/streamparser';
import { javascript, json, typescript } from '@codemirror/legacy-modes/mode/javascript';
import { yaml } from '@codemirror/legacy-modes/mode/yaml';
import { toml } from '@codemirror/legacy-modes/mode/toml';
import { properties } from '@codemirror/legacy-modes/mode/properties';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import { python } from '@codemirror/legacy-modes/mode/python';
import { css } from '@codemirror/legacy-modes/mode/css';
import { html, xml } from '@codemirror/legacy-modes/mode/xml';
import { dockerFile } from '@codemirror/legacy-modes/mode/dockerfile';
import { nginx } from '@codemirror/legacy-modes/mode/nginx';
import { go } from '@codemirror/legacy-modes/mode/go';
import { rust } from '@codemirror/legacy-modes/mode/rust';
import { powerShell } from '@codemirror/legacy-modes/mode/powershell';
import { c, cpp, java, csharp } from '@codemirror/legacy-modes/mode/clike';

const modes = { javascript, typescript, json, yaml, toml, properties, shell, python, css, html, xml,
  dockerFile, nginx, go, rust, powerShell, c, cpp, java, csharp };

export function tokenize({ language, lines, indent }) {
  if (!Object.hasOwn(modes, language)) return;
  const parser = modes[language];
  const state = parser.startState?.(indent) ?? {};
  const result = [];
  let count = 0;
  for (const line of lines) {
    const stream = new StringStream(line, indent, indent);
    const tokens = [];
    if (!line) parser.blankLine?.(state, indent);
    // A mode can change state without consuming text, but must eventually advance.
    let stalled = 0;
    while (!stream.eol()) {
      stream.start = stream.pos;
      const style = parser.token(stream, state);
      if (stream.start === stream.pos) {
        if (++stalled > 8) return;
        continue;
      }
      stalled = 0;
      if (!style) continue;
      const color = style.split(' ').at(-1);
      // INI and other modes may return one letter per token.
      const last = tokens.at(-1);
      if (last && last[1] === stream.start && last[2] === color) {
        last[1] = stream.pos;
        continue;
      }
      if (++count > 16000) return;
      tokens.push([stream.start, stream.pos, color]);
    }
    result.push(tokens);
  }
  return result;
}

if (typeof self !== 'undefined') {
  self.onmessage = ({ data }) => {
    let tokens;
    try {
      tokens = tokenize(data);
    } catch {
      // Keep the native editor usable even if the parser rejects the input.
    }
    self.postMessage({ id: data.id, tokens });
  };
}
