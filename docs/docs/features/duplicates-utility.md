# Finding and Resolving Duplicates

Frameleaf includes a visual duplicate detector powered by machine learning to surface near-identical photos and videos across your library. Duplicate scanning is enabled out of the box; see [Jobs and Workers](/administration/jobs-workers) for details on when detection jobs run.

Once assets are grouped as potential duplicates, review them by opening **Library Care** at the bottom of the sidebar—or **Settings → Utilities**—and selecting **Duplicate review**.

## Reviewing duplicate groups

For each detected group, choose which items to keep and which to send to the trash. If you keep two or more items from the same group, Frameleaf can automatically combine the kept items into a stack.

### How Frameleaf picks a suggested keeper

When you inspect suggestions or choose **Keep suggested**, Frameleaf ranks candidates in a group using three rules in order:

1. **File format priority** — RAW originals rank first, followed by HEIC/HEIF, then all remaining formats.
2. **Byte size** — when candidates share the same format tier, the larger file is preferred as the higher-quality copy.
3. **EXIF completeness** — ties break in favor of the asset carrying more EXIF metadata fields.

Photo bursts do not receive an automatic suggestion so you can choose your preferred frames manually.

### Automatic metadata merging

When you resolve a duplicate group by keeping **exactly one** asset and trashing at least one other, Frameleaf merges metadata from every trashed copy onto the surviving asset. If you keep more than one asset, only [private notes](./xmp-sidecars.md#private-notes) are carried over, to each copy you keep; no other metadata is merged—each kept item retains its own attributes and is simply unlinked from the duplicate group.

| Field        | Merge behavior                                                                            |
| ------------ | ----------------------------------------------------------------------------------------- |
| Albums       | The surviving asset joins every album that any trashed duplicate belonged to.             |
| Favorite     | Marked as a favorite if any item in the group was favorited.                              |
| Rating       | Preserves the highest star rating present across the group.                               |
| Description  | Concatenates descriptions from all items in the group onto the kept asset.                |
| Visibility   | Applies the strictest visibility level found in the group.                                |
| Location     | Copies GPS coordinates when all geolocated items in the group share matching coordinates. |
| Tags         | Combines all tags across the group onto the surviving asset.                              |
| Private note | Adds each different note from the trashed copies below the kept asset's own.              |

### When Frameleaf refuses to remove a copy

Some removals would lose something the kept copy does not have. Frameleaf leaves the whole group as it was, and Duplicate review says why:

- **A copy you did not keep has edits or its own Live Photo motion.** Keep that copy instead, or keep all.
- **The copy you kept is damaged or missing, and a healthy copy would be removed.** Keep a healthy copy instead.

When Frameleaf can tell beforehand that a group holds edits or motion to protect, Duplicate review says so before you decide. The server log also records why a group was not changed.
