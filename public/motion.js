// Animate the container once per interaction. Leave data cells, terminal
// buffers and resize observers alone while metrics are refreshing.
const enabled = (el) => el?.animate && globalThis.matchMedia?.('(prefers-reduced-motion: no-preference)').matches;
const timing = { duration: 165, easing: 'cubic-bezier(.2,.78,.24,1)' };
export function reveal(el) {
  if (!enabled(el)) return;
  el.getAnimations()
    .find((a) => a.id === 'atlas-content')
    ?.cancel();
  el.animate({ opacity: [0.72, 1] }, { id: 'atlas-content', ...timing });
}
export function captureSize(el) {
  if (!enabled(el) || !el.isConnected) return;
  const before = el.getBoundingClientRect();
  if (!before.height) return;
  return () => {
    if (!el.isConnected) return;
    el.getAnimations()
      .find((a) => a.id === 'atlas-resize')
      ?.cancel();
    const after = el.getBoundingClientRect();
    if (!after.height) return;
    const props = {};
    for (const key of ['width', 'height']) {
      if (Math.abs(before[key] - after[key]) > 1) props[key] = [before[key] + 'px', after[key] + 'px'];
    }
    if (Object.keys(props).length) el.animate(props, { id: 'atlas-resize', ...timing });
  };
}

// A single navigation boundary for all routes, including the two persistent
// surfaces. An animation never owns navigation or delays a terminal event.
const arrivals = new WeakMap();
export function pageMotion(workspace, page, node) {
  const previous = arrivals.get(workspace);
  const selector = page === 'consoles' ? '#desk'
    : page === 'files' ? ':scope > :is(#files, .file-root):not([hidden])'
    : '#main';
  const surface = workspace.querySelector(selector);
  if (previous?.page === page && previous.node === node && previous.surface === surface) return;
  previous?.animation?.cancel();
  const state = { page, node, surface };
  arrivals.set(workspace, state);
  if (!enabled(surface) || surface.hidden) return;
  const frames = { opacity: [0.16, 1] };
  // Keep terminal text and the active cursor on whole pixels.
  if (page !== 'consoles') frames.translate = ['0 7px', '0 0'];
  state.animation = surface.animate(frames, { ...timing, duration: 255, id: 'atlas-page' });
  if (page !== previous?.page) {
    const link = workspace.parentElement?.querySelector('aside [aria-current="page"]');
    link?.animate?.({ opacity: [0.55, 1] }, { ...timing, id: 'atlas-selected' });
  }
}

// Slow reports can replace a placeholder after the page has arrived. Don't
// replay the whole page or flash a second entrance on a cache hit.
export async function settlePage(el, work) {
  if (!enabled(el)) return work;
  const start = performance.now();
  await work;
  if (!el.isConnected || performance.now() - start < 145 || !enabled(el)) return;
  el.animate({ opacity: [0.38, 1], translate: ['0 4px', '0 0'] },
    { ...timing, duration: 205, id: 'atlas-results' });
}
