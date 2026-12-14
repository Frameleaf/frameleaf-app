import { FRAMELEAF_EVENT_TRIGGERS, WorkflowTrigger } from '@frameleaf/plugin-sdk';
import { BadRequestException, Injectable } from '@nestjs/common';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { WorkflowBatch, WorkflowRepository, WorkflowStepUpsert } from 'src/repositories/workflow.repository.js';
import type {
  WorkflowDefinitionDocument,
  WorkflowDefinitionNode,
} from 'src/schema/tables/workflow-definition.table.js';
import { OnEvent } from 'src/decorators.js';
import { mapTemplate } from 'src/dtos/plugin.dto.js';
import {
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
  mapWorkflow,
  mapWorkflowShare,
} from 'src/dtos/workflow.dto.js';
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
  WorkflowDefinitionInput,
  WorkflowMethodDefinition,
  definitionFromSteps,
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
import { type PreviewAsset, getPreviewFilter, isCoreAction, passesPreviewFilter } from 'src/utils/workflow-preview.js';
import {
  type WorkflowSource,
  nextWorkflowOccurrence,
  resolveWorkflowSource,
  workflowDefinitionHash,
} from 'src/utils/workflow-source.js';
import {
  asPluginKey,
  getFrameleafEventTriggers,
  getNewerPhotoTriggers,
  getWorkflowTriggers,
  isMethodCompatible,
} from 'src/utils/workflow.js';

/** FL-729: the preview checks built-in filters on at most this many matches. */
const PREVIEW_FILTER_LIMIT = 10_000;
/** FL-1970: how long how close nonsense gets to a library is reused for the suggested closeness. */
const NONSENSE_BOUND_MS = 5 * 60_000;
/** How many matches the preview shows, as `previewSource` does. */
const PREVIEW_EXAMPLES = 12;
/** FL-1979: how long a person's suggestion counts are reused before they are counted again. */
const SUGGESTION_COUNTS_MS = 6 * 60 * 60_000;
const SUGGESTIONS_SHOWN = 3;

type StoredWorkflow = NonNullable<Awaited<ReturnType<WorkflowRepository['get']>>>;

/**
 * Workflows (FL-82). A workflow's complete definition is stored as written — unknown methods,
 * parameters and additional fields included — so import, edit and export never lose anything. Only
 * the steps an enabled, installed plugin provides are written as runnable steps, and a workflow can be
 * enabled only while its whole definition can run here. Credentials in step parameters and additional fields are kept on
 * the server and never returned.
 */
@Injectable()
export class WorkflowService extends BaseService {
  /** FL-1970: `NONSENSE_SEARCH_TEXTS` encoded, by model and text profile. */
  private readonly nonsenseEmbeddings = new Map<string, string[]>();
  /**
   * FL-1970: how close nonsense gets to each owner's library, by owner and model, for `NONSENSE_BOUND_MS`.
   * ponytail: one entry per owner and model, replaced when stale and never evicted; bound it (an LRU) if
   * a server ever has owners by the thousand.
   */
  private readonly nonsenseBounds = new Map<string, { at: number; distance: number }>();
  /**
   * FL-1979: each person's photo count per suggestable template, and the refresh under way.
   * ponytail: in this process only, lost on restart and not shared between API processes; a person
   * on another process (or after a restart) sees no suggestions until one count finishes there.
   */
  private readonly suggestionCounts = new Map<
    string,
    { at: number; counts: Map<string, number>; refreshing?: Promise<void> }
  >();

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

  async validateSource(source: WorkflowSource, ownerId: string, embeddingKey?: string) {
    if (embeddingKey) {
      const { machineLearning } = await this.getConfig({ withCache: true });
      if ((await this.machineLearningRepository.clipCacheKey(machineLearning.clip.modelName)) !== embeddingKey)
        throw new BadRequestException('The semantic index changed; start a new workflow run');
    }
    const auth = { user: { id: ownerId }, hideNsfwAssets: true } as AuthDto;
    const ids = collectFilterIds(source.filter, 'albumIds');
    if (ids.length > 0) await this.requireAccess({ auth, permission: Permission.AlbumRead, ids });
    if (source.semantic?.queryAssetId)
      await this.requireAccess({ auth, permission: Permission.AssetRead, ids: [source.semantic.queryAssetId] });
  }
  async prepareSource(source: WorkflowSource, at: Date, ownerId: string) {
    await this.validateSource(source, ownerId);
    const resolved = resolveWorkflowSource(source, at);
    let embedding: string | undefined;
    let embeddingKey: string | undefined;
    const { machineLearning } = await this.getConfig({ withCache: true });
    const requireEnrichment = isSensitiveAnalysisEnabled(machineLearning);
    if (resolved.semantic) {
      if (!isSmartSearchEnabled(machineLearning)) throw new BadRequestException('Smart search is not enabled');
      const read = await this.machineLearningRepository.captureClipRead();
      embeddingKey = await this.machineLearningRepository.clipCacheKey(machineLearning.clip.modelName);
      if (resolved.semantic.queryAssetId) {
        const reference = await this.workflowRepository.getForAssetV1(resolved.semantic.queryAssetId);
        if (
          reference.ownerId !== ownerId ||
          !(await this.workflowRepository.isWorkflowEligible(reference.id, {
            requireEnrichment,
          }))
        )
          throw new BadRequestException('Reference photo is unavailable');
        embedding = (await this.searchRepository.getEmbedding(reference.id))?.embedding;
        if (!embedding) throw new BadRequestException('Reference photo has not been indexed');
      } else
        embedding = await this.machineLearningRepository.encodeText(
          await this.selectClipTextDestination(),
          resolved.semantic.query!,
          { modelName: machineLearning.clip.modelName },
        );
      await read.assertCurrent();
    }
    return { source: resolved, embedding, embeddingKey, requireEnrichment };
  }

  async preview(auth: AuthDto, dto: WorkflowPreviewDto): Promise<WorkflowPreviewResponseDto> {
    let steps: WorkflowDefinitionInput['steps'] = dto.steps ?? [];
    if (dto.workflowId) {
      await this.requireAccess({ auth, permission: Permission.WorkflowRead, ids: [dto.workflowId] });
      const stored = this.definitionOf(await this.findOrFail(dto.workflowId));
      steps = this.withStoredCredentials(steps, stored);
    }
    const definition = this.parseDefinition({ ...dto, steps });
    const issues = workflowIssues(definition, await this.pluginRepository.getForValidation());
    const at = new Date();
    const { source, embedding, embeddingKey, requireEnrichment } = await this.prepareSource(
      definition.source ?? { filter: {} },
      at,
      auth.user.id,
    );
    const actions = workflowActions(definition.steps);
    const result = actions.some((step) => step.enabled && getPreviewFilter(step.method, step.config))
      ? this.previewFilters(
          actions,
          await this.workflowRepository.previewAssets(
            auth.user.id,
            source,
            embedding,
            requireEnrichment,
            PREVIEW_FILTER_LIMIT + 1,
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
    const suggestion =
      source.semantic?.query && embedding
        ? await this.suggestCloseness(auth.user.id, embedding).catch((error: unknown) => {
            // the suggestion is a hint: without it the preview still answers
            this.logger.debug(`Could not suggest a closeness for the typed words: ${error}`);
            return {};
          })
        : {};
    await this.validateSource(source, auth.user.id, embeddingKey);
    return {
      ...result,
      ...suggestion,
      evaluatedAt: at.toISOString(),
      issues,
      actions: actions.filter((step) => step.enabled).map((step) => step.method),
    };
  }

  /**
   * FL-1977: a test run. Counts the photos that reach each action and block and take each path, from
   * "Which photos" and each path's own condition, as they are today. Nothing runs and nothing changes:
   * a step that can stop a photo (a built-in filter, another plugin's step, a failure) makes every count
   * after it "up to", and Wait, Ask me first and At most are passed straight through.
   */
  async testRun(auth: AuthDto, dto: WorkflowPreviewDto): Promise<WorkflowTestRunResponseDto> {
    let steps: WorkflowDefinitionInput['steps'] = dto.steps ?? [];
    let tree = dto.tree;
    if (dto.workflowId) {
      await this.requireAccess({ auth, permission: Permission.WorkflowRead, ids: [dto.workflowId] });
      const stored = this.definitionOf(await this.findOrFail(dto.workflowId));
      steps = this.withStoredCredentials(steps, stored);
      tree = tree ? this.withStoredCredentials(tree, stored) : tree;
    }
    const definition = this.parseDefinition({ ...dto, steps, tree });
    const issues = workflowIssues(definition, await this.pluginRepository.getForValidation());
    const at = new Date();
    const base = await this.prepareSource(definition.source ?? { filter: {} }, at, auth.user.id);
    type Prepared = Awaited<ReturnType<WorkflowService['prepareSource']>>;
    const count = (also: Prepared[], not: Prepared[]) =>
      this.workflowRepository.countSources(auth.user.id, base, also, not);
    const nodes: WorkflowTestRunResponseDto['nodes'] = [];
    /** Returns whether a photo can have stopped by the end of `list`. */
    const walk = async (
      list: WorkflowDefinitionNode[],
      reached: number,
      also: Prepared[],
      not: Prepared[],
      upTo: boolean,
    ): Promise<boolean> => {
      for (const node of list) {
        if (!isDefinitionBlock(node)) {
          nodes.push({ id: node.id, reached, upTo, wouldWait: false, paths: [] });
          upTo ||= node.enabled && (!!getPreviewFilter(node.method, node.config) || !isCoreAction(node.method));
          continue;
        }
        const entry: (typeof nodes)[number] = {
          id: node.id,
          reached,
          upTo,
          wouldWait: ['wait', 'ask', 'limit'].includes(node.kind),
          paths: [],
        };
        nodes.push(entry);
        if (node.kind === 'onError' || isAnswerSplit(node)) {
          // how many fail, or get a yes, cannot be known: every photo that reaches the step could
          entry.upTo = true;
          for (const path of node.paths) {
            entry.paths.push({ id: path.id, count: reached });
            await walk(path.steps, reached, also, not, true);
          }
          continue;
        }
        const earlier: Prepared[] = [];
        let left = true;
        for (const path of node.paths) {
          const prepared = path.source ? await this.prepareSource(path.source, at, auth.user.id) : undefined;
          const pathAlso = prepared ? [...also, prepared] : also;
          const pathNot = [...not, ...earlier];
          // a path without a condition takes every photo left, so a path after it gets none
          const taken = left ? await count(pathAlso, pathNot) : 0;
          entry.paths.push({ id: path.id, count: taken });
          upTo = (await walk(path.steps, taken, pathAlso, pathNot, entry.upTo)) || upTo;
          if (prepared) earlier.push(prepared);
          else left = false;
        }
      }
      return upTo;
    };
    const total = await count([], []);
    await walk(definition.steps, total, [], [], false);
    await this.validateSource(base.source, auth.user.id, base.embeddingKey);
    return { count: total, evaluatedAt: at.toISOString(), issues, nodes };
  }

  /**
   * FL-1977: Run another automation runs one of the owner's own automations, and never itself. Checked
   * when the automation is saved turned on; one saved off keeps what was written, as any issue does.
   */
  private async assertRunTargets(auth: AuthDto, definition: WorkflowDefinitionDocument, selfId?: string) {
    const targets = workflowBlocks(definition.steps).flatMap((block) =>
      block.kind === 'run' && typeof block.config?.workflowId === 'string' ? [block.config.workflowId] : [],
    );
    for (const targetId of new Set(targets)) {
      const target = targetId === selfId ? undefined : await this.workflowRepository.get(targetId).catch(() => {});
      if (!target || target.ownerId !== auth.user.id) {
        throw new BadRequestException(
          'Pause this workflow before saving. Run another automation needs one of your other automations.',
        );
      }
    }
  }

  /**
   * FL-1970: the closeness for typed words, drawn the way search draws its line (`frameMatchLimit`):
   * part of the way from the nearest photo toward an unrelated one, and never as far as nonsense
   * words get. Nothing when no photo looks closer than nonsense, or none has been looked at.
   */
  private async suggestCloseness(ownerId: string, embedding: string) {
    const [best, unrelated, nonsense] = await Promise.all([
      this.searchRepository.getNearestSearchDistance(embedding, [ownerId]),
      this.searchRepository.getUnrelatedSearchDistance(embedding, [ownerId]),
      this.nonsenseDistance(ownerId),
    ]);
    const suggested = frameMatchLimit(best ?? undefined, unrelated, nonsense);
    return suggested === undefined || nonsense === null
      ? {}
      : { suggestedMaxDistance: suggested, loosestMaxDistance: nonsense };
  }

  /**
   * FL-1970: how close the nearest of the owner's photos gets to any nonsense words. The words are encoded
   * once per model, as the typed words are (`prepareSource`: default text profile, no language).
   */
  private async nonsenseDistance(ownerId: string): Promise<number | null> {
    const { machineLearning } = await this.getConfig({ withCache: true });
    const modelName = machineLearning.clip.modelName;
    const cacheKey = `${modelName}\u{0}${await this.machineLearningRepository.clipCacheKey(modelName)}`;
    const boundKey = `${ownerId}\u{0}${cacheKey}`;
    const bound = this.nonsenseBounds.get(boundKey);
    if (bound && Date.now() - bound.at < NONSENSE_BOUND_MS) {
      return bound.distance;
    }
    let anchors = this.nonsenseEmbeddings.get(cacheKey);
    if (!anchors) {
      const selection = await this.selectClipTextDestination();
      anchors = await Promise.all(
        NONSENSE_SEARCH_TEXTS.map((text) => this.machineLearningRepository.encodeText(selection, text, { modelName })),
      );
      this.nonsenseEmbeddings.set(cacheKey, anchors);
    }
    const distances = await Promise.all(
      anchors.map((anchor) => this.searchRepository.getNearestSearchDistance(anchor, [ownerId])),
    );
    const found = distances.filter((distance): distance is number => distance !== null);
    if (found.length === 0) {
      // nothing looked at yet: not kept, so the first photos looked at count at once
      return null;
    }
    const distance = Math.min(...found);
    this.nonsenseBounds.set(boundKey, { at: Date.now(), distance });
    return distance;
  }

  /**
   * FL-729: a dry run of the steps over the matches. Built-in filters are checked on the server; actions
   * and other plugins' steps are not run, and a step the preview cannot check (another plugin's step, or a
   * regular-expression filter) is assumed to let every match through.
   */
  private previewFilters(
    steps: WorkflowDefinitionInput['steps'],
    assets: PreviewAsset[],
  ): Omit<WorkflowPreviewResponseDto, 'evaluatedAt' | 'issues' | 'actions'> {
    const partial = assets.length > PREVIEW_FILTER_LIMIT;
    let remaining = assets.slice(0, PREVIEW_FILTER_LIMIT);
    const results = steps.map((step) => {
      if (!step.enabled) {
        return { method: step.method, result: 'disabled' as const, remaining: null };
      }
      const filter = getPreviewFilter(step.method, step.config);
      if (filter) {
        remaining = remaining.filter((asset) => passesPreviewFilter(filter, step.config, asset));
        return { method: step.method, result: 'filtered' as const, remaining: remaining.length };
      }
      const result = isCoreAction(step.method) ? ('skipped' as const) : ('unchecked' as const);
      return { method: step.method, result, remaining: remaining.length };
    });
    return {
      count: remaining.length,
      exampleAssetIds: remaining.slice(0, PREVIEW_EXAMPLES).map(({ id }) => id),
      partial,
      steps: results,
    };
  }

  async runBatch(
    auth: AuthDto,
    id: string,
    reason: 'manual' | 'schedule' = 'manual',
  ): Promise<WorkflowBatchResponseDto> {
    await this.requireAccess({ auth, permission: Permission.WorkflowUpdate, ids: [id] });
    const workflow = await this.findOrFail(id);
    const definition = this.definitionOf(workflow);
    if (isFrameleafEventTrigger(definition.trigger)) {
      throw new BadRequestException('This workflow runs each time its event happens in Frameleaf');
    }
    // FL-1970: a person can run a workflow that is off once on the library; it stays off. A schedule only
    // runs a workflow that is on.
    if (reason === 'schedule' && !workflow.enabled)
      throw new BadRequestException('Enable this workflow before running it');
    // a workflow that needs attention is refused with what needs it
    const [issue] = workflowIssues(definition, await this.pluginRepository.getForValidation());
    if (issue) {
      throw new BadRequestException(issue.message);
    }
    const snapshotAt = new Date();
    const prepared = await this.prepareSource(definition.source ?? { filter: {} }, snapshotAt, auth.user.id);
    const batch = await this.workflowRepository.createBatch({
      workflowId: id,
      ownerId: auth.user.id,
      definition,
      ...prepared,
      definitionSha256: workflowDefinitionHash(definition),
      reason,
      snapshotAt,
    });
    if (reason === 'manual') this.websocketRepository.serverSend('WorkflowRunRequested', { workflowId: id });
    return this.mapBatch(batch);
  }
  async getBatches(auth: AuthDto, id: string): Promise<WorkflowBatchResponseDto[]> {
    await this.requireAccess({ auth, permission: Permission.WorkflowRead, ids: [id] });
    return (await this.workflowRepository.getBatches(id)).map((batch) => this.mapBatch(batch));
  }
  async getBatch(auth: AuthDto, id: string, batchId: string): Promise<WorkflowBatchResponseDto> {
    await this.requireAccess({ auth, permission: Permission.WorkflowRead, ids: [id] });
    const batch = (await this.workflowRepository.getBatches(id, batchId))[0];
    if (!batch) throw new BadRequestException('Workflow batch not found');
    return this.mapBatch(batch);
  }
  async cancelBatch(auth: AuthDto, id: string, batchId: string): Promise<WorkflowBatchResponseDto> {
    await this.requireAccess({ auth, permission: Permission.WorkflowUpdate, ids: [id] });
    await this.workflowRepository.cancelBatches(id, batchId);
    return this.getBatch(auth, id, batchId);
  }
  private mapBatch(batch: WorkflowBatch): WorkflowBatchResponseDto {
    const { id, workflowId, status, reason, total, completed, skipped, failed, error } = batch;
    return {
      id,
      workflowId,
      status,
      reason,
      total,
      completed,
      skipped,
      failed,
      error,
      createdAt: batch.createdAt.toISOString(),
      updatedAt: batch.updatedAt.toISOString(),
      finishedAt: batch.finishedAt?.toISOString() ?? null,
      snapshotAt: batch.snapshotAt.toISOString(),
    };
  }

  getTriggers(): LegacyWorkflowTriggerResponseDto[] {
    return getWorkflowTriggers().filter(
      (entry): entry is LegacyWorkflowTriggerResponseDto =>
        LegacyWorkflowTriggerSchema.safeParse(entry.trigger).success,
    );
  }

  async discovery(auth: AuthDto): Promise<WorkflowDiscoveryResponseDto> {
    const plugins = await this.pluginRepository.search({ enabled: true });
    // FL-1973: an action for a product this account does not have is left out, with every template using it
    const { frameleafCloud } = await this.getConfig({ withCache: true });
    const hasCloudBackup = auth.user.isAdmin && frameleafCloud.cloudBackup.enabled;
    const unavailableMethods = plugins.flatMap((plugin) =>
      plugin.methods
        .filter((method) => !hasCloudBackup && method.uiHints?.includes('NeedsCloudBackup'))
        .map((method) => asPluginKey({ pluginName: plugin.name, name: method.name })),
    );
    const all = plugins
      .flatMap((plugin) => plugin.templates.map((template) => mapTemplate(plugin, template)))
      .filter((template) => template.steps.every((step) => !unavailableMethods.includes(step.method)));
    const published = (template: (typeof all)[number]) => WorkflowTriggerSchema.safeParse(template.trigger).success;
    return {
      triggers: getWorkflowTriggers(),
      templates: all.filter((template) => published(template)),
      // FL-1972: the rest, with the trigger as text; event templates only for administrators, who alone use events
      otherTemplates: all.filter(
        (template) => !published(template) && (auth.user.isAdmin || !isFrameleafEventTrigger(template.trigger)),
      ),
      photoTriggers: getNewerPhotoTriggers(),
      unavailableMethods,
      // FL-819: administrators decide what leaves the server, so only they start workflows on events
      eventTriggers: auth.user.isAdmin ? getFrameleafEventTriggers() : [],
    };
  }

  /** FL-819: a workflow that starts on a Frameleaf event belongs to an administrator. */
  private assertMayUseTrigger(auth: AuthDto, definition: WorkflowDefinitionDocument) {
    if (isFrameleafEventTrigger(definition.trigger) && !auth.user.isAdmin) {
      throw new BadRequestException('Only an administrator can start a workflow when something happens in Frameleaf');
    }
  }

  async search(auth: AuthDto, dto: WorkflowSearchDto): Promise<WorkflowResponseDto[]> {
    const [workflows, methods] = await Promise.all([
      this.workflowRepository.search({ ...dto, userId: auth.user.id }),
      this.pluginRepository.getForValidation(),
    ]);
    return Promise.all(workflows.map((workflow) => this.map(workflow, methods)));
  }

  async get(auth: AuthDto, id: string): Promise<WorkflowResponseDto> {
    await this.requireAccess({ auth, permission: Permission.WorkflowRead, ids: [id] });
    const [workflow, methods] = await Promise.all([this.findOrFail(id), this.pluginRepository.getForValidation()]);
    return this.map(workflow, methods);
  }

  async share(auth: AuthDto, id: string): Promise<WorkflowShareResponseDto> {
    await this.requireAccess({ auth, permission: Permission.WorkflowRead, ids: [id] });
    const workflow = await this.findOrFail(id);
    return mapWorkflowShare(workflow, this.definitionOf(workflow));
  }

  async create(auth: AuthDto, dto: WorkflowCreateDto): Promise<WorkflowResponseDto> {
    const { steps, tree, layout, extra, trigger, source, schedule, ...workflowDto } = dto;
    const definition = this.parseDefinition({ trigger, extra, source, schedule, steps: steps ?? [], tree, layout });
    const methods = await this.pluginRepository.getForValidation();
    const enabled = workflowDto.enabled ?? true;
    this.assertMayUseTrigger(auth, definition);
    this.assertCanEnable(enabled, definition, methods);
    if (enabled) await this.assertRunTargets(auth, definition);
    const generated = this.signEventSteps(definition, methods);

    const workflow = await this.workflowRepository.create(
      { ...workflowDto, enabled, trigger: this.storedTrigger(definition), ownerId: auth.user.id },
      definition,
      this.runnableSteps(definition, methods),
    );
    return this.map(workflow, methods, generated);
  }

  async update(auth: AuthDto, id: string, dto: WorkflowUpdateDto): Promise<WorkflowResponseDto> {
    await this.requireAccess({ auth, permission: Permission.WorkflowUpdate, ids: [id] });

    const { steps, tree, layout, extra, trigger, source, schedule, ...workflowDto } = dto;
    const current = await this.findOrFail(id);
    const stored = this.definitionOf(current);
    const methods = await this.pluginRepository.getForValidation();
    // FL-1975: a list of actions alone would drop the blocks; only the tree replaces them
    if (steps !== undefined && !tree && needsAdvanced(stored)) {
      throw new BadRequestException('This automation uses blocks only Advanced can edit. Open it in Advanced.');
    }

    const changesDefinition =
      steps !== undefined ||
      tree !== undefined ||
      layout !== undefined ||
      extra !== undefined ||
      trigger !== undefined ||
      source !== undefined ||
      schedule !== undefined;
    let definition = changesDefinition
      ? this.parseDefinition({
          trigger: trigger ?? stored.trigger,
          source: source === undefined ? stored.source : source,
          schedule: schedule === undefined ? stored.schedule : schedule,
          extra: extra === undefined ? stored.extra : this.withStoredExtraCredentials(extra, stored.extra),
          steps: steps ? this.withStoredCredentials(steps, stored) : [],
          tree: tree ? this.withStoredCredentials(tree, stored) : steps ? undefined : stored.steps,
          layout: layout === undefined ? stored.layout : layout,
        })
      : stored;
    if (changesDefinition) {
      this.assertMayUseTrigger(auth, definition);
    }
    this.assertCanEnable(workflowDto.enabled ?? current.enabled, definition, methods);
    if (workflowDto.enabled ?? current.enabled) await this.assertRunTargets(auth, definition, id);
    let replaces = changesDefinition;
    let generated = changesDefinition ? this.signEventSteps(definition, methods) : undefined;
    if (!changesDefinition && workflowDto.enabled) {
      // enabled as it is stored: a step that can sign and has no secret yet (its plugin was off at the last
      // save and at start-up) gets one now, or its event messages would all be refused
      const signed = structuredClone(stored);
      generated = this.signEventSteps(signed, methods);
      if (generated.size > 0) {
        definition = signed;
        replaces = true;
      }
    }

    const workflow = await this.workflowRepository.update(
      id,
      { ...workflowDto, ...(changesDefinition && { trigger: this.storedTrigger(definition) }) },
      replaces ? { definition, steps: this.runnableSteps(definition, methods) } : undefined,
    );
    return this.map(workflow, methods, generated);
  }

  async delete(auth: AuthDto, id: string): Promise<void> {
    await this.requireAccess({ auth, permission: Permission.WorkflowDelete, ids: [id] });
    await this.workflowRepository.delete(id);
  }

  async getLogs(auth: AuthDto, id: string, dto: WorkflowGetLogsDto): Promise<WorkflowLogEntryDto[]> {
    await this.requireAccess({ auth, permission: Permission.WorkflowLogs, ids: [id] });
    const logs = await this.workflowRepository.getLogs(id, dto);
    // a log keeps the id that triggered it; one that is Locked media now is named only to an elevated
    // session (FL-34)
    const triggerIds = logs
      .map(({ triggerDataId }) => triggerDataId)
      .filter((triggerId): triggerId is string => !!triggerId);
    const lockedIds =
      getLockedOwnerId(auth) || triggerIds.length === 0
        ? new Set<string>()
        : await this.assetRepository.getLockedAssetIds(triggerIds);
    return logs.map((entry) => ({
      id: entry.id,
      at: entry.createdAt,
      result: entry.result,
      runId: entry.runId,
      attempt: entry.attempt ?? 0,
      errorCode: (entry.errorCode as WorkflowRunErrorCode | null) ?? undefined,
      error: entry.error ?? undefined,
      path: entry.path ?? undefined,
      triggerDataId: entry.triggerDataId && !lockedIds.has(entry.triggerDataId) ? entry.triggerDataId : undefined,
      lastStep: entry.step
        ? {
            index: entry.step.order,
            method: `${entry.step.pluginId}#${entry.step.methodName}`,
          }
        : undefined,
    }));
  }

  /**
   * FL-1979: the templates with the most photos they would help with, from counts made in the background.
   * A template already set up (its key in a workflow's `extra.template`) or dismissed is left out.
   */
  async getSuggestions(auth: AuthDto): Promise<WorkflowSuggestionResponseDto[]> {
    const userId = auth.user.id;
    const cached = this.suggestionCounts.get(userId);
    if (!cached?.refreshing && (!cached || Date.now() - cached.at > SUGGESTION_COUNTS_MS)) {
      const entry = cached ?? { at: 0, counts: new Map<string, number>() };
      entry.refreshing = this.countSuggestions(userId)
        .then((counts) => {
          entry.counts = counts;
          entry.at = Date.now();
        })
        .catch((error: unknown) => this.logger.warn(`Could not count automation suggestions: ${error}`))
        .finally(() => (entry.refreshing = undefined));
      this.suggestionCounts.set(userId, entry);
    }
    const counts = this.suggestionCounts.get(userId)!.counts;
    if (counts.size === 0) return [];
    const [workflows, metadata] = await Promise.all([
      this.workflowRepository.search({ userId }),
      this.userRepository.getMetadata(userId),
    ]);
    const left = new Set(getPreferences(metadata).automations.dismissedSuggestions);
    for (const workflow of workflows) {
      const key = this.definitionOf(workflow).extra?.template;
      if (typeof key === 'string') left.add(key);
    }
    return [...counts]
      .filter(([templateKey]) => !left.has(templateKey))
      .sort(([, a], [, b]) => b - a)
      .slice(0, SUGGESTIONS_SHOWN)
      .map(([templateKey, count]) => ({ templateKey, count }));
  }

  /** The suggestable templates that reach their minimum, counted one after another so a big library is not swamped. */
  private async countSuggestions(userId: string): Promise<Map<string, number>> {
    const plugins = await this.pluginRepository.search({ enabled: true });
    const counts = new Map<string, number>();
    for (const template of plugins.flatMap((plugin) => plugin.templates.map((entry) => mapTemplate(plugin, entry)))) {
      if (!template.suggest) continue;
      // the same photos a preview counts: Locked, hidden and sensitive ones never are
      const source = await this.prepareSource({ filter: template.suggest.filter }, new Date(), userId);
      const count = await this.workflowRepository.countSources(userId, source, [], []);
      if (count >= template.suggest.minimum) counts.set(template.key, count);
    }
    return counts;
  }

  async dismissSuggestion(auth: AuthDto, templateKey: string): Promise<void> {
    const userId = auth.user.id;
    await this.databaseRepository.withUserPreferencesLock(userId, async (tx) => {
      const preferences = getPreferences(await this.userRepository.getMetadata(userId, tx));
      const dismissed = preferences.automations.dismissedSuggestions;
      if (dismissed.includes(templateKey)) return;
      // ponytail: kept forever; a few hundred template keys at most
      preferences.automations.dismissedSuggestions = [...dismissed, templateKey];
      await this.userRepository.upsertMetadata(
        userId,
        { key: UserMetadataKey.Preferences, value: getPreferencesPartial(preferences) },
        tx,
      );
    });
  }

  /**
   * FL-1976: the photos the owner's automations asked about. A photo the privacy gate would keep from an
   * automation (Locked, hidden, sensitive, deleted) is left out, as its run ends when it resumes.
   */
  async getApprovals(auth: AuthDto): Promise<WorkflowApprovalResponseDto[]> {
    const approvals: WorkflowApprovalResponseDto[] = [];
    // ponytail: one privacy check a row, for at most 100 rows; join it into the query if the list grows
    for (const row of await this.workflowRepository.getApprovals(auth.user.id)) {
      if (await this.workflowRepository.isWorkflowEligible(row.assetId, { requireEnrichment: false })) {
        approvals.push({
          id: row.id,
          workflowId: row.workflowId,
          workflowName: row.workflowName ?? '',
          assetId: row.assetId,
          askedAt: row.createdAt.toISOString(),
          answerBy: row.resumeAt.toISOString(),
        });
      }
    }
    return approvals;
  }

  async answerApproval(auth: AuthDto, id: string, answer: 'yes' | 'no'): Promise<void> {
    if (!(await this.workflowRepository.answerApproval(auth.user.id, id, answer))) {
      throw new BadRequestException('This request was already answered, or is no longer waiting.');
    }
  }

  async getWaiting(auth: AuthDto, id: string): Promise<WorkflowWaitingResponseDto> {
    await this.requireAccess({ auth, permission: Permission.WorkflowRead, ids: [id] });
    return { count: await this.workflowRepository.countWaiting(id) };
  }

  async cancelWaiting(auth: AuthDto, id: string): Promise<void> {
    await this.requireAccess({ auth, permission: Permission.WorkflowUpdate, ids: [id] });
    await this.workflowRepository.cancelWaiting(id);
  }

  /**
   * Runs a logged run again for the photo that started it, as a new attempt of the same run. Only an
   * enabled workflow (or, FL-1970, a photo of a one-time run on the library) whose whole definition can run is retried; the privacy gate applies again when
   * the job runs.
   */
  async retryRun(auth: AuthDto, id: string, runId: string): Promise<void> {
    await this.requireAccess({ auth, permission: Permission.WorkflowUpdate, ids: [id] });
    const [workflow, methods, run] = await Promise.all([
      this.findOrFail(id),
      this.pluginRepository.getForValidation(),
      this.workflowRepository.getLatestRunAttempt(id, runId),
    ]);
    if (!run?.triggerDataId || isFrameleafEventTrigger(this.definitionOf(workflow).trigger)) {
      throw new BadRequestException('This run cannot be retried');
    }
    // FL-1970: a photo of a one-time run on the library is retried while the workflow is off, as the run
    // itself could start then; any other run of a workflow that is off is not
    const runsWhileOff = !workflow.enabled && (await this.workflowRepository.isManualBatchRun(id, runId));
    if (!workflow.enabled && !runsWhileOff) {
      throw new BadRequestException('Enable this workflow before retrying a run');
    }
    const [issue] = workflowIssues(this.definitionOf(workflow), methods);
    if (issue) {
      throw new BadRequestException(issue.message);
    }
    await this.jobRepository.queue({
      name: JobName.WorkflowAssetTrigger,
      // FL-179: its own execution id, so the retry runs every step again, whatever an earlier attempt completed
      data: {
        workflowId: id,
        assetId: run.triggerDataId,
        runId,
        attempt: (run.attempt ?? 0) + 1,
        manual: true,
        // FL-1977: the retry carries on down the path the photo was on
        ...(run.path && { path: run.path }),
        ...(runsWhileOff && { runsWhileOff: true }),
        executionId: crypto.randomUUID(),
      },
    });
  }

  /**
   * FL-1631 (TM-7): every message about a Frameleaf event is signed. A step of an event workflow that
   * can sign (its parameters have a `secret`) and has none gets a new one. Returns the secrets made, by
   * step id, so the save that made them can show each once; afterwards they are never read back.
   * Workflows on a photo keep the choice: a signed message follows the stricter event rules (https
   * only, no redirects), which would stop webhooks that work today.
   */
  private signEventSteps(definition: WorkflowDefinitionDocument, methods: WorkflowMethodDefinition[]) {
    const generated = new Map<string, string>();
    if (!isFrameleafEventTrigger(definition.trigger)) {
      return generated;
    }
    for (const step of workflowActions(definition.steps)) {
      const secret = step.config?.secret;
      if (
        resolveDefinitionMethod(methods, step.method)?.schema?.properties?.secret &&
        !(typeof secret === 'string' && secret.trim())
      ) {
        const value = this.cryptoRepository.randomBytesAsText(32);
        step.config = { ...step.config, secret: value };
        generated.set(step.id, value);
      }
    }
    return generated;
  }

  /**
   * FL-1631: event webhooks saved before a secret was required get one, so their messages keep going
   * out and are signed from now on. Nobody has seen that secret; a receiver that wants to check the
   * signature has its administrator type a new one into the step.
   */
  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  async onBootstrap(): Promise<void> {
    try {
      const methods = await this.pluginRepository.getForValidation();
      for (const trigger of FRAMELEAF_EVENT_TRIGGERS) {
        for (const workflow of await this.workflowRepository.search({ trigger })) {
          const definition = structuredClone(this.definitionOf(workflow));
          if (this.signEventSteps(definition, methods).size > 0) {
            // only if nobody saved it since it was read here: a save made meanwhile is never overwritten
            await this.workflowRepository.update(
              workflow.id,
              {},
              { definition, steps: this.runnableSteps(definition, methods) },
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

  private async map(workflow: StoredWorkflow, methods: WorkflowMethodDefinition[], generated?: Map<string, string>) {
    const definition = this.definitionOf(workflow);
    const response = mapWorkflow(workflow, definition, workflowIssues(definition, methods));
    for (const step of response.steps) {
      const generatedSecret = generated?.get(step.id);
      if (generatedSecret) {
        step.generatedSecret = generatedSecret;
      }
    }
    if (definition.schedule && workflow.enabled && response.issues.length === 0) {
      const { timezone } = await this.capabilities();
      response.nextRunAt =
        (await this.workflowRepository.getSchedule(workflow.id))?.nextAt.toISOString() ??
        nextWorkflowOccurrence(definition.schedule, new Date(), timezone).toISOString();
    }
    return response;
  }

  /** The stored definition, or for a workflow stored before definitions were kept, its steps. */
  private definitionOf(workflow: StoredWorkflow): WorkflowDefinitionDocument {
    return workflow.definition ?? definitionFromSteps(workflow.trigger, workflow.steps);
  }

  private parseDefinition(input: WorkflowDefinitionInput) {
    try {
      return toDefinition(input);
    } catch (error) {
      throw new BadRequestException((error as Error).message);
    }
  }

  /** An edited step without a credential keeps the stored one, when it is the same step and method. */
  private withStoredCredentials<T extends WorkflowDefinitionInput['steps'] | unknown[]>(
    steps: T,
    stored: WorkflowDefinitionDocument,
  ): T {
    const byId = new Map(workflowActions(stored.steps).map((step) => [step.id, step]));
    const seen = new Set<string>();
    // FL-1975: the actions inside a block's paths keep their credentials too
    const restore = (nodes: unknown[]): unknown[] =>
      nodes.map((node) => {
        if (!node || typeof node !== 'object' || Array.isArray(node)) return node;
        const item = node as Record<string, unknown>;
        if (typeof item.kind === 'string') {
          return Array.isArray(item.paths)
            ? {
                ...item,
                paths: item.paths.map((path) =>
                  path && typeof path === 'object' && Array.isArray((path as { steps?: unknown }).steps)
                    ? { ...path, steps: restore((path as { steps: unknown[] }).steps) }
                    : path,
                ),
              }
            : item;
        }
        return restoreStep(item as WorkflowDefinitionInput['steps'][number]);
      });
    const restoreStep = (step: WorkflowDefinitionInput['steps'][number]) => {
      const previous = typeof step.id === 'string' && !seen.has(step.id) ? byId.get(step.id) : undefined;
      if (typeof step.id === 'string') {
        seen.add(step.id);
      }
      try {
        return previous && previous.method === step.method
          ? {
              ...step,
              config: restoreCredentials(step.config, previous.config),
              // additional fields left out are kept as stored; sent ones keep the stored credentials they omit
              extra:
                step.extra === undefined
                  ? previous.extra
                  : (restoreCredentials(step.extra, previous.extra) ?? undefined),
            }
          : step;
      } catch (error) {
        throw new BadRequestException((error as Error).message);
      }
    };
    return restore(steps) as T;
  }

  /** Workflow-level additional fields are returned without credentials, so a saved copy keeps the stored ones. */
  private withStoredExtraCredentials(extra: WorkflowDefinitionInput['extra'], stored: Record<string, unknown>) {
    try {
      return restoreCredentials(extra ?? null, stored);
    } catch (error) {
      throw new BadRequestException((error as Error).message);
    }
  }

  private assertCanEnable(
    enabled: boolean,
    definition: WorkflowDefinitionDocument,
    methods: WorkflowMethodDefinition[],
  ) {
    if (!enabled) {
      return;
    }
    const [issue] = workflowIssues(definition, methods);
    if (issue) {
      throw new BadRequestException(`Pause this workflow before saving. ${issue.message}`);
    }
  }

  /** The shared workflow table only holds triggers this server offers; an unavailable one is kept in the definition. */
  private storedTrigger(definition: WorkflowDefinitionDocument): WorkflowTrigger {
    return isKnownTrigger(definition.trigger) ? definition.trigger : WorkflowTrigger.AssetCreate;
  }

  /** The steps an installed plugin can run for this trigger, at their positions in the definition. */
  private runnableSteps(
    definition: WorkflowDefinitionDocument,
    methods: WorkflowMethodDefinition[],
  ): WorkflowStepUpsert[] {
    const trigger = isKnownTrigger(definition.trigger) ? definition.trigger : undefined;
    return workflowActions(definition.steps).flatMap((step, order) => {
      const method = resolveDefinitionMethod(methods, step.method);
      if (!method || !trigger || !isMethodCompatible(method, trigger)) {
        return [];
      }
      return [{ id: step.id, order, enabled: step.enabled, config: step.config as any, pluginMethodId: method.id }];
    });
  }

  private findOrFail(id: string) {
    return findOrFail(() => this.workflowRepository.get(id), 'Workflow');
  }
}
