import { BinaryField, ExifDateTime } from 'exiftool-vendored';
import { DateTime } from 'luxon';
import { randomBytes } from 'node:crypto';
import { Stats } from 'node:fs';
import { copyFile, mkdir, mkdtemp, open as fsOpen, readFile, rm, stat as fsStat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LockableProperty } from 'src/database.js';
import type { QueueExecution } from 'src/queue/types.js';
import { LANDMARK_ICON_PACK } from 'src/constants.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { defaults } from 'src/dtos/config.dto.js';
import {
  AssetFileType,
  AssetType,
  AssetVisibility,
  ChecksumAlgorithm,
  ExifOrientation,
  FrameleafEnvironment,
  FrameleafWorker,
  JobName,
  JobStatus,
  LibraryScope,
  SourceType,
  StorageFolder,
  UserMetadataKey,
} from 'src/enum.js';
import { queueExecution } from 'src/queue/context.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { ImmichTags, MetadataRepository } from 'src/repositories/metadata.repository.js';
import { MetadataService, firstDateTime } from 'src/services/metadata.service.js';
import { PHOTOGRAPHY_INTAKE_CREDITS_KEY } from 'src/utils/capture-details.js';
import { AssetFactory } from 'test/factories/asset.factory.js';
import { PersonGroupFactory } from 'test/factories/person-group.factory.js';
import { PersonFactory } from 'test/factories/person.factory.js';
import { lockedFixture } from 'test/fixtures/locked.stub.js';
import { videoInfoStub } from 'test/fixtures/media.stub.js';
import { tagStub } from 'test/fixtures/tag.stub.js';
import { getForMetadataExtraction, getForSidecarWrite } from 'test/mappers.js';
import { mockEnvData } from 'test/repositories/config.repository.mock.js';
import { factory, newUuid } from 'test/small.factory.js';
import { ServiceMocks, automock, newTestService } from 'test/utils.js';

const forSidecarJob = (
  asset: {
    id?: string;
    ownerId?: string;
    originalPath?: string;
    physicalOriginalFileId?: string | null;
    files?: { id: string; type: AssetFileType; path: string; physicalFileId?: string | null; isEdited: boolean }[];
  } = {},
) => {
  const files =
    asset.files?.map((file) => ({ ...file, physicalFileId: file.physicalFileId ?? null, renditionIdentity: null })) ??
    [];

  return {
    id: factory.uuid(),
    ownerId: factory.uuid(),
    originalPath: '/path/to/IMG_123.jpg',
    physicalOriginalFileId: null,
    ...asset,
    files,
  };
};

const makeFaceTags = (
  face: Partial<{ Name: string }> = {},
  orientation?: ImmichTags['Orientation'],
): Partial<ImmichTags> => ({
  Orientation: orientation,
  RegionInfo: {
    AppliedToDimensions: { W: 1000, H: 100, Unit: 'pixel' },
    RegionList: [
      {
        Type: 'face',
        Area: {
          X: 0.1,
          Y: 0.4,
          W: 0.2,
          H: 0.4,
          Unit: 'normalized',
        },
        ...face,
      },
    ],
  },
});

/** The stored location and place an asset's exif row has when nothing set them. */
const noPlace = { latitude: null, longitude: null, city: null, state: null, country: null, mediaKinds: null };

const emptyPackets = {
  totalDuration: 0,
  packetCount: 0,
  outputFrames: 0,
  keyframePts: [],
  keyframeAccDuration: [],
  keyframeOwnDuration: [],
};

describe(MetadataService.name, () => {
  let sut: MetadataService;
  let mocks: ServiceMocks;

  const mockReadTags = (exifData?: Partial<ImmichTags>, sidecarData?: Partial<ImmichTags>) => {
    mocks.metadata.readTags.mockReset();
    mocks.metadata.readTags.mockResolvedValueOnce(exifData ?? {});
    mocks.metadata.readTags.mockResolvedValueOnce(sidecarData ?? {});
  };

  beforeEach(() => {
    ({ sut, mocks } = newTestService(MetadataService));

    mockReadTags();
    mocks.assetJob.getLockedPropertiesForMetadataExtraction.mockResolvedValue([]);

    mocks.config.getWorker.mockReturnValue(FrameleafWorker.Microservices);
    mocks.map.setPlacesRestoring.mockResolvedValue();

    delete process.env.TZ;
  });

  afterEach(async () => {
    await sut.onShutdown();
  });

  it('should be defined', () => {
    expect(sut).toBeDefined();
  });

  describe('onBootstrapEvent', () => {
    beforeEach(() => {
      mocks.map.init.mockResolvedValue(false);
      mocks.map.installLandmarkIcons.mockResolvedValue(false);
    });

    it('should pause and resume queue during init', async () => {
      mocks.job.pause.mockResolvedValue();
      mocks.map.init.mockResolvedValue(false);
      mocks.job.resume.mockResolvedValue();

      await sut.onBootstrap();

      expect(mocks.job.pause).toHaveBeenCalledTimes(1);
      expect(mocks.map.init).toHaveBeenCalledTimes(1);
      expect(mocks.job.resume).toHaveBeenCalledTimes(1);
      expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.LandmarkInfer });
      // FL-402: nothing was put back, so the "putting place names back" notice comes down
      expect(mocks.map.setPlacesRestoring).toHaveBeenCalledWith(false);
    });

    it('should resume the queue when the place data step fails', async () => {
      mocks.map.init.mockRejectedValue(new Error('canceling statement due to statement timeout'));

      await expect(sut.onBootstrap()).rejects.toThrow('Metadata service init failed');

      expect(mocks.job.pause).toHaveBeenCalledTimes(1);
      expect(mocks.job.resume).toHaveBeenCalledTimes(1);
    });

    it('should re-match landmarks after a geodata import', async () => {
      mocks.map.init.mockResolvedValue(true);

      await sut.onBootstrap();

      expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.LandmarkMatchAll });
      // FL-402: the notice stays up until the re-match finishes
      expect(mocks.map.setPlacesRestoring).not.toHaveBeenCalled();
    });

    // FL-355: the brand icon pack is fetched whole, in the background, by a production server
    it('should fetch the landmark icon pack without waiting for it', async () => {
      let finish = () => {};
      mocks.map.installLandmarkIcons.mockReturnValue(new Promise((resolve) => (finish = () => resolve(true))));

      await sut.onBootstrap();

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

      await sut.onBootstrap();
      await settled();

      expect(mocks.map.installLandmarkIcons).not.toHaveBeenCalled();
    });

    it('should not fetch the landmark icon pack with reverse geocoding off', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ reverseGeocoding: { enabled: false } });

      await sut.onBootstrap();
      await settled();

      expect(mocks.map.installLandmarkIcons).not.toHaveBeenCalled();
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

  describe('onConfigInit', () => {
    it('should update metadata processing concurrency', () => {
      sut.onConfigInit({ newConfig: defaults });

      expect(mocks.metadata.setMaxConcurrency).toHaveBeenCalledWith(defaults.job.metadataExtraction.concurrency);
      expect(mocks.metadata.setMaxConcurrency).toHaveBeenCalledTimes(1);
    });
  });

  describe('onConfigUpdate', () => {
    it('should update metadata processing concurrency', () => {
      const newConfig = structuredClone(defaults);
      newConfig.job.metadataExtraction.concurrency = 10;

      sut.onConfigUpdate({ oldConfig: defaults, newConfig });

      expect(mocks.metadata.setMaxConcurrency).toHaveBeenCalledWith(newConfig.job.metadataExtraction.concurrency);
      expect(mocks.metadata.setMaxConcurrency).toHaveBeenCalledTimes(1);
    });
  });

  describe('handleQueueMetadataExtraction', () => {
    it('includes uninspected older images only behind the HDR processing gate', async () => {
      try {
        mocks.assetJob.selectionForMetadataExtraction.mockReturnValue({ selected: [] } as never);
        await sut.handleQueueMetadataExtraction({ force: false });
        expect(mocks.assetJob.selectionForMetadataExtraction).toHaveBeenCalledWith(false, true);
      } finally {
        vi.unstubAllEnvs();
      }
    });
    it('should queue metadata extraction for all assets without exif values', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.selectionForMetadataExtraction.mockReturnValue({ selected: [asset] } as never);

      await expect(sut.handleQueueMetadataExtraction({ force: false })).resolves.toBe(JobStatus.Success);
      expect(mocks.assetJob.selectionForMetadataExtraction).toHaveBeenCalledWith(false, true);
      expect(mocks.job.queueSelection).toHaveBeenCalledWith(
        JobName.AssetExtractMetadata,
        mocks.assetJob.selectionForMetadataExtraction.mock.results[0].value,
      );
    });

    it('should queue metadata extraction for all assets', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.selectionForMetadataExtraction.mockReturnValue({ selected: [asset] } as never);

      await expect(sut.handleQueueMetadataExtraction({ force: true })).resolves.toBe(JobStatus.Success);
      expect(mocks.assetJob.selectionForMetadataExtraction).toHaveBeenCalledWith(true, true);
      expect(mocks.job.queueSelection).toHaveBeenCalledWith(
        JobName.AssetExtractMetadata,
        mocks.assetJob.selectionForMetadataExtraction.mock.results[0].value,
      );
    });
  });

  describe('handleMetadataExtraction', () => {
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

    beforeEach(() => {
      const time = new Date('2022-01-01T00:00:00.000Z');
      const timeMs = time.valueOf();
      mocks.storage.stat.mockResolvedValue({
        size: 123_456,
        mtime: time,
        mtimeMs: timeMs,
        birthtimeMs: timeMs,
      } as Stats);
    });

    it('should handle an asset that could not be found', async () => {
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(void 0);

      await sut.handleMetadataExtraction({ id: 'non-existent' });

      expect(mocks.assetJob.getForMetadataExtraction).toHaveBeenCalledWith('non-existent');
      expect(mocks.asset.upsertExif).not.toHaveBeenCalled();
      expect(mocks.asset.update).not.toHaveBeenCalled();
    });

    it('should handle a date in a sidecar file', async () => {
      const originalDate = new Date('2023-11-21T16:13:17.517Z');
      const sidecarDate = new Date('2022-01-01T00:00:00.000Z');
      const asset = AssetFactory.from().file({ type: AssetFileType.Sidecar }).build();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags({ CreationDate: originalDate.toISOString() }, { CreationDate: sidecarDate.toISOString() });

      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.assetJob.getForMetadataExtraction).toHaveBeenCalledWith(asset.id);
      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({
          exif: expect.objectContaining({ dateTimeOriginal: sidecarDate }),
          lockedPropertiesBehavior: 'skip',
        }),
      );
      expect(mocks.asset.update).toHaveBeenCalledWith(
        expect.objectContaining({
          id: asset.id,
          duration: null,
          fileCreatedAt: sidecarDate,
          localDateTime: sidecarDate,
        }),
      );
    });

    it('should take the file modification date when missing exif and earlier than creation date', async () => {
      const fileCreatedAt = new Date('2022-01-01T00:00:00.000Z');
      const fileModifiedAt = new Date('2021-01-01T00:00:00.000Z');
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.storage.stat.mockResolvedValue({
        size: 123_456,
        mtime: fileModifiedAt,
        mtimeMs: fileModifiedAt.valueOf(),
        birthtimeMs: fileCreatedAt.valueOf(),
      } as Stats);
      mockReadTags();

      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.assetJob.getForMetadataExtraction).toHaveBeenCalledWith(asset.id);
      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({
          exif: expect.objectContaining({ dateTimeOriginal: fileModifiedAt }),
          lockedPropertiesBehavior: 'skip',
        }),
      );
      expect(mocks.asset.update).toHaveBeenCalledWith({
        id: asset.id,
        duration: null,
        fileCreatedAt: fileModifiedAt,
        fileModifiedAt,
        localDateTime: fileModifiedAt,
        width: null,
        height: null,
      });
    });

    it('should take the file creation date when missing exif and earlier than modification date', async () => {
      const fileCreatedAt = new Date('2021-01-01T00:00:00.000Z');
      const fileModifiedAt = new Date('2022-01-01T00:00:00.000Z');
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.storage.stat.mockResolvedValue({
        size: 123_456,
        mtime: fileModifiedAt,
        mtimeMs: fileModifiedAt.valueOf(),
        birthtimeMs: fileCreatedAt.valueOf(),
      } as Stats);
      mockReadTags();

      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.assetJob.getForMetadataExtraction).toHaveBeenCalledWith(asset.id);
      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({
          exif: expect.objectContaining({ dateTimeOriginal: fileCreatedAt }),
          lockedPropertiesBehavior: 'skip',
        }),
      );
      expect(mocks.asset.update).toHaveBeenCalledWith({
        id: asset.id,
        duration: null,
        fileCreatedAt,
        fileModifiedAt,
        localDateTime: fileCreatedAt,
        width: null,
        height: null,
      });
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

    it('should determine dateTimeOriginal regardless of the server time zone', async () => {
      process.env.TZ = 'America/Los_Angeles';
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags({ DateTimeOriginal: '2022:01:01 00:00:00' });

      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({
          exif: expect.objectContaining({
            dateTimeOriginal: new Date('2022-01-01T00:00:00.000Z'),
          }),
          lockedPropertiesBehavior: 'skip',
        }),
      );

      expect(mocks.asset.update).toHaveBeenCalledWith(
        expect.objectContaining({
          localDateTime: new Date('2022-01-01T00:00:00.000Z'),
        }),
      );
    });

    it('should handle lists of numbers', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.storage.stat.mockResolvedValue({
        size: 123_456,
        mtime: asset.fileModifiedAt,
        mtimeMs: asset.fileModifiedAt.valueOf(),
        birthtimeMs: asset.fileCreatedAt.valueOf(),
      } as Stats);
      mockReadTags({ ISO: [160] });

      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.assetJob.getForMetadataExtraction).toHaveBeenCalledWith(asset.id);
      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({
          exif: expect.objectContaining({ iso: 160 }),
          lockedPropertiesBehavior: 'skip',
        }),
      );
      expect(mocks.asset.update).toHaveBeenCalledWith({
        id: asset.id,
        duration: null,
        fileCreatedAt: asset.fileCreatedAt,
        fileModifiedAt: asset.fileModifiedAt,
        localDateTime: asset.fileCreatedAt,
        width: null,
        height: null,
      });
    });

    it('should not delete latituide and longitude without reverse geocode', async () => {
      // regression test for issue 17511
      const asset = AssetFactory.from().exif().build();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.systemMetadata.get.mockResolvedValue({ reverseGeocoding: { enabled: false } });
      mocks.storage.stat.mockResolvedValue({
        size: 123_456,
        mtime: asset.fileModifiedAt,
        mtimeMs: asset.fileModifiedAt.valueOf(),
        birthtimeMs: asset.fileCreatedAt.valueOf(),
      } as Stats);
      mockReadTags({
        GPSLatitude: asset.exifInfo.latitude!,
        GPSLongitude: asset.exifInfo.longitude!,
      });

      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.assetJob.getForMetadataExtraction).toHaveBeenCalledWith(asset.id);
      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({
          exif: expect.objectContaining({ city: null, state: null, country: null }),
          lockedPropertiesBehavior: 'skip',
        }),
      );
      expect(mocks.asset.update).toHaveBeenCalledWith({
        id: asset.id,
        duration: null,
        fileCreatedAt: asset.fileCreatedAt,
        fileModifiedAt: asset.fileModifiedAt,
        localDateTime: asset.fileCreatedAt,
        width: null,
        height: null,
      });
    });

    it('should apply reverse geocoding', async () => {
      const asset = AssetFactory.from().exif({ latitude: 10, longitude: 20 }).build();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.systemMetadata.get.mockResolvedValue({ reverseGeocoding: { enabled: true } });
      mocks.map.reverseGeocode.mockResolvedValue({ city: 'City', state: 'State', country: 'Country' });
      mocks.storage.stat.mockResolvedValue({
        size: 123_456,
        mtime: asset.fileModifiedAt,
        mtimeMs: asset.fileModifiedAt.valueOf(),
        birthtimeMs: asset.fileCreatedAt.valueOf(),
      } as Stats);
      mockReadTags({ GPSLatitude: 10, GPSLongitude: 20 });

      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.assetJob.getForMetadataExtraction).toHaveBeenCalledWith(asset.id);
      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({
          exif: expect.objectContaining({ city: 'City', state: 'State', country: 'Country' }),
          lockedPropertiesBehavior: 'skip',
        }),
      );
      expect(mocks.asset.update).toHaveBeenCalledWith({
        id: asset.id,
        duration: null,
        fileCreatedAt: asset.fileCreatedAt,
        fileModifiedAt: asset.fileModifiedAt,
        localDateTime: asset.fileCreatedAt,
        width: null,
        height: null,
      });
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

    it('should discard latitude and longitude on null island', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags({
        GPSLatitude: 0,
        GPSLongitude: 0,
      });

      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.assetJob.getForMetadataExtraction).toHaveBeenCalledWith(asset.id);
      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({
          exif: expect.objectContaining({ latitude: null, longitude: null }),
          lockedPropertiesBehavior: 'skip',
        }),
      );
    });

    it('should extract tags from TagsList', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.asset.getForMetadataExtractionTags.mockResolvedValue({
        ...noPlace,
        tags: ['Parent'],
        timeZone: null,
        updateId: '00000000-0000-0000-0000-000000000001',
      });
      mockReadTags({ TagsList: ['Parent'] });
      mocks.tag.upsertValue.mockResolvedValue(tagStub.parentUpsert);

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.tag.upsertValue).toHaveBeenCalledWith({ userId: asset.ownerId, value: 'Parent', parent: undefined });
    });

    it('should extract hierarchy from TagsList', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.asset.getForMetadataExtractionTags.mockResolvedValue({
        ...noPlace,
        tags: ['Parent/Child'],
        timeZone: null,
        updateId: '00000000-0000-0000-0000-000000000001',
      });
      mockReadTags({ TagsList: ['Parent/Child'] });
      mocks.tag.upsertValue.mockResolvedValueOnce(tagStub.parentUpsert);
      mocks.tag.upsertValue.mockResolvedValueOnce(tagStub.childUpsert);

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.tag.upsertValue).toHaveBeenNthCalledWith(1, {
        userId: asset.ownerId,
        value: 'Parent',
        parentId: undefined,
      });
      expect(mocks.tag.upsertValue).toHaveBeenNthCalledWith(2, {
        userId: asset.ownerId,
        value: 'Parent/Child',
        parentId: 'tag-parent',
      });
    });

    it('should extract tags from Keywords as a string', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.asset.getForMetadataExtractionTags.mockResolvedValue({
        ...noPlace,
        tags: ['Parent'],
        timeZone: null,
        updateId: '00000000-0000-0000-0000-000000000001',
      });
      mockReadTags({ Keywords: 'Parent' });
      mocks.tag.upsertValue.mockResolvedValue(tagStub.parentUpsert);

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.tag.upsertValue).toHaveBeenCalledWith({ userId: asset.ownerId, value: 'Parent', parent: undefined });
    });

    it('should extract tags from Keywords as a list', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.asset.getForMetadataExtractionTags.mockResolvedValue({
        ...noPlace,
        tags: ['Parent'],
        timeZone: null,
        updateId: '00000000-0000-0000-0000-000000000001',
      });
      mockReadTags({ Keywords: ['Parent'] });
      mocks.tag.upsertValue.mockResolvedValue(tagStub.parentUpsert);

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.tag.upsertValue).toHaveBeenCalledWith({ userId: asset.ownerId, value: 'Parent', parent: undefined });
    });

    it('should extract tags from Keywords as a list with a number', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.asset.getForMetadataExtractionTags.mockResolvedValue({
        ...noPlace,
        tags: ['Parent', '2024'],
        timeZone: null,
        updateId: '00000000-0000-0000-0000-000000000001',
      });
      mockReadTags({ Keywords: ['Parent', 2024] });
      mocks.tag.upsertValue.mockResolvedValue(tagStub.parentUpsert);

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.tag.upsertValue).toHaveBeenCalledWith({ userId: asset.ownerId, value: 'Parent', parent: undefined });
      expect(mocks.tag.upsertValue).toHaveBeenCalledWith({ userId: asset.ownerId, value: '2024', parent: undefined });
    });

    it('should extract hierarchal tags from Keywords', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.asset.getForMetadataExtractionTags.mockResolvedValue({
        ...noPlace,
        tags: ['Parent/Child'],
        timeZone: null,
        updateId: '00000000-0000-0000-0000-000000000001',
      });
      mockReadTags({ Keywords: 'Parent/Child' });
      mocks.tag.upsertValue.mockResolvedValue(tagStub.parentUpsert);

      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.tag.upsertValue).toHaveBeenNthCalledWith(1, {
        userId: asset.ownerId,
        value: 'Parent',
        parentId: undefined,
      });
      expect(mocks.tag.upsertValue).toHaveBeenNthCalledWith(2, {
        userId: asset.ownerId,
        value: 'Parent/Child',
        parentId: 'tag-parent',
      });
    });

    it('should ignore Keywords when TagsList is present', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.asset.getForMetadataExtractionTags.mockResolvedValue({
        ...noPlace,
        tags: ['Parent/Child', 'Child'],
        timeZone: null,
        updateId: '00000000-0000-0000-0000-000000000001',
      });
      mockReadTags({ Keywords: 'Child', TagsList: ['Parent/Child'] });
      mocks.tag.upsertValue.mockResolvedValue(tagStub.parentUpsert);

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.tag.upsertValue).toHaveBeenNthCalledWith(2, {
        userId: asset.ownerId,
        value: 'Parent',
        parentId: undefined,
      });
      expect(mocks.tag.upsertValue).toHaveBeenNthCalledWith(3, {
        userId: asset.ownerId,
        value: 'Parent/Child',
        parentId: 'tag-parent',
      });
    });

    it('should extract hierarchy from HierarchicalSubject', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.asset.getForMetadataExtractionTags.mockResolvedValue({
        ...noPlace,
        tags: ['Parent/Child', 'TagA'],
        timeZone: null,
        updateId: '00000000-0000-0000-0000-000000000001',
      });
      mockReadTags({ HierarchicalSubject: ['Parent|Child', 'TagA'] });
      mocks.tag.upsertValue.mockResolvedValueOnce(tagStub.parentUpsert);
      mocks.tag.upsertValue.mockResolvedValueOnce(tagStub.childUpsert);
      mocks.tag.upsertValue.mockResolvedValueOnce({ ...tagStub.parentUpsert, id: 'tag-a', value: 'TagA' });

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.tag.upsertValue).toHaveBeenNthCalledWith(1, {
        userId: asset.ownerId,
        value: 'Parent',
        parentId: undefined,
      });
      expect(mocks.tag.upsertValue).toHaveBeenNthCalledWith(2, {
        userId: asset.ownerId,
        value: 'Parent/Child',
        parentId: 'tag-parent',
      });
      expect(mocks.tag.upsertValue).toHaveBeenNthCalledWith(3, {
        userId: asset.ownerId,
        value: 'TagA',
        parent: undefined,
      });
    });

    it.each([
      { tags: { HierarchicalSubject: ['A/B|C/D', '|A||B|', 2024] }, expected: ['A|B/C|D', '/A//B/', '2024'] },
      { tags: { TagsList: [], HierarchicalSubject: ['ignored'], Keywords: ['ignored'] }, expected: [] },
      { tags: { HierarchicalSubject: [], Keywords: ['ignored'] }, expected: [] },
    ])('preserves raw hierarchy delimiters and empty-list precedence: $tags', async ({ tags, expected }) => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.asset.getForMetadataExtractionTags.mockResolvedValue({
        ...noPlace,
        tags: expected,
        timeZone: null,
        updateId: 'fixture',
      });
      mocks.tag.upsertValue.mockResolvedValue(tagStub.parentUpsert);
      mockReadTags(tags);
      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({
          exif: expect.objectContaining({ tags: expected.length > 0 ? expected : null }),
        }),
      );
    });

    it('should extract tags from HierarchicalSubject as a list with a number', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.asset.getForMetadataExtractionTags.mockResolvedValue({
        ...noPlace,
        tags: ['Parent', '2024'],
        timeZone: null,
        updateId: '00000000-0000-0000-0000-000000000001',
      });
      mockReadTags({ HierarchicalSubject: ['Parent', 2024] });
      mocks.tag.upsertValue.mockResolvedValue(tagStub.parentUpsert);

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.tag.upsertValue).toHaveBeenCalledWith({ userId: asset.ownerId, value: 'Parent', parent: undefined });
      expect(mocks.tag.upsertValue).toHaveBeenCalledWith({ userId: asset.ownerId, value: '2024', parent: undefined });
    });

    it('should extract ignore / characters in a HierarchicalSubject tag', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.asset.getForMetadataExtractionTags.mockResolvedValue({
        ...noPlace,
        tags: ['Mom|Dad'],
        timeZone: null,
        updateId: '00000000-0000-0000-0000-000000000001',
      });
      mockReadTags({ HierarchicalSubject: ['Mom/Dad'] });
      mocks.tag.upsertValue.mockResolvedValueOnce(tagStub.parentUpsert);

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.tag.upsertValue).toHaveBeenCalledWith({
        userId: asset.ownerId,
        value: 'Mom|Dad',
        parent: undefined,
      });
    });

    it('should ignore HierarchicalSubject when TagsList is present', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.asset.getForMetadataExtractionTags.mockResolvedValue({
        ...noPlace,
        tags: ['Parent/Child', 'Parent2/Child2'],
        timeZone: null,
        updateId: '00000000-0000-0000-0000-000000000001',
      });
      mockReadTags({ HierarchicalSubject: ['Parent2|Child2'], TagsList: ['Parent/Child'] });
      mocks.tag.upsertValue.mockResolvedValue(tagStub.parentUpsert);

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.tag.upsertValue).toHaveBeenNthCalledWith(1, {
        userId: asset.ownerId,
        value: 'Parent',
        parentId: undefined,
      });
      expect(mocks.tag.upsertValue).toHaveBeenNthCalledWith(2, {
        userId: asset.ownerId,
        value: 'Parent/Child',
        parentId: 'tag-parent',
      });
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
        return Promise.resolve();
      });
      mockReadTags({ TagsList: ['Kept'] });
      mocks.tag.upsertValue.mockResolvedValue(tagStub.parentUpsert);

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.tag.removeAssetTagValues).toHaveBeenCalledWith(asset.id, asset.ownerId, ['Parent/Child']);
      expect(mocks.tag.upsertAssetIds).toHaveBeenCalledWith([{ tagId: tagStub.parentUpsert.id, assetId: asset.id }]);
      expect(mocks.tag.replaceAssetTags).not.toHaveBeenCalled();
    });

    it('should keep a tag added while the file was read', async () => {
      // A tag added through the API is on the asset but was never in the file's list, so the
      // extraction that races it has nothing of its own to remove.
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags({});

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.tag.removeAssetTagValues).toHaveBeenCalledWith(asset.id, asset.ownerId, []);
      expect(mocks.tag.upsertAssetIds).toHaveBeenCalledWith([]);
      expect(mocks.tag.replaceAssetTags).not.toHaveBeenCalled();
    });

    it('should not apply motion photos if asset is video', async () => {
      const asset = AssetFactory.create({ type: AssetType.Video });
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.media.probe.mockResolvedValue(videoInfoStub.matroskaContainer);

      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.assetJob.getForMetadataExtraction).toHaveBeenCalledWith(asset.id);
      expect(mocks.storage.createOrOverwriteFile).not.toHaveBeenCalled();
      expect(mocks.job.queue).not.toHaveBeenCalled();
      expect(mocks.job.queueAll).not.toHaveBeenCalled();
      expect(mocks.asset.update).not.toHaveBeenCalledWith(
        expect.objectContaining({ assetType: AssetType.Video, visibility: AssetVisibility.Hidden }),
      );
    });

    it('should handle an invalid Directory Item', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags({
        MotionPhoto: 1,
        ContainerDirectory: [{ Foo: 100 }],
      });

      await sut.handleMetadataExtraction({ id: asset.id });
    });

    it('should extract the correct video orientation', async () => {
      const asset = AssetFactory.create({ type: AssetType.Video });
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.media.probe.mockResolvedValue(videoInfoStub.videoStreamVertical2160p);
      mockReadTags({});

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.assetJob.getForMetadataExtraction).toHaveBeenCalledWith(asset.id);
      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({
          exif: expect.objectContaining({ orientation: ExifOrientation.Rotate270CW.toString() }),
          lockedPropertiesBehavior: 'skip',
        }),
      );
    });

    it('should persist CICP smallints and profile/level for HDR10 video', async () => {
      const asset = AssetFactory.create({ type: AssetType.Video });
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.media.probe.mockResolvedValue(videoInfoStub.videoStreamHDR10);
      mocks.media.probePackets.mockResolvedValue(emptyPackets);
      mockReadTags({});

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({
          exif: expect.objectContaining({ fps: 59.94 }),
          video: expect.objectContaining({
            codecName: 'hevc',
            profile: 2,
            level: 153,
            pixelFormat: 'yuv420p10le',
            colorPrimaries: 9,
            colorTransfer: 16,
            colorMatrix: 9,
            dvProfile: null,
          }),
        }),
      );
    });

    it('should persist Dolby Vision fields', async () => {
      const asset = AssetFactory.create({ type: AssetType.Video });
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.media.probe.mockResolvedValue(videoInfoStub.videoStreamDolbyVision);
      mocks.media.probePackets.mockResolvedValue(emptyPackets);
      mockReadTags({});

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({
          video: expect.objectContaining({
            dvProfile: 8,
            dvLevel: 10,
            dvBlSignalCompatibilityId: 4,
            colorTransfer: 18, // ARIB_STD_B67
          }),
        }),
      );
    });

    it('should persist packet-derived HLS fields', async () => {
      const asset = AssetFactory.create({ type: AssetType.Video });
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.media.probe.mockResolvedValue(videoInfoStub.videoStreamHDR10);
      mocks.media.probePackets.mockResolvedValue({
        totalDuration: 12_080,
        packetCount: 1148,
        outputFrames: 1149,
        keyframePts: [-590, 10, 611, 1211],
        keyframeAccDuration: [10, 610, 6110, 12_080],
        keyframeOwnDuration: [10, 10, 10, 10],
      });
      mockReadTags({});

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({
          video: expect.objectContaining({ timeBase: 600 }),
          keyframes: expect.objectContaining({
            totalDuration: 12_080,
            packetCount: 1148,
            outputFrames: 1149,
            pts: [-590, 10, 611, 1211],
            accDuration: [10, 610, 6110, 12_080],
            ownDuration: [10, 10, 10, 10],
          }),
        }),
      );
    });

    it('should omit the keyframe row when the probe returns no keyframes', async () => {
      const asset = AssetFactory.create({ type: AssetType.Video });
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.media.probe.mockResolvedValue(videoInfoStub.videoStreamHDR10);
      mocks.media.probePackets.mockResolvedValue(emptyPackets);
      mockReadTags({});

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.not.objectContaining({ keyframes: expect.anything() }),
      );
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

    it('should prefer ffprobe frameRate over exiftool VideoFrameRate', async () => {
      const asset = AssetFactory.create({ type: AssetType.Video });
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.media.probe.mockResolvedValue(videoInfoStub.videoStreamHDR10);
      mocks.media.probePackets.mockResolvedValue(emptyPackets);
      mockReadTags({ VideoFrameRate: '30' });

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({
          exif: expect.objectContaining({ fps: 59.94 }),
          lockedPropertiesBehavior: 'skip',
        }),
      );
    });

    it('should not insert audio/video/keyframe rows for image assets', async () => {
      const asset = AssetFactory.create({ type: AssetType.Image });
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags({});

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.media.probe).not.toHaveBeenCalled();
      expect(mocks.media.probePackets).not.toHaveBeenCalled();
      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.not.objectContaining({
          audio: expect.anything(),
          video: expect.anything(),
          keyframes: expect.anything(),
        }),
      );
    });

    it('should extract the MotionPhotoVideo tag from Samsung HEIC motion photos', async () => {
      const asset = AssetFactory.create();
      const motionAsset = AssetFactory.create({ type: AssetType.Video, visibility: AssetVisibility.Hidden });
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.storage.stat.mockResolvedValue({
        size: 123_456,
        mtime: asset.fileModifiedAt,
        mtimeMs: asset.fileModifiedAt.valueOf(),
        birthtimeMs: asset.fileCreatedAt.valueOf(),
      } as Stats);
      mockReadTags({
        Directory: 'foo/bar/',
        MotionPhoto: 1,
        MotionPhotoVideo: new BinaryField(0, ''),
        // The below two are included to ensure that the MotionPhotoVideo tag is extracted
        // instead of the EmbeddedVideoFile, since HEIC MotionPhotos include both
        EmbeddedVideoFile: new BinaryField(0, ''),
        EmbeddedVideoType: 'MotionPhoto_Data',
      });
      mocks.crypto.hashSha1.mockReturnValue(randomBytes(512));
      mocks.asset.create.mockResolvedValue(motionAsset);
      mocks.crypto.randomUUID.mockReturnValue(motionAsset.id);
      const video = randomBytes(512);
      mocks.metadata.extractBinaryTag.mockResolvedValue(video);

      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.metadata.extractBinaryTag).toHaveBeenCalledWith(asset.originalPath, 'MotionPhotoVideo');
      expect(mocks.assetJob.getForMetadataExtraction).toHaveBeenCalledWith(asset.id);
      expect(mocks.asset.create).toHaveBeenCalledWith({
        checksum: expect.any(Buffer),
        checksumAlgorithm: ChecksumAlgorithm.sha1File,
        fileCreatedAt: asset.fileCreatedAt,
        fileModifiedAt: asset.fileModifiedAt,
        id: motionAsset.id,
        visibility: AssetVisibility.Hidden,
        libraryId: asset.libraryId,
        localDateTime: asset.fileCreatedAt,
        originalFileName: `IMG_${asset.id}.mp4`,
        originalPath: expect.stringContaining(`${motionAsset.id}-MP.mp4`),
        ownerId: asset.ownerId,
        type: AssetType.Video,
      });
      expect(mocks.user.updateUsage).toHaveBeenCalledWith(asset.ownerId, 512);
      expect(mocks.storage.createFile).toHaveBeenCalledWith(expect.stringContaining(`${motionAsset.id}-MP.mp4`), video);
      expect(mocks.asset.update).toHaveBeenCalledWith({
        id: asset.id,
        livePhotoVideoId: motionAsset.id,
      });
      expect(mocks.asset.update).toHaveBeenCalledTimes(3);
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.AssetExtractMetadata,
        data: { id: motionAsset.id, source: 'motion-photo' },
      });
      expect(mocks.job.queue).not.toHaveBeenCalledWith(expect.objectContaining({ name: JobName.AssetEncodeVideo }));
      expect(mocks.job.queueAll).not.toHaveBeenCalled();
    });

    it('should extract the EmbeddedVideo tag from Samsung JPEG motion photos', async () => {
      const asset = AssetFactory.create();
      const motionAsset = AssetFactory.create({ type: AssetType.Video, visibility: AssetVisibility.Hidden });
      mocks.storage.stat.mockResolvedValue({
        size: 123_456,
        mtime: asset.fileModifiedAt,
        mtimeMs: asset.fileModifiedAt.valueOf(),
        birthtimeMs: asset.fileCreatedAt.valueOf(),
      } as Stats);
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags({
        Directory: 'foo/bar/',
        EmbeddedVideoFile: new BinaryField(0, ''),
        EmbeddedVideoType: 'MotionPhoto_Data',
        MotionPhoto: 1,
      });
      mocks.crypto.hashSha1.mockReturnValue(randomBytes(512));
      mocks.asset.create.mockResolvedValue(motionAsset);
      mocks.crypto.randomUUID.mockReturnValue(motionAsset.id);
      const video = randomBytes(512);
      mocks.metadata.extractBinaryTag.mockResolvedValue(video);

      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.metadata.extractBinaryTag).toHaveBeenCalledWith(asset.originalPath, 'EmbeddedVideoFile');
      expect(mocks.assetJob.getForMetadataExtraction).toHaveBeenCalledWith(asset.id);
      expect(mocks.asset.create).toHaveBeenCalledWith({
        checksum: expect.any(Buffer),
        checksumAlgorithm: ChecksumAlgorithm.sha1File,
        fileCreatedAt: asset.fileCreatedAt,
        fileModifiedAt: asset.fileModifiedAt,
        id: motionAsset.id,
        visibility: AssetVisibility.Hidden,
        libraryId: asset.libraryId,
        localDateTime: asset.fileCreatedAt,
        originalFileName: `IMG_${asset.id}.mp4`,
        originalPath: expect.stringContaining(`${motionAsset.id}-MP.mp4`),
        ownerId: asset.ownerId,
        type: AssetType.Video,
      });
      expect(mocks.user.updateUsage).toHaveBeenCalledWith(asset.ownerId, 512);
      expect(mocks.storage.createFile).toHaveBeenCalledWith(expect.stringContaining(`${motionAsset.id}-MP.mp4`), video);
      expect(mocks.asset.update).toHaveBeenCalledWith({
        id: asset.id,
        livePhotoVideoId: motionAsset.id,
      });
      expect(mocks.asset.update).toHaveBeenCalledTimes(3);
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.AssetExtractMetadata,
        data: { id: motionAsset.id, source: 'motion-photo' },
      });
      expect(mocks.job.queue).not.toHaveBeenCalledWith(expect.objectContaining({ name: JobName.AssetEncodeVideo }));
      expect(mocks.job.queueAll).not.toHaveBeenCalled();
    });

    it('should extract the motion photo video from the XMP directory entry ', async () => {
      const asset = AssetFactory.create();
      const motionAsset = AssetFactory.create({ type: AssetType.Video, visibility: AssetVisibility.Hidden });
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.storage.stat.mockResolvedValue({
        size: 123_456,
        mtime: asset.fileModifiedAt,
        mtimeMs: asset.fileModifiedAt.valueOf(),
        birthtimeMs: asset.fileCreatedAt.valueOf(),
      } as Stats);
      mockReadTags({
        Directory: 'foo/bar/',
        MotionPhoto: 1,
        MicroVideo: 1,
        MicroVideoOffset: 1,
      });
      mocks.crypto.hashSha1.mockReturnValue(randomBytes(512));
      mocks.asset.create.mockResolvedValue(motionAsset);
      mocks.crypto.randomUUID.mockReturnValue(motionAsset.id);
      const video = randomBytes(512);
      mocks.storage.readFile.mockResolvedValue(video);

      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.assetJob.getForMetadataExtraction).toHaveBeenCalledWith(asset.id);
      expect(mocks.storage.readFile).toHaveBeenCalledWith(asset.originalPath, expect.any(Object));
      expect(mocks.asset.create).toHaveBeenCalledWith({
        checksum: expect.any(Buffer),
        checksumAlgorithm: ChecksumAlgorithm.sha1File,
        fileCreatedAt: asset.fileCreatedAt,
        fileModifiedAt: asset.fileModifiedAt,
        id: motionAsset.id,
        visibility: AssetVisibility.Hidden,
        libraryId: asset.libraryId,
        localDateTime: asset.fileCreatedAt,
        originalFileName: `IMG_${asset.id}.mp4`,
        originalPath: expect.stringContaining(`${motionAsset.id}-MP.mp4`),
        ownerId: asset.ownerId,
        type: AssetType.Video,
      });
      expect(mocks.user.updateUsage).toHaveBeenCalledWith(asset.ownerId, 512);
      expect(mocks.storage.createFile).toHaveBeenCalledWith(expect.stringContaining(`${motionAsset.id}-MP.mp4`), video);
      expect(mocks.asset.update).toHaveBeenCalledWith({
        id: asset.id,
        livePhotoVideoId: motionAsset.id,
      });
      expect(mocks.asset.update).toHaveBeenCalledTimes(3);
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.AssetExtractMetadata,
        data: { id: motionAsset.id, source: 'motion-photo' },
      });
      expect(mocks.job.queue).not.toHaveBeenCalledWith(expect.objectContaining({ name: JobName.AssetEncodeVideo }));
      expect(mocks.job.queueAll).not.toHaveBeenCalled();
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

    it('should delete old motion photo video assets if they do not match what is extracted', async () => {
      const motionAsset = AssetFactory.create({ type: AssetType.Video, visibility: AssetVisibility.Hidden });
      const asset = AssetFactory.create({ livePhotoVideoId: motionAsset.id });
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags({
        Directory: 'foo/bar/',
        MotionPhoto: 1,
        MicroVideo: 1,
        MicroVideoOffset: 1,
      });
      mocks.crypto.hashSha1.mockReturnValue(randomBytes(512));
      mocks.asset.create.mockResolvedValue(AssetFactory.create({ type: AssetType.Video }));
      const video = randomBytes(512);
      mocks.storage.readFile.mockResolvedValue(video);

      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.job.queue).toHaveBeenNthCalledWith(1, {
        name: JobName.AssetDelete,
        data: { id: asset.livePhotoVideoId, deleteOnDisk: true },
      });
    });

    it('should not create a new motion photo video asset if the hash of the extracted video matches an existing asset', async () => {
      const motionAsset = AssetFactory.create({ type: AssetType.Video, visibility: AssetVisibility.Hidden });
      const asset = AssetFactory.create({ livePhotoVideoId: motionAsset.id });
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags({
        Directory: 'foo/bar/',
        MotionPhoto: 1,
        MicroVideo: 1,
        MicroVideoOffset: 1,
      });
      mocks.crypto.hashSha1.mockReturnValue(randomBytes(512));
      mocks.asset.getByChecksum.mockResolvedValue(motionAsset);
      mocks.storage.checkFileExists.mockResolvedValue(true);
      const video = randomBytes(512);
      mocks.storage.readFile.mockResolvedValue(video);
      mocks.storage.checkFileExists.mockResolvedValue(true);

      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.asset.create).not.toHaveBeenCalled();
      expect(mocks.storage.createOrOverwriteFile).not.toHaveBeenCalled();
      // The still asset gets saved by handleMetadataExtraction, but not the video
      expect(mocks.asset.update).toHaveBeenCalledTimes(1);
      expect(mocks.job.queue).not.toHaveBeenCalled();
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

    it('should link and hide motion video asset to still asset if the hash of the extracted video matches an existing asset', async () => {
      const motionAsset = AssetFactory.create({ type: AssetType.Video });
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags({
        Directory: 'foo/bar/',
        MotionPhoto: 1,
        MicroVideo: 1,
        MicroVideoOffset: 1,
      });
      mocks.crypto.hashSha1.mockReturnValue(randomBytes(512));
      mocks.asset.getByChecksum.mockResolvedValue(motionAsset);
      mocks.storage.checkFileExists.mockResolvedValue(true);
      const video = randomBytes(512);
      mocks.storage.readFile.mockResolvedValue(video);

      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.asset.update).toHaveBeenCalledWith({
        id: motionAsset.id,
        visibility: AssetVisibility.Hidden,
      });
      expect(mocks.asset.update).toHaveBeenCalledWith({
        id: asset.id,
        livePhotoVideoId: motionAsset.id,
      });
      expect(mocks.asset.update).toHaveBeenCalledTimes(3);
    });

    it('should not update storage usage if motion photo is external', async () => {
      const motionAsset = AssetFactory.create({ type: AssetType.Video, visibility: AssetVisibility.Hidden });
      const asset = AssetFactory.create({ isExternal: true });
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags({
        Directory: 'foo/bar/',
        MotionPhoto: 1,
        MicroVideo: 1,
        MicroVideoOffset: 1,
      });
      mocks.crypto.hashSha1.mockReturnValue(randomBytes(512));
      mocks.asset.create.mockResolvedValue(motionAsset);
      const video = randomBytes(512);
      mocks.storage.readFile.mockResolvedValue(video);

      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.user.updateUsage).not.toHaveBeenCalled();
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

    it('should save all metadata', async () => {
      const dateForTest = new Date('1970-01-01T00:00:00.000-11:30');
      const asset = AssetFactory.create();

      const tags: ImmichTags = {
        BitsPerSample: 1,
        ComponentBitDepth: 1,
        ImagePixelDepth: '1',
        BitDepth: 1,
        ColorBitDepth: 1,
        ColorSpace: '1',
        DateTimeOriginal: ExifDateTime.fromISO(dateForTest.toISOString()),
        ExposureTime: '100ms',
        FocalLength: 20,
        ImageDescription: 'test description',
        ISO: 100,
        LensModel: 'test lens',
        MediaGroupUUID: 'livePhoto',
        Make: 'test-factory',
        Model: "'mockel'",
        ModifyDate: ExifDateTime.fromISO(dateForTest.toISOString()),
        Orientation: 0,
        ProfileDescription: 'extensive description',
        ProjectionType: 'equirectangular',
        zone: 'UTC-11:30',
        TagsList: ['parent/child'],
        Rating: 3,
      };

      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags(tags);

      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.assetJob.getForMetadataExtraction).toHaveBeenCalledWith(asset.id);
      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({
          exif: {
            assetId: asset.id,
            bitsPerSample: expect.any(Number),
            imageEncoding: {
              dynamicRange: 'unknown',
              gainMap: 'none',
              referenceWhite: 203,
              reconstructionAvailable: false,
              inspectionStatus: 'identified',
            },
            autoStackId: null,
            colorspace: tags.ColorSpace,
            dateTimeOriginal: dateForTest,
            description: tags.ImageDescription,
            exifImageHeight: null,
            exifImageWidth: null,
            exposureTime: tags.ExposureTime,
            fNumber: null,
            fileSizeInByte: 123_456,
            focalLength: tags.FocalLength,
            fps: null,
            iso: tags.ISO,
            latitude: null,
            lensModel: tags.LensModel,
            livePhotoCID: tags.MediaGroupUUID,
            longitude: null,
            gpsAccuracyM: null,
            make: tags.Make,
            model: tags.Model,
            modifyDate: expect.any(Date),
            orientation: tags.Orientation?.toString(),
            profileDescription: tags.ProfileDescription,
            projectionType: 'EQUIRECTANGULAR',
            timeZone: tags.zone,
            offsetTimeOriginal: null,
            offsetTime: null,
            rating: tags.Rating,
            country: null,
            state: null,
            city: null,
            tags: ['parent/child'],
            // FL-1196: nothing else was recorded, so every capture detail is empty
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
            // FL-1284: the equirectangular projection makes it a 360° photo
            mediaKinds: ['spherical'],
          },
          lockedPropertiesBehavior: 'skip',
        }),
      );
      expect(mocks.asset.update).toHaveBeenCalledWith(
        expect.objectContaining({
          id: asset.id,
          duration: null,
          fileCreatedAt: dateForTest,
          localDateTime: DateTime.fromISO('1970-01-01T00:00:00.000Z').toJSDate(),
        }),
      );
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
          return Promise.resolve([]);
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

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({ exif: expect.objectContaining({ timeZone: test.timeZone }) }),
      );
      const written = mocks.asset.update.mock.calls[0][0];
      expect(written).not.toHaveProperty('fileCreatedAt');
      expect(written.localDateTime).toEqual(new Date(test.local));
    });

    it('keeps a locked time zone over the one the file suggests', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.assetJob.getLockedPropertiesForMetadataExtraction.mockResolvedValue(['timeZone']);
      mocks.asset.getForMetadataExtractionTags.mockResolvedValue({
        ...noPlace,
        tags: null,
        updateId: 'revision',
        timeZone: 'America/Edmonton',
      });
      mockReadTags({
        DateTimeOriginal: ExifDateTime.fromISO('2026-06-21T16:56:00.000-06:00'),
        zone: 'America/Vancouver',
      });

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({
          exif: expect.objectContaining({
            dateTimeOriginal: new Date('2026-06-21T22:56:00.000Z'),
            timeZone: 'America/Edmonton',
          }),
        }),
      );
      expect(mocks.asset.update).toHaveBeenCalledWith(
        expect.objectContaining({ localDateTime: new Date('2026-06-21T16:56:00.000Z') }),
      );
    });

    it('should extract +00:00 timezone from raw value', async () => {
      // exiftool-vendored returns "no timezone" information even though "+00:00" might be set explicitly
      // https://github.com/photostructure/exiftool-vendored.js/issues/203

      // this only tests our assumptions of exiftool-vendored, demonstrating the issue
      const asset = AssetFactory.create();
      const someDate = '2024-09-01T00:00:00.000';
      expect(ExifDateTime.fromISO(someDate + 'Z')?.zone).toBe('UTC');
      expect(ExifDateTime.fromISO(someDate + '+00:00')?.zone).toBe('UTC'); // this is the issue, should be UTC+0
      expect(ExifDateTime.fromISO(someDate + '+04:00')?.zone).toBe('UTC+4');

      const tags: ImmichTags = {
        DateTimeOriginal: ExifDateTime.fromISO(someDate + '+00:00'),
        zone: undefined,
      };
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags(tags);

      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.assetJob.getForMetadataExtraction).toHaveBeenCalledWith(asset.id);
      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({
          exif: expect.objectContaining({
            timeZone: 'UTC+0',
          }),
          lockedPropertiesBehavior: 'skip',
        }),
      );
    });

    it('should extract duration', async () => {
      const asset = AssetFactory.create({ type: AssetType.Video });
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.media.probe.mockResolvedValue({
        ...videoInfoStub.videoStreamH264,
        format: {
          ...videoInfoStub.videoStreamH264.format,
          duration: 6.21,
        },
      });

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.assetJob.getForMetadataExtraction).toHaveBeenCalledWith(asset.id);
      expect(mocks.asset.upsertExif).toHaveBeenCalled();
      expect(mocks.asset.update).toHaveBeenCalledWith(
        expect.objectContaining({
          id: asset.id,
          duration: 6210,
        }),
      );
    });

    it('should only extract duration for videos', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.media.probe.mockResolvedValue({
        ...videoInfoStub.videoStreamH264,
        format: {
          ...videoInfoStub.videoStreamH264.format,
          duration: 6.21,
        },
      });
      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.assetJob.getForMetadataExtraction).toHaveBeenCalledWith(asset.id);
      expect(mocks.asset.upsertExif).toHaveBeenCalled();
      expect(mocks.asset.update).toHaveBeenCalledWith(
        expect.objectContaining({
          id: asset.id,
          duration: null,
        }),
      );
    });

    it('should omit duration of zero', async () => {
      const asset = AssetFactory.create({ type: AssetType.Video });
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.media.probe.mockResolvedValue({
        ...videoInfoStub.videoStreamH264,
        format: {
          ...videoInfoStub.videoStreamH264.format,
          duration: 0,
        },
      });

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.assetJob.getForMetadataExtraction).toHaveBeenCalledWith(asset.id);
      expect(mocks.asset.upsertExif).toHaveBeenCalled();
      expect(mocks.asset.update).toHaveBeenCalledWith(
        expect.objectContaining({
          id: asset.id,
          duration: null,
        }),
      );
    });

    it('should a handle duration of 1 week', async () => {
      const asset = AssetFactory.create({ type: AssetType.Video });
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.media.probe.mockResolvedValue({
        ...videoInfoStub.videoStreamH264,
        format: {
          ...videoInfoStub.videoStreamH264.format,
          duration: 604_800,
        },
      });

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.assetJob.getForMetadataExtraction).toHaveBeenCalledWith(asset.id);
      expect(mocks.asset.upsertExif).toHaveBeenCalled();
      expect(mocks.asset.update).toHaveBeenCalledWith(
        expect.objectContaining({
          id: asset.id,
          duration: 604_800_000,
        }),
      );
    });

    it('should use Duration from exif', async () => {
      const asset = AssetFactory.create({ originalFileName: 'file.webp' });
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags({ Duration: 123 }, {});

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.metadata.readTags).toHaveBeenCalledTimes(1);
      expect(mocks.asset.update).toHaveBeenCalledWith(expect.objectContaining({ duration: 123_000 }));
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

    it('should prefer Duration from exif over sidecar', async () => {
      const asset = AssetFactory.from({ originalFileName: 'file.webp' }).file({ type: AssetFileType.Sidecar }).build();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));

      mockReadTags({ Duration: 123 }, { Duration: 456 });

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.metadata.readTags).toHaveBeenCalledTimes(2);
      expect(mocks.asset.update).toHaveBeenCalledWith(expect.objectContaining({ duration: 123_000 }));
    });

    it('should ignore all Duration tags for definitely static images', async () => {
      const asset = AssetFactory.from({ originalFileName: 'file.dng' }).build();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags({ Duration: 123 }, { Duration: 456 });

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.metadata.readTags).toHaveBeenCalledTimes(1);
      expect(mocks.asset.update).toHaveBeenCalledWith(expect.objectContaining({ duration: null }));
    });

    it('should ignore Duration from exif for videos', async () => {
      const asset = AssetFactory.create({ type: AssetType.Video });
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags({ Duration: 123 }, {});
      mocks.media.probe.mockResolvedValue({
        ...videoInfoStub.videoStreamH264,
        format: {
          ...videoInfoStub.videoStreamH264.format,
          duration: 456,
        },
      });

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.metadata.readTags).toHaveBeenCalledTimes(1);
      expect(mocks.asset.update).toHaveBeenCalledWith(expect.objectContaining({ duration: 456_000 }));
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

    it('should trim whitespace from description', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags({ Description: '\t \v \f \n \r' });

      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({
          exif: expect.objectContaining({
            description: '',
          }),
          lockedPropertiesBehavior: 'skip',
        }),
      );

      mockReadTags({ ImageDescription: ' my\n description' });
      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({
          exif: expect.objectContaining({
            description: 'my\n description',
          }),
          lockedPropertiesBehavior: 'skip',
        }),
      );
    });

    it('should handle a numeric description', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags({ Description: 1000 });

      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({
          exif: expect.objectContaining({
            description: '1000',
          }),
          lockedPropertiesBehavior: 'skip',
        }),
      );
    });

    it('should skip importing metadata when the feature is disabled', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.systemMetadata.get.mockResolvedValue({ metadata: { faces: { import: false } } });
      mockReadTags(makeFaceTags({ Name: 'Person 1' }));
      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.person.getDistinctNames).not.toHaveBeenCalled();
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

    it('should skip importing metadata face for assets without tags.RegionInfo', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.systemMetadata.get.mockResolvedValue({ metadata: { faces: { import: true } } });
      mockReadTags();
      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.person.getDistinctNames).not.toHaveBeenCalled();
    });

    it('should skip importing faces without name', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.systemMetadata.get.mockResolvedValue({ metadata: { faces: { import: true } } });
      mockReadTags(makeFaceTags());
      mocks.person.getDistinctNames.mockResolvedValue([]);
      mocks.person.createAll.mockResolvedValue([]);
      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.person.createAll).not.toHaveBeenCalled();
      expect(mocks.person.refreshFaces).not.toHaveBeenCalled();
      expect(mocks.person.updateAll).not.toHaveBeenCalled();
    });

    it('should skip importing faces with empty name', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.systemMetadata.get.mockResolvedValue({ metadata: { faces: { import: true } } });
      mockReadTags(makeFaceTags({ Name: '' }));
      mocks.person.getDistinctNames.mockResolvedValue([]);
      mocks.person.createAll.mockResolvedValue([]);
      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.person.createAll).not.toHaveBeenCalled();
      expect(mocks.person.refreshFaces).not.toHaveBeenCalled();
      expect(mocks.person.updateAll).not.toHaveBeenCalled();
    });

    it('should handle string coordinates in face region bounding box calculation by limiting to 16 decimal places', async () => {
      const asset = AssetFactory.create();
      const person = PersonFactory.create();

      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.systemMetadata.get.mockResolvedValue({ metadata: { faces: { import: true } } });
      const faceTags = makeFaceTags({ Name: person.name });

      // Simulating EXIF returning a string with >16 decimal places
      faceTags.RegionInfo!.RegionList[0].Area.X = '0.48564814814814824';
      faceTags.RegionInfo!.RegionList[0].Area.W = '0.2';

      mockReadTags(faceTags);
      mocks.person.getDistinctNames.mockResolvedValue([]);
      mocks.person.createGroups.mockResolvedValue([PersonGroupFactory.create({ id: person.personGroupId })]);
      mocks.person.createAll.mockResolvedValue([person]);
      mocks.person.update.mockResolvedValue(person);

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.person.refreshFaces).toHaveBeenCalledWith(
        [
          expect.objectContaining({
            boundingBoxX1: Math.floor((0.4856481481481482 - 0.2 / 2) * 1000),
          }),
        ],
        [],
      );
    });

    it('should apply metadata face tags creating new people', async () => {
      const asset = AssetFactory.create();
      const person = PersonFactory.create();

      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.systemMetadata.get.mockResolvedValue({ metadata: { faces: { import: true } } });
      mockReadTags(makeFaceTags({ Name: person.name }));
      mocks.person.getDistinctNames.mockResolvedValue([]);
      mocks.person.createGroups.mockResolvedValue([PersonGroupFactory.create({ id: person.personGroupId })]);
      mocks.person.createAll.mockResolvedValue([person]);
      mocks.person.update.mockResolvedValue(person);
      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.assetJob.getForMetadataExtraction).toHaveBeenCalledWith(asset.id);
      expect(mocks.person.getDistinctNames).toHaveBeenCalledWith(asset.ownerId, { withHidden: true });
      expect(mocks.person.createAll).toHaveBeenCalledWith([expect.objectContaining({ name: person.name })]);
      expect(mocks.person.refreshFaces).toHaveBeenCalledWith(
        [
          {
            id: 'random-uuid',
            assetId: asset.id,
            personGroupId: 'random-uuid',
            imageHeight: 100,
            imageWidth: 1000,
            boundingBoxX1: 0,
            boundingBoxX2: 200,
            boundingBoxY1: 20,
            boundingBoxY2: 60,
            sourceType: SourceType.Exif,
          },
        ],
        [],
      );
      expect(mocks.person.updateAll).toHaveBeenCalledWith([
        { ownerId: asset.ownerId, personGroupId: 'random-uuid', faceAssetId: 'random-uuid' },
      ]);
      expect(mocks.job.queueAll).toHaveBeenCalledWith([
        {
          name: JobName.PersonGenerateThumbnail,
          data: { ownerId: asset.ownerId, personGroupId: 'random-uuid' },
        },
      ]);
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

    it('should assign metadata face tags to existing persons', async () => {
      const asset = AssetFactory.create();
      const person = PersonFactory.create();

      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.systemMetadata.get.mockResolvedValue({ metadata: { faces: { import: true } } });
      mockReadTags(makeFaceTags({ Name: person.name }));
      mocks.person.getDistinctNames.mockResolvedValue([{ personGroupId: person.personGroupId, name: person.name }]);
      mocks.person.createGroups.mockResolvedValue([]);
      mocks.person.createAll.mockResolvedValue([]);
      mocks.person.update.mockResolvedValue(person);
      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.assetJob.getForMetadataExtraction).toHaveBeenCalledWith(asset.id);
      expect(mocks.person.getDistinctNames).toHaveBeenCalledWith(asset.ownerId, { withHidden: true });
      expect(mocks.person.createAll).not.toHaveBeenCalled();
      expect(mocks.person.refreshFaces).toHaveBeenCalledWith(
        [
          {
            id: 'random-uuid',
            assetId: asset.id,
            personGroupId: person.personGroupId,
            imageHeight: 100,
            imageWidth: 1000,
            boundingBoxX1: 0,
            boundingBoxX2: 200,
            boundingBoxY1: 20,
            boundingBoxY2: 60,
            sourceType: SourceType.Exif,
          },
        ],
        [],
      );
      expect(mocks.person.updateAll).not.toHaveBeenCalled();
      expect(mocks.job.queueAll).not.toHaveBeenCalledWith();
    });

    describe('handleFaceTagOrientation', () => {
      const orientationTests = [
        {
          description: 'undefined',
          orientation: undefined,
          expected: { imgW: 1000, imgH: 100, x1: 0, x2: 200, y1: 20, y2: 60 },
        },
        {
          description: 'Horizontal = 1',
          orientation: ExifOrientation.Horizontal,
          expected: { imgW: 1000, imgH: 100, x1: 0, x2: 200, y1: 20, y2: 60 },
        },
        {
          description: 'MirrorHorizontal = 2',
          orientation: ExifOrientation.MirrorHorizontal,
          expected: { imgW: 1000, imgH: 100, x1: 800, x2: 1000, y1: 20, y2: 60 },
        },
        {
          description: 'Rotate180 = 3',
          orientation: ExifOrientation.Rotate180,
          expected: { imgW: 1000, imgH: 100, x1: 800, x2: 1000, y1: 40, y2: 80 },
        },
        {
          description: 'MirrorVertical = 4',
          orientation: ExifOrientation.MirrorVertical,
          expected: { imgW: 1000, imgH: 100, x1: 0, x2: 200, y1: 40, y2: 80 },
        },
        {
          description: 'MirrorHorizontalRotate270CW = 5',
          orientation: ExifOrientation.MirrorHorizontalRotate270CW,
          expected: { imgW: 100, imgH: 1000, x1: 20, x2: 60, y1: 0, y2: 200 },
        },
        {
          description: 'Rotate90CW = 6',
          orientation: ExifOrientation.Rotate90CW,
          expected: { imgW: 100, imgH: 1000, x1: 40, x2: 80, y1: 0, y2: 200 },
        },
        {
          description: 'MirrorHorizontalRotate90CW = 7',
          orientation: ExifOrientation.MirrorHorizontalRotate90CW,
          expected: { imgW: 100, imgH: 1000, x1: 40, x2: 80, y1: 800, y2: 1000 },
        },
        {
          description: 'Rotate270CW = 8',
          orientation: ExifOrientation.Rotate270CW,
          expected: { imgW: 100, imgH: 1000, x1: 20, x2: 60, y1: 800, y2: 1000 },
        },
      ];

      it.each(orientationTests)(
        'should transform RegionInfo geometry according to exif orientation $description',
        async ({ orientation, expected }) => {
          const { imgW, imgH, x1, x2, y1, y2 } = expected;
          const asset = AssetFactory.create();
          const person = PersonFactory.create();

          mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
          mocks.systemMetadata.get.mockResolvedValue({ metadata: { faces: { import: true } } });
          mockReadTags(makeFaceTags({ Name: person.name }, orientation));
          mocks.person.getDistinctNames.mockResolvedValue([]);
          mocks.person.createGroups.mockResolvedValue([PersonGroupFactory.create({ id: person.personGroupId })]);
          mocks.person.createAll.mockResolvedValue([person]);
          mocks.person.update.mockResolvedValue(person);
          await sut.handleMetadataExtraction({ id: asset.id });
          expect(mocks.assetJob.getForMetadataExtraction).toHaveBeenCalledWith(asset.id);
          expect(mocks.person.getDistinctNames).toHaveBeenCalledWith(asset.ownerId, {
            withHidden: true,
          });
          expect(mocks.person.createAll).toHaveBeenCalledWith([expect.objectContaining({ name: person.name })]);
          expect(mocks.person.refreshFaces).toHaveBeenCalledWith(
            [
              {
                id: 'random-uuid',
                assetId: asset.id,
                personGroupId: 'random-uuid',
                imageWidth: imgW,
                imageHeight: imgH,
                boundingBoxX1: x1,
                boundingBoxX2: x2,
                boundingBoxY1: y1,
                boundingBoxY2: y2,
                sourceType: SourceType.Exif,
              },
            ],
            [],
          );
          expect(mocks.person.updateAll).toHaveBeenCalledWith([
            { ownerId: asset.ownerId, personGroupId: 'random-uuid', faceAssetId: 'random-uuid' },
          ]);
          expect(mocks.job.queueAll).toHaveBeenCalledWith([
            {
              name: JobName.PersonGenerateThumbnail,
              data: { ownerId: asset.ownerId, personGroupId: 'random-uuid' },
            },
          ]);
        },
      );
    });

    it('should handle invalid modify date', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags({ ModifyDate: '00:00:00.000' });

      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({
          exif: expect.objectContaining({
            modifyDate: expect.any(Date),
          }),
          lockedPropertiesBehavior: 'skip',
        }),
      );
    });

    it('should handle invalid rating value', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags({ Rating: 6 });

      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({
          exif: expect.objectContaining({
            rating: null,
          }),
          lockedPropertiesBehavior: 'skip',
        }),
      );
    });

    it('should handle valid rating value', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags({ Rating: 5 });

      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({
          exif: expect.objectContaining({
            rating: 5,
          }),
          lockedPropertiesBehavior: 'skip',
        }),
      );
    });

    it('should handle 0 as unrated -> null', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags({ Rating: 0 });

      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({
          exif: expect.objectContaining({
            rating: null,
          }),
          lockedPropertiesBehavior: 'skip',
        }),
      );
    });

    it('should handle livePhotoCID not set', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.assetJob.getForMetadataExtraction).toHaveBeenCalledWith(asset.id);
      expect(mocks.asset.findLivePhotoMatch).not.toHaveBeenCalled();
      expect(mocks.asset.update).not.toHaveBeenCalledWith(
        expect.objectContaining({ visibility: AssetVisibility.Hidden }),
      );
      expect(mocks.album.removeAssetsFromAll).not.toHaveBeenCalled();
    });

    it('should handle not finding a match', async () => {
      const asset = AssetFactory.create({ type: AssetType.Video });
      mocks.media.probe.mockResolvedValue(videoInfoStub.videoStreamVertical2160p);
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags({ ContentIdentifier: 'CID' });

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.assetJob.getForMetadataExtraction).toHaveBeenCalledWith(asset.id);
      expect(mocks.asset.findLivePhotoMatch).toHaveBeenCalledWith({
        livePhotoCID: 'CID',
        ownerId: asset.ownerId,
        otherAssetId: asset.id,
        libraryId: null,
        type: AssetType.Image,
      });
      expect(mocks.asset.update).not.toHaveBeenCalledWith(
        expect.objectContaining({ visibility: AssetVisibility.Hidden }),
      );
      expect(mocks.album.removeAssetsFromAll).not.toHaveBeenCalled();
    });

    it('should link photo and video', async () => {
      const motionAsset = AssetFactory.create({ type: AssetType.Video });
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.asset.findLivePhotoMatch.mockResolvedValue(motionAsset);
      mockReadTags({ ContentIdentifier: 'CID' });

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.assetJob.getForMetadataExtraction).toHaveBeenCalledWith(asset.id);
      expect(mocks.asset.findLivePhotoMatch).toHaveBeenCalledWith({
        libraryId: null,
        livePhotoCID: 'CID',
        ownerId: asset.ownerId,
        otherAssetId: asset.id,
        type: AssetType.Video,
      });
      expect(mocks.asset.update).toHaveBeenCalledWith({
        id: asset.id,
        livePhotoVideoId: motionAsset.id,
      });
      expect(mocks.asset.update).toHaveBeenCalledWith({
        id: motionAsset.id,
        visibility: AssetVisibility.Hidden,
      });
      expect(mocks.album.removeAssetsFromAll).toHaveBeenCalledWith([motionAsset.id]);
    });

    it('should notify clients on live photo link', async () => {
      const motionAsset = AssetFactory.create({ type: AssetType.Video });
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.asset.findLivePhotoMatch.mockResolvedValue(motionAsset);
      mockReadTags({ ContentIdentifier: 'CID' });

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.event.emit).toHaveBeenCalledWith('AssetHide', {
        userId: motionAsset.ownerId,
        assetId: motionAsset.id,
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

    it('should search by libraryId', async () => {
      const motionAsset = AssetFactory.create({ type: AssetType.Video, libraryId: 'library-id' });
      const asset = AssetFactory.create({ libraryId: 'library-id' });
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mocks.asset.findLivePhotoMatch.mockResolvedValue(motionAsset);
      mockReadTags({ ContentIdentifier: 'CID' });

      await sut.handleMetadataExtraction({ id: asset.id });

      expect(mocks.event.emit).toHaveBeenCalledWith('AssetMetadataExtracted', {
        assetId: asset.id,
        userId: asset.ownerId,
        firstExtraction: true,
      });
      expect(mocks.asset.findLivePhotoMatch).toHaveBeenCalledWith({
        ownerId: asset.ownerId,
        otherAssetId: asset.id,
        livePhotoCID: 'CID',
        libraryId: 'library-id',
        type: AssetType.Video,
      });
    });

    it.each([
      {
        exif: {
          Make: '1',
          Model: '2',
          Device: { Manufacturer: '3', ModelName: '4' },
          AndroidMake: '4',
          AndroidModel: '5',
        },
        expected: { make: '1', model: '2' },
      },
      {
        exif: { Device: { Manufacturer: '1', ModelName: '2' }, AndroidMake: '3', AndroidModel: '4' },
        expected: { make: '1', model: '2' },
      },
      { exif: { AndroidMake: '1', AndroidModel: '2' }, expected: { make: '1', model: '2' } },
      { exif: { DeviceManufacturer: '1', DeviceModelName: '2' }, expected: { make: '1', model: '2' } },
      {
        exif: { Make: '1', Model: '2', DeviceManufacturer: '3', DeviceModelName: '4' },
        expected: { make: '1', model: '2' },
      },
      {
        exif: { Make: ' ', Model: '', Device: { Manufacturer: ' Apple ', ModelName: ' iPhone 16 Pro ' } },
        expected: { make: 'Apple', model: 'iPhone 16 Pro' },
      },
      {
        exif: {
          Make: '',
          Model: ' ',
          Device: { Manufacturer: '', ModelName: ' ' },
          AndroidMake: 'Google',
          AndroidModel: 'Pixel 9',
        },
        expected: { make: 'Google', model: 'Pixel 9' },
      },
      {
        exif: { Make: 'NIKON', UniqueCameraModel: 'NIKON Z 8' },
        expected: { make: 'NIKON', model: 'NIKON Z 8' },
      },
      { exif: { CameraModel: 'Phase One IQ4 150MP' }, expected: { make: null, model: 'Phase One IQ4 150MP' } },
      {
        exif: { Model: 'FutureCam 9000', UniqueCameraModel: 'Alternate', CameraModel: 'Other' },
        expected: { make: null, model: 'FutureCam 9000' },
      },
      {
        exif: {
          CanonModelID: 'EOS Rebel T3i / 600D / Kiss X5',
          SonyModelID: 'DSLR-A380/A390',
          ImageWidth: 6000,
          ImageHeight: 4000,
        },
        expected: { make: null, model: null },
      },
      { exif: { Make: ' ', Model: '' }, expected: { make: null, model: null } },
    ])('should read camera make and model $exif -> $expected', async ({ exif, expected }) => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags(exif);

      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({
          exif: expect.objectContaining(expected),
          lockedPropertiesBehavior: 'skip',
        }),
      );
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

    it.each([
      { exif: {}, expected: null },
      { exif: { LensID: '1', LensSpec: '2', LensType: '3', LensModel: '4' }, expected: '1' },
      { exif: { LensSpec: '2', LensType: '3', LensModel: '4' }, expected: '3' },
      { exif: { LensSpec: '2', LensModel: '4' }, expected: '2' },
      { exif: { LensModel: '4' }, expected: '4' },
      { exif: { LensID: '----' }, expected: null },
      { exif: { LensID: 'Unknown (0 ff ff)' }, expected: null },
      {
        exif: { LensID: 'Unknown (E1 40 19 36 2C 35 DF 0E) Tamron 10-24mm f/3.5-4.5 Di II VC HLD (B023) ?' },
        expected: null,
      },
      { exif: { LensID: ' Unknown 6-30mm' }, expected: null },
      { exif: { LensID: '' }, expected: null },
    ])('should read camera lens information $exif -> $expected', async ({ exif, expected }) => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags(exif);

      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.asset.upsertExif).toHaveBeenCalledWith(
        expect.objectContaining({
          exif: expect.objectContaining({
            lensModel: expected,
          }),
          lockedPropertiesBehavior: 'skip',
        }),
      );
    });

    it('should properly set width/height for normal images', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags({ ImageWidth: 1000, ImageHeight: 2000 });

      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.asset.update).toHaveBeenCalledWith(
        expect.objectContaining({
          width: 1000,
          height: 2000,
        }),
      );
    });

    it('should properly swap asset width/height for rotated images', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags({ ImageWidth: 1000, ImageHeight: 2000, Orientation: 6 });

      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.asset.update).toHaveBeenCalledWith(
        expect.objectContaining({
          width: 2000,
          height: 1000,
        }),
      );
    });

    it('should overwrite existing width/height for unedited assets', async () => {
      const asset = AssetFactory.create({ width: 1920, height: 1080, isEdited: false });
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags({ ImageWidth: 1280, ImageHeight: 720 });

      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.asset.update).toHaveBeenCalledWith(
        expect.objectContaining({
          width: 1280,
          height: 720,
        }),
      );
    });

    it('should not overwrite existing width/height for edited assets', async () => {
      const asset = AssetFactory.create({ width: 1920, height: 1080, isEdited: true });
      mocks.assetJob.getForMetadataExtraction.mockResolvedValue(getForMetadataExtraction(asset));
      mockReadTags({ ImageWidth: 1280, ImageHeight: 720 });

      await sut.handleMetadataExtraction({ id: asset.id });
      expect(mocks.asset.update).toHaveBeenCalledWith(
        expect.objectContaining({
          width: undefined,
          height: undefined,
        }),
      );
      expect(mocks.asset.update).not.toHaveBeenCalledWith(
        expect.objectContaining({
          width: 1280,
          height: 720,
        }),
      );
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

  describe('handleQueueSidecar', () => {
    it('should queue assets with sidecar files', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.selectionForSidecar.mockReturnValue({ selected: [asset] } as never);

      await sut.handleQueueSidecar({ force: true });

      expect(mocks.assetJob.selectionForSidecar).toHaveBeenCalledWith(true);
      expect(mocks.job.queueSelection).toHaveBeenCalledWith(
        JobName.SidecarCheck,
        mocks.assetJob.selectionForSidecar.mock.results[0].value,
      );
    });

    it('should queue assets without sidecar files', async () => {
      const asset = AssetFactory.create();
      mocks.assetJob.selectionForSidecar.mockReturnValue({ selected: [asset] } as never);

      await sut.handleQueueSidecar({ force: false });

      expect(mocks.assetJob.selectionForSidecar).toHaveBeenCalledWith(false);
      expect(mocks.job.queueSelection).toHaveBeenCalledWith(
        JobName.SidecarCheck,
        mocks.assetJob.selectionForSidecar.mock.results[0].value,
      );
    });
  });

  describe('handleSidecarCheck', () => {
    it('should do nothing if asset could not be found', async () => {
      mocks.assetJob.getForSidecarCheckJob.mockResolvedValue(void 0);

      await expect(sut.handleSidecarCheck({ id: 'non-existent' })).resolves.toBeUndefined();

      expect(mocks.asset.update).not.toHaveBeenCalled();
    });

    it('should detect a new sidecar at .jpg.xmp', async () => {
      const asset = forSidecarJob({ originalPath: '/path/to/IMG_123.jpg', files: [] });

      mocks.assetJob.getForSidecarCheckJob.mockResolvedValue(asset);
      mocks.storage.checkFileExists.mockResolvedValueOnce(true);

      await expect(sut.handleSidecarCheck({ id: asset.id })).resolves.toBe(JobStatus.Success);

      expect(mocks.asset.upsertFile).toHaveBeenCalledWith({
        assetId: asset.id,
        type: AssetFileType.Sidecar,
        path: '/path/to/IMG_123.jpg.xmp',
      });
    });

    it('should detect a new sidecar at .xmp', async () => {
      const asset = forSidecarJob({
        originalPath: '/path/to/IMG_123.jpg',
        files: [],
      });

      mocks.assetJob.getForSidecarCheckJob.mockResolvedValue(asset);
      mocks.storage.checkFileExists.mockResolvedValueOnce(false);
      mocks.storage.checkFileExists.mockResolvedValueOnce(true);

      await expect(sut.handleSidecarCheck({ id: asset.id })).resolves.toBe(JobStatus.Success);

      expect(mocks.asset.upsertFile).toHaveBeenCalledWith({
        assetId: asset.id,
        type: AssetFileType.Sidecar,
        path: '/path/to/IMG_123.xmp',
      });
    });

    it('should unset sidecar path if file no longer exist', async () => {
      const asset = forSidecarJob({
        originalPath: '/path/to/IMG_123.jpg',
        files: [{ id: 'sidecar', path: '/path/to/IMG_123.jpg.xmp', type: AssetFileType.Sidecar, isEdited: false }],
      });
      mocks.assetJob.getForSidecarCheckJob.mockResolvedValue(asset);
      mocks.storage.checkFileExists.mockResolvedValue(false);
      mocks.storage.stat.mockRejectedValue(Object.assign(new Error('gone'), { code: 'ENOENT' }));

      await expect(sut.handleSidecarCheck({ id: asset.id })).resolves.toBe(JobStatus.Success);

      expect(mocks.asset.deleteFile).toHaveBeenCalledWith({ assetId: asset.id, type: AssetFileType.Sidecar });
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

    it('should do nothing if the sidecar file still exists', async () => {
      const asset = forSidecarJob({
        originalPath: '/path/to/IMG_123.jpg',
        files: [{ id: 'sidecar', path: '/path/to/IMG_123.jpg.xmp', type: AssetFileType.Sidecar, isEdited: false }],
      });

      mocks.assetJob.getForSidecarCheckJob.mockResolvedValue(asset);
      mocks.storage.checkFileExists.mockResolvedValueOnce(true);

      await expect(sut.handleSidecarCheck({ id: asset.id })).resolves.toBe(JobStatus.Skipped);

      expect(mocks.asset.upsertFile).not.toHaveBeenCalled();
      expect(mocks.asset.deleteFile).not.toHaveBeenCalled();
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

  describe('handleSidecarWrite', () => {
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
      const asset = AssetFactory.from().build();
      const connection = { lockConnection: true } as never;
      mocks.database.withAssetSidecarSessionLock.mockImplementation(async (_id, fn) => fn(connection));
      mocks.assetJob.getForSidecarWriteJob.mockResolvedValue(void 0);
      mocks.assetJob.getForSidecarCheckJob.mockResolvedValue(forSidecarJob(asset));
      await expect(sut.handleSidecarWrite({ id: asset.id })).resolves.toBe(JobStatus.Failed);
      expect(mocks.assetJob.getForSidecarWriteJob).toHaveBeenCalledWith(asset.id, connection);
      expect(mocks.assetJob.getForSidecarCheckJob).toHaveBeenCalledWith(asset.id, connection);
      expect(mocks.assetJob.getLockedPropertiesForMetadataExtraction).not.toHaveBeenCalled();
      expect(mocks.metadata.writeTags).not.toHaveBeenCalled();
      expect(mocks.asset.upsertFile).not.toHaveBeenCalled();
      expect(mocks.asset.unlockProperties).not.toHaveBeenCalled();
    });

    it('should skip jobs with no metadata', async () => {
      mocks.assetJob.getLockedPropertiesForMetadataExtraction.mockResolvedValue([]);
      const asset = AssetFactory.from().file({ type: AssetFileType.Sidecar }).exif().build();
      mocks.assetJob.getForSidecarWriteJob.mockResolvedValue(getForSidecarWrite(asset));
      await expect(sut.handleSidecarWrite({ id: asset.id })).resolves.toBe(JobStatus.Skipped);
      expect(mocks.metadata.writeTags).not.toHaveBeenCalled();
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

    it('should write tags', async () => {
      const description = 'this is a description';
      const gps = 12;
      const date = '2023-11-21T22:56:12.196-06:00';
      const asset = AssetFactory.from()
        .file({ type: AssetFileType.Sidecar })
        .exif({ description, dateTimeOriginal: new Date(date), latitude: gps, longitude: gps })
        .build();

      mocks.assetJob.getLockedPropertiesForMetadataExtraction.mockResolvedValue([
        'description',
        'latitude',
        'longitude',
        'dateTimeOriginal',
        'timeZone',
      ]);
      mocks.assetJob.getForSidecarWriteJob.mockResolvedValue(getForSidecarWrite(asset));
      await expect(
        sut.handleSidecarWrite({
          id: asset.id,
        }),
      ).resolves.toBe(JobStatus.Success);
      expect(mocks.metadata.writeTags).toHaveBeenCalledWith(asset.files[0].path, {
        DateTimeOriginal: date,
        Description: description,
        ImageDescription: description,
        GPSLatitude: gps,
        GPSLongitude: gps,
      });
      // LIB-02: the sidecar holds only an offset, so a time zone set in Frameleaf stays locked
      expect(mocks.asset.unlockProperties).toHaveBeenCalledWith(
        asset.id,
        ['description', 'latitude', 'longitude'],
        undefined,
      );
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
      expect(mocks.asset.unlockProperties).toHaveBeenCalledWith(asset.id, ['dateTimeOriginal', 'timeZone'], undefined);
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

      expect(mocks.asset.unlockProperties).toHaveBeenCalledWith(asset.id, ['dateTimeOriginal'], undefined);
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
      expect(mocks.asset.unlockProperties).toHaveBeenCalledWith(asset.id, ['latitude', 'longitude'], trx);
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
      expect(mocks.asset.unlockProperties).toHaveBeenCalledWith(asset.id, ['rating'], undefined);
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
      expect(mocks.asset.unlockProperties).toHaveBeenCalledWith(asset.id, ['rating'], undefined);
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

      expect(mocks.asset.unlockProperties).toHaveBeenCalledWith(asset.id, ['rating'], undefined);
    });

    it('should write rating', async () => {
      const asset = AssetFactory.from().file({ type: AssetFileType.Sidecar }).exif().build();
      asset.exifInfo.rating = 4;

      mocks.assetJob.getLockedPropertiesForMetadataExtraction.mockResolvedValue(['rating']);
      mocks.assetJob.getForSidecarWriteJob.mockResolvedValue(getForSidecarWrite(asset));
      await expect(sut.handleSidecarWrite({ id: asset.id })).resolves.toBe(JobStatus.Success);
      expect(mocks.metadata.writeTags).toHaveBeenCalledWith(asset.files[0].path, { Rating: 4 });
      expect(mocks.asset.unlockProperties).toHaveBeenCalledWith(asset.id, ['rating'], undefined);
    });

    it('keeps a typed place name locked after writing the sidecar (FL-36, V-24)', async () => {
      const asset = AssetFactory.from().file({ type: AssetFileType.Sidecar }).exif().build();
      asset.exifInfo.rating = 2;

      mocks.assetJob.getLockedPropertiesForMetadataExtraction.mockResolvedValue(['rating', 'city', 'state', 'country']);
      mocks.assetJob.getForSidecarWriteJob.mockResolvedValue(getForSidecarWrite(asset));
      await expect(sut.handleSidecarWrite({ id: asset.id })).resolves.toBe(JobStatus.Success);
      expect(mocks.metadata.writeTags).toHaveBeenCalledWith(asset.files[0].path, { Rating: 2 });
      expect(mocks.asset.unlockProperties).toHaveBeenCalledWith(asset.id, ['rating'], undefined);
    });

    it('should write null rating as 0', async () => {
      const asset = AssetFactory.from().file({ type: AssetFileType.Sidecar }).exif().build();
      asset.exifInfo.rating = null;

      mocks.assetJob.getLockedPropertiesForMetadataExtraction.mockResolvedValue(['rating']);
      mocks.assetJob.getForSidecarWriteJob.mockResolvedValue(getForSidecarWrite(asset));
      await expect(sut.handleSidecarWrite({ id: asset.id })).resolves.toBe(JobStatus.Success);
      expect(mocks.metadata.writeTags).toHaveBeenCalledWith(asset.files[0].path, { Rating: 0 });
      expect(mocks.asset.unlockProperties).toHaveBeenCalledWith(asset.id, ['rating'], undefined);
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

  describe('firstDateTime', () => {
    it('should ignore date-only tags like GPSDateStamp', () => {
      const tags = {
        GPSDateStamp: '2023:08:08', // Date-only tag, should be ignored
        SonyDateTime2: '2023:07:07 07:00:00',
      };

      const result = firstDateTime(tags);
      expect(result?.tag).toBe('SonyDateTime2');
      expect(result?.dateTime?.toISOString()).toBe('2023-07-07T07:00:00');
    });

    it('should respect full priority order with all date tags present', () => {
      const tags = {
        // SubSec and standard EXIF date tags
        SubSecDateTimeOriginal: '2023:01:01 01:00:00',
        SubSecCreateDate: '2023:02:02 02:00:00',
        SubSecMediaCreateDate: '2023:03:03 03:00:00',
        DateTimeOriginal: '2023:04:04 04:00:00',
        CreateDate: '2023:05:05 05:00:00',
        MediaCreateDate: '2023:06:06 06:00:00',
        CreationDate: '2023:07:07 07:00:00',
        DateTimeCreated: '2023:08:08 08:00:00',

        // Additional date tags
        TimeCreated: '2023:09:09 09:00:00',
        GPSDateTime: '2023:10:10 10:00:00',
        DateTimeUTC: '2023:11:11 11:00:00',
        GPSDateStamp: '2023:12:12', // Date-only tag, should be ignored
        SonyDateTime2: '2023:13:13 13:00:00',

        // Non-standard tag
        SourceImageCreateTime: '2023:14:14 14:00:00',
      };

      const result = firstDateTime(tags);
      // Should use SubSecDateTimeOriginal as it has highest priority
      expect(result?.tag).toBe('SubSecDateTimeOriginal');
      expect(result?.dateTime?.toISOString()).toBe('2023-01-01T01:00:00');
    });

    it('should handle missing SubSec tags and use available date tags', () => {
      const tags = {
        // Standard date tags
        CreationDate: '2023:07:07 07:00:00',
        DateTimeCreated: '2023:08:08 08:00:00',

        // Additional date tags
        TimeCreated: '2023:09:09 09:00:00',
        GPSDateTime: '2023:10:10 10:00:00',
        DateTimeUTC: '2023:11:11 11:00:00',
        GPSDateStamp: '2023:12:12', // Date-only tag, should be ignored
        SonyDateTime2: '2023:13:13 13:00:00',
      };

      const result = firstDateTime(tags);
      // Should use CreationDate when available
      expect(result?.tag).toBe('CreationDate');
      expect(result?.dateTime?.toISOString()).toBe('2023-07-07T07:00:00');
    });

    it('should handle invalid date formats gracefully', () => {
      const tags = {
        TimeCreated: 'invalid-date',
        GPSDateTime: '2023:10:10 10:00:00',
        DateTimeUTC: 'also-invalid',
        SonyDateTime2: '2023:13:13 13:00:00',
      };

      const result = firstDateTime(tags);
      // Should skip invalid dates and use the first valid one
      expect(result?.tag).toBe('GPSDateTime');
      expect(result?.dateTime?.toISOString()).toBe('2023-10-10T10:00:00');
    });

    it('should prefer CreationDate over CreateDate', () => {
      const tags = {
        CreationDate: '2025:05:24 18:26:20+02:00',
        CreateDate: '2025:08:27 08:45:40',
      };

      const result = firstDateTime(tags);
      expect(result?.tag).toBe('CreationDate');
      expect(result?.dateTime?.toDate()?.toISOString()).toBe('2025-05-24T16:26:20.000Z');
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
