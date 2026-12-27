# Backup and Restore

Frameleaf separates binary media storage on disk from structured state—asset ownership, albums, permissions, settings, and job queues—kept in a single PostgreSQL 19 database. Complete disaster recovery requires synchronized copies of both the database and the media tree, plus your deployment configuration and connector encryption keys (encrypted sessions cannot be decrypted without their original key material).

Store identity keys and recovery files on [private backup storage](./private-backup-storage.md), which details server-only mounts, NAS ACL verification, and key-preserving migrations.

## What to Preserve {#what-to-preserve}

- **Full PostgreSQL 19 database:** Including `public.frameleaf_migrations`, import journals, application settings, and feature state.
- **Original and external-library media:** Captured at a recovery point consistent with the database, keeping relative paths and permissions intact.
- **The `thumbs/` and `encoded-video/` folders:** Keep both. Most of what they hold is thumbnails and playback copies Frameleaf can make again, but not all of it: `encoded-video/` also holds the video half of some motion photos, `thumbs/` holds the masks and fills a phone or browser made for an edit, and either can hold an original that Frameleaf found there and put back under its photo. Those files cannot be made again.
- **Deployment files and secrets:** Compose files, `.env`, and file-backed encryption keys. Never include secret material in diagnostic bundles.

PostgreSQL dumps never embed your photo or video files. Copying files while uploads, moves, or deletions are active can produce a backup that disagrees with the database dump. Pause write activity or take coordinated filesystem snapshots, and store at least one redundant copy off the server.

When using Cloud Backup, store your backup key and recovery kit separately from the server host—encrypted cloud archives cannot be unlocked without them.

Cloud Backup encrypts every object, file manifest, and database dump locally before upload, whether targeting Frameleaf-managed storage or a custom S3 bucket. Keyed-hash object keys conceal original filenames and content hashes, though the storage provider can still observe object counts, sizes, and write timestamps. Restoring onto a fresh server requires the signed backup list inside your recovery file: after new backups complete, click **Update recovery file** on the Cloud Backup page and pick your saved file to append recent backup metadata without exporting server keys. Custom buckets must enable object versioning alongside a lifecycle policy expiring noncurrent versions after a few days so pruned backups release storage.

If you escrow a recovery copy of your key with Frameleaf and subsequently rotate the backup key, Cloud Backup displays **Recovery copy is out of date**. Re-upload the escrowed copy with your passphrase so it covers newer snapshots.

## Diagnostic Logs and Backup Secrets {#backup-secrets-and-diagnostic-logs}

Frameleaf redacts passphrases, recovery codes, keys, keyrings, and wrapping secrets across request diagnostics, including nested fields and casing/separator variants. Routes handling cloud backup configuration, bucket validation, keys and escrow, Buddy recovery keys, and credential replacement omit request bodies entirely (even on errors), retaining only method, path, status, duration, and client IP at debug level. Unexpected failures record a coarse error category instead of raw request content or stack traces. **Download diagnostics** strips credentials and recovery secrets and never bundles request logs or recovery kits.

If verbose logging was previously enabled on an older release, review historical logs before sharing diagnostics:

1. Identify the Frameleaf version, active log level, and dates when backup setup, escrow, key import, or verification occurred. Verbose logs may include request payloads and debug logs may include query parameters; inspect local, rotated, and shipped logs privately without pasting secrets into shell commands or tickets.
2. Audit matching route paths and field names (`passphrase`, `recoveryCode`, `keys`, `keyring`, credential `value` fields), recording only metadata and timestamps rather than raw secret strings.
3. Where exposure is confirmed, lock down all affected log copies, disable verbose logging, and share only sanitized extracts. Upgrading Frameleaf protects future logs but does not scrub historical files.
4. Rotate exposed credentials and rewrap escrow bundles according to your recovery plan. Changing a passphrase does not invalidate earlier escrow copies, and rotating a current backup key does not re-encrypt older snapshots written under the old key. Verify restores using protected historical keys before retiring older keys or backups, keeping an offline recovery kit handy throughout.

## Database Backups {#database-backups}

Scheduled database backups run PostgreSQL 19 `pg_dump` into gzip-compressed plain SQL archives prefixed with `frameleaf-db-backup`. Configure schedules in **Settings → Backup → Schedule**, inspect local snapshots under **Settings → Backup → On this server**, and pair those SQL archives with matching media backups.

For manual or scripted dumps, invoke a PostgreSQL 19 client against the user and database specified in `DB_URL` or `DB_DATABASE_NAME`. Using the standard Compose service name and default database settings:

```bash
set -o pipefail
docker compose exec -T database pg_dump --clean --if-exists --no-owner --no-acl --username=postgres --dbname=frameleaf | gzip > frameleaf-db-backup.sql.gz
```

Always enable `pipefail` in automation so an upstream `pg_dump` failure never produces a silently truncated archive. Avoid passing passwords via CLI flags. Verify every backup by checking readability, confirming `public.frameleaf_migrations` is present, and rehearsing restores on a disposable instance.

## Restore {#restore}

Halt all API, background job, and upload writers before beginning a restore, and preserve the current database and media state as a fallback. Frameleaf inspects full backups and rejects any archive without `public.frameleaf_migrations` before destructive restore. Restores replay plain SQL via PostgreSQL 19 `psql`—never `pg_restore` or dumps from unrelated databases.

Restore your matching media files, configuration, and encryption keys, then load the SQL snapshot through Frameleaf's recovery interface or your PostgreSQL recovery runbook. Always test operator-managed restores against a fresh, isolated database rather than overwriting a live schema.

Database dumps preserve per-asset landmark matches while excluding the bundled static place and boundary tables. On the next start of the microservices worker, Frameleaf automatically repopulates those tables from the geodata pack inside the server image. Maintenance recovery and Buddy full-server recovery trigger this restart automatically; after a Cloud bare-metal or manual SQL restore, start the server before validating place names, map pins, search, or album suggestions. Look for `Restoring bundled landmark places` with imported counts in the worker log; if import fails, verify the image contains its geodata pack and restart.

To rehearse recovery safely, provision a separate host using the matching release's Compose manifest and a clean `.env` pointing `DB_DATA_LOCATION` to an empty directory and using isolated media folders. Start only the database container, wait for its healthcheck to pass, and stream the dump into `psql` (substituting your own credentials if customized):

```bash
set -o pipefail
docker compose up -d database
# Wait until the database container reports healthy before restoring.
gzip -dc frameleaf-db-backup.sql.gz | docker compose exec -T database psql --username=postgres --dbname=frameleaf --set=ON_ERROR_STOP=on --single-transaction
```

This procedure validates archive integrity on an isolated instance while writers remain offline. Use Frameleaf's recovery interface for an operational restore so pre-flight archive verification and transient-state cleanup execute automatically before writers resume.

During operational recovery, Frameleaf clears transient rate-limit counters, upload leases, Socket.IO attachments, and worker registry entries. In-flight or queued jobs with non-idempotent remote side effects transition to `needs_attention`, leaving only audited safe-retry jobs pending. Review flagged jobs before manually resubmitting them. Media ownership and permissions stay intact in PostgreSQL.

Once restored, start the matching Frameleaf release, confirm database health and migration state, sign in with test accounts, and spot-check original media bytes, albums, locked/hidden visibility, and shares. Partial offline-import journals remain inactive until importer verification succeeds.

## Managed Cloud Transfers {#managed-cloud-transfers}

Managed cloud backups obtain short-lived storage sessions for upload, restore, and cleanup (with verification and cleanup previews using read-only restore scope). Long transfers renew sessions automatically in memory while checkpointing multipart ETags and verified byte offsets so interrupted transfers resume cleanly across worker restarts. Retain local backup state and temporary staging files until the operation finishes.

If Cloud temporarily fails to renew a session, the transfer pauses and preserves progress; revoked or denied operations halt immediately. Read-only restore tokens cannot escalate to upload or cleanup scopes, and retained restores still require Cloud authorization. Issued sessions expire within at most 15 minutes, though requests already accepted before expiry may finish. Managed rollouts require native provider qualification prior to activation.

Self-managed S3 credentials and offline recovery workflows continue using their configured credentials and recovery keys.

## Immich sources

An Immich dump or PostgreSQL volume is not a canonical Frameleaf backup. Use the [offline importer](./import-immich.md) against a stopped, read-only supported source with a fresh Frameleaf database and distinct verified media copies. The source database and media remain unchanged.
