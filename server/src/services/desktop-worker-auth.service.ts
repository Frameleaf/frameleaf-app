import { ForbiddenException, Injectable, Optional, UnauthorizedException } from '@nestjs/common';
import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { DesktopRenewRequestSchema, readDesktopSessionTelemetry } from 'src/dtos/desktop-worker-job.dto.js';
import {
  DesktopSessionDto,
  DesktopSessionRequestDto,
  DesktopSessionRequestSchema,
  type DesktopWorkerProof,
  DesktopWorkerProofSchema,
  desktopSessionMessage,
  desktopWorkerMessage,
} from 'src/dtos/desktop-worker.dto.js';
import { SystemMetadataKey } from 'src/enum.js';
import { DesktopMlRepository } from 'src/repositories/desktop-ml.repository.js';
import { DesktopWorkerGrant, DesktopWorkerRepository } from 'src/repositories/desktop-worker.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import {
  DESKTOP_TELEMETRY_METADATA_KEY,
  type DesktopHardwareProfile,
  mergeDesktopWorkloadRates,
} from 'src/utils/desktop-gpu-policy.js';
import { logDesktopRefusals } from 'src/utils/desktop-refusal-log.js';
import { stableServerId } from 'src/utils/frameleaf-server-identity.js';

const invalid = () => new UnauthorizedException('desktop_worker_credential_invalid');
/**
 * The request's timestamp is more than two minutes from this server's clock. Its own name, so a desktop
 * with a wrong clock is told about the clock and not that the computer is refused.
 */
const expired = () => new UnauthorizedException('desktop_proof_expired');
const MAX_CLOCK_SKEW_MS = 120_000;
/** The worker session a request proof names, for a log line; unverified, and undefined when unreadable. */
export const proofSessionId = (header: string | undefined): string | undefined => {
  try {
    return DesktopWorkerProofSchema.parse(JSON.parse(Buffer.from(header ?? '', 'base64').toString('utf8'))).sessionId;
  } catch {
    return undefined;
  }
};
/** The request sequence a proof names; callers must authenticate the proof before trusting it. */
export const proofSequence = (header: string | undefined): number | undefined => {
  try {
    return DesktopWorkerProofSchema.parse(JSON.parse(Buffer.from(header ?? '', 'base64').toString('utf8'))).sequence;
  } catch {
    return undefined;
  }
};
/** Desktop AI processing is off for this account: the same refusal on every endpoint. */
const policyRequired = () => new ForbiddenException('desktop_pool_policy_required');
const hash = (value: string) => createHash('sha256').update(value).digest();
const validSignature = (publicKey: string, message: string, signature: string): boolean => {
  try {
    const key = createPublicKey({
      key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(publicKey, 'base64')]),
      format: 'der',
      type: 'spki',
    });
    return verify(null, Buffer.from(message), key, Buffer.from(signature, 'base64'));
  } catch {
    return false;
  }
};

@Injectable()
export class DesktopWorkerAuthService {
  private logger = LoggingRepository.create(DesktopWorkerAuthService.name);
  private cachedServerId?: string;

  constructor(
    private repository: DesktopWorkerRepository,
    private systemMetadataRepository: SystemMetadataRepository,
    @Optional() private desktopMlRepository?: DesktopMlRepository,
    @Optional() private jobRepository?: JobRepository,
  ) {}

  private async serverId(): Promise<string> {
    if (this.cachedServerId) return this.cachedServerId;
    const value = await stableServerId({ systemMetadataRepository: this.systemMetadataRepository });
    this.cachedServerId = value;
    return value;
  }

  issue(auth: AuthDto, input: DesktopSessionRequestDto): Promise<DesktopSessionDto> {
    return logDesktopRefusals(
      this.logger,
      'session',
      () => `account ${auth.user?.id}, device ${input?.deviceId}`,
      async () => {
        if (!auth.session || auth.apiKey || auth.sharedLink || auth.system)
          throw new ForbiddenException('desktop_worker_photo_session_required');
        const request = DesktopSessionRequestSchema.parse(input);
        // Who is asking is settled first: only a request signed by this account's own computer is told that
        // Desktop AI processing is off for the account, as on the signed endpoints.
        const identity = await this.repository.identity(auth.user.id, request.deviceId);
        const serverId = await this.serverId();
        if (!identity) throw invalid();
        if (Math.abs(Date.now() - request.timestamp) > MAX_CLOCK_SKEW_MS) throw expired();
        if (
          !validSignature(identity.publicKey, desktopSessionMessage(serverId, auth.user.id, request), request.signature)
        )
          throw invalid();
        if (!(await this.repository.allowed(auth.user.id))) throw policyRequired();
        const device = await this.repository.device(auth.user.id, request.deviceId);
        if (!device) throw invalid();
        const token = randomBytes(32).toString('hex');
        const session = await this.repository.issue({
          deviceId: device.id,
          authorizationEpoch: device.authorizationEpoch,
          photoSessionId: auth.session.id,
          tokenHash: hash(token),
          modelKeys: [],
        });
        if (!session) throw invalid();
        const protocolVersion = request.protocolVersion ?? 1;
        await this.recordSessionTelemetry(device.id, protocolVersion, request.hardwareProfile);
        if ((request.hardwareProfile?.sleepState ?? 'awake') === 'awake') {
          this.wakeWorkQueue();
        }
        return this.response(session, token, protocolVersion);
      },
    );
  }

  async authenticate(
    authorization: string | undefined,
    header: string | undefined,
    operation: string,
    payload: string,
  ): Promise<DesktopWorkerGrant> {
    const token = this.token(authorization);
    if (typeof header !== 'string' || header.length > 2048 || Buffer.byteLength(payload) > 12 * 1024 * 1024)
      throw invalid();
    const bytes = Buffer.from(header, 'base64');
    if (bytes.toString('base64') !== header) throw invalid();
    let proof: DesktopWorkerProof;
    try {
      proof = DesktopWorkerProofSchema.parse(JSON.parse(bytes.toString('utf8')));
    } catch {
      throw invalid();
    }
    if (Math.abs(Date.now() - proof.timestamp) > MAX_CLOCK_SKEW_MS) throw expired();
    const tokenHash = hash(token);
    const live = await this.repository.session(proof.sessionId, tokenHash);
    // A session whose account turned Desktop AI processing off is told so, once its proof has been checked.
    const off = live ? undefined : await this.repository.policyOff(proof.sessionId, tokenHash);
    const session = live ?? off;
    if (!session) throw invalid();
    const serverId = await this.serverId();
    if (
      !validSignature(
        session.publicKey,
        desktopWorkerMessage(serverId, session.authorizationEpoch, token, proof, operation, payload),
        proof.signature,
      )
    )
      throw invalid();
    if (off) throw policyRequired();
    const knownGrant =
      live && typeof live.id === 'string' && typeof live.deviceId === 'string' && Buffer.isBuffer(live.tokenHash)
        ? {
            sessionId: live.id,
            deviceId: live.deviceId,
            authorizationEpoch: live.authorizationEpoch,
            credentialHash: Buffer.from(live.tokenHash),
          }
        : undefined;
    const grant = await this.repository.consume(proof.sessionId, tokenHash, proof.sequence, knownGrant);
    if (!grant) throw invalid();
    return grant;
  }

  async renew(
    authorization: string | undefined,
    header: string | undefined,
    payload: string,
  ): Promise<DesktopSessionDto> {
    const { session, deviceId } = await this.renewWithGrant(authorization, header, payload);
    void deviceId;
    return session;
  }

  async renewWithGrant(
    authorization: string | undefined,
    header: string | undefined,
    payload: string,
  ): Promise<{ session: DesktopSessionDto; deviceId: string }> {
    const grant = await this.authenticate(authorization, header, 'renew', payload);
    const parsedPayload = readDesktopSessionTelemetry(DesktopRenewRequestSchema, payload);
    if (parsedPayload.hardwareProfileRejected) {
      this.logger.warn(`Ignoring an invalid hardware profile from device ${grant.deviceId} on renew`);
    }
    const token = randomBytes(32).toString('hex');
    const session = await this.repository.rotate(grant, hash(this.token(authorization)), hash(token));
    if (!session) throw invalid();
    if (parsedPayload.hardwareProfile || parsedPayload.protocolVersion || parsedPayload.sleepState) {
      await this.recordSessionTelemetry(
        grant.deviceId,
        parsedPayload.protocolVersion,
        parsedPayload.hardwareProfile,
        parsedPayload.sleepState,
      );
    }
    if ((parsedPayload.sleepState ?? parsedPayload.hardwareProfile?.sleepState ?? 'awake') === 'awake') {
      this.wakeWorkQueue();
    }
    return {
      session: this.response(session, token, parsedPayload.protocolVersion),
      deviceId: grant.deviceId,
    };
  }

  private wakeWorkQueue(): void {
    this.desktopMlRepository?.notifyWork?.();
    void this.jobRepository?.wakeDestinationDeferrals?.().catch(() => {});
  }

  private async recordSessionTelemetry(
    deviceId: string,
    protocolVersion?: number,
    hardwareProfile?: DesktopHardwareProfile,
    sleepStateOverride?: 'awake' | 'paused' | 'sleeping' | 'offline',
  ): Promise<void> {
    const sleepState = sleepStateOverride ?? hardwareProfile?.sleepState ?? 'awake';
    const sleepingSince = sleepState === 'sleeping' || sleepState === 'offline' ? new Date().toISOString() : null;
    const workloadRates = mergeDesktopWorkloadRates(hardwareProfile?.workloadRates);
    const patch = {
      ...(protocolVersion !== undefined ? { protocolVersion } : {}),
      ...(hardwareProfile ? { hardwareProfile } : {}),
      ...(Object.keys(workloadRates).length > 0 ? { workloadRates } : {}),
      sleepState,
      sleepingSince,
      updatedAt: new Date().toISOString(),
    };
    if (typeof this.systemMetadataRepository?.mergeEntry === 'function') {
      const merged = await this.systemMetadataRepository
        .mergeEntry(DESKTOP_TELEMETRY_METADATA_KEY as SystemMetadataKey, 'devices', deviceId, patch)
        .catch(() => false);
      if (merged) return;
    }
    const existing =
      typeof this.systemMetadataRepository?.get === 'function'
        ? ((
            (await this.systemMetadataRepository
              .get(DESKTOP_TELEMETRY_METADATA_KEY as SystemMetadataKey)
              .catch(() => null)) as { devices?: Record<string, Record<string, unknown>> } | null
          )?.devices?.[deviceId] ?? {})
        : {};
    await this.systemMetadataRepository?.setEntry?.(
      DESKTOP_TELEMETRY_METADATA_KEY as SystemMetadataKey,
      'devices',
      deviceId,
      {
        protocolVersion: 1,
        ...existing,
        ...patch,
      },
    );
  }

  private token(authorization: string | undefined): string {
    const match = typeof authorization === 'string' ? /^Bearer ([a-f0-9]{64})$/u.exec(authorization) : null;
    if (!match) throw invalid();
    return match[1];
  }

  private response(
    session: { id: string; authorizationEpoch: number; expiresAt: Date; modelKeys: string[] },
    token: string,
    protocolVersion?: number,
  ): DesktopSessionDto {
    return {
      sessionId: session.id,
      workerToken: token,
      authorizationEpoch: session.authorizationEpoch,
      expiresAt: new Date(session.expiresAt).toISOString(),
      scopes: ['library-inference'],
      modelKeys: session.modelKeys,
      ...(protocolVersion ? { protocolVersion } : {}),
    };
  }
}
