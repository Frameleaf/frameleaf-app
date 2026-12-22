import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, link, lstat, mkdir, open, readdir, realpath, rename, rmdir, unlink } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { StorageCore } from 'src/cores/storage.core.js';
import { ICloudConnection, ICloudResource, ICloudSyncRepository } from 'src/repositories/icloud-sync.repository.js';
import {
  type ICloudDownloadRange,
  ICloudTransportError,
  ICloudTransportRepository,
  bundledICloudDirectory,
} from 'src/repositories/icloud-transport.repository.js';
import { LibraryRepository } from 'src/repositories/library.repository.js';
import { type PrecomputedMediaDigests } from 'src/services/media-integrity.service.js';
import { getDiskUsageBigInt } from 'src/utils/disk-usage.js';
import {
  ICloudBandwidthLimiter,
  allowsParallelSegmentsForBandwidth,
  resolveGlobalBandwidthLimitBytesPerSec,
} from 'src/utils/icloud-bandwidth.js';
import { appleFingerprintHash, isAppleFingerprint } from 'src/utils/icloud-identity.js';
import { evaluateICloudQuietHours } from 'src/utils/icloud-schedule.js';
import { isWithinDirectory } from 'src/utils/icloud-sync.js';
import { serverStrainedSince } from 'src/utils/server-strain.js';

/**
 * Large files (e.g. 10–50 GB videos) are fetched in bounded Range segments so every bridge request
 * completes well inside CDN/proxy/URL-expiry windows with a fresh signed Apple URL. Files at or below
 * this threshold stay a single request unless resuming an interrupted transfer.
 */
export const ICLOUD_DOWNLOAD_SEGMENT_BYTES = 256 * 1024 * 1024;
/** Default parallel Range segment workers for large files when upstream supports byte ranges. */
export const ICLOUD_DEFAULT_PARALLEL_SEGMENTS = 3;
export type ICloudActiveTransfer = {
  fileName: string | null;
  bytesReceived: number;
  expectedSize: number;
  bytesPerSec: number;
  etaSeconds: number | null;
};

const ICLOUD_MAX_REPORTED_ACTIVE_TRANSFERS = 5;
const ICLOUD_MAX_PARALLEL_SEGMENTS = 4;
const ICLOUD_STRAIN_PARALLEL_COOLDOWN_MS = 5 * 60_000;
/** Consecutive in-transfer retries without forward byte progress before handing back to resource retry. */
const ICLOUD_RESUME_STALLED_RETRIES = 3;
const ICLOUD_RESUME_BACKOFF_MS = 1000;

const parseParallelSegments = (override?: number): number => {
  const raw =
    override ??
    (process.env.FRAMELEAF_ICLOUD_PARALLEL_SEGMENTS
      ? Number(process.env.FRAMELEAF_ICLOUD_PARALLEL_SEGMENTS)
      : ICLOUD_DEFAULT_PARALLEL_SEGMENTS);
  if (!Number.isFinite(raw)) {
    return ICLOUD_DEFAULT_PARALLEL_SEGMENTS;
  }
  return Math.min(ICLOUD_MAX_PARALLEL_SEGMENTS, Math.max(1, Math.trunc(raw)));
};

const RESUMABLE_NODE_CODES = new Set([
  'ECONNRESET',
  'ECONNABORTED',
  'EPIPE',
  'ETIMEDOUT',
  'ERR_STREAM_PREMATURE_CLOSE',
  'ERR_SOCKET_CLOSED',
  'HPE_INVALID_EOF_STATE',
]);

const NON_PRESERVABLE_OWN_ERRORS = new Set([
  'source_identity_changed',
  'source_size_mismatch',
  'staging_disk_full',
  'staging_resource_empty',
  'staging_symlink',
  'staging_permissions_invalid',
  'staging_path_invalid',
  'audit_authority_changed',
]);

const NON_PRESERVABLE_TRANSPORT_CODES = new Set([
  'resource_changed',
  'resource_unavailable',
  'range_not_satisfiable',
  'invalid_request',
]);

const isResumableStreamError = (error: unknown): boolean => {
  if (error instanceof ICloudTransportError) {
    return error.code === 'icloud_transport_timeout' || error.code === 'icloud_transport_failed';
  }
  if (!error || typeof error !== 'object') {
    return false;
  }
  const code = 'code' in error && typeof error.code === 'string' ? error.code : undefined;
  if (code && RESUMABLE_NODE_CODES.has(code)) {
    return true;
  }
  const message = error instanceof Error ? error.message.toLowerCase() : '';
  return message === 'aborted' || message.includes('premature close') || message.includes('socket hang up');
};

const isPreservablePartialError = (error: unknown): boolean => {
  if (error instanceof ICloudTransportError) {
    return !NON_PRESERVABLE_TRANSPORT_CODES.has(error.code);
  }
  return !(error instanceof Error && NON_PRESERVABLE_OWN_ERRORS.has(error.message));
};

const isPartialFileName = (name: string) =>
  /^[\da-f-]{36}\.partial(?:\.ranges\.(?:json|tmp))?$/.test(name) ||
  /^resume-[\da-f]{32}\.partial(?:\.ranges\.(?:json|tmp))?$/.test(name);

const resumablePartialName = (resource: Pick<ICloudResource, 'fingerprint' | 'expectedSize'>) =>
  `resume-${createHash('sha256').update(`${resource.fingerprint}\0${resource.expectedSize}`).digest('hex').slice(0, 32)}.partial`;

const rangesSidecarName = (partialName: string) => `${partialName}.ranges.json`;

/** Merges sorted/unsorted half-open byte intervals `[start, end)` into disjoint sorted intervals. */
export const mergeByteRanges = (ranges: ReadonlyArray<readonly [number, number]>): Array<[number, number]> => {
  const valid = ranges
    .filter(([start, end]) => Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end > start)
    .map(([start, end]): [number, number] => [start, end])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of valid) {
    const last = merged.at(-1);
    if (last && start <= last[1]) {
      if (end > last[1]) {
        last[1] = end;
      }
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
};

/** Computes total bytes covered by a merged set of half-open intervals. */
export const coveredByteCount = (ranges: ReadonlyArray<readonly [number, number]>): number =>
  ranges.reduce((sum, [start, end]) => sum + (end - start), 0);

/** Length of the contiguous prefix starting at byte 0. */
export const contiguousBytePrefix = (ranges: ReadonlyArray<readonly [number, number]>): number =>
  ranges[0]?.[0] === 0 ? ranges[0][1] : 0;

/**
 * Computes inclusive `{ start, end }` segments of at most `segmentBytes` covering every byte in
 * `[0, expectedSize)` that is not yet in `completed`.
 */
export const missingByteSegments = (
  completed: ReadonlyArray<readonly [number, number]>,
  expectedSize: number,
  segmentBytes: number,
): Array<{ start: number; end: number }> => {
  if (expectedSize <= 0) {
    return [];
  }
  const merged = mergeByteRanges(completed);
  const gaps: Array<[number, number]> = [];
  let cursor = 0;
  for (const [start, end] of merged) {
    if (start >= expectedSize) {
      break;
    }
    const clampedEnd = Math.min(end, expectedSize);
    if (start > cursor) {
      gaps.push([cursor, start]);
    }
    if (clampedEnd > cursor) {
      cursor = clampedEnd;
    }
  }
  if (cursor < expectedSize) {
    gaps.push([cursor, expectedSize]);
  }
  const segments: Array<{ start: number; end: number }> = [];
  const chunk = Math.max(1, Math.floor(segmentBytes));
  for (const [gapStart, gapEnd] of gaps) {
    for (let pos = gapStart; pos < gapEnd; pos += chunk) {
      segments.push({ start: pos, end: Math.min(gapEnd - 1, pos + chunk - 1) });
    }
  }
  return segments;
};

const readRangesSidecar = async (
  sidecarPath: string,
  expectedFingerprint: string,
  expectedSize: number,
  actualFileSize: number,
): Promise<Array<[number, number]> | undefined> => {
  let handle;
  try {
    handle = await open(sidecarPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 512 * 1024) {
      return undefined;
    }
    const raw = (await handle.readFile()).toString('utf8');
    const parsed = JSON.parse(raw) as {
      version?: unknown;
      fingerprint?: unknown;
      expectedSize?: unknown;
      ranges?: unknown;
    };
    if (
      parsed.version !== 1 ||
      parsed.fingerprint !== expectedFingerprint ||
      parsed.expectedSize !== expectedSize ||
      !Array.isArray(parsed.ranges)
    ) {
      return undefined;
    }
    const pairs: Array<[number, number]> = [];
    for (const item of parsed.ranges) {
      if (
        !Array.isArray(item) ||
        item.length !== 2 ||
        typeof item[0] !== 'number' ||
        typeof item[1] !== 'number' ||
        !Number.isSafeInteger(item[0]) ||
        !Number.isSafeInteger(item[1]) ||
        item[0] < 0 ||
        item[1] <= item[0] ||
        item[1] > actualFileSize ||
        item[1] > expectedSize
      ) {
        return undefined;
      }
      pairs.push([item[0], item[1]]);
    }
    const merged = mergeByteRanges(pairs);
    return merged.length > 0 ? merged : undefined;
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => {});
  }
};

const writeRangesSidecar = async (
  sidecarPath: string,
  fingerprint: string,
  expectedSize: number,
  ranges: ReadonlyArray<readonly [number, number]>,
): Promise<void> => {
  const tempPath = `${sidecarPath.replace(/\.json$/, '')}.tmp`;
  const payload = JSON.stringify({ version: 1, fingerprint, expectedSize, ranges });
  await unlink(tempPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') {
      throw error;
    }
  });
  const handle = await open(
    tempPath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.writeFile(payload, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(tempPath, sidecarPath);
};

const expectedAppleChecksumOf = (resource: ICloudResource): string | undefined => {
  const checksum = (resource.source?.resource as Record<string, unknown> | undefined)?.fileChecksum;
  return typeof checksum === 'string' && isAppleFingerprint(checksum) ? checksum : undefined;
};

/**
 * Authenticates every byte of a resumed staging file against CloudKit's `fileChecksum` before publication,
 * ensuring a retained local prefix cannot be altered between retry attempts.
 */
const verifyAppleChecksum = async (path: string, expectedChecksum: string, expectedSize: number): Promise<boolean> => {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size !== expectedSize) {
      return false;
    }
    const hash = appleFingerprintHash();
    let total = 0;
    const stream = handle.createReadStream({ autoClose: false });
    for await (const chunk of stream) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > expectedSize) {
        return false;
      }
      hash.update(buffer);
    }
    return total === expectedSize && hash.digest() === expectedChecksum;
  } finally {
    await handle.close();
  }
};

/**
 * The server only needs to be able to write in a staging folder (owner decision, FL-1888). Its mode and owner are
 * not checked: a copy, restore or NAS permission reset that opens the folder up no longer stops the sync.
 */
export const ensureWritableStagingFolder = (path: string) =>
  access(path, constants.W_OK | constants.X_OK).catch(() => {
    throw new Error('staging_permissions_invalid');
  });

@Injectable()
export class ICloudStagingService {
  constructor(
    private repository: ICloudSyncRepository,
    private transport: ICloudTransportRepository,
    private libraries: LibraryRepository,
  ) {}

  /** The staging disk's free space when it was last read, and what downloads admitted since then take from it. */
  private space?: { at: number; available: Promise<bigint>; taken: bigint };
  /** Short-lived cache of the validated staging root so high-concurrency downloads/cleanups don't re-query libraries per file. */
  private verifiedRoot?: { key: string; root: string; at: number };
  /** Streaming SHA-1/SHA-256 digests computed during sequential staging downloads, keyed by target path. */
  private readonly stagedDigests = new Map<string, PrecomputedMediaDigests>();
  /** In-flight downloads for live byte-level progress and throughput reporting, keyed by resource ID. */
  private readonly activeTransfers = new Map<
    string,
    {
      connectionId: string;
      fileName: string | null;
      bytesReceived: number;
      expectedSize: number;
      lastSampleAt: number;
      lastSampleBytes: number;
      bytesPerSec: number;
    }
  >();
  private readonly bandwidth = new ICloudBandwidthLimiter();

  /** Live byte-level progress for currently downloading files on `connectionId` (largest first, capped). */
  activeTransfersFor(connectionId: string): ICloudActiveTransfer[] {
    const now = Date.now();
    const list: ICloudActiveTransfer[] = [];
    for (const entry of this.activeTransfers.values()) {
      if (entry.connectionId !== connectionId) {
        continue;
      }
      let bytesPerSec = entry.bytesPerSec;
      const elapsedMs = now - entry.lastSampleAt;
      if (bytesPerSec === 0 && elapsedMs >= 100 && entry.bytesReceived > entry.lastSampleBytes) {
        bytesPerSec = ((entry.bytesReceived - entry.lastSampleBytes) * 1000) / elapsedMs;
      }
      const roundedRate = Math.max(0, Math.round(bytesPerSec));
      const remainingBytes = Math.max(0, entry.expectedSize - entry.bytesReceived);
      const etaSeconds = roundedRate > 0 && remainingBytes > 0 ? Math.ceil(remainingBytes / roundedRate) : null;
      list.push({
        fileName: entry.fileName,
        bytesReceived: entry.bytesReceived,
        expectedSize: entry.expectedSize,
        bytesPerSec: roundedRate,
        etaSeconds,
      });
    }
    return list
      .sort((left, right) => right.expectedSize - left.expectedSize)
      .slice(0, ICLOUD_MAX_REPORTED_ACTIVE_TRANSFERS);
  }
  /** Segment size for ranged large-file downloads; overridable in tests. */
  segmentBytes = ICLOUD_DOWNLOAD_SEGMENT_BYTES;
  /** Parallel segment workers for large files when upstream honors Range headers; overridable in tests. */
  parallelSegments?: number;
  /** Base backoff delay between zero-progress in-transfer resume attempts; overridable in tests. */
  resumeBackoffMs = ICLOUD_RESUME_BACKOFF_MS;

  /**
   * Consumes single-pass streaming digests captured while staging `path`, if available.
   * MediaIntegrityService only reuses them when the staged file's inode identity still matches.
   */
  consumeStagedDigests(path: string): PrecomputedMediaDigests | undefined {
    const digests = this.stagedDigests.get(path);
    if (digests) {
      this.stagedDigests.delete(path);
    }
    return digests;
  }

  private rememberStagedDigests(path: string, digests: PrecomputedMediaDigests): void {
    if (this.stagedDigests.size >= 256) {
      const oldest = this.stagedDigests.keys().next().value;
      if (oldest !== undefined) {
        this.stagedDigests.delete(oldest);
      }
    }
    this.stagedDigests.set(path, digests);
  }

  /**
   * Whether `bytes` more fit on the staging disk above the watermark. Reading the disk starts a process, so it
   * is read when downloads start and each download admitted is counted off that reading. It is read again when
   * the downloads counted off reach half of what it showed (the other half is for what else fills the disk
   * meanwhile: thumbnails, video versions, uploads), when the count says the next one does not fit, or after an
   * hour. A disk that really is full is then read at most twice a minute.
   */
  private async fits(directory: string, bytes: number): Promise<boolean> {
    const watermark = BigInt(process.env.FRAMELEAF_ICLOUD_FREE_SPACE_BYTES || 1024 ** 3);
    const need = BigInt(bytes) + watermark;
    for (const reread of [false, true]) {
      const last = this.space;
      const age = last ? Date.now() - last.at : 0;
      if (!last || age > 3_600_000 || (reread && (last.taken > 0n || age > 30_000))) {
        this.space = {
          at: Date.now(),
          available: getDiskUsageBigInt(directory).then(({ available }) => available),
          taken: 0n,
        };
      }
      const space = this.space!;
      let available: bigint;
      try {
        available = await space.available;
      } catch (error) {
        // a failed reading is not kept for the next download
        if (this.space === space) {
          this.space = undefined;
        }
        throw error;
      }
      // past half of the reading the books are no longer trusted: the second pass reads the disk
      if (available - space.taken >= need && (reread || space.taken + BigInt(bytes) <= available / 2n)) {
        space.taken += BigInt(bytes);
        return true;
      }
    }
    return false;
  }

  async root(): Promise<string> {
    const configured = process.env.FRAMELEAF_ICLOUD_STAGING_PATH || undefined;
    const mediaLocation = StorageCore.getMediaLocation();
    const key = `${configured ?? ''}\0${mediaLocation}`;
    const cached = this.verifiedRoot;
    if (cached && cached.key === key && Date.now() - cached.at < 30_000) {
      await ensureWritableStagingFolder(cached.root);
      return cached.root;
    }
    const root = configured ? resolve(configured) : join(bundledICloudDirectory(), 'staging');
    await mkdir(root, { recursive: true, mode: 0o700 });
    if ((await realpath(root)) !== root || !(await lstat(root).then((result) => result.isDirectory()))) {
      throw new Error('staging_symlink');
    }
    await ensureWritableStagingFolder(root);
    const roots = [
      // The default root is a private, server-owned folder inside the media location by design.
      ...(configured ? [mediaLocation] : []),
      ...(await this.libraries.getAll().then((result) => result.flatMap(({ importPaths }) => importPaths))),
    ];
    for (const path of roots) {
      const canonical = await realpath(path).catch(() => resolve(path));
      if (isWithinDirectory(canonical, root) || isWithinDirectory(root, canonical)) {
        throw new Error('staging_overlaps_library');
      }
    }
    this.verifiedRoot = { key, root, at: Date.now() };
    return root;
  }

  async download(
    connection: ICloudConnection,
    resource: ICloudResource,
    auditCheck?: () => Promise<boolean>,
    maxBytesPerSec?: number | (() => number | undefined),
  ): Promise<string> {
    const root = await this.root();
    const directory = join(root, resource.id);
    await mkdir(directory, { mode: 0o700 }).catch((error) => {
      if (error.code !== 'EEXIST') {
        throw error;
      }
    });
    return this.downloadInto(connection, resource, directory, auditCheck, maxBytesPerSec);
  }

  private async downloadInto(
    connection: ICloudConnection,
    resource: ICloudResource,
    directory: string,
    auditCheck?: () => Promise<boolean>,
    maxBytesPerSec?: number | (() => number | undefined),
  ): Promise<string> {
    if (resource.auditRequestId && (!auditCheck || !(await auditCheck()))) {
      throw new Error('audit_authority_changed');
    }
    if ((await realpath(directory)) !== directory || !(await lstat(directory).then((result) => result.isDirectory()))) {
      throw new Error('staging_symlink');
    }
    await ensureWritableStagingFolder(directory);
    const target = join(directory, 'complete');
    if (resource.stagingPath && resource.stagingPath !== target) {
      throw new Error('staging_path_invalid');
    }
    if (!Number.isSafeInteger(resource.expectedSize) || resource.expectedSize <= 0) {
      throw new Error('staging_resource_empty');
    }
    if (
      await lstat(target)
        .then((stat) => stat.isFile() && !stat.isSymbolicLink())
        .catch(() => false)
    ) {
      return target;
    }
    const expectedAppleChecksum = resource.auditRequestId ? undefined : expectedAppleChecksumOf(resource);
    const partialName = expectedAppleChecksum ? resumablePartialName(resource) : `${resource.leaseToken}.partial`;
    const sidecarName = rangesSidecarName(partialName);
    const temporary = join(directory, partialName);
    const sidecarPath = join(directory, sidecarName);
    let completedRanges: Array<[number, number]> = [];
    let existingSize = 0;
    let hasSidecar = false;
    let resumedAlreadyVerified = false;
    if (expectedAppleChecksum) {
      const existing = await lstat(temporary).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') {
          return;
        }
        throw error;
      });
      if (existing) {
        if (existing.isSymbolicLink() || !existing.isFile()) {
          throw new Error('staging_symlink');
        }
        if (existing.size > 0 && existing.size <= resource.expectedSize) {
          const savedRanges = await readRangesSidecar(
            sidecarPath,
            resource.fingerprint,
            resource.expectedSize,
            existing.size,
          );
          if (savedRanges) {
            completedRanges = savedRanges;
            existingSize = existing.size;
            hasSidecar = true;
          } else if (existing.size < resource.expectedSize) {
            completedRanges = [[0, existing.size]];
            existingSize = existing.size;
          } else if (await verifyAppleChecksum(temporary, expectedAppleChecksum, resource.expectedSize)) {
            // A sequential download that crashed between the final write and link() can promote without re-downloading.
            completedRanges = [[0, existing.size]];
            existingSize = existing.size;
            resumedAlreadyVerified = true;
            await unlink(sidecarPath).catch(() => {});
          } else {
            await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
              if (error.code !== 'ENOENT') {
                throw error;
              }
            });
            await unlink(sidecarPath).catch(() => {});
          }
        } else {
          await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') {
              throw error;
            }
          });
          await unlink(sidecarPath).catch(() => {});
        }
      }
    }
    const resumedBytes = coveredByteCount(completedRanges);
    const remainingToFit = Math.max(0, resource.expectedSize - resumedBytes);
    if (!(await this.fits(directory, remainingToFit))) {
      throw new Error('staging_disk_full');
    }
    if (!(await this.repository.progress(resource, { status: 'staging', stagingPath: target }))) {
      throw new Error('lease_changed');
    }
    // Only the current resource lease may retire abandoned partials; complete is never included.
    const abandoned = await readdir(directory);
    if (abandoned.length > 32) {
      throw new Error('staging_requires_cleanup');
    }
    for (const name of abandoned) {
      if (isPartialFileName(name) && name !== partialName && name !== sidecarName) {
        await unlink(join(directory, name)).catch((error) => {
          if (error.code !== 'ENOENT') {
            throw error;
          }
        });
      }
    }
    const file =
      existingSize > 0
        ? await open(temporary, constants.O_WRONLY | constants.O_NOFOLLOW, 0o600)
        : await open(
            temporary,
            constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
            0o600,
          );
    if (existingSize > 0) {
      const verified = await file.stat();
      if (!verified.isFile() || verified.size !== existingSize) {
        await file.close();
        throw new Error('staging_symlink');
      }
    }
    const initialThrottleKey = JSON.stringify({
      maxBandwidthMbps: connection.config?.maxBandwidthMbps ?? null,
      quietHours: connection.config?.quietHours ?? null,
    });
    let liveThrottleConfig: ICloudConnection['config'] | undefined;
    let lastRateCheckAt = 0;
    let cachedRate: number | undefined = typeof maxBytesPerSec === 'function' ? undefined : maxBytesPerSec;
    const controller = new AbortController();
    let checking: Promise<void> | undefined;
    const heartbeat = setInterval(() => {
      if (checking) {
        return;
      }
      // A query that failed says nothing about the connection or the lease: the next tick asks again. An audit
      // check that throws is its pause or cancel, which still stops the download.
      const unanswered = Symbol('unanswered');
      checking = (async () => {
        const current = await this.repository.get(connection.id).catch(() => unanswered);
        if (current === unanswered) {
          return;
        }
        const liveConnection = current as ICloudConnection | undefined;
        if (liveConnection?.state !== 'connected' || (auditCheck && !(await auditCheck()))) {
          controller.abort();
          return;
        }
        if (liveConnection.config) {
          const nextThrottleKey = JSON.stringify({
            maxBandwidthMbps: liveConnection.config.maxBandwidthMbps ?? null,
            quietHours: liveConnection.config.quietHours ?? null,
          });
          if (nextThrottleKey !== initialThrottleKey) {
            liveThrottleConfig = liveConnection.config;
            lastRateCheckAt = 0;
          } else if (liveThrottleConfig) {
            liveThrottleConfig = undefined;
            lastRateCheckAt = 0;
          }
        }
        if ((await this.repository.progress(resource, { status: 'staging' }).catch(() => unanswered)) === false) {
          controller.abort();
        }
      })()
        .catch(() => controller.abort())
        .finally(() => {
          checking = undefined;
        });
    }, 60_000);
    let received = resumedBytes;
    let staged = false;
    let keepPartial = false;
    let contiguousSafe = true;
    let leaseOwned = true;
    let unlinkAllowed = !expectedAppleChecksum;
    let segmented = resource.expectedSize > this.segmentBytes;
    let canStreamHash = resumedBytes === 0;
    const sha1Hash = canStreamHash ? createHash('sha1') : undefined;
    const sha256Hash = canStreamHash ? createHash('sha256') : undefined;
    let hashedBytes = 0;
    const resolveBandwidthScope = (): { key: string; bytesPerSec: number } | undefined => {
      if (liveThrottleConfig) {
        const now = Date.now();
        if (lastRateCheckAt === 0 || now - lastRateCheckAt >= 5000) {
          lastRateCheckAt = now;
          const effectiveMbps = evaluateICloudQuietHours(liveThrottleConfig).effectiveBandwidthMbps;
          cachedRate =
            typeof effectiveMbps === 'number' && effectiveMbps > 0
              ? Math.floor((effectiveMbps * 1_000_000) / 8)
              : undefined;
        }
        return { key: connection.id, bytesPerSec: cachedRate !== undefined && cachedRate > 0 ? cachedRate : 0 };
      }
      if (typeof maxBytesPerSec === 'function') {
        const now = Date.now();
        if (lastRateCheckAt === 0 || now - lastRateCheckAt >= 5000) {
          lastRateCheckAt = now;
          cachedRate = maxBytesPerSec();
        }
        return { key: connection.id, bytesPerSec: cachedRate !== undefined && cachedRate > 0 ? cachedRate : 0 };
      }
      if (lastRateCheckAt === 0) {
        cachedRate = maxBytesPerSec;
      }
      return cachedRate !== undefined && cachedRate > 0 ? { key: connection.id, bytesPerSec: cachedRate } : undefined;
    };
    const rawFileName = resource.source?.originalFileName;
    const activeEntry = {
      connectionId: connection.id,
      fileName: typeof rawFileName === 'string' && rawFileName.trim() ? basename(rawFileName.trim()) : null,
      bytesReceived: resumedBytes,
      expectedSize: resource.expectedSize,
      lastSampleAt: Date.now(),
      lastSampleBytes: resumedBytes,
      bytesPerSec: 0,
    };
    this.activeTransfers.set(resource.id, activeEntry);
    const noteActiveBytes = (delta: number) => {
      if (delta <= 0) {
        return;
      }
      activeEntry.bytesReceived = Math.min(activeEntry.expectedSize, activeEntry.bytesReceived + delta);
      const now = Date.now();
      const elapsedMs = now - activeEntry.lastSampleAt;
      if (elapsedMs >= 1000) {
        const instant = ((activeEntry.bytesReceived - activeEntry.lastSampleBytes) * 1000) / elapsedMs;
        activeEntry.bytesPerSec =
          activeEntry.bytesPerSec === 0 ? instant : activeEntry.bytesPerSec * 0.7 + instant * 0.3;
        activeEntry.lastSampleAt = now;
        activeEntry.lastSampleBytes = activeEntry.bytesReceived;
      }
    };

    const downloadSegment = async (options: {
      start: number;
      end: number;
      useRange: boolean;
      signal: AbortSignal;
      onAdvance: (pos: number) => void;
      allowStreamHash?: boolean;
    }): Promise<{ upstreamRanges: 'bytes' | 'none' | undefined }> => {
      let pos = options.start;
      const limit = options.end + 1;
      let stalledRetries = 0;
      let lastUpstreamRanges: 'bytes' | 'none' | undefined;
      while (pos < limit) {
        if (options.signal.aborted) {
          throw new ICloudTransportError('icloud_cancelled');
        }
        const attemptStart = pos;
        const range: ICloudDownloadRange | undefined =
          options.useRange || pos > 0 ? { start: pos, end: options.end } : undefined;
        let pendingWrite: Promise<void> = Promise.resolve();
        try {
          const response = await this.repository.useSession(connection.id, connection.ownerId, async (current) => {
            if (current.state !== 'connected') {
              throw new Error('connection_paused');
            }
            const session = await this.transport.decodeSession(current.id, current.encryptedSession);
            const response = await this.transport.download(
              {
                session,
                library: resource.library,
                recordId: resource.recordId,
                resourceKey: resource.resourceKey,
                expectedFingerprint: resource.fingerprint,
                ...(range && { range }),
              },
              options.signal,
            );
            // Most downloads hand the session back as it was; only a changed one is worth a write to the connection.
            const unchanged = JSON.stringify(response.session) === JSON.stringify(session);
            return {
              value: response,
              ...(!unchanged && { encryptedSession: await this.transport.encodeSession(current.id, response.session) }),
            };
          });
          if (response.fingerprint !== resource.fingerprint || response.size !== resource.expectedSize) {
            response.stream.destroy();
            throw new Error('source_identity_changed');
          }
          lastUpstreamRanges = response.upstreamRanges;
          const bandwidth = this.bandwidth;
          const writer = new Writable({
            write(chunk: Buffer, _encoding, callback) {
              if (pos + chunk.length > limit || pos + chunk.length > resource.expectedSize) {
                callback(new Error('source_size_mismatch'));
                return;
              }
              const work = (async () => {
                await bandwidth.acquire(chunk.length, options.signal, resolveBandwidthScope());
                let offset = 0;
                while (offset < chunk.length) {
                  const writePos = pos;
                  const { bytesWritten } = await file.write(chunk, offset, chunk.length - offset, writePos);
                  if (bytesWritten <= 0) {
                    throw new Error('staging_write_failed');
                  }
                  if (options.allowStreamHash && canStreamHash && sha1Hash && sha256Hash) {
                    if (writePos === hashedBytes) {
                      const slice =
                        offset === 0 && bytesWritten === chunk.length
                          ? chunk
                          : chunk.subarray(offset, offset + bytesWritten);
                      sha1Hash.update(slice);
                      sha256Hash.update(slice);
                      hashedBytes += bytesWritten;
                    } else {
                      canStreamHash = false;
                    }
                  }
                  pos += bytesWritten;
                  offset += bytesWritten;
                  noteActiveBytes(bytesWritten);
                  options.onAdvance(pos);
                }
              })();
              pendingWrite = work;
              void work
                .then(() => callback())
                .catch((writeError: unknown) =>
                  callback(writeError instanceof Error ? writeError : new Error(String(writeError))),
                );
            },
          });
          await pipeline(response.stream, writer, { signal: options.signal });
          await pendingWrite;
          if (pos !== limit) {
            throw new Error('source_size_mismatch');
          }
          stalledRetries = 0;
        } catch (error) {
          // Wait for any in-flight file.write() to settle before reading `pos`, resuming, truncating, or closing `file`.
          await pendingWrite.catch(() => {});
          if (options.signal.aborted || !isResumableStreamError(error)) {
            throw error;
          }
          if (pos > attemptStart) {
            stalledRetries = 0;
            continue;
          }
          if (++stalledRetries > ICLOUD_RESUME_STALLED_RETRIES) {
            throw error;
          }
          if (this.resumeBackoffMs > 0) {
            await delay(this.resumeBackoffMs * stalledRetries, undefined, { signal: options.signal }).catch(() => {
              throw new ICloudTransportError('icloud_cancelled');
            });
          }
        }
      }
      return { upstreamRanges: lastUpstreamRanges };
    };

    try {
      let lastUpstreamRanges: 'bytes' | 'none' | undefined;
      let sidecarQueue: Promise<void> = Promise.resolve();
      const persistSidecar = (ranges: Array<[number, number]>): Promise<boolean> => {
        if (!expectedAppleChecksum || ranges.length === 0) {
          return Promise.resolve(false);
        }
        const snapshot = ranges.map(([s, e]): [number, number] => [s, e]);
        const next = sidecarQueue.then(() =>
          writeRangesSidecar(sidecarPath, resource.fingerprint, resource.expectedSize, snapshot)
            .then(() => {
              hasSidecar = true;
              return true;
            })
            .catch(() => false),
        );
        sidecarQueue = next.then(() => {});
        return next;
      };
      const removeSidecar = (): Promise<boolean> => {
        const next = sidecarQueue.then(() =>
          unlink(sidecarPath)
            .then(() => {
              hasSidecar = false;
              return true;
            })
            .catch((error: NodeJS.ErrnoException) => {
              if (error.code === 'ENOENT') {
                hasSidecar = false;
                return true;
              }
              return false;
            }),
        );
        sidecarQueue = next.then(() => {});
        return next;
      };
      const activeBandwidthLimitBytesPerSec = (): number | undefined => {
        const globalRate = resolveGlobalBandwidthLimitBytesPerSec();
        const scopedRate = resolveBandwidthScope()?.bytesPerSec;
        const normalizedScoped = scopedRate !== undefined && scopedRate > 0 ? scopedRate : undefined;
        if (globalRate !== undefined && normalizedScoped !== undefined) {
          return Math.min(globalRate, normalizedScoped);
        }
        return globalRate ?? normalizedScoped;
      };
      while (received < resource.expectedSize) {
        if (controller.signal.aborted) {
          throw new ICloudTransportError('icloud_cancelled');
        }
        const missing = missingByteSegments(
          completedRanges,
          resource.expectedSize,
          segmented ? this.segmentBytes : resource.expectedSize,
        );
        if (missing.length === 0) {
          received = resource.expectedSize;
          break;
        }
        const workers = parseParallelSegments(this.parallelSegments);
        let canParallel =
          segmented &&
          workers > 1 &&
          lastUpstreamRanges === 'bytes' &&
          missing.length > 1 &&
          allowsParallelSegmentsForBandwidth(activeBandwidthLimitBytesPerSec()) &&
          !serverStrainedSince(Date.now() - ICLOUD_STRAIN_PARALLEL_COOLDOWN_MS);
        if (
          canParallel &&
          expectedAppleChecksum &&
          completedRanges.length > 0 &&
          !(await persistSidecar(completedRanges))
        ) {
          // Pre-persist the sidecar before spawning parallel sparse workers so an abrupt crash
          // mid-wave never leaves unrecorded sparse holes on disk without a sidecar.
          canParallel = false;
        }
        if (canParallel) {
          canStreamHash = false;
          const partial = new Map<number, number>();
          const parallelAbort = new AbortController();
          const workerSignal = AbortSignal.any([controller.signal, parallelAbort.signal]);
          let nextIndex = 0;
          let firstError: unknown;
          const runWorker = async () => {
            while (!workerSignal.aborted) {
              const index = nextIndex++;
              if (index >= missing.length) {
                return;
              }
              const segment = missing[index];
              let segPos = segment.start;
              try {
                await downloadSegment({
                  start: segment.start,
                  end: segment.end,
                  useRange: true,
                  signal: workerSignal,
                  onAdvance: (pos) => {
                    segPos = pos;
                    partial.set(segment.start, pos);
                  },
                });
                partial.delete(segment.start);
                completedRanges = mergeByteRanges([...completedRanges, [segment.start, segment.end + 1]]);
                received = coveredByteCount(completedRanges);
                if (expectedAppleChecksum) {
                  void persistSidecar(completedRanges);
                }
              } catch (error) {
                if (segPos > segment.start) {
                  partial.set(segment.start, segPos);
                }
                if (firstError === undefined) {
                  firstError = error;
                  parallelAbort.abort();
                }
                return;
              }
            }
          };
          await Promise.all(Array.from({ length: Math.min(workers, missing.length) }, () => runWorker()));
          for (const [segStart, segEnd] of partial) {
            if (segEnd > segStart) {
              completedRanges = mergeByteRanges([...completedRanges, [segStart, segEnd]]);
            }
          }
          received = coveredByteCount(completedRanges);
          if (firstError !== undefined) {
            await sidecarQueue;
            const savedSparse =
              expectedAppleChecksum && completedRanges.length > 0 && (await persistSidecar(completedRanges));
            if (!savedSparse) {
              const contiguousEnd = contiguousBytePrefix(completedRanges);
              await removeSidecar();
              try {
                await file.truncate(contiguousEnd);
              } catch {
                contiguousSafe = false;
              }
              completedRanges = contiguousEnd > 0 ? [[0, contiguousEnd]] : [];
              received = contiguousEnd;
            }
            throw firstError;
          }
          break;
        }
        const nextSeg = missing[0];
        let segPos = nextSeg.start;
        try {
          const { upstreamRanges } = await downloadSegment({
            start: nextSeg.start,
            end: nextSeg.end,
            useRange: segmented || nextSeg.start > 0 || nextSeg.end < resource.expectedSize - 1,
            signal: controller.signal,
            allowStreamHash: true,
            onAdvance: (pos) => {
              segPos = pos;
              if (completedRanges.length === 0 || (completedRanges.length === 1 && completedRanges[0][0] === 0)) {
                received = pos;
              }
            },
          });
          completedRanges = mergeByteRanges([...completedRanges, [nextSeg.start, nextSeg.end + 1]]);
          received = coveredByteCount(completedRanges);
          if (expectedAppleChecksum) {
            if (completedRanges.length > 1) {
              await persistSidecar(completedRanges);
            } else if (hasSidecar && completedRanges.length === 1) {
              // Gap-fill merged sparse ranges back into a single contiguous interval: remove the stale
              // sidecar once file size matches the interval end, or update it if trailing bytes exist.
              const currentStat = await file.stat().catch(() => {});
              if (currentStat && completedRanges[0][0] === 0 && currentStat.size === completedRanges[0][1]) {
                if (!(await removeSidecar())) {
                  await persistSidecar(completedRanges);
                }
              } else {
                await persistSidecar(completedRanges);
              }
            }
          }
          lastUpstreamRanges = upstreamRanges;
          if ((segmented || nextSeg.start > 0) && upstreamRanges === 'none') {
            // Upstream ignored Range headers; avoid slicing further requests so the bridge does not skip from byte 0.
            segmented = false;
          }
        } catch (error) {
          if (segPos > nextSeg.start) {
            completedRanges = mergeByteRanges([...completedRanges, [nextSeg.start, segPos]]);
            received = coveredByteCount(completedRanges);
            if (expectedAppleChecksum && (completedRanges.length > 1 || hasSidecar)) {
              const savedSparse = await persistSidecar(completedRanges);
              if (!savedSparse) {
                const contiguousEnd = contiguousBytePrefix(completedRanges);
                try {
                  await file.truncate(contiguousEnd);
                  await removeSidecar();
                  completedRanges = contiguousEnd > 0 ? [[0, contiguousEnd]] : [];
                  received = contiguousEnd;
                } catch {
                  contiguousSafe = false;
                }
              }
            }
          }
          throw error;
        }
      }
      await sidecarQueue;
      if (received !== resource.expectedSize) {
        throw new Error('source_size_mismatch');
      }
      await file.sync();
      if (resumedBytes > 0 && expectedAppleChecksum && !resumedAlreadyVerified) {
        const authentic = await verifyAppleChecksum(temporary, expectedAppleChecksum, resource.expectedSize);
        if (!authentic) {
          throw new Error('source_identity_changed');
        }
      }
      let precomputedDigests: PrecomputedMediaDigests | undefined;
      if (canStreamHash && sha1Hash && sha256Hash && hashedBytes === resource.expectedSize) {
        const finalStat = await file.stat();
        if (finalStat.isFile() && finalStat.size === resource.expectedSize) {
          precomputedDigests = {
            sha1: sha1Hash.digest(),
            sha256: sha256Hash.digest(),
            sizeInBytes: resource.expectedSize,
            identity: {
              dev: finalStat.dev,
              ino: finalStat.ino,
              size: finalStat.size,
              mtimeMs: finalStat.mtimeMs,
            },
          };
        }
      }
      if (auditCheck && !(await auditCheck())) {
        throw new Error('lease_changed');
      }
      if (!(await this.repository.progress(resource, { status: 'staging' }))) {
        leaseOwned = false;
        throw new Error('lease_changed');
      }
      await link(temporary, target);
      staged = true;
      unlinkAllowed = true;
      if (precomputedDigests) {
        this.rememberStagedDigests(target, precomputedDigests);
      }
      const dir = await open(directory, 'r');
      try {
        await dir.sync();
      } finally {
        await dir.close();
      }
      return target;
    } catch (error) {
      if (controller.signal.aborted) {
        leaseOwned = false;
      }
      keepPartial =
        !staged &&
        contiguousSafe &&
        leaseOwned &&
        Boolean(expectedAppleChecksum) &&
        received > 0 &&
        received < resource.expectedSize &&
        isPreservablePartialError(error);
      if (keepPartial) {
        await file.sync().catch(() => {});
      } else if (!staged) {
        // Nothing is staged, so the item gives its share of the staging budget back while it waits to be retried.
        // Only unlink a shared resumable partial when our database lease still owns this resource.
        const released =
          leaseOwned && (await this.repository.progress(resource, { stagingPath: null }).catch(() => false)) === true;
        if (released) {
          unlinkAllowed = true;
        }
      }
      throw error;
    } finally {
      this.activeTransfers.delete(resource.id);
      clearInterval(heartbeat);
      controller.abort();
      await checking;
      await file.close();
      if (staged || (!keepPartial && unlinkAllowed)) {
        await unlink(temporary).catch(() => {});
        await unlink(sidecarPath).catch(() => {});
        await unlink(`${sidecarPath.replace(/\.json$/, '')}.tmp`).catch(() => {});
      }
    }
  }

  /**
   * Removes unfinished partial files for an excluded/abandoned resource only when no `complete` file exists,
   * leaving verified recovery copies untouched. Returns true when no staged file remains on disk.
   */
  async cleanupPartial(resource: ICloudResource): Promise<boolean> {
    const root = await this.root();
    const expected = join(root, resource.id, 'complete');
    if (resource.stagingPath !== expected || resource.auditRequestId) {
      return false;
    }
    const folder = await realpath(join(root, resource.id)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') {
        throw error;
      }
    });
    if (folder === undefined) {
      return true;
    }
    if (folder !== join(root, resource.id)) {
      throw new Error('staging_symlink');
    }
    const hasComplete = await lstat(expected)
      .then(() => true)
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') {
          return false;
        }
        throw error;
      });
    if (hasComplete) {
      return false;
    }
    const leftover = await readdir(folder).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        return [] as string[];
      }
      throw error;
    });
    for (const name of leftover) {
      if (isPartialFileName(name)) {
        await unlink(join(folder, name)).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') {
            throw error;
          }
        });
      }
    }
    await rmdir(folder).catch(() => {});
    return true;
  }

  async cleanup(resource: ICloudResource): Promise<void> {
    const root = await this.root();
    const expected = join(root, resource.id, 'complete');
    this.stagedDigests.delete(expected);
    if (resource.stagingPath !== expected) {
      if (resource.auditRequestId) {
        throw new Error('audit_staging_path_invalid');
      }
      return;
    }
    const folder = await realpath(join(root, resource.id)).catch((error) => {
      if (error.code !== 'ENOENT') {
        throw error;
      }
    });
    if (folder === undefined) {
      // already cleaned: a cleanup whose database write did not land is run again
      return;
    }
    if (folder !== join(root, resource.id)) {
      throw new Error('staging_symlink');
    }
    await unlink(expected).catch((error) => {
      if (error.code !== 'ENOENT') {
        throw error;
      }
    });
    const leftover = await readdir(folder).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        return [] as string[];
      }
      throw error;
    });
    for (const name of leftover) {
      if (isPartialFileName(name)) {
        await unlink(join(folder, name)).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') {
            throw error;
          }
        });
      }
    }
    // The item's folder goes with its file: a large library would otherwise leave one empty folder per photo.
    await rmdir(join(root, resource.id)).catch(() => {});
  }
}
