import { BinaryField as ExifBinary, ExifDateTime as ParsedExifDateTime } from 'exiftool-vendored';
import { DateTime as LuxonDateTime } from 'luxon';
import { randomBytes as createRandomBytes } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, open as fsOpen, readFile, rm, stat as fsStat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Stats as FsStats } from 'node:fs';
import type { LockableProperty } from 'src/database.js';
import type { QueueExecution } from 'src/queue/types.js';
import { LANDMARK_ICON_PACK } from 'src/constants.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { defaults as configDefaults } from 'src/dtos/config.dto.js';
import * as Enums from 'src/enum.js';
import { queueExecution } from 'src/queue/context.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { type ImmichTags, MetadataRepository } from 'src/repositories/metadata.repository.js';
import { MetadataService, firstDateTime } from 'src/services/metadata.service.js';
import { PHOTOGRAPHY_INTAKE_CREDITS_KEY } from 'src/utils/capture-details.js';
import { AssetFactory as Assets } from 'test/factories/asset.factory.js';
import { PersonGroupFactory as PersonGroups } from 'test/factories/person-group.factory.js';
import { PersonFactory as People } from 'test/factories/person.factory.js';
import { lockedFixture } from 'test/fixtures/locked.stub.js';
import { videoInfoStub as VideoStubs } from 'test/fixtures/media.stub.js';
import { tagStub as TagStubs } from 'test/fixtures/tag.stub.js';
import * as Mappers from 'test/mappers.js';
import { mockEnvData } from 'test/repositories/config.repository.mock.js';
import { factory, newUuid } from 'test/small.factory.js';
import { type ServiceMocks, automock, newTestService } from 'test/utils.js';

const AssetFileType = Enums.AssetFileType;
const AssetType = Enums.AssetType;
const AssetVisibility = Enums.AssetVisibility;
const ChecksumAlgorithm = Enums.ChecksumAlgorithm;
const ExifOrientation = Enums.ExifOrientation;
const FrameleafEnvironment = Enums.FrameleafEnvironment;
const FrameleafWorker = Enums.FrameleafWorker;
const JobName = Enums.JobName;
const JobStatus = Enums.JobStatus;
const LibraryScope = Enums.LibraryScope;
const SourceType = Enums.SourceType;
const SystemMetadataKey = Enums.SystemMetadataKey;
const StorageFolder = Enums.StorageFolder;
const UserMetadataKey = Enums.UserMetadataKey;
const AssetFactory = Assets;
const PersonFactory = People;
const PersonGroupFactory = PersonGroups;
const videoInfoStub = VideoStubs;
const tagStub = TagStubs;
const { getForMetadataExtraction, getForSidecarWrite } = Mappers;
const BinaryField = ExifBinary;
const ExifDateTime = ParsedExifDateTime;
const DateTime = LuxonDateTime;
const randomBytes = createRandomBytes;
type Stats = FsStats;
const defaults = configDefaults;

interface SidecarJobInput {
  id?: string;
  ownerId?: string;
  originalPath?: string;
  physicalOriginalFileId?: string | null;
  files?: { id: string; type: Enums.AssetFileType; path: string; physicalFileId?: string | null; isEdited: boolean }[];
}

const forSidecarJob = (overrides: SidecarJobInput = {}) => ({
  id: factory.uuid(),
  ownerId: factory.uuid(),
  originalPath: '/path/to/IMG_123.jpg',
  physicalOriginalFileId: null,
  ...overrides,
  files: (overrides.files ?? []).map((entry) => ({
    ...entry,
    physicalFileId: entry.physicalFileId ?? null,
    renditionIdentity: null,
  })),
});

function makeFaceTags(
  regionFields: Partial<{ Name: string }> = {},
  orient?: ImmichTags['Orientation'],
): Partial<ImmichTags> {
  const region = {
    Type: 'face' as const,
    Area: { X: 0.1, Y: 0.4, W: 0.2, H: 0.4, Unit: 'normalized' as const },
    ...regionFields,
  };
  const tags: Partial<ImmichTags> = {
    Orientation: orient,
    RegionInfo: { AppliedToDimensions: { W: 1000, H: 100, Unit: 'pixel' }, RegionList: [region] },
  };
  return tags;
}

/** The stored location and place an asset's exif row has when nothing set them. */
const noPlace = { latitude: null, longitude: null, city: null, state: null, country: null, mediaKinds: null };

const makePackets = (
  totalDuration: number,
  packetCount: number,
  outputFrames: number,
  keyframePts: number[] = [],
  keyframeAccDuration: number[] = [],
  keyframeOwnDuration: number[] = [],
) => ({ keyframePts, keyframeAccDuration, keyframeOwnDuration, totalDuration, packetCount, outputFrames });

const emptyPackets = Object.freeze(makePackets(0, 0, 0));

const buildFullExifFixture = (capturedAt: Date): ImmichTags => {
  const isoStamp = ExifDateTime.fromISO(capturedAt.toISOString());
  const depthTags = { BitsPerSample: 1, ComponentBitDepth: 1, ImagePixelDepth: '1', BitDepth: 1, ColorBitDepth: 1 };
  const opticsTags = { ExposureTime: '100ms', FocalLength: 20, ISO: 100, LensModel: 'test lens', Orientation: 0 };
  const identityTags = { Make: 'test-factory', Model: "'mockel'", MediaGroupUUID: 'livePhoto', ColorSpace: '1' };
  const descriptiveTags = {
    ImageDescription: 'test description',
    ProfileDescription: 'extensive description',
    ProjectionType: 'equirectangular',
    TagsList: ['parent/child'],
    Rating: 3,
    zone: 'UTC-11:30',
    DateTimeOriginal: isoStamp,
    ModifyDate: isoStamp,
  };
  return Object.assign({}, depthTags, opticsTags, identityTags, descriptiveTags);
};

const makeFileStat = (modifiedAt: Date, createdAt: Date = modifiedAt, size = 123_456): Stats =>
  ({
    size,
    mtime: modifiedAt,
    mtimeMs: modifiedAt.valueOf(),
    birthtimeMs: createdAt.valueOf(),
  }) as Stats;

describe('MetadataService', () => {
  let sut!: MetadataService;
  let mocks!: ServiceMocks;

  const mockReadTags = (primaryTags?: Partial<ImmichTags>, sidecarTags?: Partial<ImmichTags>) => {
    const reader = mocks.metadata.readTags;
    reader.mockReset();
    reader.mockResolvedValueOnce(primaryTags ?? {});
    reader.mockResolvedValueOnce(sidecarTags ?? {});
  };

  const loadTags = (primaryTags?: Partial<ImmichTags>, sidecarTags?: Partial<ImmichTags>) =>
    mockReadTags(primaryTags, sidecarTags);

  const expectExifWithSkip = (exifFields: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
      expect.objectContaining({
        ...extra,
        exif: expect.objectContaining(exifFields),
        lockedPropertiesBehavior: 'skip',
      }),
    );

  const expectExifUpsertMatch = (fields: Record<string, unknown>) =>
    expect(mocks.asset.upsertExif).toHaveBeenCalledWith(expect.objectContaining(fields));

  const expectAssetUpdateMatch = (fields: Record<string, unknown>) =>
    expect(mocks.asset.update).toHaveBeenCalledWith(expect.objectContaining(fields));

  const expectTagUpsertAt = (nth: number, userId: string, fields: Record<string, unknown>) =>
    expect(mocks.tag.upsertValue).toHaveBeenNthCalledWith(nth, { userId, ...fields });

  const probeWithDuration = (duration: number) => ({
    ...videoInfoStub.videoStreamH264,
    format: { ...videoInfoStub.videoStreamH264.format, duration },
  });

  const makeFaceRecord = (
    assetId: string,
    personGroupId: string,
    [imageWidth, imageHeight, boundingBoxX1, boundingBoxX2, boundingBoxY1, boundingBoxY2]: readonly [
      number,
      number,
      number,
      number,
      number,
      number,
    ],
  ) => ({
    id: 'random-uuid',
    assetId,
    personGroupId,
    imageWidth,
    imageHeight,
    boundingBoxX1,
    boundingBoxX2,
    boundingBoxY1,
    boundingBoxY2,
    sourceType: SourceType.Exif,
  });

  const expectLivePhotoQuery = (
    ownerId: string,
    otherAssetId: string,
    type: Enums.AssetType,
    libraryId: string | null = null,
    livePhotoCID = 'CID',
  ) =>
    expect(mocks.asset.findLivePhotoMatch).toHaveBeenCalledWith({
      ownerId,
      otherAssetId,
      livePhotoCID,
      libraryId,
      type,
    });

  const sidecarEntry = (filePath: string) => ({
    id: 'sidecar',
    path: filePath,
    type: AssetFileType.Sidecar,
    isEdited: false,
  });

  const expectNullDimsUpdate = (id: string, createdAt: Date, modifiedAt: Date, localAt: Date = createdAt) => {
    expect(mocks.asset.update).toHaveBeenCalledWith({
      id,
      duration: null,
      fileCreatedAt: createdAt,
      fileModifiedAt: modifiedAt,
      localDateTime: localAt,
      width: null,
      height: null,
    });
  };

  const resetMetadataSuite = () => {
    const ctx = newTestService(MetadataService);
    sut = ctx.sut;
    mocks = ctx.mocks;
    mockReadTags({}, {});
    mocks.assetJob.getLockedPropertiesForMetadataExtraction.mockResolvedValue([]);
    mocks.config.getWorker.mockReturnValue(FrameleafWorker.Microservices);
    mocks.map.setPlacesRestoring.mockResolvedValue();
    mocks.map.setLandmarkPassState.mockResolvedValue();
    Reflect.deleteProperty(process.env, 'TZ');
  };

  beforeEach(resetMetadataSuite);
  afterEach(() => sut.onShutdown());

  it('instantiates cleanly', () => {
    expect(sut).toBeInstanceOf(MetadataService);
  });

  describe('bootstrap initialization', () => {
    beforeEach(() => {
      mocks.map.init.mockResolvedValue(false);
      mocks.map.installLandmarkIcons.mockResolvedValue(false);
      mocks.assetJob.getCameraDetailsPass.mockResolvedValue({ since: '2026-12-28', afterId: null, done: true });
      mocks.assetJob.hasCameraDetailsRetries.mockResolvedValue(false);
    });

    it.each([
      ['on the first start', undefined, false, 1],
      ['after a stop in the middle', { since: '2026-12-28', afterId: 'asset-1', done: false }, false, 1],
      ['for files that could not be read', { since: '2026-12-28', afterId: null, done: true }, true, 1],
      ['not once it is done', { since: '2026-12-28', afterId: null, done: true }, false, 0],
    ])('queues the camera details pass %s (FL-2502)', async (_name, pass, hasRetries, times) => {
      mocks.assetJob.getCameraDetailsPass.mockResolvedValue(pass);
      mocks.assetJob.hasCameraDetailsRetries.mockResolvedValue(hasRetries);

      await sut.onBootstrap();

      const queued = mocks.job.queue.mock.calls.filter(([{ name }]) => name === JobName.ContentCredentialsBackfill);
      expect(queued).toEqual(
        Array.from({ length: times }, () => [
          { name: JobName.ContentCredentialsBackfill, data: { cameraDetails: true } },
        ]),
      );
    });

    it('pauses and resumes queues around map initialization and queues landmark inference', async () => {
      const { job, map } = mocks;
      job.pause.mockResolvedValue();
      map.init.mockResolvedValue(false);
      job.resume.mockResolvedValue();

      await expect(sut.onBootstrap()).resolves.toBeUndefined();

      expect(job.pause).toHaveBeenCalledTimes(1);
      expect(map.init).toHaveBeenCalledTimes(1);
      expect(job.resume).toHaveBeenCalledTimes(1);
      expect(job.queue).toHaveBeenCalledWith({ name: JobName.LandmarkInfer });
      // FL-402: nothing was put back, so the "putting place names back" notice comes down
      expect(map.setPlacesRestoring).toHaveBeenCalledWith(false);
    });

    it('should resume the queue when the place data step fails', async () => {
      mocks.map.init.mockRejectedValue(new Error('canceling statement due to statement timeout'));

      await expect(sut.onBootstrap()).rejects.toThrow('Metadata service init failed');

      expect(mocks.job.pause).toHaveBeenCalledTimes(1);
      expect(mocks.job.resume).toHaveBeenCalledTimes(1);
    });

    it('should re-match landmarks after a geodata import', async () => {
      mocks.map.init.mockResolvedValue(true);

      await expect(sut.onBootstrap()).resolves.toBeUndefined();

      expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.LandmarkMatchAll });
      // FL-402: the notice stays up until the re-match finishes
      expect(mocks.map.setPlacesRestoring).not.toHaveBeenCalled();
    });

    // FL-355: the brand icon pack is fetched whole, in the background, by a production server
    it('should fetch the landmark icon pack without waiting for it', async () => {
      let finish = () => {};
      mocks.map.installLandmarkIcons.mockReturnValue(new Promise((resolve) => (finish = () => resolve(true))));

      await expect(sut.onBootstrap()).resolves.toBeUndefined();

      await vi.waitFor(() => expect(mocks.map.installLandmarkIcons).toHaveBeenCalledWith(LANDMARK_ICON_PACK));
      finish();
    });

    it('should start without the landmark icon pack when it cannot be fetched', async () => {
      mocks.map.installLandmarkIcons.mockRejectedValue(new Error('offline'));

      await expect(sut.onBootstrap()).resolves.toBeUndefined();

      await vi.waitFor(() => expect(mocks.logger.warn).toHaveBeenCalledWith(expect.stringContaining('offline')));
    });

    // The fetch runs after the start returns, so each case waits a moment before looking.
    const settled = () => new Promise((resolve) => setTimeout(resolve, 20));

    it('should not fetch the landmark icon pack outside production', async () => {
      mocks.config.getEnv.mockReturnValue(mockEnvData({ environment: FrameleafEnvironment.Testing }));

      await expect(sut.onBootstrap()).resolves.toBeUndefined();
      await settled();

      expect(mocks.map.installLandmarkIcons).not.toHaveBeenCalled();
    });

    it('should not fetch the landmark icon pack with reverse geocoding off', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ reverseGeocoding: { enabled: false } });

      await expect(sut.onBootstrap()).resolves.toBeUndefined();
      await settled();

      expect(mocks.map.installLandmarkIcons).not.toHaveBeenCalled();
    });
  });

  describe('handlePlaceNameBackfill', () => {
    beforeEach(() => {
      mocks.config.getEnv.mockReturnValue(mockEnvData({ environment: FrameleafEnvironment.Testing }));
      mocks.map.linkAssetGeonames.mockResolvedValue({ count: 0 });
    });

    it('goes on finding communities where the last pass stopped, and says when it is done', async () => {
      const state = { lastUpdate: '2026-01-01', after: 'photo-1' };
      mocks.systemMetadata.get.mockImplementation((key) =>
        Promise.resolve(key === SystemMetadataKey.CommunityState ? (state as never) : null),
      );
      mocks.map.advanceCommunityState.mockImplementation((_, after) => {
        state.after = after as string;
        return Promise.resolve();
      });
      mocks.map.matchCommunities
        .mockResolvedValueOnce({ count: 500, changed: 3, last: 'photo-2' })
        .mockResolvedValueOnce({ count: 4, changed: 0, last: 'photo-3' });

      await expect(sut.handlePlaceNameBackfill()).resolves.toBe(JobStatus.Success);

      expect(mocks.map.matchCommunities.mock.calls).toEqual([
        ['photo-1', 500],
        ['photo-2', 500],
      ]);
      expect(state.after).toBeUndefined();
    });

    it('looks at no photo while the place data is the same', async () => {
      mocks.systemMetadata.get.mockImplementation((key) =>
        Promise.resolve(key === SystemMetadataKey.CommunityState ? ({ lastUpdate: '2026-01-01' } as never) : null),
      );

      await expect(sut.handlePlaceNameBackfill()).resolves.toBe(JobStatus.Success);

      expect(mocks.map.matchCommunities).not.toHaveBeenCalled();
    });
  });

  describe('handleLandmarkMatchAll', () => {
    it('should re-match every asset', async () => {
      mocks.map.matchAllLandmarks.mockResolvedValue();

      await expect(sut.handleLandmarkMatchAll()).resolves.toBe(JobStatus.Success);
      expect(mocks.map.matchAllLandmarks).toHaveBeenCalledTimes(1);
      expect(mocks.map.setPlacesRestoring).toHaveBeenCalledWith(false);
    });

    it('should clear the places notice even when the re-match fails (FL-402)', async () => {
      mocks.map.matchAllLandmarks.mockRejectedValue(new Error('database went away'));

      await expect(sut.handleLandmarkMatchAll()).rejects.toThrow('database went away');
      expect(mocks.map.setPlacesRestoring).toHaveBeenCalledWith(false);
    });
  });

  describe('landmark inference', () => {
    it('runs local inference with reverse geocoding enabled', async () => {
      mocks.map.inferLandmarks.mockResolvedValue();
      await expect(sut.handleLandmarkInfer({ id: 'photo' })).resolves.toBe(JobStatus.Success);
      expect(mocks.map.inferLandmarks).toHaveBeenCalledWith('photo');
    });

    it('skips inference with reverse geocoding disabled', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ reverseGeocoding: { enabled: false } });
      await expect(sut.handleLandmarkInfer({})).resolves.toBe(JobStatus.Skipped);
      expect(mocks.map.inferLandmarks).not.toHaveBeenCalled();
    });

    // FL-2473
    describe('the pass over the whole library', () => {
      const now = new Date('2026-12-28T03:00:00.000Z');
      const last = (state?: { signature: string; after?: string; since?: string }) =>
        mocks.map.landmarkPassState.mockResolvedValue(state);

      beforeEach(() => {
        // only the clock: the pass really pauses between pages
        vi.useFakeTimers({ now, toFake: ['Date'] });
        mocks.config.getEnv.mockReturnValue(mockEnvData({ environment: FrameleafEnvironment.Testing }));
        mocks.map.inferLandmarks.mockResolvedValue();
        mocks.map.advanceLandmarkPass.mockResolvedValue();
      });
      afterEach(() => {
        vi.useRealTimers();
      });

      it.each(['1', '1:331734:-328181:1354028'])(
        'looks at no photo once a pass has finished, whatever was added or moved since (%s)',
        async (signature) => {
          last({ signature, since: '2026-12-27T03:00:00.000Z' });
          await expect(sut.handleLandmarkInfer({})).resolves.toBe(JobStatus.Success);
          expect(mocks.map.inferLandmarks).not.toHaveBeenCalled();
          expect(mocks.map.setLandmarkPassState).not.toHaveBeenCalled();
          expect(mocks.map.advanceLandmarkPass).not.toHaveBeenCalled();
        },
      );

      it('does not begin while every landmark is being matched again, which asks for a pass itself when it ends', async () => {
        last();
        mocks.systemMetadata.get.mockImplementation((key) =>
          Promise.resolve(
            (key === Enums.SystemMetadataKey.ReverseGeocodingState ? { restoring: true } : null) as never,
          ),
        );
        await expect(sut.handleLandmarkInfer({})).resolves.toBe(JobStatus.Skipped);
        expect(mocks.map.inferLandmarks).not.toHaveBeenCalled();
        expect(mocks.map.setLandmarkPassState).not.toHaveBeenCalled();
      });

      it('goes on from where a pass was stopped, and remembers how far it has come', async () => {
        last({ signature: '1:331734:5:6', after: 'photo-500', since: '2026-12-26T03:00:00.000Z' });
        mocks.map.inferLandmarks.mockImplementation(async (_id, pass) => {
          await pass?.onPage('photo-600');
          expect(mocks.map.advanceLandmarkPass).toHaveBeenLastCalledWith(
            { signature: '1:331734:5:6', since: '2026-12-26T03:00:00.000Z' },
            { signature: '1:331734:5:6', after: 'photo-600', since: '2026-12-26T03:00:00.000Z' },
          );
        });
        await expect(sut.handleLandmarkInfer({})).resolves.toBe(JobStatus.Success);
        expect(mocks.map.inferLandmarks).toHaveBeenCalledWith(undefined, {
          after: 'photo-500',
          onPage: expect.any(Function),
        });
        // finished
        expect(mocks.map.advanceLandmarkPass).toHaveBeenLastCalledWith(
          { signature: '1:331734:5:6', since: '2026-12-26T03:00:00.000Z' },
          { signature: '1:331734:5:6', since: '2026-12-26T03:00:00.000Z' },
        );
      });

      it.each([
        ['the last pass followed older rules', { signature: '0:1:2:3', since: '2026-12-27T03:00:00.000Z' }],
        ['no pass has run yet', undefined],
      ])('starts from the first photo when %s', async (_case, state) => {
        last(state);
        await expect(sut.handleLandmarkInfer({})).resolves.toBe(JobStatus.Success);
        // recorded as begun before the first photo, so a pass stopped at once is not taken for a finished one
        expect(mocks.map.setLandmarkPassState).toHaveBeenCalledExactlyOnceWith({
          signature: '1',
          after: '',
          since: now.toISOString(),
        });
        expect(mocks.map.inferLandmarks).toHaveBeenCalledWith(undefined, {
          after: '',
          onPage: expect.any(Function),
        });
        expect(mocks.map.advanceLandmarkPass).toHaveBeenLastCalledWith(
          { signature: '1', since: now.toISOString() },
          { signature: '1', since: now.toISOString() },
        );
      });

      describe('with quiet hours (FL-2529)', () => {
        beforeEach(() => {
          mocks.config.getEnv.mockReturnValue(mockEnvData({}));
          mocks.systemMetadata.get.mockImplementation((key) =>
            Promise.resolve((key === SystemMetadataKey.SystemConfig ? { server: { timeZone: 'UTC' } } : null) as never),
          );
        });

        it('reads nothing by day, as after a restart, and asks for the pass again tonight', async () => {
          last();
          vi.setSystemTime(new Date('2026-12-28T12:00:00.000Z'));
          await expect(sut.handleLandmarkInfer({})).resolves.toBe(JobStatus.Skipped);
          expect(mocks.map.inferLandmarks).not.toHaveBeenCalled();
          expect(mocks.job.queue).toHaveBeenCalledExactlyOnceWith({
            name: JobName.LandmarkInfer,
            data: { delay: expect.any(Number) },
          });
        });

        it('asks for nothing tonight once a pass has finished', async () => {
          vi.setSystemTime(new Date('2026-12-28T12:00:00.000Z'));
          last({ signature: '1', since: '2026-12-27T03:00:00.000Z' });
          await expect(sut.handleLandmarkInfer({})).resolves.toBe(JobStatus.Success);
          expect(mocks.job.queue).not.toHaveBeenCalled();
        });

        it('still looks at a single photo by day', async () => {
          vi.setSystemTime(new Date('2026-12-28T12:00:00.000Z'));
          await expect(sut.handleLandmarkInfer({ id: 'photo' })).resolves.toBe(JobStatus.Success);
          expect(mocks.map.inferLandmarks).toHaveBeenCalledWith('photo');
        });

        it('stops after the page it is on when quiet hours end, and keeps its place', async () => {
          vi.setSystemTime(new Date('2026-12-28T00:30:00.000Z'));
          last({ signature: '1:331734:5:6', after: 'photo-500', since: '2026-12-26T03:00:00.000Z' });
          mocks.map.inferLandmarks.mockImplementation(async (_id, pass) => {
            vi.setSystemTime(new Date('2026-12-28T12:00:00.000Z'));
            await expect(pass?.onPage('photo-600')).resolves.toBe(false);
          });
          await expect(sut.handleLandmarkInfer({})).resolves.toBe(JobStatus.Skipped);
          expect(mocks.map.advanceLandmarkPass).toHaveBeenCalledExactlyOnceWith(
            { signature: '1:331734:5:6', since: '2026-12-26T03:00:00.000Z' },
            { signature: '1:331734:5:6', after: 'photo-600', since: '2026-12-26T03:00:00.000Z' },
          );
        });
      });

      it('leaves a stopped pass to be taken up again', async () => {
        last({ signature: '1:331734:5:6', after: 'photo-500', since: '2026-12-26T03:00:00.000Z' });
        mocks.map.inferLandmarks.mockRejectedValue(new Error('cancelled'));
        await expect(sut.handleLandmarkInfer({})).rejects.toThrow('cancelled');
        expect(mocks.map.advanceLandmarkPass).not.toHaveBeenCalled();
      });

      it('forgets the last pass while landmarks are off, so photos added meanwhile get their turn', async () => {
        mocks.systemMetadata.get.mockResolvedValue({ reverseGeocoding: { enabled: false } });
        await sut.onLandmarkMetadataExtracted({ assetId: 'photo', userId: 'owner' });
        expect(mocks.map.setLandmarkPassState).toHaveBeenCalledWith();
        expect(mocks.job.queue).not.toHaveBeenCalled();
      });

      it('forgets the last pass as soon as landmarks are switched off', async () => {
        await sut.onConfigUpdate({
          newConfig: { ...defaults, reverseGeocoding: { enabled: false } },
          oldConfig: defaults,
        } as never);
        expect(mocks.map.setLandmarkPassState).toHaveBeenCalledExactlyOnceWith();
      });

      it('keeps the last pass when another setting changes', async () => {
        await sut.onConfigUpdate({ newConfig: defaults, oldConfig: defaults } as never);
        expect(mocks.map.setLandmarkPassState).not.toHaveBeenCalled();
      });

      it('forgets the last pass before every landmark is matched again, which removes what was inferred', async () => {
        mocks.map.matchAllLandmarks.mockImplementation(() => {
          expect(mocks.map.setLandmarkPassState).toHaveBeenCalledExactlyOnceWith();
          return Promise.resolve();
        });
        await sut.handleLandmarkMatchAll();
        expect(mocks.map.matchAllLandmarks).toHaveBeenCalled();
      });

      it('forgets it again once matching is over, before the next pass is asked for: one may have begun meanwhile', async () => {
        mocks.map.matchAllLandmarks.mockResolvedValue();
        mocks.job.queue.mockImplementation(() => {
          expect(mocks.map.setLandmarkPassState).toHaveBeenCalledTimes(2);
          return Promise.resolve() as never;
        });
        await sut.handleLandmarkMatchAll();
        expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.LandmarkInfer });
        expect(mocks.map.setLandmarkPassState).toHaveBeenNthCalledWith(2);
      });

      it('asks for the next pass only once matching is no longer under way, or that pass would not begin', async () => {
        mocks.map.matchAllLandmarks.mockResolvedValue();
        mocks.job.queue.mockImplementation(() => {
          expect(mocks.map.setPlacesRestoring).toHaveBeenCalledWith(false);
          return Promise.resolve() as never;
        });
        await sut.handleLandmarkMatchAll();
        expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.LandmarkInfer });
      });

      it('forgets it again when matching fails part of the way', async () => {
        mocks.map.matchAllLandmarks.mockRejectedValue(new Error('database went away'));
        await expect(sut.handleLandmarkMatchAll()).rejects.toThrow('database went away');
        expect(mocks.map.setLandmarkPassState).toHaveBeenCalledTimes(2);
      });
    });

    it('queues a backfill for existing photos during nightly maintenance', async () => {
      await sut.onNightlyLandmarkInference();
      expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.LandmarkInfer });
    });

    it('identifies the metadata inference follow-up separately from embedding work', async () => {
      await sut.onLandmarkMetadataExtracted({ assetId: 'photo', userId: 'owner' });
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.LandmarkInfer,
        data: { id: 'photo', trigger: 'metadata' },
      });
    });
  });

  describe('configuration lifecycle', () => {
    it('applies initial metadata concurrency on config init', () => {
      const metadataRepo = mocks.metadata;
      const initialConfig = defaults;
      sut.onConfigInit({ newConfig: initialConfig });
      expect(metadataRepo.setMaxConcurrency).toHaveBeenCalledTimes(1);
      expect(metadataRepo.setMaxConcurrency).toHaveBeenCalledWith(defaults.job.metadataExtraction.concurrency);
    });

    it('updates metadata concurrency when config changes', async () => {
      const updated = structuredClone(defaults);
      updated.job.metadataExtraction.concurrency = 10;
      const metadataRepo = mocks.metadata;

      await sut.onConfigUpdate({ oldConfig: defaults, newConfig: updated });

      expect(metadataRepo.setMaxConcurrency).toHaveBeenCalledTimes(1);
      expect(metadataRepo.setMaxConcurrency).toHaveBeenCalledWith(10);
    });
  });

  describe('queueing metadata extraction', () => {
    it('includes uninspected older images only behind the HDR processing gate', async () => {
      try {
        mocks.assetJob.selectionForMetadataExtraction.mockReturnValue({ selected: [] } as never);
        await sut.handleQueueMetadataExtraction({ force: false });
        expect(mocks.assetJob.selectionForMetadataExtraction).toHaveBeenCalledWith(false, true);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it.each([
      { label: 'queues only unextracted assets when force is false', force: false },
      { label: 'queues all assets when force is true', force: true },
    ])('$label', async ({ force }) => {
      const candidate = AssetFactory.create();
      const selection = { selected: [candidate] } as never;
      const { assetJob, job } = mocks;
      assetJob.selectionForMetadataExtraction.mockReturnValue(selection);

      const status = await sut.handleQueueMetadataExtraction({ force });

      expect(status).toBe(JobStatus.Success);
      expect(assetJob.selectionForMetadataExtraction).toHaveBeenCalledWith(force, true);
      expect(job.queueSelection).toHaveBeenCalledWith(JobName.AssetExtractMetadata, selection);
    });
  });

  describe('metadata extraction execution', () => {
    it('schedules Boards postprocessing for opaque uploads without reading their metadata', async () => {
      const asset = AssetFactory.from({
        originalFileName: 'Workbook.xlsx',
        originalPath: '/upload/workbook.bin',
        libraryScope: LibraryScope.Design,
        type: AssetType.Other,
      }).build();
      const data = { id: asset.id, source: 'upload' as const };
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      await sut.handleMetadataExtraction(data);
      expect(mocks.metadata.readTags).not.toHaveBeenCalled();
      expect(mocks.asset.upsertJobStatus).toHaveBeenCalledWith({
        assetId: asset.id,
        metadataExtractedAt: expect.any(Date),
      });
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.AssetMetadataPostprocess,
        data: { ...data, firstExtraction: true },
      });
    });

    it('reads the tags of a sealed original from a plain copy and seals the item again (FL-721)', async () => {
      const asset = AssetFactory.create();
      const locked = await lockedFixture(asset.ownerId);
      try {
        locked.loadKey();
        const originalPath = await locked.seal('IMG_0001.jpg', 'plain jpeg', 'image/jpeg');
        mocks.assetJob.getForMetadataExtraction.mockResolvedValue({ ...getForMetadataExtraction(asset), originalPath });
        mocks.asset.getLockedEncryptionItems.mockResolvedValue([
          { id: asset.id, ownerId: asset.ownerId, pending: false, mode: 'pin' as const },
        ]);
        const read: string[] = [];
        mocks.metadata.readTags.mockReset();
        mocks.metadata.readTags.mockImplementation(async (path) => {
          read.push(path);
          expect(await readFile(path, 'utf8')).toBe('plain jpeg');
          return {};
        });

        await sut.handleMetadataExtraction({ id: asset.id });

        expect(read.length).toBeGreaterThan(0);
        expect(read.every((path) => path.startsWith(locked.tmp))).toBe(true);
        expect(await locked.copiesLeft()).toBe(0);
        expect(mocks.job.queueAll).toHaveBeenCalledWith([{ name: JobName.LockedSeal, data: { id: asset.id } }]);
      } finally {
        await locked.cleanup();
      }
    });

    it.each([false, true])(
      'starts publication writes concurrently and awaits their completion (faces: %s)',
      async (faces) => {
        const asset = AssetFactory.create();
        const writes = Promise.withResolvers<void>();
        const assetStarted = Promise.withResolvers<void>();
        const exifStarted = Promise.withResolvers<void>();
        const facesStarted = Promise.withResolvers<void>();
        mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
        mocks.systemMetadata.get.mockResolvedValue({ metadata: { faces: { import: faces } } });
        mockReadTags(makeFaceTags());
        mocks.asset.update.mockImplementation(async () => {
          assetStarted.resolve();
          await writes.promise;
          return;
        });
        mocks.asset.upsertExif.mockImplementation(async () => {
          exifStarted.resolve();
          await writes.promise;
          return true;
        });
        mocks.person.getDistinctNames.mockImplementation(async () => {
          facesStarted.resolve();
          await writes.promise;
          return [];
        });
        const extraction = sut.handleMetadataExtraction({ id: asset.id });
        try {
          await Promise.all([assetStarted.promise, exifStarted.promise, ...(faces ? [facesStarted.promise] : [])]);
          expect(mocks.asset.upsertJobStatus).not.toHaveBeenCalled();
          expect(mocks.event.emit).not.toHaveBeenCalled();
          if (!faces) {
            expect(mocks.person.getDistinctNames).not.toHaveBeenCalled();
          }
        } finally {
          writes.resolve();
          await extraction;
        }
        expect(mocks.asset.upsertJobStatus).toHaveBeenCalledOnce();
        expect(mocks.event.emit).toHaveBeenCalledWith(
          'AssetMetadataExtracted',
          expect.objectContaining({ assetId: asset.id }),
        );
      },
    );

    it('preserves synchronous asset-write errors and does not start later writes', async () => {
      const asset = AssetFactory.create();
      const failure = new Error('asset write rejected');
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.asset.update.mockImplementation(() => {
        throw failure;
      });
      await expect(sut.handleMetadataExtraction({ id: asset.id })).rejects.toBe(failure);
      expect(mocks.asset.upsertExif).not.toHaveBeenCalled();
      expect(mocks.asset.upsertJobStatus).not.toHaveBeenCalled();
      expect(mocks.event.emit).not.toHaveBeenCalled();
    });

    it('persists image encoding through existing source-checked metadata publication', async () => {
      const asset = AssetFactory.create({ originalFileName: 'IMG_1.HEIC' });
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      const encoding = {
        dynamicRange: 'hdr' as const,
        gainMap: 'apple-legacy' as const,
        referenceWhite: 203,
        reconstructionAvailable: false,
        fallbackReason: 'apple-gain-map-interpretation-unqualified',
      };
      mocks.media.inspectImageEncoding.mockResolvedValue(encoding);
      mocks.assetJob.setHdrInspectionGivenUp.mockResolvedValue();
      await sut.handleMetadataExtraction({ id: asset.id, source: 'upload' });
      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({
          exif: expect.objectContaining({ imageEncoding: { ...encoding, inspectionStatus: 'identified' } }),
        }),
      );
      // still unread by this decoder: recorded, so catching up does not inspect it again
      expect(mocks.assetJob.setHdrInspectionGivenUp).toHaveBeenCalledWith(asset.id, asset.checksum);
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it('names a Fireworks PNG from its own chunks and leaves an ordinary PNG alone (FL-1358)', async () => {
      const encoding = { dynamicRange: 'sdr' as const, gainMap: 'none', reconstructionAvailable: false };
      mocks.media.inspectImageEncoding.mockResolvedValue(encoding);
      for (const [originalPath, variant] of [
        ['test/fixtures/formats/design/fireworks.png', { variant: 'fireworks-png' }],
        ['/data/library/plain.png', {}],
      ] as const) {
        const asset = AssetFactory.create({ originalFileName: 'mockup.fw.png', originalPath });
        mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
        mocks.asset.upsertExif.mockClear();
        await sut.handleMetadataExtraction({ id: asset.id, source: 'upload' });
        expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
          expect.objectContaining({
            exif: expect.objectContaining({
              imageEncoding: { ...encoding, inspectionStatus: 'identified', ...variant },
            }),
          }),
        );
      }
    });

    it('records how many pages a PDF holds and inspects no encoding for a design file (FL-1358)', async () => {
      for (const [originalFileName, tags, imageEncoding] of [
        [
          'brochure.pdf',
          { PageCount: 12 },
          { dynamicRange: 'unknown', gainMap: 'none', reconstructionAvailable: false, pages: 12 },
        ],
        ['layers.psd', {}, null],
      ] as const) {
        const asset = AssetFactory.create({ originalFileName });
        mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
        mockReadTags(tags);
        mocks.asset.upsertExif.mockClear();
        await sut.handleMetadataExtraction({ id: asset.id, source: 'upload' });
        expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
          expect.objectContaining({ exif: expect.objectContaining({ imageEncoding }) }),
        );
      }
      expect(mocks.media.inspectImageEncoding).not.toHaveBeenCalled();
    });

    it('records a sanitized unknown result when HDR inspection fails instead of assuming SDR', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.media.inspectImageEncoding.mockRejectedValue(new Error('/private/source.heic GPSLatitude secret'));
      await sut.handleMetadataExtraction({ id: asset.id, source: 'upload' });
      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({
          exif: expect.objectContaining({
            imageEncoding: {
              dynamicRange: 'unknown',
              gainMap: 'none',
              reconstructionAvailable: false,
              inspectionStatus: 'failed',
              fallbackReason: 'inspection-unavailable',
            },
          }),
        }),
      );
      expect(JSON.stringify(mocks.logger.warn.mock.calls)).not.toContain('/private/');
    });

    it.each(['motion-photo', 'upload', 'copy'] as const)(
      'publishes the requested motion encode only after accepting metadata (%s)',
      async (source) => {
        const asset = AssetFactory.create({ type: AssetType.Video, visibility: AssetVisibility.Hidden });
        mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
        mocks.media.probe.mockResolvedValue(videoInfoStub.videoStreamHDR10);
        mocks.media.probePackets.mockResolvedValue(emptyPackets);
        await sut.handleMetadataExtraction({ id: asset.id, source });
        if (source === 'motion-photo') {
          expect(mocks.job.queue).toHaveBeenCalledExactlyOnceWith({
            name: JobName.AssetEncodeVideo,
            data: { id: asset.id },
          });
          expect(mocks.asset.upsertExif.mock.invocationCallOrder[0]).toBeLessThan(
            mocks.job.queue.mock.invocationCallOrder[0],
          );
          expect(mocks.asset.upsertJobStatus.mock.invocationCallOrder[0]).toBeLessThan(
            mocks.job.queue.mock.invocationCallOrder[0],
          );
        } else {
          expect(mocks.job.queue).not.toHaveBeenCalled();
        }
      },
    );

    it('does not release a motion encode when metadata persistence fails', async () => {
      const asset = AssetFactory.create({ type: AssetType.Video, visibility: AssetVisibility.Hidden });
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.media.probe.mockResolvedValue(videoInfoStub.videoStreamHDR10);
      mocks.media.probePackets.mockResolvedValue(emptyPackets);
      mocks.asset.upsertExif.mockRejectedValue(new Error('metadata persistence failed'));
      await expect(sut.handleMetadataExtraction({ id: asset.id, source: 'motion-photo' })).rejects.toThrow(
        'metadata persistence failed',
      );
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it('prepares metadata without mutation and rejects a source replaced before adoption', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags({ Make: 'Camera' });
      const execution: QueueExecution = {
        claim: {
          id: 'claim',
          token: 'token',
          name: 'fixture',
          queue: 'fixture',
          workerId: 'worker',
          attempt: 1,
          runId: null,
          itemKey: null,
          deadlineMs: 600_000,
          startedAt: new Date(),
          data: {},
        },
        signal: new AbortController().signal,
        progress: vi.fn(),
        progressUnits: 0,
        adoptions: [],
        followups: [],
        buffering: false,
      };
      await queueExecution.run(execution, () => sut.handleMetadataExtraction({ id: asset.id }));
      expect(mocks.asset.upsertExif).not.toHaveBeenCalled();
      expect(mocks.asset.update).not.toHaveBeenCalled();
      expect(mocks.asset.upsertJobStatus).not.toHaveBeenCalled();
      expect(execution.adoptions).toHaveLength(1);
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(
        getForMetadataExtraction({ ...asset, checksum: Buffer.from('replacement') }),
      );
      await expect(execution.adoptions[0]({} as never)).rejects.toThrow('Metadata source changed');
      expect(mocks.asset.upsertExif).not.toHaveBeenCalled();
    });

    it.each(['original', 'sidecar'])('rejects a failed %s read before destructive effects', async (source) => {
      const asset = AssetFactory.from().file({ type: AssetFileType.Sidecar }).build();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.metadata.readTags.mockReset();
      const failure = new Error('file read failed');
      if (source === 'sidecar') {
        mocks.metadata.readTags.mockResolvedValueOnce({});
      }
      mocks.metadata.readTags.mockRejectedValueOnce(failure);
      await expect(sut.handleMetadataExtraction({ id: asset.id })).rejects.toBe(failure);
      expect(mocks.asset.update).not.toHaveBeenCalled();
      expect(mocks.asset.upsertExif).not.toHaveBeenCalled();
      expect(mocks.asset.upsertJobStatus).not.toHaveBeenCalled();
      expect(mocks.tag.removeAssetTagValues).not.toHaveBeenCalled();
      expect(mocks.metadata.readJpegSignature).not.toHaveBeenCalled();
      expect(mocks.event.emit).not.toHaveBeenCalled();
    });

    it.each([
      { type: AssetType.Image, tags: { FileType: 'JPEG' }, locks: [], eligible: true },
      { type: AssetType.Image, tags: { FileType: 'PNG' }, locks: [], eligible: false },
      { type: AssetType.Video, tags: { FileType: 'JPEG' }, locks: [], eligible: false },
      { type: AssetType.Image, tags: { FileType: 'JPEG', Make: 'Recorded' }, locks: [], eligible: false },
      { type: AssetType.Image, tags: { FileType: 'JPEG' }, locks: ['model'], eligible: false },
      { type: AssetType.Image, tags: {}, locks: [], eligible: false },
    ])('bounds JPEG clues to eligible originals: %j', async ({ type, tags, locks, eligible }) => {
      const asset = AssetFactory.create({ type });
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      // Simulate persisted varchar[] camera locks beyond the public editable-property union.
      mocks.assetJob.getLockedPropertiesForMetadataExtraction.mockResolvedValue(locks as unknown as LockableProperty[]);
      mockReadTags(tags);
      mocks.media.probe.mockResolvedValue(videoInfoStub.noVideoStreams);
      mocks.metadata.readJpegSignature.mockResolvedValue({
        method: 'jpeg-signature',
        signature: 'digest',
        matches: 'Camera A, Camera B or editor',
      });
      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.metadata.readJpegSignature).toHaveBeenCalledTimes(eligible ? 1 : 0);
      if (eligible) {
        expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
          expect.objectContaining({
            exif: expect.objectContaining({ make: null, model: null }),
            cameraEvidence: expect.objectContaining({
              recorded: null,
              suggestion: expect.objectContaining({ matches: 'Camera A, Camera B or editor' }),
            }),
          }),
        );
      }
    });

    it('does not fingerprint sidecar identity or replace camera-locked evidence', async () => {
      const asset = AssetFactory.from().file({ type: AssetFileType.Sidecar }).build();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags({ FileType: 'JPEG' }, { Model: 'Recorded sidecar' });
      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.metadata.readJpegSignature).not.toHaveBeenCalled();
      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({ exif: expect.objectContaining({ model: 'Recorded sidecar' }) }),
      );
      // This mock represents a database row, not an owner-edit API request.
      mocks.assetJob.getLockedPropertiesForMetadataExtraction.mockResolvedValue([
        'make',
      ] as unknown as LockableProperty[]);
      mockReadTags({ FileType: 'JPEG' });
      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.asset.upsertExif.mock.calls.at(-1)?.[0].cameraEvidence).toBeUndefined();
    });

    it.each([null, { method: 'jpeg-signature' as const, signature: 'unknown', matches: null }])(
      'keeps unknown or missing clues separate from identity',
      async (suggestion) => {
        const asset = AssetFactory.create();
        mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
        mockReadTags({ FileType: 'JPEG' });
        mocks.metadata.readJpegSignature.mockResolvedValue(suggestion);
        await sut.handleMetadataExtraction({ id: asset.id });
        expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
          expect.objectContaining({
            exif: expect.objectContaining({ make: null, model: null }),
            cameraEvidence: expect.objectContaining({ suggestion }),
          }),
        );
      },
    );

    it('keeps valid extraction when optional fingerprinting fails', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags({ FileType: 'JPEG', ImageWidth: 10 });
      mocks.metadata.readJpegSignature.mockRejectedValue(new Error('optional read failed'));
      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({
          exif: expect.objectContaining({ exifImageWidth: 10 }),
          cameraEvidence: expect.objectContaining({ suggestion: null }),
        }),
      );
    });

    it.each(['', ' '.repeat(3), '----', 'Unknown (0)', 'n/a', ' N/A '])(
      'uses LensModel after an unusable earlier lens: %s',
      async (LensID) => {
        const asset = AssetFactory.create();
        mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
        mockReadTags({ LensID, LensModel: ' Recorded lens ' });
        await sut.handleMetadataExtraction({ id: asset.id });
        expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
          expect.objectContaining({ exif: expect.objectContaining({ lensModel: 'Recorded lens' }) }),
        );
      },
    );

    it('stores no lens when every lens candidate is a placeholder', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags({ LensID: 'n/a', LensType: ' N/A ', LensSpec: '----', LensModel: 'Unknown (0)' });
      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({ exif: expect.objectContaining({ lensModel: null }) }),
      );
    });

    it.each([
      [-1, -1],
      [0, null],
      [1, 1],
      [5, 5],
      [6, null],
      [-2, null],
      [1.5, null],
      ['3', null],
      [NaN, null],
    ])('imports rating %s as %s', async (Rating, rating) => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags({ Rating } as ImmichTags);
      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({ exif: expect.objectContaining({ rating }) }),
      );
    });

    const stubDefaultStat = () => {
      mocks.storage.stat.mockResolvedValue(makeFileStat(new Date('2022-01-01T00:00:00.000Z')));
    };
    beforeEach(stubDefaultStat);

    it('exits cleanly without writes when the target asset is missing', async () => {
      const { assetJob, asset } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(undefined);

      await sut.handleMetadataExtraction({ id: 'missing-asset-id' });

      expect(assetJob.getForMetadataExtraction).toHaveBeenCalledWith('missing-asset-id');
      expect(asset.upsertExif).not.toHaveBeenCalled();
      expect(asset.update).not.toHaveBeenCalled();
    });

    it('prefers a sidecar creation date over the embedded original date', async () => {
      const embeddedDate = new Date('2023-11-21T16:13:17.517Z');
      const xmpDate = new Date('2022-01-01T00:00:00.000Z');
      const item = AssetFactory.from().file({ type: AssetFileType.Sidecar }).build();
      const { assetJob } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(item));
      loadTags({ CreationDate: embeddedDate.toISOString() }, { CreationDate: xmpDate.toISOString() });

      await sut.handleMetadataExtraction({ id: item.id });

      expect(assetJob.getForMetadataExtraction).toHaveBeenCalledWith(item.id);
      expectExifWithSkip({ dateTimeOriginal: xmpDate });
      expectAssetUpdateMatch({ id: item.id, duration: null, fileCreatedAt: xmpDate, localDateTime: xmpDate });
    });

    it.each([
      {
        label: 'uses earlier modification timestamp when EXIF date is absent',
        createdAt: new Date('2022-01-01T00:00:00.000Z'),
        modifiedAt: new Date('2021-01-01T00:00:00.000Z'),
        expectedDate: new Date('2021-01-01T00:00:00.000Z'),
      },
      {
        label: 'uses earlier birth timestamp when EXIF date is absent',
        createdAt: new Date('2021-01-01T00:00:00.000Z'),
        modifiedAt: new Date('2022-01-01T00:00:00.000Z'),
        expectedDate: new Date('2021-01-01T00:00:00.000Z'),
      },
    ])('$label', async ({ createdAt, modifiedAt, expectedDate }) => {
      const item = AssetFactory.create();
      const { assetJob, storage } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(item));
      storage.stat.mockResolvedValue(makeFileStat(modifiedAt, createdAt));
      mockReadTags({}, {});

      await sut.handleMetadataExtraction({ id: item.id });

      expect(assetJob.getForMetadataExtraction).toHaveBeenCalledWith(item.id);
      expectExifWithSkip({ dateTimeOriginal: expectedDate });
      expectNullDimsUpdate(item.id, expectedDate, modifiedAt, expectedDate);
    });

    describe('the date in the file name (FL-912)', () => {
      const copiedAt = new Date('2024-03-10T09:00:00.000Z');
      const stats = {
        size: 123_456,
        mtime: copiedAt,
        mtimeMs: copiedAt.valueOf(),
        birthtimeMs: copiedAt.valueOf(),
      } as Stats;
      const setup = (originalFileName: string) => {
        const asset = AssetFactory.create({ originalFileName, fileCreatedAt: copiedAt });
        mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
        mocks.storage.stat.mockResolvedValue(stats);
        return asset;
      };

      it('dates a file with no date of its own from its name, not from when it was copied', async () => {
        const asset = setup('IMG_20230512_134501.jpg');
        mockReadTags();
        await sut.handleMetadataExtraction({ id: asset.id });
        const date = new Date('2023-05-12T13:45:01.000Z');
        expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
          expect.objectContaining({ exif: expect.objectContaining({ dateTimeOriginal: date }) }),
        );
        expect(mocks.asset.update).toHaveBeenCalledWith(
          expect.objectContaining({ id: asset.id, fileCreatedAt: date, localDateTime: date }),
        );
      });

      it('dates a WhatsApp file at noon on the day in its name', async () => {
        const asset = setup('IMG-20230512-WA0001.jpg');
        mockReadTags();
        await sut.handleMetadataExtraction({ id: asset.id });
        expect(mocks.asset.update).toHaveBeenCalledWith(
          expect.objectContaining({ localDateTime: new Date('2023-05-12T12:00:00.000Z') }),
        );
      });

      it('leaves a file with an EXIF date as it is', async () => {
        const asset = setup('IMG_20230512_134501.jpg');
        mockReadTags({ DateTimeOriginal: '2022:01:01 00:00:00' });
        await sut.handleMetadataExtraction({ id: asset.id });
        expect(mocks.asset.update).toHaveBeenCalledWith(
          expect.objectContaining({ localDateTime: new Date('2022-01-01T00:00:00.000Z') }),
        );
      });

      it('uses the file date when metadata.dateFromFileName is off', async () => {
        const asset = setup('IMG_20230512_134501.jpg');
        mocks.systemMetadata.get.mockResolvedValue({ metadata: { dateFromFileName: false } });
        mockReadTags();
        await sut.handleMetadataExtraction({ id: asset.id });
        expect(mocks.asset.update).toHaveBeenCalledWith(expect.objectContaining({ localDateTime: copiedAt }));
      });

      it('keeps both EXIF offsets for the Date & Time Doctor', async () => {
        const asset = setup('DSC01234.JPG');
        mockReadTags({ DateTimeOriginal: '2022:01:01 00:00:00', OffsetTimeOriginal: '+01:00', OffsetTime: '+02:00' });
        await sut.handleMetadataExtraction({ id: asset.id });
        expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
          expect.objectContaining({
            exif: expect.objectContaining({ offsetTimeOriginal: '+01:00', offsetTime: '+02:00' }),
          }),
        );
      });
    });

    it('reads a file date with no EXIF date in the zone stored for the item (FL-698)', async () => {
      // Saved at 11:08 p.m. on Oct 29 in Edmonton (UTC-6): the local date is Oct 29, not 5:08 a.m. on Oct 30.
      const savedAt = new Date('2026-10-30T05:08:00.000Z');
      const asset = AssetFactory.create({ fileCreatedAt: savedAt });
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.asset.getForMetadataExtractionTags.mockResolvedValue({
        ...noPlace,
        tags: [],
        timeZone: 'UTC-6',
        updateId: '00000000-0000-0000-0000-000000000001',
      });
      mocks.storage.stat.mockResolvedValue({
        size: 123_456,
        mtime: savedAt,
        mtimeMs: savedAt.valueOf(),
        birthtimeMs: savedAt.valueOf(),
      } as Stats);
      mockReadTags();

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({
          exif: expect.objectContaining({ dateTimeOriginal: savedAt, timeZone: 'UTC-6' }),
        }),
      );
      expect(mocks.asset.update).toHaveBeenCalledWith(
        expect.objectContaining({ localDateTime: new Date('2026-10-29T23:08:00.000Z') }),
      );
    });

    it('resolves dateTimeOriginal identically regardless of host process TZ', async () => {
      Object.assign(process.env, { TZ: 'America/Los_Angeles' });
      const item = AssetFactory.create();
      const { assetJob, asset } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(item));
      loadTags({ DateTimeOriginal: '2022:01:01 00:00:00' });

      await sut.handleMetadataExtraction({ id: item.id });

      const expectedIso = new Date('2022-01-01T00:00:00.000Z');
      expectExifWithSkip({ dateTimeOriginal: expectedIso });
      expect(asset.update).toHaveBeenCalledWith(expect.objectContaining({ localDateTime: expectedIso }));
    });

    it('coerces single-element numeric arrays such as ISO lists', async () => {
      const item = AssetFactory.create();
      const { assetJob, storage } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(item));
      storage.stat.mockResolvedValue(makeFileStat(item.fileModifiedAt, item.fileCreatedAt));
      loadTags({ ISO: [160] });

      await sut.handleMetadataExtraction({ id: item.id });

      expect(assetJob.getForMetadataExtraction).toHaveBeenCalledWith(item.id);
      expectExifWithSkip({ iso: 160 });
      expectNullDimsUpdate(item.id, item.fileCreatedAt, item.fileModifiedAt);
    });

    it('preserves GPS coordinates while clearing place fields when reverse geocoding is disabled', async () => {
      const item = AssetFactory.from().exif().build();
      const { assetJob, storage, systemMetadata } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(item));
      systemMetadata.get.mockResolvedValue({ reverseGeocoding: { enabled: false } });
      storage.stat.mockResolvedValue(makeFileStat(item.fileModifiedAt, item.fileCreatedAt));
      mockReadTags({ GPSLatitude: item.exifInfo.latitude!, GPSLongitude: item.exifInfo.longitude! });

      await sut.handleMetadataExtraction({ id: item.id });

      expect(assetJob.getForMetadataExtraction).toHaveBeenCalledWith(item.id);
      expectExifWithSkip({ city: null, state: null, country: null });
      expectNullDimsUpdate(item.id, item.fileCreatedAt, item.fileModifiedAt);
    });

    it('populates city, state, and country via reverse geocoding when enabled', async () => {
      const item = AssetFactory.from().exif({ latitude: 10, longitude: 20 }).build();
      const { assetJob, storage, systemMetadata, map } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(item));
      systemMetadata.get.mockResolvedValue({ reverseGeocoding: { enabled: true } });
      map.reverseGeocode.mockResolvedValue({ city: 'City', state: 'State', country: 'Country' });
      storage.stat.mockResolvedValue(makeFileStat(item.fileModifiedAt, item.fileCreatedAt));
      loadTags({ GPSLatitude: 10, GPSLongitude: 20 });

      await sut.handleMetadataExtraction({ id: item.id });

      expect(assetJob.getForMetadataExtraction).toHaveBeenCalledWith(item.id);
      expectExifWithSkip({ city: 'City', state: 'State', country: 'Country' });
      expectNullDimsUpdate(item.id, item.fileCreatedAt, item.fileModifiedAt);
    });

    it('keeps a location the owner removed or set instead of reading the file coordinates (FL-51)', async () => {
      const asset = AssetFactory.from().exif({ latitude: null, longitude: null }).build();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.assetJob.getLockedPropertiesForMetadataExtraction.mockResolvedValue(['latitude', 'longitude']);
      mocks.systemMetadata.get.mockResolvedValue({ reverseGeocoding: { enabled: true } });
      mocks.storage.stat.mockResolvedValue({
        size: 123_456,
        mtime: asset.fileModifiedAt,
        mtimeMs: asset.fileModifiedAt.valueOf(),
        birthtimeMs: asset.fileCreatedAt.valueOf(),
      } as Stats);
      mockReadTags({ GPSLatitude: 10, GPSLongitude: 20 });

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.map.reverseGeocode).not.toHaveBeenCalled();
      const [{ exif }] = mocks.asset.upsertExif.mock.calls.at(-1)!;
      expect(exif).not.toHaveProperty('city');
      expect(exif).not.toHaveProperty('state');
      expect(exif).not.toHaveProperty('country');
    });

    it.each([
      { stored: { city: null, state: null, country: null }, geocoded: true },
      { stored: { city: 'Lyon', state: 'Rhône', country: 'France' }, geocoded: false },
    ])('names the place of imported coordinates once, keeping a stored place (%#)', async ({ stored, geocoded }) => {
      const asset = AssetFactory.from().exif().build();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.assetJob.getLockedPropertiesForMetadataExtraction.mockResolvedValue(['latitude', 'longitude']);
      mocks.asset.getForMetadataExtractionTags.mockResolvedValue({
        ...noPlace,
        tags: null,
        updateId: 'update',
        timeZone: null,
        latitude: 48.85,
        longitude: 2.35,
        ...stored,
      } as never);
      mocks.systemMetadata.get.mockResolvedValue({ reverseGeocoding: { enabled: true } });
      mocks.map.reverseGeocode.mockResolvedValue({ country: 'France', state: 'Île-de-France', city: 'Paris' });
      mocks.storage.stat.mockResolvedValue({
        size: 123_456,
        mtime: asset.fileModifiedAt,
        mtimeMs: asset.fileModifiedAt.valueOf(),
        birthtimeMs: asset.fileCreatedAt.valueOf(),
      } as Stats);
      mockReadTags({ GPSLatitude: 10, GPSLongitude: 20 });

      await sut.handleMetadataExtraction({ id: asset.id });

      const [{ exif }] = mocks.asset.upsertExif.mock.calls.at(-1)!;
      if (geocoded) {
        // the stored (imported) coordinates, never the file's own
        expect(mocks.map.reverseGeocode).toHaveBeenCalledExactlyOnceWith({ latitude: 48.85, longitude: 2.35 });
        expect(exif).toMatchObject({ city: 'Paris', state: 'Île-de-France', country: 'France' });
      } else {
        expect(mocks.map.reverseGeocode).not.toHaveBeenCalled();
        expect(exif).not.toHaveProperty('city');
      }
    });

    it('clears coordinates at null island (0, 0)', async () => {
      const item = AssetFactory.create();
      const { assetJob } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(item));
      mockReadTags({ GPSLatitude: 0, GPSLongitude: 0 });

      await sut.handleMetadataExtraction({ id: item.id });

      expect(assetJob.getForMetadataExtraction).toHaveBeenCalledWith(item.id);
      expectExifWithSkip({ latitude: null, longitude: null });
    });

    it.each([
      {
        label: 'imports single tag from TagsList',
        storedTags: ['Parent'],
        exif: { TagsList: ['Parent'] },
        expectedValues: ['Parent'],
      },
      {
        label: 'imports string Keywords tag',
        storedTags: ['Parent'],
        exif: { Keywords: 'Parent' },
        expectedValues: ['Parent'],
      },
      {
        label: 'imports array Keywords tag',
        storedTags: ['Parent'],
        exif: { Keywords: ['Parent'] },
        expectedValues: ['Parent'],
      },
      {
        label: 'stringifies numeric entries inside Keywords arrays',
        storedTags: ['Parent', '2024'],
        exif: { Keywords: ['Parent', 2024] },
        expectedValues: ['Parent', '2024'],
      },
    ])('$label', async ({ storedTags, exif, expectedValues }) => {
      const item = AssetFactory.create();
      const { assetJob, asset, tag } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(item));
      asset.getForMetadataExtractionTags.mockResolvedValue({
        ...noPlace,
        tags: storedTags,
        timeZone: null,
        updateId: '00000000-0000-0000-0000-000000000001',
      });
      mockReadTags(exif as Partial<ImmichTags>);
      tag.upsertValue.mockResolvedValue(tagStub.parentUpsert);

      await sut.handleMetadataExtraction({ id: item.id });

      for (const val of expectedValues) {
        expect(tag.upsertValue).toHaveBeenCalledWith({ userId: item.ownerId, value: val, parent: undefined });
      }
    });

    it.each([
      {
        label: 'builds parent-child hierarchy from TagsList',
        storedTags: ['Parent/Child'],
        exif: { TagsList: ['Parent/Child'] },
        expectedCalls: [
          [1, { value: 'Parent', parentId: undefined }],
          [2, { value: 'Parent/Child', parentId: 'tag-parent' }],
        ],
        responses: [tagStub.parentUpsert, tagStub.childUpsert],
      },
      {
        label: 'builds parent-child hierarchy from slash-delimited Keywords',
        storedTags: ['Parent/Child'],
        exif: { Keywords: 'Parent/Child' },
        expectedCalls: [
          [1, { value: 'Parent', parentId: undefined }],
          [2, { value: 'Parent/Child', parentId: 'tag-parent' }],
        ],
        responses: [tagStub.parentUpsert, tagStub.parentUpsert],
      },
      {
        label: 'prefers TagsList over Keywords when both exist',
        storedTags: ['Parent/Child', 'Child'],
        exif: { Keywords: 'Child', TagsList: ['Parent/Child'] },
        expectedCalls: [
          [2, { value: 'Parent', parentId: undefined }],
          [3, { value: 'Parent/Child', parentId: 'tag-parent' }],
        ],
        responses: [tagStub.parentUpsert, tagStub.parentUpsert, tagStub.parentUpsert],
      },
    ])('$label', async ({ storedTags, exif, expectedCalls, responses }) => {
      const item = AssetFactory.create();
      const { assetJob, asset, tag } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(item));
      asset.getForMetadataExtractionTags.mockResolvedValue({
        ...noPlace,
        tags: storedTags,
        timeZone: null,
        updateId: '00000000-0000-0000-0000-000000000001',
      });
      mockReadTags(exif as Partial<ImmichTags>);
      for (const res of responses) {
        tag.upsertValue.mockResolvedValueOnce(res);
      }

      await sut.handleMetadataExtraction({ id: item.id });

      for (const [nth, expected] of expectedCalls as Array<[number, { value: string; parentId: string | undefined }]>) {
        expect(tag.upsertValue).toHaveBeenNthCalledWith(nth, { userId: item.ownerId, ...expected });
      }
    });

    it('imports pipe-delimited hierarchy and flat tags from HierarchicalSubject', async () => {
      const item = AssetFactory.create();
      const { assetJob, asset, tag } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(item));
      asset.getForMetadataExtractionTags.mockResolvedValue({
        ...noPlace,
        tags: ['Parent/Child', 'TagA'],
        timeZone: null,
        updateId: '00000000-0000-0000-0000-000000000001',
      });
      loadTags({ HierarchicalSubject: ['Parent|Child', 'TagA'] });
      tag.upsertValue
        .mockResolvedValueOnce(tagStub.parentUpsert)
        .mockResolvedValueOnce(tagStub.childUpsert)
        .mockResolvedValueOnce({ ...tagStub.parentUpsert, id: 'tag-a', value: 'TagA' });

      await sut.handleMetadataExtraction({ id: item.id });

      expectTagUpsertAt(1, item.ownerId, { value: 'Parent', parentId: undefined });
      expectTagUpsertAt(2, item.ownerId, { value: 'Parent/Child', parentId: 'tag-parent' });
      expectTagUpsertAt(3, item.ownerId, { value: 'TagA', parent: undefined });
    });

    it.each([
      { tags: { HierarchicalSubject: ['A/B|C/D', '|A||B|', 2024] }, expected: ['A|B/C|D', '/A//B/', '2024'] },
      { tags: { TagsList: [], HierarchicalSubject: ['ignored'], Keywords: ['ignored'] }, expected: [] },
      { tags: { HierarchicalSubject: [], Keywords: ['ignored'] }, expected: [] },
    ])('preserves raw hierarchy delimiters and empty-list precedence: $tags', async ({ tags, expected }) => {
      const item = AssetFactory.create();
      const { assetJob, asset, tag } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(item));
      asset.getForMetadataExtractionTags.mockResolvedValue({
        ...noPlace,
        tags: expected,
        timeZone: null,
        updateId: 'fixture',
      });
      tag.upsertValue.mockResolvedValue(tagStub.parentUpsert);
      loadTags(tags);

      await sut.handleMetadataExtraction({ id: item.id });

      expect(asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({
          exif: expect.objectContaining({ tags: expected.length > 0 ? expected : null }),
        }),
      );
    });

    it('stringifies numeric items inside HierarchicalSubject lists', async () => {
      const item = AssetFactory.create();
      const { assetJob, asset, tag } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(item));
      asset.getForMetadataExtractionTags.mockResolvedValue({
        ...noPlace,
        tags: ['Parent', '2024'],
        timeZone: null,
        updateId: '00000000-0000-0000-0000-000000000001',
      });
      mockReadTags({ HierarchicalSubject: ['Parent', 2024] as unknown as string[] });
      tag.upsertValue.mockResolvedValue(tagStub.parentUpsert);

      await sut.handleMetadataExtraction({ id: item.id });

      expect(tag.upsertValue).toHaveBeenCalledWith({ userId: item.ownerId, value: 'Parent', parent: undefined });
      expect(tag.upsertValue).toHaveBeenCalledWith({ userId: item.ownerId, value: '2024', parent: undefined });
    });

    it('escapes forward slashes inside HierarchicalSubject labels', async () => {
      const item = AssetFactory.create();
      const { assetJob, asset, tag } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(item));
      asset.getForMetadataExtractionTags.mockResolvedValue({
        ...noPlace,
        tags: ['Mom|Dad'],
        timeZone: null,
        updateId: '00000000-0000-0000-0000-000000000001',
      });
      loadTags({ HierarchicalSubject: ['Mom/Dad'] });
      tag.upsertValue.mockResolvedValueOnce(tagStub.parentUpsert);

      await sut.handleMetadataExtraction({ id: item.id });

      expect(tag.upsertValue).toHaveBeenCalledWith({ userId: item.ownerId, value: 'Mom|Dad', parent: undefined });
    });

    it('prefers TagsList over HierarchicalSubject when both are supplied', async () => {
      const item = AssetFactory.create();
      const { assetJob, asset, tag } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(item));
      asset.getForMetadataExtractionTags.mockResolvedValue({
        ...noPlace,
        tags: ['Parent/Child', 'Parent2/Child2'],
        timeZone: null,
        updateId: '00000000-0000-0000-0000-000000000001',
      });
      loadTags({ HierarchicalSubject: ['Parent2|Child2'], TagsList: ['Parent/Child'] });
      tag.upsertValue.mockResolvedValue(tagStub.parentUpsert);

      await sut.handleMetadataExtraction({ id: item.id });

      expectTagUpsertAt(1, item.ownerId, { value: 'Parent', parentId: undefined });
      expectTagUpsertAt(2, item.ownerId, { value: 'Parent/Child', parentId: 'tag-parent' });
    });

    it('should remove the tags the file no longer lists', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      let stored = {
        ...noPlace,
        tags: ['Parent/Child', 'Kept'],
        timeZone: null,
        updateId: '00000000-0000-0000-0000-000000000001',
      };
      mocks.asset.getForMetadataExtractionTags.mockImplementation(() => Promise.resolve(stored));
      mocks.asset.upsertExif.mockImplementation(() => {
        stored = { ...stored, tags: ['Kept'], updateId: '00000000-0000-0000-0000-000000000002' };
        return Promise.resolve(true);
      });
      mockReadTags({ TagsList: ['Kept'] });
      mocks.tag.upsertValue.mockResolvedValue(tagStub.parentUpsert);

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.tag.removeAssetTagValues).toHaveBeenCalledWith(asset.id, asset.ownerId, ['Parent/Child']);
      expect(mocks.tag.upsertAssetIds).toHaveBeenCalledWith([{ tagId: tagStub.parentUpsert.id, assetId: asset.id }]);
      expect(mocks.tag.replaceAssetTags).not.toHaveBeenCalled();
    });

    it('does not record a photo as scanned when its details changed meanwhile (FL-2502)', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.asset.upsertExif.mockResolvedValue(false);
      mockReadTags({ TagsList: ['Kept'] });

      await expect(sut.handleMetadataExtraction({ id: asset.id })).rejects.toThrow('source changed before publication');

      expect(mocks.asset.upsertJobStatus).not.toHaveBeenCalled();
      expect(mocks.tag.upsertAssetIds).not.toHaveBeenCalled();
      expect(mocks.event.emit).not.toHaveBeenCalledWith('AssetMetadataExtracted', expect.anything());
    });

    it('should keep a tag added while the file was read', async () => {
      // A tag added through the API is on the asset but was never in the file's list, so the
      // extraction that races it has nothing of its own to remove.
      const item = AssetFactory.create();
      const { assetJob, tag } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(item));
      loadTags({});

      await sut.handleMetadataExtraction({ id: item.id });

      expect(tag.removeAssetTagValues).toHaveBeenCalledWith(item.id, item.ownerId, []);
      expect(tag.upsertAssetIds).toHaveBeenCalledWith([]);
      expect(tag.replaceAssetTags).not.toHaveBeenCalled();
    });

    it('skips motion-photo extraction for video assets', async () => {
      const clip = AssetFactory.create({ type: AssetType.Video });
      const { assetJob, asset, media, storage, job } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(clip));
      media.probe.mockResolvedValue(videoInfoStub.matroskaContainer);

      await sut.handleMetadataExtraction({ id: clip.id });

      expect(assetJob.getForMetadataExtraction).toHaveBeenCalledWith(clip.id);
      expect(storage.createOrOverwriteFile).not.toHaveBeenCalled();
      expect(job.queue).not.toHaveBeenCalled();
      expect(job.queueAll).not.toHaveBeenCalled();
      const hiddenVideoPatch = { assetType: AssetType.Video, visibility: AssetVisibility.Hidden };
      expect(asset.update).not.toHaveBeenCalledWith(expect.objectContaining(hiddenVideoPatch));
    });

    it('ignores malformed ContainerDirectory items without failing', async () => {
      const item = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(item));
      loadTags({ MotionPhoto: 1, ContainerDirectory: [{ Foo: 100 }] });
      await expect(sut.handleMetadataExtraction({ id: item.id })).resolves.toBeUndefined();
    });

    it('maps vertical video rotation to EXIF Rotate270CW orientation', async () => {
      const clip = AssetFactory.create({ type: AssetType.Video });
      const { assetJob, media } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(clip));
      media.probe.mockResolvedValue(videoInfoStub.videoStreamVertical2160p);
      loadTags({});

      await sut.handleMetadataExtraction({ id: clip.id });

      expect(assetJob.getForMetadataExtraction).toHaveBeenCalledWith(clip.id);
      expectExifWithSkip({ orientation: String(ExifOrientation.Rotate270CW) });
    });

    it('stores CICP color metadata and codec profile/level for HDR10 video', async () => {
      const clip = AssetFactory.create({ type: AssetType.Video });
      const { assetJob, media } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(clip));
      media.probe.mockResolvedValue(videoInfoStub.videoStreamHDR10);
      media.probePackets.mockResolvedValue(makePackets(0, 0, 0));
      loadTags({});

      await sut.handleMetadataExtraction({ id: clip.id });

      const expectedCodec = { codecName: 'hevc', profile: 2, level: 153, pixelFormat: 'yuv420p10le' };
      const expectedCicp = { colorPrimaries: 9, colorTransfer: 16, colorMatrix: 9, dvProfile: null };
      expectExifUpsertMatch({
        exif: expect.objectContaining({ fps: 59.94 }),
        video: expect.objectContaining({ ...expectedCodec, ...expectedCicp }),
      });
    });

    it('stores Dolby Vision stream descriptors', async () => {
      const clip = AssetFactory.create({ type: AssetType.Video });
      const { assetJob, media } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(clip));
      media.probe.mockResolvedValue(videoInfoStub.videoStreamDolbyVision);
      media.probePackets.mockResolvedValue(makePackets(0, 0, 0));
      loadTags({});

      await sut.handleMetadataExtraction({ id: clip.id });

      const expectedDv = { dvProfile: 8, dvLevel: 10, dvBlSignalCompatibilityId: 4, colorTransfer: 18 };
      expectExifUpsertMatch({ video: expect.objectContaining(expectedDv) });
    });

    it('persists keyframe timing vectors probed from video packets', async () => {
      const clip = AssetFactory.create({ type: AssetType.Video });
      const { assetJob, media } = mocks;
      const packetSummary = makePackets(
        12_080,
        1148,
        1149,
        [-590, 10, 611, 1211],
        [10, 610, 6110, 12_080],
        [10, 10, 10, 10],
      );
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(clip));
      media.probe.mockResolvedValue(videoInfoStub.videoStreamHDR10);
      media.probePackets.mockResolvedValue(packetSummary);
      loadTags({});

      await sut.handleMetadataExtraction({ id: clip.id });

      const expectedKeyframes = {
        totalDuration: packetSummary.totalDuration,
        packetCount: packetSummary.packetCount,
        outputFrames: packetSummary.outputFrames,
        pts: packetSummary.keyframePts,
        accDuration: packetSummary.keyframeAccDuration,
        ownDuration: packetSummary.keyframeOwnDuration,
      };
      expectExifUpsertMatch({
        video: expect.objectContaining({ timeBase: 600 }),
        keyframes: expect.objectContaining(expectedKeyframes),
      });
    });

    it('skips persisting keyframes when packet probe finds none', async () => {
      const clip = AssetFactory.create({ type: AssetType.Video });
      const { assetJob, asset, media } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(clip));
      media.probe.mockResolvedValue(videoInfoStub.videoStreamHDR10);
      media.probePackets.mockResolvedValue(makePackets(0, 0, 0));
      loadTags({});

      await sut.handleMetadataExtraction({ id: clip.id });

      expect(asset.upsertExif).toHaveBeenCalledWith(expect.not.objectContaining({ keyframes: expect.anything() }));
    });

    it('should continue metadata extraction when ffprobe packet scanning exceeds stdout maxBuffer', async () => {
      const asset = AssetFactory.create({ type: AssetType.Video });
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.media.probe.mockResolvedValue(videoInfoStub.videoStreamHDR10);
      mocks.media.probePackets.mockRejectedValue(
        Object.assign(new RangeError('stdout maxBuffer length exceeded'), {
          code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
        }),
      );
      mockReadTags({});

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({
          video: expect.objectContaining({ timeBase: 600 }),
        }),
      );
      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.not.objectContaining({ keyframes: expect.anything() }),
      );
    });

    it('prefers ffprobe FPS over EXIF VideoFrameRate', async () => {
      const clip = AssetFactory.create({ type: AssetType.Video });
      const { assetJob, media } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(clip));
      media.probe.mockResolvedValue(videoInfoStub.videoStreamHDR10);
      media.probePackets.mockResolvedValue(makePackets(0, 0, 0));
      loadTags({ VideoFrameRate: '30' });

      await sut.handleMetadataExtraction({ id: clip.id });

      expectExifWithSkip({ fps: 59.94 });
    });

    it('skips probing and audio/video/keyframe persistence for still images', async () => {
      const still = AssetFactory.create({ type: AssetType.Image });
      const { assetJob, asset, media } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(still));
      loadTags({});

      await sut.handleMetadataExtraction({ id: still.id });

      expect(media.probe).not.toHaveBeenCalled();
      expect(media.probePackets).not.toHaveBeenCalled();
      const forbiddenVideoKeys = { audio: expect.anything(), video: expect.anything(), keyframes: expect.anything() };
      expect(asset.upsertExif).toHaveBeenCalledWith(expect.not.objectContaining(forbiddenVideoKeys));
    });

    it.each([
      {
        label: 'extracts MotionPhotoVideo binary tag for Samsung HEIC motion photos',
        tags: {
          Directory: 'foo/bar/',
          MotionPhoto: 1,
          MotionPhotoVideo: new BinaryField(0, ''),
          EmbeddedVideoFile: new BinaryField(0, ''),
          EmbeddedVideoType: 'MotionPhoto_Data',
        } as Partial<ImmichTags>,
        source: 'binary' as const,
        expectedBinaryTag: 'MotionPhotoVideo',
      },
      {
        label: 'extracts EmbeddedVideoFile binary tag for Samsung JPEG motion photos',
        tags: {
          Directory: 'foo/bar/',
          EmbeddedVideoFile: new BinaryField(0, ''),
          EmbeddedVideoType: 'MotionPhoto_Data',
          MotionPhoto: 1,
        } as Partial<ImmichTags>,
        source: 'binary' as const,
        expectedBinaryTag: 'EmbeddedVideoFile',
      },
      {
        label: 'extracts motion photo video payload using XMP MicroVideo offset',
        tags: {
          Directory: 'foo/bar/',
          MotionPhoto: 1,
          MicroVideo: 1,
          MicroVideoOffset: 1,
        } as Partial<ImmichTags>,
        source: 'offset' as const,
        expectedBinaryTag: null,
      },
    ])('$label', async ({ tags, source, expectedBinaryTag }) => {
      const still = AssetFactory.create();
      const hiddenClip = AssetFactory.create({ type: AssetType.Video, visibility: AssetVisibility.Hidden });
      const payload = randomBytes(512);
      const { assetJob, asset, storage, crypto, metadata, user, job } = mocks;

      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(still));
      storage.stat.mockResolvedValue(makeFileStat(still.fileModifiedAt, still.fileCreatedAt));
      mockReadTags(tags);
      crypto.hashSha1.mockReturnValue(randomBytes(512));
      crypto.randomUUID.mockReturnValue(hiddenClip.id);
      asset.create.mockResolvedValue(hiddenClip);
      if (source === 'binary') {
        metadata.extractBinaryTag.mockResolvedValue(payload);
      } else {
        storage.readFile.mockResolvedValue(payload);
      }

      await sut.handleMetadataExtraction({ id: still.id });

      if (expectedBinaryTag) {
        expect(metadata.extractBinaryTag).toHaveBeenCalledWith(still.originalPath, expectedBinaryTag);
      } else {
        expect(storage.readFile).toHaveBeenCalledWith(still.originalPath, expect.any(Object));
      }
      expect(assetJob.getForMetadataExtraction).toHaveBeenCalledWith(still.id);
      const expectedCreatedClip = {
        checksum: expect.any(Buffer),
        checksumAlgorithm: ChecksumAlgorithm.sha1File,
        visibility: AssetVisibility.Hidden,
        type: AssetType.Video,
        fileCreatedAt: still.fileCreatedAt,
        fileModifiedAt: still.fileModifiedAt,
        id: hiddenClip.id,
        libraryId: still.libraryId,
        localDateTime: still.fileCreatedAt,
        originalFileName: `IMG_${still.id}.mp4`,
        originalPath: expect.stringContaining(`${hiddenClip.id}-MP.mp4`),
        ownerId: still.ownerId,
      };
      expect(asset.create).toHaveBeenCalledWith(expectedCreatedClip);
      expect(user.updateUsage).toHaveBeenCalledWith(still.ownerId, 512);
      expect(storage.createFile).toHaveBeenCalledWith(expect.stringContaining(`${hiddenClip.id}-MP.mp4`), payload);
      expect(asset.update).toHaveBeenCalledWith({ id: still.id, livePhotoVideoId: hiddenClip.id });
      expect(asset.update).toHaveBeenCalledTimes(3);
      expect(job.queue).toHaveBeenCalledWith({
        name: JobName.AssetExtractMetadata,
        data: { id: hiddenClip.id, source: 'motion-photo' },
      });
      expect(job.queue).not.toHaveBeenCalledWith(expect.objectContaining({ name: JobName.AssetEncodeVideo }));
      expect(job.queueAll).not.toHaveBeenCalled();
    });

    it.each([
      ['longer than the file', 123_457, 0],
      ['padded past the start of the file', 100_000, 23_457],
      ['negative', -1, 0],
      ['not a whole number', 1.5, 0],
      ['negatively padded', 1000, -2000],
    ])('never reads an embedded video whose stated length is %s, and keeps the photo', async (_, Length, Padding) => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.storage.stat.mockResolvedValue({
        size: 123_456,
        mtime: asset.fileModifiedAt,
        mtimeMs: asset.fileModifiedAt.valueOf(),
        birthtimeMs: asset.fileCreatedAt.valueOf(),
      } as Stats);
      mockReadTags({
        MotionPhoto: 1,
        ContainerDirectory: [{ Item: { Mime: 'video/mp4', Semantic: 'MotionPhoto', Length, Padding } }],
      });

      await expect(sut.handleMetadataExtraction({ id: asset.id })).resolves.not.toBe(JobStatus.Failed);

      expect(mocks.storage.readFile).not.toHaveBeenCalled();
      expect(mocks.storage.createFile).not.toHaveBeenCalled();
      expect(mocks.asset.upsertExif).toHaveBeenCalled();
    });

    it('extracts the same motion bytes from a sealed MicroVideo as from the plain one (FL-721)', async () => {
      const asset = AssetFactory.create();
      const motionAsset = AssetFactory.create({ type: AssetType.Video, visibility: AssetVisibility.Hidden });
      const locked = await lockedFixture(asset.ownerId);
      try {
        locked.loadKey();
        const still = randomBytes(150_000);
        const motion = randomBytes(70_000);
        const originalPath = await locked.seal('PXL_0001.MP.jpg', Buffer.concat([still, motion]), 'image/jpeg');
        mocks.assetJob.getForMetadataExtraction.mockResolvedValue({ ...getForMetadataExtraction(asset), originalPath });
        mocks.storage.stat.mockImplementation((path) => fsStat(path));
        mocks.storage.readFile.mockImplementation(async (path, options) => {
          const { buffer, position, length } = options as { buffer: Buffer; position: number; length: number };
          const handle = await fsOpen(path, 'r');
          try {
            await handle.read(buffer, 0, length, position);
          } finally {
            await handle.close();
          }
          return buffer;
        });
        mockReadTags({ Directory: 'foo/bar/', MotionPhoto: 1, MicroVideo: 1, MicroVideoOffset: motion.length });
        mocks.crypto.hashSha1.mockReturnValue(randomBytes(20));
        mocks.asset.create.mockResolvedValue(motionAsset);
        mocks.crypto.randomUUID.mockReturnValue(motionAsset.id);

        await sut.handleMetadataExtraction({ id: asset.id });

        expect(mocks.storage.createFile).toHaveBeenCalledWith(
          expect.stringContaining(`${motionAsset.id}-MP.mp4`),
          motion,
        );
        expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
          expect.objectContaining({ exif: expect.objectContaining({ fileSizeInByte: still.length + motion.length }) }),
        );
      } finally {
        await locked.cleanup();
      }
    });

    it('queues deletion of previous motion video when newly extracted clip differs', async () => {
      const priorClip = AssetFactory.create({ type: AssetType.Video, visibility: AssetVisibility.Hidden });
      const still = AssetFactory.create({ livePhotoVideoId: priorClip.id });
      const { assetJob, asset, crypto, storage, job } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(still));
      mockReadTags({ Directory: 'foo/bar/', MotionPhoto: 1, MicroVideo: 1, MicroVideoOffset: 1 });
      crypto.hashSha1.mockReturnValue(randomBytes(512));
      asset.create.mockResolvedValue(AssetFactory.create({ type: AssetType.Video }));
      storage.readFile.mockResolvedValue(randomBytes(512));

      await sut.handleMetadataExtraction({ id: still.id });

      const deleteJob = { name: JobName.AssetDelete, data: { id: still.livePhotoVideoId, deleteOnDisk: true } };
      expect(job.queue).toHaveBeenNthCalledWith(1, deleteJob);
    });

    it('skips creating a duplicate motion video when checksum already matches linked clip', async () => {
      const existingClip = AssetFactory.create({ type: AssetType.Video, visibility: AssetVisibility.Hidden });
      const still = AssetFactory.create({ livePhotoVideoId: existingClip.id });
      const { assetJob, asset, crypto, storage, job } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(still));
      mockReadTags({ Directory: 'foo/bar/', MotionPhoto: 1, MicroVideo: 1, MicroVideoOffset: 1 });
      crypto.hashSha1.mockReturnValue(randomBytes(512));
      asset.getByChecksum.mockResolvedValue(existingClip);
      storage.checkFileExists.mockResolvedValue(true);
      storage.readFile.mockResolvedValue(randomBytes(512));

      await sut.handleMetadataExtraction({ id: still.id });

      expect(asset.create).not.toHaveBeenCalled();
      expect(storage.createOrOverwriteFile).not.toHaveBeenCalled();
      expect(asset.update).toHaveBeenCalledTimes(1);
      expect(job.queue).not.toHaveBeenCalled();
    });

    it.each([true, false])(
      'takes no other video of the owner as the motion part of a photo added through a shared link (file there: %s)',
      async (fileExists) => {
        const video = AssetFactory.create({ type: AssetType.Video });
        const asset = AssetFactory.create();
        mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
        mockReadTags({ Directory: 'foo/bar/', MotionPhoto: 1, MicroVideo: 1, MicroVideoOffset: 1 });
        mocks.crypto.hashSha1.mockReturnValue(randomBytes(512));
        mocks.asset.getByChecksum.mockResolvedValue(video);
        mocks.asset.isSharedLinkUpload.mockResolvedValue(true);
        mocks.storage.readFile.mockResolvedValue(randomBytes(512));
        mocks.storage.checkFileExists.mockResolvedValue(fileExists);

        await sut.handleMetadataExtraction({ id: asset.id });

        expect(mocks.asset.isSharedLinkUpload).toHaveBeenCalledWith(asset.id);
        expect(mocks.asset.update).not.toHaveBeenCalledWith(expect.objectContaining({ id: video.id }));
        expect(mocks.asset.update).not.toHaveBeenCalledWith(
          expect.objectContaining({ livePhotoVideoId: expect.anything() }),
        );
        expect(mocks.storage.createFile).not.toHaveBeenCalled();
        expect(mocks.asset.upsertJobStatus).toHaveBeenCalledWith(
          expect.objectContaining({ assetId: asset.id, metadataExtractedAt: expect.any(Date) }),
        );
      },
    );

    it('takes no video of the owner found while a photo added through a shared link is read', async () => {
      const video = AssetFactory.create({ type: AssetType.Video });
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags({ Directory: 'foo/bar/', MotionPhoto: 1, MicroVideo: 1, MicroVideoOffset: 1 });
      mocks.crypto.hashSha1.mockReturnValue(randomBytes(512));
      mocks.asset.getByChecksum.mockResolvedValueOnce(void 0).mockResolvedValue(video);
      mocks.asset.isSharedLinkUpload.mockResolvedValue(true);
      mocks.storage.readFile.mockResolvedValue(randomBytes(512));

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.asset.update).not.toHaveBeenCalledWith(expect.objectContaining({ id: video.id }));
      expect(mocks.job.queue).toHaveBeenCalledWith(expect.objectContaining({ name: JobName.FileDelete }));
    });

    it('rewrites a missing extracted motion video and re-encodes it', async () => {
      const motionAsset = AssetFactory.create({ type: AssetType.Video, visibility: AssetVisibility.Hidden });
      motionAsset.originalPath = StorageCore.getAndroidMotionPath(motionAsset, motionAsset.id);
      const asset = AssetFactory.create({ livePhotoVideoId: motionAsset.id });
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags({ Directory: 'foo/bar/', MotionPhoto: 1, MicroVideo: 1, MicroVideoOffset: 1 });
      mocks.crypto.hashSha1.mockReturnValue(randomBytes(512));
      mocks.asset.getByChecksum.mockResolvedValue(motionAsset);
      const video = randomBytes(512);
      mocks.storage.readFile.mockResolvedValue(video);
      mocks.storage.checkFileExists.mockResolvedValue(false);

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.storage.createFile).toHaveBeenCalledWith(motionAsset.originalPath, video);
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.AssetExtractMetadata,
        data: { id: motionAsset.id, source: 'motion-photo' },
      });
      expect(mocks.asset.create).not.toHaveBeenCalled();
      expect(mocks.asset.upsertJobStatus).toHaveBeenCalledWith(
        expect.objectContaining({ assetId: asset.id, metadataExtractedAt: expect.any(Date) }),
      );
    });

    it('does not write over a missing motion video it did not extract', async () => {
      const motionAsset = AssetFactory.create({ type: AssetType.Video, originalPath: '/uploads/user/clip.mp4' });
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags({ Directory: 'foo/bar/', MotionPhoto: 1, MicroVideo: 1, MicroVideoOffset: 1 });
      mocks.crypto.hashSha1.mockReturnValue(randomBytes(512));
      mocks.asset.getByChecksum.mockResolvedValue(motionAsset);
      mocks.storage.readFile.mockResolvedValue(randomBytes(512));
      mocks.storage.checkFileExists.mockResolvedValue(false);

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.storage.createFile).not.toHaveBeenCalled();
      expect(mocks.asset.create).not.toHaveBeenCalled();
      expect(mocks.asset.upsertJobStatus).toHaveBeenCalledWith(
        expect.objectContaining({ assetId: asset.id, metadataExtractedAt: expect.any(Date) }),
      );
    });

    it('still saves the photo when its embedded video cannot be read', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags({ Directory: 'foo/bar/', MotionPhoto: 1, MicroVideo: 1, MicroVideoOffset: 1 });
      mocks.storage.readFile.mockRejectedValue(new Error('position out of range'));

      await expect(sut.handleMetadataExtraction({ id: asset.id })).resolves.not.toThrow();

      expect(mocks.asset.create).not.toHaveBeenCalled();
      expect(mocks.asset.upsertExif).toHaveBeenCalled();
      expect(mocks.asset.upsertJobStatus).toHaveBeenCalledWith(
        expect.objectContaining({ assetId: asset.id, metadataExtractedAt: expect.any(Date) }),
      );
    });

    it('links and hides a matching checksum motion video for the still asset', async () => {
      const existingClip = AssetFactory.create({ type: AssetType.Video });
      const still = AssetFactory.create();
      const { assetJob, asset, crypto, storage } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(still));
      mockReadTags({ Directory: 'foo/bar/', MotionPhoto: 1, MicroVideo: 1, MicroVideoOffset: 1 });
      crypto.hashSha1.mockReturnValue(randomBytes(512));
      asset.getByChecksum.mockResolvedValue(existingClip);
      storage.checkFileExists.mockResolvedValue(true);
      storage.readFile.mockResolvedValue(randomBytes(512));

      await sut.handleMetadataExtraction({ id: still.id });

      expect(asset.update).toHaveBeenCalledWith({ id: existingClip.id, visibility: AssetVisibility.Hidden });
      expect(asset.update).toHaveBeenCalledWith({ id: still.id, livePhotoVideoId: existingClip.id });
      expect(asset.update).toHaveBeenCalledTimes(3);
    });

    it('does not charge user storage quota when extracting motion clip from external asset', async () => {
      const hiddenClip = AssetFactory.create({ type: AssetType.Video, visibility: AssetVisibility.Hidden });
      const externalStill = AssetFactory.create({ isExternal: true });
      const { assetJob, asset, crypto, storage, user } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(externalStill));
      mockReadTags({ Directory: 'foo/bar/', MotionPhoto: 1, MicroVideo: 1, MicroVideoOffset: 1 });
      crypto.hashSha1.mockReturnValue(randomBytes(512));
      asset.create.mockResolvedValue(hiddenClip);
      storage.readFile.mockResolvedValue(randomBytes(512));

      await sut.handleMetadataExtraction({ id: externalStill.id });

      expect(user.updateUsage).not.toHaveBeenCalled();
    });

    it('should discard a bit depth that exceeds the postgres integer range', async () => {
      const asset = AssetFactory.create();

      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags({ BitsPerSample: 46_209_544_973 });

      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({ exif: expect.objectContaining({ bitsPerSample: null }) }),
      );
    });

    it('uses shoot credits only when the file does not supply them', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.asset.getMetadataByKey.mockResolvedValue({
        key: PHOTOGRAPHY_INTAKE_CREDITS_KEY,
        value: { artist: 'Shoot photographer', copyright: 'Shoot rights' },
        updatedAt: new Date(),
      });
      mockReadTags({ Artist: 'File photographer' });

      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({
          exif: expect.objectContaining({ artist: 'File photographer', copyright: 'Shoot rights' }),
          lockedPropertiesBehavior: 'skip',
        }),
      );
    });

    it('persists full EXIF record with normalized projection, capture fields, and local timestamp', async () => {
      const capturedAt = new Date('1970-01-01T00:00:00.000-11:30');
      const item = AssetFactory.create();
      const { assetJob, asset } = mocks;
      const exifInput = buildFullExifFixture(capturedAt);
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(item));
      loadTags(exifInput);

      await sut.handleMetadataExtraction({ id: item.id });

      expect(assetJob.getForMetadataExtraction).toHaveBeenCalledWith(item.id);
      const expectedExif = {
        assetId: item.id,
        bitsPerSample: expect.any(Number),
        imageEncoding: {
          dynamicRange: 'unknown',
          gainMap: 'none',
          referenceWhite: 203,
          reconstructionAvailable: false,
          inspectionStatus: 'identified',
        },
        autoStackId: null,
        colorspace: exifInput.ColorSpace,
        dateTimeOriginal: capturedAt,
        description: exifInput.ImageDescription,
        exifImageHeight: null,
        exifImageWidth: null,
        exposureTime: exifInput.ExposureTime,
        fNumber: null,
        fileSizeInByte: 123_456,
        focalLength: exifInput.FocalLength,
        fps: null,
        iso: exifInput.ISO,
        latitude: null,
        lensModel: exifInput.LensModel,
        livePhotoCID: exifInput.MediaGroupUUID,
        longitude: null,
        gpsAccuracyM: null,
        make: exifInput.Make,
        model: exifInput.Model,
        modifyDate: expect.any(Date),
        orientation: String(exifInput.Orientation),
        profileDescription: exifInput.ProfileDescription,
        projectionType: 'EQUIRECTANGULAR',
        timeZone: exifInput.zone,
        offsetTimeOriginal: null,
        offsetTime: null,
        rating: exifInput.Rating,
        country: null,
        state: null,
        city: null,
        tags: ['parent/child'],
        altitude: null,
        shutterCount: null,
        focalLengthIn35mm: null,
        exposureCompensation: null,
        exposureProgram: null,
        meteringMode: null,
        flash: null,
        whiteBalance: null,
        sceneCaptureType: null,
        focusDistance: null,
        lensMake: null,
        lensSerialNumber: null,
        serialNumber: null,
        software: null,
        title: null,
        artist: null,
        copyright: null,
        imageDirection: null,
        gpsSpeed: null,
        mediaKinds: ['spherical'],
      };
      expect(asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({ exif: expectedExif, lockedPropertiesBehavior: 'skip' }),
      );
      const expectedLocal = DateTime.fromISO('1970-01-01T00:00:00.000Z').toJSDate();
      expectAssetUpdateMatch({ id: item.id, duration: null, fileCreatedAt: capturedAt, localDateTime: expectedLocal });
    });

    describe('capture kinds (FL-1284)', () => {
      it('reads high frame rate videos scanned before kinds existed, a batch a night', async () => {
        mocks.asset.getVideosAwaitingKindScan.mockResolvedValue([{ id: 'v1' }, { id: 'v2' }]);
        await sut.onNightlyMediaKindRescan();
        expect(mocks.job.queueAll).toHaveBeenCalledWith([
          { name: JobName.AssetExtractMetadata, data: { id: 'v1' } },
          { name: JobName.AssetExtractMetadata, data: { id: 'v2' } },
        ]);

        mocks.job.queueAll.mockClear();
        mocks.asset.getVideosAwaitingKindScan.mockResolvedValue([]);
        await sut.onNightlyMediaKindRescan();
        expect(mocks.job.queueAll).not.toHaveBeenCalled();
      });

      const burstFrame = (
        id: string,
        extra: Partial<{
          stackId: string;
          stackPrimaryAssetId: string;
          isLocked: boolean;
          stackIsAutomatic: boolean;
          stackAutoVersion: number | null;
        }> = {},
      ) => ({
        id,
        stackId: extra.stackId ?? null,
        stackPrimaryAssetId: extra.stackPrimaryAssetId ?? null,
        stackIsAutomatic: extra.stackIsAutomatic ?? null,
        stackAutoVersion: extra.stackAutoVersion ?? null,
        isLocked: extra.isLocked ?? false,
      });
      const automatic = (ownerId: string) => ({ ownerId, isAutomatic: true, autoVersion: 1 });

      beforeEach(() => {
        mocks.user.getMetadata.mockResolvedValue([]);
        mocks.stack.getUnstackedAssetIds.mockResolvedValue([]);
      });

      it('saves the kinds the file records', async () => {
        const asset = AssetFactory.create();
        mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
        mockReadTags({ CustomRendered: 8, LensModel: 'iPhone 15 front camera 2.69mm f/1.9' });

        await sut.handleMetadataExtraction({ id: asset.id });

        expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
          expect.objectContaining({ exif: expect.objectContaining({ mediaKinds: ['portrait', 'selfie'] }) }),
        );
      });

      it('stacks a new burst frame with the rest of its burst, earliest first', async () => {
        const asset = AssetFactory.create();
        mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
        mockReadTags({ BurstUUID: 'burst-1' });
        mocks.asset.getBurstFrames.mockResolvedValue([burstFrame('earlier'), burstFrame(asset.id)]);
        mocks.stack.create.mockResolvedValue({ id: 'stack-1' } as never);

        await sut.handleMetadataExtraction({ id: asset.id });

        expect(mocks.asset.getBurstFrames).toHaveBeenCalledWith(asset.ownerId, 'burst-1');
        expect(mocks.stack.create).toHaveBeenCalledWith(
          automatic(asset.ownerId),
          ['earlier', asset.id],
          undefined,
          expect.any(Function),
        );
      });

      it.each([
        ['a stack the owner made, which stays theirs', false, null, { ownerId: 'owner' }],
        ['an automatic stack', true, 1, { ownerId: 'owner', isAutomatic: true, autoVersion: 1 }],
        [
          'an automatic stack whose top photo the owner chose, which they keep',
          true,
          null,
          { ownerId: 'owner', isAutomatic: true, autoVersion: null },
        ],
      ])('joins the stack the burst already has: %s', async (_, stackIsAutomatic, stackAutoVersion, entity) => {
        const asset = AssetFactory.create({ ownerId: 'owner' });
        mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
        mockReadTags({ BurstUUID: 'burst-1' });
        const stacked = { stackId: 'stack-1', stackPrimaryAssetId: 'first', stackIsAutomatic, stackAutoVersion };
        mocks.asset.getBurstFrames.mockResolvedValue([
          burstFrame('first', stacked),
          burstFrame('second', stacked),
          burstFrame(asset.id),
        ]);
        mocks.stack.create.mockResolvedValue({ id: 'stack-1' } as never);

        await sut.handleMetadataExtraction({ id: asset.id });

        expect(mocks.stack.create).toHaveBeenCalledWith(entity, ['first', asset.id], undefined, expect.any(Function));
      });

      it('leaves bursts alone while automatic stacking is off (FL-953)', async () => {
        const asset = AssetFactory.create();
        mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
        mockReadTags({ BurstUUID: 'burst-1' });
        mocks.user.getMetadata.mockResolvedValue([
          { key: UserMetadataKey.Preferences, value: { autoStack: { enabled: false } } },
        ] as never);

        await sut.handleMetadataExtraction({ id: asset.id });

        expect(mocks.asset.getBurstFrames).not.toHaveBeenCalled();
        expect(mocks.stack.create).not.toHaveBeenCalled();
      });

      it('never stacks a frame the owner took out of a stack (FL-953)', async () => {
        const asset = AssetFactory.create();
        mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
        mockReadTags({ BurstUUID: 'burst-1' });
        mocks.asset.getBurstFrames.mockResolvedValue([burstFrame('a'), burstFrame('b'), burstFrame(asset.id)]);
        mocks.stack.getUnstackedAssetIds.mockResolvedValue(['a']);
        mocks.stack.create.mockResolvedValue({ id: 'stack-1' } as never);

        await sut.handleMetadataExtraction({ id: asset.id });

        expect(mocks.stack.create).toHaveBeenCalledWith(
          automatic(asset.ownerId),
          ['b', asset.id],
          undefined,
          expect.any(Function),
        );
      });

      it.each([
        [
          'a Locked frame is in a stack',
          [burstFrame('locked', { stackId: 's', stackPrimaryAssetId: 'locked', isLocked: true })],
        ],
        ['the only other frame is Locked', [burstFrame('locked', { isLocked: true })]],
        [
          'the owner split the burst',
          [
            burstFrame('a', { stackId: 's1', stackPrimaryAssetId: 'a' }),
            burstFrame('b', { stackId: 's2', stackPrimaryAssetId: 'b' }),
          ],
        ],
      ])('leaves a burst alone when %s', async (_, others) => {
        const asset = AssetFactory.create();
        mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
        mockReadTags({ BurstUUID: 'burst-1' });
        mocks.asset.getBurstFrames.mockResolvedValue([...others, burstFrame(asset.id)]);

        await sut.handleMetadataExtraction({ id: asset.id });

        expect(mocks.stack.create).not.toHaveBeenCalled();
      });

      it('does not regroup a frame scanned before, so an unstacked burst stays unstacked', async () => {
        const asset = AssetFactory.create();
        mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
        mockReadTags({ BurstUUID: 'burst-1' });
        mocks.asset.getForMetadataExtractionTags.mockResolvedValue({
          ...noPlace,
          tags: null,
          timeZone: null,
          updateId: 'revision',
          mediaKinds: ['burst'],
        });

        await sut.handleMetadataExtraction({ id: asset.id });

        expect(mocks.asset.getBurstFrames).not.toHaveBeenCalled();
        expect(mocks.stack.create).not.toHaveBeenCalled();
      });
    });

    // LIB-02: a zone picked in Edit date and time came back as the zone the GPS position is in (America/Vancouver
    // instead of America/Edmonton) once the sidecar was read again, and the local time moved an hour with it
    it.each([true, false])(
      'keeps a locked capture date while regenerating metadata (embedded date: %s)',
      async (embedded) => {
        const manualDate = new Date('2026-06-21T22:56:00.000Z');
        const localDate = new Date('2026-06-21T16:56:00.000Z');
        const asset = AssetFactory.create({ fileCreatedAt: manualDate, localDateTime: localDate });
        mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
        mocks.assetJob.getLockedPropertiesForMetadataExtraction.mockResolvedValue(['dateTimeOriginal', 'timeZone']);
        mocks.asset.getForMetadataExtractionTags.mockResolvedValue({
          ...noPlace,
          tags: null,
          updateId: 'revision',
          timeZone: 'America/Edmonton',
        });
        mockReadTags(embedded ? { DateTimeOriginal: ExifDateTime.fromISO('2001-01-01T12:00:00Z'), zone: 'UTC' } : {});
        await sut.handleMetadataExtraction({ id: asset.id });
        expect(mocks.asset.update.mock.calls[0][0]).not.toHaveProperty('fileCreatedAt');
        expect(mocks.asset.update.mock.calls[0][0]).not.toHaveProperty('localDateTime');
      },
    );

    it.each([null, 'UTC'])(
      'preserves authoritative capture clocks through sidecar writes and ordinary extraction (zone: %s)',
      async (timeZone) => {
        const instant = new Date('2020-06-10T18:30:00.123Z');
        const local = timeZone ? instant : new Date('2020-06-10T12:30:00.123Z');
        const asset = AssetFactory.from({ fileCreatedAt: instant, localDateTime: local })
          .file({ type: AssetFileType.Sidecar })
          .exif({ dateTimeOriginal: instant, timeZone })
          .build();
        const locks = new Set<LockableProperty>(['dateTimeOriginal', 'timeZone']);
        mocks.assetJob.getLockedPropertiesForMetadataExtraction.mockImplementation(() => Promise.resolve([...locks]));
        mocks.asset.unlockProperties.mockImplementation((_id, properties) => {
          for (const property of properties) locks.delete(property);
          return Promise.resolve(true);
        });
        const sidecarSource = getForSidecarWrite(asset);
        if (timeZone) sidecarSource.exifInfo.dateTimeOriginal = '2020-06-10T18:30:00.123456+00:00';
        mocks.assetJob.getForSidecarWriteJob.mockResolvedValue(sidecarSource);
        await expect(sut.handleSidecarWrite({ id: asset.id })).resolves.toBe(JobStatus.Success);
        expect(mocks.metadata.writeTags).toHaveBeenCalledWith(
          asset.files[0].path,
          expect.objectContaining({
            DateTimeOriginal: timeZone ? '2020-06-10T18:30:00.123Z' : '2020-06-10T12:30:00.123',
          }),
        );
        expect(locks.has('dateTimeOriginal')).toBe(true);

        mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
        mocks.asset.getForMetadataExtractionTags.mockResolvedValue({
          ...noPlace,
          tags: null,
          updateId: 'revision',
          timeZone,
        });
        mocks.job.isImportedMetadataJob.mockResolvedValue(false);
        mockReadTags({ DateTimeOriginal: ExifDateTime.fromISO(instant.toISOString()), zone: 'UTC' });
        await sut.handleMetadataExtraction({ id: asset.id });
        expect(mocks.asset.update.mock.calls[0][0]).not.toHaveProperty('fileCreatedAt');
        expect(mocks.asset.update.mock.calls[0][0]).not.toHaveProperty('localDateTime');
        expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
          expect.objectContaining({ lockedPropertiesBehavior: 'skip' }),
        );
      },
    );

    it('FL-936: writes the first day of a decade to the sidecar, and reading it back changes no date or accuracy', async () => {
      // 1 January 1970 at midnight: the epoch itself, and a day a camera resets to
      const start = new Date('1970-01-01T00:00:00.000Z');
      const asset = AssetFactory.from({ fileCreatedAt: start, localDateTime: start })
        .file({ type: AssetFileType.Sidecar })
        .exif({ dateTimeOriginal: start, timeZone: 'UTC' })
        .build();
      mocks.assetJob.getLockedPropertiesForMetadataExtraction.mockResolvedValue(['dateTimeOriginal', 'timeZone']);
      mocks.assetJob.getForSidecarWriteJob.mockResolvedValue(getForSidecarWrite(asset));
      await expect(sut.handleSidecarWrite({ id: asset.id })).resolves.toBe(JobStatus.Success);
      expect(mocks.metadata.writeTags).toHaveBeenCalledWith(
        asset.files[0].path,
        expect.objectContaining({
          DateTimeOriginal: expect.stringMatching(/^1970-01-01T00:00:00(\.000)?(Z|\+00:00)$/),
        }),
      );

      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.asset.getForMetadataExtractionTags.mockResolvedValue({
        ...noPlace,
        tags: null,
        updateId: 'revision',
        timeZone: 'UTC',
      });
      mocks.job.isImportedMetadataJob.mockResolvedValue(false);
      mockReadTags({ DateTimeOriginal: ExifDateTime.fromISO(start.toISOString()), zone: 'UTC' });
      await sut.handleMetadataExtraction({ id: asset.id });

      const written = mocks.asset.update.mock.calls[0][0];
      expect(written).not.toHaveProperty('fileCreatedAt');
      expect(written).not.toHaveProperty('localDateTime');
      expect(written).not.toHaveProperty('dateAccuracy');
      // the date read from the file is the epoch: a valid date, kept behind the lock rather than refused
      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({
          exif: expect.objectContaining({ dateTimeOriginal: start, timeZone: 'UTC' }),
          lockedPropertiesBehavior: 'skip',
        }),
      );
    });

    it('does not publish capture clocks from a metadata revision changed while reading the file', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.assetJob.getLockedPropertiesForMetadataExtraction.mockResolvedValue([]);
      mocks.asset.getForMetadataExtractionTags
        .mockResolvedValue({ ...noPlace, tags: null, updateId: 'new-revision', timeZone: 'America/Edmonton' })
        .mockResolvedValueOnce({ ...noPlace, tags: null, updateId: 'old-revision', timeZone: 'UTC' });
      mockReadTags({ DateTimeOriginal: ExifDateTime.fromISO('2001-01-01T12:00:00Z'), zone: 'UTC' });
      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.asset.update.mock.calls[0][0]).not.toHaveProperty('fileCreatedAt');
      expect(mocks.asset.update.mock.calls[0][0]).not.toHaveProperty('localDateTime');
    });

    it.each([
      {
        from: 'the file’s own offset, before the place',
        media: { zone: 'UTC-6', zoneSource: 'OffsetTimeOriginal' },
        sidecar: {
          GPSLatitude: 48.85,
          GPSLongitude: 2.35,
          zone: 'Europe/Paris',
          zoneSource: 'GPSLatitude/GPSLongitude',
        },
        timeZone: 'UTC-6',
        local: '2025-08-17T19:45:00.000Z',
      },
      {
        from: 'the place when the file records no offset',
        media: { zone: 'UTC', zoneSource: 'defaultVideosToUTC' },
        sidecar: { GPSLatitude: 52.87, GPSLongitude: -118.08, zone: 'UTC' },
        timeZone: 'America/Edmonton',
        local: '2025-08-17T19:45:00.000Z',
      },
      {
        from: 'UTC when neither is known',
        media: {},
        sidecar: { zone: 'UTC' },
        timeZone: 'UTC',
        local: '2025-08-18T01:45:00.000Z',
      },
    ])('shows a date kept without a zone (Google’s instant) in $from (FL-2092)', async (test) => {
      const instant = new Date('2025-08-18T01:45:00.000Z');
      const asset = AssetFactory.from({ fileCreatedAt: instant, localDateTime: instant })
        .file({ type: AssetFileType.Sidecar })
        .build();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.assetJob.getLockedPropertiesForMetadataExtraction.mockResolvedValue(['dateTimeOriginal']);
      mocks.asset.getForMetadataExtractionTags.mockResolvedValue({
        ...noPlace,
        tags: null,
        updateId: 'revision',
        timeZone: 'UTC',
      });
      mocks.job.isImportedMetadataJob.mockResolvedValue(false);
      mocks.map.reverseGeocode.mockResolvedValue({ country: null, state: null, city: null });
      mockReadTags(
        { DateTimeOriginal: ExifDateTime.fromISO('2025-08-17T19:45:00'), ...test.media },
        { DateTimeOriginal: ExifDateTime.fromISO('2025-08-18T01:45:00Z'), ...test.sidecar },
      );

      const jobPayload = { id: asset.id };
      await sut.handleMetadataExtraction(jobPayload);

      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({ exif: expect.objectContaining({ timeZone: test.timeZone }) }),
      );
      const written = mocks.asset.update.mock.calls[0][0];
      expect(written).not.toHaveProperty('fileCreatedAt');
      expect(written.localDateTime).toEqual(new Date(test.local));
    });

    it('keeps a locked time zone over the one the file suggests', async () => {
      const item = AssetFactory.create();
      const { assetJob, asset } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(item));
      assetJob.getLockedPropertiesForMetadataExtraction.mockResolvedValue(['timeZone']);
      asset.getForMetadataExtractionTags.mockResolvedValue({
        ...noPlace,
        tags: null,
        updateId: 'revision',
        timeZone: 'America/Edmonton',
      });
      loadTags({
        DateTimeOriginal: ExifDateTime.fromISO('2026-06-21T16:56:00.000-06:00'),
        zone: 'America/Vancouver',
      });

      await sut.handleMetadataExtraction({ id: item.id });

      const expectedExif = { dateTimeOriginal: new Date('2026-06-21T22:56:00.000Z'), timeZone: 'America/Edmonton' };
      expectExifUpsertMatch({ exif: expect.objectContaining(expectedExif) });
      expectAssetUpdateMatch({ localDateTime: new Date('2026-06-21T16:56:00.000Z') });
    });

    it('recovers explicit +00:00 timezone offset from raw EXIF DateTimeOriginal', async () => {
      const item = AssetFactory.create();
      const baseStamp = '2024-09-01T00:00:00.000';
      expect(ExifDateTime.fromISO(`${baseStamp}Z`)?.zone).toBe('UTC');
      expect(ExifDateTime.fromISO(`${baseStamp}+00:00`)?.zone).toBe('UTC');
      expect(ExifDateTime.fromISO(`${baseStamp}+04:00`)?.zone).toBe('UTC+4');

      const { assetJob } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(item));
      loadTags({ DateTimeOriginal: ExifDateTime.fromISO(`${baseStamp}+00:00`), zone: undefined });

      await sut.handleMetadataExtraction({ id: item.id });

      expect(assetJob.getForMetadataExtraction).toHaveBeenCalledWith(item.id);
      expectExifWithSkip({ timeZone: 'UTC+0' });
    });

    it.each([
      {
        label: 'extracts millisecond duration from video probe',
        type: AssetType.Video,
        probedSec: 6.21,
        expectedMs: 6210,
      },
      {
        label: 'ignores video probe duration for still images',
        type: AssetType.Image,
        probedSec: 6.21,
        expectedMs: null,
      },
      { label: 'stores null when video probe duration is zero', type: AssetType.Video, probedSec: 0, expectedMs: null },
      {
        label: 'supports week-long video durations',
        type: AssetType.Video,
        probedSec: 604_800,
        expectedMs: 604_800_000,
      },
    ])('$label', async ({ type, probedSec, expectedMs }) => {
      const item = AssetFactory.create({ type });
      const { assetJob, asset, media } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(item));
      media.probe.mockResolvedValue(probeWithDuration(probedSec));

      await sut.handleMetadataExtraction({ id: item.id });

      expect(assetJob.getForMetadataExtraction).toHaveBeenCalledWith(item.id);
      expect(asset.upsertExif).toHaveBeenCalled();
      expect(asset.update).toHaveBeenCalledWith(expect.objectContaining({ id: item.id, duration: expectedMs }));
    });

    it('reads animated WebP duration from EXIF Duration tag', async () => {
      const animated = AssetFactory.create({ originalFileName: 'file.webp' });
      const { assetJob, asset, metadata } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(animated));
      loadTags({ Duration: 123 }, {});

      await sut.handleMetadataExtraction({ id: animated.id });

      expect(metadata.readTags).toHaveBeenCalledTimes(1);
      expect(asset.update).toHaveBeenCalledWith(expect.objectContaining({ duration: 123_000 }));
    });

    it('should store no duration for an animated image that loops forever', async () => {
      // ExifTool's reading of an AVIF sequence whose movie header records an indefinite duration
      const asset = AssetFactory.create({ originalFileName: 'loop.avifs' });
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags({ Duration: 4_611_686_018_427_390_000 }, {});

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.asset.update).toHaveBeenCalledWith(expect.objectContaining({ duration: null }));
    });

    it('should keep the duration of an animated HEIF sequence', async () => {
      const asset = AssetFactory.create({ originalFileName: 'burst.heics' });
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags({ Duration: 0.5 }, {});

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.asset.update).toHaveBeenCalledWith(expect.objectContaining({ duration: 500 }));
    });

    it('uses sidecar rating and XMP subject ahead of embedded keywords', async () => {
      const asset = AssetFactory.from().file({ type: AssetFileType.Sidecar }).build();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags({ Rating: 2, TagsList: ['Embedded'] }, { Rating: 5, Subject: ['Sidecar'] });

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({ exif: expect.objectContaining({ rating: 5, tags: ['Sidecar'] }) }),
      );
    });

    it('prefers embedded Duration over sidecar Duration for animated WebP', async () => {
      const animated = AssetFactory.from({ originalFileName: 'file.webp' })
        .file({ type: AssetFileType.Sidecar })
        .build();
      const { assetJob, asset, metadata } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(animated));
      loadTags({ Duration: 123 }, { Duration: 456 });

      await sut.handleMetadataExtraction({ id: animated.id });

      expect(metadata.readTags).toHaveBeenCalledTimes(2);
      expect(asset.update).toHaveBeenCalledWith(expect.objectContaining({ duration: 123_000 }));
    });

    it('ignores EXIF Duration tags for static RAW formats such as DNG', async () => {
      const rawStill = AssetFactory.from({ originalFileName: 'file.dng' }).build();
      const { assetJob, asset, metadata } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(rawStill));
      loadTags({ Duration: 123 }, { Duration: 456 });

      await sut.handleMetadataExtraction({ id: rawStill.id });

      expect(metadata.readTags).toHaveBeenCalledTimes(1);
      expect(asset.update).toHaveBeenCalledWith(expect.objectContaining({ duration: null }));
    });

    it('uses ffprobe duration rather than EXIF Duration for video assets', async () => {
      const clip = AssetFactory.create({ type: AssetType.Video });
      const { assetJob, asset, metadata, media } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(clip));
      loadTags({ Duration: 123 }, {});
      media.probe.mockResolvedValue(probeWithDuration(456));

      await sut.handleMetadataExtraction({ id: clip.id });

      expect(metadata.readTags).toHaveBeenCalledTimes(1);
      expect(asset.update).toHaveBeenCalledWith(expect.objectContaining({ duration: 456_000 }));
    });

    describe('360° video (FL-968)', () => {
      const stream = videoInfoStub.videoStreamH264.videoStreams[0];
      const probeWith = (
        videoStreams: Array<{ index: number; width: number; height: number; projection?: string }>,
        dataStreams: Array<{ index: number; codecTag: string | null; handlerName: string | null }> = [],
      ) =>
        mocks.media.probe.mockResolvedValue({
          ...videoInfoStub.videoStreamH264,
          videoStreams: videoStreams.map((dimensions) => ({ ...stream, ...dimensions })),
          dataStreams,
        });
      const extract = async (originalFileName: string, tags: Partial<ImmichTags> = {}) => {
        const asset = AssetFactory.create({
          type: AssetType.Video,
          originalFileName,
          originalPath: `/library/${originalFileName}`,
        });
        mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
        mockReadTags(tags);
        await sut.handleMetadataExtraction({ id: asset.id });
        return asset;
      };
      const expectStored = (projectionType: string | null, size?: { width: number; height: number }) => {
        expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
          expect.objectContaining({ exif: expect.objectContaining({ projectionType }) }),
        );
        if (size) {
          expect(mocks.asset.update).toHaveBeenCalledWith(expect.objectContaining(size));
        }
      };

      it('detects an Insta360 side-by-side recording and sizes it as its equirectangular picture', async () => {
        probeWith([{ index: 0, width: 5760, height: 2880 }]);
        await extract('VID_20250101_120000_00_001.insv', { Make: 'Insta360', Model: 'Insta360 X3' });
        expectStored('DUAL_FISHEYE', { width: 5760, height: 2880 });
      });

      it('detects a DJI Osmo 360 recording with one track per lens, keeping the track size in exif', async () => {
        probeWith([
          { index: 0, width: 3840, height: 3840 },
          { index: 1, width: 3840, height: 3840 },
        ]);
        await extract('CAM_20250801120000_0001_D.OSV', { Make: 'DJI', Model: 'Osmo360' });
        expectStored('DUAL_FISHEYE', { width: 7680, height: 3840 });
        expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
          expect.objectContaining({ exif: expect.objectContaining({ exifImageWidth: 3840, exifImageHeight: 3840 }) }),
        );
      });

      it('detects a GoPro MAX recording from its two cubemap tracks', async () => {
        probeWith(
          [
            { index: 0, width: 4096, height: 1344 },
            { index: 5, width: 4096, height: 1344 },
          ],
          [{ index: 3, codecTag: 'gpmd', handlerName: 'GoPro MET' }],
        );
        await extract('GS010001.360', { Make: 'GoPro', Model: 'GoPro Max' });
        expectStored('EQUIANGULAR_CUBEMAP', { width: 5376, height: 2688 });
      });

      it('keeps a flat recording in a 360° container an ordinary video', async () => {
        probeWith([{ index: 0, width: 3840, height: 2160 }]);
        await extract('VID_20250101_120000_00_003.insv');
        expectStored(null, { width: 3840, height: 2160 });
      });

      it('prefers the layout the tracks prove over a projection tag the camera also writes', async () => {
        probeWith([{ index: 0, width: 5760, height: 2880 }]);
        await extract('VID_20250101_120000_00_001.insv', { ProjectionType: 'equirectangular' });
        expectStored('DUAL_FISHEYE');
      });

      it('keeps the projection tag of an ordinary equirectangular MP4', async () => {
        probeWith([{ index: 0, width: 3840, height: 1920 }]);
        await extract('export.mp4', { ProjectionType: 'equirectangular' });
        expectStored('EQUIRECTANGULAR', { width: 3840, height: 1920 });
      });

      it('reads an equirectangular sv3d box when the file has no projection tag', async () => {
        probeWith([{ index: 0, width: 3840, height: 1920, projection: 'equirectangular' }]);
        await extract('export.mp4');
        expectStored('EQUIRECTANGULAR');
      });

      it('leaves an ordinary MP4 unchanged', async () => {
        probeWith([{ index: 0, width: 1920, height: 1080 }]);
        await extract('IMG_0001.MP4');
        expectStored(null, { width: 1920, height: 1080 });
      });
    });

    describe('DJI telemetry (FL-968)', () => {
      const srt = '1\n00:00:00,000 --> 00:00:00,033\n[latitude: 47.376887] [longitude: 8.541694] [rel_alt: 1.2]\n';
      beforeEach(() => {
        mocks.systemMetadata.get.mockResolvedValue({ reverseGeocoding: { enabled: false } });
        mocks.media.probe.mockResolvedValue(videoInfoStub.videoStreamH264);
        mocks.storage.readFile.mockResolvedValue(Buffer.from(srt));
      });
      const extract = async (originalFileName: string, tags: Partial<ImmichTags> = {}) => {
        const asset = AssetFactory.create({
          type: AssetType.Video,
          originalFileName,
          originalPath: `/library/${originalFileName}`,
        });
        mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
        mockReadTags(tags);
        await sut.handleMetadataExtraction({ id: asset.id });
      };

      it('takes the location of a DJI video without GPS from its .SRT file', async () => {
        mocks.storage.checkFileExists.mockImplementation((path) => Promise.resolve(path === '/library/DJI_0001.SRT'));
        await extract('DJI_0001.MP4', { Make: 'DJI' });
        expect(mocks.storage.readFile).toHaveBeenCalledWith(
          '/library/DJI_0001.SRT',
          expect.objectContaining({ position: 0 }),
        );
        expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
          expect.objectContaining({ exif: expect.objectContaining({ latitude: 47.376887, longitude: 8.541694 }) }),
        );
      });

      it('keeps the GPS a DJI video already has', async () => {
        mocks.storage.checkFileExists.mockResolvedValue(true);
        await extract('DJI_0001.MP4', { Make: 'DJI', GPSLatitude: 10, GPSLongitude: 20 });
        expect(mocks.storage.readFile).not.toHaveBeenCalled();
        expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
          expect.objectContaining({ exif: expect.objectContaining({ latitude: 10, longitude: 20 }) }),
        );
      });

      it('does not look for telemetry next to other cameras’ videos', async () => {
        mocks.storage.checkFileExists.mockResolvedValue(true);
        await extract('IMG_0001.MOV', { Make: 'Apple' });
        expect(mocks.storage.checkFileExists).not.toHaveBeenCalledWith('/library/IMG_0001.SRT', expect.anything());
        expect(mocks.storage.readFile).not.toHaveBeenCalled();
      });

      it('leaves the location empty when the .SRT has no fix', async () => {
        mocks.storage.checkFileExists.mockResolvedValue(true);
        mocks.storage.readFile.mockResolvedValue(Buffer.from('[latitude: 0.0] [longitude: 0.0]'));
        await extract('DJI_0002.MP4');
        expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
          expect.objectContaining({ exif: expect.objectContaining({ latitude: null, longitude: null }) }),
        );
      });
    });

    it('trims leading and trailing whitespace on Description and ImageDescription', async () => {
      const item = AssetFactory.create();
      const { assetJob } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(item));

      loadTags({ Description: '\t \v \f \n \r' });
      await sut.handleMetadataExtraction({ id: item.id });
      expectExifWithSkip({ description: '' });

      loadTags({ ImageDescription: ' my\n description' });
      await sut.handleMetadataExtraction({ id: item.id });
      expectExifWithSkip({ description: 'my\n description' });
    });

    it('coerces numeric EXIF descriptions to strings', async () => {
      const item = AssetFactory.create();
      const { assetJob } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(item));
      loadTags({ Description: 1000 as unknown as string });

      await sut.handleMetadataExtraction({ id: item.id });

      expectExifWithSkip({ description: '1000' });
    });

    it('does not import EXIF face tags when face import config is disabled', async () => {
      const item = AssetFactory.create();
      const { assetJob, systemMetadata, person } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(item));
      systemMetadata.get.mockResolvedValue({ metadata: { faces: { import: false } } });
      loadTags(makeFaceTags({ Name: 'Person 1' }));

      await sut.handleMetadataExtraction({ id: item.id });

      expect(person.getDistinctNames).not.toHaveBeenCalled();
    });

    it('does not extract a replacement motion original during imported regeneration', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.job.isImportedMetadataJob.mockResolvedValue(true);
      mockReadTags({ MotionPhoto: 1, MotionPhotoVideo: new BinaryField(0, '') });
      mocks.metadata.extractBinaryTag.mockRejectedValue(new Error('unexpected replacement extraction'));
      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.asset.upsertExif).toHaveBeenCalled();
      expect(mocks.metadata.extractBinaryTag).not.toHaveBeenCalled();
      expect(mocks.asset.create).not.toHaveBeenCalled();
      expect(mocks.storage.createFile).not.toHaveBeenCalled();
    });

    it.each([true, false])(
      'preserves qualified Live Photo links during imported regeneration: %s',
      async (imported) => {
        const asset = AssetFactory.create();
        mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
        mocks.job.isImportedMetadataJob.mockResolvedValue(imported);
        mockReadTags({ ContentIdentifier: 'stale-embedded-pair' });
        await sut.handleMetadataExtraction({ id: asset.id });
        expect(mocks.asset.upsertExif).toHaveBeenCalled();
        if (imported) expect(mocks.asset.findLivePhotoMatch).not.toHaveBeenCalled();
        else expect(mocks.asset.findLivePhotoMatch).toHaveBeenCalled();
      },
    );

    it.each([true, false])('preserves source face assignments only for imported regeneration: %s', async (imported) => {
      const asset = AssetFactory.from().face({ sourceType: SourceType.Exif }).build();
      const originalFace = asset.faces[0];
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.job.isImportedMetadataJob.mockResolvedValue(imported);
      mocks.systemMetadata.get.mockResolvedValue({ metadata: { faces: { import: true } } });
      mocks.person.getDistinctNames.mockResolvedValue([]);
      mockReadTags(makeFaceTags({ Name: 'Stale embedded person' }));

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.asset.upsertExif).toHaveBeenCalled();
      if (imported) {
        expect(mocks.asset.update).toHaveBeenCalledWith(expect.objectContaining({ fileModifiedAt: undefined }));
        expect(mocks.asset.update.mock.calls[0][0]).not.toHaveProperty('fileCreatedAt');
        expect(mocks.asset.update.mock.calls[0][0]).not.toHaveProperty('localDateTime');
        expect(mocks.person.refreshFaces).not.toHaveBeenCalled();
        expect(mocks.person.getDistinctNames).not.toHaveBeenCalled();
        expect(mocks.person.createGroups).not.toHaveBeenCalled();
      } else {
        expect(mocks.person.refreshFaces).toHaveBeenCalledWith(expect.any(Array), [originalFace.id]);
      }
    });

    it('skips tagged faces when the asset moves to design before metadata publication', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction
        .mockResolvedValueOnce(getForMetadataExtraction(asset))
        .mockResolvedValue(getForMetadataExtraction({ ...asset, libraryScope: LibraryScope.Design }));
      mocks.systemMetadata.get.mockResolvedValue({ metadata: { faces: { import: true } } });
      mockReadTags(makeFaceTags({ Name: 'Person 1' }));
      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.person.getDistinctNames).not.toHaveBeenCalled();
    });

    it('skips EXIF face import when RegionInfo is absent', async () => {
      const item = AssetFactory.create();
      const { assetJob, systemMetadata, person } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(item));
      systemMetadata.get.mockResolvedValue({ metadata: { faces: { import: true } } });
      loadTags();

      await sut.handleMetadataExtraction({ id: item.id });

      expect(person.getDistinctNames).not.toHaveBeenCalled();
    });

    it.each([
      { label: 'skips EXIF face regions missing a Name field', faceFields: {} },
      { label: 'skips EXIF face regions with an empty Name string', faceFields: { Name: '' } },
    ])('$label', async ({ faceFields }) => {
      const item = AssetFactory.create();
      const { assetJob, systemMetadata, person } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(item));
      systemMetadata.get.mockResolvedValue({ metadata: { faces: { import: true } } });
      mockReadTags(makeFaceTags(faceFields));
      person.getDistinctNames.mockResolvedValue([]);
      person.createAll.mockResolvedValue([]);

      await sut.handleMetadataExtraction({ id: item.id });

      expect(person.createAll).not.toHaveBeenCalled();
      expect(person.refreshFaces).not.toHaveBeenCalled();
      expect(person.updateAll).not.toHaveBeenCalled();
    });

    it('truncates high-precision string RegionInfo coordinates to 16 decimal places', async () => {
      const item = AssetFactory.create();
      const subject = PersonFactory.create();
      const { assetJob, systemMetadata, person } = mocks;

      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(item));
      systemMetadata.get.mockResolvedValue({ metadata: { faces: { import: true } } });
      const tagsWithStrings = makeFaceTags({ Name: subject.name });
      tagsWithStrings.RegionInfo!.RegionList[0].Area.X = '0.48564814814814824';
      tagsWithStrings.RegionInfo!.RegionList[0].Area.W = '0.2';

      mockReadTags(tagsWithStrings);
      person.getDistinctNames.mockResolvedValue([]);
      person.createGroups.mockResolvedValue([PersonGroupFactory.create({ id: subject.personGroupId })]);
      person.createAll.mockResolvedValue([subject]);
      person.update.mockResolvedValue(subject);

      await sut.handleMetadataExtraction({ id: item.id });

      const expectedX1 = Math.floor((0.4856481481481482 - 0.2 / 2) * 1000);
      expect(person.refreshFaces).toHaveBeenCalledWith([expect.objectContaining({ boundingBoxX1: expectedX1 })], []);
    });

    it('creates new people and queues thumbnails when importing unrecognized EXIF face tags', async () => {
      const item = AssetFactory.create();
      const subject = PersonFactory.create();
      const { assetJob, systemMetadata, person, job } = mocks;

      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(item));
      systemMetadata.get.mockResolvedValue({ metadata: { faces: { import: true } } });
      loadTags(makeFaceTags({ Name: subject.name }));
      person.getDistinctNames.mockResolvedValue([]);
      person.createGroups.mockResolvedValue([PersonGroupFactory.create({ id: subject.personGroupId })]);
      person.createAll.mockResolvedValue([subject]);
      person.update.mockResolvedValue(subject);

      await sut.handleMetadataExtraction({ id: item.id });

      expect(assetJob.getForMetadataExtraction).toHaveBeenCalledWith(item.id);
      expect(person.getDistinctNames).toHaveBeenCalledWith(item.ownerId, { withHidden: true });
      expect(person.createAll).toHaveBeenCalledWith([expect.objectContaining({ name: subject.name })]);
      const createdFace = makeFaceRecord(item.id, 'random-uuid', [1000, 100, 0, 200, 20, 60]);
      expect(person.refreshFaces).toHaveBeenCalledWith([createdFace], []);
      const expectedUpdate = { ownerId: item.ownerId, personGroupId: 'random-uuid', faceAssetId: 'random-uuid' };
      expect(person.updateAll).toHaveBeenCalledWith([expectedUpdate]);
      const thumbJob = {
        name: JobName.PersonGenerateThumbnail,
        data: { ownerId: item.ownerId, personGroupId: 'random-uuid' },
      };
      expect(job.queueAll).toHaveBeenCalledWith([thumbJob]);
    });

    it('should not make a face tag on a Locked photo the thumbnail of a person it creates (FL-53)', async () => {
      const asset = AssetFactory.create({ visibility: AssetVisibility.Locked });
      const person = PersonFactory.create();

      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.systemMetadata.get.mockResolvedValue({ metadata: { faces: { import: true } } });
      mockReadTags(makeFaceTags({ Name: person.name }));
      mocks.person.getDistinctNames.mockResolvedValue([]);
      mocks.person.createGroups.mockResolvedValue([PersonGroupFactory.create({ id: person.personGroupId })]);
      mocks.person.createAll.mockResolvedValue([person]);
      await sut.handleMetadataExtraction({ id: asset.id });

      // the person and the face are still created; the face is simply not their thumbnail
      expect(mocks.person.createAll).toHaveBeenCalledWith([expect.objectContaining({ name: person.name })]);
      expect(mocks.person.refreshFaces).toHaveBeenCalledWith(
        [expect.objectContaining({ assetId: asset.id, sourceType: SourceType.Exif })],
        [],
      );
      expect(mocks.person.updateAll).not.toHaveBeenCalled();
      expect(mocks.job.queueAll).not.toHaveBeenCalledWith(
        expect.arrayContaining([expect.objectContaining({ name: JobName.PersonGenerateThumbnail })]),
      );
    });

    it('attaches imported EXIF face tags to matching existing person groups', async () => {
      const item = AssetFactory.create();
      const existingPerson = PersonFactory.create();
      const { assetJob, systemMetadata, person, job } = mocks;

      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(item));
      systemMetadata.get.mockResolvedValue({ metadata: { faces: { import: true } } });
      mockReadTags(makeFaceTags({ Name: existingPerson.name }));
      person.getDistinctNames.mockResolvedValue([
        { personGroupId: existingPerson.personGroupId, name: existingPerson.name },
      ]);
      person.createGroups.mockResolvedValue([]);
      person.createAll.mockResolvedValue([]);
      person.update.mockResolvedValue(existingPerson);

      await sut.handleMetadataExtraction({ id: item.id });

      expect(assetJob.getForMetadataExtraction).toHaveBeenCalledWith(item.id);
      expect(person.getDistinctNames).toHaveBeenCalledWith(item.ownerId, { withHidden: true });
      expect(person.createAll).not.toHaveBeenCalled();
      expect(person.refreshFaces).toHaveBeenCalledWith(
        [makeFaceRecord(item.id, existingPerson.personGroupId, [1000, 100, 0, 200, 20, 60])],
        [],
      );
      expect(person.updateAll).not.toHaveBeenCalled();
      expect(job.queueAll).not.toHaveBeenCalledWith();
    });

    describe('EXIF orientation face box transforms', () => {
      const orientationTuples: Array<
        [string, Enums.ExifOrientation | undefined, readonly [number, number, number, number, number, number]]
      > = [
        ['undefined', undefined, [1000, 100, 0, 200, 20, 60]],
        ['Horizontal (1)', ExifOrientation.Horizontal, [1000, 100, 0, 200, 20, 60]],
        ['MirrorHorizontal (2)', ExifOrientation.MirrorHorizontal, [1000, 100, 800, 1000, 20, 60]],
        ['Rotate180 (3)', ExifOrientation.Rotate180, [1000, 100, 800, 1000, 40, 80]],
        ['MirrorVertical (4)', ExifOrientation.MirrorVertical, [1000, 100, 0, 200, 40, 80]],
        ['MirrorHorizontalRotate270CW (5)', ExifOrientation.MirrorHorizontalRotate270CW, [100, 1000, 20, 60, 0, 200]],
        ['Rotate90CW (6)', ExifOrientation.Rotate90CW, [100, 1000, 40, 80, 0, 200]],
        ['MirrorHorizontalRotate90CW (7)', ExifOrientation.MirrorHorizontalRotate90CW, [100, 1000, 40, 80, 800, 1000]],
        ['Rotate270CW (8)', ExifOrientation.Rotate270CW, [100, 1000, 20, 60, 800, 1000]],
      ];

      it.each(orientationTuples)('projects face coordinates for orientation %s', async (_, orientation, dims) => {
        const item = AssetFactory.create();
        const subject = PersonFactory.create();
        const { assetJob, systemMetadata, person, job } = mocks;

        assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(item));
        systemMetadata.get.mockResolvedValue({ metadata: { faces: { import: true } } });
        loadTags(makeFaceTags({ Name: subject.name }, orientation));
        person.getDistinctNames.mockResolvedValue([]);
        person.createGroups.mockResolvedValue([PersonGroupFactory.create({ id: subject.personGroupId })]);
        person.createAll.mockResolvedValue([subject]);
        person.update.mockResolvedValue(subject);

        await sut.handleMetadataExtraction({ id: item.id });

        expect(assetJob.getForMetadataExtraction).toHaveBeenCalledWith(item.id);
        expect(person.getDistinctNames).toHaveBeenCalledWith(item.ownerId, { withHidden: true });
        expect(person.createAll).toHaveBeenCalledWith([expect.objectContaining({ name: subject.name })]);
        expect(person.refreshFaces).toHaveBeenCalledWith([makeFaceRecord(item.id, 'random-uuid', dims)], []);
        const expectedUpdate = { ownerId: item.ownerId, personGroupId: 'random-uuid', faceAssetId: 'random-uuid' };
        expect(person.updateAll).toHaveBeenCalledWith([expectedUpdate]);
        const thumbJob = {
          name: JobName.PersonGenerateThumbnail,
          data: { ownerId: item.ownerId, personGroupId: 'random-uuid' },
        };
        expect(job.queueAll).toHaveBeenCalledWith([thumbJob]);
      });
    });

    it('falls back to a valid Date when ModifyDate is malformed', async () => {
      const item = AssetFactory.create();
      const { assetJob } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(item));
      loadTags({ ModifyDate: '00:00:00.000' });

      await sut.handleMetadataExtraction({ id: item.id });

      expectExifWithSkip({ modifyDate: expect.any(Date) });
    });

    it.each([
      { label: 'drops out-of-range rating values above 5', rawRating: 6, expectedRating: null },
      { label: 'persists valid rating within 1-5', rawRating: 5, expectedRating: 5 },
      { label: 'normalizes rating 0 to null', rawRating: 0, expectedRating: null },
    ])('$label', async ({ rawRating, expectedRating }) => {
      const item = AssetFactory.create();
      const { assetJob } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(item));
      loadTags({ Rating: rawRating });

      await sut.handleMetadataExtraction({ id: item.id });

      expectExifWithSkip({ rating: expectedRating });
    });

    it('skips live photo lookup when ContentIdentifier is absent', async () => {
      const item = AssetFactory.create();
      const { assetJob, asset, album } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(item));

      await sut.handleMetadataExtraction({ id: item.id });

      expect(assetJob.getForMetadataExtraction).toHaveBeenCalledWith(item.id);
      expect(asset.findLivePhotoMatch).not.toHaveBeenCalled();
      expect(asset.update).not.toHaveBeenCalledWith(expect.objectContaining({ visibility: AssetVisibility.Hidden }));
      expect(album.removeAssetsFromAll).not.toHaveBeenCalled();
    });

    it('leaves video untouched when live photo partner is not found', async () => {
      const clip = AssetFactory.create({ type: AssetType.Video });
      const { assetJob, asset, album, media } = mocks;
      media.probe.mockResolvedValue(videoInfoStub.videoStreamVertical2160p);
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(clip));
      loadTags({ ContentIdentifier: 'CID' });

      await sut.handleMetadataExtraction({ id: clip.id });

      expect(assetJob.getForMetadataExtraction).toHaveBeenCalledWith(clip.id);
      expectLivePhotoQuery(clip.ownerId, clip.id, AssetType.Image, null);
      expect(asset.update).not.toHaveBeenCalledWith(expect.objectContaining({ visibility: AssetVisibility.Hidden }));
      expect(album.removeAssetsFromAll).not.toHaveBeenCalled();
    });

    it('links matching live photo pair, hides companion video, and removes it from albums', async () => {
      const companionClip = AssetFactory.create({ type: AssetType.Video });
      const still = AssetFactory.create();
      const { assetJob, asset, album } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(still));
      asset.findLivePhotoMatch.mockResolvedValue(companionClip);
      loadTags({ ContentIdentifier: 'CID' });

      await sut.handleMetadataExtraction({ id: still.id });

      expect(assetJob.getForMetadataExtraction).toHaveBeenCalledWith(still.id);
      expectLivePhotoQuery(still.ownerId, still.id, AssetType.Video, null);
      expect(asset.update).toHaveBeenCalledWith({ id: still.id, livePhotoVideoId: companionClip.id });
      expect(asset.update).toHaveBeenCalledWith({ id: companionClip.id, visibility: AssetVisibility.Hidden });
      expect(album.removeAssetsFromAll).toHaveBeenCalledWith([companionClip.id]);
    });

    it('emits AssetHide when a live photo video is linked and hidden', async () => {
      const companionClip = AssetFactory.create({ type: AssetType.Video });
      const still = AssetFactory.create();
      const { assetJob, asset, event } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(still));
      asset.findLivePhotoMatch.mockResolvedValue(companionClip);
      loadTags({ ContentIdentifier: 'CID' });

      await sut.handleMetadataExtraction({ id: still.id });

      expect(event.emit).toHaveBeenCalledWith('AssetHide', {
        userId: companionClip.ownerId,
        assetId: companionClip.id,
      });
    });

    it('keeps the motion part a photo already has', async () => {
      const asset = AssetFactory.create({ livePhotoVideoId: newUuid() });
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.asset.findLivePhotoMatch.mockResolvedValue(AssetFactory.create({ type: AssetType.Video }));
      mockReadTags({ ContentIdentifier: 'CID' });

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.asset.update).not.toHaveBeenCalledWith(
        expect.objectContaining({ visibility: AssetVisibility.Hidden }),
      );
      expect(mocks.album.removeAssetsFromAll).not.toHaveBeenCalled();
    });

    it('says whether the details were read for the first time, which a failed attempt leaves open (FL-2192)', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags({ ContentIdentifier: 'CID' });
      let extracted = false;
      mocks.asset.isMetadataExtracted.mockImplementation(() => Promise.resolve(extracted));
      mocks.asset.upsertJobStatus.mockRejectedValueOnce(new Error('connection lost')).mockImplementation(() => {
        extracted = true;
        return Promise.resolve();
      });

      await expect(sut.handleMetadataExtraction({ id: asset.id })).rejects.toThrow('connection lost');
      mockReadTags({ ContentIdentifier: 'CID' });
      await sut.handleMetadataExtraction({ id: asset.id });
      mockReadTags({ ContentIdentifier: 'CID' });
      await sut.handleMetadataExtraction({ id: asset.id });

      expect(
        mocks.event.emit.mock.calls
          .filter(([name]) => name === 'AssetMetadataExtracted')
          .map(([, event]) => (event as { firstExtraction?: boolean }).firstExtraction),
      ).toEqual([true, false]);
    });

    it.each([
      { changed: true, source: 'upload' },
      { changed: false, source: undefined },
    ])(
      'processes a re-read library file as new only when it changed on disk (changed: $changed) (FL-2215)',
      async ({ changed, source }) => {
        const asset = AssetFactory.create({ isExternal: true, libraryId: 'library-id' });
        mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
        const mtime = changed ? new Date(asset.fileModifiedAt.valueOf() + 1000) : asset.fileModifiedAt;
        mocks.storage.stat.mockResolvedValue({ size: 123_456, mtime, mtimeMs: mtime.valueOf() } as Stats);
        mockReadTags({});

        await sut.handleMetadataExtraction({ id: asset.id });

        expect(mocks.event.emit).toHaveBeenCalledWith(
          'AssetMetadataExtracted',
          expect.objectContaining({ assetId: asset.id, source }),
        );
      },
    );

    it('scopes live photo companion lookup to the asset libraryId', async () => {
      const companionClip = AssetFactory.create({ type: AssetType.Video, libraryId: 'library-id' });
      const still = AssetFactory.create({ libraryId: 'library-id' });
      const { assetJob, asset, event } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(still));
      asset.findLivePhotoMatch.mockResolvedValue(companionClip);
      loadTags({ ContentIdentifier: 'CID' });

      await sut.handleMetadataExtraction({ id: still.id });

      expect(event.emit).toHaveBeenCalledWith('AssetMetadataExtracted', {
        assetId: still.id,
        userId: still.ownerId,
        firstExtraction: true,
      });
      expectLivePhotoQuery(still.ownerId, still.id, AssetType.Video, 'library-id');
    });

    const cameraMakeModelCases: Array<[Record<string, unknown>, string | null, string | null]> = [
      [
        { Make: '1', Model: '2', Device: { Manufacturer: '3', ModelName: '4' }, AndroidMake: '4', AndroidModel: '5' },
        '1',
        '2',
      ],
      [{ Device: { Manufacturer: '1', ModelName: '2' }, AndroidMake: '3', AndroidModel: '4' }, '1', '2'],
      [{ AndroidMake: '1', AndroidModel: '2' }, '1', '2'],
      [{ DeviceManufacturer: '1', DeviceModelName: '2' }, '1', '2'],
      [{ Make: '1', Model: '2', DeviceManufacturer: '3', DeviceModelName: '4' }, '1', '2'],
      [
        { Make: ' ', Model: '', Device: { Manufacturer: ' Apple ', ModelName: ' iPhone 16 Pro ' } },
        'Apple',
        'iPhone 16 Pro',
      ],
      [
        {
          Make: '',
          Model: ' ',
          Device: { Manufacturer: '', ModelName: ' ' },
          AndroidMake: 'Google',
          AndroidModel: 'Pixel 9',
        },
        'Google',
        'Pixel 9',
      ],
      [{ Make: 'NIKON', UniqueCameraModel: 'NIKON Z 8' }, 'NIKON', 'NIKON Z 8'],
      [{ CameraModel: 'Phase One IQ4 150MP' }, null, 'Phase One IQ4 150MP'],
      [{ Model: 'FutureCam 9000', UniqueCameraModel: 'Alternate', CameraModel: 'Other' }, null, 'FutureCam 9000'],
      [
        {
          CanonModelID: 'EOS Rebel T3i / 600D / Kiss X5',
          SonyModelID: 'DSLR-A380/A390',
          ImageWidth: 6000,
          ImageHeight: 4000,
        },
        null,
        null,
      ],
      [{ Make: ' ', Model: '' }, null, null],
    ];

    it.each(cameraMakeModelCases)('resolves camera make and model for %o', async (rawTags, make, model) => {
      const item = AssetFactory.create();
      const { assetJob } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(item));
      loadTags(rawTags as Partial<ImmichTags>);

      await sut.handleMetadataExtraction({ id: item.id });

      expectExifWithSkip({ make, model });
    });

    it('reads a recorded camera model from a sidecar when the original has no camera metadata', async () => {
      const asset = AssetFactory.from().file({ type: AssetFileType.Sidecar }).build();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags({}, { CameraModel: 'Hasselblad X2D 100C' });

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({ exif: expect.objectContaining({ make: null, model: 'Hasselblad X2D 100C' }) }),
      );
    });

    const lensModelCases: Array<[Record<string, unknown>, string | null]> = [
      [{}, null],
      [{ LensID: '1', LensSpec: '2', LensType: '3', LensModel: '4' }, '1'],
      [{ LensSpec: '2', LensType: '3', LensModel: '4' }, '3'],
      [{ LensSpec: '2', LensModel: '4' }, '2'],
      [{ LensModel: '4' }, '4'],
      [{ LensID: '----' }, null],
      [{ LensID: 'Unknown (0 ff ff)' }, null],
      [{ LensID: 'Unknown (E1 40 19 36 2C 35 DF 0E) Tamron 10-24mm f/3.5-4.5 Di II VC HLD (B023) ?' }, null],
      [{ LensID: ' Unknown 6-30mm' }, null],
      [{ LensID: '' }, null],
    ];

    it.each(lensModelCases)('resolves lens model from %o -> %s', async (rawTags, lensModel) => {
      const item = AssetFactory.create();
      const { assetJob } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(item));
      loadTags(rawTags as Partial<ImmichTags>);

      await sut.handleMetadataExtraction({ id: item.id });

      expectExifWithSkip({ lensModel });
    });

    it.each([
      {
        label: 'stores natural width and height for unrotated images',
        overrides: {},
        tags: { ImageWidth: 1000, ImageHeight: 2000 },
        expectedDims: { width: 1000, height: 2000 },
      },
      {
        label: 'swaps width and height for 90-degree rotated images',
        overrides: {},
        tags: { ImageWidth: 1000, ImageHeight: 2000, Orientation: 6 },
        expectedDims: { width: 2000, height: 1000 },
      },
      {
        label: 'replaces stored dimensions for unedited assets',
        overrides: { width: 1920, height: 1080, isEdited: false },
        tags: { ImageWidth: 1280, ImageHeight: 720 },
        expectedDims: { width: 1280, height: 720 },
      },
    ])('$label', async ({ overrides, tags, expectedDims }) => {
      const item = AssetFactory.create(overrides);
      const { assetJob, asset } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(item));
      mockReadTags(tags);

      await sut.handleMetadataExtraction({ id: item.id });

      expect(asset.update).toHaveBeenCalledWith(expect.objectContaining(expectedDims));
    });

    it('preserves existing dimensions on edited images', async () => {
      const edited = AssetFactory.create({ width: 1920, height: 1080, isEdited: true });
      const { assetJob, asset } = mocks;
      assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(edited));
      loadTags({ ImageWidth: 1280, ImageHeight: 720 });

      await sut.handleMetadataExtraction({ id: edited.id });

      expect(asset.update).toHaveBeenCalledWith(expect.objectContaining({ width: undefined, height: undefined }));
      expect(asset.update).not.toHaveBeenCalledWith(expect.objectContaining({ width: 1280, height: 720 }));
    });

    it.each([
      { imported: true, expected: { width: 2160, height: 3840 } },
      { imported: false, expected: { width: undefined, height: undefined } },
    ])(
      'takes an edited video’s size from its edited file only on import ($imported)',
      async ({ imported, expected }) => {
        const asset = AssetFactory.create({ type: AssetType.Video, width: 360, height: 640, isEdited: true });
        mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
        mocks.job.isImportedMetadataJob.mockResolvedValue(imported);
        mocks.asset.getForVideo.mockResolvedValue({
          originalPath: asset.originalPath,
          ownerId: asset.ownerId,
          encodedVideoPath: null,
          editedVideoPath: '/edited.mp4',
        });
        // The edited file carries a 90° rotation flag: 3840×2160 stored, shown 2160×3840.
        mocks.media.probe.mockImplementation((path: string) =>
          Promise.resolve(
            path === '/edited.mp4' ? videoInfoStub.videoStreamVertical2160p : videoInfoStub.videoStreamH264,
          ),
        );

        await sut.handleMetadataExtraction({ id: asset.id });

        expect(mocks.asset.update).toHaveBeenCalledWith(expect.objectContaining(expected));
      },
    );

    it('keeps the size of a video edit published after the edited file was probed', async () => {
      const asset = AssetFactory.create({ type: AssetType.Video, width: 360, height: 640, isEdited: true });
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.job.isImportedMetadataJob.mockResolvedValue(true);
      const video = { originalPath: asset.originalPath, ownerId: asset.ownerId, encodedVideoPath: null };
      // Probed '/edited.mp4'; by publication a new edit has replaced it with its own file.
      mocks.asset.getForVideo
        .mockResolvedValueOnce({ ...video, editedVideoPath: '/edited.mp4' })
        .mockResolvedValue({ ...video, editedVideoPath: '/edited-v2.mp4' });
      mocks.media.probe.mockImplementation((path: string) =>
        Promise.resolve(
          path === '/edited.mp4' ? videoInfoStub.videoStreamVertical2160p : videoInfoStub.videoStreamH264,
        ),
      );

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.asset.update).toHaveBeenCalledWith(expect.objectContaining({ width: undefined, height: undefined }));
    });
  });

  describe('queueing sidecar discovery', () => {
    it.each([
      { label: 'queues all assets when force is true', force: true },
      { label: 'queues assets lacking sidecars when force is false', force: false },
    ])('$label', async ({ force }) => {
      const candidate = AssetFactory.create();
      const selection = { selected: [candidate] } as never;
      const { assetJob, job } = mocks;
      assetJob.selectionForSidecar.mockReturnValue(selection);

      await sut.handleQueueSidecar({ force });

      expect(assetJob.selectionForSidecar).toHaveBeenCalledWith(force);
      expect(job.queueSelection).toHaveBeenCalledWith(JobName.SidecarCheck, selection);
    });
  });

  describe('sidecar existence verification', () => {
    it('returns undefined without updating when the asset is missing', async () => {
      const { assetJob, asset } = mocks;
      assetJob.getForSidecarCheckJob.mockResolvedValue(undefined);

      await expect(sut.handleSidecarCheck({ id: 'missing-id' })).resolves.toBeUndefined();
      expect(asset.update).not.toHaveBeenCalled();
    });

    it('registers a newly discovered .jpg.xmp sidecar file', async () => {
      const sampleImg = '/path/to/IMG_123.jpg';
      const candidate = forSidecarJob({ originalPath: sampleImg, files: [] });
      const { assetJob, storage, asset } = mocks;
      assetJob.getForSidecarCheckJob.mockResolvedValue(candidate);
      storage.checkFileExists.mockResolvedValueOnce(true);

      await expect(sut.handleSidecarCheck({ id: candidate.id })).resolves.toBe(JobStatus.Success);
      const expectedRecord = { assetId: candidate.id, type: AssetFileType.Sidecar, path: `${sampleImg}.xmp` };
      expect(asset.upsertFile).toHaveBeenCalledWith(expectedRecord);
    });

    it('registers a newly discovered stem .xmp sidecar when .jpg.xmp is absent', async () => {
      const sampleImg = '/path/to/IMG_123.jpg';
      const stemXmp = '/path/to/IMG_123.xmp';
      const candidate = forSidecarJob({ originalPath: sampleImg, files: [] });
      const { assetJob, storage, asset } = mocks;
      assetJob.getForSidecarCheckJob.mockResolvedValue(candidate);
      storage.checkFileExists.mockResolvedValueOnce(false).mockResolvedValueOnce(true);

      await expect(sut.handleSidecarCheck({ id: candidate.id })).resolves.toBe(JobStatus.Success);
      const expectedRecord = { assetId: candidate.id, type: AssetFileType.Sidecar, path: stemXmp };
      expect(asset.upsertFile).toHaveBeenCalledWith(expectedRecord);
    });

    it('removes sidecar DB record when the file disappears with ENOENT', async () => {
      const sampleImg = '/path/to/IMG_123.jpg';
      const candidate = forSidecarJob({ originalPath: sampleImg, files: [sidecarEntry(`${sampleImg}.xmp`)] });
      const { assetJob, storage, asset } = mocks;
      assetJob.getForSidecarCheckJob.mockResolvedValue(candidate);
      storage.checkFileExists.mockResolvedValue(false);
      storage.stat.mockRejectedValue(Object.assign(new Error('gone'), { code: 'ENOENT' }));

      await expect(sut.handleSidecarCheck({ id: candidate.id })).resolves.toBe(JobStatus.Success);
      expect(asset.deleteFile).toHaveBeenCalledWith({ assetId: candidate.id, type: AssetFileType.Sidecar });
    });

    it('keeps the sidecar record while its drive cannot be read', async () => {
      const asset = forSidecarJob({
        originalPath: '/path/to/IMG_123.jpg',
        files: [{ id: 'sidecar', path: '/path/to/IMG_123.jpg.xmp', type: AssetFileType.Sidecar, isEdited: false }],
      });
      mocks.assetJob.getForSidecarCheckJob.mockResolvedValue(asset);
      mocks.storage.checkFileExists.mockResolvedValue(false);
      mocks.storage.stat.mockRejectedValue(Object.assign(new Error('offline'), { code: 'EIO' }));

      await expect(sut.handleSidecarCheck({ id: asset.id })).resolves.toBe(JobStatus.Skipped);

      expect(mocks.asset.deleteFile).not.toHaveBeenCalled();
      expect(mocks.asset.upsertFile).not.toHaveBeenCalled();
    });

    it('skips DB mutations when the recorded sidecar still exists on disk', async () => {
      const sampleImg = '/path/to/IMG_123.jpg';
      const candidate = forSidecarJob({ originalPath: sampleImg, files: [sidecarEntry(`${sampleImg}.xmp`)] });
      const { assetJob, storage, asset } = mocks;
      assetJob.getForSidecarCheckJob.mockResolvedValue(candidate);
      storage.checkFileExists.mockResolvedValueOnce(true);

      await expect(sut.handleSidecarCheck({ id: candidate.id })).resolves.toBe(JobStatus.Skipped);
      expect(asset.upsertFile).not.toHaveBeenCalled();
      expect(asset.deleteFile).not.toHaveBeenCalled();
    });

    it('should not attach the shared original sidecar for a non-canonical physical asset', async () => {
      const asset = forSidecarJob({
        id: 'duplicate-asset',
        ownerId: 'duplicate-owner',
        originalPath: '/path/to/master/IMG_123.jpg',
        physicalOriginalFileId: 'physical-file',
        files: [
          { id: 'sidecar', path: '/path/to/master/IMG_123.jpg.xmp', type: AssetFileType.Sidecar, isEdited: false },
        ],
      });
      const sidecarPath = StorageCore.getNestedPath(StorageFolder.Upload, asset.ownerId, `${asset.id}.xmp`);

      mocks.assetJob.getForSidecarCheckJob.mockResolvedValue(asset);
      mocks.physicalFile.isOriginalCanonical.mockResolvedValue(false);
      mocks.storage.checkFileExists.mockImplementation((path) => Promise.resolve(path === sidecarPath));

      await expect(sut.handleSidecarCheck({ id: asset.id })).resolves.toBe(JobStatus.Success);

      expect(mocks.asset.upsertFile).toHaveBeenCalledWith({
        assetId: asset.id,
        type: AssetFileType.Sidecar,
        path: sidecarPath,
      });
      expect(mocks.storage.checkFileExists).not.toHaveBeenCalledWith(
        '/path/to/master/IMG_123.jpg.xmp',
        expect.anything(),
      );
    });
  });

  describe('sidecar writing', () => {
    it('writes a rotated face to XMP and clears its name when the face is removed', async () => {
      const root = await mkdtemp(join(tmpdir(), 'frameleaf-face-xmp-'));
      const originalPath = join(root, 'photo.jpg');
      const sidecar = originalPath + '.xmp';
      const asset = AssetFactory.from({ originalPath })
        .file({ type: AssetFileType.Sidecar, path: sidecar })
        .exif({ orientation: ExifOrientation.Rotate90CW.toString(), exifImageWidth: 400, exifImageHeight: 200 })
        .face(
          {
            boundingBoxX1: 20,
            boundingBoxX2: 60,
            boundingBoxY1: 80,
            boundingBoxY2: 160,
            imageWidth: 200,
            imageHeight: 400,
          },
          (face) => face.person({ name: 'Alice' }),
        )
        .build();
      const metadata = new MetadataRepository(
        automock(LoggingRepository, { args: [undefined, { getEnv: () => ({}) }], strict: false }),
      );
      try {
        await metadata.writeTags(sidecar, { Artist: 'Source author' });
        mocks.assetJob.getForSidecarWriteJob.mockResolvedValue(getForSidecarWrite(asset));
        mocks.assetJob.getForSidecarFaces.mockResolvedValue({ faces: getForMetadataExtraction(asset).faces });
        mocks.storage.checkFileExists.mockResolvedValue(true);
        mocks.metadata.writeTags.mockImplementation((path, tags) => metadata.writeTags(path, tags));
        // beforeEach queues two empty one-off reads; drop them so every read hits the real sidecar.
        // The original is not on disk: it reports the orientation a metadata read would use.
        mocks.metadata.readTags
          .mockReset()
          .mockImplementation((path) =>
            path === originalPath
              ? Promise.resolve({ Orientation: ExifOrientation.Rotate90CW })
              : metadata.readTags(path),
          );

        await expect(sut.handleSidecarWrite({ id: asset.id, facesOnly: true })).resolves.toBe(JobStatus.Success);
        const written = await metadata.readTags(sidecar);
        expect([written.PersonInImage].flat()).toEqual(['Alice']);
        expect(written).toMatchObject({
          Artist: 'Source author',
          RegionInfo: {
            AppliedToDimensions: { W: 400, H: 200 },
            RegionList: [{ Type: 'Face', Name: 'Alice', Area: { X: 0.3, Y: 0.8, W: 0.2, H: 0.2 } }],
          },
        });

        mocks.assetJob.getForSidecarFaces.mockResolvedValue({ faces: [] });
        await expect(sut.handleSidecarWrite({ id: asset.id, facesOnly: true })).resolves.toBe(JobStatus.Success);
        const tags = await metadata.readTags(sidecar);
        expect(tags.Artist).toBe('Source author');
        expect(tags.PersonInImage).toBeUndefined();
        expect(tags.RegionInfo?.RegionList ?? []).toEqual([]);
      } finally {
        await metadata.teardown();
        await rm(root, { recursive: true, force: true });
      }
    }, 20_000);

    it('writes face regions in the orientation the next metadata read applies, not the stored one', async () => {
      const root = await mkdtemp(join(tmpdir(), 'frameleaf-face-xmp-'));
      const originalPath = join(root, 'photo.heic');
      const sidecar = originalPath + '.xmp';
      // A copy kept its source sidecar's orientation, but not the sidecar; its HEIF has no rotation.
      const asset = AssetFactory.from({ originalPath })
        .exif({ orientation: ExifOrientation.Rotate90CW.toString(), exifImageWidth: 200, exifImageHeight: 400 })
        .face(
          {
            boundingBoxX1: 20,
            boundingBoxX2: 60,
            boundingBoxY1: 80,
            boundingBoxY2: 160,
            imageWidth: 200,
            imageHeight: 400,
          },
          (face) => face.person({ name: 'Alice' }),
        )
        .build();
      const metadata = new MetadataRepository(
        automock(LoggingRepository, { args: [undefined, { getEnv: () => ({}) }], strict: false }),
      );
      try {
        mocks.assetJob.getForSidecarWriteJob.mockResolvedValue(getForSidecarWrite(asset));
        mocks.assetJob.getForSidecarFaces.mockResolvedValue({ faces: getForMetadataExtraction(asset).faces });
        mocks.storage.checkFileExists.mockImplementation((path) => Promise.resolve(path !== sidecar));
        mocks.metadata.writeTags.mockImplementation((path, tags) => metadata.writeTags(path, tags));
        mocks.metadata.readTags
          .mockReset()
          .mockImplementation((path) =>
            path === originalPath
              ? Promise.resolve({ Orientation: ExifOrientation.Rotate90CW, Rotation: 0 })
              : metadata.readTags(path),
          );

        await expect(sut.handleSidecarWrite({ id: asset.id, facesOnly: true })).resolves.toBe(JobStatus.Success);
        expect(mocks.metadata.writeTags).toHaveBeenCalledWith(sidecar, expect.anything());
        const written = await metadata.readTags(sidecar);
        // HEIF `irot` 0 is upright, so the region is the displayed box as it is
        expect(written).toMatchObject({
          RegionInfo: {
            AppliedToDimensions: { W: 200, H: 400 },
            RegionList: [{ Type: 'Face', Name: 'Alice', Area: { X: 0.2, Y: 0.3, W: 0.2, H: 0.2 } }],
          },
        });
      } finally {
        await metadata.teardown();
        await rm(root, { recursive: true, force: true });
      }
    }, 20_000);

    it('edits a sealed sidecar through a plain copy and queues LockedSeal afterwards (FL-721)', async () => {
      const asset0 = AssetFactory.create();
      const locked = await lockedFixture(asset0.ownerId);
      try {
        locked.loadKey();
        const sidecar = await locked.seal('IMG_0001.jpg.xmp', '<xmp/>', 'application/xml');
        const asset = AssetFactory.from({ ownerId: asset0.ownerId })
          .file({ type: AssetFileType.Sidecar, path: sidecar })
          .exif({ description: 'Managed edit' })
          .build();
        mocks.assetJob.getForSidecarWriteJob.mockResolvedValue(getForSidecarWrite(asset));
        mocks.assetJob.getLockedPropertiesForMetadataExtraction.mockResolvedValue(['description']);
        mocks.asset.getLockedEncryptionItems.mockResolvedValue([
          { id: asset.id, ownerId: asset.ownerId, pending: false, mode: 'pin' as const },
        ]);
        mocks.metadata.writeTags.mockImplementation(async (path) => {
          expect(path.startsWith(locked.tmp)).toBe(true);
          expect(await readFile(path, 'utf8')).toBe('<xmp/>');
          await writeFile(path, '<xmp edited/>');
        });

        await expect(sut.handleSidecarWrite({ id: asset.id })).resolves.toBe(JobStatus.Success);

        expect(mocks.metadata.writeTags).toHaveBeenCalledOnce();
        expect(await readFile(sidecar, 'utf8')).toBe('<xmp edited/>');
        expect(await locked.copiesLeft()).toBe(0);
        expect(mocks.job.queueAll).toHaveBeenCalledWith([{ name: JobName.LockedSeal, data: { id: asset.id } }]);
      } finally {
        await locked.cleanup();
      }
    });

    it('preserves source XMP fields through a real managed-sidecar edit and read', async () => {
      const root = await mkdtemp(join(tmpdir(), 'frameleaf-readonly-xmp-'));
      const source = join(root, 'source.jpg.xmp');
      const original = join(root, 'source.jpg');
      const managed = join(root, 'managed', 'asset.xmp');
      const metadata = new MetadataRepository(
        automock(LoggingRepository, { args: [undefined, { getEnv: () => ({}) }], strict: false }),
      );
      const path = vi.spyOn(StorageCore, 'getNestedPath').mockReturnValue(managed);
      try {
        await mkdir(join(root, 'managed'));
        await writeFile(original, 'synthetic original bytes');
        await metadata.writeTags(source, { Artist: 'Source author', Credit: 'Source credit', Rating: 4 });
        const sourceBytes = await readFile(source);
        const originalBytes = await readFile(original);
        const asset = AssetFactory.from({ originalPath: original })
          .file({ type: AssetFileType.Sidecar, path: source })
          .exif({ description: 'Managed edit' })
          .build();
        mocks.assetJob.getForSidecarWriteJob.mockResolvedValue({ ...getForSidecarWrite(asset), libraryReadOnly: true });
        mocks.assetJob.getLockedPropertiesForMetadataExtraction.mockResolvedValue(['description']);
        mocks.storage.copyFile.mockImplementation(async (from, to) => copyFile(from, to));
        mocks.metadata.writeTags.mockImplementation((file, tags) => metadata.writeTags(file, tags));

        await expect(sut.handleSidecarWrite({ id: asset.id })).resolves.toBe(JobStatus.Success);
        const tags = await metadata.readTags(managed);
        expect(tags).toMatchObject({
          Artist: 'Source author',
          Credit: 'Source credit',
          Rating: 4,
          Description: 'Managed edit',
        });
        expect(await readFile(source)).toEqual(sourceBytes);
        expect(await readFile(original)).toEqual(originalBytes);
        expect(mocks.asset.upsertFile).toHaveBeenCalledWith(
          { assetId: asset.id, type: AssetFileType.Sidecar, path: managed },
          undefined,
        );
      } finally {
        path.mockRestore();
        await metadata.teardown();
        await rm(root, { recursive: true, force: true });
      }
    }, 20_000);

    it.each([null, 'physical-file-id'])(
      'keeps a read-only library sidecar in managed storage (%s)',
      async (physicalOriginalFileId) => {
        const asset = AssetFactory.from({ originalPath: '/source/original.jpg', physicalOriginalFileId })
          .file({ type: AssetFileType.Sidecar, path: '/source/original.jpg.xmp' })
          .exif({ description: 'Frameleaf-only metadata' })
          .build();
        const row = { ...getForSidecarWrite(asset), libraryReadOnly: true };
        mocks.assetJob.getForSidecarWriteJob.mockResolvedValue(row);
        mocks.assetJob.getLockedPropertiesForMetadataExtraction.mockResolvedValue(['description']);
        mocks.physicalFile.isOriginalCanonical.mockResolvedValue(true);
        const ownPath = StorageCore.getNestedPath(StorageFolder.Upload, asset.ownerId, `${asset.id}.xmp`);

        await expect(sut.handleSidecarWrite({ id: asset.id })).resolves.toBe(JobStatus.Success);

        expect(mocks.metadata.writeTags).toHaveBeenCalledExactlyOnceWith(ownPath, {
          Description: 'Frameleaf-only metadata',
          ImageDescription: 'Frameleaf-only metadata',
        });
        expect(mocks.storage.copyFile).toHaveBeenCalledExactlyOnceWith('/source/original.jpg.xmp', ownPath);
        expect(mocks.storage.copyFile.mock.invocationCallOrder[0]).toBeLessThan(
          mocks.metadata.writeTags.mock.invocationCallOrder[0],
        );
        expect(mocks.storage.unlink).not.toHaveBeenCalled();
      },
    );

    it('should skip assets that no longer exist on the sidecar lock connection', async () => {
      const connection = { lockConnection: true } as never;
      mocks.database.withAssetSidecarSessionLock.mockImplementation(async (_id, fn) => fn(connection));
      mocks.assetJob.getForSidecarWriteJob.mockResolvedValue(void 0);
      mocks.assetJob.getForSidecarCheckJob.mockResolvedValue(void 0);
      await expect(sut.handleSidecarWrite({ id: 'asset-123' })).resolves.toBe(JobStatus.Skipped);
      expect(mocks.assetJob.getForSidecarWriteJob).toHaveBeenCalledWith('asset-123', connection);
      expect(mocks.assetJob.getForSidecarCheckJob).toHaveBeenCalledWith('asset-123', connection);
      expect(mocks.assetJob.getLockedPropertiesForMetadataExtraction).not.toHaveBeenCalled();
      expect(mocks.metadata.writeTags).not.toHaveBeenCalled();
      expect(mocks.asset.upsertFile).not.toHaveBeenCalled();
      expect(mocks.asset.unlockProperties).not.toHaveBeenCalled();
    });

    it('should fail an existing asset missing EXIF on the sidecar lock connection', async () => {
      const item = AssetFactory.from().build();
      const lockConn = { lockConnection: true } as never;
      const { database, assetJob, metadata, asset } = mocks;
      database.withAssetSidecarSessionLock.mockImplementation(async (_id, fn) => fn(lockConn));
      assetJob.getForSidecarWriteJob.mockResolvedValue(undefined);
      assetJob.getForSidecarCheckJob.mockResolvedValue(forSidecarJob(item));

      await expect(sut.handleSidecarWrite({ id: item.id })).resolves.toBe(JobStatus.Failed);
      expect(assetJob.getForSidecarWriteJob).toHaveBeenCalledWith(item.id, lockConn);
      expect(assetJob.getForSidecarCheckJob).toHaveBeenCalledWith(item.id, lockConn);
      expect(assetJob.getLockedPropertiesForMetadataExtraction).not.toHaveBeenCalled();
      expect(metadata.writeTags).not.toHaveBeenCalled();
      expect(asset.upsertFile).not.toHaveBeenCalled();
      expect(asset.unlockProperties).not.toHaveBeenCalled();
    });

    it('skips sidecar write when no properties are locked', async () => {
      const item = AssetFactory.from().file({ type: AssetFileType.Sidecar }).exif().build();
      const { assetJob, metadata } = mocks;
      assetJob.getLockedPropertiesForMetadataExtraction.mockResolvedValue([]);
      assetJob.getForSidecarWriteJob.mockResolvedValue(getForSidecarWrite(item));

      await expect(sut.handleSidecarWrite({ id: item.id })).resolves.toBe(JobStatus.Skipped);
      expect(metadata.writeTags).not.toHaveBeenCalled();
    });

    it('keeps a known source zone in the sidecar even when only the capture date is locked', async () => {
      const asset = AssetFactory.from({
        fileCreatedAt: new Date('2020-06-10T18:30:00.123Z'),
        localDateTime: new Date('2020-06-10T12:30:00.123Z'),
      })
        .file({ type: AssetFileType.Sidecar })
        .exif({ dateTimeOriginal: new Date('2020-06-10T18:30:00.123Z'), timeZone: 'America/Edmonton' })
        .build();
      mocks.assetJob.getForSidecarWriteJob.mockResolvedValue(getForSidecarWrite(asset));
      mocks.assetJob.getLockedPropertiesForMetadataExtraction.mockResolvedValue(['dateTimeOriginal']);
      await expect(sut.handleSidecarWrite({ id: asset.id })).resolves.toBe(JobStatus.Success);
      expect(mocks.metadata.writeTags).toHaveBeenCalledWith(asset.files[0].path, {
        DateTimeOriginal: '2020-06-10T12:30:00.123-06:00',
      });
    });

    it.each(['UTC', 'Pacific/Auckland'])(
      'writes unknown-zone capture times without adopting the server zone (%s)',
      async (serverZone) => {
        process.env.TZ = serverZone;
        const localDateTime = new Date('2020-06-10T12:30:00.123Z');
        const asset = AssetFactory.from({
          fileCreatedAt: new Date('2020-06-10T18:30:00.123Z'),
          localDateTime,
        })
          .file({ type: AssetFileType.Sidecar })
          .exif({ dateTimeOriginal: new Date('2020-06-10T18:30:00.123Z'), timeZone: null, tags: ['edited'] })
          .build();
        const snapshot = { ...getForSidecarWrite(asset), localDateTime };
        mocks.assetJob.getForSidecarWriteJob.mockResolvedValue(snapshot);
        mocks.assetJob.getLockedPropertiesForMetadataExtraction.mockResolvedValue([
          'dateTimeOriginal',
          'timeZone',
          'tags',
        ]);
        await expect(sut.handleSidecarWrite({ id: asset.id })).resolves.toBe(JobStatus.Success);
        expect(mocks.metadata.writeTags).toHaveBeenCalledWith(
          asset.files[0].path,
          expect.objectContaining({ DateTimeOriginal: '2020-06-10T12:30:00.123', TagsList: ['edited'] }),
        );
      },
    );

    it('writes description, GPS, and capture timestamp while keeping date/timeZone locked', async () => {
      const caption = 'this is a description';
      const coord = 12;
      const isoStamp = '2023-11-21T22:56:12.196-06:00';
      const exifPayload = {
        description: caption,
        dateTimeOriginal: new Date(isoStamp),
        latitude: coord,
        longitude: coord,
      };
      const item = AssetFactory.from().file({ type: AssetFileType.Sidecar }).exif(exifPayload).build();
      const { assetJob, metadata, asset } = mocks;
      const lockedProps: LockableProperty[] = ['description', 'latitude', 'longitude', 'dateTimeOriginal', 'timeZone'];

      assetJob.getLockedPropertiesForMetadataExtraction.mockResolvedValue(lockedProps);
      assetJob.getForSidecarWriteJob.mockResolvedValue(getForSidecarWrite(item));

      await expect(sut.handleSidecarWrite({ id: item.id })).resolves.toBe(JobStatus.Success);
      expect(metadata.writeTags).toHaveBeenCalledWith(item.files[0].path, {
        DateTimeOriginal: isoStamp,
        Description: caption,
        ImageDescription: caption,
        GPSLatitude: coord,
        GPSLongitude: coord,
      });
      // LIB-02: the sidecar holds only an offset, so a time zone set in Frameleaf stays locked
      expect(asset.unlockProperties).toHaveBeenCalledWith(
        item.id,
        ['description', 'latitude', 'longitude'],
        undefined,
        expect.any(String),
      );
    });

    it('writes the sidecar again when the item was edited while it was being written', async () => {
      const item = AssetFactory.from().file({ type: AssetFileType.Sidecar }).exif({ rating: 3 }).build();
      mocks.assetJob.getLockedPropertiesForMetadataExtraction.mockResolvedValue(['rating']);
      mocks.assetJob.getForSidecarWriteJob.mockResolvedValue(getForSidecarWrite(item));
      mocks.asset.unlockProperties.mockResolvedValue(false);

      await expect(sut.handleSidecarWrite({ id: item.id })).resolves.toBe(JobStatus.Success);
      expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.SidecarWrite, data: { id: item.id } });
    });

    it('lets the date go once the sidecar holds it, when Undo asks (FL-1299)', async () => {
      const date = '2023-11-21T22:56:12.196-06:00';
      const asset = AssetFactory.from()
        .file({ type: AssetFileType.Sidecar })
        .exif({ dateTimeOriginal: new Date(date) })
        .build();
      mocks.assetJob.getLockedPropertiesForMetadataExtraction.mockResolvedValue(['dateTimeOriginal', 'timeZone']);
      mocks.assetJob.getForSidecarWriteJob.mockResolvedValue(getForSidecarWrite(asset));

      await expect(sut.handleSidecarWrite({ id: asset.id, releaseDateLock: true })).resolves.toBe(JobStatus.Success);

      expect(mocks.metadata.writeTags).toHaveBeenCalledWith(
        asset.files[0].path,
        expect.objectContaining({ DateTimeOriginal: expect.any(String) }),
      );
      expect(mocks.asset.unlockProperties).toHaveBeenCalledWith(
        asset.id,
        ['dateTimeOriginal', 'timeZone'],
        undefined,
        expect.any(String),
      );
    });

    it('lets go only of the named date locks (FL-930 undo, the zone set by hand before)', async () => {
      const asset = AssetFactory.from()
        .file({ type: AssetFileType.Sidecar })
        .exif({ dateTimeOriginal: new Date('2023-11-21T22:56:12.196-06:00'), timeZone: 'America/Chicago' })
        .build();
      mocks.assetJob.getLockedPropertiesForMetadataExtraction.mockResolvedValue(['dateTimeOriginal', 'timeZone']);
      mocks.assetJob.getForSidecarWriteJob.mockResolvedValue(getForSidecarWrite(asset));

      await expect(sut.handleSidecarWrite({ id: asset.id, releaseDateLock: ['dateTimeOriginal'] })).resolves.toBe(
        JobStatus.Success,
      );

      expect(mocks.asset.unlockProperties).toHaveBeenCalledWith(
        asset.id,
        ['dateTimeOriginal'],
        undefined,
        expect.any(String),
      );
    });

    it('writes one sidecar per asset at a time, on the lock connection (FL-195)', async () => {
      const asset = AssetFactory.from()
        .file({ type: AssetFileType.Sidecar })
        .exif({ latitude: 12, longitude: 12 })
        .build();
      mocks.assetJob.getLockedPropertiesForMetadataExtraction.mockResolvedValue(['latitude', 'longitude']);
      mocks.assetJob.getForSidecarWriteJob.mockResolvedValue(getForSidecarWrite(asset));
      const trx = { lockConnection: true } as never;
      let locked = false;
      mocks.database.withAssetSidecarSessionLock.mockImplementation(async (_id, fn) => {
        locked = true;
        const result = await fn(trx);
        locked = false;
        return result;
      });
      mocks.metadata.writeTags.mockImplementation(() => {
        expect(locked).toBe(true);
        return Promise.resolve();
      });
      await expect(sut.handleSidecarWrite({ id: asset.id })).resolves.toBe(JobStatus.Success);
      expect(mocks.database.withAssetSidecarSessionLock).toHaveBeenCalledWith(asset.id, expect.any(Function));
      expect(mocks.metadata.writeTags).toHaveBeenCalled();
      // a second pooled connection per holder could deadlock the pool (see withAssetSidecarLock)
      expect(mocks.assetJob.getForSidecarWriteJob).toHaveBeenCalledWith(asset.id, trx);
      expect(mocks.assetJob.getLockedPropertiesForMetadataExtraction).toHaveBeenCalledWith(asset.id, trx);
      expect(mocks.asset.unlockProperties).toHaveBeenCalledWith(
        asset.id,
        ['latitude', 'longitude'],
        trx,
        expect.any(String),
      );
    });

    it('keeps the properties locked when the sidecar could not be written (FL-195)', async () => {
      const asset = AssetFactory.from()
        .file({ type: AssetFileType.Sidecar })
        .exif({ latitude: 12, longitude: 12 })
        .build();
      mocks.assetJob.getLockedPropertiesForMetadataExtraction.mockResolvedValue(['latitude', 'longitude']);
      mocks.assetJob.getForSidecarWriteJob.mockResolvedValue(getForSidecarWrite(asset));
      mocks.metadata.writeTags.mockRejectedValue(new Error('File already exists: IMG.xmp_exiftool'));
      await expect(sut.handleSidecarWrite({ id: asset.id })).rejects.toThrow('File already exists');
      expect(mocks.asset.unlockProperties).not.toHaveBeenCalled();
    });

    it('writes the tags set in Frameleaf and keeps them locked', async () => {
      const asset = AssetFactory.from()
        .file({ type: AssetFileType.Sidecar })
        .exif({ tags: ['Parent/Child', 'Trip'] })
        .build();
      mocks.assetJob.getLockedPropertiesForMetadataExtraction.mockResolvedValue(['tags', 'rating']);
      mocks.assetJob.getForSidecarWriteJob.mockResolvedValue(getForSidecarWrite(asset));

      await expect(sut.handleSidecarWrite({ id: asset.id })).resolves.toBe(JobStatus.Success);

      expect(mocks.metadata.writeTags).toHaveBeenCalledWith(
        asset.files[0].path,
        expect.objectContaining({ TagsList: ['Parent/Child', 'Trip'] }),
      );
      // a sidecar written behind later tag edits must not become the tags' source
      expect(mocks.asset.unlockProperties).toHaveBeenCalledWith(asset.id, ['rating'], undefined, expect.any(String));
    });

    it('writes a removed location as no coordinates and keeps it locked (FL-51)', async () => {
      const asset = AssetFactory.from()
        .file({ type: AssetFileType.Sidecar })
        .exif({ latitude: null, longitude: null })
        .build();

      mocks.assetJob.getLockedPropertiesForMetadataExtraction.mockResolvedValue(['latitude', 'longitude', 'rating']);
      mocks.assetJob.getForSidecarWriteJob.mockResolvedValue(getForSidecarWrite(asset));

      await expect(sut.handleSidecarWrite({ id: asset.id })).resolves.toBe(JobStatus.Success);

      expect(mocks.metadata.writeTags).toHaveBeenCalledWith(
        asset.files[0].path,
        expect.objectContaining({ GPSLatitude: null, GPSLongitude: null }),
      );
      expect(mocks.asset.unlockProperties).toHaveBeenCalledWith(asset.id, ['rating'], undefined, expect.any(String));
    });

    it('keeps a removed location and a typed place name locked together (FL-51, FL-36)', async () => {
      const asset = AssetFactory.from()
        .file({ type: AssetFileType.Sidecar })
        .exif({ latitude: null, longitude: null })
        .build();

      mocks.assetJob.getLockedPropertiesForMetadataExtraction.mockResolvedValue([
        'latitude',
        'longitude',
        'city',
        'rating',
      ]);
      mocks.assetJob.getForSidecarWriteJob.mockResolvedValue(getForSidecarWrite(asset));

      await expect(sut.handleSidecarWrite({ id: asset.id })).resolves.toBe(JobStatus.Success);

      expect(mocks.asset.unlockProperties).toHaveBeenCalledWith(asset.id, ['rating'], undefined, expect.any(String));
    });

    it('writes numeric rating and unlocks rating property', async () => {
      const item = AssetFactory.from().file({ type: AssetFileType.Sidecar }).exif({ rating: 4 }).build();
      const { assetJob, metadata, asset } = mocks;
      assetJob.getLockedPropertiesForMetadataExtraction.mockResolvedValue(['rating']);
      assetJob.getForSidecarWriteJob.mockResolvedValue(getForSidecarWrite(item));

      await expect(sut.handleSidecarWrite({ id: item.id })).resolves.toBe(JobStatus.Success);
      expect(metadata.writeTags).toHaveBeenCalledWith(item.files[0].path, { Rating: 4 });
      expect(asset.unlockProperties).toHaveBeenCalledWith(item.id, ['rating'], undefined, expect.any(String));
    });

    it('keeps a typed place name locked after writing the sidecar (FL-36, V-24)', async () => {
      const asset = AssetFactory.from().file({ type: AssetFileType.Sidecar }).exif().build();
      asset.exifInfo.rating = 2;

      mocks.assetJob.getLockedPropertiesForMetadataExtraction.mockResolvedValue(['rating', 'city', 'state', 'country']);
      mocks.assetJob.getForSidecarWriteJob.mockResolvedValue(getForSidecarWrite(asset));
      await expect(sut.handleSidecarWrite({ id: asset.id })).resolves.toBe(JobStatus.Success);
      expect(mocks.metadata.writeTags).toHaveBeenCalledWith(asset.files[0].path, { Rating: 2 });
      expect(mocks.asset.unlockProperties).toHaveBeenCalledWith(asset.id, ['rating'], undefined, expect.any(String));
    });

    it('serializes null rating as 0 in the sidecar', async () => {
      const item = AssetFactory.from().file({ type: AssetFileType.Sidecar }).exif({ rating: null }).build();
      const { assetJob, metadata, asset } = mocks;
      assetJob.getLockedPropertiesForMetadataExtraction.mockResolvedValue(['rating']);
      assetJob.getForSidecarWriteJob.mockResolvedValue(getForSidecarWrite(item));

      await expect(sut.handleSidecarWrite({ id: item.id })).resolves.toBe(JobStatus.Success);
      expect(metadata.writeTags).toHaveBeenCalledWith(item.files[0].path, { Rating: 0 });
      expect(asset.unlockProperties).toHaveBeenCalledWith(item.id, ['rating'], undefined, expect.any(String));
    });

    it('should write non-canonical physical asset sidecars to an owner-scoped path', async () => {
      const asset = AssetFactory.from({
        id: 'duplicate-asset',
        ownerId: 'duplicate-owner',
        originalPath: '/path/to/master/IMG_123.jpg',
        physicalOriginalFileId: 'physical-file',
      })
        .file({ type: AssetFileType.Sidecar, path: '/path/to/master/IMG_123.jpg.xmp' })
        .exif({
          rating: 4,
          description: 'at the lake',
          dateTimeOriginal: new Date('2025-09-20T21:15:00.000Z'),
          timeZone: 'America/Edmonton',
          latitude: 51,
          longitude: -114,
          tags: null,
        })
        .build();
      const sidecarPath = StorageCore.getNestedPath(StorageFolder.Upload, asset.ownerId, `${asset.id}.xmp`);

      mocks.assetJob.getLockedPropertiesForMetadataExtraction.mockResolvedValue(['rating']);
      mocks.assetJob.getForSidecarWriteJob.mockResolvedValue(getForSidecarWrite(asset));
      mocks.physicalFile.isOriginalCanonical.mockResolvedValue(false);

      await expect(sut.handleSidecarWrite({ id: asset.id })).resolves.toBe(JobStatus.Success);

      // it never reads the original's sidecar, so its own carries every field, not only the edited one
      expect(mocks.metadata.writeTags).toHaveBeenCalledWith(sidecarPath, {
        Description: 'at the lake',
        ImageDescription: 'at the lake',
        DateTimeOriginal: '2025-09-20T15:15:00.000-06:00',
        GPSLatitude: 51,
        GPSLongitude: -114,
        Rating: 4,
        TagsList: null,
      });
      expect(mocks.asset.upsertFile).toHaveBeenCalledWith(
        {
          assetId: asset.id,
          type: AssetFileType.Sidecar,
          path: sidecarPath,
        },
        undefined,
      );
    });
  });

  describe('firstDateTime tag selection', () => {
    it.each([
      {
        label: 'skips date-only GPSDateStamp in favor of SonyDateTime2',
        input: { GPSDateStamp: '2023:08:08', SonyDateTime2: '2023:07:07 07:00:00' },
        expectedTag: 'SonyDateTime2',
        expectedIso: '2023-07-07T07:00:00',
      },
      {
        label: 'chooses SubSecDateTimeOriginal first when all candidate date tags are present',
        input: {
          SubSecDateTimeOriginal: '2023:01:01 01:00:00',
          SubSecCreateDate: '2023:02:02 02:00:00',
          SubSecMediaCreateDate: '2023:03:03 03:00:00',
          DateTimeOriginal: '2023:04:04 04:00:00',
          CreateDate: '2023:05:05 05:00:00',
          MediaCreateDate: '2023:06:06 06:00:00',
          CreationDate: '2023:07:07 07:00:00',
          DateTimeCreated: '2023:08:08 08:00:00',
          TimeCreated: '2023:09:09 09:00:00',
          GPSDateTime: '2023:10:10 10:00:00',
          DateTimeUTC: '2023:11:11 11:00:00',
          GPSDateStamp: '2023:12:12',
          SonyDateTime2: '2023:13:13 13:00:00',
          SourceImageCreateTime: '2023:14:14 14:00:00',
        },
        expectedTag: 'SubSecDateTimeOriginal',
        expectedIso: '2023-01-01T01:00:00',
      },
      {
        label: 'falls back to CreationDate when SubSec tags are absent',
        input: {
          CreationDate: '2023:07:07 07:00:00',
          DateTimeCreated: '2023:08:08 08:00:00',
          TimeCreated: '2023:09:09 09:00:00',
          GPSDateTime: '2023:10:10 10:00:00',
          DateTimeUTC: '2023:11:11 11:00:00',
          GPSDateStamp: '2023:12:12',
          SonyDateTime2: '2023:13:13 13:00:00',
        },
        expectedTag: 'CreationDate',
        expectedIso: '2023-07-07T07:00:00',
      },
      {
        label: 'skips malformed date strings until a valid timestamp is encountered',
        input: {
          TimeCreated: 'invalid-date',
          GPSDateTime: '2023:10:10 10:00:00',
          DateTimeUTC: 'also-invalid',
          SonyDateTime2: '2023:13:13 13:00:00',
        },
        expectedTag: 'GPSDateTime',
        expectedIso: '2023-10-10T10:00:00',
      },
    ])('$label', ({ input, expectedTag, expectedIso }) => {
      const picked = firstDateTime(input);
      expect(picked?.tag).toBe(expectedTag);
      expect(picked?.dateTime?.toISOString()).toBe(expectedIso);
    });

    it('ranks CreationDate ahead of CreateDate and preserves timezone offset', () => {
      const creationTag = '2025:05:24 18:26:20+02:00';
      const createTag = '2025:08:27 08:45:40';
      const picked = firstDateTime({ CreationDate: creationTag, CreateDate: createTag });
      expect(picked?.tag).toBe('CreationDate');
      expect(picked?.dateTime?.toDate()?.toISOString()).toBe('2025-05-24T16:26:20.000Z');
    });
  });
  describe('handleMetadataPostprocess', () => {
    it('starts no further work for an item of a library being removed (FL-683)', async () => {
      mocks.asset.getById.mockResolvedValue({ id: 'asset-id', ownerId: 'owner-id', libraryId: 'library-id' } as never);
      mocks.library.get.mockResolvedValue({ id: 'library-id', deletedAt: new Date() } as never);

      await expect(sut.handleMetadataPostprocess({ id: 'asset-id' })).resolves.toBe(JobStatus.Skipped);

      expect(mocks.library.get).toHaveBeenCalledWith('library-id', true);
      expect(mocks.event.emit).not.toHaveBeenCalledWith('AssetMetadataExtracted', expect.anything());
    });
  });
});
