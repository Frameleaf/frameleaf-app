import { Injectable, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { openAsBlob } from 'node:fs';
import { open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { basename, extname, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import sharp from 'sharp';
import z from 'zod';
import type { Transaction } from 'kysely';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import type { DB } from 'src/schema/index.js';
import type { DesktopModelProfile } from 'src/utils/desktop-model-catalogue.js';
import type { CloudProbeFacts, FrameleafCloudError } from 'src/utils/frameleaf-cloud.js';
import type { MlContainerReport } from 'src/utils/hardware-check.js';
import { CUSTOM_CLIP_DIM_SIZE } from 'src/constants.js';
import { AssetRestorationSourceType } from 'src/dtos/asset-restoration.dto.js';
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
  PhoneModelFileName,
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
import { INPAINT_HIGH_MODEL_NAME } from 'src/utils/desktop-gpu-policy.js';
import { desktopOcrRuntimeOptions, ocrEntries } from 'src/utils/desktop-ocr.js';
import { parseBoundFaceResult } from 'src/utils/face-result.js';
import { prepareDesktopGenerative } from 'src/utils/generative-edit.js';
import { deferForLockedKey, readPlainFile } from 'src/utils/locked-read.js';
import { MODEL_DOWNLOAD_KEY_HEADER } from 'src/utils/model-download-key.js';
import { canonicalJson } from 'src/utils/object.js';
import { parseBoundOcrResult } from 'src/utils/ocr-result.js';
import { assertEndpointHostResolvesSafely, checkSafeEndpointUrl } from 'src/utils/public-fetch.js';
import { recoveryMlRefusal } from 'src/utils/recovery-ml-authority.js';
import {
  LOCAL_RIFE_CANDIDATE_ID,
  RestorationInference,
  RestorationInferenceInput,
  RestorationInferenceOptions,
  RestorationInferenceResult,
  RestorationSelection,
  desktopRestorationModel,
  desktopRestorationVersion,
  restorationAdmissionOf,
  workloadForMode,
} from 'src/utils/restoration.js';
import { SPEECH_AUTO_MODEL, desktopSpeechModel } from 'src/utils/speech.js';

export interface BoundingBox {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export enum ModelTask {
  FACIAL_RECOGNITION = 'facial-recognition',
  SEARCH = 'clip',
  TEXT_EMBEDDING = 'text-embedding',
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
type VisualResponse = { imageHeight: number; imageWidth: number };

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

export type NsfwDetectionResult = {
  isNsfw: boolean;
  score: number;
  labels: Record<string, number>;
};

export type ImageDescriptionResult = {
  description: string;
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

export type ImageDescriptionResponse = {
  [ModelTask.IMAGE_DESCRIPTION]: ImageDescriptionResult & { device?: string };
} & VisualResponse;

export type ImageDescriptionRun = { result: ImageDescriptionResult; model: string; device: string | null };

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

export interface DetectedPet {
  boundingBox: BoundingBox;
  species: string;
  score: number;
  embedding: string;
}

export type TextEmbeddingRequest = {
  [ModelTask.TEXT_EMBEDDING]: {
    [ModelType.TEXTUAL]: { modelName: string; options: { mode: 'query' | 'document' } };
  };
};

export type MachineLearningRequest =
  | PetRecognitionRequest
  | ClipVisualRequest
  | ClipTextualRequest
  | TextEmbeddingRequest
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

export type MlEndpoint = { url: string; authToken?: string; cloud?: true; assertAuthority?: () => Promise<void> };

export const FRAMELEAF_CLOUD_ENDPOINT: MlEndpoint = Object.freeze({ url: 'frameleaf-cloud:gateway', cloud: true });

export type CloudMlProber = (options: { maxAgeMs: number; includeHardware: boolean }) => Promise<MlEndpointProbe>;

export class CloudJobsUnavailableError extends Error {
  constructor(what: string) {
    super(`Frameleaf Cloud runs ${what} as a cloud job, which this server does not submit yet; nothing was sent`);
    this.name = 'CloudJobsUnavailableError';
  }
}

export type MlUsage = {
  bytesSent: number;
  bytesReceived: number;
  durationMs: number;
  outcome: 'success' | 'failure';
};

export type DesktopPoolOptions = {
  jobId?: string | null;
  requireReady?: boolean;
  modelName: string;
  workloadKey?: string;
  priority?: number;
  runtimeOptions?: Record<string, unknown>;
  ocr?: MachineLearningConfig['ocr'];
  face?: MachineLearningConfig['facialRecognition'];
  description?: { modelName: string };
  assertConfig: (tx?: Transaction<DB>) => Promise<void>;
  guestOwnerId?: string;
  ownerId?: string;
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
  decodeResult?: (value: unknown) => unknown;
  signal?: AbortSignal;
}) => Promise<unknown>;

export type MlSelection = {
  desktopFace?: (payload: ModelPayload, entries: unknown, runtimeOptions?: Record<string, unknown>) => Promise<unknown>;
  desktopOcr?: (payload: ModelPayload, entries: unknown, runtimeOptions?: Record<string, unknown>) => Promise<unknown>;
  desktopDescription?: (
    payload: ModelPayload,
    entries: unknown,
    runtimeOptions?: Record<string, unknown>,
  ) => Promise<unknown>;
  desktopClip?: (payload: ModelPayload, profile: DesktopModelProfile) => Promise<unknown>;
  desktopTask?: DesktopTaskRunner;
  /** The catalogue key of the model `desktopTask` runs: its files' checksums and settings, the same on every computer. */
  desktopModelKey?: string;
  destinationId: string;
  kind: MlDestinationKind;
  workload: MlWorkload;
  endpoint: MlEndpoint;
  cloudModelId?: string | null;
  record: (usage: MlUsage) => void;
};

export type MlEndpointProbe = {
  reachable: boolean;
  workloads: MlWorkload[];
  hardware: MachineLearningHardwareResponse | null;
  latencyMs: number;
  probedAt: Date;
  error: string | null;
  cloud?: CloudProbeFacts | null;
  /** The failed Frameleaf Cloud call behind `error`, for its `Retry-After`; never stored. */
  cloudError?: FrameleafCloudError;
  photoOperations?: RestorationPhotoOperation[];
};

export const ML_PROBE_FRESHNESS_MS = 10_000;
export const RESTORATION_REQUEST_TIMEOUT_MS = 6 * 60 * 60 * 1000;
export const MODEL_RUNTIME_UNAVAILABLE_TTL_MS = 10 * 60 * 1000;

export const TRANSCRIBE_MODEL_NAME = 'frameleaf-transcribe';
export const MUSIC_MODEL_NAME = 'frameleaf-music';
export const TRANSLATE_MODEL_NAME = 'frameleaf-translate';
export const VOICE_CLEANUP_MODEL_NAME = 'frameleaf-voice-cleanup';
export const SUBJECT_MATTE_MODEL_NAME = 'frameleaf-florence2-sam2.1';
export const INPAINT_MODEL_NAME = 'frameleaf-inpaint';
const INPAINT_HIGH_WARM_UP_MS = 60 * 60 * 1000;
const INPAINT_HIGH_RETRY_MS = 60 * 60 * 1000;
export const SCAN_SPLIT_MODEL_NAME = 'frameleaf-scan-split';

export class TranscriptionUnavailableError extends Error {}
export class MusicUnavailableError extends Error {}
export class TranslationUnavailableError extends Error {}
export class AssistantPlannerUnavailableError extends Error {}
export class VoiceCleanupUnavailableError extends Error {}
export class CutoutUnavailableError extends Error {}
export class CutoutWorkerError extends Error {}
export class InpaintUnavailableError extends Error {}
export class ScanSplitUnavailableError extends Error {}
export class EyeScoresUnavailableError extends Error {}
export class MachineLearningModelRuntimeUnavailableError extends Error {}
const PhoneModelSchema = z.object({
  files: z
    .array(
      z.object({
        name: z.enum(PhoneModelFileName),
        size: z.int().positive(),
        sha256: z.string().regex(/^[\da-f]{64}$/),
      }),
    )
    .max(10),
});
export type PhoneModelFile = z.infer<typeof PhoneModelSchema>['files'][number];
export type PhoneModelStream = { stream: Readable; size?: number };

export class CustomClipModelRefusedError extends Error {}
export class MachineLearningBindingRefusedError extends Error {}
export class MachineLearningTransportError extends Error {}

export class GenerativeEditUnavailableError extends Error {
  constructor(
    message: string,
    readonly reason: string | null = null,
  ) {
    super(message);
  }
}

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

class MlWorkerBusyError extends Error {
  constructor() {
    super('Machine learning worker is busy; try again shortly');
    this.name = 'MlWorkerBusyError';
  }
}

export type GenerativeEditRequest = {
  params: Record<string, unknown>;
  image: Buffer;
  mask?: Buffer;
  reference?: Buffer;
  referenceMask?: Buffer;
};
export type GenerativeEditResult = { png: Buffer; width: number; height: number; seed: number; model: string };
export type GenerativeEditStatus = { available: boolean; reason: string | null };
export type ScanSplitPrint = { quad: [number, number][]; rotation: number; confidence: number };

export type SubjectMatteOptions = {
  seedKind: 'face' | 'subject';
  seedBox: [number, number, number, number] | null;
  points: Array<{ frame: number; x: number; y: number; label: 0 | 1 }>;
  matteWidth: number;
  matteHeight: number;
};

export type AssistantPlanRequest = {
  question: string;
  language: string;
  today: string;
  catalog: { people: string[]; pets: string[]; albums: string[]; tags: string[]; places: string[] };
  toolSchema: Record<string, unknown>;
};

/** A desktop's sound: whole in the answer, or uploaded as a file, whose length is then in its `metadata`. */
const desktopSoundSchema = z
  .object({
    base64: z.string().min(1),
    seconds: z.number().positive().optional(),
    metadata: z.object({ seconds: z.number().positive() }).optional(),
  })
  .transform(({ base64, seconds, metadata }, context) => {
    const length = seconds ?? metadata?.seconds;
    if (length === undefined) {
      context.addIssue({ code: 'custom', message: 'The sound has no length' });
      return z.NEVER;
    }
    return { base64, seconds: length };
  });

const photoSizeSchema = z.object({ width: z.number().int().positive(), height: z.number().int().positive() });
/** A desktop's restored photo: whole in the answer, or uploaded as a file, whose size is then in its `metadata`. */
const desktopPhotoSchema = z.union([
  photoSizeSchema.extend({ base64: z.string().min(1) }),
  z
    .object({ base64: z.string().min(1), metadata: photoSizeSchema })
    .transform(({ base64, metadata }) => ({ base64, ...metadata })),
]);

const nsfwAnswerSchema = z.object({
  score: z.number().min(0).max(1),
  labels: z.record(z.string(), z.number()).default({}),
});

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

const mlResourceLimitSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('limited'), value: z.number().min(0).max(Number.MAX_SAFE_INTEGER) }),
  z.object({ status: z.enum(['unlimited', 'unavailable']), value: z.null() }),
]);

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

export const parseMlContainerReport = (body: unknown): MlContainerReport | null => {
  const container = (body as { container?: unknown } | null)?.container;
  const parsed = mlContainerSchema.safeParse(container);
  return parsed.success ? parsed.data : null;
};

const transcriptWordSchema = z.object({
  start: z.number().min(0).max(1e6),
  end: z.number().min(0).max(1e6),
  text: z.string().max(512),
});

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

const translationResultSchema = z.object({
  model: z.string().max(128),
  translations: z.array(z.string().max(8192)).max(2000),
});

const assistantPlanSchema = z.union([
  z.strictObject({
    tool: z.literal('search_library'),
    arguments: z.record(z.string(), z.unknown()),
    confidence: z.number().min(0).max(1),
  }),
  z.strictObject({ clarify: z.string().min(1).max(300) }),
]);
export type AssistantPlanAnswer = z.infer<typeof assistantPlanSchema>;

const VoiceNoiseSchema = z.enum(['wind', 'hum', 'background', 'echo']);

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

const clipBatchResponseSchema = z.object({
  results: z.array(
    z.object({
      [ModelTask.SEARCH]: z.string(),
      imageHeight: z.number(),
      imageWidth: z.number(),
    }),
  ),
});

const scanSplitResponseSchema = z.object({
  'scan-split': z
    .array(
      z.object({
        quad: z.array(z.tuple([z.number(), z.number()])).length(4),
        rotation: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]),
        confidence: z.number().min(0).max(1),
      }),
    )
    .max(50),
  imageWidth: z.int().min(1),
  imageHeight: z.int().min(1),
});

const TRANSCRIPT_LINE_LIMIT = 256 * 1024;
const TRANSCRIPT_TOTAL_LIMIT = 64 * 1024 * 1024;
const MUSIC_LINE_LIMIT = 1024 * 1024;
const MUSIC_TOTAL_LIMIT = 64 * 1024 * 1024;
const TRANSLATION_TOTAL_LIMIT = 16 * 1024 * 1024;
const ASSISTANT_PLAN_LIMIT = 64 * 1024;
const VOICE_LINE_LIMIT = 1024 * 1024;
const VOICE_TOTAL_LIMIT = 80 * 1024 * 1024;
const SUBJECT_MATTE_LINE_LIMIT = 1024 * 1024 + 256;
const SUBJECT_MATTE_TOTAL_LIMIT = 128 * 1024 * 1024;
const GENERATIVE_EDIT_TIMEOUT_MS = 60 * 60 * 1000;
const GENERATIVE_EDIT_RESPONSE_LIMIT = 256 * 1024 * 1024;
const MAX_PREDICT_BATCH_IMAGES = 16;
const MAX_PREDICT_BATCH_TEXTS = 64;
const TRANSPORT_DEFERRAL_ATTEMPTS = 4;
const MAX_BOUND_INPUT_BYTES = 16 * 1024 * 1024;
const DIAGNOSTIC_JSON_LIMIT = 32 * 1024;

const RESTORATION_WORKLOADS: ReadonlySet<MlWorkload> = new Set([
  MlWorkload.RestorationFaithful,
  MlWorkload.RestorationCreative,
  MlWorkload.Interpolation,
]);

const COALESCEABLE_TASKS: ReadonlySet<string> = new Set([
  ModelTask.SEARCH,
  ModelTask.FACIAL_RECOGNITION,
  ModelTask.OCR,
  ModelTask.NSFW_DETECTION,
  ModelTask.PET_RECOGNITION,
]);

const BUNDLED_WORKER_HOSTS = new Set([
  'frameleaf-machine-learning',
  'immich-machine-learning',
  '127.0.0.1',
  '[::1]',
  'localhost',
]);

const LOCAL_KEY_ALLOWED_HOSTS = new Set([
  'frameleaf-machine-learning',
  'immich-machine-learning',
  'localhost',
  '127.0.0.1',
  '::1',
]);

const UNAVAILABLE_STATUSES = new Set([404, 422, 501, 503]);

type CoalesceMeta = {
  selection: MlSelection;
  config: MachineLearningRequest;
};

type CapabilitiesPayload = { workloads?: unknown };

const splitDescriptionRun = (
  { device, ...result }: ImageDescriptionResponse[ModelTask.IMAGE_DESCRIPTION],
  model: string,
): ImageDescriptionRun => ({ result, model, device: device ?? null });

const isFlorenceModel = (modelName: string): boolean => {
  const leaf = modelName.trim().toLowerCase().split('/').at(-1) ?? '';
  return leaf.startsWith('florence-2-');
};

/**
 * FL-2374: the model tried between a description model and the configured fallback, when the worker
 * cannot run the first: Qwen3.5-4B needs the worker's llama.cpp runtime, which the arm64 images lack.
 * A request that names no fallback asks for one model only and never steps down.
 */
const DESCRIPTION_STEP_DOWN_MODELS: Record<string, string> = {
  'Qwen/Qwen3.5-4B': 'Qwen/Qwen2.5-VL-3B-Instruct',
};

const isMlWorkload = (value: unknown): value is MlWorkload =>
  typeof value === 'string' && (Object.values(MlWorkload) as string[]).includes(value);

const isCloudOwnedHost = (hostname: string): boolean => /(^|\.)frameleaf\.(app|cloud)$/i.test(hostname);

const isHttpOrHttps = (protocol: string): boolean => protocol === 'http:' || protocol === 'https:';

const ensureTrailingSlash = (url: string): string => (url.endsWith('/') ? url : `${url}/`);

const endpointKey = (endpoint: MlEndpoint): string => JSON.stringify([endpoint.url, endpoint.authToken ?? null]);

const mergeAbortSignals = (first?: AbortSignal, second?: AbortSignal): AbortSignal | undefined => {
  if (!first) return second;
  if (!second) return first;
  return AbortSignal.any([first, second]);
};

export const isTransportError = (error: unknown): boolean =>
  error instanceof TypeError && (error.message === 'fetch failed' || error.message === 'terminated');

const parseErrorDetail = (body: string): unknown => {
  try {
    return (JSON.parse(body) as { detail?: unknown } | null)?.detail;
  } catch {
    return undefined;
  }
};

const safeJsonParse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

const canSendDownloadKeyTo = (rawUrl: string): boolean => {
  const parsed = URL.parse(rawUrl);
  if (!parsed || parsed.username || parsed.password) {
    return false;
  }
  if (parsed.protocol === 'https:') {
    return true;
  }
  if (parsed.protocol !== 'http:') {
    return false;
  }
  const host = parsed.hostname.replaceAll(/^\[|\]$/g, '');
  if (LOCAL_KEY_ALLOWED_HOSTS.has(host)) {
    return true;
  }
  if (isIPv4(host)) {
    return /^10\./.test(host) || /^192\.168\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host);
  }
  return !host.includes('.') && !host.includes(':');
};

const inspectCoalesceEligibility = (
  config: MachineLearningRequest,
): { taskKey: string; clipModelName: string | null } | null => {
  const taskKeys = Object.keys(config);
  if (taskKeys.length !== 1) return null;
  const taskKey = taskKeys[0];
  if (!COALESCEABLE_TASKS.has(taskKey)) return null;

  let clipModelName: string | null = null;
  if (taskKey === ModelTask.SEARCH) {
    const entry = (config as Record<string, unknown>)[ModelTask.SEARCH];
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const subKeys = Object.keys(entry);
      if (subKeys.length === 1 && subKeys[0] === ModelType.VISUAL) {
        const visual = (entry as Record<string, unknown>)[ModelType.VISUAL];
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

const readBoundedBuffer = async (
  response: Response,
  maxBytes: number,
  emptyError: string,
  tooLargeError: string,
  onBytes?: (added: number) => void,
): Promise<Buffer> => {
  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error(emptyError);
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      onBytes?.(value.byteLength);
      if (total > maxBytes) {
        throw new Error(tooLargeError);
      }
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks);
};

const consumeNdjsonStream = async (
  response: Response,
  options: {
    maxLineBytes: number;
    maxTotalBytes: number;
    emptyError: string;
    lineTooLongError: string;
    totalTooLargeError: string;
    isFinished: () => boolean;
    onBytes: (added: number) => void;
    onLine: (line: Buffer) => Promise<void> | void;
  },
): Promise<void> => {
  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error(options.emptyError);
  }
  let buffer = Buffer.alloc(0);
  let totalRead = 0;
  try {
    while (!options.isFinished()) {
      const { done, value } = await reader.read();
      if (done) break;
      totalRead += value.byteLength;
      options.onBytes(value.byteLength);
      if (totalRead > options.maxTotalBytes) {
        throw new Error(options.totalTooLargeError);
      }
      buffer = Buffer.concat([buffer, value]);
      let newlineIdx = buffer.indexOf(10);
      while (newlineIdx !== -1 && !options.isFinished()) {
        const line = buffer.subarray(0, newlineIdx);
        if (line.length > options.maxLineBytes) {
          throw new Error(options.lineTooLongError);
        }
        await options.onLine(line);
        buffer = buffer.subarray(newlineIdx + 1);
        newlineIdx = buffer.indexOf(10);
      }
      if (buffer.length > options.maxLineBytes) {
        throw new Error(options.lineTooLongError);
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
};

export const sameEndpoint = (a: MlEndpoint | null, b: MlEndpoint | null) =>
  !!a && !!b && a.url === b.url && (a.authToken ?? null) === (b.authToken ?? null);

@Injectable()
export class MachineLearningRepository implements RestorationInference, OnModuleDestroy {
  private _config?: MachineLearningConfig;
  private desktopPoolSelector: DesktopPoolSelector | null = null;
  private readonly servedIdentities = new Map<string, string>();
  private cloudProber: CloudMlProber | null = null;
  private readonly probeCache = new Map<
    string,
    { authToken?: string; authorityIdentity?: string; hardwareChecked: boolean; probe: MlEndpointProbe }
  >();
  private readonly inFlightProbes = new Map<string, Promise<MlEndpointProbe>>();
  private readonly unavailableRuntimeUntil = new Map<string, number>();
  private readonly imageBatchUnsupportedUntil = new Map<string, number>();
  private readonly textBatchUnsupportedUntil = new Map<string, number>();
  private modelDownloadKey: string | null = null;

  private readonly coalescer = new MlRequestCoalescer<CoalesceMeta>(
    {
      canBatchClip: (_key, sample) => !this.isImageBatchUnsupported(sample.selection.endpoint.url),
      executeSingle: (item) => this.runCoalescedSingle(item),
      executeSameImageBatch: (imagePath, items) => this.runCoalescedSameImageBatch(imagePath, items),
      executeClipBatch: (modelName, items) => this.runCoalescedClipBatch(modelName, items),
    },
    { maxClipBatchSize: MAX_PREDICT_BATCH_IMAGES },
  );

  constructor(
    private logger: LoggingRepository,
    private authority?: MlDestinationRepository,
    private configRepo?: ConfigRepository,
    private metadataRepo?: SystemMetadataRepository,
    private clipIndex?: DesktopClipIndexRepository,
  ) {
    this.logger.setContext(MachineLearningRepository.name);
  }

  private get config(): MachineLearningConfig {
    if (!this._config) {
      throw new Error('Machine learning repository not been setup');
    }
    return this._config;
  }

  private async authorize(endpoint: MlEndpoint) {
    await endpoint.assertAuthority?.();
    return this.authority?.assertEndpointAuthority(endpoint);
  }

  private async loadEffectiveMlConfig(tx?: Transaction<DB>): Promise<MachineLearningConfig> {
    if (this.configRepo && this.metadataRepo) {
      const loaded = await readConfig({
        configRepo: this.configRepo,
        metadataRepo: tx ? new SystemMetadataRepository(tx) : this.metadataRepo,
        logger: this.logger,
      });
      return loaded.machineLearning;
    }
    return this.config;
  }

  private async verifyLocalUrlPersisted(url: string | undefined): Promise<void> {
    if (this.configRepo && this.metadataRepo) {
      const current = await this.loadEffectiveMlConfig();
      if (!current.enabled || !url || !current.urls.includes(url)) {
        throw recoveryMlRefusal();
      }
    }
  }

  setup(config: MachineLearningConfig) {
    this._config = config;
    this.probeCache.clear();
  }

  onModuleDestroy() {
    this.coalescer.clear();
  }

  private isImageBatchUnsupported(url: string): boolean {
    const expiry = this.imageBatchUnsupportedUntil.get(url);
    return expiry !== undefined && expiry > Date.now();
  }

  private markImageBatchUnsupported(url: string): void {
    if (this.imageBatchUnsupportedUntil.size >= 256) {
      this.imageBatchUnsupportedUntil.clear();
    }
    this.imageBatchUnsupportedUntil.set(url, Date.now() + MODEL_RUNTIME_UNAVAILABLE_TTL_MS);
  }

  getLocalUrls(): string[] {
    return [...this.config.urls];
  }

  async readBundledWorkerLogs(since: string): Promise<string | undefined> {
    const authToken = process.env.FRAMELEAF_ML_AUTH_TOKEN?.trim();
    const matched = this.getLocalUrls()
      .map((raw) => URL.parse(raw))
      .find(
        (parsed) =>
          parsed &&
          (parsed.protocol === 'https:' || (!authToken && parsed.protocol === 'http:')) &&
          !parsed.username &&
          !parsed.password &&
          BUNDLED_WORKER_HOSTS.has(parsed.hostname),
      );
    if (!matched) {
      return undefined;
    }

    const logUrl = new URL(matched.origin);
    logUrl.pathname = `${matched.pathname.replace(/\/$/u, '')}/logs`;
    logUrl.searchParams.set('since', since);

    const { response, body } = await fetchJobText(
      logUrl,
      {
        redirect: 'error',
        headers: this.buildAuthHeaders({ url: matched.origin, authToken }),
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
      if (!encoded) {
        throw new Error('Desktop semantic mask result is empty');
      }
      return Buffer.from(encoded, 'base64');
    }
    return this.semanticMaskLocal(canvas, target, signal);
  }

  async semanticMaskLocal(canvas: Buffer, target: 'subject' | 'sky', signal?: AbortSignal): Promise<Buffer> {
    if (!this.config.enabled) {
      throw new Error('Local machine learning is disabled');
    }
    const url = this.getLocalUrls()[0];
    await this.verifyLocalUrlPersisted(url);
    await this.authorize({ url });
    if (!url || url === FRAMELEAF_CLOUD_ENDPOINT.url) {
      throw new Error('Configure a local semantic mask worker');
    }
    const endpoint = new URL('predict', ensureTrailingSlash(url));
    if (!isHttpOrHttps(endpoint.protocol) || isCloudOwnedHost(endpoint.hostname)) {
      throw new Error('Semantic masks require an instance-local worker');
    }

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
    if (!response.ok) {
      throw new Error(`Local semantic mask worker unavailable (${response.status})`);
    }

    const bodyBuffer = await readBoundedBuffer(
      response,
      8 * 1024 * 1024,
      'Empty local semantic mask result',
      'Local semantic mask result is too large',
    );
    const parsed = z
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
      .parse(JSON.parse(bodyBuffer.toString()));

    await this.authorize({ url });
    return Buffer.from(parsed['semantic-mask'].png, 'base64');
  }

  async faceEyeScores(
    selection: MlSelection | null,
    imagePath: string,
    boxes: Array<[number, number, number, number]>,
    signal?: AbortSignal,
  ): Promise<Array<{ eyesOpen: number | null; eyeSharpness: number | null }>> {
    if (selection?.desktopTask) {
      const scoreSchema = z.number().min(0).max(1).nullable();
      const responseSchema = z.object({
        faces: z.array(z.object({ eyesOpen: scoreSchema, eyeSharpness: scoreSchema })).length(boxes.length),
      });
      const raw = await selection.desktopTask({
        workload: 'face-eye-score',
        modelName: 'buffalo_l-landmarks',
        input: { imagePath },
        config: { boxes },
        runtimeOptions: { computeEyeScore: true },
        decodeResult: (value) => responseSchema.parse(value),
      });
      const { faces } = responseSchema.parse(raw);
      return faces;
    }
    return this.faceEyeScoresLocal(imagePath, boxes, signal);
  }

  hasLocalEyeScoreWorker(): boolean {
    if (!this.config.enabled) return false;
    const url = this.getLocalUrls()[0];
    if (!url || url === FRAMELEAF_CLOUD_ENDPOINT.url) return false;
    const endpoint = URL.parse('face-eye-scores', ensureTrailingSlash(url));
    if (!endpoint) return false;
    return isHttpOrHttps(endpoint.protocol) && !isCloudOwnedHost(endpoint.hostname);
  }

  async faceEyeScoresLocal(
    imagePath: string,
    boxes: Array<[number, number, number, number]>,
    signal?: AbortSignal,
  ): Promise<Array<{ eyesOpen: number | null; eyeSharpness: number | null }>> {
    if (!this.config.enabled) {
      throw new EyeScoresUnavailableError('Local machine learning is disabled');
    }
    const url = this.getLocalUrls()[0];
    if (!url || url === FRAMELEAF_CLOUD_ENDPOINT.url) {
      throw new EyeScoresUnavailableError('No local worker');
    }
    await this.authorize({ url });
    const endpoint = new URL('face-eye-scores', ensureTrailingSlash(url));
    if (!isHttpOrHttps(endpoint.protocol) || isCloudOwnedHost(endpoint.hostname)) {
      throw new EyeScoresUnavailableError('Eye scores require an instance-local worker');
    }

    const form = new FormData();
    form.append('boxes', JSON.stringify(boxes));
    form.append('image', await openAsBlob(imagePath));

    const deadline = AbortSignal.timeout(60_000);
    const response = await fetch(endpoint, {
      method: 'POST',
      body: form,
      redirect: 'error',
      headers: this.buildAuthHeaders({ url, authToken: process.env.FRAMELEAF_ML_AUTH_TOKEN?.trim() }),
      signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
    });
    if (!response.ok) {
      if (UNAVAILABLE_STATUSES.has(response.status)) {
        throw new EyeScoresUnavailableError(`Local eye scores unavailable (${response.status})`);
      }
      throw new Error(`Local eye scores failed (${response.status})`);
    }

    const scoreSchema = z.number().min(0).max(1).nullable();
    const { faces } = z
      .object({ faces: z.array(z.object({ eyesOpen: scoreSchema, eyeSharpness: scoreSchema })).length(boxes.length) })
      .parse(await response.json());
    return faces;
  }

  async inpaint(
    selection: MlSelection | null,
    image: Buffer,
    mask: Buffer,
    signal?: AbortSignal,
    modelName = INPAINT_MODEL_NAME,
    timeoutMs = 60_000,
  ): Promise<Buffer> {
    if (selection?.desktopTask) {
      const raw = await selection.desktopTask({
        workload: modelName === INPAINT_HIGH_MODEL_NAME ? 'object-removal' : 'inpaint',
        modelName,
        input: { text: JSON.stringify({ image: image.toString('base64'), mask: mask.toString('base64') }) },
        priority: 10,
        timeoutMs,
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
      if (!encoded) {
        throw new Error('Desktop inpainting result is empty');
      }
      return Buffer.from(encoded, 'base64');
    }
    return this.inpaintLocal(image, mask, signal, modelName, timeoutMs);
  }

  private inpaintHighWarmUp?: Promise<void>;
  private inpaintHighRetryAt = 0;

  /**
   * Whether the local worker can run the high Remove model now. A worker that could, but has not downloaded it,
   * starts on it here with a blank picture, so a later Remove finds it ready. After a failure it waits an hour.
   */
  async isInpaintHighReady(): Promise<boolean> {
    // `ready` only says the files are there: a model that then failed to load waits too
    if (Date.now() < this.inpaintHighRetryAt) return false;
    const status = await this.localTaskStatus(INPAINT_HIGH_MODEL_NAME);
    if (status.available && !status.ready && !this.inpaintHighWarmUp) {
      this.inpaintHighWarmUp = this.warmUpInpaintHigh()
        .catch((error: unknown) => {
          this.inpaintHighRetryAt = Date.now() + INPAINT_HIGH_RETRY_MS;
          this.logger.warn(`The better Remove model is not ready: ${error}`);
        })
        .finally(() => (this.inpaintHighWarmUp = undefined));
    }
    return status.available && status.ready;
  }

  private async warmUpInpaintHigh() {
    const blank = (background: string) =>
      sharp({ create: { width: 64, height: 64, channels: 3, background } })
        .png()
        .toBuffer();
    await this.inpaintLocal(
      await blank('#888'),
      await blank('#fff'),
      undefined,
      INPAINT_HIGH_MODEL_NAME,
      INPAINT_HIGH_WARM_UP_MS,
    );
  }

  async inpaintLocal(
    image: Buffer,
    mask: Buffer,
    signal?: AbortSignal,
    modelName = INPAINT_MODEL_NAME,
    timeoutMs = 120_000,
  ): Promise<Buffer> {
    // Started first, so finding the worker counts too
    const deadline = AbortSignal.timeout(timeoutMs);
    if (!this.config.enabled) {
      throw new InpaintUnavailableError('Local machine learning is disabled');
    }
    const url = this.getLocalUrls()[0];
    await this.verifyLocalUrlPersisted(url);
    await this.authorize({ url });
    if (!url || url === FRAMELEAF_CLOUD_ENDPOINT.url) {
      throw new InpaintUnavailableError('No local inpainting worker');
    }
    const endpoint = new URL('predict', ensureTrailingSlash(url));
    if (!isHttpOrHttps(endpoint.protocol) || isCloudOwnedHost(endpoint.hostname)) {
      throw new InpaintUnavailableError('Inpainting requires an instance-local worker');
    }

    const form = new FormData();
    form.append('entries', JSON.stringify({ inpaint: { visual: { modelName, options: {} } } }));
    form.append('image', new Blob([new Uint8Array(image)]));
    form.append('mask', new Blob([new Uint8Array(mask)]));

    const response = await fetch(endpoint, {
      method: 'POST',
      body: form,
      headers: this.buildAuthHeaders({ url, authToken: process.env.FRAMELEAF_ML_AUTH_TOKEN?.trim() }),
      redirect: 'error',
      signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
    });
    if (!response.ok) {
      if (UNAVAILABLE_STATUSES.has(response.status)) {
        throw new InpaintUnavailableError(`Local inpainting worker unavailable (${response.status})`);
      }
      throw new Error(`Local inpainting worker failed (${response.status})`);
    }

    const bodyBuffer = await readBoundedBuffer(
      response,
      24 * 1024 * 1024,
      'Empty local inpainting result',
      'Local inpainting result is too large',
    );
    const parsed = z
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
      .parse(JSON.parse(bodyBuffer.toString()));

    await this.authorize({ url });
    return Buffer.from(parsed.inpaint.png, 'base64');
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
      const parsed = scanSplitResponseSchema.parse(raw);
      return { prints: parsed['scan-split'], width: parsed.imageWidth, height: parsed.imageHeight };
    }
    return this.scanSplitLocal(image, signal);
  }

  async scanSplitLocal(
    image: Buffer,
    signal?: AbortSignal,
  ): Promise<{ prints: ScanSplitPrint[]; width: number; height: number }> {
    if (!this.config.enabled) {
      throw new ScanSplitUnavailableError('Local machine learning is disabled');
    }
    const url = this.getLocalUrls()[0];
    if (!url || url === FRAMELEAF_CLOUD_ENDPOINT.url) {
      throw new ScanSplitUnavailableError('No local worker');
    }
    await this.authorize({ url });
    const endpoint = new URL('predict', ensureTrailingSlash(url));
    if (!isHttpOrHttps(endpoint.protocol) || isCloudOwnedHost(endpoint.hostname)) {
      throw new ScanSplitUnavailableError('Splitting a scan requires an instance-local worker');
    }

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
      headers: this.buildAuthHeaders({ url, authToken: process.env.FRAMELEAF_ML_AUTH_TOKEN?.trim() }),
      signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
    });
    if (!response.ok) {
      if (UNAVAILABLE_STATUSES.has(response.status)) {
        throw new ScanSplitUnavailableError(`Local scan splitting unavailable (${response.status})`);
      }
      throw new Error(`Local scan splitting failed (${response.status})`);
    }

    const parsed = scanSplitResponseSchema.parse(await response.json());
    return { prints: parsed['scan-split'], width: parsed.imageWidth, height: parsed.imageHeight };
  }

  /** FL-1021: estimate an 8-bit 256-px-long-edge PNG depth map for a frame photo across Local -> Desktops -> Cloud. */
  async estimateDepth(
    selection: MlSelection,
    imagePath: string,
    options: { modelName?: string } = {},
    signal?: AbortSignal,
  ): Promise<{ png: Buffer; width: number; height: number; modelVersion: string }> {
    const modelName = options.modelName ?? 'depth-anything-v2-small';
    const depthResponseSchema = z.object({
      'depth-estimation': z.object({
        png: z
          .string()
          .max(4 * 1024 * 1024)
          .regex(/^[A-Za-z0-9+/]+={0,2}$/),
        width: z.int().min(1).max(1024),
        height: z.int().min(1).max(1024),
        modelVersion: z.string().min(1).max(128).optional(),
      }),
    });

    if (selection.desktopTask) {
      const image = await readFile(imagePath);
      const started = Date.now();
      let outcome: 'success' | 'failure' = 'failure';
      let received = 0;
      try {
        const raw = await selection.desktopTask({
          workload: 'depth-estimation',
          modelName,
          input: image,
          priority: 5,
        });
        const parsed = depthResponseSchema.parse(raw);
        const png = Buffer.from(parsed['depth-estimation'].png, 'base64');
        received = png.byteLength;
        outcome = 'success';
        return {
          png,
          width: parsed['depth-estimation'].width,
          height: parsed['depth-estimation'].height,
          modelVersion: parsed['depth-estimation'].modelVersion ?? modelName,
        };
      } finally {
        selection.record({
          bytesSent: image.byteLength,
          bytesReceived: received,
          durationMs: Date.now() - started,
          outcome,
        });
      }
    }

    await this.authorize(selection.endpoint);
    const endpoint = new URL('predict', ensureTrailingSlash(selection.endpoint.url));
    const image = await readFile(imagePath);
    const form = new FormData();
    form.append('entries', JSON.stringify({ 'depth-estimation': { visual: { modelName, options: {} } } }));
    form.append('image', new Blob([new Uint8Array(image)]));

    const started = Date.now();
    let outcome: 'success' | 'failure' = 'failure';
    let received = 0;
    const deadline = AbortSignal.timeout(60_000);
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        body: form,
        redirect: 'error',
        headers: this.buildAuthHeaders(selection.endpoint),
        signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
      });
      if (!response.ok) {
        throw new Error(`Depth estimation failed (${response.status})`);
      }
      const bodyBuffer = await readBoundedBuffer(
        response,
        6 * 1024 * 1024,
        'Empty depth estimation result',
        'Depth estimation result is too large',
      );
      received = bodyBuffer.byteLength;
      const parsed = depthResponseSchema.parse(JSON.parse(bodyBuffer.toString()));
      const png = Buffer.from(parsed['depth-estimation'].png, 'base64');
      outcome = 'success';
      await this.authorize(selection.endpoint);
      return {
        png,
        width: parsed['depth-estimation'].width,
        height: parsed['depth-estimation'].height,
        modelVersion: parsed['depth-estimation'].modelVersion ?? modelName,
      };
    } finally {
      selection.record({
        bytesSent: image.byteLength,
        bytesReceived: received,
        durationMs: Date.now() - started,
        outcome,
      });
    }
  }

  async transcriptionIdentity(
    selection: MlSelection,
    modelName: string = TRANSCRIBE_MODEL_NAME,
  ): Promise<{ model: string; fingerprint: string }> {
    if (selection.endpoint.cloud) {
      throw new TranscriptionUnavailableError('Speech requires a local or LAN worker');
    }
    if (selection.desktopTask) {
      const resolvedModel = desktopSpeechModel(modelName);
      return {
        model: resolvedModel,
        fingerprint: createHash('sha256').update(`desktop-v3:${resolvedModel}`).digest('hex'),
      };
    }

    await this.authorize(selection.endpoint);
    // A worker from before FL-2375 ignores the question and answers with its own model, which is then used.
    const info = modelName === SPEECH_AUTO_MODEL ? `transcribe/info?model=${SPEECH_AUTO_MODEL}` : 'transcribe/info';
    const response = await fetch(new URL(info, selection.endpoint.url), {
      headers: this.buildAuthHeaders(selection.endpoint),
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

    const started = Date.now();
    const { size: bytesSent } = await stat(wavPath);

    if (selection.desktopTask) {
      let outcome: MlUsage['outcome'] = 'failure';
      const desktopModel = desktopSpeechModel(options.modelName);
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
        // The task names one pinned model, so the answer carries the identity the index compares, not the worker's own.
        return {
          ...parsed,
          info: { ...parsed.info, ...(await this.transcriptionIdentity(selection, desktopModel)) },
        };
      } finally {
        selection.record({ bytesSent, bytesReceived: 0, durationMs: Date.now() - started, outcome });
      }
    }

    let bytesReceived = 0;
    const recordUsage = (outcome: MlUsage['outcome']) =>
      selection.record({ bytesSent, bytesReceived, durationMs: Date.now() - started, outcome });

    const form = new FormData();
    const entryOptions = { wordTimestamps: true, ...(options.language && { language: options.language }) };
    // Only the automatic model is asked for by name; every other choice is the worker's own model, as before.
    const modelName = options.modelName === SPEECH_AUTO_MODEL ? SPEECH_AUTO_MODEL : TRANSCRIBE_MODEL_NAME;
    form.append('entries', JSON.stringify({ transcribe: { audio: { modelName, options: entryOptions } } }));
    form.append('audio', await openAsBlob(wavPath, { type: 'audio/wav' }), 'audio.wav');

    let info: TranscriptInfo | undefined;
    const segments: TranscriptSegment[] = [];
    let finished = false;

    try {
      await this.authorize(selection.endpoint);
      const response = await fetch(new URL('transcribe', selection.endpoint.url), {
        method: 'POST',
        headers: this.buildAuthHeaders(selection.endpoint),
        body: form,
        redirect: 'error',
        signal,
      });
      if (!response.ok) {
        if (response.status === 503) await this.checkWorkerBusy(response);
        else await response.body?.cancel();
        if (UNAVAILABLE_STATUSES.has(response.status)) {
          throw new TranscriptionUnavailableError(`The worker cannot transcribe (${response.status})`);
        }
        throw new Error(`The transcription worker answered ${response.status}`);
      }

      await consumeNdjsonStream(response, {
        maxLineBytes: TRANSCRIPT_LINE_LIMIT,
        maxTotalBytes: TRANSCRIPT_TOTAL_LIMIT,
        emptyError: 'The transcription worker sent no answer',
        lineTooLongError: 'A transcript line is too long',
        totalTooLargeError: 'The transcript is too large',
        isFinished: () => finished,
        onBytes: (added) => {
          bytesReceived += added;
        },
        onLine: (line) => {
          if (line.length === 0) return;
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
        },
      });

      if (!finished || !info) {
        throw new Error('The transcription worker stopped before it finished');
      }
      await this.authorize(selection.endpoint);
    } catch (error) {
      this.probeCache.delete(selection.endpoint.url);
      recordUsage('failure');
      throw error;
    }

    recordUsage('success');
    return { info, segments };
  }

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

    const started = Date.now();
    let bytesReceived = 0;

    if (selection.desktopTask) {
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
        const parsed = desktopSoundSchema.parse(raw);
        const audioBytes = Buffer.from(parsed.base64, 'base64');
        bytesReceived = audioBytes.length;
        const handle = await open(wavPath, 'w');
        try {
          await handle.writeFile(audioBytes);
        } finally {
          await handle.close();
        }
        onProgress(1, 1);
        outcome = 'success';
        return { seconds: parsed.seconds };
      } finally {
        selection.record({ bytesSent: 0, bytesReceived, durationMs: Date.now() - started, outcome });
      }
    }

    const recordUsage = (outcome: MlUsage['outcome']) =>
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

    const outputHandle = await open(wavPath, 'w');
    let seconds: number | undefined;
    let finished = false;

    try {
      await this.authorize(selection.endpoint);
      const response = await fetch(new URL('music', selection.endpoint.url), {
        method: 'POST',
        headers: this.buildAuthHeaders(selection.endpoint),
        body: form,
        redirect: 'error',
        signal,
      });
      if (!response.ok) {
        if (response.status === 503) await this.checkWorkerBusy(response);
        else await response.body?.cancel();
        if (UNAVAILABLE_STATUSES.has(response.status)) {
          throw new MusicUnavailableError(`The worker cannot make music (${response.status})`);
        }
        throw new Error(`The music worker answered ${response.status}`);
      }

      await consumeNdjsonStream(response, {
        maxLineBytes: MUSIC_LINE_LIMIT * 2,
        maxTotalBytes: MUSIC_TOTAL_LIMIT,
        emptyError: 'The music worker sent no answer',
        lineTooLongError: 'A music line is too long',
        totalTooLargeError: 'The music is too large',
        isFinished: () => finished,
        onBytes: (added) => {
          bytesReceived += added;
        },
        onLine: async (line) => {
          if (line.length === 0) return;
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
              await outputHandle.write(Buffer.from(item.data, 'base64'));
              break;
            }
            case 'error': {
              throw new Error(`The music worker failed: ${item.message}`);
            }
            default: {
              finished = true;
            }
          }
        },
      });

      if (!finished || seconds === undefined) {
        throw new Error('The music worker stopped before it finished');
      }
    } catch (error) {
      if (!(error instanceof MusicUnavailableError)) {
        this.probeCache.delete(selection.endpoint.url);
      }
      recordUsage('failure');
      throw error;
    } finally {
      await outputHandle.close();
    }

    recordUsage('success');
    return { seconds };
  }

  async translateCaptions(
    selection: MlSelection,
    options: { source: string; target: string; lines: readonly string[]; modelName?: string },
    signal: AbortSignal,
  ): Promise<{ model: string; translations: string[] }> {
    if (selection.endpoint.cloud) {
      throw new CloudJobsUnavailableError(selection.workload);
    }

    const started = Date.now();
    let bytesReceived = 0;
    const requestedModel = options.modelName?.trim() || undefined;

    if (selection.desktopTask) {
      const payload = JSON.stringify({ source: options.source, target: options.target, lines: options.lines });
      let outcome: MlUsage['outcome'] = 'failure';
      try {
        const raw = await selection.desktopTask({
          workload: 'speech-translate',
          modelName: requestedModel ?? 'm2m100-418m',
          input: { text: payload },
          runtimeOptions: { language: options.source, targetLanguage: options.target },
          priority: 10,
        });
        const parsed = translationResultSchema.parse(raw);
        bytesReceived = Buffer.byteLength(JSON.stringify(parsed));
        outcome = 'success';
        return parsed;
      } finally {
        selection.record({
          bytesSent: Buffer.byteLength(payload),
          bytesReceived,
          durationMs: Date.now() - started,
          outcome,
        });
      }
    }

    const body = JSON.stringify(options.lines);
    const recordUsage = (outcome: MlUsage['outcome']) =>
      selection.record({
        bytesSent: Buffer.byteLength(body),
        bytesReceived,
        durationMs: Date.now() - started,
        outcome,
      });

    const workerModelName = requestedModel && requestedModel !== 'm2m100-418m' ? requestedModel : TRANSLATE_MODEL_NAME;
    const form = new FormData();
    form.append(
      'entries',
      JSON.stringify({
        translate: {
          textual: { modelName: workerModelName, options: { source: options.source, target: options.target } },
        },
      }),
    );
    form.append('lines', body);

    let parsed: z.infer<typeof translationResultSchema>;
    try {
      await this.authorize(selection.endpoint);
      const response = await fetch(new URL('translate', selection.endpoint.url), {
        method: 'POST',
        headers: this.buildAuthHeaders(selection.endpoint),
        body: form,
        redirect: 'error',
        signal,
      });
      if (!response.ok) {
        if (response.status === 503) await this.checkWorkerBusy(response);
        else await response.body?.cancel();
        if (UNAVAILABLE_STATUSES.has(response.status)) {
          throw new TranslationUnavailableError(`The worker cannot translate (${response.status})`);
        }
        throw new Error(`The translation worker answered ${response.status}`);
      }

      const rawBuffer = await readBoundedBuffer(
        response,
        TRANSLATION_TOTAL_LIMIT,
        'The translation worker sent no answer',
        'The translation is too large',
        (added) => {
          bytesReceived += added;
        },
      );
      parsed = translationResultSchema.parse(JSON.parse(rawBuffer.toString('utf8')));
      if (parsed.translations.length !== options.lines.length) {
        throw new Error('The translation worker did not answer every line');
      }
      await this.authorize(selection.endpoint);
    } catch (error) {
      if (!(error instanceof TranslationUnavailableError)) {
        this.probeCache.delete(selection.endpoint.url);
      }
      recordUsage('failure');
      throw error;
    }

    recordUsage('success');
    return parsed;
  }

  async planAssistantSearch(
    selection: MlSelection,
    request: AssistantPlanRequest,
    signal: AbortSignal,
  ): Promise<AssistantPlanAnswer> {
    if (selection.endpoint.cloud) {
      throw new AssistantPlannerUnavailableError('The Library Assistant planner does not run in Frameleaf Cloud yet');
    }

    const started = Date.now();
    const serialized = JSON.stringify(request);
    let bytesReceived = 0;

    if (selection.desktopTask) {
      let outcome: MlUsage['outcome'] = 'failure';
      try {
        const raw = await selection.desktopTask({
          workload: 'assistant-plan',
          input: { text: serialized },
          priority: 10,
          timeoutMs: 30_000,
        });
        const parsed = assistantPlanSchema.parse(raw);
        bytesReceived = Buffer.byteLength(JSON.stringify(parsed));
        outcome = 'success';
        return parsed;
      } finally {
        selection.record({
          bytesSent: Buffer.byteLength(serialized),
          bytesReceived,
          durationMs: Date.now() - started,
          outcome,
        });
      }
    }

    const recordUsage = (outcome: MlUsage['outcome']) =>
      selection.record({
        bytesSent: Buffer.byteLength(serialized),
        bytesReceived,
        durationMs: Date.now() - started,
        outcome,
      });

    try {
      await this.authorize(selection.endpoint);
      const response = await fetch(new URL('assistant/plan', selection.endpoint.url), {
        method: 'POST',
        headers: { ...this.buildAuthHeaders(selection.endpoint), 'Content-Type': 'application/json' },
        body: serialized,
        redirect: 'error',
        signal,
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (UNAVAILABLE_STATUSES.has(response.status)) {
          throw new AssistantPlannerUnavailableError(`The worker cannot plan (${response.status})`);
        }
        throw new Error(`The planner worker answered ${response.status}`);
      }

      const text = await response.text();
      bytesReceived = Buffer.byteLength(text);
      if (bytesReceived > ASSISTANT_PLAN_LIMIT) {
        throw new Error('The plan is too large');
      }
      const plan = assistantPlanSchema.parse(JSON.parse(text));
      recordUsage('success');
      return plan;
    } catch (error) {
      recordUsage('failure');
      throw error;
    }
  }

  async analyzeVoice(selection: MlSelection, wavPath: string, signal: AbortSignal): Promise<VoiceCleanupAnalysis> {
    let foundAnalysis: VoiceCleanupAnalysis | undefined;
    await this.runVoiceCleanup(
      selection,
      wavPath,
      { mode: 'analyze' },
      null,
      signal,
      () => {},
      (analysis) => {
        foundAnalysis = analysis;
      },
    );
    if (!foundAnalysis) {
      throw new Error('The voice clean-up worker sent no analysis');
    }
    return foundAnalysis;
  }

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
    const seconds = await this.runVoiceCleanup(selection, wavPath, entryOptions, outPath, signal, onProgress, () => {});
    if (seconds === undefined) {
      throw new Error('The voice clean-up worker sent no audio');
    }
    return { seconds };
  }

  private async runVoiceCleanup(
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

    const started = Date.now();
    const { size: bytesSent } = await stat(wavPath);
    let bytesReceived = 0;

    if (selection.desktopTask) {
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

        const parsed = desktopSoundSchema.parse(raw);
        const audioBytes = Buffer.from(parsed.base64, 'base64');
        bytesReceived = audioBytes.length;
        const handle = await open(outPath, 'w');
        try {
          await handle.writeFile(audioBytes);
        } finally {
          await handle.close();
        }
        onProgress(1, 1);
        outcome = 'success';
        return parsed.seconds;
      } finally {
        selection.record({ bytesSent, bytesReceived, durationMs: Date.now() - started, outcome });
      }
    }

    const recordUsage = (outcome: MlUsage['outcome']) =>
      selection.record({ bytesSent, bytesReceived, durationMs: Date.now() - started, outcome });

    const form = new FormData();
    form.append(
      'entries',
      JSON.stringify({ 'voice-cleanup': { audio: { modelName: VOICE_CLEANUP_MODEL_NAME, options } } }),
    );
    form.append('audio', await openAsBlob(wavPath, { type: 'audio/wav' }), 'audio.wav');

    const outputHandle = outPath ? await open(outPath, 'w') : null;
    let seconds: number | undefined;
    let wroteAudio = false;
    let finished = false;

    try {
      await this.authorize(selection.endpoint);
      const response = await fetch(new URL('voice-cleanup', selection.endpoint.url), {
        method: 'POST',
        headers: this.buildAuthHeaders(selection.endpoint),
        body: form,
        redirect: 'error',
        signal,
      });
      if (!response.ok) {
        if (response.status === 503) await this.checkWorkerBusy(response);
        else await response.body?.cancel();
        if (UNAVAILABLE_STATUSES.has(response.status)) {
          throw new VoiceCleanupUnavailableError(`The worker cannot clean up voices (${response.status})`);
        }
        throw new Error(`The voice clean-up worker answered ${response.status}`);
      }

      await consumeNdjsonStream(response, {
        maxLineBytes: VOICE_LINE_LIMIT * 2,
        maxTotalBytes: VOICE_TOTAL_LIMIT,
        emptyError: 'The voice clean-up worker sent no answer',
        lineTooLongError: 'A voice clean-up line is too long',
        totalTooLargeError: 'The cleaned sound is too large',
        isFinished: () => finished,
        onBytes: (added) => {
          bytesReceived += added;
        },
        onLine: async (line) => {
          if (line.length === 0) return;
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
              if (seconds === undefined || !outputHandle) {
                throw new Error('The voice clean-up worker sent audio out of turn');
              }
              wroteAudio = true;
              await outputHandle.write(Buffer.from(item.data, 'base64'));
              break;
            }
            case 'error': {
              throw new Error(`The voice clean-up worker failed: ${item.message}`);
            }
            default: {
              finished = true;
            }
          }
        },
      });

      if (!finished) {
        throw new Error('The voice clean-up worker stopped before it finished');
      }
      if (outputHandle && !wroteAudio) {
        throw new Error('The voice clean-up worker sent no audio');
      }
    } catch (error) {
      if (!(error instanceof VoiceCleanupUnavailableError)) {
        this.probeCache.delete(selection.endpoint.url);
      }
      recordUsage('failure');
      throw error;
    } finally {
      await outputHandle?.close();
    }

    recordUsage('success');
    return seconds;
  }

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

    const started = Date.now();
    let bytesSent = 0;
    let bytesReceived = 0;

    if (selection.desktopTask) {
      let outcome: MlUsage['outcome'] = 'failure';
      try {
        const encodedFrames: string[] = [];
        for (const framePath of framePaths) {
          const data = await readFile(framePath);
          bytesSent += data.length;
          encodedFrames.push(data.toString('base64'));
        }
        const raw = await selection.desktopTask({
          workload: 'subject-matte',
          modelName: SUBJECT_MATTE_MODEL_NAME,
          input: {
            text: JSON.stringify({
              frames: encodedFrames,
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

    const recordUsage = (outcome: MlUsage['outcome']) =>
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
    const seenFrames = new Set<number>();

    try {
      await this.authorize(selection.endpoint);
      const response = await fetch(new URL('subject-matte', selection.endpoint.url), {
        method: 'POST',
        headers: this.buildAuthHeaders(selection.endpoint),
        body: form,
        redirect: 'error',
        signal,
      });
      if (!response.ok) {
        if (response.status === 503) await this.checkWorkerBusy(response);
        else await response.body?.cancel();
        if (UNAVAILABLE_STATUSES.has(response.status)) {
          throw new CutoutUnavailableError(`The worker cannot cut out a subject (${response.status})`);
        }
        throw new Error(`The cut-out worker answered ${response.status}`);
      }

      await consumeNdjsonStream(response, {
        maxLineBytes: SUBJECT_MATTE_LINE_LIMIT,
        maxTotalBytes: SUBJECT_MATTE_TOTAL_LIMIT,
        emptyError: 'The cut-out worker sent no answer',
        lineTooLongError: 'A cut-out line is too long',
        totalTooLargeError: 'The cut-out is too large',
        isFinished: () => finished,
        onBytes: (added) => {
          bytesReceived += added;
        },
        onLine: async (line) => {
          if (line.length === 0) return;
          const item = subjectMatteStreamItemSchema.parse(JSON.parse(line.toString('utf8')));
          switch (item.type) {
            case 'progress': {
              onProgress(item.done, item.total);
              break;
            }
            case 'frame': {
              if (item.index >= framePaths.length || seenFrames.has(item.index)) {
                throw new Error('The cut-out worker sent an unexpected frame');
              }
              seenFrames.add(item.index);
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
        },
      });

      if (!finished || seenFrames.size !== framePaths.length) {
        throw new Error('The cut-out worker stopped before it finished');
      }
      await this.authorize(selection.endpoint);
    } catch (error) {
      if (!(error instanceof CutoutUnavailableError || error instanceof CutoutWorkerError)) {
        this.probeCache.delete(selection.endpoint.url);
      }
      recordUsage('failure');
      throw error;
    }

    recordUsage('success');
  }

  setCloudProber(prober: CloudMlProber | null) {
    this.cloudProber = prober;
  }

  private throwBusyWorker(): never {
    deferJobUntilDependency('destination-capacity');
    throw new ServiceUnavailableException('Machine learning worker is busy; try again shortly');
  }

  private async checkWorkerBusy(response: Response) {
    const body = await this.readDiagnosticJson(response).catch(() => null);
    if (z.object({ detail: z.literal('ml_worker_busy') }).safeParse(body).success) {
      this.throwBusyWorker();
    }
  }

  private buildAuthHeaders(endpoint: MlEndpoint): Record<string, string> {
    const headers: Record<string, string> = endpoint.authToken ? { Authorization: `Bearer ${endpoint.authToken}` } : {};
    if (!endpoint.cloud && this._config?.urls.includes(endpoint.url) && canSendDownloadKeyTo(endpoint.url)) {
      headers[MODEL_DOWNLOAD_KEY_HEADER] = this.modelDownloadKey ?? '';
    }
    return headers;
  }

  setModelDownloadKey(key: string | null) {
    this.modelDownloadKey = key;
  }

  private async resolveLocalGenerativeWorker(): Promise<{ url: string; base: URL }> {
    if (!this.config.enabled) {
      throw new GenerativeEditUnavailableError('Machine learning is turned off', 'disabled');
    }
    const url = this.getLocalUrls()[0];
    await this.verifyLocalUrlPersisted(url);
    await this.authorize({ url });
    if (!url || url === FRAMELEAF_CLOUD_ENDPOINT.url) {
      throw new GenerativeEditUnavailableError('No machine learning worker on this server', 'no-local-worker');
    }
    const base = new URL(ensureTrailingSlash(url));
    if (!isHttpOrHttps(base.protocol) || isCloudOwnedHost(base.hostname)) {
      throw new GenerativeEditUnavailableError('Generative edits run on this server only', 'no-local-worker');
    }
    return { url, base };
  }

  async generativeEditStatusLocal(): Promise<GenerativeEditStatus> {
    const { available, reason } = await this.localTaskStatus('generative-edit');
    return { available, reason };
  }

  /** What the local worker's `/capabilities` says about one graphics-card task. */
  private async localTaskStatus(name: string): Promise<GenerativeEditStatus & { ready: boolean }> {
    try {
      const { url, base } = await this.resolveLocalGenerativeWorker();
      const response = await fetch(new URL('capabilities', base), {
        headers: this.buildAuthHeaders({ url, authToken: process.env.FRAMELEAF_ML_AUTH_TOKEN?.trim() }),
        signal: AbortSignal.timeout(Math.min(5000, Math.max(250, this.probeTimeoutMs()))),
        redirect: 'error',
      });
      if (!response.ok) {
        await response.body?.cancel();
        return { available: false, ready: false, reason: 'unreachable' };
      }

      const parsed = z
        .object({
          tasks: z
            .looseObject({
              [name]: z
                .object({
                  available: z.boolean(),
                  ready: z.boolean().optional(),
                  reason: z.string().max(64).nullable().optional(),
                })
                .optional(),
            })
            .optional(),
        })
        .safeParse(await this.readDiagnosticJson(response));

      const task = parsed.success ? parsed.data.tasks?.[name] : undefined;
      if (!task) {
        return { available: false, ready: false, reason: 'not-supported' };
      }
      return {
        available: task.available,
        ready: task.ready ?? task.available,
        reason: task.available ? null : (task.reason ?? 'unavailable'),
      };
    } catch (error) {
      if (error instanceof GenerativeEditUnavailableError) {
        return { available: false, ready: false, reason: error.reason };
      }
      return { available: false, ready: false, reason: 'unreachable' };
    }
  }

  async generativeEdit(
    selection: MlSelection | null,
    input: GenerativeEditRequest,
    signal?: AbortSignal,
  ): Promise<GenerativeEditResult> {
    if (selection?.desktopTask) {
      const { request, finish } = await prepareDesktopGenerative(input);
      const raw = await selection.desktopTask({
        workload: 'generative-edit',
        modelName: 'qwen-image-2.1',
        input: {
          text: JSON.stringify({
            params: request.params,
            image: request.image.toString('base64'),
            reference: request.reference?.toString('base64'),
            referenceMask: request.referenceMask?.toString('base64'),
          }),
        },
        priority: 10,
        timeoutMs: GENERATIVE_EDIT_TIMEOUT_MS,
      });
      const { png, seed, model } = z
        .object({ png: z.string().min(1), seed: z.int().min(0), model: z.string().min(1).max(120) })
        .parse(raw);
      signal?.throwIfAborted();
      return { ...(await finish(Buffer.from(png, 'base64'))), seed, model };
    }
    return this.generativeEditLocal(input, signal);
  }

  async generativeEditLocal(input: GenerativeEditRequest, signal?: AbortSignal): Promise<GenerativeEditResult> {
    const { url, base } = await this.resolveLocalGenerativeWorker();
    const endpoint = new URL('generative-edit', base);
    const form = new FormData();
    form.append('params', JSON.stringify(input.params));

    const parts: ReadonlyArray<[string, Buffer | undefined]> = [
      ['image', input.image],
      ['mask', input.mask],
      ['reference', input.reference],
      ['referenceMask', input.referenceMask],
    ];
    for (const [field, data] of parts) {
      if (data) {
        form.append(field, new Blob([new Uint8Array(data)]));
      }
    }

    const deadline = AbortSignal.timeout(GENERATIVE_EDIT_TIMEOUT_MS);
    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        body: form,
        headers: this.buildAuthHeaders({ url, authToken: process.env.FRAMELEAF_ML_AUTH_TOKEN?.trim() }),
        redirect: 'error',
        signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new GenerativeEditUnavailableError('The machine learning worker did not answer', 'unreachable');
    }

    if (!response.ok) {
      const detail = await response.json().catch(() => null);
      const reason = typeof detail?.reason === 'string' ? detail.reason.slice(0, 64) : null;
      if (UNAVAILABLE_STATUSES.has(response.status)) {
        throw new GenerativeEditUnavailableError(
          `This server cannot make generative edits now (${response.status})`,
          reason,
        );
      }
      const messageSuffix = typeof detail?.detail === 'string' ? `: ${detail.detail.slice(0, 200)}` : '';
      throw new Error(`The generative edit failed (${response.status})${messageSuffix}`);
    }

    const bodyBuffer = await readBoundedBuffer(
      response,
      GENERATIVE_EDIT_RESPONSE_LIMIT,
      'Empty generative edit result',
      'The generative edit result is too large',
    );
    const parsed = z
      .object({
        png: z.string().min(1),
        width: z.int().min(1).max(16_384),
        height: z.int().min(1).max(16_384),
        seed: z.int().min(0),
        model: z.string().min(1).max(120),
      })
      .parse(JSON.parse(bodyBuffer.toString()));

    await this.authorize({ url });
    return { ...parsed, png: Buffer.from(parsed.png, 'base64') };
  }

  private probeTimeoutMs(): number {
    return this.config.availabilityChecks.timeout;
  }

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
      const cloudProbe = await this.cloudProber({ maxAgeMs, includeHardware });
      await this.authorize(endpoint);
      return cloudProbe;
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

    const flightKey = JSON.stringify([endpoint.url, endpoint.authToken, authorityIdentity, includeHardware]);
    let inFlight = this.inFlightProbes.get(flightKey);
    if (!inFlight) {
      inFlight = this.executeLocalProbe(endpoint, authorityIdentity, includeHardware);
      this.inFlightProbes.set(flightKey, inFlight);
    }

    try {
      const result = await inFlight;
      if ((await this.authorize(endpoint)) !== authorityIdentity) {
        throw recoveryMlRefusal();
      }
      return result;
    } finally {
      if (this.inFlightProbes.get(flightKey) === inFlight) {
        this.inFlightProbes.delete(flightKey);
      }
    }
  }

  private async executeLocalProbe(
    endpoint: MlEndpoint,
    authorityIdentity: string | undefined,
    includeHardware: boolean,
  ): Promise<MlEndpointProbe> {
    const timeout = Math.min(5000, Math.max(250, this.probeTimeoutMs()));
    const started = Date.now();
    const probedAt = new Date(started);

    const finalize = async (probe: Omit<MlEndpointProbe, 'latencyMs' | 'probedAt'>): Promise<MlEndpointProbe> => {
      if ((await this.authorize(endpoint)) !== authorityIdentity) {
        throw recoveryMlRefusal();
      }
      const completed: MlEndpointProbe = { ...probe, latencyMs: Date.now() - started, probedAt };
      this.probeCache.set(endpoint.url, {
        authToken: endpoint.authToken,
        authorityIdentity,
        hardwareChecked: includeHardware,
        probe: completed,
      });
      return completed;
    };

    const describeError = (error: unknown) => (error instanceof Error ? error.message : String(error));

    try {
      await this.authorize(endpoint);
      const safeBaseUrl = checkSafeEndpointUrl(endpoint.url, { allowHttp: true, allowLoopback: true });
      await assertEndpointHostResolvesSafely(safeBaseUrl, { allowLoopback: true });
      const pingResponse = await fetch(new URL('ping', safeBaseUrl), {
        headers: this.buildAuthHeaders(endpoint),
        signal: AbortSignal.timeout(timeout),
        redirect: 'error',
      });
      await pingResponse.body?.cancel();
      if (!pingResponse.ok) {
        return finalize({
          reachable: false,
          workloads: [],
          hardware: null,
          error: `ping returned ${pingResponse.status}`,
        });
      }
    } catch (error) {
      return finalize({ reachable: false, workloads: [], hardware: null, error: describeError(error) });
    }

    let workloads: MlWorkload[];
    let claimsPhotoOperation = false;
    try {
      await this.authorize(endpoint);
      const capResponse = await fetch(new URL('capabilities', endpoint.url), {
        headers: this.buildAuthHeaders(endpoint),
        signal: AbortSignal.timeout(timeout),
        redirect: 'error',
      });
      if (capResponse.ok) {
        const body = (await this.readDiagnosticJson(capResponse)) as CapabilitiesPayload;
        workloads = Array.isArray(body.workloads) ? body.workloads.filter(isMlWorkload) : [];
        claimsPhotoOperation =
          Array.isArray(body.workloads) &&
          Object.values(PHOTO_OPERATION_WORKLOADS).some((name) => (body.workloads as unknown[]).includes(name));
      } else if (capResponse.status === 404) {
        await capResponse.body?.cancel();
        workloads = [...LIBRARY_ML_WORKLOADS];
      } else {
        await capResponse.body?.cancel();
        return finalize({
          reachable: true,
          workloads: [],
          hardware: null,
          error: `capabilities returned ${capResponse.status}`,
        });
      }
    } catch (error) {
      return finalize({ reachable: true, workloads: [], hardware: null, error: describeError(error) });
    }

    let hardware: MachineLearningHardwareResponse | null = null;
    if (includeHardware) {
      try {
        await this.authorize(endpoint);
        const hwResponse = await fetch(new URL('hardware', endpoint.url), {
          headers: this.buildAuthHeaders(endpoint),
          signal: AbortSignal.timeout(timeout),
          redirect: 'error',
        });
        if (hwResponse.ok) {
          hardware = diagnosticHardwareSchema.parse(await this.readDiagnosticJson(hwResponse));
        } else {
          await hwResponse.body?.cancel();
        }
      } catch {
        // Hardware metadata is optional for admission.
      }
    }

    if (workloads.some((workload) => RESTORATION_WORKLOADS.has(workload))) {
      const verified = await this.fetchVerifiedRestorationWorkloads(endpoint);
      workloads = workloads.filter((workload) => !RESTORATION_WORKLOADS.has(workload) || verified.has(workload));
    }

    const photoOperations = claimsPhotoOperation ? await this.fetchVerifiedPhotoOperations(endpoint) : [];

    return finalize({
      reachable: true,
      workloads,
      hardware,
      error: null,
      ...(photoOperations.length > 0 && { photoOperations }),
    });
  }

  private async fetchVerifiedRestorationWorkloads(endpoint: MlEndpoint): Promise<Set<MlWorkload>> {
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

  private async fetchVerifiedPhotoOperations(endpoint: MlEndpoint): Promise<RestorationPhotoOperation[]> {
    try {
      return (await this.getRestorationModels(endpoint)).photoOperations ?? [];
    } catch {
      return [];
    }
  }

  private async readDiagnosticJson(response: Response): Promise<unknown> {
    const buffer = await readBoundedBuffer(
      response,
      DIAGNOSTIC_JSON_LIMIT,
      'Missing diagnostic response',
      'Diagnostic response exceeds 32 KiB',
    );
    return JSON.parse(buffer.toString('utf8'));
  }

  private redactRequest(config: MachineLearningRequest): string {
    const cloned = JSON.parse(JSON.stringify(config));
    for (const task of Object.values<any>(cloned)) {
      for (const entry of Object.values<any>(task ?? {})) {
        if (entry?.options?.external_prompt !== undefined) {
          entry.options.external_prompt = '[redacted]';
        }
      }
    }
    return JSON.stringify(cloned);
  }

  private async predict<T>(
    selection: MlSelection,
    payload: ModelPayload,
    config: MachineLearningRequest,
    bound?: { binding: Record<string, unknown>; parse: (value: unknown) => T; path?: 'predict-face-bound' },
    signal?: AbortSignal,
  ): Promise<T> {
    if (selection.desktopClip || selection.desktopOcr || selection.desktopFace || selection.desktopDescription) {
      throw new Error('desktop_bound_profile_required');
    }
    if (selection.endpoint.cloud) {
      throw new CloudJobsUnavailableError(selection.workload);
    }

    const coalesceInfo = !bound && 'imagePath' in payload ? inspectCoalesceEligibility(config) : null;
    try {
      if (coalesceInfo && 'imagePath' in payload) {
        return await this.coalescer.submit<T>({
          endpointKey: endpointKey(selection.endpoint),
          imagePath: payload.imagePath,
          taskKey: coalesceInfo.taskKey,
          clipModelName: coalesceInfo.clipModelName,
          signal: mergeAbortSignals(signal, jobSignal()),
          meta: { selection, config },
        });
      }
      return await this.predictDirect<T>(selection, payload, config, bound, signal);
    } catch (error) {
      if (error instanceof MlWorkerBusyError) {
        this.throwBusyWorker();
      }
      deferForLockedKey(error);
      throw error;
    }
  }

  private raceWithAbort<R>(promise: Promise<R>, signal?: AbortSignal, onAbort?: () => void): Promise<R> {
    if (!signal) {
      return promise;
    }
    if (signal.aborted) {
      void promise.catch(() => {});
      onAbort?.();
      return Promise.reject(abortReasonOf(signal));
    }

    return new Promise<R>((resolvePromise, rejectPromise) => {
      const handleAbort = () => {
        void promise.catch(() => {});
        onAbort?.();
        rejectPromise(abortReasonOf(signal));
      };
      signal.addEventListener('abort', handleAbort, { once: true });
      promise
        .then((value) => {
          signal.removeEventListener('abort', handleAbort);
          resolvePromise(value);
        })
        .catch((error) => {
          signal.removeEventListener('abort', handleAbort);
          rejectPromise(error);
        });
    });
  }

  private attachCoalesceAbortWatchers(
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
      formData = await this.raceWithAbort(this.buildPredictFormData(payload, config), signal, () => {
        abortedDuringPrep = true;
      });
      if (bound) {
        formData.set('binding', JSON.stringify(bound.binding));
        const inputField = formData.get('image') ?? formData.get('text');
        const inputSize = inputField instanceof Blob ? inputField.size : Buffer.byteLength(inputField ?? '');
        if (!inputSize || inputSize > MAX_BOUND_INPUT_BYTES) {
          throw new Error('producer_input_invalid');
        }
      }
      bytesSent = await this.raceWithAbort(this.measurePayload(payload), signal, () => {
        abortedDuringPrep = true;
      });
    } catch (error) {
      if (abortedDuringPrep) {
        this.probeCache.delete(selection.endpoint.url);
        selection.record({ bytesSent: 0, bytesReceived: 0, durationMs: Date.now() - started, outcome: 'failure' });
        throw new Error(
          `Machine learning request '${this.redactRequest(config)}' to ${target} failed: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
      throw error;
    }

    const makeUsage = (outcome: MlUsage['outcome'], bytesReceived: number, sent = bytesSent): MlUsage => ({
      bytesSent: sent,
      bytesReceived,
      durationMs: Date.now() - started,
      outcome,
    });

    let fetchDispatched = false;
    let response: Response;
    let body: string;

    try {
      await this.raceWithAbort(this.authorize(selection.endpoint), signal);
      if (signal?.aborted) {
        throw abortReasonOf(signal);
      }
      fetchDispatched = true;
      ({ response, body } = await fetchJobText(
        new URL(bound?.path ?? (bound ? 'predict-bound' : 'predict'), selection.endpoint.url),
        {
          method: 'POST',
          headers: this.buildAuthHeaders(selection.endpoint),
          body: formData,
          redirect: 'error',
          ...(signal && { signal }),
        },
        undefined,
        bound ? 4 * 1024 * 1024 : undefined,
      ));
      await this.raceWithAbort(this.authorize(selection.endpoint), signal);
    } catch (error: Error | unknown) {
      this.probeCache.delete(selection.endpoint.url);
      selection.record(makeUsage('failure', 0, fetchDispatched ? bytesSent : 0));
      const message = `Machine learning request '${this.redactRequest(config)}' to ${target} failed: ${error instanceof Error ? error.message : String(error)}`;
      throw isTransportError(error)
        ? new MachineLearningTransportError(message, { cause: error })
        : new Error(message, { cause: error });
    }

    if (!response.ok) {
      selection.record(makeUsage('failure', body.length));
      const detail = parseErrorDetail(body);
      if (response.status === 422 && detail === 'model_runtime_unavailable') {
        throw new MachineLearningModelRuntimeUnavailableError(
          `Machine learning request '${this.redactRequest(config)}' to ${target} names a model this worker can't run`,
        );
      }
      if (bound && response.status === 409 && detail === 'model_identity_unavailable') {
        throw new MachineLearningBindingRefusedError(
          `model_identity_unavailable: the AI at ${target} does not serve this model under any runtime revision ` +
            `the model catalogue has for it (its build is not one of them, or its model files differ), so it ` +
            `cannot do '${this.redactRequest(config)}'. Its build and this server's catalogue must come from one release.`,
        );
      }
      if (response.status === 503 && detail === 'ml_worker_busy') {
        throw new MlWorkerBusyError();
      }
      throw new Error(
        `Machine learning request '${this.redactRequest(config)}' to ${target} failed with status ${response.status}: ${response.statusText}`,
      );
    }

    if (bound) {
      let parsed: T;
      try {
        parsed = bound.parse(JSON.parse(body));
      } catch {
        selection.record(makeUsage('failure', body.length));
        throw new Error('producer_result_invalid');
      }
      selection.record(makeUsage('success', body.length));
      return parsed;
    }

    selection.record(makeUsage('success', body.length));
    return JSON.parse(body) as T;
  }

  private rejectCoalescedAbort(item: CoalesceItem<CoalesceMeta>, reason: unknown, started: number): void {
    if (item.settled) return;
    const { selection, config } = item.request.meta;
    selection.record({ bytesSent: 0, bytesReceived: 0, durationMs: Date.now() - started, outcome: 'failure' });
    const target = `${selection.kind} destination ${selection.destinationId}`;
    item.reject(
      new Error(
        `Machine learning request '${this.redactRequest(config)}' to ${target} failed: ${reason instanceof Error ? reason.message : String(reason)}`,
        { cause: reason },
      ),
    );
  }

  private rejectCoalescedAuthFailure(
    item: CoalesceItem<CoalesceMeta>,
    error: unknown,
    bytesSent: number,
    durationMs: number,
  ): void {
    if (item.settled) return;
    const { selection, config } = item.request.meta;
    this.probeCache.delete(selection.endpoint.url);
    selection.record({ bytesSent, bytesReceived: 0, durationMs, outcome: 'failure' });
    const target = `${selection.kind} destination ${selection.destinationId}`;
    item.reject(
      new Error(
        `Machine learning request '${this.redactRequest(config)}' to ${target} failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      ),
    );
  }

  private async runCoalescedSingle(item: CoalesceItem<CoalesceMeta>): Promise<void> {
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

  private async runCoalescedSameImageBatch(imagePath: string, items: CoalesceItem<CoalesceMeta>[]): Promise<void> {
    await queueExecution.exit(async () => {
      const started = Date.now();
      const { detachItem, detachAll } = this.attachCoalesceAbortWatchers(items, started);
      const replayOne = (item: CoalesceItem<CoalesceMeta>) => {
        detachItem(item);
        return this.runCoalescedSingle(item);
      };

      try {
        const active = items.filter((item) => !item.settled);
        if (active.length === 0) return;
        if (active.length === 1) {
          await replayOne(active[0]);
          return;
        }

        let fileBuffer: Buffer;
        try {
          fileBuffer = await readPlainFile(imagePath);
        } catch (error) {
          for (const item of active) {
            if (!item.settled) item.reject(error);
          }
          return;
        }

        const authorizedSet = new Set<CoalesceItem<CoalesceMeta>>();
        await Promise.all(
          active.map(async (item) => {
            if (item.settled) return;
            try {
              await this.authorize(item.request.meta.selection.endpoint);
            } catch (error) {
              if (!item.settled) {
                this.rejectCoalescedAuthFailure(item, error, 0, Date.now() - started);
              }
              return;
            }
            if (!item.settled) {
              authorizedSet.add(item);
            }
          }),
        );

        const ready = active.filter((item) => !item.settled && authorizedSet.has(item));
        if (ready.length === 0) return;
        if (ready.length === 1) {
          await replayOne(ready[0]);
          return;
        }

        const bytesSent = fileBuffer.byteLength;
        const mergedEntries: Record<string, unknown> = {};
        for (const item of ready) {
          mergedEntries[item.request.taskKey] = (item.request.meta.config as Record<string, unknown>)[
            item.request.taskKey
          ];
        }

        const formData = new FormData();
        formData.append('entries', JSON.stringify(mergedEntries));
        formData.append('image', new Blob([new Uint8Array(fileBuffer)]));

        const endpoint = ready[0].request.meta.selection.endpoint;
        const requestStarted = Date.now();
        const { signal: batchSignal, cleanup: cleanupAbort } = createBatchAbortSignal(ready, () => {});

        const recordSharedFailure = (
          callers: readonly CoalesceItem<CoalesceMeta>[],
          bytesReceived: number,
          durationMs: number,
        ) => {
          for (const [idx, item] of callers.entries()) {
            if (item.settled) continue;
            item.request.meta.selection.record({
              bytesSent: distributeBytes(bytesSent, idx, callers.length),
              bytesReceived: distributeBytes(bytesReceived, idx, callers.length),
              durationMs,
              outcome: 'failure',
            });
          }
        };

        let response: Response;
        let body: string;
        try {
          if (batchSignal.aborted) return;
          ({ response, body } = await fetchJobText(new URL('predict', endpoint.url), {
            method: 'POST',
            headers: this.buildAuthHeaders(endpoint),
            body: formData,
            redirect: 'error',
            signal: batchSignal,
          }));
        } catch (error) {
          const remaining = ready.filter((item) => !item.settled);
          if (remaining.length === 0) return;
          this.probeCache.delete(endpoint.url);
          const durationMs = Date.now() - requestStarted;
          for (const [idx, item] of remaining.entries()) {
            if (item.settled) continue;
            const { selection, config } = item.request.meta;
            selection.record({
              bytesSent: distributeBytes(bytesSent, idx, remaining.length),
              bytesReceived: 0,
              durationMs,
              outcome: 'failure',
            });
            const target = `${selection.kind} destination ${selection.destinationId}`;
            const message = `Machine learning request '${this.redactRequest(config)}' to ${target} failed: ${error instanceof Error ? error.message : String(error)}`;
            item.reject(
              isTransportError(error)
                ? new MachineLearningTransportError(message, { cause: error })
                : new Error(message, { cause: error }),
            );
          }
          return;
        } finally {
          cleanupAbort();
        }

        const remaining = ready.filter((item) => !item.settled);
        if (remaining.length === 0) return;

        if (!response.ok) {
          const durationMs = Date.now() - requestStarted;
          if (response.status === 503 && parseErrorDetail(body) === 'ml_worker_busy') {
            await Promise.all(
              remaining.map(async (item, idx) => {
                if (item.settled) return;
                const { selection } = item.request.meta;
                const sentShare = distributeBytes(bytesSent, idx, remaining.length);
                try {
                  await this.authorize(selection.endpoint);
                } catch (error) {
                  if (!item.settled) {
                    this.rejectCoalescedAuthFailure(item, error, sentShare, durationMs);
                  }
                  return;
                }
                if (item.settled) return;
                selection.record({
                  bytesSent: sentShare,
                  bytesReceived: distributeBytes(body.length, idx, remaining.length),
                  durationMs,
                  outcome: 'failure',
                });
                item.reject(new MlWorkerBusyError());
              }),
            );
            return;
          }

          recordSharedFailure(remaining, body.length, durationMs);
          await Promise.allSettled(remaining.filter((item) => !item.settled).map((item) => replayOne(item)));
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
          recordSharedFailure(remaining, body.length, Date.now() - requestStarted);
          await Promise.allSettled(remaining.filter((item) => !item.settled).map((item) => replayOne(item)));
          return;
        }

        const durationMs = Date.now() - requestStarted;
        await Promise.allSettled(
          remaining.map(async (item, idx) => {
            if (item.settled) return;
            const taskKey = item.request.taskKey;
            const { selection } = item.request.meta;
            const sentShare = distributeBytes(bytesSent, idx, remaining.length);
            const receivedShare = distributeBytes(body.length, idx, remaining.length);

            if (!Object.hasOwn(parsed, taskKey) || parsed[taskKey] === undefined) {
              selection.record({
                bytesSent: sentShare,
                bytesReceived: receivedShare,
                durationMs,
                outcome: 'failure',
              });
              await replayOne(item);
              return;
            }

            try {
              await this.authorize(selection.endpoint);
            } catch (error) {
              if (!item.settled) {
                this.rejectCoalescedAuthFailure(item, error, sentShare, durationMs);
              }
              return;
            }
            if (item.settled) return;

            const slice: Record<string, unknown> = { [taskKey]: parsed[taskKey] };
            if ('imageWidth' in parsed) slice.imageWidth = parsed.imageWidth;
            if ('imageHeight' in parsed) slice.imageHeight = parsed.imageHeight;
            selection.record({
              bytesSent: sentShare,
              bytesReceived: receivedShare,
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

  private async runCoalescedClipBatch(modelName: string, items: CoalesceItem<CoalesceMeta>[]): Promise<void> {
    await queueExecution.exit(async () => {
      const started = Date.now();
      const { detachItem, detachAll } = this.attachCoalesceAbortWatchers(items, started);
      const replayOne = (item: CoalesceItem<CoalesceMeta>) => {
        detachItem(item);
        return this.runCoalescedSingle(item);
      };

      try {
        const active = items.filter((item) => !item.settled);
        if (active.length === 0) return;
        if (active.length === 1) {
          await replayOne(active[0]);
          return;
        }

        const endpoint = active[0].request.meta.selection.endpoint;
        if (this.isImageBatchUnsupported(endpoint.url)) {
          await Promise.allSettled(active.map((item) => replayOne(item)));
          return;
        }

        const loaded: Array<{ item: CoalesceItem<CoalesceMeta>; buffer: Buffer }> = [];
        for (const item of active) {
          if (item.settled) continue;
          try {
            const buffer = await readPlainFile(item.request.imagePath);
            if (!item.settled) {
              loaded.push({ item, buffer });
            }
          } catch (error) {
            if (!item.settled) item.reject(error);
          }
        }

        const authorizedSet = new Set<CoalesceItem<CoalesceMeta>>();
        await Promise.all(
          loaded.map(async ({ item }) => {
            if (item.settled) return;
            try {
              await this.authorize(item.request.meta.selection.endpoint);
            } catch (error) {
              if (!item.settled) {
                this.rejectCoalescedAuthFailure(item, error, 0, Date.now() - started);
              }
              return;
            }
            if (!item.settled) {
              authorizedSet.add(item);
            }
          }),
        );

        const ready = loaded.filter(({ item }) => !item.settled && authorizedSet.has(item));
        if (ready.length === 0) return;
        if (ready.length === 1) {
          await replayOne(ready[0].item);
          return;
        }

        const batchConfig: ClipVisualRequest = { [ModelTask.SEARCH]: { [ModelType.VISUAL]: { modelName } } };
        const formData = new FormData();
        formData.append('entries', JSON.stringify(batchConfig));
        for (const [idx, { buffer }] of ready.entries()) {
          formData.append('images', new Blob([new Uint8Array(buffer)]), `frame-${idx}.jpg`);
        }

        const requestStarted = Date.now();
        const { signal: batchSignal, cleanup: cleanupAbort } = createBatchAbortSignal(
          ready.map((entry) => entry.item),
          () => {},
        );

        const recordBatchFailures = (
          entries: ReadonlyArray<{ item: CoalesceItem<CoalesceMeta>; buffer: Buffer }>,
          bytesReceived: number,
          durationMs: number,
        ) => {
          for (const [idx, { item, buffer }] of entries.entries()) {
            if (item.settled) continue;
            item.request.meta.selection.record({
              bytesSent: buffer.byteLength,
              bytesReceived: distributeBytes(bytesReceived, idx, entries.length),
              durationMs,
              outcome: 'failure',
            });
          }
        };

        let response: Response;
        let body: string;
        try {
          if (batchSignal.aborted) return;
          ({ response, body } = await fetchJobText(new URL('predict-batch', endpoint.url), {
            method: 'POST',
            headers: this.buildAuthHeaders(endpoint),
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
            const message = `Machine learning request '${this.redactRequest(config)}' to ${target} failed: ${error instanceof Error ? error.message : String(error)}`;
            item.reject(
              isTransportError(error)
                ? new MachineLearningTransportError(message, { cause: error })
                : new Error(message, { cause: error }),
            );
          }
          return;
        } finally {
          cleanupAbort();
        }

        const remaining = ready.filter(({ item }) => !item.settled);
        if (remaining.length === 0) return;

        if (!response.ok) {
          const durationMs = Date.now() - requestStarted;
          if (response.status === 503 && parseErrorDetail(body) === 'ml_worker_busy') {
            await Promise.all(
              remaining.map(async ({ item, buffer }, idx) => {
                if (item.settled) return;
                const { selection } = item.request.meta;
                try {
                  await this.authorize(selection.endpoint);
                } catch (error) {
                  if (!item.settled) {
                    this.rejectCoalescedAuthFailure(item, error, buffer.byteLength, durationMs);
                  }
                  return;
                }
                if (item.settled) return;
                selection.record({
                  bytesSent: buffer.byteLength,
                  bytesReceived: distributeBytes(body.length, idx, remaining.length),
                  durationMs,
                  outcome: 'failure',
                });
                item.reject(new MlWorkerBusyError());
              }),
            );
            return;
          }

          if (response.status === 404 || response.status === 405) {
            this.markImageBatchUnsupported(endpoint.url);
          }
          recordBatchFailures(remaining, body.length, durationMs);
          await Promise.allSettled(remaining.filter(({ item }) => !item.settled).map(({ item }) => replayOne(item)));
          return;
        }

        let parsed: z.infer<typeof clipBatchResponseSchema>;
        try {
          parsed = clipBatchResponseSchema.parse(JSON.parse(body));
          if (parsed.results.length !== ready.length) {
            throw new Error('batch result length mismatch');
          }
        } catch {
          recordBatchFailures(remaining, body.length, Date.now() - requestStarted);
          await Promise.allSettled(remaining.filter(({ item }) => !item.settled).map(({ item }) => replayOne(item)));
          return;
        }

        const durationMs = Date.now() - requestStarted;
        await Promise.all(
          ready.map(async ({ item, buffer }, idx) => {
            if (item.settled) return;
            const { selection } = item.request.meta;
            try {
              await this.authorize(selection.endpoint);
            } catch (error) {
              if (!item.settled) {
                this.rejectCoalescedAuthFailure(item, error, buffer.byteLength, durationMs);
              }
              return;
            }
            if (item.settled) return;
            selection.record({
              bytesSent: buffer.byteLength,
              bytesReceived: distributeBytes(body.length, idx, ready.length),
              durationMs,
              outcome: 'success',
            });
            item.resolve(parsed.results[idx]);
          }),
        );
      } finally {
        detachAll();
      }
    });
  }

  private async measurePayload(payload: ModelPayload): Promise<number> {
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
    ) {
      throw new Error('producer_input_invalid');
    }

    const { protocolVersion, modelKey, entries, models, preprocessingSha256 } = profile.spec;
    return this.predict(selection, { imagePath }, entries as MachineLearningRequest, {
      path: 'predict-face-bound',
      binding: { protocolVersion, modelKey, entries, models, preprocessingSha256 },
      parse: (value) => {
        const envelope = z
          .strictObject({
            protocolVersion: z.literal(1),
            modelKey: z.literal(profile.modelKey),
            preprocessingSha256: z.literal(profile.spec.preprocessingSha256),
            result: z.unknown(),
          })
          .parse(value);
        return parseBoundFaceResult(envelope.result);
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
      const size = await this.measurePayload({ imagePath });
      if (!size || size > MAX_BOUND_INPUT_BYTES) {
        throw new Error('desktop_input_size_invalid');
      }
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
        response = await this.predictWithTransportDeferral<FacialRecognitionResponse>(
          selection,
          { imagePath },
          request,
          signal,
        );
      } catch (error) {
        const shouldRetryWithoutEyeScores =
          eyeScores === true &&
          !signal?.aborted &&
          error instanceof Error &&
          !(error instanceof MachineLearningTransportError) &&
          !(error instanceof MlWorkerBusyError) &&
          !(error instanceof MachineLearningModelRuntimeUnavailableError) &&
          !(error instanceof MachineLearningBindingRefusedError) &&
          /failed with status (?:400|422|500|503):/.test(error.message);
        if (!shouldRetryWithoutEyeScores) {
          throw error;
        }
        response = await this.predictWithTransportDeferral<FacialRecognitionResponse>(
          selection,
          { imagePath },
          baseRequest,
          signal,
        );
      }
    }

    signal?.throwIfAborted();
    const isValidScore = (value: unknown): value is number | null =>
      value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1);

    const faces = response[ModelTask.FACIAL_RECOGNITION].map((face) => {
      const { eyesOpen, eyeSharpness, ...rest } = face;
      if (
        eyeScores === true &&
        eyesOpen !== undefined &&
        eyeSharpness !== undefined &&
        isValidScore(eyesOpen) &&
        isValidScore(eyeSharpness)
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
    if (!this.desktopPoolSelector) {
      return selection;
    }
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

  selectGuestFacePool(selection: MlSelection, ownerId: string, requireReady = false): Promise<MlSelection> {
    if (selection.workload !== MlWorkload.Face) {
      return Promise.resolve(selection);
    }
    if (!this.desktopPoolSelector) {
      throw new Error('desktop_pool_authority_unavailable');
    }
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
    origin: Pick<DesktopPoolOptions, 'ownerId' | 'sourceAssetId'> = {},
  ): Promise<MlSelection> {
    const allowLiveClipText = !jobId && selection.workload === MlWorkload.Clip;
    const allowPlanDescription = !!origin.sourceAssetId && selection.workload === MlWorkload.Enrichment;
    if (
      (!queueExecution.getStore() && !allowLiveClipText && !allowPlanDescription) ||
      ![MlWorkload.Clip, MlWorkload.Ocr, MlWorkload.Face, MlWorkload.Enrichment].includes(selection.workload)
    ) {
      return selection;
    }
    if (!this.desktopPoolSelector) {
      throw new Error('desktop_pool_authority_unavailable');
    }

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
    const current = await this.loadEffectiveMlConfig(tx);
    if (
      !current.enabled ||
      !current.clip.enabled ||
      current.clip.modelName !== modelName ||
      (selection.kind === MlDestinationKind.Local && !current.urls.includes(selection.endpoint.url))
    ) {
      throw new Error('desktop_pool_config_changed');
    }
  }

  async assertDesktopDescriptionConfig(
    selection: Pick<MlSelection, 'kind' | 'endpoint'>,
    modelName: string,
    tx?: Transaction<DB>,
  ): Promise<void> {
    const current = await this.loadEffectiveMlConfig(tx);
    if (
      !current.enabled ||
      !current.imageDescription.enabled ||
      current.imageDescription.modelName !== modelName ||
      (selection.kind === MlDestinationKind.Local && !current.urls.includes(selection.endpoint.url))
    ) {
      throw new Error('desktop_pool_config_changed');
    }
  }

  async assertDesktopOcrConfig(
    selection: Pick<MlSelection, 'kind' | 'endpoint'>,
    entries: unknown,
    tx?: Transaction<DB>,
    expected?: MachineLearningConfig['ocr'],
  ): Promise<void> {
    const current = await this.loadEffectiveMlConfig(tx);
    const configMatches = expected
      ? canonicalJson(current.ocr) === canonicalJson(expected)
      : canonicalJson(ocrEntries(current.ocr)) === canonicalJson(entries);
    if (
      !current.enabled ||
      !current.ocr.enabled ||
      !configMatches ||
      (selection.kind === MlDestinationKind.Local && !current.urls.includes(selection.endpoint.url))
    ) {
      throw new Error('desktop_pool_config_changed');
    }
  }

  async assertDesktopFaceConfig(
    selection: Pick<MlSelection, 'kind' | 'endpoint'>,
    entries: unknown,
    tx?: Transaction<DB>,
    expected?: MachineLearningConfig['facialRecognition'],
  ): Promise<void> {
    const current = await this.loadEffectiveMlConfig(tx);
    const configMatches = expected
      ? canonicalJson(current.facialRecognition) === canonicalJson(expected)
      : canonicalJson(faceEntries(current.facialRecognition)) === canonicalJson(entries);
    if (
      !current.enabled ||
      !current.facialRecognition.enabled ||
      !configMatches ||
      (selection.kind === MlDestinationKind.Local && !current.urls.includes(selection.endpoint.url))
    ) {
      throw new Error('desktop_pool_config_changed');
    }
  }

  async captureClipRead() {
    if (this.clipIndex) {
      return this.clipIndex.captureRead();
    }
    return {
      assertCurrent: () => Promise.resolve(),
      publish: <T>(write: () => Promise<T>) => write(),
    };
  }

  async clipCacheKey(modelName: string, language?: string): Promise<string> {
    const selected = await this.clipIndex?.selectProfile(modelName, 'text', language);
    return selected ? `${selected.binding.revisionId}:${selected.profile.modelKey}` : 'legacy';
  }

  async assertClipModel(modelName: string): Promise<void> {
    try {
      await this.clipIndex?.selectProfile(modelName, 'image');
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'desktop_clip_profile_unavailable') {
        throw error;
      }
    }
  }

  async admittedClipModelName(): Promise<string | undefined> {
    return this.clipIndex?.modelName();
  }

  async clipIndexStale(modelName: string): Promise<boolean> {
    const admitted = await this.admittedClipModelName();
    return admitted !== undefined && admitted !== modelName;
  }

  async cloudClipStorageKey(modelKey: string): Promise<string | undefined> {
    return this.clipIndex ? this.clipIndex.storageKey(modelKey) : modelKey;
  }

  async getCustomClipDimSize(selection: MlSelection, modelName: string): Promise<number> {
    await this.authorize(selection.endpoint);
    const response = await fetch(new URL('clip/custom-model', selection.endpoint.url), {
      method: 'POST',
      headers: { ...this.buildAuthHeaders(selection.endpoint), 'content-type': 'application/json' },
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
   * The text half of a search model as files a phone can run, prepared by this server's own worker. Undefined when it
   * has none: another model, an older worker, or no worker here.
   */
  async getPhoneModel(modelName: string): Promise<PhoneModelFile[] | undefined> {
    const response = await this.fetchPhoneModel('clip/phone-model', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ modelName }),
      // the first time, the worker writes the files: seconds on a fast machine, longer on a small NAS
      signal: AbortSignal.timeout(300_000),
    });
    return response && PhoneModelSchema.parse(await response.json()).files;
  }

  async readPhoneModelFile(modelName: string, name: PhoneModelFileName): Promise<PhoneModelStream | undefined> {
    const allowedName = Object.values(PhoneModelFileName).find((value) => value === name);
    if (!allowedName || !modelName || modelName === '.' || modelName === '..') {
      return;
    }
    const response = await this.fetchPhoneModel(`clip/phone-model/${encodeURIComponent(modelName)}/${allowedName}`);
    if (!response?.body) {
      return;
    }
    return {
      stream: Readable.fromWeb(response.body as NodeReadableStream),
      size: Number(response.headers.get('content-length')) || undefined,
    };
  }

  private async fetchPhoneModel(path: string, init: RequestInit = {}): Promise<Response | undefined> {
    let worker: Awaited<ReturnType<typeof this.resolveLocalGenerativeWorker>>;
    try {
      worker = await this.resolveLocalGenerativeWorker();
    } catch (error) {
      if (error instanceof GenerativeEditUnavailableError) {
        return;
      }
      throw error;
    }
    const target = new URL(path, worker.base);
    const expectedPrefix = new URL('clip/phone-model', worker.base).pathname;
    if (
      target.origin !== worker.base.origin ||
      (target.pathname !== expectedPrefix && !target.pathname.startsWith(`${expectedPrefix}/`))
    ) {
      return;
    }
    const auth = this.buildAuthHeaders({ url: worker.url, authToken: process.env.FRAMELEAF_ML_AUTH_TOKEN?.trim() });
    let response: Response;
    try {
      response = await fetch(target, {
        ...init,
        headers: { ...auth, ...(init.headers as Record<string, string>) },
        redirect: 'error',
      });
    } catch {
      // restarting after a quiet spell, or still preparing the files
      throw new ServiceUnavailableException('The machine learning worker did not answer. Try again later.');
    }
    if (response.ok) {
      return response;
    }
    await response.body?.cancel();
    if (response.status !== 404) {
      this.logger.warn(`Phone search model request returned ${response.status}`);
      throw new ServiceUnavailableException('The search model for phones is not ready. Try again later.');
    }
  }

  private async predictWithTransportDeferral<T>(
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
    if (selected) {
      return this.encodeAdmittedClip(selection, { imagePath }, selected);
    }
    const request: ClipVisualRequest = { [ModelTask.SEARCH]: { [ModelType.VISUAL]: { modelName } } };
    const response = await this.predictWithTransportDeferral<ClipVisualResponse>(selection, { imagePath }, request);
    if (this.clipIndex && (await this.clipIndex.getActive())) {
      throw new Error('desktop_clip_index_changed');
    }
    return this.attachLocalClipKey(modelName, response[ModelTask.SEARCH]);
  }

  private async attachLocalClipKey(modelName: string, embedding: string): Promise<ClipEmbedding> {
    const modelKey = await this.localClipStorageKey(modelName);
    return modelKey ? { embedding, modelKey } : embedding;
  }

  async localClipStorageKey(modelName: string): Promise<string | undefined> {
    const pinned = localPinnedProfile(MlWorkload.Clip, modelName);
    return pinned ? this.cloudClipStorageKey(pinned.modelKey) : undefined;
  }

  async encodeImages(
    selection: MlSelection,
    imagePaths: readonly string[],
    clipConfig: MachineLearningConfig['clip'],
    signal?: AbortSignal,
    onProgress?: () => Promise<void> | void,
  ): Promise<ClipEmbedding[]> {
    if (imagePaths.length === 0) return [];
    if (imagePaths.length === 1) return [await this.encodeImage(selection, imagePaths[0], clipConfig)];

    const runSequentially = async (paths: readonly string[]) => {
      const results: ClipEmbedding[] = [];
      for (const [idx, path] of paths.entries()) {
        signal?.throwIfAborted();
        if (idx > 0) {
          await onProgress?.();
          signal?.throwIfAborted();
        }
        results.push(await this.encodeImage(selection, path, clipConfig));
      }
      return results;
    };

    if (selection.desktopClip || selection.endpoint.cloud) {
      return runSequentially(imagePaths);
    }

    const selected = await this.clipIndex?.selectProfile(clipConfig.modelName, 'image');
    if (selected || this.isImageBatchUnsupported(selection.endpoint.url)) {
      return runSequentially(imagePaths);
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
      const batchResult = await this.sendClipImageBatch(selection, chunk, clipConfig.modelName, signal);
      if (batchResult === 'unsupported') {
        embeddings.push(...(await runSequentially(imagePaths.slice(offset))));
        return embeddings;
      }
      for (const embedding of batchResult) {
        embeddings.push(await this.attachLocalClipKey(clipConfig.modelName, embedding));
      }
    }

    return embeddings;
  }

  private async sendClipImageBatch(
    selection: MlSelection,
    imagePaths: readonly string[],
    modelName: string,
    signal?: AbortSignal,
  ): Promise<string[] | 'unsupported'> {
    const config: ClipVisualRequest = { [ModelTask.SEARCH]: { [ModelType.VISUAL]: { modelName } } };
    const formData = new FormData();
    formData.append('entries', JSON.stringify(config));

    let bytesSent = 0;
    for (const [idx, imagePath] of imagePaths.entries()) {
      const fileBuffer = await readPlainFile(imagePath);
      bytesSent += fileBuffer.byteLength;
      formData.append('images', new Blob([new Uint8Array(fileBuffer)]), `frame-${idx}.jpg`);
    }

    const started = Date.now();
    const makeUsage = (outcome: MlUsage['outcome'], bytesReceived: number): MlUsage => ({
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
        headers: this.buildAuthHeaders(selection.endpoint),
        body: formData,
        redirect: 'error',
        ...(signal && { signal }),
      }));
      await this.authorize(selection.endpoint);
    } catch (error: Error | unknown) {
      this.probeCache.delete(selection.endpoint.url);
      selection.record(makeUsage('failure', 0));
      const message = `Machine learning batch request '${this.redactRequest(config)}' to ${target} failed: ${error instanceof Error ? error.message : String(error)}`;
      if (isTransportError(error)) {
        deferJobOnTransientFailure('destination-unavailable', TRANSPORT_DEFERRAL_ATTEMPTS);
        throw new MachineLearningTransportError(message, { cause: error });
      }
      throw new Error(message, { cause: error });
    }

    if (!response.ok) {
      if (response.status === 404 || response.status === 405) {
        this.markImageBatchUnsupported(selection.endpoint.url);
        return 'unsupported';
      }
      selection.record(makeUsage('failure', body.length));
      const detail = parseErrorDetail(body);
      if (response.status === 422 && detail === 'model_runtime_unavailable') {
        throw new MachineLearningModelRuntimeUnavailableError(
          `Machine learning request '${this.redactRequest(config)}' to ${target} names a model this worker can't run`,
        );
      }
      if (response.status === 503 && detail === 'ml_worker_busy') {
        this.throwBusyWorker();
      }
      throw new Error(
        `Machine learning batch request '${this.redactRequest(config)}' to ${target} failed with status ${response.status}: ${response.statusText}`,
      );
    }

    let parsed: z.infer<typeof clipBatchResponseSchema>;
    try {
      parsed = clipBatchResponseSchema.parse(JSON.parse(body));
      if (parsed.results.length !== imagePaths.length) {
        throw new Error('batch result length mismatch');
      }
    } catch (error) {
      selection.record(makeUsage('failure', body.length));
      throw new Error(
        `Machine learning batch request '${this.redactRequest(config)}' to ${target} returned an invalid response`,
        { cause: error },
      );
    }

    if (await this.clipIndex?.getActive()) {
      throw new Error('desktop_clip_index_changed');
    }
    selection.record(makeUsage('success', body.length));
    return parsed.results.map((entry) => entry[ModelTask.SEARCH]);
  }

  private async encodeAdmittedClip(
    selection: MlSelection,
    payload: ModelPayload,
    selected: { binding: DesktopClipIndexBinding; profile: DesktopModelProfile; equivalents?: DesktopModelProfile[] },
  ) {
    const assertAndReturn = async <T>(value: T) => {
      await this.clipIndex!.assertCurrent(selected.binding);
      return value;
    };

    if (selection.desktopClip) {
      return assertAndReturn(await this.encodeBoundClip(selection, payload, selected.profile));
    }

    const cacheKey = `${selection.endpoint.url}\u{0}${selected.profile.modelKey}`;
    const rememberedKey = this.servedIdentities.get(cacheKey);
    const candidates = [selected.profile, ...(selected.equivalents ?? [])].toSorted(
      (a, b) => Number(b.modelKey === rememberedKey) - Number(a.modelKey === rememberedKey),
    );

    let firstRefusal: MachineLearningBindingRefusedError | undefined;
    for (const candidate of candidates) {
      try {
        const result = await this.encodeBoundClip(selection, payload, candidate);
        if (this.servedIdentities.size > 256) {
          this.servedIdentities.clear();
        }
        this.servedIdentities.set(cacheKey, candidate.modelKey);
        return assertAndReturn({ ...result, modelKey: selected.profile.modelKey });
      } catch (error) {
        if (!(error instanceof MachineLearningBindingRefusedError)) {
          throw error;
        }
        firstRefusal ??= error;
      }
    }

    this.servedIdentities.delete(cacheKey);
    this.logger.warn(
      `Smart search on ${selection.kind} destination ${selection.destinationId} failed: ${firstRefusal!.message}`,
    );
    throw firstRefusal!;
  }

  async encodeBoundClip(selection: MlSelection, payload: ModelPayload, profile: DesktopModelProfile) {
    const isImagePayload = 'imagePath' in payload;
    if (
      ![MlWorkload.Clip, MlWorkload.PetRecognition].includes(selection.workload) ||
      isImagePayload === 'text' in payload ||
      isImagePayload !== (profile.spec.fixtureKind === 'image') ||
      profile.modelKey !== profile.spec.modelKey
    ) {
      throw new Error('producer_input_invalid');
    }

    const size = await this.measurePayload(payload);
    if (!size || size > MAX_BOUND_INPUT_BYTES) {
      throw new Error('producer_input_invalid');
    }

    const { protocolVersion, modelKey, entries, models, preprocessingSha256 } = profile.spec;
    const parseEnvelope = (value: unknown) => {
      const envelope = z
        .strictObject({
          protocolVersion: z.union([z.literal(1), z.literal(3)]),
          modelKey: z.literal(profile.modelKey),
          preprocessingSha256: z.literal(profile.spec.preprocessingSha256),
          result: z.unknown(),
        })
        .parse(value);
      return parseBoundClipResult(envelope.result, profile);
    };

    if (selection.desktopClip) {
      const started = Date.now();
      let received = 0;
      let outcome: 'success' | 'failure' = 'failure';
      try {
        const result = await selection.desktopClip(payload, profile);
        received = Buffer.byteLength(JSON.stringify(result));
        const parsed = parseEnvelope({ protocolVersion, modelKey, preprocessingSha256, result });
        outcome = 'success';
        return parsed;
      } finally {
        selection.record({ bytesSent: size, bytesReceived: received, durationMs: Date.now() - started, outcome });
      }
    }

    return this.predict(selection, payload, entries as MachineLearningRequest, {
      binding: { protocolVersion, modelKey, entries, models, preprocessingSha256 },
      parse: parseEnvelope,
    });
  }

  async encodeText(selection: MlSelection, text: string, options: TextEncodingOptions) {
    const result = await this.encodeTextWithProvenance(selection, text, options);
    return typeof result === 'string' ? result : result.embedding;
  }

  async encodeTextBatch(
    selection: MlSelection,
    texts: readonly string[],
    options: TextEncodingOptions,
    signal?: AbortSignal,
  ): Promise<string[]> {
    if (texts.length === 0) return [];
    if (texts.length === 1) return [await this.encodeText(selection, texts[0], options)];

    const runSequentially = async (items: readonly string[]) => {
      const results: string[] = [];
      for (const item of items) {
        signal?.throwIfAborted();
        results.push(await this.encodeText(selection, item, options));
      }
      return results;
    };

    if (selection.endpoint.cloud) {
      throw new CloudJobsUnavailableError('search text');
    }
    if (selection.desktopClip) {
      return runSequentially(texts);
    }

    const selected = await this.clipIndex?.selectProfile(options.modelName, 'text', options.language);
    if (selected || (this.textBatchUnsupportedUntil.get(selection.endpoint.url) ?? 0) > Date.now()) {
      return runSequentially(texts);
    }

    const embeddings: string[] = [];
    for (let offset = 0; offset < texts.length; offset += MAX_PREDICT_BATCH_TEXTS) {
      signal?.throwIfAborted();
      const chunk = texts.slice(offset, offset + MAX_PREDICT_BATCH_TEXTS);
      if (chunk.length === 1) {
        embeddings.push(await this.encodeText(selection, chunk[0], options));
        continue;
      }
      const batchResult = await this.sendClipTextBatch(selection, chunk, options, signal);
      if (batchResult === 'unsupported') {
        embeddings.push(...(await runSequentially(texts.slice(offset))));
        return embeddings;
      }
      if (await this.clipIndex?.getActive()) {
        throw new Error('desktop_clip_index_changed');
      }
      embeddings.push(...batchResult);
    }

    return embeddings;
  }

  private async sendClipTextBatch(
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
    const makeUsage = (outcome: MlUsage['outcome'], bytesReceived: number): MlUsage => ({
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
        headers: this.buildAuthHeaders(selection.endpoint),
        body: formData,
        redirect: 'error',
        ...(signal && { signal }),
      }));
      await this.authorize(selection.endpoint);
    } catch (error: Error | unknown) {
      this.probeCache.delete(selection.endpoint.url);
      selection.record(makeUsage('failure', 0));
      const message = `Machine learning text batch request '${this.redactRequest(config)}' to ${target} failed: ${error instanceof Error ? error.message : String(error)}`;
      if (isTransportError(error)) {
        deferJobOnTransientFailure('destination-unavailable', TRANSPORT_DEFERRAL_ATTEMPTS);
        throw new MachineLearningTransportError(message, { cause: error });
      }
      throw new Error(message, { cause: error });
    }

    if (!response.ok) {
      if (response.status === 404 || response.status === 405) {
        this.textBatchUnsupportedUntil.set(selection.endpoint.url, Date.now() + MODEL_RUNTIME_UNAVAILABLE_TTL_MS);
        return 'unsupported';
      }
      selection.record(makeUsage('failure', body.length));
      const detail = parseErrorDetail(body);
      if (response.status === 422 && detail === 'model_runtime_unavailable') {
        throw new MachineLearningModelRuntimeUnavailableError(
          `Machine learning request '${this.redactRequest(config)}' to ${target} names a model this worker can't run`,
        );
      }
      if (response.status === 503 && detail === 'ml_worker_busy') {
        this.throwBusyWorker();
      }
      throw new Error(
        `Machine learning text batch request '${this.redactRequest(config)}' to ${target} failed with status ${response.status}: ${response.statusText}`,
      );
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(body) as Record<string, unknown>;
    } catch (error) {
      selection.record(makeUsage('failure', body.length));
      throw new Error(`Invalid JSON from machine learning text batch request to ${target}`, { cause: error });
    }

    const embeddings = parsed[ModelTask.SEARCH];
    if (
      !Array.isArray(embeddings) ||
      embeddings.length !== texts.length ||
      embeddings.some((entry) => typeof entry !== 'string')
    ) {
      selection.record(makeUsage('failure', body.length));
      throw new Error(`Invalid text batch response from ${target}`);
    }

    selection.record(makeUsage('success', body.length));
    return embeddings;
  }

  async encodeTextWithProvenance(selection: MlSelection, text: string, { language, modelName }: TextEncodingOptions) {
    if (selection.endpoint.cloud) {
      throw new CloudJobsUnavailableError('search text');
    }
    const selected = await this.clipIndex?.selectProfile(modelName, 'text', language);
    if (selected) {
      return this.encodeAdmittedClip(selection, { text }, selected);
    }
    const request = { [ModelTask.SEARCH]: { [ModelType.TEXTUAL]: { modelName, options: { language } } } };
    const response = await this.predict<ClipTextualResponse>(selection, { text }, request);
    if (await this.clipIndex?.getActive()) {
      throw new Error('desktop_clip_index_changed');
    }
    return response[ModelTask.SEARCH];
  }

  /** FL-1052: encode a query or asset text bundle with the optional multilingual text-embedding model. */
  async encodeMultilingualText(
    selection: MlSelection,
    text: string,
    { modelName, mode }: { modelName: string; mode: 'query' | 'document' },
  ): Promise<string> {
    if (selection.endpoint.cloud) {
      throw new CloudJobsUnavailableError('multilingual search text');
    }
    const request = { [ModelTask.TEXT_EMBEDDING]: { [ModelType.TEXTUAL]: { modelName, options: { mode } } } };
    const response = await this.predict<{ [ModelTask.TEXT_EMBEDDING]: string }>(selection, { text }, request);
    return response[ModelTask.TEXT_EMBEDDING];
  }

  async ocr(
    selection: MlSelection,
    imagePath: string,
    { modelName, minDetectionScore, minRecognitionScore, maxResolution }: OcrOptions,
  ) {
    const request = ocrEntries({ modelName, minDetectionScore, minRecognitionScore, maxResolution });
    if (selection.desktopOcr) {
      const started = Date.now();
      const size = await this.measurePayload({ imagePath });
      if (!size || size > MAX_BOUND_INPUT_BYTES) {
        throw new Error('desktop_input_size_invalid');
      }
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
        const parsed = parseBoundOcrResult(result);
        received = Buffer.byteLength(JSON.stringify(result));
        outcome = 'success';
        return parsed.ocr;
      } finally {
        selection.record({ bytesSent: size, bytesReceived: received, durationMs: Date.now() - started, outcome });
      }
    }

    const response = await this.predictWithTransportDeferral<OcrResponse>(selection, { imagePath }, request);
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

  async describeImageRun(
    selection: MlSelection,
    imagePath: string,
    { modelName, acceleration, fallbackModelName, device }: ImageDescriptionOptions,
    nsfw?: NsfwDetectionResult,
    prompt?: string,
    desktopPromptParams?: Record<string, unknown>,
  ): Promise<ImageDescriptionRun> {
    const createRequest = (effectiveModel: string) => ({
      [ModelTask.IMAGE_DESCRIPTION]: {
        [ModelType.VISUAL]: {
          modelName: effectiveModel,
          options: { acceleration, device, nsfw, external_prompt: prompt },
        },
      },
    });

    if (selection.desktopDescription) {
      const profile = desktopDescriptionProfile(modelName);
      const started = Date.now();
      const size = await this.measurePayload({ imagePath });
      if (!size || size > MAX_BOUND_INPUT_BYTES) {
        throw new Error('desktop_input_size_invalid');
      }
      let received = 0;
      let outcome: 'success' | 'failure' = 'failure';
      try {
        const hasCustomParams =
          desktopPromptParams !== undefined &&
          (Boolean(desktopPromptParams.template) ||
            Boolean(desktopPromptParams.extra) ||
            (Array.isArray(desktopPromptParams.names) && desktopPromptParams.names.length > 0) ||
            (desktopPromptParams.length !== undefined && desktopPromptParams.length !== 'medium'));
        const includeRuntimeOptions = profile.spec.protocolVersion === 3 || hasCustomParams || nsfw !== undefined;
        const runtimeOptions = includeRuntimeOptions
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
        const parsed = parseBoundDescriptionResult(result);
        received = Buffer.byteLength(JSON.stringify(result));
        outcome = 'success';
        return { result: structuredClone(parsed[DESCRIPTION_TASK]), model: modelName, device: null };
      } finally {
        selection.record({ bytesSent: size, bytesReceived: received, durationMs: Date.now() - started, outcome });
      }
    }

    if (selection.kind === MlDestinationKind.FrameleafCloud) {
      if (!selection.cloudModelId) {
        throw new CloudJobsUnavailableError(selection.workload);
      }
      const response = await this.predict<ImageDescriptionResponse>(
        selection,
        { imagePath },
        createRequest(selection.cloudModelId),
      );
      return splitDescriptionRun(response[ModelTask.IMAGE_DESCRIPTION], selection.cloudModelId);
    }

    const skipFlorence =
      acceleration === MachineLearningHardwareAcceleration.OpenVino &&
      !!fallbackModelName &&
      isFlorenceModel(fallbackModelName);

    const configured: string[] = [modelName];
    if (fallbackModelName) {
      const stepDown = DESCRIPTION_STEP_DOWN_MODELS[modelName];
      if (stepDown) {
        configured.push(stepDown);
      }
      if (!skipFlorence) {
        configured.push(fallbackModelName);
      }
    }

    const runtimeCacheKey = (model: string) => `${selection.endpoint.url}\n${acceleration}\n${model}`;
    const isRuntimeMissing = (model: string) =>
      (this.unavailableRuntimeUntil.get(runtimeCacheKey(model)) ?? 0) > Date.now();
    // A model the worker said it cannot run is not asked for again for a while, unless it is the last one left.
    const candidates = [...new Set(configured)].filter(
      (model, index, all) => index === all.length - 1 || !isRuntimeMissing(model),
    );
    const skippedPrimary = candidates[0] !== modelName;

    let lastError: unknown;
    let transportFailure: MachineLearningTransportError | undefined;

    for (const [index, candidate] of candidates.entries()) {
      try {
        const response = await this.predict<ImageDescriptionResponse>(
          selection,
          { imagePath },
          createRequest(candidate),
        );
        if (candidate !== modelName && !skippedPrimary) {
          this.logger.warn(
            `Image description model '${modelName}' failed on destination ${selection.destinationId}; succeeded with fallback model '${candidate}'`,
          );
        }
        return splitDescriptionRun(response[ModelTask.IMAGE_DESCRIPTION], candidate);
      } catch (error) {
        if (error instanceof JobDependencyUnavailable || error instanceof ServiceUnavailableException) {
          throw error;
        }
        lastError = error;
        if (error instanceof MachineLearningTransportError) {
          transportFailure = error;
        } else if (!(error instanceof MachineLearningModelRuntimeUnavailableError)) {
          transportFailure = undefined;
        }

        if (error instanceof MachineLearningModelRuntimeUnavailableError) {
          this.unavailableRuntimeUntil.set(runtimeCacheKey(candidate), Date.now() + MODEL_RUNTIME_UNAVAILABLE_TTL_MS);
          const next = candidates[index + 1];
          const fallbackNote = next ? `; using '${next}' there instead` : '';
          this.logger.warn(
            `Image description model '${candidate}' can't run on destination ${selection.destinationId} (its runtime isn't installed there)${fallbackNote}`,
          );
          continue;
        }

        this.logger.warn(
          `Image description request to destination ${selection.destinationId} (model='${candidate}') failed: ${error instanceof Error ? error.message : error}`,
        );
      }
    }

    if (transportFailure) {
      deferJobOnTransientFailure('destination-unavailable', TRANSPORT_DEFERRAL_ATTEMPTS);
      throw transportFailure;
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  canDetectPets(selection: MlSelection): boolean {
    if (selection.desktopTask) {
      return true;
    }
    return !(
      selection.endpoint.cloud ||
      selection.desktopClip ||
      selection.desktopOcr ||
      selection.desktopFace ||
      selection.desktopDescription
    );
  }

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
    const coord = z.number().min(0).max(100_000);
    const boxSchema = z.object({ x1: coord, y1: coord, x2: coord, y2: coord });

    const raw = selection.desktopTask
      ? await selection.desktopTask({
          workload: 'animal-detect',
          modelName: detectorModel,
          input: { imagePath },
          config: request,
        })
      : await this.predictWithTransportDeferral<unknown>(selection, { imagePath }, request);

    const rawObj = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : null;
    if (selection.desktopTask && rawObj && Array.isArray(rawObj.animals) && !rawObj[ModelTask.PET_RECOGNITION]) {
      const detected = z
        .object({
          animals: z
            .array(
              z.object({
                boundingBox: boxSchema,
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
        .parse(rawObj);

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
          embedding = z.object({ embedding: z.string().max(64 * 1024) }).parse(embedRaw).embedding;
        }
        pets.push({
          boundingBox: animal.boundingBox,
          species: animal.species,
          score: animal.score,
          embedding,
        });
      }
      return { pets, imageWidth: detected.imageWidth, imageHeight: detected.imageHeight };
    }

    const parsed = z
      .object({
        [ModelTask.PET_RECOGNITION]: z
          .array(
            z.object({
              boundingBox: boxSchema,
              species: z.string().max(32),
              score: z.number().min(0).max(1),
              embedding: z.string().max(64 * 1024),
            }),
          )
          .max(32),
        imageWidth: z.int().min(1),
        imageHeight: z.int().min(1),
      })
      .parse(raw);

    return {
      pets: parsed[ModelTask.PET_RECOGNITION],
      imageWidth: parsed.imageWidth,
      imageHeight: parsed.imageHeight,
    };
  }

  async detectNsfw(selection: MlSelection, imagePath: string, { modelName, threshold, device }: NsfwDetectionOptions) {
    const request: NsfwDetectionRequest = {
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
      const answer = (raw as Partial<NsfwDetectionResponse> | null)?.[ModelTask.NSFW_DETECTION] ?? raw;
      const { score, labels } = nsfwAnswerSchema.parse(answer);
      return { isNsfw: score >= threshold, score, labels };
    }

    const response = await this.predict<NsfwDetectionResponse>(selection, { imagePath }, request);
    return response[ModelTask.NSFW_DETECTION];
  }

  async getRestorationModels(
    endpoint: MlEndpoint,
    candidate?: { modelId: typeof LOCAL_RIFE_CANDIDATE_ID; fingerprint: string | null; signal: AbortSignal },
  ): Promise<RestorationCapabilityReport> {
    await this.authorize(endpoint);
    if (endpoint.cloud) {
      throw new Error('Frameleaf Cloud models come from its catalogue, not a restoration worker');
    }

    const url = new URL('restoration/models', endpoint.url);
    const timeout = AbortSignal.timeout(this.probeTimeoutMs());
    if (candidate) {
      url.searchParams.set('modelId', candidate.modelId);
      if (candidate.fingerprint) {
        url.searchParams.set('modelFingerprint', candidate.fingerprint);
      }
    }

    const response = await fetch(url, {
      headers: this.buildAuthHeaders(endpoint),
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

  async restore(
    selection: RestorationSelection,
    input: RestorationInferenceInput,
    options: RestorationInferenceOptions,
  ): Promise<RestorationInferenceResult> {
    const admission = restorationAdmissionOf(selection);
    if (!admission) {
      throw new Error('A restoration runs only on a destination admitted by selectRestorationDestination');
    }
    const expectedWorkload = workloadForMode(options.mode);
    if (selection.workload !== expectedWorkload) {
      throw new Error(`A ${options.mode} restoration needs a ${expectedWorkload} selection, not ${selection.workload}`);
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
      ...(options.operation ? { operation: options.operation } : { mode: options.mode }),
      ...(options.allowHandTinted && { allowHandTinted: true }),
      ...(options.modelId && { modelId: options.modelId }),
      ...(options.modelFingerprint && { modelFingerprint: options.modelFingerprint }),
      kind: input.kind,
      scale: options.operation ? 1 : options.upscale,
      maxWidth: Math.max(options.operation ? 16 : 0, Math.min(options.maxWidth, RESTORATION_MAX_OUTPUT_EDGE)),
      maxHeight: Math.max(options.operation ? 16 : 0, Math.min(options.maxHeight, RESTORATION_MAX_OUTPUT_EDGE)),
      keepGrain: options.keepGrain,
      seed: 0,
      source: {
        width: input.width,
        height: input.height,
        durationMs: input.kind === 'video' ? Math.max(1, Math.round(input.durationSeconds * 1000)) : null,
      },
      ...(options.interpolationFactor && {
        interpolationFactor: options.interpolationFactor,
        trailingContextFrame: options.trailingContextFrame ?? false,
      }),
    });

    if (selection.desktopTask) {
      return this.restoreOnDesktop(selection, selection.desktopTask, input, options, payload);
    }

    const outputHandle = await open(outputPath, 'wx');
    const target = `${selection.kind} destination ${selection.destinationId}`;
    const serializedRequest = JSON.stringify(payload);
    const signal = AbortSignal.any([options.signal, AbortSignal.timeout(RESTORATION_REQUEST_TIMEOUT_MS)]);
    const started = Date.now();
    let attempted = false;
    let keepOutput = false;
    let bytesSent = 0;
    let bytesReceived = 0;
    let response: Response | undefined;

    try {
      const mediaBlob = await openAsBlob(sourcePath);
      bytesSent = mediaBlob.size + Buffer.byteLength(serializedRequest);
      const form = new FormData();
      form.append('request', serializedRequest);
      form.append('media', mediaBlob as unknown as Blob, basename(sourcePath));

      attempted = true;
      try {
        await this.authorize(selection.endpoint);
        response = await fetch(new URL('restoration/restore', selection.endpoint.url), {
          method: 'POST',
          headers: this.buildAuthHeaders(selection.endpoint),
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
        const parsedRefusal = RestorationWorkerErrorSchema.safeParse(safeJsonParse(text));
        if (parsedRefusal.success) {
          throw new RestorationWorkerError(
            parsedRefusal.data.code,
            response.status,
            `Restoration ${payload.requestId} on ${target} was refused (${parsedRefusal.data.code}): ${parsedRefusal.data.message}`,
            parsedRefusal.data.modelId ?? null,
          );
        }
        throw new RestorationWorkerError(
          'protocol-error',
          response.status,
          `Restoration ${payload.requestId} on ${target} failed with status ${response.status}`,
        );
      }

      const result = this.parseRestorationHeader(response, payload, target);
      if (!response.body) {
        throw new RestorationWorkerError('protocol-error', response.status, `Restoration ${target} sent no file`);
      }

      const digest = createHash('sha256');
      await pipeline(
        Readable.fromWeb(response.body as unknown as NodeReadableStream<Uint8Array>),
        async function* (chunks: AsyncIterable<Uint8Array>) {
          for await (const chunk of chunks) {
            digest.update(chunk);
            bytesReceived += chunk.length;
            yield chunk;
          }
        },
        outputHandle.createWriteStream(),
      );

      const sha256 = digest.digest('hex');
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
      keepOutput = true;
      selection.record({ bytesSent, bytesReceived, durationMs: Date.now() - started, outcome: 'success' });

      const fingerprintSuffix =
        result.model.id === LOCAL_RIFE_CANDIDATE_ID ? result.model.fingerprint : result.model.fingerprint.slice(0, 12);

      return {
        outputPath,
        width: result.output.width,
        height: result.output.height,
        modelName: result.model.id,
        modelVersion: `${result.model.revision.slice(0, 12)}+${fingerprintSuffix}`,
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
      await outputHandle.close().catch((error: unknown) => {
        this.logger.warn(`Could not close restoration output ${outputPath}: ${error}`);
      });
      if (!keepOutput) {
        await rm(outputPath, { force: true });
      }
    }
  }

  private async restoreOnDesktop(
    selection: RestorationSelection,
    desktopTask: DesktopTaskRunner,
    input: RestorationInferenceInput,
    options: RestorationInferenceOptions,
    {
      scale,
      maxWidth,
      maxHeight,
      allowHandTinted,
      interpolationFactor,
      trailingContextFrame,
    }: RestorationWorkerRequest,
  ): Promise<RestorationInferenceResult> {
    const sourceType = input.kind === 'image' ? AssetRestorationSourceType.Image : AssetRestorationSourceType.Video;
    const model = desktopRestorationModel({ mode: options.mode, operation: options.operation, sourceType });
    if (!model) {
      throw new RestorationWorkerError('unreachable', null, 'Frameleaf Desktop cannot run this restoration');
    }
    const started = Date.now();
    const { size: bytesSent } = await stat(input.path);
    let bytesReceived = 0;
    let outcome: MlUsage['outcome'] = 'failure';
    try {
      const answer = desktopPhotoSchema.parse(
        await desktopTask({
          workload: model.workloadKey,
          modelName: model.modelName,
          input: {
            filePath: input.path,
            mimeType:
              input.kind === 'video'
                ? 'video/mp4'
                : extname(input.path).toLowerCase() === '.png'
                  ? 'image/png'
                  : 'image/jpeg',
          },
          config: {
            options: { scale, maxWidth, maxHeight, allowHandTinted, interpolationFactor, trailingContextFrame },
          },
          priority: 10,
          timeoutMs: 600_000,
          signal: options.signal,
        }),
      );
      const photo = Buffer.from(answer.base64, 'base64');
      bytesReceived = photo.length;
      options.signal.throwIfAborted();
      await writeFile(options.outputPath, photo, { flag: 'wx' });
      outcome = 'success';
      return {
        outputPath: options.outputPath,
        width: answer.width,
        height: answer.height,
        modelName: model.modelName,
        modelVersion: desktopRestorationVersion(selection),
      };
    } finally {
      selection.record({ bytesSent, bytesReceived, durationMs: Date.now() - started, outcome });
    }
  }

  private parseRestorationHeader(
    response: Response,
    payload: RestorationWorkerRequest,
    target: string,
  ): RestorationWorkerResult {
    const rawHeader = response.headers.get(RESTORATION_RESULT_HEADER);
    if (!rawHeader) {
      throw new RestorationWorkerError(
        'protocol-error',
        response.status,
        `Restoration ${payload.requestId} on ${target} answered without a result`,
      );
    }

    const parsed = RestorationWorkerResultSchema.safeParse(
      safeJsonParse(Buffer.from(rawHeader, 'base64url').toString('utf8')),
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
    const matchesRequest =
      result.requestId === payload.requestId &&
      (result.mode ?? undefined) === payload.mode &&
      (result.model.mode ?? undefined) === payload.mode &&
      (result.operation ?? undefined) === payload.operation &&
      (result.model.operation ?? undefined) === payload.operation &&
      (pinnedFingerprint === null || result.model.fingerprint === pinnedFingerprint) &&
      (namedModel === null || result.model.id === namedModel);

    if (!matchesRequest) {
      throw new RestorationWorkerError(
        'protocol-error',
        response.status,
        `Restoration ${payload.requestId} on ${target} answered for a different request or model`,
        result.model.id,
      );
    }
    return result;
  }

  async getHardware(endpoint: MlEndpoint): Promise<MachineLearningHardwareResponse> {
    await this.authorize(endpoint);
    if (endpoint.cloud) {
      return defaultMachineLearningHardware;
    }

    try {
      const response = await fetch(new URL('hardware', endpoint.url), {
        headers: this.buildAuthHeaders(endpoint),
        signal: AbortSignal.timeout(Math.min(5000, Math.max(250, this.probeTimeoutMs()))),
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

  async getContainerHardware(endpoint: MlEndpoint): Promise<MlContainerReport | null> {
    await this.authorize(endpoint);
    if (endpoint.cloud) {
      return null;
    }

    try {
      const response = await fetch(new URL('hardware', endpoint.url), {
        headers: this.buildAuthHeaders(endpoint),
        signal: AbortSignal.timeout(Math.min(10_000, Math.max(250, this.probeTimeoutMs()))),
        redirect: 'error',
      });
      if (!response.ok) {
        await response.body?.cancel();
        return null;
      }
      const report = parseMlContainerReport(await this.readDiagnosticJson(response));
      await this.authorize(endpoint);
      return report;
    } catch (error: unknown) {
      this.logger.warn(
        `Machine learning hardware request to "${endpoint.url}" failed: ${error instanceof Error ? error.message : error}`,
      );
      return null;
    }
  }

  private async buildPredictFormData(payload: ModelPayload, config: MachineLearningRequest): Promise<FormData> {
    const formData = new FormData();
    formData.append('entries', JSON.stringify(config));

    if ('imagePath' in payload) {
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
