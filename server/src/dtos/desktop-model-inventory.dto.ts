import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { DesktopQualificationRequestSchema } from 'src/dtos/desktop-qualification.dto.js';
import { MlWorkload } from 'src/enum.js';
import {
  DESKTOP_V3_WORKLOAD_KEYS,
  DesktopAffinityModeSchema,
  DesktopHardwareProfileSchema,
  DesktopV3ModelAvailabilityReasonSchema,
  DesktopV3WorkloadKeySchema,
} from 'src/utils/desktop-gpu-policy.js';

const v3ModelKeyPattern = new RegExp(`^(${DESKTOP_V3_WORKLOAD_KEYS.join('|')}):[a-f0-9]{64}$`);

const V1_PROVIDERS = [
  'CPUExecutionProvider',
  'CUDAExecutionProvider',
  'CoreMLExecutionProvider',
  'OpenVINOExecutionProvider',
  'MIGraphXExecutionProvider',
] as const;

export const DesktopModelInventoryRequestSchema = DesktopQualificationRequestSchema.pick({
  provider: true,
  runtimeSourceRevision: true,
}).extend({
  // 2: the reply also carries each eligible task's catalogue profiles, so the desktop runs exactly the
  // server's catalogue and keeps no copy of its own (docs/desktop-worker-setup-protocol.md in frameleaf-desktop).
  // 3: adds dynamic v3Workloads + hardwareProfile + affinity/Pro-GPU filtering.
  // 1, or nothing, asks for the protocol 1 reply.
  protocolVersion: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
  // Asks for each eligible task's `concurrency`. Desktops that hold one lease never ask, and never see it.
  concurrentLeases: z.boolean().optional(),
  hardwareProfile: DesktopHardwareProfileSchema.optional(),
});
export const desktopInventoryWorkloads = [
  MlWorkload.Clip,
  MlWorkload.Ocr,
  MlWorkload.Face,
  MlWorkload.Enrichment,
] as const;
const entry = z
  .strictObject({
    workload: z.enum(desktopInventoryWorkloads).meta({ id: 'DesktopLibraryWorkload' }),
    state: z
      .enum(['eligible', 'disabled', 'pinned', 'legacy', 'unavailable', 'unsupported'])
      .meta({ id: 'DesktopModelAvailability' }),
    modelNames: z.array(z.string().min(1).max(512)).max(8),
    modelKeys: z.array(z.string().regex(/^(clip|ocr|face|description):[a-f0-9]{64}$/)).max(8),
    /** Protocol 2: the catalogue profile of each model key, in the same order, exactly as the server ships it. */
    profiles: z.array(z.record(z.string(), z.unknown())).max(8).optional(),
    /**
     * How many tasks of this work one desktop may hold at once: the administrator's Jobs setting for its
     * queue. Sent to a desktop that asked with `concurrentLeases`; it caps this by what its hardware takes.
     */
    concurrency: z.number().int().min(1).optional(),
  })
  .refine((value) =>
    value.state === 'eligible'
      ? value.modelKeys.length === (value.workload === MlWorkload.Clip ? 3 : 1) &&
        new Set(value.modelKeys).size === value.modelKeys.length &&
        // FD-31: the enrichment a desktop runs is descriptions
        value.modelKeys.every((key) =>
          key.startsWith((value.workload === MlWorkload.Enrichment ? 'description' : value.workload) + ':'),
        )
      : value.modelKeys.length === 0,
  )
  .refine(
    (value) =>
      !value.profiles ||
      (value.profiles.length === value.modelKeys.length &&
        value.profiles.every((profile, index) => profile.modelKey === value.modelKeys[index])),
  );
export type DesktopModelAvailability = z.infer<typeof entry>;
export const DesktopV3ModelAvailabilitySchema = z.strictObject({
  workload: DesktopV3WorkloadKeySchema,
  state: z
    .enum(['eligible', 'disabled', 'pinned', 'legacy', 'unavailable', 'unsupported', 'pro-gpu-required'])
    .meta({ id: 'DesktopV3ModelAvailabilityState' }),
  modelNames: z.array(z.string().min(1).max(512)).max(32),
  modelKeys: z.array(z.string().regex(v3ModelKeyPattern)).max(32),
  profiles: z.array(z.record(z.string(), z.unknown())).max(32).optional(),
  concurrency: z.number().int().min(1).optional(),
  affinityMode: DesktopAffinityModeSchema.optional(),
  proGpuPackRequired: z.boolean().optional(),
  reason: DesktopV3ModelAvailabilityReasonSchema.optional(),
  requiredMemoryBytes: z.number().int().min(0).optional(),
  deviceMemoryBytes: z.number().int().min(0).optional(),
  deviceTotalMemoryBytes: z.number().int().min(0).optional(),
});
export type DesktopV3ModelAvailability = z.infer<typeof DesktopV3ModelAvailabilitySchema>;

export class DesktopModelInventoryDto extends createZodDto(
  z.strictObject({
    protocolVersion: z.number().int().min(1).max(2),
    v3ProtocolVersion: z.number().int().min(3).max(3).optional(),
    provider: z.enum(V1_PROVIDERS),
    v3Provider: z.string().optional(),
    runtimeSourceRevision: DesktopModelInventoryRequestSchema.shape.runtimeSourceRevision,
    workloads: z
      .array(entry)
      .length(4)
      .refine((items) => new Set(items.map((item) => item.workload)).size === 4),
    v3Workloads: z.array(DesktopV3ModelAvailabilitySchema).max(32).optional(),
  }),
) {}
