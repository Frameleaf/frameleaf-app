import { Kysely, sql } from 'kysely';
import type { DB } from 'src/schema/index.js';
import { UserMetadataKey } from 'src/enum.js';
import { advanceJobProgress, jobSignal } from 'src/queue/context.js';
import { landmarkInferenceEligible } from 'src/utils/database.js';
import { equivalentDesktopModelKeys } from 'src/utils/desktop-model-equivalents.js';
import {
  LANDMARK_INFERENCE_WINDOW_MS,
  selectTemporalReference,
  selectVisualLandmarks,
} from 'src/utils/landmark-inference.js';

/** Raise when the rules that turn located photos into predictions change, so every library gets one more pass. */
const LANDMARK_INFERENCE_RULES = 1;

/**
 * FL-2473: everything a prediction takes from photos other than its own, in one value: the located photos that
 * may lend a place, with what the rules read from each (`smart_search_change` tells when a photo's vector was
 * replaced under the same model). A pass over the whole library is only needed when this differs from the pass
 * before; a photo's own changes are followed up one photo at a time, or by `pass.changedSince` below.
 */
/**
 * Every owner's rules for what to hide, which decide the photos that take part at all (`hiddenByOwnerRules`).
 * Changing one touches no photo, so nothing else would bring a photo it lets back in up again.
 * ponytail: a tag or a person put on or taken off one unlocated photo, under an unchanged rule, is not seen; a
 * count of the photos the rules hide, kept with the pass state, if that turns out to matter.
 */
const ownerRulesHash = sql<string>`(select coalesce(sum(hashtextextended(
  row("userId", value #> '{privacy,suppression}')::text, 0)), 0)::text
  from user_metadata where key = ${sql.lit(UserMetadataKey.Preferences)} and value #> '{privacy,suppression}' is not null)`;

export const landmarkDonorSignature = async (db: Kysely<DB>): Promise<string> => {
  const { rows } = await sql<{ donors: string; hash: string; rules: string }>`
    select count(*)::text as donors, ${ownerRulesHash} as rules, coalesce(sum(hashtextextended(row(
      donor.id, donor."ownerId", donor."libraryId", donor."fileCreatedAt", donor."dateAccuracy", donor.checksum,
      donor_exif.make, donor_exif.model, donor_exif.latitude, donor_exif.longitude,
      (select "producerModelKey" from smart_search where "assetId" = donor.id),
      (select "updatedAt" from smart_search_change where "assetId" = donor.id),
      array(select "landmarkId" from asset_landmark where "assetId" = donor.id and inference is null order by "landmarkId")
    )::text, 0)), 0)::text as hash
    from asset as donor
    inner join asset_exif as donor_exif on donor_exif."assetId" = donor.id
    where ${landmarkInferenceEligible('donor')}
      and donor_exif.latitude is not null and donor_exif.longitude is not null`.execute(db);
  return `${LANDMARK_INFERENCE_RULES}:${rows[0].donors}:${rows[0].hash}:${rows[0].rules}`;
};

/**
 * FL-2473: where `system_metadata` keeps what the last pass over the whole library was run against, and the photo an
 * unfinished one reached. Written here, not through `SystemMetadataKey`: a change to src/enum.ts needs the schema
 * catalog recaptured.
 */
const LANDMARK_PASS_STATE = 'landmark-inference-state';
/** `after`: the photo an unfinished pass reached ('' before the first). `since`: when the pass began. */
export type LandmarkPassState = { signature: string; after?: string; since?: string };
const passStateValue = ({ signature, after, since }: LandmarkPassState) =>
  sql`jsonb_strip_nulls(jsonb_build_object('signature', ${signature}::text, 'after', ${after ?? null}::text,
    'since', ${since ?? null}::text))`;

export const landmarkPassState = async (db: Kysely<DB>): Promise<LandmarkPassState | undefined> => {
  const { rows } = await sql<{ value: LandmarkPassState }>`
    select value from system_metadata where key = ${LANDMARK_PASS_STATE}`.execute(db);
  return rows[0]?.value;
};

/** A pass begins. With no state, forgets the last pass: the next one looks at every photo. */
export const setLandmarkPassState = async (db: Kysely<DB>, state?: LandmarkPassState): Promise<void> => {
  await (
    state
      ? sql`insert into system_metadata(key, value) values (${LANDMARK_PASS_STATE}, ${passStateValue(state)})
        on conflict (key) do update set value = excluded.value`
      : sql`delete from system_metadata where key = ${LANDMARK_PASS_STATE}`
  ).execute(db);
};

/**
 * A pass, known by its signature and when it began, records how far it has come or that it has finished, only
 * while the state is still its own: one forgotten meanwhile (landmarks switched off, every landmark matched again)
 * or replaced, also by a later pass against the same located photos, stays as it is.
 */
export const advanceLandmarkPass = async (
  db: Kysely<DB>,
  pass: { signature: string; since: string },
  state: LandmarkPassState,
): Promise<void> => {
  await sql`update system_metadata set value = ${passStateValue(state)}
    where key = ${LANDMARK_PASS_STATE} and value->>'signature' = ${pass.signature}
      and value->>'since' = ${pass.since}`.execute(db);
};

/**
 * Predictions are associations only: no EXIF, sidecars, originals or network requests are involved.
 * A pass over the whole library starts behind `pass.after` and names the last photo of each page it finishes. With
 * `pass.changedSince` it looks only at photos whose own row changed since then (out of the archive or the trash,
 * say): those no located photo's change and no metadata read would bring back.
 */
export const inferLandmarks = async (
  db: Kysely<DB>,
  assetId?: string,
  pass?: { after?: string; changedSince?: Date; onPage: (after: string) => Promise<void> },
): Promise<void> => {
  // Owners who have at least one eligible geotagged photo matched to a real landmark can donate places;
  // assets of other owners only need a per-asset transaction if that owner still has stale inferred rows to clear.
  const donorOwnerRows = await db
    .selectFrom('asset as donor')
    .innerJoin('asset_exif as donor_exif', 'donor_exif.assetId', 'donor.id')
    .innerJoin('asset_landmark as recorded', (join) =>
      join.onRef('recorded.assetId', '=', 'donor.id').on('recorded.inference', 'is', null),
    )
    .select('donor.ownerId')
    .where(landmarkInferenceEligible('donor'))
    .where('donor_exif.latitude', 'is not', null)
    .where('donor_exif.longitude', 'is not', null)
    .$if(!!assetId, (qb) =>
      qb
        .where('donor.ownerId', '=', (eb) => eb.selectFrom('asset').select('ownerId').where('id', '=', assetId!))
        .limit(1),
    )
    .distinct()
    .execute();
  const donorOwners = new Set(donorOwnerRows.map(({ ownerId }) => ownerId));

  const staleOwnerRows = await db
    .selectFrom('asset_landmark as inferred')
    .innerJoin('asset', 'asset.id', 'inferred.assetId')
    .select('asset.ownerId')
    .where('inferred.inference', 'is not', null)
    .$if(!!assetId, (qb) => qb.where('inferred.assetId', '=', assetId!).limit(1))
    .distinct()
    .execute();
  const staleOwners = new Set(staleOwnerRows.map(({ ownerId }) => ownerId));

  let after = pass?.after ?? '';
  for (;;) {
    jobSignal()?.throwIfAborted();
    const targets = await db
      .selectFrom('asset')
      .innerJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .select(['asset.id', 'asset.ownerId'])
      .where(landmarkInferenceEligible())
      .where(
        sql<boolean>`not coalesce(asset_exif."lockedProperties" && array['latitude','longitude']::varchar[], false)`,
      )
      .where(
        sql<boolean>`((asset_exif.latitude is null and asset_exif.longitude is null) or exists (
        select 1 from smart_search where "assetId" = asset.id and "producerModelKey" is not null
      ))`,
      )
      .$if(!!assetId, (qb) => qb.where('asset.id', '=', assetId!))
      .$if(!!after, (qb) => qb.where('asset.id', '>', after))
      // ponytail: no index on asset."updatedAt", so each page reads the asset table once (130 ms at 900,000
      // photos); asset_updateId_idx with a uuidv7 lower bound if that ever shows
      .$if(!!pass?.changedSince, (qb) => qb.where('asset.updatedAt', '>=', pass!.changedSince!))
      .orderBy('asset.id')
      .limit(100)
      .execute();
    for (const { id, ownerId } of targets) {
      jobSignal()?.throwIfAborted();
      if (donorOwners.has(ownerId) || staleOwners.has(ownerId)) {
        await inferOne(db, id);
      }
      advanceJobProgress(1);
    }
    if (targets.length < 100 || assetId) return;
    after = targets.at(-1)!.id;
    await pass?.onPage(after);
  }
};

const sameInferredLandmarks = (
  existing: Array<{ landmarkId: string; sourceAssetIds: string[] | null; inference: string | null }>,
  prediction: { landmarkIds: string[]; sourceAssetIds: string[]; inference: 'temporal' | 'visual' } | undefined,
): boolean => {
  if (!prediction) return existing.length === 0;
  if (existing.length !== prediction.landmarkIds.length) return false;
  const expectedSources = [...prediction.sourceAssetIds].toSorted().join(',');
  const expectedIds = [...prediction.landmarkIds].toSorted();
  const actualIds = existing.map(({ landmarkId }) => landmarkId).toSorted();
  if (expectedIds.some((id, index) => actualIds[index] !== id)) return false;
  return existing.every(
    (row) =>
      row.inference === prediction.inference &&
      row.sourceAssetIds !== null &&
      [...row.sourceAssetIds].toSorted().join(',') === expectedSources,
  );
};

const inferOne = async (db: Kysely<DB>, id: string): Promise<void> => {
  await db.transaction().execute(async (tx) => {
    // Serialise repeated startup, metadata and embedding followups for this item.
    const target = await tx
      .selectFrom('asset')
      .innerJoin('asset_exif', 'asset_exif.assetId', 'asset.id')
      .select([
        'asset.id',
        'asset.ownerId',
        'asset.libraryId',
        'asset.fileCreatedAt',
        'asset.dateAccuracy',
        'asset.checksum',
        'asset_exif.make',
        'asset_exif.model',
        'asset_exif.latitude',
        'asset_exif.longitude',
      ])
      .where('asset.id', '=', id)
      .where(landmarkInferenceEligible())
      .where(
        sql<boolean>`not coalesce(asset_exif."lockedProperties" && array['latitude','longitude']::varchar[], false)`,
      )
      .forUpdate('asset')
      .executeTakeFirst();
    if (!target) return;
    const existing = await tx
      .selectFrom('asset_landmark')
      .select(['landmarkId', 'sourceAssetIds', 'inference'])
      .where('assetId', '=', id)
      .where('inference', 'is not', null)
      .execute();

    let prediction: { landmarkIds: string[]; sourceAssetIds: string[]; inference: 'temporal' | 'visual' } | undefined;
    const donors = tx
      .selectFrom('asset as donor')
      .innerJoin('asset_exif as donor_exif', 'donor_exif.assetId', 'donor.id')
      .where('donor.ownerId', '=', target.ownerId)
      .where('donor.id', '!=', id)
      .where(landmarkInferenceEligible('donor'))
      .where('donor_exif.latitude', 'is not', null)
      .where('donor_exif.longitude', 'is not', null);

    // FL-936: a year or a decade is not a moment, so such a photo neither takes nor gives a place by time
    if (
      target.latitude === null &&
      target.longitude === null &&
      target.make?.trim() &&
      target.model?.trim() &&
      !target.dateAccuracy
    ) {
      // shortcut: camera identity uses owner/library/make/model; prefer serials when metadata extraction retains them.
      const nearby = donors
        .select(['donor.id', 'donor.fileCreatedAt as takenAt', 'donor_exif.latitude', 'donor_exif.longitude'])
        .where('donor.libraryId', target.libraryId === null ? 'is' : '=', target.libraryId)
        .where('donor_exif.make', '=', target.make)
        .where('donor_exif.model', '=', target.model)
        .where('donor.dateAccuracy', 'is', null)
        .where('donor.fileCreatedAt', '>=', new Date(target.fileCreatedAt.getTime() - LANDMARK_INFERENCE_WINDOW_MS))
        .where('donor.fileCreatedAt', '<=', new Date(target.fileCreatedAt.getTime() + LANDMARK_INFERENCE_WINDOW_MS))
        .$narrowType<{ latitude: number; longitude: number }>();
      const before = await nearby
        .where('donor.fileCreatedAt', '<=', target.fileCreatedAt)
        .orderBy('donor.fileCreatedAt', 'desc')
        .orderBy('donor.id')
        .limit(1)
        .execute();
      const after = await nearby
        .where('donor.fileCreatedAt', '>', target.fileCreatedAt)
        .orderBy('donor.fileCreatedAt')
        .orderBy('donor.id')
        .limit(1)
        .execute();
      const reference = selectTemporalReference([...before, ...after], target.fileCreatedAt);
      const conflict =
        reference &&
        (await nearby
          .where(
            sql<boolean>`earth_distance(
        ll_to_earth_public(donor_exif.latitude, donor_exif.longitude),
        ll_to_earth_public(${reference.latitude}, ${reference.longitude})) > 200`,
          )
          .limit(1)
          .executeTakeFirst());
      if (reference && !conflict) {
        const matches = await tx
          .selectFrom('asset_landmark')
          .select('landmarkId')
          .where('assetId', '=', reference.id)
          .where('inference', 'is', null)
          .execute();
        if (matches.length > 0)
          prediction = {
            landmarkIds: matches.map(({ landmarkId }) => landmarkId),
            sourceAssetIds: [reference.id],
            inference: 'temporal',
          };
      }
    }

    if (!prediction) {
      const embedding = await tx
        .selectFrom('smart_search')
        .select(['embedding', 'producerModelKey'])
        .where('assetId', '=', id)
        .where('producerModelKey', 'is not', null)
        .executeTakeFirst();
      if (embedding) {
        await sql`set local hnsw.ef_search = 100`.execute(tx);
        await sql`set local hnsw.iterative_scan = strict_order`.execute(tx);
        const nearest = donors
          .innerJoin('smart_search', 'smart_search.assetId', 'donor.id')
          .where('smart_search.producerModelKey', 'in', [...equivalentDesktopModelKeys(embedding.producerModelKey!)])
          .where('donor.checksum', '!=', target.checksum)
          .select(['donor.id', 'donor.checksum'])
          .select(sql<number>`smart_search.embedding <=> ${embedding.embedding}::vector`.as('distance'))
          .select(
            sql<
              string[]
            >`array(select "landmarkId" from asset_landmark where "assetId" = donor.id and inference is null order by "landmarkId")`.as(
              'landmarkIds',
            ),
          )
          .orderBy('distance')
          .orderBy('donor.id');
        // FL-2473: only the three closest different files count. Asked for twenty, the planner compared a photo
        // with every located photo in the library, on three processes, for owners holding a small share of them;
        // asked for three it walks the vector index. Twenty are for when two of the three are one file.
        let neighbours = await nearest.limit(3).execute();
        if (new Set(neighbours.map(({ checksum }) => checksum.toString('hex'))).size < neighbours.length) {
          neighbours = await nearest.limit(20).execute();
        }
        const seen = new Set<string>();
        const independent = neighbours.filter(({ checksum }) => {
          const key = checksum.toString('hex');
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
        const visual = selectVisualLandmarks(independent);
        if (visual) prediction = { ...visual, inference: 'visual' };
      }
    }
    if (sameInferredLandmarks(existing, prediction)) {
      return;
    }
    if (existing.length > 0) {
      await tx.deleteFrom('asset_landmark').where('assetId', '=', id).where('inference', 'is not', null).execute();
    }
    if (prediction) {
      jobSignal()?.throwIfAborted();
      const { sourceAssetIds, inference } = prediction;
      await tx
        .insertInto('asset_landmark')
        .values(prediction.landmarkIds.map((landmarkId) => ({ assetId: id, landmarkId, sourceAssetIds, inference })))
        .onConflict((oc) => oc.doNothing())
        .execute();
    }
  });
};
