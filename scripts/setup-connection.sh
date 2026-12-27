#!/usr/bin/env bash
# Shared with the native installer. Endpoints and certificates are data only.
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
    # WHATWG URLs reinterpret numeric final labels as IPv4 in some forms.
    [[ ! ${host##*.} =~ ^(0x[0-9a-f]*|[0-9]+)$ ]] || return 1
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
    if result=$(origin "$answer" "$2"); then
      if [[ $guided == yes && $2 == 443 && ${3:-} != optional && $result == *:8006 ]]; then
        atlas_text 'Port 8006 normally belongs to Proxmox. Enter the Atlas proxy hostname here.'
        continue
      fi
      if [[ $guided == yes && $result == https://pve.invalid:* ]]; then
        atlas_text 'Replace pve.invalid with your Proxmox server name.'
        continue
      fi
      return
    fi
    atlas_text 'Enter a hostname or HTTPS URL without a path, username or password.' >&2
    if [[ $2 == 8006 ]]; then atlas_note 'Example  https://pve.home.arpa:8006'; fi
  done
}

atlas_ca_help() {
  atlas_text 'For the standard Proxmox certificate, get the public CA from your PVE host.'
  if [[ $runtime == native ]]; then
    atlas_note 'From a trusted Proxmox host shell, copy the CA into the Atlas container.'
    atlas_note "  pct push ${service_id:-<CTID>} /etc/pve/pve-root-ca.pem /root/pve-root-ca.pem"
    if [[ -z $service_id ]]; then atlas_note 'Replace <CTID> with the Atlas container ID.'; fi
    atlas_note 'Then enter /root/pve-root-ca.pem here.'
  fi
  atlas_note 'Or run cat /etc/pve/pve-root-ca.pem on that host and choose paste here.'
  atlas_note 'Never paste a private key, password, token or the server certificate.'
}

atlas_ca() {
  local pem='' line oversized=no
  ca=''
  if [[ $runtime == native && -f cluster-ca.pem && ! -L cluster-ca.pem ]]; then
    atlas_note 'Enter uses the public cluster CA copied from the Proxmox host.'
    ask 'Proxmox CA [cluster-ca.pem] or system, paste, help, file path'
    answer=${answer:-cluster-ca.pem}
  elif [[ $guided == yes ]]; then
    atlas_ca_help
    atlas_note 'Use system only for a publicly trusted issuer, such as Let’s Encrypt.'
    if [[ $runtime == native && -f /root/pve-root-ca.pem && ! -L /root/pve-root-ca.pem ]]; then
      ask 'Proxmox CA [/root/pve-root-ca.pem] or system, paste, help, file path'
      answer=${answer:-/root/pve-root-ca.pem}
    else
      ask 'Proxmox CA file path, paste, help or system [system]'
    fi
  else
    atlas_note 'Provide the public CA file path, type paste or press Enter for public trust.'
    ask 'Proxmox CA [system trust]'
  fi
  case "$answer" in
    ''|system) return 0 ;;
    help) atlas_ca_help; return 1 ;;
    paste)
      atlas_note 'Paste one public certificate including BEGIN and END.'
      atlas_note 'Finish with DONE on a new line. Input is hidden.'
      while true; do
        IFS= read -rs line || fail 'Missing DONE after the public certificate.'
        line=${line%$'\r'}
        [[ $line != DONE ]] || break
        if (( ${#pem} + ${#line} + 1 < 65536 )); then pem+="$line"$'\n'; else oversized=yes; fi
      done
      [[ $oversized == no ]] || { atlas_text 'Use one public CA certificate under 64 KiB.'; return 1; }
      ;;
    *)
      if [[ ! -f $answer || ! -r $answer ]]; then
        atlas_text 'Cannot read that PEM file here. Copy it onto the machine running setup or choose paste.'
        return 1
      fi
      (( $(wc -c < "$answer") < 65536 )) || { atlas_text 'Use one public CA certificate under 64 KiB.'; return 1; }
      pem=$(< "$answer")
      ;;
  esac
  command -v openssl >/dev/null || fail 'Install OpenSSL to validate the public CA.'
  [[ ${pem^^} != *'PRIVATE KEY'* ]] || fail 'Private keys are never accepted. Use only the public CA certificate.'
  if [[ $(grep -c '^-----BEGIN ' <<< "$pem") != 1 ]] ||
    ! openssl x509 -inform PEM -outform PEM -out "$stage/ca" <<< "$pem" 2>/dev/null; then
    atlas_text 'Expected one PEM certificate including both BEGIN and END lines.'
    return 1
  fi
  if ! openssl x509 -in "$stage/ca" -checkend 0 -noout >/dev/null; then
    atlas_text 'The CA certificate has expired. Check the clock and certificate validity.'
    return 1
  fi
  if ! openssl x509 -in "$stage/ca" -noout -ext basicConstraints | grep -q 'CA:TRUE'; then
    atlas_text 'Use the issuing CA certificate instead of a server certificate.'
    return 1
  fi
  ca=./certs/pve-root-ca.pem
  atlas_ok 'Public CA certificate loaded.'
}

atlas_pve_help() {
  atlas_note 'Choose a DNS name or IP listed in the Proxmox certificate.'
  atlas_note 'On the PVE host, inspect its certificate names with'
  atlas_note '  openssl x509 -in /etc/pve/local/pve-ssl.pem -noout -ext subjectAltName'
  atlas_note 'For a custom certificate, inspect pveproxy-ssl.pem instead.'
  atlas_note 'If the name resolves publicly, point it to the PVE LAN IP in local DNS.'
  if [[ $runtime == native ]]; then
    atlas_note 'Or add the correct IP and certificate name to /etc/hosts inside this LXC.'
    atlas_note 'Example only  192.0.2.10 pve.home.arpa'
  fi
}

# Bounded, anonymous request. Never trust a redirect, local curl config,
# proxy credential or ambient CA override. Never display remote content.
atlas_check_pve() {
  local code rc
  local -a tls=()
  command -v curl >/dev/null || fail 'Install curl to check the Proxmox HTTPS connection.'
  if [[ -n $ca ]]; then
    # Empty directory avoids also trusting the default system CA directory.
    mkdir -p "$stage/empty" || fail 'Could not prepare the certificate check.'
    tls=(--cacert "$stage/ca" --capath "$stage/empty")
  fi
  atlas_text "Checking $pve over HTTPS without credentials…"
  if code=$(env -i PATH="$PATH" LC_ALL=C curl -q --silent --noproxy '*' --proto '=https' \
      --connect-timeout 5 --max-time 10 --max-filesize 32768 "${tls[@]}" \
      -D "$stage/headers" -o "$stage/response" -w '%{http_code}' "$pve/api2/json/version"); then
    # Some PVE versions require a ticket even to read the version.
    case "$code" in
      200) if grep -aqE '"data"[[:space:]]*:[[:space:]]*\{' "$stage/response" &&
               grep -aqE '"version"[[:space:]]*:[[:space:]]*"[0-9]' "$stage/response"; then
             atlas_ok 'Proxmox API responded. The HTTPS name, port and certificate match.'
             return 0
           fi ;;
      401) if grep -aiEq '^(server: *pve-api-daemon/|HTTP/[^ ]+ 401 No ticket|WWW-Authenticate: *PVE)' "$stage/headers"; then
             atlas_ok 'Proxmox requires sign-in. The HTTPS name, port and certificate match.'
             return 0
           fi ;;
    esac
    atlas_text "Received HTTP $code without a Proxmox version or login challenge."
    atlas_note 'Use the Proxmox API address on port 8006. Avoid an Atlas or proxy sign-in page.'
  else
    rc=$?
    case $rc in
      6) atlas_text 'This machine cannot resolve the Proxmox name.'; atlas_pve_help ;;
      7|28) atlas_text 'Could not connect. Check the Proxmox LAN address, firewall and TCP port 8006.' ;;
      35) atlas_text 'HTTPS negotiation failed. Use the Proxmox HTTPS port, normally 8006.' ;;
      60|77) atlas_text 'The Proxmox certificate or server name could not be verified.'
        atlas_note 'Check the issuer, expiration date and clock. Use help for public CA instructions.'
        atlas_pve_help ;;
      *) atlas_text "Proxmox HTTPS check failed (curl $rc). Verify the API URL and server certificate." ;;
    esac
  fi
  return 1
}

atlas_connection() {
  while true; do
    if ! atlas_ca; then
      [[ $guided == yes ]] || fail 'Invalid public CA certificate.'
      continue
    fi
    # Prepare-only and scripted Compose workflows may target a network only
    # reachable after deployment. Keep their original offline input protocol.
    if [[ $guided == no || $prepare == yes ]]; then
      atlas_note 'Offline settings. The Proxmox connection has not been tested.'
      return
    fi
    while true; do
      if atlas_check_pve; then return; fi
      atlas_text 'No settings saved. Certificate verification stays on.'
      ask 'Retry [R], change the Proxmox API [A], change CA [C], edit all [E] or quit [Q]'
      case ${answer,,} in
        ''|r) ;;
        a) ask_origin 'Proxmox API host or HTTPS URL [port 8006]' 8006
           if [[ $result == "$public" ]]; then
             atlas_text 'Use a separate Proxmox API address.'
             continue
           fi
           pve=$result ;;
        c) break ;;
        e) edit=yes; return ;;
        q) atlas_text 'Cancelled. No settings saved.'; exit 0 ;;
        *) atlas_text 'Choose R, A, C, E or Q.' ;;
      esac
    done
  done
}
