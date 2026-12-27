# Atlas for Proxmox VE

Run Atlas alongside Proxmox VE on your own network. Open a container shell beside its files, check a VM’s desktop, or keep a terminal pinned while you review backups. Sign in with your Proxmox account.

**Version 4.7.0** · [Install](#install-on-your-own-network) · [Update](#get-updates) · [Consoles](#work-with-several-consoles) · [Files](#file-explorer) · [Permissions](#file-permissions) · [Configuration](#feature-settings) · [License](#license)

[![Atlas overview showing CPU and memory history, storage, recent tasks and running machines](docs/images/overview.webp)](docs/images/overview.webp)

| [Consoles and files](docs/images/consoles.webp) | [Startup order](docs/images/startup.webp) | [Health and backups](docs/images/health.webp) |
| :--- | :--- | :--- |
| [![A Grafana shell beside its dashboard files](docs/images/consoles.webp)](docs/images/consoles.webp) | [![Pi-hole and TrueNAS start before services that depend on them](docs/images/startup.webp)](docs/images/startup.webp) | [![Jellyfin backup details and coverage across 16 machines](docs/images/health.webp)](docs/images/health.webp) |

*Select a screenshot for the full view. All four show a fictional 16-machine cluster. The sample data stays out of the installed app.*

## Install on your own network

If you already run Proxmox, the simplest place to start is the **Proxmox host shell**. The wizard can create a dedicated unprivileged container or install into one you already have. Atlas runs inside the container. Keep your original Proxmox address available for recovery.

Before you start, have your Proxmox API address, a separate HTTPS hostname for Atlas and access to your reverse proxy. The API address must match the name on the Proxmox certificate. You can use the inventory and consoles without setting up SSH. File access, service checks and administrative actions have separate controls.

### Get Atlas

This repository is private. If you have access, clone it on the machine where you’ll run setup.

```sh
git clone https://github.com/parallastic/atlas-proxmox.git
cd atlas-proxmox
```

There are two other ways to get the source.

- **Read-only clone.** Ask the repository owner for `Atlas-Join.sh`. Review it and run `bash Atlas-Join.sh` in a directory you own. It creates a local GitHub download key. Send the owner only the printed public line to register under **Settings → Deploy keys** with write access off. Keep the private key and passphrase on your machine. The script offers to clone Atlas and start setup.
- **Source ZIP.** Extract the archive and enter its directory. You can install without a GitHub account or key. The first install still needs network access for dependencies. Git-based updates require a clone.

### Run setup

Keep the checkout private. Review the scripts, then run the wizard.

```sh
bash setup.sh
```

| Where you run it | What to choose |
| --- | --- |
| Proxmox host as root | **Create an LXC** for a dedicated container, or **Existing LXC** to select a running container. Verify the hostname and ID before confirming. |
| Inside a supported LXC as root | **Native install** for a systemd service. You can also use an existing Docker installation. |
| Separate Linux machine | **Guided install** for Docker Compose v2. **Prepare only** writes settings without starting Atlas. |

To inspect the environment first, run `bash setup.sh --detect` or `bash setup.sh --preview`. Set `NO_COLOR=1` for a monochrome terminal.

**Creating a container.** Choose an unused ID, hostname, storage pool and Linux bridge with DHCP. You can also specify a VLAN. The defaults are one vCPU, 768 MiB of RAM, an 8 GiB disk and start on boot. The wizard looks for a Debian 13 or 12 standard template for your architecture and offers to download one if needed.

Type `CREATE <id>` to approve the listed download, creation and startup. If you cancel after creation or a later step fails, the container stays in place. Fix the problem, choose **Existing LXC** and confirm with `INSTALL <id>`. Reserve its DHCP address before you configure the proxy.

**Using an existing container.** Use a trusted Debian 12, Debian 13 or Ubuntu 24.04 LXC with systemd and access to package sources. The host wizard copies the release and public cluster CA through `pct exec`. Git credentials, private keys, existing settings and target maps stay on the host. You don’t need Docker nesting, a privileged container or an SSH server in the LXC.

The installer asks before installing missing system tools. It uses Node.js 24 and npm if available. Otherwise it checks the official Node 24 Linux archive against the distribution’s SHA-256 manifest. npm installs locked dependencies with scripts disabled.

**Using Docker Compose.** Install Bash, Docker with Compose v2, curl, flock and OpenSSL. A Git checkout needs Git, and SSH-based downloads also need the OpenSSH client. To inspect the settings first, run `bash setup.sh --prepare`, edit `.env` and start with `docker compose up --build -d`.

### Connect the application

1. **Choose where Atlas listens.** The default port is `8787`. Native installs accept ports 1024 through 65535. Use `127.0.0.1` if the proxy shares Atlas’s host network. A separate container, including a Newt container, normally has its own loopback interface. For a remote proxy, bind to a private IPv4 address, restrict the port to that proxy and protect the connection with an encrypted tunnel.
2. **Set the two addresses.** Enter the HTTPS hostname users will visit, such as `atlas.example.net`, then the Proxmox API address, such as `https://pve.lan:8006`. Atlas must be able to resolve the API address. An optional third address controls where the **Proxmox VE** link opens.
3. **Verify the API certificate.** From the Proxmox host, press Enter to use the supplied public cluster CA or choose `system` for a publicly trusted issuer. For manual setup, supply the public certificate path or run `cat /etc/pve/pve-root-ca.pem` in a trusted host shell. Choose `paste`, include the BEGIN and END lines, then enter `DONE` on its own line. Never copy a private key.
4. **Review features and start Atlas.** Enable only the actions you intend to use. The installer prints the local HTTP target. Create a separate HTTPS route for Atlas and protect the entire hostname, including both WebSocket paths. In Pangolin, create a protected resource, select your site, enter the printed target and restrict access to your administrators. You don’t need a Pangolin API key.
5. **Test from your browser.** Use the new HTTPS address. Sign in with `username@realm`, your Proxmox password and a code if prompted. Compare the inventory with Proxmox and open a console. The local health check confirms Atlas responded. Test the proxy’s access policy separately.

For manual configuration, see [Connect to Proxmox](#connect-to-proxmox) and [Proxy and sessions](#proxy-and-sessions).

### Native service paths

| What you need | Location or command inside the LXC |
| --- | --- |
| Settings | `/etc/atlas.env` |
| Active release | `/opt/atlas/current` |
| Public certificates | `/opt/atlas/certs` |
| Private state | `/var/lib/atlas` |
| Status and recent logs | `systemctl status atlas` and `journalctl -u atlas -n 50` |
| Apply settings | `systemctl restart atlas` |

The file and node setup scripts target Compose. For native file access, follow the [target map instructions](#file-access-target-map), set `SFTP_TARGETS_FILE=./certs/targets.json` in `/etc/atlas.env` and place the map at `/opt/atlas/certs/targets.json`. The service account must be able to read it. Keep secrets out of the map. Generate any optional sudo installer from a trusted checkout with Node 24 or Compose.

## Get updates

Click the version beside the Atlas logo or open **Preferences → Update status**. With release checks enabled, owners see **Update available** at the top of the page when a newer stable release is ready. The notice shows the installed and available versions, the last check and a link to the release notes. The **Updates** page covers [operating system packages](#package-updates) separately.

**Save open files and finish transfers first.** Restarting Atlas signs everyone out and disconnects all consoles. Your VMs and containers continue running.

### Manual checkout updates

Use a trusted checkout on `main`. Get the full 40-character commit ID from a trusted independent source. Replace `FULL_COMMIT_ID` in each command below. The updater stops if the fetched commit differs. It doesn't check signatures or authenticate ZIPs.

Version 4.7.0 is unsigned. See [Signing Atlas releases](docs/signing.md) to sign future tags and ZIPs or verify them before you update.

```sh
bash update.sh --check --expect FULL_COMMIT_ID
```

Review the changes, then follow the steps for your installation.

- **Docker Compose.** Run `bash update.sh --expect FULL_COMMIT_ID` and confirm the update. You can omit `--expect` from `bash update.sh --check` and `bash update.sh` if you trust the current GitHub branch without an independent check.
- **Wizard-managed LXC.** Run `bash update.sh --source-only --expect FULL_COMMIT_ID`. After confirming that the checkout reached the expected commit with `git rev-parse HEAD`, run `bash setup.sh --update-lxc` from that directory on the Proxmox host or inside the LXC. Check the target before confirming. The wizard checks its installation marker, preserves local settings and keeps one previous release. It rolls back if startup fails.
- **ZIP install.** For a wizard-managed LXC, extract the new source into a fresh directory, review it and run `bash setup.sh --update-lxc` there. For Compose, back up your settings before moving to a Git checkout. Keep the original Compose project name and volume.
- **Custom deployment.** Use the original deployment method unless your installation matches the [standalone LXC requirements](#standalone-lxc-updates).

### Optional release notifications

A separate systemd timer checks GitHub about once an hour. Visible owner tabs read the local status every five minutes. Clicking the version reads that file again. These checks don’t install anything, extend your session or type into a terminal. GitHub sees the checker’s network address. Atlas sends no Proxmox credentials, machine names or inventory.

Run setup from a trusted copy of the release **on the machine running Atlas**. You’ll need systemd, Git, Python 3.10 or later, the OpenSSH client and util-linux. Keep the original Git checkout and its credentials for installing updates.

1. For a wizard-managed installation, run `sudo bash setup-release.sh --native` inside the LXC. For Compose, run `sudo bash setup-release.sh --compose` on the Docker host. Recreate older Compose installations using the current `compose.yaml` so the status directory is mounted read-only.
2. Give the repository owner only the printed public key. Add it under **Settings → Deploy keys** with write access off. This key is separate from the one used for your checkout. Anyone with the private key can read the repository history. Revoke it in GitHub when retiring an installation.
3. Run `sudo systemctl start atlas-release.service`. Check the schedule with `systemctl list-timers atlas-release.timer` and view logs with `journalctl -u atlas-release.service`. Atlas reads `/var/cache/atlas-release/status.json`. The SSH key stays outside the web service and Docker mounts.
4. When an update appears, review the release notes, verify the commit and run the command from the notice in a privileged terminal in your trusted checkout.

The checker compares stable `vMAJOR.MINOR.PATCH` tags numerically. It supports annotated tags and ignores prerelease names and build suffixes. The highest stable tag must point to the same commit as `main`. If GitHub access fails, the references disagree or the result is older than three hours, Atlas withholds the update command.

To turn off checks, run `sudo systemctl disable --now atlas-release.timer`. Wait for any running check to finish before removing the cached status file.

### Standalone LXC updates

This option applies to a root-managed service running directly from `/opt/atlas` on loopback port 8787. It requires systemd, the distribution’s Node.js 24 and `mv --exchange`. Use `--native` for wizard-managed installations that run from `/opt/atlas/current`.

Inside the standalone LXC, run `bash setup-release.sh --lxc NODE ID` as root using its actual Proxmox node name and container number. Register the public key and start the checker as described above. If you omit both arguments, the notice provides a command to run inside the container. After migrating the LXC, rerun setup with the new node name.

**Copy & open Host Shell** copies a command for the displayed commit and opens a fresh shell on the selected node. Check the target and commit, paste as root or an authorized sudo user, then type the exact version confirmation. Atlas ownership alone doesn’t grant root on the host.

The helper checks the tag and fetched commit again before installing runtime files. It preserves `ca.pem`, `targets.json`, the service environment and external state. Keep any other customizations outside the runtime directory. A failed startup check restores the old runtime and restarts Atlas. Find the rollback copy under `/opt/.atlas-rollback` and the result in `journalctl -u atlas-upgrade`. The update helper is installed separately. Review and reinstall it through `setup-release.sh` when it changes.

## Privacy and access

**Protect the machine running Atlas.** On new installs started from the Proxmox host, the wizard sets `ATLAS_SERVICE_IDS` to the chosen LXC. For existing or manually installed copies, set it to the comma-separated IDs of your Atlas containers in `/etc/atlas.env` (native) or `.env` (Compose), then restart or recreate the service. Atlas limits direct controls like consoles, host-bridge file access, power and recovery on those IDs to owners. Inventory and metrics still follow Proxmox permissions. For delegated host access also pass the same list with `--service-ids` when regenerating the Unix helper. Review native PVE roles, file ownership, SSH and sudo separately. An owner with host administrator files has root-equivalent access.

**Sign-ins.** HTTPS deployments send a one-year HSTS policy for the Atlas hostname only. A local reverse proxy can set its own policy for responses it generates. The default login budget uses the direct peer. For a native loopback-only listener with a trusted proxy on the same host that appends the actual client address to X-Forwarded-For, set `ATLAS_LOCAL_PROXY=1`. Only the last hop from a loopback peer is then used. Leave it off for other topologies. The limiter accepts up to six requests per source/account, eight per account, 40 per source and 120 overall per minute. Rejected requests do not consume further slots. Shared addresses and distributed attempts can still delay logins.

**Local security log.** For native installs use `journalctl -u atlas -o cat | grep '"source":"atlas-audit"'`. Compose users can filter `docker compose logs atlas` the same way. Records include sign-in results, claimed or authenticated accounts, selected administration actions and file mutations, with target IDs when available. Accepted jobs may still fail. Check task history for their outcome. These events exclude passwords, tickets, file paths and contents, shell input and raw error strings. Restrict journal access and configure retention or forwarding on your system if required.

Atlas processes sign-in credentials and holds the Proxmox ticket in memory. Your TLS-terminating proxy can see requests, including logins. Use a trusted proxy and keep HTTPS enabled even on a private network or VPN. Atlas has no built-in analytics or remote support connection.

The proxy-to-Atlas HTTP hop is unencrypted. Keep it on the same trusted host where possible. A published LAN port can be reached directly by other devices unless filtered. Restrict it to the proxy with Docker-aware network rules and test from a second device. Never forward that port on your router. Consult the [Docker port publishing guidance](https://docs.docker.com/engine/network/port-publishing/) before exposing a port.

The installer leaves host SSH integration off. Optional write features start off unless explicitly selected. Console access still permits actions allowed by Proxmox and the signed-in shell. Use a dedicated, least-privilege account and MFA where supported. Start without host access. If the host already accepts the intended Linux account over password SSH and you accept that privilege, run `bash setup-files.sh` for host and selected LXC file access. It prints a read-only command to collect the node name, public SSH fingerprint and container IDs locally. You can remove IDs before confirming. VM browsing needs the QEMU guest agent and separate settings described below.

New Compose installations use `PERSIST_WORKSPACE=0`. Paths, visit counts, pinned machine IDs and saved layouts stay in memory for the tab. Display preferences can still persist. Use `1` to remember shortcuts and layouts in a personal browser. Changing this flag does not erase older browser storage. Clear the site's data in the browser to remove old values. Keep local credentials, certificates, private inventory and live backups out of Git and any ZIP you share. Send only the original distribution or a clean export from Git.

## File permissions

Sign in as `root@pam` and open **Preferences → File permissions → Manage access**. Search for a mapped LXC and choose **Read only**, **Read/write** or **Default**. Confirm the named machine. Changes apply immediately to **Via host** across Atlas sign-ins. Other tabs may need to reconnect. Finish active transfers first. **Default** restores the local target configuration, including any deliberate file-only exceptions. Review permissions before reusing a container ID on the same node.

This setting only limits the Atlas host bridge into a container. It leaves power protection, Proxmox permissions, direct logins, VM access, host files and terminal commands alone. The underlying filesystem must allow writes. Python-only readers stay read-only. Use a limited login for anyone you do not fully trust with root file access.

Compose keeps overrides in its local volume. Keep that volume when updating. For direct Node installs, set `ATLAS_FILE_POLICY` to a separate absolute JSON path inside a private, persistent directory writable by one Atlas instance. This menu appears with a configured policy path and at least one mapped container. The file is created on the first change. Back it up privately with your local settings.

## Find your way around

Press **Ctrl+K** or **⌘K** to find a page, node or machine. Use **Back** and **Forward** to revisit pages, nodes, machine details and open consoles in this tab. The header arrows follow folder history first while the explorer is open. Navigation never replays a command or reopens a closed console.

| Page | Where to start |
| --- | --- |
| **Overview** | Select CPU, memory, root disk or running machines for details. |
| **Containers & VMs** | Pin machines you use often. Compare CPU, memory and LXC root disk readings, or open a machine’s charts. CPU trends need two inventory samples. A blank or dash means no reading is available. |
| **Startup**, **Health & backups**, **Error logs** | Select a node and open an [on-demand report](#check-the-node-and-its-machines). |
| **Storage** | Find a drive, inspect its volumes or upload installation media and templates. |
| **Task history** | Search by operation, user, machine or ID. Select a job to read its Proxmox output. Refresh to follow a running job. |
| **Users** | Review groups and permissions. With user administration enabled, owners can create Proxmox users, manage PVE passwords and register existing PAM identities. Set Linux passwords on the host. Profile editing requires `User.Modify` on `/access/groups`. |
| **Preferences** | Customize **Sidebar pages**, change the one-hour idle timeout or choose **Live · 1 second** for visible metrics. Proxmox may return the same reading several times. Folder scans and package checks run on request. |

**Users → Switch account** ends the current session across tabs and disconnects active consoles. Save your edits first.

Right-click a machine, node, console, file, storage entry, task or user to see the actions available to your account. On a focused control, press **Shift+F10**, use the arrow keys to move and press **Enter** to choose or **Esc** to close.

### Work with several consoles

Choose **Consoles → Add console** and select a running container, VM or **Host Shell**. You can also right-click an online node and select **Host Shell**. Check the node name before typing. Host Shell uses the Proxmox terminal and requires `Sys.Console`. It works without SSH file access. Named users may see the node’s Linux login prompt.

Each pane’s title bar shows CPU and RAM. Hover over the title for the ID, node and console mode. All visible consoles share one metrics request every five seconds, or every second in Live mode. The blue border marks the active pane. By default, the keyboard follows the pointer. Turn off **Keyboard follows pointer** in **Console settings** for click-to-focus. On a touchscreen, tap inside the console.

#### Open another terminal

Use **Add terminal** on the title bar. Each terminal has its own input and scrollback. **Open consoles** groups sessions by machine. Close the main shell and a remaining shell takes its place. Use **+** to add a console or **×** to close its connection. The sidebar remembers which lists you expanded.

- **Host.** Each new shell connects to the same node with your existing permissions.
- **LXC.** The first terminal uses Proxmox. Extra terminals on protected containers or installations without host shells use Proxmox too. Availability depends on the console mode and free TTYs. In single-console mode, two windows may share a shell.
- **LXC with independent root shells enabled.** Extra owner sessions on a mapped, writable, unprotected container use a separate PTY and `pct enter` as container root. You need a connected host, a running container, `Sys.Console` and `VM.Console`. Named owners must update the host helper with the same approved access lists.
- **VM.** A VM has one graphical desktop. Its button opens the console picker. Right-click the title bar for Atlas actions. Right-click inside the display to interact with the remote desktop.

#### Arrange the workspace

The grid has **12 slots**. Each console uses one, and an attached **Files** or **Errors** pane uses another. On a wide screen, two panes sit side by side and four form a 2 × 2 grid. A paired console fills one row. Scroll for more rows. Narrow screens stack panes vertically.

- **Swap two groups.** Drag a title bar or its dotted grip onto the other pane. Files and Errors move with their console. Other groups keep their order. Press **Esc** to cancel. With the grip focused, the arrow keys swap adjacent groups. **Home** and **End** swap with the first or last group.
- **Pin a pane.** Use the pin on a title bar or beside a shell in **Open consoles**. Choose a side and open another page. A terminal pin keeps just that terminal in view. Choose **Pin console + files** for the pair or **Stack below** to add a second item. You can pin the main File explorer, Files and Errors separately. At two panes, choose which one to replace. Unpinning leaves the session open.
- **Resize or swap pinned panes.** Drag a divider or use its arrow keys. Double-click to reset. Drag one title bar onto the other or use the swap button. On small screens, pinned panes sit above the report. The Consoles page keeps its grid. Expanding an explorer temporarily hides its pinned copy.
- **Focus.** Use **Full grid** to fill the page, then move to the top center and select **Exit grid**. A focused console receives **Esc** directly. Outside the console, **Esc** exits the grid. Use a pane’s focus control to see one machine and **All consoles** to return.
- **Save layout.** Atlas remembers machine IDs, order, side panels and pins. **Restore layout** starts fresh connections from an empty workspace. Saved Proxmox logins keep using Proxmox. Atlas excludes passwords and screen contents. With workspace persistence off, saved layouts last until sign-out or reload.

Switching pages keeps your connections open. A refresh closes panes for machines that stopped, moved to another node or became unavailable.

#### Clipboard and keyboard

Right-click terminal text for **Copy**, **Paste**, **Find** and pane controls. In Firefox, use **Shift+right-click** for the browser menu.

| Action | LXC text terminal | VM or graphical LXC console |
| --- | --- | --- |
| Read text | xterm.js fits the pane. Set the text size from 11 to 24 px. Search up to 8,000 lines of scrollback with **Ctrl+Shift+F** or **⌘F**. | noVNC streams the remote display. Choose **View at original size** to scroll a larger desktop at native resolution. |
| Copy | Drag to select text, then use **Copy**, **Ctrl+C** or **⌘C**. With no selection, **Ctrl+C** keeps its normal interrupt behavior. | **Copy** uses the last text received through VNC clipboard sharing. Availability depends on the VM and its configuration. |
| Paste | **Ctrl+V**, **⌘V** and **Paste** send text directly, including tabs and line breaks. Review the clipboard first. A trailing newline can execute a command immediately. | Use **Paste → Send clipboard**, then paste inside the VM or container. If sharing is unavailable, focus the destination field and use **Type text** for one line of up to 512 printable US keyboard characters. |

**Shell shortcuts.** In a text console, **Tab** requests completion from the shell. Try `ls ` with a trailing space, then press **Tab** twice to see matching filenames in Bash. **Ctrl+R** searches history. **Ctrl+Z** normally suspends the foreground job. Enter `fg` to resume it or `bg` to continue it in the background. Shell settings, the active application and browser shortcuts can change which keys are available.

Atlas accepts up to 32 KiB of plain text per paste and rejects most control characters. The text terminal uses bracketed paste when the receiving program requests it. If the browser blocks clipboard access, use **Paste** and paste into the dialog manually. Keep the destination pane in focus while granting clipboard access.

Terminal keystrokes go straight to the existing WebSocket. A large paste streams in 16 KiB writes. If terminal output gets ahead of the browser, Atlas pauses reading it at 512 KiB of outstanding output and resumes when the queue drains to 256 KiB. Keyboard input stays available, including Ctrl+C. Closing a pane releases its connection.

The graphical **Adaptive** profile uses browser connection information when available. Try **Sharper text**, **Low latency** or **Low bandwidth** for a specific connection. An LXC starts in text mode. Its settings also offer a graphical console if the Proxmox terminal service is unavailable. Switching modes reconnects the pane.

### File explorer

Open **File explorer** from the sidebar and choose the host, a container or a VM. You can also choose **Files** from a machine’s details. If the machine is stopped, open its details and start it before browsing.

To work alongside a console, select its folder icon or drop files onto the console. The explorer opens to the right of its own console, or below it on a phone. Each pair has an independent target, folder history, selection and editor. Switch to **Errors** to check that console’s machine immediately. Switch back to **Files** to resume your draft and folder. Drag the divider or focus it and use **←** and **→**. Atlas remembers the width in this browser. Double-click the divider to reset it.

The console pane and the sidebar’s **File explorer** have separate connections and folder histories. **Expand** gives the console’s file pane the full page. Select **Consoles** to return to the grid. Selecting **File explorer** from the sidebar brings back your independent browsing session.

Each console starts with its own machine selected. If you change the target in the pane, Atlas remembers that choice for the console during this session. Dropping files directly on a console targets that console’s machine. Check the name and folder before sending. The **×** frees the side slot. Finish edits or queued uploads first. Closed explorers can be reclaimed as new ones open. Use the copy bar to clear the shared clipboard.

| Connection | What to sign in with | What you can do |
| --- | --- | --- |
| **Host files** | Your eligible PAM session on the configured host | Browse the Proxmox server itself without another prompt. Changes affect the host. |
| **Via host** | The same Atlas session, or a separate host root login when automatic access is off | Browse a mapped LXC through the host. Protected containers default to read-only. Check **Preferences → File permissions** for overrides. |
| **Container login** or **VM login** | A username and password inside that machine | Work with files permitted for that account. Available for machines with a direct SFTP mapping. |
| **Host SFTP** | A separate host username and password after signing in as `root@pam` | Browse the host when automatic sign-in is off. |
| **Browse VM** | `root@pam` with a running QEMU agent | Browse local drives. Read, create or copy files up to 1 MiB each. Edit existing files up to 32 KiB. |
| **By path** | A Proxmox account with the required QEMU agent permissions | Open, edit or replace one existing VM file up to 40 KiB, subject to the encoded request limit. |
| **Data disc** | A Proxmox account with storage and CD/DVD permissions | Send up to 64 files totaling 512 MiB to a VM with an empty optical drive. No VM login is needed to mount the disc. |

Atlas prefers **Via host** on a mapped LXC when automatic sign-in is configured. If that connection fails, choose **Retry** or **Container login** when offered. VMs use their own login, QEMU agent or data disc. Atlas never sends your Proxmox password to a VM or container.

Available connections depend on your administrator’s settings. SFTP and normal Via host connections use a paged viewer above 1 MiB. Jump to a byte offset or the tail of a log. Read 256 KiB at a time or download a single file as a stream. Editing stays limited to 1 MiB to avoid partial writes. Chunked uploads honor `UPLOAD_MAX_BYTES` (4 GiB by default). ZIP downloads and clipboard copies have an 8 MiB per-file cap. The optional Python reader for protected containers only reads files up to 32 KiB. Browsers list up to 4,096 entries per directory.

- **Browse** by clicking a folder name. Use the path segments, folder arrows, **Home** or **File system** to navigate. Over the explorer, use your mouse’s side buttons or **Alt+←** and **Alt+→** for folder history. Back also returns from an editor or rename form. Click the current folder or the blank part of the path bar to select the full path. Copy with **Ctrl+C** or **⌘C**, type a new path and press **Enter**, or press **Esc** to cancel. The copy icon copies the folder path directly. In a Windows VM, open a drive first. Use **Search this folder** to filter names, click column headings to sort, or switch to icon view.
- **Frequent folders** and **Recent folders** are shortcuts for the current account, machine, connection method and file login. With persistent workspace storage enabled, Atlas saves up to 24 paths and visit counts locally. The paths can remain after sign-out. Use **Clear history** on that connection to remove the saved shortcuts. Avoid shared browser profiles for private paths.
- **Upload** by opening the destination folder and dropping files into the list or choosing **Upload**. Check the machine and path, then choose **Upload here**. A queue holds up to 64 individual files. Existing names block uploads. **Stop after file** finishes the current file and leaves the rest queued. Check the destination before retrying a failed transfer. Reloading or signing out clears the queue.
- **Download** a single file using its arrow, or tick several files and choose **Download ZIP**. Select up to 64 files and 128 MiB total. The connection’s per-file limit still applies.
- **Delete** permanently removes regular files on writable connections. Choose the bin icon or right-click a file. For a batch, select up to 64 files and choose **Delete**. Check the machine and full paths before confirming. Folders, special entries, read-only targets and the limited **By path** method are excluded. The batch stops if any removal cannot be confirmed. Previous removals stay in effect. There is no trash or undo. Avoid deleting while another process is changing those paths.
- **Move or copy** by ticking items and choosing **Cut** or **Copy**. Navigate to another folder on the same machine, choose **Paste** and confirm. The list supports **Ctrl+X**, **Ctrl+C** and **Ctrl+V** or their **⌘** equivalents. Drag an item onto a folder or the parent arrow to move it. Choose **Rename or move** and change the final name to rename it. Existing destinations are preserved. Moves across filesystems may fail.
- **Paste files** from your computer by pressing **Ctrl+V** or **⌘V** with the file list focused. If Atlas already has copied items, choose **Paste files** first and paste into the highlighted area. This also works for screenshots in supported browsers. If your browser supplies only text, use **Upload** or drop the files instead.
- **Edit** a UTF-8 text file or choose **New file**. The editor shows line numbers, cursor position, line endings and unsaved changes. Press **Ctrl+F** or **⌘F** to find text, **Enter** or **Shift+Enter** to move between matches and **Esc** to close search. **Ctrl+S** or **⌘S** asks you to confirm the save. **Download** keeps a local copy of your current draft. Keep backups of important files and avoid editing the same file in another application.
- **Disconnect** to return to the machine picker. Save unfinished edits before switching machines. Disconnecting the file browser leaves the Atlas session open. Sign out of Atlas to end automatic host access.

#### Copy files between machines

1. Tick individual files and choose **Copy across machines**, or right-click a file and choose **Copy to another machine**. Atlas reads the files one at a time into this tab’s memory. A selection can contain up to 64 files totaling 64 MiB. Each connection’s per-file limit still applies.
2. Select **Choose machine** or open the other file explorer pane. Sign in to the destination if prompted and browse to a writable folder. The file clipboard is shared across open explorers, including connections with different machine logins within your Atlas session.
3. Select **Paste here** or press **Ctrl+V** or **⌘V**. Check the source, destination, accounts and filenames before confirming. Atlas creates new files and leaves originals in place. Resolve duplicate names before pasting. If a transfer stops, review the remaining files before retrying.

Within one pane, regular **Copy** also works across machines when you switch machines with the dropdown. **Cut** stays on the original machine. Folder moves work within a machine. Cross-machine copies require individual files. A read-only connection can be a source. **By path** cannot be a destination. For a larger VM upload, choose **Data disc** and **Queue for data disc**, then follow the [disc instructions](#optional-vm-data-discs).

Clear copied files with the **×** on the copy bar. Disconnecting, reloading or signing out also clears the file clipboard. File contents are never saved in folder history.

### Machine settings and power

Open a machine and choose **Edit settings** as `root@pam` when enabled. Change the name or hostname, tags, description, CPU, memory and startup behavior. Containers also support swap and CPU limits. VMs support sockets and memory ballooning. Network and disk entries are summaries. Use Proxmox for devices, advanced settings and templates.

Choose **Review changes** to check the old and new values, then **Save changes**. If Proxmox reports a newer configuration, reopen the settings and review it before trying again. Saving does not restart a machine. Some configuration changes require a full stop and start to take effect.

- **Start**, **Restart** and **Shut down** act on an individual machine after confirmation. Check **Task history** for the result.
- **Hard reset** requires `root@pam` and a running VM. It interrupts the VM immediately and can lose unsaved data. Use a normal restart when possible.
- **Restart node** affects the whole physical host, including its containers, VMs and possibly Atlas itself. Check running workloads, backups and your recovery route first. Right-click the node, choose **Restart node** and type `RESTART <node>` using the actual node name, such as `RESTART pve`. If the connection drops, check the host’s state before retrying.

### Network, firewall and node services

**Network** shows links, addresses, DNS, active bridges and pending changes. Select a machine for its NICs. With changes enabled, edit the bridge, VLAN tag or firewall flag on an adapter. A new isolated bridge is staged without an uplink. Review pending node changes and apply them in Proxmox.

**Firewall** switches between datacenter, node and individual machines. Rules start disabled at the top. Open Details to move or remove a rule. Check the order, effective policy, adapter flags and access path before enabling it. Unset values show as Default. Edits to advanced rule types and global enable switches stay in Proxmox. Node and machine firewall logs are available on demand.

**Node services** includes logs and a restricted set of restart or start actions. Critical management and cluster services remain log-only. Changes in these three views require a fresh review and typed confirmation.

Use Proxmox for advanced routing, activating host network changes, high availability and replication.

### Check the node and its machines

These reports are available to `root@pam`. Open them when you need a fresh snapshot. They run on demand.

| Page | What to check |
| --- | --- |
| **Startup** | Review the boot order, startup delay and shutdown timeout for both VMs and containers. With editing enabled, drag or use the arrows to change priority. Adjust automatic start and delays inline, then review before saving. Changes are submitted in order. If one fails, check the applied changes before retrying. |
| **Health & backups** | Check available space on the host root filesystem, the latest visible backup by machine ID, the stores Atlas checked and scheduled backup jobs. A partial result means a store or some records could not be read. An empty result only covers the stores checked. Test restores separately. |
| **Error logs** | Inspect up to 200 recent warnings and errors from the host journal and up to 100 Proxmox tasks with errors or warnings. Expand a task and choose **View task output**. Some sources may be unavailable on your node. |

**Health & backups** opens in **Inspector**. Select a machine to see available backups, checked stores and actions. **Compact** fits up to three columns on wide screens. Choose **Table** to compare rows. Atlas remembers your view.

In **Health & backups → VM access**, check QEMU agent support, VNC clipboard sharing and available file access methods. A configured agent or login can still be offline. Open a running machine’s details and choose **IP addresses**, then select an address to copy it. A VM needs a running QEMU guest agent to report its addresses.

Select the **triangle** on a console or choose **Error logs** from a machine’s details to focus on that machine. VMs show Proxmox task history only. A running, mapped LXC with automatic host access and `journalctl` can also show up to 120 recent container journal warnings and errors. Use the source, severity and time filters or search for a service name. Repeated entries are grouped.

The **Host and tasks** view also lists up to 100 recent Atlas API failure records across the installation. Atlas keeps the operation name, HTTP status, time and repeat count in memory until restart. This list excludes request contents. Journal entries and Proxmox task output come from separate sources and can contain sensitive information. Review them before sharing.

### Package updates

Open **Updates** as `root@pam` and select **Check now** for one machine or **Check all** to check the host and running LXCs in sequence. The check requires automatic host access and uses the mapped container list. It stops scheduling more work when you leave the page. Results stay in memory for this tab until sign-out or reload.

Atlas uses local APT indexes and `dpkg-query` on Debian or Ubuntu machines with `python3-apt`. It checks installed versions and architecture against the package cache. **Installed** shows the full dpkg inventory with versions and architecture in a scrollable, searchable list. Reports exceeding the transport limit fail visibly. **Needs verification** explains missing or old metadata, missing tools and version mismatches. When available it names up to 100 affected packages and counts any others. **Available** lists up to 200 newer candidates with security origin and held status where reported. An available candidate may still be held back by dependencies or policy. **Update history** shows up to 50 recent upgrades from the last 512 KiB of the current dpkg log in the machine’s local time.

A local index can lag the repository. Atlas estimates its age from the APT lists directory. A missing index, an index older than 48 hours, a check over a day old or an inconsistent version reading is flagged for verification. Refresh package lists separately when needed. Atlas does not download or install packages during a check. VM operating systems, Docker images and applications installed outside APT are outside this report.

### Container services and startup

As `root@pam`, open **Services** or right-click a running container and choose **Services**. Expand a row to inspect running systemd services. Search by container name, ID, service or description. Filter by running state, startup behavior or unavailable results. **Refresh** requests a new snapshot. The list is read-only and queried on demand.

The startup columns show which containers start at host boot, their order, startup delay and shutdown timeout. Lower orders start first, followed by unordered containers. Shutdown proceeds in reverse. With machine editing enabled, use **Edit settings** to change startup behavior. Startup information comes from Proxmox, including for stopped containers.

Running services require [automatic host sign-in](#automatic-host-sign-in), a running LXC in the node’s target map, `Sys.Console` on the node and `VM.Console` on the container. Atlas uses `lxc-attach` on the host to run a fixed `systemctl list-units` query inside the container. It returns up to 1,024 running systemd service units per container. Containers without systemd, JSON output support or a working host connection may show **Unsupported** or **Unavailable**. This view excludes VM services, timers and inactive units.

### Read storage usage

In **Storage**, `root@pam` can inspect physical drives, health, partitions, mounted filesystems and LVM thin pools where the host reports them. Choose a storage name to open its files. Select a drive’s machine count to inspect the containers and VMs using that drive. Choose **All drives** to clear the filter. Expand **Containers & VMs** to search by name, ID or storage and sort by mapped or allocated space.

**Allocated** is the configured virtual disk size. **Mapped** estimates blocks mapped in thin storage. Deleted files can leave blocks mapped. Clones and snapshots can share blocks. The usage bar for a running container shows its root filesystem reading from Proxmox. Reserved space means this percentage can differ from the one reported by df. A VM or a second disk may have no filesystem reading. Physical usage includes only measured filesystems and thin pool data. Shared filesystems count once, and some layouts cannot be attributed to one drive. Atlas supplements Proxmox data with read-only `lsblk` and `lvs` queries on the automatic host connection. A missing connection or incomplete host data can leave a partial report. A dash means unknown and **≥** indicates a lower bound.

Choose **Host folders**, **Top folders** beside a running LXC or **Folder sizes** in its details to find large items. Each request runs a low-priority, time-limited `du` scan on one filesystem via the automatic host connection. Atlas shows up to 60 large items. Select a folder to measure it, or a file to copy its path. A partial scan can miss items. Entries appear as they are measured. Atlas reuses recent results for the same connection. **Refresh** measures the current folder again. Atlas runs no background scans.

### Grow storage

Right-click a storage name on a physical drive or a storage card. Choose **Capacity** to review the backing volume. Growth requires a connected host and a supported active local directory backed by a mounted ext4 filesystem on a linear LVM volume. Growth can affect every path on that filesystem, including the host root. Atlas reserves at least 8 GiB of free volume group space.

For a machine, right-click and choose **Grow disk**. Check the disk, storage, increase and resulting size. The storage must have enough free space to leave an 8 GiB reserve. The OS inside a VM may still need partition or filesystem expansion. These operations require typed confirmation, cannot shrink a disk and are not reversible in Atlas. Make a verified backup first. If interrupted, verify the actual sizes before retrying.

### Snapshots and backups

Right-click an eligible machine and choose **Take snapshot**, **Back up** or **Snapshots & restore**. Choose an active backup destination on this node. Atlas requests a snapshot-mode backup without pruning. Check available space and task results. A snapshot can share storage with the original, so keep independent backups.

**Restoring a snapshot can stop the machine and permanently discard newer disk and configuration changes.** Review the selected snapshot and external mounts. A snapshot with saved memory can resume a VM. By default, take a safety snapshot and wait for it to complete before confirming the restore. Some storage backends cannot roll back past a newer snapshot. Do not remove recovery points just to proceed. Atlas also allows explicitly skipping the safety snapshot. Read the warning and type the requested phrase only after checking your backup and the exact machine.

## Run the dashboard

If you used the wizard, your service is already configured. For a manual install, [configure the Proxmox connection](#connect-to-proxmox) and run the commands below from the directory containing `server.mjs`.

### Docker Compose

```sh
mkdir -p certs
docker compose up --build -d
```

Without a custom binding, Compose publishes port 8787 on the host’s loopback interface. Atlas runs as the unprivileged `node` user with a read-only root filesystem. A named volume provides private temporary upload space under `/var/lib/atlas/uploads`. The `certs/` directory is mounted read-only.

### Local tests

Run `node --test test/*.mjs` from an installed source checkout on Linux with Node.js 24, Python 3, OpenSSL, Git and OpenSSH client tools. The SSH fixtures create disposable host keys with `ssh-keygen`. They run on loopback without using your SSH account. Run `python3 test/release-helper.py` separately to test release checks, staging and rollback with local fixtures.

### Node.js 24 on Linux

```sh
npm ci --omit=optional --ignore-scripts
node --env-file=.env server.mjs
```

The lockfile pins noVNC, xterm.js with its fit and search add-ons, JetBrains Mono, ssh2 and ws. Atlas serves the console modules, styles and fonts locally. The server defaults to `127.0.0.1:8787`. Stop it with Ctrl+C.

## Connect to Proxmox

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

### Proxy and sessions

- Preserve the browser's `Origin` and `X-Atlas-Account` headers, cookies and query strings. Forward long-lived WebSocket upgrades for both `/api/terminal/ws` (xterm.js) and `/api/console/ws` (noVNC). Allow the authenticated `/terminal/` and `/novnc/` assets through the same proxy. Disable caching and avoid logging request bodies, cookies and query strings. Allow request bodies up to 12 MiB for file transfers and timeouts of at least 105 seconds for slow chunk transfers.
- Atlas checks permissions using the signed-in account's Proxmox ticket. The server keeps session state in memory. Use one instance. Pending TOTP prompts last two minutes. Restarting Atlas signs everyone out. The native Proxmox UI has its own sign-in session. Use it for WebAuthn or OpenID Connect.
- Interactive consoles can send keystrokes to a machine. Leave them off for monitoring-only deployments. Host the gateway only on a machine you trust with credentials and file data.

### Idle sign-out

**Preferences → Sign out when idle** defaults to **1 hour**. Choose 5, 10, 15, 30 or 45 minutes, 1 hour, 90 minutes, 2, 4, 8, 12 or 24 hours, or **Never**. This preference is saved for the signed-in account in that browser. Tabs sharing a session share its deadline. Mouse, keyboard, touch, scrolling and paste activity count. Metrics refreshes and incoming console output do not. Save work before leaving. Expiry ends access to the session and closes its console and file connections.

Atlas renews the Proxmox ticket using the existing ticket while the session remains valid. **Never** turns off the idle deadline. All sessions end at most 24 hours after sign-in. Activity and ticket renewal cannot extend that deadline. A failed renewal, session revocation, restart or separate proxy sign-in policy can still require a new login. Closing the browser may leave a **Never** session and its host connection running on the server. Sign out explicitly. Anyone with access to an unlocked browser can use the session. Keep a finite timeout on shared devices.

## Feature settings

Use `1` to enable a switch or `0` to disable it. The signed-in account also needs the relevant permissions in Proxmox.

| Setting | Default | Scope |
| --- | --- | --- |
| `ATLAS_SERVICE_IDS` | Empty unless the host wizard sets it | Comma-separated IDs of containers that run Atlas. Restricts their direct controls to owners. See [Privacy and access](#privacy-and-access). |
| `ATLAS_LOCAL_PROXY` | 0 | Trust the last forwarded address only for a trusted proxy on the same loopback interface. Keep disabled for remote proxies. |
| `PERSIST_WORKSPACE` | 0 in Compose | Remember paths, pins and saved layouts in this browser. A direct Node process defaults to persistence when the setting is absent. |
| `ATLAS_RELEASE_FILE` | `/var/cache/atlas-release/status.json` | For a manually managed process, set an absolute path to the local release report or use `off` to disable reading it. The timer runs separately. |
| `ENABLE_NODE_SHELL` | 1 | Show native Host Shell for nodes. Requires `ENABLE_CONSOLE=1` and `Sys.Console` on the node. |
| `ATLAS_SUDO_USERS` | Unset | Comma-separated local PAM names eligible for named access, such as `operator@pam`. |
| `ATLAS_OWNERS` | Unset | Subset of those names eligible for owner features. Reserve for fully trusted administrators. |
| `ATLAS_ACCESS_POLICY` | Unset | Absolute file path for switches. Compose sets `/var/lib/atlas/uploads/host-access.json`. For a manual install use a private, writable state directory. |
| `ENABLE_CONSOLE` | 1 | Machine consoles require `VM.Console`. The workspace holds 12 panes. Each relay separately permits up to 12 open or reserved connections per username. |
| `ENABLE_POWER` | 0 | Start, graceful shutdown and restart for containers and VMs. Allows `root@pam` to hard reset a running VM. |
| `ENABLE_NODE_RESTART` | 0 | Restart a Proxmox node. Requires `ENABLE_POWER=1`, `root@pam` and typed confirmation. |
| `ENABLE_MACHINE_SETTINGS` | 0 | Allow `root@pam` to review and edit supported machine settings. Includes descriptions independently of the notes switch. |
| `ENABLE_SNAPSHOT` | 0 | Create snapshots where supported. Delete snapshots in Proxmox. |
| `ENABLE_BACKUP` | 0 | Allow `root@pam` to run a backup to an active backup store. |
| `ENABLE_ROLLBACK` | 0 | Enable snapshot restore for `root@pam`. Requires both `ENABLE_SNAPSHOT=1` and `ENABLE_POWER=1`. |
| `ENABLE_STORAGE_GROW` | 0 | Allow `root@pam` to grow supported volumes and eligible machine disks. Machine disks also require `ENABLE_MACHINE_SETTINGS=1`. |
| `ENABLE_NOTES` | 0 | Enable description editing in **Snapshots & notes**, up to 8,000 characters. |
| `ENABLE_USER_ADMIN` | 0 | Enable owner user creation and PVE password management. PVE users can also change their own password. |
| `ENABLE_NETWORK_ADMIN` | 0 | Stage bridges and edit NICs. Editing NICs also requires machine settings. |
| `ENABLE_FIREWALL_ADMIN` | 0 | Manage rules and machine policy. |
| `ENABLE_SERVICE_ADMIN` | 0 | Offer reviewed actions on selected node services. |
| `ENABLE_EXTRA_SHELLS` | 0 | Allow additional independent LXC root sessions through host access. |
| `ENABLE_PROFILE` | 0 | Edit first name, last name, email and comment for permitted users. Account creation and PVE passwords use a separate switch. |
| `ENABLE_UPLOAD` | 0 | Send supported files to compatible Proxmox storage. |
| `ENABLE_FILE_DISCS` | 0 | Create and mount a read-only data ISO on an eligible VM. Also requires `ENABLE_UPLOAD=1`. |
| `UPLOAD_MAX_BYTES` | 4294967296 | Per-file storage and SFTP upload cap, 4 GiB by default. |
| `ENABLE_AGENT_FILES` | 0 | Open an existing file by absolute path inside a VM using the running QEMU guest agent. Maximum 40 KiB, with an additional encoded request size limit. |
| `ENABLE_VM_EXPLORER` | 0 | Allow **Browse VM** for `root@pam` on eligible VMs using fixed programs through QEMU agent execution. |
| `SFTP_TARGETS_FILE` | Unset | Path to the private JSON map of verified SSH destinations and permitted containers. |
| `FILE_SESSION_NODE` | Unset | Reuse a verified, eligible PAM login for one pinned API node and its mapped LXCs. Requires the matching host entry in `SFTP_TARGETS_FILE`. |
| `PROTECTED_IDS` | Empty | Comma-separated IDs excluded from power controls, snapshot creation, rollback, backup, disk growth, direct SFTP, VM agent files and disc operations. A mapped container can still be read through **Via host**. |

**Protection applies to individual machines.** With machine settings enabled, a protected VM allows edits to its name, tags and description. A protected LXC also allows increases to existing numeric settings for cores, memory and swap. An unlimited core count stays unlimited. Console access and notes remain available when enabled and authorized. A node restart still interrupts protected machines. These controls cannot limit an administrator with host file access or access to the original interface. Use Proxmox permissions and OS accounts to limit access.

### Example for an administrator

For a node named `pve`, set the following values in your live `.env` after creating the [target map](#file-access-target-map). Change `pve` to the exact Proxmox node name. These lines opt into root host access, machine editing and power operations. Omit any feature you do not need. Keep both power switches at `0` for installations without Atlas power controls.

```dotenv
SFTP_TARGETS_FILE=./certs/targets.json
FILE_SESSION_NODE=pve
ENABLE_MACHINE_SETTINGS=1
ENABLE_POWER=1
ENABLE_NODE_RESTART=1
```

Restart Atlas after configuration changes, then sign in again. Test by browsing a known folder and opening **Edit settings** without making changes. Node restart requires the exact text `RESTART pve` in this example. Opening a menu or inspecting settings does not request a restart.

### Storage uploads

Choose a compatible storage location under **Storage**, select or drop one file, review the filename and confirm. Supported destinations include ISO images (`.iso`), container templates (`.tar.gz`, `.tar.xz`, `.tar.zst`) and VM import files (`.ova`, `.raw`, `.qcow2`, `.vmdk`) where supported by Proxmox. The account needs storage visibility and `Datastore.AllocateTemplate`.

The browser sends 4 MiB chunks to Atlas. One transfer can run at a time. Allow room for the full file plus a 256 MiB reserve on the Atlas staging volume and the destination storage. Atlas checks the available space reported for the destination. For `root@pam`, it also checks temporary space on the Proxmox host. For direct Node installations, set `TMPDIR` to a private writable disk directory if the system temporary directory is memory-backed or too small.

Atlas checks for a matching filename before staging and again before sending. Avoid concurrent writes to the same destination from other clients. Cancelled, expired and failed transfers release local staging space. Idle transfers expire after two minutes. Uploads cannot resume after a restart. Check **Task history** for the final result after Proxmox accepts a file.

### Optional VM data discs

Enable both `ENABLE_UPLOAD=1` and `ENABLE_FILE_DISCS=1`. The running VM needs a compatible empty IDE, SATA or SCSI CD/DVD drive and an available storage location supporting ISO files. Use a Proxmox account with permission to read the VM configuration, change CD/DVD media, list storage and upload ISOs. Relevant privileges include `VM.Audit`, `VM.Config.CDROM`, `Datastore.Audit` and `Datastore.AllocateTemplate` on the corresponding resources.

1. Drop the files on the VM console or choose **File explorer**, select a VM and choose **Data disc**. Use unique names ignoring case, with up to 64 characters each. Use Windows-compatible names without emoji or `autorun.inf`.
2. Choose the empty drive and ISO storage, then **Upload & mount**. Check the VM, drive and storage in the confirmation. Atlas builds a non-bootable ISO 9660/Joliet image in the browser. The storage upload cap applies to the complete ISO including overhead. Atlas checks the VM configuration again before attaching the disc and leaves occupied drives alone.
3. Open the **ATLAS_FILES** disc inside the VM and copy out the files. If mounting fails after upload, refresh the drive list. **Retry mount** can reuse the uploaded image while the queue remains unchanged.
4. Finish using the disc before choosing **Eject**. Atlas only offers ejection for matching Atlas transfer media on this VM.

**Ejecting a disc leaves its ISO in storage.** Anyone with access to that image can read the files. When you no longer need it, verify that the VM has released the disc and manually remove the exact `atlas-files-<vmid>-<id>.iso` from Proxmox storage. Check for a retained ISO after an interrupted transfer or failed mount too.

### File access target map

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
- **pythonReadOnly** is optional for protected LXCs with `/usr/bin/python3` but no SFTP binary. Only include IDs already in `PROTECTED_IDS`. Keep these IDs out of `containers` and direct SFTP entries. The reader excludes links, nested mounts and system paths such as `/proc`, `/dev` and `/sys`. Each container may appear under only one node.

Atlas can open seven independent file browsing channels per session, one for the sidebar explorer and up to six for console pairs. After ten idle minutes a channel closes. A manual connection needs a new login. SFTP editing requires OpenSSH POSIX rename support. Replacing files can affect hard links or extended metadata.

### Automatic host sign-in

Set `FILE_SESSION_NODE=pve` to use the `node:pve` entry above. The entry’s `host` must match the hostname or IP in `PVE_URL` exactly. A DNS alias for the same IP is a different name. Atlas rejects an unmatched or missing entry at startup. Configure the address of the actual Proxmox API host. Only one node can use automatic sign-in.

After Proxmox verifies `root@pam` and any required authenticator code, Atlas checks `Sys.Console` and uses the submitted password once to open a root SSH connection to the verified host. The SSH account must accept the same password. Proxmox web MFA does not automatically protect SSH. Keep working recovery access and verify key-based administration before restricting host logins. Prefer a named, limited account. If root password SSH is necessary for Atlas, restrict it at the host to the Atlas source address. Atlas keeps the connection in memory for that session. It does not save the password on the session, generate login accounts or reuse it on any VM, LXC or other node. An SSH failure leaves the rest of the dashboard available.

**Host files** and **Via host** reuse that connection. After an idle file channel closes, a folder listing or file read can reopen it automatically. Atlas never retries a write automatically. If the host connection itself closes, save your work elsewhere and sign out of Atlas, then sign back in. Verify the SSH address, host fingerprint, account policy and container mapping if the problem persists.

### Named Linux accounts and sudo

The default is no named host integration. An ordinary Proxmox account can still use the features its Proxmox rights allow. To enable named host access, start with a local Linux account and a matching enabled Proxmox PAM account. Verify the host fingerprint, enable automatic host sign-in as above, and list the exact account in `ATLAS_SUDO_USERS`, for example `operator@pam`. Recreate the Compose service after changing its environment. The user needs `Sys.Console` on the node and `VM.Console` for container access.

After successful Proxmox authentication Atlas uses that same Linux username on the pinned primary host. Ordinary host files and checks run under that user. If only Linux login is needed, choose **Linux login** below and omit the helper. For approved container operations Atlas calls a fixed helper with `sudo -n`. A denied operation fails without a password prompt or fallback to another identity.

1. From a trusted checkout with Node.js or the updated Compose image, generate the installer in a private directory. Run `umask 077` then `bash setup-sudo.sh > "$HOME/atlas-sudo-install.py"`. Review the file and transfer it securely to `/root/atlas-sudo-install.py` on the intended Proxmox node.
2. On that node, with sudo and visudo installed, run the preview as root. Replace the example user and IDs with the full desired list for this node.

   ```bash
   /usr/bin/python3 -ISB /root/atlas-sudo-install.py --users operator --write 101 --read-only 102 --service-ids 103
   ```

3. Review the exact access list. Use comma-separated names and IDs. Omit unused flags. Use `--python-read-only` for mapped Python readers. Repeat with `--apply` to replace all prior Atlas helper assignments on this node. All listed helper users share its container list. Writes grant root file access inside those containers. Match these limits to the private target map. The Atlas file policy can narrow them further.
4. As `root@pam`, open **Preferences → Host access → Manage accounts**. Control named sign-ins, sudo and node shells. Set each account to **Off**, **Linux login**, **Sudo** or **Owner** within its configured limit. Changing access ends affected sessions. Check these settings after changing the environment lists, especially when adding users to an existing policy.

**Owner access is equivalent to root on the host when you enable administrator files.** Only for trusted Proxmox administrators, include the account in both `ATLAS_SUDO_USERS` and `ATLAS_OWNERS`, then add its Linux name to `--owners` in the reviewed node installer command. Atlas checks cluster-wide administrator rights for owner features. **Administrator files** explicitly opens unrestricted root SFTP. Host files normally open as the named Linux user. Owner features include administrative reports, file policy and enabled machine operations described for `root@pam` in this guide. Only `root@pam` can change the Atlas host access policy or edit the root account.

Atlas switches only control Atlas. Unix users can call their authorized helper directly outside Atlas. Turning off sudo in Atlas leaves those Unix grants and Proxmox ACLs in place. To revoke them, update the node rules and Proxmox permissions separately. Run the installer with `--remove --apply` to remove all Atlas helper grants on that node. Recheck assignments before reusing a container ID.

### Additional nodes in the same cluster

One Proxmox API endpoint provides the cluster inventory. For optional host access, first set up the primary node with `bash setup-files.sh`. Run `bash setup-node.sh` once per additional node from the same Compose directory. The helper uses Python 3, flock and Docker Compose. Follow its instructions to check the node name, public SSH fingerprint and allowed LXC IDs from a trusted shell. Each host must already permit the intended account to use password SSH from Atlas on port 22. Install any required helper rules separately on each node. Leave this integration off for hosts where that is inappropriate.

Sign in as `root@pam` or an eligible named PAM user, choose **Cluster → Host access** for that node and enter its own host password for this session. The primary password is never forwarded to another node. After a migration, review the private target map and file permissions for both nodes. This setup covers one cluster per Atlas instance.

### Optional VM agent access

Enable the QEMU guest agent in Proxmox and run its service inside the VM. The two file options are independent and disabled by default.

- Set `ENABLE_VM_EXPLORER=1` to enable **Browse VM**. Atlas runs fixed file programs through the agent with the service’s privileges. The agent must allow execution and status queries. Linux requires `/usr/bin/python3`. Windows requires a Windows OS type in Proxmox and `powershell.exe`. The Windows path is unverified on a live Windows VM. It targets local fixed drives such as `/C:/Users`. Test on a disposable VM before editing important data.
- Set `ENABLE_AGENT_FILES=1` to enable **By path**. Supply an existing path such as `/etc/hosts` or `C:\Temp\notes.txt`. Proxmox must allow agent file reads and, for edits, writes. Atlas checks the revision before saving and verifies the result afterward. The agent writes in place.

**Interrupted VM transfers.** When creating a file through **Browse VM**, Atlas stages its contents in the destination directory and checks them before publishing the file. If the VM becomes unreachable or the session expires, a temporary file named `.atlas-<id>.part` can remain. Reconnect and check the destination before retrying. Remove a leftover file only after confirming that it belongs to the interrupted transfer and no active transfer is using it.

## Stop or share Atlas

To stop the dashboard, remove its new proxy route and run `docker compose down` or stop the Node process. For a native install, use `systemctl stop atlas` inside the LXC. The original Proxmox route remains independent.

Share the clean ZIP. Exclude the live `.env`, CA certificates, SFTP target map, logs, local dependencies and volume data from any copy you assemble yourself. Each installation uses its own hosts and accounts. Keep `LICENSE-Lucide.txt` alongside the bundled icons.

## License

Atlas is distributed under the [MIT License](LICENSE), copyright (c) 2026 parallastic. Third-party components retain their own licenses. The bundled icon artwork is covered by [the Lucide notices](LICENSE-Lucide.txt).
