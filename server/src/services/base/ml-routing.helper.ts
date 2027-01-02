import type { DatabaseRepository } from 'src/repositories/database.repository.js';
import type { JobRepository } from 'src/repositories/job.repository.js';
import type { LoggingRepository } from 'src/repositories/logging.repository.js';
import type {
  MachineLearningRepository,
  MlSelection,
  ModelPayload,
} from 'src/repositories/machine-learning.repository.js';
import type { MlDestinationRepository } from 'src/repositories/ml-destination.repository.js';
import type { NotificationRepository } from 'src/repositories/notification.repository.js';
import type { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import type { UserRepository } from 'src/repositories/user.repository.js';
import type { DesktopModelProfile } from 'src/utils/desktop-model-catalogue.js';
import type { MlSelectionRequest } from 'src/utils/ml-destination.js';
import {
  DatabaseLock,
  MlDestinationKind,
  MlProcessingSource,
  MlWorkload,
  NotificationLevel,
  NotificationType,
  SystemMetadataKey,
} from 'src/enum.js';
import { queueExecution } from 'src/queue/context.js';
import { JobDependencyUnavailable } from 'src/queue/dependency.js';
import {
  DEFAULT_DESKTOP_AFFINITY_CONFIG,
  DESKTOP_AFFINITY_METADATA_KEY,
  DesktopAffinityConfigSchema,
  normalizeDesktopWorkloadKey,
} from 'src/utils/desktop-gpu-policy.js';
import {
  MlDestinationNotFoundError,
  MlDestinationRefusedError,
  clipTextDestinationId,
  homeMlDestinationId,
  isCloudDestination,
  routedMlDestinationId,
  selectMlDestination,
} from 'src/utils/ml-destination.js';

const COMPUTER_AWAY_REMINDER_MS = 12 * 3_600_000;
const DEFAULT_LIVE_CLIP_FALLBACK_MS = 2000;

export interface MlRoutingDeps {
  jobRepository: JobRepository;
  userRepository: UserRepository;
  mlDestinationRepository: MlDestinationRepository;
  machineLearningRepository: MachineLearningRepository;
  systemMetadataRepository: SystemMetadataRepository;
  databaseRepository: DatabaseRepository;
  notificationRepository: NotificationRepository;
  logger: LoggingRepository;
  keepsPhotosHome?: (ownerId: string) => Promise<boolean>;
  isHomeOnly?: (request: Pick<MlSelectionRequest, 'homeOnly' | 'ownerId'>) => Promise<boolean>;
  selectMlDestination?: (request: MlSelectionRequest) => Promise<MlSelection>;
}

const isDestinationTransientFailure = (error: unknown): boolean =>
  error instanceof MlDestinationRefusedError ||
  error instanceof MlDestinationNotFoundError ||
  error instanceof JobDependencyUnavailable;

async function isCloudDestinationId(
  mlDestinationRepository: MlDestinationRepository,
  destinationId: string,
): Promise<boolean> {
  const destination = await mlDestinationRepository.getById(destinationId);
  return Boolean(destination && isCloudDestination(destination.kind));
}

/** Returns whether an account has opted out of Frameleaf Cloud processing for its media. */
export async function keepsOwnerPhotosHome(
  deps: Pick<MlRoutingDeps, 'userRepository'>,
  ownerId: string,
): Promise<boolean> {
  const optOuts = await deps.userRepository.getCloudProcessingOptOuts([ownerId]);
  return optOuts.has(ownerId);
}

/** Determines whether an ML request must remain on the local network. */
export async function shouldKeepMlHomeOnly(
  deps: Pick<MlRoutingDeps, 'userRepository' | 'keepsPhotosHome'>,
  request: Pick<MlSelectionRequest, 'homeOnly' | 'ownerId'>,
): Promise<boolean> {
  if (request.homeOnly) {
    return true;
  }
  if (!request.ownerId) {
    return false;
  }
  return deps.keepsPhotosHome ? deps.keepsPhotosHome(request.ownerId) : keepsOwnerPhotosHome(deps, request.ownerId);
}

/** Runs live admission checks for one explicit ML destination. */
export function admitMlDestination(
  deps: Pick<MlRoutingDeps, 'mlDestinationRepository' | 'machineLearningRepository'>,
  request: MlSelectionRequest,
): Promise<MlSelection> {
  return selectMlDestination(
    {
      mlDestinationRepository: deps.mlDestinationRepository,
      machineLearningRepository: deps.machineLearningRepository,
      selectBackgroundPool: (selection, options) =>
        request.guestFace && request.ownerId
          ? deps.machineLearningRepository.selectGuestFacePool(selection, request.ownerId, options?.requireReady)
          : deps.machineLearningRepository.selectBackgroundPool(selection, request.jobId, options?.requireReady, {
              ownerId: request.ownerId,
              sourceAssetId: request.sourceAssetId,
            }),
    },
    request,
  );
}

/** Admits a request against a named destination while respecting home-only and pinned-destination rules. */
export async function resolveMlDestination(
  deps: Pick<
    MlRoutingDeps,
    | 'jobRepository'
    | 'userRepository'
    | 'mlDestinationRepository'
    | 'machineLearningRepository'
    | 'keepsPhotosHome'
    | 'isHomeOnly'
  >,
  request: MlSelectionRequest,
): Promise<MlSelection> {
  const homeOnly = deps.isHomeOnly ? await deps.isHomeOnly(request) : await shouldKeepMlHomeOnly(deps, request);
  let destinationId = await deps.jobRepository.pinDestination(request.workload, request.destinationId);

  if (
    homeOnly &&
    destinationId !== request.destinationId &&
    (await isCloudDestinationId(deps.mlDestinationRepository, destinationId))
  ) {
    destinationId = request.destinationId;
  }

  return admitMlDestination(deps, { ...request, destinationId, homeOnly });
}

async function tryLocalServerFallback(
  deps: Pick<MlRoutingDeps, 'systemMetadataRepository' | 'mlDestinationRepository'>,
  affinityMode: string | undefined,
  firstSource: MlProcessingSource | undefined,
  request: Omit<MlSelectionRequest, 'destinationId'>,
  admit: (admission: MlSelectionRequest) => Promise<MlSelection>,
): Promise<MlSelection | undefined> {
  if (affinityMode === 'desktop-gpu-only-wait' || firstSource !== MlProcessingSource.Desktops) {
    return undefined;
  }

  const storedUnavailable = await deps.systemMetadataRepository.get(SystemMetadataKey.MlUnavailableBehaviour);
  if (storedUnavailable?.whenUnavailable !== 'fallback' && affinityMode !== 'prefer-desktop-with-server-fallback') {
    return undefined;
  }

  try {
    const localId = await homeMlDestinationId(deps.mlDestinationRepository, request.workload);
    return await admit({ ...request, destinationId: localId, desktopPool: 'skip' });
  } catch {
    return undefined;
  }
}

/** Handles admin notification deduplication and wait/stop behavior when a home desktop destination is unreachable. */
async function handleDesktopDestinationUnavailable(
  deps: Pick<
    MlRoutingDeps,
    | 'systemMetadataRepository'
    | 'mlDestinationRepository'
    | 'databaseRepository'
    | 'userRepository'
    | 'notificationRepository'
    | 'logger'
  >,
  error: unknown,
  source: MlProcessingSource | undefined,
  workload: MlWorkload,
): Promise<unknown> {
  if (source !== MlProcessingSource.Desktops || !(error instanceof MlDestinationRefusedError) || !error.destinationId) {
    return error;
  }

  const destinationId = error.destinationId;
  const stored = await deps.systemMetadataRepository.get(SystemMetadataKey.MlUnavailableBehaviour);
  const whenUnavailable = stored?.whenUnavailable ?? 'wait';
  const destination = await deps.mlDestinationRepository.getById(destinationId);
  // FL-2379: work held for a Frameleaf Desktop that has never signed in waits on purpose (first-run setup
  // offers this). No computer is away, so nobody is told one is, and the work is not stopped.
  if (
    destination?.kind === MlDestinationKind.Local &&
    (await deps.mlDestinationRepository.getDesktopCounts()).approved === 0
  ) {
    return error;
  }
  // FL-2538: work given to one Frameleaf Desktop waits for that one, not for the server handing it out
  const chosenId = (await deps.mlDestinationRepository.getDesktopChoices())?.[workload]?.deviceId;
  const helpers =
    chosenId || destination?.kind === MlDestinationKind.Local
      ? await deps.mlDestinationRepository.getDesktopHelpers()
      : [];
  const chosen = chosenId ? helpers.find(({ id }) => id === chosenId) : undefined;
  // FL-2543: a changed permission signed it out, and it signs in again by itself within minutes
  if (chosen ? chosen.signingIn : helpers.some(({ signingIn }) => signingIn)) {
    return error;
  }
  const displayName = (chosen ? chosen.name : destination?.name) ?? 'A computer at home';

  // FL-2543: it is connected, and somebody has to download its models there
  const searchRefused = workload === MlWorkload.Clip && !!chosen?.searchRefused && chosen.sleeping === false;
  const needsModels = !searchRefused && !!chosen && !chosen.ready && chosen.sleeping === false;
  const problem = searchRefused
    ? `${displayName} can’t do Smart Search`
    : needsModels
      ? `${displayName} needs its AI models`
      : `${displayName} isn’t answering`;

  // each problem has its own reminder, so one never holds back another
  const awayId = `${chosen ? chosen.id : destinationId}${searchRefused ? ':search' : needsModels ? ':models' : ''}`;

  const recentlyNotified = (state: typeof stored): boolean => {
    const timestamp = state?.notified?.[awayId];
    return Boolean(timestamp && Date.now() - Date.parse(timestamp) <= COMPUTER_AWAY_REMINDER_MS);
  };

  try {
    const shouldNotify =
      !recentlyNotified(stored) &&
      (await deps.databaseRepository.withLock(DatabaseLock.SystemConfigUpdate, async () => {
        const current = await deps.systemMetadataRepository.get(SystemMetadataKey.MlUnavailableBehaviour);
        if (recentlyNotified(current)) {
          return false;
        }
        await deps.systemMetadataRepository.set(SystemMetadataKey.MlUnavailableBehaviour, {
          whenUnavailable: current?.whenUnavailable ?? 'wait',
          notified: { ...current?.notified, [awayId]: new Date().toISOString() },
        });
        return true;
      }));

    if (shouldNotify) {
      const admins = (await deps.userRepository.getList()).filter((user) => user.isAdmin && !user.deletedAt);
      const description =
        whenUnavailable === 'stop'
          ? 'Work sent to it has stopped. Choose another place for it in Computers, then retry it.'
          : searchRefused
            ? 'Work sent to it waits. This server couldn’t use its search model; the server log says why.'
            : needsModels
              ? 'Work sent to it waits. Open Frameleaf Desktop on that computer to download them.'
              : 'Work sent to it waits, and starts when it is back.';

      for (const admin of admins) {
        await deps.notificationRepository.create({
          userId: admin.id,
          type: NotificationType.Custom,
          level: NotificationLevel.Warning,
          title: problem,
          description,
          data: JSON.stringify({ link: '/user-settings?area=processing&section=computers' }),
        });
      }
    }
  } catch (notifyError) {
    deps.logger.warn(`Could not tell administrators that ${displayName} has a problem: ${notifyError}`);
  }

  if (whenUnavailable === 'stop') {
    const execution = queueExecution.getStore();
    if (execution) {
      execution.dependencyReason = undefined;
    }
    return new Error(`${problem}; its work stops until it is sent elsewhere`);
  }

  return error;
}

/** Walks the configured processing order for a library workload, honoring affinity, pins, and desktop fallback rules. */
export async function resolveRoutedMlDestination(
  deps: MlRoutingDeps,
  routed: Omit<MlSelectionRequest, 'destinationId'>,
): Promise<MlSelection> {
  const selectDestination = deps.selectMlDestination ?? ((req) => resolveMlDestination(deps, req));
  const homeOnly = deps.isHomeOnly ? await deps.isHomeOnly(routed) : await shouldKeepMlHomeOnly(deps, routed);
  const request = { ...routed, homeOnly };

  const pinned = await deps.jobRepository.pinnedDestination(request.workload);
  if (pinned && !homeOnly && (await isCloudDestinationId(deps.mlDestinationRepository, pinned))) {
    return selectDestination({ ...request, destinationId: pinned });
  }

  const rawAffinity = await deps.systemMetadataRepository.get(DESKTOP_AFFINITY_METADATA_KEY as SystemMetadataKey);
  const affinityParsed = DesktopAffinityConfigSchema.safeParse(rawAffinity ?? DEFAULT_DESKTOP_AFFINITY_CONFIG);
  const affinityKey = normalizeDesktopWorkloadKey(request.workload);
  const affinityMode = affinityKey && affinityParsed.success ? affinityParsed.data.workloads?.[affinityKey] : undefined;

  const route = (await deps.mlDestinationRepository.resolveRoute(request.workload)) ?? [];
  const ordered = route.filter((candidate) => {
    if (homeOnly && candidate.source === MlProcessingSource.Cloud) {
      return false;
    }
    if (
      affinityMode === 'server-only' &&
      candidate.source === MlProcessingSource.Desktops &&
      !candidate.desktopChosen
    ) {
      return false;
    }
    if (affinityMode === 'desktop-gpu-only-wait' && candidate.source !== MlProcessingSource.Desktops) {
      return false;
    }
    return true;
  });

  const candidates = pinned
    ? [
        ...ordered.filter((candidate) => candidate.destinationId === pinned),
        ...ordered.filter((candidate) => candidate.destinationId !== pinned),
      ]
    : ordered;

  const admit = (admission: MlSelectionRequest) =>
    pinned ? admitMlDestination(deps, admission) : selectDestination(admission);

  const available = candidates.filter((candidate) => candidate.available);
  if (available.length === 0) {
    const fallback = await tryLocalServerFallback(deps, affinityMode, candidates[0]?.source, request, admit);
    if (fallback) {
      return fallback;
    }

    const destinationId =
      candidates[0]?.destinationId ??
      (homeOnly
        ? await homeMlDestinationId(deps.mlDestinationRepository, request.workload)
        : await routedMlDestinationId(deps.mlDestinationRepository, request.workload));
    const [firstCandidate] = candidates;
    // FL-2379: "Desktop only, wait" with nowhere of its own to wait (this server recorded no route for the
    // work) still waits for a Desktop. Without this the work ran on this server, which the mode forbids.
    const desktopOnly = affinityMode === 'desktop-gpu-only-wait' ? ('only' as const) : undefined;
    const desktopPool = firstCandidate
      ? firstCandidate.desktopPool
        ? ('only' as const)
        : ('skip' as const)
      : desktopOnly;

    try {
      return await admit({ ...request, destinationId, ...(desktopPool && { desktopPool }) });
    } catch (error) {
      throw await handleDesktopDestinationUnavailable(deps, error, candidates[0]?.source, request.workload);
    }
  }

  const execution = queueExecution.getStore();
  const initialReason = execution?.dependencyReason;
  let firstFailure: { error: unknown; reason: typeof initialReason } | undefined;

  for (const candidate of available) {
    try {
      const selection = await admitMlDestination(deps, {
        ...request,
        destinationId: candidate.destinationId,
        desktopPool: candidate.desktopPool ? 'only' : 'skip',
      });
      if (execution) {
        execution.dependencyReason = initialReason;
      }
      await deps.jobRepository.pinDestination(request.workload, selection.destinationId);
      return selection;
    } catch (error) {
      if (!isDestinationTransientFailure(error)) {
        throw error;
      }
      firstFailure ??= { error, reason: execution?.dependencyReason };
      if (execution) {
        execution.dependencyReason = initialReason;
      }
    }
  }

  if (execution) {
    execution.dependencyReason = firstFailure!.reason;
  }

  const fallback = await tryLocalServerFallback(deps, affinityMode, available[0]?.source, request, admit);
  if (fallback) {
    if (execution) {
      execution.dependencyReason = initialReason;
    }
    return fallback;
  }

  throw await handleDesktopDestinationUnavailable(deps, firstFailure!.error, available[0]?.source, request.workload);
}

/** Admits a local-network CLIP text query with SLA-bounded desktop dispatch and automatic local fallback. */
export async function resolveClipTextDestination(
  deps: Pick<
    MlRoutingDeps,
    | 'jobRepository'
    | 'userRepository'
    | 'mlDestinationRepository'
    | 'machineLearningRepository'
    | 'systemMetadataRepository'
    | 'keepsPhotosHome'
    | 'isHomeOnly'
    | 'selectMlDestination'
  >,
  request: Omit<MlSelectionRequest, 'destinationId' | 'workload'> = {},
): Promise<MlSelection> {
  const selectDestination = deps.selectMlDestination ?? ((req) => resolveMlDestination(deps, req));
  const destinationId = await clipTextDestinationId(deps.mlDestinationRepository);
  const selection = await selectDestination({
    ...request,
    workload: MlWorkload.Clip,
    destinationId,
    homeOnly: true,
  });

  if (!selection.desktopClip) {
    return selection;
  }

  const rawAffinity = await deps.systemMetadataRepository.get(DESKTOP_AFFINITY_METADATA_KEY as SystemMetadataKey);
  const affinity = DesktopAffinityConfigSchema.safeParse(rawAffinity ?? DEFAULT_DESKTOP_AFFINITY_CONFIG);
  const affinityMode = affinity.success ? affinity.data.workloads?.clip : undefined;
  const slaMs = affinity.success ? affinity.data.liveClipTextFallbackMs : DEFAULT_LIVE_CLIP_FALLBACK_MS;

  const admitLocal = () =>
    admitMlDestination(deps, {
      ...request,
      workload: MlWorkload.Clip,
      destinationId,
      homeOnly: true,
      desktopPool: 'skip',
    });

  if (affinityMode === 'server-only') {
    return admitLocal();
  }

  const runDesktopClip = selection.desktopClip;
  return Object.freeze({
    ...selection,
    desktopClip: async (payload: ModelPayload, profile: DesktopModelProfile) => {
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      const slaTimeout = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => reject(new Error('desktop_clip_text_sla_exceeded')), slaMs);
      });

      try {
        return await Promise.race([runDesktopClip(payload, profile), slaTimeout]);
      } catch {
        const fallbackSelection = await admitLocal();
        if (fallbackSelection.desktopClip) {
          return fallbackSelection.desktopClip(payload, profile);
        }
        if ('text' in payload) {
          // FL-2362: callers decode this as the desktop's own raw result (`parseBoundClipResult`), so the local
          // vector goes back in that shape; a bare vector failed every fallback and lost whole vocabulary encodes.
          return {
            clip: await deps.machineLearningRepository.encodeText(fallbackSelection, payload.text, {
              modelName: profile.modelName,
            }),
          };
        }
        throw new Error('desktop_clip_text_sla_exceeded');
      } finally {
        if (timeoutHandle) {
          clearTimeout(timeoutHandle);
        }
      }
    },
  });
}
