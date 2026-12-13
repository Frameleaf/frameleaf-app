import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Kysely, Selectable, Transaction, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import type {
  PhotoSourceCreateInput,
  PhotoSourceItemDto,
  PhotoSourceRunDto,
  PhotoSourceRunStateDto,
} from 'src/dtos/photo-source.dto.js';
import type { DB } from 'src/schema/index.js';
import type { PhotoSourceResourceTable } from 'src/schema/tables/photo-source.table.js';
import type { FolderUploadSourceIdentity } from 'src/utils/asset-upload-resource.js';
import { AlbumKind, AlbumUserRole, AssetStatus, AssetVisibility } from 'src/enum.js';
import { lockChecksum, lockFilePath } from 'src/repositories/physical-file.repository.js';
import { isSharedAlbum } from 'src/utils/cover-references.js';
import { isMotionOfLockedStill, isNotLockedAsset } from 'src/utils/database.js';

export type SourceAuthority = { ownerId: string; sessionId: string };
type Item = Selectable<PhotoSourceResourceTable>;
export type SourceCopyTarget = { item: Item; assetId: string; path: string; uploadResourceId: string };
/**
 * FL-1030: where what a catalog read-in last wrote to an item is remembered, in `asset_metadata`. A free-text key,
 * deliberately not an `AssetMetadataKey` member.
 */
export const CATALOG_METADATA_KEY = 'frameleaf.catalog';
export type CatalogTarget = {
  id: string;
  state: 'planned' | 'verified';
  /** The photo the verified copy is associated with, even when it is gone since. */
  copiedAssetId: string | null;
  /** That photo, when it is still the owner's and not in the trash. */
  assetId: string | null;
  rating: number | null;
  description: string | null;
  applied: Record<string, unknown> | null;
};
@Injectable()
export class PhotoSourceRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}
  private async owner(tx: Transaction<DB>, auth: SourceAuthority) {
    const session = await tx
      .selectFrom('session')
      .innerJoin('user', 'user.id', 'session.userId')
      .select(['session.id', 'session.pinExpiresAt', 'session.expiresAt'])
      .where('session.id', '=', auth.sessionId)
      .where('session.userId', '=', auth.ownerId)
      .where('user.deletedAt', 'is', null)
      .where((eb) =>
        eb.or([eb('session.expiresAt', 'is', null), eb('session.expiresAt', '>', sql<Date>`clock_timestamp()`)]),
      )
      .forShare('session')
      .forShare('user')
      .executeTakeFirst();
    if (!session || (session.expiresAt && new Date(session.expiresAt).getTime() <= Date.now()))
      throw new NotFoundException('Photo source unavailable');
    return session;
  }
  private async source(tx: Transaction<DB>, auth: SourceAuthority, id: string) {
    const photo = await this.owner(tx, auth);
    const source = await tx
      .selectFrom('photo_source')
      .selectAll()
      .where('id', '=', id)
      .where('ownerId', '=', auth.ownerId)
      .where('revokedAt', 'is', null)
      .forShare()
      .executeTakeFirst();
    if (!source) throw new NotFoundException('Photo source unavailable');
    const device = await tx
      .selectFrom('desktop_device')
      .select(['state'])
      .where('id', '=', source.deviceId)
      .where('userId', '=', auth.ownerId)
      .where('revokedAt', 'is', null)
      .forShare()
      .executeTakeFirst();
    if (!device || device.state === 'paused' || source.photoSessionId !== auth.sessionId)
      throw new ConflictException('photo_source_device_changed');
    return { source, photo };
  }
  private async activeRun(tx: Transaction<DB>, auth: SourceAuthority, sourceId: string, runId: string, open = true) {
    const context = await this.source(tx, auth, sourceId);
    const run = await tx
      .selectFrom('photo_source_run')
      .selectAll()
      .where('id', '=', runId)
      .where('sourceId', '=', sourceId)
      .forUpdate()
      .executeTakeFirst();
    if (!run) throw new NotFoundException('Photo source run unavailable');
    if (open && run.state !== 'open') throw new ConflictException('photo_source_run_not_open');
    return { ...context, run };
  }
  async assertUpload(
    auth: SourceAuthority,
    binding: FolderUploadSourceIdentity,
    checksum: Buffer,
    size: number | undefined,
    transaction?: Transaction<DB>,
  ): Promise<void> {
    const check = async (tx: Transaction<DB>) => {
      await this.activeRun(tx, auth, binding.sourceId, binding.runId);
      const item = await tx
        .selectFrom('photo_source_resource')
        .selectAll()
        .where('id', '=', binding.itemId)
        .where('runId', '=', binding.runId)
        .forShare()
        .executeTakeFirst();
      if (!item || item.state !== 'planned' || size !== Number(item.bytes) || !item.checksum.equals(checksum))
        throw new ConflictException('photo_source_upload_changed');
      await this.owner(tx, auth);
    };
    if (transaction) await check(transaction);
    else await this.db.transaction().execute(check);
  }
  create(auth: SourceAuthority, dto: PhotoSourceCreateInput) {
    return this.db.transaction().execute(async (tx) => {
      await this.owner(tx, auth);
      const device = await tx
        .selectFrom('desktop_device')
        .select(['id', 'state'])
        .where('id', '=', dto.deviceId)
        .where('userId', '=', auth.ownerId)
        .where('revokedAt', 'is', null)
        .forShare()
        .executeTakeFirst();
      if (!device || device.state === 'paused') throw new NotFoundException('Photo source device unavailable');
      const { catalog, ...identity } = dto;
      const row = await tx
        .insertInto('photo_source')
        .values({ ...identity, catalog: catalog ?? null, ownerId: auth.ownerId, photoSessionId: auth.sessionId })
        .onConflict((oc) => oc.column('id').doNothing())
        .returningAll()
        .executeTakeFirst();
      if (row) return row;
      const existing = await tx
        .selectFrom('photo_source')
        .selectAll()
        .where('id', '=', dto.id)
        .where('ownerId', '=', auth.ownerId)
        .forUpdate()
        .executeTakeFirst();
      if (
        !existing ||
        existing.revokedAt ||
        existing.deviceId !== dto.deviceId ||
        existing.kind !== dto.kind ||
        existing.mode !== dto.mode ||
        existing.name !== dto.name ||
        existing.scopeFingerprint !== dto.scopeFingerprint ||
        // FL-1030: a source reads one catalog for life. A retry that leaves it out keeps it, and a source made
        // before it named one may name it now.
        (existing.catalog &&
          catalog &&
          (existing.catalog.app !== catalog.app || existing.catalog.catalogId !== catalog.catalogId))
      )
        throw new ConflictException('photo_source_identity_changed');
      const renamed = !!catalog && existing.catalog?.name !== catalog.name;
      if (existing.photoSessionId === auth.sessionId && !renamed) return existing;
      return tx
        .updateTable('photo_source')
        .set({ photoSessionId: auth.sessionId, ...(renamed && { catalog }) })
        .where('id', '=', existing.id)
        .returningAll()
        .executeTakeFirstOrThrow();
    });
  }
  /**
   * FL-1030: the named items of one of the owner's sources, with what a catalog read-in needs to decide each field.
   * The same session, device and revocation checks as every other source call.
   */
  catalogTargets(auth: SourceAuthority, sourceId: string, itemIds: string[]): Promise<CatalogTarget[]> {
    return this.db.transaction().execute(async (tx) => {
      await this.source(tx, auth, sourceId);
      if (itemIds.length === 0) return [];
      return tx
        .selectFrom('photo_source_resource as item')
        .innerJoin('photo_source_run as run', 'run.id', 'item.runId')
        .leftJoin('asset', (join) =>
          join
            .onRef('asset.id', '=', 'item.assetId')
            .on('asset.ownerId', '=', auth.ownerId)
            .on('asset.deletedAt', 'is', null)
            .on('asset.status', '=', AssetStatus.Active),
        )
        .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
        .leftJoin('asset_metadata', (join) =>
          join.onRef('asset_metadata.assetId', '=', 'asset.id').on('asset_metadata.key', '=', CATALOG_METADATA_KEY),
        )
        .select([
          'item.id',
          'item.state',
          'item.assetId as copiedAssetId',
          'asset.id as assetId',
          'asset_exif.rating',
          'asset_exif.description',
          'asset_metadata.value as applied',
        ])
        .where('run.sourceId', '=', sourceId)
        .where('item.id', 'in', itemIds)
        .execute();
    });
  }
  /**
   * FL-1030: the owner's own album (or, for a collection set, collection) with this name directly under `parentId`,
   * to reuse for a catalog collection. Never a Locked album (adding to one would lock the photo), one in the trash or
   * one anybody else sees (FL-2039): its members, the space it is in, its link or a partner it was chosen for would
   * suddenly get the catalog's photos.
   */
  findCatalogAlbum(ownerId: string, albumName: string, parentId: string | null, leaf: boolean) {
    return (
      this.db
        .selectFrom('album')
        .innerJoin('album_user', (join) =>
          join
            .onRef('album_user.albumId', '=', 'album.id')
            .on('album_user.userId', '=', ownerId)
            .on('album_user.role', '=', AlbumUserRole.Owner),
        )
        .select(['album.id'])
        .where('album.albumName', '=', albumName)
        .where('album.deletedAt', 'is', null)
        .where('album.isLocked', '=', false)
        .where((eb) => eb.not(isSharedAlbum(eb)))
        .where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom('partner_scope')
                .select('partner_scope.sharedWithId')
                .where('partner_scope.sharedById', '=', ownerId)
                .where(sql<boolean>`album.id = any(partner_scope."albumIds")`),
            ),
          ),
        )
        .where('album.kind', 'in', leaf ? [AlbumKind.Album] : [AlbumKind.Collection, AlbumKind.Album])
        .where((eb) => (parentId ? eb('album.parentId', '=', parentId) : eb('album.parentId', 'is', null)))
        // a collection set prefers a collection over a same-name album
        .orderBy('album.kind', 'desc')
        .orderBy('album.createdAt')
        .limit(1)
        .executeTakeFirst()
    );
  }
  /**
   * FL-1840: what names a source's catalog for the albums its collections became: `<app>:<catalogId>`, so a new
   * source for the same catalog finds them, or `source:<id>` for a source that names no catalog.
   */
  async getCatalogKey(ownerId: string, sourceId: string): Promise<string> {
    const row = await this.db
      .selectFrom('photo_source')
      .select('catalog')
      .where('id', '=', sourceId)
      .where('ownerId', '=', ownerId)
      .executeTakeFirst();
    return row?.catalog ? `${row.catalog.app}:${row.catalog.catalogId}` : `source:${sourceId}`;
  }

  /**
   * FL-1840: the album a catalog collection became. `albumId` is null when the person removed it (deleted, in the
   * trash or no longer theirs): a read-in then leaves it gone. Undefined when the collection has no album yet.
   */
  async getCatalogCollectionAlbum(
    ownerId: string,
    catalog: string,
    collectionId: string,
  ): Promise<{ albumId: string | null } | undefined> {
    const { rows } = await sql<{ albumId: string | null }>`
      select case when album.id is not null then mapping."albumId" end as "albumId"
      from photo_source_album mapping
      left join album on album.id = mapping."albumId" and album."deletedAt" is null
        and exists (
          select 1 from album_user owner
          where owner."albumId" = album.id and owner."userId" = ${ownerId}::uuid and owner.role = ${AlbumUserRole.Owner}
        )
      where mapping."ownerId" = ${ownerId}::uuid and mapping.catalog = ${catalog} and mapping."collectionId" = ${collectionId}
    `.execute(this.db);
    return rows[0];
  }

  /** Records the album a collection became; a mapping another read-in recorded first wins and is returned. */
  async setCatalogCollectionAlbum(
    ownerId: string,
    catalog: string,
    collectionId: string,
    albumId: string,
  ): Promise<string | null> {
    await this.db
      .insertInto('photo_source_album')
      .values({ ownerId, catalog, collectionId, albumId })
      .onConflict((oc) => oc.columns(['ownerId', 'catalog', 'collectionId']).doNothing())
      .execute();
    const row = await this.db
      .selectFrom('photo_source_album')
      .select('albumId')
      .where('ownerId', '=', ownerId)
      .where('catalog', '=', catalog)
      .where('collectionId', '=', collectionId)
      .executeTakeFirstOrThrow();
    return row.albumId;
  }

  revoke(auth: SourceAuthority, id: string) {
    return this.db.transaction().execute(async (tx) => {
      await this.owner(tx, auth);
      const row = await tx
        .updateTable('photo_source')
        .set({ revokedAt: sql`coalesce("revokedAt", now())` })
        .where('id', '=', id)
        .where('ownerId', '=', auth.ownerId)
        .returning('id')
        .executeTakeFirst();
      if (!row) throw new NotFoundException('Photo source unavailable');
    });
  }
  run(auth: SourceAuthority, sourceId: string, dto: PhotoSourceRunDto) {
    return this.db.transaction().execute(async (tx) => {
      await this.source(tx, auth, sourceId);
      const inserted = await tx
        .insertInto('photo_source_run')
        .values({ ...dto, sourceId })
        .onConflict((oc) => oc.column('id').doNothing())
        .returningAll()
        .executeTakeFirst();
      if (inserted) return inserted;
      const row = await tx
        .selectFrom('photo_source_run')
        .selectAll()
        .where('id', '=', dto.id)
        .where('sourceId', '=', sourceId)
        .executeTakeFirst();
      if (!row || Number(row.maxBytes) !== dto.maxBytes || row.maxItems !== dto.maxItems)
        throw new ConflictException('photo_source_run_changed');
      return row;
    });
  }
  plan(auth: SourceAuthority, sourceId: string, runId: string, dto: PhotoSourceItemDto) {
    return this.db.transaction().execute(async (tx) => {
      const { run } = await this.activeRun(tx, auth, sourceId, runId);
      const matches = await tx
        .selectFrom('photo_source_resource')
        .selectAll()
        .where('runId', '=', runId)
        .where((eb) =>
          eb.or([
            eb('id', '=', dto.id),
            eb.and([eb('resourceKey', '=', dto.resourceKey), eb('version', '=', dto.version)]),
          ]),
        )
        .limit(2)
        .execute();
      if (matches.length > 1) throw new ConflictException('photo_source_item_changed');
      const [existing] = matches;
      const checksum = Buffer.from(dto.sha256, 'hex');
      if (existing) {
        if (
          existing.resourceKey !== dto.resourceKey ||
          existing.version !== dto.version ||
          !existing.checksum.equals(checksum) ||
          Number(existing.bytes) !== dto.bytes
        )
          throw new ConflictException('photo_source_item_changed');
        return existing;
      }
      const usage = await tx
        .selectFrom('photo_source_resource')
        .select((eb) => [eb.fn.countAll<number>().as('items'), eb.fn.sum<string>('bytes').as('bytes')])
        .where('runId', '=', runId)
        .executeTakeFirstOrThrow();
      if (Number(usage.items) >= run.maxItems || BigInt(usage.bytes ?? 0) + BigInt(dto.bytes) > BigInt(run.maxBytes))
        throw new ConflictException('photo_source_run_budget_exceeded');
      const inserted = await tx
        .insertInto('photo_source_resource')
        .values({ id: dto.id, resourceKey: dto.resourceKey, version: dto.version, bytes: dto.bytes, runId, checksum })
        .onConflict((oc) => oc.column('id').doNothing())
        .returningAll()
        .executeTakeFirst();
      if (!inserted) throw new ConflictException('photo_source_item_changed');
      return inserted;
    });
  }
  snapshot(auth: SourceAuthority, sourceId: string, runId: string, after?: string) {
    return this.db.transaction().execute(async (tx) => {
      const { run } = await this.activeRun(tx, auth, sourceId, runId, false);
      const rows = await tx
        .selectFrom('photo_source_resource')
        .select(['id', 'resourceKey', 'version', 'bytes', 'state', 'verifiedAt'])
        .where('runId', '=', runId)
        .$if(!!after, (qb) => qb.where('id', '>', after!))
        .orderBy('id')
        .limit(101)
        .execute();
      return { run, items: rows.slice(0, 100), nextCursor: rows.length > 100 ? rows[99].id : null };
    });
  }
  setState(auth: SourceAuthority, sourceId: string, runId: string, dto: PhotoSourceRunStateDto) {
    return this.db.transaction().execute(async (tx) => {
      const { run } = await this.activeRun(tx, auth, sourceId, runId, false);
      if (['cancelled', 'complete'].includes(run.state) && run.state !== dto.state)
        throw new ConflictException('photo_source_run_terminal');
      if (dto.state === 'complete') {
        const pending = await tx
          .selectFrom('photo_source_resource')
          .select('id')
          .where('runId', '=', runId)
          .where('state', '!=', 'verified')
          .limit(1)
          .executeTakeFirst();
        if (pending) throw new ConflictException('photo_source_items_pending');
      }
      return tx
        .updateTable('photo_source_run')
        .set(dto)
        .where('id', '=', runId)
        .returningAll()
        .executeTakeFirstOrThrow();
    });
  }
  private async copyTarget(
    tx: Transaction<DB>,
    auth: SourceAuthority,
    runId: string,
    itemId: string,
    uploadResourceId: string,
    unlocked: boolean,
  ): Promise<SourceCopyTarget> {
    const item = await tx
      .selectFrom('photo_source_resource')
      .selectAll()
      .where('id', '=', itemId)
      .where('runId', '=', runId)
      .executeTakeFirst();
    const upload = await tx
      .selectFrom('asset_upload_resource')
      .select(['id', 'resultAssetId', 'verifiedChecksum', 'offset'])
      .where('id', '=', uploadResourceId)
      .where('ownerId', '=', auth.ownerId)
      .where('state', '=', 'published')
      .where('ingested', '=', true)
      .executeTakeFirst();
    if (
      !item ||
      !upload?.resultAssetId ||
      !upload.verifiedChecksum?.equals(item.checksum) ||
      Number(upload.offset) !== Number(item.bytes)
    )
      throw new ConflictException('photo_source_upload_not_verified');
    const asset = await tx
      .selectFrom('asset')
      .select(['id', 'originalPath', 'visibility'])
      // The motion half of the owner's Live Photo, hidden only because it is a half: neither it nor any still
      // linked to it is Locked. A desktop copy of a Live Photo the phone (or the metadata link) already paired
      // lands on it.
      .select((eb) =>
        eb
          .and([
            isNotLockedAsset(eb),
            eb.not(isMotionOfLockedStill(eb)),
            eb.exists(
              eb
                .selectFrom('asset as still')
                .select(sql.lit(1).as('exists'))
                .whereRef('still.livePhotoVideoId', '=', 'asset.id')
                .whereRef('still.ownerId', '=', 'asset.ownerId')
                .where((eb) => isNotLockedAsset(eb, 'still')),
            ),
          ])
          .as('openLiveMotion'),
      )
      .where('id', '=', upload.resultAssetId)
      .where('ownerId', '=', auth.ownerId)
      .where('checksum', '=', item.checksum)
      .where('libraryId', 'is', null)
      .where('isExternal', '=', false)
      .where('isOffline', '=', false)
      .where('deletedAt', 'is', null)
      .where('status', '=', AssetStatus.Active)
      .forShare()
      .executeTakeFirst();
    if (!asset || (asset.visibility === AssetVisibility.Hidden && !asset.openLiveMotion && !unlocked))
      throw new ConflictException('photo_source_managed_original_unavailable');
    if (item.assetId && item.assetId !== asset.id) throw new ConflictException('photo_source_association_changed');
    return { item, assetId: asset.id, path: asset.originalPath, uploadResourceId };
  }
  target(auth: SourceAuthority, sourceId: string, runId: string, itemId: string, uploadResourceId: string) {
    return this.db.transaction().execute(async (tx) => {
      const { photo } = await this.activeRun(tx, auth, sourceId, runId);
      return this.copyTarget(
        tx,
        auth,
        runId,
        itemId,
        uploadResourceId,
        !!photo.pinExpiresAt && new Date(photo.pinExpiresAt).getTime() > Date.now(),
      );
    });
  }
  complete(
    auth: SourceAuthority,
    sourceId: string,
    runId: string,
    target: SourceCopyTarget,
    proof: string,
    identify: (path: string) => Promise<string | null>,
  ) {
    return this.db.transaction().execute(async (tx) => {
      const { photo } = await this.activeRun(tx, auth, sourceId, runId);
      await lockChecksum(tx, target.item.checksum);
      const current = await this.copyTarget(
        tx,
        auth,
        runId,
        target.item.id,
        target.uploadResourceId,
        !!photo.pinExpiresAt && new Date(photo.pinExpiresAt).getTime() > Date.now(),
      );
      if (current.path !== target.path || current.assetId !== target.assetId)
        throw new ConflictException('photo_source_original_changed');
      await lockFilePath(tx, current.path);
      if ((await identify(current.path)) !== proof) throw new ConflictException('photo_source_original_changed');
      return tx
        .updateTable('photo_source_resource')
        .set({
          state: 'verified',
          assetId: current.assetId,
          uploadResourceId: current.uploadResourceId,
          verifiedAt: new Date(),
        })
        .where('id', '=', current.item.id)
        .returningAll()
        .executeTakeFirstOrThrow();
    });
  }
}
