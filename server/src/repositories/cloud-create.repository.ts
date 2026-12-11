import { Injectable } from '@nestjs/common';
import { Insertable, Kysely, Transaction, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { MediaOperationKind } from 'src/enum.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { DerivativePrivacyRepository } from 'src/repositories/derivative-privacy.repository.js';
import { DB } from 'src/schema/index.js';
import { AssetTable } from 'src/schema/tables/asset.table.js';
import { asUuid } from 'src/utils/database.js';

/** One result of a Create job, ready to become a new item beside its original. */
export type CloudCreatePublication = {
  sourceAssetId: string;
  asset: Insertable<AssetTable> & { id: string };
  sizeInBytes: number;
  width: number;
  height: number;
};

/** The original of a result was deleted or moved to the trash while it was being made; nothing was added. */
export class CloudCreateSourceGoneError extends Error {}
/** The results would not fit in the requester's storage quota; nothing was added. */
export class CloudCreateQuotaError extends Error {}

/** A Create job as the listings read it: the operation row's own columns. */
export type CloudCreateOperationRow = {
  id: string;
  ownerId: string;
  status: string;
  progress: number;
  snapshot: unknown;
  result: unknown;
  createdAt: Date;
  error: string | null;
  errorCode: string | null;
};

/**
 * FL-1080: Animate and Restyle results. A result is a new item of the requester's; its link to the original is the
 * Create job that made it (`media_operation.snapshot.create` names the sources, `result.create` the results), so
 * no table of its own is needed.
 */
@Injectable()
export class CloudCreateRepository {
  constructor(
    @InjectKysely() private db: Kysely<DB>,
    private assets: AssetRepository,
    private privacy: DerivativePrivacyRepository,
  ) {}

  /**
   * Add the results in the transaction that completes their job:
   *
   * - The originals are share-locked first, so none can be trashed, locked or unlocked before the commit. An
   *   original gone or in the trash refuses (`CloudCreateSourceGoneError`).
   * - The requester's quota is charged for every result at once (`CloudCreateQuotaError`).
   * - Each result takes its original's date, time zone and place, and its privacy: a sensitive original makes a
   *   sensitive result, and an original in the requester's own Locked folder makes a Locked result (FL-721).
   *
   * Answers whether any result is Locked.
   */
  async publish(tx: Kysely<DB>, ownerId: string, results: CloudCreatePublication[]): Promise<{ locked: boolean }> {
    const sources = await this.privacy.lockSources(tx, [...new Set(results.map((result) => result.sourceAssetId))]);
    for (const result of results) {
      const source = sources.get(result.sourceAssetId);
      if (!source || source.deleted) {
        throw new CloudCreateSourceGoneError('The original is no longer in the library');
      }
    }
    const total = results.reduce((sum, result) => sum + result.sizeInBytes, 0);
    const charged = await tx
      .updateTable('user')
      .set({ quotaUsageInBytes: sql`"quotaUsageInBytes" + ${total}` })
      .where('id', '=', asUuid(ownerId))
      .where(sql<boolean>`("quotaSizeInBytes" IS NULL OR "quotaUsageInBytes" + ${total} <= "quotaSizeInBytes")`)
      .returning('id')
      .executeTakeFirst();
    if (!charged) {
      throw new CloudCreateQuotaError('Quota has been exceeded!');
    }
    let locked = false;
    for (const result of results) {
      const source = sources.get(result.sourceAssetId)!;
      // only the owner's own Locked photo can be sent at all; a partner never sees one
      const lock =
        source.lockReason && source.ownerId === ownerId ? { reason: source.lockReason, lockedBy: null } : undefined;
      locked ||= !!lock;
      const original = await tx
        .selectFrom('asset')
        .leftJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
        .select([
          'asset.fileCreatedAt',
          'asset.localDateTime',
          'asset_exif.dateTimeOriginal',
          'asset_exif.timeZone',
          'asset_exif.latitude',
          'asset_exif.longitude',
          'asset_exif.city',
          'asset_exif.state',
          'asset_exif.country',
        ])
        .where('asset.id', '=', asUuid(result.sourceAssetId))
        .executeTakeFirstOrThrow();
      const { fileCreatedAt, localDateTime, ...exif } = original;
      await this.assets.create(
        { ...result.asset, ownerId, fileCreatedAt, localDateTime },
        lock,
        tx as Transaction<DB>,
        'studio',
      );
      // the result's own file has no date or place: locked, reading it never replaces the original's
      const lockedProperties = (['dateTimeOriginal', 'timeZone', 'latitude', 'longitude'] as const).filter(
        (key) => exif[key] !== null,
      );
      await tx
        .insertInto('asset_exif')
        .values({
          assetId: result.asset.id,
          fileSizeInByte: result.sizeInBytes,
          exifImageWidth: result.width,
          exifImageHeight: result.height,
          ...exif,
          lockedProperties: lockedProperties.length > 0 ? lockedProperties : null,
        })
        .execute();
      await this.privacy.install(tx, result.asset.id, { lockReason: null, sensitive: source.sensitive });
    }
    return { locked };
  }

  /** Create jobs that name this asset as an original or a result, any owner; the caller filters by access. */
  async getForAsset(assetId: string): Promise<CloudCreateOperationRow[]> {
    const { rows } = await sql<CloudCreateOperationRow>`
      SELECT id, "ownerId", status, progress, snapshot, result, "createdAt", error, "errorCode"
      FROM media_operation
      WHERE kind = ${MediaOperationKind.CloudMlJob}
        AND snapshot ? 'create'
        AND (
          snapshot->'create'->'items' @> ${JSON.stringify([{ assetId }])}::jsonb
          OR result->'create'->'items' @> ${JSON.stringify([{ resultAssetId: assetId }])}::jsonb
        )
      ORDER BY "createdAt" DESC
      LIMIT 200
    `.execute(this.db);
    return rows;
  }

  /** The requester's Create jobs, newest first. */
  async getForOwner(ownerId: string, limit = 100): Promise<CloudCreateOperationRow[]> {
    const { rows } = await sql<CloudCreateOperationRow>`
      SELECT id, "ownerId", status, progress, snapshot, result, "createdAt", error, "errorCode"
      FROM media_operation
      WHERE kind = ${MediaOperationKind.CloudMlJob}
        AND "ownerId" = ${ownerId}::uuid
        AND snapshot ? 'create'
      ORDER BY "createdAt" DESC
      LIMIT ${limit}
    `.execute(this.db);
    return rows;
  }

  /** One of the requester's Create jobs. */
  async getOne(id: string, ownerId: string): Promise<CloudCreateOperationRow | undefined> {
    const { rows } = await sql<CloudCreateOperationRow>`
      SELECT id, "ownerId", status, progress, snapshot, result, "createdAt", error, "errorCode"
      FROM media_operation
      WHERE id = ${id}::uuid AND "ownerId" = ${ownerId}::uuid AND kind = ${MediaOperationKind.CloudMlJob}
        AND snapshot ? 'create'
    `.execute(this.db);
    return rows[0];
  }

  /** Which of these assets exist and are not in the trash, with their owner, name and visibility. */
  async getAssets(
    ids: string[],
  ): Promise<
    Map<string, { id: string; ownerId: string; originalFileName: string; visibility: string; trashed: boolean }>
  > {
    if (ids.length === 0) {
      return new Map();
    }
    const rows = await this.db
      .selectFrom('asset')
      .select(['id', 'ownerId', 'originalFileName', 'visibility', 'deletedAt'])
      .where('id', 'in', [...new Set(ids)])
      .execute();
    return new Map(
      rows.map((row) => [
        row.id,
        {
          id: row.id,
          ownerId: row.ownerId,
          originalFileName: row.originalFileName,
          visibility: row.visibility,
          trashed: row.deletedAt !== null,
        },
      ]),
    );
  }
}
