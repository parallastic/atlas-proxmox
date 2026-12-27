import test from 'node:test';
import assert from 'node:assert/strict';
import { pageMotion, settlePage } from '../public/motion.js';

function workspace() {
  const pages = [], files = {}, desk = {}, main = {};
  const surface = (el) => Object.assign(el, {
    animate(frames, options) {
      const run = { el, ...options, cancel() { this.cancelled = true; } };
      pages.push(run);
      return run;
    }
  });
  const root = {
    file: surface(files),
    querySelector(selector) {
      if (selector === '#desk') return surface(desk);
      if (selector === '#main') return surface(main);
      return root.file;
    }
  };
  return { root, pages, files, desk, main, surface };
}

test('navigation changes the active surface once and cancels interrupted arrivals', (t) => {
  t.after(() => delete globalThis.matchMedia);
  globalThis.matchMedia = () => ({ matches: true });
  const { root, pages, files, desk, main, surface } = workspace();
  const go = (page, node = 'north') => pageMotion(root, page, node);
  go('services');
  go('startup');
  go('startup');
  go('startup', 'south');
  go('consoles');
  go('files');
  go('files');
  root.file = surface({});
  go('files');
  assert.deepEqual(pages.map(({ el }) => el), [main, main, main, desk, files, root.file]);
  assert.ok(pages.slice(0, -1).every((a) => a.cancelled));
  assert.ok(!pages.at(-1).cancelled);
  assert.ok(pages.every((a) => a.id === 'atlas-page'));
});

test('no movement with reduced motion or after a report goes away', async (t) => {
  t.after(() => delete globalThis.matchMedia);
  const { root, pages, main } = workspace();
  globalThis.matchMedia = () => ({ matches: false });
  pageMotion(root, 'services', 'north');
  pageMotion(root, 'startup', 'north');
  globalThis.matchMedia = () => ({ matches: true });
  main.isConnected = true;
  const pending = settlePage(main, Promise.resolve());
  main.isConnected = false;
  await pending;
  assert.deepEqual(pages, []);
});
