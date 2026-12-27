#!/usr/bin/env bash
# Run from the trusted checkout on the systemd machine hosting Atlas.
# The checker has no write access to Atlas and its private key stays off the web service.
set -euo pipefail
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
cd -- "$(dirname -- "$0")"
fail() { printf '%s\n' "$*" >&2; exit 1; }
etc=/etc/atlas-release
cache=/var/cache/atlas-release
refresh=no
if [[ ${1:-} == --refresh ]]; then
  [[ $# == 1 && -f $etc/target && ! -L $etc/target && ! -L $etc &&
     $(stat -c %u "$etc/target") == 0 && -f $etc/github && ! -L $etc/github ]] ||
    fail 'Missing installed target or deploy key. Use the original setup arguments.'
  mapfile -t saved < "$etc/target"
  [[ ${#saved[@]} == 3 ]] || fail 'Invalid Atlas release target.'
  set -- "--${saved[0]}"
  if [[ -n ${saved[1]} || -n ${saved[2]} ]]; then set -- "$1" "${saved[1]}" "${saved[2]}"; fi
  refresh=yes
fi
mode=${1:-}
node=${2:-}
id=${3:-}
case "$mode:$#" in
  --lxc:3)
    [[ $node =~ ^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$ && $id =~ ^[1-9][0-9]{2,8}$ ]] || fail 'Use the Proxmox node name and the numeric Atlas LXC ID.'
    ;;
  --lxc:1|--native:1|--compose:1) ;;
  *) fail 'Usage: bash setup-release.sh --lxc [NODE ID] | --native | --compose | --refresh' ;;
esac
[[ $EUID == 0 && -d /run/systemd/system && ! -e /etc/pve && ! -e /usr/sbin/pveversion ]] ||
  fail 'Use root on the Atlas systemd machine, outside the Proxmox host.'
[[ -f atlas-release.py && ! -L atlas-release.py ]] || fail 'Missing trusted release helper.'
for cmd in git ssh ssh-keygen python3 runuser systemctl; do
  command -v "$cmd" >/dev/null || fail 'Install git, openssh-client, python3 and util-linux first.'
done
if [[ $mode == --lxc ]]; then
  [[ $(systemd-detect-virt --container) == lxc && $(systemctl show -p WorkingDirectory --value atlas.service) == /opt/atlas &&
     -f /opt/atlas/server.mjs && ! -L /opt/atlas && ! -e /opt/atlas/current ]] ||
    fail 'Use --native for installer-managed releases. --lxc supports flat /opt/atlas installs only.'
  mv --help | grep -q -- '--exchange' || fail 'This layout requires mv --exchange.'
  if ! getent passwd atlas-build >/dev/null; then
    useradd -r -U -M -d /nonexistent -s /usr/sbin/nologin atlas-build
  else
    [[ $(id -u atlas-build) != 0 && $(id -Gn atlas-build) == atlas-build &&
       $(getent passwd atlas-build | cut -d: -f6-) == /nonexistent:/usr/sbin/nologin ]] ||
      fail 'An unrelated atlas-build account exists.'
  fi
fi
[[ ! -L $etc && ! -L $cache ]] || fail 'Unexpected symlink.'
if ! getent passwd atlas-release >/dev/null; then
  useradd -r -U -M -d /nonexistent -s /usr/sbin/nologin atlas-release
else
  [[ $(id -u atlas-release) != 0 && $(getent passwd atlas-release | cut -d: -f6-) == /nonexistent:/usr/sbin/nologin &&
    -f $etc/github && ! -L $etc/github && $(stat -c %U "$etc/github") == atlas-release ]] ||
    fail 'An unrelated atlas-release account exists.'
fi
install -d -o root -g atlas-release -m 0750 "$etc"
install -d -o atlas-release -g atlas-release -m 0755 "$cache"
if [[ ! -e $etc/github && ! -L $etc/github ]]; then
  ssh-keygen -t ed25519 -q -N '' -C atlas-releases -f "$etc/github"
  chown atlas-release:atlas-release "$etc/github"
  chmod 0600 "$etc/github"
fi
# The release signer is independent of GitHub transport and the local deploy key.
# SHA256:LCW1vK2EtLR8BUOBsOn4vh7TX2sQ/w7q/QMJmC09BR8
printf '%s\n' 'atlas-release namespaces="git" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPUbHMSGgrRoygXyDsPpBCy/ILb4AquP6zBivK2nhv9L' > "$etc/allowed_signers"
# GitHub's published Ed25519 key, not a first-use network lookup.
printf '%s\n' 'github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl' > "$etc/known_hosts"
printf '%s\n%s\n%s\n' "${mode#--}" "$node" "$id" > "$etc/target"
chown root:atlas-release "$etc/known_hosts" "$etc/target" "$etc/allowed_signers"
chmod 0640 "$etc/known_hosts" "$etc/target" "$etc/allowed_signers"
install -m 0755 -o root -g root atlas-release.py /usr/local/sbin/atlas-upgrade
cat >/etc/systemd/system/atlas-release.service <<'UNIT'
[Unit]
Description=Check Atlas release tags on GitHub
Wants=network-online.target
After=network-online.target
[Service]
Type=oneshot
User=atlas-release
Group=atlas-release
ExecStart=/usr/local/sbin/atlas-upgrade --check
TimeoutStartSec=100
ProtectSystem=strict
ReadWritePaths=/var/cache/atlas-release
ProtectHome=yes
PrivateTmp=yes
NoNewPrivileges=yes
CapabilityBoundingSet=
UMask=0077
UNIT
cat >/etc/systemd/system/atlas-release.timer <<'UNIT'
[Unit]
Description=Periodic Atlas release check
[Timer]
OnActiveSec=2min
OnUnitActiveSec=12min
RandomizedDelaySec=1min
AccuracySec=15s
[Install]
WantedBy=timers.target
UNIT
chmod 0644 /etc/systemd/system/atlas-release.{service,timer}
if [[ $mode != --compose ]]; then
  # Grant one fixed notification file. Atlas cannot write status, read the
  # deploy key, supply a ref or change the systemd command.
  dir=/var/lib/atlas-release-trigger
  dropin=/etc/systemd/system/atlas.service.d
  [[ ! -L $dir && ! -L $dropin && ! -L $dir/check ]] || fail 'Unexpected trigger symlink.'
  if ! getent group atlas-check >/dev/null; then
    groupadd --system atlas-check
  else
    [[ -f $dir/check && $(stat -c %U:%G "$dir/check") == root:atlas-check ]] ||
      fail 'An unrelated atlas-check group exists.'
  fi
  install -d -o root -g root -m 0755 "$dir"
  [[ -f $dir/check ]] || install -o root -g atlas-check -m 0620 /dev/null "$dir/check"
  [[ $(stat -c %U:%G:%a:%h "$dir/check") == root:atlas-check:620:1 ]] ||
    fail 'Unexpected release trigger ownership, permissions or link count.'
  [[ -d $dropin ]] || install -d -o root -g root -m 0755 "$dropin"
  cat > "$dropin/atlas-release.conf" <<'UNIT'
[Service]
SupplementaryGroups=atlas-check
ReadWritePaths=-/var/lib/atlas-release-trigger/check
UNIT
  cat >/etc/systemd/system/atlas-release.path <<'UNIT'
[Unit]
Description=Check Atlas releases when an owner requests a refresh
[Path]
PathChanged=/var/lib/atlas-release-trigger/check
Unit=atlas-release.service
[Install]
WantedBy=multi-user.target
UNIT
  chmod 0644 "$dropin/atlas-release.conf" /etc/systemd/system/atlas-release.path
  printf '%s\n' 'Check now becomes available after the next planned Atlas restart.'
fi
systemctl daemon-reload
systemctl enable atlas-release.timer
systemctl restart atlas-release.timer
if [[ $mode != --compose ]]; then systemctl enable --now atlas-release.path; fi
if [[ $refresh == yes ]]; then
  printf '%s\n' 'Reused the existing target and deploy key. Checking the release now.'
  systemctl start atlas-release.service
else
  printf '\nAdd this public key to atlas-proxmox under Settings → Deploy keys. Leave write access off.\n'
  cat "$etc/github.pub"
  printf '\nAfter registration run systemctl start atlas-release.service\n'
fi
