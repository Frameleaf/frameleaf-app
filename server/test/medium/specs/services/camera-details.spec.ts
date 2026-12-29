import { type Insertable, Kysely, sql } from 'kysely';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import type { QueueExecution } from 'src/queue/types.js';
import type { AssetExifTable } from 'src/schema/tables/asset-exif.table.js';
import type { AssetTable } from 'src/schema/tables/asset.table.js';
import {
  AssetFileType,
  AssetLockReason,
  AssetType,
  AssetVisibility,
  FrameleafEnvironment,
  JobName,
  JobStatus,
  QueueName,
} from 'src/enum.js';
import { queueExecution } from 'src/queue/context.js';
import { AssetJobRepository } from 'src/repositories/asset-job.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MapRepository } from 'src/repositories/map.repository.js';
import { MetadataRepository, type SidecarTags } from 'src/repositories/metadata.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { TagRepository } from 'src/repositories/tag.repository.js';
import { DB } from 'src/schema/index.js';
import { MetadataService } from 'src/services/metadata.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { mockEnvData } from 'test/repositories/config.repository.mock.js';
import { getKyselyDB } from 'test/utils.js';

// FL-2502: photos scanned before 1.4.14 have no altitude, direction or camera details, although their files do.
const LATITUDE = 51.0447;
const LONGITUDE = -114.0719;
/** About two metres. */
const TWO_METRES = 0.00002;

const CAMERA_TAGS = {
  Make: 'Nikon',
  Model: 'Z 8',
  LensMake: 'Nikon Corp',
  LensSerialNumber: 'L-77',
  SerialNumber: 'B-42',
  Software: 'Firmware 2.1',
  FocalLengthIn35mmFormat: 75,
  ExposureCompensation: -0.7,
  ExposureProgram: 'Aperture-priority AE',
  MeteringMode: 'Spot',
  Flash: 'Off, Did not fire',
  WhiteBalance: 'Auto',
  SceneCaptureType: 'Landscape',
};
const PLACE_TAGS = {
  GPSLatitude: LATITUDE,
  GPSLatitudeRef: 'N',
  GPSLongitude: LONGITUDE,
  GPSLongitudeRef: 'W',
  GPSAltitude: 1045,
  GPSAltitudeRef: 'Above Sea Level',
  GPSImgDirection: 270,
  GPSImgDirectionRef: 'True North',
  GPSSpeed: 36,
  GPSSpeedRef: 'km/h',
};
const TAGS = { ...CAMERA_TAGS, ...PLACE_TAGS } as unknown as SidecarTags;

const CAMERA_DETAILS = {
  lensMake: 'Nikon Corp',
  lensSerialNumber: 'L-77',
  serialNumber: 'B-42',
  software: 'Firmware 2.1',
  focalLengthIn35mm: 75,
  exposureCompensation: -0.7,
  exposureProgram: 'Aperture-priority AE',
  meteringMode: 'Spot',
  flash: 'Off, Did not fire',
  whiteBalance: 'Auto',
  sceneCaptureType: 'Landscape',
  gpsSpeed: 36,
};
const PLACE_DETAILS = { altitude: 1045, imageDirection: 270 };

let database: Kysely<DB>;
let directory: string;
let tagged: string;
let plain: string;

const setup = () => {
  const { sut, ctx } = newMediumService(MetadataService, {
    database,
    real: [
      AssetJobRepository,
      AssetRepository,
      MetadataRepository,
      StorageRepository,
      SystemMetadataRepository,
      TagRepository,
    ],
    mock: [ConfigRepository, EventRepository, JobRepository, LoggingRepository, MapRepository],
  });
  // quiet hours hold nothing in a testing environment
  ctx.getMock(ConfigRepository).getEnv.mockReturnValue(mockEnvData({ environment: FrameleafEnvironment.Testing }));
  ctx.getMock(MapRepository).reverseGeocode.mockResolvedValue({ country: null, state: null, city: null });
  ctx.getMock(EventRepository).emit.mockResolvedValue();
  const jobs = ctx.getMock(JobRepository);
  jobs.isPaused.mockResolvedValue(false);
  jobs.queue.mockResolvedValue();
  const read = MetadataRepository.prototype.readTags.bind(ctx.get(MetadataRepository));
  const readTags = vi.spyOn(ctx.get(MetadataRepository), 'readTags');
  onTestFinished(() => sut.onShutdown());
  return { sut, ctx, jobs, read, readTags, run: () => sut.handleContentCredentialsBackfill({ cameraDetails: true }) };
};
type Harness = ReturnType<typeof setup>;

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** A photo as an older server left it: read, with the columns it did keep, and none of the others. */
const newOldPhoto = async (
  { ctx }: Harness,
  {
    file = tagged,
    name = `${randomUUID()}.jpg`,
    asset = {},
    exif = {},
  }: {
    file?: string | null;
    name?: string;
    asset?: Partial<Insertable<AssetTable>>;
    exif?: Partial<Insertable<AssetExifTable>>;
  } = {},
) => {
  const { user } = await ctx.newUser();
  const path = join(directory, name);
  if (file) {
    await copyFile(file, path);
  }
  const { asset: created } = await ctx.newAsset({
    ownerId: user.id,
    originalPath: path,
    originalFileName: name,
    ...asset,
  });
  await ctx.newExif({
    assetId: created.id,
    make: 'Nikon',
    model: 'Z 8',
    latitude: LATITUDE,
    longitude: LONGITUDE,
    city: 'Calgary',
    description: 'Mine',
    ...exif,
  });
  await ctx.newJobStatus({ assetId: created.id, metadataExtractedAt: new Date('2026-12-01') });
  return { id: created.id, path };
};

const exifOf = (assetId: string) =>
  database.selectFrom('asset_exif').selectAll().where('assetId', '=', assetId).executeTakeFirstOrThrow();
const nextNight = () =>
  sql`update asset_processing_failure set "lastFailedAt" = now() - interval '1 day'`.execute(database);
const markers = async () => {
  const { rows } = await sql`select "assetId", attempts, "lastError" from asset_processing_failure
    where step = 'CameraDetails' order by "assetId"`.execute(database);
  return rows;
};

beforeAll(async () => {
  database = await getKyselyDB();
  directory = await mkdtemp(join(tmpdir(), 'camera-details-'));
  tagged = join(directory, 'tagged.jpg');
  plain = join(directory, 'plain.jpg');
  const image = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'teal' } })
    .jpeg()
    .toBuffer();
  await writeFile(tagged, image);
  await writeFile(plain, image);
  const { ctx } = newMediumService(MetadataService, {
    database,
    real: [MetadataRepository],
    mock: [LoggingRepository],
  });
  await ctx.get(MetadataRepository).writeTags(tagged, TAGS);
  await ctx.get(MetadataRepository).teardown();
});

afterAll(() => rm(directory, { recursive: true, force: true }));

beforeEach(async () => {
  await sql`truncate asset, asset_processing_failure cascade`.execute(database);
  await sql`delete from system_metadata where key = 'camera-details-state'`.execute(database);
});

describe('camera details an older scan left out (FL-2502)', () => {
  it('fills in what is missing and changes nothing else, on the file neither', async () => {
    const harness = setup();
    const photo = await newOldPhoto(harness);
    const sidecar = `${photo.path}.xmp`;
    await harness.ctx.get(MetadataRepository).writeTags(sidecar, { Rating: 3 });
    await harness.ctx.newAssetFile({ assetId: photo.id, type: AssetFileType.Sidecar, path: sidecar });
    const before = await exifOf(photo.id);
    const files = () =>
      Promise.all([photo.path, sidecar].map(async (path) => [await readFile(path), (await stat(path)).mtimeMs]));
    const filesBefore = await files();

    expect(await harness.run()).toBe(JobStatus.Success);

    const { updatedAt: _, updateId: __, ...rest } = before;
    expect(await exifOf(photo.id)).toMatchObject({ ...rest, ...CAMERA_DETAILS, ...PLACE_DETAILS });
    expect(await files()).toEqual(filesBefore);
  });

  it('gives a photo the same details as a new scan of it does', async () => {
    const harness = setup();
    const photo = await newOldPhoto(harness);
    await harness.run();
    const { updatedAt: _, updateId: __, ...filled } = await exifOf(photo.id);

    await database.deleteFrom('asset_exif').where('assetId', '=', photo.id).execute();
    await harness.sut.handleMetadataExtraction({ id: photo.id });

    const scanned = await exifOf(photo.id);
    for (const name of [
      ...Object.keys(CAMERA_DETAILS),
      'altitude',
      'imageDirection',
      'shutterCount',
      'focusDistance',
    ]) {
      expect(filled, name).toHaveProperty(name, scanned[name as keyof typeof scanned]);
    }
  });

  it('reads a file without any details once and never again', async () => {
    const harness = setup();
    const photo = await newOldPhoto(harness, { file: plain, exif: { latitude: null, longitude: null } });
    const before = await exifOf(photo.id);

    await harness.run();
    await harness.run();
    await nextNight();
    await harness.run();

    expect(harness.readTags).toHaveBeenCalledTimes(1);
    // the row is not written, so no phone or browser fetches it again
    expect(await exifOf(photo.id)).toEqual(before);
    await harness.sut.onNightlyCameraDetails();
    expect(harness.jobs.queue).not.toHaveBeenCalled();
  });

  it('goes on after a restart in the middle, and reads nothing twice that was saved', async () => {
    const first = setup();
    const photos = [];
    for (let n = 1; n <= 53; n++) {
      photos.push(await newOldPhoto(first, { asset: { id: id(n) }, file: n % 2 ? plain : tagged }));
    }
    const server = new AbortController();
    first.readTags.mockImplementation((...args) => {
      if (first.readTags.mock.calls.length === 52) {
        server.abort(new Error('Worker stopped'));
      }
      return first.read(...args);
    });
    const execution = { signal: server.signal, progress: vi.fn(), progressUnits: 0 } as unknown as QueueExecution;
    await expect(queueExecution.run(execution, first.run)).rejects.toThrow('Worker stopped');
    // the first fifty are saved, half of them without any details to save
    expect(await exifOf(photos[49].id)).toMatchObject(CAMERA_DETAILS);
    expect(await exifOf(photos[51].id)).toMatchObject({ flash: null });

    const second = setup();
    await second.sut.onNightlyCameraDetails();
    expect(second.jobs.queue).toHaveBeenCalledWith({
      name: JobName.ContentCredentialsBackfill,
      data: { cameraDetails: true },
    });
    expect(await second.run()).toBe(JobStatus.Success);

    expect(second.readTags.mock.calls.map(([path]) => path)).toEqual(photos.slice(50).map(({ path }) => path));
    expect(await exifOf(photos[51].id)).toMatchObject(CAMERA_DETAILS);
  });

  it('stops between two photos when an administrator pauses the work, and goes on after', async () => {
    const harness = setup();
    const one = await newOldPhoto(harness, { asset: { id: id(1) } });
    const two = await newOldPhoto(harness, { asset: { id: id(2) } });
    harness.jobs.isPaused.mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValue(true);

    expect(await harness.run()).toBe(JobStatus.Skipped);

    expect(harness.jobs.isPaused).toHaveBeenCalledWith(QueueName.MetadataExtraction);
    expect(await exifOf(one.id)).toMatchObject(CAMERA_DETAILS);
    expect(await exifOf(two.id)).toMatchObject({ flash: null });
    expect(harness.jobs.queue).toHaveBeenCalledExactlyOnceWith({
      name: JobName.ContentCredentialsBackfill,
      data: { cameraDetails: true, delay: 300_000 },
    });

    harness.jobs.isPaused.mockResolvedValue(false);
    expect(await harness.run()).toBe(JobStatus.Success);
    expect(await exifOf(two.id)).toMatchObject(CAMERA_DETAILS);
    expect(harness.readTags).toHaveBeenCalledTimes(2);
  });

  it('reads only photos that need it', async () => {
    const harness = setup();
    await newOldPhoto(harness, { exif: { software: 'Kept' } });
    await newOldPhoto(harness, { asset: { visibility: AssetVisibility.Hidden, type: AssetType.Video } });
    await newOldPhoto(harness, { asset: { type: AssetType.Other } });
    const waiting = await newOldPhoto(harness);
    await sql`update asset_job_status set "metadataExtractedAt" = null where "assetId" = ${waiting.id}`.execute(
      database,
    );
    // scanned by this version while the pass runs: what it left empty is not in the file
    const scanned = await newOldPhoto(harness);
    await sql`update asset_job_status set "metadataExtractedAt" = now() + interval '1 minute'
      where "assetId" = ${scanned.id}`.execute(database);

    expect(await harness.run()).toBe(JobStatus.Success);
    expect(harness.readTags).not.toHaveBeenCalled();
  });

  describe('altitude and direction', () => {
    const locked = { lockedProperties: ['latitude', 'longitude'] as ['latitude', 'longitude'] };
    const nowhere = { altitude: null, imageDirection: null };

    it.each([
      ['a locked location within a metre of the file', { ...locked, latitude: LATITUDE + 0.000005 }, PLACE_DETAILS],
      ['a locked location two metres away', { ...locked, latitude: LATITUDE + TWO_METRES }, nowhere],
      ['a location removed by hand', { ...locked, latitude: null, longitude: null }, nowhere],
      ['a moved location whose lock the sidecar released', { longitude: LONGITUDE + 1 }, nowhere],
    ])('%s', async (_name, exif, expected) => {
      const harness = setup();
      const photo = await newOldPhoto(harness, { exif });
      const { latitude, longitude, lockedProperties } = await exifOf(photo.id);

      await harness.run();

      expect(await exifOf(photo.id)).toMatchObject({
        ...CAMERA_DETAILS,
        ...expected,
        latitude,
        longitude,
        lockedProperties,
      });
    });

    it('are filled in for a locked location a newer scan left without, and nothing else is', async () => {
      const harness = setup();
      const photo = await newOldPhoto(harness, { exif: { ...locked, software: 'Kept' } });

      await harness.run();

      expect(await exifOf(photo.id)).toMatchObject({ ...PLACE_DETAILS, software: 'Kept' });
    });

    it('stay empty when the photo is moved while its file is read', async () => {
      const harness = setup();
      const photo = await newOldPhoto(harness);
      harness.readTags.mockImplementation(async (...args) => {
        await harness.ctx.get(AssetRepository).updateAllExif([photo.id], { latitude: 1, longitude: 2 });
        return harness.read(...args);
      });

      await harness.run();

      expect(await exifOf(photo.id)).toMatchObject({ ...CAMERA_DETAILS, ...nowhere, latitude: 1, longitude: 2 });
    });

    it('stay empty for a file without a position that was given one by hand', async () => {
      const harness = setup();
      const file = join(directory, 'altitude-only.jpg');
      await copyFile(plain, file);
      await harness.ctx.get(MetadataRepository).writeTags(file, { GPSAltitude: 12, Software: 'X' });
      const placed = await newOldPhoto(harness, { file });
      const unplaced = await newOldPhoto(harness, { file, exif: { latitude: null, longitude: null } });

      await harness.run();

      expect(await exifOf(placed.id)).toMatchObject({ software: 'X', altitude: null });
      expect(await exifOf(unplaced.id)).toMatchObject({ software: 'X', altitude: 12 });
    });
  });

  it('writes nothing when the original was replaced while it was read', async () => {
    const harness = setup();
    const photo = await newOldPhoto(harness);
    harness.readTags.mockImplementation(async (...args) => {
      await database
        .updateTable('asset')
        .set({ checksum: Buffer.from('another') })
        .where('id', '=', photo.id)
        .execute();
      return harness.read(...args);
    });

    await harness.run();

    expect(await exifOf(photo.id)).toMatchObject({ flash: null, altitude: null });
  });

  it('leaves an encrypted Locked item closed, and reads it once it has left Locked', async () => {
    const harness = setup();
    const photo = await newOldPhoto(harness, { file: null });
    await writeFile(photo.path, Buffer.concat([Buffer.from('FLLK'), Buffer.alloc(200)]));
    await database
      .insertInto('asset_lock')
      .values({ assetId: photo.id, reason: AssetLockReason.Marked, lockedBy: null })
      .execute();

    await harness.run();
    await nextNight();
    await harness.run();
    expect(harness.readTags).not.toHaveBeenCalled();
    expect(await exifOf(photo.id)).toMatchObject({ flash: null, altitude: null });

    await database.deleteFrom('asset_lock').where('assetId', '=', photo.id).execute();
    await copyFile(tagged, photo.path);
    await harness.run();
    expect(await exifOf(photo.id)).toMatchObject({ ...CAMERA_DETAILS, ...PLACE_DETAILS });
    expect(await markers()).toEqual([]);
  });

  it('goes past files that are away or damaged, and reads them another night', async () => {
    const harness = setup();
    const offline = await newOldPhoto(harness, { asset: { id: id(1), isOffline: true, isExternal: true } });
    const trashed = await newOldPhoto(harness, { asset: { id: id(2), deletedAt: new Date() } });
    const missing = await newOldPhoto(harness, { asset: { id: id(3) }, file: null });
    const damaged = await newOldPhoto(harness, { asset: { id: id(4) }, file: null });
    await writeFile(damaged.path, 'not a photo');
    harness.readTags.mockImplementation((...args) =>
      args[0] === damaged.path ? Promise.reject(new Error('File format error')) : harness.read(...args),
    );
    const badSidecar = await newOldPhoto(harness, { asset: { id: id(5) } });
    await harness.ctx.newAssetFile({ assetId: badSidecar.id, type: AssetFileType.Sidecar, path: '/nowhere.xmp' });
    const raw = await newOldPhoto(harness, { asset: { id: id(6) }, name: 'raw.dng', file: null });
    await sharp({ create: { width: 8, height: 8, channels: 3, background: 'teal' } })
      .tiff()
      .toFile(join(directory, 'raw.tif'));
    await copyFile(join(directory, 'raw.tif'), raw.path);
    await harness.ctx.get(MetadataRepository).writeTags(raw.path, TAGS);
    const last = await newOldPhoto(harness, { asset: { id: id(7) } });

    expect(await harness.run()).toBe(JobStatus.Success);

    for (const photo of [badSidecar, raw, last]) {
      expect(await exifOf(photo.id)).toMatchObject({ ...CAMERA_DETAILS, ...PLACE_DETAILS });
    }
    expect(await markers()).toEqual([
      { assetId: offline.id, attempts: 0, lastError: 'away' },
      { assetId: trashed.id, attempts: 0, lastError: 'away' },
      { assetId: missing.id, attempts: 0, lastError: 'away' },
      { assetId: damaged.id, attempts: 1, lastError: 'unreadable' },
    ]);

    // back the next night; the damaged file is given up after three
    await database.updateTable('asset').set({ isOffline: false, deletedAt: null }).execute();
    await copyFile(tagged, missing.path);
    harness.readTags.mockClear();
    for (let night = 0; night < 4; night++) {
      await nextNight();
      await harness.run();
    }
    for (const photo of [offline, trashed, missing]) {
      expect(await exifOf(photo.id)).toMatchObject({ ...CAMERA_DETAILS, ...PLACE_DETAILS });
    }
    expect(harness.readTags).toHaveBeenCalledTimes(3 + 2);
    expect(await markers()).toEqual([{ assetId: damaged.id, attempts: 3, lastError: 'unreadable' }]);
    await harness.sut.onNightlyCameraDetails();
    expect(harness.jobs.queue).not.toHaveBeenCalled();
  });

  it('reads a video without what it recorded along the way', async () => {
    const harness = setup();
    const photo = await newOldPhoto(harness, { name: 'clip.mov', asset: { type: AssetType.Video } });
    await harness.run();
    expect(harness.readTags).toHaveBeenCalledWith(photo.path, { embeddedTracks: false });
    expect(await exifOf(photo.id)).toMatchObject(CAMERA_DETAILS);
  });
});
