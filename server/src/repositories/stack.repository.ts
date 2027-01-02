import { BadRequestException, ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import {
  type ExpressionBuilder,
  type Insertable,
  type Kysely,
  type RawBuilder,
  type Transaction,
  type Updateable,
  sql,
} from 'kysely';
import { jsonArrayFrom } from 'kysely/helpers/postgres';
import { InjectKysely } from 'nestjs-kysely';
import { randomUUID } from 'node:crypto';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { HiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import type { LockedVisibilityOptions } from 'src/utils/locked-visibility.js';
import { columns } from 'src/database.js';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { AssetStatus, AssetType, AssetVisibility } from 'src/enum.js';
import { AssetLocalEffectRepository } from 'src/repositories/asset-local-effect.repository.js';
import { currentAuth } from 'src/repositories/icloud-audit.repository.js';
import {
  associatedSeeds,
  requireEditFamilyCoverage,
  withEditFamilyTransaction,
} from 'src/repositories/icloud-edit-transaction.js';
import { DB } from 'src/schema/index.js';
import { StackTable } from 'src/schema/tables/stack.table.js';
import { AUTO_STACK_PAIR_VERSION, AUTO_STACK_VERSION } from 'src/utils/auto-stack.js';
import {
  asUuid,
  getHiddenContentFilter,
  hasHiddenLockedPrimary,
  isMotionOfLockedStill,
  withAlbumVisibility,
  withHiddenContentFilter,
} from 'src/utils/database.js';
import { getHiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import { onStacksJoined } from 'src/utils/locked-stacks.js';
import { isLocked, isNotLocked } from 'src/utils/locked.js';
import { uuidV7Floor } from 'src/utils/video-understanding.js';

/** Eligible burst frame candidate for automatic stacking. */
export type AutoStackCandidate = {
  id: string;
  fileCreatedAt: Date;
  autoStackId: string | null;
  /** Partition key isolating camera, library, visibility, and lock state. */
  partitionKey: string;
  /** Cosine similarity against the immediately preceding frame in the partition, if both have embeddings. */
  prevSimilarity: number | null;
};

/** Scoring signals weighed when choosing the best primary frame in an automatic burst stack. */
export type AutoStackScores = {
  id: string;
  originalFileName: string;
  fileCreatedAt: Date;
  technicalScore: number | null;
  aestheticScore: number | null;
  /** Minimum across visible faces of the lower of eyes-open and eye-sharpness scores. */
  eyeScore: number | null;
};

/** Candidate photo or Apple-named video eligible for automatic RAW+JPEG or suffix pairing. */
export type AutoStackPairCandidate = {
  id: string;
  originalFileName: string;
  originalPath: string;
  fileCreatedAt: Date;
  libraryId: string | null;
  stackId: string | null;
  /** Partition key isolating type, library, visibility, and lock state. */
  partitionKey: string;
};

/** The hours and library folders an automatic-stacks run looks in; left out, it looks at every photo. */
export type AutoStackScope = { hours: Date[]; folders: string[] };

/** Existing automatic pair stack whose primary photo remains eligible for automatic selection. */
export type AutoStackPairStack = {
  id: string;
  primaryAssetId: string;
  assets: Array<{ id: string; originalFileName: string; fileCreatedAt: Date }>;
};

export interface StackSearch extends HiddenContentQueryOptions, LockedVisibilityOptions {
  ownerId: string;
  primaryAssetId?: string;
}

type StackPrivacyOptions = HiddenContentQueryOptions & LockedVisibilityOptions;

const APPLE_VIDEO_NAME_REGEX = String.raw`^(img_e?\d+|fullsizerender([\s_-]*\d+)?)\.[^.]+$`;

const isJoinableAutomaticStack = (assetStackId: RawBuilder<unknown>, requiredPairPrimary?: RawBuilder<unknown>) =>
  sql`EXISTS (SELECT 1 FROM stack st WHERE st.id = ${assetStackId} AND st."isAutomatic" AND ${
    requiredPairPrimary
      ? sql`st."autoVersion" = ${AUTO_STACK_PAIR_VERSION} AND st."primaryAssetId" = ${requiredPairPrimary}`
      : sql`st."autoVersion" IS NOT NULL`
  })`;

const PAIR_CANDIDATE_SELECT = sql`a.id, a."originalFileName", a."originalPath", a."fileCreatedAt", a."libraryId", a."stackId",
  concat_ws(':', a.type, a."libraryId", a.visibility, ${isLocked('a')}) AS "partitionKey"`;

const PAIR_CANDIDATE_PREDICATE = sql`(a.type = ${AssetType.Image}
    OR (a.type = ${AssetType.Video} AND a."originalFileName" ~* ${APPLE_VIDEO_NAME_REGEX}))
  AND a.status = ${AssetStatus.Active}
  AND a."deletedAt" IS NULL
  AND (a."stackId" IS NULL OR ${isJoinableAutomaticStack(sql`a."stackId"`)})
  AND a.visibility <> ${AssetVisibility.Hidden}
  AND NOT EXISTS (SELECT 1 FROM auto_stack_exclusion x WHERE x."assetId" = a.id)
  AND NOT EXISTS (SELECT 1 FROM asset_origin o WHERE o."assetId" = a.id)
  AND NOT EXISTS (SELECT 1 FROM icloud_resource r WHERE r."assetId" = a.id)`;

/**
 * The owner's photos taken in one of the scope's hours. Found first, by the index on owner and capture time, and given
 * to the rest of the query as one list: joined in, Postgres misjudges how many there are and takes far longer.
 */
const scopePhotoIds = (ownerId: string, { hours }: AutoStackScope) => sql`ARRAY(
  SELECT taken.id FROM unnest(${hours.map((hour) => hour.toISOString())}::text[]::timestamptz[]) AS scope(hour)
  JOIN asset taken ON taken."ownerId" = ${ownerId}::uuid
    AND taken."fileCreatedAt" >= scope.hour AND taken."fileCreatedAt" < scope.hour + interval '1 hour')`;

const recordAutoStackExclusions = (tx: Transaction<DB>, stackIds: string[], assetIds?: string[]) =>
  sql`
    INSERT INTO auto_stack_exclusion ("assetId")
    SELECT id FROM asset
    WHERE "stackId" = ANY(${stackIds}::uuid[]) ${assetIds ? sql`AND id = ANY(${assetIds}::uuid[])` : sql``}
    ON CONFLICT ("assetId") DO NOTHING
  `.execute(tx);

const selectStackAssets = (
  eb: ExpressionBuilder<DB, 'stack'>,
  includeTags = false,
  options: StackPrivacyOptions = {},
) =>
  jsonArrayFrom(
    eb
      .selectFrom('asset')
      .selectAll('asset')
      .select(isLocked('asset').as('isLocked'))
      .innerJoinLateral(
        (exifEb) =>
          exifEb
            .selectFrom('asset_exif')
            .select(columns.exif)
            .whereRef('asset_exif.assetId', '=', 'asset.id')
            .as('exifInfo'),
        (join) => join.onTrue(),
      )
      .$if(includeTags, (qb) =>
        qb.select((tagEb) =>
          jsonArrayFrom(
            tagEb
              .selectFrom('tag')
              .select(columns.tag)
              .innerJoin('tag_asset', 'tag.id', 'tag_asset.tagId')
              .whereRef('tag_asset.assetId', '=', 'asset.id'),
          ).as('tags'),
        ),
      )
      .select((jsonEb) => jsonEb.fn.toJson('exifInfo').as('exifInfo'))
      .where('asset.deletedAt', 'is', null)
      .whereRef('asset.stackId', '=', 'stack.id')
      .$call((qb) => withAlbumVisibility(qb, options.lockedOwnerId))
      .$call((qb) => withHiddenContentFilter(qb, options))
      .orderBy('asset.fileCreatedAt', 'asc'),
  ).as('assets');

@Injectable()
export class StackRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  async enqueueLocalEffects() {
    return new AssetLocalEffectRepository(this.db).enqueuePending();
  }

  @GenerateSql({ params: [{ ownerId: DummyValue.UUID, excludeNsfw: true }] })
  search(query: StackSearch) {
    return this.db
      .selectFrom('stack')
      .selectAll('stack')
      .select((eb) => selectStackAssets(eb, false, query))
      .where('stack.ownerId', '=', query.ownerId)
      .where((eb) => eb.not(hasHiddenLockedPrimary(eb, query.lockedOwnerId)))
      .$if(Boolean(query.primaryAssetId), (qb) => qb.where('stack.primaryAssetId', '=', query.primaryAssetId!))
      .$if(Boolean(getHiddenContentFilter(query)), (qb) =>
        qb
          .innerJoin('asset as primaryAsset', 'primaryAsset.id', 'stack.primaryAssetId')
          .where('primaryAsset.deletedAt', 'is', null)
          .$call((innerQb) => withHiddenContentFilter(innerQb, query, 'primaryAsset')),
      )
      .execute();
  }

  async create(
    entity: Omit<Insertable<StackTable>, 'primaryAssetId'>,
    assetIds: string[],
    auth?: AuthDto,
    capture?: (sequenced: boolean) => void,
  ) {
    let newlyLockedIds: string[] = [];

    return this.authorityWrite(
      entity.ownerId,
      assetIds,
      [],
      async (tx) => {
        const overlappingStacks = await tx
          .selectFrom('stack')
          .where('stack.ownerId', '=', entity.ownerId)
          .where((eb) =>
            eb.or([
              eb('stack.primaryAssetId', 'in', assetIds),
              eb(
                'stack.id',
                'in',
                eb
                  .selectFrom('asset')
                  .select('asset.stackId')
                  .where('asset.id', 'in', assetIds)
                  .where('asset.stackId', 'is not', null),
              ),
            ]),
          )
          .select('stack.id')
          .select((eb) =>
            jsonArrayFrom(
              eb
                .selectFrom('asset')
                .select('asset.id')
                .whereRef('asset.stackId', '=', 'stack.id')
                .where('asset.deletedAt', 'is', null),
            ).as('assets'),
          )
          .execute();

        const mergedAssetIds = new Set<string>(assetIds);
        for (const existingStack of overlappingStacks) {
          for (const member of existingStack.assets ?? []) {
            mergedAssetIds.add(member.id);
          }
        }

        if (overlappingStacks.length > 0) {
          await tx
            .deleteFrom('stack')
            .where(
              'id',
              'in',
              overlappingStacks.map(({ id }) => id),
            )
            .execute();
        }

        const inserted = await tx
          .insertInto('stack')
          .values({ ...entity, primaryAssetId: assetIds[0] })
          .returning('id')
          .executeTakeFirstOrThrow();

        await tx
          .updateTable('asset')
          .set({ stackId: inserted.id, updatedAt: new Date() })
          .where('id', 'in', [...mergedAssetIds])
          .execute();

        const lockedAssetIds = await onStacksJoined(tx, [inserted.id]);
        newlyLockedIds = lockedAssetIds;

        const createdStack = await tx
          .selectFrom('stack')
          .selectAll('stack')
          .select(selectStackAssets)
          .where('id', '=', inserted.id)
          .executeTakeFirstOrThrow();

        return { ...createdStack, lockedAssetIds };
      },
      auth,
      capture,
      () => newlyLockedIds,
    );
  }

  @GenerateSql({ params: [DummyValue.UUID] })
  async delete(id: string, auth?: AuthDto, capture?: (sequenced: boolean) => void): Promise<void> {
    await this.deleteAll([id], auth, capture);
  }

  /** Deletes stacks in one authorized write, recording auto-stack exclusions unless `remember` is false. */
  async deleteAll(
    ids: string[],
    auth?: AuthDto,
    capture?: (sequenced: boolean) => void,
    remember = true,
  ): Promise<void> {
    if (ids.length === 0) {
      return;
    }

    const foundStacks = await this.db.selectFrom('stack').select(['id', 'ownerId']).where('id', 'in', ids).execute();
    if (foundStacks.length === 0) {
      capture?.(false);
      return;
    }

    const distinctOwners = [...new Set(foundStacks.map(({ ownerId }) => ownerId))];
    if (distinctOwners.length !== 1) {
      throw new ConflictException('edit_manual_stack_conflict');
    }

    await this.authorityWrite(
      distinctOwners[0],
      [],
      foundStacks.map(({ id }) => id).sort(),
      async (tx) => {
        if (remember) {
          await recordAutoStackExclusions(tx, ids);
        }
        await tx.deleteFrom('stack').where('id', 'in', ids).execute();
      },
      auth,
      capture,
    );
  }

  async unstackSelection(
    auth: AuthDto,
    stackIds: string[],
    assetIds: string[],
    elevated: boolean,
    capture?: (sequenced: boolean) => void,
  ) {
    const ownedStacks =
      stackIds.length > 0
        ? await this.db
            .selectFrom('stack')
            .select('id')
            .where('id', 'in', stackIds)
            .where('ownerId', '=', auth.user.id)
            .execute()
        : [];

    const targetStackIds = ownedStacks.map(({ id }) => id).sort();
    if (targetStackIds.length === 0) {
      return { deletedStackIds: [], unstackedAssetIds: [], lockedAssetIds: [] };
    }

    return this.authorityWrite(
      auth.user.id,
      [],
      targetStackIds,
      async (tx) => {
        const members = await tx
          .selectFrom('asset')
          .select(['id', 'stackId'])
          .select(isLocked().as('isLocked'))
          .where('stackId', 'in', targetStackIds)
          .execute();

        const selectedSet = new Set(assetIds);
        const requestedStackIds = new Set(members.filter((row) => selectedSet.has(row.id)).map((row) => row.stackId!));
        const blockedStackIds = new Set(
          elevated ? [] : members.filter((row) => row.isLocked).map((row) => row.stackId!),
        );
        const deletedStackIds = [...requestedStackIds].filter((id) => !blockedStackIds.has(id));

        if (deletedStackIds.length > 0) {
          await recordAutoStackExclusions(tx, deletedStackIds);
          await tx.deleteFrom('stack').where('id', 'in', deletedStackIds).execute();
        }

        return {
          deletedStackIds,
          unstackedAssetIds: members
            .filter((row) => selectedSet.has(row.id) && !blockedStackIds.has(row.stackId!))
            .map(({ id }) => id),
          lockedAssetIds: members
            .filter((row) => selectedSet.has(row.id) && blockedStackIds.has(row.stackId!))
            .map(({ id }) => id),
        };
      },
      auth,
      capture,
    );
  }

  async update(
    id: string,
    entity: Updateable<StackTable>,
    options: StackPrivacyOptions = {},
    auth?: AuthDto,
    capture?: (sequenced: boolean) => void,
  ) {
    const existing = await this.db
      .selectFrom('stack')
      .select('ownerId')
      .where('id', '=', asUuid(id))
      .executeTakeFirstOrThrow();

    return this.authorityWrite(
      existing.ownerId,
      // named, so a cover being permanently deleted is refused rather than left out
      entity.primaryAssetId ? [entity.primaryAssetId] : [],
      [id],
      async (tx) => {
        if (entity.primaryAssetId) {
          const member = await tx
            .selectFrom('asset')
            .select('id')
            .where('id', '=', entity.primaryAssetId)
            .where('stackId', '=', id)
            .executeTakeFirst();
          if (!member) {
            throw new BadRequestException('Primary asset must be in the stack');
          }
        }

        return tx
          .updateTable('stack')
          .set(entity)
          .where('id', '=', asUuid(id))
          .returningAll('stack')
          .returning((eb) => selectStackAssets(eb, true, options))
          .executeTakeFirstOrThrow();
      },
      auth,
      capture,
    );
  }

  async removeMember(stackId: string, assetId: string, auth: AuthDto, capture?: (sequenced: boolean) => void) {
    return this.authorityWrite(
      auth.user.id,
      [assetId],
      [stackId],
      async (tx) => {
        const stack = await tx
          .selectFrom('stack')
          .select('primaryAssetId')
          .where('id', '=', stackId)
          .executeTakeFirstOrThrow();
        const asset = await tx
          .selectFrom('asset')
          .select('stackId')
          .where('id', '=', assetId)
          .executeTakeFirstOrThrow();

        if (asset.stackId !== stackId || stack.primaryAssetId === assetId) {
          throw new BadRequestException('Asset cannot be removed from stack');
        }

        await recordAutoStackExclusions(tx, [stackId], [assetId]);
        await tx.updateTable('stack').set({ autoVersion: null }).where('id', '=', stackId).execute();
        await tx.updateTable('asset').set({ stackId: null }).where('id', '=', assetId).execute();
      },
      auth,
      capture,
    );
  }

  @GenerateSql({ params: [DummyValue.UUID, { excludeNsfw: true }] })
  getById(id: string, options: StackPrivacyOptions = {}) {
    return this.db
      .selectFrom('stack')
      .selectAll()
      .select((eb) => selectStackAssets(eb, true, options))
      .where('id', '=', asUuid(id))
      .where((eb) => eb.not(hasHiddenLockedPrimary(eb, options.lockedOwnerId)))
      .$if(Boolean(getHiddenContentFilter(options)), (qb) =>
        qb
          .innerJoin('asset as primaryAsset', 'primaryAsset.id', 'stack.primaryAssetId')
          .where('primaryAsset.deletedAt', 'is', null)
          .$call((innerQb) => withHiddenContentFilter(innerQb, options, 'primaryAsset')),
      )
      .executeTakeFirst();
  }

  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID] })
  getForAssetRemoval(assetId: string) {
    return this.db
      .selectFrom('asset')
      .leftJoin('stack', 'stack.id', 'asset.stackId')
      .select(['stackId as id', 'stack.primaryAssetId'])
      .where('asset.id', '=', assetId)
      .executeTakeFirst();
  }

  /** Copies stack membership from `sourceAssetId` to `targetAssetId`, merging stacks atomically when both exist. */
  async copyMembership(
    sourceAssetId: string,
    targetAssetId: string,
    auth: AuthDto,
    capture?: (sequenced: boolean) => void,
  ) {
    const pair = await this.db
      .selectFrom('asset')
      .select(['id', 'stackId'])
      .where('ownerId', '=', auth.user.id)
      .where('id', 'in', [sourceAssetId, targetAssetId])
      .execute();

    const source = pair.find((row) => row.id === sourceAssetId);
    const target = pair.find((row) => row.id === targetAssetId);
    if (!source || !target) {
      throw new BadRequestException('Asset not found');
    }

    if (!source.stackId || source.stackId === target.stackId) {
      capture?.(false);
      return;
    }

    let newlyLockedIds: string[] = [];
    const sourceStackId = source.stackId;
    const involvedStacks = [...new Set([sourceStackId, ...(target.stackId ? [target.stackId] : [])])].sort();

    await this.authorityWrite(
      auth.user.id,
      [sourceAssetId, targetAssetId],
      involvedStacks,
      async (tx) => {
        const refreshed = await tx
          .selectFrom('asset')
          .select(['id', 'stackId'])
          .where('id', 'in', [sourceAssetId, targetAssetId])
          .execute();
        if (
          refreshed.find((row) => row.id === sourceAssetId)?.stackId !== source.stackId ||
          refreshed.find((row) => row.id === targetAssetId)?.stackId !== target.stackId
        ) {
          throw new ConflictException('edit_manual_stack_conflict');
        }

        if (target.stackId) {
          await tx.updateTable('asset').set({ stackId: target.stackId }).where('stackId', '=', sourceStackId).execute();
          newlyLockedIds = await onStacksJoined(tx, [target.stackId]);
          await tx.deleteFrom('stack').where('id', '=', sourceStackId).execute();
        } else {
          await tx.updateTable('asset').set({ stackId: source.stackId }).where('id', '=', targetAssetId).execute();
          newlyLockedIds = await onStacksJoined(tx, [sourceStackId]);
        }
      },
      auth,
      capture,
      () => newlyLockedIds,
    );
  }

  @GenerateSql({ params: [{ sourceId: DummyValue.UUID, targetId: DummyValue.UUID }] })
  async merge({ sourceId, targetId }: { sourceId: string; targetId: string }): Promise<void> {
    const source = await this.db
      .selectFrom('stack')
      .select('ownerId')
      .where('id', '=', sourceId)
      .executeTakeFirstOrThrow();

    await this.authorityWrite(source.ownerId, [], [sourceId, targetId].sort(), async (tx) => {
      await tx.updateTable('asset').set({ stackId: targetId }).where('stackId', '=', sourceId).execute();
      await onStacksJoined(tx, [targetId]);
    });
  }

  /**
   * Where the owner's photos changed since `since`, or are among `retryIds`: their hours of capture with the hour
   * before and after, and the folders of those in a library (a folder's files pair whenever they were taken).
   * ponytail: a burst without the camera's burst id that runs on for over an hour is only seen in part
   */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.DATE, [DummyValue.UUID]] })
  async getAutoStackScope(ownerId: string, since: Date, retryIds: string[]): Promise<AutoStackScope> {
    const floor = uuidV7Floor(since);
    const { rows } = await sql<AutoStackScope>`
      WITH changed AS MATERIALIZED (
        SELECT id FROM asset WHERE "updateId" >= ${floor}::uuid
        UNION SELECT "assetId" FROM asset_exif WHERE "updateId" >= ${floor}::uuid
        UNION SELECT "assetId" FROM smart_search_change WHERE "updateId" >= ${floor}::uuid
        UNION SELECT unnest(${retryIds}::uuid[])
      ), photo AS (
        SELECT a."fileCreatedAt", a."libraryId", a."originalPath"
        FROM changed JOIN asset a ON a.id = changed.id
        WHERE a."ownerId" = ${ownerId}::uuid AND a."deletedAt" IS NULL AND a."fileCreatedAt" IS NOT NULL
      )
      SELECT
        coalesce((
          SELECT array_agg(DISTINCT date_trunc('hour', "fileCreatedAt", 'UTC') + around.hours * interval '1 hour')
          FROM photo CROSS JOIN (VALUES (-1), (0), (1)) AS around(hours)
        ), '{}') AS hours,
        coalesce((
          SELECT array_agg(DISTINCT regexp_replace("originalPath", '[^/]+$', '')) FROM photo WHERE "libraryId" IS NOT NULL
        ), '{}') AS folders
    `.execute(this.db);
    return rows[0];
  }

  /** Lists unstacked and pair-primary photos eligible for automatic burst stacking within `gapMs`. */
  @GenerateSql({ params: [DummyValue.UUID, 2000] })
  async getAutoStackCandidates(ownerId: string, gapMs: number, scope?: AutoStackScope): Promise<AutoStackCandidate[]> {
    const { rows } = await sql<AutoStackCandidate>`
      WITH frame AS (
        SELECT a.id, a."fileCreatedAt", e."autoStackId", s.embedding,
          concat_ws(':', e.make, e.model, a."libraryId", a.visibility, ${isLocked('a')}) AS "partitionKey"
        FROM asset a
        JOIN asset_exif e ON e."assetId" = a.id
        LEFT JOIN smart_search s ON s."assetId" = a.id
        WHERE a."ownerId" = ${ownerId}::uuid
          ${scope ? sql`AND a.id = ANY(${scopePhotoIds(ownerId, scope)})` : sql``}
          AND a.type = ${AssetType.Image}
          AND a.status = ${AssetStatus.Active}
          AND a."deletedAt" IS NULL
          AND (a."stackId" IS NULL OR ${isJoinableAutomaticStack(sql`a."stackId"`, sql`a.id`)})
          AND a.visibility <> ${AssetVisibility.Hidden}
          AND e.make IS NOT NULL
          AND e.model IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM auto_stack_exclusion x WHERE x."assetId" = a.id)
          AND NOT EXISTS (SELECT 1 FROM asset_origin o WHERE o."assetId" = a.id)
      ), chained AS (
        SELECT frame.*,
          lag("fileCreatedAt") OVER w AS "prevAt",
          lead("fileCreatedAt") OVER w AS "nextAt",
          lag(embedding) OVER w AS "prevEmbedding"
        FROM frame
        WINDOW w AS (PARTITION BY "partitionKey" ORDER BY "fileCreatedAt", id)
      )
      SELECT id, "fileCreatedAt", "autoStackId", "partitionKey",
        CASE WHEN embedding IS NULL OR "prevEmbedding" IS NULL THEN NULL
          ELSE (1 - (embedding <=> "prevEmbedding"))::float8 END AS "prevSimilarity"
      FROM chained
      WHERE "autoStackId" IS NOT NULL
        OR "fileCreatedAt" - "prevAt" <= ${gapMs}::int * interval '1 millisecond'
        OR "nextAt" - "fileCreatedAt" <= ${gapMs}::int * interval '1 millisecond'
      ORDER BY "partitionKey", "fileCreatedAt", id
    `.execute(this.db);
    return rows;
  }

  /** Reads technical, aesthetic, and worst-face eye scores used to rank burst frames. */
  @GenerateSql({ params: [[DummyValue.UUID]] })
  async getAutoStackScores(assetIds: string[]): Promise<AutoStackScores[]> {
    if (assetIds.length === 0) {
      return [];
    }
    const { rows } = await sql<AutoStackScores>`
      SELECT a.id, a."originalFileName", a."fileCreatedAt", score."technicalScore", score."aestheticScore",
        (SELECT min(least(f."eyesOpen", coalesce(f."eyeSharpness", f."eyesOpen")))::float8
          FROM asset_face f
          WHERE f."assetId" = a.id AND f."deletedAt" IS NULL AND f."isVisible" AND f."eyesOpen" IS NOT NULL) AS "eyeScore"
      FROM asset a
      LEFT JOIN asset_best_photo_score score ON score."assetId" = a.id
      WHERE a.id = ANY(${assetIds}::uuid[])
    `.execute(this.db);
    return rows;
  }

  /** Lists all photos and Apple-named videos eligible for RAW+JPEG or filename-suffix auto-pairing. */
  @GenerateSql({ params: [DummyValue.UUID] })
  async getAutoStackPairCandidates(ownerId: string, scope?: AutoStackScope): Promise<AutoStackPairCandidate[]> {
    const inScope = scope
      ? sql`AND (a.id = ANY(${scopePhotoIds(ownerId, scope)}) ${
          scope.folders.length > 0
            ? sql`OR (a."libraryId" IS NOT NULL
                AND regexp_replace(a."originalPath", '[^/]+$', '') = ANY(${scope.folders}::text[]))`
            : sql``
        })`
      : sql``;
    const { rows } = await sql<AutoStackPairCandidate>`
      SELECT ${PAIR_CANDIDATE_SELECT}
      FROM asset a
      WHERE a."ownerId" = ${ownerId}::uuid AND ${PAIR_CANDIDATE_PREDICATE} ${inScope}
      ORDER BY a."fileCreatedAt", a.id
    `.execute(this.db);
    return rows;
  }

  /** Fetches targeted pair candidates for a newly uploaded Apple-named edit or original asset. */
  @GenerateSql({ params: [DummyValue.UUID, DummyValue.UUID, [String.raw`IMG\_1234.%`]] })
  async getAppleEditPairCandidates(
    ownerId: string,
    assetId: string,
    namePatterns: string[],
  ): Promise<AutoStackPairCandidate[]> {
    const { rows } = await sql<AutoStackPairCandidate>`
      SELECT ${PAIR_CANDIDATE_SELECT}
      FROM asset t
      JOIN asset a ON a."ownerId" = t."ownerId"
      WHERE t.id = ${assetId}::uuid AND t."ownerId" = ${ownerId}::uuid AND ${PAIR_CANDIDATE_PREDICATE}
        AND (a.id = t.id
          OR f_unaccent(a."originalFileName") ILIKE ANY(${namePatterns}::text[])
          OR ((date_trunc('MONTH', a."localDateTime" AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') IN (
                date_trunc('MONTH', (t."localDateTime" AT TIME ZONE 'UTC') - interval '2 days') AT TIME ZONE 'UTC',
                date_trunc('MONTH', (t."localDateTime" AT TIME ZONE 'UTC') + interval '2 days') AT TIME ZONE 'UTC')
            AND (a."localDateTime" AT TIME ZONE 'UTC')::date
              BETWEEN (t."localDateTime" AT TIME ZONE 'UTC')::date - 2 AND (t."localDateTime" AT TIME ZONE 'UTC')::date + 2
            AND a."fileCreatedAt" = t."fileCreatedAt"))
      ORDER BY a."fileCreatedAt", a.id
    `.execute(this.db);
    return rows;
  }

  /** Lists automatic burst stacks whose primary asset is still automatically selected. */
  @GenerateSql({ params: [DummyValue.UUID] })
  async getAutoPickedStacks(
    ownerId: string,
  ): Promise<Array<{ id: string; primaryAssetId: string; assetIds: string[] }>> {
    const { rows } = await sql<{ id: string; primaryAssetId: string; assetIds: string[] }>`
      SELECT st.id, st."primaryAssetId", json_agg(a.id ORDER BY a."fileCreatedAt", a.id) AS "assetIds"
      FROM stack st
      JOIN asset a ON a."stackId" = st.id AND a."deletedAt" IS NULL
      WHERE st."ownerId" = ${ownerId}::uuid AND st."isAutomatic" AND st."autoVersion" = ${AUTO_STACK_VERSION}
      GROUP BY st.id
    `.execute(this.db);
    return rows;
  }

  /** Lists automatic RAW+JPEG / suffix pair stacks whose primary asset is still automatically selected. */
  @GenerateSql({ params: [DummyValue.UUID] })
  async getAutoPairStacks(ownerId: string, scope?: AutoStackScope): Promise<AutoStackPairStack[]> {
    const inScope = scope
      ? sql`AND st.id IN (SELECT member."stackId" FROM asset member
          WHERE member.id = ANY(${scopePhotoIds(ownerId, scope)}) AND member."stackId" IS NOT NULL)`
      : sql``;
    const { rows } = await sql<AutoStackPairStack>`
      SELECT st.id, st."primaryAssetId",
        json_agg(
          json_build_object(
            'id', a.id,
            'originalFileName', a."originalFileName",
            'fileCreatedAt', a."fileCreatedAt"
          ) ORDER BY a."fileCreatedAt", a.id
        ) AS assets
      FROM stack st
      JOIN asset a ON a."stackId" = st.id AND a."deletedAt" IS NULL
      WHERE st."ownerId" = ${ownerId}::uuid AND st."isAutomatic" AND st."autoVersion" = ${AUTO_STACK_PAIR_VERSION} ${inScope}
      GROUP BY st.id
    `.execute(this.db);
    return rows;
  }

  /** Returns all automatic stack ids belonging to `ownerId`. */
  @GenerateSql({ params: [DummyValue.UUID] })
  async getAutomaticStackIds(ownerId: string): Promise<string[]> {
    const rows = await this.db
      .selectFrom('stack')
      .select('id')
      .where('ownerId', '=', ownerId)
      .where('isAutomatic', '=', true)
      .orderBy('id')
      .execute();
    return rows.map(({ id }) => id);
  }

  /** Returns the subset of `assetIds` that the owner previously unstacked manually. */
  @GenerateSql({ params: [[DummyValue.UUID]] })
  async getUnstackedAssetIds(assetIds: string[]): Promise<string[]> {
    if (assetIds.length === 0) {
      return [];
    }
    const { rows } = await sql<{ assetId: string }>`
      SELECT "assetId" FROM auto_stack_exclusion WHERE "assetId" = ANY(${assetIds}::uuid[])
    `.execute(this.db);
    return rows.map(({ assetId }) => assetId);
  }

  /** Creates or joins an automatic stack under row locks after revalidating partition and eligibility. */
  async createAutomatic(
    ownerId: string,
    assetIds: string[],
    autoVersion: number,
    capture?: (sequenced: boolean) => void,
  ): Promise<{ id: string; joined: boolean } | undefined> {
    let newlyLockedIds: string[] = [];
    const existingAutoStacks = await this.db
      .selectFrom('stack')
      .select('id')
      .where('ownerId', '=', ownerId)
      .where('isAutomatic', '=', true)
      .where('autoVersion', 'is not', null)
      .where('id', 'in', (eb) =>
        eb.selectFrom('asset').select('stackId').where('id', 'in', assetIds).where('stackId', 'is not', null),
      )
      .orderBy('id')
      .execute();

    const existingStackIds = existingAutoStacks.map(({ id }) => id);

    return this.authorityWrite(
      ownerId,
      assetIds,
      existingStackIds,
      async (tx) => {
        const { rows } = await sql<{ id: string; partitionKey: string; stackId: string | null }>`
          SELECT id, "stackId", concat_ws(':', "libraryId", visibility, ${isLocked('asset')}) AS "partitionKey"
          FROM asset
          WHERE id = ANY(${assetIds}::uuid[]) AND "ownerId" = ${ownerId}::uuid
            AND ("stackId" IS NULL
              OR ("stackId" = ANY(${existingStackIds}::uuid[]) AND ${isJoinableAutomaticStack(sql`asset."stackId"`)}))
            AND "deletedAt" IS NULL
            AND status = ${AssetStatus.Active}
            AND visibility <> ${AssetVisibility.Hidden}
            AND NOT EXISTS (SELECT 1 FROM auto_stack_exclusion x WHERE x."assetId" = asset.id)
            AND NOT EXISTS (SELECT 1 FROM asset_origin o WHERE o."assetId" = asset.id)
            ${
              autoVersion === AUTO_STACK_PAIR_VERSION
                ? sql`AND NOT EXISTS (SELECT 1 FROM icloud_resource r WHERE r."assetId" = asset.id)`
                : sql``
            }
          FOR UPDATE
        `.execute(tx);

        if (new Set(rows.map(({ partitionKey }) => partitionKey)).size !== 1) {
          return;
        }

        const eligibleSet = new Set(rows.map(({ id }) => id));
        const orderedMembers = assetIds.filter((id) => eligibleSet.has(id));
        const distinctStackIds = [...new Set(rows.map(({ stackId }) => stackId))];
        if (orderedMembers.length < 2 || (distinctStackIds.length === 1 && distinctStackIds[0])) {
          return;
        }

        const stacksToJoin = distinctStackIds.filter((stackId): stackId is string => stackId !== null);
        const [preferredTarget] =
          stacksToJoin.length > 0
            ? await tx
                .selectFrom('stack')
                .select(['id', 'primaryAssetId', 'autoVersion'])
                .where('id', 'in', stacksToJoin)
                .orderBy(sql`"autoVersion" = ${AUTO_STACK_VERSION}`, 'desc')
                .orderBy('id')
                .execute()
            : [];

        const destinationStack =
          preferredTarget ??
          (await tx
            .insertInto('stack')
            .values({ ownerId, primaryAssetId: orderedMembers[0], isAutomatic: true, autoVersion })
            .returning('id')
            .executeTakeFirstOrThrow());

        await tx
          .updateTable('asset')
          .set({ stackId: destinationStack.id, updatedAt: new Date() })
          .where((eb) =>
            eb.or([
              eb('id', 'in', orderedMembers),
              ...(stacksToJoin.length > 0 ? [eb('stackId', 'in', stacksToJoin)] : []),
            ]),
          )
          .execute();

        if (preferredTarget) {
          await tx.deleteFrom('stack').where('id', 'in', stacksToJoin).where('id', '!=', preferredTarget.id).execute();
          await tx
            .updateTable('stack')
            .set({
              autoVersion: preferredTarget.autoVersion === AUTO_STACK_VERSION ? AUTO_STACK_VERSION : autoVersion,
              ...(orderedMembers.includes(preferredTarget.primaryAssetId) && { primaryAssetId: orderedMembers[0] }),
            })
            .where('id', '=', preferredTarget.id)
            .execute();
        }

        newlyLockedIds = await onStacksJoined(tx, [destinationStack.id]);
        return { id: destinationStack.id, joined: Boolean(preferredTarget) };
      },
      undefined,
      capture,
      () => newlyLockedIds,
    );
  }

  /** Updates the primary asset of an automatic stack if the owner has not taken manual control. */
  async setAutoPrimary(id: string, ownerId: string, primaryAssetId: string, capture?: (sequenced: boolean) => void) {
    return this.authorityWrite(
      ownerId,
      [primaryAssetId],
      [id],
      async (tx) => {
        const result = await tx
          .updateTable('stack')
          .set({ primaryAssetId })
          .where('id', '=', asUuid(id))
          .where('autoVersion', 'is not', null)
          .where((eb) =>
            eb.exists(
              eb
                .selectFrom('asset')
                .select('asset.id')
                .where('asset.id', '=', primaryAssetId)
                .where('asset.stackId', '=', asUuid(id)),
            ),
          )
          .executeTakeFirst();
        return Number(result.numUpdatedRows) > 0;
      },
      undefined,
      capture,
    );
  }

  private async authorityWrite<T>(
    ownerId: string,
    assetIds: string[],
    stackIds: string[],
    write: (tx: Transaction<DB>) => Promise<T>,
    auth?: AuthDto,
    capture?: (sequenced: boolean) => void,
    getNewlyLockedIds?: () => string[],
  ): Promise<T> {
    const existingMemberRows =
      stackIds.length > 0
        ? await this.db
            .selectFrom('asset')
            .select('id')
            .where('ownerId', '=', ownerId)
            .where('stackId', 'in', stackIds)
            .execute()
        : [];

    const initialAssetIds = [...new Set([...assetIds, ...existingMemberRows.map(({ id }) => id)])].sort();
    const seedHint = await associatedSeeds(this.db, ownerId, initialAssetIds);

    const outcome = await withEditFamilyTransaction(
      this.db,
      ownerId,
      { items: seedHint.items, assetIds: initialAssetIds },
      async (tx) => {
        const familyBinding = requireEditFamilyCoverage(
          tx,
          { items: seedHint.items, assetIds: initialAssetIds },
          false,
        );
        const familyAssetIds = familyBinding.family.assetIds;
        const familyRows =
          familyAssetIds.length > 0
            ? await tx
                .selectFrom('asset')
                .select(['id', 'status'])
                .where('id', 'in', familyAssetIds)
                .orderBy('id')
                .forUpdate()
                .execute()
            : [];
        // A stack-mate being permanently deleted takes no part in the write, so it must not refuse it.
        // One the caller named is kept, and the ownership check below still refuses it.
        const leaving = new Set(
          familyRows
            .filter((row) => row.status === AssetStatus.Deleted && !assetIds.includes(row.id))
            .map(({ id }) => id),
        );
        const lockedAssetIds = familyAssetIds.filter((id) => !leaving.has(id));

        const refreshedSeeds = await associatedSeeds(tx, ownerId, lockedAssetIds);
        requireEditFamilyCoverage(tx, refreshedSeeds, false);

        const lockedStacks =
          stackIds.length > 0
            ? await tx
                .selectFrom('stack')
                .select(['id', 'ownerId'])
                .where('id', 'in', stackIds)
                .orderBy('id')
                .forUpdate()
                .execute()
            : [];

        if (lockedStacks.some((row) => row.ownerId !== ownerId) || lockedStacks.length !== stackIds.length) {
          throw new ConflictException('edit_manual_stack_conflict');
        }

        const liveMembers =
          stackIds.length > 0
            ? await tx.selectFrom('asset').select('id').where('stackId', 'in', stackIds).execute()
            : [];
        requireEditFamilyCoverage(
          tx,
          { items: refreshedSeeds.items, assetIds: liveMembers.map(({ id }) => id) },
          false,
        );

        const sequenced = refreshedSeeds.items.length > 0;
        const verifyEvidence = async () => {
          const ownedRows =
            lockedAssetIds.length > 0
              ? await tx
                  .selectFrom('asset')
                  .select('id')
                  .where('id', 'in', lockedAssetIds)
                  .where('ownerId', '=', ownerId)
                  .where('status', 'in', [AssetStatus.Active, AssetStatus.Trashed])
                  .execute()
              : [];
          if (ownedRows.length !== lockedAssetIds.length) {
            throw new ConflictException('edit_evidence_unavailable');
          }
          if (!sequenced) {
            return;
          }
          if (!auth || auth.sharedLink || auth.user.id !== ownerId || !auth.session) {
            throw new ForbiddenException('edit_owner_session_required');
          }

          const liveAuth = auth.system ? auth : await currentAuth(tx, ownerId, auth.session.id, false);
          if (!liveAuth) {
            throw new ForbiddenException('edit_owner_session_required');
          }

          const visibleRows = await tx
            .selectFrom('asset')
            .select('asset.id')
            .where('asset.ownerId', '=', ownerId)
            .where('asset.id', 'in', lockedAssetIds)
            .where('asset.status', 'in', [AssetStatus.Active, AssetStatus.Trashed])
            .$if(!liveAuth.session?.hasElevatedPermission, (qb) =>
              qb.where(isNotLocked('asset')).where((eb) => eb.not(isMotionOfLockedStill(eb))),
            )
            .$call((qb) => withHiddenContentFilter(qb, getHiddenContentQueryOptions(liveAuth)))
            .execute();
          if (visibleRows.length !== lockedAssetIds.length) {
            throw new ConflictException('edit_evidence_unavailable');
          }
        };

        await verifyEvidence();

        if (sequenced && getNewlyLockedIds) {
          const lockedProbe = await tx
            .selectFrom('asset')
            .select('id')
            .where('id', 'in', lockedAssetIds)
            .where(isLocked('asset'))
            .limit(1)
            .execute();
          if (lockedProbe.length > 0) {
            await AssetLocalEffectRepository.refuseRelevantLegacyInteractive(tx, ownerId, lockedAssetIds);
          }
        }

        const value = await write(tx);

        if (sequenced) {
          await this.recordSequencedStackEffect(tx, ownerId, lockedAssetIds, refreshedSeeds.items, getNewlyLockedIds);
          await verifyEvidence();
        }

        return { value, sequenced };
      },
    );

    capture?.(outcome.sequenced);
    return outcome.value;
  }

  private async recordSequencedStackEffect(
    tx: Transaction<DB>,
    ownerId: string,
    lockedAssetIds: string[],
    seedItems: Awaited<ReturnType<typeof associatedSeeds>>['items'],
    getNewlyLockedIds?: () => string[],
  ): Promise<void> {
    const newlyLocked = getNewlyLockedIds?.() ?? [];
    requireEditFamilyCoverage(tx, { items: seedItems, assetIds: newlyLocked }, false);

    const lockedCascade =
      newlyLocked.length > 0 ? await AssetLocalEffectRepository.selectLockedAdmissions(tx, newlyLocked) : undefined;

    const assetRows = await tx
      .selectFrom('asset')
      .select(['id', 'status', 'stackId'])
      .where('id', 'in', lockedAssetIds)
      .orderBy('id')
      .execute();

    const activeStackIds = [...new Set(assetRows.flatMap((row) => (row.stackId ? [row.stackId] : [])))].sort();
    const stackSnapshots = [];

    for (const stackId of activeStackIds) {
      const stack = await tx
        .selectFrom('stack')
        .select(['id', 'primaryAssetId'])
        .where('id', '=', stackId)
        .where('ownerId', '=', ownerId)
        .executeTakeFirstOrThrow();
      const members = await tx
        .selectFrom('asset')
        .select('id')
        .where('stackId', '=', stackId)
        .where('status', '!=', AssetStatus.Deleted)
        .orderBy('id')
        .execute();
      if (members.some((member) => !lockedAssetIds.includes(member.id))) {
        throw new ConflictException('edit_family_unstable');
      }
      stackSnapshots.push({
        stackId,
        primaryAssetId: stack.primaryAssetId,
        memberAssetIds: members.map(({ id }) => id),
      });
    }

    await new AssetLocalEffectRepository(tx).append(tx, ownerId, randomUUID(), {
      origin: { kind: 'stack' },
      assets: assetRows.map((row) => ({
        assetId: row.id,
        status: row.status as AssetStatus.Active | AssetStatus.Trashed,
        revoke: false,
      })),
      stacks: stackSnapshots,
      ...(lockedCascade && { lockedCascade }),
    });
  }
}
