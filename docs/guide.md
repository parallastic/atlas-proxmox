[← Atlas](../README.md)

# Find your way around

[Create](#create-a-vm-or-container) · [Consoles](#work-with-several-consoles) · [Files](#file-explorer) · [Network](#network-firewall-and-node-services) · [Updates](#package-updates) · [Storage](#read-storage-usage) · [Backups](#snapshots-and-backups)

Press **Ctrl+K** or **⌘K** to find a page, node or machine. Use **Back** and **Forward** to revisit pages, nodes, machine details and open consoles in this tab. The header arrows follow folder history first while the explorer is open. Navigation never replays a command or reopens a closed console.

With several nodes, **Overview** opens on **All nodes**. Two nodes appear in a comparison table, and larger clusters get one card per node. Switch between the table and cards to suit your screen. CPU is weighted by logical CPU count. Memory, root disk and performance totals use online nodes. A gap in a chart means Atlas lacks a complete sample.

Select a node in the sidebar or page heading to focus on it. Choose **All nodes** to return to the full list, then click **Node** to sort by host. Host actions such as reboot require a specific node.

On **Overview**, choose how to compare containers and VMs.

- **CPU → Guest** ranks machines by the percentage of their own CPU allocation in use.
- **CPU → Host** estimates each machine’s percentage of its own node’s total CPU capacity. For example, on a 16-thread node, 1% of eight allocated threads uses 0.5% of the host. That ranks above 3% of one thread (about 0.19% of the host). Hover over a CPU reading to compare both percentages. The trend and peak use the selected scale.
- **Memory → %** ranks by the fraction of allocated RAM in use. **GiB** ranks by the exact number of bytes used. Both keep used RAM, total RAM and the percentage visible.

Click a column name to reverse the order. Unknown readings stay at the bottom. Equal readings are ordered by machine ID. In Live mode, the order holds while you hover over a row’s actions or use the keyboard inside the list. Readings keep updating. The separate **Nodes** section compares each host’s utilization.

**Trends** compares memory or LXC disk growth over an hour, day or week for running machines matching the Overview filters. Open it when needed. Atlas requests up to three histories at once. It ranks the difference between each machine’s first and last usable samples. VM root disk usage and missing samples stay unavailable. Task history can fail independently. Atlas keeps the last readings visible and backs off between retries. Choose **Retry** to check now.

Press **Ctrl+K** and search for a machine. Use the icons next to a match for its console, files, logs or restart confirmation. The arrow keys move between enabled results. **Enter** in the search field opens the first result. Restart always requires confirmation.

In **Preferences → Workspace → Machine groups**, name a group and select machines. Find it in the **All states** filter. Membership includes node, type, ID and name. Edit the group after a rename or migration. Groups and folder layouts follow the workspace persistence setting. They never grant access.

If the Proxmox web console uses a different address, open **Preferences → General → Proxmox web URL** and save its HTTPS address, including the port if needed. This changes the sidebar and machine links for your account on this browser. **Reset** restores the server default. Atlas keeps using the configured API for sign-in.

| Page | Where to start |
| --- | --- |
| **Overview** | Select CPU, memory, root disk or running machines for details. Pin machines you use often. Compare CPU, memory and LXC root disk readings, or open a machine’s charts. CPU trends need two inventory samples. A blank or dash means no reading is available. |
| **Startup**, **Health & backups**, **Error logs** | Select a node and open an [on-demand report](#check-the-node-and-its-machines). |
| **Storage** | Find a drive, inspect its volumes or upload installation media and templates. |
| **Task history** | Search by operation, user, machine or ID. Select a job to read its Proxmox output. Refresh to follow a running job. |
| **Users** | Review groups and permissions. With user administration enabled, owners can create Proxmox users, manage PVE passwords and register existing PAM identities. Set Linux passwords on the host. Profile editing requires `User.Modify` on `/access/groups`. |
| **Preferences** | Customize **Sidebar pages**, change the one-hour idle timeout or choose **Live · 1 second** for visible metrics. Proxmox may return the same reading several times. Folder scans and package checks run on request. |

**Live** checks once a second while the page is visible. With an owner’s existing host connection, Atlas reads the node’s CPU and memory and the running containers’ Linux counters in one batch. Allow two readings for the first CPU percentage. Hover over a reading to see its source. VMs, disconnected nodes and unsupported counters use Proxmox samples, which can repeat. The performance graph shows historical data at Proxmox’s own intervals.

**Users → Switch account** ends the current session across tabs and disconnects active consoles. Save your edits first.

Right-click a machine, node, console, file, storage entry, task or user to see the actions available to your account. On a focused control, press **Shift+F10**, use the arrow keys to move and press **Enter** to choose or **Esc** to close.

On a cluster, choose the node beside the page title or in the header. Atlas remembers your choice across pages. Open consoles and file connections stay on their original machines. Users and cluster information cover the whole cluster.

## Preferences and limits

Search Preferences for a task such as **unzip**, **upload**, **backup** or **idle**. General, File explorer and Consoles controls apply when you change them. Limits have separate Save buttons. **Restore defaults** fills in the original values for that section. Review them and save, or choose **Undo** to keep the previous settings.

In **File limits**, choose a unit or tick **No limit** beside a particular cap. A blank field or a typed zero cannot accidentally remove it. A value such as `1.5 GiB` works if it represents a whole number of bytes. Finish running jobs before changing limits. Large jobs can use substantial browser memory and temporary space. Only remove caps for trusted files.

| Setting | Initial value | Applies to |
| --- | --- | --- |
| Items per operation | 100,000 | Selections, folder queues, copies, deletion reviews and archives, including implicit parent folders |
| Unpacked size | 8 GiB | Total file content when reading or creating an archive |
| Archive overhead | 256 MiB | Headers, metadata and padding |
| Archive path depth | 32 | Includes the file name |
| Server upload size | 64 GiB or the installation default | Each storage upload, SFTP write or copy, including a finished data ISO |
| Server SFTP folder listing | 100,000 | Each directory before filtering or pagination |
| Clipboard size | 64 GiB | All items copied between machines in the browser |
| VM data discs | 64 files and 512 MiB | Total contents before ISO headers and padding |

**Server transfers** affects all accounts and requires an Atlas owner. The other file limits are saved for this account on this browser. Server changes take effect without a restart and can stop staged transfers. Reload other tabs to see the new values. See [server storage and reset behavior](configuration.md#transfer-limits). If an archive contains 120,000 files in one directory, check both the item count and the SFTP listing size. Changing rows per page only changes how many are displayed.

Required checks remain in place. A single TAR file must be under 8 GiB and a single ISO file under 4 GiB. ZIP64 supports larger files. Unsafe paths, duplicate names and special files are still rejected. Guest agent limits, the text editor size and available disk space still apply.

- **File explorer** sets view, sort, hidden files, page size, folder history, indentation and the backup checkbox for SFTP saves. Open a new pane to use new display defaults. Hiding dotfiles never excludes them from recursive operations. Setting history to 0 pauses shortcuts. Use **Clear history** to erase them on a connection.
- **Consoles** controls pointer focus, stream quality, font size, cursor blinking and scrollback. These settings are shared by accounts using the same browser profile. New terminals use the selected scrollback length. Set 0 to disable scrollback.
- **Workspace** sets the initial Overview graph, group size and the number of saved groups and layouts. Lowering a limit leaves existing groups and layouts in place.
- **General** includes a system color theme and reduced motion. **Access & setup** shows permissions and setup guides. **Maintenance** contains diagnostics, alerts and update status where available.

## Create a VM or container

![Checking an LXC address against the selected bridge in Atlas](images/create.webp)

With **Create VMs and LXCs** enabled (`ENABLE_MACHINE_CREATE=1`), owners can select **Create VM** or **Create LXC** on **Overview**.

1. Pick the node, an unused cluster ID and a name. Choose a VM installer ISO or an LXC template available on that node. If the list is empty, check **Storage → Files**.
2. Choose CPU, memory, disk size and storage. For a VM, review the operating system and firmware choices.
3. Choose the bridge and optional VLAN. For a static container address, enter the IPv4 address and prefix. You can also specify a gateway and DNS server. Leave DNS blank to use the Proxmox default. For an unprivileged container, set the IP configuration and a root password. **Start after creation** and **Start on boot** are separate and default to off.
4. Review the node, storage and network before creating. Follow the task in Atlas. After starting a VM, open **Console** to install the operating system.

**Known addresses** follows the bridge and VLAN. For a static address, **Try** fills in an unlisted address on the observed subnet. Check your router’s DHCP range, reservations and devices outside Proxmox before using it. Atlas cannot reserve an IP or prove that it is free.

Creating a machine leaves host access lists unchanged. Add its ID to the appropriate host mapping if you need host-backed file access, services or extra shells.

## Delete a machine

Back up the machine and shut it down. On **Overview**, select it and choose **Delete VM** or **Delete LXC**. Check the node, name and ID, type the exact phrase shown (for example `DELETE LXC 101`), then choose **Delete permanently**. Proxmox removes the guest, its managed disks, snapshots, firewall rules and machine-specific permissions. Existing backups and unreferenced volumes remain.

Deletion requires an Atlas owner, **Machine settings**, **Power controls** and Proxmox `VM.Allocate` permission. Atlas blocks running, locked, protected and HA-managed guests, templates and the configured Atlas service containers. Check the message beside the button if deletion is unavailable.

## Work with several consoles

![A Grafana console and its dashboard files](images/consoles.webp)

Choose **Consoles → Add console** and select a running container, VM or **Host Shell**. You can also right-click an online node and select **Host Shell**. Check the node name before typing. Host Shell uses the Proxmox terminal and requires `Sys.Console`. It works without SSH file access. Named users may see the node’s Linux login prompt.

Each pane’s title bar shows CPU and RAM. Hover over the title for the ID, node and console mode. All visible consoles share one metrics request every five seconds, or every second in Live mode. The blue border marks the active pane. By default, the keyboard follows the pointer. Turn off **Keyboard follows pointer** in **Console settings** for click-to-focus. On a touchscreen, tap inside the console.

### Open another terminal

Use **Add terminal** on the title bar. Each terminal has its own input and scrollback. **Open consoles** groups sessions by machine. Close the main shell and a remaining shell takes its place. Use **+** to add a console or **×** to close its connection. The sidebar remembers which lists you expanded.

- **Host.** Each new shell connects to the same node with your existing permissions.
- **LXC.** The first terminal uses the native Proxmox console. Extra sessions require **Extra LXC shells** and a mapped host connection. Atlas blocks a second connection to the same native console so two windows cannot type into one shell.
- **Protected LXC.** An extra owner terminal opens a fresh container login prompt. Use the container’s credentials. This requires `/usr/bin/script` and `/bin/login` inside the container and an up-to-date host helper for named owners.
- **LXC with independent root shells enabled.** Extra owner sessions on a mapped, writable, unprotected container use a separate PTY and `pct enter` as container root. You need a connected host, a running container, `Sys.Console` and `VM.Console`. Named owners must update the host helper with the same approved access lists.
- **VM.** A VM has one graphical desktop. Its button opens the console picker. Right-click the title bar for Atlas actions. Right-click inside the display to interact with the remote desktop.

### Arrange the workspace

The grid has **12 slots**. Each console uses one, and an attached **Files** or **Errors** pane uses another. On a wide screen, two panes sit side by side and four form a 2 × 2 grid. A paired console fills one row. Scroll for more rows. Narrow screens stack panes vertically.

- **Switch machines.** Select the machine name in any terminal, including a pinned one. Search for an open session, host, LXC or VM. Open sessions trade places and stay connected. Choosing a new machine keeps the pane position and pin. Atlas switches immediately at a recognized empty local prompt such as `root@jellyfin:~#`. It asks first if a command may be running, the prompt is unfamiliar or the session is graphical. The prompt cannot reveal background jobs. Finish transfers and send or discard command drafts first.
- **Swap two groups.** Drag a title bar or its dotted grip onto the other pane. Files and Errors move with their console. Other groups keep their order. Press **Esc** to cancel. With the grip focused, the arrow keys swap adjacent groups. **Home** and **End** swap with the first or last group.
- **Pin a pane.** Use the pin on a title bar or beside a shell in **Open consoles**. Choose a side and open another page. A terminal pin keeps just that terminal in view. Choose **Pin console + files** for the pair or **Stack below** to add a second item. You can pin the main File explorer, Files and Errors separately. At two panes, choose which one to replace. Unpinning leaves the session open.
- **Resize or swap pinned panes.** Drag a divider or use its arrow keys. Double-click to reset. Drag one title bar onto the other or use the swap button. On small screens, pinned panes sit above the report. The Consoles page keeps its grid. Expanding an explorer temporarily hides its pinned copy.
- **Focus.** Use **Full grid** to fill the page, then move to the top center and select **Exit grid**. A focused console receives **Esc** directly. Outside the console, **Esc** exits the grid. Use a pane’s focus control to see one machine and **All consoles** to return.
- **Save layout.** Atlas remembers machine IDs, order, side panels and pins. **Restore layout** starts fresh connections from an empty workspace. Saved Proxmox logins keep using Proxmox. Atlas excludes passwords and screen contents. With workspace persistence off, saved layouts last until sign-out or reload.

Switching pages keeps your connections open. A refresh closes panes for machines that stopped, moved to another node or became unavailable.

### Clipboard and keyboard

At an empty text terminal prompt, choose **Edit command** to draft a new line. Click to place the cursor or select a word and type to replace it. **Enter** sends the line and **Esc** discards it. Use the terminal directly for passwords. The editor cannot change text already sent to the terminal.

Use the **folder** button to browse the same machine. When the shell reports its current directory or shows a recognized local prompt, Atlas opens that directory. If the directory is unknown or inaccessible, use the usual file browser to navigate. Atlas never types a directory lookup into your console.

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

## File explorer

Open **File explorer** from the sidebar and choose a host, container or VM. Every pane lists machines across all visible nodes, even when Overview is filtered to one node. Use the dropdown at the top of the pane to switch machines. You can also choose **Files** from a machine’s details. If the machine is stopped, open its details and start it before browsing.

Owners can open **Preferences → Access & setup → File access**, select a node and choose **Setup guide**. The same guide is available in **Cluster → Host access** after updating. To browse the LXC running Atlas, opt in explicitly to owner-only read access. Its files can contain secrets. [Review the setup steps](configuration.md#additional-nodes-in-the-same-cluster) first.

If Atlas can see a machine but cannot open files, select it in **File explorer**. For a host or LXC, choose **Set up host access** for the [initial mapping](configuration.md#additional-nodes-in-the-same-cluster), or connect to an already registered host. A mapped LXC must be listed on its current node and have `/usr/lib/openssh/sftp-server` for standard **Via host** access. For a VM, enable **Browse VM** and start the QEMU guest agent, or use a configured direct SFTP login. Your PC does not need an SSH key.

Choose **Add explorer** to browse a second location, even on a single node. Search by machine, ID, node or IP and choose a host, container or VM. You can open the same machine twice. Each of the 12 available panes keeps its own connection, folder history and editor. Drag a pane’s number onto another pane to swap them, or focus the number and press **Alt+←** or **Alt+→**.

Drag selected files or folders into a writable pane or onto a folder there. Review the destination and confirm the copy. Atlas keeps the originals. Choose an unused destination name for each item. Existing folders are never merged. You can also use **Ctrl+C** and **Ctrl+V** (**⌘C** and **⌘V** on Mac) with multiple explorers open. Folder moves stay within a single explorer. The clipboard transfer limits below apply to copies between panes.

Linux listings show permissions in both forms (for example, `drwxr-xr-x` and `0755`), followed by `owner:group`. A number in place of a name is the UID or GID reported by that machine. Hover over the permissions to see both IDs. In a wide list, select **Permissions** or **Owner & group** to sort. Narrow panes and icon view put these details under the name. Windows drives and older readers that supply no Linux attributes omit these fields. Atlas access rules and read-only mounts can still restrict changes.

If **Delete** is disabled, check the **Read only** message. On eligible **Via host** connections, owners can choose **Manage access** there to review that container. The same controls are in **Preferences → Access & setup → File permissions**. Atlas checks access again when you return to the explorer or refresh the folder. An existing host session can reconnect automatically. For a manual connection, sign in again when prompted. Host and filesystem restrictions still apply.

An unprivileged container may show the owner of `/lost+found` as ID `65534`. The filesystem can reserve this folder for a host account that has no mapping inside the container. A folder access error leaves the current listing open.

To work alongside a console, select its folder icon or drop files onto the console. The explorer opens to the right of its own console, or below it on a phone. Each pair has an independent target, folder history, selection and editor. Switch to **Errors** to check that console’s machine immediately. Switch back to **Files** to resume your draft and folder. Drag the divider or focus it and use **←** and **→**. Atlas remembers the width in this browser. Double-click the divider to reset it.

The console pane and the sidebar’s **File explorer** have separate connections and folder histories. **Expand** gives the console’s file pane the full page. Select **Consoles** to return to the grid. Selecting **File explorer** from the sidebar brings back your independent browsing session.

Each console starts with its own machine selected. If you change the target in the pane, Atlas remembers that choice for the console during this session. Dropping files directly on a console targets that console’s machine. Check the name and folder before sending. The **×** frees the side slot. Finish edits or queued uploads first. Closed explorers can be reclaimed as new ones open. Use the copy bar to clear the shared clipboard.

| Connection | What to sign in with | What you can do |
| --- | --- | --- |
| **Host files** | Your eligible PAM session on the configured host | Browse the Proxmox server itself without another prompt. Changes affect the host. |
| **Via host** | The same Atlas session, or a separate host root login when automatic access is off | Browse a mapped LXC through the host. Protected containers default to read-only. Check **Preferences → Access & setup → File permissions** for overrides. |
| **Container login** or **VM login** | A username and password inside that machine | Work with files permitted for that account. Available for machines with a direct SFTP mapping. |
| **Host SFTP** | A separate host username and password after signing in as `root@pam` | Browse the host when automatic sign-in is off. |
| **Browse VM** | An Atlas owner with a running QEMU agent | Browse local drives. Read, create or copy files up to 1 MiB each. Edit existing files up to 32 KiB. |
| **By path** | A Proxmox account with the required QEMU agent permissions | Open, edit or replace one existing VM file up to 40 KiB, subject to the encoded request limit. |
| **Data disc** | A Proxmox account with storage and CD/DVD permissions | By default, send up to 64 files totaling 512 MiB to a VM with an empty optical drive. No VM login is needed to mount the disc. |

**Using several nodes?** In **Preferences → Access & setup → Node sign-in**, choose **Set up** for each [mapped host](configuration.md#additional-nodes-in-the-same-cluster) that accepts the same PAM username and password. Check **Connect at Atlas sign-in** and connect once. On your next login Atlas sends your password once to each approved host over verified SSH. Files, mapped container services, package checks and storage probes share the connection within your existing permissions. **Turn off** removes a personal choice for future logins.

Atlas prefers **Via host** on a mapped LXC when automatic sign-in is configured. If that connection fails, choose **Retry** or **Container login** when offered. VMs use their own login, QEMU agent or data disc. Atlas never sends your Proxmox password to a VM or container.

After creating a container, Atlas rechecks the node inventory even if you close the creation dialog. Start the container before opening its files. If you can see the machine but cannot open it, use **Set up file access** to [refresh the saved node’s approved container IDs](configuration.md#additional-nodes-in-the-same-cluster). Creating a guest does not grant file permissions.

Available connections depend on your administrator’s settings. SFTP and normal Via host connections use a paged viewer above 1 MiB. Jump to a byte offset or the tail of a log. Read 256 KiB at a time or download a single file as a stream. Editing stays limited to 1 MiB to avoid partial writes. Uploads and SFTP copies honor the [server transfer settings](#preferences-and-limits). The optional Python reader for protected containers only reads files up to 32 KiB. By default, SFTP and normal Via host connections list up to 100,000 entries per directory. New panes start with 250 items per page unless customized. Search, sorting and Select all matching items apply across pages.

- **Browse** by clicking a folder name. Use the path segments, folder arrows, **Home** or **File system** to navigate. Over the explorer, use your mouse’s side buttons or **Alt+←** and **Alt+→** for folder history. Back also returns from an editor or rename form. Click the current folder or the blank part of the path bar to select the full path. Copy with **Ctrl+C** or **⌘C**, type a new path and press **Enter**, or press **Esc** to cancel. The copy icon copies the folder path directly. In a Windows VM, open a drive first. Use **Search this folder** to filter names, click column headings to sort, or switch to icon view.
- **Frequent folders** and **Recent folders** are shortcuts for the current account, machine, connection method and file login. With persistent workspace storage enabled, Atlas saves up to 24 paths and visit counts locally by default. The paths can remain after sign-out. Use **Clear history** on that connection to remove the saved shortcuts. Avoid shared browser profiles for private paths.
- **Upload** files or choose **Upload folder** where supported. You can also drop files and folders into the list. Dropping a folder includes empty subfolders when the browser supplies them. The folder picker supplies files and their parent paths only. Check the machine and path, then choose **Upload here**. By default, SFTP and Via host let you queue up to 100,000 items including subfolders. Per-file limits apply to each file separately. Existing names block uploads. If you stop a transfer, previously created items stay in place. Check the destination before retrying. Reloading or signing out clears the queue.
- **Compress** selected files or folders to ZIP, TAR or TAR.GZ. Use the selection toolbar or right-click an item. **Extract** a ZIP, TAR, TAR.GZ or TGZ into a new folder. Originals stay in place. Empty folders are included. Atlas uses the destination account’s permissions and does not restore original ownership or modes.
- [Default archive limits](#preferences-and-limits) are 100,000 items including subfolders, 32 levels, 8 GiB unpacked and 256 MiB of headers and padding. Atlas supports single-disk ZIP64, stored or DEFLATE ZIP entries and gzip-compressed TAR. For a single 8 GiB file choose ZIP. Keep the tab open and allow space for temporary browser storage as well as the extracted files. The connection’s own limits also apply. Links, special files, unsafe names and overwriting existing items are blocked. If you cancel during extraction, already created items may remain.
- **Download** a single file using its arrow. Use the same arrow on a folder or select multiple items and choose **Download ZIP**. The same archive limits apply to ZIP downloads. The connection’s per-file limit still applies.
- **Delete** files and folders with the bin icon, the right-click menu, or the **Delete** key. Selections can span pages. Check the machine, file and folder counts and full paths, including hidden items, before choosing **Delete permanently**. By default a review can include up to 100,000 items counting all descendants. Browse VM still limits each directory listing to 4,096 entries. Links, special entries, incomplete listings, drive roots, read-only connections and **By path** are excluded.
- Atlas checks your selection against a fresh listing before confirmation. If another tab changed the connection, choose **Reconnect** and review the folder again. Atlas never retries a delete automatically. After deletion, Atlas checks the parent folder and updates other idle panes on the same connection in this workspace. If a path is still present, check whether an application recreated it before trying again.
- **There is no undo.** Avoid deleting while other processes are changing these paths. **SFTP and Via host cannot reliably distinguish mounted storage.** Deleting a parent can also remove files on a mounted share. Check your mounts first. Atlas rescans folders after confirmation, compares file sizes and modification times, and removes a directory only when empty. A replacement with the same metadata can go undetected. If a removal fails or you stop, previously removed items stay deleted. Refresh before retrying. Large batches may take time because each removal is confirmed separately.
- **Move or copy** by ticking files or folders and choosing **Cut** or **Copy**. Navigate to another folder on the same machine, choose **Paste** and confirm. The list supports **Ctrl+X**, **Ctrl+C** and **Ctrl+V** or their **⌘** equivalents. Drag a selection onto a folder or the parent arrow to move it. To duplicate a folder under a new name, right-click it and choose **Copy to…**. Choose **Rename or move** and change the final name to rename it. Existing destinations are preserved. Moves across filesystems may fail.
- **Paste files** from your computer by pressing **Ctrl+V** or **⌘V** with the file list focused. If Atlas already has copied items, choose **Paste files** first and paste into the highlighted area. This also works for screenshots in supported browsers. If your browser supplies only text, use **Upload** or drop the files instead.
- **Edit** a UTF-8 text file or choose **New file**. The editor shows line numbers, cursor position, line endings and unsaved changes. Press **Ctrl+F** or **⌘F** to find text, **Enter** or **Shift+Enter** to move between matches and **Esc** to close search. **Ctrl+S** or **⌘S** asks you to confirm the save. **Download** keeps a local copy of your current draft. Keep backups of important files and avoid editing the same file in another application.
- **Reconnect** if a file pane disconnects. SFTP channels close after ten idle minutes. Atlas can reopen an expired channel for safe reads through an active host session. If a copy stops, look for the warning on the affected pane. Reconnect, sign in again if prompted and inspect the destination before retrying. Atlas never repeats an interrupted write automatically.
- **Disconnect** to return to the machine picker. Save unfinished edits before switching machines. Disconnecting the file browser leaves the Atlas session open. Sign out of Atlas to end automatic host access.

### Editing code

Choose **File explorer → Layouts** to save open folders and their order. Opening a layout adds panes beside current work. Atlas skips unavailable or renamed machines. Sign in when needed. Credentials, file contents and drafts are excluded.

Open a UTF-8 file. The editor detects shell scripts, Python, JavaScript, JSON, YAML, Nginx and other formats. Choose a language or plain text and adjust tabs or spaces in the toolbar. Use **Format JSON** for valid JSON. Automatic indentation works while typing. Syntax colors run locally and pause for unusually large, long or complex files. The text stays editable within the usual limits.

**Save** shows a line comparison and the machine and path. The optional SFTP backup creates a separate dated sibling before writing. If the backup fails Atlas stops the save. Keep backup files out of public folders and avoid duplicating sensitive data. Review any shortened comparison in the editor first.

**Nano / Vim** prepares a command for a writable Linux shell when the file is saved. Check the destination account and path, then paste it yourself. Reopen the file after editing elsewhere.

### Copy files between machines

1. Tick files or folders and choose **Copy across machines**, or right-click an item and choose **Copy to another machine**. Atlas reads the files one at a time into temporary browser storage. The initial clipboard limits are 100,000 items including subfolders and 64 GiB total. Adjust them in **Preferences → File limits**. Your browser may need extra disk space. Each connection’s per-file limit still applies.
2. Select **Choose machine** or open the other file explorer pane. Sign in to the destination if prompted and browse to a writable folder. The file clipboard is shared across open explorers, including connections with different machine logins within your Atlas session.
3. Select **Paste here** or press **Ctrl+V** or **⌘V**. Check the source, destination, accounts and filenames before confirming. Atlas creates new files and leaves originals in place. Resolve duplicate names before pasting. If a transfer stops, review the remaining files before retrying.

Within one pane, regular **Copy** also works across machines when you switch machines with the dropdown. **Cut** stays on the original machine. Folder moves work within a machine. Folder copies preserve nested and empty directories. Atlas creates new items with the destination account’s permissions. Links and special files block the copy. A partial copy must be reviewed before choosing an unused destination. Compress folders before using a data disc. A read-only connection can be a source. **By path** cannot be a destination. For a larger VM upload, choose **Data disc** and **Queue for data disc**, then follow the [disc instructions](configuration.md#optional-vm-data-discs).

Clear copied files with the **×** on the copy bar. Disconnecting, reloading or signing out also clears the file clipboard. File contents are never saved in folder history.

## Machine settings and power

![The machine panel with resource readings and quick actions](images/machine.webp)

Open a machine for CPU, memory, disk and traffic readings. Choose **Network** for addresses, adapters and firewall rules. **Recovery** groups snapshots, notes, backups, disk growth and folder sizes. Available actions depend on the account, machine and host policy.

Choose **Settings** with an authorized owner account when enabled. Change the name or hostname, tags, description, CPU, memory and startup behavior. Containers also support swap and CPU limits. VMs support sockets and memory ballooning. Network and disk entries are summaries. Use Proxmox for devices, advanced settings and templates.

Choose **Review changes** to check the old and new values, then **Save changes**. If Proxmox reports a newer configuration, reopen the settings and review it before trying again. Saving does not restart a machine. Some configuration changes require a full stop and start to take effect.

- **Start**, **Restart** and **Shut down** act on an individual machine after confirmation. Check **Task history** for the result.
- **Stop** cuts power immediately. **Hard reset** restarts a running VM immediately. Both require an Atlas owner and can lose unsaved data. For a container use **Restart** instead of hard reset.
- Owners can **Suspend** and **Resume** a machine. A paused VM stays in memory. Container suspend and resume are experimental and require checkpoint support on the host.
- **Restart node** affects the whole physical host, including its containers, VMs and possibly Atlas itself. Check running workloads, backups and your recovery route first. Use **Reboot node** on Overview or right-click the node and choose **Restart node**. Type `RESTART <node>` using the actual node name, such as `RESTART pve`. If the connection drops, check the host’s state before retrying.

## Network, firewall and node services

Open **Network → IP addresses** to search by address, machine or bridge. Choose the current node or all nodes. Configured addresses can include stopped machines. Live addresses come from LXC interfaces or the VM guest agent. Select an address to copy it. On **Overview**, toggle **IPs** to show the first known address for each machine.

**Network → Interfaces** shows links, addresses, DNS, active bridges and pending changes. Select a machine for its NICs. With changes enabled, edit the bridge, VLAN tag or firewall flag on an adapter. A new isolated bridge is staged without an uplink. Review pending node changes and apply them in Proxmox.

**Firewall** switches between datacenter, node and individual machines. Rules start disabled at the top. Open Details to move or remove a rule. Check the order, effective policy, adapter flags and access path before enabling it. Unset values show as Default. Edits to advanced rule types and global enable switches stay in Proxmox. Node and machine firewall logs are available on demand.

**Node services** includes logs and a restricted set of restart or start actions. Critical management and cluster services remain log-only. Changes in these three views require a fresh review and typed confirmation.

Use Proxmox for advanced routing, activating host network changes, high availability and replication.

## Check the node and its machines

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

## Package updates

Open **Updates** with a host-enabled PAM account. Atlas discovers nodes through the Proxmox API, but reading APT lists requires a separate host connection. Choose **Set up host access** for a new host, or **Connect and check** for a registered node. [Register each host](configuration.md) from a trusted Atlas checkout and include the containers you want to check.

Select **Check now** for one machine or **Check all** to check the host and running LXCs in sequence. Container checks require an authorized account and mapped container IDs. It stops scheduling more work when you leave the page. Results stay in memory for this tab until sign-out or reload.

Atlas uses local APT indexes and `dpkg-query` on Debian or Ubuntu machines with `python3-apt`. It checks installed versions and architecture against the package cache. **Installed** shows the full dpkg inventory with versions and architecture in a scrollable, searchable list. Reports exceeding the transport limit fail visibly. **Needs verification** explains missing metadata, missing tools and version mismatches. When available it names up to 100 affected packages and counts any others. **Available** lists up to 200 newer candidates with security origin and held status where reported. An available candidate may still be held back by dependencies or policy. **Update history** shows up to 50 recent upgrades from the last 512 KiB of the current dpkg log in the machine’s local time.

**Old lists** shows machines whose package information is over 48 hours old. Select **Refresh lists** and confirm the machine to download its APT indexes and automatically check it again. This action installs no packages. **Check now** only reads local data. If your account cannot run a refresh, use **View commands** to see the manual steps.

An unchanged repository can leave the package file dates untouched. Atlas also checks for a recent successful refresh recorded by Atlas or APT. The Atlas record lasts until the target reboots. If neither record is available, Atlas estimates age from the newest package index. Missing indexes, failed refreshes, expired releases and inconsistent version readings still need attention. VM operating systems, Docker images and applications installed outside APT are outside this report.

### Refresh lists or install upgrades

Use **Update packages** or **Update filtered** to review up to 128 machines. Start on the current node or the filtered list. Select **All nodes** explicitly to expand the review. Sign in as `root@pam` with consoles and Host Shell enabled. Each node needs a verified root SSH connection and `Sys.Console`. Each LXC needs a writable host mapping and `VM.Console`. The target needs Python 3, APT and a running systemd. Set `ENABLE_PACKAGE_UPDATES=0` to keep checks available and disable package jobs.

1. Choose **Refresh lists only** to download fresh APT metadata or **Upgrade packages** to refresh and then upgrade installed packages. Choose **Security only** to refresh and install verified security candidates on Debian or Ubuntu with `python3-apt`. Atlas checks trusted package origins, skips holds and stops on ambiguous sources or extra dependency changes. Eligible LXCs start selected. Choose **Only** for the current machine or select a node to narrow the list. Changing node scope resets the selection. Add hosts individually. Atlas explains unavailable targets, including VMs, protected containers and the Atlas service itself.
2. Choose **Review** and check the machine names before confirming. Reviews expire after five minutes. Have a current backup and allow for service restarts. Atlas runs one machine at a time, hosts last. It requests a noninteractive `apt-get upgrade` that keeps local configuration on conflicts and refuses package removals. Held packages or upgrades needing dependency changes may remain. Schedule any required reboot separately.
3. Watch the latest output for each machine. **Open all** shows the output panes together. **Open all shells** opens or reuses interactive consoles for troubleshooting within the 12-slot workspace limit. Package jobs run independently of these shells. Choose **Hide** to use other pages and **View progress** to return. **Stop after current** skips the remaining queue.
4. A confirmed failure lets the queue continue. If Atlas loses track of a job, it stops the queue. Check that machine before retrying because APT may still be running. A lost session or Atlas restart can also leave the current job running independently. The dashboard keeps the last batch for this sign-in in memory. Use **Recheck** for new reports on the current node.

If the list refresh fails, Atlas stops before installing packages on that machine. Look below its output or open the saved report for guidance. Atlas hides repository URLs in logs. Use the console on the affected machine to check its local settings.

- **Missing signing key** means APT could not verify a repository. Check the repository in `/etc/apt/sources.list` or `/etc/apt/sources.list.d/`. Follow the publisher’s official instructions for its repository keyring and verify the download. Keep signature checks enabled. Never import a key based only on the ID in a log.
- **Missing Release file** means the configured source may no longer serve that suite. Compare `/etc/os-release` with the configured suite. For an unsupported OS, back up the workload and migrate to a supported release. Simply renaming a suite can mix packages from incompatible releases.
- **DNS or lock failures** require restoring name resolution or waiting for another package job to finish. Leave APT lock files in place.

Once the cause is resolved, choose **Refresh lists** on just that machine. Confirm it succeeds before installing upgrades.

Open **Task history → Previous operations** to check a package job after signing in again. Only `root@pam` with package updates enabled can use this view. Atlas matches up to 128 recent operation references from the past day against the current machine and host connection. A writable policy directory lets the references survive an Atlas restart. Reports live on the target and can disappear on reboot. Checking a report never starts a job or resumes a queue. Verify an unknown result on the target before retrying.

For an Atlas application update, use the version in the sidebar.

## Container services and startup

![Boot priorities for a home server](images/startup.webp)

Owners can choose **Ports** to see local TCP and UDP bindings on a running, mapped container. Each check reads that container’s socket table on demand. It can show the listening process when reported. Firewalls, forwarding rules and binding addresses determine whether another device can connect. Named owners using a helper installed before 4.8.1 need the host administrator to regenerate it with the same access policy.

With host access, open **Services** or right-click a running container and choose **Services**. Expand a row to inspect running systemd services. Search by container name, ID, service or description. Filter by running state, startup behavior or unavailable results. **Refresh** requests a new snapshot. The list is read-only and queried on demand.

The startup columns show which containers start at host boot, their order, startup delay and shutdown timeout. Lower orders start first, followed by unordered containers. Shutdown proceeds in reverse. With machine editing enabled, use **Edit settings** to change startup behavior. Startup information comes from Proxmox, including for stopped containers.

If several containers are unavailable on one node, check its connection first. **Connect host** starts a session and retries the check. An owner can choose **Set up host access** or **Manage access** to add the node or include a missing container ID. A failed IP lookup has its own retry and does not block service checks.

Reading services requires a connected host (manual or [automatic sign-in](configuration.md#automatic-host-sign-in)), a running LXC in the node’s target map, `Sys.Console` on the node and `VM.Console` on the container. Atlas uses `lxc-attach` on the host to run a fixed `systemctl list-units` query inside the container. It returns up to 1,024 running systemd service units per container. If the container lacks systemd or JSON support, use the diagnostic shortcut in that container to check. This view excludes VM services, timers and inactive units.

## Read storage usage

In **Storage**, `root@pam` can inspect physical drives, health, partitions, mounted filesystems and LVM thin pools where the host reports them. Choose a storage name to open its files. Select a drive’s machine count to inspect the containers and VMs using that drive. Choose **All drives** to clear the filter. Expand **Containers & VMs** to search by name, ID or storage and sort by mapped or allocated space.

**Files** shows the selected storage on the current node. Filter by name, ID or file type. Drop an ISO or template here to upload it when uploads are enabled. With **Delete media** enabled, owners can use the trash icon or right-click a supported installation image or template. Deletion is permanent and affects all nodes using shared storage. Atlas checks current and pending drives on visible VMs for mounted images. Check older snapshots and other uses before confirming. VM disks, container volumes and backups cannot be deleted here.

**Allocated** is the configured virtual disk size. **Mapped** estimates blocks mapped in thin storage. Deleted files can leave blocks mapped. Clones and snapshots can share blocks. The usage bar for a running container shows its root filesystem reading from Proxmox. Reserved space means this percentage can differ from the one reported by df. A VM or a second disk may have no filesystem reading. Physical usage includes only measured filesystems and thin pool data. Shared filesystems count once, and some layouts cannot be attributed to one drive. Atlas supplements Proxmox data with read-only `lsblk` and `lvs` queries on the automatic host connection. A missing connection or incomplete host data can leave a partial report. A dash means unknown and **≥** indicates a lower bound.

Choose **Host folders**, **Top folders** beside a running LXC or **Folder sizes** in its details to find large items. Each request runs a low-priority, time-limited `du` scan on one filesystem via the automatic host connection. Atlas shows up to 60 large items. Select a folder to measure it, or a file to copy its path. A partial scan can miss items. Entries appear as they are measured. Atlas reuses recent results for the same connection. **Refresh** measures the current folder again. Atlas runs no background scans.

## Grow storage

Right-click a storage name on a physical drive or a storage card. Choose **Capacity** to review the backing volume. Growth requires a connected host and a supported active local directory backed by a mounted ext4 filesystem on a linear LVM volume. Growth can affect every path on that filesystem, including the host root. Atlas leaves at least 8 GiB unassigned in the volume group and grows in whole GiB. A 1 GiB increase needs 9 GiB unassigned. Free space inside a thin pool such as `local-lvm` is already assigned to that pool. **Browse files** lets you look for files to remove if you only need more free space on the filesystem.

For a machine, right-click and choose **Grow disk**. Check the disk, storage, increase and resulting size. The storage must have enough free space to leave an 8 GiB reserve. The OS inside a VM may still need partition or filesystem expansion. These operations require typed confirmation, cannot shrink a disk and are not reversible in Atlas. Make a verified backup first. If interrupted, verify the actual sizes before retrying.

## Snapshots and backups

![Backup status for the sample cluster](images/health.webp)

Right-click an eligible machine and choose **Take snapshot**, **Back up** or **Snapshots & restore**. Choose an active backup destination on this node. Atlas requests a snapshot-mode backup without pruning. Check available space and task results. A snapshot can share storage with the original, so keep independent backups.

**Restoring a snapshot can stop the machine and permanently discard newer disk and configuration changes.** Review the selected snapshot and external mounts. A snapshot with saved memory can resume a VM. By default, take a safety snapshot and wait for it to complete before confirming the restore. Some storage backends cannot roll back past a newer snapshot. Do not remove recovery points just to proceed. Atlas also allows explicitly skipping the safety snapshot. Read the warning and type the requested phrase only after checking your backup and the exact machine.

## Node checks and diagnostics

Open **Cluster** and inspect the access details for a node to see the current account’s connection and available tools. A failed check on one host does not sign you out of the others. Reboot review lists visible workloads, Atlas containers, backup coverage, active jobs and possible quorum problems. Unknowns require a manual check before proceeding. A visible backup is separate from explicit backup verification. Even a verified snapshot needs a restore test.

In **Preferences → Maintenance → Diagnostics**, review the exact version, counts and feature flags before downloading JSON. The export excludes names, addresses, logs, credentials, paths and machine IDs.

Owners can open **Preferences → Maintenance → Alerts & maintenance** to review recent observed failures or pause Atlas alerts on a specific node for 15 minutes, one hour or four hours. Resume early from the same menu. This does not pause jobs or Proxmox notifications. See [alert delivery](configuration.md#optional-alert-delivery).
