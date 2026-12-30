import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { type Transaction, sql } from 'kysely';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import z from 'zod';
import type { DB } from 'src/schema/index.js';
import {
  DesktopClaimRequestSchema,
  DesktopFailureSchema,
  DesktopHeartbeatSchema,
  DesktopPendingRequestSchema,
  DesktopReadyModelsSchema,
  DesktopRenewRequestSchema,
  DesktopResultSchema,
  DesktopResumeRequestSchema,
  DesktopWorkerAckDto,
  DesktopWorkerClaimDto,
  DesktopWorkerHeartbeatDto,
  DesktopWorkerPendingDto,
  DesktopWorkerReadyDto,
  readDesktopSessionTelemetry,
} from 'src/dtos/desktop-worker-job.dto.js';
import {
  DesktopArtifactUploadQueryDto,
  DesktopArtifactUploadResponseDto,
  DesktopRenderAdmissionResponseDto,
  DesktopSessionDto,
} from 'src/dtos/desktop-worker.dto.js';
import { MediaOperationDestination, MediaOperationKind, RenderWorkerAuditEvent, SystemMetadataKey } from 'src/enum.js';
import { DesktopClipIndexRepository } from 'src/repositories/desktop-clip-index.repository.js';
import { DesktopMlRepository } from 'src/repositories/desktop-ml.repository.js';
import { type DesktopWorkerGrant, DesktopWorkerRepository } from 'src/repositories/desktop-worker.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { RenderWorkerRepository } from 'src/repositories/render-worker.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { DesktopMlService, type DesktopTaskInputPayload } from 'src/services/desktop-ml.service.js';
import { DesktopWorkerAuthService, proofSequence, proofSessionId } from 'src/services/desktop-worker-auth.service.js';
import { isPairedDesktopRenderWorker, pairedDesktopRenderWorkerApproval } from 'src/utils/bundled-render-worker.js';
import {
  DESKTOP_ARTIFACT_METADATA_KEY,
  DESKTOP_RENDER_LINK_METADATA_KEY,
  DESKTOP_TELEMETRY_METADATA_KEY,
  type DesktopHardwareProfile,
  DesktopHardwareProfileSchema,
  type DesktopMemoryBudget,
  type DesktopSleepState,
  computeDesktopMemoryBudget,
  desktopDurationMsToPerHour,
  mergeDesktopWorkloadRates,
  stripDesktopV3ConfigEnvelope,
} from 'src/utils/desktop-gpu-policy.js';
import { type DesktopV3ModelProfile, loadDesktopV3ModelProfilesByKey } from 'src/utils/desktop-model-catalogue.js';
import { logDesktopNotAccepted, logDesktopRefusals } from 'src/utils/desktop-refusal-log.js';
import { assertDesktopResult } from 'src/utils/desktop-result.js';
import { DESKTOP_CANCELS_BEFORE_FAILURE, DESKTOP_FAILURES_BEFORE_WITHDRAWAL } from 'src/utils/desktop-worker-timing.js';
import { canonicalJson } from 'src/utils/object.js';
import { STUDIO_ENGINE_REVISION } from 'src/utils/studio-commands.generated.js';

/** The Studio engine the desktop's renderer was built from; other fields are for older servers. */
const DesktopRenderAdmissionSchema = z.object({ studioEngine: z.string().optional() });

const parse = <T>(schema: z.ZodType<T>, payload: string, maxBytes = 4 * 1024 * 1024): T => {
  try {
    if (Buffer.byteLength(payload) > maxBytes) throw new Error('desktop_payload_too_large');
    return schema.parse(JSON.parse(payload));
  } catch {
    throw new BadRequestException('desktop_worker_payload_invalid');
  }
};

/**
 * What the input authority throws when the lease can no longer be served: the job ended, or the photo,
 * destination, model, settings, index or approval behind it changed while the desktop was asking. Anything
 * else it throws is a server fault and stays a 500.
 */
const LEASE_LOST = new Set([
  'desktop_input_owner_changed',
  'desktop_pool_destination_changed',
  'desktop_pool_profile_changed',
  'desktop_pool_config_changed',
  'desktop_pool_model_unavailable',
  'desktop_pool_policy_changed',
  'desktop_pool_queue_changed',
  'desktop_clip_index_changed',
  'desktop_clip_profile_unavailable',
  'Asset inputs changed before publication',
]);

@Injectable()
export class DesktopWorkerService {
  private logger = LoggingRepository.create(DesktopWorkerService.name);
  private wakeListeners = new Set<(deviceId: string) => Promise<void> | void>();
  private observedRates = new Map<
    string,
    { lastFlushedAt: number; entries: Map<string, { emaMs: number; samples: number }> }
  >();

  /** The catalogue's profiles for `modelKey`; empty when the catalogue cannot be read (isolated unit tests). */
  private catalogueProfiles(modelKey: string): readonly DesktopV3ModelProfile[] {
    try {
      return loadDesktopV3ModelProfilesByKey().get(modelKey) ?? [];
    } catch {
      return [];
    }
  }

  /**
   * Whether a model fits this computer's static hardware spec. Each catalogue profile is measured against
   * the budget for its own provider, as `/worker/models` does; the key fits when any of them does. A key
   * the catalogue does not know, or a computer with no usable spec, is never refused here.
   */
  private fitsMemory(
    modelKey: string,
    hardwareProfile: DesktopHardwareProfile | null,
    budgets: Map<string, DesktopMemoryBudget | null>,
  ): { fits: true } | { fits: false; requiredBytes: number; usableBytes: number } {
    const profiles = this.catalogueProfiles(modelKey);
    if (!hardwareProfile || profiles.length === 0) return { fits: true };
    let smallestShortfall: { requiredBytes: number; usableBytes: number } | undefined;
    for (const profile of profiles) {
      const provider = profile.spec.provider;
      if (!budgets.has(provider)) budgets.set(provider, computeDesktopMemoryBudget(hardwareProfile, provider));
      const budget = budgets.get(provider);
      if (!budget || profile.spec.minMemoryBytes <= budget.usableBytes) return { fits: true };
      if (!smallestShortfall || profile.spec.minMemoryBytes < smallestShortfall.requiredBytes) {
        smallestShortfall = { requiredBytes: profile.spec.minMemoryBytes, usableBytes: budget.usableBytes };
      }
    }
    return { fits: false, ...smallestShortfall! };
  }

  private async resolveDeviceHardwareProfile(
    deviceId: string,
    provided?: DesktopHardwareProfile,
  ): Promise<DesktopHardwareProfile | null> {
    if (provided) return provided;
    if (!this.systemMetadataRepository || typeof this.systemMetadataRepository.get !== 'function') return null;
    try {
      const raw = (await this.systemMetadataRepository.get(DESKTOP_TELEMETRY_METADATA_KEY as SystemMetadataKey)) as {
        devices?: Record<string, { hardwareProfile?: unknown }>;
      } | null;
      const parsed = raw?.devices?.[deviceId]?.hardwareProfile
        ? DesktopHardwareProfileSchema.safeParse(raw.devices[deviceId].hardwareProfile)
        : undefined;
      return parsed?.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  constructor(
    private auth: DesktopWorkerAuthService,
    private broker: DesktopMlRepository,
    private sessions: DesktopWorkerRepository,
    private authority: DesktopMlService,
    @Optional() private clipIndex?: DesktopClipIndexRepository,
    @Optional() private systemMetadataRepository?: SystemMetadataRepository,
    @Optional() private jobs?: JobRepository,
    @Optional() private renderWorkers?: RenderWorkerRepository,
  ) {}

  onDesktopWake(listener: (deviceId: string) => Promise<void> | void): () => void {
    this.wakeListeners.add(listener);
    return () => this.wakeListeners.delete(listener);
  }

  private async notifyDesktopAwake(deviceId: string) {
    if (typeof this.broker.notifyWork === 'function') {
      this.broker.notifyWork();
    }
    if (this.jobs && typeof this.jobs.wakeDestinationDeferrals === 'function') {
      await this.jobs.wakeDestinationDeferrals().catch((error) => {
        this.logger.warn(`Failed waking destination-unavailable deferrals: ${error}`);
      });
    }
    for (const listener of this.wakeListeners) {
      await Promise.resolve(listener(deviceId)).catch((error) => {
        this.logger.warn(`Desktop wake listener error: ${error}`);
      });
    }
    if (this.jobs && typeof this.jobs.queue === 'function') {
      await this.queuePendingDescriptionDraftUpgrades();
    }
  }

  private async queuePendingDescriptionDraftUpgrades(): Promise<void> {
    if (!this.systemMetadataRepository?.get || !this.jobs?.queue) return;
    try {
      const stored = (await this.systemMetadataRepository.get(
        'frameleaf-desktop-draft-upgrades' as SystemMetadataKey,
      )) as { pending?: Record<string, { assetId?: string }> } | null;
      const pending = stored?.pending;
      if (!pending || typeof pending !== 'object') return;
      for (const [key, entry] of Object.entries(pending)) {
        const assetId = entry?.assetId ?? key;
        if (z.uuid().safeParse(assetId).success) {
          await this.jobs.queue({ name: 'ImageDescription' as never, data: { id: assetId } }).catch(() => {});
        }
      }
    } catch {
      // Best-effort cross-process wake trigger for draft description upgrades.
    }
  }

  private async recordDeviceState(
    deviceId: string,
    patch: { protocolVersion?: number; sleepState?: DesktopSleepState; hardwareProfile?: DesktopHardwareProfile },
  ) {
    if (!this.systemMetadataRepository) return;
    const sleepState = patch.sleepState ?? patch.hardwareProfile?.sleepState ?? 'awake';
    const sleepingSince = sleepState === 'sleeping' || sleepState === 'offline' ? new Date().toISOString() : null;
    const workloadRates = mergeDesktopWorkloadRates(patch.hardwareProfile?.workloadRates);
    const entryPatch = {
      ...(patch.protocolVersion !== undefined ? { protocolVersion: patch.protocolVersion } : {}),
      ...(patch.hardwareProfile !== undefined ? { hardwareProfile: patch.hardwareProfile } : {}),
      ...(Object.keys(workloadRates).length > 0 ? { workloadRates } : {}),
      sleepState,
      sleepingSince,
      updatedAt: new Date().toISOString(),
    };
    if (typeof this.systemMetadataRepository.mergeEntry === 'function') {
      const merged = await this.systemMetadataRepository
        .mergeEntry(DESKTOP_TELEMETRY_METADATA_KEY as SystemMetadataKey, 'devices', deviceId, entryPatch)
        .catch(() => false);
      if (merged) return;
    }
    if (!this.systemMetadataRepository.setEntry) return;
    const existing =
      typeof this.systemMetadataRepository.get === 'function'
        ? ((
            (await this.systemMetadataRepository
              .get(DESKTOP_TELEMETRY_METADATA_KEY as SystemMetadataKey)
              .catch(() => null)) as { devices?: Record<string, Record<string, unknown>> } | null
          )?.devices?.[deviceId] ?? {})
        : {};
    await this.systemMetadataRepository.setEntry(
      DESKTOP_TELEMETRY_METADATA_KEY as SystemMetadataKey,
      'devices',
      deviceId,
      {
        ...existing,
        ...entryPatch,
      },
    );
  }

  private async getProtocolVersion(deviceId: string): Promise<number> {
    if (!this.systemMetadataRepository) return 1;
    const raw = (await this.systemMetadataRepository.get(DESKTOP_TELEMETRY_METADATA_KEY as SystemMetadataKey)) as {
      devices?: Record<string, { protocolVersion?: number }>;
    } | null;
    return raw?.devices?.[deviceId]?.protocolVersion ?? 1;
  }

  /** Runs one endpoint; every refusal it gives is logged with the device and, when known, the model key. */
  private async logged<T>(
    step: string,
    authorization: string | undefined,
    proof: string | undefined,
    operation: string,
    payload: string,
    work: (grant: DesktopWorkerGrant, note: (detail: string) => void) => Promise<T>,
  ): Promise<T> {
    // Until the request is authenticated, the session its proof names (unverified) is all that is known.
    const session = proofSessionId(proof);
    let subject = session ? `unauthenticated, session ${session}` : 'unauthenticated';
    return logDesktopRefusals(
      this.logger,
      step,
      () => subject,
      async () => {
        const grant = await this.auth.authenticate(authorization, proof, operation, payload);
        subject = `device ${grant.deviceId}`;
        return work(grant, (detail) => (subject = `device ${grant.deviceId}, ${detail}`));
      },
    );
  }

  /** `attempt <id>` and the model key / task id behind it, for logs and artifact ownership. */
  private async attempt(
    grant: DesktopWorkerGrant,
    id: string,
  ): Promise<{ label: string; modelKey?: string; taskId?: string; inputKind?: 'image' | 'text'; createdAt?: Date }> {
    let modelKey: string | undefined;
    let taskId: string | undefined;
    let inputKind: 'image' | 'text' | undefined;
    let createdAt: Date | undefined;
    try {
      if (typeof this.broker.attemptTaskInfo === 'function') {
        const info = await this.broker.attemptTaskInfo(grant, id);
        modelKey = info?.modelKey;
        taskId = info?.taskId;
        inputKind = info?.inputKind;
        createdAt = info?.createdAt;
      } else {
        modelKey = await this.broker.attemptModelKey(grant, id);
      }
    } catch {
      // The log line goes without the model key; the refusal itself is unchanged.
    }
    return { label: `attempt ${id}${modelKey ? `, ${modelKey}` : ''}`, modelKey, taskId, inputKind, createdAt };
  }

  private async recordObservedTaskRate(
    deviceId: string,
    modelKey: string,
    inputKind: 'image' | 'text' | undefined,
    createdAt: Date | undefined,
  ): Promise<void> {
    if (!createdAt || !this.systemMetadataRepository) return;
    const elapsedMs = Date.now() - new Date(createdAt).getTime();
    if (desktopDurationMsToPerHour(elapsedMs) === null) return;
    if (!this.observedRates.has(deviceId) && this.observedRates.size >= 256) {
      const oldest = this.observedRates.keys().next().value;
      if (oldest !== undefined) this.observedRates.delete(oldest);
    }
    let state = this.observedRates.get(deviceId);
    if (!state) {
      state = { lastFlushedAt: 0, entries: new Map() };
      this.observedRates.set(deviceId, state);
    }
    const workload = modelKey.split(':', 1)[0];
    const skipAggregate = workload === 'clip' && inputKind === 'text';
    const keys = skipAggregate || !workload || workload === modelKey ? [modelKey] : [modelKey, workload];
    let hasNewKey = false;
    for (const key of keys) {
      const prev = state.entries.get(key);
      if (!prev) {
        if (state.entries.size >= 64) continue;
        state.entries.set(key, { emaMs: elapsedMs, samples: 1 });
        hasNewKey = true;
      } else {
        const samples = prev.samples + 1;
        const alpha = Math.max(0.25, 1 / samples);
        prev.emaMs = alpha * elapsedMs + (1 - alpha) * prev.emaMs;
        prev.samples = samples;
      }
    }
    const now = Date.now();
    if (!hasNewKey && now - state.lastFlushedAt < 30_000) return;
    state.lastFlushedAt = now;
    const observedWorkloadRates: Record<string, number> = {};
    for (const [key, entry] of state.entries) {
      const rate = desktopDurationMsToPerHour(entry.emaMs);
      if (rate !== null) observedWorkloadRates[key] = rate;
    }
    if (Object.keys(observedWorkloadRates).length === 0) return;
    try {
      const patch = { observedWorkloadRates, updatedAt: new Date().toISOString() };
      if (typeof this.systemMetadataRepository.mergeEntry === 'function') {
        const merged = await this.systemMetadataRepository
          .mergeEntry(DESKTOP_TELEMETRY_METADATA_KEY as SystemMetadataKey, 'devices', deviceId, patch)
          .catch(() => false);
        if (merged) return;
      }
      if (!this.systemMetadataRepository.setEntry) return;
      const existing =
        typeof this.systemMetadataRepository.get === 'function'
          ? ((
              (await this.systemMetadataRepository
                .get(DESKTOP_TELEMETRY_METADATA_KEY as SystemMetadataKey)
                .catch(() => null)) as { devices?: Record<string, Record<string, unknown>> } | null
            )?.devices?.[deviceId] ?? {})
          : {};
      await this.systemMetadataRepository.setEntry(
        DESKTOP_TELEMETRY_METADATA_KEY as SystemMetadataKey,
        'devices',
        deviceId,
        {
          ...existing,
          observedWorkloadRates: mergeDesktopWorkloadRates(existing.observedWorkloadRates, observedWorkloadRates),
          updatedAt: new Date().toISOString(),
        },
      );
    } catch {
      // Best-effort throughput tracking; never interfere with task completion.
    }
  }

  registerReady(
    authorization: string | undefined,
    proof: string | undefined,
    payload: string,
  ): Promise<DesktopWorkerReadyDto> {
    return this.logged('ready', authorization, proof, 'ready', payload, async (grant, note) => {
      const request = parse(DesktopReadyModelsSchema, payload);
      note(`models ${request.modelKeys.slice(0, 8).join(', ')}`);
      const hardwareProfile = await this.resolveDeviceHardwareProfile(grant.deviceId, request.hardwareProfile);
      const uniqueKeys = [...new Set(request.modelKeys)];
      // One read of the failure record for the whole request: which models are held back, and which
      // withdrawals have run out and can be cleared once the model is granted again.
      const holds =
        typeof this.broker.readyHolds === 'function'
          ? await this.broker.readyHolds(grant.deviceId, uniqueKeys)
          : { held: new Set<string>(), expired: new Set<string>() };
      const budgets = new Map<string, DesktopMemoryBudget | null>();
      const allowedKeys: string[] = [];
      for (const modelKey of uniqueKeys) {
        // Enforce active withdrawal cooldowns without blocking non-held models.
        if (holds.held.has(modelKey)) continue;
        // Static hardware-spec gate: never qualify a model whose memory requirement exceeds this device's spec.
        const memory = this.fitsMemory(modelKey, hardwareProfile, budgets);
        if (!memory.fits) {
          this.logger.warn(
            `Skipping ready model ${modelKey} for device ${grant.deviceId}: requires ${Math.round(memory.requiredBytes / 1024 ** 3)} GiB, device usable budget is ${Math.round(memory.usableBytes / 1024 ** 3)} GiB`,
          );
          continue;
        }
        allowedKeys.push(modelKey);
      }
      const clipIndex = this.clipIndex;
      const needsClipAdmission =
        clipIndex !== undefined &&
        typeof clipIndex.admit === 'function' &&
        allowedKeys.some((key) => key.startsWith('clip:'));
      const admitClipModels = needsClipAdmission
        ? async (tx: Transaction<DB>, keys: string[]): Promise<string[]> => {
            const committedKeys: string[] = [];
            const admittedSpaces = new Set<string>();
            const hasSql = typeof (tx as { executeQuery?: unknown })?.executeQuery === 'function';
            for (const modelKey of keys) {
              if (!modelKey.startsWith('clip:')) {
                committedKeys.push(modelKey);
                continue;
              }
              const space = clipIndex.spaceForModelKey(modelKey);
              if (!space) continue;
              if (
                typeof clipIndex.isClipModelConfigured === 'function' &&
                !(await clipIndex.isClipModelConfigured(modelKey, tx))
              ) {
                continue;
              }
              if (!admittedSpaces.has(space.spaceKey)) {
                if (hasSql) await sql`SAVEPOINT desktop_clip_admit`.execute(tx);
                try {
                  await clipIndex.admit(space.spaceKey, {
                    transaction: tx,
                    assertAuthority: () => Promise.resolve(),
                  });
                  if (hasSql) await sql`RELEASE SAVEPOINT desktop_clip_admit`.execute(tx);
                  admittedSpaces.add(space.spaceKey);
                } catch (error: unknown) {
                  const pgCode = (error as { code?: string })?.code;
                  if (pgCode === '40P01' || pgCode === '40001') {
                    throw error;
                  }
                  if (hasSql) await sql`ROLLBACK TO SAVEPOINT desktop_clip_admit`.execute(tx);
                  continue;
                }
              }
              committedKeys.push(modelKey);
            }
            return committedKeys;
          }
        : undefined;
      const sequence = proofSequence(proof);
      const granted = admitClipModels
        ? await this.sessions.registerReadyModels(grant, allowedKeys, sequence, admitClipModels)
        : sequence === undefined
          ? await this.sessions.registerReadyModels(grant, allowedKeys)
          : await this.sessions.registerReadyModels(grant, allowedKeys, sequence);
      if (!granted) throw new UnauthorizedException('desktop_worker_credential_invalid');
      // Clear only expired withdrawal markers for re-accepted models; keep non-withdrawn failure counts intact.
      const expiredGranted = granted.filter(
        (modelKey) => holds.expired.has(modelKey) && allowedKeys.includes(modelKey),
      );
      if (expiredGranted.length > 0 && typeof this.broker.clearExpiredWithdrawals === 'function') {
        await this.broker.clearExpiredWithdrawals(grant.deviceId, expiredGranted);
      }
      await this.recordDeviceState(grant.deviceId, {
        protocolVersion: request.protocolVersion,
        sleepState: request.sleepState ?? request.hardwareProfile?.sleepState ?? 'awake',
        hardwareProfile: request.hardwareProfile,
      });
      if ((request.sleepState ?? 'awake') === 'awake' && granted.length > 0) {
        await this.notifyDesktopAwake(grant.deviceId);
      }
      return { accepted: true, modelKeys: granted };
    });
  }

  resume(authorization: string | undefined, proof: string | undefined, payload: string): Promise<DesktopWorkerAckDto> {
    return this.logged('resume', authorization, proof, 'resume', payload, async (grant) => {
      const parsed = readDesktopSessionTelemetry(DesktopResumeRequestSchema, payload);
      if (parsed.hardwareProfileRejected) {
        this.logger.warn(`Ignoring an invalid hardware profile from device ${grant.deviceId} on resume`);
      }
      await this.recordDeviceState(grant.deviceId, {
        protocolVersion: parsed.protocolVersion,
        sleepState: 'awake',
        hardwareProfile: parsed.hardwareProfile,
      });
      await this.notifyDesktopAwake(grant.deviceId);
      return { accepted: true };
    });
  }

  /**
   * Where work is queued for the models this desktop is ready for, so it can choose which group of models
   * to load. Read-only: nothing is leased.
   */
  pending(
    authorization: string | undefined,
    proof: string | undefined,
    payload: string,
  ): Promise<DesktopWorkerPendingDto> {
    return this.logged('pending', authorization, proof, 'pending', payload, async (grant, note) => {
      const request = parse(DesktopPendingRequestSchema, payload);
      note(`models ${request.modelKeys.slice(0, 8).join(', ')}`);
      const pending = await this.broker.pendingCounts(grant, request.modelKeys, request.protocolVersion ?? 1);
      return { pending };
    });
  }

  async claim(
    authorization: string | undefined,
    proof: string | undefined,
    payload: string,
    signal: AbortSignal,
  ): Promise<DesktopWorkerClaimDto> {
    signal.throwIfAborted();
    return this.logged('claim', authorization, proof, 'claim', payload, async (grant, note) => {
      const request = parse(DesktopClaimRequestSchema, payload);
      if (request.modelKeys.length === 0) return { task: null };
      note(`models ${request.modelKeys.slice(0, 8).join(', ')}`);
      // A desktop that asks is told when one of these models was taken away from it for failing: it may
      // still believe it holds it, and would otherwise wait for work that will not come.
      if (request.reportWithdrawn) {
        const withdrawn = await this.broker.withdrawnModels(grant.deviceId, request.modelKeys);
        if (withdrawn.length > 0) {
          note(`withdrawn ${withdrawn.join(', ')}`);
          throw new ConflictException('desktop_qualification_hold');
        }
      }
      const maxTasks = request.maxTasks ?? 1;
      const inlineInputMaxBytes = request.inlineInputMaxBytes ?? 0;
      const protocolVersion = request.protocolVersion ?? 1;
      const useBatch = maxTasks > 1 || inlineInputMaxBytes > 0 || protocolVersion >= 3;
      const toTaskDto = (claim: NonNullable<Awaited<ReturnType<DesktopMlRepository['claim']>>>) => {
        const rawConfig =
          claim.task.config && typeof claim.task.config === 'object' && !Array.isArray(claim.task.config)
            ? (claim.task.config as Record<string, unknown>)
            : {};
        const rawGrant = rawConfig.inputGrant as
          | {
              kind?: unknown;
              fileSha256?: unknown;
              bytes?: unknown;
              mimeType?: unknown;
              expiresAt?: unknown;
            }
          | undefined;
        const safeGrant =
          rawGrant &&
          rawGrant.kind === 'media-grant' &&
          typeof rawGrant.fileSha256 === 'string' &&
          typeof rawGrant.bytes === 'number' &&
          typeof rawGrant.mimeType === 'string' &&
          typeof rawGrant.expiresAt === 'string'
            ? {
                kind: 'media-grant' as const,
                fileSha256: rawGrant.fileSha256,
                bytes: rawGrant.bytes,
                mimeType: rawGrant.mimeType,
                expiresAt: rawGrant.expiresAt,
              }
            : undefined;
        const priority = typeof rawConfig.priority === 'number' ? rawConfig.priority : undefined;
        const runtimeOptions =
          rawConfig.runtimeOptions &&
          typeof rawConfig.runtimeOptions === 'object' &&
          !Array.isArray(rawConfig.runtimeOptions)
            ? (rawConfig.runtimeOptions as Record<string, unknown>)
            : undefined;
        return {
          id: claim.attempt.id,
          taskId: claim.task.id,
          deviceId: grant.deviceId,
          sessionId: grant.sessionId,
          authorizationEpoch: grant.authorizationEpoch,
          generation: claim.attempt.generation,
          qualificationId: claim.qualificationId ?? claim.attempt.id,
          qualificationExpiresAt: (claim.qualificationExpiresAt ?? claim.attempt.expiresAt).toISOString(),
          // The key this desktop holds the model under (its own runtime revision's key for the same model).
          modelKey: claim.workerModelKey,
          configJson: canonicalJson(stripDesktopV3ConfigEnvelope(rawConfig)),
          configSha256: claim.task.configSha256,
          inputSha256: claim.task.inputSha256,
          inputKind: claim.task.inputKind,
          maxInputBytes: 16 * 1024 * 1024,
          expiresAt: new Date(claim.attempt.expiresAt).toISOString(),
          executionDeadline: new Date(claim.task.deadlineAt).toISOString(),
          ...(claim.inputBase64 !== undefined && { inputBase64: claim.inputBase64 }),
          ...(protocolVersion >= 3 ? { protocolVersion } : {}),
          ...(protocolVersion >= 3 && priority !== undefined ? { priority } : {}),
          ...(protocolVersion >= 3 && runtimeOptions !== undefined ? { runtimeOptions } : {}),
          ...(protocolVersion >= 3 && safeGrant !== undefined ? { inputGrant: safeGrant } : {}),
        };
      };
      const deadline = performance.now() + request.waitMs;
      let firstPass = true;
      do {
        signal.throwIfAborted();
        // On subsequent long-poll iterations, skip taking worker/device locks while no task is waiting.
        const maybeWork =
          firstPass ||
          typeof this.broker.hasPendingWork !== 'function' ||
          (await this.broker.hasPendingWork(request.modelKeys));
        firstPass = false;
        const claims = !maybeWork
          ? []
          : useBatch && typeof this.broker.claimMany === 'function'
            ? await this.broker.claimMany(grant, request.modelKeys, {
                slots: request.slots,
                maxTasks,
                inlineInputMaxBytes,
                protocolVersion,
                ...(inlineInputMaxBytes > 0 &&
                  typeof this.authority.authorizeTask === 'function' && {
                    authorizeInput: (task, tx) => this.authority.authorizeTask(task, tx),
                  }),
              })
            : await this.broker.claim(grant, request.modelKeys, request.slots).then((claim) => (claim ? [claim] : []));
        // The desktop hung up while these leases were being made: it will never hear of them. Hand them
        // straight back, so another desktop takes them now instead of waiting for leases to run out.
        if (claims.length > 0 && signal.aborted) {
          for (const claim of claims) {
            if (claim.resumed) continue;
            try {
              if (await this.broker.fail(grant, claim.attempt.id, 'cancelled'))
                await this.countGivenUp(grant, claim.task.modelKey, 'cancelled');
            } catch {
              // The lease then runs out by itself, as it did before.
            }
          }
        }
        signal.throwIfAborted();
        if (claims.length > 0) {
          const mapped = claims.map((claim) => toTaskDto(claim));
          return useBatch ? { task: mapped[0], tasks: mapped } : { task: mapped[0] };
        }
        const remaining = deadline - performance.now();
        if (remaining <= 0) break;
        const waitSlice = Math.min(1000, remaining);
        if (typeof this.broker.waitForWork === 'function') {
          await this.broker.waitForWork(waitSlice, signal, request.modelKeys);
        } else {
          await setTimeout(waitSlice, undefined, { signal });
        }
      } while (performance.now() < deadline);
      return useBatch ? { task: null, tasks: [] } : { task: null };
    });
  }

  input(authorization: string | undefined, proof: string | undefined, id: string): Promise<Buffer> {
    return this.logged('input', authorization, proof, `input:${id}`, '', async (grant, note) => {
      note((await this.attempt(grant, id)).label);
      let bytes: Buffer | undefined;
      try {
        bytes = await this.authority.input(grant, id);
      } catch (error) {
        // The lease can no longer be served: the job, photo, settings or approval behind it changed while
        // the desktop was asking. That is a lost lease to the desktop, not a server error.
        if (!(error instanceof HttpException) && error instanceof Error && LEASE_LOST.has(error.message))
          throw new UnauthorizedException('desktop_lease_invalid', { cause: error });
        throw error;
      }
      if (!bytes) throw new UnauthorizedException('desktop_lease_invalid');
      return bytes;
    });
  }

  streamInput(
    authorization: string | undefined,
    proof: string | undefined,
    id: string,
  ): Promise<DesktopTaskInputPayload> {
    return this.logged('input', authorization, proof, `input:${id}`, '', async (grant, note) => {
      note((await this.attempt(grant, id)).label);
      let payload: DesktopTaskInputPayload | undefined;
      try {
        payload =
          typeof this.authority.readInput === 'function'
            ? await this.authority.readInput(grant, id)
            : await this.authority
                .input(grant, id)
                .then((buffer) =>
                  buffer ? { buffer, bytes: buffer.length, mimeType: 'application/octet-stream' } : undefined,
                );
      } catch (error) {
        if (!(error instanceof HttpException) && error instanceof Error && LEASE_LOST.has(error.message))
          throw new UnauthorizedException('desktop_lease_invalid', { cause: error });
        throw error;
      }
      if (!payload) throw new UnauthorizedException('desktop_lease_invalid');
      return payload;
    });
  }

  uploadArtifact(
    authorization: string | undefined,
    proof: string | undefined,
    id: string,
    sequence: number,
    query: DesktopArtifactUploadQueryDto,
    body: Buffer,
  ): Promise<DesktopArtifactUploadResponseDto> {
    return this.logged('artifact', authorization, proof, `artifact:${id}:${sequence}`, '', async (grant, note) => {
      const attemptInfo = await this.attempt(grant, id);
      if (!attemptInfo.modelKey) {
        throw new UnauthorizedException('desktop_lease_invalid');
      }
      note(attemptInfo.label);
      const artifactBytes = Buffer.isBuffer(body) ? body.byteLength : -1;
      if (
        !Number.isSafeInteger(sequence) ||
        sequence < 0 ||
        artifactBytes < 0 ||
        artifactBytes !== Number(query.bytes)
      ) {
        throw new BadRequestException('desktop_artifact_invalid');
      }
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) {
        throw new BadRequestException('desktop_artifact_invalid');
      }
      const actualSha256 = createHash('sha256').update(body).digest('hex');
      if (actualSha256 !== query.sha256) {
        throw new BadRequestException('desktop_artifact_digest_mismatch');
      }
      const artifactId = query.artifactId ?? randomUUID();
      const artifactsRoot = resolve(tmpdir(), 'frameleaf-desktop-artifacts');
      const folder = resolve(artifactsRoot, id);
      if (!folder.startsWith(`${artifactsRoot}${sep}`)) {
        throw new BadRequestException('desktop_artifact_invalid');
      }
      await mkdir(folder, { recursive: true });
      const filePath = resolve(folder, `${String(sequence).padStart(6, '0')}.bin`);
      if (!filePath.startsWith(`${folder}${sep}`)) {
        throw new BadRequestException('desktop_artifact_invalid');
      }
      // Idempotent on (attemptId, sequence): if chunk already written with identical size/hash, skip rewrite.
      const existingStat = await stat(filePath).catch(() => null);
      let chunkAlreadyMatches = false;
      if (existingStat && existingStat.size === artifactBytes) {
        const existingBytes = await readFile(filePath).catch(() => null);
        if (existingBytes && createHash('sha256').update(existingBytes).digest('hex') === actualSha256) {
          chunkAlreadyMatches = true;
        }
      }
      if (!chunkAlreadyMatches) {
        await writeFile(filePath, body);
      }
      if (this.systemMetadataRepository?.setEntry) {
        await this.systemMetadataRepository.setEntry(
          DESKTOP_ARTIFACT_METADATA_KEY as SystemMetadataKey,
          id,
          String(sequence),
          {
            artifactId,
            sequence,
            sha256: actualSha256,
            bytes: artifactBytes,
            path: filePath,
            deviceId: grant.deviceId,
            attemptId: id,
            ...(attemptInfo.taskId ? { taskId: attemptInfo.taskId } : {}),
            uploadedAt: new Date().toISOString(),
          },
        );
        await this.cleanupExpiredStagedArtifacts();
      }
      return {
        accepted: true,
        artifactId,
        sequence,
        sha256: actualSha256,
        bytes: artifactBytes,
      };
    });
  }

  async renderAdmission(
    authorization: string | undefined,
    proof: string | undefined,
    payload: string,
  ): Promise<DesktopRenderAdmissionResponseDto> {
    const admission = await this.linkRenderWorker(authorization, proof, payload);
    // Outside `logged`: Desktop 1.3.12 asks every 15 seconds and gets the same answer each time.
    if (typeof admission === 'string') throw new ForbiddenException(admission);
    return admission;
  }

  /**
   * FL-2197: the desktop's render worker and a new secret for it, or why it gets none. Any paired desktop
   * that carries this server's Studio engine renders exports; nobody approves it.
   */
  private linkRenderWorker(
    authorization: string | undefined,
    proof: string | undefined,
    payload: string,
  ): Promise<DesktopRenderAdmissionResponseDto | string> {
    return this.logged('render admission', authorization, proof, 'render-admission', payload, async (grant) => {
      if (!this.renderWorkers || !this.systemMetadataRepository) {
        throw new BadRequestException('desktop_render_admission_unavailable');
      }
      const { studioEngine } = parse(DesktopRenderAdmissionSchema, payload || '{}');
      // Desktops up to 1.3.12 name no engine: they cannot render an export, whatever they report.
      if (!studioEngine) return 'desktop_render_unavailable';
      if (studioEngine !== STUDIO_ENGINE_REVISION) return 'desktop_render_engine_mismatch';

      const links = (await this.systemMetadataRepository.get(
        DESKTOP_RENDER_LINK_METADATA_KEY as SystemMetadataKey,
      )) as { devices?: Record<string, { renderWorkerId?: string }> } | null;
      const linkedId = links?.devices?.[grant.deviceId]?.renderWorkerId;
      const enrollmentSecret = randomBytes(32).toString('hex');
      const enrolmentSecret = createHash('sha256').update(enrollmentSecret).digest();
      const kinds: MediaOperationKind.StudioExport[] = [MediaOperationKind.StudioExport];
      const name = (await this.sessions.deviceName(grant.deviceId)) ?? `desktop-${grant.deviceId.slice(0, 8)}`;
      const profile = {
        name,
        kinds,
        engineDigest: STUDIO_ENGINE_REVISION,
        maxConcurrentOperations: 1,
        gpuWorkingBudgetApproval: pairedDesktopRenderWorkerApproval(grant.deviceId),
      };
      const unlimited = { maxWallClockMs: null, maxOutputBytes: null, gpuMemoryBytes: null };

      let worker = linkedId ? await this.renderWorkers.getWorker(linkedId) : undefined;
      const enrolled = !!worker && isPairedDesktopRenderWorker(worker);
      if (worker) {
        // One made by an older server takes the same profile in place; one that was revoked stays revoked.
        const updated = await this.renderWorkers.updateWorker(worker.id, {
          ...profile,
          ...(!enrolled && unlimited),
        });
        if (!updated || !(await this.renderWorkers.setEnrolmentSecret(worker.id, enrolmentSecret))) {
          return 'desktop_render_unavailable';
        }
        worker = updated;
      } else {
        worker = await this.renderWorkers.createWorker({
          ...profile,
          ...unlimited,
          destination: MediaOperationDestination.Lan,
          enrolmentSecret,
        });
      }
      if (!enrolled) {
        await this.renderWorkers.recordAudit({
          workerId: worker.id,
          event: RenderWorkerAuditEvent.Enrolled,
          actorId: null,
          detail: { name, destination: worker.destination, kinds, desktop: true },
        });
        this.logger.log(`Render worker ${worker.id} enrolled for desktop ${grant.deviceId}`);
      }
      await this.systemMetadataRepository.setEntry(
        DESKTOP_RENDER_LINK_METADATA_KEY as SystemMetadataKey,
        'devices',
        grant.deviceId,
        { renderWorkerId: worker.id, linkedAt: new Date().toISOString(), kinds },
      );
      return { renderWorkerId: worker.id, enrollmentSecret, destination: 'lan', kinds };
    });
  }

  heartbeat(
    authorization: string | undefined,
    proof: string | undefined,
    payload: string,
  ): Promise<DesktopWorkerHeartbeatDto> {
    return this.logged('heartbeat', authorization, proof, 'heartbeat', payload, async (grant) => {
      const request = parse(DesktopHeartbeatSchema, payload);
      const expiresAt = await this.broker.heartbeatLease(grant, request.id);
      if (!expiresAt)
        logDesktopNotAccepted(
          this.logger,
          'heartbeat',
          `device ${grant.deviceId}, ${(await this.attempt(grant, request.id)).label}`,
        );
      return { accepted: !!expiresAt, expiresAt: expiresAt?.toISOString() ?? null };
    });
  }

  complete(
    authorization: string | undefined,
    proof: string | undefined,
    id: string,
    payload: string,
  ): Promise<DesktopWorkerAckDto> {
    return this.logged('result', authorization, proof, `result:${id}`, payload, async (grant, note) => {
      const request = parse(DesktopResultSchema, payload, 12 * 1024 * 1024);
      const { label, modelKey, taskId, inputKind, createdAt } = await this.attempt(grant, id);
      note(label);
      const workload = modelKey?.split(':', 1)[0];
      const isLegacyWorkload = workload !== undefined && ['clip', 'ocr', 'face', 'description'].includes(workload);
      const isV3ModelKey =
        modelKey !== undefined &&
        this.catalogueProfiles(modelKey).some((profile) => profile.spec.protocolVersion === 3);
      const isLegacyTask = modelKey === undefined || (isLegacyWorkload && !isV3ModelKey);
      if (isLegacyTask && Buffer.byteLength(payload) > 4 * 1024 * 1024) {
        throw new BadRequestException('desktop_result_too_large');
      }
      const taskResultLimit = isLegacyTask ? 4 * 1024 * 1024 : 12 * 1024 * 1024;
      const isArtifactResult = request.resultKind === 'artifact-upload' || 'artifactId' in request.result;
      if (isArtifactResult) {
        await this.verifyStagedArtifact(grant.deviceId, id, taskId, request);
      }
      let accepted: boolean;
      try {
        accepted = await this.broker.complete(
          grant,
          id,
          request.result,
          (task, result) =>
            assertDesktopResult(task, result, {
              resultKind: request.resultKind,
              resultSha256: request.resultSha256,
              resultBytes: request.resultBytes,
            }),
          taskResultLimit,
        );
      } catch (error) {
        if (error instanceof Error && ['desktop_result_too_large', 'desktop_result_invalid'].includes(error.message))
          throw new BadRequestException(error.message, { cause: error.cause });
        throw error;
      }
      if (!accepted) logDesktopNotAccepted(this.logger, 'result', `device ${grant.deviceId}, ${label}`);
      else if (modelKey) {
        await this.broker.clearFailures(grant, modelKey);
        await this.recordObservedTaskRate(grant.deviceId, modelKey, inputKind, createdAt);
      }
      return { accepted };
    });
  }

  private async cleanupExpiredStagedArtifacts(): Promise<void> {
    if (!this.systemMetadataRepository?.get || !this.systemMetadataRepository.deleteEntries) return;
    const stored = (await this.systemMetadataRepository
      .get(DESKTOP_ARTIFACT_METADATA_KEY as SystemMetadataKey)
      .catch(() => null)) as Record<string, Record<string, { uploadedAt?: string }>> | null;
    if (!stored) return;
    const cutoff = Date.now() - 30 * 60 * 1000;
    const expiredIds: string[] = [];
    for (const [attemptId, entries] of Object.entries(stored)) {
      const timestamps = Object.values(entries ?? {})
        .map((entry) => (entry?.uploadedAt ? Date.parse(entry.uploadedAt) : NaN))
        .filter((ts) => Number.isFinite(ts));
      if (timestamps.length > 0 && Math.max(...timestamps) < cutoff) {
        expiredIds.push(attemptId);
        if (expiredIds.length >= 20) break;
      }
    }
    if (expiredIds.length === 0) return;
    for (const attemptId of expiredIds) {
      await rm(join(tmpdir(), 'frameleaf-desktop-artifacts', attemptId), { recursive: true, force: true }).catch(
        () => {},
      );
    }
    await this.systemMetadataRepository
      .deleteEntries(DESKTOP_ARTIFACT_METADATA_KEY as SystemMetadataKey, expiredIds)
      .catch(() => {});
  }

  private async verifyStagedArtifact(
    deviceId: string,
    attemptId: string,
    taskId: string | undefined,
    request: z.infer<typeof DesktopResultSchema>,
  ): Promise<void> {
    const artifactId =
      request.artifactId ?? (typeof request.result.artifactId === 'string' ? request.result.artifactId : undefined);
    const expectedSha256 =
      request.resultSha256 ?? (typeof request.result.sha256 === 'string' ? request.result.sha256 : undefined);
    const expectedBytes =
      request.resultBytes ?? (typeof request.result.bytes === 'number' ? request.result.bytes : undefined);
    if (!artifactId || !expectedSha256 || expectedBytes === undefined || !this.systemMetadataRepository?.get) {
      throw new BadRequestException('desktop_result_invalid');
    }
    const stored = (await this.systemMetadataRepository.get(
      DESKTOP_ARTIFACT_METADATA_KEY as SystemMetadataKey,
    )) as Record<
      string,
      Record<
        string,
        {
          artifactId?: string;
          sequence?: number;
          sha256?: string;
          bytes?: number;
          path?: string;
          deviceId?: string;
          attemptId?: string;
          taskId?: string;
        }
      >
    > | null;
    const entries = Object.values(stored?.[attemptId] ?? {})
      .filter((entry) => entry && entry.artifactId === artifactId)
      .sort((a, b) => (a.sequence ?? -1) - (b.sequence ?? -1));
    if (entries.length === 0) {
      throw new BadRequestException('desktop_result_invalid');
    }
    const totalHash = createHash('sha256');
    let totalBytes = 0;
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      if (
        entry.sequence !== index ||
        entry.deviceId !== deviceId ||
        (entry.attemptId !== undefined && entry.attemptId !== attemptId) ||
        (taskId !== undefined && entry.taskId !== undefined && entry.taskId !== taskId) ||
        !entry.path
      ) {
        throw new BadRequestException('desktop_result_invalid');
      }
      const chunkBytes = await readFile(entry.path).catch(() => null);
      if (!chunkBytes || chunkBytes.length !== entry.bytes) {
        throw new BadRequestException('desktop_result_invalid');
      }
      if (entry.sha256 && createHash('sha256').update(chunkBytes).digest('hex') !== entry.sha256) {
        throw new BadRequestException('desktop_result_invalid');
      }
      totalBytes += chunkBytes.length;
      totalHash.update(chunkBytes);
    }
    if (totalBytes !== expectedBytes || totalHash.digest('hex') !== expectedSha256) {
      throw new BadRequestException('desktop_result_invalid');
    }
  }

  private async cleanupStagedArtifact(attemptId: string): Promise<void> {
    const folder = join(tmpdir(), 'frameleaf-desktop-artifacts', attemptId);
    await rm(folder, { recursive: true, force: true }).catch(() => {});
    await this.systemMetadataRepository
      ?.deleteEntries?.(DESKTOP_ARTIFACT_METADATA_KEY as SystemMetadataKey, [attemptId])
      .catch(() => {});
  }

  fail(
    authorization: string | undefined,
    proof: string | undefined,
    id: string,
    payload: string,
  ): Promise<DesktopWorkerAckDto> {
    return this.logged('fail', authorization, proof, `fail:${id}`, payload, async (grant, note) => {
      const { code } = parse(DesktopFailureSchema, payload);
      const { label, modelKey } = await this.attempt(grant, id);
      note(label);
      const accepted = await this.broker.fail(grant, id, code);
      this.logger.warn(
        `Desktop worker reported a failed task (device ${grant.deviceId}, ${label}): ${code}` +
          (accepted ? '' : ', 200 accepted:false'),
      );
      if (accepted && modelKey) await this.countGivenUp(grant, modelKey, code);
      return { accepted };
    });
  }

  /**
   * A desktop whose model keeps failing stops being offered that work until it qualifies again. So does one
   * that only ever hands work back: past a few hand-backs in a while, each is a failure.
   */
  private async countGivenUp(grant: DesktopWorkerGrant, modelKey: string, code: string) {
    if (code === 'invalid-runtime-options') return;
    const counts =
      code === 'inference-failed' ||
      code === 'model-unavailable' ||
      (code === 'cancelled' && (await this.broker.countCancel(grant, modelKey)) > DESKTOP_CANCELS_BEFORE_FAILURE);
    if (!counts) return;
    // `model-unavailable` is a crash: what the desktop hands back after it is part of that one failure
    const failures = await this.broker.countFailure(grant, modelKey, code === 'model-unavailable');
    if (failures >= DESKTOP_FAILURES_BEFORE_WITHDRAWAL && (await this.broker.withdraw(grant, modelKey)))
      this.logger.warn(
        `Desktop worker lost ${modelKey} after ${failures} failures in a row (device ${grant.deviceId}): it must qualify again`,
      );
  }

  renew(authorization: string | undefined, proof: string | undefined, payload: string): Promise<DesktopSessionDto> {
    return logDesktopRefusals(
      this.logger,
      'session renewal',
      () => 'worker session',
      async () => {
        // A bad hardware profile alone does not fail the renewal: the stored one is kept.
        const request = readDesktopSessionTelemetry(DesktopRenewRequestSchema, payload);
        if (!payload || !request.valid || Buffer.byteLength(payload) > 4 * 1024 * 1024) {
          throw new BadRequestException('desktop_worker_payload_invalid');
        }
        let session: DesktopSessionDto;
        let deviceId: string | undefined;
        if (typeof this.auth.renewWithGrant === 'function') {
          const renewed = await this.auth.renewWithGrant(authorization, proof, payload);
          session = renewed.session;
          deviceId = renewed.deviceId;
        } else {
          session = await this.auth.renew(authorization, proof, payload);
        }
        if (session && deviceId && (request.sleepState ?? 'awake') === 'awake') {
          await this.notifyDesktopAwake(deviceId);
        }
        return session;
      },
    );
  }

  revoke(authorization: string | undefined, proof: string | undefined): Promise<DesktopWorkerAckDto> {
    return this.logged('session revoke', authorization, proof, 'revoke', '', async (grant) => ({
      accepted: await this.sessions.revoke(grant),
    }));
  }
}
