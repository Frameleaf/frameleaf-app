import { Injectable } from '@nestjs/common';
import {
  type ExpressionBuilder,
  type Insertable,
  type Kysely,
  type RawBuilder,
  type Transaction,
  type Updateable,
  sql,
} from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { LibraryStatsResponseDto, ManagedUploadsStatsResponseDto } from 'src/dtos/library.dto.js';
import {
  AlbumKind,
  AssetType,
  AssetVisibility,
  MediaOperationKind,
  MediaOperationStatus,
  UserStatus,
} from 'src/enum.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { DB } from 'src/schema/index.js';
import { LibraryFolderAlbumTable } from 'src/schema/tables/library-folder-album.table.js';
import { LibraryTable } from 'src/schema/tables/library.table.js';
import { asUuid, isNotLockedAsset } from 'src/utils/database.js';
import { folderOf, isFolderPhoto } from 'src/utils/folder-albums.js';
import { LibraryScanStopReason, libraryPathsFingerprint } from 'src/utils/library-scan.js';
import { isNotLocked } from 'src/utils/locked.js';

const FOLDER_ALBUM_MOVED_CHANGE_KIND = 'album.folder_album_moved';

/**
 * Aggregated counts describing what removing an external library affects.
 * Locked assets are excluded from all user-facing counts; `all` includes them for change detection.
 */
export type LibraryRemovalCounts = {
  photos: number;
  videos: number;
  usage: number;
  offline: number;
  albums: number;
  sharedLinks: number;
  faces: number;
  /** Total asset count including locked items, used solely to detect drift between review and removal. */
  all: number;
};

export enum AssetSyncResult {
  DO_NOTHING,
  UPDATE,
  OFFLINE,
  CHECK_OFFLINE,
}

/** Deduplicated original byte usage across distinct `originalPath` values within `scope`. */
const distinctOriginalUsage = (scope: RawBuilder<unknown>) =>
  sql<number>`(
    SELECT coalesce(sum("size"), 0)::bigint FROM (
      SELECT DISTINCT ON ("scoped"."originalPath") "scoped_exif"."fileSizeInByte" AS "size"
      FROM "asset" AS "scoped"
      LEFT JOIN "asset_exif" AS "scoped_exif" ON "scoped_exif"."assetId" = "scoped"."id"
      WHERE "scoped"."deletedAt" IS NULL AND ${isNotLocked('scoped')} AND ${scope}
    ) AS "distinct_originals"
  )`;

const visibleUnlockedMediaFilter = (eb: ExpressionBuilder<any, any>, assetType: AssetType) =>
  eb.and([
    eb('asset.type', '=', assetType),
    eb('asset.visibility', '!=', AssetVisibility.Hidden),
    isNotLockedAsset(eb),
  ]);

@Injectable()
export class LibraryRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  @GenerateSql({ params: [DummyValue.UUID] })
  get(id: string, withDeleted = false) {
    return this.db
      .selectFrom('library')
      .selectAll('library')
      .where('library.id', '=', id)
      .$if(!withDeleted, (qb) => qb.where('library.deletedAt', 'is', null))
      .executeTakeFirst();
  }

  @GenerateSql({ params: [] })
  getAll(withDeleted = false) {
    return this.db
      .selectFrom('library')
      .selectAll('library')
      .orderBy('createdAt', 'asc')
      .$if(!withDeleted, (qb) => qb.where('library.deletedAt', 'is', null))
      .execute();
  }

  /** Counts visible, non-locked photos and videos per library ID. */
  async getAssetCounts(ids: string[]): Promise<Map<string, number>> {
    if (ids.length === 0) {
      return new Map();
    }

    const rows = await this.db
      .selectFrom('asset')
      .select((eb) => ['asset.libraryId', eb.fn.countAll<number>().as('count')])
      .where(
        'asset.libraryId',
        'in',
        ids.map((libraryId) => asUuid(libraryId)),
      )
      .where('asset.deletedAt', 'is', null)
      .where('asset.type', 'in', [AssetType.Image, AssetType.Video])
      .where('asset.visibility', '!=', AssetVisibility.Hidden)
      .where(isNotLocked('asset'))
      .groupBy('asset.libraryId')
      .execute();

    return new Map(rows.map((row) => [row.libraryId!, Number(row.count)]));
  }

  @GenerateSql()
  getAllDeleted() {
    return this.db
      .selectFrom('library')
      .selectAll('library')
      .where('library.deletedAt', 'is not', null)
      .orderBy('createdAt', 'asc')
      .execute();
  }

  create(library: Insertable<LibraryTable>) {
    return this.db.insertInto('library').values(library).returningAll().executeTakeFirstOrThrow();
  }

  async delete(id: string) {
    await this.db.deleteFrom('library').where('library.id', '=', id).execute();
  }

  /** Atomically removes a soft-deleted library once no assets remain associated with it. */
  async deleteIfRemovedAndEmpty(id: string): Promise<boolean> {
    const libraryUuid = asUuid(id);
    const result = await this.db
      .deleteFrom('library')
      .where('library.id', '=', libraryUuid)
      .where('library.deletedAt', 'is not', null)
      .where((eb) =>
        eb.not(eb.exists(eb.selectFrom('asset').select('asset.id').where('asset.libraryId', '=', libraryUuid))),
      )
      .executeTakeFirst();

    return Number(result.numDeletedRows) > 0;
  }

  async softDelete(id: string) {
    await this.db.updateTable('library').set({ deletedAt: new Date() }).where('library.id', '=', id).execute();
  }

  update(id: string, library: Updateable<LibraryTable>) {
    return this.db
      .updateTable('library')
      .set(library)
      .where('library.id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async getStatistics(id: string): Promise<LibraryStatsResponseDto | undefined> {
    const summary = await this.db
      .selectFrom('library')
      .innerJoin('asset', 'asset.libraryId', 'library.id')
      .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .select((eb) =>
        eb.fn
          .countAll<number>()
          .filterWhere((filter) => visibleUnlockedMediaFilter(filter, AssetType.Image))
          .as('photos'),
      )
      .select((eb) =>
        eb.fn
          .countAll<number>()
          .filterWhere((filter) => visibleUnlockedMediaFilter(filter, AssetType.Video))
          .as('videos'),
      )
      .select((eb) => eb.fn.coalesce((inner) => inner.fn.sum('asset_exif.fileSizeInByte'), eb.val(0)).as('usage'))
      .where('asset.deletedAt', 'is', null)
      .where(isNotLocked('asset'))
      .groupBy('library.id')
      .where('library.id', '=', id)
      .executeTakeFirst();

    if (!summary) {
      const zero = sql<number>`0::int`;
      return this.db
        .selectFrom('library')
        .select(zero.as('photos'))
        .select(zero.as('videos'))
        .select(zero.as('usage'))
        .select(zero.as('usagePhysical'))
        .select(zero.as('total'))
        .where('library.id', '=', id)
        .executeTakeFirst();
    }

    const physical = await this.db
      .selectNoFrom(distinctOriginalUsage(sql`"scoped"."libraryId" = ${asUuid(id)}`).as('usagePhysical'))
      .executeTakeFirstOrThrow();

    return {
      photos: summary.photos,
      videos: summary.videos,
      usage: summary.usage,
      usagePhysical: Number(physical.usagePhysical),
      total: summary.photos + summary.videos,
    };
  }

  /**
   * Computes per-user statistics for managed uploads (assets outside external libraries),
   * excluding hidden and locked items.
   */
  @GenerateSql()
  async getManagedUploadStatistics(): Promise<ManagedUploadsStatsResponseDto[]> {
    const rows = await this.db
      .selectFrom('user')
      .leftJoin('asset', (join) =>
        join
          .onRef('asset.ownerId', '=', 'user.id')
          .on('asset.libraryId', 'is', null)
          .on('asset.deletedAt', 'is', null)
          .on(isNotLocked('asset')),
      )
      .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .select('user.id as ownerId')
      .select((eb) =>
        eb.fn
          .countAll<number>()
          .filterWhere((filter) => visibleUnlockedMediaFilter(filter, AssetType.Image))
          .as('photos'),
      )
      .select((eb) =>
        eb.fn
          .countAll<number>()
          .filterWhere((filter) => visibleUnlockedMediaFilter(filter, AssetType.Video))
          .as('videos'),
      )
      .select((eb) => eb.fn.coalesce(eb.fn.sum<number>('asset_exif.fileSizeInByte'), eb.lit(0)).as('usage'))
      .select(
        distinctOriginalUsage(sql`"scoped"."libraryId" IS NULL AND "scoped"."ownerId" = "user"."id"`).as(
          'usagePhysical',
        ),
      )
      .select((eb) =>
        eb.fn
          .max('asset.createdAt')
          .filterWhere((filter) =>
            filter.and([
              filter('asset.type', 'in', [AssetType.Image, AssetType.Video]),
              filter('asset.visibility', '!=', AssetVisibility.Hidden),
              isNotLockedAsset(filter),
            ]),
          )
          .as('lastAddedAt'),
      )
      .where('user.deletedAt', 'is', null)
      .where('user.status', '=', UserStatus.Active)
      .groupBy('user.id')
      .orderBy('user.createdAt', 'asc')
      .execute();

    return rows.map((row) => {
      const photos = Number(row.photos);
      const videos = Number(row.videos);
      return {
        ownerId: row.ownerId,
        photos,
        videos,
        total: photos + videos,
        usage: Number(row.usage),
        usagePhysical: Number(row.usagePhysical),
        lastAddedAt: row.lastAddedAt ? new Date(row.lastAddedAt) : null,
      };
    });
  }

  /** Executes scan mutations inside a fenced transaction verifying claim liveness, library settings, and owner status. */
  async withScanClaim<T>(
    claim: { operationId: string; claimToken: string; libraryId: string; fingerprint: string; leaseMs?: number },
    mutate: (assets: AssetRepository, library: LibraryRepository) => Promise<T>,
    executor?: Transaction<DB>,
  ): Promise<{ value: T } | { stopReason: LibraryScanStopReason } | undefined> {
    const runFenced = async (
      tx: Transaction<DB>,
    ): Promise<{ value: T } | { stopReason: LibraryScanStopReason } | undefined> => {
      const activeOperation = await tx
        .selectFrom('media_operation')
        .select('id')
        .where('id', '=', claim.operationId)
        .where('claimToken', '=', claim.claimToken)
        .where('kind', '=', MediaOperationKind.LibraryScan)
        .where('status', '=', MediaOperationStatus.Rendering)
        .where('claimExpiresAt', '>', sql<Date>`clock_timestamp()`)
        .where('cancelRequestedAt', 'is', null)
        .where('pauseRequestedAt', 'is', null)
        .forUpdate()
        .executeTakeFirst();

      if (!activeOperation) {
        return undefined;
      }

      if (claim.leaseMs) {
        await tx
          .updateTable('media_operation')
          .set({
            heartbeatAt: sql<Date>`clock_timestamp()`,
            claimExpiresAt: sql<Date>`greatest("claimExpiresAt", clock_timestamp() + ${sql.lit(claim.leaseMs)} * interval '1 millisecond')`,
          })
          .where('id', '=', claim.operationId)
          .execute();
      }

      const library = await tx
        .selectFrom('library')
        .selectAll()
        .where('id', '=', claim.libraryId)
        .forShare()
        .executeTakeFirst();

      if (!library || library.deletedAt) {
        return { stopReason: 'library_removed' };
      }
      if (libraryPathsFingerprint(library) !== claim.fingerprint) {
        return { stopReason: 'paths_changed' };
      }

      const owner = await tx
        .selectFrom('user')
        .select(['id', 'deletedAt', 'status'])
        .where('id', '=', library.ownerId)
        .forKeyShare()
        .executeTakeFirst();

      if (!owner || owner.deletedAt || owner.status !== UserStatus.Active) {
        return { stopReason: 'owner_deleted' };
      }

      return { value: await mutate(new AssetRepository(tx), new LibraryRepository(tx)) };
    };

    return executor ? runFenced(executor) : this.db.transaction().execute(runFenced);
  }

  /** Fetches a keyset page of library assets ordered by `originalPath` for sequential disk traversal. */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.STRING, 1000] })
  getAssetIdPage(libraryId: string, afterPath: string | null, take: number) {
    return this.db
      .selectFrom('asset')
      .select(['asset.id', 'asset.originalPath'])
      .where('asset.libraryId', '=', asUuid(libraryId))
      .$if(afterPath !== null, (qb) => qb.where('asset.originalPath', '>', afterPath!))
      .orderBy('asset.originalPath', 'asc')
      .limit(take)
      .execute();
  }

  /** Counts online, non-trashed assets inside `libraryId` whose paths reside under `folder`. */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.STRING] })
  async countOnlineAssetsUnder(libraryId: string, folder: string): Promise<number> {
    const pathPrefix = folder === '/' ? '/' : `${folder}/`;
    const { count } = await this.db
      .selectFrom('asset')
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .where('asset.libraryId', '=', asUuid(libraryId))
      .where('asset.isOffline', '=', false)
      .where('asset.deletedAt', 'is', null)
      .where(sql<boolean>`starts_with("asset"."originalPath", ${pathPrefix})`)
      .executeTakeFirstOrThrow();

    return Number(count);
  }

  /** Computes impact counts shown before removing an external library. */
  @GenerateSql({ params: [DummyValue.UUID] })
  async getRemovalCounts(libraryId: string): Promise<LibraryRemovalCounts> {
    const libraryUuid = asUuid(libraryId);
    const unlockedAssetIds = this.db
      .selectFrom('asset')
      .select('asset.id')
      .where('asset.libraryId', '=', libraryUuid)
      .where((eb) => isNotLockedAsset(eb));

    const result = await this.db
      .selectNoFrom((eb) => [
        eb
          .selectFrom('asset')
          .select((inner) =>
            inner.fn
              .countAll<number>()
              .filterWhere((filter) => visibleUnlockedMediaFilter(filter, AssetType.Image))
              .as('count'),
          )
          .where('asset.libraryId', '=', libraryUuid)
          .as('photos'),
        eb
          .selectFrom('asset')
          .select((inner) =>
            inner.fn
              .countAll<number>()
              .filterWhere((filter) => visibleUnlockedMediaFilter(filter, AssetType.Video))
              .as('count'),
          )
          .where('asset.libraryId', '=', libraryUuid)
          .as('videos'),
        eb
          .selectFrom('asset')
          .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
          .select((inner) =>
            inner.fn.coalesce(inner.fn.sum<number>('asset_exif.fileSizeInByte'), inner.lit(0)).as('usage'),
          )
          .where('asset.libraryId', '=', libraryUuid)
          .where((inner) => isNotLockedAsset(inner))
          .as('usage'),
        eb
          .selectFrom('asset')
          .select((inner) => inner.fn.countAll<number>().as('count'))
          .where('asset.libraryId', '=', libraryUuid)
          .where('asset.isOffline', '=', true)
          .where((inner) => isNotLockedAsset(inner))
          .as('offline'),
        eb
          .selectFrom('album_asset')
          .select((inner) => inner.fn.count<number>('album_asset.albumId').distinct().as('count'))
          .where('album_asset.assetId', 'in', unlockedAssetIds)
          .as('albums'),
        eb
          .selectFrom('shared_link_asset')
          .select((inner) => inner.fn.count<number>('shared_link_asset.sharedLinkId').distinct().as('count'))
          .where('shared_link_asset.assetId', 'in', unlockedAssetIds)
          .as('sharedLinks'),
        eb
          .selectFrom('asset_face')
          .select((inner) => inner.fn.countAll<number>().as('count'))
          .where('asset_face.assetId', 'in', unlockedAssetIds)
          .where('asset_face.deletedAt', 'is', null)
          .as('faces'),
        eb
          .selectFrom('asset')
          .select((inner) => inner.fn.countAll<number>().as('count'))
          .where('asset.libraryId', '=', libraryUuid)
          .as('all'),
      ])
      .executeTakeFirstOrThrow();

    return {
      photos: Number(result.photos ?? 0),
      videos: Number(result.videos ?? 0),
      usage: Number(result.usage ?? 0),
      offline: Number(result.offline ?? 0),
      albums: Number(result.albums ?? 0),
      sharedLinks: Number(result.sharedLinks ?? 0),
      faces: Number(result.faces ?? 0),
      all: Number(result.all ?? 0),
    };
  }

  streamAssetIds(libraryId: string) {
    return this.db.selectFrom('asset').select(['id']).where('libraryId', '=', libraryId).stream();
  }

  /* Folder albums */

  /** Counts visible folder-album photos and total online non-locked items per folder path. */
  @GenerateSql({ params: [DummyValue.UUID] })
  async getFolderPhotoCounts(libraryId: string): Promise<{ folderPath: string; photos: number; items: number }[]> {
    const { rows } = await sql<{ folderPath: string; photos: string; items: string }>`
      SELECT
        ${folderOf('asset')} AS "folderPath",
        count(*) FILTER (WHERE ${isFolderPhoto('asset')}) AS photos,
        count(*) AS items
      FROM asset
      WHERE asset."libraryId" = ${asUuid(libraryId)}
        AND asset."isOffline" = false
        AND asset."deletedAt" IS NULL
        AND ${isNotLocked('asset')}
      GROUP BY 1
    `.execute(this.db);

    return rows.map((row) => ({
      folderPath: row.folderPath,
      photos: Number(row.photos),
      items: Number(row.items),
    }));
  }

  /** Lists distinct non-locked folder paths beneath any prefix in `under`, including offline and trashed items. */
  @GenerateSql({ params: [DummyValue.UUID, [DummyValue.STRING]] })
  async getFolderPaths(libraryId: string, under: string[]): Promise<string[]> {
    if (under.length === 0) {
      return [];
    }

    const { rows } = await sql<{ folderPath: string }>`
      SELECT DISTINCT ${folderOf('asset')} AS "folderPath"
      FROM asset
      WHERE asset."libraryId" = ${asUuid(libraryId)}
        AND ${isNotLocked('asset')}
        AND EXISTS (
          SELECT 1
          FROM unnest(${under}::text[]) AS gone(path)
          WHERE starts_with(asset."originalPath", gone.path || '/')
        )
    `.execute(this.db);

    return rows.map(({ folderPath }) => folderPath);
  }

  /** Fetches the folder-album link with `linkId` along with any links targeting `albumId`. */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID] })
  getFolderAlbumLinks(linkId: string, albumId: string) {
    return this.db
      .selectFrom('library_folder_album')
      .select(['id', 'albumId'])
      .where((eb) => eb.or([eb('id', '=', asUuid(linkId)), eb('albumId', '=', asUuid(albumId))]))
      .execute();
  }

  /** Counts total active folder albums and how many plain folder albums currently contain no active assets. */
  @GenerateSql({ params: [DummyValue.UUID] })
  async getFolderAlbumCounts(libraryId: string): Promise<{ albums: number; empty: number }> {
    const { rows } = await sql<{ albums: string; empty: string }>`
      SELECT
        count(*) AS albums,
        count(*) FILTER (
          WHERE album.kind = ${sql.lit(AlbumKind.Album)}
            AND NOT EXISTS (
              SELECT 1
              FROM album_asset member
              JOIN asset ON asset.id = member."assetId"
              WHERE member."albumId" = album.id
                AND asset."deletedAt" IS NULL
            )
        ) AS empty
      FROM library_folder_album link
      JOIN album ON album.id = link."albumId" AND album."deletedAt" IS NULL
      WHERE link."libraryId" = ${asUuid(libraryId)}
    `.execute(this.db);

    return {
      albums: Number(rows[0]?.albums ?? 0),
      empty: Number(rows[0]?.empty ?? 0),
    };
  }

  /**
   * Marks folder albums as kept (`isKept = true`) or restores automatic management (`isKept = false`),
   * preserving kept status on albums previously merged into another album.
   */
  @GenerateSql({ params: [DummyValue.UUID, true] })
  async setFolderAlbumsKept(libraryId: string, kept: boolean): Promise<void> {
    await sql`
      UPDATE library_folder_album link
      SET "isKept" = ${kept}
      WHERE link."libraryId" = ${asUuid(libraryId)}
        AND (
          ${kept}
          OR NOT EXISTS (
            SELECT 1
            FROM album_change change
            WHERE change.kind = ${FOLDER_ALBUM_MOVED_CHANGE_KIND}
              AND change."albumId" = link."albumId"
              AND change.after->>'id' = link.id::text
          )
        )
    `.execute(this.db);
  }

  /** Lists all folder-album mappings for a library together with live album metadata. */
  @GenerateSql({ params: [DummyValue.UUID] })
  getFolderAlbums(libraryId: string) {
    return this.db
      .selectFrom('library_folder_album')
      .innerJoin('album', 'album.id', 'library_folder_album.albumId')
      .select([
        'library_folder_album.id',
        'library_folder_album.libraryId',
        'library_folder_album.folderPath',
        'library_folder_album.albumId',
        'library_folder_album.isUserEdited',
        'library_folder_album.isKept',
        'library_folder_album.displayChoices',
        'album.albumName',
        'album.parentId',
        'album.kind',
        'album.deletedAt',
      ])
      .where('library_folder_album.libraryId', '=', asUuid(libraryId))
      .orderBy('library_folder_album.folderPath')
      .execute();
  }

  createFolderAlbum(value: Insertable<LibraryFolderAlbumTable>) {
    return this.db.insertInto('library_folder_album').values(value).returningAll().executeTakeFirstOrThrow();
  }

  async updateFolderAlbum(id: string, value: Updateable<LibraryFolderAlbumTable>): Promise<void> {
    await this.db.updateTable('library_folder_album').set(value).where('id', '=', id).execute();
  }

  async deleteFolderAlbum(id: string): Promise<void> {
    await this.db.deleteFrom('library_folder_album').where('id', '=', id).execute();
  }

  /** Removes all folder-album links for a library while leaving the underlying albums intact. */
  @GenerateSql({ params: [DummyValue.UUID] })
  async deleteFolderAlbums(libraryId: string): Promise<{ albumId: string; folderPath: string }[]> {
    return this.db
      .deleteFrom('library_folder_album')
      .where('libraryId', '=', asUuid(libraryId))
      .returning(['albumId', 'folderPath'])
      .execute();
  }

  /** Fetches file name and mtime signatures across disappeared and newly discovered folders to match renames. */
  @GenerateSql({ params: [DummyValue.UUID, [DummyValue.STRING], [DummyValue.STRING]] })
  async getFolderFileKeys(
    libraryId: string,
    goneFolders: string[],
    newFolders: string[],
  ): Promise<{ folderPath: string; originalFileName: string; fileModifiedAt: Date; gone: boolean }[]> {
    if (goneFolders.length === 0 || newFolders.length === 0) {
      return [];
    }

    const { rows } = await sql<{ folderPath: string; originalFileName: string; fileModifiedAt: Date; gone: boolean }>`
      SELECT folder.path AS "folderPath", asset."originalFileName", asset."fileModifiedAt", folder.gone
      FROM asset
      JOIN (
        SELECT unnest(${goneFolders}::text[]) AS path, true AS gone
        UNION ALL
        SELECT unnest(${newFolders}::text[]) AS path, false AS gone
      ) folder ON folder.path = ${folderOf('asset')}
      WHERE asset."libraryId" = ${asUuid(libraryId)}
        AND (folder.gone OR ${isFolderPhoto('asset')})
    `.execute(this.db);

    return rows;
  }

  /** Identifies folder albums that contain manually added assets outside their mapped library folders. */
  @GenerateSql({ params: [DummyValue.UUID, [{ folderPath: DummyValue.STRING, albumId: DummyValue.UUID }]] })
  async getFolderAlbumsWithOtherItems(
    libraryId: string,
    folders: { folderPath: string; albumId: string }[],
  ): Promise<Set<string>> {
    if (folders.length === 0) {
      return new Set();
    }

    const distinctAlbumIds = [...new Set(folders.map(({ albumId }) => albumId))];
    const mappedPaths = folders.map(({ folderPath }) => folderPath);
    const mappedAlbumIds = folders.map(({ albumId }) => albumId);

    const { rows } = await sql<{ albumId: string }>`
      SELECT DISTINCT member."albumId"
      FROM album_asset member
      JOIN asset ON asset.id = member."assetId"
      WHERE member."albumId" = ANY(${distinctAlbumIds}::uuid[])
        AND NOT (
          asset."libraryId" IS NOT DISTINCT FROM ${asUuid(libraryId)}
          AND EXISTS (
            SELECT 1
            FROM unnest(${mappedPaths}::text[], ${mappedAlbumIds}::uuid[]) AS folder(path, "albumId")
            WHERE folder."albumId" = member."albumId"
              AND folder.path = ${folderOf('asset')}
          )
        )
    `.execute(this.db);

    return new Set(rows.map(({ albumId }) => albumId));
  }
}
