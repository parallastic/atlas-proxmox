[← Atlas](../README.md)

# Install on your own network

Read [Privacy and access](access.md) before exposing a port. For an existing installation, use the [update guide](updates.md).

If you already run Proxmox, the simplest place to start is the **Proxmox host shell**. The wizard can create a dedicated unprivileged container or install into one you already have. Atlas runs inside the container. Keep your original Proxmox address available for recovery.

Before you start, have your Proxmox API address, a separate HTTPS hostname for Atlas and access to your reverse proxy. The API address must match the name on the Proxmox certificate. You can use the inventory and consoles without setting up SSH. File access, service checks and administrative actions have separate controls.

## Get Atlas

This repository is private. If you have access, clone it on the machine where you’ll run setup.

```sh
git clone https://github.com/parallastic/atlas-proxmox.git
cd atlas-proxmox
```

There are two other ways to get the source.

- **Read-only clone.** Ask the repository owner for `Atlas-Join.sh`. Review it and run `bash Atlas-Join.sh` in a directory you own. It creates a local GitHub download key. Send the owner only the printed public line to register under **Settings → Deploy keys** with write access off. Keep the private key and passphrase on your machine. The script offers to clone Atlas and start setup.
- **Source ZIP.** Extract the archive and enter its directory. You can install without a GitHub account or key. The first install still needs network access for dependencies. Git-based updates require a clone.

## Run setup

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

## Connect the application

1. **Choose where Atlas listens.** The default port is `8787`. Native installs accept ports 1024 through 65535. Use `127.0.0.1` if the proxy shares Atlas’s host network. A separate container, including a Newt container, normally has its own loopback interface. For a remote proxy, bind to a private IPv4 address, restrict the port to that proxy and protect the connection with an encrypted tunnel.
2. **Set the two addresses.** Enter the HTTPS hostname users will visit, such as `atlas.example.net`, then the Proxmox API address, such as `https://pve.lan:8006`. Atlas must be able to resolve the API address. An optional third address controls where the **Proxmox VE** link opens.
3. **Verify the API certificate.** From the Proxmox host, press Enter to use the supplied public cluster CA or choose `system` for a publicly trusted issuer. For manual setup, supply the public certificate path or run `cat /etc/pve/pve-root-ca.pem` in a trusted host shell. Choose `paste`, include the BEGIN and END lines, then enter `DONE` on its own line. Never copy a private key.
4. **Review features and start Atlas.** Enable only the actions you intend to use. The installer prints the local HTTP target. Create a separate HTTPS route for Atlas and protect the entire hostname, including both WebSocket paths. In Pangolin, create a protected resource, select your site, enter the printed target and restrict access to your administrators. You don’t need a Pangolin API key.
5. **Test from your browser.** Use the new HTTPS address. Sign in with `username@realm`, your Proxmox password and a code if prompted. Compare the inventory with Proxmox and open a console. The local health check confirms Atlas responded. Test the proxy’s access policy separately.

For manual configuration, see [Connect to Proxmox](configuration.md#connect-to-proxmox) and [Proxy and sessions](configuration.md#proxy-and-sessions).

## Native service paths

| What you need | Location or command inside the LXC |
| --- | --- |
| Settings | `/etc/atlas.env` |
| Active release | `/opt/atlas/current` |
| Public certificates | `/opt/atlas/certs` |
| Private state | `/var/lib/atlas` |
| Status and recent logs | `systemctl status atlas` and `journalctl -u atlas -n 50` |
| Apply settings | `systemctl restart atlas` |

The file and node setup scripts target Compose. For native file access, follow the [target map instructions](configuration.md#file-access-target-map), set `SFTP_TARGETS_FILE=./certs/targets.json` in `/etc/atlas.env` and place the map at `/opt/atlas/certs/targets.json`. The service account must be able to read it. Keep secrets out of the map. Generate any optional sudo installer from a trusted checkout with Node 24 or Compose.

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
