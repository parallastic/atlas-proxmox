// Page history belongs to the signed-in tab. Terminals and explorers already
// keep their own cursor, path and scroll state while hidden.
const scrollers = [
  '.oo-body', '.om-content', '.guests .scroll', '#taskRows', '.sv-list',
  '.mg-people', '.hr-list', '.hr-events', '.hr-machines', '.ix-table',
  '.hr-update-main', '.hr-versions', '.hr-backup-layout .hr-section',
  '.hr-machine-list', '.hr-inspector',
];
const positions = new WeakMap();
let pending;

export function savePosition(main, entry) {
  if (!main || main.hidden || !entry) return;
  const offsets = [];
  for (const selector of scrollers) {
    main.querySelectorAll(selector).forEach((el, index) => {
      if (el.scrollTop || el.scrollLeft) offsets.push({ selector, index, top: el.scrollTop, left: el.scrollLeft });
    });
  }
  positions.set(entry, { top: main.scrollTop, left: main.scrollLeft, offsets });
}

export function cancelRestore() {
  pending?.();
}

export function restorePosition(main, entry) {
  cancelRestore();
  if (!main || main.hidden) return;
  const saved = positions.get(entry);
  main.scrollLeft = saved?.left || 0;
  main.scrollTop = saved?.top || 0;
  if (!saved) return;

  // Some reports arrive after the first paint. Stop as soon as the target is
  // present or the user takes control. Never observe normal metric updates.
  let offsets = saved.offsets;
  function apply() {
    if (!main.isConnected) return true;
    if (saved.top > main.scrollTop) main.scrollTop = saved.top;
    offsets = offsets.filter(({ selector, index, top, left }) => {
      const el = main.querySelectorAll(selector)[index];
      if (!el) return true;
      el.scrollLeft = left;
      el.scrollTop = top;
      return el.scrollTop < top - 1 || el.scrollLeft < left - 1;
    });
    return !offsets.length && main.scrollTop >= saved.top - 1;
  }
  if (apply() || !window.MutationObserver) return;
  const observer = new window.MutationObserver(() => { if (apply()) stop(); });
  const events = ['pointerdown', 'wheel', 'keydown', 'touchstart'];
  const timer = setTimeout(stop, 3000);
  function stop() {
    observer.disconnect();
    clearTimeout(timer);
    for (const event of events) main.removeEventListener(event, stop, true);
    if (pending === stop) pending = undefined;
  }
  pending = stop;
  for (const event of events) main.addEventListener(event, stop, { capture: true, passive: true });
  observer.observe(main, { childList: true, subtree: true });
}
