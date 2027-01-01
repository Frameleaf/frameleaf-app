import { FRAMELEAF_EVENT_TRIGGERS, WorkflowTrigger } from '@frameleaf/plugin-sdk';
import { BadRequestException, Injectable } from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type {
  LegacyWorkflowTriggerResponseDto,
  WorkflowApprovalResponseDto,
  WorkflowBatchResponseDto,
  WorkflowCapabilitiesDto,
  WorkflowCreateDto,
  WorkflowDiscoveryResponseDto,
  WorkflowGetLogsDto,
  WorkflowLogEntryDto,
  WorkflowPreviewDto,
  WorkflowPreviewResponseDto,
  WorkflowResponseDto,
  WorkflowSearchDto,
  WorkflowShareResponseDto,
  WorkflowSuggestionResponseDto,
  WorkflowTestRunResponseDto,
  WorkflowUpdateDto,
  WorkflowWaitingResponseDto,
} from 'src/dtos/workflow.dto.js';
import type { WorkflowBatch, WorkflowRepository, WorkflowStepUpsert } from 'src/repositories/workflow.repository.js';
import type {
  WorkflowDefinitionDocument,
  WorkflowDefinitionNode,
} from 'src/schema/tables/workflow-definition.table.js';
import type { WorkflowDefinitionInput, WorkflowMethodDefinition } from 'src/utils/workflow-definition.js';
import type { PreviewAsset } from 'src/utils/workflow-preview.js';
import type { WorkflowSource } from 'src/utils/workflow-source.js';
import { OnEvent } from 'src/decorators.js';
import { mapTemplate } from 'src/dtos/plugin.dto.js';
import { mapWorkflow, mapWorkflowShare } from 'src/dtos/workflow.dto.js';
import {
  FrameleafWorker,
  JobName,
  LegacyWorkflowTriggerSchema,
  Permission,
  UserMetadataKey,
  WorkflowRunErrorCode,
  WorkflowTriggerSchema,
} from 'src/enum.js';
import { BaseService } from 'src/services/base.service.js';
import { getLockedOwnerId } from 'src/utils/locked-visibility.js';
import { findOrFail, isSensitiveAnalysisEnabled, isSmartSearchEnabled } from 'src/utils/misc.js';
import { getPreferences, getPreferencesPartial } from 'src/utils/preferences.js';
import { collectFilterIds } from 'src/utils/search-filter.js';
import { NONSENSE_SEARCH_TEXTS, frameMatchLimit } from 'src/utils/search-relevance.js';
import {
  definitionFromSteps,
  incompleteStepIssues,
  isAnswerSplit,
  isDefinitionBlock,
  isKnownTrigger,
  needsAdvanced,
  resolveDefinitionMethod,
  restoreCredentials,
  toDefinition,
  workflowActions,
  workflowBlocks,
  workflowIssues,
} from 'src/utils/workflow-definition.js';
import { isFrameleafEventTrigger } from 'src/utils/workflow-event.js';
import { getPreviewFilter, isCoreAction, passesPreviewFilter } from 'src/utils/workflow-preview.js';
import { nextWorkflowOccurrence, resolveWorkflowSource, workflowDefinitionHash } from 'src/utils/workflow-source.js';
import {
  asPluginKey,
  getFrameleafEventTriggers,
  getNewerPhotoTriggers,
  getWorkflowTriggers,
  isMethodCompatible,
} from 'src/utils/workflow.js';

/** FL-729: upper bound on assets evaluated locally for built-in preview filters. */
const MAX_PREVIEW_FILTER_ASSETS = 10_000;
/** FL-1970: TTL for cached nonsense-embedding distance bounds per owner and model. */
const NONSENSE_BOUND_TTL_MS = 5 * 60_000;
/** Number of sample asset IDs returned in preview responses. */
const MAX_PREVIEW_SAMPLES = 12;
/** FL-1979: TTL for cached per-user template suggestion counts. */
const SUGGESTION_CACHE_TTL_MS = 6 * 60 * 60_000;
const MAX_SUGGESTIONS_RETURNED = 3;

const BLOCK_KINDS_THAT_WAIT = new Set(['wait', 'ask', 'limit']);

type StoredWorkflow = NonNullable<Awaited<ReturnType<WorkflowRepository['get']>>>;
type SuggestionCacheEntry = { at: number; counts: Map<string, number>; refreshing?: Promise<void> };

const serializeWorkflowBatch = (batch: WorkflowBatch): WorkflowBatchResponseDto => ({
  id: batch.id,
  workflowId: batch.workflowId,
  status: batch.status,
  reason: batch.reason,
  total: batch.total,
  completed: batch.completed,
  skipped: batch.skipped,
  failed: batch.failed,
  error: batch.error,
  createdAt: batch.createdAt.toISOString(),
  updatedAt: batch.updatedAt.toISOString(),
  finishedAt: batch.finishedAt?.toISOString() ?? null,
  snapshotAt: batch.snapshotAt.toISOString(),
});

const extractStoredDefinition = (workflow: StoredWorkflow): WorkflowDefinitionDocument =>
  workflow.definition ?? definitionFromSteps(workflow.trigger, workflow.steps);

const parseWorkflowDefinition = (input: WorkflowDefinitionInput): WorkflowDefinitionDocument => {
  try {
    return toDefinition(input);
  } catch (error) {
    throw new BadRequestException((error as Error).message);
  }
};

const evaluatePreviewSteps = (
  steps: WorkflowDefinitionInput['steps'],
  assets: PreviewAsset[],
): Omit<WorkflowPreviewResponseDto, 'evaluatedAt' | 'issues' | 'actions'> => {
  const partial = assets.length > MAX_PREVIEW_FILTER_ASSETS;
  let surviving = assets.slice(0, MAX_PREVIEW_FILTER_ASSETS);

  const stepResults = steps.map((step) => {
    if (!step.enabled) {
      return { method: step.method, result: 'disabled' as const, remaining: null };
    }
    const filter = getPreviewFilter(step.method, step.config);
    if (filter) {
      surviving = surviving.filter((asset) => passesPreviewFilter(filter, step.config, asset));
      return { method: step.method, result: 'filtered' as const, remaining: surviving.length };
    }
    const outcome = isCoreAction(step.method) ? ('skipped' as const) : ('unchecked' as const);
    return { method: step.method, result: outcome, remaining: surviving.length };
  });

  return {
    count: surviving.length,
    exampleAssetIds: surviving.slice(0, MAX_PREVIEW_SAMPLES).map((item) => item.id),
    partial,
    steps: stepResults,
  };
};

const resolveStoredTrigger = (definition: WorkflowDefinitionDocument): WorkflowTrigger =>
  isKnownTrigger(definition.trigger) ? definition.trigger : WorkflowTrigger.AssetCreate;

const buildRunnableSteps = (
  definition: WorkflowDefinitionDocument,
  methods: WorkflowMethodDefinition[],
): WorkflowStepUpsert[] => {
  const knownTrigger = isKnownTrigger(definition.trigger) ? definition.trigger : undefined;
  return workflowActions(definition.steps).flatMap((step, order) => {
    const resolvedMethod = resolveDefinitionMethod(methods, step.method);
    if (!resolvedMethod || !knownTrigger || !isMethodCompatible(resolvedMethod, knownTrigger)) {
      return [];
    }
    return [
      { id: step.id, order, enabled: step.enabled, config: step.config as any, pluginMethodId: resolvedMethod.id },
    ];
  });
};

const restoreStepCredentials = <T extends WorkflowDefinitionInput['steps'] | unknown[]>(
  nodes: T,
  stored: WorkflowDefinitionDocument,
): T => {
  const storedById = new Map(workflowActions(stored.steps).map((step) => [step.id, step]));
  const consumedIds = new Set<string>();

  const restoreAction = (step: WorkflowDefinitionInput['steps'][number]) => {
    const stepId = typeof step.id === 'string' ? step.id : undefined;
    const previous = stepId && !consumedIds.has(stepId) ? storedById.get(stepId) : undefined;
    if (stepId) {
      consumedIds.add(stepId);
    }

    if (!previous || previous.method !== step.method) {
      return step;
    }

    try {
      return {
        ...step,
        config: restoreCredentials(step.config, previous.config),
        extra:
          step.extra === undefined ? previous.extra : (restoreCredentials(step.extra, previous.extra) ?? undefined),
      };
    } catch (error) {
      throw new BadRequestException((error as Error).message);
    }
  };

  // FL-1975: recursively restore credentials for actions nested inside block paths.
  const restoreTree = (entries: unknown[]): unknown[] =>
    entries.map((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return entry;
      }
      const record = entry as Record<string, unknown>;
      if (typeof record.kind === 'string') {
        if (!Array.isArray(record.paths)) {
          return record;
        }
        return {
          ...record,
          paths: record.paths.map((path) => {
            if (path && typeof path === 'object' && Array.isArray((path as { steps?: unknown }).steps)) {
              return { ...path, steps: restoreTree((path as { steps: unknown[] }).steps) };
            }
            return path;
          }),
        };
      }
      return restoreAction(record as WorkflowDefinitionInput['steps'][number]);
    });

  return restoreTree(nodes) as T;
};

const restoreExtraCredentials = (extra: WorkflowDefinitionInput['extra'], storedExtra: Record<string, unknown>) => {
  try {
    return restoreCredentials(extra ?? null, storedExtra);
  } catch (error) {
    throw new BadRequestException((error as Error).message);
  }
};

const assertEventTriggerAllowed = (auth: AuthDto, definition: WorkflowDefinitionDocument): void => {
  if (isFrameleafEventTrigger(definition.trigger) && !auth.user.isAdmin) {
    throw new BadRequestException('Only an administrator can start a workflow when something happens in Frameleaf');
  }
};

/** FL-2242: an action with a required field left empty is refused, whether the workflow is on or off. */
const assertStepsComplete = (definition: WorkflowDefinitionDocument, methods: WorkflowMethodDefinition[]): void => {
  const [firstIssue] = incompleteStepIssues(definition, methods);
  if (firstIssue) {
    throw new BadRequestException(firstIssue.message);
  }
};

const assertWorkflowEnableable = (
  enabled: boolean,
  definition: WorkflowDefinitionDocument,
  methods: WorkflowMethodDefinition[],
): void => {
  if (!enabled) {
    return;
  }
  const [firstIssue] = workflowIssues(definition, methods);
  if (firstIssue) {
    throw new BadRequestException(`Pause this workflow before saving. ${firstIssue.message}`);
  }
};

/**
 * FL-82: manages workflow definitions, previews, test runs, batches, suggestions, and approvals.
 */
@Injectable()
export class WorkflowService extends BaseService {
  private readonly nonsenseEmbeddingCache = new Map<string, string[]>();
  private readonly nonsenseBoundCache = new Map<string, { at: number; distance: number }>();
  private readonly suggestionCache = new Map<string, SuggestionCacheEntry>();

  async capabilities(): Promise<WorkflowCapabilitiesDto> {
    const { server } = await this.getConfig({ withCache: true });
    return {
      version: 1,
      sourceFilters: true,
      semanticThreshold: true,
      rollingDates: true,
      assetChanged: true,
      schedules: true,
      batchRuns: true,
      timezone: server.timeZone || new Intl.DateTimeFormat().resolvedOptions().timeZone,
    };
  }

  async validateSource(source: WorkflowSource, ownerId: string, embeddingKey?: string): Promise<void> {
    if (embeddingKey) {
      const { machineLearning } = await this.getConfig({ withCache: true });
      const activeKey = await this.machineLearningRepository.clipCacheKey(machineLearning.clip.modelName);
      if (activeKey !== embeddingKey) {
        throw new BadRequestException('The semantic index changed; start a new workflow run');
      }
    }

    const ownerAuth = { user: { id: ownerId }, hideNsfwAssets: true } as AuthDto;
    const albumIds = collectFilterIds(source.filter, 'albumIds');
    if (albumIds.length > 0) {
      await this.requireAccess({ auth: ownerAuth, permission: Permission.AlbumRead, ids: albumIds });
    }
    if (source.semantic?.queryAssetId) {
      await this.requireAccess({
        auth: ownerAuth,
        permission: Permission.AssetRead,
        ids: [source.semantic.queryAssetId],
      });
    }
  }

  async prepareSource(source: WorkflowSource, at: Date, ownerId: string) {
    await this.validateSource(source, ownerId);

    const resolvedSource = resolveWorkflowSource(source, at);
    const { machineLearning } = await this.getConfig({ withCache: true });
    const requireEnrichment = isSensitiveAnalysisEnabled(machineLearning);
    let embedding: string | undefined;
    let embeddingKey: string | undefined;

    if (resolvedSource.semantic) {
      if (!isSmartSearchEnabled(machineLearning)) {
        throw new BadRequestException('Smart search is not enabled');
      }

      const clipRead = await this.machineLearningRepository.captureClipRead();
      embeddingKey = await this.machineLearningRepository.clipCacheKey(machineLearning.clip.modelName);

      if (resolvedSource.semantic.queryAssetId) {
        const referenceAsset = await this.workflowRepository.getForAssetV1(resolvedSource.semantic.queryAssetId);
        const eligible =
          referenceAsset.ownerId === ownerId &&
          (await this.workflowRepository.isWorkflowEligible(referenceAsset.id, { requireEnrichment }));
        if (!eligible) {
          throw new BadRequestException('Reference photo is unavailable');
        }

        embedding = (await this.searchRepository.getEmbedding(referenceAsset.id))?.embedding;
        if (!embedding) {
          throw new BadRequestException('Reference photo has not been indexed');
        }
      } else {
        const destination = await this.selectClipTextDestination();
        embedding = await this.machineLearningRepository.encodeText(destination, resolvedSource.semantic.query!, {
          modelName: machineLearning.clip.modelName,
        });
      }

      await clipRead.assertCurrent();
    }

    return { source: resolvedSource, embedding, embeddingKey, requireEnrichment };
  }

  async preview(auth: AuthDto, dto: WorkflowPreviewDto): Promise<WorkflowPreviewResponseDto> {
    let inputSteps: WorkflowDefinitionInput['steps'] = dto.steps ?? [];
    if (dto.workflowId) {
      await this.requireAccess({ auth, permission: Permission.WorkflowRead, ids: [dto.workflowId] });
      const storedDef = extractStoredDefinition(await this.loadWorkflowOrFail(dto.workflowId));
      inputSteps = restoreStepCredentials(inputSteps, storedDef);
    }

    const definition = parseWorkflowDefinition({ ...dto, steps: inputSteps });
    const issues = workflowIssues(definition, await this.pluginRepository.getForValidation());
    const evaluatedAt = new Date();
    const { source, embedding, embeddingKey, requireEnrichment } = await this.prepareSource(
      definition.source ?? { filter: {} },
      evaluatedAt,
      auth.user.id,
    );

    const actions = workflowActions(definition.steps);
    const hasFilterSteps = actions.some((step) => step.enabled && getPreviewFilter(step.method, step.config));
    const previewBody = hasFilterSteps
      ? evaluatePreviewSteps(
          actions,
          await this.workflowRepository.previewAssets(
            auth.user.id,
            source,
            embedding,
            requireEnrichment,
            MAX_PREVIEW_FILTER_ASSETS + 1,
          ),
        )
      : {
          ...(await this.workflowRepository.previewSource(auth.user.id, source, embedding, requireEnrichment)),
          partial: false,
          steps: actions.map((step) => ({
            method: step.method,
            result: step.enabled
              ? isCoreAction(step.method)
                ? ('skipped' as const)
                : ('unchecked' as const)
              : ('disabled' as const),
            remaining: null,
          })),
        };

    const closenessHint =
      source.semantic?.query && embedding
        ? await this.computeClosenessHint(auth.user.id, embedding).catch((error: unknown) => {
            this.logger.debug(`Could not suggest a closeness for the typed words: ${error}`);
            return {};
          })
        : {};

    await this.validateSource(source, auth.user.id, embeddingKey);

    return {
      ...previewBody,
      ...closenessHint,
      evaluatedAt: evaluatedAt.toISOString(),
      issues,
      actions: actions.filter((step) => step.enabled).map((step) => step.method),
    };
  }

  /**
   * FL-1977: dry-runs a workflow tree to count how many photos reach each node and branch path.
   */
  async testRun(auth: AuthDto, dto: WorkflowPreviewDto): Promise<WorkflowTestRunResponseDto> {
    let inputSteps: WorkflowDefinitionInput['steps'] = dto.steps ?? [];
    let inputTree = dto.tree;
    if (dto.workflowId) {
      await this.requireAccess({ auth, permission: Permission.WorkflowRead, ids: [dto.workflowId] });
      const storedDef = extractStoredDefinition(await this.loadWorkflowOrFail(dto.workflowId));
      inputSteps = restoreStepCredentials(inputSteps, storedDef);
      if (inputTree) {
        inputTree = restoreStepCredentials(inputTree, storedDef);
      }
    }

    const definition = parseWorkflowDefinition({ ...dto, steps: inputSteps, tree: inputTree });
    const issues = workflowIssues(definition, await this.pluginRepository.getForValidation());
    const evaluatedAt = new Date();
    const baseSource = await this.prepareSource(definition.source ?? { filter: {} }, evaluatedAt, auth.user.id);

    type PreparedSource = Awaited<ReturnType<WorkflowService['prepareSource']>>;
    const countMatching = (included: PreparedSource[], excluded: PreparedSource[]) =>
      this.workflowRepository.countSources(auth.user.id, baseSource, included, excluded);

    const nodeCounts: WorkflowTestRunResponseDto['nodes'] = [];

    const traverseNodes = async (
      nodes: WorkflowDefinitionNode[],
      reachedCount: number,
      included: PreparedSource[],
      excluded: PreparedSource[],
      isUpperBound: boolean,
    ): Promise<boolean> => {
      let uncertain = isUpperBound;

      for (const node of nodes) {
        if (!isDefinitionBlock(node)) {
          nodeCounts.push({ id: node.id, reached: reachedCount, upTo: uncertain, wouldWait: false, paths: [] });
          if (node.enabled && (Boolean(getPreviewFilter(node.method, node.config)) || !isCoreAction(node.method))) {
            uncertain = true;
          }
          continue;
        }

        const blockSummary: (typeof nodeCounts)[number] = {
          id: node.id,
          reached: reachedCount,
          upTo: uncertain,
          wouldWait: BLOCK_KINDS_THAT_WAIT.has(node.kind),
          paths: [],
        };
        nodeCounts.push(blockSummary);

        if (node.kind === 'onError' || isAnswerSplit(node)) {
          blockSummary.upTo = true;
          for (const branch of node.paths) {
            blockSummary.paths.push({ id: branch.id, count: reachedCount });
            await traverseNodes(branch.steps, reachedCount, included, excluded, true);
          }
          continue;
        }

        const priorBranchSources: PreparedSource[] = [];
        let hasRemainingPhotos = true;
        for (const branch of node.paths) {
          const branchPrepared = branch.source
            ? await this.prepareSource(branch.source, evaluatedAt, auth.user.id)
            : undefined;
          const branchIncluded = branchPrepared ? [...included, branchPrepared] : included;
          const branchExcluded = [...excluded, ...priorBranchSources];
          const takenCount = hasRemainingPhotos ? await countMatching(branchIncluded, branchExcluded) : 0;

          blockSummary.paths.push({ id: branch.id, count: takenCount });
          const branchUncertain = await traverseNodes(
            branch.steps,
            takenCount,
            branchIncluded,
            branchExcluded,
            blockSummary.upTo,
          );
          uncertain = branchUncertain || uncertain;

          if (branchPrepared) {
            priorBranchSources.push(branchPrepared);
          } else {
            hasRemainingPhotos = false;
          }
        }
      }

      return uncertain;
    };

    const totalMatching = await countMatching([], []);
    await traverseNodes(definition.steps, totalMatching, [], [], false);
    await this.validateSource(baseSource.source, auth.user.id, baseSource.embeddingKey);

    return {
      count: totalMatching,
      evaluatedAt: evaluatedAt.toISOString(),
      issues,
      nodes: nodeCounts,
    };
  }

  async runBatch(
    auth: AuthDto,
    workflowId: string,
    reason: 'manual' | 'schedule' = 'manual',
  ): Promise<WorkflowBatchResponseDto> {
    await this.requireAccess({ auth, permission: Permission.WorkflowUpdate, ids: [workflowId] });
    const workflow = await this.loadWorkflowOrFail(workflowId);
    const definition = extractStoredDefinition(workflow);

    if (isFrameleafEventTrigger(definition.trigger)) {
      throw new BadRequestException('This workflow runs each time its event happens in Frameleaf');
    }
    // FL-1970: manual runs may execute disabled workflows once; scheduled runs require enabled workflows.
    if (reason === 'schedule' && !workflow.enabled) {
      throw new BadRequestException('Enable this workflow before running it');
    }

    const [firstIssue] = workflowIssues(definition, await this.pluginRepository.getForValidation());
    if (firstIssue) {
      throw new BadRequestException(firstIssue.message);
    }

    const snapshotAt = new Date();
    const prepared = await this.prepareSource(definition.source ?? { filter: {} }, snapshotAt, auth.user.id);
    const createdBatch = await this.workflowRepository.createBatch({
      workflowId,
      ownerId: auth.user.id,
      definition,
      ...prepared,
      definitionSha256: workflowDefinitionHash(definition),
      reason,
      snapshotAt,
    });

    if (reason === 'manual') {
      this.websocketRepository.serverSend('WorkflowRunRequested', { workflowId });
    }

    return serializeWorkflowBatch(createdBatch);
  }

  async getBatches(auth: AuthDto, workflowId: string): Promise<WorkflowBatchResponseDto[]> {
    await this.requireAccess({ auth, permission: Permission.WorkflowRead, ids: [workflowId] });
    const batches = await this.workflowRepository.getBatches(workflowId);
    return batches.map((batch) => serializeWorkflowBatch(batch));
  }

  async getBatch(auth: AuthDto, workflowId: string, batchId: string): Promise<WorkflowBatchResponseDto> {
    await this.requireAccess({ auth, permission: Permission.WorkflowRead, ids: [workflowId] });
    const [batch] = await this.workflowRepository.getBatches(workflowId, batchId);
    if (!batch) {
      throw new BadRequestException('Workflow batch not found');
    }
    return serializeWorkflowBatch(batch);
  }

  async cancelBatch(auth: AuthDto, workflowId: string, batchId: string): Promise<WorkflowBatchResponseDto> {
    await this.requireAccess({ auth, permission: Permission.WorkflowUpdate, ids: [workflowId] });
    await this.workflowRepository.cancelBatches(workflowId, batchId);
    return this.getBatch(auth, workflowId, batchId);
  }

  getTriggers(): LegacyWorkflowTriggerResponseDto[] {
    return getWorkflowTriggers().filter(
      (entry): entry is LegacyWorkflowTriggerResponseDto =>
        LegacyWorkflowTriggerSchema.safeParse(entry.trigger).success,
    );
  }

  async discovery(auth: AuthDto): Promise<WorkflowDiscoveryResponseDto> {
    const activePlugins = await this.pluginRepository.search({ enabled: true });
    // FL-1973: omit cloud-backup methods and templates unless the admin has Cloud Backup enabled.
    const { frameleafCloud } = await this.getConfig({ withCache: true });
    const hasCloudBackup = auth.user.isAdmin && frameleafCloud.cloudBackup.enabled;

    const unavailableMethods = activePlugins.flatMap((plugin) =>
      plugin.methods
        .filter((method) => !hasCloudBackup && method.uiHints?.includes('NeedsCloudBackup'))
        .map((method) => asPluginKey({ pluginName: plugin.name, name: method.name })),
    );

    const eligibleTemplates = activePlugins
      .flatMap((plugin) => plugin.templates.map((template) => mapTemplate(plugin, template)))
      .filter((template) => template.steps.every((step) => !unavailableMethods.includes(step.method)));

    const isStandardTrigger = (template: (typeof eligibleTemplates)[number]) =>
      WorkflowTriggerSchema.safeParse(template.trigger).success;

    return {
      triggers: getWorkflowTriggers(),
      templates: eligibleTemplates.filter((template) => isStandardTrigger(template)),
      // FL-1972: non-standard templates; event-triggered templates are visible to administrators only.
      otherTemplates: eligibleTemplates.filter(
        (template) => !isStandardTrigger(template) && (auth.user.isAdmin || !isFrameleafEventTrigger(template.trigger)),
      ),
      photoTriggers: getNewerPhotoTriggers(),
      unavailableMethods,
      // FL-819: only administrators may configure server-wide event triggers.
      eventTriggers: auth.user.isAdmin ? getFrameleafEventTriggers() : [],
    };
  }

  async search(auth: AuthDto, dto: WorkflowSearchDto): Promise<WorkflowResponseDto[]> {
    const [workflows, methods] = await Promise.all([
      this.workflowRepository.search({ ...dto, userId: auth.user.id }),
      this.pluginRepository.getForValidation(),
    ]);
    return Promise.all(workflows.map((workflow) => this.formatWorkflowResponse(workflow, methods)));
  }

  async get(auth: AuthDto, workflowId: string): Promise<WorkflowResponseDto> {
    await this.requireAccess({ auth, permission: Permission.WorkflowRead, ids: [workflowId] });
    const [workflow, methods] = await Promise.all([
      this.loadWorkflowOrFail(workflowId),
      this.pluginRepository.getForValidation(),
    ]);
    return this.formatWorkflowResponse(workflow, methods);
  }

  async share(auth: AuthDto, workflowId: string): Promise<WorkflowShareResponseDto> {
    await this.requireAccess({ auth, permission: Permission.WorkflowRead, ids: [workflowId] });
    const workflow = await this.loadWorkflowOrFail(workflowId);
    return mapWorkflowShare(workflow, extractStoredDefinition(workflow));
  }

  async create(auth: AuthDto, dto: WorkflowCreateDto): Promise<WorkflowResponseDto> {
    const { steps, tree, layout, extra, trigger, source, schedule, ...metadata } = dto;
    const definition = parseWorkflowDefinition({
      trigger,
      extra,
      source,
      schedule,
      steps: steps ?? [],
      tree,
      layout,
    });
    const methods = await this.pluginRepository.getForValidation();
    const enabled = metadata.enabled ?? true;

    assertEventTriggerAllowed(auth, definition);
    assertStepsComplete(definition, methods);
    assertWorkflowEnableable(enabled, definition, methods);
    if (enabled) {
      await this.assertValidRunTargets(auth, definition);
    }

    const generatedSecrets = this.ensureEventSigningSecrets(definition, methods);
    const created = await this.workflowRepository.create(
      { ...metadata, enabled, trigger: resolveStoredTrigger(definition), ownerId: auth.user.id },
      definition,
      buildRunnableSteps(definition, methods),
    );

    return this.formatWorkflowResponse(created, methods, generatedSecrets);
  }

  async update(auth: AuthDto, workflowId: string, dto: WorkflowUpdateDto): Promise<WorkflowResponseDto> {
    await this.requireAccess({ auth, permission: Permission.WorkflowUpdate, ids: [workflowId] });

    const { steps, tree, layout, extra, trigger, source, schedule, ...metadata } = dto;
    const existing = await this.loadWorkflowOrFail(workflowId);
    const storedDefinition = extractStoredDefinition(existing);
    const methods = await this.pluginRepository.getForValidation();

    // FL-1975: reject flat step overwrites when the stored workflow contains Advanced blocks.
    if (steps !== undefined && !tree && needsAdvanced(storedDefinition)) {
      throw new BadRequestException('This automation uses blocks only Advanced can edit. Open it in Advanced.');
    }

    const modifiesDefinition =
      steps !== undefined ||
      tree !== undefined ||
      layout !== undefined ||
      extra !== undefined ||
      trigger !== undefined ||
      source !== undefined ||
      schedule !== undefined;

    let nextDefinition = modifiesDefinition
      ? parseWorkflowDefinition({
          trigger: trigger ?? storedDefinition.trigger,
          source: source === undefined ? storedDefinition.source : source,
          schedule: schedule === undefined ? storedDefinition.schedule : schedule,
          extra: extra === undefined ? storedDefinition.extra : restoreExtraCredentials(extra, storedDefinition.extra),
          steps: steps ? restoreStepCredentials(steps, storedDefinition) : [],
          tree: tree ? restoreStepCredentials(tree, storedDefinition) : steps ? undefined : storedDefinition.steps,
          layout: layout === undefined ? storedDefinition.layout : layout,
        })
      : storedDefinition;

    if (modifiesDefinition) {
      assertEventTriggerAllowed(auth, nextDefinition);
      assertStepsComplete(nextDefinition, methods);
    }

    const targetEnabled = metadata.enabled ?? existing.enabled;
    assertWorkflowEnableable(targetEnabled, nextDefinition, methods);
    if (targetEnabled) {
      await this.assertValidRunTargets(auth, nextDefinition, workflowId);
    }

    let replaceDefinition = modifiesDefinition;
    let generatedSecrets = modifiesDefinition ? this.ensureEventSigningSecrets(nextDefinition, methods) : undefined;

    if (!modifiesDefinition && metadata.enabled) {
      // Enabling an existing event workflow fills in missing signing secrets before activation.
      const cloned = structuredClone(storedDefinition);
      generatedSecrets = this.ensureEventSigningSecrets(cloned, methods);
      if (generatedSecrets.size > 0) {
        nextDefinition = cloned;
        replaceDefinition = true;
      }
    }

    const updated = await this.workflowRepository.update(
      workflowId,
      { ...metadata, ...(modifiesDefinition && { trigger: resolveStoredTrigger(nextDefinition) }) },
      replaceDefinition
        ? { definition: nextDefinition, steps: buildRunnableSteps(nextDefinition, methods) }
        : undefined,
    );

    return this.formatWorkflowResponse(updated, methods, generatedSecrets);
  }

  async delete(auth: AuthDto, workflowId: string): Promise<void> {
    await this.requireAccess({ auth, permission: Permission.WorkflowDelete, ids: [workflowId] });
    await this.workflowRepository.delete(workflowId);
  }

  async getLogs(auth: AuthDto, workflowId: string, dto: WorkflowGetLogsDto): Promise<WorkflowLogEntryDto[]> {
    await this.requireAccess({ auth, permission: Permission.WorkflowLogs, ids: [workflowId] });
    const entries = await this.workflowRepository.getLogs(workflowId, dto);

    // FL-34: redact trigger asset IDs belonging to Locked media unless the session is elevated.
    const triggerAssetIds = entries
      .map((entry) => entry.triggerDataId)
      .filter((assetId): assetId is string => Boolean(assetId));
    const lockedAssetIds =
      getLockedOwnerId(auth) || triggerAssetIds.length === 0
        ? new Set<string>()
        : await this.assetRepository.getLockedAssetIds(triggerAssetIds);

    return entries.map((entry) => ({
      id: entry.id,
      at: entry.createdAt,
      result: entry.result,
      runId: entry.runId,
      attempt: entry.attempt ?? 0,
      errorCode: (entry.errorCode as WorkflowRunErrorCode | null) ?? undefined,
      error: entry.error ?? undefined,
      path: entry.path ?? undefined,
      triggerDataId: entry.triggerDataId && !lockedAssetIds.has(entry.triggerDataId) ? entry.triggerDataId : undefined,
      lastStep: entry.step
        ? {
            index: entry.step.order,
            method: `${entry.step.pluginId}#${entry.step.methodName}`,
          }
        : undefined,
    }));
  }

  /** FL-1979: surfaces top matching workflow templates from background-refreshed counts. */
  async getSuggestions(auth: AuthDto): Promise<WorkflowSuggestionResponseDto[]> {
    const userId = auth.user.id;
    const cached = this.suggestionCache.get(userId);
    const isStale = !cached || Date.now() - cached.at > SUGGESTION_CACHE_TTL_MS;

    if (!cached?.refreshing && isStale) {
      const entry: SuggestionCacheEntry = cached ?? { at: 0, counts: new Map<string, number>() };
      entry.refreshing = this.refreshSuggestionCounts(userId)
        .then((counts) => {
          entry.counts = counts;
          entry.at = Date.now();
        })
        .catch((error: unknown) => this.logger.warn(`Could not count automation suggestions: ${error}`))
        .finally(() => {
          entry.refreshing = undefined;
        });
      this.suggestionCache.set(userId, entry);
    }

    const activeCounts = this.suggestionCache.get(userId)!.counts;
    if (activeCounts.size === 0) {
      return [];
    }

    const [existingWorkflows, metadata] = await Promise.all([
      this.workflowRepository.search({ userId }),
      this.userRepository.getMetadata(userId),
    ]);

    const excludedKeys = new Set(getPreferences(metadata).automations.dismissedSuggestions);
    for (const workflow of existingWorkflows) {
      const templateKey = extractStoredDefinition(workflow).extra?.template;
      if (typeof templateKey === 'string') {
        excludedKeys.add(templateKey);
      }
    }

    return [...activeCounts]
      .filter(([templateKey]) => !excludedKeys.has(templateKey))
      .sort(([, leftCount], [, rightCount]) => rightCount - leftCount)
      .slice(0, MAX_SUGGESTIONS_RETURNED)
      .map(([templateKey, count]) => ({ templateKey, count }));
  }

  async dismissSuggestion(auth: AuthDto, templateKey: string): Promise<void> {
    const userId = auth.user.id;
    await this.databaseRepository.withUserPreferencesLock(userId, async (tx) => {
      const prefs = getPreferences(await this.userRepository.getMetadata(userId, tx));
      const dismissed = prefs.automations.dismissedSuggestions;
      if (dismissed.includes(templateKey)) {
        return;
      }

      prefs.automations.dismissedSuggestions = [...dismissed, templateKey];
      await this.userRepository.upsertMetadata(
        userId,
        { key: UserMetadataKey.Preferences, value: getPreferencesPartial(prefs) },
        tx,
      );
    });
  }

  /** FL-1976: lists pending approval requests for eligible non-private assets. */
  async getApprovals(auth: AuthDto): Promise<WorkflowApprovalResponseDto[]> {
    const pendingRows = await this.workflowRepository.getApprovals(auth.user.id);
    if (pendingRows.length === 0) {
      return [];
    }

    const eligible =
      typeof this.workflowRepository.filterWorkflowEligibleAssetIds === 'function'
        ? await this.workflowRepository.filterWorkflowEligibleAssetIds(
            pendingRows.map((row) => row.assetId),
            { requireEnrichment: false },
          )
        : undefined;

    const visibleApprovals: WorkflowApprovalResponseDto[] = [];
    for (const row of pendingRows) {
      const isEligible =
        eligible instanceof Set
          ? eligible.has(row.assetId)
          : await this.workflowRepository.isWorkflowEligible(row.assetId, { requireEnrichment: false });
      if (isEligible) {
        visibleApprovals.push({
          id: row.id,
          workflowId: row.workflowId,
          workflowName: row.workflowName ?? '',
          assetId: row.assetId,
          askedAt: row.createdAt.toISOString(),
          answerBy: row.resumeAt.toISOString(),
        });
      }
    }

    return visibleApprovals;
  }

  async answerApproval(auth: AuthDto, approvalId: string, answer: 'yes' | 'no'): Promise<void> {
    const accepted = await this.workflowRepository.answerApproval(auth.user.id, approvalId, answer);
    if (!accepted) {
      throw new BadRequestException('This request was already answered, or is no longer waiting.');
    }
  }

  async getWaiting(auth: AuthDto, workflowId: string): Promise<WorkflowWaitingResponseDto> {
    await this.requireAccess({ auth, permission: Permission.WorkflowRead, ids: [workflowId] });
    return { count: await this.workflowRepository.countWaiting(workflowId) };
  }

  async cancelWaiting(auth: AuthDto, workflowId: string): Promise<void> {
    await this.requireAccess({ auth, permission: Permission.WorkflowUpdate, ids: [workflowId] });
    await this.workflowRepository.cancelWaiting(workflowId);
  }

  async retryRun(auth: AuthDto, workflowId: string, runId: string): Promise<void> {
    await this.requireAccess({ auth, permission: Permission.WorkflowUpdate, ids: [workflowId] });
    const [workflow, methods, latestAttempt] = await Promise.all([
      this.loadWorkflowOrFail(workflowId),
      this.pluginRepository.getForValidation(),
      this.workflowRepository.getLatestRunAttempt(workflowId, runId),
    ]);

    const definition = extractStoredDefinition(workflow);
    if (!latestAttempt?.triggerDataId || isFrameleafEventTrigger(definition.trigger)) {
      throw new BadRequestException('This run cannot be retried');
    }

    // FL-1970: manual batch runs may be retried even while the workflow is disabled.
    const runsWhileOff = !workflow.enabled && (await this.workflowRepository.isManualBatchRun(workflowId, runId));
    if (!workflow.enabled && !runsWhileOff) {
      throw new BadRequestException('Enable this workflow before retrying a run');
    }

    const [firstIssue] = workflowIssues(definition, methods);
    if (firstIssue) {
      throw new BadRequestException(firstIssue.message);
    }

    await this.jobRepository.queue({
      name: JobName.WorkflowAssetTrigger,
      data: {
        workflowId,
        assetId: latestAttempt.triggerDataId,
        runId,
        attempt: (latestAttempt.attempt ?? 0) + 1,
        manual: true,
        ...(latestAttempt.path && { path: latestAttempt.path }),
        ...(runsWhileOff && { runsWhileOff: true }),
        executionId: crypto.randomUUID(),
      },
    });
  }

  /** FL-1631: backfills signing secrets for pre-existing event-triggered webhooks on worker bootstrap. */
  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  async onBootstrap(): Promise<void> {
    try {
      const methods = await this.pluginRepository.getForValidation();
      for (const trigger of FRAMELEAF_EVENT_TRIGGERS) {
        const workflows = await this.workflowRepository.search({ trigger });
        for (const workflow of workflows) {
          const cloned = structuredClone(extractStoredDefinition(workflow));
          if (this.ensureEventSigningSecrets(cloned, methods).size > 0) {
            await this.workflowRepository.update(
              workflow.id,
              {},
              { definition: cloned, steps: buildRunnableSteps(cloned, methods) },
              { unlessChangedFrom: workflow.definition ?? null },
            );
            this.logger.log(`Workflow ${workflow.id} sends a Frameleaf event: its webhook now signs each message`);
          }
        }
      }
    } catch (error) {
      this.logger.warn(`Could not give event webhooks a signing secret: ${error}`);
    }
  }

  private async assertValidRunTargets(
    auth: AuthDto,
    definition: WorkflowDefinitionDocument,
    selfWorkflowId?: string,
  ): Promise<void> {
    const targetIds = workflowBlocks(definition.steps).flatMap((block) =>
      block.kind === 'run' && typeof block.config?.workflowId === 'string' ? [block.config.workflowId] : [],
    );

    for (const targetId of new Set(targetIds)) {
      const target =
        targetId === selfWorkflowId ? undefined : await this.workflowRepository.get(targetId).catch(() => {});
      if (!target || target.ownerId !== auth.user.id) {
        throw new BadRequestException(
          'Pause this workflow before saving. Run another automation needs one of your other automations.',
        );
      }
    }
  }

  private async computeClosenessHint(ownerId: string, embedding: string) {
    const [nearest, unrelated, nonsense] = await Promise.all([
      this.searchRepository.getNearestSearchDistance(embedding, [ownerId]),
      this.searchRepository.getUnrelatedSearchDistance(embedding, [ownerId]),
      this.resolveNonsenseBound(ownerId),
    ]);

    const suggested = frameMatchLimit(nearest ?? undefined, unrelated, nonsense);
    if (suggested === undefined || nonsense === null) {
      return {};
    }

    return { suggestedMaxDistance: suggested, loosestMaxDistance: nonsense };
  }

  private async resolveNonsenseBound(ownerId: string): Promise<number | null> {
    const { machineLearning } = await this.getConfig({ withCache: true });
    const modelName = machineLearning.clip.modelName;
    const modelCacheKey = `${modelName}\u{0}${await this.machineLearningRepository.clipCacheKey(modelName)}`;
    const ownerBoundKey = `${ownerId}\u{0}${modelCacheKey}`;

    const cachedBound = this.nonsenseBoundCache.get(ownerBoundKey);
    if (cachedBound && Date.now() - cachedBound.at < NONSENSE_BOUND_TTL_MS) {
      return cachedBound.distance;
    }

    let anchorEmbeddings = this.nonsenseEmbeddingCache.get(modelCacheKey);
    if (!anchorEmbeddings) {
      const destination = await this.selectClipTextDestination();
      anchorEmbeddings = await Promise.all(
        NONSENSE_SEARCH_TEXTS.map((phrase) =>
          this.machineLearningRepository.encodeText(destination, phrase, { modelName }),
        ),
      );
      this.nonsenseEmbeddingCache.set(modelCacheKey, anchorEmbeddings);
    }

    const distances = await Promise.all(
      anchorEmbeddings.map((anchor) => this.searchRepository.getNearestSearchDistance(anchor, [ownerId])),
    );
    const validDistances = distances.filter((value): value is number => value !== null);
    if (validDistances.length === 0) {
      return null;
    }

    const minimumDistance = Math.min(...validDistances);
    this.nonsenseBoundCache.set(ownerBoundKey, { at: Date.now(), distance: minimumDistance });
    return minimumDistance;
  }

  private async refreshSuggestionCounts(userId: string): Promise<Map<string, number>> {
    const activePlugins = await this.pluginRepository.search({ enabled: true });
    const counts = new Map<string, number>();

    const templates = activePlugins.flatMap((plugin) =>
      plugin.templates.map((template) => mapTemplate(plugin, template)),
    );
    for (const template of templates) {
      if (!template.suggest) {
        continue;
      }
      const prepared = await this.prepareSource({ filter: template.suggest.filter }, new Date(), userId);
      const count = await this.workflowRepository.countSources(userId, prepared, [], []);
      if (count >= template.suggest.minimum) {
        counts.set(template.key, count);
      }
    }

    return counts;
  }

  /** FL-1631: assigns a generated signing secret to any event-workflow step that accepts one and lacks it. */
  private ensureEventSigningSecrets(
    definition: WorkflowDefinitionDocument,
    methods: WorkflowMethodDefinition[],
  ): Map<string, string> {
    const generated = new Map<string, string>();
    if (!isFrameleafEventTrigger(definition.trigger)) {
      return generated;
    }

    for (const action of workflowActions(definition.steps)) {
      const existingSecret = action.config?.secret;
      const supportsSecret = Boolean(resolveDefinitionMethod(methods, action.method)?.schema?.properties?.secret);
      const hasSecret = typeof existingSecret === 'string' && existingSecret.trim().length > 0;

      if (supportsSecret && !hasSecret) {
        const secretValue = this.cryptoRepository.randomBytesAsText(32);
        action.config = { ...action.config, secret: secretValue };
        generated.set(action.id, secretValue);
      }
    }

    return generated;
  }

  private async formatWorkflowResponse(
    workflow: StoredWorkflow,
    methods: WorkflowMethodDefinition[],
    generatedSecrets?: Map<string, string>,
  ): Promise<WorkflowResponseDto> {
    const definition = extractStoredDefinition(workflow);
    const response = mapWorkflow(workflow, definition, workflowIssues(definition, methods));

    if (generatedSecrets) {
      for (const step of response.steps) {
        const secret = generatedSecrets.get(step.id);
        if (secret) {
          step.generatedSecret = secret;
        }
      }
    }

    if (definition.schedule && workflow.enabled && response.issues.length === 0) {
      const { timezone } = await this.capabilities();
      const storedSchedule = await this.workflowRepository.getSchedule(workflow.id);
      response.nextRunAt =
        storedSchedule?.nextAt.toISOString() ??
        nextWorkflowOccurrence(definition.schedule, new Date(), timezone).toISOString();
    }

    return response;
  }

  private loadWorkflowOrFail(workflowId: string) {
    return findOrFail(() => this.workflowRepository.get(workflowId), 'Workflow');
  }
}
