---
title: Directories
description: Top-level folder layout of the Frameleaf monorepo.
---

# Monorepo Directory Layout

The [Frameleaf repository](https://github.com/Frameleaf/frameleaf-app) is organized as a [monorepo](https://en.wikipedia.org/wiki/Monorepo) containing the following top-level directories:

| Path                                            | Contents                                                                      |
| :---------------------------------------------- | :---------------------------------------------------------------------------- |
| `.devcontainer/`                                | VS Code / DevPod container setup (see [Devcontainers](./devcontainers.md))    |
| `.github/`                                      | CI workflows, release automation, and issue/PR templates                      |
| `.vscode/`                                      | Shared editor settings and debugger launch profiles                           |
| `deployment/`                                   | Documentation hosting infrastructure and iCloud sync deployment manifests     |
| `design/`                                       | Brand kit, visual design system references, and design tokens                 |
| `docker/`                                       | Docker Compose stacks and PostgreSQL image sources for dev, test, and release |
| `docs/`                                         | Docusaurus source for the Frameleaf Help Center (`help.frameleaf.app`)        |
| `e2e/`                                          | End-to-end API and Playwright suites plus test Compose fixtures               |
| `i18n/`                                         | Web translation catalogues (`en.json` is the canonical source)                |
| `icloud-bridge/`                                | iCloud Photos sync bridge service                                             |
| `licenses/`                                     | Project license and third-party attribution notices                           |
| `machine-learning/`                             | Python FastAPI inference service (`frameleaf-machine-learning` image)         |
| `manager/`                                      | Frameleaf Manager control plane source                                        |
| `open-api/`                                     | Generated OpenAPI specification (`frameleaf-openapi.json`)                    |
| `packages/cli/`                                 | TypeScript command-line utility (`frameleaf` CLI)                             |
| `packages/plugin-core/`, `packages/plugin-sdk/` | Plugin runtime host and authoring SDK                                         |
| `packages/scripts/`                             | Release versioning and draft release utilities                                |
| `packages/sdk/`                                 | Auto-generated TypeScript OpenAPI client SDK                                  |
| `packages/sql-tools/`                           | Vendored PostgreSQL migration and schema catalog tooling                      |
| `packages/ui/`                                  | Shared `@frameleaf/ui` Svelte component library                               |
| `packaging/nas/`                                | Unraid, TrueNAS, and NAS deployment templates                                 |
| `scripts/`                                      | Repository verification, hygiene, and CI helper scripts                       |
| `server/`                                       | NestJS API and background worker source (`frameleaf-server` image)            |
| `studio/`                                       | Frameleaf Studio engine contracts and isolated rendering engine               |
| `web/`                                          | SvelteKit web application source                                              |
