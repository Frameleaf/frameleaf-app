---
sidebar_position: 70
title: Unraid
---

# Installing Frameleaf on Unraid (Community)

:::note[Community guide]
This guide is community-maintained and provided for convenience. Unraid Community Apps templates deploy other software rather than Frameleaf—install Frameleaf through [Docker Compose Manager](https://forums.unraid.net/topic/114415-plugin-docker-compose-manager/) instead.
:::

## Prerequisites

- Verified on Unraid `v6.12.10` with the [Docker Compose Manager](https://forums.unraid.net/topic/114415-plugin-docker-compose-manager/) plugin installed.
- An Unraid user share prepared for your photo and video library.
- A CPU supporting AVX instructions (hosts lacking AVX, such as older T610 CPUs, have [reported startup crashes](https://forums.unraid.net/topic/130006-errortraps-traps-node27707-trap-invalid-opcode-ip14fcfc8d03c0-sp7fff32889dd8-more/#comment-1189395)).

Always pull Compose files and images from a published [Frameleaf release](https://github.com/Frameleaf/frameleaf-app/releases) paired with a fresh canonical PostgreSQL 19 data directory. To bring in a supported source library, follow the [one-time offline importer](/administration/import-immich.md) using verified copies. When upgrading an existing Frameleaf stack, keep the same stack name, `.env`, database folder, and media paths (`frameleaf_*` container names).

## Installation steps

1. Open **Plugins → Compose.Manager** and click **Add New Stack**.
2. Enter **Frameleaf** as the stack label and click **OK**.
3. Click the gear icon next to **Frameleaf** and pick **Edit Stack → Compose File**.
4. Clear any placeholder text and paste [`docker-compose.yml`](https://github.com/Frameleaf/frameleaf-app/releases/latest/download/docker-compose.yml) from the latest Frameleaf release.
   - *Unraid v6.12.x note:* Docker Engine `24.0.9` predates Docker v25's `start_interval` healthcheck key; comment out `start_interval` and `start_period` under `database` so the stack starts cleanly (the first health check will simply run after the regular `interval`).

<details>
<summary>Connecting to an external PostgreSQL 19 server instead of the bundled database</summary>

Provision a dedicated database per [standalone PostgreSQL requirements](/administration/postgres-standalone) (PostgreSQL 19 + `pgvector`, fresh empty database), then adjust `docker-compose.yml`:

- Comment out the entire `database:` service block through its `restart:` line.
- Comment out `- database` under `depends_on:` on every referencing service (and comment out `depends_on:` itself if no dependencies remain).
- Comment out any unused database volume declaration:

<img
  src={require('./img/unraid04.webp').default}
  width="20%"
  alt="Commenting out database volume in Unraid Compose editor"
/>

</details>

5. Click **Save Changes** (leave stack UI labels empty and confirm **OK**).
6. Reopen the gear menu for **Frameleaf → Edit Stack → Env File** and paste [`example.env`](https://github.com/Frameleaf/frameleaf-app/releases/latest/download/example.env). Before saving, update:
   - `UPLOAD_LOCATION` — set to an absolute path inside your media share (for example, `/mnt/user/images/frameleaf`, verified with `pwd` in the terminal).
   - `DB_DATA_LOCATION` — point to a local cache/appdata share such as `/mnt/user/appdata/postgresql/data` after creating the folder (`mkdir -p /mnt/user/appdata/postgresql/data`). Leaving the default relative path writes under `/boot/config/plugins/compose.manager/...`, which lacks PostgreSQL permissions and causes a restart loop.

<details>
<summary>Environment variables for an external PostgreSQL 19 server</summary>

Set `DB_HOSTNAME`, `DB_PORT`, `DB_USERNAME`, `DB_PASSWORD`, and `DB_DATABASE_NAME` to point at your dedicated database configured under [standalone PostgreSQL requirements](/administration/postgres-standalone).

</details>

7. Click **Save Changes**, then select **Compose Up** and wait until the log popup prints `Connection Closed` (initial image pulls can take several minutes), then click **Done**.
8. Open Unraid's **Docker** tab, locate `frameleaf_server`, and visit the mapped `IP:PORT` shown beside it (for example, `172.18.0.7:2283/TCP ↔ 192.168.0.25:2283` opens at `http://192.168.0.25:2283`).

<details>
<summary>Optional: grouping containers with the Unraid FolderView plugin</summary>

Under the **Docker** tab, click **New Folder**, name it `Frameleaf`, set the icon URL to `https://raw.githubusercontent.com/Frameleaf/frameleaf-app/refs/heads/main/web/static/favicon.png`, toggle on each Frameleaf container, and click **Submit**.

</details>

:::tip[First-run setup]
Proceed to [Post Installation](/install/post-install.mdx) to create your admin user and configure backups.
:::

## Upgrading on Unraid

:::danger[Review upgrade requirements first]
Always read the [general upgrade guide](/install/upgrading.md) and the release notes for the target version before updating.
:::

Because Compose Manager stacks operate outside Unraid's native Docker template manager, Unraid's Docker tab permanently shows an *update ready* badge on Compose containers—ignore that indicator and upgrade when Frameleaf announces a new release:

1. Open the **Docker** tab and scroll to the Compose Manager section.
2. Click **Update Stack** beside **Frameleaf** (do **not** click **Compose Down** beforehand).
3. Wait for the progress popup to finish pulling and restarting every container and display `Connection Closed`, then click **Done**.
4. Open the Frameleaf web UI and verify the reported server version matches the new release.
