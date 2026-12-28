import { Injectable } from '@nestjs/common';
import { Kysely, Updateable, sql } from 'kysely';
import { DateTime } from 'luxon';
import { InjectKysely } from 'nestjs-kysely';
import { randomUUID } from 'node:crypto';
import { LockableProperty, placeProperties } from 'src/database.js';
import { AssetLockReason, AssetVisibility } from 'src/enum.js';
import { AssetLocalEffectRepository } from 'src/repositories/asset-local-effect.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { TagRepository } from 'src/repositories/tag.repository.js';
import { DB } from 'src/schema/index.js';
import { ICloudLocation, ICloudPhotoDetails, iCloudPhotoDetails } from 'src/utils/icloud-records.js';
import { iCloudTargetAssetId } from 'src/utils/icloud-successor.js';
import { sortMediaKinds } from 'src/utils/media-kinds.js';
import { normalizeTagValue, upsertTags } from 'src/utils/tag.js';

type Values = {
  isFavorite?: boolean;
  isHidden?: boolean;
  fileCreatedAt?: string;
  /** FL-1289: kinds from iCloud's smart albums, added to the file's own (never removing any). */
  mediaKinds?: string[];
  /** FL-1953: read from the resource's `assetFields` (caption, location, time zone, keywords, rating). */
  details?: ICloudPhotoDetails;
};
type Detail = 'description' | 'location' | 'timeZone' | 'rating';
type Baseline = {
  /** The photo `applied` was written to (FL-1958); absent on older baselines, which were the mapped photo's. */
  assetId?: string;
  signature: string;
  updatedAt: string;
  source: Values;
  applied: {
    isFavorite?: boolean;
    visibility?: AssetVisibility;
    fileCreatedAt?: string;
    description?: string | null;
    location?: ICloudLocation | null;
    timeZone?: string | null;
    rating?: number | null;
    keywords?: string[];
  };
  overridden: string[];
  status: 'applied' | 'needs-review';
  reason?: string;
};
type Candidate = {
  id: string;
  /** The photo changes go to: the mapped one, or its live successor after a duplicate merge (FL-1958). */
  assetId: string;
  /** The photo the item maps to; the source family and its baseline stay keyed on it. */
  mappedAssetId: string;
  signature: string;
  previous?: Baseline;
};
type Target = {
  isFavorite: boolean;
  visibility: AssetVisibility;
  fileCreatedAt: Date;
  timeZone: string | null;
  lockedProperties: string[] | null;
  mediaKinds: string[] | null;
  description: string;
  latitude: number | null;
  longitude: number | null;
  rating: number | null;
};
// jsonb reorders object keys, so a location compares as a pair
const comparable = (value: unknown) =>
  JSON.stringify(
    typeof value === 'object' && value !== null && 'latitude' in value && 'longitude' in value
      ? [value.latitude, value.longitude]
      : (value ?? null),
  );
/**
 * Whether the asset already shows iCloud's value: a location within about 10 cm (iCloud's doubles and the
 * file's or sidecar's GPS differ in the last bits), and a named zone with the same offset at the capture
 * time (Europe/Paris is UTC+2 in summer, and keeps its daylight saving).
 */
const equivalent = (key: Detail, current: unknown, value: unknown, at: Date) => {
  if (key === 'location' && current && value) {
    const [left, right] = [current, value] as ICloudLocation[];
    return Math.abs(left.latitude - right.latitude) <= 1e-6 && Math.abs(left.longitude - right.longitude) <= 1e-6;
  }
  if (key === 'timeZone' && typeof current === 'string' && typeof value === 'string' && current !== value) {
    const offset = (zone: string) => DateTime.fromJSDate(at).setZone(zone).offset;
    return offset(current) === offset(value);
  }
  return comparable(current) === comparable(value);
};
const detailLocks: Record<Detail, LockableProperty[]> = {
  description: ['description'],
  location: ['latitude', 'longitude'],
  timeZone: ['timeZone'],
  rating: ['rating'],
};
@Injectable()
export class ICloudMetadataRepository {
  constructor(
    @InjectKysely()
    private readonly db: Kysely<DB>,
  ) {}
  private candidate(db: Kysely<DB>, connectionId: string, ownerId: string, assetId?: string, after?: string) {
    // The photo is computed per item, so `a.id` alone reads every item of the account, once per photo processed. It is
    // always one of these two columns, and both are indexed.
    const byAsset = assetId
      ? sql`AND a.id=${assetId}::uuid AND (r."assetId"=${assetId}::uuid OR r.source#>>'{_sync,successor,assetId}'=${assetId}::uuid::text)`
      : // FL-2472: with neither, every settled photo's signature is worked out on the way to the first that is not
        after
        ? sql`AND r."assetId">${after}::uuid`
        : sql``;
    return sql<Candidate>`SELECT DISTINCT ON (r."assetId") r.id,a.id AS "assetId",r."assetId" AS "mappedAssetId",version.signature,baseline.previous
      FROM public.icloud_resource r JOIN asset a ON a.id=${iCloudTargetAssetId('r')}
      JOIN asset_job_status jobs ON jobs."assetId"=a.id AND jobs."metadataExtractedAt" IS NOT NULL
      CROSS JOIN LATERAL (SELECT md5(coalesce(string_agg(jsonb_build_object('id',s.id,'favorite',s.source->'isFavorite','hidden',s.source->'isHidden','date',s.source->'fileCreatedAt','kinds',s.source->'mediaKinds','fields',s.source->'assetFields')::text,',' ORDER BY s.id),'') || jobs."metadataExtractedAt"::text) signature
        FROM public.icloud_resource s WHERE s."auditRequestId" IS NULL AND s."ownerId"=${ownerId}::uuid AND s."assetId"=r."assetId"
        AND coalesce((s.source->>'current')::boolean,true) AND s.role NOT IN ('motion','edited-motion') AND s.status IN ('committed','finalized','reused')) version
      LEFT JOIN LATERAL (SELECT s.source#>'{_sync,metadata}' previous FROM public.icloud_resource s
        WHERE s."auditRequestId" IS NULL AND s."ownerId"=${ownerId}::uuid AND s."assetId"=r."assetId" AND s.source#>'{_sync,metadata}' IS NOT NULL
        ORDER BY s.source#>>'{_sync,metadata,updatedAt}' DESC,s.id LIMIT 1) baseline ON true
      WHERE r."auditRequestId" IS NULL AND r."connectionId"=${connectionId}::uuid AND r."ownerId"=${ownerId}::uuid AND a."ownerId"=${ownerId}::uuid
        AND a."deletedAt" IS NULL AND r.role NOT IN ('motion','edited-motion') AND coalesce((r.source->>'current')::boolean,true)
        AND r.status IN ('committed','finalized','reused')
        AND (baseline.previous->>'signature' IS DISTINCT FROM version.signature
          OR coalesce(baseline.previous->>'assetId',r."assetId"::text)<>a.id::text)
        AND (a.id=r."assetId" OR NOT EXISTS (SELECT 1 FROM public.icloud_resource o WHERE o."assetId"=a.id
          AND o."ownerId"=${ownerId}::uuid AND o."auditRequestId" IS NULL AND o.role NOT IN ('motion','edited-motion')))
        ${byAsset}
      ORDER BY r."assetId",r.id LIMIT 1`
      .execute(db)
      .then(({ rows }) => rows[0]);
  }
  /**
   * One destination asset per transaction; at most 100 source descriptors are inspected. The ids of
   * any assets it locks (FL-34) are added to `locked`, for the caller's follow-up once it commits.
   * A caller settling many passes the same `cursor` each time (FL-2472): the photo settled is noted in it and the
   * next call looks behind that one, answering false without the look that says whether more is left. All is
   * settled only when a look from the first photo finds nothing.
   */
  async reconcile(
    connectionId: string,
    ownerId: string,
    assetId?: string,
    locked: string[] = [],
    relocated: string[] = [],
    cursor?: { after?: string },
  ): Promise<boolean> {
    const committedLocks: string[] = [];
    const committedRelocations: string[] = [];
    let settled = '';
    const complete = await this.db.transaction().execute(async (db) => {
      // Owner FKs are acquired before asset rows, matching owner deletion's lock order.
      const owner = await db.selectFrom('user').select('id').where('id', '=', ownerId).forKeyShare().executeTakeFirst();
      if (!owner) return true;
      // Only keeps the connection from being forgotten meanwhile. The photo's own lock below orders the work on it, so
      // every photo's job, the listing and the album sync go on side by side (FL-2209).
      const connection =
        await sql`SELECT id FROM public.icloud_connection WHERE id=${connectionId}::uuid AND "ownerId"=${ownerId}::uuid AND state='connected' FOR KEY SHARE`.execute(
          db,
        );
      if (connection.rows.length === 0) {
        return true;
      }
      let candidate = await this.candidate(db, connectionId, ownerId, assetId, cursor?.after);
      if (!candidate && cursor?.after) {
        // none behind the last one: a photo before it may have changed since the run passed it
        cursor.after = undefined;
        candidate = await this.candidate(db, connectionId, ownerId, assetId);
      }
      if (!candidate) {
        return true;
      }
      const found = candidate.mappedAssetId;
      await sql`SELECT pg_advisory_xact_lock(-1,hashtext(${candidate.assetId})::int)`.execute(db);
      candidate = await this.candidate(db, connectionId, ownerId, candidate.assetId);
      // the wait may have been long, and disconnecting does not wait for this job
      const connected =
        await sql`SELECT 1 FROM public.icloud_connection WHERE id=${connectionId}::uuid AND state='connected'`.execute(
          db,
        );
      if (!candidate && cursor && connected.rows.length > 0) {
        // settled by the photo's own job while this waited for its lock: the ones behind it still wait
        settled = found;
        return false;
      }
      if (!candidate || connected.rows.length === 0) {
        return true;
      }
      const { rows: resources } = await sql<{
        source: Values & { assetFields?: unknown };
      }>`SELECT source FROM public.icloud_resource WHERE "ownerId"=${ownerId}::uuid AND "assetId"=${candidate.mappedAssetId}::uuid
        AND "auditRequestId" IS NULL AND coalesce((source->>'current')::boolean,true) AND role NOT IN ('motion','edited-motion') AND status IN ('committed','finalized','reused') ORDER BY id LIMIT 101`.execute(
        db,
      );
      let lockTargets = [candidate.assetId];
      if (resources.some(({ source }) => source.isHidden === true)) {
        // Unpaired Live Photo motions (including pairs refused by relations) must be locked alongside their
        // hidden still so hidden iCloud motion videos never stay visible in Timeline.
        const { rows: companionRows } = await sql<{ assetId: string }>`
          SELECT DISTINCT a.id AS "assetId" FROM public.icloud_resource m
          JOIN asset a ON a.id=${iCloudTargetAssetId('m')} AND a."ownerId"=${ownerId}::uuid AND a."deletedAt" IS NULL
          WHERE m."connectionId"=${connectionId}::uuid AND m."ownerId"=${ownerId}::uuid AND m."auditRequestId" IS NULL
            AND m.role IN ('motion','edited-motion') AND m."assetId" IS NOT NULL
            AND coalesce((m.source->>'current')::boolean,true)
            AND m.status IN ('committed','finalized','reused')
            AND EXISTS (
              SELECT 1 FROM public.icloud_resource s
              WHERE s."connectionId"=m."connectionId" AND s."ownerId"=${ownerId}::uuid AND s."auditRequestId" IS NULL
                AND s."assetId"=${candidate.mappedAssetId}::uuid AND s."libraryKey"=m."libraryKey"
                AND s."sourceAssetId"=m."sourceAssetId" AND coalesce((s.source->>'current')::boolean,true)
            )
          ORDER BY a.id LIMIT 100`.execute(db);
        lockTargets = [...new Set([candidate.assetId, ...companionRows.map((row) => row.assetId)])];
        // locking it locks its whole stack and live photo: their rows in id order before its own, as two hidden
        // photos of one stack can be read at once
        await new AssetRepository(db).lockGroupRows(lockTargets, db);
      }
      const target =
        await sql<Target>`SELECT a."isFavorite",a.visibility,a."fileCreatedAt",e."timeZone",e."lockedProperties",e."mediaKinds",
        coalesce(e.description,'') description,e.latitude,e.longitude,e.rating FROM asset a
        LEFT JOIN asset_exif e ON e."assetId"=a.id WHERE a.id=${candidate.assetId}::uuid AND a."ownerId"=${ownerId}::uuid AND a."deletedAt" IS NULL FOR NO KEY UPDATE OF a`
          .execute(db)
          .then(({ rows }) => rows[0]);
      if (!target) {
        return false;
      }
      // What was applied to another photo (before or after a merge, FL-1958) says nothing about this one;
      // what the owner kept for themselves still stands.
      const previous =
        candidate.previous && (candidate.previous.assetId ?? candidate.mappedAssetId) !== candidate.assetId
          ? { ...candidate.previous, source: {}, applied: {} }
          : candidate.previous;
      const own = candidate.assetId === candidate.mappedAssetId;
      const state: Baseline = {
        assetId: candidate.assetId,
        signature: candidate.signature,
        updatedAt: new Date().toISOString(),
        source: {},
        applied: { ...previous?.applied },
        overridden: [...(previous?.overridden ?? [])],
        status: 'applied',
      };
      if (resources.length > 100) {
        state.status = 'needs-review';
        state.reason = 'source_metadata_family_too_large';
      } else {
        for (const key of ['isFavorite', 'isHidden', 'fileCreatedAt'] as const) {
          const values = resources.map(({ source }) => source[key]).filter((value) => value !== undefined);
          const distinct = new Set(values);
          if (distinct.size > 1) {
            state.status = 'needs-review';
            state.reason = 'source_metadata_conflict';
            state.overridden.push(key);
          } else if (values.length > 0) {
            Object.assign(state.source, { [key]: values[0] });
          }
        }
        const details = resources
          .map(({ source }) => iCloudPhotoDetails(source.assetFields))
          .filter((value) => value !== undefined);
        if (details.length > 0) {
          // like the values above, a detail the source copies disagree on is left for review; the rest apply
          for (const key of [...(Object.keys(detailLocks) as Detail[]), 'keywords'] as const) {
            const values = details.map((value) =>
              key === 'keywords' ? JSON.stringify(value.keywords.toSorted()) : comparable(value[key]),
            );
            if (new Set(values).size > 1) {
              state.status = 'needs-review';
              state.reason = 'source_metadata_conflict';
              state.overridden.push(key);
            }
          }
          state.source.details = details[0];
          if (await this.applyDetails(db, ownerId, candidate.assetId, target, details[0], previous, state)) {
            committedRelocations.push(candidate.assetId);
          }
        }
        // Extraction rewrites mediaKinds from the file and bumps the signature, so this runs again after it.
        const smartKinds = sortMediaKinds(resources.flatMap(({ source }) => source.mediaKinds ?? []));
        if (smartKinds.length > 0) {
          state.source.mediaKinds = smartKinds;
          const current = target.mediaKinds ?? [];
          if (smartKinds.some((kind) => !current.includes(kind))) {
            await db
              .updateTable('asset_exif')
              .set({ mediaKinds: sortMediaKinds([...current, ...smartKinds]) })
              .where('assetId', '=', candidate.assetId)
              .execute();
          }
        }
        const favorite = state.source.isFavorite;
        if (typeof favorite === 'boolean' && !state.overridden.includes('isFavorite')) {
          const prior = previous?.applied.isFavorite;
          if (prior === undefined ? !target.isFavorite || favorite : target.isFavorite === prior) {
            // a successor's baseline can be the value the kept photo already had: only a change iCloud made moves it
            if (own || favorite !== previous?.source.isFavorite) {
              await db
                .updateTable('asset')
                .set({ isFavorite: favorite })
                .where('id', '=', candidate.assetId)
                .where('ownerId', '=', ownerId)
                .execute();
              state.applied.isFavorite = favorite;
            }
          } else if (prior === undefined && !own) {
            // a kept photo the merge made a favourite: later iCloud changes still follow
            state.applied.isFavorite = target.isFavorite;
          } else {
            state.overridden.push('isFavorite');
          }
        }
        // Apple Hidden is private. Immich Hidden is reserved for motion companions;
        // tighten to Locked (FL-34: a lock record, never a stored visibility) and never
        // automatically remove a destination privacy choice.
        if (
          state.source.isHidden === true &&
          target.visibility === AssetVisibility.Timeline &&
          !state.overridden.includes('isHidden')
        ) {
          if (previous?.applied.visibility === undefined) {
            // the lock also releases every cover, featured photo and face thumbnail it was (FL-53)
            const newlyLocked = await new AssetRepository(db).lock(lockTargets, AssetLockReason.Marked, null);
            const effects = new AssetLocalEffectRepository(db);
            for (let offset = 0; offset < newlyLocked.length; offset += 100) {
              const lockedCascade = await AssetLocalEffectRepository.selectLockedAdmissions(
                db,
                newlyLocked.slice(offset, offset + 100),
              );
              await effects.append(db, ownerId, randomUUID(), {
                origin: { kind: 'lock' },
                assets: [],
                stacks: [],
                lockedCascade,
              });
            }
            committedLocks.push(...newlyLocked);
            state.applied.visibility = AssetVisibility.Locked;
          } else {
            state.overridden.push('isHidden');
          }
        }
        const date = state.source.fileCreatedAt;
        if (typeof date === 'string' && !state.overridden.includes('fileCreatedAt')) {
          const parsed = DateTime.fromISO(date, { setZone: true });
          const locked = target.lockedProperties?.includes('dateTimeOriginal');
          if (parsed.isValid && !locked) {
            const prior = previous?.applied.fileCreatedAt;
            // Extraction can reset unlocked date columns; user date edits take the
            // native dateTimeOriginal lock. An existing provenance override persists.
            const extractedAgain = previous?.source.fileCreatedAt === date;
            // A successor is another file (FL-1958): its date stays its own, and isn't an owner override.
            if (own && (!prior || target.fileCreatedAt.toISOString() === prior || extractedAgain)) {
              const utc = parsed.toUTC().toJSDate();
              await new AssetRepository(db).upsertExif({
                exif: { assetId: candidate.assetId, dateTimeOriginal: utc },
                lockedPropertiesBehavior: 'skip',
              });
              const local = target.timeZone ? parsed.setZone(target.timeZone) : parsed;
              await db
                .updateTable('asset')
                .set({ fileCreatedAt: utc, localDateTime: local.setZone('UTC', { keepLocalTime: true }).toJSDate() })
                .where('id', '=', candidate.assetId)
                .where('ownerId', '=', ownerId)
                .execute();
              state.applied.fileCreatedAt = utc.toISOString();
            } else if (own) {
              state.overridden.push('fileCreatedAt');
            }
          } else if (locked) {
            state.overridden.push('fileCreatedAt');
          }
        }
      }
      state.overridden = [...new Set(state.overridden)];
      await sql`UPDATE public.icloud_resource SET source=jsonb_set(source,'{_sync}',coalesce(source->'_sync','{}') || jsonb_build_object('metadata',${state}::jsonb)) WHERE id=${candidate.id}::uuid AND "ownerId"=${ownerId}::uuid`.execute(
        db,
      );
      if (!cursor) {
        return !(await this.candidate(db, connectionId, ownerId, assetId));
      }
      settled = found;
      return false;
    });
    if (cursor && settled) {
      cursor.after = settled;
    }
    locked.push(...committedLocks);
    relocated.push(...committedRelocations);
    return complete;
  }

  /**
   * FL-1953: the details set in Apple Photos, each under the rule the other values follow: iCloud's value
   * goes in while the asset still shows what was last applied (or, the first time, while the owner hasn't
   * locked it); once the owner changes it in Frameleaf it is theirs. An applied value is locked, so a
   * metadata read keeps it rather than taking the file's. Keywords become tags: only the ones iCloud
   * added since the last pass are added, and only the ones it dropped are removed. Returns whether the
   * place needs naming again from a new location.
   */
  private async applyDetails(
    db: Kysely<DB>,
    ownerId: string,
    assetId: string,
    target: Target,
    details: ICloudPhotoDetails,
    previous: Baseline | undefined,
    state: Baseline,
  ): Promise<boolean> {
    const current: Record<Detail, unknown> = {
      description: target.description || null,
      location:
        target.latitude === null || target.longitude === null
          ? null
          : { latitude: target.latitude, longitude: target.longitude },
      timeZone: target.timeZone,
      rating: target.rating || null,
    };
    // zones are compared at the capture time iCloud gives, when it gives one (the asset's may be the file's)
    const sourceDate = state.source.fileCreatedAt ? new Date(state.source.fileCreatedAt) : undefined;
    const capturedAt = sourceDate && !Number.isNaN(sourceDate.getTime()) ? sourceDate : target.fileCreatedAt;
    const changes: Updateable<DB['asset_exif']> = {};
    const locks: LockableProperty[] = [];
    let moved = false;
    for (const key of Object.keys(detailLocks) as Detail[]) {
      const value = details[key];
      const prior = previous?.applied[key];
      const locked = detailLocks[key].some((property) => target.lockedProperties?.includes(property));
      const matches = equivalent(key, current[key], value, capturedAt);
      if (state.overridden.includes(key) || (prior === undefined && value === null)) {
        continue;
      }
      // The first time, a lock is the owner's. So may be a caption or rating already on the photo: the
      // sidecar write releases those locks, so one typed before this sync is no longer marked.
      const userOwned =
        prior === undefined
          ? !matches && (locked || ((key === 'description' || key === 'rating') && current[key] !== null))
          : !equivalent(key, current[key], prior, capturedAt);
      if (userOwned) {
        state.overridden.push(key);
        continue;
      }
      // recorded as the asset shows it, so the next pass compares like with like
      Object.assign(state.applied, { [key]: matches ? current[key] : value });
      if (matches) {
        // locked even when unchanged, so a later metadata read can't swap it for the file's value
        if (!locked) {
          locks.push(...detailLocks[key]);
        }
        continue;
      }
      locks.push(...detailLocks[key]);
      switch (key) {
        case 'location': {
          moved = true;
          changes.latitude = details.location?.latitude ?? null;
          changes.longitude = details.location?.longitude ?? null;
          changes.altitude = changes.imageDirection = null;
          break;
        }
        case 'description': {
          changes.description = details.description ?? '';
          break;
        }
        case 'timeZone': {
          changes.timeZone = details.timeZone;
          break;
        }
        case 'rating': {
          changes.rating = details.rating;
          break;
        }
      }
    }
    const relocated = moved && placeProperties.every((property) => !target.lockedProperties?.includes(property));
    if (relocated) {
      // the place is named again from the new spot by the metadata read the caller queues
      changes.city = changes.state = changes.country = null;
    }
    if (locks.length > 0) {
      await db
        .updateTable('asset_exif')
        .set({
          ...changes,
          lockedProperties: sql<
            LockableProperty[]
          >`array(select distinct unnest(coalesce("lockedProperties",'{}') || ${locks}::character varying[]))`,
        })
        .where('assetId', '=', assetId)
        .execute();
    }
    const zone = changes.timeZone;
    if (zone) {
      // the capture time stays; its local time follows the zone
      target.timeZone = zone;
      const local = DateTime.fromJSDate(target.fileCreatedAt).setZone(zone);
      if (local.isValid) {
        await db
          .updateTable('asset')
          .set({ localDateTime: local.setZone('UTC', { keepLocalTime: true }).toJSDate() })
          .where('id', '=', assetId)
          .where('ownerId', '=', ownerId)
          .execute();
      }
    }

    if (state.overridden.includes('keywords')) {
      return relocated;
    }
    const prior = previous?.applied.keywords ?? [];
    const added = details.keywords.filter((keyword) => !prior.includes(keyword));
    // once the owner has edited this photo's tags, a keyword dropped in Photos leaves its tag in place,
    // since the owner may have chosen that tag too
    const removed = target.lockedProperties?.includes('tags')
      ? []
      : prior.filter((keyword) => !details.keywords.includes(keyword));
    const tags = new TagRepository(db, LoggingRepository.create(ICloudMetadataRepository.name));
    if (added.length > 0) {
      const results = await upsertTags(tags, { userId: ownerId, tags: added });
      await tags.upsertAssetIds(results.map((tag) => ({ tagId: tag.id, assetId })));
    }
    await tags.removeAssetTagValues(
      assetId,
      ownerId,
      removed.map((keyword) => normalizeTagValue(keyword)),
    );
    state.applied.keywords = details.keywords;
    return relocated;
  }
  /** Returns the ids of the assets it locked (FL-34). */
  async afterExtraction(
    assetId: string,
    ownerId: string,
    locked: string[] = [],
    relocated: string[] = [],
  ): Promise<string[]> {
    const { rows } = await sql<{
      connectionId: string;
    }>`SELECT DISTINCT r."connectionId" FROM public.icloud_resource r
      JOIN public.icloud_connection c ON c.id=r."connectionId" WHERE r."auditRequestId" IS NULL AND r."assetId"=${assetId}::uuid AND r."ownerId"=${ownerId}::uuid
      AND c."ownerId"=${ownerId}::uuid AND c.state='connected' AND r.role NOT IN ('motion','edited-motion') LIMIT 100`.execute(
      this.db,
    );
    for (const { connectionId } of rows) {
      await this.reconcile(connectionId, ownerId, assetId, locked, relocated);
    }
    return locked;
  }
}
