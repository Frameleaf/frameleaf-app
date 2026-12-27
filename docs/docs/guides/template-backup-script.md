# Automated Backups with Borg

[BorgBackup](https://www.borgbackup.org/) offers encrypted, deduplicated, versioned archives well suited for scheduled daily or weekly [cron](https://wiki.archlinux.org/title/cron) backups of both Frameleaf's media library and its PostgreSQL 19 database.

The template below writes an on-site archive to a secondary local disk and mirrors an off-site copy over SSH to a remote host (or a managed service like [BorgBase](https://www.borgbase.com/)). Omit the remote section if you only maintain local archives.

## Consistency requirements

To keep the SQL dump and media files mutually consistent, **stop every Frameleaf API, background job, and upload writer before dumping the database and keep them stopped until both Borg archives finish**—or run against a verified atomic filesystem snapshot. Simply scheduling the dump and file copy close together while writers remain active does not guarantee consistency.

Remember to add:

- Every external-library media directory to both `borg create` commands.
- Any managed folder you [moved out of `UPLOAD_LOCATION`](/guides/custom-locations), `thumbs/` and `encoded-video/` included. They are not only copies: see [What to Preserve](/administration/backup-and-restore#what-to-preserve).
- Your `FRAMELEAF_IDENTITY_DIR` path if stored outside `UPLOAD_LOCATION` (or back it up separately per [private backup storage](/administration/private-backup-storage)) so a restored server preserves its identity.

:::info[Complementing built-in database backups]
Frameleaf's [scheduled database backups](/administration/backup-and-restore#database-backups) protect PostgreSQL, while this Borg template bundles database dumps and media together into deduplicated recovery points. Keep built-in scheduled backups enabled until you have successfully rehearsed a full restore from Borg. This script does not stop or start Frameleaf writers automatically; wrap it with tested service-stop orchestration before scheduling via cron.
:::

## Prerequisites

- Install Borg on both your Frameleaf server and the remote backup destination ([Borg installation docs](https://borgbackup.readthedocs.io/en/latest/installation.html)).
- If running non-root, grant Docker access per [Docker Linux post-install steps](https://docs.docker.com/engine/install/linux-postinstall/).
- Configure [passwordless SSH keys](https://www.redhat.com/sysadmin/passwordless-ssh) to the remote host under the same user account (root or service user) that runs the cron job.

## 1. Initialize the Borg repositories

Run these one-time setup commands to prepare the database dump folder and both encrypted repositories:

```bash title="Initialize local and remote Borg repositories"
UPLOAD_LOCATION="/path/to/frameleaf/directory"
BACKUP_PATH="/path/to/local/backup/directory"
REMOTE_HOST="remote_host@IP"
REMOTE_BACKUP_PATH="/path/to/remote/backup/directory"

mkdir -p "$UPLOAD_LOCATION/database-backup"
borg init --encryption=repokey-blake2 "$BACKUP_PATH/frameleaf-borg"
borg init --encryption=repokey-blake2 "$REMOTE_HOST:$REMOTE_BACKUP_PATH/frameleaf-borg"
```

Save the encryption passphrase in a password manager and export offline copies of both repository keys **outside** the backed-up directories:

```bash title="Export offline Borg repository keys"
borg key export "$BACKUP_PATH/frameleaf-borg" /secure/offline/frameleaf-borg-local.key
borg key export "$REMOTE_HOST:$REMOTE_BACKUP_PATH/frameleaf-borg" /secure/offline/frameleaf-borg-remote.key
```

For unattended cron runs, supply the passphrase via `BORG_PASSCOMMAND` or `BORG_PASSPHRASE` stored in a file readable only by the backup user.

## 2. Backup script template

Customize the variables below (avoid `:`, `@`, or `"` in directory paths) and invoke the script from your Compose directory while writers are stopped:

```bash title="frameleaf-borg-backup.sh"
#!/usr/bin/env bash
set -euo pipefail
umask 077

UPLOAD_LOCATION="/path/to/frameleaf/directory"
BACKUP_PATH="/path/to/local/backup/directory"
REMOTE_HOST="remote_host@IP"
REMOTE_BACKUP_PATH="/path/to/remote/backup/directory"
DB_DATABASE_NAME="frameleaf"
DB_USERNAME="postgres"

# Dump PostgreSQL 19 atomically from the release Compose database container while writers are stopped.
# Uncompressed SQL lets Borg deduplicate across snapshots efficiently.
dump_tmp="$(mktemp "$UPLOAD_LOCATION/database-backup/.frameleaf-database.sql.XXXXXX")"
trap 'rm -f "$dump_tmp"' EXIT

docker compose exec -T database pg_dump \
  --clean \
  --if-exists \
  --no-owner \
  --no-acl \
  --dbname="$DB_DATABASE_NAME" \
  --username="$DB_USERNAME" > "$dump_tmp"

mv "$dump_tmp" "$UPLOAD_LOCATION/database-backup/frameleaf-database.sql"

# Archive, prune, and compact the local repository.
# Keep thumbs/ and encoded-video/ in the archive: they can hold originals that cannot be made again.
borg create "$BACKUP_PATH/frameleaf-borg::{now}" "$UPLOAD_LOCATION"
borg prune --keep-weekly=4 --keep-monthly=3 "$BACKUP_PATH/frameleaf-borg"
borg compact "$BACKUP_PATH/frameleaf-borg"

# Mirror, prune, and compact the off-site repository
borg create "$REMOTE_HOST:$REMOTE_BACKUP_PATH/frameleaf-borg::{now}" "$UPLOAD_LOCATION"
borg prune --keep-weekly=4 --keep-monthly=3 "$REMOTE_HOST:$REMOTE_BACKUP_PATH/frameleaf-borg"
borg compact "$REMOTE_HOST:$REMOTE_BACKUP_PATH/frameleaf-borg"
```

## 3. Mounting snapshots for restore

Mount either the local or remote repository to inspect versioned snapshots:

```bash title="Mount local Borg repository"
mkdir -p /tmp/frameleaf-mountpoint
borg mount "$BACKUP_PATH/frameleaf-borg" /tmp/frameleaf-mountpoint
ls -la /tmp/frameleaf-mountpoint
```

```bash title="Mount remote Borg repository"
mkdir -p /tmp/frameleaf-mountpoint
borg mount "$REMOTE_HOST:$REMOTE_BACKUP_PATH/frameleaf-borg" /tmp/frameleaf-mountpoint
ls -la /tmp/frameleaf-mountpoint
```

Each recovery point appears as its own directory under `/tmp/frameleaf-mountpoint`. Restore the matching SQL dump and media tree following the [Frameleaf restore procedure](/administration/backup-and-restore#restore) (including resetting transient state before restarting writers), then unmount with `borg umount /tmp/frameleaf-mountpoint`.
