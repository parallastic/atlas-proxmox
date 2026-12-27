import test from 'node:test';
import assert from 'node:assert/strict';
import { pinChange, pinKeyFor } from '../public/dock.js';
import { pins } from '../public/context.js';

test('terminal and Files can be pinned independently without implicit pairing', () => {
  const term = pinChange(null, '100', 'right');
  assert.deepEqual(term, { side: 'right', ids: ['100'] });
  const both = pinChange(term, 'panel:100', 'right');
  assert.deepEqual(both.ids, ['100', 'panel:100']);
  assert.deepEqual(pinChange(both, '100', 'none'), { side: 'right', ids: ['panel:100'] });
  const solo = pinChange(null, 'panel:100', 'left');
  assert.deepEqual(solo.ids, ['panel:100']);
  assert.deepEqual(pinChange(solo, 'panel:100', 'left', 'pair').ids, ['100', 'panel:100']);
  assert.deepEqual(pinChange(solo, 'panel:100', 'none'), null);
});
test('two shell keys on one machine move together and an extra pin requires a replacement choice', () => {
  const state = pinChange(pinChange(null, 'node:a', 'left'), 'node:a#2', 'left');
  const other = pinChange(state, 'node:a#2', 'right');
  assert.deepEqual(other, { ids: ['node:a', 'node:a#2'], side: 'right' });
  assert.equal(pinChange(other, '101', 'right'), other);
  assert.deepEqual(
    pins('101', other)
      .filter((x) => x.side === 'right')
      .map((x) => x.mode),
    ['upper', 'lower'],
  );
  assert.deepEqual(pinChange(other, '101', 'right', 'upper').ids, ['101', 'node:a#2']);
  assert.deepEqual(pinChange(other, 'files', 'right', 'lower').ids, ['node:a', 'files']);
  assert.deepEqual(other.ids, ['node:a', 'node:a#2']);
});
test('pane keys keep each numbered companion separate from its parent and from the page explorer', () => {
  const lookup = (cls, data) => ({ dataset: {}, closest: (k) => (k === cls ? { dataset: data } : null) });
  assert.equal(pinKeyFor(lookup('.ac-companion', { acFor: 'node:north#2' })), 'panel:node:north#2');
  assert.equal(pinKeyFor(lookup('.ac-tile', { acId: 'node:north#2' })), 'node:north#2');
  assert.equal(pinKeyFor(lookup('#files', {})), 'files');
  assert.deepEqual(pinChange(null, 'files', 'right').ids, ['files']);
});
test('repeated additions, moves and unpins never exceed two unique active keys', () => {
  const keys = ['node:alpha', 'node:alpha#2', '101', 'panel:101', 'files'];
  for (const a of keys)
    for (const b of keys)
      for (const c of keys) {
        const pair = pinChange(pinChange(null, a, 'left'), b, 'left');
        for (const mode of ['normal', 'upper', 'lower'])
          for (const side of ['right', 'left', 'none']) {
            const next = pinChange(pair, c, side, mode);
            if (!next) continue;
            assert.ok(next.ids.length <= 2 && next.ids.length > 0);
            assert.equal(next.ids.length, new Set(next.ids).size);
            assert.ok(next.ids.every((x) => keys.includes(x)));
          }
      }
});
