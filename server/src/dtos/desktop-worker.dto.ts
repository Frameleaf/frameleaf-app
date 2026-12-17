import { createZodDto } from 'nestjs-zod';
import { createHash } from 'node:crypto';
import z from 'zod';
import { DesktopDeviceCapabilitySchema } from 'src/dtos/desktop.dto.js';
import { MediaOperationKindSchema } from 'src/enum.js';
import { DesktopHardwareProfileSchema } from 'src/utils/desktop-gpu-policy.js';

const signature = z
  .string()
  .length(88)
  .refine((value) => {
    const bytes = Buffer.from(value, 'base64');
    return bytes.length === 64 && bytes.toString('base64') === value;
  });
const timestamp = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const DesktopSessionRequestSchema = z.strictObject({
  deviceId: z.uuid(),
  requestId: z.uuidv4(),
  timestamp,
  signature,
  protocolVersion: z.number().int().min(1).max(3).optional(),
  hardwareProfile: DesktopHardwareProfileSchema.optional(),
  capabilities: z.array(DesktopDeviceCapabilitySchema).max(8).optional(),
});
export class DesktopSessionRequestDto extends createZodDto(DesktopSessionRequestSchema) {}
export class DesktopSessionDto extends createZodDto(
  z.object({
    sessionId: z.uuid(),
    workerToken: z.string().regex(/^[a-f0-9]{64}$/),
    authorizationEpoch: z.number().int().positive(),
    expiresAt: z.iso.datetime(),
    scopes: z.array(z.enum(['library-inference']).meta({ id: 'DesktopWorkerScope' })),
    modelKeys: z.array(z.string()),
    protocolVersion: z.number().int().min(1).max(3).optional(),
  }),
) {}
export const DesktopWorkerProofSchema = z.strictObject({
  sessionId: z.uuid(),
  sequence: z.number().int().min(1).max(2_147_483_647),
  timestamp,
  signature,
});
export type DesktopWorkerProof = z.infer<typeof DesktopWorkerProofSchema>;
export class DesktopWorkerPayloadDto extends createZodDto(
  z.strictObject({ payload: z.string().max(12 * 1024 * 1024) }),
) {}
export class DesktopRenderAdmissionResponseDto extends createZodDto(
  z.object({
    renderWorkerId: z.uuid(),
    enrollmentSecret: z.string().min(1),
    destination: z.literal('lan'),
    kinds: z.array(MediaOperationKindSchema),
  }),
) {}
export class DesktopArtifactUploadQueryDto extends createZodDto(
  z.object({
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    bytes: z.coerce
      .number()
      .int()
      .min(1)
      .max(512 * 1024 * 1024),
    artifactId: z.uuid().optional(),
  }),
) {}
export class DesktopArtifactUploadResponseDto extends createZodDto(
  z.object({
    accepted: z.literal(true),
    artifactId: z.uuid(),
    sequence: z.number().int().min(0),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    bytes: z.number().int().min(1),
  }),
) {}
export const desktopSessionMessage = (serverId: string, accountId: string, request: DesktopSessionRequestDto): string =>
  [
    'frameleaf-desktop/session/v1',
    serverId,
    accountId,
    request.deviceId,
    request.requestId,
    String(request.timestamp),
  ].join('\n');
export const desktopWorkerMessage = (
  serverId: string,
  epoch: number,
  token: string,
  proof: DesktopWorkerProof,
  operation: string,
  payload: string,
): string =>
  [
    'frameleaf-desktop/request/v1',
    serverId,
    proof.sessionId,
    String(epoch),
    String(proof.sequence),
    String(proof.timestamp),
    operation,
    createHash('sha256').update(payload).digest('hex'),
    createHash('sha256').update(token).digest('hex'),
  ].join('\n');
