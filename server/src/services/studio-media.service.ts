import { Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type {
  AssetFilmstripOptionsDto,
  AssetFilmstripResponseDto,
  AssetFilmstripSpriteOptionsDto,
  AssetWaveformOptionsDto,
  AssetWaveformResponseDto,
} from 'src/dtos/studio-media.dto.js';
import type { ArgOf } from 'src/repositories/event.repository.js';
import type { JobOf, VideoStreamInfo } from 'src/types.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import { AssetVisibility, CacheControl, JobName, JobStatus, Permission, QueueName, StorageFolder } from 'src/enum.js';
import { publishJobResult } from 'src/queue/context.js';
import { deferJobUntilDependency } from 'src/queue/dependency.js';
import { BaseService } from 'src/services/base.service.js';
import { FileDownloadResponse, lockedViewerOf } from 'src/utils/file.js';
import { isLockedPath, readPlainFile, withPlainCopy } from 'src/utils/locked-read.js';
import { isDuplicateDetectionEnabled } from 'src/utils/misc.js';
import {
  FILMSTRIP_COUNT,
  FILMSTRIP_HEIGHT,
  FILMSTRIP_QUALITY,
  FILMSTRIP_SINGLE_PASS_MAX_MS,
  FilmstripFormat,
  PLAYER_FILMSTRIP,
  PeakAccumulator,
  WAVEFORM_BUCKETS,
  WaveformChannelMode,
  WaveformPeaks,
  decodeWaveformPeaks,
  encodeWaveformPeaks,
  getFilmstripCardDecode,
  getFilmstripFrameCommand,
  getFilmstripPassCommand,
  getWaveformCommand,
  planFilmstrip,
  resampleWaveformPeaks,
  studioMediaFingerprint,
  waveformChannelCount,
} from 'src/utils/studio-media.js';
import {
  VideoFingerprint,
  compareVideoFingerprints,
  frameHash,
  middleFrameHashes,
} from 'src/utils/video-fingerprint.js';

/** Filmstrip variants (count x height x format) kept per video; older ones are removed. */
const MAX_FILMSTRIP_VARIANTS = 8;
/** Generations running at once across the server; ffmpeg is the expensive part. */
const MAX_CONCURRENT_GENERATIONS = 2;
const MAX_WAITING_GENERATIONS = 8;

type StudioMediaSource = {
  assetId: string;
  ownerId: string;
  path: string;
  version: string;
  folder: string;
  /** FL-721: who the cache is made for (null: a job). A sealed video is read for them only. */
  viewerId: string | null | undefined;
};

/**
 * The per-video cache folder. It is hidden (a leading dot) so the untracked-file integrity scan,
 * which walks the thumbnails folder without hidden entries, never reports these disposable files.
 */
export const getStudioMediaFolder = (ownerId: string, assetId: string) =>
  join(StorageCore.getNestedFolder(StorageFolder.Thumbnails, ownerId, assetId), `.${assetId}-timeline`);

/**
 * Studio timeline media for the native iPad and Android Studio apps (see utils/studio-media.ts):
 * a filmstrip sprite sheet with its JSON index, and audio waveform peaks. Both are made on first
 * request with ffmpeg from the rendition `/assets/{id}/video/playback` serves (never handed out as
 * the original), cached per video under the thumbnails folder, keyed by that file's path, size and
 * modification time, and removed with the asset. Access is exactly the thumbnail's: `asset.view`,
 * shared links included.
 */
@Injectable()
export class StudioMediaService extends BaseService {
  private inflight = new Map<string, Promise<unknown>>();
  private running = 0;
  private waiting: Array<() => void> = [];

  async getFilmstrip(auth: AuthDto, id: string, dto: AssetFilmstripOptionsDto): Promise<AssetFilmstripResponseDto> {
    const source = await this.resolveSource(auth, id);
    const { index } = await this.ensureFilmstrip(source, dto);
    return index;
  }

  async viewFilmstripSprite(
    auth: AuthDto,
    id: string,
    dto: AssetFilmstripSpriteOptionsDto,
  ): Promise<FileDownloadResponse> {
    const source = await this.resolveSource(auth, id);
    if (dto.version && dto.version !== source.version) {
      throw new NotFoundException('The video changed; fetch the filmstrip index again');
    }
    const { index, spritePath } = await this.ensureFilmstrip(source, dto);
    return new FileDownloadResponse({
      path: spritePath,
      contentType: index.mimeType,
      cacheControl: CacheControl.PrivateWithCache,
    });
  }

  async getWaveform(auth: AuthDto, id: string, dto: AssetWaveformOptionsDto): Promise<AssetWaveformResponseDto> {
    const source = await this.resolveSource(auth, id);
    const mode: WaveformChannelMode = dto.channels ?? 'mono';
    const cachePath = join(source.folder, `waveform-${source.version}-${mode}.bin`);
    const cached = await this.readCache(cachePath, source.viewerId)
      .then((buffer) => decodeWaveformPeaks(buffer))
      .catch(() => null);
    const peaks = cached ?? (await this.once(cachePath, () => this.generateWaveform(source, mode, cachePath)));
    if (peaks.channels === 0) {
      return {
        assetId: id,
        version: source.version,
        hasAudio: false,
        durationMs: 0,
        bucketCount: 0,
        bucketDurationMs: 0,
        channels: [],
      };
    }
    const resampled = resampleWaveformPeaks(peaks, dto.buckets ?? WAVEFORM_BUCKETS.default);
    return { assetId: id, version: source.version, hasAudio: true, ...resampled };
  }

  /** FL-650: the player's seek-bar previews, made after upload or encoding so the first hover is instant. */
  @OnJob({ name: JobName.AssetWarmFilmstrip, queue: QueueName.VideoConversion })
  async handleWarmFilmstrip({ id }: JobOf<JobName.AssetWarmFilmstrip>): Promise<JobStatus> {
    try {
      await this.ensureFilmstrip(await this.getSource(id), PLAYER_FILMSTRIP);
    } catch (error) {
      if (error instanceof NotFoundException) {
        return JobStatus.Skipped; // not a video, file missing or nothing decodable
      }
      throw error;
    }
    return JobStatus.Success;
  }

  /**
   * FL-651: the timeline hashes video look-alikes are confirmed with, one per frame of the seek-bar
   * filmstrip (made here if the warm-up has not run yet). Duplicate detection runs again after it.
   */
  @OnJob({ name: JobName.AssetVideoFingerprint, queue: QueueName.VideoDuplicateDetection })
  async handleVideoFingerprint({ id }: JobOf<JobName.AssetVideoFingerprint>): Promise<JobStatus> {
    const { machineLearning } = await this.getConfig({ withCache: true });
    if (!isDuplicateDetectionEnabled(machineLearning)) {
      deferJobUntilDependency('workload-disabled');
      return JobStatus.Skipped;
    }
    // A partner copy shows its source's video, so it takes the source's fingerprint instead of reading the same
    // file again. One whose source has none yet is left out of catching up until it has.
    const sourceId = await this.partnerOriginRepository.getLiveSourceId(id);
    if (sourceId) {
      const [source] = await this.duplicateRepository.getVideoFingerprints([sourceId]);
      if (!source) {
        return JobStatus.Skipped;
      }
      await publishJobResult(() =>
        this.duplicateRepository.upsertVideoFingerprint({
          assetId: id,
          durationMs: source.durationMs,
          hashes: source.hashes,
        }),
      );
      return JobStatus.Success;
    }
    const video = await this.assetJobRepository.getForVideoDuplicateFrameJob(id);
    if (!video || video.visibility === AssetVisibility.Hidden || video.visibility === AssetVisibility.Locked) {
      return JobStatus.Skipped;
    }

    let filmstrip: Awaited<ReturnType<StudioMediaService['ensureFilmstrip']>>;
    try {
      const source = await this.getSource(id);
      if (await isLockedPath(source.path)) {
        // FL-721 (spec §8.3): duplicate fingerprinting never decodes a sealed Locked video
        return JobStatus.Skipped;
      }
      filmstrip = await this.ensureFilmstrip(source, PLAYER_FILMSTRIP);
    } catch (error) {
      if (error instanceof NotFoundException) {
        return JobStatus.Skipped; // file missing or nothing decodable
      }
      throw error;
    }
    const { index, spritePath } = filmstrip;
    // FL-721: a sealed sprite is read from a plain copy
    const grids = await withPlainCopy(spritePath, (path) =>
      this.mediaRepository.filmstripFrameGrids(
        path,
        index.frames.map(({ x, y }) => ({ left: x, top: y, width: index.frameWidth, height: index.frameHeight })),
      ),
    );
    await publishJobResult(() =>
      this.duplicateRepository.upsertVideoFingerprint({
        assetId: id,
        durationMs: index.durationMs,
        hashes: grids.map((grid) => frameHash(grid)),
      }),
    );

    // the CLIP frames the retired video duplicate check kept
    const legacy = StorageCore.getLegacyVideoDuplicateFramePaths(video.ownerId, id);
    const exists = await Promise.all(legacy.map((path) => this.storageRepository.checkFileExists(path)));
    const files = legacy.filter((_, index) => exists[index]);
    if (files.length > 0) {
      await this.jobRepository.queue({ name: JobName.FileDelete, data: { files } });
    }
    return JobStatus.Success;
  }

  /**
   * FL-1543: the owner's videos that are the same footage as a file not in the library yet (a
   * clip carried inside an editor's project archive), renamed or re-encoded. The file is
   * fingerprinted the way the library's videos are (FL-651) and confirmed against each candidate's
   * own fingerprint. `work` is a scratch folder the caller owns and removes. Best effort: empty when
   * look-alike matching is off, the file has no decodable picture or the media workers are busy.
   * The caller still checks each result is an item the owner may be offered.
   */
  /** FL-1543: whether video look-alikes are matched at all (duplicate detection and its video check on). */
  async isVideoLookAlikeEnabled(): Promise<boolean> {
    const { machineLearning } = await this.getConfig({ withCache: true });
    return isDuplicateDetectionEnabled(machineLearning) && machineLearning.duplicateDetection.enhancedVideo.enabled;
  }

  async findVideoLookAlikes(
    ownerId: string,
    path: string,
    work: string,
  ): Promise<Array<{ assetId: string; matchFraction: number }>> {
    const { machineLearning } = await this.getConfig({ withCache: true });
    const { enabled, maxHashDistance, minMatchFraction } = machineLearning.duplicateDetection.enhancedVideo;
    if (!isDuplicateDetectionEnabled(machineLearning) || !enabled) {
      return [];
    }
    let fingerprint: VideoFingerprint;
    try {
      const folder = join(work, 'filmstrip');
      const spritePath = join(folder, 'filmstrip.jpg');
      const index = await this.generateFilmstripFrom(
        { assetId: 'editor-import', ownerId, path, version: 'editor-import', folder, viewerId: null },
        { ...PLAYER_FILMSTRIP, format: 'jpeg', spritePath, indexPath: join(folder, 'filmstrip.json') },
      );
      const grids = await this.mediaRepository.filmstripFrameGrids(
        spritePath,
        index.frames.map(({ x, y }) => ({ left: x, top: y, width: index.frameWidth, height: index.frameHeight })),
      );
      fingerprint = { durationMs: index.durationMs, hashes: grids.map((grid) => frameHash(grid)) };
    } catch (error) {
      if (error instanceof NotFoundException || error instanceof ServiceUnavailableException) {
        return [];
      }
      throw error;
    }
    const hits = await this.duplicateRepository.searchVideoFingerprints({
      // Not an item: nothing in the library has this id, so no candidate is left out.
      assetId: randomUUID(),
      hashes: middleFrameHashes(fingerprint),
      maxBits: maxHashDistance,
      userIds: [ownerId],
    });
    if (hits.length === 0) {
      return [];
    }
    const others = await this.duplicateRepository.getVideoFingerprints(hits.map(({ assetId }) => assetId));
    return others
      .map((other) => ({
        assetId: other.assetId,
        match: compareVideoFingerprints(fingerprint, other, { maxBits: maxHashDistance, minMatchFraction }),
      }))
      .filter(({ match }) => match.isDuplicate)
      .map(({ assetId, match }) => ({ assetId, matchFraction: match.matchFraction }))
      .toSorted((a, b) => b.matchFraction - a.matchFraction || a.assetId.localeCompare(b.assetId));
  }

  /** FL-650: every frame of a short video's filmstrip from one ffmpeg run; empty if it could not run. */
  private async cutFilmstripInOnePass(
    source: StudioMediaSource,
    video: VideoStreamInfo,
    durationMs: number,
    count: number,
    height: number,
    work: string,
  ): Promise<Array<string | null>> {
    const { ffmpeg } = await this.getConfig({ withCache: true });
    const cardDecode = getFilmstripCardDecode(ffmpeg, video);
    const pass = (decode: string[]) =>
      this.mediaRepository.transcode(
        source.path,
        join(work, 'pass-%d.jpg'),
        getFilmstripPassCommand(ffmpeg, video, durationMs, count, height, decode),
      );
    try {
      try {
        await pass(cardDecode);
      } catch (error) {
        if (cardDecode.length === 0) {
          throw error;
        }
        this.logger.warn(`Could not read ${source.assetId} with the graphics card, using the processor: ${error}`);
        await pass([]);
      }
    } catch (error) {
      this.logger.warn(`Could not cut the filmstrip of ${source.assetId} in one pass, seeking per frame: ${error}`);
      return [];
    }
    const cut: Array<string | null> = [];
    for (let frame = 1; frame <= count; frame++) {
      const output = join(work, `pass-${frame}.jpg`);
      cut.push((await this.storageRepository.checkFileExists(output)) ? output : null);
    }
    return cut.some(Boolean) ? cut : [];
  }

  /** The cache goes with the asset; nothing else refers to it. */
  @OnEvent({ name: 'AssetDelete' })
  async onAssetDelete({ assetId, userId }: ArgOf<'AssetDelete'>) {
    await this.storageRepository
      .unlinkDir(getStudioMediaFolder(userId, assetId), { recursive: true, force: true })
      .catch((error) => this.logger.warn(`Could not remove the Studio timeline cache of ${assetId}: ${error}`));
  }

  private async resolveSource(auth: AuthDto, id: string): Promise<StudioMediaSource> {
    await this.requireAccess({ auth, permission: Permission.AssetView, ids: [id] });
    return { ...(await this.getSource(id)), viewerId: lockedViewerOf(auth) };
  }

  private async getSource(id: string): Promise<StudioMediaSource> {
    const asset = await this.assetRepository.getForVideo(id);
    if (!asset) {
      throw new NotFoundException('Asset not found or asset is not a video');
    }
    // the rendition playback serves to everyone (published edit, then transcode, then original)
    const path = asset.editedVideoPath || asset.encodedVideoPath || asset.originalPath;
    const stats = await this.storageRepository.stat(path).catch(() => null);
    if (!stats) {
      throw new NotFoundException('The video file is unavailable');
    }
    return {
      assetId: id,
      ownerId: asset.ownerId,
      path,
      version: studioMediaFingerprint({ path, size: stats.size, mtimeMs: stats.mtimeMs }),
      folder: getStudioMediaFolder(asset.ownerId, id),
      viewerId: null,
    };
  }

  private async ensureFilmstrip(
    source: StudioMediaSource,
    dto: AssetFilmstripOptionsDto,
  ): Promise<{ index: AssetFilmstripResponseDto; spritePath: string }> {
    const requestedCount = dto.count ?? FILMSTRIP_COUNT.default;
    const requestedHeight = dto.height ?? FILMSTRIP_HEIGHT.default;
    const count = [1, 2, 4, 20, 60, 120].find((value) => value >= requestedCount) ?? FILMSTRIP_COUNT.max;
    const height = [32, 90, 180, 240].find((value) => value >= requestedHeight) ?? FILMSTRIP_HEIGHT.max;
    const format: FilmstripFormat = dto.format ?? 'jpeg';
    const base = join(source.folder, `filmstrip-${source.version}-${count}x${height}`);
    const spritePath = `${base}.${format === 'webp' ? 'webp' : 'jpg'}`;
    const indexPath = `${base}.${format}.json`;

    const cached = await this.readFilmstripIndex(indexPath, spritePath, source.viewerId);
    if (cached) {
      return { index: cached, spritePath };
    }
    const index = await this.once(spritePath, () =>
      this.generateFilmstrip(source, { count, height, format, spritePath, indexPath }),
    );
    return { index, spritePath };
  }

  /** FL-721: a cache file, decrypted for the viewer it is made for once the item's files are sealed. */
  private async readCache(path: string, viewerId: string | null | undefined): Promise<Buffer> {
    return (await isLockedPath(path)) ? readPlainFile(path, { viewerId }) : this.storageRepository.readFile(path);
  }

  private async readFilmstripIndex(indexPath: string, spritePath: string, viewerId: string | null | undefined) {
    try {
      const [buffer, hasSprite] = await Promise.all([
        // FL-721: a sealed cache file is read for the viewer it is made for
        this.readCache(indexPath, viewerId),
        this.storageRepository.checkFileExists(spritePath),
      ]);
      return hasSprite ? (JSON.parse(buffer.toString('utf8')) as AssetFilmstripResponseDto) : null;
    } catch {
      return null;
    }
  }

  private async generateFilmstrip(
    sealedSource: StudioMediaSource,
    options: { count: number; height: number; format: FilmstripFormat; spritePath: string; indexPath: string },
  ): Promise<AssetFilmstripResponseDto> {
    // FL-721 (spec §8.2): a sealed video is cut from a plain copy; the new files are sealed after
    const index = await withPlainCopy(
      sealedSource.path,
      (path) => this.generateFilmstripFrom({ ...sealedSource, path }, options),
      { viewerId: sealedSource.viewerId },
    );
    await this.queueLockedSeal([sealedSource.assetId]);
    return index;
  }

  private generateFilmstripFrom(
    source: StudioMediaSource,
    options: { count: number; height: number; format: FilmstripFormat; spritePath: string; indexPath: string },
  ): Promise<AssetFilmstripResponseDto> {
    return this.limited(async () => {
      const { count, height, format, spritePath, indexPath } = options;
      // Re-check disk cache once admitted to the concurrency slot so racing AssetWarmFilmstrip /
      // AssetVideoFingerprint / hover requests never run FFmpeg twice for the same filmstrip.
      const existing = await this.readFilmstripIndex(indexPath, spritePath, source.viewerId);
      if (existing) {
        return existing;
      }
      await this.prepareFolder(source);
      const info = await this.mediaRepository.probe(source.path);
      const video = info.videoStreams[0];
      if (!video) {
        throw new NotFoundException('The video has no video track');
      }
      const durationMs = Math.max(0, Math.round((info.format.duration || 0) * 1000));
      const plan = planFilmstrip({
        durationMs,
        width: video.width,
        height: video.height,
        rotation: video.rotation,
        count,
        tileHeight: height,
      });
      const { ffmpeg } = await this.getConfig({ withCache: true });

      const work = join(source.folder, `.work-${randomUUID()}`);
      this.storageRepository.mkdirSync(work);
      try {
        const cut: Array<string | null> =
          durationMs <= FILMSTRIP_SINGLE_PASS_MAX_MS
            ? await this.cutFilmstripInOnePass(source, video, durationMs, count, height, work)
            : [];
        // long videos, or a short one the single pass could not decode: one seek per frame
        if (cut.length === 0) {
          // the card reads every frame until one fails; that one and the rest go to the processor
          let cardDecode = getFilmstripCardDecode(ffmpeg, video);
          for (const [frameIndex, timeMs] of plan.timesMs.entries()) {
            const output = join(work, `${frameIndex}.jpg`);
            const cutFrame = (decode: string[]) =>
              this.mediaRepository.transcode(
                source.path,
                output,
                getFilmstripFrameCommand(ffmpeg, video, timeMs, height, decode),
              );
            try {
              try {
                await cutFrame(cardDecode);
              } catch (error) {
                if (cardDecode.length === 0) {
                  throw error;
                }
                this.logger.warn(
                  `Could not read ${source.assetId} with the graphics card, using the processor: ${error}`,
                );
                cardDecode = [];
                await cutFrame([]);
              }
              cut.push((await this.storageRepository.checkFileExists(output)) ? output : null);
            } catch (error) {
              this.logger.warn(`Could not cut filmstrip frame of ${source.assetId} at ${timeMs} ms: ${error}`);
              cut.push(null);
            }
          }
        }
        const frames = fillMissingFrames(cut);
        if (!frames) {
          throw new NotFoundException('No frame could be cut from this video');
        }

        const sprite = join(work, `sprite.${format}`);
        await this.mediaRepository.composeFilmstrip(frames, {
          columns: plan.columns,
          rows: plan.rows,
          tileWidth: plan.tileWidth,
          tileHeight: plan.tileHeight,
          format,
          quality: FILMSTRIP_QUALITY,
          output: sprite,
        });
        await this.storageRepository.rename(sprite, spritePath);

        const index: AssetFilmstripResponseDto = {
          assetId: source.assetId,
          version: source.version,
          durationMs,
          format,
          mimeType: format === 'webp' ? 'image/webp' : 'image/jpeg',
          frameWidth: plan.tileWidth,
          frameHeight: plan.tileHeight,
          columns: plan.columns,
          rows: plan.rows,
          spriteWidth: plan.spriteWidth,
          spriteHeight: plan.spriteHeight,
          frames: plan.timesMs.map((timeMs, frameIndex) => ({
            index: frameIndex,
            timeMs,
            x: (frameIndex % plan.columns) * plan.tileWidth,
            y: Math.floor(frameIndex / plan.columns) * plan.tileHeight,
          })),
        };
        await this.storageRepository.createOrOverwriteFile(indexPath, Buffer.from(JSON.stringify(index)));
        await this.pruneFilmstrips(source.folder);
        return index;
      } finally {
        await this.storageRepository.unlinkDir(work, { recursive: true, force: true }).catch(() => {});
      }
    });
  }

  private async generateWaveform(
    sealedSource: StudioMediaSource,
    mode: WaveformChannelMode,
    cachePath: string,
  ): Promise<WaveformPeaks> {
    // FL-721 (spec §8.2): a sealed video is read from a plain copy; the new file is sealed after
    const peaks = await withPlainCopy(
      sealedSource.path,
      (path) => this.generateWaveformFrom({ ...sealedSource, path }, mode, cachePath),
      { viewerId: sealedSource.viewerId },
    );
    await this.queueLockedSeal([sealedSource.assetId]);
    return peaks;
  }

  private generateWaveformFrom(
    source: StudioMediaSource,
    mode: WaveformChannelMode,
    cachePath: string,
  ): Promise<WaveformPeaks> {
    return this.limited(async () => {
      await this.prepareFolder(source);
      const info = await this.mediaRepository.probe(source.path);
      const audio = info.audioStreams[0];
      let peaks: WaveformPeaks;
      if (audio) {
        const channels = waveformChannelCount(audio, mode);
        const accumulator = new PeakAccumulator(channels);
        await this.mediaRepository.transcode(source.path, accumulator.writable(), getWaveformCommand(audio, channels));
        peaks = accumulator.finish();
      } else {
        // remembered too, so a silent video is not probed on every request
        peaks = {
          channels: 0,
          sampleRate: 1,
          samplesPerBucket: 1,
          bucketCount: 0,
          frameCount: 0,
          peaks: new Int16Array(),
        };
      }
      const temporary = `${cachePath}.${process.pid}.tmp`;
      await this.storageRepository.createOrOverwriteFile(temporary, encodeWaveformPeaks(peaks));
      await this.storageRepository.rename(temporary, cachePath);
      return peaks;
    });
  }

  /** Creates the folder and drops whatever was made from an earlier version of the video. */
  private async prepareFolder(source: StudioMediaSource) {
    this.storageRepository.mkdirSync(source.folder);
    const entries = await this.storageRepository.readdir(source.folder).catch(() => [] as string[]);
    await Promise.all(
      entries
        .filter((name) => !name.startsWith('.') && !name.includes(source.version))
        .map((name) => this.storageRepository.unlink(join(source.folder, name)).catch(() => {})),
    );
  }

  private async pruneFilmstrips(folder: string) {
    const entries = await this.storageRepository.readdir(folder).catch(() => [] as string[]);
    const indexes = entries.filter((name) => name.startsWith('filmstrip-') && name.endsWith('.json'));
    if (indexes.length <= MAX_FILMSTRIP_VARIANTS) {
      return;
    }
    const dated = await Promise.all(
      indexes.map(async (name) => ({
        name,
        mtimeMs: await this.storageRepository
          .stat(join(folder, name))
          .then((stats) => stats.mtimeMs)
          .catch(() => 0),
      })),
    );
    dated.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const { name } of dated.slice(0, dated.length - MAX_FILMSTRIP_VARIANTS)) {
      // filmstrip-<version>-<count>x<height>.<format>.json beside its .jpg or .webp sprite
      const [stem, format] = name.slice(0, -'.json'.length).split(/\.(?=[^.]+$)/, 2);
      await Promise.all(
        [name, `${stem}.${format === 'webp' ? 'webp' : 'jpg'}`].map((file) =>
          this.storageRepository.unlink(join(folder, file)).catch(() => {}),
        ),
      );
    }
  }

  /** One generation per output at a time; concurrent requests for it share the result. */
  private once<T>(key: string, generate: () => Promise<T>): Promise<T> {
    const existing = this.inflight.get(key);
    if (existing) {
      return existing as Promise<T>;
    }
    const promise = generate().finally(() => this.inflight.delete(key));
    this.inflight.set(key, promise);
    return promise;
  }

  private async limited<T>(work: () => Promise<T>): Promise<T> {
    while (this.running >= MAX_CONCURRENT_GENERATIONS) {
      if (this.waiting.length >= MAX_WAITING_GENERATIONS) {
        throw new ServiceUnavailableException('Studio media generation is busy; try again later');
      }
      await new Promise<void>((resolve) => {
        this.waiting.push(resolve);
      });
    }
    this.running++;
    try {
      return await work();
    } finally {
      this.running--;
      this.waiting.shift()?.();
    }
  }
}

/**
 * A seek that yields nothing (a sparse keyframe near the end) borrows the nearest earlier frame,
 * or the nearest later one at the start, so the sprite and its index always match. `null` when no
 * frame was cut at all.
 */
export const fillMissingFrames = (frames: Array<string | null>): string[] | null => {
  const first = frames.find((frame) => frame !== null);
  if (!first) {
    return null;
  }
  let previous = first;
  return frames.map((frame) => (previous = frame ?? previous));
};
