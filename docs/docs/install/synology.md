---
sidebar_position: 85
title: Synology
---

# Installing Frameleaf on Synology DSM (Community)

:::note[Community guide]
This Docker Compose walkthrough for Synology Container Manager is community-maintained and provided for convenience. Direct Synology-specific questions to Synology community channels.
:::

Deploy Frameleaf on DSM using Synology's **Container Manager** package from Package Center (see [Synology's Container Manager documentation](https://kb.synology.com/en-us/DSM/help/ContainerManager/docker_desc?version=7)).

## Step 1: prepare folders and release files

Create a dedicated project directory under `./docker/frameleaf` with two subdirectories for PostgreSQL 19 and your media library:

- `./docker/frameleaf/postgres19`
- `./docker/frameleaf/library`

Download [`docker-compose.yml`](https://github.com/Frameleaf/frameleaf-app/releases/latest/download/docker-compose.yml) and [`example.env`](https://github.com/Frameleaf/frameleaf-app/releases/latest/download/example.env) from the latest Frameleaf release, upload both into `./docker/frameleaf`, and rename `example.env` to `.env`. (If editing directly inside DSM File Station, temporarily name the file `example.txt` so **Open with Text Editor** appears, then rename it back to `.env` after saving.)

## Step 2: customize `.env`

Configure your storage paths, timezone, and database password following [Docker Compose Step 2](/install/docker-compose#step-2---populate-the-env-file-with-custom-values), then continue below.

## Step 3: create the Container Manager project

1. Launch **Container Manager**, choose **Project** in the sidebar, and select **Create**.

![Container Manager Create Project](../../static/img/synology-container-manager-create-project.png)

2. Enter a **Project name** such as `frameleaf` and set **Path** to `./docker/frameleaf`. Confirm **OK** when prompted to import the existing `docker-compose.yml`.

![Container Manager Set Path](../../static/img/synology-container-manager-set-path.png)

3. Retain the canonical PostgreSQL 19 image and parent data mount from the release Compose file, skip the Web Station portal prompt, and finish the wizard to build and launch the stack.
4. Once running, open **Container**, right-click `frameleaf_server`, select **Details**, and record the container's **IP Address** under **Network** for the firewall step below.

## Step 4: allow container traffic in DSM Firewall {#step-4---configure-firewall-settings}

Open **Control Panel → Security → Firewall** and select **Edit Rules**:

![Synology Firewall rules](../../static/img/synology-firewall-rules.png)

Add two allow rules:

1. A **Source IP** rule permitting the `frameleaf_server` container IP recorded in Step 3:

![Container source IP firewall rule](../../static/img/synology-ipaddress-firewall-rule.png)

2. A **Ports** rule permitting TCP port `2283` (or your customized host port):

![Port 2283 firewall rule](../../static/img/synology-custom-port-firewall-rule.png)

## Next steps

Complete [Post Installation](/install/post-install.mdx) and review the [upgrade guide](/install/upgrading.md).

<details>
<summary>Upgrading Frameleaf in Container Manager</summary>

1. **Back up first** — verify current backups of your database and media paths from `.env` (you do not need to delete files inside `./docker/frameleaf` unless release notes specify otherwise).
2. **Read release notes** — review [Frameleaf releases](https://github.com/Frameleaf/frameleaf-app/releases) before pulling new images.
3. **Stop and clean old containers** — open **Container Manager → Project**, select your Frameleaf project, click **Stop**, then select **Action → Clean**, and remove stale images under **Image → Remove Unused Images**.
4. **Rebuild the project** — return to **Project**, choose Frameleaf, and select **Action → Build** to pull and start the updated images.
5. **Refresh the firewall IP if needed** — without a pinned bridge subnet, rebuilding may assign `frameleaf_server` a new container IP (causing the container to exit shortly after launch). Check **Container → `frameleaf_server` → General → Network** and update the DSM Firewall rule accordingly, or configure a [fixed subnet](#set-fixed-subnet) below.

![Checking mismatched firewall rules](../../static/img/synology-fw-rules.png)

![Editing container IP in Synology Firewall](../../static/img/synology-fw-ipedit.png)

</details>

<details id="set-fixed-subnet">
<summary>Pinning a fixed Docker subnet</summary>

Assigning a static bridge subnet prevents container IPs from shifting across upgrades:

1. Inspect `frameleaf_server` under **Container → General → Network** to view its current **IP address** and **Gateway**.
2. Append a named bridge network to `docker-compose.yml` (adjusting the CIDR if your NAS already uses `172.20.0.0/16`):

```yaml
networks:
  frameleaf-network:
    driver: bridge
    ipam:
      config:
        - subnet: 172.20.0.0/16
          gateway: 172.20.0.1
```

3. Attach `frameleaf-network` to `frameleaf-server`, `frameleaf-machine-learning`, and `database`:

```yaml
services:
  frameleaf-server:
    networks:
      - frameleaf-network

  frameleaf-machine-learning:
    networks:
      - frameleaf-network

  database:
    networks:
      - frameleaf-network
```

4. Save and rebuild the project, then update your DSM Firewall rules if the subnet changed (see [Step 4](#step-4---configure-firewall-settings)).

</details>
