import { WorkflowTrigger } from '@frameleaf/plugin-sdk';
import { BadRequestException, ForbiddenException, HttpException, Inject, UnauthorizedException } from '@nestjs/common';
import AsyncLock from 'async-lock';
import { createHash } from 'node:crypto';
import { join as joinPath } from 'node:path';
import type { CurrentPlugin } from '@extism/extism';
import type { WorkflowChanges, WorkflowEventData, WorkflowEventPayload, WorkflowResponse } from '@frameleaf/plugin-sdk';
import type { AlbumsAddAssetsDto, CreateAlbumDto, GetAlbumsDto } from 'src/dtos/album.dto.js';
import type { AssetDevelopRecipe } from 'src/dtos/asset-develop.dto.js';
import type { BulkIdsDto } from 'src/dtos/asset-ids.response.dto.js';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { SystemConfig } from 'src/dtos/config.dto.js';
import type { TagBulkAssetsDto } from 'src/dtos/tag.dto.js';
import type { ArgOf } from 'src/repositories/event.repository.js';
import type { WorkflowRepository, WorkflowRunLog, WorkflowRunWait } from 'src/repositories/workflow.repository.js';
import type { JobItem, JobOf } from 'src/types.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import { PluginManifestDto } from 'src/dtos/plugin-manifest.dto.js';
import {
  BootstrapEventPriority,
  DatabaseLock,
  FrameleafEnvironment,
  FrameleafWorker,
  JobName,
  JobStatus,
  QueueName,
  WorkflowResult,
  WorkflowRunErrorCode,
  WorkflowType,
} from 'src/enum.js';
import { PhotoToolsRepository } from 'src/repositories/photo-tools.repository.js';
import { AlbumService } from 'src/services/album.service.js';
import { AssetDevelopService } from 'src/services/asset-develop.service.js';
import { AssetService } from 'src/services/asset.service.js';
import { BaseService } from 'src/services/base.service.js';
import { CloudBackupService } from 'src/services/cloud-backup.service.js';
import { ItemShareService } from 'src/services/item-share.service.js';
import { LockedEncryptionService } from 'src/services/locked-encryption.service.js';
import { NotificationService } from 'src/services/notification.service.js';
import { normalizePresetSettings } from 'src/services/photo-tools.service.js';
import { StackService } from 'src/services/stack.service.js';
import { TagService } from 'src/services/tag.service.js';
import { WorkflowService } from 'src/services/workflow.service.js';
import { preserveDevelopEnvelope } from 'src/utils/develop-envelope.js';
import {
  isFacialRecognitionEnabled,
  isImageDescriptionEnabled,
  isNsfwDetectionEnabled,
  isOcrEnabled,
  isSensitiveAnalysisEnabled,
  isSmartSearchEnabled,
} from 'src/utils/misc.js';
import { fetchAutomationHop, readAutomationAnswer, sendWebhook } from 'src/utils/public-fetch.js';
import { inheritWorkflowCausation, workflowCausation, workflowOwnership } from 'src/utils/workflow-context.js';
import {
  WORKFLOW_MAX_CHAIN,
  type WorkflowPendingItem,
  type WorkflowPlanItem,
  type WorkflowTakenPaths,
  builtInValues,
  choosePath,
  definitionFromSteps,
  fillValues,
  isAnswerSplit,
  isPathBlock,
  pauseKind,
  planWorkflowItems,
  redactRunError,
  resumeWorkflowItems,
  takenPath,
  valueNamesUsed,
  waitResumeAt,
  workflowActions,
  workflowBlocks,
  workflowIssues,
} from 'src/utils/workflow-definition.js';
import {
  type FrameleafEventOccurrence,
  eventRunIds,
  isFrameleafEventTrigger,
  signEventBody,
  toEventPayload,
} from 'src/utils/workflow-event.js';
import {
  type WorkflowAnalysis,
  isWorkflowDefinition,
  nextWorkflowOccurrence,
  resolveWorkflowSource,
  workflowAnalyses,
  workflowDefinitionHash,
} from 'src/utils/workflow-source.js';

const rejectDisallowedHostCall = (): never => {
  throw new Error(
    'Calling host functions is not allowed without setting methods[].hostFunctions=true in the plugin manifest',
  );
};

interface WorkflowExecutionAdapter<T extends WorkflowType> {
  read: (type: T) => Promise<{ authUserId: string; data: WorkflowEventData<T>; entityId?: string }>;
  write: (auth: AuthDto, changes: WorkflowChanges<T>) => Promise<void>;
}

interface AssetTriggerDispatch {
  userId: string;
  assetId: string;
  trigger: WorkflowTrigger;
}

const encodeHostResponse = (plugin: CurrentPlugin, payload: Record<string, unknown>): bigint =>
  plugin.store(JSON.stringify(payload));

const buildPluginUpsertRecord = (manifest: PluginManifestDto, wasmBytes: Buffer, sha256hash: Buffer) => ({
  enabled: true,
  name: manifest.name,
  title: manifest.title,
  description: manifest.description,
  author: manifest.author,
  version: manifest.version,
  templates: manifest.templates,
  wasmBytes,
  sha256hash,
});

const resolveWorkflowEventType = <T extends WorkflowType>(steps: { types: WorkflowType[] }[]): T => {
  const matched = Object.values(WorkflowType).find((candidate) =>
    steps.every((step) => step.types.includes(candidate)),
  );
  if (!matched) {
    throw new Error('Unable to infer workflow event type from steps');
  }
  return matched as unknown as T;
};

type RunnableWorkflow = NonNullable<Awaited<ReturnType<WorkflowRepository['getForWorkflowRun']>>>;

const definitionOf = (workflow: RunnableWorkflow) =>
  workflow.definition ??
  definitionFromSteps(
    workflow.trigger,
    workflow.steps.map((step) => ({ ...step, enabled: true })),
  );

type HostContext = {
  allowedHosts: string[];
  causation?: string[];
  /**
   * FL-819: set for a run on a Frameleaf event. Its messages go out through the guarded sender (no
   * private address unless the administrator allows the home network, no redirects) and name the
   * occurrence, so a receiver can ignore a second delivery of it.
   */
  event?: { deliveryId: string; allowHomeNetwork: boolean };
  /** Names this run's messages (`X-Frameleaf-Delivery`); signed with them when the step has a secret. */
  deliveryId?: string;
};

type HttpRequestOptions = {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  /** FL-819: the step's shared secret; the message is then signed (`X-Frameleaf-Signature`). */
  signingSecret?: string;
};

/** FL-179: how long a queued run's completed steps are kept for a replay of its job. */
const WORKFLOW_RUN_STEP_RETENTION_DAYS = 7;

/**
 * FL-179: the execution id of the automatic retry a run queues, derived from the run's own. A replay of
 * the run that queues the retry again queues the same job (its job id is the execution id), and a
 * duplicate that still runs skips the steps the first one completed.
 */
const uuidFromText = (text: string): string => {
  const hex = createHash('sha256').update(text).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

export const getAutomaticRetryExecutionId = (executionId: string): string =>
  uuidFromText(`${executionId}:automatic-retry`);

/**
 * FL-2008: the path a photo took at a block, kept among the run's completed steps, so a replay stays on it.
 * null for a photo no path took.
 */
export const pathChoiceId = (blockId: string, pathId: string | null): string =>
  uuidFromText(`path:${JSON.stringify([blockId, pathId])}`);

/**
 * FL-1970: the causal chain of every run of a "when added" workflow with a photo-contents condition for
 * one photo, the run queued when the photo was added and the one queued once it has been looked at alike.
 * `claimCausation` admits one run per chain, workflow and photo, so the workflow runs once for the photo.
 */
export const addedByContentsChainId = (assetId: string): string => uuidFromText(`${assetId}:added-by-contents`);

/** FL-1970: the chain under which those workflows wait for a photo that has not been looked at yet. */
export const heldForContentsChainId = (assetId: string): string => uuidFromText(`${assetId}:held-for-contents`);

/** The triggers that run when a photo is added (both fire once its metadata is read). */
const ADDED_TRIGGERS = [WorkflowTrigger.AssetCreate, WorkflowTrigger.AssetMetadataExtraction];

/** FL-2017: the owner's answer to Ask me first, under a name no "Remember a value" block can take. */
const OWNER_ANSWER = 'ask:answer';
/** `answer` alone is a run handed back by a server from before `OWNER_ANSWER`. */
const ownerAnswer = (values?: Record<string, string>) => values?.[OWNER_ANSWER] ?? values?.answer;

type SearchedWorkflow = Awaited<ReturnType<WorkflowRepository['search']>>[number];

/** FL-1970, FL-2025: the analyses the workflow's conditions need before a photo can be judged. */
const analysesOf = (workflow: SearchedWorkflow) =>
  workflowAnalyses([
    workflow.definition?.source,
    ...workflowBlocks(workflow.definition?.steps ?? []).flatMap((block) => block.paths.map((path) => path.source)),
  ]);

/** The analyses every added photo waits for while they are on (`waitableAnalyses`). */
const SENSITIVE_CHECKS = new Set<WorkflowAnalysis>(['description', 'sensitive']);

/** The jobs whose end can finish an analysis, beside the ones that count as a change of the photo. */
const ANALYSIS_JOBS = new Set<JobName>([
  JobName.ImageDescription,
  JobName.NsfwDetection,
  JobName.ImageEnrichmentPostprocess,
  JobName.SmartSearch,
  JobName.SmartSearchPostprocess,
  JobName.AssetDetectFaces,
  JobName.Ocr,
  JobName.PetRecognition,
  JobName.BestPhotosScore,
  JobName.LandmarkInfer,
  JobName.AssetPaletteExtract,
  JobName.PartnerPropagate,
]);

type PreparedBranchSource = Awaited<ReturnType<WorkflowService['prepareSource']>>;
type BatchRunContext = {
  snapshotAt: Date;
  preparedBranches: Map<string, Promise<PreparedBranchSource>>;
  /** FL-1976: set when At most has no turn left: the photo stays in the run for a later pass. */
  paced?: boolean;
};

const HOUR_MS = 60 * 60 * 1000;
/** How often a long pass looks for waiting runs that can carry on. */
const WAITING_RUNS_INTERVAL_MS = 60_000;
/** One pass over the runs in progress: which it has tried, and when it last looked for work that came due. */
type WorkflowPass = { assertOwned: () => Promise<void>; tried: Set<string>; checkedAt: number };
/** FL-1976: the hour or day an At most block counts photos over. */
const limitWindowMs = (config: Record<string, unknown> | null | undefined) =>
  config?.per === 'day' ? 24 * HOUR_MS : HOUR_MS;

/** How long one read of the enabled workflows for a trigger is reused (see `enabledWorkflows`). */
export const ENABLED_WORKFLOWS_CACHE_MS = 5000;

export class WorkflowExecutionService extends BaseService {
  /** FL-1347: for the AssetService this builds by hand, as Nest gives one to its own (FL-721, see `BaseService.create`). */
  @Inject(LockedEncryptionService)
  private lockedEncryption!: LockedEncryptionService;
  /** FL-1973: Apply editing preset and Back up to Cloud now use these, which are not built from BaseService. */
  @Inject(AssetDevelopService)
  private assetDevelop!: AssetDevelopService;
  @Inject(CloudBackupService)
  private cloudBackup!: CloudBackupService;
  @Inject(PhotoToolsRepository)
  private photoTools!: PhotoToolsRepository;
  private hostTokenSecret!: string;
  /**
   * FL-1977: photos of one trip or person run side by side, and each would make the album it is named after.
   * ponytail: one process; two microservices workers can still make an album twice
   */
  private albumNameLock = new AsyncLock();
  private enabledByTrigger = new Map<string, { until: number; byOwner: Promise<Map<string, SearchedWorkflow[]>> }>();

  /**
   * Every enabled workflow of a trigger, by owner. An import fires several asset events per photo, and each read the
   * photo's owner and then searched that owner's workflows; most owners have none. One read per trigger is reused for
   * {@link ENABLED_WORKFLOWS_CACHE_MS}, so a workflow created, edited or turned off can miss (or still get) events for
   * that long. A paused one still skips at run time.
   */
  private enabledWorkflows(trigger: WorkflowTrigger | string): Promise<Map<string, SearchedWorkflow[]>> {
    const cached = this.enabledByTrigger.get(trigger);
    if (cached && cached.until > Date.now()) return cached.byOwner;
    const byOwner = this.workflowRepository
      .search({ trigger, enabled: true })
      .then((workflows) => Map.groupBy(workflows, ({ ownerId }) => ownerId));
    this.enabledByTrigger.set(trigger, { until: Date.now() + ENABLED_WORKFLOWS_CACHE_MS, byOwner });
    byOwner.catch(() => this.enabledByTrigger.delete(trigger));
    return byOwner;
  }

  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  onWorkflowScheduleBootstrap() {
    this.cronRepository.create({
      name: 'workflowSchedules',
      expression: '* * * * *',
      onTick: () => {
        void this.runWorkflowPass().catch((error) => this.logger.error('Workflow scheduler failed', error));
      },
    });
    this.cronRepository.create({
      name: 'workflowHeldPhotos',
      expression: '40 3 * * *',
      onTick: () => {
        void this.releaseHeldPhotos().catch((error) => this.logger.error('Held automations were not checked', error));
      },
    });
  }

  /** FL-2119: a run asked for now starts now; the pass every minute picks it up when another pass holds the lock. */
  @OnEvent({ name: 'WorkflowRunRequested', workers: [FrameleafWorker.Microservices], server: true })
  onWorkflowRunRequested() {
    // not awaited: a run takes as long as the library is large
    void this.runWorkflowPass().catch((error) => this.logger.error('Workflow run was not started', error));
  }

  async runWorkflowPass() {
    await this.workflowRepository.withRuntimeLock(async (assertOwned) => {
      await this.queueDueSchedules(assertOwned);
      // FL-2119: a run asked for while others are worked through is taken in this pass too; one that At most
      // paces is tried once a pass. One asked for in the moment the pass ends waits for the next minute.
      const pass: WorkflowPass = { assertOwned, tried: new Set(), checkedAt: Date.now() };
      const untried = async () =>
        (await this.workflowRepository.pendingBatches()).find(({ id }) => !pass.tried.has(id));
      for (let found = await untried(); found; found = await untried()) {
        await this.runPendingBatch(found, pass);
      }
      await assertOwned();
      await this.resumeWaitingRuns();
    });
  }

  private async queueDueSchedules(assertOwned: () => Promise<void>) {
    const service = BaseService.create(WorkflowService, this);
    const { timezone } = await service.capabilities();
    const at = new Date();
    const workflows = await this.workflowRepository.search({ enabled: true });
    for (const workflow of workflows) {
      const definition = workflow.definition;
      if (!definition?.schedule) continue;
      try {
        await assertOwned();
        const hash = workflowDefinitionHash(definition.schedule);
        await this.workflowRepository.syncSchedule(
          workflow.id,
          `${hash}:${timezone}`,
          nextWorkflowOccurrence(definition.schedule, workflow.updatedAt, timezone),
        );
        const occurrence = await this.workflowRepository.getSchedule(workflow.id);
        if (!occurrence || occurrence.nextAt > at) continue;
        await service.runBatch({ user: { id: workflow.ownerId } } as AuthDto, workflow.id, 'schedule');
        // Coalesce missed ticks into this occurrence; never queue overlapping batches.
        await this.workflowRepository.advanceSchedule(
          workflow.id,
          occurrence.nextAt,
          nextWorkflowOccurrence(definition.schedule, at, timezone),
        );
      } catch (error) {
        this.logger.warn(`Workflow ${workflow.id} schedule deferred: ${error}`);
      }
    }
  }

  /**
   * Once a minute inside a long run: carries on what waited, then works through every scheduled run that is due
   * before the long run goes on. Still one photo at a time, and a workflow never has two runs. True when any ran.
   */
  private async runDueMeanwhile(pass: WorkflowPass): Promise<boolean> {
    pass.checkedAt = Date.now();
    await this.resumeWaitingRuns().catch((error) => this.logger.warn(`Waiting runs not resumed: ${error}`));
    await this.queueDueSchedules(pass.assertOwned).catch((error) =>
      this.logger.warn(`Due schedules not started: ${error}`),
    );
    const due = (await this.workflowRepository.pendingBatches()).filter(
      ({ id, reason }) => reason === 'schedule' && !pass.tried.has(id),
    );
    for (const batch of due) {
      // a scheduled run that takes over a minute itself lets others in, which may be one of these
      if (!pass.tried.has(batch.id)) await this.runPendingBatch(batch, pass);
    }
    // the long run gets its own minute before schedules are looked at again, or a busy schedule would starve it
    if (due.length > 0) pass.checkedAt = Date.now();
    return due.length > 0;
  }

  private async runPendingBatch(
    batch: Awaited<ReturnType<WorkflowRepository['pendingBatches']>>[number],
    pass: WorkflowPass,
  ) {
    const { assertOwned } = pass;
    pass.tried.add(batch.id);
    const preparedBranches = new Map<string, Promise<PreparedBranchSource>>();
    let item: Awaited<ReturnType<WorkflowRepository['nextBatchItem']>>;
    while ((item = await this.workflowRepository.nextBatchItem(batch.id))) {
      await assertOwned();
      // a run over a whole library takes hours; waits that end and schedules that come due meanwhile do not wait for it
      if (Date.now() - pass.checkedAt >= WAITING_RUNS_INTERVAL_MS && (await this.runDueMeanwhile(pass))) continue;
      batch = (await this.workflowRepository.getBatches(batch.workflowId, batch.id))[0]!;
      let status: 'completed' | 'skipped' | 'failed' = 'completed';
      try {
        // FL-1970: a one-time run on the library keeps going while the workflow is off
        const current = await this.workflowRepository.getForWorkflowRun(batch.workflowId, {
          includeOff: batch.reason === 'manual',
        });
        if (!current || !isWorkflowDefinition(definitionOf(current), batch.definitionSha256)) {
          await this.workflowRepository.cancelBatches(batch.workflowId, batch.id);
          break;
        }
        // the run itself checks whether the photo matches, once, as it starts (FL-2192)
        const source = resolveWorkflowSource(batch.source, batch.snapshotAt);
        const currentItem = item;
        const context: BatchRunContext = { snapshotAt: batch.snapshotAt, preparedBranches };
        const result = await workflowOwnership.run(assertOwned, () =>
          this.handleAssetTrigger(
            {
              workflowId: batch.workflowId,
              assetId: currentItem.assetId,
              runId: currentItem.id,
              executionId: currentItem.attempt ? getAutomaticRetryExecutionId(currentItem.id) : currentItem.id,
              attempt: currentItem.attempt,
              fromStepId: currentItem.fromStepId ?? undefined,
              batchId: batch.id,
              runsWhileOff: batch.reason === 'manual',
              definitionSha256: batch.definitionSha256,
              source,
              embedding: batch.embedding ?? undefined,
              embeddingKey: batch.embeddingKey ?? undefined,
            },
            context,
          ),
        );
        // FL-1976: At most paces the run: the photo keeps its place and the run goes on next pass
        if (context.paced) break;
        if (result === JobStatus.Failed) {
          const next = await this.workflowRepository.nextBatchItem(batch.id);
          if (next?.id === item.id && next.attempt > item.attempt) continue;
          status = 'failed';
        }
        if (result === JobStatus.Skipped) status = 'skipped';
      } catch (error) {
        status = 'failed';
        this.logger.warn(`Workflow batch ${batch.id} item failed: ${error}`);
      }
      await assertOwned();
      await this.workflowRepository.finishBatchItem(batch.id, item.id, status);
    }
    await this.workflowRepository.finishBatch(batch.id);
  }

  /**
   * FL-1976: hands the runs that can carry on back to the queue: photos whose turn at an At most block
   * has come, waits that are over, and requests that were answered or gave up. Each job's id is its
   * row's, so a row handed over twice is one job.
   */
  private async resumeWaitingRuns() {
    const due: WorkflowRunWait[] = [];
    for (const { workflowId, stepId } of await this.workflowRepository.getWaitingLimits()) {
      const workflow = await this.workflowRepository.getForWorkflowRun(workflowId);
      const block =
        workflow && workflowBlocks(definitionOf(workflow).steps).find((candidate) => candidate.id === stepId);
      // a block that was removed or changed kind holds nobody back: each run ends as it resumes
      const count = block?.kind === 'limit' ? Number(block.config?.count) : 100_000;
      due.push(
        ...(await this.workflowRepository.releaseLimitTurns(workflowId, stepId, count, limitWindowMs(block?.config))),
      );
    }
    due.push(...(await this.workflowRepository.claimDueWaits()));
    await this.jobRepository.queueAll(
      due.map((row) => {
        const job = row.state.job as JobOf<JobName.WorkflowAssetTrigger>;
        const answer = row.answer ?? row.state.timeoutAnswer ?? 'no';
        return {
          name: JobName.WorkflowAssetTrigger,
          data: {
            ...job,
            ...(row.reason === 'ask' && {
              values: { ...job.values, answer, [OWNER_ANSWER]: answer },
            }),
            executionId: row.id,
            resume: { waitId: row.id, blockId: row.stepId },
          },
        };
      }),
    );
  }

  @OnEvent({ name: 'AssetChanged' })
  async onAssetChanged({ assetId, causation }: { assetId: string; causation?: string[] }) {
    // nobody has a workflow that runs on a change: not even the photo's owner is read
    if ((await this.enabledWorkflows(WorkflowTrigger.AssetChanged)).size === 0) return;
    const userId = await this.workflowRepository.getAssetOwner(assetId);
    if (!userId) return;
    await workflowCausation.run(causation ?? inheritWorkflowCausation({}).causation ?? [], () =>
      this.dispatchAssetTrigger({ assetId, userId, trigger: WorkflowTrigger.AssetChanged }),
    );
  }

  @OnEvent({ name: 'AssetsChanged' })
  async onAssetsChanged({ assetIds }: ArgOf<'AssetsChanged'>) {
    // one owner lookup and one workflow read per owner, then one queue write per page, instead of a
    // round trip per photo; pages keep a 10,000-photo edit from building one huge statement
    for (let start = 0; start < assetIds.length; start += 500) {
      const enabled = await this.enabledWorkflows(WorkflowTrigger.AssetChanged);
      if (enabled.size === 0) return;
      const owners = Map.groupBy(
        await this.workflowRepository.getAssetOwners(assetIds.slice(start, start + 500)),
        ({ ownerId }) => ownerId,
      );
      const jobs: JobItem[] = [];
      for (const [userId, assets] of owners) {
        const workflows = enabled.get(userId) ?? [];
        jobs.push(...assets.flatMap(({ id }) => this.assetTriggerJobs(workflows, id)));
      }
      await this.jobRepository.queueAll(jobs);
    }
  }

  @OnEvent({ name: 'AssetUntag' })
  onAssetUntagged({ assetId }: ArgOf<'AssetUntag'>) {
    return this.onAssetChanged({ assetId });
  }

  @OnEvent({ name: 'PersonChanged' })
  async onPersonChanged({ ownerId, personGroupId }: ArgOf<'PersonChanged'>) {
    // The person's photos all belong to `ownerId`: their workflows are read once, and nothing is paged
    // through when none of them runs on a change. Each page is queued together.
    const workflows = (await this.enabledWorkflows(WorkflowTrigger.AssetChanged)).get(ownerId) ?? [];
    if (workflows.length === 0) return;
    let after: string | undefined;
    while (true) {
      const ids = await this.personRepository.getAssetIdsForPeople(ownerId, [personGroupId], { after, limit: 500 });
      await this.jobRepository.queueAll(ids.flatMap((assetId) => this.assetTriggerJobs(workflows, assetId)));
      if (ids.length < 500) return;
      after = ids.at(-1);
    }
  }

  @OnEvent({ name: 'JobSuccess' })
  async onWorkflowEnrichment({ job, response }: ArgOf<'JobSuccess'>) {
    if (response === JobStatus.Failed) return;
    // a skipped job ends an analysis too: a face that matched no one, a folder left out of face recognition
    await this.onAnalysisJob(job);
    if (response === JobStatus.Skipped) return;
    if (job.name === JobName.FacialRecognition) {
      if ((await this.enabledWorkflows(WorkflowTrigger.AssetChanged)).size === 0) return;
      const assetId = await this.workflowRepository.getAssetIdForFace(job.data.id);
      if (assetId) await this.onAssetChanged({ assetId, causation: (job.data as { causation?: string[] }).causation });
      return;
    }

    if (
      ![
        JobName.SmartSearch,
        JobName.SmartSearchPostprocess,
        JobName.ImageEnrichmentPostprocess,
        JobName.AssetDetectFaces,
        JobName.PetRecognition,
        JobName.Ocr,
      ].includes(job.name as any)
    )
      return;
    const data = job.data as { id?: string; causation?: string[] } | undefined;
    if (!data?.id) return;
    await this.onAssetChanged({ assetId: data.id, causation: data.causation });
  }

  private async onAnalysisJob(job: JobItem) {
    // a partner copy takes its faces from its source, and then passes them on in a job of its own
    const id =
      job.name === JobName.PartnerPropagate ? job.data.sourceId : (job.data as { id?: string } | undefined)?.id;
    const isFace = job.name === JobName.FacialRecognition;
    if (!id || (!isFace && !ANALYSIS_JOBS.has(job.name)) || !(await this.mayHoldPhotos())) return;
    const assetId = isFace ? await this.workflowRepository.getAssetIdForFace(id) : id;
    if (assetId) await this.releaseAnalysed(assetId);
  }

  /** FL-2025: the owner confirmed a pet, or changed the photo in another way. */
  @OnEvent({ name: 'AssetChanged' })
  async onHeldAssetChanged({ assetId }: { assetId: string }) {
    if (await this.mayHoldPhotos()) await this.releaseAnalysed(assetId);
  }

  /** FL-2025: an analysis was switched off: nothing will announce the photos held for it. */
  @OnEvent({ name: 'ConfigUpdate', workers: [FrameleafWorker.Microservices], server: true })
  onHeldConfigUpdate({ oldConfig, newConfig }: ArgOf<'ConfigUpdate'>) {
    if (this.waitableAnalyses(oldConfig).isSubsetOf(this.waitableAnalyses(newConfig))) return;
    // not awaited: there can be many, and the other listeners should not wait for them
    void this.releaseHeldPhotos().catch((error) => this.logger.error('Held automations were not checked', error));
  }

  /** FL-2025: looks at every held photo again, also once a day for one whose announcement was lost. */
  async releaseHeldPhotos() {
    for (const assetId of await this.workflowRepository.getHeldPhotos()) {
      try {
        await this.releaseAnalysed(assetId);
      } catch (error) {
        this.logger.warn(`The automations held for photo ${assetId} were not checked: ${error}`);
      }
    }
  }

  /** FL-2025: faces stored, by whichever job found them (a photo with none has no later job), or a pet rejected. */
  @OnEvent({ name: 'AssetAnalysed' })
  onAssetAnalysed({ assetId }: ArgOf<'AssetAnalysed'>) {
    return this.onHeldAssetChanged({ assetId });
  }

  /** Whether anyone has a "when added" workflow, which can wait for an analysis: without one nothing is looked up. */
  private async mayHoldPhotos() {
    for (const trigger of ADDED_TRIGGERS) {
      const byOwner = await this.enabledWorkflows(trigger);
      if (byOwner.size > 0) return true;
    }
    return false;
  }

  /**
   * The analyses a photo can wait for on this server. One that is switched off is not waited for: its conditions
   * are judged by what is there, such as the people named in the file itself.
   */
  private waitableAnalyses({
    machineLearning,
    reverseGeocoding,
  }: Pick<SystemConfig, 'machineLearning' | 'reverseGeocoding'>): Set<WorkflowAnalysis> {
    const search = isSmartSearchEnabled(machineLearning);
    const describes = isImageDescriptionEnabled(machineLearning);
    const analyses: Array<[WorkflowAnalysis, boolean]> = [
      // with descriptions on, a new photo is checked as it is described (by a detector too when that is on)
      ['description', describes],
      ['sensitive', !describes && isNsfwDetectionEnabled(machineLearning)],
      ['search', search],
      ['faces', isFacialRecognitionEnabled(machineLearning)],
      ['text', isOcrEnabled(machineLearning)],
      ['quality', true],
      ['pets', search],
      ['landmarks', search && reverseGeocoding.enabled],
      ['colors', true],
    ];
    return new Set(analyses.flatMap(([analysis, on]) => (on ? [analysis] : [])));
  }

  /**
   * FL-1970, FL-2025: an analysis of the photo ended. The "when added" workflows held for it that now have all
   * they need run, each once: the hold is released after they are queued, and every run of one of them for this
   * photo claims the same causal chain, so a second look, or a queue that was cut short by a restart, adds no
   * second run. A photo nobody held (an old photo looked at again, for example after a model change) runs nothing.
   * ponytail: a photo whose analysis fails for good stays held, as its conditions can not be judged
   */
  private async releaseAnalysed(assetId: string) {
    const chainId = heldForContentsChainId(assetId);
    const held = await this.workflowRepository.getHeldForContents(chainId, assetId);
    if (held.length === 0) return;
    const userId = await this.workflowRepository.getAssetOwner(assetId);
    const workflows: SearchedWorkflow[] = [];
    if (userId) {
      for (const trigger of ADDED_TRIGGERS) {
        // not `enabledWorkflows`: a run queued with a definition edited seconds ago would be skipped, its hold gone
        workflows.push(...(await this.workflowRepository.search({ trigger, enabled: true, userId })));
      }
    }
    // one turned off or deleted since then is let go without a run
    const current = workflows.filter((workflow) => held.includes(workflow.id));
    const waitable = this.waitableAnalyses(await this.getConfig({ withCache: true }));
    const finished = new Set(await this.workflowRepository.getFinishedAnalyses(assetId));
    const waiting = current.filter(
      (workflow) => !analysesOf(workflow).union(SENSITIVE_CHECKS).intersection(waitable).isSubsetOf(finished),
    );
    // smart search was switched off meanwhile: a "looks like" condition can not match
    const ready = current.filter(
      (workflow) => !waiting.includes(workflow) && (waitable.has('search') || !analysesOf(workflow).has('search')),
    );
    await this.jobRepository.queueAll(this.contentsTriggerJobs(ready, assetId));
    const waitingIds = new Set(waiting.map(({ id }) => id));
    const over = held.filter((id) => !waitingIds.has(id));
    if (over.length > 0) await this.workflowRepository.releaseHeldForContents(chainId, assetId, over);
  }

  @OnEvent({
    name: 'AppBootstrap',
    priority: BootstrapEventPriority.PluginSync,
    workers: [FrameleafWorker.Microservices],
  })
  async onPluginSync(): Promise<void> {
    await this.databaseRepository.withLock(DatabaseLock.PluginImport, async () => {
      const { environment, resourcePaths, plugins } = this.configRepository.getEnv();
      const forceReload = environment === FrameleafEnvironment.Development;
      await this.importPluginDirectory(resourcePaths.corePlugin, { force: forceReload });

      if (plugins.external.allow && plugins.external.installFolder) {
        await this.importExternalPluginDirectory(plugins.external.installFolder);
      }
    });
  }

  @OnEvent({
    name: 'AppBootstrap',
    priority: BootstrapEventPriority.PluginLoad,
    workers: [FrameleafWorker.Microservices],
  })
  async onPluginLoad(): Promise<void> {
    this.hostTokenSecret = this.cryptoRepository.randomBytesAsText(32);

    const albums = BaseService.create(AlbumService, this);
    const tags = BaseService.create(TagService, this);
    const assets = BaseService.create(AssetService, this);
    const stacks = BaseService.create(StackService, this);
    const itemShares = BaseService.create(ItemShareService, this);
    const notifications = BaseService.create(NotificationService, this);

    const searchAlbums = this.wrapHostCall<[dto: GetAlbumsDto]>((auth, _ctx, args) => albums.getAll(auth, ...args));
    const createAlbum = this.wrapHostCall<[dto: CreateAlbumDto]>((auth, _ctx, args) => albums.create(auth, ...args));
    const addAssetsToAlbum = this.wrapHostCall<[id: string, dto: BulkIdsDto]>((auth, _ctx, args) =>
      albums.addAssets(auth, ...args),
    );
    // Compatibility alias retained for bundled plugin-core WASM imports.
    const albumAddAssets = addAssetsToAlbum;
    const addAssetsToAlbums = this.wrapHostCall<[dto: AlbumsAddAssetsDto]>((auth, _ctx, args) =>
      albums.addAssetsToAlbums(auth, ...args),
    );
    const httpRequest = this.wrapHostCall<[url: string, options?: HttpRequestOptions]>(
      async (authDto, context, args) => {
        const allowedHosts = context.allowedHosts.map(
          (pattern) =>
            new RegExp(
              `^${pattern
                .split('*')
                .map((part) => part.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`))
                .join('.*')}$`,
              'i',
            ),
        );
        let url = new URL(args[0]);
        const { signingSecret, ...request } = args[1] ?? {};
        // the X-Frameleaf-* headers are this server's own; a step cannot set them
        const headers = new Headers(
          Object.entries(request.headers ?? {}).filter(([name]) => !name.toLowerCase().startsWith('x-frameleaf-')),
        );
        // FL-1631 (TM-7): nothing about a Frameleaf event leaves unsigned. Saving the step gives it a secret.
        if (context.event && !signingSecret) {
          throw new Error('A message about a Frameleaf event must be signed. Save this step with a signing secret.');
        }
        const deliveryId = context.event?.deliveryId ?? context.deliveryId ?? crypto.randomUUID();
        if (context.event || signingSecret) {
          headers.set('X-Frameleaf-Delivery', deliveryId);
        }
        if (signingSecret) {
          // FL-819: the receiver recomputes this over the timestamp, the delivery id and the exact body
          const timestamp = Math.floor(Date.now() / 1000).toString();
          headers.set('X-Frameleaf-Timestamp', timestamp);
          headers.set('X-Frameleaf-Signature', signEventBody(signingSecret, timestamp, deliveryId, request.body ?? ''));
        }
        // an event, and any signed message, goes out under the event rules: https only (home addresses only
        // when the administrator allows them), never redirected, so a signature reaches only its address
        if (context.event || signingSecret) {
          if (allowedHosts.every((pattern) => !pattern.test(url.hostname))) {
            throw new Error('Hostname did not match any listed in methods[].allowedHosts in the plugin manifest');
          }
          const allowHomeNetwork =
            context.event?.allowHomeNetwork ??
            (await this.getConfig({ withCache: true })).server.automationsLocalNetwork;
          const { ok, status, body } = await sendWebhook(
            url.href,
            { method: request.method, headers, body: request.body },
            { allowHomeNetwork },
          );
          return { ok, status, body };
        }
        // FL-1420: unsigned requests follow redirects, but every hop goes only where an automation may
        const { automationsLocalNetwork: allowHomeNetwork } = (await this.getConfig({ withCache: true })).server;
        const options: { method?: string; body?: string | null } = { method: request.method, body: request.body };

        for (let redirects = 0; redirects <= 20; redirects++) {
          if (allowedHosts.every((pattern) => !pattern.test(url.hostname))) {
            throw new Error('Hostname did not match any listed in methods[].allowedHosts in the plugin manifest');
          }
          const res = await fetchAutomationHop(url.href, { ...options, headers }, { allowHomeNetwork });
          const location = res.headers.get('location');
          if (![301, 302, 303, 307, 308].includes(res.status) || !location) {
            return { ok: res.ok, status: res.status, body: await readAutomationAnswer(res) };
          }
          await res.body?.cancel();
          const next = new URL(location, url);
          if (next.origin !== url.origin) {
            headers.delete('authorization');
            headers.delete('proxy-authorization');
            headers.delete('cookie');
          }
          const method = (options.method ?? 'GET').toUpperCase();
          if (
            (res.status === 303 && method !== 'GET' && method !== 'HEAD') ||
            ((res.status === 301 || res.status === 302) && method === 'POST')
          ) {
            options.method = 'GET';
            options.body = undefined;
            headers.delete('content-type');
            headers.delete('content-length');
          }
          url = next;
        }
        throw new Error('Too many plugin HTTP redirects');
      },
    );
    const bulkTagAssets = this.wrapHostCall<[dto: TagBulkAssetsDto]>((auth, _ctx, args) =>
      tags.bulkTagAssets(auth, ...args),
    );

    // FL-1971: the library basics actions
    const removeAssetsFromAlbum = this.wrapHostCall<[id: string, dto: BulkIdsDto]>((auth, _ctx, args) =>
      albums.removeAssets(auth, ...args),
    );
    const removeTagFromAssets = this.wrapHostCall<[id: string, dto: BulkIdsDto]>((auth, _ctx, args) =>
      tags.removeAssets(auth, ...args),
    );
    // a step only ever moves photos to the Trash: whatever it sends, it can never delete them for good
    const trashAssets = this.wrapHostCall<[dto: BulkIdsDto]>(async (auth, _ctx, [dto]) => {
      await assets.deleteAll(auth, { ids: dto.ids, force: false });
      return {};
    });
    const stackSimilar = this.wrapHostCall<[dto: { assetId: string; match?: 'time' | 'name'; seconds?: number }]>(
      (auth, _ctx, [dto]) => stacks.stackSimilar(auth, dto),
    );

    // FL-1972: sharing and messages. Sharing keeps every rule a person sharing by hand meets (Locked and
    // hidden items are refused); notify and email only ever reach the automation's owner.
    const shareAssets = this.wrapHostCall<[dto: { assetIds: string[]; userIds: string[] }]>(
      async (auth, _ctx, [dto]) => {
        const owner = auth.user.name ? undefined : await this.userRepository.get(auth.user.id, {});
        const shareAuth = owner ? { ...auth, user: { ...auth.user, name: owner.name } } : auth;
        return itemShares.share(shareAuth, { assetIds: dto.assetIds, userIds: dto.userIds }, undefined, {
          fromAutomation: true,
        });
      },
    );
    type MessageArgs = { workflowId: string; title: string; message?: string };
    const notifyOwner = this.wrapHostCall<[dto: MessageArgs]>((auth, _ctx, [dto]) =>
      notifications.sendAutomationMessage(auth, { ...dto, channel: 'notify' }),
    );
    const emailOwner = this.wrapHostCall<[dto: MessageArgs]>((auth, _ctx, [dto]) =>
      notifications.sendAutomationMessage(auth, { ...dto, channel: 'email' }),
    );

    // FL-1973: fixes and products
    const setAssetLocation = this.wrapHostCall<[dto: { assetIds: string[]; placeId: string | null }]>(
      async (auth, _ctx, [dto]) => {
        let coordinates = { latitude: null as number | null, longitude: null as number | null };
        if (dto.placeId) {
          const place = (await this.mapRepository.getUserPlaces(auth.user.id)).find(({ id }) => id === dto.placeId);
          if (!place) {
            throw new BadRequestException('The place this automation sets was deleted. Choose another place.');
          }
          coordinates = { latitude: place.latitude, longitude: place.longitude };
        }
        await assets.updateAll(auth, { ids: dto.assetIds, ...coordinates });
        return {};
      },
    );
    // each photo moves from the time it was read at, so a step run twice for the same change moves it once
    const shiftAssetTime = this.wrapHostCall<[dto: { items: { id: string; from: string }[]; minutes: number }]>(
      async (auth, _ctx, [dto]) => {
        await assets.shiftDateTimeOriginalFrom(
          auth,
          dto.items.map(({ id, from }) => ({ id, from: new Date(from) })),
          dto.minutes,
        );
        return {};
      },
    );
    // the preset's settings go on top of the photo's current edit, so its crop and other fixes stay
    const applyPreset = this.wrapHostCall<[dto: { assetId: string; presetId: string }]>(async (auth, _ctx, [dto]) => {
      const preset = await this.photoTools.getPreset(auth.user.id, dto.presetId);
      if (!preset) {
        throw new BadRequestException('The preset this automation applies was deleted. Choose another preset.');
      }
      // ponytail: a preset's darktable-only settings (`native`) are not applied here; the shared sliders are
      const { native: _native, imported, ...settings } = normalizePresetSettings(preset.settings as never);
      const current = await this.assetDevelopRepository.getCurrent(dto.assetId);
      // the edit keeps the contract version of the recipe it is laid on, which merging requires
      const laid = { ...settings, version: current?.recipe.version ?? 1 } as never as AssetDevelopRecipe;
      const recipe = current ? preserveDevelopEnvelope(current.recipe, laid) : laid;
      if (imported) {
        // merging alone would leave the last preset's curve and colours on
        const { curve: _curve, hsl: _hsl, ...sidecar } = (recipe.imported ?? {}) as Record<string, unknown>;
        recipe.imported = { ...sidecar, ...imported };
      }
      await this.assetDevelop.save(auth, dto.assetId, {
        recipe: recipe as never,
        sourceRevisionId: current?.id,
        replaceRecipe: true,
        label: preset.name,
        render: true,
      });
      return {};
    });
    // one run backs up everything new; a run already waiting or running is the answer
    const backUpToCloud = this.wrapHostCall<[]>(async (auth) => {
      // plugin auth carries only the owner's id, so whether they are an administrator is read here
      const owner = await this.userRepository.get(auth.user.id, {});
      if (!owner?.isAdmin) {
        throw new ForbiddenException('Only an administrator can start a Cloud Backup.');
      }
      await this.cloudBackup.startRun(auth);
      return {};
    });

    const hostBindings = {
      searchAlbums,
      createAlbum,
      addAssetsToAlbum,
      albumAddAssets,
      addAssetsToAlbums,
      httpRequest,
      bulkTagAssets,
      removeAssetsFromAlbum,
      removeTagFromAssets,
      trashAssets,
      stackSimilar,
      shareAssets,
      notifyOwner,
      emailOwner,
      setAssetLocation,
      shiftAssetTime,
      applyPreset,
      backUpToCloud,
    };

    const blockedHostStubs = Object.fromEntries(
      Object.keys(hostBindings).map((bindingName) => [bindingName, rejectDisallowedHostCall]),
    ) as unknown as typeof hostBindings;

    const registeredPlugins = await this.pluginRepository.getForLoad();
    for (const pluginRecord of registeredPlugins) {
      await this.loadPluginInstances(pluginRecord, hostBindings, blockedHostStubs);
    }
  }

  private async loadPluginInstances(
    pluginRecord: Awaited<ReturnType<typeof this.pluginRepository.getForLoad>>[number],
    hostBindings: Record<string, (plugin: CurrentPlugin, offset: bigint) => Promise<bigint>>,
    blockedHostStubs: Record<string, (plugin: CurrentPlugin, offset: bigint) => Promise<bigint>>,
  ): Promise<void> {
    const { id, name, version, wasmBytes, methods } = pluginRecord;

    if (methods.some((method) => !method.hostFunctions)) {
      const label = `${name}@${version}`;
      const key = this.getPluginKey({ id, hostFunctions: false });
      try {
        await this.pluginRepository.load(
          { key, label, wasmBytes },
          { runInWorker: false, functions: blockedHostStubs },
        );
        this.logger.log(`Loaded plugin: ${label}`);
      } catch (error) {
        this.logger.error(`Unable to load plugin ${label} (${id})`, error);
      }
    }

    if (methods.some((method) => method.hostFunctions)) {
      const label = `${name}@${version}/worker`;
      const key = this.getPluginKey({ id, hostFunctions: true });
      try {
        await this.pluginRepository.load({ key, label, wasmBytes }, { runInWorker: true, functions: hostBindings });
        this.logger.log(`Loaded plugin with host functions: ${label}`);
      } catch (error) {
        this.logger.error(`Unable to load plugin with host functions ${label} (${id})`, error);
      }
    }
  }

  private getPluginKey({ id, hostFunctions }: { id: string; hostFunctions: boolean }): string {
    return hostFunctions ? `${id}/worker` : id;
  }

  private wrapHostCall<T>(handler: (auth: AuthDto, context: HostContext, args: T) => Promise<unknown>) {
    return async (instance: CurrentPlugin, memoryOffset: bigint) => {
      try {
        const inputHandle = instance.read(memoryOffset);
        if (!inputHandle) {
          return encodeHostResponse(instance, {
            success: false,
            status: 400,
            message: 'Called host function without input',
          });
        }

        const { authToken, args } = inputHandle.json() as { authToken: string; args: T };
        if (!authToken) {
          throw new Error('authToken is required');
        }

        const hostContext = instance.hostContext<HostContext>();
        const auth = this.verifyHostToken(authToken);
        const result = await workflowCausation.run(hostContext.causation ?? [], () => handler(auth, hostContext, args));

        return encodeHostResponse(instance, { success: true, response: result });
      } catch (error: unknown) {
        if (error instanceof HttpException) {
          this.logger.error(`Plugin host exception: ${error}`);
          return encodeHostResponse(instance, {
            success: false,
            status: error.getStatus(),
            message: error.getResponse(),
          });
        }

        const stack = error instanceof Error ? error.stack : undefined;
        this.logger.error(`Plugin host exception: ${error}`, stack);
        return encodeHostResponse(instance, {
          success: false,
          status: 500,
          message: `Internal server error: ${error}`,
        });
      }
    };
  }

  private async importExternalPluginDirectory(rootDir: string): Promise<void> {
    try {
      const dirEntries = await this.storageRepository.readdirWithTypes(rootDir);
      for (const entry of dirEntries) {
        if (entry.isDirectory()) {
          await this.importPluginDirectory(joinPath(rootDir, entry.name));
        }
      }
    } catch (error) {
      this.logger.error(`Failed to import plugins folder ${rootDir}:`, error);
    }
  }

  private async importPluginDirectory(directory: string, options?: { force?: boolean }) {
    try {
      const manifestFile = joinPath(directory, 'manifest.json');
      const rawManifestBytes = await this.storageRepository.readFile(manifestFile);
      const manifestText = rawManifestBytes.toString('utf8');
      const parsed = PluginManifestDto.schema.safeParse(JSON.parse(manifestText));
      if (!parsed.success) {
        const formattedIssues = parsed.error.issues
          .map((issue) => `  - [${issue.path.join('.')}] ${issue.message}`)
          .join('\n');
        this.logger.warn(`Invalid plugin manifest at ${manifestFile}:\n${formattedIssues}`);
        return;
      }

      const manifest = parsed.data;
      const existingPlugin = await this.pluginRepository.getByName(manifest.name);
      const wasmBytes = await this.storageRepository.readFile(`${directory}/${manifest.wasmPath}`);
      // Hash manifest + WASM bytes together so implementation updates always trigger re-import.
      const digest = this.cryptoRepository.hashSha256(`${manifestText}\0${wasmBytes.toString('base64')}`) as Buffer;

      if (!options?.force) {
        const unchanged = await this.pluginRepository.getByHash(digest);
        if (unchanged) {
          this.logger.log(
            `Plugin up to date (name=${unchanged.name}@${unchanged.version}, hash=${digest.toString('hex')}`,
          );
          return;
        }
      }

      const saved = await this.pluginRepository.upsert(
        buildPluginUpsertRecord(manifest, wasmBytes, digest),
        manifest.methods,
      );

      const summaryMessage = existingPlugin
        ? `Upgraded plugin ${manifest.name} (${saved.methods.length} methods) from ${existingPlugin.version} to ${manifest.version} `
        : `Imported plugin ${manifest.name}@${manifest.version} (${saved.methods.length} methods) from ${directory}`;
      this.logger.log(summaryMessage);

      return manifest;
    } catch {
      this.logger.warn(`Failed to import plugin from ${directory}:`);
      return;
    }
  }

  private verifyHostToken(token: string): AuthDto {
    try {
      const claims = this.cryptoRepository.verifyJwt<{ userId: string }>(token, this.hostTokenSecret);
      if (!claims.userId) {
        throw new UnauthorizedException('Invalid token: missing userId');
      }

      // Synthesized plugin auth always suppresses NSFW/hidden content so host calls cannot bypass eligibility.
      return { user: { id: claims.userId }, hideNsfwAssets: true } as AuthDto;
    } catch (error) {
      this.logger.error('Token validation failed:', error);
      throw new UnauthorizedException('Invalid token');
    }
  }

  private sign(userId: string): string {
    return this.cryptoRepository.signJwt({ userId }, this.hostTokenSecret);
  }

  /**
   * Workflows trigger off `AssetMetadataExtracted` rather than `AssetCreate`.
   * `AssetCreate` fires before metadata extraction and (when NSFW detection is
   * configured) before classification. Triggering at extraction time avoids a
   * fail-open window where a freshly-uploaded NSFW asset could reach plugins
   * before its `asset_metadata.MlEnrichment` row exists. Both the AssetCreate
   * and AssetMetadataExtraction workflow triggers therefore fire here, behind
   * the same eligibility gate, and only the first time the photo's details are read (FL-2192): a later
   * "Refresh metadata" changes the photo, it does not add it.
   */
  @OnEvent({ name: 'AssetMetadataExtracted' })
  async onAssetMetadataExtracted({
    userId,
    assetId,
    source,
    firstExtraction,
  }: ArgOf<'AssetMetadataExtracted'>): Promise<void> {
    // Sidecar write-back extractions skip re-triggering unless they beat initial extraction.
    const isSidecarWrite = source === 'sidecar-write';
    if (isSidecarWrite && !firstExtraction) {
      return;
    }

    const relevantTriggers = [...ADDED_TRIGGERS, WorkflowTrigger.AssetChanged];
    const ownerWorkflowMaps = await Promise.all(relevantTriggers.map((trigger) => this.enabledWorkflows(trigger)));
    if (ownerWorkflowMaps.every((byOwner) => !byOwner.has(userId))) {
      return;
    }

    const { machineLearning } = await this.getConfig({ withCache: true });
    const requireEnrichment = isSensitiveAnalysisEnabled(machineLearning);
    if (!(await this.workflowRepository.isWorkflowEligible(assetId, { requireEnrichment: false }))) {
      return;
    }

    // FL-2025: added-asset workflows wait until initial sensitive checks complete when required.
    if (firstExtraction !== false) {
      for (const trigger of ADDED_TRIGGERS) {
        await this.onAddedTrigger({ userId, assetId, trigger });
      }
    }
    if (isSidecarWrite) {
      return;
    }
    if (requireEnrichment && !(await this.workflowRepository.isWorkflowEligible(assetId, { requireEnrichment }))) {
      return;
    }
    await this.onAssetChanged({ assetId });
  }

  /**
   * FL-1970, FL-2025: a photo was added. A workflow with a condition on what Frameleaf finds in the photo (what it
   * looks like, who is in it, its text, quality, pets, landmarks or colors) can only judge it once that is known,
   * which normally happens after this: it is held for the photo until then, or queued now when it is known already.
   * With smart search off a "looks like" condition can never match, so it is neither held nor run. Every other
   * workflow is queued now, as before, unless the photo has yet to be checked for sensitive content: then all wait.
   */
  private async onAddedTrigger({ userId, assetId, trigger }: AssetTriggerDispatch) {
    const workflows = (await this.enabledWorkflows(trigger)).get(userId) ?? [];
    if (workflows.length === 0) return;
    const waitable = this.waitableAnalyses(await this.getConfig({ withCache: true }));
    const checks = SENSITIVE_CHECKS.intersection(waitable);
    const unchecked =
      checks.size > 0 && !checks.isSubsetOf(new Set(await this.workflowRepository.getFinishedAnalyses(assetId)));
    const byContents = workflows.filter((workflow) => unchecked || analysesOf(workflow).size > 0);
    await this.jobRepository.queueAll(
      this.assetTriggerJobs(
        workflows.filter((workflow) => !byContents.includes(workflow)),
        assetId,
      ),
    );
    const ids = byContents
      .filter((workflow) => waitable.has('search') || !analysesOf(workflow).has('search'))
      .map(({ id }) => id);
    if (ids.length === 0) return;
    // held first, then looked at: an analysis that ends at any moment finds the hold, or is found here; the shared
    // chain runs the workflow once even when both do
    await this.workflowRepository.holdForContents(heldForContentsChainId(assetId), assetId, ids);
    await this.releaseAnalysed(assetId);
  }

  /** FL-1970: runs of workflows with a photo-contents condition for a photo just added, all on one chain. */
  private contentsTriggerJobs(workflows: SearchedWorkflow[], assetId: string): JobItem[] {
    const chain = `chain:${addedByContentsChainId(assetId)}`;
    return workflows.map((workflow) => ({
      name: JobName.WorkflowAssetTrigger,
      data: {
        workflowId: workflow.id,
        assetId,
        runId: crypto.randomUUID(),
        executionId: crypto.randomUUID(),
        causation: [chain, `${workflow.id}:${assetId}`],
        definitionSha256: workflowDefinitionHash(
          workflow.definition ?? definitionFromSteps(workflow.trigger, workflow.steps ?? []),
        ),
      },
    }));
  }

  /** FL-1974: the photos' owners' automations for a photo trigger, one queue write per page of photos. */
  private async onPhotosTrigger(trigger: WorkflowTrigger, assetIds: string[], values?: Record<string, string>) {
    for (let start = 0; start < assetIds.length; start += 500) {
      const enabled = await this.enabledWorkflows(trigger);
      if (enabled.size === 0) return;
      const owners = Map.groupBy(
        await this.workflowRepository.getAssetOwners(assetIds.slice(start, start + 500)),
        ({ ownerId }) => ownerId,
      );
      const jobs: JobItem[] = [];
      for (const [ownerId, assets] of owners) {
        const workflows = enabled.get(ownerId) ?? [];
        jobs.push(...assets.flatMap(({ id }) => this.assetTriggerJobs(workflows, id, values)));
      }
      await this.jobRepository.queueAll(jobs);
    }
  }

  @OnEvent({ name: 'AssetsFavorited' })
  onAssetsFavorited({ assetIds }: ArgOf<'AssetsFavorited'>) {
    return this.onPhotosTrigger(WorkflowTrigger.AssetFavorited, assetIds);
  }

  @OnEvent({ name: 'AlbumAssetsAdded' })
  async onAlbumAssetsAdded({ albumId, assetIds }: ArgOf<'AlbumAssetsAdded'>) {
    if ((await this.enabledWorkflows(WorkflowTrigger.AssetAddedToAlbum)).size === 0) return;
    // FL-1977: the album's name is what {{album}} fills in
    const album = await this.albumRepository.getById(albumId, { withAssets: false });
    return this.onPhotosTrigger(WorkflowTrigger.AssetAddedToAlbum, assetIds, album && { album: album.albumName });
  }

  @OnEvent({ name: 'PersonNamed' })
  async onPersonNamed({ ownerId, personGroupId }: ArgOf<'PersonNamed'>) {
    // once for each photo of the person, a page at a time, as a change to a person runs AssetChanged
    const workflows = (await this.enabledWorkflows(WorkflowTrigger.PersonNamed)).get(ownerId) ?? [];
    if (workflows.length === 0) return;
    // FL-1977: {{person}} is who was just named, not everybody in the photo; a hidden person's name is never filled in
    const person = await this.personRepository.getByGroupId({ ownerId, personGroupId });
    const values = { person: person && !person.isHidden ? person.name : '' };
    let after: string | undefined;
    while (true) {
      const ids = await this.personRepository.getAssetIdsForPeople(ownerId, [personGroupId], { after, limit: 500 });
      await this.jobRepository.queueAll(ids.flatMap((assetId) => this.assetTriggerJobs(workflows, assetId, values)));
      if (ids.length < 500) return;
      after = ids.at(-1);
    }
  }

  @OnEvent({ name: 'AssetTag' })
  async onAssetTagged({ assetId, userId }: ArgOf<'AssetTag'>): Promise<void> {
    await this.dispatchAssetTrigger({ userId, assetId, trigger: WorkflowTrigger.AssetTagged });
    await this.dispatchAssetTrigger({ userId, assetId, trigger: WorkflowTrigger.AssetChanged });
  }

  private async dispatchAssetTrigger({ userId, assetId, trigger }: AssetTriggerDispatch): Promise<void> {
    const matching = (await this.enabledWorkflows(trigger)).get(userId) ?? [];
    if (matching.length === 0) {
      return;
    }
    await this.jobRepository.queueAll(this.assetTriggerJobs(matching, assetId));
  }

  private assetTriggerJobs(
    workflows: Awaited<ReturnType<WorkflowRepository['search']>>,
    assetId: string,
    values?: Record<string, string>,
  ): JobItem[] {
    const inherited = inheritWorkflowCausation({}).causation;
    const chain = inherited?.length ? inherited : [`chain:${crypto.randomUUID()}`];
    const priorEntries = inherited ?? [];
    return workflows
      .filter((workflow) => !priorEntries.includes(`${workflow.id}:${assetId}`))
      .map((workflow) => ({
        name: JobName.WorkflowAssetTrigger,
        data: {
          workflowId: workflow.id,
          assetId,
          runId: crypto.randomUUID(),
          executionId: crypto.randomUUID(),
          causation: [...chain, `${workflow.id}:${assetId}`],
          ...(values && { values }),
          definitionSha256: workflowDefinitionHash(
            workflow.definition ?? definitionFromSteps(workflow.trigger, workflow.steps ?? []),
          ),
        },
      }));
  }

  /**
   * FL-179: completed steps are kept long enough for a stalled job to be replayed, then forgotten
   * as part of the nightly database cleanup. A failure waits for the next night.
   */
  @OnEvent({ name: 'NightlyDatabaseCleanup' })
  async onNightlyDatabaseCleanup() {
    try {
      const before = new Date(Date.now() - WORKFLOW_RUN_STEP_RETENTION_DAYS * 24 * 60 * 60 * 1000);
      const deleted = await this.workflowRepository.deleteCompletedStepsBefore(before);
      if (deleted > 0) {
        this.logger.debug(`Forgot ${deleted} completed workflow steps no replay can need`);
      }
      // FL-1976: finished paused runs are kept as long, for a replay of the job that paused
      await this.workflowRepository.deleteFinishedWaitsBefore(before);
    } catch (error: any) {
      this.logger.warn(`Workflow step cleanup deferred: ${error}`);
    }
  }

  @OnJob({ name: JobName.WorkflowAssetTrigger, queue: QueueName.Workflow })
  handleAssetTrigger(job: JobOf<JobName.WorkflowAssetTrigger>, batchContext?: BatchRunContext) {
    const targetAssetId = job.assetId;
    const causationChain = job.causation ?? [
      `chain:${job.runId ?? job.executionId ?? crypto.randomUUID()}`,
      `${job.workflowId}:${targetAssetId}`,
    ];

    return workflowCausation.run(causationChain, () =>
      this.executeWorkflowJob<WorkflowType.AssetV1>(
        job,
        [targetAssetId],
        (eventType) => {
          if (eventType !== WorkflowType.AssetV1) {
            return;
          }

          const assetService = BaseService.create(AssetService, this);
          return {
            read: async () => {
              const assetRow = await this.workflowRepository.getForAssetV1(targetAssetId);
              // Bridge ISO string timestamps returned by Kysely jsonObjectFrom to the SDK AssetV1 type.
              return {
                data: { asset: assetRow } as unknown as WorkflowEventData<typeof eventType>,
                authUserId: assetRow.ownerId,
                entityId: assetRow.id,
              };
            },
            write: async (auth, changes) => {
              const updatedAsset = changes.asset;
              if (!updatedAsset) {
                return;
              }

              await assetService.update(auth, targetAssetId, {
                isFavorite: updatedAsset.isFavorite,
                visibility: updatedAsset.visibility,
                dateTimeOriginal: updatedAsset.exifInfo?.dateTimeOriginal ?? undefined,
                longitude: updatedAsset.exifInfo?.longitude ?? undefined,
                latitude: updatedAsset.exifInfo?.latitude ?? undefined,
                description: updatedAsset.exifInfo?.description ?? undefined,
                rating: updatedAsset.exifInfo?.rating,
              });
            },
          } satisfies WorkflowExecutionAdapter<typeof eventType>;
        },
        batchContext,
      ),
    );
  }

  /**
   * FL-819: a Frameleaf event reached its owner. Each of the owner's enabled workflows that start on it
   * gets one run, whose ids come from the workflow and the occurrence: a second report of the same
   * occurrence queues nothing new. Only an administrator's workflows run on events (they decide what
   * leaves the server), and nothing runs while a photo the event is about is Locked, hidden or
   * sensitive.
   */
  @OnJob({ name: JobName.WorkflowEventDispatch, queue: QueueName.Workflow })
  async handleEventDispatch({ event }: JobOf<JobName.WorkflowEventDispatch>): Promise<JobStatus> {
    if (!(await this.mayRunOnEvent(event))) {
      return JobStatus.Skipped;
    }
    const workflows = await this.workflowRepository.search({
      userId: event.ownerId,
      trigger: event.trigger,
      enabled: true,
    });
    await this.jobRepository.queueAll(
      workflows.map((workflow) => ({
        name: JobName.WorkflowEventTrigger,
        data: {
          workflowId: workflow.id,
          event,
          ...eventRunIds(workflow.id, event.deliveryId),
          definitionSha256: workflowDefinitionHash(
            workflow.definition ?? definitionFromSteps(workflow.trigger, workflow.steps ?? []),
          ),
        },
      })),
    );
    return JobStatus.Success;
  }

  /** The owner is still an administrator and no photo the event is about is private. */
  private async mayRunOnEvent(event: FrameleafEventOccurrence): Promise<boolean> {
    const owner = await this.userRepository.get(event.ownerId, {});
    if (!owner?.isAdmin) {
      return false;
    }
    for (const assetId of event.privacyAssetIds ?? []) {
      if (!(await this.workflowRepository.isWorkflowEligible(assetId, { requireEnrichment: false }))) {
        return false;
      }
    }
    return true;
  }

  /**
   * FL-819: one workflow run for one Frameleaf event. Its steps can only send the event on (the webhook
   * step); they change nothing in the library. Like a run for a photo, a failed step gets one automatic
   * retry from that step, and a replay of an interrupted run skips the steps it completed.
   */
  @OnJob({ name: JobName.WorkflowEventTrigger, queue: QueueName.Workflow })
  async handleEventTrigger(job: JobOf<JobName.WorkflowEventTrigger>): Promise<JobStatus | undefined> {
    const { workflowId, event, runId, executionId } = job;
    const attempt = job.attempt ?? 0;
    const workflow = await this.workflowRepository.getForWorkflowRun(workflowId);
    if (!workflow || workflow.ownerId !== event.ownerId || workflow.trigger !== event.trigger) {
      return JobStatus.Skipped;
    }
    const definition = definitionOf(workflow);
    const definitionHash = workflowDefinitionHash(definition);
    if (definition.trigger !== event.trigger || (job.definitionSha256 && job.definitionSha256 !== definitionHash)) {
      return JobStatus.Skipped;
    }
    if (!(await this.mayRunOnEvent(event))) {
      return JobStatus.Skipped;
    }

    type RunLogEntry = Omit<WorkflowRunLog, 'workflowId' | 'runId' | 'attempt' | 'triggerDataId'>;
    const record = async (entry: RunLogEntry) => {
      if (!workflow.logging) {
        return;
      }
      try {
        await this.workflowRepository.log({ ...entry, workflowId, runId, attempt });
      } catch (error: any) {
        this.logger.error(`Unable to save the ${entry.result} result of workflow ${workflowId} run ${runId}: ${error}`);
      }
    };

    const problem = await this.getRunProblem(workflow);
    if (problem) {
      this.logger.warn(`Workflow ${workflowId} was not run: ${problem}`);
      await record({ result: WorkflowResult.Error, errorCode: WorkflowRunErrorCode.Unsupported, error: problem });
      return JobStatus.Skipped;
    }

    let steps = workflow.steps;
    if (job.fromStepId) {
      const index = steps.findIndex((step) => step.id === job.fromStepId);
      if (index === -1) {
        return JobStatus.Skipped;
      }
      steps = steps.slice(index);
    }

    const completedSteps = await this.workflowRepository.getCompletedSteps(executionId);
    const { server } = await this.getConfig({ withCache: true });
    const data = toEventPayload(event);
    let replayed = false;
    let haltedStepId: string | undefined;
    for (const step of steps) {
      const completed = completedSteps.get(step.id);
      if (completed) {
        replayed = true;
        if (completed.halted) {
          haltedStepId = step.id;
          break;
        }
        continue;
      }
      // paused, deleted or edited since the run was queued: it is not this workflow any more
      const live = await this.workflowRepository.getForWorkflowRun(workflowId);
      if (!live || workflowDefinitionHash(definitionOf(live)) !== definitionHash) {
        return JobStatus.Skipped;
      }
      if (step.methodName.startsWith('noop')) {
        continue;
      }
      const definitionStep = workflowActions(definition.steps).find((item) => item.id === step.id);
      try {
        const payload: WorkflowEventPayload<WorkflowType.EventV1> = {
          trigger: workflow.trigger,
          type: WorkflowType.EventV1,
          config: step.config ?? {},
          workflow: { id: workflowId, authToken: this.sign(workflow.ownerId), stepId: step.id },
          data,
        };
        const context: HostContext = {
          allowedHosts: step.allowedHosts,
          causation: [],
          event: { deliveryId: event.deliveryId, allowHomeNetwork: server.automationsLocalNetwork },
        };
        const result = await this.pluginRepository.callMethod<WorkflowResponse<WorkflowType.EventV1>>(
          {
            pluginKey: this.getPluginKey({ id: step.pluginId, hostFunctions: step.hostFunctions }),
            methodName: step.methodName,
          },
          payload,
          context,
        );
        const halts = !(result?.workflow?.continue ?? true);
        await this.workflowRepository.completeStep({ executionId, workflowId, stepId: step.id, halted: halts });
        if (halts) {
          haltedStepId = step.id;
          break;
        }
      } catch (error) {
        const message = redactRunError(error instanceof Error ? error.message : String(error), {
          config: step.config ?? null,
          stepExtra: definitionStep?.extra ?? null,
          workflowExtra: definition.extra ?? null,
        });
        this.logger.warn(`Workflow ${workflowId} run ${runId} (attempt ${attempt}) failed: ${message}`);
        await record({
          result: WorkflowResult.Error,
          workflowStepId: step.id,
          errorCode: WorkflowRunErrorCode.StepFailed,
          error: message,
        });
        if (attempt === 0) {
          try {
            await this.jobRepository.queue({
              name: JobName.WorkflowEventTrigger,
              data: {
                ...job,
                attempt: 1,
                fromStepId: step.id,
                definitionSha256: definitionHash,
                executionId: getAutomaticRetryExecutionId(executionId),
              },
            });
          } catch (queueError: any) {
            this.logger.error(
              `Unable to queue the automatic retry of workflow ${workflowId} run ${runId}: ${queueError}`,
            );
          }
        }
        return JobStatus.Failed;
      }
    }

    if (replayed && workflow.logging && (await this.isRunFinished(workflowId, runId, attempt))) {
      return;
    }
    await record(
      haltedStepId
        ? { result: WorkflowResult.Halted, workflowStepId: haltedStepId }
        : { result: WorkflowResult.Completed },
    );
  }

  /**
   * Why a stored workflow cannot run completely on this server right now, if it cannot (FL-82).
   *
   * Every step of the definition must be provided by an enabled plugin, fit the trigger and have
   * valid parameters, and every enabled step must be present as a runnable step. A plugin upgrade
   * that drops a method deletes its runnable steps; without this check the rest of the workflow
   * would run without them — an action without the filter meant to limit it.
   */
  private async getRunProblem(workflow: RunnableWorkflow): Promise<string | undefined> {
    const methods = await this.pluginRepository.getForValidation();
    const definition =
      workflow.definition ??
      definitionFromSteps(
        workflow.trigger,
        workflow.steps.map((step) => ({ ...step, enabled: true })),
      );
    const [issue] = workflowIssues(definition, methods, { values: false });
    if (issue) {
      return issue.message;
    }
    const expected = workflowActions(definition.steps)
      .filter((step) => step.enabled)
      .map((step) => step.id);
    const runnable = workflow.steps.map((step) => step.id);
    if (expected.length !== runnable.length || expected.some((id, index) => id !== runnable[index])) {
      return 'Some steps are not ready to run. Open this workflow and save it again.';
    }
  }

  /**
   * Central choke point for every workflow trigger handler. Any new
   * `WorkflowTrigger` value with an `@OnJob` handler MUST route through here,
   * passing the set of asset ids whose data will be exposed to the plugin.
   * The privacy gate (`isWorkflowEligible`) runs once per asset before any
   * read/write callback is invoked, so individual handlers can't forget it.
   *
   * A run is one durable job. A failed step gets one automatic retry, starting at that step (the
   * steps before it already applied), then only manual retries. Pausing or deleting the workflow
   * cancels runs that have not started, including a pending retry; a step already running finishes.
   * Once a step has run, the job never throws (FL-169), so "Retry failed" cannot replay applied steps.
   *
   * FL-179: a job whose worker stopped is replayed with the same data. Each completed step is recorded
   * under the job's `executionId`, outside the job data, and a replay skips the recorded steps (and
   * stops where a recorded step stopped the run). An automatic or manual retry is a newly queued job
   * with its own `executionId`: a manual retry from run history runs every step again.
   *
   * FL-179: a failed job is not kept (JOBS_NOT_RETRIED), so a run that fails before its first step
   * is recorded in run history as an error, where Retry runs it again.
   */
  private async executeWorkflowJob<T extends WorkflowType>(
    job: JobOf<JobName.WorkflowAssetTrigger>,
    assetIds: string[],
    resolveAdapter: (type: T) => WorkflowExecutionAdapter<T> | undefined,
    batchContext?: BatchRunContext,
  ): Promise<JobStatus | undefined> {
    const runContext = { ...job, runId: job.runId ?? crypto.randomUUID() };
    const failureMeta: { logging?: boolean; definition?: unknown; held?: boolean } = {};
    try {
      return await this.executeRun(runContext, assetIds, resolveAdapter, failureMeta, batchContext);
    } catch (error) {
      await this.recordRunFailure(runContext, error, failureMeta);
      throw error;
    } finally {
      if (job.resume && !failureMeta.held) {
        await this.workflowRepository
          .finishWait(job.resume.waitId)
          .catch((error) => this.logger.warn(`Unable to finish paused run ${job.resume?.waitId}: ${error}`));
      }
    }
  }

  private async recordRunFailure(
    job: JobOf<JobName.WorkflowAssetTrigger> & { runId: string },
    error: unknown,
    known: { logging?: boolean; definition?: unknown },
  ) {
    if (known.logging === false) {
      return;
    }
    try {
      await this.workflowRepository.log({
        workflowId: job.workflowId,
        runId: job.runId,
        attempt: job.attempt ?? 0,
        triggerDataId: job.assetId,
        result: WorkflowResult.Error,
        errorCode: null,
        // every step's parameters and every extra field can hold a credential
        error: redactRunError(error instanceof Error ? error.message : String(error), known.definition ?? null),
      });
    } catch (logError: any) {
      this.logger.error(
        `Unable to record the failure of workflow ${job.workflowId} run ${job.runId}: ${logError}`,
        logError?.stack,
      );
    }
  }

  private async executeRun<T extends WorkflowType>(
    job: JobOf<JobName.WorkflowAssetTrigger> & { runId: string },
    assetIds: string[],
    getHandler: (type: T) => WorkflowExecutionAdapter<T> | undefined,
    known: { logging?: boolean; definition?: unknown; held?: boolean },
    batchContext?: BatchRunContext,
  ): Promise<JobStatus | undefined> {
    const { workflowId, assetId } = job;
    // FL-1970: only the photos of a one-time run on the library (and a manual retry of one) run while the
    // workflow is off, not those of a scheduled run; the run must still be active (`isBatchActive`, below)
    const includeOff = !!job.runsWhileOff;
    const { runId, executionId } = job;
    const attempt = job.attempt ?? 0;
    // FL-179: the steps an earlier run of this same job completed before its worker stopped
    const completedSteps = executionId
      ? await this.workflowRepository.getCompletedSteps(executionId)
      : new Map<string, { halted: boolean }>();
    // FL-2192: the photo already matched "Which photos" and its run goes on (after a block it stopped at, a
    // failed step or a worker that stopped). The run's own steps and the passing of time can change what that
    // condition sees, so it is not asked again; a run that cannot go on says so in run history.
    let started = !!(job.resume || job.fromStepId || job.manual || completedSteps.size > 0);
    const skipStarted = async (workflow: Pick<RunnableWorkflow, 'logging'> | undefined, reason: string) => {
      if (!started) return;
      this.logger.warn(`Workflow ${workflowId} run ${runId} (attempt ${attempt}) was not finished: ${reason}`);
      if (!workflow?.logging) return;
      try {
        await this.workflowRepository.log({
          workflowId,
          runId,
          attempt,
          triggerDataId: assetId,
          result: WorkflowResult.Error,
          errorCode: WorkflowRunErrorCode.Unsupported,
          error: reason,
        });
      } catch (error) {
        this.logger.error(`Unable to save why workflow ${workflowId} run ${runId} was not finished: ${error}`);
      }
    };
    const stopped = 'The automation was turned off or changed, so this run was not finished.';
    const workflow = await this.workflowRepository.getForWorkflowRun(workflowId, { includeOff });
    if (!workflow) {
      if (job.resume) {
        // FL-1976: hold resumed waits when the workflow was turned off in the meantime.
        await this.workflowRepository.holdWait(job.resume.waitId);
        known.held = true;
      } else if (started) {
        const disabledWorkflow = await this.workflowRepository.getForWorkflowRun(workflowId, { includeOff: true });
        await skipStarted(disabledWorkflow, stopped);
      }
      return undefined;
    }
    known.logging = workflow.logging;
    // FL-819: a workflow now on a Frameleaf event never runs for a photo (an old retry, or one queued
    // before the edit): its webhook would get photo data without the event's delivery rules
    if (isFrameleafEventTrigger(workflow.trigger) || isFrameleafEventTrigger(definitionOf(workflow).trigger)) {
      await skipStarted(workflow, stopped);
      return JobStatus.Skipped;
    }
    if (
      job.definitionSha256 &&
      !job.fromStepId &&
      !isWorkflowDefinition(definitionOf(workflow), job.definitionSha256)
    ) {
      await skipStarted(workflow, stopped);
      return JobStatus.Skipped;
    }
    if (job.batchId && !(await this.workflowRepository.isBatchActive(job.batchId))) return JobStatus.Skipped;
    // FL-1970: claimed only once the job is going ahead: a claim kept by a job skipped for an edit or a
    // stopped run would keep the photo from ever running
    const chainId = job.causation?.find((entry) => entry.startsWith('chain:'))?.slice(6);
    if (chainId && !(await this.workflowRepository.claimCausation(chainId, workflowId, assetId, job.runId)))
      return JobStatus.Skipped;
    const condition = job.source ?? definitionOf(workflow).source;
    let preparedSource:
      | { source: import('src/utils/workflow-source.js').WorkflowSource; embedding?: string; embeddingKey?: string }
      | undefined;
    // unless the owner changed the condition while the photo waited (a run paused before its hash was kept cannot
    // tell, and is asked again)
    const sourceSha256 = workflowDefinitionHash(definitionOf(workflow).source ?? null);
    const accepted = started && (!job.resume || job.sourceSha256 === sourceSha256);
    const unmatched = 'The automation no longer runs for this photo, so this run was not finished.';
    // the match is kept, but the owner must still have access to the albums and photo the condition names
    const keepsAccess = async () => {
      if (!condition || !accepted) return true;
      try {
        const source = resolveWorkflowSource(condition, new Date());
        await BaseService.create(WorkflowService, this).validateSource(source, workflow.ownerId);
        return true;
      } catch (error) {
        if (!(error instanceof BadRequestException)) throw error;
        await skipStarted(workflow, unmatched);
        return false;
      }
    };
    if (!(await keepsAccess())) return JobStatus.Skipped;
    if (condition && !accepted) {
      const prepared = job.source
        ? {
            source: resolveWorkflowSource(job.source, new Date()),
            embedding: job.embedding,
            embeddingKey: job.embeddingKey,
          }
        : await BaseService.create(WorkflowService, this).prepareSource(condition, new Date(), workflow.ownerId);
      preparedSource = prepared;
      if (
        !(await this.workflowRepository.matchesSource(workflow.ownerId, assetId, prepared.source, prepared.embedding))
      ) {
        await skipStarted(workflow, unmatched);
        return JobStatus.Skipped;
      }
    }

    const { machineLearning } = await this.getConfig({ withCache: true });
    // Match `onAssetMetadataExtracted` — either NSFW OR description can flag NSFW.
    const requireEnrichment = isSensitiveAnalysisEnabled(machineLearning);
    const unusable = 'Automations can no longer use this photo, so this run was not finished.';
    for (const id of assetIds) {
      if (!(await this.workflowRepository.isWorkflowEligible(id, { requireEnrichment }))) {
        await skipStarted(workflow, unusable);
        return JobStatus.Skipped;
      }
    }

    // FL-1975: the path the photo took at each block, kept with what the run records
    let runPath: WorkflowRunLog['path'] = null;
    type RunLogEntry = Omit<WorkflowRunLog, 'workflowId' | 'runId' | 'attempt' | 'triggerDataId' | 'path'>;
    const log = async (entry: RunLogEntry) => {
      if (workflow.logging) {
        await this.workflowRepository.log({
          ...entry,
          workflowId,
          runId,
          attempt,
          triggerDataId: assetId,
          path: runPath,
        });
      }
    };
    // FL-169: once a step has run, its changes are applied while the job's data still starts the run
    // over. From then on nothing may throw out of the job: a thrown error records it as failed, and
    // "Retry failed" in the Job manager would run the applied steps again. Run history written after
    // that point is therefore logged, not rethrown, when it cannot be saved.
    const record = async (entry: RunLogEntry) => {
      try {
        await log(entry);
      } catch (error: any) {
        this.logger.error(
          `Unable to save the ${entry.result} result of workflow ${workflowId} run ${runId} (attempt ${attempt}): ${error}`,
          error?.stack,
        );
      }
    };

    const problem = await this.getRunProblem(workflow);
    if (problem) {
      this.logger.warn(`Workflow ${workflowId} was not run: ${problem}`);
      await log({ result: WorkflowResult.Error, errorCode: WorkflowRunErrorCode.Unsupported, error: problem });
      return JobStatus.Skipped;
    }

    // Track only configuration this run successfully persisted. Reloading the latest definition here
    // would also trust an owner's intervening edit and could skip a newly restrictive filter.
    const expectedDefinition = structuredClone(definitionOf(workflow));
    known.definition = expectedDefinition;
    // FL-2008: which path the photo takes is decided when it gets to the block, so a block after an action
    // sees what that action changed. Each condition is checked like the source; a "looks like" one
    // prepares its embedding once for the run (once for the whole batch in a run on the library).
    const workflowService = BaseService.create(WorkflowService, this);
    const branchSnapshotAt = batchContext?.snapshotAt ?? new Date();
    const preparedBranches = batchContext?.preparedBranches ?? new Map<string, Promise<PreparedBranchSource>>();
    const matchesPath = async (pathSource: Parameters<WorkflowService['prepareSource']>[0]) => {
      const cacheKey = JSON.stringify(pathSource);
      let preparing = preparedBranches.get(cacheKey);
      if (!preparing) {
        preparing = workflowService.prepareSource(pathSource, branchSnapshotAt, workflow.ownerId);
        preparedBranches.set(cacheKey, preparing);
        preparing.catch(() => preparedBranches.delete(cacheKey));
      }
      const prepared = await preparing;
      return this.workflowRepository.matchesSource(workflow.ownerId, assetId, prepared.source, prepared.embedding);
    };
    const rows = new Map(workflow.steps.map((step) => [step.id, step]));
    // a step that is turned off has no row, and is left out with what guards it
    const runnable = (items: WorkflowPendingItem[]) =>
      items.filter(({ item }) => item.type === 'block' || rows.has(item.step.id));
    // a block's id is any text its owner's file gave it; retries and completed steps are kept by uuid
    const itemId = (item: WorkflowPlanItem) =>
      item.type === 'block' ? uuidFromText(`block:${item.block.id}`) : item.step.id;

    // FL-2008: a path once taken is kept, though the steps on it may change what its condition sees: a
    // retry (FL-1977) and a resumed run bring theirs, and a replay finds its own among its completed steps.
    // The automatic retry of a library run brings none, but the attempt before it ran under the run's id.
    const taken: WorkflowTakenPaths = new Map(job.path?.map(({ blockId, pathId }) => [blockId, pathId]));
    const earlierSteps =
      job.batchId && job.fromStepId ? await this.workflowRepository.getCompletedSteps(runId) : undefined;
    for (const block of workflowBlocks(expectedDefinition.steps)) {
      if (!isPathBlock(block)) continue;
      for (const pathId of [...block.paths.map(({ id }) => id), null]) {
        const choice = pathChoiceId(block.id, pathId);
        if (completedSteps.has(choice) || earlierSteps?.has(choice)) taken.set(block.id, pathId);
      }
    }

    let pending = runnable(planWorkflowItems(expectedDefinition.steps).map((item) => ({ item, afterFailure: false })));
    // what a retry leaves out; the values remembered there are remembered again
    let skipped: WorkflowPlanItem[] = [];
    // everything the photo passed before it carries on here
    let passed: WorkflowPlanItem[] = [];
    if (job.fromStepId) {
      if (!job.definitionSha256 || !isWorkflowDefinition(expectedDefinition, job.definitionSha256)) {
        await log({
          result: WorkflowResult.Error,
          errorCode: WorkflowRunErrorCode.Unsupported,
          error: 'The workflow changed before its retry, so the retry was not run.',
        });
        return JobStatus.Skipped;
      }
      const start = resumeWorkflowItems(
        expectedDefinition.steps,
        taken,
        (item) => (item.type === 'block' || rows.has(item.step.id)) && itemId(item) === job.fromStepId,
      );
      if (!start) {
        await log({
          result: WorkflowResult.Error,
          errorCode: WorkflowRunErrorCode.Unsupported,
          error: 'The photo no longer takes the path its failed step was on, so the retry was not run.',
        });
        return JobStatus.Skipped;
      }
      skipped = passed = start.skipped;
      pending = runnable(start.pending);
      runPath = start.path.length > 0 ? start.path : null;
    }
    if (job.resume) {
      // FL-1976: carrying on after the block the run stopped at; an edit that removed it ends the run
      const { blockId } = job.resume;
      const start = resumeWorkflowItems(
        expectedDefinition.steps,
        taken,
        (item) => item.type === 'block' && item.block.id === blockId,
        blockId,
      );
      if (!start) {
        await log({
          result: WorkflowResult.Error,
          errorCode: WorkflowRunErrorCode.Unsupported,
          error: 'The automation changed while this photo was waiting, so it was not finished.',
        });
        return JobStatus.Skipped;
      }
      pending = runnable(start.pending.slice(1));
      runPath = start.path.length > 0 ? start.path : null;
      passed = [...start.skipped, start.pending[0]!.item];
    }
    // FL-2192: the last question the photo passed was not answered yes, and no If / otherwise on the answer has
    // heard that yet: until one does, nothing the question guards may run
    const question = passed.findLast(
      (item) => item.type === 'block' && (item.block.kind === 'ask' || isAnswerSplit(item.block)),
    );
    let refused = question?.type === 'block' && question.block.kind === 'ask' && ownerAnswer(job.values) !== 'yes';

    const type = resolveWorkflowEventType<T>(workflow.steps);
    const adapter = getHandler(type);
    if (!adapter) {
      this.logger.error(`Misconfigured workflow ${workflowId}: no handler for type ${type}`);
      return undefined;
    }

    const { read, write } = adapter;
    const initialSnapshot = await read(type);
    if (workflow.ownerId && initialSnapshot.authUserId !== workflow.ownerId) {
      await skipStarted(workflow, unusable);
      return JobStatus.Skipped;
    }
    let data = initialSnapshot.data;

    let haltedStepId: string | undefined;
    // set when this is a replay that skipped a step an earlier run of the job completed
    let replayed = false;
    const canContinue = async () => {
      await workflowOwnership.getStore()?.();
      const live = await this.workflowRepository.getForWorkflowRun(workflowId, { includeOff });
      if (!live || workflowDefinitionHash(definitionOf(live)) !== workflowDefinitionHash(expectedDefinition)) {
        await skipStarted(workflow, stopped);
        return false;
      }
      if (job.batchId && !(await this.workflowRepository.isBatchActive(job.batchId))) return false;
      // the privacy gate runs before every write; "Which photos" was checked as the photo started (FL-1975)
      if (!(await this.workflowRepository.isWorkflowEligible(assetId, { requireEnrichment }))) {
        await skipStarted(workflow, unusable);
        return false;
      }
      if (preparedSource)
        await workflowService.validateSource(preparedSource.source, workflow.ownerId, preparedSource.embeddingKey);
      return keepsAccess();
    };
    // FL-1977: the values this run knows, filled in wherever a later step's settings say {{name}}
    // an automation without blocks is left alone: text it sends may use {{ }} for its own ends
    const usesValues = workflowBlocks(expectedDefinition.steps).length > 0;
    const usedValues = new Set(
      usesValues
        ? [
            ...workflowActions(expectedDefinition.steps).flatMap((step) => valueNamesUsed(step.config)),
            ...workflowBlocks(expectedDefinition.steps).flatMap((block) => valueNamesUsed(block.config?.value)),
          ]
        : [],
    );
    let values: Record<string, string> = {};
    if (usedValues.size > 0) {
      const people =
        usedValues.has('people') || usedValues.has('person')
          ? await this.workflowRepository.getPersonNames(assetId)
          : [];
      const photo = (data as { asset?: Parameters<typeof builtInValues>[0] }).asset ?? {};
      values = { ...builtInValues(photo, people), ...job.values };
      for (const item of skipped) {
        const block = item.type === 'block' ? item.block : undefined;
        if (block?.kind === 'setVar' && typeof block.config?.name === 'string' && !(block.config.name in values)) {
          values[block.config.name] = fillValues(String(block.config.value ?? ''), values);
        }
      }
      // the person just named is not known to a retry from run history, and the photo has more than one
      if (
        workflow.trigger === WorkflowTrigger.PersonNamed &&
        usedValues.has('person') &&
        job.values?.person === undefined &&
        people.length > 1
      ) {
        await log({
          result: WorkflowResult.Error,
          errorCode: WorkflowRunErrorCode.Unsupported,
          error: 'This run did not start with a person being named, so {{person}} could be anybody in the photo.',
        });
        return JobStatus.Skipped;
      }
      // a retry from run history, a library run or Run another automation has no album the photo was just added to
      if (usedValues.has('album') && values.album === undefined) {
        await log({
          result: WorkflowResult.Error,
          errorCode: WorkflowRunErrorCode.Unsupported,
          error: 'This run did not start with a photo added to an album, so {{album}} has nothing to fill in.',
        });
        return JobStatus.Skipped;
      }
    }

    // The automatic retry of a failed step: once, from `fromStepId`, down the same path.
    const queueRetry = async (fromStepId: string) => {
      try {
        if (job.batchId) await this.workflowRepository.retryBatchItem(job.batchId, runId, fromStepId);
        else
          await this.jobRepository.queue({
            name: JobName.WorkflowAssetTrigger,
            data: {
              workflowId,
              assetId,
              runId,
              causation: job.causation ?? workflowCausation.getStore(),
              ...preparedSource,
              attempt: 1,
              fromStepId,
              ...(runPath && { path: runPath }),
              ...(Object.keys(job.values ?? {}).length > 0 && { values: job.values }),
              definitionSha256: workflowDefinitionHash(expectedDefinition),
              // FL-179: a replay of this run queues the same retry, not a second one
              executionId: executionId ? getAutomaticRetryExecutionId(executionId) : crypto.randomUUID(),
            },
          });
      } catch (queueError: any) {
        // Without its automatic retry the run stays failed; the owner can retry it from run history.
        this.logger.error(
          `Unable to queue the automatic retry of workflow ${workflowId} run ${runId} from step ${fromStepId}: ${queueError}`,
          queueError?.stack,
        );
      }
    };

    run: while (pending.length > 0) {
      const { item, afterFailure } = pending.shift()!;
      if (refused) {
        // a condition only chooses the way to the next step, and a remembered value stays inside the run
        if (item.type !== 'block' || !(isPathBlock(item.block) || item.block.kind === 'setVar')) break;
        if (isAnswerSplit(item.block)) refused = false;
      }
      if (!(await canContinue())) return JobStatus.Skipped;

      if (item.type === 'block') {
        const { block } = item;
        // FL-1976: set for a block the run stops at
        const reason = pauseKind(block.kind);
        try {
          if (isPathBlock(block)) {
            let chosen = takenPath(block, taken);
            if (chosen === undefined) {
              chosen = await choosePath(block, matchesPath, ownerAnswer(job.values));
              // kept before a step on the path can run, for a replay of this job
              if (executionId) {
                const stepId = pathChoiceId(block.id, chosen?.id ?? null);
                await this.workflowRepository.completeStep({ executionId, workflowId, stepId, halted: false });
              }
            }
            runPath = [...(runPath ?? []), { blockId: block.id, pathId: chosen?.id ?? null }];
            const steps = planWorkflowItems(chosen?.steps ?? []);
            pending.unshift(...runnable(steps.map((step) => ({ item: step, afterFailure }))));
          } else if (block.kind === 'setVar' && typeof block.config?.name === 'string') {
            values = { ...values, [block.config.name]: fillValues(String(block.config.value ?? ''), values) };
            job.values = { ...job.values, [block.config.name]: values[block.config.name]! };
          } else if (reason) {
            const config = block.config ?? {};
            const row = {
              id: uuidFromText(`${executionId ?? runId}:${block.id}`),
              workflowId,
              ownerId: initialSnapshot.authUserId,
              assetId,
              runId,
              stepId: block.id,
              reason,
              resumeAt: null as Date | null,
              state: {
                // what the run carries on as. A run on the library does not hold its place: the photo
                // has passed through it, and carries on only while the automation is on. Its photo is
                // checked against "Which photos" again only when the owner changed that meanwhile.
                job: {
                  workflowId,
                  assetId,
                  runId,
                  attempt,
                  causation: job.causation ?? workflowCausation.getStore(),
                  path: runPath ?? [],
                  sourceSha256,
                  ...(Object.keys(job.values ?? {}).length > 0 && { values: job.values }),
                },
                ...(reason === 'ask' && {
                  timeoutAnswer: config.onTimeout === 'continue' ? ('yes' as const) : ('no' as const),
                }),
              },
            };
            if (reason === 'limit') {
              const turn = await this.workflowRepository.takeLimitTurn(
                row,
                Number(config.count),
                limitWindowMs(config),
                { wait: !batchContext },
              );
              if (turn === 'passed') continue;
              if (turn === 'full' && batchContext) {
                batchContext.paced = true;
                return JobStatus.Skipped;
              }
              return;
            }
            if (reason === 'wait') {
              const { timezone } = await workflowService.capabilities();
              row.resumeAt = waitResumeAt(config, new Date(), timezone);
              await this.workflowRepository.pauseRun(row);
              return;
            }
            row.resumeAt = new Date(Date.now() + (Number(config.days) || 3) * 24 * HOUR_MS);
            if (await this.workflowRepository.pauseRun(row)) {
              await this.askOwner(initialSnapshot.authUserId, workflow, config.by);
            }
            return;
          } else if (block.kind === 'run') {
            const stepId = itemId(item);
            if (!completedSteps.has(stepId)) {
              await this.runAnother(workflow, block.config?.workflowId, job);
              if (executionId) {
                await this.workflowRepository.completeStep({ executionId, workflowId, stepId, halted: false });
              }
            }
          }
        } catch (error) {
          const message = redactRunError(error instanceof Error ? error.message : String(error), expectedDefinition);
          this.logger.warn(`Workflow ${workflowId} run ${runId} (attempt ${attempt}) stopped at a block: ${message}`);
          await record({ result: WorkflowResult.Error, errorCode: WorkflowRunErrorCode.StepFailed, error: message });
          // FL-2008: a condition that could not be checked (its model is away) is tried once more, from here
          if (isPathBlock(block) && attempt === 0 && !job.manual && !afterFailure) await queueRetry(itemId(item));
          return JobStatus.Failed;
        }
        continue;
      }

      const step = rows.get(item.step.id)!;
      const definitionStep = workflowActions(expectedDefinition.steps).find((entry) => entry.id === step.id);
      const completed = completedSteps.get(step.id);
      if (completed) {
        replayed = true;
        this.logger.debug(`Workflow ${workflowId} run ${runId} already completed step ${step.id}; skipping it`);
        if (completed.halted) {
          haltedStepId = step.id;
          break;
        }
        continue;
      }
      if (step.methodName.startsWith('noop')) {
        continue;
      }
      // FL-1977: If a step fails tries the step again this many times before its own path runs
      let failures = 0;
      for (;;) {
        // FL-169: set once the step's changes are written; a later failure in the step must not run it again
        let applied = false;
        let halts = false;
        try {
          // FL-1977: settings with a {{value}} differ per photo, so what a step learns for one is not kept for the next
          const namedByValue = usedValues.size > 0 && valueNamesUsed(step.config).length > 0;
          const payload: WorkflowEventPayload<typeof type> = {
            trigger: workflow.trigger,
            type,
            config: usedValues.size > 0 ? fillValues(step.config ?? {}, values) : (step.config ?? {}),
            workflow: {
              id: workflowId,
              authToken: this.sign(initialSnapshot.authUserId),
              stepId: step.id,
            },
            data,
          };
          const context: HostContext = {
            allowedHosts: step.allowedHosts,
            causation: workflowCausation.getStore(),
            deliveryId: `${runId}:${attempt}:${step.id}`,
          };

          const callStep = () =>
            this.pluginRepository.callMethod<WorkflowResponse<T>>(
              {
                pluginKey: this.getPluginKey({ id: step.pluginId, hostFunctions: step.hostFunctions }),
                methodName: step.methodName,
              },
              payload,
              context,
            );
          const albumName = (payload.config as { albumName?: unknown }).albumName;
          const result = await (namedByValue && typeof albumName === 'string'
            ? this.albumNameLock.acquire(`${initialSnapshot.authUserId}:${albumName}`, callStep)
            : callStep());
          halts = !(result?.workflow?.continue ?? true);
          if (result?.changes) {
            if (!(await canContinue())) return JobStatus.Skipped;
            await write(
              {
                user: {
                  id: initialSnapshot.authUserId,
                },
                hideNsfwAssets: true,
              } as AuthDto,
              result.changes,
            );
          }
          // The step has run and its changes are written. Reading the data back and saving the step's
          // own config can still fail; the automatic retry then resumes after this step.
          applied = true;
          started = true;
          // FL-179: recorded outside the job, so a replay of this job does not run the step again
          if (executionId) {
            await this.workflowRepository.completeStep({ executionId, workflowId, stepId: step.id, halted: halts });
          }
          if (result?.changes) {
            const refreshed = await read(type);
            data = refreshed.data;
          }
          if (result?.config && !namedByValue) {
            if (job.batchId) {
              await this.workflowRepository.updateStepConfig(workflowId, step.id, result.config, {
                batchId: job.batchId,
                expectedHash: workflowDefinitionHash(expectedDefinition),
              });
            } else {
              await this.workflowRepository.updateStepConfig(workflowId, step.id, result.config);
            }
            if (definitionStep) {
              definitionStep.config = structuredClone(result.config);
            }
          }
          if (halts) {
            haltedStepId = step.id;
            break run;
          }
          break;
        } catch (error) {
          if (item.onError && !applied) {
            if (failures < item.onError.retries) {
              failures++;
              continue;
            }
            this.logger.warn(
              `Workflow ${workflowId} run ${runId} step ${step.id} failed ${failures + 1} times; running its failure path: ${error}`,
            );
            runPath = [...(runPath ?? []), { blockId: item.onError.blockId, pathId: item.onError.pathId }];
            pending.unshift(...runnable(item.onError.items.map((next) => ({ item: next, afterFailure: true }))));
            break;
          }
          this.logger.error(`Error executing workflow ${workflowId} run ${runId} (attempt ${attempt}):`, error);

          const message = redactRunError(error instanceof Error ? error.message : String(error), {
            config: step.config ?? null,
            stepExtra: definitionStep?.extra ?? null,
            workflowExtra: expectedDefinition.extra ?? null,
          });
          await record({
            result: WorkflowResult.Error,
            workflowStepId: step.id,
            errorCode: WorkflowRunErrorCode.StepFailed,
            error: message,
          });

          const retryFromStepId = applied ? (halts || !pending[0] ? undefined : itemId(pending[0].item)) : step.id;
          if (attempt === 0 && !job.manual && retryFromStepId && !afterFailure && !pending[0]?.afterFailure) {
            await queueRetry(retryFromStepId);
          }
          return JobStatus.Failed;
        }
      }
    }

    const recordTerminalOutcome = async (entry: RunLogEntry) => {
      if (replayed && workflow.logging && (await this.isRunFinished(workflowId, runId, attempt))) {
        this.logger.debug(`Workflow ${workflowId} run ${runId} was already recorded as ${entry.result}`);
        return;
      }
      await record(entry);
    };

    if (refused) {
      await recordTerminalOutcome({ result: WorkflowResult.Halted });
      return undefined;
    }

    if (haltedStepId) {
      await recordTerminalOutcome({ result: WorkflowResult.Halted, workflowStepId: haltedStepId });
      this.logger.debug(`Workflow ${workflowId} run ${runId} stopped on step ${haltedStepId}`);
      return undefined;
    }

    await recordTerminalOutcome({ result: WorkflowResult.Completed });
    this.logger.debug(`Workflow ${workflowId} run ${runId} executed successfully`);
    return undefined;
  }

  /**
   * FL-1977: Run another automation hands the photo to another of the owner's automations, as its own
   * run on the same causal chain. A chain stops at {@link WORKFLOW_MAX_CHAIN} automations, and one that
   * already ran for this photo in the chain is refused, so automations cannot run each other in a loop.
   * A replay of this job queues the same run (its ids come from this job and the automation it runs).
   */
  private async runAnother(
    workflow: RunnableWorkflow,
    targetId: unknown,
    job: JobOf<JobName.WorkflowAssetTrigger> & { runId: string },
  ) {
    const { assetId } = job;
    const causation = workflowCausation.getStore() ?? job.causation ?? [];
    const ran = causation.filter((entry) => !entry.startsWith('chain:'));
    if (typeof targetId !== 'string' || ran.includes(`${targetId}:${assetId}`)) {
      throw new Error(
        'Run another automation was stopped: that automation already ran for this photo, so the two would run each other without end.',
      );
    }
    if (ran.length >= WORKFLOW_MAX_CHAIN) {
      throw new Error(
        `Run another automation was stopped: ${WORKFLOW_MAX_CHAIN} automations in a row have already run for this photo.`,
      );
    }
    const target = await this.workflowRepository.get(targetId);
    if (!target || target.ownerId !== workflow.ownerId) {
      throw new Error('The automation this one runs was deleted. Open this automation and choose another.');
    }
    if (!target.enabled) {
      // it is paused: there is nothing to run
      return;
    }
    const seed = `${job.executionId ?? job.runId}:${targetId}`;
    await this.jobRepository.queue({
      name: JobName.WorkflowAssetTrigger,
      data: {
        workflowId: targetId,
        assetId,
        runId: uuidFromText(`${seed}:run`),
        executionId: uuidFromText(`${seed}:execution`),
        causation: [...causation, `${targetId}:${assetId}`],
      },
    });
  }

  /**
   * FL-1976: tells the owner a photo waits for their answer. The notification service sends one message
   * an hour for each automation, so a big import is one message, not thousands. A message that cannot be
   * sent (email is not set up) leaves the request in the approvals list.
   * ponytail: the message is English and has no preview of the photo; translate it with the email
   * templates when the approvals list ships
   */
  private async askOwner(ownerId: string, workflow: RunnableWorkflow, by: unknown) {
    const notificationService = BaseService.create(NotificationService, this);
    for (const channel of ['notify', 'email'] as const) {
      if (by !== 'both' && (channel === 'email') !== (by === 'email')) continue;
      try {
        await notificationService.sendAutomationMessage(
          { user: { id: ownerId } } as AuthDto,
          {
            channel,
            workflowId: workflow.id,
            title: `${workflow.name || 'An automation'} is asking first`,
            message: 'Photos are waiting for your answer. Open Automations to say yes or no.',
          },
          { asksFirst: true },
        );
      } catch (error) {
        this.logger.warn(`Unable to ask the owner of workflow ${workflow.id} by ${channel}: ${error}`);
      }
    }
  }

  /** Whether this attempt of the run is already logged as completed or halted; unknown counts as not. */
  private async isRunFinished(workflowId: string, runId: string, attempt: number): Promise<boolean> {
    try {
      const latest = await this.workflowRepository.getLatestRunAttempt(workflowId, runId);
      return (
        !!latest &&
        (latest.attempt ?? 0) === attempt &&
        (latest.result === WorkflowResult.Completed || latest.result === WorkflowResult.Halted)
      );
    } catch (error: any) {
      this.logger.warn(`Unable to read the run history of workflow ${workflowId} run ${runId}: ${error}`);
      return false;
    }
  }
}
