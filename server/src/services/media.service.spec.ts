import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type ShallowDehydrateObject,
} from 'kysely';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { OutputInfo } from 'sharp';
import type { Exif } from 'src/database.js';
import type { QueueExecution } from 'src/queue/types.js';
import type { AudioStreamInfo, JobCounts, RawImageInfo, VideoFormat, VideoStreamInfo } from 'src/types.js';
import { type SystemConfig, defaults } from 'src/dtos/config.dto.js';
import { AssetEditAction, VideoTrimMode } from 'src/dtos/editing.dto.js';
import {
  AssetFileType,
  AssetPathType,
  AssetType,
  AssetVisibility,
  AudioCodec,
  ChecksumAlgorithm,
  ColorMatrix,
  ColorPrimaries,
  ColorTransfer,
  Colorspace,
  DvProfile,
  ExifOrientation,
  ImageFormat,
  JobName,
  JobStatus,
  LibraryThumbnailMode,
  RawExtractedFormat,
  SystemMetadataKey,
  ToneMapping,
  TranscodeHardwareAcceleration,
  TranscodePolicy,
  VideoCodec,
} from 'src/enum.js';
import { queueExecution } from 'src/queue/context.js';
import { JobDependencyUnavailable } from 'src/queue/dependency.js';
import { SharpOperations } from 'src/queue/sharp-operations.js';
import { SharpOperationError } from 'src/queue/sharp-pool.js';
import { SharpResourceLimitError } from 'src/queue/sharp-protocol.js';
import { publicationTransaction } from 'src/queue/transaction.js';
import * as physicalFiles from 'src/repositories/physical-file.repository.js';
import { MediaService, RAW_DECODER_VERSION_KEY, isDriveFullError } from 'src/services/media.service.js';
import { DesignPreviewUnavailableError } from 'src/utils/design-preview.js';
import { EDIT_NOTHING_PUBLISHED, EditOperationTracker } from 'src/utils/edit-operation-tracker.js';
import { operationExecution } from 'src/utils/execution-signal.js';
import { readFontFacts } from 'src/utils/font-file.js';
import { LockedKeyUnavailableError, isPlainCopyPath, withPlainCopy } from 'src/utils/locked-read.js';
import { EDITED_MASTER_MAX_CRF, FRAMELEAF_RENDERER, resolveEditedMasterColorPolicy } from 'src/utils/media-policy.js';
import { RawRenderError, renderRawWithLibRaw } from 'src/utils/raw-renderer.js';
import { AssetFaceFactory } from 'test/factories/asset-face.factory.js';
import { AssetFactory } from 'test/factories/asset.factory.js';
import { PersonFactory as People } from 'test/factories/person.factory.js';
import { lockedFixture } from 'test/fixtures/locked.stub.js';
import { probeStub, videoInfoStub } from 'test/fixtures/media.stub.js';
import { personThumbnailStub as PersonThumbStubs } from 'test/fixtures/person.stub.js';
import { systemConfigStub as ConfigStubs } from 'test/fixtures/system-config.stub.js';
import * as Mappers from 'test/mappers.js';
import * as SmallFactory from 'test/small.factory.js';
import { type ServiceMocks, makeStream, newTestService } from 'test/utils.js';

const PersonFactory = People;
const personThumbnailStub = PersonThumbStubs;
const systemConfigStub = ConfigStubs;
const { getForGenerateThumbnail } = Mappers;
const { factory, newUuid } = SmallFactory;

const splitFlags = (cli: string) => cli.split(' ');
const VIDEO_THUMB_BASE_FLAGS = splitFlags('-fps_mode vfr -frames:v 1 -update 1 -v verbose -vf');
const TONEMAP_HABLE_709 = 'tonemapx=tonemap=hable:desat=0:p=bt709:t=bt709:m=bt709:r=pc:peak=100:format=yuv420p';
const BASE_FILE_FLAGS = { isEdited: false, isProgressive: false, isTransparent: false } as const;
const decodeOpts = (colorspace: Colorspace, size?: number) => ({
  colorspace,
  processInvalidImages: false,
  ...(size === undefined ? {} : { size }),
});
const makeMoveRecord = (entityId: string) => ({
  entityId,
  id: 'move-id',
  newPath: '/new/path',
  oldPath: '/old/path',
  pathType: AssetPathType.Original,
});
const buildRawDng = () =>
  AssetFactory.from({ originalFileName: 'file.dng' })
    .exif({ ...WIDE_GAMUT_EXIF, orientation: undefined })
    .build();
const attachProbe = <T extends object>(base: ReturnType<typeof getForGenerateThumbnail>, probe: T) => ({
  ...base,
  ...probe,
});

const fullsizeBuffer = Buffer.from('embedded image data', 'utf8');
const rawBuffer = Buffer.from('raw image data', 'utf8');
const extractedBuffer = Buffer.from('embedded image file', 'utf8');
const renderedRawBuffer = Buffer.from('rendered raw image', 'utf8');
const getFilterOption = (args: string[], flag = '-vf') => args[args.indexOf(flag) + 1];

vi.mock('src/utils/locked-read.js', async (importActual) => {
  const mod = await importActual<typeof import('src/utils/locked-read.js')>();
  return { ...mod, withPlainCopy: vi.fn(mod.withPlainCopy), isPlainCopyPath: vi.fn(mod.isPlainCopyPath) };
});

vi.mock('src/utils/raw-renderer.js', async (importActual) => ({
  ...(await importActual<typeof import('src/utils/raw-renderer.js')>()),
  renderRawWithLibRaw: vi.fn(),
}));

const SDR_ENCODING = { dynamicRange: 'sdr', gainMap: 'none', reconstructionAvailable: false } as const;
const WIDE_GAMUT_EXIF = { fileSizeInByte: 5000, profileDescription: 'Adobe RGB', bitsPerSample: 14 } as const;
const HEX_64 = /^[a-f0-9]{64}$/;

const expectedThumbPath = (ownerId: string, assetId: string, suffix: string) =>
  `/data/thumbs/${ownerId}/${assetId.slice(0, 2)}/${assetId.slice(2, 4)}/${assetId}_${suffix}`;

describe('MediaService', () => {
  let sut!: MediaService;
  let mocks!: ServiceMocks;

  const expectFileDelete = (files: unknown) =>
    expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.FileDelete, data: { files } });

  const expectNoTranscode = () => expect(mocks.media.transcode).not.toHaveBeenCalled();

  const stubRawDecode = () => {
    const info: RawImageInfo = { width: 100, height: 100, channels: 3 };
    mocks.media.decodeImage.mockImplementation((src) =>
      Promise.resolve({
        data: typeof src === 'string' || src === renderedRawBuffer ? rawBuffer : fullsizeBuffer,
        info: info as OutputInfo,
      }),
    );
    mocks.media.getImageMetadata.mockResolvedValue({ width: 100, height: 100, isTransparent: false });
    return info;
  };

  const makeThumbOpts = (colorspace: Colorspace, raw: RawImageInfo, overrides: Record<string, unknown> = {}) => ({
    ...decodeOpts(colorspace),
    quality: 80,
    progressive: false,
    ...(overrides.size === undefined ? {} : { jxlVariant: false }),
    raw,
    edits: [],
    ...overrides,
  });

  const expectThumbCall = (opts: unknown, targetPath: unknown = expect.any(String)) =>
    expect(mocks.media.generateThumbnail).toHaveBeenCalledWith(rawBuffer, opts, targetPath);

  const expectVideoThumbTranscode = (
    nth: number | null,
    filter: string | null,
    extra: Record<string, unknown> = {},
  ) => {
    const expected = expect.objectContaining({
      inputOptions: ['-ss', '0.333', '-sws_flags', 'accurate_rnd+full_chroma_int'],
      twoPass: false,
      ...(filter ? { outputOptions: expect.arrayContaining([...VIDEO_THUMB_BASE_FLAGS, filter]) } : {}),
      ...extra,
    });
    if (nth === null) {
      expect(mocks.media.transcode).toHaveBeenCalledWith('/original/path.ext', expect.any(String), expected);
    } else {
      expect(mocks.media.transcode).toHaveBeenNthCalledWith(nth, '/original/path.ext', expect.any(String), expected);
    }
  };

  const expectPersonThumbCall = (source: unknown, decode: unknown, options: unknown) =>
    expect(mocks.media.generatePersonThumbnail).toHaveBeenCalledWith(source, decode, options, expect.any(String));

  const initMediaSuite = () => {
    const ctx = newTestService(MediaService);
    sut = ctx.sut;
    mocks = ctx.mocks;
    // a file with no picture is recorded as such, so catch-up does not queue it again (FL-1777)
    mocks.assetJob.setNoPicture.mockResolvedValue();
    mocks.assetJob.setHdrRenditionGivenUp.mockResolvedValue();
    mocks.assetFile.getVariantPathsByAssetFilePaths.mockResolvedValue([]);
    // Keep the child batch orchestration real while stubbing its native I/O. The pool tests exercise IPC.
    let decodeFailure: unknown;
    const operations = Object.assign(new SharpOperations(), {
      decodeImage: async (...args: Parameters<SharpOperations['decodeImage']>) => {
        try {
          return await mocks.media.decodeImage(...args);
        } catch (error) {
          decodeFailure = error;
          throw error;
        }
      },
      generateThumbhash: mocks.media.generateThumbhash,
      generateThumbnail: mocks.media.generateThumbnail,
      getImageMetadata: mocks.media.getImageMetadata,
    });
    mocks.media.generateImageThumbnails.mockImplementation(async (...args) => {
      decodeFailure = undefined;
      try {
        return await operations.generateImageThumbnails(...args);
      } catch (error) {
        if (decodeFailure instanceof SharpOperationError) {
          throw new SharpOperationError(decodeFailure.message, true);
        }
        throw decodeFailure ?? error;
      }
    });
    mocks.asset.update.mockResolvedValue(undefined);
    // FL-39: without retained video history the handler keeps its single-master path.
    mocks.assetEdit.getRequestedVideoVersion.mockResolvedValue(undefined);
  };
  beforeEach(initMediaSuite);

  it('instantiates cleanly', () => {
    expect(sut).toBeInstanceOf(MediaService);
  });

  describe('durable thumbnail selection', () => {
    it('includes missing original HDR renditions only behind the HDR processing gate', async () => {
      try {
        const query = { where: vi.fn() };
        query.where.mockReturnValue(query);
        mocks.assetJob.selectionForThumbnailJob.mockReturnValue(query as never);
        mocks.person.selectionForThumbnails.mockReturnValue(query as never);
        await sut.handleQueueGenerateThumbnails({ force: false });
        expect(mocks.assetJob.selectionForThumbnailJob).toHaveBeenCalledWith({
          force: false,
          fullsizeEnabled: false,
          hdrBackfill: true,
        });
      } finally {
        vi.unstubAllEnvs();
      }
    });
    it.each([true, false])(
      'materializes normal and edited stages without holding a stream (force=%s)',
      async (force) => {
        const query = { where: vi.fn() };
        query.where.mockReturnValue(query);
        mocks.assetJob.selectionForThumbnailJob.mockReturnValue(query as never);
        mocks.person.selectionForThumbnails.mockReturnValue(query as never);
        await sut.handleQueueGenerateThumbnails({ force });
        expect(mocks.assetJob.selectionForThumbnailJob).toHaveBeenCalledWith({
          force,
          fullsizeEnabled: false,
          hdrBackfill: true,
        });
        expect(mocks.job.queueSelection).toHaveBeenCalledWith(JobName.AssetGenerateThumbnails, query);
        expect(mocks.job.queueSelection).toHaveBeenCalledWith(JobName.AssetEditThumbnailGeneration, query);
        expect(mocks.assetJob.streamForThumbnailJob).not.toHaveBeenCalled();
        expect(mocks.person.selectionForThumbnails).toHaveBeenCalledWith(force);
        expect(mocks.job.queueSelection).toHaveBeenCalledWith(JobName.PersonGenerateThumbnail, query);
        expect(mocks.person.getAll).not.toHaveBeenCalled();
      },
    );

    it('keeps profile repair as an explicit durable cleanup stage without running it in enumeration', async () => {
      const query = { where: vi.fn() };
      query.where.mockReturnValue(query);
      mocks.assetJob.selectionForThumbnailJob.mockReturnValue(query as never);
      mocks.person.selectionForThumbnails.mockReturnValue(query as never);
      mocks.job.collectFollowups.mockImplementation(async (collect) => {
        await collect();
      });
      const queueForce = { force: true };
      await sut.handleQueueGenerateThumbnails(queueForce);
      expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.ProfileImageRepair, data: {} });
      expect(mocks.person.update).not.toHaveBeenCalled();
    });
  });

  describe('onBootstrap: RAW decoder update (FL-1355)', () => {
    beforeEach(() => {
      vi.spyOn(sut['storageCore'], 'getVideoInterfaces').mockResolvedValue({ dri: [], mali: false });
      mocks.assetJob.getRawRungAssetIds.mockResolvedValue(['asset-1', 'asset-2']);
      mocks.serverInfo.getBuildVersions.mockResolvedValue({ libraw: 'LibRaw 0.22.3-Release' } as never);
    });

    it('only notes the decoder on the first start', async () => {
      mocks.systemMetadata.get.mockResolvedValue(null);
      await sut.onBootstrap();
      expect(mocks.job.queueAll).not.toHaveBeenCalled();
      expect(mocks.systemMetadata.set).toHaveBeenCalledWith(RAW_DECODER_VERSION_KEY, {
        version: 'LibRaw 0.22.3-Release',
      });
    });

    it('does nothing while the decoder is the same', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ version: 'LibRaw 0.22.3-Release' });
      await sut.onBootstrap();
      expect(mocks.assetJob.getRawRungAssetIds).not.toHaveBeenCalled();
      expect(mocks.systemMetadata.set).not.toHaveBeenCalled();
    });

    it('tries every file the old decoder could not render again', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ version: 'LibRaw 0.22.0-Release' });
      await sut.onBootstrap();
      expect(mocks.job.queueAll).toHaveBeenCalledExactlyOnceWith([
        { name: JobName.AssetGenerateThumbnails, data: { id: 'asset-1' } },
        { name: JobName.AssetGenerateThumbnails, data: { id: 'asset-2' } },
      ]);
      expect(mocks.systemMetadata.set).toHaveBeenCalledWith(RAW_DECODER_VERSION_KEY, {
        version: 'LibRaw 0.22.3-Release',
      });
    });

    it('starts all the same when the decoder cannot be asked', async () => {
      mocks.serverInfo.getBuildVersions.mockRejectedValue(new Error('no decoder'));
      await expect(sut.onBootstrap()).resolves.toBeUndefined();
    });
  });

  describe('queueing file migration', () => {
    it('prunes empty directories and enqueues asset and person migration jobs', async () => {
      const targetAsset = AssetFactory.create();
      const targetPerson = PersonFactory.create();
      const { assetJob, job, person, storage } = mocks;

      assetJob.streamForMigrationJob.mockReturnValue(makeStream([targetAsset]));
      job.getJobCounts.mockResolvedValue({ active: 1, waiting: 0 } as JobCounts);
      person.getAll.mockReturnValue(makeStream([targetPerson]));

      const status = await sut.handleQueueMigration();
      expect(status).toBe(JobStatus.Success);
      expect(storage.removeEmptyDirs).toHaveBeenCalledTimes(2);
      expect(job.queueAll).toHaveBeenCalledWith([{ name: JobName.AssetFileMigration, data: { id: targetAsset.id } }]);
      const personMigrationJob = {
        name: JobName.PersonFileMigration,
        data: { ownerId: targetPerson.ownerId, personGroupId: targetPerson.personGroupId },
      };
      expect(job.queueAll).toHaveBeenCalledWith([personMigrationJob]);
    });
  });

  describe('asset file migration', () => {
    it('returns Failed without moving when asset record is absent and not gone', async () => {
      const { assetJob, move } = mocks;
      assetJob.getForMigrationJob.mockResolvedValue(undefined);
      assetJob.isGone.mockResolvedValue(false);

      await expect(sut.handleAssetMigration({ id: 'missing-id' })).resolves.toBe(JobStatus.Failed);
      expect(move.getByEntity).not.toHaveBeenCalled();
    });

    it('relocates fullsize, preview, and thumbnail derivatives to canonical nested paths', async () => {
      const fileTypes = [AssetFileType.FullSize, AssetFileType.Preview, AssetFileType.Thumbnail];
      const item = AssetFactory.from().files(fileTypes).build();
      const { assetJob, move } = mocks;
      assetJob.getForMigrationJob.mockResolvedValue(item);
      move.create.mockResolvedValue(makeMoveRecord(item.id));

      await expect(sut.handleAssetMigration({ id: item.id })).resolves.toBe(JobStatus.Success);
      expect(move.create).toHaveBeenCalledTimes(3);
      for (const [idx, pathType, suffix] of [
        [0, AssetFileType.FullSize, 'fullsize.jpeg'],
        [1, AssetFileType.Preview, 'preview.jpeg'],
        [2, AssetFileType.Thumbnail, 'thumbnail.webp'],
      ] as const) {
        expect(move.create).toHaveBeenCalledWith({
          entityId: item.id,
          pathType,
          oldPath: item.files[idx].path,
          newPath: expectedThumbPath(item.ownerId, item.id, suffix),
        });
      }
    });

    it("never moves a shared generated file into a non-primary asset's folder", async () => {
      const asset = AssetFactory.from()
        .file({ type: AssetFileType.Preview, physicalFileId: 'shared-preview' })
        .file({ type: AssetFileType.Thumbnail, physicalFileId: 'own-thumbnail' })
        .build();
      mocks.assetJob.getForMigrationJob.mockResolvedValue(asset);
      mocks.physicalFile.getPhysicalFile.mockImplementation((id: string) =>
        Promise.resolve({ id, canonicalAssetId: id === 'own-thumbnail' ? asset.id : 'primary-asset' } as never),
      );
      mocks.move.create.mockResolvedValue({
        entityId: asset.id,
        id: 'move-id',
        newPath: '/new/path',
        oldPath: '/old/path',
        pathType: AssetPathType.Original,
      });

      await expect(sut.handleAssetMigration({ id: asset.id })).resolves.toBe(JobStatus.Success);

      expect(mocks.move.create).not.toHaveBeenCalledWith(expect.objectContaining({ pathType: AssetFileType.Preview }));
      expect(mocks.move.create).toHaveBeenCalledWith(expect.objectContaining({ pathType: AssetFileType.Thumbnail }));
    });

    it("never moves a generated file with no physical file that another asset (a partner copy's source) owns", async () => {
      const asset = AssetFactory.from()
        .file({ type: AssetFileType.Preview, path: '/data/thumbs/source/preview.jpeg', physicalFileId: null })
        .file({ type: AssetFileType.Thumbnail, path: '/data/thumbs/own/thumbnail.webp', physicalFileId: null })
        .build();
      mocks.assetJob.getForMigrationJob.mockResolvedValue(asset);
      mocks.physicalFile.getGeneratedPathPrimaryAssetId.mockImplementation((path: string) =>
        Promise.resolve(path === '/data/thumbs/source/preview.jpeg' ? 'source-asset' : asset.id),
      );
      mocks.move.create.mockResolvedValue({
        entityId: asset.id,
        id: 'move-id',
        newPath: '/new/path',
        oldPath: '/old/path',
        pathType: AssetPathType.Original,
      });

      await expect(sut.handleAssetMigration({ id: asset.id })).resolves.toBe(JobStatus.Success);

      expect(mocks.move.create).not.toHaveBeenCalledWith(expect.objectContaining({ pathType: AssetFileType.Preview }));
      expect(mocks.move.create).toHaveBeenCalledWith(expect.objectContaining({ pathType: AssetFileType.Thumbnail }));
    });
  });

  describe('thumbnail generation', () => {
    let rawInfo!: RawImageInfo;

    const initThumbnailMocks = () => {
      rawInfo = stubRawDecode();
      const { person, ocr, media, assetJob } = mocks;
      person.getFaces.mockResolvedValue([]);
      ocr.getByAssetId.mockResolvedValue([]);
      vi.mocked(renderRawWithLibRaw).mockReset();
      vi.mocked(renderRawWithLibRaw).mockResolvedValue(renderedRawBuffer);
      assetJob.setRawRung.mockResolvedValue();
      // The ladder's first rung alone, as these tests knew it; the FL-1355 tests replace it.
      media.renderRaw.mockImplementation(async (input, options) => {
        const signal = options?.signal;
        try {
          return { rung: 'libraw', buffer: await renderRawWithLibRaw(input, signal) };
        } catch (error) {
          if (error instanceof RawRenderError && !['cancelled', 'io'].includes(error.reason)) {
            error.ladderExhausted = true;
          }
          throw error;
        }
      });
    };
    beforeEach(initThumbnailMocks);

    it.each([AssetFileType.HdrPreview, AssetFileType.Preview, AssetFileType.Thumbnail])(
      'persists rendition identity only in the durable publication transaction (%s)',
      async (type) => {
        const context = {
          claim: { id: 'job', token: 'attempt', name: JobName.AssetGenerateThumbnails },
          signal: new AbortController().signal,
          adoptions: [],
          afterCommit: [],
          followups: [],
          buffering: false,
        } as unknown as QueueExecution;
        const identity = 'aa'.repeat(32);
        const db = new Kysely({
          dialect: {
            createDriver: () => new DummyDriver(),
            createAdapter: () => new PostgresAdapter(),
            createIntrospector: (db) => new PostgresIntrospector(db),
            createQueryCompiler: () => new PostgresQueryCompiler(),
          },
        });
        const execute = vi.spyOn(db.getExecutor(), 'executeQuery').mockResolvedValue({ rows: [] });
        await queueExecution.run(context, () =>
          sut['stageGeneratedFiles'](
            [],
            [
              {
                assetId: newUuid(),
                type,
                path: '/rendition.jpg',
                isEdited: false,
                isProgressive: false,
                isTransparent: false,
                renditionIdentity: identity,
              },
            ],
          ),
        );
        expect(execute).not.toHaveBeenCalled();
        expect(context.adoptions).toHaveLength(1);
        await context.adoptions[0](db as never);
        expect(execute).toHaveBeenCalledWith(
          expect.objectContaining({
            sql: expect.stringContaining('"renditionIdentity" = excluded."renditionIdentity"'),
            parameters: expect.arrayContaining([identity]),
          }),
          undefined,
        );
        await db.destroy();
      },
    );

    it('keeps full resolution available for web images with unknown encoding', async () => {
      const asset = getForGenerateThumbnail(AssetFactory.from({ originalFileName: 'image.png' }).exif().build());
      const result = await sut['extractOriginalImage'](asset, {
        ...defaults.image,
        fullsize: { ...defaults.image.fullsize, enabled: false },
      });
      expect(result.convertFullsize).toBe(true);
      expect(mocks.media.generateImageThumbnails).toHaveBeenCalledWith(
        asset.originalPath,
        expect.objectContaining({ size: undefined }),
        expect.anything(),
      );
    });

    it('publishes a PQ or HLG photo together with its HDR copies, whose base is its only ordinary picture', async () => {
      try {
        const contentChecksum = Buffer.alloc(32, 2);
        mocks.crypto.hashFile.mockResolvedValue(contentChecksum);
        const asset = AssetFactory.from({
          checksum: Buffer.alloc(20, 1),
          checksumAlgorithm: ChecksumAlgorithm.sha1Path,
        })
          .exif({
            imageEncoding: {
              dynamicRange: 'hdr',
              gainMap: 'none',
              reconstructionAvailable: true,
            },
          })
          .build();
        mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
        mocks.media.generateHdrRenditions.mockImplementation((_source, outputs) =>
          Promise.resolve(
            outputs.map((output) => ({
              path: output.path,
              width: output.size ?? 100,
              height: output.size ?? 100,
              gamut: 1,
              encoding: { dynamicRange: 'hdr', gainMap: 'iso-21496', reconstructionAvailable: true },
            })),
          ),
        );
        mocks.media.generateImageThumbnails.mockResolvedValue({
          info: rawInfo,
          thumbhash: Buffer.from('hash'),
          isTransparent: false,
        });
        await sut.handleGenerateThumbnails({ id: asset.id });
        expect(mocks.job.queue).not.toHaveBeenCalledWith(
          expect.objectContaining({ name: JobName.AssetGenerateThumbnails }),
        );
        expect(mocks.media.generateHdrRenditions).toHaveBeenCalledOnce();
        expect(mocks.media.generateHdrRenditions).toHaveBeenCalledWith(
          asset.originalPath,
          expect.any(Array),
          undefined,
          undefined,
          contentChecksum,
        );
        expect(mocks.media.generateImageThumbnails).toHaveBeenCalledWith(
          expect.stringContaining('hdr_fullsize'),
          expect.anything(),
          expect.anything(),
        );
        expect(mocks.asset.upsertFiles).toHaveBeenCalledWith(
          expect.arrayContaining([
            expect.objectContaining({
              type: AssetFileType.HdrPreview,
              renditionIdentity: expect.stringMatching(/^[a-f0-9]{64}$/),
            }),
            expect.objectContaining({
              type: AssetFileType.HdrFullSize,
              renditionIdentity: expect.stringMatching(/^[a-f0-9]{64}$/),
            }),
            expect.objectContaining({ type: AssetFileType.FullSize }),
            expect.objectContaining({ type: AssetFileType.Preview }),
            expect.objectContaining({ type: AssetFileType.Thumbnail }),
          ]),
        );
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it.each([ChecksumAlgorithm.sha1File, ChecksumAlgorithm.sha256File])(
      'uses the stored %s content checksum rather than accepting changed original bytes',
      async (checksumAlgorithm) => {
        try {
          const checksum = Buffer.alloc(checksumAlgorithm === ChecksumAlgorithm.sha1File ? 20 : 32, 1);
          const asset = AssetFactory.from({ checksum, checksumAlgorithm })
            .exif({
              imageEncoding: { dynamicRange: 'hdr', gainMap: 'iso-21496', reconstructionAvailable: true },
            })
            .build();
          mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
          mocks.media.generateHdrRenditions.mockRejectedValue(new Error('IMAGE_SOURCE_CHANGED'));
          await expect(sut.handleGenerateThumbnails({ id: asset.id, hdrCopies: true })).rejects.toThrow(
            'IMAGE_SOURCE_CHANGED',
          );
          expect(mocks.media.generateHdrRenditions).toHaveBeenCalledWith(
            asset.originalPath,
            expect.any(Array),
            undefined,
            undefined,
            checksum,
          );
          expect(mocks.crypto.hashFile).not.toHaveBeenCalled();
          expect(mocks.asset.upsertFiles).not.toHaveBeenCalled();
          expect(mocks.asset.deleteFiles).not.toHaveBeenCalled();
        } finally {
          vi.unstubAllEnvs();
        }
      },
    );

    const gainMapPhoto = () =>
      AssetFactory.from({ checksum: Buffer.alloc(20, 1), checksumAlgorithm: ChecksumAlgorithm.sha1File }).exif({
        imageEncoding: { dynamicRange: 'hdr', gainMap: 'ultra-hdr', reconstructionAvailable: true },
      });

    it('publishes the ordinary thumbnails of a gain-map photo without waiting for its HDR copies', async () => {
      const asset = gainMapPhoto()
        .file({ type: AssetFileType.HdrPreview, path: '/data/thumbs/hdr_preview.jpeg' })
        .build();
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
      mocks.media.generateImageThumbnails.mockResolvedValue({
        info: rawInfo,
        thumbhash: Buffer.from('hash'),
        isTransparent: false,
      });

      await expect(sut.handleGenerateThumbnails({ id: asset.id })).resolves.toBe(JobStatus.Success);

      expect(mocks.media.generateHdrRenditions).not.toHaveBeenCalled();
      expect(mocks.media.generateImageThumbnails.mock.calls[0][0]).toBe(asset.originalPath);
      const files = mocks.asset.upsertFiles.mock.calls[0][0].map((file) => file.type);
      expect(files).toEqual(expect.arrayContaining([AssetFileType.Preview, AssetFileType.Thumbnail]));
      // the copy it already has is left to the job that replaces it
      expect(files).not.toContain(AssetFileType.HdrPreview);
      expect(mocks.asset.deleteFiles).not.toHaveBeenCalled();
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.AssetGenerateThumbnails,
        data: { id: asset.id, hdrCopies: true },
      });
    });

    it('takes a set-aside photo along to its HDR copies when the run does', async () => {
      const asset = gainMapPhoto().build();
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
      mocks.media.generateImageThumbnails.mockResolvedValue({
        info: rawInfo,
        thumbhash: Buffer.from('hash'),
        isTransparent: false,
      });
      await sut.handleGenerateThumbnails({ id: asset.id, includeSetAside: true });
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.AssetGenerateThumbnails,
        data: { id: asset.id, hdrCopies: true, includeSetAside: true },
      });
    });

    it('makes only the HDR copies in their own job', async () => {
      const asset = gainMapPhoto().file({ type: AssetFileType.Preview }).build();
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
      mocks.media.generateHdrRenditions.mockImplementation((_source, outputs) =>
        Promise.resolve(
          outputs.map((output) => ({
            path: output.path,
            width: 100,
            height: 100,
            gamut: 1 as const,
            encoding: { dynamicRange: 'hdr' as const, gainMap: 'iso-21496', reconstructionAvailable: true },
          })),
        ),
      );

      await expect(sut.handleGenerateThumbnails({ id: asset.id, hdrCopies: true })).resolves.toBe(JobStatus.Success);

      expect(mocks.media.generateHdrRenditions.mock.calls[0][1][1]).toMatchObject({ fit: true });
      expect(mocks.media.generateImageThumbnails).not.toHaveBeenCalled();
      expect(mocks.asset.upsertFiles.mock.calls[0][0].map((file) => file.type)).toEqual([
        AssetFileType.HdrPreview,
        AssetFileType.HdrFullSize,
      ]);
      expect(mocks.asset.deleteFiles).not.toHaveBeenCalled();
      expect(mocks.job.queue).not.toHaveBeenCalledWith(
        expect.objectContaining({ name: JobName.AssetGenerateThumbnails }),
      );
    });

    it('has no HDR copies to make for an ordinary photo', async () => {
      const asset = AssetFactory.from()
        .exif({ imageEncoding: { dynamicRange: 'sdr', gainMap: 'none', reconstructionAvailable: false } })
        .build();
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
      await expect(sut.handleGenerateThumbnails({ id: asset.id, hdrCopies: true })).resolves.toBe(JobStatus.Skipped);
      expect(mocks.media.generateHdrRenditions).not.toHaveBeenCalled();
    });

    it.each([new Error('INVALID_GAIN_MAP'), new SharpResourceLimitError('over budget')])(
      'stops trying for HDR copies that cannot be made (%s), and forgets an earlier one only when its file is gone',
      async (error) => {
        const asset = gainMapPhoto()
          .file({ type: AssetFileType.Preview })
          .file({ type: AssetFileType.HdrPreview, path: '/data/thumbs/hdr_preview.jpeg' })
          .file({ type: AssetFileType.HdrFullSize, path: '/data/thumbs/hdr_fullsize.jpeg' })
          .build();
        mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
        mocks.media.generateHdrRenditions.mockRejectedValue(error);
        mocks.storage.checkFileExists.mockImplementation((path) =>
          Promise.resolve(path !== '/data/thumbs/hdr_fullsize.jpeg'),
        );

        await sut.handleGenerateThumbnails({ id: asset.id, hdrCopies: true });

        expect(mocks.assetJob.setHdrRenditionGivenUp).toHaveBeenCalledWith(asset.id, asset.checksum);
        expect(mocks.asset.upsertFiles).not.toHaveBeenCalled();
        expect(mocks.asset.deleteFiles.mock.calls[0][0]).toEqual([
          expect.objectContaining({ path: '/data/thumbs/hdr_fullsize.jpeg' }),
        ]);
      },
    );

    it('makes the ordinary thumbnails of a PQ photo from the original when its full-size HDR copy had to shrink', async () => {
      const asset = AssetFactory.from({ checksum: Buffer.alloc(20, 1), checksumAlgorithm: ChecksumAlgorithm.sha1File })
        .exif({ imageEncoding: { dynamicRange: 'hdr', gainMap: 'none', reconstructionAvailable: true } })
        .build();
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
      mocks.media.generateImageThumbnails.mockResolvedValue({
        info: rawInfo,
        thumbhash: Buffer.from('hash'),
        isTransparent: false,
      });
      mocks.media.generateHdrRenditions.mockImplementation((_source, outputs) =>
        Promise.resolve(
          outputs.map((output) => ({
            path: output.path,
            width: 100,
            height: 100,
            gamut: 1 as const,
            encoding: { dynamicRange: 'hdr' as const, gainMap: 'iso-21496', reconstructionAvailable: true },
            ...(output.fit && { fitted: true }),
          })),
        ),
      );
      await sut.handleGenerateThumbnails({ id: asset.id });
      expect(mocks.media.generateImageThumbnails.mock.calls[0][0]).toBe(asset.originalPath);
      expect(mocks.asset.upsertFiles.mock.calls[0][0].map((file) => file.type)).toEqual(
        expect.arrayContaining([AssetFileType.HdrPreview, AssetFileType.HdrFullSize]),
      );
    });

    it.each(['Sharp operation timed out', 'ENOSPC: no space left on device, write', 'IMAGE_SOURCE_CHANGED'])(
      'fails the job, to be tried again, when HDR generation stops with "%s"',
      async (reason) => {
        const asset = AssetFactory.from()
          .exif({ imageEncoding: { dynamicRange: 'hdr', gainMap: 'iso-21496', reconstructionAvailable: true } })
          .build();
        mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
        mocks.media.generateHdrRenditions.mockRejectedValue(new Error(reason));
        await expect(sut.handleGenerateThumbnails({ id: asset.id, hdrCopies: true })).rejects.toThrow(reason);
        expect(mocks.assetJob.setHdrRenditionGivenUp).not.toHaveBeenCalled();
        expect(mocks.asset.upsertFiles).not.toHaveBeenCalled();
      },
    );

    it('submits one image batch without returning decoded pixels to the service', async () => {
      const asset = AssetFactory.from()
        .exif({ imageEncoding: { dynamicRange: 'sdr', gainMap: 'none', reconstructionAvailable: false } })
        .build();
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
      mocks.media.generateImageThumbnails.mockResolvedValue({
        info: rawInfo,
        thumbhash: Buffer.from('hash'),
        isTransparent: false,
      });

      await sut.handleGenerateThumbnails({ id: asset.id });

      expect(mocks.media.generateImageThumbnails).toHaveBeenCalledOnce();
      expect(mocks.media.decodeImage).not.toHaveBeenCalled();
      expect(mocks.media.generateThumbhash).not.toHaveBeenCalled();
      expect(mocks.media.generateThumbnail).not.toHaveBeenCalled();
      expect(mocks.asset.upsertFiles).toHaveBeenCalledWith([
        expect.objectContaining({ type: AssetFileType.Preview }),
        expect.objectContaining({ type: AssetFileType.Thumbnail }),
      ]);
    });

    it('fails thumbnail generation when asset is missing and not deleted', async () => {
      const { assetJob, media, asset } = mocks;
      assetJob.getForGenerateThumbnailJob.mockResolvedValue(undefined);
      assetJob.isGone.mockResolvedValue(false);

      await expect(sut.handleGenerateThumbnails({ id: 'missing-id' })).resolves.toBe(JobStatus.Failed);
      expect(media.generateThumbnail).not.toHaveBeenCalled();
      expect(asset.update).not.toHaveBeenCalled();
    });

    it('skips, without a retry, thumbnails for an asset deleted since the job was queued', async () => {
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(void 0);
      mocks.assetJob.isGone.mockResolvedValue(true);
      await expect(sut.handleGenerateThumbnails({ id: 'deleted' })).resolves.toBe(JobStatus.Skipped);
      expect(mocks.assetJob.isGone).toHaveBeenCalledWith('deleted');
      expect(mocks.media.generateThumbnail).not.toHaveBeenCalled();
    });

    it('skips thumbnail generation for unrecognized asset types', async () => {
      const unknownType = 'foo' as AssetType;
      const unknown = AssetFactory.from({ type: unknownType }).exif().build();
      const { assetJob, media, asset } = mocks;
      assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(unknown));

      await expect(sut.handleGenerateThumbnails({ id: unknown.id })).resolves.toBe(JobStatus.Skipped);
      expect(media.generateThumbnail).not.toHaveBeenCalled();
      expect(asset.update).not.toHaveBeenCalled();
    });

    describe('fonts (FL-1359)', () => {
      const font = (originalFileName = 'Anton.ttf') => {
        const asset = AssetFactory.from({ type: AssetType.Other, originalFileName }).exif().build();
        mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
        mocks.storage.stat.mockResolvedValue({ size: 42_000 } as never);
        return asset;
      };

      it('keeps the font’s facts and makes its thumbnail and preview a specimen set in the font', async () => {
        const asset = font();
        mocks.media.readFontFacts.mockResolvedValue(
          readFontFacts(readFileSync('resources/studio-fonts/anton-latin-400-normal.ttf'), 'Anton.ttf'),
        );

        await expect(sut.handleGenerateThumbnails({ id: asset.id })).resolves.toBe(JobStatus.Success);

        expect(mocks.asset.upsertFont).toHaveBeenCalledWith(
          asset.id,
          expect.objectContaining({ family: 'Anton', style: 'Regular', weight: 400, scripts: ['latin'] }),
        );
        expect(mocks.media.renderFontSpecimen).toHaveBeenCalledExactlyOnceWith(
          asset.originalPath,
          { family: 'Anton', text: expect.stringContaining('Aa') },
          [
            expect.objectContaining({ path: expect.stringContaining('_preview'), size: 1440 }),
            expect.objectContaining({ path: expect.stringContaining('_thumbnail'), size: 250 }),
          ],
        );
        expect(mocks.asset.upsertFiles).toHaveBeenCalledWith(
          expect.arrayContaining([
            expect.objectContaining({ assetId: asset.id, type: AssetFileType.Preview }),
            expect.objectContaining({ assetId: asset.id, type: AssetFileType.Thumbnail }),
          ]),
        );
      });

      it('gives a font that cannot be read or drawn a plain tile with its name, and never fails', async () => {
        const asset = font('Lodge Serif.otf');
        mocks.media.readFontFacts.mockRejectedValue(new Error('Command failed: the font reader ran out of time'));
        mocks.media.renderFontSpecimen.mockRejectedValueOnce(new Error('Sharp child closed (SIGSEGV)'));

        await expect(sut.handleGenerateThumbnails({ id: asset.id })).resolves.toBe(JobStatus.Success);

        expect(mocks.asset.upsertFont).toHaveBeenCalledWith(
          asset.id,
          expect.objectContaining({ family: 'Lodge Serif', glyphCount: 0 }),
        );
        expect(mocks.media.renderFontSpecimen).toHaveBeenLastCalledWith(
          null,
          { family: 'Lodge Serif', text: 'Lodge Serif' },
          expect.any(Array),
        );
        expect(mocks.job.queue).not.toHaveBeenCalledWith(
          expect.objectContaining({ name: JobName.MediaHealthFixAsset }),
        );
      });

      it('does not read a font larger than the limit into memory', async () => {
        const asset = font();
        mocks.storage.stat.mockResolvedValue({ size: 300 * 1024 * 1024 } as never);

        await expect(sut.handleGenerateThumbnails({ id: asset.id })).resolves.toBe(JobStatus.Success);

        expect(mocks.media.readFontFacts).not.toHaveBeenCalled();
        expect(mocks.media.renderFontSpecimen).toHaveBeenCalledExactlyOnceWith(
          null,
          expect.anything(),
          expect.any(Array),
        );
      });

      it('reads a Type 1 font’s name with ExifTool', async () => {
        const asset = font('lodge.pfb');
        mocks.metadata.readTags.mockResolvedValue({ FamilyName: 'Lodge', Weight: 'Bold', ItalicAngle: 0 } as never);

        await expect(sut.handleGenerateThumbnails({ id: asset.id })).resolves.toBe(JobStatus.Success);

        expect(mocks.asset.upsertFont).toHaveBeenCalledWith(
          asset.id,
          expect.objectContaining({ family: 'Lodge', style: 'Bold', italic: false }),
        );
        expect(mocks.media.renderFontSpecimen).toHaveBeenCalledWith(
          asset.originalPath,
          expect.objectContaining({ family: 'Lodge' }),
          expect.any(Array),
        );
      });
    });

    it('rejects video thumbnail generation when no video stream is present', async () => {
      const clip = AssetFactory.from({ type: AssetType.Video }).exif().build();
      const { assetJob, media, asset } = mocks;
      assetJob.getForGenerateThumbnailJob.mockResolvedValue(
        attachProbe(getForGenerateThumbnail(clip), probeStub.noVideoStreams),
      );

      await expect(sut.handleGenerateThumbnails({ id: clip.id })).rejects.toThrow();
      expect(media.generateThumbnail).not.toHaveBeenCalled();
      expect(asset.update).not.toHaveBeenCalled();
    });

    describe('a full thumbnails drive (FL-1324)', () => {
      const GB = 1_000_000_000;
      const inQueue = () =>
        ({
          claim: { id: newUuid(), data: {}, attempt: 1, safeToRetry: true },
          signal: new AbortController().signal,
          adoptions: [],
          followups: [],
          progress: vi.fn(),
        }) as unknown as QueueExecution;
      const full = () => Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });

      it('waits for room instead of failing, and warns once', async () => {
        const asset = AssetFactory.from().exif().build();
        mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
        mocks.media.generateThumbnail.mockRejectedValue(full());
        const context = inQueue();

        await expect(queueExecution.run(context, () => sut.handleGenerateThumbnails({ id: asset.id }))).rejects.toThrow(
          JobDependencyUnavailable,
        );
        expect(context.dependencyReason).toBe('local-capacity');
        expect(mocks.logger.warn).toHaveBeenCalledWith(expect.stringContaining('thumbnails drive is full'));
        expect(mocks.asset.upsertFiles).not.toHaveBeenCalled();
      });

      it('recognises a full drive reported only in a child process message', async () => {
        const asset = AssetFactory.from().exif().build();
        mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
        mocks.media.generateThumbnail.mockRejectedValue(
          new SharpOperationError('VipsForeignSave: write: No space left on device'),
        );
        const context = inQueue();

        await expect(queueExecution.run(context, () => sut.handleGenerateThumbnails({ id: asset.id }))).rejects.toThrow(
          JobDependencyUnavailable,
        );
      });

      it('does not try again until the drive has room, then carries on', async () => {
        const asset = AssetFactory.from().exif().build();
        mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
        mocks.media.generateThumbnail.mockRejectedValueOnce(full());
        await expect(
          queueExecution.run(inQueue(), () => sut.handleGenerateThumbnails({ id: asset.id })),
        ).rejects.toThrow(JobDependencyUnavailable);
        mocks.media.generateThumbnail.mockClear();

        // still full: the next job waits without decoding the photo again
        mocks.storage.checkDiskUsage.mockResolvedValue({ available: 0.2 * GB, free: 0.2 * GB, total: 500 * GB });
        await expect(
          queueExecution.run(inQueue(), () => sut.handleGenerateThumbnails({ id: asset.id })),
        ).rejects.toThrow(JobDependencyUnavailable);
        expect(mocks.storage.checkDiskUsage).toHaveBeenCalledWith(expect.stringMatching(/thumbs$/));
        expect(mocks.media.generateThumbnail).not.toHaveBeenCalled();

        // room again: thumbnails carry on
        mocks.storage.checkDiskUsage.mockResolvedValue({ available: 50 * GB, free: 50 * GB, total: 500 * GB });
        await expect(queueExecution.run(inQueue(), () => sut.handleGenerateThumbnails({ id: asset.id }))).resolves.toBe(
          JobStatus.Success,
        );
        expect(mocks.media.generateThumbnail).toHaveBeenCalled();
      });

      it('leaves other failures, and calls made outside the queue, as they were', async () => {
        const asset = AssetFactory.from().exif().build();
        mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
        mocks.media.generateThumbnail.mockRejectedValueOnce(new Error('corrupt'));
        await expect(
          queueExecution.run(inQueue(), () => sut.handleGenerateThumbnails({ id: asset.id })),
        ).rejects.toThrow('corrupt');

        mocks.media.generateThumbnail.mockRejectedValueOnce(full());
        await expect(sut.handleGenerateThumbnails({ id: asset.id })).rejects.toThrow('ENOSPC');
      });
    });

    describe('in an on-demand library (FL-980)', () => {
      const onDemand = (asset: ReturnType<AssetFactory['build']>) => ({
        ...getForGenerateThumbnail(asset),
        libraryThumbnailMode: LibraryThumbnailMode.OnDemand,
      });
      const machineLearningOff = { machineLearning: { enabled: false } };

      it('makes nothing for a scanned photo with no thumbnails yet: they wait for its first view', async () => {
        const asset = AssetFactory.from().exif().build();
        mocks.systemMetadata.get.mockResolvedValue(machineLearningOff);
        mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(onDemand(asset));

        expect(await sut.handleGenerateThumbnails({ id: asset.id, source: 'upload' })).toEqual(JobStatus.Skipped);

        expect(mocks.media.generateImageThumbnails).not.toHaveBeenCalled();
        expect(mocks.asset.update).not.toHaveBeenCalled();
      });

      it('makes them when a view asks, or when the photo has some already', async () => {
        const asset = AssetFactory.from().exif().build();
        mocks.systemMetadata.get.mockResolvedValue(machineLearningOff);
        mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(onDemand(asset));
        expect(await sut.handleGenerateThumbnails({ id: asset.id, onDemand: true })).toEqual(JobStatus.Success);

        const made = AssetFactory.from().file({ type: AssetFileType.Thumbnail }).exif().build();
        mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(onDemand(made));
        expect(await sut.handleGenerateThumbnails({ id: made.id })).toEqual(JobStatus.Success);

        expect(mocks.media.generateImageThumbnails).toHaveBeenCalledTimes(2);
      });

      it('makes nothing again for a view whose photo has everything by now', async () => {
        const asset = AssetFactory.from({ thumbhash: Buffer.from('thumbhash') })
          .file({ type: AssetFileType.Thumbnail })
          .file({ type: AssetFileType.Preview })
          .exif()
          .build();
        mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(onDemand(asset));

        expect(await sut.handleGenerateThumbnails({ id: asset.id, onDemand: true })).toEqual(JobStatus.Skipped);
        expect(mocks.media.generateImageThumbnails).not.toHaveBeenCalled();
      });

      it('skips thumbnail generation during import even when smart search and faces are on (FL-2033)', async () => {
        // the default settings have both on
        const asset = AssetFactory.from().exif().build();
        mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(onDemand(asset));

        expect(await sut.handleGenerateThumbnails({ id: asset.id, source: 'upload' })).toEqual(JobStatus.Skipped);
        expect(mocks.media.generateImageThumbnails).not.toHaveBeenCalled();
      });
    });

    it('skips hidden assets without rendering thumbnails', async () => {
      const hidden = AssetFactory.from({ visibility: AssetVisibility.Hidden }).exif().build();
      const { assetJob, media, asset } = mocks;
      assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(hidden));

      const status = await sut.handleGenerateThumbnails({ id: hidden.id });

      expect(status).toBe(JobStatus.Skipped);
      expect(media.generateThumbnail).not.toHaveBeenCalled();
      expect(asset.update).not.toHaveBeenCalled();
    });

    it('never renders a partner copy with a live source: it takes the source files instead (FL-1287)', async () => {
      const asset = AssetFactory.from().exif().build();
      const sourceId = newUuid();
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
      mocks.partnerOrigin.getLiveSourceId.mockResolvedValue(sourceId);
      mocks.partnerOrigin.shareGeneratedFiles.mockResolvedValue(['/thumbs/copy-own.webp']);

      expect(await sut.handleGenerateThumbnails({ id: asset.id })).toEqual(JobStatus.Skipped);

      expect(mocks.partnerOrigin.getLiveSourceId).toHaveBeenCalledWith(asset.id);
      expect(mocks.partnerOrigin.shareGeneratedFiles).toHaveBeenCalledExactlyOnceWith(sourceId);
      expect(mocks.job.queue).toHaveBeenCalledExactlyOnceWith({
        name: JobName.FileDelete,
        data: { files: ['/thumbs/copy-own.webp'] },
      });
      expect(mocks.media.generateThumbnail).not.toHaveBeenCalled();
      expect(mocks.media.generateImageThumbnails).not.toHaveBeenCalled();
      expect(mocks.asset.update).not.toHaveBeenCalled();
    });

    it('hands freshly rendered files to the partner copies made before them (FL-1287)', async () => {
      const asset = AssetFactory.from().exif().build();
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));

      expect(await sut.handleGenerateThumbnails({ id: asset.id })).toEqual(JobStatus.Success);

      expect(mocks.media.generateImageThumbnails).toHaveBeenCalled();
      expect(mocks.partnerOrigin.shareGeneratedFiles).toHaveBeenCalledExactlyOnceWith(asset.id);
      expect(mocks.job.queue).not.toHaveBeenCalledWith(expect.objectContaining({ name: JobName.FileDelete }));
    });

    it('queues deletion of superseded preview path when output path changes', async () => {
      const item = AssetFactory.from().file({ type: AssetFileType.Preview }).exif().build();
      const { systemMetadata, assetJob } = mocks;
      systemMetadata.get.mockResolvedValue({ image: { thumbnail: { format: ImageFormat.Webp } } });
      assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(item));

      await sut.handleGenerateThumbnails({ id: item.id });

      expectFileDelete(expect.arrayContaining([item.files[0].path]));
    });

    it('regenerating thumbnails of a sealed asset reads the original through withPlainCopy and queues LockedSeal afterwards', async () => {
      const asset = AssetFactory.from().exif().files([AssetFileType.Preview, AssetFileType.Thumbnail]).build();
      const locked = await lockedFixture(asset.ownerId);
      try {
        locked.loadKey();
        const originalPath = await locked.seal('IMG_0001.jpg', 'jpeg bytes', 'image/jpeg');
        mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue({
          ...getForGenerateThumbnail(asset),
          originalPath,
        });
        mocks.media.generateThumbhash.mockResolvedValue(Buffer.from('a thumbhash', 'utf8'));
        mocks.asset.getLockedEncryptionItems.mockResolvedValue([
          { id: asset.id, ownerId: asset.ownerId, pending: false, mode: 'pin' as const },
        ]);
        const seen: string[] = [];
        mocks.media.decodeImage.mockImplementation(async (input) => {
          if (typeof input === 'string') {
            seen.push(input);
            expect(await readFile(input, 'utf8')).toBe('jpeg bytes');
          }
          return { data: rawBuffer, info: rawInfo as OutputInfo };
        });

        await expect(sut.handleGenerateThumbnails({ id: asset.id })).resolves.toBe(JobStatus.Success);

        expect(seen.length).toBeGreaterThan(0);
        expect(seen.every((path) => path.startsWith(locked.tmp) && path.endsWith('/IMG_0001.jpg'))).toBe(true);
        expect(await locked.copiesLeft()).toBe(0);
        expect(mocks.asset.getLockedEncryptionItems).toHaveBeenCalledWith([asset.id]);
        expect(mocks.job.queueAll).toHaveBeenCalledWith([{ name: JobName.LockedSeal, data: { id: asset.id } }]);
        expect(mocks.job.collectFollowups).toHaveBeenCalledExactlyOnceWith(expect.any(Function));
      } finally {
        await locked.cleanup();
      }
    });

    it('looks for the DJI sidecar of a sealed video beside its stored path, not its plain copy (FL-1285)', async () => {
      const asset = AssetFactory.from({ type: AssetType.Video }).exif().build();
      const locked = await lockedFixture(asset.ownerId);
      try {
        locked.loadKey();
        const originalPath = await locked.seal('DJI_0001.MP4', 'video bytes', 'video/mp4');
        const storedSidecar = join(dirname(originalPath), 'DJI_0001.SRT');
        mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue({
          ...getForGenerateThumbnail(asset),
          ...probeStub.videoStreamH264,
          originalPath,
        });
        mocks.asset.getLockedEncryptionItems.mockResolvedValue([
          { id: asset.id, ownerId: asset.ownerId, pending: false, mode: 'pin' as const },
        ]);
        mocks.storage.readFile.mockImplementation((path: string) =>
          path === storedSidecar
            ? Promise.resolve(Buffer.from('1\n00:00:00,000 --> 00:00:00,033\n[iso : 100] [color_md : d_log]\n'))
            : Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })),
        );

        await expect(sut.handleGenerateThumbnails({ id: asset.id })).resolves.toBe(JobStatus.Success);

        // the file itself is read from the plain copy...
        const [readFrom] = mocks.media.readContainerLogSignals.mock.calls[0];
        expect(readFrom.startsWith(locked.tmp)).toBe(true);
        // ...and the sidecar beside the stored original
        expect(mocks.storage.readFile).toHaveBeenCalledWith(storedSidecar, expect.anything());
        expect(mocks.storage.readFile.mock.calls.every(([path]) => !path.startsWith(locked.tmp))).toBe(true);
        expect(mocks.media.ensureColorLut).toHaveBeenCalledWith(
          'frameleaf-log-v1-d-log-d-gamut-tv-33.cube',
          expect.any(Function),
        );
      } finally {
        await locked.cleanup();
      }
    });

    it('defers (no error) when a sealed original has no loaded key', async () => {
      const asset = AssetFactory.from().exif().files([AssetFileType.Preview, AssetFileType.Thumbnail]).build();
      const locked = await lockedFixture(asset.ownerId);
      try {
        const originalPath = await locked.seal('IMG_0001.jpg', 'jpeg bytes', 'image/jpeg');
        mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue({
          ...getForGenerateThumbnail(asset),
          originalPath,
        });
        const context = {
          claim: { id: 'job-locked', token: 'attempt', attempt: 1, name: JobName.AssetGenerateThumbnails, data: {} },
          signal: new AbortController().signal,
          adoptions: [],
          followups: [],
        } as unknown as QueueExecution;
        await expect(queueExecution.run(context, () => sut.handleGenerateThumbnails({ id: asset.id }))).rejects.toThrow(
          LockedKeyUnavailableError,
        );
        expect(context.dependencyReason).toBe('locked-key-unavailable');
        expect(mocks.media.decodeImage).not.toHaveBeenCalled();
        expect(mocks.job.queueAll).not.toHaveBeenCalledWith([{ name: JobName.LockedSeal, data: { id: asset.id } }]);
      } finally {
        await locked.cleanup();
      }
    });

    it('encodes wide-gamut Adobe RGB images in Display P3 colorspace', async () => {
      const wideExif = { imageEncoding: SDR_ENCODING, profileDescription: 'Adobe RGB', bitsPerSample: 14 };
      const pairTypes = [AssetFileType.Preview, AssetFileType.Thumbnail];
      const wideAsset = AssetFactory.from().exif(wideExif).files(pairTypes).build();
      const hashBytes = Buffer.from('a thumbhash', 'utf8');
      const { assetJob, media, storage, asset } = mocks;
      assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(wideAsset));
      media.generateThumbhash.mockResolvedValue(hashBytes);

      await sut.handleGenerateThumbnails({ id: wideAsset.id });

      expect(storage.mkdirSync).toHaveBeenCalledWith(expect.any(String));
      expect(media.decodeImage).toHaveBeenCalledExactlyOnceWith(
        wideAsset.originalPath,
        decodeOpts(Colorspace.P3, 1440),
      );
      expect(media.generateThumbnail).toHaveBeenCalledTimes(2);
      expectThumbCall(makeThumbOpts(Colorspace.P3, rawInfo, { format: ImageFormat.Jpeg, size: 1440 }));
      expectThumbCall(makeThumbOpts(Colorspace.P3, rawInfo, { format: ImageFormat.Webp, size: 250 }));
      const thumbhashOpts = Object.assign(decodeOpts(Colorspace.P3), { raw: rawInfo, edits: [] });
      expect(media.generateThumbhash).toHaveBeenCalledExactlyOnceWith(rawBuffer, thumbhashOpts);
      const anyPath = expect.any(String);
      expect(asset.upsertFiles).toHaveBeenCalledWith(
        pairTypes.map((type) => ({ assetId: wideAsset.id, type, path: anyPath, ...BASE_FILE_FLAGS })),
      );
      expect(asset.update).toHaveBeenCalledWith({ id: wideAsset.id, thumbhash: hashBytes });
    });

    it('renders preview and thumbnail frames for an SDR 2160p video', async () => {
      const clip = AssetFactory.from({ type: AssetType.Video, originalPath: '/original/path.ext' }).exif().build();
      const { assetJob, storage, asset } = mocks;
      assetJob.getForGenerateThumbnailJob.mockResolvedValue(
        attachProbe(getForGenerateThumbnail(clip), probeStub.videoStream2160p),
      );

      await sut.handleGenerateThumbnails({ id: clip.id });

      expect(storage.mkdirSync).toHaveBeenCalledWith(expect.any(String));
      const expectedFilter = [
        'fps=12:start_time=0:eof_action=pass:round=down',
        'thumbnail=12',
        String.raw`select=gt(scene\,0.1)-eq(prev_selected_n\,n)+isnan(prev_selected_n)+gt(n\,20)`,
        'trim=end_frame=2',
        'reverse',
        'scale=-2:1440:flags=lanczos+accurate_rnd+full_chroma_int:out_range=pc',
      ].join(',');
      expectVideoThumbTranscode(4, expectedFilter);
      const anyPath = expect.any(String);
      expect(asset.upsertFiles).toHaveBeenCalledWith(
        [AssetFileType.Preview, AssetFileType.Thumbnail].map((type) => ({
          assetId: clip.id,
          type,
          path: anyPath,
          renditionIdentity: expect.stringMatching(HEX_64),
          ...BASE_FILE_FLAGS,
        })),
      );
    });

    it('should thumbnail a raw 360° video from its stitched equirectangular picture (FL-968)', async () => {
      const asset = AssetFactory.from({ type: AssetType.Video, originalPath: '/original/path.insv' })
        .exif({ projectionType: 'DUAL_FISHEYE', make: 'Insta360', model: 'Insta360 X3' })
        .build();
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue({
        ...getForGenerateThumbnail(asset),
        ...probeStub.videoStream2160p,
      });
      mocks.media.probe.mockResolvedValue({
        ...videoInfoStub.videoStreamH264,
        videoStreams: [{ ...videoInfoStub.videoStreamH264.videoStreams[0], index: 0, width: 5760, height: 2880 }],
      });

      await sut.handleGenerateThumbnails({ id: asset.id });

      expect(mocks.media.probe).toHaveBeenCalledWith('/original/path.insv');
      const commands = mocks.media.transcode.mock.calls.map((call) => call[2].outputOptions);
      expect(commands.length).toBeGreaterThan(0);
      for (const options of commands) {
        expect(options).not.toContain('-vf');
        expect(options.slice(0, 2)).toEqual(['-map', '[stitched]']);
        expect(options[options.indexOf('-filter_complex') + 1]).toContain(
          'reverse,v360=input=dfisheye:output=equirect:ih_fov=200:iv_fov=200:w=2880:h=1440:interp=cubic',
        );
      }
      expect(commands.at(-1)![commands.at(-1)!.indexOf('-filter_complex') + 1]).toContain('scale=-2:250');
    });

    it('should probe video metadata when persisted video metadata is missing', async () => {
      const asset = AssetFactory.from({ type: AssetType.Video, originalPath: '/original/path.ext' }).exif().build();
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue({
        ...getForGenerateThumbnail(asset),
        videoStream: null,
        format: null,
      });
      mocks.storage.checkFileExists.mockResolvedValue(true);
      mocks.media.probe.mockResolvedValue(videoInfoStub.videoStream2160p);

      await expect(sut.handleGenerateThumbnails({ id: asset.id })).resolves.toBe(JobStatus.Success);

      expect(mocks.media.probe).toHaveBeenCalledWith('/original/path.ext');
      expect(mocks.media.transcode).toHaveBeenCalledWith('/original/path.ext', expect.any(String), expect.any(Object));
      expect(mocks.asset.upsertFiles).toHaveBeenCalledWith([
        {
          assetId: asset.id,
          type: AssetFileType.Preview,
          path: expect.any(String),
          renditionIdentity: expect.stringMatching(/^[a-f0-9]{64}$/),
          isEdited: false,
          isProgressive: false,
          isTransparent: false,
        },
        {
          assetId: asset.id,
          type: AssetFileType.Thumbnail,
          path: expect.any(String),
          renditionIdentity: expect.stringMatching(/^[a-f0-9]{64}$/),
          isEdited: false,
          isProgressive: false,
          isTransparent: false,
        },
      ]);
    });

    it('skips a file with sound only: there is no picture, and nothing is wrong with it (FL-1357)', async () => {
      const asset = AssetFactory.from({ type: AssetType.Video, originalPath: '/original/path.ext' }).exif().build();
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue({
        ...getForGenerateThumbnail(asset),
        videoStream: null,
        format: null,
      });
      mocks.storage.checkFileExists.mockResolvedValue(true);
      mocks.media.probe.mockResolvedValue({ videoStreams: [], audioStreams: [], format: {} } as any);

      await expect(sut.handleGenerateThumbnails({ id: asset.id })).resolves.toBe(JobStatus.Skipped);
      expect(mocks.media.transcode).not.toHaveBeenCalled();
    });

    it('skips cinema RAW that ffmpeg cannot open, without failing or retrying (FL-1357)', async () => {
      const asset = AssetFactory.from({ type: AssetType.Video, originalPath: '/original/A001_C001.braw' })
        .exif()
        .build();
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue({
        ...getForGenerateThumbnail(asset),
        videoStream: null,
        format: null,
      });
      mocks.storage.checkFileExists.mockResolvedValue(true);
      mocks.media.probe.mockRejectedValue(new Error('ffprobe exited with code 1: Invalid data found'));

      await expect(sut.handleGenerateThumbnails({ id: asset.id })).resolves.toBe(JobStatus.Skipped);
      expect(mocks.job.queue).not.toHaveBeenCalledWith(expect.objectContaining({ name: JobName.MediaHealthFixAsset }));
      // recorded, so catching up leaves it alone until the original changes
      expect(mocks.assetJob.setNoPicture).toHaveBeenCalledWith(asset.id, asset.checksum);
    });

    it('should wrap probe failures with a descriptive error preserving the cause', async () => {
      const asset = AssetFactory.from({ type: AssetType.Video, originalPath: '/original/path.ext' }).exif().build();
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue({
        ...getForGenerateThumbnail(asset),
        videoStream: null,
        format: null,
      });
      mocks.storage.checkFileExists.mockResolvedValue(true);
      const probeError = new Error('ffprobe exited with code 1');
      mocks.media.probe.mockRejectedValue(probeError);

      const promise = sut.handleGenerateThumbnails({ id: asset.id });
      await expect(promise).rejects.toThrow(
        `Failed to probe video metadata for asset ${asset.id}: ffprobe exited with code 1`,
      );
      await expect(promise).rejects.toMatchObject({ cause: probeError });
      expect(mocks.media.transcode).not.toHaveBeenCalled();
    });

    it('sends a video that will not open to Library care, unless care asked or only the path matches', async () => {
      const originalPath = '/library/moov atom not found/clip.mov';
      const asset = AssetFactory.from({ type: AssetType.Video, originalPath }).exif().build();
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue({
        ...getForGenerateThumbnail(asset),
        videoStream: null,
        format: null,
      });
      mocks.storage.checkFileExists.mockResolvedValue(true);
      const care = { name: JobName.MediaHealthFixAsset, data: { id: asset.id, from: 'preview' } };

      mocks.media.probe.mockRejectedValue(new Error(`ffprobe exited with code 1: moov atom not found ${originalPath}`));
      await expect(sut.handleGenerateThumbnails({ id: asset.id })).resolves.toBe(JobStatus.Skipped);
      expect(mocks.job.queue).toHaveBeenCalledExactlyOnceWith(care);

      mocks.job.queue.mockClear();
      await expect(sut.handleGenerateThumbnails({ id: asset.id, afterCare: true })).rejects.toThrow('moov atom');
      expect(mocks.job.queue).not.toHaveBeenCalledWith(care);

      mocks.media.probe.mockRejectedValue(new Error(`ffprobe exited with code 1: read failed ${originalPath}`));
      await expect(sut.handleGenerateThumbnails({ id: asset.id })).rejects.toThrow('Failed to probe');
      expect(mocks.job.queue).not.toHaveBeenCalledWith(care);
    });

    it('should throw an "original file missing" error before probing when the file does not exist', async () => {
      const asset = AssetFactory.from({ type: AssetType.Video, originalPath: '/original/path.ext' }).exif().build();
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue({
        ...getForGenerateThumbnail(asset),
        videoStream: null,
        format: null,
      });
      mocks.storage.checkFileExists.mockResolvedValue(false);

      await expect(sut.handleGenerateThumbnails({ id: asset.id })).rejects.toThrow(
        `Cannot probe video metadata for asset ${asset.id}: original file missing at /original/path.ext`,
      );
      expect(mocks.media.probe).not.toHaveBeenCalled();
      expect(mocks.media.transcode).not.toHaveBeenCalled();
    });

    it('should score multiple video thumbnail candidates and render the best timestamp', async () => {
      const asset = AssetFactory.from({ type: AssetType.Video, originalPath: '/original/path.ext' }).exif().build();
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue({
        ...getForGenerateThumbnail(asset),
        ...probeStub.videoStream2160p,
        format: { ...probeStub.videoStream2160p.format, duration: 120_000 },
      });
      mocks.media.scoreThumbnailCandidate
        .mockResolvedValueOnce(10)
        .mockResolvedValueOnce(80)
        .mockResolvedValueOnce(30)
        .mockResolvedValueOnce(20);

      await sut.handleGenerateThumbnails({ id: asset.id });

      expect(mocks.media.scoreThumbnailCandidate).toHaveBeenCalledTimes(4);
      expect(mocks.media.transcode).toHaveBeenCalledTimes(6);
      expect(mocks.media.transcode).toHaveBeenNthCalledWith(
        2,
        '/original/path.ext',
        expect.stringContaining('_candidate_1'),
        expect.objectContaining({
          inputOptions: expect.arrayContaining(['-ss', '42']),
        }),
      );
      expect(mocks.media.transcode).toHaveBeenNthCalledWith(
        5,
        '/original/path.ext',
        expect.any(String),
        expect.objectContaining({
          inputOptions: expect.arrayContaining(['-ss', '42']),
        }),
      );
      expect(mocks.media.transcode).toHaveBeenNthCalledWith(
        6,
        '/original/path.ext',
        expect.any(String),
        expect.objectContaining({
          inputOptions: expect.arrayContaining(['-ss', '42']),
        }),
      );
    });

    it("cuts a video's thumbnail at the cover its owner chose, without scoring candidates (FL-59)", async () => {
      const asset = AssetFactory.from({ type: AssetType.Video, originalPath: '/original/path.ext' }).exif().build();
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue({
        ...getForGenerateThumbnail(asset),
        ...probeStub.videoStream2160p,
        format: { ...probeStub.videoStream2160p.format, duration: 120_000 },
        coverTimestampMs: 64_500,
      });

      await sut.handleGenerateThumbnails({ id: asset.id });

      expect(mocks.media.scoreThumbnailCandidate).not.toHaveBeenCalled();
      expect(mocks.media.transcode).toHaveBeenCalledTimes(2);
      for (const call of [1, 2]) {
        expect(mocks.media.transcode).toHaveBeenNthCalledWith(
          call,
          '/original/path.ext',
          expect.any(String),
          expect.objectContaining({
            inputOptions: expect.arrayContaining(['-ss', '64.5']),
          }),
        );
      }
    });

    it('gives changed canonical covers independent paths while matching video renders share identity', async () => {
      const asset = AssetFactory.from({ type: AssetType.Video, originalPath: '/original/path.ext' }).exif().build();
      const render = async (coverTimestampMs: number) => {
        mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue({
          ...getForGenerateThumbnail(asset),
          ...probeStub.videoStream2160p,
          format: { ...probeStub.videoStream2160p.format, duration: 120_000 },
          coverTimestampMs,
        });
        await sut.handleGenerateThumbnails({ id: asset.id });
        return mocks.asset.upsertFiles.mock.calls.at(-1)![0];
      };
      const first = await render(1000),
        changed = await render(64_500),
        matching = await render(64_500);
      expect(first[0].path).not.toBe(changed[0].path);
      expect(first[1].path).not.toBe(changed[1].path);
      expect(first[0].renditionIdentity).toMatch(/^[a-f0-9]{64}$/);
      expect(changed[0].renditionIdentity).not.toBe(first[0].renditionIdentity);
      expect(matching[0].renditionIdentity).toBe(changed[0].renditionIdentity);
      expect(matching[0].path).toBe(changed[0].path);
    });

    it('keeps a cover chosen near the end of a video clear of its final stretch (FL-59)', async () => {
      const asset = AssetFactory.from({ type: AssetType.Video, originalPath: '/original/path.ext' }).exif().build();
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue({
        ...getForGenerateThumbnail(asset),
        ...probeStub.videoStream2160p,
        format: { ...probeStub.videoStream2160p.format, duration: 120_000 },
        coverTimestampMs: 119_900,
      });

      await sut.handleGenerateThumbnails({ id: asset.id });

      expect(mocks.media.transcode).toHaveBeenNthCalledWith(
        1,
        '/original/path.ext',
        expect.any(String),
        expect.objectContaining({
          inputOptions: expect.arrayContaining(['-ss', '115']),
        }),
      );
    });

    it('should ignore obviously mismatched duration units when picking video thumbnail candidates', async () => {
      const asset = AssetFactory.from({ type: AssetType.Video, originalPath: '/original/path.ext' }).exif().build();
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue({
        ...getForGenerateThumbnail(asset),
        ...probeStub.videoStream2160p,
        videoStream: { ...probeStub.videoStream2160p.videoStream!, frameCount: 64_800, frameRate: 60 },
        format: { ...probeStub.videoStream2160p.format, duration: 1_080_000_000 },
      });
      mocks.media.scoreThumbnailCandidate
        .mockResolvedValueOnce(10)
        .mockResolvedValueOnce(80)
        .mockResolvedValueOnce(30)
        .mockResolvedValueOnce(20);

      await sut.handleGenerateThumbnails({ id: asset.id });

      expect(mocks.media.transcode).toHaveBeenNthCalledWith(
        2,
        '/original/path.ext',
        expect.stringContaining('_candidate_1'),
        expect.objectContaining({
          inputOptions: expect.arrayContaining(['-ss', '378']),
        }),
      );
      expect(mocks.media.transcode).toHaveBeenNthCalledWith(
        5,
        '/original/path.ext',
        expect.any(String),
        expect.objectContaining({
          inputOptions: expect.arrayContaining(['-ss', '378']),
        }),
      );
    });

    it('reads the stored duration in milliseconds when the container has no frame count', async () => {
      const asset = AssetFactory.from({ type: AssetType.Video, originalPath: '/original/path.webm' }).exif().build();
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue({
        ...getForGenerateThumbnail(asset),
        ...probeStub.videoStream2160p,
        videoStream: { ...probeStub.videoStream2160p.videoStream, frameCount: 0 },
        format: { ...probeStub.videoStream2160p.format, duration: 20_000 },
      });
      mocks.media.scoreThumbnailCandidate.mockResolvedValue(10);

      await sut.handleGenerateThumbnails({ id: asset.id });

      for (const [index, seconds] of ['4', '10', '16'].entries()) {
        expect(mocks.media.transcode).toHaveBeenNthCalledWith(
          index + 1,
          '/original/path.webm',
          expect.stringContaining(`_candidate_${index}`),
          expect.objectContaining({ inputOptions: expect.arrayContaining(['-ss', seconds]) }),
        );
      }
    });

    it('should use proportional candidate timestamps for short videos', async () => {
      const asset = AssetFactory.from({ type: AssetType.Video, originalPath: '/original/path.ext' }).exif().build();
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue({
        ...getForGenerateThumbnail(asset),
        ...probeStub.videoStream2160p,
        format: { ...probeStub.videoStream2160p.format, duration: 10_000 },
      });
      mocks.media.scoreThumbnailCandidate.mockResolvedValueOnce(10).mockResolvedValueOnce(80).mockResolvedValueOnce(30);

      await sut.handleGenerateThumbnails({ id: asset.id });

      expect(mocks.media.scoreThumbnailCandidate).toHaveBeenCalledTimes(3);
      expect(mocks.media.transcode).toHaveBeenCalledTimes(5);
      expect(mocks.media.transcode).toHaveBeenNthCalledWith(
        1,
        '/original/path.ext',
        expect.stringContaining('_candidate_0'),
        expect.objectContaining({
          inputOptions: expect.arrayContaining(['-ss', '2']),
        }),
      );
      expect(mocks.media.transcode).toHaveBeenNthCalledWith(
        2,
        '/original/path.ext',
        expect.stringContaining('_candidate_1'),
        expect.objectContaining({
          inputOptions: expect.arrayContaining(['-ss', '5']),
        }),
      );
      expect(mocks.media.transcode).toHaveBeenNthCalledWith(
        3,
        '/original/path.ext',
        expect.stringContaining('_candidate_2'),
        expect.objectContaining({
          inputOptions: expect.arrayContaining(['-ss', '8']),
        }),
      );
      expect(mocks.media.transcode).toHaveBeenNthCalledWith(
        4,
        '/original/path.ext',
        expect.any(String),
        expect.objectContaining({
          inputOptions: expect.arrayContaining(['-ss', '5']),
        }),
      );
      expect(mocks.media.transcode).toHaveBeenNthCalledWith(
        5,
        '/original/path.ext',
        expect.any(String),
        expect.objectContaining({
          inputOptions: expect.arrayContaining(['-ss', '5']),
        }),
      );
    });

    it('should spread candidate timestamps for clips just over 30s instead of collapsing onto the end', async () => {
      // Regression: durations of ~30-43s used to map every candidate through
      // Math.max(30, timestamp), collapsing them all onto ~30s. For a clip
      // barely over 30s that single value then clamped into the final 0.5s of
      // the runtime, where the fps/thumbnail filter chain (decoding only
      // keyframes via -skip_frame nointra) emits no frame, so ffmpeg aborted
      // the whole transcode with "Nothing was written into output file" --
      // breaking thumbnail and edited-video generation (e.g. rotating a video).
      const asset = AssetFactory.from({ type: AssetType.Video, originalPath: '/original/path.ext' }).exif().build();
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue({
        ...getForGenerateThumbnail(asset),
        ...probeStub.videoStream2160p,
        format: { ...probeStub.videoStream2160p.format, duration: 30_300 },
      });
      mocks.media.scoreThumbnailCandidate.mockResolvedValueOnce(10).mockResolvedValueOnce(80).mockResolvedValueOnce(30);

      await sut.handleGenerateThumbnails({ id: asset.id });

      // Three distinct candidates, all clear of the end-of-clip dead zone.
      expect(mocks.media.scoreThumbnailCandidate).toHaveBeenCalledTimes(3);
      expect(mocks.media.transcode).toHaveBeenNthCalledWith(
        1,
        '/original/path.ext',
        expect.stringContaining('_candidate_0'),
        expect.objectContaining({
          inputOptions: expect.arrayContaining(['-ss', '10.605']),
        }),
      );
      expect(mocks.media.transcode).toHaveBeenNthCalledWith(
        2,
        '/original/path.ext',
        expect.stringContaining('_candidate_1'),
        expect.objectContaining({
          inputOptions: expect.arrayContaining(['-ss', '16.665']),
        }),
      );
      expect(mocks.media.transcode).toHaveBeenNthCalledWith(
        3,
        '/original/path.ext',
        expect.stringContaining('_candidate_2'),
        expect.objectContaining({
          inputOptions: expect.arrayContaining(['-ss', '22.725']),
        }),
      );
      // Best-scoring candidate (index 1) is rendered for preview + thumbnail.
      expect(mocks.media.transcode).toHaveBeenNthCalledWith(
        4,
        '/original/path.ext',
        expect.any(String),
        expect.objectContaining({
          inputOptions: expect.arrayContaining(['-ss', '16.665']),
        }),
      );
      expect(mocks.media.transcode).toHaveBeenNthCalledWith(
        5,
        '/original/path.ext',
        expect.any(String),
        expect.objectContaining({
          inputOptions: expect.arrayContaining(['-ss', '16.665']),
        }),
      );
    });

    it('should fall back to the first frame when thumbnail candidates cannot be scored', async () => {
      const asset = AssetFactory.from({ type: AssetType.Video, originalPath: '/original/path.ext' }).exif().build();
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue({
        ...getForGenerateThumbnail(asset),
        ...probeStub.videoStream2160p,
        format: { ...probeStub.videoStream2160p.format, duration: 10_000 },
      });
      mocks.media.scoreThumbnailCandidate.mockRejectedValue(new Error('could not read candidate'));

      await sut.handleGenerateThumbnails({ id: asset.id });

      expect(mocks.media.scoreThumbnailCandidate).toHaveBeenCalledTimes(3);
      expect(mocks.media.transcode).toHaveBeenCalledTimes(5);
      expect(mocks.media.transcode).toHaveBeenNthCalledWith(
        4,
        '/original/path.ext',
        expect.any(String),
        expect.objectContaining({
          outputOptions: expect.arrayContaining([expect.stringContaining('start_time=0')]),
        }),
      );
      expect(mocks.media.transcode).toHaveBeenNthCalledWith(
        5,
        '/original/path.ext',
        expect.any(String),
        expect.objectContaining({
          outputOptions: expect.arrayContaining([expect.stringContaining('start_time=0')]),
        }),
      );
    });

    it('should seek and decode samples of a clip short enough to hold a single keyframe', async () => {
      // Regression: a 6s clip from x264 (a keyframe every 250 frames) has one
      // keyframe, its first frame. Decoding only keyframes via -skip_frame
      // nointra left every later start time without a frame, so ffmpeg wrote
      // nothing ("Conversion failed!") for all three candidates.
      const asset = AssetFactory.from({ type: AssetType.Video, originalPath: '/original/path.ext' }).exif().build();
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue({
        ...getForGenerateThumbnail(asset),
        ...probeStub.videoStream2160p,
        videoStream: { ...probeStub.videoStream2160p.videoStream!, frameCount: 144, frameRate: 24 },
        format: { ...probeStub.videoStream2160p.format, duration: 6000 },
      });
      mocks.media.scoreThumbnailCandidate.mockResolvedValueOnce(10).mockResolvedValueOnce(80).mockResolvedValueOnce(30);

      await sut.handleGenerateThumbnails({ id: asset.id });

      expect(mocks.media.transcode).toHaveBeenCalledTimes(5);
      for (const [call, startTime] of [1.2, 3, 4.8, 3, 3].entries()) {
        expect(mocks.media.transcode).toHaveBeenNthCalledWith(
          call + 1,
          '/original/path.ext',
          expect.any(String),
          expect.objectContaining({
            inputOptions: ['-ss', String(startTime), '-sws_flags', 'accurate_rnd+full_chroma_int'],
            outputOptions: expect.arrayContaining([expect.stringContaining('start_time=0:')]),
          }),
        );
      }
    });

    it('should seek and decode samples of a clip longer than one default GOP', async () => {
      const asset = AssetFactory.from({ type: AssetType.Video, originalPath: '/original/path.ext' }).exif().build();
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue({
        ...getForGenerateThumbnail(asset),
        ...probeStub.videoStream2160p,
        videoStream: { ...probeStub.videoStream2160p.videoStream!, frameCount: 251, frameRate: 24 },
        format: { ...probeStub.videoStream2160p.format, duration: 10_458 },
      });
      mocks.media.scoreThumbnailCandidate.mockResolvedValueOnce(10).mockResolvedValueOnce(80).mockResolvedValueOnce(30);

      await sut.handleGenerateThumbnails({ id: asset.id });

      expect(mocks.media.transcode).toHaveBeenCalledTimes(5);
      for (const [index, timestamp] of [2.092, 5.229, 8.366, 5.229, 5.229].entries()) {
        expect(mocks.media.transcode).toHaveBeenNthCalledWith(
          index + 1,
          '/original/path.ext',
          expect.any(String),
          expect.objectContaining({
            inputOptions: ['-ss', String(timestamp), '-sws_flags', 'accurate_rnd+full_chroma_int'],
          }),
        );
      }
    });

    it('converts the thumbnail and preview of a Log video to Rec.709 (FL-1285)', async () => {
      const asset = AssetFactory.from({ type: AssetType.Video, originalPath: '/original/path.ext' }).exif().build();
      const { videoStream } = probeStub.videoStreamH264;
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue({
        ...getForGenerateThumbnail(asset),
        ...probeStub.videoStreamH264,
        videoStream: {
          ...videoStream!,
          colorPrimaries: ColorPrimaries.Bt2020,
          colorMatrix: ColorMatrix.Bt2020Nc,
          colorTransfer: ColorTransfer.Unknown,
        },
      });
      mocks.media.readContainerLogSignals.mockResolvedValue({
        sampleEntryLogTag: 'com.apple.rec2020.apple-log',
        sonyCaptureGamma: null,
        sonyCaptureGamut: null,
      });
      await sut.handleGenerateThumbnails({ id: asset.id });

      expect(mocks.media.readContainerLogSignals).toHaveBeenCalledWith('/original/path.ext');
      expect(mocks.metadata.readLogVideoTags).toHaveBeenCalledWith('/original/path.ext');
      expect(mocks.media.ensureColorLut).toHaveBeenCalledWith(
        'frameleaf-log-v1-apple-log-rec2020-tv-33.cube',
        expect.any(Function),
      );
      const lut = '/tmp/frameleaf-color-luts/frameleaf-log-v1-apple-log-rec2020-tv-33.cube';
      for (const size of [250, 1440]) {
        expect(mocks.media.transcode).toHaveBeenCalledWith(
          '/original/path.ext',
          expect.any(String),
          expect.objectContaining({
            outputOptions: expect.arrayContaining([
              '-vf',
              String.raw`fps=12:start_time=0:eof_action=pass:round=down,thumbnail=12,select=gt(scene\,0.1)-eq(prev_selected_n\,n)+isnan(prev_selected_n)+gt(n\,20),trim=end_frame=2,reverse,` +
                (size < 1080 ? `scale=-2:${size}:flags=lanczos+accurate_rnd+full_chroma_int:out_range=pc:` : 'scale=') +
                `in_color_matrix=bt2020:in_range=tv,format=gbrp16le,lut3d=file=${lut}:interp=tetrahedral,` +
                'scale=out_color_matrix=bt709:out_range=pc,format=yuv420p,' +
                'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=pc',
            ]),
          }),
        );
      }
    });

    it('leaves an ordinary video thumbnail alone when its camera tags say nothing about Log (FL-1285)', async () => {
      const asset = AssetFactory.from({ type: AssetType.Video, originalPath: '/original/path.ext' }).exif().build();
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue({
        ...getForGenerateThumbnail(asset),
        ...probeStub.videoStreamH264,
      });
      mocks.metadata.readLogVideoTags.mockResolvedValue({ Make: 'SONY', PictureProfile: 'Gamma Movie (PP1)' });
      await sut.handleGenerateThumbnails({ id: asset.id });

      expect(mocks.media.ensureColorLut).not.toHaveBeenCalled();
      for (const call of mocks.media.transcode.mock.calls) {
        expect((call[2] as { outputOptions: string[] }).outputOptions.join(' ')).not.toContain('lut3d');
      }
    });

    it('still makes the thumbnail when the Log check cannot read the file (FL-1285)', async () => {
      const asset = AssetFactory.from({ type: AssetType.Video, originalPath: '/original/path.ext' }).exif().build();
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue({
        ...getForGenerateThumbnail(asset),
        ...probeStub.videoStreamH264,
      });
      mocks.media.readContainerLogSignals.mockRejectedValue(new Error('EACCES'));
      await sut.handleGenerateThumbnails({ id: asset.id });

      expect(mocks.media.transcode).toHaveBeenCalled();
      expect(mocks.media.ensureColorLut).not.toHaveBeenCalled();
    });

    it('tone-maps HDR video thumbnails without checking Log signals', async () => {
      const clip = AssetFactory.from({ type: AssetType.Video, originalPath: '/original/path.ext' }).exif().build();
      const { assetJob, media, storage, asset } = mocks;
      assetJob.getForGenerateThumbnailJob.mockResolvedValue(
        attachProbe(getForGenerateThumbnail(clip), probeStub.videoStreamHDR),
      );

      await sut.handleGenerateThumbnails({ id: clip.id });

      expect(media.readContainerLogSignals).not.toHaveBeenCalled();
      expect(storage.mkdirSync).toHaveBeenCalledWith(expect.any(String));
      const hdrFilter = [
        'fps=12:start_time=0:eof_action=pass:round=down',
        'thumbnail=12',
        String.raw`select=gt(scene\,0.1)-eq(prev_selected_n\,n)+isnan(prev_selected_n)+gt(n\,20)`,
        'trim=end_frame=2',
        'reverse',
        'scale=-2:250:flags=lanczos+accurate_rnd+full_chroma_int:out_range=pc',
        TONEMAP_HABLE_709,
      ].join(',');
      expectVideoThumbTranscode(5, hdrFilter);
      const anyPath = expect.any(String);
      expect(asset.upsertFiles).toHaveBeenCalledWith(
        [AssetFileType.Preview, AssetFileType.Thumbnail].map((type) => ({
          assetId: clip.id,
          type,
          path: anyPath,
          renditionIdentity: expect.stringMatching(HEX_64),
          ...BASE_FILE_FLAGS,
        })),
      );
    });

    it('forces single-pass encoding for video thumbnails even when twoPass is configured', async () => {
      const clip = AssetFactory.from({ type: AssetType.Video, originalPath: '/original/path.ext' }).exif().build();
      const { systemMetadata, assetJob } = mocks;
      systemMetadata.get.mockResolvedValue({ ffmpeg: { twoPass: true, maxBitrate: '5000k' } });
      assetJob.getForGenerateThumbnailJob.mockResolvedValue(
        attachProbe(getForGenerateThumbnail(clip), probeStub.videoStreamHDR),
      );

      await sut.handleGenerateThumbnails({ id: clip.id });

      const hdrFilter = [
        'fps=12:start_time=0:eof_action=pass:round=down',
        'thumbnail=12',
        String.raw`select=gt(scene\,0.1)-eq(prev_selected_n\,n)+isnan(prev_selected_n)+gt(n\,20)`,
        'trim=end_frame=2',
        'reverse',
        'scale=-2:250:flags=lanczos+accurate_rnd+full_chroma_int:out_range=pc',
        TONEMAP_HABLE_709,
      ].join(',');
      expectVideoThumbTranscode(5, hdrFilter);
    });

    it('keeps intra frames intact when decoding MTS video thumbnails', async () => {
      const clip = AssetFactory.from({ type: AssetType.Video, originalPath: '/original/path.ext' }).exif().build();
      const { assetJob } = mocks;
      assetJob.getForGenerateThumbnailJob.mockResolvedValue(
        attachProbe(getForGenerateThumbnail(clip), probeStub.videoStreamMTS),
      );

      await sut.handleGenerateThumbnails({ id: clip.id });

      expectVideoThumbTranscode(null, null, { outputOptions: expect.any(Array), progress: expect.any(Object) });
    });

    it('applies hevc_metadata bitstream filter to override reserved color tags', async () => {
      const clip = AssetFactory.from({ type: AssetType.Video, originalPath: '/original/path.ext' }).exif().build();
      const { assetJob } = mocks;
      assetJob.getForGenerateThumbnailJob.mockResolvedValue(
        attachProbe(getForGenerateThumbnail(clip), probeStub.videoStreamReserved),
      );

      await sut.handleGenerateThumbnails({ id: clip.id });

      const bsfArgs = splitFlags(
        '-bsf:0 hevc_metadata=colour_primaries=1:matrix_coefficients=1:transfer_characteristics=1',
      );
      expectVideoThumbTranscode(null, null, {
        inputOptions: expect.arrayContaining(bsfArgs),
        outputOptions: expect.any(Array),
        progress: expect.any(Object),
      });
    });

    it('keeps even-dimension scaling (-2:1440) when QSV hardware acceleration is configured', async () => {
      const clip = AssetFactory.from({ type: AssetType.Video, originalPath: '/original/path.ext' }).exif().build();
      const { systemMetadata, assetJob } = mocks;
      systemMetadata.get.mockResolvedValue({ ffmpeg: { accel: TranscodeHardwareAcceleration.Qsv } });
      assetJob.getForGenerateThumbnailJob.mockResolvedValue(
        attachProbe(getForGenerateThumbnail(clip), probeStub.videoStream2160p),
      );

      await sut.handleGenerateThumbnails({ id: clip.id });

      expectVideoThumbTranscode(null, null, {
        inputOptions: expect.any(Array),
        outputOptions: expect.arrayContaining([expect.stringContaining('scale=-2:1440')]),
      });
    });

    it.each(Object.values(ImageFormat))('writes image preview using configured format %s', async (format) => {
      const item = AssetFactory.from().exif({ imageEncoding: SDR_ENCODING }).build();
      const { systemMetadata, assetJob, media, storage } = mocks;
      systemMetadata.get.mockResolvedValue({ image: { preview: { format } } });
      assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(item));
      media.generateThumbhash.mockResolvedValue(Buffer.from('a thumbhash', 'utf8'));

      await sut.handleGenerateThumbnails({ id: item.id });

      expect(storage.mkdirSync).toHaveBeenCalledWith(expect.any(String));
      expect(media.decodeImage).toHaveBeenCalledExactlyOnceWith(item.originalPath, decodeOpts(Colorspace.Srgb, 1440));
      expect(media.generateThumbnail).toHaveBeenCalledTimes(2);
      expectThumbCall(
        makeThumbOpts(Colorspace.Srgb, rawInfo, { format, size: 1440 }),
        expectedThumbPath(item.ownerId, item.id, `preview.${format}`),
      );
      expectThumbCall(
        makeThumbOpts(Colorspace.Srgb, rawInfo, { format: ImageFormat.Webp, size: 250 }),
        expectedThumbPath(item.ownerId, item.id, 'thumbnail.webp'),
      );
    });

    it.each(Object.values(ImageFormat))('writes image thumbnail using configured format %s', async (format) => {
      const item = AssetFactory.from().exif({ imageEncoding: SDR_ENCODING }).build();
      const { systemMetadata, assetJob, media, storage } = mocks;
      systemMetadata.get.mockResolvedValue({ image: { thumbnail: { format } } });
      assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(item));
      media.generateThumbhash.mockResolvedValue(Buffer.from('a thumbhash', 'utf8'));

      await sut.handleGenerateThumbnails({ id: item.id });

      expect(storage.mkdirSync).toHaveBeenCalledWith(expect.any(String));
      expect(media.decodeImage).toHaveBeenCalledExactlyOnceWith(item.originalPath, decodeOpts(Colorspace.Srgb, 1440));
      expect(media.generateThumbnail).toHaveBeenCalledTimes(2);
      expectThumbCall(
        makeThumbOpts(Colorspace.Srgb, rawInfo, { format: ImageFormat.Jpeg, size: 1440 }),
        expectedThumbPath(item.ownerId, item.id, 'preview.jpeg'),
      );
      expectThumbCall(
        makeThumbOpts(Colorspace.Srgb, rawInfo, { format, size: 250 }),
        expectedThumbPath(item.ownerId, item.id, `thumbnail.${format}`),
      );
    });

    it.each([
      {
        label: 'enables progressive JPEG only on preview when preview.progressive is true',
        config: { preview: { progressive: true }, thumbnail: { progressive: false } },
        previewExpected: { format: ImageFormat.Jpeg, progressive: true, suffix: 'preview.jpeg' },
        thumbExpected: { format: ImageFormat.Webp, progressive: false, suffix: 'thumbnail.webp' },
      },
      {
        label: 'enables progressive JPEG only on thumbnail when thumbnail.progressive is true',
        config: { preview: { progressive: false }, thumbnail: { format: ImageFormat.Jpeg, progressive: true } },
        previewExpected: { format: ImageFormat.Jpeg, progressive: false, suffix: 'preview.jpeg' },
        thumbExpected: { format: ImageFormat.Jpeg, progressive: true, suffix: 'thumbnail.jpeg' },
      },
    ])('$label', async ({ config, previewExpected, thumbExpected }) => {
      const item = AssetFactory.from().exif({ imageEncoding: SDR_ENCODING }).build();
      const { systemMetadata, assetJob, asset } = mocks;
      systemMetadata.get.mockResolvedValue({ image: config });
      assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(item));

      await sut.handleGenerateThumbnails({ id: item.id });

      expectThumbCall(
        expect.objectContaining({ format: previewExpected.format, progressive: previewExpected.progressive }),
        expect.stringContaining(previewExpected.suffix),
      );
      expectThumbCall(
        expect.objectContaining({ format: thumbExpected.format, progressive: thumbExpected.progressive }),
        expect.stringContaining(thumbExpected.suffix),
      );
      const previewRow = {
        type: AssetFileType.Preview,
        isProgressive: previewExpected.progressive,
        isTransparent: false,
      };
      const thumbRow = {
        type: AssetFileType.Thumbnail,
        isProgressive: thumbExpected.progressive,
        isTransparent: false,
      };
      const expectedRows = [expect.objectContaining(previewRow), expect.objectContaining(thumbRow)];
      expect(asset.upsertFiles).toHaveBeenCalledWith(expectedRows);
    });

    it('keeps isProgressive false on video thumbnails even when progressive JPEG is enabled', async () => {
      const clip = AssetFactory.from({ type: AssetType.Video, originalPath: '/original/path.ext' }).exif().build();
      const { systemMetadata, assetJob, asset } = mocks;
      const progressiveAll = { preview: { progressive: true }, thumbnail: { progressive: true } };
      systemMetadata.get.mockResolvedValue({ image: progressiveAll });
      assetJob.getForGenerateThumbnailJob.mockResolvedValue(
        attachProbe(getForGenerateThumbnail(clip), probeStub.videoStreamHDR),
      );

      await sut.handleGenerateThumbnails({ id: clip.id });

      const expectedRows = [AssetFileType.Preview, AssetFileType.Thumbnail].map((type) =>
        expect.objectContaining({ type, isProgressive: false, isTransparent: false }),
      );
      expect(asset.upsertFiles).toHaveBeenCalledWith(expectedRows);
    });

    it('queues deletion of previous file path when thumbnail format switches path', async () => {
      const item = AssetFactory.from().exif().file({ type: AssetFileType.Preview }).build();
      const { systemMetadata, assetJob } = mocks;
      systemMetadata.get.mockResolvedValue({ image: { thumbnail: { format: ImageFormat.Webp } } });
      assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(item));

      await sut.handleGenerateThumbnails({ id: item.id });

      expectFileDelete(expect.arrayContaining([item.files[0].path]));
    });

    it('uses extracted embedded JPEG for RAW images when enabled and high enough resolution', async () => {
      const rawItem = buildRawDng();
      const { media, systemMetadata, assetJob } = mocks;
      media.extract.mockResolvedValue({ buffer: extractedBuffer, format: RawExtractedFormat.Jpeg });
      media.getImageMetadata.mockResolvedValue({ width: 3840, height: 2160, isTransparent: false });
      systemMetadata.get.mockResolvedValue({ image: { extractEmbedded: true } });
      assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(rawItem));

      await sut.handleGenerateThumbnails({ id: rawItem.id });

      expect(renderRawWithLibRaw).not.toHaveBeenCalled();
      expect(media.decodeImage).toHaveBeenCalledExactlyOnceWith(extractedBuffer, decodeOpts(Colorspace.P3, 1440));
    });

    it('skips metadata transparency probe for RAW images when embedded extraction is off', async () => {
      const rawItem = buildRawDng();
      const { media, systemMetadata, assetJob } = mocks;
      systemMetadata.get.mockResolvedValue({ image: { extractEmbedded: false } });
      assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(rawItem));

      await sut.handleGenerateThumbnails({ id: rawItem.id });

      expect(media.getImageMetadata).not.toHaveBeenCalled();
    });

    it('checks image dimensions once on extracted buffer without re-probing RAW transparency', async () => {
      const rawItem = buildRawDng();
      const { media, systemMetadata, assetJob } = mocks;
      media.extract.mockResolvedValue({ buffer: extractedBuffer, format: RawExtractedFormat.Jpeg });
      media.getImageMetadata.mockResolvedValue({ width: 3840, height: 2160, isTransparent: false });
      systemMetadata.get.mockResolvedValue({ image: { extractEmbedded: true } });
      assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(rawItem));

      await sut.handleGenerateThumbnails({ id: rawItem.id });

      expect(media.getImageMetadata).toHaveBeenCalledExactlyOnceWith(extractedBuffer);
    });

    it.each([
      {
        label: 'falls back to rendered RAW buffer when embedded JPEG is smaller than preview target',
        extractEnabled: true,
        extracted: { buffer: extractedBuffer, format: RawExtractedFormat.Jpeg },
        embeddedDims: { width: 1000, height: 1000, isTransparent: false },
        expectExtractCalled: true,
      },
      {
        label: 'falls back to rendered RAW buffer when no embedded image exists',
        extractEnabled: true,
        extracted: undefined,
        embeddedDims: undefined,
        expectExtractCalled: true,
      },
      {
        label: 'decodes rendered RAW buffer directly when embedded extraction is disabled',
        extractEnabled: false,
        extracted: undefined,
        embeddedDims: undefined,
        expectExtractCalled: false,
      },
    ])('$label', async ({ extractEnabled, extracted, embeddedDims, expectExtractCalled }) => {
      const rawItem = buildRawDng();
      const { media, systemMetadata, assetJob } = mocks;
      if (extracted) {
        media.extract.mockResolvedValue(extracted);
      }
      if (embeddedDims) {
        media.getImageMetadata.mockResolvedValue(embeddedDims);
      }
      systemMetadata.get.mockResolvedValue({ image: { extractEmbedded: extractEnabled } });
      assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(rawItem));

      await sut.handleGenerateThumbnails({ id: rawItem.id });

      if (!expectExtractCalled) {
        expect(media.extract).not.toHaveBeenCalled();
      }
      expect(media.decodeImage).toHaveBeenCalledExactlyOnceWith(renderedRawBuffer, decodeOpts(Colorspace.P3, 1440));
    });

    /** One queue attempt at the thumbnails, as the job system runs it: the hand-off is noted on it. */
    const thumbnailAttempt = () =>
      ({
        claim: { id: newUuid(), token: newUuid(), data: {}, attempt: 1, safeToRetry: true },
        signal: new AbortController().signal,
        adoptions: [],
        followups: [],
        progress: vi.fn(),
      }) as unknown as QueueExecution;

    it('a damaged image is sent to Library care, not failed', async () => {
      const asset = AssetFactory.from().exif().build();
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
      const message = 'VipsJpeg: premature end of JPEG image';
      // the image worker could not decode the original (`decodeFailure`)
      mocks.media.decodeImage.mockRejectedValue(new SharpOperationError(message));
      const execution = thumbnailAttempt();

      await expect(queueExecution.run(execution, () => sut.handleGenerateThumbnails({ id: asset.id }))).resolves.toBe(
        JobStatus.Skipped,
      );

      expect(mocks.job.queue).toHaveBeenCalledExactlyOnceWith({
        name: JobName.MediaHealthFixAsset,
        data: { id: asset.id, from: 'preview', message },
      });
      expect(execution.handedToCare).toBe(true);
    });

    it('a design file with no picture inside is skipped and never sent to Library care (FL-1358)', async () => {
      const asset = AssetFactory.from({ originalFileName: 'logo.eps', originalPath: '/data/library/logo.eps' })
        .exif()
        .build();
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
      const unavailable = new DesignPreviewUnavailableError(asset.originalPath);
      mocks.media.decodeImage.mockRejectedValue(unavailable);
      mocks.media.generateImageThumbnails.mockRejectedValue(unavailable);
      const execution = thumbnailAttempt();

      await expect(queueExecution.run(execution, () => sut.handleGenerateThumbnails({ id: asset.id }))).resolves.toBe(
        JobStatus.Skipped,
      );

      expect(mocks.job.queue).not.toHaveBeenCalled();
      expect(execution.handedToCare).toBeFalsy();
      expect(mocks.asset.update).not.toHaveBeenCalled();
    });

    it('two attempts at the same photo at once: one failing after its own hand-off leaves the other hand-off in place', async () => {
      const asset = AssetFactory.from().exif().build();
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
      mocks.media.decodeImage.mockRejectedValue(new SharpOperationError('VipsJpeg: premature end of JPEG image'));
      const handingOver = thumbnailAttempt();
      const failing = thumbnailAttempt();
      const cleanupFailure = new Error('could not delete the temporary copy');
      const handedOver = Promise.withResolvers<void>();
      const failed = Promise.withResolvers<void>();
      // the real wrapper runs the job, then cleans up the encrypted temporary copy: for one attempt that throws,
      // after the other attempt has handed the photo over and before it returns
      const plainCopy: typeof withPlainCopy = async (path, run) => {
        const status = await run(path);
        if (queueExecution.getStore() === failing) {
          await handedOver.promise;
          failed.resolve();
          throw cleanupFailure;
        }
        handedOver.resolve();
        await failed.promise;
        return status;
      };
      vi.mocked(withPlainCopy).mockImplementationOnce(plainCopy).mockImplementationOnce(plainCopy);

      const [settled, failure] = await Promise.allSettled([
        queueExecution.run(handingOver, () => sut.handleGenerateThumbnails({ id: asset.id })),
        queueExecution.run(failing, () => sut.handleGenerateThumbnails({ id: asset.id })),
      ]);

      expect(settled).toEqual({ status: 'fulfilled', value: JobStatus.Skipped });
      expect(failure).toEqual({ status: 'rejected', reason: cleanupFailure });
      // the hand-off belongs to the attempt that made it, so the failing attempt could not take it away
      expect(handingOver.handedToCare).toBe(true);
    });

    it.each([
      new SharpOperationError("VipsForeignSave: can't open /data/thumbs/x.webp: Permission denied"),
      new SharpOperationError('vips_colourspace: no known route from P3 to sRGB'),
    ])('a preview that could not be written fails the job and is never sent to Library care: %s', async (failure) => {
      const asset = AssetFactory.from().exif().build();
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
      // the original decoded; making or writing a preview from it failed (`decodeFailure` is false)
      mocks.media.generateThumbnail.mockRejectedValue(failure);
      const execution = thumbnailAttempt();

      await expect(queueExecution.run(execution, () => sut.handleGenerateThumbnails({ id: asset.id }))).rejects.toBe(
        failure,
      );

      expect(mocks.job.queue).not.toHaveBeenCalledWith(expect.objectContaining({ name: JobName.MediaHealthFixAsset }));
      expect(execution.handedToCare).toBeUndefined();
    });

    it('fails, instead of going back to Library care, when Library care asked for the previews of a file that opens', async () => {
      const asset = AssetFactory.from().exif().build();
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
      const failure = new SharpOperationError('VipsJpeg: premature end of JPEG image');
      mocks.media.decodeImage.mockRejectedValue(failure);
      const execution = thumbnailAttempt();

      await expect(
        queueExecution.run(execution, () => sut.handleGenerateThumbnails({ id: asset.id, afterCare: true })),
      ).rejects.toThrow(failure.message);

      expect(mocks.job.queue).not.toHaveBeenCalledWith(expect.objectContaining({ name: JobName.MediaHealthFixAsset }));
      expect(execution.handedToCare).toBeUndefined();
    });

    describe('RAW ladder (FL-1355)', () => {
      const raw = (exif: Record<string, unknown> = {}) =>
        AssetFactory.from({ originalFileName: 'file.nef' })
          .exif({ exifImageWidth: 8256, exifImageHeight: 5504, orientation: '6', ...exif })
          .build();
      const start = (asset: ReturnType<typeof raw>, image: Record<string, unknown> = {}) => {
        mocks.systemMetadata.get.mockResolvedValue({
          image: { extractEmbedded: false, ...image },
          job: { thumbnailGeneration: { concurrency: 1 } },
        });
        mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
        return sut.handleGenerateThumbnails({ id: asset.id });
      };

      it('renders half size on every processor when no full-size rendition is made', async () => {
        const asset = raw();
        mocks.media.renderRaw.mockResolvedValue({ rung: 'libraw', buffer: renderedRawBuffer });

        await expect(start(asset)).resolves.toBe(JobStatus.Success);

        expect(mocks.media.renderRaw).toHaveBeenCalledExactlyOnceWith(asset.originalPath, {
          signal: undefined,
          pixels: 8256 * 5504,
          halfSize: true,
          threads: availableParallelism(),
        });
        expect(mocks.assetJob.setRawRung).toHaveBeenCalledExactlyOnceWith(asset.id, null);
      });

      it('renders full size for a full-size rendition, a small sensor, or unknown dimensions', async () => {
        mocks.media.renderRaw.mockResolvedValue({ rung: 'libraw', buffer: renderedRawBuffer });
        await start(raw(), { fullsize: { enabled: true } });
        await start(raw({ exifImageWidth: 2000, exifImageHeight: 1500 }));
        await start(raw({ exifImageWidth: null, exifImageHeight: null }));
        // half of the short edge (1296) would be under the 1440 preview
        await start(raw({ exifImageWidth: 3872, exifImageHeight: 2592 }));
        expect(mocks.media.renderRaw.mock.calls.map(([, options]) => options?.halfSize)).toEqual([
          false,
          false,
          false,
          false,
        ]);
      });

      it('shares the processors between concurrent thumbnail jobs', async () => {
        const asset = raw();
        mocks.media.renderRaw.mockResolvedValue({ rung: 'libraw', buffer: renderedRawBuffer });
        mocks.systemMetadata.get.mockResolvedValue({
          image: { extractEmbedded: false },
          job: { thumbnailGeneration: { concurrency: 4096 } },
        });
        mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
        await sut.handleGenerateThumbnails({ id: asset.id });
        expect(mocks.media.renderRaw).toHaveBeenCalledWith(asset.originalPath, expect.objectContaining({ threads: 1 }));
      });

      it.each(['unsupported', 'timeout', 'resource_limit', 'decode_failed'] as const)(
        "shows the camera's preview and records why when the sensor render ends with %s",
        async (reason) => {
          const asset = raw();
          mocks.media.renderRaw.mockResolvedValue({
            rung: 'preview',
            buffer: extractedBuffer,
            failure: new RawRenderError(reason, 'X'),
          });

          await expect(start(asset, { fullsize: { enabled: true } })).resolves.toBe(JobStatus.Success);

          // the camera's picture takes the photo's orientation, and no full-size rendition is made from it
          expect(mocks.media.generateImageThumbnails).toHaveBeenCalledExactlyOnceWith(
            extractedBuffer,
            expect.objectContaining({ orientation: 6, size: 1440 }),
            expect.objectContaining({ outputs: [expect.anything(), expect.anything()] }),
          );
          expect(mocks.assetJob.setRawRung).toHaveBeenCalledExactlyOnceWith(asset.id, `embedded/${reason}`);
          expect(mocks.job.queue).not.toHaveBeenCalledWith(
            expect.objectContaining({ name: JobName.MediaHealthFixAsset }),
          );
        },
      );

      it('does not record a rung when the fast camera preview is the configured choice', async () => {
        const asset = raw();
        mocks.media.extract.mockResolvedValue({ buffer: extractedBuffer, format: RawExtractedFormat.Jpeg });
        mocks.media.getImageMetadata.mockResolvedValue({ width: 3840, height: 2160, isTransparent: false });

        await expect(start(asset, { extractEmbedded: true })).resolves.toBe(JobStatus.Success);

        expect(mocks.media.renderRaw).not.toHaveBeenCalled();
        expect(mocks.assetJob.setRawRung).not.toHaveBeenCalled();
      });

      it.each(['timeout', 'resource_limit', 'dependency_missing'] as const)(
        'keeps the file without a picture, and without failing the job, when every rung fails: %s',
        async (reason) => {
          const asset = raw();
          const failure = Object.assign(new RawRenderError(reason, 'X'), { ladderExhausted: true });
          mocks.media.renderRaw.mockRejectedValue(failure);

          await expect(start(asset)).resolves.toBe(JobStatus.Skipped);

          expect(mocks.assetJob.setRawRung).toHaveBeenCalledExactlyOnceWith(asset.id, `placeholder/${reason}`);
          expect(mocks.job.queue).not.toHaveBeenCalledWith(
            expect.objectContaining({ name: JobName.MediaHealthFixAsset }),
          );
        },
      );

      it('hands a file no rung can read to Library care, which names the cause', async () => {
        const asset = raw();
        const failure = Object.assign(new RawRenderError('unsupported', 'X'), { ladderExhausted: true });
        mocks.media.renderRaw.mockRejectedValue(failure);

        await expect(start(asset)).resolves.toBe(JobStatus.Skipped);

        expect(mocks.assetJob.setRawRung).toHaveBeenCalledExactlyOnceWith(asset.id, 'placeholder/unsupported');
        expect(mocks.job.queue).toHaveBeenCalledWith({
          name: JobName.MediaHealthFixAsset,
          data: { id: asset.id, from: 'preview', message: failure.message },
        });
      });

      it("counts a camera preview that won't open as no picture", async () => {
        const asset = raw();
        const failure = new RawRenderError('timeout', 'ETIMEDOUT');
        mocks.media.renderRaw.mockResolvedValue({ rung: 'preview', buffer: extractedBuffer, failure });
        mocks.media.generateImageThumbnails.mockRejectedValue(
          Object.assign(new SharpOperationError('VipsJpeg: premature end of JPEG image'), { decodeFailure: true }),
        );

        await expect(start(asset)).resolves.toBe(JobStatus.Skipped);

        expect(mocks.media.renderRaw).toHaveBeenCalledOnce();
        expect(mocks.assetJob.setRawRung).toHaveBeenCalledExactlyOnceWith(asset.id, 'placeholder/timeout');
      });

      it("takes the camera's picture when the sensor render itself will not open", async () => {
        const asset = raw();
        mocks.media.renderRaw.mockResolvedValue({ rung: 'libraw', buffer: renderedRawBuffer });
        mocks.media.extract.mockResolvedValue({ buffer: extractedBuffer, format: RawExtractedFormat.Jpeg });
        mocks.media.generateImageThumbnails.mockRejectedValueOnce(
          Object.assign(new SharpOperationError('tiff2vips: not a TIFF'), { decodeFailure: true }),
        );

        await expect(start(asset)).resolves.toBe(JobStatus.Success);

        expect(mocks.media.generateImageThumbnails).toHaveBeenLastCalledWith(
          extractedBuffer,
          expect.objectContaining({ orientation: 6 }),
          expect.anything(),
        );
        expect(mocks.assetJob.setRawRung).toHaveBeenCalledExactlyOnceWith(asset.id, 'embedded/decode_failed');
      });

      it.each(['ENOSPC', 'EDQUOT'])('leaves a full drive to the drive-full handling: %s', async (code) => {
        const failure = new RawRenderError('resource_limit', code);
        mocks.media.renderRaw.mockRejectedValue(failure);
        await expect(start(raw())).rejects.toBe(failure);
        expect(isDriveFullError(failure)).toBe(true);
        expect(mocks.assetJob.setRawRung).not.toHaveBeenCalled();
      });

      it.each(['cancelled', 'io'] as const)('still fails the job so it retries: %s', async (reason) => {
        const failure = new RawRenderError(reason, 'X');
        mocks.media.renderRaw.mockRejectedValue(failure);
        await expect(start(raw())).rejects.toBe(failure);
        expect(mocks.assetJob.setRawRung).not.toHaveBeenCalled();
      });
    });

    it('an unsupported RAW is sent too', async () => {
      const asset = AssetFactory.from({ originalFileName: 'file.cr2' }).exif().build();
      const failure = new RawRenderError('unsupported', 'ERR_RAW_UNSUPPORTED');
      mocks.systemMetadata.get.mockResolvedValue({ image: { extractEmbedded: false, enhancedRaw: { enabled: true } } });
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
      vi.mocked(renderRawWithLibRaw).mockRejectedValue(failure);

      await expect(sut.handleGenerateThumbnails({ id: asset.id })).resolves.toBe(JobStatus.Skipped);

      expect(mocks.job.queue).toHaveBeenCalledExactlyOnceWith({
        name: JobName.MediaHealthFixAsset,
        data: { id: asset.id, from: 'preview', message: failure.message },
      });
    });

    it.each([
      new SharpOperationError('Sharp child closed before the task finished'),
      new SharpOperationError('image worker stopped making progress'),
      new SharpOperationError('operation timed out'),
      new RawRenderError('timeout', 'ETIMEDOUT'),
    ])('a timeout or worker exit still fails the job so it retries: %s', async (failure) => {
      const asset = AssetFactory.from().exif().build();
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
      mocks.media.generateThumbnail.mockRejectedValue(failure);

      await expect(sut.handleGenerateThumbnails({ id: asset.id })).rejects.toBe(failure);

      expect(mocks.job.queue).not.toHaveBeenCalledWith(expect.objectContaining({ name: JobName.MediaHealthFixAsset }));
    });

    it('should skip unsupported or corrupt raw files', async () => {
      const asset = AssetFactory.from({ originalFileName: 'file.cr2' })
        .exif({ fileSizeInByte: 5000, profileDescription: 'Adobe RGB', bitsPerSample: 14, orientation: undefined })
        .build();
      mocks.systemMetadata.get.mockResolvedValue({ image: { extractEmbedded: true } });
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
      mocks.media.decodeImage.mockRejectedValue(
        new SharpOperationError(
          `Input file has corrupt header: magickload: Magick: Unsupported file format or not RAW file '${asset.originalPath}'`,
        ),
      );

      await expect(sut.handleGenerateThumbnails({ id: asset.id })).resolves.toBe(JobStatus.Skipped);

      expect(mocks.media.generateThumbnail).not.toHaveBeenCalled();
    });

    it.each([false, true])('skips classified unsupported RAW with enhanced rendering %s', async (enabled) => {
      const asset = AssetFactory.from({ originalFileName: 'file.cr2' }).exif().build();
      const failure = new RawRenderError('unsupported', 'ERR_RAW_UNSUPPORTED');
      mocks.systemMetadata.get.mockResolvedValue({ image: { extractEmbedded: false, enhancedRaw: { enabled } } });
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
      mocks.media.decodeImage.mockRejectedValue(failure);
      vi.mocked(renderRawWithLibRaw).mockRejectedValue(failure);

      await expect(sut.handleGenerateThumbnails({ id: asset.id })).resolves.toBe(JobStatus.Skipped);
      expect(mocks.media.generateThumbnail).not.toHaveBeenCalled();
      expect(renderRawWithLibRaw).toHaveBeenCalledExactlyOnceWith(asset.originalPath, undefined);
    });

    it.each([
      new RawRenderError('dependency_missing', 'ENOENT'),
      new RawRenderError('timeout', 'ETIMEDOUT'),
      new RawRenderError('resource_limit', 'ERR_RAW_RESOURCE_LIMIT'),
      new RawRenderError('io', 'EIO'),
    ])('propagates classified RAW failure for retry or diagnosis: %s', async (failure) => {
      const asset = AssetFactory.from({ originalFileName: 'file.cr2' }).exif().build();
      mocks.systemMetadata.get.mockResolvedValue({
        image: { extractEmbedded: false, enhancedRaw: { enabled: false } },
      });
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
      mocks.media.decodeImage.mockRejectedValue(failure);

      await expect(sut.handleGenerateThumbnails({ id: asset.id })).rejects.toBe(failure);
      expect(mocks.media.generateThumbnail).not.toHaveBeenCalled();
    });

    it('should render the sensor directly when enhanced RAW rendering is enabled', async () => {
      const asset = AssetFactory.from({ originalFileName: 'file.cr2' })
        .exif({ fileSizeInByte: 5000, profileDescription: 'Adobe RGB', bitsPerSample: 14, orientation: undefined })
        .build();
      mocks.systemMetadata.get.mockResolvedValue({ image: { extractEmbedded: false, enhancedRaw: { enabled: true } } });
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
      vi.mocked(renderRawWithLibRaw).mockResolvedValue(renderedRawBuffer);
      mocks.media.getImageMetadata.mockResolvedValue({ width: 2000, height: 2000, isTransparent: false });
      mocks.media.decodeImage.mockImplementation((input) => {
        if (input === asset.originalPath) {
          throw new Error(`Input file has corrupt header: unsupported RAW file '${asset.originalPath}'`);
        }
        return Promise.resolve({ data: fullsizeBuffer, info: rawInfo as OutputInfo });
      });

      await expect(sut.handleGenerateThumbnails({ id: asset.id })).resolves.toBe(JobStatus.Success);

      expect(renderRawWithLibRaw).toHaveBeenCalledWith(asset.originalPath, undefined);
      expect(mocks.media.decodeImage).toHaveBeenCalledWith(renderedRawBuffer, {
        colorspace: Colorspace.P3,
        processInvalidImages: false,
        size: 1440,
      });
      expect(mocks.media.generateThumbnail).toHaveBeenCalled();
    });

    it('should render RAW with LibRaw when enhanced RAW rendering is disabled', async () => {
      const asset = AssetFactory.from({ originalFileName: 'file.cr2' }).exif().build();
      mocks.systemMetadata.get.mockResolvedValue({
        image: { extractEmbedded: false, enhancedRaw: { enabled: false } },
      });
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
      await expect(sut.handleGenerateThumbnails({ id: asset.id })).resolves.toBe(JobStatus.Success);
      expect(renderRawWithLibRaw).toHaveBeenCalledExactlyOnceWith(asset.originalPath, undefined);
      expect(mocks.media.decodeImage).toHaveBeenCalledWith(renderedRawBuffer, expect.any(Object));
      expect(mocks.media.decodeImage).not.toHaveBeenCalledWith(asset.originalPath, expect.any(Object));
      expect(mocks.media.generateThumbnail).toHaveBeenCalled();
    });

    it('passes processInvalidImages=true only to decodeImage when FRAMELEAF_PROCESS_INVALID_IMAGES is set', async () => {
      vi.stubEnv('FRAMELEAF_PROCESS_INVALID_IMAGES', 'true');
      try {
        const rawItem = AssetFactory.from({ originalFileName: 'file.dng' })
          .exif({ ...WIDE_GAMUT_EXIF, orientation: undefined })
          .build();
        const { assetJob, media } = mocks;
        assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(rawItem));

        await sut.handleGenerateThumbnails({ id: rawItem.id });

        expect(media.decodeImage).toHaveBeenCalledExactlyOnceWith(
          renderedRawBuffer,
          expect.objectContaining({ processInvalidImages: true }),
        );
        expect(media.generateThumbnail).toHaveBeenCalledTimes(2);
        for (const call of media.generateThumbnail.mock.calls) {
          expect(call[0]).toBe(rawBuffer);
          expect(call[1]).toEqual(expect.objectContaining({ processInvalidImages: false }));
          expect(call[2]).toEqual(expect.any(String));
        }
        expect(media.generateThumbhash).toHaveBeenCalledExactlyOnceWith(
          rawBuffer,
          expect.objectContaining({ processInvalidImages: false }),
        );
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it.each([RawExtractedFormat.Jpeg, RawExtractedFormat.Jxl])(
      'renders fullsize from the sensor instead of the available embedded %s',
      async (format) => {
        const asset = AssetFactory.from({ originalFileName: 'file.dng' }).exif({ orientation: '6' }).build();
        mocks.systemMetadata.get.mockResolvedValue({
          image: {
            fullsize: { enabled: true, format: ImageFormat.Webp },
            extractEmbedded: true,
            enhancedRaw: { enabled: false },
          },
        });
        mocks.media.extract.mockResolvedValue({ buffer: extractedBuffer, format });
        mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
        await sut.handleGenerateThumbnails({ id: asset.id });
        expect(renderRawWithLibRaw).toHaveBeenCalledExactlyOnceWith(asset.originalPath, undefined);
        expect(mocks.media.extract).not.toHaveBeenCalled();
        expect(mocks.media.decodeImage).toHaveBeenCalledExactlyOnceWith(
          renderedRawBuffer,
          expect.objectContaining({
            size: undefined,
            orientation: undefined,
          }),
        );
        expect(mocks.media.generateThumbnail).toHaveBeenCalledTimes(3);
        expect(mocks.media.generateThumbnail).toHaveBeenCalledWith(
          rawBuffer,
          expect.objectContaining({
            format: ImageFormat.Webp,
            raw: rawInfo,
          }),
          expect.stringContaining('fullsize.webp'),
        );
        // Pixel re-encoding cannot copy the camera JPEG's GPS or other original metadata.
        expect(mocks.storage.createOrOverwriteFile).not.toHaveBeenCalled();
        expect(mocks.media.writeExif).not.toHaveBeenCalled();
        expect(mocks.asset.upsertFiles).toHaveBeenCalledWith(
          expect.arrayContaining([expect.objectContaining({ type: AssetFileType.FullSize })]),
        );
      },
    );

    it('does not publish a fullsize file if sensor re-encoding fails (FL-54)', async () => {
      const asset = AssetFactory.from({ originalFileName: 'file.dng' }).exif().build();
      mocks.systemMetadata.get.mockResolvedValue({ image: { fullsize: { enabled: true }, extractEmbedded: true } });
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
      mocks.media.generateThumbnail.mockRejectedValue(new Error('encoding failed'));
      await expect(sut.handleGenerateThumbnails({ id: asset.id })).rejects.toThrow('encoding failed');
      expect(mocks.asset.upsertFiles).not.toHaveBeenCalled();
      expect(mocks.storage.createOrOverwriteFile).not.toHaveBeenCalled();
    });

    it('does not retry the sensor or publish files after an embedded preview output fails', async () => {
      const asset = AssetFactory.from({ originalFileName: 'file.dng' }).exif().build();
      mocks.systemMetadata.get.mockResolvedValue({ image: { extractEmbedded: true } });
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
      mocks.media.extract.mockResolvedValue({ buffer: extractedBuffer, format: RawExtractedFormat.Jpeg });
      mocks.media.getImageMetadata.mockResolvedValue({ width: 3840, height: 2160, isTransparent: false });
      const error = new SharpOperationError('output encoding failed');
      mocks.media.generateThumbnail.mockRejectedValueOnce(error);

      // FL-1337: an output failure is the job's, not the photo's: it fails to be retried
      await expect(sut.handleGenerateThumbnails({ id: asset.id })).rejects.toBe(error);

      expect(mocks.job.queue).not.toHaveBeenCalledWith(expect.objectContaining({ name: JobName.MediaHealthFixAsset }));
      expect(renderRawWithLibRaw).not.toHaveBeenCalled();
      expect(mocks.asset.upsertFiles).not.toHaveBeenCalled();
    });

    it.each(['metadata', 'decode'] as const)(
      'preserves %s pool control failures without starting LibRaw',
      async (stage) => {
        const asset = AssetFactory.from({ originalFileName: 'file.dng' }).exif().build();
        mocks.systemMetadata.get.mockResolvedValue({ image: { extractEmbedded: true } });
        mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
        mocks.media.extract.mockResolvedValue({ buffer: extractedBuffer, format: RawExtractedFormat.Jpeg });
        for (const error of [
          new JobDependencyUnavailable('local-capacity'),
          new SharpResourceLimitError('input is too large'),
          new Error('Sharp child closed (SIGKILL)'),
          new Error('spawn node ENOENT'),
        ]) {
          mocks.media.getImageMetadata.mockResolvedValue({ width: 3840, height: 2160, isTransparent: false });
          if (stage === 'metadata') {
            mocks.media.getImageMetadata.mockRejectedValueOnce(error);
          } else {
            mocks.media.decodeImage.mockRejectedValueOnce(error);
          }
          await expect(sut.handleGenerateThumbnails({ id: asset.id })).rejects.toBe(error);
          expect(renderRawWithLibRaw).not.toHaveBeenCalled();
          expect(mocks.media.generateThumbnail).not.toHaveBeenCalled();
          expect(mocks.storage.createOrOverwriteFile).not.toHaveBeenCalled();
          expect(mocks.asset.upsertFiles).not.toHaveBeenCalled();
        }
      },
    );

    it.each(['metadata', 'decode'] as const)(
      'does not start LibRaw after an operation cancellation during %s',
      async (stage) => {
        const asset = AssetFactory.from({ originalFileName: 'file.dng' }).exif().build();
        mocks.systemMetadata.get.mockResolvedValue({ image: { extractEmbedded: true } });
        mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
        mocks.media.extract.mockResolvedValue({ buffer: extractedBuffer, format: RawExtractedFormat.Jpeg });
        mocks.media.getImageMetadata.mockResolvedValue({ width: 3840, height: 2160, isTransparent: false });
        const abort = new AbortController();
        const error = new Error('operation cancelled');
        const failed = () => {
          abort.abort(error);
          return Promise.reject(new SharpOperationError('bad embedded JPEG'));
        };
        if (stage === 'metadata') {
          mocks.media.getImageMetadata.mockImplementationOnce(failed);
        } else {
          mocks.media.decodeImage.mockImplementationOnce(failed);
        }
        await operationExecution.run(
          {
            signal: abort.signal,
            progress: vi.fn(),
            settle: () => Promise.resolve(),
            settled: false,
            completed: new Map(),
          },
          async () => {
            await expect(sut.handleGenerateThumbnails({ id: asset.id })).rejects.toBe(error);
          },
        );
        expect(renderRawWithLibRaw).not.toHaveBeenCalled();
        expect(mocks.media.generateThumbnail).not.toHaveBeenCalled();
        expect(mocks.storage.createOrOverwriteFile).not.toHaveBeenCalled();
      },
    );

    it('leaves an original RAW file unchanged after a Sharp resource refusal', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'raw-control-'));
      const originalPath = join(directory, 'original.dng');
      const original = Buffer.from('immutable sensor original fixture');
      try {
        await writeFile(originalPath, original);
        const asset = AssetFactory.from({ originalPath, originalFileName: 'original.dng' }).exif().build();
        mocks.systemMetadata.get.mockResolvedValue({ image: { extractEmbedded: true } });
        mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
        mocks.media.extract.mockResolvedValue({ buffer: extractedBuffer, format: RawExtractedFormat.Jpeg });
        const error = new SharpResourceLimitError('pixel ceiling');
        mocks.media.getImageMetadata.mockRejectedValueOnce(error);
        await expect(sut.handleGenerateThumbnails({ id: asset.id })).rejects.toBe(error);
        expect(renderRawWithLibRaw).not.toHaveBeenCalled();
        expect(mocks.storage.createOrOverwriteFile).not.toHaveBeenCalled();
        expect(await readFile(originalPath)).toEqual(original);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });

    it('falls back for a damaged embedded header using the current operation signal', async () => {
      const asset = AssetFactory.from({ originalFileName: 'file.dng' }).exif().build();
      mocks.systemMetadata.get.mockResolvedValue({ image: { extractEmbedded: true } });
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
      mocks.media.extract.mockResolvedValue({ buffer: extractedBuffer, format: RawExtractedFormat.Jpeg });
      mocks.media.getImageMetadata.mockRejectedValueOnce(new SharpOperationError('bad embedded header'));
      const abort = new AbortController();
      await operationExecution.run(
        {
          signal: abort.signal,
          progress: vi.fn(),
          settle: () => Promise.resolve(),
          settled: false,
          completed: new Map(),
        },
        async () => {
          await expect(sut.handleGenerateThumbnails({ id: asset.id })).resolves.toBe(JobStatus.Success);
        },
      );
      expect(renderRawWithLibRaw).toHaveBeenCalledExactlyOnceWith(asset.originalPath, abort.signal);
      expect(mocks.storage.createOrOverwriteFile).not.toHaveBeenCalled();
    });

    it('falls back once from a failed embedded preview decode to the sensor', async () => {
      const asset = AssetFactory.from({ originalFileName: 'file.dng' }).exif({ orientation: '6' }).build();
      mocks.systemMetadata.get.mockResolvedValue({ image: { extractEmbedded: true } });
      mocks.media.extract.mockResolvedValue({ buffer: extractedBuffer, format: RawExtractedFormat.Jpeg });
      mocks.media.getImageMetadata.mockResolvedValue({ width: 3840, height: 2160, isTransparent: false });
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
      mocks.media.decodeImage.mockRejectedValueOnce(new SharpOperationError('bad embedded JPEG'));
      await expect(sut.handleGenerateThumbnails({ id: asset.id })).resolves.toBe(JobStatus.Success);
      expect(renderRawWithLibRaw).toHaveBeenCalledExactlyOnceWith(asset.originalPath, undefined);
      expect(mocks.media.decodeImage).toHaveBeenNthCalledWith(
        1,
        extractedBuffer,
        expect.objectContaining({ orientation: 6 }),
      );
      expect(mocks.media.decodeImage).toHaveBeenNthCalledWith(
        2,
        renderedRawBuffer,
        expect.objectContaining({ orientation: undefined }),
      );
    });

    it('uses full sensor resolution for edits even when fullsize viewing is disabled', async () => {
      const asset = getForGenerateThumbnail(
        AssetFactory.from({ originalFileName: 'file.dng' }).exif({ orientation: '6' }).build(),
      );
      const image = {
        ...defaults.image,
        extractEmbedded: true,
        enhancedRaw: { enabled: false },
        fullsize: { ...defaults.image.fullsize, enabled: false },
      };
      const result = await sut['extractOriginalImage'](asset, image, true);
      expect(result.convertFullsize).toBe(true);
      expect(renderRawWithLibRaw).toHaveBeenCalledExactlyOnceWith(asset.originalPath, undefined);
      expect(mocks.media.extract).not.toHaveBeenCalled();
      expect(mocks.media.decodeImage).toHaveBeenCalledExactlyOnceWith(
        renderedRawBuffer,
        expect.objectContaining({
          size: undefined,
          orientation: undefined,
        }),
      );
    });

    it('does not repeat a failed sensor attempt or use the embedded JPEG to hide it', async () => {
      const asset = AssetFactory.from({ originalFileName: 'file.dng' }).exif().build();
      const error = new RawRenderError('io', 'EIO');
      mocks.systemMetadata.get.mockResolvedValue({
        image: { fullsize: { enabled: true }, extractEmbedded: true, enhancedRaw: { enabled: true } },
      });
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
      vi.mocked(renderRawWithLibRaw).mockRejectedValue(error);
      await expect(sut.handleGenerateThumbnails({ id: asset.id })).rejects.toBe(error);
      expect(renderRawWithLibRaw).toHaveBeenCalledOnce();
      expect(mocks.media.decodeImage).not.toHaveBeenCalled();
      expect(mocks.media.extract).not.toHaveBeenCalled();
    });

    it.each(['photo.jpeg', 'layered.psd'])('preserves direct successful decoding for %s', async (originalFileName) => {
      const asset = AssetFactory.from({ originalFileName }).exif().build();
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
      await expect(sut.handleGenerateThumbnails({ id: asset.id })).resolves.toBe(JobStatus.Success);
      expect(renderRawWithLibRaw).not.toHaveBeenCalled();
      expect(mocks.media.decodeImage).toHaveBeenCalledWith(asset.originalPath, expect.any(Object));
    });

    it.each([
      {
        label: 'decodes sensor fullsize for RAW even when embedded JXL is present',
        config: { fullsize: { enabled: true, format: ImageFormat.Webp }, extractEmbedded: true },
        extractedFormat: RawExtractedFormat.Jxl,
        fullsizeFormat: ImageFormat.Webp,
      },
      {
        label: 'decodes sensor fullsize directly for RAW when extractEmbedded is disabled',
        config: { fullsize: { enabled: true }, extractEmbedded: false },
        extractedFormat: RawExtractedFormat.Jpeg,
        fullsizeFormat: ImageFormat.Jpeg,
      },
    ])('$label', async ({ config, extractedFormat, fullsizeFormat }) => {
      const rawItem = buildRawDng();
      const { systemMetadata, media, assetJob } = mocks;
      systemMetadata.get.mockResolvedValue({ image: config });
      media.extract.mockResolvedValue({ buffer: extractedBuffer, format: extractedFormat });
      media.getImageMetadata.mockResolvedValue({ width: 3840, height: 2160, isTransparent: false });
      assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(rawItem));

      await sut.handleGenerateThumbnails({ id: rawItem.id });

      expect(media.decodeImage).toHaveBeenCalledExactlyOnceWith(renderedRawBuffer, decodeOpts(Colorspace.P3));
      expect(media.generateThumbnail).toHaveBeenCalledTimes(3);
      expectThumbCall(makeThumbOpts(Colorspace.P3, rawInfo, { format: fullsizeFormat }));
      expectThumbCall(makeThumbOpts(Colorspace.P3, rawInfo, { format: ImageFormat.Jpeg, size: 1440 }));
    });

    it('renders fullsize derivative for non-web-friendly HEIF/HIF images', async () => {
      const hifItem = AssetFactory.from({ originalFileName: 'image.hif' }).exif(WIDE_GAMUT_EXIF).build();
      const { systemMetadata, media, assetJob } = mocks;
      systemMetadata.get.mockResolvedValue({ image: { fullsize: { enabled: true } } });
      media.extract.mockResolvedValue({ buffer: extractedBuffer, format: RawExtractedFormat.Jpeg });
      media.getImageMetadata.mockResolvedValue({ width: 3840, height: 2160, isTransparent: false });
      assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(hifItem));

      await sut.handleGenerateThumbnails({ id: hifItem.id });

      expect(media.decodeImage).toHaveBeenCalledExactlyOnceWith(hifItem.originalPath, decodeOpts(Colorspace.P3));
      expect(media.generateThumbnail).toHaveBeenCalledTimes(3);
      expectThumbCall(makeThumbOpts(Colorspace.P3, rawInfo, { format: ImageFormat.Jpeg }));
    });

    it('omits fullsize derivative for already web-friendly images', async () => {
      const webItem = AssetFactory.from().exif({ imageEncoding: SDR_ENCODING }).build();
      const { systemMetadata, media, assetJob } = mocks;
      systemMetadata.get.mockResolvedValue({ image: { fullsize: { enabled: true } } });
      media.extract.mockResolvedValue({ buffer: extractedBuffer, format: RawExtractedFormat.Jpeg });
      media.getImageMetadata.mockResolvedValue({ width: 3840, height: 2160, isTransparent: false });
      assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(webItem));

      await sut.handleGenerateThumbnails({ id: webItem.id });

      expect(media.decodeImage).toHaveBeenCalledExactlyOnceWith(
        webItem.originalPath,
        decodeOpts(Colorspace.Srgb, 1440),
      );
      expect(media.generateThumbnail).toHaveBeenCalledTimes(2);
      const fullsizePattern = expect.stringContaining('fullsize.jpeg');
      expect(media.generateThumbnail).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), fullsizePattern);
    });

    it('generates fullsize preview and copies XMP-GPano tags for non-web-friendly equirectangular panoramas', async () => {
      const panoExif = { fileSizeInByte: 5000, projectionType: 'EQUIRECTANGULAR' };
      const pano = AssetFactory.from({ originalFileName: 'panorama.tif' }).exif(panoExif).build();
      const { systemMetadata, media, assetJob } = mocks;
      systemMetadata.get.mockResolvedValue({ image: { fullsize: { enabled: false } } });
      media.extract.mockResolvedValue({ buffer: extractedBuffer, format: RawExtractedFormat.Jpeg });
      media.getImageMetadata.mockResolvedValue({ width: 3840, height: 2160, isTransparent: false });
      media.copyTagGroup.mockResolvedValue(true);
      assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(pano));

      await sut.handleGenerateThumbnails({ id: pano.id });

      expect(media.decodeImage).toHaveBeenCalledExactlyOnceWith(
        pano.originalPath,
        Object.assign(decodeOpts(Colorspace.Srgb), { orientation: undefined, size: undefined }),
      );
      expect(media.generateThumbnail).toHaveBeenCalledTimes(3);
      expectThumbCall(makeThumbOpts(Colorspace.Srgb, rawInfo, { format: ImageFormat.Jpeg }));
      expect(media.copyTagGroup).toHaveBeenCalledTimes(2);
      expect(media.copyTagGroup).toHaveBeenCalledWith('XMP-GPano', pano.originalPath, expect.any(String));
    });

    it('applies configured format and quality to fullsize previews', async () => {
      const hifItem = AssetFactory.from({ originalFileName: 'image.hif' }).exif(WIDE_GAMUT_EXIF).build();
      const { systemMetadata, media, assetJob } = mocks;
      const customFullsize = { enabled: true, format: ImageFormat.Webp, quality: 90 };
      systemMetadata.get.mockResolvedValue({ image: { fullsize: customFullsize } });
      media.extract.mockResolvedValue({ buffer: extractedBuffer, format: RawExtractedFormat.Jpeg });
      media.getImageMetadata.mockResolvedValue({ width: 3840, height: 2160, isTransparent: false });
      assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(hifItem));

      await sut.handleGenerateThumbnails({ id: hifItem.id });

      expect(media.decodeImage).toHaveBeenCalledExactlyOnceWith(hifItem.originalPath, decodeOpts(Colorspace.P3));
      expect(media.generateThumbnail).toHaveBeenCalledTimes(3);
      expectThumbCall(makeThumbOpts(Colorspace.P3, rawInfo, { format: ImageFormat.Webp, quality: 90 }));
    });

    it('encodes progressive JPEG for fullsize output when enabled', async () => {
      const hifItem = AssetFactory.from({ originalFileName: 'image.hif' }).exif(WIDE_GAMUT_EXIF).build();
      const { systemMetadata, media, assetJob } = mocks;
      const progressiveFullsize = { enabled: true, format: ImageFormat.Jpeg, progressive: true };
      systemMetadata.get.mockResolvedValue({ image: { fullsize: progressiveFullsize } });
      media.extract.mockResolvedValue({ buffer: extractedBuffer, format: RawExtractedFormat.Jpeg });
      media.getImageMetadata.mockResolvedValue({ width: 3840, height: 2160, isTransparent: false });
      assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(hifItem));

      await sut.handleGenerateThumbnails({ id: hifItem.id });

      expect(media.generateThumbnail).toHaveBeenCalledTimes(3);
      const fullsizeTarget = expect.stringContaining('fullsize.jpeg');
      expectThumbCall(expect.objectContaining({ format: ImageFormat.Jpeg, progressive: true }), fullsizeTarget);
    });
  });

  describe('edited asset thumbnail generation', () => {
    const initEditThumbMocks = () => {
      stubRawDecode();
      const { person, ocr } = mocks;
      person.getFaces.mockResolvedValue([]);
      ocr.getByAssetId.mockResolvedValue([]);
    };
    beforeEach(initEditThumbMocks);

    it.each([true, false])('publishes original face and OCR rows for crop=%s', async (cropped) => {
      const builder = AssetFactory.from().exif({ exifImageWidth: 1000, exifImageHeight: 1000 });
      if (cropped) {
        builder.edit({ action: AssetEditAction.Crop, parameters: { x: 0, y: 0, width: 500, height: 500 } });
      } else {
        builder.file({ type: AssetFileType.Preview, isEdited: true });
      }
      const asset = builder.build();
      const faces = [
        AssetFaceFactory.create({
          assetId: asset.id,
          imageWidth: 1000,
          imageHeight: 1000,
          boundingBoxX1: 600,
          boundingBoxX2: 700,
        }),
        AssetFaceFactory.create({ assetId: asset.id, imageWidth: 1000, imageHeight: 1000, isVisible: false }),
        AssetFaceFactory.create({ assetId: asset.id, imageWidth: 1000, imageHeight: 1000 }),
      ].map((face) => ({ ...face, person: null }));
      const ocrs = faces.map((face) => ({
        id: newUuid(),
        assetId: asset.id,
        isVisible: face.isVisible,
        text: 'Retained text',
        updatedAt: new Date(),
        updateId: newUuid(),
        boxScore: 0.9,
        textScore: 0.8,
        x1: face.boundingBoxX1 / 1000,
        y1: 0.1,
        x2: face.boundingBoxX2 / 1000,
        y2: 0.1,
        x3: face.boundingBoxX2 / 1000,
        y3: 0.2,
        x4: face.boundingBoxX1 / 1000,
        y4: 0.2,
      }));
      const originalFaces = structuredClone(faces);
      const originalOcrs = structuredClone(ocrs);
      mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
      mocks.person.getFaces.mockResolvedValue(faces);
      mocks.ocr.getByAssetId.mockResolvedValue(ocrs);
      mocks.media.generateThumbhash.mockResolvedValue(factory.buffer());

      await expect(sut.handleAssetEditThumbnailGeneration({ id: asset.id })).resolves.toBe(JobStatus.Success);
      expect(mocks.job.collectFollowups).toHaveBeenCalledExactlyOnceWith(expect.any(Function));

      const visibleFaces = cropped ? [faces[1], faces[2]] : [faces[1]];
      const hiddenFaces = cropped ? [faces[0]] : [];
      const visibleOcrs = cropped ? [ocrs[1], ocrs[2]] : [ocrs[1]];
      const hiddenOcrs = cropped ? [ocrs[0]] : [];
      expect(mocks.person.getFaces).toHaveBeenCalledWith(asset.id, { viewingUserId: asset.ownerId });
      expect(mocks.person.updateVisibility).toHaveBeenCalledWith(visibleFaces, hiddenFaces);
      expect(mocks.ocr.updateOcrVisibilities).toHaveBeenCalledWith(asset.id, visibleOcrs, hiddenOcrs);
      expect(mocks.person.updateVisibility.mock.calls[0][0][0]).toBe(faces[1]);
      expect(mocks.ocr.updateOcrVisibilities.mock.calls[0][1][0]).toBe(ocrs[1]);
      expect(faces).toEqual(originalFaces);
      expect(ocrs).toEqual(originalOcrs);
    });

    describe('as a job in Activity (FL-43)', () => {
      const edited = () =>
        AssetFactory.from()
          .exif()
          .edit({ action: AssetEditAction.Crop })
          .files([
            { type: AssetFileType.FullSize, isEdited: true },
            { type: AssetFileType.Preview, isEdited: true },
            { type: AssetFileType.Thumbnail, isEdited: true },
          ])
          .build();

      beforeEach(() => {
        mocks.mediaOperation.reportProgress.mockResolvedValue(true);
        mocks.mediaOperation.heartbeat.mockResolvedValue(true);
        mocks.mediaOperation.complete.mockResolvedValue(true);
        mocks.media.generateThumbhash.mockResolvedValue(Buffer.from('a thumbhash', 'utf8'));
      });

      it('replaces the edited previews under the job’s claim and completes it with the photo', async () => {
        const asset = edited();
        mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
        mocks.mediaOperation.beginJobQueueRun.mockResolvedValue({
          operation: { id: 'op-1', ownerId: asset.ownerId, assetId: asset.id },
          claimToken: 'token-1',
        } as never);
        mocks.mediaOperation.beginValidation.mockResolvedValue(true);

        await expect(sut.handleAssetEditThumbnailGeneration({ id: asset.id, operationId: 'op-1' })).resolves.toBe(
          JobStatus.Success,
        );

        expect(mocks.mediaOperation.beginValidation.mock.invocationCallOrder[0]).toBeLessThan(
          mocks.asset.upsertFiles.mock.invocationCallOrder[0],
        );
        expect(mocks.mediaOperation.complete).toHaveBeenCalledWith('op-1', 'token-1', { resultAssetId: asset.id });
      });

      it('leaves the recorded previews alone when the job lost its claim', async () => {
        const asset = edited();
        mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
        mocks.mediaOperation.beginJobQueueRun.mockResolvedValue({
          operation: { id: 'op-1', ownerId: asset.ownerId, assetId: asset.id },
          claimToken: 'token-1',
        } as never);
        mocks.mediaOperation.beginValidation.mockResolvedValue(false);
        mocks.mediaOperation.getForWorker.mockResolvedValue({ cancelRequestedAt: null, claimToken: null } as never);

        await expect(sut.handleAssetEditThumbnailGeneration({ id: asset.id, operationId: 'op-1' })).resolves.toBe(
          JobStatus.Skipped,
        );

        expect(mocks.asset.upsertFiles).not.toHaveBeenCalled();
        expect(mocks.asset.update).not.toHaveBeenCalled();
        expect(mocks.mediaOperation.complete).not.toHaveBeenCalled();
      });

      it('does not retain visibility adoptions when the edit claim is lost after rendering', async () => {
        const asset = edited();
        mocks.assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(asset));
        mocks.mediaOperation.beginJobQueueRun.mockResolvedValue({
          operation: { id: 'op-1', ownerId: asset.ownerId, assetId: asset.id },
          claimToken: 'token-1',
        } as never);
        mocks.mediaOperation.beginValidation.mockResolvedValue(false);
        mocks.mediaOperation.getForWorker.mockResolvedValue({ cancelRequestedAt: null, claimToken: null } as never);
        const execution = {
          claim: { id: 'job-1', token: 'attempt-1', name: JobName.AssetEditThumbnailGeneration },
          signal: new AbortController().signal,
          progress: vi.fn(),
          progressUnits: 0,
          adoptions: [],
          followups: [],
          buffering: false,
        } as unknown as QueueExecution;

        await expect(
          queueExecution.run(execution, () =>
            sut.handleAssetEditThumbnailGeneration({ id: asset.id, operationId: 'op-1' }),
          ),
        ).resolves.toBe(JobStatus.Skipped);

        expect(execution.adoptions).toHaveLength(0);
        expect(mocks.person.updateVisibility).not.toHaveBeenCalled();
        expect(mocks.ocr.updateOcrVisibilities).not.toHaveBeenCalled();
        expect(mocks.asset.upsertFiles).not.toHaveBeenCalled();
        expect(mocks.mediaOperation.complete).not.toHaveBeenCalled();
      });
    });

    it('returns Success without generating thumbnails for video assets', async () => {
      const clip = AssetFactory.from({ type: AssetType.Video }).exif().build();
      const { assetJob, media } = mocks;
      assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(clip));

      await expect(sut.handleAssetEditThumbnailGeneration({ id: clip.id })).resolves.toBe(JobStatus.Success);
      expect(media.generateThumbnail).not.toHaveBeenCalled();
    });

    it('upserts edited fullsize, preview, and thumbnail records when edits exist', async () => {
      const editedTypes = [AssetFileType.FullSize, AssetFileType.Preview, AssetFileType.Thumbnail];
      const editedFiles = editedTypes.map((type) => ({ type, isEdited: true }));
      const editedAsset = AssetFactory.from().exif().edit({ action: AssetEditAction.Crop }).files(editedFiles).build();
      const { assetJob, media, person, ocr, asset } = mocks;
      assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(editedAsset));
      media.generateThumbhash.mockResolvedValue(Buffer.from('a thumbhash', 'utf8'));
      person.getFaces.mockResolvedValue([]);
      ocr.getByAssetId.mockResolvedValue([]);

      await sut.handleAssetEditThumbnailGeneration({ id: editedAsset.id });

      const expectedRows = editedTypes.map((type) => expect.objectContaining({ type, isEdited: true }));
      expect(asset.upsertFiles).toHaveBeenCalledWith(expect.arrayContaining(expectedRows));
    });

    it('forwards crop parameters into thumbnail generation options', async () => {
      const cropParams = { height: 1152, width: 1512, x: 216, y: 1512 };
      const cropAction = { action: AssetEditAction.Crop, parameters: cropParams };
      const editedAsset = AssetFactory.from().exif().edit(cropAction).build();
      const { assetJob, person, ocr } = mocks;
      assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(editedAsset));
      person.getFaces.mockResolvedValue([]);
      ocr.getByAssetId.mockResolvedValue([]);

      await sut.handleAssetEditThumbnailGeneration({ id: editedAsset.id });

      const expectedEdit = expect.objectContaining({ action: 'crop', parameters: cropParams });
      expectThumbCall(expect.objectContaining({ edits: [expectedEdit] }));
    });

    it('deletes stale edited derivatives when all edits have been removed', async () => {
      const staleFiles: Array<{ type: AssetFileType; path: string; isEdited: boolean }> = [
        [AssetFileType.Preview, 'edited1.jpg'],
        [AssetFileType.Thumbnail, 'edited2.jpg'],
        [AssetFileType.FullSize, 'edited3.jpg'],
      ].map(([type, path]) => ({ type: type as AssetFileType, path: path as string, isEdited: true }));
      const reverted = AssetFactory.from({ thumbhash: factory.buffer() }).exif().files(staleFiles).build();
      const { assetJob, media, asset } = mocks;
      assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(reverted));

      const outcome = await sut.handleAssetEditThumbnailGeneration({ id: reverted.id });

      expect(outcome).toBe(JobStatus.Success);
      expectFileDelete(expect.arrayContaining(['edited1.jpg', 'edited2.jpg', 'edited3.jpg']));
      expect(media.generateThumbnail).not.toHaveBeenCalled();
      expect(asset.upsertFiles).not.toHaveBeenCalled();
    });

    it('renders preview_edited, thumbnail_edited, and fullsize_edited outputs for edited photos', async () => {
      const editedAsset = AssetFactory.from().exif().edit().build();
      const { assetJob, person, ocr, media } = mocks;
      assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(editedAsset));
      person.getFaces.mockResolvedValue([]);
      ocr.getByAssetId.mockResolvedValue([]);

      await sut.handleAssetEditThumbnailGeneration({ id: editedAsset.id });

      expect(media.generateThumbnail).toHaveBeenCalledTimes(3);
      for (const suffix of ['preview_edited.jpeg', 'thumbnail_edited.webp', 'fullsize_edited.jpeg']) {
        expect(media.generateThumbnail).toHaveBeenCalledWith(
          rawBuffer,
          expect.anything(),
          expect.stringContaining(suffix),
        );
      }
    });

    it('recomputes original thumbhash when no edits remain on the asset', async () => {
      const plain = AssetFactory.from().exif().build();
      const { assetJob, media } = mocks;
      assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(plain));
      media.generateThumbhash.mockResolvedValue(factory.buffer());

      await sut.handleAssetEditThumbnailGeneration({ id: plain.id, source: 'upload' });

      expect(media.generateThumbhash).toHaveBeenCalledTimes(1);
    });

    it('persists regenerated thumbhash for edited assets', async () => {
      const editedAsset = AssetFactory.from().exif().edit().build();
      const computedHash = factory.buffer();
      const { assetJob, media, person, ocr, asset } = mocks;
      assetJob.getForGenerateThumbnailJob.mockResolvedValue(getForGenerateThumbnail(editedAsset));
      media.generateThumbhash.mockResolvedValue(computedHash);
      person.getFaces.mockResolvedValue([]);
      ocr.getByAssetId.mockResolvedValue([]);

      await sut.handleAssetEditThumbnailGeneration({ id: editedAsset.id });

      expect(asset.update).toHaveBeenCalledWith(expect.objectContaining({ thumbhash: computedHash }));
    });
  });

  describe('person thumbnail generation', () => {
    it('releases the superseded path only after successful claim adoption, retaining it when the face changes', async () => {
      const person = PersonFactory.create({ faceAssetId: newUuid(), thumbnailPath: '/old-person.jpeg' });
      mocks.person.getByGroupId.mockResolvedValue(person as never);
      mocks.person.getFaceById.mockResolvedValue({ assetId: newUuid() } as never);
      mocks.person.getDataForThumbnailGenerationJob.mockResolvedValue(personThumbnailStub.newThumbnailMiddle);
      mocks.media.decodeImage.mockResolvedValue({
        data: Buffer.from(''),
        info: { width: 1000, height: 1000 } as OutputInfo,
      });
      const context = {
        claim: { id: newUuid(), token: newUuid(), name: JobName.PersonGenerateThumbnail },
        signal: new AbortController().signal,
        progress: vi.fn(),
        progressUnits: 0,
        adoptions: [],
        followups: [],
        buffering: false,
      } as unknown as QueueExecution;
      await queueExecution.run(context, () =>
        sut.handleGeneratePersonThumbnail({ ownerId: person.ownerId, personGroupId: person.personGroupId }),
      );
      // the new path, then handing it to copies of the person
      expect(context.adoptions).toHaveLength(2);
      expect(mocks.job.queue).not.toHaveBeenCalled();
      const query = {
        select: vi.fn(),
        where: vi.fn(),
        forUpdate: vi.fn(),
        set: vi.fn(),
        execute: vi.fn().mockResolvedValue([]),
      };
      for (const name of ['select', 'where', 'forUpdate', 'set'] as const) query[name].mockReturnValue(query);
      const tx = { selectFrom: vi.fn().mockReturnValue(query), updateTable: vi.fn().mockReturnValue(query) };
      const lock = vi.spyOn(physicalFiles, 'lockFilePath').mockResolvedValue();
      try {
        await context.adoptions[0](tx as never);
        expect(lock).toHaveBeenCalledWith(tx, expect.stringContaining('.attempts'));
        expect(mocks.job.queue).toHaveBeenCalledWith({
          name: JobName.FileDelete,
          data: { files: ['/old-person.jpeg'] },
        });
        expect(query.set.mock.invocationCallOrder[0]).toBeLessThan(mocks.job.queue.mock.invocationCallOrder[0]);
        mocks.job.queue.mockClear();
        tx.updateTable.mockClear();
        mocks.person.getByGroupId.mockResolvedValue({ ...person, faceAssetId: newUuid() } as never);
        await expect(context.adoptions[0](tx as never)).rejects.toThrow('Person thumbnail source changed');
        expect(tx.updateTable).not.toHaveBeenCalled();
        expect(mocks.job.queue).not.toHaveBeenCalled();
      } finally {
        lock.mockRestore();
      }
    });

    it('renders person thumbnail even when machine learning is turned off', async () => {
      const { systemMetadata, person, media } = mocks;
      systemMetadata.get.mockResolvedValue(systemConfigStub.machineLearningDisabled);
      person.getDataForThumbnailGenerationJob.mockResolvedValue(personThumbnailStub.newThumbnailMiddle);

      const status = await sut.handleGeneratePersonThumbnail({ ownerId: 'owner-1', personGroupId: 'person-group-1' });

      expect(status).toBe(JobStatus.Success);
      expect(media.generatePersonThumbnail).toHaveBeenCalledTimes(1);
    });

    it.each([
      {
        label: 'skips when person group record is missing',
        job: { ownerId: 'owner-1', personGroupId: 'person-group-1' },
      },
      {
        label: 'skips when person has no faceAssetId',
        job: (() => {
          const p = PersonFactory.create({ faceAssetId: null });
          return { ownerId: p.ownerId, personGroupId: p.personGroupId };
        })(),
      },
      {
        label: 'skips when referenced face record is missing',
        job: { ownerId: 'owner-1', personGroupId: 'person-group-1' },
      },
    ])('$label', async ({ job }) => {
      const { media, person } = mocks;

      const status = await sut.handleGeneratePersonThumbnail(job);

      expect(status).toBe(JobStatus.Skipped);
      expect(media.generatePersonThumbnail).not.toHaveBeenCalled();
      expect(media.generateThumbnail).not.toHaveBeenCalled();
      expect(person.update).not.toHaveBeenCalled();
    });

    it.each([
      {
        label: 'crops person thumbnail directly from original image path',
        stub: personThumbnailStub.newThumbnailMiddle,
        expectedSource: personThumbnailStub.newThumbnailMiddle.originalPath,
      },
      {
        label: 'crops person thumbnail from preview path when face source is a video',
        stub: personThumbnailStub.videoThumbnail,
        expectedSource: personThumbnailStub.videoThumbnail.previewPath,
      },
    ])('$label', async ({ stub, expectedSource }) => {
      const subject = PersonFactory.create();
      const { person, storage, media } = mocks;
      person.getDataForThumbnailGenerationJob.mockResolvedValue(stub);

      const status = await sut.handleGeneratePersonThumbnail({
        ownerId: subject.ownerId,
        personGroupId: subject.personGroupId,
      });

      expect(status).toBe(JobStatus.Success);
      expect(person.getDataForThumbnailGenerationJob).toHaveBeenCalledWith(
        { ownerId: subject.ownerId, personGroupId: subject.personGroupId },
        undefined,
      );
      expect(storage.mkdirSync).toHaveBeenCalledWith(expect.any(String));
      expect(media.decodeImage).not.toHaveBeenCalled();
      expect(media.generateThumbnail).not.toHaveBeenCalled();
      const cropSpec = { format: ImageFormat.Jpeg, quality: 80, size: 250 };
      expectPersonThumbCall(
        expectedSource,
        { colorspace: Colorspace.P3, orientation: undefined, processInvalidImages: false },
        {
          box: { x1: stub.x1, y1: stub.y1, x2: stub.x2, y2: stub.y2 },
          oldWidth: stub.oldWidth,
          oldHeight: stub.oldHeight,
          ...cropSpec,
        },
      );
      const anyPath = expect.any(String);
      expect(person.update).toHaveBeenCalledWith({
        ownerId: subject.ownerId,
        personGroupId: subject.personGroupId,
        thumbnailPath: anyPath,
      });
    });

    describe('a face that is sideways in its photo (FL-1383)', () => {
      const sideways = { ...personThumbnailStub.newThumbnailMiddle, x1: 100, y1: 100, x2: 300, y2: 200 };
      const uprightBox = { x1: 150, y1: 100, x2: 300, y2: 300 };
      const sidewaysBox = { x1: 100, y1: 150, x2: 400, y2: 300 };
      const generate = async () => {
        const person = PersonFactory.create();
        mocks.person.getDataForThumbnailGenerationJob.mockResolvedValue(sideways);
        mocks.media.generateThumbnail.mockResolvedValue();
        mocks.media.decodeImage.mockResolvedValue({
          data: Buffer.from(''),
          info: { width: 400, height: 500 } as OutputInfo,
        });
        await expect(
          sut.handleGeneratePersonThumbnail({ ownerId: person.ownerId, personGroupId: person.personGroupId }),
        ).resolves.toBe(JobStatus.Success);
        return mocks.media.generateThumbnail.mock.calls.at(-1)![1];
      };

      it('turns the thumbnail the way the face detector reads the face upright', async () => {
        mocks.machineLearning.detectFaces
          .mockResolvedValueOnce({
            imageWidth: 500,
            imageHeight: 500,
            faces: [{ boundingBox: sidewaysBox, embedding: '[]', score: 0.7 }],
          })
          .mockResolvedValueOnce({
            imageWidth: 500,
            imageHeight: 500,
            faces: [{ boundingBox: uprightBox, embedding: '[]', score: 0.85 }],
          });

        const thumbnail = await generate();

        // the detector reads the face with room around it, a quarter turn each way
        expect(mocks.machineLearning.detectFaces).toHaveBeenCalledTimes(2);
        // each check has its own time limit, so a detector that does not answer cannot hold the job
        expect(mocks.machineLearning.detectFaces).toHaveBeenCalledWith(
          expect.anything(),
          expect.any(String),
          expect.anything(),
          expect.any(AbortSignal),
        );
        expect(mocks.media.generateThumbnail.mock.calls[0][1]).toMatchObject({
          size: 500,
          edits: [
            { action: 'crop', parameters: { width: 300, height: 300 } },
            { action: 'rotate', parameters: { angle: 90 } },
          ],
        });
        expect(thumbnail).toMatchObject({
          size: 250,
          edits: [{ action: 'crop' }, { action: 'rotate', parameters: { angle: 270 } }],
        });
      });

      it('leaves the thumbnail as it is when no turn reads as an upright face', async () => {
        mocks.machineLearning.detectFaces.mockResolvedValue({ imageWidth: 500, imageHeight: 500, faces: [] });

        expect((await generate()).edits).toEqual([expect.objectContaining({ action: 'crop' })]);
      });

      it('leaves the thumbnail as it is when the face detector cannot be reached', async () => {
        mocks.machineLearning.detectFaces.mockRejectedValue(new Error('offline'));

        expect((await generate()).edits).toEqual([expect.objectContaining({ action: 'crop' })]);
      });

      it('never checks a sealed source: nothing decrypted from a Locked file is written to scratch (FL-721)', async () => {
        vi.mocked(isPlainCopyPath).mockReturnValueOnce(true);
        const person = PersonFactory.create();
        mocks.person.getDataForThumbnailGenerationJob.mockResolvedValue(sideways);

        await expect(
          sut.handleGeneratePersonThumbnail({ ownerId: person.ownerId, personGroupId: person.personGroupId }),
        ).resolves.toBe(JobStatus.Success);

        expect(mocks.machineLearning.detectFaces).not.toHaveBeenCalled();
        // only the thumbnail itself was written via single-op crop, no probe crops or raw IPC bounce
        expect(mocks.media.generatePersonThumbnail).toHaveBeenCalledTimes(1);
        expect(mocks.media.generateThumbnail).not.toHaveBeenCalled();
      });

      it('does not ask the face detector about an upright face', async () => {
        mocks.person.getDataForThumbnailGenerationJob.mockResolvedValue(personThumbnailStub.newThumbnailMiddle);
        const person = PersonFactory.create();

        await sut.handleGeneratePersonThumbnail({ ownerId: person.ownerId, personGroupId: person.personGroupId });

        expect(mocks.machineLearning.detectFaces).not.toHaveBeenCalled();
        expect(mocks.media.generatePersonThumbnail).toHaveBeenCalledTimes(1);
      });
    });

    it.each([
      {
        label: 'forwards start-edge face bounding box and image dimensions',
        stub: personThumbnailStub.newThumbnailStart,
      },
      { label: 'forwards end-edge face bounding box and image dimensions', stub: personThumbnailStub.newThumbnailEnd },
      {
        label: 'forwards negative face box coordinates without rejecting',
        stub: personThumbnailStub.negativeCoordinate,
      },
      {
        label: 'forwards overflowing face box coordinates without rejecting',
        stub: personThumbnailStub.overflowingCoordinate,
      },
    ])('$label', async ({ stub }) => {
      const subject = PersonFactory.create();
      const { person } = mocks;
      person.getDataForThumbnailGenerationJob.mockResolvedValue(stub);
      person.update.mockResolvedValue(subject);

      const status = await sut.handleGeneratePersonThumbnail({
        ownerId: subject.ownerId,
        personGroupId: subject.personGroupId,
      });

      expect(status).toBe(JobStatus.Success);
      expectPersonThumbCall(
        stub.originalPath,
        { colorspace: Colorspace.P3, orientation: undefined, processInvalidImages: false },
        expect.objectContaining({
          box: { x1: stub.x1, y1: stub.y1, x2: stub.x2, y2: stub.y2 },
          oldWidth: stub.oldWidth,
          oldHeight: stub.oldHeight,
          size: 250,
        }),
      );
    });

    it('uses high-res embedded RAW preview buffer for person thumbnails when enabled', async () => {
      const subject = PersonFactory.create();
      const rawStub = personThumbnailStub.rawEmbeddedThumbnail;
      const embedded = Buffer.from('');
      const { systemMetadata, person, media } = mocks;
      systemMetadata.get.mockResolvedValue({ image: { extractEmbedded: true } });
      person.getDataForThumbnailGenerationJob.mockResolvedValue(rawStub);
      person.update.mockResolvedValue(subject);
      media.extract.mockResolvedValue({ buffer: embedded, format: RawExtractedFormat.Jpeg });
      media.getImageMetadata.mockResolvedValue({ width: 2160, height: 3840, isTransparent: false });

      const status = await sut.handleGeneratePersonThumbnail({
        ownerId: subject.ownerId,
        personGroupId: subject.personGroupId,
      });

      expect(status).toBe(JobStatus.Success);
      expect(media.extract).toHaveBeenCalledWith(rawStub.originalPath);
      expectPersonThumbCall(
        embedded,
        { colorspace: Colorspace.P3, orientation: ExifOrientation.Horizontal, processInvalidImages: false },
        expect.objectContaining({
          box: { x1: rawStub.x1, y1: rawStub.y1, x2: rawStub.x2, y2: rawStub.y2 },
          oldWidth: rawStub.oldWidth,
          oldHeight: rawStub.oldHeight,
          size: 250,
        }),
      );
    });

    it('does not attempt embedded extraction for non-RAW person thumbnail sources', async () => {
      const subject = PersonFactory.create();
      const { person, media } = mocks;
      person.getDataForThumbnailGenerationJob.mockResolvedValue(personThumbnailStub.newThumbnailMiddle);

      const status = await sut.handleGeneratePersonThumbnail({
        ownerId: subject.ownerId,
        personGroupId: subject.personGroupId,
      });

      expect(status).toBe(JobStatus.Success);
      expect(media.extract).not.toHaveBeenCalled();
      expect(media.generatePersonThumbnail).toHaveBeenCalledTimes(1);
    });

    it.each([
      {
        label: 'falls back to original RAW path when no embedded preview is returned',
        extracted: undefined,
        metadata: undefined,
      },
      {
        label: 'falls back to original RAW path when embedded preview resolution is too low',
        extracted: { buffer: Buffer.from(''), format: RawExtractedFormat.Jpeg },
        metadata: { width: 1000, height: 1000, isTransparent: false },
      },
    ])('$label', async ({ extracted, metadata }) => {
      const subject = PersonFactory.create();
      const rawStub = personThumbnailStub.rawEmbeddedThumbnail;
      const { systemMetadata, person, media } = mocks;
      systemMetadata.get.mockResolvedValue({ image: { extractEmbedded: true } });
      person.getDataForThumbnailGenerationJob.mockResolvedValue(rawStub);
      if (extracted) {
        media.extract.mockResolvedValue(extracted);
      }
      if (metadata) {
        media.getImageMetadata.mockResolvedValue(metadata);
      }

      const status = await sut.handleGeneratePersonThumbnail({
        ownerId: subject.ownerId,
        personGroupId: subject.personGroupId,
      });

      expect(status).toBe(JobStatus.Success);
      expect(media.extract).toHaveBeenCalledWith(rawStub.originalPath);
      expectPersonThumbCall(
        rawStub.originalPath,
        { colorspace: Colorspace.P3, orientation: undefined, processInvalidImages: false },
        expect.any(Object),
      );
    });
  });

  describe('durable video selection', () => {
    it.each([true, false])('materializes selected video IDs (force=%s)', async (force) => {
      const query = {};
      mocks.assetJob.selectionForVideoConversion.mockReturnValue(query as never);
      await sut.handleQueueVideoConversion({ force });
      // "Missing" leaves out videos already found playable under the current policy
      expect(mocks.assetJob.selectionForVideoConversion).toHaveBeenCalledWith(
        force,
        force ? undefined : expect.stringMatching(/^[\da-f]{64}$/),
      );
      expect(mocks.job.queueSelection).toHaveBeenCalledWith(JobName.AssetEncodeVideo, query);
      // FL-650: a full rerun warms every video's seek-bar previews; catching up never queues the whole library
      if (force) {
        expect(mocks.assetJob.selectionForVideoConversion).toHaveBeenCalledWith(true);
        expect(mocks.job.queueSelection).toHaveBeenCalledWith(JobName.AssetWarmFilmstrip, query);
      } else {
        expect(mocks.job.queueSelection).not.toHaveBeenCalledWith(JobName.AssetWarmFilmstrip, expect.anything());
      }
      expect(mocks.assetJob.streamForVideoConversion).not.toHaveBeenCalled();
    });
  });

  describe('generated physical files', () => {
    it('links a generated preview to its canonical file and deletes only the redundant output', async () => {
      const file = {
        assetId: 'asset-id',
        type: AssetFileType.Preview,
        path: '/generated/preview.jpg',
        isEdited: false,
        isProgressive: false,
        isTransparent: false,
      };
      const canonical = { id: 'physical-id', path: '/canonical/preview.jpg' };
      mocks.systemMetadata.get.mockResolvedValue({ physicalDeduplication: { enabled: true } });
      mocks.physicalFile.getCanonicalGeneratedFile.mockResolvedValue(canonical as never);
      mocks.asset.upsertFiles.mockResolvedValue();
      mocks.job.queue.mockResolvedValue();

      await (sut as any).syncFiles([], [file]);

      expect(mocks.asset.upsertFiles).toHaveBeenCalledWith([
        { ...file, path: canonical.path, physicalFileId: canonical.id },
      ]);
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.FileDelete,
        data: { files: [file.path] },
      });
    });

    it('keeps the canonical file on regeneration for a linked copy, with no master-user setting (universal storage)', async () => {
      const file = {
        assetId: 'asset-id',
        type: AssetFileType.Thumbnail,
        path: '/generated/thumbnail.webp',
        isEdited: false,
        isProgressive: false,
        isTransparent: false,
      };
      const canonical = { id: 'physical-id', path: '/canonical/thumbnail.webp' };
      const existing = { ...file, id: 'file-id', path: canonical.path, physicalFileId: canonical.id };
      mocks.physicalFile.getCanonicalGeneratedFile.mockResolvedValue(canonical as never);
      mocks.asset.upsertFiles.mockResolvedValue();
      mocks.job.queue.mockResolvedValue();

      await (sut as any).syncFiles([existing], [file]);

      // the regenerated output is dropped; the shared file and its row stay as they were
      expect(mocks.asset.upsertFiles).not.toHaveBeenCalled();
      expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.FileDelete, data: { files: [file.path] } });
      expect(mocks.job.queue).not.toHaveBeenCalledWith({
        name: JobName.FileDelete,
        data: { files: expect.arrayContaining([canonical.path]) },
      });
    });

    it('retains a shared legacy derivative while its physical registration is pending', async () => {
      const file = {
        assetId: 'asset-id',
        type: AssetFileType.Thumbnail,
        path: '/regenerated/thumbnail.webp',
        isEdited: false,
        isProgressive: false,
        isTransparent: false,
      };
      const existing = { ...file, id: 'file-id', path: '/source/thumbnail.webp', physicalFileId: null };
      mocks.physicalFile.getCanonicalGeneratedFile.mockResolvedValue({
        id: null,
        path: existing.path,
        canonicalAssetId: 'source-id',
      } as never);
      await (sut as any).syncFiles([existing], [file]);
      expect(mocks.asset.upsertFiles).not.toHaveBeenCalled();
      expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.FileDelete, data: { files: [file.path] } });
    });

    it('keeps edited outputs independent from shared generated files', async () => {
      const file = {
        assetId: 'asset-id',
        type: AssetFileType.Preview,
        path: '/edited/preview.jpg',
        isEdited: true,
        isProgressive: false,
        isTransparent: false,
      };
      mocks.asset.upsertFiles.mockResolvedValue();

      await (sut as any).syncFiles([], [file]);

      expect(mocks.asset.upsertFiles).toHaveBeenCalledWith([file]);
      expect(mocks.physicalFile.getCanonicalGeneratedFile).not.toHaveBeenCalled();
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });
  });

  describe('getVideoEditCommand', () => {
    const videoStream = probeStub.audioStreamAac.videoStream;
    const audioStream = probeStub.audioStreamAac.audioStream ?? undefined;
    const format = { ...probeStub.audioStreamAac.format, duration: 5 };

    // FL-17/FL-39: every edited master is rendered under the color decision made for its source
    const editCommand = (config: any, edits: any[], stream: any, audio: any, fmt: any) =>
      (sut as any).getVideoEditCommand(
        config,
        edits,
        stream,
        audio,
        fmt,
        resolveEditedMasterColorPolicy(stream, config),
      );
    const editPlan = (config: any, edits: any[], stream: any, audio: any, fmt: any) =>
      (sut as any).getVideoEditCommandPlan(
        config,
        edits,
        stream,
        audio,
        fmt,
        resolveEditedMasterColorPolicy(stream, config),
      );
    const getPlan = (ffmpeg: Partial<SystemConfig['ffmpeg']>, edits: any[]) =>
      editPlan({ ...defaults.ffmpeg, ...ffmpeg }, edits, videoStream, audioStream, format);

    it('holds the final picture through a longer audio timeline before applying whole-clip speed', () => {
      const source = { ...videoStream, duration: 22.362289 };
      const timeline = { ...format, duration: 22.616236 };
      const edits = [{ action: AssetEditAction.Speed, parameters: { rate: 2 } }];
      const command = editCommand(defaults.ffmpeg, edits, source, audioStream, timeline);
      expect(getFilterOption(command.outputOptions)).toContain(
        'tpad=stop_mode=clone:stop_duration=0.2539,settb=1/90000,setpts=0.5*PTS',
      );
      expect(command.outputOptions).toEqual(
        expect.arrayContaining(['-filter:a', 'atempo=2', '-fps_mode', 'passthrough']),
      );
      expect(command.outputOptions).not.toContain('-shortest');
      const fallback = (sut as any).getVideoEditSoftwareFallbackCommandPlan(
        defaults.ffmpeg,
        edits,
        source,
        audioStream,
        timeline,
        'hardware failed',
        resolveEditedMasterColorPolicy(source, defaults.ffmpeg),
      );
      expect(getFilterOption(fallback.command.outputOptions)).toContain(
        'tpad=stop_mode=clone:stop_duration=0.2539,settb=1/90000,setpts=0.5*PTS',
      );
      for (const duration of [undefined, null, NaN, Infinity, 0, 22.616236, 23]) {
        const unchanged = editCommand(defaults.ffmpeg, edits, { ...source, duration }, audioStream, timeline);
        expect(getFilterOption(unchanged.outputOptions)).not.toContain('tpad');
      }
      const unchanged = editCommand(
        defaults.ffmpeg,
        [{ action: AssetEditAction.AutoEnhance, parameters: { enabled: true } }],
        source,
        audioStream,
        timeline,
      );
      expect(getFilterOption(unchanged.outputOptions)).not.toContain('tpad');
    });

    it('should preserve edited dimensions independently of playback resolution', () => {
      const source = { ...videoStream, width: 3840, height: 2160, rotation: 0 };
      const edits = [{ action: AssetEditAction.Rotate, parameters: { angle: 90 } }];
      const commands = ['480', '720', '1080', 'original'].map((targetResolution) =>
        editCommand({ ...defaults.ffmpeg, targetResolution }, edits, source, audioStream, format),
      );

      for (const command of commands) {
        // FL-39: a right-angle turn alone is written to the display matrix; every packet is kept
        expect(command.inputOptions).toEqual(expect.arrayContaining(['-display_rotation']));
        expect(command.outputOptions).toEqual(expect.arrayContaining(['-c', 'copy']));
        expect(command).toEqual(commands[0]);
      }
      expect((sut as any).getVideoEditDimensions(edits, source)).toEqual({ width: 2160, height: 3840 });
    });

    it('should report the dimensions actually rendered for portrait sources and chroma-aligned crops', () => {
      const portrait = { ...videoStream, width: 3840, height: 2160, rotation: -90 };
      expect((sut as any).getVideoEditDimensions([], portrait)).toEqual({ width: 2160, height: 3840 });
      const edits = [
        { action: AssetEditAction.Crop, parameters: { x: 0, y: 0, width: 1001, height: 501 } },
        { action: AssetEditAction.Rotate, parameters: { angle: 90 } },
      ];
      expect((sut as any).getVideoEditDimensions(edits, portrait)).toEqual({ width: 500, height: 1000 });
      const command = editCommand(defaults.ffmpeg, edits, portrait, audioStream, format);
      expect(getFilterOption(command.outputOptions)).toBe('crop=1000:500:0:0,transpose=1');
    });

    it('keeps every audio track of a multi-track source (FL-2136)', () => {
      const pcm = { ...audioStream, index: 2, codecName: 'pcm_s16le', channels: 1, channelLayout: 'mono' };
      const command = (edits: any[]) =>
        (sut as any)
          .getVideoEditCommand(
            defaults.ffmpeg,
            edits,
            videoStream,
            audioStream,
            format,
            resolveEditedMasterColorPolicy(videoStream, defaults.ffmpeg),
            [pcm],
          )
          .outputOptions.join(' ');

      const mirrored = command([{ action: AssetEditAction.Mirror, parameters: { axis: 'horizontal' } }]);
      expect(mirrored).toContain('-map 0:1 -map 0:2');
      expect(mirrored).toContain('-c:a:0 copy -c:a:1 aac -ac:a:1 1 -channel_layout:a:1 mono');

      const ranged = command([{ action: AssetEditAction.Speed, parameters: { rate: 2, startMs: 0, endMs: 1000 } }]);
      expect(ranged).toContain('[v0][a0][a0t1][v1][a1][a1t1]concat=n=2:v=1:a=2[vout][aout][aoutt1]');
      expect(ranged).toContain('-map [vout] -map [aout] -map [aoutt1]');

      const muted = command([{ action: AssetEditAction.Audio, parameters: { muted: true } }]);
      expect(muted).not.toContain('-map 0:2');
    });

    it('works a speed change out on a clock finer than one tick per picture (FL-2136)', () => {
      const avi = { ...videoStream, timeBase: 30, timeBaseRational: { num: 1, den: 30 } };
      const speed = [{ action: AssetEditAction.Speed, parameters: { rate: 2 } }];
      const faster = editCommand(defaults.ffmpeg, speed, avi, audioStream, format).outputOptions;
      expect(getFilterOption(faster)).toContain('settb=1/90000,setpts=0.5*PTS');
      expect(faster[faster.indexOf('-video_track_timescale') + 1]).toBe('90000');

      const mirror = [{ action: AssetEditAction.Mirror, parameters: { axis: 'horizontal' } }];
      const unchanged = editCommand(defaults.ffmpeg, mirror, avi, audioStream, format).outputOptions;
      expect(unchanged[unchanged.indexOf('-video_track_timescale') + 1]).toBe('30');
    });

    it('brings non-square pixels to the display raster before cropping (FL-2136)', () => {
      const anamorphic = { ...videoStream, width: 1024, height: 576, codedWidth: 720, rotation: 0 };
      const crop = [{ action: AssetEditAction.Crop, parameters: { x: 0, y: 0, width: 800, height: 400 } }];
      const command = editCommand(defaults.ffmpeg, crop, anamorphic, audioStream, format);
      expect(getFilterOption(command.outputOptions)).toBe('scale=1024:576,setsar=1,crop=800:400:0:0');
    });

    it('should build a complex filter graph for speed segments with audio', () => {
      const command = editCommand(
        defaults.ffmpeg,
        [
          { action: AssetEditAction.Speed, parameters: { rate: 0.5, startMs: 1000, endMs: 3000 } },
          { action: AssetEditAction.Audio, parameters: { volume: 0.75 } },
        ],
        videoStream,
        audioStream,
        format,
      );

      const filterComplexIndex = command.outputOptions.indexOf('-filter_complex');
      const filterGraph = command.outputOptions[filterComplexIndex + 1];

      expect(filterComplexIndex).toBeGreaterThan(-1);
      expect(command.outputOptions).toEqual(expect.arrayContaining(['-map', '[vout]', '-map', '[aout]']));
      expect(command.outputOptions).not.toContain('-vf');
      expect(command.outputOptions).not.toContain('-filter:a');
      expect(filterGraph).toContain('[0:0]trim=start=0:end=1,settb=1/90000,setpts=1*(PTS-STARTPTS)[v0]');
      expect(filterGraph).toContain('[0:0]trim=start=1:end=3,settb=1/90000,setpts=2*(PTS-STARTPTS)[v1]');
      expect(filterGraph).toContain('[0:1]atrim=start=1:end=3,asetpts=PTS-STARTPTS,atempo=0.5[a1]');
      expect(filterGraph).toContain('concat=n=3:v=1:a=1[vout][aconcat]');
      expect(filterGraph).not.toContain('scale=');
      expect(filterGraph).toContain('[aconcat]volume=0.75[aout]');
    });

    it('plays the whole-clip speed in the gaps between speed ranges (FL-113)', () => {
      const edits = [
        { action: AssetEditAction.Speed, parameters: { rate: 2 } },
        { action: AssetEditAction.Speed, parameters: { rate: 0.5, startMs: 1000, endMs: 3000 } },
      ];
      const command = editCommand(defaults.ffmpeg, edits, videoStream, audioStream, format);
      const filterGraph = command.outputOptions[command.outputOptions.indexOf('-filter_complex') + 1];

      expect(filterGraph).toContain('[0:0]trim=start=0:end=1,settb=1/90000,setpts=0.5*(PTS-STARTPTS)[v0]');
      expect(filterGraph).toContain('[0:0]trim=start=1:end=3,settb=1/90000,setpts=2*(PTS-STARTPTS)[v1]');
      expect(filterGraph).toContain('[0:0]trim=start=3:end=5,settb=1/90000,setpts=0.5*(PTS-STARTPTS)[v2]');
      // The whole-clip rate is not applied a second time on top of the ranges.
      expect(filterGraph).not.toContain('setpts=0.5*PTS');
      expect((sut as any).getVideoEditDurationMs(edits, format)).toBe(500 + 4000 + 1000);
    });

    it('scales a straightened picture to cover its frame instead of leaving black corners (FL-113)', () => {
      const command = editCommand(
        defaults.ffmpeg,
        [{ action: AssetEditAction.Straighten, parameters: { angle: 5, fill: true } }],
        videoStream,
        audioStream,
        format,
      );
      const filters = getFilterOption(command.outputOptions);
      expect(filters).toContain('rotate=5*PI/180:fillcolor=black');
      expect(filters).toMatch(
        /rotate=5\*PI\/180:fillcolor=black,scale=trunc\(iw\*1\.\d+\/2\)\*2:trunc\(ih\*1\.\d+\/2\)\*2,crop=1920:1080/,
      );
    });

    it("renders the develop model of the quick editor with the still renderer's tone curve (FL-113)", () => {
      const command = editCommand(
        defaults.ffmpeg,
        [
          {
            action: AssetEditAction.Adjust,
            parameters: { model: 'develop', exposure: 0.5, contrast: 20, saturation: -10, preset: 'Mono' },
          },
        ],
        videoStream,
        audioStream,
        format,
      );
      const filters = getFilterOption(command.outputOptions);
      expect(filters).toMatch(/curves=r='0\/0 [^']+':g='[^']+':b='[^']+'/);
      expect(filters).toContain('eq=saturation=0.9');
      expect(filters).toContain('colorchannelmixer=rr=0.2126:rg=0.7152:rb=0.0722');
      // The earlier adjustment model is not applied to develop values.
      expect(filters).not.toContain('eq=contrast=');
    });

    it('keeps the earlier adjustment model for recipes without the develop marker', () => {
      const command = editCommand(
        defaults.ffmpeg,
        [{ action: AssetEditAction.Adjust, parameters: { contrast: 20 } }],
        videoStream,
        audioStream,
        format,
      );
      expect(getFilterOption(command.outputOptions)).toContain('eq=contrast=1.2');
    });

    it('anchors text on the prototype grid with a shadow (FL-113)', () => {
      const command = editCommand(
        defaults.ffmpeg,
        [
          {
            action: AssetEditAction.TextOverlay,
            parameters: {
              text: 'Title',
              x: 0.5,
              y: 1,
              position: 'bottom',
              shadow: true,
              size: 0.05,
              color: '#ffffff',
            },
          },
        ],
        videoStream,
        audioStream,
        format,
      );
      const filters = getFilterOption(command.outputOptions);
      expect(filters).toContain("drawtext=text='Title':x=(w-text_w)/2:y=h-text_h-w*0.04:fontsize=h*0.05");
      expect(filters).toContain(':shadowcolor=black@0.7:shadowx=0:shadowy=3');
    });

    it('crops the stabilized edges and limits gain above 100% (FL-113)', () => {
      const command = editCommand(
        defaults.ffmpeg,
        [
          { action: AssetEditAction.Stabilize, parameters: { enabled: true, cropEdges: true } },
          { action: AssetEditAction.Audio, parameters: { volume: 1.4, limit: true } },
        ],
        videoStream,
        audioStream,
        format,
      );
      expect(getFilterOption(command.outputOptions)).toContain(
        'deshake,crop=trunc(iw*0.96/2)*2:trunc(ih*0.96/2)*2,scale=1920:1080',
      );
      expect(getFilterOption(command.outputOptions, '-filter:a')).toBe('volume=1.4,alimiter=limit=0.98');
    });

    it('renders an earlier recipe exactly as before: no fill, no edge crop, no limiter', () => {
      const command = editCommand(
        defaults.ffmpeg,
        [
          { action: AssetEditAction.Straighten, parameters: { angle: 5 } },
          { action: AssetEditAction.Stabilize, parameters: { enabled: true } },
          { action: AssetEditAction.Audio, parameters: { volume: 1.4 } },
        ],
        videoStream,
        audioStream,
        format,
      );
      const filters = getFilterOption(command.outputOptions);
      expect(filters).toMatch(/^rotate=5\*PI\/180:fillcolor=black,deshake(,|$)/);
      expect(filters).not.toContain('scale=trunc(iw*');
      expect(filters).not.toContain('crop=trunc(iw*0.96');
      expect(getFilterOption(command.outputOptions, '-filter:a')).toBe('volume=1.4');
    });

    it('copies the packets for a lone fast trim instead of re-encoding (FL-113)', () => {
      const command = editCommand(
        defaults.ffmpeg,
        [{ action: AssetEditAction.Trim, parameters: { startMs: 1000, endMs: 4000, mode: 'fast' } }],
        videoStream,
        audioStream,
        format,
      );
      expect(command.inputOptions).toEqual(['-ss', '1']);
      expect(command.outputOptions).toEqual(expect.arrayContaining(['-t', '3', '-c', 'copy']));
      expect(command.outputOptions).not.toContain('-vf');
    });

    it('renders a fast trim frame-accurately when another edit needs a re-encode', () => {
      const command = editCommand(
        defaults.ffmpeg,
        [
          { action: AssetEditAction.Trim, parameters: { startMs: 1000, endMs: 4000, mode: 'fast' } },
          { action: AssetEditAction.Rotate, parameters: { angle: 90 } },
        ],
        videoStream,
        audioStream,
        format,
      );
      expect(command.outputOptions).not.toEqual(expect.arrayContaining(['-c', 'copy']));
      expect(getFilterOption(command.outputOptions)).toContain('transpose=1');
    });

    it('should offset text overlay timing after trimming video', () => {
      const command = editCommand(
        defaults.ffmpeg,
        [
          { action: AssetEditAction.Trim, parameters: { startMs: 1000, endMs: 5000 } },
          {
            action: AssetEditAction.TextOverlay,
            parameters: { text: 'Hello', x: 0.5, y: 0.5, startMs: 3000, endMs: 4000, size: 0.06, color: '#ffffff' },
          },
        ],
        videoStream,
        audioStream,
        format,
      );

      expect(getFilterOption(command.outputOptions)).toContain(String.raw`:enable='between(t\,2\,3)'`);
    });

    it('should map text overlay timing and duration through trimmed speed segments', () => {
      const edits = [
        { action: AssetEditAction.Trim, parameters: { startMs: 1000, endMs: 5000 } },
        { action: AssetEditAction.Speed, parameters: { rate: 0.5, startMs: 1000, endMs: 3000 } },
        {
          action: AssetEditAction.TextOverlay,
          parameters: { text: 'Hello', x: 0.5, y: 0.5, startMs: 3000, endMs: 4000, size: 0.06, color: '#ffffff' },
        },
      ];
      const command = editCommand(defaults.ffmpeg, edits, videoStream, audioStream, format);
      const filterComplexIndex = command.outputOptions.indexOf('-filter_complex');
      const filterGraph = command.outputOptions[filterComplexIndex + 1];

      expect(filterGraph).toContain(String.raw`:enable='between(t\,4\,5)'`);
      expect((sut as any).getVideoEditDurationMs(edits, format)).toBe(6000);
    });

    it('should keep software command shape when hardware acceleration is disabled', () => {
      const plan = getPlan({ accel: TranscodeHardwareAcceleration.Disabled }, [
        { action: AssetEditAction.Crop, parameters: { x: 2, y: 4, width: 300, height: 201 } },
      ]);

      expect(plan.mode).toBe('Software');
      expect(plan.command.inputOptions).not.toEqual(expect.arrayContaining(['-hwaccel']));
      expect(plan.command.inputOptions).not.toEqual(expect.arrayContaining(['-init_hw_device']));
      expect(plan.command.outputOptions).toEqual(
        // FL-39: the edited master is never encoded below the master quality cap, whatever the playback crf
        expect.arrayContaining(['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', String(EDITED_MASTER_MAX_CRF)]),
      );
      expect(getFilterOption(plan.command.outputOptions)).toBe('crop=300:200:2:4');
    });

    it.each([
      [TranscodeHardwareAcceleration.Nvenc, 'cuda', 'h264_nvenc'],
      [TranscodeHardwareAcceleration.Qsv, 'qsv', 'h264_qsv'],
      [TranscodeHardwareAcceleration.Vaapi, 'vaapi', 'h264_vaapi'],
      [TranscodeHardwareAcceleration.Rkmpp, 'rkmpp', 'h264_rkmpp'],
    ])('should keep hardware decode and encode for trim-only edits with %s', (accel, hwaccel, codec) => {
      sut.videoInterfaces = { dri: ['renderD128'], mali: true };

      const plan = getPlan({ accel, accelDecode: true }, [
        { action: AssetEditAction.Trim, parameters: { startMs: 1000, endMs: 3000 } },
      ]);

      expect(plan.mode).toBe('HardwareNative');
      expect(plan.command.inputOptions).toEqual(expect.arrayContaining(['-hwaccel', hwaccel]));
      expect(plan.command.outputOptions).toEqual(expect.arrayContaining(['-c:v', codec]));
    });

    it('should retain source autorotation when hardware encoding a portrait trim', () => {
      const plan = editPlan(
        { ...defaults.ffmpeg, accel: TranscodeHardwareAcceleration.Nvenc, accelDecode: true },
        [{ action: AssetEditAction.Trim, parameters: { startMs: 1000, endMs: 3000 } }],
        { ...videoStream, rotation: 90 },
        audioStream,
        format,
      );
      expect(plan.mode).toBe('HybridHardwareEncode');
      expect(plan.command.inputOptions).not.toContain('-noautorotate');
      expect(plan.command.inputOptions).not.toContain('-hwaccel');
      expect(plan.command.outputOptions).toContain('h264_nvenc');
    });

    it.each([
      [TranscodeHardwareAcceleration.Nvenc, 'h264_nvenc', 'hwupload_cuda'],
      [TranscodeHardwareAcceleration.Qsv, 'h264_qsv', 'hwupload=extra_hw_frames=64'],
      [TranscodeHardwareAcceleration.Vaapi, 'h264_vaapi', 'hwupload=extra_hw_frames=64'],
      [TranscodeHardwareAcceleration.Rkmpp, 'h264_rkmpp', null],
    ])(
      'should disable hardware decode and keep hardware encode for CPU edit filters with %s',
      (accel, codec, upload) => {
        sut.videoInterfaces = { dri: ['renderD128'], mali: true };

        const plan = getPlan({ accel, accelDecode: true }, [
          { action: AssetEditAction.Crop, parameters: { x: 2, y: 4, width: 300, height: 200 } },
          { action: AssetEditAction.Rotate, parameters: { angle: 90 } },
        ]);
        const filter = getFilterOption(plan.command.outputOptions);

        expect(plan.mode).toBe('HybridHardwareEncode');
        expect(plan.command.inputOptions).not.toEqual(expect.arrayContaining(['-hwaccel']));
        expect(plan.command.outputOptions).toEqual(expect.arrayContaining(['-c:v', codec]));
        expect(filter).toContain('crop=300:200:2:4');
        expect(filter).toContain('transpose=1');
        if (upload) {
          expect(filter).toContain(upload);
        }
        expect(filter).not.toContain('scale=');
      },
    );

    it('should append preset and thread options but never the playback bitrate cap to an edited master', () => {
      const plan = getPlan({ maxBitrate: '10000k', threads: 2 }, [
        { action: AssetEditAction.Trim, parameters: { startMs: 1000, endMs: 3000 } },
      ]);

      expect(plan.command.outputOptions).toEqual(
        expect.arrayContaining(['-preset', 'ultrafast', '-threads', '2', '-crf', String(EDITED_MASTER_MAX_CRF)]),
      );
      // FL-39: the playback transcode settings describe a proxy; they never cap the edited master
      expect(plan.command.outputOptions).not.toContain('-maxrate');
      expect(plan.command.outputOptions).not.toContain('-bufsize');
    });
  });

  describe('handleAssetVideoEditGeneration', () => {
    it('should retry edited video rendering with software acceleration when hardware rendering fails', async () => {
      const asset = {
        ...AssetFactory.create({ id: 'video-id', type: AssetType.Video, originalPath: '/original/path.ext' }),
        projectionType: null,
        make: null,
        model: null,
        videoStream: probeStub.videoStreamH264.videoStream,
        audioStream: probeStub.audioStreamAac.audioStream,
        format: { ...probeStub.videoStreamH264.format, duration: 5 },
        files: [],
      };
      const { assetJob } = mocks;
      assetJob.getForVideoConversion.mockResolvedValue(asset);
      mocks.assetEdit.getRequestedVideoVersion.mockResolvedValue(undefined);
      mocks.assetEdit.getAll.mockResolvedValue([
        { id: 'edit-id', action: AssetEditAction.Crop, parameters: { x: 2, y: 4, width: 300, height: 200 } },
      ]);
      mocks.systemMetadata.get.mockResolvedValue({
        ffmpeg: { accel: TranscodeHardwareAcceleration.Nvenc, accelDecode: true },
      });
      mocks.media.transcode.mockRejectedValueOnce(new Error('gpu failed')).mockResolvedValueOnce(void 0);
      sut.videoInterfaces = { dri: ['renderD128'], mali: true };
      (sut as any).generateVideoThumbnails = () =>
        Promise.resolve({
          files: [],
          thumbhash: Buffer.from('thumbhash'),
          fullsizeDimensions: { width: 300, height: 200 },
        });

      await expect(sut.handleAssetVideoEditGeneration({ id: asset.id })).resolves.toBe(JobStatus.Success);

      // Without a retained version the saved edits and files are this render's inputs: fully fenced.
      expect(mocks.job.guardAssetSource).toHaveBeenCalledExactlyOnceWith(asset.id, { derivatives: true });
      expect(mocks.media.transcode).toHaveBeenCalledTimes(2);
      expect(mocks.media.transcode).toHaveBeenNthCalledWith(
        1,
        '/original/path.ext',
        expect.any(String),
        expect.objectContaining({
          inputOptions: expect.arrayContaining(['-init_hw_device', 'cuda=cuda:0', '-filter_hw_device', 'cuda']),
          outputOptions: expect.arrayContaining(['-c:v', 'h264_nvenc']),
        }),
      );
      expect(mocks.media.transcode).toHaveBeenNthCalledWith(
        2,
        '/original/path.ext',
        expect.any(String),
        expect.objectContaining({
          inputOptions: expect.not.arrayContaining(['-hwaccel', '-init_hw_device']),
          outputOptions: expect.arrayContaining(['-c:v', 'libx264']),
        }),
      );
      expect(mocks.asset.upsertFiles).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({
            assetId: asset.id,
            type: AssetFileType.EncodedVideo,
            isEdited: true,
          }),
        ]),
      );
    });

    describe('edited-master policy (FL-39, FL-16)', () => {
      const editedAsset = (overrides: Record<string, unknown> = {}) => ({
        ...AssetFactory.create({ id: 'video-id', type: AssetType.Video, originalPath: '/original/path.ext' }),
        projectionType: null,
        make: null,
        model: null,
        checksum: Buffer.from('checksum'),
        videoStream: probeStub.videoStreamH264.videoStream,
        audioStream: probeStub.audioStreamAac.audioStream,
        format: { ...probeStub.videoStreamH264.format, duration: 5 },
        files: [],
        ...overrides,
      });

      const stubThumbnails = () => {
        (sut as any).generateVideoThumbnails = () =>
          Promise.resolve({
            files: [],
            thumbhash: Buffer.from('thumbhash'),
            fullsizeDimensions: { width: 300, height: 200 },
          });
      };

      const lastTranscodeOptions = () => {
        const calls = mocks.media.transcode.mock.calls;
        return calls.at(-1)![2].outputOptions as string[];
      };

      beforeEach(() => {
        sut.videoInterfaces = { dri: ['renderD128'], mali: true };
        stubThumbnails();
        mocks.assetEdit.getAll.mockResolvedValue([
          { id: 'edit-id', action: AssetEditAction.Crop, parameters: { x: 2, y: 4, width: 300, height: 200 } },
        ]);
      });

      it('renders a sealed video edit from a plain copy and queues LockedSeal (FL-721)', async () => {
        const base = editedAsset();
        const locked = await lockedFixture(base.ownerId);
        try {
          locked.loadKey();
          const originalPath = await locked.seal('clip.mp4', 'plain video', 'video/mp4');
          mocks.assetJob.getForVideoConversion.mockResolvedValue({ ...base, originalPath });
          mocks.asset.getLockedEncryptionItems.mockResolvedValue([
            { id: 'video-id', ownerId: base.ownerId, pending: false, mode: 'pin' as const },
          ]);
          mocks.systemMetadata.get.mockResolvedValue({
            ffmpeg: { accel: TranscodeHardwareAcceleration.Disabled },
          } as never as SystemConfig);
          const inputs: string[] = [];
          mocks.media.transcode.mockImplementation(async (input) => {
            if (typeof input === 'string' && input.endsWith('/clip.mp4')) {
              inputs.push(input);
              expect(await readFile(input, 'utf8')).toBe('plain video');
            }
          });

          await expect(sut.handleAssetVideoEditGeneration({ id: 'video-id' })).resolves.toBe(JobStatus.Success);

          expect(inputs.length).toBeGreaterThan(0);
          expect(inputs.every((input) => input.startsWith(locked.tmp))).toBe(true);
          expect(await locked.copiesLeft()).toBe(0);
          expect(mocks.job.queueAll).toHaveBeenCalledWith([{ name: JobName.LockedSeal, data: { id: 'video-id' } }]);
        } finally {
          await locked.cleanup();
        }
      });

      it('does not let the playback resolution, CRF or bitrate ceiling cap the edited master', async () => {
        mocks.assetJob.getForVideoConversion.mockResolvedValue(editedAsset());
        mocks.systemMetadata.get.mockResolvedValue({
          ffmpeg: {
            accel: TranscodeHardwareAcceleration.Disabled,
            crf: 30,
            targetResolution: '720',
            maxBitrate: '3000k',
          },
        } as never as SystemConfig);

        await expect(sut.handleAssetVideoEditGeneration({ id: 'video-id' })).resolves.toBe(JobStatus.Success);

        const outputOptions = lastTranscodeOptions();
        // The master quality target is clamped to at least CRF 18, never the playback CRF.
        expect(outputOptions[outputOptions.indexOf('-crf') + 1]).toBe('18');
        // The playback bitrate ceiling must not truncate the master.
        expect(outputOptions).not.toContain('-maxrate');
        expect(outputOptions).not.toContain('-bufsize');
        // 1920x1080 source, cropped to 300x200 by the recipe alone — no playback downscale.
        expect(getFilterOption(outputOptions)).not.toContain('scale=');
      });

      it('preserves rational timing and any variable-frame-rate mapping', async () => {
        mocks.assetJob.getForVideoConversion.mockResolvedValue(editedAsset());
        mocks.systemMetadata.get.mockResolvedValue({
          ffmpeg: { accel: TranscodeHardwareAcceleration.Disabled },
        } as never as SystemConfig);

        await expect(sut.handleAssetVideoEditGeneration({ id: 'video-id' })).resolves.toBe(JobStatus.Success);

        const outputOptions = lastTranscodeOptions();
        expect(outputOptions[outputOptions.indexOf('-fps_mode') + 1]).toBe('passthrough');
        expect(outputOptions[outputOptions.indexOf('-video_track_timescale') + 1]).toBe('600');
      });

      it('does not downmix the master to stereo, and stream-copies an untouched track', async () => {
        mocks.assetJob.getForVideoConversion.mockResolvedValue(editedAsset());
        mocks.systemMetadata.get.mockResolvedValue({
          ffmpeg: { accel: TranscodeHardwareAcceleration.Disabled },
        } as never as SystemConfig);

        await expect(sut.handleAssetVideoEditGeneration({ id: 'video-id' })).resolves.toBe(JobStatus.Success);

        const outputOptions = lastTranscodeOptions();
        expect(outputOptions).not.toContain('-ac');
        expect(outputOptions[outputOptions.indexOf('-c:a') + 1]).toBe('copy');
      });

      it('re-encodes audio without forcing stereo when the recipe changes the audio', async () => {
        mocks.assetEdit.getAll.mockResolvedValue([
          { id: 'edit-id', action: AssetEditAction.Audio, parameters: { volume: 0.5 } },
        ]);
        mocks.assetJob.getForVideoConversion.mockResolvedValue(editedAsset());
        mocks.systemMetadata.get.mockResolvedValue({
          ffmpeg: { accel: TranscodeHardwareAcceleration.Disabled },
        } as never as SystemConfig);

        await expect(sut.handleAssetVideoEditGeneration({ id: 'video-id' })).resolves.toBe(JobStatus.Success);

        const outputOptions = lastTranscodeOptions();
        expect(outputOptions).not.toContain('-ac');
        expect(outputOptions[outputOptions.indexOf('-c:a') + 1]).not.toBe('copy');
      });

      it('tags the master with the source colour volume and keeps its bit depth', async () => {
        mocks.assetJob.getForVideoConversion.mockResolvedValue(
          editedAsset({ videoStream: probeStub.videoStreamHDR.videoStream }),
        );
        mocks.systemMetadata.get.mockResolvedValue({
          ffmpeg: { accel: TranscodeHardwareAcceleration.Disabled, tonemap: ToneMapping.Disabled },
        } as never as SystemConfig);

        await expect(sut.handleAssetVideoEditGeneration({ id: 'video-id' })).resolves.toBe(JobStatus.Success);

        const outputOptions = lastTranscodeOptions();
        expect(outputOptions[outputOptions.indexOf('-color_trc') + 1]).toBe('smpte2084');
        expect(outputOptions[outputOptions.indexOf('-color_primaries') + 1]).toBe('bt2020');
        // A 10-bit source keeps 10 bits: the H.264 playback codec is promoted rather than flattening it.
        expect(outputOptions[outputOptions.indexOf('-c:v') + 1]).toBe('libx265');
        expect(getFilterOption(outputOptions)).toContain('format=yuv420p10le');
      });

      it('keeps a full-range source in full range instead of hard-coding limited range (FL-102)', async () => {
        mocks.assetJob.getForVideoConversion.mockResolvedValue(
          editedAsset({ videoStream: { ...probeStub.videoStreamHDR.videoStream, colorRange: 'pc' } }),
        );
        mocks.systemMetadata.get.mockResolvedValue({
          ffmpeg: { accel: TranscodeHardwareAcceleration.Disabled, tonemap: ToneMapping.Disabled },
        } as never as SystemConfig);

        await expect(sut.handleAssetVideoEditGeneration({ id: 'video-id' })).resolves.toBe(JobStatus.Success);

        const outputOptions = lastTranscodeOptions();
        expect(getFilterOption(outputOptions)).toContain('out_range=pc');
        expect(getFilterOption(outputOptions)).not.toContain('out_range=tv');
        expect(outputOptions[outputOptions.indexOf('-color_range') + 1]).toBe('pc');
      });

      it('does not tag a range the plain 8-bit chain never converted to (FL-102)', async () => {
        mocks.assetJob.getForVideoConversion.mockResolvedValue(
          editedAsset({ videoStream: { ...probeStub.videoStreamH264.videoStream, colorRange: 'pc' } }),
        );
        mocks.systemMetadata.get.mockResolvedValue({
          ffmpeg: { accel: TranscodeHardwareAcceleration.Disabled, tonemap: ToneMapping.Disabled },
        } as never as SystemConfig);

        await expect(sut.handleAssetVideoEditGeneration({ id: 'video-id' })).resolves.toBe(JobStatus.Success);

        const outputOptions = lastTranscodeOptions();
        expect(getFilterOption(outputOptions) ?? '').not.toContain('out_range=');
        expect(outputOptions).not.toContain('-color_range');
      });

      it('delivers limited range when the source does not state its range (FL-102)', async () => {
        mocks.assetJob.getForVideoConversion.mockResolvedValue(
          editedAsset({ videoStream: probeStub.videoStreamHDR.videoStream }),
        );
        mocks.systemMetadata.get.mockResolvedValue({
          ffmpeg: { accel: TranscodeHardwareAcceleration.Disabled, tonemap: ToneMapping.Disabled },
        } as never as SystemConfig);

        await expect(sut.handleAssetVideoEditGeneration({ id: 'video-id' })).resolves.toBe(JobStatus.Success);

        const outputOptions = lastTranscodeOptions();
        expect(getFilterOption(outputOptions)).toContain('out_range=tv');
        expect(outputOptions[outputOptions.indexOf('-color_range') + 1]).toBe('tv');
      });

      it('tags a tone-mapped master as Rec. 709 rather than copying the source HDR tags', async () => {
        mocks.assetJob.getForVideoConversion.mockResolvedValue(
          editedAsset({ videoStream: probeStub.videoStreamHDR.videoStream }),
        );
        mocks.systemMetadata.get.mockResolvedValue({
          ffmpeg: { accel: TranscodeHardwareAcceleration.Disabled, tonemap: ToneMapping.Hable },
        } as never as SystemConfig);

        await expect(sut.handleAssetVideoEditGeneration({ id: 'video-id' })).resolves.toBe(JobStatus.Success);

        const outputOptions = lastTranscodeOptions();
        expect(outputOptions[outputOptions.indexOf('-color_trc') + 1]).toBe('bt709');
      });

      it('fails before touching an existing master when the source cannot be preserved', async () => {
        mocks.assetJob.getForVideoConversion.mockResolvedValue(
          editedAsset({
            videoStream: { ...probeStub.videoStreamDolbyVision.videoStream, dvProfile: DvProfile.Dvhe05 },
          }),
        );
        mocks.systemMetadata.get.mockResolvedValue({
          ffmpeg: { accel: TranscodeHardwareAcceleration.Disabled },
        } as never as SystemConfig);

        await expect(sut.handleAssetVideoEditGeneration({ id: 'video-id' })).resolves.toBe(JobStatus.Failed);

        expect(mocks.media.transcode).not.toHaveBeenCalled();
        expect(mocks.asset.upsertFile).not.toHaveBeenCalled();
      });

      it('never renders over the original', async () => {
        mocks.assetJob.getForVideoConversion.mockResolvedValue(editedAsset());
        mocks.systemMetadata.get.mockResolvedValue({
          ffmpeg: { accel: TranscodeHardwareAcceleration.Disabled },
        } as never as SystemConfig);

        await expect(sut.handleAssetVideoEditGeneration({ id: 'video-id' })).resolves.toBe(JobStatus.Success);

        const [input, output] = mocks.media.transcode.mock.calls.at(-1)!;
        expect(input).toBe('/original/path.ext');
        expect(output).not.toBe('/original/path.ext');
        expect(output).toMatch(/_edited\.mp4$/);
      });

      it('preserves every packet for a lone right-angle rotation instead of re-encoding', async () => {
        mocks.assetEdit.getAll.mockResolvedValue([
          { id: 'edit-id', action: AssetEditAction.Rotate, parameters: { angle: 90 } },
        ]);
        mocks.assetJob.getForVideoConversion.mockResolvedValue(editedAsset());
        mocks.systemMetadata.get.mockResolvedValue({
          ffmpeg: { accel: TranscodeHardwareAcceleration.Disabled },
        } as never as SystemConfig);

        await expect(sut.handleAssetVideoEditGeneration({ id: 'video-id' })).resolves.toBe(JobStatus.Success);

        const command = mocks.media.transcode.mock.calls.at(-1)![2];
        expect(command.inputOptions).toEqual(['-display_rotation', '-90']);
        expect(command.outputOptions).toEqual(expect.arrayContaining(['-c', 'copy']));
        expect(command.outputOptions).not.toContain('-vf');
        expect(command.outputOptions).not.toContain('-crf');
      });

      it('records the probed length of a stream-copied fast trim, which starts at a keyframe (FL-113)', async () => {
        mocks.assetEdit.getAll.mockResolvedValue([
          {
            id: 'edit-id',
            action: AssetEditAction.Trim,
            parameters: { startMs: 1500, endMs: 4000, mode: VideoTrimMode.Fast },
          },
        ]);
        mocks.assetJob.getForVideoConversion.mockResolvedValue(editedAsset());
        mocks.systemMetadata.get.mockResolvedValue({
          ffmpeg: { accel: TranscodeHardwareAcceleration.Disabled },
        } as never as SystemConfig);
        mocks.media.probe.mockResolvedValue({
          format: { duration: 3.2 },
          videoStreams: [probeStub.videoStreamH264.videoStream],
          audioStreams: [],
        } as any);

        await expect(sut.handleAssetVideoEditGeneration({ id: 'video-id' })).resolves.toBe(JobStatus.Success);

        expect(mocks.media.transcode.mock.calls.at(-1)![2].outputOptions).toEqual(
          expect.arrayContaining(['-c', 'copy']),
        );
        // Out minus in would be 2500 ms; the copy ran from the keyframe before the in point.
        expect(mocks.asset.update).toHaveBeenCalledWith(expect.objectContaining({ id: 'video-id', duration: 3200 }));
      });

      it('re-encodes a rotation that is combined with another edit', async () => {
        mocks.assetEdit.getAll.mockResolvedValue([
          { id: 'edit-1', action: AssetEditAction.Rotate, parameters: { angle: 90 } },
          { id: 'edit-2', action: AssetEditAction.Crop, parameters: { x: 2, y: 4, width: 300, height: 200 } },
        ]);
        mocks.assetJob.getForVideoConversion.mockResolvedValue(editedAsset());
        mocks.systemMetadata.get.mockResolvedValue({
          ffmpeg: { accel: TranscodeHardwareAcceleration.Disabled },
        } as never as SystemConfig);

        await expect(sut.handleAssetVideoEditGeneration({ id: 'video-id' })).resolves.toBe(JobStatus.Success);

        const command = mocks.media.transcode.mock.calls.at(-1)![2];
        expect(command.inputOptions).not.toContain('-display_rotation');
        expect(getFilterOption(command.outputOptions)).toContain('transpose=1');
      });

      it('records the edited master lineage beside the master', async () => {
        mocks.assetJob.getForVideoConversion.mockResolvedValue(editedAsset());
        mocks.systemMetadata.get.mockResolvedValue({
          ffmpeg: { accel: TranscodeHardwareAcceleration.Disabled },
        } as never as SystemConfig);

        await expect(sut.handleAssetVideoEditGeneration({ id: 'video-id' })).resolves.toBe(JobStatus.Success);

        const [lineagePath, buffer] = mocks.storage.createOrOverwriteFile.mock.calls.at(-1)!;
        expect(lineagePath).toMatch(/_edited\.mp4\.lineage\.json$/);

        const lineage = JSON.parse((buffer as Buffer).toString('utf8'));
        expect(lineage).toEqual(
          expect.objectContaining({
            sourceAssetId: 'video-id',
            sourceOriginalPath: '/original/path.ext',
            sourceChecksum: Buffer.from('checksum').toString('base64'),
            renderer: FRAMELEAF_RENDERER,
            recipeActions: [AssetEditAction.Crop],
          }),
        );
        expect(lineage.recipeRevision).toEqual(expect.any(String));
        expect(lineage.rendererVersion).toEqual(expect.any(String));
        // FL-101: the decode qualification of the source travels with the master.
        expect(lineage.decode).toEqual({
          matrixEntry: expect.toBeOneOf([expect.any(String), null]),
          support: expect.any(String),
          reason: expect.any(String),
        });
      });

      it('writes the lineage before the edited master is published as an asset file', async () => {
        mocks.assetJob.getForVideoConversion.mockResolvedValue(editedAsset());
        mocks.systemMetadata.get.mockResolvedValue({
          ffmpeg: { accel: TranscodeHardwareAcceleration.Disabled },
        } as never as SystemConfig);

        await expect(sut.handleAssetVideoEditGeneration({ id: 'video-id' })).resolves.toBe(JobStatus.Success);

        expect(mocks.asset.upsertFiles).toHaveBeenCalledWith(
          expect.arrayContaining([
            expect.objectContaining({ assetId: 'video-id', type: AssetFileType.EncodedVideo, isEdited: true }),
          ]),
        );
        expect(mocks.storage.createOrOverwriteFile.mock.invocationCallOrder[0]).toBeLessThan(
          mocks.asset.upsertFiles.mock.invocationCallOrder[0],
        );
      });
    });
  });

  describe('version-owned video publication', () => {
    beforeEach(() => {
      mocks.media.probePackets.mockResolvedValue({
        presentation: { startPts: 0, endPts: 18_000 },
        packetCount: 900,
        totalDuration: 18_000,
        outputFrames: 900,
        keyframePts: [0],
        keyframeAccDuration: [600],
        keyframeOwnDuration: [600],
      });
    });
    const versionFor = (
      asset: { id: string; ownerId: string; originalPath: string; checksum: Buffer },
      purpose: 'save' | 'export' | 'revert',
    ) => ({
      id: newUuid(),
      assetId: asset.id,
      ownerId: asset.ownerId,
      sourcePath: asset.originalPath,
      sourceChecksum: asset.checksum,
      recipe: [{ action: AssetEditAction.Crop, parameters: { x: 0, y: 0, width: 200, height: 100 } }],
      purpose,
      status: 'pending' as const,
      masterPath: null,
      proxyPath: null,
      files: [],
      createdAt: new Date(),
    });

    it('refuses an unqualified original before rendering and fails only that version', async () => {
      const videoStream = { ...probeStub.videoStreamDolbyVision.videoStream, dvProfile: DvProfile.Dvhe05 };
      const asset = {
        ...AssetFactory.create({ type: AssetType.Video }),
        projectionType: null,
        make: null,
        model: null,
        videoStream: probeStub.videoStreamH264.videoStream,
        audioStream: null,
        format: probeStub.videoStreamH264.format,
        files: [],
      };
      const version = versionFor(asset, 'save');
      const { assetJob } = mocks;
      assetJob.getForVideoConversion.mockResolvedValue(asset);
      mocks.assetEdit.getRequestedVideoVersion.mockResolvedValue(version as any);
      mocks.assetEdit.failVideoVersion.mockResolvedValue(undefined);
      // The version's own original is probed; the asset row's (edited) metadata is not trusted.
      mocks.media.probe.mockResolvedValue({ videoStreams: [videoStream], audioStreams: [], format: asset.format });

      await expect(sut.handleAssetVideoEditGeneration({ id: asset.id })).resolves.toBe(JobStatus.Failed);

      // A retained version's publication decides about later saves and replaced thumbnails itself.
      expect(mocks.job.guardAssetSource).toHaveBeenCalledExactlyOnceWith(asset.id, { derivatives: false });
      expect(mocks.media.probe).toHaveBeenCalledExactlyOnceWith(asset.originalPath);
      expect(mocks.media.transcode).not.toHaveBeenCalled();
      expect(mocks.assetEdit.failVideoVersion).toHaveBeenCalledExactlyOnceWith(asset.id, version.id);
      expect(mocks.assetEdit.publishVideoVersion).not.toHaveBeenCalled();
      expect(mocks.storage.unlink).not.toHaveBeenCalled();
    });

    it('queues the edited files a first versioned revert released from a pre-history edit', async () => {
      const asset = {
        ...AssetFactory.create({ type: AssetType.Video }),
        projectionType: null,
        make: null,
        model: null,
        videoStream: probeStub.videoStreamH264.videoStream,
        audioStream: null,
        format: probeStub.videoStreamH264.format,
        files: [],
      };
      const version = { ...versionFor(asset, 'revert'), recipe: [] };
      const { assetJob } = mocks;
      assetJob.getForVideoConversion.mockResolvedValue(asset);
      mocks.assetEdit.getRequestedVideoVersion.mockResolvedValue(version as any);
      mocks.assetEdit.publishVideoVersion.mockResolvedValue({
        published: true,
        releasedPaths: ['/legacy_edited.mp4', '/legacy_edited.mp4.lineage.json'],
      });
      mocks.media.probe.mockResolvedValue({
        videoStreams: [probeStub.videoStreamH264.videoStream],
        audioStreams: [],
        format: asset.format,
      });

      await expect(sut.handleAssetVideoEditGeneration({ id: asset.id })).resolves.toBe(JobStatus.Success);

      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.FileDelete,
        data: { files: ['/legacy_edited.mp4', '/legacy_edited.mp4.lineage.json'] },
      });
    });

    it.each([
      [true, true, true],
      [false, true, true],
      [true, false, true],
      [true, true, false],
    ])(
      'distinguishes deferred supersession from source/claim refusal (superseded=%s, claim=%s, registration=%s)',
      async (superseded, claim, registration) => {
        const asset = AssetFactory.create({ type: AssetType.Video });
        const version = versionFor(asset, 'save');
        let requestedId = version.id;
        mocks.assetEdit.publishVideoVersion.mockImplementation(() =>
          Promise.resolve({
            published: requestedId === version.id,
            releasedPaths: [],
            ...(requestedId !== version.id && superseded && { superseded: true }),
          }),
        );
        mocks.mediaOperation.beginJobQueueRun.mockResolvedValue({
          operation: { id: 'op-1', ownerId: asset.ownerId, assetId: asset.id },
          claimToken: 'token-1',
        } as never);
        mocks.mediaOperation.reportProgress.mockResolvedValue(true);
        mocks.mediaOperation.beginValidation.mockResolvedValue(registration);
        mocks.mediaOperation.complete.mockResolvedValue(claim);
        const tracker = new EditOperationTracker(mocks.mediaOperation, mocks.job, mocks.logger);
        const context = {
          claim: { id: 'job', token: 'attempt', name: JobName.AssetVideoEditGeneration },
          signal: new AbortController().signal,
          progress: vi.fn(),
          progressUnits: 0,
          adoptions: [],
          afterCommit: [],
          followups: [],
          buffering: false,
        } as unknown as QueueExecution;
        const candidates = ['/attempt/master.mp4', '/attempt/master.mp4.lineage.json', '/attempt/proxy.mp4'];
        const execution = queueExecution.run(context, () =>
          tracker.execute('op-1', async (run) => {
            const accepted = await (sut as any).publishVideoVersion(
              version,
              { masterPath: candidates[0], files: [], width: 1080, height: 1920, duration: 1000 },
              run,
              candidates,
            );
            return accepted ? JobStatus.Success : JobStatus.Skipped;
          }),
        );
        expect(mocks.assetEdit.publishVideoVersion).not.toHaveBeenCalled();
        expect(mocks.mediaOperation.complete).not.toHaveBeenCalled();
        if (registration) {
          await execution;
        } else {
          await expect(execution).rejects.toThrow('Edit operation lost its claim before publication');
          expect(mocks.assetEdit.publishVideoVersion).not.toHaveBeenCalled();
          expect(mocks.mediaOperation.complete).not.toHaveBeenCalled();
          expect(mocks.storage.unlink).not.toHaveBeenCalled();
          expect(context.afterCommit).toEqual([]);
          return;
        }
        // The next Save replaces the requested version after rendering, before deferred adoption.
        requestedId = newUuid();
        const transaction = {} as never;
        const adoption = queueExecution.run(context, () =>
          publicationTransaction.run(transaction, async () => {
            for (const adopt of context.adoptions) await adopt(transaction);
          }),
        );
        if (superseded && claim) {
          await expect(adoption).resolves.toBeUndefined();
          expect(mocks.mediaOperation.complete).toHaveBeenCalledExactlyOnceWith(
            'op-1',
            'token-1',
            { resultAssetId: null, result: EDIT_NOTHING_PUBLISHED },
            transaction,
            true,
          );
          expect(mocks.storage.unlink).not.toHaveBeenCalled();
          for (const notify of context.afterCommit ?? []) await notify();
          expect(mocks.storage.unlink.mock.calls.map(([file]) => file)).toEqual(candidates);
        } else if (superseded) {
          await expect(adoption).rejects.toThrow('Edit operation lost its claim before publication');
          expect(mocks.storage.unlink).not.toHaveBeenCalled();
        } else {
          await expect(adoption).rejects.toThrow('Video version changed before publication');
          expect(mocks.mediaOperation.complete).not.toHaveBeenCalled();
          expect(context.afterCommit).toEqual([]);
        }
        expect(mocks.job.queue).not.toHaveBeenCalled();
      },
    );

    it('defers version references and released-file intents until queue publication', async () => {
      const asset = {
        ...AssetFactory.create({ type: AssetType.Video }),
        projectionType: null,
        make: null,
        model: null,
        videoStream: probeStub.videoStreamH264.videoStream,
        audioStream: null,
        format: probeStub.videoStreamH264.format,
        files: [],
      };
      const version = { ...versionFor(asset, 'revert'), recipe: [] };
      const { assetJob } = mocks;
      assetJob.getForVideoConversion.mockResolvedValue(asset);
      mocks.assetEdit.getRequestedVideoVersion.mockResolvedValue(version as any);
      mocks.assetEdit.publishVideoVersion.mockResolvedValue({ published: true, releasedPaths: ['/retired.mp4'] });
      mocks.media.probe.mockResolvedValue({
        videoStreams: [asset.videoStream],
        audioStreams: [],
        format: asset.format,
      });
      const context = {
        claim: { id: 'job', token: 'attempt', name: JobName.AssetVideoEditGeneration },
        signal: new AbortController().signal,
        progress: vi.fn(),
        progressUnits: 0,
        adoptions: [],
        followups: [],
        buffering: false,
      } as unknown as QueueExecution;

      await expect(
        queueExecution.run(context, () => sut.handleAssetVideoEditGeneration({ id: asset.id })),
      ).resolves.toBe(JobStatus.Success);
      expect(mocks.assetEdit.publishVideoVersion).not.toHaveBeenCalled();
      expect(mocks.job.queue).not.toHaveBeenCalled();
      expect(context.adoptions).toHaveLength(1);
      expect(mocks.job.collectFollowups).toHaveBeenCalledExactlyOnceWith(expect.any(Function));
      await queueExecution.run(context, async () => {
        for (const adopt of context.adoptions) await adopt({} as never);
      });
      expect(mocks.assetEdit.publishVideoVersion).toHaveBeenCalledOnce();
      expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.FileDelete, data: { files: ['/retired.mp4'] } });
    });

    it('publishes an export master and proxy without replacing the current thumbnails', async () => {
      const videoStream = {
        ...probeStub.videoStreamH264.videoStream,
        timeBaseRational: { num: 1, den: 600 },
        width: 300,
        height: 200,
        rotation: 0,
      };
      const asset = {
        ...AssetFactory.create({ type: AssetType.Video }),
        projectionType: null,
        make: null,
        model: null,
        videoStream,
        audioStream: null,
        format: probeStub.videoStreamH264.format,
        files: [],
      };
      const version = versionFor(asset, 'export');
      mocks.systemMetadata.get.mockResolvedValue({ ffmpeg: { accel: TranscodeHardwareAcceleration.Disabled } });
      const { assetJob } = mocks;
      assetJob.getForVideoConversion.mockResolvedValue(asset);
      mocks.assetEdit.getVideoVersion.mockResolvedValue(version as any);
      mocks.assetEdit.publishVideoVersion.mockResolvedValue({ published: true, releasedPaths: [] });
      mocks.media.transcode.mockResolvedValue(undefined);
      mocks.media.probe.mockResolvedValue({
        videoStreams: [{ ...videoStream, width: 200, height: 100 }],
        audioStreams: [],
        format: { ...asset.format, duration: 30 },
      });
      const thumbnails = vi.fn();
      (sut as any).generateVideoThumbnails = thumbnails;

      await expect(sut.handleAssetVideoEditGeneration({ id: asset.id, versionId: version.id })).resolves.toBe(
        JobStatus.Success,
      );

      expect(mocks.assetEdit.getVideoVersion).toHaveBeenCalledWith(asset.id, version.id);
      expect(thumbnails).not.toHaveBeenCalled();
      const [master, proxy] = [mocks.media.transcode.mock.calls[0][1], mocks.media.transcode.mock.calls[1][1]];
      expect(master).toMatch(new RegExp(String.raw`${version.id}_.+\.master\.mp4$`));
      expect(proxy).toMatch(new RegExp(String.raw`${version.id}_.+\.proxy\.mp4$`));
      expect(mocks.storage.createOrOverwriteFile).toHaveBeenCalledWith(`${master}.lineage.json`, expect.any(Buffer));
      expect(mocks.assetEdit.publishVideoVersion).toHaveBeenCalledExactlyOnceWith(
        version,
        expect.objectContaining({
          masterPath: master,
          files: [expect.objectContaining({ type: AssetFileType.EncodedVideo, path: proxy, isEdited: true })],
        }),
      );
      expect(mocks.storage.unlink).not.toHaveBeenCalled();
    });

    it.each([null, { startPts: 0, endPts: 9000 }])(
      'refuses unavailable or truncated full-clip timing before lineage, proxy or publication',
      async (presentation) => {
        const videoStream = {
          ...probeStub.videoStreamH264.videoStream,
          timeBaseRational: { num: 1, den: 600 },
          width: 300,
          height: 200,
          rotation: 0,
        };
        const asset = {
          ...AssetFactory.create({ type: AssetType.Video }),
          projectionType: null,
          make: null,
          model: null,
          videoStream,
          audioStream: null,
          format: probeStub.videoStreamH264.format,
          files: [],
        };
        const version = versionFor(asset, 'export');
        const { assetJob } = mocks;
        assetJob.getForVideoConversion.mockResolvedValue(asset);
        mocks.assetEdit.getVideoVersion.mockResolvedValue(version as any);
        mocks.assetEdit.failVideoVersion.mockResolvedValue(undefined);
        mocks.media.transcode.mockResolvedValue(undefined);
        mocks.media.probe.mockResolvedValue({
          videoStreams: [{ ...videoStream, width: 200, height: 100 }],
          audioStreams: [],
          format: asset.format,
        });
        mocks.media.probePackets
          .mockResolvedValueOnce({
            presentation: { startPts: 0, endPts: 18_000 },
            packetCount: 900,
            totalDuration: 18_000,
            outputFrames: 900,
            keyframePts: [],
            keyframeAccDuration: [],
            keyframeOwnDuration: [],
          })
          .mockResolvedValueOnce({
            presentation,
            packetCount: 900,
            totalDuration: 18_000,
            outputFrames: 900,
            keyframePts: [],
            keyframeAccDuration: [],
            keyframeOwnDuration: [],
          });
        await expect(sut.handleAssetVideoEditGeneration({ id: asset.id, versionId: version.id })).resolves.toBe(
          JobStatus.Failed,
        );
        expect(mocks.media.transcode).toHaveBeenCalledOnce();
        expect(mocks.storage.createOrOverwriteFile).not.toHaveBeenCalled();
        expect(mocks.assetEdit.publishVideoVersion).not.toHaveBeenCalled();
        expect(mocks.assetEdit.failVideoVersion).toHaveBeenCalledExactlyOnceWith(asset.id, version.id);
        expect(mocks.storage.unlink).toHaveBeenCalledWith(expect.stringMatching(/\.master\.mp4$/));
      },
    );

    describe('audio validation of the master (FL-102)', () => {
      const surround = {
        index: 1,
        codecName: 'eac3',
        profile: null,
        bitrate: 640_000,
        channels: 6,
        channelLayout: '5.1(side)',
        sampleRate: 48_000,
      };
      const setup = (masterAudio: Record<string, unknown>[]) => {
        const videoStream = {
          ...probeStub.videoStreamH264.videoStream,
          timeBaseRational: { num: 1, den: 600 },
          width: 300,
          height: 200,
          rotation: 0,
        };
        const asset = {
          ...AssetFactory.create({ type: AssetType.Video }),
          projectionType: null,
          make: null,
          model: null,
          videoStream,
          audioStream: surround,
          format: probeStub.videoStreamH264.format,
          files: [],
        };
        const version = versionFor(asset, 'export');
        mocks.systemMetadata.get.mockResolvedValue({ ffmpeg: { accel: TranscodeHardwareAcceleration.Disabled } });
        const { assetJob } = mocks;
        assetJob.getForVideoConversion.mockResolvedValue(asset);
        mocks.assetEdit.getVideoVersion.mockResolvedValue(version as any);
        mocks.assetEdit.publishVideoVersion.mockResolvedValue({ published: true, releasedPaths: [] });
        mocks.assetEdit.failVideoVersion.mockResolvedValue(undefined);
        mocks.media.transcode.mockResolvedValue(undefined);
        const master = { ...videoStream, width: 200, height: 100, duration: 30, frameRate: 30 };
        mocks.media.probe
          .mockResolvedValueOnce({
            videoStreams: [videoStream],
            audioStreams: [surround],
            format: { ...asset.format, duration: 30 },
          })
          .mockResolvedValue({
            videoStreams: [master],
            audioStreams: masterAudio as never,
            format: { ...asset.format, duration: 30 },
          });
        return { asset, version };
      };

      it('publishes a master whose 5.1 track survives and ends with the picture', async () => {
        const { asset, version } = setup([{ ...surround, duration: 30.01 }]);
        await expect(sut.handleAssetVideoEditGeneration({ id: asset.id, versionId: version.id })).resolves.toBe(
          JobStatus.Success,
        );
        expect(mocks.assetEdit.publishVideoVersion).toHaveBeenCalledOnce();
      });

      it.each([
        ['lost its audio', []],
        ['was folded to stereo', [{ ...surround, channels: 2, channelLayout: 'stereo', duration: 30 }]],
        ['drifted from the picture', [{ ...surround, duration: 29.5 }]],
      ])('never publishes a master whose audio %s', async (_, masterAudio) => {
        const { asset, version } = setup(masterAudio);
        await expect(sut.handleAssetVideoEditGeneration({ id: asset.id, versionId: version.id })).resolves.toBe(
          JobStatus.Failed,
        );
        expect(mocks.assetEdit.publishVideoVersion).not.toHaveBeenCalled();
        expect(mocks.storage.unlink).toHaveBeenCalledWith(expect.stringMatching(/\.master\.mp4$/));
      });
    });

    describe('as a job in Activity (FL-43)', () => {
      const exportSetup = () => {
        const videoStream = {
          ...probeStub.videoStreamH264.videoStream,
          timeBaseRational: { num: 1, den: 600 },
          width: 300,
          height: 200,
          rotation: 0,
        };
        const asset = {
          ...AssetFactory.create({ type: AssetType.Video }),
          projectionType: null,
          make: null,
          model: null,
          videoStream,
          audioStream: null,
          format: probeStub.videoStreamH264.format,
          files: [],
        };
        const version = versionFor(asset, 'export');
        mocks.systemMetadata.get.mockResolvedValue({ ffmpeg: { accel: TranscodeHardwareAcceleration.Disabled } });
        const { assetJob } = mocks;
        assetJob.getForVideoConversion.mockResolvedValue(asset);
        mocks.assetEdit.getVideoVersion.mockResolvedValue(version as any);
        mocks.assetEdit.publishVideoVersion.mockResolvedValue({ published: true, releasedPaths: [] });
        mocks.media.transcode.mockResolvedValue(undefined);
        mocks.media.probe.mockResolvedValue({
          videoStreams: [{ ...videoStream, width: 200, height: 100 }],
          audioStreams: [],
          format: { ...asset.format, duration: 30 },
        });
        mocks.mediaOperation.beginJobQueueRun.mockResolvedValue({
          operation: { id: 'op-1', ownerId: asset.ownerId, assetId: asset.id },
          claimToken: 'token-1',
        } as never);
        mocks.mediaOperation.reportProgress.mockResolvedValue(true);
        mocks.mediaOperation.heartbeat.mockResolvedValue(true);
        mocks.mediaOperation.complete.mockResolvedValue(true);
        mocks.mediaOperation.getForWorker.mockResolvedValue({ cancelRequestedAt: null, claimToken: 'other' } as never);
        return { asset, version };
      };

      it('publishes the version only after its job moved to validating, then completes it', async () => {
        const { asset, version } = exportSetup();
        mocks.mediaOperation.beginValidation.mockResolvedValue(true);

        await expect(
          sut.handleAssetVideoEditGeneration({ id: asset.id, versionId: version.id, operationId: 'op-1' }),
        ).resolves.toBe(JobStatus.Success);

        expect(mocks.mediaOperation.beginValidation.mock.invocationCallOrder[0]).toBeLessThan(
          mocks.assetEdit.publishVideoVersion.mock.invocationCallOrder[0],
        );
        expect(mocks.mediaOperation.complete).toHaveBeenCalledWith('op-1', 'token-1', { resultAssetId: asset.id });
      });

      it('publishes nothing and removes its files when the job lost its claim, leaving the current version', async () => {
        const { asset, version } = exportSetup();
        mocks.mediaOperation.beginValidation.mockResolvedValue(false);

        await expect(
          sut.handleAssetVideoEditGeneration({ id: asset.id, versionId: version.id, operationId: 'op-1' }),
        ).resolves.toBe(JobStatus.Skipped);

        expect(mocks.assetEdit.publishVideoVersion).not.toHaveBeenCalled();
        const master = mocks.media.transcode.mock.calls[0][1];
        expect(mocks.storage.unlink).toHaveBeenCalledWith(master);
        expect(mocks.mediaOperation.complete).not.toHaveBeenCalled();
        expect(mocks.mediaOperation.fail).not.toHaveBeenCalled();
      });

      it('reports a failed render with its reason and never publishes it', async () => {
        const { asset, version } = exportSetup();
        mocks.media.transcode.mockRejectedValue(new Error('ffmpeg exited with code 1'));
        mocks.mediaOperation.fail.mockResolvedValue('retrying');
        mocks.assetEdit.failVideoVersion.mockResolvedValue(undefined);

        await expect(
          sut.handleAssetVideoEditGeneration({ id: asset.id, versionId: version.id, operationId: 'op-1' }),
        ).resolves.toBe(JobStatus.Failed);

        expect(mocks.assetEdit.publishVideoVersion).not.toHaveBeenCalled();
        expect(mocks.mediaOperation.fail).toHaveBeenCalledWith(
          'op-1',
          'token-1',
          expect.objectContaining({ errorCode: 'edit_render_failed' }),
          { retry: true },
        );
      });

      it('does not render a job another delivery holds', async () => {
        const { asset, version } = exportSetup();
        mocks.mediaOperation.beginJobQueueRun.mockResolvedValue(undefined);

        await expect(
          sut.handleAssetVideoEditGeneration({ id: asset.id, versionId: version.id, operationId: 'op-1' }),
        ).resolves.toBe(JobStatus.Skipped);

        expect(mocks.media.transcode).not.toHaveBeenCalled();
      });
    });

    it.each(['save', 'export', 'revert'] as const)(
      'fails only the version, not a revert, when no audio track can be read (%s)',
      async (purpose) => {
        const videoStream = probeStub.videoStreamH264.videoStream;
        const asset = {
          ...AssetFactory.create({ type: AssetType.Video }),
          projectionType: null,
          make: null,
          model: null,
          videoStream,
          audioStream: probeStub.audioStreamAac.audioStream,
          format: probeStub.videoStreamH264.format,
          files: [],
        };
        const version = {
          id: newUuid(),
          assetId: asset.id,
          ownerId: asset.ownerId,
          sourcePath: asset.originalPath,
          sourceChecksum: asset.checksum,
          recipe: purpose === 'revert' ? [] : [{ action: AssetEditAction.Rotate, parameters: { angle: 90 } }],
          purpose,
          status: 'pending',
          masterPath: null,
          proxyPath: null,
          files: [],
          createdAt: new Date(),
        };
        const { assetJob } = mocks;
        assetJob.getForVideoConversion.mockResolvedValue(asset);
        mocks.assetEdit.getRequestedVideoVersion.mockResolvedValue(version as any);
        mocks.assetEdit.getVideoVersion.mockResolvedValue(version as any);
        mocks.assetEdit.failVideoVersion.mockResolvedValue(undefined);
        mocks.assetEdit.publishVideoVersion.mockResolvedValue({ published: true, releasedPaths: [] });
        mocks.media.probe.mockResolvedValue({
          videoStreams: [videoStream],
          audioStreams: [
            { ...probeStub.audioStreamAac.audioStream!, codecName: null, index: 1 },
            { ...probeStub.audioStreamAac.audioStream!, codecName: null, index: 2 },
          ],
          format: asset.format,
        });
        await expect(
          sut.handleAssetVideoEditGeneration({
            id: asset.id,
            ...(purpose === 'export' && { versionId: version.id }),
          }),
        ).resolves.toBe(purpose === 'revert' ? JobStatus.Success : JobStatus.Failed);
        expect(mocks.media.probe).toHaveBeenCalledExactlyOnceWith(asset.originalPath);
        expect(mocks.media.transcode).not.toHaveBeenCalled();
        if (purpose === 'revert') {
          expect(mocks.assetEdit.failVideoVersion).not.toHaveBeenCalled();
          expect(mocks.assetEdit.publishVideoVersion).toHaveBeenCalledExactlyOnceWith(
            version,
            expect.objectContaining({ files: [], masterPath: null }),
          );
        } else {
          expect(mocks.assetEdit.failVideoVersion).toHaveBeenCalledExactlyOnceWith(asset.id, version.id);
          expect(mocks.assetEdit.publishVideoVersion).not.toHaveBeenCalled();
        }
        expect(mocks.asset.upsertFile).not.toHaveBeenCalled();
        expect(mocks.storage.unlink).not.toHaveBeenCalled();
      },
    );

    it.each(
      [true, false, 'invalid-master'].flatMap((accepted) =>
        [false, true].flatMap((copy) =>
          [
            [TranscodeHardwareAcceleration.Disabled, 'libx264'],
            [TranscodeHardwareAcceleration.Nvenc, 'h264_nvenc'],
            [TranscodeHardwareAcceleration.Qsv, 'h264_qsv'],
            [TranscodeHardwareAcceleration.Vaapi, 'h264_vaapi'],
            [TranscodeHardwareAcceleration.Rkmpp, 'h264_rkmpp'],
          ].map(([accel, codec]) => ({ accepted, copy, accel: accel as TranscodeHardwareAcceleration, codec })),
        ),
      ),
    )(
      'publishes a proxy independently from the master ($accepted, copy=$copy, accel=$accel)',
      async ({ accepted, copy, accel, codec }) => {
        mocks.systemMetadata.get.mockResolvedValue({
          ffmpeg: { accel, accelDecode: true, targetVideoCodec: VideoCodec.H264, targetResolution: '480' },
        });
        sut.videoInterfaces = { dri: ['renderD128'], mali: true };
        const videoStream = {
          ...probeStub.videoStreamH264.videoStream,
          timeBaseRational: { num: 1, den: 600 },
          width: 300,
          height: 200,
          rotation: 0,
        };
        const asset = {
          ...AssetFactory.create({ type: AssetType.Video }),
          projectionType: null,
          make: null,
          model: null,
          videoStream,
          audioStream: null,
          format: probeStub.videoStreamH264.format,
          files: [],
        };
        const version = {
          id: newUuid(),
          assetId: asset.id,
          ownerId: asset.ownerId,
          sourcePath: asset.originalPath,
          sourceChecksum: asset.checksum,
          recipe: [{ action: AssetEditAction.Rotate, parameters: { angle: 90 } }],
          purpose: 'save' as const,
          status: 'pending' as const,
          masterPath: null,
          proxyPath: null,
          files: [],
          createdAt: new Date(),
        };
        const { assetJob } = mocks;
        assetJob.getForVideoConversion.mockResolvedValue(asset);
        mocks.assetEdit.getRequestedVideoVersion.mockResolvedValue(version as any);
        mocks.assetEdit.publishVideoVersion.mockResolvedValue({ published: accepted === true, releasedPaths: [] });
        mocks.assetEdit.failVideoVersion.mockResolvedValue(undefined);
        mocks.media.transcode.mockResolvedValue(undefined);
        mocks.media.probe.mockResolvedValue({
          videoStreams: [
            {
              ...videoStream,
              rotation: copy ? -90 : 0,
              width: accepted === 'invalid-master' ? 301 : copy ? 300 : 200,
              height: copy ? 200 : 300,
            },
          ],
          audioStreams: [],
          format: asset.format,
        });
        mocks.media.probe.mockResolvedValueOnce({
          videoStreams: [videoStream],
          audioStreams: [],
          // A remuxable container admits the packet-preserving rotation; another one is baked.
          format: { ...asset.format, duration: 30, formatName: copy ? 'mov,mp4,m4a,3gp,3g2,mj2' : 'matroska,webm' },
        });
        mocks.storage.unlink.mockResolvedValue(undefined);
        (sut as any).generateVideoThumbnails = () =>
          Promise.resolve({
            files: [],
            thumbhash: Buffer.from('hash'),
            fullsizeDimensions: { width: 300, height: 200 },
          });
        await expect(sut.handleAssetVideoEditGeneration({ id: asset.id })).resolves.toBe(
          accepted === 'invalid-master' ? JobStatus.Failed : accepted ? JobStatus.Success : JobStatus.Skipped,
        );
        if (accepted === 'invalid-master') {
          expect(mocks.assetEdit.publishVideoVersion).not.toHaveBeenCalled();
          expect(mocks.assetEdit.failVideoVersion).toHaveBeenCalledWith(asset.id, version.id);
          // a graphics card's refused encode gets one software try; a copied picture would only fail again
          const retried = !copy && accel !== TranscodeHardwareAcceleration.Disabled;
          expect(mocks.media.transcode).toHaveBeenCalledTimes(retried ? 2 : 1);
          if (retried) {
            expect(mocks.media.transcode.mock.calls[0][2].outputOptions).toContain(codec);
            expect(mocks.media.transcode.mock.calls[1][2].outputOptions).toContain('libx264');
          }
          // master, its lineage sidecar and the proxy path are all released
          expect(mocks.storage.unlink).toHaveBeenCalledTimes(3);
          return;
        }
        if (copy) {
          expect(mocks.media.transcode.mock.calls[0][2].outputOptions).toContain('copy');
          const proxyCommand = mocks.media.transcode.mock.calls[1][2];
          expect(proxyCommand.outputOptions).toContain(codec);
          expect(proxyCommand.outputOptions).not.toContain('copy');
          expect(proxyCommand.inputOptions).not.toContain('-noautorotate');
          expect(proxyCommand.inputOptions).not.toContain('-hwaccel');
        }
        const master = mocks.media.transcode.mock.calls[0][1];
        const proxy = mocks.media.transcode.mock.calls[1][1];
        expect(mocks.media.transcode.mock.calls[0][0]).toBe(asset.originalPath);
        expect(mocks.media.transcode.mock.calls[1][0]).toBe(master);
        expect(master).not.toBe(proxy);
        expect(mocks.assetEdit.publishVideoVersion).toHaveBeenCalledWith(
          version,
          expect.objectContaining({
            masterPath: master,
            duration: 30_000,
            width: 200,
            height: 300,
            files: [expect.objectContaining({ type: AssetFileType.EncodedVideo, path: proxy })],
          }),
        );
        expect(mocks.storage.unlink).toHaveBeenCalledTimes(accepted ? 0 : 3);
        expect(mocks.asset.upsertFile).not.toHaveBeenCalled();
      },
    );
  });

  describe('handleStudioHdrProxy (FL-97)', () => {
    const fingerprint = Buffer.from('fingerprint');
    const hdrAsset = (videoStream: any = probeStub.videoStreamHDR10.videoStream, files: any[] = []) => ({
      ...AssetFactory.create({ id: 'video-id', type: AssetType.Video, originalPath: '/original/path.mov' }),
      projectionType: null,
      make: null,
      model: null,
      checksum: Buffer.from('original-checksum'),
      files,
      videoStream,
      audioStream: null,
      format: probeStub.videoStreamHDR10.format,
    });
    const editedMaster = {
      id: 'e',
      type: AssetFileType.EncodedVideo,
      path: '/edited.mp4',
      isEdited: true,
      isProgressive: false,
      isTransparent: false,
    };
    const fileDelete = (...files: string[]) => ({ name: JobName.FileDelete, data: { files } });

    beforeEach(() => {
      mocks.asset.getStudioHdrSourceFingerprint.mockResolvedValue(fingerprint);
    });

    it('fails when the asset is missing', async () => {
      mocks.assetJob.getForVideoConversion.mockResolvedValue(void 0);
      mocks.assetJob.isGone.mockResolvedValue(false);
      await expect(sut.handleStudioHdrProxy({ id: 'video-id' })).resolves.toBe(JobStatus.Failed);
      expect(mocks.media.transcode).not.toHaveBeenCalled();
    });

    it('records SDR video as ineligible, so project reads stop queueing it', async () => {
      mocks.assetJob.getForVideoConversion.mockResolvedValue(hdrAsset(probeStub.videoStreamH264.videoStream) as any);
      await expect(sut.handleStudioHdrProxy({ id: 'video-id' })).resolves.toBe(JobStatus.Skipped);
      expect(mocks.media.transcode).not.toHaveBeenCalled();
      expect(mocks.asset.recordStudioHdrIntermediate).toHaveBeenCalledWith({
        assetId: 'video-id',
        ownerId: expect.any(String),
        sourceFingerprint: fingerprint,
        status: 'ineligible',
      });
    });

    it('records a video without a probed stream as ineligible instead of throwing', async () => {
      mocks.assetJob.getForVideoConversion.mockResolvedValue(hdrAsset(null) as any);
      await expect(sut.handleStudioHdrProxy({ id: 'video-id' })).resolves.toBe(JobStatus.Skipped);
      expect(mocks.asset.recordStudioHdrIntermediate).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'ineligible' }),
      );
    });

    it('never derives from the original once an edit is published over it', async () => {
      mocks.assetJob.getForVideoConversion.mockResolvedValue(hdrAsset(undefined, [editedMaster]) as any);
      await expect(sut.handleStudioHdrProxy({ id: 'video-id' })).resolves.toBe(JobStatus.Skipped);
      expect(mocks.media.transcode).not.toHaveBeenCalled();
      expect(mocks.asset.recordStudioHdrIntermediate).not.toHaveBeenCalled();
    });

    it('skips when the current intermediate is on disk, and makes a lost one again', async () => {
      mocks.assetJob.getForVideoConversion.mockResolvedValue(hdrAsset() as any);
      mocks.asset.getCurrentStudioHdrIntermediates.mockResolvedValue(new Map([['video-id', '/x-studio-hdr.mp4']]));
      mocks.storage.checkFileExists.mockResolvedValue(true);
      await expect(sut.handleStudioHdrProxy({ id: 'video-id' })).resolves.toBe(JobStatus.Skipped);
      expect(mocks.media.transcode).not.toHaveBeenCalled();

      mocks.storage.checkFileExists.mockResolvedValue(false);
      await expect(sut.handleStudioHdrProxy({ id: 'video-id' })).resolves.toBe(JobStatus.Success);
      expect(mocks.media.transcode).toHaveBeenCalledTimes(1);
    });

    const generation = expect.stringMatching(/video-id-studio-hdr-[0-9a-f-]{36}\.mp4$/);

    it('makes a 10-bit PQ AV1 intermediate under a new name and records it against the original it read', async () => {
      mocks.assetJob.getForVideoConversion.mockResolvedValue(hdrAsset() as any);
      await expect(sut.handleStudioHdrProxy({ id: 'video-id' })).resolves.toBe(JobStatus.Success);
      expect(mocks.media.transcode).toHaveBeenCalledWith(
        '/original/path.mov',
        generation,
        expect.objectContaining({
          outputOptions: expect.arrayContaining([
            '-c:v',
            'libsvtav1',
            '-pix_fmt',
            'yuv420p10le',
            '-color_trc',
            'smpte2084',
          ]),
          twoPass: false,
        }),
      );
      expect(mocks.asset.recordStudioHdrIntermediate).toHaveBeenCalledWith({
        assetId: 'video-id',
        ownerId: expect.any(String),
        sourceFingerprint: fingerprint,
        status: 'ready',
        path: generation,
      });
      expect(mocks.job.queue).not.toHaveBeenCalled();
      expect(mocks.storage.unlink).not.toHaveBeenCalled();
    });

    it("keeps to the admin's ffmpeg thread limit", async () => {
      mocks.assetJob.getForVideoConversion.mockResolvedValue(hdrAsset() as any);
      mocks.systemMetadata.get.mockResolvedValue({ ffmpeg: { threads: 2 } });
      await sut.handleStudioHdrProxy({ id: 'video-id' });
      const { outputOptions } = mocks.media.transcode.mock.calls[0][2];
      expect(outputOptions).toEqual(expect.arrayContaining(['-threads', '2']));
      expect(outputOptions.find((option: string) => option.startsWith('color-primaries='))).toMatch(/:lp=2$/);
    });

    it('discards what it made when the original was replaced or removed meanwhile', async () => {
      mocks.assetJob.getForVideoConversion.mockResolvedValue(hdrAsset() as any);
      mocks.asset.recordStudioHdrIntermediate.mockResolvedValue({ recorded: false });
      await expect(sut.handleStudioHdrProxy({ id: 'video-id' })).resolves.toBe(JobStatus.Skipped);
      expect(mocks.storage.unlink).toHaveBeenCalledWith(generation);
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it('never names the same file twice, so a queued FileDelete cannot reach a new generation', async () => {
      mocks.assetJob.getForVideoConversion.mockResolvedValue(hdrAsset() as any);
      await sut.handleStudioHdrProxy({ id: 'video-id' });
      await sut.handleStudioHdrProxy({ id: 'video-id' });
      const [first, second] = mocks.media.transcode.mock.calls.map(([, output]) => output);
      expect(first).not.toEqual(second);
    });

    it('releases an intermediate it replaced at another path (the owner changed)', async () => {
      mocks.assetJob.getForVideoConversion.mockResolvedValue(hdrAsset() as any);
      mocks.asset.recordStudioHdrIntermediate.mockResolvedValue({ recorded: true, replacedPath: '/old-owner/v.mp4' });
      await expect(sut.handleStudioHdrProxy({ id: 'video-id' })).resolves.toBe(JobStatus.Success);
      expect(mocks.job.queue).toHaveBeenCalledWith(fileDelete('/old-owner/v.mp4'));
    });

    it('records a failed transcode, so it is not retried on every read, and discards the partial file', async () => {
      mocks.assetJob.getForVideoConversion.mockResolvedValue(hdrAsset() as any);
      mocks.media.transcode.mockRejectedValue(new Error('boom'));
      mocks.asset.recordStudioHdrIntermediate.mockResolvedValue({ recorded: true, replacedPath: '/stale/v.mp4' });
      await expect(sut.handleStudioHdrProxy({ id: 'video-id' })).resolves.toBe(JobStatus.Failed);
      expect(mocks.asset.recordStudioHdrIntermediate).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'failed', sourceFingerprint: fingerprint }),
      );
      expect(mocks.storage.unlink).toHaveBeenCalledWith(generation);
      // a ready intermediate the refusal replaced goes through FileDelete
      expect(mocks.job.queue).toHaveBeenCalledWith(fileDelete('/stale/v.mp4'));
    });
  });

  describe('video conversion pipeline', () => {
    type VideoStreamWithBase = VideoStreamInfo & { timeBase: number };
    type MaybeAudio = AudioStreamInfo | null;
    type ContainerFmt = VideoFormat;
    type VideoConversionFixture = ReturnType<typeof AssetFactory.create> &
      Record<'projectionType' | 'make' | 'model', string | null> & {
        videoStream: VideoStreamWithBase;
        audioStream: MaybeAudio;
        format: ContainerFmt;
      };
    let asset!: VideoConversionFixture;

    const initVideoFixture = () => {
      const baseVideo = AssetFactory.create({
        id: 'video-id',
        type: AssetType.Video,
        originalPath: '/original/path.ext',
      });
      const { videoStream, format } = probeStub.videoStreamH264;
      const metadataFields = { projectionType: null, make: null, model: null };
      asset = Object.assign(baseVideo, metadataFields, { videoStream, audioStream: null, format });
      const { assetJob } = mocks;
      assetJob.getForVideoConversion.mockResolvedValue(asset);
      sut.videoInterfaces = Object.assign({ dri: ['renderD128'] }, { mali: true });
    };
    beforeEach(initVideoFixture);

    const runVideoCase = async (
      stub: object,
      ffmpeg?: Record<string, unknown>,
      interfaces?: { dri: string[]; mali: boolean },
    ) => {
      if (interfaces) {
        sut.videoInterfaces = interfaces;
      }
      mocks.assetJob.getForVideoConversion.mockResolvedValue({ ...asset, ...stub } as never);
      if (ffmpeg !== undefined) {
        mocks.systemMetadata.get.mockResolvedValue({ ffmpeg } as never);
      }
      return sut.handleVideoConversion({ id: 'video-id' });
    };

    const expectTranscodeCommand = (
      expected: Record<string, unknown>,
      sourcePath = '/original/path.ext',
      targetPath: unknown = expect.any(String),
    ) => {
      const merged = { inputOptions: expect.any(Array), twoPass: false, ...expected };
      expect(mocks.media.transcode).toHaveBeenCalledWith(sourcePath, targetPath, expect.objectContaining(merged));
    };

    it('never converts a partner copy with a live source: it takes the source video instead (FL-1487)', async () => {
      const sourceId = newUuid();
      mocks.partnerOrigin.getLiveSourceId.mockResolvedValue(sourceId);
      mocks.partnerOrigin.shareGeneratedFiles.mockResolvedValue(['/encoded/copy-own.mp4']);

      expect(await sut.handleVideoConversion({ id: 'video-id' })).toEqual(JobStatus.Skipped);

      expect(mocks.partnerOrigin.getLiveSourceId).toHaveBeenCalledWith('video-id');
      expect(mocks.partnerOrigin.shareGeneratedFiles).toHaveBeenCalledExactlyOnceWith(sourceId, [
        AssetFileType.EncodedVideo,
      ]);
      expect(mocks.job.queue).toHaveBeenCalledExactlyOnceWith({
        name: JobName.FileDelete,
        data: { files: ['/encoded/copy-own.mp4'] },
      });
      // nothing is recorded on the copy: it converts its own once its source is gone
      expect(mocks.asset.upsertJobStatus).not.toHaveBeenCalled();
      expect(mocks.media.transcode).not.toHaveBeenCalled();
    });

    it('encodes from the path the asset has when the job runs, not when it was queued (FL-1983)', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ ffmpeg: { transcode: TranscodePolicy.All } });
      // queued while the original sat in iCloud staging; the storage template moved it before the job ran
      const queued = { name: JobName.AssetEncodeVideo, data: { id: 'video-id' } } as const;
      const moved = '/data/library/admin/2017/Other/09/IMG_3208.mov';
      mocks.assetJob.getForVideoConversion.mockResolvedValue({ ...asset, originalPath: moved });

      expect(await sut.handleVideoConversion(queued.data)).toEqual(JobStatus.Success);

      expect(mocks.media.transcode).toHaveBeenCalledWith(moved, expect.any(String), expect.anything());
      expect(mocks.media.transcode).not.toHaveBeenCalledWith(
        expect.stringContaining('.icloud-recovery'),
        expect.anything(),
        expect.anything(),
      );
    });

    it('hands a freshly converted video to the partner copies made before it (FL-1487)', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ ffmpeg: { transcode: TranscodePolicy.All } });

      expect(await sut.handleVideoConversion({ id: 'video-id' })).toEqual(JobStatus.Success);

      expect(mocks.media.transcode).toHaveBeenCalled();
      expect(mocks.partnerOrigin.shareGeneratedFiles).toHaveBeenCalledExactlyOnceWith('video-id', [
        AssetFileType.EncodedVideo,
      ]);
    });

    describe('Log video (FL-1285)', () => {
      const lut = '/tmp/frameleaf-color-luts/frameleaf-log-v1-s-log3-s-gamut3-cine-tv-33.cube';
      const sonyLog = () => {
        mocks.media.readContainerLogSignals.mockResolvedValue({
          sampleEntryLogTag: null,
          sonyCaptureGamma: 's-log3-cine',
          sonyCaptureGamut: 'S-Gamut3.Cine-SLog3',
        });
      };
      const filtersOf = (call: number) => {
        const options = (mocks.media.transcode.mock.calls[call][2] as { outputOptions: string[] }).outputOptions;
        return options[options.indexOf('-vf') + 1];
      };

      it('re-encodes a Log clip whose codec could otherwise be played as it is', async () => {
        sonyLog();
        await expect(sut.handleVideoConversion({ id: 'video-id' })).resolves.toBe(JobStatus.Success);

        expect(mocks.media.readContainerLogSignals).toHaveBeenCalledWith('/original/path.ext');
        expect(mocks.media.transcode).toHaveBeenCalledTimes(1);
        expect(mocks.media.transcode).toHaveBeenCalledWith(
          '/original/path.ext',
          expect.any(String),
          expect.objectContaining({ outputOptions: expect.arrayContaining(['-c:v', 'libx264']) }),
        );
        expect(filtersOf(0)).toBe(
          `scale=in_color_matrix=bt709:in_range=tv,format=gbrp16le,lut3d=file=${lut}:interp=tetrahedral,` +
            'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,' +
            'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv',
        );
      });

      it('uses the range ffprobe reports when the stored stream does not carry it', async () => {
        sonyLog();
        mocks.media.probe.mockResolvedValue({
          ...probeStub.videoStreamH264,
          format: probeStub.videoStreamH264.format,
          videoStreams: [{ ...probeStub.videoStreamH264.videoStream!, colorRange: 'pc' }],
          audioStreams: [],
        });
        await sut.handleVideoConversion({ id: 'video-id' });

        expect(mocks.media.ensureColorLut).toHaveBeenCalledWith(
          'frameleaf-log-v1-s-log3-s-gamut3-cine-pc-33.cube',
          expect.any(Function),
        );
        expect(filtersOf(0)).toContain('in_color_matrix=bt709:in_range=pc,');
      });

      it('decodes a Log clip in software and keeps hardware encoding', async () => {
        sonyLog();
        mocks.systemMetadata.get.mockResolvedValue({
          ffmpeg: { accel: TranscodeHardwareAcceleration.Nvenc, accelDecode: true },
        });
        await sut.handleVideoConversion({ id: 'video-id' });

        const command = mocks.media.transcode.mock.calls[0][2] as { inputOptions: string[]; outputOptions: string[] };
        expect(command.inputOptions).not.toContain('-hwaccel');
        expect(command.inputOptions).toEqual(['-init_hw_device', 'cuda=cuda:0', '-filter_hw_device', 'cuda']);
        expect(command.outputOptions).toEqual(expect.arrayContaining(['-c:v', 'h264_nvenc']));
        expect(filtersOf(0)).toContain(`lut3d=file=${lut}`);
        expect(filtersOf(0)).toContain('format=nv12,setparams=');
        expect(filtersOf(0).endsWith(',hwupload_cuda')).toBe(true);
      });

      it('respects playback copies being switched off', async () => {
        sonyLog();
        mocks.systemMetadata.get.mockResolvedValue({ ffmpeg: { transcode: TranscodePolicy.Disabled } });
        await expect(sut.handleVideoConversion({ id: 'video-id' })).resolves.toBe(JobStatus.Skipped);
        expect(mocks.media.transcode).not.toHaveBeenCalled();
        // nothing will be encoded, so the file is not read for Log
        expect(mocks.media.readContainerLogSignals).not.toHaveBeenCalled();
        expect(mocks.metadata.readLogVideoTags).not.toHaveBeenCalled();
      });

      it('passes an ordinary clip through as before', async () => {
        await expect(sut.handleVideoConversion({ id: 'video-id' })).resolves.toBe(JobStatus.Skipped);
        expect(mocks.media.readContainerLogSignals).toHaveBeenCalled();
        expect(mocks.media.transcode).not.toHaveBeenCalled();
        expect(mocks.media.ensureColorLut).not.toHaveBeenCalled();
      });

      it('keeps an HDR clip on tone mapping without checking it for Log', async () => {
        mocks.assetJob.getForVideoConversion.mockResolvedValue({ ...asset, ...probeStub.videoStreamHDR });
        await sut.handleVideoConversion({ id: 'video-id' });

        expect(mocks.media.readContainerLogSignals).not.toHaveBeenCalled();
        expect(filtersOf(0)).toContain('tonemapx=');
        expect(filtersOf(0)).not.toContain('lut3d');
      });

      describe('DJI SRT sidecar', () => {
        const srt = (colorMode: string) =>
          Buffer.from(`1\n00:00:00,000 --> 00:00:00,033\n[iso : 100] [color_md : ${colorMode}] [focal_len : 24.00]\n`);
        const sidecar = (colorMode: string | null) => {
          mocks.storage.readFile.mockImplementation((path: string) =>
            colorMode !== null && path === '/original/path.srt'
              ? Promise.resolve(srt(colorMode))
              : Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })),
          );
        };

        it('converts D-Log named in the SRT beside the original', async () => {
          sidecar('d_log');
          await expect(sut.handleVideoConversion({ id: 'video-id' })).resolves.toBe(JobStatus.Success);

          expect(mocks.storage.readFile).toHaveBeenCalledWith('/original/path.SRT', expect.anything());
          expect(mocks.storage.readFile).toHaveBeenCalledWith('/original/path.srt', expect.anything());
          expect(mocks.media.ensureColorLut).toHaveBeenCalledWith(
            'frameleaf-log-v1-d-log-d-gamut-tv-33.cube',
            expect.any(Function),
          );
          expect(filtersOf(0)).toContain(
            'lut3d=file=/tmp/frameleaf-color-luts/frameleaf-log-v1-d-log-d-gamut-tv-33.cube',
          );
        });

        it("converts D-Log M named in the SRT with DJI's own LUT", async () => {
          sidecar('dlog_m');
          await expect(sut.handleVideoConversion({ id: 'video-id' })).resolves.toBe(JobStatus.Success);

          expect(mocks.media.ensureColorLut).toHaveBeenCalledWith(
            'frameleaf-vendored-dji-d-log-m-b18162854ab4.cube',
            expect.any(Function),
          );
          expect(filtersOf(0)).toContain(
            'lut3d=file=/tmp/frameleaf-color-luts/frameleaf-vendored-dji-d-log-m-b18162854ab4.cube',
          );
          // the cached copy is DJI's LUT with plain line endings
          const build = mocks.media.ensureColorLut.mock.calls[0][1] as () => string;
          expect(build()).toMatch(/^LUT_3D_SIZE\s+33$/m);
          expect(build()).not.toContain('\r');
        });

        it.each([['default'], [null]])('passes through with SRT colour mode %s', async (colorMode) => {
          sidecar(colorMode);
          await expect(sut.handleVideoConversion({ id: 'video-id' })).resolves.toBe(JobStatus.Skipped);
          expect(mocks.media.transcode).not.toHaveBeenCalled();
          expect(mocks.media.ensureColorLut).not.toHaveBeenCalled();
        });
      });

      it('carries on without conversion when the Log check fails', async () => {
        mocks.media.readContainerLogSignals.mockRejectedValue(new Error('EIO'));
        mocks.systemMetadata.get.mockResolvedValue({ ffmpeg: { transcode: TranscodePolicy.All } });
        await expect(sut.handleVideoConversion({ id: 'video-id' })).resolves.toBe(JobStatus.Success);
        expect(filtersOf(0)).not.toContain('lut3d');
      });
    });

    it('returns Failed without transcoding when asset is missing and not gone', async () => {
      const { assetJob, media } = mocks;
      assetJob.getForVideoConversion.mockResolvedValue(undefined);
      assetJob.isGone.mockResolvedValue(false);

      await expect(sut.handleVideoConversion({ id: 'video-id' })).resolves.toBe(JobStatus.Failed);
      expect(media.transcode).not.toHaveBeenCalled();
    });

    it('skips transcoding for a video deleted since the job was queued', async () => {
      mocks.assetJob.getForVideoConversion.mockResolvedValue(void 0);
      mocks.assetJob.isGone.mockResolvedValue(true);
      await expect(sut.handleVideoConversion({ id: 'video-id' })).resolves.toBe(JobStatus.Skipped);
      expect(mocks.media.transcode).not.toHaveBeenCalled();
    });

    it('selects the highest bitrate video stream and collects followups inside queue execution', async () => {
      const { logger, assetJob, mediaOperation, job, systemMetadata, storage } = mocks;
      logger.isLevelEnabled.mockReturnValue(false);
      assetJob.getForVideoConversion.mockResolvedValue({ ...asset, ...probeStub.multipleVideoStreams });
      mediaOperation.getLatestBySubject.mockResolvedValue([]);

      const execCtx = {
        claim: { id: 'job', token: 'attempt', name: JobName.AssetEncodeVideo, data: {} },
        signal: new AbortController().signal,
        adoptions: [],
        followups: [],
        buffering: false,
      } as unknown as QueueExecution;
      await queueExecution.run(execCtx, () => sut.handleVideoConversion({ id: 'video-id' }));

      expect(job.collectFollowups).toHaveBeenCalledExactlyOnceWith(expect.any(Function));
      expect(systemMetadata.get).toHaveBeenCalled();
      expect(storage.mkdirSync).toHaveBeenCalled();
      expectTranscodeCommand({
        inputOptions: expect.any(Array),
        outputOptions: expect.arrayContaining(['-map', '0:1', '-map', '0:3']),
        twoPass: false,
      });
    });

    it('selects the highest bitrate audio stream when multiple audio tracks exist', async () => {
      const { logger, systemMetadata, storage } = mocks;
      logger.isLevelEnabled.mockReturnValue(false);
      await runVideoCase(probeStub.multipleAudioStreams);

      expect(systemMetadata.get).toHaveBeenCalled();
      expect(storage.mkdirSync).toHaveBeenCalled();
      expectTranscodeCommand({ outputOptions: expect.arrayContaining(splitFlags('-map 0:0 -map 0:2')) });
    });

    it.each([
      { label: 'skips videos lacking a video stream', stub: probeStub.noVideoStreams },
      { label: 'skips videos missing stream height metadata', stub: probeStub.noHeight },
    ])('$label', async ({ stub }) => {
      await runVideoCase(stub);
      expectNoTranscode();
    });

    it('throws when configured with an unknown transcode policy', async () => {
      await expect(
        runVideoCase(probeStub.noAudioStreams, { transcode: 'foo' as unknown as TranscodePolicy }),
      ).rejects.toThrow();
      expectNoTranscode();
    });

    it('returns Failed without retrying when software transcoding rejects', async () => {
      const { media } = mocks;
      media.transcode.mockRejectedValue(new Error('Error transcoding video'));
      const status = await runVideoCase(probeStub.multipleVideoStreams, {
        transcode: TranscodePolicy.All,
        accel: TranscodeHardwareAcceleration.Disabled,
      });
      expect(status).toBe(JobStatus.Failed);
      expect(media.transcode).toHaveBeenCalledTimes(1);
    });

    it('tries again from the new path, uncounted, when a template move took the file mid-encode (FL-1985)', async () => {
      const video = { ...asset, ...probeStub.multipleVideoStreams };
      mocks.assetJob.getForVideoConversion
        .mockResolvedValueOnce(video)
        .mockResolvedValue({ ...video, originalPath: '/library/2026/path.ext' });
      mocks.systemMetadata.get.mockResolvedValue({
        ffmpeg: { transcode: TranscodePolicy.All, accel: TranscodeHardwareAcceleration.Disabled },
      });
      mocks.media.transcode.mockRejectedValue(new Error('Error opening input file /original/path.ext'));

      // the reason processing failures never count (`recordProcessingFailure`)
      await expect(sut.handleVideoConversion({ id: 'video-id' })).rejects.toThrow(
        'Video source changed before publication',
      );
    });

    it('skips cinema RAW it cannot encode: no playback copy, and no failure to retry (FL-1357)', async () => {
      mocks.assetJob.getForVideoConversion.mockResolvedValue({
        ...asset,
        ...probeStub.multipleVideoStreams,
        originalPath: '/original/A001_C001.braw',
      });
      mocks.systemMetadata.get.mockResolvedValue({
        ffmpeg: { transcode: TranscodePolicy.All, accel: TranscodeHardwareAcceleration.Disabled },
      });
      mocks.media.transcode.mockRejectedValue(new Error('Decoder (codec none) not found'));

      await expect(sut.handleVideoConversion({ id: 'video-id' })).resolves.toBe(JobStatus.Skipped);
      expect(mocks.media.transcode).toHaveBeenCalledTimes(1);

      // a full drive is not a missing decoder: that one fails, so it is tried again when there is room
      mocks.media.transcode.mockRejectedValue(new Error('av_interleaved_write_frame(): No space left on device'));
      await expect(sut.handleVideoConversion({ id: 'video-id' })).rejects.toThrow('No space left on device');
    });

    it('skips a file with sound only: there is no picture to copy (FL-1357)', async () => {
      mocks.assetJob.getForVideoConversion.mockResolvedValue({
        ...asset,
        ...probeStub.multipleVideoStreams,
        videoStream: null as never,
      });

      await expect(sut.handleVideoConversion({ id: 'video-id' })).resolves.toBe(JobStatus.Skipped);
      expect(mocks.assetJob.setNoPicture).toHaveBeenCalledWith(asset.id, asset.checksum);
      expect(mocks.media.transcode).not.toHaveBeenCalled();
    });

    it('plays the HDR10 base layer of Dolby Vision profile 7 (FL-1357)', async () => {
      const stub = probeStub.videoStreamHDR;
      mocks.assetJob.getForVideoConversion.mockResolvedValue({
        ...asset,
        ...stub,
        videoStream: { ...stub.videoStream!, dvProfile: 7, dvBlSignalCompatibilityId: 6 },
      });
      mocks.systemMetadata.get.mockResolvedValue({ ffmpeg: { transcode: TranscodePolicy.All } });

      await expect(sut.handleVideoConversion({ id: 'video-id' })).resolves.toBe(JobStatus.Success);
      expect(mocks.media.hasLibplacebo).not.toHaveBeenCalled();
    });

    it('reshapes Dolby Vision profile 5 with libplacebo where it runs, and leaves it alone where it does not (FL-1357)', async () => {
      const stub = probeStub.videoStreamHDR;
      mocks.assetJob.getForVideoConversion.mockResolvedValue({
        ...asset,
        ...stub,
        videoStream: { ...stub.videoStream!, dvProfile: 5, dvBlSignalCompatibilityId: 0 },
      });
      mocks.systemMetadata.get.mockResolvedValue({ ffmpeg: { transcode: TranscodePolicy.All } });

      await expect(sut.handleVideoConversion({ id: 'video-id' })).resolves.toBe(JobStatus.Skipped);
      expect(mocks.media.transcode).not.toHaveBeenCalled();

      mocks.media.hasLibplacebo.mockResolvedValue(true);
      await expect(sut.handleVideoConversion({ id: 'video-id' })).resolves.toBe(JobStatus.Success);
      expect(mocks.media.transcode).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(String),
        expect.objectContaining({
          outputOptions: expect.arrayContaining([expect.stringContaining('libplacebo=apply_dolbyvision=true')]),
        }),
      );
    });

    it('records when the graphics card stopped helping, and clears it once a copy is made on it again (FL-537)', async () => {
      const config = {
        ffmpeg: { transcode: TranscodePolicy.All, accel: TranscodeHardwareAcceleration.Nvenc, accelDecode: false },
      };
      const metadata: Record<string, unknown> = {};
      mocks.systemMetadata.get.mockImplementation((key) =>
        Promise.resolve((key === SystemMetadataKey.VideoCardState ? metadata[key] : config) as never),
      );
      mocks.systemMetadata.set.mockImplementation((key, value) => {
        metadata[key] = value;
        return Promise.resolve();
      });
      mocks.assetJob.getForVideoConversion.mockResolvedValue({ ...asset, ...probeStub.multipleVideoStreams });
      mocks.media.transcode.mockRejectedValueOnce(new Error('nvenc failed')).mockResolvedValueOnce(void 0);

      await sut.handleVideoConversion({ id: 'video-id' });
      expect(mocks.media.transcode).toHaveBeenCalledTimes(2);
      expect(metadata[SystemMetadataKey.VideoCardState]).toEqual(
        expect.objectContaining({ failedAt: expect.any(String), accel: TranscodeHardwareAcceleration.Nvenc }),
      );

      mocks.media.transcode.mockResolvedValue(void 0);
      await sut.handleVideoConversion({ id: 'video-id' });
      expect(metadata[SystemMetadataKey.VideoCardState]).toEqual(expect.objectContaining({ failedAt: null }));
    });

    it('converts a kind of video the playback self-test found wrong on the processor (FL-977)', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        ffmpeg: {
          transcode: TranscodePolicy.All,
          accel: TranscodeHardwareAcceleration.Nvenc,
          accelDecode: true,
          softwareFallback: ['hdr10-pq'],
        },
      });
      mocks.assetJob.getForVideoConversion.mockResolvedValue({ ...asset, ...probeStub.videoStreamHDR });

      await sut.handleVideoConversion({ id: 'video-id' });

      const command = mocks.media.transcode.mock.calls[0][2];
      expect(command.outputOptions).toEqual(expect.arrayContaining(['-c:v', 'libx264']));
      expect(command.outputOptions).not.toContain('h264_nvenc');
      expect(command.inputOptions.join(' ')).not.toContain('cuda');
      // a copy made on the processor on purpose is not the card failing
      expect(mocks.systemMetadata.set).not.toHaveBeenCalledWith(SystemMetadataKey.VideoCardState, expect.anything());
    });

    it('keeps the graphics card for the kinds of video the playback self-test passed (FL-977)', async () => {
      mocks.systemMetadata.get.mockResolvedValue({
        ffmpeg: {
          transcode: TranscodePolicy.All,
          accel: TranscodeHardwareAcceleration.Nvenc,
          accelDecode: true,
          softwareFallback: ['hdr10-pq'],
        },
      });
      mocks.assetJob.getForVideoConversion.mockResolvedValue({ ...asset, ...probeStub.multipleVideoStreams });

      await sut.handleVideoConversion({ id: 'video-id' });

      const command = mocks.media.transcode.mock.calls[0][2];
      expect(command.outputOptions).toEqual(expect.arrayContaining(['-c:v', 'h264_nvenc']));
    });

    it.each([
      {
        label: 'transcodes unconditionally when policy is All',
        stub: probeStub.multipleVideoStreams,
        ffmpeg: { transcode: TranscodePolicy.All },
      },
      {
        label: 'transcodes 2160p sources exceeding target resolution under Optimal policy',
        stub: probeStub.videoStream2160p,
        ffmpeg: { transcode: TranscodePolicy.Optimal },
      },
      {
        label: 'transcodes under Bitrate policy when source bitrate exceeds ceiling',
        stub: probeStub.videoStream40Mbps,
        ffmpeg: { transcode: TranscodePolicy.Bitrate, maxBitrate: '30M' },
      },
    ])('$label', async ({ stub, ffmpeg }) => {
      await runVideoCase(stub, ffmpeg);
      expectTranscodeCommand({
        inputOptions: expect.any(Array),
        outputOptions: expect.any(Array),
        twoPass: false,
      });
    });

    it.each([
      {
        label: 'skips transcoding under Bitrate policy when stream bitrate is below ceiling',
        stub: probeStub.videoStream40Mbps,
        ffmpeg: { transcode: TranscodePolicy.Bitrate, maxBitrate: '50M' },
      },
      {
        label: 'skips transcoding under Bitrate policy when maxBitrate is non-numeric',
        stub: probeStub.videoStream40Mbps,
        ffmpeg: { transcode: TranscodePolicy.Bitrate, maxBitrate: 'foo' },
      },
      {
        label: 'skips transcoding under Bitrate policy when maxBitrate is zero',
        stub: probeStub.videoStream40Mbps,
        ffmpeg: { transcode: TranscodePolicy.Bitrate, maxBitrate: '0' },
      },
      {
        label: 'skips transcoding when policy is Disabled',
        stub: probeStub.videoStream2160p,
        ffmpeg: { transcode: TranscodePolicy.Disabled },
      },
    ])('$label', async ({ stub, ffmpeg }) => {
      await runVideoCase(stub, ffmpeg);
      expectNoTranscode();
    });

    it('omits scale filter when targetResolution is original on even-sized video', async () => {
      await runVideoCase(probeStub.videoStream2160p, {
        transcode: TranscodePolicy.All,
        targetResolution: 'original',
      });
      expectTranscodeCommand({
        inputOptions: expect.any(Array),
        outputOptions: expect.not.arrayContaining([expect.stringContaining('scale')]),
        twoPass: false,
      });
    });

    it.each([
      {
        label: 'scales landscape 2160p down to -2:1080',
        stub: probeStub.videoStream2160p,
        ffmpeg: { transcode: TranscodePolicy.Optimal },
        pattern: /scale(_.+)?=-2:1080/,
      },
      {
        label: 'scales portrait 2160p down to 1080:-2',
        stub: probeStub.videoStreamVertical2160p,
        ffmpeg: { transcode: TranscodePolicy.Optimal },
        pattern: /scale(_.+)?=1080:-2/,
      },
      {
        label: 'forces scaling when height is odd even for original resolution',
        stub: probeStub.videoStreamOddHeight,
        ffmpeg: { transcode: TranscodePolicy.All, targetResolution: 'original' },
        pattern: /scale(_.+)?=-2:354/,
      },
      {
        label: 'forces scaling when width is odd even for original resolution',
        stub: probeStub.videoStreamOddWidth,
        ffmpeg: { transcode: TranscodePolicy.All, targetResolution: 'original' },
        pattern: /scale(_.+)?=354:-2/,
      },
    ])('$label', async ({ stub, ffmpeg, pattern }) => {
      await runVideoCase(stub, ffmpeg);
      expectTranscodeCommand({
        inputOptions: expect.any(Array),
        outputOptions: expect.arrayContaining([expect.stringMatching(pattern)]),
        twoPass: false,
      });
    });

    it.each([
      {
        label: 'copies video stream while transcoding unaccepted audio',
        stub: probeStub.matroskaContainer,
        ffmpeg: { targetVideoCodec: VideoCodec.Hevc, acceptedAudioCodecs: [AudioCodec.Aac] },
        expectedArgs: ['-c:v', 'copy', '-c:a', 'aac'],
      },
      {
        label: 'adds hvc1 tag when copying HEVC stream for HEVC target',
        stub: probeStub.matroskaContainer,
        ffmpeg: {
          targetVideoCodec: VideoCodec.Hevc,
          acceptedVideoCodecs: [VideoCodec.H264, VideoCodec.Hevc],
          acceptedAudioCodecs: [AudioCodec.Aac],
        },
        expectedArgs: ['-c:v', 'copy', '-tag:v', 'hvc1'],
      },
      {
        label: 'adds hvc1 tag when encoding HEVC with NVENC',
        stub: probeStub.videoStreamHDR10,
        ffmpeg: { targetVideoCodec: VideoCodec.Hevc, accel: TranscodeHardwareAcceleration.Nvenc },
        expectedArgs: ['-c:v', 'hevc_nvenc', '-tag:v', 'hvc1'],
      },
      {
        label: 'copies accepted AAC audio while re-encoding video',
        stub: probeStub.audioStreamAac,
        ffmpeg: { transcode: TranscodePolicy.Optimal },
        expectedArgs: ['-c:v', 'libx264', '-c:a', 'copy'],
      },
      {
        label: 'remuxes AVI container by copying both video and audio streams',
        stub: probeStub.videoStreamAvi,
        ffmpeg: undefined,
        expectedArgs: ['-c:v', 'copy', '-c:a', 'copy'],
      },
    ])('$label', async ({ stub, ffmpeg, expectedArgs }) => {
      await runVideoCase(stub, ffmpeg);
      expectTranscodeCommand({
        inputOptions: expect.any(Array),
        outputOptions: expect.arrayContaining(expectedArgs),
        twoPass: false,
      });
    });

    it('omits hvc1 tag when copying an H.264 stream even if target codec is HEVC', async () => {
      await runVideoCase(probeStub.videoStreamH264, {
        targetVideoCodec: VideoCodec.Hevc,
        acceptedVideoCodecs: [VideoCodec.H264, VideoCodec.Hevc],
        acceptedAudioCodecs: [AudioCodec.Aac],
      });
      expectTranscodeCommand({
        inputOptions: expect.any(Array),
        outputOptions: expect.not.arrayContaining(['-tag:v', 'hvc1']),
        twoPass: false,
      });
    });

    it('throws when transcode policy value is unrecognized', async () => {
      await expect(
        runVideoCase(probeStub.videoStream2160p, { transcode: 'invalid' as unknown as TranscodePolicy }),
      ).rejects.toThrow();
      expect(mocks.media.transcode).not.toHaveBeenCalled();
    });

    describe('360° video (FL-968)', () => {
      const lensTracks = {
        ...videoInfoStub.videoStreamH264,
        videoStreams: [
          { ...videoInfoStub.videoStreamH264.videoStreams[0], index: 0, width: 3840, height: 3840 },
          { ...videoInfoStub.videoStreamH264.videoStreams[0], index: 1, width: 3840, height: 3840 },
        ],
      };
      const goProTracks = {
        ...videoInfoStub.videoStreamH264,
        videoStreams: [
          { ...videoInfoStub.videoStreamH264.videoStreams[0], index: 0, width: 4096, height: 1344 },
          { ...videoInfoStub.videoStreamH264.videoStreams[0], index: 5, width: 4096, height: 1344 },
        ],
      };
      const lastCommand = () => mocks.media.transcode.mock.calls.at(-1)![2];
      const option = (command: { outputOptions: string[] }, name: string) =>
        command.outputOptions[command.outputOptions.indexOf(name) + 1];

      it('stitches a dual-fisheye original into a 3840×1920 equirectangular copy even when transcoding is disabled', async () => {
        mocks.assetJob.getForVideoConversion.mockResolvedValue({
          ...asset,
          projectionType: 'DUAL_FISHEYE',
          make: 'DJI',
          model: 'Osmo360',
        });
        mocks.media.probe.mockResolvedValue(lensTracks);
        mocks.systemMetadata.get.mockResolvedValue({
          ffmpeg: {
            transcode: TranscodePolicy.Disabled,
            accel: TranscodeHardwareAcceleration.Nvenc,
            accelDecode: true,
          },
        });

        await expect(sut.handleVideoConversion({ id: 'video-id' })).resolves.toBe(JobStatus.Success);

        expect(mocks.media.probe).toHaveBeenCalledWith('/original/path.ext');
        expect(mocks.media.transcode).toHaveBeenCalledTimes(1);
        const command = lastCommand();
        expect(mocks.media.transcode).toHaveBeenCalledWith('/original/path.ext', expect.any(String), command);
        expect(option(command, '-c:v')).toBe('libx264');
        expect(option(command, '-map')).toBe('[stitched]');
        expect(command.outputOptions).not.toContain('-vf');
        expect(option(command, '-filter_complex')).toBe(
          '[0:0][0:1]hstack=inputs=2,v360=input=dfisheye:output=equirect:ih_fov=190:iv_fov=190:w=3840:h=1920:interp=cubic[stitched]',
        );
      });

      it('converts a Log dual-fisheye original to Rec.709 after stitching it (FL-1285)', async () => {
        mocks.assetJob.getForVideoConversion.mockResolvedValue({
          ...asset,
          projectionType: 'DUAL_FISHEYE',
          make: 'DJI',
          model: 'Osmo360',
        });
        mocks.media.probe.mockResolvedValue(lensTracks);
        mocks.storage.readFile.mockImplementation((path: string) =>
          path === '/original/path.SRT'
            ? Promise.resolve(Buffer.from('1\n00:00:00,000 --> 00:00:00,033\n[iso : 100] [color_md : d_log]\n'))
            : Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })),
        );

        await expect(sut.handleVideoConversion({ id: 'video-id' })).resolves.toBe(JobStatus.Success);

        const command = lastCommand();
        expect(option(command, '-map')).toBe('[stitched]');
        expect(option(command, '-filter_complex')).toBe(
          '[0:0][0:1]hstack=inputs=2,v360=input=dfisheye:output=equirect:ih_fov=190:iv_fov=190:w=3840:h=1920:interp=cubic,' +
            'scale=in_color_matrix=bt709:in_range=tv,format=gbrp16le,' +
            'lut3d=file=/tmp/frameleaf-color-luts/frameleaf-log-v1-d-log-d-gamut-tv-33.cube:interp=tetrahedral,' +
            'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,' +
            'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv[stitched]',
        );
      });

      it('stitches a GoPro MAX original from its cubemap tracks', async () => {
        mocks.assetJob.getForVideoConversion.mockResolvedValue({ ...asset, projectionType: 'EQUIANGULAR_CUBEMAP' });
        mocks.media.probe.mockResolvedValue(goProTracks);

        await sut.handleVideoConversion({ id: 'video-id' });

        const graph = option(lastCommand(), '-filter_complex');
        expect(graph).toContain('[0:0]split=3');
        expect(graph).toContain('[0:5]split=3');
        expect(graph).toMatch(/vstack=inputs=2,v360=input=eac:output=equirect:w=3840:h=1920:interp=cubic\[stitched\]$/);
      });

      it('keeps the full stitched size when the target resolution is Original', async () => {
        mocks.assetJob.getForVideoConversion.mockResolvedValue({ ...asset, projectionType: 'EQUIANGULAR_CUBEMAP' });
        mocks.media.probe.mockResolvedValue(goProTracks);
        mocks.systemMetadata.get.mockResolvedValue({ ffmpeg: { targetResolution: 'original' } });

        await sut.handleVideoConversion({ id: 'video-id' });

        expect(option(lastCommand(), '-filter_complex')).toContain('w=5376:h=2688');
      });

      it('encodes an original whose tracks no longer fit its layout as ordinary video', async () => {
        mocks.assetJob.getForVideoConversion.mockResolvedValue({ ...asset, projectionType: 'DUAL_FISHEYE' });
        mocks.media.probe.mockResolvedValue(videoInfoStub.videoStreamH264);
        mocks.systemMetadata.get.mockResolvedValue({ ffmpeg: { transcode: TranscodePolicy.All } });

        await sut.handleVideoConversion({ id: 'video-id' });

        const command = lastCommand();
        expect(command.outputOptions).not.toContain('-filter_complex');
        expect(option(command, '-map')).toBe(`0:${asset.videoStream.index}`);
      });

      it('does not probe or stitch an ordinary video', async () => {
        mocks.systemMetadata.get.mockResolvedValue({ ffmpeg: { transcode: TranscodePolicy.All } });

        await sut.handleVideoConversion({ id: 'video-id' });

        expect(mocks.media.probe).not.toHaveBeenCalled();
        expect(lastCommand().outputOptions).not.toContain('-filter_complex');
      });
    });

    it.each([
      {
        label: 'skips remuxing non-accepted containers when transcoding is disabled',
        stub: probeStub.matroskaContainer,
        ffmpeg: { transcode: TranscodePolicy.Disabled },
      },
      {
        label: 'skips transcoding when targetVideoCodec is invalid',
        stub: probeStub.videoStream2160p,
        ffmpeg: { targetVideoCodec: 'invalid' as unknown as VideoCodec },
      },
    ])('$label', async ({ stub, ffmpeg }) => {
      await runVideoCase(stub, ffmpeg);
      expectNoTranscode();
    });

    it('queues deletion of stale encoded video when policy becomes Disabled', async () => {
      const staleEncoded = { type: AssetFileType.EncodedVideo, path: '/encoded/video/path.mp4' };
      const encodedItem = AssetFactory.from({ type: AssetType.Video }).file(staleEncoded).build();
      const { systemMetadata, assetJob } = mocks;
      systemMetadata.get.mockResolvedValue({ ffmpeg: { transcode: TranscodePolicy.Disabled } });
      assetJob.getForVideoConversion.mockResolvedValue({
        ...encodedItem,
        ...probeStub.videoStream2160p,
        projectionType: null,
        make: null,
        model: null,
      });

      await sut.handleVideoConversion({ id: encodedItem.id });

      expectNoTranscode();
      expectFileDelete(['/encoded/video/path.mp4']);
    });

    it.each([
      {
        label: 'applies maxrate and 2x bufsize when maxBitrate includes k unit',
        stub: probeStub.matroskaContainer,
        ffmpeg: { maxBitrate: '4500k' },
        expectedArgs: ['-c:v', 'libx264', '-maxrate', '4500k', '-bufsize', '9000k'],
        twoPass: false,
      },
      {
        label: 'treats unitless maxBitrate as kbps',
        stub: probeStub.matroskaContainer,
        ffmpeg: { maxBitrate: '4500' },
        expectedArgs: ['-c:v', 'libx264', '-maxrate', '4500k', '-bufsize', '9000k'],
        twoPass: false,
      },
      {
        label: 'enables two-pass H.264 bitrate control when maxBitrate > 0',
        stub: probeStub.matroskaContainer,
        ffmpeg: { twoPass: true, maxBitrate: '4500k' },
        expectedArgs: ['-c:v', 'libx264', '-b:v', '3104k', '-minrate', '1552k', '-maxrate', '4500k'],
        twoPass: true,
      },
      {
        label: 'falls back to single-pass H.264 when twoPass is set without maxBitrate',
        stub: probeStub.matroskaContainer,
        ffmpeg: { twoPass: true },
        expectedArgs: ['-c:v', 'libx264', '-c:a', 'copy'],
        twoPass: false,
      },
      {
        label: 'enables two-pass bitrate encoding for VP9 with maxBitrate',
        stub: probeStub.matroskaContainer,
        ffmpeg: { maxBitrate: '4500k', twoPass: true, targetVideoCodec: VideoCodec.Vp9 },
        expectedArgs: ['-b:v', '3104k', '-minrate', '1552k', '-maxrate', '4500k'],
        twoPass: true,
      },
      {
        label: 'maps slow preset to -cpu-used 2 for VP9',
        stub: probeStub.matroskaContainer,
        ffmpeg: { targetVideoCodec: VideoCodec.Vp9, preset: 'slow' },
        expectedArgs: ['-cpu-used', '2'],
        twoPass: false,
      },
      {
        label: 'passes -threads when thread count is above 0',
        stub: probeStub.matroskaContainer,
        ffmpeg: { targetVideoCodec: VideoCodec.Vp9, threads: 2 },
        expectedArgs: ['-threads', '2'],
        twoPass: false,
      },
      {
        label: 'disables x264 thread pools when thread limit is 1',
        stub: probeStub.matroskaContainer,
        ffmpeg: { threads: 1 },
        expectedArgs: ['-threads', '1', '-x264-params', 'frame-threads=1:pools=none'],
        twoPass: false,
      },
      {
        label: 'disables x265 thread pools when HEVC thread limit is 1',
        stub: probeStub.videoStreamVp9,
        ffmpeg: { threads: 1, targetVideoCodec: VideoCodec.Hevc },
        expectedArgs: ['-c:v', 'libx265', '-threads', '1', '-x265-params', 'frame-threads=1:pools=none'],
        twoPass: false,
      },
      {
        label: 'configures SVT-AV1 encoder flags for AV1 target',
        stub: probeStub.videoStreamVp9,
        ffmpeg: { targetResolution: '720', targetVideoCodec: VideoCodec.Av1 },
        expectedArgs: splitFlags(
          '-c:v libsvtav1 -movflags faststart -fps_mode passthrough -map 0:0 -map 0:3 -v verbose -vf scale=-2:720 -preset 12 -crf 23',
        ),
        twoPass: false,
      },
      {
        label: 'maps veryslow preset to 4 for AV1',
        stub: probeStub.videoStreamVp9,
        ffmpeg: { targetVideoCodec: VideoCodec.Av1, preset: 'veryslow' },
        expectedArgs: ['-preset', '4'],
        twoPass: false,
      },
      {
        label: 'passes mbr parameter for AV1 maxBitrate',
        stub: probeStub.videoStreamVp9,
        ffmpeg: { targetVideoCodec: VideoCodec.Av1, maxBitrate: '2M' },
        expectedArgs: ['-svtav1-params', 'mbr=2M'],
        twoPass: false,
      },
      {
        label: 'passes lp parameter for AV1 threads',
        stub: probeStub.videoStreamVp9,
        ffmpeg: { targetVideoCodec: VideoCodec.Av1, threads: 4 },
        expectedArgs: ['-svtav1-params', 'lp=4'],
        twoPass: false,
      },
      {
        label: 'combines lp and mbr in -svtav1-params when both threads and maxBitrate are set',
        stub: probeStub.videoStreamVp9,
        ffmpeg: { targetVideoCodec: VideoCodec.Av1, threads: 4, maxBitrate: '2M' },
        expectedArgs: ['-svtav1-params', 'lp=4:mbr=2M'],
        twoPass: false,
      },
      {
        label: 'uses libopus encoder when targetAudioCodec is Opus',
        stub: probeStub.audioStreamAac,
        ffmpeg: { targetAudioCodec: AudioCodec.Opus, transcode: TranscodePolicy.All },
        expectedArgs: ['-c:a', 'libopus'],
        twoPass: false,
      },
    ])('$label', async ({ stub, ffmpeg, expectedArgs, twoPass }) => {
      await runVideoCase(stub, ffmpeg);
      expectTranscodeCommand({
        inputOptions: expect.any(Array),
        outputOptions: expect.arrayContaining(expectedArgs),
        twoPass,
      });
    });

    it.each([
      {
        label: 'uses CRF two-pass for VP9 without -maxrate when maxBitrate is 0',
        stub: probeStub.matroskaContainer,
        ffmpeg: { maxBitrate: '0', twoPass: true, targetVideoCodec: VideoCodec.Vp9 },
        forbiddenFlag: '-maxrate',
        twoPass: true,
      },
      {
        label: 'omits -cpu-used for VP9 when preset is unrecognized',
        stub: probeStub.matroskaContainer,
        ffmpeg: { preset: 'invalid', targetVideoCodec: VideoCodec.Vp9 },
        forbiddenFlag: '-cpu-used',
        twoPass: false,
      },
      {
        label: 'omits -threads for H.264 when thread limit is 0',
        stub: probeStub.matroskaContainer,
        ffmpeg: { threads: 0 },
        forbiddenFlag: '-threads',
        twoPass: false,
      },
      {
        label: 'omits -threads for HEVC when thread limit is 0',
        stub: probeStub.videoStreamVp9,
        ffmpeg: { threads: 0, targetVideoCodec: VideoCodec.Hevc },
        forbiddenFlag: '-threads',
        twoPass: false,
      },
    ])('$label', async ({ stub, ffmpeg, forbiddenFlag, twoPass }) => {
      await runVideoCase(stub, ffmpeg);
      expectTranscodeCommand({
        inputOptions: expect.any(Array),
        outputOptions: expect.not.arrayContaining([expect.stringContaining(forbiddenFlag)]),
        twoPass,
      });
    });

    it('records transcodeSkippedFor and skips audioless HEVC clip matching Optimal policy', async () => {
      const status = await runVideoCase(probeStub.noAudioStreams, {
        targetVideoCodec: VideoCodec.Hevc,
        transcode: TranscodePolicy.Optimal,
        targetResolution: '1080p',
      });

      expect(status).toBe(JobStatus.Skipped);
      expect(mocks.media.transcode).not.toHaveBeenCalled();
      expect(mocks.asset.upsertJobStatus).toHaveBeenCalledExactlyOnceWith({
        assetId: 'video-id',
        transcodeSkippedFor: expect.stringMatching(new RegExp(`^${asset.checksum.toString('hex')}:[a-f0-9]{64}$`)),
      });
    });

    describe('accepted audio passthrough under Optimal policy', () => {
      const optimalHevc = {
        targetVideoCodec: VideoCodec.Hevc,
        transcode: TranscodePolicy.Optimal,
        targetResolution: '1080p',
      };

      it.each([
        { label: 'aac', stub: probeStub.audioStreamAac },
        { label: 'mp3', stub: probeStub.audioStreamMp3 },
        { label: 'opus', stub: probeStub.audioStreamOpus },
      ])('skips transcoding when audio codec is $label', async ({ stub }) => {
        await runVideoCase(stub, optimalHevc);
        expect(mocks.media.transcode).not.toHaveBeenCalled();
      });
    });

    it.each([
      {
        label: 'rejects NVENC hardware acceleration for unsupported VP9 target codec',
        ffmpeg: { accel: TranscodeHardwareAcceleration.Nvenc, targetVideoCodec: VideoCodec.Vp9 },
      },
      {
        label: 'rejects unrecognized hardware acceleration option',
        ffmpeg: { accel: 'invalid' as unknown as TranscodeHardwareAcceleration },
      },
    ])('$label', async ({ ffmpeg }) => {
      await expect(runVideoCase(probeStub.matroskaContainer, ffmpeg)).rejects.toThrow();
      expect(mocks.media.transcode).not.toHaveBeenCalled();
    });

    describe('hardware-accelerated encoding options', () => {
      it('builds full NVENC software-decode pipeline flags', async () => {
        await runVideoCase(probeStub.matroskaContainer, {
          targetResolution: '720',
          accel: TranscodeHardwareAcceleration.Nvenc,
          accelDecode: false,
        });
        expectTranscodeCommand({
          inputOptions: expect.arrayContaining(splitFlags('-init_hw_device cuda=cuda:0 -filter_hw_device cuda')),
          outputOptions: expect.arrayContaining(
            splitFlags(
              '-tune hq -qmin 0 -rc-lookahead 20 -i_qfactor 0.75 -c:v h264_nvenc -c:a copy -movflags faststart -fps_mode passthrough -map 0:0 -map 0:3 -g 256 -v verbose -vf hwupload_cuda,scale_cuda=-2:720:format=nv12 -preset p1 -cq:v 23',
            ),
          ),
        });
      });

      it.each([
        {
          label: 'enables -multipass for NVENC when twoPass and maxBitrate are set',
          stub: probeStub.matroskaContainer,
          ffmpeg: { accel: TranscodeHardwareAcceleration.Nvenc, maxBitrate: '10000k', twoPass: true },
          inArgs: undefined,
          outArgs: [expect.stringContaining('-multipass')],
        },
        {
          label: 'configures VBR maxrate and bufsize for NVENC when maxBitrate is enabled',
          stub: probeStub.matroskaContainer,
          ffmpeg: { accel: TranscodeHardwareAcceleration.Nvenc, maxBitrate: '10000k' },
          inArgs: undefined,
          outArgs: ['-cq:v', '23', '-maxrate', '10000k', '-bufsize', '6897k'],
        },
        {
          label: 'enables CUDA hardware decode flags for NVENC',
          stub: probeStub.matroskaContainer,
          ffmpeg: { targetResolution: '720', accel: TranscodeHardwareAcceleration.Nvenc, accelDecode: true },
          inArgs: ['-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda', '-noautorotate', '-threads', '1'],
          outArgs: [expect.stringContaining('scale_cuda=-2:720:format=nv12')],
        },
        {
          label: 'uses tonemap_cuda for HDR video when NVENC hardware decode is enabled',
          stub: probeStub.videoStreamHDR,
          ffmpeg: { accel: TranscodeHardwareAcceleration.Nvenc, accelDecode: true },
          inArgs: ['-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda'],
          outArgs: [
            expect.stringContaining(
              'tonemap_cuda=desat=0:matrix=bt709:primaries=bt709:range=pc:tonemap=hable:tonemap_mode=lum:transfer=bt709:peak=100:format=nv12',
            ),
          ],
        },
        {
          label: 'converts non-yuv420p 10-bit input to nv12 on NVENC',
          stub: probeStub.videoStream10Bit,
          ffmpeg: { accel: TranscodeHardwareAcceleration.Nvenc, accelDecode: true },
          inArgs: ['-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda'],
          outArgs: [expect.stringContaining('scale_cuda=-2:1080:format=nv12')],
        },
      ])('$label', async ({ stub, ffmpeg, inArgs, outArgs }) => {
        await runVideoCase(stub, ffmpeg);
        expectTranscodeCommand({
          ...(inArgs ? { inputOptions: expect.arrayContaining(inArgs) } : {}),
          outputOptions: expect.arrayContaining(outArgs),
        });
      });

      it('retains NVENC CQ output options check', async () => {
        await runVideoCase(probeStub.matroskaContainer, {
          accel: TranscodeHardwareAcceleration.Nvenc,
          maxBitrate: '10000k',
        });
        expectTranscodeCommand({ outputOptions: expect.not.stringContaining('-maxrate') });
      });

      it.each([
        {
          label: 'omits -preset for NVENC when preset is invalid',
          ffmpeg: { accel: TranscodeHardwareAcceleration.Nvenc, preset: 'invalid' },
          forbidden: '-preset',
        },
        {
          label: 'omits -multipass for NVENC when maxBitrate is disabled',
          ffmpeg: { accel: TranscodeHardwareAcceleration.Nvenc },
          forbidden: '-multipass',
        },
      ])('$label', async ({ ffmpeg, forbidden }) => {
        await runVideoCase(probeStub.matroskaContainer, ffmpeg);
        expectTranscodeCommand({ outputOptions: expect.not.arrayContaining([expect.stringContaining(forbidden)]) });
      });

      it('builds full QSV software-decode pipeline flags', async () => {
        await runVideoCase(probeStub.matroskaContainer, {
          targetResolution: '720',
          accel: TranscodeHardwareAcceleration.Qsv,
          maxBitrate: '10000k',
          accelDecode: false,
        });
        expectTranscodeCommand({
          inputOptions: expect.arrayContaining(
            splitFlags('-init_hw_device qsv=hw,child_device=/dev/dri/renderD128 -filter_hw_device hw'),
          ),
          outputOptions: expect.arrayContaining(
            splitFlags(
              '-c:v h264_qsv -c:a copy -movflags faststart -fps_mode passthrough -map 0:0 -map 0:3 -bf 7 -refs 5 -g 256 -v verbose -vf hwupload=extra_hw_frames=64,scale_qsv=-1:720:mode=hq:format=nv12 -preset 7 -global_quality:v 23 -b:v 6897k -maxrate 10000k -bufsize 20000k',
            ),
          ),
        });
      });

      const qsvDriConfig = {
        accel: TranscodeHardwareAcceleration.Qsv,
        maxBitrate: '10000k',
        preferredHwDevice: '/dev/dri/renderD128',
        accelDecode: false,
      };
      it.each([
        {
          label: 'uses configured DRI node for QSV software decode',
          stub: probeStub.matroskaContainer,
          ffmpeg: qsvDriConfig,
          interfaces: undefined,
          inArgs: ['-init_hw_device', 'qsv=hw,child_device=/dev/dri/renderD128', '-filter_hw_device', 'hw'],
          outArgs: undefined,
        },
        {
          label: 'sets -low_power 1 for QSV VP9 encoding',
          stub: probeStub.matroskaContainer,
          ffmpeg: { accel: TranscodeHardwareAcceleration.Qsv, targetVideoCodec: VideoCodec.Vp9 },
          interfaces: undefined,
          inArgs: undefined,
          outArgs: ['-low_power', '1'],
        },
        {
          label: 'selects highest-index renderD node automatically for QSV',
          stub: probeStub.matroskaContainer,
          ffmpeg: { accel: TranscodeHardwareAcceleration.Qsv },
          interfaces: { dri: ['card1', 'renderD129', 'card0', 'renderD128'], mali: false },
          inArgs: ['-qsv_device', '/dev/dri/renderD129'],
          outArgs: ['-c:v', 'h264_qsv'],
        },
        {
          label: 'enables QSV hardware decoding flags when accelDecode is true',
          stub: probeStub.matroskaContainer,
          ffmpeg: { targetResolution: '720', accel: TranscodeHardwareAcceleration.Qsv, accelDecode: true },
          interfaces: undefined,
          inArgs: splitFlags(
            '-hwaccel qsv -hwaccel_output_format qsv -async_depth 4 -noautorotate -threads 1 -qsv_device /dev/dri/renderD128',
          ),
          outArgs: [expect.stringContaining('scale_qsv=-1:720:async_depth=4:mode=hq')],
        },
        {
          label: 'uses OpenCL tone-mapping pipeline for QSV HDR hardware decode',
          stub: probeStub.videoStreamHDR,
          ffmpeg: { accel: TranscodeHardwareAcceleration.Qsv, accelDecode: true },
          interfaces: undefined,
          inArgs: ['-hwaccel', 'qsv', '-hwaccel_output_format', 'qsv', '-async_depth', '4', '-threads', '1'],
          outArgs: [
            expect.stringContaining(
              'hwmap=derive_device=opencl,tonemap_opencl=desat=0:format=nv12:matrix=bt709:primaries=bt709:transfer=bt709:range=pc:tonemap=hable:tonemap_mode=lum:peak=100,hwmap=derive_device=qsv:reverse=1,format=qsv',
            ),
          ],
        },
        {
          label: 'honors preferredHwDevice for QSV hardware decode',
          stub: probeStub.matroskaContainer,
          ffmpeg: { accel: TranscodeHardwareAcceleration.Qsv, accelDecode: true, preferredHwDevice: 'renderD129' },
          interfaces: { dri: ['renderD128', 'renderD129', 'renderD130'], mali: false },
          inArgs: ['-hwaccel', 'qsv', '-qsv_device', '/dev/dri/renderD129'],
          outArgs: undefined,
        },
        {
          label: 'sets nv12 output format for QSV on 10-bit input',
          stub: probeStub.videoStream10Bit,
          ffmpeg: { accel: TranscodeHardwareAcceleration.Qsv, accelDecode: true },
          interfaces: undefined,
          inArgs: ['-hwaccel', 'qsv', '-hwaccel_output_format', 'qsv', '-async_depth', '4', '-threads', '1'],
          outArgs: [expect.stringContaining('format=nv12')],
        },
      ])('$label', async ({ stub, ffmpeg, interfaces, inArgs, outArgs }) => {
        await runVideoCase(stub, ffmpeg, interfaces);
        expectTranscodeCommand({
          ...(inArgs ? { inputOptions: expect.arrayContaining(inArgs) } : {}),
          outputOptions: outArgs ? expect.arrayContaining(outArgs) : expect.any(Array),
        });
      });

      it('omits -preset for QSV when preset is invalid', async () => {
        await runVideoCase(probeStub.matroskaContainer, {
          accel: TranscodeHardwareAcceleration.Qsv,
          preset: 'invalid',
        });
        expectTranscodeCommand({ outputOptions: expect.not.arrayContaining([expect.stringContaining('-preset')]) });
      });

      it('fails QSV conversion when no DRI render devices are available', async () => {
        await expect(
          runVideoCase(
            probeStub.matroskaContainer,
            { accel: TranscodeHardwareAcceleration.Qsv },
            { dri: [], mali: false },
          ),
        ).rejects.toThrow();
        expectNoTranscode();
      });

      it('builds full VAAPI software-decode pipeline flags', async () => {
        await runVideoCase(probeStub.matroskaContainer, {
          targetResolution: '720',
          accel: TranscodeHardwareAcceleration.Vaapi,
          accelDecode: false,
        });
        expectTranscodeCommand({
          inputOptions: expect.arrayContaining(
            splitFlags('-init_hw_device vaapi=accel:/dev/dri/renderD128 -filter_hw_device accel'),
          ),
          outputOptions: expect.arrayContaining(
            splitFlags(
              '-c:v h264_vaapi -c:a copy -movflags faststart -fps_mode passthrough -map 0:0 -map 0:3 -g 256 -v verbose -vf hwupload=extra_hw_frames=64,scale_vaapi=-2:720:mode=hq:out_range=pc:format=nv12 -compression_level 7 -rc_mode 1',
            ),
          ),
        });
      });

      const vaapiOpenClHdrFilter =
        'hwmap=derive_device=opencl,tonemap_opencl=desat=0:format=nv12:matrix=bt709:primaries=bt709:transfer=bt709:range=pc:tonemap=hable:tonemap_mode=lum:peak=100,hwmap=derive_device=vaapi:reverse=1,format=vaapi';
      it.each([
        {
          label: 'sets VBR rate-control flags for VAAPI when maxBitrate is configured',
          stub: probeStub.matroskaContainer,
          ffmpeg: { accel: TranscodeHardwareAcceleration.Vaapi, maxBitrate: '10000k' },
          interfaces: undefined,
          inArgs: undefined,
          outArgs: splitFlags('-c:v h264_vaapi -b:v 6897k -maxrate 10000k -minrate 3448.5k -rc_mode 3'),
        },
        {
          label: 'sets CQP rate-control flags for VAAPI when maxBitrate is unset',
          stub: probeStub.matroskaContainer,
          ffmpeg: { accel: TranscodeHardwareAcceleration.Vaapi },
          interfaces: undefined,
          inArgs: undefined,
          outArgs: ['-c:v', 'h264_vaapi', '-c:a', 'copy', '-qp:v', '23', '-global_quality:v', '23', '-rc_mode', '1'],
        },
        {
          label: 'picks higher-index renderD node automatically for VAAPI',
          stub: probeStub.matroskaContainer,
          ffmpeg: { accel: TranscodeHardwareAcceleration.Vaapi },
          interfaces: { dri: ['card1', 'renderD129', 'card0', 'renderD128'], mali: false },
          inArgs: ['-hwaccel_device', '/dev/dri/renderD129'],
          outArgs: ['-c:v', 'h264_vaapi'],
        },
        {
          label: 'uses explicit GPU device path for VAAPI when selected',
          stub: probeStub.matroskaContainer,
          ffmpeg: { accel: TranscodeHardwareAcceleration.Vaapi, preferredHwDevice: '/dev/dri/renderD128' },
          interfaces: { dri: ['renderD129', 'card1', 'card0', 'renderD128'], mali: false },
          inArgs: ['-hwaccel_device', '/dev/dri/renderD128'],
          outArgs: ['-c:v', 'h264_vaapi'],
        },
        {
          label: 'enables VAAPI hardware decoding when accelDecode is true',
          stub: probeStub.matroskaContainer,
          ffmpeg: { targetResolution: '720', accel: TranscodeHardwareAcceleration.Vaapi, accelDecode: true },
          interfaces: undefined,
          inArgs: splitFlags(
            '-hwaccel vaapi -hwaccel_output_format vaapi -noautorotate -threads 1 -hwaccel_device /dev/dri/renderD128',
          ),
          outArgs: [expect.stringContaining('scale_vaapi=-2:720:mode=hq:out_range=pc')],
        },
        {
          label: 'uses OpenCL tone-mapping for VAAPI HDR hardware decode',
          stub: probeStub.videoStreamHDR,
          ffmpeg: { accel: TranscodeHardwareAcceleration.Vaapi, accelDecode: true },
          interfaces: undefined,
          inArgs: ['-hwaccel', 'vaapi', '-hwaccel_output_format', 'vaapi', '-threads', '1'],
          outArgs: [expect.stringContaining(vaapiOpenClHdrFilter)],
        },
        {
          label: 'converts non-yuv420p 10-bit input to nv12 on VAAPI',
          stub: probeStub.videoStream10Bit,
          ffmpeg: { accel: TranscodeHardwareAcceleration.Vaapi, accelDecode: true },
          interfaces: undefined,
          inArgs: ['-hwaccel', 'vaapi', '-hwaccel_output_format', 'vaapi', '-threads', '1'],
          outArgs: [expect.stringContaining('format=nv12')],
        },
        {
          label: 'uses preferredHwDevice name for VAAPI hardware decode',
          stub: probeStub.matroskaContainer,
          ffmpeg: { accel: TranscodeHardwareAcceleration.Vaapi, accelDecode: true, preferredHwDevice: 'renderD129' },
          interfaces: { dri: ['renderD128', 'renderD129', 'renderD130'], mali: false },
          inArgs: ['-hwaccel', 'vaapi', '-hwaccel_device', '/dev/dri/renderD129'],
          outArgs: undefined,
        },
      ])('$label', async ({ stub, ffmpeg, interfaces, inArgs, outArgs }) => {
        await runVideoCase(stub, ffmpeg, interfaces);
        expectTranscodeCommand({
          ...(inArgs ? { inputOptions: expect.arrayContaining(inArgs) } : {}),
          outputOptions: outArgs ? expect.arrayContaining(outArgs) : expect.any(Array),
        });
      });

      it('omits -compression_level for VAAPI when preset is invalid', async () => {
        await runVideoCase(probeStub.matroskaContainer, {
          accel: TranscodeHardwareAcceleration.Vaapi,
          preset: 'invalid',
        });
        expectTranscodeCommand({
          outputOptions: expect.not.arrayContaining([expect.stringContaining('-compression_level')]),
        });
      });

      it.each([
        {
          label: 'falls back from full VAAPI hw transcode to sw decode + VAAPI encode on first error',
          hwDecode: true,
          failures: 1,
          expectedCalls: 2,
          lastInArgs: ['-init_hw_device', 'vaapi=accel:/dev/dri/renderD128', '-filter_hw_device', 'accel'],
          lastOutArgs: ['-c:v', 'h264_vaapi'],
        },
        {
          label: 'falls back all the way to libx264 when both VAAPI full hw and sw-decode attempts fail',
          hwDecode: true,
          failures: 2,
          expectedCalls: 3,
          lastInArgs: undefined,
          lastOutArgs: ['-c:v', 'libx264'],
        },
        {
          label: 'falls back directly to libx264 when VAAPI encode fails with accelDecode disabled',
          hwDecode: false,
          failures: 1,
          expectedCalls: 2,
          lastInArgs: undefined,
          lastOutArgs: ['-c:v', 'libx264'],
        },
      ])('$label', async ({ hwDecode, failures, expectedCalls, lastInArgs, lastOutArgs }) => {
        for (let i = 0; i < failures; i++) {
          mocks.media.transcode.mockRejectedValueOnce(new Error('error'));
        }
        await runVideoCase(probeStub.matroskaContainer, {
          accel: TranscodeHardwareAcceleration.Vaapi,
          accelDecode: hwDecode,
        });
        expect(mocks.media.transcode).toHaveBeenCalledTimes(expectedCalls);
        expect(mocks.media.transcode).toHaveBeenLastCalledWith(
          '/original/path.ext',
          expect.any(String),
          expect.objectContaining({
            inputOptions: lastInArgs ? expect.arrayContaining(lastInArgs) : expect.any(Array),
            outputOptions: expect.arrayContaining(lastOutArgs),
            twoPass: false,
          }),
        );
      });

      it('fails VAAPI conversion when no DRI devices exist', async () => {
        await expect(
          runVideoCase(
            probeStub.matroskaContainer,
            { accel: TranscodeHardwareAcceleration.Vaapi },
            { dri: [], mali: true },
          ),
        ).rejects.toThrow();
        expectNoTranscode();
      });

      it('builds full RKMPP hardware-decode pipeline flags', async () => {
        await runVideoCase(probeStub.matroskaContainer, {
          targetResolution: '720',
          accel: TranscodeHardwareAcceleration.Rkmpp,
          accelDecode: true,
        });
        expectTranscodeCommand({
          inputOptions: expect.arrayContaining(
            splitFlags('-hwaccel rkmpp -hwaccel_output_format drm_prime -afbc rga -noautorotate'),
          ),
          outputOptions: expect.arrayContaining(
            splitFlags(
              '-c:v h264_rkmpp -c:a copy -movflags faststart -fps_mode passthrough -map 0:0 -map 0:3 -g 256 -v verbose -vf scale_rkrga=-2:720:format=nv12:afbc=1:async_depth=4 -level 51 -rc_mode CQP -qp_init 23',
            ),
          ),
        });
      });

      const rkmppHwIn = ['-hwaccel', 'rkmpp', '-hwaccel_output_format', 'drm_prime', '-afbc', 'rga'];
      const rkmppOpenClHdrFilter =
        'scale_rkrga=-2:1080:format=p010:afbc=1:async_depth=4,hwmap=derive_device=opencl:mode=read,tonemap_opencl=format=nv12:r=pc:p=bt709:t=bt709:m=bt709:tonemap=hable:desat=0:tonemap_mode=lum:peak=100,hwmap=derive_device=rkmpp:mode=write:reverse=1,format=drm_prime';

      it.each([
        {
          label: 'sets AVBR flags for RKMPP HEVC when maxBitrate is configured',
          stub: probeStub.videoStreamVp9,
          ffmpeg: {
            accel: TranscodeHardwareAcceleration.Rkmpp,
            accelDecode: true,
            maxBitrate: '10000k',
            targetVideoCodec: VideoCodec.Hevc,
          },
          interfaces: undefined,
          inArgs: rkmppHwIn,
          exactIn: undefined,
          outArgs: ['-c:v', 'hevc_rkmpp', '-level', '153', '-rc_mode', 'AVBR', '-b:v', '10000k'],
        },
        {
          label: 'sets CQP flags for RKMPP when maxBitrate is 0',
          stub: probeStub.matroskaContainer,
          ffmpeg: { accel: TranscodeHardwareAcceleration.Rkmpp, accelDecode: true, crf: 30, maxBitrate: '0' },
          interfaces: undefined,
          inArgs: rkmppHwIn,
          exactIn: undefined,
          outArgs: ['-c:v', 'h264_rkmpp', '-level', '51', '-rc_mode', 'CQP', '-qp_init', '30'],
        },
        {
          label: 'uses OpenCL tone-mapping for RKMPP HDR when Mali OpenCL is available',
          stub: probeStub.videoStreamHDR,
          ffmpeg: { accel: TranscodeHardwareAcceleration.Rkmpp, accelDecode: true, crf: 30, maxBitrate: '0' },
          interfaces: undefined,
          inArgs: rkmppHwIn,
          exactIn: undefined,
          outArgs: [expect.stringContaining(rkmppOpenClHdrFilter)],
        },
        {
          label: 'keeps RKMPP hardware decode for non-HDR files even without Mali OpenCL',
          stub: probeStub.noAudioStreams,
          ffmpeg: {
            targetResolution: '720',
            accel: TranscodeHardwareAcceleration.Rkmpp,
            accelDecode: true,
            crf: 30,
            maxBitrate: '0',
          },
          interfaces: { dri: ['renderD128'], mali: false },
          inArgs: rkmppHwIn,
          exactIn: undefined,
          outArgs: [expect.stringContaining('scale_rkrga=-2:720:format=nv12:afbc=1:async_depth=4')],
        },
        {
          label: 'uses software decode and tonemapx for RKMPP HDR when accelDecode is disabled',
          stub: probeStub.videoStreamHDR,
          ffmpeg: { accel: TranscodeHardwareAcceleration.Rkmpp, accelDecode: false, crf: 30, maxBitrate: '0' },
          interfaces: undefined,
          inArgs: undefined,
          exactIn: [] as string[],
          outArgs: [expect.stringContaining(TONEMAP_HABLE_709)],
        },
        {
          label: 'falls back to software tonemapx for RKMPP HDR when OpenCL is unavailable',
          stub: probeStub.videoStreamHDR,
          ffmpeg: { accel: TranscodeHardwareAcceleration.Rkmpp, accelDecode: true, crf: 30, maxBitrate: '0' },
          interfaces: { dri: ['renderD128'], mali: false },
          inArgs: undefined,
          exactIn: undefined,
          outArgs: [expect.stringContaining(TONEMAP_HABLE_709)],
        },
      ])('$label', async ({ stub, ffmpeg, interfaces, inArgs, exactIn, outArgs }) => {
        await runVideoCase(stub, ffmpeg, interfaces);
        expectTranscodeCommand({
          ...(exactIn !== undefined
            ? { inputOptions: exactIn }
            : inArgs
              ? { inputOptions: expect.arrayContaining(inArgs) }
              : {}),
          outputOptions: expect.arrayContaining(outArgs),
        });
      });
    });

    it.each([
      {
        label: 'tone-maps HDR video with tonemapx under Required policy',
        stub: probeStub.videoStreamHDR,
        policy: TranscodePolicy.Required,
        expectedFilter: TONEMAP_HABLE_709,
      },
      {
        label: 'tone-maps HDR video with tonemapx under Optimal policy',
        stub: probeStub.videoStreamHDR,
        policy: TranscodePolicy.Optimal,
        expectedFilter: TONEMAP_HABLE_709,
      },
      {
        label: 'converts non-yuv420p SDR 10-bit input to yuv420p under Required policy',
        stub: probeStub.videoStream10Bit,
        policy: TranscodePolicy.Required,
        expectedFilter: 'format=yuv420p',
      },
      {
        label: 'chains scale and yuv420p conversion for 4K 10-bit SDR video without tone-mapping',
        stub: probeStub.videoStream4K10Bit,
        policy: TranscodePolicy.Required,
        expectedFilter: 'scale=-2:1080,format=yuv420p',
      },
    ])('$label', async ({ stub, policy, expectedFilter }) => {
      await runVideoCase(stub, { transcode: policy });
      expectTranscodeCommand({
        outputOptions: expect.arrayContaining(['-c:v', 'libx264', '-c:a', 'copy', '-vf', expectedFilter]),
      });
    });

    it('attaches frameCount progress reporting when debug logging is enabled', async () => {
      mocks.logger.isLevelEnabled.mockReturnValue(true);
      await runVideoCase(probeStub.matroskaContainer);

      const expectedProgress = {
        frameCount: probeStub.videoStream2160p.videoStream!.frameCount,
        percentInterval: expect.any(Number),
      };
      const expectedConfig = {
        inputOptions: expect.any(Array),
        outputOptions: expect.any(Array),
        twoPass: false,
        progress: expectedProgress,
      };
      expect(mocks.media.transcode).toHaveBeenCalledWith('/original/path.ext', expect.any(String), expectedConfig);
    });

    it('runs conversion cleanly when debug logging is disabled', async () => {
      const { logger } = mocks;
      logger.isLevelEnabled.mockReturnValue(false);
      await expect(runVideoCase(probeStub.videoStream2160p)).resolves.toBe(JobStatus.Skipped);
    });

    it('copies unknown audio stream codec without failing conversion', async () => {
      await runVideoCase(probeStub.audioStreamUnknown);
      expectTranscodeCommand(
        { outputOptions: expect.arrayContaining(splitFlags('-c:a copy')) },
        asset.originalPath,
        expect.stringContaining('video-id.mp4'),
      );
    });
  });

  describe('sRGB colorspace classification', () => {
    it.each([
      { label: 'treats explicit sRGB colorspace as sRGB', exif: { colorspace: 'sRGB' }, expected: true },
      {
        label: 'treats sRGB profileDescription prefix as sRGB',
        exif: { profileDescription: 'sRGB v1.31' },
        expected: true,
      },
      { label: 'treats 8-bit image without colorspace tags as sRGB', exif: { bitsPerSample: 8 }, expected: true },
      { label: 'treats image missing both colorspace and bit depth as sRGB', exif: {}, expected: true },
      { label: 'treats Adobe RGB colorspace as non-sRGB', exif: { colorspace: 'Adobe RGB' }, expected: false },
      {
        label: 'treats Display P3 profileDescription as non-sRGB',
        exif: { profileDescription: 'sP3C' },
        expected: false,
      },
      {
        label: 'treats 16-bit image with no colorspace tags as non-sRGB',
        exif: { bitsPerSample: 16 },
        expected: false,
      },
      {
        label: 'treats 16-bit image with explicit sRGB colorspace as sRGB',
        exif: { colorspace: 'sRGB', bitsPerSample: 16 },
        expected: true,
      },
      {
        label: 'treats 16-bit image with sRGB profileDescription as sRGB',
        exif: { profileDescription: 'sRGB', bitsPerSample: 16 },
        expected: true,
      },
    ])('$label', ({ exif, expected }) => {
      expect(sut.isSRGB(exif as unknown as ShallowDehydrateObject<Exif>)).toBe(expected);
    });
  });

  describe('derivative file synchronization', () => {
    const fileEntry = (
      type: AssetFileType,
      path: string,
      overrides: Partial<{ id: string; isProgressive: boolean }> = {},
    ) => ({
      assetId: 'asset-id',
      type,
      path,
      isEdited: false,
      isProgressive: overrides.isProgressive ?? false,
      isTransparent: false,
      ...(overrides.id ? { id: overrides.id } : {}),
    });

    it('upserts newly generated derivatives when none existed previously', async () => {
      const nextFiles = [
        fileEntry(AssetFileType.Preview, '/new/preview.jpg'),
        fileEntry(AssetFileType.Thumbnail, '/new/thumbnail.jpg'),
      ];
      const { asset, job } = mocks;

      await sut['syncFiles']([], nextFiles);

      expect(asset.upsertFiles).toHaveBeenCalledWith(nextFiles);
      expect(asset.deleteFiles).not.toHaveBeenCalled();
      expect(job.queue).not.toHaveBeenCalled();
    });

    it('replaces existing derivatives and queues old paths for deletion', async () => {
      const priorFiles = [
        fileEntry(AssetFileType.Preview, '/old/preview.jpg', { id: 'file-1' }),
        fileEntry(AssetFileType.Thumbnail, '/old/thumbnail.jpg', { id: 'file-2' }),
      ];
      const nextFiles = [
        fileEntry(AssetFileType.Preview, '/new/preview.jpg'),
        fileEntry(AssetFileType.Thumbnail, '/new/thumbnail.jpg'),
      ];
      const { asset } = mocks;

      await sut['syncFiles'](priorFiles as never, nextFiles);

      expect(asset.upsertFiles).toHaveBeenCalledWith(nextFiles);
      expect(asset.deleteFiles).not.toHaveBeenCalled();
      expectFileDelete(['/old/preview.jpg', '/old/thumbnail.jpg']);
    });

    it('removes obsolete DB records and deletes files when new list is empty', async () => {
      const priorFiles = [
        fileEntry(AssetFileType.Preview, '/old/preview.jpg', { id: 'file-1' }),
        fileEntry(AssetFileType.Thumbnail, '/old/thumbnail.jpg', { id: 'file-2' }),
      ];
      const { asset } = mocks;

      await sut['syncFiles'](priorFiles as never, []);

      expect(asset.upsertFiles).not.toHaveBeenCalled();
      expect(asset.deleteFiles).toHaveBeenCalledWith(priorFiles);
      expectFileDelete(['/old/preview.jpg', '/old/thumbnail.jpg']);
    });

    it('performs no database or queue mutations when paths and flags are unchanged', async () => {
      const priorFiles = [
        fileEntry(AssetFileType.Preview, '/same/preview.jpg', { id: 'file-1' }),
        fileEntry(AssetFileType.Thumbnail, '/same/thumbnail.jpg', { id: 'file-2' }),
      ];
      const nextFiles = [
        fileEntry(AssetFileType.Preview, '/same/preview.jpg'),
        fileEntry(AssetFileType.Thumbnail, '/same/thumbnail.jpg'),
      ];
      const { asset, job } = mocks;

      await sut['syncFiles'](priorFiles as never, nextFiles);

      expect(asset.upsertFiles).not.toHaveBeenCalled();
      expect(asset.deleteFiles).not.toHaveBeenCalled();
      expect(job.queue).not.toHaveBeenCalled();
    });

    it('handles simultaneous replacement, insertion, and deletion in one sync pass', async () => {
      const oldPreview = fileEntry(AssetFileType.Preview, '/old/preview.jpg', { id: 'file-1' });
      const oldThumb = fileEntry(AssetFileType.Thumbnail, '/old/thumbnail.jpg', { id: 'file-2' });
      const newPreview = fileEntry(AssetFileType.Preview, '/new/preview.jpg');
      const newFullsize = fileEntry(AssetFileType.FullSize, '/new/fullsize.jpg');
      const { asset } = mocks;

      await sut['syncFiles']([oldPreview, oldThumb] as never, [newPreview, newFullsize]);

      expect(asset.upsertFiles).toHaveBeenCalledWith([newPreview, newFullsize]);
      expect(asset.deleteFiles).toHaveBeenCalledWith([oldThumb]);
      expectFileDelete(['/old/preview.jpg', '/old/thumbnail.jpg']);
    });

    it('is a no-op when both current and desired derivative lists are empty', async () => {
      const { asset, job } = mocks;

      await sut['syncFiles']([], []);

      expect(asset.upsertFiles).not.toHaveBeenCalled();
      expect(asset.deleteFiles).not.toHaveBeenCalled();
      expect(job.queue).not.toHaveBeenCalled();
    });

    it('deletes a single existing file type when omitted from desired files', async () => {
      const singlePrior = [fileEntry(AssetFileType.Preview, '/old/preview.jpg', { id: 'file-1' })];
      const { asset } = mocks;

      await sut['syncFiles'](singlePrior as never, []);

      expect(asset.upsertFiles).not.toHaveBeenCalled();
      expect(asset.deleteFiles).toHaveBeenCalledWith(singlePrior);
      expectFileDelete(['/old/preview.jpg']);
    });

    it('upserts only the record whose isProgressive flag changed without deleting files', async () => {
      const priorFiles = [
        fileEntry(AssetFileType.Preview, '/old/preview.jpg', { id: 'file-1', isProgressive: false }),
        fileEntry(AssetFileType.Thumbnail, '/old/thumbnail.jpg', { id: 'file-2', isProgressive: false }),
      ];
      const updatedPreview = fileEntry(AssetFileType.Preview, '/old/preview.jpg', { isProgressive: true });
      const unchangedThumb = fileEntry(AssetFileType.Thumbnail, '/old/thumbnail.jpg', { isProgressive: false });
      const { asset, job } = mocks;

      await sut['syncFiles'](priorFiles as never, [updatedPreview, unchangedThumb]);

      expect(asset.upsertFiles).toHaveBeenCalledWith([updatedPreview]);
      expect(asset.deleteFiles).not.toHaveBeenCalled();
      expect(job.queue).not.toHaveBeenCalled();
    });
  });
});
