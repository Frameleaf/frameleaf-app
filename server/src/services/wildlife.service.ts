import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { setTimeout as delay } from 'node:timers/promises';
import type { SystemConfig } from 'src/config.js';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { DesktopClipReadGuard } from 'src/repositories/desktop-clip-index.repository.js';
import type { ArgOf } from 'src/repositories/event.repository.js';
import type { MlSelection } from 'src/repositories/machine-learning.repository.js';
import { SPECIES_LABELS, SpeciesGroup } from 'src/constants/species-labels.js';
import { OnEvent } from 'src/decorators.js';
import {
  WildlifeAssetDto,
  WildlifeAssetUpdateDto,
  WildlifeAssetsPageDto,
  WildlifeAssetsQueryDto,
  WildlifeNameDto,
  WildlifeStatusDto,
  WildlifeSummaryDto,
} from 'src/dtos/wildlife.dto.js';
import { FrameleafWorker, Permission, SystemMetadataKey } from 'src/enum.js';
import { publishJobResult, queueExecution } from 'src/queue/context.js';
import { JobDependencyUnavailable, deferJobUntilDependency } from 'src/queue/dependency.js';
import { BaseService } from 'src/services/base.service.js';
import { l2Normalize, parseEmbedding } from 'src/utils/embedding.js';
import { getHiddenContentQueryOptions } from 'src/utils/hidden-content.js';
import { isSmartSearchEnabled } from 'src/utils/misc.js';
import {
  PET_LABELS,
  WILDLIFE_GATES,
  WILDLIFE_KEY,
  WildlifeRecord,
  WildlifeVocabulary,
  closestSpecies,
  findSpecies,
  gatePrompt,
  nameSpecies,
  speciesPrompt,
  wildlifeSetting,
} from 'src/utils/wildlife.js';

export type WildlifeProgress = {
  running: boolean;
  cursor: string | null;
  checked: number;
  total: number;
  scope: string;
  /** Bumped by every new pass, so a pass already running notices it was restarted and follows the new one. */
  generation?: number;
  /** The pass stopped on an error; it carries on from `cursor` after a short wait or a restart. */
  failed?: boolean;
  /** The pass paused because visual search was turned off; it carries on once visual search returns. */
  paused?: boolean;
};

type NameOptions = { minSimilarity: number; scope: 'all' | 'birds' };

const VOCABULARY = new Map<string, Promise<WildlifeVocabulary>>();
const QUEUE_VOCABULARY = new Map<string, WildlifeVocabulary>();
// One encode in flight per queue key, with the signal of the job that started it (FL-2361 pattern):
// without it every smart-search postprocess job after startup sends its own ~800 text requests at once.
const QUEUE_ENCODING = new Map<string, { promise: Promise<WildlifeVocabulary>; owner?: AbortSignal }>();
const BATCH = 500;

/** Waits for a shared encode while still answering to this job's own cancellation. */
const waitOwnSignal = <T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> => {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    promise
      .then(resolve)
      .catch(reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
};
// ponytail: a short rest between batches so a million-photo pass never hogs the database; each embedding is read once.
const BATCH_PAUSE_MS = 200;
// ponytail: a plain key, not a SystemMetadataKey member: src/enum.ts is pinned by the schema catalog provenance
const PROGRESS_KEY = 'wildlife-naming' as SystemMetadataKey;
const RETRY_MS = 10 * 60 * 1000;

/**
 * FL-1002: names birds and wildlife in photos from the photo's existing visual-search embedding (no new model:
 * the server's own CLIP model, from the Frameleaf mirror). Off until an administrator turns it on. Turning it
 * off hides every name and keeps it. A name the owner chose, or removed, is never overwritten.
 */
@Injectable()
export class WildlifeService extends BaseService {
  private passRunning = false;

  /**
   * Name one photo as its embedding is made (called after zero-shot tagging, with its job's read guard so the
   * name is written only if that job's result is accepted). Rethrows `JobDependencyUnavailable` inside queued
   * jobs so dependency deferrals propagate cleanly; logs and swallows all other best-effort errors.
   */
  async nameAsset(assetId: string, embedding: string, read?: DesktopClipReadGuard): Promise<void> {
    try {
      const { machineLearning } = await this.getConfig({ withCache: true });
      if (!wildlifeSetting(machineLearning.clip).enabled || !isSmartSearchEnabled(machineLearning)) {
        return;
      }
      const vector = parseEmbedding(embedding);
      if (!vector) {
        return;
      }
      const vocabulary = await this.vocabulary();
      const previous = (await this.searchRepository.getWildlifeRecords([assetId])).get(assetId);
      const write = () => this.apply(assetId, vector, vocabulary, this.nameOptions(machineLearning), previous);
      await (read ? publishJobResult(() => read.publish(write)) : write());
    } catch (error) {
      if (error instanceof JobDependencyUnavailable && queueExecution.getStore()) {
        throw error;
      }
      this.logger.warn(
        `Wildlife naming failed for asset ${assetId}: ${error instanceof Error ? error.message : error}`,
      );
    }
  }

  @OnEvent({ name: 'ConfigUpdate', workers: [FrameleafWorker.Microservices], server: true })
  onConfigUpdate({ oldConfig, newConfig }: ArgOf<'ConfigUpdate'>) {
    const before = wildlifeSetting(oldConfig.machineLearning.clip);
    const after = wildlifeSetting(newConfig.machineLearning.clip);
    const smartBefore = isSmartSearchEnabled(oldConfig.machineLearning);
    const smartAfter = isSmartSearchEnabled(newConfig.machineLearning);
    if (after.enabled && (!before.enabled || before.scope !== after.scope)) {
      this.startPass(after.scope).catch((error) => this.passFailed(error));
    } else if (after.enabled && smartAfter && !smartBefore) {
      this.resumePendingForScope(after.scope).catch((error) => this.passFailed(error));
    }
  }

  private async getProgress() {
    return (await this.systemMetadataRepository.get(PROGRESS_KEY)) as WildlifeProgress | null;
  }

  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  async onBootstrap() {
    const progress = await this.getProgress();
    const { machineLearning } = await this.getConfig({ withCache: false });
    const { enabled, scope } = wildlifeSetting(machineLearning.clip);
    if (!enabled) {
      return;
    }
    const smartOn = isSmartSearchEnabled(machineLearning);
    // turned on in a config file (no ConfigUpdate is sent then), or its scope changed: a fresh pass
    if (!progress || progress.scope !== scope) {
      if (smartOn) {
        this.startPass(scope).catch((error) => this.passFailed(error));
      }
    } else if (progress.running || progress.failed || (progress.paused && smartOn)) {
      this.resume().catch((error) => this.passFailed(error));
    }
  }

  async getStatus(auth: AuthDto): Promise<WildlifeStatusDto> {
    const { machineLearning } = await this.getConfig({ withCache: true });
    const { enabled, scope } = wildlifeSetting(machineLearning.clip);
    const progress = await this.getProgress();
    // a stopped pass will carry on, so it reads as still working, never as done
    const running = enabled && !!(progress?.running || progress?.failed);
    const { species } = enabled ? await this.getSummary(auth) : { species: [] };
    return {
      enabled,
      scope,
      running,
      // how many photos the server holds is for administrators only
      checked: auth.user.isAdmin ? (progress?.checked ?? 0) : 0,
      total: auth.user.isAdmin ? (progress?.total ?? 0) : 0,
      named: species.reduce((sum, { count }) => sum + count, 0),
      kinds: species.length,
    };
  }

  async getSummary(auth: AuthDto): Promise<WildlifeSummaryDto> {
    const groups = await this.namedGroups();
    if (!groups) {
      return { groups: [], species: [] };
    }
    // not cached: a photo locked a moment ago must drop out of the counts at once
    const species = await this.searchRepository.getWildlifeCounts(
      auth.user.id,
      getHiddenContentQueryOptions(auth),
      groups,
    );
    const totals = new Map<string, number>();
    for (const { group, count } of species) {
      totals.set(group, (totals.get(group) ?? 0) + count);
    }
    return {
      groups: [...totals].map(([group, count]) => ({ group, count })).toSorted((a, b) => b.count - a.count),
      species,
    };
  }

  getNames(): WildlifeNameDto[] {
    return SPECIES_LABELS.map(({ name, group }) => ({ name, group }));
  }

  async getAsset(auth: AuthDto, id: string): Promise<WildlifeAssetDto> {
    await this.requireAccess({ auth, permission: Permission.AssetRead, ids: [id] });
    const canEdit = await this.isOwner(auth, id);
    const groups = await this.namedGroups();
    const record = groups ? (await this.searchRepository.getWildlifeRecords([id])).get(id) : undefined;
    // while only birds are named, an earlier automatic name of another kind is not shown
    const shown = record?.source !== 'auto' || (record.group !== null && groups?.includes(record.group));
    if (!record || record.source === 'none' || !record.name || !shown) {
      return { name: null, group: null, source: record?.source === 'none' ? 'none' : null, canEdit };
    }
    return { name: record.name, group: record.group, source: record.source, canEdit };
  }

  /** The closest names for this photo, best first, for the "Not right?" picker. */
  async getChoices(auth: AuthDto, id: string): Promise<WildlifeNameDto[]> {
    await this.requireAccess({ auth, permission: Permission.AssetRead, ids: [id] });
    const persisted = await this.searchRepository.getEmbedding(id);
    const vector = persisted ? parseEmbedding(persisted.embedding) : undefined;
    if (!vector || !(await this.namedGroups())) {
      return [];
    }
    return closestSpecies(vector, await this.vocabulary());
  }

  /** The owner names the photo, or says it isn't wildlife (name null): either is remembered for good. */
  async setAsset(auth: AuthDto, id: string, { name }: WildlifeAssetUpdateDto): Promise<WildlifeAssetDto> {
    await this.requireOwner(auth, id);
    const previous = (await this.searchRepository.getWildlifeRecords([id])).get(id);
    const species = name === null ? undefined : findSpecies(name);
    if (name !== null && !species) {
      throw new BadRequestException('Choose a name from the list');
    }
    const next: WildlifeRecord = {
      name: species?.name ?? null,
      group: species?.group ?? null,
      source: species ? 'user' : 'none',
      autoName: previous?.autoName ?? (previous?.source === 'auto' ? previous.name : null),
      autoGroup: previous?.autoGroup ?? (previous?.source === 'auto' ? previous.group : null),
    };
    await this.assetRepository.upsertMetadata(id, [{ key: WILDLIFE_KEY, value: next }]);
    return this.getAsset(auth, id);
  }

  /** Undo the owner's correction: back to what Frameleaf found, or no name. */
  async resetAsset(auth: AuthDto, id: string): Promise<WildlifeAssetDto> {
    await this.requireOwner(auth, id);
    const previous = (await this.searchRepository.getWildlifeRecords([id])).get(id);
    if (previous?.autoName) {
      const restored: WildlifeRecord = {
        name: previous.autoName,
        group: previous.autoGroup,
        source: 'auto',
        autoName: previous.autoName,
        autoGroup: previous.autoGroup,
      };
      await this.assetRepository.upsertMetadata(id, [{ key: WILDLIFE_KEY, value: restored }]);
    } else if (previous) {
      await this.assetRepository.deleteMetadataByKey(id, WILDLIFE_KEY);
    }
    return this.getAsset(auth, id);
  }

  async getAssets(auth: AuthDto, dto: WildlifeAssetsQueryDto): Promise<WildlifeAssetsPageDto> {
    const groups = await this.namedGroups();
    if (!groups || (!dto.name && !dto.group)) {
      return { total: 0, assetIds: [], nextPage: null };
    }
    const offset = (dto.page - 1) * dto.size;
    const { total, assetIds } = await this.searchRepository.getWildlifeAssets(
      auth.user.id,
      getHiddenContentQueryOptions(auth),
      { name: dto.name, group: dto.group, groups, offset, limit: dto.size },
    );
    return { total, assetIds, nextPage: offset + assetIds.length < total ? dto.page + 1 : null };
  }

  /* ---------------- the pass over photos already in the library ---------------- */

  private async startPass(scope: string) {
    const previous = await this.getProgress();
    const total = await this.searchRepository.countEmbeddings();
    await this.systemMetadataRepository.set(PROGRESS_KEY, {
      running: true,
      cursor: null,
      checked: 0,
      total,
      scope,
      generation: (previous?.generation ?? 0) + 1,
      failed: false,
      paused: false,
    });
    // a pass already running reads the new generation at its next batch and starts over from the beginning
    await this.runPass();
  }

  /** One pass in asset order, a batch at a time, resuming from the saved cursor after a restart. */
  private async runPass() {
    if (this.passRunning) {
      return;
    }
    this.passRunning = true;
    try {
      for (;;) {
        const progress = await this.getProgress();
        const { machineLearning } = await this.getConfig({ withCache: false });
        const wildlifeOn = wildlifeSetting(machineLearning.clip).enabled;
        const smartOn = isSmartSearchEnabled(machineLearning);
        if (!progress?.running || !wildlifeOn || !smartOn) {
          if (progress?.running) {
            await this.systemMetadataRepository.set(PROGRESS_KEY, {
              ...progress,
              running: false,
              paused: wildlifeOn && !smartOn,
            });
          }
          return;
        }
        const rows = await this.searchRepository.getEmbeddingPage(progress.cursor, BATCH);
        const vocabulary = await this.vocabulary();
        const options = this.nameOptions(machineLearning);
        const records = await this.searchRepository.getWildlifeRecords(rows.map(({ assetId }) => assetId));
        for (const row of rows) {
          const vector = parseEmbedding(row.embedding);
          if (vector) {
            await this.apply(row.assetId, vector, vocabulary, options, records.get(row.assetId));
          }
        }
        // only if no new pass started meanwhile; if one did, follow it from its own beginning
        const saved = await this.systemMetadataRepository.setWhere(
          PROGRESS_KEY,
          {
            ...progress,
            running: rows.length === BATCH,
            failed: false,
            paused: false,
            cursor: rows.at(-1)?.assetId ?? progress.cursor,
            checked: progress.checked + rows.length,
          },
          'generation',
          progress.generation,
        );
        if (!saved) {
          continue;
        }
        if (rows.length < BATCH) {
          return;
        }
        await delay(BATCH_PAUSE_MS);
      }
    } catch (error) {
      await this.passFailed(error);
    } finally {
      this.passRunning = false;
    }
  }

  /** Stopped, not stuck: the pass keeps its place and carries on after a short wait (or at the next start). */
  private async passFailed(error: unknown) {
    this.logger.warn(`Wildlife naming pass stopped: ${error instanceof Error ? error.message : error}`);
    try {
      const progress = await this.getProgress();
      if (progress) {
        await this.systemMetadataRepository.set(PROGRESS_KEY, {
          ...progress,
          running: false,
          failed: true,
        });
      }
    } catch {
      // the next start resumes from what was saved last
    }
    setTimeout(() => void this.resume().catch((error_) => this.passFailed(error_)), RETRY_MS).unref();
  }

  /** Resume an unfinished pass once visual search becomes available again; completed passes stay untouched. */
  private async resumePendingForScope(scope: string) {
    const progress = await this.getProgress();
    if (!progress || progress.scope !== scope) {
      await this.startPass(scope);
      return;
    }
    if (progress.running || progress.failed || progress.paused) {
      await this.resume();
    }
  }

  /** Carry on a stopped, paused, or unfinished pass from its saved place. */
  private async resume() {
    const progress = await this.getProgress();
    if (!progress || (!progress.running && !progress.failed && !progress.paused)) {
      return;
    }
    await this.systemMetadataRepository.set(PROGRESS_KEY, {
      ...progress,
      running: true,
      failed: false,
      paused: false,
    });
    await this.runPass();
  }

  /* ---------------- internals ---------------- */

  /** Write Frameleaf's name for one photo; never over a name the owner chose or removed (checked again on write). */
  private async apply(
    assetId: string,
    vector: Float32Array,
    vocabulary: WildlifeVocabulary,
    options: NameOptions,
    previous: WildlifeRecord | undefined,
  ) {
    if (previous && previous.source !== 'auto') {
      return;
    }
    const found = nameSpecies(vector, vocabulary, options);
    if (!found) {
      if (previous) {
        await this.searchRepository.setAutoWildlife(assetId, null);
      }
      return;
    }
    if (previous?.name === found.name) {
      return;
    }
    await this.searchRepository.setAutoWildlife(assetId, {
      name: found.name,
      group: found.group,
      source: 'auto',
      autoName: found.name,
      autoGroup: found.group,
    });
  }

  private nameOptions(machineLearning: SystemConfig['machineLearning']): NameOptions {
    return {
      minSimilarity: machineLearning.clip.zeroShotTagging.minSimilarity,
      scope: wildlifeSetting(machineLearning.clip).scope,
    };
  }

  /** The groups being named, or undefined while naming is off. */
  private async namedGroups(): Promise<string[] | undefined> {
    const { machineLearning } = await this.getConfig({ withCache: true });
    const { enabled, scope } = wildlifeSetting(machineLearning.clip);
    if (!enabled) {
      return undefined;
    }
    return scope === 'birds' ? ['Birds'] : Object.keys(WILDLIFE_GATES);
  }

  private async isOwner(auth: AuthDto, id: string) {
    const [asset] = await this.assetRepository.getByIds([id]);
    return asset?.ownerId === auth.user.id;
  }

  private async requireOwner(auth: AuthDto, id: string) {
    await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids: [id] });
    if (!(await this.isOwner(auth, id))) {
      throw new ForbiddenException('Only the owner can change this name');
    }
  }

  /**
   * The gate, pet and species prompts encoded once per CLIP model and producer, as zero-shot tagging does: a new
   * model revision is encoded afresh, and a queued job keeps its own destination and is never handed another
   * job's request (which a cancelled job could fail). A failed encoding is tried again next time.
   */
  private async vocabulary(): Promise<WildlifeVocabulary> {
    const { machineLearning } = await this.getConfig({ withCache: true });
    const { modelName } = machineLearning.clip;
    const producer = await this.machineLearningRepository.clipCacheKey(modelName);
    const execution = queueExecution.getStore();
    if (execution) {
      const selection = await this.selectClipTextDestination();
      const key = `${selection.destinationId}/${modelName}/${producer}`;
      for (;;) {
        const ready = QUEUE_VOCABULARY.get(key);
        if (ready) {
          return ready;
        }
        const inflight = QUEUE_ENCODING.get(key);
        if (!inflight) {
          break;
        }
        try {
          return await waitOwnSignal(inflight.promise, execution.signal);
        } catch (error) {
          execution.signal.throwIfAborted();
          if (!inflight.owner?.aborted) {
            if (error instanceof JobDependencyUnavailable) {
              deferJobUntilDependency(error.reason);
            }
            throw error;
          }
        }
      }
      const promise = this.encodeVocabulary(modelName, selection, execution.signal).then((encoded) => {
        if (QUEUE_VOCABULARY.size >= 16) {
          QUEUE_VOCABULARY.clear();
        }
        QUEUE_VOCABULARY.set(key, encoded);
        return encoded;
      });
      const entry = { promise, owner: execution.signal };
      QUEUE_ENCODING.set(key, entry);
      try {
        return await promise;
      } finally {
        if (QUEUE_ENCODING.get(key) === entry) {
          QUEUE_ENCODING.delete(key);
        }
      }
    }
    const key = `${modelName}/${producer}`;
    const cached = VOCABULARY.get(key);
    if (cached) {
      return cached;
    }
    const promise = this.encodeVocabulary(modelName).catch((error) => {
      VOCABULARY.delete(key);
      throw error;
    });
    VOCABULARY.set(key, promise);
    return promise;
  }

  private async encodeVocabulary(
    modelName: string,
    admitted?: MlSelection,
    signal?: AbortSignal,
  ): Promise<WildlifeVocabulary> {
    this.logger.log(`Encoding ${SPECIES_LABELS.length} wildlife names for model ${modelName}`);
    const selection = admitted ?? (await this.selectClipTextDestination());
    const gateEntries: Array<{ group: SpeciesGroup; prompt: string }> = [];
    for (const [group, labels] of Object.entries(WILDLIFE_GATES) as [SpeciesGroup, string[]][]) {
      for (const label of labels) {
        gateEntries.push({ group, prompt: gatePrompt(label) });
      }
    }
    const petPrompts = PET_LABELS.map((label) => gatePrompt(label));
    const speciesPrompts = SPECIES_LABELS.map(({ name, group }) => speciesPrompt(name, group));
    const prompts = [...gateEntries.map((entry) => entry.prompt), ...petPrompts, ...speciesPrompts];
    const encoded = await this.machineLearningRepository.encodeTextBatch(selection, prompts, { modelName }, signal);
    const decodeAt = (index: number): Float32Array => {
      const parsed = parseEmbedding(encoded[index]);
      if (!parsed) {
        throw new Error(`Could not encode "${prompts[index]}"`);
      }
      return l2Normalize(parsed);
    };

    let offset = 0;
    const gates: WildlifeVocabulary['gates'] = gateEntries.map(({ group }) => ({
      group,
      embedding: decodeAt(offset++),
    }));
    const pets: Float32Array[] = petPrompts.map(() => decodeAt(offset++));
    const species: WildlifeVocabulary['species'] = SPECIES_LABELS.map(({ name, group }) => ({
      name,
      group,
      embedding: decodeAt(offset++),
    }));
    return { gates, pets, species };
  }
}
