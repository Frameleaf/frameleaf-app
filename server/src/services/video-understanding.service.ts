import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { SystemConfig } from 'src/config.js';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { JobDependencyReason } from 'src/queue/types.js';
import type { ArgOf } from 'src/repositories/event.repository.js';
import type { MachineLearningRepository, MlSelection } from 'src/repositories/machine-learning.repository.js';
import type { VideoMomentSourceRow } from 'src/repositories/video-moment.repository.js';
import type { JobOf } from 'src/types.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import {
  PersonVideoAppearancesQueryDto,
  PersonVideoAppearancesResponseDto,
  VideoChapterDto,
  VideoChapterUpdateDto,
  VideoFaceNameDto,
  VideoFaceNameResponseDto,
  VideoSceneSearchQueryDto,
  VideoSceneSearchResponseDto,
  VideoUnderstandingResponseDto,
} from 'src/dtos/video-understanding.dto.js';
import {
  AssetStatus,
  AssetType,
  AssetVisibility,
  FrameleafWorker,
  JobName,
  JobStatus,
  MlWorkload,
  Permission,
  QueueName,
  TranscodeTarget,
  VideoUnderstandingState,
} from 'src/enum.js';
import { advanceJobProgress, jobSignal, queueExecution } from 'src/queue/context.js';
import { JobDependencyUnavailable } from 'src/queue/dependency.js';
import { AssetOriginField } from 'src/repositories/partner-origin.repository.js';
import { VideoMomentRepository } from 'src/repositories/video-moment.repository.js';
import {
  VideoChapter,
  VideoFace,
  VideoUnderstandingRepository,
  VideoUnderstandingRow,
  VideoUnderstandingScope,
} from 'src/repositories/video-understanding.repository.js';
import { BaseService } from 'src/services/base.service.js';
import { ImageDescriptionPromptAssembler } from 'src/services/prompt-assembler.service.js';
import { requireAccess } from 'src/utils/access.js';
import { cloudDescriptionDestination } from 'src/utils/cloud-description-batch.js';
import { sourceFingerprint } from 'src/utils/enrichment-plan.js';
import { getHiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import { deferForLockedKey, makeWorkDirFor, withPlainCopy } from 'src/utils/locked-read.js';
import { getLockedOwnerId } from 'src/utils/locked.js';
import { ThumbnailConfig } from 'src/utils/media.js';
import {
  isFacialRecognitionEnabled,
  isImageDescriptionEnabled,
  isSmartSearchEnabled,
  isVideoUnderstandingEnabled,
} from 'src/utils/misc.js';
import {
  FILMSTRIP_SINGLE_PASS_MAX_MS,
  getFilmstripCardDecode,
  getFilmstripFrameCommand,
  getFilmstripPassCommand,
} from 'src/utils/studio-media.js';
import {
  CHAPTER_MIN_VIDEO_MS,
  ReadCoverage,
  SCENE_FRAME_HEIGHT,
  TimeRange,
  carryRenamedTitles,
  centroid,
  collapseAppearances,
  cosineDistance,
  createFaceClusterer,
  evenTimes,
  faceSampleTimes,
  isReadCurrent,
  parseEmbedding,
  planChapters,
  readVersion,
  sceneFrameCount,
  titleFromCaption,
  uuidV7Floor,
} from 'src/utils/video-understanding.js';

/** Scene frames sent per CLIP request. */
const CLIP_BATCH = 16;
/** Faces matched per statement after a naming, and the most statements one naming runs. */
const REMATCH_BATCH = 500;
const REMATCH_MAX_BATCHES = 20;
/** How long the library's video counts on lists are reused. */
const LIBRARY_COUNTS_TTL_MS = 60_000;

type LibraryCounts = { total: number; remaining: number };
/** Share of the progress bar the scene pass takes; the rest goes chapter by chapter. */
const SCENE_PASS_SHARE = 0.25;

const DONE = new Set<string>([VideoUnderstandingState.Ready, VideoUnderstandingState.Short]);

class ReadFailure extends Error {
  constructor(
    readonly reason: 'unreadable' | 'model-error',
    message: string,
  ) {
    super(message);
  }
}

/** Refusals that last until someone changes something, so waiting for them would read the video again and again. */
const LASTING_REFUSALS = new Set<string | undefined>([
  'destination-consent',
  'destination-budget',
  'destination-configuration',
]);

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

const isEligible = (source: Pick<VideoMomentSourceRow, 'status' | 'deletedAt' | 'visibility'>) =>
  source.status === AssetStatus.Active && source.deletedAt === null && source.visibility !== AssetVisibility.Hidden;

const isEnabled = (config: Pick<SystemConfig, 'machineLearning'>) =>
  isVideoUnderstandingEnabled(config.machineLearning);

/** What reading a video looks for with these settings. */
const coverageOf = ({ machineLearning }: Pick<SystemConfig, 'machineLearning'>): ReadCoverage => ({
  chapters: isSmartSearchEnabled(machineLearning),
  captions: isSmartSearchEnabled(machineLearning) && isImageDescriptionEnabled(machineLearning),
  faces: isFacialRecognitionEnabled(machineLearning),
});

/** Where faces were looked for: chapter frames when the video has chapters, else every 10 seconds. */
const faceSampleTimesFor = (durationMs: number, chapters: Pick<VideoChapter, 'frameMs'>[]) =>
  chapters.length > 0 ? chapters.map(({ frameMs }) => frameMs) : faceSampleTimes(durationMs);

/**
 * FL-1022 / FL-1044: Frameleaf reads videos in the background, one at a time on the video queue, and only
 * while "Read videos" is on. Per video it samples, never decodes every frame: for a video of two minutes or
 * more, about one small frame every three seconds (at most 120, one ffmpeg pass like the filmstrip) is
 * CLIP-encoded and cut into scene chapters where neighbouring frames jump; each chapter's middle frame is
 * captioned and looked at for faces. Shorter videos are looked at for faces every ten seconds. Faces match
 * the owner's people with the owner's recognition threshold; the rest are grouped so they can be named.
 * What is found is written as it goes, so a video being read already shows what was found so far.
 */
@Injectable()
export class VideoUnderstandingService extends BaseService {
  @Inject(VideoUnderstandingRepository)
  private videoUnderstandingRepository!: VideoUnderstandingRepository;

  @Inject(VideoMomentRepository)
  private videoMomentRepository!: VideoMomentRepository;

  private readonly promptAssembler = new ImageDescriptionPromptAssembler();
  private readonly libraryCounts = new Map<string, { expiresAt: number; counts: Promise<LibraryCounts> }>();

  /* ------------------------------------------------------------------ */
  /* Queueing                                                            */
  /* ------------------------------------------------------------------ */

  /** A new or changed video is read (a read from the same original is skipped by the job). */
  @OnEvent({ name: 'AssetMetadataExtracted', workers: [FrameleafWorker.Microservices] })
  async onAssetMetadataExtracted({ assetId }: ArgOf<'AssetMetadataExtracted'>) {
    if (!isEnabled(await this.getConfig({ withCache: true }))) {
      return;
    }
    const asset = await this.videoUnderstandingRepository.getAsset(assetId);
    if (asset?.type === AssetType.Video) {
      await this.jobRepository.queue({ name: JobName.VideoUnderstanding, data: { id: assetId } });
    }
  }

  /**
   * Switching it on starts reading the library (under quiet hours, like the other heavy work), and so does
   * switching on a part it uses: faces, scenes or captions.
   */
  @OnEvent({ name: 'ConfigUpdate', workers: [FrameleafWorker.Microservices], server: true })
  async onConfigUpdate({ oldConfig, newConfig }: ArgOf<'ConfigUpdate'>) {
    if (!isEnabled(newConfig)) {
      return;
    }
    const [before, after] = [coverageOf(oldConfig), coverageOf(newConfig)];
    if (
      !isEnabled(oldConfig) ||
      (['chapters', 'captions', 'faces'] as const).some((part) => after[part] && !before[part])
    ) {
      await this.jobRepository.queue({ name: JobName.VideoUnderstandingQueueAll, data: {} });
    }
  }

  @OnJob({ name: JobName.VideoUnderstandingQueueAll, queue: QueueName.VideoDuplicateDetection })
  async handleQueueAll({ force }: JobOf<JobName.VideoUnderstandingQueueAll> = {}): Promise<JobStatus> {
    const config = await this.getConfig({ withCache: false });
    if (!isEnabled(config)) {
      return JobStatus.Skipped;
    }
    await this.jobRepository.queueSelection(
      JobName.VideoUnderstanding,
      this.videoUnderstandingRepository.selectionForQueueAll(force, coverageOf(config)),
      force ? { force } : {},
    );
    return JobStatus.Success;
  }

  /* ------------------------------------------------------------------ */
  /* Reading one video                                                   */
  /* ------------------------------------------------------------------ */

  @OnJob({ name: JobName.VideoUnderstanding, queue: QueueName.VideoDuplicateDetection })
  async handleVideoUnderstanding({ id, force }: JobOf<JobName.VideoUnderstanding>): Promise<JobStatus> {
    const config = await this.getConfig({ withCache: true });
    if (!isEnabled(config)) {
      return JobStatus.Skipped;
    }

    // taken before the original is looked at: a file replaced from here on is newer than this read
    const readAt = new Date();
    const source = await this.videoMomentRepository.getVideoSource(id);
    if (!source || !isEligible(source)) {
      return JobStatus.Skipped;
    }
    const durationMs = Math.round(Number(source.format.duration ?? source.duration ?? 0));
    const fingerprint = sourceFingerprint(source);
    const existing = await this.videoUnderstandingRepository.getState(id);
    const sameSource = existing?.sourceFingerprint === fingerprint;
    const long = durationMs >= CHAPTER_MIN_VIDEO_MS;
    const wanted = coverageOf(config);
    if (!force && existing && DONE.has(existing.state) && sameSource && isReadCurrent(existing.version, wanted)) {
      // checked against the original as it is now, so the nightly selection leaves it alone until it changes again
      await this.videoUnderstandingRepository.setState(id, { readAt });
      return JobStatus.Skipped;
    }

    const { since, renamed } = await this.videoUnderstandingRepository.startRead(id, {
      durationMs,
      // a short video gets no chapters whatever is switched on
      version: readVersion({ ...wanted, chapters: wanted.chapters || !long, captions: wanted.captions || !long }),
    });
    // a part that is switched off is not looked for, so what an earlier read (and the owner) left of it stays
    const keep = { chapters: sameSource && long && !wanted.chapters, faces: sameSource && !wanted.faces };
    const keepCaptions = sameSource && !wanted.captions;
    try {
      if (!Number.isFinite(durationMs) || durationMs <= 0) {
        throw new ReadFailure('unreadable', 'The video has no length');
      }
      const state = await withPlainCopy(source.originalPath, (path) =>
        this.read({ ...source, originalPath: path }, durationMs, config, { since, renamed, keep, keepCaptions }),
      );
      const unavailable = queueExecution.getStore()?.dependencyReason;
      if (unavailable) {
        // part of it was refused for now; the whole video is read again when the job comes back
        throw new JobDependencyUnavailable(unavailable);
      }
      // asked before the read counts as done, so a failure here reads the video again rather than leave a copy open
      await this.mirrorLocks([id]);
      await this.videoUnderstandingRepository.finishRead(
        id,
        since,
        { state, progress: 1, readUpToMs: durationMs, readAt, sourceFingerprint: fingerprint },
        keep,
      );
      // and once more now the earlier faces are gone: the first may have run while they still counted
      await this.mirrorLocks([id]).catch((error) =>
        this.logger.warn(`Partner copies of video ${id} may stay Locked: ${errorMessage(error)}`),
      );
      return JobStatus.Success;
    } catch (error) {
      deferForLockedKey(error);
      if (
        error instanceof JobDependencyUnavailable ||
        queueExecution.getStore()?.dependencyReason ||
        jobSignal()?.aborted
      ) {
        // nothing went wrong with the video; it is read again from the start when the job comes back
        await this.videoUnderstandingRepository.dropRead(id, since, {
          state: VideoUnderstandingState.Waiting,
          progress: 0,
        });
        throw error;
      }
      const reason = error instanceof ReadFailure ? error.reason : 'model-error';
      this.logger.warn(`Could not read video ${id}: ${errorMessage(error)}`);
      await this.videoUnderstandingRepository.dropRead(id, since, {
        state: VideoUnderstandingState.Failed,
        failureReason: reason,
      });
      return JobStatus.Failed;
    }
  }

  private async read(
    source: VideoMomentSourceRow,
    durationMs: number,
    config: SystemConfig,
    earlier: {
      since: string;
      renamed: Array<TimeRange & { title: string }>;
      keep: { chapters: boolean; faces: boolean };
      /** Captions are switched off: chapters that match an earlier one keep its caption. */
      keepCaptions: boolean;
    },
  ): Promise<VideoUnderstandingState> {
    const { machineLearning } = config;
    const work = await makeWorkDirFor(source.originalPath, 'video-understanding');
    try {
      const wantsChapters = durationMs >= CHAPTER_MIN_VIDEO_MS && isSmartSearchEnabled(machineLearning);
      // asked first: a description model that is away for now makes the video wait before any work is done on it
      const caption = wantsChapters ? await this.captioner(source.ownerId, source.id, config) : undefined;
      const described = wantsChapters && earlier.keepCaptions ? await this.describedChapters(source.id) : [];
      const chapters = wantsChapters ? await this.findScenes(source, durationMs, config, work) : [];
      const base = wantsChapters ? SCENE_PASS_SHARE : 0;
      if (wantsChapters) {
        await this.videoUnderstandingRepository.setState(source.id, { progress: base });
      }

      const kept = earlier.keep.chapters ? await this.videoUnderstandingRepository.getChapters(source.id) : [];
      const frameTimes =
        chapters.length > 0
          ? chapters.map(({ startMs, endMs }) => Math.round((startMs + endMs) / 2))
          : faceSampleTimesFor(durationMs, kept);
      const faces = isFacialRecognitionEnabled(machineLearning)
        ? await this.faceReader(source.ownerId, source.id, config, earlier.since)
        : undefined;
      const titles = carryRenamedTitles(earlier.renamed, chapters);
      const captions = carryRenamedTitles(described, chapters);

      let framesCut = 0;
      for (const [index, timeMs] of frameTimes.entries()) {
        jobSignal()?.throwIfAborted();
        const path = await this.cutFrame(source, timeMs, config, join(work, `frame-${index}.jpeg`));
        if (path) {
          framesCut++;
        }
        if (path && faces) {
          await faces(path, timeMs);
        }

        const chapter = chapters[index];
        if (chapter) {
          const text = path && caption ? await caption(path) : (captions.get(index) ?? null);
          await this.videoUnderstandingRepository.insertChapter({
            assetId: source.id,
            startMs: chapter.startMs,
            endMs: chapter.endMs,
            frameMs: timeMs,
            generatedTitle: (text && titleFromCaption(text)) || `Scene ${index + 1}`,
            title: titles.get(index) ?? null,
            caption: text,
            provenance: text ? { modelName: machineLearning.imageDescription.modelName, titleFrom: 'caption' } : null,
          });
        }
        await this.videoUnderstandingRepository.setState(source.id, {
          progress: base + ((1 - base) * (index + 1)) / frameTimes.length,
          readUpToMs: chapter ? chapter.endMs : Math.min(durationMs, frameTimes[index + 1] ?? durationMs),
        });
        advanceJobProgress(1);
      }

      if (frameTimes.length > 0 && framesCut === 0) {
        throw new ReadFailure('unreadable', 'No frame could be cut from this video');
      }
      return durationMs >= CHAPTER_MIN_VIDEO_MS ? VideoUnderstandingState.Ready : VideoUnderstandingState.Short;
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  /** The captions an earlier read gave, by their chapter's place in the video. */
  private async describedChapters(assetId: string) {
    const chapters = await this.videoUnderstandingRepository.getChapters(assetId);
    return chapters.flatMap(({ startMs, endMs, caption }) => (caption ? [{ startMs, endMs, title: caption }] : []));
  }

  /**
   * Whether describing was refused until someone changes something (consent, budget, settings). The wait the
   * refusal noted on this job goes, so the video is read without captions.
   */
  private refusedForGood(error: unknown, before: JobDependencyReason | undefined): boolean {
    const context = queueExecution.getStore();
    const reason = error instanceof JobDependencyUnavailable ? error.reason : context?.dependencyReason;
    if (!LASTING_REFUSALS.has(reason)) {
      return false;
    }
    if (context) {
      context.dependencyReason = before;
    }
    return true;
  }

  /** The scene pass: small frames in one ffmpeg run (one seek each past ten minutes), CLIP-encoded and cut. */
  private async findScenes(
    source: VideoMomentSourceRow,
    durationMs: number,
    config: SystemConfig,
    work: string,
  ): Promise<TimeRange[]> {
    const count = sceneFrameCount(durationMs);
    const times = evenTimes(durationMs, count);
    const cut = await this.cutSceneFrames(source, durationMs, times, config, work);
    if (cut.length === 0) {
      throw new ReadFailure('unreadable', 'No scene frame could be cut from this video');
    }

    const embeddings: number[][] = [];
    try {
      const selection = await this.selectRoutedMlDestination({
        workload: MlWorkload.Clip,
        jobId: source.id,
        jobName: JobName.VideoUnderstanding,
        ownerId: source.ownerId,
      });
      for (let offset = 0; offset < cut.length; offset += CLIP_BATCH) {
        const batch = cut.slice(offset, offset + CLIP_BATCH);
        const encoded = await this.machineLearningRepository.encodeImages(
          selection,
          batch.map(({ path }) => path),
          config.machineLearning.clip,
          jobSignal(),
        );
        embeddings.push(...encoded.map((value) => parseEmbedding(value)));
        advanceJobProgress(1);
      }
    } catch (error) {
      if (error instanceof JobDependencyUnavailable) {
        throw error;
      }
      jobSignal()?.throwIfAborted();
      throw new ReadFailure('model-error', errorMessage(error));
    }

    const distances = embeddings.map((embedding, index) =>
      index === 0 ? 0 : cosineDistance(embeddings[index - 1], embedding),
    );
    return planChapters(
      cut.map(({ timeMs }) => timeMs),
      distances,
      durationMs,
    );
  }

  private async cutSceneFrames(
    source: VideoMomentSourceRow,
    durationMs: number,
    times: number[],
    config: SystemConfig,
    work: string,
  ): Promise<Array<{ timeMs: number; path: string }>> {
    const video = source.videoStream;
    const cardDecode = getFilmstripCardDecode(config.ffmpeg, video);
    const withFallback = async (run: (decode: string[]) => Promise<void>) => {
      try {
        await run(cardDecode);
      } catch (error) {
        if (cardDecode.length === 0) {
          throw error;
        }
        await run([]);
      }
    };

    const found = async (paths: Array<{ timeMs: number; path: string }>) => {
      const kept: Array<{ timeMs: number; path: string }> = [];
      for (const frame of paths) {
        if (await this.storageRepository.checkFileExists(frame.path)) {
          kept.push(frame);
        }
      }
      return kept;
    };

    if (durationMs <= FILMSTRIP_SINGLE_PASS_MAX_MS) {
      try {
        await withFallback((decode) =>
          this.mediaRepository.transcode(
            source.originalPath,
            join(work, 'scene-%d.jpg'),
            getFilmstripPassCommand(config.ffmpeg, video, durationMs, times.length, SCENE_FRAME_HEIGHT, decode),
          ),
        );
        const cut = await found(times.map((timeMs, index) => ({ timeMs, path: join(work, `scene-${index + 1}.jpg`) })));
        if (cut.length > 0) {
          return cut;
        }
      } catch (error) {
        jobSignal()?.throwIfAborted();
        this.logger.warn(`Could not cut the scene frames of ${source.id} in one pass, seeking per frame: ${error}`);
      }
    }

    const cut: Array<{ timeMs: number; path: string }> = [];
    for (const [index, timeMs] of times.entries()) {
      const path = join(work, `seek-${index}.jpg`);
      try {
        await withFallback((decode) =>
          this.mediaRepository.transcode(
            source.originalPath,
            path,
            getFilmstripFrameCommand(config.ffmpeg, video, timeMs, SCENE_FRAME_HEIGHT, decode),
          ),
        );
        cut.push({ timeMs, path });
      } catch (error) {
        jobSignal()?.throwIfAborted();
        this.logger.debug(`Could not cut scene frame ${index} of ${source.id}: ${error}`);
      }
    }
    return found(cut);
  }

  /** One frame at preview size, as the moment frames are cut; null when the seek yields nothing. */
  private async cutFrame(
    source: VideoMomentSourceRow,
    timeMs: number,
    config: SystemConfig,
    path: string,
  ): Promise<string | null> {
    try {
      const command = ThumbnailConfig.create(
        { ...config.ffmpeg, targetResolution: config.image.preview.size.toString() },
        timeMs / 1000,
      ).getCommand(TranscodeTarget.Video, source.videoStream, undefined, source.format);
      await this.mediaRepository.transcode(source.originalPath, path, command);
      return (await this.storageRepository.checkFileExists(path)) ? path : null;
    } catch (error) {
      jobSignal()?.throwIfAborted();
      this.logger.debug(`Could not cut a frame of ${source.id} at ${timeMs} ms: ${error}`);
      return null;
    }
  }

  /**
   * Finds and stores the faces of one frame. A face keeps the person an earlier read of this video (or the owner,
   * naming it) gave the nearest face; otherwise it matches the owner's nearest person within the owner's
   * recognition threshold. Every face gets the video's cluster it falls in. A match is stored even for a person
   * the owner hid or keeps Locked, so the video follows those rules; who is shown is decided when it is read out.
   */
  private async faceReader(ownerId: string, assetId: string, config: SystemConfig, since: string) {
    const { facialRecognition } = config.machineLearning;
    const clusterGroupId = await this.videoUnderstandingRepository.getClusterGroupId(ownerId);
    const cluster = createFaceClusterer(facialRecognition.maxDistance);
    const owned = new Map<string, boolean>();
    let selection: MlSelection | undefined;

    const isOwnersPerson = async (personGroupId: string) => {
      if (!owned.has(personGroupId)) {
        owned.set(personGroupId, !!(await this.personRepository.getByGroupId({ ownerId, personGroupId })));
      }
      return owned.get(personGroupId)!;
    };

    const match = async (embedding: string): Promise<string | null> => {
      const earlier = await this.videoUnderstandingRepository.getEarlierPerson(
        assetId,
        since,
        embedding,
        facialRecognition.maxDistance,
      );
      if (earlier && (await isOwnersPerson(earlier))) {
        return earlier;
      }
      const [found] = clusterGroupId
        ? await this.searchRepository.searchFaces({
            clusterGroupId,
            embedding,
            maxDistance: facialRecognition.maxDistance,
            numResults: 1,
            hasPerson: true,
          })
        : [];
      return found?.personGroupId && (await isOwnersPerson(found.personGroupId)) ? found.personGroupId : null;
    };

    return async (path: string, timeMs: number): Promise<void> => {
      let detected: Awaited<ReturnType<MachineLearningRepository['detectFaces']>>;
      try {
        selection ??= await this.selectRoutedMlDestination({
          workload: MlWorkload.Face,
          jobId: assetId,
          jobName: JobName.VideoUnderstanding,
          ownerId,
        });
        detected = await this.machineLearningRepository.detectFaces(selection, path, facialRecognition, jobSignal());
      } catch (error) {
        if (error instanceof JobDependencyUnavailable) {
          throw error;
        }
        jobSignal()?.throwIfAborted();
        throw new ReadFailure('model-error', errorMessage(error));
      }

      const rows = [];
      for (const face of detected.faces) {
        const personGroupId = await match(face.embedding);
        const { x1, y1, x2, y2 } = face.boundingBox;
        rows.push({
          assetId,
          timestampMs: timeMs,
          boundingBoxX1: Math.round(x1),
          boundingBoxY1: Math.round(y1),
          boundingBoxX2: Math.round(x2),
          boundingBoxY2: Math.round(y2),
          imageWidth: detected.imageWidth,
          imageHeight: detected.imageHeight,
          embedding: face.embedding,
          personGroupId,
          clusterKey: cluster(parseEmbedding(face.embedding)),
          matchedAt: personGroupId ? new Date() : null,
        });
      }
      await this.videoUnderstandingRepository.insertFaces(rows);
    };
  }

  /**
   * One short caption per chapter frame through the saved description model. It never names anyone: everyone
   * who may open the video reads it, and names are only shown to each viewer from their own people. Frameleaf Cloud describes only in
   * batches, so chapters routed there keep a plain title. A caption that fails leaves the chapter without one;
   * it does not fail the video. A model that is only away for now makes the video wait; one that refuses until
   * something is changed (no consent, an empty wallet) leaves the chapters without captions.
   */
  private async captioner(ownerId: string, assetId: string, config: SystemConfig) {
    const { imageDescription } = config.machineLearning;
    if (!isImageDescriptionEnabled(config.machineLearning)) {
      return;
    }
    const before = queueExecution.getStore()?.dependencyReason;
    let selection: MlSelection;
    try {
      selection = await this.selectRoutedMlDestination({
        workload: MlWorkload.Enrichment,
        jobId: assetId,
        jobName: JobName.VideoUnderstanding,
        ownerId,
      });
    } catch (error) {
      const lasting = this.refusedForGood(error, before);
      const waiting = queueExecution.getStore()?.dependencyReason;
      if (!lasting && (error instanceof JobDependencyUnavailable || waiting)) {
        throw error instanceof JobDependencyUnavailable ? error : new JobDependencyUnavailable(waiting!);
      }
      this.logger.warn(`Chapters of video ${assetId} get no captions: ${errorMessage(error)}`);
      return;
    }
    if (await cloudDescriptionDestination(this.mlDestinationRepository, selection.destinationId)) {
      return;
    }
    const captionConfig = {
      ...imageDescription,
      prompt: { ...imageDescription.prompt, style: 'terse' as const, sentenceCountTarget: 1 },
    };

    return async (path: string): Promise<string | null> => {
      try {
        const { prompt } = this.promptAssembler.build({ config: captionConfig.prompt, knownPersons: [], nsfw: null });
        const result = await this.machineLearningRepository.describeImage(
          selection,
          path,
          captionConfig,
          undefined,
          prompt,
        );
        return result.description?.trim() || null;
      } catch (error) {
        jobSignal()?.throwIfAborted();
        if (
          !this.refusedForGood(error, before) &&
          (error instanceof JobDependencyUnavailable || queueExecution.getStore()?.dependencyReason)
        ) {
          throw error;
        }
        this.logger.warn(`Could not caption a chapter of video ${assetId}: ${errorMessage(error)}`);
        return null;
      }
    };
  }

  /* ------------------------------------------------------------------ */
  /* Reads and changes                                                   */
  /* ------------------------------------------------------------------ */

  async get(auth: AuthDto, assetId: string): Promise<VideoUnderstandingResponseDto> {
    await requireAccess(this.accessRepository, { auth, permission: Permission.AssetRead, ids: [assetId] });
    return this.present(auth, assetId);
  }

  async renameChapter(
    auth: AuthDto,
    assetId: string,
    chapterId: string,
    dto: VideoChapterUpdateDto,
  ): Promise<VideoChapterDto> {
    await requireAccess(this.accessRepository, { auth, permission: Permission.AssetUpdate, ids: [assetId] });
    const chapter = await this.videoUnderstandingRepository.renameChapter(assetId, chapterId, dto.title);
    if (!chapter) {
      throw new NotFoundException('Chapter not found');
    }
    return mapChapter(chapter);
  }

  /** Owner decision 14: anyone who can edit the video can ask for another go. */
  async retry(auth: AuthDto, assetId: string): Promise<VideoUnderstandingResponseDto> {
    await requireAccess(this.accessRepository, { auth, permission: Permission.AssetUpdate, ids: [assetId] });
    if (!isEnabled(await this.getConfig({ withCache: true }))) {
      throw new BadRequestException('Reading videos is switched off on this server');
    }
    const asset = await this.videoUnderstandingRepository.getAsset(assetId);
    if (asset?.type !== AssetType.Video) {
      throw new BadRequestException('Only videos are read');
    }
    await this.videoUnderstandingRepository.setState(assetId, {
      state: VideoUnderstandingState.Waiting,
      progress: 0,
      readUpToMs: null,
      failureReason: null,
    });
    await this.jobRepository.queue({ name: JobName.VideoUnderstanding, data: { id: assetId, force: true } });
    return this.present(auth, assetId);
  }

  /**
   * Owner decision 7 (mock): an unknown face is named as one of the owner's people or as a new person; then
   * the owner's other unmatched faces in videos are matched against it.
   */
  async nameFace(auth: AuthDto, assetId: string, dto: VideoFaceNameDto): Promise<VideoFaceNameResponseDto> {
    await requireAccess(this.accessRepository, { auth, permission: Permission.AssetUpdate, ids: [assetId] });
    const asset = await this.videoUnderstandingRepository.getAsset(assetId);
    if (!asset || asset.ownerId !== auth.user.id) {
      throw new BadRequestException('Only the owner of the video names the people in it');
    }
    const since = await this.readUnderWay(assetId);
    if (!(await this.videoUnderstandingRepository.hasCluster(assetId, dto.clusterKey, since))) {
      throw new NotFoundException('Face not found');
    }

    let personGroupId: string;
    let name: string;
    let created = false;
    if (dto.personId) {
      await requireAccess(this.accessRepository, { auth, permission: Permission.PersonUpdate, ids: [dto.personId] });
      const person = await this.personRepository.getByGroupId({ ownerId: asset.ownerId, personGroupId: dto.personId });
      if (!person) {
        throw new BadRequestException('Person not found');
      }
      personGroupId = person.personGroupId;
      name = person.name;
    } else {
      name = dto.name!.trim();
      const group = await this.personRepository.createGroup(asset.ownerId);
      await this.personRepository.create({ ownerId: asset.ownerId, personGroupId: group.id, name, faceAssetId: null });
      personGroupId = group.id;
      created = true;
    }

    const named = await this.videoUnderstandingRepository.assignCluster(assetId, dto.clusterKey, personGroupId, since);
    if (named === 0) {
      // the read under way finished, or someone else named it, in between
      if (created) {
        await this.personRepository.delete([personGroupId], asset.ownerId);
      }
      throw new NotFoundException('Face not found');
    }
    await this.personRepository.forgetSummaries(asset.ownerId);
    await this.mirrorLocks([assetId]);
    await this.jobRepository.queue({
      name: JobName.VideoUnderstandingRematch,
      data: { id: assetId, personGroupId },
    });
    return { personId: personGroupId, name, created };
  }

  /** A person who gets their first name is looked for in the videos read before, as a person named there is. */
  @OnEvent({ name: 'PersonNamed' })
  async onPersonNamed({ ownerId, personGroupId }: ArgOf<'PersonNamed'>) {
    if (isEnabled(await this.getConfig({ withCache: true }))) {
      await this.jobRepository.queue({ name: JobName.VideoUnderstandingRematch, data: { ownerId, personGroupId } });
    }
  }

  /**
   * The owner's faces in videos that nobody matched yet, near the named person's faces in this video (or in the
   * owner's photos), become them.
   */
  @OnJob({ name: JobName.VideoUnderstandingRematch, queue: QueueName.VideoDuplicateDetection })
  async handleRematch({ id, ownerId, personGroupId }: JobOf<JobName.VideoUnderstandingRematch>): Promise<JobStatus> {
    const owner = id ? (await this.videoUnderstandingRepository.getAsset(id))?.ownerId : ownerId;
    if (!owner) {
      return JobStatus.Skipped;
    }
    const center = id
      ? await this.centreInVideo(id, personGroupId)
      : await this.videoUnderstandingRepository.getPhotoCentre(owner, personGroupId);
    // the person may have been merged or removed since
    if (!center || !(await this.personRepository.getByGroupId({ ownerId: owner, personGroupId }))) {
      return JobStatus.Skipped;
    }
    const { machineLearning } = await this.getConfig({ withCache: true });
    const videos = new Set<string>();
    for (let batch = 0; batch < REMATCH_MAX_BATCHES; batch++) {
      jobSignal()?.throwIfAborted();
      const matched = await this.videoUnderstandingRepository.matchUnmatchedBatch(
        owner,
        personGroupId,
        center,
        machineLearning.facialRecognition.maxDistance,
        REMATCH_BATCH,
      );
      for (const assetId of matched) {
        videos.add(assetId);
      }
      advanceJobProgress(1);
      if (matched.length < REMATCH_BATCH) {
        break;
      }
    }
    if (videos.size > 0) {
      await this.personRepository.forgetSummaries(owner);
      await this.mirrorLocks([...videos]);
    }
    return JobStatus.Success;
  }

  private async centreInVideo(assetId: string, personGroupId: string): Promise<string | undefined> {
    const embeddings = await this.videoUnderstandingRepository.getPersonEmbeddings(assetId, personGroupId);
    if (embeddings.length > 0) {
      return `[${centroid(embeddings.map((value) => parseEmbedding(value))).join(',')}]`;
    }
  }

  /**
   * Who is in a video can bring it under the owner's Locked rules, so its partner copies take the lock from it
   * again. Outside any run: a run keeps only the first request per item.
   */
  private async mirrorLocks(assetIds: string[]) {
    const sources = await this.partnerOriginRepository.getIdsWithFollowers('asset', assetIds);
    if (sources.length > 0) {
      await this.jobRepository.queueOutsideRun(
        sources.map((sourceId) => ({
          name: JobName.PartnerPropagate as const,
          data: { kind: 'asset' as const, sourceId, fields: [AssetOriginField.Visibility] },
        })),
      );
    }
  }

  /** The first row id of the read under way, so a new read's rows are told apart from an earlier read's. */
  private async readUnderWay(assetId: string): Promise<string | undefined> {
    const row = await this.videoUnderstandingRepository.getState(assetId);
    return sinceOf(row);
  }

  /** The person's videos in the viewer's own library, with the times they appear. */
  async getPersonAppearances(
    auth: AuthDto,
    personId: string,
    dto: PersonVideoAppearancesQueryDto,
  ): Promise<PersonVideoAppearancesResponseDto> {
    await requireAccess(this.accessRepository, { auth, permission: Permission.PersonRead, ids: [personId] });
    const page = dto.page ?? 1;
    const size = dto.size ?? 24;
    const scope = this.scopeOf(auth);
    const [videos, library] = await Promise.all([
      this.videoUnderstandingRepository.getPersonVideos(scope, personId, page, size),
      this.countLibrary(scope),
    ]);
    const assetIds = videos.items.map(({ id }) => id);
    const [faces, chapters] = await Promise.all([
      this.videoUnderstandingRepository.getFaces(assetIds),
      this.videoUnderstandingRepository.getChapterFrames(assetIds),
    ]);

    return {
      items: videos.items.map((video) => {
        const durationMs = Math.round(Number(video.duration ?? 0));
        const hits = faces
          .filter((face) => face.assetId === video.id && face.personGroupId === personId)
          .map(({ timestampMs }) => timestampMs);
        return {
          assetId: video.id,
          originalFileName: video.originalFileName,
          durationMs,
          fileCreatedAt: new Date(video.fileCreatedAt).toISOString(),
          city: video.city ?? null,
          appearances: collapseAppearances(hits, faceSampleTimesFor(durationMs, chapters.get(video.id) ?? [])),
        };
      }),
      hasNextPage: videos.hasNextPage,
      total: videos.total,
      remaining: library.remaining,
      libraryVideoCount: library.total,
    };
  }

  async searchScenes(auth: AuthDto, dto: VideoSceneSearchQueryDto): Promise<VideoSceneSearchResponseDto> {
    const scope = this.scopeOf(auth);
    const [hits, library] = await Promise.all([
      this.videoUnderstandingRepository.searchScenes(scope, dto.query, dto.limit ?? 24),
      this.countLibrary(scope),
    ]);
    return {
      items: hits.map((hit) => ({
        assetId: hit.assetId,
        chapterId: hit.id,
        startMs: hit.startMs,
        title: hit.title ?? hit.generatedTitle,
        caption: hit.caption,
        originalFileName: hit.originalFileName,
        fileCreatedAt: new Date(hit.fileCreatedAt).toISOString(),
        city: hit.city ?? null,
      })),
      remaining: library.remaining,
    };
  }

  /** The library counts shown beside lists, reused for a minute per view of the library. */
  private countLibrary(scope: VideoUnderstandingScope): Promise<LibraryCounts> {
    const now = Date.now();
    for (const [key, entry] of this.libraryCounts) {
      if (entry.expiresAt <= now) {
        this.libraryCounts.delete(key);
      }
    }
    const key = JSON.stringify(scope);
    let entry = this.libraryCounts.get(key);
    if (!entry) {
      entry = { expiresAt: now + LIBRARY_COUNTS_TTL_MS, counts: this.videoUnderstandingRepository.countLibrary(scope) };
      this.libraryCounts.set(key, entry);
      entry.counts.catch(() => this.libraryCounts.delete(key));
    }
    return entry.counts;
  }

  /** Lists read only the caller's own library, Locked items only unlocked, and nothing the session hides. */
  private scopeOf(auth: AuthDto): VideoUnderstandingScope {
    return {
      ownerId: auth.user.id,
      lockedOwnerId: getLockedOwnerId(auth),
      privacy: getHiddenContentQueryOptions(auth),
    };
  }

  private async present(auth: AuthDto, assetId: string): Promise<VideoUnderstandingResponseDto> {
    const [config, asset, row] = await Promise.all([
      this.getConfig({ withCache: true }),
      this.videoUnderstandingRepository.getAsset(assetId),
      this.videoUnderstandingRepository.getState(assetId),
    ]);
    const durationMs = Math.round(Number(asset?.duration ?? row?.durationMs ?? 0));
    const state = (row?.state as VideoUnderstandingState | undefined) ?? VideoUnderstandingState.Waiting;
    const response: VideoUnderstandingResponseDto = {
      enabled: isEnabled(config),
      state,
      progress: row ? Math.min(1, Math.max(0, row.progress)) : 0,
      readUpToMs: row?.readUpToMs ?? null,
      durationMs,
      people: [],
      chapters: [],
    };
    if (!row) {
      return response;
    }

    // while a video is read again, what this read found so far shows; the earlier read stays until it finishes.
    // Waiting for another go, or after one that failed, what an earlier read found still shows.
    const since = sinceOf(row);
    const [chapters, faces] = await Promise.all([
      this.videoUnderstandingRepository.getChapters(assetId, since),
      this.videoUnderstandingRepository.getFaces([assetId], since),
    ]);
    response.chapters = chapters.map((chapter) => mapChapter(chapter));
    response.people = await this.peopleOf(auth, faces, faceSampleTimesFor(durationMs, chapters));
    return response;
  }

  /**
   * The people of a video as the viewer may see them: names come only from the viewer's own people, as a
   * photo's faces do; someone the viewer has no person for is listed without a name, and a person the viewer
   * hid, or keeps Locked while their session is locked, is left out.
   */
  private async peopleOf(auth: AuthDto, faces: VideoFace[], sampleTimes: number[]) {
    const suppressed = new Set(auth.hiddenContent?.personIds);
    faces = faces.filter(({ personGroupId }) => !personGroupId || !suppressed.has(personGroupId));
    const groupIds = [...new Set(faces.map(({ personGroupId }) => personGroupId).filter((id) => id !== null))];
    const people = new Map(
      (await this.videoUnderstandingRepository.getPeople(auth.user.id, groupIds)).map((person) => [
        person.personGroupId,
        person,
      ]),
    );

    const groups = new Map<
      string,
      { personId: string | null; clusterKey: string | null; name: string | null; hits: number[] }
    >();
    for (const face of faces) {
      const person = face.personGroupId ? people.get(face.personGroupId) : undefined;
      if (person?.isHidden) {
        continue;
      }
      const key = person ? `p:${person.personGroupId}` : `c:${face.clusterKey}`;
      let group = groups.get(key);
      if (!group) {
        group = person
          ? { personId: person.personGroupId, clusterKey: null, name: person.name || null, hits: [] }
          : { personId: null, clusterKey: face.clusterKey, name: null, hits: [] };
        groups.set(key, group);
      }
      group.hits.push(face.timestampMs);
    }

    return groups
      .values()
      .map(({ hits, ...person }) => ({ ...person, appearances: collapseAppearances(hits, sampleTimes) }))
      .filter(({ appearances }) => appearances.length > 0)
      .toArray()
      .toSorted((a, b) => a.appearances[0].startMs - b.appearances[0].startMs);
  }
}

const sinceOf = (row?: Pick<VideoUnderstandingRow, 'state' | 'readAt'>) =>
  row?.state === VideoUnderstandingState.Reading && row.readAt ? uuidV7Floor(row.readAt) : undefined;

const mapChapter = (chapter: VideoChapter): VideoChapterDto => ({
  id: chapter.id,
  startMs: chapter.startMs,
  endMs: chapter.endMs,
  title: chapter.title ?? chapter.generatedTitle,
  generatedTitle: chapter.generatedTitle,
  caption: chapter.caption,
  renamed: chapter.title !== null,
});
