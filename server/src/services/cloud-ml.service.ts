import { BadRequestException, ForbiddenException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import type { SystemConfig } from 'src/config.js';
import type { ArgOf } from 'src/repositories/event.repository.js';
import type { CloudMlGateway } from 'src/repositories/frameleaf-cloud-ml.repository.js';
import type { MachineLearningHardwareResponse, MlEndpointProbe } from 'src/repositories/machine-learning.repository.js';
import type { MlDestinationRow } from 'src/repositories/ml-destination.repository.js';
import type { FrameleafMlWallet } from 'src/types.js';
import type { SystemNotificationTemplate } from 'src/utils/notification-locale.js';
import { OnEvent } from 'src/decorators.js';
import {
  CloudMlCatalogResponseDto,
  CloudMlConsentHistoryResponseDto,
  CloudMlConsentTermsDto,
  CloudMlConsentTermsQueryDto,
  CloudMlDestinationCreateDto,
  CloudMlModelChoiceUpdateDto,
  CloudMlModelChoicesResponseDto,
  CloudMlSettlementsResponseDto,
  CloudMlStatusResponseDto,
  CloudMlWalletDto,
  CloudMlWalletUpdateDto,
} from 'src/dtos/cloud-ml.dto.js';
import { MlDestinationResponseDto } from 'src/dtos/ml-destination.dto.js';
import {
  FRAMELEAF_CLOUD_ELIGIBLE_WORKLOADS,
  FrameleafWorker,
  MachineLearningHardwareAcceleration,
  MediaOperationKind,
  MediaOperationStatus,
  MlAdmissionRefusal,
  MlDestinationKind,
  MlWorkload,
  NotificationLevel,
  NotificationType,
  SystemMetadataKey,
} from 'src/enum.js';
import { BaseService } from 'src/services/base.service.js';
import { CLOUD_DESCRIPTION_BACKFILL_MAX } from 'src/utils/cloud-description-batch.js';
import {
  type CloudLibraryWorkload,
  appWorkloadOfLibrary,
  cloudLibraryDestination,
  nextCloudLibraryBatchAt,
} from 'src/utils/cloud-library-batch.js';
import { CloudMlJobSnapshotSchema, cloudRestorationLimit, parseCloudMlJobResult } from 'src/utils/cloud-ml-job.js';
import { CLOUD_IDENTITY_WORKLOADS, isCloudIdentityWorkload, matchLocalModels } from 'src/utils/cloud-model-identity.js';
import {
  CloudConnectionState,
  CloudGatewayResolution,
  CloudMlGatewayDeps,
  resolveCloudGateway,
} from 'src/utils/frameleaf-cloud-gateway.js';
import {
  CLOUD_MODEL_GROUPS,
  CLOUD_WORKLOADS_NOT_SENT,
  CloudCatalog,
  CloudErrorCode,
  CloudModelGroup,
  CloudProbeFacts,
  CloudUsage,
  CloudWallet,
  FrameleafCloudError,
  catalogDefaults,
  catalogGroupKey,
  cloudAddressProblem,
  cloudDefaultGroupFor,
  cloudErrorCode,
  cloudFactsFromCapabilities,
  cloudRateLimitOf,
  compareConsentVersions,
  isCloudModelGroup,
  knownWorkloads,
  offeredCatalogModels,
  stepUpUrl,
  workloadForCatalogEntry,
} from 'src/utils/frameleaf-cloud.js';
import { TERMINAL_MEDIA_OPERATION_STATUSES } from 'src/utils/media-operation.js';
import { isCustomClipModelName } from 'src/utils/misc.js';
import { mapMlDestination } from 'src/utils/ml-destination-dto.js';
import { ML_BUDGET_WINDOW_DAYS, cloudRouteAllows, workloadPolicyProblem } from 'src/utils/ml-destination.js';
import { localNotificationText } from 'src/utils/preferences.js';

/** How many settled charges the processing section lists. */
const CLOUD_ML_SETTLEMENT_LIMIT = 50;

/** How long the count of photos waiting for a description backfill is remembered. */
const CLOUD_ML_WAITING_DESCRIPTIONS_TTL_MS = 60_000;

/** How far back a usage reconcile looks for settlements. */
export const CLOUD_ML_USAGE_WINDOW_DAYS = 30;

const emptyFeatures = {
  identityNames: false,
  medicalSignals: false,
  ocrAddon: false,
  smartSearch: false,
  faceRecognition: false,
};

/** Raising the daily cap or turning automatic top-up on is confirmed by the account owner (FL-177). */
export const WALLET_STEP_UP_MESSAGE =
  'Raise the daily cap or turn on automatic top-up in your Frameleaf account. This server can only lower the cap or turn automatic top-up off.';

const refusedFacts = (refusal: MlAdmissionRefusal, detail: string, region: string | null = null): CloudProbeFacts => ({
  region,
  consentRequiredVersion: null,
  consentRecordedVersion: null,
  features: emptyFeatures,
  entitled: false,
  balanceUsd: 0,
  heldUsd: 0,
  dailyCapUsd: null,
  spentTodayUsd: 0,
  limits: {},
  catalogEtag: null,
  modelIds: [],
  modelWorkloads: {},
  refusal: { refusal, detail },
});

/**
 * Frameleaf Cloud as the processing destination (FL-159, CLD-201; replaces the previous GPU-provider
 * integration per the FL-146 owner decision of 2026-09-25).
 *
 * - The destination row exists only after `createDestination` (`POST admin/cloud/ml/destination`):
 *   never from configuration or a seed, never with a URL or token.
 * - `probe` is the check `MachineLearningRepository.probe` delegates to for the cloud destination: it
 *   reads `/ping`, `/capabilities`, `/hardware` and `/v2/catalog` from the regional gateway and
 *   turns the answer (or the error envelope) into `CloudProbeFacts` that admission decides on.
 * - Nothing is contacted unless `FRAMELEAF_CLOUD_URL` is configured, the server is linked, and
 *   Frameleaf Cloud processing is turned on. Every failure refuses the cloud destination; no work is
 *   ever moved to another destination.
 */
@Injectable()
export class CloudMlService extends BaseService {
  private lastProbe?: { at: number; probe: MlEndpointProbe };
  private waitingDescriptions?: { at: number; count: number };

  /**
   * FL-168 (prototype: "Turning this off cancels waiting cloud jobs and returns their held credit"):
   * turning Frameleaf Cloud processing off cancels every unfinished cloud job and description batch.
   * One nobody holds yet (queued or paused, so never sent) ends at once and is reconciled like any
   * other cancel; one a worker holds is stopped by it, which cancels the cloud job, so Frameleaf Cloud
   * releases what the AI Wallet held for it and charges only GPU time already used. Every
   * microservices worker hears the change; a cancel already asked for is not asked for again.
   */
  @OnEvent({ name: 'ConfigUpdate', workers: [FrameleafWorker.Microservices], server: true })
  async onConfigUpdate({ oldConfig, newConfig }: ArgOf<'ConfigUpdate'>) {
    if (!oldConfig.frameleafCloud.cloudMl.enabled || newConfig.frameleafCloud.cloudMl.enabled) {
      return;
    }
    const unfinished = await this.mediaOperationRepository.listUnfinishedOfKinds([
      MediaOperationKind.CloudMlJob,
      MediaOperationKind.CloudDescriptionBatch,
      MediaOperationKind.CloudLibraryBatch,
    ]);
    let cancelled = 0;
    for (const operation of unfinished) {
      if (operation.status === MediaOperationStatus.Cancelling) {
        continue;
      }
      if (await this.mediaOperationRepository.requestCancel(operation.id, operation.ownerId)) {
        cancelled++;
      }
    }
    if (cancelled > 0) {
      this.logger.log(`Frameleaf Cloud processing turned off: cancelled ${cancelled} unfinished cloud job(s)`);
    }
  }

  @OnEvent({ name: 'AppBootstrap' })
  async onBootstrap() {
    this.machineLearningRepository.setCloudProber(({ maxAgeMs, includeHardware }) =>
      this.probe(maxAgeMs, includeHardware),
    );
    if (this.configRepository.getWorker() === FrameleafWorker.Api) {
      await this.deliverMigrationNotice();
    }
  }

  @OnEvent({ name: 'AppShutdown' })
  onShutdown() {
    this.machineLearningRepository.setCloudProber(null);
  }

  /** What the Frameleaf Cloud processing section shows. Contacts the cloud only when linked and turned on. */
  async getStatus(): Promise<CloudMlStatusResponseDto> {
    const config = await this.getConfig({ withCache: false });
    const enabled = config.frameleafCloud.cloudMl.enabled;
    const destination = await this.findDestination();
    const resolution = await resolveCloudGateway(this.gatewayDeps());
    const wallet = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafMlWallet);

    const status: CloudMlStatusResponseDto = {
      connection: resolution.state,
      detail: resolution.state === CloudConnectionState.Ready ? null : resolution.detail,
      enabled,
      region: resolution.link?.dataRegion ?? destination?.region ?? null,
      entitled: destination?.lastProbeCloud?.refusal ? null : (destination?.lastProbeCloud?.entitled ?? null),
      destination: destination ? await this.toDto(destination) : null,
      consent: null,
      wallet: wallet ? this.toWalletDto(wallet) : null,
      // FL-455: what the consent dialog and the destination form may offer for smart search and faces
      matchedModelWorkloads: CLOUD_IDENTITY_WORKLOADS.filter(
        (workload) => destination?.lastProbeCloud?.localModels?.[workload] !== undefined,
      ),
      waiting: await this.waitingWork(config, destination, resolution.state),
      checkedAt: new Date().toISOString(),
    };
    if (resolution.state !== CloudConnectionState.Ready) {
      return status;
    }

    try {
      const consent = await this.frameleafCloudMlRepository.getConsent(resolution.gateway);
      const accepted = destination?.consentVersion ?? null;
      status.consent = {
        requiredVersion: consent.requiredVersion,
        recordedVersion: consent.recordedVersion,
        acceptedVersion: accepted,
        features: { ...emptyFeatures, ...consent.features },
        summary: consent.summary,
        documentUrl: consent.documentUrl,
        // FC-62: the required version only goes up, and never below one this server already accepted
        outdated: accepted !== null && compareConsentVersions(accepted, consent.requiredVersion) < 0,
      };
      status.wallet = this.toWalletDto(await this.refreshWallet(resolution.gateway));
      // Settled costs are applied by `POST admin/cloud/ml/usage` (update permission), never by this read.
    } catch (error) {
      if (!(error instanceof FrameleafCloudError)) {
        throw error;
      }
      status.connection = CloudConnectionState.Unavailable;
      status.detail = error.message;
    }
    return status;
  }

  /**
   * Work that hasn't started yet, and why, for "Waiting for Frameleaf Cloud". Smart search and faces follow
   * what `CloudLibraryBatchService.batchQueued` will do with each photo on its queue: held while processing
   * is off, held for want of this server's model, sent back to its own job when the work is routed elsewhere
   * (so not counted), and otherwise waiting for the next batch.
   */
  private async waitingWork(
    config: SystemConfig,
    destination: MlDestinationRow | undefined,
    connection: CloudConnectionState,
  ): Promise<CloudMlStatusResponseDto['waiting']> {
    const queue = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudLibraryQueue);
    const items = queue?.items ?? [];
    const { enabled } = config.frameleafCloud.cloudMl;
    const now = new Date();
    const waitingFor = async (workload: CloudLibraryWorkload) => {
      const waiting = items.filter((item) => item.workload === workload);
      const appWorkload = appWorkloadOfLibrary(workload);
      const routed =
        enabled &&
        waiting.length > 0 &&
        !(workload === 'clip' && isCustomClipModelName(config.machineLearning.clip.modelName))
          ? await cloudLibraryDestination(this.mlDestinationRepository, appWorkload)
          : undefined;
      if (!routed) {
        return { photos: 0, nextBatchAt: null, noMatchingModel: 0 };
      }
      return routed.lastProbeCloud?.localModels?.[appWorkload]
        ? { photos: waiting.length, nextBatchAt: nextCloudLibraryBatchAt(waiting, now), noMatchingModel: 0 }
        : { photos: 0, nextBatchAt: null, noMatchingModel: waiting.length };
    };
    const [smartSearch, faces] = await Promise.all([waitingFor('clip'), waitingFor('face')]);
    return {
      smartSearch,
      faces,
      queuedWhileOff: enabled ? 0 : items.length,
      descriptionsForBackfill: await this.descriptionsForBackfill(config, destination, connection, now.getTime()),
    };
  }

  /** Bounded and briefly remembered: this read is on a status every Cloud settings page makes. */
  private async descriptionsForBackfill(
    config: SystemConfig,
    destination: MlDestinationRow | undefined,
    connection: CloudConnectionState,
    now: number,
  ): Promise<number> {
    const { enabled, autoDescribe, routing } = config.frameleafCloud.cloudMl;
    if (
      connection !== CloudConnectionState.Ready ||
      !destination ||
      !enabled ||
      autoDescribe.enabled ||
      routing.descriptions === 'local'
    ) {
      return 0;
    }
    if (this.waitingDescriptions && now - this.waitingDescriptions.at < CLOUD_ML_WAITING_DESCRIPTIONS_TTL_MS) {
      return this.waitingDescriptions.count;
    }
    const [count, inBatches] = await Promise.all([
      this.assetJobRepository.countPhotosWithoutDescription(CLOUD_DESCRIPTION_BACKFILL_MAX),
      this.mediaOperationRepository.getOpenCloudDescriptionAssetIds(),
    ]);
    const waiting = Math.max(0, count - inBatches.size);
    this.waitingDescriptions = { at: now, count: waiting };
    return waiting;
  }

  /**
   * `GET admin/cloud/ml/consent/terms` (FC-62): the terms Frameleaf Cloud asks this server to accept for
   * the features the administrator chose, read from the cloud each time. The consent dialog shows them
   * and accepts exactly that version and text digest.
   */
  async getConsentTerms(dto: CloudMlConsentTermsQueryDto): Promise<CloudMlConsentTermsDto> {
    const gateway = await this.requireGateway();
    try {
      const terms = await this.frameleafCloudMlRepository.getConsent(gateway, {
        identityNames: dto.identityNames ?? false,
        medicalSignals: dto.medicalSignals ?? false,
        // FL-455: named only when chosen
        ...(dto.smartSearch && { smartSearch: true }),
        ...(dto.faceRecognition && { faceRecognition: true }),
      });
      return {
        requiredVersion: terms.requiredVersion,
        recordedVersion: terms.recordedVersion,
        summary: terms.summary,
        textSha256: terms.textSha256,
        documentUrl: terms.documentUrl,
      };
    } catch (error) {
      if (error instanceof FrameleafCloudError) {
        throw new ServiceUnavailableException(`Frameleaf Cloud did not answer with its terms: ${error.message}`);
      }
      throw error;
    }
  }

  /** `POST admin/cloud/ml/destination`: the only way the Frameleaf Cloud destination is created. */
  async createDestination(dto: CloudMlDestinationCreateDto): Promise<MlDestinationResponseDto> {
    const workloads = [...new Set(dto.workloads)];
    const problem = workloadPolicyProblem(MlDestinationKind.FrameleafCloud, workloads);
    if (problem) {
      throw new BadRequestException(problem);
    }
    if (await this.findDestination()) {
      throw new BadRequestException('Frameleaf Cloud is already added; change it instead');
    }
    const resolution = await resolveCloudGateway(this.gatewayDeps());
    if (
      resolution.state === CloudConnectionState.NotConfigured ||
      resolution.state === CloudConnectionState.NotLinked
    ) {
      throw new BadRequestException(resolution.detail);
    }
    const row = await this.mlDestinationRepository.create({
      kind: MlDestinationKind.FrameleafCloud,
      name: dto.name,
      url: null,
      authToken: null,
      // Added switched on but unusable until consent is recorded; never routed automatically.
      enabled: true,
      workloads,
      budgetLimitUsd: dto.budgetLimitUsd ?? null,
      maxRuntimeMinutes: null,
      maxUploadBytes: null,
      sharesLibraryHardware: false,
      region: resolution.link?.dataRegion ?? null,
    });
    return this.toDto(row);
  }

  /** The AI Wallet, read now from Frameleaf Cloud and cached for the section and the overview. */
  async getWallet(): Promise<CloudMlWalletDto> {
    const gateway = await this.requireGateway();
    return this.toWalletDto(await this.refreshWallet(gateway));
  }

  /**
   * Change the account's daily cap or automatic top-up (`PATCH /v2/wallet`). Card details never
   * pass through this server: automatic top-up uses the payment method saved on frameleaf.cloud.
   *
   * FL-177 (as-built decision #22): with this server's token Frameleaf Cloud only accepts changes
   * that reduce spend (a lower cap, automatic top-up off). Raising the cap or turning automatic
   * top-up on needs the account owner in the account app, so the cloud answers 403
   * `step-up-required`; that becomes a 403 here and the account-app page it names is kept for the
   * wallet's links.
   */
  async updateWallet(dto: CloudMlWalletUpdateDto): Promise<CloudMlWalletDto> {
    const gateway = await this.requireGateway();
    const settings = {
      ...(dto.dailyCapUsd !== undefined && { dailyCapUsd: dto.dailyCapUsd }),
      ...(dto.autoTopUp !== undefined && { autoTopUp: dto.autoTopUp }),
    };
    if (Object.keys(settings).length === 0) {
      throw new BadRequestException('Nothing to change');
    }
    let wallet: CloudWallet;
    try {
      wallet = await this.frameleafCloudMlRepository.updateWallet(gateway, settings);
    } catch (error) {
      if (cloudErrorCode(error) === CloudErrorCode.StepUpRequired) {
        const cloudUrl = this.configRepository.getEnv().frameleafCloud.url;
        const settingsUrl = cloudUrl ? stepUpUrl(cloudUrl, error) : null;
        if (settingsUrl) {
          await this.rememberSettingsUrl(settingsUrl);
        }
        // the code lets the web app tell this refusal from any other 403
        throw new ForbiddenException({
          message: WALLET_STEP_UP_MESSAGE,
          error: 'Forbidden',
          statusCode: 403,
          code: 'step-up-required',
        });
      }
      if (error instanceof FrameleafCloudError) {
        throw new BadRequestException(error.message);
      }
      throw error;
    }
    return this.toWalletDto(await this.cacheWallet({ ...wallet }, wallet.topUpUrl, this.cloudLink(wallet.settingsUrl)));
  }

  /** Keep the account-app page a step-up answer named, so the wallet can link to it. */
  private async rememberSettingsUrl(settingsUrl: string) {
    try {
      const previous = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafMlWallet);
      if (previous && previous.settingsUrl !== settingsUrl) {
        await this.systemMetadataRepository.set(SystemMetadataKey.FrameleafMlWallet, { ...previous, settingsUrl });
      }
    } catch (error) {
      this.logger.warn(`Could not keep the Frameleaf account wallet address: ${error}`);
    }
  }

  /** An account-app address from the cloud, only when it is https on the configured cloud. */
  private cloudLink(value: string | null): string | null {
    const cloudUrl = this.configRepository.getEnv().frameleafCloud.url;
    return value && cloudUrl && !cloudAddressProblem(cloudUrl, 'account address', value) ? value : null;
  }

  /**
   * The models Frameleaf Cloud offers now, for the model picker (FL-183: the FC-34 catalogue). The
   * model's identity is its SKU (`id`) and revision (`fingerprint`); `name` is the catalogue label and
   * `description` its display-only model and GPU names, never sent back. Prices are per metered
   * second. Entries the contract refuses are left out.
   */
  async getCatalog(): Promise<CloudMlCatalogResponseDto> {
    const gateway = await this.requireGateway();
    const catalog = await this.callCloud(() => this.frameleafCloudMlRepository.getCatalog(gateway));
    this.warnRefusedEntries(catalog);
    return {
      models: offeredCatalogModels(catalog).map((model) => {
        const workload = workloadForCatalogEntry(model.workload, model.mode);
        const group = catalogGroupKey(model.workload, model.mode);
        return {
          id: model.sku,
          workload,
          group: isCloudModelGroup(group) ? group : null,
          name: model.label,
          modelName: model.display.model,
          localModel: model.identity?.name ?? null,
          description: [
            `${model.display.model}, ${model.display.gpu}`,
            `Start fee ${model.rate.startFeeUsd} USD per worker`,
            model.notice,
          ]
            .filter(Boolean)
            .join('. '),
          fingerprint: model.rev,
          pricingUnit: 'second',
          priceUsd: model.rate.perSecondUsd,
          rank: model.rank,
          // FL-186: the catalogue's recommendation for the model's group. Studio AI never takes a
          // default (it has no group), so none of its models is shown as one.
          isDefault: model.default && workload !== null && cloudDefaultGroupFor(workload) !== null,
        };
      }),
    };
  }

  /**
   * The Frameleaf Cloud model an administrator chose for every model group (FL-186), null where the
   * group uses the catalogue's default. Read from this server only; the cloud is not contacted.
   */
  async getModelChoices(): Promise<CloudMlModelChoicesResponseDto> {
    const rows = await this.mlDestinationRepository.getCloudModelChoices();
    const chosen = new Map(rows.map((row) => [row.modelGroup, row.modelId]));
    // FL-2358: a group whose work is never sent to the cloud (voice-over) has no choice to make
    const groups = CLOUD_MODEL_GROUPS.filter((group) => !CLOUD_WORKLOADS_NOT_SENT.has(group));
    return { choices: groups.map((group) => ({ group, modelId: chosen.get(group) ?? null })) };
  }

  /**
   * Choose the Frameleaf Cloud model of one model group (FL-186), or go back to the catalogue's default
   * with null. The SKU must be one the catalogue offers now for exactly this group: a faithful model is
   * refused for creative restoration, and a speech model for speech to text. The choice holds whatever
   * the workload's route points at, and a cloud job of this group names it.
   */
  async setModelChoice(
    group: CloudModelGroup,
    dto: CloudMlModelChoiceUpdateDto,
  ): Promise<CloudMlModelChoicesResponseDto> {
    if (dto.modelId === null) {
      await this.mlDestinationRepository.clearCloudModelChoice(group);
      return this.getModelChoices();
    }
    const modelId = dto.modelId;
    const gateway = await this.requireGateway();
    const catalog = await this.callCloud(() => this.frameleafCloudMlRepository.getCatalog(gateway));
    const model = offeredCatalogModels(catalog).find((entry) => entry.sku === modelId);
    if (!model) {
      throw new BadRequestException(`The model ${modelId} is not in the Frameleaf Cloud catalogue`);
    }
    if (catalogGroupKey(model.workload, model.mode) !== group) {
      throw new BadRequestException(`The model ${modelId} does not run ${group} in the Frameleaf Cloud catalogue`);
    }
    await this.mlDestinationRepository.setCloudModelChoice(group, modelId);
    return this.getModelChoices();
  }

  /** A catalogue entry the contract refuses is never offered; say so once per read. */
  private warnRefusedEntries(catalog: CloudCatalog | null) {
    if (catalog && catalog.refused > 0) {
      this.logger.warn(
        `Frameleaf Cloud's catalogue has ${catalog.refused} ${catalog.refused === 1 ? 'problem' : 'problems'} this server does not accept: a refused entry is not offered, and a group marking two defaults has none`,
      );
    }
  }

  /** Every consent recorded for the Frameleaf Cloud destination, newest first. */
  async getConsentHistory(): Promise<CloudMlConsentHistoryResponseDto> {
    const destination = await this.findDestination();
    if (!destination) {
      return { records: [] };
    }
    const rows = await this.frameleafConsentRepository.getHistory(destination.id);
    return {
      records: rows.map((row) => ({
        version: row.version,
        features: { ...emptyFeatures, ...row.features },
        acceptedBy: row.acceptedBy,
        acceptedAt: new Date(row.acceptedAt).toISOString(),
        revokedAt: row.revokedAt ? new Date(row.revokedAt).toISOString() : null,
      })),
    };
  }

  /**
   * Recent cloud work, newest first (FL-159): every cloud job this server sent once it ended, and every other
   * settled charge. FL-2360: a job is listed from its own record, so it says how it really ended and when,
   * with the model and estimate it was sent with, including a cancelled one; its settlement adds the cost.
   * An accounting row alone only knows when the job was admitted, and that it was.
   */
  async getSettlements(): Promise<CloudMlSettlementsResponseDto> {
    const destination = await this.findDestination();
    if (!destination) {
      return { items: [] };
    }
    const [rows, jobs] = await Promise.all([
      this.mlDestinationRepository.getSettlements(destination.id, CLOUD_ML_SETTLEMENT_LIMIT),
      this.mediaOperationRepository.listRecentCloudMlJobs(CLOUD_ML_SETTLEMENT_LIMIT),
    ]);
    // What each charge is made of (model, GPU time, workers, the estimate shown) comes from the cloud's
    // usage record when it answers; the local rows stand on their own when it does not.
    const details = new Map<string, CloudUsage['items'][number]>();
    const resolution = await resolveCloudGateway(this.gatewayDeps());
    if (resolution.state === CloudConnectionState.Ready && rows.length + jobs.length > 0) {
      const since = new Date(Date.now() - CLOUD_ML_USAGE_WINDOW_DAYS * 24 * 60 * 60 * 1000);
      const usage = await this.frameleafCloudMlRepository.getUsage(resolution.gateway, since).catch(() => null);
      this.warnRefusedUsage(usage);
      for (const item of usage?.items ?? []) {
        details.set(item.jobId, item);
      }
    }
    const settledRows = new Map(rows.map((row) => [row.cloudJobId!, row]));
    const usageOf = (cloudJobId: string) => {
      const detail = details.get(cloudJobId);
      return {
        computeSku: detail?.computeSku ?? null,
        gpuSeconds: detail?.gpuSeconds ?? null,
        workers: detail?.workers ?? null,
      };
    };
    const cloudJobIdOf = (job: (typeof jobs)[number]) =>
      parseCloudMlJobResult(job.result).job?.jobId ?? job.remoteJobId;
    // A job still running is listed once it ends, even when Frameleaf Cloud already reported a charge for it.
    const running = new Set(
      jobs.filter((job) => !TERMINAL_MEDIA_OPERATION_STATUSES.includes(job.status)).map((job) => cloudJobIdOf(job)),
    );
    const fromJobs = jobs.flatMap((job) => {
      const snapshot = CloudMlJobSnapshotSchema.safeParse(job.snapshot);
      const result = parseCloudMlJobResult(job.result);
      const cloudJobId = cloudJobIdOf(job);
      if (!snapshot.success || !cloudJobId || running.has(cloudJobId)) {
        return [];
      }
      const row = settledRows.get(cloudJobId);
      const detail = details.get(cloudJobId);
      const outcome =
        job.status === MediaOperationStatus.Completed
          ? ('succeeded' as const)
          : job.status === MediaOperationStatus.Cancelled
            ? ('cancelled' as const)
            : ('failed' as const);
      const costUsd = row ? Number(row.costUsd) : (result.cost?.totalUsd ?? null);
      return [
        {
          cloudJobId,
          workload: snapshot.data.appWorkload,
          jobName: row?.jobName ?? MediaOperationKind.CloudMlJob,
          succeeded: outcome === 'succeeded',
          outcome,
          settled: costUsd !== null,
          costUsd: costUsd ?? 0,
          credits: row?.credits === null || row?.credits === undefined ? null : Number(row.credits),
          finishedAt: new Date(job.finishedAt ?? row?.finishedAt ?? job.createdAt).toISOString(),
          modelSku: detail?.modelSku ?? snapshot.data.model.sku,
          modelName: snapshot.data.model.label,
          ...usageOf(cloudJobId),
          estimateUsd: detail?.estimateUsd ?? snapshot.data.approved.p50Usd,
        },
      ];
    });
    const listed = new Set(fromJobs.map((item) => item.cloudJobId));
    const others = rows
      .filter((row) => !listed.has(row.cloudJobId!) && !running.has(row.cloudJobId!))
      .map((row) => {
        const detail = details.get(row.cloudJobId!);
        const succeeded = row.outcome === 'success';
        return {
          cloudJobId: row.cloudJobId!,
          workload: row.workload,
          jobName: row.jobName,
          succeeded,
          outcome: succeeded ? ('succeeded' as const) : ('failed' as const),
          settled: true,
          costUsd: Number(row.costUsd),
          credits: row.credits === null ? null : Number(row.credits),
          finishedAt: new Date(row.finishedAt).toISOString(),
          modelSku: detail?.modelSku ?? null,
          modelName: null,
          ...usageOf(row.cloudJobId!),
          estimateUsd: detail?.estimateUsd ?? null,
        };
      });
    return {
      items: [...fromJobs, ...others]
        .toSorted((a, b) => Date.parse(b.finishedAt) - Date.parse(a.finishedAt))
        .slice(0, CLOUD_ML_SETTLEMENT_LIMIT),
    };
  }

  /**
   * Apply Frameleaf Cloud settlements (`GET /v2/usage`) to the accounting rows of their jobs, so
   * `ml_workload_accounting.costUsd`, `credits` and the destination's spend reflect what was charged.
   */
  async reconcileUsage(): Promise<{ settled: number }> {
    const gateway = await this.requireGateway();
    const since = new Date(Date.now() - CLOUD_ML_USAGE_WINDOW_DAYS * 24 * 60 * 60 * 1000);
    const usage = await this.callCloud(() => this.frameleafCloudMlRepository.getUsage(gateway, since));
    // FL-183: an item the contract refuses is left out and logged; every other settlement still applies
    this.warnRefusedUsage(usage);
    const settled = await this.mlDestinationRepository.applySettlements(
      usage.items.map((item) => ({ cloudJobId: item.jobId, costUsd: item.settledUsd, credits: item.credits })),
    );
    return { settled };
  }

  /** A usage item the contract refuses is not applied from the report; say so once per read. */
  private warnRefusedUsage(usage: CloudUsage | null) {
    if (usage && usage.refused > 0) {
      this.logger.warn(
        `Frameleaf Cloud reported ${usage.refused} usage ${usage.refused === 1 ? 'item' : 'items'} this server does not accept; ${usage.refused === 1 ? 'its settlement is' : 'their settlements are'} not applied from this report`,
      );
    }
  }

  /**
   * The Frameleaf Cloud check `MachineLearningRepository.probe` delegates to. A result younger than
   * `maxAgeMs` is reused so a burst of jobs does not become a burst of calls.
   */
  async probe(maxAgeMs = 0, includeHardware = true): Promise<MlEndpointProbe> {
    if (this.lastProbe && maxAgeMs > 0 && Date.now() - this.lastProbe.at < maxAgeMs) {
      return this.lastProbe.probe;
    }
    const started = Date.now();
    const probe = await this.runProbe(started, includeHardware);
    this.lastProbe = { at: started, probe };
    return probe;
  }

  private async runProbe(started: number, includeHardware: boolean): Promise<MlEndpointProbe> {
    const probedAt = new Date(started);
    const unreachable = (facts: CloudProbeFacts, error: string, cloudError?: FrameleafCloudError): MlEndpointProbe => ({
      reachable: false,
      workloads: [],
      hardware: null,
      latencyMs: Date.now() - started,
      probedAt,
      error,
      cloud: facts,
      cloudError,
    });

    const config = await this.getConfig({ withCache: true });
    if (!config.frameleafCloud.cloudMl.enabled) {
      const detail = 'Frameleaf Cloud processing is turned off in settings';
      return unreachable(refusedFacts(MlAdmissionRefusal.CloudUnavailable, detail), detail);
    }
    const resolution: CloudGatewayResolution = await resolveCloudGateway(this.gatewayDeps());
    if (resolution.state !== CloudConnectionState.Ready) {
      return unreachable(
        refusedFacts(resolution.refusal, resolution.detail, resolution.link?.dataRegion ?? null),
        resolution.detail,
      );
    }
    const { gateway, region } = resolution;

    try {
      await this.frameleafCloudMlRepository.ping(gateway);
    } catch (error) {
      if (!(error instanceof FrameleafCloudError)) {
        throw error;
      }
      return unreachable(refusedFacts(error.refusal, error.message, region), error.message, error);
    }

    try {
      const capabilities = await this.frameleafCloudMlRepository.getCapabilities(gateway);
      const [hardware, catalog] = await Promise.all([
        includeHardware ? this.frameleafCloudMlRepository.getHardware(gateway).catch(() => null) : null,
        this.frameleafCloudMlRepository.getCatalog(gateway).catch((error) => {
          // a rate limit says nothing about the models offered: it refuses the check, never the model
          if (cloudRateLimitOf(error)) {
            throw error;
          }
          return null;
        }),
      ]);
      this.warnRefusedEntries(catalog);
      // Every accepted catalogue model counts as offered (FL-451). The model SKU is the cloud's model
      // identity (FL-183), so `modelIds` and a model choice hold it.
      const usableModels = offeredCatalogModels(catalog);
      const modelIds = usableModels.map((model) => model.sku);
      const modelWorkloads = Object.fromEntries(
        usableModels.map((model) => [model.sku, workloadForCatalogEntry(model.workload, model.mode)]),
      );
      // FL-186: each model's catalogue group, so admission sends a model only for its own group
      const modelGroups = Object.fromEntries(
        usableModels.map((model) => [model.sku, catalogGroupKey(model.workload, model.mode)]),
      );
      // FL-455: smart search and faces are only offered with the catalogue model that is exactly this
      // server's pinned model (repository, revision, files, preprocessing); no other one is ever sent
      const localModels = matchLocalModels(usableModels, {
        [MlWorkload.Clip]: config.machineLearning.clip.modelName,
        [MlWorkload.Face]: config.machineLearning.facialRecognition.modelName,
      });
      // FC-34: the model the catalogue marks per group is what work without a chosen model uses; none
      // is guessed
      const facts = cloudFactsFromCapabilities(
        capabilities,
        modelIds,
        modelWorkloads,
        catalogDefaults(usableModels),
        modelGroups,
        localModels,
        Object.fromEntries(
          usableModels.flatMap((model) => {
            const limit = model.workload === 'restoration' ? cloudRestorationLimit(model.limits) : null;
            return limit ? [[model.sku, limit]] : [];
          }),
        ),
      );
      // FL-181 (P1): `restoration` is one wire workload for both modes, so the capability alone
      // cannot tell faithful and creative apart; a mode is only offered once the catalogue itself
      // names a usable model for it. A catalogue that could not be read (`catalog` is null) offers
      // neither: this server never over-admits a restoration mode it has not confirmed.
      const restorationModesInCatalog = new Set(
        Object.values(modelWorkloads).filter(
          (workload): workload is MlWorkload =>
            workload === MlWorkload.RestorationFaithful || workload === MlWorkload.RestorationCreative,
        ),
      );
      await this.cacheWallet({
        balanceUsd: capabilities.wallet.balanceUsd,
        heldUsd: capabilities.wallet.heldUsd,
        dailyCapUsd: capabilities.wallet.dailyCapUsd,
        spentTodayUsd: capabilities.wallet.spentTodayUsd,
      });
      return {
        reachable: true,
        // Only what the gateway offers, and only work the administrator allowed on the cloud (§3.2):
        // a kind of work set to "Local only" is not served here, so admission refuses it.
        workloads: knownWorkloads(capabilities.workloads).filter((workload) => {
          if (
            !FRAMELEAF_CLOUD_ELIGIBLE_WORKLOADS.includes(workload) ||
            !cloudRouteAllows(config.frameleafCloud.cloudMl, workload)
          ) {
            return false;
          }
          if (isCloudIdentityWorkload(workload)) {
            return localModels[workload] !== undefined;
          }
          if (workload === MlWorkload.RestorationFaithful || workload === MlWorkload.RestorationCreative) {
            return restorationModesInCatalog.has(workload);
          }
          return true;
        }),
        hardware: this.toHardware(hardware),
        latencyMs: Date.now() - started,
        probedAt,
        error: null,
        cloud: facts,
      };
    } catch (error) {
      if (!(error instanceof FrameleafCloudError)) {
        throw error;
      }
      // The gateway answered but refused (for example 402 or 403): reachable, with the refusal kept.
      return {
        reachable: true,
        workloads: [],
        hardware: null,
        latencyMs: Date.now() - started,
        probedAt,
        error: error.message,
        cloud: refusedFacts(error.refusal, error.message, region),
        cloudError: error,
      };
    }
  }

  private toHardware(
    hardware: { providers: string[]; cudaDeviceCount: number } | null,
  ): MachineLearningHardwareResponse {
    // The gateway's report is synthetic (one accelerator per job), so the inventory reads it as GPU-backed.
    return {
      providers: hardware?.providers.length ? hardware.providers : ['CUDAExecutionProvider'],
      openvinoDeviceIds: [],
      torchCudaAvailable: true,
      cudaDeviceCount: Math.max(1, hardware?.cudaDeviceCount ?? 1),
      preferredAcceleration: MachineLearningHardwareAcceleration.Cuda,
    };
  }

  private async refreshWallet(gateway: CloudMlGateway): Promise<FrameleafMlWallet> {
    const wallet = await this.callCloud(() => this.frameleafCloudMlRepository.getWallet(gateway));
    return this.cacheWallet({ ...wallet }, wallet.topUpUrl, this.cloudLink(wallet.settingsUrl));
  }

  /**
   * Keep the last wallet read. A link the read did not carry (`undefined`) keeps the stored one; the
   * account-app settings page also survives a read without one, since only some answers name it.
   */
  private async cacheWallet(
    wallet: Pick<FrameleafMlWallet, 'balanceUsd' | 'heldUsd' | 'dailyCapUsd' | 'spentTodayUsd'> &
      Partial<Pick<FrameleafMlWallet, 'autoTopUp'>>,
    topUpUrl?: string | null,
    settingsUrl?: string | null,
  ): Promise<FrameleafMlWallet> {
    const previous = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafMlWallet);
    const value: FrameleafMlWallet = {
      balanceUsd: wallet.balanceUsd,
      heldUsd: wallet.heldUsd,
      dailyCapUsd: wallet.dailyCapUsd,
      spentTodayUsd: wallet.spentTodayUsd,
      autoTopUp: wallet.autoTopUp ?? previous?.autoTopUp ?? false,
      topUpUrl: topUpUrl === undefined ? (previous?.topUpUrl ?? null) : topUpUrl,
      settingsUrl: settingsUrl ?? previous?.settingsUrl ?? null,
      updatedAt: new Date().toISOString(),
    };
    await this.systemMetadataRepository.set(SystemMetadataKey.FrameleafMlWallet, value);
    return value;
  }

  private toWalletDto(wallet: FrameleafMlWallet): CloudMlWalletDto {
    return {
      balanceUsd: wallet.balanceUsd,
      heldUsd: wallet.heldUsd,
      availableUsd: Math.max(0, wallet.balanceUsd - wallet.heldUsd),
      dailyCapUsd: wallet.dailyCapUsd,
      spentTodayUsd: wallet.spentTodayUsd,
      topUpUrl: wallet.topUpUrl,
      autoTopUp: wallet.autoTopUp ?? false,
      settingsUrl: wallet.settingsUrl ?? null,
      updatedAt: wallet.updatedAt,
    };
  }

  /**
   * Migration 2100000000620 removed the previous cloud provider's destinations and failed their
   * unfinished jobs. Tell every administrator once, in plain words, then forget the notice.
   */
  private async deliverMigrationNotice() {
    const notice = await this.systemMetadataRepository.get(SystemMetadataKey.FrameleafCloudMigrationNotice);
    if (!notice) {
      return;
    }
    const title = 'Cloud processing moved to Frameleaf Cloud';
    const names = notice.removedDestinations.map((destination) => destination.name).join(', ');
    const removed = notice.removedDestinations.length;
    const jobs = notice.cancelledOperations;
    const workers = notice.revokedRenderWorkers ?? 0;
    // FL-406: each sentence is its own template, so every combination is rendered in the recipient's language
    const parts: Array<{ template: SystemNotificationTemplate; body: string }> = [
      {
        template:
          removed === 0
            ? { version: 1, key: 'cloud-ml-migration', args: {} }
            : {
                version: 1,
                key: removed === 1 ? 'cloud-ml-migration-removed-one' : 'cloud-ml-migration-removed-many',
                args: { names },
              },
        body: [
          removed > 0
            ? `The cloud processing destination${removed === 1 ? '' : 's'} ${names} ${removed === 1 ? 'was' : 'were'} removed: Frameleaf Cloud replaces the previous cloud processing service.`
            : 'Frameleaf Cloud replaces the previous cloud processing service.',
          'The work that used it is not sent anywhere else. Choose a new place for it in Where work runs, or add Frameleaf Cloud.',
        ].join(' '),
      },
    ];
    if (jobs > 0) {
      parts.push({
        template:
          jobs === 1
            ? { version: 1, key: 'cloud-ml-migration-jobs-one', args: {} }
            : { version: 1, key: 'cloud-ml-migration-jobs-many', args: { count: jobs } },
        body: `${jobs} unfinished job${jobs === 1 ? '' : 's'} stopped and can be started again.`,
      });
    }
    if (workers > 0) {
      parts.push({
        template:
          workers === 1
            ? { version: 1, key: 'cloud-ml-migration-workers-one', args: {} }
            : { version: 1, key: 'cloud-ml-migration-workers-many', args: { count: workers } },
        body: `${workers} render worker${workers === 1 ? ' was' : 's were'} signed out.`,
      });
    }
    try {
      const admins = (await this.userRepository.getList()).filter((user) => user.isAdmin && !user.deletedAt);
      for (const admin of admins) {
        const texts = await Promise.all(
          parts.map(({ template, body }) =>
            localNotificationText(this.userRepository, admin.id, template, { title, body }),
          ),
        );
        await this.notificationRepository.create({
          userId: admin.id,
          type: NotificationType.SystemMessage,
          level: NotificationLevel.Warning,
          title: texts[0].title,
          description: texts.map(({ body }) => body).join(' '),
        });
      }
      await this.systemMetadataRepository.delete(SystemMetadataKey.FrameleafCloudMigrationNotice);
    } catch (error) {
      this.logger.warn(`Could not tell administrators about the Frameleaf Cloud change: ${error}`);
    }
  }

  private async requireGateway(): Promise<CloudMlGateway> {
    const resolution = await resolveCloudGateway(this.gatewayDeps());
    if (resolution.state !== CloudConnectionState.Ready) {
      throw new BadRequestException(resolution.detail);
    }
    return resolution.gateway;
  }

  private async callCloud<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      if (error instanceof FrameleafCloudError) {
        throw new BadRequestException(error.message);
      }
      throw error;
    }
  }

  private async findDestination(): Promise<MlDestinationRow | undefined> {
    return (await this.mlDestinationRepository.getAll()).find((row) => row.kind === MlDestinationKind.FrameleafCloud);
  }

  private async toDto(row: MlDestinationRow): Promise<MlDestinationResponseDto> {
    const spentUsd =
      row.budgetLimitUsd === null
        ? 0
        : await this.mlDestinationRepository.getSpend(
            row.id,
            new Date(Date.now() - ML_BUDGET_WINDOW_DAYS * 24 * 60 * 60 * 1000),
          );
    return mapMlDestination(row, spentUsd);
  }

  private gatewayDeps(): CloudMlGatewayDeps {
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
}
