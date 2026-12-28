import { Injectable } from '@nestjs/common';
import {
  type ExpressionBuilder,
  type Insertable,
  type Kysely,
  type Selectable,
  type ShallowDehydrateObject,
  type Updateable,
  sql,
} from 'kysely';
import { jsonArrayFrom, jsonObjectFrom } from 'kysely/helpers/postgres';
import { omit } from 'lodash-es';
import { InjectKysely } from 'nestjs-kysely';
import type { HiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import { Album, SharedLinkSubAlbum, columns } from 'src/database.js';
import { ChunkedArray, DATABASE_PARAMETER_CHUNK_SIZE, DummyValue, GenerateSql } from 'src/decorators.js';
import { AlbumKind, AlbumUserRole, AssetOrder, AssetType, SharedLinkType } from 'src/enum.js';
import { DB } from 'src/schema/index.js';
import { AssetExifTable } from 'src/schema/tables/asset-exif.table.js';
import { AssetTable } from 'src/schema/tables/asset.table.js';
import { SharedLinkActivityTable } from 'src/schema/tables/shared-link-activity.table.js';
import { SharedLinkOptionTable } from 'src/schema/tables/shared-link-option.table.js';
import { SharedLinkUploadTable } from 'src/schema/tables/shared-link-upload.table.js';
import { SharedLinkTable } from 'src/schema/tables/shared-link.table.js';
import { assetInAlbums, linkAlbumContentIds, linkAlbumIds, linkIncludesSubAlbums } from 'src/utils/album-subtree.js';
import { anyUuid, asUuid, isPrintBack, withHiddenContentFilter } from 'src/utils/database.js';
import { isNotLocked } from 'src/utils/locked.js';

export type SharedLinkSearchOptions = HiddenContentQueryOptions & {
  userId: string;
  id?: string;
  albumId?: string;
  /** Page size limit when listing links newest first with keyset cursors. */
  take?: number;
  /** Keyset cursor for links older than `(at, id)`. */
  after?: { at: string; id: string };
};

export type SharedLinkActivity = {
  sharedLinkId: string;
  viewCount: number;
  downloadCount: number;
  lastViewedAt: Date | null;
  lastDownloadedAt: Date | null;
};

export type SharedLinkUpload = {
  assetId: string;
  uploaderName: string | null;
  createdAt: Date;
  type: AssetType;
};

type SharedLinkPrivacyOptions = HiddenContentQueryOptions;
type SharedLinkUploadSchema = Pick<DB, 'asset'> & { shared_link_upload: SharedLinkUploadTable };
type SharedLinkActivitySchema = { shared_link_activity: SharedLinkActivityTable };
type SharedLinkOptionPatch = { webSizeOnly?: boolean; includeSubAlbums?: boolean };

const LINK_COVER_LIMIT = 4;

export const withExifInfo = (eb: ExpressionBuilder<DB, 'asset'>) =>
  eb.selectFrom('asset_exif').select(columns.exif).whereRef('asset_exif.assetId', '=', 'asset.id').as('exifInfo');

const selectAlbumOwner = (eb: ExpressionBuilder<DB, 'album'>) =>
  eb
    .selectFrom('user')
    .select(columns.user)
    .where((userEb) =>
      userEb.exists(
        userEb
          .selectFrom('album_user')
          .where('album_user.role', '=', sql.lit(AlbumUserRole.Owner))
          .whereRef('album_user.albumId', '=', 'album.id')
          .whereRef('album_user.userId', '=', 'user.id'),
      ),
    )
    .where('user.deletedAt', 'is', null)
    .as('owner');

const selectLinkAlbum = (eb: ExpressionBuilder<DB, 'shared_link'>) =>
  eb
    .selectFrom('album')
    .selectAll('album')
    .whereRef('album.id', '=', 'shared_link.albumId')
    .where('album.deletedAt', 'is', null);

const isLinkVisibleInListing = (eb: ExpressionBuilder<DB, 'shared_link'>) =>
  eb.or([
    eb('shared_link.type', '=', SharedLinkType.Individual),
    eb.exists(
      selectLinkAlbum(eb)
        .innerJoinLateral(selectAlbumOwner, (join) => join.onTrue())
        .clearSelect()
        .select(sql.lit(1).as('one')),
    ),
  ]);

const selectDirectLinkAssets = (eb: ExpressionBuilder<DB, 'shared_link'>, options: SharedLinkPrivacyOptions = {}) =>
  eb
    .selectFrom('shared_link_asset')
    .whereRef('shared_link.id', '=', 'shared_link_asset.sharedLinkId')
    .innerJoin('asset', 'asset.id', 'shared_link_asset.assetId')
    .where('asset.deletedAt', 'is', null)
    .where(isNotLocked('asset'))
    .where(sql<boolean>`not ${isPrintBack('asset')}`)
    .$call((qb) => withHiddenContentFilter(qb, options))
    .selectAll('asset')
    .orderBy('asset.fileCreatedAt', 'asc');

const selectAlbumLinkAssets = (eb: ExpressionBuilder<DB, 'shared_link'>, options: SharedLinkPrivacyOptions = {}) =>
  eb
    .selectFrom('asset')
    .where(
      assetInAlbums(
        linkAlbumIds(sql.ref('shared_link.albumId'), sql.ref('shared_link.userId'), linkIncludesSubAlbums()),
      ),
    )
    .where('asset.deletedAt', 'is', null)
    .where(isNotLocked('asset'))
    .where(sql<boolean>`not ${isPrintBack('asset')}`)
    .$call((qb) => withHiddenContentFilter(qb, options));

const selectLinkOwnerName = (eb: ExpressionBuilder<DB, 'shared_link'>) =>
  jsonObjectFrom(
    eb
      .selectFrom('user')
      .select('user.name')
      .whereRef('user.id', '=', 'shared_link.userId')
      .where('user.deletedAt', 'is', null),
  ).as('owner');

const selectOptionFlag = <K extends 'webSizeOnly' | 'includeSubAlbums'>(
  eb: ExpressionBuilder<DB, 'shared_link'>,
  column: K,
) =>
  eb.fn
    .coalesce(
      eb
        .selectFrom('shared_link_option')
        .select(`shared_link_option.${column}` as const)
        .whereRef('shared_link_option.sharedLinkId', '=', 'shared_link.id'),
      sql<boolean>`false`,
    )
    .as(column);

const selectWebSizeOnly = (eb: ExpressionBuilder<DB, 'shared_link'>) => selectOptionFlag(eb, 'webSizeOnly');
const selectIncludeSubAlbums = (eb: ExpressionBuilder<DB, 'shared_link'>) => selectOptionFlag(eb, 'includeSubAlbums');

const selectUploadCount = () =>
  sql<number>`(select count(*)::int from shared_link_upload where shared_link_upload."linkId" = "shared_link"."id")`.as(
    'uploadCount',
  );

@Injectable()
export class SharedLinkRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID, { excludeNsfw: true }] })
  get(userId: string, id: string, options: SharedLinkPrivacyOptions = {}) {
    return this.db
      .selectFrom('shared_link')
      .selectAll('shared_link')
      .select((eb) =>
        jsonArrayFrom(
          selectDirectLinkAssets(eb, options)
            .innerJoinLateral(withExifInfo, (join) => join.onTrue())
            .select((assetEb) => assetEb.fn.toJson('exifInfo').as('exifInfo')),
        ).as('assets'),
      )
      .select(selectLinkOwnerName)
      .select(selectWebSizeOnly)
      .select(selectIncludeSubAlbums)
      .select(selectUploadCount)
      .leftJoinLateral(
        (eb) =>
          selectLinkAlbum(eb)
            .leftJoinLateral(
              (albumEb) =>
                albumEb
                  .selectFrom('asset')
                  .selectAll('asset')
                  .where(
                    assetInAlbums(
                      linkAlbumIds(sql.ref('album.id'), sql.ref('shared_link.userId'), linkIncludesSubAlbums()),
                    ),
                  )
                  .where('asset.deletedAt', 'is', null)
                  .where(isNotLocked('asset'))
                  .where(sql<boolean>`not ${isPrintBack('asset')}`)
                  .$call((qb) => withHiddenContentFilter(qb, options))
                  .innerJoinLateral(withExifInfo, (join) => join.onTrue())
                  .select((assetEb) => assetEb.fn.toJson(assetEb.table('exifInfo')).as('exifInfo'))
                  .orderBy('asset.fileCreatedAt', 'asc')
                  .as('assets'),
              (join) => join.onTrue(),
            )
            .innerJoinLateral(selectAlbumOwner, (join) => join.onTrue())
            .select((albumEb) =>
              albumEb.fn
                .coalesce(
                  albumEb.fn
                    .jsonAgg('assets')
                    .orderBy('assets.fileCreatedAt', 'asc')
                    .filterWhere('assets.id', 'is not', null),
                  sql`'[]'`,
                )
                .as('assets'),
            )
            .select((albumEb) => albumEb.fn.toJson('owner').as('owner'))
            .groupBy(['album.id', sql`"owner".*`])
            .as('album'),
        (join) => join.onTrue(),
      )
      .select((eb) => eb.fn.toJson(eb.table('album')).$castTo<ShallowDehydrateObject<Album> | null>().as('album'))
      .where('shared_link.id', '=', id)
      .where('shared_link.userId', '=', userId)
      .where((eb) => eb.or([eb('shared_link.type', '=', SharedLinkType.Individual), eb('album.id', 'is not', null)]))
      .orderBy('shared_link.createdAt', 'desc')
      .executeTakeFirst();
  }

  /** Counts visible album and individual links for a user without hydrating link payloads. */
  @GenerateSql({ params: [DummyValue.UUID] })
  async getCounts(userId: string): Promise<{ album: number; individual: number }> {
    const rows = await this.db
      .selectFrom('shared_link')
      .select('shared_link.type')
      .select(sql<number>`count(*)::int`.as('count'))
      .where('shared_link.userId', '=', userId)
      .where(isLinkVisibleInListing)
      .groupBy('shared_link.type')
      .execute();

    const byType = new Map(rows.map((row) => [row.type, row.count]));
    return {
      album: byType.get(SharedLinkType.Album) ?? 0,
      individual: byType.get(SharedLinkType.Individual) ?? 0,
    };
  }

  @GenerateSql(
    { params: [{ userId: DummyValue.UUID, albumId: DummyValue.UUID }] },
    {
      name: 'page',
      params: [{ userId: DummyValue.UUID, take: 60, after: { at: '2026-01-01 00:00:00+00', id: DummyValue.UUID } }],
    },
  )
  getAll({ userId, id, albumId, take, after, ...options }: SharedLinkSearchOptions) {
    return this.db
      .selectFrom('shared_link')
      .selectAll('shared_link')
      .select((eb) => jsonArrayFrom(selectDirectLinkAssets(eb, options).limit(LINK_COVER_LIMIT)).as('assets'))
      .select(selectWebSizeOnly)
      .select(selectIncludeSubAlbums)
      .select(selectUploadCount)
      .select((eb) =>
        eb
          .case()
          .when('shared_link.type', '=', SharedLinkType.Album)
          .then(selectAlbumLinkAssets(eb, options).select(sql<number>`count(*)::int`.as('count')))
          .else(
            selectDirectLinkAssets(eb, options)
              .clearSelect()
              .clearOrderBy()
              .select(sql<number>`count(*)::int`.as('count')),
          )
          .end()
          .as('assetCount'),
      )
      .select((eb) =>
        jsonArrayFrom(
          selectAlbumLinkAssets(eb, options)
            .innerJoin('album as cover_album', 'cover_album.id', 'shared_link.albumId')
            .select('asset.id')
            .orderBy((orderEb) => orderEb('asset.id', '=', orderEb.ref('cover_album.albumThumbnailAssetId')), 'desc')
            .orderBy('asset.fileCreatedAt', 'desc')
            .limit(LINK_COVER_LIMIT),
        ).as('coverAssets'),
      )
      .where('shared_link.userId', '=', userId)
      .leftJoinLateral(
        (eb) =>
          selectLinkAlbum(eb)
            .innerJoinLateral(selectAlbumOwner, (join) => join.onTrue())
            .select((albumEb) => albumEb.fn.toJson('owner').as('owner'))
            .as('album'),
        (join) => join.onTrue(),
      )
      .select((eb) => eb.fn.toJson('album').$castTo<ShallowDehydrateObject<Album> | null>().as('album'))
      .where((eb) => eb.or([eb('shared_link.type', '=', SharedLinkType.Individual), eb('album.id', 'is not', null)]))
      .$if(Boolean(albumId), (qb) => qb.where('shared_link.albumId', '=', albumId!))
      .$if(Boolean(id), (qb) => qb.where('shared_link.id', '=', id!))
      .$if(Boolean(take), (qb) => qb.select(sql<string>`"shared_link"."createdAt"::text`.as('cursorAt')).limit(take!))
      .$if(Boolean(after), (qb) =>
        qb.where(
          sql<boolean>`("shared_link"."createdAt", "shared_link"."id") < (${after!.at}::timestamptz, ${after!.id}::uuid)`,
        ),
      )
      .orderBy('shared_link.createdAt', 'desc')
      .orderBy('shared_link.id', 'desc')
      .execute();
  }

  @GenerateSql({ params: [DummyValue.BUFFER] })
  getByKey(key: Buffer) {
    return this.buildAuthQuery().where('shared_link.key', '=', key).executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.BUFFER] })
  getBySlug(slug: string) {
    return this.buildAuthQuery().where('shared_link.slug', '=', slug).executeTakeFirst();
  }

  async create(entity: Insertable<SharedLinkTable> & SharedLinkOptionPatch & { assetIds?: string[] }) {
    // together: a link whose items could not be saved must not stay behind empty
    const id = await this.db.transaction().execute(async (tx) => {
      const { id } = await tx
        .insertInto('shared_link')
        .values(omit(entity, 'assetIds', 'webSizeOnly', 'includeSubAlbums'))
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.upsertOptions(tx, id, entity);
      await this.insertLinkAssets(tx, id, entity.assetIds);
      return id;
    });

    return this.getSharedLinks(id);
  }

  async update(
    entity: Updateable<SharedLinkTable> &
      SharedLinkOptionPatch & {
        id: string;
        assetIds?: string[];
      },
  ) {
    const id = await this.db.transaction().execute(async (tx) => {
      const { id } = await tx
        .updateTable('shared_link')
        .set(omit(entity, 'assets', 'album', 'owner', 'assetIds', 'webSizeOnly', 'includeSubAlbums', 'subAlbums'))
        .where('shared_link.id', '=', entity.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.upsertOptions(tx, id, entity);
      await this.insertLinkAssets(tx, id, entity.assetIds);
      return id;
    });

    return this.getSharedLinks(id);
  }

  /** Lists the sub-albums, or the albums in a shared space, a link reaches when `includeSubAlbums` is enabled. */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID] })
  async getSubAlbums(
    albumId: string,
    ownerId: string,
    options: SharedLinkPrivacyOptions = {},
  ): Promise<SharedLinkSubAlbum[]> {
    const visibleSubAlbumAssetQuery = (eb: ExpressionBuilder<DB, 'album'>) =>
      eb
        .selectFrom('asset')
        .where(assetInAlbums(linkAlbumContentIds(sql.ref('album.id'), asUuid(albumId), asUuid(ownerId))))
        .where('asset.deletedAt', 'is', null)
        .where(isNotLocked('asset'))
        .where(sql<boolean>`not ${isPrintBack('asset')}`)
        .$call((qb) => withHiddenContentFilter(qb, options));

    const rows = await this.db
      .selectFrom('album')
      .select([
        'album.id',
        'album.parentId',
        'album.albumName',
        'album.description',
        'album.kind',
        'album.albumThumbnailAssetId',
        'album.order',
        'album.isCustomOrder',
        'album.icon',
        'album.color',
      ])
      .select((eb) =>
        visibleSubAlbumAssetQuery(eb)
          .select(sql<number>`count(*)::int`.as('count'))
          .as('assetCount'),
      )
      .select((eb) =>
        visibleSubAlbumAssetQuery(eb)
          .select('asset.id')
          .orderBy('asset.fileCreatedAt', 'desc')
          .limit(1)
          .as('fallbackThumbnailAssetId'),
      )
      .where('album.id', 'in', linkAlbumIds(asUuid(albumId), asUuid(ownerId)))
      .where('album.id', '!=', albumId)
      .orderBy('album.sortOrder', (ob) => ob.asc().nullsLast())
      .orderBy('album.createdAt', 'desc')
      .execute();

    // an album in a space sits in its owner's own tree; the visitor is told only of parents the link reaches
    const reached = new Set(rows.map(({ id }) => id));
    return rows.map((row) => ({
      id: row.id,
      parentId: row.parentId && reached.has(row.parentId) ? row.parentId : albumId,
      albumName: row.albumName,
      description: row.description,
      kind: row.kind as AlbumKind,
      albumThumbnailAssetId: row.albumThumbnailAssetId ?? row.fallbackThumbnailAssetId ?? null,
      assetCount: row.assetCount ?? 0,
      order: row.order as AssetOrder,
      isCustomOrder: row.isCustomOrder,
      icon: row.icon,
      color: row.color,
    }));
  }

  /** Atomically upgrades a legacy plaintext link password to its hashed value if unchanged. */
  async replaceLegacyPassword(id: string, legacy: string, hashed: string): Promise<boolean> {
    const result = await this.db
      .updateTable('shared_link')
      .set({ password: hashed })
      .where('shared_link.id', '=', id)
      .where('shared_link.password', '=', legacy)
      .executeTakeFirst();
    return Number(result.numUpdatedRows) > 0;
  }

  /** Counts items uploaded through this shared link. */
  @GenerateSql({ params: [DummyValue.UUID] })
  async countUploads(linkId: string): Promise<number> {
    const { count } = await this.uploadDb()
      .selectFrom('shared_link_upload')
      .select(sql<number>`count(*)::int`.as('count'))
      .where('shared_link_upload.linkId', '=', linkId)
      .executeTakeFirstOrThrow();
    return count;
  }

  /** Records an item uploaded via a shared link without overwriting an earlier record. */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID, DummyValue.STRING] })
  async recordUpload(linkId: string, assetId: string, uploaderName: string | null): Promise<void> {
    await this.uploadDb()
      .insertInto('shared_link_upload')
      .values({ linkId, assetId, uploaderName })
      .onConflict((conflict) => conflict.columns(['linkId', 'assetId']).doNothing())
      .execute();
  }

  /** Atomically checks `limit` under a per-link advisory lock and records the upload if within quota. */
  async recordUploadWithinLimit(
    linkId: string,
    assetId: string,
    uploaderName: string | null,
    limit: number,
  ): Promise<boolean> {
    return this.uploadDb()
      .transaction()
      .execute(async (tx) => {
        await sql`select pg_advisory_xact_lock(hashtext(${`shared_link_upload:${linkId}`}))`.execute(tx);

        const existing = await tx
          .selectFrom('shared_link_upload')
          .select('assetId')
          .where('linkId', '=', linkId)
          .where('assetId', '=', assetId)
          .executeTakeFirst();
        if (existing) {
          return true;
        }

        const { count } = await tx
          .selectFrom('shared_link_upload')
          .select(sql<number>`count(*)::int`.as('count'))
          .where('linkId', '=', linkId)
          .executeTakeFirstOrThrow();
        if (count >= limit) {
          return false;
        }

        await tx
          .insertInto('shared_link_upload')
          .values({ linkId, assetId, uploaderName })
          .onConflict((conflict) => conflict.columns(['linkId', 'assetId']).doNothing())
          .execute();
        return true;
      });
  }

  /** Lists active, non-locked assets uploaded via a shared link, newest first. */
  @GenerateSql({ params: [DummyValue.UUID] })
  getUploads(linkId: string): Promise<SharedLinkUpload[]> {
    return this.uploadDb()
      .selectFrom('shared_link_upload')
      .innerJoin('asset', 'asset.id', 'shared_link_upload.assetId')
      .select([
        'shared_link_upload.assetId',
        'shared_link_upload.uploaderName',
        'shared_link_upload.createdAt',
        'asset.type',
      ])
      .where('shared_link_upload.linkId', '=', linkId)
      .where('asset.deletedAt', 'is', null)
      .where(isNotLocked('asset'))
      .orderBy('shared_link_upload.createdAt', 'desc')
      .orderBy('shared_link_upload.assetId')
      .execute() as Promise<SharedLinkUpload[]>;
  }

  /** Increments the view counter and updates `lastViewedAt` for a shared link. */
  @GenerateSql({ params: [DummyValue.UUID] })
  async recordView(sharedLinkId: string): Promise<void> {
    await this.activityDb()
      .insertInto('shared_link_activity')
      .values({ sharedLinkId, viewCount: 1, lastViewedAt: sql<Date>`now()` })
      .onConflict((conflict) =>
        conflict.column('sharedLinkId').doUpdateSet({
          viewCount: sql<number>`shared_link_activity."viewCount" + 1`,
          lastViewedAt: sql<Date>`now()`,
        }),
      )
      .execute();
  }

  /** Increments the download counter and updates `lastDownloadedAt` for a shared link. */
  @GenerateSql({ params: [DummyValue.UUID] })
  async recordDownload(sharedLinkId: string): Promise<void> {
    await this.activityDb()
      .insertInto('shared_link_activity')
      .values({ sharedLinkId, downloadCount: 1, lastDownloadedAt: sql<Date>`now()` })
      .onConflict((conflict) =>
        conflict.column('sharedLinkId').doUpdateSet({
          downloadCount: sql<number>`shared_link_activity."downloadCount" + 1`,
          lastDownloadedAt: sql<Date>`now()`,
        }),
      )
      .execute();
  }

  /** Reads view and download totals for the requested shared links. */
  @GenerateSql({ params: [[DummyValue.UUID]] })
  getActivity(sharedLinkIds: string[]): Promise<SharedLinkActivity[]> {
    if (sharedLinkIds.length === 0) {
      return Promise.resolve([]);
    }
    return this.activityDb()
      .selectFrom('shared_link_activity')
      .select(['sharedLinkId', 'viewCount', 'downloadCount', 'lastViewedAt', 'lastDownloadedAt'])
      .where('sharedLinkId', '=', anyUuid(sharedLinkIds))
      .execute() as Promise<SharedLinkActivity[]>;
  }

  async remove(id: string): Promise<void> {
    await this.db.deleteFrom('shared_link').where('shared_link.id', '=', id).execute();
  }

  @ChunkedArray({ paramIndex: 1, chunkSize: Math.floor(DATABASE_PARAMETER_CHUNK_SIZE / 2) })
  async addAssets(id: string, assetIds: string[]) {
    if (assetIds.length === 0) {
      return [];
    }

    return this.db
      .insertInto('shared_link_asset')
      .values(assetIds.map((assetId) => ({ assetId, sharedLinkId: id })))
      .onConflict((conflict) => conflict.doNothing())
      .returning(['shared_link_asset.assetId'])
      .execute();
  }

  private buildAuthQuery() {
    return this.db
      .selectFrom('shared_link')
      .leftJoin('album', 'album.id', 'shared_link.albumId')
      .where('album.deletedAt', 'is', null)
      .where('shared_link.userId', 'in', (eb) =>
        eb
          .selectFrom('user')
          .select('user.id')
          .where('user.importClaimPending', '=', false)
          .where((userEb) =>
            userEb.or([userEb('user.accessEndsAt', 'is', null), userEb('user.accessEndsAt', '>', sql<Date>`now()`)]),
          ),
      )
      .select((eb) => [
        'shared_link.id',
        'shared_link.userId',
        'shared_link.albumId',
        'shared_link.expiresAt',
        'shared_link.showExif',
        'shared_link.allowUpload',
        'shared_link.allowDownload',
        'shared_link.password',
        'shared_link.uploadOnly',
        'shared_link.askUploaderName',
        'shared_link.uploadLimit',
        selectWebSizeOnly(eb),
        selectIncludeSubAlbums(eb),
        jsonObjectFrom(
          eb
            .selectFrom('user')
            .select(columns.authUser)
            .whereRef('user.id', '=', 'shared_link.userId')
            .where('user.deletedAt', 'is', null),
        ).as('user'),
      ])
      .where((eb) => eb.or([eb('shared_link.type', '=', SharedLinkType.Individual), eb('album.id', 'is not', null)]));
  }

  private async insertLinkAssets(db: Kysely<DB>, sharedLinkId: string, assetIds?: string[]) {
    if (!assetIds || assetIds.length === 0) {
      return;
    }

    // one array parameter, so a selection of any size fits in one statement
    await sql`
      INSERT INTO shared_link_asset ("sharedLinkId", "assetId")
      SELECT ${sharedLinkId}::uuid, unnest(${assetIds}::uuid[])
      ON CONFLICT DO NOTHING
    `.execute(db);
  }

  private async upsertOptions(
    db: Kysely<DB>,
    sharedLinkId: string,
    { webSizeOnly, includeSubAlbums }: SharedLinkOptionPatch,
  ) {
    if (webSizeOnly === undefined && includeSubAlbums === undefined) {
      return;
    }

    const patch: Updateable<SharedLinkOptionTable> = {
      ...(webSizeOnly !== undefined && { webSizeOnly }),
      ...(includeSubAlbums !== undefined && { includeSubAlbums }),
    };

    await db
      .insertInto('shared_link_option')
      .values({ sharedLinkId, ...patch })
      .onConflict((conflict) => conflict.column('sharedLinkId').doUpdateSet(patch))
      .execute();
  }

  private uploadDb() {
    return this.db as unknown as Kysely<SharedLinkUploadSchema>;
  }

  private activityDb() {
    return this.db as unknown as Kysely<SharedLinkActivitySchema>;
  }

  /** What create and update answer with, so it carries the upload count like get and getAll (FL-2224). */
  @GenerateSql({ params: [DummyValue.UUID] })
  private getSharedLinks(id: string) {
    return this.db
      .selectFrom('shared_link')
      .selectAll('shared_link')
      .where('shared_link.id', '=', id)
      .leftJoin('shared_link_asset', 'shared_link_asset.sharedLinkId', 'shared_link.id')
      .leftJoinLateral(
        (eb) =>
          eb
            .selectFrom('asset')
            .whereRef('asset.id', '=', 'shared_link_asset.assetId')
            .where(isNotLocked('asset'))
            .selectAll('asset')
            .innerJoinLateral(withExifInfo, (join) => join.onTrue())
            .as('assets'),
        (join) => join.onTrue(),
      )
      .select((eb) =>
        eb.fn
          .coalesce(eb.fn.jsonAgg('assets').filterWhere('assets.id', 'is not', null), sql`'[]'`)
          .$castTo<
            (ShallowDehydrateObject<Selectable<AssetTable>> & {
              exifInfo: ShallowDehydrateObject<Selectable<AssetExifTable>>;
            })[]
          >()
          .as('assets'),
      )
      .select(selectWebSizeOnly)
      .select(selectIncludeSubAlbums)
      .select(selectUploadCount)
      .groupBy('shared_link.id')
      .executeTakeFirstOrThrow();
  }
}
