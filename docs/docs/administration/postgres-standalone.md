# Standalone PostgreSQL

Frameleaf stores all persistent state in a single PostgreSQL 19 instance equipped with `pgvector` 0.8.7 and HNSW vector indexes. The official image is `ghcr.io/frameleaf/frameleaf-postgres:19.0-pgvector0.8.7`; always deploy using the exact digest pinned in your release's Compose file and manifest.

Both AMD64 and ARM64 manifests are published publicly, so pulling the image requires no GitHub account or container registry login.

Application data, settings, job queues, import journals, and coordination tables reside in the canonical `public` schema, shared across all API and microservices workers with no external cache or broker required. Do not attach an Immich database or an older PostgreSQL data directory to this installation; use the [offline import](./import-immich.md) to copy supported source content into a fresh destination.

## External Database Prerequisites {#requirements}

- PostgreSQL 19 with `pgvector` `0.8.7` available on the host.
- A dedicated database (conventionally `frameleaf`) where the Frameleaf role can create and evolve objects in `public`.
- The `vector` extension enabled inside that database (pre-created by a DBA if the application role lacks extension privileges).
- Direct persistent connectivity from every API and worker process for PostgreSQL `LISTEN`/`NOTIFY` broadcasts used by Socket.IO. Transaction-mode poolers break persistent listeners and cannot sit in front of that connection.
- Tested backups paired with PostgreSQL 19 `pg_dump` and `psql` client binaries.

Point Frameleaf at a standalone server with either `DB_URL` or the individual variables `DB_HOSTNAME`, `DB_PORT`, `DB_USERNAME`, `DB_PASSWORD`, and `DB_DATABASE_NAME`. Keep credentials in deployment secrets rather than support bundles, and configure TLS verification parameters in the connection URL according to your DBA's policy.

The official Compose file mounts the parent database volume at `/var/lib/postgresql`, beneath which the image initializes its versioned cluster directory. Clusters from PostgreSQL 14–18 cannot be mounted directly into PostgreSQL 19; changing image tags never performs a major-version upgrade.

## Migrating Between Incompatible PostgreSQL Builds {#moving-to-a-new-postgresql-build}

Occasionally a release updates the PostgreSQL build to a format that cannot open an earlier cluster directory (producing _"database files are incompatible with server"_). Moving across such a boundary requires dumping from the running old cluster and restoring into a fresh empty directory while keeping the original folder untouched as a rollback copy.

Frameleaf Manager automates this migration during updates by copying data into a sibling folder, validating tables, and rolling back automatically if anything fails. Ensure sufficient free disk space exists for a temporary second copy of the database.

Perform a manual migration only when a new release's `docker-compose.yml` references a different `frameleaf-postgres` image tag than your current installation. If the database image tag is unchanged, keep your existing cluster directory and upgrade normally.

For standard Docker Compose deployments, execute these steps inside your Compose directory:

1. Back up `.env`. Tag your currently running server and ML images locally so rollback remains possible, stop the application containers while leaving `database` up, and export a custom-format dump outside the database directory:

   ```bash
   docker tag "$(docker compose images -q frameleaf-server)" frameleaf-server:before-move
   docker tag "$(docker compose images -q frameleaf-machine-learning)" frameleaf-machine-learning:before-move
   docker compose stop frameleaf-server frameleaf-machine-learning
   docker compose exec -T database sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --format=custom' > frameleaf-move.dump &&
     docker compose down
   ```

   Never pass `-v` or `--volumes` to `docker compose down`. If `pg_dump` fails, stop immediately—your database is untouched and can be restarted with `docker compose up -d`. Confirm `frameleaf-move.dump` is non-empty before proceeding.

2. Save a copy of your old `docker-compose.yml`, replace it with the new release's file, and point `DB_DATA_LOCATION` in `.env` at a brand-new empty directory (leaving the previous folder intact). Inspect `docker compose config` to verify that the `database` service specifies the new image and mounts the empty folder, updating any Compose override files that pin old values.

3. Boot only the new database container, wait for it to pass its healthcheck, and load the dump:

   ```bash
   docker compose up -d --wait database
   docker compose exec -T database sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --exit-on-error --single-transaction --no-owner --no-acl' < frameleaf-move.dump
   ```

4. If `pg_restore` fails, follow the rollback steps below. Otherwise bring up the full stack with `docker compose up -d` and verify your library.

**Rolling back:** Run `docker compose down`, restore your previous `docker-compose.yml`, `.env`, and any override files, reference the local `before-move` tags created in step 1, and start with `docker compose up -d --pull never`. Only roll back immediately before new uploads or edits occur—reverting after active writes discards database changes made on the new cluster. Keep the old directory and dump file until you have confirmed the upgraded installation is healthy.

On Unraid or TrueNAS, apply the same sequence: stop the server and ML containers, run `pg_dump` via `docker exec -i` against the PostgreSQL container, update the PostgreSQL container image and point its data path at a new empty folder, start PostgreSQL, run `pg_restore`, and restart Frameleaf.

## Schema Ownership {#schema-ownership}

Frameleaf initializes its own canonical schema baseline and tracks applied changes in `public.frameleaf_migrations`, synchronized via `public.frameleaf_migrations_lock`. Never import foreign migration history tables, vector indexes, or transient queue tables directly into this database. See [Database migrations](../developer/database-migrations.md).

## Backup and Recovery {#backup-and-recovery}

Database backups are gzip-compressed plain SQL dumps created with `pg_dump` and restored through `psql` while writers are stopped, after verifying `public.frameleaf_migrations`. Always retain matching media files, configuration, and encryption keys alongside each database snapshot—see [Backup and restore](./backup-and-restore.md).
