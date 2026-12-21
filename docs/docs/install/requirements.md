---
sidebar_position: 10
title: Requirements
---

# System Requirements

Review these hardware, operating system, and Docker prerequisites before deploying Frameleaf.

## Host hardware and operating system

- **Operating system** — a 64-bit Linux distribution (such as Debian or Ubuntu) is strongly recommended.
  - Running Docker on Windows or macOS introduces extra filesystem and networking layers and offers limited troubleshooting options; if required, use [Docker Desktop for Windows](https://docs.docker.com/desktop/install/windows-install/) (or [WSL 2](https://docs.docker.com/desktop/wsl/)) or [Docker Desktop for Mac](https://docs.docker.com/desktop/install/mac-install/).
  - Full virtual machines work well. Running Docker inside LXC containers is [discouraged by Proxmox](https://pve.proxmox.com/wiki/Linux_Container) and unsupported if issues arise—prefer a dedicated VM.
- **Memory (RAM)** — minimum **6 GB**, recommended **8 GB or more**. On 4 GB hosts, disable machine-learning features to keep uploads responsive.
- **Processor (CPU)** — minimum **2 cores**, recommended **4+ cores** on `amd64` or `arm64`.
  - On `amd64`, the machine-learning container requires at least [`x86-64-v2`](https://en.wikipedia.org/wiki/X86-64#Microarchitecture_levels) (most CPUs released since ~2012). Inside a hypervisor, expose a [compatible VM CPU type](https://pve.proxmox.com/pve-docs/chapter-qm.html#_qemu_cpu_types) such as `host` or `x86-64-v2-AES`.
- **Storage** — a POSIX filesystem supporting Unix ownership and permissions (`ext4`, `ZFS`, `XFS`, `Btrfs`, `APFS`). Budget roughly 10–20% extra capacity above your original media size for thumbnails and transcoded playback copies.

:::tip[PostgreSQL 19 storage and memory]
Keep `DB_DATA_LOCATION` on local SSD storage—never on an SMB/NFS network share. Typical database footprints are 1–3 GB, and if you apply Docker memory limits, allocate at least 2 GB of RAM to PostgreSQL.
:::

## Container runtime

Frameleaf requires [Docker](https://docs.docker.com/get-started/get-docker/) with the **Docker Compose v2 plugin** (**v2.24.4 or newer**, required for optional `.env.ml` loading and `!override` tags in `docker-compose.ml-isolated.yml`):

- **Docker Engine** — recommended for Linux servers and WSL 2.
- **Docker Desktop** — available for Windows and macOS (not recommended on Linux).

Both installers bundle Compose v2, or you can [install the Compose plugin standalone](https://docs.docker.com/compose/install/). Always invoke `docker compose` (with a space)—legacy `docker-compose` v1 is [retired](https://docs.docker.com/retired/#docker-compose-v1-replaced-by-compose-v2) and incompatible with Frameleaf's Compose files.

## Windows and WSL 2 database volume note

<details>
<summary>Using a named Docker volume for PostgreSQL on Windows</summary>

PostgreSQL (`DB_DATA_LOCATION`) requires POSIX ownership and permission semantics and fails on NTFS, exFAT, FAT32, or Windows host folders mounted under `/mnt/...` inside WSL 2. Switch `DB_DATA_LOCATION` to a named Docker volume instead:

```diff title=".env"
- DB_DATA_LOCATION=./postgres
+ DB_DATA_LOCATION=pgdata
```

Declare the named volume at the bottom of `docker-compose.yml`:

```diff title="docker-compose.yml"
 volumes:
   model-cache:
+  pgdata:
```

</details>
