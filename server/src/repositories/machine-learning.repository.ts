import { Injectable, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { openAsBlob } from 'node:fs';
import { open, readFile, rm, stat } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { basename, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import z from 'zod';
import type { Transaction } from 'kysely';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import type { DB } from 'src/schema/index.js';
import type { DesktopModelProfile } from 'src/utils/desktop-model-catalogue.js';
import type { CloudProbeFacts } from 'src/utils/frameleaf-cloud.js';
import type { MlContainerReport } from 'src/utils/hardware-check.js';
import { CUSTOM_CLIP_DIM_SIZE } from 'src/constants.js';
import { MachineLearningConfig } from 'src/dtos/config.dto.js';
import {
  PHOTO_OPERATION_WORKLOADS,
  RESTORATION_MAX_OUTPUT_EDGE,
  RESTORATION_PROTOCOL,
  RESTORATION_RESULT_HEADER,
  RestorationCapabilityReport,
  RestorationCapabilityReportSchema,
  RestorationModelState,
  type RestorationPhotoOperation,
  RestorationWorkerErrorCode,
  RestorationWorkerErrorSchema,
  RestorationWorkerRequest,
  RestorationWorkerRequestSchema,
  RestorationWorkerResult,
  RestorationWorkerResultSchema,
  verifiedPhotoOperations,
} from 'src/dtos/restoration-inference.dto.js';
import { MachineLearningHardwareResponseDto } from 'src/dtos/system-config.dto.js';
import {
  CLOUD_ML_DESTINATION_KINDS,
  LIBRARY_ML_WORKLOADS,
  MachineLearningHardwareAcceleration,
  MlDestinationKind,
  MlWorkload,
} from 'src/enum.js';
import { jobSignal, queueExecution } from 'src/queue/context.js';
import { JobDependencyUnavailable, deferJobOnTransientFailure, deferJobUntilDependency } from 'src/queue/dependency.js';
import { fetchJobText } from 'src/queue/http.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import {
  type DesktopClipIndexBinding,
  DesktopClipIndexRepository,
} from 'src/repositories/desktop-clip-index.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MlDestinationRepository } from 'src/repositories/ml-destination.repository.js';
import {
  type CoalesceItem,
  MlRequestCoalescer,
  abortReasonOf,
  createBatchAbortSignal,
  distributeBytes,
} from 'src/repositories/ml-request-coalescer.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { type ClipEmbedding, parseBoundClipResult } from 'src/utils/clip-embedding.js';
import { localPinnedProfile } from 'src/utils/cloud-model-identity.js';
import { readConfig } from 'src/utils/config.js';
import { DESCRIPTION_TASK, parseBoundDescriptionResult } from 'src/utils/description-result.js';
import {
  descriptionEntries,
  desktopDescriptionProfile,
  desktopDescriptionRuntimeOptions,
} from 'src/utils/desktop-description.js';
import { desktopFaceRuntimeOptions, faceEntries } from 'src/utils/desktop-face.js';
import { desktopOcrRuntimeOptions, ocrEntries } from 'src/utils/desktop-ocr.js';
import { parseBoundFaceResult } from 'src/utils/face-result.js';
import { deferForLockedKey, readPlainFile } from 'src/utils/locked-read.js';
import { MODEL_DOWNLOAD_KEY_HEADER } from 'src/utils/model-download-key.js';
import { canonicalJson } from 'src/utils/object.js';
import { parseBoundOcrResult } from 'src/utils/ocr-result.js';
import { recoveryMlRefusal } from 'src/utils/recovery-ml-authority.js';
import {
  LOCAL_RIFE_CANDIDATE_ID,
  RestorationInference,
  RestorationInferenceInput,
  RestorationInferenceOptions,
  RestorationInferenceResult,
  RestorationSelection,
  restorationAdmissionOf,
  workloadForMode,
} from 'src/utils/restoration.js';

export interface BoundingBox {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export enum ModelTask {
  FACIAL_RECOGNITION = 'facial-recognition',
  SEARCH = 'clip',
  OCR = 'ocr',
  IMAGE_DESCRIPTION = 'image-description-tagging',
  NSFW_DETECTION = 'nsfw-detection',
  PET_RECOGNITION = 'pet-recognition',
}

export enum ModelType {
  CLASSIFICATION = 'classification',
  DETECTION = 'detection',
  PIPELINE = 'pipeline',
  RECOGNITION = 'recognition',
  TEXTUAL = 'textual',
  VISUAL = 'visual',
  OCR = 'ocr',
}

export type ModelPayload = { imagePath: string } | { text: string };

type ModelOptions = { modelName: string };

export type FaceDetectionOptions = ModelOptions & { minScore: number; eyeScores?: boolean };
export type OcrOptions = ModelOptions & {
  minDetectionScore: number;
  minRecognitionScore: number;
  maxResolution: number;
};
export type ImageDescriptionOptions = ModelOptions & {
  acceleration: MachineLearningHardwareAcceleration;
  fallbackModelName: string;
  device: string;
};
export type NsfwDetectionOptions = ModelOptions & {
  threshold: number;
  device: string;
};
type VisualResponse = { imageHeight: number; imageWidth: number };
export type ClipVisualRequest = { [ModelTask.SEARCH]: { [ModelType.VISUAL]: ModelOptions } };
export type ClipVisualResponse = { [ModelTask.SEARCH]: string } & VisualResponse;

export type ClipTextualRequest = { [ModelTask.SEARCH]: { [ModelType.TEXTUAL]: ModelOptions } };
export type ClipTextualResponse = { [ModelTask.SEARCH]: string };

export type OCR = {
  text: string[];
  box: number[];
  boxScore: number[];
  textScore: number[];
};

export type OcrRequest = {
  [ModelTask.OCR]: {
    [ModelType.DETECTION]: ModelOptions & { options: { minScore: number; maxResolution: number } };
    [ModelType.RECOGNITION]: ModelOptions & { options: { minScore: number } };
  };
};
export type OcrResponse = { [ModelTask.OCR]: OCR } & VisualResponse;

const nsfwAnswerSchema = z.object({
  score: z.number().min(0).max(1),
  labels: z.record(z.string(), z.number()).default({}),
});
export type NsfwDetectionResult = {
  isNsfw: boolean;
  score: number;
  labels: Record<string, number>;
};

export type ImageDescriptionResult = {
  description: string;
  /**
   * FL-36: the model's confidence in the description, 0 to 1, when the destination reports one.
   * The bundled service does not (its people and safety signals carry only low/medium/high labels,
   * which are never turned into a number); stored only when present, null otherwise.
   */
  confidence?: number | null;
  people: Array<{
    count: number;
    apparent_age_group: string;
    activity: string;
    confidence: string;
  }>;
  environment: string;
  objects: string[];
  visible_text: string[];
  context: string;
  tags: string[];
  safety?: {
    is_nsfw_likely: boolean;
    confidence: string;
    indicators: string[];
    reason: string;
  };
  medical?: {
    is_medical_likely: boolean;
    confidence: string;
    indicators: string[];
    reason: string;
  };
};

export type ImageDescriptionRequest = {
  [ModelTask.IMAGE_DESCRIPTION]: {
    [ModelType.VISUAL]: ModelOptions & {
      options: {
        acceleration: MachineLearningHardwareAcceleration;
        device: string;
        nsfw?: NsfwDetectionResult;
      };
    };
  };
};
/** `device`: where the worker ran it (FL-427); older workers and Frameleaf Cloud leave it out. */
export type ImageDescriptionResponse = {
  [ModelTask.IMAGE_DESCRIPTION]: ImageDescriptionResult & { device?: string };
} & VisualResponse;

/** A description, the model that answered it and the device the worker ran it on (null when it did not say). */
export type ImageDescriptionRun = { result: ImageDescriptionResult; model: string; device: string | null };

// The result is stored with the asset, so the worker's `device` is split off it here.
const describedBy = (
  { device, ...result }: ImageDescriptionResponse[ModelTask.IMAGE_DESCRIPTION],
  model: string,
): ImageDescriptionRun => ({ result, model, device: device ?? null });

export type NsfwDetectionRequest = {
  [ModelTask.NSFW_DETECTION]: {
    [ModelType.CLASSIFICATION]: ModelOptions & { options: { threshold: number; device: string } };
  };
};
export type NsfwDetectionResponse = { [ModelTask.NSFW_DETECTION]: NsfwDetectionResult } & VisualResponse;

export type FacialRecognitionRequest = {
  [ModelTask.FACIAL_RECOGNITION]: {
    [ModelType.DETECTION]: ModelOptions & { options: { minScore: number } };
    [ModelType.RECOGNITION]: ModelOptions & { options?: { eyeScores?: boolean } };
  };
};

export interface Face {
  boundingBox: BoundingBox;
  embedding: string;
  score: number;
  eyesOpen?: number | null;
  eyeSharpness?: number | null;
}

export type FacialRecognitionResponse = { [ModelTask.FACIAL_RECOGNITION]: Face[] } & VisualResponse;

export type PetRecognitionRequest = {
  [ModelTask.PET_RECOGNITION]: {
    [ModelType.DETECTION]: ModelOptions & { options: { minScore: number } };
    [ModelType.RECOGNITION]: ModelOptions;
  };
};

/** FL-1880: one animal the worker placed in a photo, with the identity embedding of its crop. */
export interface DetectedPet {
  boundingBox: BoundingBox;
  species: string;
  score: number;
  embedding: string;
}

export type MachineLearningRequest =
  | PetRecognitionRequest
  | ClipVisualRequest
  | ClipTextualRequest
  | FacialRecognitionRequest
  | OcrRequest
  | ImageDescriptionRequest
  | NsfwDetectionRequest;
export type TextEncodingOptions = ModelOptions & { language?: string };

export type MachineLearningHardwareResponse = {
  providers: string[];
  openvinoDeviceIds: string[];
  torchCudaAvailable: boolean;
  cudaDeviceCount: number;
  preferredAcceleration: MachineLearningHardwareAcceleration;
};

export const defaultMachineLearningHardware: MachineLearningHardwareResponse = {
  providers: [],
  openvinoDeviceIds: [],
  torchCudaAvailable: false,
  cudaDeviceCount: 0,
  preferredAcceleration: MachineLearningHardwareAcceleration.Auto,
};

const isFlorenceImageDescriptionModel = (modelName: string) => {
  const cleanModelName = modelName.trim().toLowerCase().split('/').at(-1) ?? '';
  return cleanModelName.startsWith('florence-2-');
};

/**
 * A resolved place to send one request: the URL and, for authenticated workers, the bearer. The
 * Frameleaf Cloud destination resolves to `FRAMELEAF_CLOUD_ENDPOINT` (`cloud: true`): it has no URL
 * of its own, so a check of it is delegated to the cloud processing service (FL-159).
 */
export type MlEndpoint = { url: string; authToken?: string; cloud?: true; assertAuthority?: () => Promise<void> };

/** The sentinel the Frameleaf Cloud destination resolves to; never fetched as a URL. */
export const FRAMELEAF_CLOUD_ENDPOINT: MlEndpoint = Object.freeze({ url: 'frameleaf-cloud:gateway', cloud: true });

/** Checks Frameleaf Cloud for the destination (registered by `CloudMlService`). */
export type CloudMlProber = (options: { maxAgeMs: number }) => Promise<MlEndpointProbe>;

/**
 * FL-159: Frameleaf Cloud runs work as cloud jobs (estimate, confirm, upload, result), never through
 * the `/predict` or restoration protocols of local and LAN workers. Until cloud jobs are submitted
 * (CLD-202, CLD-203) a request bound to it fails in place with this error: it is never sent to
 * another destination.
 */
export class CloudJobsUnavailableError extends Error {
  constructor(what: string) {
    super(`Frameleaf Cloud runs ${what} as a cloud job, which this server does not submit yet; nothing was sent`);
    this.name = 'CloudJobsUnavailableError';
  }
}

/** What one request cost, recorded per destination for FL-115's accounting. */
export type MlUsage = {
  bytesSent: number;
  bytesReceived: number;
  durationMs: number;
  outcome: 'success' | 'failure';
};

/**
 * The result of an explicit, admitted selection (FL-110). Every inference call takes one of
 * these as its first argument: there is no "current URL" inside the repository any more,
 * so a call cannot reach a destination the caller did not name. `record` is the accounting
 * hook the selection owner installs; the repository calls it exactly once per request.
 */
export type DesktopPoolOptions = {
  jobId?: string | null;
  /**
   * FL-456: take the job only when one of the owner's Frameleaf Desktop helpers is online and qualified
   * for its model now; otherwise hand it back so the next place in the processing order can take it.
   */
  requireReady?: boolean;
  modelName: string;
  workloadKey?: string;
  priority?: number;
  runtimeOptions?: Record<string, unknown>;
  ocr?: MachineLearningConfig['ocr'];
  face?: MachineLearningConfig['facialRecognition'];
  /** FD-31: the description model the settings name, for a description job's own request. */
  description?: { modelName: string };
  assertConfig: (tx?: Transaction<DB>) => Promise<void>;
  /** FL-1058: a gallery guest's selfie for this photographer, outside any queued job. */
  guestOwnerId?: string;
  /** Interactive/background owner ID when no source authority is bound on AsyncLocalStorage. */
  ownerId?: string;
  /**
   * The photo or video this work is from. Without it (and with none recorded by the running job) the work is
   * only for the owner's own computers, never one that works on everyone's photos.
   */
  sourceAssetId?: string;
};
export type DesktopPoolSelector = (selection: MlSelection, options: DesktopPoolOptions) => Promise<MlSelection>;

export type DesktopTaskRunner = (params: {
  workload: string;
  modelName?: string;
  input: Buffer | { imagePath: string } | { text: string } | { filePath: string; mimeType?: string };
  config?: Record<string, unknown>;
  runtimeOptions?: Record<string, unknown>;
  priority?: number;
  timeoutMs?: number;
}) => Promise<unknown>;

export type MlSelection = {
  /** Internal admitted background pool; never reconstructed from an API response. */
  desktopFace?: (payload: ModelPayload, entries: unknown, runtimeOptions?: Record<string, unknown>) => Promise<unknown>;
  desktopOcr?: (payload: ModelPayload, entries: unknown, runtimeOptions?: Record<string, unknown>) => Promise<unknown>;
  desktopDescription?: (
    payload: ModelPayload,
    entries: unknown,
    runtimeOptions?: Record<string, unknown>,
  ) => Promise<unknown>;
  desktopClip?: (payload: ModelPayload, profile: DesktopModelProfile) => Promise<unknown>;
  desktopTask?: DesktopTaskRunner;
  destinationId: string;
  kind: MlDestinationKind;
  workload: MlWorkload;
  endpoint: MlEndpoint;
  /**
   * FL-146, FL-183: the catalogue model SKU a Frameleaf Cloud job names (the routed choice, else the
   * catalogue's default for its group); null for this server and home-network workers, which use
   * the local settings.
   */
  cloudModelId?: string | null;
  record: (usage: MlUsage) => void;
};

/**
 * What a probe learned about one endpoint. `workloads` is what the worker itself claims to
 * serve (`GET /capabilities`). A worker that answers `/ping` but has no capabilities route
 * is a predict container from before that route existed; it is credited with the library
 * workloads and nothing else, so it can never be admitted for restoration or Studio work.
 */
export type MlEndpointProbe = {
  reachable: boolean;
  workloads: MlWorkload[];
  hardware: MachineLearningHardwareResponse | null;
  latencyMs: number;
  probedAt: Date;
  error: string | null;
  /** FL-159: what a Frameleaf Cloud check learned; absent for local and LAN workers. */
  cloud?: CloudProbeFacts | null;
  /**
   * FL-955: the photo operations this worker can run, proved like a restoration workload. Kept apart
   * from `workloads`, whose values reach API responses that installed native apps decode strictly.
   */
  photoOperations?: RestorationPhotoOperation[];
};

type CapabilitiesResponse = { workloads?: unknown };

const renderNodeSchema = z.object({
  node: z.string().max(40),
  vendor: z.string().max(40).nullable(),
  accessible: z.boolean(),
  memoryTotalBytes: z.number().int().min(0).nullable(),
  gid: z.number().int().min(0).nullable().optional(),
  hostNode: z.string().max(40).nullable().optional(),
});

const hostSchema = z.object({
  kernel: z.string().max(200).nullable(),
  gpus: z
    .array(
      z.object({
        pciAddress: z.string().max(40),
        vendor: z.string().max(40),
        renderNode: z.string().max(40).nullable(),
        integrated: z.boolean(),
        memoryTotalBytes: z.number().int().min(0).nullable(),
      }),
    )
    .max(16)
    .nullable(),
  dxg: z.boolean(),
  groups: z.array(z.number().int()).max(64),
  root: z.boolean(),
});

// FL-428: only limits visible to the worker, not host capacity/free memory or admission proof.
const mlResourceLimitSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('limited'), value: z.number().min(0).max(Number.MAX_SAFE_INTEGER) }),
  z.object({ status: z.enum(['unlimited', 'unavailable']), value: z.null() }),
]);

/** FL-159: what the container reached for AI work (`machine-learning/frameleaf_ml/hardware_report.py`). */
const mlContainerSchema = z.object({
  image: z.string().max(40),
  backend: z.string().max(40),
  gpus: z
    .array(
      z.object({
        name: z.string().max(200),
        vendor: z.string().max(40).nullable(),
        memoryTotalBytes: z.number().int().min(0).nullable(),
      }),
    )
    .max(16),
  driver: z.string().max(300).nullable(),
  nvidiaError: z.string().max(300).nullable().default(null),
  devices: z.object({
    renderNodes: z.array(renderNodeSchema).max(16),
    kfd: z.boolean(),
    kfdAccessible: z.boolean(),
    nvidia: z.boolean(),
    nvidiaRequested: z.boolean(),
  }),
  // Absent from an older ML image; the check then reports those facts as not known.
  host: hostSchema.nullable().optional(),
  resources: z.object({ memoryBytes: mlResourceLimitSchema, cpuCores: mlResourceLimitSchema }).optional(),
  computeCapability: z.string().max(10).nullable().optional(),
  rocm: z
    .object({ gfxTargets: z.array(z.string().max(20)).max(16), hsaOverride: z.string().max(20).nullable() })
    .nullable()
    .optional(),
});

const diagnosticHardwareSchema = MachineLearningHardwareResponseDto.schema.extend({
  providers: z.array(z.string().max(100)).max(32),
  openvinoDeviceIds: z.array(z.string().max(100)).max(32),
  cudaDeviceCount: z.int().min(0).max(1024),
});

/**
 * FL-159: the container report of `GET /hardware`, or null for a worker that does not send one (an
 * older image) or sends one this server cannot read.
 */
export const parseMlContainerReport = (body: unknown): MlContainerReport | null => {
  const container = (body as { container?: unknown } | null)?.container;
  const parsed = mlContainerSchema.safeParse(container);
  return parsed.success ? parsed.data : null;
};

const RESTORATION_WORKLOAD_SET: ReadonlySet<MlWorkload> = new Set([
  MlWorkload.RestorationFaithful,
  MlWorkload.RestorationCreative,
  MlWorkload.Interpolation,
]);

const isMlWorkload = (value: unknown): value is MlWorkload =>
  typeof value === 'string' && (Object.values(MlWorkload) as string[]).includes(value);

/** How long an admission probe stays fresh before the next request re-probes the endpoint. */
export const ML_PROBE_FRESHNESS_MS = 10_000;

/** Longest a single restoration request may take, whatever signal the caller passes. */
export const RESTORATION_REQUEST_TIMEOUT_MS = 6 * 60 * 60 * 1000;

/**
 * A restoration worker refused or failed an inference. `code` is the worker's own code,
 * `unreachable` when the request never got an answer, or `protocol-error` when the answer
 * could not be trusted (missing or mismatched result, or a file that failed its hash).
 */
/**
 * The model Studio captions ask for (owner decision 2026-10-09: Whisper). The worker maps it to its own
 * choice: whisper-large-v3-turbo on a CUDA GPU, whisper-small otherwise, or what its administrator set.
 */
export const TRANSCRIBE_MODEL_NAME = 'frameleaf-transcribe';

/** The worker cannot transcribe: no `/transcribe` route, no Whisper runtime or the model is unavailable. */
export class TranscriptionUnavailableError extends Error {}

const transcriptWordSchema = z.object({
  start: z.number().min(0).max(1e6),
  end: z.number().min(0).max(1e6),
  text: z.string().max(512),
});

/** One line of a worker's `/transcribe` stream (machine-learning/frameleaf_ml/main.py). */
export const transcriptStreamItemSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('info'),
    model: z.string().max(128),
    fingerprint: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    language: z.string().max(16),
    languageProbability: z.number().min(0).max(1),
    duration: z.number().min(0).max(1e6),
  }),
  z.object({
    type: z.literal('segment'),
    start: z.number().min(0).max(1e6),
    end: z.number().min(0).max(1e6),
    text: z.string().max(4096),
    words: z.array(transcriptWordSchema).max(2048),
  }),
  z.object({ type: z.literal('done') }),
  z.object({ type: z.literal('error'), message: z.string().max(512) }),
]);
export type TranscriptStreamItem = z.infer<typeof transcriptStreamItemSchema>;
export type TranscriptSegment = Extract<TranscriptStreamItem, { type: 'segment' }>;
export type TranscriptInfo = Extract<TranscriptStreamItem, { type: 'info' }>;

/** A stream line above this is not a transcript; the whole answer is bounded too. */
const TRANSCRIPT_LINE_BYTES = 256 * 1024;
const TRANSCRIPT_TOTAL_BYTES = 64 * 1024 * 1024;

/** The music model Make a movie asks for (FL-561, owner decision 2026-10-26: MusicGen small). */
export const MUSIC_MODEL_NAME = 'frameleaf-music';

/** The worker cannot make music: no `/music` route (an older worker) or the model is unavailable. */
export class MusicUnavailableError extends Error {}

/** One line of a worker's `/music` stream (machine-learning/frameleaf_ml/main.py). */
export const musicStreamItemSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('progress'),
    done: z.int().min(0).max(1e7),
    total: z.int().min(1).max(1e7),
  }),
  z.object({
    type: z.literal('info'),
    sampleRate: z.int().min(8000).max(192_000),
    seconds: z.number().min(0).max(600),
  }),
  z.object({ type: z.literal('audio'), data: z.string().max(1024 * 1024) }),
  z.object({ type: z.literal('done') }),
  z.object({ type: z.literal('error'), message: z.string().max(512) }),
]);

/** A music line above this is not music; the whole answer is bounded too (three minutes of WAV, base64). */
const MUSIC_LINE_BYTES = 1024 * 1024;
const MUSIC_TOTAL_BYTES = 64 * 1024 * 1024;

/** The translation model Studio captions ask for (FL-641, owner decision 2026-10-29: M2M100 418M). */
export const TRANSLATE_MODEL_NAME = 'frameleaf-translate';

/** The worker cannot translate: no `/translate` route (an older worker), no runtime or no model. */
export class TranslationUnavailableError extends Error {}

/** A worker's `/translate` answer (machine-learning/frameleaf_ml/main.py). */
const translationResultSchema = z.object({
  model: z.string().max(128),
  translations: z.array(z.string().max(8192)).max(2000),
});

/** FL-847: the worker has no Library Assistant planner (no route, model, runtime or memory for one). */
export class AssistantPlannerUnavailableError extends Error {}

/** A worker's `/assistant/plan` answer (machine-learning/frameleaf_ml/main.py). Arguments are checked by the caller. */
const assistantPlanSchema = z.union([
  z.strictObject({
    tool: z.literal('search_library'),
    arguments: z.record(z.string(), z.unknown()),
    confidence: z.number().min(0).max(1),
  }),
  z.strictObject({ clarify: z.string().min(1).max(300) }),
]);
export type AssistantPlanAnswer = z.infer<typeof assistantPlanSchema>;
export type AssistantPlanRequest = {
  question: string;
  language: string;
  today: string;
  catalog: { people: string[]; pets: string[]; albums: string[]; tags: string[]; places: string[] };
  toolSchema: Record<string, unknown>;
};
const ASSISTANT_PLAN_BYTES = 64 * 1024;

/** A translation answer above this is not caption text. */
const TRANSLATION_TOTAL_BYTES = 16 * 1024 * 1024;

/** The speech clean-up model Studio's "Clean up voice" asks for (FL-637: DeepFilterNet3 on the CPU). */
export const VOICE_CLEANUP_MODEL_NAME = 'frameleaf-voice-cleanup';

/** The worker cannot clean up voices: no `/voice-cleanup` route (an older worker) or no model. */
export class VoiceCleanupUnavailableError extends Error {}

const VoiceNoiseSchema = z.enum(['wind', 'hum', 'background', 'echo']);

/** One line of a worker's `/voice-cleanup` stream (machine-learning/frameleaf_ml/main.py). */
export const voiceCleanupStreamItemSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('progress'),
    done: z.int().min(0).max(1e8),
    total: z.int().min(1).max(1e8),
  }),
  z.object({
    type: z.literal('analysis'),
    noises: z.array(VoiceNoiseSchema).max(4),
    humHz: z.union([z.literal(50), z.literal(60)]).nullable(),
  }),
  z.object({
    type: z.literal('info'),
    sampleRate: z.literal(48_000),
    seconds: z.number().min(0).max(1200),
  }),
  z.object({ type: z.literal('audio'), data: z.string().max(1024 * 1024) }),
  z.object({ type: z.literal('done') }),
  z.object({ type: z.literal('error'), message: z.string().max(512) }),
]);
export type VoiceCleanupAnalysis = { noises: Array<z.infer<typeof VoiceNoiseSchema>>; humHz: 50 | 60 | null };

/** Ten minutes and two seconds of 48 kHz mono 16-bit WAV, as base64, bounds a clean-up answer. */
const VOICE_LINE_BYTES = 1024 * 1024;
const VOICE_TOTAL_BYTES = 80 * 1024 * 1024;

/** FL-639: the worker cannot cut out a subject: no `/subject-matte` route (an older worker) or no pinned model. */
export class CutoutUnavailableError extends Error {}
/** The worker could not follow the subject, in words a person can read (no subject on the first frame). */
export class CutoutWorkerError extends Error {}

/** The model the cut-out asks for: the pinned Florence-2 + SAM2.1 snapshots photo masks use. */
export const SUBJECT_MATTE_MODEL_NAME = 'frameleaf-florence2-sam2.1';

/** One line of a worker's `/subject-matte` stream (machine-learning/frameleaf_ml/main.py). */
export const subjectMatteStreamItemSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('progress'),
    done: z.int().min(0).max(1e6),
    total: z.int().min(1).max(1e6),
    seedBox: z.array(z.number()).length(4).optional(),
  }),
  z.object({ type: z.literal('frame'), index: z.int().min(0).max(1e6), png: z.string().max(1024 * 1024) }),
  z.object({ type: z.literal('done') }),
  z.object({ type: z.literal('error'), message: z.string().max(512) }),
]);

const SUBJECT_MATTE_LINE_BYTES = 1024 * 1024 + 256;
const SUBJECT_MATTE_TOTAL_BYTES = 128 * 1024 * 1024;

export type SubjectMatteOptions = {
  seedKind: 'face' | 'subject';
  seedBox: [number, number, number, number] | null;
  points: Array<{ frame: number; x: number; y: number; label: 0 | 1 }>;
  matteWidth: number;
  matteHeight: number;
};

/** The inpainting model the Clean Up Remove fill asks for: LaMa big-lama on the ML worker (owner decision 2026-10-08). */
export const INPAINT_MODEL_NAME = 'frameleaf-inpaint';

/** No local worker can fill an area: ML is off, remote-only, or its worker cannot get the inpainting model. */
export class InpaintUnavailableError extends Error {}
/** FL-871: no instance-local worker can make generative edits now; `reason` is the worker's own when it gave one. */
export class GenerativeEditUnavailableError extends Error {
  constructor(
    message: string,
    readonly reason: string | null = null,
  ) {
    super(message);
  }
}

/** FL-871: one generative edit for the worker's `POST /generative-edit` (FL-823). Pictures are PNGs. */
export type GenerativeEditRequest = {
  params: Record<string, unknown>;
  image: Buffer;
  mask?: Buffer;
  reference?: Buffer;
  referenceMask?: Buffer;
};
export type GenerativeEditResult = { png: Buffer; width: number; height: number; seed: number; model: string };
/** The worker's report for the `generative-edit` task in `/capabilities`. */
export type GenerativeEditStatus = { available: boolean; reason: string | null };

// The first edit downloads the 33 GB model before it generates; a 16 GB card then takes minutes at 4 megapixels.
const GENERATIVE_EDIT_DEADLINE_MS = 60 * 60 * 1000;
// A whole-photo edit comes back at the photo's size: at most 8,192 pixels a side as an RGB PNG.
// ponytail: JSON + base64 costs a few copies of this in memory; a raw image/png answer is the upgrade if it bites.
const GENERATIVE_EDIT_MAX_RESPONSE_BYTES = 256 * 1024 * 1024;

/** FL-923: the worker task that finds the prints on a flatbed scan. It is plain image processing: no model file. */
export const SCAN_SPLIT_MODEL_NAME = 'frameleaf-scan-split';

/** FL-923: no local worker can look for prints: ML is off, remote-only, or its worker is older than the task. */
export class ScanSplitUnavailableError extends Error {}

/** FL-923: one print found on a scan, its corners in the pixels of the image that was sent. */
export type ScanSplitPrint = { quad: [number, number][]; rotation: number; confidence: number };

/** FL-863: the local worker can't score eyes now (an older worker without the route, or no landmark model). */
export class EyeScoresUnavailableError extends Error {}

export class RestorationWorkerError extends Error {
  constructor(
    readonly code: RestorationWorkerErrorCode | 'unreachable' | 'protocol-error',
    readonly status: number | null,
    message: string,
    readonly modelId: string | null = null,
  ) {
    super(message);
    this.name = 'RestorationWorkerError';
  }
}

/** The worker answered that it lacks the library this model needs (FL-676); it will never run the model. */
export class MachineLearningModelRuntimeUnavailableError extends Error {}

/** The worker refused a person's own Hugging Face search model; the message is written for them. */
export class CustomClipModelRefusedError extends Error {}

/**
 * The worker would not produce under the model identity it was sent (`/predict-bound` → 409
 * `model_identity_unavailable`): its own build is not the runtime revision that identity names, or it does
 * not hold exactly those model files.
 */
export class MachineLearningBindingRefusedError extends Error {}

/** No answer from the worker at all (refused, reset or dropped connection), as opposed to an error it returned. */
export class MachineLearningTransportError extends Error {}

/** How long a worker's "can't run this model" answer is trusted before the model is asked for again. */
export const MODEL_RUNTIME_UNAVAILABLE_TTL_MS = 10 * 60 * 1000;
/** Maximum images sent in a single `/predict-batch` request (matches `MAX_PREDICT_BATCH_IMAGES` in ML). */
const MAX_PREDICT_BATCH_IMAGES = 16;
/** Maximum text prompts sent in a single `/predict-text-batch` request. */
const MAX_PREDICT_BATCH_TEXTS = 64;

/** Internal sentinel thrown when a worker answers 503 `ml_worker_busy` so callers defer in their own queue context. */
class MlWorkerBusyError extends Error {
  constructor() {
    super('Machine learning worker is busy; try again shortly');
    this.name = 'MlWorkerBusyError';
  }
}

/** Fast single-image tasks eligible for same-image cross-task `/predict` coalescing. */
const COALESCEABLE_IMAGE_TASKS: ReadonlySet<string> = new Set([
  ModelTask.SEARCH,
  ModelTask.FACIAL_RECOGNITION,
  ModelTask.OCR,
  ModelTask.NSFW_DETECTION,
  ModelTask.PET_RECOGNITION,
]);

type CoalesceMeta = {
  selection: MlSelection;
  config: MachineLearningRequest;
};

const endpointCoalesceKey = (endpoint: MlEndpoint): string =>
  JSON.stringify([endpoint.url, endpoint.authToken ?? null]);

const combineAbortSignals = (a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined => {
  if (!a) return b;
  if (!b) return a;
  return AbortSignal.any([a, b]);
};

const extractCoalesceMetadata = (
  config: MachineLearningRequest,
): { taskKey: string; clipModelName: string | null } | null => {
  const keys = Object.keys(config);
  if (keys.length !== 1) return null;
  const taskKey = keys[0];
  if (!COALESCEABLE_IMAGE_TASKS.has(taskKey)) return null;

  let clipModelName: string | null = null;
  if (taskKey === ModelTask.SEARCH) {
    const taskEntry = (config as Record<string, unknown>)[ModelTask.SEARCH];
    if (taskEntry && typeof taskEntry === 'object' && !Array.isArray(taskEntry)) {
      const typeKeys = Object.keys(taskEntry);
      if (typeKeys.length === 1 && typeKeys[0] === ModelType.VISUAL) {
        const visual = (taskEntry as Record<string, unknown>)[ModelType.VISUAL];
        if (
          visual &&
          typeof visual === 'object' &&
          !Array.isArray(visual) &&
          Object.keys(visual).length === 1 &&
          typeof (visual as { modelName?: unknown }).modelName === 'string' &&
          (visual as { modelName: string }).modelName.length > 0
        ) {
          clipModelName = (visual as { modelName: string }).modelName;
        }
      }
    }
  }
  return { taskKey, clipModelName };
};
const clipBatchResponseSchema = z.object({
  results: z.array(
    z.object({
      [ModelTask.SEARCH]: z.string(),
      imageHeight: z.number(),
      imageWidth: z.number(),
    }),
  ),
});
/** Up to this many claims, a description job whose worker dropped the connection waits instead of failing. */
const TRANSPORT_DEFERRAL_ATTEMPTS = 4;

/** undici's errors for a refused, reset or dropped connection (before or while the answer arrives). */
const isConnectionFailure = (error: unknown) =>
  error instanceof TypeError && (error.message === 'fetch failed' || error.message === 'terminated');

const readDetail = (body: string): unknown => {
  try {
    return (JSON.parse(body) as { detail?: unknown } | null)?.detail;
  } catch {
    return undefined;
  }
};

/**
 * FL-1825: the model download key goes over https, or over http only to the bundled container, the loopback
 * address or a private network address, never in plain text across the internet.
 */
const keyMayTravelTo = (url: string) => {
  const parsed = URL.parse(url);
  if (!parsed || parsed.username || parsed.password) {
    return false;
  }
  if (parsed.protocol === 'https:') {
    return true;
  }
  const host = parsed.hostname.replaceAll(/^\[|\]$/g, '');
  if (parsed.protocol !== 'http:') {
    return false;
  }
  if (['frameleaf-machine-learning', 'immich-machine-learning', 'localhost', '127.0.0.1', '::1'].includes(host)) {
    return true;
  }
  // Private ranges only for an IPv4 literal: a name such as 10.ml.example.com can resolve anywhere.
  if (isIPv4(host)) {
    return /^10\./.test(host) || /^192\.168\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host);
  }
  // A single-label name (a container or a host on the home network), never a dotted name or an IPv6 literal.
  return !host.includes('.') && !host.includes(':');
};

/** The same URL and credentials; endpoints are compared by value, never by object identity. */
export const sameEndpoint = (a: MlEndpoint | null, b: MlEndpoint | null) =>
  !!a && !!b && a.url === b.url && (a.authToken ?? null) === (b.authToken ?? null);

@Injectable()
export class MachineLearningRepository implements RestorationInference, OnModuleDestroy {
  private _config?: MachineLearningConfig;
  private desktopPoolSelector: DesktopPoolSelector | null = null;
  /** Destination and admitted key → the equivalent key that destination's AI last answered under. */
  private servedIdentity = new Map<string, string>();
  /** FL-159: the Frameleaf Cloud check, registered by the cloud processing service. */
  private cloudProber: CloudMlProber | null = null;
  private probeCache = new Map<
    string,
    { authToken?: string; authorityIdentity?: string; hardwareChecked: boolean; probe: MlEndpointProbe }
  >();
  private probesInFlight = new Map<string, Promise<MlEndpointProbe>>();
  /** `${endpoint url}\n${model}` -> when the worker's "this container can't run it" answer expires. */
  private modelsWithoutRuntime = new Map<string, number>();
  /** Endpoint URL -> when a worker's 404/405 for `/predict-batch` expires before probing again. */
  private batchUnsupported = new Map<string, number>();
  /** Endpoint URL -> when a worker's 404/405 for `/predict-text-batch` expires before probing again. */
  private textBatchUnsupported = new Map<string, number>();
  private modelDownloadKey: string | null = null;
  private readonly coalescer = new MlRequestCoalescer<CoalesceMeta>(
    {
      canBatchClip: (_endpointKey, sample) => !this.isBatchUnsupported(sample.selection.endpoint.url),
      executeSingle: (item) => this.executeCoalescedSingle(item),
      executeSameImageBatch: (imagePath, items) => this.executeCoalescedSameImageBatch(imagePath, items),
      executeClipBatch: (modelName, items) => this.executeCoalescedClipBatch(modelName, items),
    },
    { maxClipBatchSize: MAX_PREDICT_BATCH_IMAGES },
  );

  private get config(): MachineLearningConfig {
    if (!this._config) {
      throw new Error('Machine learning repository not been setup');
    }

    return this._config;
  }

  constructor(
    private logger: LoggingRepository,
    private authority?: MlDestinationRepository,
    private configRepo?: ConfigRepository,
    private metadataRepo?: SystemMetadataRepository,
    private clipIndex?: DesktopClipIndexRepository,
  ) {
    this.logger.setContext(MachineLearningRepository.name);
  }

  private async authorize(endpoint: MlEndpoint) {
    await endpoint.assertAuthority?.();
    return this.authority?.assertEndpointAuthority(endpoint);
  }

  setup(config: MachineLearningConfig) {
    this._config = config;
    this.probeCache.clear();
  }

  onModuleDestroy() {
    this.coalescer.clear();
  }

  private isBatchUnsupported(url: string): boolean {
    const unsupportedUntil = this.batchUnsupported.get(url);
    return unsupportedUntil !== undefined && unsupportedUntil > Date.now();
  }

  private markBatchUnsupported(url: string): void {
    if (this.batchUnsupported.size >= 256) this.batchUnsupported.clear();
    this.batchUnsupported.set(url, Date.now() + MODEL_RUNTIME_UNAVAILABLE_TTL_MS);
  }

  /** The deployment's own ML URLs from the admin configuration; these back `local` destinations. */
  getLocalUrls(): string[] {
    return [...this.config.urls];
  }

  /** Only the bundled or loopback worker can supply diagnostics for this server's log. */
  async readBundledWorkerLogs(since: string): Promise<string | undefined> {
    const authToken = process.env.FRAMELEAF_ML_AUTH_TOKEN?.trim();
    const endpoint = this.getLocalUrls()
      .map((url) => URL.parse(url))
      .find(
        (url) =>
          url &&
          (url.protocol === 'https:' || (!authToken && url.protocol === 'http:')) &&
          !url.username &&
          !url.password &&
          ['frameleaf-machine-learning', 'immich-machine-learning', '127.0.0.1', '[::1]', 'localhost'].includes(
            url.hostname,
          ),
      );
    if (!endpoint) return;
    const url = new URL(endpoint.origin);
    url.pathname = `${endpoint.pathname.replace(/\/$/u, '')}/logs`;
    url.searchParams.set('since', since);
    const { response, body } = await fetchJobText(
      url,
      {
        redirect: 'error',
        headers: this.authHeaders({ url: endpoint.origin, authToken }),
      },
      3000,
      64 * 1024 ** 2,
    );
    return response.ok ? body : undefined;
  }

  getClipModelName(): string | undefined {
    return this.config.clip?.modelName;
  }

  async semanticMask(
    selection: MlSelection | null,
    canvas: Buffer,
    target: 'subject' | 'sky',
    signal?: AbortSignal,
  ): Promise<Buffer> {
    if (selection?.desktopTask) {
      const raw = await selection.desktopTask({
        workload: 'semantic-mask',
        modelName: 'frameleaf-florence2-sam2.1',
        input: canvas,
        config: { target },
        runtimeOptions: { prompt: target },
        priority: 10,
      });
      const candidate =
        typeof raw === 'object' && raw !== null && 'semantic-mask' in raw
          ? (raw as Record<string, unknown>)['semantic-mask']
          : raw;
      const parsed = z
        .object({
          base64: z.string().min(1).optional(),
          png: z
            .string()
            .max(6 * 1024 * 1024)
            .regex(/^[A-Za-z0-9+/]+={0,2}$/)
            .optional(),
        })
        .parse(candidate);
      const encoded = parsed.base64 ?? parsed.png;
      if (!encoded) throw new Error('Desktop semantic mask result is empty');
      return Buffer.from(encoded, 'base64');
    }
    return this.semanticMaskLocal(canvas, target, signal);
  }

  /** Semantic proposals are instance-local only, independent of Cloud destinations and routing. */
  async semanticMaskLocal(canvas: Buffer, target: 'subject' | 'sky', signal?: AbortSignal): Promise<Buffer> {
    if (!this.config.enabled) throw new Error('Local machine learning is disabled');
    const url = this.getLocalUrls()[0];
    if (this.configRepo && this.metadataRepo) {
      const current = await readConfig({
        configRepo: this.configRepo,
        metadataRepo: this.metadataRepo,
        logger: this.logger,
      });
      if (!current.machineLearning.enabled || !current.machineLearning.urls.includes(url)) throw recoveryMlRefusal();
    }
    await this.authorize({ url });
    if (!url || url === FRAMELEAF_CLOUD_ENDPOINT.url) throw new Error('Configure a local semantic mask worker');
    const endpoint = new URL('predict', url.endsWith('/') ? url : `${url}/`);
    if (!['http:', 'https:'].includes(endpoint.protocol) || /(^|\.)frameleaf\.(app|cloud)$/i.test(endpoint.hostname))
      throw new Error('Semantic masks require an instance-local worker');
    const form = new FormData();
    form.append(
      'entries',
      JSON.stringify({
        'semantic-mask': { visual: { modelName: 'frameleaf-florence2-sam2.1', options: { target } } },
      }),
    );
    form.append('image', new Blob([new Uint8Array(canvas)]));
    const deadline = AbortSignal.timeout(120_000);
    const response = await fetch(endpoint, {
      method: 'POST',
      body: form,
      redirect: 'error',
      signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
    });
    if (!response.ok) throw new Error(`Local semantic mask worker unavailable (${response.status})`);
    // Bound the streamed response before JSON/base64 allocation; never include media or model text in errors.
    const reader = response.body?.getReader();
    if (!reader) throw new Error('Empty local semantic mask result');
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 8 * 1024 * 1024) throw new Error('Local semantic mask result is too large');
        chunks.push(value);
      }
    } finally {
      await reader.cancel();
    }
    const result = z
      .object({
        'semantic-mask': z.object({
          png: z
            .string()
            .max(6 * 1024 * 1024)
            .regex(/^[A-Za-z0-9+/]+={0,2}$/),
          coordinates: z.literal('sensor-active'),
          width: z.int().min(1).max(2048),
          height: z.int().min(1).max(2048),
        }),
      })
      .parse(JSON.parse(Buffer.concat(chunks).toString()));
    await this.authorize({ url });
    return Buffer.from(result['semantic-mask'].png, 'base64');
  }

  async faceEyeScores(
    selection: MlSelection | null,
    imagePath: string,
    boxes: Array<[number, number, number, number]>,
    signal?: AbortSignal,
  ): Promise<Array<{ eyesOpen: number | null; eyeSharpness: number | null }>> {
    if (selection?.desktopTask) {
      const raw = await selection.desktopTask({
        workload: 'face-eye-score',
        modelName: 'buffalo_l-landmarks',
        input: { imagePath },
        config: { boxes },
        runtimeOptions: { computeEyeScore: true },
      });
      const score = z.number().min(0).max(1).nullable();
      const { faces } = z
        .object({ faces: z.array(z.object({ eyesOpen: score, eyeSharpness: score })).length(boxes.length) })
        .parse(raw);
      return faces;
    }
    return this.faceEyeScoresLocal(imagePath, boxes, signal);
  }

  /**
   * FL-863: eyes open and eye sharpness for faces already found, from their boxes in `imagePath`'s pixels.
   * Always the instance-local worker (`POST /face-eye-scores`): the landmark step takes a few milliseconds a
   * face, and Desktop and Cloud face producers don't serve it. A worker without the route (404) or without
   * the landmark model (503) surfaces as `EyeScoresUnavailableError`.
   */
  /** Whether an instance-local ML worker is configured to run eye-score landmarks. */
  hasLocalEyeScoreWorker(): boolean {
    if (!this.config.enabled) return false;
    const url = this.getLocalUrls()[0];
    if (!url || url === FRAMELEAF_CLOUD_ENDPOINT.url) return false;
    const endpoint = URL.parse('face-eye-scores', url.endsWith('/') ? url : `${url}/`);
    if (!endpoint) return false;
    return ['http:', 'https:'].includes(endpoint.protocol) && !/(^|\.)frameleaf\.(app|cloud)$/i.test(endpoint.hostname);
  }

  async faceEyeScoresLocal(
    imagePath: string,
    boxes: Array<[number, number, number, number]>,
    signal?: AbortSignal,
  ): Promise<Array<{ eyesOpen: number | null; eyeSharpness: number | null }>> {
    if (!this.config.enabled) throw new EyeScoresUnavailableError('Local machine learning is disabled');
    const url = this.getLocalUrls()[0];
    if (!url || url === FRAMELEAF_CLOUD_ENDPOINT.url) throw new EyeScoresUnavailableError('No local worker');
    await this.authorize({ url });
    const endpoint = new URL('face-eye-scores', url.endsWith('/') ? url : `${url}/`);
    if (!['http:', 'https:'].includes(endpoint.protocol) || /(^|\.)frameleaf\.(app|cloud)$/i.test(endpoint.hostname))
      throw new EyeScoresUnavailableError('Eye scores require an instance-local worker');
    const form = new FormData();
    form.append('boxes', JSON.stringify(boxes));
    form.append('image', await openAsBlob(imagePath));
    const deadline = AbortSignal.timeout(60_000);
    const response = await fetch(endpoint, {
      method: 'POST',
      body: form,
      redirect: 'error',
      headers: this.authHeaders({ url, authToken: process.env.FRAMELEAF_ML_AUTH_TOKEN?.trim() }),
      signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
    });
    if (!response.ok) {
      if ([404, 422, 501, 503].includes(response.status))
        throw new EyeScoresUnavailableError(`Local eye scores unavailable (${response.status})`);
      throw new Error(`Local eye scores failed (${response.status})`);
    }
    const score = z.number().min(0).max(1).nullable();
    const { faces } = z
      .object({ faces: z.array(z.object({ eyesOpen: score, eyeSharpness: score })).length(boxes.length) })
      .parse(await response.json());
    return faces;
  }

  async inpaint(selection: MlSelection | null, image: Buffer, mask: Buffer, signal?: AbortSignal): Promise<Buffer> {
    if (selection?.desktopTask) {
      const raw = await selection.desktopTask({
        workload: 'inpaint',
        modelName: INPAINT_MODEL_NAME,
        input: { text: JSON.stringify({ image: image.toString('base64'), mask: mask.toString('base64') }) },
        priority: 10,
      });
      const candidate =
        typeof raw === 'object' && raw !== null && 'inpaint' in raw ? (raw as Record<string, unknown>).inpaint : raw;
      const parsed = z
        .object({
          base64: z.string().min(1).optional(),
          png: z
            .string()
            .max(18 * 1024 * 1024)
            .regex(/^[A-Za-z0-9+/]+={0,2}$/)
            .optional(),
        })
        .parse(candidate);
      const encoded = parsed.base64 ?? parsed.png;
      if (!encoded) throw new Error('Desktop inpainting result is empty');
      return Buffer.from(encoded, 'base64');
    }
    return this.inpaintLocal(image, mask, signal);
  }

  /**
   * Clean Up Remove (native API): ask the instance-local ML worker to fill the masked part of `image`.
   * `image` is an RGB PNG of the area with surrounding context; `mask` a greyscale PNG of the same size,
   * white where content is removed. The worker answers `{ inpaint: { png, width, height } }` with an RGB
   * PNG of the same size. The worker serves it with LaMa (big-lama), fetched from the model source on first
   * use; a worker that cannot get the model answers 503 and an older one 422, which surface as
   * `InpaintUnavailableError`.
   */
  async inpaintLocal(image: Buffer, mask: Buffer, signal?: AbortSignal): Promise<Buffer> {
    if (!this.config.enabled) throw new InpaintUnavailableError('Local machine learning is disabled');
    const url = this.getLocalUrls()[0];
    if (this.configRepo && this.metadataRepo) {
      const current = await readConfig({
        configRepo: this.configRepo,
        metadataRepo: this.metadataRepo,
        logger: this.logger,
      });
      if (!current.machineLearning.enabled || !current.machineLearning.urls.includes(url)) throw recoveryMlRefusal();
    }
    await this.authorize({ url });
    if (!url || url === FRAMELEAF_CLOUD_ENDPOINT.url) throw new InpaintUnavailableError('No local inpainting worker');
    const endpoint = new URL('predict', url.endsWith('/') ? url : `${url}/`);
    if (!['http:', 'https:'].includes(endpoint.protocol) || /(^|\.)frameleaf\.(app|cloud)$/i.test(endpoint.hostname))
      throw new InpaintUnavailableError('Inpainting requires an instance-local worker');
    const form = new FormData();
    form.append('entries', JSON.stringify({ inpaint: { visual: { modelName: INPAINT_MODEL_NAME, options: {} } } }));
    form.append('image', new Blob([new Uint8Array(image)]));
    form.append('mask', new Blob([new Uint8Array(mask)]));
    const deadline = AbortSignal.timeout(120_000);
    const response = await fetch(endpoint, {
      method: 'POST',
      body: form,
      // the bundled worker's auth and, from FL-1825, the model download key (the inpaint model downloads too)
      headers: this.authHeaders({ url, authToken: process.env.FRAMELEAF_ML_AUTH_TOKEN?.trim() }),
      redirect: 'error',
      signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
    });
    if (!response.ok) {
      // an unknown task (422), a missing model (503) or no such route (404): nothing can fill today
      if ([404, 422, 501, 503].includes(response.status))
        throw new InpaintUnavailableError(`Local inpainting worker unavailable (${response.status})`);
      throw new Error(`Local inpainting worker failed (${response.status})`);
    }
    // Bound the streamed response before JSON/base64 allocation; never include media in errors.
    const reader = response.body?.getReader();
    if (!reader) throw new Error('Empty local inpainting result');
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 24 * 1024 * 1024) throw new Error('Local inpainting result is too large');
        chunks.push(value);
      }
    } finally {
      await reader.cancel();
    }
    const result = z
      .object({
        inpaint: z.object({
          png: z
            .string()
            .max(18 * 1024 * 1024)
            .regex(/^[A-Za-z0-9+/]+={0,2}$/),
          width: z.int().min(1).max(4096),
          height: z.int().min(1).max(4096),
        }),
      })
      .parse(JSON.parse(Buffer.concat(chunks).toString()));
    await this.authorize({ url });
    return Buffer.from(result.inpaint.png, 'base64');
  }

  async scanSplit(
    selection: MlSelection | null,
    image: Buffer,
    signal?: AbortSignal,
  ): Promise<{ prints: ScanSplitPrint[]; width: number; height: number }> {
    if (selection?.desktopTask) {
      const raw = await selection.desktopTask({
        workload: 'scan-split',
        modelName: 'scan-split',
        input: image,
        priority: 10,
      });
      const point = z.tuple([z.number(), z.number()]);
      const result = z
        .object({
          'scan-split': z
            .array(
              z.object({
                quad: z.array(point).length(4),
                rotation: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]),
                confidence: z.number().min(0).max(1),
              }),
            )
            .max(50),
          imageWidth: z.int().min(1),
          imageHeight: z.int().min(1),
        })
        .parse(raw);
      return { prints: result['scan-split'], width: result.imageWidth, height: result.imageHeight };
    }
    return this.scanSplitLocal(image, signal);
  }

  /**
   * FL-923: ask the instance-local ML worker where the prints lie on a flatbed scan. `image` is an upright
   * JPEG or PNG of the scan; the worker answers `{ "scan-split": [{ quad, rotation, confidence }], imageWidth,
   * imageHeight }` with each quad's corners (top-left, top-right, bottom-right, bottom-left) in that image's
   * pixels. The task needs no model, so only a worker that is off, remote or older than the task (422) is
   * unavailable, which surfaces as `ScanSplitUnavailableError`.
   */
  async scanSplitLocal(
    image: Buffer,
    signal?: AbortSignal,
  ): Promise<{ prints: ScanSplitPrint[]; width: number; height: number }> {
    if (!this.config.enabled) throw new ScanSplitUnavailableError('Local machine learning is disabled');
    const url = this.getLocalUrls()[0];
    if (!url || url === FRAMELEAF_CLOUD_ENDPOINT.url) throw new ScanSplitUnavailableError('No local worker');
    await this.authorize({ url });
    const endpoint = new URL('predict', url.endsWith('/') ? url : `${url}/`);
    if (!['http:', 'https:'].includes(endpoint.protocol) || /(^|\.)frameleaf\.(app|cloud)$/i.test(endpoint.hostname))
      throw new ScanSplitUnavailableError('Splitting a scan requires an instance-local worker');
    const form = new FormData();
    form.append(
      'entries',
      JSON.stringify({ 'scan-split': { visual: { modelName: SCAN_SPLIT_MODEL_NAME, options: {} } } }),
    );
    form.append('image', new Blob([new Uint8Array(image)]));
    const deadline = AbortSignal.timeout(60_000);
    const response = await fetch(endpoint, {
      method: 'POST',
      body: form,
      redirect: 'error',
      headers: this.authHeaders({ url, authToken: process.env.FRAMELEAF_ML_AUTH_TOKEN?.trim() }),
      signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
    });
    if (!response.ok) {
      // an unknown task (422), no such route (404) or a worker that is starting (503): nothing can look today
      if ([404, 422, 501, 503].includes(response.status))
        throw new ScanSplitUnavailableError(`Local scan splitting unavailable (${response.status})`);
      throw new Error(`Local scan splitting failed (${response.status})`);
    }
    const point = z.tuple([z.number(), z.number()]);
    const result = z
      .object({
        'scan-split': z
          .array(
            z.object({
              quad: z.array(point).length(4),
              rotation: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]),
              confidence: z.number().min(0).max(1),
            }),
          )
          .max(50),
        imageWidth: z.int().min(1),
        imageHeight: z.int().min(1),
      })
      .parse(await response.json());
    return { prints: result['scan-split'], width: result.imageWidth, height: result.imageHeight };
  }

  /**
   * Studio captions (protocol 15.1): send one clip's audio, a 16 kHz mono 16-bit PCM WAV at `wavPath`, to
   * exactly the admitted local or LAN destination and read its `/transcribe` stream. `onSegment` is
   * called as each segment arrives, so the caller can report progress; aborting `signal` closes the
   * connection, which stops the worker at its next segment. Answers the stream's `info` and segments.
   */
  async transcriptionIdentity(
    selection: MlSelection,
    modelName: string = TRANSCRIBE_MODEL_NAME,
  ): Promise<{ model: string; fingerprint: string }> {
    if (selection.endpoint.cloud) throw new TranscriptionUnavailableError('Speech requires a local or LAN worker');
    if (selection.desktopTask) {
      const resolvedModel = modelName || 'whisper-small';
      return {
        model: resolvedModel,
        fingerprint: createHash('sha256').update(`desktop-v3:${resolvedModel}`).digest('hex'),
      };
    }
    await this.authorize(selection.endpoint);
    const response = await fetch(new URL('transcribe/info', selection.endpoint.url), {
      headers: this.authHeaders(selection.endpoint),
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new TranscriptionUnavailableError('The worker cannot report its speech model');
    }
    const identity = z
      .object({ model: z.string().max(128), fingerprint: z.string().regex(/^[a-f0-9]{64}$/) })
      .parse(await this.readDiagnosticJson(response));
    await this.authorize(selection.endpoint);
    return identity;
  }

  async transcribe(
    selection: MlSelection,
    wavPath: string,
    options: { language: string | null; modelName?: string },
    signal: AbortSignal,
    onSegment: (segment: TranscriptSegment) => void,
  ): Promise<{ info: TranscriptInfo; segments: TranscriptSegment[] }> {
    if (selection.endpoint.cloud) {
      throw new CloudJobsUnavailableError(selection.workload);
    }
    if (selection.desktopTask) {
      const started = Date.now();
      const { size: bytesSent } = await stat(wavPath);
      let outcome: MlUsage['outcome'] = 'failure';
      const desktopModel = options.modelName ?? 'whisper-small';
      try {
        const raw = await selection.desktopTask({
          workload: 'speech-transcribe',
          modelName: desktopModel,
          input: { filePath: wavPath, mimeType: 'audio/wav' },
          runtimeOptions: {
            wordTimestamps: true,
            ...(options.language ? { language: options.language } : {}),
          },
          timeoutMs: 600_000,
        });
        const parsed = z
          .object({
            info: z.object({
              type: z.literal('info').default('info'),
              model: z.string().max(128),
              fingerprint: z
                .string()
                .regex(/^[a-f0-9]{64}$/)
                .optional(),
              language: z.string().max(16),
              languageProbability: z.number().min(0).max(1),
              duration: z.number().min(0).max(1e6),
            }),
            segments: z.array(
              z.object({
                type: z.literal('segment').default('segment'),
                start: z.number().min(0).max(1e6),
                end: z.number().min(0).max(1e6),
                text: z.string().max(4096),
                words: z.array(transcriptWordSchema).max(2048),
              }),
            ),
          })
          .parse(raw);
        for (const segment of parsed.segments) {
          onSegment(segment);
        }
        outcome = 'success';
        return parsed;
      } finally {
        selection.record({
          bytesSent,
          bytesReceived: 0,
          durationMs: Date.now() - started,
          outcome,
        });
      }
    }
    const started = Date.now();
    const { size: bytesSent } = await stat(wavPath);
    let bytesReceived = 0;
    const record = (outcome: MlUsage['outcome']) =>
      selection.record({ bytesSent, bytesReceived, durationMs: Date.now() - started, outcome });
    const form = new FormData();
    const entryOptions = { wordTimestamps: true, ...(options.language && { language: options.language }) };
    form.append(
      'entries',
      JSON.stringify({ transcribe: { audio: { modelName: TRANSCRIBE_MODEL_NAME, options: entryOptions } } }),
    );
    form.append('audio', await openAsBlob(wavPath, { type: 'audio/wav' }), 'audio.wav');

    let info: TranscriptInfo | undefined;
    const segments: TranscriptSegment[] = [];
    try {
      await this.authorize(selection.endpoint);
      const response = await fetch(new URL('transcribe', selection.endpoint.url), {
        method: 'POST',
        headers: this.authHeaders(selection.endpoint),
        body: form,
        redirect: 'error',
        signal,
      });
      if (!response.ok) {
        if (response.status === 503) await this.checkWorkerCapacity(response);
        else await response.body?.cancel();
        // no such route (404), an older worker that does not know the task (422), no runtime or model (503)
        if ([404, 422, 501, 503].includes(response.status)) {
          throw new TranscriptionUnavailableError(`The worker cannot transcribe (${response.status})`);
        }
        throw new Error(`The transcription worker answered ${response.status}`);
      }
      const reader = response.body?.getReader();
      if (!reader) {
        throw new Error('The transcription worker sent no answer');
      }
      let pending = Buffer.alloc(0);
      let finished = false;
      const handle = (line: Buffer) => {
        if (line.length > TRANSCRIPT_LINE_BYTES) throw new Error('A transcript line is too long');
        if (line.length === 0) {
          return;
        }
        const item = transcriptStreamItemSchema.parse(JSON.parse(line.toString('utf8')));
        switch (item.type) {
          case 'info': {
            info ??= item;

            break;
          }
          case 'segment': {
            if (!info) throw new Error('The transcription worker sent a segment before its info');
            segments.push(item);
            onSegment(item);

            break;
          }
          case 'error': {
            throw new Error(`The transcription worker failed: ${item.message}`);
          }
          default: {
            finished = true;
          }
        }
      };
      try {
        while (!finished) {
          const { done, value } = await reader.read();
          if (done) break;
          bytesReceived += value.byteLength;
          if (bytesReceived > TRANSCRIPT_TOTAL_BYTES) throw new Error('The transcript is too large');
          pending = Buffer.concat([pending, value]);
          let newline = pending.indexOf(10);
          while (newline !== -1 && !finished) {
            handle(pending.subarray(0, newline));
            pending = pending.subarray(newline + 1);
            newline = pending.indexOf(10);
          }
          if (pending.length > TRANSCRIPT_LINE_BYTES) throw new Error('A transcript line is too long');
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      if (!finished || !info) {
        throw new Error('The transcription worker stopped before it finished');
      }
      await this.authorize(selection.endpoint);
    } catch (error) {
      this.probeCache.delete(selection.endpoint.url);
      record('failure');
      throw error;
    }
    record('success');
    return { info, segments };
  }

  /**
   * Make a movie (FL-561): new music from `prompt` on the selected worker, written to `wavPath` as the
   * 16-bit mono WAV the worker sends. Only the prompt leaves this server. Progress is the worker's
   * decoder steps; aborting `signal` closes the connection, which stops the worker.
   */
  async generateMusic(
    selection: MlSelection,
    options: { prompt: string; durationSeconds: number; seed: number },
    wavPath: string,
    signal: AbortSignal,
    onProgress: (done: number, total: number) => void,
  ): Promise<{ seconds: number }> {
    if (selection.endpoint.cloud) {
      throw new CloudJobsUnavailableError(selection.workload);
    }
    if (selection.desktopTask) {
      const started = Date.now();
      let bytesReceived = 0;
      let outcome: MlUsage['outcome'] = 'failure';
      try {
        const raw = await selection.desktopTask({
          workload: 'music-gen',
          modelName: 'musicgen-small',
          input: {
            text: JSON.stringify({ prompt: options.prompt, duration: options.durationSeconds, seed: options.seed }),
          },
          priority: 10,
          timeoutMs: 600_000,
        });
        const parsed = z
          .object({
            base64: z.string().min(1),
            seconds: z.number().positive(),
          })
          .parse(raw);
        const bytes = Buffer.from(parsed.base64, 'base64');
        bytesReceived = bytes.length;
        const out = await open(wavPath, 'w');
        try {
          await out.writeFile(bytes);
        } finally {
          await out.close();
        }
        onProgress(1, 1);
        outcome = 'success';
        return { seconds: parsed.seconds };
      } finally {
        selection.record({ bytesSent: 0, bytesReceived, durationMs: Date.now() - started, outcome });
      }
    }
    const started = Date.now();
    let bytesReceived = 0;
    const record = (outcome: MlUsage['outcome']) =>
      selection.record({ bytesSent: 0, bytesReceived, durationMs: Date.now() - started, outcome });
    const form = new FormData();
    form.append(
      'entries',
      JSON.stringify({
        music: {
          audio: {
            modelName: MUSIC_MODEL_NAME,
            options: { prompt: options.prompt, duration: options.durationSeconds, seed: options.seed },
          },
        },
      }),
    );
    const file = await open(wavPath, 'w');
    let seconds: number | undefined;
    let finished = false;
    try {
      await this.authorize(selection.endpoint);
      const response = await fetch(new URL('music', selection.endpoint.url), {
        method: 'POST',
        headers: this.authHeaders(selection.endpoint),
        body: form,
        redirect: 'error',
        signal,
      });
      if (!response.ok) {
        if (response.status === 503) await this.checkWorkerCapacity(response);
        else await response.body?.cancel();
        // no such route (404), an older worker that does not know the task (422), no model (503)
        if ([404, 422, 501, 503].includes(response.status)) {
          throw new MusicUnavailableError(`The worker cannot make music (${response.status})`);
        }
        throw new Error(`The music worker answered ${response.status}`);
      }
      const reader = response.body?.getReader();
      if (!reader) {
        throw new Error('The music worker sent no answer');
      }
      let pending = Buffer.alloc(0);
      const handle = async (line: Buffer) => {
        if (line.length > MUSIC_LINE_BYTES * 2) throw new Error('A music line is too long');
        if (line.length === 0) {
          return;
        }
        const item = musicStreamItemSchema.parse(JSON.parse(line.toString('utf8')));
        switch (item.type) {
          case 'progress': {
            onProgress(item.done, item.total);
            break;
          }
          case 'info': {
            seconds = item.seconds;
            break;
          }
          case 'audio': {
            if (seconds === undefined) throw new Error('The music worker sent audio before its info');
            await file.write(Buffer.from(item.data, 'base64'));
            break;
          }
          case 'error': {
            throw new Error(`The music worker failed: ${item.message}`);
          }
          default: {
            finished = true;
          }
        }
      };
      try {
        while (!finished) {
          const { done, value } = await reader.read();
          if (done) break;
          bytesReceived += value.byteLength;
          if (bytesReceived > MUSIC_TOTAL_BYTES) throw new Error('The music is too large');
          pending = Buffer.concat([pending, value]);
          let newline = pending.indexOf(10);
          while (newline !== -1 && !finished) {
            await handle(pending.subarray(0, newline));
            pending = pending.subarray(newline + 1);
            newline = pending.indexOf(10);
          }
          if (pending.length > MUSIC_LINE_BYTES * 2) throw new Error('A music line is too long');
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      if (!finished || seconds === undefined) {
        throw new Error('The music worker stopped before it finished');
      }
    } catch (error) {
      if (!(error instanceof MusicUnavailableError)) {
        this.probeCache.delete(selection.endpoint.url);
      }
      record('failure');
      throw error;
    } finally {
      await file.close();
    }
    record('success');
    return { seconds };
  }

  /**
   * Studio captions in other languages (FL-641): send caption lines, as text only, to exactly the admitted
   * local or home-network worker and read one translation per line, in order. Nothing else of the project
   * leaves this server.
   */
  async translateCaptions(
    selection: MlSelection,
    options: { source: string; target: string; lines: readonly string[] },
    signal: AbortSignal,
  ): Promise<{ model: string; translations: string[] }> {
    if (selection.endpoint.cloud) {
      throw new CloudJobsUnavailableError(selection.workload);
    }
    if (selection.desktopTask) {
      const started = Date.now();
      const body = JSON.stringify({ source: options.source, target: options.target, lines: options.lines });
      let bytesReceived = 0;
      let outcome: MlUsage['outcome'] = 'failure';
      try {
        const raw = await selection.desktopTask({
          workload: 'speech-translate',
          modelName: 'm2m100-418m',
          input: { text: body },
          runtimeOptions: { language: options.source, targetLanguage: options.target },
          priority: 10,
        });
        const parsed = translationResultSchema.parse(raw);
        bytesReceived = Buffer.byteLength(JSON.stringify(parsed));
        outcome = 'success';
        return parsed;
      } finally {
        selection.record({
          bytesSent: Buffer.byteLength(body),
          bytesReceived,
          durationMs: Date.now() - started,
          outcome,
        });
      }
    }
    const started = Date.now();
    const body = JSON.stringify(options.lines);
    let bytesReceived = 0;
    const record = (outcome: MlUsage['outcome']) =>
      selection.record({
        bytesSent: Buffer.byteLength(body),
        bytesReceived,
        durationMs: Date.now() - started,
        outcome,
      });
    const form = new FormData();
    form.append(
      'entries',
      JSON.stringify({
        translate: {
          textual: { modelName: TRANSLATE_MODEL_NAME, options: { source: options.source, target: options.target } },
        },
      }),
    );
    form.append('lines', body);
    let result: z.infer<typeof translationResultSchema>;
    try {
      await this.authorize(selection.endpoint);
      const response = await fetch(new URL('translate', selection.endpoint.url), {
        method: 'POST',
        headers: this.authHeaders(selection.endpoint),
        body: form,
        redirect: 'error',
        signal,
      });
      if (!response.ok) {
        if (response.status === 503) await this.checkWorkerCapacity(response);
        else await response.body?.cancel();
        // no such route (404), an older worker that does not know the task (422), no runtime or model (503)
        if ([404, 422, 501, 503].includes(response.status)) {
          throw new TranslationUnavailableError(`The worker cannot translate (${response.status})`);
        }
        throw new Error(`The translation worker answered ${response.status}`);
      }
      // Bound the answer while it is read, before any JSON allocation.
      const reader = response.body?.getReader();
      if (!reader) throw new Error('The translation worker sent no answer');
      const chunks: Uint8Array[] = [];
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          bytesReceived += value.byteLength;
          if (bytesReceived > TRANSLATION_TOTAL_BYTES) throw new Error('The translation is too large');
          chunks.push(value);
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      result = translationResultSchema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      if (result.translations.length !== options.lines.length) {
        throw new Error('The translation worker did not answer every line');
      }
      await this.authorize(selection.endpoint);
    } catch (error) {
      if (!(error instanceof TranslationUnavailableError)) {
        this.probeCache.delete(selection.endpoint.url);
      }
      record('failure');
      throw error;
    }
    record('success');
    return result;
  }

  /**
   * Library Assistant (FL-847/FL-885): send one question and the names the person may see, as text only, to
   * the admitted local or home-network worker and read back one `search_library` tool call or a clarifying
   * question. No photo, path or id leaves this server.
   */
  async planAssistantSearch(
    selection: MlSelection,
    request: AssistantPlanRequest,
    signal: AbortSignal,
  ): Promise<AssistantPlanAnswer> {
    if (selection.endpoint.cloud) {
      throw new AssistantPlannerUnavailableError('The Library Assistant planner does not run in Frameleaf Cloud yet');
    }
    if (selection.desktopTask) {
      const body = JSON.stringify(request);
      const started = Date.now();
      let bytesReceived = 0;
      let outcome: MlUsage['outcome'] = 'failure';
      try {
        const raw = await selection.desktopTask({
          workload: 'assistant-plan',
          input: { text: body },
          priority: 10,
          timeoutMs: 30_000,
        });
        const parsed = assistantPlanSchema.parse(raw);
        bytesReceived = Buffer.byteLength(JSON.stringify(parsed));
        outcome = 'success';
        return parsed;
      } finally {
        selection.record({
          bytesSent: Buffer.byteLength(body),
          bytesReceived,
          durationMs: Date.now() - started,
          outcome,
        });
      }
    }
    const started = Date.now();
    const body = JSON.stringify(request);
    let bytesReceived = 0;
    const record = (outcome: MlUsage['outcome']) =>
      selection.record({
        bytesSent: Buffer.byteLength(body),
        bytesReceived,
        durationMs: Date.now() - started,
        outcome,
      });
    try {
      await this.authorize(selection.endpoint);
      const response = await fetch(new URL('assistant/plan', selection.endpoint.url), {
        method: 'POST',
        headers: { ...this.authHeaders(selection.endpoint), 'Content-Type': 'application/json' },
        body,
        redirect: 'error',
        signal,
      });
      if (!response.ok) {
        await response.body?.cancel();
        // no such route (an older worker), no planner model, runtime or memory, or a plan it could not make
        if ([404, 422, 501, 503].includes(response.status)) {
          throw new AssistantPlannerUnavailableError(`The worker cannot plan (${response.status})`);
        }
        throw new Error(`The planner worker answered ${response.status}`);
      }
      const text = await response.text();
      bytesReceived = Buffer.byteLength(text);
      if (bytesReceived > ASSISTANT_PLAN_BYTES) {
        throw new Error('The plan is too large');
      }
      const answer = assistantPlanSchema.parse(JSON.parse(text));
      record('success');
      return answer;
    } catch (error) {
      record('failure');
      throw error;
    }
  }

  /** Clean up voice (FL-637): what is in the sound of `wavPath` (48 kHz mono 16-bit WAV). */
  async analyzeVoice(selection: MlSelection, wavPath: string, signal: AbortSignal): Promise<VoiceCleanupAnalysis> {
    let analysis: VoiceCleanupAnalysis | undefined;
    await this.voiceCleanup(
      selection,
      wavPath,
      { mode: 'analyze' },
      null,
      signal,
      () => {},
      (found) => {
        analysis = found;
      },
    );
    if (!analysis) {
      throw new Error('The voice clean-up worker sent no analysis');
    }
    return analysis;
  }

  /**
   * Clean up voice (FL-637): the cleaned sound of `wavPath` (48 kHz mono 16-bit WAV), written to
   * `outPath` as the 48 kHz mono 16-bit WAV the worker sends. Progress is the worker's frames done;
   * aborting `signal` closes the connection, which stops the worker at its next run of the model.
   */
  async cleanVoice(
    selection: MlSelection,
    wavPath: string,
    options: { strength: string; noises: string[]; humHz: 50 | 60 | null },
    outPath: string,
    signal: AbortSignal,
    onProgress: (done: number, total: number) => void,
  ): Promise<{ seconds: number }> {
    const entryOptions = {
      mode: 'clean',
      strength: options.strength,
      noises: options.noises,
      ...(options.humHz && { humHz: options.humHz }),
    };
    const seconds = await this.voiceCleanup(selection, wavPath, entryOptions, outPath, signal, onProgress, () => {});
    if (seconds === undefined) {
      throw new Error('The voice clean-up worker sent no audio');
    }
    return { seconds };
  }

  private async voiceCleanup(
    selection: MlSelection,
    wavPath: string,
    options: Record<string, unknown>,
    outPath: string | null,
    signal: AbortSignal,
    onProgress: (done: number, total: number) => void,
    onAnalysis: (analysis: VoiceCleanupAnalysis) => void,
  ): Promise<number | undefined> {
    if (selection.endpoint.cloud) {
      throw new CloudJobsUnavailableError(selection.workload);
    }
    if (selection.desktopTask) {
      const started = Date.now();
      const { size: bytesSent } = await stat(wavPath);
      let bytesReceived = 0;
      let outcome: MlUsage['outcome'] = 'failure';
      try {
        const raw = await selection.desktopTask({
          workload: 'voice-cleanup',
          modelName: 'deepfilternet3',
          input: { filePath: wavPath, mimeType: 'audio/wav' },
          config: { options },
          priority: 10,
          timeoutMs: 600_000,
        });
        if (!outPath) {
          const parsed = z
            .object({
              noises: z.array(VoiceNoiseSchema).max(4),
              humHz: z.union([z.literal(50), z.literal(60)]).nullable(),
              seconds: z.number().min(0).optional(),
            })
            .parse(raw);
          onAnalysis({ noises: parsed.noises, humHz: parsed.humHz });
          bytesReceived = Buffer.byteLength(JSON.stringify(parsed));
          outcome = 'success';
          return parsed.seconds ?? 0;
        }
        const parsed = z
          .object({
            base64: z.string().min(1),
            seconds: z.number().positive(),
          })
          .parse(raw);
        const audioBytes = Buffer.from(parsed.base64, 'base64');
        bytesReceived = audioBytes.length;
        const out = await open(outPath, 'w');
        try {
          await out.writeFile(audioBytes);
        } finally {
          await out.close();
        }
        onProgress(1, 1);
        outcome = 'success';
        return parsed.seconds;
      } finally {
        selection.record({ bytesSent, bytesReceived, durationMs: Date.now() - started, outcome });
      }
    }
    const started = Date.now();
    const { size: bytesSent } = await stat(wavPath);
    let bytesReceived = 0;
    const record = (outcome: MlUsage['outcome']) =>
      selection.record({ bytesSent, bytesReceived, durationMs: Date.now() - started, outcome });
    const form = new FormData();
    form.append(
      'entries',
      JSON.stringify({ 'voice-cleanup': { audio: { modelName: VOICE_CLEANUP_MODEL_NAME, options } } }),
    );
    form.append('audio', await openAsBlob(wavPath, { type: 'audio/wav' }), 'audio.wav');
    const file = outPath ? await open(outPath, 'w') : null;
    let seconds: number | undefined;
    let wroteAudio = false;
    let finished = false;
    try {
      await this.authorize(selection.endpoint);
      const response = await fetch(new URL('voice-cleanup', selection.endpoint.url), {
        method: 'POST',
        headers: this.authHeaders(selection.endpoint),
        body: form,
        redirect: 'error',
        signal,
      });
      if (!response.ok) {
        if (response.status === 503) await this.checkWorkerCapacity(response);
        else await response.body?.cancel();
        // no such route (404), an older worker that does not know the task (422), no model (503)
        if ([404, 422, 501, 503].includes(response.status)) {
          throw new VoiceCleanupUnavailableError(`The worker cannot clean up voices (${response.status})`);
        }
        throw new Error(`The voice clean-up worker answered ${response.status}`);
      }
      const reader = response.body?.getReader();
      if (!reader) {
        throw new Error('The voice clean-up worker sent no answer');
      }
      let pending = Buffer.alloc(0);
      const handle = async (line: Buffer) => {
        if (line.length > VOICE_LINE_BYTES * 2) throw new Error('A voice clean-up line is too long');
        if (line.length === 0) {
          return;
        }
        const item = voiceCleanupStreamItemSchema.parse(JSON.parse(line.toString('utf8')));
        switch (item.type) {
          case 'progress': {
            onProgress(item.done, item.total);
            break;
          }
          case 'analysis': {
            onAnalysis({ noises: item.noises, humHz: item.humHz });
            break;
          }
          case 'info': {
            seconds = item.seconds;
            break;
          }
          case 'audio': {
            if (seconds === undefined || !file) throw new Error('The voice clean-up worker sent audio out of turn');
            wroteAudio = true;
            await file.write(Buffer.from(item.data, 'base64'));
            break;
          }
          case 'error': {
            throw new Error(`The voice clean-up worker failed: ${item.message}`);
          }
          default: {
            finished = true;
          }
        }
      };
      try {
        while (!finished) {
          const { done, value } = await reader.read();
          if (done) break;
          bytesReceived += value.byteLength;
          if (bytesReceived > VOICE_TOTAL_BYTES) throw new Error('The cleaned sound is too large');
          pending = Buffer.concat([pending, value]);
          let newline = pending.indexOf(10);
          while (newline !== -1 && !finished) {
            await handle(pending.subarray(0, newline));
            pending = pending.subarray(newline + 1);
            newline = pending.indexOf(10);
          }
          if (pending.length > VOICE_LINE_BYTES * 2) throw new Error('A voice clean-up line is too long');
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      if (!finished) {
        throw new Error('The voice clean-up worker stopped before it finished');
      }
      if (file && !wroteAudio) {
        throw new Error('The voice clean-up worker sent no audio');
      }
    } catch (error) {
      if (!(error instanceof VoiceCleanupUnavailableError)) {
        this.probeCache.delete(selection.endpoint.url);
      }
      record('failure');
      throw error;
    } finally {
      await file?.close();
    }
    record('success');
    return seconds;
  }

  /**
   * FL-639: send a clip's frames (JPEG files, in order) to exactly the admitted home destination and read
   * its `/subject-matte` stream. `onFrame` gets each frame's matte (a grayscale PNG) as it arrives and
   * `onProgress` the frames followed; aborting `signal` closes the connection, which stops the worker at
   * its next frame. Frameleaf Cloud never gets the frames.
   */
  async subjectMatte(
    selection: MlSelection,
    framePaths: readonly string[],
    options: SubjectMatteOptions,
    signal: AbortSignal,
    onFrame: (index: number, png: Buffer) => Promise<void> | void,
    onProgress: (done: number, total: number) => void,
  ): Promise<void> {
    if (selection.endpoint.cloud) {
      throw new CloudJobsUnavailableError(selection.workload);
    }
    if (selection.desktopTask) {
      const started = Date.now();
      let bytesSent = 0;
      let bytesReceived = 0;
      let outcome: MlUsage['outcome'] = 'failure';
      try {
        const frames: string[] = [];
        for (const framePath of framePaths) {
          const data = await readFile(framePath);
          bytesSent += data.length;
          frames.push(data.toString('base64'));
        }
        const raw = await selection.desktopTask({
          workload: 'subject-matte',
          modelName: SUBJECT_MATTE_MODEL_NAME,
          input: {
            text: JSON.stringify({
              frames,
              options: {
                seedKind: options.seedKind,
                ...(options.seedBox && { seedBox: options.seedBox }),
                points: options.points,
                matteWidth: options.matteWidth,
                matteHeight: options.matteHeight,
              },
            }),
          },
          priority: 10,
          timeoutMs: 600_000,
        });
        const parsed = z
          .object({
            frames: z
              .array(
                z.object({
                  index: z.int().min(0),
                  png: z.string().min(1).optional(),
                  base64: z.string().min(1).optional(),
                }),
              )
              .optional(),
            png: z.string().min(1).optional(),
            base64: z.string().min(1).optional(),
          })
          .parse(raw);
        if (parsed.frames) {
          for (const frame of parsed.frames) {
            const encoded = frame.base64 ?? frame.png;
            if (!encoded) throw new Error('Desktop subject matte returned empty frame');
            const png = Buffer.from(encoded, 'base64');
            bytesReceived += png.length;
            await onFrame(frame.index, png);
            onProgress(frame.index + 1, parsed.frames.length);
          }
        } else {
          const encoded = parsed.base64 ?? parsed.png;
          if (!encoded) throw new Error('Desktop subject matte returned empty result');
          const png = Buffer.from(encoded, 'base64');
          bytesReceived += png.length;
          await onFrame(0, png);
          onProgress(1, 1);
        }
        outcome = 'success';
        return;
      } finally {
        selection.record({ bytesSent, bytesReceived, durationMs: Date.now() - started, outcome });
      }
    }
    const started = Date.now();
    let bytesSent = 0;
    let bytesReceived = 0;
    const record = (outcome: MlUsage['outcome']) =>
      selection.record({ bytesSent, bytesReceived, durationMs: Date.now() - started, outcome });
    const form = new FormData();
    form.append(
      'entries',
      JSON.stringify({
        'subject-matte': {
          visual: {
            modelName: SUBJECT_MATTE_MODEL_NAME,
            options: {
              seedKind: options.seedKind,
              ...(options.seedBox && { seedBox: options.seedBox }),
              points: options.points,
              matteWidth: options.matteWidth,
              matteHeight: options.matteHeight,
            },
          },
        },
      }),
    );
    for (const [index, framePath] of framePaths.entries()) {
      const blob = await openAsBlob(framePath, { type: 'image/jpeg' });
      bytesSent += blob.size;
      form.append('frames', blob, `${String(index).padStart(5, '0')}.jpg`);
    }
    let finished = false;
    const seen = new Set<number>();
    try {
      await this.authorize(selection.endpoint);
      const response = await fetch(new URL('subject-matte', selection.endpoint.url), {
        method: 'POST',
        headers: this.authHeaders(selection.endpoint),
        body: form,
        redirect: 'error',
        signal,
      });
      if (!response.ok) {
        if (response.status === 503) await this.checkWorkerCapacity(response);
        else await response.body?.cancel();
        // no such route (404), an older worker that does not know the task (422), no runtime or model (503)
        if ([404, 422, 501, 503].includes(response.status)) {
          throw new CutoutUnavailableError(`The worker cannot cut out a subject (${response.status})`);
        }
        throw new Error(`The cut-out worker answered ${response.status}`);
      }
      const reader = response.body?.getReader();
      if (!reader) {
        throw new Error('The cut-out worker sent no answer');
      }
      let pending = Buffer.alloc(0);
      const handle = async (line: Buffer) => {
        if (line.length === 0) {
          return;
        }
        const item = subjectMatteStreamItemSchema.parse(JSON.parse(line.toString('utf8')));
        switch (item.type) {
          case 'progress': {
            onProgress(item.done, item.total);
            break;
          }
          case 'frame': {
            if (item.index >= framePaths.length || seen.has(item.index)) {
              throw new Error('The cut-out worker sent an unexpected frame');
            }
            seen.add(item.index);
            await onFrame(item.index, Buffer.from(item.png, 'base64'));
            break;
          }
          case 'error': {
            throw new CutoutWorkerError(item.message);
          }
          default: {
            finished = true;
          }
        }
      };
      try {
        while (!finished) {
          const { done, value } = await reader.read();
          if (done) break;
          bytesReceived += value.byteLength;
          if (bytesReceived > SUBJECT_MATTE_TOTAL_BYTES) throw new Error('The cut-out is too large');
          pending = Buffer.concat([pending, value]);
          let newline = pending.indexOf(10);
          while (newline !== -1 && !finished) {
            await handle(pending.subarray(0, newline));
            pending = pending.subarray(newline + 1);
            newline = pending.indexOf(10);
          }
          if (pending.length > SUBJECT_MATTE_LINE_BYTES) throw new Error('A cut-out line is too long');
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      if (!finished || seen.size !== framePaths.length) {
        throw new Error('The cut-out worker stopped before it finished');
      }
      await this.authorize(selection.endpoint);
    } catch (error) {
      if (!(error instanceof CutoutUnavailableError || error instanceof CutoutWorkerError)) {
        this.probeCache.delete(selection.endpoint.url);
      }
      record('failure');
      throw error;
    }
    record('success');
  }

  /** FL-159: register the Frameleaf Cloud check that `probe` delegates to for the cloud destination. */
  setCloudProber(prober: CloudMlProber | null) {
    this.cloudProber = prober;
  }

  private refuseBusyWorker() {
    deferJobUntilDependency('destination-capacity');
    throw new ServiceUnavailableException('Machine learning worker is busy; try again shortly');
  }

  private async checkWorkerCapacity(response: Response) {
    const body = await this.readDiagnosticJson(response).catch(() => null);
    if (z.object({ detail: z.literal('ml_worker_busy') }).safeParse(body).success) this.refuseBusyWorker();
  }

  private authHeaders(endpoint: MlEndpoint): Record<string, string> {
    const headers: Record<string, string> = endpoint.authToken ? { Authorization: `Bearer ${endpoint.authToken}` } : {};
    // FL-1825: only this server's own ML service gets the Hugging Face key (empty: none saved); never a
    // home-network computer, a desktop or Frameleaf Cloud.
    if (!endpoint.cloud && this._config?.urls.includes(endpoint.url) && keyMayTravelTo(endpoint.url)) {
      headers[MODEL_DOWNLOAD_KEY_HEADER] = this.modelDownloadKey ?? '';
    }
    return headers;
  }

  /** FL-1825: the saved Hugging Face key, or null; set by the model download key service. */
  setModelDownloadKey(key: string | null) {
    this.modelDownloadKey = key;
  }

  /** The instance-local worker this server may send photos to, or the reason there is none. */
  private async localWorker(): Promise<{ url: string; base: URL }> {
    if (!this.config.enabled) throw new GenerativeEditUnavailableError('Machine learning is turned off', 'disabled');
    const url = this.getLocalUrls()[0];
    if (this.configRepo && this.metadataRepo) {
      const current = await readConfig({
        configRepo: this.configRepo,
        metadataRepo: this.metadataRepo,
        logger: this.logger,
      });
      if (!current.machineLearning.enabled || !current.machineLearning.urls.includes(url)) throw recoveryMlRefusal();
    }
    await this.authorize({ url });
    if (!url || url === FRAMELEAF_CLOUD_ENDPOINT.url)
      throw new GenerativeEditUnavailableError('No machine learning worker on this server', 'no-local-worker');
    const base = new URL(url.endsWith('/') ? url : `${url}/`);
    if (!['http:', 'https:'].includes(base.protocol) || /(^|\.)frameleaf\.(app|cloud)$/i.test(base.hostname))
      throw new GenerativeEditUnavailableError('Generative edits run on this server only', 'no-local-worker');
    return { url, base };
  }

  /** FL-871: whether the instance-local worker reports the `generative-edit` task available (FL-823). */
  async generativeEditStatusLocal(): Promise<GenerativeEditStatus> {
    try {
      const { url, base } = await this.localWorker();
      const response = await fetch(new URL('capabilities', base), {
        headers: this.authHeaders({ url, authToken: process.env.FRAMELEAF_ML_AUTH_TOKEN?.trim() }),
        signal: AbortSignal.timeout(Math.min(5000, Math.max(250, this.timeout()))),
        redirect: 'error',
      });
      if (!response.ok) {
        await response.body?.cancel();
        return { available: false, reason: 'unreachable' };
      }
      const body = z
        .object({
          tasks: z
            .object({
              'generative-edit': z
                .object({ available: z.boolean(), reason: z.string().max(64).nullable().optional() })
                .optional(),
            })
            .optional(),
        })
        .safeParse(await this.readDiagnosticJson(response));
      const task = body.success ? body.data.tasks?.['generative-edit'] : undefined;
      if (!task) return { available: false, reason: 'not-supported' };
      return { available: task.available, reason: task.available ? null : (task.reason ?? 'unavailable') };
    } catch (error) {
      if (error instanceof GenerativeEditUnavailableError) return { available: false, reason: error.reason };
      return { available: false, reason: 'unreachable' };
    }
  }

  async generativeEdit(
    selection: MlSelection | null,
    input: GenerativeEditRequest,
    signal?: AbortSignal,
  ): Promise<GenerativeEditResult> {
    if (selection?.desktopTask) {
      const raw = await selection.desktopTask({
        workload: 'generative-edit',
        modelName: 'qwen-image-2.1',
        input: {
          text: JSON.stringify({
            params: input.params,
            image: input.image.toString('base64'),
            ...(input.mask ? { mask: input.mask.toString('base64') } : {}),
            ...(input.reference ? { reference: input.reference.toString('base64') } : {}),
            ...(input.referenceMask ? { referenceMask: input.referenceMask.toString('base64') } : {}),
          }),
        },
        runtimeOptions: {
          prompt: input.params.prompt,
          ...(input.params.seed !== undefined ? { seed: input.params.seed } : {}),
        },
        priority: 10,
        timeoutMs: GENERATIVE_EDIT_DEADLINE_MS,
      });
      const parsed = z
        .object({
          base64: z.string().min(1).optional(),
          png: z.string().min(1).optional(),
          width: z.int().min(1).max(16_384).default(1024),
          height: z.int().min(1).max(16_384).default(1024),
          seed: z
            .int()
            .min(0)
            .default(typeof input.params.seed === 'number' ? input.params.seed : 0),
          model: z.string().min(1).max(120).default('qwen-image-2.1'),
        })
        .parse(raw);
      const encoded = parsed.base64 ?? parsed.png;
      if (!encoded) throw new Error('Desktop generative edit result is empty');
      return {
        png: Buffer.from(encoded, 'base64'),
        width: parsed.width,
        height: parsed.height,
        seed: parsed.seed,
        model: parsed.model,
      };
    }
    return this.generativeEditLocal(input, signal);
  }

  /**
   * FL-871: one generative edit on the instance-local worker (FL-823). Nothing is sent anywhere else. A worker
   * below the hardware floor, without the task or without the model answers 404, 422 or 503: those surface as
   * `GenerativeEditUnavailableError`; any other failure is a plain error.
   */
  async generativeEditLocal(input: GenerativeEditRequest, signal?: AbortSignal): Promise<GenerativeEditResult> {
    const { url, base } = await this.localWorker();
    const endpoint = new URL('generative-edit', base);
    const form = new FormData();
    form.append('params', JSON.stringify(input.params));
    for (const [name, data] of [
      ['image', input.image],
      ['mask', input.mask],
      ['reference', input.reference],
      ['referenceMask', input.referenceMask],
    ] as const) {
      if (data) form.append(name, new Blob([new Uint8Array(data)]));
    }
    const deadline = AbortSignal.timeout(GENERATIVE_EDIT_DEADLINE_MS);
    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        body: form,
        headers: this.authHeaders({ url, authToken: process.env.FRAMELEAF_ML_AUTH_TOKEN?.trim() }),
        redirect: 'error',
        signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
      });
    } catch (error) {
      // A stopped job is passed on; a worker that is down or refuses the connection says so plainly.
      if (signal?.aborted) throw error;
      throw new GenerativeEditUnavailableError('The machine learning worker did not answer', 'unreachable');
    }
    if (!response.ok) {
      const detail = await response.json().catch(() => null);
      const reason = typeof detail?.reason === 'string' ? detail.reason.slice(0, 64) : null;
      if ([404, 422, 501, 503].includes(response.status))
        throw new GenerativeEditUnavailableError(
          `This server cannot make generative edits now (${response.status})`,
          reason,
        );
      const message = typeof detail?.detail === 'string' ? `: ${detail.detail.slice(0, 200)}` : '';
      throw new Error(`The generative edit failed (${response.status})${message}`);
    }
    const reader = response.body?.getReader();
    if (!reader) throw new Error('Empty generative edit result');
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > GENERATIVE_EDIT_MAX_RESPONSE_BYTES) throw new Error('The generative edit result is too large');
        chunks.push(value);
      }
    } finally {
      await reader.cancel();
    }
    const result = z
      .object({
        // Decoded once below and checked as a PNG by the caller; no second pass over a string this large.
        png: z.string().min(1),
        width: z.int().min(1).max(16_384),
        height: z.int().min(1).max(16_384),
        seed: z.int().min(0),
        model: z.string().min(1).max(120),
      })
      .parse(JSON.parse(Buffer.concat(chunks).toString()));
    await this.authorize({ url });
    return { ...result, png: Buffer.from(result.png, 'base64') };
  }

  private timeout(): number {
    return this.config.availabilityChecks.timeout;
  }

  /**
   * Check one endpoint: `/ping` for reachability, `/capabilities` for the workloads it
   * serves and `/hardware` for its acceleration. A result younger than `maxAgeMs` is
   * reused so a burst of jobs does not turn into a burst of probes.
   */
  async probe(
    endpoint: MlEndpoint,
    { maxAgeMs = 0, includeHardware = true }: { maxAgeMs?: number; includeHardware?: boolean } = {},
  ): Promise<MlEndpointProbe> {
    const authorityIdentity = await this.authorize(endpoint);
    if (endpoint.cloud) {
      if (!this.cloudProber) {
        return {
          reachable: false,
          workloads: [],
          hardware: null,
          latencyMs: 0,
          probedAt: new Date(),
          error: 'Frameleaf Cloud processing is not available on this server',
          cloud: null,
        };
      }
      const result = await this.cloudProber({ maxAgeMs });
      await this.authorize(endpoint);
      return result;
    }

    const cached = this.probeCache.get(endpoint.url);
    if (
      cached &&
      (!includeHardware || cached.hardwareChecked) &&
      cached.authToken === endpoint.authToken &&
      cached.authorityIdentity === authorityIdentity &&
      maxAgeMs > 0 &&
      Date.now() - cached.probe.probedAt.getTime() < maxAgeMs
    ) {
      return cached.probe;
    }

    const key = JSON.stringify([endpoint.url, endpoint.authToken, authorityIdentity, includeHardware]);
    let operation = this.probesInFlight.get(key);
    if (!operation) {
      operation = this.probeLocal(endpoint, authorityIdentity, includeHardware);
      this.probesInFlight.set(key, operation);
    }
    try {
      const result = await operation;
      // Sharing a network observation never shares another caller's permission to use it.
      if ((await this.authorize(endpoint)) !== authorityIdentity) throw recoveryMlRefusal();
      return result;
    } finally {
      if (this.probesInFlight.get(key) === operation) this.probesInFlight.delete(key);
    }
  }

  private async probeLocal(
    endpoint: MlEndpoint,
    authorityIdentity: string | undefined,
    includeHardware: boolean,
  ): Promise<MlEndpointProbe> {
    const timeout = Math.min(5000, Math.max(250, this.timeout()));
    const started = Date.now();
    const probedAt = new Date(started);
    const finish = async (probe: Omit<MlEndpointProbe, 'latencyMs' | 'probedAt'>): Promise<MlEndpointProbe> => {
      if ((await this.authorize(endpoint)) !== authorityIdentity) throw recoveryMlRefusal();
      const result = { ...probe, latencyMs: Date.now() - started, probedAt };
      this.probeCache.set(endpoint.url, {
        authToken: endpoint.authToken,
        authorityIdentity,
        hardwareChecked: includeHardware,
        probe: result,
      });
      return result;
    };
    const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

    try {
      await this.authorize(endpoint);
      const ping = await fetch(new URL('ping', endpoint.url), {
        headers: this.authHeaders(endpoint),
        signal: AbortSignal.timeout(timeout),
        redirect: 'error',
      });
      await ping.body?.cancel();
      if (!ping.ok) {
        return finish({ reachable: false, workloads: [], hardware: null, error: `ping returned ${ping.status}` });
      }
    } catch (error) {
      return finish({ reachable: false, workloads: [], hardware: null, error: describe(error) });
    }

    let workloads: MlWorkload[];
    let claimsPhotoOperation = false;
    try {
      await this.authorize(endpoint);
      const response = await fetch(new URL('capabilities', endpoint.url), {
        headers: this.authHeaders(endpoint),
        signal: AbortSignal.timeout(timeout),
        redirect: 'error',
      });
      if (response.ok) {
        const body = (await this.readDiagnosticJson(response)) as CapabilitiesResponse;
        workloads = Array.isArray(body.workloads) ? body.workloads.filter(isMlWorkload) : [];
        claimsPhotoOperation =
          Array.isArray(body.workloads) &&
          Object.values(PHOTO_OPERATION_WORKLOADS).some((name) => (body.workloads as unknown[]).includes(name));
      } else if (response.status === 404) {
        await response.body?.cancel();
        workloads = [...LIBRARY_ML_WORKLOADS];
      } else {
        await response.body?.cancel();
        return finish({
          reachable: true,
          workloads: [],
          hardware: null,
          error: `capabilities returned ${response.status}`,
        });
      }
    } catch (error) {
      return finish({ reachable: true, workloads: [], hardware: null, error: describe(error) });
    }

    let hardware: MachineLearningHardwareResponse | null = null;
    if (includeHardware) {
      try {
        await this.authorize(endpoint);
        const response = await fetch(new URL('hardware', endpoint.url), {
          headers: this.authHeaders(endpoint),
          signal: AbortSignal.timeout(timeout),
          redirect: 'error',
        });
        if (response.ok) {
          hardware = diagnosticHardwareSchema.parse(await this.readDiagnosticJson(response));
        } else {
          await response.body?.cancel();
        }
      } catch {
        // Hardware is informational; a worker without the route is still admissible.
      }
    }

    // FL-42: a worker's own `/capabilities` list is a diagnostic claim, not admission proof. A
    // restoration workload counts only when the worker's model report backs it with a model that is
    // available, has verified weights (a fingerprint) and a qualification record. Otherwise the claim
    // is dropped and admission refuses the workload as not served.
    if (workloads.some((workload) => RESTORATION_WORKLOAD_SET.has(workload))) {
      const verified = await this.verifiedRestorationWorkloads(endpoint);
      workloads = workloads.filter((workload) => !RESTORATION_WORKLOAD_SET.has(workload) || verified.has(workload));
    }
    // FL-955: the same rule for the photo operations, which never join `workloads`.
    const photoOperations = claimsPhotoOperation ? await this.verifiedPhotoOperationsOf(endpoint) : [];

    return finish({
      reachable: true,
      workloads,
      hardware,
      error: null,
      ...(photoOperations.length > 0 && { photoOperations }),
    });
  }

  /** Restoration workloads backed by an available, weight-verified and qualified model (FL-42). */
  private async verifiedRestorationWorkloads(endpoint: MlEndpoint): Promise<Set<MlWorkload>> {
    try {
      const report = await this.getRestorationModels(endpoint);
      return new Set(
        report.models
          .filter(
            (model) =>
              model.state === RestorationModelState.Available && !!model.fingerprint && !!model.qualificationId,
          )
          .map((model) => workloadForMode(model.mode)),
      );
    } catch {
      return new Set();
    }
  }

  private async verifiedPhotoOperationsOf(endpoint: MlEndpoint): Promise<RestorationPhotoOperation[]> {
    try {
      return (await this.getRestorationModels(endpoint)).photoOperations ?? [];
    } catch {
      return [];
    }
  }

  private async readDiagnosticJson(response: Response): Promise<unknown> {
    const reader = response.body?.getReader();
    if (!reader) {
      throw new Error('Missing diagnostic response');
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        size += value.byteLength;
        if (size > 32 * 1024) {
          throw new Error('Diagnostic response exceeds 32 KiB');
        }
        chunks.push(value);
      }
    } finally {
      await reader.cancel();
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }

  private redact(config: MachineLearningRequest): string {
    // Redact assembled prompt text to avoid leaking identity hints and admin-configured
    // vocabulary into logs, while preserving model name and acceleration for debugging.
    const sanitizedConfig = JSON.parse(JSON.stringify(config));
    for (const task of Object.values<any>(sanitizedConfig)) {
      for (const entry of Object.values<any>(task ?? {})) {
        if (entry?.options?.external_prompt !== undefined) {
          entry.options.external_prompt = '[redacted]';
        }
      }
    }
    return JSON.stringify(sanitizedConfig);
  }

  /**
   * Send one request to the selected endpoint and nothing else. A failure is reported to
   * the caller naming the destination; it is never retried against another URL, because
   * the destination was the caller's explicit choice and moving the media elsewhere would
   * silently change where it goes.
   */
  private async predict<T>(
    selection: MlSelection,
    payload: ModelPayload,
    config: MachineLearningRequest,
    bound?: { binding: Record<string, unknown>; parse: (value: unknown) => T; path?: 'predict-face-bound' },
    /** Ends the request early, as well as the queue deadline and the job's own signal. */
    signal?: AbortSignal,
  ): Promise<T> {
    if (selection.desktopClip || selection.desktopOcr || selection.desktopFace || selection.desktopDescription)
      throw new Error('desktop_bound_profile_required');
    if (selection.endpoint.cloud) {
      throw new CloudJobsUnavailableError(selection.workload);
    }

    const coalescable = !bound && 'imagePath' in payload ? extractCoalesceMetadata(config) : null;
    try {
      if (coalescable && 'imagePath' in payload) {
        return await this.coalescer.submit<T>({
          endpointKey: endpointCoalesceKey(selection.endpoint),
          imagePath: payload.imagePath,
          taskKey: coalescable.taskKey,
          clipModelName: coalescable.clipModelName,
          signal: combineAbortSignals(signal, jobSignal()),
          meta: { selection, config },
        });
      }
      return await this.predictDirect<T>(selection, payload, config, bound, signal);
    } catch (error) {
      if (error instanceof MlWorkerBusyError) {
        this.refuseBusyWorker();
      }
      deferForLockedKey(error);
      throw error;
    }
  }

  private raceAbort<R>(promise: Promise<R>, signal?: AbortSignal, onAbort?: () => void): Promise<R> {
    if (!signal) return promise;
    if (signal.aborted) {
      void promise.catch(() => {});
      onAbort?.();
      return Promise.reject(abortReasonOf(signal));
    }
    return new Promise<R>((resolve, reject) => {
      const handleAbort = () => {
        void promise.catch(() => {});
        onAbort?.();
        reject(abortReasonOf(signal));
      };
      signal.addEventListener('abort', handleAbort, { once: true });
      promise
        .then((value) => {
          signal.removeEventListener('abort', handleAbort);
          resolve(value);
        })
        .catch((error) => {
          signal.removeEventListener('abort', handleAbort);
          reject(error);
        });
    });
  }

  private attachCoalesceItemAbortListeners(
    items: readonly CoalesceItem<CoalesceMeta>[],
    started: number,
  ): { detachItem: (item: CoalesceItem<CoalesceMeta>) => void; detachAll: () => void } {
    const cleanups = new Map<CoalesceItem<CoalesceMeta>, () => void>();
    for (const item of items) {
      const signal = item.request.signal;
      if (!signal) continue;
      if (signal.aborted) {
        this.rejectCoalescedAbort(item, abortReasonOf(signal), started);
        continue;
      }
      const onAbort = () => {
        cleanups.delete(item);
        this.rejectCoalescedAbort(item, abortReasonOf(signal), started);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      cleanups.set(item, () => signal.removeEventListener('abort', onAbort));
    }
    return {
      detachItem: (item) => {
        const cleanup = cleanups.get(item);
        if (cleanup) {
          cleanups.delete(item);
          cleanup();
        }
      },
      detachAll: () => {
        for (const cleanup of cleanups.values()) {
          cleanup();
        }
        cleanups.clear();
      },
    };
  }

  private async predictDirect<T>(
    selection: MlSelection,
    payload: ModelPayload,
    config: MachineLearningRequest,
    bound?: { binding: Record<string, unknown>; parse: (value: unknown) => T; path?: 'predict-face-bound' },
    signal?: AbortSignal,
  ): Promise<T> {
    const started = Date.now();
    const target = `${selection.kind} destination ${selection.destinationId}`;
    let abortedDuringPrep = false;
    let formData: FormData;
    let bytesSent: number;
    try {
      formData = await this.raceAbort(this.getFormData(payload, config), signal, () => {
        abortedDuringPrep = true;
      });
      if (bound) {
        formData.set('binding', JSON.stringify(bound.binding));
        const input = formData.get('image') ?? formData.get('text');
        const size = input instanceof Blob ? input.size : Buffer.byteLength(input ?? '');
        if (!size || size > 16 * 1024 * 1024) throw new Error('producer_input_invalid');
      }
      bytesSent = await this.raceAbort(this.measure(payload), signal, () => {
        abortedDuringPrep = true;
      });
    } catch (error) {
      if (abortedDuringPrep) {
        this.probeCache.delete(selection.endpoint.url);
        selection.record({
          bytesSent: 0,
          bytesReceived: 0,
          durationMs: Date.now() - started,
          outcome: 'failure',
        });
        throw new Error(
          `Machine learning request '${this.redact(config)}' to ${target} failed: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
      throw error;
    }

    const usage = (outcome: MlUsage['outcome'], bytesReceived: number, sent = bytesSent): MlUsage => ({
      bytesSent: sent,
      bytesReceived,
      durationMs: Date.now() - started,
      outcome,
    });

    let fetchAttempted = false;
    let response: Response;
    let body: string;
    try {
      await this.raceAbort(this.authorize(selection.endpoint), signal);
      if (signal?.aborted) {
        throw abortReasonOf(signal);
      }
      fetchAttempted = true;
      ({ response, body } = await fetchJobText(
        new URL(bound?.path ?? (bound ? 'predict-bound' : 'predict'), selection.endpoint.url),
        {
          method: 'POST',
          headers: this.authHeaders(selection.endpoint),
          body: formData,
          redirect: 'error',
          ...(signal && { signal }),
        },
        undefined,
        bound ? 4 * 1024 * 1024 : undefined,
      ));
      await this.raceAbort(this.authorize(selection.endpoint), signal);
    } catch (error: Error | unknown) {
      this.probeCache.delete(selection.endpoint.url);
      selection.record(usage('failure', 0, fetchAttempted ? bytesSent : 0));
      const message = `Machine learning request '${this.redact(config)}' to ${target} failed: ${error instanceof Error ? error.message : String(error)}`;
      // Only a lost connection is a transport failure. An aborted job (its own deadline or cancellation),
      // an oversized or unreadable answer, or a revoked authority stays an ordinary failure.
      throw isConnectionFailure(error)
        ? new MachineLearningTransportError(message, { cause: error })
        : new Error(message, { cause: error });
    }

    if (!response.ok) {
      selection.record(usage('failure', body.length));
      if (response.status === 422 && readDetail(body) === 'model_runtime_unavailable') {
        throw new MachineLearningModelRuntimeUnavailableError(
          `Machine learning request '${this.redact(config)}' to ${target} names a model this worker can't run`,
        );
      }
      if (bound && response.status === 409 && readDetail(body) === 'model_identity_unavailable') {
        throw new MachineLearningBindingRefusedError(
          `model_identity_unavailable: the AI at ${target} does not serve this model under any runtime revision ` +
            `the model catalogue has for it (its build is not one of them, or its model files differ), so it ` +
            `cannot do '${this.redact(config)}'. Its build and this server's catalogue must come from one release.`,
        );
      }
      if (response.status === 503 && readDetail(body) === 'ml_worker_busy') {
        throw new MlWorkerBusyError();
      }
      throw new Error(
        `Machine learning request '${this.redact(config)}' to ${target} failed with status ${response.status}: ${response.statusText}`,
      );
    }

    if (bound) {
      let result: T;
      try {
        result = bound.parse(JSON.parse(body));
      } catch {
        selection.record(usage('failure', body.length));
        throw new Error('producer_result_invalid');
      }
      selection.record(usage('success', body.length));
      return result;
    }
    selection.record(usage('success', body.length));
    return JSON.parse(body) as T;
  }

  private rejectCoalescedAbort(item: CoalesceItem<CoalesceMeta>, reason: unknown, started: number): void {
    if (item.settled) return;
    const { selection, config } = item.request.meta;
    selection.record({
      bytesSent: 0,
      bytesReceived: 0,
      durationMs: Date.now() - started,
      outcome: 'failure',
    });
    const target = `${selection.kind} destination ${selection.destinationId}`;
    item.reject(
      new Error(
        `Machine learning request '${this.redact(config)}' to ${target} failed: ${reason instanceof Error ? reason.message : String(reason)}`,
        { cause: reason },
      ),
    );
  }

  private rejectCoalescedAuthorizeFailure(
    item: CoalesceItem<CoalesceMeta>,
    error: unknown,
    bytesSent: number,
    durationMs: number,
  ): void {
    if (item.settled) return;
    const { selection, config } = item.request.meta;
    this.probeCache.delete(selection.endpoint.url);
    selection.record({
      bytesSent,
      bytesReceived: 0,
      durationMs,
      outcome: 'failure',
    });
    const target = `${selection.kind} destination ${selection.destinationId}`;
    item.reject(
      new Error(
        `Machine learning request '${this.redact(config)}' to ${target} failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      ),
    );
  }

  private async executeCoalescedSingle(item: CoalesceItem<CoalesceMeta>): Promise<void> {
    if (item.settled) return;
    const { selection, config } = item.request.meta;
    try {
      const result = await queueExecution.exit(() =>
        this.predictDirect(selection, { imagePath: item.request.imagePath }, config, undefined, item.request.signal),
      );
      item.resolve(result);
    } catch (error) {
      item.reject(error);
    }
  }

  private async executeCoalescedSameImageBatch(imagePath: string, items: CoalesceItem<CoalesceMeta>[]): Promise<void> {
    await queueExecution.exit(async () => {
      const started = Date.now();
      const { detachItem, detachAll } = this.attachCoalesceItemAbortListeners(items, started);
      const replaySingle = (item: CoalesceItem<CoalesceMeta>) => {
        detachItem(item);
        return this.executeCoalescedSingle(item);
      };

      try {
        const live = items.filter((item) => !item.settled);
        if (live.length === 0) return;
        if (live.length === 1) {
          await replaySingle(live[0]);
          return;
        }

        // FL-721 (spec §8.2): decrypt a sealed image once in memory for this exact path only.
        // Runs outside any job's ambient queueExecution so locked-key deferral is registered
        // in each caller's own predict() catch block.
        let fileBuffer: Buffer;
        try {
          fileBuffer = await readPlainFile(imagePath);
        } catch (error) {
          for (const item of live) {
            if (!item.settled) item.reject(error);
          }
          return;
        }

        // Authorize each caller concurrently after file I/O so revocation during decryption prevents upload
        // and one slow authority check does not block sibling callers.
        const authorized: CoalesceItem<CoalesceMeta>[] = [];
        await Promise.all(
          live.map(async (item) => {
            if (item.settled) return;
            try {
              await this.authorize(item.request.meta.selection.endpoint);
            } catch (error) {
              if (item.settled) return;
              this.rejectCoalescedAuthorizeFailure(item, error, 0, Date.now() - started);
              return;
            }
            if (!item.settled) {
              authorized.push(item);
            }
          }),
        );

        // Synchronous pass right before FormData construction excludes callers settled during authorize().
        const ready = live.filter((item) => !item.settled && authorized.includes(item));
        if (ready.length === 0) return;
        if (ready.length === 1) {
          await replaySingle(ready[0]);
          return;
        }

        const bytesSent = fileBuffer.byteLength;
        const mergedConfig: Record<string, unknown> = {};
        for (const item of ready) {
          mergedConfig[item.request.taskKey] = (item.request.meta.config as Record<string, unknown>)[
            item.request.taskKey
          ];
        }
        const formData = new FormData();
        formData.append('entries', JSON.stringify(mergedConfig));
        formData.append('image', new Blob([new Uint8Array(fileBuffer)]));

        const endpoint = ready[0].request.meta.selection.endpoint;
        const requestStarted = Date.now();
        // Per-item settlement is handled by `attachCoalesceItemAbortListeners`; this controller
        // aborts the shared fetch only if every caller in `ready` cancels.
        const { signal: batchSignal, cleanup: cleanupFetchAbort } = createBatchAbortSignal(ready, () => {});

        const recordBatchFailure = (
          callers: readonly CoalesceItem<CoalesceMeta>[],
          bytesReceived: number,
          durationMs: number,
        ) => {
          for (const [index, item] of callers.entries()) {
            if (item.settled) continue;
            item.request.meta.selection.record({
              bytesSent: distributeBytes(bytesSent, index, callers.length),
              bytesReceived: distributeBytes(bytesReceived, index, callers.length),
              durationMs,
              outcome: 'failure',
            });
          }
        };

        let response: Response;
        let body: string;
        try {
          if (batchSignal.aborted) {
            return;
          }
          ({ response, body } = await fetchJobText(new URL('predict', endpoint.url), {
            method: 'POST',
            headers: this.authHeaders(endpoint),
            body: formData,
            redirect: 'error',
            signal: batchSignal,
          }));
        } catch (error) {
          const remaining = ready.filter((item) => !item.settled);
          if (remaining.length === 0) return;
          this.probeCache.delete(endpoint.url);
          const durationMs = Date.now() - requestStarted;
          for (const [index, item] of remaining.entries()) {
            if (item.settled) continue;
            const { selection, config } = item.request.meta;
            selection.record({
              bytesSent: distributeBytes(bytesSent, index, remaining.length),
              bytesReceived: 0,
              durationMs,
              outcome: 'failure',
            });
            const target = `${selection.kind} destination ${selection.destinationId}`;
            const message = `Machine learning request '${this.redact(config)}' to ${target} failed: ${error instanceof Error ? error.message : String(error)}`;
            item.reject(
              isConnectionFailure(error)
                ? new MachineLearningTransportError(message, { cause: error })
                : new Error(message, { cause: error }),
            );
          }
          return;
        } finally {
          cleanupFetchAbort();
        }

        const remaining = ready.filter((item) => !item.settled);
        if (remaining.length === 0) return;

        if (!response.ok) {
          const durationMs = Date.now() - requestStarted;
          if (response.status === 503 && readDetail(body) === 'ml_worker_busy') {
            await Promise.all(
              remaining.map(async (item, index) => {
                if (item.settled) return;
                const { selection } = item.request.meta;
                const shareSent = distributeBytes(bytesSent, index, remaining.length);
                try {
                  await this.authorize(selection.endpoint);
                } catch (error) {
                  if (item.settled) return;
                  this.rejectCoalescedAuthorizeFailure(item, error, shareSent, durationMs);
                  return;
                }
                if (item.settled) return;
                selection.record({
                  bytesSent: shareSent,
                  bytesReceived: distributeBytes(body.length, index, remaining.length),
                  durationMs,
                  outcome: 'failure',
                });
                item.reject(new MlWorkerBusyError());
              }),
            );
            return;
          }

          // Record the failed merged attempt before replaying each caller individually.
          recordBatchFailure(remaining, body.length, durationMs);
          await Promise.allSettled(remaining.filter((item) => !item.settled).map((item) => replaySingle(item)));
          return;
        }

        let parsed: Record<string, unknown>;
        try {
          const raw: unknown = JSON.parse(body);
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            throw new Error('Invalid JSON object');
          }
          parsed = raw as Record<string, unknown>;
        } catch {
          recordBatchFailure(remaining, body.length, Date.now() - requestStarted);
          await Promise.allSettled(remaining.filter((item) => !item.settled).map((item) => replaySingle(item)));
          return;
        }

        // Allocate the merged attempt across every submitted caller: present tasks resolve after
        // per-caller reauthorization, while missing tasks record their failed merged share and replay.
        const durationMs = Date.now() - requestStarted;
        await Promise.allSettled(
          remaining.map(async (item, index) => {
            if (item.settled) return;
            const taskKey = item.request.taskKey;
            const { selection } = item.request.meta;
            const shareSent = distributeBytes(bytesSent, index, remaining.length);
            const shareReceived = distributeBytes(body.length, index, remaining.length);
            if (!Object.hasOwn(parsed, taskKey) || parsed[taskKey] === undefined) {
              selection.record({
                bytesSent: shareSent,
                bytesReceived: shareReceived,
                durationMs,
                outcome: 'failure',
              });
              await replaySingle(item);
              return;
            }
            try {
              await this.authorize(selection.endpoint);
            } catch (error) {
              if (item.settled) return;
              this.rejectCoalescedAuthorizeFailure(item, error, shareSent, durationMs);
              return;
            }
            if (item.settled) return;
            const slice: Record<string, unknown> = { [taskKey]: parsed[taskKey] };
            if ('imageWidth' in parsed) slice.imageWidth = parsed.imageWidth;
            if ('imageHeight' in parsed) slice.imageHeight = parsed.imageHeight;
            selection.record({
              bytesSent: shareSent,
              bytesReceived: shareReceived,
              durationMs,
              outcome: 'success',
            });
            item.resolve(slice);
          }),
        );
      } finally {
        detachAll();
      }
    });
  }

  private async executeCoalescedClipBatch(modelName: string, items: CoalesceItem<CoalesceMeta>[]): Promise<void> {
    await queueExecution.exit(async () => {
      const started = Date.now();
      const { detachItem, detachAll } = this.attachCoalesceItemAbortListeners(items, started);
      const replaySingle = (item: CoalesceItem<CoalesceMeta>) => {
        detachItem(item);
        return this.executeCoalescedSingle(item);
      };

      try {
        const live = items.filter((item) => !item.settled);
        if (live.length === 0) return;
        if (live.length === 1) {
          await replaySingle(live[0]);
          return;
        }

        const endpoint = live[0].request.meta.selection.endpoint;
        if (this.isBatchUnsupported(endpoint.url)) {
          await Promise.allSettled(live.map((item) => replaySingle(item)));
          return;
        }

        // Read each image independently outside any job's ambient queueExecution so one missing
        // or locked file never fails or defers healthy siblings.
        const readable: Array<{ item: CoalesceItem<CoalesceMeta>; buffer: Buffer }> = [];
        for (const item of live) {
          if (item.settled) continue;
          try {
            // FL-721 (spec §8.2): a sealed image is decrypted in memory
            const buffer = await readPlainFile(item.request.imagePath);
            if (!item.settled) {
              readable.push({ item, buffer });
            }
          } catch (error) {
            if (!item.settled) item.reject(error);
          }
        }

        // Authorize each caller concurrently after file I/O so revocation during reads prevents upload.
        const authorizedSet = new Set<CoalesceItem<CoalesceMeta>>();
        await Promise.all(
          readable.map(async ({ item }) => {
            if (item.settled) return;
            try {
              await this.authorize(item.request.meta.selection.endpoint);
            } catch (error) {
              if (item.settled) return;
              this.rejectCoalescedAuthorizeFailure(item, error, 0, Date.now() - started);
              return;
            }
            if (!item.settled) {
              authorizedSet.add(item);
            }
          }),
        );

        // Synchronous pass right before FormData construction excludes callers canceled during file I/O or authorize().
        const ready = readable.filter(({ item }) => !item.settled && authorizedSet.has(item));
        if (ready.length === 0) return;
        if (ready.length === 1) {
          await replaySingle(ready[0].item);
          return;
        }

        const batchConfig: ClipVisualRequest = { [ModelTask.SEARCH]: { [ModelType.VISUAL]: { modelName } } };
        const formData = new FormData();
        formData.append('entries', JSON.stringify(batchConfig));
        for (const [index, { buffer }] of ready.entries()) {
          formData.append('images', new Blob([new Uint8Array(buffer)]), `frame-${index}.jpg`);
        }

        const readyItems = ready.map((entry) => entry.item);
        const requestStarted = Date.now();
        const { signal: batchSignal, cleanup: cleanupFetchAbort } = createBatchAbortSignal(readyItems, () => {});

        const recordBatchFailure = (
          callers: ReadonlyArray<{ item: CoalesceItem<CoalesceMeta>; buffer: Buffer }>,
          bytesReceived: number,
          durationMs: number,
        ) => {
          for (const [index, { item, buffer }] of callers.entries()) {
            if (item.settled) continue;
            item.request.meta.selection.record({
              bytesSent: buffer.byteLength,
              bytesReceived: distributeBytes(bytesReceived, index, callers.length),
              durationMs,
              outcome: 'failure',
            });
          }
        };

        let response: Response;
        let body: string;
        try {
          if (batchSignal.aborted) {
            return;
          }
          ({ response, body } = await fetchJobText(new URL('predict-batch', endpoint.url), {
            method: 'POST',
            headers: this.authHeaders(endpoint),
            body: formData,
            redirect: 'error',
            signal: batchSignal,
          }));
        } catch (error) {
          const remaining = ready.filter(({ item }) => !item.settled);
          if (remaining.length === 0) return;
          this.probeCache.delete(endpoint.url);
          const durationMs = Date.now() - requestStarted;
          for (const { item, buffer } of remaining) {
            if (item.settled) continue;
            const { selection, config } = item.request.meta;
            selection.record({
              bytesSent: buffer.byteLength,
              bytesReceived: 0,
              durationMs,
              outcome: 'failure',
            });
            const target = `${selection.kind} destination ${selection.destinationId}`;
            const message = `Machine learning request '${this.redact(config)}' to ${target} failed: ${error instanceof Error ? error.message : String(error)}`;
            item.reject(
              isConnectionFailure(error)
                ? new MachineLearningTransportError(message, { cause: error })
                : new Error(message, { cause: error }),
            );
          }
          return;
        } finally {
          cleanupFetchAbort();
        }

        const remaining = ready.filter(({ item }) => !item.settled);
        if (remaining.length === 0) return;

        if (!response.ok) {
          const durationMs = Date.now() - requestStarted;
          if (response.status === 503 && readDetail(body) === 'ml_worker_busy') {
            await Promise.all(
              remaining.map(async ({ item, buffer }, index) => {
                if (item.settled) return;
                const { selection } = item.request.meta;
                try {
                  await this.authorize(selection.endpoint);
                } catch (error) {
                  if (item.settled) return;
                  this.rejectCoalescedAuthorizeFailure(item, error, buffer.byteLength, durationMs);
                  return;
                }
                if (item.settled) return;
                selection.record({
                  bytesSent: buffer.byteLength,
                  bytesReceived: distributeBytes(body.length, index, remaining.length),
                  durationMs,
                  outcome: 'failure',
                });
                item.reject(new MlWorkerBusyError());
              }),
            );
            return;
          }

          if (response.status === 404 || response.status === 405) {
            this.markBatchUnsupported(endpoint.url);
          }
          // Record the failed batch attempt before isolating per-image failures via /predict.
          recordBatchFailure(remaining, body.length, durationMs);
          await Promise.allSettled(remaining.filter(({ item }) => !item.settled).map(({ item }) => replaySingle(item)));
          return;
        }

        let parsed: z.infer<typeof clipBatchResponseSchema>;
        try {
          parsed = clipBatchResponseSchema.parse(JSON.parse(body));
          if (parsed.results.length !== ready.length) {
            throw new Error('batch result length mismatch');
          }
        } catch {
          recordBatchFailure(remaining, body.length, Date.now() - requestStarted);
          await Promise.allSettled(remaining.filter(({ item }) => !item.settled).map(({ item }) => replaySingle(item)));
          return;
        }

        const durationMs = Date.now() - requestStarted;
        await Promise.all(
          ready.map(async ({ item, buffer }, index) => {
            if (item.settled) return;
            const { selection } = item.request.meta;
            try {
              await this.authorize(selection.endpoint);
            } catch (error) {
              if (item.settled) return;
              this.rejectCoalescedAuthorizeFailure(item, error, buffer.byteLength, durationMs);
              return;
            }
            if (item.settled) return;
            selection.record({
              bytesSent: buffer.byteLength,
              bytesReceived: distributeBytes(body.length, index, ready.length),
              durationMs,
              outcome: 'success',
            });
            item.resolve(parsed.results[index]);
          }),
        );
      } finally {
        detachAll();
      }
    });
  }

  private async measure(payload: ModelPayload): Promise<number> {
    if ('imagePath' in payload) {
      const { size } = await stat(payload.imagePath);
      return size;
    }
    return Buffer.byteLength(payload.text);
  }

  async detectBoundFaces(selection: MlSelection, imagePath: string, profile: DesktopModelProfile) {
    if (
      selection.workload !== MlWorkload.Face ||
      profile.workload !== 'face' ||
      profile.embeddingDimensions !== 512 ||
      profile.spec.fixtureKind !== 'image' ||
      profile.modelKey !== profile.spec.modelKey
    )
      throw new Error('producer_input_invalid');
    const { protocolVersion, modelKey, entries, models, preprocessingSha256 } = profile.spec;
    return this.predict(selection, { imagePath }, entries as MachineLearningRequest, {
      path: 'predict-face-bound',
      binding: { protocolVersion, modelKey, entries, models, preprocessingSha256 },
      parse: (value) => {
        const response = z
          .strictObject({
            protocolVersion: z.literal(1),
            modelKey: z.literal(profile.modelKey),
            preprocessingSha256: z.literal(profile.spec.preprocessingSha256),
            result: z.unknown(),
          })
          .parse(value);
        return parseBoundFaceResult(response.result);
      },
    });
  }

  async detectFaces(
    selection: MlSelection,
    imagePath: string,
    { modelName, minScore, eyeScores }: FaceDetectionOptions,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    const baseRequest = faceEntries({ modelName, minScore });
    let response: FacialRecognitionResponse;
    if (selection.desktopFace) {
      const size = await this.measure({ imagePath });
      if (!size || size > 16 * 1024 * 1024) throw new Error('desktop_input_size_invalid');
      const started = Date.now();
      let received = 0;
      let outcome: 'success' | 'failure' = 'failure';
      try {
        const runtimeOptions = desktopFaceRuntimeOptions({
          minScore,
          ...(eyeScores === true && { computeEyeScore: true }),
        });
        const result = await selection.desktopFace({ imagePath }, baseRequest, runtimeOptions);
        response = parseBoundFaceResult(result);
        received = Buffer.byteLength(JSON.stringify(result));
        outcome = 'success';
      } finally {
        selection.record({ bytesSent: size, bytesReceived: received, durationMs: Date.now() - started, outcome });
      }
    } else {
      const request: FacialRecognitionRequest = eyeScores
        ? {
            [ModelTask.FACIAL_RECOGNITION]: {
              ...baseRequest[ModelTask.FACIAL_RECOGNITION],
              [ModelType.RECOGNITION]: {
                ...baseRequest[ModelTask.FACIAL_RECOGNITION][ModelType.RECOGNITION],
                options: { eyeScores: true },
              },
            },
          }
        : baseRequest;
      try {
        response = await this.predictOrWait<FacialRecognitionResponse>(selection, { imagePath }, request, signal);
      } catch (error) {
        // Older or offline HTTP workers can fail with 400/422/500/503 when the optional landmark model
        // for inline eye scores cannot be loaded. Retry once without eyeScores so face detection continues.
        const canRetryWithoutEyeScores =
          eyeScores === true &&
          !signal?.aborted &&
          error instanceof Error &&
          !(error instanceof MachineLearningTransportError) &&
          !(error instanceof MlWorkerBusyError) &&
          !(error instanceof MachineLearningModelRuntimeUnavailableError) &&
          !(error instanceof MachineLearningBindingRefusedError) &&
          /failed with status (?:400|422|500|503):/.test(error.message);
        if (!canRetryWithoutEyeScores) {
          throw error;
        }
        response = await this.predictOrWait<FacialRecognitionResponse>(selection, { imagePath }, baseRequest, signal);
      }
    }
    signal?.throwIfAborted();
    const isValidEyeScore = (value: unknown): value is number | null =>
      value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1);
    const faces = response[ModelTask.FACIAL_RECOGNITION].map((face) => {
      const { eyesOpen, eyeSharpness, ...rest } = face;
      if (
        eyeScores === true &&
        eyesOpen !== undefined &&
        eyeSharpness !== undefined &&
        isValidEyeScore(eyesOpen) &&
        isValidEyeScore(eyeSharpness)
      ) {
        return { ...rest, eyesOpen, eyeSharpness };
      }
      return rest;
    });
    return {
      imageHeight: response.imageHeight,
      imageWidth: response.imageWidth,
      faces,
    };
  }

  setDesktopPoolSelector(selector: DesktopPoolSelector | null) {
    this.desktopPoolSelector = selector;
  }

  async selectV3DesktopPool(
    selection: MlSelection,
    options: {
      workloadKey: string;
      modelName: string;
      jobId?: string | null;
      ownerId?: string;
      guestOwnerId?: string;
      sourceAssetId?: string;
      requireReady?: boolean;
      priority?: number;
      runtimeOptions?: Record<string, unknown>;
      assertConfig?: (tx?: Transaction<DB>) => Promise<void>;
    },
  ): Promise<MlSelection> {
    if (!this.desktopPoolSelector) return selection;
    return this.desktopPoolSelector(selection, {
      jobId: options.jobId,
      ownerId: options.ownerId,
      guestOwnerId: options.guestOwnerId,
      ...(options.sourceAssetId && { sourceAssetId: options.sourceAssetId }),
      requireReady: options.requireReady,
      modelName: options.modelName,
      workloadKey: options.workloadKey,
      priority: options.priority,
      runtimeOptions: options.runtimeOptions,
      assertConfig: options.assertConfig ?? (() => Promise.resolve()),
    });
  }

  /** FL-1058: the owner's own Frameleaf Desktop helpers take a gallery guest's selfie, outside the queue. */
  selectGuestFacePool(selection: MlSelection, ownerId: string, requireReady = false): Promise<MlSelection> {
    if (selection.workload !== MlWorkload.Face) return Promise.resolve(selection);
    if (!this.desktopPoolSelector) throw new Error('desktop_pool_authority_unavailable');
    const face = structuredClone(this.config.facialRecognition);
    return this.desktopPoolSelector(selection, {
      guestOwnerId: ownerId,
      requireReady,
      modelName: face.modelName,
      face,
      assertConfig: (tx?: Transaction<DB>) => this.assertDesktopFaceConfig(selection, faceEntries(face), tx, face),
    });
  }

  async selectBackgroundPool(
    selection: MlSelection,
    jobId?: string | null,
    requireReady = false,
    /** Whose work this is, for work outside a queued job that recorded its photo. */
    origin: Pick<DesktopPoolOptions, 'ownerId' | 'sourceAssetId'> = {},
  ): Promise<MlSelection> {
    const allowLiveClipText = !jobId && selection.workload === MlWorkload.Clip;
    // An enrichment plan describes photos outside the queue and says which photo each one is.
    const allowPlanDescription = !!origin.sourceAssetId && selection.workload === MlWorkload.Enrichment;
    if (
      (!queueExecution.getStore() && !allowLiveClipText && !allowPlanDescription) ||
      ![MlWorkload.Clip, MlWorkload.Ocr, MlWorkload.Face, MlWorkload.Enrichment].includes(selection.workload)
    )
      return selection;
    if (!this.desktopPoolSelector) throw new Error('desktop_pool_authority_unavailable');
    // FD-31: only a description request reaches here for enrichment (`MlSelectionRequest.description`).
    if (selection.workload === MlWorkload.Enrichment) {
      const modelName = this.config.imageDescription.modelName;
      return this.desktopPoolSelector(selection, {
        jobId,
        ...(origin.sourceAssetId && { sourceAssetId: origin.sourceAssetId }),
        ...(requireReady && { requireReady }),
        modelName,
        description: { modelName },
        assertConfig: (tx?: Transaction<DB>) => this.assertDesktopDescriptionConfig(selection, modelName, tx),
      });
    }
    const ocr = selection.workload === MlWorkload.Ocr ? structuredClone(this.config.ocr) : undefined;
    const face = selection.workload === MlWorkload.Face ? structuredClone(this.config.facialRecognition) : undefined;
    const modelName = face?.modelName ?? ocr?.modelName ?? this.config.clip.modelName;
    return this.desktopPoolSelector(selection, {
      jobId,
      ...(allowLiveClipText && origin.ownerId && { ownerId: origin.ownerId }),
      ...(requireReady && { requireReady }),
      modelName,
      ...(ocr && { ocr }),
      ...(face && { face }),
      assertConfig: (tx?: Transaction<DB>) =>
        face
          ? this.assertDesktopFaceConfig(selection, faceEntries(face), tx, face)
          : ocr
            ? this.assertDesktopOcrConfig(selection, ocrEntries(ocr), tx, ocr)
            : this.assertDesktopPoolConfig(selection, modelName, tx),
    });
  }

  async assertDesktopPoolConfig(
    selection: Pick<MlSelection, 'kind' | 'endpoint'>,
    modelName: string,
    tx?: Transaction<DB>,
  ): Promise<void> {
    const current =
      this.configRepo && this.metadataRepo
        ? (
            await readConfig({
              configRepo: this.configRepo,
              metadataRepo: tx ? new SystemMetadataRepository(tx) : this.metadataRepo,
              logger: this.logger,
            })
          ).machineLearning
        : this.config;
    if (
      !current.enabled ||
      !current.clip.enabled ||
      current.clip.modelName !== modelName ||
      (selection.kind === MlDestinationKind.Local && !current.urls.includes(selection.endpoint.url))
    )
      throw new Error('desktop_pool_config_changed');
  }

  async assertDesktopDescriptionConfig(
    selection: Pick<MlSelection, 'kind' | 'endpoint'>,
    modelName: string,
    tx?: Transaction<DB>,
  ): Promise<void> {
    const current =
      this.configRepo && this.metadataRepo
        ? (
            await readConfig({
              configRepo: this.configRepo,
              metadataRepo: tx ? new SystemMetadataRepository(tx) : this.metadataRepo,
              logger: this.logger,
            })
          ).machineLearning
        : this.config;
    if (
      !current.enabled ||
      !current.imageDescription.enabled ||
      current.imageDescription.modelName !== modelName ||
      (selection.kind === MlDestinationKind.Local && !current.urls.includes(selection.endpoint.url))
    )
      throw new Error('desktop_pool_config_changed');
  }

  async assertDesktopOcrConfig(
    selection: Pick<MlSelection, 'kind' | 'endpoint'>,
    entries: unknown,
    tx?: Transaction<DB>,
    expected?: MachineLearningConfig['ocr'],
  ): Promise<void> {
    const current =
      this.configRepo && this.metadataRepo
        ? (
            await readConfig({
              configRepo: this.configRepo,
              metadataRepo: tx ? new SystemMetadataRepository(tx) : this.metadataRepo,
              logger: this.logger,
            })
          ).machineLearning
        : this.config;
    if (
      !current.enabled ||
      !current.ocr.enabled ||
      (expected
        ? canonicalJson(current.ocr) !== canonicalJson(expected)
        : canonicalJson(ocrEntries(current.ocr)) !== canonicalJson(entries)) ||
      (selection.kind === MlDestinationKind.Local && !current.urls.includes(selection.endpoint.url))
    )
      throw new Error('desktop_pool_config_changed');
  }

  async assertDesktopFaceConfig(
    selection: Pick<MlSelection, 'kind' | 'endpoint'>,
    entries: unknown,
    tx?: Transaction<DB>,
    expected?: MachineLearningConfig['facialRecognition'],
  ): Promise<void> {
    const current =
      this.configRepo && this.metadataRepo
        ? (
            await readConfig({
              configRepo: this.configRepo,
              metadataRepo: tx ? new SystemMetadataRepository(tx) : this.metadataRepo,
              logger: this.logger,
            })
          ).machineLearning
        : this.config;
    if (
      !current.enabled ||
      !current.facialRecognition.enabled ||
      (expected
        ? canonicalJson(current.facialRecognition) !== canonicalJson(expected)
        : canonicalJson(faceEntries(current.facialRecognition)) !== canonicalJson(entries)) ||
      (selection.kind === MlDestinationKind.Local && !current.urls.includes(selection.endpoint.url))
    )
      throw new Error('desktop_pool_config_changed');
  }

  async captureClipRead() {
    if (this.clipIndex) return this.clipIndex.captureRead();
    return {
      assertCurrent: () => Promise.resolve(),
      publish: <T>(write: () => Promise<T>) => write(),
    };
  }

  async clipCacheKey(modelName: string, language?: string): Promise<string> {
    const selected = await this.clipIndex?.selectProfile(modelName, 'text', language);
    return selected ? `${selected.binding.revisionId}:${selected.profile.modelKey}` : 'legacy';
  }

  /**
   * A search model the admitted desktop index does not hold is still allowed: saving it empties the library's
   * vectors, as any model change does, and returns the index to unadmitted for the new model's space
   * (`DatabaseRepository.deleteAllSearchEmbeddings`). Only an index that cannot be read stops the save.
   */
  async assertClipModel(modelName: string): Promise<void> {
    try {
      await this.clipIndex?.selectProfile(modelName, 'image');
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'desktop_clip_profile_unavailable') throw error;
    }
  }

  /** The desktop vector index is admitted for another model than the saved one, so its vectors must go. */
  async clipIndexStale(modelName: string): Promise<boolean> {
    const admitted = await this.clipIndex?.modelName();
    return admitted !== undefined && admitted !== modelName;
  }

  /**
   * The producer key a Frameleaf Cloud vector of the image encoder `modelKey` is stored under, so the library
   * keeps one key (`DesktopClipIndexRepository.storageKey`); undefined when it must not be stored.
   */
  async cloudClipStorageKey(modelKey: string): Promise<string | undefined> {
    return this.clipIndex ? this.clipIndex.storageKey(modelKey) : modelKey;
  }

  /**
   * Ask the worker to check a person's own Hugging Face search model and report its embedding size.
   * A model the worker refused throws `CustomClipModelRefusedError` with its explanation for the person.
   */
  async getCustomClipDimSize(selection: MlSelection, modelName: string): Promise<number> {
    await this.authorize(selection.endpoint);
    const response = await fetch(new URL('clip/custom-model', selection.endpoint.url), {
      method: 'POST',
      headers: { ...this.authHeaders(selection.endpoint), 'content-type': 'application/json' },
      body: JSON.stringify({ modelName }),
      signal: AbortSignal.timeout(60_000),
      redirect: 'error',
    });
    if (response.status === 422) {
      const { detail } = z.object({ detail: z.string().min(1).max(1000) }).parse(await response.json());
      throw new CustomClipModelRefusedError(detail);
    }
    if (!response.ok) {
      throw new Error(`custom model check returned ${response.status}`);
    }
    return z
      .object({ dimSize: z.int().min(CUSTOM_CLIP_DIM_SIZE.min).max(CUSTOM_CLIP_DIM_SIZE.max) })
      .parse(await response.json()).dimSize;
  }

  /**
   * One request of a step that records processing failures (search, faces, text). A worker that dropped the
   * connection (restarting, out of memory) makes the job wait and try again a few times, as descriptions do
   * (FL-676), instead of counting toward setting the photo aside as unreadable.
   */
  private async predictOrWait<T>(
    selection: MlSelection,
    payload: ModelPayload,
    request: MachineLearningRequest,
    signal?: AbortSignal,
  ): Promise<T> {
    try {
      return await this.predict<T>(selection, payload, request, undefined, signal);
    } catch (error) {
      if (error instanceof MachineLearningTransportError) {
        deferJobOnTransientFailure('destination-unavailable', TRANSPORT_DEFERRAL_ATTEMPTS);
      }
      throw error;
    }
  }

  async encodeImage(selection: MlSelection, imagePath: string, { modelName }: MachineLearningConfig['clip']) {
    const selected = this.clipIndex ? await this.clipIndex.selectProfile(modelName, 'image') : undefined;
    if (selected) return this.encodeAdmittedClip(selection, { imagePath }, selected);
    const request = { [ModelTask.SEARCH]: { [ModelType.VISUAL]: { modelName } } };
    const response = await this.predictOrWait<ClipVisualResponse>(selection, { imagePath }, request);
    if (this.clipIndex && (await this.clipIndex.getActive())) throw new Error('desktop_clip_index_changed');
    return this.withLocalClipKey(modelName, response[ModelTask.SEARCH]);
  }

  /**
   * FL-2056: a vector from this server's own AI is stored under the producer key a Frameleaf Cloud vector of the same
   * pinned model gets (`cloudClipStorageKey`), so both read as one index and Need a date, landmark inference and
   * album suggestions compare them. A model the release does not pin (a person's own) has no key and stays legacy.
   */
  private async withLocalClipKey(modelName: string, embedding: string): Promise<ClipEmbedding> {
    const modelKey = await this.localClipStorageKey(modelName);
    return modelKey ? { embedding, modelKey } : embedding;
  }

  /** FL-2056: the producer key this server's own AI's vectors of `modelName` are stored under; undefined: none. */
  async localClipStorageKey(modelName: string): Promise<string | undefined> {
    const pinned = localPinnedProfile(MlWorkload.Clip, modelName);
    return pinned ? this.cloudClipStorageKey(pinned.modelKey) : undefined;
  }

  /**
   * Encode multiple images with CLIP in batched `/predict-batch` requests (up to 16 images per HTTP call),
   * falling back cleanly to per-image `encodeImage` for desktop/cloud destinations, admitted desktop CLIP
   * indices (which require `/predict-bound`), or older workers that answer 404/405 to `/predict-batch`.
   */
  async encodeImages(
    selection: MlSelection,
    imagePaths: readonly string[],
    clipConfig: MachineLearningConfig['clip'],
    signal?: AbortSignal,
    onProgress?: () => Promise<void> | void,
  ): Promise<ClipEmbedding[]> {
    if (imagePaths.length === 0) return [];
    if (imagePaths.length === 1) return [await this.encodeImage(selection, imagePaths[0], clipConfig)];

    const fallbackSequential = async (paths: readonly string[]) => {
      const results: ClipEmbedding[] = [];
      for (const [index, imagePath] of paths.entries()) {
        signal?.throwIfAborted();
        if (index > 0) {
          await onProgress?.();
          signal?.throwIfAborted();
        }
        results.push(await this.encodeImage(selection, imagePath, clipConfig));
      }
      return results;
    };

    if (selection.desktopClip || selection.endpoint.cloud) {
      return fallbackSequential(imagePaths);
    }

    const selected = await this.clipIndex?.selectProfile(clipConfig.modelName, 'image');
    if (selected) {
      return fallbackSequential(imagePaths);
    }

    if (this.isBatchUnsupported(selection.endpoint.url)) {
      return fallbackSequential(imagePaths);
    }

    const embeddings: ClipEmbedding[] = [];
    for (let offset = 0; offset < imagePaths.length; offset += MAX_PREDICT_BATCH_IMAGES) {
      signal?.throwIfAborted();
      if (offset > 0) {
        await onProgress?.();
        signal?.throwIfAborted();
      }
      const chunk = imagePaths.slice(offset, offset + MAX_PREDICT_BATCH_IMAGES);
      if (chunk.length === 1) {
        embeddings.push(await this.encodeImage(selection, chunk[0], clipConfig));
        continue;
      }
      const batchResult = await this.predictClipBatch(selection, chunk, clipConfig.modelName, signal);
      if (batchResult === 'unsupported') {
        embeddings.push(...(await fallbackSequential(imagePaths.slice(offset))));
        return embeddings;
      }
      for (const embedding of batchResult) {
        embeddings.push(await this.withLocalClipKey(clipConfig.modelName, embedding));
      }
    }
    return embeddings;
  }

  private async predictClipBatch(
    selection: MlSelection,
    imagePaths: readonly string[],
    modelName: string,
    signal?: AbortSignal,
  ): Promise<string[] | 'unsupported'> {
    const config: ClipVisualRequest = { [ModelTask.SEARCH]: { [ModelType.VISUAL]: { modelName } } };
    const formData = new FormData();
    formData.append('entries', JSON.stringify(config));
    let bytesSent = 0;
    for (const [index, imagePath] of imagePaths.entries()) {
      // FL-721 (spec §8.2): a sealed image is decrypted in memory
      const fileBuffer = await readPlainFile(imagePath);
      bytesSent += fileBuffer.byteLength;
      formData.append('images', new Blob([new Uint8Array(fileBuffer)]), `frame-${index}.jpg`);
    }

    const started = Date.now();
    const usage = (outcome: MlUsage['outcome'], bytesReceived: number): MlUsage => ({
      bytesSent,
      bytesReceived,
      durationMs: Date.now() - started,
      outcome,
    });
    const target = `${selection.kind} destination ${selection.destinationId}`;

    let response: Response;
    let body: string;
    try {
      await this.authorize(selection.endpoint);
      ({ response, body } = await fetchJobText(new URL('predict-batch', selection.endpoint.url), {
        method: 'POST',
        headers: this.authHeaders(selection.endpoint),
        body: formData,
        redirect: 'error',
        ...(signal && { signal }),
      }));
      await this.authorize(selection.endpoint);
    } catch (error: Error | unknown) {
      this.probeCache.delete(selection.endpoint.url);
      selection.record(usage('failure', 0));
      const message = `Machine learning batch request '${this.redact(config)}' to ${target} failed: ${error instanceof Error ? error.message : String(error)}`;
      if (isConnectionFailure(error)) {
        deferJobOnTransientFailure('destination-unavailable', TRANSPORT_DEFERRAL_ATTEMPTS);
        throw new MachineLearningTransportError(message, { cause: error });
      }
      throw new Error(message, { cause: error });
    }

    if (!response.ok) {
      if (response.status === 404 || response.status === 405) {
        this.markBatchUnsupported(selection.endpoint.url);
        return 'unsupported';
      }
      selection.record(usage('failure', body.length));
      if (response.status === 422 && readDetail(body) === 'model_runtime_unavailable') {
        throw new MachineLearningModelRuntimeUnavailableError(
          `Machine learning request '${this.redact(config)}' to ${target} names a model this worker can't run`,
        );
      }
      if (response.status === 503) {
        let detail: unknown;
        try {
          detail = JSON.parse(body)?.detail;
        } catch {
          // Unknown errors retain the ordinary failure path.
        }
        if (detail === 'ml_worker_busy') this.refuseBusyWorker();
      }
      throw new Error(
        `Machine learning batch request '${this.redact(config)}' to ${target} failed with status ${response.status}: ${response.statusText}`,
      );
    }

    let parsed: z.infer<typeof clipBatchResponseSchema>;
    try {
      parsed = clipBatchResponseSchema.parse(JSON.parse(body));
      if (parsed.results.length !== imagePaths.length) {
        throw new Error('batch result length mismatch');
      }
    } catch (error) {
      selection.record(usage('failure', body.length));
      throw new Error(
        `Machine learning batch request '${this.redact(config)}' to ${target} returned an invalid response`,
        { cause: error },
      );
    }

    if (await this.clipIndex?.getActive()) throw new Error('desktop_clip_index_changed');
    selection.record(usage('success', body.length));
    return parsed.results.map((item) => item[ModelTask.SEARCH]);
  }

  /**
   * Smart search once a desktop has been granted it: every vector is made under a catalogue identity of the
   * admitted embedding space, by a desktop or by this server's own AI. There is no asking by model name.
   *
   * The index was admitted under the keys of the first desktop's runtime revision. This server's AI is one
   * build and answers only under the key of its own revision, so it is asked under each revision's key of
   * the same encoder until it serves one, and that one is remembered for the destination. The vector is
   * stored under the admitted key either way: the keys name one embedding space, and the library keeps one
   * producer key. When the AI serves none of them (its build is not a catalogue runtime revision, or its
   * model files differ) the request fails, by name, and nothing is written.
   */
  private async encodeAdmittedClip(
    selection: MlSelection,
    payload: ModelPayload,
    selected: { binding: DesktopClipIndexBinding; profile: DesktopModelProfile; equivalents?: DesktopModelProfile[] },
  ) {
    const finish = async <T>(result: T) => {
      await this.clipIndex!.assertCurrent(selected.binding);
      return result;
    };
    // A desktop is asked under the key its task was made for; the broker finds the desktop that holds it.
    if (selection.desktopClip) return finish(await this.encodeBoundClip(selection, payload, selected.profile));
    const memory = `${selection.endpoint.url}\u{0}${selected.profile.modelKey}`;
    const served = this.servedIdentity.get(memory);
    const profiles = [selected.profile, ...(selected.equivalents ?? [])].toSorted(
      (a, b) => Number(b.modelKey === served) - Number(a.modelKey === served),
    );
    let refusal: MachineLearningBindingRefusedError | undefined;
    for (const profile of profiles) {
      try {
        const result = await this.encodeBoundClip(selection, payload, profile);
        if (this.servedIdentity.size > 256) this.servedIdentity.clear();
        this.servedIdentity.set(memory, profile.modelKey);
        return finish({ ...result, modelKey: selected.profile.modelKey });
      } catch (error) {
        if (!(error instanceof MachineLearningBindingRefusedError)) throw error;
        refusal ??= error;
      }
    }
    this.servedIdentity.delete(memory);
    this.logger.warn(
      `Smart search on ${selection.kind} destination ${selection.destinationId} failed: ${refusal!.message}`,
    );
    throw refusal!;
  }

  async encodeBoundClip(selection: MlSelection, payload: ModelPayload, profile: DesktopModelProfile) {
    const image = 'imagePath' in payload;
    if (
      ![MlWorkload.Clip, MlWorkload.PetRecognition].includes(selection.workload) ||
      image === 'text' in payload ||
      image !== (profile.spec.fixtureKind === 'image') ||
      profile.modelKey !== profile.spec.modelKey
    )
      throw new Error('producer_input_invalid');
    const size = await this.measure(payload);
    if (!size || size > 16 * 1024 * 1024) throw new Error('producer_input_invalid');
    const { protocolVersion, modelKey, entries, models, preprocessingSha256 } = profile.spec;
    const parse = (value: unknown) => {
      const parsed = z
        .strictObject({
          protocolVersion: z.union([z.literal(1), z.literal(3)]),
          modelKey: z.literal(profile.modelKey),
          preprocessingSha256: z.literal(profile.spec.preprocessingSha256),
          result: z.unknown(),
        })
        .parse(value);
      return parseBoundClipResult(parsed.result, profile);
    };
    if (selection.desktopClip) {
      const started = Date.now();
      let received = 0;
      let outcome: 'success' | 'failure' = 'failure';
      try {
        const result = await selection.desktopClip(payload, profile);
        received = Buffer.byteLength(JSON.stringify(result));
        const value = parse({ protocolVersion, modelKey, preprocessingSha256, result });
        outcome = 'success';
        return value;
      } finally {
        selection.record({ bytesSent: size, bytesReceived: received, durationMs: Date.now() - started, outcome });
      }
    }
    return this.predict(selection, payload, entries as MachineLearningRequest, {
      binding: { protocolVersion, modelKey, entries, models, preprocessingSha256 },
      parse,
    });
  }

  async encodeText(selection: MlSelection, text: string, options: TextEncodingOptions) {
    const result = await this.encodeTextWithProvenance(selection, text, options);
    return typeof result === 'string' ? result : result.embedding;
  }

  /**
   * Encode multiple text prompts with CLIP in batched `/predict-text-batch` requests (up to 64 prompts per HTTP call),
   * falling back cleanly to per-prompt `encodeText` for desktop/cloud destinations, admitted desktop CLIP
   * indices, or older workers that answer 404/405 to `/predict-text-batch`.
   */
  async encodeTextBatch(
    selection: MlSelection,
    texts: readonly string[],
    options: TextEncodingOptions,
    signal?: AbortSignal,
  ): Promise<string[]> {
    if (texts.length === 0) return [];
    if (texts.length === 1) return [await this.encodeText(selection, texts[0], options)];

    const fallbackSequential = async (items: readonly string[]) => {
      const results: string[] = [];
      for (const text of items) {
        signal?.throwIfAborted();
        results.push(await this.encodeText(selection, text, options));
      }
      return results;
    };

    if (selection.endpoint.cloud) {
      throw new CloudJobsUnavailableError('search text');
    }
    if (selection.desktopClip) {
      return fallbackSequential(texts);
    }
    const selected = await this.clipIndex?.selectProfile(options.modelName, 'text', options.language);
    if (selected) {
      return fallbackSequential(texts);
    }
    if ((this.textBatchUnsupported.get(selection.endpoint.url) ?? 0) > Date.now()) {
      return fallbackSequential(texts);
    }

    const embeddings: string[] = [];
    for (let offset = 0; offset < texts.length; offset += MAX_PREDICT_BATCH_TEXTS) {
      signal?.throwIfAborted();
      const chunk = texts.slice(offset, offset + MAX_PREDICT_BATCH_TEXTS);
      if (chunk.length === 1) {
        embeddings.push(await this.encodeText(selection, chunk[0], options));
        continue;
      }
      const batchResult = await this.predictClipTextBatch(selection, chunk, options, signal);
      if (batchResult === 'unsupported') {
        embeddings.push(...(await fallbackSequential(texts.slice(offset))));
        return embeddings;
      }
      if (await this.clipIndex?.getActive()) throw new Error('desktop_clip_index_changed');
      embeddings.push(...batchResult);
    }
    return embeddings;
  }

  private async predictClipTextBatch(
    selection: MlSelection,
    texts: readonly string[],
    { language, modelName }: TextEncodingOptions,
    signal?: AbortSignal,
  ): Promise<string[] | 'unsupported'> {
    const config = { [ModelTask.SEARCH]: { [ModelType.TEXTUAL]: { modelName, options: { language } } } };
    const serializedTexts = JSON.stringify(texts);
    const formData = new FormData();
    formData.append('entries', JSON.stringify(config));
    formData.append('texts', serializedTexts);
    const bytesSent = Buffer.byteLength(serializedTexts);

    const started = Date.now();
    const usage = (outcome: MlUsage['outcome'], bytesReceived: number): MlUsage => ({
      bytesSent,
      bytesReceived,
      durationMs: Date.now() - started,
      outcome,
    });
    const target = `${selection.kind} destination ${selection.destinationId}`;

    let response: Response;
    let body: string;
    try {
      await this.authorize(selection.endpoint);
      ({ response, body } = await fetchJobText(new URL('predict-text-batch', selection.endpoint.url), {
        method: 'POST',
        headers: this.authHeaders(selection.endpoint),
        body: formData,
        redirect: 'error',
        ...(signal && { signal }),
      }));
      await this.authorize(selection.endpoint);
    } catch (error: Error | unknown) {
      this.probeCache.delete(selection.endpoint.url);
      selection.record(usage('failure', 0));
      const message = `Machine learning text batch request '${this.redact(config)}' to ${target} failed: ${error instanceof Error ? error.message : String(error)}`;
      if (isConnectionFailure(error)) {
        deferJobOnTransientFailure('destination-unavailable', TRANSPORT_DEFERRAL_ATTEMPTS);
        throw new MachineLearningTransportError(message, { cause: error });
      }
      throw new Error(message, { cause: error });
    }

    if (!response.ok) {
      if (response.status === 404 || response.status === 405) {
        this.textBatchUnsupported.set(selection.endpoint.url, Date.now() + MODEL_RUNTIME_UNAVAILABLE_TTL_MS);
        return 'unsupported';
      }
      selection.record(usage('failure', body.length));
      if (response.status === 422 && readDetail(body) === 'model_runtime_unavailable') {
        throw new MachineLearningModelRuntimeUnavailableError(
          `Machine learning request '${this.redact(config)}' to ${target} names a model this worker can't run`,
        );
      }
      if (response.status === 503) {
        let detail: unknown;
        try {
          detail = JSON.parse(body)?.detail;
        } catch {
          // Unknown errors retain the ordinary failure path.
        }
        if (detail === 'ml_worker_busy') this.refuseBusyWorker();
      }
      throw new Error(
        `Machine learning text batch request '${this.redact(config)}' to ${target} failed with status ${response.status}: ${response.statusText}`,
      );
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(body) as Record<string, unknown>;
    } catch (error) {
      selection.record(usage('failure', body.length));
      throw new Error(`Invalid JSON from machine learning text batch request to ${target}`, { cause: error });
    }
    const items = parsed[ModelTask.SEARCH];
    if (!Array.isArray(items) || items.length !== texts.length || items.some((item) => typeof item !== 'string')) {
      selection.record(usage('failure', body.length));
      throw new Error(`Invalid text batch response from ${target}`);
    }
    selection.record(usage('success', body.length));
    return items;
  }

  async encodeTextWithProvenance(selection: MlSelection, text: string, { language, modelName }: TextEncodingOptions) {
    // FL-455: search text is always encoded on this network, never on Frameleaf Cloud
    if (selection.endpoint.cloud) {
      throw new CloudJobsUnavailableError('search text');
    }
    const selected = await this.clipIndex?.selectProfile(modelName, 'text', language);
    if (selected) return this.encodeAdmittedClip(selection, { text }, selected);
    const request = { [ModelTask.SEARCH]: { [ModelType.TEXTUAL]: { modelName, options: { language } } } };
    const response = await this.predict<ClipTextualResponse>(selection, { text }, request);
    if (await this.clipIndex?.getActive()) throw new Error('desktop_clip_index_changed');
    return response[ModelTask.SEARCH];
  }

  async ocr(
    selection: MlSelection,
    imagePath: string,
    { modelName, minDetectionScore, minRecognitionScore, maxResolution }: OcrOptions,
  ) {
    const request = ocrEntries({ modelName, minDetectionScore, minRecognitionScore, maxResolution });
    if (selection.desktopOcr) {
      const started = Date.now();
      const size = await this.measure({ imagePath });
      if (!size || size > 16 * 1024 * 1024) throw new Error('desktop_input_size_invalid');
      let received = 0;
      let outcome: 'success' | 'failure' = 'failure';
      try {
        const runtimeOptions = desktopOcrRuntimeOptions({
          modelName,
          minDetectionScore,
          minRecognitionScore,
          maxResolution,
        });
        const result = await selection.desktopOcr({ imagePath }, request, runtimeOptions);
        const response = parseBoundOcrResult(result);
        received = Buffer.byteLength(JSON.stringify(result));
        outcome = 'success';
        return response.ocr;
      } finally {
        selection.record({ bytesSent: size, bytesReceived: received, durationMs: Date.now() - started, outcome });
      }
    }
    const response = await this.predictOrWait<OcrResponse>(selection, { imagePath }, request);
    return response[ModelTask.OCR];
  }

  async describeImage(
    selection: MlSelection,
    imagePath: string,
    options: ImageDescriptionOptions,
    nsfw?: NsfwDetectionResult,
    prompt?: string,
    desktopPromptParams?: Record<string, unknown>,
  ) {
    return (await this.describeImageRun(selection, imagePath, options, nsfw, prompt, desktopPromptParams)).result;
  }

  /**
   * `describeImage`, also saying which model answered (the configured one or its fallback) and
   * where the worker ran it, for the hardware benchmark (FL-427).
   */
  async describeImageRun(
    selection: MlSelection,
    imagePath: string,
    { modelName, acceleration, fallbackModelName, device }: ImageDescriptionOptions,
    nsfw?: NsfwDetectionResult,
    prompt?: string,
    desktopPromptParams?: Record<string, unknown>,
  ): Promise<ImageDescriptionRun> {
    const buildRequest = (effectiveModelName: string) => ({
      [ModelTask.IMAGE_DESCRIPTION]: {
        [ModelType.VISUAL]: {
          modelName: effectiveModelName,
          options: { acceleration, device, nsfw, external_prompt: prompt },
        },
      },
    });

    // The fallback model is retried on the same destination only, and never on a cloud
    // destination: the admin picked one primary model for cloud work. Florence runs on torch, which
    // the CPU and CUDA images ship and the OpenVINO image doesn't; on a CPU-only worker it is the
    // only description model that loads.
    const florenceUnavailable =
      acceleration === MachineLearningHardwareAcceleration.OpenVino &&
      !!fallbackModelName &&
      isFlorenceImageDescriptionModel(fallbackModelName);
    if (selection.desktopDescription) {
      // FD-31 + v3: a desktop runs the catalogue's GGUF build of the configured model with structured runtimeOptions.
      const profile = desktopDescriptionProfile(modelName);
      const started = Date.now();
      const size = await this.measure({ imagePath });
      if (!size || size > 16 * 1024 * 1024) throw new Error('desktop_input_size_invalid');
      let received = 0;
      let outcome: 'success' | 'failure' = 'failure';
      try {
        const hasCustomParams =
          desktopPromptParams !== undefined &&
          (Boolean(desktopPromptParams.template) ||
            Boolean(desktopPromptParams.extra) ||
            (Array.isArray(desktopPromptParams.names) && desktopPromptParams.names.length > 0) ||
            (desktopPromptParams.length !== undefined && desktopPromptParams.length !== 'medium'));
        const shouldSendRuntimeOptions = profile.spec.protocolVersion === 3 || hasCustomParams || nsfw !== undefined;
        const runtimeOptions = shouldSendRuntimeOptions
          ? desktopDescriptionRuntimeOptions({
              ...desktopPromptParams,
              ...(nsfw !== undefined ? { nsfwContext: { isNsfw: nsfw.isNsfw } } : {}),
              promptKind: 'photo',
            })
          : undefined;
        const result = await selection.desktopDescription(
          { imagePath },
          descriptionEntries(profile.modelName),
          runtimeOptions,
        );
        const response = parseBoundDescriptionResult(result);
        received = Buffer.byteLength(JSON.stringify(result));
        outcome = 'success';
        return { result: structuredClone(response[DESCRIPTION_TASK]), model: modelName, device: null };
      } finally {
        selection.record({ bytesSent: size, bytesReceived: received, durationMs: Date.now() - started, outcome });
      }
    }
    // A Frameleaf Cloud job names only the cloud model admission resolved (the routed SKU or the
    // catalogue's default, FL-183), never the local description setting (FL-146) or a model name.
    if (selection.kind === MlDestinationKind.FrameleafCloud) {
      if (!selection.cloudModelId) {
        throw new CloudJobsUnavailableError(selection.workload);
      }
      const body = await this.predict<ImageDescriptionResponse>(
        selection,
        { imagePath },
        buildRequest(selection.cloudModelId),
      );
      return describedBy(body[ModelTask.IMAGE_DESCRIPTION], selection.cloudModelId);
    }
    const candidateModels: string[] = [modelName];
    if (fallbackModelName && fallbackModelName !== modelName && !florenceUnavailable) {
      candidateModels.push(fallbackModelName);
    }
    // FL-676: a worker that said it can't run the configured model (the CPU image has no OpenVINO
    // GenAI for Qwen) is not asked again for a while; its photos go straight to the fallback.
    // The answer holds for one worker, model and acceleration: switching to CUDA must ask again.
    const runtimeKey = (model: string) => `${selection.endpoint.url}\n${acceleration}\n${model}`;
    const lacksRuntime = (model: string) => (this.modelsWithoutRuntime.get(runtimeKey(model)) ?? 0) > Date.now();
    const skipped = candidateModels.length > 1 && lacksRuntime(modelName);
    if (skipped) {
      candidateModels.shift();
    }

    let lastError: unknown;
    // The latest lost connection, unless a later candidate got a real answer (a runtime refusal does not
    // count: it says nothing about the model that could not be reached).
    let transportError: MachineLearningTransportError | undefined;
    for (const candidateModel of candidateModels) {
      try {
        const body = await this.predict<ImageDescriptionResponse>(
          selection,
          { imagePath },
          buildRequest(candidateModel),
        );
        if (candidateModel !== modelName && !skipped) {
          this.logger.warn(
            `Image description model '${modelName}' failed on destination ${selection.destinationId}; succeeded with fallback model '${candidateModel}'`,
          );
        }
        return describedBy(body[ModelTask.IMAGE_DESCRIPTION], candidateModel);
      } catch (error) {
        if (error instanceof JobDependencyUnavailable || error instanceof ServiceUnavailableException) throw error;
        lastError = error;
        if (error instanceof MachineLearningTransportError) {
          transportError = error;
        } else if (!(error instanceof MachineLearningModelRuntimeUnavailableError)) {
          transportError = undefined;
        }
        if (error instanceof MachineLearningModelRuntimeUnavailableError) {
          this.modelsWithoutRuntime.set(runtimeKey(candidateModel), Date.now() + MODEL_RUNTIME_UNAVAILABLE_TTL_MS);
          this.logger.warn(
            `Image description model '${candidateModel}' can't run on destination ${selection.destinationId} (its runtime isn't installed there)` +
              (candidateModel === modelName && candidateModels.length > 1
                ? `; using '${candidateModels.at(-1)}' there instead`
                : ''),
          );
          continue;
        }
        this.logger.warn(
          `Image description request to destination ${selection.destinationId} (model='${candidateModel}') failed: ${error instanceof Error ? error.message : error}`,
        );
      }
    }

    if (transportError) {
      // The worker dropped or refused the connection (it was restarting or overloaded). The job
      // waits and tries again a few times before it counts as a failure (FL-676).
      deferJobOnTransientFailure('destination-unavailable', TRANSPORT_DEFERRAL_ATTEMPTS);
      throw transportError;
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  /**
   * FL-1880: whether this destination can be sent a photo for the `pet-recognition` task. Frameleaf Cloud
   * and Frameleaf Desktop helpers take named, catalogued work only; pet recognition keeps its whole-photo
   * reading there.
   */
  canDetectPets(selection: MlSelection): boolean {
    if (selection.desktopTask) return true;
    return !(
      selection.endpoint.cloud ||
      selection.desktopClip ||
      selection.desktopOcr ||
      selection.desktopFace ||
      selection.desktopDescription
    );
  }

  /**
   * FL-1880: each pet in one image, most certain first, with a box in that image's pixels and the identity
   * embedding of its crop. The worker answers `{ "pet-recognition": [{ boundingBox, species, score,
   * embedding }], imageWidth, imageHeight }`; a photo with no cat, dog, bird or horse answers an empty list.
   */
  async detectPets(
    selection: MlSelection,
    imagePath: string,
    { detectorModel, identityModel, minScore }: { detectorModel: string; identityModel: string; minScore: number },
  ): Promise<{ pets: DetectedPet[]; imageWidth: number; imageHeight: number }> {
    const request: PetRecognitionRequest = {
      [ModelTask.PET_RECOGNITION]: {
        [ModelType.DETECTION]: { modelName: detectorModel, options: { minScore } },
        [ModelType.RECOGNITION]: { modelName: identityModel },
      },
    };
    const coordinate = z.number().min(0).max(100_000);
    const raw = selection.desktopTask
      ? await selection.desktopTask({
          workload: 'animal-detect',
          modelName: detectorModel,
          input: { imagePath },
          config: request,
        })
      : await this.predictOrWait<unknown>(selection, { imagePath }, request);
    const petEntrySchema = z.object({
      boundingBox: z.object({ x1: coordinate, y1: coordinate, x2: coordinate, y2: coordinate }),
      species: z.string().max(32),
      score: z.number().min(0).max(1),
      embedding: z.string().max(64 * 1024),
    });
    const rawObject = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : null;
    if (
      selection.desktopTask &&
      rawObject &&
      Array.isArray(rawObject.animals) &&
      !rawObject[ModelTask.PET_RECOGNITION]
    ) {
      const detected = z
        .object({
          animals: z
            .array(
              z.object({
                boundingBox: z.object({ x1: coordinate, y1: coordinate, x2: coordinate, y2: coordinate }),
                species: z.string().max(32),
                score: z.number().min(0).max(1),
                embedding: z
                  .string()
                  .max(64 * 1024)
                  .optional(),
              }),
            )
            .max(32),
          imageWidth: z.int().min(1),
          imageHeight: z.int().min(1),
        })
        .parse(rawObject);
      const pets: DetectedPet[] = [];
      for (const animal of detected.animals) {
        let embedding = animal.embedding;
        if (!embedding) {
          const embedRaw = await selection.desktopTask({
            workload: 'animal-embed',
            modelName: identityModel,
            input: { imagePath },
            config: { boundingBox: animal.boundingBox },
          });
          const embedParsed = z
            .object({
              embedding: z.string().max(64 * 1024),
            })
            .parse(embedRaw);
          embedding = embedParsed.embedding;
        }
        pets.push({
          boundingBox: animal.boundingBox,
          species: animal.species,
          score: animal.score,
          embedding,
        });
      }
      return {
        pets,
        imageWidth: detected.imageWidth,
        imageHeight: detected.imageHeight,
      };
    }
    const response = z
      .object({
        [ModelTask.PET_RECOGNITION]: z.array(petEntrySchema).max(32),
        imageWidth: z.int().min(1),
        imageHeight: z.int().min(1),
      })
      .parse(raw);
    return {
      pets: response[ModelTask.PET_RECOGNITION],
      imageWidth: response.imageWidth,
      imageHeight: response.imageHeight,
    };
  }

  async detectNsfw(selection: MlSelection, imagePath: string, { modelName, threshold, device }: NsfwDetectionOptions) {
    const request = {
      [ModelTask.NSFW_DETECTION]: {
        [ModelType.CLASSIFICATION]: { modelName, options: { threshold, device } },
      },
    };
    if (selection.desktopTask) {
      const raw = await selection.desktopTask({
        workload: 'nsfw-detection',
        modelName,
        input: { imagePath },
        config: request,
      });
      // Checked like any other answer: an empty one must never read as "not sensitive". A desktop uses its
      // model's own threshold, so the one in the settings decides here.
      const answer = (raw as Partial<NsfwDetectionResponse> | null)?.[ModelTask.NSFW_DETECTION] ?? raw;
      const { score, labels } = nsfwAnswerSchema.parse(answer);
      return { isNsfw: score >= threshold, score, labels };
    }
    const response = await this.predict<NsfwDetectionResponse>(selection, { imagePath }, request);
    return response[ModelTask.NSFW_DETECTION];
  }

  /**
   * What a restoration worker reports about its models (FL-114): each model's state, every
   * reason it is unavailable and the throughput its qualification measured. Metadata only; no
   * media is sent. Workload names the server does not know are dropped.
   */
  async getRestorationModels(
    endpoint: MlEndpoint,
    candidate?: { modelId: typeof LOCAL_RIFE_CANDIDATE_ID; fingerprint: string | null; signal: AbortSignal },
  ): Promise<RestorationCapabilityReport> {
    await this.authorize(endpoint);
    if (endpoint.cloud) {
      throw new Error('Frameleaf Cloud models come from its catalogue, not a restoration worker');
    }
    const url = new URL('restoration/models', endpoint.url);
    const timeout = AbortSignal.timeout(this.timeout());
    if (candidate) {
      url.searchParams.set('modelId', candidate.modelId);
      if (candidate.fingerprint) {
        url.searchParams.set('modelFingerprint', candidate.fingerprint);
      }
    }
    const response = await fetch(url, {
      headers: this.authHeaders(endpoint),
      signal: candidate ? AbortSignal.any([candidate.signal, timeout]) : timeout,
      redirect: 'error',
    });
    if (response.status === 404) {
      throw new Error('the destination does not run the restoration worker');
    }
    if (!response.ok) {
      throw new Error(`restoration models returned ${response.status}`);
    }
    const report = RestorationCapabilityReportSchema.parse(await response.json());
    await this.authorize(endpoint);
    const { photoModels, ...rest } = report;
    const photoOperations = verifiedPhotoOperations({ workloads: report.workloads, photoModels });
    return {
      ...rest,
      workloads: report.workloads.filter(isMlWorkload),
      ...(photoOperations.length > 0 && { photoOperations }),
    };
  }

  /**
   * Run one restoration inference on the selected destination (FL-114). This is the
   * `RestorationInference` FL-115's restoration worker calls for every still, preview clip and
   * video chunk.
   *
   * The selection must come from `selectRestorationDestination` (`src/utils/restoration.ts`):
   * anything else is refused, and a cloud destination is refused unless the person confirmed
   * it for this request. The source is only read, and FL-115 uploads only the crop, clip or
   * chunk the job needs. The restored file is a new file: `outputPath` is created exclusively,
   * so an existing file (the original included) can never be replaced, and it is kept only
   * when its size and sha256 match the worker's result. A failure names the destination and is
   * never retried anywhere else.
   */
  async restore(
    selection: RestorationSelection,
    input: RestorationInferenceInput,
    options: RestorationInferenceOptions,
  ): Promise<RestorationInferenceResult> {
    const admission = restorationAdmissionOf(selection);
    if (!admission) {
      throw new Error('A restoration runs only on a destination admitted by selectRestorationDestination');
    }
    const expected = workloadForMode(options.mode);
    if (selection.workload !== expected) {
      throw new Error(`A ${options.mode} restoration needs a ${expected} selection, not ${selection.workload}`);
    }
    if (selection.endpoint.cloud) {
      throw new CloudJobsUnavailableError(selection.workload);
    }
    if (CLOUD_ML_DESTINATION_KINDS.has(selection.kind) && !admission.cloudUploadConfirmed) {
      throw new Error(`Restoration on ${selection.kind} needs the person's confirmation that media leaves the network`);
    }

    const sourcePath = input.path;
    const outputPath = options.outputPath;
    if (resolve(sourcePath) === resolve(outputPath)) {
      throw new Error('A restoration never writes over its source');
    }

    const payload = RestorationWorkerRequestSchema.parse({
      protocol: RESTORATION_PROTOCOL,
      requestId: `${options.jobId}:${basename(outputPath)}`.slice(0, 200),
      // FL-933: a photo operation is named instead of a mode, never beside one
      ...(options.operation ? { operation: options.operation } : { mode: options.mode }),
      // FL-955: sent only when asked for, so a worker from before it is never handed an unknown field
      ...(options.allowHandTinted && { allowHandTinted: true }),
      // FL-423: the chosen model, which the worker runs exactly or refuses; left out, the worker chooses
      ...(options.modelId && { modelId: options.modelId }),
      ...(options.modelFingerprint && { modelFingerprint: options.modelFingerprint }),
      kind: input.kind,
      scale: options.operation ? 1 : options.upscale,
      // A photo operation returns its own pixel grid and ignores this box, whatever the photo's size.
      maxWidth: Math.max(options.operation ? 16 : 0, Math.min(options.maxWidth, RESTORATION_MAX_OUTPUT_EDGE)),
      maxHeight: Math.max(options.operation ? 16 : 0, Math.min(options.maxHeight, RESTORATION_MAX_OUTPUT_EDGE)),
      keepGrain: options.keepGrain,
      seed: 0,
      source: {
        width: input.width,
        height: input.height,
        durationMs: input.kind === 'video' ? Math.max(1, Math.round(input.durationSeconds * 1000)) : null,
      },
      // FL-162 Smooth motion on a local or LAN restoration worker (RIFE)
      ...(options.interpolationFactor && {
        interpolationFactor: options.interpolationFactor,
        trailingContextFrame: options.trailingContextFrame ?? false,
      }),
    });

    // Exclusive create: fails when anything already exists at the path.
    const output = await open(outputPath, 'wx');
    const target = `${selection.kind} destination ${selection.destinationId}`;
    const body = JSON.stringify(payload);
    const signal = AbortSignal.any([options.signal, AbortSignal.timeout(RESTORATION_REQUEST_TIMEOUT_MS)]);
    const started = Date.now();
    let attempted = false;
    let keep = false;
    let bytesSent = 0;
    let bytesReceived = 0;
    let response: Response | undefined;

    try {
      // A file-backed Blob streams the source instead of reading a whole video into memory.
      // At runtime it is the global Blob; the cast only bridges the node and DOM typings.
      const media = await openAsBlob(sourcePath);
      bytesSent = media.size + Buffer.byteLength(body);
      const form = new FormData();
      form.append('request', body);
      form.append('media', media as unknown as Blob, basename(sourcePath));

      attempted = true;
      try {
        await this.authorize(selection.endpoint);
        response = await fetch(new URL('restoration/restore', selection.endpoint.url), {
          method: 'POST',
          headers: this.authHeaders(selection.endpoint),
          body: form,
          signal,
          redirect: 'error',
        });
      } catch (error) {
        this.probeCache.delete(selection.endpoint.url);
        throw new RestorationWorkerError(
          'unreachable',
          null,
          `Restoration ${payload.requestId} to ${target} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }

      if (!response.ok) {
        const text = await response.text();
        bytesReceived = Buffer.byteLength(text);
        const refusal = RestorationWorkerErrorSchema.safeParse(this.parseJson(text));
        if (refusal.success) {
          throw new RestorationWorkerError(
            refusal.data.code,
            response.status,
            `Restoration ${payload.requestId} on ${target} was refused (${refusal.data.code}): ${refusal.data.message}`,
            refusal.data.modelId ?? null,
          );
        }
        throw new RestorationWorkerError(
          'protocol-error',
          response.status,
          `Restoration ${payload.requestId} on ${target} failed with status ${response.status}`,
        );
      }

      const result = this.parseRestorationResult(response, payload, target);
      if (!response.body) {
        throw new RestorationWorkerError('protocol-error', response.status, `Restoration ${target} sent no file`);
      }

      const hash = createHash('sha256');
      await pipeline(
        Readable.fromWeb(response.body as unknown as NodeReadableStream<Uint8Array>),
        async function* (chunks: AsyncIterable<Uint8Array>) {
          for await (const chunk of chunks) {
            hash.update(chunk);
            bytesReceived += chunk.length;
            yield chunk;
          }
        },
        // The stream closes the handle when it finishes or fails. With `autoClose: false` the
        // `close()` in `finally` never settled after a completed write, and the restoration hung.
        output.createWriteStream(),
      );

      const sha256 = hash.digest('hex');
      if (bytesReceived !== result.output.bytes || sha256 !== result.output.sha256) {
        throw new RestorationWorkerError(
          'protocol-error',
          response.status,
          `Restoration ${payload.requestId} from ${target} failed verification: received ${bytesReceived} bytes ` +
            `hashing to ${sha256}; the worker reported ${result.output.bytes} bytes hashing to ${result.output.sha256}`,
          result.model.id,
        );
      }

      await this.authorize(selection.endpoint);
      keep = true;
      selection.record({ bytesSent, bytesReceived, durationMs: Date.now() - started, outcome: 'success' });
      return {
        outputPath,
        width: result.output.width,
        height: result.output.height,
        modelName: result.model.id,
        // Keep legacy version strings compatible with existing previews.
        modelVersion: `${result.model.revision.slice(0, 12)}+${
          result.model.id === LOCAL_RIFE_CANDIDATE_ID ? result.model.fingerprint : result.model.fingerprint.slice(0, 12)
        }`,
      };
    } catch (error) {
      if (response?.body && !response.bodyUsed) {
        await response.body.cancel().catch(() => {});
      }
      if (attempted) {
        selection.record({ bytesSent, bytesReceived, durationMs: Date.now() - started, outcome: 'failure' });
      }
      throw error;
    } finally {
      await output.close().catch((error: unknown) => {
        this.logger.warn(`Could not close restoration output ${outputPath}: ${error}`);
      });
      if (!keep) {
        // Only ever the file this call created exclusively above.
        await rm(outputPath, { force: true });
      }
    }
  }

  private parseJson(text: string): unknown {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  private parseRestorationResult(
    response: Response,
    payload: RestorationWorkerRequest,
    target: string,
  ): RestorationWorkerResult {
    const header = response.headers.get(RESTORATION_RESULT_HEADER);
    if (!header) {
      throw new RestorationWorkerError(
        'protocol-error',
        response.status,
        `Restoration ${payload.requestId} on ${target} answered without a result`,
      );
    }

    const parsed = RestorationWorkerResultSchema.safeParse(
      this.parseJson(Buffer.from(header, 'base64url').toString('utf8')),
    );
    if (!parsed.success) {
      throw new RestorationWorkerError(
        'protocol-error',
        response.status,
        `Restoration ${payload.requestId} on ${target} answered with an unreadable result: ${parsed.error.message}`,
      );
    }

    const result = parsed.data;
    const pinnedFingerprint = payload.modelFingerprint ?? null;
    const namedModel = payload.modelId ?? null;
    if (
      result.requestId !== payload.requestId ||
      (result.mode ?? undefined) !== payload.mode ||
      (result.model.mode ?? undefined) !== payload.mode ||
      (result.operation ?? undefined) !== payload.operation ||
      (result.model.operation ?? undefined) !== payload.operation ||
      (pinnedFingerprint !== null && result.model.fingerprint !== pinnedFingerprint) ||
      (namedModel !== null && result.model.id !== namedModel)
    ) {
      throw new RestorationWorkerError(
        'protocol-error',
        response.status,
        `Restoration ${payload.requestId} on ${target} answered for a different request or model`,
        result.model.id,
      );
    }
    return result;
  }

  /** Hardware of one explicit endpoint; the defaults when it does not answer. */
  async getHardware(endpoint: MlEndpoint): Promise<MachineLearningHardwareResponse> {
    await this.authorize(endpoint);
    if (endpoint.cloud) {
      return defaultMachineLearningHardware;
    }
    try {
      const response = await fetch(new URL('hardware', endpoint.url), {
        headers: this.authHeaders(endpoint),
        signal: AbortSignal.timeout(Math.min(5000, Math.max(250, this.timeout()))),
        redirect: 'error',
      });
      if (response.ok) {
        const result = diagnosticHardwareSchema.parse(await this.readDiagnosticJson(response));
        await this.authorize(endpoint);
        return result;
      }

      await response.body?.cancel();
      this.logger.warn(
        `Machine learning hardware request to "${endpoint.url}" failed with status ${response.status}: ${response.statusText}`,
      );
    } catch (error: unknown) {
      this.logger.warn(
        `Machine learning hardware request to "${endpoint.url}" failed: ${error instanceof Error ? error.message : error}`,
      );
    }

    return defaultMachineLearningHardware;
  }
  /**
   * FL-159: the container report of a worker's `GET /hardware`, for Hardware & GPU. Null when the
   * worker does not answer or sends no report.
   */
  async getContainerHardware(endpoint: MlEndpoint): Promise<MlContainerReport | null> {
    await this.authorize(endpoint);
    if (endpoint.cloud) {
      return null;
    }
    try {
      const response = await fetch(new URL('hardware', endpoint.url), {
        headers: this.authHeaders(endpoint),
        signal: AbortSignal.timeout(Math.min(10_000, Math.max(250, this.timeout()))),
        redirect: 'error',
      });
      if (!response.ok) {
        await response.body?.cancel();
        return null;
      }
      const result = parseMlContainerReport(await this.readDiagnosticJson(response));
      await this.authorize(endpoint);
      return result;
    } catch (error: unknown) {
      this.logger.warn(
        `Machine learning hardware request to "${endpoint.url}" failed: ${error instanceof Error ? error.message : error}`,
      );
      return null;
    }
  }

  private async getFormData(payload: ModelPayload, config: MachineLearningRequest): Promise<FormData> {
    const formData = new FormData();
    formData.append('entries', JSON.stringify(config));

    if ('imagePath' in payload) {
      // FL-721 (spec §8.2): a sealed image is decrypted in memory
      const fileBuffer = await readPlainFile(payload.imagePath);
      formData.append('image', new Blob([new Uint8Array(fileBuffer)]));
    } else if ('text' in payload) {
      formData.append('text', payload.text);
    } else {
      throw new Error('Invalid input');
    }

    return formData;
  }
}
