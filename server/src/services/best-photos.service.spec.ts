import { vitest } from 'vitest';
import { BEST_PHOTOS_MIN_SCORE, BEST_PHOTO_SCORE_VERSION } from 'src/dtos/best-photos.dto.js';
import { AssetStatus, AssetType, AssetVisibility, JobName, JobStatus, QueueName } from 'src/enum.js';
import { BestPhotosService } from 'src/services/best-photos.service.js';
import { getAestheticHead, scoreAesthetic } from 'src/utils/aesthetic-head.js';
import { LockedKeyUnavailableError } from 'src/utils/locked-read.js';
import { lockedFixture } from 'test/fixtures/locked.stub.js';
import { probeStub } from 'test/fixtures/media.stub.js';
import { newSystemMetadataRepositoryMock } from 'test/repositories/system-metadata.repository.mock.js';
import { factory } from 'test/small.factory.js';

describe(BestPhotosService.name, () => {
  const logger = {
    setContext: vitest.fn(),
    log: vitest.fn(),
    warn: vitest.fn(),
    debug: vitest.fn(),
    error: vitest.fn(),
  };
  const assetJobRepository = {
    getForBestPhotoScoring: vitest.fn(),
    getForVideoDuplicateFrameJob: vitest.fn(),
    selectionForBestPhotosScoring: vitest.fn(),
  };
  const bestPhotosRepository = {
    getBestPhotos: vitest.fn(),
    upsertScore: vitest.fn(),
  };
  const jobRepository = {
    queueSelection: vitest.fn(),
    guardAssetSource: vitest.fn(),
    queue: vitest.fn(),
    hasRunnableJobs: vitest.fn(),
  };
  const mediaRepository = { measureImageQuality: vitest.fn(), transcode: vitest.fn() };
  /** Preview statistics as sharp reports them; the defaults are an ordinary, well-exposed photo. */
  const quality = (
    overrides: Partial<{
      mean: number;
      contrast: number;
      entropy: number;
      sharpness: number;
      thumbnailScore: number;
    }> = {},
  ) => ({
    mean: 115,
    contrast: 60,
    entropy: 7.3,
    sharpness: 2.3,
    thumbnailScore: 220,
    ...overrides,
  });
  const configRepository = { getEnv: vitest.fn() };
  const systemMetadataRepository = newSystemMetadataRepositoryMock();

  let sut: BestPhotosService;

  beforeEach(() => {
    vitest.resetAllMocks();
    jobRepository.guardAssetSource.mockResolvedValue(undefined);
    configRepository.getEnv.mockReturnValue({});
    sut = new BestPhotosService(
      logger as never,
      assetJobRepository as never,
      bestPhotosRepository as never,
      jobRepository as never,
      mediaRepository as never,
      configRepository as never,
      systemMetadataRepository as never,
      { tryLock: vitest.fn() } as never,
      { getHiddenContentAssetIds: vitest.fn() } as never,
    );
  });

  it('should map an empty Best Photos response', async () => {
    bestPhotosRepository.getBestPhotos.mockResolvedValue({ hasNextPage: false, items: [], total: 0 });

    await expect(sut.getBestPhotos(factory.auth(), { page: 1, limit: 100, includeArchived: false })).resolves.toEqual({
      total: 0,
      count: 0,
      items: [],
      nextPage: null,
    });
  });

  it('does not read or score an asset when its source guard rejects the run', async () => {
    const sourceChanged = new Error('Asset inputs changed before publication');
    jobRepository.guardAssetSource.mockRejectedValueOnce(sourceChanged);

    await expect(sut.handleScore({ id: 'asset-1' })).rejects.toBe(sourceChanged);

    expect(jobRepository.guardAssetSource).toHaveBeenCalledExactlyOnceWith('asset-1');
    expect(assetJobRepository.getForBestPhotoScoring).not.toHaveBeenCalled();
    expect(mediaRepository.measureImageQuality).not.toHaveBeenCalled();
    expect(mediaRepository.transcode).not.toHaveBeenCalled();
    expect(bestPhotosRepository.upsertScore).not.toHaveBeenCalled();
  });

  it('reads an encrypted Locked preview through a plain copy, and waits for the key without failing', async () => {
    const locked = await lockedFixture('user-1');
    try {
      const plain = Buffer.from('a plain preview');
      const previewFile = await locked.seal('preview.jpg', plain, 'image/jpeg');
      assetJobRepository.getForBestPhotoScoring.mockResolvedValue({
        id: 'asset-1',
        ownerId: 'user-1',
        type: AssetType.Image,
        status: AssetStatus.Active,
        deletedAt: null,
        visibility: AssetVisibility.Timeline,
        originalFileName: 'vacation.jpg',
        width: 4000,
        height: 3000,
        previewFile,
        faceCount: 1,
      });

      await expect(sut.handleScore({ id: 'asset-1' })).rejects.toBeInstanceOf(LockedKeyUnavailableError);
      expect(mediaRepository.measureImageQuality).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();

      locked.loadKey();
      let read: Buffer | undefined;
      mediaRepository.measureImageQuality.mockImplementation(async (path: string) => {
        expect(path).not.toBe(previewFile);
        read = await import('node:fs/promises').then((fs) => fs.readFile(path));
        return quality();
      });
      await expect(sut.handleScore({ id: 'asset-1' })).resolves.toBe(JobStatus.Success);
      expect(read).toEqual(plain);
      expect(await locked.copiesLeft()).toBe(0);
    } finally {
      await locked.cleanup();
    }
  });

  it('should score good images higher than low-quality images', async () => {
    const asset = {
      id: 'asset-1',
      ownerId: 'user-1',
      type: AssetType.Image,
      status: AssetStatus.Active,
      deletedAt: null,
      visibility: AssetVisibility.Timeline,
      originalFileName: 'vacation.jpg',
      width: 4000,
      height: 3000,
      previewFile: '/preview.jpg',
      faceCount: 1,
    };
    assetJobRepository.getForBestPhotoScoring.mockResolvedValue(asset);
    mediaRepository.measureImageQuality
      .mockResolvedValueOnce(quality({ sharpness: 6 }))
      .mockResolvedValueOnce(quality({ sharpness: 0.5, contrast: 3, entropy: 1, thumbnailScore: -30 }));

    await expect(sut.handleScore({ id: asset.id })).resolves.toBe(JobStatus.Success);
    expect(jobRepository.guardAssetSource).toHaveBeenCalledExactlyOnceWith(asset.id);
    const goodScore = bestPhotosRepository.upsertScore.mock.calls[0][0].score;

    assetJobRepository.getForBestPhotoScoring.mockResolvedValue({
      ...asset,
      originalFileName: 'screenshot.png',
      width: 200,
      height: 200,
      faceCount: 0,
    });
    await expect(sut.handleScore({ id: asset.id })).resolves.toBe(JobStatus.Success);
    const badScore = bestPhotosRepository.upsertScore.mock.calls[1][0].score;

    expect(goodScore).toBeGreaterThan(badScore);
    expect(bestPhotosRepository.upsertScore).toHaveBeenLastCalledWith(
      expect.objectContaining({
        scoreVersion: BEST_PHOTO_SCORE_VERSION,
        bestFrameTimestampMs: null,
        frameScore: null,
        frameMetadata: null,
      }),
    );
  });

  describe('calibration', () => {
    const photo = {
      id: 'asset-1',
      ownerId: 'user-1',
      type: AssetType.Image,
      status: AssetStatus.Active,
      deletedAt: null,
      visibility: AssetVisibility.Timeline,
      originalFileName: 'IMG_0001.JPG',
      width: 4032,
      height: 3024,
      previewFile: '/preview.jpg',
      faceCount: 0,
    };
    const scoreOf = async (stats: ReturnType<typeof quality>, asset = photo) => {
      assetJobRepository.getForBestPhotoScoring.mockResolvedValue(asset);
      mediaRepository.measureImageQuality.mockResolvedValue(stats);
      await sut.handleScore({ id: asset.id });
      return bestPhotosRepository.upsertScore.mock.lastCall![0];
    };

    it('lets a crisp, well-exposed 12 MP photo with no people reach the Best Photos threshold', async () => {
      // the 99th percentile of measured library photos
      const { score } = await scoreOf(quality({ sharpness: 6.2, contrast: 75, entropy: 7.6 }));
      expect(score).toBeGreaterThanOrEqual(BEST_PHOTOS_MIN_SCORE);
    });

    it('keeps an ordinary photo (the median of measured library photos) below the threshold', async () => {
      const { score } = await scoreOf(quality());
      expect(score).toBeLessThan(BEST_PHOTOS_MIN_SCORE);
      expect(score).toBeGreaterThan(0.6);
    });

    it('never ranks a flat, single-colour image near the top', async () => {
      const flat = quality({ mean: 87, contrast: 0, entropy: 0, sharpness: 0, thumbnailScore: -53 });
      const { score, technicalScore } = await scoreOf(flat, { ...photo, width: 1, height: 1 });
      expect(score).toBeLessThan(0.2);
      // Tidy up's Accidental shots (technicalScore below 0.1–0.22) still finds it
      expect(technicalScore).toBeLessThan(0.1);
    });

    it('keeps technicalScore on its version 1 scale for an ordinary photo, so Tidy up leaves it alone', async () => {
      const { technicalScore } = await scoreOf(quality({ sharpness: 1, contrast: 30 }));
      expect(technicalScore).toBeGreaterThan(0.9);
    });
  });

  describe('learned aesthetic score (FL-978)', () => {
    const modelName = 'ViT-B-16-SigLIP-384__webli'; // a visual search model the release has a head for
    const embedding = Array.from({ length: 768 }, (_, index) => Math.sin(index) / 20);
    const photo = {
      id: 'asset-1',
      ownerId: 'user-1',
      type: AssetType.Image,
      status: AssetStatus.Active,
      deletedAt: null,
      visibility: AssetVisibility.Timeline,
      originalFileName: 'IMG_0001.JPG',
      width: 4032,
      height: 3024,
      previewFile: '/preview.jpg',
      faceCount: 0,
      embedding: null as string | null,
      scored: false,
    };

    it('uses the head for the visual search model when the photo has an embedding', async () => {
      systemMetadataRepository.get.mockResolvedValue({ machineLearning: { clip: { modelName } } });
      assetJobRepository.getForBestPhotoScoring.mockResolvedValue({ ...photo, embedding: JSON.stringify(embedding) });
      mediaRepository.measureImageQuality.mockResolvedValue(quality());

      await expect(sut.handleScore({ id: photo.id })).resolves.toBe(JobStatus.Success);

      const learned = scoreAesthetic(getAestheticHead(modelName)!, embedding)!;
      expect(bestPhotosRepository.upsertScore).toHaveBeenCalledWith(
        expect.objectContaining({
          aestheticScore: expect.closeTo(learned, 9),
          metadata: expect.objectContaining({ aestheticScoreVersion: 2, aestheticModel: modelName }),
        }),
      );
    });

    it('keeps version 1 until the photo has an embedding', async () => {
      assetJobRepository.getForBestPhotoScoring.mockResolvedValue(photo);
      mediaRepository.measureImageQuality.mockResolvedValue(quality());

      await sut.handleScore({ id: photo.id });

      expect(bestPhotosRepository.upsertScore).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({ aestheticScoreVersion: 1, aestheticModel: null }),
        }),
      );
    });

    it('never scores a photo that has a score, unless Recalculate asked (FL-1827)', async () => {
      assetJobRepository.getForBestPhotoScoring.mockResolvedValue({ ...photo, scored: true });
      mediaRepository.measureImageQuality.mockResolvedValue(quality());

      await expect(sut.handleScore({ id: photo.id })).resolves.toBe(JobStatus.Skipped);
      expect(mediaRepository.measureImageQuality).not.toHaveBeenCalled();
      expect(bestPhotosRepository.upsertScore).not.toHaveBeenCalled();

      await expect(sut.handleScore({ id: photo.id, force: true })).resolves.toBe(JobStatus.Success);
      expect(bestPhotosRepository.upsertScore).toHaveBeenCalledOnce();
    });
  });

  describe('v3 quality, portrait, and non-photo gating', () => {
    const modelName = 'ViT-B-16-SigLIP-384__webli';
    // Construct an embedding along the aesthetic head's positive weights so learned score >= 0.96
    const highAestheticEmbedding = (() => {
      const head = getAestheticHead(modelName)!;
      const weights = head.layers[0].weights.map((row) => row[0]);
      const norm = Math.hypot(...weights);
      return weights.map((w) => (w / norm) * 2);
    })();

    const basePhoto = {
      id: 'asset-v3',
      ownerId: 'user-1',
      type: AssetType.Image,
      status: AssetStatus.Active,
      deletedAt: null,
      visibility: AssetVisibility.Timeline,
      originalFileName: 'IMG_1001.HEIC',
      width: 4032,
      height: 3024,
      isFavorite: false,
      isEdited: false,
      make: 'Apple' as string | null,
      model: 'iPhone 16 Pro' as string | null,
      mediaKinds: null as string[] | null,
      rating: null as number | null,
      previewFile: '/preview.jpg',
      faceCount: 0,
      prominentFaceCount: 0,
      minEyesOpen: null as number | null,
      minEyeSharpness: null as number | null,
      ocrBoxCount: 0,
      ocrCharCount: 0,
      embedding: JSON.stringify(highAestheticEmbedding) as string | null,
      scored: false,
    };

    const scoreFor = async (overrides: Partial<typeof basePhoto>, stats = quality({ sharpness: 4 })) => {
      assetJobRepository.getForBestPhotoScoring.mockResolvedValue({ ...basePhoto, ...overrides });
      mediaRepository.measureImageQuality.mockResolvedValue(stats);
      await expect(sut.handleScore({ id: basePhoto.id })).resolves.toBe(JobStatus.Success);
      return bestPhotosRepository.upsertScore.mock.lastCall![0];
    };

    it('lets a sharp, well-exposed photo with a strong learned aesthetic clear the Best Photos threshold', async () => {
      const result = await scoreFor({});
      expect(result.score).toBeGreaterThanOrEqual(BEST_PHOTOS_MIN_SCORE);
      expect(result.scoreVersion).toBe(3);
    });

    it('keeps a blurry photo below Best Photos even with a high learned aesthetic score', async () => {
      const result = await scoreFor({}, quality({ sharpness: 0.35, contrast: 35 }));
      expect(result.score).toBeLessThan(BEST_PHOTOS_MIN_SCORE);
      expect(result.metadata.opticalDefectPenalty).toBeGreaterThan(0.2);
    });

    it('keeps severely underexposed or blown-out shots below Best Photos', async () => {
      const dark = await scoreFor({}, quality({ mean: 12, sharpness: 3 }));
      const blown = await scoreFor({}, quality({ mean: 245, sharpness: 3 }));
      expect(dark.score).toBeLessThan(BEST_PHOTOS_MIN_SCORE);
      expect(blown.score).toBeLessThan(BEST_PHOTOS_MIN_SCORE);
    });

    it('rewards sharp open-eye portraits even with soft bokeh backgrounds', async () => {
      const result = await scoreFor(
        {
          mediaKinds: ['portrait'],
          faceCount: 1,
          prominentFaceCount: 1,
          minEyesOpen: 0.92,
          minEyeSharpness: 0.78,
        },
        quality({ sharpness: 1.4 }),
      );
      expect(result.score).toBeGreaterThanOrEqual(BEST_PHOTOS_MIN_SCORE);
    });

    it('penalizes portraits with closed eyes or out-of-focus eyes below Best Photos', async () => {
      const blinked = await scoreFor({
        mediaKinds: ['portrait'],
        faceCount: 1,
        prominentFaceCount: 1,
        minEyesOpen: 0.08,
        minEyeSharpness: 0.75,
      });
      const softEyes = await scoreFor({
        mediaKinds: ['portrait'],
        faceCount: 1,
        prominentFaceCount: 1,
        minEyesOpen: 0.9,
        minEyeSharpness: 0.08,
      });
      expect(blinked.score).toBeLessThan(BEST_PHOTOS_MIN_SCORE);
      expect(softEyes.score).toBeLessThan(BEST_PHOTOS_MIN_SCORE);
      expect(blinked.metadata.portraitDefectPenalty).toBeGreaterThan(0.15);
      expect(softEyes.metadata.portraitDefectPenalty).toBeGreaterThan(0.12);
    });

    it('caps iOS screenshots, mediaKind screenshots, and OCR-heavy documents well below Best Photos', async () => {
      const iosPngScreenshot = await scoreFor({ originalFileName: 'IMG_4821.PNG', make: null, model: null });
      const kindScreenshot = await scoreFor({ mediaKinds: ['screenshot'] });
      const screenRecording = await scoreFor({ mediaKinds: ['screen-recording'] });
      const receipt = await scoreFor({ ocrBoxCount: 14, ocrCharCount: 240, prominentFaceCount: 0 });

      for (const item of [iosPngScreenshot, kindScreenshot, screenRecording, receipt]) {
        expect(item.score).toBeLessThanOrEqual(0.35);
      }
    });

    it('does not flag a sharp portrait in front of signage as a document', async () => {
      const portraitBySign = await scoreFor({
        faceCount: 1,
        prominentFaceCount: 1,
        minEyesOpen: 0.9,
        minEyeSharpness: 0.75,
        ocrBoxCount: 12,
        ocrCharCount: 180,
      });
      expect(portraitBySign.metadata.isDocument).toBe(false);
      expect(portraitBySign.score).toBeGreaterThanOrEqual(BEST_PHOTOS_MIN_SCORE);
    });

    it('caps explicitly rejected and 1-star photos even if technically sharp', async () => {
      const rejected = await scoreFor({ rating: -1 });
      const oneStar = await scoreFor({ rating: 1 });
      expect(rejected.score).toBeLessThanOrEqual(0.15);
      expect(oneStar.score).toBeLessThanOrEqual(0.35);
    });

    it('never allows curation boost to rescue a defective shot', async () => {
      const blurryFav = await scoreFor(
        { isFavorite: true, rating: 5, isEdited: true },
        quality({ sharpness: 0.3, contrast: 30 }),
      );
      expect(blurryFav.metadata.curationBoost).toBe(0);
      expect(blurryFav.score).toBeLessThan(BEST_PHOTOS_MIN_SCORE);
    });
  });

  describe('video scoring', () => {
    const videoAsset = {
      id: 'video-1',
      ownerId: 'user-1',
      type: AssetType.Video,
      status: AssetStatus.Active,
      deletedAt: null,
      visibility: AssetVisibility.Timeline,
      originalFileName: 'clip.mp4',
      width: 3840,
      height: 2160,
      previewFile: '/preview.jpg',
      faceCount: 0,
    };

    const videoJob = (durationMs: number) => ({
      id: videoAsset.id,
      ownerId: videoAsset.ownerId,
      originalPath: '/data/library/clip.mp4',
      visibility: AssetVisibility.Timeline,
      videoStream: probeStub.videoStream2160p.videoStream!,
      format: { ...probeStub.videoStream2160p.format, duration: durationMs },
    });

    it('should score a video by its best sampled frame and persist frame columns', async () => {
      assetJobRepository.getForBestPhotoScoring.mockResolvedValue(videoAsset);
      assetJobRepository.getForVideoDuplicateFrameJob.mockResolvedValue(videoJob(60_000));
      mediaRepository.transcode.mockResolvedValue(void 0);
      mediaRepository.measureImageQuality
        .mockResolvedValueOnce(quality({ sharpness: 1.5 }))
        .mockResolvedValueOnce(quality({ sharpness: 5 }))
        .mockResolvedValueOnce(quality({ sharpness: 3 }))
        .mockResolvedValueOnce(quality({ sharpness: 2 }))
        .mockResolvedValueOnce(quality({ sharpness: 1 }));

      await expect(sut.handleScore({ id: videoAsset.id })).resolves.toBe(JobStatus.Success);

      // 60s clip sampled at 10s/20s/30s/40s/50s; the sharpest frame is at 20s
      expect(mediaRepository.transcode).toHaveBeenCalledTimes(5);
      expect(bestPhotosRepository.upsertScore).toHaveBeenCalledWith(
        expect.objectContaining({
          assetId: videoAsset.id,
          ownerId: videoAsset.ownerId,
          scoreVersion: BEST_PHOTO_SCORE_VERSION,
          bestFrameTimestampMs: 20_000,
          frameScore: expect.closeTo(1, 6),
          frameMetadata: expect.objectContaining({
            durationMs: 60_000,
            sampledFrameCount: 5,
            frames: expect.arrayContaining([
              expect.objectContaining({ timestampMs: 20_000, frameScore: expect.any(Number) }),
            ]),
          }),
        }),
      );
    });

    it('should skip a video over the duration cap without extracting frames', async () => {
      assetJobRepository.getForBestPhotoScoring.mockResolvedValue(videoAsset);
      assetJobRepository.getForVideoDuplicateFrameJob.mockResolvedValue(videoJob(3_600_000));

      await expect(sut.handleScore({ id: videoAsset.id })).resolves.toBe(JobStatus.Skipped);
      expect(mediaRepository.transcode).not.toHaveBeenCalled();
      expect(bestPhotosRepository.upsertScore).not.toHaveBeenCalled();
    });

    it('should skip a video without probed metadata', async () => {
      assetJobRepository.getForBestPhotoScoring.mockResolvedValue(videoAsset);
      assetJobRepository.getForVideoDuplicateFrameJob.mockResolvedValue(void 0);

      await expect(sut.handleScore({ id: videoAsset.id })).resolves.toBe(JobStatus.Skipped);
      expect(bestPhotosRepository.upsertScore).not.toHaveBeenCalled();
    });

    it('should skip gracefully when every frame extraction fails', async () => {
      assetJobRepository.getForBestPhotoScoring.mockResolvedValue(videoAsset);
      assetJobRepository.getForVideoDuplicateFrameJob.mockResolvedValue(videoJob(60_000));
      mediaRepository.transcode.mockRejectedValue(new Error('ffmpeg failed'));

      await expect(sut.handleScore({ id: videoAsset.id })).resolves.toBe(JobStatus.Skipped);
      expect(bestPhotosRepository.upsertScore).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalled();
    });

    it('should pick the best frame among the frames that extract successfully', async () => {
      assetJobRepository.getForBestPhotoScoring.mockResolvedValue(videoAsset);
      assetJobRepository.getForVideoDuplicateFrameJob.mockResolvedValue(videoJob(60_000));
      mediaRepository.transcode
        .mockResolvedValueOnce(void 0)
        .mockRejectedValueOnce(new Error('dead zone'))
        .mockResolvedValueOnce(void 0)
        .mockResolvedValueOnce(void 0)
        .mockResolvedValueOnce(void 0);
      mediaRepository.measureImageQuality
        .mockResolvedValueOnce(quality({ sharpness: 1.5 }))
        .mockResolvedValueOnce(quality({ sharpness: 4 }))
        .mockResolvedValueOnce(quality({ sharpness: 2 }))
        .mockResolvedValueOnce(quality({ sharpness: 1 }));

      await expect(sut.handleScore({ id: videoAsset.id })).resolves.toBe(JobStatus.Success);

      // frame at 20s failed to extract; the sharpest of the rest is at 30s
      expect(bestPhotosRepository.upsertScore).toHaveBeenCalledWith(
        expect.objectContaining({
          bestFrameTimestampMs: 30_000,
          frameMetadata: expect.objectContaining({ sampledFrameCount: 5 }),
        }),
      );
      expect(logger.warn).toHaveBeenCalled();
    });
  });

  it('should queue single asset scoring jobs for a backfill', async () => {
    assetJobRepository.selectionForBestPhotosScoring.mockReturnValue([{ id: 'asset-1' }, { id: 'asset-2' }]);

    await expect(sut.handleQueueAll({ force: true })).resolves.toBe(JobStatus.Success);
    // Recalculate: every photo, each scored again
    expect(assetJobRepository.selectionForBestPhotosScoring).toHaveBeenCalledWith({ force: true });
    expect(jobRepository.queueSelection).toHaveBeenCalledWith(
      JobName.BestPhotosScore,
      assetJobRepository.selectionForBestPhotosScoring.mock.results[0].value,
      { force: true },
    );
  });

  describe('the paced scan (FL-1827)', () => {
    /** The photos the selection returns next, as one share. */
    const unscored = (...ids: string[]) =>
      assetJobRepository.selectionForBestPhotosScoring.mockReturnValue({
        execute: vitest.fn().mockResolvedValue(ids.map((id) => ({ id }))),
      } as never);

    beforeEach(() => {
      jobRepository.hasRunnableJobs.mockResolvedValue(false);
      unscored('a', 'b');
    });

    it('queues one share whatever else the library is doing (FL-2056), and walks on from its last photo', async () => {
      await expect(sut.queueNextShare()).resolves.toBe(true);
      expect(jobRepository.queue).toHaveBeenLastCalledWith({
        name: JobName.BestPhotosScoreQueueAll,
        data: { force: false, limit: 1000 },
      });
      // a photo waits for what its score reads: here search, faces and text are on
      expect(assetJobRepository.selectionForBestPhotosScoring).toHaveBeenLastCalledWith({
        ready: { search: true, faces: true, text: true },
        limit: 1000,
        after: undefined,
      });

      // the next share starts after the last photo of this one, so a photo that can't be scored holds up nothing
      unscored('c');
      await expect(sut.queueNextShare()).resolves.toBe(true);
      expect(jobRepository.queue).toHaveBeenLastCalledWith({
        name: JobName.BestPhotosScoreQueueAll,
        data: { force: false, limit: 1000, after: 'b' },
      });
    });

    it('never queues a share while the last one can still run', async () => {
      jobRepository.hasRunnableJobs.mockResolvedValue(true);
      await expect(sut.queueNextShare()).resolves.toBe(false);
      expect(jobRepository.hasRunnableJobs).toHaveBeenCalledWith(QueueName.BackgroundTask, [
        JobName.BestPhotosScore,
        JobName.BestPhotosScoreQueueAll,
      ]);
      expect(jobRepository.queue).not.toHaveBeenCalled();
    });

    it('rests an hour at the end of a pass, then starts again from the first photo', async () => {
      const now = Date.now();
      await expect(sut.queueNextShare(now)).resolves.toBe(true);
      unscored();
      await expect(sut.queueNextShare(now)).resolves.toBe(false);
      unscored('a');
      await expect(sut.queueNextShare(now + 59 * 60_000)).resolves.toBe(false);
      await expect(sut.queueNextShare(now + 61 * 60_000)).resolves.toBe(true);
      expect(assetJobRepository.selectionForBestPhotosScoring).toHaveBeenLastCalledWith(
        expect.objectContaining({ after: undefined }),
      );
    });

    it('takes a share of photos never scored and ready from its place, and scores each without force', async () => {
      assetJobRepository.selectionForBestPhotosScoring.mockReturnValue([{ id: 'c' }] as never);
      await expect(sut.handleQueueAll({ force: false, limit: 1000, after: 'b' })).resolves.toBe(JobStatus.Success);
      expect(assetJobRepository.selectionForBestPhotosScoring).toHaveBeenCalledWith({
        ready: { search: true, faces: true, text: true },
        limit: 1000,
        after: 'b',
      });
      expect(jobRepository.queueSelection).toHaveBeenCalledWith(JobName.BestPhotosScore, expect.anything(), {});
    });
  });
});
