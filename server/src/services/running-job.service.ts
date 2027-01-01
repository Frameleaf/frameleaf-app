import { Injectable } from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { JobRunResponseDto, mapJobRun } from 'src/dtos/job-run.dto.js';
import { mapMemoryExport } from 'src/dtos/memory.dto.js';
import { QueueRunDto, RunningJobsResponseDto, SpokenWordsWorkDto } from 'src/dtos/running-job.dto.js';
import { MemoryExportStatus, Permission, QueueName, SystemMetadataKey } from 'src/enum.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MemoryRepository } from 'src/repositories/memory.repository.js';
import { SpeechRepository, SpokenWordsCounts } from 'src/repositories/speech.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { MediaOperationService } from 'src/services/media-operation.service.js';
import { QUEUE_FEATURES } from 'src/services/queue.service.js';
import { isGranted } from 'src/utils/access.js';
import { UNPAUSABLE_QUEUES, isAllWorkPaused } from 'src/utils/attention.js';
import { getConfig } from 'src/utils/config.js';
import { PausableWork, SPOKEN_WORDS_WORK, quietHoursHolds } from 'src/utils/overnight.js';
import { serverTimeZone } from 'src/utils/server-time-zone.js';

/** The panel shows what is happening now; a longer backlog is on the Activity page. */
export const RUNNING_OPERATIONS_LIMIT = 50;

/** Highlight exports still being written, or still being asked to stop. */
const RUNNING_MEMORY_EXPORT_STATUSES = [
  MemoryExportStatus.Pending,
  MemoryExportStatus.Running,
  MemoryExportStatus.Cancelling,
];

/** How many queues one summary reads at once; the pool has 10 connections shared with every request. */
const QUEUE_READ_BATCH = 4;

const unavailableQueue = (name: QueueName): QueueRunDto => ({
  name,
  isPaused: false,
  canPause: false,
  unavailable: true,
  state: 'unavailable',
  active: 0,
  waiting: 0,
  processed: 0,
  total: 0,
  startedAt: null,
  lastProgressAt: null,
  noDispatchBacklog: false,
});

type QueueRuns = { queues: QueueRunDto[]; allPaused: boolean; spokenWords?: SpokenWordsWorkDto };

/** The spoken words counts look through every account's videos, so a summary polled every few seconds reuses them. */
const SPOKEN_WORDS_COUNTS_MS = 15_000;
const SPOKEN_WORDS_IDLE_COUNTS_MS = 2 * 60_000;

/**
 * The one summary the notifications panel polls (FL-104, owner request September 23, 2026; FL-72).
 *
 * It exists so a panel open on every page makes one request every few seconds, not one per source:
 * the viewer's own media operations and highlight exports, and — for an administrator — every
 * server job queue that has work, with its run's progress.
 *
 * Privacy is decided here, not in the client. Operations and exports are read for the signed-in
 * account only, operations through the media operation service so a Locked asset id is withheld
 * from a session that has not unlocked it exactly as on Activity (FL-34). Queue counts are server-wide, so they are read only for an administrator whose
 * credentials may read queues; anybody else gets an empty list without the queues even being
 * looked at. None of it names an asset.
 */
@Injectable()
export class RunningJobService {
  private queueRunsInFlight?: Promise<QueueRuns>;
  private spokenWordsCounts?: { at: number; counts: SpokenWordsCounts | null; isWorking: boolean };
  private spokenWordsInFlight?: Promise<SpokenWordsCounts | null>;

  constructor(
    private logger: LoggingRepository,
    private jobRepository: JobRepository,
    private mediaOperationService: MediaOperationService,
    private memoryRepository: MemoryRepository,
    private configRepository: ConfigRepository,
    private systemMetadataRepository: SystemMetadataRepository,
    private speechRepository: SpeechRepository,
  ) {
    this.logger.setContext(RunningJobService.name);
  }

  async getRunning(auth: AuthDto): Promise<RunningJobsResponseDto> {
    const canManageQueues = this.canManageQueues(auth);
    const canReadJobRuns = auth.user.isAdmin && this.isGranted(auth, Permission.JobRead);
    const canReadMemoryExports = this.isGranted(auth, Permission.MemoryRead);

    const [operations, memoryExports, work, durable] = await Promise.all([
      this.mediaOperationService.listUnfinished(auth, RUNNING_OPERATIONS_LIMIT),
      canReadMemoryExports
        ? this.memoryRepository.searchExports(auth.user.id, { status: RUNNING_MEMORY_EXPORT_STATUSES })
        : Promise.resolve([]),
      canManageQueues ? this.getQueueRuns() : undefined,
      canReadJobRuns ? this.getDurableRuns() : Promise.resolve({ runs: [], unavailable: false }),
    ]);

    return {
      operations,
      memoryExports: memoryExports.map((run) => mapMemoryExport(run)),
      queues: work?.queues ?? [],
      ...(work && { allPaused: work.allPaused }),
      ...(work?.spokenWords && { spokenWords: work.spokenWords }),
      canManageQueues,
      canReadJobRuns,
      durableRuns: durable.runs,
      durableRunsUnavailable: durable.unavailable,
    };
  }

  /**
   * Every queue with work in it, in the order the queues are declared.
   *
   * A failed queue read becomes an explicit unavailable row. Other work remains visible.
   *
   * The queues are read {@link QUEUE_READ_BATCH} at a time and the paused flags once for all of them, as the
   * Jobs page does: reading every queue at once queued ~50 reads on the 10-connection pool per summary, and two
   * panels polling together went past its waiter cap, so unrelated requests failed with 500.
   */
  private getQueueRuns(): Promise<QueueRuns> {
    // The rows are server-wide and the same for every administrator: summaries polled at the same moment
    // (several tabs or administrators) share one read instead of each queuing their own.
    this.queueRunsInFlight ??= this.readQueueRuns().finally(() => {
      this.queueRunsInFlight = undefined;
    });
    return this.queueRunsInFlight;
  }

  private async readQueueRuns(): Promise<QueueRuns> {
    const [holds, featureOff] = await Promise.all([this.getQuietHoursHolds(), this.getFeatureOff()]);
    const names = Object.values(QueueName);
    let paused: Set<string> | undefined;
    try {
      paused = await this.jobRepository.getPausedQueues();
    } catch {
      this.logger.warn('Unable to read which queues are paused for the running-jobs summary');
    }
    let activeNames = names;
    if (paused) {
      try {
        const unfinished = await this.jobRepository.getQueuesWithUnfinishedWork(names);
        activeNames = names.filter((name) => unfinished.has(name));
      } catch {
        this.logger.warn('Unable to read which queues have unfinished work for the running-jobs summary');
      }
    }
    const runs: (QueueRunDto | null)[] = [];
    for (let offset = 0; offset < activeNames.length; offset += QUEUE_READ_BATCH) {
      const batch = activeNames.slice(offset, offset + QUEUE_READ_BATCH);
      runs.push(...(await Promise.all(batch.map((name) => this.getQueueRun(name, paused, holds, featureOff)))));
    }

    const spokenWords = await this.getSpokenWords(paused, holds);
    return {
      queues: runs.filter((run): run is QueueRunDto => run !== null),
      allPaused: !!paused && isAllWorkPaused(paused) && (spokenWords === null || paused.has(SPOKEN_WORDS_WORK)),
      ...(spokenWords && { spokenWords }),
    };
  }

  /** FL-2491: finding spoken words for everybody on this server, as counts. Null while nobody uses it, undefined when it could not be read. */
  private async getSpokenWords(
    paused: Set<string> | undefined,
    holds: Map<PausableWork, string | null>,
  ): Promise<SpokenWordsWorkDto | null | undefined> {
    if (!paused) {
      return;
    }
    try {
      const counts = await this.getSpokenWordsCounts();
      if (!counts) {
        return null;
      }
      const held = holds.has(SPOKEN_WORDS_WORK) && !!(await this.jobRepository.getQueueSchedule(SPOKEN_WORDS_WORK));
      return {
        ...counts,
        isPaused: paused.has(SPOKEN_WORDS_WORK),
        ...(held && { heldForNight: true, resumesAt: holds.get(SPOKEN_WORDS_WORK) ?? null }),
      };
    } catch {
      this.logger.warn('Unable to read spoken words for the running-jobs summary');
    }
  }

  /**
   * Counting looks at every account's videos, so it is done again only while a video is being listened to, once more
   * after that ends, and now and then for what else changes them.
   */
  private getSpokenWordsCounts(): Promise<SpokenWordsCounts | null> {
    const last = this.spokenWordsCounts;
    const age = last ? Date.now() - last.at : Infinity;
    if (last && age < SPOKEN_WORDS_COUNTS_MS) {
      return Promise.resolve(last.counts);
    }
    this.spokenWordsInFlight ??= (async () => {
      const isWorking = await this.speechRepository.isWorking();
      if (last && !isWorking && !last.isWorking && age < SPOKEN_WORDS_IDLE_COUNTS_MS) {
        return last.counts;
      }
      const counts = await this.speechRepository.serverCounts();
      this.spokenWordsCounts = { at: Date.now(), counts, isWorking };
      return counts;
    })().finally(() => {
      this.spokenWordsInFlight = undefined;
    });
    return this.spokenWordsInFlight;
  }

  private async getQueueRun(
    name: QueueName,
    paused: Set<string> | undefined,
    holds: Map<PausableWork, string | null>,
    featureOff: (name: string) => boolean,
  ): Promise<QueueRunDto | null> {
    if (!paused) {
      return unavailableQueue(name);
    }
    try {
      const run = await this.jobRepository.observeQueueRun(name);
      const isPaused = paused.has(name);
      // FL-1872: jobs left waiting for a feature that is switched off do nothing when they run, and a paused queue
      // never even drains them. They are not work in progress; a job already running still shows until it ends.
      if (run.active + run.waiting === 0 || (run.active === 0 && featureOff(name))) {
        return null;
      }

      // Quiet hours close a queue until the overnight window; it is not paused. Its schedule says whether it still is.
      const held = holds.has(name) && ((await this.jobRepository.getQueueSchedule(name))?.getTime() ?? 0) > Date.now();
      return {
        name,
        isPaused,
        ...(held && { heldForNight: true, resumesAt: holds.get(name) ?? null }),
        canPause: !UNPAUSABLE_QUEUES.has(name),
        active: run.active,
        waiting: run.waiting,
        processed: run.processed,
        total: run.processed + run.active + run.waiting,
        ...(run.items && {
          items: { ...run.items, startedAt: run.items.startedAt ? run.items.startedAt.toISOString() : null },
        }),
        startedAt: run.startedAt ? run.startedAt.toISOString() : null,
        unavailable: false,
        state:
          isPaused || held
            ? 'paused'
            : run.active > 0
              ? 'running'
              : run.blocked > 0 && run.blocked === run.waiting
                ? 'blocked'
                : run.delayed > 0 && run.delayed === run.waiting
                  ? 'delayed'
                  : run.workerAvailable
                    ? run.retrying > 0
                      ? 'retrying'
                      : 'waiting'
                    : 'unavailable',
        noDispatchBacklog: run.noDispatchBacklog,
        lastProgressAt: run.lastProgressAt?.toISOString() ?? null,
      };
    } catch {
      this.logger.warn(`Unable to read the ${name} queue for the running-jobs summary`);
      return unavailableQueue(name);
    }
  }

  /**
   * FL-711: the queues quiet hours saved for the overnight window. Activity says these as waiting
   * for tonight, not as paused until someone starts them again. A failed read only loses the wording.
   */
  private async getQuietHoursHolds(): Promise<Map<PausableWork, string | null>> {
    try {
      const overnight = await this.systemMetadataRepository.get(SystemMetadataKey.OvernightSequence);
      if (!overnight?.quiet?.holding?.length) {
        return new Map();
      }
      const config = await getConfig(
        { configRepo: this.configRepository, metadataRepo: this.systemMetadataRepository, logger: this.logger },
        { withCache: true },
      );
      return quietHoursHolds(overnight, config.nightlyTasks, serverTimeZone(config.server));
    } catch {
      this.logger.warn('Unable to read quiet hours for the running-jobs summary');
      return new Map();
    }
  }

  /**
   * FL-1872: says whether a queue's feature is switched off. A failed read hides nothing: every queue still shows.
   */
  private async getFeatureOff(): Promise<(name: string) => boolean> {
    try {
      const { machineLearning } = await getConfig(
        { configRepo: this.configRepository, metadataRepo: this.systemMetadataRepository, logger: this.logger },
        { withCache: true },
      );
      return (name) => QUEUE_FEATURES[name as QueueName]?.(machineLearning) === false;
    } catch {
      this.logger.warn('Unable to read which features are on for the running-jobs summary');
      return () => false;
    }
  }

  private async getDurableRuns(): Promise<{ runs: JobRunResponseDto[]; unavailable: boolean }> {
    try {
      const [rows, featureOff] = await Promise.all([this.jobRepository.listRuns(25, 0), this.getFeatureOff()]);
      return {
        runs: rows
          // FL-1872: a run with nothing left but jobs paused in the queues of switched-off features is not in progress
          .filter(
            (row) =>
              row.active + row.waiting + row.delayed + row.blocked + row.retrying > 0 ||
              row.pausedQueues.length === 0 ||
              row.pausedQueues.some((queue) => !featureOff(queue)),
          )
          .map((row) => mapJobRun(row)),
        unavailable: false,
      };
    } catch {
      this.logger.warn('Unable to read durable job run summaries');
      return { runs: [], unavailable: true };
    }
  }

  /** Server-wide queue counts: administrators whose credentials may read queues, and nobody else. */
  private canManageQueues(auth: AuthDto): boolean {
    return auth.user.isAdmin && this.isGranted(auth, Permission.QueueRead);
  }

  /** A session may do anything its account may; an API key only what it was granted. */
  private isGranted(auth: AuthDto, permission: Permission): boolean {
    return !auth.apiKey || isGranted({ requested: [permission], current: auth.apiKey.permissions });
  }
}
