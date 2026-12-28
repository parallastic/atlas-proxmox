#!/usr/bin/env bash
# Placement and host-side transport. Never run a service installer on the PVE node.
atlas_environment() {
  local kind='' marker=''
  if command -v systemd-detect-virt >/dev/null; then
    kind=$(systemd-detect-virt --container 2>/dev/null || :)
  fi
  if [[ -r /run/systemd/container ]]; then marker=$(< /run/systemd/container); fi
  if [[ $kind == lxc || $kind == lxc-libvirt || $marker == lxc || $marker == lxc-libvirt ]]; then
    printf 'lxc\n'
  elif [[ -d /etc/pve/local ]] ||
    { command -v pct >/dev/null && command -v pvesh >/dev/null && command -v pveversion >/dev/null; }; then
    printf 'proxmox\n'
  else
    printf 'linux\n'
  fi
}

atlas_host_intro() {
  atlas_text "${atlas_green}Proxmox VE host${atlas_reset}   Atlas runs inside a container."
  atlas_note 'Atlas installs its packages and service in the selected LXC.'
}
atlas_existing_lxc() {
  local name state id action=INSTALL
  if [[ $operation == update ]]; then action=UPDATE; fi
  atlas_title 'Local containers'
  pct list
  while true; do
    ask 'Running LXC ID on this node or Q to cancel'
    case ${answer,,} in n|no|q|quit|cancel) atlas_text 'Cancelled.'; exit 0 ;; esac
    id=$answer
    if [[ ! $id =~ ^[1-9][0-9]{2,8}$ ]]; then
      atlas_text 'Use a numeric LXC ID.'
    elif ! state=$(pct status "$id"); then
      atlas_text 'Choose an LXC on this node.'
    elif [[ $state != 'status: running' ]]; then
      atlas_text 'Start that LXC first or choose a running container.'
    elif ! name=$(pct config "$id" | sed -nE 's/^hostname: ([A-Za-z0-9.-]+)$/\1/p') || [[ -z $name ]]; then
      atlas_text 'Could not confirm the LXC name. Check the ID and try again.'
    elif [[ $action == UPDATE ]]; then
      if pct exec "$id" --keep-env 0 -- test -f /opt/atlas/.atlas-native-v1; then break; fi
      atlas_text "Cannot verify Atlas in LXC $id ($name). Choose a container installed by the native Atlas installer."
    elif pct exec "$id" --keep-env 0 -- /bin/sh -ec '
      test -d /run/systemd/system && test ! -e /opt/atlas &&
      test ! -e /etc/atlas.env && test ! -e /etc/systemd/system/atlas.service
    '; then
      break
    else
      atlas_text "Cannot install in LXC $id ($name). Choose a systemd container without an existing Atlas installation."
    fi
  done
  atlas_title "LXC $id  /  $name"
  if [[ $action == INSTALL ]]; then
    atlas_text 'Use a trusted Debian or Ubuntu LXC with systemd.'
    atlas_text 'Setup can install missing tools, a Node runtime and Atlas.'
    atlas_text 'It will add an atlas.service unit inside this container.'
  else
    atlas_text 'This updates a native wizard installation and restarts Atlas.'
    atlas_text 'Open consoles will disconnect and users will sign in again.'
    atlas_note 'Atlas checks GitHub for signed releases unless you disabled checks. You choose when to install.'
  fi
  atlas_continue "${action,,} Atlas in LXC $id" "$action $id"
  atlas_ctid=$id
}

# Only distribute release code and static assets. No .git, private settings,
# SSH data, node_modules, target maps, saved file policies or certificates.
atlas_send_lxc() (
  local id=$1 work token terminal=linux script=setup.sh arg=--native f
  local -a cmd=(pct exec "$id" --keep-env 0 --)
  local -a files=(setup.sh setup-release.sh atlas-release.py scripts/setup-ui.sh scripts/setup-proxmox.sh scripts/setup-native.sh scripts/setup-connection.sh scripts/setup-check.mjs scripts/setup-host.py .env.example
    Dockerfile compose.yaml package.json package-lock.json LICENSE LICENSE-Lucide.txt
    src/addresses.mjs src/audit.mjs src/login-limit.mjs src/authority.mjs src/console.mjs src/disk-growth.mjs
    src/file-access.mjs src/file-attributes.mjs src/health.mjs src/host-bridge.mjs
    src/idle.mjs src/infrastructure.mjs src/live.mjs src/lxc-read-only.mjs src/machine.mjs src/manage.mjs src/media.mjs src/operations.mjs src/power.mjs src/provision.mjs src/recovery.mjs src/release.mjs
    server.mjs src/sftp.mjs src/space.mjs src/storage.mjs src/terminal.mjs src/transfers.mjs src/updates.mjs
    src/alerts.mjs src/host-sign-in.mjs src/package-receipts.mjs src/package-batch.mjs src/package-runner.mjs
    src/vm-files.mjs public/index.html public/logo.svg public/*.css public/*.js)
  [[ ! -L scripts && ! -L src && ! -L public ]] || fail 'Unsafe release directory.'
  for f in "${files[@]}"; do
    [[ -f $f && ! -L $f ]] || fail "Missing or unsafe release file $f."
  done
  if [[ $operation == update ]]; then script=scripts/setup-native.sh; arg=--update; fi
  token=$(< /proc/sys/kernel/random/uuid)
  [[ $token =~ ^[a-f0-9-]{36}$ ]] || fail 'Could not allocate an installation directory.'
  work="/root/.atlas-install-$token"
  case ${TERM:-} in
    *256color*|xterm*|screen*|tmux*) terminal=xterm-256color ;;
    dumb) terminal=dumb ;;
  esac
  atlas_title "Preparing LXC $id"
  atlas_note 'Waiting for the container and its network.'
  for _ in {1..30}; do
    if "${cmd[@]}" /bin/sh -ec 'test -d /run/systemd/system && test -n "$(hostname -I)"' >/dev/null 2>&1; then break; fi
    sleep 1
  done
  "${cmd[@]}" /bin/sh -ec 'test -d /run/systemd/system && test -n "$(hostname -I)"' ||
    fail "LXC $id needs systemd and a network address. Check Network → net0 (bridge, VLAN, DHCP or static IP and gateway) and DNS in Proxmox. Retry with Existing LXC and ID $id."
  "${cmd[@]}" /bin/mkdir -m 700 -- "$work"
  trap '"${cmd[@]}" /bin/rm -rf -- "$work" || printf "Check temporary files in LXC %s at %s\n" "$id" "$work" >&2' EXIT
  atlas_text 'Copying the release without any saved settings or logins.'
  tar -cf - -- "${files[@]}" | "${cmd[@]}" /bin/tar --no-same-owner -xf - -C "$work"
  if [[ $operation == install && -f /etc/pve/pve-root-ca.pem ]]; then
    # Extract only a public certificate, even if the source PEM contains more.
    openssl x509 -in /etc/pve/pve-root-ca.pem -outform PEM |
      "${cmd[@]}" /bin/sh -ec 'umask 077; cat > "$1/cluster-ca.pem"' sh "$work"
    atlas_note 'The public cluster CA is available for TLS verification.'
  fi
  atlas_ok "Source copied. Continuing inside LXC $id."
  "${cmd[@]}" /usr/bin/env "ATLAS_INSTALL_CT=$id" "TERM=$terminal" "NO_COLOR=${NO_COLOR:+1}" LANG=C.UTF-8 \
    /bin/bash "$work/$script" "$arg"
)

# Offer a review only after a successful native install. Saving the SSH map
# and reusing a PAM login both require separate, explicit choices.
atlas_offer_host_access() {
  local id=${1:-} answer retry='bash /opt/atlas/current/setup.sh --host-access' incomplete=no
  [[ $atlas_tty == yes && $operation == install ]] || return 0
  atlas_title 'Host access  ·  Optional'
  atlas_text 'Connect Proxmox for package updates, services and file access.'
  if [[ -n $id ]]; then
    retry="bash setup.sh --host-access $id"
    atlas_note "Atlas LXC $id will use this node’s public SSH fingerprint and container list."
  else
    atlas_note 'Get the public fingerprint and container list from the host running Atlas.'
  fi
  atlas_note 'Choose containers and review sign-in before saving. No passwords are stored.'
  atlas_option 1 'Review access' 'Recommended for managing this host'
  atlas_option S 'Skip for now' 'Keep Atlas running without host access'
  while true; do
    ask 'Press Enter to review or S to skip' optional
    case ${answer,,} in
      ''|1|y|yes)
        if [[ -n $id ]]; then
          atlas_host_access "$id" install || incomplete=yes
        else
          (atlas_access_inside install) || incomplete=yes
        fi
        break ;;
      s|skip|n|no|q|quit|cancel) atlas_text 'Host access skipped.'; break ;;
      *) atlas_text 'Choose 1 to review or S to skip.' ;;
    esac
  done
  if [[ $incomplete == yes ]]; then
    atlas_note 'Atlas was installed. Host access setup did not finish.'
    atlas_note 'Check systemctl status atlas in the Atlas LXC before retrying.'
  fi
  atlas_note 'To set up or change host access later in this shell, run'
  atlas_text "  $retry"
}

# Read the public key on the trusted host. Nothing from the container runs on PVE.
atlas_host_access() (
  local id=${1:-} list node key guests native=no
  local -a cmd
  if [[ ${2:-} == install ]]; then
    fail() { printf 'Host access unavailable. %s\n' "$*" >&2; exit 1; }
  fi
  atlas_title 'File access and sign-in'
  list=$(pct list) || fail 'Could not list local containers.'
  if [[ -z $id ]]; then printf '%s\n' "$list"; fi
  while true; do
    if [[ -z $id ]]; then
      ask 'Which container runs Atlas? Enter its ID or Q to cancel'
      case ${answer,,} in n|no|q|quit|cancel) return 0 ;; esac
      id=$answer
    fi
    if [[ $id =~ ^[1-9][0-9]{2,8}$ && $(pct status "$id") == 'status: running' ]]; then
      cmd=(pct exec "$id" --keep-env 0 --)
      if "${cmd[@]}" test -f /opt/atlas/.atlas-native-v1; then native=yes; break; fi
      if "${cmd[@]}" test -f /opt/atlas/server.mjs; then break; fi
    fi
    # Only interactive choices can be retried. Never target another CT in
    # place of one supplied explicitly on the command line.
    [[ -z ${1:-} ]] || fail 'Choose the running Atlas LXC on this node.'
    atlas_text 'Choose the running Atlas LXC on this node.'
    id=''
  done
  local helper=/opt/atlas/current/scripts/setup-host.py
  if [[ $native == yes ]]; then
    "${cmd[@]}" test -f "$helper" || fail 'Update the native Atlas installation to 4.9.3 or later first.'
  else
    [[ ${2:-} != install ]] || fail 'Expected a native Atlas installation.'
    # A standalone upgrade intentionally installs runtime files only. Stage just
    # the reviewed helper from this checkout for the duration of the wizard.
    [[ -f scripts/setup-host.py && ! -L scripts/setup-host.py ]] || fail 'Missing trusted file setup helper.'
    local token work
    token=$(< /proc/sys/kernel/random/uuid)
    [[ $token =~ ^[a-f0-9-]{36}$ ]] || fail 'Could not allocate a temporary directory.'
    work="/root/.atlas-host-$token"
    helper="$work/setup-host.py"
    "${cmd[@]}" /bin/mkdir -m 700 -- "$work"
    trap '"${cmd[@]}" /bin/rm -f -- "$helper"; "${cmd[@]}" /bin/rmdir -- "$work"' EXIT
    "${cmd[@]}" /bin/sh -ec 'umask 077; cat > "$1"' sh "$helper" < scripts/setup-host.py
  fi
  "${cmd[@]}" /usr/bin/python3 -ISB -c 'import http.client, ipaddress, tempfile' ||
    fail "Install python3 in the Atlas LXC $id first."
  node=$(hostname -s)
  [[ $node =~ ^[a-zA-Z0-9][a-zA-Z0-9-]{0,62}$ ]] || fail 'Check the Proxmox node name.'
  atlas_text "Atlas LXC $id  ·  $node"
  if [[ ${2:-} == install ]]; then
    answer=1
  else
    while true; do
      ask "Set up [1] $node or [2] another node? [1]"
      case ${answer,,} in
        ''|1|2) break ;;
        n|no|q|quit|cancel) return 0 ;;
        *) atlas_text 'Choose 1 for this host, 2 for another node or Q to cancel.' ;;
      esac
    done
  fi
  case $answer in
    ''|1)
      key=$(ssh-keygen -E sha256 -lf /etc/ssh/ssh_host_ed25519_key.pub | awk 'NR==1 {print $2}') ||
        fail 'Could not read this node’s public Ed25519 host key.'
      [[ $key =~ ^SHA256:[A-Za-z0-9+/]{43}$ ]] || fail 'Check the public Ed25519 host key.'
      guests=$(awk 'NR>1 && $1~/^[0-9]+$/ {print $1, ($NF~/^[a-zA-Z0-9_.-]+$/ ? $NF : "-")}' <<< "$list")
      [[ ${#guests} -le 65536 ]] || fail 'Inventory too large. Use the setup helper inside Atlas.'
      "${cmd[@]}" /usr/bin/python3 -ISB "$helper" access "$id" "$node" "$key" "$guests" ;;
    2) "${cmd[@]}" /usr/bin/python3 -ISB "$helper" access remote ;;
  esac
)

atlas_host_setup() {
  local atlas_ctid='' tool
  [[ $atlas_tty == yes ]] || fail 'Run setup from a terminal to choose and confirm an LXC.'
  [[ $EUID == 0 ]] || fail 'Use a root Proxmox shell to manage containers.'
  for tool in pct pvesh pveversion tar openssl; do
    command -v "$tool" >/dev/null || fail "Missing Proxmox tool $tool."
  done
  if [[ $operation == access ]]; then atlas_host_access "$access_ct"; return; fi
  atlas_host_intro
  if [[ $operation == update ]]; then
    atlas_existing_lxc
  else
    while true; do
      atlas_title 'Where should Atlas run?'
      atlas_option 1 'Existing LXC' 'Choose a running container by ID'
      atlas_option 2 'Create an LXC' 'New unprivileged Debian container'
      atlas_option 3 'How it works' 'See what runs inside the container'
      atlas_option U 'Update Atlas' 'Keep settings and replace the app'
      atlas_option H 'File access' 'Connect a host or change automatic sign-in'
      atlas_option Q 'Quit' 'Leave this node unchanged'
      printf '\n'
      ask 'Choose [1]'
      case ${answer,,} in
        ''|1) atlas_existing_lxc; break ;;
        2)
          [[ -f scripts/setup-create.sh && ! -L scripts/setup-create.sh ]] || fail 'Missing or unsafe creation helper.'
          [[ -f scripts/setup-connection.sh && ! -L scripts/setup-connection.sh ]] || fail 'Missing or unsafe address checks.'
          source ./scripts/setup-connection.sh
          source ./scripts/setup-create.sh
          atlas_create_lxc
          break ;;
        3) atlas_info ;;
        u) operation=update; atlas_existing_lxc; break ;;
        h) atlas_host_access; return ;;
        q) exit 0 ;;
        *) atlas_text 'Select a listed option.' ;;
      esac
    done
  fi
  [[ $atlas_ctid =~ ^[1-9][0-9]{2,8}$ ]] || fail 'No valid LXC ID was selected.'
  atlas_send_lxc "$atlas_ctid"
  # Cancelling the wizard is a successful exit too, but creates no marker.
  if [[ $operation == install ]] && pct exec "$atlas_ctid" --keep-env 0 -- test -f /opt/atlas/.atlas-native-v1; then
    atlas_offer_host_access "$atlas_ctid"
  fi
}

atlas_lxc_menu() {
  atlas_text "${atlas_green}Linux container${atlas_reset}   Install in this LXC"
  atlas_note 'To choose another ID, run setup in the Proxmox host shell.'
  while true; do
    atlas_title 'Choose a setup mode'
    atlas_option 1 'Native install' 'Node.js 24 as a systemd service'
    atlas_option 2 'Docker Compose' 'Use your existing Docker installation'
    atlas_option 3 'Prepare only' 'Save a local configuration'
    atlas_option 4 'How it works' 'Connections, permissions and privacy'
    if [[ -f /opt/atlas/.atlas-native-v1 ]]; then atlas_option U 'Update Atlas' 'Keep settings and restart Atlas'; fi
    if [[ -f /opt/atlas/.atlas-native-v1 ]]; then atlas_option H 'File access' 'Connect a host or change automatic sign-in'; fi
    atlas_option Q 'Quit' 'Leave this container unchanged'
    printf '\n'
    ask 'Choose [1]'
    case ${answer,,} in
      ''|1) runtime=native; return ;;
      2) runtime=docker; return ;;
      3) prepare=yes; return ;;
      4) atlas_info ;;
      u) if [[ -f /opt/atlas/.atlas-native-v1 ]]; then operation=update; return; fi ;;
      h) if [[ -f /opt/atlas/.atlas-native-v1 ]]; then atlas_access_inside; fi ;;
      q) exit 0 ;;
      *) atlas_text 'Select a listed option.' ;;
    esac
  done
}
