#!/usr/bin/env bash
# Run from the trusted checkout on the systemd machine hosting Atlas.
# The checker can read public releases and write its status, never install an update.
set -euo pipefail
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
cd -- "$(dirname -- "$0")"
fail() { printf '%s\n' "$*" >&2; exit 1; }
etc=/etc/atlas-release
cache=/var/cache/atlas-release
units=/etc/systemd/system
dir=/var/lib/atlas-release-trigger
dropin=$units/atlas.service.d
automatic=no
transport=https
[[ $EUID == 0 && -d /run/systemd/system && ! -e /etc/pve && ! -e /usr/sbin/pveversion ]] ||
  fail 'Use root on the Atlas systemd machine, outside the Proxmox host.'
if [[ $# == 2 && $1 == --native && $2 == --automatic ]]; then
  automatic=yes
  set -- --native
  # A wizard upgrade must not silently undo an administrator's opt-out.
  for unit in atlas-release.timer atlas-release.path atlas-release.service; do
    state=$(systemctl is-enabled "$unit" 2>/dev/null || :)
    if [[ $state == masked* || ( $state == disabled && $unit != atlas-release.service ) ]]; then
      printf '%s\n' 'Signed update checks were left disabled. To enable later, run inside the Atlas LXC' \
        '  bash /opt/atlas/current/setup-release.sh --native'
      exit 0
    fi
  done
fi
[[ ! -L $etc && ! -L $cache && ( ! -e $etc || ( -d $etc && -O $etc ) ) ]] ||
  fail 'Unexpected Atlas release directory.'
for file in "$etc"/{target,allowed_signers,transport,known_hosts} /usr/local/sbin/atlas-upgrade \
    "$units"/atlas-release.{service,timer,path}; do
  [[ ! -L $file && ( ! -e $file || ( -f $file && -O $file && $(stat -c %h "$file") == 1 ) ) ]] ||
    fail "Unexpected file at $file. Check its ownership and links."
done
if [[ ${1:-} == --refresh ]]; then
  [[ $# == 1 && -f $etc/target ]] || fail 'Missing installed target. Use the original setup arguments.'
  mapfile -t saved < "$etc/target"
  [[ ${#saved[@]} == 3 ]] || fail 'Invalid Atlas release target.'
  set -- "--${saved[0]}"
  if [[ -n ${saved[1]} || -n ${saved[2]} ]]; then set -- "$1" "${saved[1]}" "${saved[2]}"; fi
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
[[ -f atlas-release.py && ! -L atlas-release.py ]] || fail 'Missing trusted release helper.'
# Existing flat LXC and Compose installs may use an explicitly registered
# deploy key. Native installations use public HTTPS even when migrating.
if [[ $mode != --native && -f $etc/target ]]; then
  if [[ -f $etc/transport ]]; then transport=$(< "$etc/transport")
  elif [[ -f $etc/github ]]; then transport=ssh
  fi
  [[ $transport == https || $transport == ssh ]] || fail 'Unexpected Atlas release transport.'
elif [[ $automatic == yes && -f $etc/target && $(head -n1 "$etc/target") != native ]]; then
  fail 'An existing checker is registered for another installation type.'
fi
if [[ $transport == ssh ]]; then
  [[ -f $etc/github && ! -L $etc/github && $(stat -c %U:%a:%h "$etc/github") == atlas-release:600:1 ]] ||
    fail 'Missing or unsafe Atlas SSH deploy key.'
fi
# Optional packages are installed separately so their failure never prevents
# the native Atlas service from starting or rolling back.
if [[ $mode == --native ]]; then
  missing=()
  command -v git >/dev/null || missing+=(git)
  command -v ssh-keygen >/dev/null || missing+=(openssh-client)
  if (( ${#missing[@]} )); then
    printf 'Installing signed update tools    %s\n' "${missing[*]}"
    (
      umask 022
      export DEBIAN_FRONTEND=noninteractive
      apt=(apt-get -o Acquire::Retries=1 -o DPkg::Lock::Timeout=30 -o APT::Update::Error-Mode=any)
      "${apt[@]}" update
      "${apt[@]}" install -y --no-remove --no-install-recommends "${missing[@]}"
    )
  fi
fi
for cmd in git ssh-keygen python3 runuser systemctl; do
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
if ! getent passwd atlas-release >/dev/null; then
  ! getent group atlas-release >/dev/null || fail 'An unrelated atlas-release group exists.'
  useradd -r -U -M -d /nonexistent -s /usr/sbin/nologin atlas-release
else
  [[ $(id -u atlas-release) != 0 && $(id -Gn atlas-release) == atlas-release &&
    $(getent passwd atlas-release | cut -d: -f6-) == /nonexistent:/usr/sbin/nologin &&
    -f $etc/target && -f $etc/allowed_signers ]] ||
    fail 'An unrelated atlas-release account exists.'
fi
install -d -o root -g atlas-release -m 0750 "$etc"
install -d -o atlas-release -g atlas-release -m 0755 "$cache"
# The release signer is independent of GitHub transport and the local deploy key.
# SHA256:LCW1vK2EtLR8BUOBsOn4vh7TX2sQ/w7q/QMJmC09BR8
printf '%s\n' 'atlas-release namespaces="git" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPUbHMSGgrRoygXyDsPpBCy/ILb4AquP6zBivK2nhv9L' > "$etc/allowed_signers"
# GitHub's published Ed25519 key, not a first-use network lookup.
printf '%s\n' 'github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl' > "$etc/known_hosts"
printf '%s\n%s\n%s\n' "${mode#--}" "$node" "$id" > "$etc/target"
printf '%s\n' "$transport" > "$etc/transport"
chown root:atlas-release "$etc"/{known_hosts,target,allowed_signers,transport}
chmod 0640 "$etc"/{known_hosts,target,allowed_signers,transport}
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
  [[ ! -L $dir && ! -L $dropin && ! -L $dir/check && ! -L $dropin/atlas-release.conf &&
     ( ! -e $dropin || ( -d $dropin && -O $dropin ) ) &&
     ( ! -e $dropin/atlas-release.conf || ( -f $dropin/atlas-release.conf && -O $dropin/atlas-release.conf &&
       $(stat -c %h "$dropin/atlas-release.conf") == 1 ) ) ]] || fail 'Unexpected trigger path.'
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
  if [[ $automatic == no ]]; then printf '%s\n' 'Check now becomes available after the next planned Atlas restart.'; fi
fi
systemctl daemon-reload
systemctl enable atlas-release.timer
systemctl restart atlas-release.timer
if [[ $mode != --compose ]]; then systemctl enable --now atlas-release.path; fi
systemctl start --no-block atlas-release.service
printf '%s\n' 'Signed update checks are on. Atlas checks about every 12 minutes. You choose when to install.'
