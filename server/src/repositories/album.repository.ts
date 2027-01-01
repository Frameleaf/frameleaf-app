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
import { AlbumCover, AlbumUserCreateDto, MapAlbumDto } from 'src/dtos/album.dto.js';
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
import {
  type SubAlbumAccessChange,
  albumContentIds,
  assetInAlbums,
  reconcileSubAlbumAccess,
} from 'src/utils/album-subtree.js';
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

const MAX_ALBUM_NESTING_DEPTH = 32;
const FOLDER_VERSION_BATCH_SIZE = 1000;

export interface AlbumAssetCount {
  albumId: string;
  assetCount: number;
  thumbnailAssetId?: string | null;
  startDate: Date | null;
  endDate: Date | null;
  lastModifiedAssetTimestamp: Date | null;
}

export type AlbumReadOptions = HiddenContentQueryOptions & LockedVisibilityOptions;

export type AlbumCoverScope = string[] | { userId: string } | { assetIds: string[] };

export interface AlbumInfoOptions extends AlbumReadOptions {
  withAssets: boolean;
}

export type DirectoryItem = {
  libraryScope?: LibraryScope;
  role?: AlbumUserRole;
  id: string;
  kind: string;
  parentId: string | null;
};

export type AlbumDeletion = {
  access: SubAlbumAccessChange[];
  childIds: string[];
};

export const lockAlbumHierarchy = async (
  db: Kysely<DB>,
  { shared = false, failIfBusy = false }: { shared?: boolean; failIfBusy?: boolean } = {},
) => {
  const lockFn = `pg_${failIfBusy ? 'try_' : ''}advisory_xact_lock${shared ? '_shared' : ''}`;
  const { rows } = await sql<{ acquired: boolean }>`
    SELECT ${sql.raw(lockFn)}(hashtextextended('frameleaf:album-hierarchy', 0)) AS acquired
  `.execute(db);

  if (failIfBusy && !rows[0]?.acquired) {
    throw new ConflictException('Album hierarchy is changing; retry the operation');
  }
};

export const assertAlbumDepth = async (db: Kysely<DB>, parentId: string | null | undefined, height: number) => {
  if (!parentId) {
    return;
  }

  const parentRow = await db
    .selectFrom('album')
    .select('id')
    .where('id', '=', parentId)
    .where('deletedAt', 'is', null)
    .executeTakeFirst();

  if (!parentRow) {
    throw new BadRequestException('Parent album no longer exists');
  }

  const { depth } = await db
    .selectFrom('album_closure')
    .select(({ fn }) => fn.countAll<string>().as('depth'))
    .where('id_descendant', '=', parentId)
    .executeTakeFirstOrThrow();

  if (Number(depth) + height > MAX_ALBUM_NESTING_DEPTH) {
    throw new BadRequestException('Albums may nest at most 32 levels deep');
  }
};

const matchesCoverScope = (eb: ExpressionBuilder<DB, 'album'>, scope: AlbumCoverScope) => {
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

  if ('assetIds' in scope) {
    return eb.or([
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
    ]);
  }

  return eb(
    'album.id',
    'in',
    eb.selectFrom('album_user').select('album_user.albumId').where('album_user.userId', '=', scope.userId),
  );
};

const hasEmptyCoverScope = (scope?: AlbumCoverScope): boolean => {
  if (!scope) {
    return false;
  }
  if (Array.isArray(scope)) {
    return scope.length === 0;
  }
  return 'assetIds' in scope && scope.assetIds.length === 0;
};

const selectAlbumUsers = (viewerId?: string) => (eb: ExpressionBuilder<DB, 'album'>) =>
  jsonArrayFrom(
    eb
      .selectFrom('album_user')
      .innerJoin('user', 'user.id', 'album_user.userId')
      .whereRef('album_user.albumId', '=', 'album.id')
      .select('album_user.role')
      .select((inner) => jsonObjectFrom(inner.selectFrom(dummy).select(columns.user)).$notNull().as('user'))
      .orderBy('album_user.role')
      .$if(Boolean(viewerId), (qb) => qb.orderBy((inner) => inner('album_user.userId', '=', viewerId!), 'desc'))
      .orderBy('user.name', 'asc'),
  )
    .$notNull()
    .as('albumUsers');

const selectAlbumSharedLinks = (eb: ExpressionBuilder<DB, 'album'>) =>
  jsonArrayFrom(
    eb.selectFrom('shared_link').selectAll('shared_link').whereRef('shared_link.albumId', '=', 'album.id'),
  ).as('sharedLinks');

const selectAlbumAssets = (options: AlbumInfoOptions, albumId?: string) => (eb: ExpressionBuilder<DB, 'album'>) =>
  eb
    .selectFrom((inner) =>
      inner
        .selectFrom('asset')
        .selectAll('asset')
        .leftJoin('asset_exif', 'asset.id', 'asset_exif.assetId')
        .select((exifEb) =>
          exifEb.table('asset_exif').$castTo<ShallowDehydrateObject<Selectable<AssetExifTable>>>().as('exifInfo'),
        )
        .innerJoin('album_asset', 'album_asset.assetId', 'asset.id')
        .whereRef('album_asset.albumId', '=', 'album.id')
        .where('asset.deletedAt', 'is', null)
        .$call((qb) =>
          withAlbumVisibility(qb, options.lockedOwnerId, options.lockedOwnerId && albumId ? [albumId] : undefined),
        )
        .$call((qb) =>
          withHiddenContentFilter(
            qb,
            options.lockedOwnerId && albumId
              ? { ...options, sharedSpaceLockedAlbumIds: [albumId], sharedSpaceLockedViewerId: options.lockedOwnerId }
              : options,
          ),
        )
        .orderBy('asset.fileCreatedAt', 'desc')
        .as('asset'),
    )
    .select((inner) => inner.fn.jsonAgg('asset').as('assets'))
    .as('assets');

const ownedByUser = (ownerId: string) => (eb: ExpressionBuilder<DB, 'album'>) =>
  eb.exists(
    eb
      .selectFrom('album_user')
      .whereRef('album_user.albumId', '=', 'album.id')
      .where('album_user.role', '=', AlbumUserRole.Owner)
      .where('album_user.userId', '=', ownerId),
  );

const albumHasExternalShare = (eb: ExpressionBuilder<DB, 'album' | 'album_user'>) =>
  eb.or([
    eb.exists(
      eb
        .selectFrom('album_user as au')
        .whereRef('au.albumId', '=', 'album.id')
        .where('au.role', '!=', sql.lit(AlbumUserRole.Owner)),
    ),
    eb.exists(eb.selectFrom('shared_link').whereRef('shared_link.albumId', '=', 'album.id')),
  ]);

const compareDisplayOrder = (
  left: Pick<MapAlbumDto, 'sortOrder' | 'createdAt'>,
  right: Pick<MapAlbumDto, 'sortOrder' | 'createdAt'>,
): number => {
  if (left.sortOrder === null && right.sortOrder !== null) {
    return 1;
  }
  if (left.sortOrder !== null && right.sortOrder === null) {
    return -1;
  }
  return (left.sortOrder ?? 0) - (right.sortOrder ?? 0) || right.createdAt.getTime() - left.createdAt.getTime();
};

@Injectable()
export class AlbumRepository {
  private readonly smartAlbums: SmartAlbumRepository;
  readonly suggestions: AlbumSuggestionRepository;
  readonly order: AlbumOrderRepository;

  constructor(@InjectKysely() private db: Kysely<DB>) {
    this.db = publicationDatabase(this.db);
    this.smartAlbums = new SmartAlbumRepository(this.db);
    this.suggestions = new AlbumSuggestionRepository(this.db);
    this.order = new AlbumOrderRepository(this.db);
  }

  async withMembershipWrite<T>(
    albumIds: string[],
    write: (tx: Kysely<DB>, album: AlbumRepository) => Promise<T>,
  ): Promise<T> {
    const run = async (tx: Kysely<DB>) => {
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

    return this.db.isTransaction ? run(this.db) : this.db.transaction().execute(run);
  }

  @GenerateSql({ params: [DummyValue.UUID, { withAssets: true }, DummyValue.UUID] })
  async getById(id: string, options: AlbumInfoOptions, authUserId?: string) {
    const album = await this.db
      .with('album_user', (qb) => qb.selectFrom('album_user').selectAll().where('album_user.albumId', '=', id))
      .selectFrom('album')
      .selectAll('album')
      .where('album.id', '=', id)
      .where('album.deletedAt', 'is', null)
      .select(selectAlbumUsers(authUserId))
      .select(selectAlbumSharedLinks)
      .$if(options.withAssets, (qb) => qb.select(selectAlbumAssets(options, id)))
      .$narrowType<{ assets: NotNull }>()
      .executeTakeFirst();

    return album ?? undefined;
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID, { excludeNsfw: true }] })
  async getByAssetId(ownerId: string, assetId: string, options: HiddenContentQueryOptions = {}) {
    return this.db
      .selectFrom('album')
      .selectAll('album')
      .innerJoin('album_asset', 'album_asset.albumId', 'album.id')
      .$call((qb) =>
        qb
          .innerJoin('asset', 'asset.id', 'album_asset.assetId')
          .$call((inner) => withHiddenContentFilter(inner, options)),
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
      .select(selectAlbumUsers(ownerId))
      .orderBy('album.createdAt', 'desc')
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID, [DummyValue.UUID]] })
  @ChunkedSet({ paramIndex: 1 })
  async getByAssetIds(ownerId: string, assetIds: string[]): Promise<Map<string, string[]>> {
    if (assetIds.length === 0) {
      return new Map();
    }

    const rows = await this.db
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

    const albumsByAsset = new Map<string, string[]>();
    for (const row of rows) {
      const list = albumsByAsset.get(row.assetId);
      if (list) {
        list.push(row.id);
      } else {
        albumsByAsset.set(row.assetId, [row.id]);
      }
    }
    return albumsByAsset;
  }

  @GenerateSql({ params: [[DummyValue.UUID]] })
  @ChunkedArray()
  async getMetadataForIds(ids: string[], options: AlbumReadOptions = {}): Promise<AlbumAssetCount[]> {
    if (ids.length === 0) {
      return [];
    }

    return this.db
      .selectFrom('asset')
      .$call((qb) => withAlbumVisibility(qb, options.lockedOwnerId))
      .$call((qb) => withHiddenContentFilter(qb, options))
      .innerJoin('album_asset', 'album_asset.assetId', 'asset.id')
      .select('album_asset.albumId as albumId')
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
      .select((eb) => eb.fn.max('asset.updatedAt').as('lastModifiedAssetTimestamp'))
      .$if(Boolean(options.onlyHiddenContent), (qb) =>
        qb.select(
          sql<
            string | null
          >`encode(substring(max(set_byte(timestamptz_send("asset"."fileCreatedAt"), 0, get_byte(timestamptz_send("asset"."fileCreatedAt"), 0) # 128) || uuid_send("asset"."id")) from 9 for 16), 'hex')::uuid`.as(
            'thumbnailAssetId',
          ),
        ),
      )
      .select((eb) => sql<number>`${eb.fn.count('asset.id')}::int`.as('assetCount'))
      .where('album_asset.albumId', 'in', ids)
      .where('asset.deletedAt', 'is', null)
      .groupBy('album_asset.albumId')
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID, [DummyValue.UUID]] })
  async recordUse(userId: string, albumIds: string[]): Promise<void> {
    if (albumIds.length === 0) {
      return;
    }

    await this.db
      .insertInto('album_recent_use')
      .values([...new Set(albumIds)].map((albumId) => ({ userId, albumId })))
      .onConflict((conflict) => conflict.columns(['userId', 'albumId']).doUpdateSet({ usedAt: sql`now()` }))
      .execute();
  }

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
      .$if(Boolean(options.libraryScope), (qb) =>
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
      .orderBy('album_recent_use.albumId')
      .limit(limit)
      .execute();

    return rows.map(({ albumId }) => albumId);
  }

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
      .$if(Boolean(options.libraryScope), (qb) =>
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
   * The newest items of a shared space, for its invitation (FL-349). FL-2302: from the albums linked into it too
   * (`albumContentIds`, what joining gives view access to), so a space that holds only a linked album is not
   * shown empty to the person invited.
   */
  async getSpacePreviewAssetIds(albumId: string, limit: number): Promise<string[]> {
    const rows = await this.db
      .selectFrom('asset')
      .$call((qb) => withDefaultVisibility(qb))
      .$call((qb) => withHiddenContentFilter(qb, { excludeNsfw: true, ...everyOwnersRules }))
      .select('asset.id')
      .where(assetInAlbums(albumContentIds(asUuid(albumId))))
      .where('asset.deletedAt', 'is', null)
      .orderBy('asset.fileCreatedAt', 'desc')
      .orderBy('asset.id', 'asc')
      .limit(limit)
      .execute();

    return rows.map(({ id }) => id);
  }

  @GenerateSql({ params: [DummyValue.UUID, { libraryScope: LibraryScope.Personal }] })
  getRail(ownerId: string, options: { excludeIds?: string[]; libraryScope?: LibraryViewScope } = {}) {
    return this.selectScopedAlbums(ownerId, options)
      .select([
        'album.id',
        'album.albumName',
        'album.parentId',
        'album.kind',
        'album.icon',
        'album.color',
        'album.sortOrder',
        'album.isLocked',
        'album.updatedAt',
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

  /** The covers of some albums with each album's owner, unfiltered: the caller decides which the viewer may see. */
  @GenerateSql({ params: [[DummyValue.UUID]] })
  async getCovers(albumIds: string[]): Promise<AlbumCover[]> {
    if (albumIds.length === 0) {
      return [];
    }
    const rows = await this.db
      .selectFrom('album')
      .innerJoin('album_user', (join) =>
        join.onRef('album_user.albumId', '=', 'album.id').on('album_user.role', '=', sql.lit(AlbumUserRole.Owner)),
      )
      .select(['album.id', 'album.albumThumbnailAssetId', 'album_user.userId'])
      .where('album.id', '=', anyUuid(albumIds))
      .execute();
    return rows.map(({ id, albumThumbnailAssetId, userId }) => ({
      id,
      albumThumbnailAssetId,
      albumUsers: [{ role: AlbumUserRole.Owner, user: { id: userId } }],
    }));
  }

  /**
   * FL-2493: each album's newest pictures, at most `limit`, in one query. Never a Locked or sensitive photo, not
   * even after the PIN, nor one that an owner's or the viewer's Locked rules hide, or that waits in a Locked album to be locked. The inner
   * list reads and sorts an album's whole membership; only as many of its items are then looked at as are needed.
   * `covers` is each album's own cover, which comes first when it may be shown.
   */
  @GenerateSql({ params: [[DummyValue.UUID], 4] })
  async getNewestPictureIds(
    albumIds: string[],
    limit: number,
    viewer?: HiddenContentQueryOptions['hiddenContent'],
    covers: (string | null)[] = albumIds.map(() => null),
  ): Promise<Map<string, string[]>> {
    const pictures = new Map<string, string[]>();
    if (albumIds.length === 0) {
      return pictures;
    }
    const rows = await this.db
      .selectFrom(
        sql<{ id: string; cover: string | null }>`unnest(${albumIds}::uuid[], ${covers}::uuid[])`.as<'listed'>(
          sql`listed(id, cover)`,
        ),
      )
      .innerJoinLateral(
        (eb) =>
          eb
            .selectFrom((inner) =>
              inner
                .selectFrom('album_asset')
                .select(['album_asset.assetId', 'album_asset.createdAt'])
                .whereRef('album_asset.albumId', '=', 'listed.id')
                .unionAll(sql<{ assetId: string; createdAt: Date }>`(select listed.cover, 'infinity'::timestamptz)`)
                .orderBy('createdAt', 'desc')
                .orderBy('assetId')
                .offset(0)
                .as('member'),
            )
            .innerJoin('asset', 'asset.id', 'member.assetId')
            .select(['asset.id', 'member.createdAt'])
            .orderBy('member.createdAt', 'desc')
            .orderBy('member.assetId')
            .$call((qb) => withDefaultVisibility(qb))
            .$call((qb) => withHiddenContentFilter(qb, { excludeNsfw: true, ...everyOwnersRules }))
            .$call((qb) => withHiddenContentFilter(qb, { hiddenContent: viewer }))
            .where('asset.type', 'in', [sql.lit(AssetType.Image), sql.lit(AssetType.Video)])
            .where('asset.deletedAt', 'is', null)
            .where(
              sql<boolean>`not exists (
                select 1 from album_asset placed
                join album locked on locked.id = placed."albumId" and locked."isLocked" and locked."deletedAt" is null
                join album_user owner on owner."albumId" = locked.id and owner.role = ${sql.lit(AlbumUserRole.Owner)}
                  and owner."userId" = asset."ownerId"
                where placed."assetId" = asset.id
              )`,
            )
            // The cover is in the album too, most of the time.
            .limit(limit + 1)
            .as('picture'),
        (join) => join.onTrue(),
      )
      .select(['listed.id as albumId', 'picture.id as assetId'])
      .orderBy('listed.id')
      .orderBy('picture.createdAt', 'desc')
      .orderBy('picture.id')
      .execute();
    for (const { albumId, assetId } of rows) {
      pictures.set(albumId, [...new Set([...(pictures.get(albumId) ?? []), assetId])].slice(0, limit));
    }
    return pictures;
  }

  async getStatistics(
    ownerId: string,
    options: { libraryScope?: LibraryViewScope } = {},
  ): Promise<{ owned: number; shared: number; notShared: number }> {
    const row = await this.selectScopedAlbums(ownerId, options)
      .select((eb) => [
        eb.fn.countAll<number>().filterWhere('album_user.role', '=', sql.lit(AlbumUserRole.Owner)).as('owned'),
        eb.fn.countAll<number>().filterWhere(albumHasExternalShare(eb)).as('shared'),
        eb.fn
          .countAll<number>()
          .filterWhere((inner) =>
            inner.and([
              inner('album_user.role', '=', sql.lit(AlbumUserRole.Owner)),
              inner.not(albumHasExternalShare(inner)),
            ]),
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
      search?: string;
      take?: number;
      excludeIds?: string[];
      excludeLocked?: boolean;
      kind?: AlbumKind;
      libraryScope?: LibraryViewScope;
      /** Only shared spaces and albums somebody else owns. */
      sharedOnly?: boolean;
    } = {},
  ): Promise<MapAlbumDto[]> {
    const rows = await this.selectScopedAlbums(ownerId, options)
      .selectAll('album')
      .select(selectAlbumUsers(ownerId))
      .select(selectAlbumSharedLinks)
      .$if(Boolean(options.id), (qb) => qb.where('album.id', '=', options.id!))
      .$if(options.sharedOnly === true, (qb) =>
        qb.where((eb) =>
          eb.or([eb('album.kind', '=', AlbumKind.Space), eb('album_user.role', '!=', AlbumUserRole.Owner)]),
        ),
      )
      .$if(Boolean(options.name), (qb) => qb.where('album.albumName', '=', options.name!))
      .$if(options.excludeLocked === true, (qb) => qb.where('album.isLocked', '=', false))
      .$if(Boolean(options.kind), (qb) => qb.where('album.kind', '=', options.kind!))
      .$if(Boolean(options.search), (qb) =>
        qb.where(sql<boolean>`strpos(lower("album"."albumName"), lower(${options.search})) > 0`),
      )
      .orderBy('album.sortOrder', sql`asc nulls last`)
      .orderBy('album.createdAt', 'desc')
      .$if(Boolean(options.take), (qb) => qb.limit(options.take!))
      .execute();

    return rows.sort(compareDisplayOrder);
  }

  @GenerateSql({ params: [DummyValue.UUID, { libraryScope: LibraryScope.Personal, limit: 6 }] })
  async getStandalone(
    ownerId: string,
    options: {
      excludeIds?: string[];
      libraryScope?: LibraryViewScope;
      limit: number;
    },
  ): Promise<MapAlbumDto[]> {
    return this.selectScopedAlbums(ownerId, options)
      .selectAll('album')
      .select(selectAlbumUsers(ownerId))
      .select(selectAlbumSharedLinks)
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
                .$if(Boolean(options.excludeIds?.length), (qb) =>
                  qb.where('parent_album.id', 'not in', options.excludeIds!),
                )
                .$if(Boolean(options.libraryScope), (qb) =>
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
  async getAllIds(ownerId: string, options: { isOwned?: boolean; isShared?: boolean } = {}): Promise<string[]> {
    const rows = await this.selectMemberAlbums(ownerId, options)
      .select('album.id')
      .orderBy('album.createdAt', 'desc')
      .execute();
    return rows.map((entry) => entry.id);
  }

  async restoreAll(userId: string): Promise<SubAlbumAccessChange[]> {
    return this.db.transaction().execute(async (tx) => {
      await lockAlbumHierarchy(tx);

      const restored = await tx
        .updateTable('album')
        .set({ deletedAt: null })
        .where(ownedByUser(userId))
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

      const restoredIds = restored.map(({ id }) => id);
      const linkedInSpaces = await this.findLinkedAlbumsInSpaces(tx, restoredIds);
      const affectedIds = new Set([...restoredIds, ...linkedInSpaces]);

      const changes: SubAlbumAccessChange[] = [];
      for (const albumId of affectedIds) {
        changes.push(...(await reconcileSubAlbumAccess(tx, albumId)));
      }
      return changes;
    });
  }

  async softDeleteAll(userId: string): Promise<SubAlbumAccessChange[]> {
    return this.db.transaction().execute(async (tx) => {
      await lockAlbumHierarchy(tx);

      const ownedRows = await tx
        .selectFrom('album')
        .select('id')
        .where(ownedByUser(userId))
        .orderBy('id')
        .forNoKeyUpdate()
        .execute();

      const ownedIds = ownedRows.map(({ id }) => id);
      await tx.updateTable('album').set({ deletedAt: new Date() }).where('id', '=', anyUuid(ownedIds)).execute();

      const linkedInSpaces = await this.findLinkedAlbumsInSpaces(tx, ownedIds);
      const changes: SubAlbumAccessChange[] = [];
      for (const albumId of linkedInSpaces) {
        changes.push(...(await reconcileSubAlbumAccess(tx, albumId)));
      }
      return changes;
    });
  }

  async deleteAll(userId: string): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      await lockAlbumHierarchy(tx);

      const ownedRows = await tx.selectFrom('album').select('id').where(ownedByUser(userId)).execute();
      const ownedIds = ownedRows.map(({ id }) => id);
      const linkedInSpaces = await this.findLinkedAlbumsInSpaces(tx, ownedIds);

      await this.smartAlbums.deleteAlbums(ownedIds, tx);
      await this.smartAlbums.deleteOwner(userId, tx);
      await this.removeCustomPositions({ albumIds: ownedIds, userId }, tx);
      await this.removeFollowNewestFlags(ownedIds, tx);
      await tx.deleteFrom('album').where(ownedByUser(userId)).execute();

      for (const albumId of linkedInSpaces) {
        await reconcileSubAlbumAccess(tx, albumId);
      }
    });
  }

  @GenerateSql({ params: [[DummyValue.UUID]] })
  @Chunked()
  async removeAssetsFromAll(assetIds: string[]): Promise<void> {
    if (assetIds.length === 0) {
      return;
    }

    const run = async (tx: Kysely<DB>) => {
      const memberships = await tx
        .selectFrom('album_asset')
        .select('albumId')
        .where('assetId', 'in', assetIds)
        .execute();
      const txRepo = new AlbumRepository(tx);
      await txRepo.withMembershipWrite(
        memberships.map(({ albumId }) => albumId),
        async () => {
          const deleted = await tx
            .deleteFrom('album_asset')
            .where('assetId', 'in', assetIds)
            .returning(['albumId', 'assetId'])
            .execute();
          await txRepo.clearSourceProvenance(deleted);
        },
      );
    };

    await (this.db.isTransaction ? run(this.db) : this.db.transaction().execute(run));
  }

  @Chunked({ paramIndex: 1 })
  async removeAssetIds(albumId: string, assetIds: string[]): Promise<void> {
    if (assetIds.length === 0) {
      return;
    }

    await this.withMembershipWrite([albumId], async (tx) => {
      const deleted = await tx
        .deleteFrom('album_asset')
        .where('albumId', '=', albumId)
        .where('assetId', 'in', assetIds)
        .returning('assetId')
        .execute();
      await new AlbumRepository(tx).clearSourceProvenance(deleted.map(({ assetId }) => ({ albumId, assetId })));
    });
  }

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

    const rows = await this.db
      .selectFrom('album_asset')
      .selectAll()
      .where('album_asset.albumId', '=', albumId)
      .where('album_asset.assetId', 'in', assetIds)
      .execute();

    return new Set(rows.map(({ assetId }) => assetId));
  }

  @GenerateSql({ params: [DummyValue.UUID, [DummyValue.UUID]] })
  async addAssetIds(albumId: string, assetIds: string[]): Promise<void> {
    await this.addAssetIdsReturning(albumId, assetIds);
  }

  async addAssetIdsReturning(albumId: string, assetIds: string[]): Promise<{ assetId: string; updateId: string }[]> {
    if (assetIds.length === 0) {
      return [];
    }

    return this.withMembershipWrite([albumId], async (tx) => {
      const inserted = await tx
        .insertInto('album_asset')
        .expression((eb) =>
          eb.selectFrom(dummy).select([asUuid(albumId).as('albumId'), sql`unnest(${assetIds}::uuid[])`.as('assetId')]),
        )
        .onConflict((conflict) => conflict.doNothing())
        .returning(['assetId', 'updateId'])
        .execute();

      const ownerRow = await tx
        .selectFrom('album_user')
        .select('userId')
        .where('albumId', '=', albumId)
        .where('role', '=', AlbumUserRole.Owner)
        .executeTakeFirst();

      if (ownerRow) {
        await showBoardsItemsInPhotos(tx, ownerRow.userId, assetIds);
      }

      return inserted;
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
    const ownerEntry = albumUsers.find((member) => member.role === AlbumUserRole.Owner);
    if (!ownerEntry) {
      throw new Error('Album must have an owner');
    }

    const userIds = albumUsers.map((member) => member.userId);
    const roles = albumUsers.map((member) => member.role);

    const run = async (tx: Kysely<DB>) => {
      if (album.libraryScope === LibraryScope.Design) {
        await holdBoardsPreference(tx, ownerEntry.userId);
      }
      if (album.parentId) {
        await lockAlbumHierarchy(tx);
      }
      await assertAlbumDepth(tx, album.parentId, 1);

      const albumValues =
        album.libraryScope === LibraryScope.Design && (await showsBoardsInPhotos(tx, ownerEntry.userId))
          ? { ...album, libraryScope: LibraryScope.Both }
          : album;

      const created = await tx
        .with('album', (cte) => cte.insertInto('album').values(albumValues).returningAll())
        .with('album_user', (cte) =>
          cte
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
        .with('album_asset', (cte) =>
          cte
            .insertInto('album_asset')
            .expression((eb) =>
              eb
                .selectFrom('album')
                .select(({ ref }) => [ref('album.id').as('albumId'), sql`unnest(${assetIds}::uuid[])`.as('assetId')]),
            )
            .onConflict((conflict) => conflict.doNothing())
            .returning(['album_asset.albumId', 'album_asset.assetId']),
        )
        .selectFrom('album')
        .selectAll('album')
        .select(selectAlbumUsers(authUserId))
        .select(selectAlbumAssets({ withAssets: true }))
        .$narrowType<{ assets: NotNull }>()
        .executeTakeFirstOrThrow();

      await tx.insertInto('album_closure').values({ id_ancestor: created.id, id_descendant: created.id }).execute();
      await showBoardsItemsInPhotos(tx, ownerEntry.userId, assetIds);

      if (created.parentId) {
        await tx
          .insertInto('album_closure')
          .columns(['id_ancestor', 'id_descendant'])
          .expression(
            tx
              .selectFrom('album_closure')
              .where('id_descendant', '=', created.parentId)
              .select(['id_ancestor', sql<string>`${created.id}::uuid`.as('id_descendant')]),
          )
          .execute();
        await reconcileSubAlbumAccess(tx, created.id);
      }

      return created;
    };

    return this.db.isTransaction ? run(this.db) : this.db.transaction().execute(run);
  }

  update(id: string, patch: Updateable<AlbumTable>, authUserId: string) {
    return this.db.transaction().execute(async (tx) => {
      if (patch.isLocked !== undefined) {
        await lockAlbumHierarchy(tx);
      }

      const updated = await tx
        .updateTable('album')
        .set(patch)
        .where('album.id', '=', id)
        .returningAll('album')
        .returning(selectAlbumSharedLinks)
        .returning(selectAlbumUsers(authUserId))
        .executeTakeFirstOrThrow();

      if (patch.isLocked !== undefined) {
        await reconcileSubAlbumAccess(tx, id);
      }

      return updated;
    });
  }

  async updateSourceName(id: string, expectedName: string, albumName: string): Promise<boolean> {
    const updated = await this.db
      .updateTable('album')
      .set({ albumName })
      .where('id', '=', id)
      .where('albumName', '=', expectedName)
      .where('deletedAt', 'is', null)
      .returning('id')
      .executeTakeFirst();
    return updated !== undefined;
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
      const albumRow = await tx
        .selectFrom('album')
        .select('id')
        .where('id', '=', id)
        .where(ownedByUser(ownerId))
        .forUpdate()
        .executeTakeFirst();

      if (!albumRow) {
        return;
      }

      const attachedRule = await tx
        .selectFrom('classification_rule')
        .select('id')
        .where('albumId', '=', id)
        .executeTakeFirst();

      if (!attachedRule) {
        await this.deleteIn(tx, id);
      }
    });
  }

  async deleteCollection(id: string): Promise<AlbumDeletion> {
    return this.delete(id);
  }

  async deleteIn(tx: Transaction<DB>, id: string): Promise<AlbumDeletion> {
    const albumRow = await tx
      .selectFrom('album')
      .select('parentId')
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (!albumRow) {
      return { access: [], childIds: [] };
    }

    const accessChanges: SubAlbumAccessChange[] = [];
    const childRows = await tx.selectFrom('album').select('id').where('parentId', '=', id).forUpdate().execute();

    for (const child of childRows) {
      accessChanges.push(...(await this.reparentIn(tx, child.id, albumRow.parentId, undefined, { following: true })));
    }

    await this.smartAlbums.deleteAlbums([id], tx);
    await this.removeCustomPositions({ albumIds: [id] }, tx);
    await this.removeFollowNewestFlags([id], tx);

    const linkedInSpace = await this.findLinkedAlbumsInSpaces(tx, [id]);
    await tx.deleteFrom('album').where('id', '=', id).execute();

    for (const linkedAlbumId of linkedInSpace) {
      accessChanges.push(...(await reconcileSubAlbumAccess(tx, linkedAlbumId)));
    }

    return { access: accessChanges, childIds: childRows.map((child) => child.id) };
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async getDescendantIds(id: string): Promise<Set<string>> {
    const rows = await this.db
      .selectFrom('album_closure')
      .select('id_descendant')
      .where('id_ancestor', '=', id)
      .where('id_descendant', '!=', id)
      .execute();
    return new Set(rows.map((entry) => entry.id_descendant));
  }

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
    return rows.map((entry) => entry.id);
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async getAncestorIds(id: string): Promise<string[]> {
    const rows = await this.db
      .selectFrom('album_closure')
      .select('id_ancestor')
      .where('id_descendant', '=', id)
      .where('id_ancestor', '!=', id)
      .execute();
    return rows.map((entry) => entry.id_ancestor);
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async getDescendantCount(id: string): Promise<number> {
    const { count } = await this.db
      .selectFrom('album_closure')
      .select((eb) => sql<number>`${eb.fn.count('id_descendant')}::int`.as('count'))
      .where('id_ancestor', '=', id)
      .where('id_descendant', '!=', id)
      .executeTakeFirstOrThrow();
    return count;
  }

  async reparent(
    id: string,
    newParentId: string | null,
    expectedParentId?: string | null,
  ): Promise<SubAlbumAccessChange[]> {
    return this.db.transaction().execute((tx) => this.reparentIn(tx, id, newParentId, expectedParentId));
  }

  async followParent(
    id: string,
    findParentId: (tx: Transaction<DB>) => Promise<string | null>,
  ): Promise<{ parentIds: string[]; access: SubAlbumAccessChange[] } | undefined> {
    return this.db.transaction().execute(async (tx) => {
      await lockAlbumHierarchy(tx);
      const { rows } = await sql<{ parentId: string | null }>`
        SELECT album."parentId"
        FROM public.album_origin origin
        JOIN album ON album.id = origin."albumId"
        WHERE origin."albumId" = ${id}::uuid
          AND origin.following
          AND album."deletedAt" IS NULL
          AND NOT (${AlbumOriginField.Parent} = ANY(origin."overriddenFields"))
        FOR UPDATE OF origin
      `.execute(tx);

      if (!rows[0]) {
        return;
      }

      const previousParentId = rows[0].parentId;
      const targetParentId = await findParentId(tx);
      if (targetParentId === previousParentId) {
        return { parentIds: [], access: [] };
      }

      const access = await this.reparentIn(tx, id, targetParentId, undefined, { following: true });
      const touchedParents = [previousParentId, targetParentId].filter((value): value is string => Boolean(value));
      return { parentIds: touchedParents, access };
    });
  }

  async reparentIn(
    tx: Transaction<DB>,
    id: string,
    newParentId: string | null,
    expectedParentId?: string | null,
    { following = false }: { following?: boolean } = {},
  ): Promise<SubAlbumAccessChange[]> {
    await lockAlbumHierarchy(tx);
    if (newParentId === id) {
      throw new BadRequestException('An album cannot be its own parent');
    }

    if (expectedParentId !== undefined) {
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

    await tx.selectFrom('album_closure').select('id_descendant').where('id_ancestor', '=', id).execute();

    if (newParentId !== null) {
      const cycleDetected = await tx
        .selectFrom('album_closure')
        .select('id_descendant')
        .where('id_ancestor', '=', id)
        .where('id_descendant', '=', newParentId)
        .where('id_descendant', '!=', id)
        .executeTakeFirst();

      if (cycleDetected) {
        throw new BadRequestException('Cannot move an album under one of its own descendants');
      }
    }

    const { rows: heightRows } = await sql<{ height: number }>`
      SELECT count(*)::int AS height FROM album_closure
      WHERE id_ancestor IN (SELECT id_descendant FROM album_closure WHERE id_ancestor = ${id}::uuid)
      GROUP BY id_descendant ORDER BY height DESC LIMIT 1
    `.execute(tx);

    await assertAlbumDepth(tx, newParentId, heightRows[0]?.height ?? 1);
    await tx.updateTable('album').set({ parentId: newParentId }).where('id', '=', id).execute();

    if (!following) {
      await sql`
        UPDATE public.album_origin
        SET "overriddenFields" = array_append("overriddenFields", ${AlbumOriginField.Parent})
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
            .innerJoin('album_closure as subtree', (join) => join.onTrue())
            .where('supertree.id_descendant', '=', newParentId)
            .where('subtree.id_ancestor', '=', id)
            .select(['supertree.id_ancestor as id_ancestor', 'subtree.id_descendant as id_descendant']),
        )
        .execute();
    }

    return reconcileSubAlbumAccess(tx, id);
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async getPositions(userId: string): Promise<Map<string, number>> {
    const { rows } = await sql<{ albumId: string; position: number }>`
      SELECT "albumId"::text AS "albumId", position
      FROM public.album_position
      WHERE "userId" = ${userId}::uuid
    `.execute(this.db);
    return new Map(rows.map(({ albumId, position }) => [albumId, position]));
  }

  async setPositions(userId: string, albumIds: string[], validate?: (visible: DirectoryItem[]) => void): Promise<void> {
    if (albumIds.length === 0) {
      return;
    }

    await this.db.transaction().execute(async (tx) => {
      await lockAlbumHierarchy(tx);

      if (validate) {
        const visibleRows = await tx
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
        validate(visibleRows);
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

  /** Returns the pairs that were not there yet. */
  @ChunkedArray({ chunkSize: 30_000 })
  async addAssetIdsToAlbums(
    values: { albumId: string; assetId: string }[],
  ): Promise<{ albumId: string; assetId: string }[]> {
    if (values.length === 0) {
      return [];
    }

    return this.withMembershipWrite(
      values.map(({ albumId }) => albumId),
      async (tx) => {
        return tx
          .insertInto('album_asset')
          .values(values)
          .onConflict((conflict) => conflict.columns(['albumId', 'assetId']).doNothing())
          .returning(['albumId', 'assetId'])
          .execute();
      },
    );
  }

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
    const affectedAlbumIds = [...[...add, ...remove].map(({ albumId }) => albumId), ...(stale?.albumIds ?? [])];
    if (affectedAlbumIds.length === 0) {
      return { added: [], removed: [] };
    }

    return this.withMembershipWrite(affectedAlbumIds, async (tx, txRepo) => {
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
                RETURNING "albumId", "assetId"
              `.execute(tx)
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
                RETURNING member."albumId", member."assetId"
              `.execute(tx)
            ).rows;

      if (stale && stale.albumIds.length > 0) {
        const { rows: staleRemoved } = await sql<{ albumId: string; assetId: string }>`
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
          RETURNING member."albumId", member."assetId"
        `.execute(tx);
        removed.push(...staleRemoved);
      }

      if (removed.length > 0) {
        await sql`
          DELETE FROM library_folder_album_asset seen
          USING library_folder_album link,
            unnest(${removed.map(({ albumId }) => albumId)}::uuid[], ${removed.map(({ assetId }) => assetId)}::uuid[])
              AS gone("albumId", "assetId")
          WHERE seen."folderAlbumId" = link.id AND link."albumId" = gone."albumId" AND seen."assetId" = gone."assetId"
        `.execute(tx);
      }

      await txRepo.clearSourceProvenance(removed);
      return { added, removed };
    });
  }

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
          SELECT 1 FROM library_folder_album_asset seen
          WHERE seen."folderAlbumId" = link.id AND seen."assetId" = asset.id
        )
    `.execute(this.db);

    return rows;
  }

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

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.STRING] })
  getFolderAlbumItems(albumId: string, folderPath: string, viewer: VersionViewer = {}) {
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
          .select((inner) => inner.fn.countAll<number>().as('count'))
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

  @GenerateSql({ params: [DummyValue.UUID] })
  getFolderVersionRows(albumId: string) {
    return this.db
      .selectFrom('album_folder_version')
      .select(['assetId', 'frontAssetId', 'matchedBy'])
      .where('albumId', '=', asUuid(albumId))
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  getFolderAlbumsFollowingLibrary(libraryId: string) {
    return this.db
      .selectFrom('library_folder_album')
      .select(['albumId', 'folderPath'])
      .where('libraryId', '=', asUuid(libraryId))
      .where('displayChoices', 'is', null)
      .execute();
  }

  async replaceFolderVersions(albumId: string, rows: { assetId: string; frontAssetId: string; matchedBy: string }[]) {
    await this.db.transaction().execute(async (tx) => {
      await sql`select pg_advisory_xact_lock(hashtext(${`album_folder_version:${albumId}`}))`.execute(tx);
      await tx.deleteFrom('album_folder_version').where('albumId', '=', asUuid(albumId)).execute();

      for (const batch of chunk(rows, FOLDER_VERSION_BATCH_SIZE)) {
        await tx
          .insertInto('album_folder_version')
          .values(batch.map((row) => ({ ...row, albumId })))
          .onConflict((conflict) =>
            conflict.columns(['albumId', 'assetId']).doUpdateSet((eb) => ({
              frontAssetId: eb.ref('excluded.frontAssetId'),
              matchedBy: eb.ref('excluded.matchedBy'),
            })),
          )
          .execute();
      }
    });
  }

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
    const normalizedFolder = sql<string>`lower(${subfolderSql(view.folderPath)})`;
    const isEligible =
      view.exclude.length > 0 ? sql<boolean>`${normalizedFolder} <> all(${view.exclude}::text[])` : sql<boolean>`true`;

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
        isEligible.as('isCandidate'),
      ])
      .where('mine.albumId', '=', asUuid(albumId))
      .where('mine.assetId', '=', asUuid(assetId))
      .where(versionVisibleTo('asset', viewer))
      .orderBy(isEligible, 'desc')
      .orderBy(sql`coalesce(array_position(${view.prefer}::text[], ${normalizedFolder}), 100000)`)
      .orderBy(normalizedFolder)
      .orderBy(sql`asset.id::text`)
      .execute();
  }

  async setFolderAlbumChoices(linkId: string, choices: AlbumFolderChoices | null) {
    await this.db
      .updateTable('library_folder_album')
      .set({ displayChoices: choices })
      .where('id', '=', asUuid(linkId))
      .execute();
  }

  async setLibraryFolderChoices(libraryId: string, choices: AlbumFolderChoices | null) {
    await this.db
      .updateTable('library')
      .set({ folderAlbumDisplay: choices })
      .where('id', '=', asUuid(libraryId))
      .execute();
  }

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

  @GenerateSql({ params: [[DummyValue.UUID], DummyValue.UUID] })
  async getICloudSharedAlbums(albumIds: string[], viewerId: string): Promise<Map<string, string>> {
    if (albumIds.length === 0) {
      return new Map();
    }

    const { rows } = await sql<{ albumId: string; shared: string }>`
      SELECT a."albumId", a.source->>'sharedCollection' AS shared
      FROM icloud_album a JOIN icloud_connection c ON c.id=a."connectionId"
      WHERE a."albumId"=ANY(${albumIds}::uuid[]) AND c."ownerId"=${viewerId}::uuid
        AND a.source->>'sharedCollection' IN ('made','joined','ended')
    `.execute(this.db);

    return new Map(rows.map(({ albumId, shared }) => [albumId, shared]));
  }

  async updateThumbnails(scope?: AlbumCoverScope): Promise<number | undefined> {
    if (hasEmptyCoverScope(scope)) {
      return 0;
    }

    await this.updateNewestCovers(scope);
    const scores = await getBestPhotoScoreTable(this.db);

    const outcome = await this.db
      .updateTable('album')
      .set((eb) => ({ albumThumbnailAssetId: albumCoverReplacement(eb, scores) }))
      .$if(scope !== undefined, (qb) => qb.where((eb) => matchesCoverScope(eb, scope!)))
      .where((eb) =>
        eb.or([
          eb.and([eb('albumThumbnailAssetId', 'is', null), eb.exists(albumCoverCandidates(eb).select(sql`1`.as('1')))]),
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

    return Number(outcome[0].numUpdatedRows);
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async isCoverFollowingNewest(albumId: string): Promise<boolean> {
    const { rows } = await sql<{ albumId: string }>`
      SELECT "albumId" FROM public.album_cover_follows_newest WHERE "albumId" = ${albumId}::uuid
    `.execute(this.db);
    return rows.length > 0;
  }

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

  async updateNewestCovers(scope?: AlbumCoverScope, kysely: Kysely<DB> = this.db): Promise<void> {
    if (hasEmptyCoverScope(scope)) {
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
      .$if(scope !== undefined, (qb) => qb.where((eb) => matchesCoverScope(eb, scope!)))
      .where((eb) => eb('album.albumThumbnailAssetId', 'is distinct from', albumNewestCover(eb)))
      .execute();
  }

  async getFirstCoverCandidate(
    assetIds: string[],
    options: { ownerId?: string; shared?: boolean } = {},
  ): Promise<string | undefined> {
    if (assetIds.length === 0) {
      return undefined;
    }

    const scores = await getBestPhotoScoreTable(this.db);
    const mostlyLockedExpr = sql<boolean>`(
      select count(*) filter (where ${isLocked('candidate')}) * 5 > count(*) * 4
      from asset as candidate
      where candidate.id = ${anyUuid(assetIds)}
        and candidate."deletedAt" is null
    )`;
    const ownedByTarget = options.ownerId
      ? sql<boolean>`asset."ownerId" = ${asUuid(options.ownerId)}`
      : sql<boolean>`false`;

    const best = await this.db
      .selectFrom('asset')
      .select('asset.id')
      .where('asset.id', '=', anyUuid(assetIds))
      .where('asset.deletedAt', 'is', null)
      .where((eb) => eb.or([isNotLocked('asset'), ownedByTarget]))
      .$if(Boolean(options.shared), (qb) =>
        qb.where((eb) =>
          eb.or([
            sql<boolean>`not ${nsfwAssetIdExists(sql.ref('asset.id'))}`,
            eb.and([ownedByTarget, eb.or([isLocked('asset'), mostlyLockedExpr])]),
          ]),
        ),
      )
      .orderBy(sql<boolean>`(${isLocked('asset')} and not ${mostlyLockedExpr})`, 'asc')
      .orderBy(sql<boolean>`${nsfwAssetIdExists(sql.ref('asset.id'))}`, 'asc')
      .orderBy(coverAttributeTier(scores, 'asset'), 'desc')
      .orderBy(highStarRating(sql.ref('asset.id')), 'desc')
      .orderBy(bestPhotoRank(scores, sql.ref('asset.id')), 'desc')
      .orderBy('asset.fileCreatedAt', 'desc')
      .orderBy('asset.id', 'desc')
      .limit(1)
      .executeTakeFirst();

    return best?.id;
  }

  async isMostlyLocked(albumId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('album')
      .select(isMostlyLockedAlbum(sql.ref('album.id')).as('mostlyLocked'))
      .where('album.id', '=', asUuid(albumId))
      .executeTakeFirst();
    return row?.mostlyLocked === true;
  }

  async getSharedViewerCovers(
    covers: { albumId: string; coverId: string }[],
    scope: SharedViewerCoverScope,
    options: HiddenContentQueryOptions = {},
  ): Promise<Map<string, string | null>> {
    const requested = new Map(covers.map(({ albumId, coverId }) => [albumId, coverId]));
    if (requested.size === 0) {
      return new Map();
    }

    const scores = await getBestPhotoScoreTable(this.db);
    const rows = await this.db
      .selectFrom('album')
      .innerJoin(
        sql<{ albumId: string; coverId: string }>`unnest(
          ${requested.keys().toArray()}::uuid[], ${requested.values().toArray()}::uuid[]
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

  @GenerateSql({ params: [DummyValue.UUID, { excludeNsfw: true }] })
  getContributorCounts(id: string, options: AlbumReadOptions = {}) {
    return this.db
      .selectFrom('album_asset')
      .innerJoin('asset', 'asset.id', 'assetId')
      .where('asset.deletedAt', 'is', sql.lit(null))
      .where('album_asset.albumId', '=', id)
      .where(notLockedOrOwnedBy(options.lockedOwnerId, 'asset'))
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
          .select((inner) => ['album_asset.albumId', inner.val(targetAssetId).as('assetId')])
          .where('album_asset.assetId', '=', sourceAssetId),
      )
      .onConflict((conflict) => conflict.doNothing())
      .execute();
  }

  private selectMemberAlbums(ownerId: string, { isOwned, isShared }: { isOwned?: boolean; isShared?: boolean }) {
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
          const shared = albumHasExternalShare(eb);
          return isShared ? shared : eb.not(shared);
        }),
      );
  }

  private selectScopedAlbums(
    ownerId: string,
    options: { isOwned?: boolean; isShared?: boolean; excludeIds?: string[]; libraryScope?: LibraryViewScope },
  ) {
    return this.selectMemberAlbums(ownerId, options)
      .$if(Boolean(options.excludeIds?.length), (qb) => qb.where('album.id', 'not in', options.excludeIds!))
      .$if(Boolean(options.libraryScope), (qb) =>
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

  private async findLinkedAlbumsInSpaces(tx: Kysely<DB>, spaceIds: string[]): Promise<string[]> {
    const rows = await tx
      .selectFrom('shared_space_album')
      .select('linkedAlbumId')
      .distinct()
      .where('albumId', '=', anyUuid(spaceIds))
      .where('includeSubAlbums', 'is not', null)
      .execute();
    return rows.map(({ linkedAlbumId }) => linkedAlbumId);
  }

  /**
   * Resolves all non-deleted descendant album IDs (including each root itself) that `userId` can read.
   * Pre-expanding `albumSubtreeIds` avoids a correlated 6-table EXISTS join per asset row in search.
   */
  async getReadableSubtreeAlbumIds(userId: string, rootIds: string[]): Promise<Map<string, string[]>> {
    const result = new Map<string, string[]>();
    if (rootIds.length === 0) {
      return result;
    }

    const rows = await this.db
      .selectFrom('album_closure')
      .innerJoin('album', 'album.id', 'album_closure.id_descendant')
      .innerJoin('album_user', 'album_user.albumId', 'album.id')
      .innerJoin('album as subtree_root', 'subtree_root.id', 'album_closure.id_ancestor')
      .innerJoin('album_user as subtree_root_member', 'subtree_root_member.albumId', 'subtree_root.id')
      .select(['album_closure.id_ancestor as rootId', 'album_closure.id_descendant as albumId'])
      .where('album_closure.id_ancestor', '=', anyUuid(rootIds))
      .where('subtree_root.deletedAt', 'is', null)
      .where('subtree_root_member.userId', '=', asUuid(userId))
      .where('album.deletedAt', 'is', null)
      .where('album_user.userId', '=', asUuid(userId))
      .execute();

    for (const { rootId, albumId } of rows) {
      const list = result.get(rootId);
      if (list) {
        list.push(albumId);
      } else {
        result.set(rootId, [albumId]);
      }
    }

    return result;
  }

  private async clearSourceProvenance(removed: { albumId: string; assetId: string }[]): Promise<void> {
    if (removed.length === 0) {
      return;
    }

    const albumIds = removed.map(({ albumId }) => albumId);
    const assetIds = removed.map(({ assetId }) => assetId);

    await sql`
      DELETE FROM public.album_source_asset provenance
      USING public.album_source_link link,
        unnest(${albumIds}::uuid[], ${assetIds}::uuid[]) AS removed("albumId", "assetId")
      WHERE provenance."linkId" = link.id
        AND link."albumId" = removed."albumId"
        AND provenance."assetId" = removed."assetId"
    `.execute(this.db);

    await sql`
      UPDATE public.icloud_membership provenance SET "addedBySync"=false
      FROM unnest(${albumIds}::uuid[], ${assetIds}::uuid[]) AS removed("albumId", "assetId")
      WHERE provenance."albumId"=removed."albumId" AND provenance."assetId"=removed."assetId"
    `.execute(this.db);
  }

  private async removeCustomPositions(
    { albumIds = [], userId }: { albumIds?: string[]; userId?: string },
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

  private async removeFollowNewestFlags(albumIds: string[], tx: Transaction<DB>): Promise<void> {
    if (albumIds.length === 0) {
      return;
    }
    await sql`
      DELETE FROM public.album_cover_follows_newest WHERE "albumId" = ANY(${albumIds}::uuid[])
    `.execute(tx);
  }
}
