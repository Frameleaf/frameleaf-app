import { Injectable } from '@nestjs/common';
import { Insertable, Kysely, Transaction, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { AssetLockReason, MediaOperationKind } from 'src/enum.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { DerivativePrivacyRepository } from 'src/repositories/derivative-privacy.repository.js';
import { DB } from 'src/schema/index.js';
import { AssetTable } from 'src/schema/tables/asset.table.js';
import { asUuid, matchesOwnerRules } from 'src/utils/database.js';
import { unionDerivativePrivacy } from 'src/utils/derivative-privacy.js';
import { isLocked } from 'src/utils/locked.js';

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
   * - The originals are share-locked first, so none can be trashed, locked or unlocked before the commit. A result
   *   whose original is gone, in the trash, or (when it is someone else's) no longer shared with the requester is
   *   left out; the others are still added, as each delivered result was charged. None left refuses
   *   (`CloudCreateSourceGoneError`).
   * - The requester's quota is charged for every result at once (`CloudCreateQuotaError`).
   * - Each result takes its original's date, time zone and place, and its privacy (`unionDerivativePrivacy`, as a
   *   Studio export does): a Locked or sensitive original makes a Locked or sensitive result, and so does an
   *   original that matches its owner's Locked rules (people, pets, tags).
   *
   * Answers which results were added, and whether any is Locked.
   */
  async publish(
    tx: Kysely<DB>,
    ownerId: string,
    results: CloudCreatePublication[],
    options: { nsfwHiding: boolean },
  ): Promise<{ added: CloudCreatePublication[]; locked: boolean }> {
    const ids = [...new Set(results.map((result) => result.sourceAssetId))];
    const sources = await this.privacy.lockSources(tx, ids);
    const foreign = sources
      .values()
      .filter((source) => source.ownerId !== ownerId)
      .toArray();
    const shared = foreign.length > 0 ? await this.privacy.lockSharedAccess(tx, ownerId, foreign) : new Set<string>();
    const added = results.filter((result) => {
      const source = sources.get(result.sourceAssetId);
      return (
        !!source &&
        !source.deleted &&
        !source.offline &&
        (source.ownerId === ownerId || shared.has(result.sourceAssetId))
      );
    });
    if (added.length === 0) {
      throw new CloudCreateSourceGoneError('The original is no longer in the library');
    }
    const ruled = await this.matchingOwnerRules(tx, ids);
    const total = added.reduce((sum, result) => sum + result.sizeInBytes, 0);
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
    for (const result of added) {
      const source = sources.get(result.sourceAssetId)!;
      const privacy = unionDerivativePrivacy(
        ownerId,
        [
          {
            assetId: source.assetId,
            ownerId: source.ownerId,
            // an original its owner's Locked rules hide is hidden wherever it goes (FL-446)
            lockReason: source.lockReason ?? (ruled.has(source.assetId) ? AssetLockReason.Marked : null),
            sensitive: source.sensitive,
          },
        ],
        options,
      );
      const lock = privacy.lockReason ? { reason: privacy.lockReason, lockedBy: null } : undefined;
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
      // an original without a capture date lends the date it is shown at
      exif.dateTimeOriginal ??= fileCreatedAt;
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
      // the lock went in with the asset; only the sensitive mark is left to install
      await this.privacy.install(tx, result.asset.id, { lockReason: null, sensitive: privacy.sensitive });
    }
    return { added, locked };
  }

  /** Which of these originals match their own owner's Locked rules now. */
  private async matchingOwnerRules(tx: Kysely<DB>, ids: string[]): Promise<Set<string>> {
    const { rows } = await sql<{ id: string }>`
      SELECT asset.id FROM asset
      WHERE asset.id = ANY(${ids}::uuid[]) AND ${matchesOwnerRules(sql.ref('asset.id'), sql.ref('asset.ownerId'))}
    `.execute(tx);
    return new Set(rows.map((row) => row.id));
  }

  /**
   * Create jobs of these owners that name this asset as an original or a result. Read through the
   * `(ownerId, createdAt)` index: only these owners' jobs are looked at, never every job's JSON.
   */
  async getForAsset(assetId: string, ownerIds: string[]): Promise<CloudCreateOperationRow[]> {
    // ponytail: per-owner scan of Create jobs; a jsonb index on the items (a migration) if one owner has thousands
    const { rows } = await sql<CloudCreateOperationRow>`
      SELECT id, "ownerId", status, progress, snapshot, result, "createdAt", error, "errorCode"
      FROM media_operation
      WHERE "ownerId" = ANY(${[...new Set(ownerIds)]}::uuid[])
        AND kind = ${MediaOperationKind.CloudMlJob}
        AND snapshot ? 'create'
        AND (
          snapshot->'create'->'items' @> ${JSON.stringify([{ assetId }])}::text::jsonb
          OR result->'create'->'items' @> ${JSON.stringify([{ resultAssetId: assetId }])}::text::jsonb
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

  /** These assets, with their owner, name, whether they are Locked and whether they are in the trash. */
  async getAssets(
    ids: string[],
  ): Promise<
    Map<string, { id: string; ownerId: string; originalFileName: string; locked: boolean; trashed: boolean }>
  > {
    if (ids.length === 0) {
      return new Map();
    }
    const rows = await this.db
      .selectFrom('asset')
      .select(['id', 'ownerId', 'originalFileName', 'deletedAt'])
      // a lock is an `asset_lock` row, never a stored visibility (FL-34)
      .select(isLocked('asset').as('locked'))
      .where('id', 'in', [...new Set(ids)])
      .execute();
    return new Map(
      rows.map((row) => [
        row.id,
        {
          id: row.id,
          ownerId: row.ownerId,
          originalFileName: row.originalFileName,
          locked: row.locked,
          trashed: row.deletedAt !== null,
        },
      ]),
    );
  }
}
