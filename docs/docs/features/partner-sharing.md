---
title: Partner Sharing
---

# Sharing Libraries with a Partner

Partner sharing gives another account on your Frameleaf server its own live copies of your photos, videos, albums, and collections so they appear directly in their library and timeline. Sharing works in one direction—each person independently decides whether to share back.

## How partner copies work

Every shared item belongs to its recipient while referencing the same underlying media file on disk, avoiding duplicate storage, re-uploads, or repeated ML analysis. A recipient's library holds at most one copy of identical content (counting items in trash). External-library assets and Hidden items are omitted, except that Live Photos include their hidden motion clip.

Copies inherit metadata, tags, face assignments, and snapshots of photo edits or Studio develop versions. Stacks and duplicate groups are maintained independently per recipient, and favorites and trash always stay private to each person.

Descriptions, locations, capture timestamps, ratings, tags, faces, and visibility continue syncing from the sender until the recipient explicitly edits that field. Album names, descriptions, covers, membership, icons, colors, and nesting follow the same override-on-edit rule. Renaming or moving a tag propagates across affected items, including nested child tags.

### Album nesting and hierarchy

Albums retain their hierarchy when copied: a nested album lands inside the recipient's copy of its parent album or collection. If the parent was excluded or deleted by the recipient, the album falls back to the nearest existing ancestor or the top level. Shared spaces and custom manual album ordering are not duplicated. When sharing with **Only what I choose**, collections are omitted and only selected albums nest inside one another.

Once a recipient moves a copied album to another location, Frameleaf respects that placement permanently without altering the sender's layout.

### Locked items and Locked rules

Locked photos and videos—along with anything matched by the sender's Locked rules (people, pets, and tags)—arrive locked in the recipient's library. Recipients unlock them with their **own** PIN; a sender's PIN never unlocks another user's Locked view.

Partner sharing is the sole mechanism that shares media hidden by Locked rules: shared albums, spaces, public links, and direct item shares never expose them (see [Locked](/features/locked#locked-rules-and-what-you-shared)).

## Enabling partner sharing

1. Go to **Settings → People & sharing → Partners & recipient groups**.
2. Choose **Add partner**, pick the recipient account, and confirm.
3. Existing media backfills in the background while new additions mirror automatically.

Interrupted syncs resume cleanly without creating duplicate records, finishing Live Photo pairing, tags, faces, album memberships, and onward sharing while preserving any edits the recipient already made.

## Ending a partnership

Select **Stop sharing** beside a partner and confirm. All copies already delivered remain in the recipient's library but detach from future source updates; any reverse sharing they granted you stays active.

Permanently deleting a received photo/video or deleting a received album is remembered—later retries, backfills, scope edits, or re-establishing the partnership never resurrect deleted copies. Deleting a copy never touches the sender's library, deleting a copied album preserves its assets and child albums, and trashing a copy uses standard library trash recovery.
