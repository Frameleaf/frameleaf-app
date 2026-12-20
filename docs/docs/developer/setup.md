---
title: Local Setup
description: Configure mise, Docker Compose, Node.js, and VS Code for local Frameleaf development.
sidebar_position: 2
---

# Local Development Setup

:::warning Read contributor guidelines first
Review [`CONTRIBUTING.md`](https://github.com/Frameleaf/frameleaf-app/blob/main/CONTRIBUTING.md) before opening a pull request.
:::

:::note Coordinate larger changes early
Before building a sizable feature, open a thread in [GitHub Discussions](https://github.com/Frameleaf/frameleaf-app/discussions) so maintainers can confirm scope alignment, suggest architecture direction, and avoid overlapping work.
:::

## Development Stack Overview {#environment}

### Included Services {#services}

A single Docker Compose command orchestrates the full local development environment (see each directory's README for component-specific details):

- **Server:** [`/server`](https://github.com/Frameleaf/frameleaf-app/tree/main/server)
- **Web client:** [`/web`](https://github.com/Frameleaf/frameleaf-app/tree/main/web)
- **Machine learning:** [`/machine-learning`](https://github.com/Frameleaf/frameleaf-app/tree/main/machine-learning)
- **Database:** PostgreSQL 19 with `pgvector` `0.8.7` and HNSW indexing exposed on port `5432` for local SQL clients

:::tip Toolchain and task runner (`mise`)
Frameleaf pins runtime versions and workspace tasks with [mise](https://mise.jdx.dev). After [installing mise](https://mise.jdx.dev/installing-mise.html), run `mise trust` and `mise install` from the repository root. Invoke package tasks as `mise //<namespace>:<task>` (for example `mise //server:lint`), or inspect everything available via `mise tasks ls --all`.
:::

### Running Server and Web Locally {#server-and-web-apps}

1. Clone `https://github.com/Frameleaf/frameleaf-app.git`.
2. Copy the sample environment file: `cp docker/example.env docker/.env`.
3. Set `UPLOAD_LOCATION` inside `docker/.env` to a writable local directory.
4. Install workspace packages: `mise x -- pnpm i`.
5. Launch the hot-reloading development stack from the repository root:

```bash title="Boot full dev stack"
mise dev
```

6. Open `http://localhost:3000` in your browser (or `http://<your-machine-ip>:3000` from another device on your LAN, which also proxies API calls).

Note that the web dev container runs as UID `1000`; ensure your mounted directories allow read/write access for that UID.

#### Developing the Web App Against a Remote Server {#connect-web-to-a-remote-backend}

To work solely on the SvelteKit frontend without running local backend containers, point `FRAMELEAF_SERVER_URL` at an existing server:

```bash
FRAMELEAF_SERVER_URL=https://photos.example.com/ mise //web:start
```

On Windows PowerShell:

```powershell
$env:FRAMELEAF_SERVER_URL = "https://photos.example.com/"
mise //web:start
```

#### Editing `@frameleaf/ui` {#frameleafui}

The shared UI component package lives directly in `packages/ui/dist/` as the local `@frameleaf/ui` workspace dependency. Edit its Svelte, JavaScript, or CSS files in place and restart the web dev server—no external npm fetch or separate build step is needed. Always preserve its license notices and Frameleaf accessibility fixes.

### Native Mobile Clients {#mobile-apps}

Frameleaf's native iOS and Android apps reside in separate repositories. To test a mobile development build against your local stack, point the app at `http://<your-machine-ip>:3000` and review the [Native App API guide](./native-app-api.md).

## Editor Configuration {#ide-setup}

### Visual Studio Code {#vscode}

Install the workspace-recommended extensions listed in `.vscode/extensions.json`: **Prettier**, **ESLint**, and **Svelte**.

The checked-in [`.vscode/settings.json`](https://github.com/Frameleaf/frameleaf-app/blob/main/.vscode/settings.json) configures format-on-save across TypeScript, Svelte, and CSS and nests unit tests and mocks alongside their source modules automatically.
