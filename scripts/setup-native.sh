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
  [[ ! -v ATLAS_EXPECT_CURRENT || ${ATLAS_EXPECT_CURRENT:-} == "$old" ]] ||
    fail 'Atlas changed while this update was being verified. Check for updates again.'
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

# A fresh LXC can have an address before its resolver is ready. Check a
# required dependency host, without replacing local DNS or contacting a mirror.
atlas_check_dns() {
  local id=${ATLAS_INSTALL_CT:-} label='this LXC' attempt
  if [[ $id =~ ^[1-9][0-9]{2,8}$ ]]; then label="CT $id"; fi
  status "Checking DNS in $label…"
  for attempt in 1 2 3; do
    if timeout 4 getent ahosts registry.npmjs.org >/dev/null; then return 0; fi
    if (( attempt < 3 )); then sleep 2; fi
  done
  status "$label cannot resolve registry.npmjs.org."
  if command -v ip >/dev/null && [[ -z $(ip -4 route show default) ]]; then
    status 'No default IPv4 route. Check the bridge, VLAN and gateway on net0.'
  fi
  status 'In Proxmox, select the container and check Network → net0 and DNS.'
  status 'If DHCP is unavailable, use a free static IPv4/prefix, gateway and reachable DNS server.'
  if [[ $label == CT* ]]; then
    status "Test on the host with: pct exec $id -- getent hosts registry.npmjs.org"
    fail "After fixing the network, choose Existing LXC and reuse $label."
  fi
  fail 'Test getent hosts registry.npmjs.org in the container, then retry setup.'
}

# A root DNS check can pass even when APT cannot traverse /etc. Do not
# silently relax the permissions of a pre-existing installation.
atlas_check_apt_access() {
  command -v runuser >/dev/null && getent passwd _apt >/dev/null || return 0
  if ! runuser -u _apt -- test -x /etc; then
    status 'The APT download account cannot enter /etc in this container.'
    status 'Inspect permissions inside the LXC with: stat -c "%a %U:%G %n" / /etc /etc/resolv.conf'
    if [[ ! -L /etc && $(stat -c '%a:%u:%g' /etc) == 700:0:0 ]]; then
      status 'For a fresh Atlas CT with root-owned /etc at 700, run chmod 0755 /etc inside the CT only.'
    fi
    fail 'Review directory permissions and retry on the same LXC. Do not use recursive chmod.'
  fi
  runuser -u _apt -- test -r /etc/resolv.conf ||
    fail 'The APT download account cannot read /etc/resolv.conf. Check its permissions and any symlink target inside the LXC.'
}

prereqs() {
  status 'Checking prerequisite packages…'
  atlas_check_apt_access
  local -a missing=()
  [[ -s /etc/ssl/certs/ca-certificates.crt ]] || missing+=(ca-certificates)
  command -v curl >/dev/null || missing+=(curl)
  command -v xz >/dev/null || missing+=(xz-utils)
  command -v openssl >/dev/null || missing+=(openssl)
  /usr/bin/python3 -ISB -c 'import http.client, ipaddress, tempfile' 2>/dev/null || missing+=(python3)
  [[ -x /usr/lib/openssh/sftp-server ]] || missing+=(openssh-sftp-server)
  (( ${#missing[@]} )) || return 0
  status "Installing missing packages    ${missing[*]}"
  # First boot may still be obtaining DHCP and DNS.
  local -a apt=(apt-get -o Acquire::Retries=5 -o DPkg::Lock::Timeout=60 -o APT::Update::Error-Mode=any)
  (
    umask 022
    export DEBIAN_FRONTEND=noninteractive
    "${apt[@]}" update && "${apt[@]}" install -y --no-remove --no-install-recommends "${missing[@]}"
  ) ||
    fail 'Check the failed package source above. For a name lookup failure, verify the DNS server in Proxmox → CT → DNS, then retry on this same container.'
}
if [[ $mode == --prereqs ]]; then atlas_check_dns; prereqs; exit 0; fi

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
        # A failed first start must not block retrying on this LXC. There
        # was no service drop-in directory before this installation.
        if [[ -d $unit.d && ! -L $unit.d ]] && regular "$unit.d/atlas-release.conf"; then
          rm -f -- "$unit.d/atlas-release.conf"
          rmdir "$unit.d" 2>/dev/null || :
        fi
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
    ATLAS_ALERT_WEBHOOK|ATLAS_ALERT_EMAIL|PROTECTED_IDS|ATLAS_SERVICE_IDS|ATLAS_LOCAL_PROXY|ATLAS_TRUSTED_PROXY_IP|ATLAS_SUDO_USERS|ATLAS_OWNERS|FILE_SESSION_NODE) ;;
    SFTP_TARGETS_FILE) [[ $mode == --update && $value == ./certs/targets.json ]] || fail 'Unexpected host map.' ;;
    *) fail "Unexpected setting $key." ;;
  esac
  cfg[$key]=$value
done < "$stage/settings"
bind=${cfg[ATLAS_BIND_IP]:-}
port=${cfg[ATLAS_PORT]:-}
[[ ! -L scripts ]] && regular scripts/setup-connection.sh && regular scripts/setup-check.mjs ||
  fail 'Use a complete Atlas checkout with the Proxmox connection checks.'
source ./scripts/setup-connection.sh
private_ip "$bind" || fail 'Use a private IPv4 address or 127.0.0.1.'
port "$port" && (( port >= 1024 )) || fail 'Use a port from 1024 to 65535.'
for key in PUBLIC_ORIGIN PVE_URL NATIVE_URL; do
  [[ $key == NATIVE_URL && -z ${cfg[$key]:-} ]] && continue
  [[ ${cfg[$key]:-} == https://* && ${cfg[$key]} != https://pve.invalid* ]] &&
    normalized=$(origin "${cfg[$key]}" 443) || fail "Set $key to a valid HTTPS origin."
  cfg[$key]=$normalized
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
install -d -m 0755 "$release" "$release/bin" "$release/public" "$release/src" "$release/scripts"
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
  status 'Verifying the Proxmox API from this container…'
  check_ca=''
  if [[ -f $stage/ca ]]; then check_ca=$stage/ca; fi
  env -i PATH="$PATH" "$release/bin/node" scripts/setup-check.mjs "${cfg[PVE_URL]}" "$check_ca" ||
    fail 'No service was installed. Correct .env and the public CA, then retry the native installer.'
  status "Checking local address    $bind:$port"
  "$release/bin/node" -e '
    const s = require("node:net").createServer();
    s.on("error", () => process.exit(1));
    s.listen(Number(process.argv[2]), process.argv[1], () => s.close());
  ' "$bind" "$port" || fail 'The selected port is in use or the address is unavailable.'
fi
status 'Installing pinned Atlas dependencies…'
if regular setup-release.sh && regular atlas-release.py; then
  install -m 0644 -- setup-release.sh atlas-release.py "$release/"
fi
for file in setup.sh scripts/setup-{proxmox,ui}.sh scripts/setup-host.py .env.example \
  server.mjs src/*.mjs package.json package-lock.json LICENSE LICENSE-Lucide.txt public/*.{js,css,html,svg}; do
  regular "$file" || fail "Invalid runtime file $file."
  install -m 0644 -- "$file" "$release/$file"
done
(
  cd "$release"
  umask 022
  # Validate proxy trust in the staged runtime before switching a live service.
  if [[ -n ${cfg[ATLAS_TRUSTED_PROXY_IP]:-} ]]; then
    ./bin/node --input-type=module -e '
      import { createLimit } from "./src/login-limit.mjs";
      createLimit(process.argv[1] === "1", process.argv[2]);
    ' -- "${cfg[ATLAS_LOCAL_PROXY]:-0}" "${cfg[ATLAS_TRUSTED_PROXY_IP]}"
  fi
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
fi
# Install the supplementary group drop-in before Atlas starts. The optional
# checker runs under its own account and queues checks without awaiting GitHub.
if regular "$release/setup-release.sh"; then
  status 'Setting up signed update checks…'
  if ! bash "$release/setup-release.sh" --native --automatic; then
    status 'Could not finish setting up update checks. Atlas setup will continue.'
    status 'To retry inside the Atlas LXC, run bash /opt/atlas/current/setup-release.sh --native'
  fi
else
  status 'Signed update tools are missing. Use a complete trusted checkout to enable checks.'
fi
if [[ $mode == --update ]]; then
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
    # setup.sh offers the guided host step after this process releases
    # its installation lock. Keep the follow-up command for direct runs.
    if [[ $mode != --update && ${ATLAS_GUIDED_ACCESS:-} == 1 ]]; then exit 0; fi
    echo 'Optional file access and automatic sign-in'
    if [[ ${ATLAS_INSTALL_CT:-} =~ ^[1-9][0-9]{2,8}$ ]]; then
      echo 'In this Proxmox shell after setup finishes, run'
      echo "  bash setup.sh --host-access $ATLAS_INSTALL_CT"
    else
      echo 'Inside this Atlas container, run'
      echo '  bash /opt/atlas/current/setup.sh --host-access'
    fi
    exit 0
  fi
  sleep 1
done
fail 'Health check failed. Inspect journalctl -u atlas.service.'
