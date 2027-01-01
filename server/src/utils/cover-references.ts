import { type Expression, type ExpressionBuilder, type Kysely, sql } from 'kysely';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { JobRepository } from 'src/repositories/job.repository.js';
import type { PersonRepository } from 'src/repositories/person.repository.js';
import { BEST_PHOTOS_MIN_SCORE } from 'src/dtos/best-photos.dto.js';
import { AlbumKind, AlbumUserRole, AssetVisibility, JobName, PetObservationState } from 'src/enum.js';

import { DB } from 'src/schema/index.js';
import {
  albumCoverCandidates,
  isInAlbumOrDescendant,
  isMostlyLockedAlbum,
  isOwnedByAlbumOwner,
} from 'src/utils/album-cover.js';
import { linkAlbumContentIds } from 'src/utils/album-subtree.js';
import { anyUuid, asUuid, hiddenAssetIdExists, isPrintBack, nsfwAssetIdExists } from 'src/utils/database.js';
import { type HiddenContentQueryOptions, everyOwnersRules } from 'src/utils/hidden-content.js';
import { isLockedAssetId, isUnlockedAsset } from 'src/utils/locked-state.js';
import { archivedAllowedInPeople } from 'src/utils/people-visibility.js';
/**
 * Locked photos are never covers (owner decisions, September 22, 2026, FL-53).
 *
 * A cover, a featured photo or a person's face thumbnail is shown wherever its owner is listed: to
 * other album and space members, in shared links, on the people and pets pages, and to clients that
 * sync. None of those viewers may see Locked media, so a photo that becomes Locked stops being every
 * such reference at once, and each takes a replacement where one exists. Every reference to an asset
 * used as a picture of something else is here:
 *
 * - `album.albumThumbnailAssetId`, for albums, collections and shared spaces alike (all album rows).
 * - `shared_space_person.coverAssetId`, a shared space's picture for a linked person.
 * - `person.faceAssetId`, a person's featured face. `thumbnailPath` is cleared at the same time, so the
 *   crop cut from the Locked photo is never served again; the thumbnail is generated anew from the new
 *   face (`queueReleasedPersonThumbnails` after the transaction, or the nightly missing-thumbnail sweep
 *   for callers that cannot queue jobs).
 * - `pet.featuredAssetId`, a pet's featured photo.
 * - `user.profileImageAssetId`, the photo a profile picture was copied from. The picture is a copy, so
 *   replacing it means generating a new image, which cannot happen inside this transaction; it is
 *   refused from the moment of the move (`UserService.getProfileImage`) and replaced right after it
 *   (`replaceLockedProfileImages`).
 *
 * How a replacement is chosen (owner decision 4): only photos that are neither Locked nor trashed, and
 * in a shared context only photos every member may see (not sensitive either). Among those, photos
 * marked as Best Photos come first, the highest score first, and then the rule each reference had
 * before: the newest. Where the context is private, sensitive photos come last rather than never.
 *
 * Membership is untouched: a Locked photo stays in its albums, spaces, people and pets, and each read
 * hides it from whoever may not see it. Only the covers are released.
 *
 * Call it after the Locked change and in the same transaction, so a cover and the Locked state never
 * disagree. It must be a separate statement from the asset update, because a statement does not see
 * the rows another part of the same statement changes and would pick the asset again. Unaffected ids
 * are ignored, so it is safe after any update.
 */
export const releaseLockedCoverReferences = async (db: Kysely<DB>, assetIds: string[]): Promise<void> => {
  if (assetIds.length === 0) {
    return;
  }
  const scores = await getBestPhotoScoreTable(db);
  await releaseAlbumCovers(db, assetIds, scores);
  await releaseSharedSpacePersonCovers(db, assetIds, scores);
  await releasePersonFaces(db, assetIds, scores);
  await releasePetFeaturedPhotos(db, assetIds, scores);
};
/** The canonical Best Photos score table. */
export type BestPhotoScoreTable = 'public.asset_best_photo_score';
export const getBestPhotoScoreTable = (_db: Kysely<DB>): Promise<BestPhotoScoreTable> =>
  Promise.resolve('public.asset_best_photo_score');
/**
 * SQL sort key, descending: a photo marked as a Best Photo sorts by its score, before every photo that
 * is not (-1). Mirrors `BestPhotosRepository.getBestPhotos` with the Explore threshold.
 */
export const bestPhotoRank = (scores: BestPhotoScoreTable, assetId: Expression<unknown>) => sql<number>`coalesce((
    select best_photo.score
    from ${sql.table(scores)} as best_photo
    where best_photo."assetId" = ${assetId}
      and best_photo.score >= ${sql.lit(BEST_PHOTOS_MIN_SCORE)}
  ), -1)`;
/** SQL sort key, ascending: photos that are not sensitive first. */
const sensitiveLast = (assetId: Expression<unknown>) => sql<boolean>`${nsfwAssetIdExists(assetId)}`;
/**
 * SQL sort key, ascending: unlocked photos first, so an automatic cover shows before the PIN is entered, unless the
 * album is mostly Locked.
 */
const lockedLast = () => sql<boolean>`(not ${isUnlockedAsset()} and not ${isMostlyLockedAlbum(sql.ref('album.id'))})`;
/** SQL: the photo is not sensitive, so every member of a shared context may see it. */
const isNotSensitive = (assetId: Expression<unknown>) => sql<boolean>`not ${nsfwAssetIdExists(assetId)}`;
/**
 * SQL: someone besides its owner sees this album row and so its cover: a shared space, an album with
 * members, one linked into a shared space, or one with a shared link.
 */
export const isSharedAlbum = (eb: ExpressionBuilder<DB, 'album'>) =>
  eb.or([
    eb('album.kind', '=', sql.lit(AlbumKind.Space)),
    eb.exists(
      eb
        .selectFrom('album_user')
        .select(sql.lit(1).as('shared'))
        .whereRef('album_user.albumId', '=', 'album.id')
        .where('album_user.role', '!=', sql.lit(AlbumUserRole.Owner)),
    ),
    eb.exists(
      eb
        .selectFrom('shared_space_album')
        .select(sql.lit(1).as('shared'))
        .whereRef('shared_space_album.linkedAlbumId', '=', 'album.id'),
    ),
    eb.exists(
      eb.selectFrom('shared_link').select(sql.lit(1).as('shared')).whereRef('shared_link.albumId', '=', 'album.id'),
    ),
  ]);
const HIGH_RATING_MIN_STARS = 4;

/** SQL sort key, descending: 4 or 5 stars (`asset_exif.rating >= 4`), otherwise 0. */
export const highStarRating = (assetId: Expression<unknown>) => sql<number>`coalesce((
    select exif.rating
    from public.asset_exif as exif
    where exif."assetId" = ${assetId}
      and exif.rating >= ${sql.lit(HIGH_RATING_MIN_STARS)}
  ), 0)`;

/**
 * SQL sort key, descending: weighted album cover attributes that override newest only when at least
 * one candidate in the album has them (every plain item ties at 0 and falls through to `fileCreatedAt DESC`):
 *   4: Favorite + 4-5 stars
 *   3: Favorite or 5 stars
 *   2: 4 stars
 *   1: Best Photo (score >= 0.9)
 *   0: Plain (unweighted -> newest)
 */
export const coverAttributeTier = (scores: BestPhotoScoreTable, assetAlias = 'asset') => {
  const idRef = sql.ref(`${assetAlias}.id`);
  const favRef = sql.ref(`${assetAlias}.isFavorite`);
  const rating = highStarRating(idRef);
  const best = bestPhotoRank(scores, idRef);
  return sql<number>`case
    when ${favRef} and ${rating} >= ${sql.lit(HIGH_RATING_MIN_STARS)} then 4
    when ${favRef} or ${rating} >= 5 then 3
    when ${rating} >= ${sql.lit(HIGH_RATING_MIN_STARS)} then 2
    when ${best} >= ${sql.lit(BEST_PHOTOS_MIN_SCORE)} then 1
    else 0
  end`;
};

const joinedHighStarRating = (exifAlias: string) =>
  sql<number>`case when ${sql.ref(`${exifAlias}.rating`)} >= ${sql.lit(HIGH_RATING_MIN_STARS)} then ${sql.ref(`${exifAlias}.rating`)} else 0 end`;

const joinedBestPhotoRank = (bestAlias: string) =>
  sql<number>`case when ${sql.ref(`${bestAlias}.score`)} >= ${sql.lit(BEST_PHOTOS_MIN_SCORE)} then ${sql.ref(`${bestAlias}.score`)} else -1 end`;

const joinedCoverAttributeTier = (exifAlias: string, bestAlias: string, assetAlias = 'asset') => {
  const favRef = sql.ref(`${assetAlias}.isFavorite`);
  const ratingRef = sql.ref(`${exifAlias}.rating`);
  const scoreRef = sql.ref(`${bestAlias}.score`);
  return sql<number>`case
    when ${favRef} and ${ratingRef} >= ${sql.lit(HIGH_RATING_MIN_STARS)} then 4
    when ${favRef} or ${ratingRef} >= 5 then 3
    when ${ratingRef} >= ${sql.lit(HIGH_RATING_MIN_STARS)} then 2
    when ${scoreRef} >= ${sql.lit(BEST_PHOTOS_MIN_SCORE)} then 1
    else 0
  end`;
};

/**
 * The automatic cover an album, collection or shared space takes: one of its own items (or an item
 * from a nested album when it has none of its own), never trashed; an unlocked item, else
 * a Locked one the album owner owns (either, when more than 80% of the album's items are Locked). Weighted
 * attributes (favorites, 4-5 star ratings, Best Photos >= 0.9) override newest only when present;
 * otherwise the newest item wins.
 */
export const albumCoverReplacement = (eb: ExpressionBuilder<DB, 'album'>, scores: BestPhotoScoreTable) =>
  eb
    .selectFrom('album_asset')
    .innerJoin('asset', 'asset.id', 'album_asset.assetId')
    .leftJoin('asset_exif as cover_exif', 'cover_exif.assetId', 'asset.id')
    .leftJoin(sql<{ assetId: string; score: number }>`${sql.table(scores)}`.as('cover_best'), (join) =>
      join.onRef('cover_best.assetId', '=', 'asset.id'),
    )
    .select('album_asset.assetId')
    .where(isInAlbumOrDescendant(sql.ref('album.id')))
    .where('asset.deletedAt', 'is', null)
    .where((inner) => inner.or([isUnlockedAsset(), isOwnedByAlbumOwner(sql.ref('album.id'))]))
    .where((inner) =>
      inner.or([
        inner.not(isSharedAlbum(eb)),
        isNotSensitive(sql.ref('asset.id')),
        inner.and([
          isOwnedByAlbumOwner(sql.ref('album.id')),
          inner.or([inner.not(isUnlockedAsset()), isMostlyLockedAlbum(sql.ref('album.id'))]),
        ]),
      ]),
    )
    .orderBy(lockedLast(), 'asc')
    .orderBy(sensitiveLast(sql.ref('asset.id')), 'asc')
    .orderBy(sql<boolean>`album_asset."albumId" != album.id`, 'asc')
    .orderBy(joinedCoverAttributeTier('cover_exif', 'cover_best', 'asset'), 'desc')
    .orderBy(joinedHighStarRating('cover_exif'), 'desc')
    .orderBy(joinedBestPhotoRank('cover_best'), 'desc')
    .orderBy('asset.fileCreatedAt', 'desc')
    .orderBy('asset.id', 'desc')
    .limit(sql.lit(1));

/** Who is looking at the cover: a member of the album, or a visitor of a link to it (FL-2195). */
export type SharedViewerCoverScope =
  | { viewerUserId: string }
  | { viewerUserRef: Expression<unknown> }
  | { sharedLinkOwnerId: string; includeSubAlbums: boolean; linkAlbumId?: string };

/** The scope of a request: a link's own reach for its visitor (whose `auth.user` is the link's owner), else the user. */
export const sharedViewerCoverScope = ({ sharedLink, user }: AuthDto): SharedViewerCoverScope =>
  sharedLink
    ? {
        sharedLinkOwnerId: sharedLink.userId,
        includeSubAlbums: !!sharedLink.includeSubAlbums,
        ...(sharedLink.includeSubAlbums && sharedLink.albumId && { linkAlbumId: sharedLink.albumId }),
      }
    : { viewerUserId: user.id };

/**
 * SQL: `album_asset` belongs to `album` or to an album nested in it that this viewer reads. A member reads the albums
 * they have an `album_user` row on, which is also how a shared space gives access to the albums in it.
 */
const isInSharedViewerAlbumScope = (scope: SharedViewerCoverScope) => {
  if ('sharedLinkOwnerId' in scope) {
    if (!scope.includeSubAlbums) {
      return sql<boolean>`album_asset."albumId" = album.id`;
    }
    return sql<boolean>`album_asset."albumId" in ${linkAlbumContentIds(
      sql.ref('album.id'),
      scope.linkAlbumId ? asUuid(scope.linkAlbumId) : sql.ref('album.id'),
      asUuid(scope.sharedLinkOwnerId),
    )}`;
  }
  const viewer = 'viewerUserRef' in scope ? scope.viewerUserRef : asUuid(scope.viewerUserId);
  return sql<boolean>`(
    ${isInAlbumOrDescendant(sql.ref('album.id'))}
    and exists (
      select 1
      from album as cover_scope_album
      inner join album_user as cover_scope_member on cover_scope_member."albumId" = cover_scope_album.id
      where cover_scope_album.id = album_asset."albumId"
        and cover_scope_album."deletedAt" is null
        and (cover_scope_album.id = album.id or not cover_scope_album."isLocked")
        and cover_scope_member."userId" = ${viewer}
    )
  )`;
};

/**
 * The cover of `album` for someone other than its owner (another album/space member or a shared-link visitor), in
 * their response only: `cover` when they can open it, else the best photo they can open by the same weighted ranking,
 * else none. They can open a photo in an album they read that is never trashed, Locked, sensitive, hidden by anyone's
 * rules, or the back of a print. Every cover shown to such a viewer goes through here (FL-2195).
 */
export const sharedViewerAlbumCover = (
  eb: ExpressionBuilder<DB, 'album'>,
  scores: BestPhotoScoreTable,
  scope: SharedViewerCoverScope,
  options: HiddenContentQueryOptions = {},
  cover: Expression<unknown> = sql.ref('album.albumThumbnailAssetId'),
) => {
  const hidden = hiddenAssetIdExists(sql.ref('asset.id'), {
    ...options,
    excludeNsfw: true,
    ...everyOwnersRules,
  });
  const readable = eb
    .selectFrom('album_asset')
    .innerJoin('asset', 'asset.id', 'album_asset.assetId')
    .select('album_asset.assetId')
    .where(isInSharedViewerAlbumScope(scope))
    .where('asset.deletedAt', 'is', null)
    .where(isUnlockedAsset())
    .where(sql<boolean>`not ${isPrintBack('asset')}`)
    .where(isNotSensitive(sql.ref('asset.id')))
    .$if(!!hidden, (qb) => qb.where(sql<boolean>`not ${hidden!}`));
  const substitute = readable
    .leftJoin('asset_exif as cover_exif', 'cover_exif.assetId', 'asset.id')
    .leftJoin(sql<{ assetId: string; score: number }>`${sql.table(scores)}`.as('cover_best'), (join) =>
      join.onRef('cover_best.assetId', '=', 'asset.id'),
    )
    .orderBy(sql<boolean>`album_asset."albumId" != album.id`, 'asc')
    .orderBy(joinedCoverAttributeTier('cover_exif', 'cover_best', 'asset'), 'desc')
    .orderBy(joinedHighStarRating('cover_exif'), 'desc')
    .orderBy(joinedBestPhotoRank('cover_best'), 'desc')
    .orderBy('asset.fileCreatedAt', 'desc')
    .orderBy('asset.id', 'desc')
    .limit(sql.lit(1));
  return sql<string | null>`case
    when ${cover} is null then null
    when ${eb.exists(readable.where(sql<boolean>`album_asset."assetId" = ${cover}`))} then ${cover}
    else (${substitute})
  end`;
};

/**
 * The cover of an album whose cover follows its newest item (FL-83, AL-13): the item taken last
 * (`fileCreatedAt`, the date the album timeline orders items by), under the same eligibility rules
 * as any automatic cover — direct items before nested albums, never trashed, Locked items after
 * unlocked ones unless more than 80% of the album's items are Locked, and sensitive items last (or
 * excluded on shared albums).
 */
export const albumNewestCover = (eb: ExpressionBuilder<DB, 'album'>) =>
  eb
    .selectFrom('album_asset')
    .innerJoin('asset', 'asset.id', 'album_asset.assetId')
    .select('album_asset.assetId')
    .where(isInAlbumOrDescendant(sql.ref('album.id')))
    .where('asset.deletedAt', 'is', null)
    .where((inner) => inner.or([isUnlockedAsset(), isOwnedByAlbumOwner(sql.ref('album.id'))]))
    .where((inner) =>
      inner.or([
        inner.not(isSharedAlbum(eb)),
        isNotSensitive(sql.ref('asset.id')),
        inner.and([
          isOwnedByAlbumOwner(sql.ref('album.id')),
          inner.or([inner.not(isUnlockedAsset()), isMostlyLockedAlbum(sql.ref('album.id'))]),
        ]),
      ]),
    )
    .orderBy(lockedLast(), 'asc')
    .orderBy(sensitiveLast(sql.ref('asset.id')), 'asc')
    .orderBy(sql<boolean>`album_asset."albumId" != album.id`, 'asc')
    .orderBy('asset.fileCreatedAt', 'desc')
    .orderBy('asset.id', 'desc')
    .limit(sql.lit(1));

const inAlbumOrAncestors = (eb: ExpressionBuilder<DB, 'album'>, albumIds: string[]) =>
  eb.or([
    eb('album.id', '=', anyUuid(albumIds)),
    eb(
      'album.id',
      'in',
      eb
        .selectFrom('album_closure')
        .select('album_closure.id_ancestor')
        .where('album_closure.id_descendant', '=', anyUuid(albumIds)),
    ),
  ]);

const isFollowsNewestAlbum = (eb: ExpressionBuilder<DB, 'album'>) =>
  eb.exists(
    eb
      .selectFrom(sql.table('public.album_cover_follows_newest').as('newest'))
      .select(sql.lit(1).as('1'))
      .where(sql.ref('newest.albumId'), '=', sql.ref('album.id')),
  );

/**
 * Write-time cover assignment and repair for repositories that mutate `album_asset` directly (smart
 * albums, classification rules, imports, captures, Connect uploads): assigns missing covers, repairs
 * invalid/departed covers (while preserving valid manual covers), and refreshes `coverFollowsNewest` albums in `albumIds` and their ancestor
 * collections. Safe to run inside the caller's transaction.
 */
export const assignMissingAlbumCovers = async (db: Kysely<DB>, albumIds: string[]): Promise<void> => {
  const uniqueIds = [...new Set(albumIds)];
  if (uniqueIds.length === 0) {
    return;
  }
  await db
    .updateTable('album')
    .set((eb) => ({ albumThumbnailAssetId: albumNewestCover(eb) }))
    .where((eb) => inAlbumOrAncestors(eb, uniqueIds))
    .where((eb) => isFollowsNewestAlbum(eb))
    .where((eb) => eb('album.albumThumbnailAssetId', 'is distinct from', albumNewestCover(eb)))
    .execute();

  const scores = await getBestPhotoScoreTable(db);
  await db
    .updateTable('album')
    .set((eb) => ({ albumThumbnailAssetId: albumCoverReplacement(eb, scores) }))
    .where((eb) => inAlbumOrAncestors(eb, uniqueIds))
    .where((eb) => eb.not(isFollowsNewestAlbum(eb)))
    .where((eb) =>
      eb.or([
        eb.and([
          eb('album.albumThumbnailAssetId', 'is', null),
          eb.exists(albumCoverCandidates(eb).select(sql`1`.as('1'))),
        ]),
        eb.and([
          eb('album.albumThumbnailAssetId', 'is not', null),
          eb.not(
            eb.exists(
              albumCoverCandidates(eb)
                .select(sql`1`.as('1'))
                .whereRef('album_asset.assetId', '=', 'album.albumThumbnailAssetId'),
            ),
          ),
        ]),
      ]),
    )
    .execute();
};

/**
 * Points every album that follows its newest item and holds one of these just unlocked photos at it again: the photo
 * may be the newest unlocked one now, or the album no longer mostly Locked. A cover somebody picked is left alone.
 */
export const refreshNewestCoversAfterUnlock = async (db: Kysely<DB>, assetIds: string[]): Promise<void> => {
  if (assetIds.length === 0) {
    return;
  }
  await db
    .updateTable('album')
    .set((eb) => ({ albumThumbnailAssetId: albumNewestCover(eb) }))
    .where((eb) => isFollowsNewestAlbum(eb))
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom('album_asset')
          .select(sql.lit(1).as('1'))
          .where('album_asset.assetId', '=', anyUuid(assetIds))
          .where(isInAlbumOrDescendant(sql.ref('album.id'))),
      ),
    )
    .where((eb) => eb('album.albumThumbnailAssetId', 'is distinct from', albumNewestCover(eb)))
    .execute();
  await resendAlbumsWithCover(db, assetIds);
};

/**
 * Sync sends an album only when its row changes, and works out the cover each viewer may see as it sends. An album
 * that keeps a cover whose Locked state just changed is touched, so every device gets the cover it may see now.
 */
const resendAlbumsWithCover = (db: Kysely<DB>, assetIds: string[]) =>
  db
    .updateTable('album')
    .set({ updatedAt: new Date() })
    .where('album.albumThumbnailAssetId', '=', anyUuid(assetIds))
    .execute();

/** A Locked photo stays the cover of its owner's albums (FL-2210), except where the cover follows the newest item. */
const releaseAlbumCovers = async (db: Kysely<DB>, assetIds: string[], scores: BestPhotoScoreTable) => {
  await db
    .updateTable('album')
    .set((eb) => ({
      albumThumbnailAssetId: sql<string | null>`case
        when ${isFollowsNewestAlbum(eb)} then (${albumNewestCover(eb)})
        else (${albumCoverReplacement(eb, scores)})
      end`,
    }))
    .where('album.albumThumbnailAssetId', '=', anyUuid(assetIds))
    .where(isLockedAssetId(sql.ref('album.albumThumbnailAssetId')))
    .where((eb) =>
      eb.or([
        isFollowsNewestAlbum(eb),
        eb.not(
          eb.exists(
            eb
              .selectFrom('asset as cover_asset')
              .select(sql.lit(1).as('1'))
              .whereRef('cover_asset.id', '=', 'album.albumThumbnailAssetId')
              .where(isOwnedByAlbumOwner(sql.ref('album.id'), 'cover_asset')),
          ),
        ),
      ]),
    )
    .execute();
  await resendAlbumsWithCover(db, assetIds);
};
/**
 * The picture a shared space shows for a linked person in place of one that became Locked: an item
 * already in the space that shows them and that every member may see (Timeline or Archive, not
 * trashed, not sensitive, as `AlbumUserRepository.getLinkedPersonCoverAssetId`); Best Photos first,
 * then the newest. None when there is no such item.
 */
export const sharedSpacePersonCover = (eb: ExpressionBuilder<DB, 'shared_space_person'>, scores: BestPhotoScoreTable) =>
  eb
    .selectFrom('asset')
    .innerJoin('album_asset', 'album_asset.assetId', 'asset.id')
    .innerJoin('asset_face', 'asset_face.assetId', 'asset.id')
    .select('asset.id')
    .whereRef('album_asset.albumId', '=', 'shared_space_person.albumId')
    .whereRef('asset_face.personGroupId', '=', 'shared_space_person.personGroupId')
    .where('asset.visibility', 'in', [sql.lit(AssetVisibility.Archive), sql.lit(AssetVisibility.Timeline)])
    .where(isUnlockedAsset())
    .where('asset.deletedAt', 'is', null)
    .where(isNotSensitive(sql.ref('asset.id')))
    .where('asset_face.deletedAt', 'is', null)
    .where('asset_face.isVisible', 'is', true)
    .orderBy(bestPhotoRank(scores, sql.ref('asset.id')), 'desc')
    .orderBy('asset.fileCreatedAt', 'desc')
    .limit(sql.lit(1));
const releaseSharedSpacePersonCovers = async (db: Kysely<DB>, assetIds: string[], scores: BestPhotoScoreTable) => {
  await db
    .updateTable('shared_space_person')
    .set((eb) => ({ coverAssetId: sharedSpacePersonCover(eb, scores) }))
    .where('shared_space_person.coverAssetId', '=', anyUuid(assetIds))
    .where(isLockedAssetId(sql.ref('shared_space_person.coverAssetId')))
    .execute();
};
/**
 * The face that stands in for a person once their featured face is on a Locked photo: another of
 * their visible faces on a photo neither Locked nor trashed; faces on photos that are not sensitive
 * first (as `PersonRepository.getBestFace` does), then Best Photos, then the newest. None when there
 * is no such face. An archived photo only when the owner includes archived photos in People (FL-795).
 */
export const nextPersonFace = (eb: ExpressionBuilder<DB, 'person'>, scores: BestPhotoScoreTable) =>
  eb
    .selectFrom('asset_face')
    .innerJoin('asset', 'asset.id', 'asset_face.assetId')
    .select('asset_face.id')
    .whereRef('asset_face.personGroupId', '=', 'person.personGroupId')
    .where('asset_face.deletedAt', 'is', null)
    .where('asset_face.isVisible', 'is', true)
    .where('asset.deletedAt', 'is', null)
    .where(isUnlockedAsset())
    // FL-795: archived only when the person's owner includes archived photos in People
    .where(archivedAllowedInPeople(sql.ref('person.ownerId')))
    .orderBy(sensitiveLast(sql.ref('asset.id')), 'asc')
    .orderBy(bestPhotoRank(scores, sql.ref('asset.id')), 'desc')
    .orderBy('asset.fileCreatedAt', 'desc')
    .limit(sql.lit(1));
const releasePersonFaces = async (db: Kysely<DB>, assetIds: string[], scores: BestPhotoScoreTable) => {
  await db
    .updateTable('person')
    // FL-1383: the stand-in is chosen here, not by the owner, even when the Locked one was their pick
    .set((eb) => ({ faceAssetId: nextPersonFace(eb, scores), thumbnailPath: '', isFeaturedFaceManual: false }))
    .where('person.faceAssetId', 'in', (eb) =>
      eb
        .selectFrom('asset_face')
        .select('asset_face.id')
        .where('asset_face.assetId', '=', anyUuid(assetIds))
        .where(isLockedAssetId(sql.ref('asset_face.assetId'))),
    )
    .execute();
};
/**
 * The featured photo a pet takes in place of one that became Locked (owner decision 1): the photo of
 * one of its confirmed observations, the pet owner's own and neither Locked nor trashed; photos that
 * are not sensitive first, then Best Photos, then the newest. None when there is no such photo.
 */
export const petFeaturedReplacement = (eb: ExpressionBuilder<DB, 'pet'>, scores: BestPhotoScoreTable) =>
  eb
    .selectFrom('pet_observation')
    .innerJoin('asset', 'asset.id', 'pet_observation.assetId')
    .select('asset.id')
    .whereRef('pet_observation.petId', '=', 'pet.id')
    .where('pet_observation.state', '=', sql.lit(PetObservationState.Confirmed))
    .whereRef('asset.ownerId', '=', 'pet.ownerId')
    .where('asset.deletedAt', 'is', null)
    .where(isUnlockedAsset())
    .orderBy(sensitiveLast(sql.ref('asset.id')), 'asc')
    .orderBy(bestPhotoRank(scores, sql.ref('asset.id')), 'desc')
    .orderBy('asset.fileCreatedAt', 'desc')
    .limit(sql.lit(1));
const releasePetFeaturedPhotos = async (db: Kysely<DB>, assetIds: string[], scores: BestPhotoScoreTable) => {
  await db
    .updateTable('pet')
    .set((eb) => ({ featuredAssetId: petFeaturedReplacement(eb, scores), updatedAt: new Date() }))
    .where('pet.featuredAssetId', '=', anyUuid(assetIds))
    .where(isLockedAssetId(sql.ref('pet.featuredAssetId')))
    .execute();
};
/**
 * FL-2127: a pet whose featured photo went to the Trash takes another, chosen as for one that became
 * Locked. Only a cover still on one of `assetIds` (any photo without them), and still trashed, moves.
 */
export const releaseTrashedPetCovers = async (db: Kysely<DB>, assetIds?: string[]): Promise<void> => {
  const scores = await getBestPhotoScoreTable(db);
  await db
    .updateTable('pet')
    .set((eb) => ({ featuredAssetId: petFeaturedReplacement(eb, scores), updatedAt: new Date() }))
    .$if(assetIds !== undefined, (qb) => qb.where('pet.featuredAssetId', '=', anyUuid(assetIds!)))
    .where('pet.featuredAssetId', 'in', (eb) =>
      eb.selectFrom('asset').select('asset.id').where('asset.deletedAt', 'is not', null),
    )
    .execute();
};
/** FL-2127: a pet left without a featured photo takes one again when a photo of it comes back from the Trash. */
export const fillPetCovers = async (db: Kysely<DB>, assetIds: string[]): Promise<void> => {
  const scores = await getBestPhotoScoreTable(db);
  await db
    .updateTable('pet')
    .set((eb) => ({ featuredAssetId: petFeaturedReplacement(eb, scores), updatedAt: new Date() }))
    .where('pet.featuredAssetId', 'is', null)
    .where('pet.id', 'in', (eb) =>
      eb
        .selectFrom('pet_observation')
        .select('pet_observation.petId')
        .where('pet_observation.assetId', '=', anyUuid(assetIds))
        .where('pet_observation.state', '=', sql.lit(PetObservationState.Confirmed)),
    )
    .execute();
};
/**
 * Queues a new thumbnail for every person whose featured face `releaseLockedCoverReferences` moved off
 * `assetIds`, or off another photo of their stacks that became Locked with them (FL-53). Call it once
 * the move into the Locked folder is committed; the thumbnail job reads the new face.
 */
export const queueReleasedPersonThumbnails = async (
  repositories: {
    person: Pick<PersonRepository, 'getMissingThumbnailsForAssets'>;
    job: Pick<JobRepository, 'queueAll'>;
  },
  assetIds: string[],
): Promise<void> => {
  if (assetIds.length === 0) {
    return;
  }
  const people = await repositories.person.getMissingThumbnailsForAssets(assetIds);
  const unique = new Map(people.map((person) => [`${person.ownerId}:${person.personGroupId}`, person]));
  if (unique.size === 0) {
    return;
  }
  await repositories.job.queueAll(
    unique
      .values()
      .map(
        ({ ownerId, personGroupId }) =>
          ({ name: JobName.PersonGenerateThumbnail, data: { ownerId, personGroupId } }) as const,
      )
      .toArray(),
  );
};
