import { icon } from './icons.js';

const help = {
  overview: 'Compare node health, containers and virtual machines. Guest shows the percentage of allocated CPU in use. Host shows how much of its node’s CPU each machine uses. Sort RAM by percentage or amount used. Open a machine for its console, files and power controls.',
  consoles: 'Open host shells, container terminals and VM displays. Use the machine name to switch targets in place. Drag a title bar to swap positions or pin a console alongside another page.',
  files: 'Browse files on a host, container or VM. Add a second explorer to transfer files between machines, even on different nodes.',
  services: 'Inspect services inside Linux containers, including their status, logs and listening ports when available. Host services are under Node services.',
  startup: 'Review which machines start with the host, their boot order and delays. Select a node to see its startup sequence.',
  storage: 'Check storage capacity and view volumes on this node. Manage ISO images and container templates when uploads and deletion are enabled.',
  health: 'Check root disk space, backup jobs, the latest visible backups and VM guest access. A listed backup does not confirm that it can be restored.',
  errors: 'Review recent errors reported by the node and its machines. Filter the log to investigate one machine or time period.',
  updates: 'Check local APT lists without installing anything. Update packages lets root@pam review machines across nodes, refresh lists or install upgrades and follow the output. Use the sidebar version to update Atlas itself.',
  tasks: 'Review Proxmox jobs such as backups, starts and shutdowns. Open a task to see its outcome and log.',
  users: 'Review Proxmox accounts, groups and permissions for the cluster. Account changes depend on your role and installation settings.',
  cluster: 'See which hosts belong to this Proxmox cluster, review cluster jobs and set up host access for files and package checks.',
  network: 'Inspect bridges and network adapters. Use IP addresses to see known addresses across machines and check for conflicts.',
  firewall: 'Review rules for the datacenter, a node or a machine. Choose the target before adding a rule. New rules start disabled.',
  system: 'Inspect system services running on the Proxmox host itself. View logs and manage supported services. For services inside containers, open Services.',
};

export function pageHelp(page) {
  return `<button type="button" class="page-help" data-page-help="${page}" aria-label="About this page">${icon('Info', 17)}</button>`;
}

// Derive the native disabled state and its explanation from the same check.
// Keep form fields natively disabled so they cannot submit restricted values.
export function disabledAttrs(reason, esc) {
  return reason ? `disabled aria-description="${esc(reason)}"` : '';
}
export function disabledProps(reason) {
  return { disabled: !!reason, 'aria-description': reason || undefined };
}
export function setDisabled(el, reason) {
  el.disabled = !!reason;
  if (reason) el.setAttribute('aria-description', reason);
  else el.removeAttribute('aria-description');
}

// Share one tooltip across headings, locked tools, and disabled form fields.
export function installPageHelp() {
  let anchor, tip, pinned, timer, previous, observer;
  function button(el) {
    const target = el?.closest?.('[data-page-help], [aria-description]:disabled, [aria-description][aria-disabled=true], [data-limit]');
    // Power menus already print each restriction next to its command.
    return target?.matches('[role=menuitem]') && target.querySelector('small') ? null : target;
  }
  const message = el => el.dataset.pageHelp ? help[el.dataset.pageHelp] : el.getAttribute('aria-description');
  function close() {
    clearTimeout(timer);
    observer?.disconnect();
    if (anchor && anchor.getAttribute('aria-describedby') === tip.id) {
      if (previous) anchor.setAttribute('aria-describedby', previous);
      else anchor.removeAttribute('aria-describedby');
    }
    tip?.remove();
    tip = anchor = null;
    pinned = false;
  }
  function show(el) {
    clearTimeout(timer);
    if (anchor === el || !message(el)) return;
    close();
    anchor = el;
    tip = document.createElement('div');
    tip.id = 'atlas-page-help';
    tip.setAttribute('role', 'tooltip');
    tip.textContent = message(el);
    // A modal makes the rest of the document inert, including body tooltips.
    (el.closest('dialog') || document.body).append(tip);
    const r = el.getBoundingClientRect();
    const left = Math.min(r.left - 8, window.innerWidth - tip.offsetWidth - 12);
    tip.style.left = Math.max(12, left) + 'px';
    tip.style.top = (r.bottom + tip.offsetHeight + 20 > window.innerHeight
      ? Math.max(8, r.top - tip.offsetHeight - 6) : r.bottom + 6) + 'px';
    previous = anchor.getAttribute('aria-describedby');
    if (!previous) anchor.setAttribute('aria-describedby', tip.id);
    observer ??= new MutationObserver(() => {
      if (anchor && (!anchor.isConnected || button(anchor) !== anchor || tip.textContent !== message(anchor))) close();
    });
    // Watch removal of the anchor or its ancestors, without subscribing to
    // unrelated terminal output and live metrics elsewhere in the workspace.
    for (let parent = anchor.parentElement; parent; parent = parent.parentElement)
      observer.observe(parent, { childList: true });
    observer.observe(anchor, { attributes: true, attributeFilter: ['disabled', 'aria-disabled', 'aria-description'] });
    tip.onpointerenter = () => clearTimeout(timer);
    tip.onpointerleave = leave;
  }
  function leave() {
    if (!pinned && !anchor?.matches(':focus-visible')) timer = setTimeout(close, 140);
  }
  document.addEventListener('pointerover', e => {
    const el = button(e.target);
    if (el && e.pointerType !== 'touch') show(el);
  });
  document.addEventListener('pointerdown', e => {
    // Disabled native buttons do not fire click events on touch screens.
    const el = button(e.target);
    if (e.pointerType === 'touch' && el?.matches(':disabled')) {
      show(el);
      pinned = true;
    } else if (pinned && el !== anchor) close();
  });
  document.addEventListener('pointerout', e => {
    if (anchor?.contains(e.target) && !anchor.contains(e.relatedTarget)) leave();
  });
  document.addEventListener('focusin', e => {
    const el = button(e.target);
    if (el) show(el);
    else if (tip) close();
  });
  document.addEventListener('focusout', e => {
    if (anchor && e.target === anchor) close();
  });
  document.addEventListener('click', e => {
    const el = button(e.target);
    if (!el || (anchor === el && pinned)) return close();
    show(el);
    pinned = true;
  });
  document.addEventListener('keydown', e => {
    if (tip && e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  }, true);
  document.addEventListener('close', close, true);
  window.addEventListener('resize', close);
  window.addEventListener('scroll', close, true);
  return close;
}
