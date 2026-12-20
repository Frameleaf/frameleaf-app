# Storing Media Folders in Custom Locations

import ComposeBuilder from '/docs/partials/_compose-builder.mdx';

By default Frameleaf keeps originals, thumbnails, transcoded videos, profile images, and backups inside one `UPLOAD_LOCATION` directory. Using Docker bind mounts, you can place individual subdirectories on faster or larger storage tiers (for example, SSD for thumbnails and HDD/NAS for originals).

<ComposeBuilder query="storage.customFolders=true" />

:::caution[Update backup jobs]
After splitting storage paths, make sure your backup tool includes every new host directory—especially `profile/` and `backups/`.
:::

## 1. Define paths in `.env`

Add only the path variables you want to override in `.env`; any omitted subdirectory remains inside `UPLOAD_LOCATION`. See [Environment Variables](/install/environment-variables) for the full variable reference.

```diff title=".env"
- UPLOAD_LOCATION=./library
+ UPLOAD_LOCATION=/custom/path/frameleaf/library
+ THUMB_LOCATION=/custom/path/frameleaf/thumbs
+ ENCODED_VIDEO_LOCATION=/custom/path/frameleaf/encoded-video
+ PROFILE_LOCATION=/custom/path/frameleaf/profile
+ BACKUP_LOCATION=/custom/path/frameleaf/backups
```

## 2. Map subdirectories in `docker-compose.yml`

Mount each host path onto its fixed container destination inside `frameleaf-server` (keep the right-hand `/data/...` container paths unchanged):

```diff title="docker-compose.yml"
 services:
   frameleaf-server:
     volumes:
       - ${UPLOAD_LOCATION}:/data
+      - ${THUMB_LOCATION}:/data/thumbs
+      - ${ENCODED_VIDEO_LOCATION}:/data/encoded-video
+      - ${PROFILE_LOCATION}:/data/profile
+      - ${BACKUP_LOCATION}:/data/backups
       - /etc/localtime:/etc/localtime:ro
```

## 3. Migrate existing files and restart

Move existing contents from each old subdirectory into its new host folder before starting the stack (or remove the database directory for a brand-new empty instance). Apply the updated mounts:

```bash
docker compose up -d
```

:::note[Bind mount behavior and storage reporting]

- Avoid separately bind-mounting `upload/` and `library/` when both live on the same filesystem; mount your base drive or NAS at `/data` and selectively override only the subdirectories you need on different disks.
- `thumbs/` holds both timeline thumbnails and full-screen previews together and cannot be split further.
- Frameleaf's server storage indicator measures free space on `UPLOAD_LOCATION`, so monitor custom mounts separately to prevent running out of disk space (`profile/` stays tiny, typically under 1 MB).
  :::
