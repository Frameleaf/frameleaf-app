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
import { assetInAlbums, linkIncludesSubAlbums, shareableSubAlbumIds, sharedAlbumIds } from 'src/utils/album-subtree.js';
import { anyUuid, asUuid, isPrintBack, withHiddenContentFilter } from 'src/utils/database.js';
import { isNotLocked } from 'src/utils/locked.js';

export type SharedLinkSearchOptions = HiddenContentQueryOptions & {
  userId: string;
  id?: string;
  albumId?: string;
  /** FL-1795: at most this many links, newest first, each with the `cursorAt` a next page starts after. */
  take?: number;
  /** FL-1795: only links older than this one (its `cursorAt` and id). */
  after?: { at: string; id: string };
};

/**
 * The links `getAll` lists: a link to chosen items, or one whose album still exists and still has an
 * owner whose account is not being deleted (the same album and owner joins `getAll` reads them with).
 */
const isListed = (eb: ExpressionBuilder<DB, 'shared_link'>) =>
  eb.or([
    eb('shared_link.type', '=', SharedLinkType.Individual),
    eb.exists(
      withSharedLinkAlbum(eb)
        .innerJoinLateral(withAlbumOwner, (join) => join.onTrue())
        .clearSelect()
        .select(sql.lit(1).as('one')),
    ),
  ]);

type SharedLinkPrivacyOptions = HiddenContentQueryOptions;

/**
 * The assets a shared link shows. Locked media never appears in a shared link (owner decision,
 * September 22, 2026), not even to the link's creator: a link is a shared context, and an asset moved
 * into the Locked folder after it was linked drops out of the link's views here.
 */
const withSharedAssets = (eb: ExpressionBuilder<DB, 'shared_link'>, options: SharedLinkPrivacyOptions = {}) => {
  return eb
    .selectFrom('shared_link_asset')
    .whereRef('shared_link.id', '=', 'shared_link_asset.sharedLinkId')
    .innerJoin('asset', 'asset.id', 'shared_link_asset.assetId')
    .where('asset.deletedAt', 'is', null)
    .where(isNotLocked('asset'))
    .$call((qb) => withHiddenContentFilter(qb, options))
    .selectAll('asset')
    .orderBy('asset.fileCreatedAt', 'asc');
};

/** How many items a link's cover shows. */
const COVER_ASSETS = 4;

/** An album link's items, by the rules of `withSharedAssets`: nothing deleted, Locked or hidden from this viewer. */
const withSharedAlbumAssets = (eb: ExpressionBuilder<DB, 'shared_link'>, options: SharedLinkPrivacyOptions = {}) => {
  return eb
    .selectFrom('asset')
    .where(
      assetInAlbums(
        sharedAlbumIds(sql.ref('shared_link.albumId'), sql.ref('shared_link.userId'), linkIncludesSubAlbums()),
      ),
    )
    .where('asset.deletedAt', 'is', null)
    .where(isNotLocked('asset'))
    .$call((qb) => withHiddenContentFilter(qb, options));
};

export const withExifInfo = (eb: ExpressionBuilder<DB, 'asset'>) => {
  return eb
    .selectFrom('asset_exif')
    .select(columns.exif)
    .whereRef('asset_exif.assetId', '=', 'asset.id')
    .as('exifInfo');
};

const withAlbumOwner = (eb: ExpressionBuilder<DB, 'album'>) => {
  return eb
    .selectFrom('user')
    .select(columns.user)
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom('album_user')
          .where('album_user.role', '=', sql.lit(AlbumUserRole.Owner))
          .whereRef('album_user.albumId', '=', 'album.id')
          .whereRef('album_user.userId', '=', 'user.id'),
      ),
    )
    .where('user.deletedAt', 'is', null)
    .as('owner');
};

/**
 * The link owner's display name, the only detail of the owner a link's viewers are told (FL-83,
 * prototype "Shared by …"). Selecting the name alone keeps the owner's email, id lookups and profile
 * image path out of what an anonymous visitor receives.
 */
const withSharedLinkOwner = (eb: ExpressionBuilder<DB, 'shared_link'>) => {
  return jsonObjectFrom(
    eb
      .selectFrom('user')
      .select('user.name')
      .whereRef('user.id', '=', 'shared_link.userId')
      .where('user.deletedAt', 'is', null),
  ).as('owner');
};

/** FL-826: whether the link serves web-size downloads only; a link without an option row does not. */
const withWebSizeOnly = (eb: ExpressionBuilder<DB, 'shared_link'>) =>
  eb.fn
    .coalesce(
      eb
        .selectFrom('shared_link_option')
        .select('shared_link_option.webSizeOnly')
        .whereRef('shared_link_option.sharedLinkId', '=', 'shared_link.id'),
      sql<boolean>`false`,
    )
    .as('webSizeOnly');

/** Whether the album link includes all sub-albums and their media; a link without an option row does not. */
const withIncludeSubAlbums = (eb: ExpressionBuilder<DB, 'shared_link'>) =>
  eb.fn
    .coalesce(
      eb
        .selectFrom('shared_link_option')
        .select('shared_link_option.includeSubAlbums')
        .whereRef('shared_link_option.sharedLinkId', '=', 'shared_link.id'),
      sql<boolean>`false`,
    )
    .as('includeSubAlbums');

/** FL-887: how many items came in through the link (`shared_link_upload`, kept out of `DB`). */
const withUploadCount = () =>
  sql<number>`(select count(*)::int from shared_link_upload where shared_link_upload."linkId" = "shared_link"."id")`.as(
    'uploadCount',
  );

/**
 * FL-887: the upload log, typed on its own. ponytail: kept out of `DB`, because one more table there takes the
 * server over TypeScript's union limit (TS2590).
 */
type SharedLinkUploadDB = Pick<DB, 'asset'> & { shared_link_upload: SharedLinkUploadTable };

/**
 * FL-915: the view and download totals, typed on their own. ponytail: kept out of `DB`, because one more table
 * there takes the server over TypeScript's union limit (TS2590).
 */
type SharedLinkActivityDB = { shared_link_activity: SharedLinkActivityTable };

export type SharedLinkActivity = {
  sharedLinkId: string;
  viewCount: number;
  downloadCount: number;
  lastViewedAt: Date | null;
  lastDownloadedAt: Date | null;
};

export type SharedLinkUpload = { assetId: string; uploaderName: string | null; createdAt: Date; type: AssetType };

const withSharedLinkAlbum = (eb: ExpressionBuilder<DB, 'shared_link'>) => {
  return eb
    .selectFrom('album')
    .selectAll('album')
    .whereRef('album.id', '=', 'shared_link.albumId')
    .where('album.deletedAt', 'is', null);
};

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
          withSharedAssets(eb, options)
            .innerJoinLateral(withExifInfo, (join) => join.onTrue())
            .select((eb) => eb.fn.toJson('exifInfo').as('exifInfo')),
        ).as('assets'),
      )
      .select(withSharedLinkOwner)
      .select(withWebSizeOnly)
      .select(withIncludeSubAlbums)
      .select(withUploadCount)
      .leftJoinLateral(
        (eb) =>
          withSharedLinkAlbum(eb)
            .leftJoinLateral(
              (eb) =>
                eb
                  .selectFrom('asset')
                  .selectAll('asset')
                  .where(
                    assetInAlbums(
                      sharedAlbumIds(sql.ref('album.id'), sql.ref('shared_link.userId'), linkIncludesSubAlbums()),
                    ),
                  )
                  .where('asset.deletedAt', 'is', null)
                  // an album's Locked members never show through its shared link, see withSharedAssets
                  .where(isNotLocked('asset'))
                  .$call((qb) => withHiddenContentFilter(qb, options))
                  .innerJoinLateral(withExifInfo, (join) => join.onTrue())
                  .select((eb) => eb.fn.toJson(eb.table('exifInfo')).as('exifInfo'))
                  .orderBy('asset.fileCreatedAt', 'asc')
                  .as('assets'),
              (join) => join.onTrue(),
            )
            .innerJoinLateral(withAlbumOwner, (join) => join.onTrue())
            .select((eb) =>
              eb.fn
                .coalesce(
                  eb.fn
                    .jsonAgg('assets')
                    .orderBy('assets.fileCreatedAt', 'asc')
                    .filterWhere('assets.id', 'is not', null),

                  sql`'[]'`,
                )
                .as('assets'),
            )
            .select((eb) => eb.fn.toJson('owner').as('owner'))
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

  /** FL-1795: how many links of each type `getAll` lists for this user, without reading any of them. */
  @GenerateSql({ params: [DummyValue.UUID] })
  async getCounts(userId: string): Promise<{ album: number; individual: number }> {
    const rows = await this.db
      .selectFrom('shared_link')
      .select('shared_link.type')
      .select(sql<number>`count(*)::int`.as('count'))
      .where('shared_link.userId', '=', userId)
      .where(isListed)
      .groupBy('shared_link.type')
      .execute();
    const countOf = (type: SharedLinkType) => rows.find((row) => row.type === type)?.count ?? 0;
    return { album: countOf(SharedLinkType.Album), individual: countOf(SharedLinkType.Individual) };
  }

  @GenerateSql(
    { params: [{ userId: DummyValue.UUID, albumId: DummyValue.UUID }] },
    {
      name: 'page',
      params: [{ userId: DummyValue.UUID, take: 60, after: { at: '2026-01-01 00:00:00+00', id: DummyValue.UUID } }],
    },
  )
  getAll({ userId, id, albumId, take, after, ...options }: SharedLinkSearchOptions) {
    return (
      this.db
        .selectFrom('shared_link')
        .selectAll('shared_link')
        .select((eb) => jsonArrayFrom(withSharedAssets(eb, options).limit(COVER_ASSETS)).as('assets'))
        .select(withWebSizeOnly)
        .select(withIncludeSubAlbums)
        .select(withUploadCount)
        // What a card shows of the link without loading its contents: how much it shares, and an album's cover items
        // (the cover its owner chose, then the newest).
        .select((eb) =>
          eb
            .case()
            .when('shared_link.type', '=', SharedLinkType.Album)
            .then(withSharedAlbumAssets(eb, options).select(sql<number>`count(*)::int`.as('count')))
            .else(
              withSharedAssets(eb, options)
                .clearSelect()
                .clearOrderBy()
                .select(sql<number>`count(*)::int`.as('count')),
            )
            .end()
            .as('assetCount'),
        )
        .select((eb) =>
          jsonArrayFrom(
            withSharedAlbumAssets(eb, options)
              .innerJoin('album as cover_album', 'cover_album.id', 'shared_link.albumId')
              .select('asset.id')
              .orderBy((eb) => eb('asset.id', '=', eb.ref('cover_album.albumThumbnailAssetId')), 'desc')
              .orderBy('asset.fileCreatedAt', 'desc')
              .limit(COVER_ASSETS),
          ).as('coverAssets'),
        )
        .where('shared_link.userId', '=', userId)
        .leftJoinLateral(
          (eb) =>
            withSharedLinkAlbum(eb)
              .innerJoinLateral(withAlbumOwner, (join) => join.onTrue())
              .select((eb) => eb.fn.toJson('owner').as('owner'))
              .as('album'),
          (join) => join.onTrue(),
        )
        .select((eb) => eb.fn.toJson('album').$castTo<ShallowDehydrateObject<Album> | null>().as('album'))
        .where((eb) => eb.or([eb('shared_link.type', '=', SharedLinkType.Individual), eb('album.id', 'is not', null)]))
        .$if(!!albumId, (eb) => eb.where('shared_link.albumId', '=', albumId!))
        .$if(!!id, (eb) => eb.where('shared_link.id', '=', id!))
        // the stored time in full: a JavaScript date drops the microseconds a next page has to start after
        .$if(!!take, (qb) => qb.select(sql<string>`"shared_link"."createdAt"::text`.as('cursorAt')).limit(take!))
        .$if(!!after, (qb) =>
          qb.where(
            sql<boolean>`("shared_link"."createdAt", "shared_link"."id") < (${after!.at}::timestamptz, ${after!.id}::uuid)`,
          ),
        )
        .orderBy('shared_link.createdAt', 'desc')
        .orderBy('shared_link.id', 'desc')
        .execute()
    );
  }

  @GenerateSql({ params: [DummyValue.BUFFER] })
  getByKey(key: Buffer) {
    return this.authBuilder().where('shared_link.key', '=', key).executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.BUFFER] })
  getBySlug(slug: string) {
    return this.authBuilder().where('shared_link.slug', '=', slug).executeTakeFirst();
  }

  private authBuilder() {
    return this.db
      .selectFrom('shared_link')
      .leftJoin('album', 'album.id', 'shared_link.albumId')
      .where('album.deletedAt', 'is', null)
      .where('shared_link.userId', 'in', (eb) =>
        eb
          .selectFrom('user')
          .select('user.id')
          .where('user.importClaimPending', '=', false)
          // FL-814: the links of an account whose access ended stop working until it is extended
          .where((eb) => eb.or([eb('user.accessEndsAt', 'is', null), eb('user.accessEndsAt', '>', sql<Date>`now()`)])),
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
        withWebSizeOnly(eb),
        withIncludeSubAlbums(eb),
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

  async create(
    entity: Insertable<SharedLinkTable> & { assetIds?: string[]; webSizeOnly?: boolean; includeSubAlbums?: boolean },
  ) {
    const { id } = await this.db
      .insertInto('shared_link')
      .values(omit(entity, 'assetIds', 'webSizeOnly', 'includeSubAlbums'))
      .returningAll()
      .executeTakeFirstOrThrow();

    await this.setOptions(id, entity);

    if (entity.assetIds && entity.assetIds.length > 0) {
      await this.db
        .insertInto('shared_link_asset')
        .values(entity.assetIds!.map((assetId) => ({ assetId, sharedLinkId: id })))
        .execute();
    }

    return this.getSharedLinks(id);
  }

  async update(
    entity: Updateable<SharedLinkTable> & {
      id: string;
      assetIds?: string[];
      webSizeOnly?: boolean;
      includeSubAlbums?: boolean;
    },
  ) {
    const { id } = await this.db
      .updateTable('shared_link')
      // callers spread a link loaded by `get`, whose relations (including the read-only `owner` name) are not columns
      .set(omit(entity, 'assets', 'album', 'owner', 'assetIds', 'webSizeOnly', 'includeSubAlbums', 'subAlbums'))
      .where('shared_link.id', '=', entity.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    await this.setOptions(id, entity);

    if (entity.assetIds && entity.assetIds.length > 0) {
      await this.db
        .insertInto('shared_link_asset')
        .values(entity.assetIds!.map((assetId) => ({ assetId, sharedLinkId: id })))
        .execute();
    }

    return this.getSharedLinks(id);
  }

  /** FL-826: stores the link's Frameleaf options; an option left out keeps its stored value. */
  private async setOptions(
    id: string,
    { webSizeOnly, includeSubAlbums }: { webSizeOnly?: boolean; includeSubAlbums?: boolean },
  ) {
    if (webSizeOnly === undefined && includeSubAlbums === undefined) {
      return;
    }
    const update: Updateable<SharedLinkOptionTable> = {
      ...(webSizeOnly !== undefined && { webSizeOnly }),
      ...(includeSubAlbums !== undefined && { includeSubAlbums }),
    };
    await this.db
      .insertInto('shared_link_option')
      .values({
        sharedLinkId: id,
        ...(webSizeOnly !== undefined && { webSizeOnly }),
        ...(includeSubAlbums !== undefined && { includeSubAlbums }),
      })
      .onConflict((oc) => oc.column('sharedLinkId').doUpdateSet(update))
      .execute();
  }

  /**
   * The sub-albums `ownerId`'s link to this album reaches with `includeSubAlbums`, each with how many visible items it
   * and the albums below it hold, and its newest item as a cover when it has none.
   */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID] })
  async getSubAlbums(
    albumId: string,
    ownerId: string,
    options: SharedLinkPrivacyOptions = {},
  ): Promise<SharedLinkSubAlbum[]> {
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
        eb
          .selectFrom('asset')
          .select(sql<number>`count(*)::int`.as('count'))
          .where(assetInAlbums(sharedAlbumIds(sql.ref('album.id'), asUuid(ownerId))))
          .where('asset.deletedAt', 'is', null)
          .where(isNotLocked('asset'))
          .where(sql<boolean>`not ${isPrintBack('asset')}`)
          .$call((qb) => withHiddenContentFilter(qb, options))
          .as('assetCount'),
      )
      .select((eb) =>
        eb
          .selectFrom('asset')
          .select('asset.id')
          .where(assetInAlbums(sharedAlbumIds(sql.ref('album.id'), asUuid(ownerId))))
          .where('asset.deletedAt', 'is', null)
          .where(isNotLocked('asset'))
          .where(sql<boolean>`not ${isPrintBack('asset')}`)
          .$call((qb) => withHiddenContentFilter(qb, options))
          .orderBy('asset.fileCreatedAt', 'desc')
          .limit(1)
          .as('fallbackThumbnailAssetId'),
      )
      .where('album.id', 'in', shareableSubAlbumIds(asUuid(albumId), asUuid(ownerId)))
      .orderBy('album.sortOrder', (ob) => ob.asc().nullsLast())
      .orderBy('album.createdAt', 'desc')
      .execute();

    return rows.map((row) => ({
      id: row.id,
      parentId: row.parentId,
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

  /**
   * FL-161: replace a link's plaintext password with its hash, only while it still holds exactly that
   * plaintext, so two first unlocks at once (or an edit meanwhile) never overwrite each other.
   */
  async replaceLegacyPassword(id: string, legacy: string, hashed: string): Promise<boolean> {
    const result = await this.db
      .updateTable('shared_link')
      .set({ password: hashed })
      .where('shared_link.id', '=', id)
      .where('shared_link.password', '=', legacy)
      .executeTakeFirst();
    return Number(result.numUpdatedRows) > 0;
  }

  /** FL-887: how many items came in through the link, for its item limit. */
  @GenerateSql({ params: [DummyValue.UUID] })
  async countUploads(linkId: string): Promise<number> {
    const { count } = await this.uploadDb()
      .selectFrom('shared_link_upload')
      .select(sql<number>`count(*)::int`.as('count'))
      .where('shared_link_upload.linkId', '=', linkId)
      .executeTakeFirstOrThrow();
    return count;
  }

  /** FL-887: records an item added through the link; an item already recorded keeps its first entry. */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID, DummyValue.STRING] })
  async recordUpload(linkId: string, assetId: string, uploaderName: string | null): Promise<void> {
    await this.uploadDb()
      .insertInto('shared_link_upload')
      .values({ linkId, assetId, uploaderName })
      .onConflict((oc) => oc.columns(['linkId', 'assetId']).doNothing())
      .execute();
  }

  /**
   * FL-887: atomically enforces `uploadLimit` and records the upload under a per-link transaction
   * advisory lock so concurrent multi-file uploads cannot exceed the link's item limit.
   * Returns true if recorded (or already present), false if the link has reached `limit`.
   */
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
          .onConflict((oc) => oc.columns(['linkId', 'assetId']).doNothing())
          .execute();
        return true;
      });
  }

  /**
   * FL-887: the link's upload log, newest first. Items in the Trash, and those a Locked rule moved into the owner's
   * Locked folder, drop out, as they do from the album.
   */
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

  private uploadDb() {
    return this.db as unknown as Kysely<SharedLinkUploadDB>;
  }

  private activityDb() {
    return this.db as unknown as Kysely<SharedLinkActivityDB>;
  }

  /** FL-915: one more view of the link, now. One statement, whether or not the link was opened before. */
  @GenerateSql({ params: [DummyValue.UUID] })
  async recordView(sharedLinkId: string): Promise<void> {
    await this.activityDb()
      .insertInto('shared_link_activity')
      .values({ sharedLinkId, viewCount: 1, lastViewedAt: sql<Date>`now()` })
      .onConflict((oc) =>
        oc.column('sharedLinkId').doUpdateSet({
          viewCount: sql<number>`shared_link_activity."viewCount" + 1`,
          lastViewedAt: sql<Date>`now()`,
        }),
      )
      .execute();
  }

  /** FL-915: one more download through the link, now. */
  @GenerateSql({ params: [DummyValue.UUID] })
  async recordDownload(sharedLinkId: string): Promise<void> {
    await this.activityDb()
      .insertInto('shared_link_activity')
      .values({ sharedLinkId, downloadCount: 1, lastDownloadedAt: sql<Date>`now()` })
      .onConflict((oc) =>
        oc.column('sharedLinkId').doUpdateSet({
          downloadCount: sql<number>`shared_link_activity."downloadCount" + 1`,
          lastDownloadedAt: sql<Date>`now()`,
        }),
      )
      .execute();
  }

  /** FL-915: the totals of these links, read together; a link never opened has no row. */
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

  // two parameters per row: a chunk of DATABASE_PARAMETER_CHUNK_SIZE rows would exceed PostgreSQL's limit
  @ChunkedArray({ paramIndex: 1, chunkSize: Math.floor(DATABASE_PARAMETER_CHUNK_SIZE / 2) })
  async addAssets(id: string, assetIds: string[]) {
    if (assetIds.length === 0) {
      return [];
    }

    return await this.db
      .insertInto('shared_link_asset')
      .values(assetIds.map((assetId) => ({ assetId, sharedLinkId: id })))
      .onConflict((oc) => oc.doNothing())
      .returning(['shared_link_asset.assetId'])
      .execute();
  }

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
            // what create and update hand back follows the same rule as every other read of a link:
            // no Locked media, including a partner's item that moved into their Locked folder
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
      .select(withWebSizeOnly)
      .select(withIncludeSubAlbums)
      .groupBy('shared_link.id')
      .executeTakeFirstOrThrow();
  }
}
