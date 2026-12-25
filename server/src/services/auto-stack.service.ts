import { Injectable } from '@nestjs/common';
import { dirname, join, parse } from 'node:path';
import type { ArgOf } from 'src/repositories/event.repository.js';
import type { AutoStackPairCandidate } from 'src/repositories/stack.repository.js';
import type { JobOf } from 'src/types.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import { JobName, JobStatus, QueueName } from 'src/enum.js';
import { BaseService } from 'src/services/base.service.js';
import { MAX_ADJUSTMENT_DATA_BYTES, keepAdjustmentCompanion } from 'src/utils/asset-companion.js';
import { ASSISTANT_BURST_GAP_MS } from 'src/utils/assistant-action.js';
import {
  AUTO_STACK_PAIR_VERSION,
  AUTO_STACK_VERSION,
  AutoStackPairGroup,
  AutoStackPairOptions,
  appleCounterpartPatterns,
  groupAutoStackPairs,
  groupAutoStacks,
  isAppleEditName,
  pickBurstPrimary,
  pickPairPrimary,
} from 'src/utils/auto-stack.js';
import { getPreferences } from 'src/utils/preferences.js';

/**
 * FL-953: bursts, quick retakes, RAW+JPEG pairs and filename-suffix variants stack themselves. Each account's
 * run pairs RAW+JPEG and suffix variants first (respecting the owner's cover preference), then stacks bursts
 * and quick retakes with the best frame on top, updates automatic stacks whose top the owner has not chosen,
 * or, with the setting off, removes the automatic stacks and nothing else.
 */
@Injectable()
export class AutoStackService extends BaseService {
  @OnJob({ name: JobName.AutoStackQueueAll, queue: QueueName.BackgroundTask })
  async handleQueueAll(): Promise<JobStatus> {
    const users = await this.userRepository.getList({ withDeleted: false });
    await this.jobRepository.queueAll(users.map(({ id }) => ({ name: JobName.AutoStack, data: { userId: id } })));
    return JobStatus.Success;
  }

  /**
   * FL-2188: an Apple-named photo or video just added (`IMG_1234`, `IMG_E1234`, `FullSizeRender`) pairs with its
   * edit or original soon after, not overnight; the nightly run stays the backstop for anything missed here.
   */
  @OnEvent({ name: 'AssetMetadataExtracted' })
  async onMetadataExtracted({ assetId }: ArgOf<'AssetMetadataExtracted'>) {
    // ponytail: one delayed job per iPhone-named file, each a few indexed reads; coalesce per owner if imports flood it
    const asset = await this.assetRepository.getById(assetId);
    if (!asset || !appleCounterpartPatterns(asset.originalFileName)) return;
    await this.jobRepository.queue({ name: JobName.AutoStack, data: { userId: asset.ownerId, assetId } });
  }

  @OnJob({ name: JobName.AutoStack, queue: QueueName.BackgroundTask })
  async handleAutoStack({ userId, assetId }: JobOf<JobName.AutoStack>): Promise<JobStatus> {
    const { autoStack } = getPreferences(await this.userRepository.getMetadata(userId));
    if (assetId) {
      return autoStack.enabled ? this.pairJustAdded(userId, assetId, autoStack) : JobStatus.Skipped;
    }
    if (!autoStack.enabled) {
      const ids = await this.stackRepository.getAutomaticStackIds(userId);
      let failed = 0;
      for (const id of ids) {
        // one stack that may not be changed here (an iCloud edit needs its owner's session) never keeps the rest
        try {
          await this.write(
            (capture) => this.stackRepository.deleteAll([id], undefined, capture, false),
            () => this.eventRepository.emit('StackDeleteAll', { stackIds: [id], userId }),
          );
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          if (reason !== 'edit_owner_session_required') failed++;
          this.logger.warn(`Automatic stack ${id} not removed: ${reason}`);
        }
      }
      if (failed > 0) throw new Error(`${failed} automatic stacks could not be removed`);
      return JobStatus.Success;
    }

    const pairOptions = {
      rawJpeg: autoStack.rawJpeg,
      rawJpegPrimary: autoStack.rawJpegPrimary,
      filenameSuffixes: autoStack.filenameSuffixes,
      preferSuffixOnTop: autoStack.preferSuffixOnTop,
    };

    // FL-2188: Apple Photos edits (`IMG_E1234`, `FullSizeRender`) pair with their original whatever these options say
    const candidates = await this.stackRepository.getAutoStackPairCandidates(userId);
    await this.createPairStacks(userId, candidates, groupAutoStackPairs(candidates, pairOptions));

    for (const stack of await this.stackRepository.getAutoPairStacks(userId)) {
      if (stack.assets.length < 2) continue;
      try {
        const primary = pickPairPrimary(stack.assets, pairOptions);
        if (primary !== stack.primaryAssetId) {
          await this.write(
            (capture) => this.stackRepository.setAutoPrimary(stack.id, userId, primary, capture),
            () => this.eventRepository.emit('StackUpdate', { stackId: stack.id, userId }),
          );
        }
      } catch (error) {
        this.logger.warn(
          `Automatic pair pick skipped for ${stack.id}: ${error instanceof Error ? error.message : error}`,
        );
      }
    }

    const groups = groupAutoStacks(await this.stackRepository.getAutoStackCandidates(userId, ASSISTANT_BURST_GAP_MS));
    for (const assetIds of groups) {
      // one burst that cannot be stacked (the owner changed it meanwhile) never stops the rest
      try {
        const best = pickBurstPrimary(await this.stackRepository.getAutoStackScores(assetIds), pairOptions);
        let stack: { id: string; joined: boolean } | undefined;
        await this.write(
          async (capture) => {
            stack = await this.stackRepository.createAutomatic(
              userId,
              [best, ...assetIds.filter((id) => id !== best)],
              AUTO_STACK_VERSION,
              capture,
            );
          },
          () => this.announce(userId, stack),
        );
      } catch (error) {
        this.logger.warn(`Automatic stack skipped for ${userId}: ${error instanceof Error ? error.message : error}`);
      }
    }

    for (const stack of await this.stackRepository.getAutoPickedStacks(userId)) {
      try {
        const best = pickBurstPrimary(await this.stackRepository.getAutoStackScores(stack.assetIds), pairOptions);
        if (best !== stack.primaryAssetId) {
          await this.write(
            (capture) => this.stackRepository.setAutoPrimary(stack.id, userId, best, capture),
            () => this.eventRepository.emit('StackUpdate', { stackId: stack.id, userId }),
          );
        }
      } catch (error) {
        this.logger.warn(`Automatic pick skipped for ${stack.id}: ${error instanceof Error ? error.message : error}`);
      }
    }
    return JobStatus.Success;
  }

  /** FL-2188: the pair stack of one Apple-named asset just added, from its counterparts alone. */
  private async pairJustAdded(userId: string, assetId: string, options: AutoStackPairOptions): Promise<JobStatus> {
    const asset = await this.assetRepository.getById(assetId);
    const patterns = asset && asset.ownerId === userId ? appleCounterpartPatterns(asset.originalFileName) : null;
    if (!patterns) return JobStatus.Skipped;
    const candidates = await this.stackRepository.getAppleEditPairCandidates(userId, assetId, patterns);
    const groups = groupAutoStackPairs(candidates, options).filter((group) => group.assetIds.includes(assetId));
    await this.createPairStacks(userId, candidates, groups);
    return JobStatus.Success;
  }

  private async createPairStacks(userId: string, candidates: AutoStackPairCandidate[], groups: AutoStackPairGroup[]) {
    const stackIds = new Map(candidates.map(({ id, stackId }) => [id, stackId]));
    for (const { assetIds } of groups) {
      // stacked together already
      const [first, ...others] = assetIds.map((id) => stackIds.get(id) ?? null);
      if (first && others.every((id) => id === first)) continue;
      try {
        let stack: { id: string; joined: boolean } | undefined;
        await this.write(
          async (capture) => {
            stack = await this.stackRepository.createAutomatic(userId, assetIds, AUTO_STACK_PAIR_VERSION, capture);
          },
          () => this.announce(userId, stack),
        );
        if (stack) await this.keepAppleAdjustment(userId, candidates, assetIds);
      } catch (error) {
        this.logger.warn(
          `Automatic pair stack skipped for ${userId}: ${error instanceof Error ? error.message : error}`,
        );
      }
    }
  }

  /**
   * FL-2188: a photo copied off an iPhone or a Mac into a library folder comes with `IMG_1234.AAE`, the Photos
   * adjustment data. Kept as the shown edit's `ios-adjustment` companion, as an iPhone upload keeps it; never read.
   */
  private async keepAppleAdjustment(ownerId: string, candidates: AutoStackPairCandidate[], assetIds: string[]) {
    const members = assetIds.map((id) => candidates.find((candidate) => candidate.id === id)!);
    const [primary] = members;
    if (!primary || !isAppleEditName(primary.originalFileName)) {
      return;
    }
    for (const member of members) {
      if (!member.libraryId) continue;
      const folder = dirname(member.originalPath);
      const stem = parse(member.originalFileName).name.toLowerCase();
      const name = (await this.storageRepository.readdir(folder).catch(() => [])).find(
        (entry) => entry.toLowerCase() === `${stem}.aae`,
      );
      if (!name) continue;
      const source = join(folder, name);
      // a link into media storage never becomes the owner's companion (as the library walker refuses it)
      if (StorageCore.isImmichPath(await this.storageRepository.realpath(source))) return;
      if ((await this.storageRepository.stat(source)).size > MAX_ADJUSTMENT_DATA_BYTES) return;
      await keepAdjustmentCompanion(
        { storage: this.storageRepository, asset: this.assetRepository },
        ownerId,
        primary.id,
        await this.storageRepository.readFile(source),
      );
      return;
    }
  }

  private async announce(userId: string, stack?: { id: string; joined: boolean }) {
    if (stack) {
      await this.eventRepository.emit(stack.joined ? 'StackUpdate' : 'StackCreate', { stackId: stack.id, userId });
    }
  }

  /** One stack write, then what the stack service does after its own: local effects, or the update event. */
  private async write(action: (capture: (sequenced: boolean) => void) => Promise<unknown>, emit: () => Promise<void>) {
    let sequenced = false;
    await action((value) => {
      sequenced = value;
    });
    await (sequenced ? this.stackRepository.enqueueLocalEffects() : emit());
  }
}
