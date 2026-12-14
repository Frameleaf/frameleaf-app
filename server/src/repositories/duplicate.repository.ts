import { Injectable } from '@nestjs/common';
import { Insertable, Kysely, NotNull, Selectable, ShallowDehydrateObject, Transaction, sql } from 'kysely';
import { jsonArrayFrom } from 'kysely/helpers/postgres';
import { InjectKysely } from 'nestjs-kysely';
import type { AssetDuplicateResult } from 'src/repositories/search.repository.js';
import type { HiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import { columns } from 'src/database.js';
import { Chunked, DummyValue, GenerateSql } from 'src/decorators.js';
import { MapAsset } from 'src/dtos/asset-response.dto.js';
import { AssetStatus, AssetType, QueueName } from 'src/enum.js';
import { queueExecution } from 'src/queue/context.js';
import { publicationDatabase, publicationTransaction } from 'src/queue/transaction.js';
import { DB } from 'src/schema/index.js';
import { AssetExifTable } from 'src/schema/tables/asset-exif.table.js';
import { AssetVideoFingerprintTable } from 'src/schema/tables/asset-video-fingerprint.table.js';
import { anyUuid, asUuid, withDefaultVisibility, withHiddenContentFilter } from 'src/utils/database.js';
import { recordICloudSuccessor } from 'src/utils/icloud-successor.js';
import { isDefaultVisible, isLocked } from 'src/utils/locked.js';
import { mimeTypes } from 'src/utils/mime-types.js';

// Maximum number of candidate duplicates to return from vector search
const DUPLICATE_SEARCH_LIMIT = 64;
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

/**
 * FL-1601: serializes every read-then-rewrite of one owner's look-alike groups (detection, resolution,
 * decisions and their undo). Order: queue fences → job row → this lock → per-asset locks → rows.
 */
export const lockDuplicateOwner = (tx: Transaction<DB>, ownerId: string) =>
  sql`select pg_advisory_xact_lock(-1601, hashtext(${ownerId})::int)`.execute(tx);
@Injectable()
export class DuplicateRepository {
  constructor(
    @InjectKysely()
    private db: Kysely<DB>,
  ) {
    this.db = publicationDatabase(db);
  }
  /** FL-1958, see `recordICloudSuccessor`. */
  recordICloudSuccessor(ownerId: string, keptId: string, trashedIds: string[], trashedAt: Date) {
    return recordICloudSuccessor(this.db, ownerId, keptId, trashedIds, trashedAt);
  }

  /** One atomic decision; concurrent membership changes abort rather than partially dispose. */
  async withResolutionLock<T>(duplicateId: string, callback: (tx: Transaction<DB>) => Promise<T>): Promise<T> {
    return this.db
      .transaction()
      .setIsolationLevel('serializable')
      .execute(async (tx) => {
        await sql`SET LOCAL lock_timeout = '5s'`.execute(tx);
        const context = queueExecution.getStore();
        context?.signal.throwIfAborted();
        const queues = [...new Set([QueueName.BackgroundTask, ...(context ? [context.claim.queue] : [])])].toSorted();
        // Queue fences precede domain locks, as they do during normal worker publication.
        await sql`select name from job_queue where name = any(${queues}::text[]) order by name for no key update`.execute(
          tx,
        );
        if (context) {
          const { rows } =
            await sql`select id from job where id = ${context.claim.id}::uuid and token = ${context.claim.token}::uuid and state = 'active' and "leaseExpiresAt" > clock_timestamp() and "cancelRequestedAt" is null for update`.execute(
              tx,
            );
          if (rows.length === 0) throw new Error('Duplicate decision lost its claim');
        }
        // a group never spans owners: detection, identical files and decisions all stay within one
        const owner = await tx
          .selectFrom('asset')
          .select('ownerId')
          .where('duplicateId', '=', asUuid(duplicateId))
          .limit(1)
          .executeTakeFirst();
        if (owner) await lockDuplicateOwner(tx, owner.ownerId);
        const members = await tx
          .selectFrom('asset')
          .select(['id', 'livePhotoVideoId'])
          .where('duplicateId', '=', asUuid(duplicateId))
          .execute();
        if (members.length > 512) throw new Error('Duplicate group exceeds atomic resolution limit');
        const ids = [
          ...new Set(members.flatMap(({ id, livePhotoVideoId }) => (livePhotoVideoId ? [id, livePhotoVideoId] : [id]))),
        ].toSorted();
        if (ids.length > 0) {
          const memberIds = members.map(({ id }) => id).toSorted((a, b) => a.localeCompare(b));
          await sql`
            SELECT pg_advisory_xact_lock(-1, hashtext(id::text)::int) IS NULL
            FROM unnest(${ids}::uuid[]) AS u(id)
            UNION ALL
            SELECT pg_advisory_xact_lock(hashtextextended('asset_develop_revision:' || id::text, 0)) IS NULL
            FROM unnest(${memberIds}::uuid[]) AS u(id)
          `.execute(tx);
          await tx.selectFrom('asset').select('id').where('id', '=', anyUuid(ids)).orderBy('id').forUpdate().execute();
        }
        return publicationTransaction.run(tx, () => callback(tx));
      });
  }

  /** A reference may move only when every disposable motion proves the same owned pair. */
  async findMotionTransfer(ownerId: string, keeperId: string, trashIds: string[]): Promise<string | undefined> {
    if (trashIds.length === 0) return;
    const transfers = await this.findMotionTransfers(ownerId, [{ keeperId, trashIds }]);
    return transfers.get(keeperId);
  }

  /** Batched variant of {@link findMotionTransfer} across a page of duplicate groups. */
  async findMotionTransfers(
    ownerId: string,
    candidates: Array<{ keeperId: string; trashIds: string[] }>,
  ): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    const nonEmpty = candidates.filter(({ trashIds }) => trashIds.length > 0);
    if (nonEmpty.length === 0) return result;

    const keeperIds = [...new Set(nonEmpty.map(({ keeperId }) => keeperId))];
    const keepers = await this.db
      .selectFrom('asset')
      .select(['id', 'originalFileName', 'livePhotoVideoId'])
      .where('id', '=', anyUuid(keeperIds))
      .where('ownerId', '=', ownerId)
      .execute();
    const eligibleKeepers = new Set(
      keepers
        .filter((keeper) => !keeper.livePhotoVideoId && mimeTypes.isHeic(keeper.originalFileName))
        .map(({ id }) => id),
    );
    const withEligibleKeeper = nonEmpty.filter(({ keeperId }) => eligibleKeepers.has(keeperId));
    if (withEligibleKeeper.length === 0) return result;

    const allTrashIds = [...new Set(withEligibleKeeper.flatMap(({ trashIds }) => trashIds))];
    const sources = await this.db
      .selectFrom('asset')
      .select(['id', 'livePhotoVideoId'])
      .where('id', '=', anyUuid(allTrashIds))
      .where('livePhotoVideoId', 'is not', null)
      .execute();
    const motionBySourceId = new Map(sources.map(({ id, livePhotoVideoId }) => [id, livePhotoVideoId!]));

    const expectedCounts = new Map<string, number>();
    const pairKeeperIds: string[] = [];
    const pairSourceIds: string[] = [];
    for (const { keeperId, trashIds } of withEligibleKeeper) {
      const groupSources = [...new Set(trashIds)].filter((id) => motionBySourceId.has(id));
      if (groupSources.length === 0) continue;
      if (new Set(groupSources.map((id) => motionBySourceId.get(id))).size !== 1) continue;
      expectedCounts.set(keeperId, groupSources.length);
      for (const sourceId of groupSources) {
        pairKeeperIds.push(keeperId);
        pairSourceIds.push(sourceId);
      }
    }
    if (pairKeeperIds.length === 0) return result;

    const { rows } = await sql<{ keeperId: string; sourceId: string; motionId: string }>`
      select keeper.id as "keeperId", source.id as "sourceId", video.id as "motionId"
      from unnest(${pairKeeperIds}::uuid[], ${pairSourceIds}::uuid[]) as pairs(keeper_id, source_id)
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

    const matchedByKeeper = new Map<string, { count: number; motionId: string }>();
    for (const row of rows) {
      const entry = matchedByKeeper.get(row.keeperId);
      if (entry) {
        entry.count++;
      } else {
        matchedByKeeper.set(row.keeperId, { count: 1, motionId: row.motionId });
      }
    }
    for (const [keeperId, expected] of expectedCounts) {
      const matched = matchedByKeeper.get(keeperId);
      if (matched && matched.count === expected) {
        result.set(keeperId, matched.motionId);
      }
    }
    return result;
  }
  /**
   * FL-1660: the copies whose original cannot be relied on: offline, or with an open missing or corrupt
   * health finding (the `damaged` predicate of `MediaRecoveryRepository.candidates`).
   */
  async getDamagedIds(assetIds: string[]): Promise<Set<string>> {
    if (assetIds.length === 0) return new Set();
    const { rows } = await sql<{ id: string }>`
      select a.id from asset a where a.id = any(${assetIds}::uuid[]) and (a."isOffline" or exists (
        select 1 from asset_health h where h."assetId" = a.id and h.category in ('missing', 'corrupt')
          and h."resolvedAt" is null and h.status not in ('resolved', 'relinked', 'trashed')))
    `.execute(this.db);
    return new Set(rows.map(({ id }) => id));
  }
  /**
   * FL-2090: what each photo's file holds, as one comparable value: the SHA-256 and size the identical-files
   * check read from disk. Photos of one owner never share `asset.checksum` (it is unique, so an identical
   * twin keeps its SHA-1). A photo not read yet, or whose own checksum has changed since, is left out.
   */
  async getFileContents(assetIds: string[]): Promise<Map<string, string>> {
    if (assetIds.length === 0) return new Map();
    const { rows } = await sql<{ id: string; content: string }>`
      select a.id, encode(c.sha256, 'hex') || ':' || c."sizeInBytes" as content
      from asset a join asset_checksum c on c."assetId" = a.id
      where a.id = any(${assetIds}::uuid[]) and a.checksum in (c.sha1, c.sha256)
    `.execute(this.db);
    return new Map(rows.map(({ id, content }) => [id, content]));
  }
  /** Read-only owner projection using the same eligibility predicates as getAll. */
  @GenerateSql({ params: [DummyValue.UUID, { excludeNsfw: true }] })
  getSyncGroups(userId: string, options: DuplicatePrivacyOptions = {}, groupId?: string | string[]) {
    return (
      this.db
        .selectFrom('asset')
        .innerJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
        .$call((qb) => withDefaultVisibility(qb, options.revealLockedOwnerId))
        .where('asset.ownerId', '=', asUuid(userId))
        .where('asset.duplicateId', 'is not', null)
        .$narrowType<{
          duplicateId: NotNull;
        }>()
        .$if(!!groupId, (qb) =>
          qb.where('asset.duplicateId', '=', Array.isArray(groupId) ? anyUuid(groupId) : asUuid(groupId!)),
        )
        .where('asset.deletedAt', 'is', null)
        .where('asset.stackId', 'is', null)
        .$call((qb) => withHiddenContentFilter(qb, options))
        .select('asset.duplicateId as groupId')
        .$narrowType<{
          groupId: NotNull;
        }>()
        .select(sql<string[]>`array_agg(asset.id order by asset.id)`.as('assetIds'))
        .groupBy('asset.duplicateId')
        .having((eb) => eb.fn.count('asset.id'), '>', 1)
        // Keep ordering in PostgreSQL: JS Date would discard sub-millisecond precision.
        .orderBy(sql`max(asset."localDateTime")`, 'desc')
        .orderBy('asset.duplicateId', 'desc')
        .execute()
    );
  }
  /**
   * The owner's photos the review reads its groups from: not deleted, not in a stack, with metadata, on
   * the timeline or in the archive (FL-195: the owner's revealed locks too) and not hidden from the session.
   */
  private reviewAssets(userId: string, options: DuplicatePrivacyOptions) {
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

  /**
   * FL-1907: every group the review lists (two or more photos the session sees), with those photos' ids
   * in id order: what the lane counts and totals are kept against, without building a photo.
   */
  @GenerateSql({ params: [DummyValue.UUID, { excludeNsfw: true }] })
  getReviewGroupMembers(userId: string, options: DuplicatePrivacyOptions = {}) {
    return this.reviewAssets(userId, options)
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
    /**
     * FL-1795: at most `take` groups, in group id order, starting after the group `after`; or (FL-1907)
     * only the groups `ids`.
     */
    page?: { take: number; after?: string } | { ids: string[] },
  ) {
    // FL-1907: a page's groups are picked by id first, so only they are built
    const picked =
      page && 'take' in page
        ? this.reviewAssets(userId, options)
            .select('asset.duplicateId')
            .$if(!!page.after, (qb) => qb.where('asset.duplicateId', '>', asUuid(page.after!)))
            .groupBy('asset.duplicateId')
            // a group of one is left out before the cut, so only the last page is ever short
            .having((eb) => eb.fn.countAll(), '>', 1)
            .orderBy('asset.duplicateId')
            .limit(page.take)
        : undefined;
    const ids = page && 'ids' in page ? page.ids : undefined;
    return (
      this.db
        .with('duplicates', (qb) =>
          qb
            .selectFrom('asset')
            // FL-195: the owner's own revealed locks group like any other item in an unlocked session
            .$call((qb) => withDefaultVisibility(qb, options.revealLockedOwnerId))
            // Use innerJoinLateral to build a composite object per asset that includes
            // exifInfo and tags. This "asset2" object is then aggregated via jsonAgg.
            // Tags must be included here (not via separate joins) so they appear in the
            // final MapAsset[] output - needed for tag synchronization during resolution.
            .innerJoinLateral(
              (qb) =>
                qb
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
            .$narrowType<{
              duplicateId: NotNull;
            }>()
            .where('asset.deletedAt', 'is', null)
            .where('asset.stackId', 'is', null)
            .$call((qb) => withHiddenContentFilter(qb, options))
            .$if(!!picked, (qb) => qb.where('asset.duplicateId', 'in', picked!))
            .$if(!!ids, (qb) => qb.where('asset.duplicateId', '=', anyUuid(ids!)))
            .groupBy('asset.duplicateId'),
        )
        .selectFrom('duplicates')
        .selectAll()
        // Filter out singleton groups (only 1 asset) directly in the query
        .where((eb) => eb(eb.fn('json_array_length', ['assets']), '>', 1))
        .$if(!!page, (qb) => qb.orderBy('duplicates.duplicateId'))
        .execute()
    );
  }
  @GenerateSql({ params: [DummyValue.UUID] })
  async cleanupSingletonGroups(userId: string): Promise<void> {
    // Remove duplicateId from assets that are the only member of their duplicate group
    await this.db
      .with('singletons', (qb) =>
        qb
          .selectFrom('asset')
          .select('duplicateId')
          .where('ownerId', '=', asUuid(userId))
          .where('duplicateId', 'is not', null)
          .$narrowType<{
            duplicateId: NotNull;
          }>()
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
  /** FL-519: groups of two or more of the owner's timeline photos waiting for a decision. */
  @GenerateSql({ params: [DummyValue.UUID] })
  async countGroupsForOwner(ownerId: string): Promise<number> {
    const { count } = await this.db
      .selectFrom((qb) =>
        qb
          .selectFrom('asset')
          .$call((qb) => withDefaultVisibility(qb))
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
  ): Promise<
    | {
        duplicateId: string;
        assets: MapAsset[];
      }
    | undefined
  > {
    const result = await this.db
      .selectFrom('asset')
      .$call((qb) => withDefaultVisibility(qb, options.revealLockedOwnerId))
      // Use innerJoinLateral to build a composite object per asset that includes
      // exifInfo and tags. This "asset2" object is then aggregated via jsonAgg.
      // Tags must be included here (not via separate joins) so they appear in the
      // final MapAsset[] output - needed for tag synchronization during resolution.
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
    if (!result || !result.duplicateId) {
      return;
    }
    return { duplicateId: result.duplicateId, assets: result.assets };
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
    return this.db.transaction().execute(async (trx) => {
      await sql`set local hnsw.ef_search = 100`.execute(trx);
      await sql`set local hnsw.iterative_scan = relaxed_order`.execute(trx);
      return await trx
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
            .limit(DUPLICATE_SEARCH_LIMIT),
        )
        .selectFrom('cte')
        .selectAll()
        .where('cte.distance', '<=', maxDistance as number)
        .execute();
    });
  }
  /**
   * FL-520: for a random sample of photos and videos that can be compared, the distance to the nearest
   * other item of the same kind in the same library (`Infinity` when it has none). The look-alike
   * estimate reads how many fall under each "How alike" choice; the time taken is the time estimate.
   */
  sampleNearestDistances(sampleSize: number): Promise<number[]> {
    if (sampleSize <= 0) {
      return Promise.resolve([]);
    }
    return this.db.transaction().execute(async (trx) => {
      await sql`set local hnsw.ef_search = 100`.execute(trx);
      await sql`set local hnsw.iterative_scan = relaxed_order`.execute(trx);
      // Avoid sorting the full smart_search embedding table (multi-GB on large libraries): sample asset IDs first
      // (using TABLESAMPLE SYSTEM when the table is large enough) and fetch embeddings only for the sampled rows.
      const estimate = await sql<{ estimated: number }>`
        select greatest(reltuples, 0)::double precision as estimated
        from pg_class
        where oid = 'public.asset'::regclass
      `.execute(trx);
      const estimatedRows = Number(estimate.rows[0]?.estimated ?? 0);
      let sample: Array<{ id: string; ownerId: string; type: AssetType; embedding: string }> = [];
      if (estimatedRows > sampleSize * 50) {
        const pct = Math.min(100, Math.max(0.1, ((sampleSize * 20) / estimatedRows) * 100));
        const sampled = await sql<{ id: string; ownerId: string; type: AssetType; embedding: string }>`
          with picked as (
            select asset.id, asset."ownerId", asset.type
            from public.asset tablesample system (${sql.raw(pct.toFixed(4))})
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
        `.execute(trx);
        sample = sampled.rows;
      }
      if (sample.length < sampleSize) {
        sample = await trx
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
      const distances: number[] = [];
      for (const item of sample) {
        const nearest = await trx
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
        distances.push(nearest ? Number(nearest.distance) : Infinity);
      }
      return distances;
    });
  }

  /** FL-520: photos and videos that duplicate detection compares, and the look-alike groups it has made. */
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
      ) g`.execute(this.db);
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
    return (
      this.db
        .selectFrom('asset_video_fingerprint')
        // as JSON strings: the driver would read bigint[] as lossy numbers
        .select(['assetId', 'durationMs', sql<Array<string | null>>`to_json("hashes"::text[])`.as('hashes')])
        .where('assetId', '=', anyUuid(assetIds))
        .execute()
    );
  }

  /** FL-651: the other members of the look-alike group an asset is in. */
  async getGroupMateIds(assetId: string): Promise<string[]> {
    const rows = await this.db
      .selectFrom('asset')
      .select('asset.id')
      .where('asset.duplicateId', '=', (eb) =>
        eb.selectFrom('asset as member').select('member.duplicateId').where('member.id', '=', asUuid(assetId)),
      )
      .where('asset.id', '!=', asUuid(assetId))
      .where('asset.deletedAt', 'is', null)
      .execute();
    return rows.map(({ id }) => id);
  }

  async upsertVideoFingerprint(fingerprint: Insertable<AssetVideoFingerprintTable>) {
    await this.db
      .insertInto('asset_video_fingerprint')
      .values(fingerprint)
      .onConflict((oc) =>
        oc.column('assetId').doUpdateSet((eb) => ({
          durationMs: eb.ref('excluded.durationMs'),
          hashes: eb.ref('excluded.hashes'),
        })),
      )
      .execute();
  }

  /**
   * FL-651: the same videos `search` may return, here found by a filmstrip frame within `maxBits` of
   * one of `hashes`, so copies whose first frame differs are still compared.
   * ponytail: scans the owner's fingerprints (~120 hashes each); an index on frame hashes if large
   * video libraries make the duplicate queue slow.
   */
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
            // the closest frame, in bits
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
      .limit(DUPLICATE_SEARCH_LIMIT)
      .execute();
  }
}
