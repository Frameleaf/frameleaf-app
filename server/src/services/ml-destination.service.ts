import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { Transaction } from 'kysely';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { SystemConfig } from 'src/dtos/config.dto.js';
import type { WorkerWorkReason } from 'src/dtos/worker-inventory.dto.js';
import type { ArgOf } from 'src/repositories/event.repository.js';
import type { MlDestinationRepository, MlDestinationRow } from 'src/repositories/ml-destination.repository.js';
import type { DB } from 'src/schema/index.js';
import { OnEvent } from 'src/decorators.js';
import {
  MlAdmissionRequestDto,
  MlAdmissionResponseDto,
  MlCapabilitiesResponseDto,
  MlDestinationConsentRequestDto,
  MlDestinationCreateDto,
  MlDestinationHealthStateDto,
  MlDestinationResponseDto,
  MlDestinationUpdateDto,
  MlPlacementDto,
  MlPlacementsResponseDto,
  MlPlacementsUpdateDto,
  MlProcessingOrderResponseDto,
  MlProcessingOrderUpdateDto,
  MlWorkloadCapabilityDto,
  MlWorkloadProcessingOrderUpdateDto,
  MlWorkloadRouteUpdateDto,
  MlWorkloadRoutesResponseDto,
} from 'src/dtos/ml-destination.dto.js';
import { MlRestorationModelsResponseDto } from 'src/dtos/restoration-inference.dto.js';
import {
  BootstrapEventPriority,
  DatabaseLock,
  FRAMELEAF_CLOUD_ELIGIBLE_WORKLOADS,
  FrameleafWorker,
  LIBRARY_ML_WORKLOADS,
  MediaOperationDestination,
  MediaOperationKind,
  MlAdmissionRefusal,
  MlDestinationHealth,
  MlDestinationKind,
  MlProcessingSource,
  MlWorkerRole,
  MlWorkload,
  RESTORATION_ML_WORKLOADS,
  SystemMetadataKey,
} from 'src/enum.js';
import { BaseService } from 'src/services/base.service.js';
import {
  isServerEnrolledRenderWorker,
  predatesEngineSource,
  renderDestinationsOf,
} from 'src/utils/bundled-render-worker.js';
import {
  DEFAULT_DESKTOP_AFFINITY_CONFIG,
  DESKTOP_AFFINITY_METADATA_KEY,
  DesktopAffinityConfigSchema,
} from 'src/utils/desktop-gpu-policy.js';
import { CloudConnectionState, CloudMlGatewayDeps, resolveCloudGateway } from 'src/utils/frameleaf-cloud-gateway.js';
import {
  CloudErrorCode,
  FrameleafCloudError,
  cloudErrorCode,
  compareConsentVersions,
} from 'src/utils/frameleaf-cloud.js';
import { evaluateApprovedRenderSession } from 'src/utils/gpu-working-budget-policy.js';
import { mapMlDestination, mlDestinationHealthOf } from 'src/utils/ml-destination-dto.js';
import {
  ML_BUDGET_WINDOW_DAYS,
  MlProbeRestorationModel,
  ROUTED_KIND,
  accelerationOf,
  hardwareFromProbe,
  hasRequiredConsent,
  healthFromProbe,
  insufficientMemoryDetail,
  isCloudDestination,
  isCloudOnly,
  mayMixRoles,
  mlWorkerRoleOf,
  readCloudModelChoices,
  resolveEndpoint,
  restorationModelsFromReport,
  restorationRoleConflict,
  sameEndpointUrl,
  storedAdmission,
  summarizeProbe,
  unresolvedEndpointSummary,
  workloadPolicyProblem,
} from 'src/utils/ml-destination.js';
import {
  KIND_SOURCE,
  ML_PROCESSING_ORDER_DEFAULT_SCOPE,
  followsMainOrder,
  processingSourceStatuses,
  sourcesFor,
} from 'src/utils/ml-processing-order.js';
import { PublicFetchError, assertEndpointHostResolvesSafely, checkSafeEndpointUrl } from 'src/utils/public-fetch.js';
import {
  SDR_ONLY,
  SDR_TEN_BIT_PROFILE,
  hdrMasterFormats,
  provesOutput,
  requiredOutput,
} from 'src/utils/render-admission.js';
import { STUDIO_EXPORT_FORMATS } from 'src/utils/studio-export.js';
import { supportsLocalRenderKind } from 'src/utils/studio-preview-worker.js';
import { LANDSCAPE_REFRAME_PROFILE, REFRAME_PROFILE } from 'src/utils/studio-reframe.js';
import { desktopCanTake } from 'src/utils/worker-inventory.js';

type CloudRouting = SystemConfig['frameleafCloud']['cloudMl']['routing'];
type CloudRoutedKind = keyof CloudRouting;

/** FL-2538: why work can't go to a Frameleaf Desktop when waiting will not change it. */
const LASTING_REASONS: ReadonlySet<WorkerWorkReason> = new Set([
  'not-supported',
  'turned-off',
  'pro-gpu-pack-needed',
  'own-photos-only',
]);

/**
 * The check summary a local destination carries while it is off because its URL left the
 * machine-learning URL list (FL-72). Only a destination carrying it is turned back on when the
 * URL returns.
 */
export const ML_URL_REMOVED_SUMMARY = 'Removed from the machine-learning URL list';

/**
 * FL-42: how long a destination's last check counts as evidence in the capability snapshot. The
 * periodic check runs every availability interval (30 s by default); anything older is stale and
 * never makes a workload available (admission itself always checks live).
 */
export const ML_CAPABILITY_FRESHNESS_MS = 15 * 60 * 1000;

/** Window over which measured throughput is averaged for estimates. */
export const ML_ESTIMATE_WINDOW_DAYS = 30;

const windowStart = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000);

/**
 * FL-183, FC-62: the terms changed between reading and accepting: 409 `consent-version-outdated`, so the
 * consent dialog reads the terms for the same features again and asks the administrator to review them.
 */
const termsChanged = (requiredVersion: string) =>
  new ConflictException({
    message: `Frameleaf Cloud now asks for consent version ${requiredVersion}; review it and accept again`,
    error: 'Conflict',
    statusCode: 409,
    code: CloudErrorCode.ConsentVersionOutdated,
    requiredVersion,
  });

/**
 * Administration of machine-learning destinations, workload routes, consent, cost controls
 * and health probes, plus the capability snapshot the Studio host reads (FL-110).
 *
 * Bootstrap creates a local destination for each configured ML URL and routes the library
 * workloads to the first one when they have no route; that is the only implicit creation,
 * and it is local. The Frameleaf Cloud destination is created only by an administrator (FL-159)
 * and needs a separate versioned consent. FL-456: where work goes is the processing order (this
 * server, the person's computers, Frameleaf Cloud, in the order they chose); a job runs on the first
 * place that is available and allowed to do it, and Frameleaf Cloud only once consent is recorded.
 */
@Injectable()
export class MlDestinationService extends BaseService {
  private probeHandle?: ReturnType<typeof setInterval>;

  @OnEvent({ name: 'ConfigInit', priority: BootstrapEventPriority.SystemConfig + 2 })
  async onConfigInit({ newConfig }: ArgOf<'ConfigInit'>) {
    this.mlDestinationRepository.setCloudMlSettings(newConfig.frameleafCloud.cloudMl);
    await this.reconcile(newConfig.machineLearning);
  }

  @OnEvent({ name: 'ConfigUpdate', server: true })
  async onConfigUpdate({ newConfig }: ArgOf<'ConfigUpdate'>) {
    this.mlDestinationRepository.setCloudMlSettings(newConfig.frameleafCloud.cloudMl);
    await this.reconcile(newConfig.machineLearning);
  }

  @OnEvent({ name: 'AppShutdown' })
  onShutdown() {
    this.stopProbing();
  }

  private async reconcile(machineLearning: {
    urls: string[];
    availabilityChecks: { enabled: boolean; interval: number };
  }) {
    try {
      await this.databaseRepository.withLock(DatabaseLock.MlDestinationBootstrap, () =>
        this.ensureLocalDestinations(machineLearning.urls),
      );
    } catch (error) {
      this.logger.warn(`Could not reconcile local machine-learning destinations: ${error}`);
    }

    this.stopProbing();
    if (machineLearning.availabilityChecks.enabled && this.configRepository.getWorker() === FrameleafWorker.Api) {
      this.probeHandle = setInterval(() => {
        void this.probeAll().catch((error) => this.logger.warn(`Destination probe sweep failed: ${error}`));
      }, machineLearning.availabilityChecks.interval);
    }
  }

  private stopProbing() {
    if (!this.probeHandle) {
      return;
    }

    clearInterval(this.probeHandle);
    this.probeHandle = undefined;
  }

  /**
   * Make sure every configured ML URL has a local destination and every library workload
   * has a route. Nothing here touches LAN or Frameleaf Cloud rows.
   *
   * FL-72: a local destination whose URL has left the list is turned off, so work routed to it
   * is refused (its routes stay; nothing moves to another endpoint) until an administrator
   * routes that work elsewhere. If the URL is added back, the destination this rule turned off
   * is turned on again; one an administrator turned off stays off.
   */
  private async ensureLocalDestinations(urls: string[]) {
    // Recovery installs explicit bindings itself. Bootstrap must not lift quarantine or invent routes.
    if (await this.mlDestinationRepository.recoveryRegistry()) return;
    let first: MlDestinationRow | undefined;
    for (const url of urls) {
      // The same endpoint spelled differently (a trailing slash, an upper-case host) is the same row,
      // as the sweep below that turns rows off decides.
      let row =
        (await this.mlDestinationRepository.getByUrl(MlDestinationKind.Local, url)) ??
        (await this.mlDestinationRepository.getAll()).find(
          (local) => local.kind === MlDestinationKind.Local && local.url !== null && sameEndpointUrl(url, local.url),
        );
      if (row && !row.enabled && row.lastProbeSummary === ML_URL_REMOVED_SUMMARY) {
        row = await this.mlDestinationRepository.update(row.id, { enabled: true });
        await this.mlDestinationRepository.recordProbe(row.id, {
          health: MlDestinationHealth.Unknown,
          summary: null,
          workloads: null,
          probedAt: new Date(),
          hardware: null,
          latencyMs: null,
        });
        this.logger.log(`Turned local machine-learning destination ${row.name} back on: ${url} is listed again`);
      }
      if (!row) {
        row = await this.mlDestinationRepository.create({
          kind: MlDestinationKind.Local,
          name: urls.length === 1 ? 'This server' : `This server (${new URL(url).host})`,
          url,
          authToken: null,
          enabled: true,
          workloads: [...LIBRARY_ML_WORKLOADS],
          budgetLimitUsd: null,
          maxRuntimeMinutes: null,
          maxUploadBytes: null,
        });
        this.logger.log(`Created local machine-learning destination for ${url}`);
      }
      first ??= row;
    }

    if (urls.length > 0) {
      for (const row of await this.mlDestinationRepository.getAll()) {
        const listed = row.url !== null && urls.some((url) => sameEndpointUrl(url, row.url as string));
        if (row.kind !== MlDestinationKind.Local || !row.enabled || listed) {
          continue;
        }
        await this.mlDestinationRepository.update(row.id, { enabled: false });
        await this.mlDestinationRepository.recordProbe(row.id, {
          health: MlDestinationHealth.Unhealthy,
          summary: ML_URL_REMOVED_SUMMARY,
          workloads: null,
          probedAt: new Date(),
          hardware: null,
          latencyMs: null,
        });
        this.logger.log(`Turned off local machine-learning destination ${row.name}: ${row.url} left the URL list`);
      }
    }

    if (!first) {
      return;
    }

    const recorded = new Set((await this.mlDestinationRepository.getRouteStates()).map((row) => row.workload));
    for (const workload of LIBRARY_ML_WORKLOADS) {
      const route = await this.mlDestinationRepository.getStoredRoute(workload);
      if (route || recorded.has(workload)) {
        continue;
      }
      // FL-58: a library workload added after this destination was created (pet recognition) is
      // allowed on it as it is routed there, so the route is usable. Only this server's own local
      // container is ever changed, and never into a worker that would also run restoration.
      if (!first.workloads.includes(workload)) {
        const workloads = [...first.workloads, workload];
        if (workloadPolicyProblem(first.kind, workloads)) {
          this.logger.log(`Left ${workload} unrouted: ${first.name} is not a library-analysis worker`);
          continue;
        }
        first = await this.mlDestinationRepository.update(first.id, { workloads });
      }
      if (await this.mlDestinationRepository.setDefaultRoute(workload, first.id))
        this.logger.log(`Routed ${workload} to local destination ${first.name}`);
    }
  }

  async list(): Promise<MlDestinationResponseDto[]> {
    const rows = await this.mlDestinationRepository.getAll();
    return Promise.all(rows.map((row) => this.toDto(row)));
  }

  async get(id: string): Promise<MlDestinationResponseDto> {
    return this.toDto(await this.require(id));
  }

  async create(dto: MlDestinationCreateDto): Promise<MlDestinationResponseDto> {
    if (dto.kind === MlDestinationKind.FrameleafCloud) {
      // FL-159: the Frameleaf Cloud destination is created only by POST admin/cloud/ml/destination,
      // never here, by configuration or by a seed.
      throw new BadRequestException('Add Frameleaf Cloud from its own settings section');
    }
    if (dto.kind === MlDestinationKind.Lan && !dto.url) {
      throw new BadRequestException('A LAN destination needs a URL');
    }
    if (dto.url) {
      await this.assertValidDestinationUrl(dto.url, dto.kind);
    }
    const workloads = this.uniqueWorkloads(dto.workloads);
    this.assertWorkloadPolicy(dto.kind, workloads, dto.sharesLibraryHardware ?? false);

    const row = await this.mlDestinationRepository.create({
      kind: dto.kind,
      name: dto.name,
      url: dto.url ?? null,
      authToken: dto.authToken ?? null,
      enabled: dto.enabled,
      workloads,
      budgetLimitUsd: dto.budgetLimitUsd ?? null,
      maxRuntimeMinutes: dto.maxRuntimeMinutes ?? null,
      maxUploadBytes: dto.maxUploadBytes ?? null,
      sharesLibraryHardware: dto.sharesLibraryHardware ?? false,
    });
    return this.toDto(row);
  }

  async update(id: string, dto: MlDestinationUpdateDto, auth?: AuthDto): Promise<MlDestinationResponseDto> {
    const current = await this.require(id);
    if (current.kind === MlDestinationKind.FrameleafCloud && (dto.url || dto.authToken)) {
      throw new BadRequestException('Frameleaf Cloud takes no URL or credential; it uses the link to this server');
    }
    if (current.kind === MlDestinationKind.Lan && dto.url === null) {
      throw new BadRequestException('A LAN destination needs a URL');
    }
    if (dto.url) {
      await this.assertValidDestinationUrl(dto.url, current.kind);
    }
    const nextWorkloads = dto.workloads === undefined ? current.workloads : this.uniqueWorkloads(dto.workloads);
    // Checked only when the allowed work changes, so a row saved before FL-72 that mixes roles
    // can still be renamed or disabled; its restoration work is refused at admission meanwhile.
    if (dto.workloads !== undefined || dto.sharesLibraryHardware !== undefined) {
      this.assertWorkloadPolicy(
        current.kind,
        nextWorkloads,
        dto.sharesLibraryHardware ?? current.sharesLibraryHardware,
      );
    }

    const patch = {
      name: dto.name,
      url: dto.url === undefined ? undefined : dto.url,
      authToken: dto.authToken === undefined ? undefined : dto.authToken,
      enabled: dto.enabled,
      workloads: dto.workloads === undefined ? undefined : nextWorkloads,
      budgetLimitUsd: dto.budgetLimitUsd,
      maxRuntimeMinutes: dto.maxRuntimeMinutes,
      maxUploadBytes: dto.maxUploadBytes,
      sharesLibraryHardware: dto.sharesLibraryHardware,
    };
    const registry = await this.mlDestinationRepository.recoveryRegistry();
    const row = registry?.quarantine[id]
      ? await this.mlDestinationRepository.updateRecoveryBinding(auth!, current, patch)
      : await this.mlDestinationRepository.update(id, patch);
    if (dto.enabled !== undefined && current.lastProbeSummary === ML_URL_REMOVED_SUMMARY) {
      // An administrator decided this row's state, so the URL-list rule no longer owns it: a URL
      // added back later must not turn on a destination the administrator turned off.
      const probe = {
        health: MlDestinationHealth.Unknown,
        summary: null,
        workloads: null,
        probedAt: new Date(),
        hardware: null,
        latencyMs: null,
      };
      await this.mlDestinationRepository.recordProbe(id, probe);
      return this.toDto({ ...row, lastProbeHealth: probe.health, lastProbeSummary: null, lastProbeAt: probe.probedAt });
    }
    return this.toDto(row);
  }

  async delete(id: string): Promise<void> {
    await this.require(id);
    // Routes cascade with the row. FL-456: its work goes to the next place in each workload's
    // processing order. A workload set to run only on this computer had nowhere left to wait for, so
    // it follows the main order again ("First available, in order") with the route this server makes.
    const pinned = (await this.mlDestinationRepository.getRouteStates())
      .filter((route) => route.origin === 'pinned' && route.destinationId === id)
      .map((route) => route.workload);
    await this.mlDestinationRepository.delete(id);
    for (const workload of pinned) {
      await this.mlDestinationRepository.setProcessingOrder(workload, null);
      await this.mlDestinationRepository.restoreDefaultRoute(workload);
    }
  }

  async grantConsent(
    auth: AuthDto,
    id: string,
    dto: MlDestinationConsentRequestDto,
  ): Promise<MlDestinationResponseDto> {
    if (!dto.acknowledgeMediaLeavesNetwork) {
      throw new BadRequestException('Consent must be acknowledged explicitly');
    }
    const current = await this.require(id);
    if (!isCloudDestination(current.kind)) {
      throw new BadRequestException(`${current.name} keeps media on this network and needs no consent`);
    }
    if (current.kind === MlDestinationKind.FrameleafCloud) {
      return this.toDto(await this.grantCloudConsent(auth, current, dto));
    }
    const row = await this.mlDestinationRepository.update(id, {
      consentAcknowledgedAt: new Date(),
      consentAcknowledgedBy: auth.user.id,
    });
    return this.toDto(row);
  }

  /**
   * FL-159: Frameleaf Cloud consent is versioned. The administrator accepts exactly the version the
   * cloud requires now, with every feature choice explicit (all off by default). It is recorded with
   * Frameleaf Cloud (`POST /v2/consent`) and in `public.frameleaf_consent`; only then does the
   * destination carry it. If the cloud cannot be reached, nothing is recorded.
   */
  private async grantCloudConsent(auth: AuthDto, current: MlDestinationRow, dto: MlDestinationConsentRequestDto) {
    if (!dto.version) {
      throw new BadRequestException('Frameleaf Cloud consent names the version being accepted');
    }
    const features = {
      identityNames: dto.features?.identityNames ?? false,
      medicalSignals: dto.features?.medicalSignals ?? false,
      ocrAddon: dto.features?.ocrAddon ?? false,
      // FL-455: each is its own consent, versioned with the terms the cloud asks for with it; named only
      // when chosen, so the cloud is asked and told exactly as before otherwise
      ...(dto.features?.smartSearch && { smartSearch: true }),
      ...(dto.features?.faceRecognition && { faceRecognition: true }),
    };
    const resolution = await resolveCloudGateway(this.cloudGatewayDeps());
    if (resolution.state !== CloudConnectionState.Ready) {
      throw new BadRequestException(resolution.detail);
    }
    // FC-62: consent never goes back to a version older than one this server already accepted
    if (current.consentVersion && compareConsentVersions(dto.version, current.consentVersion) < 0) {
      throw termsChanged(current.consentVersion);
    }
    let recordedVersion: string;
    try {
      // the terms for the features chosen now, read from the cloud each time (FC-62)
      const required = await this.frameleafCloudMlRepository.getConsent(resolution.gateway, features);
      if (
        required.requiredVersion !== dto.version ||
        (required.recordedVersion !== null && compareConsentVersions(dto.version, required.recordedVersion) < 0)
      ) {
        throw termsChanged(required.requiredVersion);
      }
      // only the text the administrator was shown is recorded
      if (dto.textSha256 && required.textSha256 && dto.textSha256 !== required.textSha256) {
        throw termsChanged(required.requiredVersion);
      }
      recordedVersion = (
        await this.frameleafCloudMlRepository.recordConsent(resolution.gateway, { version: dto.version, features })
      ).recordedVersion;
    } catch (error) {
      if (error instanceof FrameleafCloudError) {
        // FL-183 (FC-34): consent is versioned; a disclosure that changed between reading and
        // recording is answered 403 consent-version-outdated with the version now required. The
        // dialog reads the terms again for the same features and shows them; that version is never
        // recorded unseen
        const required = error.envelope?.data?.requiredVersion;
        if (cloudErrorCode(error) === CloudErrorCode.ConsentVersionOutdated && typeof required === 'string') {
          throw termsChanged(required);
        }
        throw new BadRequestException(`Frameleaf Cloud did not record the consent: ${error.message}`);
      }
      throw error;
    }
    await this.frameleafConsentRepository.record({
      destinationId: current.id,
      version: dto.version,
      features,
      acceptedBy: auth.user.id,
      cloudRecordedVersion: recordedVersion,
    });
    // FL-2356: agreeing to smart search or faces on Frameleaf Cloud is what lets that work go there, so the
    // destination takes it on now; otherwise nothing can route it there and every page says Cloud can't do it.
    const agreed = [
      ...(features.smartSearch ? [MlWorkload.Clip] : []),
      ...(features.faceRecognition ? [MlWorkload.Face] : []),
    ].filter((workload) => !current.workloads.includes(workload));
    return this.mlDestinationRepository.update(current.id, {
      consentAcknowledgedAt: new Date(),
      consentAcknowledgedBy: auth.user.id,
      consentVersion: dto.version,
      ...(agreed.length > 0 && { workloads: [...current.workloads, ...agreed] }),
    });
  }

  /**
   * Withdraw consent. For Frameleaf Cloud the consent records and the destination are cleared here
   * first, in one transaction, then with
   * Frameleaf Cloud; whatever happens there, the withdrawal stands on this server, which refuses
   * every cloud job without consent, and a miss is logged.
   */
  async revokeConsent(id: string): Promise<MlDestinationResponseDto> {
    const current = await this.require(id);
    if (current.kind === MlDestinationKind.FrameleafCloud) {
      await this.frameleafConsentRepository.revoke(id);
      await this.revokeCloudConsent(current);
      return this.toDto(await this.require(id));
    }
    const row = await this.mlDestinationRepository.update(id, {
      consentAcknowledgedAt: null,
      consentAcknowledgedBy: null,
      consentVersion: null,
    });
    return this.toDto(row);
  }

  private async revokeCloudConsent(destination: MlDestinationRow) {
    try {
      const resolution = await resolveCloudGateway(this.cloudGatewayDeps());
      if (resolution.state !== CloudConnectionState.Ready) {
        this.logger.warn(
          `Consent for ${destination.name} was withdrawn on this server only; Frameleaf Cloud is not reachable (${resolution.detail})`,
        );
        return;
      }
      await this.frameleafCloudMlRepository.revokeConsent(resolution.gateway);
    } catch (error) {
      // Never undoes the local withdrawal, whatever went wrong on the way to the cloud.
      this.logger.warn(
        `Consent for ${destination.name} was withdrawn on this server only; Frameleaf Cloud did not record it: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private cloudGatewayDeps(): CloudMlGatewayDeps {
    return {
      configRepository: this.configRepository,
      databaseRepository: this.databaseRepository,
      systemMetadataRepository: this.systemMetadataRepository,
      instanceIdentityRepository: this.instanceIdentityRepository,
      frameleafCloudRepository: this.frameleafCloudRepository,
      eventRepository: this.eventRepository,
      logger: this.logger,
    };
  }

  /** Probe one destination now and persist the result. */
  async probe(id: string): Promise<MlDestinationHealthStateDto> {
    const row = await this.require(id);
    return this.probeRow(row);
  }

  private async probeRow(row: MlDestinationRow): Promise<MlDestinationHealthStateDto> {
    await this.mlDestinationRepository.assertRecoveryAuthority(row);
    const endpoint = resolveEndpoint(row);
    const probedAt = new Date();
    if (!endpoint) {
      const summary = unresolvedEndpointSummary(row.kind);
      await this.mlDestinationRepository.recordProbe(row.id, {
        health: MlDestinationHealth.Unhealthy,
        summary,
        workloads: null,
        probedAt,
        hardware: null,
        latencyMs: null,
      });
      return {
        status: MlDestinationHealth.Unhealthy,
        probedAt: probedAt.toISOString(),
        summary,
        servedWorkloads: null,
      };
    }

    const probe = await this.machineLearningRepository.probe(endpoint);
    const health = healthFromProbe(probe);
    const summary = summarizeProbe(probe);
    const servedWorkloads = probe.reachable ? probe.workloads : null;
    // A restoration worker names its GPUs and their memory; the /predict container does not.
    // Only metadata travels, so a cloud destination needs no consent for this (FL-114). Frameleaf
    // Cloud reports its models through its catalogue instead.
    let gpus: Array<{ name: string; memoryTotalBytes: number }> = [];
    // FL-423: and the models it can restore with, which the editor offers on its model slider
    let restorationModels: MlProbeRestorationModel[] = [];
    if (
      !endpoint.cloud &&
      probe.reachable &&
      (probe.workloads.some((workload) => RESTORATION_ML_WORKLOADS.includes(workload)) ||
        (probe.photoOperations?.length ?? 0) > 0)
    ) {
      try {
        const report = await this.machineLearningRepository.getRestorationModels(endpoint);
        gpus = report.gpus.map((gpu) => ({ name: gpu.name, memoryTotalBytes: gpu.memoryTotalBytes }));
        restorationModels = restorationModelsFromReport(report.models);
      } catch (error) {
        this.logger.debug(`Could not read restoration GPUs from ${row.name}: ${error}`);
      }
    }
    await this.mlDestinationRepository.recordProbe(
      row.id,
      {
        health,
        summary,
        workloads: servedWorkloads,
        probedAt: probe.probedAt,
        hardware: hardwareFromProbe(probe, gpus, restorationModels),
        latencyMs: probe.reachable ? probe.latencyMs : null,
        ...(probe.cloud !== undefined && { cloud: probe.cloud }),
      },
      row,
    );
    return { status: health, probedAt: probe.probedAt.toISOString(), summary, servedWorkloads };
  }

  private async probeAll() {
    const rows = await this.mlDestinationRepository.getAll();
    for (const row of rows) {
      if (row.enabled) {
        try {
          await this.probeRow(row);
        } catch (error) {
          this.logger.warn(`Could not probe machine-learning destination ${row.name}: ${error}`);
        }
      }
    }
  }

  /**
   * Ask one destination which restoration models it has and why each is or is not available
   * (FL-114). Only metadata travels; no media is sent, so a cloud destination needs no consent
   * for this. An unreachable destination, or one that does not run the restoration worker, is
   * reported as such rather than as an error.
   */
  async getRestorationModels(id: string): Promise<MlRestorationModelsResponseDto> {
    const row = await this.require(id);
    await this.mlDestinationRepository.assertRecoveryAuthority(row);
    const unreachable = (error: string): MlRestorationModelsResponseDto => ({
      destinationId: row.id,
      reachable: false,
      error,
      workloads: [],
      models: [],
      gpus: [],
      configurationProblems: [],
      checkedAt: null,
    });

    const endpoint = resolveEndpoint(row);
    if (!endpoint) {
      return unreachable(unresolvedEndpointSummary(row.kind));
    }
    if (endpoint.cloud) {
      return unreachable('Frameleaf Cloud models are listed in its catalogue under Frameleaf Cloud processing');
    }

    try {
      const report = await this.machineLearningRepository.getRestorationModels(endpoint);
      await this.mlDestinationRepository.assertRecoveryAuthority(row);
      return {
        destinationId: row.id,
        reachable: true,
        error: null,
        workloads: report.workloads,
        models: report.models,
        gpus: report.gpus,
        configurationProblems: report.configurationProblems,
        checkedAt: report.checkedAt,
      };
    } catch (error) {
      return unreachable(error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * FL-456: for each workload, where its jobs go now (the first available place in its processing order),
   * whether it follows the main order, and the route this server recorded (its intent and revision).
   */
  async getRoutes(): Promise<MlWorkloadRoutesResponseDto> {
    const [stored, effective, order] = await Promise.all([
      this.mlDestinationRepository.getRouteStates(),
      this.mlDestinationRepository.getRoutes(),
      this.mlDestinationRepository.getProcessingOrder(),
    ]);
    const byWorkload = new Map(stored.map((route) => [route.workload, route]));
    const goesTo = new Map(effective.map((route) => [route.workload, route.destinationId]));
    return {
      routes: Object.values(MlWorkload).map((workload) => ({
        workload,
        destinationId: goesTo.get(workload) ?? null,
        followsOrder: followsMainOrder(order, workload, byWorkload.get(workload)),
        origin: byWorkload.get(workload)?.origin ?? null,
        revisionId: byWorkload.get(workload)?.revisionId ?? null,
      })),
    };
  }

  /**
   * Run a workload in exactly one place, or nowhere with a null destination. FL-456: this is the
   * workload's own processing order holding that one place (this server, the person's computers or
   * Frameleaf Cloud), so it never moves elsewhere; `setWorkloadProcessingOrder` with null makes it follow
   * the main order again.
   */
  async setRoute(workload: MlWorkload, dto: MlWorkloadRouteUpdateDto): Promise<MlWorkloadRoutesResponseDto> {
    if (dto.destinationId === null) {
      await this.mlDestinationRepository.clearRoute(workload);
      await this.mlDestinationRepository.setProcessingOrder(workload, []);
      return this.getRoutes();
    }
    const destination = await this.require(dto.destinationId);
    await this.assertMayRun(destination, workload);
    // FL-186: the Frameleaf Cloud model is chosen per model group (`ml_cloud_model_choice`), not on the
    // route, so moving a route never changes it.
    await this.mlDestinationRepository.setRoute(workload, destination.id);
    await this.mlDestinationRepository.setProcessingOrder(workload, [KIND_SOURCE[destination.kind]]);
    return this.getRoutes();
  }

  /** Whether an administrator may send this work to this destination; throws with the reason when not. */
  private async assertMayRun(
    destination: MlDestinationRow,
    workload: MlWorkload,
    repository = this.mlDestinationRepository,
  ) {
    if (!destination.workloads.includes(workload)) {
      throw new BadRequestException(`${destination.name} is not allowed to run ${workload}`);
    }
    if (!hasRequiredConsent(destination)) {
      throw new BadRequestException(
        `${destination.name} sends media off this network; record consent before routing to it`,
      );
    }
    // FL-72: a restoration route never lands on an endpoint library analysis uses.
    const conflict = await restorationRoleConflict(
      {
        mlDestinationRepository: repository,
        machineLearningRepository: this.machineLearningRepository,
      },
      destination,
      workload,
    );
    if (conflict) {
      throw new BadRequestException(conflict);
    }
  }

  /**
   * FL-2538: move one or more kinds of work in a single save. Everything is written in the transaction the
   * settings are saved in, then checked as it would be, so a refusal leaves nothing changed. The answer is
   * where the work was, in the same words: sending it back is the undo.
   */
  async setPlacements(auth: AuthDto, { placements }: MlPlacementsUpdateDto): Promise<MlPlacementsResponseDto> {
    const wantedModes = new Map<CloudRoutedKind, NonNullable<MlPlacementDto['cloud']>>();
    for (const { workload, cloud } of placements) {
      if (!cloud) continue;
      const kind = ROUTED_KIND[workload];
      if (!kind) throw new BadRequestException(`${workload} has no Frameleaf Cloud choice of its own`);
      if ((wantedModes.get(kind) ?? cloud) !== cloud) {
        throw new BadRequestException(`Work that shares a Frameleaf Cloud choice was given two (${kind})`);
      }
      wantedModes.set(kind, cloud);
    }
    const apply = async (routing: CloudRouting, tx: Transaction<DB>) => {
      const repository = this.mlDestinationRepository.withTransaction(tx);
      const previous = await this.readPlacements(repository, placements, routing);
      for (const placement of placements) {
        await this.place(repository, placement);
      }
      // checked last, so work that leaves a computer makes room for work that may not share it
      for (const { workload, destinationId } of placements) {
        const destination = destinationId && (await repository.getById(destinationId));
        if (destination) await this.assertMayRun(destination, workload, repository);
      }
      return previous;
    };

    const { routing } = (await this.getConfig({ withCache: false })).frameleafCloud.cloudMl;
    if ([...wantedModes].every(([kind, mode]) => routing[kind] === mode)) {
      // nothing in the settings changes, so a server whose settings come from a file can move work too
      const previous = await this.databaseRepository.withLock(DatabaseLock.SystemConfigUpdate, () =>
        this.systemMetadataRepository.withConfigTransaction((_, tx) => apply(routing, tx)),
      );
      return { previous };
    }

    let previous: MlPlacementDto[] = [];
    const { oldConfig, newConfig } = await this.updateConfigExclusively(async (config, tx) => {
      const { cloudMl } = config.frameleafCloud;
      previous = await apply({ ...cloudMl.routing }, tx!);
      for (const [kind, mode] of wantedModes) cloudMl.routing[kind] = mode;
    });
    await this.recordConfigChange(oldConfig, newConfig, auth, { kind: 'settings' });
    await this.eventRepository.emit('ConfigUpdate', { oldConfig, newConfig });
    return { previous };
  }

  private async readPlacements(
    repository: MlDestinationRepository,
    placements: MlPlacementDto[],
    routing: CloudRouting,
  ): Promise<MlPlacementDto[]> {
    const [order, destinations, stored, choices] = await Promise.all([
      repository.getProcessingOrder(),
      repository.getAll(),
      repository.getRouteStates(),
      repository.getDesktopChoices(),
    ]);
    return placements.map(({ workload, cloud }) => {
      const storedRoute = stored.find((route) => route.workload === workload);
      const kind = ROUTED_KIND[workload];
      const pinned = storedRoute?.origin === 'pinned' ? storedRoute.destinationId : null;
      const desktopId = choices[workload]?.deviceId;
      return {
        workload,
        sources: followsMainOrder(order, workload, storedRoute)
          ? null
          : sourcesFor(order, workload, { storedRoute, destinations }),
        ...(pinned && { destinationId: pinned }),
        ...(desktopId && { desktopId }),
        ...(cloud && kind && { cloud: routing[kind] }),
      };
    });
  }

  /** Writes one placement. `destinationId` and `desktopId` each name the one place, so they exclude each other. */
  private async place(
    repository: MlDestinationRepository,
    { workload, sources, destinationId, desktopId }: MlPlacementDto,
  ) {
    if (destinationId && desktopId) {
      throw new BadRequestException('Name one computer');
    }
    if (destinationId) {
      const destination = await repository.getById(destinationId);
      if (!destination) throw new NotFoundException('Destination not found');
      if (!sources?.includes(KIND_SOURCE[destination.kind])) {
        throw new BadRequestException(`The places named leave out ${destination.name}`);
      }
      await repository.setRoute(workload, destinationId);
      await repository.setProcessingOrder(workload, sources);
      return;
    }
    await repository.setProcessingOrder(workload, sources);
    if (sources?.length === 0) {
      await repository.clearRoute(workload);
      return;
    }
    // the desktops take work through the route this server makes on its own
    await repository.restoreDefaultRoute(workload);
    if (!desktopId) return;
    if (!sources?.includes(MlProcessingSource.Desktops)) {
      throw new BadRequestException('The places named leave out your computers');
    }
    const desktop = (await repository.getDesktopHelpers()).find(({ id }) => id === desktopId);
    if (!desktop) throw new NotFoundException('Computer not found');
    // asleep, still downloading or paused: the work waits for it as the setting says. These never pass on their own.
    const verdict = desktopCanTake(desktop).find((entry) => entry.workload === workload);
    const reason = verdict ? (desktop.household ? verdict.reason : 'own-photos-only') : 'not-supported';
    if (reason && LASTING_REASONS.has(reason)) {
      throw new ConflictException({ message: `${desktop.name} can't take ${workload}`, code: reason });
    }
    await repository.setDesktopChoice(workload, { deviceId: desktopId });
    if (!(await repository.resolveRoute(workload)).some((candidate) => candidate.desktopPool)) {
      throw new ConflictException({ message: `This server can't hand ${workload} to a computer`, code: 'no-server' });
    }
  }

  /** FL-456: the processing order, the workloads with a list of their own, and what each place can do now. */
  async getProcessingOrder(): Promise<MlProcessingOrderResponseDto> {
    const [order, rows, stored, desktops, config, behaviour, rawAffinity, choices] = await Promise.all([
      this.mlDestinationRepository.getProcessingOrder(),
      this.mlDestinationRepository.getAll(),
      this.mlDestinationRepository.getRouteStates(),
      this.mlDestinationRepository.getDesktopCounts(),
      this.getConfig({ withCache: true }),
      this.systemMetadataRepository.get(SystemMetadataKey.MlUnavailableBehaviour),
      this.systemMetadataRepository.get(DESKTOP_AFFINITY_METADATA_KEY as SystemMetadataKey),
      this.mlDestinationRepository.getDesktopChoices(),
    ]);
    const affinityParsed = DesktopAffinityConfigSchema.safeParse(rawAffinity ?? DEFAULT_DESKTOP_AFFINITY_CONFIG);
    const storedBehaviour = behaviour?.whenUnavailable ?? 'wait';
    return {
      order: order.order,
      whenUnavailable: storedBehaviour === 'fallback' ? 'wait' : storedBehaviour,
      unavailableMode: storedBehaviour,
      workloads: Object.values(MlWorkload).flatMap((workload) => {
        const storedRoute = stored.find((route) => route.workload === workload);
        return followsMainOrder(order, workload, storedRoute)
          ? []
          : [{ workload, sources: sourcesFor(order, workload, { storedRoute, destinations: rows }) }];
      }),
      sources: processingSourceStatuses(rows, desktops, config.frameleafCloud.cloudMl.enabled),
      affinity: affinityParsed.success ? affinityParsed.data : DEFAULT_DESKTOP_AFFINITY_CONFIG,
      desktops: Object.values(MlWorkload).flatMap((workload) => {
        const choice = choices[workload];
        return choice
          ? [{ workload, desktopId: choice.deviceId ?? null, ...(choice.returned && { returned: choice.returned }) }]
          : [];
      }),
    };
  }

  /** FL-456: save the main processing order. Every workload without a list of its own follows it. */
  async setProcessingOrder(dto: MlProcessingOrderUpdateDto): Promise<MlProcessingOrderResponseDto> {
    await this.mlDestinationRepository.setProcessingOrder(ML_PROCESSING_ORDER_DEFAULT_SCOPE, dto.order);
    const nextBehaviour = dto.unavailableMode ?? dto.whenUnavailable;
    if (nextBehaviour) {
      const whenUnavailable = nextBehaviour;
      // the same lock as the "computer isn't answering" notice, which writes this setting too
      await this.databaseRepository.withLock(DatabaseLock.SystemConfigUpdate, async () => {
        const stored = await this.systemMetadataRepository.get(SystemMetadataKey.MlUnavailableBehaviour);
        await this.systemMetadataRepository.set(SystemMetadataKey.MlUnavailableBehaviour, {
          ...stored,
          whenUnavailable,
        });
      });
    }
    if (dto.affinity) {
      const rawAffinity = await this.systemMetadataRepository.get(DESKTOP_AFFINITY_METADATA_KEY as SystemMetadataKey);
      const current = DesktopAffinityConfigSchema.safeParse(rawAffinity ?? DEFAULT_DESKTOP_AFFINITY_CONFIG);
      const base = current.success ? current.data : DEFAULT_DESKTOP_AFFINITY_CONFIG;
      const next = DesktopAffinityConfigSchema.parse({
        ...base,
        ...dto.affinity,
        workloads: {
          ...base.workloads,
          ...dto.affinity.workloads,
        },
      });
      await this.systemMetadataRepository.set(DESKTOP_AFFINITY_METADATA_KEY as SystemMetadataKey, next as never);
    }
    return this.getProcessingOrder();
  }

  /**
   * FL-456: give a workload a list of its own (empty keeps it off), or with null let it follow the main
   * order again. Following the main order brings back the route this server makes on its own, which the
   * Frameleaf Desktop helpers take work through.
   */
  async setWorkloadProcessingOrder(
    workload: MlWorkload,
    dto: MlWorkloadProcessingOrderUpdateDto,
  ): Promise<MlProcessingOrderResponseDto> {
    await this.mlDestinationRepository.setProcessingOrder(workload, dto.sources);
    if (dto.sources === null) {
      await this.mlDestinationRepository.restoreDefaultRoute(workload);
    }
    return this.getProcessingOrder();
  }

  /**
   * The per-request selection API over HTTP: admit `workload` against exactly the named
   * destination. Refusals surface as 4xx errors carrying the refusal code; nothing here ever
   * answers with a different destination.
   */
  async admit(id: string, dto: MlAdmissionRequestDto): Promise<MlAdmissionResponseDto> {
    const selection = await this.selectMlDestination({
      workload: dto.workload,
      destinationId: id,
      jobId: dto.jobId ?? null,
      studioFeature: dto.studioFeature ?? null,
    });
    const row = await this.require(id);
    const sample = await this.mlDestinationRepository.getThroughput(
      id,
      windowStart(ML_ESTIMATE_WINDOW_DAYS),
      dto.workload,
    );
    return {
      destinationId: selection.destinationId,
      kind: selection.kind,
      workload: selection.workload,
      health: this.healthOf(row),
      estimate: {
        sampleCount: sample.sampleCount,
        bytesPerSecond:
          sample.sampleCount > 0 && sample.durationMs > 0 ? (sample.bytesSent * 1000) / sample.durationMs : null,
        windowDays: ML_ESTIMATE_WINDOW_DAYS,
      },
    };
  }

  /**
   * What this deployment can run right now, per workload, from the persisted probe state.
   * The Studio host reads `studio`. gpuWorker and renderWorker come from render worker admission
   * (FL-95, FL-104): they are true only while an admitted session is live, unrevoked, and still
   * carries fresh conformance evidence on the engine digest its worker is pinned to (FL-42).
   */
  async getCapabilities(): Promise<MlCapabilitiesResponseDto> {
    const [rows, routes, sessions, config] = await Promise.all([
      this.mlDestinationRepository.getAll(),
      this.mlDestinationRepository.getRoutes(),
      this.renderWorkerRepository.listLiveSessions(),
      this.getConfig({ withCache: true }),
    ]);
    const now = new Date();
    const evaluated = await Promise.all(
      sessions.map(async (entry) => {
        const capabilities = await this.renderWorkerRepository.getSessionCapabilities(entry.session.id);
        const budget = evaluateApprovedRenderSession({ ...entry, capabilities, now: new Date() });
        if (!budget.valid || !capabilities) {
          return [];
        }
        // FL-2511: only a container from before this check is known to draw less without a graphics card.
        const admission = isServerEnrolledRenderWorker(entry.worker)
          ? await this.renderWorkerRepository.getLastAdmission(entry.worker.id)
          : undefined;
        const softwareRenderer = admission?.softwareRenderer === true;
        const limitedDrawing = softwareRenderer && predatesEngineSource(entry.worker, admission);
        return [
          { ...entry, capabilities, softwareRenderer, limitedDrawing, gpuMemoryBytes: Number(budget.qualifiedBytes) },
        ];
      }),
    );
    const qualified = evaluated.flat();
    const qualifiedRenderer = qualified.length > 0;
    const routed = new Map(routes.map((route) => [route.workload, route.destinationId]));
    // FL-186: Frameleaf Cloud counts as available only when the work has a model to send, the one an
    // administrator chose or the catalogue's default; Studio AI needs one for speech to text and one
    // for speech. Other destinations are unchanged.
    const choices = await readCloudModelChoices(this.mlDestinationRepository, rows);
    const hasCloudModel = (row: MlDestinationRow, workload: MlWorkload) => {
      if (row.kind !== MlDestinationKind.FrameleafCloud || !FRAMELEAF_CLOUD_ELIGIBLE_WORKLOADS.includes(workload)) {
        return true;
      }
      const verdict = storedAdmission({ destination: row, workload, spentUsd: 0, choices });
      // no model to send, or a check from before model groups that cannot tell yet
      return (
        verdict.admitted ||
        (verdict.refusal !== MlAdmissionRefusal.ModelMismatch &&
          verdict.refusal !== MlAdmissionRefusal.DestinationUnhealthy)
      );
    };

    const workloads: MlWorkloadCapabilityDto[] = Object.values(MlWorkload).map((workload) => {
      const destinations = rows.map((row) => {
        const consentGranted = hasRequiredConsent(row);
        // FL-72: restoration is never available on a local or LAN worker that is also allowed
        // library analysis, matching what admission would answer.
        const roleConflict =
          RESTORATION_ML_WORKLOADS.includes(workload) &&
          !mayMixRoles(row.kind) &&
          mlWorkerRoleOf(row.workloads) === MlWorkerRole.Mixed;
        // FL-42: a check older than the freshness window is not evidence; the destination is
        // checked again (admission always probes live) before it counts as available.
        const checkedAt = row.lastProbeAt ? new Date(row.lastProbeAt) : null;
        const stale =
          !checkedAt ||
          checkedAt.getTime() > now.getTime() ||
          now.getTime() - checkedAt.getTime() > ML_CAPABILITY_FRESHNESS_MS;
        const available =
          row.enabled &&
          consentGranted &&
          !roleConflict &&
          !stale &&
          row.workloads.includes(workload) &&
          row.lastProbeHealth === MlDestinationHealth.Healthy &&
          (row.lastProbeWorkloads ?? []).includes(workload) &&
          // FL-58: a worker that reported too little GPU memory for the workload is not offered.
          insufficientMemoryDetail(row, workload) === null &&
          hasCloudModel(row, workload);
        const gpus = row.lastProbeHardware?.gpus ?? [];
        return {
          id: row.id,
          kind: row.kind,
          name: row.name,
          health: row.lastProbeHealth,
          consentGranted,
          available,
          leavesNetwork: isCloudDestination(row.kind),
          region: row.region,
          checkedAt: checkedAt ? checkedAt.toISOString() : null,
          stale,
          acceleration: accelerationOf(row.lastProbeHardware),
          gpuMemoryBytes: gpus.length > 0 ? Math.max(...gpus.map((gpu) => gpu.memoryTotalBytes)) : null,
          servedWorkloads: row.lastProbeWorkloads,
        };
      });
      return {
        workload,
        available: destinations.some((destination) => destination.available),
        routedDestinationId: routed.get(workload) ?? null,
        cloudOnly: isCloudOnly(config.frameleafCloud.cloudMl, workload),
        destinations,
      };
    });

    const available = (workload: MlWorkload) =>
      workloads.find((entry) => entry.workload === workload)?.available ?? false;

    // FL-42: what qualified sessions verified, per destination, so the Studio host can offer only
    // exports some worker can actually produce. The server's own workers, paired desktops included,
    // share its queue, so what they can do is what "this server" can do (FL-2197).
    const byDestination = new Map<MediaOperationDestination, typeof qualified>();
    for (const entry of qualified) {
      const [destination] = renderDestinationsOf(entry.worker);
      const list = byDestination.get(destination) ?? [];
      list.push(entry);
      byDestination.set(destination, list);
    }
    const render = [...byDestination].map(([destination, entries]) => {
      const memories = entries
        .map(({ gpuMemoryBytes }) => gpuMemoryBytes)
        .filter((value): value is number => value !== null);
      const precisions = entries.map(({ session }) => session.colorPrecision ?? SDR_ONLY);
      return {
        destination,
        gpuMemoryBytes: memories.length > 0 ? Math.max(...memories) : null,
        codecs: [...new Set(entries.flatMap(({ session }) => session.codecs ?? []))].toSorted(),
        maxBitDepth: Math.max(...precisions.map((precision) => precision.maxBitDepth)),
        hdr10: precisions.some((precision) => precision.hdr10),
        dolbyVision: precisions.some((precision) => precision.dolbyVision),
        sessions: entries.length,
        candidates: entries
          .filter(
            ({ worker, session }) =>
              worker.kinds.includes(MediaOperationKind.StudioExport) &&
              session.scopes.includes(MediaOperationKind.StudioExport),
          )
          .map(({ worker, session, capabilities, softwareRenderer, limitedDrawing, gpuMemoryBytes }) => {
            // Paired captions need the session to be bound to the engine it was enrolled with.
            const bound = !!worker.engineDigest && worker.engineDigest === session.engineDigest;
            const paired = (subtitleMode: 'sidecar' | 'embedded') =>
              bound
                ? STUDIO_EXPORT_FORMATS.filter((format) => {
                    const output = (resolution: string) =>
                      requiredOutput({ format, subtitleMode, color: 'preserve', resolution, quality: 'high' });
                    // Any resolution (v2 profile), or the legacy 720p MP4/H.264 profile.
                    return [output('1080p'), output('720p')].some(
                      (required) => !!required && provesOutput(capabilities ?? null, required),
                    );
                  })
                : [];
            const sidecar = paired('sidecar');
            const embedded = paired('embedded');
            const named = hdrMasterFormats(capabilities?.formats);
            const hdrFormats = named && STUDIO_EXPORT_FORMATS.filter((format) => named.includes(format));
            return {
              gpuMemoryBytes,
              outputFormats: STUDIO_EXPORT_FORMATS.filter((format) =>
                provesOutput(capabilities ?? null, requiredOutput({ format })!),
              ),
              ...(sidecar.length > 0 && { sidecarOutputFormats: sidecar }),
              ...(embedded.length > 0 && { embeddedOutputFormats: embedded }),
              // FL-563: the session derives and renders vertical and square exports.
              ...(capabilities?.formats.includes(REFRAME_PROFILE) && { reframe: true }),
              ...(softwareRenderer && { softwareRenderer: true }),
              ...(limitedDrawing && { limitedDrawing: true }),
              ...(capabilities?.formats.includes(LANDSCAPE_REFRAME_PROFILE) && { landscapeReframe: true }),
              // FL-674: its 10-bit formats are offered for an SDR picture only when it writes one.
              ...(capabilities?.formats.includes(SDR_TEN_BIT_PROFILE) && { sdrTenBit: true }),
              // FL-2511: HDR only in the formats it wrote as an HDR master, when it says which.
              ...(hdrFormats && { hdrOutputFormats: hdrFormats }),
              ...(session.colorPrecision ?? SDR_ONLY),
            };
          }),
      };
    });

    return {
      workloads,
      studio: {
        gpuWorker: qualifiedRenderer,
        renderWorker: qualifiedRenderer,
        previewWorker: qualified.some((entry) => supportsLocalRenderKind(entry, MediaOperationKind.StudioPreview)),
        previewStreamWorker: qualified.some((entry) =>
          supportsLocalRenderKind(entry, MediaOperationKind.StudioPreviewStream),
        ),
        restorationWorker: available(MlWorkload.RestorationFaithful) || available(MlWorkload.RestorationCreative),
        transcriptionWorker: available(MlWorkload.StudioAi),
        // FL-561: music for Make a movie runs on this server or a home-network worker that serves
        // Studio AI. Frameleaf Cloud has no music workload yet (FL-181), so it never counts here.
        generationWorker:
          workloads
            .find((entry) => entry.workload === MlWorkload.StudioAi)
            ?.destinations.some((destination) => destination.available && !destination.leavesNetwork) ?? false,
        render,
      },
      probedAt: new Date().toISOString(),
    };
  }

  private async require(id: string): Promise<MlDestinationRow> {
    const row = await this.mlDestinationRepository.getById(id);
    if (!row) {
      throw new NotFoundException(`Machine learning destination ${id} does not exist`);
    }
    return row;
  }

  private async assertValidDestinationUrl(rawUrl: string, kind: MlDestinationKind): Promise<void> {
    const allowLoopback = kind === MlDestinationKind.Local;
    try {
      const parsed = checkSafeEndpointUrl(rawUrl, { allowHttp: true, allowLoopback });
      await assertEndpointHostResolvesSafely(parsed, { allowLoopback });
    } catch (error) {
      if (error instanceof PublicFetchError || error instanceof TypeError) {
        throw new BadRequestException(error.message);
      }
      throw error;
    }
  }

  private uniqueWorkloads(workloads: MlWorkload[]): MlWorkload[] {
    return [...new Set(workloads)];
  }

  /**
   * FL-72: library analysis and restoration never share a local or LAN worker; Frameleaf Cloud runs
   * only the workloads it offers (FL-159). The shared-hardware flag only means something on a local
   * or LAN restoration worker.
   */
  private assertWorkloadPolicy(kind: MlDestinationKind, workloads: MlWorkload[], sharesLibraryHardware: boolean) {
    const problem = workloadPolicyProblem(kind, workloads);
    if (problem) {
      throw new BadRequestException(problem);
    }
    if (sharesLibraryHardware && workloads.every((workload) => !RESTORATION_ML_WORKLOADS.includes(workload))) {
      throw new BadRequestException(
        'Only a restoration worker can be marked as sharing hardware with library analysis',
      );
    }
    if (sharesLibraryHardware && isCloudDestination(kind)) {
      throw new BadRequestException('A cloud worker cannot share a GPU with library analysis on this network');
    }
  }

  private healthOf(row: MlDestinationRow): MlDestinationHealthStateDto {
    return mlDestinationHealthOf(row);
  }

  private async toDto(row: MlDestinationRow): Promise<MlDestinationResponseDto> {
    const spentUsd =
      row.budgetLimitUsd === null
        ? 0
        : await this.mlDestinationRepository.getSpend(row.id, windowStart(ML_BUDGET_WINDOW_DAYS));
    return mapMlDestination(row, spentUsd);
  }
}
