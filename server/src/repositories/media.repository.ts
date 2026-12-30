import { Injectable, OnModuleDestroy, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { ExifDateTime, WriteTags, exiftool } from 'exiftool-vendored';
import ffmpeg, { type FfprobeData, type FfprobeStream } from 'fluent-ffmpeg';
import { Duration } from 'luxon';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { parentPort } from 'node:worker_threads';
import type { HdrCodecCapabilities } from 'src/queue/image-hdr.js';
import type { SharpArguments, SharpResult } from 'src/queue/sharp-protocol.js';
import type {
  DecodeToBufferOptions,
  GenerateThumbhashOptions,
  GenerateThumbnailOptions,
  ImageDimensions,
  ProbeOptions,
  RawImageInfo,
  StillRung,
  TranscodeCommand,
  VideoInfo,
  VideoPacketInfo,
} from 'src/types.js';
import type { PacketFacts } from 'src/utils/cloud-ml-job.js';
import type { DevelopDetailPlan, DevelopGeometryPlan } from 'src/utils/develop-recipe.js';
import type { FontFacts } from 'src/utils/font-file.js';
import type { PlaybackCopyFacts } from 'src/utils/playback-self-test.js';
import { Exif } from 'src/database.js';
import { ExifOrientation, ImageFormat, LogLevel, RawExtractedFormat } from 'src/enum.js';
import { automaticFfmpegConcurrency, readFfmpegConcurrency } from 'src/queue/configuration.js';
import { advanceJobProgress, jobSignal } from 'src/queue/context.js';
import { superviseMediaProcess } from 'src/queue/process-lifetime.js';
import { containerMemory } from 'src/queue/sharp-configuration.js';
import { SharpOperationError, imageWorkerDiagnostics, sharpProcessPool } from 'src/queue/sharp-pool.js';
import { SharpResourceLimitError } from 'src/queue/sharp-protocol.js';
import {
  FFMPEG_PROTOCOL_WHITELIST,
  assertSafeMediaFormat,
  countStreamPackets,
  mapFfprobeToVideoInfo,
  probeFfprobeData,
  probeInputFormatName,
  probeStreamPackets,
  runBoundedMediaProcess,
} from 'src/repositories/internal/media-probe.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { renderDarktable } from 'src/utils/darktable-renderer.js';
import {
  DESIGN_PREVIEW_TAGS,
  DesignPreviewUnavailableError,
  DesignRung,
  extractContainerPreview,
  isRenderedDesign,
} from 'src/utils/design-preview.js';
import { advanceExecutionProgress, executionSignal } from 'src/utils/execution-signal.js';
import { LOCATION_DELETE_ARGS, LOCATION_TAG_SELECTORS } from 'src/utils/location-tags.js';
import { ContainerLogSignals, readContainerLogSignals } from 'src/utils/log-video-container.js';
import { mimeTypes } from 'src/utils/mime-types.js';
import { RawRenderError, type RawRenderOptions, renderRawWithLibRaw } from 'src/utils/raw-renderer.js';
import { stillConverters } from 'src/utils/still-converters.js';

// ============================================================================
// Constants & Helper Types
// ============================================================================

type ProgressEvent = {
  frames: number;
  currentFps: number;
  currentKbps: number;
  targetSize: number;
  timemark: string;
  percent?: number;
};

export type ExtractResult = {
  buffer: Buffer;
  format: RawExtractedFormat;
};

const FFMPEG_WAIT_PROGRESS_MS = 30_000;
const FOUR_GIB_BYTES = 4 * 1024 ** 3;

const RAW_PREVIEW_TAGS: ReadonlyArray<{ tag: string; format: RawExtractedFormat }> = [
  { tag: 'JpgFromRaw2', format: RawExtractedFormat.Jpeg },
  { tag: 'JpgFromRaw', format: RawExtractedFormat.Jpeg },
  { tag: 'PreviewJXL', format: RawExtractedFormat.Jxl },
  { tag: 'PreviewImage', format: RawExtractedFormat.Jpeg },
  // FL-1355: small fallback previews; callers requiring minimum dimensions verify them.
  { tag: 'OtherImage', format: RawExtractedFormat.Jpeg },
  { tag: 'ThumbnailImage', format: RawExtractedFormat.Jpeg },
];

const EMBEDDED_STILL_PREVIEW_TAGS = ['PreviewImage', 'ThumbnailImage'] as const;

/** A single-frame cut (thumbnail, moment, keyframe) bypasses the full-encode concurrency queue. */
export const isSingleFrameCut = (options: Pick<TranscodeCommand, 'outputOptions'>) =>
  /(^|\s)-(frames:v|vframes)\s+1(\s|$)/.test(options.outputOptions.join(' '));

/**
 * ExifTool interprets `%f`, `%d`, `%e`, etc. inside `-TagsFromFile` paths.
 * Paths containing `%` are symlinked into a temporary directory under a safe filename.
 */
export const withPercentFreePath = async <T>(source: string, use: (path: string) => Promise<T>): Promise<T> => {
  if (!source.includes('%')) {
    return use(source);
  }
  const folder = await fs.mkdtemp(join(tmpdir(), 'frameleaf-exif-'));
  try {
    const link = join(folder, `source${extname(source).replaceAll('%', '')}`);
    await fs.symlink(source, link);
    return await use(link);
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
};

const isDiskFullError = (error: unknown): boolean => {
  const { code, message } = error as NodeJS.ErrnoException;
  return code === 'ENOSPC' || code === 'EDQUOT' || /no space left/i.test(message ?? '');
};

const nonEmptyText = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);

// ============================================================================
// Media Repository
// ============================================================================

@Injectable()
export class MediaRepository implements OnModuleInit, OnModuleDestroy {
  private hdrCodecProbe?: { value: Promise<HdrCodecCapabilities | null>; expires: number };
  private libplaceboProbe?: Promise<boolean>;
  private readonly ffmpegConcurrency = readFfmpegConcurrency() ?? automaticFfmpegConcurrency();
  private activeFfmpeg = 0;
  private readonly ffmpegWaiters: Array<() => void> = [];
  private developerTurn: Promise<void> = Promise.resolve();

  constructor(private readonly logger: LoggingRepository) {
    this.logger.setContext(MediaRepository.name);
  }

  private readonly logImageWorker = (record: unknown) =>
    this.logger.debugFn(() => `Image worker ${JSON.stringify(record)}`);

  onModuleInit() {
    imageWorkerDiagnostics.subscribe(this.logImageWorker);
    const maxProcs = Math.min(2, Math.max(1, Math.floor(containerMemory() / FOUR_GIB_BYTES)));
    exiftool.batchCluster.setMaxProcs(maxProcs);
  }

  async onModuleDestroy() {
    await sharpProcessPool.close();
    imageWorkerDiagnostics.unsubscribe(this.logImageWorker);
    if (exiftool.batchCluster.spawnedProcCount > 0) {
      await exiftool.end();
    }
  }

  // --------------------------------------------------------------------------
  // Capability Probing & Concurrency Control
  // --------------------------------------------------------------------------

  private async withFfmpegSlot<T>(signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
    signal?.throwIfAborted();
    if (this.activeFfmpeg < this.ffmpegConcurrency) {
      this.activeFfmpeg++;
    } else {
      await new Promise<void>((resolve, reject) => {
        const snapshot = AsyncLocalStorage.snapshot();
        const heartbeat = setInterval(() => snapshot(advanceExecutionProgress, 1), FFMPEG_WAIT_PROGRESS_MS);
        const wake = () => {
          clearInterval(heartbeat);
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        const onAbort = () => {
          clearInterval(heartbeat);
          const index = this.ffmpegWaiters.indexOf(wake);
          if (index !== -1) {
            this.ffmpegWaiters.splice(index, 1);
          }
          reject(signal!.reason);
        };
        this.ffmpegWaiters.push(wake);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }

    try {
      signal?.throwIfAborted();
      return await work();
    } finally {
      const next = this.ffmpegWaiters.shift();
      if (next) {
        next();
      } else {
        this.activeFfmpeg--;
      }
    }
  }

  getHdrCodecCapabilities(): Promise<HdrCodecCapabilities | null> {
    if (this.hdrCodecProbe && this.hdrCodecProbe.expires > Date.now()) {
      return this.hdrCodecProbe.value;
    }
    const value = sharpProcessPool.run('getHdrCodecCapabilities', [], AbortSignal.timeout(2000)).catch(() => null);
    const entry = { value, expires: Infinity };
    this.hdrCodecProbe = entry;
    void value.then((codecs) => {
      if (!codecs) {
        entry.expires = Date.now() + 30_000;
      }
    });
    return value;
  }

  /** FL-1357: verifies libplacebo actually runs (requires a working Vulkan device, not just compilation). */
  hasLibplacebo(): Promise<boolean> {
    this.libplaceboProbe ??= new Promise((resolve) =>
      execFile(
        'ffmpeg',
        [
          '-nostdin',
          '-v',
          'error',
          '-f',
          'lavfi',
          '-i',
          'color=s=64x64:d=0.04',
          '-vf',
          'libplacebo',
          '-frames:v',
          '1',
          '-f',
          'null',
          '-',
        ],
        { timeout: 15_000 },
        (error) => {
          if (error && (error.killed || typeof error.code !== 'number')) {
            this.libplaceboProbe = undefined;
          }
          resolve(!error);
        },
      ),
    );
    return this.libplaceboProbe;
  }

  // --------------------------------------------------------------------------
  // Sharp Pool Passthroughs (HDR, Develop, Stills & Analysis)
  // --------------------------------------------------------------------------

  inspectImageEncoding(input: string | Buffer) {
    return sharpProcessPool.run('inspectImageEncoding', [input]);
  }

  exportPhotoStill(
    input: string,
    output: string,
    format: SharpArguments<'exportPhotoStill'>[2],
    checksum: Buffer,
    signal?: AbortSignal,
  ) {
    return sharpProcessPool.run('exportPhotoStill', [input, output, format, checksum], signal);
  }

  decodeHdrImage(input: string | Buffer, preserveSdrBaseline = false) {
    return sharpProcessPool.run('decodeHdrImage', [input, preserveSdrBaseline]);
  }

  generateHdrRenditions(
    input: string | Buffer,
    outputs: SharpArguments<'generateHdrRenditions'>[1],
    develop?: SharpArguments<'generateHdrRenditions'>[2],
    signal?: AbortSignal,
    checksum?: Buffer,
  ) {
    return sharpProcessPool.run('generateHdrRenditions', [input, outputs, develop, checksum], signal);
  }

  encodeHdrImage(image: SharpArguments<'encodeHdrImage'>[0]) {
    return sharpProcessPool.run('encodeHdrImage', [image]);
  }

  async generateThumbnail(
    input: string | Buffer,
    options: GenerateThumbnailOptions,
    output: string,
    signal?: AbortSignal,
  ): Promise<void> {
    return sharpProcessPool.run('generateThumbnail', [input, options, output], signal);
  }

  async writeCloudUpload(input: string, output: string): Promise<void> {
    return sharpProcessPool.run('writeCloudUpload', [input, output]);
  }

  async writeStrippedStill(
    input: string,
    output: string,
    format: 'jpeg' | 'png',
    colorspace: 'preserve' | 'srgb' = 'preserve',
    signal?: AbortSignal,
  ): Promise<void> {
    return sharpProcessPool.run('writeStrippedStill', [input, output, format, colorspace], signal);
  }

  renderShowPhoto(...args: SharpArguments<'renderShowPhoto'>): Promise<void> {
    return sharpProcessPool.run('renderShowPhoto', args);
  }

  renderDownloadJpeg(input: string, output: string, maxEdge: number | null, signal?: AbortSignal): Promise<void> {
    return sharpProcessPool.run('renderDownloadJpeg', [input, output, maxEdge], signal);
  }

  renderScanCrop(...args: SharpArguments<'renderScanCrop'>): Promise<ImageDimensions> {
    return sharpProcessPool.run('renderScanCrop', args, executionSignal());
  }

  async repairJpeg(input: string, output: string, preview: string, metadataSource: string) {
    return sharpProcessPool.run('repairJpeg', [input, output, preview, metadataSource]);
  }

  async pictureSaved(input: string) {
    return sharpProcessPool.run('pictureSaved', [input]);
  }

  async composeImageGrid(
    inputs: string[],
    options: { cols: number; rows: number; cellSize: number; output: string },
  ): Promise<void> {
    return sharpProcessPool.run('composeImageGrid', [inputs, options]);
  }

  async composeFilmstrip(...args: SharpArguments<'composeFilmstrip'>): Promise<void> {
    return sharpProcessPool.run('composeFilmstrip', args);
  }

  async filmstripFrameGrids(...args: SharpArguments<'filmstripFrameGrids'>): Promise<number[][]> {
    return sharpProcessPool.run('filmstripFrameGrids', args);
  }

  async renderDevelopGeometry(
    input: Buffer,
    raw: RawImageInfo,
    plan: DevelopGeometryPlan,
  ): Promise<{ data: Buffer; info: RawImageInfo }> {
    return sharpProcessPool.run('renderDevelopGeometry', [input, raw, plan]);
  }

  async encodeDevelopOutput(
    input: Buffer,
    raw: RawImageInfo,
    options: {
      detail: DevelopDetailPlan;
      colorspace: string;
      format: ImageFormat;
      quality: number;
      progressive?: boolean;
      size?: number;
    },
    output?: string,
  ): Promise<Buffer | undefined> {
    return sharpProcessPool.run('encodeDevelopOutput', [input, raw, options, output]);
  }

  async extractAssetPalette(input: string | Buffer, options: DecodeToBufferOptions) {
    return sharpProcessPool.run('extractAssetPalette', [input, options]);
  }

  async generateThumbhash(input: string | Buffer, options: GenerateThumbhashOptions): Promise<Buffer> {
    return sharpProcessPool.run('generateThumbhash', [input, options]);
  }

  async normalizeDevelopArtifact(
    input: string,
    kind: 'mask' | 'fill',
  ): Promise<{ data: Buffer; width: number; height: number }> {
    return sharpProcessPool.run('normalizeDevelopArtifact', [input, kind]);
  }

  async decodeDevelopArtifact(
    input: string,
    kind: 'mask' | 'fill',
  ): Promise<{ data: Buffer; width: number; height: number; channels: 1 | 4 }> {
    return sharpProcessPool.run('decodeDevelopArtifact', [input, kind]);
  }

  async getImageMetadata(input: string | Buffer): Promise<ImageDimensions & { isTransparent: boolean }> {
    return sharpProcessPool.run('getImageMetadata', [input]);
  }

  async getOrientedSize(input: string): Promise<ImageDimensions> {
    return sharpProcessPool.run('getOrientedSize', [input]);
  }

  measureImageQuality(input: string): Promise<SharpResult<'measureImageQuality'>> {
    return sharpProcessPool.run('measureImageQuality', [input]);
  }

  async scoreThumbnailCandidate(input: string): Promise<number> {
    return sharpProcessPool.run('scoreThumbnailCandidate', [input]);
  }

  // --------------------------------------------------------------------------
  // RAW, Design & Still Decode Ladders + Fonts
  // --------------------------------------------------------------------------

  async extract(input: string): Promise<ExtractResult | null> {
    for (const { tag, format } of RAW_PREVIEW_TAGS) {
      try {
        const buffer = await exiftool.extractBinaryTagToBuffer(tag, input);
        this.logger.debug(`Successfully extracted ${tag} buffer from image`);
        return { buffer, format };
      } catch (error: any) {
        this.logger.debug(`Could not extract ${tag} buffer from image: ${error}`);
      }
    }
    return null;
  }

  /**
   * FL-1355: unified RAW decode ladder (LibRaw -> darktable -> embedded preview).
   * Cancellation, I/O errors, and full-disk errors propagate immediately without stepping down.
   */
  async renderRaw(
    input: string,
    { signal, developer = true, ...options }: RawRenderOptions & { signal?: AbortSignal; developer?: boolean } = {},
  ): Promise<{ rung: 'libraw' | 'darktable' | 'preview'; buffer: Buffer; failure?: RawRenderError }> {
    let failure: RawRenderError;
    try {
      return { rung: 'libraw', buffer: await renderRawWithLibRaw(input, signal, options) };
    } catch (error) {
      if (
        !(error instanceof RawRenderError) ||
        error.reason === 'cancelled' ||
        error.reason === 'io' ||
        error.code === 'ENOSPC' ||
        error.code === 'EDQUOT'
      ) {
        throw error;
      }
      failure = error;
    }

    if (developer && failure.reason !== 'timeout' && failure.reason !== 'resource_limit') {
      const turn = this.developerTurn.then(() =>
        renderDarktable(input, { version: 2, renderer: 'darktable/5.6.1' }, signal),
      );
      this.developerTurn = turn.then(() => {}).catch(() => {});
      try {
        return { rung: 'darktable', buffer: await turn, failure };
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof ServiceUnavailableException) {
          throw new RawRenderError('resource_limit', 'ERR_RAW_DEVELOPER_BUSY', error);
        }
        if (isDiskFullError(error)) {
          throw error;
        }
        this.logger.debug(`RAW development engine could not render either: ${error}`);
      }
    }

    const embedded = await this.extract(input);
    signal?.throwIfAborted();
    if (embedded) {
      return { rung: 'preview', buffer: embedded.buffer, failure };
    }
    failure.ladderExhausted = true;
    throw failure;
  }

  async decodeImage(
    input: string | Buffer,
    options: DecodeToBufferOptions,
  ): Promise<Omit<SharpResult<'decodeImage'>, 'rung'> & { rung?: StillRung; designRung?: DesignRung }> {
    return this.dispatchStillOrDesign(
      input,
      options,
      (source, decodeOptions) => sharpProcessPool.run('decodeImage', [source, decodeOptions]),
      true,
    );
  }

  async generateImageThumbnails(
    ...args: SharpArguments<'generateImageThumbnails'>
  ): Promise<Omit<SharpResult<'generateImageThumbnails'>, 'rung'> & { rung?: StillRung; designRung?: DesignRung }> {
    const [input, options, batch] = args;
    return this.dispatchStillOrDesign(
      input,
      options,
      (source, decodeOptions) => sharpProcessPool.run('generateImageThumbnails', [source, decodeOptions, batch]),
      false,
    );
  }

  async generatePersonThumbnail(
    ...args: SharpArguments<'generatePersonThumbnail'>
  ): Promise<Omit<SharpResult<'generatePersonThumbnail'>, 'rung'> & { rung?: StillRung; designRung?: DesignRung }> {
    const [input, options, personOptions, output] = args;
    return this.dispatchStillOrDesign(
      input,
      options,
      (source, decodeOptions) =>
        sharpProcessPool.run('generatePersonThumbnail', [source, decodeOptions, personOptions, output]),
      false,
    );
  }

  async readFontFacts(path: string, filename: string): Promise<{ facts: FontFacts; sample: string }> {
    const script = fileURLToPath(new URL('../utils/font-facts-cli.js', import.meta.url));
    const stdout = await new Promise<string>((resolve, reject) =>
      execFile(
        process.execPath,
        ['--max-old-space-size=512', script, path, filename],
        { timeout: 30_000, maxBuffer: 8 * 1024 * 1024, signal: executionSignal() },
        (error, output) => (error ? reject(error) : resolve(output)),
      ),
    );
    return JSON.parse(stdout);
  }

  renderFontSpecimen(...args: SharpArguments<'renderFontSpecimen'>): Promise<Buffer> {
    const signals = [executionSignal(), AbortSignal.timeout(60_000)].filter(Boolean) as AbortSignal[];
    return sharpProcessPool.run('renderFontSpecimen', args, AbortSignal.any(signals));
  }

  private dispatchStillOrDesign<T extends { rung: StillRung }>(
    input: string | Buffer,
    options: DecodeToBufferOptions,
    run: (source: string | Buffer, decodeOptions: DecodeToBufferOptions) => Promise<T>,
    decodeOnly: boolean,
  ): Promise<Omit<T, 'rung'> & { rung?: StillRung; designRung?: DesignRung }> {
    if (typeof input === 'string' && !options.raw && mimeTypes.isDesign(input)) {
      return this.onDesignLadder(input, (source) => run(source, options), decodeOnly);
    }
    return this.stillLadder(input, options, run, decodeOnly ? () => true : (error) => error.decodeFailure);
  }

  private async extractDesignPreview(input: string): Promise<{ buffer: Buffer; rung: DesignRung } | null> {
    const container = await extractContainerPreview(input);
    if (container) {
      return { buffer: container, rung: 'container' };
    }
    for (const tag of DESIGN_PREVIEW_TAGS) {
      try {
        return { buffer: await exiftool.extractBinaryTagToBuffer(tag, input), rung: 'embedded' };
      } catch (error: any) {
        this.logger.debug(`Could not extract ${tag} from design file: ${error}`);
      }
    }
    return null;
  }

  private async onDesignLadder<T extends object>(
    input: string,
    run: (source: string | Buffer) => Promise<T>,
    decodeOnly: boolean,
  ): Promise<T & { designRung: DesignRung }> {
    if (isRenderedDesign(input)) {
      try {
        return { ...(await run(input)), designRung: 'rendered' };
      } catch (error) {
        executionSignal()?.throwIfAborted();
        const stepsDown =
          error instanceof SharpResourceLimitError ||
          (error instanceof SharpOperationError && (decodeOnly || error.decodeFailure));
        if (!stepsDown) {
          throw error;
        }
        this.logger.debug(`Design file was not rendered, looking for its own preview: ${error.message}`);
      }
    }

    const preview = await this.extractDesignPreview(input);
    if (!preview) {
      throw new DesignPreviewUnavailableError(input);
    }
    return { ...(await run(preview.buffer)), designRung: preview.rung };
  }

  private async stillLadder<T extends { rung: StillRung }>(
    input: string | Buffer,
    options: DecodeToBufferOptions,
    decode: (source: string | Buffer, options: DecodeToBufferOptions) => Promise<T>,
    isDecodeFailure: (error: SharpOperationError) => boolean,
  ): Promise<T> {
    let failure: SharpOperationError;
    try {
      return await decode(input, options);
    } catch (error) {
      executionSignal()?.throwIfAborted();
      if (
        !(error instanceof SharpOperationError) ||
        !isDecodeFailure(error) ||
        typeof input !== 'string' ||
        options.raw ||
        options.ladder === 'strict'
      ) {
        throw error;
      }
      failure = error;
    }

    await fs.access(input, fs.constants.R_OK).catch(() => {
      throw failure;
    });

    if (mimeTypes.isRaw(input)) {
      const rendered = await renderRawWithLibRaw(input, executionSignal());
      return decode(rendered, { ...options, orientation: undefined });
    }

    const convertedOptions: DecodeToBufferOptions = {
      ...options,
      processInvalidImages: true,
      orientation: await this.readOrientation(input),
    };

    const folder = await fs.mkdtemp(join(tmpdir(), 'frameleaf-still-'));
    try {
      const safeExt = extname(input)
        .toLowerCase()
        .replaceAll(/[^.a-z0-9]/g, '');
      let source = join(folder, `source${safeExt}`);
      await fs.symlink(input, source).catch(() => {
        source = input;
      });

      for (const { rung, extension, convert } of stillConverters(input)) {
        const output = join(folder, `${rung}${extension}`);
        try {
          await convert(source, output, executionSignal());
        } catch (error) {
          executionSignal()?.throwIfAborted();
          this.logger.debug(`Could not open ${input} with ${rung}: ${error}`);
          continue;
        }
        try {
          return { ...(await decode(output, convertedOptions)), rung };
        } catch (error) {
          executionSignal()?.throwIfAborted();
          this.rethrowUnlessDecodeFailure(error, isDecodeFailure);
          this.logger.debug(`Could not read what ${rung} made of ${input}: ${error}`);
        }
      }
    } finally {
      await fs.rm(folder, { recursive: true, force: true });
    }

    if (options.ladder !== 'pixels') {
      const preview = await this.extractEmbeddedPreview(input);
      if (preview) {
        try {
          return { ...(await decode(preview, convertedOptions)), rung: 'embedded' };
        } catch (error) {
          executionSignal()?.throwIfAborted();
          this.rethrowUnlessDecodeFailure(error, isDecodeFailure);
          this.logger.debug(`Could not open the preview inside ${input}: ${error}`);
        }
      }
    }

    throw new SharpOperationError(`Unsupported image: no decoder could open it (${failure.message})`, true);
  }

  private rethrowUnlessDecodeFailure(error: unknown, isDecodeFailure: (error: SharpOperationError) => boolean) {
    if (!(error instanceof SharpOperationError) || !isDecodeFailure(error)) {
      throw error;
    }
  }

  private async readOrientation(input: string): Promise<ExifOrientation> {
    try {
      const { Orientation } = await exiftool.readRaw(input, { readArgs: ['-Orientation', '-n'] });
      const orientation = Number(Orientation);
      return orientation >= 1 && orientation <= 8 ? (orientation as ExifOrientation) : ExifOrientation.Horizontal;
    } catch {
      return ExifOrientation.Horizontal;
    }
  }

  private async extractEmbeddedPreview(input: string): Promise<Buffer | null> {
    for (const tag of EMBEDDED_STILL_PREVIEW_TAGS) {
      try {
        return await exiftool.extractBinaryTagToBuffer(tag, input);
      } catch {
        // Preview tag absent on this file.
      }
    }
    return null;
  }

  // --------------------------------------------------------------------------
  // EXIF Metadata & LUT Helpers
  // --------------------------------------------------------------------------

  async writeExif(tags: Partial<Exif>, output: string): Promise<boolean> {
    try {
      const tagsToWrite: WriteTags = {
        ExifImageWidth: tags.exifImageWidth,
        ExifImageHeight: tags.exifImageHeight,
        DateTimeOriginal: tags.dateTimeOriginal && ExifDateTime.fromMillis(tags.dateTimeOriginal.getTime()),
        ModifyDate: tags.modifyDate && ExifDateTime.fromMillis(tags.modifyDate.getTime()),
        TimeZone: tags.timeZone,
        GPSLatitude: tags.latitude,
        GPSLongitude: tags.longitude,
        ProjectionType: tags.projectionType,
        City: tags.city,
        Country: tags.country,
        Make: tags.make,
        Model: tags.model,
        LensModel: tags.lensModel,
        Fnumber: tags.fNumber?.toFixed(1),
        FocalLength: tags.focalLength?.toFixed(1),
        ISO: tags.iso,
        ExposureTime: tags.exposureTime,
        ProfileDescription: tags.profileDescription,
        ColorSpace: tags.colorspace,
        Rating: tags.rating === null ? 0 : tags.rating,
        'Orientation#': tags.orientation ? Number(tags.orientation) : undefined,
      };

      await exiftool.write(output, tagsToWrite, {
        ignoreMinorErrors: true,
        writeArgs: ['-overwrite_original'],
      });
      return true;
    } catch (error: any) {
      this.logger.warn(`Could not write exif data to image: ${error.message}`);
      return false;
    }
  }

  async removeLocation(path: string): Promise<boolean> {
    try {
      await exiftool.write(path, {}, { writeArgs: [...LOCATION_DELETE_ARGS, '-overwrite_original'] });
      return true;
    } catch (error: any) {
      this.logger.warn(`Could not remove the location from ${path}: ${error.message}`);
      return false;
    }
  }

  async copyTagGroup(tagGroup: string, source: string, target: string): Promise<boolean> {
    try {
      await withPercentFreePath(source, (from) =>
        exiftool.write(
          target,
          {},
          {
            ignoreMinorErrors: true,
            writeArgs: ['-TagsFromFile', from, `-${tagGroup}:all>${tagGroup}:all`, '-overwrite_original'],
          },
        ),
      );
      return true;
    } catch (error: any) {
      this.logger.warn(`Could not copy tag data to image: ${error.message}`);
      return false;
    }
  }

  async copyDownloadMetadata(source: string, target: string, { removeLocation }: { removeLocation: boolean }) {
    try {
      await withPercentFreePath(source, (from) =>
        exiftool.write(
          target,
          {},
          {
            ignoreMinorErrors: true,
            writeArgs: [
              '-TagsFromFile',
              from,
              '-EXIF:all',
              '-XMP:all',
              '-IPTC:all',
              '--Orientation',
              '--IFD1:all',
              '--ICC_Profile:all',
              ...(removeLocation ? LOCATION_TAG_SELECTORS.map((selector) => `-${selector}`) : []),
              '-overwrite_original',
            ],
          },
        ),
      );
    } catch (error: any) {
      this.logger.warn(`Could not copy metadata into a download: ${error.message}`);
      return false;
    }
    if (removeLocation && !(await this.removeLocation(target))) {
      throw new Error('DOWNLOAD_LOCATION_NOT_REMOVED');
    }
    return true;
  }

  async readContainerLogSignals(input: string): Promise<ContainerLogSignals> {
    const handle = await fs.open(input, 'r');
    try {
      const { size } = await handle.stat();
      return await readContainerLogSignals(async (position, length) => {
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buffer, 0, length, position);
        return buffer.subarray(0, bytesRead);
      }, size);
    } finally {
      await handle.close();
    }
  }

  async ensureColorLut(fileName: string, build: () => string): Promise<string> {
    if (!/^[\w.-]+$/.test(fileName)) {
      throw new Error(`Invalid colour LUT file name: ${fileName}`);
    }
    const folder = join(tmpdir(), 'frameleaf-color-luts');
    const target = join(folder, fileName);
    try {
      await fs.access(target);
      return target;
    } catch {
      // Build on first use or after temp cleanup.
    }
    await fs.mkdir(folder, { recursive: true });
    const partial = `${target}.${process.pid}.${randomUUID()}.partial`;
    try {
      await fs.writeFile(partial, build());
      await fs.rename(partial, target);
    } catch (error) {
      await fs.rm(partial, { force: true });
      throw error;
    }
    return target;
  }

  // --------------------------------------------------------------------------
  // Video Probing, Packet Inspection & Transcoding
  // --------------------------------------------------------------------------

  async probe(input: string, options?: ProbeOptions): Promise<VideoInfo> {
    const data = await probeFfprobeData(input, options?.countFrames ? ['-count_packets'] : [], options?.signal);
    return mapFfprobeToVideoInfo(data, options);
  }

  async inspectPlaybackCopy(input: string, signal?: AbortSignal): Promise<PlaybackCopyFacts> {
    const { streams } = await probeFfprobeData(input, ['-select_streams', 'v:0'], signal);
    const stream = streams.find((candidate) => candidate.codec_type === 'video');
    if (!stream) {
      throw new Error('The playback copy has no picture');
    }

    const pixels = await runBoundedMediaProcess({
      command: 'ffmpeg',
      args: [
        '-hide_banner',
        '-v',
        'error',
        '-protocol_whitelist',
        FFMPEG_PROTOCOL_WHITELIST,
        '-ss',
        '0.5',
        '-i',
        input,
        '-frames:v',
        '1',
        '-vf',
        'scale=64:36:flags=area,format=rgb24',
        '-f',
        'rawvideo',
        'pipe:1',
      ],
      signal,
      deadlineMs: 30_000,
      stderrTailChars: 4096,
      exitErrorMessage: (_code, stderr) => `ffmpeg could not read a frame: ${stderr}`,
    });

    if (pixels.length < 3) {
      throw new Error('ffmpeg could not read a frame: ');
    }

    let lumaSum = 0;
    for (let index = 0; index + 2 < pixels.length; index += 3) {
      lumaSum += 0.2126 * pixels[index] + 0.7152 * pixels[index + 1] + 0.0722 * pixels[index + 2];
    }

    return {
      codecName: nonEmptyText(stream.codec_name),
      codecTag: nonEmptyText(stream.codec_tag_string),
      colorPrimaries: nonEmptyText(stream.color_primaries),
      colorTransfer: nonEmptyText(stream.color_transfer),
      meanLuma: Math.round((lumaSum / (pixels.length / 3)) * 10) / 10,
    };
  }

  /**
   * FL-2043: how alike two movies are, picture by picture: the structural similarity (SSIM, 0 to 1) of
   * their grey pictures at each 1/`rate` second, until the shorter one ends. When only one of them is
   * HDR it is tone mapped first, so the two are compared as they would look on the same screen.
   */
  async compareVideoFrames(
    first: string,
    second: string,
    { width, height, rate }: { width: number; height: number; rate: number },
    signal?: AbortSignal,
  ): Promise<number[]> {
    signal?.throwIfAborted();
    const transfers = await Promise.all(
      [first, second].map(async (path) => {
        const { streams } = await probeFfprobeData(path, ['-select_streams', 'v:0'], signal);
        return streams[0]?.color_transfer ?? '';
      }),
    );
    const [firstHdr, secondHdr] = transfers.map((transfer) => ['smpte2084', 'arib-std-b67'].includes(transfer));
    // Rounded up, picture n is the one on screen at n/rate; the default shows one from after it.
    const small = (tonemap: boolean) =>
      `fps=${rate}:round=up,${tonemap ? 'tonemapx=tonemap=hable:desat=0:p=bt709:t=bt709:m=bt709:r=tv:peak=100:format=yuv420p,' : ''}scale=${width}:${height}:flags=area,format=gray,setsar=1`;
    const protocols = ['-protocol_whitelist', FFMPEG_PROTOCOL_WHITELIST];
    const child = spawn(
      'ffmpeg',
      [
        '-hide_banner',
        '-v',
        'error',
        '-nostdin',
        ...protocols,
        '-i',
        first,
        ...protocols,
        '-i',
        second,
        '-filter_complex',
        `[0:v:0]${small(firstHdr && !secondHdr)}[a];[1:v:0]${small(secondHdr && !firstHdr)}[b];[a][b]ssim=stats_file=-:shortest=1`,
        '-an',
        '-sn',
        '-dn',
        '-f',
        'null',
        '-',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const lifetime = superviseMediaProcess(child, { signal, progress: () => {} });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-4096);
    });
    const closed = new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    // Handled here too, so a spawn failure while the lines are read is not an unhandled rejection.
    closed.catch(() => {});
    const scores: number[] = [];
    for await (const line of createInterface({ input: child.stdout })) {
      const score = Number(/ All:([\d.]+)/.exec(line)?.[1]);
      if (Number.isFinite(score)) {
        scores.push(score);
        lifetime.progress(scores.length);
      }
    }
    const code = await closed;
    if (lifetime.error() || code !== 0) {
      throw lifetime.error() ?? new Error(`ffmpeg could not compare the movies: ${stderr.trim()}`);
    }
    return scores;
  }

  async probeEmbeddedSubtitles(input: string) {
    const data = await probeFfprobeData(input, ['-select_streams', 's']);
    const streams = data.streams.map((stream) => ({
      codec: stream.codec_name ?? null,
      language: stream.tags?.language ?? null,
      default: stream.disposition?.default ?? 0,
      forced: stream.disposition?.forced ?? 0,
    }));
    if (streams.length !== 1) {
      return { streams, content: '' };
    }

    const decoded = await runBoundedMediaProcess({
      command: 'ffmpeg',
      args: [
        '-v',
        'error',
        '-nostdin',
        '-protocol_whitelist',
        FFMPEG_PROTOCOL_WHITELIST,
        '-threads',
        '1',
        '-i',
        input,
        '-map',
        '0:s:0',
        '-c:s',
        'srt',
        '-f',
        'srt',
        'pipe:1',
      ],
      signal: executionSignal(),
      deadlineMs: 10_000,
      maxStdoutBytes: 1024 * 1024,
      maxStderrBytes: 65_536,
      stdoutLimitMessage: 'Subtitle decode exceeds its resource limit',
      stderrLimitMessage: 'Subtitle diagnostics exceed their resource limit',
      stderrTailChars: 0,
      exitErrorMessage: () => 'Subtitle decode refused',
    });

    return { streams, content: decoded.toString('utf8') };
  }

  async probeHdrMastering(input: string, streamIndex: number): Promise<Record<string, unknown>[]> {
    const data = (await probeFfprobeData(input, [
      '-select_streams',
      String(streamIndex),
      '-read_intervals',
      '%+#1',
      '-show_frames',
    ])) as FfprobeData & { frames?: { side_data_list?: Record<string, unknown>[] }[] };
    const stream = data.streams[0] as (FfprobeStream & { side_data_list?: Record<string, unknown>[] }) | undefined;
    return [...(stream?.side_data_list ?? []), ...(data.frames?.[0]?.side_data_list ?? [])];
  }

  countPackets(
    input: string,
    streamIndex: number,
    signal: AbortSignal | undefined = executionSignal(),
  ): Promise<Required<PacketFacts>> {
    return countStreamPackets(input, streamIndex, signal);
  }

  probePackets(
    input: string,
    streamIndex: number,
    options?: { maxPackets?: number; signal?: AbortSignal; onProgress?: () => void; framePts?: boolean },
  ): Promise<VideoPacketInfo | null> {
    return probeStreamPackets(input, streamIndex, options);
  }

  async transcode(
    input: string,
    output: string | Writable,
    options: TranscodeCommand,
    signal: AbortSignal | undefined = jobSignal(),
  ): Promise<void> {
    signal?.throwIfAborted();
    await this.assertSafeTranscodeInput(input, options.inputOptions, signal);
    if (!options.twoPass) {
      await (isSingleFrameCut(options)
        ? this.runTranscodePass(input, output, options, signal)
        : this.withFfmpegSlot(signal, () => this.runTranscodePass(input, output, options, signal)));
      return;
    }

    if (typeof output !== 'string') {
      throw new TypeError('Two-pass transcoding does not support writing to a stream');
    }

    try {
      await this.withFfmpegSlot(signal, async () => {
        await this.runTranscodePass(input, '/dev/null', options, signal, { pass: 1, passLogFile: output });
        signal?.throwIfAborted();
        await this.runTranscodePass(input, output, options, signal, { pass: 2, passLogFile: output });
      });
    } finally {
      await Promise.all([fs.rm(`${output}-0.log`, { force: true }), fs.rm(`${output}-0.log.mbtree`, { force: true })]);
    }
  }

  private runTranscodePass(
    input: string,
    target: string | Writable,
    options: TranscodeCommand,
    signal: AbortSignal | undefined,
    twoPass?: { pass: 1 | 2; passLogFile: string },
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const command = this.configureFfmpegCall(input, target, options);
      if (twoPass) {
        command.addOptions('-pass', String(twoPass.pass)).addOptions('-passlogfile', twoPass.passLogFile);
        if (twoPass.pass === 1) {
          command.addOptions('-f null');
        }
      }

      let killTimer: ReturnType<typeof setTimeout> | undefined;
      let pid: number | undefined;
      let lastFrames = 0;

      const abort = () => {
        command.kill('SIGTERM');
        killTimer ??= setTimeout(() => command.kill('SIGKILL'), 5000);
      };

      const cleanup = () => {
        if (pid) {
          parentPort?.postMessage({ type: 'queue-child', pid, active: false });
        }
        signal?.removeEventListener('abort', abort);
        clearTimeout(killTimer);
      };

      command
        .on('start', () => {
          pid = (command as unknown as { ffmpegProc?: { pid?: number } }).ffmpegProc?.pid;
          if (pid) {
            parentPort?.postMessage({ type: 'queue-child', pid, active: true });
          }
        })
        .on('progress', (progress: ProgressEvent) => {
          if (progress.frames > lastFrames) {
            advanceJobProgress(progress.frames - lastFrames);
            lastFrames = progress.frames;
          }
        })
        .on('error', (error) => {
          cleanup();
          reject(error);
        })
        .on('end', () => {
          cleanup();
          if (signal?.aborted) {
            reject(signal.reason);
          } else {
            resolve();
          }
        });

      signal?.addEventListener('abort', abort, { once: true });
      command.run();
      if (signal?.aborted) {
        abort();
      }
    });
  }

  private async assertSafeTranscodeInput(
    input: string,
    inputOptions: string[],
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const hasExplicitFormat = inputOptions.some(
      (option, index) => option === '-f' || option.startsWith('-f ') || (index > 0 && inputOptions[index - 1] === '-f'),
    );
    if (hasExplicitFormat) {
      return;
    }

    const isFile = await fs
      .stat(input)
      .then((stats) => stats.isFile())
      .catch(() => false);
    if (!isFile) {
      return;
    }

    const handle = await fs.open(input, 'r');
    try {
      const header = Buffer.alloc(512);
      const { bytesRead } = await handle.read(header, 0, header.length, 0);
      const prefix = header.subarray(0, bytesRead).toString('utf8').trimStart();
      if (
        prefix.startsWith('#EXTM3U') ||
        /^ffconcat\s+version\b/i.test(prefix) ||
        /^<(?:!doctype|mpd|\?xml[\s\S]*<mpd)\b/i.test(prefix)
      ) {
        throw new Error('Unsupported media container format: playlist');
      }
    } finally {
      await handle.close();
    }

    let formatName: string | undefined;
    try {
      formatName = await probeInputFormatName(input, signal);
    } catch (error) {
      if (signal?.aborted) {
        throw error;
      }
      // If ffprobe cannot parse a raw/damaged file, let ffmpeg emit its normal error (still restricted by -protocol_whitelist).
      return;
    }
    assertSafeMediaFormat(formatName);
  }

  private configureFfmpegCall(input: string, output: string | Writable, options: TranscodeCommand) {
    const hasExplicitThreads = options.outputOptions.some(
      (option) => option === '-threads' || option.startsWith('-threads '),
    );
    const hasProtocolWhitelist = options.inputOptions.some(
      (option) => option === '-protocol_whitelist' || option.startsWith('-protocol_whitelist '),
    );
    const inputOptions = hasProtocolWhitelist
      ? options.inputOptions
      : ['-protocol_whitelist', FFMPEG_PROTOCOL_WHITELIST, ...options.inputOptions];
    const outputOptions =
      !hasExplicitThreads && containerMemory() < FOUR_GIB_BYTES
        ? [...options.outputOptions, '-threads 2']
        : options.outputOptions;

    const call = ffmpeg(input, { niceness: 10 })
      .inputOptions(inputOptions)
      .outputOptions(outputOptions)
      .output(output)
      .on('start', (command: string) => this.logger.debug(command))
      .on('error', (error, _, stderr) => this.logger.error(stderr || error));

    const { frameCount, percentInterval } = options.progress;
    const frameInterval = Math.ceil(frameCount / (100 / percentInterval));
    if (this.logger.isLevelEnabled(LogLevel.Debug) && frameCount && frameInterval) {
      let lastLoggedFrame = 0;
      const outputLabel = output instanceof Writable ? 'stream' : output.split('/').pop();
      call.on('progress', (progress: ProgressEvent) => {
        if (progress.frames - lastLoggedFrame < frameInterval) {
          return;
        }
        lastLoggedFrame = progress.frames;
        const percent = ((progress.frames / frameCount) * 100).toFixed(2);
        const remainingMs = progress.currentFps
          ? Math.floor((frameCount - progress.frames) / progress.currentFps) * 1000
          : 0;
        const eta = remainingMs ? Duration.fromMillis(remainingMs).rescale().toHuman({ unitDisplay: 'narrow' }) : '';
        this.logger.debug(
          `Transcoding ${percent}% done${eta ? `, estimated ${eta} remaining` : ''} for output ${outputLabel}`,
        );
      });
    }

    return call;
  }
}
