import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { StudioExportSettingsDto } from 'src/dtos/studio-export.dto.js';
import {
  MediaOperationDestinationSchema,
  MlAdmissionRefusalSchema,
  MlDestinationHealthSchema,
  MlDestinationKindSchema,
  MlProcessingSourceSchema,
  MlProcessingSourceStateSchema,
  MlWorkerAccelerationSchema,
  MlWorkerRoleSchema,
  MlWorkload,
  MlWorkloadSchema,
} from 'src/enum.js';
import { DesktopAffinityConfigSchema } from 'src/utils/desktop-gpu-policy.js';
import { STUDIO_AI_CLOUD_FEATURES } from 'src/utils/frameleaf-cloud.js';
import { checkSafeEndpointUrl } from 'src/utils/public-fetch.js';

/**
 * Machine-learning destinations and workload capabilities (FL-110).
 *
 * The API never returns a LAN bearer token; `authTokenConfigured` says one is stored. The
 * Frameleaf Cloud destination (FL-159) has no URL or token at all: `url` is always null for it,
 * and its gateway facts (entitlement, consent version, AI Wallet) are in `cloud`.
 */

const MlDestinationConsentSchema = z
  .object({
    required: z.boolean().describe('Whether this destination sends media off the network and needs consent'),
    acknowledgedAt: z.string().nullable().describe('When an administrator recorded consent, or null'),
    acknowledgedBy: z.string().nullable().describe('Administrator who recorded consent, or null'),
    version: z.string().nullable().describe('Frameleaf Cloud: the consent version accepted, or null'),
    requiredVersion: z
      .string()
      .nullable()
      .describe('Frameleaf Cloud: the consent version the cloud requires now, from the last check, or null'),
  })
  .meta({ id: 'MlDestinationConsentDto' });

const MlDestinationCloudSchema = z
  .object({
    region: z.string().nullable().describe('Frameleaf Cloud data region'),
    entitled: z.boolean().describe('The Frameleaf account has the cloud processing entitlement'),
    balanceUsd: z.number().meta({ format: 'double' }).describe('AI Wallet balance, USD'),
    heldUsd: z.number().meta({ format: 'double' }).describe('AI Wallet amount held by running jobs, USD'),
    dailyCapUsd: z.number().meta({ format: 'double' }).nullable().describe('Daily AI Wallet limit, USD, or null'),
    spentTodayUsd: z.number().meta({ format: 'double' }).describe('AI Wallet spend today, USD'),
    refusal: MlAdmissionRefusalSchema.nullable().describe('Why the last check refused, or null'),
    refusalDetail: z.string().nullable(),
  })
  .meta({ id: 'MlDestinationCloudDto' });

const MlDestinationCostControlsSchema = z
  .object({
    budgetLimitUsd: z
      .number()
      .meta({ format: 'double' })
      .nullable()
      .describe('Spend ceiling over the rolling budget window, or null for no ceiling'),
    maxRuntimeMinutes: z.int().nullable().describe('Longest single job this destination may run, or null'),
    maxUploadBytes: z
      .number()
      .meta({ format: 'double' })
      .nullable()
      .describe('Largest upload one job may send to this destination, or null'),
    spentUsd: z
      .number()
      .meta({ format: 'double' })
      .describe('Attributed spend inside the budget window; 0 when no cost has been attributed yet'),
    budgetWindowDays: z.int().describe('Length of the rolling window `spentUsd` covers'),
  })
  .meta({ id: 'MlDestinationCostControlsDto' });

const MlDestinationHealthStateSchema = z
  .object({
    status: MlDestinationHealthSchema,
    probedAt: z.string().nullable().describe('When the destination was last probed, or null'),
    summary: z.string().nullable().describe('Human-readable probe result, or null'),
    servedWorkloads: z
      .array(MlWorkloadSchema)
      .nullable()
      .describe('Workloads the worker itself reported on the last probe, or null when it never answered'),
  })
  .meta({ id: 'MlDestinationHealthStateDto' });

export const MlDestinationResponseSchema = z
  .object({
    id: z.uuidv4(),
    kind: MlDestinationKindSchema,
    name: z.string(),
    url: z.string().nullable().describe('Endpoint URL; always null for Frameleaf Cloud'),
    authTokenConfigured: z.boolean().describe('Whether a bearer token is stored for this destination'),
    enabled: z.boolean(),
    workloads: z.array(MlWorkloadSchema).describe('Workloads the administrator allows on this destination'),
    role: MlWorkerRoleSchema,
    sharesLibraryHardware: z
      .boolean()
      .describe('A restoration worker on the GPU library analysis uses; its full restorations wait for library work'),
    consent: MlDestinationConsentSchema,
    costControls: MlDestinationCostControlsSchema,
    health: MlDestinationHealthStateSchema,
    cloud: MlDestinationCloudSchema.nullable().describe(
      'Frameleaf Cloud facts from the last check; null for other kinds',
    ),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .meta({ id: 'MlDestinationResponseDto' });

const sharesLibraryHardwareField = z
  .boolean()
  .optional()
  .describe('Restoration workers only: full restorations wait while library analysis has work');

const costControlFields = {
  budgetLimitUsd: z.number().min(0).meta({ format: 'double' }).nullable().optional(),
  maxRuntimeMinutes: z.int().min(1).max(10_080).nullable().optional(),
  maxUploadBytes: z.number().int().min(1).meta({ format: 'double' }).nullable().optional(),
};

const isSafeMlDestinationUrl = (value: string): boolean => {
  try {
    checkSafeEndpointUrl(value, { allowHttp: true, allowLoopback: true });
    return true;
  } catch {
    return false;
  }
};

const MlDestinationUrlSchema = z.url().refine(isSafeMlDestinationUrl, {
  error: 'URL must use http or https and must not target cloud metadata services',
});

const MlDestinationCreateSchema = z
  .object({
    kind: MlDestinationKindSchema,
    name: z.string().trim().min(1).max(80),
    url: MlDestinationUrlSchema.optional().describe(
      'Required for a LAN destination, optional for a local one; Frameleaf Cloud is added from its own endpoint',
    ),
    authToken: z.string().max(4096).optional().describe('Bearer token for a LAN worker (write-only)'),
    workloads: z.array(MlWorkloadSchema).max(16).default([]),
    enabled: z.boolean().default(true),
    sharesLibraryHardware: sharesLibraryHardwareField,
    ...costControlFields,
  })
  .meta({ id: 'MlDestinationCreateDto' });

const MlDestinationUpdateSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    url: MlDestinationUrlSchema.nullable().optional(),
    authToken: z
      .string()
      .max(4096)
      .nullable()
      .optional()
      .describe('New bearer token; null clears it; omitted keeps the stored token'),
    workloads: z.array(MlWorkloadSchema).max(16).optional(),
    enabled: z.boolean().optional(),
    sharesLibraryHardware: sharesLibraryHardwareField,
    ...costControlFields,
  })
  .meta({ id: 'MlDestinationUpdateDto' });

const MlDestinationConsentRequestSchema = z
  .object({
    acknowledgeMediaLeavesNetwork: z
      .literal(true)
      .describe('The administrator confirms that media sent to this destination leaves the network'),
    version: z
      .string()
      .min(1)
      .max(64)
      .optional()
      .describe('Frameleaf Cloud: the consent version being accepted; required for Frameleaf Cloud'),
    textSha256: z
      .string()
      .regex(/^[\da-f]{64}$/)
      .optional()
      .describe(
        'Frameleaf Cloud (FC-62): SHA-256 of the terms text the administrator was shown; refused when the cloud now asks for other terms',
      ),
    features: z
      .object({
        identityNames: z.boolean().default(false).describe('Allow people names in cloud description prompts'),
        medicalSignals: z.boolean().default(false).describe('Allow medical signals in cloud descriptions'),
        ocrAddon: z.boolean().default(false).describe('Allow the cloud text-recognition add-on'),
        smartSearch: z.boolean().default(false).describe('Allow smart search on Frameleaf Cloud'),
        faceRecognition: z.boolean().default(false).describe('Allow face detection and recognition on Frameleaf Cloud'),
      })
      .optional()
      .describe('Frameleaf Cloud: per-feature choices; every feature is off unless chosen'),
  })
  .meta({ id: 'MlDestinationConsentRequestDto' });

const MlWorkloadRouteSchema = z
  .object({
    workload: MlWorkloadSchema,
    destinationId: z
      .uuidv4()
      .nullable()
      .describe(
        "Where the workload's jobs go now: the first available place in its processing order (FL-456), else the first place in it; null when its order names nowhere it could run",
      ),
    followsOrder: z
      .boolean()
      .optional()
      .describe('FL-456: true when the workload follows the main processing order, false when it has its own list'),
    origin: z
      .enum(['default', 'pinned', 'legacy'])
      .meta({ id: 'MlRouteOrigin' })
      .nullable()
      .optional()
      .describe(
        'Recorded route intent; null means no route or recorded intent. Missing on older servers means unknown.',
      ),
    revisionId: z
      .uuidv4()
      .nullable()
      .optional()
      .describe('Recorded intent incarnation, or null when intent is unknown'),
  })
  .meta({ id: 'MlWorkloadRouteDto' });

const MlWorkloadRoutesResponseSchema = z
  .object({
    routes: z.array(MlWorkloadRouteSchema),
  })
  .meta({ id: 'MlWorkloadRoutesResponseDto' });

const MlWorkloadRouteUpdateSchema = z
  .object({
    destinationId: z.uuidv4().nullable().describe('Destination to route the workload to; null removes the route'),
  })
  .meta({ id: 'MlWorkloadRouteUpdateDto' });

const sourceList = (description: string) =>
  z
    .array(MlProcessingSourceSchema)
    .max(3)
    .refine((sources) => new Set(sources).size === sources.length, 'Name each place once')
    .describe(description);

const MlProcessingSourceStatusSchema = z
  .object({
    source: MlProcessingSourceSchema,
    state: MlProcessingSourceStateSchema,
    ready: z.int().describe('How many computers of this kind can take work now'),
    total: z.int().describe('How many computers of this kind are set up'),
  })
  .meta({ id: 'MlProcessingSourceStatusDto' });

const MlWorkloadProcessingOrderSchema = z
  .object({
    workload: MlWorkloadSchema,
    sources: sourceList("The workload's own list, first to last; empty keeps the workload off"),
  })
  .meta({ id: 'MlWorkloadProcessingOrderDto' });

const MlWhenUnavailableSchema = z
  .enum(['wait', 'stop'])
  .describe("When a computer at home isn't answering, jobs can wait until it is back or stop and tell administrators.")
  .meta({ id: 'MlWhenUnavailable' });

export const MlUnavailableModeSchema = z
  .enum(['wait', 'fallback', 'stop'])
  .describe(
    "When a computer at home isn't answering: wait until it wakes up; fallback to let this server help meanwhile; or stop and tell administrators.",
  )
  .meta({ id: 'MlUnavailableMode' });

const MlDesktopChoiceSchema = z
  .object({
    workload: MlWorkloadSchema,
    desktopId: z.uuidv4().nullable().describe('The one Frameleaf Desktop the workload runs on'),
    returned: z
      .object({
        name: z.string().describe('Name of the computer that is gone'),
        to: z.enum(['server', 'off']).meta({ id: 'MlDesktopReturnedTo' }).describe('Where its work went'),
        at: z.string().meta({ format: 'date-time' }).describe('When it went'),
      })
      .optional()
      .describe('The chosen computer was removed, or stopped working on everyone’s photos'),
  })
  .meta({ id: 'MlDesktopChoiceDto' });

const MlProcessingOrderResponseSchema = z
  .object({
    order: sourceList('The places processing tries, first to last, for every workload without a list of its own'),
    whenUnavailable: MlWhenUnavailableSchema,
    unavailableMode: MlUnavailableModeSchema.optional(),
    workloads: z.array(MlWorkloadProcessingOrderSchema).describe('Workloads with a list of their own'),
    sources: z.array(MlProcessingSourceStatusSchema).describe('Whether each place can take work now'),
    affinity: DesktopAffinityConfigSchema.optional().describe(
      'Per-workload Desktop GPU affinity and asleep caption policies',
    ),
    desktops: z
      .array(MlDesktopChoiceSchema)
      .optional()
      .describe('FL-2538: workloads given to one Frameleaf Desktop, and those that came back from a removed one'),
  })
  .meta({ id: 'MlProcessingOrderResponseDto' });

const MlProcessingOrderUpdateSchema = z
  .object({
    order: sourceList(
      'The places to try, first to last; each of this server, your computers and Frameleaf Cloud once',
    ).refine((sources) => sources.length === 3, 'Put all three places in order'),
    whenUnavailable: MlWhenUnavailableSchema.optional(),
    unavailableMode: MlUnavailableModeSchema.optional(),
    affinity: DesktopAffinityConfigSchema.partial().optional(),
  })
  .meta({ id: 'MlProcessingOrderUpdateDto' });

const MlWorkloadProcessingOrderUpdateSchema = z
  .object({
    sources: sourceList(
      "The workload's own list, first to last; empty keeps it off; null makes it follow the main order again",
    ).nullable(),
  })
  .meta({ id: 'MlWorkloadProcessingOrderUpdateDto' });

const MlPlacementSchema = z
  .object({
    workload: MlWorkloadSchema,
    sources: sourceList(
      "The workload's own list, first to last; empty keeps it off; null makes it follow the main order",
    ).nullable(),
    destinationId: z
      .uuidv4()
      .optional()
      .describe('The one destination (a computer added by address, this server or Frameleaf Cloud) it runs on'),
    desktopId: z
      .uuidv4()
      .optional()
      .describe('The one Frameleaf Desktop it runs on; left out, any of your computers may take it'),
    cloud: z
      .enum(['local', 'both', 'cloud'])
      .meta({ id: 'MlPlacementCloudMode' })
      .optional()
      .describe('Whether the kind of work stays home, asks each time or runs on Frameleaf Cloud; left out, unchanged'),
  })
  .meta({ id: 'MlPlacementDto' });

const MlPlacementsSchema = z
  .object({
    placements: z
      .array(MlPlacementSchema)
      .min(1)
      .max(Object.keys(MlWorkload).length)
      .refine(
        (items) => new Set(items.map(({ workload }) => workload)).size === items.length,
        'Name each workload once',
      )
      .describe('Where each workload runs. All are saved, or none is'),
  })
  .meta({ id: 'MlPlacementsUpdateDto' });

const MlPlacementsResponseSchema = z
  .object({
    previous: z.array(MlPlacementSchema).describe('Where they ran before; send it back to undo'),
  })
  .meta({ id: 'MlPlacementsResponseDto' });

const MlStudioFeatureSchema = z
  .enum(STUDIO_AI_CLOUD_FEATURES)
  .describe(
    'Studio AI only: the Studio feature, which decides the Frameleaf Cloud model the job uses (speech to text and captions, or speech)',
  )
  .meta({ id: 'MlStudioFeature' });

const MlAdmissionRequestSchema = z
  .object({
    workload: MlWorkloadSchema,
    jobId: z.string().max(200).optional().describe('Job the admission is for, recorded with the accounting row'),
    studioFeature: MlStudioFeatureSchema.optional(),
  })
  .meta({ id: 'MlAdmissionRequestDto' });

const MlThroughputEstimateSchema = z
  .object({
    sampleCount: z.int().describe('Successful requests the estimate is measured from'),
    bytesPerSecond: z
      .number()
      .meta({ format: 'double' })
      .nullable()
      .describe('Measured throughput for this destination and workload, or null with no samples'),
    windowDays: z.int(),
  })
  .meta({ id: 'MlThroughputEstimateDto' });

const MlAdmissionResponseSchema = z
  .object({
    destinationId: z.uuidv4(),
    kind: MlDestinationKindSchema,
    workload: MlWorkloadSchema,
    health: MlDestinationHealthStateSchema,
    estimate: MlThroughputEstimateSchema,
  })
  .meta({ id: 'MlAdmissionResponseDto' });

const MlAdmissionRefusalResponseSchema = z
  .object({
    refusal: MlAdmissionRefusalSchema,
    destinationId: z.uuidv4().nullable(),
    workload: MlWorkloadSchema,
    detail: z.string(),
  })
  .meta({ id: 'MlAdmissionRefusalResponseDto' });

const MlCapabilityDestinationSchema = z
  .object({
    id: z.uuidv4(),
    kind: MlDestinationKindSchema,
    name: z.string(),
    health: MlDestinationHealthSchema,
    consentGranted: z.boolean().describe('True when the destination needs no consent or consent is recorded'),
    available: z
      .boolean()
      .describe('Enabled, healthy on a check that is not stale, consented and reporting this workload'),
    leavesNetwork: z.boolean().describe('Work sent here leaves this network (Frameleaf Cloud)'),
    region: z.string().nullable().describe('Frameleaf Cloud data region, or null'),
    checkedAt: z.string().nullable().describe('When the destination was last checked, or null'),
    stale: z
      .boolean()
      .describe('The last check is too old to count as evidence; the destination is checked again first'),
    acceleration: MlWorkerAccelerationSchema.describe('CPU or accelerator, from the last check; unknown without facts'),
    gpuMemoryBytes: z
      .number()
      .meta({ format: 'double' })
      .nullable()
      .describe('Largest GPU memory the worker reported, or null'),
    servedWorkloads: z
      .array(MlWorkloadSchema)
      .nullable()
      .describe('Workloads the last check verified, or null when it never answered'),
  })
  .meta({ id: 'MlCapabilityDestinationDto' });

const MlWorkloadCapabilitySchema = z
  .object({
    workload: MlWorkloadSchema,
    available: z.boolean().describe('At least one destination can serve this workload right now'),
    routedDestinationId: z.uuidv4().nullable().describe('Destination library jobs use for this workload, or null'),
    cloudOnly: z.boolean().describe('Set to Frameleaf Cloud only: home destinations are refused while that holds'),
    destinations: z.array(MlCapabilityDestinationSchema),
  })
  .meta({ id: 'MlWorkloadCapabilityDto' });

const unique = (list: readonly string[]) => new Set(list).size === list.length;

const StudioRenderCandidateSchema = z
  .object({
    gpuMemoryBytes: z.number().meta({ format: 'double' }).nullable(),
    outputFormats: z
      .array(StudioExportSettingsDto.schema.shape.format)
      .describe('Output formats whose exact writer and container this session verified'),
    embeddedOutputFormats: z
      .array(StudioExportSettingsDto.schema.shape.format)
      .refine(unique, 'Each format is listed once')
      .optional()
      .describe(
        "Output formats whose embedded caption track (the container's text codec) and profile this same session verified",
      ),
    sidecarOutputFormats: z
      .array(StudioExportSettingsDto.schema.shape.format)
      .refine(unique, 'Each format is listed once')
      .optional()
      .describe('Output formats whose versioned paired SRT profile this same session verified'),
    reframe: z
      .boolean()
      .optional()
      .describe('This session renders vertical and square exports of its SDR video formats (FL-563)'),
    softwareRenderer: z
      .boolean()
      .optional()
      .describe('This session draws on the processor, without a graphics card, so HDR takes long (FL-2511)'),
    limitedDrawing: z
      .boolean()
      .optional()
      .describe(
        'This session draws without a graphics card, in a machine-learning container from before FL-2511, so it cannot draw effects and most transitions; updating that container fixes it',
      ),
    landscapeReframe: z.boolean().optional().describe('This session renders true 16:9 landscape delivery crops'),
    sdrTenBit: z
      .boolean()
      .optional()
      .describe(
        'This session writes its 10-bit video formats for an SDR picture; without it they are HDR masters only (FL-674)',
      ),
    hdrOutputFormats: z
      .array(StudioExportSettingsDto.schema.shape.format)
      .refine(unique, 'Each format is listed once')
      .optional()
      .describe(
        'Video formats this session writes with an HDR picture; absent when it did not say which, and then `hdr10` applies to every format (FL-2511)',
      ),
    maxBitDepth: z.int(),
    hdr10: z.boolean(),
    dolbyVision: z.boolean(),
  })
  .meta({ id: 'StudioRenderCandidateDto' });

const StudioRenderEvidenceSchema = z
  .object({
    destination: MediaOperationDestinationSchema,
    gpuMemoryBytes: z
      .number()
      .meta({ format: 'double' })
      .nullable()
      .describe('Largest GPU memory a qualified session verified, or null'),
    codecs: z.array(z.string()).describe('Encoders and decoders qualified sessions verified'),
    maxBitDepth: z.int().describe('Highest bit depth a qualified session verified (8 when none said more)'),
    hdr10: z.boolean().describe('A qualified session verified HDR10 output'),
    dolbyVision: z.boolean().describe('A qualified session verified Dolby Vision output'),
    sessions: z.int().describe('Qualified live render sessions for this destination'),
    candidates: z
      .array(StudioRenderCandidateSchema)
      .optional()
      .describe('Per-session StudioExport proof; aggregate fields must not authorize an export'),
  })
  .meta({ id: 'StudioRenderEvidenceDto' });

const StudioCapabilitiesSchema = z
  .object({
    gpuWorker: z.boolean().describe('False until the Studio render worker admission (FL-95, FL-104) reports one'),
    renderWorker: z.boolean().describe('False until the Studio render worker admission (FL-95, FL-104) reports one'),
    previewWorker: z.boolean().optional().describe('A qualified local session can render exact Studio preview frames'),
    previewStreamWorker: z.boolean().optional().describe('A qualified local session can stream Studio previews'),
    restorationWorker: z.boolean().describe('A destination can serve a restoration workload right now'),
    transcriptionWorker: z.boolean().describe('A destination can serve the Studio AI workload right now'),
    generationWorker: z
      .boolean()
      .optional()
      .describe('This server or a home-network worker can make music for a movie right now (FL-561)'),
    // FL-42
    render: z
      .array(StudioRenderEvidenceSchema)
      .describe('Per destination, what qualified render sessions verified (memory, codecs, colour precision)'),
  })
  .meta({ id: 'StudioCapabilitiesDto' });

const MlCapabilitiesResponseSchema = z
  .object({
    workloads: z.array(MlWorkloadCapabilitySchema),
    studio: StudioCapabilitiesSchema,
    probedAt: z.string().describe('When this snapshot was assembled'),
  })
  .meta({ id: 'MlCapabilitiesResponseDto' });

export class MlDestinationResponseDto extends createZodDto(MlDestinationResponseSchema) {}
export class MlDestinationCreateDto extends createZodDto(MlDestinationCreateSchema) {}
export class MlDestinationUpdateDto extends createZodDto(MlDestinationUpdateSchema) {}
export class MlDestinationConsentRequestDto extends createZodDto(MlDestinationConsentRequestSchema) {}
export class MlDestinationHealthStateDto extends createZodDto(MlDestinationHealthStateSchema) {}
export class MlWorkloadRouteDto extends createZodDto(MlWorkloadRouteSchema) {}
export class MlWorkloadRoutesResponseDto extends createZodDto(MlWorkloadRoutesResponseSchema) {}
export class MlWorkloadRouteUpdateDto extends createZodDto(MlWorkloadRouteUpdateSchema) {}
export class MlProcessingSourceStatusDto extends createZodDto(MlProcessingSourceStatusSchema) {}
export class MlWorkloadProcessingOrderDto extends createZodDto(MlWorkloadProcessingOrderSchema) {}
export class MlProcessingOrderResponseDto extends createZodDto(MlProcessingOrderResponseSchema) {}
export class MlProcessingOrderUpdateDto extends createZodDto(MlProcessingOrderUpdateSchema) {}
export class MlWorkloadProcessingOrderUpdateDto extends createZodDto(MlWorkloadProcessingOrderUpdateSchema) {}
export class MlPlacementDto extends createZodDto(MlPlacementSchema) {}
export class MlPlacementsUpdateDto extends createZodDto(MlPlacementsSchema) {}
export class MlPlacementsResponseDto extends createZodDto(MlPlacementsResponseSchema) {}
export class MlAdmissionRequestDto extends createZodDto(MlAdmissionRequestSchema) {}
export class MlAdmissionResponseDto extends createZodDto(MlAdmissionResponseSchema) {}
export class MlAdmissionRefusalResponseDto extends createZodDto(MlAdmissionRefusalResponseSchema) {}
export class MlCapabilitiesResponseDto extends createZodDto(MlCapabilitiesResponseSchema) {}
export class MlWorkloadCapabilityDto extends createZodDto(MlWorkloadCapabilitySchema) {}
export class StudioCapabilitiesDto extends createZodDto(StudioCapabilitiesSchema) {}
