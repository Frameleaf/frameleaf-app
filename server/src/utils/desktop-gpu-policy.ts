import { z } from 'zod';
import { MlWorkload } from 'src/enum.js';

/**
 * Plain `system_metadata` keys (stored via `SystemMetadataRepository.setEntry` / `mergeEntry`)
 * so desktop GPU expansion state lives cleanly without DDL or enum mutations.
 */
export const DESKTOP_TELEMETRY_METADATA_KEY = 'frameleaf-desktop-telemetry';
export const DESKTOP_CATEGORIES_METADATA_KEY = 'frameleaf-desktop-categories';
export const DESKTOP_AFFINITY_METADATA_KEY = 'frameleaf-desktop-affinity';
export const DESKTOP_RENDER_LINK_METADATA_KEY = 'frameleaf-desktop-render-link';
export const DESKTOP_DRAFT_UPGRADE_METADATA_KEY = 'frameleaf-desktop-draft-upgrades';
export const DESKTOP_ARTIFACT_METADATA_KEY = 'frameleaf-desktop-artifacts';

/**
 * Canonical protocol v3 workload keys (shared across Server M1, ML M2, Desktop M3, Web M4).
 * Phase 1-4 total: 24 canonical keys.
 */
export const DESKTOP_V3_WORKLOAD_KEYS = [
  'clip',
  'ocr',
  'face',
  'description',
  'face-eye-score',
  'animal-detect',
  'animal-embed',
  'nsfw-detection',
  'inpaint',
  'scan-split',
  'video-moment-captions',
  'subject-matte',
  'voice-cleanup',
  'music-gen',
  'speech-transcribe',
  'speech-translate',
  'assistant-plan',
  'restoration-faithful',
  'restoration-creative',
  'photo-repair',
  'colourise',
  'interpolation',
  'generative-edit',
  'semantic-mask',
  'object-removal',
] as const;

export type DesktopV3WorkloadKey = (typeof DESKTOP_V3_WORKLOAD_KEYS)[number];

export const DesktopV3WorkloadKeySchema = z.enum(DESKTOP_V3_WORKLOAD_KEYS).meta({ id: 'DesktopV3WorkloadKey' });

export const DESKTOP_CATEGORY_KEYS = ['ai', 'descriptions', 'speech', 'studio', 'restoration'] as const;
export type DesktopCategoryKey = (typeof DESKTOP_CATEGORY_KEYS)[number];

export const DESKTOP_AFFINITY_MODES = [
  'prefer-desktop-with-server-fallback',
  'desktop-gpu-only-wait',
  'server-only',
  'cloud',
  'ask-each-time',
] as const;
export type DesktopAffinityMode = (typeof DESKTOP_AFFINITY_MODES)[number];

export const DESKTOP_DESCRIPTIONS_ASLEEP_MODES = ['wait', 'upgrade'] as const;
export type DesktopDescriptionsAsleepMode = (typeof DESKTOP_DESCRIPTIONS_ASLEEP_MODES)[number];

export const DesktopGpuVendorSchema = z
  .enum(['apple', 'nvidia', 'amd', 'intel', 'other'])
  .meta({ id: 'DesktopGpuVendor' });
export type DesktopGpuVendor = z.infer<typeof DesktopGpuVendorSchema>;

export const DesktopGpuBackendSchema = z
  .enum(['metal', 'cuda', 'vulkan', 'rocm', 'openvino', 'directml', 'cpu'])
  .meta({ id: 'DesktopGpuBackend' });
export type DesktopGpuBackend = z.infer<typeof DesktopGpuBackendSchema>;

export const DesktopHardwareEncoderSchema = z
  .enum([
    'h264_videotoolbox',
    'hevc_videotoolbox',
    'h264_nvenc',
    'hevc_nvenc',
    'av1_nvenc',
    'h264_qsv',
    'hevc_qsv',
    'av1_qsv',
    'h264_vaapi',
    'hevc_vaapi',
    'av1_vaapi',
    'h264_amf',
    'hevc_amf',
    'av1_amf',
  ])
  .meta({ id: 'DesktopHardwareEncoder' });
export type DesktopHardwareEncoder = z.infer<typeof DesktopHardwareEncoderSchema>;

export const DesktopGpuInfoSchema = z.object({
  vendor: DesktopGpuVendorSchema,
  name: z.string().min(1).max(200),
  vramBytes: z.number().int().min(0).nullable(),
  integrated: z.boolean(),
  driverVersion: z.string().max(120).nullable(),
  backend: DesktopGpuBackendSchema,
  computeCapability: z.string().max(64).nullable().optional(),
});
export type DesktopGpuInfo = z.infer<typeof DesktopGpuInfoSchema>;

export const DesktopProGpuPackBackendSchema = z.enum(['cuda', 'mps']).meta({ id: 'DesktopProGpuPackBackend' });

export const DesktopProGpuPackStatusSchema = z.object({
  available: z.boolean(),
  installed: z.boolean(),
  backend: DesktopProGpuPackBackendSchema.nullable(),
  version: z.string().max(128).nullable(),
  error: z.string().max(512).nullable(),
});
export type DesktopProGpuPackStatus = z.infer<typeof DesktopProGpuPackStatusSchema>;

export const DesktopSleepStateSchema = z
  .enum(['awake', 'paused', 'sleeping', 'offline'])
  .meta({ id: 'DesktopSleepState' });
export type DesktopSleepState = z.infer<typeof DesktopSleepStateSchema>;

export const DesktopHardwareProfilePlatformSchema = z
  .enum(['macos', 'windows', 'linux'])
  .meta({ id: 'DesktopHardwareProfilePlatform' });

export const DesktopHardwareProfileArchitectureSchema = z
  .enum(['aarch64', 'x86_64'])
  .meta({ id: 'DesktopHardwareProfileArchitecture' });

export const DESKTOP_WORKLOAD_RATE_MAX_PER_HOUR = 1_000_000;
export const DESKTOP_WORKLOAD_RATE_MAX_KEYS = 64;

export const DesktopWorkloadRatesSchema = z
  .record(
    z.string().min(1).max(256),
    z.number().meta({ format: 'double' }).finite().positive().max(DESKTOP_WORKLOAD_RATE_MAX_PER_HOUR),
  )
  .refine((value) => Object.keys(value).length <= DESKTOP_WORKLOAD_RATE_MAX_KEYS, 'Too many workload rate entries');
export type DesktopWorkloadRates = z.infer<typeof DesktopWorkloadRatesSchema>;

/**
 * Desktop hardware profile reported on enroll, device/worker sessions, `/worker/models`, and `/worker/ready`.
 * Matches `SPEC.md` §2.1 & `frameleaf-desktop` `hardware_profile.rs` verbatim.
 */
export const DesktopHardwareProfileSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  platform: DesktopHardwareProfilePlatformSchema,
  architecture: DesktopHardwareProfileArchitectureSchema,
  cpuModel: z.string().max(256).nullable().optional(),
  cpuCores: z.number().int().min(1).max(512),
  systemMemoryBytes: z.number().int().min(0),
  unifiedMemoryBytes: z.number().int().min(0).nullable(),
  gpus: z.array(DesktopGpuInfoSchema).max(16).default([]),
  installedEngines: z.array(z.string().min(1).max(128)).max(32).default([]),
  proGpuPack: DesktopProGpuPackStatusSchema,
  hardwareEncoders: z.array(DesktopHardwareEncoderSchema).max(24).default([]),
  runtimeEpoch: z.number().int().min(0).nullable().optional(),
  catalogueEpoch: z.number().int().min(0).nullable().optional(),
  sleepState: DesktopSleepStateSchema.optional(),
  workloadRates: DesktopWorkloadRatesSchema.optional(),
  reportedAt: z.string().max(64),
});
export type DesktopHardwareProfile = z.infer<typeof DesktopHardwareProfileSchema>;

const sanitizeWorkloadRates = (raw: unknown): Record<string, number> => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const cleaned: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (Object.keys(cleaned).length >= DESKTOP_WORKLOAD_RATE_MAX_KEYS) break;
    if (!key || key.length > 256) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) continue;
    cleaned[key] = Math.max(1, Math.min(DESKTOP_WORKLOAD_RATE_MAX_PER_HOUR, Math.round(value)));
  }
  return cleaned;
};

/**
 * Merges desktop throughput rate maps (`perHour`, items/hour) in ascending priority order:
 * later sources override earlier ones per key, invalid values are dropped, and size stays bounded.
 */
export function mergeDesktopWorkloadRates(...sources: ReadonlyArray<unknown>): Record<string, number> {
  const merged: Record<string, number> = {};
  for (const source of sources) {
    for (const [key, rate] of Object.entries(sanitizeWorkloadRates(source))) {
      if (!(key in merged) && Object.keys(merged).length >= DESKTOP_WORKLOAD_RATE_MAX_KEYS) continue;
      merged[key] = rate;
    }
  }
  return merged;
}

/**
 * Converts a single item's execution time (milliseconds) to items/hour, bounded to positive finite values.
 */
export function desktopDurationMsToPerHour(ms: number): number | null {
  if (!Number.isFinite(ms) || ms <= 0 || ms > 600_000) return null;
  const effectiveMs = Math.max(1, ms);
  return Math.max(1, Math.min(DESKTOP_WORKLOAD_RATE_MAX_PER_HOUR, Math.round(3_600_000 / effectiveMs)));
}

/**
 * Extracts a measured items/hour throughput from a validated desktop qualification report.
 */
export function extractQualificationPerHour(report: Record<string, unknown>): number | null {
  if (typeof report.warmMilliseconds === 'number') {
    const rate = desktopDurationMsToPerHour(report.warmMilliseconds);
    if (rate !== null) return rate;
  }
  const qwen = report.qwenExecution as { coldMilliseconds?: unknown } | undefined;
  if (qwen && Array.isArray(qwen.coldMilliseconds)) {
    const valid = qwen.coldMilliseconds.filter(
      (value): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0,
    );
    const sample = valid[1] ?? valid[0];
    if (sample !== undefined) return desktopDurationMsToPerHour(sample);
  }
  return null;
}

/**
 * Looks up a desktop's measured `perHour` rate for a qualified workload entry:
 * prefers exact `entry` (full modelKey or workload), then bare `workload`, then median of `${workload}:*` keys.
 */
export function resolveDesktopWorkloadRate(
  rates: Record<string, number> | null | undefined,
  entry: string,
  workload: string,
): number | null {
  if (!rates) return null;
  const direct = rates[entry];
  if (typeof direct === 'number' && Number.isFinite(direct) && direct > 0) return Math.round(direct);
  const byWorkload = rates[workload];
  if (typeof byWorkload === 'number' && Number.isFinite(byWorkload) && byWorkload > 0) return Math.round(byWorkload);
  const prefix = `${workload}:`;
  const matching = Object.entries(rates)
    .filter(
      ([key, value]) => key.startsWith(prefix) && typeof value === 'number' && Number.isFinite(value) && value > 0,
    )
    .map(([, value]) => value)
    .toSorted((a, b) => a - b);
  if (matching.length === 0) return null;
  const middle = Math.floor(matching.length / 2);
  const medianRate = matching.length % 2 ? matching[middle] : (matching[middle - 1] + matching[middle]) / 2;
  return Math.round(medianRate);
}

export const DesktopCategorySwitchesSchema = z.object({
  ai: z.boolean().default(true),
  descriptions: z.boolean().default(true),
  speech: z.boolean().default(true),
  studio: z.boolean().default(true),
  restoration: z.boolean().default(true),
});
export type DesktopCategorySwitches = z.infer<typeof DesktopCategorySwitchesSchema>;

export const DEFAULT_DESKTOP_CATEGORY_SWITCHES: DesktopCategorySwitches = {
  ai: true,
  descriptions: true,
  speech: true,
  studio: true,
  restoration: true,
};

export const DesktopDescriptionsAsleepModeSchema = z
  .enum(DESKTOP_DESCRIPTIONS_ASLEEP_MODES)
  .meta({ id: 'DesktopDescriptionsAsleepMode' });

export const DesktopAffinityModeSchema = z.enum(DESKTOP_AFFINITY_MODES).meta({ id: 'DesktopAffinityMode' });

export const DesktopAffinityConfigSchema = z.object({
  descriptionsAsleepMode: DesktopDescriptionsAsleepModeSchema.default('wait'),
  liveClipTextFallbackMs: z.number().int().min(250).max(15_000).default(2000),
  workloads: z.partialRecord(DesktopV3WorkloadKeySchema, DesktopAffinityModeSchema).default({}),
});
export type DesktopAffinityConfig = z.infer<typeof DesktopAffinityConfigSchema>;

export const DEFAULT_DESKTOP_AFFINITY_CONFIG: DesktopAffinityConfig = {
  descriptionsAsleepMode: 'wait',
  liveClipTextFallbackMs: 2000,
  workloads: {},
};

const WORKLOAD_TO_CATEGORY: Record<DesktopV3WorkloadKey, DesktopCategoryKey> = {
  clip: 'ai',
  ocr: 'ai',
  face: 'ai',
  'face-eye-score': 'ai',
  'animal-detect': 'ai',
  'animal-embed': 'ai',
  'nsfw-detection': 'ai',
  'assistant-plan': 'ai',
  description: 'descriptions',
  'video-moment-captions': 'descriptions',
  'speech-transcribe': 'speech',
  'speech-translate': 'speech',
  'voice-cleanup': 'speech',
  'music-gen': 'studio',
  inpaint: 'studio',
  'scan-split': 'studio',
  'subject-matte': 'studio',
  'restoration-faithful': 'restoration',
  'restoration-creative': 'restoration',
  'photo-repair': 'restoration',
  colourise: 'restoration',
  interpolation: 'restoration',
  'generative-edit': 'restoration',
  'semantic-mask': 'restoration',
  'object-removal': 'studio',
};

export const PRO_GPU_WORKLOAD_KEYS = new Set<DesktopV3WorkloadKey>([
  'restoration-creative',
  'photo-repair',
  'colourise',
  'interpolation',
  'generative-edit',
  'semantic-mask',
  'object-removal',
]);

export const DesktopV3ModelAvailabilityReasonSchema = z
  .enum(['not-routed-to-desktop', 'insufficient-memory', 'pro-gpu-required', 'model-unsupported'])
  .meta({ id: 'DesktopV3ModelAvailabilityReason' });
export type DesktopV3ModelAvailabilityReason = z.infer<typeof DesktopV3ModelAvailabilityReasonSchema>;

/**
 * Maps every canonical v3 desktop workload key to the server `MlWorkload` routing group
 * controlled by Settings -> Where work runs (`ml_processing_order` / `ml_workload_route`).
 */
export const WORKLOAD_TO_ML_ROUTE: Record<DesktopV3WorkloadKey, MlWorkload> = {
  clip: MlWorkload.Clip,
  ocr: MlWorkload.Ocr,
  face: MlWorkload.Face,
  'face-eye-score': MlWorkload.Face,
  description: MlWorkload.Enrichment,
  'nsfw-detection': MlWorkload.Enrichment,
  'video-moment-captions': MlWorkload.Enrichment,
  'animal-detect': MlWorkload.PetRecognition,
  'animal-embed': MlWorkload.PetRecognition,
  'speech-transcribe': MlWorkload.StudioAi,
  'speech-translate': MlWorkload.StudioAi,
  'voice-cleanup': MlWorkload.StudioAi,
  'music-gen': MlWorkload.StudioAi,
  inpaint: MlWorkload.StudioAi,
  'object-removal': MlWorkload.StudioAi,
  'scan-split': MlWorkload.StudioAi,
  'subject-matte': MlWorkload.StudioAi,
  'assistant-plan': MlWorkload.StudioAi,
  'restoration-faithful': MlWorkload.RestorationFaithful,
  'photo-repair': MlWorkload.RestorationFaithful,
  colourise: MlWorkload.RestorationFaithful,
  'semantic-mask': MlWorkload.RestorationFaithful,
  'restoration-creative': MlWorkload.RestorationCreative,
  'generative-edit': MlWorkload.RestorationCreative,
  interpolation: MlWorkload.Interpolation,
};

export function getMlWorkloadForDesktopKey(workload: DesktopV3WorkloadKey): MlWorkload {
  return WORKLOAD_TO_ML_ROUTE[workload];
}

export type DesktopMemoryBudget = {
  /** Static usable memory budget for model execution based on the computer's hardware spec. */
  usableBytes: number;
  /** Total reported memory for the active execution path (unified RAM, discrete VRAM, or system RAM). */
  totalBytes: number;
};

/** Mirrors `discrete_gpu_vram_for_provider` in Desktop's `hardware_profile.rs`. */
const PROVIDER_BACKEND: Record<string, DesktopGpuInfo['backend']> = {
  CoreMLExecutionProvider: 'metal',
  MetalExecutionProvider: 'metal',
  ProGpuMps: 'metal',
  CUDAExecutionProvider: 'cuda',
  ProGpuCuda: 'cuda',
  nv_tensorrt_rtx: 'cuda',
  MIGraphXExecutionProvider: 'rocm',
  OpenVINOExecutionProvider: 'openvino',
  DmlExecutionProvider: 'directml',
  VulkanExecutionProvider: 'vulkan',
};

const largestVram = (gpus: DesktopGpuInfo[]): number | null => {
  let largest: number | null = null;
  for (const gpu of gpus) {
    if (typeof gpu.vramBytes === 'number' && gpu.vramBytes > 0 && (largest === null || gpu.vramBytes > largest)) {
      largest = gpu.vramBytes;
    }
  }
  return largest;
};

/**
 * Computes a desktop computer's static usable memory budget for AI models from its reported
 * hardware spec (unified memory, discrete GPU VRAM, or system RAM).
 *
 * - Unified memory (e.g. Apple Silicon): 75% of unified memory, capped by Metal's
 *   `recommendedMaxWorkingSetSize` when reported (e.g. ~24 GiB usable on a 32 GiB Mac).
 * - Discrete GPU: GPU VRAM, capped by 80% of system memory when system memory is reported.
 * - CPU / integrated without unified memory: 75% of system memory.
 */
export function computeDesktopMemoryBudget(
  hardwareProfile: DesktopHardwareProfile | null | undefined,
  provider?: string,
): DesktopMemoryBudget | null {
  if (!hardwareProfile) {
    return null;
  }

  const gpus = hardwareProfile.gpus ?? [];
  const systemBytes = Math.max(0, hardwareProfile.systemMemoryBytes);
  const unifiedBytes =
    typeof hardwareProfile.unifiedMemoryBytes === 'number' && hardwareProfile.unifiedMemoryBytes > 0
      ? hardwareProfile.unifiedMemoryBytes
      : 0;
  const discreteGpus = gpus.filter((gpu) => !gpu.integrated && typeof gpu.vramBytes === 'number' && gpu.vramBytes > 0);
  const preferredBackend = provider ? PROVIDER_BACKEND[provider] : undefined;

  if (
    preferredBackend === 'metal' ||
    (unifiedBytes > 0 && discreteGpus.length === 0 && provider !== 'CPUExecutionProvider')
  ) {
    const physicalBytes = Math.max(systemBytes, unifiedBytes);
    if (physicalBytes <= 0) {
      return null;
    }
    const seventyFivePct = Math.floor(physicalBytes * 0.75);
    const workingSetCap = systemBytes > 0 && unifiedBytes > 0 && unifiedBytes < physicalBytes ? unifiedBytes : null;
    const metalVram = largestVram(gpus.filter((gpu) => gpu.backend === 'metal'));
    const caps = [seventyFivePct, workingSetCap, metalVram].filter(
      (value): value is number => value !== null && value > 0,
    );
    const usableBytes = Math.min(...caps);
    return { usableBytes, totalBytes: physicalBytes };
  }

  if (provider !== 'CPUExecutionProvider' && discreteGpus.length > 0) {
    // Several cards on the provider's backend: the runtime can use the biggest one.
    const matchingDiscreteVram = preferredBackend
      ? largestVram(discreteGpus.filter((gpu) => gpu.backend === preferredBackend))
      : null;
    const matchingIntegrated =
      matchingDiscreteVram === null && preferredBackend
        ? gpus.some((gpu) => gpu.integrated && gpu.backend === preferredBackend)
        : false;
    if (!matchingIntegrated) {
      const vramBytes = matchingDiscreteVram ?? largestVram(discreteGpus) ?? 0;
      if (vramBytes > 0) {
        const systemCap = systemBytes > 0 ? Math.floor(systemBytes * 0.8) : vramBytes;
        return { usableBytes: Math.min(vramBytes, systemCap), totalBytes: vramBytes };
      }
    }
  }

  if (systemBytes > 0) {
    return { usableBytes: Math.floor(systemBytes * 0.75), totalBytes: systemBytes };
  }

  return null;
}

export type DesktopProviderMemoryBudget = DesktopMemoryBudget & { provider: string };

/**
 * The budget for each execution provider this computer can use: the processor always, plus every provider
 * whose backend one of its GPUs reports. Each is `computeDesktopMemoryBudget` for that provider, so it is
 * the figure `/worker/models` and `/worker/ready` hold a model against.
 */
export function computeDesktopMemoryBudgetsByProvider(
  hardwareProfile: DesktopHardwareProfile | null | undefined,
): DesktopProviderMemoryBudget[] {
  if (!hardwareProfile) {
    return [];
  }
  const backends = new Set((hardwareProfile.gpus ?? []).map((gpu) => gpu.backend));
  const providers = [
    'CPUExecutionProvider',
    ...Object.entries(PROVIDER_BACKEND)
      .filter(([, backend]) => backends.has(backend))
      .map(([provider]) => provider),
  ];
  return providers.flatMap((provider) => {
    const budget = computeDesktopMemoryBudget(hardwareProfile, provider);
    return budget ? [{ provider, ...budget }] : [];
  });
}

export const HIGH_PRIORITY_DESKTOP_LANE = 10;
export const DEFAULT_DESKTOP_LANE = 0;

export function getCategoryForDesktopWorkload(workload: string): DesktopCategoryKey {
  if (workload in WORKLOAD_TO_CATEGORY) {
    return WORKLOAD_TO_CATEGORY[workload as DesktopV3WorkloadKey];
  }
  return 'ai';
}

export function isDesktopWorkloadCategoryEnabled(
  switches: DesktopCategorySwitches | undefined,
  workload: string,
): boolean {
  if (!switches) {
    return true;
  }
  const category = getCategoryForDesktopWorkload(workload);
  return switches[category];
}

export function normalizeDesktopWorkloadKey(workload: string): DesktopV3WorkloadKey | null {
  switch (workload) {
    case 'smart-search':
    case 'smart-search-text': {
      return 'clip';
    }
    case 'facial-recognition': {
      return 'face';
    }
    case 'image-description':
    case 'describe': {
      return 'description';
    }
    case 'pet-recognition': {
      return 'animal-embed';
    }
    case 'speech-recognition':
    case 'studio-transcription': {
      return 'speech-transcribe';
    }
    case 'studio-caption-translation': {
      return 'speech-translate';
    }
    case 'studio-voice-cleanup': {
      return 'voice-cleanup';
    }
    case 'studio-cutout': {
      return 'subject-matte';
    }
    default: {
      return (DESKTOP_V3_WORKLOAD_KEYS as readonly string[]).includes(workload)
        ? (workload as DesktopV3WorkloadKey)
        : null;
    }
  }
}

/**
 * Runtime-only fields stripped from `task.config` before computing `configSha256`
 * or matching against qualified model inventory keys (`SPEC.md` §2.2.C / §2.2.E).
 */
export const DESKTOP_V3_ENVELOPE_KEYS = ['priority', 'runtimeOptions', 'inputGrant'] as const;

export function stripDesktopV3ConfigEnvelope<T extends Record<string, unknown>>(
  config: T,
): Omit<T, (typeof DESKTOP_V3_ENVELOPE_KEYS)[number]> {
  const clone: Record<string, unknown> = { ...config };
  for (const key of DESKTOP_V3_ENVELOPE_KEYS) {
    delete clone[key];
  }
  return clone as Omit<T, (typeof DESKTOP_V3_ENVELOPE_KEYS)[number]>;
}

const TEMPLATE_PLACEHOLDER_RE = /\{([a-zA-Z0-9_]+)\}/g;
const ALLOWED_TEMPLATE_PLACEHOLDERS = new Set(['schema', 'names', 'vocabulary', 'style_hint']);
const DISALLOWED_SPECIAL_TOKEN_RE = /<\|[^|>]{1,64}\|>|<<\/?SYS>>|\[\/?INST\]/i;
const DISALLOWED_ROLE_PREFIX_RE = /(?:^|[\s\r\n])(?:system|assistant|user)\s*:/i;
const DISALLOWED_INJECTION_PHRASE_RE = /ignore\s+(?:all\s+)?previous/i;

const hasDisallowedPromptControl = (value: string, { allowNewlines = false } = {}): boolean => {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.codePointAt(index) ?? 0;
    if (allowNewlines && code === 0x0a) {
      continue;
    }
    if (
      code <= 0x08 ||
      code === 0x0a ||
      code === 0x0b ||
      code === 0x0c ||
      code === 0x0d ||
      (code >= 0x0e && code <= 0x1f) ||
      code === 0x7f
    ) {
      return true;
    }
  }
  return false;
};

const hasPromptInjectionMarkers = (value: string, { allowNewlines = false } = {}): boolean =>
  hasDisallowedPromptControl(value, { allowNewlines }) ||
  DISALLOWED_SPECIAL_TOKEN_RE.test(value) ||
  DISALLOWED_ROLE_PREFIX_RE.test(value) ||
  DISALLOWED_INJECTION_PHRASE_RE.test(value);

export function sanitizePromptText(value: string, maxLength: number): string {
  let clean = '';
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    const code = value.codePointAt(index) ?? 0;
    if (code === 0x0a || code === 0x0d) {
      clean += ' ';
      continue;
    }
    if (code <= 0x08 || code === 0x0b || code === 0x0c || (code >= 0x0e && code <= 0x1f) || code === 0x7f) {
      continue;
    }
    clean += char;
  }
  return clean
    .replaceAll(/<\|[^|>]{1,64}\|>|<<\/?SYS>>|\[\/?INST\]/gi, '')
    .replaceAll(/\b(?:system|assistant|user)\s*:/gi, '')
    .trim()
    .slice(0, maxLength);
}

export function isSafeDescriptionTemplate(template: string): boolean {
  if (template.length > 1000 || hasPromptInjectionMarkers(template, { allowNewlines: true })) {
    return false;
  }
  for (const match of template.matchAll(TEMPLATE_PLACEHOLDER_RE)) {
    if (!ALLOWED_TEMPLATE_PLACEHOLDERS.has(match[1])) {
      return false;
    }
  }
  return true;
}

export const DesktopOcrRuntimeOptionsSchema = z.object({
  detection: z
    .object({
      minScore: z.number().min(0.1).max(1).optional(),
      maxResolution: z.number().int().min(512).max(8192).optional(),
    })
    .optional(),
  recognition: z
    .object({
      minScore: z.number().min(0.1).max(1).optional(),
    })
    .optional(),
  minScore: z.number().min(0.1).max(1).optional(),
  maxResolution: z.number().int().min(512).max(8192).optional(),
  languageVariant: z.string().min(2).max(24).optional(),
});

export const DesktopFaceRuntimeOptionsSchema = z.object({
  detection: z
    .object({
      minScore: z.number().min(0.1).max(1).optional(),
    })
    .optional(),
  recognition: z
    .object({
      eyeScores: z.boolean().optional(),
    })
    .optional(),
  minScore: z.number().min(0.1).max(1).optional(),
  maxFaces: z.number().int().min(1).max(256).optional(),
  computeEyeScore: z.boolean().optional(),
});

export const DesktopDescriptionRuntimeOptionsSchema = z.object({
  length: z.enum(['short', 'medium', 'detailed']).optional(),
  maxTokens: z.number().int().min(64).max(1024).optional(),
  names: z.array(z.string().min(1).max(80)).max(24).optional(),
  look: z.array(z.string().min(1).max(80)).max(24).optional(),
  never: z.array(z.string().min(1).max(80)).max(32).optional(),
  tags: z.boolean().optional(),
  maxTags: z.union([z.literal(3), z.literal(6), z.literal(12)]).optional(),
  extra: z.string().max(500).optional(),
  template: z
    .string()
    .max(1000)
    .refine((value) => isSafeDescriptionTemplate(value), 'Unsafe description template')
    .optional(),
  nsfwContext: z.object({ isNsfw: z.boolean() }).optional(),
  promptKind: z.enum(['photo', 'video-moment']).optional(),
  keyframes: z.number().int().min(1).max(12).optional(),
  language: z.string().min(2).max(16).optional(),
  temperature: z.number().min(0).max(1).optional(),
});

export const DesktopSpeechRuntimeOptionsSchema = z.object({
  language: z.string().min(2).max(16).optional(),
  targetLanguage: z.string().min(2).max(16).optional(),
  timestamps: z.boolean().optional(),
  wordTimestamps: z.boolean().optional(),
  diarize: z.boolean().optional(),
});

/**
 * Validated runtime options sent inside v3 task envelopes (`SPEC.md` §2.2.C).
 */
export const DesktopRuntimeOptionsSchema = z
  .object({
    detection: z
      .object({
        minScore: z.number().min(0.1).max(1).optional(),
        maxResolution: z.number().int().min(512).max(8192).optional(),
      })
      .optional(),
    recognition: z
      .object({
        minScore: z.number().min(0.1).max(1).optional(),
        eyeScores: z.boolean().optional(),
      })
      .optional(),
    minScore: z.number().min(0.1).max(1).optional(),
    maxResolution: z.number().int().min(512).max(8192).optional(),
    languageVariant: z.string().min(2).max(24).optional(),
    maxFaces: z.number().int().min(1).max(256).optional(),
    computeEyeScore: z.boolean().optional(),
    length: z.enum(['short', 'medium', 'detailed']).optional(),
    maxTokens: z.number().int().min(64).max(1024).optional(),
    names: z.array(z.string().min(1).max(80)).max(24).optional(),
    look: z.array(z.string().min(1).max(80)).max(24).optional(),
    never: z.array(z.string().min(1).max(80)).max(32).optional(),
    tags: z.boolean().optional(),
    maxTags: z.union([z.literal(3), z.literal(6), z.literal(12)]).optional(),
    extra: z.string().max(500).optional(),
    template: z
      .string()
      .max(1000)
      .refine((value) => isSafeDescriptionTemplate(value), 'Unsafe description template')
      .optional(),
    nsfwContext: z.object({ isNsfw: z.boolean() }).optional(),
    promptKind: z.enum(['photo', 'video-moment']).optional(),
    keyframes: z.number().int().min(1).max(12).optional(),
    language: z.string().min(2).max(16).optional(),
    targetLanguage: z.string().min(2).max(16).optional(),
    temperature: z.number().min(0).max(1).optional(),
    timestamps: z.boolean().optional(),
    wordTimestamps: z.boolean().optional(),
    diarize: z.boolean().optional(),
    prompt: z.string().max(1000).optional(),
    negativePrompt: z.string().max(500).optional(),
    strength: z.number().min(0).max(1).optional(),
    scale: z.number().min(1).max(8).optional(),
    targetFps: z.number().min(12).max(240).optional(),
    seed: z.number().int().min(0).max(2_147_483_647).optional(),
  })
  .strict();

export type DesktopRuntimeOptions = z.infer<typeof DesktopRuntimeOptionsSchema>;

export function sanitizeDesktopDescriptionRuntimeOptions(
  options: Record<string, unknown>,
): z.infer<typeof DesktopDescriptionRuntimeOptionsSchema> {
  const candidate: Record<string, unknown> = {};
  if (typeof options.length === 'string' && ['short', 'medium', 'detailed'].includes(options.length)) {
    candidate.length = options.length as 'short' | 'medium' | 'detailed';
  }
  if (typeof options.maxTokens === 'number' && Number.isFinite(options.maxTokens)) {
    candidate.maxTokens = Math.max(64, Math.min(1024, Math.trunc(options.maxTokens)));
  }
  if (Array.isArray(options.names)) {
    candidate.names = options.names
      .filter((item): item is string => typeof item === 'string')
      .map((item) => sanitizePromptText(item, 80))
      .filter(Boolean)
      .slice(0, 24);
  }
  if (Array.isArray(options.look)) {
    candidate.look = options.look
      .filter((item): item is string => typeof item === 'string')
      .map((item) => sanitizePromptText(item, 80))
      .filter(Boolean)
      .slice(0, 24);
  }
  if (Array.isArray(options.never)) {
    candidate.never = options.never
      .filter((item): item is string => typeof item === 'string')
      .map((item) => sanitizePromptText(item, 80))
      .filter(Boolean)
      .slice(0, 32);
  }
  if (typeof options.tags === 'boolean') {
    candidate.tags = options.tags;
  }
  if (typeof options.maxTags === 'number' && [3, 6, 12].includes(options.maxTags)) {
    candidate.maxTags = options.maxTags as 3 | 6 | 12;
  }
  if (typeof options.extra === 'string' && options.extra.trim().length > 0) {
    candidate.extra = sanitizePromptText(options.extra, 500);
  }
  if (typeof options.template === 'string' && isSafeDescriptionTemplate(options.template)) {
    candidate.template = options.template;
  }
  if (
    options.nsfwContext &&
    typeof options.nsfwContext === 'object' &&
    typeof (options.nsfwContext as { isNsfw?: unknown }).isNsfw === 'boolean'
  ) {
    candidate.nsfwContext = { isNsfw: (options.nsfwContext as { isNsfw: boolean }).isNsfw };
  }
  if (options.promptKind === 'photo' || options.promptKind === 'video-moment') {
    candidate.promptKind = options.promptKind;
  }
  if (typeof options.keyframes === 'number' && Number.isFinite(options.keyframes)) {
    candidate.keyframes = Math.max(1, Math.min(12, Math.trunc(options.keyframes)));
  }
  if (typeof options.language === 'string' && /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})?$/.test(options.language)) {
    candidate.language = options.language;
  }
  return DesktopDescriptionRuntimeOptionsSchema.parse(candidate);
}

export function validateDesktopRuntimeOptions(workload: string, raw: unknown): DesktopRuntimeOptions {
  const parsed = DesktopRuntimeOptionsSchema.parse(raw ?? {});
  const normalized = normalizeDesktopWorkloadKey(workload);
  switch (normalized) {
    case 'ocr': {
      DesktopOcrRuntimeOptionsSchema.parse(parsed);

      break;
    }
    case 'face': {
      DesktopFaceRuntimeOptionsSchema.parse(parsed);

      break;
    }
    case 'description':
    case 'video-moment-captions': {
      const desc = DesktopDescriptionRuntimeOptionsSchema.parse(parsed);
      if (desc.template !== undefined && !isSafeDescriptionTemplate(desc.template)) {
        throw new Error('invalid_runtime_options');
      }
      for (const field of [desc.extra, ...(desc.names ?? []), ...(desc.look ?? []), ...(desc.never ?? [])]) {
        if (field !== undefined && hasPromptInjectionMarkers(field)) {
          throw new Error('invalid_runtime_options');
        }
      }
      break;
    }
    case 'speech-transcribe':
    case 'speech-translate': {
      DesktopSpeechRuntimeOptionsSchema.parse(parsed);

      break;
    }
    // No default
  }
  return parsed;
}

const desktopWakeListeners = new Set<(deviceId: string) => Promise<void> | void>();

export function registerDesktopWakeListener(listener: (deviceId: string) => Promise<void> | void): () => void {
  desktopWakeListeners.add(listener);
  return () => desktopWakeListeners.delete(listener);
}

export async function notifyDesktopWakeListeners(deviceId: string): Promise<void> {
  for (const listener of desktopWakeListeners) {
    await Promise.resolve(listener(deviceId)).catch(() => {});
  }
}

/**
 * The high version of `inpaint` (Clean Up Remove): takes the shadow too, and needs a graphics card. Desktops run it
 * as their own `object-removal` workload, so one without the memory for it keeps the low version.
 */
export const INPAINT_HIGH_MODEL_NAME = 'objectclear';
