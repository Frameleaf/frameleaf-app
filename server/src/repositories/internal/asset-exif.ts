import { type ExpressionBuilder, type Insertable, type Kysely, type Transaction, type Updateable, sql } from 'kysely';
import type { LockableProperty } from 'src/database.js';
import type { DB } from 'src/schema/index.js';
import type { AssetAudioTable, AssetKeyframeTable, AssetVideoTable } from 'src/schema/tables/asset-av.table.js';
import type { AssetExifTable } from 'src/schema/tables/asset-exif.table.js';
import type { CameraIdentification } from 'src/utils/camera-identification.js';
import { anyUuid, lockAssetRowsForExif, removeUndefinedKeys } from 'src/utils/database.js';

export type UpsertExifOptions = {
  cameraEvidence?: CameraIdentification;
  exif: Insertable<AssetExifTable>;
  audio?: Insertable<AssetAudioTable>;
  video?: Insertable<AssetVideoTable>;
  keyframes?: Insertable<AssetKeyframeTable>;
  lockedPropertiesBehavior: 'override' | 'append' | 'skip';
  expectedUpdateId?: string | null;
};

export const distinctLocked = <T extends LockableProperty[] | null>(
  eb: ExpressionBuilder<DB, 'asset_exif'>,
  columns: T,
) => sql<T>`nullif(array(select distinct unnest(${eb.ref('asset_exif.lockedProperties')} || ${columns})), '{}')`;

const DATE_LOCK_LIST = ['dateTimeOriginal', 'timeZone'] as const;
const DATE_LOCK_PROPERTIES = new Set<LockableProperty>(DATE_LOCK_LIST);

const dateLocksOf = (properties?: readonly LockableProperty[] | null): ('dateTimeOriginal' | 'timeZone')[] => [
  ...new Set(
    (properties ?? []).filter((property): property is 'dateTimeOriginal' | 'timeZone' =>
      DATE_LOCK_PROPERTIES.has(property),
    ),
  ),
];

/**
 * Settles pending undo date locks on already-undone Date Doctor items once those date/zone locks
 * are explicitly written by hand or released by sidecar completion, leaving unrelated EXIF edits
 * (such as description or rating changes) untouched.
 */
const settleUndoneDateLocks = async (
  db: Kysely<DB>,
  assetIds: readonly string[],
  locks: readonly ('dateTimeOriginal' | 'timeZone')[],
): Promise<void> => {
  if (assetIds.length === 0 || locks.length === 0) {
    return;
  }
  const lockList = [...locks];
  await sql`
    update date_fix_item
    set "previousLocks" = array(select distinct unnest(date_fix_item."previousLocks" || ${lockList}::varchar[]))
    from date_fix_batch
    where date_fix_batch.id = date_fix_item."batchId"
      and date_fix_batch."undoneAt" is not null
      and date_fix_item."assetId" = any(${[...assetIds]}::uuid[])
      and not (date_fix_item."previousLocks" @> ${lockList}::varchar[])
  `.execute(db);
};

const withOptionalAvUpserts = (
  base: Kysely<DB>,
  { audio, video, keyframes }: Pick<UpsertExifOptions, 'audio' | 'video' | 'keyframes'>,
): Kysely<DB> => {
  let query: Kysely<DB> = base;
  if (audio) {
    (query as any) = query.with('audio', (qb) =>
      qb
        .insertInto('asset_audio')
        .values(audio)
        .onConflict((oc) =>
          oc.column('assetId').doUpdateSet(({ ref }) => ({
            bitrate: ref('excluded.bitrate'),
            index: ref('excluded.index'),
            profile: ref('excluded.profile'),
            codecName: ref('excluded.codecName'),
            channels: ref('excluded.channels'),
            channelLayout: ref('excluded.channelLayout'),
            sampleRate: ref('excluded.sampleRate'),
          })),
        ),
    );
  }
  if (video) {
    (query as any) = query.with('video', (qb) =>
      qb
        .insertInto('asset_video')
        .values(video)
        .onConflict((oc) =>
          oc.column('assetId').doUpdateSet(({ ref }) => ({
            bitrate: ref('excluded.bitrate'),
            frameCount: ref('excluded.frameCount'),
            timeBase: ref('excluded.timeBase'),
            index: ref('excluded.index'),
            profile: ref('excluded.profile'),
            level: ref('excluded.level'),
            colorPrimaries: ref('excluded.colorPrimaries'),
            colorTransfer: ref('excluded.colorTransfer'),
            colorMatrix: ref('excluded.colorMatrix'),
            dvProfile: ref('excluded.dvProfile'),
            dvLevel: ref('excluded.dvLevel'),
            dvBlSignalCompatibilityId: ref('excluded.dvBlSignalCompatibilityId'),
            codecName: ref('excluded.codecName'),
            formatName: ref('excluded.formatName'),
            formatLongName: ref('excluded.formatLongName'),
            pixelFormat: ref('excluded.pixelFormat'),
            sourceTimecode: ref('excluded.sourceTimecode'),
          })),
        ),
    );
  }
  if (keyframes) {
    (query as any) = query.with('keyframe', (qb) =>
      qb
        .insertInto('asset_keyframe')
        .values(keyframes)
        .onConflict((oc) =>
          oc.column('assetId').doUpdateSet(({ ref }) => ({
            pts: ref('excluded.pts'),
            accDuration: ref('excluded.accDuration'),
            ownDuration: ref('excluded.ownDuration'),
            totalDuration: ref('excluded.totalDuration'),
            packetCount: ref('excluded.packetCount'),
            outputFrames: ref('excluded.outputFrames'),
          })),
        ),
    );
  }
  return query;
};

/** Returns whether the row was written: with `expectedUpdateId`, not when it was changed since that revision was read. */
export const executeUpsertExif = async (
  db: Kysely<DB>,
  { exif, audio, video, keyframes, lockedPropertiesBehavior, expectedUpdateId, cameraEvidence }: UpsertExifOptions,
  kysely?: Transaction<DB>,
): Promise<boolean> => {
  const root: Kysely<DB> = kysely ?? db;
  await lockAssetRowsForExif(root, [exif.assetId!]);
  const query = withOptionalAvUpserts(root, { audio, video, keyframes });

  const buildExifQuery = (target: Pick<Kysely<DB>, 'insertInto'>) =>
    target
      .insertInto('asset_exif')
      .values(exif)
      .onConflict((oc) => {
        const update = oc.column('assetId').doUpdateSet((eb) => {
          const updateLocked = <T extends keyof AssetExifTable>(col: T) => eb.ref(`excluded.${col}`);
          const skipLocked = <T extends keyof AssetExifTable>(col: T) =>
            eb
              .case()
              .when(sql`${col}`, '=', eb.fn.any('asset_exif.lockedProperties'))
              .then(eb.ref(`asset_exif.${col}`))
              .else(eb.ref(`excluded.${col}`))
              .end();
          const ref = lockedPropertiesBehavior === 'skip' ? skipLocked : updateLocked;
          // read with the position they describe, so the file's own never join one that was set or removed by hand
          const withLocation = (col: 'gpsAccuracyM' | 'altitude' | 'imageDirection') =>
            lockedPropertiesBehavior === 'skip'
              ? sql<
                  number | null
                >`CASE WHEN 'latitude' = ANY(asset_exif."lockedProperties") THEN ${eb.ref(`asset_exif.${col}`)} ELSE ${eb.ref(`excluded.${col}`)} END`
              : eb.ref(`excluded.${col}`);
          return {
            ...removeUndefinedKeys(
              {
                description: ref('description'),
                title: ref('title'),
                artist: ref('artist'),
                copyright: ref('copyright'),
                exifImageWidth: ref('exifImageWidth'),
                exifImageHeight: ref('exifImageHeight'),
                fileSizeInByte: ref('fileSizeInByte'),
                orientation: ref('orientation'),
                dateTimeOriginal: ref('dateTimeOriginal'),
                estimatedDateTimeOriginal: eb.ref('excluded.estimatedDateTimeOriginal'),
                modifyDate: ref('modifyDate'),
                timeZone: ref('timeZone'),
                ...('offsetTime' in exif && {
                  offsetTimeOriginal: eb.ref('excluded.offsetTimeOriginal'),
                  offsetTime: eb.ref('excluded.offsetTime'),
                }),
                latitude: ref('latitude'),
                longitude: ref('longitude'),
                gpsAccuracyM: withLocation('gpsAccuracyM'),
                projectionType: ref('projectionType'),
                city: ref('city'),
                livePhotoCID: ref('livePhotoCID'),
                autoStackId: ref('autoStackId'),
                state: ref('state'),
                country: ref('country'),
                make: ref('make'),
                model: ref('model'),
                lensModel: ref('lensModel'),
                fNumber: ref('fNumber'),
                focalLength: ref('focalLength'),
                iso: ref('iso'),
                exposureTime: ref('exposureTime'),
                profileDescription: ref('profileDescription'),
                colorspace: ref('colorspace'),
                bitsPerSample: ref('bitsPerSample'),
                imageEncoding: eb.ref('excluded.imageEncoding'),
                rating: ref('rating'),
                fps: ref('fps'),
                tags: ref('tags'),
                mediaKinds: eb.ref('excluded.mediaKinds'),
                // an upload writes this row before the scan reads the file, so the scan always lands here
                altitude: withLocation('altitude'),
                shutterCount: eb.ref('excluded.shutterCount'),
                focalLengthIn35mm: eb.ref('excluded.focalLengthIn35mm'),
                exposureCompensation: eb.ref('excluded.exposureCompensation'),
                exposureProgram: eb.ref('excluded.exposureProgram'),
                meteringMode: eb.ref('excluded.meteringMode'),
                flash: eb.ref('excluded.flash'),
                whiteBalance: eb.ref('excluded.whiteBalance'),
                sceneCaptureType: eb.ref('excluded.sceneCaptureType'),
                focusDistance: eb.ref('excluded.focusDistance'),
                lensMake: eb.ref('excluded.lensMake'),
                lensSerialNumber: eb.ref('excluded.lensSerialNumber'),
                serialNumber: eb.ref('excluded.serialNumber'),
                software: eb.ref('excluded.software'),
                imageDirection: withLocation('imageDirection'),
                gpsSpeed: eb.ref('excluded.gpsSpeed'),
                lockedProperties:
                  lockedPropertiesBehavior === 'append'
                    ? distinctLocked(eb, exif.lockedProperties ?? null)
                    : ref('lockedProperties'),
              },
              exif,
            ),
            ...((exif.latitude !== undefined || exif.longitude !== undefined) && {
              ...(exif.gpsAccuracyM === undefined && { gpsAccuracyM: null }),
              ...(exif.altitude === undefined && { altitude: null }),
              ...(exif.imageDirection === undefined && { imageDirection: null }),
            }),
          };
        });
        return expectedUpdateId === undefined
          ? update
          : update.where('asset_exif.updateId', expectedUpdateId === null ? 'is' : '=', expectedUpdateId);
      });

  const settledDateLocks =
    lockedPropertiesBehavior === 'append'
      ? dateLocksOf(exif.lockedProperties)
      : lockedPropertiesBehavior === 'override' && exif.lockedProperties !== undefined
        ? DATE_LOCK_LIST
        : [];

  if (cameraEvidence === undefined) {
    const written = await buildExifQuery(query).returning('assetId').executeTakeFirst();
    if (exif.assetId && settledDateLocks.length > 0) {
      await settleUndoneDateLocks(root, [exif.assetId], settledDateLocks);
    }
    return !!written;
  }

  const written = await query
    .with('camera_exif', (qb) => buildExifQuery(qb).returning(['assetId', 'lockedProperties']))
    .with('camera_evidence', (qb) =>
      qb
        .insertInto('asset_metadata')
        .columns(['assetId', 'key', 'value'])
        .expression((eb) =>
          eb
            .selectFrom('camera_exif')
            .select([
              'assetId',
              sql<string>`'camera-identification'`.as('key'),
              sql<Record<string, unknown>>`${cameraEvidence}::jsonb`.as('value'),
            ])
            .where(sql<boolean>`not coalesce("lockedProperties" && array['make', 'model']::varchar[], false)`),
        )
        .onConflict((oc) => oc.columns(['assetId', 'key']).doUpdateSet((eb) => ({ value: eb.ref('excluded.value') }))),
    )
    .selectFrom('camera_exif')
    .select('assetId')
    .executeTakeFirst();
  if (exif.assetId && settledDateLocks.length > 0) {
    await settleUndoneDateLocks(root, [exif.assetId], settledDateLocks);
  }
  return !!written;
};

export const executeUpdateAllExif = async (
  db: Kysely<DB>,
  ids: string[],
  options: Updateable<AssetExifTable>,
  unlock: readonly LockableProperty[] = [],
): Promise<void> => {
  if (ids.length === 0) {
    return;
  }
  const locked = Object.keys(options) as LockableProperty[];
  await lockAssetRowsForExif(db, ids);
  await db
    .updateTable('asset_exif')
    .set((eb) => ({
      ...options,
      ...(options.latitude !== undefined || options.longitude !== undefined
        ? { gpsAccuracyM: null, altitude: null, imageDirection: null }
        : {}),
      lockedProperties:
        unlock.length === 0
          ? distinctLocked(eb, locked)
          : sql<
              LockableProperty[] | null
            >`nullif(array(select distinct property from unnest(${eb.ref('asset_exif.lockedProperties')} || ${locked}) property where not property = any(${[...unlock]})), '{}')`,
    }))
    .where('assetId', 'in', ids)
    .execute();
  const settledDateLocks = dateLocksOf([...locked, ...unlock]);
  if (settledDateLocks.length > 0) {
    await settleUndoneDateLocks(db, ids, settledDateLocks);
  }
};

export const executeClearLocation = async (db: Kysely<DB>, ids: string[]): Promise<void> => {
  if (ids.length === 0) {
    return;
  }
  await lockAssetRowsForExif(db, ids);
  await db
    .updateTable('asset_exif')
    .set((eb) => ({
      latitude: null,
      longitude: null,
      gpsAccuracyM: null,
      altitude: null,
      imageDirection: null,
      city: null,
      state: null,
      country: null,
      lockedProperties: distinctLocked(eb, ['latitude', 'longitude']),
    }))
    .where('assetId', 'in', ids)
    .execute();
};

export const executeUpdateDateTimeOriginal = async (
  db: Kysely<DB>,
  ids: string[],
  delta?: number,
  timeZone?: string,
  exactOnly = false,
) => {
  await lockAssetRowsForExif(db, ids);
  const rows = await db
    .updateTable('asset_exif')
    .set((eb) => ({
      dateTimeOriginal: sql`"dateTimeOriginal" + ${(delta ?? 0) + ' minute'}::interval`,
      timeZone,
      lockedProperties: distinctLocked(eb, ['dateTimeOriginal', 'timeZone']),
    }))
    .where('assetId', 'in', ids)
    .$if(exactOnly, (qb) =>
      qb.where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('asset')
              .whereRef('asset.id', '=', 'asset_exif.assetId')
              .where('asset.dateAccuracy', 'is not', null),
          ),
        ),
      ),
    )
    .returning(['assetId', 'dateTimeOriginal', 'timeZone'])
    .execute();
  if (rows.length > 0) {
    await settleUndoneDateLocks(
      db,
      rows.map(({ assetId }) => assetId),
      DATE_LOCK_LIST,
    );
  }
  return rows;
};

export const executeSetDateTimeOriginal = async (db: Kysely<DB>, assetId: string, dateTimeOriginal: Date) => {
  await lockAssetRowsForExif(db, [assetId]);
  const row = await db
    .updateTable('asset_exif')
    .set((eb) => ({
      dateTimeOriginal,
      lockedProperties: distinctLocked(eb, ['dateTimeOriginal', 'timeZone']),
    }))
    .where('assetId', '=', assetId)
    .returning(['assetId', 'dateTimeOriginal', 'timeZone'])
    .executeTakeFirst();
  if (row) {
    await settleUndoneDateLocks(db, [row.assetId], DATE_LOCK_LIST);
  }
  return row;
};

export const executeSetDateTimeOriginals = async (
  db: Kysely<DB>,
  items: Array<{ assetId: string; dateTimeOriginal: Date }>,
) => {
  if (items.length === 0) {
    return [];
  }
  const ids = items.map((item) => item.assetId);
  const dates = items.map((item) => item.dateTimeOriginal.toISOString());
  await lockAssetRowsForExif(db, ids);
  const { rows } = await sql<{ assetId: string; dateTimeOriginal: Date | null; timeZone: string | null }>`
      update asset_exif
      set "dateTimeOriginal" = batch."dateTimeOriginal",
          "lockedProperties" = nullif(
            array(select distinct unnest(asset_exif."lockedProperties" || array['dateTimeOriginal', 'timeZone']::varchar[])),
            '{}'
          )
      from unnest(${ids}::uuid[], ${dates}::timestamptz[]) as batch("assetId", "dateTimeOriginal")
      where asset_exif."assetId" = batch."assetId"
      returning asset_exif."assetId", asset_exif."dateTimeOriginal", asset_exif."timeZone"
    `.execute(db);
  if (rows.length > 0) {
    await settleUndoneDateLocks(
      db,
      rows.map(({ assetId }) => assetId),
      DATE_LOCK_LIST,
    );
  }
  return rows;
};

export const executeUpdateDateTimes = async (
  db: Kysely<DB>,
  items: Array<{ id: string; fileCreatedAt: Date; localDateTime: Date }>,
): Promise<void> => {
  if (items.length === 0) {
    return;
  }
  const ids = items.map(({ id }) => id);
  const fileCreatedAts = items.map(({ fileCreatedAt }) => fileCreatedAt.toISOString());
  const localDateTimes = items.map(({ localDateTime }) => localDateTime.toISOString());
  await sql`
      update asset
      set "fileCreatedAt" = batch."fileCreatedAt",
          "localDateTime" = batch."localDateTime"
      from unnest(${ids}::uuid[], ${fileCreatedAts}::timestamptz[], ${localDateTimes}::timestamptz[])
        as batch(id, "fileCreatedAt", "localDateTime")
      where asset.id = batch.id
    `.execute(db);
};

/** With `expectedUpdateId`, unlocks nothing and returns false when the row was changed since that revision was read. */
export const executeUnlockProperties = async (
  db: Kysely<DB>,
  assetId: string,
  properties: LockableProperty[],
  expectedUpdateId?: string,
): Promise<boolean> => {
  await lockAssetRowsForExif(db, [assetId]);
  const { numUpdatedRows } = await db
    .updateTable('asset_exif')
    .where('assetId', '=', assetId)
    .set((eb) => ({
      lockedProperties: sql`nullif(array(select distinct property from unnest(${eb.ref('asset_exif.lockedProperties')}) property where not property = any(${properties})), '{}')`,
    }))
    .$if(expectedUpdateId !== undefined, (qb) => qb.where('updateId', '=', expectedUpdateId!))
    .executeTakeFirstOrThrow();
  if (expectedUpdateId !== undefined && numUpdatedRows === 0n) {
    return false;
  }
  const dateLocks = dateLocksOf(properties);
  if (dateLocks.length > 0) {
    await settleUndoneDateLocks(db, [assetId], dateLocks);
  }
  return true;
};

export const executeUpdateTagsForAssets = async (db: Kysely<DB>, ids: string[]): Promise<void> => {
  if (ids.length === 0) {
    return;
  }
  const locked: LockableProperty[] = ['tags'];
  await sql`SELECT id FROM asset WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR NO KEY UPDATE`.execute(db);
  await db
    .insertInto('asset_exif')
    .columns(['assetId', 'tags', 'lockedProperties'])
    .expression((eb) =>
      eb
        .selectFrom('asset')
        .select((eb) => [
          'asset.id',
          eb.fn
            .coalesce(
              eb
                .selectFrom('tag_asset')
                .innerJoin('tag', 'tag.id', 'tag_asset.tagId')
                .select((eb) => eb.fn.agg<string[]>('array_agg', ['tag.value']).as('tags'))
                .whereRef('tag_asset.assetId', '=', 'asset.id'),
              sql<string[]>`'{}'::character varying[]`,
            )
            .as('tags'),
          sql<LockableProperty[]>`${locked}::character varying[]`.as('lockedProperties'),
        ])
        .where('asset.id', '=', anyUuid(ids)),
    )
    .onConflict((oc) =>
      oc.column('assetId').doUpdateSet((eb) => ({
        tags: eb.ref('excluded.tags'),
        lockedProperties: distinctLocked(eb, locked),
      })),
    )
    .execute();
};
