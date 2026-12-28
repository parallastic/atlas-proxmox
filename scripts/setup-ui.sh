#!/usr/bin/env bash
# Shell-only presentation for the install helpers. No terminal modes to reset.
ask() {
  printf '%s%s> %s%s%s ' "$atlas_indent" "$atlas_orange" "$atlas_bold" "$1" "$atlas_reset" >&2
  if ! IFS= read -r answer; then
    if [[ ${2:-} == optional ]]; then answer=q; return; fi
    fail 'Input ended before setup was complete.'
  fi
  answer=${answer%$'\r'}
}
# Only a terminal can accept the default. Keep existing typed confirmations
# working, and retry a typo without discarding the reviewed settings.
atlas_confirm() {
  local action=$1 phrase=${2:-} prompt
  if [[ $atlas_tty == yes ]]; then
    prompt="Press Enter to $action or Q to cancel"
  else
    prompt="Type ${phrase:-yes} to $action or press Enter to cancel"
  fi
  while true; do
    ask "$prompt"
    if [[ -n $phrase && $answer == "$phrase" ]]; then return 0; fi
    case ${answer,,} in
      '') if [[ $atlas_tty == yes ]]; then return 0; fi; return 1 ;;
      y|yes) if [[ -z $phrase || $atlas_tty == yes ]]; then return 0; fi ;;
      n|no|q|quit|cancel) return 1 ;;
    esac
    [[ $atlas_tty == yes ]] || return 1
    atlas_text 'Unrecognized answer. Try again.'
  done
}
atlas_continue() {
  atlas_confirm "$@" || { atlas_text 'Cancelled.'; exit 0; }
}
atlas_tty=no
atlas_color=no
atlas_blocks=no
atlas_cols=80
atlas_rows=24
atlas_indent='  '
atlas_orange='' atlas_green='' atlas_muted='' atlas_bold='' atlas_reset='' atlas_red=''
atlas_version=$(sed -nE 's/^ *"version": *"([0-9]+\.[0-9]+\.[0-9]+)".*/\1/p' package.json 2>/dev/null || :)
if [[ -t 0 && -t 1 && -t 2 ]]; then
  atlas_tty=yes
  if read -r rows cols < <(stty size 2>/dev/null) &&
     [[ $cols =~ ^[1-9][0-9]{1,3}$ && $rows =~ ^[1-9][0-9]{0,3}$ ]]; then
    atlas_cols=$cols atlas_rows=$rows
  fi
  if (( atlas_cols > 76 )); then printf -v atlas_indent '%*s' "$(((atlas_cols-72)/2))" ''; fi
  case ${LC_ALL:-${LC_CTYPE:-${LANG:-}}} in *[uU][tT][fF]-8*|*[uU][tT][fF]8*) atlas_blocks=yes ;; esac
  if [[ -n ${TERM:-} && $TERM != dumb && -z ${NO_COLOR:-} ]]; then
    atlas_color=yes
    atlas_bold=$'\033[1m' atlas_reset=$'\033[0m' atlas_red=$'\033[1;31m'
    atlas_orange=$'\033[1;33m' atlas_green=$'\033[1;32m' atlas_muted=$'\033[37m'
    if [[ $TERM == *256* || $TERM == xterm* || $TERM == screen* || $TERM == tmux* || ${COLORTERM:-} == truecolor || ${COLORTERM:-} == 24bit ]]; then
      atlas_orange=$'\033[38;5;209m' atlas_green=$'\033[38;5;79m' atlas_muted=$'\033[38;5;246m'
    fi
  fi
fi
atlas_text() { printf '%s%s\n' "$atlas_indent" "$*"; }
atlas_title() { printf '\n%s%s%s%s\n' "$atlas_indent" "$atlas_bold" "$1" "$atlas_reset"; }
atlas_option() {
  local hint=${3:-}
  printf '%s%s[%s]%s  %s%-18s%s' "$atlas_indent" "$atlas_orange" "$1" "$atlas_reset" "$atlas_bold" "$2" "$atlas_reset"
  if [[ -n $hint ]]; then
    if (( atlas_cols < 70 )); then printf '\n%s    ' "$atlas_indent"; fi
    printf '%s%s%s' "$atlas_muted" "$hint" "$atlas_reset"
  fi
  printf '\n'
}
atlas_line() {
  local len=$((atlas_cols-5)) rule
  if (( len > 72 )); then len=72; fi
  printf -v rule '%*s' "$len" ''
  if [[ $atlas_blocks == yes ]]; then rule=${rule// /─}; else rule=${rule// /-}; fi
  atlas_text "$atlas_muted$rule$atlas_reset"
}
atlas_banner() {
  local section=$1 row n=0 tone
  local -a bands=(223 216 215 209 208 202 166)
  printf '\n'
  if [[ $atlas_blocks == yes ]] && (( atlas_cols >= 58 && atlas_rows >= 21 )); then
    # Keep the 54-column lettering intact when the 18-column emblem will not fit.
    while IFS= read -r row; do
      if (( atlas_cols < 76 )); then row=${row:18}; fi
      tone=$atlas_orange
      if [[ $atlas_color == yes && $tone == *'38;5;'* ]]; then
        printf -v tone '\033[38;5;%sm' "${bands[n]}"
      fi
      atlas_text "$tone$row$atlas_reset"
      n=$((n+1))
    done <<'LOGO'
       ▄▄            ▄███▄   █████████  ███          ▄███▄      ▄██████▄
    ▄██████▄        ▄██▀██▄  ▀▀▀███▀▀▀  ███         ▄██▀██▄    ███▀▀▀▀▀▀
 ▄███▀    ▀███▄     ██▀ ▀██     ███     ███         ██▀ ▀██    ███▄▄▄
  ▀██████████▀     ▄██   ██▄    ███     ███        ▄██   ██▄    ▀██████▄
 ▀█▄ ▀████▀ ▄█▀    █████████    ███     ███        █████████       ▀▀███
  ▀███▄  ▄███▀    ▄██▀   ▀██▄   ███     ███▄▄▄▄▄  ▄██▀   ▀██▄  ▄▄▄▄▄▄███
     ▀████▀       ███     ███   ███     ████████  ███     ███  ▀██████▀
LOGO
    if (( atlas_rows >= 24 )); then printf '\n'; fi
  elif [[ $atlas_blocks == yes ]] && (( atlas_cols >= 42 && atlas_rows >= 19 )); then
    atlas_text "${atlas_orange} ▄███▄  ██████  ██      ▄███▄   ▄█████$atlas_reset"
    atlas_text "${atlas_orange}██▀ ▀██   ██    ██     ██▀ ▀██  ██▄▄$atlas_reset"
    atlas_text "${atlas_orange}███████   ██    ██     ███████   ▀▀▀██$atlas_reset"
    atlas_text "${atlas_orange}██   ██   ██    █████  ██   ██  █████▀$atlas_reset"
  elif [[ $atlas_blocks == yes ]] && (( atlas_cols >= 32 && atlas_rows >= 18 )); then
    atlas_text "${atlas_orange} ▄█▄  █████ █     ▄█▄   █▀▀▀$atlas_reset"
    atlas_text "${atlas_orange}█▄▄▄█   █   █    █▄▄▄█  ▀▀▀█$atlas_reset"
    atlas_text "${atlas_orange}█   █   █   █▄▄▄ █   █  ▄▄▄█$atlas_reset"
  elif [[ $atlas_tty == yes ]] && (( atlas_cols >= 40 && atlas_rows >= 19 )); then
    atlas_text "${atlas_orange}  ##   ######  ##       ##    #####$atlas_reset"
    atlas_text "${atlas_orange} #  #    ##    ##      #  #  ##$atlas_reset"
    atlas_text "${atlas_orange}######   ##    ##     ######  ####$atlas_reset"
    atlas_text "${atlas_orange}##  ##   ##    ##     ##  ##     ##$atlas_reset"
    atlas_text "${atlas_orange}##  ##   ##    #####  ##  ## #####$atlas_reset"
  fi
  if (( atlas_cols <= 42 )); then
    atlas_text "${atlas_bold}ATLAS${atlas_reset}  ${atlas_orange}${atlas_version:+v$atlas_version}${atlas_reset}"
    atlas_text "$section"
  else
    atlas_text "${atlas_bold}ATLAS${atlas_reset}  ${atlas_orange}${atlas_version:+v$atlas_version}${atlas_reset}   $section"
  fi
  atlas_line
}
atlas_step() {
  local n=$1 count=$2 label=$3 done='' todo='' k
  for ((k=1;k<=count;k++)); do
    if (( k <= n )); then done+='=='; else todo+='--'; fi
  done
  if [[ $atlas_blocks == yes ]]; then done=${done//=/━}; todo=${todo//-/─}; fi
  if ((atlas_cols < 52)); then done='' todo=''; fi
  printf '\n%s%s%s%s%s%s  %s%02d/%02d%s  %s%s%s\n' "$atlas_indent" "$atlas_orange" "$done" "$atlas_muted" "$todo" "$atlas_reset" "$atlas_orange" "$n" "$count" "$atlas_reset" "$atlas_bold" "$label" "$atlas_reset"
}
atlas_ok() { atlas_text "${atlas_green}[OK]${atlas_reset}  $*"; }
atlas_note() { atlas_text "${atlas_muted}$*${atlas_reset}"; }
atlas_info() {
  atlas_title 'How Atlas connects'
  atlas_text '1. The browser opens your protected HTTPS hostname.'
  atlas_text '   Pangolin forwards HTTP and WebSockets to this machine.'
  atlas_text '2. Atlas checks your login with the Proxmox API over TLS.'
  atlas_text '   Your Proxmox account determines what you can access.'
  atlas_text '3. Consoles stream through the Proxmox connection.'
  atlas_text '   Host files use a separate, optional SSH connection.'
  printf '\n'
  if [[ $placement == linux ]]; then
    atlas_text 'Setup writes local settings in .env and can start Docker.'
  else
    atlas_text 'The native installer uses systemd inside the selected LXC.'
    atlas_text 'Choose DHCP or static IPv4. The new container starts at boot.'
  fi
  atlas_text 'Add the proxy route yourself. The original PVE site stays up.'
  atlas_text 'No Proxmox password or API token is needed during setup.'
  printf '\n'
}
atlas_menu() {
  local deps='' bin
  for bin in docker curl openssl; do
    if command -v "$bin" >/dev/null; then
      deps+="${atlas_green}$bin${atlas_reset}    "
    else
      deps+="${atlas_red}$bin missing${atlas_reset}    "
    fi
  done
  atlas_text "Local tools    $deps"
  atlas_note 'Starting Atlas needs Docker Compose v2 and curl.'
  while true; do
    atlas_title 'Choose a setup mode'
    atlas_option 1 'Guided install' 'Review settings, build and start Atlas'
    atlas_option 2 'Prepare only' 'Save local settings for a later start'
    atlas_option 3 'How it works' 'Connections, permissions and privacy'
    atlas_option Q 'Quit' 'Leave this machine unchanged'
    printf '\n'
    ask 'Choose [1]'
    case ${answer,,} in
      ''|1) prepare=no; return ;;
      2) prepare=yes; return ;;
      3) atlas_info ;;
      q) exit 0 ;;
      *) atlas_text 'Enter 1, 2, 3 or Q.' ;;
    esac
  done
}

# Options map only to the listed keys. Read their defaults as data.
atlas_keys=(ENABLE_CONSOLE ENABLE_NODE_SHELL ENABLE_POWER ENABLE_SNAPSHOT ENABLE_BACKUP ENABLE_MACHINE_SETTINGS ENABLE_UPLOAD PERSIST_WORKSPACE ENABLE_USER_ADMIN ENABLE_NETWORK_ADMIN ENABLE_FIREWALL_ADMIN ENABLE_SERVICE_ADMIN ENABLE_EXTRA_SHELLS ENABLE_MACHINE_CREATE ENABLE_MEDIA_DELETE ENABLE_NODE_RESTART ENABLE_VM_EXPLORER)
atlas_labels=('Consoles' 'Host Shell' 'Power controls' 'Snapshots' 'Backups' 'Machine settings' 'Uploads' 'Remember layout' 'User accounts' 'Network changes' 'Firewall changes' 'Service actions' 'Extra LXC shells' 'Create VMs and LXCs' 'Delete media' 'Node reboot' 'Browse VM')
atlas_hints=('Stream a VM or container' 'Use a node terminal' 'Start, stop or restart VMs and LXCs' 'Take a snapshot before changes' 'Send a backup to PVE storage' 'Edit CPU, RAM and startup' 'Send images to PVE storage' 'Save paths and pins in this browser' 'Add users and set PVE passwords' 'Edit adapters and stage bridges' 'Owners can add rules and edit policy' 'Start or restart approved services' 'Owner root sessions on mapped LXCs' 'Owners can provision new machines' 'Owners can delete ISOs and LXC templates' 'Owners only. Interrupts every guest.' 'Owner file access via QEMU guest agent')
atlas_flags=()
declare -A atlas_index=()
atlas_defaults() {
  local key value
  for key in "${atlas_keys[@]}"; do
    value=$(sed -n "s/^$key=\\([01]\\)$/\\1/p" .env.example)
    [[ $value == 0 || $value == 1 ]] || fail "Check $key in .env.example."
    atlas_index[$key]=${#atlas_flags[@]}
    atlas_flags+=("$value")
  done
}
# Stage a complete line so a typo or declined permission leaves the draft intact.
atlas_toggle_features() {
  local mode=$1 line=$2 number idx
  local console=${atlas_index[ENABLE_CONSOLE]} vm=${atlas_index[ENABLE_VM_EXPLORER]}
  local -a picks next=("${atlas_flags[@]}")
  if [[ ! $line =~ ^[0-9,[:blank:]]+$ || $line =~ (^|,)[[:blank:]]*(,|$) ]]; then
    atlas_text 'Separate numbers with spaces or commas. No changes made.'
    return 1
  fi
  read -r -a picks <<< "${line//,/ }"
  for number in "${picks[@]}"; do
    if [[ ! $number =~ ^[1-9][0-9]?$ ]] || (( number > ${#atlas_keys[@]} )); then
      atlas_text "Use numbers from 1 to ${#atlas_keys[@]}. No changes made."
      return 1
    fi
    idx=$((number-1))
    if [[ ${next[idx]} != "${atlas_flags[idx]}" ]]; then
      atlas_text "Number $number was listed twice. No changes made."
      return 1
    fi
    if [[ $mode == install && ${atlas_keys[idx]} == ENABLE_NODE_RESTART ]]; then
      atlas_text 'Node reboot stays off during installation. No changes made.'
      return 1
    fi
    next[idx]=$((1-next[idx]))
  done
  if [[ $mode == install && ${next[console]} == 0 ]]; then
    for idx in "${atlas_index[ENABLE_NODE_SHELL]}" "${atlas_index[ENABLE_EXTRA_SHELLS]}"; do
      if [[ ${next[idx]} == 1 && ${atlas_flags[idx]} == 0 ]]; then
        atlas_text 'Enable Consoles to use shells. No changes made.'
        return 1
      fi
      next[idx]=0
    done
  fi
  if [[ ${next[vm]} == 1 && ${atlas_flags[vm]} == 0 ]]; then
    atlas_title 'Privileged VM file access'
    atlas_text 'Owners can read, change and permanently delete guest files.'
    atlas_text 'Operations run with the QEMU guest agent’s privileges, often root or SYSTEM.'
    atlas_note 'Enable the agent in Proxmox and run it inside each eligible VM.'
    atlas_note 'Linux needs /usr/bin/python3. Windows needs powershell.exe.'
    ask 'Enable Browse VM with these privileges? [y/N]'
    case ${answer,,} in y|yes) ;; *) atlas_text 'Selection cancelled. No changes made.'; return 1 ;; esac
  fi
  if [[ $mode == existing ]]; then
    idx=${atlas_index[ENABLE_AGENT_FILES]}
    if [[ ${next[idx]} == 1 && ${atlas_flags[idx]} == 0 ]]; then
      atlas_text 'The QEMU agent can read and overwrite files inside VMs as root or SYSTEM.'
      ask 'Enable VM agent files with these privileges? [y/N]'
      case ${answer,,} in y|yes) ;; *) atlas_text 'Selection cancelled. No changes made.'; return 1 ;; esac
    fi
  fi
  atlas_flags=("${next[@]}")
}
atlas_features() {
  local i state hint mode=${1:-install}
  while true; do
    atlas_title 'Choose features'
    atlas_note 'Toggle one or more, e.g. 3 6 14 or 3,6,14. Proxmox permissions apply.'
    atlas_note 'Power + Machine settings allow owners to delete stopped guests.'
    if [[ $mode == existing ]]; then
      atlas_note 'Only selected flags change. Q cancels. SSH and sudo stay unchanged.'
      atlas_note 'Node reboot affects the whole host and its guests. It requires Power.'
    else
      atlas_note 'Host access is a separate step. Sudo and host restarts stay off.'
    fi
    printf '\n'
    for i in "${!atlas_keys[@]}"; do
      state="${atlas_muted}OFF${atlas_reset}"
      if [[ ${atlas_flags[i]} == 1 ]]; then state="${atlas_green}ON ${atlas_reset}"; fi
      printf '%s%s%-6s%s%s  %-21s' "$atlas_indent" "$atlas_orange" "[$((i+1))]" "$atlas_reset" "$state" "${atlas_labels[i]}"
      if (( atlas_cols < 72 )); then printf '\n%s     ' "$atlas_indent"; fi
      hint=${atlas_hints[i]}
      if [[ $mode == install && ${atlas_keys[i]} == ENABLE_NODE_RESTART ]]; then
        hint='Locked until setup is complete.'
      fi
      printf '%s%s%s\n' "$atlas_muted" "$hint" "$atlas_reset"
    done
    printf '\n'
    while true; do
      ask "Toggle 1-${#atlas_keys[@]} or press Enter to review"
      case "$answer" in
        '') return ;;
        q|Q) atlas_text 'Cancelled. No settings saved.'; exit 0 ;;
        *) if atlas_toggle_features "$mode" "$answer"; then break; fi ;;
      esac
    done
  done
}
# Native edits run in a child shell. Only changed flags go back on fd 3.
atlas_existing_features() {
  local idx key value
  local -a original=()
  # Additional switches for existing installations. Keep original menu numbers.
  atlas_keys+=(ENABLE_FILE_DISCS ENABLE_NOTES ENABLE_PROFILE ENABLE_AGENT_FILES ENABLE_ROLLBACK ENABLE_STORAGE_GROW)
  atlas_labels+=('VM data discs' 'Machine notes' 'Account profile' 'VM agent files' 'Snapshot rollback' 'Storage growth')
  atlas_hints+=('Mount data ISOs. Requires Uploads.' 'Edit guest descriptions' 'Edit profile fields for permitted users'
    'Privileged VM file access by path' 'Replace guest data. Needs Power and Snapshots.' 'Grow disks and volumes permanently')
  fail() { atlas_text "$*" >&2; exit 1; }
  atlas_defaults
  for idx in "${!atlas_keys[@]}"; do
    key=${atlas_keys[idx]}
    value=${!key-${atlas_flags[idx]}}
    [[ $value == 0 || $value == 1 ]] || fail "Invalid value for $key."
    atlas_flags[idx]=$value
    original[idx]=$value
  done
  atlas_features existing
  for idx in "${!atlas_keys[@]}"; do
    if [[ ${original[idx]} != "${atlas_flags[idx]}" ]]; then
      printf '%s=%s\n' "${atlas_keys[idx]}" "${atlas_flags[idx]}" >&3
    fi
  done
}
# Review shortcuts and the full feature list share the same draft values.
atlas_control() {
  local label=$1 key=$2 idx=$3 off=$4
  if [[ ${atlas_flags[idx]} == 1 ]]; then
    atlas_option "$key" "$label" "${atlas_green}ON${atlas_reset}   Press $key to disable"
  else
    atlas_option "$key" "$label" "OFF  $off"
  fi
}
atlas_review() {
  local i selected pick key
  local power=${atlas_index[ENABLE_POWER]} firewall=${atlas_index[ENABLE_FIREWALL_ADMIN]} network=${atlas_index[ENABLE_NETWORK_ADMIN]}
  while true; do
    selected=''
    for i in "${!atlas_keys[@]}"; do
      if [[ ${atlas_flags[i]} == 1 ]]; then selected+="${selected:+, }${atlas_labels[i]}"; fi
    done
    atlas_step 4 "$steps" 'Review before saving'
    atlas_text "Pangolin target   http://$bind:$listen"
    atlas_text "Atlas sign-in     $public"
    atlas_text "Proxmox API       $pve"
    atlas_text "Original UI       ${native:-$pve}"
    atlas_text "Certificate       ${ca:-System trust store}"
    atlas_text "Enabled           ${selected:-None of the optional features}"
    atlas_note 'Sudo and node restart stay off. Host access is separate.'
    if [[ $runtime == native && $prepare == no ]]; then
      atlas_note 'After startup you can connect the host for package updates and files.'
    fi
    atlas_title 'Optional controls'
    atlas_option M 'Manage machines' 'Enable power, settings and VM/LXC creation'
    atlas_option A 'Admin controls' 'Manage machines plus snapshots, backups and uploads'
    atlas_note 'A also enables consoles, Host Shell, network, firewall and service changes.'
    atlas_note 'Use 4 to adjust individual features before saving.'
    atlas_note 'Power + Machine settings allow owners to delete stopped guests.'
    atlas_control 'VM and LXC power' P "$power" 'Start, stop and restart unavailable'
    atlas_control 'Firewall editing' F "$firewall" 'Owners can view rules only'
    atlas_note 'Power follows Proxmox permissions. Only owners can edit rules.'
    if [[ ${atlas_flags[firewall]} == 1 || ${atlas_flags[network]} == 1 ]]; then
      atlas_note 'Network or firewall changes can block access. Keep a recovery console.'
    fi
    printf '\n'
    if [[ $prepare == no ]]; then
      if [[ $runtime == native ]]; then
        atlas_option 1 'Install and start' 'Run Atlas as a systemd service'
      else
        atlas_option 1 'Save and start' 'Build with Docker Compose'
      fi
      pick=1
    else
      pick=2
    fi
    if [[ $runtime != native ]]; then atlas_option 2 'Save only' 'Write .env and start later'; fi
    atlas_option 3 'Change addresses' 'Enter connection settings again'
    atlas_option 4 'Choose features' 'Toggle consoles, backups and more'
    atlas_option Q 'Cancel' 'Discard these settings'
    printf '\n'
    ask "Choose [$pick]"
    case ${answer:-$pick} in
      1) if [[ $prepare == no ]]; then return; fi ;;
      2) if [[ $runtime != native ]]; then prepare=yes; return; fi ;;
      3) edit=yes; return ;;
      4) atlas_features ;;
      m|M|a|A)
        for key in ENABLE_POWER ENABLE_MACHINE_SETTINGS ENABLE_MACHINE_CREATE; do
          atlas_flags[${atlas_index[$key]}]=1
        done
        if [[ ${answer,,} == a ]]; then
          for key in ENABLE_CONSOLE ENABLE_NODE_SHELL ENABLE_SNAPSHOT ENABLE_BACKUP ENABLE_UPLOAD \
            ENABLE_NETWORK_ADMIN ENABLE_FIREWALL_ADMIN ENABLE_SERVICE_ADMIN; do
            atlas_flags[${atlas_index[$key]}]=1
          done
        fi ;;
      p|P) atlas_flags[power]=$((1-atlas_flags[power])) ;;
      f|F) atlas_flags[firewall]=$((1-atlas_flags[firewall])) ;;
      q|Q) atlas_text 'Cancelled. No settings saved.'; exit 0 ;;
      *) atlas_text 'Choose a listed option.' ;;
    esac
  done
}
atlas_next() {
  atlas_title 'Connect your proxy'
  atlas_text "HTTP target      ${atlas_orange}$target${atlas_reset}"
  atlas_text "HTTPS sign-in    ${atlas_bold}$public${atlas_reset}"
  atlas_line
  atlas_text '1. Add the hostname in Pangolin as a separate HTTPS resource.'
  atlas_text '2. Route it to the HTTP target. Protect it and allow WebSockets.'
  atlas_text '3. Sign in over HTTPS with your Proxmox account.'
  atlas_note 'Keep the original Proxmox route. Restrict HTTP to the proxy.'
  if [[ $runtime == native ]]; then
    atlas_note 'Check the service in this LXC with systemctl status atlas.'
    atlas_note 'Keep the CT address stable with static IPv4 or a DHCP reservation.'
  else
    atlas_note 'Host files are optional. Run bash setup-files.sh to add them.'
  fi
  printf '\n'
}
