[← Atlas](../README.md)

# Install on your own network

Read [Privacy and access](access.md) before exposing a port. For an existing installation, use the [update guide](updates.md).

If you already run Proxmox, the simplest place to start is the **Proxmox host shell**. The wizard can create a dedicated unprivileged container or install into one you already have. Atlas runs inside the container. Keep your original Proxmox address available for recovery.

Before you start, have your Proxmox API address, a separate HTTPS hostname for Atlas and access to your reverse proxy. The API address must match the name on the Proxmox certificate. You can use the inventory and consoles without setting up SSH. File access, service checks and administrative actions have separate controls.

## Get Atlas

Clone Atlas on the machine where you’ll run setup. The public HTTPS checkout works without a GitHub account or deploy key.

```sh
git clone https://github.com/parallastic/atlas-proxmox.git
cd atlas-proxmox
```

You can also review and run `bash Atlas-Join.sh` in an empty directory to clone the project and launch setup. If you download a source ZIP, extract it and enter its directory. Compose checkout updates require a clone.

## Run setup

Keep the checkout private. Review the scripts, then run the wizard. If you type `sh setup.sh` on Linux, it starts Bash for you.

```sh
bash setup.sh
```

In an interactive terminal, **Enter** accepts the displayed default. Review the LXC name and ID before pressing Enter to install or update. At these confirmation prompts **Q** cancels, and a typo gives you another try. Permission changes still require explicit approval.

| Where you run it | What to choose |
| --- | --- |
| Proxmox host as root | **Create an LXC** for a dedicated container, or **Existing LXC** to select a running container. Verify the hostname and ID before confirming. |
| Inside a supported LXC as root | **Native install** for a systemd service. You can also use an existing Docker installation. |
| Separate Linux machine | **Guided install** for Docker Compose v2. **Prepare only** writes settings without starting Atlas. |

The LXC wizard sets up [signed update checks](updates.md#update-an-atlas-lxc) over public HTTPS. Click the Atlas version to check for a release. You choose when to install it.

To inspect the environment first, run `bash setup.sh --detect` or `bash setup.sh --preview`. Set `NO_COLOR=1` for a monochrome terminal.

**Creating a container.** Choose an unused ID, hostname, storage pool, Linux bridge and optional VLAN. Choose **DHCP** for an automatic address or **Static IPv4** to enter a free private address with its prefix, the gateway on that subnet and a reachable IPv4 DNS server. For example, a CT on `10.20.30.0/24` might use `10.20.30.40/24`, gateway `10.20.30.1` and DNS `10.20.30.53`. Use your own network values. Choose an address reserved for this CT or outside your DHCP pool. The wizard checks the format and rejects addresses assigned to the local host. It cannot verify that an address is unused on the rest of the LAN.

The defaults are one vCPU, 768 MiB of RAM, an 8 GiB disk and start on boot. The wizard looks for a Debian 13 or 12 standard template for your architecture and offers to download one if needed.

Type `CREATE <id>` to approve the listed download, creation and startup. You can retry a typo at this prompt. Enter cancels creation. If you cancel after creation or a later step fails, the container stays in place. Fix the problem, choose **Existing LXC**, check its ID and press Enter to continue. If using DHCP, reserve the address before configuring the proxy.

**If a download fails with “Temporary failure resolving”**, select the affected container in Proxmox. Check **Network → net0 → Edit** for the correct bridge, VLAN, IPv4 address and gateway. Under **DNS**, check that the resolver works from this network and can resolve your local Proxmox name. Apply any pending changes. From the host, replace `<id>` in `pct exec <id> -- getent hosts deb.debian.org registry.npmjs.org` with the CT number. When both names return addresses, retry with **Existing LXC**. The address provided during container creation configures the network interface. The later Atlas bind address controls where the web service listens.

**If DNS works as root but APT still fails**, check access as the download user inside the LXC.

```sh
stat -c '%a %U:%G %n' / /etc /etc/resolv.conf
runuser -u _apt -- cat /etc/resolv.conf
runuser -u _apt -- getent ahostsv4 deb.debian.org
```

Older Atlas installers could create a container with `/etc` set to `700`. This blocks other accounts from reading the resolver even if `resolv.conf` itself is readable. On a fresh Atlas CT with that exact root-owned directory mode, run `chmod 0755 /etc` **inside the container only**. Never use recursive chmod. Repeat the checks and run `apt-get -o APT::Update::Error-Mode=any update` before retrying setup.

**Using an existing container.** Use a trusted Debian 12, Debian 13 or Ubuntu 24.04 LXC with systemd and access to package sources. The host wizard copies the release and public cluster CA through `pct exec`. Git credentials, private keys, existing settings and target maps stay on the host. You don’t need Docker nesting, a privileged container or an SSH server in the LXC.

The installer asks before installing missing system tools. It uses Node.js 24 and npm if available. Otherwise it checks the official Node 24 Linux archive against the distribution’s SHA-256 manifest. npm installs locked dependencies with scripts disabled.

**Using Docker Compose.** Install Bash, Docker with Compose v2, curl, flock and OpenSSL. A Git checkout needs Git, and SSH-based downloads also need the OpenSSH client. To inspect the settings first, run `bash setup.sh --prepare`, edit `.env` and start with `docker compose up --build -d`.

## Connect the application

1. **Choose where Atlas listens.** The default port is `8787`. Native installs accept ports 1024 through 65535. Use `127.0.0.1` if the proxy shares Atlas’s host network. A separate container, including a Newt container, normally has its own loopback interface. For a remote proxy, bind to a private IPv4 address, restrict the port to that proxy and protect the connection with an encrypted tunnel.
2. **Enter the Atlas and Proxmox addresses.** The Atlas sign-in hostname is the new site you’ll open in a browser. The API host is **one Proxmox cluster member** reachable from Atlas. Atlas discovers the other nodes through that member. Keep the optional original Proxmox web link blank unless your browser uses a different URL. See the examples below.
3. **Verify Proxmox.** If you started setup on the Proxmox host, press Enter to use the supplied public cluster CA. If Proxmox uses a publicly trusted certificate, choose `system`. Otherwise copy the public CA as described below. Guided installs check the HTTPS hostname, issuer, port and API response before saving. They send no credentials and follow no redirects. Native installs also check with the Node runtime before starting the service. **Prepare only** and piped Compose input keep the offline configuration flow.
4. **Review features and start Atlas.** Choose **M** for machine power, settings and creation. Choose **A** for those plus consoles, Host Shell, snapshots, backups, uploads, network, firewall and service actions. Power and settings together allow owners to delete eligible stopped guests after typed confirmation. Use **4** to customize the list or **P** and **F** to toggle power and firewall editing individually. For [Browse VM](configuration.md#optional-vm-agent-access), review feature **17**. Node reboot and sudo stay off.
5. **Review host access on a fresh native install.** After Atlas starts, press **Enter** to review connections for files, container services and APT updates, or **S** to skip. From Proxmox, setup collects the public SSH fingerprint and container list for that node. From inside an LXC, follow the prompts to collect the public summary in a trusted host shell. Review the address, containers and sign-in choice. On an eligible primary node, **A** includes all listed eligible containers and connects at sign-in. Choose **C** to customize the list and use manual sign-in. Atlas does not save your SSH password.
6. **Connect the proxy.** The installer prints the local HTTP target. Create a separate HTTPS route for Atlas and protect the entire hostname, including both WebSocket paths. In Pangolin, create a protected resource, select your site, enter the printed target and restrict access to your administrators. You don’t need a Pangolin API key.
7. **Test from your browser.** Use the new HTTPS address. Sign in with `username@realm`, your Proxmox password and a code if prompted. Compare the inventory with Proxmox and open a console. The local health check confirms Atlas responded. Test the proxy’s access policy separately.

For manual configuration, see [Connect to Proxmox](configuration.md#connect-to-proxmox) and [Proxy and sessions](configuration.md#proxy-and-sessions).

### Which address goes where?

| Setting | Example | Who uses it |
| --- | --- | --- |
| Local HTTP target | `http://127.0.0.1:8787` | A proxy sharing Atlas’s network namespace |
| Atlas sign-in | `https://atlas.example.net` | Your browser, through the proxy |
| Proxmox API | `https://pve.home.arpa:8006` | Atlas, from inside its container |
| Proxmox web link | `https://proxmox.example.net` | Optional browser shortcut to the original Proxmox UI |

For the API, entering `pve.home.arpa` adds HTTPS and port `8006`. Include the port explicitly if it differs, even for `443`. Keep paths such as `/api2/json`, credentials, query strings and fragments out of all three HTTPS fields.

### Copy the public CA manually

For a native installation started inside the LXC, use a trusted **Proxmox host shell** to copy the public CA. Replace `123` with the Atlas container ID and choose an unused destination path.

```sh
pct push 123 /etc/pve/pve-root-ca.pem /root/pve-root-ca.pem
```

Enter `/root/pve-root-ca.pem` at the CA prompt inside that LXC. Alternatively, use `cat /etc/pve/pve-root-ca.pem` in the trusted host shell. Choose `paste`, paste the public certificate with both BEGIN and END lines, then enter `DONE` on its own line. Never copy a private key.

### If the connection check fails

- **Wrong certificate name.** Check the server certificate in the Proxmox host shell with `openssl x509 -in /etc/pve/local/pve-ssl.pem -noout -ext subjectAltName`. For a custom proxy certificate, inspect `/etc/pve/local/pveproxy-ssl.pem` instead. Use a listed DNS name, or an IP only if it is listed as an IP address. Choose **A** to correct the API address.
- **DNS or wrong route.** Check `getent hosts pve.home.arpa` inside the Atlas LXC. If the certificate name resolves to a public proxy, use local DNS to point that name to the Proxmox LAN IP. For a native LXC, a line such as `192.0.2.10 pve.home.arpa` in the container’s `/etc/hosts` also works. Replace both examples with your actual values. Confirm the port, usually TCP 8006, is reachable from Atlas. Choose **R** to retry.
- **Unknown issuer or expired certificate.** Check the system clock and certificate expiry. Choose **C** to provide the issuing CA. A private issuer trusted by the OS may need to be supplied explicitly for Node.
- **Redirect or unrelated login page.** Use the direct Proxmox API address. A separate browser URL can still go through the proxy. Choose **Q** to exit the connection check without saving.

## Enable controls on an existing installation

A fresh installation enables consoles and Host Shell, subject to Proxmox permissions. Updating Atlas keeps your existing settings. Even the owner needs the relevant feature enabled on the server.

For a wizard-managed installation, open a root shell **inside the Atlas LXC**. With Atlas 4.9.3 or later and Python 3, run the installed feature menu.

```sh
bash /opt/atlas/current/setup.sh --features
```

Toggle one switch or several together, for example `3 6 14` or `3,6,14`. The menu starts with your current settings. Press **Enter** to review changes or **Q** to cancel. Save open files and finish transfers first. Confirming restarts only Atlas, disconnects consoles and signs users out. Setup backs up `/etc/atlas.env` in a private directory under `/opt/atlas` and rolls back if the service health check fails.

| Choice | Setting | What enabling it allows |
| --- | --- | --- |
| 3 · Power controls | `ENABLE_POWER=1` | Users with Proxmox power permissions can start, gracefully shut down and reboot VMs and containers. Forced actions require an Atlas owner. |
| 6 · Machine settings | `ENABLE_MACHINE_SETTINGS=1` | Owners can change hardware settings. Combined with power controls, this also allows permanent deletion of eligible stopped guests. |
| 11 · Firewall changes | `ENABLE_FIREWALL_ADMIN=1` | Atlas owners with the necessary Proxmox permissions can use **Firewall → Add rule** and edit policies. Keep a recovery console available. |
| 14 · Create VMs and LXCs | `ENABLE_MACHINE_CREATE=1` | Owners can provision machines. Starting them from Atlas requires power controls. |
| 16 · Node reboot | `ENABLE_NODE_RESTART=1` | With power controls enabled, Atlas owners with Proxmox permission can restart an entire node after typed confirmation. This can interrupt every guest. Leave it off for guest-only controls. |
| 17 · Browse VM | `ENABLE_VM_EXPLORER=1` | Atlas owners can browse, edit and delete files in eligible VMs. The QEMU guest agent runs these operations with its own permissions, often root or SYSTEM. |

**Browse VM** defaults to off and asks for confirmation before enabling. Enable the QEMU guest agent for each VM in Proxmox and ensure it runs inside the guest. The Proxmox account and agent must allow execution and status queries. Linux guests need `/usr/bin/python3`. Windows guests need a Windows OS type in Proxmox and `powershell.exe`. Protected VMs and templates remain excluded. This works independently of host SSH, uploads and the separate **By path** option. See [VM agent access](configuration.md#optional-vm-agent-access) for limits.

The menu requires a separate `ALLOW REBOOT` confirmation when enabling node reboot or reactivating it through power controls. Changing a switch never reboots a node. After the Atlas restart, sign in again.

For a custom systemd installation, edit the switches in the service's environment file and restart Atlas. Keep one entry per setting.

For Compose, edit the same switches in the project’s `.env` and run `docker compose up -d --force-recreate atlas`. Sign in again. Protected machine IDs, locks, templates and Proxmox permissions can still restrict individual actions. Enabling the controls alone does not restart machines or modify firewall rules.

## Native service paths

| What you need | Location or command inside the LXC |
| --- | --- |
| Settings | `/etc/atlas.env` |
| Active release | `/opt/atlas/current` |
| Public certificates | `/opt/atlas/certs` |
| Private state | `/var/lib/atlas` |
| Status and recent logs | `systemctl status atlas` and `journalctl -u atlas -n 50` |
| Apply settings | `systemctl restart atlas` |

**Package checks, host services and files** use an optional [host connection](configuration.md#additional-nodes-in-the-same-cluster). After updating, open **Preferences → Access & setup → File access → Setup guide**. As root in the updated Atlas checkout on the Proxmox host running the Atlas container, run the following. You can append the Atlas CTID, for example `bash setup.sh --host-access 111`.

```sh
bash setup.sh --host-access
```

On wizard-managed installations you can use the installed helper **inside the Atlas LXC** instead. Older [standalone installations](configuration.md#additional-nodes-in-the-same-cluster) use the project command above.

```sh
bash /opt/atlas/current/setup.sh --host-access
```

**Copy & open** copies the visible command and opens the indicated shell when available. Review the destination before pasting. The setup command runs on the host of the Atlas LXC, while the public summary comes from the node you want to add. With multiple registered Atlas IDs, verify the intended container yourself. If the button only says **Copy**, use the Proxmox console on the named machine. For disabled controls, open **Preferences → More setup options** and choose **Disabled · Setup**.

On existing nodes you can change sign-in or enable owner-only read access to the Atlas container. Select the saved node and paste a fresh public host summary to find additional containers. Choose the new IDs to approve. For a different host choose **N**. Before saving, finish transfers and save your edits. Restarting Atlas closes consoles and signs everyone out.

For older installations or to review the helper source, you can also prepare a trusted checkout. Use Git and an OpenSSH client with signature support. Replace `vX.Y.Z` with the trusted release tag that includes these helpers. When the [release checker](updates.md#optional-release-notifications) has already installed its trusted signer file, verify the tag before checking it out.

```sh
(
  set -e
  cd /root
  git clone --no-checkout https://github.com/parallastic/atlas-proxmox.git atlas-tools
  cd atlas-tools
  tag=refs/tags/vX.Y.Z
  git -c gpg.ssh.allowedSignersFile=/etc/atlas-release/allowed_signers \
      -c gpg.minTrustLevel=fully verify-tag "$tag"
  git checkout --detach "$tag"
)
```

After successful verification, enter `/root/atlas-tools` and review the scripts. If the signer file is unavailable, transfer the source from an independently verified signed checkout instead. Keep credentials, settings and target maps out of that transfer. For a custom installation, use the [manual target map](configuration.md#file-access-target-map).

# Run the dashboard

If you used the wizard, your service is already configured. For a manual install, [configure the Proxmox connection](configuration.md#connect-to-proxmox) and run the commands below from the directory containing `server.mjs`.

## Docker Compose

```sh
mkdir -p certs
docker compose up --build -d
```

Without a custom binding, Compose publishes port 8787 on the host’s loopback interface. Atlas runs as the unprivileged `node` user with a read-only root filesystem. A named volume provides private temporary upload space under `/var/lib/atlas/uploads`. The `certs/` directory is mounted read-only.

## Local tests

Run `node --test test/*.mjs` and `python3 -IB test/release-helper.py` from an installed source checkout on Linux with Node.js 24, Python 3, OpenSSL, Git and OpenSSH client tools. The SSH fixtures create disposable host keys with `ssh-keygen`. They run on loopback without using your SSH account. Run `python3 test/release-helper.py` separately to test release checks, staging and rollback with local fixtures.

## Node.js 24 on Linux

```sh
npm ci --omit=optional --ignore-scripts
node --env-file=.env server.mjs
```

The lockfile pins noVNC, xterm.js with its fit and search add-ons, JetBrains Mono, ssh2 and ws. Atlas serves the console modules, styles and fonts locally. The server defaults to `127.0.0.1:8787`. Stop it with Ctrl+C.

# Stop or share Atlas

To stop the dashboard, remove its new proxy route and run `docker compose down` or stop the Node process. For a native install, use `systemctl stop atlas` inside the LXC. The original Proxmox route remains independent.

Share the clean ZIP. Exclude the live `.env`, CA certificates, SFTP target map, logs, local dependencies and volume data from any copy you assemble yourself. Each installation uses its own hosts and accounts. Keep `LICENSE-Lucide.txt` alongside the bundled icons.
