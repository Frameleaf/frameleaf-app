# Startup and Runtime Errors

## Inconsistent Media Location {#inconsistent-media-location}

:::caution
This check inspects the media mount path _inside the server container_. Do not relocate files on your host filesystem solely to silence this error.
:::

During boot, Frameleaf inspects its configured media root and compares it against the asset paths already stored in PostgreSQL. If those locations diverge, startup halts with an **Inconsistent Media Location** error so data paths do not silently split.

Confirm that `FRAMELEAF_MEDIA_LOCATION` matches the container-side target of your `UPLOAD_LOCATION` bind mount and aligns with existing database records.

When intentionally changing the container-side media directory, follow this sequence:

1. Shut down the Frameleaf server stack.
2. Point `FRAMELEAF_MEDIA_LOCATION` to the new in-container path.
3. Update the container path on the right side of the `UPLOAD_LOCATION` volume mount to match.
4. Start Frameleaf again.

On the next startup, Frameleaf recognizes the moved container path and rewrites stored database paths automatically.

## Schema Drift {#schema-drift}

Schema drift occurs when the live PostgreSQL tables, indexes, or constraints differ from the schema expected by the running Frameleaf version. Common causes include manual SQL modifications or an incomplete database restore.

Unreconciled drift can break queries, trigger application errors, or allow duplicate uploads (for example, when checksum constraints are absent). Restore from a verified backup or reconcile the schema before resuming normal writes.
