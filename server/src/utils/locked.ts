import { Expression, sql } from 'kysely';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { AlbumKind, AssetLockReason, AssetVisibility } from 'src/enum.js';

/**
 * The one Locked predicate (owner decision, September 22, 2026, FL-34).
 *
 * An asset is locked when it has an `asset_lock` record. Nothing else makes it locked: the upstream
 * `visibility = locked` is never stored (migration 2100000000320-AddAssetLock moved the old Locked
 * folder into lock records), and the sensitive projection (`asset.is_nsfw`) no longer hides anything
 * by itself. A lock is metadata, never a relocation: the asset keeps its stored visibility, albums,
 * favourites, tags, faces and stack.
 *
 * Who sees a locked asset: its owner, in an elevated (PIN-unlocked) session, and backend work (jobs,
 * sweeps, renders), which always may. Nobody else ever: not partners, album or space members, shared
 * links, or the owner's own ordinary sessions. Every read that could return another person's media or
 * run outside an elevated session applies one of the predicates below; a read of "Locked" (the API's
 * `visibility: locked`) is `isLocked`.
 *
 * In requests and responses `AssetVisibility.Locked` still stands for "locked", so older clients keep
 * working: `effectiveVisibility` reports `locked` for a locked asset, a request that sets
 * `visibility: locked` creates a lock, and a request for `visibility: locked` lists the Locked view.
 */

const assetRef = (assetAlias: string, column: string) => sql.ref(`${assetAlias}.${column}`);

/** True when the asset with this id is locked. */
export const lockedAssetIdExists = (assetId: Expression<unknown>) =>
  sql<boolean>`exists (select 1 from asset_lock where asset_lock."assetId" = ${assetId})`;

/** True when the asset under `assetAlias` is locked. */
export const isLocked = (assetAlias = 'asset') => lockedAssetIdExists(assetRef(assetAlias, 'id'));

/** True when the asset under `assetAlias` is not locked. */
export const isNotLocked = (assetAlias = 'asset') => sql<boolean>`not ${isLocked(assetAlias)}`;

/** True when the asset with this id is locked for one of `reasons`. */
export const lockedForReason = (reasons: AssetLockReason[], assetAlias = 'asset') =>
  reasons.length === 0
    ? sql<boolean>`false`
    : sql<boolean>`exists (
        select 1 from asset_lock
        where asset_lock."assetId" = ${assetRef(assetAlias, 'id')}
          and asset_lock.reason in (${sql.join(reasons.map((reason) => sql.lit(reason)))})
      )`;

/**
 * True when `asset`'s owner opted in to sharing their Locked items in one of `spaceIds`
 * (a shared space, `album.kind = 'space'`), `viewerId` is an accepted member of that space,
 * and `viewerId` is not a guardian of the owner (FL-2023).
 */
export const isSpaceSharedLocked = (viewerId: string, spaceIds: string[], assetAlias = 'asset') =>
  spaceIds.length === 0
    ? sql<boolean>`false`
    : sql<boolean>`(
        exists (
          select 1 from public.shared_space_locked_sync ssls
          inner join public.album space_album on space_album.id = ssls."spaceId"
            and space_album.kind = ${sql.lit(AlbumKind.Space)}
            and space_album."deletedAt" is null
          inner join public.album_user space_member on space_member."albumId" = space_album.id
            and space_member."userId" = ${viewerId}::uuid
          where ssls."spaceId" = any(${`{${spaceIds}}`}::uuid[])
            and ssls."userId" = ${assetRef(assetAlias, 'ownerId')}
        )
        and not exists (
          select 1 from public.user_guardian ug
          where ug."childId" = ${assetRef(assetAlias, 'ownerId')}
            and ug."guardianId" = ${viewerId}::uuid
        )
      )`;

/**
 * Locked media is its owner's alone, and only in an elevated session: the asset is not locked, or it
 * belongs to `lockedOwnerId` — or, when reading a shared space in an elevated session (`sharedSpaceIds`),
 * its owner opted in to sharing Locked items in that space. Pass the viewer as `lockedOwnerId` only
 * when their session is elevated (`getLockedOwnerId`); without it no locked asset matches, whoever owns it.
 */
export const notLockedOrOwnedBy = (
  lockedOwnerId: string | undefined,
  assetAlias = 'asset',
  sharedSpaceIds?: string[],
) => {
  if (!lockedOwnerId) {
    return isNotLocked(assetAlias);
  }
  if (sharedSpaceIds?.length) {
    return sql<boolean>`(${isNotLocked(assetAlias)} or ${assetRef(assetAlias, 'ownerId')} = ${lockedOwnerId}::uuid or ${isSpaceSharedLocked(lockedOwnerId, sharedSpaceIds, assetAlias)})`;
  }
  return sql<boolean>`(${isNotLocked(assetAlias)} or ${assetRef(assetAlias, 'ownerId')} = ${lockedOwnerId}::uuid)`;
};

/**
 * The locks every ordinary view reveals to the owner's elevated session: every reason. Owner decisions,
 * September 27, 2026 (FL-195 and its follow-up): once unlocked, the owner's Locked items — their
 * sensitive marks, detections and the items moved over from the old Locked folder — behave like any
 * other item everywhere: timeline, search, Explore, memories, people, albums, the map, tags, folders,
 * Studio, bulk actions and downloads. While locked they keep their places and associations but show
 * nowhere. (Locked-rule matches are not lock records; they are hidden content, revealed the same way.)
 * This list is the one switch for that rule.
 */
export const REVEALED_LOCK_REASONS: readonly AssetLockReason[] = [
  AssetLockReason.Marked,
  AssetLockReason.Detected,
  AssetLockReason.FrameleafLockedFolder,
];

/** In memory: whether a lock of this reason is one an ordinary view reveals (`REVEALED_LOCK_REASONS`). */
export const isRevealedLockReason = (reason: AssetLockReason | string | null | undefined): boolean =>
  !!reason && (REVEALED_LOCK_REASONS as readonly string[]).includes(reason);

/**
 * Locked media an ordinary view shows: none, except `revealOwnerId`'s own items locked for a revealed
 * reason. Pass the viewer only when their session is elevated (`getLockedOwnerId`).
 */
export const revealedLockScope = (revealOwnerId: string | undefined, assetAlias = 'asset') => {
  if (!revealOwnerId) {
    return isNotLocked(assetAlias);
  }

  // One NOT EXISTS, which PostgreSQL joins once; `not locked or (owned and locked for …)` is looked up twice for
  // every photo (FL-2529). An item has at most one lock.
  return sql<boolean>`not exists (
        select 1 from asset_lock
        where asset_lock."assetId" = ${assetRef(assetAlias, 'id')}
          and not (${assetRef(assetAlias, 'ownerId')} = ${revealOwnerId}::uuid
            and asset_lock.reason in (${sql.join(REVEALED_LOCK_REASONS.map((reason) => sql.lit(reason)))}))
      )`;
};

/**
 * Timeline or Archive, and not locked: what an ordinary read shows. With `revealOwnerId` (the viewer,
 * elevated) that owner's own revealed locks show too (`revealedLockScope`, FL-195).
 */
export const isDefaultVisible = (assetAlias = 'asset', revealOwnerId?: string) =>
  sql<boolean>`(${assetRef(assetAlias, 'visibility')} in (${sql.lit(AssetVisibility.Archive)}, ${sql.lit(AssetVisibility.Timeline)}) and ${revealedLockScope(revealOwnerId, assetAlias)})`;

/**
 * On the timeline and not locked. With `revealOwnerId` (the viewer, elevated) that owner's own revealed
 * locks on the timeline show too (FL-195: unlocked, they behave like any other item).
 */
export const isTimelineVisible = (assetAlias = 'asset', revealOwnerId?: string) =>
  visibilityIs(AssetVisibility.Timeline, assetAlias, revealOwnerId);

/**
 * What memory generation reads (FL-195 follow-up, owner decision, September 27, 2026: "memories
 * should be generated"): the owner's items on the timeline, Locked or not. It never serves a read
 * by itself: a memory holding an item a session may not see is hidden from that session entirely
 * (`memoryHasNoHiddenItem`), so a generated title or place never describes a Locked item to it.
 */
export const isOnTimelineWhateverLock = (assetAlias = 'asset') =>
  sql<boolean>`${assetRef(assetAlias, 'visibility')} = ${sql.lit(AssetVisibility.Timeline)}`;

/**
 * A requested visibility as an API caller means it: `locked` is a locked asset that is not the hidden
 * video part of a live photo (that part locks with its photo but never lists on its own, as before);
 * any other value is that stored visibility on an asset that is not locked, or, with `revealOwnerId`,
 * one of that owner's own revealed locks (`revealedLockScope`).
 */
export const visibilityIs = (visibility: AssetVisibility, assetAlias = 'asset', revealOwnerId?: string) =>
  visibility === AssetVisibility.Locked
    ? sql<boolean>`(${assetRef(assetAlias, 'visibility')} != ${sql.lit(AssetVisibility.Hidden)} and ${isLocked(assetAlias)})`
    : sql<boolean>`(${assetRef(assetAlias, 'visibility')} = ${sql.lit(visibility)} and ${revealedLockScope(revealOwnerId, assetAlias)})`;

/** True when the asset matches any of the requested visibilities (see `visibilityIs`). */
export const visibilityIn = (visibilities: AssetVisibility[], assetAlias = 'asset', revealOwnerId?: string) =>
  visibilities.length === 0
    ? sql<boolean>`false`
    : sql<boolean>`(${sql.join(
        visibilities.map((visibility) => visibilityIs(visibility, assetAlias, revealOwnerId)),
        sql` or `,
      )})`;

/**
 * The visibility an API caller sees: `locked` for a locked asset, the stored visibility otherwise. The
 * hidden video part of a live photo stays `hidden`, locked or not.
 */
export const effectiveVisibility = (assetAlias = 'asset') =>
  sql<AssetVisibility>`(case
    when ${assetRef(assetAlias, 'visibility')} = ${sql.lit(AssetVisibility.Hidden)} then ${assetRef(assetAlias, 'visibility')}
    when ${isLocked(assetAlias)} then ${sql.lit(AssetVisibility.Locked)}::asset_visibility_enum
    else ${assetRef(assetAlias, 'visibility')}
  end)`;

/** Why the asset is locked, or null when it is not. */
export const lockReasonOf = (assetAlias = 'asset') =>
  sql<AssetLockReason | null>`(select asset_lock.reason from asset_lock where asset_lock."assetId" = ${assetRef(assetAlias, 'id')})`;

/**
 * The in-memory counterpart for a row a repository returned: locked when it carries `isLocked`
 * (select `isLocked().as('isLocked')`) or an effective visibility of `locked`
 * (select `effectiveVisibility().as('visibility')`).
 */
export const isLockedRow = (asset: { isLocked?: boolean | null; visibility?: AssetVisibility | string | null }) =>
  asset.isLocked === true || asset.visibility === AssetVisibility.Locked;

/**
 * `effectiveVisibility` for a row a repository returned with `isLocked` selected: `locked` for a locked
 * asset (the hidden video part of a live photo stays `hidden`), the stored visibility otherwise.
 */
export const effectiveVisibilityOf = (asset: { visibility: AssetVisibility; isLocked?: boolean | null }) =>
  asset.isLocked && asset.visibility !== AssetVisibility.Hidden ? AssetVisibility.Locked : asset.visibility;

/**
 * The one viewer whose own locked media a read may include: the viewer, in an elevated session.
 * Shared links are never elevated.
 */
export const getLockedOwnerId = (auth: AuthDto): string | undefined => {
  if (auth.sharedLink) {
    return undefined;
  }

  return auth.session?.hasElevatedPermission ? auth.user.id : undefined;
};

/** FL-721 (spec §6.2): why a partner's copy of an encrypted Locked item doesn't open for them now. */
export type PartnerLockedReason = 'not-ready' | 'owner-passphrase';

export interface PartnerLockedEncryptionView {
  openable: boolean;
  reason?: PartnerLockedReason;
  ownerName: string;
}

/**
 * FL-721 (spec §6.2): what a partner's copy of an owner's encrypted Locked item shows. It opens when a
 * loaded key the partner may use opens it, or when it carries the partner's own entry (their own PIN
 * opens it). Otherwise an Advanced Security owner's item needs the owner's passphrase, and a PIN-mode
 * owner's item is "not ready" until the owner next opens Locked (the re-wrap adds the partner).
 *
 * Display only: the header's entries never decide access, which is the copy's ownership and the key
 * holder's `canRead` on every read.
 */
export const partnerLockedEncryptionView = ({
  ownerName,
  ownerMode,
  usable,
  hasOwnEntry,
}: {
  ownerName: string;
  ownerMode: 'pin' | 'advanced' | null;
  usable: boolean;
  hasOwnEntry: boolean;
}): PartnerLockedEncryptionView => {
  if (usable || hasOwnEntry) {
    return { openable: true, ownerName };
  }
  return { openable: false, reason: ownerMode === 'advanced' ? 'owner-passphrase' : 'not-ready', ownerName };
};
