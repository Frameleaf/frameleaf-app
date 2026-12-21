---
title: Devcontainers
description: Develop Frameleaf inside a reproducible Docker-based Dev Container locally or in GitHub Codespaces.
sidebar_position: 3
---

# Developing with Dev Containers

Dev Containers spin up a reproducible Frameleaf development stack—Node.js server, SvelteKit web client, PostgreSQL 19, and Python ML—inside Docker on macOS, Linux, Windows, or GitHub Codespaces.

[![Open in GitHub Codespaces](https://github.com/codespaces/badge.svg)](https://codespaces.new/Frameleaf/frameleaf-app/)

For background on the specification, see [GitHub's introduction to Dev Containers](https://docs.github.com/en/codespaces/setting-up-your-project-for-codespaces/adding-a-dev-container-configuration/introduction-to-dev-containers).

## Prerequisites {#prerequisites}

- **Docker Desktop** (current release) for [macOS](https://docs.docker.com/desktop/install/mac-install/), [Windows with WSL2](https://docs.docker.com/desktop/install/windows-install/), or [Linux](https://docs.docker.com/desktop/install/linux-install/)
- **Visual Studio Code** with the [Dev Containers extension](https://marketplace.visualstudio.com/items?itemName=ms-vscode-remote.remote-containers)
- **Git** installed on the host
- At least **8 GB RAM** (**16 GB** recommended) and **20 GB** free disk space

:::tip Other Dev Container clients
Beyond VS Code, you can open `.devcontainer/` with:

- **Local tools:** [IntelliJ IDEA](https://www.jetbrains.com/help/idea/connect-to-devcontainer.html), [nvim-remote-containers](https://github.com/jamestthompson3/nvim-remote-containers), [lsp-docker (Emacs)](https://github.com/emacs-lsp/lsp-docker), or the [DevContainer CLI](https://github.com/devcontainers/cli).
- **Hosted workspaces:** [GitHub Codespaces](https://github.com/features/codespaces) or [Gitpod](https://www.gitpod.io).
- **Self-hosted runners:** [Coder](https://coder.com) or [DevPod](https://devpod.sh) (see [DevPod quick start](#quick-start-guide-for-devpod-with-docker)).
  :::

## Included Services {#dev-container-services}

| Component        | Service / Container          | Role                                                      | Forwarded Ports                                                                 |
| ---------------- | ---------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Server & Web     | `frameleaf-server`           | Runs API server and SvelteKit dev server with live reload | `2283` (API)<br/>`3000` (Web)<br/>`9230` (Workers Debug)<br/>`9231` (API Debug) |
| Database         | `database`                   | PostgreSQL 19 with `pgvector`                             | `5432`                                                                          |
| Machine Learning | `frameleaf-machine-learning` | Python ONNX inference service                             | `3003`                                                                          |

## First-Time Setup {#getting-started}

### 1. Clone the Repository {#step-1-clone-the-repository}

```bash
git clone https://github.com/Frameleaf/frameleaf-app.git
cd frameleaf-app
```

### 2. Export Shell Environment Variables {#step-2-configure-environment-variables}

Unlike the manual Docker Compose workflow, Dev Containers read configuration from your host shell environment rather than `.env` files so cloud workspaces boot cleanly with zero manual edits.

:::important Persisting uploads and database state on the host
To map uploads and PostgreSQL data to a host folder instead of named Docker volumes, export `UPLOAD_LOCATION` in your shell before opening VS Code:

```bash
# Single session
export UPLOAD_LOCATION=/opt/dev_upload_folder

# Or persist across sessions in ~/.bashrc / ~/.zshrc
echo 'export UPLOAD_LOCATION=/opt/dev_upload_folder' >> ~/.bashrc
source ~/.bashrc
```

:::

### 3. Open the Dev Container {#step-3-launch-the-dev-container}

:::tip Avoid "Clone Repository in a Container Volume"
Because the dev stack compiles native media libraries directly from `server/Dockerfile.dev` and `server/base-image/`, clone to your host filesystem first instead of using VS Code's _Clone Repository in a Container Volume_ action.
:::

- **VS Code Command Palette:** Open the repository folder, press `F1` (`Cmd/Ctrl+Shift+P`), run **Dev Containers: Rebuild and Reopen in Container**, and choose **Backend, Frontend and ML**. Initial builds take several minutes.
- **VS Code notification prompt:** Click **Reopen in Container** when prompted upon opening the folder.
- **CLI:** Launch headless via `devcontainer up --workspace-folder .`.

## Environment Configuration Reference {#environment-variable-details}

`.devcontainer/devcontainer.json` forwards host variables with fallback defaults:

```json
"remoteEnv": {
  "UPLOAD_LOCATION": "${localEnv:UPLOAD_LOCATION:./library}",
  "DB_PASSWORD": "${localEnv:DB_PASSWORD:postgres}",
  "DB_USERNAME": "${localEnv:DB_USERNAME:postgres}",
  "DB_DATABASE_NAME": "${localEnv:DB_DATABASE_NAME:frameleaf}"
}
```

### Storage Mounting Behavior {#upload-location-path-resolution}

- **When `UPLOAD_LOCATION` is unset:** Docker mounts named volumes `upload-devcontainer-volume` and `postgres19-devcontainer-volume`.
- **When `UPLOAD_LOCATION` is set:** Relative paths resolve against `docker/` (for example `./library` resolves to `<repo-root>/docker/library`), mounted via `.devcontainer/server/container-compose-overrides.yml`:

```yaml
- ${UPLOAD_LOCATION}/photos:/data
- ${UPLOAD_LOCATION}/postgres19:/var/lib/postgresql
```

### Database Defaults {#database-configuration}

| Variable           | Default     | Purpose              |
| ------------------ | ----------- | -------------------- |
| `DB_PASSWORD`      | `postgres`  | PostgreSQL password  |
| `DB_USERNAME`      | `postgres`  | PostgreSQL superuser |
| `DB_DATABASE_NAME` | `frameleaf` | Target database name |

Export overrides in your shell profile (`~/.bashrc` or `~/.zshrc`) and reload the shell before rebuilding:

```bash
export UPLOAD_LOCATION=./library
export DB_PASSWORD=your_password
export DB_USERNAME=your_username
export DB_DATABASE_NAME=your_database
```

## Git Credentials and Signing {#git-configuration}

To forward SSH keys into the container, start `ssh-agent` on the host and add your key before launching VS Code:

```bash
eval "$(ssh-agent -s)"
ssh-add ~/.ssh/id_rsa
```

VS Code forwards the agent socket automatically—see [VS Code Git credential sharing](https://code.visualstudio.com/remote/advancedcontainers/sharing-git-credentials) and [GitHub SSH commit signing](https://docs.github.com/en/authentication/managing-commit-signature-verification/telling-git-about-your-signing-key#telling-git-about-your-ssh-key).

## Daily Workflow {#development-workflow}

On container startup, VS Code tasks run `.devcontainer/server/container-start-backend.sh` (installs server deps and boots NestJS watch mode on `:2283`) and `.devcontainer/server/container-start-frontend.sh` (builds `@frameleaf/sdk` and `@frameleaf/plugin-sdk`, waits for the API, and boots SvelteKit on `:3000`). This replaces running `mise dev` manually.

| Endpoint   | Local Address         | Notes                                                          |
| ---------- | --------------------- | -------------------------------------------------------------- |
| Web UI     | http://localhost:3000 | Main dev UI (proxies API calls at `http://localhost:3000/api`) |
| Server API | http://localhost:2283 | Direct backend listener                                        |
| PostgreSQL | `localhost:5432`      | Username `postgres`                                            |

- Editing files under `server/` restarts the backend automatically.
- Editing files under `web/` triggers SvelteKit hot module replacement.
- Run `mise //:sql` after schema changes and `mise //:open-api` after API contract changes.

### Running Tests and Checks {#testing}

```bash
# Server suites
mise //server:test
mise //server:test-medium

# Web unit tests
mise //web:test

# End-to-end suites
mise //e2e:test
mise //e2e:test-web

# Full component checklists
mise //server:checklist
mise //web:checklist

# OpenAPI & SQL codegen helpers
mise //:open-api
mise //:open-api-typescript
mise //server:sql
```

### Attaching Debuggers {#debugging}

Open VS Code's **Run and Debug** view (`F5`) and select:

- **API Server attach** on port `9231`
- **Workers attach** on port `9230`
- Standard browser DevTools (or Chrome/Edge VS Code debug extensions) for the SvelteKit frontend

## Connecting Mobile Apps {#mobile-development}

Frameleaf's native iOS and Android apps are developed in dedicated repositories (see the [Native App API guide](./native-app-api.md)). To point a dev mobile build at your Dev Container:

1. Locate your host's LAN IP (`ipconfig getifaddr en0` on macOS, `hostname -I` on Linux, `ip addr show eth0` in WSL2).
2. Enter `http://<YOUR_IP>:2283` as the server URL in the app and allow inbound traffic on port `2283` in your host firewall.

## Troubleshooting {#troubleshooting}

- **Permission errors (`EACCES`):** The Dev Container runs as `root` (`remoteUser` in `.devcontainer/devcontainer.json`), so newly written host bind-mount files may carry root ownership. Adjust host permissions or rebuild the container.
- **Container build/boot failures:** Confirm Docker is active (`docker ps`), reclaim space (`docker system prune -a`), and verify Docker Desktop has at least 4 CPU cores, 8 GB RAM, and 20 GB disk allocated.
- **Port collisions (`3000` / `2283`):** Inspect running listeners with `lsof -i :3000` and stop conflicting services.
- **Database connection failures:** Check `docker ps` and inspect **View → Output → Dev Containers** logs to confirm `database` is healthy and credentials match your exported environment variables.
- **Further help:** Try **Dev Containers: Rebuild Container Without Cache**, check [Docker Desktop troubleshooting](https://docs.docker.com/desktop/troubleshoot/), or ask in [GitHub Discussions](https://github.com/Frameleaf/frameleaf-app/discussions).

### Quick-Start Guide for DevPod with Docker {#quick-start-guide-for-devpod-with-docker}

Install the [DevPod CLI](https://devpod.sh/docs/getting-started/install) alongside Docker Desktop, then build the local dev base image and start the workspace:

```sh
git clone https://github.com/Frameleaf/frameleaf-app.git
cd frameleaf-app

devpod provider add docker
devpod provider use docker

docker build -f server/Dockerfile.dev -t frameleaf-server-dev:local .
devpod up .
```

## Customizing Your Workspace {#advanced-configuration}

- **Extra VS Code extensions:** Add extension IDs under `customizations.vscode.extensions` in `.devcontainer/devcontainer.json`.
- **Additional Compose services:** Edit `docker/docker-compose.dev.yml` and `.devcontainer/server/container-compose-overrides.yml`.

## Related Developer Guides {#next-steps}

- [Architecture overview](/developer/architecture)
- [Database migrations](/developer/database-migrations)
- [OpenAPI & SDK generation](/api.md)
- [GitHub Discussions](https://github.com/Frameleaf/frameleaf-app/discussions)
