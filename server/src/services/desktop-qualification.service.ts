import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import z from 'zod';
import type { Transaction } from 'kysely';
import type { DB } from 'src/schema/index.js';
import { DesktopModelInventoryDto, DesktopModelInventoryRequestSchema } from 'src/dtos/desktop-model-inventory.dto.js';
import {
  DesktopAcceptedQualificationDto,
  DesktopQualificationChallengeDto,
  DesktopQualificationReportSchema,
  DesktopQualificationRequestSchema,
} from 'src/dtos/desktop-qualification.dto.js';
import { DesktopWorkerAckDto } from 'src/dtos/desktop-worker-job.dto.js';
import { MlDestinationKind, MlProcessingSource, MlWorkload, SystemMetadataKey } from 'src/enum.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { DesktopMlRepository } from 'src/repositories/desktop-ml.repository.js';
import { DesktopWorkerChallengeRepository } from 'src/repositories/desktop-worker-challenge.repository.js';
import { DesktopWorkerRepository } from 'src/repositories/desktop-worker.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MlDestinationRepository } from 'src/repositories/ml-destination.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { DesktopAssistanceActivationService } from 'src/services/desktop-assistance-activation.service.js';
import { DesktopAssistancePolicyService } from 'src/services/desktop-assistance-policy.service.js';
import { DesktopWorkerAuthService, proofSessionId } from 'src/services/desktop-worker-auth.service.js';
import { getConfig } from 'src/utils/config.js';
import { findDesktopClipSpace, loadDesktopClipSpaces } from 'src/utils/desktop-clip-space.js';
import {
  DEFAULT_DESKTOP_AFFINITY_CONFIG,
  DEFAULT_DESKTOP_CATEGORY_SWITCHES,
  DESKTOP_AFFINITY_METADATA_KEY,
  DESKTOP_CATEGORIES_METADATA_KEY,
  DESKTOP_TELEMETRY_METADATA_KEY,
  DesktopAffinityConfigSchema,
  DesktopCategorySwitchesSchema,
  type DesktopHardwareProfile,
  DesktopHardwareProfileSchema,
} from 'src/utils/desktop-gpu-policy.js';
import {
  type DesktopModelProfile,
  createDesktopModelChallenge,
  loadDesktopModelCatalogue,
  loadDesktopModelCatalogueJsonByKey,
} from 'src/utils/desktop-model-catalogue.js';
import { equivalentDesktopModelKeys } from 'src/utils/desktop-model-equivalents.js';
import { selectDesktopModelInventory, selectDesktopV3ModelInventory } from 'src/utils/desktop-model-inventory.js';
import { DesktopQualificationReceipt } from 'src/utils/desktop-qualification.js';
import { parseDesktopWorkloadRates, recordQualificationRate } from 'src/utils/desktop-rate.js';
import { logDesktopNotAccepted, logDesktopRefusals } from 'src/utils/desktop-refusal-log.js';
import { desktopRuntimeMinimumEpoch, verifyDesktopRuntimeAttestation } from 'src/utils/desktop-runtime-attestation.js';
import { isCloudOnly } from 'src/utils/ml-destination.js';
import { sourcesFor } from 'src/utils/ml-processing-order.js';
import { canonicalJson } from 'src/utils/object.js';

type Challenge = NonNullable<Awaited<ReturnType<DesktopWorkerChallengeRepository['read']>>>;
type AcceptedQualification = NonNullable<Awaited<ReturnType<DesktopWorkerChallengeRepository['readAccepted']>>>;
const QUALIFIABLE_FIXTURE_KINDS = new Set<string>(['image', 'text']);
const QUALIFIABLE_PROVIDERS = new Set<string>([
  'CPUExecutionProvider',
  'CUDAExecutionProvider',
  'CoreMLExecutionProvider',
  'OpenVINOExecutionProvider',
  'MIGraphXExecutionProvider',
]);
const parse = <T>(schema: z.ZodType<T>, payload: string): T => {
  try {
    if (Buffer.byteLength(payload) > 4 * 1024 * 1024) throw new Error('payload_too_large');
    return schema.parse(JSON.parse(payload));
  } catch {
    throw new BadRequestException('desktop_qualification_payload_invalid');
  }
};
@Injectable()
export class DesktopQualificationService {
  private logger = LoggingRepository.create(DesktopQualificationService.name);
  private catalogueJsonByKey = loadDesktopModelCatalogueJsonByKey();
  private catalogue = loadDesktopModelCatalogue();
  private spaces = loadDesktopClipSpaces();
  constructor(
    private auth: DesktopWorkerAuthService,
    private challenges: DesktopWorkerChallengeRepository,
    private configRepository: ConfigRepository,
    private systemMetadataRepository: SystemMetadataRepository,
    private activation: DesktopAssistanceActivationService,
    private workers: DesktopWorkerRepository,
    private policies: DesktopAssistancePolicyService,
    private broker: DesktopMlRepository,
    @Optional() private mlDestinations?: MlDestinationRepository,
  ) {}

  /**
   * Computes which server `MlWorkload` groups are actually routed to Computers (`Desktops`)
   * so Desktop only downloads, loads, and qualifies models the administrator configured to run
   * on computers.
   */
  private async desktopRoutedWorkloads(
    config: Awaited<ReturnType<typeof getConfig>>,
  ): Promise<Set<MlWorkload> | undefined> {
    if (
      !this.mlDestinations ||
      typeof this.mlDestinations.getProcessingOrder !== 'function' ||
      typeof this.mlDestinations.getAll !== 'function' ||
      typeof this.mlDestinations.getRouteStates !== 'function'
    ) {
      return undefined;
    }
    const [order, destinations, storedRoutes] = await Promise.all([
      this.mlDestinations.getProcessingOrder(),
      this.mlDestinations.getAll(),
      this.mlDestinations.getRouteStates(),
    ]);
    const hasEnabledLocal = destinations.some(
      (destination) => destination.kind === MlDestinationKind.Local && destination.enabled,
    );
    const lan = new Set<string | null>(
      destinations
        .filter((destination) => destination.kind === MlDestinationKind.Lan && destination.enabled)
        .map(({ id }) => id),
    );
    const cloudMl = config.frameleafCloud?.cloudMl;
    const routed = new Set<MlWorkload>();
    for (const workload of Object.values(MlWorkload)) {
      if (cloudMl && isCloudOnly(cloudMl, workload)) {
        continue;
      }
      const storedRoute = storedRoutes.find((route) => route.workload === workload);
      if (storedRoute?.origin === 'pinned' && lan.has(storedRoute.destinationId)) {
        // FL-2543: given to one computer added by address, so no Desktop needs its models
        continue;
      }
      const sources = sourcesFor(
        order,
        workload,
        {
          storedRoute: storedRoute && { destinationId: storedRoute.destinationId, origin: storedRoute.origin },
          destinations,
        },
        cloudMl,
      );
      if (sources.length === 0) {
        continue;
      }
      const effectiveFirst = hasEnabledLocal
        ? sources[0]
        : sources.find((source) => source !== MlProcessingSource.Local);
      if (effectiveFirst === MlProcessingSource.Desktops) {
        routed.add(workload);
      }
    }
    return routed;
  }

  /**
   * Saves what `/worker/models` reported about this device, patching only its own fields so it does not
   * race the other endpoints writing the same entry. Nothing is written when only `reportedAt` changed.
   */
  private async recordInventoryTelemetry(
    deviceId: string,
    existing: Record<string, unknown> | undefined,
    protocolVersion: number,
    hardwareProfile: DesktopHardwareProfile,
  ): Promise<void> {
    const repository = this.systemMetadataRepository;
    if (!repository) return;
    const sleepState = hardwareProfile.sleepState ?? 'awake';
    const withoutReportedAt = (profile: unknown) => {
      if (!profile || typeof profile !== 'object') return profile;
      const { reportedAt: _reportedAt, ...rest } = profile as Record<string, unknown>;
      return rest;
    };
    if (
      existing &&
      existing.protocolVersion === protocolVersion &&
      existing.sleepState === sleepState &&
      (existing.sleepingSince ?? null) === null &&
      canonicalJson(withoutReportedAt(existing.hardwareProfile)) === canonicalJson(withoutReportedAt(hardwareProfile))
    ) {
      return;
    }
    const patch = {
      protocolVersion,
      sleepState,
      sleepingSince: null,
      updatedAt: new Date().toISOString(),
      hardwareProfile,
    };
    if (typeof repository.mergeEntry === 'function') {
      const merged = await repository
        .mergeEntry(DESKTOP_TELEMETRY_METADATA_KEY as SystemMetadataKey, 'devices', deviceId, patch)
        .catch(() => false);
      if (merged) return;
    }
    // No entry yet for this device: create it.
    await repository.setEntry?.(DESKTOP_TELEMETRY_METADATA_KEY as SystemMetadataKey, 'devices', deviceId, {
      ...existing,
      ...patch,
    });
  }

  /**
   * Records the throughput measured during qualification for this device and workload, without
   * overwriting an established job-based rate for the same model key.
   */
  private async recordQualificationThroughput(
    deviceId: string,
    workload: string,
    modelKey: string,
    durationMs: number | null,
  ): Promise<void> {
    if (!durationMs || !this.systemMetadataRepository?.get) return;
    try {
      const raw = (await this.systemMetadataRepository
        .get(DESKTOP_TELEMETRY_METADATA_KEY as SystemMetadataKey)
        .catch(() => null)) as { devices?: Record<string, Record<string, unknown>> } | null;
      const existingEntry = raw?.devices?.[deviceId];
      const existingRates = parseDesktopWorkloadRates(existingEntry?.workloadRates);
      const updated = recordQualificationRate(existingRates, { workload, modelKey, durationMs });
      if (!updated) return;
      const patch = { workloadRates: updated, updatedAt: new Date().toISOString() };
      if (typeof this.systemMetadataRepository.mergeEntry === 'function') {
        const merged = await this.systemMetadataRepository
          .mergeEntry(DESKTOP_TELEMETRY_METADATA_KEY as SystemMetadataKey, 'devices', deviceId, patch)
          .catch(() => false);
        if (merged) return;
      }
      await this.systemMetadataRepository.setEntry?.(
        DESKTOP_TELEMETRY_METADATA_KEY as SystemMetadataKey,
        'devices',
        deviceId,
        { ...existingEntry, ...patch },
      );
    } catch {
      // Best-effort rate recording; never fail qualification acceptance.
    }
  }

  /**
   * A desktop that lost a model for failing it waits a few minutes before it can qualify for it again.
   * A conflict it retries, like the rest of the challenge bookkeeping.
   */
  private async assertNotHeld(deviceId: string, modelKey: string) {
    if (await this.broker.heldUntil(deviceId, equivalentDesktopModelKeys(modelKey)))
      throw new ConflictException('desktop_qualification_hold');
  }

  /** Every refusal a desktop sees is also in the server log, with the code it was given. */
  private logged<T>(step: string, subject: () => string, work: () => Promise<T>): Promise<T> {
    return logDesktopRefusals(this.logger, step, subject, work);
  }

  inventory(authorization: string | undefined, proof: string | undefined, payload: string) {
    const session = proofSessionId(proof);
    let subject = session ? `unauthenticated, session ${session}` : 'unauthenticated';
    return this.logged(
      'inventory',
      () => subject,
      async (): Promise<DesktopModelInventoryDto> => {
        const grant = await this.auth.authenticate(authorization, proof, 'models', payload);
        subject = `device ${grant.deviceId}`;
        const request = parse(DesktopModelInventoryRequestSchema, payload);
        const ownerId = await this.workers.owner(grant);
        if (!ownerId) throw new UnauthorizedException('desktop_worker_credential_invalid');
        if (!(await this.policies.read(ownerId))) throw new ForbiddenException('desktop_pool_policy_required');
        const config = await this.config();
        const { provider, runtimeSourceRevision } = request;
        const [routedWorkloads, rawTelemetry] = await Promise.all([
          this.desktopRoutedWorkloads(config),
          this.systemMetadataRepository?.get?.(DESKTOP_TELEMETRY_METADATA_KEY as SystemMetadataKey) ??
            Promise.resolve(null),
        ]);
        const telemetryEntry = (
          rawTelemetry as { devices?: Record<string, Record<string, unknown> & { hardwareProfile?: unknown }> } | null
        )?.devices?.[grant.deviceId];
        if (request.hardwareProfile) {
          await this.recordInventoryTelemetry(
            grant.deviceId,
            telemetryEntry,
            request.protocolVersion ?? 3,
            request.hardwareProfile,
          );
        }
        const parsedProfile =
          !request.hardwareProfile && telemetryEntry?.hardwareProfile
            ? DesktopHardwareProfileSchema.safeParse(telemetryEntry.hardwareProfile)
            : undefined;
        const hardwareProfile: DesktopHardwareProfile | null =
          request.hardwareProfile ?? (parsedProfile?.success ? parsedProfile.data : null);
        const workloads = selectDesktopModelInventory({
          config: config.machineLearning,
          catalogue: this.catalogue,
          spaces: this.spaces,
          provider,
          runtimeSourceRevision,
          routedWorkloads,
          hardwareProfile,
        });
        // A desktop that can hold several leases is told how many of each kind of work the administrator
        // allows it at once: the Jobs setting of that work's queue.
        const limits = request.concurrentLeases ? await this.broker.workloadConcurrency() : undefined;
        const limited = (item: (typeof workloads)[number]) =>
          limits && item.state === 'eligible' ? { ...item, concurrency: limits[item.workload] ?? 1 } : item;
        const safeV1Providers = new Set<string>([
          'CPUExecutionProvider',
          'CUDAExecutionProvider',
          'CoreMLExecutionProvider',
          'OpenVINOExecutionProvider',
          'MIGraphXExecutionProvider',
        ]);
        const safeProvider = (
          safeV1Providers.has(provider) ? provider : 'CPUExecutionProvider'
        ) as DesktopModelInventoryDto['provider'];
        if (request.protocolVersion === 1 || request.protocolVersion === undefined)
          return {
            protocolVersion: 1,
            provider: safeProvider,
            runtimeSourceRevision,
            workloads: workloads.map((item) => limited(item)),
          };
        // The desktop runs exactly these profiles: the server's catalogue is the only one.
        const served = (modelKey: string) =>
          (this.catalogueJsonByKey.get(modelKey) ?? []).find(
            (profile) =>
              (profile.spec as { provider?: string }).provider === provider &&
              profile.runtimeSourceRevision === runtimeSourceRevision,
          )!;
        const baseWorkloads = workloads.map((item) =>
          item.state === 'eligible' ? { ...limited(item), profiles: item.modelKeys.map((key) => served(key)) } : item,
        );
        if (request.protocolVersion === 2) {
          return {
            protocolVersion: 2,
            provider: safeProvider,
            runtimeSourceRevision,
            workloads: baseWorkloads,
          };
        }
        const [rawCategories, rawAffinity] = await Promise.all([
          this.systemMetadataRepository.get(DESKTOP_CATEGORIES_METADATA_KEY as SystemMetadataKey),
          this.systemMetadataRepository.get(DESKTOP_AFFINITY_METADATA_KEY as SystemMetadataKey),
        ]);
        const categoryRecord = (rawCategories as { devices?: Record<string, unknown> } | null)?.devices?.[
          grant.deviceId
        ];
        const categorySwitches = DesktopCategorySwitchesSchema.safeParse(
          categoryRecord ?? DEFAULT_DESKTOP_CATEGORY_SWITCHES,
        );
        const affinity = DesktopAffinityConfigSchema.safeParse(rawAffinity ?? DEFAULT_DESKTOP_AFFINITY_CONFIG);
        const v3Workloads = selectDesktopV3ModelInventory({
          config,
          catalogue: this.catalogue,
          spaces: this.spaces,
          provider,
          runtimeSourceRevision,
          categorySwitches: categorySwitches.success ? categorySwitches.data : DEFAULT_DESKTOP_CATEGORY_SWITCHES,
          affinity: affinity.success ? affinity.data : DEFAULT_DESKTOP_AFFINITY_CONFIG,
          hardwareProfile,
          routedWorkloads,
        }).map((item) => {
          const concurrency =
            limits?.[item.workload] ?? limits?.[item.workload === 'description' ? 'enrichment' : item.workload];
          return item.state === 'eligible' && concurrency ? { ...item, concurrency } : item;
        });
        return {
          protocolVersion: 2,
          v3ProtocolVersion: 3,
          provider: safeProvider,
          v3Provider: provider,
          runtimeSourceRevision,
          workloads: baseWorkloads,
          v3Workloads,
        };
      },
    );
  }

  issue(
    authorization: string | undefined,
    proof: string | undefined,
    payload: string,
  ): Promise<DesktopQualificationChallengeDto> {
    const session = proofSessionId(proof);
    let subject = session ? `unauthenticated, session ${session}` : 'unauthenticated';
    return this.logged(
      'challenge',
      () => subject,
      async () => {
        const grant = await this.auth.authenticate(authorization, proof, 'challenge', payload);
        subject = `device ${grant.deviceId}`;
        const request = parse(DesktopQualificationRequestSchema, payload);
        subject += `, ${request.modelKey} on ${request.provider}`;
        const profile = await this.selected(request.modelKey, request.provider, request.runtimeSourceRevision);
        await this.assertNotHeld(grant.deviceId, profile.modelKey);
        let runtime;
        try {
          runtime = verifyDesktopRuntimeAttestation(request.runtime, profile);
        } catch {
          throw new BadRequestException('desktop_runtime_attestation_invalid');
        }
        let row;
        try {
          row = await this.challenges.issue(grant, request.requestId, profile, runtime);
        } catch (error) {
          if (
            error instanceof Error &&
            [
              'desktop_challenge_conflict',
              'desktop_challenge_capacity',
              'desktop_challenge_runtime_invalid',
              'desktop_challenge_too_large',
            ].includes(error.message)
          )
            throw new ConflictException(error.message);
          throw error;
        }
        if (!row) throw new UnauthorizedException('desktop_challenge_invalid');
        return this.response(row, profile);
      },
    );
  }

  read(
    authorization: string | undefined,
    proof: string | undefined,
    id: string,
  ): Promise<DesktopQualificationChallengeDto> {
    let subject = `challenge ${id}`;
    return this.logged(
      'challenge read',
      () => subject,
      async () => {
        const grant = await this.auth.authenticate(authorization, proof, `challenge:${id}`, '');
        subject += `, device ${grant.deviceId}`;
        const row = await this.challenges.read(grant, id);
        if (!row) throw new UnauthorizedException('desktop_challenge_invalid');
        subject += `, ${row.modelKey}`;
        const profile = await this.selected(row.modelKey, row.runtime.provider, row.runtime.sourceRevision);
        return this.response(row, profile);
      },
    );
  }

  record(
    authorization: string | undefined,
    proof: string | undefined,
    id: string,
    payload: string,
  ): Promise<DesktopWorkerAckDto> {
    let subject = `challenge ${id}`;
    return this.logged(
      'report',
      () => subject,
      async () => {
        const grant = await this.auth.authenticate(authorization, proof, `qualification:${id}`, payload);
        subject += `, device ${grant.deviceId}`;
        const request = parse(DesktopQualificationReportSchema, payload);
        const row = await this.challenges.read(grant, id);
        if (!row) throw new UnauthorizedException('desktop_challenge_invalid');
        subject += `, ${row.modelKey}`;
        const profile = await this.selected(row.modelKey, row.runtime.provider, row.runtime.sourceRevision);
        const challenge = this.response(row, profile);
        let receipt;
        try {
          receipt = DesktopQualificationReceipt.validate(
            request.report,
            profile,
            {
              specJson: challenge.specJson,
              bindingSha256: challenge.bindingSha256,
              fixtureBase64: challenge.fixtureBase64,
            },
            row.runtime,
          );
        } catch {
          throw new BadRequestException('desktop_qualification_report_invalid');
        }
        await this.assertNotHeld(grant.deviceId, profile.modelKey);
        let recorded: boolean;
        try {
          recorded = await this.challenges.record(grant, id, receipt);
        } catch (error) {
          // The desktop already holds its limit of qualifications; it can report again once one runs out.
          if (error instanceof Error && error.message === 'desktop_qualification_capacity')
            throw new ConflictException(error.message);
          throw error;
        }
        if (!recorded) {
          logDesktopNotAccepted(this.logger, 'report', subject);
          return { accepted: false };
        }
        const qualification = await this.challenges.readAccepted(grant, id);
        if (!qualification) throw new UnauthorizedException('desktop_qualification_invalid');
        this.assertAccepted(qualification, profile);
        // The configured model must still be this profile when the grant is written.
        const current = (tx: Transaction<DB>) => this.assertProfileCurrent(profile, tx);
        if (profile.workload === 'clip')
          await this.activation.activate(
            grant,
            qualification,
            findDesktopClipSpace(this.spaces, profile.modelKey)!.spaceKey,
            current,
          );
        else await this.activation.activateModel(grant, qualification, profile.modelKey, current);
        // Granted again: a model that had been taken away from this computer is its own once more.
        await this.broker.clearWithdrawal(grant.deviceId, profile.modelKey);
        await this.recordQualificationThroughput(
          grant.deviceId,
          profile.workload,
          profile.modelKey,
          receipt.durationMs,
        );
        return { accepted: true };
      },
    );
  }

  accepted(
    authorization: string | undefined,
    proof: string | undefined,
    id: string,
  ): Promise<DesktopAcceptedQualificationDto> {
    let subject = `qualification ${id}`;
    return this.logged(
      'qualification read',
      () => subject,
      async () => {
        const grant = await this.auth.authenticate(authorization, proof, `accepted-qualification:${id}`, '');
        subject += `, device ${grant.deviceId}`;
        const row = await this.challenges.readAccepted(grant, id);
        if (!row) throw new UnauthorizedException('desktop_qualification_invalid');
        subject += `, ${row.modelKey}`;
        const profile = await this.selected(row.modelKey, row.runtime.provider, row.runtime.sourceRevision);
        this.assertAccepted(row, profile);
        return this.acceptedResponse(row, profile);
      },
    );
  }

  /**
   * A computer qualifies a model once. What that proved (its signed runtime, the model, the computer) does not
   * change with time or with a new session, so from then on it asks for the same qualification to be carried
   * on, with no test: here it is checked against the model configured now and granted to the session again.
   * A model that was withdrawn, or whose profile changed, has no qualification to renew and is tested again.
   */
  renew(
    authorization: string | undefined,
    proof: string | undefined,
    id: string,
    payload: string,
  ): Promise<DesktopAcceptedQualificationDto> {
    let subject = `qualification ${id}`;
    return this.logged(
      'qualification renewal',
      () => subject,
      async () => {
        const grant = await this.auth.authenticate(authorization, proof, `renew-qualification:${id}`, payload);
        subject += `, device ${grant.deviceId}`;
        parse(z.strictObject({}), payload);
        const kept = await this.challenges.kept(grant, id);
        if (!kept) throw new UnauthorizedException('desktop_qualification_invalid');
        subject += `, ${kept.modelKey}`;
        const profile = await this.selected(kept.modelKey, kept.runtime.provider, kept.runtime.sourceRevision);
        this.assertAccepted(kept, profile);
        // The hour is given inside the grant's own transaction, after the settings are read again there:
        // a renewal that is refused at any point leaves the qualification as it was.
        let row: typeof kept | undefined;
        const current = async (tx: Transaction<DB>) => {
          await this.assertProfileCurrent(profile, tx);
          row = await this.challenges.renew(grant, id, tx);
          if (!row) throw new UnauthorizedException('desktop_qualification_invalid');
        };
        if (profile.workload === 'clip')
          await this.activation.activate(
            grant,
            kept,
            findDesktopClipSpace(this.spaces, profile.modelKey)!.spaceKey,
            current,
          );
        else await this.activation.activateModel(grant, kept, profile.modelKey, current);
        if (!row) throw new UnauthorizedException('desktop_qualification_invalid');
        return this.acceptedResponse(row, profile);
      },
    );
  }

  private acceptedResponse(row: AcceptedQualification, profile: DesktopModelProfile): DesktopAcceptedQualificationDto {
    return {
      id: row.id,
      deviceId: row.deviceId,
      sessionId: row.sessionId,
      authorizationEpoch: row.authorizationEpoch,
      modelKey: row.modelKey,
      configSha256: row.configSha256,
      inputKind: row.inputKind,
      bindingSha256: createDesktopModelChallenge(profile, row.id).bindingSha256,
      manifestSha256: row.runtime.manifestSha256,
      runtimeFingerprint: row.runtimeFingerprint,
      reportSha256: row.reportSha256,
      qualifiedAt: new Date(row.createdAt).toISOString(),
      expiresAt: new Date(row.expiresAt).toISOString(),
    };
  }

  private assertAccepted(row: AcceptedQualification, profile: DesktopModelProfile) {
    const digest = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
    if (
      row.profileSha256 !== digest(profile) ||
      row.configSha256 !== digest(profile.spec.entries) ||
      row.inputKind !== profile.spec.fixtureKind ||
      row.runtime.epoch < desktopRuntimeMinimumEpoch()
    )
      throw new ConflictException('desktop_model_profile_changed');
  }

  private config(tx?: Transaction<DB>) {
    return getConfig(
      {
        configRepo: this.configRepository,
        metadataRepo: tx ? new SystemMetadataRepository(tx) : this.systemMetadataRepository,
        logger: this.logger,
      },
      { withCache: false },
    );
  }

  /**
   * Whether the server's machine-learning settings still ask for this profile: exactly the keys the inventory
   * lists for the profile's runtime, so a key no task will use can never be challenged or granted.
   */
  private configures(config: Awaited<ReturnType<typeof getConfig>>, profile: DesktopModelProfile) {
    if (profile.spec.protocolVersion === 3) {
      return selectDesktopV3ModelInventory({
        config,
        catalogue: this.catalogue,
        spaces: this.spaces,
        provider: profile.spec.provider,
        runtimeSourceRevision: profile.runtimeSourceRevision,
      }).some((item) => item.state === 'eligible' && item.modelKeys.includes(profile.modelKey));
    }
    return selectDesktopModelInventory({
      config: config.machineLearning,
      catalogue: this.catalogue,
      spaces: this.spaces,
      provider: profile.spec.provider,
      runtimeSourceRevision: profile.runtimeSourceRevision,
    }).some((item) => item.state === 'eligible' && item.modelKeys.includes(profile.modelKey));
  }

  private async assertProfileCurrent(profile: DesktopModelProfile, tx: Transaction<DB>) {
    if (!this.configures(await this.config(tx), profile)) throw new ConflictException('desktop_model_profile_changed');
  }

  private async selected(modelKey: string, provider: string, source: string): Promise<DesktopModelProfile> {
    const config = await this.config();
    const profile = this.catalogue.profiles.find(
      (item) => item.modelKey === modelKey && item.spec.provider === provider && item.runtimeSourceRevision === source,
    );
    if (
      !profile ||
      !this.configures(config, profile) ||
      !QUALIFIABLE_FIXTURE_KINDS.has(profile.spec.fixtureKind) ||
      !QUALIFIABLE_PROVIDERS.has(profile.spec.provider) ||
      profile.spec.engine === 'pro-gpu' ||
      Buffer.from(profile.fixtureBase64, 'base64').length > 2 * 1024 * 1024
    )
      throw new ConflictException('desktop_model_profile_unavailable');
    return profile;
  }

  private response(row: Challenge, profile: DesktopModelProfile): DesktopQualificationChallengeDto {
    const challenge = createDesktopModelChallenge(profile, row.id);
    if (challenge.specJson !== row.specJson || challenge.bindingSha256 !== row.bindingSha256)
      throw new ConflictException('desktop_model_profile_changed');
    return {
      id: row.id,
      modelKey: row.modelKey,
      specJson: row.specJson,
      bindingSha256: row.bindingSha256,
      fixtureBase64: profile.fixtureBase64,
      manifestSha256: row.runtime.manifestSha256,
      expiresAt: new Date(row.expiresAt).toISOString(),
      reportSha256: row.reportSha256,
    };
  }
}
