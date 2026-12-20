# Server Administration CLI

The `ghcr.io/frameleaf/frameleaf-server` image bundles the `frameleaf-admin` command-line tool for out-of-band server management:

| Subcommand                 | Purpose                                                          |
| -------------------------- | ---------------------------------------------------------------- |
| `help`                     | Show CLI usage and available commands                            |
| `reset-admin-password`     | Reset the administrator account password                         |
| `disable-password-login`   | Turn off local email/password sign-in                            |
| `enable-password-login`    | Turn on local email/password sign-in                             |
| `disable-maintenance-mode` | Exit maintenance mode and resume normal traffic                  |
| `enable-maintenance-mode`  | Enter maintenance mode and print a maintenance sign-in URL       |
| `enable-oauth-login`       | Turn on OAuth/OIDC sign-in                                       |
| `disable-oauth-login`      | Turn off OAuth/OIDC sign-in                                      |
| `list-users`               | Print registered Frameleaf accounts                              |
| `grant-admin`              | Promote a user (by email) to administrator                       |
| `revoke-admin`             | Remove administrator privileges from a user (by email)           |
| `version`                  | Output the installed Frameleaf server version                    |
| `change-media-location`    | Rewrite stored database asset paths after moving media root      |
| `schema-check`             | Confirm database migrations are current and detect schema drift  |
| `import-immich`            | Run one-time offline import from a supported library (see below) |
| `cloud-backup restore`     | Export or restore a Frameleaf Cloud encrypted backup snapshot    |

## Running `frameleaf-admin` {#how-to-run-a-command}

Execute commands from your Compose directory with `docker compose exec frameleaf-server frameleaf-admin <subcommand>`. To run multiple commands interactively, open a shell with `docker compose exec frameleaf-server bash` first. The Compose service name is `frameleaf-server` (container name `frameleaf_server`).

## Command Walkthroughs {#examples}

### Export and Restore a Managed Cloud Backup Offline {#export-a-managed-backup-for-offline-recovery}

Frameleaf 1.1.12 and newer can export a self-contained offline archive directly from a linked source server using your current recovery key stored on [private storage](private-backup-storage.md). Temporary read-only bucket access is acquired and renewed automatically during export:

```bash
frameleaf-admin cloud-backup restore --managed \
  --key-file /private/current-recovery-key.json \
  --export-directory /private/backup-export
```

Point `--export-directory` at a fresh folder name whose parent directory already exists. The exported bundle holds the complete snapshot, encrypted objects, and an updated key file containing trusted snapshot history (pass `--manifest <key>` to target a specific snapshot). Store the exported directory securely off the source machine.

To rebuild onto a replacement server with no cloud login or S3 credentials required:

```bash
frameleaf-admin cloud-backup restore \
  --offline-directory /private/backup-export \
  --key-file /private/backup-export/key-file.json \
  --scope library --restore-database
```

Ensure API and background job writers are stopped on the target server before running `--restore-database`, and match server and PostgreSQL versions. Use `--managed` only when exporting from the linked source server; use `--offline-directory` when restoring onto a replacement host.

### Reset Administrator Password

```text
frameleaf-admin reset-admin-password
Found Admin:
- ID=a41c8b70-9c3d-4e52-91f0-672a1c44b891
- OAuth ID=
- Email=admin@example.com
- Name=Frameleaf Admin
? Please choose a new password (optional) <new-secret>
? Invalidate existing sessions? Yes
The admin password has been updated.
```

### Toggle Password Sign-In

```text
frameleaf-admin disable-password-login
Password login has been disabled.
```

```text
frameleaf-admin enable-password-login
Password login has been enabled.
```

### Toggle Maintenance Mode

```text
frameleaf-admin enable-maintenance-mode
Maintenance mode has been enabled.

Log in using the following URL:
https://photos.example.com/maintenance?token=<token>
```

```text
frameleaf-admin disable-maintenance-mode
Maintenance mode has been disabled.
```

### Toggle OAuth Sign-In

```text
frameleaf-admin enable-oauth-login
OAuth login has been enabled.
```

```text
frameleaf-admin disable-oauth-login
OAuth login has been disabled.
```

### Inspect User Accounts

```text
frameleaf-admin list-users
[
  {
    id: 'a41c8b70-9c3d-4e52-91f0-672a1c44b891',
    email: 'admin@example.com',
    name: 'Frameleaf Admin',
    storageLabel: 'admin',
    externalPath: null,
    profileImagePath: 'upload/profile/a41c8b70-9c3d-4e52-91f0-672a1c44b891/a41c8b70-9c3d-4e52-91f0-672a1c44b891.jpg',
    shouldChangePassword: false,
    isAdmin: true,
    createdAt: 2026-03-14T10:20:00.000Z,
    deletedAt: null,
    updatedAt: 2026-04-02T14:05:11.000Z,
    oauthId: '',
  }
]
```

### Grant or Revoke Administrator Role

```text
frameleaf-admin grant-admin
? Please enter the user email: member@example.com
Admin access has been granted to member@example.com
```

```text
frameleaf-admin revoke-admin
? Please enter the user email: member@example.com
Admin access has been revoked from member@example.com
```

### Check Server Version

```text
frameleaf-admin version
v1.4.0
```

### Update Database Media Paths

```text
frameleaf-admin change-media-location
? Enter the previous value of FRAMELEAF_MEDIA_LOCATION: /data
? Enter the new value of FRAMELEAF_MEDIA_LOCATION: /media-library
...
  Previous value: /data
  Current value:  /media-library

  Changing database paths from "/data/*" to "/media-library/*"

? Do you want to proceed? [Y/n] y

Database file paths updated successfully!
```

### Verify Database Schema

```text
frameleaf-admin schema-check
Migrations are up to date

No schema drift detected
```

## Offline Immich import

`frameleaf-admin import-immich` provides `preflight`, `run`, `status`, `resume`, `verify`, and `abandon` stages driven by `--config /path/config.json`. Target an empty Frameleaf PostgreSQL 19 destination alongside a stopped, read-only source and independent copied media. Read the full [offline import runbook](./import-immich.md) before starting; standard Frameleaf-to-Frameleaf API migration is documented separately.
