import { Injectable, OnModuleDestroy, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { ExifDateTime, WriteTags, exiftool } from 'exiftool-vendored';
import ffmpeg, { FfprobeData, FfprobeStream } from 'fluent-ffmpeg';
import { camelCase, upperFirst } from 'lodash-es';
import { Duration } from 'luxon';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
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
import type { DevelopDetailPlan, DevelopGeometryPlan } from 'src/utils/develop-recipe.js';
import type { FontFacts } from 'src/utils/font-file.js';
import type { PlaybackCopyFacts } from 'src/utils/playback-self-test.js';
import { Exif } from 'src/database.js';
import {
  AacProfile,
  Av1Profile,
  ColorMatrix,
  ColorPrimaries,
  ColorTransfer,
  DvProfile,
  DvSignalCompatibility,
  ExifOrientation,
  H264Profile,
  HevcProfile,
  ImageFormat,
  LogLevel,
  RawExtractedFormat,
} from 'src/enum.js';
import { automaticFfmpegConcurrency, readFfmpegConcurrency } from 'src/queue/configuration.js';
import { advanceJobProgress, jobSignal } from 'src/queue/context.js';
import { superviseMediaProcess } from 'src/queue/process-lifetime.js';
import { containerMemory } from 'src/queue/sharp-configuration.js';
import { SharpOperationError, imageWorkerDiagnostics, sharpProcessPool } from 'src/queue/sharp-pool.js';
import { SharpResourceLimitError } from 'src/queue/sharp-protocol.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { type PacketFacts, packetSummary } from 'src/utils/cloud-ml-job.js';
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
import { parseFfprobeColorRange } from 'src/utils/media-policy.js';
import { mimeTypes } from 'src/utils/mime-types.js';
import { tryParseRational } from 'src/utils/rational-time.js';
import { RawRenderError, type RawRenderOptions, renderRawWithLibRaw } from 'src/utils/raw-renderer.js';
import { sourceTimecodeOf } from 'src/utils/source-timecode.js';
import { stillConverters } from 'src/utils/still-converters.js';

/**
 * FL-1489: the largest value a PostgreSQL `integer` column holds. ffprobe reports 64-bit numbers
 * and a damaged file can carry nonsense in them; one that does not fit where it is stored is not
 * a measurement, and sending it on fails the whole metadata statement for that video.
 */
const POSTGRES_INT_MAX = 2_147_483_647;

const probe = (input: string, options: string[], signal = executionSignal()): Promise<FfprobeData> => {
  signal?.throwIfAborted();
  const child = spawn('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', ...options, input], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const lifetime = superviseMediaProcess(child, { signal });
  const chunks: Buffer[] = [];
  let bytes = 0;
  let stderr = '';
  let failure: Error | undefined;
  child.stdout.on('data', (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > 16 * 1024 * 1024) {
      lifetime.stop(new Error('Media probe output exceeds its resource limit'));
      return;
    }
    chunks.push(chunk);
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-65_536);
  });
  child.on('error', (error) => {
    failure = error;
  });
  return new Promise((resolve, reject) => {
    child.once('close', (code) => {
      if (lifetime.error() || failure || code !== 0)
        return reject(lifetime.error() ?? failure ?? new Error(`ffprobe exited with code ${code}: ${stderr}`));
      try {
        const data = JSON.parse(Buffer.concat(chunks).toString()) as FfprobeData;
        if (!Array.isArray(data.streams) || !data.format) throw new Error('Media probe returned an invalid result');
        // The previous parser flattened side-data fields, including rotation and Dolby Vision.
        for (const stream of data.streams) {
          const sideData = (stream as FfprobeStream & { side_data_list?: Record<string, unknown>[] }).side_data_list;
          for (const entry of sideData ?? []) Object.assign(stream, entry);
        }
        resolve(data);
      } catch (error) {
        reject(error);
      }
    });
  });
};

/** Whether ffprobe's dump of a display matrix (three `offset: a b c` rows) flips the picture. */
const isMirroredMatrix = (matrix: unknown): boolean => {
  if (typeof matrix !== 'string') {
    return false;
  }
  const [first, second] = matrix
    .trim()
    .split('\n')
    .map((row) => row.replace(/^.*:/, '').trim().split(/\s+/).map(Number));
  return !!second && first[0] * second[1] < first[1] * second[0];
};

const pascalCase = (str: string) => upperFirst(camelCase(str.toLowerCase()));

type ProgressEvent = {
  frames: number;
  currentFps: number;
  currentKbps: number;
  targetSize: number;
  timemark: string;
  percent?: number;
};

const FFMPEG_WAIT_PROGRESS_MS = 30_000;

/** A cut of one frame (thumbnail, moment, keyframe) is short and light, so it never waits behind an encode. */
export const isSingleFrameCut = (options: Pick<TranscodeCommand, 'outputOptions'>) =>
  /(^|\s)-(frames:v|vframes)\s+1(\s|$)/.test(options.outputOptions.join(' '));

export type ExtractResult = {
  buffer: Buffer;
  format: RawExtractedFormat;
};

/**
 * exiftool reads `%f`, `%d`, `%e` and the like in a `-TagsFromFile` path as parts of the target's name, and `%%` does
 * not escape them: a source named `%fx.jpg` is read as `<target>x.jpg`. A source path with a `%` is handed over as a
 * `%`-free link to it in a private temporary folder, removed afterwards.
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

@Injectable()
export class MediaRepository implements OnModuleInit, OnModuleDestroy {
  private hdrCodecProbe?: { value: Promise<HdrCodecCapabilities | null>; expires: number };
  private ffmpegConcurrency = readFfmpegConcurrency() ?? automaticFfmpegConcurrency();
  private activeFfmpeg = 0;
  private ffmpegWaiters: Array<() => void> = [];

  /**
   * Limits full encodes only. A waiting job keeps reporting progress, so its deadline measures work and never the
   * wait behind another video's encode (FL-2212: three such timeouts set the waiting video aside).
   */
  private async withFfmpegSlot<T>(signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
    signal?.throwIfAborted();
    if (this.activeFfmpeg < this.ffmpegConcurrency) {
      this.activeFfmpeg++;
    } else {
      await new Promise<void>((resolve, reject) => {
        const inJob = AsyncLocalStorage.snapshot();
        const waiting = setInterval(() => inJob(advanceExecutionProgress, 1), FFMPEG_WAIT_PROGRESS_MS);
        const wake = () => {
          clearInterval(waiting);
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        const onAbort = () => {
          clearInterval(waiting);
          const index = this.ffmpegWaiters.indexOf(wake);
          if (index !== -1) this.ffmpegWaiters.splice(index, 1);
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
        // Transfer the counted permit directly to the next waiter so no concurrent entrant can slip past the limit.
        next();
      } else {
        this.activeFfmpeg--;
      }
    }
  }

  getHdrCodecCapabilities(): Promise<HdrCodecCapabilities | null> {
    if (this.hdrCodecProbe && this.hdrCodecProbe.expires > Date.now()) return this.hdrCodecProbe.value;
    const value = sharpProcessPool.run('getHdrCodecCapabilities', [], AbortSignal.timeout(2000)).catch(() => null);
    const probe = { value, expires: Infinity };
    this.hdrCodecProbe = probe;
    void value.then((codec) => {
      // Installed codecs do not change without a restart; retry a busy/unavailable worker after 30 seconds.
      if (!codec) probe.expires = Date.now() + 30_000;
    });
    return value;
  }

  private libplaceboProbe?: Promise<boolean>;

  /**
   * FL-1357: whether this ffmpeg can really run libplacebo, found by pushing one frame through it. The filter
   * being compiled in says nothing: it needs a Vulkan device, which most containers do not have.
   * ponytail: an answer is kept for the life of the process; a graphics card added later is seen after a restart.
   */
  hasLibplacebo(): Promise<boolean> {
    this.libplaceboProbe ??= new Promise((resolve) =>
      execFile(
        'ffmpeg',
        // one 64x64 frame through the filter, thrown away
        '-nostdin -v error -f lavfi -i color=s=64x64:d=0.04 -vf libplacebo -frames:v 1 -f null -'.split(' '),
        { timeout: 15_000 },
        (error) => {
          // Only ffmpeg's own answer is kept: a probe that timed out or could not start is asked again next time.
          if (error && (error.killed || typeof error.code !== 'number')) {
            this.libplaceboProbe = undefined;
          }
          resolve(!error);
        },
      ),
    );
    return this.libplaceboProbe;
  }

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
  constructor(private logger: LoggingRepository) {
    this.logger.setContext(MediaRepository.name);
  }

  private readonly logImageWorker = (record: unknown) =>
    this.logger.debugFn(() => `Image worker ${JSON.stringify(record)}`);

  onModuleInit() {
    imageWorkerDiagnostics.subscribe(this.logImageWorker);
    // Keep the vendored exiftool singleton bounded so low-RAM hosts do not spawn one Perl process per core.
    const maxProcs = Math.min(2, Math.max(1, Math.floor(containerMemory() / (4 * 1024 ** 3))));
    exiftool.batchCluster.setMaxProcs(maxProcs);
  }

  async onModuleDestroy() {
    await sharpProcessPool.close();
    imageWorkerDiagnostics.unsubscribe(this.logImageWorker);
    if (exiftool.batchCluster.spawnedProcCount > 0) {
      await exiftool.end();
    }
  }

  /**
   *
   * @param input file path to the input image
   * @returns ExtractResult if succeeded, or null if failed
   */
  async extract(input: string): Promise<ExtractResult | null> {
    for (const { tag, format } of [
      { tag: 'JpgFromRaw2', format: RawExtractedFormat.Jpeg },
      { tag: 'JpgFromRaw', format: RawExtractedFormat.Jpeg },
      { tag: 'PreviewJXL', format: RawExtractedFormat.Jxl },
      { tag: 'PreviewImage', format: RawExtractedFormat.Jpeg },
      // FL-1355: small, but a picture; callers that need a size check it.
      { tag: 'OtherImage', format: RawExtractedFormat.Jpeg },
      { tag: 'ThumbnailImage', format: RawExtractedFormat.Jpeg },
    ]) {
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

  private developerTurn: Promise<void> = Promise.resolve();

  /**
   * FL-1355: the RAW ladder, the one place a RAW original becomes a picture. LibRaw renders the sensor; a
   * camera or compression it cannot read goes to darktable's decoder; failing that, the picture the camera
   * stored inside the file is used. Only when no rung gives a picture does the first failure come back,
   * marked `ladderExhausted`. Cancellation and an unreadable file are not the decoder's to work around.
   */
  async renderRaw(
    input: string,
    { signal, developer = true, ...options }: RawRenderOptions & { signal?: AbortSignal; developer?: boolean } = {},
  ): Promise<{ rung: 'libraw' | 'darktable' | 'preview'; buffer: Buffer; failure?: RawRenderError }> {
    let failure: RawRenderError;
    try {
      return { rung: 'libraw', buffer: await renderRawWithLibRaw(input, signal, options) };
    } catch (error) {
      // A full drive is the server's to sort out and try again, not a reason to settle for a lower rung.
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
    // Out of time or memory in LibRaw would be the same, slower, in a full-resolution development.
    if (developer && failure.reason !== 'timeout' && failure.reason !== 'resource_limit') {
      // The engine renders one file at a time in a process, so the ladder's own calls take turns.
      const turn = this.developerTurn.then(() =>
        renderDarktable(input, { version: 2, renderer: 'darktable/5.6.1' }, signal),
      );
      this.developerTurn = turn.then(() => {}).catch(() => {});
      try {
        return { rung: 'darktable', buffer: await turn, failure };
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof ServiceUnavailableException) {
          // Someone is developing a photo right now. That says nothing about this file: try again later,
          // without settling for a lower rung or calling the file unsupported.
          throw new RawRenderError('resource_limit', 'ERR_RAW_DEVELOPER_BUSY', error);
        }
        const { code, message } = error as NodeJS.ErrnoException;
        if (code === 'ENOSPC' || code === 'EDQUOT' || /no space left/i.test(message ?? '')) {
          throw error; // a full drive is retried, as above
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

  /** FL-1358: the picture a design file carries: its container's preview, else one ExifTool finds inside. */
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

  /**
   * FL-1358: the one ladder a design file is shown by. A format libvips opens is rendered; when that fails, or
   * for any other format, the picture the file carries is used; with neither there is nothing to show, which is
   * `DesignPreviewUnavailableError` and never damage.
   */
  private async onDesignLadder<T extends object>(
    input: string,
    run: (source: string | Buffer) => Promise<T>,
    /** Whether the operation only decodes, so that any failure of its own is the file not opening. */
    decodeOnly: boolean,
  ): Promise<T & { designRung: DesignRung }> {
    if (isRenderedDesign(input)) {
      try {
        return { ...(await run(input)), designRung: 'rendered' };
      } catch (error) {
        executionSignal()?.throwIfAborted();
        // Only a file the renderer could not open, or one too large for it, steps down. A worker that stopped,
        // or a thumbnail that could not be written, is not the file's doing and is retried as it is.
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
        // specially convert Orientation to numeric Orientation# for exiftool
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

  /**
   * FL-54: removes every location tag from a derived file in place. A preview extracted from a RAW keeps the
   * camera's own EXIF, GPS included; nobody needs it in a derived image, and the fullsize file is served to
   * partners and shared links without the original's location policy. Returns false when exiftool fails.
   */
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

  // `rung` is always set here; it is optional in the type so a stand-in for this method need not name one.
  async decodeImage(
    input: string | Buffer,
    options: DecodeToBufferOptions,
  ): Promise<Omit<SharpResult<'decodeImage'>, 'rung'> & { rung?: StillRung; designRung?: DesignRung }> {
    if (typeof input === 'string' && !options.raw && mimeTypes.isDesign(input)) {
      return this.onDesignLadder(input, (source) => sharpProcessPool.run('decodeImage', [source, options]), true);
    }
    return this.stillLadder(
      input,
      options,
      (source, decode) => sharpProcessPool.run('decodeImage', [source, decode]),
      () => true,
    );
  }

  /**
   * FL-1359: a font's facts, read in a process of its own with half a gigabyte of heap and half a minute.
   * It rejects when the font cannot be read within those; the caller keeps the font's name only.
   */
  async readFontFacts(path: string, filename: string): Promise<{ facts: FontFacts; sample: string }> {
    const script = fileURLToPath(new URL('../utils/font-facts-cli.js', import.meta.url));
    const stdout = await new Promise<string>((resolve, reject) =>
      execFile(
        process.execPath,
        ['--max-old-space-size=512', script, path, filename],
        { timeout: 30_000, maxBuffer: 8 * 1024 * 1024, signal: executionSignal() },
        (error, out) => (error ? reject(error) : resolve(out)),
      ),
    );
    return JSON.parse(stdout);
  }

  /** FL-1359: a font's specimen picture, capped at one minute. The child that drew it is not used again. */
  renderFontSpecimen(...args: SharpArguments<'renderFontSpecimen'>): Promise<Buffer> {
    const signals = [executionSignal(), AbortSignal.timeout(60_000)].filter((signal) => !!signal);
    return sharpProcessPool.run('renderFontSpecimen', args, AbortSignal.any(signals));
  }

  async generateThumbnail(
    input: string | Buffer,
    options: GenerateThumbnailOptions,
    output: string,
    /** Outside a job, a limit of the caller's own (FL-980: a first view's time budget). */
    signal?: AbortSignal,
  ): Promise<void> {
    return sharpProcessPool.run('generateThumbnail', [input, options, output], signal);
  }

  async generateImageThumbnails(
    ...args: SharpArguments<'generateImageThumbnails'>
  ): Promise<Omit<SharpResult<'generateImageThumbnails'>, 'rung'> & { rung?: StillRung; designRung?: DesignRung }> {
    const [input, options, batch] = args;
    if (typeof input === 'string' && !options.raw && mimeTypes.isDesign(input)) {
      return this.onDesignLadder(
        input,
        (source) => sharpProcessPool.run('generateImageThumbnails', [source, options, batch]),
        false,
      );
    }
    return this.stillLadder(
      input,
      options,
      (source, decode) => sharpProcessPool.run('generateImageThumbnails', [source, decode, batch]),
      // Only the decode may step down the ladder: a preview that could not be written is not the photo's fault.
      (error) => error.decodeFailure,
    );
  }

  async generatePersonThumbnail(
    ...args: SharpArguments<'generatePersonThumbnail'>
  ): Promise<Omit<SharpResult<'generatePersonThumbnail'>, 'rung'> & { rung?: StillRung; designRung?: DesignRung }> {
    const [input, options, personOptions, output] = args;
    if (typeof input === 'string' && !options.raw && mimeTypes.isDesign(input)) {
      return this.onDesignLadder(
        input,
        (source) => sharpProcessPool.run('generatePersonThumbnail', [source, options, personOptions, output]),
        false,
      );
    }
    return this.stillLadder(
      input,
      options,
      (source, decode) => sharpProcessPool.run('generatePersonThumbnail', [source, decode, personOptions, output]),
      (error) => error.decodeFailure,
    );
  }

  /**
   * FL-1356: the one ladder every still goes down, so a known file type always opens somewhere.
   * The image worker tries libvips strictly, then leniently (`decode`). When that fails for a file, the other
   * decoders for its type each write a plain copy to a temporary folder, which is decoded in its place;
   * last comes the small preview stored inside the file. Sensor data keeps its own renderer. If nothing
   * opens it the error says "unsupported", which sets the file aside at once and never reports damage.
   */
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
    // A file that is not there, or may not be read, is not a file no decoder understands.
    await fs.access(input, fs.constants.R_OK).catch(() => {
      throw failure;
    });
    if (mimeTypes.isRaw(input)) {
      const rendered = await renderRawWithLibRaw(input, executionSignal());
      // LibRaw applies sensor orientation. Keep colour, size and edit semantics.
      return decode(rendered, { ...options, orientation: undefined });
    }

    // The copies carry no dependable orientation tag, so the original's is read once and applied explicitly.
    const converted = { ...options, processInvalidImages: true, orientation: await this.readOrientation(input) };
    const folder = await fs.mkdtemp(join(tmpdir(), 'frameleaf-still-'));
    try {
      // A link with a plain name: decoders read "%d", "[0]" and "name:" in a path as instructions.
      let source = join(
        folder,
        `source${extname(input)
          .toLowerCase()
          .replaceAll(/[^.a-z0-9]/g, '')}`,
      );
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
          return { ...(await decode(output, converted)), rung };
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
          return { ...(await decode(preview, converted)), rung: 'embedded' };
        } catch (error) {
          executionSignal()?.throwIfAborted();
          this.rethrowUnlessDecodeFailure(error, isDecodeFailure);
          this.logger.debug(`Could not open the preview inside ${input}: ${error}`);
        }
      }
    }
    throw new SharpOperationError(`Unsupported image: no decoder could open it (${failure.message})`, true);
  }

  /** Over a limit, a full drive, a preview that could not be written: none of that is the photo's fault. */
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
    for (const tag of ['PreviewImage', 'ThumbnailImage']) {
      try {
        return await exiftool.extractBinaryTagToBuffer(tag, input);
      } catch {
        // no such preview in this file
      }
    }
    return null;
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

  /** FL-826: `input` as a download JPEG at full size (`maxEdge` null) or fitted inside `maxEdge` pixels. */
  renderDownloadJpeg(input: string, output: string, maxEdge: number | null, signal?: AbortSignal): Promise<void> {
    return sharpProcessPool.run('renderDownloadJpeg', [input, output, maxEdge], signal);
  }

  /** FL-923: one straightened print of a flatbed scan as a full-resolution JPEG; answers the photo's size. */
  renderScanCrop(...args: SharpArguments<'renderScanCrop'>): Promise<ImageDimensions> {
    return sharpProcessPool.run('renderScanCrop', args, executionSignal());
  }

  /**
   * FL-826: copies the original's EXIF, XMP and IPTC into a rendered download JPEG, leaving out what no
   * longer describes it (orientation, the embedded thumbnail, the colour profile) and, with
   * `removeLocation`, every location tag. Returns false when exiftool fails; the render then goes out
   * without metadata.
   */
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
              // `--` leaves a tag out of the copy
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
    // a location that slipped through the copy is removed as well; a file that may still carry one is refused
    if (removeLocation && !(await this.removeLocation(target))) {
      throw new Error('DOWNLOAD_LOCATION_NOT_REMOVED');
    }
    return true;
  }

  async repairJpeg(input: string, output: string, preview: string, metadataSource: string) {
    return sharpProcessPool.run('repairJpeg', [input, output, preview, metadataSource]);
  }

  /** How much of a leniently decoded picture is really there, as a percentage of its rows (FL-1337). */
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

  /** FL-1285: the Log markers stored in the MP4/MOV box structure (Apple `logs`, Sony XML). */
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

  /**
   * FL-1285: a generated colour LUT, kept in a server-owned folder under the system temp directory
   * and named after what it contains, so it is built once per profile and reused by every job. A
   * missing file (a cleaned temp folder) is simply built again. Written to a temporary name and
   * renamed, so ffmpeg never reads a half-written LUT.
   */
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
      // not built yet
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

  async probe(input: string, options?: ProbeOptions): Promise<VideoInfo> {
    const results = await probe(input, options?.countFrames ? ['-count_packets'] : [], options?.signal); // gets frame count quickly: https://stackoverflow.com/a/28376817
    return {
      format: {
        formatName: results.format.format_name,
        formatLongName: results.format.format_long_name,
        timecode: sourceTimecodeOf(results as Parameters<typeof sourceTimecodeOf>[0]),
        duration: this.parseFloat(results.format.duration),
        bitrate: this.parseInt(results.format.bit_rate),
      },
      videoStreams: results.streams
        .filter((stream) => stream.codec_type === 'video' && !stream.disposition?.attached_pic)
        .sort((a, b) => this.compareStreams(a, b))
        .map((stream) => {
          const height = this.parseInt(stream.height);
          const dar = this.getDar(stream.display_aspect_ratio);
          return {
            index: stream.index,
            height,
            width: dar ? Math.round(height * dar) : this.parseInt(stream.width),
            codedWidth: this.parseInt(stream.width),
            codecName: stream.codec_name === 'h265' ? 'hevc' : (stream.codec_name ?? null),
            profile: this.parseVideoProfile(stream.codec_name, stream.profile as string | undefined) ?? null,
            level: this.parseOptionalInt(stream.level),
            frameCount: this.parseInt(options?.countFrames ? stream.nb_read_packets : stream.nb_frames),
            frameRate: this.parseFrameRate(stream.avg_frame_rate ?? stream.r_frame_rate),
            timeBase: this.parseRational(stream.time_base)?.den ?? null,
            // FL-93: the same two values kept exactly, so nothing downstream has to
            // reconstruct 30000/1001 or 1/30000 out of a float.
            timeBaseRational: tryParseRational(stream.time_base),
            frameRateRational: tryParseRational(stream.avg_frame_rate ?? stream.r_frame_rate),
            nominalFrameRateRational: tryParseRational(stream.r_frame_rate),
            duration: this.parseStreamDuration(stream),
            startTime: this.parseStartTime(stream.start_time),
            rotation: this.parseInt(stream.rotation),
            ...(isMirroredMatrix(stream.displaymatrix) && { mirrored: true }),
            bitrate: this.parseInt(stream.bit_rate),
            pixelFormat: stream.pix_fmt || 'yuv420p',
            colorPrimaries: this.parseEnum(ColorPrimaries, stream.color_primaries) ?? ColorPrimaries.Unknown,
            colorMatrix: this.parseEnum(ColorMatrix, stream.color_space) ?? ColorMatrix.Unknown,
            colorTransfer: this.parseEnum(ColorTransfer, stream.color_transfer) ?? ColorTransfer.Unknown,
            colorRange: parseFfprobeColorRange(stream.color_range),
            dvProfile: this.parseOptionalInt(stream.dv_profile) as DvProfile | null,
            dvLevel: this.parseOptionalInt(stream.dv_level),
            dvBlSignalCompatibilityId: this.parseOptionalInt(
              stream.dv_bl_signal_compatibility_id,
            ) as DvSignalCompatibility | null,
            // FL-968: flattened from the "Spherical Mapping" side data of an sv3d box
            projection: typeof stream.projection === 'string' ? stream.projection : null,
          };
        }),
      audioStreams: results.streams
        .filter((stream) => stream.codec_type === 'audio')
        .sort((a, b) => this.compareStreams(a, b))
        .map((stream) => ({
          index: stream.index,
          codecName: stream.codec_name ?? null,
          profile:
            stream.codec_name === 'aac' ? this.parseEnum(AacProfile, stream.profile as string | undefined) : null,
          bitrate: this.parseInt(stream.bit_rate),
          // FL-102: the channel layout and sample rate are facts about the source, kept so a
          // render can preserve them instead of falling back to a stereo downmix.
          channels: this.parseOptionalInt(stream.channels),
          channelLayout: this.parseChannelLayout(stream.channel_layout),
          sampleRate: this.parseOptionalInt(stream.sample_rate),
          duration: this.parseStreamDuration(stream),
          startTime: this.parseStartTime(stream.start_time),
        })),
      // FL-968: GoPro writes its telemetry as a `gpmd` data track named "GoPro MET"
      dataStreams: results.streams
        .filter((stream) => stream.codec_type === 'data')
        .map((stream) => ({
          index: stream.index,
          codecTag: typeof stream.codec_tag_string === 'string' ? stream.codec_tag_string : null,
          handlerName: typeof stream.tags?.handler_name === 'string' ? stream.tags.handler_name : null,
        })),
    };
  }

  /**
   * FL-977: what the playback self-test checks in a copy: its format and sample-entry tag, its colour
   * tags, and how bright it looks. The brightness is the mean Rec. 709 luma (0-255) of the frame at
   * 0.5 s after it is scaled to 64x36 RGB, so it does not depend on the copy's range or matrix.
   */
  async inspectPlaybackCopy(input: string, signal?: AbortSignal): Promise<PlaybackCopyFacts> {
    const { streams } = await probe(input, ['-select_streams', 'v:0'], signal);
    const stream = streams.find((candidate) => candidate.codec_type === 'video');
    if (!stream) {
      throw new Error('The playback copy has no picture');
    }
    const pixels = await this.readFramePixels(input, signal);
    let sum = 0;
    for (let index = 0; index + 2 < pixels.length; index += 3) {
      sum += 0.2126 * pixels[index] + 0.7152 * pixels[index + 1] + 0.0722 * pixels[index + 2];
    }
    const text = (value: unknown) => (typeof value === 'string' && value ? value : null);
    return {
      codecName: text(stream.codec_name),
      codecTag: text(stream.codec_tag_string),
      colorPrimaries: text(stream.color_primaries),
      colorTransfer: text(stream.color_transfer),
      meanLuma: Math.round((sum / (pixels.length / 3)) * 10) / 10,
    };
  }

  private readFramePixels(input: string, signal?: AbortSignal): Promise<Buffer> {
    signal?.throwIfAborted();
    const child = spawn(
      'ffmpeg',
      [
        '-hide_banner',
        '-v',
        'error',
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
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const lifetime = superviseMediaProcess(child, { signal, deadlineMs: 30_000 });
    const chunks: Buffer[] = [];
    let stderr = '';
    let failure: Error | undefined;
    child.stdout.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-4096);
    });
    child.on('error', (error) => {
      failure = error;
    });
    return new Promise((resolve, reject) => {
      child.once('close', (code) => {
        const pixels = Buffer.concat(chunks);
        if (lifetime.error() || failure || code !== 0 || pixels.length < 3) {
          return reject(lifetime.error() ?? failure ?? new Error(`ffmpeg could not read a frame: ${stderr}`));
        }
        resolve(pixels);
      });
    });
  }

  /** Independently decode the canonical media's one timed-text track, with bounded subprocess output. */
  async probeEmbeddedSubtitles(input: string) {
    const data = await probe(input, ['-select_streams', 's']);
    const streams = data.streams.map((stream) => ({
      codec: stream.codec_name ?? null,
      language: stream.tags?.language ?? null,
      default: stream.disposition?.default ?? 0,
      forced: stream.disposition?.forced ?? 0,
    }));
    if (streams.length !== 1) return { streams, content: '' };
    const child = spawn(
      'ffmpeg',
      ['-v', 'error', '-nostdin', '-threads', '1', '-i', input, '-map', '0:s:0', '-c:s', 'srt', '-f', 'srt', 'pipe:1'],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const lifetime = superviseMediaProcess(child, { signal: executionSignal(), deadlineMs: 10_000 });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let diagnosticBytes = 0;
    let failure: Error | undefined;
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 1024 * 1024) lifetime.stop(new Error('Subtitle decode exceeds its resource limit'));
      else chunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      diagnosticBytes += chunk.length;
      if (diagnosticBytes > 65_536) lifetime.stop(new Error('Subtitle diagnostics exceed their resource limit'));
    });
    child.on('error', (error) => {
      failure = error;
    });
    return new Promise<{ streams: typeof streams; content: string }>((resolve, reject) =>
      child.once('close', (code) => {
        if (lifetime.error() || failure || code !== 0)
          return reject(lifetime.error() ?? failure ?? new Error('Subtitle decode refused'));
        resolve({ streams, content: Buffer.concat(chunks).toString('utf8') });
      }),
    );
  }

  /** Read static mastering SEI from the selected output stream's first decoded picture. */
  async probeHdrMastering(input: string, streamIndex: number): Promise<Record<string, unknown>[]> {
    const data = (await probe(input, [
      '-select_streams',
      String(streamIndex),
      '-read_intervals',
      '%+#1',
      '-show_frames',
    ])) as FfprobeData & {
      frames?: { side_data_list?: Record<string, unknown>[] }[];
    };
    const stream = data.streams[0] as (FfprobeStream & { side_data_list?: Record<string, unknown>[] }) | undefined;
    return [...(stream?.side_data_list ?? []), ...(data.frames?.[0]?.side_data_list ?? [])];
  }

  /**
   * Needed for accurate segments, especially when remuxing, seeking and/or VFR is involved.
   * Scanning packets for keyframes in JS is much faster than -skip_frame nokey since it avoids decoding the video.
   */
  /**
   * FL-1725: what a stream's packets say about copying it for Frameleaf Cloud (`packetSummary`): how many
   * there are, how many its edit list hides, whether its shown frames sit on an even grid with real
   * presentation times, and how far apart its keyframes are.
   */
  countPackets(
    input: string,
    streamIndex: number,
    signal: AbortSignal | undefined = executionSignal(),
  ): Promise<Required<PacketFacts>> {
    signal?.throwIfAborted();
    const ffprobe = spawn(
      'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        String(streamIndex),
        '-show_entries',
        'stream=has_b_frames:packet=pts_time,dts_time,flags',
        '-of',
        'csv=p=1',
        input,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const lifetime = superviseMediaProcess(ffprobe, { signal });
    const summary = packetSummary();
    let stderr = '';
    let remainder = '';
    let failure: Error | undefined;
    const count = (line: string) => {
      if (line) {
        summary.add(line);
        lifetime.progress(1);
      }
    };
    ffprobe.stderr.setEncoding('utf8');
    ffprobe.stderr.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-65_536);
    });
    ffprobe.stdout.setEncoding('utf8');
    ffprobe.stdout.on('data', (chunk: string) => {
      const lines = chunk.split('\n');
      lines[0] = remainder + lines[0];
      remainder = lines.pop() as string;
      for (const line of lines) {
        count(line);
      }
    });
    return new Promise((resolve, reject) => {
      ffprobe.on('error', (error) => {
        failure = error;
      });
      ffprobe.on('close', (code) => {
        if (lifetime.error() || failure) {
          return reject(lifetime.error() ?? failure);
        }
        if (code !== 0) {
          return reject(new Error(`ffprobe exited with code ${code}: ${stderr.trim()}`));
        }
        try {
          count(remainder);
          resolve(summary.done());
        } catch (error) {
          reject(error);
        }
      });
    });
  }

  probePackets(
    input: string,
    streamIndex: number,
    options?: { maxPackets?: number; signal?: AbortSignal; onProgress?: () => void; framePts?: boolean },
  ): Promise<VideoPacketInfo | null> {
    if (options?.maxPackets !== undefined && (!Number.isSafeInteger(options.maxPackets) || options.maxPackets <= 0)) {
      throw new Error('Invalid media packet probe limit');
    }
    const signal = options?.signal ?? executionSignal();
    signal?.throwIfAborted();
    const ffprobe = spawn(
      'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        String(streamIndex),
        '-show_entries',
        'packet=pts,duration,flags',
        '-of',
        'csv=p=0',
        input,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const lifetime = superviseMediaProcess(ffprobe, { signal });

    let scannedPackets = 0;
    let totalDuration = 0;
    const keyframePts: number[] = [];
    const keyframeAccDuration: number[] = [];
    const keyframeOwnDuration: number[] = [];
    const postDiscard: { pts: number; duration: number }[] = [];
    // FL-93: the stream's own origin and cadence, observed rather than assumed. `startPts` is
    // the smallest presentation timestamp seen — packets arrive in decode order, so a B-frame
    // reorder means the first line is not necessarily the earliest picture. `firstDuration`
    // seeds the variable-frame-rate check: any packet whose duration differs makes the source
    // genuinely VFR, and a VFR source must never be coerced onto a nominal fps.
    let startPts: number | null = null;
    let firstDuration: number | null = null;
    let variableFrameRate = false;
    let presentationValid = true;
    let failure: Error | undefined;
    const parseLine = (line: string) => {
      if (!line) {
        return;
      }
      if (++scannedPackets > (options?.maxPackets ?? Infinity)) {
        failure = new Error('Media packet probe exceeds its resource limit');
        lifetime.stop(failure);
        return;
      }
      const [ptsStr, durationStr, flags] = line.split(',', 3);
      const pts = Number.parseInt(ptsStr);
      // FL-1489: a Matroska track whose default duration is a negative number stored unsigned makes
      // ffprobe report 18446744072576 ticks (2^64 ns over the 1,000,000 ns timestamp scale) for
      // every packet. That is no duration: read it as unstated, like "N/A".
      // ponytail: the packet is skipped whole, as "N/A" ones already are, so its keyframe is not
      // indexed either. Rebuild durations from pts gaps if such files need a keyframe index.
      const statedDuration = Number.parseInt(durationStr);
      const duration = statedDuration > POSTGRES_INT_MAX ? NaN : statedDuration;
      if (
        flags?.[1] !== 'D' &&
        (!/^-?\d+$/.test(ptsStr) ||
          !/^\d+$/.test(durationStr) ||
          !flags ||
          !Number.isSafeInteger(pts) ||
          !Number.isSafeInteger(duration) ||
          duration <= 0 ||
          !Number.isSafeInteger(pts + duration))
      ) {
        presentationValid = false;
      }
      if (Number.isNaN(pts) || Number.isNaN(duration) || !flags) {
        return;
      }
      lifetime.progress(1);
      options?.onProgress?.();
      if (startPts === null || pts < startPts) {
        startPts = pts;
      }
      if (firstDuration === null) {
        firstDuration = duration;
      } else if (duration !== firstDuration) {
        variableFrameRate = true;
      }
      // Discarded packets don't contribute to packet count, but still contribute to video duration
      totalDuration += duration;
      if (flags[1] !== 'D') {
        postDiscard.push({ pts, duration });
      }
      if (flags[0] === 'K') {
        keyframePts.push(pts);
        keyframeAccDuration.push(totalDuration);
        // VFR content can have variable duration keyframes,
        // so we need to track their duration separately for accurate segment boundaries.
        // Non-keyframes are accounted for in totalDuration.
        keyframeOwnDuration.push(duration);
      }
    };

    let stderr = '';
    let remainder = '';
    ffprobe.stderr.setEncoding('utf8');
    ffprobe.stderr.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-65_536);
    });
    ffprobe.stdout.setEncoding('utf8');
    ffprobe.stdout.on('data', (chunk: string) => {
      const lines = chunk.split('\n');
      lines[0] = remainder + lines[0];
      remainder = lines.pop() as string;
      for (const line of lines) {
        parseLine(line);
      }
    });

    return new Promise<VideoPacketInfo | null>((resolve, reject) => {
      ffprobe.on('error', (error) => {
        failure = error;
      });
      ffprobe.on('close', (code) => {
        if (lifetime.error() || failure) return reject(lifetime.error() ?? failure);
        if (code !== 0) {
          return reject(new Error(`ffprobe exited with code ${code}: ${stderr.trim()}`));
        }
        parseLine(remainder);
        if (failure) return reject(failure);
        if (postDiscard.length === 0) {
          return resolve(null);
        }

        // The existing CFR calculation sorts packets by PTS, allowing decode-order reordering.
        const outputFrames = this.cfrOutputFrames(postDiscard, postDiscard.length / totalDuration);
        const duration = postDiscard[0].duration;
        const presentationCadenceTicks =
          presentationValid &&
          postDiscard.every((packet, index) => {
            const offset = index * duration;
            const pts = postDiscard[0].pts + offset;
            return (
              Number.isSafeInteger(offset) &&
              Number.isSafeInteger(pts) &&
              packet.duration === duration &&
              packet.pts === pts
            );
          })
            ? duration
            : null;
        let presentation: VideoPacketInfo['presentation'] = null;
        if (presentationValid) {
          presentation = { startPts: Infinity, endPts: -Infinity };
          for (const packet of postDiscard) {
            presentation.startPts = Math.min(presentation.startPts, packet.pts);
            presentation.endPts = Math.max(presentation.endPts, packet.pts + packet.duration);
          }
        }

        resolve({
          presentation,
          presentationCadenceTicks,
          totalDuration,
          packetCount: postDiscard.length,
          outputFrames,
          keyframePts,
          keyframeAccDuration,
          keyframeOwnDuration,
          startPts: startPts ?? 0,
          variableFrameRate,
          ...(options?.framePts && { framePts: postDiscard.map(({ pts }) => pts).sort((a, b) => a - b) }),
        });
      });
    });
  }

  async transcode(
    input: string,
    output: string | Writable,
    options: TranscodeCommand,
    // FL-977: the playback self-test runs outside a job and stops its own encodes
    signal: AbortSignal | undefined = jobSignal(),
  ): Promise<void> {
    signal?.throwIfAborted();
    const run = (target: string | Writable, pass?: number) =>
      new Promise<void>((resolve, reject) => {
        const command = this.configureFfmpegCall(input, target, options);
        if (pass) {
          command.addOptions('-pass', String(pass)).addOptions('-passlogfile', output as string);
          if (pass === 1) {
            command.addOptions('-f null');
          }
        }
        let killTimer: ReturnType<typeof setTimeout> | undefined;
        const abort = () => {
          command.kill('SIGTERM');
          killTimer ??= setTimeout(() => command.kill('SIGKILL'), 5000);
        };
        let pid: number | undefined;
        command.on('start', () => {
          pid = (command as unknown as { ffmpegProc?: { pid?: number } }).ffmpegProc?.pid;
          if (pid) {
            parentPort?.postMessage({ type: 'queue-child', pid, active: true });
          }
        });
        const cleanup = () => {
          if (pid) {
            parentPort?.postMessage({ type: 'queue-child', pid, active: false });
          }
          signal?.removeEventListener('abort', abort);
          clearTimeout(killTimer);
        };
        let lastFrames = 0;
        command
          .on('progress', (progress: ProgressEvent) => {
            if (!(progress.frames > lastFrames)) return;
            advanceJobProgress(progress.frames - lastFrames);
            lastFrames = progress.frames;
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
    if (!options.twoPass) {
      await (isSingleFrameCut(options) ? run(output) : this.withFfmpegSlot(signal, () => run(output)));
      return;
    }
    if (typeof output !== 'string') {
      throw new TypeError('Two-pass transcoding does not support writing to a stream');
    }
    try {
      await this.withFfmpegSlot(signal, async () => {
        await run('/dev/null', 1);
        signal?.throwIfAborted();
        await run(output, 2);
      });
    } finally {
      await Promise.all([fs.rm(`${output}-0.log`, { force: true }), fs.rm(`${output}-0.log.mbtree`, { force: true })]);
    }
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

  private configureFfmpegCall(input: string, output: string | Writable, options: TranscodeCommand) {
    const hasExplicitThreads = options.outputOptions.some(
      (option) => option === '-threads' || option.startsWith('-threads '),
    );
    // On sub-4 GiB hosts, unbounded FFmpeg thread pools allocate excessive frame buffers per encode.
    const outputOptions =
      !hasExplicitThreads && containerMemory() < 4 * 1024 ** 3
        ? [...options.outputOptions, '-threads 2']
        : options.outputOptions;
    const ffmpegCall = ffmpeg(input, { niceness: 10 })
      .inputOptions(options.inputOptions)
      .outputOptions(outputOptions)
      .output(output)
      .on('start', (command: string) => this.logger.debug(command))
      .on('error', (error, _, stderr) => this.logger.error(stderr || error));

    const { frameCount, percentInterval } = options.progress;
    const frameInterval = Math.ceil(frameCount / (100 / percentInterval));
    if (this.logger.isLevelEnabled(LogLevel.Debug) && frameCount && frameInterval) {
      let lastProgressFrame: number = 0;
      ffmpegCall.on('progress', (progress: ProgressEvent) => {
        if (progress.frames - lastProgressFrame < frameInterval) {
          return;
        }

        lastProgressFrame = progress.frames;
        const percent = ((progress.frames / frameCount) * 100).toFixed(2);
        const ms = progress.currentFps ? Math.floor((frameCount - progress.frames) / progress.currentFps) * 1000 : 0;
        const duration = ms ? Duration.fromMillis(ms).rescale().toHuman({ unitDisplay: 'narrow' }) : '';
        const outputText = output instanceof Writable ? 'stream' : output.split('/').pop();
        this.logger.debug(
          `Transcoding ${percent}% done${duration ? `, estimated ${duration} remaining` : ''} for output ${outputText}`,
        );
      });
    }

    return ffmpegCall;
  }

  private parseInt(value: string | number | undefined): number {
    return this.parseOptionalInt(value) ?? 0;
  }

  /**
   * FL-102: the channel layout as ffmpeg names it, or null. The ffprobe parser turns `5.1` and
   * `7.1` into numbers, which would be stored and compared as something other than a layout name;
   * and `unknown` means only the count is known, which is not a layout: passed back as
   * `-channel_layout unknown` it makes ffmpeg refuse the whole render.
   */
  private parseChannelLayout(value: unknown): string | null {
    const layout = value === undefined || value === null ? '' : String(value);
    return ['', 'unknown'].includes(layout) ? null : layout;
  }

  /**
   * FL-102: a stream's own duration in seconds, or null when the container does not state one.
   * MP4 and MOV report `duration`; Matroska and WebM carry it only as a `DURATION` tag
   * (`00:00:05.005000000`). Compared per stream, it is what shows audio drifting from video.
   */
  /** A stream's stated start time in seconds, or null when ffprobe gave none. */
  private parseStartTime(value: unknown): number | null {
    const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
    return Number.isFinite(parsed) ? parsed : null;
  }

  private parseStreamDuration(stream: FfprobeStream): number | null {
    const stated = stream.duration === undefined || stream.duration === 'N/A' ? NaN : Number(stream.duration);
    if (Number.isFinite(stated) && stated >= 0) {
      return stated;
    }
    const tags = (stream.tags ?? {}) as Record<string, unknown>;
    const tag = tags.DURATION ?? tags.duration;
    const match = typeof tag === 'string' ? /^(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(tag.trim()) : null;
    if (!match) {
      return null;
    }
    return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
  }

  private parseFloat(value: string | number | undefined): number {
    // eslint-disable-next-line unicorn/prefer-number-coercion
    return Number.parseFloat(value as string) || 0;
  }

  private parseOptionalInt(value: string | number | undefined): number | null {
    const parsed = Number.parseInt(value as string);
    // FL-1489: past the integer range is unknown, not a value (see POSTGRES_INT_MAX)
    return Number.isNaN(parsed) || Math.abs(parsed) > POSTGRES_INT_MAX ? null : parsed;
  }

  private parseEnum<E extends Record<string, number | string>>(enumObj: E, value?: string) {
    return value ? ((enumObj[pascalCase(value)] as Extract<E[keyof E], number> | undefined) ?? null) : null;
  }

  /** Parse a rational like "60000/1001" or "1/600" into `{ num, den }`. */
  private parseRational(value: string | undefined): { num: number; den: number } | null {
    if (value) {
      const [num, den = 1] = value.split('/').map(Number);
      if (num && den) {
        return { num, den };
      }
    }
    return null;
  }

  private parseFrameRate(value: string | undefined): number | null {
    const r = this.parseRational(value);
    return r ? r.num / r.den : null;
  }

  private getDar(dar: string | undefined): number {
    if (dar) {
      const [darW, darH] = dar.split(':').map(Number);
      if (darW && darH) {
        return darW / darH;
      }
    }

    return 0;
  }

  private parseVideoProfile(codec?: string, profile?: string) {
    switch (codec) {
      case 'h264': {
        return this.parseEnum(H264Profile, profile);
      }
      case 'h265':
      case 'hevc': {
        return this.parseEnum(HevcProfile, profile);
      }
      case 'av1': {
        return this.parseEnum(Av1Profile, profile);
      }
      default: {
        return null;
      }
    }
  }

  private compareStreams(a: FfprobeStream, b: FfprobeStream): number {
    const d = (b.disposition?.default ?? 0) - (a.disposition?.default ?? 0);
    if (d !== 0) {
      return d;
    }
    return this.parseInt(b.bit_rate) - this.parseInt(a.bit_rate);
  }

  /* Ported from https://code.ffmpeg.org/FFmpeg/FFmpeg/src/commit/5c44245878e235ae64fe87fb9877644856d33d1d/fftools/ffmpeg_filter.c
   * SPDX-License-Identifier: LGPL-2.1-or-later
   * Copyright (c) FFmpeg authors and contributors — https://ffmpeg.org/
   * Modifications: TS port operating on probe-derived packet metadata rather than decoded AVFrames. */
  private cfrOutputFrames(packets: { pts: number; duration: number }[], slotsPerTick: number) {
    packets.sort((a, b) => a.pts - b.pts);
    const firstPts = packets[0].pts;
    let outputFrames = 0;
    let nextPts = 0;
    const history = [0, 0, 0];
    for (const pkt of packets) {
      const syncIpts = (pkt.pts - firstPts) * slotsPerTick;
      const duration = pkt.duration * slotsPerTick;
      let delta0 = syncIpts - nextPts;
      const delta = delta0 + duration;

      if (delta0 < 0 && delta > 0) {
        delta0 = 0;
      }

      let nb = 1;
      let nbPrev = 0;
      if (delta < -1.1) {
        nb = 0;
      } else if (delta > 1.1) {
        nb = Math.round(delta);
        if (delta0 > 1.1) {
          nbPrev = Math.round(delta0 - 0.6);
        }
      }
      outputFrames += nb;
      nextPts += nb;
      history[2] = history[1];
      history[1] = history[0];
      history[0] = nbPrev;
    }
    const median = history.sort((a, b) => a - b)[1];
    return outputFrames + median;
  }
}
