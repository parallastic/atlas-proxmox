#!/usr/bin/env bash
# Sourced by the Proxmox host installer. Do not assign atlas_ctid until startup succeeds.
atlas_id_free() {
  local available
  [[ $1 =~ ^[1-9][0-9]{2,8}$ ]] &&
    available=$(pvesh get /cluster/nextid --vmid "$1") && [[ $available == "$1" ]]
}

atlas_create_lxc() {
  local arch next id name storage bridge tag net default store line file template=''
  local template_store='' download='' candidates='' listing regex
  local -a disks templates bridges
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
    ask "Bridge with DHCP [$default]"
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
  net="name=eth0,bridge=$bridge,ip=dhcp${tag:+,tag=$tag}"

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
  atlas_text "$bridge · IPv4 DHCP · VLAN ${tag:-untagged}"
  if [[ -n $download ]]; then
    atlas_text "Download from Proxmox to $template_store, then create and start CT $id"
  else
    atlas_text "Create and start CT $id from the installed template"
  fi
  atlas_note "$template"
  ask "Type CREATE $id to continue, or press Enter to cancel"
  if [[ $answer != "CREATE $id" ]]; then atlas_text 'Cancelled. No changes made.'; exit 0; fi
  if [[ -n $download ]]; then
    atlas_id_free "$id" || fail "Cannot confirm CT ID $id is free."
    atlas_text "Downloading $download…"
    pveam download "$template_store" "$download" || fail 'Template download failed. No container created.'
  fi
  atlas_text "Creating unprivileged CT $id…"
  atlas_id_free "$id" || fail "Cannot confirm CT ID $id is still free."
  pct create "$id" "$template" --unprivileged 1 --hostname "$name" --arch "$arch" \
    --rootfs "$storage:8" --cores 1 --memory 768 --onboot 1 --net0 "$net" ||
    fail "Creation failed. Inspect CT $id and its task log in Proxmox before retrying."
  atlas_text "Starting CT $id…"
  pct start "$id" || fail "CT $id was created but failed to start. Inspect it in Proxmox."
  atlas_ctid=$id
  atlas_ok "CT $id started."
}
