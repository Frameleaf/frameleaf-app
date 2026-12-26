import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Kysely, Selectable, Transaction, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import type { AssetCompanionFile } from 'src/utils/asset-companion.js';
import { AssetMediaStatus } from 'src/dtos/asset-media-response.dto.js';
import { AssetFileType, AssetType, AssetVisibility, LibraryScope } from 'src/enum.js';
import { AssetChecksumRepository } from 'src/repositories/asset-checksum.repository.js';
import { AssetLocalEffectRepository } from 'src/repositories/asset-local-effect.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ICloudEditAuthorityRepository } from 'src/repositories/icloud-edit-authority.repository.js';
import { hasEditConfiguration, withICloudPublicationTransaction } from 'src/repositories/icloud-edit-transaction.js';
import { PartnerOriginRepository } from 'src/repositories/partner-origin.repository.js';
import { DB } from 'src/schema/index.js';
import { AssetUploadResourceTable } from 'src/schema/tables/asset-upload-resource.table.js';
import { ASSET_UPLOAD_LIMITS } from 'src/utils/asset-upload-resource.js';
import { holdBoardsPreference } from 'src/utils/library-scope.js';
import { canonicalJson } from 'src/utils/object.js';

export type AssetUploadResource = Selectable<AssetUploadResourceTable>;
@Injectable()
export class AssetUploadResourceRepository {
  private schemaReady = false;
  constructor(
    @InjectKysely()
    private db: Kysely<DB>,
  ) {}
  private async ready(db: Kysely<DB>) {
    if (this.schemaReady) return;
    const result = await sql<{
      ready: boolean;
    }>`SELECT to_regclass('public.asset_upload_resource') IS NOT NULL AND to_regclass('public.asset_upload_part') IS NOT NULL AS ready`.execute(
      db,
    );
    if (!result.rows[0]?.ready) {
      throw new ServiceUnavailableException('Resumable uploads require the upload-resource migration');
    }
    this.schemaReady = true;
  }
  /** Post-commit wake only; the durable owner stream is recovered again at bootstrap. */
  async enqueueLocalEffects() {
    return new AssetLocalEffectRepository(this.db).enqueuePending();
  }
  async create(
    id: string,
    ownerId: string,
    input: {
      metadata: AssetUploadResource['metadata'];
      checksum: Buffer;
      contentType: string;
      size?: number;
      maxSize?: number;
    },
  ) {
    const create = async (tx: Kysely<DB>) => {
      await this.ready(tx);
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`asset-upload-create:${ownerId}:${id}`}, 0))`.execute(
        tx,
      );
      const owner = await tx
        .selectFrom('user')
        .select('id')
        .where('id', '=', ownerId)
        .where('deletedAt', 'is', null)
        .forKeyShare()
        .executeTakeFirst();
      if (!owner) {
        throw new NotFoundException('Owner unavailable');
      }
      if (['capture', 'media-import'].includes(input.metadata.publication ?? '')) {
        const existing = await tx
          .selectFrom('asset_upload_resource')
          .selectAll()
          .where('id', '=', id)
          .where('ownerId', '=', ownerId)
          .executeTakeFirst();
        if (existing) {
          if (
            existing.metadata.publication !== input.metadata.publication ||
            existing.metadata.captureActor !== input.metadata.captureActor ||
            existing.metadata.mediaImportItemId !== input.metadata.mediaImportItemId
          ) {
            throw new NotFoundException('Capture unavailable');
          }
          if (
            !existing.expectedChecksum.equals(input.checksum) ||
            existing.contentType !== input.contentType ||
            (input.size !== undefined && existing.expectedSize !== input.size) ||
            canonicalJson(existing.metadata) !== canonicalJson(JSON.parse(JSON.stringify(input.metadata)))
          ) {
            throw new ConflictException('Capture upload changed');
          }
          if (existing.expiresAt <= new Date() || ['cancelled', 'rejected'].includes(existing.state)) {
            throw new ConflictException('Capture upload unavailable');
          }
          return existing;
        }
      }
      const created = await tx
        .insertInto('asset_upload_resource')
        .values({
          id,
          ownerId,
          metadata: input.metadata,
          state: input.metadata.publication === 'live-photo' ? 'pair-receiving' : 'receiving',
          expectedChecksum: input.checksum,
          contentType: input.contentType,
          expectedSize: input.size ?? null,
          maxSize: input.maxSize ?? ASSET_UPLOAD_LIMITS.maxSize,
          maxAppendSize: Math.min(ASSET_UPLOAD_LIMITS.maxAppendSize, input.maxSize ?? ASSET_UPLOAD_LIMITS.maxSize),
          expiresAt: new Date(Date.now() + ASSET_UPLOAD_LIMITS.maxAge * 1000),
        })
        .$if(['capture', 'media-import'].includes(input.metadata.publication ?? ''), (qb) =>
          qb.onConflict((oc) => oc.column('id').doNothing()),
        )
        .returningAll()
        .executeTakeFirst();
      if (!created) throw new ConflictException('Capture upload UUID unavailable');
      return created;
    };
    return this.db.isTransaction ? create(this.db) : this.db.transaction().execute(create);
  }
  async get(id: string, ownerId: string) {
    await this.ready(this.db);
    const row = await this.db
      .selectFrom('asset_upload_resource')
      .selectAll()
      .where('id', '=', id)
      .where('ownerId', '=', ownerId)
      .where('expiresAt', '>', new Date())
      .where('state', '!=', 'cancelled')
      .executeTakeFirst();
    if (!row) {
      throw new NotFoundException('Upload unavailable');
    }
    return row;
  }
  /** The transaction and its file attempt are never reused after lock/connection loss. */
  async locked<T>(
    id: string,
    ownerId: string,
    callback: (tx: Transaction<DB>, resource: AssetUploadResource) => Promise<T>,
    allowExpiredPublished = false,
  ) {
    return this.lockedMany([id], ownerId, (tx, rows) => callback(tx, rows[0]), allowExpiredPublished);
  }
  /** All resource locks share one transaction and a deterministic acquisition order. */
  async lockedMany<T>(
    ids: string[],
    ownerId: string,
    callback: (tx: Transaction<DB>, resources: AssetUploadResource[]) => Promise<T>,
    allowExpiredPublished = false,
  ) {
    if (ids.length === 0 || new Set(ids).size !== ids.length) {
      throw new ConflictException('Distinct upload resources are required');
    }
    return withICloudPublicationTransaction(
      this.db,
      ownerId,
      ids.map((id) => ({ channel: 'device', id })),
      async (tx) => {
        // FL-1986: before any row lock, so a capture or download and a save of "Show Boards albums in Photos"
        // run one after the other and never wait on each other's rows
        await holdBoardsPreference(tx, ownerId);
        await this.ready(tx);
        const rows: AssetUploadResource[] = [];
        for (const id of [...ids].sort()) {
          const row = await tx
            .selectFrom('asset_upload_resource')
            .selectAll()
            .where('id', '=', id)
            .where('ownerId', '=', ownerId)
            .where((eb) =>
              allowExpiredPublished
                ? eb.or([eb('expiresAt', '>', new Date()), eb('state', '=', 'published')])
                : eb('expiresAt', '>', new Date()),
            )
            .where('state', '!=', 'cancelled')
            .executeTakeFirst();
          if (!row) {
            throw new NotFoundException('Upload unavailable');
          }
          // A losing writer is refused immediately rather than consuming a second pooled connection.
          const lock = await sql<{
            acquired: boolean;
          }>`SELECT pg_try_advisory_xact_lock(-225, hashtext(${id})::int) AS acquired`.execute(tx);
          if (!lock.rows[0]?.acquired) {
            throw new ConflictException('Upload has an active request');
          }
          const current = await tx
            .selectFrom('asset_upload_resource')
            .selectAll()
            .where('id', '=', id)
            .where('ownerId', '=', ownerId)
            .where((eb) =>
              allowExpiredPublished
                ? eb.or([eb('expiresAt', '>', new Date()), eb('state', '=', 'published')])
                : eb('expiresAt', '>', new Date()),
            )
            .where('state', '!=', 'cancelled')
            .forUpdate()
            .executeTakeFirst();
          if (!current) {
            throw new NotFoundException('Upload unavailable');
          }
          rows.push(current);
        }
        // Capture, Connect and media import authority, and verified upload publication, debit quota or lock the owner
        // row as a debit does (`FOR NO KEY UPDATE`); take that upfront so two uploads for one owner never deadlock
        // upgrading a shared lock.
        const noKeyUpdate =
          ids.length > 1 ||
          hasEditConfiguration(tx) ||
          rows.some(
            (row) =>
              ['verified', 'pair-verified'].includes(row.state) ||
              ['capture', 'connect', 'media-import'].includes(row.metadata.publication ?? ''),
          );
        const owner = await tx
          .selectFrom('user')
          .select('id')
          .where('id', '=', ownerId)
          .where('deletedAt', 'is', null)
          .$if(noKeyUpdate, (qb) => qb.forNoKeyUpdate())
          .$if(!noKeyUpdate, (qb) => qb.forKeyShare())
          .executeTakeFirst();
        if (!owner) {
          throw new NotFoundException('Upload owner unavailable');
        }
        const now = new Date();
        if (rows.some((row) => row.expiresAt <= now && !(allowExpiredPublished && row.state === 'published'))) {
          throw new NotFoundException('Upload unavailable');
        }
        return callback(tx, rows);
      },
    );
  }
  parts(tx: Transaction<DB> | undefined, id: string) {
    return (tx ?? this.db)
      .selectFrom('asset_upload_part')
      .selectAll()
      .where('resourceId', '=', id)
      .orderBy('offset', 'asc')
      .execute();
  }
  private pendingCreatedOrigin(tx: Transaction<DB>, ownerId: string, assetId: string, checksum: Buffer) {
    return tx
      .selectFrom('asset_upload_resource')
      .select('id')
      .where('ownerId', '=', ownerId)
      .where('resultAssetId', '=', assetId)
      .where('verifiedChecksum', '=', checksum)
      .where('resultStatus', '=', AssetMediaStatus.CREATED)
      .where('state', '=', 'published')
      .where('ingested', '=', false)
      .forShare()
      .executeTakeFirst();
  }
  private endUpload(tx: Transaction<DB>, id: string) {
    return tx
      .updateTable('asset_upload_resource')
      .set({ state: 'cancelled', expiresAt: new Date() })
      .where('id', '=', id)
      .execute();
  }
  /** FL-1852: a published duplicate that can never be completed is no longer tried again. */
  async endPublished(id: string, ownerId: string) {
    await this.locked(id, ownerId, (tx) => this.endUpload(tx, id), true);
  }
  /** FL-1852: in the transaction that locks them, the copies this upload into Locked has locked. */
  recordLockedCopies(tx: Transaction<DB>, id: string, ids: string[]) {
    return tx
      .updateTable('asset_upload_resource')
      .set({
        metadata: sql`jsonb_set(metadata, '{lockedCopies}',
          coalesce(metadata->'lockedCopies', '[]'::jsonb) || ${JSON.stringify(ids)}::text::jsonb)`,
      })
      .where('id', '=', id)
      .execute();
  }
  async completeDuplicate(id: string, ownerId: string) {
    return this.locked(
      id,
      ownerId,
      async (tx, resource) => {
        if (
          resource.state !== 'published' ||
          resource.resultStatus !== AssetMediaStatus.DUPLICATE ||
          resource.ingested
        ) {
          return;
        }
        const asset = await tx
          .selectFrom('asset')
          .select('id')
          .where('id', '=', resource.resultAssetId!)
          .where('ownerId', '=', ownerId)
          .where('checksum', '=', resource.verifiedChecksum!)
          .forShare()
          .executeTakeFirst();
        // a copy in the Trash is the duplicate it was; one that is gone ends the upload, which can be sent again
        if (!asset) {
          await this.endUpload(tx, id);
          return;
        }
        if (await this.pendingCreatedOrigin(tx, ownerId, asset.id, resource.verifiedChecksum!)) {
          return;
        }
        return tx
          .updateTable('asset_upload_resource')
          .set({ ingested: true })
          .where('id', '=', id)
          .returningAll()
          .executeTakeFirstOrThrow();
      },
      true,
    );
  }
  /**
   * The upload restored an existing photo's lost original: the file now belongs to that photo, so
   * nothing is created, charged or ingested. A photo the uploader may not see reads as a duplicate.
   */
  async publishRestored(
    tx: Kysely<DB>,
    resource: AssetUploadResource,
    assetId: string,
    visible: boolean,
    companions: AssetCompanionFile[] = [],
  ) {
    if (resource.ownerId) {
      const checksums = [resource.verifiedChecksum, resource.legacyChecksum].filter((checksum) => !!checksum);
      await new PartnerOriginRepository(tx).markAddedByOwner(resource.ownerId, checksums);
      await this.attachCompanions(tx, resource.ownerId, assetId, companions);
    }
    return tx
      .updateTable('asset_upload_resource')
      .set({
        resultAssetId: assetId,
        resultStatus: visible ? AssetMediaStatus.CREATED : AssetMediaStatus.DUPLICATE,
        state: 'published',
        ingested: true,
      })
      .where('id', '=', resource.id)
      .returningAll()
      .executeTakeFirstOrThrow();
  }
  /**
   * FL-1036: records the iPhone companions on the asset an upload resulted in (a new one, a duplicate, an edit's
   * own asset or a photo put back), only when `ownerId` owns it. A companion sent again replaces the earlier one,
   * whose file the expiry of its own upload folder sweeps. The unedited original counts like an original (the AAE,
   * at most 1 MB, does not): one that no longer fits the quota is left out, and the photo is kept.
   */
  private async attachCompanions(tx: Kysely<DB>, ownerId: string, assetId: string, companions: AssetCompanionFile[]) {
    for (const companion of companions) {
      if (companion.kind === 'ios-unadjusted') {
        // its own statement: one that also writes the row would not see the size it replaces
        const { rows } = await sql<{ size: number }>`
          SELECT size::float8 AS size FROM asset_companion_file
          WHERE "assetId" = ${assetId}::uuid AND kind = ${companion.kind} FOR UPDATE`.execute(tx);
        if (!(await this.chargeUsage(tx, ownerId, companion.size - Number(rows[0]?.size ?? 0)))) continue;
      }
      await sql`
        INSERT INTO asset_companion_file ("assetId", kind, path, checksum, size)
        SELECT asset.id, ${companion.kind}, ${companion.path}, ${companion.checksum}, ${companion.size}
        FROM public.asset asset WHERE asset.id = ${assetId}::uuid AND asset."ownerId" = ${ownerId}::uuid
        ON CONFLICT ("assetId", kind) DO UPDATE SET path = EXCLUDED.path, checksum = EXCLUDED.checksum,
          size = EXCLUDED.size`.execute(tx);
    }
  }
  /** False, charging nothing, when `bytes` more do not fit the owner's quota. */
  private async chargeUsage(tx: Kysely<DB>, ownerId: string, bytes: number) {
    if (bytes === 0) return true;
    const charged = await tx
      .updateTable('user')
      .set({ quotaUsageInBytes: sql`"quotaUsageInBytes" + ${bytes}` })
      .where('id', '=', ownerId)
      .$if(bytes > 0, (qb) =>
        qb.where(sql<boolean>`("quotaSizeInBytes" IS NULL OR "quotaUsageInBytes" + ${bytes} <= "quotaSizeInBytes")`),
      )
      .returning('id')
      .executeTakeFirst();
    return !!charged;
  }
  /** Asset, initial privacy/enrichment, quota, checksum evidence and upload result commit together. */
  async publish(
    tx: Transaction<DB>,
    resource: AssetUploadResource,
    prepared: {
      asset: Parameters<AssetRepository['create']>[0];
      lock: Parameters<AssetRepository['create']>[1];
    },
    options: {
      rejectDuplicate?: boolean;
      quotaCharged?: boolean;
      sidecarPath?: string;
      /** FL-1036: iPhone adjustment data and unedited original, recorded before the upload folder is swept. */
      companions?: AssetCompanionFile[];
    } = {},
  ) {
    if (
      resource.resultAssetId ||
      resource.state !== (options.rejectDuplicate ? 'pair-verified' : 'verified') ||
      !resource.ownerId ||
      !resource.finalPath ||
      !resource.verifiedChecksum ||
      !resource.legacyChecksum
    ) {
      throw new ConflictException('Upload is not ready for publication');
    }
    const editAuthority = new ICloudEditAuthorityRepository(tx);
    const edit = await editAuthority.publication(tx, resource.ownerId, 'device', resource.id);
    const assets = new AssetRepository(tx);
    const duplicateId =
      edit?.existingAssetId ??
      (options.rejectDuplicate
        ? (
            await tx
              .selectFrom('asset')
              .select('id')
              .where('ownerId', '=', resource.ownerId)
              .where('checksum', '=', resource.verifiedChecksum)
              .where('libraryId', 'is', null)
              .executeTakeFirst()
          )?.id
        : await assets.getUploadAssetIdByChecksum(resource.ownerId, resource.verifiedChecksum, {
            lockedOwnerId: resource.ownerId,
          }));
    if (edit && duplicateId && edit.existingAssetId !== duplicateId) {
      throw new ConflictException('edit_bound_asset_required');
    }
    if (duplicateId && options.rejectDuplicate) {
      throw new ConflictException('Live Photo resources cannot reuse an existing asset');
    }
    const duplicatePending = duplicateId
      ? await this.pendingCreatedOrigin(tx, resource.ownerId, duplicateId, resource.verifiedChecksum)
      : undefined;
    // FL-1852: a duplicate sent into Locked is complete once its copy is locked (never one in the Trash)
    const lockPending =
      !!duplicateId &&
      !!prepared.lock &&
      !!(await tx
        .selectFrom('asset')
        .select('id')
        .where('id', '=', duplicateId)
        .where('deletedAt', 'is', null)
        .executeTakeFirst());
    if (duplicateId) {
      await new PartnerOriginRepository(tx).markAddedByOwner(resource.ownerId, [resource.verifiedChecksum]);
    }
    let assetId = duplicateId;
    if (!assetId) {
      if (!options.quotaCharged) {
        const quota = await tx
          .updateTable('user')
          .set({ quotaUsageInBytes: sql`"quotaUsageInBytes" + ${resource.offset}` })
          .where('id', '=', resource.ownerId)
          .where('deletedAt', 'is', null)
          .where(
            sql<boolean>`("quotaSizeInBytes" IS NULL OR "quotaUsageInBytes" + ${resource.offset} <= "quotaSizeInBytes")`,
          )
          .returning('id')
          .executeTakeFirst();
        if (!quota) {
          throw new BadRequestException('Quota has been exceeded');
        }
      }
      const asset = await assets.create(prepared.asset, prepared.lock, tx);
      assetId = asset.id;
      if (resource.metadata.metadata?.length) {
        await assets.upsertMetadata(assetId, resource.metadata.metadata, tx);
      }
      if (options.sidecarPath) {
        await assets.upsertFile({ assetId, path: options.sidecarPath, type: AssetFileType.Sidecar }, tx);
      }
      await assets.upsertExif({
        exif: {
          assetId,
          fileSizeInByte: resource.offset,
          ...(resource.metadata.timeZone && { timeZone: resource.metadata.timeZone }),
        },
        lockedPropertiesBehavior: 'override',
      });
      await new AssetChecksumRepository(tx).recordAssetChecksums({
        assetId,
        sha1: resource.legacyChecksum,
        sha256: resource.verifiedChecksum,
        sizeInBytes: resource.offset,
        path: resource.finalPath,
        source: 'upload',
      });
    }
    await this.attachCompanions(tx, resource.ownerId, assetId, options.companions ?? []);
    if (edit) {
      await editAuthority.published(tx, resource.ownerId, edit, assetId, !duplicateId);
    }
    return tx
      .updateTable('asset_upload_resource')
      .set({
        resultAssetId: assetId,
        resultStatus: duplicateId ? AssetMediaStatus.DUPLICATE : AssetMediaStatus.CREATED,
        state: 'published',
        ingested: !!duplicateId && !duplicatePending && !lockPending,
      })
      .where('id', '=', resource.id)
      .returningAll()
      .executeTakeFirstOrThrow();
  }
  /** Both assets, checksum evidence, metadata, results and the combined quota debit commit atomically. */
  async publishLivePhoto(
    tx: Transaction<DB>,
    still: AssetUploadResource,
    video: AssetUploadResource,
    prepared?: {
      still: Parameters<AssetUploadResourceRepository['publish']>[2] & { companions?: AssetCompanionFile[] };
      video: Parameters<AssetUploadResourceRepository['publish']>[2] & { companions?: AssetCompanionFile[] };
    },
  ) {
    if (
      still.id === video.id ||
      !still.ownerId ||
      still.ownerId !== video.ownerId ||
      still.metadata.publication !== 'live-photo' ||
      video.metadata.publication !== 'live-photo' ||
      !still.verifiedChecksum?.equals(still.expectedChecksum) ||
      !video.verifiedChecksum?.equals(video.expectedChecksum)
    ) {
      throw new ConflictException('Live Photo resources are not verified');
    }
    if (still.state === 'published' && video.state === 'published') {
      const pair = await tx
        .selectFrom('asset')
        .select('id')
        .where('id', '=', still.resultAssetId!)
        .where('ownerId', '=', still.ownerId)
        .where('type', '=', AssetType.Image)
        .where('livePhotoVideoId', '=', video.resultAssetId!)
        .where('deletedAt', 'is', null)
        .executeTakeFirst();
      const motion = await tx
        .selectFrom('asset')
        .select('id')
        .where('id', '=', video.resultAssetId!)
        .where('ownerId', '=', still.ownerId)
        .where('type', '=', AssetType.Video)
        .where('deletedAt', 'is', null)
        .executeTakeFirst();
      if (
        !pair ||
        !motion ||
        still.resultStatus !== AssetMediaStatus.CREATED ||
        video.resultStatus !== AssetMediaStatus.CREATED
      ) {
        throw new ConflictException('Upload resources do not identify this Live Photo pair');
      }
      return { still, video };
    }
    if (
      !prepared ||
      still.state !== 'pair-verified' ||
      video.state !== 'pair-verified' ||
      prepared.still.asset.type !== AssetType.Image ||
      prepared.video.asset.type !== AssetType.Video ||
      prepared.still.asset.ownerId !== still.ownerId ||
      prepared.video.asset.ownerId !== video.ownerId ||
      prepared.still.asset.originalPath !== still.finalPath ||
      prepared.video.asset.originalPath !== video.finalPath ||
      !Buffer.from(prepared.still.asset.checksum).equals(still.verifiedChecksum) ||
      !Buffer.from(prepared.video.asset.checksum).equals(video.verifiedChecksum) ||
      (prepared.still.asset.libraryScope ?? LibraryScope.Personal) !==
        (prepared.video.asset.libraryScope ?? LibraryScope.Personal) ||
      prepared.still.asset.livePhotoVideoId ||
      prepared.video.asset.livePhotoVideoId ||
      (prepared.still.lock && prepared.still.lock.lockedBy !== still.ownerId) ||
      prepared.still.lock?.reason !== prepared.video.lock?.reason ||
      prepared.still.lock?.lockedBy !== prepared.video.lock?.lockedBy
    ) {
      throw new ConflictException('Live Photo types, publication or privacy are incompatible');
    }
    const quota = await tx
      .updateTable('user')
      .set({ quotaUsageInBytes: sql`"quotaUsageInBytes" + ${still.offset + video.offset}` })
      .where('id', '=', still.ownerId)
      .where('deletedAt', 'is', null)
      .where(
        sql<boolean>`("quotaSizeInBytes" IS NULL OR "quotaUsageInBytes" + ${still.offset + video.offset} <= "quotaSizeInBytes")`,
      )
      .returning('id')
      .executeTakeFirst();
    if (!quota) {
      throw new BadRequestException('Quota has been exceeded');
    }
    const publishedVideo = await this.publish(
      tx,
      video,
      {
        ...prepared.video,
        asset: { ...prepared.video.asset, visibility: AssetVisibility.Hidden },
      },
      { rejectDuplicate: true, quotaCharged: true, companions: prepared.video.companions },
    );
    const publishedStill = await this.publish(
      tx,
      still,
      {
        ...prepared.still,
        asset: { ...prepared.still.asset, livePhotoVideoId: publishedVideo.resultAssetId },
      },
      { rejectDuplicate: true, quotaCharged: true, companions: prepared.still.companions },
    );
    return { still: publishedStill, video: publishedVideo };
  }
  /** A declared half cannot acknowledge completion until its current committed sibling is ingested too. */
  async livePhotoPairIngested(resource: AssetUploadResource) {
    if (resource.state !== 'published' || !resource.ingested || !resource.ownerId || !resource.resultAssetId) {
      return false;
    }
    const pair = await this.db
      .selectFrom('asset as still')
      .innerJoin('asset as video', 'video.id', 'still.livePhotoVideoId')
      .innerJoin('asset_upload_resource as stillUpload', 'stillUpload.resultAssetId', 'still.id')
      .innerJoin('asset_upload_resource as videoUpload', 'videoUpload.resultAssetId', 'video.id')
      .select('still.id')
      .where('still.ownerId', '=', resource.ownerId)
      .where('video.ownerId', '=', resource.ownerId)
      .where('stillUpload.ownerId', '=', resource.ownerId)
      .where('videoUpload.ownerId', '=', resource.ownerId)
      .where('still.type', '=', AssetType.Image)
      .where('video.type', '=', AssetType.Video)
      .where('still.deletedAt', 'is', null)
      .where('video.deletedAt', 'is', null)
      .where('stillUpload.state', '=', 'published')
      .where('videoUpload.state', '=', 'published')
      .where('stillUpload.ingested', '=', true)
      .where('videoUpload.ingested', '=', true)
      .where('stillUpload.resultStatus', '=', AssetMediaStatus.CREATED)
      .where('videoUpload.resultStatus', '=', AssetMediaStatus.CREATED)
      .where(
        sql<boolean>`"stillUpload".metadata ->> 'publication' = 'live-photo' AND "videoUpload".metadata ->> 'publication' = 'live-photo'`,
      )
      .where((eb) => eb.or([eb('stillUpload.id', '=', resource.id), eb('videoUpload.id', '=', resource.id)]))
      .executeTakeFirst();
    return !!pair;
  }
  async claimIngestion(id: string, ownerId: string, token: string) {
    return this.locked(
      id,
      ownerId,
      async (tx, resource) => {
        if (
          resource.state !== 'published' ||
          resource.ingested ||
          (resource.ingestionLeaseExpiresAt && new Date(resource.ingestionLeaseExpiresAt).getTime() > Date.now())
        ) {
          return;
        }
        return tx
          .updateTable('asset_upload_resource')
          .set({ ingestionToken: token, ingestionLeaseExpiresAt: new Date(Date.now() + 10 * 60 * 1000) })
          .where('id', '=', id)
          .returningAll()
          .executeTakeFirstOrThrow();
      },
      true,
    );
  }
  async checkIngestion(id: string, ownerId: string, token: string) {
    const resource = await this.db
      .selectFrom('asset_upload_resource')
      .selectAll()
      .where('id', '=', id)
      .where('ownerId', '=', ownerId)
      .executeTakeFirst();
    if (!resource) {
      throw new NotFoundException('Upload unavailable');
    }
    if (
      resource.state !== 'published' ||
      resource.ingested ||
      resource.ingestionToken !== token ||
      !resource.ingestionLeaseExpiresAt ||
      new Date(resource.ingestionLeaseExpiresAt).getTime() <= Date.now()
    ) {
      throw new ConflictException('Upload ingestion claim expired');
    }
    const owner = await this.db
      .selectFrom('user')
      .select('id')
      .where('id', '=', ownerId)
      .where('deletedAt', 'is', null)
      .executeTakeFirst();
    const asset = await this.db
      .selectFrom('asset')
      .select('id')
      .where('id', '=', resource.resultAssetId!)
      .where('ownerId', '=', ownerId)
      .where('checksum', '=', resource.verifiedChecksum!)
      .where('deletedAt', 'is', null)
      .executeTakeFirst();
    if (!owner || !asset) {
      throw new NotFoundException('Upload result unavailable');
    }
    return resource;
  }
  async completeIngestion(id: string, ownerId: string, token: string) {
    return this.locked(
      id,
      ownerId,
      async (tx, resource) => {
        if (
          resource.ingestionToken !== token ||
          !resource.ingestionLeaseExpiresAt ||
          new Date(resource.ingestionLeaseExpiresAt).getTime() <= Date.now()
        ) {
          throw new ConflictException('Upload ingestion claim expired');
        }
        const asset = await tx
          .selectFrom('asset')
          .select(['id', 'originalPath'])
          .where('id', '=', resource.resultAssetId!)
          .where('ownerId', '=', ownerId)
          .where('checksum', '=', resource.verifiedChecksum!)
          .where('deletedAt', 'is', null)
          .forShare()
          .executeTakeFirst();
        if (!asset) {
          throw new NotFoundException('Upload result unavailable');
        }
        const evidence =
          await sql`UPDATE public.asset_checksum SET "verifiedPaths" = ARRAY[${asset.originalPath}]::text[], "updatedAt" = now() WHERE "assetId" = ${asset.id}::uuid AND sha256 = ${resource.verifiedChecksum}`.execute(
            tx,
          );
        if (evidence.numAffectedRows !== 1n) {
          throw new ConflictException('Upload checksum evidence changed');
        }
        return tx
          .updateTable('asset_upload_resource')
          .set({ ingested: true, ingestionToken: null, ingestionLeaseExpiresAt: null })
          .where('id', '=', id)
          .where('ingestionToken', '=', token)
          .returningAll()
          .executeTakeFirstOrThrow();
      },
      true,
    );
  }
  async cleanupCandidates() {
    await this.ready(this.db);
    return this.db
      .selectFrom('asset_upload_resource')
      .selectAll()
      .where((eb) =>
        eb.or([eb('expiresAt', '<=', new Date()), eb.and([eb('state', '!=', 'cancelled'), eb('ownerId', 'is', null)])]),
      )
      .where((eb) =>
        eb.not(
          eb.and([
            eb('state', '=', 'published'),
            eb('ingested', '=', false),
            eb.exists(
              eb
                .selectFrom('user')
                .select('id')
                .whereRef('user.id', '=', 'asset_upload_resource.ownerId')
                .where('user.deletedAt', 'is', null),
            ),
            eb.exists(
              eb
                .selectFrom('asset')
                .select('id')
                .whereRef('asset.id', '=', 'asset_upload_resource.resultAssetId')
                .whereRef('asset.ownerId', '=', 'asset_upload_resource.ownerId')
                .whereRef('asset.checksum', '=', 'asset_upload_resource.verifiedChecksum')
                .where('asset.deletedAt', 'is', null),
            ),
          ]),
        ),
      )
      .orderBy('expiresAt', 'asc')
      .limit(100)
      .execute();
  }
  async owner(id: string) {
    const user = await this.db
      .selectFrom('user')
      .selectAll()
      .where('id', '=', id)
      .where('deletedAt', 'is', null)
      .executeTakeFirst();
    // FL-790: an account without email acts with an empty one, as every other user read gives
    return user && { ...user, email: user.email ?? '' };
  }
  async recoverable() {
    await this.ready(this.db);
    return this.db
      .selectFrom('asset_upload_resource')
      .selectAll()
      .where('ownerId', 'is not', null)
      .where((eb) =>
        eb.or([
          // Capture, media import, Connect and folder uploads publish through their own callers, never this
          // recovery pass; they are left out here so they cannot fill the batch.
          eb.and([
            eb('state', 'in', ['finalizing', 'pair-finalizing', 'verified']),
            eb('expiresAt', '>', new Date()),
            sql<boolean>`coalesce(metadata->>'publication', '') NOT IN ('capture', 'media-import', 'connect')`,
            sql<boolean>`coalesce(metadata#>>'{sourceIdentity,kind}', '') <> 'folder'`,
          ]),
          eb.and([eb('state', '=', 'published'), eb('ingested', '=', false)]),
        ]),
      )
      .limit(100)
      .execute();
  }
  async cleanup(id: string, removeFiles: () => Promise<void>) {
    const claimed = await this.db.transaction().execute(async (tx) => {
      await this.ready(tx);
      const lock = await sql<{
        acquired: boolean;
      }>`SELECT pg_try_advisory_xact_lock(-225, hashtext(${id})::int) AS acquired`.execute(tx);
      if (!lock.rows[0]?.acquired) {
        return false;
      }
      const row = await tx
        .selectFrom('asset_upload_resource')
        .selectAll()
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!row) {
        return false;
      }
      const owner = row.ownerId
        ? await tx
            .selectFrom('user')
            .select('id')
            .where('id', '=', row.ownerId)
            .where('deletedAt', 'is', null)
            .forKeyShare()
            .executeTakeFirst()
        : undefined;
      if (owner && row.state === 'published' && !row.ingested) {
        const retained = await tx
          .selectFrom('asset')
          .select('id')
          .where('id', '=', row.resultAssetId!)
          .where('ownerId', '=', row.ownerId!)
          .where('checksum', '=', row.verifiedChecksum!)
          .where('deletedAt', 'is', null)
          .forShare()
          .executeTakeFirst();
        if (retained) {
          return false;
        }
      }
      if (owner && row.expiresAt > new Date() && row.state !== 'cancelled') {
        return false;
      }
      await tx
        .updateTable('asset_upload_resource')
        .set({
          state: 'cancelled',
          ingestionToken: null,
          ingestionLeaseExpiresAt: null,
          expiresAt: new Date(Date.now() + (row.state === 'cancelled' ? 86_400 : 600) * 1000),
        })
        .where('id', '=', id)
        .execute();
      return true;
    });
    // ponytail: retain private denied tombstones indefinitely in this prerequisite; full metadata GC remains open.
    // Terminal expiresAt becomes the next cleanup time: one late-attempt grace sweep, then daily.
    // Keep the tombstone and manifest: disconnected attempts can leave private scratch later.
    // No database connection is held while reference-aware filesystem cleanup runs.
    if (claimed) {
      await removeFiles();
    }
  }
}
