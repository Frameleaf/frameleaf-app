import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import {
  ExpressionBuilder,
  Kysely,
  NotNull,
  Selectable,
  ShallowDehydrateObject,
  Transaction,
  Updateable,
  sql,
} from 'kysely';
import { jsonArrayFrom, jsonObjectFrom } from 'kysely/helpers/postgres';
import { chunk } from 'lodash-es';
import { InjectKysely } from 'nestjs-kysely';
import type { Insertable } from 'kysely';
import type { LockedVisibilityOptions } from 'src/utils/locked-visibility.js';
import { columns } from 'src/database.js';
import { Chunked, ChunkedArray, ChunkedSet, DummyValue, GenerateSql } from 'src/decorators.js';
import { AlbumUserCreateDto, MapAlbumDto } from 'src/dtos/album.dto.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { AlbumKind, AlbumUserRole, AssetType, AssetVisibility, LibraryScope, type LibraryViewScope } from 'src/enum.js';
import { publicationDatabase } from 'src/queue/transaction.js';
import { ALBUM_CHANGE_SOFT_DELETED } from 'src/repositories/album-change-run.repository.js';
import { AlbumOrderRepository } from 'src/repositories/album-order.repository.js';
import { AlbumSuggestionRepository } from 'src/repositories/album-suggestion.repository.js';
import { visible as bookmarkVisible } from 'src/repositories/bookmark.repository.js';
import { AlbumOriginField } from 'src/repositories/partner-origin.repository.js';
import { SmartAlbumRepository } from 'src/repositories/smart-album.repository.js';
import { DB } from 'src/schema/index.js';
import { AlbumChangeRunStatus } from 'src/schema/tables/album-change-run.table.js';
import { AlbumTable } from 'src/schema/tables/album.table.js';
import { AssetExifTable } from 'src/schema/tables/asset-exif.table.js';
import { albumCoverCandidates, isMostlyLockedAlbum } from 'src/utils/album-cover.js';
import {
  type AlbumFolderChoices,
  type AlbumFolderView,
  type VersionViewer,
  subfolderSql,
  versionVisibleTo,
} from 'src/utils/album-folders.js';
import { type SubAlbumAccessChange, reconcileSubAlbumAccess } from 'src/utils/album-subtree.js';
import {
  type SharedViewerCoverScope,
  albumCoverReplacement,
  albumNewestCover,
  bestPhotoRank,
  coverAttributeTier,
  getBestPhotoScoreTable,
  highStarRating,
  sharedViewerAlbumCover,
} from 'src/utils/cover-references.js';
import {
  anyUuid,
  asUuid,
  dummy,
  nsfwAssetIdExists,
  withAlbumVisibility,
  withDefaultVisibility,
  withHiddenContentFilter,
} from 'src/utils/database.js';
import { hasGoodDate } from 'src/utils/date-sanity.js';
import { folderOf, isFolderPhoto } from 'src/utils/folder-albums.js';
import { type HiddenContentQueryOptions, everyOwnersRules } from 'src/utils/hidden-content.js';
import {
  holdBoardsPreference,
  libraryScopePredicate,
  showBoardsItemsInPhotos,
  showsBoardsInPhotos,
} from 'src/utils/library-scope.js';
import { isLocked, isNotLocked, notLockedOrOwnedBy } from 'src/utils/locked.js';

// shortcut: hierarchy edits serialize across users; shard this lock if measured contention warrants it.
export const lockAlbumHierarchy = async (
  db: Kysely<DB>,
  { shared = false, failIfBusy = false }: { shared?: boolean; failIfBusy?: boolean } = {},
) => {
  const fn = `pg_${failIfBusy ? 'try_' : ''}advisory_xact_lock${shared ? '_shared' : ''}`;
  const { rows } = await sql<{
    acquired: boolean;
  }>`SELECT ${sql.raw(fn)}(hashtextextended('frameleaf:album-hierarchy', 0)) AS acquired`.execute(db);
  // Publication already owns user/resource locks. Never wait behind a hierarchy writer that may need them.
  if (failIfBusy && !rows[0]?.acquired) throw new ConflictException('Album hierarchy is changing; retry the operation');
};

export const assertAlbumDepth = async (db: Kysely<DB>, parentId: string | null | undefined, height: number) => {
  if (!parentId) return;
  const parent = await db
    .selectFrom('album')
    .select('id')
    .where('id', '=', parentId)
    .where('deletedAt', 'is', null)
    .executeTakeFirst();
  if (!parent) throw new BadRequestException('Parent album no longer exists');
  const ancestors = await db
    .selectFrom('album_closure')
    .select(({ fn }) => fn.countAll<string>().as('depth'))
    .where('id_descendant', '=', parentId)
    .executeTakeFirstOrThrow();
  if (Number(ancestors.depth) + height > 32) throw new BadRequestException('Albums may nest at most 32 levels deep');
};

export interface AlbumAssetCount {
  albumId: string;
  assetCount: number;
  thumbnailAssetId?: string | null;
  startDate: Date | null;
  endDate: Date | null;
  lastModifiedAssetTimestamp: Date | null;
}
/**
 * Privacy options for an album read: the hidden-content (sensitive) filter and, for an elevated
 * session, the viewer as `lockedOwnerId` so their own Locked media is included. See `withAlbumVisibility`.
 */
export type AlbumReadOptions = HiddenContentQueryOptions & LockedVisibilityOptions;

/**
 * Which albums a cover sweep looks at: the given albums, or every album a person owns or is a member
 * of (an owner has an `album_user` row too). Left out, every album on the server.
 */
/** Album ids, everything one person can see, or (FL-1791) every album holding one of these items. */
export type AlbumCoverScope = string[] | { userId: string } | { assetIds: string[] };

const inCoverScope = (eb: ExpressionBuilder<DB, 'album'>, scope: AlbumCoverScope) => {
  if (Array.isArray(scope)) {
    return eb.or([
      eb('album.id', '=', anyUuid(scope)),
      eb(
        'album.id',
        'in',
        eb
          .selectFrom('album_closure')
          .select('album_closure.id_ancestor')
          .where('album_closure.id_descendant', '=', anyUuid(scope)),
      ),
    ]);
  }
  return 'assetIds' in scope
    ? eb.or([
        eb(
          'album.id',
          'in',
          eb
            .selectFrom('album_asset')
            .select('album_asset.albumId')
            .where('album_asset.assetId', '=', anyUuid(scope.assetIds)),
        ),
        eb(
          'album.id',
          'in',
          eb
            .selectFrom('album_asset')
            .innerJoin('album_closure', 'album_closure.id_descendant', 'album_asset.albumId')
            .select('album_closure.id_ancestor')
            .where('album_asset.assetId', '=', anyUuid(scope.assetIds)),
        ),
      ])
    : eb(
        'album.id',
        'in',
        eb.selectFrom('album_user').select('album_user.albumId').where('album_user.userId', '=', scope.userId),
      );
};
const isEmptyCoverScope = (scope?: AlbumCoverScope) =>
  Array.isArray(scope) ? scope.length === 0 : !!scope && 'assetIds' in scope && scope.assetIds.length === 0;
export interface AlbumInfoOptions extends AlbumReadOptions {
  withAssets: boolean;
}
const withAlbumUsers = (authUserId?: string) => (eb: ExpressionBuilder<DB, 'album'>) =>
  jsonArrayFrom(
    eb
      .selectFrom('album_user')
      .innerJoin('user', 'user.id', 'album_user.userId')
      .whereRef('album_user.albumId', '=', 'album.id')
      .select('album_user.role')
      .select((eb) => jsonObjectFrom(eb.selectFrom(dummy).select(columns.user)).$notNull().as('user'))
      .orderBy('album_user.role')
      .$if(!!authUserId, (qb) => qb.orderBy((eb) => eb('album_user.userId', '=', authUserId!), 'desc'))
      .orderBy('user.name', 'asc'),
  )
    .$notNull()
    .as('albumUsers');
const withSharedLink = (eb: ExpressionBuilder<DB, 'album'>) =>
  jsonArrayFrom(
    eb.selectFrom('shared_link').selectAll('shared_link').whereRef('shared_link.albumId', '=', 'album.id'),
  ).as('sharedLinks');
const withAssets = (options: AlbumInfoOptions) => (eb: ExpressionBuilder<DB, 'album'>) => {
  return eb
    .selectFrom((eb) =>
      eb
        .selectFrom('asset')
        .selectAll('asset')
        .leftJoin('asset_exif', 'asset.id', 'asset_exif.assetId')
        .select((eb) =>
          eb.table('asset_exif').$castTo<ShallowDehydrateObject<Selectable<AssetExifTable>>>().as('exifInfo'),
        )
        .innerJoin('album_asset', 'album_asset.assetId', 'asset.id')
        .whereRef('album_asset.albumId', '=', 'album.id')
        .where('asset.deletedAt', 'is', null)
        .$call((qb) => withAlbumVisibility(qb, options.lockedOwnerId))
        .$call((qb) => withHiddenContentFilter(qb, options))
        .orderBy('asset.fileCreatedAt', 'desc')
        .as('asset'),
    )
    .select((eb) => eb.fn.jsonAgg('asset').as('assets'))
    .as('assets');
};
const isAlbumOwned = (ownerId: string) => (eb: ExpressionBuilder<DB, 'album'>) =>
  eb.exists(
    eb
      .selectFrom('album_user')
      .whereRef('album_user.albumId', '=', 'album.id')
      .where('album_user.role', '=', AlbumUserRole.Owner)
      .where('album_user.userId', '=', ownerId),
  );
/** One album as a person's directory sees it, for checking a custom order (FL-52). */
export type DirectoryItem = {
  libraryScope?: LibraryScope;
  role?: AlbumUserRole;
  id: string;
  kind: string;
  parentId: string | null;
};
/** What deleting an album changed: the sub-album access to announce, and the albums that moved up out of it. */
export type AlbumDeletion = { access: SubAlbumAccessChange[]; childIds: string[] };

@Injectable()
export class AlbumRepository {
  private readonly smartAlbums: SmartAlbumRepository;
  /** FL-1092 / FL-1093: photos that look like they belong to an album's trip. */
  readonly suggestions: AlbumSuggestionRepository;
  /** FL-869 / FL-881: custom photo order and text cards. */
  readonly order: AlbumOrderRepository;
  constructor(
    @InjectKysely()
    private db: Kysely<DB>,
  ) {
    this.db = publicationDatabase(this.db);
    this.smartAlbums = new SmartAlbumRepository(this.db);
    this.suggestions = new AlbumSuggestionRepository(this.db);
    this.order = new AlbumOrderRepository(this.db);
  }

  /** Serialize album membership decisions with source sync, while preserving transaction ownership. */
  async withMembershipWrite<T>(
    albumIds: string[],
    write: (tx: Kysely<DB>, album: AlbumRepository) => Promise<T>,
  ): Promise<T> {
    const execute = async (tx: Kysely<DB>) => {
      if (albumIds.length > 0) {
        await tx
          .selectFrom('album')
          .select('id')
          .where('id', 'in', [...new Set(albumIds)].toSorted())
          .orderBy('id')
          .forNoKeyUpdate()
          .execute();
      }
      return write(tx, new AlbumRepository(tx));
    };
    return this.db.isTransaction ? execute(this.db) : this.db.transaction().execute(execute);
  }

  @GenerateSql({ params: [DummyValue.UUID, { withAssets: true }, DummyValue.UUID] })
  async getById(id: string, options: AlbumInfoOptions, authUserId?: string) {
    const row = await this.db
      .with('album_user', (qb) => qb.selectFrom('album_user').selectAll().where('album_user.albumId', '=', id))
      .selectFrom('album')
      .selectAll('album')
      .where('album.id', '=', id)
      .where('album.deletedAt', 'is', null)
      .select(withAlbumUsers(authUserId))
      .select(withSharedLink)
      .$if(options.withAssets, (eb) => eb.select(withAssets(options)))
      .$narrowType<{
        assets: NotNull;
      }>()
      .executeTakeFirst();
    if (!row) {
      return;
    }
    return row;
  }
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID, { excludeNsfw: true }] })
  async getByAssetId(ownerId: string, assetId: string, options: HiddenContentQueryOptions = {}) {
    const rows = await this.db
      .selectFrom('album')
      .selectAll('album')
      .innerJoin('album_asset', 'album_asset.albumId', 'album.id')
      .$call((qb) =>
        qb.innerJoin('asset', 'asset.id', 'album_asset.assetId').$call((qb) => withHiddenContentFilter(qb, options)),
      )
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('album_user')
            .whereRef('album_user.albumId', '=', 'album.id')
            .where('album_user.userId', '=', ownerId),
        ),
      )
      .where('album_asset.assetId', '=', assetId)
      .where('album.deletedAt', 'is', null)
      .select(withAlbumUsers(ownerId))
      .orderBy('album.createdAt', 'desc')
      .execute();
    return rows;
  }
  @GenerateSql({ params: [DummyValue.UUID, [DummyValue.UUID]] })
  @ChunkedSet({ paramIndex: 1 })
  async getByAssetIds(ownerId: string, assetIds: string[]): Promise<Map<string, string[]>> {
    if (assetIds.length === 0) {
      return new Map();
    }
    const results = await this.db
      .selectFrom('album')
      .select('album.id')
      .innerJoin('album_asset', 'album_asset.albumId', 'album.id')
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('album_user')
            .whereRef('album_user.albumId', '=', 'album.id')
            .where('album_user.userId', '=', ownerId),
        ),
      )
      .where('album_asset.assetId', 'in', assetIds)
      .where('album.deletedAt', 'is', null)
      .select('album_asset.assetId')
      .execute();
    // Group by assetId
    const map = new Map<string, string[]>();
    for (const row of results) {
      const existing = map.get(row.assetId) ?? [];
      existing.push(row.id);
      map.set(row.assetId, existing);
    }
    return map;
  }
  @GenerateSql({ params: [[DummyValue.UUID]] })
  @ChunkedArray()
  async getMetadataForIds(ids: string[], options: AlbumReadOptions = {}): Promise<AlbumAssetCount[]> {
    // Guard against running invalid query when ids list is empty.
    if (ids.length === 0) {
      return [];
    }
    return (
      this.db
        .selectFrom('asset')
        .$call((qb) => withAlbumVisibility(qb, options.lockedOwnerId))
        .$call((qb) => withHiddenContentFilter(qb, options))
        .innerJoin('album_asset', 'album_asset.assetId', 'asset.id')
        .select('album_asset.albumId as albumId')
        // FL-1410: a date that cannot be right (a clock set to 2031, a camera's 1970) never stretches the range
        .select((eb) =>
          eb.fn
            .min(sql<Date>`("asset"."localDateTime" AT TIME ZONE 'UTC'::text)::date`)
            .filterWhere(hasGoodDate())
            .as('startDate'),
        )
        .select((eb) =>
          eb.fn
            .max(sql<Date>`("asset"."localDateTime" AT TIME ZONE 'UTC'::text)::date`)
            .filterWhere(hasGoodDate())
            .as('endDate'),
        )
        // lastModifiedAssetTimestamp is only used in mobile app, please remove if not need
        .select((eb) => eb.fn.max('asset.updatedAt').as('lastModifiedAssetTimestamp'))
        // only the hidden-content view reads it; sorting every album's items for it took seconds on big libraries
        .$if(!!options.onlyHiddenContent, (qb) =>
          qb.select(
            sql<string | null>`(array_agg("asset"."id" order by "asset"."fileCreatedAt" desc))[1]`.as(
              'thumbnailAssetId',
            ),
          ),
        )
        .select((eb) => sql<number>`${eb.fn.count('asset.id')}::int`.as('assetCount'))
        .where('album_asset.albumId', 'in', ids)
        .where('asset.deletedAt', 'is', null)
        .groupBy('album_asset.albumId')
        .execute()
    );
  }

  /** FL-1814: this account just added items to these albums; they lead its picker's "Used lately". */
  @GenerateSql({ params: [DummyValue.UUID, [DummyValue.UUID]] })
  async recordUse(userId: string, albumIds: string[]): Promise<void> {
    if (albumIds.length === 0) {
      return;
    }
    await this.db
      .insertInto('album_recent_use')
      .values([...new Set(albumIds)].map((albumId) => ({ userId, albumId })))
      .onConflict((oc) => oc.columns(['userId', 'albumId']).doUpdateSet({ usedAt: sql`now()` }))
      .execute();
  }

  /**
   * FL-1814: the albums this account itself last added items to, most recent first, among those it may
   * still add to (owner or editor, not deleted), in the same library scope as the album list.
   */
  @GenerateSql({ params: [DummyValue.UUID, { libraryScope: LibraryScope.Personal }] })
  async getRecentlyUsedIds(
    userId: string,
    options: { libraryScope?: LibraryViewScope; excludeLocked?: boolean } = {},
    limit = 10,
  ): Promise<string[]> {
    const rows = await this.db
      .selectFrom('album_recent_use')
      .innerJoin('album', 'album.id', 'album_recent_use.albumId')
      .innerJoin('album_user', (join) =>
        join.onRef('album_user.albumId', '=', 'album.id').on('album_user.userId', '=', userId),
      )
      .select('album_recent_use.albumId')
      .where('album_recent_use.userId', '=', userId)
      .where('album_user.role', 'in', [AlbumUserRole.Owner, AlbumUserRole.Editor])
      .where('album.deletedAt', 'is', null)
      .$if(options.excludeLocked === true, (qb) => qb.where('album.isLocked', '=', false))
      .$if(!!options.libraryScope, (qb) =>
        qb.where((eb) =>
          eb.or([
            libraryScopePredicate(options.libraryScope!, 'album'),
            ...(options.libraryScope === LibraryScope.Personal
              ? [eb('album_user.role', '!=', AlbumUserRole.Owner)]
              : []),
          ]),
        ),
      )
      .orderBy('album_recent_use.usedAt', 'desc')
      // one bulk add uses several albums at the same instant
      .orderBy('album_recent_use.albumId')
      .limit(limit)
      .execute();
    return rows.map(({ albumId }) => albumId);
  }

  /**
   * Albums the user owns or edits, the one that most recently received a visible item first.
   * ponytail: reads the user's album memberships on each picker open; add an (albumId, createdAt)
   * index or a stored value if this shows up as slow on very large libraries.
   */
  @GenerateSql({ params: [DummyValue.UUID, { libraryScope: LibraryScope.Personal }] })
  async getRecentlyAddedIds(
    userId: string,
    options: AlbumReadOptions & { libraryScope?: LibraryViewScope; excludeLocked?: boolean } = {},
    limit = 30,
  ): Promise<string[]> {
    const rows = await this.db
      .selectFrom('asset')
      .$call((qb) => withAlbumVisibility(qb, options.lockedOwnerId))
      .$call((qb) => withHiddenContentFilter(qb, options))
      .innerJoin('album_asset', 'album_asset.assetId', 'asset.id')
      .innerJoin('album', 'album.id', 'album_asset.albumId')
      .innerJoin('album_user', 'album_user.albumId', 'album.id')
      .select('album_asset.albumId')
      .where('album_user.userId', '=', userId)
      .where('album_user.role', 'in', [AlbumUserRole.Owner, AlbumUserRole.Editor])
      .where('album.deletedAt', 'is', null)
      .where('asset.deletedAt', 'is', null)
      .$if(options.excludeLocked === true, (qb) => qb.where('album.isLocked', '=', false))
      // As the album list: an album shared with this user counts as Personal, whatever its owner's scope.
      .$if(!!options.libraryScope, (qb) =>
        qb.where((eb) =>
          eb.or([
            libraryScopePredicate(options.libraryScope!, 'album'),
            ...(options.libraryScope === LibraryScope.Personal
              ? [eb('album_user.role', '!=', AlbumUserRole.Owner)]
              : []),
          ]),
        ),
      )
      .groupBy('album_asset.albumId')
      .orderBy((eb) => eb.fn.max('album_asset.createdAt'), 'desc')
      .limit(limit)
      .execute();
    return rows.map(({ albumId }) => albumId);
  }

  /**
   * FL-1298: how many photos each album holds for its owner, Locked ones included, whatever the session's PIN
   * state. What decides a merge's winner, so it can never depend on who happens to be looking.
   */
  @GenerateSql({ params: [[DummyValue.UUID], DummyValue.UUID] })
  async getOwnerAssetCounts(ids: string[], ownerId: string): Promise<Map<string, number>> {
    if (ids.length === 0) {
      return new Map();
    }
    const rows = await this.db
      .selectFrom('asset')
      .$call((qb) => withAlbumVisibility(qb, ownerId))
      .innerJoin('album_asset', 'album_asset.assetId', 'asset.id')
      .select('album_asset.albumId')
      .select(sql<number>`count(*)::int`.as('count'))
      .where('album_asset.albumId', 'in', ids)
      .where('asset.deletedAt', 'is', null)
      .groupBy('album_asset.albumId')
      .execute();
    return new Map(rows.map(({ albumId, count }) => [albumId, count]));
  }

  /** FL-1298: what a merge of two albums would hold, counting a photo in both once, as this session may see it. */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID, { lockedOwnerId: DummyValue.UUID }] })
  async getMergeCounts(
    firstId: string,
    secondId: string,
    options: AlbumReadOptions = {},
  ): Promise<{ total: number; inBoth: number }> {
    return this.db
      .selectFrom((eb) =>
        eb
          .selectFrom('asset')
          .$call((qb) => withAlbumVisibility(qb, options.lockedOwnerId))
          .$call((qb) => withHiddenContentFilter(qb, options))
          .innerJoin('album_asset', 'album_asset.assetId', 'asset.id')
          .select('asset.id')
          .select(sql<number>`count(*)`.as('albums'))
          .where('album_asset.albumId', 'in', [firstId, secondId])
          .where('asset.deletedAt', 'is', null)
          .groupBy('asset.id')
          .as('member'),
      )
      .select(sql<number>`count(*)::int`.as('total'))
      .select(sql<number>`(count(*) filter (where albums = 2))::int`.as('inBoth'))
      .executeTakeFirstOrThrow();
  }

  /** FL-1298: which of these albums are linked into a shared space. */
  @GenerateSql({ params: [[DummyValue.UUID]] })
  async getLinkedToSpaceIds(ids: string[]): Promise<Set<string>> {
    if (ids.length === 0) {
      return new Set();
    }
    const rows = await this.db
      .selectFrom('shared_space_album')
      .select('linkedAlbumId')
      .distinct()
      .where('linkedAlbumId', 'in', ids)
      .execute();
    return new Set(rows.map(({ linkedAlbumId }) => linkedAlbumId));
  }

  /** Links in each album that this session may see, as an album's own page counts them. */
  async getBookmarkCounts(auth: AuthDto, ids: string[]): Promise<Map<string, number>> {
    if (ids.length === 0) {
      return new Map();
    }
    const rows = await this.db
      .selectFrom('bookmark')
      .innerJoin('album_bookmark', 'album_bookmark.bookmarkId', 'bookmark.id')
      .select('album_bookmark.albumId')
      .select(sql<number>`count(*)::int`.as('count'))
      .where('album_bookmark.albumId', 'in', ids)
      .where('bookmark.deletedAt', 'is', null)
      .where(bookmarkVisible(auth))
      .groupBy('album_bookmark.albumId')
      .execute();
    return new Map(rows.map(({ albumId, count }) => [albumId, count]));
  }
  /**
   * FL-349: the few items a shared space shows someone invited to it, newest first. Only Timeline and
   * Archive media that is not Locked (so never hidden motion parts), never trashed, and never media
   * marked sensitive or matching its owner's Locked rules (FL-446), whoever owns it: the same reading
   * as the preview counts.
   */
  async getSpacePreviewAssetIds(albumId: string, limit: number): Promise<string[]> {
    const rows = await this.db
      .selectFrom('asset')
      .$call((qb) => withDefaultVisibility(qb))
      .$call((qb) => withHiddenContentFilter(qb, { excludeNsfw: true, ...everyOwnersRules }))
      .innerJoin('album_asset', 'album_asset.assetId', 'asset.id')
      .select('asset.id')
      .where('album_asset.albumId', '=', albumId)
      .where('asset.deletedAt', 'is', null)
      .orderBy('asset.fileCreatedAt', 'desc')
      .orderBy('asset.id', 'asc')
      .limit(limit)
      .execute();
    return rows.map(({ id }) => id);
  }
  private buildAlbumBaseQuery(
    ownerId: string,
    {
      isOwned,
      isShared,
    }: {
      isOwned?: boolean;
      isShared?: boolean;
    },
  ) {
    return this.db
      .selectFrom('album')
      .innerJoin('album_user', (join) =>
        join.onRef('album_user.albumId', '=', 'album.id').on('album_user.userId', '=', ownerId),
      )
      .where('album.deletedAt', 'is', null)
      .$if(isOwned === true, (qb) => qb.where('album_user.role', '=', sql.lit(AlbumUserRole.Owner)))
      .$if(isOwned === false, (qb) => qb.where('album_user.role', '!=', sql.lit(AlbumUserRole.Owner)))
      .$if(isShared !== undefined, (qb) =>
        qb.where((eb) => {
          const isSharedAlbum = eb.or([
            eb.exists(
              eb
                .selectFrom('album_user as au')
                .whereRef('au.albumId', '=', 'album.id')
                .where('au.role', '!=', sql.lit(AlbumUserRole.Owner)),
            ),
            eb.exists(eb.selectFrom('shared_link').whereRef('shared_link.albumId', '=', 'album.id')),
          ]);
          return isShared ? isSharedAlbum : eb.not(isSharedAlbum);
        }),
      );
  }
  /** The albums a list shows one person: the base rule, minus `excludeIds`, inside `libraryScope`. */
  private buildListQuery(
    ownerId: string,
    options: { isOwned?: boolean; isShared?: boolean; excludeIds?: string[]; libraryScope?: LibraryViewScope },
  ) {
    return this.buildAlbumBaseQuery(ownerId, options)
      .$if(!!options.excludeIds?.length, (qb) => qb.where('album.id', 'not in', options.excludeIds!))
      .$if(!!options.libraryScope, (qb) =>
        qb.where((eb) =>
          eb.or([
            libraryScopePredicate(options.libraryScope!, 'album'),
            ...(options.libraryScope === LibraryScope.Personal
              ? [
                  eb.exists(
                    eb
                      .selectFrom('album_user')
                      .whereRef('album_user.albumId', '=', 'album.id')
                      .where('album_user.userId', '=', ownerId)
                      .where('album_user.role', '!=', AlbumUserRole.Owner),
                  ),
                ]
              : []),
          ]),
        ),
      );
  }
  /**
   * FL-1791: what the library rail draws for each album, in the same order as `getAll`, without the
   * members and shared links `getAll` reads for every album. `role` is the viewer's own.
   */
  @GenerateSql({ params: [DummyValue.UUID, { libraryScope: LibraryScope.Personal }] })
  getRail(ownerId: string, options: { excludeIds?: string[]; libraryScope?: LibraryViewScope } = {}) {
    return this.buildListQuery(ownerId, options)
      .select([
        'album.id',
        'album.albumName',
        'album.parentId',
        'album.kind',
        'album.icon',
        'album.color',
        'album.sortOrder',
        'album.isLocked',
        'album_user.role',
      ])
      .select((eb) =>
        eb
          .or([
            eb.exists(
              eb
                .selectFrom('album_user as au')
                .whereRef('au.albumId', '=', 'album.id')
                .where('au.userId', '!=', ownerId),
            ),
            eb.exists(eb.selectFrom('shared_link').whereRef('shared_link.albumId', '=', 'album.id')),
          ])
          .$castTo<boolean>()
          .as('shared'),
      )
      .orderBy('album.sortOrder', sql`asc nulls last`)
      .orderBy('album.createdAt', 'desc')
      .execute();
  }
  async getStatistics(
    ownerId: string,
    options: { libraryScope?: LibraryViewScope } = {},
  ): Promise<{ owned: number; shared: number; notShared: number }> {
    const isSharedAlbum = (eb: ExpressionBuilder<DB, 'album' | 'album_user'>) =>
      eb.or([
        eb.exists(
          eb
            .selectFrom('album_user as au')
            .whereRef('au.albumId', '=', 'album.id')
            .where('au.role', '!=', sql.lit(AlbumUserRole.Owner)),
        ),
        eb.exists(eb.selectFrom('shared_link').whereRef('shared_link.albumId', '=', 'album.id')),
      ]);
    const row = await this.buildListQuery(ownerId, options)
      .select((eb) => [
        eb.fn.countAll<number>().filterWhere('album_user.role', '=', sql.lit(AlbumUserRole.Owner)).as('owned'),
        eb.fn.countAll<number>().filterWhere(isSharedAlbum(eb)).as('shared'),
        eb.fn
          .countAll<number>()
          .filterWhere((eb) =>
            eb.and([eb('album_user.role', '=', sql.lit(AlbumUserRole.Owner)), eb.not(isSharedAlbum(eb))]),
          )
          .as('notShared'),
      ])
      .executeTakeFirstOrThrow();

    return {
      owned: Number(row.owned),
      shared: Number(row.shared),
      notShared: Number(row.notShared),
    };
  }
  @GenerateSql({ params: [DummyValue.UUID, { isOwned: true, isShared: true }] })
  async getAll(
    ownerId: string,
    options: {
      id?: string;
      isOwned?: boolean;
      isShared?: boolean;
      name?: string;
      /** FL-647: only albums whose name contains this text, ignoring case */
      search?: string;
      take?: number;
      /** albums to leave out before `take` applies (smart albums the person hid) */
      excludeIds?: string[];
      excludeLocked?: boolean;
      libraryScope?: LibraryViewScope;
    } = {},
  ): Promise<MapAlbumDto[]> {
    const rows = await this.buildListQuery(ownerId, options)
      .selectAll('album')
      .select(withAlbumUsers(ownerId))
      .select(withSharedLink)
      .$if(!!options.id, (qb) => qb.where('album.id', '=', options.id!))
      .$if(!!options.name, (qb) => qb.where('album.albumName', '=', options.name!))
      .$if(options.excludeLocked === true, (qb) => qb.where('album.isLocked', '=', false))
      .$if(!!options.search, (qb) =>
        qb.where(sql<boolean>`strpos(lower("album"."albumName"), lower(${options.search})) > 0`),
      )
      .orderBy('album.sortOrder', sql`asc nulls last`)
      .orderBy('album.createdAt', 'desc')
      .$if(!!options.take, (qb) => qb.limit(options.take!))
      .execute();
    const albums = rows;
    return albums.sort((left, right) => {
      if (left.sortOrder === null && right.sortOrder !== null) {
        return 1;
      }
      if (left.sortOrder !== null && right.sortOrder === null) {
        return -1;
      }
      return (left.sortOrder ?? 0) - (right.sortOrder ?? 0) || right.createdAt.getTime() - left.createdAt.getTime();
    });
  }
  /**
   * Top standalone albums for lightweight previews (e.g. Explore), ordered by `updatedAt` descending.
   * Uses the same visibility, scope, and exclusion semantics as `getAll` + `buildAlbumTree`: only
   * `AlbumKind.Album` rows whose parent is not a visible collection in the same directory.
   */
  @GenerateSql({ params: [DummyValue.UUID, { libraryScope: LibraryScope.Personal, limit: 6 }] })
  async getStandalone(
    ownerId: string,
    options: {
      excludeIds?: string[];
      libraryScope?: LibraryViewScope;
      limit: number;
    },
  ): Promise<MapAlbumDto[]> {
    return this.buildListQuery(ownerId, options)
      .selectAll('album')
      .select(withAlbumUsers(ownerId))
      .select(withSharedLink)
      .where('album.kind', '=', AlbumKind.Album)
      .where((eb) =>
        eb.or([
          eb('album.parentId', 'is', null),
          eb.not(
            eb.exists(
              eb
                .selectFrom('album as parent_album')
                .innerJoin('album_user as parent_user', (join) =>
                  join.onRef('parent_user.albumId', '=', 'parent_album.id').on('parent_user.userId', '=', ownerId),
                )
                .whereRef('parent_album.id', '=', 'album.parentId')
                .where('parent_album.deletedAt', 'is', null)
                .where('parent_album.kind', '=', AlbumKind.Collection)
                .$if(!!options.excludeIds?.length, (qb) => qb.where('parent_album.id', 'not in', options.excludeIds!))
                .$if(!!options.libraryScope, (qb) =>
                  qb.where((peb) =>
                    peb.or([
                      libraryScopePredicate(options.libraryScope!, 'parent_album'),
                      ...(options.libraryScope === LibraryScope.Personal
                        ? [peb('parent_user.role', '!=', AlbumUserRole.Owner)]
                        : []),
                    ]),
                  ),
                ),
            ),
          ),
        ]),
      )
      .orderBy('album.updatedAt', 'desc')
      .orderBy('album.id', 'desc')
      .limit(options.limit)
      .execute();
  }
  @GenerateSql({ params: [DummyValue.UUID, { isOwned: true, isShared: true }] })
  async getAllIds(
    ownerId: string,
    options: {
      isOwned?: boolean;
      isShared?: boolean;
    } = {},
  ): Promise<string[]> {
    const rows = await this.buildAlbumBaseQuery(ownerId, options)
      .select('album.id')
      .orderBy('album.createdAt', 'desc')
      .execute();
    return rows.map((r) => r.id);
  }
  /** FL-2070: also returns whose access to shared albums changed, to tell their open pages. */
  async restoreAll(userId: string): Promise<SubAlbumAccessChange[]> {
    return this.db.transaction().execute(async (tx) => {
      await lockAlbumHierarchy(tx);
      const restored = await tx
        .updateTable('album')
        .set({ deletedAt: null })
        .where(isAlbumOwned(userId))
        // FL-1298: a merged-away album stays gone until its merge is undone or purged.
        .where(({ not, exists, selectFrom }) =>
          not(
            exists(
              selectFrom('album_change')
                .innerJoin('album_change_run', 'album_change_run.id', 'album_change.runId')
                .select('album_change.runId')
                .whereRef('album_change.albumId', '=', 'album.id')
                .where('album_change.kind', '=', ALBUM_CHANGE_SOFT_DELETED)
                .where('album_change_run.status', '!=', AlbumChangeRunStatus.Undone),
            ),
          ),
        )
        .returning('album.id')
        .execute();
      const ids = restored.map(({ id }) => id);
      // the albums in a restored space, and a restored album that is in somebody's space
      const toReconcile = new Set([...ids, ...(await this.getAlbumIdsInSpaces(tx, ids))]);
      const changes: SubAlbumAccessChange[] = [];
      for (const id of toReconcile) {
        changes.push(...(await reconcileSubAlbumAccess(tx, id)));
      }
      return changes;
    });
  }
  async softDeleteAll(userId: string): Promise<SubAlbumAccessChange[]> {
    return this.db.transaction().execute(async (tx) => {
      await lockAlbumHierarchy(tx);
      // Match derivative publication's album order before the bulk update acquires any row locks.
      const albums = await tx
        .selectFrom('album')
        .select('id')
        .where(isAlbumOwned(userId))
        .orderBy('id')
        .forNoKeyUpdate()
        .execute();
      await tx
        .updateTable('album')
        .set({ deletedAt: new Date() })
        .where('id', '=', anyUuid(albums.map(({ id }) => id)))
        .execute();
      const inSpaces = await this.getAlbumIdsInSpaces(
        tx,
        albums.map(({ id }) => id),
      );
      const changes: SubAlbumAccessChange[] = [];
      for (const id of inSpaces) changes.push(...(await reconcileSubAlbumAccess(tx, id)));
      return changes;
    });
  }
  async deleteAll(userId: string): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      await lockAlbumHierarchy(tx);
      const albums = await tx.selectFrom('album').select('id').where(isAlbumOwned(userId)).execute();
      const inSpaces = await this.getAlbumIdsInSpaces(
        tx,
        albums.map(({ id }) => id),
      );
      await this.smartAlbums.deleteAlbums(
        albums.map(({ id }) => id),
        tx,
      );
      await this.smartAlbums.deleteOwner(userId, tx);
      await this.deletePositions({ albumIds: albums.map(({ id }) => id), userId }, tx);
      await this.deleteCoverFollowsNewest(
        albums.map(({ id }) => id),
        tx,
      );
      await tx.deleteFrom('album').where(isAlbumOwned(userId)).execute();
      for (const id of inSpaces) await reconcileSubAlbumAccess(tx, id);
    });
  }
  /** FL-2070: the albums in any of these spaces, whose view access ends when the space goes. */
  private async getAlbumIdsInSpaces(tx: Kysely<DB>, spaceIds: string[]): Promise<string[]> {
    const rows = await tx
      .selectFrom('shared_space_album')
      .select('linkedAlbumId')
      .distinct()
      .where('albumId', '=', anyUuid(spaceIds))
      .where('includeSubAlbums', 'is not', null)
      .execute();
    return rows.map(({ linkedAlbumId }) => linkedAlbumId);
  }
  @GenerateSql({ params: [[DummyValue.UUID]] })
  @Chunked()
  async removeAssetsFromAll(assetIds: string[]): Promise<void> {
    if (assetIds.length === 0) {
      return;
    }
    const execute = async (tx: Kysely<DB>) => {
      const albums = await tx.selectFrom('album_asset').select('albumId').where('assetId', 'in', assetIds).execute();
      const repository = new AlbumRepository(tx);
      await repository.withMembershipWrite(
        albums.map(({ albumId }) => albumId),
        async () => {
          const removed = await tx
            .deleteFrom('album_asset')
            .where('assetId', 'in', assetIds)
            .returning(['albumId', 'assetId'])
            .execute();
          await repository.invalidateSourceMemberships(removed);
        },
      );
    };
    await (this.db.isTransaction ? execute(this.db) : this.db.transaction().execute(execute));
  }
  @Chunked({ paramIndex: 1 })
  async removeAssetIds(albumId: string, assetIds: string[]): Promise<void> {
    if (assetIds.length === 0) {
      return;
    }

    await this.withMembershipWrite([albumId], async (tx) => {
      const removed = await tx
        .deleteFrom('album_asset')
        .where('albumId', '=', albumId)
        .where('assetId', 'in', assetIds)
        .returning('assetId')
        .execute();
      await new AlbumRepository(tx).invalidateSourceMemberships(removed.map(({ assetId }) => ({ albumId, assetId })));
    });
  }

  /** Only actual removals end source ownership. A future manual re-add is a new membership. */
  private async invalidateSourceMemberships(removed: { albumId: string; assetId: string }[]): Promise<void> {
    if (removed.length === 0) {
      return;
    }
    await sql`DELETE FROM public.album_source_asset provenance
      USING public.album_source_link link,
        unnest(${removed.map(({ albumId }) => albumId)}::uuid[], ${removed.map(({ assetId }) => assetId)}::uuid[])
          AS removed("albumId", "assetId")
      WHERE provenance."linkId" = link.id AND link."albumId" = removed."albumId"
        AND provenance."assetId" = removed."assetId"`.execute(this.db);
    await sql`UPDATE public.icloud_membership provenance SET "addedBySync"=false
      FROM unnest(${removed.map(({ albumId }) => albumId)}::uuid[], ${removed.map(({ assetId }) => assetId)}::uuid[])
        AS removed("albumId", "assetId")
      WHERE provenance."albumId"=removed."albumId" AND provenance."assetId"=removed."assetId"`.execute(this.db);
  }
  /**
   * Get asset IDs for the given album ID.
   *
   * @param albumId Album ID to get asset IDs for.
   * @param assetIds Optional list of asset IDs to filter on.
   * @returns Set of Asset IDs for the given album ID.
   */
  /**
   * Items in locked albums that the album's owner owns and that are not locked yet, trashed ones included:
   * what a locked album still has to lock. Reads the lock state as it is now, so a caller that has just
   * added items sees a lock turned on meanwhile. Narrowed to one album and to some items when given; in
   * item order, after `afterAssetId` when given, so a sweep can page past items it could not lock.
   */
  @GenerateSql({
    params: [{ albumId: DummyValue.UUID, assetIds: [DummyValue.UUID], afterAssetId: DummyValue.UUID, limit: 1000 }],
  })
  getUnlockedItemsInLockedAlbums({
    albumId,
    assetIds,
    afterAssetId,
    limit,
  }: { albumId?: string; assetIds?: string[]; afterAssetId?: string; limit?: number } = {}): Promise<
    { assetId: string; ownerId: string }[]
  > {
    return this.db
      .selectFrom('album')
      .innerJoin('album_user', (join) =>
        join.onRef('album_user.albumId', '=', 'album.id').on('album_user.role', '=', AlbumUserRole.Owner),
      )
      .innerJoin('album_asset', 'album_asset.albumId', 'album.id')
      .innerJoin('asset', (join) =>
        join.onRef('asset.id', '=', 'album_asset.assetId').onRef('asset.ownerId', '=', 'album_user.userId'),
      )
      .select(['album_asset.assetId', 'asset.ownerId'])
      .distinct()
      .where('album.isLocked', '=', true)
      .where('album.deletedAt', 'is', null)
      .where(isNotLocked())
      .$if(albumId !== undefined, (qb) => qb.where('album.id', '=', albumId!))
      .$if(assetIds !== undefined, (qb) => qb.where('album_asset.assetId', 'in', assetIds!))
      .$if(afterAssetId !== undefined, (qb) => qb.where('album_asset.assetId', '>', afterAssetId!))
      .orderBy('album_asset.assetId')
      .$if(limit !== undefined, (qb) => qb.limit(limit!))
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID, [DummyValue.UUID]] })
  @ChunkedSet({ paramIndex: 1 })
  async getAssetIds(albumId: string, assetIds: string[]): Promise<Set<string>> {
    if (assetIds.length === 0) {
      return new Set();
    }
    return this.db
      .selectFrom('album_asset')
      .selectAll()
      .where('album_asset.albumId', '=', albumId)
      .where('album_asset.assetId', 'in', assetIds)
      .execute()
      .then((results) => new Set(results.map(({ assetId }) => assetId)));
  }
  @GenerateSql({ params: [DummyValue.UUID, [DummyValue.UUID]] })
  async addAssetIds(albumId: string, assetIds: string[]): Promise<void> {
    await this.addAssetIdsReturning(albumId, assetIds);
  }

  /** Return only memberships this insertion actually created, including their exact generations. */
  async addAssetIdsReturning(albumId: string, assetIds: string[]): Promise<{ assetId: string; updateId: string }[]> {
    if (assetIds.length === 0) {
      return [];
    }

    return this.withMembershipWrite([albumId], async (tx) => {
      const added = await tx
        .insertInto('album_asset')
        .expression((eb) =>
          eb.selectFrom(dummy).select([asUuid(albumId).as('albumId'), sql`unnest(${assetIds}::uuid[])`.as('assetId')]),
        )
        .onConflict((oc) => oc.doNothing())
        .returning(['assetId', 'updateId'])
        .execute();
      // FL-1986: what joins a Boards album follows "Show Boards albums in Photos"
      const owner = await tx
        .selectFrom('album_user')
        .select('userId')
        .where('albumId', '=', albumId)
        .where('role', '=', AlbumUserRole.Owner)
        .executeTakeFirst();
      if (owner) await showBoardsItemsInPhotos(tx, owner.userId, assetIds);
      return added;
    });
  }
  @GenerateSql({
    params: [
      { albumName: DummyValue.STRING },
      [],
      [{ userId: DummyValue.UUID, role: AlbumUserRole.Owner }, DummyValue.UUID],
    ],
  })
  async create(
    album: Insertable<AlbumTable>,
    assetIds: string[],
    albumUsers: AlbumUserCreateDto[],
    authUserId: string,
  ) {
    if (albumUsers.every((u) => u.role !== AlbumUserRole.Owner)) {
      throw new Error('Album must have an owner');
    }
    const userIds = albumUsers.map((u) => u.userId);
    const roles = albumUsers.map((u) => u.role);
    const execute = async (tx: Kysely<DB>) => {
      // FL-1986: with "Show Boards albums in Photos" on, a new Boards album is in Photos from the start. The
      // setting is read after a save of it in flight, never beside it.
      const ownerId = albumUsers.find((u) => u.role === AlbumUserRole.Owner)!.userId;
      if (album.libraryScope === LibraryScope.Design) await holdBoardsPreference(tx, ownerId);
      // an album on its own is under no other, so it waits for nobody's album moves (FL-2202)
      if (album.parentId) await lockAlbumHierarchy(tx);
      await assertAlbumDepth(tx, album.parentId, 1);
      const values =
        album.libraryScope === LibraryScope.Design && (await showsBoardsInPhotos(tx, ownerId))
          ? { ...album, libraryScope: LibraryScope.Both }
          : album;
      const result = await tx
        .with('album', (db) => db.insertInto('album').values(values).returningAll())
        .with('album_user', (db) =>
          db
            .insertInto('album_user')
            .expression((eb) =>
              eb
                .selectFrom('album')
                .select(({ ref }) => [
                  ref('album.id').as('albumId'),
                  sql`unnest(${userIds}::uuid[])`.as('userId'),
                  sql`unnest(array[${sql.join(roles)}]::album_user_role_enum[])`.as('role'),
                ]),
            )
            .returning(['album_user.albumId', 'album_user.userId', 'album_user.role']),
        )
        .with('album_asset', (db) =>
          db
            .insertInto('album_asset')
            .expression((eb) =>
              eb
                .selectFrom('album')
                .select(({ ref }) => [ref('album.id').as('albumId'), sql`unnest(${assetIds}::uuid[])`.as('assetId')]),
            )
            .onConflict((oc) => oc.doNothing())
            .returning(['album_asset.albumId', 'album_asset.assetId']),
        )
        .selectFrom('album')
        .selectAll('album')
        .select(withAlbumUsers(authUserId))
        .select(withAssets({ withAssets: true }))
        .$narrowType<{
          assets: NotNull;
        }>()
        .executeTakeFirstOrThrow();
      // Closure table: every album is its own ancestor.
      await tx.insertInto('album_closure').values({ id_ancestor: result.id, id_descendant: result.id }).execute();
      await showBoardsItemsInPhotos(tx, ownerId, assetIds);
      // If parented, copy every ancestor of the parent to be an ancestor of this new node.
      if (result.parentId) {
        const newId = result.id;
        await tx
          .insertInto('album_closure')
          .columns(['id_ancestor', 'id_descendant'])
          .expression(
            tx
              .selectFrom('album_closure')
              .where('id_descendant', '=', result.parentId)
              .select(['id_ancestor', sql<string>`${newId}::uuid`.as('id_descendant')]),
          )
          .execute();
        // FL-2068: people the album above was shared with, sub-albums included, get this one too
        await reconcileSubAlbumAccess(tx, newId);
      }
      return result;
    };
    return this.db.isTransaction ? execute(this.db) : this.db.transaction().execute(execute);
  }
  update(id: string, album: Updateable<AlbumTable>, authUserId: string) {
    return this.db.transaction().execute(async (tx) => {
      if (album.isLocked !== undefined) {
        await lockAlbumHierarchy(tx);
      }
      const result = await tx
        .updateTable('album')
        .set(album)
        .where('album.id', '=', id)
        .returningAll('album')
        .returning(withSharedLink)
        .returning(withAlbumUsers(authUserId))
        .executeTakeFirstOrThrow();
      if (album.isLocked !== undefined) {
        // FL-2068: a Locked album, and what is below it, is not shared by an album above
        await reconcileSubAlbumAccess(tx, id);
      }
      return result;
    });
  }

  /** Caller holds the album row fence; a source name can only replace the last followed name. */
  async updateSourceName(id: string, expectedName: string, albumName: string): Promise<boolean> {
    const result = await this.db
      .updateTable('album')
      .set({ albumName })
      .where('id', '=', id)
      .where('albumName', '=', expectedName)
      .where('deletedAt', 'is', null)
      .returning('id')
      .executeTakeFirst();
    return !!result;
  }

  async delete(id: string): Promise<AlbumDeletion> {
    return this.db.transaction().execute(async (tx) => {
      await lockAlbumHierarchy(tx);
      return this.deleteIn(tx, id);
    });
  }
  async deleteFailedClassificationAlbum(id: string, ownerId: string): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      await lockAlbumHierarchy(tx);
      const album = await tx
        .selectFrom('album')
        .select('id')
        .where('id', '=', id)
        .where(isAlbumOwned(ownerId))
        .forUpdate()
        .executeTakeFirst();
      if (!album) return;
      // The row lock waits for an uncertain rule insert's foreign-key lock before this fresh read.
      const rule = await tx.selectFrom('classification_rule').select('id').where('albumId', '=', id).executeTakeFirst();
      if (!rule) await this.deleteIn(tx, id);
    });
  }
  /** Kept for existing callers; every album deletion now preserves children. */
  async deleteCollection(id: string): Promise<AlbumDeletion> {
    return this.delete(id);
  }

  async deleteIn(tx: Transaction<DB>, id: string): Promise<AlbumDeletion> {
    const album = await tx.selectFrom('album').select('parentId').where('id', '=', id).forUpdate().executeTakeFirst();
    if (!album) return { access: [], childIds: [] };
    const changes: SubAlbumAccessChange[] = [];
    const children = await tx.selectFrom('album').select('id').where('parentId', '=', id).forUpdate().execute();
    for (const child of children) {
      // nobody moved the child itself: a partner's copy of it goes on following its source (FL-2203)
      changes.push(...(await this.reparentIn(tx, child.id, album.parentId, undefined, { following: true })));
    }
    await this.smartAlbums.deleteAlbums([id], tx);
    await this.deletePositions({ albumIds: [id] }, tx);
    await this.deleteCoverFollowsNewest([id], tx);
    const inSpace = await this.getAlbumIdsInSpaces(tx, [id]);
    await tx.deleteFrom('album').where('id', '=', id).execute();
    for (const albumId of inSpace) changes.push(...(await reconcileSubAlbumAccess(tx, albumId)));
    return { access: changes, childIds: children.map((child) => child.id) };
  }
  /**
   * FL-52: forget custom-order rows for deleted albums, or for a deleted person. Cleanup never
   * blocks the delete itself: while the fork schema is not writable (a handoff runs) the rows are
   * left, and reading the order ignores albums nobody can see any more.
   */
  private async deletePositions(
    {
      albumIds = [],
      userId,
    }: {
      albumIds?: string[];
      userId?: string;
    },
    tx: Transaction<DB>,
  ): Promise<void> {
    if (albumIds.length === 0 && !userId) {
      return;
    }
    await sql`
      DELETE FROM public.album_position
      WHERE "albumId" = ANY(${albumIds}::uuid[]) OR "userId" = ${userId ?? null}::uuid
    `.execute(tx);
  }
  /**
   * FL-83: forget "cover follows the newest item" for deleted albums. Like `deletePositions`, cleanup
   * never blocks the delete; a row whose album is gone is never read.
   */
  private async deleteCoverFollowsNewest(albumIds: string[], tx: Transaction<DB>): Promise<void> {
    if (albumIds.length === 0) {
      return;
    }
    await sql`
      DELETE FROM public.album_cover_follows_newest WHERE "albumId" = ANY(${albumIds}::uuid[])
    `.execute(tx);
  }
  @GenerateSql({ params: [DummyValue.UUID] })
  async getDescendantIds(id: string): Promise<Set<string>> {
    const rows = await this.db
      .selectFrom('album_closure')
      .select('id_descendant')
      .where('id_ancestor', '=', id)
      .where('id_descendant', '!=', id)
      .execute();
    return new Set(rows.map((r) => r.id_descendant));
  }
  /** Direct children only (albums whose parent is `id`), in display order. */
  @GenerateSql({ params: [DummyValue.UUID] })
  async getChildIds(id: string): Promise<string[]> {
    const rows = await this.db
      .selectFrom('album')
      .select('id')
      .where('parentId', '=', id)
      .where('deletedAt', 'is', null)
      .orderBy('sortOrder', sql`asc nulls last`)
      .orderBy('createdAt', 'desc')
      .execute();
    return rows.map((row) => row.id);
  }
  @GenerateSql({ params: [DummyValue.UUID] })
  async getAncestorIds(id: string): Promise<string[]> {
    const rows = await this.db
      .selectFrom('album_closure')
      .select('id_ancestor')
      .where('id_descendant', '=', id)
      .where('id_ancestor', '!=', id)
      .execute();
    return rows.map((r) => r.id_ancestor);
  }
  @GenerateSql({ params: [DummyValue.UUID] })
  async getDescendantCount(id: string): Promise<number> {
    const row = await this.db
      .selectFrom('album_closure')
      .select((eb) => sql<number>`${eb.fn.count('id_descendant')}::int`.as('count'))
      .where('id_ancestor', '=', id)
      .where('id_descendant', '!=', id)
      .executeTakeFirstOrThrow();
    return row.count;
  }
  /**
   * Move an album (and its entire subtree) to a new parent. Closure-table rewrite
   * uses the standard two-step algorithm:
   *   1. Delete all ancestor->descendant rows where the descendant is in the moving
   *      subtree but the ancestor is NOT (clears stale paths from the old parent chain).
   *   2. If newParentId is set, insert a row for every (oldParentAncestor, subtreeNode)
   *      pair so the subtree picks up the new chain.
   * Self-rows are preserved by step 1 (subtree ancestors are also subtree descendants).
   *
   * Cycle prevention is atomic: the descendant check below runs inside the same
   * transaction as the parent update, reading `album_closure` under the
   * transaction's snapshot. This closes the TOCTOU window that existed when the
   * caller checked descendants in a separate statement before calling reparent.
   * The DB-level `album_parent_cycle_check` trigger (migration 2100000000020) is
   * the final backstop and will abort the transaction if a concurrent writer
   * still manages to introduce a cycle.
   */
  async reparent(
    id: string,
    newParentId: string | null,
    expectedParentId?: string | null,
  ): Promise<SubAlbumAccessChange[]> {
    return this.db.transaction().execute((tx) => this.reparentIn(tx, id, newParentId, expectedParentId));
  }
  /**
   * FL-2203: moves a partner's album copy to where `findParentId` says its source's place is, unless its owner
   * arranged it themselves: then the answer is undefined. `parentIds` is empty when it was already there. Takes the
   * hierarchy lock before the origin row, as every other move does.
   */
  async followParent(
    id: string,
    findParentId: (tx: Transaction<DB>) => Promise<string | null>,
  ): Promise<{ parentIds: string[]; access: SubAlbumAccessChange[] } | undefined> {
    return this.db.transaction().execute(async (tx) => {
      await lockAlbumHierarchy(tx);
      const { rows } = await sql<{ parentId: string | null }>`
        SELECT album."parentId" FROM public.album_origin origin JOIN album ON album.id = origin."albumId"
        WHERE origin."albumId" = ${id}::uuid AND origin.following AND album."deletedAt" IS NULL
          AND NOT (${AlbumOriginField.Parent} = ANY(origin."overriddenFields"))
        FOR UPDATE OF origin
      `.execute(tx);
      if (!rows[0]) {
        return;
      }
      const previous = rows[0].parentId;
      const parentId = await findParentId(tx);
      if (parentId === previous) {
        return { parentIds: [], access: [] };
      }
      const access = await this.reparentIn(tx, id, parentId, undefined, { following: true });
      return { parentIds: [previous, parentId].filter((parent): parent is string => !!parent), access };
    });
  }
  async reparentIn(
    tx: Transaction<DB>,
    id: string,
    newParentId: string | null,
    expectedParentId?: string | null,
    /** FL-2203: a partner copy moving because its source did, not because somebody moved it. */
    { following = false }: { following?: boolean } = {},
  ): Promise<SubAlbumAccessChange[]> {
    await lockAlbumHierarchy(tx);
    if (newParentId === id) throw new BadRequestException('An album cannot be its own parent');
    if (expectedParentId !== undefined) {
      // FL-52: a move made from an outdated directory (the album was moved elsewhere since the
      // client loaded it) is refused rather than silently undoing the other change.
      const current = await tx
        .selectFrom('album')
        .select('parentId')
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!current || current.parentId !== expectedParentId) {
        throw new ConflictException('The album was moved since the directory was loaded');
      }
    }
    const _subtree = await tx
      .selectFrom('album_closure')
      .select('id_descendant')
      .where('id_ancestor', '=', id)
      .execute();
    if (newParentId !== null) {
      const cycle = await tx
        .selectFrom('album_closure')
        .select('id_descendant')
        .where('id_ancestor', '=', id)
        .where('id_descendant', '=', newParentId)
        .where('id_descendant', '!=', id)
        .executeTakeFirst();
      if (cycle) {
        throw new BadRequestException('Cannot move an album under one of its own descendants');
      }
    }
    const { rows: heights } = await sql<{ height: number }>`
      SELECT count(*)::int AS height FROM album_closure
      WHERE id_ancestor IN (SELECT id_descendant FROM album_closure WHERE id_ancestor = ${id}::uuid)
      GROUP BY id_descendant ORDER BY height DESC LIMIT 1
    `.execute(tx);
    await assertAlbumDepth(tx, newParentId, heights[0]?.height ?? 1);
    await tx.updateTable('album').set({ parentId: newParentId }).where('id', '=', id).execute();
    if (!following) {
      // every other move is the copy owner's own arrangement, however it was made: it stops following
      await sql`
        UPDATE public.album_origin SET "overriddenFields" = array_append("overriddenFields", ${AlbumOriginField.Parent})
        WHERE "albumId" = ${id}::uuid AND NOT (${AlbumOriginField.Parent} = ANY("overriddenFields"))
      `.execute(tx);
    }
    await tx
      .deleteFrom('album_closure')
      .where('id_descendant', 'in', (eb) =>
        eb.selectFrom('album_closure as sub').select('sub.id_descendant').where('sub.id_ancestor', '=', id),
      )
      .where('id_ancestor', 'not in', (eb) =>
        eb.selectFrom('album_closure as sub2').select('sub2.id_descendant').where('sub2.id_ancestor', '=', id),
      )
      .execute();
    if (newParentId !== null) {
      await tx
        .insertInto('album_closure')
        .columns(['id_ancestor', 'id_descendant'])
        .expression(
          tx
            .selectFrom('album_closure as supertree')
            .innerJoin('album_closure as subtree', (j) => j.onTrue())
            .where('supertree.id_descendant', '=', newParentId)
            .where('subtree.id_ancestor', '=', id)
            .select(['supertree.id_ancestor as id_ancestor', 'subtree.id_descendant as id_descendant']),
        )
        .execute();
    }
    // FL-2068: access that came from an album above follows the move
    return reconcileSubAlbumAccess(tx, id);
  }
  /**
   * FL-52: the custom order one person gave their album directory, as album id → position. Only
   * that person's rows are read; an album they can no longer see is simply never looked up.
   */
  @GenerateSql({ params: [DummyValue.UUID] })
  async getPositions(userId: string): Promise<Map<string, number>> {
    const { rows } = await sql<{
      albumId: string;
      position: number;
    }>`
      SELECT "albumId"::text AS "albumId", position
      FROM public.album_position
      WHERE "userId" = ${userId}::uuid
    `.execute(this.db);
    return new Map(rows.map(({ albumId, position }) => [albumId, position]));
  }
  /**
   * FL-52: saves one group of the person's directory in the given order (index = position).
   * Organization only — no album, membership or access row is touched. Like every fork-owned
   * writer, it refuses while the fork schema is not writable or a handoff runs.
   */
  async setPositions(userId: string, albumIds: string[], validate?: (visible: DirectoryItem[]) => void): Promise<void> {
    if (albumIds.length === 0) {
      return;
    }
    await this.db.transaction().execute(async (tx) => {
      await lockAlbumHierarchy(tx);
      if (validate) {
        // Everything the person can see, as it is now, locked until the order is written.
        const rows = await tx
          .selectFrom('album')
          .innerJoin('album_user', (join) =>
            join.onRef('album_user.albumId', '=', 'album.id').on('album_user.userId', '=', userId),
          )
          .where('album.deletedAt', 'is', null)
          .select([
            'album.id',
            'album.icon',
            'album.parentId',
            'album.sortOrder',
            'album.kind',
            'album.libraryScope',
            'album_user.role',
          ])
          .modifyEnd(sql`FOR SHARE OF album`)
          .execute();
        validate(rows);
      }
      await sql`
        INSERT INTO public.album_position ("userId", "albumId", position)
        SELECT ${userId}::uuid, ordered.id, (ordered.ordinality - 1)::integer
        FROM unnest(${albumIds}::uuid[]) WITH ORDINALITY AS ordered(id, ordinality)
        ON CONFLICT ("userId", "albumId")
        DO UPDATE SET position = excluded.position, "updatedAt" = clock_timestamp()
      `.execute(tx);
    });
  }
  @Chunked({ chunkSize: 30_000 })
  async addAssetIdsToAlbums(
    values: {
      albumId: string;
      assetId: string;
    }[],
  ): Promise<void> {
    if (values.length === 0) {
      return;
    }
    await this.withMembershipWrite(
      values.map(({ albumId }) => albumId),
      async (tx) => {
        await tx
          .insertInto('album_asset')
          .values(values)
          // Allow idempotent album sync without failing on existing album memberships.
          .onConflict((oc) => oc.columns(['albumId', 'assetId']).doNothing())
          .execute();
      },
    );
  }

  /**
   * FL-838: one library's folder albums take their folders' photos. `add` puts each folder's photos (see
   * `isFolderPhoto`) in its album, each only once (`library_folder_album_asset` remembers it), so a photo the owner
   * took out stays out; `remove` takes out of an album the items of its folder whose file is gone (offline) and
   * forgets them, so they join again if their file comes back. Nothing else an album holds is touched, so photos the
   * owner put in by hand stay. Returns the memberships made and ended.
   */
  @GenerateSql({
    params: [
      DummyValue.UUID,
      [{ folderPath: DummyValue.STRING, albumId: DummyValue.UUID }],
      [{ folderPath: DummyValue.STRING, albumId: DummyValue.UUID }],
    ],
  })
  async syncFolderMemberships(
    libraryId: string,
    add: { albumId: string; assetId: string }[],
    remove: { folderPath: string; albumId: string }[],
    stale?: { members: { folderPath: string; albumId: string }[]; albumIds: string[] },
  ): Promise<{ added: { albumId: string; assetId: string }[]; removed: { albumId: string; assetId: string }[] }> {
    const albumIds = [...[...add, ...remove].map(({ albumId }) => albumId), ...(stale?.albumIds ?? [])];
    if (albumIds.length === 0) {
      return { added: [], removed: [] };
    }
    return this.withMembershipWrite(albumIds, async (tx, repository) => {
      const added =
        add.length === 0
          ? []
          : (
              await sql<{ albumId: string; assetId: string }>`
                WITH seen AS (
                  INSERT INTO library_folder_album_asset ("folderAlbumId", "assetId")
                  SELECT link.id, asset.id
                  FROM unnest(${add.map(({ albumId }) => albumId)}::uuid[], ${add.map(({ assetId }) => assetId)}::uuid[])
                    AS pair("albumId", "assetId")
                  JOIN library_folder_album link
                    ON link."albumId" = pair."albumId" AND link."libraryId" = ${asUuid(libraryId)}
                  JOIN asset ON asset.id = pair."assetId"
                  WHERE asset."libraryId" = ${asUuid(libraryId)} AND ${isFolderPhoto('asset')}
                  ON CONFLICT DO NOTHING
                  RETURNING "folderAlbumId", "assetId"
                )
                INSERT INTO album_asset ("albumId", "assetId")
                SELECT link."albumId", seen."assetId"
                FROM seen
                JOIN library_folder_album link ON link.id = seen."folderAlbumId"
                ON CONFLICT DO NOTHING
                RETURNING "albumId", "assetId"`.execute(tx)
            ).rows;
      const removed =
        remove.length === 0
          ? []
          : (
              await sql<{ albumId: string; assetId: string }>`
                DELETE FROM album_asset member
                USING asset,
                  unnest(${remove.map(({ folderPath }) => folderPath)}::text[], ${remove.map(({ albumId }) => albumId)}::uuid[])
                    AS folder(path, "albumId")
                WHERE member."assetId" = asset.id AND member."albumId" = folder."albumId"
                  AND asset."libraryId" = ${asUuid(libraryId)} AND asset."isOffline" = true
                  AND folder.path = ${folderOf('asset')}
                RETURNING member."albumId", member."assetId"`.execute(tx)
            ).rows;
      // FL-1837: a photo the sync put in an album whose folder no longer joins it (the rules changed) comes out of it
      if (stale && stale.albumIds.length > 0) {
        const { rows } = await sql<{ albumId: string; assetId: string }>`
          WITH gone AS (
            DELETE FROM library_folder_album_asset seen
            USING library_folder_album link, asset
            WHERE seen."folderAlbumId" = link.id AND asset.id = seen."assetId"
              AND link."libraryId" = ${asUuid(libraryId)} AND link."albumId" = ANY(${stale.albumIds}::uuid[])
              AND NOT EXISTS (
                SELECT 1
                FROM unnest(${stale.members.map(({ folderPath }) => folderPath)}::text[], ${stale.members.map(({ albumId }) => albumId)}::uuid[])
                  AS folder(path, "albumId")
                WHERE folder."albumId" = link."albumId" AND folder.path = ${folderOf('asset')}
              )
            RETURNING link."albumId", seen."assetId"
          )
          DELETE FROM album_asset member
          USING gone
          WHERE member."albumId" = gone."albumId" AND member."assetId" = gone."assetId"
          RETURNING member."albumId", member."assetId"`.execute(tx);
        removed.push(...rows);
      }
      if (removed.length > 0) {
        await sql`
          DELETE FROM library_folder_album_asset seen
          USING library_folder_album link,
            unnest(${removed.map(({ albumId }) => albumId)}::uuid[], ${removed.map(({ assetId }) => assetId)}::uuid[])
              AS gone("albumId", "assetId")
          WHERE seen."folderAlbumId" = link.id AND link."albumId" = gone."albumId" AND seen."assetId" = gone."assetId"`.execute(
          tx,
        );
      }
      await repository.invalidateSourceMemberships(removed);
      return { added, removed };
    });
  }

  /**
   * FL-1837: the folder photos the sync has not yet put in their album (`folders` names the folders whose photos join
   * each album), read once per sync without locking any album; `syncFolderMemberships` then adds them in batches.
   */
  @GenerateSql({ params: [DummyValue.UUID, [{ folderPath: DummyValue.STRING, albumId: DummyValue.UUID }]] })
  async getFolderPhotosToAdd(
    libraryId: string,
    folders: { folderPath: string; albumId: string }[],
  ): Promise<{ albumId: string; assetId: string }[]> {
    if (folders.length === 0) {
      return [];
    }
    const { rows } = await sql<{ albumId: string; assetId: string }>`
      SELECT folder."albumId", asset.id AS "assetId"
      FROM asset
      JOIN unnest(${folders.map(({ folderPath }) => folderPath)}::text[], ${folders.map(({ albumId }) => albumId)}::uuid[])
        AS folder(path, "albumId") ON folder.path = ${folderOf('asset')}
      JOIN library_folder_album link ON link."albumId" = folder."albumId" AND link."libraryId" = ${asUuid(libraryId)}
      WHERE asset."libraryId" = ${asUuid(libraryId)} AND ${isFolderPhoto('asset')}
        AND NOT EXISTS (
          SELECT 1 FROM library_folder_album_asset seen WHERE seen."folderAlbumId" = link.id AND seen."assetId" = asset.id
        )`.execute(this.db);
    return rows;
  }

  /** FL-1837: which of these albums someone besides their owner can see, by invitation or a shared link. */
  @GenerateSql({ params: [[DummyValue.UUID]] })
  async getSharedAlbumIds(albumIds: string[]): Promise<Set<string>> {
    if (albumIds.length === 0) {
      return new Set();
    }
    const rows = await this.db
      .selectFrom('album')
      .select('album.id')
      .where('album.id', '=', anyUuid(albumIds))
      .where((eb) =>
        eb.or([
          eb.exists(
            eb
              .selectFrom('album_user')
              .whereRef('album_user.albumId', '=', 'album.id')
              .where('album_user.role', '!=', AlbumUserRole.Owner),
          ),
          eb.exists(eb.selectFrom('shared_link').whereRef('shared_link.albumId', '=', 'album.id')),
        ]),
      )
      .execute();
    return new Set(rows.map(({ id }) => id));
  }

  /**
   * FL-1838: the folder link behind an album made from a folder, with its own folder choices and its library's, for
   * whoever may read the album. Null when the album was not made from a folder.
   */
  @GenerateSql({ params: [DummyValue.UUID] })
  getFolderAlbumLink(albumId: string) {
    return this.db
      .selectFrom('library_folder_album')
      .innerJoin('library', 'library.id', 'library_folder_album.libraryId')
      .select([
        'library_folder_album.id',
        'library_folder_album.albumId',
        'library_folder_album.libraryId',
        'library_folder_album.folderPath',
        'library_folder_album.displayChoices',
        'library.name as libraryName',
        'library.ownerId as libraryOwnerId',
        'library.folderAlbumDisplay as libraryDisplay',
      ])
      .where('library_folder_album.albumId', '=', asUuid(albumId))
      .where('library.deletedAt', 'is', null)
      .executeTakeFirst();
  }

  /** FL-1838: the album's items that are not in the trash, each with the folder inside the album's folder holding it. */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.STRING] })
  getFolderAlbumItems(albumId: string, folderPath: string, viewer: VersionViewer = {}) {
    // FL-1841: Locked items take part in the versions too; each read decides who may see them
    return this.db
      .selectFrom('album_asset')
      .innerJoin('asset', 'asset.id', 'album_asset.assetId')
      .select([
        'asset.id',
        'asset.ownerId',
        'asset.originalFileName',
        'asset.fileCreatedAt as takenAt',
        subfolderSql(folderPath).as('folder'),
        sql<boolean>`asset.type = 'VIDEO'`.as('isVideo'),
        isLocked('asset').as('isLocked'),
        versionVisibleTo('asset', viewer).as('visible'),
      ])
      .where('album_asset.albumId', '=', asUuid(albumId))
      .where('asset.deletedAt', 'is', null)
      .where('asset.isOffline', '=', false)
      .where('asset.visibility', 'in', [AssetVisibility.Timeline, AssetVisibility.Archive])
      .where('asset.type', 'in', [AssetType.Image, AssetType.Video])
      .execute();
  }

  /**
   * FL-1838: the folder albums made for folders directly inside this album's folder (FL-1837's "album inside"), with
   * how many items each holds and its cover.
   */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID, DummyValue.STRING] })
  getFolderAlbumChildren(albumId: string, libraryId: string, folderPath: string) {
    const prefix = folderPath === '/' ? '/' : `${folderPath}/`;
    return this.db
      .selectFrom('library_folder_album')
      .innerJoin('album', 'album.id', 'library_folder_album.albumId')
      .select((eb) => [
        'library_folder_album.albumId',
        'library_folder_album.folderPath',
        'album.albumThumbnailAssetId as coverAssetId',
        eb
          .selectFrom('album_asset')
          .select((eb) => eb.fn.countAll<number>().as('count'))
          .whereRef('album_asset.albumId', '=', 'album.id')
          .as('count'),
      ])
      .where('library_folder_album.libraryId', '=', asUuid(libraryId))
      .where('album.parentId', '=', asUuid(albumId))
      .where('album.deletedAt', 'is', null)
      .where(sql<boolean>`left(library_folder_album."folderPath", char_length(${prefix}::text)) = ${prefix}::text`)
      .where(sql<boolean>`strpos(substr(library_folder_album."folderPath", char_length(${prefix}::text) + 1), '/') = 0`)
      .execute();
  }

  /** FL-1838: the album's versions as stored. */
  @GenerateSql({ params: [DummyValue.UUID] })
  getFolderVersionRows(albumId: string) {
    return this.db
      .selectFrom('album_folder_version')
      .select(['assetId', 'frontAssetId', 'matchedBy'])
      .where('albumId', '=', asUuid(albumId))
      .execute();
  }

  /** FL-1838: the albums from a library that follow its folder choices, having none of their own. */
  @GenerateSql({ params: [DummyValue.UUID] })
  getFolderAlbumsFollowingLibrary(libraryId: string) {
    return this.db
      .selectFrom('library_folder_album')
      .select(['albumId', 'folderPath'])
      .where('libraryId', '=', asUuid(libraryId))
      .where('displayChoices', 'is', null)
      .execute();
  }

  /** FL-1838: the album's versions, worked out again (`matchAlbumVersions`). */
  async replaceFolderVersions(albumId: string, rows: { assetId: string; frontAssetId: string; matchedBy: string }[]) {
    await this.db.transaction().execute(async (tx) => {
      // one writer per album at a time, so two recomputes never leave a mix of both
      await sql`select pg_advisory_xact_lock(hashtext(${`album_folder_version:${albumId}`}))`.execute(tx);
      await tx.deleteFrom('album_folder_version').where('albumId', '=', asUuid(albumId)).execute();
      for (const part of chunk(rows, 1000)) {
        await tx
          .insertInto('album_folder_version')
          .values(part.map((row) => ({ ...row, albumId })))
          .onConflict((oc) =>
            oc.columns(['albumId', 'assetId']).doUpdateSet((eb) => ({
              frontAssetId: eb.ref('excluded.frontAssetId'),
              matchedBy: eb.ref('excluded.matchedBy'),
            })),
          )
          .execute();
      }
    });
  }

  /** FL-1838: the versions of the photo `assetId` in the album, the one in front first; empty when it has none. */
  @GenerateSql({
    params: [
      DummyValue.UUID,
      DummyValue.UUID,
      {
        albumId: DummyValue.UUID,
        folderPath: DummyValue.STRING,
        exclude: ['raw'],
        oneVersion: true,
        prefer: ['edits'],
      },
      {},
    ],
  })
  getFolderVersions(albumId: string, assetId: string, view: AlbumFolderView, viewer: VersionViewer) {
    // FL-1841: the versions this viewer may see; the first from a folder shown with the others is in front for them
    const folder = sql<string>`lower(${subfolderSql(view.folderPath)})`;
    const candidate =
      view.exclude.length > 0 ? sql<boolean>`${folder} <> all(${view.exclude}::text[])` : sql<boolean>`true`;
    return this.db
      .selectFrom('album_folder_version as mine')
      .innerJoin('album_folder_version as version', (join) =>
        join.onRef('version.albumId', '=', 'mine.albumId').onRef('version.frontAssetId', '=', 'mine.frontAssetId'),
      )
      .innerJoin('album_asset', (join) =>
        join.onRef('album_asset.albumId', '=', 'version.albumId').onRef('album_asset.assetId', '=', 'version.assetId'),
      )
      .innerJoin('asset', 'asset.id', 'version.assetId')
      .select([
        'asset.id',
        'asset.originalFileName',
        'version.matchedBy',
        subfolderSql(view.folderPath).as('folder'),
        candidate.as('isCandidate'),
      ])
      .where('mine.albumId', '=', asUuid(albumId))
      .where('mine.assetId', '=', asUuid(assetId))
      .where(versionVisibleTo('asset', viewer))
      .orderBy(candidate, 'desc')
      .orderBy(sql`coalesce(array_position(${view.prefer}::text[], ${folder}), 100000)`)
      .orderBy(folder)
      .orderBy(sql`asset.id::text`)
      .execute();
  }

  /** FL-1838: this album's own folder choices; null follows its library's. */
  async setFolderAlbumChoices(linkId: string, choices: AlbumFolderChoices | null) {
    await this.db
      .updateTable('library_folder_album')
      .set({ displayChoices: choices })
      .where('id', '=', asUuid(linkId))
      .execute();
  }

  /** FL-1838: the library's folder choices, for every album from it without a choice of its own. */
  async setLibraryFolderChoices(libraryId: string, choices: AlbumFolderChoices) {
    await this.db
      .updateTable('library')
      .set({ folderAlbumDisplay: choices })
      .where('id', '=', asUuid(libraryId))
      .execute();
  }

  /** FL-838: the library folder behind each of these albums, told only to the library's owner. */
  @GenerateSql({ params: [[DummyValue.UUID], DummyValue.UUID] })
  async getFolderAlbumSources(
    albumIds: string[],
    viewerId: string,
  ): Promise<Map<string, { libraryId: string; folderPath: string }>> {
    if (albumIds.length === 0) {
      return new Map();
    }
    const rows = await this.db
      .selectFrom('library_folder_album')
      .innerJoin('library', 'library.id', 'library_folder_album.libraryId')
      .select(['library_folder_album.albumId', 'library_folder_album.libraryId', 'library_folder_album.folderPath'])
      .where('library_folder_album.albumId', '=', anyUuid(albumIds))
      .where('library.ownerId', '=', asUuid(viewerId))
      .where('library.deletedAt', 'is', null)
      .execute();
    return new Map(rows.map(({ albumId, libraryId, folderPath }) => [albumId, { libraryId, folderPath }]));
  }

  /** FL-1956: which of these albums are iCloud Shared Albums, told only to the iCloud connection's owner. */
  @GenerateSql({ params: [[DummyValue.UUID], DummyValue.UUID] })
  async getICloudSharedAlbums(albumIds: string[], viewerId: string): Promise<Map<string, string>> {
    if (albumIds.length === 0) {
      return new Map();
    }
    const { rows } = await sql<{ albumId: string; shared: string }>`
      SELECT a."albumId", a.source->>'sharedCollection' AS shared
      FROM icloud_album a JOIN icloud_connection c ON c.id=a."connectionId"
      WHERE a."albumId"=ANY(${albumIds}::uuid[]) AND c."ownerId"=${viewerId}::uuid
        AND a.source->>'sharedCollection' IN ('made','joined','ended')`.execute(this.db);
    return new Map(rows.map(({ albumId, shared }) => [albumId, shared]));
  }

  /**
   * Makes sure all thumbnails for albums are updated by:
   * - Removing thumbnails from albums without assets
   * - Removing references of thumbnails to assets outside the album
   * - Setting a thumbnail when none is set and the album contains assets
   * - Replacing a trashed thumbnail, or a Locked one the album's owner does not own (see `albumCoverCandidates`)
   *
   * The replacement is the same picker `releaseLockedCoverReferences` uses when a Locked photo
   * releases the cover it was (FL-53, `albumCoverReplacement`): a Best Photo first, the highest score
   * first, then the newest; never trashed, Locked only after every unlocked one, and never sensitive for an album someone besides
   * its owner sees (a member, a shared link, or one linked into a shared space). One picker, so an
   * automatic cover never disagrees with what a Locked or trashed cover falls back to.
   *
   * @returns Amount of updated album thumbnails or undefined when unknown
   */
  async updateThumbnails(scope?: AlbumCoverScope): Promise<number | undefined> {
    if (isEmptyCoverScope(scope)) {
      return 0;
    }
    // Albums whose cover follows the newest item (FL-83) take it first; the rules below then only
    // touch albums that have no valid cover.
    await this.updateNewestCovers(scope);
    // Subquery for getting a new thumbnail.
    const scores = await getBestPhotoScoreTable(this.db);
    const result = await this.db
      .updateTable('album')
      .set((eb) => ({ albumThumbnailAssetId: albumCoverReplacement(eb, scores) }))
      .$if(scope !== undefined, (qb) => qb.where((eb) => inCoverScope(eb, scope!)))
      .where((eb) =>
        eb.or([
          eb.and([
            eb('albumThumbnailAssetId', 'is', null),
            eb.exists(albumCoverCandidates(eb).select(sql`1`.as('1'))), // Has assets
          ]),
          eb.and([
            eb('albumThumbnailAssetId', 'is not', null),
            eb.not(
              eb.exists(
                albumCoverCandidates(eb)
                  .select(sql`1`.as('1'))
                  .whereRef('album.albumThumbnailAssetId', '=', 'album_asset.assetId'),
              ),
            ),
          ]),
        ]),
      )
      .execute();
    return Number(result[0].numUpdatedRows);
  }
  /**
   * FL-83 (AL-13): whether the album's cover follows its newest item.
   */
  @GenerateSql({ params: [DummyValue.UUID] })
  async isCoverFollowingNewest(albumId: string): Promise<boolean> {
    const { rows } = await sql<{
      albumId: string;
    }>`
      SELECT "albumId" FROM public.album_cover_follows_newest WHERE "albumId" = ${albumId}::uuid
    `.execute(this.db);
    return rows.length > 0;
  }
  /**
   * FL-83 (AL-13): turns "Always use the newest item" on or off for an album. Turning it on makes the
   * newest item the cover straight away; turning it off keeps the current cover. Like every
   * fork-owned writer, it refuses while the fork schema is not writable or a handoff runs.
   */
  async setCoverFollowsNewest(albumId: string, enabled: boolean): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      if (!enabled) {
        await sql`DELETE FROM public.album_cover_follows_newest WHERE "albumId" = ${albumId}::uuid`.execute(tx);
        return;
      }
      await sql`
        INSERT INTO public.album_cover_follows_newest ("albumId")
        VALUES (${albumId}::uuid)
        ON CONFLICT ("albumId") DO UPDATE SET "updatedAt" = clock_timestamp()
      `.execute(tx);
      await this.updateNewestCovers([albumId], tx);
    });
  }
  /**
   * FL-83 (AL-13): points every album whose cover follows the newest item (or only `albumIds`) at
   * its newest item (`albumNewestCover`); an album left without a possible cover gets none. Albums
   * whose cover is already right are not written.
   */
  async updateNewestCovers(scope?: AlbumCoverScope, kysely: Kysely<DB> = this.db): Promise<void> {
    if (isEmptyCoverScope(scope)) {
      return;
    }
    await kysely
      .updateTable('album')
      .set((eb) => ({ albumThumbnailAssetId: albumNewestCover(eb) }))
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom(sql.table('public.album_cover_follows_newest').as('newest'))
            .select(sql.lit(1).as('1'))
            .where(sql.ref('newest.albumId'), '=', sql.ref('album.id')),
        ),
      )
      .$if(scope !== undefined, (qb) => qb.where((eb) => inCoverScope(eb, scope!)))
      .where((eb) => eb('album.albumThumbnailAssetId', 'is distinct from', albumNewestCover(eb)))
      .execute();
  }
  /**
   * Picks the best cover candidate from `assetIds` using the unified weighted picker (favorites,
   * 4-5 star ratings, Best Photos >= 0.9 overriding newest only when present). Never picks trashed
   * items; a Locked item is eligible only when `ownerId` owns it, and comes after every unlocked one
   * unless strictly more than 80% of the non-deleted items in `assetIds` are Locked.
   */
  async getFirstCoverCandidate(
    assetIds: string[],
    options: { ownerId?: string; shared?: boolean } = {},
  ): Promise<string | undefined> {
    if (assetIds.length === 0) {
      return undefined;
    }
    const scores = await getBestPhotoScoreTable(this.db);
    const mostlyLocked = sql<boolean>`(
      select count(*) filter (where ${isLocked('candidate')}) * 5 > count(*) * 4
      from asset as candidate
      where candidate.id = ${anyUuid(assetIds)}
        and candidate."deletedAt" is null
    )`;
    const ownedByOwner = options.ownerId
      ? sql<boolean>`asset."ownerId" = ${asUuid(options.ownerId)}`
      : sql<boolean>`false`;
    const row = await this.db
      .selectFrom('asset')
      .select('asset.id')
      .where('asset.id', '=', anyUuid(assetIds))
      .where('asset.deletedAt', 'is', null)
      .where((eb) => eb.or([isNotLocked('asset'), ownedByOwner]))
      .$if(!!options.shared, (qb) =>
        qb.where((eb) =>
          eb.or([
            sql<boolean>`not ${nsfwAssetIdExists(sql.ref('asset.id'))}`,
            eb.and([ownedByOwner, eb.or([isLocked('asset'), mostlyLocked])]),
          ]),
        ),
      )
      .orderBy(sql<boolean>`(${isLocked('asset')} and not ${mostlyLocked})`, 'asc')
      .orderBy(sql<boolean>`${nsfwAssetIdExists(sql.ref('asset.id'))}`, 'asc')
      .orderBy(coverAttributeTier(scores, 'asset'), 'desc')
      .orderBy(highStarRating(sql.ref('asset.id')), 'desc')
      .orderBy(bestPhotoRank(scores, sql.ref('asset.id')), 'desc')
      .orderBy('asset.fileCreatedAt', 'desc')
      .orderBy('asset.id', 'desc')
      .limit(1)
      .executeTakeFirst();
    return row?.id;
  }

  /** Whether more than 80% of the album is Locked, so that it takes a Locked automatic cover like any other. */
  async isMostlyLocked(albumId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('album')
      .select(isMostlyLockedAlbum(sql.ref('album.id')).as('mostlyLocked'))
      .where('album.id', '=', asUuid(albumId))
      .executeTakeFirst();
    return row?.mostlyLocked === true;
  }

  /**
   * The covers these albums show someone other than their owner (a member or a shared-link visitor): each `coverId`
   * the viewer can open, else a photo they can, else null (`sharedViewerAlbumCover`). Never changes an album row.
   */
  async getSharedViewerCovers(
    covers: { albumId: string; coverId: string }[],
    scope: SharedViewerCoverScope,
    options: HiddenContentQueryOptions = {},
  ): Promise<Map<string, string | null>> {
    const shown = new Map(covers.map(({ albumId, coverId }) => [albumId, coverId]));
    if (shown.size === 0) {
      return new Map();
    }
    const scores = await getBestPhotoScoreTable(this.db);
    const rows = await this.db
      .selectFrom('album')
      .innerJoin(
        sql<{ albumId: string; coverId: string }>`unnest(
          ${shown.keys().toArray()}::uuid[], ${shown.values().toArray()}::uuid[]
        )`.as<'shown'>(sql`shown("albumId", "coverId")`),
        'shown.albumId',
        'album.id',
      )
      .select('album.id')
      .select((eb) =>
        sharedViewerAlbumCover(
          eb as unknown as ExpressionBuilder<DB, 'album'>,
          scores,
          scope,
          options,
          sql.ref('shown.coverId'),
        ).as('coverAssetId'),
      )
      .execute();
    return new Map(rows.map(({ id, coverAssetId }) => [id, coverAssetId ?? null]));
  }
  /**
   * Get per-user asset contribution counts for a single album.
   * Excludes deleted assets; orders by count desc.
   *
   * Hidden items (such as the video half of a Live Photo) still count toward the person who added
   * them (owner decision, September 22, 2026), so this does not use `withAlbumVisibility`. Locked
   * media counts only for its owner in an elevated session (`lockedOwnerId`); anyone else's Locked
   * media never counts, so the numbers never reveal it.
   */
  @GenerateSql({ params: [DummyValue.UUID, { excludeNsfw: true }] })
  getContributorCounts(id: string, options: AlbumReadOptions = {}) {
    const { lockedOwnerId } = options;
    return this.db
      .selectFrom('album_asset')
      .innerJoin('asset', 'asset.id', 'assetId')
      .where('asset.deletedAt', 'is', sql.lit(null))
      .where('album_asset.albumId', '=', id)
      .where(notLockedOrOwnedBy(lockedOwnerId, 'asset'))
      .$call((qb) => withHiddenContentFilter(qb, options))
      .select('asset.ownerId as userId')
      .select((eb) => eb.fn.countAll<number>().as('assetCount'))
      .groupBy('asset.ownerId')
      .orderBy('assetCount', 'desc')
      .execute();
  }
  @GenerateSql({ params: [{ sourceAssetId: DummyValue.UUID, targetAssetId: DummyValue.UUID }] })
  async copyAlbums({ sourceAssetId, targetAssetId }: { sourceAssetId: string; targetAssetId: string }) {
    return this.db
      .insertInto('album_asset')
      .expression((eb) =>
        eb
          .selectFrom('album_asset')
          .select((eb) => ['album_asset.albumId', eb.val(targetAssetId).as('assetId')])
          .where('album_asset.assetId', '=', sourceAssetId),
      )
      .onConflict((oc) => oc.doNothing())
      .execute();
  }
}
