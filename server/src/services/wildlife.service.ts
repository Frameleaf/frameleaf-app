import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { setTimeout as delay } from 'node:timers/promises';
import type { SystemConfig } from 'src/config.js';
import type { AuthDto } from 'src/dtos/auth.dto.js';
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
import { queueExecution } from 'src/queue/context.js';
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
} from 'src/utils/wildlife.js';

export type WildlifeProgress = {
  running: boolean;
  cursor: string | null;
  checked: number;
  total: number;
  scope: string;
  /** Bumped by every new pass, so a pass already running notices it was restarted and follows the new one. */
  generation?: number;
};

type NameOptions = { minSimilarity: number; scope: 'all' | 'birds' };

const VOCABULARY = new Map<string, Promise<WildlifeVocabulary>>();
const QUEUE_VOCABULARY = new Map<string, WildlifeVocabulary>();
const BATCH = 500;
// ponytail: a short rest between batches so a million-photo pass never hogs the database; each embedding is read once.
const BATCH_PAUSE_MS = 200;
// ponytail: the counts behind the chips and the status line are kept per person (and what their session hides)
// for five minutes; the owner's own corrections clear them. Move to a shared cache if the server ever runs twice.
const SUMMARY_CACHE_MS = 5 * 60 * 1000;

/**
 * FL-1002: names birds and wildlife in photos from the photo's existing visual-search embedding (no new model:
 * the server's own CLIP model, from the Frameleaf mirror). Off until an administrator turns it on. Turning it
 * off hides every name and keeps it. A name the owner chose, or removed, is never overwritten.
 */
@Injectable()
export class WildlifeService extends BaseService {
  private passRunning = false;
  private summaries = new Map<string, { at: number; summary: WildlifeSummaryDto }>();

  /** Name one photo as its embedding is made (called after zero-shot tagging). Never throws. */
  async nameAsset(assetId: string, embedding: string): Promise<void> {
    try {
      const { machineLearning } = await this.getConfig({ withCache: true });
      const { wildlife } = machineLearning.clip;
      if (!wildlife.enabled || !isSmartSearchEnabled(machineLearning)) {
        return;
      }
      const vector = parseEmbedding(embedding);
      if (!vector) {
        return;
      }
      const previous = (await this.searchRepository.getWildlifeRecords([assetId])).get(assetId);
      await this.apply(assetId, vector, await this.vocabulary(), this.nameOptions(machineLearning), previous);
    } catch (error) {
      this.logger.warn(
        `Wildlife naming failed for asset ${assetId}: ${error instanceof Error ? error.message : error}`,
      );
    }
  }

  @OnEvent({ name: 'ConfigUpdate', workers: [FrameleafWorker.Microservices], server: true })
  onConfigUpdate({ oldConfig, newConfig }: ArgOf<'ConfigUpdate'>) {
    const before = oldConfig.machineLearning.clip.wildlife;
    const after = newConfig.machineLearning.clip.wildlife;
    if (after.enabled && (!before.enabled || before.scope !== after.scope)) {
      void this.startPass(after.scope);
    }
  }

  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  async onBootstrap() {
    const progress = await this.systemMetadataRepository.get(SystemMetadataKey.WildlifeNaming);
    if (progress?.running) {
      void this.runPass();
    }
  }

  async getStatus(auth: AuthDto): Promise<WildlifeStatusDto> {
    const { machineLearning } = await this.getConfig({ withCache: true });
    const { enabled, scope } = machineLearning.clip.wildlife;
    const progress = await this.systemMetadataRepository.get(SystemMetadataKey.WildlifeNaming);
    const { species } = enabled ? await this.getSummary(auth) : { species: [] };
    return {
      enabled,
      scope,
      running: enabled && !!progress?.running,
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
    const hidden = getHiddenContentQueryOptions(auth);
    const key = `${auth.user.id}|${groups.join(',')}|${JSON.stringify(hidden)}`;
    const cached = this.summaries.get(key);
    if (cached && Date.now() - cached.at < SUMMARY_CACHE_MS) {
      return cached.summary;
    }
    const species = await this.searchRepository.getWildlifeCounts(auth.user.id, hidden, groups);
    const totals = new Map<string, number>();
    for (const { group, count } of species) {
      totals.set(group, (totals.get(group) ?? 0) + count);
    }
    const summary = {
      groups: [...totals].map(([group, count]) => ({ group, count })).toSorted((a, b) => b.count - a.count),
      species,
    };
    this.summaries.set(key, { at: Date.now(), summary });
    return summary;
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
    this.forget(auth.user.id);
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
    this.forget(auth.user.id);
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
    const previous = await this.systemMetadataRepository.get(SystemMetadataKey.WildlifeNaming);
    const total = await this.searchRepository.countEmbeddings();
    await this.systemMetadataRepository.set(SystemMetadataKey.WildlifeNaming, {
      running: true,
      cursor: null,
      checked: 0,
      total,
      scope,
      generation: (previous?.generation ?? 0) + 1,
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
        const progress = await this.systemMetadataRepository.get(SystemMetadataKey.WildlifeNaming);
        const { machineLearning } = await this.getConfig({ withCache: false });
        const { wildlife } = machineLearning.clip;
        if (!progress?.running || !wildlife.enabled || !isSmartSearchEnabled(machineLearning)) {
          if (progress?.running) {
            await this.systemMetadataRepository.set(SystemMetadataKey.WildlifeNaming, { ...progress, running: false });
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
        const current = await this.systemMetadataRepository.get(SystemMetadataKey.WildlifeNaming);
        if (current?.generation !== progress.generation) {
          continue;
        }
        await this.systemMetadataRepository.set(SystemMetadataKey.WildlifeNaming, {
          ...progress,
          running: rows.length === BATCH,
          cursor: rows.at(-1)?.assetId ?? progress.cursor,
          checked: progress.checked + rows.length,
        });
        if (rows.length < BATCH) {
          return;
        }
        await delay(BATCH_PAUSE_MS);
      }
    } catch (error) {
      // stopped, not stuck: turning the setting on again (or a restart) carries on from the saved place
      this.logger.warn(`Wildlife naming pass stopped: ${error instanceof Error ? error.message : error}`);
      const progress = await this.systemMetadataRepository.get(SystemMetadataKey.WildlifeNaming);
      if (progress?.running) {
        await this.systemMetadataRepository.set(SystemMetadataKey.WildlifeNaming, { ...progress, running: false });
      }
    } finally {
      this.passRunning = false;
    }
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
      scope: machineLearning.clip.wildlife.scope,
    };
  }

  /** The groups being named, or undefined while naming is off. */
  private async namedGroups(): Promise<string[] | undefined> {
    const { machineLearning } = await this.getConfig({ withCache: true });
    const { enabled, scope } = machineLearning.clip.wildlife;
    if (!enabled) {
      return undefined;
    }
    return scope === 'birds' ? ['Birds'] : Object.keys(WILDLIFE_GATES);
  }

  private forget(ownerId: string) {
    for (const key of this.summaries.keys()) {
      if (key.startsWith(`${ownerId}|`)) {
        this.summaries.delete(key);
      }
    }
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
    if (queueExecution.getStore()) {
      const selection = await this.selectClipTextDestination();
      const key = `${selection.destinationId}/${modelName}/${producer}`;
      const ready = QUEUE_VOCABULARY.get(key);
      if (ready) {
        return ready;
      }
      const encoded = await this.encodeVocabulary(modelName, selection);
      if (QUEUE_VOCABULARY.size >= 16) {
        QUEUE_VOCABULARY.clear();
      }
      QUEUE_VOCABULARY.set(key, encoded);
      return encoded;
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

  private async encodeVocabulary(modelName: string, admitted?: MlSelection): Promise<WildlifeVocabulary> {
    this.logger.log(`Encoding ${SPECIES_LABELS.length} wildlife names for model ${modelName}`);
    const encode = async (prompt: string) => {
      const selection = admitted ?? (await this.selectClipTextDestination());
      const parsed = parseEmbedding(await this.machineLearningRepository.encodeText(selection, prompt, { modelName }));
      if (!parsed) {
        throw new Error(`Could not encode "${prompt}"`);
      }
      return l2Normalize(parsed);
    };
    const gates: WildlifeVocabulary['gates'] = [];
    for (const [group, labels] of Object.entries(WILDLIFE_GATES) as [SpeciesGroup, string[]][]) {
      for (const label of labels) {
        gates.push({ group, embedding: await encode(gatePrompt(label)) });
      }
    }
    const pets: Float32Array[] = [];
    for (const label of PET_LABELS) {
      pets.push(await encode(gatePrompt(label)));
    }
    const species: WildlifeVocabulary['species'] = [];
    for (const { name, group } of SPECIES_LABELS) {
      species.push({ name, group, embedding: await encode(speciesPrompt(name, group)) });
    }
    return { gates, pets, species };
  }
}
