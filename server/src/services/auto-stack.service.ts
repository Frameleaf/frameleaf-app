import { Injectable } from '@nestjs/common';
import type { JobOf } from 'src/types.js';
import { OnJob } from 'src/decorators.js';
import { JobName, JobStatus, QueueName } from 'src/enum.js';
import { BaseService } from 'src/services/base.service.js';
import { ASSISTANT_BURST_GAP_MS } from 'src/utils/assistant-action.js';
import {
  AUTO_STACK_PAIR_VERSION,
  AUTO_STACK_VERSION,
  groupAutoStackPairs,
  groupAutoStacks,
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

    if (pairOptions.rawJpeg || pairOptions.filenameSuffixes.length > 0) {
      const pairGroups = groupAutoStackPairs(
        await this.stackRepository.getAutoStackPairCandidates(userId),
        pairOptions,
      );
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
  private async write(action: (capture: (sequenced: boolean) => void) => Promise<unknown>, emit: () => Promise<void>) {
    let sequenced = false;
    await action((value) => {
      sequenced = value;
    });
    await (sequenced ? this.stackRepository.enqueueLocalEffects() : emit());
  }
}
