import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { DesktopHardwareProfileSchema, DesktopSleepStateSchema } from 'src/utils/desktop-gpu-policy.js';

export const DesktopReadyModelsSchema = z.strictObject({
  modelKeys: z.array(z.string().min(1).max(256)).max(128),
  protocolVersion: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
  hardwareProfile: DesktopHardwareProfileSchema.optional(),
  sleepState: DesktopSleepStateSchema.optional(),
});
export const DesktopClaimRequestSchema = z.strictObject({
  modelKeys: z.array(z.string().min(1).max(256)).max(128),
  protocolVersion: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
  waitMs: z.number().int().min(0).max(20_000).default(20_000),
  /**
   * Asks to be told when a requested model was withdrawn from this computer: the claim then answers
   * 409 `desktop_qualification_hold` at once. Without it a claim answers as it always has.
   */
  reportWithdrawn: z.boolean().optional(),
  /**
   * How many more tasks this desktop can take now. With it a desktop may hold several leases: each claim
   * returns one new lease (never one it already holds), while it holds fewer tasks of that kind of work than
   * the queue's Jobs setting. Without it a desktop holds one lease, as it always has.
   */
  slots: z.number().int().min(1).max(64).optional(),
  /**
   * Maximum number of tasks to claim in a single round-trip (batch claim). Defaults to 1.
   */
  maxTasks: z.number().int().min(1).max(16).optional(),
  /**
   * When positive, tasks whose input payload is at most this many bytes are returned inline as `inputBase64`,
   * eliminating the separate `GET /tasks/:id/input` round-trip.
   */
  inlineInputMaxBytes: z
    .number()
    .int()
    .min(0)
    .max(2 * 1024 * 1024)
    .optional(),
});
export const DesktopHeartbeatSchema = z.strictObject({ id: z.uuid() });
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const DesktopResultSchema = z.strictObject({
  result: z.record(z.string(), z.json()),
  resultKind: z.enum(['json', 'binary-base64', 'artifact-upload']).meta({ id: 'DesktopResultKind' }).optional(),
  resultSha256: digest.optional(),
  resultBytes: z
    .number()
    .int()
    .min(0)
    .max(512 * 1024 * 1024)
    .optional(),
  artifactId: z.uuid().optional(),
});
export const DesktopFailureSchema = z.strictObject({
  code: z
    .enum(['inference-failed', 'input-invalid', 'model-unavailable', 'cancelled', 'invalid-runtime-options'])
    .meta({ id: 'DesktopWorkerFailureCode' }),
});
export const DesktopEmptySchema = z.strictObject({});
export const DesktopRenewRequestSchema = z.strictObject({
  protocolVersion: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
  hardwareProfile: DesktopHardwareProfileSchema.optional(),
  sleepState: DesktopSleepStateSchema.optional(),
});
/** What Desktop sends to `POST desktop/worker/resume` (`ml_transport.rs` `resume`). */
export const DesktopResumeRequestSchema = z.strictObject({
  modelKeys: z.array(z.string().min(1).max(256)).max(128).optional(),
  protocolVersion: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
  hardwareProfile: DesktopHardwareProfileSchema.optional(),
  sleepState: DesktopSleepStateSchema.optional(),
});
/** Where work is queued for the models a desktop is ready for (`POST desktop/worker/pending`). */
export const DesktopPendingRequestSchema = z.strictObject({
  modelKeys: z.array(z.string().min(1).max(256)).min(1).max(128),
  protocolVersion: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
});

type DesktopSessionTelemetry = {
  protocolVersion?: 1 | 2 | 3;
  hardwareProfile?: z.infer<typeof DesktopHardwareProfileSchema>;
  sleepState?: z.infer<typeof DesktopSleepStateSchema>;
  /** The payload carried a hardware profile that failed validation; it was left out. */
  hardwareProfileRejected: boolean;
  /** Everything but the hardware profile matched the schema. */
  valid: boolean;
};

/**
 * Reads the telemetry a renew or resume carries. A bad hardware profile is dropped, so the one already
 * stored is kept, and on its own never makes the payload invalid.
 */
export const readDesktopSessionTelemetry = (
  schema: typeof DesktopRenewRequestSchema | typeof DesktopResumeRequestSchema,
  payload: string,
): DesktopSessionTelemetry => {
  let raw: unknown;
  try {
    raw = payload ? JSON.parse(payload) : {};
  } catch {
    return { hardwareProfileRejected: false, valid: false };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { hardwareProfileRejected: false, valid: false };
  const value = raw as Record<string, unknown>;
  const whole = schema.safeParse(value);
  if (whole.success) {
    const { protocolVersion, hardwareProfile, sleepState } = whole.data;
    return { protocolVersion, hardwareProfile, sleepState, hardwareProfileRejected: false, valid: true };
  }
  const hardwareProfileRejected = value.hardwareProfile !== undefined;
  const rest = schema.safeParse({ ...value, hardwareProfile: undefined });
  if (rest.success) {
    const { protocolVersion, sleepState } = rest.data;
    return { protocolVersion, sleepState, hardwareProfileRejected, valid: true };
  }
  // Something else is wrong too: keep each field that is valid on its own.
  const field = <T>(parser: z.ZodType<T>, input: unknown): T | undefined => {
    const parsed = parser.safeParse(input);
    return parsed.success ? parsed.data : undefined;
  };
  const hardwareProfile = field(schema.shape.hardwareProfile, value.hardwareProfile);
  return {
    protocolVersion: field(schema.shape.protocolVersion, value.protocolVersion),
    hardwareProfile,
    sleepState: field(schema.shape.sleepState, value.sleepState),
    hardwareProfileRejected: hardwareProfileRejected && hardwareProfile === undefined,
    valid: false,
  };
};

export class DesktopWorkerTaskDto extends createZodDto(
  z.object({
    id: z.uuid(),
    taskId: z.uuid(),
    deviceId: z.uuid(),
    sessionId: z.uuid(),
    authorizationEpoch: z.number().int().positive(),
    generation: z.number().int().positive(),
    qualificationId: z.uuidv4(),
    qualificationExpiresAt: z.iso.datetime(),
    modelKey: z.string().min(1).max(256),
    configJson: z.string().max(64 * 1024),
    configSha256: digest,
    inputSha256: digest,
    inputKind: z.enum(['text', 'image']).meta({ id: 'DesktopInputKind' }),
    maxInputBytes: z
      .number()
      .int()
      .positive()
      .max(16 * 1024 * 1024),
    expiresAt: z.iso.datetime(),
    executionDeadline: z.iso.datetime(),
    inputBase64: z.string().optional(),
    protocolVersion: z.number().int().min(1).max(3).optional(),
    priority: z.number().int().min(0).max(100).optional(),
    runtimeOptions: z.record(z.string(), z.unknown()).optional(),
    inputGrant: z
      .object({
        kind: z.literal('media-grant').meta({ id: 'DesktopTaskInputGrantKind' }),
        fileSha256: digest,
        bytes: z.number().int().min(0),
        mimeType: z.string().min(1).max(128),
        expiresAt: z.iso.datetime(),
      })
      .optional(),
  }),
) {}
export class DesktopWorkerClaimDto extends createZodDto(
  z.object({
    task: DesktopWorkerTaskDto.schema.nullable(),
    tasks: z.array(DesktopWorkerTaskDto.schema).optional(),
  }),
) {}
export class DesktopWorkerReadyDto extends createZodDto(
  z.object({
    accepted: z.boolean(),
    modelKeys: z.array(z.string()),
  }),
) {}
export class DesktopWorkerPendingDto extends createZodDto(
  z.object({
    /** For each requested key the worker is ready for: how many tasks it could lease now (at most 1000). */
    pending: z.record(z.string(), z.number().int().min(0).max(1000)),
  }),
) {}
export class DesktopWorkerAckDto extends createZodDto(z.object({ accepted: z.boolean() })) {}

export class DesktopWorkerHeartbeatDto extends createZodDto(
  z.object({ accepted: z.boolean(), expiresAt: z.iso.datetime().nullable() }),
) {}
