import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import {
  ExpressionBuilder,
  Insertable,
  Kysely,
  NotNull,
  RawBuilder,
  SelectQueryBuilder,
  Selectable,
  ShallowDehydrateObject,
  Transaction,
  sql,
} from 'kysely';
import { jsonArrayFrom } from 'kysely/helpers/postgres';
import { isEmpty, isUndefined, omitBy } from 'lodash-es';
import { InjectKysely } from 'nestjs-kysely';
import { createHash, randomUUID } from 'node:crypto';
import type { Updateable } from 'kysely';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { SearchFilter } from 'src/dtos/search.dto.js';
import type { CameraIdentification } from 'src/utils/camera-identification.js';
import type { FontFacts } from 'src/utils/font-file.js';
import type { HiddenContentFilter, HiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import type { LockedVisibilityOptions } from 'src/utils/locked-visibility.js';
import { AssetFile, LockableProperty, Stack } from 'src/database.js';
import { Chunked, ChunkedArray, ChunkedSet, DummyValue, GenerateSql } from 'src/decorators.js';
import { AssetDevelopRevisionStatus } from 'src/dtos/asset-develop.dto.js';
import {
  AlbumUserRole,
  AssetFileType,
  AssetLockReason,
  AssetMetadataKey,
  AssetOrder,
  AssetOrderBy,
  AssetPathType,
  AssetStatus,
  AssetType,
  AssetVisibility,
  CalendarHeatmapType,
  ImageEnrichmentFilter,
  LibraryScope,
  LibraryThumbnailMode,
  LibraryViewScope,
  MediaHealthCategory,
  MediaHealthStatus,
  StudioExportVersionState,
  TimeBucketDateType,
} from 'src/enum.js';
import { publicationDatabase } from 'src/queue/transaction.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { VideoEditVersion } from 'src/repositories/asset-edit.repository.js';
import {
  type AssetLedgerAddedVia,
  type AssetLedgerReason,
  recordLedgerAccountRemoved,
  recordLedgerAdded,
  recordLedgerRemoved,
} from 'src/repositories/asset-ledger.repository.js';
import { lockFilePath } from 'src/repositories/physical-file.repository.js';
import { SmartAlbumRepository } from 'src/repositories/smart-album.repository.js';
import { DB } from 'src/schema/index.js';
import { AssetAudioTable, AssetKeyframeTable, AssetVideoTable } from 'src/schema/tables/asset-av.table.js';
import { AssetExifTable } from 'src/schema/tables/asset-exif.table.js';
import { AssetFileTable } from 'src/schema/tables/asset-file.table.js';
import { AssetJobStatusTable } from 'src/schema/tables/asset-job-status.table.js';
import { AssetMetadataTable } from 'src/schema/tables/asset-metadata.table.js';
import { AssetTable } from 'src/schema/tables/asset.table.js';
import { type AlbumFolderView, albumFolderPredicate, albumVersionCount } from 'src/utils/album-folders.js';
import { assetInAlbums, sharedAlbumIds } from 'src/utils/album-subtree.js';
import { companionFileName } from 'src/utils/asset-companion.js';
import { getLivePhotoMotion } from 'src/utils/asset.util.js';
import { refreshNewestCoversAfterUnlock, releaseLockedCoverReferences } from 'src/utils/cover-references.js';
import {
  anyUuid,
  asUuid,
  getHiddenContentFilter,
  hasHiddenLockedPrimary,
  hasPeople,
  hasPets,
  hiddenByOwnerRules,
  hiddenContentAssetIdExists,
  hiddenContentOrOthersRules,
  inSharedAlbum,
  isMotionOfLockedStill,
  lockAssetRowsForExif,
  removeUndefinedKeys,
  searchFilterPredicate,
  truncatedDate,
  unnest,
  withAlbumVisibility,
  withDefaultVisibility,
  withEdits,
  withExif,
  withFaces,
  withFacesAndPeople,
  withFilePath,
  withFiles,
  withHiddenContentFilter,
  withImageEnrichmentFilter,
  withLibrary,
  withLockedOwnerScope,
  withNsfwAssets,
  withOwner,
  withSmartSearch,
  withTagId,
  withTags,
} from 'src/utils/database.js';
import { TimelineDatesToCheck, hasDateToCheck, hasGoodDate } from 'src/utils/date-sanity.js';
import { lockDerivedResults, releaseDerivedResults } from 'src/utils/derivative-locks.js';
import { favoriteFor } from 'src/utils/favorite.js';
import { liveICloudSuccessor } from 'src/utils/icloud-successor.js';
import { normalizeImportPath } from 'src/utils/library-paths.js';
import { libraryScopePredicate } from 'src/utils/library-scope.js';
import { encryptsFilesOf } from 'src/utils/locked-encryption-set.js';
import { lockAssetRowsInOrder, onStacksJoined, otherStackMembers } from 'src/utils/locked-stacks.js';
import {
  effectiveVisibility,
  isLocked,
  isLockedRow,
  isNotLocked,
  isOnTimelineWhateverLock,
  isTimelineVisible,
  lockReasonOf,
  lockedForReason,
  visibilityIn,
  visibilityIs,
} from 'src/utils/locked.js';
import { getEditedMasterLineagePath } from 'src/utils/media-policy.js';
import { mimeTypes } from 'src/utils/mime-types.js';
import { globToPostgresRegex } from 'src/utils/misc.js';
import { deriveIsNsfwFromMetadata } from 'src/utils/nsfw.js';
import { savedDevelopId } from 'src/utils/saved-develop.js';
import { filterNamesPeople } from 'src/utils/search-filter.js';
import { resendSharedDetails } from 'src/utils/shared-details.js';
import { escapeLikeTerm } from 'src/utils/trash-review.js';

export type AssetStats = Record<AssetType, number>;
/** FL-97: what became of a Studio HDR intermediate's original. */
export type StudioHdrIntermediateStatus = 'ready' | 'ineligible' | 'failed';
export type StudioHdrIntermediateState = {
  assetId: string;
  /** The asset's owner: a personal project gets intermediates only of its owner's own assets. */
  ownerId: string;
  edited: boolean;
  current: boolean;
  status: StudioHdrIntermediateStatus | null;
  path: string | null;
  createdAt: Date | null;
};
/**
 * FL-97: identifies the original an intermediate was made from. The checksum alone is not enough:
 * an external-library item's checksum is of its path, so an edit in place changes only its
 * modification time (which a rescan re-reads).
 */
const studioHdrSourceFingerprint = sql<Buffer>`sha256(a.checksum || convert_to(extract(epoch FROM a."fileModifiedAt")::text, 'UTF8'))`;
/** The files a removed asset held, read under its row lock in the removal's transaction (FL-169). */
export type RemovedAsset = {
  originalPath: string;
  reservationTemporaryPath: string | null;
  additionalOriginals: { path: string; originalFileName: string; checksum: Buffer; sizeInBytes: number }[];
  /** Its generated, edited and sidecar files. */
  files: AssetFile[];
  /** Outputs of its restorations and develop revisions, whose rows go with it. */
  derivedPaths: string[];
  videoEditPaths?: string[];
  /**
   * Storage moves of its files that were recorded but never committed (FL-179). The file can be at
   * either path, so both are released: a move that renamed the file and then failed to save the new
   * path leaves it where no row of the asset names it.
   */
  pendingMoves: AssetPendingMove[];
};
export type AssetMovePathType = AssetPathType | AssetFileType;
/** A recorded move; `stagedPath` is where a copy across filesystems is staged (`getStagedMovePath`). */
export type AssetPendingMove = {
  pathType: AssetMovePathType;
  oldPath: string;
  newPath: string;
  stagedPath: string;
};
/**
 * FL-179: where a move across filesystems stages its copy, beside the new path and named by the move's
 * record, so a copy left by an interrupted move is found from the record: the next attempt of the move
 * replaces it, and a removal of the asset releases it.
 */
export const getStagedMovePath = (to: string, moveId: string) => `${to}.${moveId}.moving`;
/** The path types whose moves `moveFile` commits: the asset's original and its own unedited files. */
export const ASSET_MOVE_PATH_TYPES: ReadonlySet<string> = new Set<string>([
  ...Object.values(AssetPathType),
  ...Object.values(AssetFileType),
]);
/** One storage move of an asset's file, recorded in `move_history` before it starts (FL-179). */
export type AssetFileMove = {
  /** The `move_history` row that records the move until it commits. */
  moveId: string;
  assetId: string;
  pathType: AssetMovePathType;
  /** Where the asset's row records the file when the move starts. */
  from: string;
  /** Where the file is: `from`, or where an earlier attempt that never committed left it. */
  source: string;
  to: string;
};
/**
 * - `moved`: the file is at `to` and every row that named it says so.
 * - `failed`: the file could not be moved; nothing changed and the move stays recorded.
 * - `removed`: the asset no longer exists; nothing was moved.
 * - `changed`: the asset's row names another path now; nothing was moved.
 * - `deferred`: an unreleased Buddy Backup reference names one of the move's paths;
 *   nothing was moved and the move stays recorded.
 * - `taken`: another asset or physical file names `to`, or `source` where it is not `from` (FL-1333); nothing was
 *   moved and the move stays recorded.
 */
export type AssetFileMoveResult = 'moved' | 'failed' | 'removed' | 'changed' | 'deferred' | 'mismatched' | 'taken';
/** The filesystem side of a move, run by `moveFile` while it holds the move's locks. */
export type AssetFileMoveOperations = {
  /** A rename on one filesystem to `to`; false when it could not, having changed nothing. */
  rename: () => Promise<boolean>;
  /**
   * Removes what is left at `source` once the new path is saved, before the transaction commits. If the
   * commit then fails, the file is at `to` while the rows still name `from`; the move is still recorded
   * (its deletion rolled back), so the next move finishes it and a removal releases both paths. Must not
   * throw.
   */
  finish: () => Promise<void>;
  /** Leaves the file only at `source` again after the new path could not be saved. Must not throw. */
  undo: () => Promise<void>;
};
/** FL-179: how many times a removal starts over when its locks changed under it. */
const REMOVE_ATTEMPTS = 3;
/** FL-179: the removal found, under the asset's row lock, a path or stack it had not locked before it. */
class RemovalLocksChanged extends Error {
  constructor() {
    super('The paths or stack of the asset changed during its removal');
  }
}
/** The file cleanup `remove` queues inside its transaction (FL-169). */
export type AssetFileRelease = {
  /** Every file the removal frees, in the order they are queued. Called with what the removal reports. */
  files: (removed: RemovedAsset) => string[];
  /** Queues their deletion; a failure rolls the removal back. */
  queue: (files: string[]) => Promise<void>;
  /**
   * When given, the removal goes ahead only while the row's `deletedAt` is still this value, checked under the row
   * lock: a restore from the trash (cleared), or a restore and trash again (a new keep time), since the caller read
   * it stops the removal.
   */
  deletedAt?: Date | null;
};
export interface DescriptionStats {
  totalAssets: number;
  withDescription: number;
  withoutDescription: number;
}
export interface BoundingBox {
  west: number;
  south: number;
  east: number;
  north: number;
}
interface AssetStatsOptions extends HiddenContentQueryOptions {
  libraryScope?: LibraryViewScope;
  isFavorite?: boolean;
  isTrashed?: boolean;
  visibility?: AssetVisibility;
}
/**
 * `lockedOwnerId`: the owner, when their session is elevated. Only then may a duplicate lookup name
 * their Locked media; otherwise a Locked match stays unnamed (FL-34).
 */
type AssetChecksumOptions = HiddenContentQueryOptions & LockedVisibilityOptions;
interface LivePhotoSearchOptions {
  ownerId: string;
  libraryId?: string | null;
  livePhotoCID: string;
  otherAssetId: string;
  type: AssetType;
}
interface AssetBuilderOptions extends HiddenContentQueryOptions {
  libraryScope?: LibraryViewScope;
  isFavorite?: boolean;
  /** FL-786: with `isFavorite`, false keeps the viewer's hearts on items others own out of their Favourites */
  withSharedFavorites?: boolean;
  isTrashed?: boolean;
  isDuplicate?: boolean;
  albumId?: string;
  /** FL-2068: with `albumId`, also the items of its sub-albums that a link of this person reaches (`sharedAlbumIds`). */
  subAlbumsOf?: string;
  /** FL-1838: with `albumId`, what an album made from a folder shows of itself (see `albumFolderPredicate`) */
  albumView?: AlbumFolderView;
  tagId?: string;
  personId?: string;
  /** FL-58: one of the viewer's own pets; matched against confirmed pet observations only */
  petId?: string;
  userIds?: string[];
  withStacked?: boolean;
  exifInfo?: boolean;
  status?: AssetStatus;
  assetType?: AssetType;
  visibility?: AssetVisibility;
  withCoordinates?: boolean;
  bbox?: BoundingBox;
  /**
   * The one owner whose Locked media may show when no visibility is requested: the viewer, in an
   * elevated session, looking at an album (see `withAlbumVisibility`). Never set for the main timeline.
   */
  lockedOwnerId?: string;
  /** FL-34: with `visibility: locked`, only assets locked for one of these reasons. */
  lockReasons?: AssetLockReason[];
  /**
   * FL-34/FL-195: the owner whose own sensitive marks and detections every ordinary view reveals — the
   * viewer, in an elevated session ("Revealed for this session"). It applies to a requested visibility
   * other than `locked` (`visibilityIs`); the Locked view and an album read without a visibility have
   * their own rules.
   */
  revealLockedOwnerId?: string;
  /**
   * FL-34: with `visibility: locked` and no `lockReasons`, the viewer's Locked rules (suppressed people,
   * tags and pets); their matches list in the Locked view with the locks, as the prototype's
   * `classifyLocked` does. Set only for the owner's elevated session.
   */
  lockedRuleMatches?: HiddenContentFilter;
}
/** LIB-P3: a timeline narrowed to one owner's Best Photos (see `isBestPhotoOf`). */
export interface TimelineBestPhotos {
  ownerId: string;
  minScore: number;
}
export interface TimeBucketOptions extends AssetBuilderOptions {
  dateType?: TimeBucketDateType;
  orderBy?: AssetOrderBy;
  order?: AssetOrder;
  /** DISCOVERY-P4: with `tagId`, false matches only that tag itself, not the tags inside it */
  withChildTags?: boolean;
  /** Partner sharing: false hides partner copies, except those in an album the partner made */
  withPartners?: boolean;
  /** FL-1410: leave out, or keep only, the photos whose date cannot be right (`utils/date-sanity.ts`) */
  datesToCheck?: TimelineDatesToCheck;
  /** LIB-P3: only this owner's own Best Photos; set by the service for the caller only */
  bestPhotos?: TimelineBestPhotos;
  /**
   * FL-425: the Filters panel's structured search filter. It only narrows what the timeline may show
   * (`searchFilterPredicate`, as search matches it); the owner, album, visibility and Locked rules
   * above still decide what that is.
   */
  filter?: SearchFilter;
  /** FL-425: the search's enrichment state condition (`withImageEnrichmentFilter`) */
  imageEnrichment?: ImageEnrichmentFilter;
}
/** FL-425: a timeline narrowed by the Filters panel, for the generated SQL */
const timelineFilterExample: TimeBucketOptions = {
  filter: {
    make: { like: DummyValue.STRING },
    personIds: { all: [DummyValue.UUID, DummyValue.UUID_1] },
    takenAt: { gte: DummyValue.DATE },
    or: [{ city: { eq: DummyValue.STRING } }, { rating: { gte: 4 } }],
  },
  imageEnrichment: ImageEnrichmentFilter.MissingImageDescription,
};
/**
 * FL-30 (S-15): the flat Browse/Work orders the time buckets cannot give. LIB-P3: `quality` is the
 * viewer's own Best Photos score, highest first; an asset without a score of theirs sorts last.
 */
export type TimelineOrderedSort = 'filename' | 'rating' | 'quality' | 'custom';
/**
 * FL-869: `custom` is an album's own order (album_asset.position, lowest first); it needs an albumId. A
 * photo without a position yet (added by a path that did not place it) sorts after every placed one.
 */
export const CUSTOM_ORDER_UNPLACED = 1e15;
const customOrderKey = sql`coalesce(album_order.position, ${sql.lit(CUSTOM_ORDER_UNPLACED)})`;
const joinCustomOrder = <QB extends SelectQueryBuilder<DB, 'asset', any>>(qb: QB, albumId: string | undefined): QB => {
  if (!albumId) {
    throw new Error('Custom order needs an album');
  }
  return qb.innerJoin('album_asset as album_order', (join) =>
    join.onRef('album_order.assetId', '=', 'asset.id').on('album_order.albumId', '=', asUuid(albumId)),
  ) as QB;
};
export interface TimelineOrderedPage {
  sort: TimelineOrderedSort;
  cursor?: { key: string | number; date: string; id: string };
  reverse?: boolean;
  skip: number;
  take: number;
}
export interface TimelineCalendarPage {
  take: number;
  after?: string;
  before?: string;
  membershipAlbumId?: string;
}
interface TimelineCalendarCursor {
  day: string;
  timestamp: string;
  name: string;
  id: string;
}
/** FL-1592: how many whole timeline summaries (one per user and set of filters) each process keeps */
const CALENDAR_PAGE_CACHE_SIZE = 32;
/** How many distinct compiled timeline query shapes keep their watched-table EXPLAIN check in memory. */
const TIMELINE_PLAN_CACHE_SIZE = 128;
/** How many curated timeline highlight responses each process keeps in memory. */
const TIMELINE_HIGHLIGHTS_CACHE_SIZE = 32;
/**
 * Upper bound on reusing cached timeline highlights so updates to unwatched auxiliary tables
 * (such as `asset_best_photo_score`) still surface promptly while watched tables invalidate immediately.
 */
const TIMELINE_HIGHLIGHTS_TTL_MS = 60 * 1000;
/** FL-1792: how often a stored summary served from memory marks itself used, so eviction keeps what is read */
const TIMELINE_SUMMARY_TOUCH_MS = 60 * 60 * 1000;
/** FL-1792: how many stored summaries (sets of filters) each person keeps; the least recently used go first */
const TIMELINE_SUMMARY_STORED_PER_USER = 8;
/**
 * FL-1817: how long a summary's snapshot is trusted to answer "nothing changed". `timeline_change` rows are only
 * pruned below a snapshot at least twice this old, so a trusted snapshot never loses a row it needs.
 */
const TIMELINE_SNAPSHOT_TRUST_MS = 30 * 60 * 1000;
type CalendarMonths = Map<string, { fingerprint: string; pages: TimeBucketItem[] }>;
type RankedPage = TimeBucketItem & { fingerprint?: string };
export interface TimeBucketItem {
  timeBucket: string;
  count: number;
  page?: number;
  after?: string | null;
  firstAssetId?: string;
  lastAssetId?: string;
  days?: { day: number; count: number }[];
}
/** FL-33: how many places a curated timeline card names */
export const TIMELINE_HIGHLIGHT_PLACES = 3;
export interface TimelineHighlightOptions {
  grouping: 'year' | 'month';
  /** highlights besides the key photo */
  highlightCount: number;
  /** false for a shared link that hides EXIF: no card names a place */
  withPlaces: boolean;
}
export interface TimelineHighlightItem {
  timeBucket: string;
  count: number;
  keyAssetId: string | null;
  highlightAssetIds: string[];
  places: string[];
}
export interface YearMonthDay {
  day: number;
  month: number;
  year: number;
}
interface AssetExploreFieldOptions extends HiddenContentQueryOptions {
  maxFields: number;
  minAssetsPerField: number;
}
interface AssetGetByChecksumOptions {
  ownerId: string;
  checksum: Buffer;
  libraryId?: string;
}
type UpsertAssetFile = Pick<Insertable<AssetFileTable>, 'assetId' | 'path' | 'type'> &
  Partial<
    Pick<
      Insertable<AssetFileTable>,
      'physicalFileId' | 'renditionIdentity' | 'isEdited' | 'isProgressive' | 'isTransparent'
    >
  >;
interface GetByIdsRelations {
  exifInfo?: boolean;
  faces?: {
    person?: boolean;
    withDeleted?: boolean;
    viewingUserId?: string;
  };
  files?: boolean;
  library?: boolean;
  owner?: boolean;
  smartSearch?: boolean;
  /**
   * `lockedOwnerId`: the viewer, when their session is elevated. A stack whose primary is Locked media
   * someone else owns, or that the viewer has not unlocked, is left off the asset (FL-34).
   */
  stack?: {
    assets?: boolean;
    lockedOwnerId?: string;
  };
  tags?: boolean;
  edits?: boolean;
}
type UpsertExifOptions = {
  cameraEvidence?: CameraIdentification;
  exif: Insertable<AssetExifTable>;
  audio?: Insertable<AssetAudioTable>;
  video?: Insertable<AssetVideoTable>;
  keyframes?: Insertable<AssetKeyframeTable>;
  lockedPropertiesBehavior: 'override' | 'append' | 'skip';
  /** Extraction may apply file values only while the pre-read EXIF revision is still current. */
  expectedUpdateId?: string | null;
};
const distinctLocked = <T extends LockableProperty[] | null>(eb: ExpressionBuilder<DB, 'asset_exif'>, columns: T) =>
  sql<T>`nullif(array(select distinct unnest(${eb.ref('asset_exif.lockedProperties')} || ${columns})), '{}')`;
const getBoundingCircle = (bbox: BoundingBox) => {
  const { west, south, east, north } = bbox;
  const eastUnwrapped = west <= east ? east : east + 360;
  const centerLongitude = (((west + eastUnwrapped) / 2 + 540) % 360) - 180;
  const centerLatitude = (south + north) / 2;
  const radius = sql<number>`greatest(
    earth_distance(ll_to_earth_public(${centerLatitude}, ${centerLongitude}), ll_to_earth_public(${south}, ${west})),
    earth_distance(ll_to_earth_public(${centerLatitude}, ${centerLongitude}), ll_to_earth_public(${south}, ${east})),
    earth_distance(ll_to_earth_public(${centerLatitude}, ${centerLongitude}), ll_to_earth_public(${north}, ${west})),
    earth_distance(ll_to_earth_public(${centerLatitude}, ${centerLongitude}), ll_to_earth_public(${north}, ${east}))
  )`;
  return { centerLatitude, centerLongitude, radius };
};
const withBoundingBox = <T>(qb: SelectQueryBuilder<DB, 'asset' | 'asset_exif', T>, bbox: BoundingBox) => {
  const { west, south, east, north } = bbox;
  const withLatitude = qb.where('asset_exif.latitude', '>=', south).where('asset_exif.latitude', '<=', north);
  if (west <= east) {
    return withLatitude.where('asset_exif.longitude', '>=', west).where('asset_exif.longitude', '<=', east);
  }
  return withLatitude.where((eb) =>
    eb.or([eb('asset_exif.longitude', '>=', west), eb('asset_exif.longitude', '<=', east)]),
  );
};
/**
 * The visibility a timeline request lists (see `visibilityIs`). FL-34: the Locked view is every locked
 * item plus every timeline or archived item the owner's Locked rules match (`lockedRuleMatches`); a
 * lock reason narrows it to locks alone.
 */
const timelineVisibility = (options: AssetBuilderOptions) => {
  const visibility = visibilityIs(options.visibility!, 'asset', options.revealLockedOwnerId);
  if (options.visibility !== AssetVisibility.Locked || !options.lockedRuleMatches || options.lockReasons) {
    return visibility;
  }
  const listed = sql<boolean>`${sql.ref('asset.visibility')} in (${sql.lit(AssetVisibility.Timeline)}, ${sql.lit(AssetVisibility.Archive)})`;
  const ruleMatch = hiddenContentAssetIdExists(sql.ref('asset.id'), options.lockedRuleMatches);
  return sql<boolean>`(${visibility} or (${listed} and ${ruleMatch}))`;
};
/**
 * Whether a timeline narrowed by people widens its owner scope to the photos in albums shared with
 * the viewer: one `personId`, or the Filters panel's people ("all of", "any of", "none of", FL-425).
 * A Locked request never does: Locked media is owner-private, so other members' items never join it.
 * Nor does Trash, which is its owner's alone.
 */
/** FL-1410: the timeline request's `datesToCheck`, as the shared rule's SQL. */
const datesToCheckPredicate = (datesToCheck: TimelineDatesToCheck) =>
  datesToCheck === TimelineDatesToCheck.Only ? hasDateToCheck() : hasGoodDate();
/**
 * FL-786: the Favourites filter as the viewer sees it: their own hearts only. A shared link's visitor has none, and
 * without a viewer (system reads) it is the owner's mark.
 */
const isFavoriteFilter = (auth: AuthDto | undefined, isFavorite: boolean) =>
  auth && !auth.sharedLink
    ? sql<boolean>`(${favoriteFor(auth.user.id)}) = ${isFavorite}`
    : sql<boolean>`(${auth?.sharedLink ? sql`false` : sql`asset."isFavorite"`}) = ${isFavorite}`;
const widensToSharedAlbums = (options: TimeBucketOptions) =>
  (!!options.personId || filterNamesPeople(options.filter)) &&
  options.visibility !== AssetVisibility.Locked &&
  !options.isTrashed &&
  // FL-786: Favourites without the viewer's hearts on others' items stays on the viewer's own
  !(options.isFavorite === true && options.withSharedFavorites === false);
/**
 * Partner sharing: a partner copy (`asset_origin`) the viewer hid from the timeline. A copy that sits in
 * an album the partner made (an `album_origin` copy) is never hidden.
 */
const isHiddenPartnerCopy = sql<boolean>`(exists (select 1 from public.asset_origin origin where origin."assetId" = asset.id)
  and not exists (select 1 from album_asset join public.album_origin album_origin on album_origin."albumId" = album_asset."albumId"
    where album_asset."assetId" = asset.id))`;
/**
 * LIB-P3: the owner's own Best Photos, scoped as `BestPhotosRepository.getBestPhotos` scopes them: their
 * own images and videos with a score row of theirs at `minScore` or higher. The owner test stands on its
 * own, so no widening of the owner scope (a person's shared-album media) can bring in someone else's.
 */
const isBestPhotoOf = (eb: ExpressionBuilder<DB, 'asset'>, { ownerId, minScore }: TimelineBestPhotos) =>
  eb.and([
    eb('asset.ownerId', '=', asUuid(ownerId)),
    eb('asset.type', 'in', [AssetType.Image, AssetType.Video]),
    eb.exists(
      eb
        .selectFrom('asset_best_photo_score')
        .select(sql.lit(1).as('exists'))
        .whereRef('asset_best_photo_score.assetId', '=', 'asset.id')
        .where('asset_best_photo_score.ownerId', '=', asUuid(ownerId))
        .where('asset_best_photo_score.score', '>=', minScore),
    ),
  ]);

/** FL-1957: a photo's Shared Library contributors as stored, and the connected account's own id. */
type ICloudContributorsRow = { parsed: unknown; asset: unknown; master: unknown; account: string | null };

@Injectable()
export class AssetRepository {
  private readonly smartAlbums: SmartAlbumRepository;
  /** FL-1592: per-month calendar page summaries by request, each kept with the fingerprint it was ranked at. */
  private readonly calendarPageCache = new Map<string, CalendarMonths>();
  /**
   * FL-1817: for a summary in `calendarPageCache` whose query reads only tables `timeline_change` watches, the
   * snapshot taken before it was read; while no logged transaction committed after it, the summary is current.
   */
  private readonly calendarSnapshots = new Map<string, { snapshot: string; takenAt: number }>();
  /** FL-1817: the tables whose writes `timeline_change` notes, read once per process */
  private timelineWatchedTables?: Promise<Set<string>>;
  /** Bounded cache of whether a compiled timeline query shape only reads `timeline_change`-watched tables. */
  private readonly timelinePlanWatchedCache = new Map<string, boolean>();
  /** Bounded in-memory cache for `getTimelineHighlights`, keyed by viewer/session/privacy/filter parameters. */
  private readonly timelineHighlightsCache = new Map<
    string,
    {
      items: TimelineHighlightItem[];
      snapshot: { snapshot: string; takenAt: number };
      cachedAt: number;
    }
  >();
  /** FL-1817: the snapshot the next prune of `timeline_change` may delete below, once it is old enough */
  private timelinePruneFloor?: { snapshot: string; takenAt: number };
  /** FL-1792: when each stored summary last marked itself used from this process */
  private readonly timelineSummaryTouchedAt = new Map<string, number>();
  constructor(
    @InjectKysely()
    private db: Kysely<DB>,
  ) {
    this.db = publicationDatabase(this.db);
    this.smartAlbums = new SmartAlbumRepository(this.db);
  }
  @GenerateSql({
    params: [
      {
        exif: { dateTimeOriginal: DummyValue.DATE, lockedProperties: ['dateTimeOriginal'] },
        lockedPropertiesBehavior: 'append',
      },
    ],
  })
  async upsertExif(
    { exif, audio, video, keyframes, lockedPropertiesBehavior, expectedUpdateId, cameraEvidence }: UpsertExifOptions,
    kysely?: Transaction<DB>,
  ): Promise<void> {
    let query: Kysely<DB> = kysely ?? this.db;
    // FL-2046: the asset row before its exif row, as metadata extraction takes them
    await lockAssetRowsForExif(query, [exif.assetId!]);
    if (audio) {
      (query as any) = query.with('audio', (qb) =>
        qb
          .insertInto('asset_audio')
          .values(audio)
          .onConflict((oc) =>
            oc.column('assetId').doUpdateSet(({ ref }) => ({
              bitrate: ref('excluded.bitrate'),
              index: ref('excluded.index'),
              profile: ref('excluded.profile'),
              codecName: ref('excluded.codecName'),
              channels: ref('excluded.channels'),
              channelLayout: ref('excluded.channelLayout'),
              sampleRate: ref('excluded.sampleRate'),
            })),
          ),
      );
    }
    if (video) {
      (query as any) = query.with('video', (qb) =>
        qb
          .insertInto('asset_video')
          .values(video)
          .onConflict((oc) =>
            oc.column('assetId').doUpdateSet(({ ref }) => ({
              bitrate: ref('excluded.bitrate'),
              frameCount: ref('excluded.frameCount'),
              timeBase: ref('excluded.timeBase'),
              index: ref('excluded.index'),
              profile: ref('excluded.profile'),
              level: ref('excluded.level'),
              colorPrimaries: ref('excluded.colorPrimaries'),
              colorTransfer: ref('excluded.colorTransfer'),
              colorMatrix: ref('excluded.colorMatrix'),
              dvProfile: ref('excluded.dvProfile'),
              dvLevel: ref('excluded.dvLevel'),
              dvBlSignalCompatibilityId: ref('excluded.dvBlSignalCompatibilityId'),
              codecName: ref('excluded.codecName'),
              formatName: ref('excluded.formatName'),
              formatLongName: ref('excluded.formatLongName'),
              pixelFormat: ref('excluded.pixelFormat'),
              sourceTimecode: ref('excluded.sourceTimecode'),
            })),
          ),
      );
    }
    if (keyframes) {
      (query as any) = query.with('keyframe', (qb) =>
        qb
          .insertInto('asset_keyframe')
          .values(keyframes)
          .onConflict((oc) =>
            oc.column('assetId').doUpdateSet(({ ref }) => ({
              pts: ref('excluded.pts'),
              accDuration: ref('excluded.accDuration'),
              ownDuration: ref('excluded.ownDuration'),
              totalDuration: ref('excluded.totalDuration'),
              packetCount: ref('excluded.packetCount'),
              outputFrames: ref('excluded.outputFrames'),
            })),
          ),
      );
    }
    const buildExifQuery = (db: Pick<Kysely<DB>, 'insertInto'>) =>
      db
        .insertInto('asset_exif')
        .values(exif)
        .onConflict((oc) => {
          const update = oc.column('assetId').doUpdateSet((eb) => {
            const updateLocked = <T extends keyof AssetExifTable>(col: T) => eb.ref(`excluded.${col}`);
            const skipLocked = <T extends keyof AssetExifTable>(col: T) =>
              eb
                .case()
                .when(sql`${col}`, '=', eb.fn.any('asset_exif.lockedProperties'))
                .then(eb.ref(`asset_exif.${col}`))
                .else(eb.ref(`excluded.${col}`))
                .end();
            const ref = lockedPropertiesBehavior === 'skip' ? skipLocked : updateLocked;
            return {
              ...removeUndefinedKeys(
                {
                  description: ref('description'),
                  title: ref('title'),
                  artist: ref('artist'),
                  copyright: ref('copyright'),
                  exifImageWidth: ref('exifImageWidth'),
                  exifImageHeight: ref('exifImageHeight'),
                  fileSizeInByte: ref('fileSizeInByte'),
                  orientation: ref('orientation'),
                  dateTimeOriginal: ref('dateTimeOriginal'),
                  // FL-1299: which date was estimated, never locked and never read from a file
                  estimatedDateTimeOriginal: eb.ref('excluded.estimatedDateTimeOriginal'),
                  modifyDate: ref('modifyDate'),
                  timeZone: ref('timeZone'),
                  // FL-912: the file's own offsets, only from a write that read them (metadata extraction)
                  ...('offsetTime' in exif && {
                    offsetTimeOriginal: eb.ref('excluded.offsetTimeOriginal'),
                    offsetTime: eb.ref('excluded.offsetTime'),
                  }),
                  latitude: ref('latitude'),
                  longitude: ref('longitude'),
                  gpsAccuracyM:
                    lockedPropertiesBehavior === 'skip'
                      ? sql<
                          number | null
                        >`CASE WHEN 'latitude' = ANY(asset_exif."lockedProperties") THEN asset_exif."gpsAccuracyM" ELSE excluded."gpsAccuracyM" END`
                      : eb.ref('excluded.gpsAccuracyM'),
                  projectionType: ref('projectionType'),
                  city: ref('city'),
                  livePhotoCID: ref('livePhotoCID'),
                  autoStackId: ref('autoStackId'),
                  state: ref('state'),
                  country: ref('country'),
                  make: ref('make'),
                  model: ref('model'),
                  lensModel: ref('lensModel'),
                  fNumber: ref('fNumber'),
                  focalLength: ref('focalLength'),
                  iso: ref('iso'),
                  exposureTime: ref('exposureTime'),
                  profileDescription: ref('profileDescription'),
                  colorspace: ref('colorspace'),
                  bitsPerSample: ref('bitsPerSample'),
                  imageEncoding: eb.ref('excluded.imageEncoding'),
                  rating: ref('rating'),
                  fps: ref('fps'),
                  tags: ref('tags'),
                  // FL-1284: what the file shows, never locked
                  mediaKinds: eb.ref('excluded.mediaKinds'),
                  lockedProperties:
                    lockedPropertiesBehavior === 'append'
                      ? distinctLocked(eb, exif.lockedProperties ?? null)
                      : ref('lockedProperties'),
                },
                exif,
              ),
              ...(exif.gpsAccuracyM === undefined && (exif.latitude !== undefined || exif.longitude !== undefined)
                ? { gpsAccuracyM: null }
                : {}),
            };
          });
          return expectedUpdateId === undefined
            ? update
            : update.where('asset_exif.updateId', expectedUpdateId === null ? 'is' : '=', expectedUpdateId);
        });
    if (cameraEvidence === undefined) {
      await buildExifQuery(query).execute();
      return;
    }
    // Only the row actually inserted/updated by the revision guard can publish evidence.
    // Check the persisted locks as well as the service snapshot, in the same statement.
    await query
      .with('camera_exif', (qb) => buildExifQuery(qb).returning(['assetId', 'lockedProperties']))
      .insertInto('asset_metadata')
      .columns(['assetId', 'key', 'value'])
      .expression((eb) =>
        eb
          .selectFrom('camera_exif')
          .select([
            'assetId',
            sql<string>`'camera-identification'`.as('key'),
            sql<Record<string, unknown>>`${cameraEvidence}::jsonb`.as('value'),
          ])
          .where(sql<boolean>`not coalesce("lockedProperties" && array['make', 'model']::varchar[], false)`),
      )
      .onConflict((oc) => oc.columns(['assetId', 'key']).doUpdateSet((eb) => ({ value: eb.ref('excluded.value') })))
      .execute();
  }
  @GenerateSql({ params: [[DummyValue.UUID], { model: DummyValue.STRING }] })
  @Chunked()
  async updateAllExif(
    ids: string[],
    options: Updateable<AssetExifTable>,
    unlock: readonly LockableProperty[] = [],
  ): Promise<void> {
    if (ids.length === 0) {
      return;
    }
    const locked = Object.keys(options) as LockableProperty[];
    await lockAssetRowsForExif(this.db, ids);
    await this.db
      .updateTable('asset_exif')
      .set((eb) => ({
        ...options,
        ...(options.latitude !== undefined || options.longitude !== undefined ? { gpsAccuracyM: null } : {}),
        // `unlock` releases locks the change makes stale (a typed place name at new coordinates)
        lockedProperties:
          unlock.length === 0
            ? distinctLocked(eb, locked)
            : sql<
                LockableProperty[] | null
              >`nullif(array(select distinct property from unnest(${eb.ref('asset_exif.lockedProperties')} || ${locked}) property where not property = any(${[...unlock]})), '{}')`,
      }))
      .where('assetId', 'in', ids)
      .execute();
  }
  /** FL-1299: the date a manual edit would change, and what has been done to it, for a writer holding its locks. */
  @GenerateSql({ params: [DummyValue.UUID] })
  getCaptureDate(id: string) {
    return this.db
      .selectFrom('asset')
      .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .select([
        'asset.ownerId',
        'asset.deletedAt',
        'asset.fileCreatedAt',
        'asset.localDateTime',
        'asset_exif.dateTimeOriginal',
        'asset_exif.timeZone',
        'asset_exif.lockedProperties',
      ])
      .where('asset.id', '=', asUuid(id))
      .executeTakeFirst();
  }
  /**
   * FL-51: removes the location of these assets (the geolocation utility's "Remove location"): the
   * coordinates and the place names read from them. The coordinates stay locked, so the sidecar is
   * written without them and a later metadata read keeps the location removed instead of reading
   * the original file's coordinates back.
   */
  @Chunked()
  async clearLocation(ids: string[]): Promise<void> {
    if (ids.length === 0) {
      return;
    }
    await lockAssetRowsForExif(this.db, ids);
    await this.db
      .updateTable('asset_exif')
      .set((eb) => ({
        latitude: null,
        longitude: null,
        gpsAccuracyM: null,
        city: null,
        state: null,
        country: null,
        lockedProperties: distinctLocked(eb, ['latitude', 'longitude']),
      }))
      .where('assetId', 'in', ids)
      .execute();
  }
  @GenerateSql({ params: [[DummyValue.UUID], DummyValue.NUMBER, DummyValue.STRING] })
  @Chunked()
  async updateDateTimeOriginal(ids: string[], delta?: number, timeZone?: string, exactOnly = false) {
    await lockAssetRowsForExif(this.db, ids);
    return (
      this.db
        .updateTable('asset_exif')
        .set((eb) => ({
          dateTimeOriginal: sql`"dateTimeOriginal" + ${(delta ?? 0) + ' minute'}::interval`,
          timeZone,
          lockedProperties: distinctLocked(eb, ['dateTimeOriginal', 'timeZone']),
        }))
        .where('assetId', 'in', ids)
        // FL-936: `exactOnly` leaves out photos dated to a year or a decade, which have no clock to move
        .$if(exactOnly, (qb) =>
          qb.where((eb) =>
            eb.not(
              eb.exists(
                eb
                  .selectFrom('asset')
                  .whereRef('asset.id', '=', 'asset_exif.assetId')
                  .where('asset.dateAccuracy', 'is not', null),
              ),
            ),
          ),
        )
        .returning(['assetId', 'dateTimeOriginal', 'timeZone'])
        .execute()
    );
  }
  /**
   * Set one asset's capture date outright, locking it as `updateDateTimeOriginal` does (FL-32).
   *
   * The durable bulk shift uses this with `recorded start + minutes`, which lands where the relative
   * update would and can be repeated without moving the date again. The time zone is not touched.
   */
  async setDateTimeOriginal(assetId: string, dateTimeOriginal: Date) {
    await lockAssetRowsForExif(this.db, [assetId]);
    return this.db
      .updateTable('asset_exif')
      .set((eb) => ({
        dateTimeOriginal,
        lockedProperties: distinctLocked(eb, ['dateTimeOriginal', 'timeZone']),
      }))
      .where('assetId', '=', assetId)
      .returning(['assetId', 'dateTimeOriginal', 'timeZone'])
      .executeTakeFirst();
  }
  /** Batched variant of {@link setDateTimeOriginal} for bulk durable date shifts. */
  @ChunkedArray()
  async setDateTimeOriginals(items: Array<{ assetId: string; dateTimeOriginal: Date }>) {
    if (items.length === 0) {
      return [];
    }
    const ids = items.map((item) => item.assetId);
    const dates = items.map((item) => item.dateTimeOriginal.toISOString());
    await lockAssetRowsForExif(this.db, ids);
    const { rows } = await sql<{ assetId: string; dateTimeOriginal: Date | null; timeZone: string | null }>`
      update asset_exif
      set "dateTimeOriginal" = batch."dateTimeOriginal",
          "lockedProperties" = nullif(
            array(select distinct unnest(asset_exif."lockedProperties" || array['dateTimeOriginal', 'timeZone']::varchar[])),
            '{}'
          )
      from unnest(${ids}::uuid[], ${dates}::timestamptz[]) as batch("assetId", "dateTimeOriginal")
      where asset_exif."assetId" = batch."assetId"
      returning asset_exif."assetId", asset_exif."dateTimeOriginal", asset_exif."timeZone"
    `.execute(this.db);
    return rows;
  }
  /** Batch per-asset `fileCreatedAt` and `localDateTime` updates without per-row round-trips. */
  @Chunked()
  async updateDateTimes(items: Array<{ id: string; fileCreatedAt: Date; localDateTime: Date }>): Promise<void> {
    if (items.length === 0) {
      return;
    }
    const ids = items.map(({ id }) => id);
    const fileCreatedAts = items.map(({ fileCreatedAt }) => fileCreatedAt.toISOString());
    const localDateTimes = items.map(({ localDateTime }) => localDateTime.toISOString());
    await sql`
      update asset
      set "fileCreatedAt" = batch."fileCreatedAt",
          "localDateTime" = batch."localDateTime"
      from unnest(${ids}::uuid[], ${fileCreatedAts}::timestamptz[], ${localDateTimes}::timestamptz[])
        as batch(id, "fileCreatedAt", "localDateTime")
      where asset.id = batch.id
    `.execute(this.db);
  }
  @GenerateSql({ params: [DummyValue.UUID, ['description']] })
  async unlockProperties(assetId: string, properties: LockableProperty[], kysely: Kysely<DB> = this.db) {
    await lockAssetRowsForExif(kysely, [assetId]);
    return kysely
      .updateTable('asset_exif')
      .where('assetId', '=', assetId)
      .set((eb) => ({
        lockedProperties: sql`nullif(array(select distinct property from unnest(${eb.ref('asset_exif.lockedProperties')}) property where not property = any(${properties})), '{}')`,
      }))
      .execute();
  }

  /** Whether the asset's details have been read before (FL-2192). */
  async isMetadataExtracted(assetId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('asset_job_status')
      .select('metadataExtractedAt')
      .where('assetId', '=', asUuid(assetId))
      .executeTakeFirst();
    return !!row?.metadataExtractedAt;
  }

  async upsertJobStatus(...jobStatus: Insertable<AssetJobStatusTable>[]): Promise<void> {
    if (jobStatus.length === 0) {
      return;
    }
    const values = jobStatus.map((row) => ({ ...row, assetId: asUuid(row.assetId) }));
    await this.db
      .insertInto('asset_job_status')
      .values(values)
      .onConflict((oc) =>
        oc.column('assetId').doUpdateSet((eb) =>
          removeUndefinedKeys(
            {
              duplicatesDetectedAt: eb.ref('excluded.duplicatesDetectedAt'),
              facesRecognizedAt: eb.ref('excluded.facesRecognizedAt'),
              metadataExtractedAt: eb.ref('excluded.metadataExtractedAt'),
              ocrAt: eb.ref('excluded.ocrAt'),
              transcodeSkippedFor: eb.ref('excluded.transcodeSkippedFor'),
            },
            values[0],
          ),
        ),
      )
      .execute();
  }
  @GenerateSql({ params: [DummyValue.UUID] })
  getMetadata(assetId: string) {
    return this.db
      .selectFrom('asset_metadata')
      .select(['key', 'value', 'updatedAt'])
      .where('assetId', '=', assetId)
      .execute();
  }
  async upsertMetadata(
    id: string,
    items: Array<{
      key: string;
      value: Record<string, unknown>;
    }>,
    kysely?: Kysely<DB>,
  ) {
    if (items.length === 0) {
      return [];
    }
    const execute = async (tx: Kysely<DB>) => {
      const result = await tx
        .insertInto('asset_metadata')
        .values(items.map((item) => ({ assetId: id, ...item })))
        .onConflict((oc) =>
          oc
            .columns(['assetId', 'key'])
            .doUpdateSet((eb) => ({ key: eb.ref('excluded.key'), value: eb.ref('excluded.value') })),
        )
        .returning(['key', 'value', 'updatedAt'])
        .execute();
      await this.syncIsNsfwForItems(
        tx,
        items.map((item) => ({ assetId: id, ...item })),
      );
      return result;
    };
    return kysely ? execute(kysely) : this.db.transaction().execute(execute);
  }
  /** Update the legacy privacy projection inside the caller's transaction. */
  async updateIsNsfw(assetId: string, isNsfw: boolean, kysely: Kysely<DB> = this.db): Promise<void> {
    await kysely
      .updateTable('asset')
      .set({ is_nsfw: isNsfw })
      .where('id', '=', asUuid(assetId))
      .where('is_nsfw', '!=', isNsfw)
      .execute();
  }
  async upsertBulkMetadata(items: Insertable<AssetMetadataTable>[]) {
    return this.db.transaction().execute(async (tx) => {
      const result = await tx
        .insertInto('asset_metadata')
        .values(items)
        .onConflict((oc) =>
          oc
            .columns(['assetId', 'key'])
            .doUpdateSet((eb) => ({ key: eb.ref('excluded.key'), value: eb.ref('excluded.value') })),
        )
        .returning(['assetId', 'key', 'value', 'updatedAt'])
        .execute();
      await this.syncIsNsfwForItems(tx, items);
      return result;
    });
  }
  /**
   * Derive privacy once for every `ml-enrichment` item and update the `isNsfw` projection, in the
   * caller's transaction.
   */
  private async syncIsNsfwForItems(
    kysely: Kysely<DB>,
    items: Array<{
      assetId: string;
      key: string;
      value: unknown;
    }>,
  ): Promise<void> {
    for (const item of items) {
      if (item.key !== AssetMetadataKey.MlEnrichment) {
        continue;
      }
      const isNsfw = deriveIsNsfwFromMetadata(item.value) ?? false;
      await this.updateIsNsfw(item.assetId, isNsfw, kysely);
    }
  }
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.STRING] })
  getMetadataByKey(assetId: string, key: string, kysely: Kysely<DB> = this.db) {
    return kysely
      .selectFrom('asset_metadata')
      .select(['key', 'value', 'updatedAt'])
      .where('assetId', '=', assetId)
      .where('key', '=', key)
      .executeTakeFirst();
  }
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.STRING] })
  async deleteMetadataByKey(id: string, key: string) {
    await this.db.transaction().execute(async (tx) => {
      await tx.deleteFrom('asset_metadata').where('assetId', '=', id).where('key', '=', key).execute();
      if (key === AssetMetadataKey.MlEnrichment) {
        await this.updateIsNsfw(id, false, tx);
      }
    });
  }
  @GenerateSql({ params: [[{ assetId: DummyValue.UUID, key: DummyValue.STRING }]] })
  async deleteBulkMetadata(
    items: Array<{
      assetId: string;
      key: string;
    }>,
  ) {
    if (items.length === 0) {
      return;
    }
    await this.db.transaction().execute(async (tx) => {
      for (const { assetId, key } of items) {
        await tx.deleteFrom('asset_metadata').where('assetId', '=', assetId).where('key', '=', key).execute();
        if (key === AssetMetadataKey.MlEnrichment) {
          await this.updateIsNsfw(assetId, false, tx);
        }
      }
    });
  }
  /**
   * Creates an asset. With `lock` (FL-34, an upload into the Locked view) its lock record is written
   * in the same transaction, so the asset is never listed unlocked, not even for a moment.
   *
   * FL-921: its nothing-lost ledger row is written in that transaction too. Unless `addedVia` says
   * otherwise, an asset of a library came from a scan and any other was uploaded by its owner.
   */
  async create(
    asset: Insertable<AssetTable>,
    lock?: {
      reason: AssetLockReason;
      lockedBy: string | null;
    },
    kysely?: Transaction<DB>,
    addedVia?: AssetLedgerAddedVia,
  ) {
    const execute = async (tx: Kysely<DB>) => {
      const result = await tx.insertInto('asset').values(asset).returningAll().executeTakeFirstOrThrow();
      if (lock) {
        await this.lockIn(tx, [result.id], lock.reason, lock.lockedBy);
      }
      const via = addedVia ?? (result.libraryId ? 'library-scan' : 'upload');
      await recordLedgerAdded(tx, [result.id], via, via === 'upload' ? 'owner' : null);
      return result;
    };
    return kysely ? execute(kysely) : this.inTransaction(execute);
  }
  @ChunkedArray({ chunkSize: 4000 })
  async createAll(assets: Insertable<AssetTable>[]) {
    if (assets.length === 0) {
      return [];
    }
    return this.inTransaction(async (tx) => {
      // A path the watcher and a scan both reach, or a watcher change event on a known file, is already there:
      // skip it rather than fail the whole batch on the unique index. Only inserted rows come back.
      const rows = await tx
        .insertInto('asset')
        .values(assets)
        .onConflict((oc) => oc.doNothing())
        .returning('id')
        .execute();
      const ids = rows.map(({ id }) => id);
      // FL-921: one statement for the whole batch; this is the library scan's insert
      await recordLedgerAdded(tx, ids, 'library-scan');
      return ids;
    });
  }
  /**
   * One owner's timeline assets in a local-date window, with the place their metadata
   * records, ordered by local capture time (FL-62).
   *
   * `localDateTime` is the wall clock where the photograph was taken, so the bounds are
   * compared as local dates: a trip that crossed a timezone still returns the days the
   * owner lived through, not the server's. Only assets with a generated preview are
   * returned, so a story can always be rendered.
   */
  // No @GenerateSql: the committed snapshots under server/src/queries are generated against
  // a live database, which this slice could not run.
  getEventStoryCandidates(ownerId: string, from: Date, to: Date) {
    return (
      this.db
        .selectFrom('asset')
        .where(libraryScopePredicate(LibraryScope.Personal))
        .innerJoin('asset_job_status', 'asset.id', 'asset_job_status.assetId')
        .leftJoin('asset_exif', 'asset.id', 'asset_exif.assetId')
        .select([
          'asset.id as id',
          'asset.localDateTime as localDateTime',
          'asset_exif.city as city',
          'asset_exif.state as state',
          'asset_exif.country as country',
          // FL-949: where it was taken, for the owner's named places
          'asset_exif.latitude as latitude',
          'asset_exif.longitude as longitude',
        ])
        // FL-356: every landmark the asset was taken at, so a visit to one can be a story
        .select((eb) =>
          jsonArrayFrom(
            eb
              .selectFrom('asset_landmark')
              .innerJoin('landmark', 'landmark.id', 'asset_landmark.landmarkId')
              .select(['landmark.id', 'landmark.name', 'landmark.kind', 'landmark.rank', 'landmark.radiusM'])
              // Automatic visit titles require recorded locations, rather than a prediction about the scene.
              .where('asset_landmark.inference', 'is', null)
              .whereRef('asset_landmark.assetId', '=', 'asset.id'),
          ).as('landmarks'),
        )
        .where('asset.ownerId', '=', ownerId)
        // FL-195 follow-up: Locked items make memories too; the memory is then hidden while locked
        .where(isOnTimelineWhateverLock('asset'))
        .where('asset.deletedAt', 'is', null)
        // FL-936: a photo dated to a year or a decade was not taken on the day that period starts
        .where('asset.dateAccuracy', 'is', null)
        .where('asset.localDateTime', '>=', from)
        .where('asset.localDateTime', '<=', to)
        .where((eb) =>
          eb.exists((qb) =>
            qb
              .selectFrom('asset_file')
              .whereRef('asset_file.assetId', '=', 'asset.id')
              .where('asset_file.type', '=', AssetFileType.Preview),
          ),
        )
        .orderBy('asset.localDateTime', 'asc')
        .orderBy('asset.id', 'asc')
        .execute()
    );
  }
  /**
   * The landmarks one owner has media at on more than `maxDays` distinct local days in a window
   * (FL-356): places that are part of home, where a day's photos are not a visit.
   */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.DATE, DummyValue.DATE, 6] })
  async getFrequentLandmarkIds(ownerId: string, from: Date, to: Date, maxDays: number): Promise<string[]> {
    const rows = await this.db
      .selectFrom('asset_landmark')
      .innerJoin('asset', 'asset.id', 'asset_landmark.assetId')
      .select('asset_landmark.landmarkId')
      .where('asset_landmark.inference', 'is', null)
      .where('asset.ownerId', '=', ownerId)
      .where('asset.deletedAt', 'is', null)
      .where('asset.localDateTime', '>=', from)
      .where('asset.localDateTime', '<=', to)
      .groupBy('asset_landmark.landmarkId')
      .having(sql<boolean>`count(distinct (asset."localDateTime" at time zone 'UTC')::date) > ${maxDays}`)
      .execute();
    return rows.map(({ landmarkId }) => landmarkId);
  }
  /**
   * A spread of one owner's assets across a calendar year, for a year-in-review recap
   * (FL-62). Diversity is enforced in SQL: at most `perDay` assets from any one local day
   * and at most `perMonth` from any one local month, so a single busy weekend cannot
   * become the whole year. The year boundaries are the owner's local ones.
   */
  // No @GenerateSql: the committed snapshots under server/src/queries are generated against
  // a live database, which this slice could not run.
  getYearInReviewCandidates(ownerId: string, year: number, perDay = 2, perMonth = 10) {
    return this.db
      .with('candidate', (qb) =>
        qb
          .selectFrom('asset')
          .where(libraryScopePredicate(LibraryScope.Personal))
          .innerJoin('asset_job_status', 'asset.id', 'asset_job_status.assetId')
          .select([
            'asset.id as id',
            'asset.localDateTime as localDateTime',
            sql<number>`date_part('month', (asset."localDateTime" at time zone 'UTC')::date)::int`.as('month'),
            sql<number>`row_number() over (
              partition by (asset."localDateTime" at time zone 'UTC')::date
              order by asset."localDateTime" asc, asset.id asc
            )`.as('dayRank'),
          ])
          .where('asset.ownerId', '=', ownerId)
          .where(isOnTimelineWhateverLock('asset'))
          .where('asset.deletedAt', 'is', null)
          .where(
            sql`(date_trunc('MONTH', asset."localDateTime" at time zone 'UTC') at time zone 'UTC')`,
            '>=',
            sql`make_timestamptz(${year}::int, 1, 1, 0, 0, 0, 'UTC')`,
          )
          .where(
            sql`(date_trunc('MONTH', asset."localDateTime" at time zone 'UTC') at time zone 'UTC')`,
            '<',
            sql`make_timestamptz(${year + 1}::int, 1, 1, 0, 0, 0, 'UTC')`,
          )
          .where((eb) =>
            eb.exists((qb) =>
              qb
                .selectFrom('asset_file')
                .whereRef('asset_file.assetId', '=', 'asset.id')
                .where('asset_file.type', '=', AssetFileType.Preview),
            ),
          ),
      )
      .with('ranked', (qb) =>
        qb
          .selectFrom('candidate')
          .selectAll('candidate')
          .select(
            sql<number>`row_number() over (
              partition by "month"
              order by "localDateTime" asc, "id" asc
            )`.as('monthRank'),
          )
          .where('candidate.dayRank', '<=', perDay),
      )
      .selectFrom('ranked')
      .select(['id', 'localDateTime', 'month'])
      .where('ranked.monthRank', '<=', perMonth)
      .orderBy('localDateTime', 'asc')
      .execute();
  }
  @GenerateSql({ params: [DummyValue.UUID, { year: 2000, day: 1, month: 1 }] })
  getByDayOfYear(ownerIds: string[], { year, day, month }: YearMonthDay) {
    return this.db
      .with('res', (qb) =>
        qb
          .with('today', (qb) =>
            qb
              .selectFrom((eb) =>
                eb
                  .fn('generate_series', [
                    // the first year these owners have a photo in: another account's oldest (or wrongly dated)
                    // photo adds no years to look through
                    sql`(select date_part('year', min(("localDateTime" at time zone 'UTC')::date))::int from asset
                      where "ownerId" = any(${ownerIds}::uuid[]))`,
                    sql`${year - 1}`,
                  ])
                  .as('year'),
              )
              .select(sql<Date>`make_date(year::int, ${month}::int, 1) + (${day}::int - 1)`.as('date')),
          )
          .selectFrom('today')
          .where(sql`date_part('month', today.date)`, '=', month)
          .innerJoinLateral(
            (qb) =>
              qb
                .selectFrom('asset')
                .where(libraryScopePredicate(LibraryScope.Personal))
                .select(['asset.id', 'asset.localDateTime'])
                .innerJoin('asset_job_status', 'asset.id', 'asset_job_status.assetId')
                .where(sql`(asset."localDateTime" at time zone 'UTC')::date`, '=', sql`today.date`)
                .where('asset.ownerId', '=', anyUuid(ownerIds))
                // memory generation only (FL-195 follow-up): Locked items too; see memoryHasNoHiddenItem
                .where(isOnTimelineWhateverLock('asset'))
                .where((eb) =>
                  eb.exists((qb) =>
                    qb
                      .selectFrom('asset_file')
                      .whereRef('assetId', '=', 'asset.id')
                      .where('asset_file.type', '=', AssetFileType.Preview),
                  ),
                )
                .where('asset.deletedAt', 'is', null)
                // FL-1410: a camera's reset day is not a day to look back on
                .where(hasGoodDate('asset'))
                // FL-936: nor is the first day of a year or decade that is all the photo's date says
                .where('asset.dateAccuracy', 'is', null)
                .orderBy(sql`(asset."localDateTime" at time zone 'UTC')::date`, 'desc')
                .limit(20)
                .as('a'),
            (join) => join.onTrue(),
          )
          .selectAll('a'),
      )
      .selectFrom('res')
      .select(sql<number>`date_part('year', ("localDateTime" at time zone 'UTC')::date)::int`.as('year'))
      .select((eb) => eb.fn.jsonAgg(eb.table('res')).as('assets'))
      .groupBy(sql`("localDateTime" at time zone 'UTC')::date`)
      .orderBy(sql`("localDateTime" at time zone 'UTC')::date`, 'desc')
      .execute();
  }
  /** FL-837: the original bytes of these assets that `excludeOwnerId` does not own (what copying them would add). */
  async getOriginalBytes(ids: string[], excludeOwnerId: string): Promise<number> {
    const { rows } = await sql<{ bytes: string | null }>`
      SELECT sum(coalesce(exif."fileSizeInByte", 0))::bigint AS bytes FROM public.asset
      LEFT JOIN public.asset_exif exif ON exif."assetId" = asset.id
      WHERE asset.id = ANY(${ids}::uuid[]) AND asset."ownerId" <> ${excludeOwnerId}::uuid
    `.execute(this.db);
    return Number(rows[0]?.bytes ?? 0);
  }

  /** FL-1974: which of these are not favourites yet; ids only, so a large selection stays cheap. */
  @ChunkedArray()
  async getNotFavoriteIds(ids: string[]): Promise<string[]> {
    const rows = await this.db
      .selectFrom('asset')
      .select('asset.id')
      .where('asset.id', '=', anyUuid(ids))
      .where('asset.isFavorite', '=', false)
      .execute();
    return rows.map(({ id }) => id);
  }

  @GenerateSql({ params: [[DummyValue.UUID]] })
  @ChunkedArray()
  getByIds(ids: string[]) {
    return this.db
      .selectFrom('asset')
      .selectAll('asset')
      .select(isLocked('asset').as('isLocked'))
      .where('asset.id', '=', anyUuid(ids))
      .execute();
  }
  /**
   * FL-101: the persisted picture stream of these assets, for the decode qualification. An asset
   * whose metadata has not been extracted yet has no row and is left out.
   */
  @GenerateSql({ params: [[DummyValue.UUID]] })
  @ChunkedArray()
  getVideoStreamsForDecode(ids: string[]) {
    return this.db
      .selectFrom('asset_video')
      .select([
        'assetId',
        'codecName',
        'pixelFormat',
        'colorTransfer',
        'dvProfile',
        'dvBlSignalCompatibilityId',
        'sourceTimecode',
      ])
      .where('assetId', '=', anyUuid(ids))
      .execute();
  }
  /**
   * FL-348: the persisted colour description of this asset's picture stream, as metadata extraction
   * kept it. An asset with no picture stream, or one not extracted yet, has no row.
   */
  @GenerateSql({ params: [DummyValue.UUID] })
  getVideoColor(id: string) {
    return this.db
      .selectFrom('asset_video')
      .select(['colorTransfer', 'colorPrimaries', 'colorMatrix', 'pixelFormat', 'dvProfile', 'sourceTimecode'])
      .where('assetId', '=', id)
      .executeTakeFirst();
  }
  /** Which of these assets are locked (FL-34: the lock record), whoever owns them. */
  @ChunkedSet()
  async getLockedAssetIds(ids: string[]): Promise<Set<string>> {
    if (ids.length === 0) {
      return new Set();
    }
    const rows = await this.db
      .selectFrom('asset_lock')
      .select('asset_lock.assetId')
      .where('asset_lock.assetId', '=', anyUuid(ids))
      .execute();
    return new Set(rows.map(({ assetId }) => assetId));
  }
  /** Returns `assetId -> ownerId` for every Locked asset in `ids`. */
  async getLockedAssetOwners(ids: string[]): Promise<Map<string, string>> {
    if (ids.length === 0) {
      return new Map();
    }
    const rows = await this.db
      .selectFrom('asset_lock')
      .innerJoin('asset', 'asset.id', 'asset_lock.assetId')
      .select(['asset_lock.assetId', 'asset.ownerId'])
      .where('asset_lock.assetId', '=', anyUuid(ids))
      .execute();
    return new Map(rows.map(({ assetId, ownerId }) => [assetId, ownerId]));
  }
  /**
   * FL-721: which of these assets are Locked items whose files their owner's Locked encryption covers
   * (spec §6), and whether each is on its way out of Locked (`pendingUnlockAt`). What the lock and
   * unlock follow-ups queue seal and unseal work for.
   */
  @GenerateSql({ params: [[DummyValue.UUID]] })
  @ChunkedArray()
  getLockedEncryptionItems(ids: string[]) {
    if (ids.length === 0) {
      return Promise.resolve([]);
    }
    return (
      this.db
        .selectFrom('asset')
        .innerJoin('asset_lock', 'asset_lock.assetId', 'asset.id')
        .innerJoin('locked_encryption', 'locked_encryption.userId', 'asset.ownerId')
        .select(['asset.id', 'asset.ownerId'])
        .select((eb) => eb('asset_lock.pendingUnlockAt', 'is not', null).$castTo<boolean>().as('pending'))
        // FL-721 (spec §7.3): an Advanced owner's unlock needs their key loaded
        .select('locked_encryption.mode')
        .where('asset.id', '=', anyUuid(ids))
        .where(encryptsFilesOf('asset'))
        .execute()
    );
  }
  /** Why each of these assets is locked; an asset that is not locked is absent (FL-34). */
  @ChunkedArray()
  getLockReasons(ids: string[]) {
    if (ids.length === 0) {
      return Promise.resolve([]);
    }
    return this.db
      .selectFrom('asset_lock')
      .select(['asset_lock.assetId', 'asset_lock.reason', 'asset_lock.lockedAt'])
      .where('asset_lock.assetId', '=', anyUuid(ids))
      .execute();
  }
  /**
   * Locks assets (FL-34). A lock is metadata: albums, favourites, tags, faces, stack and the stored
   * visibility are left as they are, and every read except the owner's elevated session stops showing
   * the asset. Stacks and live photos lock as a whole: every member of a stack and both parts of a live
   * photo lock with any one of them. An asset that is already locked keeps its lock and reason.
   *
   * In the same transaction every cover, featured photo and face thumbnail the newly locked assets
   * were is released (FL-53, `releaseLockedCoverReferences`; its owner's albums keep it, FL-2210), and the assets are touched so clients
   * that sync learn of the change. Returns the ids this call locked, for the caller to queue the
   * released face thumbnails and sidecar writes. With `kysely` (a caller's transaction) the lock
   * commits with the caller's own writes, such as the sensitive review that caused it.
   */
  async lock(ids: string[], reason: AssetLockReason, lockedBy: string | null, kysely?: Kysely<DB>): Promise<string[]> {
    if (ids.length === 0) {
      return [];
    }
    return kysely
      ? this.lockIn(kysely, ids, reason, lockedBy)
      : this.inTransaction((tx) => this.lockIn(tx, ids, reason, lockedBy));
  }
  /**
   * FL-34: takes, in the caller's transaction and in id order, the row locks that a later lock or
   * unlock of `ids` needs on its whole stack and live-photo group. Called first in a transaction that
   * writes one member (its `is_nsfw`, its review) and may then lock the group, so two such
   * transactions for members of one group queue here instead of each holding its own row and waiting
   * on the other's.
   */
  async lockGroupRows(ids: string[], kysely: Kysely<DB>): Promise<void> {
    await lockAssetRowsInOrder(kysely, await this.getLockGroupIds(kysely, ids));
  }
  /**
   * FL-34: the ids a lock or unlock of `ids` covers, read outside any transaction: what a caller takes
   * the per-asset metadata locks of before it takes the group's rows (see `lockGroupMembers`).
   */
  findLockGroupIds(ids: string[]): Promise<string[]> {
    return ids.length === 0 ? Promise.resolve([]) : this.getLockGroupIds(this.db, ids);
  }
  /**
   * FL-34: `lockGroupRows`, returning each member of the group with its owner and whether it is locked
   * as read under those row locks, for a caller that reviews and unlocks the whole group in `kysely`.
   */
  async lockGroupMembers(
    ids: string[],
    kysely: Kysely<DB>,
  ): Promise<
    {
      id: string;
      ownerId: string;
      isLocked: boolean;
    }[]
  > {
    const groupIds = await this.getLockGroupIds(kysely, ids);
    if (groupIds.length === 0) {
      return [];
    }
    await lockAssetRowsInOrder(kysely, groupIds);
    return kysely
      .selectFrom('asset')
      .select(['asset.id', 'asset.ownerId'])
      .select(isLocked('asset').as('isLocked'))
      .where('asset.id', '=', anyUuid(groupIds))
      .orderBy('asset.id')
      .execute();
  }
  /** `lock` inside the caller's transaction `tx`. */
  private async serializeLockedFileCommit(tx: Kysely<DB>, targetIds: string[]): Promise<void> {
    // FL-2160: serialize lock/unlock commits with LockedFileRepository.withFileLock's commit step
    // (DAG order: (-721) -> asset rows -> (-722)) so a seal/unseal never renames after a concurrent state change.
    await sql`
      select pg_advisory_xact_lock(-722, hashtext(owner_id)::int)
      from (
        select distinct a."ownerId"::text as owner_id
        from public.asset a
        join public.locked_encryption e on e."userId" = a."ownerId"
        where a.id = any(${`{${targetIds}}`}::uuid[])
        order by owner_id
      ) owners
    `.execute(tx);
  }
  private async lockIn(
    tx: Kysely<DB>,
    ids: string[],
    reason: AssetLockReason,
    lockedBy: string | null,
  ): Promise<string[]> {
    const targetIds = await this.getLockGroupIds(tx, ids);
    if (targetIds.length === 0) {
      return [];
    }
    // the group's rows before its lock records, in id order, like every lock writer (FL-34)
    await lockAssetRowsInOrder(tx, targetIds);
    await this.serializeLockedFileCommit(tx, targetIds);
    // FL-195 follow-up: a lock put on an item that only carried a lock inherited from its sources (a
    // Studio export result) makes that lock its own, so unlocking the sources no longer releases it
    await sql`
      update asset_lock
      set inherited = false, "lockedBy" = coalesce(${lockedBy}::uuid, "lockedBy")
      where "assetId" = any(${`{${targetIds}}`}::uuid[]) and inherited = true
    `.execute(tx);
    // FL-721 (spec §7.3): an item on its way out of Locked (its files being decrypted) that is locked
    // again stays Locked; it counts as newly locked, so its files are sealed again
    const { rows: relocked } = await sql<{ assetId: string }>`
      update asset_lock set "pendingUnlockAt" = null
      where "assetId" = any(${`{${targetIds}}`}::uuid[]) and "pendingUnlockAt" is not null
      returning "assetId"
    `.execute(tx);
    const { rows } = await sql<{
      assetId: string;
    }>`
      insert into asset_lock ("assetId", "reason", "lockedBy")
      select target.id, ${reason}, ${lockedBy}::uuid
      from unnest(${`{${targetIds}}`}::uuid[]) as target(id)
      on conflict ("assetId") do nothing
      returning "assetId"
    `.execute(tx);
    const lockedIds = [...rows.map(({ assetId }) => assetId), ...relocked.map(({ assetId }) => assetId)];
    if (lockedIds.length > 0) {
      // This update waits for any Studio export publication holding these rows, so the propagation
      // below sees every version it committed (FL-106).
      await tx.updateTable('asset').set({ updatedAt: new Date() }).where('id', '=', anyUuid(lockedIds)).execute();
      lockedIds.push(...(await lockDerivedResults(tx, lockedIds)));
      await releaseLockedCoverReferences(tx, lockedIds);
    }
    return lockedIds;
  }
  /**
   * Whether an item may be sent to a Cast receiver for its viewer: it exists, is not trashed, is not
   * Locked (by visibility or by a lock rule), and none of the viewer's hidden people, pets or tags is in
   * it. Access itself is checked separately, with the ordinary access rules.
   */
  async isCastable(id: string, hiddenContent?: HiddenContentFilter, excludeHidden = false): Promise<boolean> {
    const row = await this.db
      .selectFrom('asset')
      .select('asset.id')
      .where('asset.id', '=', asUuid(id))
      .where('asset.deletedAt', 'is', null)
      .where('asset.visibility', '!=', AssetVisibility.Locked)
      .$if(excludeHidden, (qb) => qb.where('asset.visibility', '!=', AssetVisibility.Hidden))
      .where(isNotLocked('asset'))
      .$call((qb) => withHiddenContentFilter(qb, { hiddenContent }))
      .executeTakeFirst();
    return !!row;
  }

  /**
   * Assets that sensitive-content detection flagged, that no owner has reviewed and that are not locked
   * (FL-34): what "hide sensitive detections" locks when it is switched on. Only positive
   * `public.asset.is_nsfw` evidence counts. A manual review in `asset_metadata`, either way,
   * is the owner's and is left alone.
   */
  async getUnlockedDetectionIds(): Promise<string[]> {
    const rows = await this.db
      .selectFrom('asset')
      .select('asset.id')
      .where('asset.is_nsfw', '=', true)
      .where('asset.deletedAt', 'is', null)
      .where(isNotLocked('asset'))
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('asset_metadata')
              .select('asset_metadata.assetId')
              .whereRef('asset_metadata.assetId', '=', 'asset.id')
              .where('asset_metadata.key', '=', AssetMetadataKey.MlEnrichment)
              .where(sql`asset_metadata.value #> '{nsfwDetection,review}'`, 'is not', null),
          ),
        ),
      )
      .execute();
    return rows.map(({ id }) => id);
  }
  /**
   * Unlocks assets (FL-34), stacks and live photos as a whole like `lock`. The stored visibility is
   * left as it is, so an item goes back exactly where it was. Returns what was unlocked and why it had
   * been locked. With `kysely` (a caller's transaction) the unlock commits with the caller's writes.
   * `reasons` limits the release to locks of those reasons (FL-34: Mark Safe answers a sensitive
   * verdict, so it releases marked and detected locks and leaves an item the owner kept in the upstream
   * Locked folder where it is).
   */
  async unlock(
    ids: string[],
    kysely?: Kysely<DB>,
    reasons?: AssetLockReason[],
  ): Promise<
    {
      assetId: string;
      reason: AssetLockReason;
    }[]
  > {
    if (ids.length === 0) {
      return [];
    }
    return kysely ? this.unlockIn(kysely, ids, reasons) : this.inTransaction((tx) => this.unlockIn(tx, ids, reasons));
  }
  /** `unlock` inside the caller's transaction `tx`. */
  private async unlockIn(
    tx: Kysely<DB>,
    ids: string[],
    reasons?: AssetLockReason[],
  ): Promise<
    {
      assetId: string;
      reason: AssetLockReason;
    }[]
  > {
    const targetIds = await this.getLockGroupIds(tx, ids);
    if (targetIds.length === 0) {
      return [];
    }
    // the group's rows before its lock records, in id order, like every lock writer (FL-34)
    await lockAssetRowsInOrder(tx, targetIds);
    await this.serializeLockedFileCommit(tx, targetIds);
    // FL-721 (spec §7.3): decrypt first, then unlock. An item whose files its owner's Locked encryption
    // covers is only marked; it stays hidden until the unseal job has made every file plain and removes
    // the lock (`LockedFileRepository.finishPendingUnlock`). It is returned like any unlocked item: the
    // owner's choice (their review, the partner copies following) is recorded now.
    const pending = await tx
      .updateTable('asset_lock')
      .set((eb) => ({ pendingUnlockAt: eb.fn.coalesce('asset_lock.pendingUnlockAt', sql<Date>`now()`) }))
      .where('asset_lock.assetId', '=', anyUuid(targetIds))
      .$if(!!reasons, (qb) => qb.where('asset_lock.reason', 'in', reasons!))
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('asset')
            .select('asset.id')
            .whereRef('asset.id', '=', 'asset_lock.assetId')
            .where(encryptsFilesOf('asset')),
        ),
      )
      .returning(['asset_lock.assetId', 'asset_lock.reason'])
      .execute();
    const marked = new Set(pending.map(({ assetId }) => assetId));
    const removed = await tx
      .deleteFrom('asset_lock')
      .where('asset_lock.assetId', '=', anyUuid(targetIds.filter((id) => !marked.has(id))))
      .$if(!!reasons, (qb) => qb.where('asset_lock.reason', 'in', reasons!))
      .returning(['asset_lock.assetId', 'asset_lock.reason'])
      .execute();
    const unlocked = [...removed, ...pending];
    if (removed.length > 0) {
      const unlockedIds = removed.map(({ assetId }) => assetId);
      await tx.updateTable('asset').set({ updatedAt: new Date() }).where('id', '=', anyUuid(unlockedIds)).execute();
      // FL-195 follow-up: Studio exports whose last locked source this was unlock with it, unless the
      // owner locked them directly. They are not part of what this unlock returns: the caller reviews
      // and checks exactly the group it asked for.
      const releasedDerived = await releaseDerivedResults(tx, unlockedIds);
      await refreshNewestCoversAfterUnlock(tx, [...unlockedIds, ...releasedDerived]);
    }
    return unlocked;
  }
  /**
   * The ids a lock or unlock of `ids` covers: the assets themselves, the stills whose video part they
   * are, every member of their stacks, the video parts of all of those, and (FL-967) both sides of a print.
   */
  private async getLockGroupIds(db: Kysely<DB>, ids: string[]): Promise<string[]> {
    const { rows } = await sql<{
      id: string;
    }>`
      with direct as (
        select asset.id, asset."stackId" from asset where asset.id = ${anyUuid(ids)}
        union
        select still.id, still."stackId" from asset as still where still."livePhotoVideoId" = ${anyUuid(ids)}
        union
        select front.id, front."stackId" from asset_print_back as pair
        inner join asset as front on front.id = pair."frontAssetId"
        where pair."backAssetId" = ${anyUuid(ids)}
      ),
      grouped as (
        select direct.id from direct
        union
        select member.id from asset as member inner join direct on member."stackId" = direct."stackId"
      )
      select grouped.id from grouped
      union
      select asset."livePhotoVideoId" as id
      from asset
      inner join grouped on grouped.id = asset.id
      where asset."livePhotoVideoId" is not null
      union
      select pair."backAssetId" as id
      from asset_print_back as pair
      inner join grouped on grouped.id = pair."frontAssetId"
    `.execute(db);
    return rows.map(({ id }) => id);
  }
  @GenerateSql({ params: [[DummyValue.UUID]] })
  @ChunkedArray({ paramIndex: 0 })
  getByIdsWithAllRelationsButStacks(
    ids: string[],
    viewingUserId?: string,
    exploreOptions?: HiddenContentQueryOptions & {
      ownerId: string;
    },
  ) {
    // Explore selects IDs before hydrating; the current row must still qualify at this read.
    return this.db
      .selectFrom('asset')
      .selectAll('asset')
      .select(isLocked('asset').as('isLocked'))
      .select(withFacesAndPeople({ viewingUserId }))
      .select(withTags)
      .$call(withExif)
      .where('asset.id', '=', anyUuid(ids))
      .$call((qb) =>
        exploreOptions
          ? qb
              .where('asset.ownerId', '=', asUuid(exploreOptions.ownerId))
              .where(isTimelineVisible('asset', exploreOptions.revealLockedOwnerId))
              .where('asset.type', '=', AssetType.Image)
              .where('asset.deletedAt', 'is', null)
              .$call((qb) => withHiddenContentFilter(qb, exploreOptions))
          : qb,
      )
      .execute();
  }
  /**
   * FL-2188: keeps a Photos adjustment file (AAE) found beside a library photo as its `ios-adjustment` companion. The
   * file is a copy in the upload folder, never the library's own, so deleting the photo never deletes the owner's file.
   * One already there is kept.
   */
  async addAdjustmentCompanion(ownerId: string, assetId: string, path: string, checksum: Buffer, size: number) {
    return this.db.transaction().execute(async (tx) => {
      // FL-2188: a lock writer holds the asset row first (FL-34), so one locking it now is waited for, and the
      // insert's own snapshot, taken after, sees its lock: a Locked asset is never given a plain companion
      await sql`SELECT 1 FROM public.asset WHERE id = ${assetId}::uuid FOR SHARE`.execute(tx);
      const { rows } = await sql<{ id: string }>`
        INSERT INTO asset_companion_file ("assetId", kind, path, checksum, size)
        SELECT asset.id, 'ios-adjustment', ${path}, ${checksum}, ${size}
        FROM public.asset asset
        WHERE asset.id = ${assetId}::uuid AND asset."ownerId" = ${ownerId}::uuid AND ${isNotLocked('asset')}
        ON CONFLICT ("assetId", kind) DO NOTHING
        RETURNING id`.execute(tx);
      return rows.length > 0;
    });
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  /** FL-1036: the iPhone companions of an owner's assets; they live in the shared upload folder, not the owner's. */
  async getCompanionFilesByOwner(ownerId: string) {
    const { rows } = await sql<{
      assetId: string;
      kind: string;
      path: string;
      checksum: Buffer;
      size: number;
      assetFileName: string;
    }>`
      SELECT c."assetId", c.kind, c.path, c.checksum, c.size::float8 AS size, a."originalFileName" AS "assetFileName"
      FROM public.asset_companion_file c JOIN public.asset a ON a.id = c."assetId"
      WHERE a."ownerId" = ${ownerId}::uuid`.execute(this.db);
    return rows;
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async deleteAll(
    ownerId: string,
    onBatch?: (
      batch: {
        id: string;
        originalPath: string;
        originalFileName: string;
        checksum: Buffer;
        sizeInBytes: number;
        reservationTemporaryPath: string | null;
        libraryId: string | null;
        isOffline: boolean;
      }[],
      primaryOriginalIds: string[],
    ) => Promise<void>,
  ): Promise<
    {
      id: string;
      originalPath: string;
      originalFileName: string;
      checksum: Buffer;
      sizeInBytes: number;
      reservationTemporaryPath: string | null;
      libraryId: string | null;
      isOffline: boolean;
    }[]
  > {
    const DELETE_ALL_BATCH_SIZE = 2000;
    const removed: {
      id: string;
      originalPath: string;
      originalFileName: string;
      checksum: Buffer;
      sizeInBytes: number;
      reservationTemporaryPath: string | null;
      libraryId: string | null;
      isOffline: boolean;
    }[] = [];

    for (;;) {
      const batchResult = await this.db.transaction().execute(async (tx) => {
        const candidates = await sql<{ id: string }>`
          SELECT asset.id
          FROM public.asset asset
          WHERE asset."ownerId" = ${ownerId}::uuid
          ORDER BY asset.id
          LIMIT ${DELETE_ALL_BATCH_SIZE}
        `.execute(tx);
        const candidateIds = candidates.rows.map(({ id }) => id);
        if (candidateIds.length === 0) {
          return { count: 0, batch: [] as typeof removed, primaryOriginalIds: [] as string[] };
        }
        // FL-179: the stacks first, then the assets, the order the single-asset removal and the stack
        // writers use, so neither can wait on the other in a cycle
        await sql`
          SELECT stack.id
          FROM public.stack stack
          WHERE stack."primaryAssetId" = ANY(${candidateIds}::uuid[])
          ORDER BY stack.id
          FOR UPDATE OF stack
        `.execute(tx);
        const locked = await sql<{
          id: string;
          originalPath: string;
          originalFileName: string;
          checksum: Buffer;
          sizeInBytes: number;
          reservationTemporaryPath: string | null;
          libraryId: string | null;
          isOffline: boolean;
        }>`
          SELECT
            asset.id,
            asset."originalPath" AS "originalPath",
            asset."originalFileName",
            asset.checksum,
            coalesce(exif."fileSizeInByte", 0)::float8 AS "sizeInBytes",
            NULL::text AS "reservationTemporaryPath",
            asset."libraryId",
            asset."isOffline"
          FROM public.asset asset
          LEFT JOIN public.asset_exif exif ON exif."assetId" = asset.id
          WHERE asset.id = ANY(${candidateIds}::uuid[]) AND asset."ownerId" = ${ownerId}::uuid
          ORDER BY asset.id
          FOR UPDATE OF asset
        `.execute(tx);
        const assets = locked.rows;
        let primaryOriginalIds: string[] = [];
        if (assets.length > 0) {
          const ids = assets.map(({ id }) => id);
          if (onBatch) {
            const primaries = await sql<{ id: string }>`
              SELECT pf.id
              FROM public.physical_file pf
              WHERE pf."canonicalAssetId" = ANY(${ids}::uuid[]) AND pf.type = 'original'
              ORDER BY pf.id
            `.execute(tx);
            primaryOriginalIds = primaries.rows.map(({ id }) => id);
          }
          await this.retainPreservationLocks(ids, tx);
          await this.smartAlbums.deleteAssets(ids, tx);
          await this.deleteForkDerivedResults(ids, tx);
          // FL-97: the files live in the owner's encoded-video folder, which the user deletion removes
          await this.deleteStudioHdrIntermediates(ids, tx);
          // `stack.primaryAssetId` has no ON DELETE action. This transaction collects
          // original paths and removes derived results before deleting assets in their
          // own statement, so referencing stacks must be removed first. Include stacks
          // owned by someone else that point at one of these assets.
          await tx.deleteFrom('stack').where('primaryAssetId', '=', anyUuid(ids)).execute();
          await tx.deleteFrom('asset').where('id', '=', anyUuid(ids)).execute();
        }
        return { count: candidateIds.length, batch: assets, primaryOriginalIds };
      });
      if (batchResult.batch.length > 0) {
        for (const item of batchResult.batch) {
          removed.push(item);
        }
        if (onBatch) {
          await onBatch(batchResult.batch, batchResult.primaryOriginalIds);
        }
      }
      if (batchResult.count === 0) {
        break;
      }
    }

    await this.db.transaction().execute(async (tx) => {
      await sql`
        SELECT stack.id
        FROM public.stack stack
        WHERE stack."ownerId" = ${ownerId}::uuid
        ORDER BY stack.id
        FOR UPDATE OF stack
      `.execute(tx);
      await tx.deleteFrom('stack').where('ownerId', '=', asUuid(ownerId)).execute();
      // FL-921: one statement for the whole account
      await recordLedgerAccountRemoved(tx, ownerId);
    });

    return removed;
  }
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.STRING] })
  getByLibraryIdAndOriginalPath(libraryId: string, originalPath: string) {
    return this.db
      .selectFrom('asset')
      .selectAll('asset')
      .where('libraryId', '=', asUuid(libraryId))
      .where('originalPath', '=', originalPath)
      .limit(1)
      .executeTakeFirst();
  }
  @GenerateSql({ params: [DummyValue.UUID] })
  async getLivePhotoCount(motionId: string): Promise<number> {
    const [{ count }] = await this.db
      .selectFrom('asset')
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .where('livePhotoVideoId', '=', asUuid(motionId))
      .execute();
    return count;
  }
  /** FL-1986: which of these are the video part of a Live Photo, whatever their visibility. */
  async getLivePhotoVideoIds(ids: string[]): Promise<string[]> {
    if (ids.length === 0) return [];
    const rows = await this.db
      .selectFrom('asset')
      .select('livePhotoVideoId')
      .where('livePhotoVideoId', '=', anyUuid(ids))
      .execute();
    return rows.map(({ livePhotoVideoId }) => livePhotoVideoId!);
  }
  /** FL-967: which of these are the paired back of a print. */
  @GenerateSql({ params: [[DummyValue.UUID]] })
  async getPrintBackIds(ids: string[]): Promise<string[]> {
    if (ids.length === 0) {
      return [];
    }
    const rows = await this.db
      .selectFrom('asset_print_back')
      .select('backAssetId')
      .where('backAssetId', 'in', ids)
      .execute();
    return rows.map(({ backAssetId }) => backAssetId);
  }

  @GenerateSql()
  getFileSamples() {
    return this.db.selectFrom('asset_file').select(['assetId', 'path']).limit(sql.lit(3)).execute();
  }
  @GenerateSql({ params: [DummyValue.UUID] })
  getForCopy(id: string) {
    return this.db
      .selectFrom('asset')
      .select(['id', 'ownerId', 'stackId', 'originalPath', 'physicalOriginalFileId', 'isFavorite'])
      .select((eb) =>
        eb
          .selectFrom('library')
          .select('readOnly')
          .whereRef('library.id', '=', 'asset.libraryId')
          .as('libraryReadOnly'),
      )
      .select(withFiles)
      .where('id', '=', asUuid(id))
      .limit(1)
      .executeTakeFirst();
  }
  /** FL-1359: the facts read from a font in Boards, with the name its file was added under. */
  @GenerateSql({ params: [DummyValue.UUID] })
  getFont(id: string) {
    return this.db
      .selectFrom('asset')
      .leftJoin('asset_font', 'asset_font.assetId', 'asset.id')
      .select(['asset.originalFileName', 'asset.type'])
      .select(sql<(FontFacts & { assetId: string }) | null>`to_jsonb(asset_font)`.as('font'))
      .where('asset.id', '=', asUuid(id))
      .executeTakeFirst();
  }

  async upsertFont(assetId: string, facts: FontFacts): Promise<void> {
    // jsonb takes its text: the driver would send a JavaScript array as a Postgres array, and a bare
    // string parameter as a JSON string (the whole list in quotes)
    const json = (value: unknown) => sql<never>`${JSON.stringify(value)}::text::jsonb`;
    const row = {
      ...facts,
      axes: json(facts.axes),
      instances: json(facts.instances),
      features: json(facts.features),
      scripts: json(facts.scripts),
      faces: json(facts.faces),
    };
    await this.db
      .insertInto('asset_font')
      .values({ assetId, ...row })
      .onConflict((oc) => oc.column('assetId').doUpdateSet(row))
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  getById(
    id: string,
    { exifInfo, faces, files, library, owner, smartSearch, stack, tags, edits }: GetByIdsRelations = {},
  ) {
    return this.db
      .selectFrom('asset')
      .selectAll('asset')
      .select(isLocked('asset').as('isLocked'))
      .where('asset.id', '=', asUuid(id))
      .$if(!!exifInfo, withExif)
      .$if(!!exifInfo, (qb) =>
        qb.select(
          sql<import('src/utils/photo-locations.js').PhotoLocationInsight | null>`(
        SELECT i.insight FROM asset_location_insight i
        WHERE i."assetId" = asset.id AND NOT i.dismissed
          AND i.latitude = asset_exif.latitude AND i.longitude = asset_exif.longitude
      )`.as('locationInsight'),
        ),
      )
      .$if(!!faces, (qb) =>
        qb.select(faces?.person ? withFacesAndPeople({ viewingUserId: faces.viewingUserId! }) : withFaces).$narrowType<{
          faces: NotNull;
        }>(),
      )
      .$if(!!library, (qb) => qb.select(withLibrary))
      .$if(!!owner, (qb) => qb.select(withOwner))
      .$if(!!smartSearch, withSmartSearch)
      .$if(!!stack, (qb) =>
        qb
          .leftJoin('stack', (join) =>
            join
              .onRef('stack.id', '=', 'asset.stackId')
              .on((eb) => eb.not(hasHiddenLockedPrimary(eb, stack!.lockedOwnerId))),
          )
          .$if(!stack!.assets, (qb) =>
            qb.select((eb) => eb.fn.toJson(eb.table('stack')).$castTo<Stack | null>().as('stack')),
          )
          .$if(!!stack!.assets, (qb) =>
            qb
              .leftJoinLateral(
                (eb) =>
                  eb
                    .selectFrom('asset as stacked')
                    .selectAll('stack')
                    .select(
                      sql<
                        ShallowDehydrateObject<Selectable<AssetTable>>[]
                      >`array_agg(to_json(stacked) ORDER BY stacked."fileCreatedAt" ASC)`.as('assets'),
                    )
                    .whereRef('stacked.stackId', '=', 'stack.id')
                    .whereRef('stacked.id', '!=', 'stack.primaryAssetId')
                    .where('stacked.deletedAt', 'is', null)
                    .where('stacked.visibility', '=', AssetVisibility.Timeline)
                    // stacks lock as a whole (FL-34); a member whose lock differs never rides along
                    .where(sql<boolean>`${isLocked('stacked')} = ${isLocked('asset')}`)
                    .groupBy('stack.id')
                    .as('stacked_assets'),
                (join) => join.on('stack.id', 'is not', null),
              )
              .select((eb) => eb.fn.toJson(eb.table('stacked_assets')).as('stack')),
          ),
      )
      .$if(!!files, (qb) =>
        qb.select(withFiles).select(
          sql<boolean>`exists(select 1 from public.asset_develop_revision
          where "assetId" = asset.id and "isCurrent")`.as('hasCurrentDevelop'),
        ),
      )
      .$if(!!tags, (qb) => qb.select(withTags))
      .$if(!!edits, (qb) => qb.select(withEdits))
      .limit(1)
      .executeTakeFirst();
  }
  @GenerateSql({ params: [[DummyValue.UUID], {}] })
  @Chunked()
  async updateAll(ids: string[], options: Updateable<AssetTable>): Promise<void> {
    if (ids.length === 0) {
      return;
    }
    // FL-2046: in id order, so two bulk edits of the same assets never take them crosswise
    await lockAssetRowsForExif(this.db, ids);
    // `locked` is never stored (FL-34): it is a lock record. `AssetService` translates a request for
    // it before it gets here; any other caller that still asks gets the lock, and nothing is stored.
    if (options.visibility === AssetVisibility.Locked) {
      const { visibility: _visibility, ...rest } = options;
      if (!isEmpty(omitBy(rest, isUndefined))) {
        await this.db.updateTable('asset').set(rest).where('id', '=', anyUuid(ids)).execute();
      }
      await this.lock(ids, AssetLockReason.Marked, null);
      return;
    }
    await this.db.updateTable('asset').set(options).where('id', '=', anyUuid(ids)).execute();
  }
  async updateByLibraryId(libraryId: string, options: Updateable<AssetTable>): Promise<void> {
    await this.db.updateTable('asset').set(options).where('libraryId', '=', asUuid(libraryId)).execute();
  }
  /**
   * The ids of every other member of the stacks `assetIds` belong to (FL-53). Call it after `update` or
   * `updateAll` moves `assetIds` into or out of the Locked folder, so the caller can give every stack
   * sibling the same real-time update the moved assets get: the cascade in `locked-stacks.ts` moves the
   * whole stack in the same transaction, so by the time this reads, every sibling already reflects it.
   */
  async getStackSiblingIds(assetIds: string[]): Promise<string[]> {
    if (assetIds.length === 0) {
      return [];
    }
    const rows = await otherStackMembers(this.db, assetIds).execute();
    return rows.map(({ id }) => id);
  }
  async update(
    input: Updateable<AssetTable> & {
      id: string;
    },
  ) {
    let asset = input;
    // `locked` is never stored (FL-34); see `updateAll`
    if (input.visibility === AssetVisibility.Locked) {
      const { visibility: _visibility, ...rest } = input;
      await this.lock([input.id], AssetLockReason.Marked, null);
      asset = rest;
    }
    const value = omitBy(asset, isUndefined);
    delete value.id;
    if (isEmpty(value)) {
      return this.getById(asset.id, { exifInfo: true, faces: {}, edits: true });
    }
    const updateAndSelect = (db: Kysely<DB>) =>
      db
        .with('asset', (qb) => qb.updateTable('asset').set(value).where('id', '=', asUuid(asset.id)).returningAll())
        .selectFrom('asset')
        .selectAll('asset')
        .$call(withExif)
        .$call((qb) => qb.select(withFaces))
        .$call((qb) => qb.select(withEdits))
        .executeTakeFirst();
    if (!asset.stackId) {
      return updateAndSelect(this.db);
    }
    // a stack that holds a locked photo is locked as a whole (FL-53, FL-34): joining one locks the rest
    return this.inTransaction(async (tx) => {
      const updated = await updateAndSelect(tx);
      await onStacksJoined(tx, [asset.stackId!]);
      return updated;
    });
  }
  async createLivePhotoUpload(asset: Insertable<AssetTable>, lock?: Parameters<AssetRepository['create']>[1]) {
    const motionId = asset.livePhotoVideoId;
    if (!motionId || asset.type !== AssetType.Image)
      throw new BadRequestException('A live photo must be an image paired with a video');
    const id = asset.id ?? randomUUID();
    return this.withLivePhotoGroup([id, motionId], async (assets) => {
      const motion = await getLivePhotoMotion(assets, asset.ownerId, motionId);
      if (motion.deletedAt || (isLockedRow(motion) && !lock))
        throw new BadRequestException('Live photo video not found');
      if (lock) {
        const group = await assets.getByIds(await assets.findLockGroupIds([motionId]));
        if (group.some((asset) => asset.ownerId !== motion.ownerId)) throw new BadRequestException('Asset not found');
      }
      const created = await assets.create({ ...asset, id });
      // The paired video follows its stills' workspace, as setLibraryScope keeps it.
      const stills = await assets.db
        .selectFrom('asset')
        .select('libraryScope')
        .where('livePhotoVideoId', '=', motionId)
        .execute();
      const scopes = new Set(stills.map((row) => row.libraryScope));
      const scope = scopes.size > 1 || scopes.has(LibraryScope.Both) ? LibraryScope.Both : created.libraryScope;
      if (scope !== motion.libraryScope) await assets.update({ id: motionId, libraryScope: scope });
      const hiddenId = motion.visibility === AssetVisibility.Timeline ? motion.id : undefined;
      if (hiddenId) await assets.update({ id: hiddenId, visibility: AssetVisibility.Hidden });
      const lockedIds = lock ? await assets.lock([id], lock.reason, lock.lockedBy) : [];
      return { asset: created, hiddenId, lockedIds };
    });
  }

  async withMetadataUpdate<T>(
    id: string,
    write: (assets: AssetRepository, access: AccessRepository, tx: Transaction<DB>) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.inTransaction(async (tx) => {
        await sql`SELECT pg_advisory_xact_lock(-1, hashtext(${id.toLowerCase()})::int)`.execute(tx);
        // Pin missing EXIF inserts through their parent FK; refuse existing writer lock inversions.
        await tx
          .selectFrom('asset')
          .select('id')
          .where('id', '=', asUuid(id))
          .forUpdate()
          .noWait()
          .executeTakeFirstOrThrow(() => new BadRequestException('Asset not found'));
        await tx
          .selectFrom('asset_exif')
          .select('assetId')
          .where('assetId', '=', asUuid(id))
          .forUpdate()
          .noWait()
          .execute();
        return write(new AssetRepository(tx), new AccessRepository(tx), tx as Transaction<DB>);
      });
    } catch (error) {
      if (error instanceof Error && 'code' in error && (error.code === '55P03' || error.code === '40P01')) {
        throw new ConflictException('The asset metadata is changing; retry the update.');
      }
      throw error;
    }
  }

  async setLibraryScope(ids: string[], ownerId: string, libraryScope: LibraryScope): Promise<string[]> {
    const requested = [...new Set(ids)];
    if (requested.length === 0) return [];
    const initial = await this.getByIds(requested);
    const motions = initial.map(({ livePhotoVideoId }) => livePhotoVideoId).filter((id): id is string => !!id);
    return this.withLivePhotoGroup([...requested, ...motions], async (assets) => {
      const rows = await assets.getByIds(requested);
      if (rows.length !== requested.length || rows.some((row) => row.ownerId !== ownerId))
        throw new BadRequestException('Asset not found');
      // FL-1359: a font is a Boards item; Photos has no place for one
      if (libraryScope !== LibraryScope.Design && rows.some((row) => mimeTypes.isFont(row.originalFileName)))
        throw new BadRequestException('Fonts stay in Boards');
      if (
        libraryScope !== LibraryScope.Design &&
        rows.some(
          (row) =>
            row.libraryScope === LibraryScope.Design &&
            row.type === AssetType.Other &&
            mimeTypes.isBoardOriginal(row.originalFileName),
        )
      )
        throw new BadRequestException('Original files stay in Boards');
      await assets.updateAll(requested, { libraryScope });
      const motionIds = [
        ...new Set(rows.map(({ livePhotoVideoId }) => livePhotoVideoId).filter((id): id is string => !!id)),
      ];
      for (const id of motionIds) {
        const motion = await assets.getById(id);
        if (!motion || motion.ownerId !== ownerId) throw new BadRequestException('Live Photo video not found');
        const stills = await assets.db
          .selectFrom('asset')
          .select('libraryScope')
          .where('livePhotoVideoId', '=', id)
          .execute();
        const scopes = new Set(stills.map((row) => row.libraryScope));
        const scope = scopes.size > 1 || scopes.has(LibraryScope.Both) ? LibraryScope.Both : stills[0].libraryScope;
        await assets.update({ id, libraryScope: scope });
      }
      return [...new Set([...requested, ...motionIds])];
    });
  }

  async withLivePhotoUpdate<T>(
    id: string,
    motionId: string | null,
    write: (assets: AssetRepository, access: AccessRepository) => Promise<T>,
  ): Promise<T> {
    const initial = await this.getById(id);
    if (!initial) throw new BadRequestException('Asset not found');
    const roots = [id, initial.livePhotoVideoId, motionId].filter((id): id is string => !!id);
    return this.withLivePhotoGroup(roots, async (assets, access) => {
      const current = await assets.getById(id);
      if (!current || current.livePhotoVideoId !== initial.livePhotoVideoId) {
        throw new ConflictException('The Live Photo or its stack is changing; retry the update.');
      }
      return write(assets, access);
    });
  }

  private async withLivePhotoGroup<T>(
    roots: string[],
    write: (assets: AssetRepository, access: AccessRepository) => Promise<T>,
  ): Promise<T> {
    const lockedSet = new Set([...roots, ...(await this.findLockGroupIds(roots))].map((id) => id.toLowerCase()));
    const lockedIds = [...lockedSet].sort();
    try {
      return await this.inTransaction(async (tx) => {
        for (const id of lockedIds) {
          await sql`SELECT pg_advisory_xact_lock(-1, hashtext(${id})::int)`.execute(tx);
        }
        // Group writers may hold rows before metadata locks; refuse contention rather than invert their order.
        await tx
          .selectFrom('asset')
          .select('id')
          .where('id', 'in', lockedIds)
          .orderBy('id')
          .forUpdate()
          .noWait()
          .execute();
        const assets = new AssetRepository(tx);
        const group = await assets.findLockGroupIds(roots);
        if (group.some((id) => !lockedSet.has(id.toLowerCase()))) {
          throw new ConflictException('The Live Photo or its stack is changing; retry the update.');
        }
        return write(assets, new AccessRepository(tx));
      });
    } catch (error) {
      if (error instanceof Error && 'code' in error && (error.code === '55P03' || error.code === '40P01')) {
        throw new ConflictException('The Live Photo or its stack is changing; retry the update.');
      }
      throw error;
    }
  }

  /** Runs `callback` in a transaction, joining the current one when this repository is bound to it. */
  private inTransaction<T>(callback: (tx: Kysely<DB>) => Promise<T>): Promise<T> {
    return this.db.isTransaction ? callback(this.db) : this.db.transaction().execute(callback);
  }
  /**
   * Removes an asset row and everything the fork keeps for it, in one transaction.
   *
   * FL-169: with `release`, the deletion of the files the removal frees is queued inside that
   * transaction, while it holds the path lock of every one of them. A failure to queue rolls the
   * removal back, so the row (and a retry's way to its files) survives; once the row is gone, the
   * cleanup is already queued. FileDelete takes the same path locks, so it cannot count references
   * before this transaction ends: after a commit the removed rows no longer protect the files, and
   * after a rollback they still do. Files another asset still references are kept either way.
   *
   * FL-179: the asset's stack is dissolved, or given a new primary, in the same transaction, so a
   * removal that rolls back leaves the stack as it was. Locks are taken as paths, then the stack row,
   * then the asset row: path writers lock paths before rows, and stack writers (`StackRepository.create`,
   * `deleteAll`) lock the stack before its members. What to lock is read before the row lock and read
   * again under it; when that finds a path or stack not yet locked (a storage move recorded in between),
   * the transaction starts over rather than lock it out of order, which could deadlock with the move.
   * Only the last of `REMOVE_ATTEMPTS` locks late, and Postgres then resolves any deadlock by failing
   * one side, which is retried.
   */
  async remove(
    asset: {
      id: string;
    },
    release?: AssetFileRelease,
    /** FL-921: who removed it and why, for the nothing-lost ledger, when the caller knows. */
    ledger?: { by?: string | null; reason?: AssetLedgerReason },
  ): Promise<RemovedAsset | undefined> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.db
          .transaction()
          .execute((tx) => this.removeOnce(tx, asset.id, release, attempt < REMOVE_ATTEMPTS, ledger));
      } catch (error) {
        if (!(error instanceof RemovalLocksChanged) || attempt >= REMOVE_ATTEMPTS) {
          throw error;
        }
      }
    }
  }
  private async removeOnce(
    tx: Kysely<DB>,
    id: string,
    release: AssetFileRelease | undefined,
    restartOnChange: boolean,
    ledger?: { by?: string | null; reason?: AssetLedgerReason },
  ): Promise<RemovedAsset | undefined> {
    const lockedPaths = new Set<string>();
    const lockPaths = async (paths: string[]) => {
      for (const path of [...new Set(paths)].filter((path) => !lockedPaths.has(path)).toSorted()) {
        await lockFilePath(tx, path);
        lockedPaths.add(path);
      }
    };
    const lockedStacks = new Set<string>();
    const lockStack = async (stackId: string | null | undefined) => {
      if (!stackId || lockedStacks.has(stackId)) {
        return;
      }
      await tx.selectFrom('stack').select('id').where('id', '=', asUuid(stackId)).forUpdate().execute();
      lockedStacks.add(stackId);
    };
    // a lock needed after the row lock: start over, unless this is the last attempt
    const lockLate = async (paths: string[], stackId?: string | null) => {
      const missing = paths.filter((path) => !lockedPaths.has(path));
      const stackMissing = !!stackId && !lockedStacks.has(stackId);
      if (missing.length === 0 && !stackMissing) {
        return;
      }
      if (restartOnChange) {
        throw new RemovalLocksChanged();
      }
      await lockPaths(missing);
      await lockStack(stackId);
    };
    if (release) {
      const unlocked = await this.readRemovedPaths(tx, id, false);
      if (unlocked) {
        await lockPaths(release.files(unlocked));
      }
    }
    await lockStack(await this.getStackId(tx, id));
    const lockedAsset = await this.readRemovedPaths(tx, id, true);
    if (!lockedAsset) {
      return;
    }
    if (release && release.deletedAt !== undefined) {
      const { deletedAt } = await tx
        .selectFrom('asset')
        .select('deletedAt')
        .where('id', '=', asUuid(id))
        .executeTakeFirstOrThrow();
      if ((deletedAt?.getTime() ?? null) !== (release.deletedAt?.getTime() ?? null)) {
        return;
      }
    }
    const stackId = await this.getStackId(tx, id);
    await lockLate(release ? release.files(lockedAsset) : [], stackId);
    await this.retainPreservationLocks([id], tx);
    if (stackId) {
      // before the row goes: the stack's primary cannot name a removed asset
      await this.leaveStack(tx, id, stackId);
    }
    const videoEditPaths = await this.deleteVideoEditVersions([id], tx);
    // only a removal that releases their files takes the develop revisions (they have no foreign key)
    const developPaths = release ? await this.deleteDevelopRevisions(id, tx) : [];
    const studioHdrPaths = await this.deleteStudioHdrIntermediates([id], tx);
    await this.smartAlbums.deleteAssets([id], tx);
    await this.deleteForkDerivedResults([id], tx);
    // FL-179: a recorded move that never committed is released with the asset (see `pendingMoves`)
    await tx
      .deleteFrom('move_history')
      .where('entityId', '=', asUuid(id))
      .where('pathType', 'in', [...ASSET_MOVE_PATH_TYPES] as AssetMovePathType[])
      .execute();
    await tx.deleteFrom('asset').where('id', '=', asUuid(id)).execute();
    // FL-921: the row and its ledger entry change together, so a removal is never read as a loss
    await recordLedgerRemoved(tx, id, ledger);
    // the version and develop paths are the ones actually deleted, not the ones read beforehand
    const removed: RemovedAsset = {
      originalPath: lockedAsset.originalPath,
      reservationTemporaryPath: lockedAsset.reservationTemporaryPath,
      files: lockedAsset.files,
      additionalOriginals: lockedAsset.additionalOriginals,
      derivedPaths: [...new Set([...lockedAsset.restorationPaths, ...developPaths, ...studioHdrPaths])],
      ...(videoEditPaths.length > 0 && { videoEditPaths }),
      pendingMoves: lockedAsset.pendingMoves,
    };
    if (release) {
      const files = release.files(removed);
      // a version saved after the locked read: start over as well
      await lockLate(files);
      await release.queue(files);
    }
    return removed;
  }
  /**
   * Commits one storage move of an asset's file (FL-179): the rename and the new path are one unit,
   * so a move cannot race the asset's removal and leave the file where no row names it.
   *
   * In one transaction the Frameleaf phase is held steady first (as `withPathLock` does), then the
   * path lock of every path involved is taken in sorted order, then the asset row lock: the order the
   * removal and every other path writer use. A removal therefore sees the file either at its old path
   * or, once this commits, at its new one. The file is renamed only while the asset still resolves to
   * `from` the way a removal does (through its physical file mapping), and then every row that names
   * `from` is pointed at `to`: every asset (or file row) with that path, the physical file, and, where
   * the phase writes them, the Frameleaf mappings and canonical path. Nothing is moved while rows that
   * cannot change now name the file, or onto a path another asset or physical file names (FL-1333). The
   * `move_history` row is deleted with them.
   *
   * The move stays recorded until then. If the new path cannot be saved the file is put back; if the
   * process stops in between, the next move of the asset finds the recorded move and finishes it, and
   * a removal releases the file at either path.
   */
  async moveFile(move: AssetFileMove, operations: AssetFileMoveOperations): Promise<AssetFileMoveResult> {
    return this.db.transaction().execute(async (tx) => {
      // holds the phase (FOR SHARE) for the rest of the transaction, before any other lock
      for (const path of [...new Set([move.from, move.source, move.to])].toSorted()) {
        await lockFilePath(tx, path);
      }
      if (
        (
          await sql`SELECT 1 FROM public.buddy_backup_reference
        WHERE path = ANY(${[move.from, move.source, move.to]}::text[]) AND NOT released LIMIT 1`.execute(tx)
        ).rows.length > 0
      ) {
        return 'deferred';
      }
      const current = await this.readMovedFile(tx, move);
      if (!current) {
        await tx.deleteFrom('move_history').where('id', '=', asUuid(move.moveId)).execute();
        return 'removed';
      }
      if (current.path !== move.from) {
        // Another writer changed the file. Unless an earlier attempt left the file elsewhere, the
        // recorded move is dropped.
        if (move.source === move.from) {
          await tx.deleteFrom('move_history').where('id', '=', asUuid(move.moveId)).execute();
        }
        return 'changed';
      }
      // FL-1333: two photos can keep their originals as two names of one file (hard links). A name another
      // record holds is never taken, even when it is another name of this file: nothing is touched. The template
      // skips such names; this backstop covers a record that took the name since. Nor is a file moved from a
      // name another record holds: a recorded move whose old path is gone finds its file at its recorded new
      // path, which may be another photo's name of the same bytes, and moving from there would remove that name.
      if (
        (move.source !== move.from && (await this.isPathNamedByOthers(move.assetId, move.source, tx))) ||
        (await this.isPathNamedByOthers(move.assetId, move.to, tx))
      ) {
        return 'taken';
      }
      if (!(await operations.rename())) {
        return 'failed';
      }
      try {
        await this.saveMovedPath(tx, move);
        await tx.deleteFrom('move_history').where('id', '=', asUuid(move.moveId)).execute();
      } catch (error) {
        // still holding the locks, so nothing has counted the file at its new path yet
        await operations.undo();
        throw error;
      }
      await operations.finish();
      return 'moved';
    });
  }
  /**
   * Whether a record other than the asset's own names `path` (FL-1333): another asset's original, or a physical
   * file (the identical-files record) other than the asset's own original. Two photos' originals can be two
   * names of one file, so a name that is another name of a photo's file may still be another photo's.
   */
  async isPathNamedByOthers(assetId: string, path: string, kysely: Kysely<DB> = this.db): Promise<boolean> {
    const { rows } = await sql<{ named: boolean }>`
      SELECT
        EXISTS (
          SELECT 1 FROM public.asset other
          WHERE other."originalPath" = ${path} AND other.id <> ${assetId}::uuid
        )
        OR EXISTS (
          SELECT 1 FROM public.physical_file physical
          WHERE physical.path = ${path}
            AND physical.id IS DISTINCT FROM (
              SELECT own."physicalOriginalFileId" FROM public.asset own WHERE own.id = ${assetId}::uuid
            )
        ) AS named
    `.execute(kysely);
    return rows[0].named;
  }
  /**
   * FL-2140: the asset's own sidecar row while it names `path`, or nothing when another record (another asset's
   * original or any file row, or a physical file) names `target`, where a new sidecar would replace the file.
   */
  async getOwnSidecar(
    assetId: string,
    path: string,
    target: string,
    kysely: Kysely<DB> = this.db,
  ): Promise<{ createdAt: Date; updatedAt: Date; isLibraryReadOnly: boolean } | undefined> {
    const { rows } = await sql<{ createdAt: Date; updatedAt: Date; isLibraryReadOnly: boolean }>`
      SELECT file."createdAt", file."updatedAt", coalesce(library."readOnly", false) AS "isLibraryReadOnly"
      FROM public.asset_file file
      JOIN public.asset ON asset.id = file."assetId"
      LEFT JOIN public.library ON library.id = asset."libraryId"
      WHERE file."assetId" = ${assetId}::uuid AND file.type = ${AssetFileType.Sidecar} AND NOT file."isEdited"
        AND file.path = ${path}
        AND NOT EXISTS (SELECT 1 FROM public.asset_file other WHERE other.path = ${target} AND other.id <> file.id)
    `.execute(kysely);
    return rows[0] && !(await this.isPathNamedByOthers(assetId, target, kysely)) ? rows[0] : undefined;
  }
  /**
   * Where the asset's row records a moved file, resolved the way a removal resolves it, and what else
   * names that path. Takes the asset row lock.
   */
  private async readMovedFile(
    tx: Kysely<DB>,
    move: AssetFileMove,
  ): Promise<
    | {
        path: string | null;
        physicalFile: boolean;
      }
    | undefined
  > {
    const asset = await tx
      .selectFrom('asset')
      .select(['id', 'originalPath'])
      .where('id', '=', asUuid(move.assetId))
      .forUpdate()
      .executeTakeFirst();
    if (!asset) {
      return;
    }
    let path: string | null = asset.originalPath;
    if (move.pathType !== AssetPathType.Original) {
      const file = await tx
        .selectFrom('asset_file')
        .select('path')
        .where('assetId', '=', asUuid(move.assetId))
        .where('type', '=', move.pathType as AssetFileType)
        .where('isEdited', '=', false)
        .executeTakeFirst();
      path = file?.path ?? null;
    }
    const physical = await tx.selectFrom('physical_file').select('id').where('path', '=', move.from).executeTakeFirst();
    return { path, physicalFile: !!physical };
  }
  /** Points every row that names `from` at `to`, under the path locks of both. */
  private async saveMovedPath(tx: Kysely<DB>, move: AssetFileMove): Promise<void> {
    await (move.pathType === AssetPathType.Original
      ? tx.updateTable('asset').set({ originalPath: move.to }).where('originalPath', '=', move.from).execute()
      : tx.updateTable('asset_file').set({ path: move.to }).where('path', '=', move.from).execute());
    await tx.updateTable('physical_file').set({ path: move.to }).where('path', '=', move.from).execute();
  }
  /**
   * What a removal of the asset would free, read in the removal's transaction. Locked, the asset row
   * is held, so no generated file, frame or restoration can be added or changed until it ends.
   */
  private async readRemovedPaths(
    tx: Kysely<DB>,
    id: string,
    lock: boolean,
  ): Promise<
    | (RemovedAsset & {
        restorationPaths: string[];
      })
    | undefined
  > {
    const rows = await sql<{
      originalPath: string;
      reservationTemporaryPath: string | null;
    }>`
      SELECT
        asset."originalPath" AS "originalPath",
        NULL::text AS "reservationTemporaryPath"
      FROM public.asset asset
      WHERE asset.id = ${id}::uuid
      ${lock ? sql`FOR UPDATE OF asset` : sql``}
    `.execute(tx);
    const row = rows.rows[0];
    if (!row) {
      return;
    }
    const files = await tx
      .selectFrom('asset_file')
      .select(['id', 'type', 'path', 'isEdited'])
      .where('assetId', '=', asUuid(id))
      .execute();
    const additionalOriginals = await tx
      .selectFrom('asset_original')
      .innerJoin('physical_file', 'physical_file.id', 'asset_original.physicalFileId')
      .select([
        'physical_file.path',
        'physical_file.checksum',
        'physical_file.sizeInBytes',
        'asset_original.originalFileName',
      ])
      .where('asset_original.assetId', '=', asUuid(id))
      .execute();
    // restorations are removed with the asset (ON DELETE CASCADE), so their outputs are read here
    const restorations = await tx
      .selectFrom('asset_restoration')
      .select(['previewBeforePath', 'previewAfterPath', 'resultPath', 'resultPreviewPath'])
      .where('assetId', '=', asUuid(id))
      .execute();
    // FL-1036: iPhone companions go with the asset (ON DELETE CASCADE), so their files are read here too. The
    // unedited original is an original: it goes to the file trash; the AAE is deleted with the derived files.
    const companions = await sql<{ kind: string; path: string; checksum: Buffer; size: number; assetFileName: string }>`
      SELECT c.kind, c.path, c.checksum, c.size::float8 AS size, a."originalFileName" AS "assetFileName"
      FROM asset_companion_file c JOIN asset a ON a.id = c."assetId"
      WHERE c."assetId" = ${asUuid(id)}`.execute(tx);
    for (const companion of companions.rows) {
      if (companion.kind === 'ios-unadjusted') {
        additionalOriginals.push({
          path: companion.path,
          checksum: companion.checksum,
          sizeInBytes: Number(companion.size),
          originalFileName: companionFileName(companion.assetFileName, companion.kind, companion.path),
        });
      }
    }
    const developPaths = await this.getReleasableDevelopPaths(id, tx);
    const videoEditPaths = await this.getReleasableVideoEditPaths([id], tx);
    const studioHdrPaths = await this.getStudioHdrIntermediatePaths([id], tx);
    const pendingMoves = await tx
      .selectFrom('move_history')
      .select(['id', 'pathType', 'oldPath', 'newPath'])
      .where('entityId', '=', asUuid(id))
      .where('pathType', 'in', [...ASSET_MOVE_PATH_TYPES] as AssetMovePathType[])
      .execute();
    // FL-1427: the site's cover kept beside a saved video; its source row goes with the asset too
    // FL-1900: and the captions kept beside it
    const posters = await tx
      .selectFrom('asset_source')
      .select(['posterPath', 'captions'])
      .where('assetId', '=', asUuid(id))
      .where(sql<boolean>`("posterPath" is not null or captions <> '[]'::jsonb)`)
      .execute();
    const restorationPaths = [
      ...restorations.flatMap((restoration) => [
        restoration.previewBeforePath,
        restoration.previewAfterPath,
        restoration.resultPath,
        restoration.resultPreviewPath,
      ]),
      ...posters.flatMap(({ posterPath, captions }) => [posterPath, ...captions.map(({ path }) => path)]),
      ...companions.rows.filter(({ kind }) => kind !== 'ios-unadjusted').map(({ path }) => path),
    ].filter((path): path is string => !!path);
    return {
      ...row,
      files,
      additionalOriginals,
      restorationPaths,
      derivedPaths: [...new Set([...restorationPaths, ...(developPaths ?? []), ...studioHdrPaths])],
      ...(videoEditPaths && videoEditPaths.length > 0 && { videoEditPaths }),
      pendingMoves: pendingMoves.map(({ id: moveId, pathType, oldPath, newPath }) => ({
        pathType: pathType as AssetMovePathType,
        oldPath,
        newPath,
        stagedPath: getStagedMovePath(newPath, moveId),
      })),
    };
  }
  private async getStackId(tx: Kysely<DB>, id: string): Promise<string | null | undefined> {
    const row = await tx.selectFrom('asset').select('stackId').where('id', '=', asUuid(id)).executeTakeFirst();
    return row?.stackId;
  }
  /**
   * Takes a removed asset out of its stack, with the stack row locked (FL-179). A stack left with fewer
   * than two members is dissolved; one whose primary is removed gets another member as its primary.
   * Members are the stack's timeline assets that are not deleted, as the trash's stack view counts them.
   */
  private async leaveStack(tx: Kysely<DB>, id: string, stackId: string): Promise<void> {
    const stack = await tx
      .selectFrom('stack')
      .select(['id', 'primaryAssetId'])
      .where('id', '=', asUuid(stackId))
      .executeTakeFirst();
    if (!stack) {
      return;
    }
    const others = await tx
      .selectFrom('asset')
      .select('id')
      .where('stackId', '=', asUuid(stackId))
      .where('id', '!=', asUuid(stack.primaryAssetId))
      .where('id', '!=', asUuid(id))
      .where('visibility', '=', sql.val(AssetVisibility.Timeline))
      .where('status', '!=', sql.val(AssetStatus.Deleted))
      .execute();
    // the primary stays unless it is the asset being removed
    const remaining = others.length + (stack.primaryAssetId === id ? 0 : 1);
    if (remaining < 2) {
      await tx.deleteFrom('stack').where('id', '=', asUuid(stackId)).execute();
    } else if (stack.primaryAssetId === id) {
      await tx.updateTable('stack').set({ primaryAssetId: others[0].id }).where('id', '=', asUuid(stackId)).execute();
    }
  }
  /**
   * The outputs of the asset's develop revisions, when the revisions can be deleted with it now. The
   * revisions have no foreign key to the asset, so the removal deletes them itself (FL-169).
   */
  private async getReleasableDevelopPaths(id: string, db: Kysely<DB>): Promise<string[] | undefined> {
    const { rows } = await sql<{
      masterPath: string | null;
      previewPath: string | null;
      hdrMasterPath: string | null;
      hdrPreviewPath: string | null;
      thumbnailPath: string | null;
    }>`
      SELECT "masterPath", "previewPath", "hdrMasterPath", "hdrPreviewPath", "thumbnailPath" FROM public.asset_develop_revision WHERE "assetId" = ${id}::uuid
    `.execute(db);
    return rows
      .flatMap((row) => [row.masterPath, row.previewPath, row.hdrMasterPath, row.hdrPreviewPath, row.thumbnailPath])
      .filter((path): path is string => !!path);
  }
  private async deleteDevelopRevisions(id: string, db: Kysely<DB>): Promise<string[]> {
    const { rows } = await sql<{
      ownerId: string;
      batchChargedBytes: number;
      masterPath: string | null;
      previewPath: string | null;
      hdrMasterPath: string | null;
      hdrPreviewPath: string | null;
      thumbnailPath: string | null;
    }>`
      DELETE FROM public.asset_develop_revision WHERE "assetId" = ${id}::uuid
      RETURNING "masterPath", "previewPath", "hdrMasterPath", "hdrPreviewPath", "thumbnailPath","ownerId","batchChargedBytes"
    `.execute(db);
    for (const row of rows)
      if (Number(row.batchChargedBytes) > 0)
        await db
          .updateTable('user')
          .set({ quotaUsageInBytes: sql`GREATEST("quotaUsageInBytes"-${row.batchChargedBytes},0)` })
          .where('id', '=', row.ownerId)
          .execute();
    return rows
      .flatMap((row) => [row.masterPath, row.previewPath, row.hdrMasterPath, row.hdrPreviewPath, row.thumbnailPath])
      .filter((path): path is string => !!path);
  }
  /**
   * The files referenced by the assets' saved video versions, read for release during asset deletion.
   */
  private async getReleasableVideoEditPaths(ids: string[], db: Kysely<DB>): Promise<string[] | undefined> {
    return (await this.getReleasableVideoEditVersions(ids, db))?.paths;
  }
  private async getReleasableVideoEditVersions(
    ids: string[],
    db: Kysely<DB>,
  ): Promise<{ count: number; paths: string[] } | undefined> {
    if (ids.length === 0) return;
    const retained = await sql<Pick<VideoEditVersion, 'masterPath' | 'proxyPath' | 'files'>>`
    SELECT "masterPath", "proxyPath", files FROM public.video_edit_version WHERE "assetId" = ANY(${ids}::uuid[])
  `.execute(db);
    const paths = retained.rows
      .flatMap((version) => [
        version.masterPath,
        version.masterPath && getEditedMasterLineagePath(version.masterPath),
        version.proxyPath,
        ...version.files.map((file) => file.path),
      ])
      .filter((path): path is string => !!path);
    return { count: retained.rows.length, paths: [...new Set(paths)] };
  }
  private async deleteVideoEditVersions(ids: string[], db: Kysely<DB>): Promise<string[]> {
    const releasable = await this.getReleasableVideoEditVersions(ids, db);
    if (!releasable || releasable.count === 0) return [];
    const { paths } = releasable;
    await sql`DELETE FROM public.video_edit_selection WHERE "assetId"=ANY(${ids}::uuid[])`.execute(db);
    await sql`DELETE FROM public.video_edit_version WHERE "assetId"=ANY(${ids}::uuid[])`.execute(db);

    // FileDelete checks all remaining public and private references under a path lock.
    return paths;
  }
  private async deleteForkDerivedResults(ids: string[], db: Kysely<DB>): Promise<void> {
    await sql`DELETE FROM public.asset_checksum WHERE "assetId" = ANY(${ids}::uuid[])`.execute(db);
  }
  /**
   * A retained package must not become public when removal clears its asset reference or a Studio
   * export's private donor. Snapshot the current lock before those rows and their rule evidence go,
   * in the removal transaction. A public donor does not freeze unrelated rules on its descendants.
   */
  private async retainPreservationLocks(ids: string[], db: Kysely<DB>): Promise<void> {
    if (ids.length === 0) return;
    const { rows } = await sql<{ id: string }>`
      WITH RECURSIVE preservation_lineage ("assetId") AS (
        SELECT asset.id FROM asset
        WHERE asset.id = ANY(${ids}::uuid[])
          AND (${isLocked()} OR ${hiddenByOwnerRules()})
        UNION
        SELECT version."resultAssetId"
        FROM preservation_lineage
        JOIN studio_export_version_source source ON source."assetId" = preservation_lineage."assetId"
        JOIN studio_export_version version ON version.id = source."versionId"
        WHERE version.state = ${StudioExportVersionState.Published} AND version."resultAssetId" IS NOT NULL
      )
      SELECT asset.id FROM asset
      JOIN preservation_lineage ON preservation_lineage."assetId" = asset.id
      WHERE ${isLocked()} OR ${hiddenByOwnerRules()}
    `.execute(db);
    const retainedIds = rows.map(({ id }) => id);
    if (retainedIds.length === 0) return;
    await db
      .updateTable('preservation_item')
      .set({ locked: true })
      .where('assetId', '=', anyUuid(retainedIds))
      .where('locked', '=', false)
      .execute();
    await db
      .updateTable('preservation_restore_item')
      .set({ locked: true })
      .where('assetId', '=', anyUuid(retainedIds))
      .where('locked', '=', false)
      .execute();
  }
  @GenerateSql({ params: [{ ownerId: DummyValue.UUID, libraryId: DummyValue.UUID, checksum: DummyValue.BUFFER }] })
  getByChecksum({ ownerId, libraryId, checksum }: AssetGetByChecksumOptions) {
    return this.db
      .selectFrom('asset')
      .selectAll('asset')
      .where('ownerId', '=', asUuid(ownerId))
      .where('checksum', '=', checksum)
      .$call((qb) => (libraryId ? qb.where('libraryId', '=', asUuid(libraryId)) : qb.where('libraryId', 'is', null)))
      .limit(1)
      .executeTakeFirst();
  }
  @GenerateSql({ params: [DummyValue.UUID, [DummyValue.BUFFER], { excludeNsfw: true }] })
  getByChecksums(userId: string, checksums: Buffer[], options: AssetChecksumOptions = {}) {
    return this.db
      .selectFrom('asset')
      .select(['id', 'checksum', 'deletedAt', 'status', 'originalPath', 'libraryId', 'isExternal'])
      .where('ownerId', '=', asUuid(userId))
      .where('checksum', 'in', checksums)
      .$call((qb) => withLockedOwnerScope(qb, options.lockedOwnerId))
      .$call((qb) => withHiddenContentFilter(qb, options))
      .execute();
  }
  /** FL-1532: every account's photos with one of these checksums, for a file in a folder no account owns. */
  getByChecksumsForAnyOwner(checksums: Buffer[]) {
    return this.db
      .selectFrom('asset')
      .select(['id', 'checksum', 'deletedAt', 'status', 'originalPath', 'libraryId', 'isExternal'])
      .where('checksum', 'in', checksums)
      .execute();
  }
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.BUFFER, { excludeNsfw: true }] })
  async getUploadAssetIdByChecksum(
    ownerId: string,
    checksum: Buffer,
    options: AssetChecksumOptions = {},
  ): Promise<string | undefined> {
    const asset = await this.db
      .selectFrom('asset')
      .select('id')
      .where('ownerId', '=', asUuid(ownerId))
      .where('checksum', '=', checksum)
      .where('libraryId', 'is', null)
      .$call((qb) => withLockedOwnerScope(qb, options.lockedOwnerId))
      .$call((qb) => withHiddenContentFilter(qb, options))
      .limit(1)
      .executeTakeFirst();
    return asset?.id;
  }

  /**
   * FL-813: the owner's skip list. Every item they permanently deleted since they turned "don't upload
   * deleted items again" on, by its bytes, unless they allowed it again after that deletion or the library
   * holds those bytes again (in the Trash included, so the FL-556 bring-back window and duplicate answers
   * come first). Other owners' deletions never count.
   */
  private uploadSkips(ownerId: string, since: Date, { includeLocked = true } = {}) {
    return (
      this.db
        .selectFrom('asset_backup_deletion as deletion')
        .where('deletion.ownerId', '=', asUuid(ownerId))
        .where('deletion.deletedAt', '>=', since)
        .where('deletion.checksum', 'is not', null)
        // a library folder's path digest is not the file's bytes
        .where('deletion.checksumAlgorithm', 'in', ['sha256', 'sha1'])
        .$if(!includeLocked, (qb) => qb.where('deletion.wasLocked', '=', false))
        .where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom('asset_upload_skip_exception as allowed')
                .select(sql.lit(1).as('exists'))
                .whereRef('allowed.ownerId', '=', 'deletion.ownerId')
                .whereRef('allowed.checksum', '=', 'deletion.checksum')
                .whereRef('allowed.createdAt', '>=', 'deletion.deletedAt'),
            ),
          ),
        )
        .where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom('asset')
                .select(sql.lit(1).as('exists'))
                .whereRef('asset.ownerId', '=', 'deletion.ownerId')
                .whereRef('asset.checksum', '=', 'deletion.checksum'),
            ),
          ),
        )
    );
  }

  /** FL-813: which of these bytes are on the owner's skip list. */
  @GenerateSql({ params: [DummyValue.UUID, [DummyValue.BUFFER], DummyValue.DATE] })
  async getUploadSkipped(ownerId: string, checksums: Buffer[], since: Date): Promise<Buffer[]> {
    if (checksums.length === 0) {
      return [];
    }
    const rows = await this.uploadSkips(ownerId, since)
      .select('deletion.checksum')
      .distinct()
      .where('deletion.checksum', 'in', checksums)
      .execute();
    return rows.flatMap(({ checksum }) => (checksum ? [checksum] : []));
  }

  /**
   * FL-1625: the owner's own uploads put in the Trash since the option was turned on. They are not skipped
   * (the library still holds them), but the list can show them so they can be brought back. Locked ones only
   * when `includeLocked`, and never what `privacy` hides, as in the Trash itself.
   */
  private trashedSince(ownerId: string, since: Date, includeLocked: boolean, privacy: HiddenContentQueryOptions) {
    return this.db
      .selectFrom('asset')
      .where('asset.ownerId', '=', asUuid(ownerId))
      .where('asset.status', '=', AssetStatus.Trashed)
      .where('asset.deletedAt', '>=', since)
      .where('asset.libraryId', 'is', null)
      .where('asset.isExternal', '=', false)
      .where('asset.visibility', '!=', AssetVisibility.Hidden)
      .$if(!includeLocked, (qb) => qb.where(isNotLocked('asset')))
      .$call((qb) => withHiddenContentFilter(qb, privacy));
  }

  /**
   * FL-813: a page of the owner's skip list, latest deletion first, one row per file. Items deleted while
   * Locked are left out (and not counted) unless `includeLocked`. FL-1625: each row has the file's name
   * when it was kept, and with `trashed` (what this session may not see there) the list also holds what is
   * still in the Trash, with its id, so it can be brought back.
   */
  @GenerateSql({
    params: [DummyValue.UUID, DummyValue.DATE, { limit: 50, offset: 0, includeLocked: false, trashed: {} }],
  })
  async getUploadSkipList(
    ownerId: string,
    since: Date,
    {
      limit,
      offset,
      includeLocked,
      trashed,
    }: { limit: number; offset: number; includeLocked: boolean; trashed?: HiddenContentQueryOptions },
  ) {
    const skipped = this.uploadSkips(ownerId, since, { includeLocked })
      .select([
        sql<Buffer>`deletion.checksum`.as('checksum'),
        sql<Date>`max(deletion."deletedAt")`.as('deletedAt'),
        sql<boolean>`bool_or(deletion."wasLocked")`.as('wasLocked'),
        sql<string | null>`(array_agg(deletion."originalFileName" order by deletion."deletedAt" desc))[1]`.as(
          'originalFileName',
        ),
        sql<string | null>`null::uuid`.as('assetId'),
      ])
      .groupBy('deletion.checksum');
    const rows = trashed
      ? skipped.unionAll(
          this.trashedSince(ownerId, since, includeLocked, trashed).select([
            sql<Buffer>`asset.checksum`.as('checksum'),
            sql<Date>`asset."deletedAt"`.as('deletedAt'),
            isLocked('asset').as('wasLocked'),
            sql<string | null>`asset."originalFileName"`.as('originalFileName'),
            sql<string | null>`asset.id`.as('assetId'),
          ]),
        )
      : skipped;
    const items = await this.db
      .selectFrom(rows.as('skip'))
      .selectAll()
      .orderBy('skip.deletedAt', 'desc')
      .orderBy('skip.checksum')
      .limit(limit)
      .offset(offset)
      .execute();
    const { total } = await this.db
      .selectFrom(rows.as('skip'))
      .select(sql<string>`count(*)`.as('total'))
      .executeTakeFirstOrThrow();
    return {
      items: items.flatMap(({ checksum, deletedAt, wasLocked, originalFileName, assetId }) =>
        checksum
          ? [
              {
                checksum,
                deletedAt: new Date(deletedAt as unknown as string | Date),
                wasLocked,
                originalFileName,
                assetId,
              },
            ]
          : [],
      ),
      total: Number(total),
    };
  }

  /**
   * FL-813: "Allow again". Of these bytes, the ones on the owner's skip list may be uploaded again; anything
   * else is ignored. Answers how many were allowed. The time is the clock's, not the transaction's, so it is
   * never earlier than a deletion this statement saw.
   */
  @GenerateSql({ params: [DummyValue.UUID, [DummyValue.BUFFER], DummyValue.DATE, { includeLocked: false }] })
  async allowUploadSkips(
    ownerId: string,
    checksums: Buffer[],
    since: Date,
    { includeLocked }: { includeLocked: boolean },
  ): Promise<number> {
    if (checksums.length === 0) {
      return 0;
    }
    const rows = await this.db
      .insertInto('asset_upload_skip_exception')
      .columns(['ownerId', 'checksum', 'createdAt'])
      .expression(
        this.uploadSkips(ownerId, since, { includeLocked })
          .select([
            'deletion.ownerId',
            sql<Buffer>`deletion.checksum`.as('checksum'),
            sql<Date>`clock_timestamp()`.as('createdAt'),
          ])
          .where('deletion.checksum', 'in', checksums)
          // one row per file, however often it was deleted
          .groupBy(['deletion.ownerId', 'deletion.checksum']),
      )
      .onConflict((oc) =>
        oc.columns(['ownerId', 'checksum']).doUpdateSet((eb) => ({ createdAt: eb.ref('excluded.createdAt') })),
      )
      .returning('checksum')
      .execute();
    return rows.length;
  }

  /**
   * FL-1472: of these photos, the ones whose original is damaged and whose open finding asks for a re-upload.
   * An upload of their own bytes is not a duplicate: it takes the damaged file's place.
   */
  async getReuploadWanted(assetIds: string[]): Promise<Set<string>> {
    if (assetIds.length === 0) {
      return new Set();
    }
    const { rows } = await sql<{ assetId: string }>`SELECT DISTINCT h."assetId" FROM public.asset_health h
      WHERE h."assetId" = ANY(${assetIds}::uuid[]) AND h.category = 'corrupt'
        AND h.status IN ('corrupt_confirmed', 'corrupt_suspect') AND h."resolvedAt" IS NULL AND h."dismissedAt" IS NULL
        AND coalesce((h.resolution->>'reuploadRecommended')::boolean, false)`.execute(this.db);
    return new Set(rows.map(({ assetId }) => assetId));
  }
  /**
   * FL-1472: the owner's photo Library care repaired whose true original has these bytes: the repair recorded them
   * (`originalChecksum` or `originalSha256`), and the photo still has the repair's bytes. An upload of them puts the
   * original back.
   */
  async getRepairedByOriginal(
    ownerId: string,
    checksums: Buffer[],
    options: AssetChecksumOptions = {},
  ): Promise<string | undefined> {
    // from the findings, which are few: never a walk of the owner's whole library on every upload
    const hexes = checksums.map((checksum) => checksum.toString('hex'));
    const repaired = this.db
      .selectFrom('asset_health')
      .select(['asset_health.assetId', sql<string>`asset_health.evidence->>'repairedChecksum'`.as('repairedChecksum')])
      .where('asset_health.category', '=', MediaHealthCategory.Corrupt)
      .where('asset_health.status', '=', MediaHealthStatus.Resolved)
      .where('asset_health.dismissedAt', 'is', null)
      .where(sql<string>`asset_health.evidence->>'fixState'`, 'in', ['repaired', 'part-saved'])
      .where((eb) =>
        eb.or([
          eb(sql<string>`asset_health.evidence->>'originalChecksum'`, 'in', hexes),
          eb(sql<string>`asset_health.evidence->>'originalSha256'`, 'in', hexes),
        ]),
      );
    const asset = await this.db
      .selectFrom('asset')
      .select('asset.id')
      // still the repair: the photo has the bytes the repair gave it, wherever a move has put its file since
      .where(sql<boolean>`("asset"."id", encode("asset"."checksum", 'hex')) IN (${repaired})`)
      .where('asset.ownerId', '=', asUuid(ownerId))
      .where('asset.libraryId', 'is', null)
      .where('asset.isExternal', '=', false)
      .where('asset.deletedAt', 'is', null)
      .$call((qb) => withLockedOwnerScope(qb, options.lockedOwnerId))
      .$call((qb) => withHiddenContentFilter(qb, options))
      .limit(1)
      .executeTakeFirst();
    return asset?.id;
  }
  /**
   * FL-1472: whether the owner has a repaired photo whose original is known only by its SHA-1 (no `originalSha256`
   * on record), so an upload that only gives its SHA-256 must be hashed for its SHA-1 to find it.
   */
  async hasSha1OnlyRepairs(ownerId: string): Promise<boolean> {
    const { rows } = await sql<{ found: boolean }>`SELECT EXISTS (SELECT 1 FROM public.asset_health h
      JOIN public.asset a ON a.id = h."assetId"
      WHERE a."ownerId" = ${ownerId}::uuid AND a."deletedAt" IS NULL AND h.category = 'corrupt' AND h.status = 'resolved'
        AND h."dismissedAt" IS NULL AND h.evidence->>'fixState' IN ('repaired', 'part-saved')
        AND length(h.evidence->>'originalChecksum') = 40 AND NOT h.evidence ? 'originalSha256') AS found`.execute(
      this.db,
    );
    return !!rows[0]?.found;
  }
  /** FL-1472: whether one of the owner's photos is one this session may see, by its id (an upload's own result). */
  async isVisibleToUploader(ownerId: string, assetId: string, options: AssetChecksumOptions = {}): Promise<boolean> {
    const asset = await this.db
      .selectFrom('asset')
      .select('asset.id')
      .where('asset.id', '=', asUuid(assetId))
      .where('asset.ownerId', '=', asUuid(ownerId))
      .where('asset.deletedAt', 'is', null)
      .$call((qb) => withLockedOwnerScope(qb, options.lockedOwnerId))
      .$call((qb) => withHiddenContentFilter(qb, options))
      .executeTakeFirst();
    return !!asset;
  }
  /** FL-365: the uploaded originals a re-file into the folder layout checks (not in an added folder, not deleted). */
  async countUploadedOriginals(): Promise<number> {
    const row = await this.db
      .selectFrom('asset')
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('libraryId', 'is', null)
      .where('deletedAt', 'is', null)
      .executeTakeFirstOrThrow();
    return Number(row.count);
  }
  /** Sends the details of items that came back to the others who see them (see `resendSharedDetails`). */
  resendSharedDetails(ids: string[]): Promise<void> {
    return resendSharedDetails(this.db, ids);
  }
  /** Whether a shared link's visitor uploaded the asset (as the ledger recorded it). */
  async isSharedLinkUpload(id: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('asset_ledger')
      .select('assetId')
      .where('assetId', '=', asUuid(id))
      .where('addedVia', '=', 'shared-link')
      .executeTakeFirst();
    return row !== undefined;
  }
  findLivePhotoMatch(options: LivePhotoSearchOptions) {
    const { ownerId, otherAssetId, livePhotoCID, type } = options;
    return (
      this.db
        .selectFrom('asset')
        .select(['asset.id', 'asset.ownerId', 'asset.livePhotoVideoId'])
        .innerJoin('asset_exif', 'asset.id', 'asset_exif.assetId')
        .where('id', '!=', asUuid(otherAssetId))
        .where('ownerId', '=', asUuid(ownerId))
        .where('type', '=', type)
        .where('asset_exif.livePhotoCID', '=', livePhotoCID)
        // What a shared link's visitor uploaded says of itself is not trusted: neither side of a pair may be theirs.
        .where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom('asset_ledger')
                .select(sql.lit(1).as('exists'))
                .where((ledger) =>
                  ledger.or([
                    ledger('asset_ledger.assetId', '=', ledger.ref('asset.id')),
                    ledger('asset_ledger.assetId', '=', asUuid(otherAssetId)),
                  ]),
                )
                .where('asset_ledger.addedVia', '=', 'shared-link'),
            ),
          ),
        )
        .limit(1)
        .executeTakeFirst()
    );
  }
  /**
   * FL-541: how many of the owner's own photos and videos (timeline or archive, not in Trash) a draft
   * of their Locked rules matches, as the Locked view matches them (`lockedRuleMatches`).
   * ponytail: the owner's own media only; a "visible" scope also hides shared items, not counted here.
   */
  @GenerateSql({ params: [{ userId: DummyValue.UUID, tagIds: [], personIds: [DummyValue.UUID], petIds: [] }] })
  async countLockedRuleMatches(
    filter: Pick<HiddenContentFilter, 'userId' | 'tagIds' | 'personIds' | 'petIds'>,
  ): Promise<{ photos: number; videos: number }> {
    const rules: HiddenContentFilter = { ...filter, includeNsfw: false, scope: 'owned' };
    const row = await this.db
      .selectFrom('asset')
      .select((eb) => eb.fn.countAll<string>().filterWhere('type', '=', AssetType.Image).as('photos'))
      .select((eb) => eb.fn.countAll<string>().filterWhere('type', '=', AssetType.Video).as('videos'))
      .where('ownerId', '=', asUuid(filter.userId))
      .where('deletedAt', 'is', null)
      .where(visibilityIn([AssetVisibility.Timeline, AssetVisibility.Archive]))
      .where(hiddenContentAssetIdExists(sql.ref('asset.id'), rules))
      .executeTakeFirstOrThrow();
    return { photos: Number(row.photos), videos: Number(row.videos) };
  }
  /**
   * FL-1957: who added `assetId` to an iCloud Shared Library, as iCloud lists them, and the connected account's own
   * id: the owner of its private PrimarySync zone. The list is the parsed `source.contributors`, else the raw
   * CPLAsset or CPLMaster field, so photos synced before it was parsed are read too. Undefined when the photo has
   * no Shared Library record. By `assetId` only, on its index (`icloud_resource_asset_idx`).
   *
   * FL-1963: a photo with no iCloud item of its own, kept by a duplicate merge, reads the item whose live successor
   * it is (FL-1958), on `icloud_resource_successor_idx`. One hop: a successor's own successor is never followed.
   */
  async getICloudContributors(assetId: string, ownerId: string): Promise<ICloudContributorsRow | undefined> {
    const { rows } = await sql<ICloudContributorsRow>`
      SELECT r.source->'contributors' parsed, r.source#>'{assetFields,contributors}' asset,
        r.source#>'{masterFields,contributors}' master,
        (SELECT l.fields#>>'{zoneID,ownerRecordName}' FROM public.icloud_record l
          WHERE l."connectionId"=r."connectionId" AND l."recordType"='Library' AND NOT l.deleted
            AND l.fields->>'area'='private' AND l.fields#>>'{zoneID,zoneName}'='PrimarySync'
          LIMIT 1) account
      FROM (
        SELECT 0 hop, own.* FROM public.icloud_resource own
          WHERE own."assetId"=${assetId}::uuid AND own."ownerId"=${ownerId}::uuid AND own."auditRequestId" IS NULL
        UNION ALL
        SELECT 1 hop, merged.* FROM public.icloud_resource merged
          WHERE (merged.source#>>'{_sync,successor,assetId}')=${assetId}::text AND merged."ownerId"=${ownerId}::uuid
            AND merged."auditRequestId" IS NULL AND ${liveICloudSuccessor('merged')}
            AND NOT EXISTS (SELECT 1 FROM public.icloud_resource mine WHERE mine."assetId"=${assetId}::uuid
              AND mine."ownerId"=${ownerId}::uuid AND mine."auditRequestId" IS NULL)
      ) r
      WHERE coalesce(r.source->'contributors', r.source#>'{assetFields,contributors}', r.source#>'{masterFields,contributors}') IS NOT NULL
      ORDER BY r.hop, r.id
      LIMIT 1`.execute(this.db);
    return rows[0];
  }

  /** FL-786: of `assetIds`, the ones `userId` gave their own heart (items someone else owns). */
  async getSharedFavoriteIds(userId: string, assetIds: string[]): Promise<Set<string>> {
    if (assetIds.length === 0) {
      return new Set();
    }
    const rows = await this.db
      .selectFrom('asset_favorite')
      .select('assetId')
      .where('userId', '=', asUuid(userId))
      .where('assetId', '=', anyUuid(assetIds))
      .execute();
    return new Set(rows.map(({ assetId }) => assetId));
  }

  /**
   * FL-786: `userId`'s own hearts on items someone else owns, with each shared space or album (one `userId` is a member
   * of) that holds them, newest first. Only what Favourites lists: not trashed, not Locked (`asset_lock`), never an item
   * that matches its owner's Locked rules (FL-446), and never one the viewer's own session hides (`options`). An item
   * in several of them comes once per place.
   */
  getSharedFavoritePlaces(userId: string, options: HiddenContentQueryOptions = {}) {
    const query = this.db
      .selectFrom('asset_favorite')
      .innerJoin('asset', 'asset.id', 'asset_favorite.assetId')
      .innerJoin('album_asset', 'album_asset.assetId', 'asset.id')
      .innerJoin('album', (join) =>
        join.onRef('album.id', '=', 'album_asset.albumId').on('album.deletedAt', 'is', null),
      )
      .innerJoin('album_user', (join) =>
        join.onRef('album_user.albumId', '=', 'album.id').on('album_user.userId', '=', asUuid(userId)),
      )
      .innerJoin('album_user as album_owner_user', (join) =>
        join.onRef('album_owner_user.albumId', '=', 'album.id').on('album_owner_user.role', '=', AlbumUserRole.Owner),
      )
      .innerJoin('user as album_owner', 'album_owner.id', 'album_owner_user.userId')
      .select([
        'asset.id as assetId',
        'album.id as albumId',
        'album.albumName as name',
        'album.kind as kind',
        'album_owner.id as ownerId',
        'album_owner.name as ownerName',
      ])
      .where('asset_favorite.userId', '=', asUuid(userId))
      .where('asset.ownerId', '!=', asUuid(userId))
      .where('asset.deletedAt', 'is', null)
      .where(visibilityIn([AssetVisibility.Timeline, AssetVisibility.Archive]))
      .where(isNotLocked('asset'))
      .orderBy('asset.fileCreatedAt', 'desc')
      .orderBy('asset.id', 'desc');
    return withHiddenContentFilter(query, { ...options, othersRulesViewerId: userId }).execute();
  }

  /** FL-786: set or clear `userId`'s own heart on items someone else owns. */
  async setSharedFavorites(userId: string, assetIds: string[], isFavorite: boolean): Promise<void> {
    if (assetIds.length === 0) {
      return;
    }
    if (isFavorite) {
      await this.db
        .insertInto('asset_favorite')
        .values(assetIds.map((assetId) => ({ userId, assetId })))
        .onConflict((oc) => oc.columns(['userId', 'assetId']).doNothing())
        .execute();
      return;
    }
    await this.db
      .deleteFrom('asset_favorite')
      .where('userId', '=', asUuid(userId))
      .where('assetId', '=', anyUuid(assetIds))
      .execute();
  }

  getStatistics(ownerId: string, options: AssetStatsOptions): Promise<AssetStats> {
    const { visibility, isFavorite, isTrashed } = options;
    return (
      this.db
        .selectFrom('asset')
        .where(libraryScopePredicate(options.libraryScope ?? LibraryScope.Personal))
        .select((eb) => eb.fn.countAll<number>().filterWhere('type', '=', AssetType.Audio).as(AssetType.Audio))
        .select((eb) => eb.fn.countAll<number>().filterWhere('type', '=', AssetType.Image).as(AssetType.Image))
        .select((eb) => eb.fn.countAll<number>().filterWhere('type', '=', AssetType.Video).as(AssetType.Video))
        .select((eb) => eb.fn.countAll<number>().filterWhere('type', '=', AssetType.Other).as(AssetType.Other))
        .where('ownerId', '=', asUuid(ownerId))
        // FL-195: the owner's own revealed locks count in an unlocked session, like any other item
        .$if(visibility === undefined, (qb) => withDefaultVisibility(qb, options.revealLockedOwnerId))
        .$if(!!visibility, (qb) => qb.where(visibilityIs(visibility!, 'asset', options.revealLockedOwnerId)))
        .$if(isFavorite !== undefined, (qb) => qb.where('isFavorite', '=', isFavorite!))
        .$if(!!isTrashed, (qb) => qb.where('asset.status', '!=', AssetStatus.Deleted))
        .$call((qb) => withHiddenContentFilter(qb, options))
        .where('deletedAt', isTrashed ? 'is not' : 'is', null)
        .executeTakeFirstOrThrow()
    );
  }
  @GenerateSql({
    params: [DummyValue.UUID, { from: DummyValue.DATE, to: DummyValue.DATE, type: CalendarHeatmapType.Upload }],
  })
  getCalendarHeatmap(
    ownerId: string,
    dto: {
      from: Date;
      to: Date;
      type: CalendarHeatmapType;
      lockedOwnerId?: string;
    },
  ) {
    const dateColumns: Record<
      CalendarHeatmapType,
      {
        order: AssetOrderBy;
        column: 'createdAt' | 'localDateTime';
      }
    > = {
      [CalendarHeatmapType.Upload]: { order: AssetOrderBy.CreatedAt, column: 'createdAt' },
      [CalendarHeatmapType.Taken]: { order: AssetOrderBy.TakenAt, column: 'localDateTime' },
    } as const;
    const { order, column } = dateColumns[dto.type];
    const date = truncatedDate<Date>(order, 'DAY');
    return (
      this.db
        .selectFrom('asset')
        .where(libraryScopePredicate(LibraryScope.Personal))
        .select(date.as('date'))
        .select((eb) => eb.fn.countAll<number>().as('count'))
        .where('ownerId', '=', asUuid(ownerId))
        .where(column, '>=', dto.from)
        .where(column, '<', dto.to)
        .where('deletedAt', 'is', null)
        // Locked media counts only for its owner's elevated session (`lockedOwnerId`, FL-34)
        .$call((qb) => withLockedOwnerScope(qb, dto.lockedOwnerId))
        .groupBy(date)
        .orderBy('date', 'asc')
        .execute()
    );
  }
  /**
   * The assets a timeline request may show, with the bucket each one falls in. Shared by the bucket
   * counts and the curated highlights (FL-33) so both apply the very same owner, partner, album,
   * visibility, Locked and hidden-content rules.
   */
  private timelineAssets(options: TimeBucketOptions, auth: AuthDto | undefined, timeBucketDate: RawBuilder<Date>) {
    return (
      this.db
        .selectFrom('asset')
        .$if(!!options.libraryScope || !!options.filter?.libraryScope || !options.albumId, (qb) =>
          qb.where(
            libraryScopePredicate(options.libraryScope ?? options.filter?.libraryScope ?? LibraryScope.Personal),
          ),
        )
        .select(timeBucketDate.as('timeBucket'))
        .$if(!!options.isTrashed, (qb) => qb.where('asset.status', '!=', AssetStatus.Deleted))
        .where('asset.deletedAt', options.isTrashed ? 'is not' : 'is', null)
        // A map area and the search filter (FL-425) both read the asset's EXIF row. The join is inner,
        // as the bucket's own query joins it, so a count never includes an asset its bucket cannot list.
        .$if(!!options.bbox || !!options.filter, (qb) => {
          const withExifRow = qb.innerJoin('asset_exif', 'asset.id', 'asset_exif.assetId');
          const filtered = options.filter
            ? withExifRow.where((eb) =>
                searchFilterPredicate(eb, options.filter!, auth?.user.id, options.revealLockedOwnerId),
              )
            : withExifRow;
          if (!options.bbox) {
            return filtered;
          }
          const bbox = options.bbox;
          const circle = getBoundingCircle(bbox);
          const withBoundingCircle = filtered.where(
            sql`earth_box(ll_to_earth_public(${circle.centerLatitude}, ${circle.centerLongitude}), ${circle.radius})`,
            '@>',
            sql`ll_to_earth_public(asset_exif.latitude, asset_exif.longitude)`,
          );
          return withBoundingBox(withBoundingCircle, bbox);
        })
        .$if(!!options.imageEnrichment, (qb) => withImageEnrichmentFilter(qb, options.imageEnrichment!))
        .$if(options.visibility === undefined, (qb) =>
          // an album shows the viewer's own Locked members; any other view (Favorites) shows the owner's
          // revealed locks in an unlocked session, as the Timeline and Archive do (FL-195)
          options.lockedOwnerId
            ? withAlbumVisibility(qb, options.lockedOwnerId)
            : withDefaultVisibility(qb, options.revealLockedOwnerId),
        )
        .$if(!!options.visibility, (qb) => qb.where(timelineVisibility(options)))
        .$if(options.visibility === AssetVisibility.Locked && !!options.lockReasons, (qb) =>
          qb.where(lockedForReason(options.lockReasons!, 'asset')),
        )
        // hidden assets include live-photo motion parts; those of Locked stills stay private (FL-34)
        .$if(options.visibility === AssetVisibility.Hidden, (qb) => qb.where((eb) => eb.not(isMotionOfLockedStill(eb))))
        .$call((qb) => withHiddenContentFilter(qb, options))
        .$if(!!options.albumId && !options.subAlbumsOf, (qb) =>
          qb
            .innerJoin('album_asset', 'asset.id', 'album_asset.assetId')
            .where('album_asset.albumId', '=', asUuid(options.albumId!)),
        )
        .$if(!!options.albumId && !!options.subAlbumsOf, (qb) =>
          qb.where(assetInAlbums(sharedAlbumIds(asUuid(options.albumId!), asUuid(options.subAlbumsOf!)))),
        )
        .$if(!!options.albumId && !!options.albumView, (qb) =>
          qb.where(albumFolderPredicate(options.albumView!, options)),
        )
        .$if(!!options.personId, (qb) => hasPeople(qb, [options.personId!]))
        .$if(!!options.petId, (qb) => hasPets(qb, [options.petId!], auth?.user.id))
        .$if(!!options.withStacked, (qb) =>
          qb
            .leftJoin('stack', (join) =>
              join.onRef('stack.id', '=', 'asset.stackId').onRef('stack.primaryAssetId', '=', 'asset.id'),
            )
            // FL-1948: the joined stack's id, never the whole row: `stack IS NOT NULL` is false while any column
            // is null (a manual stack's `autoVersion`), which left every stack out of the month counts
            .where((eb) => eb.or([eb('asset.stackId', 'is', null), eb('stack.id', 'is not', null)])),
        )
        .$if(!!options.userIds, (qb) =>
          qb.where((eb) => {
            // TODO this should become a shared `hasAccess` style helper once implement sharing in more places
            const isOwner = eb(
              'asset.ownerId',
              '=',
              options.userIds!.length === 1 ? asUuid(options.userIds![0]) : anyUuid(options.userIds!),
            );
            // the people's shared-album media widens the owner scope (`widensToSharedAlbums`)
            if (auth && widensToSharedAlbums(options)) {
              return eb.or([isOwner, inSharedAlbum(eb, auth.user.id)]);
            }
            // FL-786: Favourites also lists the viewer's own hearts on items shared with them, while still shared
            return auth &&
              !auth.sharedLink &&
              options.isFavorite === true &&
              options.withSharedFavorites !== false &&
              !options.isTrashed
              ? eb.or([isOwner, eb.and([favoriteFor(auth.user.id), inSharedAlbum(eb, auth.user.id)])])
              : isOwner;
          }),
        )
        .$if(options.isFavorite !== undefined, (qb) => qb.where(isFavoriteFilter(auth, options.isFavorite!)))
        .$if(!!options.assetType, (qb) => qb.where('asset.type', '=', options.assetType!))
        .$if(options.isDuplicate !== undefined, (qb) =>
          qb.where('asset.duplicateId', options.isDuplicate ? 'is not' : 'is', null),
        )
        .$if(!!options.tagId, (qb) => withTagId(qb, options.tagId!, options.withChildTags))
        .$if(!!options.bestPhotos, (qb) => qb.where((eb) => isBestPhotoOf(eb, options.bestPhotos!)))
        .$if(options.withPartners === false, (qb) => qb.where((eb) => eb.not(isHiddenPartnerCopy)))
        .$if(!!options.datesToCheck, (qb) => qb.where(datesToCheckPredicate(options.datesToCheck!)))
        // Only what a bucket can list (it joins the EXIF row): the notice never counts a photo its group cannot show
        .$if(options.datesToCheck === TimelineDatesToCheck.Only, (qb) =>
          qb.where((eb) =>
            eb.exists(
              eb
                .selectFrom('asset_exif as listed_exif')
                .select('listed_exif.assetId')
                .whereRef('listed_exif.assetId', '=', 'asset.id'),
            ),
          ),
        )
    );
  }
  private timelineBucketDate(options: TimeBucketOptions, size: 'MONTH' | 'YEAR' = 'MONTH') {
    return options.dateType === TimeBucketDateType.Added || options.orderBy === AssetOrderBy.CreatedAt
      ? sql<Date>`date_trunc(${sql.lit(size)}, asset."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`
      : sql<Date>`date_trunc(${sql.lit(size)}, "localDateTime" AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`;
  }
  @GenerateSql(
    { params: [{}, { user: { id: DummyValue.UUID } }] },
    { name: 'search filter', params: [timelineFilterExample, { user: { id: DummyValue.UUID } }] },
    {
      name: 'search filter in a map area',
      params: [
        { ...timelineFilterExample, bbox: { west: 11.07, south: 49.41, east: 11.11, north: 49.45 } },
        { user: { id: DummyValue.UUID } },
      ],
    },
  )
  async getTimeBuckets(
    options: TimeBucketOptions,
    auth?: AuthDto,
    pages?: { pageSize: number; locateAssetId?: string; sort?: TimelineOrderedSort },
  ): Promise<TimeBucketItem[]> {
    if (pages?.sort) {
      if (!auth || !pages.locateAssetId) throw new Error('Sorted lookup requires an authenticated asset lookup');
      const sortKeys = {
        filename: sql`asset."originalFileName" collate "und-x-icu"`,
        rating: sql`coalesce(asset_exif.rating, 0)`,
        quality: sql`coalesce(best_photo_score.score, -1)`,
        custom: customOrderKey,
      };
      const ascending = pages.sort === 'filename' || pages.sort === 'custom';
      const base = this.timelineAssets(options, auth, this.timelineBucketDate(options))
        .$if(!options.bbox && !options.filter, (qb) => qb.innerJoin('asset_exif', 'asset.id', 'asset_exif.assetId'))
        .$if(pages.sort === 'quality', (qb) =>
          qb.leftJoin('asset_best_photo_score as best_photo_score', (join) =>
            join
              .onRef('best_photo_score.assetId', '=', 'asset.id')
              .on('best_photo_score.ownerId', '=', asUuid(auth.user.id)),
          ),
        )
        .$if(pages.sort === 'custom', (qb) => joinCustomOrder(qb, options.albumId))
        .select(['asset.id', 'asset.fileCreatedAt', sql`${sortKeys[pages.sort]}`.as('sortKey')]);
      const target = base.where('asset.id', '=', asUuid(pages.locateAssetId));
      const sortKeyBefore =
        pages.sort === 'filename'
          ? sql`s."sortKey" collate "und-x-icu" < t."sortKey" collate "und-x-icu"`
          : ascending
            ? sql`s."sortKey" < t."sortKey"`
            : sql`s."sortKey" > t."sortKey"`;
      const sortKeyEqual =
        pages.sort === 'filename'
          ? sql`s."sortKey" collate "und-x-icu" = t."sortKey" collate "und-x-icu"`
          : sql`s."sortKey" = t."sortKey"`;
      const precedes = sql`(${sortKeyBefore}) or (${sortKeyEqual} and (s."fileCreatedAt" > t."fileCreatedAt" or (s."fileCreatedAt" = t."fileCreatedAt" and s.id < t.id)))`;
      const { rows } = await sql<TimeBucketItem>`
        with target as materialized (${target}),
        counts as (
          select
            count(*) filter (where ${precedes})::bigint as before,
            count(*)::bigint as total
          from target t
          join (${base}) s on true
          group by t.id
        )
        select '1970-01-01' as "timeBucket",
          (before / ${pages.pageSize})::integer as page,
          least(${pages.pageSize}, total - (before / ${pages.pageSize}) * ${pages.pageSize})::integer as count
        from counts
      `.execute(this.db);
      return rows;
    }
    if (pages) {
      const bucketDate = this.timelineBucketDate(options);
      const added = options.dateType === TimeBucketDateType.Added || options.orderBy === AssetOrderBy.CreatedAt;
      const day = added
        ? sql`(asset."createdAt" AT TIME ZONE 'UTC')::date`
        : sql`(asset."localDateTime" AT TIME ZONE 'UTC')::date`;
      const timestamp = added ? sql`asset."createdAt"` : sql`asset."fileCreatedAt"`;
      const direction = sql.raw(options.order === AssetOrder.Asc ? 'asc' : 'desc');
      const window = sql`partition by ${bucketDate} order by ${day} ${direction}, ${timestamp} ${direction},
        asset."originalFileName" ${direction}, asset.id ${direction}`;
      const visible = this.timelineAssets(options, auth, bucketDate).where((eb) =>
        eb.exists(
          eb.selectFrom('asset_exif').select('asset_exif.assetId').whereRef('asset_exif.assetId', '=', 'asset.id'),
        ),
      );
      const monthText = sql<string>`(${bucketDate} at time zone 'UTC')::date::text`;
      const rank = async (months?: string[]) => {
        const selection = visible
          // FL-820: positions restart every month, so a lookup only needs to rank the located asset's month.
          // Inside the subquery `asset` is the inner row, so the bucket expression reads the located asset.
          .$if(!!pages.locateAssetId, (qb) =>
            qb.where(
              sql<boolean>`${bucketDate} = (select ${bucketDate} from asset where asset.id = ${pages.locateAssetId}::uuid)`,
            ),
          )
          .$if(!!months, (qb) => qb.where(sql<boolean>`${monthText} = any(${months}::text[])`))
          .select([
            'asset.id',
            'asset.updateId',
            sql<number>`row_number() over (${window})`.as('position'),
            sql<string | null>`lag(asset.id) over (${window})`.as('previousId'),
            sql<string | null>`lead(asset.id) over (${window})`.as('nextId'),
            sql<Date | null>`lag(${day}) over (${window})`.as('previousDay'),
            sql<Date>`${day}`.as('dayDate'),
            sql<number>`extract(day from ${day})::integer`.as('dayNumber'),
            sql<number>`count(*) over (partition by ${bucketDate}, ${day})`.as('dayCount'),
          ]);
        // Rank narrow IDs once; each summary lets the client jump directly to a bounded page. FL-820: aggregate
        // only each page's boundary rows and each day's first row, not every ranked row (a third of the time at 1M).
        // FL-1792: each month's fingerprint is taken from the same snapshot as its pages, so a month is never
        // kept under a fingerprint of another state (a lock added and removed between two statements).
        const { rows } = await sql<RankedPage>`
        with ranked as (${selection}),
        -- materialized: read once per page below, so inlined it would scan every ranked photo once per page
        fingerprints as materialized (
          select "timeBucket",
            count(*) || ':' || sum(hashtextextended(id::text, 0)) || ':' || max("updateId"::text) as fingerprint
          from ranked group by "timeBucket"
        ),
        numbered as (
          select *, ((position - 1) / ${pages.pageSize})::integer as page,
            (position - 1) % ${pages.pageSize} = 0 as "pageStart" from ranked
        )
        select ("timeBucket" at time zone 'UTC')::date::text as "timeBucket",
          count(*)::integer as count, page,
          (array_agg("previousId") filter (where "pageStart"))[1] as after,
          (array_agg(id) filter (where "pageStart"))[1] as "firstAssetId",
          (array_agg(id) filter (where position % ${pages.pageSize} = 0 or "nextId" is null))[1] as "lastAssetId",
          jsonb_agg(jsonb_build_object('day', "dayNumber", 'count', "dayCount"))
            filter (where "pageStart" or "previousDay" is distinct from "dayDate") as days
          ${pages.locateAssetId ? sql`` : sql`, (select f.fingerprint from fingerprints f where f."timeBucket" = numbered."timeBucket") as fingerprint`}
        from numbered
        ${
          pages.locateAssetId
            ? sql`where ("timeBucket", page) = (
          select "timeBucket", page from numbered where id = ${pages.locateAssetId}::uuid
        )`
            : sql``
        }
        group by "timeBucket", page
        order by "timeBucket" ${direction}, page asc
      `.execute(this.db);
        return rows;
      };
      if (pages.locateAssetId) return rank();
      const key = JSON.stringify([auth?.user.id, auth?.sharedLink?.id, options, pages.pageSize]);
      const storedKey =
        auth && !auth.sharedLink ? createHash('sha256').update(rank.toString()).update(key).digest('hex') : undefined;
      const inMemory = this.calendarPageCache.get(key);
      // FL-1817: nothing a timeline reads was written since this summary's snapshot, so it is still the answer
      // and the fingerprint (a scan of the visible library, about a second at 2,000,000 photos) is skipped.
      // `datesToCheck` compares dates with now(), which moves with no write, so that summary is always rechecked.
      const unchangedSince =
        inMemory && !options.datesToCheck && (await this.timelineUnchangedSince(this.calendarSnapshots.get(key)));
      if (unchangedSince) {
        if (this.calendarPageCache.get(key) === inMemory) {
          this.calendarSnapshots.set(key, unchangedSince);
          this.calendarPageCache.delete(key);
          this.calendarPageCache.set(key, inMemory);
        }
        if (storedKey) {
          await this.touchTimelineSummary(storedKey, false).catch(() => {});
        }
        return inMemory
          .values()
          .flatMap(({ pages }) => pages)
          .toArray();
      }
      const fingerprintQuery = sql<{ timeBucket: string; fingerprint: string }>`
        select ("timeBucket" at time zone 'UTC')::date::text as "timeBucket",
          count(*) || ':' || sum(hashtextextended(id::text, 0)) || ':' || max("updateId"::text) as fingerprint
        from (${visible.select(['asset.id', 'asset.updateId'])}) visible
        group by "timeBucket"
        order by "timeBucket" ${direction}
      `;
      // Taken before anything is read, so any write the reads below might miss is after it and shows as a change.
      const snapshot = await this.timelineSnapshot(fingerprintQuery);
      // FL-1592: ranking every photo took ~5 s of database time at 2,000,000 photos. A per-month fingerprint
      // (photo count, ID set and newest change) costs about a plain month count, so only months whose
      // fingerprint changed are ranked again. Any change to a listed photo, or to which photos the request may
      // see, changes its month's fingerprint: every asset update stamps a new "updateId".
      const { rows: months } = await fingerprintQuery.execute(this.db);
      // FL-1792: after a server start the months come from the stored summary, so only those whose
      // fingerprint moved while the server was down are ranked, not the whole library.
      // Keyed by the ranking code too, so a release that ranks differently never reads another's months. A
      // shared link's views are not stored: they would crowd out the owner's own timelines.
      const cached = inMemory ?? (storedKey ? await this.readTimelineSummary(storedKey) : undefined);
      const stale = months.filter(
        ({ timeBucket, fingerprint }) => cached?.get(timeBucket)?.fingerprint !== fingerprint,
      );
      const ranked = stale.length > 0 ? await rank(stale.map(({ timeBucket }) => timeBucket)) : [];
      const fresh = Map.groupBy(ranked, (page) => page.timeBucket);
      const staleMonths = new Set(stale.map(({ timeBucket }) => timeBucket));
      const next: CalendarMonths = new Map(
        months.map(({ timeBucket }) => {
          if (!staleMonths.has(timeBucket)) {
            return [timeBucket, cached!.get(timeBucket)!];
          }
          // A month the rank no longer found changed in between: shown empty and ranked again next time.
          const rows = fresh.get(timeBucket) ?? [];
          const pages = rows.map(({ fingerprint: _, ...page }) => page);
          return [timeBucket, { fingerprint: rows[0]?.fingerprint ?? '', pages }];
        }),
      );
      // ponytail: a small per-process LRU of whole summaries; enough for each user's few open timelines.
      this.calendarPageCache.delete(key);
      this.calendarPageCache.set(key, next);
      if (snapshot) {
        this.calendarSnapshots.set(key, snapshot);
      } else {
        this.calendarSnapshots.delete(key);
      }
      for (const old of this.calendarPageCache.keys()) {
        if (this.calendarPageCache.size <= CALENDAR_PAGE_CACHE_SIZE) break;
        this.calendarPageCache.delete(old);
        this.calendarSnapshots.delete(old);
      }
      if (storedKey && auth && (stale.length > 0 || cached?.keys().some((timeBucket) => !next.has(timeBucket)))) {
        const ranked = new Map(stale.map(({ timeBucket }) => [timeBucket, next.get(timeBucket)!]));
        // A summary that could not be stored is only ranked again after the next start; the request never fails.
        await this.storeTimelineSummary(storedKey, auth.user.id, ranked, next.keys().toArray()).catch(() => {});
        this.recordTimelineSummaryTouch(storedKey, Date.now());
      } else if (storedKey) {
        await this.touchTimelineSummary(storedKey, !inMemory).catch(() => {});
      }
      return next
        .values()
        .flatMap(({ pages }) => pages)
        .toArray();
    }
    return this.db
      .with('asset', () => this.timelineAssets(options, auth, this.timelineBucketDate(options)))
      .selectFrom('asset')
      .select(sql<string>`("timeBucket" AT TIME ZONE 'UTC')::date::text`.as('timeBucket'))
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .groupBy('timeBucket')
      .orderBy('timeBucket', options.order ?? 'desc')
      .execute() as any as Promise<TimeBucketItem[]>;
  }
  /**
   * FL-1817: the current snapshot when every table `query` reads is one `timeline_change` watches, else
   * undefined (that summary is then never reused unread). Read from the plan once per compiled SQL shape
   * (bounded LRU), so continuous imports/ML do not re-run `EXPLAIN (FORMAT JSON)` on every bucket miss,
   * while any filter or rule that starts reading a new table produces a distinct SQL shape and is re-checked.
   */
  private async timelineSnapshot(query: RawBuilder<unknown>) {
    try {
      const planKey = createHash('sha256').update(query.compile(this.db).sql).digest('hex');
      const cachedAllWatched = this.timelinePlanWatchedCache.get(planKey);
      if (cachedAllWatched !== undefined) {
        this.timelinePlanWatchedCache.delete(planKey);
        this.timelinePlanWatchedCache.set(planKey, cachedAllWatched);
        return cachedAllWatched ? await this.currentSnapshot() : undefined;
      }
      this.timelineWatchedTables ??= sql<{ relname: string }>`
        select distinct c.relname from pg_trigger t
        join pg_class c on c.oid = t.tgrelid
        join pg_proc p on p.oid = t.tgfoid
        where p.proname = 'timeline_change_log' and not t.tgisinternal and t.tgenabled <> 'D'
      `
        .execute(this.db)
        // FL-1022: writes to video_face note themselves (`noteTimelineChange`)
        .then(({ rows }) => new Set([...rows.map(({ relname }) => relname), 'video_face']));
      const watched = await this.timelineWatchedTables;
      const { rows } = await sql<{ 'QUERY PLAN': unknown }>`explain (format json) ${query}`.execute(this.db);
      const read = new Set<string>();
      const walk = (node: unknown): void => {
        if (Array.isArray(node)) {
          for (const child of node) walk(child);
        } else if (node && typeof node === 'object') {
          for (const [field, value] of Object.entries(node)) {
            if (field === 'Relation Name' && typeof value === 'string') read.add(value);
            walk(value);
          }
        }
      };
      walk(rows.map((row) => row['QUERY PLAN']));
      const allWatched = read.size > 0 && !read.values().some((table) => !watched.has(table));
      this.timelinePlanWatchedCache.delete(planKey);
      this.timelinePlanWatchedCache.set(planKey, allWatched);
      for (const old of this.timelinePlanWatchedCache.keys()) {
        if (this.timelinePlanWatchedCache.size <= TIMELINE_PLAN_CACHE_SIZE) break;
        this.timelinePlanWatchedCache.delete(old);
      }
      if (!allWatched) {
        return;
      }
      return await this.currentSnapshot();
    } catch {
      // ponytail: no snapshot only means the next request reads the fingerprint again, as before FL-1817
      this.timelineWatchedTables = undefined;
      return;
    }
  }

  private async currentSnapshot() {
    const takenAt = Date.now();
    const { rows } = await sql<{ snapshot: string }>`select pg_current_snapshot()::text as snapshot`.execute(this.db);
    const snapshot = rows[0]?.snapshot;
    return snapshot ? { snapshot, takenAt } : undefined;
  }

  /**
   * FL-1817: a newer snapshot when no transaction that wrote a table a timeline reads has committed since `known`
   * (rows visible now that it could not see), else undefined. A transaction that was still running at `known` and
   * committed later is not visible in it, so it counts as a change.
   */
  private async timelineUnchangedSince(known?: { snapshot: string; takenAt: number }) {
    if (!known || Date.now() - known.takenAt > TIMELINE_SNAPSHOT_TRUST_MS) {
      return;
    }
    const takenAt = Date.now();
    try {
      const { rows } = await sql<{ snapshot: string; changed: boolean }>`
        select pg_current_snapshot()::text as snapshot, exists (
          select 1 from timeline_change
          where xid >= pg_snapshot_xmin(${known.snapshot}::pg_snapshot)::text::bigint
            and not pg_visible_in_snapshot(xid::text::xid8, ${known.snapshot}::pg_snapshot)
        ) as changed
      `.execute(this.db);
      // a check that outlived the trust period may have run after a prune removed rows it needed
      if (rows[0].changed || Date.now() - known.takenAt > TIMELINE_SNAPSHOT_TRUST_MS) {
        return;
      }
      return { snapshot: rows[0].snapshot, takenAt };
    } catch {
      return;
    }
  }

  /**
   * FL-1817: removes `timeline_change` rows no trusted snapshot can still need: those below the oldest running
   * transaction of a snapshot taken at least twice the trust period ago. Every snapshot still trusted, in any
   * process, was taken later, so it already sees each removed row's transaction as finished.
   */
  async pruneTimelineChanges() {
    const floor = this.timelinePruneFloor;
    if (floor && Date.now() - floor.takenAt < 2 * TIMELINE_SNAPSHOT_TRUST_MS) {
      return;
    }
    if (floor) {
      await sql`
        delete from timeline_change where xid < pg_snapshot_xmin(${floor.snapshot}::pg_snapshot)::text::bigint
      `.execute(this.db);
    }
    this.timelinePruneFloor = await this.currentSnapshot();
  }

  /** FL-1792: the months of a stored timeline summary, each with the fingerprint it was ranked at. */
  @GenerateSql({ params: [DummyValue.STRING] })
  private async readTimelineSummary(key: string): Promise<CalendarMonths | undefined> {
    const rows = await this.db
      .selectFrom('timeline_summary')
      .select(['timeBucket', 'fingerprint', 'pages'])
      .where('key', '=', key)
      .execute();
    return rows.length > 0
      ? new Map(
          rows.map(({ timeBucket, fingerprint, pages }) => [
            timeBucket,
            { fingerprint, pages: pages as TimeBucketItem[] },
          ]),
        )
      : undefined;
  }
  private recordTimelineSummaryTouch(key: string, now: number) {
    if (this.timelineSummaryTouchedAt.size >= 2000 && !this.timelineSummaryTouchedAt.has(key)) {
      const oldest = this.timelineSummaryTouchedAt.keys().next().value;
      if (oldest !== undefined) {
        this.timelineSummaryTouchedAt.delete(oldest);
      }
    }
    this.timelineSummaryTouchedAt.delete(key);
    this.timelineSummaryTouchedAt.set(key, now);
  }

  /**
   * FL-1792: marks a stored summary used, so the per-person cap drops the ones nobody reads. Served from
   * memory it does so at most hourly; read back after a start it always does.
   */
  private async touchTimelineSummary(key: string, readFromStore: boolean) {
    const now = Date.now();
    if (!readFromStore && now - (this.timelineSummaryTouchedAt.get(key) ?? 0) < TIMELINE_SUMMARY_TOUCH_MS) {
      return;
    }
    this.recordTimelineSummaryTouch(key, now);
    await this.db
      .updateTable('timeline_summary')
      .set({ usedAt: new Date(now) })
      .where('key', '=', key)
      .execute();
  }
  /**
   * FL-1792: stores the months just ranked, forgets the months the summary no longer has, and keeps
   * only this person's most recently used summaries.
   */
  private async storeTimelineSummary(key: string, userId: string, ranked: CalendarMonths, timeBuckets: string[]) {
    const usedAt = new Date();
    if (ranked.size > 0) {
      await this.db
        .insertInto('timeline_summary')
        .values(
          [...ranked].map(([timeBucket, { fingerprint, pages }]) => ({
            key,
            timeBucket,
            userId,
            fingerprint,
            pages: sql<unknown>`${JSON.stringify(pages)}::text::jsonb`,
            usedAt,
          })),
        )
        .onConflict((oc) =>
          oc.columns(['key', 'timeBucket']).doUpdateSet((eb) => ({
            fingerprint: eb.ref('excluded.fingerprint'),
            pages: eb.ref('excluded.pages'),
            usedAt: eb.ref('excluded.usedAt'),
          })),
        )
        .execute();
    }
    await this.db
      .deleteFrom('timeline_summary')
      .where('key', '=', key)
      .where(sql<boolean>`"timeBucket" <> all(${timeBuckets}::text[])`)
      .execute();
    // every month of the summary counts as used now, so the cap below never drops it for its old months
    await this.db.updateTable('timeline_summary').set({ usedAt }).where('key', '=', key).execute();
    await sql`
      delete from timeline_summary where "userId" = ${userId}::uuid and key not in (
        select key from timeline_summary where "userId" = ${userId}::uuid
        group by key order by max("usedAt") desc limit ${TIMELINE_SUMMARY_STORED_PER_USER}
      )
    `.execute(this.db);
  }
  /**
   * FL-33: one curated card per year or month of a timeline request. Each card carries its count,
   * its key photo (highest Best Photos score, then highest star rating, then the most recent
   * capture, then id), up to `highlightCount` more highlights in capture order, and its three
   * busiest places (city, else state, else country). The set of assets is exactly the one the
   * matching `getTimeBuckets` request counts; places are omitted when `withPlaces` is false.
   */
  @GenerateSql({
    params: [{}, { user: { id: DummyValue.UUID } }, { grouping: 'month', highlightCount: 4, withPlaces: true }],
  })
  async getTimelineHighlights(
    options: TimeBucketOptions,
    auth: AuthDto | undefined,
    { grouping, highlightCount, withPlaces }: TimelineHighlightOptions,
  ): Promise<TimelineHighlightItem[]> {
    const cloneHighlights = (items: TimelineHighlightItem[]): TimelineHighlightItem[] =>
      items.map((item) => ({
        ...item,
        highlightAssetIds: [...item.highlightAssetIds],
        places: [...item.places],
      }));
    // Skip caching when the query depends on `now()` (`datesToCheck`) or reads unwatched tables
    // (`asset_metadata` via NSFW/hidden-content/image-enrichment filters, or `asset_origin` via `withPartners: false`)
    // so newly-flagged NSFW or hidden items are never served from a cached highlight entry.
    const cacheable =
      !options.datesToCheck &&
      !options.excludeNsfw &&
      !options.hiddenContent &&
      !options.imageEnrichment &&
      options.withPartners !== false &&
      !auth?.hideNsfwAssets;
    const cacheKey = !cacheable
      ? undefined
      : JSON.stringify([
          auth?.user.id ?? null,
          auth?.sharedLink?.id ?? null,
          !!auth?.session?.hasElevatedPermission,
          !!auth?.hideNsfwAssets,
          options,
          { grouping, highlightCount, withPlaces },
        ]);
    if (cacheKey) {
      const cached = this.timelineHighlightsCache.get(cacheKey);
      if (cached && Date.now() - cached.cachedAt < TIMELINE_HIGHLIGHTS_TTL_MS) {
        const unchangedSince = await this.timelineUnchangedSince(cached.snapshot);
        if (unchangedSince) {
          if (this.timelineHighlightsCache.get(cacheKey) === cached) {
            cached.snapshot = unchangedSince;
            this.timelineHighlightsCache.delete(cacheKey);
            this.timelineHighlightsCache.set(cacheKey, cached);
          }
          return cloneHighlights(cached.items);
        }
      }
    }
    const scoreTable = sql.table('public.asset_best_photo_score');
    const order = options.order === AssetOrder.Asc ? sql`asc` : sql`desc`;
    const size = grouping === 'year' ? 'YEAR' : 'MONTH';
    // the same date the cards are grouped by breaks ties and orders the highlights
    const sortDate =
      options.dateType === TimeBucketDateType.Added || options.orderBy === AssetOrderBy.CreatedAt
        ? sql<Date>`asset."createdAt"`
        : sql<Date>`asset."localDateTime"`;
    const place = sql`coalesce(nullif(trim(e.city), ''), nullif(trim(e.state), ''), nullif(trim(e.country), ''))`;
    const highlightsQuery = sql<{
      timeBucket: string;
      count: string;
      keyAssetId: string | null;
      highlightAssetIds: string[] | null;
      places: string[] | null;
    }>`
      with asset as (
        ${this.timelineAssets(options, auth, this.timelineBucketDate(options, size)).select([
          'asset.id',
          'asset.ownerId',
          sortDate.as('sortDate'),
        ])}
      ),
      ranked as (
        select
          a.id,
          a."timeBucket",
          a."sortDate",
          row_number() over (
            partition by a."timeBucket"
            order by
              s.score desc nulls last,
              nullif(greatest(e.rating, 0), 0) desc nulls last,
              a."sortDate" desc,
              a.id asc
          ) as rank
        from asset a
        left join asset_exif e on e."assetId" = a.id
        left join ${scoreTable} s on s."assetId" = a.id
      ),
      places as materialized (
        select
          a."timeBucket",
          ${place} as place,
          row_number() over (partition by a."timeBucket" order by count(*) desc, ${place} asc) as rank
        from asset a
        inner join asset_exif e on e."assetId" = a.id
        where ${withPlaces ? sql`true` : sql`false`} and ${place} is not null
        group by a."timeBucket", ${place}
      )
      select
        (r."timeBucket" at time zone 'UTC')::date::text as "timeBucket",
        count(*) as count,
        (array_agg(r.id::text) filter (where r.rank = 1))[1] as "keyAssetId",
        array_agg(r.id::text order by r."sortDate" ${order}, r.id) filter (
          where r.rank > 1 and r.rank <= ${1 + highlightCount}
        ) as "highlightAssetIds",
        (
          select array_agg(p.place order by p.rank)
          from places p
          where p."timeBucket" = r."timeBucket" and p.rank <= ${TIMELINE_HIGHLIGHT_PLACES}
        ) as places
      from ranked r
      group by r."timeBucket"
      order by r."timeBucket" ${order}
    `;
    const snapshot = cacheKey
      ? await this.currentSnapshot().catch(() => {
          return;
        })
      : undefined;
    const { rows } = await highlightsQuery.execute(this.db);
    const items = rows.map((row) => ({
      timeBucket: row.timeBucket,
      count: Number(row.count),
      keyAssetId: row.keyAssetId,
      highlightAssetIds: row.highlightAssetIds ?? [],
      places: row.places ?? [],
    }));
    if (cacheKey && snapshot) {
      this.timelineHighlightsCache.delete(cacheKey);
      this.timelineHighlightsCache.set(cacheKey, { items, snapshot, cachedAt: Date.now() });
      for (const old of this.timelineHighlightsCache.keys()) {
        if (this.timelineHighlightsCache.size <= TIMELINE_HIGHLIGHTS_CACHE_SIZE) break;
        this.timelineHighlightsCache.delete(old);
      }
    }
    return cloneHighlights(items);
  }
  @GenerateSql(
    { params: [DummyValue.TIME_BUCKET, { withStacked: true }, { user: { id: DummyValue.UUID } }] },
    {
      name: 'search filter',
      params: [
        DummyValue.TIME_BUCKET,
        { withStacked: true, ...timelineFilterExample },
        { user: { id: DummyValue.UUID } },
      ],
    },
  )
  getTimeBucket(timeBucket: string, options: TimeBucketOptions, auth: AuthDto, calendarPage?: TimelineCalendarPage) {
    const anchorId = calendarPage?.after ?? calendarPage?.before;
    if (!anchorId) {
      return this.timelineAssetColumns(options, auth, { timeBucket, calendarPage });
    }
    // Resolve opaque IDs and read the page in one snapshot; no withheld EXIF enters a public cursor.
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute(async (tx) => {
        const repository = new AssetRepository(tx);
        const added = options.dateType === TimeBucketDateType.Added || options.orderBy === AssetOrderBy.CreatedAt;
        const day = added
          ? sql`(asset."createdAt" AT TIME ZONE 'UTC')::date`
          : sql`(asset."localDateTime" AT TIME ZONE 'UTC')::date`;
        const timestamp = added ? sql`asset."createdAt"` : sql`asset."fileCreatedAt"`;
        const bucketDate = this.timelineBucketDate(options);
        const cursor = await repository
          .timelineAssets(options, auth, bucketDate)
          .where('asset.id', '=', asUuid(anchorId))
          .where(bucketDate, '=', sql<Date>`${timeBucket.replace(/^[+-]/, '')}::timestamptz`)
          .where((eb) =>
            eb.exists(
              eb.selectFrom('asset_exif').select('asset_exif.assetId').whereRef('asset_exif.assetId', '=', 'asset.id'),
            ),
          )
          .select([
            sql<string>`${day}::text`.as('day'),
            sql<string>`${timestamp}::text`.as('timestamp'),
            'asset.originalFileName as name',
            'asset.id',
          ])
          .executeTakeFirst();
        if (!cursor) {
          throw new ConflictException('Calendar page changed; refresh the timeline');
        }
        return repository.timelineAssetColumns(options, auth, {
          timeBucket,
          calendarPage: { ...calendarPage!, cursor },
        });
      });
  }
  /**
   * FL-30 (S-15): one page of the timeline's assets in a flat order — by file name or by rating —
   * for the Browse and Work layouts. It is the time bucket's own query without the bucket filter,
   * so everything that decides what a bucket may show (Locked and the elevated session, hidden content,
   * suppressed-only, lock reasons, stacks, a shared link that hides EXIF) decides this page identically,
   * and the response has the bucket's columnar shape.
   */
  @GenerateSql({
    params: [{ withStacked: true }, { user: { id: DummyValue.UUID } }, { sort: 'filename', skip: 0, take: 100 }],
  })
  getTimelineOrdered(options: TimeBucketOptions, auth: AuthDto, page: TimelineOrderedPage) {
    return this.timelineAssetColumns(options, auth, { page });
  }
  private timelineAssetColumns(
    options: TimeBucketOptions,
    auth: AuthDto,
    target:
      | {
          timeBucket: string;
          calendarPage?: TimelineCalendarPage & { cursor?: TimelineCalendarCursor };
          page?: undefined;
        }
      | {
          timeBucket?: undefined;
          calendarPage?: undefined;
          page: TimelineOrderedPage;
        },
  ) {
    const { timeBucket, page, calendarPage } = target;
    const sortKeys: Record<TimelineOrderedSort, RawBuilder<unknown>> = {
      filename: sql`asset."originalFileName" collate "und-x-icu"`,
      rating: sql`coalesce(asset_exif.rating, 0)`,
      // LIB-P3: never null, so the keyset seek holds; scores are 0 to 1, so -1 puts the unscored last
      quality: sql`coalesce(best_photo_score.score, -1)`,
      custom: customOrderKey,
    };
    const sortKey = sortKeys[page?.sort ?? 'rating'];
    const keyAscending = page?.sort === 'filename' || page?.sort === 'custom';
    const reverse = !!page?.reverse;
    const order = options.order ?? 'desc';
    const calendarOrder = calendarPage?.before ? (order === 'asc' ? 'desc' : 'asc') : order;
    const withPlaces = !auth.sharedLink || auth.sharedLink.showExif;
    const useAddedDate = options.dateType === TimeBucketDateType.Added || options.orderBy === AssetOrderBy.CreatedAt;
    const timeBucketDate = useAddedDate
      ? sql`date_trunc(${sql.lit('MONTH')}, asset."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`
      : truncatedDate();
    const timelineDate = useAddedDate
      ? sql`asset."createdAt" at time zone 'utc'`
      : sql`asset."fileCreatedAt" at time zone 'utc'`;
    const localOffsetHours = useAddedDate
      ? sql`0::real`
      : sql`extract(epoch from (asset."localDateTime" AT TIME ZONE 'UTC' - asset."fileCreatedAt" at time zone 'UTC'))::real / 3600`;
    const orderDate = useAddedDate
      ? sql`(asset."createdAt" AT TIME ZONE 'UTC')::date`
      : sql`(asset."localDateTime" AT TIME ZONE 'UTC')::date`;
    const orderTimestamp = useAddedDate ? sql`asset."createdAt"` : sql`asset."fileCreatedAt"`;
    const hiddenContent = getHiddenContentFilter(options);
    const livePhotoVideoId = hiddenContent
      ? sql`case when ${hiddenContentAssetIdExists(sql.ref('asset.livePhotoVideoId'), hiddenContent)} then null else asset."livePhotoVideoId" end`.as(
          'livePhotoVideoId',
        )
      : 'asset.livePhotoVideoId';
    const query = this.db
      .with('selection', (qb) =>
        qb
          .selectFrom('asset')
          .$if(!!options.libraryScope || !!options.filter?.libraryScope || !options.albumId, (qb) =>
            qb.where(
              libraryScopePredicate(options.libraryScope ?? options.filter?.libraryScope ?? LibraryScope.Personal),
            ),
          )
          .innerJoin('asset_exif', 'asset.id', 'asset_exif.assetId')
          // LIB-P3: the viewer's own score only (one row per asset), so the order never ranks by another's
          .$if(page?.sort === 'quality', (qb) =>
            qb.leftJoin('asset_best_photo_score as best_photo_score', (join) =>
              join
                .onRef('best_photo_score.assetId', '=', 'asset.id')
                .on('best_photo_score.ownerId', '=', asUuid(auth.user.id)),
            ),
          )
          .$if(page?.sort === 'custom', (qb) => joinCustomOrder(qb, options.albumId))
          .select((eb) => [
            'asset.duration',
            'asset.id',
            effectiveVisibility('asset').as('visibility'),
            // the viewer's own mark; a shared link's visitor never sees its owner's favorites
            (auth.sharedLink ? sql<boolean>`false` : favoriteFor(auth.user.id)).as('isFavorite'),
            sql`asset.type = 'IMAGE'`.as('isImage'),
            sql`asset."deletedAt" is not null`.as('isTrashed'),
            // FL-33 (T-17): the tile's Offline badge (AssetTile.jsx `asset.isOffline`).
            'asset.isOffline',
            'asset.dateAccuracy',
            'asset.dateDetail',
            livePhotoVideoId,
            localOffsetHours.as('localOffsetHours'),
            'asset.ownerId',
            'asset.status',
            timelineDate.as('fileCreatedAt'),
            sql`asset."createdAt" at time zone 'utc'`.as('createdAt'),
            eb.fn('encode', ['asset.thumbhash', sql.lit('base64')]).as('thumbhash'),
            'asset_exif.projectionType',
            eb.fn
              .coalesce(
                eb
                  .case()
                  .when(sql`asset."height" = 0 or asset."width" = 0`)
                  .then(eb.lit(1))
                  .else(sql`round(asset."width"::numeric / asset."height"::numeric, 3)`)
                  .end(),
                eb.lit(1),
              )
              .as('ratio'),
          ])
          .$if(!!calendarPage, (qb) =>
            qb.select([
              orderDate.as('calendarDay'),
              orderTimestamp.as('calendarTimestamp'),
              'asset.originalFileName as calendarName',
            ]),
          )
          .$if(!!page, (qb) =>
            qb.select([
              sortKey.as('sortKey'),
              sql`asset."fileCreatedAt"`.as('sortDate'),
              sql<string>`json_build_array(${sortKey}, asset."fileCreatedAt", asset.id)::text`.as('cursor'),
            ]),
          )
          .$if(options.visibility === AssetVisibility.Locked || !!options.revealLockedOwnerId, (qb) =>
            qb.select(lockReasonOf('asset').as('lockReason')),
          )
          // FL-33: Work shows each tile's file name on request; hidden with the rest of the metadata
          .$if(withPlaces, (qb) => qb.select(['asset_exif.rating', 'asset.originalFileName']))
          // S-15: the list view's dimensions and size column; hidden with the rest of the metadata
          .$if(withPlaces, (qb) => qb.select(['asset.width', 'asset.height', 'asset_exif.fileSizeInByte']))
          .$if(!!calendarPage?.membershipAlbumId, (qb) =>
            qb.select((eb) =>
              eb
                .exists(
                  eb
                    .selectFrom('album_asset')
                    .select('album_asset.assetId')
                    .whereRef('album_asset.assetId', '=', 'asset.id')
                    .where('album_asset.albumId', '=', asUuid(calendarPage!.membershipAlbumId!)),
                )
                .as('inAlbum'),
            ),
          )
          .$if(withPlaces, (qb) => qb.select(['asset_exif.city', 'asset_exif.country']))
          // FL-804: AI Content Credentials marker for library tiles; hidden on shared links that hide metadata
          .$if(withPlaces, (qb) =>
            qb.select(
              sql<string | null>`(
                SELECT CASE
                  WHEN acc."isAiGenerated" AND acc."validationOk" THEN 'generated'
                  WHEN acc."isAiGenerated" THEN 'generated-unconfirmed'
                  WHEN acc."isAiEdited" AND acc."validationOk" THEN 'edited'
                  WHEN acc."isAiEdited" THEN 'edited-unconfirmed'
                  ELSE NULL
                END
                FROM asset_content_credential acc
                WHERE acc."assetId" = asset.id
              )`.as('aiContent'),
            ),
          )
          .$if(!!options.withCoordinates, (qb) => qb.select(['asset_exif.latitude', 'asset_exif.longitude']))
          .where('asset.deletedAt', options.isTrashed ? 'is not' : 'is', null)
          .$if(options.visibility === undefined, (qb) =>
            // an album shows the viewer's own Locked members; any other view (Favorites) shows the owner's
            // revealed locks in an unlocked session, as the Timeline and Archive do (FL-195)
            options.lockedOwnerId
              ? withAlbumVisibility(qb, options.lockedOwnerId)
              : withDefaultVisibility(qb, options.revealLockedOwnerId),
          )
          .$if(!!options.visibility, (qb) => qb.where(timelineVisibility(options)))
          .$if(options.visibility === AssetVisibility.Locked && !!options.lockReasons, (qb) =>
            qb.where(lockedForReason(options.lockReasons!, 'asset')),
          )
          // hidden assets include live-photo motion parts; those of Locked stills stay private (FL-34)
          .$if(options.visibility === AssetVisibility.Hidden, (qb) =>
            qb.where((eb) => eb.not(isMotionOfLockedStill(eb))),
          )
          .$call((qb) => withHiddenContentFilter(qb, options))
          // FL-425: the Filters panel's search filter, as search matches it
          .$if(!!options.filter, (qb) =>
            qb.where((eb) => searchFilterPredicate(eb, options.filter!, auth.user.id, options.revealLockedOwnerId)),
          )
          .$if(!!options.imageEnrichment, (qb) => withImageEnrichmentFilter(qb, options.imageEnrichment!))
          .$if(!!options.bbox, (qb) => {
            const bbox = options.bbox!;
            const circle = getBoundingCircle(bbox);
            const withBoundingCircle = qb.where(
              sql`earth_box(ll_to_earth_public(${circle.centerLatitude}, ${circle.centerLongitude}), ${circle.radius})`,
              '@>',
              sql`ll_to_earth_public(asset_exif.latitude, asset_exif.longitude)`,
            );
            return withBoundingBox(withBoundingCircle, bbox);
          })
          .$if(timeBucket !== undefined, (qb) => qb.where(timeBucketDate, '=', timeBucket!.replace(/^[+-]/, '')))
          .$if(!!options.albumId && !options.subAlbumsOf, (qb) =>
            qb.where((eb) =>
              eb.exists(
                eb
                  .selectFrom('album_asset')
                  .whereRef('album_asset.assetId', '=', 'asset.id')
                  .where('album_asset.albumId', '=', asUuid(options.albumId!)),
              ),
            ),
          )
          .$if(!!options.albumId && !!options.subAlbumsOf, (qb) =>
            qb.where(assetInAlbums(sharedAlbumIds(asUuid(options.albumId!), asUuid(options.subAlbumsOf!)))),
          )
          .$if(!!options.albumId && !!options.albumView, (qb) =>
            qb.where(albumFolderPredicate(options.albumView!, options)),
          )
          // FL-1838: with "show it once", how many versions stand behind each photo
          .$if(!!options.albumId && !!options.albumView?.oneVersion && options.albumView.only === undefined, (qb) =>
            qb.select(albumVersionCount(options.albumView!, options).as('versionCount')),
          )
          .$if(!!options.personId, (qb) => hasPeople(qb, [options.personId!]))
          .$if(!!options.petId, (qb) => hasPets(qb, [options.petId!], auth.user.id))
          .$if(!!options.userIds, (qb) =>
            qb.where((eb) => {
              const isOwner = eb(
                'asset.ownerId',
                '=',
                options.userIds!.length === 1 ? asUuid(options.userIds![0]) : anyUuid(options.userIds!),
              );
              // as getTimeBuckets: the people's shared-album media widens the owner scope, never a Locked request
              if (widensToSharedAlbums(options)) {
                return eb.or([isOwner, inSharedAlbum(eb, auth.user.id)]);
              }
              // FL-786: as getTimeBuckets, Favourites also lists the viewer's hearts on items shared with them
              return !auth.sharedLink &&
                options.isFavorite === true &&
                options.withSharedFavorites !== false &&
                !options.isTrashed
                ? eb.or([isOwner, eb.and([favoriteFor(auth.user.id), inSharedAlbum(eb, auth.user.id)])])
                : isOwner;
            }),
          )
          .$if(options.isFavorite !== undefined, (qb) => qb.where(isFavoriteFilter(auth, options.isFavorite!)))
          .$if(!!options.withStacked, (qb) =>
            qb
              // `stackId is null` first: PostgreSQL's estimate for the anti-join alone ignores its nulls and
              // expects one photo left, which plans a nested loop over the whole library.
              .where((eb) =>
                eb.or([
                  eb('asset.stackId', 'is', null),
                  eb.not(
                    eb.exists(
                      eb
                        .selectFrom('stack')
                        .whereRef('stack.id', '=', 'asset.stackId')
                        .whereRef('stack.primaryAssetId', '!=', 'asset.id'),
                    ),
                  ),
                ]),
              )
              .leftJoinLateral(
                (eb) =>
                  eb
                    .selectFrom('asset as stacked')
                    .select(sql`array[stacked."stackId"::text, count('stacked')::text]`.as('stack'))
                    .whereRef('stacked.stackId', '=', 'asset.stackId')
                    .where('stacked.deletedAt', 'is', null)
                    .where('stacked.visibility', '=', AssetVisibility.Timeline)
                    // stacks lock as a whole (FL-34); a member whose lock differs is never counted
                    .where(sql<boolean>`${isLocked('stacked')} = ${isLocked('asset')}`)
                    .$call((qb) => withHiddenContentFilter(qb, options, 'stacked'))
                    .groupBy('stacked.stackId')
                    .as('stacked_assets'),
                (join) => join.onTrue(),
              )
              .select('stack'),
          )
          .$if(!!options.assetType, (qb) => qb.where('asset.type', '=', options.assetType!))
          .$if(options.isDuplicate !== undefined, (qb) =>
            qb.where('asset.duplicateId', options.isDuplicate ? 'is not' : 'is', null),
          )
          .$if(!!options.isTrashed, (qb) => qb.where('asset.status', '!=', AssetStatus.Deleted))
          .$if(!!options.tagId, (qb) => withTagId(qb, options.tagId!, options.withChildTags))
          .$if(!!options.bestPhotos, (qb) => qb.where((eb) => isBestPhotoOf(eb, options.bestPhotos!)))
          .$if(options.withPartners === false, (qb) => qb.where((eb) => eb.not(isHiddenPartnerCopy)))
          .$if(!!options.datesToCheck, (qb) => qb.where(datesToCheckPredicate(options.datesToCheck!)))
          .$if(!page, (qb) =>
            qb
              .orderBy(orderDate, calendarOrder)
              .orderBy(orderTimestamp, calendarOrder)
              .orderBy('asset.originalFileName', calendarOrder),
          )
          .$if(!!calendarPage?.cursor, (qb) => {
            const cursor = calendarPage!.cursor!;
            const operator = calendarOrder === 'asc' ? sql`>` : sql`<`;
            return qb.where(sql<boolean>`(${orderDate}, ${orderTimestamp}, asset."originalFileName", asset.id)
              ${operator} (${cursor.day}::date, ${cursor.timestamp}::timestamptz, ${cursor.name}, ${cursor.id}::uuid)`);
          })
          .$if(!!calendarPage, (qb) => qb.orderBy('asset.id', calendarOrder).limit(calendarPage!.take))
          // Seek on the same tuple as ORDER BY. Preserve the database timestamp's microseconds
          // in the cursor rather than round-tripping the display date through JavaScript Date.
          .$if(!!page?.cursor, (qb) => {
            const { key, date, id } = page!.cursor!;
            const cursorDate = sql<Date>`${date}::timestamptz`;
            const keyOp = keyAscending === reverse ? '<' : '>';
            const dateOp = reverse ? '>' : '<';
            const idOp = reverse ? '<' : '>';
            return qb
              .where(sortKey, keyAscending === reverse ? '<=' : '>=', key)
              .where((eb) =>
                eb.or([
                  eb(sortKey, keyOp, key),
                  eb.and([eb(sortKey, '=', key), eb('asset.fileCreatedAt', dateOp, cursorDate)]),
                  eb.and([eb(sortKey, '=', key), eb('asset.fileCreatedAt', '=', cursorDate), eb('asset.id', idOp, id)]),
                ]),
              );
          })
          .$if(!!page, (qb) =>
            qb
              .orderBy(sortKey, keyAscending === reverse ? 'desc' : 'asc')
              .orderBy('asset.fileCreatedAt', reverse ? 'asc' : 'desc')
              .orderBy('asset.id', reverse ? 'desc' : 'asc')
              .offset(page!.cursor ? 0 : page!.skip)
              .limit(page!.take),
          ),
      )
      .with('cte', (qb) =>
        qb
          .selectFrom('selection')
          .selectAll()
          .$if(!!calendarPage?.before, (qb) =>
            qb
              .orderBy('calendarDay', order)
              .orderBy('calendarTimestamp', order)
              .orderBy('calendarName', order)
              .orderBy('id', order),
          )
          // A backward seek selects in reverse, but every response has the canonical display order.
          .$if(reverse, (qb) =>
            qb
              .orderBy(
                sql`"sortKey" ${page?.sort === 'filename' ? sql`collate "und-x-icu"` : sql``}`,
                keyAscending ? 'asc' : 'desc',
              )
              .orderBy('sortDate', 'desc')
              .orderBy('id', 'asc'),
          ),
      )
      .with('agg', (qb) =>
        qb
          .selectFrom('cte')
          .select((eb) => [
            eb.fn.coalesce(eb.fn('array_agg', ['duration']), sql.lit('{}')).as('duration'),
            eb.fn.coalesce(eb.fn('array_agg', ['id']), sql.lit('{}')).as('id'),
            eb.fn.coalesce(eb.fn('array_agg', ['visibility']), sql.lit('{}')).as('visibility'),
            eb.fn.coalesce(eb.fn('array_agg', ['isFavorite']), sql.lit('{}')).as('isFavorite'),
            eb.fn.coalesce(eb.fn('array_agg', ['isImage']), sql.lit('{}')).as('isImage'),
            // TODO: isTrashed is redundant as it will always be all true or false depending on the options
            eb.fn.coalesce(eb.fn('array_agg', ['isTrashed']), sql.lit('{}')).as('isTrashed'),
            eb.fn.coalesce(eb.fn('array_agg', ['isOffline']), sql.lit('{}')).as('isOffline'),
            // FL-936: null unless a photo here is dated to a year or a decade, which few pages have
            sql<(string | null)[] | null>`case when count("dateAccuracy") > 0 then array_agg("dateAccuracy") end`.as(
              'dateAccuracy',
            ),
            eb.fn.coalesce(eb.fn('array_agg', ['livePhotoVideoId']), sql.lit('{}')).as('livePhotoVideoId'),
            eb.fn.coalesce(eb.fn('array_agg', ['fileCreatedAt']), sql.lit('{}')).as('fileCreatedAt'),
            eb.fn.coalesce(eb.fn('array_agg', ['createdAt']), sql.lit('{}')).as('createdAt'),
            eb.fn.coalesce(eb.fn('array_agg', ['localOffsetHours']), sql.lit('{}')).as('localOffsetHours'),
            eb.fn.coalesce(eb.fn('array_agg', ['ownerId']), sql.lit('{}')).as('ownerId'),
            eb.fn.coalesce(eb.fn('array_agg', ['projectionType']), sql.lit('{}')).as('projectionType'),
            eb.fn.coalesce(eb.fn('array_agg', ['ratio']), sql.lit('{}')).as('ratio'),
            eb.fn.coalesce(eb.fn('array_agg', ['status']), sql.lit('{}')).as('status'),
            eb.fn.coalesce(eb.fn('array_agg', ['thumbhash']), sql.lit('{}')).as('thumbhash'),
          ])
          .$if(!!options.albumId && !!options.albumView?.oneVersion && options.albumView.only === undefined, (qb) =>
            qb.select(sql<number[]>`coalesce(array_agg("versionCount"), '{}')`.as('versionCount')),
          )
          .$if(!!calendarPage, (qb) =>
            qb.select([
              sql<string | null>`(array_agg(id::text))[1]`.as('startCursor'),
              sql<string | null>`(array_agg(id::text))[count(*)::int]`.as('endCursor'),
            ]),
          )
          .$if(!!calendarPage?.membershipAlbumId, (qb) =>
            qb.select((eb) => eb.fn.coalesce(eb.fn('array_agg', ['inAlbum']), sql.lit('{}')).as('inAlbum')),
          )
          .$if(!!page, (qb) =>
            qb.select([
              sql<string | null>`(array_agg(cursor))[1]`.as('startCursor'),
              sql<string | null>`(array_agg(cursor))[count(*)::int]`.as('endCursor'),
            ]),
          )
          // FL-869/FL-881: each photo's place in the album's custom order, so text cards can sit between them
          .$if(page?.sort === 'custom', (qb) =>
            qb.select((eb) => eb.fn.coalesce(eb.fn('array_agg', ['sortKey']), sql.lit('{}')).as('position')),
          )
          .$if(options.visibility === AssetVisibility.Locked || !!options.revealLockedOwnerId, (qb) =>
            qb.select((eb) => eb.fn.coalesce(eb.fn('array_agg', ['lockReason']), sql.lit('{}')).as('lockReason')),
          )
          .$if(!auth.sharedLink || auth.sharedLink.showExif, (qb) =>
            qb.select((eb) => [
              eb.fn.coalesce(eb.fn('array_agg', ['city']), sql.lit('{}')).as('city'),
              eb.fn.coalesce(eb.fn('array_agg', ['country']), sql.lit('{}')).as('country'),
              eb.fn.coalesce(eb.fn('array_agg', ['rating']), sql.lit('{}')).as('rating'),
              eb.fn.coalesce(eb.fn('array_agg', ['originalFileName']), sql.lit('{}')).as('originalFileName'),
              eb.fn.coalesce(eb.fn('array_agg', ['width']), sql.lit('{}')).as('width'),
              eb.fn.coalesce(eb.fn('array_agg', ['height']), sql.lit('{}')).as('height'),
              eb.fn.coalesce(eb.fn('array_agg', ['fileSizeInByte']), sql.lit('{}')).as('fileSizeInByte'),
              sql<(string | null)[] | null>`case when count("aiContent") > 0 then array_agg("aiContent") end`.as(
                'aiContent',
              ),
            ]),
          )
          .$if(!!options.withCoordinates, (qb) =>
            qb.select((eb) => [
              eb.fn.coalesce(eb.fn('array_agg', ['latitude']), sql.lit('{}')).as('latitude'),
              eb.fn.coalesce(eb.fn('array_agg', ['longitude']), sql.lit('{}')).as('longitude'),
            ]),
          )
          .$if(!!options.withStacked, (qb) =>
            qb.select((eb) => eb.fn.coalesce(eb.fn('json_agg', ['stack']), sql.lit('[]')).as('stack')),
          ),
      )
      .selectFrom('agg')
      .select(sql<string>`to_json(agg)::text`.as('assets'));
    return query.executeTakeFirstOrThrow();
  }
  @GenerateSql({ params: [DummyValue.UUID, { minAssetsPerField: 5, maxFields: 12 }] })
  async getAssetIdByCity(ownerId: string, options: AssetExploreFieldOptions) {
    const { minAssetsPerField, maxFields } = options;
    const items = await this.db
      .selectFrom('asset')
      .innerJoin('asset_exif', 'asset.id', 'asset_exif.assetId')
      .select([sql<string>`min(asset.id::text)`.as('data'), 'asset_exif.city as value'])
      .$narrowType<{
        value: NotNull;
      }>()
      .where('asset_exif.city', 'is not', null)
      .where('ownerId', '=', asUuid(ownerId))
      .where(isTimelineVisible('asset', options.revealLockedOwnerId))
      .where(libraryScopePredicate(LibraryScope.Personal))
      .where('type', '=', AssetType.Image)
      .where('deletedAt', 'is', null)
      .$call((qb) => withHiddenContentFilter(qb, options))
      .groupBy('asset_exif.city')
      .having((eb) => eb.fn.count('asset.id'), '>=', minAssetsPerField)
      .orderBy('asset_exif.city')
      .limit(maxFields)
      .execute();
    return { fieldName: 'exifInfo.city', items };
  }
  @GenerateSql({ params: [DummyValue.UUID, { minAssetsPerField: 5, maxFields: 12 }] })
  async getRecentlyCreatedAssetIds(ownerId: string, options: AssetExploreFieldOptions) {
    const { maxFields } = options;
    const items = await this.db
      .selectFrom('asset')
      .select(['id as data', 'createdAt as value'])
      .where('ownerId', '=', asUuid(ownerId))
      .where(isTimelineVisible('asset', options.revealLockedOwnerId))
      .where(libraryScopePredicate(LibraryScope.Personal))
      .where('type', '=', AssetType.Image)
      .where('deletedAt', 'is', null)
      .$call((qb) => withHiddenContentFilter(qb, options))
      .orderBy('value', 'desc')
      .limit(maxFields)
      .execute();
    return { fieldName: 'createdAt', items };
  }
  @GenerateSql({ params: [[DummyValue.UUID]] })
  @ChunkedSet()
  async getNsfwAssetIds(ids: string[]): Promise<Set<string>> {
    if (ids.length === 0) {
      return new Set();
    }
    const rows = await this.db
      .selectFrom('asset')
      .select('asset.id')
      .where('asset.id', '=', anyUuid(ids))
      .$call(withNsfwAssets)
      .execute();
    return new Set(rows.map(({ id }) => id));
  }
  /**
   * Of `ids`, the assets the session hides: its hidden-content filter's matches and, with
   * `othersRulesViewerId`, other owners' Locked-rule matches (FL-446).
   */
  async getHiddenContentAssetIds(ids: string[], options: HiddenContentQueryOptions): Promise<Set<string>> {
    const hidden = hiddenContentOrOthersRules(options);
    if (ids.length === 0 || !hidden) {
      return new Set();
    }
    const rows = await this.db
      .selectFrom('asset')
      .select('asset.id')
      .where('asset.id', '=', anyUuid(ids))
      .where(hidden)
      .execute();
    return new Set(rows.map(({ id }) => id));
  }
  async upsertFile(file: UpsertAssetFile, kysely: Kysely<DB> = this.db): Promise<void> {
    await kysely
      .insertInto('asset_file')
      .values(file)
      .onConflict((oc) =>
        oc.columns(['assetId', 'type', 'isEdited']).doUpdateSet((eb) => ({
          path: eb.ref('excluded.path'),
          physicalFileId: sql`CASE WHEN ${eb.ref('asset_file.path')} = ${eb.ref('excluded.path')}
            THEN coalesce(${eb.ref('excluded.physicalFileId')}, ${eb.ref('asset_file.physicalFileId')})
            ELSE ${eb.ref('excluded.physicalFileId')} END`,
          renditionIdentity: eb.ref('excluded.renditionIdentity'),
        })),
      )
      .execute();
  }
  /** FL-980: saves a file the asset lacks, and never replaces one made meanwhile. Returns the path that is kept. */
  async addMissingFile(file: UpsertAssetFile): Promise<string> {
    await this.db
      .insertInto('asset_file')
      .values(file)
      .onConflict((oc) => oc.columns(['assetId', 'type', 'isEdited']).doNothing())
      .execute();
    const { path } = await this.db
      .selectFrom('asset_file')
      .select('path')
      .where('assetId', '=', file.assetId)
      .where('type', '=', file.type)
      .where('isEdited', '=', file.isEdited ?? false)
      .executeTakeFirstOrThrow();
    return path;
  }
  async upsertFiles(files: UpsertAssetFile[]): Promise<void> {
    if (files.length === 0) {
      return;
    }
    await this.db
      .insertInto('asset_file')
      .values(files)
      .onConflict((oc) =>
        oc.columns(['assetId', 'type', 'isEdited']).doUpdateSet((eb) => ({
          path: eb.ref('excluded.path'),
          physicalFileId: sql`CASE WHEN ${eb.ref('asset_file.path')} = ${eb.ref('excluded.path')}
            THEN coalesce(${eb.ref('excluded.physicalFileId')}, ${eb.ref('asset_file.physicalFileId')})
            ELSE ${eb.ref('excluded.physicalFileId')} END`,
          renditionIdentity: eb.ref('excluded.renditionIdentity'),
          isProgressive: eb.ref('excluded.isProgressive'),
          isTransparent: eb.ref('excluded.isTransparent'),
        })),
      )
      .execute();
  }
  async deleteFile({
    assetId,
    type,
    edited,
  }: {
    assetId: string;
    type: AssetFileType;
    edited?: boolean;
  }): Promise<void> {
    await this.db
      .deleteFrom('asset_file')
      .where('assetId', '=', asUuid(assetId))
      .where('type', '=', type)
      .$if(edited !== undefined, (qb) => qb.where('isEdited', '=', edited!))
      .execute();
  }
  async deleteFiles(files: Pick<Selectable<AssetFileTable>, 'id'>[]): Promise<void> {
    if (files.length === 0) {
      return;
    }
    await this.db
      .deleteFrom('asset_file')
      .where('id', '=', anyUuid(files.map((file) => file.id)))
      .execute();
  }
  /** Excluded assets in one accepted library page, using literal import-folder boundaries. */
  async getExcludedExternalAssetIds(
    libraryId: string,
    ids: string[],
    importPaths: string[],
    exclusionPatterns: string[],
  ): Promise<string[]> {
    if (ids.length > 250) throw new Error('Library exclusion checks are limited to 250 assets');
    if (ids.length === 0) return [];
    const paths = importPaths.map((path) => normalizeImportPath(path));
    const exclusions = exclusionPatterns.map((pattern) => globToPostgresRegex(pattern));
    const rows = await this.db
      .selectFrom('asset')
      .select('id')
      .where('id', '=', anyUuid(ids))
      .where('libraryId', '=', asUuid(libraryId))
      .where('isOffline', '=', false)
      .where('isExternal', '=', true)
      .where((eb) =>
        eb.or([
          eb.not(
            eb.or(
              paths.map((path) =>
                eb.or([
                  eb('originalPath', '=', path),
                  eb('originalPath', 'like', `${escapeLikeTerm(path === '/' ? '/' : `${path}/`)}%`),
                ]),
              ),
            ),
          ),
          eb.or(exclusions.map((pattern) => eb('originalPath', '~', pattern))),
        ]),
      )
      .execute();
    return rows.map(({ id }) => id);
  }
  @GenerateSql({ params: [DummyValue.UUID, [DummyValue.STRING]] })
  async filterNewExternalAssetPaths(libraryId: string, paths: string[]): Promise<string[]> {
    const result = await this.db
      .selectFrom(unnest(paths).as('path'))
      .select('path')
      .where((eb) =>
        eb.not(
          eb.exists(
            this.db
              .selectFrom('asset')
              .select('originalPath')
              .whereRef('asset.originalPath', '=', eb.ref('path'))
              .where('libraryId', '=', asUuid(libraryId))
              .where('isExternal', '=', true),
          ),
        ),
      )
      .execute();
    return result.map((row) => row.path as string);
  }
  /**
   * A scanned file's size, recorded with its new item as an upload's is, so the library's size counts it
   * before its metadata is read. Metadata extraction writes the size again; an existing row is left alone.
   */
  async setExternalFileSizes(libraryId: string, files: { path: string; size: number }[]) {
    if (files.length === 0) {
      return;
    }
    await sql`insert into "asset_exif" ("assetId", "fileSizeInByte")
      select "asset"."id", "file"."size"
      from unnest(${files.map((file) => file.path)}::text[], ${files.map((file) => file.size)}::bigint[]) as "file"("path", "size")
      join "asset" on "asset"."originalPath" = "file"."path" and "asset"."libraryId" = ${asUuid(libraryId)}
      on conflict ("assetId") do nothing`.execute(this.db);
  }
  async getLibraryAssetCount(libraryId: string): Promise<number> {
    const { count } = await this.db
      .selectFrom('asset')
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .where('libraryId', '=', asUuid(libraryId))
      .executeTakeFirstOrThrow();
    return count;
  }
  private buildGetForOriginal(ids: string[], isEdited: boolean) {
    return this.db
      .selectFrom('asset')
      .select(['asset.id', 'asset.ownerId'])
      .select('originalFileName')
      .where('asset.id', 'in', ids)
      .$if(isEdited, (qb) =>
        qb
          .leftJoin('asset_file', (join) =>
            join
              .onRef('asset.id', '=', 'asset_file.assetId')
              .on('asset_file.isEdited', '=', true)
              .on('asset_file.type', '=', AssetFileType.FullSize),
          )
          .select('asset_file.path as editedPath'),
      )
      .select('originalPath');
  }
  @GenerateSql({ params: [DummyValue.UUID, true] })
  getForOriginal(id: string, isEdited: boolean) {
    return this.buildGetForOriginal([id], isEdited).executeTakeFirstOrThrow();
  }
  @GenerateSql({ params: [[DummyValue.UUID], true] })
  getForOriginals(ids: string[], isEdited: boolean) {
    return this.buildGetForOriginal(ids, isEdited).execute();
  }
  @GenerateSql({ params: [DummyValue.UUID, AssetFileType.Preview, true] })
  async getForThumbnail(id: string, type: AssetFileType, isEdited: boolean) {
    const hdr = type === AssetFileType.HdrPreview || type === AssetFileType.HdrFullSize;
    return this.db
      .selectFrom('asset')
      .where('asset.id', '=', id)
      .leftJoin('asset_file', (join) => {
        const file = join.onRef('asset.id', '=', 'asset_file.assetId').on('asset_file.type', '=', type);
        // HDR may not fall back to original pixels when an edited still is current.
        return hdr
          ? isEdited
            ? file.onRef('asset_file.isEdited', '=', 'asset.isEdited')
            : file.on('asset_file.isEdited', '=', false)
          : file;
      })
      .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .select([
        'asset.ownerId',
        'asset.isEdited',
        'asset.originalPath',
        'asset.originalFileName',
        'asset.thumbhash',
        'asset_file.renditionIdentity',
        'asset_exif.imageEncoding',
      ])
      .select(
        // FL-2099, FL-2104: as shown, the saved version's own picture; until it has a small one, its preview
        isEdited && !hdr
          ? sql<string | null>`coalesce((
              SELECT ${
                type === AssetFileType.FullSize
                  ? sql`saved."masterPath"`
                  : type === AssetFileType.Thumbnail
                    ? sql`coalesce(saved."thumbnailPath", saved."previewPath")`
                    : sql`saved."previewPath"`
              }
              FROM public.asset_develop_revision saved
              WHERE saved.id = ${savedDevelopId(sql`asset.id`)} AND saved."ownerId" = asset."ownerId"
                AND (saved.status = 'rendered' OR saved."hdrRenditionChecksum" IS NOT NULL)
            ), asset_file.path)`.as('path')
          : sql<string | null>`asset_file.path`.as('path'),
      )
      .orderBy('asset_file.isEdited', isEdited ? 'desc' : 'asc')
      .executeTakeFirstOrThrow();
  }
  /**
   * FL-980: what a first view needs to make a missing thumbnail of a photo in an on-demand library. Nothing for a
   * photo of any other library, so it is read only once a thumbnail was found missing.
   */
  getForOnDemandThumbnail(id: string) {
    return this.db
      .selectFrom('asset')
      .innerJoin('library', 'library.id', 'asset.libraryId')
      .where('asset.id', '=', id)
      .where('library.thumbnailMode', '=', LibraryThumbnailMode.OnDemand)
      .select(['asset.id', 'asset.ownerId', 'asset.type', 'asset.isEdited', 'asset.originalPath'])
      .select(isLocked('asset').as('isLocked'))
      .executeTakeFirst();
  }
  /** The owner's current rendered develop version, separate from legacy asset_file edits. */
  async getCurrentDevelop(id: string) {
    const { rows } = await sql<{
      id: string;
      ownerId: string;
      status: AssetDevelopRevisionStatus;
      previewPath: string | null;
      masterPath: string | null;
      hdrMasterPath?: string | null;
      hdrPreviewPath?: string | null;
      hdrRenditionChecksum?: Buffer | null;
      renderedAt?: Date | null;
    }>`
      SELECT id, "ownerId", status, "previewPath", "masterPath", "hdrMasterPath", "hdrPreviewPath", "hdrRenditionChecksum", "renderedAt"
      FROM public.asset_develop_revision
      WHERE "assetId" = ${id}::uuid AND "isCurrent"
      LIMIT 1
    `.execute(this.db);
    return rows[0];
  }
  /**
   * FL-2099: the saved version of each of these assets that has one, as everyone it is shared with is shown it:
   * never a generative try its owner has not saved (`getCurrentDevelops` is what the owner sees).
   */
  async getSavedDevelops(ids: string[]) {
    if (ids.length === 0) {
      return [];
    }
    const { rows } = await sql<{
      id: string;
      assetId: string;
      ownerId: string;
      status: AssetDevelopRevisionStatus;
      previewPath: string | null;
      masterPath: string | null;
      hdrMasterPath?: string | null;
      hdrPreviewPath?: string | null;
      hdrRenditionChecksum?: Buffer | null;
      renderedAt?: Date | null;
      thumbnailPath: string | null;
    }>`
      SELECT saved.id, saved."assetId", saved."ownerId", saved.status, saved."previewPath", saved."masterPath",
        saved."hdrMasterPath", saved."hdrPreviewPath", saved."hdrRenditionChecksum", saved."renderedAt",
        saved."thumbnailPath"
      FROM public.asset JOIN public.asset_develop_revision saved ON saved.id = ${savedDevelopId(sql`asset.id`)}
      WHERE asset.id = ANY(${ids}::uuid[]) AND saved."ownerId" = asset."ownerId"
    `.execute(this.db);
    return rows;
  }
  /** The current develop version of each of these assets that has one, for a download of them as shown. */
  async getCurrentDevelops(ids: string[]) {
    if (ids.length === 0) {
      return [];
    }
    const { rows } = await sql<{
      assetId: string;
      ownerId: string;
      status: AssetDevelopRevisionStatus;
      previewPath: string | null;
      masterPath: string | null;
      hdrMasterPath?: string | null;
      hdrPreviewPath?: string | null;
      hdrRenditionChecksum?: Buffer | null;
      renderedAt?: Date | null;
    }>`
      SELECT "assetId", "ownerId", status, "previewPath", "masterPath", "hdrMasterPath", "hdrPreviewPath", "hdrRenditionChecksum", "renderedAt"
      FROM public.asset_develop_revision
      WHERE "assetId" = ANY(${ids}::uuid[]) AND "isCurrent"
    `.execute(this.db);
    return rows;
  }
  /**
   * FL-97: what is known about the Studio HDR intermediates in `public.studio_hdr_intermediate` for these videos.
   * `current` means the row was made from the original as it is now (`sourceFingerprint`) for its
   * current owner. `edited` means an edit is published over the original: playback gives everyone
   * but the owner's quick editor the edited master, so the original's intermediate is never used.
   */
  async getStudioHdrIntermediateStates(ids: string[]): Promise<StudioHdrIntermediateState[]> {
    if (ids.length === 0) {
      return [];
    }
    const { rows } = await sql<StudioHdrIntermediateState>`
      SELECT a.id AS "assetId", a."ownerId",
        EXISTS (
          SELECT 1 FROM public.asset_file f
          WHERE f."assetId" = a.id AND f.type = ${AssetFileType.EncodedVideo} AND f."isEdited"
        ) AS edited,
        coalesce(i."ownerId" = a."ownerId" AND i."sourceFingerprint" = ${studioHdrSourceFingerprint}, false) AS current,
        i.status, i.path, i."createdAt"
      FROM public.asset a
      LEFT JOIN public.studio_hdr_intermediate i ON i."assetId" = a.id
      WHERE a.id = ANY(${ids}::uuid[]) AND a."deletedAt" IS NULL
    `.execute(this.db);
    return rows;
  }
  /** FL-97: the ready, current intermediates of these videos that no published edit covers. */
  async getCurrentStudioHdrIntermediates(ids: string[]): Promise<Map<string, string>> {
    const states = await this.getStudioHdrIntermediateStates(ids);
    return new Map(
      states
        .filter(({ edited, current, status, path }) => !edited && current && status === 'ready' && path)
        .map(({ assetId, path }) => [assetId, path!]),
    );
  }
  /** FL-97: the fingerprint of the original as it is now, taken before an intermediate is made from it. */
  async getStudioHdrSourceFingerprint(id: string): Promise<Buffer | undefined> {
    const { rows } = await sql<{
      fingerprint: Buffer;
    }>`
      SELECT ${studioHdrSourceFingerprint} AS fingerprint FROM public.asset a WHERE a.id = ${id}::uuid
    `.execute(this.db);
    return rows[0]?.fingerprint;
  }
  /**
   * FL-97: record what became of the original with `sourceFingerprint`: a ready intermediate at
   * `path`, or a refusal (`ineligible`, `failed`) so it is not made again on every project read.
   * Refused (false) when the asset is gone, trashed or changed
   * meanwhile. Returns the path of an intermediate it replaced, for the caller to delete.
   */
  async recordStudioHdrIntermediate(entry: {
    assetId: string;
    ownerId: string;
    sourceFingerprint: Buffer;
    status: StudioHdrIntermediateStatus;
    path?: string;
  }): Promise<{
    recorded: boolean;
    replacedPath?: string;
  }> {
    const path = entry.status === 'ready' ? (entry.path ?? null) : null;
    if (entry.status === 'ready' && !path) {
      throw new Error('A ready Studio HDR intermediate needs its path');
    }
    return this.db.transaction().execute(async (tx) => {
      const { rows: assets } = await sql<{
        fingerprint: Buffer;
        ownerId: string;
      }>`
        SELECT ${studioHdrSourceFingerprint} AS fingerprint, a."ownerId" FROM public.asset a
        WHERE a.id = ${entry.assetId}::uuid AND a."deletedAt" IS NULL FOR SHARE
      `.execute(tx);
      const asset = assets[0];
      if (!asset || asset.ownerId !== entry.ownerId || !asset.fingerprint.equals(entry.sourceFingerprint)) {
        return { recorded: false };
      }
      const previous = await sql<{
        path: string | null;
      }>`
        SELECT path FROM public.studio_hdr_intermediate WHERE "assetId" = ${entry.assetId}::uuid FOR UPDATE
      `.execute(tx);
      await sql`
        INSERT INTO public.studio_hdr_intermediate ("assetId", "ownerId", "sourceFingerprint", status, path)
        VALUES (${entry.assetId}::uuid, ${entry.ownerId}::uuid, ${entry.sourceFingerprint}, ${entry.status}, ${path})
        ON CONFLICT ("assetId") DO UPDATE SET "ownerId" = excluded."ownerId",
          "sourceFingerprint" = excluded."sourceFingerprint", status = excluded.status, path = excluded.path,
          "createdAt" = clock_timestamp(), "lastUsedAt" = clock_timestamp()
      `.execute(tx);
      const replacedPath = previous.rows[0]?.path;
      return { recorded: true, ...(replacedPath && replacedPath !== path && { replacedPath }) };
    });
  }
  /** FL-97: note that projects still use these intermediates (at most one write a day each). */
  async touchStudioHdrIntermediates(ids: string[]): Promise<void> {
    if (ids.length === 0) {
      return;
    }
    await sql`
      UPDATE public.studio_hdr_intermediate SET "lastUsedAt" = clock_timestamp()
      WHERE "assetId" = ANY(${ids}::uuid[]) AND "lastUsedAt" < clock_timestamp() - interval '1 day'
    `.execute(this.db);
  }
  /**
   * FL-97: the nightly sweep. Rows whose asset is gone, whose original changed or was replaced,
   * that a published edit now covers, or that no project used for 30 days are released;
   * their files are returned for deletion.
   */
  async releaseStudioHdrIntermediates(): Promise<string[]> {
    return this.db.transaction().execute(async (tx) => {
      const released = await sql<{
        path: string | null;
      }>`
        DELETE FROM public.studio_hdr_intermediate i
        WHERE NOT EXISTS (
          SELECT 1 FROM public.asset a
          WHERE a.id = i."assetId" AND a."ownerId" = i."ownerId" AND a."deletedAt" IS NULL
            AND i."sourceFingerprint" = ${studioHdrSourceFingerprint}
            AND NOT EXISTS (
              SELECT 1 FROM public.asset_file f
              WHERE f."assetId" = a.id AND f.type = ${AssetFileType.EncodedVideo} AND f."isEdited"
            )
        )
        OR i."lastUsedAt" < clock_timestamp() - interval '30 days'
        RETURNING i.path`.execute(tx);

      return [...new Set([...released.rows].map(({ path }) => path).filter((path): path is string => !!path))];
    });
  }
  /** FL-97: the persisted intermediate paths of these assets. */
  private async getStudioHdrIntermediatePaths(ids: string[], db: Kysely<DB>): Promise<string[]> {
    const { rows } = await sql<{
      path: string | null;
    }>`
      SELECT path FROM public.studio_hdr_intermediate WHERE "assetId" = ANY(${ids}::uuid[])
    `.execute(db);
    return rows.map(({ path }) => path).filter((path): path is string => !!path);
  }
  /** FL-97: the asset's removal takes its intermediates; files go only if the rows could be deleted. */
  private async deleteStudioHdrIntermediates(ids: string[], db: Kysely<DB>): Promise<string[]> {
    if (ids.length === 0) {
      return [];
    }
    const paths = await this.getStudioHdrIntermediatePaths(ids, db);
    await sql`DELETE FROM public.studio_hdr_intermediate WHERE "assetId" = ANY(${ids}::uuid[])`.execute(db);

    return paths;
  }
  @GenerateSql({ params: [DummyValue.UUID] })
  async getForVideo(id: string) {
    return this.db
      .selectFrom('asset')
      .select(['asset.originalPath', 'asset.ownerId'])
      .select((eb) => withFilePath(eb, AssetFileType.EncodedVideo).as('encodedVideoPath'))
      .select((eb) => withFilePath(eb, AssetFileType.EncodedVideo, true).as('editedVideoPath'))
      .where('asset.id', '=', id)
      .where('asset.type', '=', AssetType.Video)
      .executeTakeFirst();
  }
  /** Year in Review: one more viewer open of `assetId` by `userId` today. */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID] })
  async recordView(userId: string, assetId: string): Promise<void> {
    await this.db
      .insertInto('asset_view')
      .values({ userId, assetId, viewedOn: sql<string>`current_date` })
      .onConflict((oc) =>
        oc.columns(['userId', 'assetId', 'viewedOn']).doUpdateSet((eb) => ({
          viewCount: eb('asset_view.viewCount', '+', 1),
          lastViewedAt: sql`now()`,
        })),
      )
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async getForOcr(id: string) {
    return this.db
      .selectFrom('asset')
      .where('asset.id', '=', id)
      .select(withEdits)
      .innerJoin('asset_exif', (join) => join.onRef('asset_exif.assetId', '=', 'asset.id'))
      .select(['asset_exif.exifImageWidth', 'asset_exif.exifImageHeight', 'asset_exif.orientation'])
      .executeTakeFirst();
  }
  @GenerateSql({ params: [DummyValue.UUID] })
  async getForEdit(id: string) {
    return this.db
      .selectFrom('asset')
      .select([
        'asset.type',
        'asset.duration',
        'asset.livePhotoVideoId',
        'asset.originalPath',
        'asset.originalFileName',
      ])
      .where('asset.id', '=', id)
      .innerJoin('asset_exif', (join) => join.onRef('asset_exif.assetId', '=', 'asset.id'))
      .select([
        'asset_exif.exifImageWidth',
        'asset_exif.exifImageHeight',
        'asset_exif.orientation',
        'asset_exif.projectionType',
      ])
      .executeTakeFirst();
  }
  /**
   * FL-1284: high frame rate videos whose capture kinds were never read (scanned before kinds existed);
   * the nightly rescan reads them a batch at a time, and each successful read sets `mediaKinds`.
   */
  @GenerateSql({ params: [DummyValue.NUMBER] })
  getVideosAwaitingKindScan(limit: number) {
    return (
      this.db
        .selectFrom('asset')
        .innerJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
        .innerJoin('asset_job_status', 'asset_job_status.assetId', 'asset.id')
        .select('asset.id')
        .where('asset.type', '=', AssetType.Video)
        .where('asset.deletedAt', 'is', null)
        .where('asset_exif.mediaKinds', 'is', null)
        .where('asset_exif.fps', '>=', 100)
        .where('asset_job_status.metadataExtractedAt', 'is not', null)
        // a random batch, so a video whose read keeps failing is retried without holding back the rest
        .orderBy(sql`random()`)
        .limit(limit)
        .execute()
    );
  }

  /**
   * FL-1284: the frames of one camera burst (same owner, same burst id), earliest first, with the stack
   * each is in and whether it is Locked, for grouping the burst into one stack.
   */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.STRING] })
  getBurstFrames(ownerId: string, autoStackId: string) {
    return this.db
      .selectFrom('asset')
      .innerJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .leftJoin('stack', 'stack.id', 'asset.stackId')
      .select([
        'asset.id',
        'asset.stackId',
        'stack.primaryAssetId as stackPrimaryAssetId',
        'stack.isAutomatic as stackIsAutomatic',
        'stack.autoVersion as stackAutoVersion',
      ])
      .select(isLocked('asset').as('isLocked'))
      .where('asset.ownerId', '=', ownerId)
      .where('asset_exif.autoStackId', '=', autoStackId)
      .where('asset.type', '=', AssetType.Image)
      .where('asset.deletedAt', 'is', null)
      .orderBy('asset.fileCreatedAt')
      .orderBy('asset.id')
      .limit(500)
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async getForMetadataExtractionTags(id: string) {
    return this.db
      .selectFrom('asset_exif')
      .select([
        'asset_exif.tags',
        'asset_exif.mediaKinds',
        'asset_exif.updateId',
        'asset_exif.timeZone',
        'asset_exif.latitude',
        'asset_exif.longitude',
        'asset_exif.city',
        'asset_exif.state',
        'asset_exif.country',
      ])
      .where('asset_exif.assetId', '=', id)
      .executeTakeFirst();
  }
  @GenerateSql({ params: [DummyValue.UUID] })
  async getForFaces(id: string) {
    return this.db
      .selectFrom('asset')
      .innerJoin('asset_exif', (join) => join.onRef('asset_exif.assetId', '=', 'asset.id'))
      .select(['asset_exif.exifImageHeight', 'asset_exif.exifImageWidth', 'asset_exif.orientation'])
      .select(withEdits)
      .where('asset.id', '=', id)
      .executeTakeFirstOrThrow();
  }
  @GenerateSql({ params: [DummyValue.UUID] })
  async getForUpdateTags(id: string) {
    return this.db
      .selectFrom('asset')
      .select((eb) =>
        jsonArrayFrom(
          eb
            .selectFrom('tag')
            .select('tag.value')
            .innerJoin('tag_asset', 'tag.id', 'tag_asset.tagId')
            .whereRef('asset.id', '=', 'tag_asset.assetId'),
        ).as('tags'),
      )
      .where('asset.id', '=', id)
      .executeTakeFirstOrThrow();
  }
  /**
   * Writes each asset's current tag values to its EXIF row and locks them, as `getForUpdateTags` and an
   * `upsertExif` with `lockedPropertiesBehavior: 'append'` do for one asset, in one statement per chunk
   * instead of two round trips per asset. An asset that no longer exists is skipped.
   */
  @Chunked()
  async updateTagsForAssets(ids: string[]): Promise<void> {
    if (ids.length === 0) {
      return;
    }
    const locked: LockableProperty[] = ['tags'];
    // Two tag edits on the same items at once: the second waits here, then reads the first one's
    // committed tags, so neither writes a tag list that misses the other's change. Ordered by id, so
    // overlapping edits never deadlock; NO KEY UPDATE leaves other tables' references to the items alone.
    await sql`SELECT id FROM asset WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR NO KEY UPDATE`.execute(this.db);
    await this.db
      .insertInto('asset_exif')
      .columns(['assetId', 'tags', 'lockedProperties'])
      .expression((eb) =>
        eb
          .selectFrom('asset')
          .select((eb) => [
            'asset.id',
            eb.fn
              .coalesce(
                eb
                  .selectFrom('tag_asset')
                  .innerJoin('tag', 'tag.id', 'tag_asset.tagId')
                  .select((eb) => eb.fn.agg<string[]>('array_agg', ['tag.value']).as('tags'))
                  .whereRef('tag_asset.assetId', '=', 'asset.id'),
                sql<string[]>`'{}'::character varying[]`,
              )
              .as('tags'),
            sql<LockableProperty[]>`${locked}::character varying[]`.as('lockedProperties'),
          ])
          .where('asset.id', '=', anyUuid(ids)),
      )
      .onConflict((oc) =>
        oc.column('assetId').doUpdateSet((eb) => ({
          tags: eb.ref('excluded.tags'),
          lockedProperties: distinctLocked(eb, locked),
        })),
      )
      .execute();
  }
  @GenerateSql({ params: [] })
  async getDescriptionStats(): Promise<DescriptionStats> {
    // Mirrors the same filters used by streamForImageDescriptionJob / streamForImageEnrichmentTask
    // so that the counts returned here reflect exactly what the requeue job will process.
    const result = await this.db
      .selectFrom('asset')
      .innerJoin('asset_job_status as job_status', 'job_status.assetId', 'asset.id')
      .where('asset.type', '=', sql.lit(AssetType.Image))
      .where('asset.deletedAt', 'is', null)
      // stored visibility only, like the job: background work includes locked media (FL-34)
      .where('asset.visibility', 'in', [sql.lit(AssetVisibility.Archive), sql.lit(AssetVisibility.Timeline)])
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('asset_file')
            .whereRef('asset_file.assetId', '=', 'asset.id')
            .where('asset_file.type', '=', sql.lit(AssetFileType.Preview)),
        ),
      )
      .select((eb) => eb.fn.countAll<number>().as('totalAssets'))
      .select((eb) =>
        eb.fn
          .count<number>('asset.id')
          .filterWhere(
            eb.exists(
              eb
                .selectFrom('asset_metadata')
                .select('asset_metadata.assetId')
                .whereRef('asset_metadata.assetId', '=', 'asset.id')
                .where('asset_metadata.key', '=', AssetMetadataKey.MlEnrichment)
                .where(sql<string>`asset_metadata.value -> 'description' ->> 'status'`, '=', 'success'),
            ),
          )
          .as('withDescription'),
      )
      .executeTakeFirstOrThrow();
    const totalAssets = Number(result.totalAssets);
    const withDescription = Number(result.withDescription);
    return {
      totalAssets,
      withDescription,
      withoutDescription: totalAssets - withDescription,
    };
  }
}
