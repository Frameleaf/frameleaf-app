import { type Kysely, sql } from 'kysely';
import type { DB } from 'src/schema/index.js';
import type { CaptureDetails } from 'src/utils/capture-details.js';
import { AssetFileType, AssetType, AssetVisibility } from 'src/enum.js';
import { CAMERA_DETAILS_STEP } from 'src/queue/processing-failure.js';
import { SAME_POSITION_DEGREES } from 'src/utils/capture-details.js';
import { lockAssetRowsForExif } from 'src/utils/database.js';
import { isLocked } from 'src/utils/locked.js';

/**
 * FL-2502: the details a scan before 1.4.14 read from an uploaded file and then left out of its row. No person can
 * edit any of them; altitude and direction belong to the position they were read with.
 */
const DETAIL_TYPES = {
  shutterCount: 'integer',
  focalLengthIn35mm: 'double precision',
  exposureCompensation: 'double precision',
  exposureProgram: 'text',
  meteringMode: 'text',
  flash: 'text',
  whiteBalance: 'text',
  sceneCaptureType: 'text',
  focusDistance: 'double precision',
  lensMake: 'text',
  lensSerialNumber: 'text',
  serialNumber: 'text',
  software: 'text',
  gpsSpeed: 'double precision',
  altitude: 'double precision',
  imageDirection: 'double precision',
} as const satisfies Partial<Record<keyof CaptureDetails, string>>;

type Detail = keyof typeof DETAIL_TYPES;
const DETAILS = Object.keys(DETAIL_TYPES) as Detail[];
const LOCATED: ReadonlySet<Detail> = new Set(['altitude', 'imageDirection']);

/**
 * Where `system_metadata` keeps how far the pass has come. Not a `SystemMetadataKey`: a change to src/enum.ts needs
 * the schema catalog recaptured. `since`: when the pass began; photos scanned later already have their details.
 */
const PASS_STATE = 'camera-details-state';
export type CameraDetailsPass = { since: string; afterId: string | null; done: boolean };

export type CameraDetailsCandidate = {
  id: string;
  originalPath: string;
  /** With `scannedAt`: whether this is still the file, and the scan, the photo had when it was picked. */
  checksum: Buffer;
  scannedAt: string;
  sidecarPath: string | null;
  /** Nights on which it could not be read. */
  attempts: number;
  /** In the Trash, or its library folder is not there. */
  isAway: boolean;
};

export type CameraDetailsRead = Pick<CameraDetailsCandidate, 'id' | 'checksum' | 'scannedAt'> &
  (
    | {
        result: 'read';
        details: Pick<CaptureDetails, Detail>;
        position: { latitude: number; longitude: number } | null;
      }
    /** `away`: tried again until it is back. `unreadable`: tried on `CAMERA_DETAILS_TRIES` nights. */
    | { result: 'away' | 'unreadable' }
  );

export const CAMERA_DETAILS_TRIES = 3;
/** Once a night, and not again in the run that could not read the file. */
const RETRY_AFTER = sql`interval '12 hours'`;

/** One condition: sixteen make the planner expect almost no rows, and read the whole table for each slice. */
const noDetails = sql`num_nonnulls(${sql.join(DETAILS.map((name) => sql`e.${sql.ref(name)}`))}) = 0`;

/**
 * A photo the older scan has read and whose details are all missing; or one whose location is locked, for which no
 * scan writes altitude and direction. The pictures behind Live Photos (hidden videos) have no page of their own.
 */
const needsDetails = (since: string) => sql<boolean>`(
  a.type in (${sql.lit(AssetType.Image)}, ${sql.lit(AssetType.Video)})
  and a.visibility <> ${sql.lit(AssetVisibility.Hidden)}
  and (
    (s."metadataExtractedAt" < ${since}::timestamptz and ${noDetails})
    or (s."metadataExtractedAt" is not null and 'latitude' = any(e."lockedProperties") and e.latitude is not null
      and e.altitude is null and e."imageDirection" is null)
  )
)`;

const isAway = sql<boolean>`(a."isOffline" or a."deletedAt" is not null)`;

const photos = sql`asset_exif e
  inner join asset_job_status s on s."assetId" = e."assetId"
  inner join asset a on a.id = e."assetId"`;

/**
 * Photos an earlier night could not read. Their markers are picked first, so that a few of them do not cost a walk
 * through the library. A Locked file may be encrypted, so one that was is tried again only after it has left Locked.
 */
const retryPhotos = sql`(
    select f."assetId" from asset_processing_failure f
    where f.step = ${sql.lit(CAMERA_DETAILS_STEP)} and f.attempts < ${sql.lit(CAMERA_DETAILS_TRIES)}
      and f."lastFailedAt" < now() - ${RETRY_AFTER} offset 0
  ) f
  inner join (${photos}) on e."assetId" = f."assetId" and not ${isAway} and not ${isLocked('a')}`;

export const cameraDetailsPass = async (db: Kysely<DB>): Promise<CameraDetailsPass | undefined> => {
  const { rows } = await sql<{ value: CameraDetailsPass }>`
    select value from system_metadata where key = ${PASS_STATE}`.execute(db);
  return rows[0]?.value;
};

export const startCameraDetailsPass = async (db: Kysely<DB>): Promise<CameraDetailsPass> => {
  const state: CameraDetailsPass = { since: new Date().toISOString(), afterId: null, done: false };
  await sql`insert into system_metadata(key, value) values (${PASS_STATE}, ${JSON.stringify(state)}::text::jsonb)
    on conflict (key) do nothing`.execute(db);
  return (await cameraDetailsPass(db)) ?? state;
};

/** `asset_exif` leads and carries the cursor: its columns decide. The next photos after `afterId`, in id order; with `retries`, those an earlier night could not read. */
export const cameraDetailsSlice = async (
  db: Kysely<DB>,
  { since, afterId, retries, limit }: { since: string; afterId: string | null; retries: boolean; limit: number },
): Promise<CameraDetailsCandidate[]> => {
  const { rows } = await sql<CameraDetailsCandidate>`
    select a.id, a."originalPath", a.checksum, s."metadataExtractedAt"::text as "scannedAt",
      ${isAway} as "isAway",
      coalesce((select f.attempts from asset_processing_failure f
        where f."assetId" = a.id and f.step = ${sql.lit(CAMERA_DETAILS_STEP)}), 0) as attempts,
      (select file.path from asset_file file
        where file."assetId" = a.id and file.type = ${sql.lit(AssetFileType.Sidecar)} limit 1) as "sidecarPath"
    from ${retries ? retryPhotos : photos}
    where ${needsDetails(since)}
      ${afterId ? sql`and e."assetId" > ${afterId}::uuid` : sql``}
    order by e."assetId" limit ${limit}`.execute(db);
  return rows;
};

export const hasCameraDetailsRetries = async (db: Kysely<DB>, since: string): Promise<boolean> => {
  const { rows } = await sql<{ due: boolean }>`
    select exists (select 1 from ${retryPhotos} where ${needsDetails(since)}) as due`.execute(db);
  return rows[0].due;
};

/** Text as jsonb takes it: a file may hold a NUL, or a letter cut in half. */
const storable = (value: string | number | null) =>
  typeof value === 'string' ? value.replaceAll('\0', '').toWellFormed() : value;

/**
 * Writes what a slice read, what it could not read, and how far the pass has come, all or nothing. A photo that got
 * another file or was scanned meanwhile keeps what it has, and is looked at again on a later night. Its path may
 * change: moving a file does not change what is in it, and a file of an external library has its path as checksum.
 */
export const saveCameraDetails = async (
  db: Kysely<DB>,
  reads: CameraDetailsRead[],
  progress?: Pick<CameraDetailsPass, 'afterId' | 'done'>,
): Promise<void> => {
  await db.transaction().execute(async (tx) => {
    await lockAssetRowsForExif(
      tx,
      reads.map(({ id }) => id),
    );
    const { rows } = await sql<{ id: string }>`
      select a.id from asset a inner join asset_job_status s on s."assetId" = a.id
      inner join unnest(${reads.map(({ id }) => id)}::uuid[], ${reads.map(({ checksum }) => checksum.toString('hex'))}::text[],
        ${reads.map(({ scannedAt }) => scannedAt)}::timestamptz[]) r(id, checksum, "scannedAt") on r.id = a.id
      where encode(a.checksum, 'hex') = r.checksum and s."metadataExtractedAt" = r."scannedAt"`.execute(tx);
    const same = new Set(rows.map(({ id }) => id));
    const found = reads.flatMap((read) =>
      read.result === 'read' && same.has(read.id) && DETAILS.some((name) => read.details[name] !== null)
        ? [
            {
              id: read.id,
              readLatitude: read.position?.latitude ?? null,
              readLongitude: read.position?.longitude ?? null,
              ...Object.fromEntries(DETAILS.map((name) => [name, storable(read.details[name])])),
            },
          ]
        : [],
    );
    const done = reads.filter(({ id, result }) => result === 'read' && same.has(id)).map(({ id }) => id);
    const failed = reads
      .filter(({ id }) => !done.includes(id))
      .map(({ id, result }) => ({ id, result: same.has(id) ? result : 'changed' }));

    if (found.length > 0) {
      // the position is compared here, not when the slice was picked: the photo may have been moved while it was read
      const samePosition = sql`case when r."readLatitude" is null
        then e.latitude is null and e.longitude is null and not coalesce('latitude' = any(e."lockedProperties"), false)
        else coalesce(abs(e.latitude - r."readLatitude") < ${SAME_POSITION_DEGREES}::float8
          and abs(e.longitude - r."readLongitude") < ${SAME_POSITION_DEGREES}::float8, false) end`;
      const value = (name: Detail) =>
        LOCATED.has(name) ? sql`case when ${samePosition} then r.${sql.ref(name)} end` : sql`r.${sql.ref(name)}`;
      await sql`
        update asset_exif e set ${sql.join(
          DETAILS.map((name) => sql`${sql.ref(name)} = coalesce(e.${sql.ref(name)}, ${value(name)})`),
        )}
        from jsonb_to_recordset(${JSON.stringify(found)}::text::jsonb) as r(
          id uuid, "readLatitude" double precision, "readLongitude" double precision,
          ${sql.join(DETAILS.map((name) => sql`${sql.ref(name)} ${sql.raw(DETAIL_TYPES[name])}`))})
        where e."assetId" = r.id and (${sql.join(
          DETAILS.map((name) => sql`(e.${sql.ref(name)} is null and ${value(name)} is not null)`),
          sql` or `,
        )})`.execute(tx);
    }
    if (failed.length > 0) {
      await sql`
        insert into asset_processing_failure as f ("assetId", step, attempts, "lastError", "lastFailedAt")
        select a.id, ${CAMERA_DETAILS_STEP}, (r.result = 'unreadable')::int, r.result, now()
        from unnest(${failed.map(({ id }) => id)}::uuid[], ${failed.map(({ result }) => result)}::text[]) r(id, result)
        inner join asset a on a.id = r.id
        order by a.id
        on conflict ("assetId", step) do update set attempts = f.attempts + excluded.attempts,
          "lastError" = excluded."lastError", "lastFailedAt" = excluded."lastFailedAt"`.execute(tx);
    }
    if (done.length > 0) {
      await sql`delete from asset_processing_failure
        where step = ${CAMERA_DETAILS_STEP} and "assetId" = any(${done}::uuid[])`.execute(tx);
    }
    if (progress) {
      // never back: a second run of the pass may be behind the first
      await sql`update system_metadata set value = value || jsonb_build_object(
          'afterId', ${progress.afterId}::text, 'done', ${progress.done}::boolean)
        where key = ${PASS_STATE} and not (value->>'done')::boolean
          and (value->>'afterId' is null or (value->>'afterId')::uuid <= ${progress.afterId}::uuid)`.execute(tx);
    }
  });
};
