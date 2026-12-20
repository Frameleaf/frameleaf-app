---
sidebar_position: 20
title: Install Script
---

# Quick-Start Install Script (Experimental)

:::caution[Not recommended for production]
The bootstrap script is experimental and intended for quick evaluation. For production servers, follow the [Docker Compose installation guide](/install/docker-compose.mdx).
:::

## Prerequisites

Verify your server satisfies the [System Requirements](/install/requirements). The install script runs on Linux hosts with Docker and Docker Compose v2 already installed.

## Running the script

Execute the following command from the parent directory where you want Frameleaf installed:

```bash
curl -o- https://raw.githubusercontent.com/Frameleaf/frameleaf-app/refs/heads/main/install.sh | bash
```

The bootstrapper automatically:

1. Downloads [`docker-compose.yml`](https://github.com/Frameleaf/frameleaf-app/releases/latest/download/docker-compose.yml) and [`example.env`](https://github.com/Frameleaf/frameleaf-app/releases/latest/download/example.env) from the latest [Frameleaf release](https://github.com/Frameleaf/frameleaf-app/releases).
2. Creates `./frameleaf-app` relative to your working directory for library storage and starts the Compose stack.

Once started, open Frameleaf at `http://<machine-ip-address>:2283`.

:::tip[Next steps]
Continue with the [Post-Installation guide](/install/post-install.mdx) to register your admin account and connect your devices.
:::
