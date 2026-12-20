# XMP Sidecar Files

Frameleaf reads and writes `.xmp` sidecar files—companion XML files placed beside photos and videos to store metadata without modifying original media bytes. Metadata extraction imports supported fields from existing `.xmp` sidecars, and the Sidecar Write job exports Frameleaf edits back out.

:::tip[Interoperability with desktop photo managers]
Applications such as Lightroom, Darktable, and digiKam can likewise write edits to `.xmp` sidecars so your originals stay untouched across tools.
:::

## Supported XMP fields

Sidecar updates merge Frameleaf's supported fields into any existing `.xmp` file instead of overwriting unrelated tags. Editing an asset's description, star rating, or tags queues a Sidecar Write job automatically.

| Attribute   | Written by Frameleaf                             | Read by Frameleaf (priority order)                                                                                                                                                                           |
| ----------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Description | `dc:description`, `tiff:ImageDescription`        | `dc:description`, `tiff:ImageDescription`                                                                                                                                                                    |
| Rating      | `xmp:Rating`                                     | `xmp:Rating`                                                                                                                                                                                                 |
| Date & time | `exif:DateTimeOriginal`, `photoshop:DateCreated` | `exif:SubSecDateTimeOriginal`, `exif:DateTimeOriginal`, `xmp:SubSecCreateDate`, `xmp:CreateDate`, `xmp:CreationDate`, `xmp:MediaCreateDate`, `xmp:SubSecMediaCreateDate`, `xmp:DateTimeCreated`             |
| Location    | `exif:GPSLatitude`, `exif:GPSLongitude`          | `exif:GPSLatitude`, `exif:GPSLongitude`                                                                                                                                                                      |
| Tags        | `digiKam:TagsList`                               | `digiKam:TagsList`, `lr:HierarchicalSubject`, `IPTC:Keywords`                                                                                                                                                |

:::note[Unmapped fields]
Other XMP/IPTC fields (such as `Creator`, `Source`, or Lightroom develop parameters) are left intact inside the `.xmp` file, though Frameleaf does not index them for search.
:::

## Sidecar naming conventions

Each sidecar must match its media file's base name:

- Preferred: `IMG_0001.jpg.xmp`
- Fallback: `IMG_0001.xmp`
- Ignored: `myphoto_meta.xmp` (unrelated filename)

When both `IMG_0001.jpg.xmp` and `IMG_0001.xmp` exist beside the same asset, Frameleaf reads and updates `IMG_0001.jpg.xmp`.

## Behavior with CLI uploads

1. **Detect** — during upload, the CLI looks for a matching `.xmp` file beside each media file.
2. **Copy & rename** — both files copy into Frameleaf's managed library following your storage template (for example, `upload/library/<user>/YYYY/YYYY-MM-DD/IMG_0001.jpg` and `IMG_0001.jpg.xmp`).
3. **Import** — supported metadata fields (description, date, rating, location, tags) populate the database.
4. **Write-back** — subsequent edits to description, rating, or tags in the web UI update both the database and the stored `.xmp` sidecar.

## Behavior with external libraries

1. **Discover** — the `DISCOVER` job links `.xmp` files sitting beside external assets in place without moving or renaming files.
2. **Import** — supported fields are parsed into Frameleaf's database.
3. **Write-back** — when the external volume is mounted read-write, future metadata edits write back to the original `.xmp` file on disk.

:::danger[Read-only external mounts]
If an external library volume is mounted `:ro`, Frameleaf cannot persist edits to either the `.xmp` file or the database—metadata changes will fail silently without an error prompt.
:::

## Administrator sidecar jobs

Manage sidecar indexing from **Settings → Computers & background work → Background work** under the **Photo detail files** queue:

| Background job | UI action             | Purpose                                                                                |
| -------------- | --------------------- | -------------------------------------------------------------------------------------- |
| `DISCOVER`     | **Find detail files** | Scans for unlinked `.xmp` files alongside existing assets and attaches them            |
| `SYNC`         | **Synchronize all**   | Re-reads linked `.xmp` files to refresh database metadata after external modifications |
