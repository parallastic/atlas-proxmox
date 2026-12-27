#!/usr/bin/env bash
# Configure one Atlas instance without storing Proxmox credentials.
set -euo pipefail
umask 077
cd -- "$(dirname -- "$0")"

fail() { printf 'Atlas setup stopped. %s\n' "$*" >&2; exit 1; }
ask() {
  printf '%s%s> %s%s%s ' "$atlas_indent" "$atlas_orange" "$atlas_bold" "$1" "$atlas_reset" >&2
  IFS= read -r answer || fail 'Input ended before setup was complete.'
  answer=${answer%$'\r'}
}
[[ ! -L scripts && -f scripts/setup-proxmox.sh && ! -L scripts/setup-proxmox.sh ]] || fail 'Use a complete Atlas installation.'
source ./scripts/setup-proxmox.sh
placement=$(atlas_environment)
operation=install
runtime=docker
prepare=no
guided=no
case "$*" in
  '') ;;
  --detect) printf '%s\n' "$placement"; exit 0 ;;
  --prepare) prepare=yes ;;
  --preview) operation=preview ;;
  --native) runtime=native ;;
  --update-lxc) operation=update ;;
  -h|--help) echo 'Usage: bash setup.sh [--prepare | --preview | --detect | --native | --update-lxc]'
    echo '  --detect        Print proxmox, lxc or linux and exit.'
    echo '  --preview       Show the installation introduction without making changes.'
    echo '  --prepare       Write local settings without installing a service.'
    echo '  --native        Use the systemd installer inside a supported LXC.'
    echo '  --update-lxc    Update a native wizard install from this checkout.'
    exit 0 ;;
  *) fail 'Use bash setup.sh --help for options.' ;;
esac
[[ -f scripts/setup-ui.sh && ! -L scripts/setup-ui.sh ]] || fail 'Use a complete Atlas installation.'
source ./scripts/setup-ui.sh
atlas_banner 'Proxmox VE  /  Installer'
if [[ $operation == preview ]]; then
  case $placement in
    proxmox) atlas_host_intro; atlas_text 'Choose an existing LXC by ID or create a new unprivileged LXC.' ;;
    lxc) atlas_text 'Linux container detected. Choose native systemd or Docker.' ;;
    linux) atlas_text 'Linux detected. Docker Compose runs Atlas here.' ;;
  esac
  atlas_info
  exit 0
fi
if [[ $placement == proxmox && $prepare == no ]]; then
  atlas_host_setup
  exit 0
fi
if [[ $placement == lxc && $prepare == no ]]; then
  [[ -f scripts/setup-native.sh && ! -L scripts/setup-native.sh ]] || fail 'Missing or unsafe native installer.'
  [[ $atlas_tty == yes ]] || fail 'Open a terminal for LXC setup, or use --prepare for local settings only.'
  if [[ $operation == install && $runtime == docker ]]; then atlas_lxc_menu; fi
  if [[ $operation == update ]]; then
    atlas_text 'Update this native Atlas installation and restart Atlas.'
    atlas_note 'Users will sign in again. Configuration and access policies stay in place.'
    atlas_confirm UPDATE
    exec bash ./scripts/setup-native.sh --update
  fi
elif [[ $operation == update || $runtime == native ]]; then
  fail 'Use a Proxmox host shell or a supported LXC for the native installer.'
fi
if [[ $runtime == native && ( -e .env || -L .env ) ]]; then
  fail 'Existing .env preserved. To retry an incomplete native install, review .env and run bash scripts/setup-native.sh.'
fi
[[ ! -e .env && ! -L .env ]] || fail '.env already exists. Keep it and use docker compose up --build -d to apply your settings.'
[[ -f compose.yaml && -f .env.example && -f Dockerfile ]] || fail 'Run this from a complete Atlas installation.'
[[ ! -L certs ]] || fail 'Use a real certs directory in the Atlas folder.'

ipv4() {
  local octet
  [[ $1 =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || return 1
  for octet in ${1//./ }; do
    [[ $octet == 0 || $octet != 0* ]] && (( octet <= 255 )) || return 1
  done
}
private_ip() {
  ipv4 "$1" && [[ $1 == 127.0.0.1 || $1 =~ ^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.) ]]
}
port() { [[ $1 =~ ^[1-9][0-9]{0,4}$ ]] && (( $1 <= 65535 )); }

# Accept DNS names and IPv4 only. Credential, path and shell syntax is invalid.
origin() {
  local value=${1,,} host number label
  value=${value#https://}
  [[ $value =~ ^([a-z0-9.-]+)(:([0-9]+))?/?$ ]] || return 1
  host=${BASH_REMATCH[1]}
  number=${BASH_REMATCH[3]:-$2}
  port "$number" || return 1
  if [[ $host =~ ^[0-9.]+$ ]]; then
    ipv4 "$host" || return 1
  else
    [[ ${#host} -le 253 && $host != .* && $host != *. && $host != *..* ]] || return 1
    for label in ${host//./ }; do
      [[ $label =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]] || return 1
    done
  fi
  printf 'https://%s' "$host"
  if [[ $number != 443 ]]; then printf ':%s' "$number"; fi
}
ask_origin() {
  while true; do
    ask "$1"
    if [[ -z $answer && ${3:-} == optional ]]; then result=''; return; fi
    if result=$(origin "$answer" "$2"); then return; fi
    echo 'Enter a hostname or HTTPS origin without a path, username or password.' >&2
  done
}

steps=4
if [[ $atlas_tty == yes && $# == 0 && $placement == linux ]]; then atlas_menu; fi
if [[ $atlas_tty == yes && ${1:-} != --prepare ]]; then guided=yes; fi
suggested_ip='127.0.0.1'
service_id=${ATLAS_INSTALL_CT:-}
[[ -z $service_id || $service_id =~ ^[1-9][0-9]{2,8}$ ]] || fail 'Invalid Atlas LXC ID.'
if [[ $runtime == native ]]; then
  [[ $EUID == 0 ]] || fail 'Use a root shell in the LXC for native installation.'
  atlas_title 'Native LXC installation'
  atlas_text 'Atlas runs under its own systemd service account in this LXC.'
  atlas_text 'Setup may install missing system tools, Node.js 24 and npm packages.'
  atlas_note 'The service starts at boot. No Docker or SSH daemon is needed.'
  ask 'Check prerequisites and install missing tools if needed? [y/N]'
  case ${answer,,} in y|yes) bash ./scripts/setup-native.sh --prereqs ;; *) exit 0 ;; esac
  for addr in $(hostname -I 2>/dev/null || :); do
    if private_ip "$addr" && [[ $addr != 127.0.0.1 ]]; then atlas_note "Private address for a remote proxy only: $addr"; break; fi
  done
fi
atlas_defaults
atlas_note 'Setup never needs a Proxmox password, API token or SSH key.'
stage=$(mktemp -d ./.atlas-setup.XXXXXXXX)
trap 'rm -f -- "$stage/env" "$stage/ca" "$stage/health"; rmdir -- "$stage"' EXIT
edit=yes
while [[ $edit == yes ]]; do
  edit=no
  atlas_step 1 "$steps" 'Local address'
  atlas_text 'Where can your proxy reach this Atlas machine?'
  atlas_note 'For a proxy on this host, keep 127.0.0.1. This keeps the HTTP login off your LAN.'
  atlas_note 'A remote proxy needs a private IP. Use an encrypted tunnel and restrict the port to your proxy.'
  while true; do
    ask "Private IPv4${suggested_ip:+ [$suggested_ip]}"
    answer=${answer:-$suggested_ip}
    if private_ip "$answer"; then bind=$answer; break; fi
    atlas_text 'Use a private IPv4 address or 127.0.0.1.' >&2
  done
  while true; do
    ask 'Atlas HTTP port [8787]'
    listen=${answer:-8787}
    if port "$listen"; then
      if [[ $runtime != native ]] || (( listen >= 1024 )); then break; fi
      atlas_text 'Choose a port of 1024 or higher for the native service.'
      continue
    fi
    atlas_text 'Enter a port from 1 to 65535.' >&2
  done
  atlas_step 2 "$steps" 'Connect to Proxmox'
  atlas_text 'Give Atlas a separate HTTPS hostname in Pangolin.'
  atlas_note 'For example, atlas.example.net and https://pve.lan:8006.'
  ask_origin 'Atlas hostname' 443
  public=$result
  ask_origin 'Proxmox API host matching its certificate [port 8006]' 8006
  pve=$result
  ask_origin 'Original Proxmox web address [same as API]' 443 optional
  native=$result
  if [[ $public == "$pve" || $public == "$native" ]]; then
    if [[ $guided == no ]]; then fail 'Choose a separate hostname for Atlas.'; fi
    atlas_text 'Choose a separate hostname for Atlas. Try again.'
    edit=yes
    continue
  fi
  ca=''
  atlas_step 3 "$steps" 'Certificate trust'
  atlas_text 'Atlas verifies the Proxmox certificate on each connection.'
  atlas_note 'Use a public CA file path, or type paste to enter the PEM.'
  if [[ $runtime == native && -f cluster-ca.pem && ! -L cluster-ca.pem ]]; then
    atlas_note 'Use the public cluster CA, or type system for a public issuer.'
    ask 'Proxmox CA [cluster-ca.pem]'
    if [[ $answer == system ]]; then answer=''; else answer=${answer:-cluster-ca.pem}; fi
  else
    atlas_note 'Press Enter only if a public issuer already signs the server.'
    ask 'Proxmox CA [system trust]'
  fi
  if [[ -n $answer ]]; then
    command -v openssl >/dev/null || fail 'Install OpenSSL to validate the public CA.'
    if [[ $answer == paste ]]; then
      echo 'Paste only the public PEM from cat /etc/pve/pve-root-ca.pem. Finish with DONE on a new line. Input is hidden.'
      pem=''
      oversized=no
      while true; do
        IFS= read -rs line || fail 'Missing DONE after the public certificate.'
        line=${line%$'\r'}
        [[ $line != DONE ]] || break
        if (( ${#pem} + ${#line} < 65536 )); then pem+="$line"$'\n'; else oversized=yes; fi
      done
      [[ $oversized == no ]] || fail 'Expected one public CA certificate under 64 KiB.'
    else
      [[ -f $answer && -r $answer ]] || fail 'Cannot read that PEM file.'
      (( $(wc -c < "$answer") < 65536 )) || fail 'Expected one public CA certificate under 64 KiB.'
      pem=$(< "$answer")
    fi
    [[ ${pem^^} != *'PRIVATE KEY'* ]] || fail 'Private keys are never accepted. Use only the public CA certificate.'
    [[ $(grep -c '^-----BEGIN ' <<< "$pem") == 1 ]] || fail 'Expected exactly one public CA certificate.'
    openssl x509 -inform PEM -outform PEM -out "$stage/ca" <<< "$pem" 2>/dev/null || fail 'Invalid PEM certificate.'
    unset pem
    openssl x509 -in "$stage/ca" -checkend 0 -noout >/dev/null || fail 'The certificate has expired.'
    openssl x509 -in "$stage/ca" -noout -ext basicConstraints | grep -q 'CA:TRUE' || fail 'Use the issuing CA certificate instead of a server certificate.'
    ca=./certs/pve-root-ca.pem
    atlas_ok 'CA format, validity and issuer capability checked.'
  fi

  if [[ $guided == yes ]]; then atlas_review; fi
done
if [[ $guided == no ]]; then atlas_step 4 "$steps" 'Save local settings'; fi
[[ -d certs ]] || mkdir -m 0755 certs
if [[ -n $ca ]]; then
  if [[ -e $ca || -L $ca ]]; then
    [[ -f $ca && ! -L $ca ]] && cmp -s "$stage/ca" "$ca" || fail 'A different certificate already exists in certs. It was left unchanged.'
  else
    chmod 0644 "$stage/ca"
    ln -T "$stage/ca" "$ca"
  fi
fi
options=()
for idx in "${!atlas_keys[@]}"; do
  key=${atlas_keys[idx]}
  options+=(-e "s|^$key=.*|$key=${atlas_flags[idx]}|")
done
sed "${options[@]}" -e "s|^ATLAS_BIND_IP=.*|ATLAS_BIND_IP=$bind|" \
    -e "s|^ATLAS_SERVICE_IDS=.*|ATLAS_SERVICE_IDS=$service_id|" \
    -e "s|^ATLAS_PORT=.*|ATLAS_PORT=$listen|" \
    -e "s|^PUBLIC_ORIGIN=.*|PUBLIC_ORIGIN=$public|" \
    -e "s|^PVE_URL=.*|PVE_URL=$pve|" \
    -e "s|^NATIVE_URL=.*|NATIVE_URL=$native|" \
    -e "s|^PVE_CA_FILE=.*|PVE_CA_FILE=$ca|" .env.example > "$stage/env"
ln -T "$stage/env" .env || fail 'Unable to create .env. Existing settings were left untouched.'
target=http://$bind:$listen
atlas_ok 'Configuration saved in .env.'
if [[ $runtime == native && $prepare == no ]]; then
  bash ./scripts/setup-native.sh
  atlas_next
  exit 0
fi
if [[ $prepare == no && $guided == no ]]; then
  ask 'Build and start Atlas with Docker Compose now? [Y/n]'
  case ${answer,,} in ''|y|yes) ;; *) prepare=yes ;; esac
fi
if [[ $prepare == yes ]]; then
  atlas_next
  echo 'Prepared only. To start later, run docker compose up --build -d.'
  exit 0
fi
atlas_step 1 2 'Build and start Atlas'
atlas_note 'Checking Docker Compose and curl. Docker may download images.'
command -v curl >/dev/null || fail 'Install curl for the local health check. Your .env is ready.'
docker compose version >/dev/null 2>&1 || fail 'Install Docker with Compose v2. Your .env is ready.'
# Keep inherited shell variables from overriding .env or optional Compose defaults.
while IFS= read -r ref; do unset "${ref:2}"; done < <(grep -oE '\$\{[A-Z][A-Z0-9_]*' compose.yaml)
docker compose --env-file .env -f compose.yaml up --build -d || fail 'Docker could not start Atlas. Check the host address and port. Your .env is ready.'
atlas_ok 'Docker Compose started the service.'
atlas_step 2 2 'Check local service'
atlas_note 'Waiting for Atlas to answer on /api/config.'
for attempt in {1..20}; do
  if code=$(curl -q --noproxy '*' -fs --max-time 2 -o "$stage/health" -w '%{http_code}' "$target/api/config") &&
    [[ $code == 200 ]] && grep -q '"atlas":true' "$stage/health"; then
    atlas_ok 'Atlas is responding locally.'
    atlas_note 'This check does not test the proxy or your Proxmox login.'
    atlas_next
    exit 0
  fi
  sleep 1
done
fail 'Atlas did not answer the local /api/config check. Run docker compose logs --tail=50 atlas.'
