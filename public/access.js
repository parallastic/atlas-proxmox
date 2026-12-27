// Capabilities describe this sign-in. The server checks permissions on every
// operation, including those launched from an already open panel.
export function hostName(h) {
  const account = h.user?.();
  return account?.endsWith('@pam') ? account.slice(0, -4) : '';
}
export function isOwner(h) {
  return h.demo || h.user?.() === 'root@pam' || (!!hostName(h) && h.config?.()?.atlasOwner === true);
}
export function hasHostAccess(h) {
  return h.demo || h.user?.() === 'root@pam' || (!!hostName(h) && h.config?.()?.hostAccess === true);
}
export function canUseSudo(h) {
  return h.demo || h.user?.() === 'root@pam' || (hasHostAccess(h) && h.config?.()?.sudoEnabled === true);
}
export function canReadErrors(h, g) {
  return isOwner(h) || (canUseSudo(h) && g?.type === 'lxc' && !g.template);
}
