---
title: External Libraries
---

# Indexing External Libraries

import ComposeBuilder from '/docs/partials/_compose-builder.mdx';

:::info[Ownership]
Each external library is owned by a single user selected at creation time; ownership cannot be reassigned afterward.
:::

External libraries let Frameleaf index existing photo and video folders stored anywhere on your filesystem without copying them into Frameleaf's upload directory. Once scanned, indexed items appear in the main timeline, map view, search, and albums just like uploaded assets. If you edit or replace an external file outside Frameleaf, rescan the library so Frameleaf refreshes its metadata and previews.

If a file disappears from disk, the next rescan moves its Frameleaf asset to the trash. Restoring the file to its original path recovers the asset; otherwise it is purged from trash after 30 days along with any Frameleaf-side metadata edits.

:::caution[Metadata persistence and file moves]
Metadata added inside Frameleaf (such as album memberships or descriptions) is stored in Frameleaf's database rather than written into external media files. Moving a file to another directory inside an external library causes the next scan to treat it as a brand-new asset and discard prior Frameleaf metadata for the old path.
:::

:::caution[Browser cache after refreshing an external file]
Aggressive browser caching can briefly display an outdated thumbnail or preview after an external file changes on disk. Perform a hard reload (for example in Chrome: press `F12`, press `F5`, then right-click the reload button and choose **Empty Cache and Hard Reload**) to fetch the updated preview.
:::

## Import paths

Every external library watches one or more import paths, scanning each directory recursively. If two import paths overlap, each file is indexed only once. All configured paths must exist and be readable from inside the container; Frameleaf warns you if a path cannot be accessed.

Removing an import path from a library behaves like deleting those files from disk—the corresponding assets move to trash, and re-adding the path later imports them again as new assets.

### Troubleshooting unreadable paths

When a library scan finds no files or fails to access media, verify:

- The host directory is bind-mounted into `frameleaf-server` in `docker-compose.yml`.
- Any separate worker containers have the exact same volume mounts.
- The configured import path matches the **container** path rather than the host path.
- Symlinks (especially links crossing Docker mount boundaries) are avoided.
- Container file permissions allow reading the mounted folders.
- Paths use forward slashes (`/`) rather than backslashes.

To verify container visibility directly, open a shell from your Compose directory with `docker compose exec frameleaf-server bash` and inspect the mount (for example, `ls /mnt/photos`). If you run separate worker containers, verify the same path inside those containers as well.

## Exclusion patterns

By default Frameleaf indexes every supported file under an import path. Add glob patterns under **Exclusion patterns** when creating or editing a library to skip files or folders by matching their full path:

- `**/*.tif` — skip all `.tif` files anywhere in the library
- `**/hidden.jpg` — skip any file named `hidden.jpg`
- `**/Raw/**` — skip all files inside any folder named `Raw`
- `**/*.{tif,jpg}` — skip both `.tif` and `.jpg` files

A single `*` matches characters within one filename or folder segment, whereas `**` traverses zero or more nested directories (including all nested files when trailing, as in `**/exclude_me/**`). Escape special characters such as `@`:

- `**/\@eaDir/**` — ignore Synology `@eaDir` metadata folders

:::info[Pattern evaluation notes]
Frameleaf parses exclusion patterns with the [`glob`](https://www.npmjs.com/package/glob) library and translates compatible expressions into [PostgreSQL `LIKE` patterns](https://www.postgresql.org/docs/current/functions-matching.html). Keep rules simple—standard directory and extension patterns work reliably—and consult the [node-glob primer](https://github.com/isaacs/node-glob#glob-primer) for syntax details.
:::

## Automatic file watching (experimental)

Experimental filesystem watching detects new or changed files automatically without waiting for a manual or scheduled scan. Because network filesystems (SMB/NFS) rarely propagate inotify events reliably, remote shares should use [periodic library scanning](#set-custom-scan-interval) instead.

### Troubleshooting file watchers

If logs report an `ENOSPC` watcher error, raise the host kernel's inotify limit (`fs.inotify.max_user_watches`, default `8192`) above the total number of files across all import paths—including ignored files:

```text
ERROR [LibraryService] Library watcher for library 4d8b2a10-9c3e-4f1a-8b77-1e2f9a6c5d41 encountered error: Error: ENOSPC: System limit for number of file watchers reached, watch '/mnt/media/archive/IMG_1024.jpg'
```

If a stuck watcher ever prevents startup, disable watching in your configuration file—or temporarily stop background workers, start the server, switch off **Watch external libraries for file changes** in **Settings → Libraries**, stop the server, re-enable workers, and start normally.

## Scheduled nightly scans and deletion cleanup

Frameleaf runs an automatic daily library scan on a configurable schedule (see [Periodic scanning](#set-custom-scan-interval)). That job also finishes removing any libraries whose background deletion was interrupted. You can trigger the same cleanup immediately by selecting **Scan N libraries** in **Settings → Libraries**.

Deleting an external library hides it from the library list immediately while removing its assets in the background. If the server restarts mid-deletion, the next nightly scan—or clicking **Scan N libraries**—completes the cleanup.

## Walkthrough: mounting and scanning folders

Suppose you want to index three existing host folders:

- `/home/user/old-pics` — family archive photos
- `/mnt/nas/christmas-trip` — trip photos, with a `/mnt/nas/christmas-trip/Raw` subfolder to skip
- `/mnt/media/videos` — trip videos

Because only the trip folder needs the `**/Raw/**` exclusion, create one library for the trip and a second library combining `old-pics` and `videos` (or combine all three if none of the other folders contain a `Raw` folder you want indexed).

### Step 1: mount the folders in Docker Compose

<ComposeBuilder query="storage.externalLibraries.0.path=&storage.externalLibraries.0.readOnly=true" />

Add bind mounts under `frameleaf-server` in `docker-compose.yml`:

```diff title="docker-compose.yml"
   frameleaf-server:
     volumes:
       - ${UPLOAD_LOCATION}:/data
+      - /mnt/nas/christmas-trip:/mnt/media/christmas-trip:ro
+      - /home/user/old-pics:/mnt/media/old-pics:ro
+      - /mnt/media/videos:/mnt/media/videos:ro
+      - /mnt/media/videos2:/mnt/media/videos2 # Without :ro, Frameleaf can delete or modify files here
+      - "C:/Users/user_name/Desktop/my media:/mnt/media/my-media:ro" # Windows host path example
```

:::tip[Read-only mounts (`:ro`)]
Appending `:ro` keeps Frameleaf from modifying or deleting original files on disk, though it also prevents deleting assets from the web UI or writing [XMP sidecars](/features/xmp-sidecars) back into that mount.
:::

:::info[Apply Compose changes]
Run `docker compose up -d` after editing `docker-compose.yml` and confirm the mounted directories appear inside the container.
:::

### Step 2: create and scan the libraries

Signed in as an administrator:

1. Navigate to **Settings → Libraries** and select **Add external library**.
2. Name the library `Christmas Trip` and select its **Owner** (permanent once created).
3. Under **Import folders**, select **Add folder** and enter `/mnt/media/christmas-trip` (always use the path seen inside the container, not `/mnt/nas/christmas-trip`).
4. Under **Exclusion patterns**, select **Add exclusion** and enter `**/Raw/**`.
5. Select **Create library**, then choose **Scan library** to start indexing (saving folders does not trigger a scan automatically).

Repeat for the remaining folders:

1. Return to **Settings → Libraries** and choose **Add external library**.
2. Name it `Old videos and photos` and choose its **Owner**.
3. Add both `/mnt/media/old-pics` and `/mnt/media/videos` under **Import folders**.
4. Select **Create library**, then **Scan library**.

Indexed assets appear in the timeline as the background scan progresses.

### Browsing external libraries in Folder view

[Folder view](/features/folder-view) lets you browse indexed folders in a traditional file tree alongside the timeline. It is on by default and can be toggled under **Settings → Your preferences → Tools & sidebar** (in the **Folders** row).

### Periodic scanning {#set-custom-scan-interval}

:::note[Administrator permission]
Only an administrator can change the periodic library scan schedule.
:::

To customize how often external libraries rescan:

1. Open **Settings → Libraries** from the sidebar.
2. In **Periodic scanning**, switch on **Enable periodic library scanning**.
3. Pick a built-in interval or supply a custom cron expression (for example, `0 0 * * *` for midnight daily; [Crontab Guru](https://crontab.guru/) helps verify cron syntax).
4. Save your settings.
