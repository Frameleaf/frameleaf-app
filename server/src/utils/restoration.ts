import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import path from 'node:path';
import z from 'zod';
import type { RestorationPhotoOperation } from 'src/dtos/restoration-inference.dto.js';
import type { MachineLearningRepository, MlSelection } from 'src/repositories/machine-learning.repository.js';
import type { MlThroughputSample } from 'src/repositories/ml-destination.repository.js';
import {
  AssetRestorationMode,
  AssetRestorationModeSchema,
  AssetRestorationOperation,
  AssetRestorationRegion,
  AssetRestorationRegionSchema,
  AssetRestorationSourceType,
  AssetRestorationSourceTypeSchema,
  AssetRestorationStatus,
  AssetRestorationUpscaleSchema,
} from 'src/dtos/asset-restoration.dto.js';
import {
  MediaOperationDestination,
  MediaOperationKind,
  MlAdmissionRefusal,
  MlDestinationKind,
  MlDestinationKindSchema,
  MlWorkload,
  MlWorkloadSchema,
} from 'src/enum.js';
import {
  MlDestinationRefusedError,
  MlSelectionDeps,
  isCloudDestination,
  restorationRoleConflict,
  routedMlDestinationId,
  selectMlDestination,
} from 'src/utils/ml-destination.js';

/**
 * The rules of preview-first restoration (FL-115, FL-114). Apart from destination selection,
 * which admits through `selectMlDestination`, this is free of the database and the network.
 *
 * Five things live here:
 *
 * 1. Sizing. The preview crop in pixels, the 4K cap on the full output, and the byte figures the
 *    measured estimate is derived from.
 * 2. The state machine: which owner actions each status allows, and which statuses a stage of
 *    work may (re)start from — the latter is what makes an automatic retry safe.
 * 3. The immutable snapshot a durable job carries, and its parser, so a worker never trusts a
 *    row it cannot read back exactly.
 * 4. Destination selection (FL-114): the only way to obtain a `RestorationSelection`, which is
 *    what `MachineLearningRepository.restore` requires, including the per-request cloud check.
 * 5. The inference seam `MachineLearningRepository.restore` implements (FL-114).
 */

/** How many frames each source frame becomes with Smooth motion (FL-162). */
export const SMOOTH_MOTION_FACTORS = [2, 4, 8] as const;
export type SmoothMotionFactor = (typeof SMOOTH_MOTION_FACTORS)[number];

export const isSmoothMotionFactor = (value: unknown): value is SmoothMotionFactor =>
  (SMOOTH_MOTION_FACTORS as readonly unknown[]).includes(value);

/** 4K: the longest edge of a full result never exceeds this, whatever the upscale asked for. */
export const RESTORATION_OUTPUT_CAP = { long: 3840, short: 2160 } as const;

/** Longest edge of a still preview's input. Small enough to be quick, large enough to judge. */
export const RESTORATION_PREVIEW_EDGE = 1024;

/** Length of a video preview clip. Fixed so previews stay cheap and comparable. */
export const RESTORATION_PREVIEW_SECONDS = 5;

/**
 * Length of a Smooth motion preview (FL-162): a short clip interpolated and shown before the whole
 * video is confirmed. Matches the web's `INTERPOLATION_PREVIEW_SECONDS`.
 */
export const INTERPOLATION_PREVIEW_SECONDS = 5;

/** Full video renders are cut into chunks of this length; each chunk is a reusable checkpoint. */
export const RESTORATION_CHUNK_SECONDS = 20;

/** A preview nobody reviews is removed after this many days. */
export const RESTORATION_PREVIEW_UNREVIEWED_DAYS = 14;

/** After a decision the preview files stay this long for comparison, then go. */
export const RESTORATION_PREVIEW_AFTER_DECISION_DAYS = 7;

/**
 * A full render that failed or was cancelled keeps its chunk checkpoints this long so a retry can
 * resume, then they go (FL-115 result retention, answered with the story's own decision window).
 * A finished result is a separate version the owner keeps: it never expires on its own and only
 * Discard removes it.
 */
export const RESTORATION_ABANDONED_RESULT_DAYS = RESTORATION_PREVIEW_AFTER_DECISION_DAYS;

/** The full-render statuses whose leftovers expire. */
export const EXPIRING_RESULT_STATUSES: readonly AssetRestorationStatus[] = [
  AssetRestorationStatus.RestoreFailed,
  AssetRestorationStatus.RestoreCancelled,
];

/** Both restoration kinds the worker claims. */
export const RESTORATION_OPERATION_KINDS: readonly MediaOperationKind[] = [
  MediaOperationKind.RestorationPreview,
  MediaOperationKind.Restoration,
];

/** Stable failure codes Activity turns into a message. */
export const RestorationErrorCode = {
  /** Recorded by jobs that ran before the adapter shipped (FL-114); no longer raised. */
  AdapterMissing: 'restoration_adapter_missing',
  SnapshotInvalid: 'restoration_snapshot_invalid',
  RestorationMissing: 'restoration_missing',
  StageNotRunnable: 'restoration_stage_not_runnable',
  SourceMissing: 'restoration_source_missing',
  SourceChanged: 'restoration_source_changed',
  DestinationRefused: 'restoration_destination_refused',
  OutputInvalid: 'restoration_output_invalid',
  /** The destination's model is not the one the owner reviewed in the preview (FL-115). */
  ModelChanged: 'restoration_model_changed',
  LeaseLost: 'restoration_lease_lost',
  Failed: 'restoration_failed',
} as const;

export type RestorationStage = 'preview' | 'full';

export const workloadForMode = (mode: AssetRestorationMode): MlWorkload => {
  switch (mode) {
    case AssetRestorationMode.Creative: {
      return MlWorkload.RestorationCreative;
    }
    case AssetRestorationMode.SmoothMotion: {
      // FL-162: Smooth motion is frame interpolation, its own workload and its own cloud job
      return MlWorkload.Interpolation;
    }
    case AssetRestorationMode.Faithful: {
      return MlWorkload.RestorationFaithful;
    }
  }
};

/** What Activity shows for a mode under the job title. Customer words, not enum values. */
/**
 * FL-955: the photo operation a row was asked for. It lives in the row's provenance, which every stage
 * keeps, so no column is needed and an enhance row reads exactly as it always has.
 */
export const photoOperationOf = (provenance: unknown): RestorationPhotoOperation | undefined =>
  toPhotoOperation((provenance as { operation?: AssetRestorationOperation } | null | undefined)?.operation);

/** FL-955: repair or colourise as the worker names them; undefined for an enhance. */
export const toPhotoOperation = (
  operation: AssetRestorationOperation | null | undefined,
): RestorationPhotoOperation | undefined => {
  if (operation === AssetRestorationOperation.Repair) {
    return 'repair';
  }
  return operation === AssetRestorationOperation.Colourise ? 'colourise' : undefined;
};

/** FL-955: the batch a row was queued by, so confirming the same estimate twice queues nothing twice. */
export const restorationBatchIdOf = (provenance: unknown): string | undefined => {
  const batchId = (provenance as { batchId?: unknown } | null | undefined)?.batchId;
  return typeof batchId === 'string' ? batchId : undefined;
};

export const photoOperationLabel = (operation: RestorationPhotoOperation): string =>
  operation === 'repair' ? 'Repair' : 'Suggested colours';

export const restorationModeLabel = (mode: AssetRestorationMode): string => {
  switch (mode) {
    case AssetRestorationMode.Creative: {
      return 'Creative';
    }
    case AssetRestorationMode.SmoothMotion: {
      return 'Smooth motion';
    }
    case AssetRestorationMode.Faithful: {
      return 'Faithful';
    }
  }
};

export const stageOfKind = (kind: MediaOperationKind): RestorationStage | null => {
  switch (kind) {
    case MediaOperationKind.RestorationPreview: {
      return 'preview';
    }
    case MediaOperationKind.Restoration: {
      return 'full';
    }
    default: {
      return null;
    }
  }
};

/** The destination enums share their values on purpose; this keeps the mapping explicit anyway. */
export const mediaOperationDestinationOf = (kind: MlDestinationKind): MediaOperationDestination => {
  switch (kind) {
    case MlDestinationKind.Local: {
      return MediaOperationDestination.Local;
    }
    case MlDestinationKind.Lan: {
      return MediaOperationDestination.Lan;
    }
    case MlDestinationKind.FrameleafCloud: {
      return MediaOperationDestination.FrameleafCloud;
    }
  }
};

/* ------------------------------------------------------------------ */
/* Paths                                                               */
/* ------------------------------------------------------------------ */

/**
 * Output files sit beside the asset's other derived images, named by restoration id so two
 * restorations never share a path and a re-run of one (an automatic retry included) lands on the
 * same paths instead of producing a second copy.
 */
export const restorationOutputPaths = (base: string, assetId: string, restorationId: string) => {
  const prefix = path.join(base, `${assetId}_restore_${restorationId}`);
  return {
    before: `${prefix}_before`,
    after: `${prefix}_after`,
    result: `${prefix}_result`,
    resultPreview: `${prefix}_result_preview.jpg`,
  };
};

/** Scratch space for chunk outputs and temporary files; removed once the result is published. */
export const restorationWorkDir = (base: string, restorationId: string) =>
  path.join(base, `restore_${restorationId}_work`);

/* ------------------------------------------------------------------ */
/* Sizing                                                              */
/* ------------------------------------------------------------------ */

export type PixelRect = { left: number; top: number; width: number; height: number };

/**
 * The preview area in source pixels. Clamped inside the frame and never smaller than 16 px on a
 * side, so a degenerate region cannot produce an empty extract.
 */
export const previewRegionPixels = (region: AssetRestorationRegion, width: number, height: number): PixelRect => {
  const left = Math.min(Math.max(0, Math.round(region.x * width)), Math.max(0, width - 16));
  const top = Math.min(Math.max(0, Math.round(region.y * height)), Math.max(0, height - 16));
  const w = Math.max(16, Math.min(Math.round(region.w * width), width - left));
  const h = Math.max(16, Math.min(Math.round(region.h * height), height - top));
  return { left, top, width: Math.min(w, width), height: Math.min(h, height) };
};

/** Whether the region covers the whole frame, in which case no crop is applied at all. */
export const isFullRegion = (region: AssetRestorationRegion) =>
  region.x <= 0 && region.y <= 0 && region.w >= 0.999 && region.h >= 0.999;

/**
 * The size the full render produces: the source multiplied by the upscale, then capped at 4K on
 * both edges with the aspect ratio kept. `scale` is the factor actually applied, so the interface
 * can say "2× (capped)" honestly when the cap won.
 */
export const cappedOutputSize = (width: number, height: number, upscale: number) => {
  const safeWidth = Math.max(1, width);
  const safeHeight = Math.max(1, height);
  const long = Math.max(safeWidth, safeHeight);
  const short = Math.min(safeWidth, safeHeight);
  const capScale = Math.min(RESTORATION_OUTPUT_CAP.long / long, RESTORATION_OUTPUT_CAP.short / short);
  const scale = Math.min(upscale, capScale);
  return {
    width: Math.max(1, Math.round(safeWidth * scale)),
    height: Math.max(1, Math.round(safeHeight * scale)),
    scale,
    capped: scale < upscale,
  };
};

/**
 * Roughly how many bytes the preview uploads, derived from the original's size: the fraction of
 * the frame the region covers, further reduced when the region is downscaled to the preview edge.
 * Video previews scale by clip length instead. An arithmetic approximation, labelled as such.
 */
export const previewInputBytes = (
  sourceBytes: number,
  region: AssetRestorationRegion,
  width: number,
  height: number,
  sourceType: AssetRestorationSourceType,
  durationSeconds: number | null,
): number => {
  const area = Math.min(1, Math.max(0.01, region.w * region.h));
  if (sourceType === AssetRestorationSourceType.Video) {
    const clip =
      durationSeconds && durationSeconds > 0 ? Math.min(1, RESTORATION_PREVIEW_SECONDS / durationSeconds) : 1;
    return Math.round(sourceBytes * area * clip);
  }
  const rect = previewRegionPixels(region, width, height);
  const longest = Math.max(rect.width, rect.height);
  const downscale = longest > RESTORATION_PREVIEW_EDGE ? (RESTORATION_PREVIEW_EDGE / longest) ** 2 : 1;
  return Math.round(sourceBytes * area * downscale);
};

/** Seconds for `bytes` at the measured rate, or null when nothing has been measured. */
export const estimateSeconds = (bytes: number, sample: MlThroughputSample): number | null => {
  if (sample.sampleCount <= 0 || sample.durationMs <= 0 || sample.bytesSent <= 0) {
    return null;
  }
  const bytesPerSecond = (sample.bytesSent * 1000) / sample.durationMs;
  return Math.round((bytes / bytesPerSecond) * 10) / 10;
};

export const measuredBytesPerSecond = (sample: MlThroughputSample): number | null =>
  sample.sampleCount > 0 && sample.durationMs > 0 ? (sample.bytesSent * 1000) / sample.durationMs : null;

/** The estimate as the API shows it. Null seconds mean "not measured", never zero. */
export const restorationEstimate = (
  sample: MlThroughputSample,
  bytes: { preview: number; full: number },
  windowDays: number,
) => ({
  sampleCount: sample.sampleCount,
  bytesPerSecond: measuredBytesPerSecond(sample),
  windowDays,
  previewBytes: bytes.preview,
  fullBytes: bytes.full,
  previewSeconds: estimateSeconds(bytes.preview, sample),
  fullSeconds: estimateSeconds(bytes.full, sample),
});

/* ------------------------------------------------------------------ */
/* State machine                                                       */
/* ------------------------------------------------------------------ */

/** Statuses where a job is queued or running for the restoration. */
export const ACTIVE_RESTORATION_STATUSES: readonly AssetRestorationStatus[] = [
  AssetRestorationStatus.PreviewQueued,
  AssetRestorationStatus.PreviewRendering,
  AssetRestorationStatus.Accepted,
  AssetRestorationStatus.Restoring,
];

export const isActiveRestoration = (status: AssetRestorationStatus) => ACTIVE_RESTORATION_STATUSES.includes(status);

/** Only a reviewed-ready preview can be accepted or rejected. */
export const canAcceptRestoration = (status: AssetRestorationStatus) => status === AssetRestorationStatus.PreviewReady;
export const canRejectRestoration = canAcceptRestoration;

/** Only a finished full result may become the playback version. */
export const canSelectRestoration = (status: AssetRestorationStatus) => status === AssetRestorationStatus.Restored;

/** Why a restoration cannot be placed in Studio (FL-115), or where its finished file is. */
export type RestoredVersionState =
  { usable: true; path: string } | { usable: false; reason: 'discarded' | 'expired' | 'not-ready' };

/**
 * Whether a restoration can be a Studio source (FL-115): only a finished result whose file still
 * exists and whose retention has not run out. A discarded or expired one is named as such so the
 * project fails visibly; nothing falls back to the original or to another restoration.
 */
export const restoredVersionState = (
  row: { status: string; resultPath: string | null; resultExpiresAt: Date | string | null },
  now: Date = new Date(),
): RestoredVersionState => {
  switch (row.status as AssetRestorationStatus) {
    case AssetRestorationStatus.Discarded: {
      return { usable: false, reason: 'discarded' };
    }
    case AssetRestorationStatus.Expired: {
      return { usable: false, reason: 'expired' };
    }
    case AssetRestorationStatus.Restored: {
      if (row.resultExpiresAt && new Date(row.resultExpiresAt).getTime() <= now.getTime()) {
        return { usable: false, reason: 'expired' };
      }
      return row.resultPath ? { usable: true, path: row.resultPath } : { usable: false, reason: 'expired' };
    }
    default: {
      return { usable: false, reason: 'not-ready' };
    }
  }
};

/** Anything idle may be discarded; a running one is cancelled first by the service. */
export const canDiscardRestoration = (status: AssetRestorationStatus) =>
  status !== AssetRestorationStatus.Discarded && status !== AssetRestorationStatus.Expired;

/**
 * The statuses a stage of work may start from.
 *
 * This is what makes an automatic retry (FL-32's retry-once on the media operation layer, and
 * FL-104's requeue after a lost lease) safe: a stage may resume from its own queued, running,
 * failed or cancelled state, and from nothing else. A retry can therefore never re-run a preview
 * over an accepted restoration or a full render over a rejected one.
 */
export const RUNNABLE_STATUSES: Readonly<Record<RestorationStage, readonly AssetRestorationStatus[]>> = {
  preview: [
    AssetRestorationStatus.PreviewQueued,
    AssetRestorationStatus.PreviewRendering,
    AssetRestorationStatus.PreviewFailed,
    AssetRestorationStatus.PreviewCancelled,
  ],
  full: [
    AssetRestorationStatus.Accepted,
    AssetRestorationStatus.Restoring,
    AssetRestorationStatus.RestoreFailed,
    AssetRestorationStatus.RestoreCancelled,
  ],
};

export const canRunStage = (stage: RestorationStage, status: AssetRestorationStatus) =>
  RUNNABLE_STATUSES[stage].includes(status);

/** The status a stage moves to when it starts, succeeds, fails or is cancelled. */
export const STAGE_STATUSES: Readonly<
  Record<
    RestorationStage,
    {
      running: AssetRestorationStatus;
      done: AssetRestorationStatus;
      failed: AssetRestorationStatus;
      cancelled: AssetRestorationStatus;
    }
  >
> = {
  preview: {
    running: AssetRestorationStatus.PreviewRendering,
    done: AssetRestorationStatus.PreviewReady,
    failed: AssetRestorationStatus.PreviewFailed,
    cancelled: AssetRestorationStatus.PreviewCancelled,
  },
  full: {
    running: AssetRestorationStatus.Restoring,
    done: AssetRestorationStatus.Restored,
    failed: AssetRestorationStatus.RestoreFailed,
    cancelled: AssetRestorationStatus.RestoreCancelled,
  },
};

const addDays = (from: Date, days: number) => new Date(from.getTime() + days * 24 * 60 * 60 * 1000);

/** When an unreviewed preview's files are removed. */
export const previewExpiryAfterReady = (now: Date) => addDays(now, RESTORATION_PREVIEW_UNREVIEWED_DAYS);

/** When the preview files of a decided restoration are removed. */
export const previewExpiryAfterDecision = (now: Date) => addDays(now, RESTORATION_PREVIEW_AFTER_DECISION_DAYS);

/** When the leftovers of a failed or cancelled full render are removed. */
export const resultExpiryAfterAbandon = (now: Date) => addDays(now, RESTORATION_ABANDONED_RESULT_DAYS);

/* ------------------------------------------------------------------ */
/* Snapshot                                                            */
/* ------------------------------------------------------------------ */

/**
 * The immutable binding a restoration job carries. Written once at submit, copied verbatim by a
 * retry, and the only thing the worker trusts about what to do. The checksum is hex so the row
 * is readable in the Activity detail view.
 */
export const RestorationSnapshotSchema = z.object({
  version: z.literal(1),
  stage: z.enum(['preview', 'full']),
  restorationId: z.string().min(1),
  assetId: z.string().min(1),
  ownerId: z.string().min(1),
  sourceType: AssetRestorationSourceTypeSchema,
  sourceChecksumHex: z.string().min(1),
  sourceWidth: z.int().min(1),
  sourceHeight: z.int().min(1),
  sourceDurationSeconds: z.number().nullable(),
  mode: AssetRestorationModeSchema,
  upscale: AssetRestorationUpscaleSchema,
  keepGrain: z.boolean(),
  workload: MlWorkloadSchema,
  destinationId: z.string().min(1),
  destinationKind: MlDestinationKindSchema,
  region: AssetRestorationRegionSchema,
  output: z.object({ width: z.int().min(1), height: z.int().min(1) }),
  /**
   * The model the reviewed preview ran (FL-115). A full render is bound to it: any other model or
   * weight revision on the destination is a refusal, not a silent substitute. Absent on previews
   * and on jobs queued before the binding existed.
   */
  model: z.object({ name: z.string().min(1), version: z.string().nullable() }).optional(),
  /**
   * FL-423: the model the person chose for the preview, by the worker's model id. Absent: the worker's
   * own model for the mode. A full render is bound to `model` instead.
   */
  modelId: z.string().min(1).max(64).optional(),
  /** Smooth motion (FL-162): frames per source frame; the upscale is then 1 and the size is kept. */
  interpolationFactor: z.union([z.literal(2), z.literal(4), z.literal(8)]).optional(),
  /** FL-955: a photo operation, which the worker runs instead of the mode. Absent for an enhance. */
  operation: z.enum(['repair', 'colourise']).optional(),
  /** FL-955: the owner chose Suggest colours anyway; a preview's full render keeps the choice. */
  allowHandTinted: z.boolean().optional(),
});

export type RestorationSnapshot = z.infer<typeof RestorationSnapshotSchema>;

export const parseRestorationSnapshot = (value: unknown): RestorationSnapshot | null => {
  const result = RestorationSnapshotSchema.safeParse(value);
  return result.success ? result.data : null;
};

/**
 * Whether an inference result came from the model the owner reviewed. True when the snapshot binds
 * no model (a preview, or a job from before the binding).
 */
export const isReviewedModel = (
  snapshot: Pick<RestorationSnapshot, 'model'>,
  result: Pick<RestorationInferenceResult, 'modelName' | 'modelVersion'>,
) =>
  !snapshot.model ||
  (snapshot.model.name === result.modelName && snapshot.model.version === (result.modelVersion ?? null));

/* ------------------------------------------------------------------ */
/* Video chunks                                                        */
/* ------------------------------------------------------------------ */

export type RestorationChunk = { sequence: number; startSeconds: number; endSeconds: number };

/** Cut a video into chunks of at most `chunkSeconds`. The last chunk absorbs the remainder. */
export const planRestorationChunks = (
  durationSeconds: number,
  chunkSeconds = RESTORATION_CHUNK_SECONDS,
): RestorationChunk[] => {
  if (!(durationSeconds > 0)) {
    return [];
  }
  const count = Math.max(1, Math.ceil(durationSeconds / chunkSeconds));
  return Array.from({ length: count }, (_, index) => ({
    sequence: index,
    startSeconds: index * chunkSeconds,
    endSeconds: index === count - 1 ? durationSeconds : (index + 1) * chunkSeconds,
  }));
};

export type RifeFrameChunk = RestorationChunk & {
  startFrame: number;
  endFrame: number;
  context: boolean;
};

/** Full chunks carry the next frame as context, leaving room for a final two-frame chunk. */
export const planRifeFrameChunks = (
  frameCount: number,
  cadence: { num: number; den: number },
  maxFrames: number,
): RifeFrameChunk[] => {
  if (
    !Number.isSafeInteger(frameCount) ||
    frameCount < 2 ||
    !Number.isSafeInteger(maxFrames) ||
    maxFrames < 2 ||
    !Number.isSafeInteger(cadence.num) ||
    cadence.num <= 0 ||
    !Number.isSafeInteger(cadence.den) ||
    cadence.den <= 0
  ) {
    throw new RangeError('Smooth motion needs a measured cadence and at least two frames per render');
  }
  const chunks: RifeFrameChunk[] = [];
  for (let startFrame = 0; startFrame < frameCount;) {
    const remaining = frameCount - startFrame;
    const context = remaining > maxFrames;
    const endFrame = context ? startFrame + maxFrames - 1 : frameCount;
    chunks.push({
      sequence: chunks.length,
      startFrame,
      endFrame,
      context,
      startSeconds: (startFrame * cadence.den) / cadence.num,
      endSeconds: (endFrame * cadence.den) / cadence.num,
    });
    startFrame = endFrame;
  }
  return chunks;
};

/**
 * A whole video in clips a Desktop makes smooth one at a time, each at least two frames. A clip starts a quarter
 * frame early and ends half a frame short: FFmpeg counts its length from the first frame it keeps, and a time rounded
 * to a millisecond then never gains or loses a frame.
 */
export const planDesktopMotionChunks = (
  frameCount: number,
  cadence: { num: number; den: number },
  clipSeconds: number,
): RestorationChunk[] => {
  const frameSeconds = cadence.den / cadence.num;
  return planRifeFrameChunks(frameCount, cadence, Math.max(2, Math.floor(clipSeconds / frameSeconds))).map(
    ({ sequence, startFrame, endFrame, context }) => {
      const start = startFrame === 0 ? 0 : startFrame - 0.25;
      const end = context ? start + endFrame - startFrame - 0.5 : endFrame;
      return { sequence, startSeconds: start * frameSeconds, endSeconds: end * frameSeconds };
    },
  );
};

/**
 * FL-1444: where a Smooth motion chunk starts decoding and exactly which frames it keeps, so a
 * chunk no longer decodes the source from its first frame. `framePts` is every decoded frame's
 * timestamp in presentation order and `keyframePts` every keyframe's, both in stream ticks.
 *
 * Decoding starts at the last keyframe at or before the chunk's first frame, and the kept frames
 * are those with timestamps in `[startPts, endPts)` (no end for the last chunk): the timestamps of
 * the frames the old frame-index trim kept, so the boundaries are the same frames. A seek that
 * lands early only decodes more; one that lands late loses frames, which the frame count catches.
 */
export const rifeChunkWindow = (
  framePts: readonly number[],
  keyframePts: readonly number[],
  startFrame: number,
  endFrame: number,
) => {
  const startPts = framePts[startFrame];
  let seekPts: number | null = null;
  for (const pts of keyframePts) {
    if (pts <= startPts && (seekPts === null || pts > seekPts)) {
      seekPts = pts;
    }
  }
  return { seekPts, startPts, endPts: endFrame < framePts.length ? framePts[endFrame] : null };
};

const sha256Hex = (value: string) => createHash('sha256').update(value).digest('hex');

/**
 * The checkpoint identity for one chunk (FL-104's reuse key). Every input that changes the output
 * is in the key: the exact source, the model binding and the time range. A chunk from a different
 * source, mode or destination can never be mistaken for this one, whatever its number.
 */
export const restorationChunkIdentity = (snapshot: RestorationSnapshot, chunk: RestorationChunk | RifeFrameChunk) => {
  const inputDigest = sha256Hex(`${snapshot.sourceChecksumHex}:${chunk.startSeconds}:${chunk.endSeconds}`);
  const historyDigest = sha256Hex(`restoration/1:${snapshot.stage}`);
  const configDigest = sha256Hex(
    JSON.stringify({
      mode: snapshot.mode,
      upscale: snapshot.upscale,
      keepGrain: snapshot.keepGrain,
      workload: snapshot.workload,
      destinationId: snapshot.destinationId,
      output: snapshot.output,
      ...(snapshot.model && { model: snapshot.model }),
      ...(snapshot.interpolationFactor && { interpolationFactor: snapshot.interpolationFactor }),
      ...('startFrame' in chunk && { frameRange: [chunk.startFrame, chunk.endFrame] }),
    }),
  );
  const startTicks = BigInt(Math.round(chunk.startSeconds * 1000));
  const endTicks = BigInt(Math.round(chunk.endSeconds * 1000));
  return {
    sequence: chunk.sequence,
    inputDigest,
    historyDigest,
    configDigest,
    seed: null,
    timebase: '1/1000',
    startTicks,
    endTicks,
    requiresSequentialContext: false,
    chunkKey: sha256Hex(`${inputDigest}:${historyDigest}:${configDigest}:${startTicks}:${endTicks}`),
  };
};

/* ------------------------------------------------------------------ */
/* Destination selection (FL-114)                                      */
/* ------------------------------------------------------------------ */

declare const restorationSelectionBrand: unique symbol;

/**
 * A selection admitted by {@link selectRestorationDestination}. Only this module can make one:
 * the brand exists only in the type system, and at run time `MachineLearningRepository.restore`
 * accepts only selection objects recorded in the module-private registry below, so a plain
 * `selectMlDestination` result (or a copy of an admitted one) is refused.
 */
export type RestorationSelection = MlSelection & { readonly [restorationSelectionBrand]: true };

export type RestorationAdmission = {
  /** The person chose this destination for this request, confirming media may leave the network. */
  cloudUploadConfirmed: boolean;
};

const admissions = new WeakMap<MlSelection, RestorationAdmission>();

/** How a selection was admitted for restoration, or null when it was not admitted here. */
export const restorationAdmissionOf = (selection: MlSelection): RestorationAdmission | null =>
  admissions.get(selection) ?? null;

export type RestorationSelectionRequest = {
  mode: AssetRestorationMode;
  /** FL-955: a photo operation, admitted on the worker having proved that operation. */
  operation?: RestorationPhotoOperation;
  /** The destination the person chose, or null to use the administrator's route. */
  destinationId: string | null;
  /**
   * The person confirmed, for this request, that media may leave the network. FL-115 passes
   * true for the destination the owner named on their own request (required, never inferred;
   * the restoration panel says when it leaves the network). A routed cloud destination nobody
   * chose for this request is refused.
   */
  acknowledgeCloudUpload: boolean;
  jobId?: string | null;
  jobName?: string | null;
};

/**
 * Admit a restoration against the destination the person chose, or else the administrator's
 * route for the mode's workload, with the same rule as every other workload
 * (`selectMlDestination`): refused, never moved, when the destination is missing, disabled,
 * unhealthy, over budget, without recorded consent or not serving the workload (a worker only
 * serves it while a qualified model is available). A cloud destination additionally needs the
 * per-request confirmation, checked before the destination is contacted at all.
 *
 * Source access: restoration runs as a background job. Jobs read Locked, hidden and sensitive
 * assets' files without an elevated session (owner decision, September 22, 2026); nothing here
 * applies a visibility filter. What the person can see is unchanged.
 */
export const selectRestorationDestination = async (
  deps: MlSelectionDeps,
  request: RestorationSelectionRequest,
): Promise<RestorationSelection> => {
  const workload = workloadForMode(request.mode);
  const destinationId = request.destinationId ?? (await routedMlDestinationId(deps.mlDestinationRepository, workload));

  const destination = await deps.mlDestinationRepository.getById(destinationId);
  if (destination && isCloudDestination(destination.kind) && !request.acknowledgeCloudUpload) {
    throw new MlDestinationRefusedError(
      MlAdmissionRefusal.ConsentMissing,
      workload,
      destination.id,
      `${destination.name} sends the media off this network; confirm the upload for this restoration first`,
    );
  }

  // FL-72: restoration never runs on an endpoint library analysis is allowed or routed to, so a
  // long restoration cannot hold the hardware library analysis needs. Refused, never moved.
  if (destination) {
    const conflict = await restorationRoleConflict(deps, destination, workload);
    if (conflict) {
      throw new MlDestinationRefusedError(MlAdmissionRefusal.RoleConflict, workload, destination.id, conflict);
    }
  }

  const selection = await selectMlDestination(deps, {
    workload,
    destinationId,
    jobId: request.jobId ?? null,
    jobName: request.jobName ?? null,
    ...(request.operation && { photoOperation: request.operation }),
  });
  admissions.set(selection, { cloudUploadConfirmed: request.acknowledgeCloudUpload });
  return selection as RestorationSelection;
};

/**
 * The model version recorded for a result a Frameleaf Desktop made: that a Desktop made it, so its full render
 * goes to a Desktop again, and the catalogue key of its model, which covers every file's checksum, so an updated
 * model never finishes it.
 */
export const desktopRestorationVersion = ({ desktopModelKey }: Pick<MlSelection, 'desktopModelKey'>) =>
  `desktop+${desktopModelKey ?? 'unknown'}`;

export const isDesktopRestoration = (version?: string | null) => version?.startsWith('desktop+') ?? false;

export type DesktopRestorationWork = {
  mode: AssetRestorationMode;
  operation?: RestorationPhotoOperation | null;
  sourceType: AssetRestorationSourceType;
};

/** What a Frameleaf Desktop runs of restoration with the pack every Desktop has: photos, and Smooth motion for video. */
export const desktopRestorationModel = ({ mode, operation, sourceType }: DesktopRestorationWork) => {
  if (sourceType === AssetRestorationSourceType.Video) {
    return mode === AssetRestorationMode.SmoothMotion
      ? { workloadKey: 'restoration-faithful', modelName: 'rife-4.25-onnx' }
      : null;
  }
  if (mode !== AssetRestorationMode.Faithful) {
    return null;
  }
  if (operation) {
    return operation === 'repair'
      ? { workloadKey: 'photo-repair', modelName: 'frameleaf-photo-repair' }
      : { workloadKey: 'colourise', modelName: 'ddcolor-onnx' };
  }
  return { workloadKey: 'restoration-faithful', modelName: 'realesr-general-x4v3' };
};

/**
 * How much of a video a Desktop makes smooth in one task, which has ten minutes at most: 5 seconds of 1080p at
 * twice the frames takes a Mac about a minute and a half, and a processor about eight.
 */
export const desktopSmoothMotionSeconds = ({ width, height }: { width: number; height: number }, factor: number) =>
  Math.max(1, Math.floor(5 / ((factor - 1) * Math.max(1, (width * height) / (1920 * 1080)))));

/** Why this server cannot run a photo itself, when a Desktop may run it instead. */
export const DESKTOP_MAY_RESTORE = new Set([
  MlAdmissionRefusal.WorkloadNotAllowed,
  MlAdmissionRefusal.DestinationUnhealthy,
  MlAdmissionRefusal.WorkloadNotServed,
]);

/**
 * A ready Frameleaf Desktop for one photo sent to this server, or null. The server's own restoration worker comes
 * first: this is asked when that worker cannot take the photo, or when a Desktop made the preview.
 */
export const selectRestorationDesktop = async (
  deps: MlSelectionDeps & { machineLearningRepository: Pick<MachineLearningRepository, 'selectV3DesktopPool'> },
  destination: { id: string; kind: MlDestinationKind },
  work: DesktopRestorationWork & {
    ownerId: string;
    assetId: string;
    jobId?: string | null;
    jobName?: string | null;
    /** The model that made the approved preview. Only a Desktop with the same one may make the full result. */
    model?: RestorationSnapshot['model'];
  },
): Promise<RestorationSelection | null> => {
  const model = desktopRestorationModel(work);
  if (!model || destination.kind !== MlDestinationKind.Local) {
    return null;
  }
  const { mlDestinationRepository, machineLearningRepository } = deps;
  let selection: MlSelection;
  try {
    selection = await selectMlDestination(
      { mlDestinationRepository, machineLearningRepository },
      {
        workload: workloadForMode(work.mode),
        destinationId: destination.id,
        jobId: work.jobId ?? null,
        jobName: work.jobName ?? null,
        desktopPool: 'only',
        ownerId: work.ownerId,
      },
    );
  } catch (error) {
    if (error instanceof MlDestinationRefusedError) {
      return null;
    }
    throw error;
  }
  const pooled = await machineLearningRepository.selectV3DesktopPool(selection, {
    ...model,
    ownerId: work.ownerId,
    sourceAssetId: work.assetId,
    priority: 10,
    requireReady: true,
  });
  if (!pooled?.desktopTask || (work.model && work.model.version !== desktopRestorationVersion(pooled))) {
    return null;
  }
  admissions.set(pooled, { cloudUploadConfirmed: false });
  return pooled as RestorationSelection;
};

/* ------------------------------------------------------------------ */
/* Inference seam                                                      */
/* ------------------------------------------------------------------ */

export type RestorationInferenceInput =
  | { kind: 'image'; path: string; width: number; height: number }
  | { kind: 'video'; path: string; width: number; height: number; durationSeconds: number };

export const LOCAL_RIFE_CANDIDATE_ID = 'rife-onnx-candidate';

/** Legacy model versions carry a digest prefix. This candidate keeps the complete reviewed digest. */
export const localRifeFingerprint = (version: string | null | undefined): string | null =>
  /^[a-f0-9]{12}\+([a-f0-9]{64})$/.exec(version ?? '')?.[1] ?? null;

export type RestorationInferenceOptions = {
  mode: AssetRestorationMode;
  /** FL-955: sent to the worker instead of the mode; the photo keeps its own size. */
  operation?: RestorationPhotoOperation;
  /** FL-955: colourise a hand-tinted print because the owner asked to. A colour photo is still refused. */
  allowHandTinted?: boolean;
  /** FL-423: the worker's model to run, exactly; null or absent, the worker's own model for the mode. */
  modelId?: string | null;
  modelFingerprint?: string;
  upscale: 1 | 2 | 4;
  keepGrain: boolean;
  /** Smooth motion (FL-162): frames per source frame. Absent for a restoration. */
  interpolationFactor?: SmoothMotionFactor;
  /** Smooth motion: the input's last frame is the next chunk's first, sent as context only. */
  trailingContextFrame?: boolean;
  /** The adapter must not produce an output larger than this on either edge. */
  maxWidth: number;
  maxHeight: number;
  /** Where the adapter writes the restored file. It must not exist yet; the worker validates it. */
  outputPath: string;
  /** The durable job id, for the destination's accounting row. */
  jobId: string;
  signal: AbortSignal;
};

export type RestorationInferenceResult = {
  outputPath: string;
  width: number;
  height: number;
  modelName: string;
  modelVersion: string | null;
};

/**
 * What restoration needs from the machine-learning repository, implemented by
 * `MachineLearningRepository.restore` (FL-114): send one file to the destination admitted by
 * {@link selectRestorationDestination}, write the restored file to `options.outputPath` as a new
 * file, and resolve with what was produced. It rejects on any failure and never retries against
 * another destination.
 */
export interface RestorationInference {
  restore(
    selection: RestorationSelection,
    input: RestorationInferenceInput,
    options: RestorationInferenceOptions,
  ): Promise<RestorationInferenceResult>;
}

/**
 * FL-2353: an asset's stored duration in seconds. `asset.duration` (and the video format read with it)
 * holds whole milliseconds since upstream #28003, so it is never read as seconds; null when unknown or
 * not positive.
 */
export const storedDurationSeconds = (milliseconds: unknown): number | null =>
  typeof milliseconds === 'number' && Number.isFinite(milliseconds) && milliseconds > 0 ? milliseconds / 1000 : null;

/**
 * FL-2353: a video preview starts where a whole preview clip still fits inside the video. A start past
 * that is refused as a bad request, never cut into an empty clip that fails later on this server.
 */
export const assertPreviewStartInside = (
  startSeconds: number | undefined,
  durationSeconds: number | null,
  previewSeconds: number,
): void => {
  if (startSeconds === undefined || durationSeconds === null) {
    return;
  }
  const latest = Math.max(0, durationSeconds - Math.min(previewSeconds, durationSeconds));
  // a millisecond of slack for a start rounded by the client
  if (startSeconds > latest + 0.001) {
    throw new BadRequestException(
      `The preview must start between 0 and ${Math.floor(latest * 10) / 10} seconds into this video`,
    );
  }
};

/** A duration in seconds from a number or an `H:MM:SS.sss` string; null when unknown or not positive. */
export const parseDurationSeconds = (value: unknown): number | null => {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value;
  }
  if (typeof value === 'string') {
    const parts = value.split(':').map(Number);
    if (parts.length === 3 && parts.every((part) => Number.isFinite(part))) {
      const seconds = parts[0] * 3600 + parts[1] * 60 + parts[2];
      return seconds > 0 ? seconds : null;
    }
    const plain = Number(value);
    return Number.isFinite(plain) && plain > 0 ? plain : null;
  }
  return null;
};
