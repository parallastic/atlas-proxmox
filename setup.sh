#!/usr/bin/env bash
# Configure one Atlas instance without storing Proxmox credentials.
# Keep this first block POSIX-compatible when called with sh on Debian.
if [ -z "${BASH_VERSION:-}" ]; then
  command -v bash >/dev/null 2>&1 || {
    printf '%s\n' 'Atlas needs Bash. Install bash, then run bash setup.sh.' >&2
    exit 1
  }
  exec bash "$0" "$@"
fi
set -euo pipefail
umask 077
cd -- "$(dirname -- "$0")"

fail() { printf 'Atlas setup stopped. %s\n' "$*" >&2; exit 1; }
[[ ! -L scripts && -f scripts/setup-proxmox.sh && ! -L scripts/setup-proxmox.sh ]] || fail 'Use a complete Atlas installation.'
source ./scripts/setup-proxmox.sh
placement=$(atlas_environment)
operation=install
runtime=docker
prepare=no
guided=no
access_ct=''
case "$*" in
  '') ;;
  --detect) printf '%s\n' "$placement"; exit 0 ;;
  --prepare) prepare=yes ;;
  --preview) operation=preview ;;
  --native) runtime=native ;;
  --update-lxc) operation=update ;;
  --features) operation=features ;;
  --host-access|--host-access\ *)
    [[ $# == 1 || ( $# == 2 && $2 =~ ^[1-9][0-9]{2,8}$ ) ]] || fail 'Use --host-access with an optional Atlas container ID.'
    operation=access; access_ct=${2:-} ;;
  -h|--help) echo 'Usage: bash setup.sh [--prepare | --preview | --detect | --native | --update-lxc | --features | --host-access [CTID]]'
    echo '  --detect        Print proxmox, lxc or linux and exit.'
    echo '  --preview       Show the installation introduction without making changes.'
    echo '  --prepare       Write local settings without installing a service.'
    echo '  --native        Use the systemd installer inside a supported LXC.'
    echo '  --features      Review feature switches inside a wizard-managed Atlas LXC.'
    echo '  --host-access   Set up files and sign-in from the Proxmox host or Atlas LXC.'
    echo '  --update-lxc    Update a native wizard install from this checkout.'
    exit 0 ;;
  *) fail 'Use bash setup.sh --help for options.' ;;
esac
[[ -f scripts/setup-ui.sh && ! -L scripts/setup-ui.sh ]] || fail 'Use a complete Atlas installation.'
source ./scripts/setup-ui.sh
atlas_access_inside() {
  [[ $placement == lxc && $EUID == 0 && -z $access_ct ]] ||
    fail 'Use the Proxmox root shell with the Atlas LXC ID, or omit the ID inside the Atlas LXC.'
  [[ $atlas_tty == yes ]] || fail 'Open a terminal to set up file access.'
  /usr/bin/python3 -ISB -c 'import http.client, ipaddress, tempfile' 2>/dev/null ||
    fail 'Install the python3 package inside the Atlas LXC first.'
  [[ -f scripts/setup-host.py && ! -L scripts/setup-host.py ]] || fail 'Missing file access helper. Update Atlas first.'
  exec /usr/bin/python3 -ISB ./scripts/setup-host.py access "$@"
}
if [[ $operation == access && $placement != proxmox ]]; then atlas_access_inside; fi
if [[ $operation == features ]]; then
  [[ $placement == lxc && $EUID == 0 ]] || fail 'Run bash setup.sh --features as root inside the Atlas LXC.'
  [[ $atlas_tty == yes ]] || fail 'Open a terminal to review the feature switches.'
  /usr/bin/python3 -ISB -c 'import http.client, ipaddress, tempfile' 2>/dev/null ||
    fail 'Install the python3 package inside the Atlas LXC first.'
  [[ -f scripts/setup-host.py && ! -L scripts/setup-host.py && -f .env.example && ! -L .env.example ]] ||
    fail 'Use a complete trusted Atlas checkout.'
  atlas_banner 'Proxmox VE  /  Feature settings'
  exec /usr/bin/python3 -ISB ./scripts/setup-host.py features
fi
if [[ $operation != access ]]; then atlas_banner 'Proxmox VE  /  Installer'; fi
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
  [[ $atlas_tty == yes ]] || fail 'Open a terminal for LXC setup, or use --prepare for local settings only.'
  if [[ ! -f scripts/setup-native.sh && -f /opt/atlas/.atlas-native-v1 && $# == 0 ]]; then
    atlas_access_inside
  fi
  [[ -f scripts/setup-native.sh && ! -L scripts/setup-native.sh ]] || fail 'Missing or unsafe native installer.'
  if [[ $operation == install && $runtime == docker ]]; then atlas_lxc_menu; fi
  if [[ $operation == update ]]; then
    atlas_text 'Update this native Atlas installation and restart Atlas.'
    atlas_note 'Users will sign in again. Configuration and access policies stay in place.'
    atlas_note 'Signed update checks run automatically unless you disabled them. You choose when to install.'
    atlas_continue 'update and restart Atlas' UPDATE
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

[[ -f scripts/setup-connection.sh && ! -L scripts/setup-connection.sh ]] || fail 'Missing connection checks. Use a complete Atlas checkout.'
source ./scripts/setup-connection.sh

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
  atlas_note 'Atlas checks GitHub for signed releases over HTTPS. You choose when to install updates.'
  atlas_note 'The service starts at boot. No Docker or SSH daemon is needed.'
  atlas_continue 'check prerequisites and install missing tools'
  bash ./scripts/setup-native.sh --prereqs
  for addr in $(hostname -I 2>/dev/null || :); do
    if private_ip "$addr" && [[ $addr != 127.0.0.1 ]]; then atlas_note "Private address for a remote proxy only: $addr"; break; fi
  done
fi
atlas_defaults
atlas_note 'Setup never needs a Proxmox password, API token or SSH key.'
stage=$(mktemp -d ./.atlas-setup.XXXXXXXX)
trap 'rm -f -- "$stage/env" "$stage/ca" "$stage/health" "$stage/headers" "$stage/response"; if [[ -d $stage/empty ]]; then rmdir -- "$stage/empty"; fi; rmdir -- "$stage"' EXIT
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
  atlas_step 2 "$steps" 'Atlas and Proxmox addresses'
  atlas_text 'Atlas sign-in is the HTTPS site you will open in your browser.'
  atlas_note 'Use a separate proxy hostname, for example atlas.example.net.'
  atlas_note 'Leave off the local Atlas port and the Proxmox port.'
  ask_origin 'Atlas HTTPS hostname' 443
  public=$result

  atlas_text 'The Proxmox API is where Atlas connects to your Proxmox host.'
  atlas_note 'Use one cluster member. Atlas discovers the other nodes.'
  atlas_note 'Example  https://pve.home.arpa:8006  (port 8006 is the default)'
  atlas_note 'Use the DNS name or IP in the server certificate, without a path.'
  ask_origin 'Proxmox API host or HTTPS URL' 8006
  pve=$result
  atlas_note 'Optional browser link to the original Proxmox UI. Enter keeps the API URL.'
  ask_origin 'Proxmox web link [same as API]' 443 optional
  native=$result
  if [[ $public == "$pve" || $public == "$native" ]]; then
    if [[ $guided == no ]]; then fail 'Choose a separate hostname for Atlas.'; fi
    atlas_text 'Atlas needs its own HTTPS address. Try again.'
    edit=yes
    continue
  fi
  atlas_step 3 "$steps" 'Verify Proxmox'
  atlas_connection
  if [[ $edit == yes ]]; then continue; fi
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
  ATLAS_GUIDED_ACCESS=1 bash ./scripts/setup-native.sh
  # A host-launched installation returns to PVE for a trusted local inventory.
  if [[ -z $service_id ]]; then atlas_offer_host_access; fi
  atlas_next
  exit 0
fi
if [[ $prepare == no && $guided == no ]]; then
  atlas_confirm 'build and start Atlas with Docker Compose' || prepare=yes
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
