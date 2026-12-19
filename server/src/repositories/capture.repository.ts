import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Kysely, Selectable, Transaction, sql } from 'kysely';
import { DateTime } from 'luxon';
import { InjectKysely } from 'nestjs-kysely';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { CaptureCommitDto } from 'src/dtos/capture.dto.js';
import { AlbumUserRole, AssetStatus, LibraryScope, Permission, UserMetadataKey } from 'src/enum.js';
import { AssetSourceRepository } from 'src/repositories/asset-source.repository.js';
import { DB } from 'src/schema/index.js';
import { CaptureReceiptTable } from 'src/schema/tables/capture-receipt.table.js';
import { captureActor, captureRequestHash } from 'src/utils/capture.js';
import { assignMissingAlbumCovers } from 'src/utils/cover-references.js';
import { hiddenFromOthers, lockAssetRowsForExif, tagIsSuppressed } from 'src/utils/database.js';
import { holdBoardsPreference, showBoardsItemsInPhotos } from 'src/utils/library-scope.js';
import { isLocked, isNotLocked } from 'src/utils/locked.js';
import { getPreferences } from 'src/utils/preferences.js';

/** The UTC offset a capture time was written in, as a zone name ("UTC-6"); a time ending in Z says nothing about it. */
export const captureTimeZone = (capturedAt: string) =>
  /z$/i.test(capturedAt) ? null : DateTime.fromISO(capturedAt, { setZone: true }).zoneName;

export type CaptureReceipt = Selectable<CaptureReceiptTable>;
type PublishedCapture = Pick<CaptureReceipt, 'kind' | 'itemId'> & { status: 'created' | 'duplicate' };

@Injectable()
export class CaptureRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  async assertActor(auth: AuthDto, tx: Kysely<DB> = this.db, permission = Permission.CaptureCreate, file = false) {
    const actor = captureActor(auth);
    // Publication also debits quota: serialize before taking key/album/tag locks, avoiding a shared-lock upgrade deadlock.
    const user = await tx
      .selectFrom('user')
      .select(['id', 'uploadsPaused'])
      .where('id', '=', auth.user.id)
      .where('deletedAt', 'is', null)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!user) throw new NotFoundException('Capture unavailable');
    if (file && user.uploadsPaused) throw new ForbiddenException('New uploads are paused for this account');
    const current = auth.apiKey
      ? await tx
          .selectFrom('api_key')
          .select('id')
          .where('id', '=', auth.apiKey.id)
          .where('userId', '=', auth.user.id)
          .where(sql<boolean>`${permission} = any(permissions) or ${Permission.All} = any(permissions)`)
          .forShare()
          .executeTakeFirst()
      : await tx
          .selectFrom('session')
          .select('id')
          .where('id', '=', auth.session!.id)
          .where('userId', '=', auth.user.id)
          .where((eb) => eb.or([eb('expiresAt', 'is', null), eb('expiresAt', '>', new Date())]))
          .forShare()
          .executeTakeFirst();
    if (!current) throw new NotFoundException('Capture unavailable');
    return actor;
  }

  async getCompleted(auth: AuthDto, dto: CaptureCommitDto) {
    return this.db.transaction().execute(async (tx) => {
      await this.assertActor(auth, tx, Permission.CaptureCreate, !!dto.uploadResourceId);
      await this.targets(tx, auth, dto);
      const receipt = await this.receipt(tx, auth, dto);
      if (receipt?.status === 'cancelled') throw new ConflictException('Capture was cancelled');
      return receipt;
    });
  }

  cancel(auth: AuthDto, dto: CaptureCommitDto): Promise<CaptureReceipt> {
    return this.db.transaction().execute(async (tx) => {
      const actorId = await this.assertActor(auth, tx);
      const existing = await this.receipt(tx, auth, dto);
      if (existing) {
        if (existing.status !== 'cancelled') await this.targets(tx, auth, dto);
        return existing;
      }
      if (dto.uploadResourceId) {
        // Metadata is immutable; resource locks here would reverse publication's resource/user lock order.
        const resource = await tx
          .selectFrom('asset_upload_resource')
          .select(['metadata', 'expectedChecksum'])
          .where('ownerId', '=', auth.user.id)
          .where('id', '=', dto.captureId)
          .executeTakeFirst();
        if (
          resource &&
          (resource.metadata.publication !== 'capture' ||
            resource.metadata.captureId !== dto.captureId ||
            resource.metadata.captureActor !== actorId ||
            !resource.expectedChecksum.equals(Buffer.from(dto.sha256!, 'hex')))
        )
          throw new NotFoundException('Capture unavailable');
      }
      return tx
        .insertInto('capture_receipt')
        .values({
          ownerId: auth.user.id,
          captureId: dto.captureId,
          actorId,
          requestHash: captureRequestHash(dto),
          kind: dto.bookmark ? 'bookmark' : 'asset',
          itemId: dto.captureId,
          status: 'cancelled',
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    });
  }

  async assertNotCancelled(auth: AuthDto, captureId: string, tx: Kysely<DB> = this.db) {
    const receipt = await tx
      .selectFrom('capture_receipt')
      .select(['status', 'actorId'])
      .where('ownerId', '=', auth.user.id)
      .where('captureId', '=', captureId)
      .executeTakeFirst();
    if (receipt?.status === 'cancelled') {
      if (receipt.actorId !== captureActor(auth)) throw new NotFoundException('Capture unavailable');
      throw new ConflictException('Capture was cancelled');
    }
  }

  catalog(auth: AuthDto) {
    return this.db.transaction().execute(async (tx) => {
      await this.assertActor(auth, tx, Permission.CaptureCatalogRead);
      const albums = await this.writableAlbums(tx, auth)
        .select(['album.id', 'album.albumName', 'album.parentId', 'album.icon', 'album.color'])
        .orderBy('album.albumName')
        .orderBy('album.id')
        .execute();
      const ids = new Set(albums.map(({ id }) => id));
      const metadata = await tx
        .selectFrom('user_metadata')
        .selectAll()
        .where('userId', '=', auth.user.id)
        .where('key', '=', UserMetadataKey.Preferences)
        .forShare()
        .execute();
      return {
        albums: albums.map((album) => ({
          ...album,
          parentId: album.parentId && ids.has(album.parentId) ? album.parentId : null,
        })),
        hiddenContent: {
          ...getPreferences(metadata).privacy.suppression,
          userId: auth.user.id,
          includeNsfw: !!auth.hideNsfwAssets,
        },
      };
    });
  }

  async assertParent(auth: AuthDto, id: string): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      await this.assertActor(auth, tx);
      if (
        !(await this.writableAlbums(tx, auth)
          .select('album.id')
          .where('album.id', '=', id)
          .forShare()
          .executeTakeFirst())
      ) {
        throw new NotFoundException('Capture destination unavailable');
      }
    });
  }

  commitBookmark(auth: AuthDto, dto: CaptureCommitDto): Promise<CaptureReceipt> {
    if (!dto.bookmark || dto.uploadResourceId) throw new NotFoundException('Capture unavailable');
    return this.db.transaction().execute((tx) =>
      this.complete(tx, auth, dto, async () => {
        const bookmark = await tx
          .insertInto('bookmark')
          .values({
            ownerId: auth.user.id,
            url: dto.bookmark!.url,
            title: dto.bookmark!.title,
            libraryScope: LibraryScope.Design,
            note: dto.note ?? null,
            source: { ...dto.source, captureId: dto.captureId, note: dto.note ?? null },
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        return { kind: 'bookmark', itemId: bookmark.id, status: 'created' };
      }),
    );
  }

  commitFile(
    tx: Transaction<DB>,
    auth: AuthDto,
    dto: CaptureCommitDto,
    publish: () => Promise<{ id: string; status: 'created' | 'duplicate' }>,
  ): Promise<CaptureReceipt> {
    if (dto.uploadResourceId !== dto.captureId || !dto.sha256 || dto.bookmark)
      throw new NotFoundException('Capture unavailable');
    return this.complete(tx, auth, dto, async () => {
      const published = await publish();
      const asset = await this.getCapturedAsset(auth, published.id, tx);
      if (!asset) throw new NotFoundException('Capture unavailable');
      const timeZone = captureTimeZone(dto.source.capturedAt);
      if (published.status === 'created' && timeZone) {
        // FL-698: metadata extraction reads a file with no EXIF date in this zone (the extension's file date is
        // the capture time), so Captured shows the time where it was saved rather than UTC.
        await lockAssetRowsForExif(tx, [asset.id]);
        await tx
          .updateTable('asset_exif')
          .set({ timeZone })
          .where('assetId', '=', asset.id)
          .where('timeZone', 'is', null)
          .execute();
      }
      await new AssetSourceRepository(tx).upsertCapture(tx, {
        ...dto.source,
        captureId: dto.captureId,
        assetId: asset.id,
        note: dto.note ?? null,
      });
      return { kind: 'asset', itemId: asset.id, status: published.status };
    });
  }

  /** The owner's Boards copy of these bytes sitting in the Trash, which publication would reuse as the duplicate. */
  async getTrashedCapture(auth: AuthDto, sha256: string) {
    const asset = await this.db
      .selectFrom('asset')
      .select('id')
      .where('ownerId', '=', auth.user.id)
      .where('checksum', '=', Buffer.from(sha256, 'hex'))
      .where('libraryId', 'is', null)
      .where('status', '=', AssetStatus.Trashed)
      .where('libraryScope', 'in', [LibraryScope.Design, LibraryScope.Both])
      .executeTakeFirst();
    return asset?.id;
  }

  getCapturedAsset(auth: AuthDto, id: string, tx: Kysely<DB> = this.db) {
    return tx
      .selectFrom('asset')
      .selectAll('asset')
      .select(isLocked().as('isLocked'))
      .where('id', '=', id)
      .where('ownerId', '=', auth.user.id)
      .where('libraryScope', 'in', [LibraryScope.Design, LibraryScope.Both])
      .where('deletedAt', 'is', null)
      .where(isNotLocked())
      .where(sql<boolean>`not ${hiddenFromOthers(undefined)}`)
      .forShare()
      .executeTakeFirst();
  }

  private async complete(
    tx: Transaction<DB>,
    auth: AuthDto,
    dto: CaptureCommitDto,
    publish: () => Promise<PublishedCapture>,
  ): Promise<CaptureReceipt> {
    await holdBoardsPreference(tx, auth.user.id);
    const actorId = await this.assertActor(auth, tx, Permission.CaptureCreate, !!dto.uploadResourceId);
    const tagIds = await this.targets(tx, auth, dto);
    const existing = await this.receipt(tx, auth, dto);
    if (existing?.status === 'cancelled') throw new ConflictException('Capture was cancelled');
    if (existing) return existing;
    const item = await publish();
    if (item.kind === 'asset') {
      await tx
        .insertInto('album_asset')
        .values({ albumId: dto.albumId, assetId: item.itemId })
        .onConflict((oc) => oc.doNothing())
        .execute();
      await assignMissingAlbumCovers(tx, [dto.albumId]);
      await showBoardsItemsInPhotos(tx, auth.user.id, [item.itemId]);
      if (tagIds.length > 0)
        await tx
          .insertInto('tag_asset')
          .values(tagIds.map((tagId) => ({ tagId, assetId: item.itemId })))
          .onConflict((oc) => oc.doNothing())
          .execute();
    } else {
      await tx.insertInto('album_bookmark').values({ albumId: dto.albumId, bookmarkId: item.itemId }).execute();
      if (tagIds.length > 0)
        await tx
          .insertInto('bookmark_tag')
          .values(tagIds.map((tagId) => ({ tagId, bookmarkId: item.itemId })))
          .execute();
    }
    return tx
      .insertInto('capture_receipt')
      .values({
        ownerId: auth.user.id,
        captureId: dto.captureId,
        actorId,
        requestHash: captureRequestHash(dto),
        ...item,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  private async receipt(tx: Transaction<DB>, auth: AuthDto, dto: CaptureCommitDto) {
    const receipt = await tx
      .selectFrom('capture_receipt')
      .selectAll()
      .where('ownerId', '=', auth.user.id)
      .where('captureId', '=', dto.captureId)
      .executeTakeFirst();
    if (!receipt) return;
    if (receipt.actorId !== captureActor(auth)) throw new NotFoundException('Capture unavailable');
    if (!receipt.requestHash.equals(captureRequestHash(dto))) throw new ConflictException('Capture payload changed');
    return receipt;
  }

  private async targets(tx: Transaction<DB>, auth: AuthDto, dto: CaptureCommitDto) {
    // Asset captures may update album.albumThumbnailAssetId inside this transaction; taking
    // FOR NO KEY UPDATE up front prevents a FOR SHARE -> FOR NO KEY UPDATE upgrade deadlock
    // between concurrent captures to the same album.
    const albumQuery = this.writableAlbums(tx, auth).select('album.id').where('album.id', '=', dto.albumId);
    const album = await (dto.bookmark ? albumQuery.forShare() : albumQuery.forNoKeyUpdate()).executeTakeFirst();
    if (!album) throw new NotFoundException('Capture destination unavailable');
    const ids = [...new Set(dto.tagIds)].toSorted();
    if (ids.length > 0) {
      const metadata = await tx
        .selectFrom('user_metadata')
        .selectAll()
        .where('userId', '=', auth.user.id)
        .where('key', '=', UserMetadataKey.Preferences)
        .forShare()
        .execute();
      const hiddenTags = getPreferences(metadata).privacy.suppression.tagIds;
      const tags = await tx
        .selectFrom('tag')
        .select('id')
        .where('id', 'in', ids)
        .where('userId', '=', auth.user.id)
        .where(sql<boolean>`not ${tagIsSuppressed(sql.ref('tag.id'), hiddenTags)}`)
        .orderBy('id')
        .forShare()
        .execute();
      if (tags.length !== ids.length) throw new NotFoundException('Capture tag unavailable');
    }
    return ids;
  }

  private writableAlbums(tx: Kysely<DB>, auth: AuthDto) {
    return tx
      .selectFrom('album_user')
      .innerJoin('album', 'album.id', 'album_user.albumId')
      .where('userId', '=', auth.user.id)
      .where('role', 'in', [AlbumUserRole.Owner, AlbumUserRole.Editor])
      .where('album.libraryScope', 'in', [LibraryScope.Design, LibraryScope.Both])
      .where('album.deletedAt', 'is', null);
  }
}
