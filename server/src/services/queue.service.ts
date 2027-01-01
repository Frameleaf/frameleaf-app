import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { SystemConfig } from 'src/dtos/config.dto.js';
import type { QueueResponseLegacyDto, QueuesResponseLegacyDto } from 'src/dtos/queue-legacy.dto.js';
import type {
  QueueCommandDto,
  QueueDeleteDto,
  QueueInternalJobResponseDto,
  QueueJobResponseDto,
  QueueJobSearchDto,
  QueueOverviewResponseDto,
  QueueOwnerStatisticsResponseDto,
  QueueProblemActionDto,
  QueueProblemActionResponseDto,
  QueueResponseDto,
  QueueRetryFailedResponseDto,
  QueueRunOneDto,
  QueueUpdateDto,
} from 'src/dtos/queue.dto.js';
import type { ArgOf } from 'src/repositories/event.repository.js';
import type { QueueJobRow } from 'src/repositories/job.repository.js';
import type { ConcurrentQueueName, JobItem } from 'src/types.js';
import { OnEvent } from 'src/decorators.js';
import { mapQueueLegacy, mapQueuesLegacy } from 'src/dtos/queue-legacy.dto.js';
import {
  AssetType,
  BootstrapEventPriority,
  CronJob,
  DatabaseLock,
  FrameleafWorker,
  JobName,
  JobNameSchema,
  MlDestinationKind,
  MlWorkload,
  QueueCleanType,
  QueueCommand,
  QueueJobStatus,
  QueueJobWorkerKind,
  QueueName,
  SystemMetadataKey,
} from 'src/enum.js';
import { publishJobResult } from 'src/queue/context.js';
import { BaseService } from 'src/services/base.service.js';
import { UNPAUSABLE_QUEUES } from 'src/utils/attention.js';
import { getHiddenContentQueryOptions, getOthersRulesQueryOptions } from 'src/utils/hidden-content.js';
import { getLockedVisibilityOptions } from 'src/utils/locked-visibility.js';
import {
  isDuplicateDetectionEnabled,
  isFacialRecognitionEnabled,
  isImageDescriptionEnabled,
  isNsfwDetectionEnabled,
  isOcrEnabled,
  isSmartSearchEnabled,
  isVideoUnderstandingEnabled,
} from 'src/utils/misc.js';
import { PausableWork, SPOKEN_WORDS_WORK, overnightCron } from 'src/utils/overnight.js';
import { ScheduleLock } from 'src/utils/schedule-lock.js';
import { unfinishedProcessing } from 'src/utils/unfinished-processing.js';

type MachineLearningConfig = SystemConfig['machineLearning'];

/** Fixed concurrency for facial recognition; person creation itself serializes per cluster group. */
const FACIAL_RECOGNITION_CONCURRENCY = 4;

/** Maximum concurrent queue count queries issued per poll batch. */
const QUEUE_POLL_BATCH_SIZE = 4;

const SINGLE_CONCURRENCY_QUEUES = new Set<QueueName>([
  QueueName.FacialRecognition,
  QueueName.StorageTemplateMigration,
  QueueName.DuplicateDetection,
  QueueName.BackupDatabase,
]);

/** Queues that support immediate single-asset execution and their corresponding job names. */
const SINGLE_ITEM_JOBS: Partial<Record<QueueName, JobName>> = {
  [QueueName.ThumbnailGeneration]: JobName.AssetGenerateThumbnails,
  [QueueName.MetadataExtraction]: JobName.AssetExtractMetadata,
  [QueueName.FaceDetection]: JobName.AssetDetectFaces,
  [QueueName.Ocr]: JobName.Ocr,
  [QueueName.VideoConversion]: JobName.AssetEncodeVideo,
  [QueueName.SmartSearch]: JobName.SmartSearch,
  [QueueName.DuplicateDetection]: JobName.AssetDetectDuplicates,
  [QueueName.ImageDescription]: JobName.ImageDescription,
  [QueueName.NsfwDetection]: JobName.NsfwDetection,
};

/** FL-71: maps ML-backed queues to the routed workload that executes their jobs. */
const QUEUE_TO_ML_WORKLOAD: Partial<Record<QueueName, MlWorkload>> = {
  [QueueName.FaceDetection]: MlWorkload.Face,
  [QueueName.SmartSearch]: MlWorkload.Clip,
  [QueueName.Ocr]: MlWorkload.Ocr,
  [QueueName.ImageEnrichment]: MlWorkload.Enrichment,
  [QueueName.ImageDescription]: MlWorkload.Enrichment,
  [QueueName.NsfwDetection]: MlWorkload.Enrichment,
  [QueueName.PetRecognition]: MlWorkload.PetRecognition,
};

/** FL-1486: feature predicates indicating whether a queue's underlying capability is enabled. */
export const QUEUE_FEATURES: Partial<Record<QueueName, (machineLearning: MachineLearningConfig) => boolean>> = {
  [QueueName.FaceDetection]: isFacialRecognitionEnabled,
  [QueueName.FacialRecognition]: isFacialRecognitionEnabled,
  [QueueName.SmartSearch]: isSmartSearchEnabled,
  [QueueName.PetRecognition]: isSmartSearchEnabled,
  [QueueName.DuplicateDetection]: isDuplicateDetectionEnabled,
  // FL-1044: video duplicate detection and video understanding share this queue.
  [QueueName.VideoDuplicateDetection]: (ml) => isDuplicateDetectionEnabled(ml) || isVideoUnderstandingEnabled(ml),
  [QueueName.Ocr]: isOcrEnabled,
  [QueueName.ImageDescription]: isImageDescriptionEnabled,
  [QueueName.NsfwDetection]: isNsfwDetectionEnabled,
  [QueueName.ImageEnrichment]: (ml) => isImageDescriptionEnabled(ml) || isNsfwDetectionEnabled(ml),
};

/** FL-1486: supported problem actions per failure cause. */
const ALLOWED_PROBLEM_CAUSES: Record<QueueProblemActionDto['action'], readonly QueueProblemActionDto['cause'][]> = {
  retry: ['drive', 'writeDenied', 'mlUnavailable', 'tooLong', 'interrupted', 'connection', 'other'],
  stop: ['unsupported'],
};

const CLAIMED_JOB_STATUSES = new Set<QueueJobStatus>([
  QueueJobStatus.Active,
  QueueJobStatus.Complete,
  QueueJobStatus.Failed,
]);

const UUID_REGEX = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const SUBJECT_ID_KEYS = ['id', 'assetId', 'personId', 'libraryId', 'ownerId', 'userId'] as const;

const mapDestinationWorkerKind = (kind: MlDestinationKind): QueueJobWorkerKind => {
  if (kind === MlDestinationKind.Local) {
    return QueueJobWorkerKind.Local;
  }
  if (kind === MlDestinationKind.Lan) {
    return QueueJobWorkerKind.Lan;
  }
  return QueueJobWorkerKind.FrameleafCloud;
};

const extractSubjectIds = (payload: Record<string, unknown> | undefined): string[] => {
  if (!payload) {
    return [];
  }

  const ids: string[] = [];
  for (const field of SUBJECT_ID_KEYS) {
    const candidate = payload[field];
    if (typeof candidate === 'string' && UUID_REGEX.test(candidate)) {
      ids.push(candidate.toLowerCase());
    }
  }
  return ids;
};

const PARAMETERLESS_START_JOBS: Partial<
  Record<QueueName, JobName.StorageTemplateMigration | JobName.FileMigrationQueueAll>
> = {
  [QueueName.StorageTemplateMigration]: JobName.StorageTemplateMigration,
  [QueueName.Migration]: JobName.FileMigrationQueueAll,
};

const PROCESSING_START_JOBS: Partial<
  Record<
    QueueName,
    | JobName.AssetEncodeVideoQueueAll
    | JobName.SmartSearchQueueAll
    | JobName.AssetExtractMetadataQueueAll
    | JobName.AssetGenerateThumbnailsQueueAll
    | JobName.AssetDetectFacesQueueAll
    | JobName.OcrQueueAll
  >
> = {
  [QueueName.VideoConversion]: JobName.AssetEncodeVideoQueueAll,
  [QueueName.SmartSearch]: JobName.SmartSearchQueueAll,
  [QueueName.MetadataExtraction]: JobName.AssetExtractMetadataQueueAll,
  [QueueName.ThumbnailGeneration]: JobName.AssetGenerateThumbnailsQueueAll,
  [QueueName.FaceDetection]: JobName.AssetDetectFacesQueueAll,
  [QueueName.Ocr]: JobName.OcrQueueAll,
};

const FORCE_ONLY_START_JOBS: Partial<
  Record<
    QueueName,
    | JobName.AssetDetectDuplicatesQueueAll
    | JobName.AssetVideoFingerprintQueueAll
    | JobName.SidecarQueueAll
    | JobName.FacialRecognitionQueueAll
    | JobName.LibraryScanQueueAll
    | JobName.DatabaseBackup
    | JobName.MediaHealthScanMissing
  >
> = {
  [QueueName.DuplicateDetection]: JobName.AssetDetectDuplicatesQueueAll,
  [QueueName.VideoDuplicateDetection]: JobName.AssetVideoFingerprintQueueAll,
  [QueueName.Sidecar]: JobName.SidecarQueueAll,
  [QueueName.FacialRecognition]: JobName.FacialRecognitionQueueAll,
  [QueueName.Library]: JobName.LibraryScanQueueAll,
  [QueueName.BackupDatabase]: JobName.DatabaseBackup,
  [QueueName.MediaHealth]: JobName.MediaHealthScanMissing,
};

const isConcurrentQueueName = (name: QueueName): name is ConcurrentQueueName => !SINGLE_CONCURRENCY_QUEUES.has(name);

const resolveQueueConcurrency = (name: QueueName, config: SystemConfig): number => {
  if (isConcurrentQueueName(name)) {
    return config.job[name].concurrency;
  }
  return name === QueueName.FacialRecognition ? FACIAL_RECOGNITION_CONCURRENCY : 1;
};

@Injectable()
export class QueueService extends BaseService {
  private registeredServices: (new (...args: any[]) => unknown)[] = [];
  private nightlySchedule?: ScheduleLock<SystemConfig>;

  @OnEvent({ name: 'ConfigInit' })
  async onConfigInit({ newConfig }: ArgOf<'ConfigInit'>): Promise<void> {
    this.jobRepository.setExecutionCapacity(newConfig.job.capacity);
    if (this.worker === FrameleafWorker.Microservices) {
      this.applyWorkerConcurrency(newConfig);
      return;
    }

    const lock = new ScheduleLock<SystemConfig>({
      database: this.databaseRepository,
      logger: this.logger,
      lock: DatabaseLock.NightlyJobs,
      setUp: (currentConfig) => {
        const expression = overnightCron(currentConfig.nightlyTasks);
        this.logger.debug(`Scheduling nightly jobs for ${expression}`);
        this.cronRepository.create({
          name: CronJob.NightlyJobs,
          expression,
          start: true,
          // FL-363: each tick triggers the overnight sequence runner.
          onTick: () => lock.tick(() => this.jobRepository.queue({ name: JobName.OvernightSequence })),
        });
      },
    });
    this.nightlySchedule = lock;
    await lock.start(newConfig);
  }

  @OnEvent({ name: 'ConfigUpdate', server: true })
  onConfigUpdate({ newConfig }: ArgOf<'ConfigUpdate'>): void {
    // FL-1265: execution capacity applies live unless overridden by FRAMELEAF_JOB_CAPACITY.
    this.jobRepository.setExecutionCapacity(newConfig.job.capacity);
    if (this.worker === FrameleafWorker.Microservices) {
      this.applyWorkerConcurrency(newConfig);
      return;
    }

    if (this.nightlySchedule?.update(newConfig)) {
      const expression = overnightCron(newConfig.nightlyTasks);
      this.logger.debug(`Scheduling nightly jobs for ${expression}`);
      this.cronRepository.update({ name: CronJob.NightlyJobs, expression, start: true });
    }
  }

  @OnEvent({ name: 'AppBootstrap', priority: BootstrapEventPriority.JobService })
  onBootstrap(): void {
    this.jobRepository.setup(this.registeredServices);
    if (this.worker === FrameleafWorker.Api) {
      this.jobRepository.watchWorkers();
    }
  }

  /** Jobs read settings that ConfigInit hands to the services, so none may start before it has run. */
  @OnEvent({
    name: 'AppBootstrap',
    priority: BootstrapEventPriority.SystemConfig + 1,
    workers: [FrameleafWorker.Microservices],
  })
  onSettingsReady(): void {
    this.jobRepository.startWorkers();
  }

  /** FL-291: ensures workers and schedules stop cleanly on any shutdown path. */
  @OnEvent({ name: 'AppShutdown' })
  async onShutdown(): Promise<void> {
    await this.nightlySchedule?.stop();
    this.jobRepository.teardown();
    await this.jobRepository.stopWorkers(this.configRepository.getEnv().shutdown.graceMs);
  }

  setServices(services: (new (...args: any[]) => unknown)[]): void {
    this.registeredServices = services;
  }

  async runCommandLegacy(queueName: QueueName, dto: QueueCommandDto): Promise<QueueResponseLegacyDto> {
    this.logger.debug(`Handling command: queue=${queueName},command=${dto.command},force=${dto.force}`);

    let runId: string | undefined;
    switch (dto.command) {
      case QueueCommand.Start: {
        runId = await this.jobRepository.createRun(queueName, { force: dto.force ?? false }, () =>
          this.dispatchQueueStart(queueName, dto),
        );
        break;
      }

      case QueueCommand.Pause: {
        await this.pauseManually(queueName);
        break;
      }

      case QueueCommand.Resume: {
        await this.resumeAndClearQuietHold(queueName);
        break;
      }

      case QueueCommand.Empty: {
        await this.jobRepository.empty(queueName);
        break;
      }

      case QueueCommand.ClearFailed: {
        const clearedCount = await this.jobRepository.clear(queueName, QueueCleanType.Failed);
        this.logger.debug(`Cleared failed jobs: ${clearedCount}`);
        break;
      }
    }

    const snapshot = await this.loadQueueSummary(queueName);
    return { ...mapQueueLegacy(snapshot), ...(runId && { runId }) };
  }

  async getAll(_auth: AuthDto): Promise<QueueResponseDto[]> {
    const queueNames = Object.values(QueueName);
    const pausedSet = await this.jobRepository.getPausedQueues();
    const unfinishedSet = await this.jobRepository.getQueuesWithUnfinishedWork(queueNames);
    const summaries: QueueResponseDto[] = [];

    for (let index = 0; index < queueNames.length; index += QUEUE_POLL_BATCH_SIZE) {
      // Settle every chunk completely before rethrowing so sibling queries do not leak pool connections.
      const batch = queueNames.slice(index, index + QUEUE_POLL_BATCH_SIZE);
      const settled = await Promise.allSettled(
        batch.map(async (queueName) => ({
          name: queueName,
          isPaused: pausedSet.has(queueName),
          statistics: await this.jobRepository.getJobCountsForDisplay(queueName),
          hasUnfinishedWork: unfinishedSet.has(queueName),
        })),
      );

      for (const entry of settled) {
        if (entry.status === 'rejected') {
          throw entry.reason;
        }
        summaries.push(entry.value);
      }
    }

    return summaries;
  }

  async getAllLegacy(auth: AuthDto): Promise<QueuesResponseLegacyDto> {
    const allQueues = await this.getAll(auth);
    const legacy = mapQueuesLegacy(allQueues);
    const lastReconcile = await this.systemMetadataRepository.get(SystemMetadataKey.ProcessingReconcileLastRun);
    if (lastReconcile) {
      legacy[QueueName.BackgroundTask].processingReconcileLastRun = lastReconcile;
    }
    return legacy;
  }

  get(_auth: AuthDto, queueName: QueueName): Promise<QueueResponseDto> {
    return this.loadQueueSummary(queueName);
  }

  async update(_auth: AuthDto, queueName: QueueName, dto: QueueUpdateDto): Promise<QueueResponseDto> {
    if (dto.isPaused === true) {
      if (queueName === QueueName.BackgroundTask) {
        throw new BadRequestException('The BackgroundTask queue cannot be paused');
      }
      await this.pauseManually(queueName);
    } else if (dto.isPaused === false) {
      await this.resumeAndClearQuietHold(queueName);
    }

    return this.loadQueueSummary(queueName);
  }

  /**
   * FL-1486 / FL-1785: aggregates cross-queue problems and per-queue hold reasons + progress.
   * Priority order per queue: featureOff -> paused -> quietHours -> waitingFor -> null.
   */
  async getOverview(auth: AuthDto): Promise<QueueOverviewResponseDto> {
    const privacyOptions = {
      ...getHiddenContentQueryOptions(auth),
      ...getLockedVisibilityOptions(auth),
      ...getOthersRulesQueryOptions(auth),
    };
    const [problems, holds, progressRows, pausedTimestamps, { machineLearning }] = await Promise.all([
      this.jobRepository.listQueueProblems(privacyOptions),
      this.jobRepository.getQueueHolds(),
      this.jobRepository.getQueueProgress(),
      this.systemMetadataRepository.get(SystemMetadataKey.QueuePausedAt),
      this.getConfig({ withCache: true }),
    ]);

    const validQueueNames = new Set<string>(Object.values(QueueName));
    const holdByQueue = new Map(holds.map((hold) => [hold.name, hold]));
    const progressByQueue = new Map(
      progressRows.map(({ name, done, perHour }) => [name, { done, ...(perHour > 0 && { perHour }) }] as const),
    );

    const resolveTaskStatus = (queueName: QueueName) => {
      const hold = holdByQueue.get(queueName);
      if (QUEUE_FEATURES[queueName]?.(machineLearning) === false) {
        return { name: queueName, reason: 'featureOff' as const };
      }
      if (hold?.paused) {
        const since = pausedTimestamps?.[queueName];
        return { name: queueName, reason: 'paused' as const, ...(since && { pausedAt: since }) };
      }
      if (hold?.closedUntil) {
        return {
          name: queueName,
          reason: 'quietHours' as const,
          closedUntil: new Date(hold.closedUntil).toISOString(),
        };
      }
      if (hold?.waitingFor && validQueueNames.has(hold.waitingFor)) {
        return { name: queueName, reason: 'waitingFor' as const, waitingFor: hold.waitingFor as QueueName };
      }
      return { name: queueName, reason: null };
    };

    return {
      problems: problems.map((problem) => ({
        ...problem,
        queues: problem.queues.filter((entry): entry is QueueName => validQueueNames.has(entry)),
      })),
      tasks: Object.values(QueueName).map((queueName) => ({
        ...resolveTaskStatus(queueName),
        ...progressByQueue.get(queueName),
      })),
    };
  }

  /** FL-1486: retries or stops all failed jobs matching a given problem cause. */
  async actOnProblem(_auth: AuthDto, { cause, action }: QueueProblemActionDto): Promise<QueueProblemActionResponseDto> {
    if (!ALLOWED_PROBLEM_CAUSES[action].includes(cause)) {
      throw new BadRequestException(`This problem can't be handled with ${action}`);
    }
    const count = await this.jobRepository.actOnQueueProblem(cause, action);
    return { count };
  }

  /**
   * FL-71: lists jobs in a queue enriched with subject account ownership and active/routed worker info.
   */
  async searchJobs(_auth: AuthDto, queueName: QueueName, dto: QueueJobSearchDto): Promise<QueueJobResponseDto[]> {
    const rawJobs = await this.jobRepository.searchJobs(queueName, dto, undefined, true);
    const jobs = rawJobs.filter(
      (row): row is QueueJobRow & Pick<QueueJobResponseDto, 'name'> => JobNameSchema.safeParse(row.name).success,
    );
    if (jobs.length === 0) {
      return [];
    }

    const jobSubjects = jobs.map((row) => extractSubjectIds(row.data));
    const uniqueSubjectIds = [...new Set(jobSubjects.flat())];
    const ownerRows = await this.userRepository.getJobSubjectOwners(uniqueSubjectIds);
    const ownerBySubject = new Map(ownerRows.map((entry) => [entry.subjectId, entry]));

    const activeIds = jobs.flatMap(({ id, status }) => (id && status === QueueJobStatus.Active ? [id] : []));
    const [{ defaultWorker, executedWorkers }, desktopNames] = await Promise.all([
      this.resolveQueueWorkers(queueName, jobs, jobSubjects),
      // FL-2537: a desktop stands in for the routed destination, so the route alone would name the wrong computer
      QUEUE_TO_ML_WORKLOAD[queueName] && activeIds.length > 0
        ? this.mlDestinationRepository.getDesktopJobNames(activeIds)
        : undefined,
    ]);

    return jobs.map(({ status, ...publicJob }, idx) => {
      const subjectList = jobSubjects[idx];
      const matchedOwner = subjectList.map((subjectId) => ownerBySubject.get(subjectId)).find(Boolean);
      const primarySubject = subjectList[0];
      const worker =
        (CLAIMED_JOB_STATUSES.has(status) &&
          primarySubject &&
          executedWorkers.get(`${publicJob.name}:${primarySubject}`)) ||
        defaultWorker;
      const desktopName = publicJob.id && desktopNames?.get(publicJob.id);

      return {
        ...publicJob,
        ...(matchedOwner && { account: { id: matchedOwner.ownerId, name: matchedOwner.ownerName } }),
        worker: desktopName ? { ...worker, desktopName } : worker,
      };
    });
  }

  /**
   * The jobs `searchJobs` leaves out but the counts include, so an administrator can see what a queue is doing.
   * Their payloads and accounts stay private (FL-283).
   */
  async searchInternalJobs(
    _auth: AuthDto,
    queueName: QueueName,
    dto: QueueJobSearchDto,
  ): Promise<QueueInternalJobResponseDto[]> {
    const jobs = await this.jobRepository.searchJobs(queueName, dto, undefined, false);
    if (jobs.length === 0) {
      return [];
    }
    const { defaultWorker } = await this.resolveQueueWorkers(queueName, [], []);
    return jobs.map(({ status: _status, data: _data, ...job }) => ({ ...job, worker: defaultWorker }));
  }

  /** FL-71: exact per-state job counts for a single account in a queue. */
  async getOwnerStatistics(
    _auth: AuthDto,
    queueName: QueueName,
    ownerId: string,
  ): Promise<QueueOwnerStatisticsResponseDto> {
    const counts = await this.jobRepository.getJobCounts(queueName, ownerId);
    return { ...counts, truncated: false };
  }

  /** FL-71: re-enqueues all failed jobs in the specified queue. */
  async retryFailedJobs(_auth: AuthDto, queueName: QueueName): Promise<QueueRetryFailedResponseDto> {
    const count = await this.jobRepository.retryFailed(queueName);
    return { count };
  }

  async retryJob(_auth: AuthDto, queueName: QueueName, jobId: string): Promise<void> {
    const retried = await this.jobRepository.retryFailed(queueName, jobId);
    if (retried === 0) {
      throw new BadRequestException('This job has not failed, or it cannot be run again');
    }
  }

  async startJob(_auth: AuthDto, queueName: QueueName, jobId: string): Promise<void> {
    const started = await this.jobRepository.startNow(queueName, jobId);
    if (!started) {
      throw new BadRequestException('This job is not waiting to run');
    }
  }

  /** Starts a single-item task immediately, even while its queue is paused or busy. */
  async runOne(_auth: AuthDto, queueName: QueueName, { assetId }: QueueRunOneDto): Promise<void> {
    const targetJob = SINGLE_ITEM_JOBS[queueName];
    if (!targetJob) {
      throw new BadRequestException('This task does not run on one item');
    }

    const asset = await this.assetRepository.getById(assetId);
    if (!asset) {
      throw new NotFoundException('Asset not found');
    }
    if (queueName === QueueName.VideoConversion && asset.type !== AssetType.Video) {
      throw new BadRequestException('Playback videos are made for videos only');
    }
    if (queueName === QueueName.NsfwDetection && asset.type !== AssetType.Image) {
      throw new BadRequestException('Locked content is reread for photos only');
    }

    // FL-1249: reuse an already open job for this asset instead of duplicating execution.
    let existing = await this.jobRepository.findOpenJob(queueName, targetJob, assetId);
    if (!existing) {
      await this.jobRepository.queue({ name: targetJob, data: { id: assetId } } as JobItem);
      existing = await this.jobRepository.findOpenJob(queueName, targetJob, assetId);
    }
    if (!existing || (!existing.active && !(await this.jobRepository.startNow(queueName, existing.id)))) {
      throw new BadRequestException('This item’s job could not be started now');
    }
  }

  async emptyQueue(_auth: AuthDto, queueName: QueueName, dto: QueueDeleteDto): Promise<void> {
    await this.jobRepository.empty(queueName);
    if (dto.failed) {
      await this.jobRepository.clear(queueName, QueueCleanType.Failed);
    }
  }

  /**
   * FL-363: runs the overnight cleanup/maintenance step and unconditional nightly checks.
   * When `cleanup` is false, only nightly recurring tasks run.
   */
  async handleNightlyJobs({ cleanup = true }: { cleanup?: boolean } = {}): Promise<void> {
    const config = await this.getConfig({ withCache: false });
    const scheduledJobs: JobItem[] = [];
    const runCleanup = cleanup && config.nightlyTasks.databaseCleanup;

    if (runCleanup) {
      if (config.nightlyTasks.emptyTrash) {
        scheduledJobs.push({ name: JobName.AssetDeleteCheck }, { name: JobName.UserDeleteCheck });
      }
      scheduledJobs.push(
        { name: JobName.PersonCleanup },
        { name: JobName.MemoryCleanup },
        { name: JobName.SessionCleanup },
        { name: JobName.HlsSessionCleanup },
        { name: JobName.AuditTableCleanup },
        // FL-1603: trim expired notifications nightly.
        { name: JobName.NotificationsCleanup },
        // FL-2057: ensure deleted libraries are swept even when folder scanning is disabled.
        { name: JobName.LibraryDeleteCheck, data: {} },
      );

      if (config.nightlyTasks.generateMemories) {
        scheduledJobs.push({ name: JobName.MemoryGenerate });
      }
      if (config.nightlyTasks.syncQuotaUsage) {
        scheduledJobs.push({ name: JobName.UserSyncUsage });
      }
      if (config.nightlyTasks.missingThumbnails && !config.nightlyTasks.reprocessUnfinished) {
        scheduledJobs.push({ name: JobName.AssetGenerateThumbnailsQueueAll, data: { force: false } });
      }
      if (config.nightlyTasks.clusterNewFaces) {
        scheduledJobs.push({ name: JobName.FacialRecognitionQueueAll, data: { force: false, nightly: true } });
        // FL-863: backfill eye scores for faces still missing them.
        if (config.machineLearning.eyeScores.enabled) {
          scheduledJobs.push({ name: JobName.FaceEyeScoreQueueAll, data: {} });
        }
      }
      // FL-953: auto-stack recent bursts and refresh stack covers.
      scheduledJobs.push({ name: JobName.AutoStackQueueAll });
    }

    // FL-1044: queue unread videos when video understanding is enabled.
    if (isVideoUnderstandingEnabled(config.machineLearning)) {
      scheduledJobs.push({ name: JobName.VideoUnderstandingQueueAll, data: {} });
    }
    // FL-79 / FL-71: local-only metrics collection when enabled.
    if (config.analytics.enabled) {
      scheduledJobs.push({ name: JobName.AnalyticsCollect });
    }

    scheduledJobs.push(
      { name: JobName.PushBackupStaleCheck },
      { name: JobName.UserAccessEnd },
      { name: JobName.LegacyClaimRelease },
      { name: JobName.PrintOrderSync },
    );

    await this.jobRepository.queueAll(scheduledJobs);
    // FL-32: emit non-queue cleanups after enqueueing so slow handlers never block nightly sweeps.
    if (runCleanup) {
      await this.eventRepository.emit('NightlyDatabaseCleanup');
    }
    if (config.nightlyTasks.reprocessUnfinished) {
      await this.reconcileUnfinished(config);
    }
  }

  private applyWorkerConcurrency(config: SystemConfig): void {
    this.logger.debug('Updating queue concurrency settings');
    for (const queueName of Object.values(QueueName)) {
      const concurrency = resolveQueueConcurrency(queueName, config);
      this.logger.debug(`Setting ${queueName} concurrency to ${concurrency}`);
      this.jobRepository.setConcurrency(queueName, concurrency);
    }
  }

  /**
   * FL-711 / FL-1265: clears a manual pause and any quiet-hours hold under the overnight lock,
   * then emits QueueResumed so held import work can release.
   */
  private async resumeAndClearQuietHold(queueName: PausableWork): Promise<void> {
    await this.databaseRepository.withLock(DatabaseLock.OvernightSequenceRun, async () => {
      await this.jobRepository.setQueueSchedule(queueName, null);

      const overnight = await this.systemMetadataRepository.get(SystemMetadataKey.OvernightSequence);
      const heldQueues = overnight?.quiet?.holding;
      if (overnight && heldQueues?.includes(queueName)) {
        const updatedQuiet = { ...overnight.quiet, holding: heldQueues.filter((item) => item !== queueName) };
        await this.systemMetadataRepository.set(SystemMetadataKey.OvernightSequence, {
          ...overnight,
          quiet: updatedQuiet,
        });
      }

      await this.recordPauseTimestamp(queueName, false);
      // last: when a step before fails it is still paused, so "Resume all" (updateAll) takes it up again
      await this.jobRepository.resume(queueName);
    });

    if (queueName !== SPOKEN_WORDS_WORK) {
      await this.eventRepository.emit('QueueResumed', { queue: queueName });
    }
  }

  /**
   * FL-2491: pauses everything that can pause, or resumes everything that is paused, finding spoken words included, so
   * that whatever one page paused another page's "Resume all" starts again.
   */
  async updateAll(isPaused: boolean): Promise<void> {
    const paused = await this.jobRepository.getPausedQueues();
    const works: PausableWork[] = [
      ...Object.values(QueueName).filter((name) => !UNPAUSABLE_QUEUES.has(name)),
      SPOKEN_WORDS_WORK,
    ];
    for (const name of works) {
      if (paused.has(name) !== isPaused) {
        await (isPaused ? this.pauseManually(name) : this.resumeAndClearQuietHold(name));
      }
    }
  }

  /** FL-2491: pauses or resumes finding spoken words for the whole server. A video being listened to is finished. */
  async updateSpokenWords(isPaused: boolean): Promise<void> {
    await (isPaused ? this.pauseManually(SPOKEN_WORDS_WORK) : this.resumeAndClearQuietHold(SPOKEN_WORDS_WORK));
  }

  private async pauseManually(queueName: PausableWork): Promise<void> {
    await this.jobRepository.pause(queueName);
    await this.recordPauseTimestamp(queueName, true);
  }

  private async recordPauseTimestamp(queueName: PausableWork, paused: boolean): Promise<void> {
    const existing = (await this.systemMetadataRepository.get(SystemMetadataKey.QueuePausedAt)) ?? {};
    const { [queueName]: currentTimestamp, ...remaining } = existing;
    const unchanged = paused ? currentTimestamp !== undefined : currentTimestamp === undefined;
    if (unchanged) {
      return;
    }

    const updated = paused ? { ...remaining, [queueName]: new Date().toISOString() } : remaining;
    await this.systemMetadataRepository.set(SystemMetadataKey.QueuePausedAt, updated);
  }

  private async resolveQueueWorkers(
    queueName: QueueName,
    jobs: Array<QueueJobRow & Pick<QueueJobResponseDto, 'name'>>,
    jobSubjects: string[][],
  ): Promise<{
    defaultWorker: QueueJobResponseDto['worker'];
    executedWorkers: Map<string, QueueJobResponseDto['worker']>;
  }> {
    let defaultWorker: QueueJobResponseDto['worker'] = { kind: QueueJobWorkerKind.Server, name: null };
    const executedWorkers = new Map<string, QueueJobResponseDto['worker']>();
    const workload = QUEUE_TO_ML_WORKLOAD[queueName];
    if (!workload) {
      return { defaultWorker, executedWorkers };
    }

    const route = await this.mlDestinationRepository.getRoute(workload);
    const destination = route ? await this.mlDestinationRepository.getById(route.destinationId) : undefined;
    if (destination) {
      defaultWorker = { kind: mapDestinationWorkerKind(destination.kind), name: destination.name };
    }

    const claimedJobs = jobs.filter(
      (job, index) => CLAIMED_JOB_STATUSES.has(job.status) && jobSubjects[index].length > 0,
    );
    if (claimedJobs.length > 0) {
      const subjectIds = [...new Set(claimedJobs.map((job) => extractSubjectIds(job.data)[0]))];
      const jobNames = [...new Set(claimedJobs.map((job) => job.name))];
      const accountedRows = await this.mlDestinationRepository.getLatestJobDestinations(subjectIds, jobNames);
      for (const entry of accountedRows) {
        executedWorkers.set(`${entry.jobName}:${entry.jobId.toLowerCase()}`, {
          kind: mapDestinationWorkerKind(entry.destinationKind),
          name: entry.destinationName,
        });
      }
    }

    return { defaultWorker, executedWorkers };
  }

  private async loadQueueSummary(queueName: QueueName): Promise<QueueResponseDto> {
    const statistics = await this.jobRepository.getJobCounts(queueName);
    const isPaused = await this.jobRepository.isPaused(queueName);
    const hasUnfinishedWork = await this.jobRepository.hasUnfinishedWork(queueName);
    return { name: queueName, isPaused, statistics, hasUnfinishedWork };
  }

  private async dispatchQueueStart(queueName: QueueName, { force, includeSetAside }: QueueCommandDto): Promise<void> {
    if (await this.jobRepository.isActive(queueName)) {
      throw new BadRequestException('Job is already running');
    }

    await this.eventRepository.emit('QueueStart', { name: queueName });

    const noArgJob = PARAMETERLESS_START_JOBS[queueName];
    if (noArgJob) {
      return this.jobRepository.queue({ name: noArgJob });
    }

    const processingJob = PROCESSING_START_JOBS[queueName];
    if (processingJob) {
      const processingData = { force, ...(force && includeSetAside && { includeSetAside: true }) };
      return this.jobRepository.queue({ name: processingJob, data: processingData });
    }

    const forceJob = FORCE_ONLY_START_JOBS[queueName];
    if (forceJob) {
      return this.jobRepository.queue({ name: forceJob, data: { force } });
    }

    return this.dispatchMlGatedQueueStart(queueName, force);
  }

  private async dispatchMlGatedQueueStart(queueName: QueueName, force?: boolean): Promise<void> {
    if (queueName === QueueName.NsfwDetection) {
      const { machineLearning } = await this.getConfig({ withCache: false });
      if (!isNsfwDetectionEnabled(machineLearning)) {
        throw new BadRequestException('NSFW detection is not enabled');
      }
      return this.jobRepository.queue({ name: JobName.NsfwDetectionQueueAll, data: { force } });
    }

    if (queueName === QueueName.PetRecognition) {
      const { machineLearning } = await this.getConfig({ withCache: false });
      if (!isSmartSearchEnabled(machineLearning)) {
        throw new BadRequestException('Pet recognition needs smart search, which is not enabled');
      }
      return this.jobRepository.queue({ name: JobName.PetRecognitionQueueAll, data: { force } });
    }

    if (queueName === QueueName.ImageDescription) {
      const { machineLearning } = await this.getConfig({ withCache: false });
      if (!isImageDescriptionEnabled(machineLearning)) {
        throw new BadRequestException('Image descriptions and tags are not enabled');
      }
      return this.jobRepository.queue({ name: JobName.ImageDescriptionQueueAll, data: { force } });
    }

    if (queueName === QueueName.ImageEnrichment) {
      const { machineLearning } = await this.getConfig({ withCache: false });
      const enrichmentJobs: JobItem[] = [];
      if (isNsfwDetectionEnabled(machineLearning)) {
        enrichmentJobs.push({ name: JobName.NsfwDetectionQueueAll, data: { force } });
      }
      if (isImageDescriptionEnabled(machineLearning)) {
        enrichmentJobs.push({ name: JobName.ImageDescriptionQueueAll, data: { force } });
      }
      if (enrichmentJobs.length === 0) {
        throw new BadRequestException('Image enrichment is not enabled');
      }
      return this.jobRepository.queueAll(enrichmentJobs);
    }

    throw new BadRequestException(`Invalid job name: ${queueName}`);
  }

  /** Reconciles unfinished asset processing stages through standard queue selection. */
  private async reconcileUnfinished(config: SystemConfig): Promise<void> {
    const { selections, options } = unfinishedProcessing(config);
    const counts = { metadata: 0, thumbnails: 0, video: 0, search: 0, faces: 0, text: 0 };

    for (const stage of Object.keys(selections) as Array<keyof typeof selections>) {
      const [jobName, enabled] = selections[stage];
      if (!enabled) {
        continue;
      }

      const queue = this.jobRepository.getQueueName(jobName);
      const queryBuilder = (after: string | null) =>
        this.assetJobRepository.selectionForUnfinished(jobName, { ...options, queue, after });
      const payload = stage === 'metadata' || stage === 'thumbnails' ? { reconcileUnfinished: true } : {};
      const { inserted } = await this.jobRepository.queueSelection(jobName, queryBuilder, payload, 1000);
      counts[stage] = inserted;
    }

    await publishJobResult(() =>
      this.systemMetadataRepository.set(SystemMetadataKey.ProcessingReconcileLastRun, {
        ...counts,
        completedAt: new Date().toISOString(),
      }),
    );
  }
}
