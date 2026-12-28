[← Atlas](../README.md)

# Connect to Proxmox

[Proxy and sessions](#proxy-and-sessions) · [Feature settings](#feature-settings) · [Host access](#automatic-host-sign-in) · [Named accounts](#named-linux-accounts-and-sudo) · [Additional nodes](#additional-nodes-in-the-same-cluster)

1. Copy `.env.example` to `.env`. Set `PUBLIC_ORIGIN` to the exact HTTPS address users will open, including any nonstandard port. Serve the application at the site root. Use plain HTTP only for a local loopback test.
2. Set `PVE_URL` to a Proxmox HTTPS origin reachable by Atlas. The host name or IP must match its certificate. If Proxmox uses a private CA, place the **public** CA certificate in `certs/pve-root-ca.pem` and set `PVE_CA_FILE`. Leave this setting unset when Node already trusts the certificate. Keep private keys, passwords and API tokens out of these files.
3. Set `NATIVE_URL` to the original Proxmox UI address if it differs from the API origin. This link appears in the browser. Keep your original management route available as a fallback.
4. Start or update the server with `docker compose up --build -d` or `node --env-file=.env server.mjs`. Apply changes to the environment or SFTP target map by recreating the Compose service or restarting Node.
5. Point a dedicated HTTPS reverse proxy route at `http://127.0.0.1:8787` on the same machine. A containerized proxy can instead share a private Docker network with Atlas and use `http://atlas:8787`. Apply your management access policy to the entire hostname.
6. Open the new HTTPS address. Sign in with `username@realm`, your Proxmox password and an authenticator code if prompted. Check the inventory against your original UI before enabling write actions.

This example uses a private CA, disables interactive consoles and marks two machines as protected. Replace the example hostnames and IDs with your own.

```dotenv
PUBLIC_ORIGIN=https://atlas.example.net
PVE_URL=https://node.example.net:8006
NATIVE_URL=https://pve.example.net
PVE_CA_FILE=./certs/pve-root-ca.pem
ENABLE_CONSOLE=0
PROTECTED_IDS=100,101
```

## Proxy and sessions

- The login limiter uses the connecting peer by default. To count clients separately behind one reverse proxy, first verify that the proxy appends the actual client IP to `X-Forwarded-For` on every request. Restrict Atlas to that proxy. Leave both trust settings at their defaults if other machines can use the same source address, including through a shared NAT or Docker gateway.
- For a trusted loopback proxy, set `ATLAS_LOCAL_PROXY=1`. For a directly connected remote proxy, set `ATLAS_TRUSTED_PROXY_IP` to the fixed source IP Atlas sees, for example `ATLAS_TRUSTED_PROXY_IP=192.0.2.42`. Use only one setting. Supply one IPv4 or IPv6 address without a port, brackets, interface name, hostname or subnet. Atlas rejects an invalid proxy setting at startup. Use `/etc/atlas.env` for native installs or `.env` for Compose, then restart Atlas or recreate the container. This setting affects [login throttling](access.md#privacy-and-access) only.
- Preserve the browser's `Origin` and `X-Atlas-Account` headers, cookies and query strings. Forward long-lived WebSocket upgrades for both `/api/terminal/ws` (xterm.js) and `/api/console/ws` (noVNC). Allow the authenticated `/terminal/` and `/novnc/` assets through the same proxy. Disable caching and avoid logging request bodies, cookies and query strings. Allow request bodies up to 12 MiB for file transfers and timeouts of at least 105 seconds for slow chunk transfers. A same-machine SFTP copy uses a single request and may need a longer proxy response timeout. If the proxy times out, inspect the destination before retrying.
- Atlas checks permissions using the signed-in account's Proxmox ticket. The server keeps session state in memory. Use one instance. Pending TOTP prompts last two minutes. Restarting Atlas signs everyone out. The native Proxmox UI has its own sign-in session. Use it for WebAuthn or OpenID Connect.
- Interactive consoles can send keystrokes to a machine. Leave them off for monitoring-only deployments. Host the gateway only on a machine you trust with credentials and file data.

## Idle sign-out

**Preferences → General → Sign out when idle** defaults to **1 hour**. Choose 5, 10, 15, 30 or 45 minutes, 1 hour, 90 minutes, 2, 4, 8, 12 or 24 hours, or **Never**. This preference is saved for the signed-in account in that browser. Tabs sharing a session share its deadline. Mouse, keyboard, touch, scrolling and paste activity count. Metrics refreshes and incoming console output do not. Save work before leaving. Expiry ends access to the session and closes its console and file connections.

Atlas renews the Proxmox ticket using the existing ticket while the session remains valid. **Never** turns off the idle deadline. All sessions end at most 24 hours after sign-in. Activity and ticket renewal cannot extend that deadline. A failed renewal, session revocation, restart or separate proxy sign-in policy can still require a new login. Closing the browser may leave a **Never** session and its host connection running on the server. Sign out explicitly. Anyone with access to an unlocked browser can use the session. Keep a finite timeout on shared devices.

# Feature settings

Use `1` to enable a switch or `0` to disable it. The signed-in account also needs the relevant permissions in Proxmox.

| Setting | Default | Scope |
| --- | --- | --- |
| `ATLAS_SERVICE_IDS` | Empty unless the host wizard sets it | Comma-separated IDs of containers that run Atlas. Restricts their direct controls to owners. See [Privacy and access](access.md#privacy-and-access). |
| `ATLAS_LOCAL_PROXY` | 0 | Trust the last forwarded address only for a trusted proxy on the same loopback interface. Keep disabled for remote proxies. |
| `ATLAS_TRUSTED_PROXY_IP` | Empty | Trust the last forwarded client address only when the peer matches this single remote proxy IP. Requires `ATLAS_LOCAL_PROXY=0`. |
| `PERSIST_WORKSPACE` | 0 in Compose | Remember paths, pins and saved layouts in this browser. A direct Node process defaults to persistence when the setting is absent. |
| `ATLAS_RELEASE_FILE` | `/var/cache/atlas-release/status.json` | For a manually managed process, set an absolute path to the local release report or use `off` to disable reading it. The timer runs separately. |
| `ENABLE_NODE_SHELL` | 1 | Show native Host Shell for nodes. Requires `ENABLE_CONSOLE=1` and `Sys.Console` on the node. |
| `ENABLE_PACKAGE_UPDATES` | 1 | Allow `root@pam` to review and run [APT updates](guide.md#package-updates) on connected hosts and writable, mapped LXCs. Requires consoles, Host Shell and a verified root SSH session on each host. Set to `0` to keep package checks read-only. |
| `ATLAS_SUDO_USERS` | Unset | Comma-separated local PAM names eligible for named access, such as `operator@pam`. |
| `ATLAS_OWNERS` | Unset | Subset of those names eligible for owner features. Reserve for fully trusted administrators. |
| `ATLAS_ACCESS_POLICY` | Unset | Absolute file path for switches. Compose sets `/var/lib/atlas/uploads/host-access.json`. For a manual install use a private, writable state directory. |
| `ENABLE_CONSOLE` | 1 | Machine consoles require `VM.Console`. The workspace holds 12 panes. Each relay separately permits up to 12 open or reserved connections per username. |
| `ENABLE_POWER` | 0 | Start, shut down gracefully or restart VMs and containers. Atlas owners can also force stop, suspend and resume either guest type, and hard reset a running VM. Container suspend and resume are experimental. |
| `ENABLE_NODE_RESTART` | 0 | Restart a Proxmox node. Requires `ENABLE_POWER=1`, an Atlas owner with Proxmox permission and typed confirmation. |
| `ENABLE_MACHINE_CREATE` | 0 | Let owners create VMs from ISO images and unprivileged containers from templates. Starting immediately requires `ENABLE_POWER=1`. |
| `ENABLE_MACHINE_SETTINGS` | 0 | Allow `root@pam` to review and edit supported machine settings. Includes descriptions independently of the notes switch. |
| `ENABLE_SNAPSHOT` | 0 | Create snapshots where supported. Delete snapshots in Proxmox. |
| `ENABLE_BACKUP` | 0 | Allow `root@pam` to run a backup to an active backup store. |
| `ENABLE_ROLLBACK` | 0 | Enable snapshot restore for `root@pam`. Requires both `ENABLE_SNAPSHOT=1` and `ENABLE_POWER=1`. |
| `ENABLE_STORAGE_GROW` | 0 | Allow `root@pam` to grow supported volumes and eligible machine disks. Machine disks also require `ENABLE_MACHINE_SETTINGS=1`. |
| `ENABLE_NOTES` | 0 | Enable description editing in **Snapshots & notes**, up to 8,000 characters. |
| `ENABLE_USER_ADMIN` | 0 | Enable owner user creation and PVE password management. PVE users can also change their own password. |
| `ENABLE_NETWORK_ADMIN` | 0 | Stage bridges and edit NICs. Editing NICs also requires machine settings. |
| `ENABLE_FIREWALL_ADMIN` | 0 | Allow Atlas owners to manage firewall rules at the datacenter, node and machine levels, and edit machine policy. New rules start disabled. When editing is off, **Add rule** shows setup instructions. |
| `ENABLE_SERVICE_ADMIN` | 0 | Offer reviewed actions on selected node services. |
| `ENABLE_EXTRA_SHELLS` | 0 | Allow extra owner sessions through a mapped host connection. Protected containers require a separate container login. |
| `ENABLE_PROFILE` | 0 | Edit first name, last name, email and comment for permitted users. Account creation and PVE passwords use a separate switch. |
| `ENABLE_MEDIA_DELETE` | 0 | Let owners delete installation images and container templates from storage, independently of uploads. |
| `ENABLE_UPLOAD` | 0 | Send supported files to compatible Proxmox storage. |
| `ENABLE_FILE_DISCS` | 0 | Create and mount a read-only data ISO on an eligible VM. Also requires `ENABLE_UPLOAD=1`. |
| `UPLOAD_MAX_BYTES` | 68719476736 | Starting storage and SFTP limit. An owner can override it under [File limits](#transfer-limits). |
| `ENABLE_AGENT_FILES` | 0 | Open an existing file by absolute path inside a VM using the running QEMU guest agent. Maximum 40 KiB, with an additional encoded request size limit. |
| `ENABLE_VM_EXPLORER` | 0 | Allow **Browse VM** for Atlas owners on eligible VMs using fixed programs through QEMU agent execution. |
| `SFTP_TARGETS_FILE` | Unset | Path to the private JSON map of verified SSH destinations and permitted containers. |
| `FILE_SESSION_NODE` | Unset | Reuse a verified, eligible PAM login for one pinned API node and its mapped LXCs. Requires the matching host entry in `SFTP_TARGETS_FILE`. |
| `PROTECTED_IDS` | Empty | Comma-separated IDs excluded from power controls, snapshot creation, rollback, backup, disk growth, direct SFTP, VM agent files and disc operations. A mapped container can still be read through **Via host**. |

**Protection applies to individual machines.** With machine settings enabled, a protected VM allows edits to its name, tags and description. A protected LXC also allows increases to existing numeric settings for cores, memory and swap. An unlimited core count stays unlimited. Console access and notes remain available when enabled and authorized. A node restart still interrupts protected machines. These controls cannot limit an administrator with host file access or access to the original interface. Use Proxmox permissions and OS accounts to limit access.

## Example for an administrator

For a node named `pve`, set the following values in your live `.env` after creating the [target map](#file-access-target-map). Change `pve` to the exact Proxmox node name. These lines opt into root host access, machine editing and power operations. Omit any feature you do not need. Keep both power switches at `0` for installations without Atlas power controls.

```dotenv
SFTP_TARGETS_FILE=./certs/targets.json
FILE_SESSION_NODE=pve
ENABLE_MACHINE_SETTINGS=1
ENABLE_POWER=1
ENABLE_NODE_RESTART=1
```

Restart Atlas after configuration changes, then sign in again. Test by browsing a known folder and opening **Edit settings** without making changes. Node restart requires the exact text `RESTART pve` in this example. Opening a menu or inspecting settings does not request a restart.

## Transfer limits

An Atlas owner can change or remove the upload and SFTP directory caps under **Preferences → File limits → Server transfers**. Review the impact and confirm **Save for everyone**. These settings also cover connected panes. A lowered limit can stop a pending transfer before publication. Completed files stay in place. A conflicting edit prompts you to load the latest settings before trying again.

The installation supplies a positive integer `UPLOAD_MAX_BYTES` in bytes. Its default is 64 GiB. Directory listings start at 100,000 entries. **Restore defaults** followed by confirmation clears the overrides, so subsequent changes to the installation default apply again. **No limit** is stored as 0 in the policy only. Neither choice can enable uploads, change permissions or remove free-space checks.

Atlas stores overrides in a private file beside `ATLAS_FILE_POLICY`, with `.transfers` appended. If no file policy path is set, it uses `ATLAS_ACCESS_POLICY` as the base instead. Native and Compose installs supply persistent state directories. Direct Node deployments need an absolute policy path and private writable parent directory. Without these, the server controls are read only. Back up this file with the Atlas state directory. Keep it owned by the Atlas service account with mode 0600. Invalid policy files stop startup so Atlas cannot silently drop a configured cap.

See [browser limits and file format constraints](guide.md#preferences-and-limits) for ZIP, TAR, clipboard and VM data discs.

## Storage uploads

Choose a compatible storage location under **Storage**, select or drop one file, review the filename and confirm. Supported destinations include ISO images (`.iso`), container templates (`.tar.gz`, `.tar.xz`, `.tar.zst`) and VM import files (`.ova`, `.raw`, `.qcow2`, `.vmdk`) where supported by Proxmox. The account needs storage visibility and `Datastore.AllocateTemplate`.

The browser sends 4 MiB chunks to Atlas. One transfer can run at a time. Allow room for the full file plus a 256 MiB reserve on the Atlas staging volume and the destination storage. Atlas checks the available space reported for the destination. For `root@pam`, it also checks temporary space on the Proxmox host. For direct Node installations, set `TMPDIR` to a private writable disk directory if the system temporary directory is memory-backed or too small.

Atlas checks for a matching filename before staging and again before sending. Avoid concurrent writes to the same destination from other clients. Cancelled, expired and failed transfers release local staging space. Idle transfers expire after two minutes. Uploads cannot resume after a restart. Check **Task history** for the final result after Proxmox accepts a file.

## Optional VM data discs

Enable both `ENABLE_UPLOAD=1` and `ENABLE_FILE_DISCS=1`. The running VM needs a compatible empty IDE, SATA or SCSI CD/DVD drive and an available storage location supporting ISO files. Use a Proxmox account with permission to read the VM configuration, change CD/DVD media, list storage and upload ISOs. Relevant privileges include `VM.Audit`, `VM.Config.CDROM`, `Datastore.Audit` and `Datastore.AllocateTemplate` on the corresponding resources.

1. Drop the files on the VM console or choose **File explorer**, select a VM and choose **Data disc**. Use unique names ignoring case, with up to 64 characters each. Use Windows-compatible names without emoji or `autorun.inf`.
2. Choose the empty drive and ISO storage, then **Upload & mount**. Check the VM, drive and storage in the confirmation. Atlas builds a non-bootable ISO 9660/Joliet image in the browser. The storage upload cap applies to the complete ISO including overhead. Atlas checks the VM configuration again before attaching the disc and leaves occupied drives alone.
3. Open the **ATLAS_FILES** disc inside the VM and copy out the files. If mounting fails after upload, refresh the drive list. **Retry mount** can reuse the uploaded image while the queue remains unchanged.
4. Finish using the disc before choosing **Eject**. Atlas only offers ejection for matching Atlas transfer media on this VM.

**Ejecting a disc leaves its ISO in storage.** Anyone with access to that image can read the files. When you no longer need it, verify that the VM has released the disc and manually remove the exact `atlas-files-<vmid>-<id>.iso` from Proxmox storage. Check for a retained ISO after an interrupted transfer or failed mount too.

## File access target map

Set `SFTP_TARGETS_FILE=./certs/targets.json` to enable the destinations you choose. This example assumes `PVE_URL=https://node.example.net:8006`, a Proxmox node named `pve` and `PROTECTED_IDS=100,101`. Replace the addresses, IDs and both placeholder fingerprints. Atlas reads the JSON file on startup. Keep it private and readable by the service account. Remove any example entry you do not use.

```json
{
  "105": {
    "host": "files.example.net",
    "port": 22,
    "hostKey": "SHA256:REPLACE_WITH_VERIFIED_MACHINE_FINGERPRINT"
  },
  "node:pve": {
    "host": "node.example.net",
    "port": 22,
    "hostKey": "SHA256:REPLACE_WITH_VERIFIED_NODE_FINGERPRINT",
    "containers": [100, 105, 106],
    "pythonReadOnly": [101]
  }
}
```

Use the public fingerprint for the SSH host key that the server presents. For example, on a trusted local console, run `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` for an Ed25519 host key. Copy just the `SHA256:` field with its 43 unpadded Base64 characters. Verify changed keys independently. Keep passwords and private keys out of the target map. People using the explorer never need to supply SSH keys.

- **Container login** and **VM login** use a numeric machine ID, such as `105`. The running VM or container must accept password-based SFTP from Atlas. The Proxmox user needs `VM.Console`. Choose a machine account with only the necessary file permissions. For direct SFTP alone, omit the node entry and leave `FILE_SESSION_NODE` unset.
- **Host files** and **Host SFTP** use `node:<exact Proxmox node name>`. Atlas requires an eligible PAM account with `Sys.Console` on that node. The host must accept password-based SSH from Atlas. Without automatic host sign-in, the explorer prompts for a host account.
- **Via host** also requires `VM.Console` for the running LXC on that node and a root SSH connection or matching named helper access to the node. For root access to IDs in `containers`, Atlas uses `pct exec` to start `/usr/lib/openssh/sftp-server` inside the container. The container needs no SSH listener. Protected IDs use the server’s read-only mode by default. For a deliberate file-only exception, add a numeric `writableProtected` array to that node in `certs/targets.json`. Each ID must be present in both `PROTECTED_IDS` and that node’s `containers` list. The host bridge must also allow writes to those files. Other protection settings remain unchanged. A file editor with root access can still alter critical system files. If the host disallows root password login, use an eligible named login or direct SFTP with a limited account where appropriate.
- **serviceReadOnly** is an explicit owner-only exception for viewing Atlas itself. For example, `"serviceReadOnly": [119]` requires `119` in `ATLAS_SERVICE_IDS`. Use the actual ID and node, keep this ID out of all other file mappings, and retain protection settings. This access uses the read-only SFTP helper (`sftp-server -R`). It requires host access, `Sys.Console` on the host and `VM.Console` on the LXC. It does not grant a shell or file writes. **Readable files may include credentials and other secrets.**
- **pythonReadOnly** is optional for protected LXCs with `/usr/bin/python3` but no SFTP binary. Only include IDs already in `PROTECTED_IDS`. Keep these IDs out of `containers` and direct SFTP entries. The reader excludes links, nested mounts and system paths such as `/proc`, `/dev` and `/sys`. Each container may appear under only one node.

Each explorer and paired console uses an independent file channel. After ten idle minutes a channel closes. A manual connection needs a new login. SFTP editing requires OpenSSH POSIX rename support. Replacing files can affect hard links or extended metadata.

## Automatic host sign-in

**Primary host.** Set `FILE_SESSION_NODE=pve` to enable the `node:pve` entry above for all eligible PAM users. The entry’s `host` must match the hostname or IP in `PVE_URL` exactly. A DNS alias for the same IP is a different name. Atlas rejects an unmatched or missing entry at startup. This setting accepts one node name.

**Personal connections in 4.9.9 and later.** First [set up each additional node](#additional-nodes-in-the-same-cluster). Open **Preferences → Access & setup → Node sign-in → Set up** beside the node. Enter your host password, select **Connect at Atlas sign-in** and choose **Connect**. If you’re already connected, choose **Connect at Atlas sign-in** on that connection. Each user makes this choice separately. **Turn off** stops future attempts even when the node is offline. Sign out to close current connections.

Choose only trusted hosts that accept the **same Linux PAM username and password** as your Atlas login. After Proxmox verifies your login and any required authenticator code, Atlas checks `Sys.Console` and verifies each pinned SSH host key before sending your login password once to that host. Additional nodes must also be online in the cluster inventory. Atlas never saves the password or forwards it to a VM or container. Refreshing a page or renewing a ticket does not send it again. Each connection is independent. If one fails, use **Cluster → Host access** to reconnect manually.

The native and Compose installers configure `ATLAS_ACCESS_POLICY`. Personal choices are stored beside that file with the suffix `.sign-in` and permissions `0600`. A custom or older installation needs an absolute policy path in a private, persistent directory writable by Atlas. Check the directory and file permissions if the option is missing. Choices are bound to the exact PAM account, API origin, node, address, port and pinned host key. Review host identities before enabling a changed connection.

Proxmox web MFA does not automatically protect SSH. Keep working recovery access and verify key-based administration before restricting host logins. Prefer a named, limited account. If root password SSH is necessary for Atlas, restrict it at the host to the Atlas source address.

**Host files** and **Via host** reuse that connection. After an idle file channel closes, a folder listing or file read can reopen it automatically. Atlas never retries a write automatically. If the host connection itself closes, reconnect under **Cluster → Host access** or sign back in to Atlas. Verify the SSH address, host fingerprint, account policy and container mapping if the problem persists.

## Named Linux accounts and sudo

The default is no named host integration. An ordinary Proxmox account can still use the features its Proxmox rights allow. To enable named host access, start with a local Linux account and a matching enabled Proxmox PAM account. Verify the host fingerprint, enable automatic host sign-in as above, and list the exact account in `ATLAS_SUDO_USERS`, for example `operator@pam`. Recreate the Compose service after changing its environment. The user needs `Sys.Console` on the node and `VM.Console` for container access.

Atlas uses that same Linux username on each connected host. Ordinary host files and checks run under that user. If only Linux login is needed, choose **Linux login** below and omit the helper. For approved container operations Atlas calls a fixed helper with `sudo -n`. A denied operation fails without a password prompt or fallback to another identity.

1. From a trusted checkout with Node.js or the updated Compose image, generate the installer in a private directory. Run `umask 077` then `bash setup-sudo.sh > "$HOME/atlas-sudo-install.py"`. Review the file and transfer it securely to `/root/atlas-sudo-install.py` on the intended Proxmox node.
2. On that node, with sudo and visudo installed, run the preview as root. Replace the example user and IDs with the full desired list for this node.

   ```bash
   /usr/bin/python3 -ISB /root/atlas-sudo-install.py --users operator --write 101 --read-only 102 --service-ids 103
   ```

3. Review the exact access list. Use comma-separated names and IDs. Omit unused flags. Use `--python-read-only` for mapped Python readers. Repeat with `--apply` to replace all prior Atlas helper assignments on this node. All listed helper users share its container list. Writes grant root file access inside those containers. Match these limits to the private target map. The Atlas file policy can narrow them further.
4. As `root@pam`, open **Preferences → Access & setup → Host access → Manage accounts**. Control named sign-ins, sudo and node shells. Set each account to **Off**, **Linux login**, **Sudo** or **Owner** within its configured limit. Changing access ends affected sessions. Check these settings after changing the environment lists, especially when adding users to an existing policy.

**Owner access is equivalent to root on the host when you enable administrator files.** Only for trusted Proxmox administrators, include the account in both `ATLAS_SUDO_USERS` and `ATLAS_OWNERS`, then add its Linux name to `--owners` in the reviewed node installer command. Atlas checks cluster-wide administrator rights for owner features. **Administrator files** explicitly opens unrestricted root SFTP. Host files normally open as the named Linux user. Owner features include administrative reports, file policy and enabled machine operations described for `root@pam` in this guide. Only `root@pam` can change the Atlas host access policy or edit the root account.

Atlas switches only control Atlas. Unix users can call their authorized helper directly outside Atlas. Turning off sudo in Atlas leaves those Unix grants and Proxmox ACLs in place. To revoke them, update the node rules and Proxmox permissions separately. Run the installer with `--remove --apply` to remove all Atlas helper grants on that node. Recheck assignments before reusing a container ID.

## Additional nodes in the same cluster

One Proxmox API endpoint supplies the whole cluster inventory. File access, package checks and SSH-based services need a verified connection to each host. Setup pins a **public host fingerprint** and saves the allowed container IDs. Your PC needs no SSH key. Setup does not save a password, install a login key, create users, enable password SSH or change sudo rules. Use existing authorized PAM accounts and password SSH from Atlas on port 22.

1. On **4.9.3 or later**, open **Preferences → Access & setup → File access → Setup guide** or **Cluster → Host access** as an owner. For a native install, run `bash setup.sh --host-access` as root in the [updated project folder](install.md#native-service-paths) on the Proxmox host running Atlas. Select the Atlas LXC. Choose **1** for the local node to detect its fingerprint and containers automatically, or **2** for another host.
2. Alternatively, as root inside the Atlas LXC run `bash /opt/atlas/current/setup.sh --host-access`. Pick a saved node to refresh its approved containers, change sign-in or review Atlas file access. Paste a fresh summary to see new IDs. An empty response keeps the saved list. For new nodes and additional containers, run the displayed read-only command on the trusted host and paste only the node name, public fingerprint and optional container IDs. Check the LAN address and fingerprint. Do not paste secrets.
3. When offered, choose **A** to include every listed container and connect at sign-in, or **C** to choose individually. Setup controls the primary API host. You can enable [automatic sign-in](#automatic-host-sign-in) for other mapped nodes in Atlas. The Atlas container requires separate consent for owner-only reads, even if you choose all. Confirm its actual CTID if asked. The LXC needs `/usr/lib/openssh/sftp-server` from `openssh-sftp-server`.
4. Review the list. A connected host account may have shell access and permission to edit or delete files. Save open work before confirming. Native setup backs up `/etc/atlas.env` and any existing map under `/opt/atlas`, writes `/opt/atlas/certs/targets.json` and restarts Atlas. This signs users out and disconnects consoles. A failed service health check triggers rollback.
5. Sign in again with the eligible PAM account. Open **Cluster → Host access** and connect to any manual hosts. Verify each connection by opening a folder or running a package check. After moving a guest, review the [target map](#file-access-target-map) and helper permissions on both hosts.

For **standalone LXCs** running directly from `/opt/atlas` on `127.0.0.1:8787`, the same Proxmox host command works after upgrading. The updater installs runtime files only. For setup inside the container, run `bash setup.sh --host-access` from a trusted, updated checkout. This layout uses `/opt/atlas/targets.json` and keeps private backups outside the runtime folder under `/opt`. An existing regular mapping for the Atlas LXC can be converted to owner-only read access during local node setup. Custom units and paths require [manual configuration](#file-access-target-map).

Native helpers require Python 3. The earlier commands `bash setup-files.sh --native` and `bash setup-node.sh --native` still work from a trusted checkout. For **Docker Compose**, use `bash setup-files.sh` for the first host, then `bash setup-node.sh` with Python 3 and flock for each additional host. Compose uses automatic sign-in for the first host. To refresh a saved Compose node, run `bash setup-node.sh` again, press Enter at the address prompt and paste the new summary. Select individual new IDs or type `all` to approve the eligible additions. Review the mapping before restarting.

## Optional VM agent access

Enable the QEMU guest agent in Proxmox and run its service inside the VM. The two file options are independent and disabled by default.

- Set `ENABLE_VM_EXPLORER=1` to enable **Browse VM**. Atlas runs fixed file programs through the agent with the service’s privileges. The agent must allow execution and status queries. Linux requires `/usr/bin/python3`. Windows requires a Windows OS type in Proxmox and `powershell.exe`. The Windows path is unverified on a live Windows VM. It targets local fixed drives such as `/C:/Users`. Test on a disposable VM before editing important data.
- Set `ENABLE_AGENT_FILES=1` to enable **By path**. Supply an existing path such as `/etc/hosts` or `C:\Temp\notes.txt`. Proxmox must allow agent file reads and, for edits, writes. Atlas checks the revision before saving and verifies the result afterward. The agent writes in place.

**Interrupted VM transfers.** When creating a file through **Browse VM**, Atlas stages its contents in the destination directory and checks them before publishing the file. If the VM becomes unreachable or the session expires, a temporary file named `.atlas-<id>.part` can remain. Reconnect and check the destination before retrying. Remove a leftover file only after confirming that it belongs to the interrupted transfer and no active transfer is using it.

## Optional alert delivery

Delivery is off by default. An administrator can set `ATLAS_ALERT_WEBHOOK` in the service environment to a trusted HTTPS endpoint that accepts a JSON `content` field, such as a Discord webhook. Use a direct URL without redirects, embedded credentials or query parameters. Keep webhook URLs private. Native installs with a configured local `/usr/sbin/sendmail` may also set `ATLAS_ALERT_EMAIL` to one plain recipient address. Apply changes during a planned Atlas restart.

Atlas observes online-to-offline transitions and new failed Proxmox tasks when an owner refreshes inventory or tasks. Package failures also come from the running Atlas queue. This is not continuous monitoring. Use native Proxmox notifications for unattended coverage. Only a generic message leaves Atlas. Names and logs stay out of the message. Repeated events of the same type on a node are suppressed for five minutes. Outbound sends are limited to one event every ten seconds. No delivery retries are queued. Recent alerts, delivery status and maintenance pauses live in memory until Atlas restarts.
