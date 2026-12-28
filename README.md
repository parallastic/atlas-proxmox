<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/atlas-dark.svg">
    <img src="docs/images/atlas-light.svg" width="210" alt="Atlas">
  </picture>
</p>

<p align="center">A self-hosted dashboard for Proxmox VE. Keep your shells, files and VM desktops in one tab.</p>

<p align="center">
  <a href="docs/install.md">Install</a> &nbsp;·&nbsp;
  <a href="docs/guide.md">User guide</a> &nbsp;·&nbsp;
  <a href="docs/configuration.md">Configuration</a> &nbsp;·&nbsp;
  <a href="docs/updates.md">Updates</a>
</p>

![Atlas overview with node performance, recent tasks and a sample cluster](docs/images/overview.webp)

<p align="center">
  <a href="docs/images/consoles.webp"><img src="docs/images/consoles.webp" width="32%" alt="Grafana shell beside its dashboard files"></a>
  <a href="docs/images/startup.webp"><img src="docs/images/startup.webp" width="32%" alt="Startup order with Pi-hole and TrueNAS first"></a>
  <a href="docs/images/health.webp"><img src="docs/images/health.webp" width="32%" alt="Backup coverage and the last Jellyfin backup"></a>
</p>

<p align="center"><sub>Consoles and files &nbsp; · &nbsp; Startup order &nbsp; · &nbsp; Backups<br>Sample data only. Select an image to enlarge it.</sub></p>

## New in 5.0

Compare memory and disk growth on **Overview**, open machine actions with **Ctrl+K**, and save groups and file layouts. The [editor](docs/guide.md#editing-code) highlights code locally and previews changes before saving. [Package updates](docs/guide.md#package-updates) can target selected containers or verified security upgrades. [Check a release](qa/README.md) using simulated hosts in Chromium and Firefox.

## Get started

Run Atlas alongside Proxmox on a separate HTTPS address. Sign in with your Proxmox account. SSH is optional for inventory and consoles.

From a [trusted copy of Atlas](docs/install.md#get-atlas), run the wizard in the Proxmox host shell or a dedicated Linux container.

```bash
bash setup.sh
```

The wizard can create an unprivileged LXC or use an existing one. Keep the original Proxmox address for recovery and [review access settings](docs/access.md) before connecting a reverse proxy.

[Latest release](https://github.com/parallastic/atlas-proxmox/releases/latest) · [MIT license](LICENSE) · [Icon credits](LICENSE-Lucide.txt)
