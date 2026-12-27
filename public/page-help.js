import { icon } from './icons.js';

const help = {
  overview: 'Compare node health, resource usage and recent tasks. Select a node to focus on its machines, or use All nodes for cluster totals.',
  guests: 'Find containers and virtual machines. Sort by node or resource use, then open a machine for its console, settings and power controls.',
  consoles: 'Open host shells, container terminals and VM displays. Drag a title bar to swap positions or pin a console alongside another page.',
  files: 'Browse files on a host, container or VM. Add a second explorer to transfer files between machines, even on different nodes.',
  services: 'Inspect services inside Linux containers, including their status, logs and listening ports when available. Host services are under Node services.',
  startup: 'Review which machines start with the host, their boot order and delays. Select a node to see its startup sequence.',
  storage: 'Check storage capacity and view volumes on this node. Manage ISO images and container templates when uploads and deletion are enabled.',
  health: 'Check root disk space, backup jobs, the latest visible backups and VM guest access. A listed backup does not confirm that it can be restored.',
  errors: 'Review recent errors reported by the node and its machines. Filter the log to investigate one machine or time period.',
  updates: 'Compare installed packages with local APT lists on this host and its running Linux containers. Checks need host access and never install packages. Use the Atlas version in the sidebar for Atlas updates.',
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

// Render above scroll containers and pinned panels. Only the visible heading
// owns the tooltip, even when the terminal and explorer remain mounted.
export function installPageHelp() {
  let anchor, tip, pinned, timer;
  const button = el => el?.closest?.('[data-page-help]');
  function close() {
    clearTimeout(timer);
    anchor?.removeAttribute('aria-describedby');
    tip?.remove();
    tip = anchor = null;
    pinned = false;
  }
  function show(el) {
    clearTimeout(timer);
    if (anchor === el) return;
    close();
    anchor = el;
    tip = document.createElement('div');
    tip.id = 'atlas-page-help';
    tip.setAttribute('role', 'tooltip');
    tip.textContent = help[el.dataset.pageHelp];
    document.body.append(tip);
    const r = el.getBoundingClientRect();
    const left = Math.min(r.left - 8, window.innerWidth - tip.offsetWidth - 12);
    tip.style.left = Math.max(12, left) + 'px';
    tip.style.top = (r.bottom + tip.offsetHeight + 20 > window.innerHeight
      ? Math.max(8, r.top - tip.offsetHeight - 6) : r.bottom + 6) + 'px';
    anchor.setAttribute('aria-describedby', tip.id);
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
      e.stopPropagation();
      close();
    }
  }, true);
  window.addEventListener('resize', close);
  window.addEventListener('scroll', close, true);
  return close;
}
