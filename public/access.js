// Capabilities describe this sign-in. The server checks permissions on every
// operation, including those launched from an already open panel.
export function hostName(h) {
  const account = h.user?.();
  return account?.endsWith('@pam') ? account.slice(0, -4) : '';
}
export function isOwner(h) {
  return h.user?.() === 'root@pam' || (!!hostName(h) && h.config?.()?.atlasOwner === true);
}
export function hasHostAccess(h) {
  return h.user?.() === 'root@pam' || (!!hostName(h) && h.config?.()?.hostAccess === true);
}
export function canUseSudo(h) {
  return h.user?.() === 'root@pam' || (hasHostAccess(h) && h.config?.()?.sudoEnabled === true);
}
export function canReadErrors(h, g) {
  return isOwner(h) || (canUseSudo(h) && g?.type === 'lxc' && !g.template);
}

// A display name or the currently selected Proxmox node cannot identify
// the Atlas installation. Only use one unambiguous, registered service ID.
export function atlasContainer(h) {
  const ids = h.config?.()?.atlasServiceIds;
  if (!isOwner(h) || ids?.length !== 1 || !Number.isSafeInteger(ids[0]) || ids[0] < 100) return;
  const matches = h.guests?.().filter(g => g.vmid === ids[0]);
  if (matches?.length === 1 && matches[0].type === 'lxc' && !matches[0].template) return matches[0];
}

export function consoleReason(h, target) {
  if (!target) return 'Open the shell on the machine indicated in these instructions.';
  if (target.type === 'node') {
    if (!h.hostShell || !h.canHostShell?.(target.node))
      return 'Use the Proxmox shell. Atlas needs an online node, Host Shell and Sys.Console.';
  } else {
    const current = h.guests?.().find(g => g.vmid === target.vmid);
    if (!h.openMachine || !current || current.type !== target.type || current.node !== target.node ||
        current.name !== target.name || current.template || current.status !== 'running')
      return 'This machine changed or is unavailable. Refresh the inventory before opening its console.';
    const reason = h.machineRestriction?.(target.vmid, 'console');
    if (reason) return reason;
  }
  return h.consoleCapacityReason?.(target) || '';
}

// Only hand off a fixed, visible command. Never type into the active shell,
// which could be running another program or waiting for a password.
export async function copyToConsole(h, target, command, source) {
  const account = h.user();
  const previous = h.overlay?.open ? h.overlay.firstElementChild : null;
  const current = () => account && account === h.user() && (!source || source.isConnected) &&
    (previous ? h.overlay.open && h.overlay.firstElementChild === previous : !h.overlay?.open);
  try {
    await navigator.clipboard.writeText(command);
  } catch {
    if (!current()) return;
    const code = source?.closest('.op-command, .hr-commands > div')?.querySelector('code');
    if (code?.textContent === command) {
      code.focus();
      window.getSelection().selectAllChildren(code);
      const message = 'Clipboard unavailable. Press Ctrl+C or ⌘C to copy the selected command.';
      const status = source.closest('.op-setup')?.querySelector('.op-setup-status');
      if (status) status.textContent = message;
      else h.toast(message);
    } else {
      h.modal('Copy command', '<p>Clipboard permission is unavailable. Copy this command manually.</p>' +
        '<div class="op-command"><code tabindex="0">' + h.esc(command) + '</code></div>');
      const text = h.overlay.querySelector('code');
      text.focus();
      window.getSelection().selectAllChildren(text);
    }
    return;
  }
  if (!current()) return;
  const reason = target && consoleReason(h, target);
  if (!target || reason) return h.toast('Command copied.' + (reason ? ' ' + reason : ''));
  if (previous) h.overlay.close();
  if (target.type === 'node') h.hostShell(target.node);
  else h.openMachine(target.vmid, 'console');
  h.toast('Copied. Review and paste the command when the shell is ready.');
}

export const featureCommand = h => h.config?.()?.nativeLxc
  ? 'bash /opt/atlas/current/setup.sh --features' : 'bash setup.sh --features';

export function featureShortcut(h) {
  if (!isOwner(h) || !h.copyToConsole) return '';
  const target = atlasContainer(h);
  const id = target && !consoleReason(h, target) ? target.vmid : '';
  return `<div class="op-command"><code tabindex="0">${featureCommand(h)}</code>
    <button type="button" class="thin" data-action="copyFeatures" data-ct="${id}">${id ? 'Copy &amp; open LXC ' + id : 'Copy command'}</button></div>`;
}
