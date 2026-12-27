#!/usr/bin/env bash
# Run only in the target LXC, from the trusted Atlas release staged by setup.
set -euo pipefail
umask 077
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
cd -- "$(dirname -- "$0")/.."
status() { printf '  Atlas    %s\n' "$*"; }
fail() { printf 'Atlas setup stopped. %s\n' "$*" >&2; exit 1; }
case "$*" in
  ''|--prereqs|--update) mode=$* ;;
  -h|--help) echo 'Usage: bash scripts/setup-native.sh [--prereqs | --update]'; exit 0 ;;
  *) echo 'Use bash scripts/setup-native.sh --help for options.' >&2; exit 2 ;;
esac

base=/opt/atlas
unit=/etc/systemd/system/atlas.service
config=/etc/atlas.env
marker=$base/.atlas-native-v1
regular() { [[ -f $1 && ! -L $1 ]]; }
[[ $EUID == 0 && -d /run/systemd/system ]] || fail 'Run as root inside a systemd LXC.'
[[ $(systemd-detect-virt --container 2>/dev/null || :) =~ ^lxc(-libvirt)?$ ||
   ( -f /run/systemd/container && $(cat /run/systemd/container) =~ ^lxc(-libvirt)?$ ) ]] &&
  [[ ! -e /etc/pve && ! -e /usr/sbin/pveversion ]] || fail 'Atlas must be installed inside an LXC, never on a Proxmox host.'
os=$(sed -n 's/^ID=//p' /etc/os-release | tr -d '"')
version=$(sed -n 's/^VERSION_ID=//p' /etc/os-release | tr -d '"')
case "$os:$version" in
  debian:12|debian:13|ubuntu:24.04) ;;
  *) fail 'Use a Debian 12/13 or Ubuntu 24.04 container.' ;;
esac
exec 9</opt
flock -n 9 || fail 'Another native setup is in progress.'
if [[ $mode == --update ]]; then
  regular "$marker" && regular "$unit" && regular "$config" && [[ ! -L $base && ! -L $base/releases &&
    -O $base && -O $base/releases && -O $unit && -O $marker &&
    -O $config && $(stat -c %a "$config") == 600 &&
    $(cat "$marker") == "$(sha256sum "$unit")" && $(systemctl show -p FragmentPath --value atlas.service) == "$unit" ]] ||
    fail 'Only an existing installer-managed service can be updated. Check the marker, unit and /etc/atlas.env.'
  old=$(readlink "$base/current") || fail 'Missing current release link.'
  [[ $old =~ ^releases/[a-zA-Z0-9]{10}$ && ! -L $base/$old ]] && regular "$base/$old/server.mjs" ||
    fail 'Unrecognized native release. No changes made.'
  previous=$(readlink "$base/previous" || :)
  [[ ( ! -e $base/previous && ! -L $base/previous ) || $previous =~ ^releases/[a-zA-Z0-9]{10}$ ]] ||
    fail 'Unexpected previous release path.'
  settings=$config
  ca=$base/certs/pve-root-ca.pem
else
  for path in "$base" "$config" "$unit" "$unit.d" /var/lib/atlas /var/lib/private/atlas; do
    [[ ! -e $path && ! -L $path ]] || fail "$path already exists. Choose a fresh LXC."
  done
  [[ $(systemctl show -p LoadState --value atlas.service || :) == not-found ]] ||
    fail 'An Atlas service already exists or systemd is unavailable.'
  if getent passwd atlas >/dev/null || getent group atlas >/dev/null; then fail 'The atlas account is already in use.'; fi
  settings=.env
  ca=certs/pve-root-ca.pem
fi

prereqs() {
  status 'Checking prerequisite packages…'
  local -a missing=()
  [[ -s /etc/ssl/certs/ca-certificates.crt ]] || missing+=(ca-certificates)
  command -v curl >/dev/null || missing+=(curl)
  command -v xz >/dev/null || missing+=(xz-utils)
  command -v openssl >/dev/null || missing+=(openssl)
  (( ${#missing[@]} )) || return 0
  status "Installing missing packages    ${missing[*]}"
  # First boot may still be obtaining DHCP and DNS.
  local -a apt=(apt-get -o Acquire::Retries=5 -o DPkg::Lock::Timeout=60 -o APT::Update::Error-Mode=any)
  export DEBIAN_FRONTEND=noninteractive
  "${apt[@]}" update && "${apt[@]}" install -y --no-remove --no-install-recommends "${missing[@]}" ||
    fail 'Check the container network, DNS and distribution package sources, then retry.'
}
if [[ $mode == --prereqs ]]; then prereqs; exit 0; fi

stage=$(mktemp -d /opt/.atlas.XXXXXXXXXX)
next=releases/${stage##*.}
release=$stage/runtime
created=no
owned_config=no
owned_unit=no
published=no
switch_to() { ln -s "$1" "$stage/link" && mv -Tf "$stage/link" "$base/current"; }
cleanup() {
  local rc=$?
  trap - EXIT INT TERM
  set +e
  if (( rc != 0 )); then
    if [[ $mode == --update && $(readlink "$base/current") == "$next" ]]; then
      switch_to "$old" && systemctl restart atlas.service && echo 'Previous Atlas release restarted.' >&2 ||
        echo "Automatic rollback failed. Inspect $base/current and $base/$old." >&2
    elif [[ $created == yes ]]; then
      if [[ $owned_unit == yes ]]; then
        systemctl disable --now atlas.service
        rm -f -- "$unit"
        systemctl daemon-reload
        # Never delete state files, even on a failed first start.
        if [[ $(readlink /var/lib/atlas) == /var/lib/private/atlas ]] && rmdir /var/lib/private/atlas 2>/dev/null; then
          unlink /var/lib/atlas
        fi
      fi
      if [[ $owned_config == yes ]]; then rm -f -- "$config"; fi
      rm -rf -- "$base"
    fi
    if [[ $mode == --update && $published == yes && $(readlink "$base/current") == "$old" ]]; then rm -rf -- "$base/$next"; fi
  fi
  rm -rf -- "$stage"
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# EnvironmentFile is data. Disallow shell syntax, aliases and runtime overrides.
regular "$settings" && [[ $(stat -c %s "$settings") -le 65536 ]] &&
  install -m 0600 "$settings" "$stage/settings" && ! grep -aq '[^[:print:]]' "$stage/settings" ||
  fail 'Expected the plain .env generated by Atlas setup.'
declare -A cfg=()
while IFS= read -r line || [[ -n $line ]]; do
  [[ -z $line || $line == '#'* ]] && continue
  [[ $line =~ ^([A-Z][A-Z0-9_]*)=([a-zA-Z0-9@_.,:/-]*)$ ]] || fail 'Invalid .env line.'
  key=${BASH_REMATCH[1]}
  value=${BASH_REMATCH[2]}
  [[ ! -v cfg[$key] ]] || fail "Repeated setting $key."
  case $key in
    ATLAS_BIND_IP|ATLAS_PORT|PUBLIC_ORIGIN|PVE_URL|NATIVE_URL|PVE_CA_FILE) ;;
    ENABLE_*|PERSIST_WORKSPACE) [[ $value =~ ^[01]$ ]] || fail "Invalid $key." ;;
    UPLOAD_MAX_BYTES) [[ $value =~ ^[1-9][0-9]{0,11}$ ]] || fail "Invalid $key." ;;
    PROTECTED_IDS|ATLAS_SERVICE_IDS|ATLAS_LOCAL_PROXY|ATLAS_SUDO_USERS|ATLAS_OWNERS|FILE_SESSION_NODE) ;;
    SFTP_TARGETS_FILE) [[ $mode == --update && $value == ./certs/targets.json ]] || fail 'Unexpected host map.' ;;
    *) fail "Unexpected setting $key." ;;
  esac
  cfg[$key]=$value
done < "$stage/settings"
bind=${cfg[ATLAS_BIND_IP]:-}
port=${cfg[ATLAS_PORT]:-}
[[ $bind =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ && ( $bind == 127.0.0.1 || $bind =~ ^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.) ) ]] ||
  fail 'Use a private IPv4 address or 127.0.0.1.'
for octet in ${bind//./ }; do [[ $octet == 0 || $octet != 0* ]] && (( octet <= 255 )) || fail 'Invalid IPv4 address.'; done
[[ $port =~ ^[1-9][0-9]{3,4}$ ]] && (( port >= 1024 && port <= 65535 )) || fail 'Use a port from 1024 to 65535.'
for key in PUBLIC_ORIGIN PVE_URL NATIVE_URL; do
  [[ $key == NATIVE_URL && -z ${cfg[$key]:-} ]] && continue
  [[ ${cfg[$key]:-} =~ ^https://[A-Za-z0-9.-]+(:([1-9][0-9]{0,4}))?$ && ${cfg[$key]} != https://pve.invalid* ]] &&
    (( ${BASH_REMATCH[2]:-443} <= 65535 )) ||
    fail "Set $key to a valid HTTPS origin."
done
[[ ${cfg[PUBLIC_ORIGIN]} != "${cfg[PVE_URL]}" && ${cfg[PUBLIC_ORIGIN]} != "${cfg[NATIVE_URL]:-}" ]] ||
  fail 'Use a separate Atlas hostname.'
[[ -z ${cfg[PVE_CA_FILE]:-} || ${cfg[PVE_CA_FILE]} == ./certs/pve-root-ca.pem ]] || fail 'Unexpected CA path.'
regular server.mjs && regular package-lock.json && [[ -d public && ! -L public && -d src && ! -L src ]] || fail 'Incomplete Atlas release.'
prereqs

if [[ -n ${cfg[PVE_CA_FILE]:-} ]]; then
  status 'Validating the Proxmox CA certificate…'
  regular "$ca" && [[ ! -L ${ca%/*} && $(stat -c %s "$ca") -lt 65536 && $(grep -c '^-----BEGIN ' "$ca") == 1 ]] &&
    ! grep -qi 'PRIVATE KEY' "$ca" && openssl x509 -in "$ca" -out "$stage/ca" &&
    openssl x509 -in "$stage/ca" -checkend 0 -noout >/dev/null &&
    openssl x509 -in "$stage/ca" -noout -ext basicConstraints | grep -q 'CA:TRUE' || fail 'Provide one valid public Proxmox CA certificate.'
fi
install -d -m 0755 "$release" "$release/bin" "$release/public" "$release/src"
download() { curl -q -fsS --proto '=https' --retry 3 --retry-all-errors --connect-timeout 12 --max-time 180 -o "$2" "https://nodejs.org/dist/$1"; }
if [[ $(node -v 2>/dev/null || :) == v24.* ]] && npm --version >/dev/null 2>&1; then
  status 'Using the existing Node.js 24 installation.'
  ln -s "$(command -v node)" "$release/bin/node"
else
  case $(uname -m) in x86_64) arch=x64 ;; arm64|aarch64) arch=arm64 ;; *) fail 'Install Node 24 and npm on this architecture.' ;; esac
  status 'Fetching the official Node.js 24 release and its SHA-256 checksum…'
  download latest-v24.x/SHASUMS256.txt "$stage/checksums"
  match=$(awk -v a="$arch" '$2 ~ ("^node-v24[.][0-9]+[.][0-9]+-linux-" a "[.]tar[.]xz$") { print $1, $2 }' "$stage/checksums")
  [[ $match =~ ^([0-9a-f]{64})\ node-(v24\.[0-9]+\.[0-9]+)-linux-$arch\.tar\.xz$ ]] || fail 'Missing or ambiguous Node archive.'
  digest=${BASH_REMATCH[1]}
  download "${BASH_REMATCH[2]}/${match#* }" "$stage/node.tar.xz"
  status 'Verifying the Node.js download…'
  printf '%s  %s\n' "$digest" "$stage/node.tar.xz" | sha256sum --check --status || fail 'Node archive checksum failed.'
  mkdir "$stage/node"
  tar -xJf "$stage/node.tar.xz" --strip-components=1 --no-same-owner -C "$stage/node"
  export PATH="$stage/node/bin:$PATH"
  install -m 0755 "$stage/node/bin/node" "$release/bin/node"
fi
if [[ $mode != --update ]]; then
  status "Checking local address    $bind:$port"
  "$release/bin/node" -e '
    const s = require("node:net").createServer();
    s.on("error", () => process.exit(1));
    s.listen(Number(process.argv[2]), process.argv[1], () => s.close());
  ' "$bind" "$port" || fail 'The selected port is in use or the address is unavailable.'
fi
status 'Installing pinned Atlas dependencies…'
for file in server.mjs src/*.mjs package.json package-lock.json LICENSE LICENSE-Lucide.txt public/*.{js,css,html,svg}; do
  regular "$file" || fail "Invalid runtime file $file."
  install -m 0644 -- "$file" "$release/$file"
done
(
  cd "$release"
  umask 022
  env -i PATH="$PATH" HOME="$stage" npm ci --omit=optional --ignore-scripts --no-audit --no-fund
  ./bin/node --check server.mjs
  chmod -R a+rX node_modules
)
ln -s ../../certs "$release/certs"
# Keep one rollback copy. Preserve anything edited or added between upgrades.
fingerprint() (
  cd "$1" || exit 1
  {
    find . ! -path './.atlas-native-v1' -printf '%P %y %m %l\n' | sort
    find . -type f ! -path './.atlas-native-v1' -print0 | sort -z | xargs -0 sha256sum
  } | sha256sum
)
fingerprint "$release" > "$release/.atlas-native-v1"
rotate_backup() {
  ln -s "$old" "$stage/previous" && mv -Tf "$stage/previous" "$base/previous" || return 1
  [[ -n $previous ]] || return 0
  local dir=$base/$previous
  [[ $previous =~ ^releases/[a-zA-Z0-9]{10}$ && $previous != "$old" && $previous != "$next" &&
     -d $dir && ! -L $dir ]] && regular "$dir/.atlas-native-v1" &&
    [[ -O $dir/.atlas-native-v1 && $(cat "$dir/.atlas-native-v1") == "$(fingerprint "$dir")" ]] &&
    rm -rf --one-file-system -- "$dir"
}

if [[ $mode != --update ]]; then
  mkdir "$base"
  created=yes
  install -d -m 0755 "$base/releases" "$base/certs"
  if [[ -f $stage/ca ]]; then install -m 0644 "$stage/ca" "$base/certs/pve-root-ca.pem"; fi
  (set -C; cat "$stage/settings" > "$config")
  owned_config=yes
  (set -C; cat > "$unit" <<'UNIT'
[Unit]
Description=Atlas for Proxmox VE
Wants=network-online.target
After=network-online.target

[Service]
DynamicUser=yes
StateDirectory=atlas
StateDirectoryMode=0700
WorkingDirectory=/opt/atlas/current
EnvironmentFile=/etc/atlas.env
Environment=NODE_ENV=production ATLAS_FILE_POLICY=/var/lib/atlas/file-access.json ATLAS_ACCESS_POLICY=/var/lib/atlas/host-access.json
ExecStart=/usr/bin/env HOST=${ATLAS_BIND_IP} PORT=${ATLAS_PORT} ./bin/node server.mjs
Restart=on-failure
RestartSec=3
UMask=0077
NoNewPrivileges=yes
PrivateTmp=yes
ProtectHome=yes
ProtectSystem=strict
CapabilityBoundingSet=

[Install]
WantedBy=multi-user.target
UNIT
  )
  owned_unit=yes
  chmod 0644 "$unit"
  sha256sum "$unit" > "$marker"
  chmod 0755 "$base"
else
  regular "$config" && cmp -s "$config" "$stage/settings" && [[ $(readlink "$base/current") == "$old" ]] ||
    fail 'Settings or release changed while updating. Try again.'
fi
[[ ! -e $base/$next && ! -L $base/$next ]] || fail 'Release path already exists.'
mv -T "$release" "$base/$next"
published=yes
switch_to "$next"
if [[ $mode == --update ]]; then
  status 'Restarting Atlas…'
  systemctl restart atlas.service
else
  status 'Enabling the Atlas service…'
  systemctl daemon-reload
  systemctl enable --now atlas.service
fi
status 'Checking local service health…'
for attempt in {1..20}; do
  if systemctl is-active --quiet atlas.service &&
    [[ $(curl -q --noproxy '*' -fs --max-time 2 -o "$stage/health" -w '%{http_code}' "http://$bind:$port/api/config") == 200 ]] &&
    grep -q '"atlas":true' "$stage/health" && systemctl is-active --quiet atlas.service; then
    if [[ $mode == --update ]]; then
      rotate_backup || echo 'Older release retained. Check /opt/atlas/releases for local changes.' >&2
    fi
    echo "Atlas is running at http://$bind:$port"
    exit 0
  fi
  sleep 1
done
fail 'Health check failed. Inspect journalctl -u atlas.service.'
