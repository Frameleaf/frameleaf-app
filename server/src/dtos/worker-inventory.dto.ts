import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { DesktopPlatformSchema } from 'src/dtos/desktop.dto.js';
import {
  MediaOperationKindSchema,
  MlAdmissionRefusalSchema,
  MlWorkerAccelerationSchema,
  MlWorkerReadinessSchema,
  MlWorkerRoleSchema,
  MlWorkloadSchema,
  QueueNameSchema,
  WorkerCredentialStateSchema,
  WorkerInventorySourceSchema,
} from 'src/enum.js';
import {
  DesktopCategorySwitchesSchema,
  DesktopHardwareProfileSchema,
  DesktopProGpuPackStatusSchema,
  DesktopSleepStateSchema,
} from 'src/utils/desktop-gpu-policy.js';

/**
 * The worker inventory (FL-72): every machine-learning, restoration and render endpoint with
 * its state, what it may run, what it reported it serves, where library work is routed and how
 * busy it is. Nothing here is a secret or names whose media a worker holds: credentials are a
 * state, and loads are counts.
 */

const WorkerGpuSchema = z
  .object({
    name: z.string(),
    memoryTotalBytes: z.number().meta({ format: 'double' }),
  })
  .meta({ id: 'WorkerGpuDto' });

const WorkerWorkloadAdmissionSchema = z
  .object({
    workload: MlWorkloadSchema,
    admitted: z.boolean().describe('Whether the last check would admit this workload here'),
    refusal: MlAdmissionRefusalSchema.nullable(),
    detail: z.string().nullable().describe('Why it would be refused, or null'),
  })
  .meta({ id: 'WorkerWorkloadAdmissionDto' });

const WorkerWorkingSchema = z
  .object({
    workload: MlWorkloadSchema,
    active: z.int().describe('Jobs of this kind running there now'),
  })
  .meta({ id: 'WorkerWorkingDto' });

const WorkerRenderingSchema = z
  .object({ kind: MediaOperationKindSchema, active: z.int() })
  .meta({ id: 'WorkerRenderingDto' });

/** Why a computer can't take a kind of work (FL-2537). The apps turn each reason into words. */
export const WorkerWorkReasonSchema = z
  .enum([
    'not-supported',
    'turned-off',
    'not-answering',
    'held-back',
    'pro-gpu-pack-needed',
    'no-model',
    'own-photos-only',
    'refused',
  ])
  .meta({ id: 'WorkerWorkReason' });
export type WorkerWorkReason = z.infer<typeof WorkerWorkReasonSchema>;

const WorkerCanTakeSchema = z
  .object({
    workload: MlWorkloadSchema,
    reason: WorkerWorkReasonSchema.nullable().describe('Why it cannot take this work, or null when it can'),
  })
  .meta({ id: 'WorkerCanTakeDto' });

const WorkerInventoryEntrySchema = z
  .object({
    id: z.string().describe('ML destination ID or render worker ID'),
    source: WorkerInventorySourceSchema,
    name: z.string(),
    kind: z.string().describe('ML destination kind, or the render worker destination'),
    role: MlWorkerRoleSchema.nullable().describe('What an ML destination is for; null for a render worker'),
    url: z.string().nullable().describe('Endpoint URL, or null when there is none to show'),
    configured: z
      .boolean()
      .describe('For a local destination: its URL is still in the machine-learning URL list. Always true otherwise'),
    enabled: z.boolean(),
    readiness: MlWorkerReadinessSchema,
    acceleration: MlWorkerAccelerationSchema,
    gpus: z.array(WorkerGpuSchema).describe('GPUs the worker reported, with memory; empty when not reported'),
    gpuMemoryBytes: z
      .number()
      .meta({ format: 'double' })
      .nullable()
      .describe('Largest GPU memory reported or qualified, or null when unknown'),
    credential: WorkerCredentialStateSchema,
    leavesNetwork: z.boolean().describe('Work sent here leaves the network'),
    consentGranted: z.boolean().describe('True when no consent is needed or it is recorded'),
    allowedWorkloads: z.array(MlWorkloadSchema),
    servedWorkloads: z
      .array(MlWorkloadSchema)
      .nullable()
      .describe('Workloads the worker reported on its last check, or null when it never answered'),
    routedWorkloads: z.array(MlWorkloadSchema).describe('Workloads whose route names this destination'),
    admission: z.array(WorkerWorkloadAdmissionSchema).describe('Per allowed workload, from the last check'),
    renderKinds: z.array(MediaOperationKindSchema).describe('Operation kinds a render worker may claim'),
    sharesLibraryHardware: z.boolean(),
    waitingForLibraryAnalysis: z
      .boolean()
      .describe('Full restorations bound here are waiting because library analysis has work'),
    activeOperations: z.int().describe('Jobs running here now'),
    queuedOperations: z.int().describe('Jobs waiting for this worker'),
    // FL-2537: optional so clients built before it keep compiling; `working` and `canTake` for an ML
    // destination, `rendering` for a render worker
    working: z.array(WorkerWorkingSchema).optional().describe('What an ML destination is working on now'),
    rendering: z.array(WorkerRenderingSchema).optional().describe('What a render worker is working on now'),
    canTake: z.array(WorkerCanTakeSchema).optional().describe('Each kind of work, and why it cannot run here'),
    maxConcurrentOperations: z.int().nullable().describe('Render workers: the most they may hold at once'),
    checkedAt: z.string().meta({ format: 'date-time' }).nullable().describe('Last check or check-in'),
    latencyMs: z.int().nullable(),
    summary: z.string().nullable(),
  })
  .meta({ id: 'WorkerInventoryEntryDto' });

const WorkerRunnerSchema = z
  .object({
    workerId: z.string().describe('The server process holding the claims'),
    kinds: z.array(MediaOperationKindSchema),
    activeOperations: z.int(),
    lastHeartbeatAt: z.string().meta({ format: 'date-time' }).nullable(),
  })
  .meta({ id: 'WorkerRunnerDto' });

/**
 * An approved Frameleaf Desktop helper (FL-456), judged as the processing pool judges it. A list of its
 * own rather than an inventory entry, so apps that read `entries` see no new kind of source.
 */
const WorkerDesktopHelperSchema = z
  .object({
    id: z.string().describe('Desktop device ID'),
    name: z.string(),
    platform: DesktopPlatformSchema,
    ready: z
      .boolean()
      .describe(
        'Online now (seen within the last few minutes) with a current qualification, so it can take AI work now',
      ),
    lastSeenAt: z.string().meta({ format: 'date-time' }).nullable().describe('Last check-in, or null'),
    // optional in the schema so clients built before FL-1484 keep compiling; always sent
    ownerName: z.string().optional().describe('Name of the account signed in on it'),
    household: z.boolean().optional().describe("Works on everyone's photos at home, not only its own account's"),
    transcodeEnabled: z.boolean().optional().describe('Makes playback copies of videos'),
    transcodeEveryone: z.boolean().optional().describe("Its playback copies include other people's videos"),
    transcoding: z
      .object({
        fileName: z.string().nullable().describe('Null for a Locked video or one hidden by its owner'),
        progress: z.int().min(0).max(100),
      })
      .meta({ id: 'WorkerDesktopTranscodingDto' })
      .nullable()
      .optional()
      .describe('The playback copy it is making now, or null'),
    withdrawn: z
      .array(
        z.object({
          workload: z.enum(['clip', 'face', 'ocr']).meta({ id: 'DesktopWithdrawnWorkload' }),
          until: z
            .string()
            .meta({ format: 'date-time' })
            .nullable()
            .describe('Held back from qualifying again until then; null once it only has to qualify again'),
        }),
      )
      .optional()
      .describe('Work taken away from it after it failed that work three times in a row'),
    withdrawnWorkloads: z
      .array(
        z.object({
          workload: z.string(),
          until: z.string().meta({ format: 'date-time' }).nullable(),
        }),
      )
      .optional()
      .describe('Dynamic protocol v3 withdrawn workloads'),
    hardwareProfile: DesktopHardwareProfileSchema.nullable().optional(),
    usableMemoryBytes: z
      .number()
      .int()
      .nullable()
      .optional()
      .describe("The server's memory budget for AI models on its main accelerator; null when it reported no hardware"),
    sleeping: z.boolean().optional(),
    sleepingSince: z.string().meta({ format: 'date-time' }).nullable().optional(),
    sleepState: DesktopSleepStateSchema.optional(),
    searchRefused: z
      .boolean()
      .optional()
      .describe('It offered its search model and this server could not accept it; the server log says why'),
    categorySwitches: DesktopCategorySwitchesSchema.optional(),
    proGpuPack: DesktopProGpuPackStatusSchema.nullable().optional(),
    linkedRenderWorkerId: z.string().nullable().optional(),
    protocolVersion: z.number().int().optional(),
    perHour: z
      .number()
      .meta({ format: 'double' })
      .nullable()
      .optional()
      .describe('Measured first-scan items per hour on this computer, or null before any measurement'),
    qualifiedWorkloads: z
      .array(
        z
          .object({
            workload: z.string(),
            modelName: z.string().nullable(),
            perHour: z.number().meta({ format: 'double' }).nullable(),
            source: z.enum(['qualification', 'jobs']).optional(),
          })
          .meta({ id: 'WorkerDesktopWorkloadRateDto' }),
      )
      .optional()
      .describe('Qualified workloads and their measured per-hour rates on this computer'),
    working: z.array(WorkerWorkingSchema).optional().describe('What it is working on now, besides playback copies'),
    canTake: z.array(WorkerCanTakeSchema).optional().describe('Each kind of work, and why it cannot run here'),
  })
  .meta({ id: 'WorkerDesktopHelperDto' });

const WorkerQueueBacklogSchema = z
  .object({
    queue: QueueNameSchema,
    active: z.int(),
    waiting: z.int(),
    paused: z.boolean(),
  })
  .meta({ id: 'WorkerQueueBacklogDto' });

const WorkerLibraryRouteSchema = z
  .object({
    workload: MlWorkloadSchema,
    destinationId: z.string().nullable(),
    queues: z.array(QueueNameSchema).describe('Queues whose jobs run this workload'),
  })
  .meta({ id: 'WorkerLibraryRouteDto' });

const WorkerInventoryResponseSchema = z
  .object({
    entries: z.array(WorkerInventoryEntrySchema),
    runners: z.array(WorkerRunnerSchema).describe('Server processes running restorations now'),
    desktopHelpers: z
      .array(WorkerDesktopHelperSchema)
      .describe('Approved Frameleaf Desktop helpers of accounts with desktop assistance'),
    libraryRoutes: z.array(WorkerLibraryRouteSchema),
    libraryQueues: z.array(WorkerQueueBacklogSchema),
    libraryBacklog: z.int().describe('Library-analysis jobs active or waiting, not counting paused queues'),
    machineLearningEnabled: z.boolean(),
    configuredUrls: z.array(z.string()).describe('The machine-learning URL list, in order'),
    checkedAt: z.string().meta({ format: 'date-time' }),
  })
  .meta({ id: 'WorkerInventoryResponseDto' });

export class WorkerInventoryEntryDto extends createZodDto(WorkerInventoryEntrySchema) {}
export class WorkerRunnerDto extends createZodDto(WorkerRunnerSchema) {}
export class WorkerInventoryResponseDto extends createZodDto(WorkerInventoryResponseSchema) {}
