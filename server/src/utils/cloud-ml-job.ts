import z from 'zod';
import type { VideoStreamInfo } from 'src/types.js';
import type { TranscriptionClip } from 'src/utils/studio-transcription.js';
import { MediaOperationKind, MediaOperationStatus, MlWorkload } from 'src/enum.js';
import { CloudMlJobCreate, CloudMlJobCreateOutcomeSchema, CloudMlJobCreateSchema } from 'src/utils/cloud-create.js';
import {
  CLOUD_JOB_STATUSES,
  CLOUD_VIDEO_MAX_FPS,
  CLOUD_VIDEO_MAX_SECONDS,
  CLOUD_VIDEO_MIN_SIDE,
  CloudEstimate,
  CloudJobRouting,
  CloudJobView,
  CloudOutputDownload,
  CloudUpgradeEstimate,
  isFinalCloudJobStatus,
  jobRoutingSchema,
} from 'src/utils/frameleaf-cloud.js';

/**
 * Frameleaf Cloud restoration, upscaling and Smooth motion jobs (FL-162, `CLD-202`).
 *
 * A job is a `media_operation` of kind `cloud_ml_job`. Its snapshot freezes what the owner confirmed:
 * the prepared, metadata-free inputs and their digests, the model and its revision, the request, the
 * estimate shown and the consent given. Its result records where the cloud job is, so a restart, a
 * lost claim or the automatic retry carries on from the cloud job it already started (never a second
 * one). The constants are documented for administrators in docs/administration/frameleaf-cloud.md
 * ("Restoration and Smooth motion on Frameleaf Cloud"); change both together.
 */

/** How often the worker looks for cloud jobs with a step due. */
export const CLOUD_ML_JOB_TICK_MS = 5000;
/** A step's claim lease; a long upload or download renews it while it runs. */
export const CLOUD_ML_JOB_LEASE_MS = 5 * 60_000;
/** Steps one tick takes at most, so a burst of polls never holds the worker for long. */
export const CLOUD_ML_JOB_STEPS_PER_TICK = 10;
/** How long to wait before reading a job again when the cloud named no `Retry-After`. */
export const CLOUD_ML_JOB_POLL_MS = 5000;
/** The longest wait between two reads of a running job, whatever `Retry-After` said. */
export const CLOUD_ML_JOB_MAX_POLL_MS = 60_000;
/** A job that has settled but whose cost is not reported yet is read this often, at most this many times. */
export const CLOUD_ML_JOB_COST_POLL_MS = 15_000;
export const CLOUD_ML_JOB_COST_READS = 8;
/**
 * A sealed estimate expires after 15 minutes (the cloud's rule). When the queue held a job past it,
 * the worker estimates again and sends the job only while the new high end stays within 10 % of the
 * one the owner confirmed; anything above that stops the job and nothing is sent.
 */
export const CLOUD_ML_JOB_PRICE_TOLERANCE = 1.1;
/** Sealed estimates one job may ask for before it gives up (a model or price that keeps moving). */
export const CLOUD_ML_JOB_MAX_ESTIMATES = 3;
/** Frameleaf Cloud fans a long video out to at most this many serverless workers (FC-39). */
export const CLOUD_ML_JOB_MAX_WORKERS = 5;
/** Unconfirmed estimates kept at once per person; an older one is estimated again. */
export const CLOUD_ML_JOB_ESTIMATES_KEPT = 10;
/**
 * Transient failures in a row a job with a cloud job may meet while it uploads or collects its result
 * before it fails: each one waits (doubling, up to `CLOUD_ML_JOB_MAX_POLL_MS`) and tries again without
 * spending the job's automatic retry. A running job's reads are never counted: it is read until it ends.
 */
export const CLOUD_ML_JOB_MAX_TRANSIENT_FAILURES = 8;
/** Reads of a running job refused as unauthorized in a row (at least a minute apart: a day) before it fails. */
export const CLOUD_ML_JOB_MAX_UNAUTHORIZED_READS = 24 * 60;
/** How long a person waits before asking for another full-video estimate while one is being prepared. */
export const CLOUD_ML_JOB_PREPARING_RETRY_SECONDS = 5;
/**
 * FC-47 (owner decision 2026-09-27): a video restoration or Smooth motion job stopped at its model's
 * 6-hour runtime cap (`runtime-cap`). It is charged for the GPU time it used up to the cap, delivers
 * nothing, and is never retried automatically: the clip has to be split.
 */
export const CLOUD_ML_JOB_RUNTIME_CAP_MESSAGE =
  'This video reached Frameleaf Cloud’s 6-hour processing limit and was stopped. You are charged for the processing it used up to the limit. Split the clip into shorter parts and run each one.';

/** A Smooth motion or restoration preview is a clip of this many seconds. */
export const CLOUD_ML_JOB_PREVIEW_SECONDS = 5;

/** What the job makes: a restoration (upscaling for photos) or Smooth motion frame interpolation. */
export const CLOUD_ML_JOB_PURPOSES = ['restoration', 'smooth-motion'] as const;
export type CloudMlJobPurpose = (typeof CLOUD_ML_JOB_PURPOSES)[number];

/** Preview-first: a short clip or a crop first, then the full render the owner accepts. */
export const CLOUD_ML_JOB_STAGES = ['preview', 'full'] as const;
export type CloudMlJobStage = (typeof CLOUD_ML_JOB_STAGES)[number];

/** The Smooth motion frame-rate factors the estimate request accepts. Frameleaf Cloud runs the first two. */
export const SMOOTH_MOTION_FACTORS = [2, 4, 8] as const;
export type SmoothMotionFactor = (typeof SMOOTH_MOTION_FACTORS)[number];

/** FC-48: the factors Frameleaf Cloud's interpolation request allows (the FC-34 factor 8 is gone). */
export const CLOUD_SMOOTH_MOTION_FACTORS = [2, 4] as const;
/** FC-47: the largest `targetScale` Frameleaf Cloud's video restoration takes. */
export const CLOUD_VIDEO_RESTORATION_MAX_SCALE = 2;

/** The clip a restoration or Smooth motion request describes (`RestorationSource`, `InterpolationSource`). */
export type CloudVideoClip = { inputId: string; durationSec: number; fps: number; width: number; height: number };

/**
 * The uploaded clip as Frameleaf Cloud's worker will measure it, from a probe that counted its packets.
 * The worker refuses a clip (`input-unsupported`) unless its own pixel size is the declared one, its
 * average frame rate is within 0.01 of the declared one, and its frame count is the declared length
 * times the rate, rounded half up, or one more. So the length is the frame count over the rate, not the
 * container's duration, and the width is the stream's own, not the display width. Null when the probe
 * has no frame count or rate.
 */
export const cloudVideoClip = (
  inputId: string,
  stream:
    | Pick<VideoStreamInfo, 'width' | 'codedWidth' | 'height' | 'frameCount' | 'frameRate' | 'frameRateRational'>
    | undefined,
  /** The Smooth motion factor asked for, when the clip is for Smooth motion (see `cloudDeclaredFps`). */
  factor: number | null = null,
): CloudVideoClip | null => {
  if (!stream) {
    return null;
  }
  const rational = stream.frameRateRational;
  const measured = rational && rational.num > 0 && rational.den > 0 ? rational.num / rational.den : stream.frameRate;
  const fps = measured && measured > 0 ? cloudDeclaredFps(measured, factor) : measured;
  const frames = stream.frameCount;
  const width = stream.codedWidth ?? stream.width;
  if (!fps || !(fps > 0) || !Number.isSafeInteger(frames) || frames < 1 || !(width > 0) || !(stream.height > 0)) {
    return null;
  }
  return { inputId, durationSec: frames / fps, fps, width, height: stream.height };
};

/**
 * Why Frameleaf Cloud would refuse these settings, in words for the person, or null. Said here, before
 * anything is prepared or estimated, since the cloud's own answer is a bare 422. `limits` is the chosen
 * model's catalogue `limits` (`maxScale` for restoration, `maxFactor` for Smooth motion): a model that
 * serves less than the contract allows says so there. A missing limit is the contract's own (2 and 4).
 */
export const cloudVideoSettingsRefusal = (
  workload: 'restoration' | 'interpolation',
  settings: { upscale: number; factor: number | null },
  limits: Record<string, number> = {},
): string | null => {
  if (workload === 'restoration') {
    const most = Math.min(limits.maxScale ?? CLOUD_VIDEO_RESTORATION_MAX_SCALE, CLOUD_VIDEO_RESTORATION_MAX_SCALE);
    return settings.upscale > most ? `Frameleaf Cloud restores video at up to ${most}×. Choose ${most}×.` : null;
  }
  const most = limits.maxFactor ?? Math.max(...CLOUD_SMOOTH_MOTION_FACTORS);
  const served = CLOUD_SMOOTH_MOTION_FACTORS.filter((factor) => factor <= most);
  return (served as readonly number[]).includes(settings.factor ?? 2)
    ? null
    : `Frameleaf Cloud smooths motion ${served.join('× or ')}×. Choose ${served.length > 1 ? 'one of those' : 'that'}.`;
};

/**
 * The factor Frameleaf Cloud gives a clip (its `interpolationFactor`, with no `targetFps`): the one asked
 * for, halved while the output would pass 120 frames a second. Null when even 2× passes it.
 */
export const cloudSmoothMotionFactor = (fps: number, factor: number): 2 | 4 | null => {
  for (const candidate of factor === 4 ? ([4, 2] as const) : ([2] as const)) {
    if (fps * candidate <= CLOUD_VIDEO_MAX_FPS + 1e-9) {
      return candidate;
    }
  }
  return null;
};

/** The longest stretch, in seconds, a stream copied for Frameleaf Cloud may go without a keyframe. */
export const CLOUD_VIDEO_MAX_KEY_GAP_SECONDS = 10;

/** What a stream's packets say about copying it (`packetSummary`). */
export type PacketFacts = {
  packets: number;
  /** Packets the edit list hides (ffprobe's discard flag). */
  hidden: number;
  /** Shown frames off an even grid (`isUnevenCadence`), or a shown packet with no time. */
  uneven: boolean;
  /** B-frames whose packets all carry their decode time as presentation time (an AVI remuxed by copy). */
  unordered?: boolean;
  /** The longest stretch of shown frames, in seconds, without a keyframe; Infinity with none. */
  keyGap?: number;
};

/**
 * Reads `ffprobe -show_entries stream=has_b_frames:packet=pts_time,dts_time,flags -of csv=p=1` line by
 * line and answers what the packets say about copying the stream. Only the shown packets' times are kept.
 */
export const packetSummary = () => {
  let packets = 0;
  let hidden = 0;
  let unknown = false;
  let reordered = false;
  let bFrames = 0;
  // ponytail: every shown packet's time is kept (8 bytes each: 20 MB for 6 hours at 120 fps), since the
  // grid is fitted to the first and last shown frame in presentation order
  const shown: number[] = [];
  const keys: number[] = [];
  return {
    add(line: string) {
      const [section, ...fields] = line.split(',');
      if (section === 'stream') {
        bFrames = Number(fields[0]) || 0;
        return;
      }
      if (section !== 'packet') {
        return;
      }
      packets++;
      const [pts = '', dts = '', flags = ''] = fields;
      // flags are `K`, `D` and `C` in fixed places: `_D_` is a packet the edit list drops
      if (flags.includes('D')) {
        hidden++;
        return;
      }
      const time = Number(pts);
      if (!pts || !Number.isFinite(time)) {
        unknown = true;
        return;
      }
      reordered ||= pts !== dts;
      shown.push(time);
      if (flags.includes('K')) {
        keys.push(time);
      }
    },
    done(): Required<PacketFacts> {
      const sortedKeys = keys.toSorted((a, b) => a - b);
      // a loop, not a spread: six hours at 120 frames a second is 2.6 million times, past the argument limit
      let first = Infinity;
      let last = -Infinity;
      for (const time of shown) {
        first = Math.min(first, time);
        last = Math.max(last, time);
      }
      let keyGap = sortedKeys.length === 0 ? Infinity : Math.max(sortedKeys[0] - first, last - sortedKeys.at(-1)!);
      for (let index = 1; index < sortedKeys.length; index++) {
        keyGap = Math.max(keyGap, sortedKeys[index] - sortedKeys[index - 1]);
      }
      return {
        packets,
        hidden,
        uneven: unknown || isUnevenCadence(shown),
        unordered: bFrames > 0 && shown.length > 1 && !reordered,
        keyGap: shown.length === 0 ? Infinity : keyGap,
      };
    },
  };
};

/**
 * Whether a stream can be uploaded as it is, packet for packet. Frameleaf Cloud's worker checks the
 * stream's own size, its shown frames and their grid, then seeks to keyframes and decodes, and refuses or
 * misreads (after the job is leased and charged) a stream with a rotation, packets an edit list hides,
 * frames off an even grid, presentation times that are only decode times, keyframes far apart, or an odd
 * side. Such a stream is re-encoded instead: upright, even-sided, one rate, a keyframe every 2 seconds.
 */
export const isPlainVideoStream = (
  stream: Pick<VideoStreamInfo, 'rotation' | 'width' | 'codedWidth' | 'height'> | undefined,
  packets: PacketFacts,
): boolean =>
  !!stream &&
  !((Number(stream.rotation) || 0) % 360) &&
  (stream.codedWidth ?? stream.width) % 2 === 0 &&
  stream.height % 2 === 0 &&
  packets.packets > 0 &&
  packets.hidden === 0 &&
  !packets.uneven &&
  !packets.unordered &&
  // a microsecond of slack: 10 s measures 10 in MP4 and 10.000000000000002 in a transport stream
  (packets.keyGap ?? 0) <= CLOUD_VIDEO_MAX_KEY_GAP_SECONDS + 1e-6;

/** How far the cloud's worker lets a clip's real frame rate be from the declared one. */
export const CLOUD_VIDEO_FPS_TOLERANCE = 0.01;

/**
 * The frame rate to declare for a clip measured at `fps`. A rate a hair over a limit (30.0003 for 4×
 * Smooth motion, 60.0001 for 2×, 120.004 for anything) is the limit itself: the cloud's worker accepts a
 * declared rate within 0.01 of the real one, and the estimate would otherwise refuse a 30 fps video for
 * the way its container rounds its length.
 */
export const cloudDeclaredFps = (fps: number, factor: number | null = null): number => {
  for (const limit of [...(factor ? [CLOUD_VIDEO_MAX_FPS / factor] : []), CLOUD_VIDEO_MAX_FPS]) {
    if (fps > limit && fps - limit <= CLOUD_VIDEO_FPS_TOLERANCE) {
      return limit;
    }
  }
  return fps;
};

/**
 * Why Frameleaf Cloud would refuse this clip (its frame rate, size or length), or would run Smooth motion
 * at another factor than the one asked for, in words for the person, or null.
 */
export const cloudVideoClipRefusal = (
  workload: 'restoration' | 'interpolation',
  clip: CloudVideoClip,
  factor: number | null = null,
): string | null => {
  const max = workload === 'restoration' ? { width: 7680, height: 4320 } : { width: 3840, height: 2160 };
  if (clip.fps < 1 || clip.fps > CLOUD_VIDEO_MAX_FPS) {
    return `Frameleaf Cloud takes video from 1 to ${CLOUD_VIDEO_MAX_FPS} frames a second; this one has ${Math.round(clip.fps * 1000) / 1000}.`;
  }
  if (
    clip.width < CLOUD_VIDEO_MIN_SIDE ||
    clip.height < CLOUD_VIDEO_MIN_SIDE ||
    clip.width > max.width ||
    clip.height > max.height
  ) {
    return `Frameleaf Cloud takes video from ${CLOUD_VIDEO_MIN_SIDE} pixels a side up to ${max.width}×${max.height} for this; this one is ${clip.width}×${clip.height}.`;
  }
  if (clip.durationSec > CLOUD_VIDEO_MAX_SECONDS) {
    return `Frameleaf Cloud takes video up to ${CLOUD_VIDEO_MAX_SECONDS / 3600} hours long. Split the clip into shorter parts.`;
  }
  return workload === 'interpolation' ? cloudSmoothMotionRefusal(clip.fps, factor ?? 2) : null;
};

/**
 * Why Frameleaf Cloud would not smooth motion at `factor` for a clip declared at `fps`, or null. The cloud
 * halves a factor that would pass 120 frames a second and refuses when even 2× does: the owner is never
 * shown, or charged for, a factor that was not made.
 */
export const cloudSmoothMotionRefusal = (fps: number, factor: number): string | null => {
  const given = cloudSmoothMotionFactor(fps, factor);
  const rate = Math.round(fps * 1000) / 1000;
  if (given === null) {
    return `This video has ${rate} frames a second. Frameleaf Cloud smooths motion up to ${CLOUD_VIDEO_MAX_FPS} frames a second, so there is nothing it can add.`;
  }
  return given === factor
    ? null
    : `This video has ${rate} frames a second, so ${factor}× would pass ${CLOUD_VIDEO_MAX_FPS} frames a second. Choose ${given}×.`;
};

/**
 * Whether a stream's shown frames are off an even grid, from their presentation times in any order.
 * Frameleaf Cloud's worker refuses a clip, after the job is leased and charged, unless every shown frame
 * is within one frame period of `t0 + i * step`, where `step = (tLast - t0) / (n - 1)`. This is the same
 * test with half a frame period, so a stream copied here always passes there; a coarse time base's
 * one-tick rounding passes, a rate that changes or drifts does not.
 */
export const isUnevenCadence = (times: readonly number[]): boolean => {
  if (times.length < 3) {
    return false;
  }
  const sorted = times.toSorted((a, b) => a - b);
  const step = (sorted.at(-1)! - sorted[0]) / (sorted.length - 1);
  if (!(step > 0)) {
    return true;
  }
  return sorted.some((time, index) => Math.abs(time - (sorted[0] + index * step)) > step / 2);
};

type PixelSize = { width: number; height: number };

/** The largest video FC-47 returns from any restoration model (`RESTORATION_MAX_OUTPUT_*`). */
const CLOUD_VIDEO_RESTORATION_MAX_OUTPUT: PixelSize = { width: 3840, height: 2160 };

/**
 * The size FC-47 makes of a clip: the source at `scale`, fitted inside `box` with its shape kept and its sides
 * rounded down to even. The same integer arithmetic as the cloud's `restorationOutputSize`, so both agree.
 */
const cloudRestorationFit = (source: PixelSize, scale: number, box: PixelSize): PixelSize => {
  const even = (value: number) => Math.max(CLOUD_VIDEO_MIN_SIDE, value - (value % 2));
  let width = Math.floor(source.width * scale);
  let height = Math.floor(source.height * scale);
  if (width > box.width || height > box.height) {
    const widthBound = source.width * box.height > source.height * box.width;
    width = widthBound ? box.width : Math.floor((source.width * box.height) / source.height);
    height = widthBound ? Math.floor((source.height * box.width) / source.width) : box.height;
  }
  return { width: even(width), height: even(height) };
};

/**
 * FL-2419: the version a restoration makes of a whole video. `max` is the chosen model's catalogue output
 * limit, compared by pixel count so either orientation fits. A version over it is made at most that many
 * pixels, which the request has to ask for: `outputMax` is set exactly then.
 */
export const cloudRestorationSize = (
  source: PixelSize,
  upscale: number,
  max: PixelSize | null,
): PixelSize & { outputMax?: PixelSize } => {
  const size = cloudRestorationFit(source, upscale, CLOUD_VIDEO_RESTORATION_MAX_OUTPUT);
  if (!max || size.width * size.height <= max.width * max.height) {
    return size;
  }
  const scale = Math.sqrt((max.width * max.height) / (source.width * source.height));
  const outputMax = { width: Math.floor(source.width * scale), height: Math.floor(source.height * scale) };
  return { ...cloudRestorationFit(source, upscale, outputMax), outputMax };
};

/** The output limit a restoration model publishes in the catalogue, or null when it names none. */
export const cloudRestorationLimit = (limits: Record<string, number> | undefined): PixelSize | null =>
  limits?.maxOutputWidth && limits.maxOutputHeight
    ? { width: limits.maxOutputWidth, height: limits.maxOutputHeight }
    : null;

/** The `request` of a restoration or Smooth motion estimate and job (FC-47, FC-48). */
export const cloudVideoRequest = (
  workload: 'restoration' | 'interpolation',
  clip: CloudVideoClip,
  settings: { creative: boolean; upscale: number; factor: number | null; outputMax?: PixelSize },
): Record<string, unknown> =>
  workload === 'interpolation'
    ? { factor: settings.factor ?? 2, items: [clip] }
    : {
        mode: settings.creative ? 'creative' : 'faithful',
        targetScale: settings.upscale,
        ...(settings.outputMax && { outputMax: settings.outputMax }),
        items: [clip],
      };

/** The cloud workloads a job of this kind is sent as. */
export type CloudMlJobWorkload =
  'restoration' | 'upscale' | 'interpolation' | 'transcription' | 'generative-edit' | 'animate' | 'restyle';

/**
 * The stages Activity shows (prototype `activity-feed.mjs`): Queued → Starting (cold start) → Running
 * → Done, Failed or Cancelled, or Paused while held before it reached the cloud's workers.
 */
export const CLOUD_ML_JOB_ACTIVITY_STAGES = [
  'queued',
  'starting',
  'running',
  'paused',
  'done',
  'failed',
  'cancelled',
] as const;
export type CloudMlJobActivityStage = (typeof CLOUD_ML_JOB_ACTIVITY_STAGES)[number];

/** Where the worker is with a job; each phase resumes from what the result recorded. */
export enum CloudMlJobPhase {
  /** Confirmed; nothing sent yet. The next step estimates again when needed and submits. */
  Queued = 'queued',
  /** `POST /v2/jobs` admitted it; inputs are being uploaded. */
  Uploading = 'uploading',
  /** Every input is uploaded and the job was started; it is polled until it ends. */
  Started = 'started',
  /** The job ended; its outputs are downloaded, checked and published, then acknowledged and settled. */
  Ending = 'ending',
  /** Nothing is left to do with the cloud job. */
  Finished = 'finished',
}

const usd = z.number().min(0);
const sha256Hex = z.string().regex(/^[\da-f]{64}$/);

export const CloudMlJobInputSchema = z.object({
  inputId: z.string().regex(/^[\w-]{1,64}$/),
  contentType: z.string().regex(/^[a-z]+\/[\d+.a-z-]{1,100}$/),
  bytes: z.number().int().min(1),
  sha256: sha256Hex,
  /** The prepared, metadata-free copy that is uploaded; never the original. */
  path: z.string().min(1),
});
export type CloudMlJobInput = z.infer<typeof CloudMlJobInputSchema>;

/** The estimate the owner confirmed, as shown: GPU time × rate + start fee, p50–p90. */
export const CloudMlJobApprovalSchema = z.object({
  estimateId: z.string().min(1),
  p50Usd: usd,
  p90Usd: usd,
  holdUsd: usd,
  startupUsd: usd,
  minimumUsd: usd,
  startFeeUsd: usd,
  perSecondUsd: usd,
  plannedWorkers: z.int().min(1).max(CLOUD_ML_JOB_MAX_WORKERS),
  coldStartSeconds: z.number().min(0),
  runSeconds: z.number().min(0),
  basis: z.enum(['measured', 'modelled']),
  approvedMaximumUsd: usd.optional(),
});
export type CloudMlJobApproval = z.infer<typeof CloudMlJobApprovalSchema>;

/**
 * FC-46 (owner decision 2026-09-27): what a photo upscale was quoted at. The 64 MP output cap stays, so
 * a photo the requested factor would take over it gets a smaller one (a 12 MP photo asked for 4× gets
 * 2×); `input` is the declared pixel size the sealed estimate binds.
 */
export const CloudMlJobUpscaleSchema = z.object({
  requestedScale: z.union([z.literal(2), z.literal(4)]),
  appliedScale: z.union([z.literal(2), z.literal(4)]),
  lowered: z.boolean(),
  input: z.object({ width: z.int().min(1), height: z.int().min(1) }),
});
export type CloudMlJobUpscale = z.infer<typeof CloudMlJobUpscaleSchema>;

/** FL-1304: what a Studio captions job transcribes, and how its cues map back onto the sequence. */
export const CloudMlJobStudioCaptionsSchema = z.object({
  projectId: z.string().min(1),
  revision: z.int().min(1),
  clipId: z.string().min(1),
  /** As asked: `auto` or a BCP 47 tag. */
  language: z.string().min(1),
  clip: z.custom<TranscriptionClip>(),
});
export type CloudMlJobStudioCaptions = z.infer<typeof CloudMlJobStudioCaptionsSchema>;

/**
 * FL-906: what a generative edit job makes. Its `restorationId` is the develop version the result becomes; the
 * prepared base picture and mask stay in the work folder (never sent), and `plan` says how the result goes back.
 */
export const CloudMlJobGenerativeSchema = z.object({
  editId: z.string().min(1),
  mode: z.string().min(1),
  basePath: z.string().min(1),
  maskPath: z.string().nullable(),
  plan: z.object({
    sent: z.object({ width: z.int().min(1), height: z.int().min(1) }),
    canvas: z.object({ width: z.int().min(1), height: z.int().min(1) }),
    box: z.object({ left: z.int().min(0), top: z.int().min(0) }),
    area: z.object({ width: z.int().min(1), height: z.int().min(1) }),
  }),
});
export type CloudMlJobGenerative = z.infer<typeof CloudMlJobGenerativeSchema>;

/**
 * FL-961: the Frameleaf Cloud models of the photo operations. They are not in `/v2/catalog`, so they are
 * named directly; Cloud answers 409 `model-mismatch` until each has an approved price and a pinned model.
 */
export const CLOUD_PHOTO_OPERATION_SKUS = { repair: 'ms_QFQGN68E', colourise: 'ms_AYG80R46' } as const;

/** FL-955: the most photos one Cloud batch prices and runs; each is estimated on its own. */
export const CLOUD_PHOTO_BATCH_MAX_ASSETS = 50;

/** The `upscale` request of a photo operation: its size declared, nothing that would change it. */
export const cloudPhotoOperationRequest = (
  operation: keyof typeof CLOUD_PHOTO_OPERATION_SKUS,
  size: { width: number; height: number },
  allowHandTinted = false,
) => ({
  operation,
  items: [{ inputId: 'v1', width: size.width, height: size.height }],
  output: { format: 'png' },
  // Frameleaf Cloud takes the owner's hand-tinted override on colourise only (FL-961)
  ...(operation === 'colourise' && allowHandTinted && { allowHandTinted: true }),
});

/** The immutable binding of a `cloud_ml_job` operation. Written once at confirmation. */
export const CloudMlJobSnapshotSchema = z.object({
  version: z.literal(1),
  // not in CLOUD_ML_JOB_PURPOSES: that enum reaches Activity, which the native apps decode strictly
  purpose: z.enum([...CLOUD_ML_JOB_PURPOSES, 'transcription', 'generative', 'create']),
  stage: z.enum(CLOUD_ML_JOB_STAGES),
  restorationId: z.string().min(1),
  /** Empty for a Studio clip whose source is not a library asset. */
  assetId: z.string(),
  ownerId: z.string().min(1),
  /** Empty for Studio captions: the extracted audio is what the estimate binds. */
  sourceChecksumHex: z.string(),
  sourceType: z.enum(['image', 'video', 'audio']),
  destinationId: z.string().min(1),
  workload: z.enum([
    'restoration',
    'upscale',
    'interpolation',
    'transcription',
    'generative-edit',
    'animate',
    'restyle',
  ]),
  appWorkload: z.enum(MlWorkload),
  model: z.object({ sku: z.string().min(1), rev: z.string().min(1), label: z.string().min(1) }),
  request: z.record(z.string(), z.unknown()),
  inputs: z.array(CloudMlJobInputSchema).min(1).max(1000),
  /** Where this job's work files live; removed once the job is finished. */
  workDir: z.string().min(1),
  /** The preview's before clip or crop, kept on this server for the comparison; never uploaded. */
  beforePath: z.string().nullable(),
  /** The size the result may have, after the 4K cap. */
  output: z.object({ width: z.int().min(1), height: z.int().min(1) }),
  durationSeconds: z.number().nullable(),
  approved: CloudMlJobApprovalSchema,
  /** The estimate this job was confirmed from, so a repeated confirmation finds the job it created. */
  estimateId: z.string().min(1).optional(),
  /** FC-46: a photo upscale's quoted factor (absent on older jobs and on video work). */
  upscale: CloudMlJobUpscaleSchema.optional(),
  /** FL-1304: set on a Studio captions job, whose `restorationId` is the Studio revision. */
  studio: CloudMlJobStudioCaptionsSchema.optional(),
  /** FL-955: a same-size repair or colourise; its result is `frameleaf.photo-operation/v1`. */
  photoOperation: z.enum(['repair', 'colourise']).optional(),
  /** FL-906: set on a generative edit, whose `restorationId` is the develop version it makes. */
  generative: CloudMlJobGenerativeSchema.optional(),
  /** FL-1080: set on an Animate or Restyle job, whose `restorationId` is the creation's own id (no row). */
  create: CloudMlJobCreateSchema.optional(),
  consent: z.object({
    version: z.string().min(1),
    textSha256: z.string().nullable(),
    acknowledgeDataLeaves: z.literal(true),
    acceptedBy: z.string().min(1),
    acceptedAt: z.string().min(1),
  }),
});
export type CloudMlJobSnapshot = z.infer<typeof CloudMlJobSnapshotSchema>;

export const parseCloudMlJobSnapshot = (value: unknown): CloudMlJobSnapshot => CloudMlJobSnapshotSchema.parse(value);

/** The snapshot as stored, or null when it cannot be read. */
export const safeCloudMlJobSnapshot = (value: unknown): CloudMlJobSnapshot | null => {
  const parsed = CloudMlJobSnapshotSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
};

const CloudMlJobCostSchema = z.object({
  outcome: z.enum(['charged', 'not_charged', 'refunded']),
  totalUsd: usd,
  heldUsd: usd,
  releasedUsd: usd,
  note: z.string(),
  settledAt: z.string(),
  lines: z.array(
    z.object({
      kind: z.string(),
      label: z.string(),
      sign: z.enum(['charge', 'credit']),
      quantity: z.number().nullable(),
      unit: z.string().nullable(),
      amountUsd: usd,
    }),
  ),
});
export type CloudMlJobCost = z.infer<typeof CloudMlJobCostSchema>;

const CloudMlJobRecordSchema = z.object({
  jobId: z.string().min(1),
  status: z.enum(CLOUD_JOB_STATUSES),
  holdUsd: usd,
  ceilingUsd: usd,
  meteredUsd: usd,
  meteredSeconds: z.number().min(0),
  workers: z.int().min(0),
  startFees: z.int().min(0),
  progress: z.object({ done: z.int(), total: z.int(), unit: z.string(), etaSeconds: z.int().nullable() }).nullable(),
  etag: z.string().nullable(),
  admittedAt: z.string(),
  startedAt: z.string().nullable(),
  routing: jobRoutingSchema.optional(),
  error: z.object({ code: z.string(), message: z.string(), retryable: z.boolean() }).nullable(),
});
export type CloudMlJobRecord = z.infer<typeof CloudMlJobRecordSchema>;

const CloudMlJobSubmissionSchema = z.object({
  /** Null until the first attempt: the key is the operation id, which exists only once the job does. */
  idempotencyKey: z.string().min(8).nullable(),
  estimate: z.string().min(1),
  expiresAt: z.string(),
  modelRev: z.string(),
  computeSku: z.string(),
  p50Usd: usd,
  p90Usd: usd,
  holdUsd: usd,
  startupUsd: usd,
  /** Written before `POST /v2/jobs`, so a replay after a crash sends the same key and body. */
  attemptedAt: z.string().nullable(),
});
export type CloudMlJobSubmission = z.infer<typeof CloudMlJobSubmissionSchema>;

/**
 * An estimate an owner was shown (FL-162), kept on this server under `estimateId` so confirming the
 * job names only that id: the model, inputs, prices and consent version are read back from here,
 * never from the browser. `operationId` is set once confirmed, so a repeated confirmation answers with
 * the same job. Its prepared inputs live in `workDir` until the job ends or the estimate is dropped.
 */
export type CloudMlJobEstimateRecord = {
  id: string;
  ownerId: string;
  createdBy: string;
  createdAt: string;
  /** The sealed estimate's own expiry: after it, the job is estimated again, never sent with this one. */
  expiresAt: string;
  purpose: CloudMlJobSnapshot['purpose'];
  stage: CloudMlJobStage;
  assetId: string;
  restorationId: string | null;
  sourceChecksumHex: string;
  sourceType: CloudMlJobSnapshot['sourceType'];
  destinationId: string;
  workload: CloudMlJobWorkload;
  appWorkload: MlWorkload;
  settings: { mode: string; upscale: number; keepGrain: boolean; factor: number | null; region: unknown };
  model: { sku: string; rev: string; label: string };
  computeSku: string;
  request: Record<string, unknown>;
  inputs: CloudMlJobInput[];
  workDir: string;
  beforePath: string | null;
  output: { width: number; height: number };
  durationSeconds: number | null;
  /** The sealed estimate, sent once with the job and never shown. */
  sealed: string;
  approved: CloudMlJobApproval;
  consent: { version: string; textSha256: string | null };
  operationId: string | null;
  /** FC-46: a photo upscale's quoted factor; absent on video work. */
  upscale?: CloudMlJobUpscale;
  /** FL-2419: the size of the finished version of a video restoration, whichever stage this is. */
  version?: { width: number; height: number; limited: boolean; source: { width: number; height: number } };
  /** FL-1304: set on an estimate of Studio captions. */
  studio?: CloudMlJobStudioCaptions;
  /** FL-955: a repair or colourise estimate. */
  photoOperation?: 'repair' | 'colourise';
  /** FL-955: the batch this estimate belongs to; such a full render needs no preview. */
  batchId?: string;
  /** FL-906: a generative edit; what it asked for is made into its version when it is confirmed. */
  generative?: CloudMlJobGenerative & { request: CloudMlJobGenerativeRequest };
  /** FL-1080: an Animate or Restyle estimate, at a fixed price per delivered result. */
  create?: CloudMlJobCreate;
};

/** FL-906: a generative edit as asked for, recorded with its version once the estimate is confirmed. */
export type CloudMlJobGenerativeRequest = {
  prompt: string;
  label: string;
  seed: number;
  params: Record<string, unknown>;
  masks: string[];
  referenceAssetId: string | null;
  /** The original's checksum, which the confirmation checks again. */
  sourceChecksumHex: string;
  /** The version's own source checksum (the original's plain SHA-256), as a local generative version records it. */
  revisionChecksumHex: string;
};

/** A kept, job-bound upgrade quote; attempted prices reserve spending until the job reports them. */
export type CloudMlJobUpgradeRecord = {
  id: string;
  operationId: string;
  createdBy: string;
  quote: CloudUpgradeEstimate;
  attemptedAt: string | null;
  /** Monotonic submission fence; a stale refusal cannot release a newer retry's reservation. */
  attemptRevision?: number;
};

/** What happened so far; the one mutable part of the job. */
export const CloudMlJobResultSchema = z.object({
  phase: z.enum(CloudMlJobPhase),
  estimates: z.int().min(0),
  submission: CloudMlJobSubmissionSchema.nullable(),
  job: CloudMlJobRecordSchema.nullable(),
  /** Per input: whether it is uploaded, and the multipart parts already sent. */
  uploads: z.record(
    z.string(),
    z.object({ done: z.boolean(), parts: z.array(z.object({ partNumber: z.int(), etag: z.string() })) }),
  ),
  /** The cloud was asked to cancel this job. */
  cancelSent: z.boolean(),
  /** The job's outputs were downloaded and their SHA-256 checked, by output id. */
  downloaded: z.array(z.string()),
  /** `DELETE /v2/jobs/{id}` was answered: the cloud purges what it holds for the job. */
  acknowledged: z.boolean(),
  /** What the job cost once settled (FC-43), recorded once; null until then. */
  cost: CloudMlJobCostSchema.nullable(),
  /** Reads of a settled job waiting for its cost. */
  costReads: z.int().min(0),
  /** Why the job waits or stopped, in the words it was given. */
  waiting: z.object({ code: z.string(), detail: z.string(), at: z.string() }).nullable(),
  /** Transient failures in a row since the cloud job exists; reset by every step that goes through. */
  transientFailures: z.int().min(0).default(0),
  /** Acknowledgements of a finished job that failed, so the cleanup pass tries the least-tried first. */
  ackAttempts: z.int().min(0).default(0),
  /** FL-1304: a Studio captions job's cues, in the shape `StudioTranscriptionResultSchema` reads. */
  transcript: z.record(z.string(), z.unknown()).nullable().default(null),
  /** A job cancelled before anything was sent had its version and files put right by the cleanup pass. */
  reconciled: z.boolean().default(false),
  /**
   * FC-46: the factor the cloud's upscale result document says this photo was really upscaled by
   * (`UpscaleItem.scale`), recorded once read; the version is written and checked at it.
   */
  upscaleScale: z
    .union([z.literal(2), z.literal(4)])
    .nullable()
    .default(null),
  /** FL-1080: what became of each photo of an Animate or Restyle job, once its result document was read. */
  create: CloudMlJobCreateOutcomeSchema.nullable().default(null),
});
export type CloudMlJobResult = z.infer<typeof CloudMlJobResultSchema>;

export const emptyCloudMlJobResult = (): CloudMlJobResult => ({
  phase: CloudMlJobPhase.Queued,
  estimates: 1,
  submission: null,
  job: null,
  uploads: {},
  cancelSent: false,
  downloaded: [],
  acknowledged: false,
  cost: null,
  costReads: 0,
  waiting: null,
  transientFailures: 0,
  ackAttempts: 0,
  reconciled: false,
  upscaleScale: null,
  transcript: null,
  create: null,
});

/** The result as stored, or a fresh one when there is none or it cannot be read. */
export const parseCloudMlJobResult = (value: unknown): CloudMlJobResult => {
  const parsed = CloudMlJobResultSchema.safeParse(value);
  return parsed.success ? parsed.data : emptyCloudMlJobResult();
};

/**
 * The idempotency key of a job's submission (FL-162: the operation id). A job the queue held past its
 * sealed estimate is estimated again and sent under a new key, `<operation id>-<n>`, so a replay of
 * the first key can never be answered with a different body.
 */
export const cloudMlJobIdempotencyKey = (operationId: string, estimates: number): string =>
  estimates <= 1 ? operationId : `${operationId}-${estimates}`;

/** The client reference a job carries in the usage report: `ml-<operation id>`. */
export const cloudMlJobClientRef = (operationId: string): string => `ml-${operationId}`;

/**
 * The workers a job was planned on, from the estimate: one start fee per worker (FC-39), so the
 * start-up cost divided by one start fee, never more than Frameleaf Cloud's five.
 */
export const plannedWorkers = (estimate: Pick<CloudEstimate, 'cost'>, startFeeUsd: number): number => {
  if (startFeeUsd <= 0) {
    return 1;
  }
  const workers = Math.round(estimate.cost.startup / startFeeUsd);
  return Math.min(CLOUD_ML_JOB_MAX_WORKERS, Math.max(1, workers));
};

/**
 * What one photo or one minute of video costs, as an estimate (never a fixed price): the p50 and p90
 * totals, start fees included, divided over the quantity.
 */
export const perUnitEstimate = (
  estimate: Pick<CloudEstimate, 'cost'>,
  quantity: { unit: 'photo' | 'minute'; value: number },
): { unit: 'photo' | 'minute'; p50Usd: number; p90Usd: number } => {
  const value = Math.max(quantity.unit === 'minute' ? 1 / 60 : 1, quantity.value);
  const round = (amount: number) => Math.round((amount / value) * 1_000_000) / 1_000_000;
  return { unit: quantity.unit, p50Usd: round(estimate.cost.p50), p90Usd: round(estimate.cost.p90) };
};

/** The stage Activity shows for a cloud job, from the operation's status and the cloud job's own. */
export const cloudMlJobActivityStage = (
  status: MediaOperationStatus,
  result: Pick<CloudMlJobResult, 'job'>,
): CloudMlJobActivityStage => {
  switch (status) {
    case MediaOperationStatus.Completed: {
      return 'done';
    }
    case MediaOperationStatus.Failed: {
      return 'failed';
    }
    case MediaOperationStatus.Cancelled: {
      return 'cancelled';
    }
    case MediaOperationStatus.Paused: {
      return 'paused';
    }
    default: {
      break;
    }
  }
  switch (result.job?.status) {
    case 'starting': {
      return 'starting';
    }
    case 'running':
    case 'completed':
    case 'cancelled_budget':
    case 'cancelled':
    case 'failed':
    case 'expired': {
      // an ended job is still being collected (downloaded, checked, acknowledged) here
      return 'running';
    }
    default: {
      return 'queued';
    }
  }
};

/**
 * What the job has cost so far: its settled total once known, else what the cloud metered (never
 * above the hold), else nothing yet (billing starts when a worker starts).
 */
export const cloudMlJobSoFarUsd = (result: Pick<CloudMlJobResult, 'job' | 'cost'>): number | null => {
  if (result.cost) {
    return result.cost.totalUsd;
  }
  if (!result.job || result.job.meteredUsd <= 0) {
    return null;
  }
  return Math.min(result.job.meteredUsd, result.job.holdUsd);
};

/**
 * Whether a job can pause (FL-162): any other kind as its kind allows, and a cloud job only before it
 * was started on Frameleaf Cloud. A started cloud job runs, and meters, there whether this server
 * watches it or not; it is cancelled to stop it.
 */
export const cloudMlJobCanPause = (operation: { kind: string; result: unknown }): boolean => {
  if (operation.kind !== MediaOperationKind.CloudMlJob) {
    return true;
  }
  // an upload in flight has an admitted cloud job holding the AI Wallet: it runs to its start
  return parseCloudMlJobResult(operation.result).phase === CloudMlJobPhase.Queued;
};

/** The first moment of `now`'s month, in UTC: a person's monthly limit counts from here. */
export const cloudMlJobMonthStart = (now: Date): Date => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

/**
 * What one person's confirmed jobs count against their monthly limit (FL-162 owner decision): a
 * settled job its settled charge; a job still running (or ended but not settled) the amount the AI
 * Wallet holds for it, or its explicitly approved routed maximum. Before a legacy job was sent,
 * reserve the most a reseal could hold (`CLOUD_ML_JOB_PRICE_TOLERANCE`); a job that ended before
 * anything was sent counts nothing.
 */
export const cloudMlJobSpentUsd = (
  rows: ReadonlyArray<
    | {
        status: string;
        remoteJobId: string | null;
        result: unknown;
        holdUsd: number | null;
        approvedMaximumUsd?: number | null;
        /** FL-1080: a Create job's confirmed total, reserved in full while it runs (nothing is held). */
        createTotalUsd?: number | null;
        settledUsd: number | null;
      }
    | { reservedUsd: number; settledUsd: number | null }
  >,
): number => {
  const ended = new Set<string>([
    MediaOperationStatus.Completed,
    MediaOperationStatus.Failed,
    MediaOperationStatus.Cancelled,
  ]);
  let total = 0;
  for (const row of rows) {
    if (row.settledUsd !== null) {
      total += row.settledUsd;
      continue;
    }
    if ('reservedUsd' in row) {
      total += row.reservedUsd;
      continue;
    }
    if (ended.has(row.status) && !row.remoteJobId) {
      continue;
    }
    const result = parseCloudMlJobResult(row.result);
    if (result.cost) {
      total += result.cost.totalUsd;
      continue;
    }
    const submitted = result.submission?.attemptedAt ? result.submission.holdUsd : null;
    const held = result.job ? Math.max(result.job.holdUsd, submitted ?? 0) : submitted;
    const maximum = row.approvedMaximumUsd ?? result.job?.routing?.approvedMaximumUsd;
    const reserved =
      maximum === undefined || maximum === null
        ? (held ?? (row.holdUsd ?? 0) * CLOUD_ML_JOB_PRICE_TOLERANCE)
        : Math.max(maximum, result.job?.routing?.approvedMaximumUsd ?? 0, held ?? 0);
    total += Math.max(reserved, row.createTotalUsd ?? 0);
  }
  return Math.round(total * 1_000_000) / 1_000_000;
};

/**
 * How long a job waits after its `failures`-th transient failure in a row: doubling from
 * `CLOUD_ML_JOB_POLL_MS` up to `CLOUD_ML_JOB_MAX_POLL_MS`, and never sooner than the cloud's
 * `Retry-After`.
 */
export const cloudMlJobBackoffMs = (failures: number, retryAfterSeconds: number | null = null): number => {
  const doubled = Math.min(CLOUD_ML_JOB_MAX_POLL_MS, CLOUD_ML_JOB_POLL_MS * 2 ** Math.max(0, failures - 1));
  // a Retry-After is honoured as asked, up to a quarter of an hour
  const asked = retryAfterSeconds === null ? 0 : Math.min(15 * 60, retryAfterSeconds) * 1000;
  return Math.max(doubled, asked);
};

/** A cloud job as Activity and `GET /cloud/ml/jobs/{id}` show it (FL-162); the DTO is `CloudMlJobActivityDto`. */
export type CloudMlJobActivity = {
  purpose: CloudMlJobPurpose;
  stage: CloudMlJobStage;
  activityStage: CloudMlJobActivityStage;
  model: string;
  modelSku: string;
  plannedWorkers: number;
  workers: number;
  cloudStatus: string | null;
  progressUnit: string | null;
  routing?: CloudJobRouting;
  cost: {
    estimatedP50Usd: number;
    estimatedP90Usd: number;
    holdUsd: number;
    soFarUsd: number | null;
    settledUsd: number | null;
    outcome: CloudMlJobCost['outcome'] | null;
    note: string | null;
  };
};

/**
 * The Activity view of a `cloud_ml_job` operation, or null for any other kind (or a snapshot that
 * cannot be read). Only the stage, model name and money are shown: never a file name, path or digest.
 */
export const cloudMlJobActivity = (operation: {
  kind: string;
  status: string;
  snapshot: unknown;
  result: unknown;
}): CloudMlJobActivity | null => {
  if (operation.kind !== MediaOperationKind.CloudMlJob) {
    return null;
  }
  const snapshot = CloudMlJobSnapshotSchema.safeParse(operation.snapshot);
  if (!snapshot.success) {
    return null;
  }
  const { purpose, stage, model, approved } = snapshot.data;
  const result = parseCloudMlJobResult(operation.result);
  return {
    // ponytail: Activity shows the job's own label; a new value here would break strict native decoders
    purpose: ['transcription', 'generative', 'create'].includes(purpose)
      ? 'restoration'
      : (purpose as CloudMlJobPurpose),
    stage,
    activityStage: cloudMlJobActivityStage(operation.status as MediaOperationStatus, result),
    model: model.label,
    modelSku: model.sku,
    plannedWorkers: approved.plannedWorkers,
    workers: result.job?.workers ?? 0,
    cloudStatus: result.job?.status ?? null,
    progressUnit: result.job?.progress?.unit ?? null,
    ...(result.job?.routing && { routing: result.job.routing }),
    cost: {
      estimatedP50Usd: approved.p50Usd,
      estimatedP90Usd: approved.p90Usd,
      holdUsd: result.job?.holdUsd ?? approved.holdUsd,
      soFarUsd: cloudMlJobSoFarUsd(result),
      settledUsd: result.cost?.totalUsd ?? null,
      outcome: result.cost?.outcome ?? null,
      note: result.cost?.note ?? null,
    },
  };
};

/** A job view's cost as the result records it. */
export const cloudMlJobCostOf = (view: Pick<CloudJobView, 'cost'>): CloudMlJobCost | null =>
  view.cost
    ? {
        outcome: view.cost.outcome,
        totalUsd: view.cost.totalUsd,
        heldUsd: view.cost.heldUsd,
        releasedUsd: view.cost.releasedUsd,
        note: view.cost.note,
        settledAt: view.cost.settledAt,
        lines: view.cost.lines.map((line) => ({
          kind: line.kind,
          label: line.label,
          sign: line.sign,
          quantity: line.quantity,
          unit: line.unit,
          amountUsd: line.amountUsd,
        })),
      }
    : null;

/** A job view as the result records it; the ETag is the one the read answered with. */
export const cloudMlJobRecordOf = (
  view: CloudJobView,
  previous: CloudMlJobRecord | null,
  etag: string | null,
): CloudMlJobRecord => ({
  jobId: view.jobId,
  status: view.status,
  holdUsd: view.charges.holdUsd,
  ceilingUsd: view.charges.ceilingUsd,
  meteredUsd: view.charges.meteredUsd,
  meteredSeconds: view.run.meteredSeconds,
  workers: view.run.workers,
  startFees: view.run.startFees,
  progress: view.progress,
  etag,
  admittedAt: previous?.admittedAt ?? view.createdAt,
  startedAt: view.run.startedAt,
  ...(view.routing
    ? { routing: view.routing }
    : previous?.routing
      ? { routing: { ...previous.routing, upgradeAvailable: false } }
      : {}),
  error: view.error ? { code: view.error.code, message: view.error.message, retryable: view.error.retryable } : null,
});

/** Whether a cloud job status is one the worker only waits on. */
export const isWaitingCloudJob = (status: CloudJobView['status']): boolean => !isFinalCloudJobStatus(status);

/**
 * The outputs of a job in the order they are joined: a chunked video has one output per input and
 * shard (`<inputId>-s<shard>`, FC-42), joined by shard; anything else keeps the order it was given.
 */
export const orderedOutputs = (outputs: readonly CloudOutputDownload[]): CloudOutputDownload[] => {
  const shard = (output: CloudOutputDownload) => {
    const match = /-s(\d+)$/.exec(output.outputId);
    return match ? Number(match[1]) : -1;
  };
  return outputs.toSorted((a, b) => shard(a) - shard(b));
};

/**
 * Whether a job's outputs make one whole result: a single output, or shards numbered 0 to n − 1 with
 * none missing. A job stopped at its hold part-way through a video delivers only the shards it
 * finished, so one that stopped must also have counted all its work done (and, for segments, as many
 * shards as it counted); a completed job's last progress report may lag, so it is not asked for.
 */
export const outputsComplete = (
  outputs: readonly CloudOutputDownload[],
  progress: { done: number; total: number; unit: string } | null,
  budgetStopped = false,
): boolean => {
  const shards = outputs.map((output) => /-s(\d+)$/.exec(output.outputId));
  if (shards.every((match) => match === null)) {
    return outputs.length === 1;
  }
  if (shards.includes(null)) {
    return false;
  }
  const numbers = shards.map((match) => Number(match![1])).toSorted((a, b) => a - b);
  if (numbers.some((value, index) => value !== index)) {
    return false;
  }
  if (!budgetStopped) {
    return true;
  }
  if (!progress || progress.total <= 0) {
    return false;
  }
  return progress.done >= progress.total && (progress.unit !== 'segments' || numbers.length === progress.total);
};

/**
 * The cloud workload a job is sent as: video restoration as `restoration`, a photo's restoration as
 * `upscale` (Frameleaf Cloud restores photos by upscaling them), Smooth motion as `interpolation`.
 */
export const cloudMlJobWorkload = (purpose: CloudMlJobPurpose, sourceType: 'image' | 'video'): CloudMlJobWorkload => {
  if (purpose === 'smooth-motion') {
    return 'interpolation';
  }
  return sourceType === 'video' ? 'restoration' : 'upscale';
};

/** The input types each workload takes (FC-42 `WORKLOAD_INPUT_TYPES`): previews, never originals or RAW. */
export const CLOUD_ML_JOB_INPUT_TYPES: Readonly<Record<CloudMlJobWorkload, readonly string[]>> = {
  restoration: ['video/mp4', 'video/webm', 'video/quicktime'],
  interpolation: ['video/mp4', 'video/webm', 'video/quicktime'],
  upscale: ['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/heic', 'image/heif'],
  transcription: ['audio/wav'],
  'generative-edit': ['image/jpeg', 'image/png', 'image/webp', 'text/plain'],
  animate: ['image/jpeg', 'text/plain'],
  restyle: ['image/jpeg'],
};
