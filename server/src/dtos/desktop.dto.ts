import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import {
  DesktopAffinityConfigSchema,
  DesktopCategorySwitchesSchema,
  DesktopHardwareProfileSchema,
  DesktopV3WorkloadKeySchema,
} from 'src/utils/desktop-gpu-policy.js';

export const DesktopModeSchema = z.enum(['local-server', 'client-worker']).meta({ id: 'DesktopMode' });
export const DesktopPlatformSchema = z.enum(['macos', 'windows', 'linux']).meta({ id: 'DesktopPlatform' });
const DesktopArchitectureSchema = z.enum(['arm64', 'x86_64']).meta({ id: 'DesktopArchitecture' });
export const DesktopDeviceStateSchema = z
  .enum(['awaiting-approval', 'preparing', 'paused', 'revoked'])
  .meta({ id: 'DesktopDeviceState' });
const base64Bytes = (bytes: number) =>
  z.string().refine((value) => {
    const decoded = Buffer.from(value, 'base64');
    return decoded.length === bytes && decoded.toString('base64') === value;
  }, 'Invalid canonical base64');

export const DesktopDeviceCapabilitySchema = z
  .enum(['ml', 'transcode', 'render'])
  .meta({ id: 'DesktopDeviceCapability' });

export const DesktopEnrollmentSchema = z.strictObject({
  protocolVersion: z.number().int().min(1).max(3),
  installationId: z.uuidv4(),
  requestId: z.uuidv4(),
  publicKey: base64Bytes(32),
  name: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(/^[^\p{Cc}\p{Cf}]+$/u),
  platform: DesktopPlatformSchema,
  architecture: DesktopArchitectureSchema,
  mode: DesktopModeSchema,
  timestamp: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  signature: base64Bytes(64),
  hardwareProfile: DesktopHardwareProfileSchema.optional(),
  capabilities: z.array(DesktopDeviceCapabilitySchema).max(8).optional(),
});
export class DesktopEnrollmentDto extends createZodDto(DesktopEnrollmentSchema) {}
export class DesktopDeviceDto extends createZodDto(
  z.object({
    id: z.uuid(),
    installationId: z.uuidv4(),
    name: z.string(),
    platform: DesktopPlatformSchema,
    architecture: DesktopArchitectureSchema,
    mode: DesktopModeSchema,
    state: DesktopDeviceStateSchema,
    createdAt: z.iso.datetime(),
    revokedAt: z.iso.datetime().nullable(),
    routeEffects: z.object({
      changed: z.array(z.string()),
      preserved: z.literal('all').meta({ id: 'DesktopRoutePreservation' }),
    }),
  }),
) {}
export class DesktopCapabilitiesDto extends createZodDto(
  z.object({
    protocolVersion: z.number().int().min(1).max(1),
    serverId: z.string(),
    features: z.object({
      enrollment: z.literal(true),
      worker: z.literal(false),
      workerSession: z.literal(true),
      workerAutoSetup: z.literal(true),
      workerWithdrawalNotice: z.literal(true),
      workerConcurrentLeases: z.literal(true),
      sources: z.literal(false),
      nativeHost: z.literal(false),
      workerProtocolV3: z.boolean().optional(),
      renderAdmission: z.boolean().optional(),
      hardwareTranscode: z.boolean().optional(),
      // Read by every installed desktop, so a job some do not know (`object-removal`) is not named here.
      supportedWorkloads: z.array(DesktopV3WorkloadKeySchema.exclude(['object-removal'])).optional(),
    }),
    enrollmentPolicy: z.enum(['administrators', 'account-approved']).meta({ id: 'DesktopEnrollmentPolicy' }),
  }),
) {}

export class DesktopCategorySwitchesDto extends createZodDto(
  DesktopCategorySwitchesSchema.meta({ id: 'DesktopCategorySwitchesDto' }),
) {}

export class DesktopAffinityConfigDto extends createZodDto(
  DesktopAffinityConfigSchema.meta({ id: 'DesktopAffinityConfigDto' }),
) {}

export class DesktopAffinityUpdateDto extends createZodDto(
  DesktopAffinityConfigSchema.partial().meta({ id: 'DesktopAffinityUpdateDto' }),
) {}

/** FL-1484: whether a computer works on everyone's photos at home, not only those of the account signed in on it. */
export class DesktopHouseholdDto extends createZodDto(
  z
    .strictObject({ enabled: z.boolean().describe("Works on everyone's photos at home") })
    .meta({ id: 'DesktopHouseholdDto' }),
) {}

export class DesktopTranscodeSettingsDto extends createZodDto(
  z
    .strictObject({
      enabled: z.boolean().describe('Makes playback copies of videos on this computer'),
      everyone: z
        .boolean()
        .describe("Also takes other people's videos. Needs enabled, and a computer that works on everyone's photos"),
    })
    .meta({ id: 'DesktopTranscodeSettingsDto' }),
) {}

/** A fixed, language-independent proof binds enrollment to this server and authenticated account. */
export const enrollmentMessage = (serverId: string, accountId: string, dto: DesktopEnrollmentDto): string =>
  [
    'frameleaf-desktop/enroll/v1',
    serverId,
    accountId,
    dto.installationId,
    dto.requestId,
    String(dto.timestamp),
    dto.publicKey,
    dto.name,
    dto.platform,
    dto.architecture,
    dto.mode,
  ].join('\n');
