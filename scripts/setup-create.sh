#!/usr/bin/env bash
# Sourced by the Proxmox host installer. Do not assign atlas_ctid until startup succeeds.
atlas_id_free() {
  local available
  [[ $1 =~ ^[1-9][0-9]{2,8}$ ]] &&
    available=$(pvesh get /cluster/nextid --vmid "$1") && [[ $available == "$1" ]]
}

# Only convert an address after ipv4() has validated every decimal octet.
atlas_ip_number() {
  local a b c d
  IFS=. read -r a b c d <<< "$1"
  printf '%u' "$((a << 24 | b << 16 | c << 8 | d))"
}

atlas_unicast() {
  ipv4 "$1" && [[ $1 != 127.* && $1 != 169.254.* ]] &&
    (( ${1%%.*} > 0 && ${1%%.*} < 224 ))
}

# Set the network arguments in atlas_create_lxc's local scope. Keep DHCP
# unchanged, including Proxmox's default DNS configuration.
atlas_lxc_network() {
  local ip prefix value hostmask network broadcast gw resolver
  atlas_option 1 'DHCP' 'Get an address automatically'
  atlas_option 2 'Static IPv4' 'Set an address, gateway and DNS server'
  while true; do
    ask 'IPv4 configuration [1]'
    case ${answer,,} in
      ''|1|dhcp) return ;;
      2|static) break ;;
      *) atlas_text 'Choose 1 for DHCP or 2 for static IPv4.' ;;
    esac
  done
  atlas_note 'Use a free private address outside the DHCP pool or reserved for this CT.'
  while true; do
    ask 'IPv4 address/prefix (for example 10.20.30.40/24)'
    ip=${answer%/*}
    prefix=${answer##*/}
    if private_ip "$ip" && [[ $ip != 127.* && $answer == */* && $prefix =~ ^([1-9]|[12][0-9]|30)$ ]]; then
      value=$(atlas_ip_number "$ip")
      hostmask=$(( (1 << (32-prefix)) - 1 ))
      network=$((value & ~hostmask))
      broadcast=$((network | hostmask))
      if (( value > network && value < broadcast )); then
        if ip -o -4 addr show | awk '{print $4}' | cut -d/ -f1 | grep -Fx -- "$ip" >/dev/null; then
          atlas_text 'That IP is already assigned to this Proxmox server.'
          continue
        fi
        break
      fi
    fi
    atlas_text 'Use a private host address and a prefix from /1 to /30. Avoid network and broadcast addresses.'
  done
  while true; do
    ask 'IPv4 gateway (router on this subnet)'
    if atlas_unicast "$answer"; then
      gw=$(atlas_ip_number "$answer")
      if (( gw != value && gw > network && gw < broadcast )); then break; fi
    fi
    atlas_text 'Use a different host address on the same subnet as the container.'
  done
  address="$ip/$prefix"
  gateway=$answer
  while true; do
    ask 'DNS server IPv4 (use a resolver reachable from the LXC)'
    if atlas_unicast "$answer" && [[ $answer != "$ip" ]]; then
      resolver=$(atlas_ip_number "$answer")
      if (( resolver == network || resolver == broadcast )); then
        atlas_text 'The subnet and broadcast addresses cannot be DNS servers. Enter a resolver address.'
        continue
      fi
      dns=$answer
      dns_args=(--nameserver "$dns")
      return
    fi
    atlas_text 'Enter one DNS server IP. Use your LAN resolver for local Proxmox names.'
  done
}

# pct inherits the caller's umask when creating the guest filesystem.
# Atlas secrets use 077, but guest system directories such as /etc must
# remain traversable by _apt and the unprivileged Atlas service account.
atlas_guest_pct() (
  umask 022
  pct "$@"
)

atlas_create_lxc() {
  local arch next id name storage bridge tag net default store line file template=''
  local template_store='' download='' candidates='' listing regex
  local address=dhcp gateway='' dns=''
  local -a disks templates bridges dns_args=()
  atlas_title 'New Atlas container'
  atlas_note 'Native systemd service in an unprivileged Debian LXC.'
  arch=$(dpkg --print-architecture) || fail 'Could not identify the host architecture.'
  [[ $arch == amd64 || $arch == arm64 ]] || fail "No supported Debian template for $arch."
  next=$(pvesh get /cluster/nextid) || fail 'Could not get a free ID from Proxmox.'
  [[ $next =~ ^[1-9][0-9]{2,8}$ ]] || fail 'Proxmox returned an invalid container ID.'
  mapfile -t disks < <(pvesm status --content rootdir | awk '$3=="active" && $1~/^[A-Za-z][A-Za-z0-9_.-]*$/ {print $1}')
  mapfile -t templates < <(pvesm status --content vztmpl | awk '$3=="active" && $1~/^[A-Za-z][A-Za-z0-9_.-]*$/ {print $1}')
  mapfile -t bridges < <(ip -o link show type bridge | awk -F': ' '$2~/^[A-Za-z0-9][A-Za-z0-9_.-]*$/ {print $2}')
  (( ${#disks[@]} )) || fail 'Enable Rootdir (Container) storage on this node first.'
  (( ${#templates[@]} )) || fail 'Enable Container template storage on this node first.'
  (( ${#bridges[@]} )) || fail 'No Linux bridges found. Check the node network settings.'

  while true; do
    ask "Container ID [$next]"
    id=${answer:-$next}
    if atlas_id_free "$id"; then break; fi
    atlas_text 'Choose an unused ID from 100 to 999999999.'
  done
  while true; do
    ask 'Container hostname [atlas]'
    name=${answer:-atlas}
    if [[ $name =~ ^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$ ]]; then break; fi
    atlas_text 'Use one hostname up to 63 characters, with letters, numbers or internal hyphens.'
  done
  default=${disks[0]}
  if [[ " ${disks[*]} " == *' local-lvm '* ]]; then default=local-lvm; fi
  atlas_note "Container storage    ${disks[*]}"
  while true; do
    ask "Storage for 8 GiB [$default]"
    storage=${answer:-$default}
    if [[ $storage != *[[:space:]]* && " ${disks[*]} " == *" $storage "* ]]; then break; fi
    atlas_text 'Enter a storage name from the list.'
  done
  default=${bridges[0]}
  if [[ " ${bridges[*]} " == *' vmbr0 '* ]]; then default=vmbr0; fi
  atlas_note "Linux bridges    ${bridges[*]}"
  while true; do
    ask "Network bridge [$default]"
    bridge=${answer:-$default}
    if [[ $bridge != *[[:space:]]* && " ${bridges[*]} " == *" $bridge "* ]]; then break; fi
    atlas_text 'Enter a bridge name from the list.'
  done
  while true; do
    ask 'VLAN tag [untagged]'
    tag=$answer
    if [[ -z $tag ]] || { [[ $tag =~ ^[1-9][0-9]{0,3}$ ]] && (( tag <= 4094 )); }; then break; fi
    atlas_text 'Use 1 to 4094 or press Enter for untagged traffic.'
  done
  atlas_lxc_network
  net="name=eth0,bridge=$bridge,ip=$address${gateway:+,gw=$gateway}${tag:+,tag=$tag}"

  atlas_text "Checking installed Debian templates for $arch…"
  regex="^debian-(13|12)-standard_[0-9][0-9.+~-]*_${arch}[.]tar[.](zst|xz|gz)$"
  for store in "${templates[@]}"; do
    if ! listing=$(pveam list "$store"); then
      atlas_note "Could not list templates on $store. Skipping this store." >&2
      continue
    fi
    if [[ -z $template_store || $store == local ]]; then template_store=$store; fi
    while read -r line _; do
      file=${line#"$store:vztmpl/"}
      if [[ $file != "$line" && $file =~ $regex ]]; then candidates+="$file $line"$'\n'; fi
    done <<< "$listing"
  done
  [[ -n $template_store ]] || fail 'Could not access any template storage. Check pveam list on this node.'
  if [[ -n $candidates ]]; then
    line=$(sort -k1,1Vr <<< "$candidates" | sed -n '1p')
    template=${line#* }
  else
    atlas_text 'Checking the Proxmox system template catalog…'
    listing=$(pveam available --section system) || fail 'Could not read the template catalog. Check pveam update.'
    while read -r line file _; do
      if [[ $line == system && $file =~ $regex ]]; then candidates+="$file"$'\n'; fi
    done <<< "$listing"
    [[ -n $candidates ]] || fail "No standard Debian 13 or 12 template for $arch. Run pveam update and retry."
    download=$(sort -Vr <<< "$candidates" | sed -n '1p')
    template="$template_store:vztmpl/$download"
  fi

  atlas_title "Review new CT $id"
  atlas_text "$name    Unprivileged · Start on boot"
  atlas_text "1 vCPU · 768 MiB RAM · 8 GiB on $storage"
  atlas_text "$bridge · VLAN ${tag:-untagged}"
  if [[ $address == dhcp ]]; then
    atlas_text 'IPv4 DHCP · Default DNS'
  else
    atlas_text "Static IPv4 $address · Gateway $gateway"
    atlas_text "DNS $dns"
  fi
  if [[ -n $download ]]; then
    atlas_text "Download from Proxmox to $template_store, then create and start CT $id"
  else
    atlas_text "Create and start CT $id from the installed template"
  fi
  atlas_note "$template"
  while true; do
    ask "Type CREATE $id to create this container or press Enter to cancel"
    if [[ $answer == "CREATE $id" ]]; then break; fi
    case ${answer,,} in
      ''|n|no|q|quit|cancel) atlas_text 'Cancelled. No changes made.'; exit 0 ;;
    esac
    atlas_text "That did not match CT $id. Try again."
  done
  if [[ -n $download ]]; then
    atlas_id_free "$id" || fail "Cannot confirm CT ID $id is free."
    atlas_text "Downloading $download…"
    pveam download "$template_store" "$download" || fail 'Template download failed. No container created.'
  fi
  atlas_text "Creating unprivileged CT $id…"
  atlas_id_free "$id" || fail "Cannot confirm CT ID $id is still free."
  atlas_guest_pct create "$id" "$template" --unprivileged 1 --hostname "$name" --arch "$arch" \
    --rootfs "$storage:8" --cores 1 --memory 768 --onboot 1 --net0 "$net" "${dns_args[@]}" ||
    fail "Creation failed. Inspect CT $id and its task log in Proxmox before retrying."
  atlas_text "Starting CT $id…"
  atlas_guest_pct start "$id" || fail "CT $id was created but failed to start. Inspect it in Proxmox."
  atlas_ctid=$id
  atlas_ok "CT $id started."
}
