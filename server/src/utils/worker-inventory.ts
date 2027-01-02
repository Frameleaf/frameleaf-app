import type { WorkerInventoryEntryDto, WorkerWorkReason } from 'src/dtos/worker-inventory.dto.js';
import type { JobRepository } from 'src/repositories/job.repository.js';
import type { DesktopHelperRow, DesktopWorkRow } from 'src/repositories/ml-destination.repository.js';
import { MlWorkerReadiness, MlWorkload, QueueName } from 'src/enum.js';
import {
  DESKTOP_V3_WORKLOAD_KEYS,
  type DesktopV3WorkloadKey,
  DesktopV3WorkloadKeySchema,
  PRO_GPU_WORKLOAD_KEYS,
  getMlWorkloadForDesktopKey,
  isDesktopWorkloadCategoryEnabled,
} from 'src/utils/desktop-gpu-policy.js';

/**
 * Library analysis and the queues it runs on (FL-72).
 *
 * Each library workload is routed to exactly one destination, and these are the queues whose
 * jobs make that workload's requests, so a workload's backlog is the work waiting for its routed
 * destination. Facial recognition (clustering) and duplicate detection (vector search) run in the
 * database, and video duplicate fingerprints (FL-651) on the server, so they are not listed.
 */
export const LIBRARY_ANALYSIS_QUEUES: Readonly<Record<MlWorkload, readonly QueueName[]>> = {
  [MlWorkload.Face]: [QueueName.FaceDetection],
  [MlWorkload.Clip]: [QueueName.SmartSearch],
  [MlWorkload.Ocr]: [QueueName.Ocr],
  [MlWorkload.Enrichment]: [QueueName.ImageDescription, QueueName.NsfwDetection],
  [MlWorkload.RestorationFaithful]: [],
  [MlWorkload.RestorationCreative]: [],
  [MlWorkload.StudioAi]: [],
  [MlWorkload.Upscale]: [],
  [MlWorkload.Interpolation]: [],
  [MlWorkload.StudioRender]: [],
  [MlWorkload.PetRecognition]: [QueueName.PetRecognition],
};

/** Every queue that carries library-analysis requests, once each. */
export const ALL_LIBRARY_ANALYSIS_QUEUES: readonly QueueName[] = [
  ...new Set(Object.values(LIBRARY_ANALYSIS_QUEUES).flat()),
];

export type QueueBacklog = { queue: QueueName; active: number; waiting: number; paused: boolean };

/**
 * Active and waiting jobs on each queue. A paused queue reports its jobs but counts as no backlog
 * for the purpose of holding restoration back: an administrator who paused face detection has
 * not asked restoration to wait behind it indefinitely.
 */
export const readQueueBacklogs = async (
  jobRepository: Pick<JobRepository, 'getJobCounts' | 'isPaused'>,
  queues: readonly QueueName[],
): Promise<QueueBacklog[]> => {
  const result: QueueBacklog[] = [];
  for (const queue of queues) {
    const [counts, paused] = await Promise.all([jobRepository.getJobCounts(queue), jobRepository.isPaused(queue)]);
    result.push({ queue, active: counts.active ?? 0, waiting: (counts.waiting ?? 0) + (counts.paused ?? 0), paused });
  }
  return result;
};

/** Jobs library analysis still has to run, not counting paused queues. */
export const libraryAnalysisBacklog = (backlogs: readonly QueueBacklog[]): number => {
  let total = 0;
  for (const entry of backlogs) {
    if (!entry.paused) {
      total += entry.active + entry.waiting;
    }
  }
  return total;
};

/** The kinds of work an administrator places on a computer. Studio renders go to render workers instead. */
const PLACED_WORKLOADS: readonly MlWorkload[] = Object.values(MlWorkload).filter(
  (workload) => workload !== MlWorkload.StudioRender,
);

/** The desktop work that stands for each kind: what it has to be able to do before the kind is given to it. */
const DESKTOP_MAIN_WORK: Partial<Record<MlWorkload, readonly DesktopV3WorkloadKey[]>> = {
  [MlWorkload.Face]: ['face'],
  [MlWorkload.Clip]: ['clip'],
  [MlWorkload.Ocr]: ['ocr'],
  [MlWorkload.Enrichment]: ['description'],
  [MlWorkload.PetRecognition]: ['animal-detect'],
  [MlWorkload.RestorationFaithful]: ['restoration-faithful'],
  [MlWorkload.RestorationCreative]: ['restoration-creative'],
  [MlWorkload.Interpolation]: ['interpolation'],
  // Studio's tools are separate models; any one of them makes the computer useful to Studio
  [MlWorkload.StudioAi]: DESKTOP_V3_WORKLOAD_KEYS.filter(
    (key) => getMlWorkloadForDesktopKey(key) === MlWorkload.StudioAi,
  ),
};

type CanTake = { workload: MlWorkload; reason: WorkerWorkReason | null };

/** FL-2537: what a Frameleaf Desktop can take, and one reason for each kind of work it can't. */
export const desktopCanTake = (
  desktop: Pick<
    DesktopHelperRow,
    'ready' | 'sleeping' | 'household' | 'withdrawnWorkloads' | 'categorySwitches' | 'proGpuPack' | 'qualifiedWorkloads'
  >,
): CanTake[] => {
  const reasonFor = (workload: MlWorkload): WorkerWorkReason | null => {
    const keys = DESKTOP_MAIN_WORK[workload];
    if (!keys) return 'not-supported';
    const on = keys.filter((key) => isDesktopWorkloadCategoryEnabled(desktop.categorySwitches, key));
    if (on.length === 0) return 'turned-off';
    // its models are only known while it is connected
    if (!desktop.ready) return desktop.sleeping === false ? 'no-model' : 'not-answering';
    const held = new Set(desktop.withdrawnWorkloads?.map((entry) => entry.workload));
    if (!on.some((key) => desktop.qualifiedWorkloads?.includes(key) && !held.has(key))) {
      if (on.some((key) => held.has(key))) return 'held-back';
      return on.every((key) => PRO_GPU_WORKLOAD_KEYS.has(key)) && !desktop.proGpuPack?.installed
        ? 'pro-gpu-pack-needed'
        : 'no-model';
    }
    return desktop.household ? null : 'own-photos-only';
  };
  return PLACED_WORKLOADS.map((workload) => ({ workload, reason: reasonFor(workload) }));
};

/** FL-2537: the same for a computer added by address, this server and Frameleaf Cloud, from their last check. */
export const destinationCanTake = ({
  readiness,
  servedWorkloads,
  admission,
}: Pick<WorkerInventoryEntryDto, 'readiness' | 'servedWorkloads' | 'admission'>): CanTake[] => {
  const reasonFor = (workload: MlWorkload): WorkerWorkReason | null => {
    const verdict = admission.find((entry) => entry.workload === workload);
    if (verdict?.admitted) return null;
    if (readiness === MlWorkerReadiness.Disabled) return 'turned-off';
    if (servedWorkloads && !servedWorkloads.includes(workload)) return 'not-supported';
    if (readiness === MlWorkerReadiness.Unreachable || readiness === MlWorkerReadiness.Unknown) return 'not-answering';
    // allowed but refused: `admission` has the detail. Otherwise it could, and is not allowed to.
    return verdict ? 'refused' : 'turned-off';
  };
  return PLACED_WORKLOADS.map((workload) => ({ workload, reason: reasonFor(workload) }));
};

/** FL-2537: desktop work by model, added up per kind of work. */
export const desktopWorking = (working: readonly Pick<DesktopWorkRow, 'workload' | 'active'>[]) => {
  const byWorkload = new Map<MlWorkload, number>();
  for (const { workload, active } of working) {
    const key = DesktopV3WorkloadKeySchema.safeParse(workload);
    if (!key.success) continue;
    const kind = getMlWorkloadForDesktopKey(key.data);
    byWorkload.set(kind, (byWorkload.get(kind) ?? 0) + active);
  }
  return [...byWorkload].map(([workload, active]) => ({ workload, active }));
};
