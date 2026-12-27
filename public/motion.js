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
