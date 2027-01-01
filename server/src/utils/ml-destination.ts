import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { SystemConfig } from 'src/config.js';
import type { AssetRestorationMode } from 'src/dtos/asset-restoration.dto.js';
import type { MlProbeHardware } from 'src/schema/tables/ml-destination.table.js';
import {
  type RestorationModelCapability,
  RestorationModelState,
  type RestorationPhotoOperation,
} from 'src/dtos/restoration-inference.dto.js';
import {
  CLOUD_ML_DESTINATION_KINDS,
  FRAMELEAF_CLOUD_CATALOG_WORKLOADS,
  FRAMELEAF_CLOUD_ELIGIBLE_WORKLOADS,
  LIBRARY_ML_WORKLOADS,
  MlAdmissionRefusal,
  MlDestinationHealth,
  MlDestinationKind,
  MlWorkerAcceleration,
  MlWorkerReadiness,
  MlWorkerRole,
  MlWorkload,
  RESTORATION_ML_WORKLOADS,
} from 'src/enum.js';
import { noteAdmissionDependency } from 'src/queue/dependency.js';
import {
  FRAMELEAF_CLOUD_ENDPOINT,
  ML_PROBE_FRESHNESS_MS,
  MachineLearningRepository,
  MlEndpoint,
  MlEndpointProbe,
  MlSelection,
  MlUsage,
} from 'src/repositories/machine-learning.repository.js';
import { MlDestinationRepository, MlDestinationRow } from 'src/repositories/ml-destination.repository.js';
import {
  type FrameleafCloudError,
  type StudioAiCloudFeature,
  cloudModelFor,
  cloudModelGroupFor,
  hasPendingCloudDisclosure,
  isCloudModelGroup,
  normalizeCloudProbeFacts,
} from 'src/utils/frameleaf-cloud.js';

/**
 * Explicit destination selection (FL-110).
 *
 * A caller names a workload and a destination. The destination is admitted only when it
 * exists, is enabled, allows the workload, was probed healthy just now and reports that it
 * serves the workload. An authorized desktop pool uses its own qualification instead of NAS backend
 * health; a cloud destination additionally needs the administrator's recorded
 * consent and must be inside its budget. Any other outcome is a refusal that names the
 * reason. Nothing in this module ever picks a different destination: there is no ordering,
 * no "next URL" and no cloud fallback, so a job whose destination is gone fails in place
 * instead of quietly moving the media somewhere else.
 */

/** The routed kind of work (Where each job runs) each cloud workload belongs to. */
export const ROUTED_KIND: Partial<
  Record<MlWorkload, 'descriptions' | 'upscale' | 'restoration' | 'studio' | 'interpolation'>
> = {
  [MlWorkload.Enrichment]: 'descriptions',
  [MlWorkload.Upscale]: 'upscale',
  [MlWorkload.RestorationFaithful]: 'restoration',
  [MlWorkload.RestorationCreative]: 'restoration',
  [MlWorkload.StudioAi]: 'studio',
  [MlWorkload.Interpolation]: 'interpolation',
};

/**
 * Whether the administrator allowed this workload on Frameleaf Cloud ("Both" or "Cloud only"). Smart
 * search and faces (FL-455) have no kind of work here: their switch is the feature's own consent,
 * which `frameleafCloudEligibility` checks, and the destination's route.
 */
export const cloudRouteAllows = (
  cloudMl: Pick<SystemConfig['frameleafCloud']['cloudMl'], 'routing'>,
  workload: MlWorkload,
): boolean => {
  if (FRAMELEAF_CLOUD_CATALOG_WORKLOADS.includes(workload)) {
    return true;
  }
  const kind = ROUTED_KIND[workload];
  return !!kind && cloudMl.routing[kind] !== 'local';
};

/**
 * Where each kind of work may run now. "Cloud only" holds only while Frameleaf Cloud is on: with it off the
 * work may run at home again, and turning Cloud back on brings the saved choice back.
 */
export const liveCloudRouting = ({
  enabled,
  routing,
}: Pick<SystemConfig['frameleafCloud']['cloudMl'], 'enabled' | 'routing'>): typeof routing =>
  enabled
    ? routing
    : (Object.fromEntries(
        Object.entries(routing).map(([kind, mode]) => [kind, mode === 'cloud' ? 'both' : mode]),
      ) as typeof routing);

/** Whether this workload is set to Frameleaf Cloud only, and that holds now. */
export const isCloudOnly = (
  cloudMl: Pick<SystemConfig['frameleafCloud']['cloudMl'], 'enabled' | 'routing'>,
  workload: MlWorkload,
): boolean => {
  const kind = ROUTED_KIND[workload];
  return !!kind && liveCloudRouting(cloudMl)[kind] === 'cloud';
};

/** Window over which a destination's spend is compared with its budget limit. */
export const ML_BUDGET_WINDOW_DAYS = 30;

/**
 * FL-201: the admission refusals that mean an already created cloud job may no longer send the owner's
 * files: consent withdrawn or outdated, the destination gone or off, the work no longer allowed or routed
 * there, or the entitlement lost. Wallet, daily cap, model and capacity refusals do not: the cloud
 * already accepted the job and holds its funds, so they never stop a job that exists.
 */
export const STOPS_CREATED_CLOUD_JOB: ReadonlySet<MlAdmissionRefusal> = new Set([
  MlAdmissionRefusal.ConsentMissing,
  MlAdmissionRefusal.DisclosurePending,
  MlAdmissionRefusal.ConsentVersionOutdated,
  MlAdmissionRefusal.DestinationMissing,
  MlAdmissionRefusal.DestinationDisabled,
  MlAdmissionRefusal.WorkloadNotAllowed,
  MlAdmissionRefusal.WorkloadNotRouted,
  MlAdmissionRefusal.EntitlementMissing,
]);

/**
 * FL-201: whether an admission error lets a created cloud job send its files: false when the refusal
 * means it may no longer send (`STOPS_CREATED_CLOUD_JOB`) or when the consent version could not be
 * confirmed (the cloud refused its own status check first).
 */
export const consentUnconfirmedOf = (error: unknown): boolean =>
  error instanceof MlDestinationRefusedError && error.consentUnconfirmed;

/** The refusal an admission error carries, if it is one. */
export const admissionRefusalOf = (error: unknown): MlAdmissionRefusal | null =>
  error instanceof MlDestinationRefusedError || error instanceof MlDestinationNotFoundError ? error.refusal : null;

export class MlDestinationRefusedError extends BadRequestException {
  constructor(
    readonly refusal: MlAdmissionRefusal,
    readonly workload: MlWorkload,
    readonly destinationId: string | null,
    detail: string,
    /**
     * FL-201: refused before the consent version could be compared (the cloud refused its own status
     * check). Such a refusal says nothing about whether consent is in force.
     */
    readonly consentUnconfirmed = false,
    /** The failed Frameleaf Cloud call behind the refusal, if there was one. */
    cloudError?: FrameleafCloudError,
  ) {
    // FL-201: the refusal is also a machine-readable `code` (e.g. consent-version-outdated,
    // consent-missing), so every client can tell a stale or missing consent from other refusals
    super(
      {
        message: `Machine learning destination refused (${refusal}) for ${workload}: ${detail}`,
        error: 'Bad Request',
        statusCode: 400,
        code: refusal,
      },
      { cause: cloudError },
    );
    noteAdmissionDependency(refusal);
  }
}

export class MlDestinationNotFoundError extends NotFoundException {
  readonly refusal = MlAdmissionRefusal.DestinationMissing;

  constructor(
    readonly workload: MlWorkload,
    readonly destinationId: string,
  ) {
    super(`Machine learning destination ${destinationId} does not exist (${MlAdmissionRefusal.DestinationMissing})`);
    noteAdmissionDependency(this.refusal);
  }
}

export type MlSelectionRequest = {
  workload: MlWorkload;
  destinationId: string;
  /** The durable job this request belongs to, recorded with the accounting row. */
  jobId?: string | null;
  jobName?: string | null;
  /** Created cloud jobs already hold funds; their uploads still require current consent. */
  createdCloudJob?: boolean;
  /** FL-159: the AI Wallet hold a time-priced Frameleaf Cloud job needs, when it is known. */
  holdUsd?: number | null;
  /**
   * FL-186: the Studio feature a Studio AI job runs, which decides its Frameleaf Cloud model group
   * (`transcription` or `tts`). A Studio AI cloud job without it has no model and is refused.
   */
  studioFeature?: StudioAiCloudFeature | null;
  /** FL-1304: the model a confirmed Cloud job already names, in place of the administrator's choice for its group. */
  modelSku?: string | null;
  /** FL-455: work that never leaves this network (search text): a Frameleaf Cloud destination is refused. */
  homeOnly?: boolean;
  /**
   * FL-1484: whose photo this work is on. When that person keeps their photos at home (Your preferences),
   * the request is `homeOnly`: routed work skips Frameleaf Cloud in its processing order, and a request
   * naming Frameleaf Cloud is refused.
   */
  ownerId?: string;
  /** The photo or video this work is from: what a computer working on everyone's photos needs to take it. */
  sourceAssetId?: string;
  /** Bind an explicitly named request to the destination kind before probing or accounting. */
  requiredKind?: MlDestinationKind;
  /**
   * FL-456: whether the Frameleaf Desktop helpers may take this request through the destination's desktop
   * assistance pool. `skip`: never (the processing order reached this server itself); `only`: only they
   * may, and the request is refused when none is ready (the order reached the person's computers).
   * Unset: as before FL-456, the pool takes it whenever the owner's desktop assistance allows.
   */
  desktopPool?: 'skip' | 'only';
  /** FL-1058: a gallery guest's selfie for `ownerId`, which the Desktop pool takes outside any queued job. */
  guestFace?: boolean;
  /**
   * FD-31: this enrichment request is a photo description, the only enrichment a desktop runs (the safety
   * check a description job also makes is not).
   */
  description?: boolean;
  /** FL-955: this request is a photo operation (see `MlAdmissionInput`). */
  photoOperation?: RestorationPhotoOperation;
  /** FL-906: this request is a generative edit (see `MlAdmissionInput`). */
  generative?: boolean;
};

export type MlSelectionDeps = {
  mlDestinationRepository: MlDestinationRepository;
  machineLearningRepository: MachineLearningRepository;
  selectBackgroundPool?: (selection: MlSelection, options?: { requireReady?: boolean }) => Promise<MlSelection>;
  /**
   * FL-163 review P1: the saved Frameleaf Cloud processing settings, read at admission. When given, a
   * Frameleaf Cloud destination is refused while processing is turned off or while the workload's kind
   * of work is set to this server only, whatever an earlier check remembered.
   */
  cloudMlSettings?: () => Promise<Pick<SystemConfig['frameleafCloud']['cloudMl'], 'enabled' | 'routing'>>;
};

export const isCloudDestination = (kind: MlDestinationKind): boolean => CLOUD_ML_DESTINATION_KINDS.has(kind);

/** Whether a destination row carries the consent a cloud kind requires. Local and LAN never need it. */
export const hasRequiredConsent = (destination: Pick<MlDestinationRow, 'kind' | 'consentAcknowledgedAt'>) =>
  !isCloudDestination(destination.kind) || destination.consentAcknowledgedAt !== null;

/**
 * Resolve where a destination row actually points. Local and LAN rows carry their URL; the
 * Frameleaf Cloud destination resolves to the `FRAMELEAF_CLOUD_ENDPOINT` sentinel, whose check the
 * cloud processing service answers from the regional gateway (FL-159).
 */
export const resolveEndpoint = (
  destination: Pick<MlDestinationRow, 'kind' | 'url' | 'authToken'>,
): MlEndpoint | null => {
  if (destination.kind === MlDestinationKind.FrameleafCloud) {
    return FRAMELEAF_CLOUD_ENDPOINT;
  }
  if (!destination.url) {
    return null;
  }
  return destination.authToken ? { url: destination.url, authToken: destination.authToken } : { url: destination.url };
};

/** What a check records for a destination that resolves to no endpoint. */
export const unresolvedEndpointSummary = (kind: MlDestinationKind): string =>
  kind === MlDestinationKind.FrameleafCloud ? 'Frameleaf Cloud is not linked to this server' : 'No URL configured';

/**
 * A worker that may run library analysis and restoration together without either holding the
 * other's hardware: only Frameleaf Cloud, whose gateway schedules each job on its own capacity.
 */
export const mayMixRoles = (kind: MlDestinationKind): boolean => kind === MlDestinationKind.FrameleafCloud;

/* ------------------------------------------------------------------ */
/* Worker roles (FL-72)                                                */
/* ------------------------------------------------------------------ */

export const isLibraryWorkload = (workload: MlWorkload): boolean => LIBRARY_ML_WORKLOADS.includes(workload);
export const isRestorationWorkload = (workload: MlWorkload): boolean => RESTORATION_ML_WORKLOADS.includes(workload);

/** What a worker is for, from the workloads it is allowed to run. */
export const mlWorkerRoleOf = (workloads: readonly MlWorkload[]): MlWorkerRole => {
  const library = workloads.some((workload) => isLibraryWorkload(workload));
  const restoration = workloads.some((workload) => isRestorationWorkload(workload));
  if (library && restoration) {
    return MlWorkerRole.Mixed;
  }
  if (library) {
    return MlWorkerRole.LibraryAnalysis;
  }
  if (restoration) {
    return MlWorkerRole.Restoration;
  }
  return workloads.length > 0 ? MlWorkerRole.Studio : MlWorkerRole.Unassigned;
};

/**
 * Why a destination may not be allowed these workloads, or null when it may.
 *
 * - Library analysis and restoration never share a local or LAN worker, so a long restoration
 *   cannot hold the hardware library analysis needs.
 * - Frameleaf Cloud may mix them (each cloud job gets its own capacity) but only for the
 *   workloads it can run. Smart search and faces may be allowed (FL-455); they are only sent while
 *   the catalogue offers this server's own model and the feature has its consent
 *   (`frameleafCloudEligibility`). Text recognition, pet recognition and Studio exports stay local.
 */
export const workloadPolicyProblem = (kind: MlDestinationKind, workloads: readonly MlWorkload[]): string | null => {
  if (kind === MlDestinationKind.FrameleafCloud) {
    const refused = workloads.filter((workload) => !FRAMELEAF_CLOUD_ELIGIBLE_WORKLOADS.includes(workload));
    return refused.length > 0
      ? `Frameleaf Cloud runs descriptions, restoration, Studio AI, smart search and faces only; ${refused.join(', ')} stays on this network`
      : null;
  }
  const role = mlWorkerRoleOf(workloads);
  if (role === MlWorkerRole.Mixed) {
    return 'A worker runs library analysis or restoration, not both; add the restoration worker as its own destination';
  }
  return null;
};

/** Normalize an endpoint URL for comparison: trailing slashes and letter case of the host do not matter. */
export const sameEndpointUrl = (a: string, b: string): boolean => {
  try {
    const left = new URL(a);
    const right = new URL(b);
    return left.origin === right.origin && left.pathname.replace(/\/+$/, '') === right.pathname.replace(/\/+$/, '');
  } catch {
    return a.replace(/\/+$/, '') === b.replace(/\/+$/, '');
  }
};

/**
 * Refuse a restoration on an endpoint library analysis uses (FL-72): the destination itself
 * is routed for a library workload, or another destination routed for one points at the same
 * URL. Only restoration is ever refused here; library analysis keeps its route.
 */
export const restorationRoleConflict = async (
  { mlDestinationRepository }: Pick<MlSelectionDeps, 'mlDestinationRepository'> & Partial<MlSelectionDeps>,
  destination: MlDestinationRow,
  workload: MlWorkload,
): Promise<string | null> => {
  if (!isRestorationWorkload(workload)) {
    return null;
  }
  if (mayMixRoles(destination.kind)) {
    return null;
  }
  if (mlWorkerRoleOf(destination.workloads) === MlWorkerRole.Mixed) {
    return `${destination.name} is also allowed library analysis; restoration runs only on a separate worker`;
  }
  const endpoint = resolveEndpoint(destination);
  const routes = await mlDestinationRepository.getRoutes();
  for (const route of routes) {
    if (!isLibraryWorkload(route.workload)) {
      continue;
    }
    if (route.destinationId === destination.id) {
      return `${destination.name} is routed for ${route.workload}; restoration runs only on a separate worker`;
    }
    if (!endpoint) {
      continue;
    }
    const routed = await mlDestinationRepository.getById(route.destinationId);
    const routedEndpoint = routed ? resolveEndpoint(routed) : null;
    if (routedEndpoint && sameEndpointUrl(routedEndpoint.url, endpoint.url)) {
      return `${destination.name} points at the endpoint ${routed?.name ?? route.destinationId} uses for ${route.workload}; restoration runs only on a separate worker`;
    }
  }
  return null;
};

/* ------------------------------------------------------------------ */
/* Hardware and readiness (FL-72)                                      */
/* ------------------------------------------------------------------ */

/** Execution providers that mean "no accelerator". */
const CPU_PROVIDERS = new Set(['CPUExecutionProvider', 'AzureExecutionProvider']);

/**
 * FL-423: one restoration model a home restoration worker reported at its last health check, kept
 * beside its GPUs so the editor can offer it without asking the worker again. `available` is the rule
 * admission uses (FL-42): the worker says it is available, with verified weights and a qualification.
 */
export type MlProbeRestorationModel = {
  id: string;
  family: string;
  mode: AssetRestorationMode;
  name: string;
  available: boolean;
};

/** The stored hardware facts, with the restoration models a restoration worker reported (FL-423). */
export type MlProbeFacts = MlProbeHardware & {
  restorationModels?: MlProbeRestorationModel[];
  /** FL-955: the photo operations the worker proved at its last check. */
  photoOperations?: RestorationPhotoOperation[];
};

export const restorationModelsFromReport = (
  models: Pick<
    RestorationModelCapability,
    'id' | 'family' | 'mode' | 'displayName' | 'state' | 'fingerprint' | 'qualificationId'
  >[],
): MlProbeRestorationModel[] =>
  models.map((model) => ({
    id: model.id,
    family: model.family,
    mode: model.mode,
    name: model.displayName,
    available: model.state === RestorationModelState.Available && !!model.fingerprint && !!model.qualificationId,
  }));

/** The restoration models a destination reported at its last health check; none for any other worker. */
export const storedRestorationModels = (hardware: MlProbeHardware | null): MlProbeRestorationModel[] =>
  (hardware as MlProbeFacts | null)?.restorationModels ?? [];

/** FL-955: the photo operations a destination proved at its last health check. */
export const storedPhotoOperations = (hardware: MlProbeHardware | null | undefined): RestorationPhotoOperation[] =>
  (hardware as MlProbeFacts | null | undefined)?.photoOperations ?? [];

/** The hardware facts worth keeping from one probe, or null when the worker did not report them. */
export const hardwareFromProbe = (
  probe: Pick<MlEndpointProbe, 'reachable' | 'hardware' | 'photoOperations'>,
  gpus: MlProbeHardware['gpus'] = [],
  restorationModels: MlProbeRestorationModel[] = [],
): MlProbeFacts | null => {
  const photoOperations = probe.photoOperations ?? [];
  if (
    !probe.reachable ||
    (!probe.hardware && gpus.length === 0 && restorationModels.length === 0 && photoOperations.length === 0)
  ) {
    return null;
  }
  return {
    preferredAcceleration: probe.hardware?.preferredAcceleration ?? null,
    providers: [...(probe.hardware?.providers ?? [])],
    cudaDeviceCount: Math.max(probe.hardware?.cudaDeviceCount ?? 0, gpus.length),
    gpus,
    ...(restorationModels.length > 0 && { restorationModels }),
    ...(photoOperations.length > 0 && { photoOperations }),
  };
};

/** CPU or accelerator, from stored hardware facts. Missing facts are `unknown`, never assumed. */
export const accelerationOf = (hardware: MlProbeHardware | null): MlWorkerAcceleration => {
  if (!hardware) {
    return MlWorkerAcceleration.Unknown;
  }
  const accelerated =
    hardware.gpus.length > 0 ||
    hardware.cudaDeviceCount > 0 ||
    (hardware.preferredAcceleration !== null && hardware.preferredAcceleration !== 'auto') ||
    hardware.providers.some((provider) => !CPU_PROVIDERS.has(provider));
  return accelerated ? MlWorkerAcceleration.Gpu : MlWorkerAcceleration.Cpu;
};

/**
 * The inventory state of one destination from its stored check. `not-serving` means the worker
 * answered but reports none of the work it is allowed; `cpu` means it serves that work on the
 * CPU only. A worker that serves its work and did not report hardware is `model-ready`, with
 * its acceleration shown separately as unknown.
 */
export const readinessOf = (
  row: Pick<MlDestinationRow, 'enabled' | 'workloads' | 'lastProbeHealth' | 'lastProbeWorkloads' | 'lastProbeHardware'>,
): MlWorkerReadiness => {
  if (!row.enabled) {
    return MlWorkerReadiness.Disabled;
  }
  if (row.lastProbeHealth === MlDestinationHealth.Unknown) {
    return MlWorkerReadiness.Unknown;
  }
  if (row.lastProbeHealth === MlDestinationHealth.Unhealthy || row.lastProbeWorkloads === null) {
    return MlWorkerReadiness.Unreachable;
  }
  const served = row.lastProbeWorkloads.filter((workload) => row.workloads.includes(workload));
  if (served.length === 0) {
    return MlWorkerReadiness.NotServing;
  }
  return accelerationOf(row.lastProbeHardware) === MlWorkerAcceleration.Cpu
    ? MlWorkerReadiness.Cpu
    : MlWorkerReadiness.ModelReady;
};

/** The persisted check as an admission input, so a read never contacts a worker. */
export const storedProbe = (
  row: Pick<
    MlDestinationRow,
    'lastProbeAt' | 'lastProbeHealth' | 'lastProbeWorkloads' | 'lastProbeSummary' | 'lastProbeCloud'
  > &
    Partial<Pick<MlDestinationRow, 'lastProbeHardware'>>,
): MlEndpointProbe | null => {
  if (!row.lastProbeAt) {
    return null;
  }
  const healthy = row.lastProbeHealth === MlDestinationHealth.Healthy;
  return {
    reachable: healthy,
    workloads: row.lastProbeWorkloads ?? [],
    hardware: null,
    latencyMs: 0,
    probedAt: new Date(row.lastProbeAt),
    error: healthy ? null : (row.lastProbeSummary ?? 'not probed'),
    // FL-186: in today's shape, whatever version recorded it
    cloud: normalizeCloudProbeFacts(row.lastProbeCloud),
    ...(storedPhotoOperations(row.lastProbeHardware).length > 0 && {
      photoOperations: storedPhotoOperations(row.lastProbeHardware),
    }),
  };
};

/** FL-186: the chosen Frameleaf Cloud model SKU of each model group, as `getCloudModelChoices` lists them. */
export type CloudModelChoices = Partial<Record<string, string>>;

export const cloudModelChoicesOf = (rows: ReadonlyArray<{ modelGroup: string; modelId: string }>): CloudModelChoices =>
  Object.fromEntries(rows.map((row) => [row.modelGroup, row.modelId]));

/**
 * The chosen Frameleaf Cloud models (FL-186), read only when one of `rows` is the Frameleaf Cloud
 * destination: no other destination names a cloud model.
 */
export const readCloudModelChoices = async (
  mlDestinationRepository: Pick<MlDestinationRepository, 'getCloudModelChoices'>,
  rows: ReadonlyArray<Pick<MlDestinationRow, 'kind'>>,
): Promise<CloudModelChoices> =>
  rows.some((row) => row.kind === MlDestinationKind.FrameleafCloud)
    ? cloudModelChoicesOf(await mlDestinationRepository.getCloudModelChoices())
    : {};

/**
 * The verdict a read-only view shows for `workload` on `destination` (FL-186): the stored check,
 * never a new one, with the Frameleaf Cloud model an administrator chose for the job's model group,
 * exactly as a job would name it. Enrichment plans, restoration options, the worker inventory and the
 * capability flags all use it, so they agree with what admission answers.
 *
 * Studio AI without a named feature is available on Frameleaf Cloud when speech to text and captions
 * (`transcription`) has a model; voice-over is never sent to the cloud (FL-2358). A stored check from before FL-186 cannot place a model in a group and is not
 * held against the destination: it counts as unknown until the next check.
 */
export const storedAdmission = ({
  destination,
  workload,
  spentUsd,
  choices,
  studioFeature,
  photoOperation,
  generative,
}: {
  destination: MlDestinationRow;
  workload: MlWorkload;
  spentUsd: number;
  choices: CloudModelChoices;
  studioFeature?: StudioAiCloudFeature | null;
  /** FL-955: judge this photo operation, which the workload's allow-list and role rules still govern. */
  photoOperation?: RestorationPhotoOperation;
  /** FL-906: judge a generative edit (see `MlAdmissionInput`). */
  generative?: boolean;
}): MlAdmissionVerdict => {
  const endpoint = resolveEndpoint(destination);
  const probe = storedProbe(destination);
  const isCloud = destination.kind === MlDestinationKind.FrameleafCloud;
  const verdictFor = (feature: StudioAiCloudFeature | null | undefined) => {
    const group = isCloud ? cloudModelGroupFor(workload, feature) : null;
    return evaluateAdmission({
      destination,
      workload,
      endpoint,
      probe,
      spentUsd,
      modelId: group && isCloudModelGroup(group) ? (choices[group] ?? null) : null,
      studioFeature: feature,
      fromStoredCheck: true,
      photoOperation,
      generative,
    });
  };
  if (!isCloud || workload !== MlWorkload.StudioAi || studioFeature) {
    return verdictFor(studioFeature);
  }
  // FL-2358: Studio's voice-over never runs on Frameleaf Cloud (no `tts` model is offered), so the
  // route is judged by speech to text and captions alone
  return verdictFor('speech-to-text');
};

/**
 * The least GPU memory a workload needs, where one is known (FL-58). It is only held against a
 * worker that reported its GPUs and their memory (restoration workers do; the `/predict` container
 * reports providers only), so a worker that says nothing about memory is never refused for it.
 * Pet recognition encodes short CLIP text prompts; 1 GiB covers the largest supported CLIP text
 * encoder with its runtime.
 */
export const ML_WORKLOAD_MIN_GPU_MEMORY_BYTES: Partial<Record<MlWorkload, number>> = {
  [MlWorkload.PetRecognition]: 1024 ** 3,
};

/** Why a worker's reported GPU memory is too small for a workload, or null when it is not known to be. */
export const insufficientMemoryDetail = (
  destination: Pick<MlDestinationRow, 'name' | 'lastProbeHardware'>,
  workload: MlWorkload,
): string | null => {
  const required = ML_WORKLOAD_MIN_GPU_MEMORY_BYTES[workload];
  const gpus = destination.lastProbeHardware?.gpus ?? [];
  if (!required || gpus.length === 0) {
    return null;
  }
  const largest = Math.max(...gpus.map((gpu) => gpu.memoryTotalBytes));
  if (largest >= required) {
    return null;
  }
  // D5: decimal GB in anything a person reads
  const gb = (bytes: number) => (bytes / 1000 ** 3).toFixed(1);
  return `${destination.name} has ${gb(largest)} GB of GPU memory; ${workload} needs ${gb(required)} GB`;
};

export type MlAdmissionInput = {
  destination: MlDestinationRow | undefined;
  workload: MlWorkload;
  endpoint: MlEndpoint | null;
  probe: MlEndpointProbe | null;
  /** Spend attributed to the destination inside the budget window, in USD. */
  spentUsd: number;
  /** FL-159: the catalogue model the request names, checked against Frameleaf Cloud's catalogue. */
  modelId?: string | null;
  /** FL-159: the hold a time-priced Frameleaf Cloud job needs from the AI Wallet, in USD. */
  holdUsd?: number | null;
  /** FL-186: the Studio feature of a Studio AI job, which names its model group. */
  studioFeature?: StudioAiCloudFeature | null;
  /**
   * FL-955: the request is this photo operation. It runs under the faithful workload's allow-list, consent,
   * budget and role rules, and is served only by a worker that proved the operation itself. Frameleaf
   * Cloud refuses it until it offers and prices these operations (FL-961).
   */
  photoOperation?: RestorationPhotoOperation;
  /**
   * FL-186: the probe is a stored check read for a view, not a live one. A check from before FL-186
   * cannot place a model in a group, so its model rules are skipped (unknown until the next check)
   * rather than refused; a live admission always checks again first.
   */
  fromStoredCheck?: boolean;
  createdCloudJob?: boolean;
  /**
   * FL-906: a generative edit on Frameleaf Cloud. It runs under the creative restoration workload's allow-list,
   * route and consent; its model comes from the `generative-edit` catalogue the estimate read (and the sealed
   * estimate binds), so the restoration model rules are not applied to it.
   */
  generative?: boolean;
};

export type MlAdmissionVerdict =
  { admitted: true } | { admitted: false; refusal: MlAdmissionRefusal; detail: string; consentUnconfirmed?: boolean };

type Refused = Extract<MlAdmissionVerdict, { admitted: false }>;
const refuse = (refusal: MlAdmissionRefusal, detail: string): Refused => ({ admitted: false, refusal, detail });
/** FL-201: a refusal returned before the consent version was compared. */
const refuseUnconfirmed = (refusal: MlAdmissionRefusal, detail: string): Refused => ({
  ...refuse(refusal, detail),
  consentUnconfirmed: true,
});

/**
 * FL-159: the Frameleaf Cloud rules, checked once the destination is enabled, allowed the workload
 * and consented. Evaluated from the gateway's own report (`probe.cloud`), in the order a person can
 * act on: reachability, entitlement, consent version, catalogue model, wallet, then the daily cap.
 * Every outcome refuses this destination; none picks another one.
 */
const evaluateCloudAdmission = (
  destination: MlDestinationRow,
  workload: MlWorkload,
  probe: MlEndpointProbe | null,
  modelId: string | null | undefined,
  holdUsd: number | null | undefined,
  studioFeature?: StudioAiCloudFeature | null,
  fromStoredCheck = false,
  generative = false,
): Refused | null => {
  const facts = probe?.cloud ?? null;
  if (!probe || !probe.reachable || !facts) {
    if (facts?.refusal) {
      return refuseUnconfirmed(facts.refusal.refusal, `${destination.name}: ${facts.refusal.detail}`);
    }
    return refuse(
      MlAdmissionRefusal.CloudUnavailable,
      `${destination.name}: Frameleaf Cloud is not available${probe?.error ? ` (${probe.error})` : ''}`,
    );
  }
  if (facts.refusal) {
    return refuseUnconfirmed(facts.refusal.refusal, `${destination.name}: ${facts.refusal.detail}`);
  }
  if (!facts.entitled) {
    return refuse(
      MlAdmissionRefusal.EntitlementMissing,
      `${destination.name}: the Frameleaf account has no cloud processing entitlement`,
    );
  }
  if (facts.consentRequiredVersion !== null && destination.consentVersion !== facts.consentRequiredVersion) {
    return refuse(
      MlAdmissionRefusal.ConsentVersionOutdated,
      `${destination.name}: consent ${destination.consentVersion ?? 'none'} was given, Frameleaf Cloud now requires ${facts.consentRequiredVersion}`,
    );
  }
  if (generative) {
    return cloudWalletRefusal(destination, facts, holdUsd);
  }
  // FL-186: a stored check from before model groups cannot place a model; a view shows it as waiting
  // for the next check (below) rather than refusing the model, and the live admission checks again
  const modelsKnown = !fromStoredCheck || facts.modelGroups !== undefined;
  // FL-183 (FC-34): the chosen model, else the catalogue's marked default for this work's group
  const model = cloudModelFor(workload, modelId, facts);
  const group = cloudModelGroupFor(workload, studioFeature);
  if (modelsKnown && model && !facts.modelIds.includes(model)) {
    return refuse(
      MlAdmissionRefusal.ModelMismatch,
      `${destination.name}: the model ${model} is not in the Frameleaf Cloud catalogue any more`,
    );
  }
  // FL-181 (P1), FL-186: a model in the catalogue is not proof it serves this job. Its catalogue group
  // (cloud workload, and mode for restoration) must be the job's own, so a faithful model never runs
  // creative work and a TTS model is never sent for speech to text.
  if (modelsKnown && model && (group === null || facts.modelGroups?.[model] !== group)) {
    return refuse(
      MlAdmissionRefusal.ModelMismatch,
      `${destination.name}: the model ${model} does not run ${group ?? workload} in the Frameleaf Cloud catalogue`,
    );
  }
  const wallet = cloudWalletRefusal(destination, facts, holdUsd);
  if (wallet) {
    return wallet;
  }
  if (!probe.workloads.includes(workload)) {
    return refuse(
      MlAdmissionRefusal.WorkloadNotServed,
      `${destination.name}: Frameleaf Cloud does not offer ${workload} to this account right now`,
    );
  }
  // FL-186: a stored check from before model groups cannot say whether this work has a model to send;
  // a view shows it as waiting (a transient refusal) and the live admission checks again first
  if (!modelsKnown) {
    return refuse(
      MlAdmissionRefusal.DestinationUnhealthy,
      `${destination.name}: checked before model groups; waiting for the next check`,
    );
  }
  if (model) {
    return null;
  }
  return refuse(
    MlAdmissionRefusal.ModelMismatch,
    `${destination.name}: ${missingModelDetail(workload, studioFeature)}`,
  );
};

/** The AI Wallet and daily cap rules of a Frameleaf Cloud admission. */
const cloudWalletRefusal = (
  destination: MlDestinationRow,
  facts: NonNullable<MlEndpointProbe['cloud']>,
  holdUsd: number | null | undefined,
): Refused | null => {
  const available = facts.balanceUsd - facts.heldUsd;
  if (facts.balanceUsd <= 0 || available <= 0) {
    return refuse(MlAdmissionRefusal.WalletInsufficient, `${destination.name}: the AI Wallet is empty`);
  }
  if (holdUsd !== null && holdUsd !== undefined && holdUsd > available) {
    return refuse(
      MlAdmissionRefusal.WalletInsufficient,
      `${destination.name}: this job needs $${holdUsd.toFixed(2)} held and the AI Wallet has $${available.toFixed(2)} available`,
    );
  }
  if (facts.dailyCapUsd !== null && facts.spentTodayUsd >= facts.dailyCapUsd) {
    return refuse(
      MlAdmissionRefusal.BudgetExceeded,
      `${destination.name}: today's AI Wallet limit of $${facts.dailyCapUsd.toFixed(2)} is reached`,
    );
  }
  return null;
};

/**
 * Why a Frameleaf Cloud job has no model to send (FL-183, FL-186): no model is chosen and the catalogue
 * marks no default for this region and licence, so the administrator picks one; no other model is
 * ever put in its place. Studio AI never takes a catalogue default, so it always asks for its own
 * choice per feature, and a Studio AI job that names no feature has no model group at all.
 */
const missingModelDetail = (workload: MlWorkload, studioFeature: StudioAiCloudFeature | null | undefined): string => {
  if (workload === MlWorkload.Clip || workload === MlWorkload.Face) {
    return `Frameleaf Cloud offers no model that matches this server's ${workload === MlWorkload.Clip ? 'smart search' : 'face'} model`;
  }
  if (workload !== MlWorkload.StudioAi) {
    return `Frameleaf Cloud recommends no model for ${workload} in this region; choose one in Where each job runs`;
  }
  if (!studioFeature) {
    return 'a Studio AI job must name its Studio feature (speech to text, captions or speech) before Frameleaf Cloud can choose its model';
  }
  const feature = studioFeature === 'speech' ? 'speech' : 'speech to text and captions';
  return `choose a Frameleaf Cloud model for Studio AI ${feature} in Where each job runs`;
};

/**
 * Whether Frameleaf Cloud may run `workload` for this destination now, or the refusal that says why
 * (FL-455). One check, so a caller walking several possible sources (FL-456) asks it the same way the
 * single-route admission does: the work is one Frameleaf Cloud can run, the destination is consented,
 * the work's disclosure is reviewed, the feature has its own consent (smart search, faces), the budget
 * allows it, and the gateway's last report (`probe`) says the account is linked, entitled, offers the
 * work and has a model for it (for smart search and faces, the one matching this server's pin).
 * `probe: null` is the pre-flight: only the rules before the cloud report are settled.
 */
export const frameleafCloudEligibility = ({
  destination,
  workload,
  probe,
  spentUsd,
  modelId,
  holdUsd,
  studioFeature,
  fromStoredCheck,
  createdCloudJob,
  generative,
}: Omit<MlAdmissionInput, 'destination' | 'endpoint'> & { destination: MlDestinationRow }): Refused | null => {
  if (!FRAMELEAF_CLOUD_ELIGIBLE_WORKLOADS.includes(workload)) {
    return refuse(MlAdmissionRefusal.WorkloadNotAllowed, `${destination.name}: ${workload} stays on this network`);
  }
  if (!hasRequiredConsent(destination)) {
    return refuse(
      MlAdmissionRefusal.ConsentMissing,
      `${destination.name} sends media off this network and has no recorded consent`,
    );
  }
  // Only workloads covered by the reviewed public disclosure can reach Cloud admission.
  // Cloud still requires its current consent version below, alongside administrator opt-in.
  if (hasPendingCloudDisclosure(workload)) {
    return refuse(
      MlAdmissionRefusal.DisclosurePending,
      `${destination.name}: disclosure pending for ${workload}; nothing is sent until its approved disclosure is available`,
    );
  }
  if (!createdCloudJob && destination.budgetLimitUsd !== null && spentUsd >= destination.budgetLimitUsd) {
    return refuse(
      MlAdmissionRefusal.BudgetExceeded,
      `${destination.name} has spent $${spentUsd.toFixed(2)} of its $${destination.budgetLimitUsd.toFixed(2)} limit`,
    );
  }
  // The pre-flight (no probe yet) only settles the rules above; the cloud rules need its report.
  if (probe === null) {
    return refuse(MlAdmissionRefusal.DestinationUnhealthy, `${destination.name} has not been checked yet`);
  }
  return (
    cloudFeatureConsentProblem(destination, workload, probe) ??
    evaluateCloudAdmission(destination, workload, probe, modelId, holdUsd, studioFeature, fromStoredCheck, generative)
  );
};

/**
 * FL-455: smart search and faces each need their own consent, recorded with Frameleaf Cloud and read
 * from its report; without it nothing of that work is sent, whatever else allows it.
 */
const cloudFeatureConsentProblem = (
  destination: MlDestinationRow,
  workload: MlWorkload,
  probe: MlEndpointProbe,
): Refused | null => {
  if (!FRAMELEAF_CLOUD_CATALOG_WORKLOADS.includes(workload) || !probe.cloud || probe.cloud.refusal) {
    // without a report the cloud rules refuse it as unavailable
    return null;
  }
  const features = probe.cloud.features;
  const consented = workload === MlWorkload.Clip ? features.smartSearch === true : features.faceRecognition === true;
  return consented
    ? null
    : refuse(
        MlAdmissionRefusal.ConsentMissing,
        `${destination.name}: ${workload === MlWorkload.Clip ? 'smart search' : 'faces'} is not turned on in the Frameleaf Cloud processing terms`,
      );
};

/**
 * The pure admission rule. Evaluated in order so the most fundamental problem is the one
 * reported: a missing destination is not also "unhealthy", and a destination without
 * consent is refused before any probe result is considered.
 */
export const evaluateAdmission = ({
  destination,
  workload,
  endpoint,
  probe,
  spentUsd,
  modelId,
  holdUsd,
  studioFeature,
  fromStoredCheck,
  createdCloudJob,
  photoOperation,
  generative,
}: MlAdmissionInput): MlAdmissionVerdict => {
  if (!destination) {
    return refuse(MlAdmissionRefusal.DestinationMissing, 'the destination does not exist');
  }
  if (photoOperation && destination.kind === MlDestinationKind.FrameleafCloud) {
    return refuse(
      MlAdmissionRefusal.WorkloadNotServed,
      `${destination.name} does not offer ${photoOperation === 'repair' ? 'Repair' : 'Suggested colours'} yet`,
    );
  }

  if (!destination.enabled) {
    return refuse(MlAdmissionRefusal.DestinationDisabled, `${destination.name} is disabled`);
  }
  if (!destination.workloads.includes(workload)) {
    return refuse(MlAdmissionRefusal.WorkloadNotAllowed, `${destination.name} is not allowed to run ${workload}`);
  }
  if (destination.kind === MlDestinationKind.FrameleafCloud) {
    return (
      frameleafCloudEligibility({
        destination,
        workload,
        probe,
        spentUsd,
        modelId,
        holdUsd,
        studioFeature,
        fromStoredCheck,
        createdCloudJob,
        generative,
      }) ?? { admitted: true }
    );
  }
  if (
    isRestorationWorkload(workload) &&
    !mayMixRoles(destination.kind) &&
    mlWorkerRoleOf(destination.workloads) === MlWorkerRole.Mixed
  ) {
    return refuse(
      MlAdmissionRefusal.RoleConflict,
      `${destination.name} is also allowed library analysis; restoration runs only on a separate worker`,
    );
  }
  if (!hasRequiredConsent(destination)) {
    return refuse(
      MlAdmissionRefusal.ConsentMissing,
      `${destination.name} sends media off this network and has no recorded consent`,
    );
  }
  if (destination.budgetLimitUsd !== null && spentUsd >= destination.budgetLimitUsd) {
    return refuse(
      MlAdmissionRefusal.BudgetExceeded,
      `${destination.name} has spent $${spentUsd.toFixed(2)} of its $${destination.budgetLimitUsd.toFixed(2)} limit`,
    );
  }
  if (!endpoint) {
    return refuse(MlAdmissionRefusal.EndpointUnresolved, `${destination.name} has no URL`);
  }
  if (!probe || !probe.reachable) {
    return refuse(
      MlAdmissionRefusal.DestinationUnhealthy,
      `${destination.name} did not answer${probe?.error ? `: ${probe.error}` : ''}`,
    );
  }
  if (photoOperation) {
    // FL-955: its own models and its own memory needs; the worker refuses a photo it cannot hold
    return (probe.photoOperations ?? []).includes(photoOperation)
      ? { admitted: true }
      : refuse(
          MlAdmissionRefusal.WorkloadNotServed,
          `${destination.name} has no ready model for ${photoOperation === 'repair' ? 'Repair' : 'Suggested colours'}`,
        );
  }
  if (!probe.workloads.includes(workload)) {
    return refuse(
      MlAdmissionRefusal.WorkloadNotServed,
      `${destination.name} reports it does not serve ${workload}${probe.error ? ` (${probe.error})` : ''}`,
    );
  }
  const memory = insufficientMemoryDetail(destination, workload);
  if (memory) {
    return { admitted: false, refusal: MlAdmissionRefusal.InsufficientMemory, detail: memory };
  }
  return { admitted: true };
};

export const healthFromProbe = (probe: MlEndpointProbe): MlDestinationHealth =>
  probe.reachable && probe.error === null ? MlDestinationHealth.Healthy : MlDestinationHealth.Unhealthy;

export const summarizeProbe = (probe: MlEndpointProbe): string => {
  if (!probe.reachable) {
    return probe.error ? `Unreachable: ${probe.error}` : 'Unreachable';
  }
  if (probe.error) {
    return `Reachable, capabilities unavailable: ${probe.error}`;
  }
  const served = probe.workloads.length > 0 ? probe.workloads.join(', ') : 'no workloads';
  const acceleration = probe.hardware?.preferredAcceleration ?? 'unknown acceleration';
  return `Serves ${served}; ${acceleration}; ${probe.latencyMs} ms`;
};

const budgetWindowStart = () => new Date(Date.now() - ML_BUDGET_WINDOW_DAYS * 24 * 60 * 60 * 1000);

/**
 * FL-2211: throws when this server's own rules (on or off, allow-list, consent, budget) refuse the work. Asks
 * nothing remote, so it can run under a lock to confirm an admission made before it.
 */
export const assertLocallyAllowed = async (
  mlDestinationRepository: Pick<MlDestinationRepository, 'getSpend'>,
  destination: MlDestinationRow,
  workload: MlWorkload,
) => {
  const spentUsd =
    destination.budgetLimitUsd === null
      ? 0
      : await mlDestinationRepository.getSpend(destination.id, budgetWindowStart());
  const verdict = evaluateAdmission({ destination, workload, endpoint: null, probe: null, spentUsd });
  // without a probe, "unhealthy" means every rule this server settles by itself has passed
  if (!verdict.admitted && verdict.refusal !== MlAdmissionRefusal.DestinationUnhealthy) {
    throw new MlDestinationRefusedError(verdict.refusal, workload, destination.id, verdict.detail);
  }
};

/**
 * Admit one request against one explicitly named destination, or refuse it.
 *
 * The probe is live (bounded by `ML_PROBE_FRESHNESS_MS`) so an endpoint that vanished since
 * the last periodic check is refused at admission rather than discovered mid-request. The
 * qualified desktop pool is selected before backend probing. The returned selection carries the
 * accounting hook; the machine-learning repository calls it
 * once per request and the row lands in `ml_workload_accounting` for FL-115.
 */
export const selectMlDestination = async (
  { mlDestinationRepository, machineLearningRepository, cloudMlSettings, selectBackgroundPool }: MlSelectionDeps,
  request: MlSelectionRequest,
): Promise<MlSelection> => {
  const destination = await mlDestinationRepository.getById(request.destinationId);
  if (!destination) {
    throw new MlDestinationNotFoundError(request.workload, request.destinationId);
  }
  if (request.requiredKind && destination.kind !== request.requiredKind) {
    throw new MlDestinationRefusedError(
      MlAdmissionRefusal.WorkloadNotAllowed,
      request.workload,
      destination.id,
      'the destination no longer matches the required kind',
    );
  }
  const assertAuthority = async () => {
    try {
      await mlDestinationRepository.assertRecoveryAuthority(destination);
    } catch {
      // Created cloud jobs recognize this existing revocation class before another upload.
      throw new MlDestinationRefusedError(
        MlAdmissionRefusal.DestinationDisabled,
        request.workload,
        destination.id,
        'replacement-local destination authority is unavailable',
      );
    }
  };
  await assertAuthority();

  if (request.homeOnly && isCloudDestination(destination.kind)) {
    throw new MlDestinationRefusedError(
      MlAdmissionRefusal.WorkloadNotAllowed,
      request.workload,
      destination.id,
      'search text is always read on this network, never on Frameleaf Cloud',
    );
  }

  if (destination.kind === MlDestinationKind.FrameleafCloud && cloudMlSettings) {
    const settings = await cloudMlSettings();
    if (!settings.enabled) {
      throw new MlDestinationRefusedError(
        MlAdmissionRefusal.CloudUnavailable,
        request.workload,
        destination.id,
        'Frameleaf Cloud processing is turned off in settings',
      );
    }
    if (!cloudRouteAllows(settings, request.workload)) {
      throw new MlDestinationRefusedError(
        MlAdmissionRefusal.WorkloadNotAllowed,
        request.workload,
        destination.id,
        `Where each job runs keeps ${request.workload} on this server`,
      );
    }
  }

  const resolved = resolveEndpoint(destination);
  const endpoint = resolved ? { ...resolved, assertAuthority } : null;
  const createdCloudJob = destination.kind === MlDestinationKind.FrameleafCloud && request.createdCloudJob === true;
  const spentUsd =
    destination.budgetLimitUsd === null || createdCloudJob
      ? 0
      : await mlDestinationRepository.getSpend(destination.id, budgetWindowStart());

  // Consent, allow-list and budget are decided before the network is touched, so a cloud
  // destination without consent is never even pinged with this request in hand.
  const preflight = evaluateAdmission({
    destination,
    workload: request.workload,
    endpoint,
    probe: null,
    spentUsd,
    holdUsd: request.holdUsd,
    studioFeature: request.studioFeature,
    createdCloudJob,
    photoOperation: request.photoOperation,
    generative: request.generative,
  });
  const desktopPoolOnlyHome =
    request.desktopPool === 'only' && [MlDestinationKind.Local, MlDestinationKind.Lan].includes(destination.kind);
  const bypassPreflightForDesktopPool =
    !preflight.admitted &&
    desktopPoolOnlyHome &&
    [MlAdmissionRefusal.DestinationUnhealthy, MlAdmissionRefusal.WorkloadNotAllowed].includes(preflight.refusal);
  if (
    !preflight.admitted &&
    preflight.refusal !== MlAdmissionRefusal.DestinationUnhealthy &&
    !bypassPreflightForDesktopPool
  ) {
    throw new MlDestinationRefusedError(preflight.refusal, request.workload, destination.id, preflight.detail);
  }

  let startedAt = new Date();
  const record = (usage: MlUsage) => {
    void mlDestinationRepository
      .recordAccounting({
        destinationId: destination.id,
        destinationKind: destination.kind,
        workload: request.workload,
        jobId: request.jobId ?? null,
        jobName: request.jobName ?? null,
        bytesSent: usage.bytesSent,
        bytesReceived: usage.bytesReceived,
        durationMs: usage.durationMs,
        outcome: usage.outcome,
        // Local and LAN work costs nothing measurable here; Frameleaf Cloud work is settled
        // later from its usage report (FL-159). Recording null keeps the row honest until then.
        costUsd: null,
        startedAt,
        finishedAt: new Date(startedAt.getTime() + usage.durationMs),
      })
      .catch(() => {
        // Accounting must never fail the inference that already happened.
      });
  };
  const isLegacyPool =
    [MlWorkload.Clip, MlWorkload.Ocr, MlWorkload.Face].includes(request.workload) ||
    (request.workload === MlWorkload.Enrichment && !!request.description);
  const isV3Pool =
    [
      MlWorkload.StudioAi,
      MlWorkload.PetRecognition,
      MlWorkload.RestorationFaithful,
      MlWorkload.RestorationCreative,
      MlWorkload.Interpolation,
      MlWorkload.Upscale,
    ].includes(request.workload) ||
    // A description is taken by the pool asked below or not at all; the Locked-content check is offered to a
    // desktop by its own caller after admission.
    (request.workload === MlWorkload.Enrichment && request.desktopPool === 'only' && !request.description);
  const poolEligible =
    !!selectBackgroundPool &&
    (isLegacyPool || isV3Pool) &&
    [MlDestinationKind.Local, MlDestinationKind.Lan].includes(destination.kind);
  if (poolEligible && request.desktopPool !== 'skip') {
    // Desktop capacity is admitted by its own qualification; NAS backend health is irrelevant to it. A desktop
    // must be ready to take the job now, on a first run and on a retry alike: otherwise the destination itself
    // is asked, so a job never waits on a computer that is switched off.
    const pool = await selectBackgroundPool!(
      {
        destinationId: destination.id,
        kind: destination.kind,
        workload: request.workload,
        endpoint: endpoint as MlEndpoint,
        cloudModelId: null,
        record,
      },
      { requireReady: true, ...(request.ownerId && { ownerId: request.ownerId }) },
    );
    if (pool.desktopClip || pool.desktopOcr || pool.desktopFace || pool.desktopDescription || pool.desktopTask) {
      await assertAuthority();
      return pool;
    }
    if (isV3Pool && request.desktopPool === 'only') {
      return {
        destinationId: destination.id,
        kind: destination.kind,
        workload: request.workload,
        endpoint: endpoint as MlEndpoint,
        cloudModelId: null,
        record,
      };
    }
  }
  if (
    isV3Pool &&
    request.desktopPool === 'only' &&
    !selectBackgroundPool &&
    [MlDestinationKind.Local, MlDestinationKind.Lan].includes(destination.kind)
  ) {
    return {
      destinationId: destination.id,
      kind: destination.kind,
      workload: request.workload,
      endpoint: endpoint as MlEndpoint,
      cloudModelId: null,
      record,
    };
  }
  if (request.desktopPool === 'only') {
    // FL-456: the order reached the person's computers and none of them can take this job now.
    throw new MlDestinationRefusedError(
      MlAdmissionRefusal.DestinationUnhealthy,
      request.workload,
      destination.id,
      'no Frameleaf Desktop helper is ready for this work',
    );
  }

  // Cloud consent can change during an admitted upload; a cached required version cannot authorize
  // another file, part, retry or start. Local destination health keeps its existing freshness bound.
  const probe = await machineLearningRepository.probe(endpoint as MlEndpoint, {
    maxAgeMs: destination.kind === MlDestinationKind.FrameleafCloud ? 0 : ML_PROBE_FRESHNESS_MS,
    includeHardware: false,
  });
  // Local admissions share a cached observation. Its timestamp is already in the row we read,
  // so avoid another database round trip until the worker is actually probed again.
  if (
    destination.kind === MlDestinationKind.FrameleafCloud ||
    !destination.lastProbeAt ||
    probe.probedAt.getTime() > new Date(destination.lastProbeAt).getTime()
  ) {
    await mlDestinationRepository.recordProbe(
      destination.id,
      {
        health: healthFromProbe(probe),
        summary: summarizeProbe(probe),
        workloads: probe.reachable ? probe.workloads : null,
        probedAt: probe.probedAt,
        ...(probe.cloud !== undefined && { cloud: probe.cloud }),
      },
      destination,
    );
  }

  // FL-186: the Frameleaf Cloud model an administrator chose for this job's model group, whatever the
  // workload's route points at, so a "Both" workload routed to this server still sends its chosen model
  // when a job goes to the cloud. Other destinations never read it.
  const group =
    destination.kind === MlDestinationKind.FrameleafCloud
      ? cloudModelGroupFor(request.workload, request.studioFeature)
      : null;
  // FL-455: smart search and faces have no choice to read; they name the model matching this server's pin
  const modelId =
    request.modelSku ??
    (group && isCloudModelGroup(group) ? await mlDestinationRepository.getCloudModelChoice(group) : null);

  const verdict = evaluateAdmission({
    destination,
    workload: request.workload,
    endpoint,
    probe,
    spentUsd,
    modelId,
    holdUsd: request.holdUsd,
    studioFeature: request.studioFeature,
    createdCloudJob,
    photoOperation: request.photoOperation,
    generative: request.generative,
  });
  if (!verdict.admitted) {
    throw new MlDestinationRefusedError(
      verdict.refusal,
      request.workload,
      destination.id,
      verdict.detail,
      !!verdict.consentUnconfirmed,
      probe.cloudError,
    );
  }

  startedAt = new Date();
  await assertAuthority();
  return {
    destinationId: destination.id,
    kind: destination.kind,
    workload: request.workload,
    endpoint: endpoint as MlEndpoint,
    cloudModelId:
      destination.kind === MlDestinationKind.FrameleafCloud
        ? cloudModelFor(request.workload, modelId, probe.cloud)
        : null,
    record,
  };
};

/**
 * The destination the administrator routed a library workload to. Missing route: refusal.
 * This is how face, CLIP, OCR and enrichment jobs name their destination; the route is
 * explicit configuration, not a search.
 */
export const routedMlDestinationId = async (
  mlDestinationRepository: MlDestinationRepository,
  workload: MlWorkload,
): Promise<string> => {
  const route = await mlDestinationRepository.getRoute(workload);
  if (!route) {
    throw new MlDestinationRefusedError(
      MlAdmissionRefusal.WorkloadNotRouted,
      workload,
      null,
      `no destination is routed for ${workload}; choose one in Where work runs`,
    );
  }
  return route.destinationId;
};

/**
 * FL-455: the destination at home for `workload`: the one it is routed to, unless that is Frameleaf Cloud,
 * then this server's own machine learning. A refusal when this server has none turned on; nothing is ever
 * sent to the cloud from here. Used for search text, which always stays home, and for work whose Frameleaf
 * Cloud result was refused.
 */
export const homeMlDestinationId = async (
  mlDestinationRepository: MlDestinationRepository,
  workload: MlWorkload,
): Promise<string> => {
  const routed = await routedMlDestinationId(mlDestinationRepository, workload);
  const destination = await mlDestinationRepository.getById(routed);
  if (!destination || !isCloudDestination(destination.kind)) {
    return routed;
  }
  const local = ((await mlDestinationRepository.getAll()) ?? []).find(
    (row) => row.kind === MlDestinationKind.Local && row.enabled,
  );
  if (!local) {
    throw new MlDestinationRefusedError(
      MlAdmissionRefusal.WorkloadNotRouted,
      workload,
      null,
      `${workload === MlWorkload.Clip ? 'search text' : workload} runs on this network here; turn on this server's machine learning`,
    );
  }
  return local.id;
};

/**
 * FL-455: where a CLIP text query (search, smart albums, tags, classification) is encoded. Search text
 * always stays on this network (`homeMlDestinationId`); it is never sent to the cloud.
 */
export const clipTextDestinationId = (mlDestinationRepository: MlDestinationRepository): Promise<string> =>
  homeMlDestinationId(mlDestinationRepository, MlWorkload.Clip);
