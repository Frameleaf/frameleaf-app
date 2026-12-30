import { Injectable } from '@nestjs/common';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { JobOf } from 'src/types.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import { mapAsset } from 'src/dtos/asset-response.dto.js';
import {
  BEST_PHOTO_SCORE_VERSION,
  BestPhotoAssetResponseDto,
  BestPhotosQueryDto,
  BestPhotosResponseDto,
} from 'src/dtos/best-photos.dto.js';
import {
  AssetStatus,
  AssetType,
  AssetVisibility,
  DatabaseLock,
  FrameleafEnvironment,
  FrameleafWorker,
  JobName,
  JobStatus,
  QueueName,
  TranscodeTarget,
} from 'src/enum.js';
import { deferJobUntilDependency } from 'src/queue/dependency.js';
import { AssetJobRepository } from 'src/repositories/asset-job.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { BestPhotoScoreUpsert, BestPhotosRepository } from 'src/repositories/best-photos.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MediaRepository } from 'src/repositories/media.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { AESTHETIC_HEAD_SCORE_VERSION, getAestheticHead, scoreAesthetic } from 'src/utils/aesthetic-head.js';
import { getConfig } from 'src/utils/config.js';
import { asDateTimeString } from 'src/utils/date.js';
import { getHiddenContentQueryOptions, markHiddenByRules } from 'src/utils/hidden-content.js';
import { takeInlineQuality } from 'src/utils/inline-media-cache.js';
import { isLockedKeyUnavailable, makeWorkDirFor, withPlainCopy } from 'src/utils/locked-read.js';
import { ThumbnailConfig } from 'src/utils/media.js';
import { isFacialRecognitionEnabled, isOcrEnabled, isSmartSearchEnabled } from 'src/utils/misc.js';

type BestPhotoScoringAsset = NonNullable<Awaited<ReturnType<AssetJobRepository['getForBestPhotoScoring']>>>;
type ImageQuality = Awaited<ReturnType<MediaRepository['measureImageQuality']>>;

/** Asset row joined with best_photo_score columns. Derived from the repository
 * return type so a schema change to `asset_best_photo_score` trips the
 * compiler at `mapBestPhotoAsset`. */
type BestPhotoAssetRow = Awaited<ReturnType<BestPhotosRepository['getBestPhotos']>>['items'][number];

const clamp = (value: number, min = 0, max = 1) => Math.min(max, Math.max(min, value));

const SCREENSHOT_FILE_NAME_REGEX =
  /screen[ _-]?shot|screen[ _-]?capture|screen[ _-]?record|bildschirmfoto|bildschirmaufnahme|captura de pantalla|grabación de pantalla|capture d.[ée]cran|enregistrement de l.écran|schermafbeelding|schermata|スクリーンショット|屏幕截图|截屏|스크린샷/i;

const DOCUMENT_FILE_NAME_REGEX = /\b(scan|document|receipt|invoice)\b/i;

const isScreenshotAsset = (
  asset: Pick<BestPhotoScoringAsset, 'originalFileName' | 'make' | 'model' | 'mediaKinds' | 'faceCount'>,
) => {
  const kinds = asset.mediaKinds ?? [];
  if (kinds.includes('screenshot') || kinds.includes('screen-recording')) {
    return true;
  }
  if (SCREENSHOT_FILE_NAME_REGEX.test(asset.originalFileName)) {
    return true;
  }
  // iOS and desktop tools save screenshots/graphics as camera-less PNGs (matches `isScreenshotAsset` in database.ts;
  // leaves camera-less PNG portraits with faces alone, matching Tidy Up's rule).
  const isPng = /\.png$/i.test(asset.originalFileName);
  const hasCamera = Boolean(asset.make?.trim() || asset.model?.trim());
  return isPng && !hasCamera && (asset.faceCount ?? 0) === 0;
};

const isDocumentAsset = (
  asset: Pick<BestPhotoScoringAsset, 'originalFileName' | 'ocrBoxCount' | 'ocrCharCount' | 'prominentFaceCount'>,
) => {
  if (DOCUMENT_FILE_NAME_REGEX.test(asset.originalFileName)) {
    return true;
  }
  const prominentFaces = asset.prominentFaceCount ?? 0;
  if (prominentFaces > 0) {
    return false;
  }
  const ocrBoxes = asset.ocrBoxCount ?? 0;
  const ocrChars = asset.ocrCharCount ?? 0;
  return ocrBoxes >= 10 || ocrChars >= 150;
};

// Subject bump for recognizable people: up to two prominent faces count, so a crowd
// shot does not outrank a portrait. A photo with no faces can still reach
// BEST_PHOTOS_MIN_SCORE on aesthetics and optical quality alone.
const FACE_COUNT_CAP = 2;
const PER_FACE_WEIGHT = 0.15;
const CLOSED_EYES_THRESHOLD = 0.35;
const SOFT_EYES_THRESHOLD = 0.25;
const NON_PHOTO_SCORE_CAP = 0.35;
const REJECTED_SCORE_CAP = 0.15;
const ONE_STAR_SCORE_CAP = 0.35;
const TWO_STAR_SCORE_CAP = 0.65;

/**
 * Optical photo quality 0–1 from the preview's statistics (exposure, contrast, entropy, sharpness).
 * Sharpness saturates at 4.5 (rather than 6.0) so high-ISO noise, dense foliage, and sharp text do not
 * outrank clean photographs; when a prominent sharp-eyed portrait is detected, eye sharpness protects
 * shallow-depth-of-field bokeh from being penalized.
 */
const opticalQualityOf = (
  { mean, contrast, entropy, sharpness }: ImageQuality,
  sharpPortraitEyeSharpness: number | null = null,
) => {
  const rawSharpness = clamp((sharpness - 0.7) / 3.8);
  const sharpnessScore =
    sharpPortraitEyeSharpness !== null
      ? Math.max(clamp((sharpness - 0.5) / 2.5), sharpPortraitEyeSharpness)
      : rawSharpness;
  const exposureScore = clamp(1 - Math.max(0, Math.abs(mean - 120) - 45) / 60);
  const contrastScore = clamp((contrast - 15) / 45);
  const entropyScore = clamp((entropy - 4) / 3.2);
  return 0.4 * sharpnessScore + 0.25 * exposureScore + 0.2 * contrastScore + 0.15 * entropyScore;
};

/** Penalty for severe optical defects (blur, pitch black, blown highlights, flat/blank frames). */
const opticalDefectPenaltyOf = ({ mean, contrast, entropy, sharpness }: ImageQuality, hasSharpPortrait: boolean) => {
  const blurPenalty = !hasSharpPortrait && sharpness < 1 ? clamp((1 - sharpness) / 0.8) * 0.35 : 0;
  const darkPenalty = mean < 35 ? clamp((35 - mean) / 25) * 0.3 : 0;
  const blownPenalty = mean > 225 ? clamp((mean - 225) / 25) * 0.3 : 0;
  const flatPenalty =
    contrast < 14 || entropy < 3.5 ? Math.max(clamp((14 - contrast) / 14), clamp((3.5 - entropy) / 3.5)) * 0.3 : 0;
  return Math.min(0.55, blurPenalty + darkPenalty + blownPenalty + flatPenalty);
};

// Video frame sampling. Videos are scored by extracting a handful of frames
// (via the same ffmpeg thumbnail path used for video previews) and running
// each through the image scorer. The best frame supplies the score and is
// recorded (bestFrameTimestampMs / frameScore / frameMetadata) so clients can
// seek the player or preview to the best moment.
const VIDEO_FRAME_SAMPLE_COUNT = 5;
// Per-video cost ceiling. Each sampled frame is one ffmpeg seek + single-frame
// decode. Media-health bounds its ffmpeg probes at 120 seconds; five frame
// extractions from a <= 15-minute file stay comfortably inside that budget,
// while hour-long screen recordings and dashcam footage are skipped rather
// than monopolizing the background queue.
const VIDEO_SCORE_MAX_DURATION_SECONDS = 15 * 60;

/**
 * FL-1827 (owner, 2026-11-26): the paced scan. It walks the library in id order a share at a time, the next share
 * only once the last one is done and no sooner than a minute after, so scoring never piles up behind an import. A
 * pass that reaches the end rests an hour, then starts again from the first photo: a photo that can't be scored (a
 * very long video, a damaged preview, a Locked photo waiting for its key) is tried once a pass, not every minute,
 * and holds up nothing behind it.
 */
const BEST_PHOTOS_SHARE = 1000;
const BEST_PHOTOS_TICK_MS = 60 * 1000;
const BEST_PHOTOS_PASS_REST_MS = 60 * 60 * 1000;

/** FL-978: sigmoid(head(embedding)) for the visual search model that made the embedding, or null. */
type LearnedAesthetic = { score: number; modelName: string };

@Injectable()
export class BestPhotosService {
  private readonly modelsWithoutHead = new Set<string>();
  private timer?: NodeJS.Timeout;
  private restUntil = 0;
  /** The scan's place in the library: the last photo of the last share. */
  private after?: string;
  private lock = false;

  constructor(
    private logger: LoggingRepository,
    private assetJobRepository: AssetJobRepository,
    private bestPhotosRepository: BestPhotosRepository,
    private jobRepository: JobRepository,
    private mediaRepository: MediaRepository,
    private configRepository: ConfigRepository,
    private systemMetadataRepository: SystemMetadataRepository,
    private databaseRepository: DatabaseRepository,
    private assetRepository: AssetRepository,
  ) {
    this.logger.setContext(BestPhotosService.name);
  }

  async getBestPhotos(auth: AuthDto, dto: BestPhotosQueryDto): Promise<BestPhotosResponseDto> {
    const { hasNextPage, items, total } = await this.bestPhotosRepository.getBestPhotos({
      ...getHiddenContentQueryOptions(auth),
      ownerId: auth.user.id,
      limit: dto.limit,
      page: dto.page,
      minScore: dto.minScore,
      includeArchived: dto.includeArchived,
    });

    const assets = items.map((asset) => this.mapBestPhotoAsset(auth, asset));
    await markHiddenByRules(auth, assets, (ids, query) => this.assetRepository.getHiddenContentAssetIds(ids, query));
    return {
      total,
      count: items.length,
      items: assets,
      nextPage: hasNextPage ? String(dto.page + 1) : null,
    };
  }

  @OnEvent({ name: 'ConfigInit', workers: [FrameleafWorker.Microservices] })
  onConfigInit() {
    // E2E servers are never scored in the background: a test that needs no scores must find none (as quiet hours
    // never hold work there)
    if (this.configRepository.getEnv().environment === FrameleafEnvironment.Testing) {
      return;
    }
    clearInterval(this.timer);
    this.timer = setInterval(() => {
      this.tick().catch((error: unknown) =>
        this.logger.warn(`Best Photos could not look for photos to score: ${error}`),
      );
    }, BEST_PHOTOS_TICK_MS);
  }

  @OnEvent({ name: 'AppShutdown' })
  onShutdown() {
    clearInterval(this.timer);
  }

  /** What a photo's score reads besides its preview, with the features that make it switched on. */
  private async inputs() {
    const { machineLearning } = await getConfig(
      { configRepo: this.configRepository, metadataRepo: this.systemMetadataRepository, logger: this.logger },
      { withCache: true },
    );
    return {
      search: isSmartSearchEnabled(machineLearning),
      faces: isFacialRecognitionEnabled(machineLearning),
      text: isOcrEnabled(machineLearning),
    };
  }

  /** One worker runs the scan: the one that holds the lock, taken again on every tick until one has it. */
  private async tick() {
    this.lock ||= await this.databaseRepository.tryLock(DatabaseLock.BestPhotosScan);
    if (this.lock) {
      await this.queueNextShare();
    }
  }

  /**
   * FL-1827: the paced scan's step. A share is queued only when the last share is done. Each photo waits for its own
   * metadata, preview, search and faces (`selectionForBestPhotosScoring`). FL-2056: not for the whole library to be
   * idle: on a library in use (people's thumbnails, sidecar writes, palettes) that never came, and nothing filled.
   * Returns whether a share was queued.
   * ponytail: the place and the rest are kept in memory; a restart starts the pass again from the first photo,
   * which only looks again at what a pass would anyway.
   */
  async queueNextShare(now = Date.now()): Promise<boolean> {
    if (now < this.restUntil) {
      return false;
    }
    const scoring = [JobName.BestPhotosScore, JobName.BestPhotosScoreQueueAll];
    if (await this.jobRepository.hasRunnableJobs(QueueName.BackgroundTask, scoring)) {
      return false;
    }
    const after = this.after;
    const share = await this.assetJobRepository
      .selectionForBestPhotosScoring({ ready: await this.inputs(), limit: BEST_PHOTOS_SHARE, after })
      .execute();
    const last = share.at(-1);
    if (!last) {
      // the end of the pass: the next one starts from the first photo, after a rest
      this.after = undefined;
      this.restUntil = now + BEST_PHOTOS_PASS_REST_MS;
      return false;
    }
    await this.jobRepository.queue({
      name: JobName.BestPhotosScoreQueueAll,
      data: { force: false, limit: BEST_PHOTOS_SHARE, ...(after && { after }) },
    });
    this.after = last.id;
    return true;
  }

  @OnJob({ name: JobName.BestPhotosScoreQueueAll, queue: QueueName.BackgroundTask })
  async handleQueueAll({ force, limit, after }: JobOf<JobName.BestPhotosScoreQueueAll>): Promise<JobStatus> {
    // Recalculate (`force`) scores every photo again; the scan takes a share of those never scored and ready
    await this.jobRepository.queueSelection(
      JobName.BestPhotosScore,
      this.assetJobRepository.selectionForBestPhotosScoring(
        force ? { force } : { ready: await this.inputs(), limit, after },
      ),
      force ? { force: true } : {},
    );
    return JobStatus.Success;
  }

  @OnJob({ name: JobName.BestPhotosScore, queue: QueueName.BackgroundTask })
  async handleScore({ id, force }: JobOf<JobName.BestPhotosScore>): Promise<JobStatus> {
    await this.jobRepository.guardAssetSource(id);
    const asset = await this.assetJobRepository.getForBestPhotoScoring(id);
    if (!asset || !this.isEligible(asset)) {
      return JobStatus.Skipped;
    }
    // FL-1827: scored once. Only Recalculate scores a photo again
    if (asset.scored && !force) {
      return JobStatus.Skipped;
    }

    if (!asset.previewFile) {
      // like search and faces: once this run's thumbnail step ended without a preview, none is coming
      if (await this.jobRepository.previewMayArrive(id)) deferJobUntilDependency('source-unavailable');
      this.logger.warn(`Skipping Best Photos scoring for asset ${id}: preview file is missing`);
      return JobStatus.Skipped;
    }

    try {
      const upsert =
        asset.type === AssetType.Video ? await this.scoreVideoAsset(asset) : await this.scoreImageAsset(asset);
      if (!upsert) {
        return JobStatus.Skipped;
      }

      await this.bestPhotosRepository.upsertScore(upsert);
      return JobStatus.Success;
    } catch (error: any) {
      if (isLockedKeyUnavailable(error)) {
        // FL-721: an encrypted Locked file waits for its owner's key; the job is deferred, not failed
        throw error;
      }
      this.logger.warn(`Failed to score Best Photos asset ${id}: ${error.message || error}`);
      return JobStatus.Failed;
    }
  }

  private isEligible(asset: BestPhotoScoringAsset) {
    return (
      (asset.type === AssetType.Image || asset.type === AssetType.Video) &&
      asset.status === AssetStatus.Active &&
      asset.deletedAt === null &&
      (asset.visibility === AssetVisibility.Timeline || asset.visibility === AssetVisibility.Archive)
    );
  }

  private async scoreImageAsset(asset: BestPhotoScoringAsset): Promise<BestPhotoScoreUpsert> {
    // Reuse optical stats already computed during thumbnail generation when available, avoiding a second Sharp decode.
    const quality =
      takeInlineQuality(asset.id) ??
      // FL-721: an encrypted Locked preview is read through a plain copy
      (await withPlainCopy(asset.previewFile!, (path) => this.mediaRepository.measureImageQuality(path)));
    return this.buildScoreUpsert(asset, quality, asset.width, asset.height, await this.learnedAesthetic(asset));
  }

  /** FL-978: the learned aesthetic score; null keeps version 1 (no embedding yet, or no head for the model). */
  private async learnedAesthetic(asset: BestPhotoScoringAsset): Promise<LearnedAesthetic | null> {
    if (!asset.embedding) {
      return null;
    }
    const { machineLearning } = await getConfig(
      { configRepo: this.configRepository, metadataRepo: this.systemMetadataRepository, logger: this.logger },
      { withCache: true },
    );
    const modelName = machineLearning.clip.modelName;
    const head = getAestheticHead(modelName);
    if (!head && !this.modelsWithoutHead.has(modelName)) {
      this.modelsWithoutHead.add(modelName);
      this.logger.log(`Visual search model ${modelName} has no learned aesthetic head; Best Photos keeps version 1`);
    }
    const score = head && scoreAesthetic(head, JSON.parse(asset.embedding) as number[]);
    return score === null ? null : { score, modelName };
  }

  /** Samples frames across the video, scores each with the image scorer, and
   * records the best frame. Returns null (job skipped) when the video has no
   * probe data, is over the duration cap, or no frame could be extracted. */
  private async scoreVideoAsset(asset: BestPhotoScoringAsset): Promise<BestPhotoScoreUpsert | null> {
    // Reuse the video-duplicate frame query: it returns exactly the metadata
    // frame extraction needs (originalPath + probed videoStream/format).
    const video = await this.assetJobRepository.getForVideoDuplicateFrameJob(asset.id);
    if (!video) {
      this.logger.debug(`Skipping Best Photos video scoring for asset ${asset.id}: missing video metadata`);
      return null;
    }

    const durationSeconds = video.format.duration / 1000;
    if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
      this.logger.debug(`Skipping Best Photos video scoring for asset ${asset.id}: unknown duration`);
      return null;
    }

    if (durationSeconds > VIDEO_SCORE_MAX_DURATION_SECONDS) {
      this.logger.debug(
        `Skipping Best Photos video scoring for asset ${asset.id}: duration ${Math.round(durationSeconds)}s exceeds the ${VIDEO_SCORE_MAX_DURATION_SECONDS}s cap`,
      );
      return null;
    }

    const timestamps = this.getVideoFrameSampleTimestamps(durationSeconds);
    if (timestamps.length === 0) {
      return null;
    }

    const config = await getConfig(
      { configRepo: this.configRepository, metadataRepo: this.systemMetadataRepository, logger: this.logger },
      { withCache: true },
    );
    const thumbnailConfig = { ...config.ffmpeg, targetResolution: config.image.preview.size.toString() };

    // FL-721: an encrypted Locked video is read through a plain copy
    return withPlainCopy(video.originalPath, (originalPath) =>
      this.scoreVideoFrames(asset, { ...video, originalPath }, timestamps, thumbnailConfig),
    );
  }

  private async scoreVideoFrames(
    asset: BestPhotoScoringAsset,
    video: NonNullable<Awaited<ReturnType<AssetJobRepository['getForVideoDuplicateFrameJob']>>>,
    timestamps: number[],
    thumbnailConfig: Parameters<typeof ThumbnailConfig.create>[0],
  ): Promise<BestPhotoScoreUpsert | null> {
    let best: { timestamp: number; quality: ImageQuality; frameScore: number } | null = null;
    const sampledFrames: Array<{ timestampMs: number; frameScore: number }> = [];
    // FL-721 M6: frames of an encrypted video (a plain copy) stay in the RAM-backed Locked folder
    const tempDir = await makeWorkDirFor(video.originalPath, 'best-photos');
    try {
      for (const [index, timestamp] of timestamps.entries()) {
        const framePath = path.join(tempDir, `frame_${index}.jpeg`);
        try {
          const command = ThumbnailConfig.create(thumbnailConfig, timestamp).getCommand(
            TranscodeTarget.Video,
            video.videoStream,
            undefined,
            video.format,
          );
          await this.mediaRepository.transcode(video.originalPath, framePath, command);
          const quality = await this.mediaRepository.measureImageQuality(framePath);
          const frameScore = opticalQualityOf(quality);
          sampledFrames.push({ timestampMs: Math.round(timestamp * 1000), frameScore });
          if (!best || frameScore > best.frameScore) {
            best = { timestamp, quality, frameScore };
          }
        } catch (error: any) {
          // A frame can fail to extract when its start_time lands in the
          // sparse-keyframe dead zone near EOF. Skip just that frame.
          this.logger.warn(
            `Could not score Best Photos video frame for asset ${asset.id} at ${timestamp}s: ${error?.message ?? error}`,
          );
        }
      }
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }

    if (!best) {
      this.logger.warn(`Skipping Best Photos video scoring for asset ${asset.id}: no frame could be extracted`);
      return null;
    }

    const upsert = this.buildScoreUpsert(
      asset,
      best.quality,
      asset.width ?? video.videoStream.width,
      asset.height ?? video.videoStream.height,
      await this.learnedAesthetic(asset),
    );

    return {
      ...upsert,
      bestFrameTimestampMs: Math.round(best.timestamp * 1000),
      frameScore: best.frameScore,
      frameMetadata: {
        durationMs: video.format.duration,
        sampledFrameCount: timestamps.length,
        frames: sampledFrames,
      },
    };
  }

  /** Evenly spread sample points, avoiding the sparse-keyframe dead zone near
   * the end of the file (see the video thumbnail candidate logic in
   * media.service for the same tail reservation). */
  private getVideoFrameSampleTimestamps(durationSeconds: number): number[] {
    const tail = Math.min(Math.max(durationSeconds * 0.1, 0.5), 5);
    const latest = Math.max(durationSeconds - tail, 0);

    return [
      ...new Set(
        Array.from({ length: VIDEO_FRAME_SAMPLE_COUNT }, (_, index) => {
          const timestamp = (durationSeconds * (index + 1)) / (VIDEO_FRAME_SAMPLE_COUNT + 1);
          return Number(Math.min(timestamp, latest).toFixed(3));
        }),
      ),
    ].filter((timestamp) => Number.isFinite(timestamp) && timestamp > 0);
  }

  private buildScoreUpsert(
    asset: BestPhotoScoringAsset,
    quality: ImageQuality,
    width: number | null,
    height: number | null,
    learned: LearnedAesthetic | null = null,
  ): BestPhotoScoreUpsert {
    const { thumbnailScore } = quality;
    const mediaKinds = asset.mediaKinds ?? [];
    const faceCount = asset.faceCount ?? 0;
    const prominentFaceCount = asset.prominentFaceCount ?? 0;
    const minEyesOpen = asset.minEyesOpen ?? null;
    const minEyeSharpness = asset.minEyeSharpness ?? null;
    const ocrBoxCount = asset.ocrBoxCount ?? 0;
    const ocrCharCount = asset.ocrCharCount ?? 0;
    const rating = asset.rating ?? null;

    const isScreenshot = isScreenshotAsset(asset);
    const isDocument = isDocumentAsset(asset);
    const hasModerateText = prominentFaceCount === 0 && !isDocument && (ocrBoxCount >= 6 || ocrCharCount >= 80);
    const screenshotPenalty = isScreenshot || isDocument ? 0.25 : hasModerateText ? 0.1 : 0;

    const hasSharpPortrait =
      (prominentFaceCount > 0 || mediaKinds.includes('portrait')) &&
      minEyeSharpness !== null &&
      minEyeSharpness >= 0.45 &&
      (minEyesOpen === null || minEyesOpen >= CLOSED_EYES_THRESHOLD);

    const opticalQuality = opticalQualityOf(quality, hasSharpPortrait ? minEyeSharpness : null);
    const opticalDefectPenalty = opticalDefectPenaltyOf(quality, hasSharpPortrait);

    const pixels = Math.max(0, (width ?? 0) * (height ?? 0));
    const tinyPenalty = pixels > 0 && pixels < 500_000 ? 0.2 : 0;

    // technicalScore keeps its version 1 formula: Tidy up's "Accidental shots" cutoffs (0.1–0.22) are set
    // against it, and it only falls that low for black, blank or tiny frames.
    const normalizedThumbnailScore = clamp((thumbnailScore + 40) / 220);
    const technicalScore = clamp(
      normalizedThumbnailScore * 0.75 + clamp((Math.sqrt(pixels) - 700) / 3300) * 0.25 - tinyPenalty,
    );

    // 8 MP and up counts as full resolution: a 12 MP phone photo is not a lesser photo than a 24 MP one.
    const resolutionScore = clamp((Math.sqrt(pixels) - 700) / 2100);

    // Eye-aware and framing-aware subject score.
    let subjectBase = 0.65;
    let portraitDefectPenalty = 0;
    if (faceCount > 0) {
      const effectiveFaces = prominentFaceCount > 0 ? Math.min(prominentFaceCount, FACE_COUNT_CAP) : 0;
      subjectBase = effectiveFaces > 0 ? 0.65 + effectiveFaces * PER_FACE_WEIGHT : 0.68;

      if (minEyesOpen !== null) {
        if (minEyesOpen < CLOSED_EYES_THRESHOLD) {
          const blinkSeverity = clamp((CLOSED_EYES_THRESHOLD - minEyesOpen) / CLOSED_EYES_THRESHOLD);
          subjectBase -= 0.45 * blinkSeverity;
          portraitDefectPenalty = Math.max(portraitDefectPenalty, 0.22 * Math.max(0.65, blinkSeverity));
        } else if (minEyesOpen < 0.6) {
          subjectBase -= 0.1;
        } else if (minEyesOpen >= 0.7) {
          subjectBase += 0.05;
        }
      }

      if (minEyeSharpness !== null) {
        if (minEyeSharpness < SOFT_EYES_THRESHOLD) {
          const softSeverity = clamp((SOFT_EYES_THRESHOLD - minEyeSharpness) / SOFT_EYES_THRESHOLD);
          subjectBase -= 0.35 * softSeverity;
          portraitDefectPenalty = Math.max(portraitDefectPenalty, 0.2 * Math.max(0.65, softSeverity));
        } else if (minEyeSharpness >= 0.55) {
          subjectBase += 0.08;
        }
      }

      if (mediaKinds.includes('portrait') && portraitDefectPenalty === 0) {
        subjectBase += 0.05;
      }
    } else if (mediaKinds.includes('panorama') || mediaKinds.includes('long-exposure')) {
      subjectBase += 0.05;
    }

    const subjectScore = clamp(subjectBase - screenshotPenalty);
    const aestheticScore = clamp((learned?.score ?? opticalQuality) - screenshotPenalty);
    const diversityScore = 0.5;

    // Subtle craft & user-curation boost only for technically sound, non-junk photos so Best Photos remains
    // a discovery surface rather than a duplicate of Favourites.
    let curationBoost = 0;
    if (!isScreenshot && !isDocument && opticalDefectPenalty === 0 && portraitDefectPenalty === 0) {
      if (rating === 5) curationBoost += 0.04;
      else if (rating === 4) curationBoost += 0.02;
      if (asset.isFavorite) curationBoost += 0.02;
      if (asset.isEdited) curationBoost += 0.015;
      curationBoost = Math.min(0.06, curationBoost);
    }

    let score = clamp(
      0.7 * aestheticScore +
        0.12 * opticalQuality +
        0.08 * resolutionScore +
        0.1 * subjectScore +
        curationBoost -
        tinyPenalty -
        opticalDefectPenalty -
        portraitDefectPenalty,
    );

    if (isScreenshot || isDocument) {
      score = Math.min(score, NON_PHOTO_SCORE_CAP);
    }
    if (rating !== null && rating < 0) {
      score = Math.min(score, REJECTED_SCORE_CAP);
    } else if (rating === 1) {
      score = Math.min(score, ONE_STAR_SCORE_CAP);
    } else if (rating === 2) {
      score = Math.min(score, TWO_STAR_SCORE_CAP);
    }

    return {
      assetId: asset.id,
      ownerId: asset.ownerId,
      score,
      aestheticScore,
      technicalScore,
      subjectScore,
      diversityScore,
      scoreVersion: BEST_PHOTO_SCORE_VERSION,
      computedAt: new Date(),
      metadata: {
        thumbnailScore,
        normalizedThumbnailScore,
        imageQuality: opticalQuality,
        opticalQuality,
        opticalDefectPenalty,
        portraitDefectPenalty,
        curationBoost,
        brightness: quality.mean,
        contrast: quality.contrast,
        entropy: quality.entropy,
        sharpness: quality.sharpness,
        resolutionScore,
        pixels,
        faceCount,
        prominentFaceCount,
        minEyesOpen,
        minEyeSharpness,
        ocrBoxCount,
        ocrCharCount,
        isScreenshot,
        isDocument,
        screenshotPenalty,
        tinyPenalty,
        aestheticScoreVersion: learned ? AESTHETIC_HEAD_SCORE_VERSION : 1,
        aestheticModel: learned?.modelName ?? null,
        learnedAestheticScore: learned?.score ?? null,
      },
      // Video scoring fills these in (see scoreVideoAsset); images have no frames.
      bestFrameTimestampMs: null,
      frameScore: null,
      frameMetadata: null,
    };
  }

  private mapBestPhotoAsset(auth: AuthDto, asset: BestPhotoAssetRow): BestPhotoAssetResponseDto {
    return {
      ...mapAsset(asset, { auth }),
      bestPhotoScore: {
        score: asset.bestPhotoScore,
        aestheticScore: asset.bestPhotoAestheticScore,
        aestheticScoreVersion: asset.bestPhotoMetadata?.aestheticScoreVersion === AESTHETIC_HEAD_SCORE_VERSION ? 2 : 1,
        technicalScore: asset.bestPhotoTechnicalScore,
        subjectScore: asset.bestPhotoSubjectScore,
        diversityScore: asset.bestPhotoDiversityScore,
        scoreVersion: asset.bestPhotoScoreVersion,
        computedAt: asDateTimeString(asset.bestPhotoComputedAt),
        metadata: asset.bestPhotoMetadata,
        bestFrameTimestampMs: asset.bestPhotoBestFrameTimestampMs,
        frameScore: asset.bestPhotoFrameScore,
        frameMetadata: asset.bestPhotoFrameMetadata,
      },
    };
  }
}
