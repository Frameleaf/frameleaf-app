import { Injectable } from '@nestjs/common';
import { BinaryField, DefaultReadTaskOptions, ExifTool, ExifToolTask, ReadTaskOptions, Tags } from 'exiftool-vendored';
import geotz from 'geo-tz';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, realpath, rm, stat, utimes } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import type { CameraIdentification } from 'src/utils/camera-identification.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { containerMemory } from 'src/queue/sharp-configuration.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { CAPTURE_NUMERIC_TAGS } from 'src/utils/capture-details.js';
import { LOCATION_DELETE_ARGS, LOCATION_TAG_SELECTORS, SAMSUNG_TRAILER_DELETE_ARGS } from 'src/utils/location-tags.js';
import { LOG_VIDEO_TAG_NAMES, LogVideoTags } from 'src/utils/log-video.js';
import { MEDIA_KIND_NUMERIC_TAGS } from 'src/utils/media-kinds.js';
import { mimeTypes } from 'src/utils/mime-types.js';

interface ExifDuration {
  Value: number;
  Scale?: number;
}

type ScalarTagValue = string | number;

type OverriddenTagKeys =
  | 'FocalLength'
  | 'Duration'
  | 'Description'
  | 'ImageDescription'
  | 'RegionInfo'
  | 'TagsList'
  | 'Keywords'
  | 'HierarchicalSubject'
  | 'ISO'
  | 'LensModel'
  | 'CustomRendered';

export interface ImmichTags extends Omit<Tags, OverriddenTagKeys> {
  JPEGDigest?: string;
  ContentIdentifier?: string;
  PageCount?: number;
  CustomRendered?: number | string;
  FullFrameRatePlaybackIntent?: number;
  MotionPhoto?: number;
  MotionPhotoVersion?: number;
  MotionPhotoPresentationTimestampUs?: number;
  MediaGroupUUID?: string;
  ImagePixelDepth?: string;
  FocalLength?: number;
  Duration?: number | string | ExifDuration;
  EmbeddedVideoType?: string;
  EmbeddedVideoFile?: BinaryField;
  MotionPhotoVideo?: BinaryField;
  TagsList?: ScalarTagValue[];
  HierarchicalSubject?: ScalarTagValue[];
  Keywords?: ScalarTagValue | ScalarTagValue[];
  ISO?: number | number[];
  Description?: ScalarTagValue;
  ImageDescription?: ScalarTagValue;
  LensModel?: ScalarTagValue;
  RegionInfo?: {
    AppliedToDimensions: {
      W: number;
      H: number;
      Unit: string;
    };
    RegionList: {
      Area: {
        X: number | string;
        Y: number | string;
        W: number | string;
        H: number | string;
        Unit: string;
      };
      Rotation?: number;
      Type?: string;
      Name?: string;
    }[];
  };
  Device?: {
    Manufacturer?: string;
    ModelName?: string;
  };
  AndroidMake?: string;
  AndroidModel?: string;
  DeviceManufacturer?: string;
  DeviceModelName?: string;
}

export type SidecarTags = Partial<Tags> & {
  'XMP-dc:Title'?: string | null;
  'XMP-dc:Creator'?: string | null;
  'XMP-dc:Rights'?: string | null;
  'XMP-tiff:Artist'?: string | null;
  'XMP-tiff:Copyright'?: string | null;
  'XMP-mwg-rs:RegionInfo'?: ImmichTags['RegionInfo'] | null;
  'XMP-iptcExt:PersonInImage'?: string[] | null;
};

export type LocationInspection = {
  locationTags: string[];
  problems: string[];
  samsungTrailer: boolean;
};

export type LocationFreeLease = {
  path: string;
  release: () => void;
};

type LocationFreeResult = {
  path: string;
  isCopy: boolean;
};

type CachedLocationFreeEntry = {
  ready: Promise<LocationFreeResult>;
  refs: number;
  lastUsed: number;
  result?: LocationFreeResult;
  timer?: NodeJS.Timeout;
};

const LOCATION_INSPECT_ARGS = [
  '-api',
  'largefilesupport=1',
  '-a',
  '-G1:4',
  '-ee',
  ...LOCATION_TAG_SELECTORS,
  '-ExifTool:Error',
  '-ExifTool:Warning',
];

const IGNORED_INSPECTION_KEYS = new Set(['SourceFile', 'errors', 'warnings']);
const IDLE_COPY_TTL_MS = 10 * 60 * 1000;
const STALE_COPY_AGE_MS = 6 * 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const LOCATION_STRIP_TIMEOUT_MS = 30 * 60 * 1000;
const LOCATION_POOL_PROCS = 2;
const DEFAULT_READ_TIMEOUT_MS = 2 * 60 * 1000;

const computeDefaultMaxProcs = (memoryBytes = containerMemory()): number =>
  Math.min(4, Math.max(1, Math.floor(memoryBytes / (2 * 1024 ** 3))));

const hasNoLocationOrProblems = (inspection: LocationInspection): boolean =>
  inspection.locationTags.length === 0 && inspection.problems.length === 0;

const assertNoTagErrors = (payload: { errors?: unknown[]; Error?: unknown }): void => {
  if (payload.errors?.length || payload.Error) {
    throw new Error([...(payload.errors ?? []), payload.Error].filter(Boolean).join('; '));
  }
};

class StripLocationTask extends ExifToolTask<void> {
  static build(source: string, destination: string, options: { removeSamsungTrailer: boolean }) {
    return new StripLocationTask([
      '-charset',
      'filename=utf8',
      '-api',
      'largefilesupport=1',
      ...LOCATION_DELETE_ARGS,
      ...(options.removeSamsungTrailer ? SAMSUNG_TRAILER_DELETE_ARGS : []),
      '-o',
      resolve(destination),
      resolve(source),
    ]);
  }

  protected parse(stdout: string, error?: Error): void {
    if (error && /\berror\b/i.test(String(error)) && !/\bwarning\b/i.test(String(error))) {
      throw error;
    }

    if (!/\b1 image files? (created|copied)\b/i.test(stdout)) {
      throw new Error(`exiftool did not write a location-free copy: ${stdout.trim() || String(error)}`);
    }
  }
}

@Injectable()
export class MetadataRepository {
  private mainTool?: ExifTool;
  private stripTool?: ExifTool;
  private configuredMaxProcs?: number;
  private readonly locationCache = new Map<string, CachedLocationFreeEntry>();
  private sweepTimer?: NodeJS.Timeout;
  private dirErrorLogged = false;

  constructor(private logger: LoggingRepository) {
    this.logger.setContext(MetadataRepository.name);
  }

  setMaxConcurrency(concurrency: number): void {
    this.configuredMaxProcs = concurrency;
    this.mainTool?.batchCluster.setMaxProcs(concurrency);
  }

  async teardown(): Promise<void> {
    clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;

    for (const [key, entry] of this.locationCache) {
      await this.evictCachedCopy(key, entry);
    }

    const activePools = [this.mainTool, this.stripTool].filter((pool): pool is ExifTool => pool !== undefined);
    this.mainTool = undefined;
    this.stripTool = undefined;
    await Promise.all(activePools.map((pool) => pool.end()));
  }

  readAllTags(path: string): Promise<Record<string, unknown>> {
    return this.exiftool.readRaw(path, { readArgs: ['-api', 'largefilesupport=1', '-G1:4', '-a', '-u'] });
  }

  /** Without `embeddedTracks`, a video's own tags are read but not what it recorded along the way. */
  async readTags(path: string, { embeddedTracks = true } = {}): Promise<ImmichTags> {
    const readOptions: ReadTaskOptions | undefined =
      embeddedTracks && mimeTypes.isVideo(path) ? { readArgs: ['-ee'] } : undefined;
    try {
      const tags = await this.exiftool.read(path, readOptions).catch((error) => {
        if (!readOptions || (error as Error)?.name !== 'TaskTimeoutError') {
          throw error;
        }
        this.logger.warn(`Reading ${path} without its embedded tracks: that read timed out`);
        return this.exiftool.read(path);
      });

      assertNoTagErrors(tags);
      return tags as ImmichTags;
    } catch (error) {
      this.logger.warn(`Error reading exif data (${path}): ${error}`);
      throw error;
    }
  }

  async readLogVideoTags(path: string): Promise<LogVideoTags> {
    const rawTags: Record<string, unknown> = await this.exiftool.readRaw(path, {
      readArgs: ['-api', 'largefilesupport=1', '-u', ...LOG_VIDEO_TAG_NAMES.map((tag) => `-${tag}`)],
    });

    const extracted: LogVideoTags = {};
    for (const tag of LOG_VIDEO_TAG_NAMES) {
      if (rawTags[tag] !== undefined) {
        extracted[tag] = rawTags[tag];
      }
    }
    return extracted;
  }

  async readJpegSignature(path: string): Promise<CameraIdentification['suggestion']> {
    const rawResult = await this.exiftool.readRaw<Tags & { JPEGDigest?: string }>(path, {
      readArgs: ['-JPEGDigest', '-n'],
    });
    assertNoTagErrors(rawResult);

    const signature = typeof rawResult.JPEGDigest === 'string' ? rawResult.JPEGDigest.trim() : '';
    if (!signature) {
      return null;
    }

    const decodedResult = await this.exiftool.readRaw<Tags & { JPEGDigest?: string }>(path, {
      readArgs: ['-JPEGDigest'],
    });
    assertNoTagErrors(decodedResult);

    const decoded = typeof decodedResult.JPEGDigest === 'string' ? decodedResult.JPEGDigest.trim() : '';
    const matches = decoded && decoded !== signature && !decoded.startsWith('Unknown') ? decoded : null;
    return { method: 'jpeg-signature', signature, matches };
  }

  extractBinaryTag(path: string, tagName: string): Promise<Buffer> {
    return this.exiftool.extractBinaryTagToBuffer(tagName, path);
  }

  async writeTags(path: string, tags: SidecarTags): Promise<void> {
    const prepared = Object.fromEntries(
      Object.entries(tags).map(([key, value]) => [key.startsWith('XMP-') ? key : `${key}^`, value]),
    );

    try {
      await this.exiftool.write(path, prepared);
    } catch (error) {
      this.logger.warn(`Error writing exif data (${path}): ${error}`);
      throw error;
    }
  }

  async inspectLocation(path: string): Promise<LocationInspection> {
    const rawTags = await this.locationTool.readRaw(path, { readArgs: LOCATION_INSPECT_ARGS });
    const report: LocationInspection = { locationTags: [], problems: [], samsungTrailer: false };

    for (const [key, value] of Object.entries(rawTags)) {
      if (IGNORED_INSPECTION_KEYS.has(key)) {
        continue;
      }

      const group = key.split(':', 1)[0];
      if (group === 'ExifTool') {
        const isMinorWarning = key.endsWith(':Warning') && /^\[minor\]/i.test(String(value));
        if (!isMinorWarning) {
          report.problems.push(`${key}: ${String(value)}`);
        }
        continue;
      }

      if (group === 'Samsung') {
        report.samsungTrailer = true;
      }
      report.locationTags.push(key);
    }

    for (const err of (rawTags as { errors?: unknown[] }).errors ?? []) {
      report.problems.push(String(err));
    }

    return report;
  }

  async writeLocationFreeCopy(
    source: string,
    destination: string,
    { removeSamsungTrailer = false }: { removeSamsungTrailer?: boolean } = {},
  ): Promise<void> {
    await this.locationTool.enqueueTask(
      () => StripLocationTask.build(source, destination, { removeSamsungTrailer }),
      false,
    );
  }

  async acquireLocationFreeOriginal(source: string): Promise<LocationFreeLease> {
    const fileStats = await stat(source);
    const cacheKey = `${source}\0${fileStats.mtimeMs}\0${fileStats.size}`;

    let entry = this.locationCache.get(cacheKey);
    if (!entry) {
      const pending: CachedLocationFreeEntry = {
        ready: this.buildLocationFreeFile(source),
        refs: 0,
        lastUsed: Date.now(),
      };

      pending.ready
        .then((resolved) => {
          pending.result = resolved;
        })
        .catch(() => {
          if (this.locationCache.get(cacheKey) === pending) {
            this.locationCache.delete(cacheKey);
          }
        });

      this.locationCache.set(cacheKey, pending);
      entry = pending;
    }

    const activeEntry = entry;
    activeEntry.refs += 1;
    activeEntry.lastUsed = Date.now();
    clearTimeout(activeEntry.timer);

    let released = false;
    const release = () => {
      if (released) {
        return;
      }
      released = true;
      activeEntry.refs -= 1;

      if (activeEntry.refs === 0 && this.locationCache.get(cacheKey) === activeEntry) {
        activeEntry.timer = setTimeout(
          () => this.detachBackgroundTask('evict', this.evictCachedCopy(cacheKey, activeEntry)),
          IDLE_COPY_TTL_MS,
        );
        activeEntry.timer.unref?.();
      }
    };

    try {
      const resolved = await activeEntry.ready;
      if (resolved.isCopy) {
        const now = new Date();
        await utimes(resolved.path, now, now).catch(() => {});
      }
      return { path: resolved.path, release };
    } catch (error) {
      release();
      throw error;
    }
  }

  async sweepLocationFree(directory: string): Promise<void> {
    const now = Date.now();
    const liveCopyPaths = new Set<string>();

    for (const [key, entry] of this.locationCache) {
      if (now - entry.lastUsed > STALE_COPY_AGE_MS) {
        await this.evictCachedCopy(key, entry);
        continue;
      }
      if (entry.result?.isCopy) {
        liveCopyPaths.add(entry.result.path);
      }
    }

    const fileNames = await readdir(directory).catch(() => [] as string[]);
    for (const fileName of fileNames) {
      const fullPath = join(directory, fileName);
      const info = await lstat(fullPath).catch(() => null);
      if (info && !liveCopyPaths.has(fullPath) && now - info.mtimeMs > STALE_COPY_AGE_MS) {
        await this.deleteCopyFile(fullPath);
      }
    }
  }

  private get exiftool(): ExifTool {
    this.mainTool ??= new ExifTool({
      maxProcs: this.configuredMaxProcs ?? computeDefaultMaxProcs(),
      defaultVideosToUTC: true,
      backfillTimezones: true,
      inferTimezoneFromDatestamps: true,
      inferTimezoneFromTimeStamp: true,
      useMWG: true,
      numericTags: [
        ...DefaultReadTaskOptions.numericTags,
        'FocalLength',
        'FileSize',
        'Rotation',
        ...CAPTURE_NUMERIC_TAGS,
        ...MEDIA_KIND_NUMERIC_TAGS,
      ],
      /* eslint unicorn/no-array-callback-reference: off, unicorn/no-array-method-this-argument: off */
      // eslint-disable-next-line import-x/no-named-as-default-member
      geoTz: (lat, lon) => geotz.find(lat, lon)[0],
      geolocation: true,
      readArgs: [
        '-api',
        'largefilesupport=1',
        '--ICC_Profile:DeviceManufacturer',
        '--ICC_Profile:DeviceModelName',
        '--IFD1:Orientation',
        '--MWG:Orientation',
        '--IFD1:ImageWidth',
        '--IFD1:ImageHeight',
      ],
      writeArgs: ['-api', 'largefilesupport=1', '-overwrite_original'],
      taskTimeoutMillis: DEFAULT_READ_TIMEOUT_MS,
    });
    return this.mainTool;
  }

  private get locationTool(): ExifTool {
    this.stripTool ??= new ExifTool({
      maxProcs: LOCATION_POOL_PROCS,
      taskTimeoutMillis: LOCATION_STRIP_TIMEOUT_MS,
      maxProcAgeMillis: 2 * LOCATION_STRIP_TIMEOUT_MS,
      geolocation: false,
      useMWG: false,
    });
    return this.stripTool;
  }

  private async buildLocationFreeFile(source: string): Promise<LocationFreeResult> {
    const initial = await this.inspectLocation(source);
    if (hasNoLocationOrProblems(initial)) {
      return { path: source, isCopy: false };
    }

    const workDir = await this.ensurePrivateCopyDir();
    const targetPath = join(workDir, `${randomUUID()}${extname(source)}`);

    try {
      await this.writeLocationFreeCopy(source, targetPath, { removeSamsungTrailer: initial.samsungTrailer });
      const verified = await this.inspectLocation(targetPath);
      if (!hasNoLocationOrProblems(verified)) {
        const residual = [...verified.locationTags, ...verified.problems].join(', ');
        throw new Error(`Location tags or unreadable data remain after removal: ${residual}`);
      }
      return { path: targetPath, isCopy: true };
    } catch (error) {
      await this.deleteCopyFile(targetPath);
      this.logger.warn(`Unable to remove the location from ${source}: ${error}`);
      throw error;
    }
  }

  private async ensurePrivateCopyDir(): Promise<string> {
    const mediaRoot = StorageCore.getMediaLocation();
    const copyDir = join(mediaRoot, 'tmp', 'location-free');

    try {
      await mkdir(copyDir, { recursive: true, mode: 0o700 });
      const stats = await lstat(copyDir);
      const currentUid = process.getuid?.();
      const expectedRealPath = join(await realpath(mediaRoot), 'tmp', 'location-free');
      const issues: string[] = [];

      if (!stats.isDirectory()) {
        issues.push('it is not a real directory');
      }
      if (currentUid !== undefined && stats.uid !== currentUid) {
        issues.push(`it is owned by uid ${stats.uid}, not the server's uid ${currentUid}`);
      }
      const modeBits = stats.mode & 0o777;
      if (modeBits !== 0o700) {
        issues.push(`its mode is ${modeBits.toString(8)}, not 700`);
      }
      if ((await realpath(copyDir)) !== expectedRealPath) {
        issues.push(`it resolves outside ${expectedRealPath}`);
      }

      if (issues.length > 0) {
        throw new Error(`not a private directory: ${issues.join('; ')}`);
      }
    } catch (error) {
      this.logDirectoryFailureOnce(copyDir, error);
      throw new Error(`Refusing to use ${copyDir} for location-free copies: ${error}`, { cause: error });
    }

    this.dirErrorLogged = false;

    if (!this.sweepTimer) {
      this.sweepTimer = setInterval(
        () => this.detachBackgroundTask('sweep', this.sweepLocationFree(copyDir)),
        SWEEP_INTERVAL_MS,
      );
      this.sweepTimer.unref?.();
      this.detachBackgroundTask('sweep', this.sweepLocationFree(copyDir));
    }

    return copyDir;
  }

  private logDirectoryFailureOnce(directory: string, error: unknown): void {
    if (this.dirErrorLogged) {
      return;
    }
    this.dirErrorLogged = true;
    this.logger.error(
      `Location-free copies cannot be made in ${directory} (${error}). Until this is fixed, downloads and ` +
        `video playback of originals for partners who may not see an owner's locations are refused. The ` +
        `directory must be a local directory owned by the user the server runs as, with mode 700; network ` +
        `mounts that remap ownership or permissions fail this check. Fix its owner and mode, or mount the ` +
        `media location's tmp folder on a local volume.`,
    );
  }

  private detachBackgroundTask(label: string, promise: Promise<unknown>): void {
    promise.catch((error) => this.logger.error(`Location-free copy ${label} failed: ${error}`));
  }

  private async deleteCopyFile(filePath: string): Promise<void> {
    try {
      await rm(filePath, { force: true });
    } catch (error) {
      this.logger.error(`Unable to remove location-free copy ${filePath}: ${error}`);
    }
  }

  private async evictCachedCopy(key: string, entry: CachedLocationFreeEntry): Promise<void> {
    clearTimeout(entry.timer);
    if (this.locationCache.get(key) === entry) {
      this.locationCache.delete(key);
    }

    const resolved = await entry.ready.catch(() => null);
    if (resolved?.isCopy) {
      await this.deleteCopyFile(resolved.path);
    }
  }
}
