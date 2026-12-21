---
title: Upgrading
---

# Upgrading Frameleaf

Every Frameleaf release runs on a canonical PostgreSQL 19 database with `pgvector 0.8.7` (HNSW) and deploys database, server, and worker images published as Frameleaf release assets. Keep each release's Compose bundle paired with its manifest so immutable image digests and build provenance stay aligned.

## Upgrade checklist

1. Review the release notes and supported platform requirements for the target version.
2. Create and verify a complete [database and media backup](../administration/backup-and-restore.md)—including connector encryption keys and deployment configuration—before retiring your previous recovery point.
3. Pause uploads and stop writers whenever a release notes a maintenance window, keeping shared mounts and database connection settings identical across every process.
4. Extract the new release bundle into a separate staging folder and compare changes against your existing setup without overwriting your secrets or storage paths.
5. **Stacks originally installed on Frameleaf 1.1.12 or earlier** used Compose project name `immich`, whereas newer bundles default to `frameleaf`. Add `COMPOSE_PROJECT_NAME=immich` to your `.env` before swapping Compose files so existing containers, networks, and named volumes remain attached instead of failing with container-name conflicts.
6. Whenever a bundle renames the application service to `frameleaf-server`, run `docker compose down` with your **existing** Compose file first (never pass `--volumes` or `-v`) to retire the old container while keeping all volumes and host folders intact, then update any custom override files, reverse-proxy upstreams, and scripts to reference `frameleaf-server`.
7. Swap in the new Compose files, validate with `docker compose config`, pull the digest-pinned images, and start the stack. Verify database health, schema migration completion, web/API login, and sample media playback.

Automatic schema upgrades are recorded in `public.frameleaf_migrations`; never rename or delete ledger rows to force a migration. If a migration fails, stop all writers, preserve logs and backups, and resolve the root cause before attempting another version.

## Upgrading to 1.4.0

Frameleaf 1.4.0 ships a unified release across the server, web app, CLI, machine-learning worker, Manager, desktop app, and native mobile apps. Before starting 1.4.0 containers:

1. **Update Frameleaf Manager to 1.4.0 first** (if you use Manager) so generated Compose stacks emit the canonical `FRAMELEAF_*` environment variables.
2. **Rename environment variables to `FRAMELEAF_*`:** 1.4.0 removes legacy `IMMICH_*` environment variable aliases and refuses to start if any legacy `IMMICH_*` variable is set in the server, machine-learning worker, or CLI environment. Rename every remaining `IMMICH_*` variable in `.env`, Compose files, reverse-proxy scripts, and cron jobs to its `FRAMELEAF_*` equivalent (such as `FRAMELEAF_MEDIA_LOCATION`, `FRAMELEAF_CONFIG_FILE`, `FRAMELEAF_ML_AUTH_TOKEN`, `FRAMELEAF_LOG_LEVEL`, and `FRAMELEAF_API_KEY`).
3. **Update client apps together:** Upgrade Frameleaf Desktop, iOS, and Android apps to 1.4.0 alongside the server. Existing browser sessions use refreshed `frameleaf_*` cookies, so users will be prompted to sign in again after upgrading. Scripts and third-party clients must send `x-frameleaf-*` headers (for example `x-frameleaf-share-key` and `x-frameleaf-session-token`); the `x-immich-*` headers and `immich_*` cookies are no longer read.
4. **Machine-learning hardware backends:** Experimental ArmNN and RKNN containers are retired in 1.4.0; switch those deployments to the standard CPU, CUDA, ROCm, or OpenVINO image.
5. **Interface languages:** Frameleaf 1.4.0 ships 11 fully maintained interface locales (`en`, `fr`, `es`, `de`, `it`, `pt`, `nl`, `pl`, `sv`, `da`, `nb_NO`). Accounts previously set to another locale fall back cleanly to English.

## Fresh installations and one-time offline import

Do not replace an Immich server image with Frameleaf while pointing it at the original Immich database. Provision a fresh, empty PostgreSQL 19 database with independent media copies, then run the [one-time offline import](../administration/import-immich.md). The importer reads Immich 2.0 or later, preserves content and access controls, and requires verification before activation.

Pointing a PostgreSQL 19 image at an older PostgreSQL major-version directory will not upgrade it, and Frameleaf provides no in-place legacy vector-extension migration or bidirectional handoff mode. Restorable Frameleaf database backups must include the canonical migration ledger.

## Rolling back a failed upgrade

To roll back, restore the matched database and media snapshot alongside the exact Frameleaf release that created it—never downgrade a newer container image against an already-migrated schema. See [Backup and restore](../administration/backup-and-restore.md).
