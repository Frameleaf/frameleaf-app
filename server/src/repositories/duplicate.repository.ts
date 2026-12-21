import { Injectable } from '@nestjs/common';
import { Insertable, Kysely, NotNull, Selectable, ShallowDehydrateObject, Transaction, sql } from 'kysely';
import { jsonArrayFrom } from 'kysely/helpers/postgres';
import { InjectKysely } from 'nestjs-kysely';
import type { AssetDuplicateResult } from 'src/repositories/search.repository.js';
import type { HiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import { columns } from 'src/database.js';
import { Chunked, DummyValue, GenerateSql } from 'src/decorators.js';
import { MapAsset } from 'src/dtos/asset-response.dto.js';
import { AssetStatus, AssetType } from 'src/enum.js';
import { queueExecution } from 'src/queue/context.js';
import { publicationDatabase, publicationTransaction } from 'src/queue/transaction.js';
import { DB } from 'src/schema/index.js';
import { AssetExifTable } from 'src/schema/tables/asset-exif.table.js';
import { AssetVideoFingerprintTable } from 'src/schema/tables/asset-video-fingerprint.table.js';
import { anyUuid, asUuid, withDefaultVisibility, withHiddenContentFilter } from 'src/utils/database.js';
import { recordICloudSuccessor } from 'src/utils/icloud-successor.js';
import { isDefaultVisible, isLocked } from 'src/utils/locked.js';
import { mimeTypes } from 'src/utils/mime-types.js';

const MAX_DUPLICATE_CANDIDATES = 64;
const MAX_ATOMIC_GROUP_MEMBERS = 512;

interface DuplicateSearch {
  assetId: string;
  embedding: string;
  maxDistance: number;
  type: AssetType;
  userIds: string[];
}

interface DuplicateMergeOptions {
  targetId: string | null;
  assetIds: string[];
  sourceIds: string[];
}

type DuplicatePrivacyOptions = HiddenContentQueryOptions;

export const lockDuplicateOwner = (tx: Transaction<DB>, ownerId: string) =>
  sql`select pg_advisory_xact_lock(-1601, hashtext(${ownerId})::int)`.execute(tx);

@Injectable()
export class DuplicateRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {
    this.db = publicationDatabase(db);
  }

  recordICloudSuccessor(ownerId: string, keptId: string, trashedIds: string[], trashedAt: Date) {
    return recordICloudSuccessor(this.db, ownerId, keptId, trashedIds, trashedAt);
  }

  async withResolutionLock<T>(duplicateId: string, callback: (tx: Transaction<DB>) => Promise<T>): Promise<T> {
    return this.db
      .transaction()
      .setIsolationLevel('serializable')
      .execute(async (tx) => {
        await sql`SET LOCAL lock_timeout = '5s'`.execute(tx);

        const execution = queueExecution.getStore();
        execution?.signal.throwIfAborted();

        if (execution) {
          const claimCheck = await sql`
            select id from job
            where id = ${execution.claim.id}::uuid
              and token = ${execution.claim.token}::uuid
              and state = 'active'
              and "leaseExpiresAt" > clock_timestamp()
              and "cancelRequestedAt" is null
            for update
          `.execute(tx);
          if (claimCheck.rows.length === 0) {
            throw new Error('Duplicate decision lost its claim');
          }
        }

        const ownerRow = await tx
          .selectFrom('asset')
          .select('ownerId')
          .where('duplicateId', '=', asUuid(duplicateId))
          .limit(1)
          .executeTakeFirst();

        if (ownerRow) {
          await lockDuplicateOwner(tx, ownerRow.ownerId);
        }

        const members = await tx
          .selectFrom('asset')
          .select(['id', 'livePhotoVideoId'])
          .where('duplicateId', '=', asUuid(duplicateId))
          .execute();

        if (members.length > MAX_ATOMIC_GROUP_MEMBERS) {
          throw new Error('Duplicate group exceeds atomic resolution limit');
        }

        const lockedAssetIds = [
          ...new Set(members.flatMap(({ id, livePhotoVideoId }) => (livePhotoVideoId ? [id, livePhotoVideoId] : [id]))),
        ].toSorted();

        if (lockedAssetIds.length > 0) {
          const sortedMemberIds = members.map(({ id }) => id).toSorted((a, b) => a.localeCompare(b));
          await sql`
            SELECT pg_advisory_xact_lock(-1, hashtext(id::text)::int) IS NULL
            FROM unnest(${lockedAssetIds}::uuid[]) AS u(id)
            UNION ALL
            SELECT pg_advisory_xact_lock(hashtextextended('asset_develop_revision:' || id::text, 0)) IS NULL
            FROM unnest(${sortedMemberIds}::uuid[]) AS u(id)
          `.execute(tx);

          await tx
            .selectFrom('asset')
            .select('id')
            .where('id', '=', anyUuid(lockedAssetIds))
            .orderBy('id')
            .forUpdate()
            .execute();
        }

        return publicationTransaction.run(tx, () => callback(tx));
      });
  }

  async findMotionTransfer(ownerId: string, keeperId: string, trashIds: string[]): Promise<string | undefined> {
    if (trashIds.length === 0) {
      return undefined;
    }
    const transfers = await this.findMotionTransfers(ownerId, [{ keeperId, trashIds }]);
    return transfers.get(keeperId);
  }

  async findMotionTransfers(
    ownerId: string,
    candidates: Array<{ keeperId: string; trashIds: string[] }>,
  ): Promise<Map<string, string>> {
    const resolved = new Map<string, string>();
    const activeCandidates = candidates.filter(({ trashIds }) => trashIds.length > 0);
    if (activeCandidates.length === 0) {
      return resolved;
    }

    const uniqueKeeperIds = [...new Set(activeCandidates.map(({ keeperId }) => keeperId))];
    const keeperRows = await this.db
      .selectFrom('asset')
      .select(['id', 'originalFileName', 'livePhotoVideoId'])
      .where('id', '=', anyUuid(uniqueKeeperIds))
      .where('ownerId', '=', ownerId)
      .execute();

    const eligibleKeepers = new Set(
      keeperRows.filter((row) => !row.livePhotoVideoId && mimeTypes.isHeic(row.originalFileName)).map(({ id }) => id),
    );
    const filteredCandidates = activeCandidates.filter(({ keeperId }) => eligibleKeepers.has(keeperId));
    if (filteredCandidates.length === 0) {
      return resolved;
    }

    const allDisposableIds = [...new Set(filteredCandidates.flatMap(({ trashIds }) => trashIds))];
    const motionSources = await this.db
      .selectFrom('asset')
      .select(['id', 'livePhotoVideoId'])
      .where('id', '=', anyUuid(allDisposableIds))
      .where('livePhotoVideoId', 'is not', null)
      .execute();
    const motionBySource = new Map(motionSources.map(({ id, livePhotoVideoId }) => [id, livePhotoVideoId!]));

    const expectedPerKeeper = new Map<string, number>();
    const keeperColumn: string[] = [];
    const sourceColumn: string[] = [];

    for (const { keeperId, trashIds } of filteredCandidates) {
      const matchingSources = [...new Set(trashIds)].filter((id) => motionBySource.has(id));
      if (matchingSources.length === 0) {
        continue;
      }
      const distinctMotions = new Set(matchingSources.map((id) => motionBySource.get(id)));
      if (distinctMotions.size !== 1) {
        continue;
      }
      expectedPerKeeper.set(keeperId, matchingSources.length);
      for (const sourceId of matchingSources) {
        keeperColumn.push(keeperId);
        sourceColumn.push(sourceId);
      }
    }

    if (keeperColumn.length === 0) {
      return resolved;
    }

    const { rows } = await sql<{ keeperId: string; sourceId: string; motionId: string }>`
      select keeper.id as "keeperId", source.id as "sourceId", video.id as "motionId"
      from unnest(${keeperColumn}::uuid[], ${sourceColumn}::uuid[]) as pairs(keeper_id, source_id)
      join asset source on source.id = pairs.source_id
      join asset keeper on keeper.id = pairs.keeper_id
      join asset video on video.id = source."livePhotoVideoId"
      join asset_exif source_exif on source_exif."assetId" = source.id
      join asset_exif keeper_exif on keeper_exif."assetId" = keeper.id
      join asset_exif video_exif on video_exif."assetId" = video.id
      where source."ownerId" = ${ownerId}::uuid and keeper."ownerId" = source."ownerId" and video."ownerId" = source."ownerId"
        and source."duplicateId" = keeper."duplicateId"
        and source.type = ${AssetType.Image} and keeper.type = ${AssetType.Image} and video.type = ${AssetType.Video}
        and source."deletedAt" is null and keeper."deletedAt" is null and video."deletedAt" is null
        and source.status = ${AssetStatus.Active} and keeper.status = ${AssetStatus.Active} and video.status = ${AssetStatus.Active}
        and keeper."livePhotoVideoId" is null
        and source."libraryId" is not distinct from keeper."libraryId" and video."libraryId" is not distinct from keeper."libraryId"
        and btrim(keeper_exif."livePhotoCID") <> ''
        and source_exif."livePhotoCID" = keeper_exif."livePhotoCID" and video_exif."livePhotoCID" = keeper_exif."livePhotoCID"
        and not ${isLocked('video')}
    `.execute(this.db);

    const matchedCounts = new Map<string, { count: number; motionId: string }>();
    for (const row of rows) {
      const existing = matchedCounts.get(row.keeperId);
      if (existing) {
        existing.count += 1;
      } else {
        matchedCounts.set(row.keeperId, { count: 1, motionId: row.motionId });
      }
    }

    for (const [keeperId, required] of expectedPerKeeper) {
      const matched = matchedCounts.get(keeperId);
      if (matched && matched.count === required) {
        resolved.set(keeperId, matched.motionId);
      }
    }

    return resolved;
  }

  async getDamagedIds(assetIds: string[]): Promise<Set<string>> {
    if (assetIds.length === 0) {
      return new Set();
    }
    const { rows } = await sql<{ id: string }>`
      select a.id from asset a
      where a.id = any(${assetIds}::uuid[])
        and (a."isOffline" or exists (
          select 1 from asset_health h
          where h."assetId" = a.id
            and h.category in ('missing', 'corrupt')
            and h."resolvedAt" is null
            and h.status not in ('resolved', 'relinked', 'trashed')
        ))
    `.execute(this.db);
    return new Set(rows.map(({ id }) => id));
  }

  async getFileContents(assetIds: string[]): Promise<Map<string, string>> {
    if (assetIds.length === 0) {
      return new Map();
    }
    const { rows } = await sql<{ id: string; content: string }>`
      select a.id, encode(c.sha256, 'hex') || ':' || c."sizeInBytes" as content
      from asset a
      join asset_checksum c on c."assetId" = a.id
      where a.id = any(${assetIds}::uuid[]) and a.checksum in (c.sha1, c.sha256)
    `.execute(this.db);
    return new Map(rows.map(({ id, content }) => [id, content]));
  }

  @GenerateSql({ params: [DummyValue.UUID, { excludeNsfw: true }] })
  getSyncGroups(userId: string, options: DuplicatePrivacyOptions = {}, groupId?: string | string[]) {
    return this.db
      .selectFrom('asset')
      .innerJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .$call((qb) => withDefaultVisibility(qb, options.revealLockedOwnerId))
      .where('asset.ownerId', '=', asUuid(userId))
      .where('asset.duplicateId', 'is not', null)
      .$narrowType<{ duplicateId: NotNull }>()
      .$if(Boolean(groupId), (qb) =>
        qb.where('asset.duplicateId', '=', Array.isArray(groupId) ? anyUuid(groupId) : asUuid(groupId!)),
      )
      .where('asset.deletedAt', 'is', null)
      .where('asset.stackId', 'is', null)
      .$call((qb) => withHiddenContentFilter(qb, options))
      .select('asset.duplicateId as groupId')
      .$narrowType<{ groupId: NotNull }>()
      .select(sql<string[]>`array_agg(asset.id order by asset.id)`.as('assetIds'))
      .groupBy('asset.duplicateId')
      .having((eb) => eb.fn.count('asset.id'), '>', 1)
      .orderBy(sql`max(asset."localDateTime")`, 'desc')
      .orderBy('asset.duplicateId', 'desc')
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID, { excludeNsfw: true }] })
  getReviewGroupMembers(userId: string, options: DuplicatePrivacyOptions = {}) {
    return this.selectReviewableAssets(userId, options)
      .select(sql<string>`asset."duplicateId"`.as('duplicateId'))
      .select(sql<string[]>`array_agg(asset.id order by asset.id)`.as('assetIds'))
      .groupBy('asset.duplicateId')
      .having((eb) => eb.fn.countAll(), '>', 1)
      .execute();
  }

  @GenerateSql(
    { params: [DummyValue.UUID, { excludeNsfw: true }] },
    { name: 'page', params: [DummyValue.UUID, { excludeNsfw: true }, { take: 250, after: DummyValue.UUID }] },
    { name: 'ids', params: [DummyValue.UUID, { excludeNsfw: true }, { ids: [DummyValue.UUID] }] },
  )
  getAll(
    userId: string,
    options: DuplicatePrivacyOptions = {},
    page?: { take: number; after?: string } | { ids: string[] },
  ) {
    const pagedGroupQuery =
      page && 'take' in page
        ? this.selectReviewableAssets(userId, options)
            .select('asset.duplicateId')
            .$if(Boolean(page.after), (qb) => qb.where('asset.duplicateId', '>', asUuid(page.after!)))
            .groupBy('asset.duplicateId')
            .having((eb) => eb.fn.countAll(), '>', 1)
            .orderBy('asset.duplicateId')
            .limit(page.take)
        : undefined;

    const explicitIds = page && 'ids' in page ? page.ids : undefined;

    return this.db
      .with('duplicates', (qb) =>
        qb
          .selectFrom('asset')
          .$call((inner) => withDefaultVisibility(inner, options.revealLockedOwnerId))
          .innerJoinLateral(
            (inner) =>
              inner
                .selectFrom('asset_exif')
                .selectAll('asset')
                .select(isLocked('asset').as('isLocked'))
                .select((eb) =>
                  eb.fn
                    .toJson('asset_exif')
                    .$castTo<ShallowDehydrateObject<Selectable<AssetExifTable>>>()
                    .as('exifInfo'),
                )
                .select((eb) =>
                  jsonArrayFrom(
                    eb
                      .selectFrom('tag')
                      .select(columns.tag)
                      .innerJoin('tag_asset', 'tag.id', 'tag_asset.tagId')
                      .whereRef('tag_asset.assetId', '=', 'asset.id'),
                  ).as('tags'),
                )
                .whereRef('asset_exif.assetId', '=', 'asset.id')
                .as('asset2'),
            (join) => join.onTrue(),
          )
          .select('asset.duplicateId')
          .select((eb) =>
            eb.fn.jsonAgg('asset2').orderBy('asset.localDateTime', 'asc').$castTo<MapAsset[]>().as('assets'),
          )
          .where('asset.ownerId', '=', asUuid(userId))
          .where('asset.duplicateId', 'is not', null)
          .$narrowType<{ duplicateId: NotNull }>()
          .where('asset.deletedAt', 'is', null)
          .where('asset.stackId', 'is', null)
          .$call((inner) => withHiddenContentFilter(inner, options))
          .$if(Boolean(pagedGroupQuery), (inner) => inner.where('asset.duplicateId', 'in', pagedGroupQuery!))
          .$if(Boolean(explicitIds), (inner) => inner.where('asset.duplicateId', '=', anyUuid(explicitIds!)))
          .groupBy('asset.duplicateId'),
      )
      .selectFrom('duplicates')
      .selectAll()
      .where((eb) => eb(eb.fn('json_array_length', ['assets']), '>', 1))
      .$if(Boolean(page), (qb) => qb.orderBy('duplicates.duplicateId'))
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async cleanupSingletonGroups(userId: string): Promise<void> {
    await this.db
      .with('singletons', (qb) =>
        qb
          .selectFrom('asset')
          .select('duplicateId')
          .where('ownerId', '=', asUuid(userId))
          .where('duplicateId', 'is not', null)
          .$narrowType<{ duplicateId: NotNull }>()
          .where('deletedAt', 'is', null)
          .where('stackId', 'is', null)
          .groupBy('duplicateId')
          .having((eb) => eb.fn.count('id'), '=', 1),
      )
      .updateTable('asset')
      .set({ duplicateId: null })
      .from('singletons')
      .whereRef('asset.duplicateId', '=', 'singletons.duplicateId')
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async countGroupsForOwner(ownerId: string): Promise<number> {
    const { count } = await this.db
      .selectFrom((qb) =>
        qb
          .selectFrom('asset')
          .$call((inner) => withDefaultVisibility(inner))
          .select('asset.duplicateId')
          .where('asset.ownerId', '=', asUuid(ownerId))
          .where('asset.duplicateId', 'is not', null)
          .where('asset.deletedAt', 'is', null)
          .where('asset.stackId', 'is', null)
          .groupBy('asset.duplicateId')
          .having((eb) => eb.fn.count('asset.id'), '>', 1)
          .as('grouped'),
      )
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .executeTakeFirstOrThrow();

    return Number(count);
  }

  @GenerateSql({ params: [DummyValue.UUID, { excludeNsfw: true }] })
  async get(
    duplicateId: string,
    options: DuplicatePrivacyOptions = {},
  ): Promise<{ duplicateId: string; assets: MapAsset[] } | undefined> {
    const row = await this.db
      .selectFrom('asset')
      .$call((qb) => withDefaultVisibility(qb, options.revealLockedOwnerId))
      .innerJoinLateral(
        (qb) =>
          qb
            .selectFrom('asset_exif')
            .selectAll('asset')
            .select(isLocked('asset').as('isLocked'))
            .select((eb) => eb.fn.toJson('asset_exif').as('exifInfo'))
            .select((eb) =>
              jsonArrayFrom(
                eb
                  .selectFrom('tag')
                  .select(columns.tag)
                  .innerJoin('tag_asset', 'tag.id', 'tag_asset.tagId')
                  .whereRef('tag_asset.assetId', '=', 'asset.id'),
              ).as('tags'),
            )
            .whereRef('asset_exif.assetId', '=', 'asset.id')
            .as('asset2'),
        (join) => join.onTrue(),
      )
      .select('asset.duplicateId')
      .select((eb) => eb.fn.jsonAgg('asset2').orderBy('asset.localDateTime', 'asc').$castTo<MapAsset[]>().as('assets'))
      .where('asset.duplicateId', '=', asUuid(duplicateId))
      .where('asset.deletedAt', 'is', null)
      .where('asset.stackId', 'is', null)
      .$call((qb) => withHiddenContentFilter(qb, options))
      .groupBy('asset.duplicateId')
      .executeTakeFirst();

    if (!row?.duplicateId) {
      return undefined;
    }

    return { duplicateId: row.duplicateId, assets: row.assets };
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID] })
  async delete(userId: string, id: string): Promise<void> {
    await this.db
      .updateTable('asset')
      .set({ duplicateId: null })
      .where('ownerId', '=', userId)
      .where('duplicateId', '=', id)
      .execute();
  }

  @GenerateSql({ params: [DummyValue.UUID, [DummyValue.UUID]] })
  @Chunked({ paramIndex: 1 })
  async deleteAll(userId: string, ids: string[]): Promise<void> {
    if (ids.length === 0) {
      return;
    }
    await this.db
      .updateTable('asset')
      .set({ duplicateId: null })
      .where('ownerId', '=', userId)
      .where('duplicateId', 'in', ids)
      .execute();
  }

  @GenerateSql({
    params: [
      {
        assetId: DummyValue.UUID,
        embedding: DummyValue.VECTOR,
        maxDistance: 0.6,
        type: AssetType.Image,
        userIds: [DummyValue.UUID],
      },
    ],
  })
  search({ assetId, embedding, maxDistance, type, userIds }: DuplicateSearch) {
    return this.db.transaction().execute(async (tx) => {
      await sql`set local hnsw.ef_search = 100`.execute(tx);
      await sql`set local hnsw.iterative_scan = relaxed_order`.execute(tx);

      return tx
        .with('cte', (qb) =>
          qb
            .selectFrom('asset')
            .$call(withDefaultVisibility)
            .select([
              'asset.id as assetId',
              'asset.duplicateId',
              sql<number>`smart_search.embedding <=> ${embedding}`.as('distance'),
            ])
            .innerJoin('smart_search', 'asset.id', 'smart_search.assetId')
            .where('asset.ownerId', '=', anyUuid(userIds))
            .where('asset.deletedAt', 'is', null)
            .where('asset.type', '=', type)
            .where('asset.id', '!=', asUuid(assetId))
            .where('asset.stackId', 'is', null)
            .orderBy('distance')
            .limit(MAX_DUPLICATE_CANDIDATES),
        )
        .selectFrom('cte')
        .selectAll()
        .where('cte.distance', '<=', maxDistance)
        .execute();
    });
  }

  sampleNearestDistances(sampleSize: number): Promise<number[]> {
    if (sampleSize <= 0) {
      return Promise.resolve([]);
    }

    return this.db.transaction().execute(async (tx) => {
      await sql`set local hnsw.ef_search = 100`.execute(tx);
      await sql`set local hnsw.iterative_scan = relaxed_order`.execute(tx);

      const sampledAssets = await this.sampleComparableAssets(tx, sampleSize);
      const nearestDistances: number[] = [];

      for (const item of sampledAssets) {
        const neighbor = await tx
          .selectFrom('asset')
          .$call(withDefaultVisibility)
          .innerJoin('smart_search', 'asset.id', 'smart_search.assetId')
          .select(sql<number>`smart_search.embedding <=> ${item.embedding}`.as('distance'))
          .where('asset.ownerId', '=', item.ownerId)
          .where('asset.id', '!=', item.id)
          .where('asset.type', '=', item.type)
          .where('asset.deletedAt', 'is', null)
          .where('asset.stackId', 'is', null)
          .orderBy('distance')
          .limit(1)
          .executeTakeFirst();

        nearestDistances.push(neighbor ? Number(neighbor.distance) : Infinity);
      }

      return nearestDistances;
    });
  }

  async countComparable(): Promise<{ comparable: number; groups: number; grouped: number }> {
    const { rows } = await sql<{ comparable: number; groups: number; grouped: number }>`
      SELECT
        (SELECT count(*)::int FROM public.asset a JOIN public.smart_search s ON s."assetId" = a.id
          WHERE a."deletedAt" IS NULL AND a."stackId" IS NULL AND a.type IN ('IMAGE', 'VIDEO')) AS comparable,
        count(*)::int AS groups,
        coalesce(sum(g.members), 0)::int AS grouped
      FROM (
        SELECT count(*) AS members FROM public.asset
        WHERE "duplicateId" IS NOT NULL AND "deletedAt" IS NULL
        GROUP BY "duplicateId" HAVING count(*) > 1
      ) g
    `.execute(this.db);

    return rows[0];
  }

  @GenerateSql({
    params: [{ targetId: DummyValue.UUID, sourceIds: [DummyValue.UUID], assetIds: [DummyValue.UUID] }],
  })
  async merge(options: DuplicateMergeOptions): Promise<void> {
    await this.db
      .updateTable('asset')
      .set({ duplicateId: options.targetId })
      .where((eb) =>
        eb.or([eb('duplicateId', '=', anyUuid(options.sourceIds)), eb('id', '=', anyUuid(options.assetIds))]),
      )
      .execute();
  }

  getVideoFingerprints(assetIds: string[]) {
    if (assetIds.length === 0) {
      return Promise.resolve([]);
    }
    return this.db
      .selectFrom('asset_video_fingerprint')
      .select(['assetId', 'durationMs', sql<Array<string | null>>`to_json("hashes"::text[])`.as('hashes')])
      .where('assetId', '=', anyUuid(assetIds))
      .execute();
  }

  async getGroupMateIds(assetId: string): Promise<string[]> {
    const peers = await this.db
      .selectFrom('asset')
      .select('asset.id')
      .where('asset.duplicateId', '=', (eb) =>
        eb.selectFrom('asset as member').select('member.duplicateId').where('member.id', '=', asUuid(assetId)),
      )
      .where('asset.id', '!=', asUuid(assetId))
      .where('asset.deletedAt', 'is', null)
      .execute();

    return peers.map(({ id }) => id);
  }

  async upsertVideoFingerprint(fingerprint: Insertable<AssetVideoFingerprintTable>) {
    await this.db
      .insertInto('asset_video_fingerprint')
      .values(fingerprint)
      .onConflict((conflict) =>
        conflict.column('assetId').doUpdateSet((eb) => ({
          durationMs: eb.ref('excluded.durationMs'),
          hashes: eb.ref('excluded.hashes'),
        })),
      )
      .execute();
  }

  async searchVideoFingerprints(options: {
    assetId: string;
    hashes: string[];
    maxBits: number;
    userIds: string[];
  }): Promise<AssetDuplicateResult[]> {
    if (options.hashes.length === 0) {
      return [];
    }

    return this.db
      .with('cte', (qb) =>
        qb
          .selectFrom('asset')
          .$call(withDefaultVisibility)
          .innerJoin('asset_video_fingerprint as fingerprint', 'fingerprint.assetId', 'asset.id')
          .select([
            'asset.id as assetId',
            'asset.duplicateId',
            sql<number>`(
              select min(bit_count((frame # wanted)::bit(64)))
              from unnest(fingerprint.hashes) frame, unnest(${options.hashes}::bigint[]) wanted
            )`.as('distance'),
          ])
          .where('asset.ownerId', '=', anyUuid(options.userIds))
          .where('asset.deletedAt', 'is', null)
          .where('asset.type', '=', AssetType.Video)
          .where('asset.id', '!=', asUuid(options.assetId))
          .where('asset.stackId', 'is', null),
      )
      .selectFrom('cte')
      .selectAll()
      .where('cte.distance', '<=', options.maxBits)
      .orderBy('cte.distance')
      .limit(MAX_DUPLICATE_CANDIDATES)
      .execute();
  }

  private selectReviewableAssets(userId: string, options: DuplicatePrivacyOptions) {
    return this.db
      .selectFrom('asset')
      .$call((qb) => withDefaultVisibility(qb, options.revealLockedOwnerId))
      .where('asset.ownerId', '=', asUuid(userId))
      .where('asset.duplicateId', 'is not', null)
      .$narrowType<{ duplicateId: NotNull }>()
      .where('asset.deletedAt', 'is', null)
      .where('asset.stackId', 'is', null)
      .where((eb) =>
        eb.exists(
          eb.selectFrom('asset_exif').select('asset_exif.assetId').whereRef('asset_exif.assetId', '=', 'asset.id'),
        ),
      )
      .$call((qb) => withHiddenContentFilter(qb, options));
  }

  private async sampleComparableAssets(
    tx: Transaction<DB>,
    sampleSize: number,
  ): Promise<Array<{ id: string; ownerId: string; type: AssetType; embedding: string }>> {
    const estimateResult = await sql<{ estimated: number }>`
      select greatest(reltuples, 0)::double precision as estimated
      from pg_class
      where oid = 'public.asset'::regclass
    `.execute(tx);

    const estimatedTotal = Number(estimateResult.rows[0]?.estimated ?? 0);
    if (estimatedTotal > sampleSize * 50) {
      const percentage = Math.min(100, Math.max(0.1, ((sampleSize * 20) / estimatedTotal) * 100));
      const { rows } = await sql<{ id: string; ownerId: string; type: AssetType; embedding: string }>`
        with picked as (
          select asset.id, asset."ownerId", asset.type
          from public.asset tablesample system (${sql.raw(percentage.toFixed(4))})
          where ${isDefaultVisible('asset')}
            and asset."deletedAt" is null
            and asset."stackId" is null
            and asset.type in (${AssetType.Image}, ${AssetType.Video})
            and exists (select 1 from public.smart_search s where s."assetId" = asset.id)
          order by random()
          limit ${sampleSize}
        )
        select picked.id, picked."ownerId", picked.type, s.embedding
        from picked
        join public.smart_search s on s."assetId" = picked.id
      `.execute(tx);

      if (rows.length >= sampleSize) {
        return rows;
      }
    }

    return tx
      .with('picked', (qb) =>
        qb
          .selectFrom('asset')
          .$call(withDefaultVisibility)
          .select(['asset.id', 'asset.ownerId', 'asset.type'])
          .where('asset.deletedAt', 'is', null)
          .where('asset.stackId', 'is', null)
          .where('asset.type', 'in', [AssetType.Image, AssetType.Video])
          .where((eb) =>
            eb.exists(
              eb
                .selectFrom('smart_search')
                .select('smart_search.assetId')
                .whereRef('smart_search.assetId', '=', 'asset.id'),
            ),
          )
          .orderBy(sql`random()`)
          .limit(sampleSize),
      )
      .selectFrom('picked')
      .innerJoin('smart_search', 'picked.id', 'smart_search.assetId')
      .select(['picked.id', 'picked.ownerId', 'picked.type', 'smart_search.embedding'])
      .execute();
  }
}
