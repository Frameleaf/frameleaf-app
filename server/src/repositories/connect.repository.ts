import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type {
  ConnectCreateCommentDto,
  ConnectSearchDto,
  ConnectUpdateAlbumDto,
  ConnectUpdateAssetDto,
} from 'src/dtos/connect.dto.js';
import type { DB } from 'src/schema/index.js';
import { AssetType, LibraryScope } from 'src/enum.js';
import { publicationDatabase, publicationTransaction } from 'src/queue/transaction.js';
import { assertAlbumDepth } from 'src/repositories/album.repository.js';
import { reconcileSubAlbumAccess } from 'src/utils/album-subtree.js';
import {
  ConnectAccessPolicy,
  connectAssetPredicate,
  connectOwnedAlbumPredicate,
  isPolicyNarrowing,
  lockConnectAssets,
  lockConnectPolicyAlbums,
  refreshConnectAuth,
  requireConnectPolicy,
} from 'src/utils/connect-policy.js';

@Injectable()
export class ConnectRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {
    this.db = publicationDatabase(db);
  }

  async availableAlbums(userId: string) {
    const rows = await this.db
      .selectFrom('album')
      .select(['album.id', 'album.albumName', 'album.libraryScope', 'album.parentId'])
      .where(connectOwnedAlbumPredicate(userId))
      .orderBy('album.albumName')
      .orderBy('album.id')
      .execute();
    return rows.map(({ id, albumName, libraryScope, parentId }) => ({
      id,
      name: albumName,
      workspace:
        libraryScope === LibraryScope.Design
          ? ('design' as const)
          : libraryScope === LibraryScope.Both
            ? ('both' as const)
            : ('photo' as const),
      parentAlbumId: parentId,
      canWrite: libraryScope !== LibraryScope.Both,
    }));
  }

  async validateAlbums(userId: string, policy: ConnectAccessPolicy) {
    const ids = [...new Set([...policy.readAlbumIds, ...policy.writableAlbumIds])];
    if (ids.length === 0) return;
    const rows = await this.db
      .selectFrom('album')
      .select(['album.id', 'album.libraryScope'])
      .where('album.id', 'in', ids)
      .where(connectOwnedAlbumPredicate(userId))
      .execute();
    if (
      rows.length !== ids.length ||
      rows.some((row) => row.libraryScope === LibraryScope.Both && policy.writableAlbumIds.includes(row.id))
    )
      throw new ForbiddenException('Choose owned, available albums');
  }

  async albums(auth: AuthDto) {
    const current = await refreshConnectAuth(this.db, auth);
    const policy = requireConnectPolicy(current);
    return (await this.availableAlbums(auth.user.id))
      .filter(
        ({ id }) => policy.allLibraryRead || policy.readAlbumIds.includes(id) || policy.writableAlbumIds.includes(id),
      )
      .map((album) => ({
        ...album,
        canRead: policy.allLibraryRead || policy.readAlbumIds.includes(album.id),
        canWrite: album.canWrite && policy.writableAlbumIds.includes(album.id),
      }));
  }

  private assets(auth: AuthDto) {
    return this.db
      .selectFrom('asset')
      .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .where(connectAssetPredicate(auth));
  }

  async search(auth: AuthDto, dto: ConnectSearchDto) {
    let query = this.assets(auth).where('asset.type', 'in', [AssetType.Image, AssetType.Video]);
    const search = dto.q && `%${dto.q.replaceAll(/[\\%_]/g, String.raw`\$&`)}%`;
    if (search)
      query = query.where((eb) =>
        eb.or([eb('asset.originalFileName', 'ilike', search), eb('asset_exif.description', 'ilike', search)]),
      );
    if (dto.type) query = query.where('asset.type', '=', dto.type);
    if (dto.albumId)
      query = query.where((eb) =>
        eb.exists(
          eb
            .selectFrom('album_asset')
            .select('assetId')
            .whereRef('album_asset.assetId', '=', 'asset.id')
            .where('albumId', '=', dto.albumId!),
        ),
      );
    const rows = await query
      .select([
        'asset.id',
        'asset.type',
        'asset.width',
        'asset.height',
        'asset.duration',
        'asset.isFavorite',
        'asset.stackId',
        'asset.fileCreatedAt as createdAt',
        'asset.updatedAt',
        'asset_exif.description',
        'asset_exif.rating',
      ])
      .select(sql<number>`count(*) over ()::integer`.as('total'))
      .orderBy('asset.fileCreatedAt', 'desc')
      .orderBy('asset.id', 'desc')
      .limit(dto.size)
      .offset((dto.page - 1) * dto.size)
      .execute();
    const total =
      rows[0]?.total ??
      Number((await query.select((eb) => eb.fn.countAll<string>().as('total')).executeTakeFirstOrThrow()).total);
    return {
      items: rows.map(({ total: _total, ...row }) => this.mapAsset(row)),
      total,
      page: dto.page,
      size: dto.size,
    };
  }

  async asset(auth: AuthDto, id: string) {
    const row = await this.assets(auth)
      .select([
        'asset.id',
        'asset.type',
        'asset.width',
        'asset.height',
        'asset.duration',
        'asset.isFavorite',
        'asset.stackId',
        'asset.fileCreatedAt as createdAt',
        'asset.updatedAt',
        'asset_exif.description',
        'asset_exif.rating',
      ])
      .where('asset.id', '=', id)
      .where('asset.type', 'in', [AssetType.Image, AssetType.Video])
      .executeTakeFirst();
    if (!row) throw new NotFoundException('Asset not found');
    return this.mapAsset(row);
  }

  async updateAsset(auth: AuthDto, id: string, dto: ConnectUpdateAssetDto) {
    if (dto.isFavorite !== undefined) {
      await this.db
        .updateTable('asset')
        .set({ isFavorite: dto.isFavorite })
        .where('id', '=', id)
        .where('ownerId', '=', auth.user.id)
        .execute();
    }
    const exifUpdate: {
      description?: string;
      rating?: number | null;
      dateTimeOriginal?: Date;
      latitude?: number | null;
      longitude?: number | null;
      gpsAccuracyM?: number | null;
      city?: string | null;
      state?: string | null;
      country?: string | null;
    } = {};
    const lockFields: ('latitude' | 'longitude')[] = [];
    if (dto.description !== undefined) exifUpdate.description = dto.description ?? '';
    if (dto.rating !== undefined) exifUpdate.rating = dto.rating;
    if (dto.dateTimeOriginal !== undefined) exifUpdate.dateTimeOriginal = new Date(dto.dateTimeOriginal);
    if (dto.latitude !== undefined) {
      exifUpdate.latitude = dto.latitude;
      lockFields.push('latitude');
    }
    if (dto.longitude !== undefined) {
      exifUpdate.longitude = dto.longitude;
      lockFields.push('longitude');
    }
    if (dto.latitude === null && dto.longitude === null) {
      exifUpdate.gpsAccuracyM = null;
      exifUpdate.city = null;
      exifUpdate.state = null;
      exifUpdate.country = null;
    }
    if (Object.keys(exifUpdate).length > 0) {
      await this.db
        .insertInto('asset_exif')
        .values({
          assetId: id,
          ...exifUpdate,
          ...(lockFields.length > 0 ? { lockedProperties: lockFields } : {}),
        })
        .onConflict((oc) =>
          oc.column('assetId').doUpdateSet({
            ...exifUpdate,
            ...(lockFields.length > 0
              ? {
                  lockedProperties: sql<
                    ('latitude' | 'longitude')[]
                  >`ARRAY(SELECT DISTINCT x FROM unnest(COALESCE(asset_exif."lockedProperties", ARRAY[]::text[]) || ${lockFields}::text[]) AS x)`,
                }
              : {}),
          }),
        )
        .execute();
    }
    return this.asset(auth, id);
  }

  async updateAlbum(auth: AuthDto, id: string, dto: ConnectUpdateAlbumDto) {
    const albumUpdate: {
      albumName?: string;
      parentId?: string | null;
      albumThumbnailAssetId?: string;
      isCustomOrder?: boolean;
    } = {};
    if (dto.name !== undefined) albumUpdate.albumName = dto.name;
    if (dto.parentAlbumId !== undefined) {
      if (dto.parentAlbumId === id) throw new BadRequestException('An album cannot be its own parent');
      if (dto.parentAlbumId !== null) {
        const cycle = await this.db
          .selectFrom('album_closure')
          .select('id_descendant')
          .where('id_ancestor', '=', id)
          .where('id_descendant', '=', dto.parentAlbumId)
          .executeTakeFirst();
        if (cycle) throw new BadRequestException('Cannot move an album inside one of its own sub-albums');
      }
      const { rows: heights } = await sql<{ height: number }>`
        SELECT count(*)::int AS height FROM album_closure
        WHERE id_ancestor IN (SELECT id_descendant FROM album_closure WHERE id_ancestor = ${id}::uuid)
        GROUP BY id_descendant ORDER BY height DESC LIMIT 1
      `.execute(this.db);
      await assertAlbumDepth(this.db, dto.parentAlbumId, heights[0]?.height ?? 1);
      albumUpdate.parentId = dto.parentAlbumId;
    }
    if (dto.albumThumbnailAssetId !== undefined) albumUpdate.albumThumbnailAssetId = dto.albumThumbnailAssetId;
    if (dto.assetOrder !== undefined) albumUpdate.isCustomOrder = true;
    if (Object.keys(albumUpdate).length > 0) {
      await this.db.updateTable('album').set(albumUpdate).where('id', '=', id).execute();
    }
    if (dto.parentAlbumId !== undefined) {
      // Rebuild closure rows for this album and its descendants under the new parent.
      const descendants = (
        await this.db.selectFrom('album_closure').select('id_descendant').where('id_ancestor', '=', id).execute()
      ).map((r) => r.id_descendant);
      const subIds = descendants.length > 0 ? descendants : [id];
      await this.db
        .deleteFrom('album_closure')
        .where('id_descendant', 'in', subIds)
        .where('id_ancestor', 'not in', subIds)
        .execute();
      if (dto.parentAlbumId !== null) {
        const ancestors = (
          await this.db
            .selectFrom('album_closure')
            .select('id_ancestor')
            .where('id_descendant', '=', dto.parentAlbumId)
            .execute()
        ).map((r) => r.id_ancestor);
        const rows = ancestors.flatMap((id_ancestor) =>
          subIds.map((id_descendant) => ({ id_ancestor, id_descendant })),
        );
        if (rows.length > 0) {
          await this.db
            .insertInto('album_closure')
            .values(rows)
            .onConflict((oc) => oc.doNothing())
            .execute();
        }
      }
      await reconcileSubAlbumAccess(this.db, id);
    }
    if (dto.assetOrder && dto.assetOrder.length > 0) {
      for (let i = 0; i < dto.assetOrder.length; i++) {
        await this.db
          .updateTable('album_asset')
          .set({ position: (i + 1) * 1000 })
          .where('albumId', '=', id)
          .where('assetId', '=', dto.assetOrder[i])
          .execute();
      }
    }
    const album = (await this.albums(auth)).find((item) => item.id === id);
    if (!album) throw new NotFoundException('Album not found');
    return album;
  }

  async getAssetTagIds(id: string): Promise<string[]> {
    const rows = await this.db.selectFrom('tag_asset').select('tagId').where('assetId', '=', id).execute();
    return rows.map((row) => row.tagId);
  }

  async assetComments(auth: AuthDto, id: string) {
    const readableAlbumIds = (await this.albums(auth)).filter((a) => a.canRead).map((a) => a.id);
    if (readableAlbumIds.length === 0) return { items: [] };
    const rows = await this.db
      .selectFrom('activity')
      .leftJoin('user', 'user.id', 'activity.userId')
      .leftJoin('household_remote_author as remote', 'remote.id', 'activity.remoteAuthorId')
      .select([
        'activity.id',
        'activity.albumId',
        'activity.comment',
        'activity.isLiked',
        'activity.createdAt',
        'user.name as localAuthorName',
        'remote.displayName as remoteAuthorName',
      ])
      .where('activity.assetId', '=', id)
      .where('activity.albumId', 'in', readableAlbumIds)
      .orderBy('activity.createdAt', 'asc')
      .limit(200)
      .execute();
    return {
      items: rows.map((row) => ({
        id: row.id,
        albumId: row.albumId,
        authorName: row.localAuthorName ?? row.remoteAuthorName ?? 'Frameleaf',
        comment: row.comment,
        isLiked: row.isLiked,
        createdAt: new Date(row.createdAt).toISOString(),
      })),
    };
  }

  async createAssetComment(auth: AuthDto, id: string, dto: ConnectCreateCommentDto) {
    const row = await this.db
      .insertInto('activity')
      .values({
        albumId: dto.albumId,
        assetId: id,
        userId: auth.user.id,
        comment: dto.comment,
        isLiked: false,
      })
      .returning(['id', 'albumId', 'comment', 'isLiked', 'createdAt'])
      .executeTakeFirstOrThrow();
    return {
      id: row.id,
      albumId: row.albumId,
      authorName: auth.user.name,
      comment: row.comment,
      isLiked: row.isLiked,
      createdAt: new Date(row.createdAt).toISOString(),
    };
  }

  private mapAsset<T extends { createdAt: Date; updatedAt: Date; type: AssetType }>(row: T) {
    if (row.type !== AssetType.Image && row.type !== AssetType.Video) throw new NotFoundException('Asset not found');
    return {
      ...row,
      type: row.type,
      title: null,
      createdAt: new Date(row.createdAt).toISOString(),
      updatedAt: new Date(row.updatedAt).toISOString(),
    };
  }

  async requireReadableAssets(auth: AuthDto, ids: string[], writable = false) {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return;
    if (publicationTransaction.getStore()) await lockConnectAssets(this.db, auth, unique);
    const rows = await this.db
      .selectFrom('asset')
      .select('id')
      .where('id', 'in', unique)
      .where(connectAssetPredicate(auth))
      .$if(writable, (qb) => qb.where(connectAssetPredicate(auth, 'asset', true)))
      .execute();
    if (rows.length !== unique.length) throw new NotFoundException('Asset not found');
  }

  async requireWritableAlbum(auth: AuthDto, id: string) {
    const current = await refreshConnectAuth(this.db, auth);
    if (!requireConnectPolicy(current).writableAlbumIds.includes(id))
      throw new ForbiddenException('Album is not a writable destination');
    await this.validateAlbums(auth.user.id, {
      ...requireConnectPolicy(current),
      readAlbumIds: [],
      writableAlbumIds: [id],
    });
  }

  async narrowPolicy(userId: string, grantId: string, next: ConnectAccessPolicy) {
    return this.db.transaction().execute(async (tx) => {
      const grant = await tx
        .selectFrom('oauth_grant')
        .selectAll()
        .where('id', '=', grantId)
        .where('userId', '=', userId)
        .where('revokedAt', 'is', null)
        .forUpdate()
        .executeTakeFirst();
      if (!grant?.accessPolicy) throw new NotFoundException('Connect grant not found');
      if (!isPolicyNarrowing(grant.accessPolicy, next))
        throw new ForbiddenException('Expanded access requires new consent');
      await this.validateAlbums(userId, next);
      const updated = await tx
        .updateTable('oauth_grant')
        .set({ accessPolicy: next, policyRevision: sql`"policyRevision" + 1` })
        .where('id', '=', grantId)
        .returning(['accessPolicy', 'policyRevision'])
        .executeTakeFirstOrThrow();
      return { accessPolicy: next, policyRevision: updated.policyRevision };
    });
  }

  /** Grant lock serializes additive publication with narrowing and revocation. */
  async withGrantWrite<T>(auth: AuthDto, work: (current: AuthDto) => Promise<T>): Promise<T> {
    return this.db.transaction().execute(async (tx) => {
      // Match upload publication's owner → grant → album → asset order, including tag owner FKs.
      const owner = await tx
        .selectFrom('user')
        .select('id')
        .where('id', '=', auth.user.id)
        .where('deletedAt', 'is', null)
        .forUpdate()
        .executeTakeFirst();
      if (!owner) throw new NotFoundException('Connect operation unavailable');
      const current = await refreshConnectAuth(tx, auth, true);
      await lockConnectPolicyAlbums(tx, current);
      return publicationTransaction.run(tx, () => work(current));
    });
  }
}
