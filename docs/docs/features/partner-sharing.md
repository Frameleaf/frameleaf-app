---
title: Partner Sharing
---

# Sharing Libraries with a Partner

Partner sharing gives another account on your Frameleaf server its own live copies of your photos, videos, albums, and collections so they appear directly in their library and timeline. Sharing works in one direction—each person independently decides whether to share back.

## How partner copies work

Every shared item belongs to its recipient while referencing the same underlying media file on disk, avoiding duplicate storage, re-uploads, or repeated ML analysis. Thumbnails, previews, and the face pictures of copied people are shared the same way: Frameleaf makes new ones for the recipient only when they edit a copy, choose another face, or do not have the photo a face picture came from. A recipient's library holds at most one copy of identical content (counting items in trash). External-library assets and Hidden items are omitted, except that Live Photos include their hidden motion clip.

Copies inherit metadata, tags, face assignments, and snapshots of photo edits or Studio develop versions. Stacks and duplicate groups are maintained independently per recipient, and favorites and trash always stay private to each person.

Descriptions, locations, capture timestamps, ratings, tags, faces, and visibility continue syncing from the sender until the recipient explicitly edits that field. Album names, descriptions, covers, membership, icons, colors, and nesting follow the same override-on-edit rule. Renaming or moving a tag propagates across affected items, including nested child tags.

### Album nesting and hierarchy

Albums retain their hierarchy when copied: a nested album lands inside the recipient's copy of its parent album or collection. If the parent was excluded or deleted by the recipient, the album falls back to the nearest existing ancestor or the top level. Shared spaces and custom manual album ordering are not duplicated. When sharing with **Only what I choose**, collections are omitted and only selected albums nest inside one another.

Once a recipient moves a copied album to another location, Frameleaf respects that placement permanently without altering the sender's layout.

### Locked items and Locked rules

Locked photos and videos—along with anything matched by the sender's Locked rules (people, pets, and tags)—arrive locked in the recipient's library. Recipients unlock them with their **own** PIN; a sender's PIN never unlocks another user's Locked view.

Partner sharing—and Shared Space library sync when a contributor explicitly opts in—are the only mechanisms that share media hidden by Locked rules: regular shared albums, spaces, public links, and direct item shares never expose them unlocked (see [Locked](/features/locked#locked-rules-and-what-you-shared)).

## Enabling partner sharing

1. Go to **Settings → Sharing**.
2. Choose **Add a partner**, pick the recipient account, and confirm. If you have a Locked PIN, Frameleaf asks for it first, because your locked items go along.
3. Existing media backfills in the background while new additions mirror automatically.

Interrupted syncs resume cleanly without creating duplicate records, finishing Live Photo pairing, tags, faces, album memberships, and onward sharing while preserving any edits the recipient already made.

## Ending a partnership

- **From the sharer's side:** Select **Stop sharing** beside a partner and confirm. All copies already delivered remain in the recipient's library but detach from future source updates; any reverse sharing they granted you stays active.
- **From the recipient's side:** Select **Stop receiving** beside a partner who shares with you. You can choose to keep existing copies in your library (detached from future updates) or check **Also remove all copies** to delete your copies and copied albums from that partner in the background. You can also remove copies left over from former partners at any time under **Copies from former partners**. A large removal runs in batches, shows its progress there, and continues after a server restart. Removing copies never deletes the sharer's original files and clears copy history so those items can be reshared later (for example, through a Shared Space).

Permanently deleting an individual received photo/video or deleting a received album is remembered—later retries, backfills, scope edits, or re-establishing the partnership never resurrect deleted copies. Deleting a copy never touches the sender's library, deleting a copied album preserves its assets and child albums, and trashing a copy uses standard library trash recovery.

## Syncing a Shared Space to your library

Any member of a Shared Space can enable **Sync to my library** (under **Members → Just for you** in the space) to replicate partner-sharing semantics for only the items and albums in that space:

- Eligible photos and videos in the space copy into your own timeline as native items linked to the same physical files on disk—without duplicating storage or re-running ML analysis. Locked, sensitive, and rule-hidden items are excluded by default, unless a contributor explicitly enables **Share my Locked items when syncing** for their own items (which requires an unlocked session and delivers those copies already Locked behind each receiving member's own PIN).
- With **Sync albums** enabled, albums linked in the space are copied into your Albums and kept up to date automatically as items or album details change.
- Metadata, tags, album details, and person names follow source edits until you edit a field yourself; your edits stay private to your copy without affecting the sharer.
- When an item is flagged sensitive after it was copied, the copy becomes Locked behind your own PIN, and unlocks once the flag is cleared. If its contributor does not share Locked items with the space, the same happens when they lock the item, and the copy receives no other changes until the item is unlocked. A copy whose visibility you changed yourself stays as you left it. If you accepted a copy as safe, a sensitive flag on the contributor's item no longer locks it, but the copy still locks when the contributor locks the item or one of their Locked rules hides it.
- If the server stops or a background job is lost before a new item is copied, the server finds the missing copy at its next start or during nightly cleanup. Copies you deleted are not made again.
- Turning off sync leaves existing copies in your library detached from future updates, and **Remove synced copies** removes only your copies from that space so it can be re-synced cleanly later.
