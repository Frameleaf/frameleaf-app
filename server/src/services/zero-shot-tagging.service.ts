import { Injectable } from '@nestjs/common';
import { Insertable } from 'kysely';
import { DateTime } from 'luxon';
import { setTimeout as sleep } from 'node:timers/promises';
import type { DesktopClipReadGuard } from 'src/repositories/desktop-clip-index.repository.js';
import type { MlSelection } from 'src/repositories/machine-learning.repository.js';
import { SystemConfig } from 'src/config.js';
import {
  CLIP_ANIMAL_LABELS,
  CLIP_ANIMAL_RIVAL_LABELS,
  CLIP_PEOPLE_PROMPTS,
  CLIP_PET_LABELS,
  CLIP_ZERO_SHOT_LABELS,
  CLIP_ZERO_SHOT_PROMPT,
} from 'src/constants/clip-zero-shot-labels.js';
import { ZERO_SHOT_TAG_NAMESPACE } from 'src/constants/zero-shot-tag.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import { FrameleafEnvironment, FrameleafWorker, JobName, JobStatus, QueueName, SystemMetadataKey } from 'src/enum.js';
import { advanceJobProgress, afterJobCommit, jobSignal, publishJobResult, queueExecution } from 'src/queue/context.js';
import { JobDependencyUnavailable, deferJobUntilDependency } from 'src/queue/dependency.js';
import { TagAssetTable } from 'src/schema/tables/tag-asset.table.js';
import { BaseService } from 'src/services/base.service.js';
import { dot, l2Normalize, parseEmbedding } from 'src/utils/embedding.js';
import { isSmartSearchEnabled } from 'src/utils/misc.js';
import { isHeavyWorkWindow, nextOvernightStart } from 'src/utils/overnight.js';
import { serverTimeZone } from 'src/utils/server-time-zone.js';
import { upsertTags } from 'src/utils/tag.js';
import { calibrateVisualThreshold } from 'src/utils/tidy-up-thresholds.js';

type LabelEmbedding = { label: string; embedding: Float32Array };
type Vocabulary = { labels: LabelEmbedding[]; people: Float32Array[] };

const ANIMALS: ReadonlySet<string> = new Set(CLIP_ANIMAL_LABELS);
const PETS: ReadonlySet<string> = new Set(CLIP_PET_LABELS);
const ANIMAL_RIVALS: ReadonlySet<string> = new Set(CLIP_ANIMAL_RIVAL_LABELS);

const tagValue = (label: string) => `${ZERO_SHOT_TAG_NAMESPACE}/${label}`;
const ALL_TAG_VALUES = CLIP_ZERO_SHOT_LABELS.map((label) => tagValue(label));

/** Photos read and rechecked per page. */
const CLEANUP_PAGE_SIZE = 500;
/** Pause between cleanup pages so interactive reads are not starved on large databases. */
const CLEANUP_PAUSE_MS = 250;

// One cache entry per CLIP model name. We memoize the promise so concurrent
// callers share a single ML round-trip during cold start.
const QUEUE_VOCABULARY = new Map<string, Vocabulary>();
// One encode in flight per queue key, with the signal of the job that started it (FL-2361): without it every
// smart-search job running after a start sent its own 304 text requests at once and held its queue slot meanwhile.
const QUEUE_ENCODING = new Map<string, { promise: Promise<Vocabulary>; owner?: AbortSignal }>();
const VOCABULARY_CACHE = new Map<string, Promise<Vocabulary>>();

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

@Injectable()
export class ZeroShotTaggingService extends BaseService {
  /**
   * Apply zero-shot CLIP tags to an asset using its existing visual
   * embedding. Failures are logged but never thrown - tagging is a
   * best-effort enrichment, never a hard dependency of encoding.
   */
  async tagAsset(
    assetId: string,
    ownerId: string,
    assetEmbedding: string,
    sourceRead?: DesktopClipReadGuard,
  ): Promise<void> {
    const { machineLearning } = await this.getConfig({ withCache: true });
    if (!isSmartSearchEnabled(machineLearning)) {
      return;
    }
    const settings = machineLearning.clip.zeroShotTagging;
    if (!settings.enabled) {
      return;
    }
    try {
      const read = sourceRead ?? (await this.machineLearningRepository.captureClipRead());
      const vector = parseEmbedding(assetEmbedding);
      if (!vector) {
        return;
      }
      const vocabulary = await this.getVocabularyEmbeddings(machineLearning.clip);
      if (!isComplete(vocabulary)) {
        return;
      }
      const tags = chooseTags(vector, vocabulary, machineLearning.clip);
      await publishJobResult(async () => {
        const { inserted, removed } = await read.publish(async () => {
          const removed = await this.removeOtherTags(assetId, ownerId, tags);
          const inserted = await this.applyTags(assetId, ownerId, tags);
          // After both writes: a file read or sidecar write takes the photo's tags from this copy.
          if (removed) await this.assetRepository.updateTagsForAssets([assetId]);
          return { removed, inserted };
        });
        if (removed) await afterJobCommit(() => this.eventRepository.emit('AssetUntag', { assetId }));
        if (inserted) await afterJobCommit(() => this.eventRepository.emit('AssetTag', { assetId, userId: ownerId }));
      });
    } catch (error) {
      if (queueExecution.getStore()) throw error;
      this.logger.warn(
        `Zero-shot tagging failed for asset ${assetId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  async onBootstrap() {
    await this.queueAutomaticTagCleanup();
  }

  @OnEvent({ name: 'NightlyDatabaseCleanup', workers: [FrameleafWorker.Microservices] })
  async onNightlyAutomaticTagCleanup() {
    await this.queueAutomaticTagCleanup();
  }

  private async queueAutomaticTagCleanup(delay?: number) {
    if (!(await this.isCleanupComplete())) {
      await this.jobRepository.queue({
        name: JobName.AutomaticTagCleanup,
        ...(delay && delay > 0 ? { data: { delay } } : { data: {} }),
      });
    }
  }

  private async quietHoursDelayMs(): Promise<number | null> {
    const config = await this.getConfig({ withCache: true });
    const quietHours =
      config.nightlyTasks.quietHours && this.configRepository.getEnv().environment !== FrameleafEnvironment.Testing;
    if (!quietHours) {
      return null;
    }
    const zone = serverTimeZone(config.server);
    const overnight = await this.systemMetadataRepository.get(SystemMetadataKey.OvernightSequence);
    if (isHeavyWorkWindow(DateTime.now(), config.nightlyTasks, zone, overnight?.quiet?.caughtUpAt)) {
      return null;
    }
    const nextStart = nextOvernightStart(config.nightlyTasks, zone);
    if (!nextStart) {
      return -1;
    }
    return Math.max(1000, nextStart.getTime() - Date.now());
  }

  /**
   * FL-2507: 1.4.1 to 1.4.11 put automatic tags on photos that barely matched them. This runs once after the upgrade and
   * takes away the ones that no longer pass, from the embeddings already stored: no photo is read again and no
   * tag is added. It also runs with automatic tags turned off, the only way there was to stop the bad ones.
   * Tags without the `auto/` prefix, from descriptions or people, are never touched.
   */
  @OnJob({ name: JobName.AutomaticTagCleanup, queue: QueueName.BackgroundTask })
  async handleAutomaticTagCleanup(): Promise<JobStatus> {
    const { machineLearning } = await this.getConfig({ withCache: false });
    const existingState = await this.systemMetadataRepository.get(SystemMetadataKey.AutomaticTagCleanup);
    // Without visual search there is nothing to judge a tag by; the next start tries again.
    if (existingState?.completedAt || !isSmartSearchEnabled(machineLearning)) {
      return JobStatus.Skipped;
    }

    const initialDelay = await this.quietHoursDelayMs();
    if (initialDelay !== null) {
      if (initialDelay > 0) {
        await this.queueAutomaticTagCleanup(initialDelay);
      }
      return JobStatus.Skipped;
    }

    const read = await this.machineLearningRepository.captureClipRead();
    let vocabulary: Vocabulary | undefined;
    let assets = existingState?.assets ?? 0;
    let deletedTags = existingState?.deletedTags ?? 0;
    let afterAssetId = existingState?.afterAssetId;
    for (;;) {
      const delay = await this.quietHoursDelayMs();
      if (delay !== null) {
        if (delay > 0) {
          await this.queueAutomaticTagCleanup(delay);
        }
        return JobStatus.Skipped;
      }

      const page = await this.tagRepository.getTaggedEmbeddings(ALL_TAG_VALUES, afterAssetId, CLEANUP_PAGE_SIZE);
      if (page.length === 0) {
        break;
      }
      afterAssetId = page.at(-1)!.assetId;
      vocabulary ??= await this.getVocabularyEmbeddings(machineLearning.clip);
      if (!isComplete(vocabulary)) {
        this.logger.warn('Automatic tags were not checked: the search model did not return every label');
        return JobStatus.Failed;
      }

      const pending: { assetId: string; ownerId: string; tags: string[] }[] = [];
      for (const { assetId, ownerId, embedding } of page) {
        jobSignal()?.throwIfAborted();
        const vector = parseEmbedding(embedding);
        if (!vector) {
          continue;
        }
        pending.push({ assetId, ownerId, tags: chooseTags(vector, vocabulary, machineLearning.clip) });
      }

      const owners = new Set<string>();
      const changedAssetIds = await read.publish(async () => {
        const changed: string[] = [];
        for (const { assetId, ownerId, tags } of pending) {
          jobSignal()?.throwIfAborted();
          if (await this.removeOtherTags(assetId, ownerId, tags)) {
            changed.push(assetId);
            owners.add(ownerId);
          }
        }
        if (changed.length > 0) {
          await this.assetRepository.updateTagsForAssets(changed);
        }
        return changed;
      });

      if (changedAssetIds.length > 0) {
        assets += changedAssetIds.length;
        // The removal is already committed and a retry will not find it again, so neither this event nor the work it
        // queues may wait for the whole job to succeed.
        await queueExecution.exit(async () => {
          for (const assetId of changedAssetIds) {
            try {
              await this.eventRepository.emit('AssetUntag', { assetId });
            } catch (error) {
              this.logger.warn(
                `Failed to notify untag for asset ${assetId}: ${error instanceof Error ? error.message : String(error)}`,
              );
            }
          }
        });
      }
      for (const ownerId of owners) {
        deletedTags += await this.tagRepository.deleteUnusedTagValues(ownerId, ALL_TAG_VALUES);
      }
      await this.systemMetadataRepository.set(SystemMetadataKey.AutomaticTagCleanup, {
        afterAssetId,
        assets,
        deletedTags,
      });
      advanceJobProgress(page.length);
      if (page.length < CLEANUP_PAGE_SIZE) {
        break;
      }
      if (this.configRepository.getEnv().environment !== FrameleafEnvironment.Testing) {
        await sleep(CLEANUP_PAUSE_MS);
      }
    }

    jobSignal()?.throwIfAborted();
    await this.systemMetadataRepository.set(SystemMetadataKey.AutomaticTagCleanup, {
      completedAt: new Date().toISOString(),
      assets,
      deletedTags,
    });
    this.logger.log(`Removed wrong automatic tags from ${assets} photos and deleted ${deletedTags} unused tags`);
    return JobStatus.Success;
  }

  private async isCleanupComplete() {
    const state = await this.systemMetadataRepository.get(SystemMetadataKey.AutomaticTagCleanup);
    return !!state?.completedAt;
  }

  /** Takes every automatic tag but `tags` off a photo. The caller refreshes the photo's stored copy of its tags. */
  private async removeOtherTags(assetId: string, ownerId: string, tags: string[]): Promise<boolean> {
    const keep = new Set(tags);
    const others = ALL_TAG_VALUES.filter((value) => !keep.has(value));
    return !!(await this.tagRepository.removeAssetTagValues(assetId, ownerId, others));
  }

  private async getVocabularyEmbeddings(clip: SystemConfig['machineLearning']['clip']): Promise<Vocabulary> {
    const producer = await this.machineLearningRepository.clipCacheKey(clip.modelName);
    // Queue requests keep their own destination and cancellation: they share one in-flight encode per key, and a
    // waiter whose encode was cancelled with the job that started it starts its own instead of failing.
    const execution = queueExecution.getStore();
    if (execution) {
      const selection = await this.selectClipTextDestination();
      const key = `${selection.destinationId}/${clip.modelName}/${producer}`;
      for (;;) {
        const ready = QUEUE_VOCABULARY.get(key);
        if (ready) return ready;
        const inflight = QUEUE_ENCODING.get(key);
        if (!inflight) break;
        try {
          return await waitOwnSignal(inflight.promise, execution.signal);
        } catch (error) {
          execution.signal.throwIfAborted();
          if (!inflight.owner?.aborted) {
            // The owner's ML call deferred its own job; each waiter defers too instead of spending a retry.
            if (error instanceof JobDependencyUnavailable) deferJobUntilDependency(error.reason);
            throw error;
          }
          // The owner's job was cancelled, not the encode's ML: try again, sharing whatever replaced it.
        }
      }
      const promise = this.encodeVocabulary(clip, selection).then((encoded) => {
        // An incomplete answer is not kept, so the next photo asks again.
        if (!isComplete(encoded)) return encoded;
        if (QUEUE_VOCABULARY.size >= 16) QUEUE_VOCABULARY.clear();
        QUEUE_VOCABULARY.set(key, encoded);
        return encoded;
      });
      const entry = { promise, owner: execution.signal };
      QUEUE_ENCODING.set(key, entry);
      try {
        return await promise;
      } finally {
        if (QUEUE_ENCODING.get(key) === entry) QUEUE_ENCODING.delete(key);
      }
    }
    const cacheKey = `${clip.modelName}/${producer}`;
    const cached = VOCABULARY_CACHE.get(cacheKey);
    if (cached) {
      return cached;
    }
    const promise = this.encodeVocabulary(clip)
      .then((encoded) => {
        if (!isComplete(encoded)) VOCABULARY_CACHE.delete(cacheKey);
        return encoded;
      })
      .catch((error) => {
        // Drop the failed promise so the next call retries.
        VOCABULARY_CACHE.delete(cacheKey);
        throw error;
      });
    VOCABULARY_CACHE.set(cacheKey, promise);
    return promise;
  }

  private async encodeVocabulary(
    clip: SystemConfig['machineLearning']['clip'],
    admitted?: MlSelection,
  ): Promise<Vocabulary> {
    this.logger.log(`Encoding ${CLIP_ZERO_SHOT_LABELS.length} zero-shot labels for model ${clip.modelName}`);
    const labels: LabelEmbedding[] = [];
    const selection = admitted ?? (await this.selectClipTextDestination());
    const prompts = [...CLIP_ZERO_SHOT_LABELS.map((label) => CLIP_ZERO_SHOT_PROMPT(label)), ...CLIP_PEOPLE_PROMPTS];
    const encoded = await this.machineLearningRepository.encodeTextBatch(selection, prompts, {
      modelName: clip.modelName,
    });
    for (const [index, label] of CLIP_ZERO_SHOT_LABELS.entries()) {
      const parsed = parseEmbedding(encoded[index]);
      if (parsed) {
        labels.push({ label, embedding: l2Normalize(parsed) });
      }
    }
    const people = encoded
      .slice(CLIP_ZERO_SHOT_LABELS.length)
      .map((embedding) => parseEmbedding(embedding))
      .filter((embedding) => !!embedding)
      .map((embedding) => l2Normalize(embedding));
    return { labels, people };
  }

  private async applyTags(assetId: string, ownerId: string, tags: string[]): Promise<boolean> {
    if (tags.length === 0) {
      return false;
    }
    const upserted = await upsertTags(this.tagRepository, { userId: ownerId, tags });
    const items: Insertable<TagAssetTable>[] = upserted.map((tag) => ({ tagId: tag.id, assetId }));
    const inserted = await this.tagRepository.upsertAssetIds(items);
    return inserted.length > 0;
  }
}

/** A label with no vector would look like one that does not match, and lose its tags; people prompts guard animals. */
const isComplete = ({ labels, people }: Vocabulary) =>
  labels.length === CLIP_ZERO_SHOT_LABELS.length && people.length === CLIP_PEOPLE_PROMPTS.length;

/** The tag values a photo with this embedding gets under the saved settings. */
const chooseTags = (
  assetEmbedding: Float32Array,
  { labels, people }: Vocabulary,
  { modelName, zeroShotTagging }: SystemConfig['machineLearning']['clip'],
): string[] => {
  const vector = l2Normalize(assetEmbedding);
  // cosine on unit vectors
  const scores = labels.map(({ label, embedding }) => ({ label, score: dot(vector, embedding) }));
  const peopleScore = Math.max(-1, ...people.map((embedding) => dot(vector, embedding)));
  return pickLabels(scores, peopleScore, {
    maxTags: zeroShotTagging.maxTags,
    minSimilarity: calibrateVisualThreshold(zeroShotTagging.minSimilarity, modelName),
  }).map(({ label }) => tagValue(label));
};

type Scored = { label: string; score: number };

/** How far below the photo's best match a label may score and still be a tag. */
const LABEL_MARGIN = 0.03;
/** Animals this close to the best animal are the same guess; a pet among them is the likelier one. */
const ANIMAL_MARGIN = 0.01;

/**
 * FL-2507: the labels a photo is tagged with. A score over the bar is not enough on its own, as many labels pass it on
 * one photo: they compete. An animal has to be the photo's best animal, and a wild one has to beat the people and
 * scenes it is mistaken for (a long-haired teenager is not a lion). Then only labels close to the best one stay.
 *
 * `peopleScore` is the photo's best score against `CLIP_PEOPLE_PROMPTS`.
 * ponytail: the margins were measured on about 400 photos with the default model and the large SigLIP 2 one; CLIP
 * models share them unmeasured.
 */
export const pickLabels = (
  scores: Scored[],
  peopleScore: number,
  options: { minSimilarity: number; maxTags: number },
): Scored[] => {
  const best = (labels: ReadonlySet<string>) =>
    Math.max(-1, ...scores.filter(({ label }) => labels.has(label)).map(({ score }) => score));
  const animalBar = best(ANIMALS) - ANIMAL_MARGIN;
  // Also when the pet itself is under the bar: a wild animal that close to a pet is a guess, so neither is tagged.
  const petIsLikely = best(PETS) >= animalBar;
  const rival = Math.max(peopleScore, best(ANIMAL_RIVALS));

  const kept = scores
    .filter(({ label, score }) => {
      if (score < options.minSimilarity) {
        return false;
      }
      if (!ANIMALS.has(label)) {
        return true;
      }
      return score >= animalBar && (petIsLikely ? PETS.has(label) : score > rival);
    })
    .toSorted((a, b) => b.score - a.score);
  return kept.filter(({ score }) => score >= kept[0].score - LABEL_MARGIN).slice(0, options.maxTags);
};
