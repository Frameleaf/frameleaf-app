import { type ExpressionBuilder, type Insertable, type Kysely, sql } from 'kysely';
import { jsonObjectFrom } from 'kysely/helpers/postgres';
import type { DB } from 'src/schema/index.js';
import type { PersonSummaryTable } from 'src/schema/tables/person-summary.table.js';
import type { VideoUnderstandingTables } from 'src/schema/tables/video-understanding.table.js';
import type { HiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import { AssetVisibility, LibraryScope, SourceType } from 'src/enum.js';
import { uuidV7Floor } from 'src/repositories/album-summary.repository.js';
import { anyUuid, preferSeveralCores, withHiddenContentFilter } from 'src/utils/database.js';
import { FACE_MIN_FRAME_SHARE, FACE_SIDEWAYS_RATIO } from 'src/utils/face-quality.js';
import { libraryScopePredicate } from 'src/utils/library-scope.js';
import { revealedLockScope } from 'src/utils/locked.js';
import { isPeopleVisible } from 'src/utils/people-visibility.js';

// ============================================================================
// Constants & Shared SQL Fragments
// ============================================================================

export const SUMMARY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const SUMMARY_CHANGE_MARGIN_MS = 20 * 60 * 1000;
export const SUMMARY_CHANGES_CAP = 10_000;
export const SUMMARY_SCAN_CAP = 50_000;
const SUMMARY_INSERT_ROWS = 5000;
export const MERGE_CENTRE_FACES = 10;

export const faceBoxWidth = sql<number>`(asset_face."boundingBoxX2" - asset_face."boundingBoxX1")`;
export const faceBoxHeight = sql<number>`(asset_face."boundingBoxY2" - asset_face."boundingBoxY1")`;
export const faceLooksSidewaysSql = sql<boolean>`(${faceBoxWidth} > ${sql.lit(FACE_SIDEWAYS_RATIO)} * ${faceBoxHeight})`;
export const faceFrameShare = sql<number>`(greatest(${faceBoxWidth}, ${faceBoxHeight})::float8 / greatest(asset_face."imageWidth", asset_face."imageHeight", 1))`;

export const splitCandidateIsOpen = sql<boolean>`(person_split_candidate."dismissedUntil" is null or person_split_candidate."dismissedUntil" < now())`;

export const personCategoryIds = sql<string[]>`array(
  select "person_category_member"."categoryId"::text
  from "person_category_member"
  where "person_category_member"."ownerId" = "person"."ownerId"
    and "person_category_member"."personId" = "person"."personGroupId"
  order by "person_category_member"."categoryId"
)`;

export const faceIsUnconfirmed = sql<boolean>`(
  asset_face."sourceType" = ${sql.lit(SourceType.MachineLearning)}
  and asset_face."correctedAt" is null
  and not exists (
    select 1 from person named
    where named."ownerId" = asset."ownerId" and named."personGroupId" = asset_face."personGroupId" and named.name <> ''
  )
)`;

export const faceIsPoorMainPhoto = sql<boolean>`(
  ${faceLooksSidewaysSql}
  or asset_face."boundingBoxX1" <= 0
  or asset_face."boundingBoxY1" <= 0
  or asset_face."boundingBoxX2" >= asset_face."imageWidth" - 1
  or asset_face."boundingBoxY2" >= asset_face."imageHeight" - 1
  or ${faceFrameShare} < ${sql.lit(FACE_MIN_FRAME_SHARE)}
)`;

export const FACE_CORRECTION_COLUMNS =
  sql.raw(`id, "ownerId", "actorId", action, "faceId", "assetId", "assetChecksum", "boxX1", "boxY1", "boxX2", "boxY2",
   "fromPersonId", "toPersonId", "fromPersonName", "toPersonName", "createdAt", "undoneAt"`);

export const PERSON_PROFILE_COLUMNS = [
  'person_profile.deathDate',
  'person_profile.notes',
  'person_profile.birthDatePrecision',
  'person_profile.deathDatePrecision',
] as const;

export const escapeLike = (value: string) => value.replaceAll(/[\\%_]/g, (character) => `\\${character}`);

export const withPerson = ({ viewingUserId }: { viewingUserId: string }) => {
  return (eb: ExpressionBuilder<DB, 'asset_face'>) =>
    jsonObjectFrom(
      eb
        .selectFrom('person')
        .selectAll('person')
        .whereRef('person.personGroupId', '=', 'asset_face.personGroupId')
        .where('person.ownerId', '=', viewingUserId),
    ).as('person');
};

export const withFaceSearch = (eb: ExpressionBuilder<DB, 'asset_face'>) =>
  jsonObjectFrom(
    eb.selectFrom('face_search').selectAll('face_search').whereRef('face_search.faceId', '=', 'asset_face.id'),
  ).as('faceSearch');

export const facesInVideosQuery = (db: Kysely<DB>, userId: string, options: HiddenContentQueryOptions) =>
  (db as unknown as Kysely<Pick<DB, 'asset' | 'person'> & VideoUnderstandingTables>)
    .selectFrom('video_face')
    .innerJoin('asset', (join) =>
      join
        .onRef('asset.id', '=', 'video_face.assetId')
        .on(isPeopleVisible(userId, 'asset', options.revealLockedOwnerId))
        .on('asset.deletedAt', 'is', null),
    )
    .where('asset.ownerId', '=', userId)
    .where(libraryScopePredicate(LibraryScope.Personal))
    .$call((qb) => withHiddenContentFilter(qb, options));

// ============================================================================
// Person Summary Change Digest & Recount Helpers
// ============================================================================

export const getSummaryStateRow = (db: Kysely<DB>, userId: string, viewerKey: string) =>
  db
    .selectFrom('person_summary_state')
    .select(['computedAt', 'checkedFrom', 'changeToken'])
    .where('ownerId', '=', userId)
    .where('viewerKey', '=', viewerKey)
    .executeTakeFirst();

export const computePeopleChangeToken = async (db: Kysely<DB>, userId: string, from: Date): Promise<string | null> => {
  const updateId = uuidV7Floor(from);
  const cap = sql.lit(SUMMARY_CHANGES_CAP);
  const scan = sql.lit(SUMMARY_SCAN_CAP);
  const { rows } = await sql<{ token: string; most: number; scanned: number }>`
      with
        recent_face as materialized (
          select "updateId", "assetId" from asset_face where "updateId" >= ${updateId}::uuid order by "updateId" limit ${scan}
        ),
        recent_asset as materialized (
          select id, "updateId", "ownerId" from asset where "updateId" >= ${updateId}::uuid order by "updateId" limit ${scan}
        ),
        gone_face as materialized (
          select id, "assetId" from asset_face_audit where "deletedAt" >= ${from} order by "deletedAt" limit ${scan}
        ),
        recent_tag_asset as materialized (
          select "updateId", "tagId" from tag_asset where "updateId" >= ${updateId}::uuid order by "updateId" limit ${scan}
        ),
        recent_pet as materialized (
          select "updateId", "assetId" from pet_observation where "updateId" >= ${updateId}::uuid order by "updateId" limit ${scan}
        ),
        kinds as (
          (select 1 as kind, recent_face."updateId" as id from recent_face
            inner join asset on asset.id = recent_face."assetId" where asset."ownerId" = ${userId} limit ${cap})
          union all
          (select 2, recent_asset."updateId" from recent_asset
            where recent_asset."ownerId" = ${userId}
              and (exists (select 1 from asset_face where asset_face."assetId" = recent_asset.id)
                or exists (select 1 from video_face where video_face."assetId" = recent_asset.id))
            limit ${cap})
          union all
          (select 3, asset_audit.id from asset_audit
            where asset_audit."ownerId" = ${userId} and asset_audit."deletedAt" >= ${from} limit ${cap})
          union all
          (select 4, gone_face.id from gone_face
            inner join asset on asset.id = gone_face."assetId" where asset."ownerId" = ${userId} limit ${cap})
          union all
          (select 5, recent_tag_asset."updateId" from recent_tag_asset
            inner join tag on tag.id = recent_tag_asset."tagId" where tag."userId" = ${userId} limit ${cap})
          union all
          (select 6, tag_asset_audit.id from tag_asset_audit
            where tag_asset_audit."userId" = ${userId} and tag_asset_audit."deletedAt" >= ${from} limit ${cap})
          union all
          (select 7, tag."updateId" from tag
            where tag."userId" = ${userId} and tag."updateId" >= ${updateId}::uuid limit ${cap})
          union all
          (select 8, tag_audit.id from tag_audit
            where tag_audit."userId" = ${userId} and tag_audit."deletedAt" >= ${from} limit ${cap})
          union all
          (select 9, recent_pet."updateId" from recent_pet
            inner join asset on asset.id = recent_pet."assetId" where asset."ownerId" = ${userId} limit ${cap})
          union all
          (select 10, pet_observation_audit.id from pet_observation_audit
            where pet_observation_audit."ownerId" = ${userId} and pet_observation_audit."deletedAt" >= ${from} limit ${cap})
        ),
        counted as (select kind, id, count(*) over (partition by kind) as of_kind from kinds)
      select
        (select md5(coalesce(string_agg(counted.id::text, ',' order by counted.kind, counted.id), '')) from counted) as token,
        (select coalesce(max(counted.of_kind), 0)::integer from counted) as most,
        greatest(
          (select count(*) from recent_face), (select count(*) from recent_asset), (select count(*) from gone_face),
          (select count(*) from recent_tag_asset), (select count(*) from recent_pet)
        )::integer as scanned
    `.execute(db);
  const { token, most, scanned } = rows[0];
  return most >= SUMMARY_CHANGES_CAP || scanned >= SUMMARY_SCAN_CAP ? null : token;
};

const storeSummaries = async (tx: Kysely<DB>, rows: Insertable<PersonSummaryTable>[]) => {
  for (let offset = 0; offset < rows.length; offset += SUMMARY_INSERT_ROWS) {
    await tx
      .insertInto('person_summary')
      .values(rows.slice(offset, offset + SUMMARY_INSERT_ROWS))
      .execute();
  }
};

export const rebuildPersonSummaries = async (
  db: Kysely<DB>,
  userId: string,
  viewerKey: string,
  options: HiddenContentQueryOptions,
  startedAt: Date,
): Promise<void> => {
  await db.transaction().execute(async (tx) => {
    await sql`SET LOCAL lock_timeout = '20s'`.execute(tx);
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`person-summary:${userId}:${viewerKey}`}, 0))`.execute(
      tx,
    );
    await sql`SET LOCAL lock_timeout TO DEFAULT`.execute(tx);

    const current = await getSummaryStateRow(tx, userId, viewerKey);
    if (current && new Date(current.computedAt).getTime() >= startedAt.getTime()) {
      return;
    }
    if (current && startedAt.getTime() - new Date(current.computedAt).getTime() < SUMMARY_MAX_AGE_MS) {
      const token = await computePeopleChangeToken(tx, userId, new Date(current.checkedFrom));
      if (token !== null && token === current.changeToken) {
        return;
      }
    }

    const computedAt = new Date();
    const checkedFrom = new Date(computedAt.getTime() - SUMMARY_CHANGE_MARGIN_MS);
    const changeToken = await computePeopleChangeToken(tx, userId, checkedFrom);

    await tx.deleteFrom('person_summary').where('ownerId', '=', userId).where('viewerKey', '=', viewerKey).execute();
    // Read, then stored: PostgreSQL never spreads a count inside INSERT … SELECT over several cores, which made this
    // 6 s instead of 1 s for a million photos (FL-2529).
    await preferSeveralCores(tx);
    const inPhotos = await tx
      .selectFrom('person')
      .innerJoin('asset_face', 'asset_face.personGroupId', 'person.personGroupId')
      .innerJoin('asset', (join) =>
        join
          .onRef('asset_face.assetId', '=', 'asset.id')
          .onRef('asset.ownerId', '=', 'person.ownerId')
          .on(isPeopleVisible(userId, 'asset', options.revealLockedOwnerId))
          .on('asset.deletedAt', 'is', null),
      )
      .$call((qb) => withHiddenContentFilter(qb, options))
      .where('person.ownerId', '=', userId)
      .where(libraryScopePredicate(LibraryScope.Personal))
      .where('asset_face.deletedAt', 'is', null)
      .where('asset_face.isVisible', 'is', true)
      .groupBy(['person.ownerId', 'person.personGroupId'])
      .select((eb) => [
        'person.ownerId',
        sql<string>`${viewerKey}`.as('viewerKey'),
        'person.personGroupId',
        eb.fn.count<number>('asset_face.assetId').distinct().as('assetCount'),
        eb.fn.count<number>('asset_face.assetId').as('faceCount'),
        eb.fn.max('asset.fileCreatedAt').as('lastSeenAt'),
      ])
      .execute();
    await storeSummaries(tx, inPhotos);

    const onlyInVideos = await facesInVideosQuery(tx, userId, options)
      .innerJoin('person', (join) =>
        join
          .onRef('person.personGroupId', '=', 'video_face.personGroupId')
          .onRef('person.ownerId', '=', 'asset.ownerId'),
      )
      .where(
        sql<boolean>`not exists (
            select 1 from person_summary counted
            where counted."ownerId" = "person"."ownerId" and counted."viewerKey" = ${viewerKey}
              and counted."personGroupId" = "person"."personGroupId"
          )`,
      )
      .groupBy(['person.ownerId', 'person.personGroupId'])
      .select((eb) => [
        'person.ownerId',
        sql<string>`${viewerKey}`.as('viewerKey'),
        'person.personGroupId',
        eb.fn.count<number>('video_face.assetId').distinct().as('assetCount'),
        eb.fn.count<number>('video_face.assetId').as('faceCount'),
        eb.fn.max('asset.fileCreatedAt').as('lastSeenAt'),
      ])
      .execute();
    await storeSummaries(tx, onlyInVideos);

    await tx
      .insertInto('person_summary_state')
      .values({ ownerId: userId, viewerKey, computedAt, checkedFrom, changeToken })
      .onConflict((oc) => oc.columns(['ownerId', 'viewerKey']).doUpdateSet({ computedAt, checkedFrom, changeToken }))
      .execute();
  });
};

// ============================================================================
// Cluster Reassignment, Split Evidence Batching & Partner Face Copy Helpers
// ============================================================================

export const executeReassignCluster = async (
  db: Kysely<DB>,
  { userId, newClusterId }: { userId: string; newClusterId: string },
): Promise<void> => {
  await db.transaction().execute(async (trx) => {
    await trx
      .updateTable('person_group')
      .set({ clusterGroupId: newClusterId })
      .where('person_group.id', 'in', (eb) =>
        eb.selectFrom('person').select('person.personGroupId').where('person.ownerId', '=', userId),
      )
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom('person')
              .select('person.personGroupId')
              .whereRef('person.personGroupId', '=', 'person_group.id')
              .where('person.ownerId', '!=', userId),
          ),
        ),
      )
      .execute();

    const moved = await trx
      .with('shared', (db) =>
        db
          .selectFrom('person')
          .select('person.personGroupId as oldId')
          .distinct()
          .where('person.ownerId', '=', userId)
          .where(({ exists, selectFrom }) =>
            exists(
              selectFrom('person as other')
                .select('other.personGroupId')
                .whereRef('other.personGroupId', '=', 'person.personGroupId')
                .where('other.ownerId', '!=', userId),
            ),
          ),
      )
      .with(
        (cte) => cte('mapping').materialized(),
        (db) => db.selectFrom('shared').select(['shared.oldId', sql<string>`uuid_generate_v4()`.as('newId')]),
      )
      .with('created', (db) =>
        db
          .insertInto('person_group')
          .columns(['id', 'clusterGroupId'])
          .expression((eb) =>
            eb.selectFrom('mapping').select(['mapping.newId', sql.val(newClusterId).as('clusterGroupId')]),
          )
          .returning('id'),
      )
      .with('moved_people', (db) =>
        db
          .updateTable('person')
          .from('mapping')
          .innerJoin('created', 'created.id', 'mapping.newId')
          .set((eb) => ({ personGroupId: eb.ref('mapping.newId') }))
          .whereRef('person.personGroupId', '=', 'mapping.oldId')
          .where('person.ownerId', '=', userId)
          .returning('person.personGroupId'),
      )
      .with('moved_faces', (db) =>
        db
          .updateTable('asset_face')
          .from('mapping')
          .innerJoin('moved_people', 'moved_people.personGroupId', 'mapping.newId')
          .set((eb) => ({ personGroupId: eb.ref('mapping.newId') }))
          .whereRef('asset_face.personGroupId', '=', 'mapping.oldId')
          .where(({ exists, selectFrom }) =>
            exists(
              selectFrom('asset')
                .select('asset.id')
                .whereRef('asset.id', '=', 'asset_face.assetId')
                .where('asset.ownerId', '=', userId),
            ),
          )
          .returning('asset_face.id'),
      )
      .selectFrom('mapping')
      .innerJoin('moved_people', 'moved_people.personGroupId', 'mapping.newId')
      .select(['mapping.oldId', 'mapping.newId'])
      .execute();

    if (moved.length > 0) {
      const ids = (key: 'oldId' | 'newId') => `{${moved.map((row) => row[key]).join(',')}}`;
      await sql`update video_face set "personGroupId" = moved."newId", "matchedAt" = now()
          from asset, unnest(${ids('oldId')}::uuid[], ${ids('newId')}::uuid[]) as moved("oldId", "newId")
          where asset.id = video_face."assetId"
            and asset."ownerId" = ${userId}::uuid
            and video_face."personGroupId" = moved."oldId"`.execute(trx);
    }
  });
};

export interface SplitReferenceFace {
  personGroupId: string;
  faceId: string;
  assetId: string;
  imageWidth: number;
  imageHeight: number;
  boundingBoxX1: number;
  boundingBoxY1: number;
  boundingBoxX2: number;
  boundingBoxY2: number;
}

export const executeSplitEvidenceBatch = async (
  db: Kysely<DB>,
  viewerId: string,
  candidates: Array<{ personGroupId: string; faceIds: string[] }>,
  options: HiddenContentQueryOptions = {},
  limit = 3,
): Promise<Map<string, { person: SplitReferenceFace[]; other: SplitReferenceFace[] }>> => {
  const result = new Map<string, { person: SplitReferenceFace[]; other: SplitReferenceFace[] }>();
  if (candidates.length === 0) {
    return result;
  }
  for (const { personGroupId } of candidates) {
    result.set(personGroupId, { person: [], other: [] });
  }

  const personGroupIds = candidates.map(({ personGroupId }) => personGroupId);
  const faceIdArrays = candidates.map(({ faceIds }) => `{${faceIds.join(',')}}`);
  const visibleFaces = db
    .selectFrom('asset_face')
    .innerJoin('asset', 'asset.id', 'asset_face.assetId')
    .select([
      sql<string>`asset_face."personGroupId"`.as('personGroupId'),
      'asset_face.id as faceId',
      'asset_face.assetId',
      'asset_face.imageWidth',
      'asset_face.imageHeight',
      'asset_face.boundingBoxX1',
      'asset_face.boundingBoxY1',
      'asset_face.boundingBoxX2',
      'asset_face.boundingBoxY2',
      sql<number>`${faceFrameShare}`.as('frameShare'),
    ])
    .where('asset_face.personGroupId', '=', anyUuid(personGroupIds))
    .where('asset_face.deletedAt', 'is', null)
    .where('asset_face.isVisible', 'is', true)
    .where('asset.ownerId', '=', viewerId)
    .where(libraryScopePredicate(LibraryScope.Personal))
    .where('asset.deletedAt', 'is', null)
    .where('asset.visibility', 'in', [sql.lit(AssetVisibility.Timeline), sql.lit(AssetVisibility.Archive)])
    .where(revealedLockScope(options.revealLockedOwnerId, 'asset'))
    .$call((qb) => withHiddenContentFilter(qb, options));

  const { rows } = await sql<SplitReferenceFace & { other: boolean }>`
      with targets as (
        select "personGroupId", "faceIds"::uuid[] as "faceIds"
        from unnest(${personGroupIds}::uuid[], ${faceIdArrays}::text[]) as t("personGroupId", "faceIds")
      ),
      ranked as (
        select
          f."personGroupId"::text as "personGroupId",
          (f."faceId" = any(t."faceIds")) as other,
          f."faceId",
          f."assetId",
          f."imageWidth",
          f."imageHeight",
          f."boundingBoxX1",
          f."boundingBoxY1",
          f."boundingBoxX2",
          f."boundingBoxY2",
          row_number() over (
            partition by f."personGroupId", (f."faceId" = any(t."faceIds"))
            order by f."frameShare" desc, f."faceId" asc
          ) as rn
        from (${visibleFaces}) f
        inner join targets t on t."personGroupId" = f."personGroupId"
      )
      select
        "personGroupId",
        other,
        "faceId",
        "assetId",
        "imageWidth",
        "imageHeight",
        "boundingBoxX1",
        "boundingBoxY1",
        "boundingBoxX2",
        "boundingBoxY2"
      from ranked
      where rn <= ${limit}
      order by "personGroupId", other, rn
    `.execute(db);

  for (const { other, ...face } of rows) {
    const entry = result.get(face.personGroupId);
    if (entry) {
      (other ? entry.other : entry.person).push(face);
    }
  }
  return result;
};

export const executeCopyFacesToAsset = async (
  db: Kysely<DB>,
  targetAssetId: string,
  faces: Array<{ sourceFaceId: string; faceId: string; personGroupId: string | null }>,
): Promise<number> => {
  if (faces.length === 0) {
    return 0;
  }
  const values = sql.join(
    faces.map(
      ({ sourceFaceId, faceId, personGroupId }) =>
        sql`(${sourceFaceId}::uuid, ${faceId}::uuid, ${personGroupId}::uuid)`,
    ),
  );
  return db.transaction().execute(async (tx) => {
    const { rows } = await sql<{ id: string }>`
        WITH map ("sourceFaceId", "faceId", "personGroupId") AS (VALUES ${values})
        INSERT INTO asset_face (id, "assetId", "personGroupId", "imageWidth", "imageHeight", "boundingBoxX1",
          "boundingBoxY1", "boundingBoxX2", "boundingBoxY2", "sourceType", "isVisible", "eyesOpen", "eyeSharpness",
          "eyeScoreVersion")
        SELECT map."faceId", ${targetAssetId}::uuid, map."personGroupId", face."imageWidth", face."imageHeight",
          face."boundingBoxX1", face."boundingBoxY1", face."boundingBoxX2", face."boundingBoxY2", face."sourceType",
          face."isVisible", face."eyesOpen", face."eyeSharpness", face."eyeScoreVersion"
        FROM map JOIN asset_face face ON face.id = map."sourceFaceId"
        WHERE NOT EXISTS (
          SELECT 1 FROM asset_face existing
          WHERE existing."assetId" = ${targetAssetId}::uuid
            AND existing."boundingBoxX1" = face."boundingBoxX1" AND existing."boundingBoxY1" = face."boundingBoxY1"
            AND existing."boundingBoxX2" = face."boundingBoxX2" AND existing."boundingBoxY2" = face."boundingBoxY2"
        )
        RETURNING id
      `.execute(tx);
    if (rows.length > 0) {
      await sql`
          WITH map ("sourceFaceId", "faceId", "personGroupId") AS (VALUES ${values})
          INSERT INTO face_search ("faceId", embedding)
          SELECT map."faceId", source.embedding
          FROM map JOIN face_search source ON source."faceId" = map."sourceFaceId"
          WHERE map."faceId" = ANY(${rows.map(({ id }) => id)}::uuid[])
        `.execute(tx);
    }
    return rows.length;
  });
};
