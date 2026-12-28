# System Integrity and Storage Checks

## Library Integrity Checks {#integrity-report}

Frameleaf runs scheduled file checks (configured under **Settings → Library care → File checks**) to catch storage corruption and discrepancies between PostgreSQL records and disk state. Three checks are tracked:

- **Untracked files:** Files present inside Frameleaf's managed directories that have no matching database entry.
- **Missing files:** Database asset paths whose underlying file cannot be found on disk.
- **Checksum mismatches:** Stored files whose current cryptographic checksum no longer matches the digest recorded at ingest.

All three checks default to running overnight at `03:00`. Because cryptographic verification is I/O-intensive, the **Checksum files** pass enforces time and progress caps so large libraries rotate through full verification smoothly over multiple nights.

Review findings on **Settings → Library care → File checks**, where you can launch an on-demand full **check** for individual or combined suites, or **refresh** currently flagged entries to confirm whether manual repairs resolved them.

### Interpreting Common Findings {#common-causes}

- **Untracked files** most frequently turn out to be partial thumbnails or interrupted video transcodes left behind by an unexpected stop. File checks has no button that deletes the whole list. Frameleaf reads each file once and sorts it by itself, and **Photos found on the drive** shows what each one is. In the list itself, **Delete file** removes one file at a time, and asks first.

  :::info Regenerating derived files
  Run the missing-items jobs for thumbnails and encoded videos under **Settings → Computers & background work → Background work** and monitor server logs for any decode failures.
  :::

- **Missing files** indicate either manual file deletion inside Frameleaf's managed upload tree (which is unsupported) or an underlying storage/mount failure. Investigate storage health carefully and ask in [GitHub Discussions](https://github.com/Frameleaf/frameleaf-app/discussions) if you need help diagnosing the gap. **File checks** counts missing photos and videos apart from missing XMP files and from previews and playback copies, which Frameleaf can make again. Only photos and videos count as missing elsewhere in Settings. A photo is moved to Trash one at a time, never as a whole list.
- **Checksum mismatches** point either to silent disk/filesystem bit-rot or to in-place edits made directly to managed internal library files (unsupported). Inspect each reported asset; if you intentionally modified a file outside Frameleaf, remove the mismatched entry in the UI and upload the revised file cleanly.

## Startup Mount Verification {#folder-checks}

:::info Checked directories
Mount verification inspects six managed directories: `upload/`, `library/`, `thumbs/`, `encoded-video/`, `profile/`, and `backups/`.
:::

On startup, Frameleaf verifies read/write access and mount presence across every managed storage folder before accepting traffic. Startup aborts if any check fails:

1. Creating a hidden `.frameleaf` sentinel file in each folder on first boot.
2. Reading `.frameleaf` from each previously initialized folder.
3. Writing to `.frameleaf` in each folder to confirm write permissions.

During upgrades from older installs, a readable `.immich` sentinel file is automatically renamed to `.frameleaf` before the write check. If neither sentinel exists in a folder that was previously verified, startup still halts so Frameleaf never silently writes into an unmounted directory. Maintenance mode recognizes both sentinel filenames when inspecting an instance prior to boot.

These guards protect against broken host permissions and detached NAS/USB volume mounts.

### Troubleshooting Mount Check Errors {#common-issues}

:::note Preserve sentinel files
`.frameleaf` files act as mount sentinels—do not delete or manually fabricate them except when recovering from one of the explicit cases below.
:::

#### Missing `.frameleaf` Sentinel {#missing-frameleaf-files}

```text
Verifying system mount folder checks (enabled=true)
...
ENOENT: no such file or directory, open 'upload/encoded-video/.frameleaf'
```

This error means Frameleaf previously initialized the folder but can no longer read its `.frameleaf` marker. Typical causes:

- **Permissions changed:** The file exists, but the container UID/GID cannot read or write it.
- **Volume not mounted:** Your bind mount or network share failed to attach—fix the mount before restarting.
- **Accidental deletion:** Someone removed the hidden file; recreate it with `touch .frameleaf` only after verifying the correct volume is mounted.
- **Partial backup restore:** Restore all six managed folders. `thumbs/` and `encoded-video/` are not only caches: they can hold originals, such as the video half of a motion photo. If your backup does not have one of them, recreate `.frameleaf` in it, make the thumbnails and playback copies again, then check for missing files.

### Bypassing Mount Checks {#ignoring-the-checks}

:::danger Use only as a last resort
Startup mount checks exist to prevent split-brain writes when a drive fails to mount. Disable them only when you understand the exact root cause and accept the risk:
:::

```bash
FRAMELEAF_IGNORE_MOUNT_CHECK_ERRORS=true
```
