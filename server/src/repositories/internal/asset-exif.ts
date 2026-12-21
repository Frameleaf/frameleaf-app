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

export const executeUpsertExif = async (
  db: Kysely<DB>,
  { exif, audio, video, keyframes, lockedPropertiesBehavior, expectedUpdateId, cameraEvidence }: UpsertExifOptions,
  kysely?: Transaction<DB>,
): Promise<void> => {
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
                gpsAccuracyM:
                  lockedPropertiesBehavior === 'skip'
                    ? sql<
                        number | null
                      >`CASE WHEN 'latitude' = ANY(asset_exif."lockedProperties") THEN asset_exif."gpsAccuracyM" ELSE excluded."gpsAccuracyM" END`
                    : eb.ref('excluded.gpsAccuracyM'),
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
                lockedProperties:
                  lockedPropertiesBehavior === 'append'
                    ? distinctLocked(eb, exif.lockedProperties ?? null)
                    : ref('lockedProperties'),
              },
              exif,
            ),
            ...(exif.gpsAccuracyM === undefined && (exif.latitude !== undefined || exif.longitude !== undefined)
              ? { gpsAccuracyM: null }
              : {}),
          };
        });
        return expectedUpdateId === undefined
          ? update
          : update.where('asset_exif.updateId', expectedUpdateId === null ? 'is' : '=', expectedUpdateId);
      });

  if (cameraEvidence === undefined) {
    await buildExifQuery(query).execute();
    return;
  }

  await query
    .with('camera_exif', (qb) => buildExifQuery(qb).returning(['assetId', 'lockedProperties']))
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
    .onConflict((oc) => oc.columns(['assetId', 'key']).doUpdateSet((eb) => ({ value: eb.ref('excluded.value') })))
    .execute();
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
      ...(options.latitude !== undefined || options.longitude !== undefined ? { gpsAccuracyM: null } : {}),
      lockedProperties:
        unlock.length === 0
          ? distinctLocked(eb, locked)
          : sql<
              LockableProperty[] | null
            >`nullif(array(select distinct property from unnest(${eb.ref('asset_exif.lockedProperties')} || ${locked}) property where not property = any(${[...unlock]})), '{}')`,
    }))
    .where('assetId', 'in', ids)
    .execute();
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
  return db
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
};

export const executeSetDateTimeOriginal = async (db: Kysely<DB>, assetId: string, dateTimeOriginal: Date) => {
  await lockAssetRowsForExif(db, [assetId]);
  return db
    .updateTable('asset_exif')
    .set((eb) => ({
      dateTimeOriginal,
      lockedProperties: distinctLocked(eb, ['dateTimeOriginal', 'timeZone']),
    }))
    .where('assetId', '=', assetId)
    .returning(['assetId', 'dateTimeOriginal', 'timeZone'])
    .executeTakeFirst();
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

export const executeUnlockProperties = async (db: Kysely<DB>, assetId: string, properties: LockableProperty[]) => {
  await lockAssetRowsForExif(db, [assetId]);
  return db
    .updateTable('asset_exif')
    .where('assetId', '=', assetId)
    .set((eb) => ({
      lockedProperties: sql`nullif(array(select distinct property from unnest(${eb.ref('asset_exif.lockedProperties')}) property where not property = any(${properties})), '{}')`,
    }))
    .execute();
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
