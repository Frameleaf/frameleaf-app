import { Expression, ExpressionBuilder, sql } from 'kysely';
import { AlbumUserRole } from 'src/enum.js';
import { DB } from 'src/schema/index.js';
import { isLocked, isNotLocked } from 'src/utils/locked.js';

/**
 * SQL: `album_asset` belongs to `albumId` directly or to any album nested under it (`album_closure`).
 * Naming `albumId` itself as well as `album_closure` also protects albums whose closure self-row was not
 * written (for example older smart albums). One list of ids, never `or exists`: the query then starts from
 * these albums' items through the `albumId` index instead of reading every album's.
 */
export const isInAlbumOrDescendant = (albumId: Expression<unknown> = sql.ref('album.id')) =>
  sql<boolean>`album_asset."albumId" in (
    select ${albumId}
    union all
    select ac.id_descendant from album_closure ac where ac.id_ancestor = ${albumId}
  )`;

/** SQL: `asset` is owned by an owner of `albumId`. */
export const isOwnedByAlbumOwner = (albumId: Expression<unknown> = sql.ref('album.id'), assetAlias = 'asset') =>
  sql<boolean>`exists (
    select 1 from album_user au
    where au."albumId" = ${albumId}
      and au.role = ${sql.lit(AlbumUserRole.Owner)}
      and au."userId" = ${sql.ref(`${assetAlias}.ownerId`)}
  )`;

/**
 * SQL: strictly more than 80% of the album's non-deleted items (direct or in nested albums) are Locked
 * (`locked * 5 > total * 4`). Such an album takes a Locked photo as its automatic cover like any other; every other
 * album takes an unlocked one first. It never limits which Locked photo the owner may choose (FL-2210).
 */
export const isMostlyLockedAlbum = (albumId: Expression<unknown> = sql.ref('album.id')) => sql<boolean>`(
  select count(distinct album_asset."assetId") filter (where ${isLocked('asset')}) * 5
       > count(distinct album_asset."assetId") * 4
  from album_asset
  inner join asset on asset.id = album_asset."assetId" and asset."deletedAt" is null
  where ${isInAlbumOrDescendant(albumId)}
)`;

/**
 * The album assets (direct or in nested albums) that may serve as its stored cover:
 * - Never trashed.
 * - Unlocked items are always eligible.
 * - Any Locked item the album's owner owns is eligible (FL-2210): it is shown only to them, when unlocked, and
 *   everyone else sees a safe substitute in their view only.
 */
export const albumCoverCandidates = (eb: ExpressionBuilder<DB, 'album'>) =>
  eb
    .selectFrom('album_asset')
    .innerJoin('asset', (join) => join.onRef('album_asset.assetId', '=', 'asset.id').on('asset.deletedAt', 'is', null))
    .where(isInAlbumOrDescendant(sql.ref('album.id')))
    .where((inner) => inner.or([isNotLocked('asset'), isOwnedByAlbumOwner(sql.ref('album.id'))]));

// The automatic cover an album takes (which candidate, in what order) is `albumCoverReplacement` in
// `src/utils/cover-references.ts`: weighted attributes (favorites, 4-5 star ratings, Best Photos >= 0.9)
// overriding newest only when present, unlocked items before Locked ones unless the album is mostly Locked, direct
// items before nested albums, never an unlocked sensitive one for a shared album unless it is mostly Locked (and
// shared viewers always receive a safe substitute on read).
