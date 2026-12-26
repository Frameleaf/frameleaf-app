import { Injectable } from '@nestjs/common';
import { open, stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import type { Stats } from 'node:fs';
import type { StillRung } from 'src/types.js';
import { AssetType, Colorspace, MediaHealthStatus } from 'src/enum.js';
import { sharpConfiguration } from 'src/queue/sharp-configuration.js';
import { SharpResourceLimitError } from 'src/queue/sharp-protocol.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { MediaRepository } from 'src/repositories/media.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { designFileHasSignature } from 'src/utils/design-preview.js';
import { executionDelay, executionSignal } from 'src/utils/execution-signal.js';
import { JPEG_MARKER_WINDOW, findJpegMarker, isJpegFileName } from 'src/utils/file-problem.js';
import { hasFontSignature } from 'src/utils/font-file.js';
import { isLockedPath } from 'src/utils/locked-read.js';
import { DAMAGED_CONTAINER, isUndecodableError } from 'src/utils/media-decode.js';
import { classifyImageDecodeFailure } from 'src/utils/media-health.js';
import { mimeTypes } from 'src/utils/mime-types.js';
import { RawRenderError, renderRawWithLibRaw } from 'src/utils/raw-renderer.js';
import { noteIfServerStrain } from 'src/utils/server-strain.js';

/** Whether the file's first 64 KiB hold a JPEG start marker; undefined when it could not be read (FL-1337). */
const hasJpegMarker = async (path: string): Promise<boolean | undefined> => {
  try {
    const file = await open(path, 'r');
    try {
      const { bytesRead, buffer } = await file.read(Buffer.alloc(JPEG_MARKER_WINDOW), 0, JPEG_MARKER_WINDOW, 0);
      return findJpegMarker(buffer.subarray(0, bytesRead)) !== null;
    } finally {
      await file.close();
    }
  } catch {
    return undefined;
  }
};
// FL-1353: how long a check may go without progress (bytes hashed, packets read), not how long it may run:
// a 50 GB video takes minutes and is fine. Native operations retain their concurrency slot after timeout.
const validationTimeout = () => {
  const value = Number(process.env.FRAMELEAF_MEDIA_VALIDATION_TIMEOUT_MS || 120_000);
  return Number.isFinite(value) ? Math.min(86_400_000, Math.max(10_000, Math.trunc(value))) : 120_000;
};
/**
 * Validation slots across the process. Scales with the image worker pool so high-concurrency imports
 * (e.g. iCloud at 100 downloads at once) do not bottleneck behind two slots; videos are capped separately
 * so long ffprobe packet scans never starve photos.
 */
const validationConcurrency = () => {
  const configured = process.env.FRAMELEAF_MEDIA_VALIDATION_CONCURRENCY || undefined;
  if (configured !== undefined) {
    const value = Number(configured);
    if (Number.isFinite(value)) {
      return Math.min(32, Math.max(1, Math.trunc(value)));
    }
  }
  return Math.min(16, Math.max(4, sharpConfiguration().workers * 2));
};
export type MediaIntegrityIdentity = Pick<Stats, 'dev' | 'ino' | 'size' | 'mtimeMs' | 'ctimeMs'>;
export type PrecomputedMediaDigests = {
  sha1: Buffer;
  sha256: Buffer;
  sizeInBytes: number;
  identity: Pick<MediaIntegrityIdentity, 'dev' | 'ino' | 'size' | 'mtimeMs'>;
};
export type MediaIntegrityResult =
  | {
      status: 'healthy';
      reason: 'verified';
      sha1: Buffer;
      sha256: Buffer;
      sizeInBytes: number;
      identity: MediaIntegrityIdentity;
    }
  | { status: 'missing'; reason: 'file_missing' }
  | { status: 'unreadable'; reason: 'access_denied' | 'not_regular_file' }
  /**
   * FL-1337: `message` is the decoder's own words, when a decode failed, so a damaged file can be told
   * apart by its cause (`classifyFileProblem`). Raw text: never shown on an everyday screen or stored.
   */
  | { status: 'corrupt'; reason: 'expected_mismatch' | 'empty_file' | 'decode_failed'; message?: string }
  | {
      status: 'unsupported';
      reason: 'raw_decode_unsupported' | 'media_type_unsupported' | 'decode_unsupported';
      message?: string;
    }
  | { status: 'timeout'; reason: 'validation_timeout' | 'decode_timeout' }
  /**
   * FL-721 (spec §8.3): a sealed Locked file (its bytes start with `FLLK`). It is never hashed or
   * decoded here, so never called damaged: "encrypted, not checked". Its GCM tags prove it intact.
   */
  | { status: 'encrypted'; reason: 'locked_encrypted' }
  | {
      status: 'transient';
      reason:
        | 'io_failed'
        | 'file_changed'
        | 'decoder_unavailable'
        | 'decoder_resource_limit'
        | 'raw_decode_damaged'
        | 'decode_unverified'
        | 'validation_busy';
      message?: string;
    };
export type MediaIntegrityInput = {
  path: string;
  originalFileName: string;
  type: AssetType;
  expected?: { sha1?: Buffer; sha256?: Buffer; sizeInBytes?: number };
  precomputedDigests?: PrecomputedMediaDigests;
  deep?: boolean;
};
export type MediaIntegrityValidation = {
  result: Promise<MediaIntegrityResult>;
  /** Actual hashing/decoder completion, including noncooperative work after the deadline. */
  settled: Promise<void>;
  cancel: () => void;
};

/** Over the pixel or memory limit, or the image worker died: nothing about the file. */
const isDecoderLimit = (error: unknown) =>
  error instanceof SharpResourceLimitError || (error instanceof Error && /^Sharp child closed \(/.test(error.message));

/**
 * The file at `path` is still the one a verification read: same file, size and times. It is asked under database
 * locks, so storage that does not answer in time counts as changed instead of holding them (FL-2211).
 */
export const unchangedSince =
  (path: string, timeoutMs = 2000) =>
  async ({ identity }: { identity: MediaIntegrityIdentity }): Promise<boolean> => {
    const answered = new AbortController();
    const now = await Promise.race([
      stat(path).catch(() => {}),
      delay(timeoutMs, undefined, { signal: answered.signal }),
    ]).finally(() => answered.abort());
    return (
      !!now &&
      now.isFile() &&
      Object.entries(identity).every(([key, value]) => now[key as keyof MediaIntegrityIdentity] === value)
    );
  };

/**
 * `validate`, waiting its turn while every slot is taken: more work runs at once (FL-1724) than files are read.
 * Owner 2026-12-05: work that is going fine is never ended by a time limit. The wait used to give up after a
 * minute and count a failed try against the photo, and one large video holds a turn for an hour.
 */
export const validateInTurn = async (
  integrity: Pick<MediaIntegrityService, 'validate'> & Partial<Pick<MediaIntegrityService, 'waitForSlot'>>,
  input: MediaIntegrityInput,
): Promise<MediaIntegrityResult> => {
  for (;;) {
    const result = await integrity.validate(input);
    if (!(result.status === 'transient' && result.reason === 'validation_busy')) {
      return result;
    }
    // stops with the job: wakes as soon as any validation slot frees, or after 100 ms fallback
    const signal = executionSignal();
    const wake = new AbortController();
    const combined = signal ? AbortSignal.any([signal, wake.signal]) : wake.signal;
    try {
      await Promise.race([...(integrity.waitForSlot ? [integrity.waitForSlot(combined)] : []), executionDelay(100)]);
    } finally {
      wake.abort();
    }
  }
};

@Injectable()
export class MediaIntegrityService {
  // Hold a slot until native hashing/LibRaw settles, even after the caller's deadline expires.
  private activeValidations = 0;
  private activeVideoValidations = 0;
  private readonly maxValidations = validationConcurrency();
  private readonly maxVideoValidations = Math.max(1, Math.min(4, Math.floor(this.maxValidations / 2)));
  private readonly slotWaiters = new Set<() => void>();
  private readonly timeoutMs = validationTimeout();
  constructor(
    private storageRepository: StorageRepository,
    private cryptoRepository: CryptoRepository,
    private mediaRepository: MediaRepository,
  ) {}

  /** Resolves the next time a validation slot frees, so callers waiting on `validation_busy` wake immediately. */
  waitForSlot(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new Error('Aborted'));
    }
    return new Promise<void>((resolve, reject) => {
      const wake = () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = () => {
        this.slotWaiters.delete(wake);
        reject(signal?.reason ?? new Error('Aborted'));
      };
      this.slotWaiters.add(wake);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private notifySlotWaiters(): void {
    if (this.slotWaiters.size === 0) {
      return;
    }
    const waiters = [...this.slotWaiters];
    this.slotWaiters.clear();
    for (const resolve of waiters) {
      resolve();
    }
  }

  async validate(input: MediaIntegrityInput): Promise<MediaIntegrityResult> {
    return this.validateWithSettlement(input).result;
  }

  validateWithSettlement(input: MediaIntegrityInput): MediaIntegrityValidation {
    const isVideo = input.type === AssetType.Video;
    if (
      this.activeValidations >= this.maxValidations ||
      (isVideo && this.activeVideoValidations >= this.maxVideoValidations)
    ) {
      return {
        result: Promise.resolve({ status: 'transient', reason: 'validation_busy' }),
        settled: Promise.resolve(),
        cancel: () => {},
      };
    }
    this.activeValidations++;
    if (isVideo) {
      this.activeVideoValidations++;
    }
    const controller = new AbortController();
    const refusal = Promise.withResolvers<MediaIntegrityResult>();
    const cancel = () => {
      controller.abort();
      refusal.resolve({ status: 'timeout', reason: 'validation_timeout' });
    };
    // Each sign of progress restarts the window, so only a read that has stalled for the whole window is
    // stopped. The timer alone keeps the time: no clock is read.
    let timer = setTimeout(cancel, this.timeoutMs);
    const touch = () => {
      if (controller.signal.aborted) {
        return; // a read that outlives its refusal starts no new window
      }
      clearTimeout(timer);
      timer = setTimeout(cancel, this.timeoutMs);
    };
    // a cancelled job stops a read that is still making progress, and frees its slot
    const execution = executionSignal();
    const signal = execution ? AbortSignal.any([controller.signal, execution]) : controller.signal;
    const work = this.validateFile(input, signal, touch).finally(() => {
      this.activeValidations--;
      if (isVideo) {
        this.activeVideoValidations--;
      }
      this.notifySlotWaiters();
    });
    return {
      result: Promise.race([work, refusal.promise]).finally(() => clearTimeout(timer)),
      settled: work.then(() => {}).catch(() => {}),
      cancel,
    };
  }

  private async validateFile(
    input: MediaIntegrityInput,
    signal: AbortSignal,
    touch: () => void,
  ): Promise<MediaIntegrityResult> {
    try {
      const before = await this.storageRepository.stat(input.path);
      if (!before.isFile()) {
        return { status: 'unreadable', reason: 'not_regular_file' };
      }
      if (await isLockedPath(input.path)) {
        return { status: 'encrypted', reason: 'locked_encrypted' };
      }
      if (signal.aborted) {
        return { status: 'timeout', reason: 'validation_timeout' };
      }
      const precomputed = input.precomputedDigests;
      const canReuseDigests =
        precomputed !== undefined &&
        precomputed.sizeInBytes === before.size &&
        precomputed.identity.dev === before.dev &&
        precomputed.identity.ino === before.ino &&
        precomputed.identity.size === before.size &&
        precomputed.identity.mtimeMs === before.mtimeMs;
      const digests = canReuseDigests
        ? { sha1: precomputed.sha1, sha256: precomputed.sha256, sizeInBytes: precomputed.sizeInBytes }
        : await this.cryptoRepository.hashFileDigests(input.path, { signal, onProgress: touch });
      if (signal.aborted) {
        return { status: 'timeout', reason: 'validation_timeout' };
      }
      touch();
      const identity = {
        dev: before.dev,
        ino: before.ino,
        size: before.size,
        mtimeMs: before.mtimeMs,
        ctimeMs: before.ctimeMs,
      };
      const fileChanged = (current: Stats) =>
        !current.isFile() ||
        digests.sizeInBytes !== before.size ||
        Object.entries(identity).some(([key, value]) => current[key as keyof MediaIntegrityIdentity] !== value);
      // Fast-fail empty files and expected size/hash mismatches before spawning Sharp/LibRaw/ffprobe.
      const expected = input.expected;
      const isEmpty = digests.sizeInBytes === 0;
      const isMismatch =
        !isEmpty &&
        ((expected?.sizeInBytes !== undefined && expected.sizeInBytes !== digests.sizeInBytes) ||
          (expected?.sha1 && !expected.sha1.equals(digests.sha1)) ||
          (expected?.sha256 && !expected.sha256.equals(digests.sha256)));
      if (isEmpty || isMismatch) {
        const after = await this.storageRepository.stat(input.path);
        if (fileChanged(after)) {
          return { status: 'transient', reason: 'file_changed' };
        }
        return { status: 'corrupt', reason: isEmpty ? 'empty_file' : 'expected_mismatch' };
      }
      const failure = input.deep ? await this.decode(input, signal, touch) : undefined;
      const after = await this.storageRepository.stat(input.path);
      if (fileChanged(after)) {
        return { status: 'transient', reason: 'file_changed' };
      }
      return failure ?? { status: 'healthy', reason: 'verified', ...digests, identity };
    } catch (error) {
      if (signal.aborted) {
        return { status: 'timeout', reason: 'validation_timeout' };
      }
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return { status: 'missing', reason: 'file_missing' };
      }
      if (code === 'EACCES' || code === 'EPERM') {
        return { status: 'unreadable', reason: 'access_denied' };
      }
      return { status: 'transient', reason: 'io_failed' };
    }
  }

  /**
   * FL-1353: a video is checked by opening its container and reading every packet of its picture track,
   * never by decoding it. Decoding a 50 GB file outlasts any budget, and a decoder's complaints about
   * frames that still play are not damage: the checksum already proves the bytes are the ones stored.
   * ponytail: no sample decode. Add one if a codec-level note is ever wanted; it must never be a verdict.
   */
  private async checkVideo(
    input: MediaIntegrityInput,
    signal: AbortSignal,
    touch: () => void,
  ): Promise<Exclude<MediaIntegrityResult, { status: 'healthy' }> | undefined> {
    try {
      const { videoStreams } = await this.mediaRepository.probe(input.path, { countFrames: false, signal });
      touch();
      const stream = videoStreams[0];
      if (!stream) {
        return { status: 'unsupported', reason: 'decode_unsupported' };
      }
      const tick = stream.timeBaseRational
        ? stream.timeBaseRational.num / stream.timeBaseRational.den
        : stream.timeBase
          ? 1 / stream.timeBase
          : undefined;
      const readable = async () => {
        const packets = await this.mediaRepository.probePackets(input.path, stream.index, {
          signal,
          onProgress: touch,
        });
        return packets?.presentation && tick
          ? (packets.presentation.endPts - packets.presentation.startPts) * tick
          : undefined;
      };
      // Only what could be measured counts: packets without timing say nothing about the length.
      const short = (seconds?: number) =>
        seconds !== undefined && !!stream.duration && seconds < stream.duration * 0.9 - 2;
      const seconds = await readable();
      if (short(seconds)) {
        // A read that failed partway also ends early. The file is only cut short when a second read stops
        // at the same place; anything else is a drive that could not be read, which is no verdict.
        const again = await readable();
        if (!short(again)) {
          return undefined;
        }
        if (again !== seconds) {
          return { status: 'transient', reason: 'decode_unverified' };
        }
        return {
          status: 'corrupt',
          reason: 'decode_failed',
          message: `truncated: ${Math.floor(seconds!)} of ${Math.floor(stream.duration!)} seconds can be read`,
        };
      }
      return undefined;
    } catch (error) {
      if (signal.aborted) {
        return { status: 'timeout', reason: 'validation_timeout' };
      }
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
      if (code === 'ENOENT') {
        return { status: 'transient', reason: 'decoder_unavailable' };
      }
      if (code === 'EACCES' || code === 'EPERM') {
        return { status: 'unreadable', reason: 'access_denied' };
      }
      // The path is the person's own words ("corrupt backups/…"); it must never decide the verdict.
      const text = (error instanceof Error ? error.message : '').replaceAll(input.path, '');
      if (/deadline exceeded|stopped making progress|was cancelled/i.test(text)) {
        return { status: 'timeout', reason: 'decode_timeout' };
      }
      if (/exited with code null/i.test(text)) {
        // killed from outside (out of memory, the host shutting down): nothing about the file
        noteIfServerStrain(error);
        return { status: 'transient', reason: 'decoder_resource_limit' };
      }
      if (mimeTypes.isCinemaRaw(input.originalFileName) && isUndecodableError(error)) {
        // FL-1357: cinema RAW has no open decoder. What ffmpeg makes of one says nothing about the file.
        return { status: 'unsupported', reason: 'decode_unsupported' };
      }
      const message = text
        .replace(/^ffprobe exited with code \d+:/i, '')
        .replace(/^[\s:]+/, '')
        .trim();
      const said = message ? { message } : {};
      // "End of file" and "partial file" are also what a failed read looks like, so they stay unverified.
      if (DAMAGED_CONTAINER.test(message)) {
        return { status: 'corrupt', reason: 'decode_failed', ...said };
      }
      return { status: 'transient', reason: 'decode_unverified', ...said };
    }
  }

  /**
   * What a RAW original is checked by: its sensor data as LibRaw reads it, or, for a camera or compression
   * LibRaw does not read, whatever the rest of the RAW ladder can show of it. The checksum has already shown the bytes are
   * the ones stored; a decoder that cannot read them is not a fault in the file.
   */
  private async rawCheckSource(path: string, signal: AbortSignal): Promise<Buffer> {
    try {
      return await renderRawWithLibRaw(path, signal, { halfSize: true });
    } catch (error) {
      // No decoder here reads this sensor. The rest of the RAW ladder (the second decoder, then the camera's
      // own picture) says whether the file still gives a picture. What it returns is held in memory and the
      // camera's picture cannot be larger than the file that holds it, so a file over the image worker's byte
      // limit is not asked. A file that has gone meanwhile is the outer check's to name.
      const size =
        error instanceof RawRenderError && error.reason === 'unsupported'
          ? await this.storageRepository
              .stat(path)
              .then((file) => file.size)
              .catch(() => null)
          : null;
      const picture =
        size !== null && size <= sharpConfiguration().maxBytes
          ? await this.mediaRepository.renderRaw(path, { signal, halfSize: true }).catch((error_: unknown) => {
              // a rung that could not run (the second decoder was busy) leaves the check undecided
              if (error_ instanceof RawRenderError && error_.reason !== 'unsupported') {
                throw error_;
              }
              return null;
            })
          : null;
      if (!picture) {
        throw error;
      }
      return picture.buffer;
    }
  }

  private async decode(
    input: MediaIntegrityInput,
    signal: AbortSignal,
    touch: () => void,
  ): Promise<Exclude<MediaIntegrityResult, { status: 'healthy' }> | undefined> {
    if (mimeTypes.isFont(input.originalFileName)) {
      // FL-1359: a font is whole when its bytes are the ones stored and it is still the type its name says.
      // Nothing is drawn here: what a text renderer makes of a font is never a verdict on the file.
      const head = await this.storageRepository.readFile(input.path, { buffer: Buffer.alloc(8), length: 8 });
      return hasFontSignature(head, input.originalFileName)
        ? undefined
        : { status: 'unsupported', reason: 'media_type_unsupported' };
    }
    if (input.type === AssetType.Video) {
      return this.checkVideo(input, signal, touch);
    }
    if (input.type === AssetType.Image && mimeTypes.isDesign(input.originalFileName)) {
      // FL-1358: a design file is proved by its checksum and by starting the way its format does. Whether a
      // renderer can draw it says nothing about the file, so it is never decoded here and never called damaged.
      return (await designFileHasSignature(input.path, input.originalFileName))
        ? undefined
        : { status: 'unsupported', reason: 'media_type_unsupported' };
    }
    const isRaw = mimeTypes.isRaw(input.originalFileName);
    try {
      if (input.type === AssetType.Image) {
        // FL-1355: a half-size sensor render reads every byte of the sensor data at a quarter of the cost.
        const source = isRaw ? await this.rawCheckSource(input.path, signal) : input.path;
        if (signal.aborted) {
          return { status: 'timeout', reason: 'validation_timeout' };
        }
        // The strict reading only: what it complains about decides between "healthy" and "cut short" below.
        await this.mediaRepository.decodeImage(source, {
          colorspace: Colorspace.Srgb,
          processInvalidImages: false,
          ladder: 'strict',
        });
      } else {
        return { status: 'unsupported', reason: 'media_type_unsupported' };
      }
    } catch (error) {
      if (signal.aborted) {
        return { status: 'timeout', reason: 'validation_timeout' };
      }
      if (error instanceof RawRenderError) {
        switch (error.reason) {
          case 'cancelled': {
            return { status: 'timeout', reason: 'validation_timeout' };
          }
          case 'timeout': {
            return { status: 'timeout', reason: 'decode_timeout' };
          }
          case 'dependency_missing': {
            return { status: 'transient', reason: 'decoder_unavailable' };
          }
          case 'resource_limit': {
            return { status: 'transient', reason: 'decoder_resource_limit' };
          }
          case 'damaged': {
            // A decoder report alone cannot confirm damage or make a RAW eligible for trash.
            return { status: 'transient', reason: 'raw_decode_damaged' };
          }
          case 'io': {
            return error.code === 'EACCES' || error.code === 'EPERM'
              ? { status: 'unreadable', reason: 'access_denied' }
              : { status: 'transient', reason: 'io_failed' };
          }
          case 'unsupported': {
            return { status: 'unsupported', reason: 'raw_decode_unsupported' };
          }
          case 'decode_failed': {
            return { status: 'transient', reason: 'decode_unverified' };
          }
        }
      }
      const details = error && typeof error === 'object' ? error : {};
      if (('killed' in details && details.killed) || ('code' in details && details.code === 'ETIMEDOUT')) {
        return { status: 'timeout', reason: 'decode_timeout' };
      }
      if ('code' in details && (details.code === 'EACCES' || details.code === 'EPERM')) {
        return { status: 'unreadable', reason: 'access_denied' };
      }
      if ('code' in details && details.code === 'ENOENT') {
        return { status: 'transient', reason: 'decoder_unavailable' };
      }
      // the path is never part of the verdict: a folder may be called "corrupt"
      const message = error instanceof Error ? error.message.replaceAll(input.path, '') : '';
      if (isDecoderLimit(error)) {
        noteIfServerStrain(error);
        return { status: 'transient', reason: 'decoder_resource_limit' };
      }
      if (isRaw) {
        return { status: 'unsupported', reason: 'raw_decode_unsupported' };
      }
      const said = message ? { message } : {};
      // FL-1353 (owner 2026-11-10): a picture that opens when read leniently is not damaged because a strict
      // decoder complains about it. The one exception is a JPEG cut short with rows really missing.
      // FL-1356: the rest of the still ladder counts too (another decoder reading the picture itself), but
      // not the small preview stored inside the file, which says nothing about the picture.
      const lenient = { colorspace: Colorspace.Srgb, processInvalidImages: true, ladder: 'pixels' as const };
      let rung: StillRung | undefined;
      let opens = true;
      try {
        rung = (await this.mediaRepository.decodeImage(input.path, lenient)).rung;
      } catch (lenientError) {
        // the second read could not finish: that says nothing about the file
        if (signal.aborted) {
          return { status: 'timeout', reason: 'validation_timeout' };
        }
        if (isDecoderLimit(lenientError)) {
          noteIfServerStrain(lenientError);
          return { status: 'transient', reason: 'decoder_resource_limit' };
        }
        opens = false;
      }
      if (opens) {
        // Rows can only be counted in what libvips itself read: another decoder's copy is whole or absent.
        const cutShort =
          rung === 'lenient' &&
          isJpegFileName(input.originalFileName) &&
          /premature end|truncated|incomplete|unexpected end/i.test(message) &&
          (await this.mediaRepository.pictureSaved(input.path)) < 100;
        return cutShort ? { status: 'corrupt', reason: 'decode_failed', ...said } : undefined;
      }
      if (/unsupported|decoder.*not found|unknown decoder/i.test(message)) {
        // "Unsupported" on a file that holds a JPEG start marker is a damaged JPEG, not an unknown format.
        if (/unsupported/i.test(message) && isJpegFileName(input.originalFileName)) {
          const marked = await hasJpegMarker(input.path);
          if (marked === undefined) {
            // FL-1337: a read that failed says nothing, and an unsupported file is left as it is: so it is busy
            return { status: 'transient', reason: 'io_failed' };
          }
          if (marked) {
            return { status: 'corrupt', reason: 'decode_failed', ...said };
          }
        }
        return { status: 'unsupported', reason: 'decode_unsupported', ...said };
      }
      if (classifyImageDecodeFailure(message, { isRaw: false }) === MediaHealthStatus.CorruptConfirmed) {
        return { status: 'corrupt', reason: 'decode_failed', ...said };
      }
      return { status: 'transient', reason: 'decode_unverified', ...said };
    }
  }
}
