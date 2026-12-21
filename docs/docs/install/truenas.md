---
sidebar_position: 80
title: TrueNAS
---

# Installing Frameleaf on TrueNAS (Community)

:::note[Install via Custom App YAML]
This guide is community-contributed. Frameleaf is not listed in the TrueNAS Apps catalog—catalog community apps install other software, not Frameleaf. Deploy Frameleaf as a **Custom App** using the official Compose file instead.
:::

:::warning[Minimum TrueNAS version]
Instructions below target **TrueNAS Community Edition 24.10.2.2 (Electric Eel)** and newer, which run apps on Docker. Upgrade older TrueNAS releases first after reviewing the [TrueNAS Release Notes](https://www.truenas.com/docs/softwarereleases/).
:::

## 1. Create ZFS datasets and permissions

Follow TrueNAS's [dataset creation guide](https://www.truenas.com/docs/scale/scaletutorials/storage/datasets/datasetsscale/) to create two datasets—for example under one parent dataset `frameleaf`:

- `/mnt/tank/frameleaf/data` — stores uploaded media, thumbnails, and backups
- `/mnt/tank/frameleaf/pgData` — stores the PostgreSQL 19 cluster

:::info[Required dataset ownership]

- Create the parent `frameleaf` dataset with the **Generic** preset.
- Create `data` with the **Apps** preset so the default app user (`apps`, UID `568` / GID `568`) receives **modify** permission automatically. If you run Frameleaf under a different UID/GID, keep **Generic** and grant **modify** permission to that account.
- Create `pgData` with the **Generic** preset and assign ownership to user `netdata` (UID `999`) so PostgreSQL can initialize and start.
  :::

:::tip[SSD placement]
Put `pgData` on an SSD pool for responsive search and timeline browsing. Advanced setups can optionally place thumbnails on SSD storage as well.
:::

:::warning[ACL mode for SMB/NFSv4 shares with storage templates]
Skip this note if you used the **Apps** preset without network-share ACLs. When `data` uses `SMB/NFSv4` ACLs and you enable a [storage template](/administration/storage-template.mdx), moving uploads into `library/` invokes `chmod`, which requires **ACL Mode** set to `Passthrough` ([TrueNAS permissions reference](https://www.truenas.com/docs/scale/scaletutorials/datasets/permissionsscale/)). Under **Datasets**, edit your library dataset → **Advanced Options** → set **ACL Type** to `SMB/NFSv4` if greyed out → set **ACL Mode** to `Passthrough` → **Save**.
:::

## 2. Deploy Frameleaf via Custom App YAML

1. Download [`docker-compose.yml`](https://github.com/Frameleaf/frameleaf-app/releases/latest/download/docker-compose.yml) and [`example.env`](https://github.com/Frameleaf/frameleaf-app/releases/latest/download/example.env) from the latest [Frameleaf release](https://github.com/Frameleaf/frameleaf-app/releases).
2. In `docker-compose.yml`, substitute `${UPLOAD_LOCATION}` with your `data` dataset path (e.g., `/mnt/tank/frameleaf/data`) and `${DB_DATA_LOCATION}` with your `pgData` dataset path (e.g., `/mnt/tank/frameleaf/pgData`).
3. Because TrueNAS Custom Apps do not load `.env` files, delete all `env_file` entries (both `.env` on the server and optional `.env.ml` on the ML service). Copy needed variables from `example.env` (at minimum `DB_PASSWORD`, `DB_USERNAME`, and `DB_DATABASE_NAME` with a strong password of your own) into `frameleaf-server`'s `environment:` block, and replace every remaining `${...}` placeholder across `database` and image tags (replacing `${FRAMELEAF_VERSION:-latest}` with the release tag). Do **not** pass database credentials to `frameleaf-machine-learning`.
4. Open **Apps → Discover Apps**, open the menu beside **Custom App**, and select **Install via YAML**.
5. Name the app (for example `frameleaf`), paste your edited YAML, and click **Save**.
6. Once running, browse to `http://<truenas-ip>:2283` and complete [Post Installation](/install/post-install.mdx).

To upgrade later, read the [upgrade notes](/install/upgrading.md), fetch the new release's `docker-compose.yml`, apply the same substitutions, and replace the Custom App YAML.
