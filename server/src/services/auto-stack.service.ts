import { Injectable } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join, parse } from 'node:path';
import type { AutoStackPairCandidate } from 'src/repositories/stack.repository.js';
import type { JobOf } from 'src/types.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { OnJob } from 'src/decorators.js';
import { JobName, JobStatus, QueueName, StorageFolder } from 'src/enum.js';
import { BaseService } from 'src/services/base.service.js';
import { MAX_ADJUSTMENT_DATA_BYTES } from 'src/utils/asset-companion.js';
import { ASSISTANT_BURST_GAP_MS } from 'src/utils/assistant-action.js';
import {
  AUTO_STACK_PAIR_VERSION,
  AUTO_STACK_VERSION,
  groupAutoStackPairs,
  groupAutoStacks,
  isAppleEditName,
  pickBestFrame,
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

  @OnJob({ name: JobName.AutoStack, queue: QueueName.BackgroundTask })
  async handleAutoStack({ userId }: JobOf<JobName.AutoStack>): Promise<JobStatus> {
    const { autoStack } = getPreferences(await this.userRepository.getMetadata(userId));
    if (!autoStack.enabled) {
      const ids = await this.stackRepository.getAutomaticStackIds(userId);
      if (ids.length > 0) {
        await this.write(
          (capture) => this.stackRepository.deleteAll(ids, undefined, capture, false),
          () => this.eventRepository.emit('StackDeleteAll', { stackIds: ids, userId }),
        );
      }
      return JobStatus.Success;
    }

    const pairOptions = {
      rawJpeg: autoStack.rawJpeg,
      rawJpegPrimary: autoStack.rawJpegPrimary,
      filenameSuffixes: autoStack.filenameSuffixes,
      preferSuffixOnTop: autoStack.preferSuffixOnTop,
    };

    // FL-2188: Apple Photos edits (`IMG_E1234`, `FullSizeRender`) pair with their original whatever these options say
    {
      const candidates = await this.stackRepository.getAutoStackPairCandidates(userId);
      const pairGroups = groupAutoStackPairs(candidates, pairOptions);
      for (const { assetIds } of pairGroups) {
        try {
          let stackId: string | undefined;
          await this.write(
            async (capture) => {
              const stack = await this.stackRepository.createAutomatic(
                userId,
                assetIds,
                AUTO_STACK_PAIR_VERSION,
                capture,
              );
              stackId = stack?.id;
            },
            async () => {
              if (stackId) await this.eventRepository.emit('StackCreate', { stackId, userId });
            },
          );
          if (stackId) await this.keepAppleAdjustment(userId, candidates, assetIds);
        } catch (error) {
          this.logger.warn(
            `Automatic pair stack skipped for ${userId}: ${error instanceof Error ? error.message : error}`,
          );
        }
      }
    }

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
        const best = pickBestFrame(await this.stackRepository.getAutoStackScores(assetIds));
        let stackId: string | undefined;
        await this.write(
          async (capture) => {
            const stack = await this.stackRepository.createAutomatic(
              userId,
              [best, ...assetIds.filter((id) => id !== best)],
              AUTO_STACK_VERSION,
              capture,
            );
            stackId = stack?.id;
          },
          async () => {
            if (stackId) await this.eventRepository.emit('StackCreate', { stackId, userId });
          },
        );
      } catch (error) {
        this.logger.warn(`Automatic stack skipped for ${userId}: ${error instanceof Error ? error.message : error}`);
      }
    }

    for (const stack of await this.stackRepository.getAutoPickedStacks(userId)) {
      try {
        const best = pickBestFrame(await this.stackRepository.getAutoStackScores(stack.assetIds));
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

  /** One stack write, then what the stack service does after its own: local effects, or the update event. */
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
      const bytes = await this.storageRepository.readFile(source);
      const target = join(
        StorageCore.getBaseFolder(StorageFolder.Upload),
        '.companions',
        ownerId,
        `${randomUUID()}.aae`,
      );
      this.storageRepository.mkdirSync(dirname(target));
      await this.storageRepository.createFile(target, bytes);
      const kept = await this.assetRepository
        .addAdjustmentCompanion(ownerId, primary.id, target, createHash('sha256').update(bytes).digest(), bytes.length)
        .catch(async (error) => {
          await this.storageRepository.unlink(target);
          throw error;
        });
      if (!kept) await this.storageRepository.unlink(target);
      return;
    }
  }

  private async write(action: (capture: (sequenced: boolean) => void) => Promise<unknown>, emit: () => Promise<void>) {
    let sequenced = false;
    await action((value) => {
      sequenced = value;
    });
    await (sequenced ? this.stackRepository.enqueueLocalEffects() : emit());
  }
}
