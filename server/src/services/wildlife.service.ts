import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { setTimeout as delay } from 'node:timers/promises';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { ArgOf } from 'src/repositories/event.repository.js';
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
import { BaseService } from 'src/services/base.service.js';
import { l2Normalize, parseEmbedding } from 'src/utils/embedding.js';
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
};

const VOCABULARY = new Map<string, Promise<WildlifeVocabulary>>();
const BATCH = 500;
// ponytail: a short rest between batches so a million-photo pass never hogs the database; each embedding is read once.
const BATCH_PAUSE_MS = 200;

/**
 * FL-1002: names birds and wildlife in photos from the photo's existing visual-search embedding (no new model:
 * the server's own CLIP model, from the Frameleaf mirror). Off until an administrator turns it on. Turning it
 * off hides every name and keeps it. A name the owner chose, or removed, is never overwritten.
 */
@Injectable()
export class WildlifeService extends BaseService {
  private passRunning = false;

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
      await this.apply(assetId, vector, await this.vocabulary(), {
        minSimilarity: machineLearning.clip.zeroShotTagging.minSimilarity,
        scope: wildlife.scope,
      });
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
    const counts = enabled ? await this.searchRepository.getWildlifeCounts(auth.user.id) : [];
    return {
      enabled,
      scope,
      running: enabled && !!progress?.running,
      checked: progress?.checked ?? 0,
      total: progress?.total ?? 0,
      named: counts.reduce((sum, { count }) => sum + count, 0),
      kinds: counts.length,
    };
  }

  async getSummary(auth: AuthDto): Promise<WildlifeSummaryDto> {
    if (!(await this.isOn())) {
      return { groups: [], species: [] };
    }
    const species = await this.searchRepository.getWildlifeCounts(auth.user.id);
    const groups = new Map<string, number>();
    for (const { group, count } of species) {
      groups.set(group, (groups.get(group) ?? 0) + count);
    }
    return {
      groups: [...groups].map(([group, count]) => ({ group, count })).toSorted((a, b) => b.count - a.count),
      species,
    };
  }

  getNames(): WildlifeNameDto[] {
    return SPECIES_LABELS.map(({ name, group }) => ({ name, group }));
  }

  async getAsset(auth: AuthDto, id: string): Promise<WildlifeAssetDto> {
    await this.requireAccess({ auth, permission: Permission.AssetRead, ids: [id] });
    const canEdit = await this.isOwner(auth, id);
    const record = (await this.isOn()) ? await this.record(id) : undefined;
    if (!record || record.source === 'none' || !record.name) {
      return { name: null, group: null, source: record?.source === 'none' ? 'none' : null, canEdit };
    }
    return { name: record.name, group: record.group, source: record.source, canEdit };
  }

  /** The closest names for this photo, best first, for the "Not right?" picker. */
  async getChoices(auth: AuthDto, id: string): Promise<WildlifeNameDto[]> {
    await this.requireAccess({ auth, permission: Permission.AssetRead, ids: [id] });
    const persisted = await this.searchRepository.getEmbedding(id);
    const vector = persisted ? parseEmbedding(persisted.embedding) : undefined;
    if (!vector || !(await this.isOn())) {
      return [];
    }
    return closestSpecies(vector, await this.vocabulary());
  }

  /** The owner names the photo, or says it isn't wildlife (name null): either is remembered for good. */
  async setAsset(auth: AuthDto, id: string, { name }: WildlifeAssetUpdateDto): Promise<WildlifeAssetDto> {
    await this.requireOwner(auth, id);
    const previous = await this.record(id);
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
    const previous = await this.record(id);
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
    if (!(await this.isOn()) || (!dto.name && !dto.group)) {
      return { total: 0, assetIds: [], nextPage: null };
    }
    const offset = (dto.page - 1) * dto.size;
    const { total, assetIds } = await this.searchRepository.getWildlifeAssets(auth.user.id, {
      name: dto.name,
      group: dto.group,
      offset,
      limit: dto.size,
    });
    return { total, assetIds, nextPage: offset + assetIds.length < total ? dto.page + 1 : null };
  }

  /* ---------------- the pass over photos already in the library ---------------- */

  private async startPass(scope: string) {
    const total = await this.searchRepository.countEmbeddings();
    await this.systemMetadataRepository.set(SystemMetadataKey.WildlifeNaming, {
      running: true,
      cursor: null,
      checked: 0,
      total,
      scope,
    });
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
        const options = { minSimilarity: machineLearning.clip.zeroShotTagging.minSimilarity, scope: wildlife.scope };
        for (const row of rows) {
          const vector = parseEmbedding(row.embedding);
          if (vector) {
            await this.apply(row.assetId, vector, vocabulary, options);
          }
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
      this.logger.warn(`Wildlife naming pass stopped: ${error instanceof Error ? error.message : error}`);
    } finally {
      this.passRunning = false;
    }
  }

  /* ---------------- internals ---------------- */

  /** Write Frameleaf's name for one photo; never over a name the owner chose or removed. */
  private async apply(
    assetId: string,
    vector: Float32Array,
    vocabulary: WildlifeVocabulary,
    options: { minSimilarity: number; scope: 'all' | 'birds' },
  ) {
    const found = nameSpecies(vector, vocabulary, options);
    const previous = await this.record(assetId);
    if (previous && previous.source !== 'auto') {
      return;
    }
    if (!found) {
      if (previous) {
        await this.assetRepository.deleteMetadataByKey(assetId, WILDLIFE_KEY);
      }
      return;
    }
    if (previous?.name === found.name) {
      return;
    }
    const record: WildlifeRecord = {
      name: found.name,
      group: found.group,
      source: 'auto',
      autoName: found.name,
      autoGroup: found.group,
    };
    await this.assetRepository.upsertMetadata(assetId, [{ key: WILDLIFE_KEY, value: record }]);
  }

  private async record(assetId: string): Promise<WildlifeRecord | undefined> {
    const row = await this.assetRepository.getMetadataByKey(assetId, WILDLIFE_KEY);
    return row?.value as WildlifeRecord | undefined;
  }

  private async isOn() {
    const { machineLearning } = await this.getConfig({ withCache: true });
    return machineLearning.clip.wildlife.enabled;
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

  /** The gate, pet and species prompts encoded once per CLIP model; a failed encoding is tried again next time. */
  private async vocabulary(): Promise<WildlifeVocabulary> {
    const { machineLearning } = await this.getConfig({ withCache: true });
    const modelName = machineLearning.clip.modelName;
    const cached = VOCABULARY.get(modelName);
    if (cached) {
      return cached;
    }
    const encode = async (prompt: string) => {
      const selection = await this.selectClipTextDestination();
      const parsed = parseEmbedding(await this.machineLearningRepository.encodeText(selection, prompt, { modelName }));
      if (!parsed) {
        throw new Error(`Could not encode "${prompt}"`);
      }
      return l2Normalize(parsed);
    };
    const promise = (async (): Promise<WildlifeVocabulary> => {
      this.logger.log(`Encoding ${SPECIES_LABELS.length} wildlife names for model ${modelName}`);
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
    })().catch((error) => {
      VOCABULARY.delete(modelName);
      throw error;
    });
    VOCABULARY.set(modelName, promise);
    return promise;
  }
}
