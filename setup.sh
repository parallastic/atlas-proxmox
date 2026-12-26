#!/usr/bin/env bash
# Configure one Atlas instance without storing Proxmox credentials.
set -euo pipefail
umask 077
cd -- "$(dirname -- "$0")"

fail() { printf 'Atlas setup stopped. %s\n' "$*" >&2; exit 1; }
ask() {
  printf '%s ' "$1" >&2
  IFS= read -r answer || fail 'Input ended before setup was complete.'
  answer=${answer%$'\r'}
}
case "$*" in
  '') prepare=no ;;
  --prepare) prepare=yes ;;
  -h|--help) echo 'Usage: bash setup.sh [--prepare]   --prepare writes configuration without starting Docker.'; exit 0 ;;
  *) fail 'Use bash setup.sh or bash setup.sh --prepare.' ;;
esac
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

echo 'Atlas for Docker Compose and Pangolin'
echo 'No passwords, API tokens or SSH keys are needed. Keep the HTTP port reachable only by your trusted proxy.'
while true; do
  ask 'Private IPv4 of this Docker host for Newt, e.g. 10.20.30.40 (127.0.0.1 only for a proxy sharing this host network):'
  if private_ip "$answer"; then bind=$answer; break; fi
  echo 'Use a private address in 10.x.x.x, 172.16–31.x.x or 192.168.x.x.' >&2
done
while true; do
  ask 'Atlas HTTP port [8787]:'
  listen=${answer:-8787}
  if port "$listen"; then break; fi
  echo 'Enter a port from 1 to 65535.' >&2
done
ask_origin 'Public Atlas hostname in Pangolin (e.g. atlas.example.net):' 443
public=$result
ask_origin 'Proxmox HTTPS address matching its certificate (e.g. https://pve.lan:8006, default port 8006):' 8006
pve=$result
ask_origin 'Original Proxmox web UI address, if different (Enter to skip):' 443 optional
native=$result
[[ $public != "$pve" && $public != "$native" ]] || fail 'Choose a separate hostname for Atlas.'

stage=$(mktemp -d ./.atlas-setup.XXXXXXXX)
trap 'rm -f -- "$stage/env" "$stage/ca" "$stage/health"; rmdir -- "$stage"' EXIT
ca=''
ask 'Public Proxmox CA certificate (PEM file path, paste, or Enter for a publicly trusted certificate):'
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
fi

[[ -d certs ]] || mkdir -m 0755 certs
if [[ -n $ca ]]; then
  if [[ -e $ca || -L $ca ]]; then
    [[ -f $ca && ! -L $ca ]] && cmp -s "$stage/ca" "$ca" || fail 'A different certificate already exists in certs. It was left unchanged.'
  else
    chmod 0644 "$stage/ca"
    ln -T "$stage/ca" "$ca"
  fi
fi
sed -e "s|^ATLAS_BIND_IP=.*|ATLAS_BIND_IP=$bind|" \
    -e "s|^ATLAS_PORT=.*|ATLAS_PORT=$listen|" \
    -e "s|^PUBLIC_ORIGIN=.*|PUBLIC_ORIGIN=$public|" \
    -e "s|^PVE_URL=.*|PVE_URL=$pve|" \
    -e "s|^NATIVE_URL=.*|NATIVE_URL=$native|" \
    -e "s|^PVE_CA_FILE=.*|PVE_CA_FILE=$ca|" .env.example > "$stage/env"
ln -T "$stage/env" .env || fail 'Unable to create .env. Existing settings were left untouched.'
target=http://$bind:$listen
printf '\nConfiguration saved in .env. Review optional features there before enabling them.\n'
printf 'Pangolin HTTP target for Newt    %s\nAtlas HTTPS sign-in              %s\n' "$target" "$public"
echo 'Create a separate protected Pangolin resource for this hostname with WebSocket support.'
echo 'Keep the original Proxmox route. Sign in only through the HTTPS address.'
echo 'Optional host file integration is available with bash setup-files.sh.'

if [[ $prepare == no ]]; then
  ask 'Build and start Atlas with Docker Compose now? [Y/n]'
  case ${answer,,} in ''|y|yes) ;; *) prepare=yes ;; esac
fi
if [[ $prepare == yes ]]; then
  echo 'Prepared only. To start later, run docker compose up --build -d.'
  exit 0
fi
command -v curl >/dev/null || fail 'Install curl for the local health check. Your .env is ready.'
docker compose version >/dev/null 2>&1 || fail 'Install Docker with Compose v2. Your .env is ready.'
# Keep inherited shell variables from overriding .env or optional Compose defaults.
while IFS= read -r ref; do unset "${ref:2}"; done < <(grep -oE '\$\{[A-Z][A-Z0-9_]*' compose.yaml)
docker compose --env-file .env -f compose.yaml up --build -d || fail 'Docker could not start Atlas. Check the host address and port. Your .env is ready.'
for attempt in {1..20}; do
  if code=$(curl -q --noproxy '*' -fs --max-time 2 -o "$stage/health" -w '%{http_code}' "$target/api/config") &&
    [[ $code == 200 ]] && grep -q '"atlas":true' "$stage/health"; then
    printf 'Atlas is responding locally. Once Pangolin is configured, sign in at %s\n' "$public"
    exit 0
  fi
  sleep 1
done
fail 'Atlas did not answer the local /api/config check. Run docker compose logs --tail=50 atlas.'
