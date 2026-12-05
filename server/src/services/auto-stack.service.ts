import { Injectable } from '@nestjs/common';
import type { JobOf } from 'src/types.js';
import { OnJob } from 'src/decorators.js';
import { JobName, JobStatus, QueueName } from 'src/enum.js';
import { BaseService } from 'src/services/base.service.js';
import { ASSISTANT_BURST_GAP_MS } from 'src/utils/assistant-action.js';
import { AUTO_STACK_VERSION, groupAutoStacks, pickBestFrame } from 'src/utils/auto-stack.js';
import { getPreferences } from 'src/utils/preferences.js';

/**
 * FL-953: bursts and quick retakes stack themselves, the best frame on top. Each account's run makes the new
 * stacks, puts the best frame on top of the automatic stacks whose top the owner has not chosen (scores arrive
 * after the stack is made), or, with the setting off, removes the automatic stacks and nothing else.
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

    const groups = groupAutoStacks(await this.stackRepository.getAutoStackCandidates(userId, ASSISTANT_BURST_GAP_MS));
    for (const assetIds of groups) {
      const best = pickBestFrame(await this.stackRepository.getAutoStackScores(assetIds));
      let stackId = '';
      await this.write(
        async (capture) => {
          const stack = await this.stackRepository.create(
            { ownerId: userId, isAutomatic: true, autoVersion: AUTO_STACK_VERSION },
            [best, ...assetIds.filter((id) => id !== best)],
            undefined,
            capture,
          );
          stackId = stack.id;
        },
        () => this.eventRepository.emit('StackCreate', { stackId, userId }),
      );
    }

    for (const stack of await this.stackRepository.getAutoPickedStacks(userId)) {
      const best = pickBestFrame(await this.stackRepository.getAutoStackScores(stack.assetIds));
      if (best !== stack.primaryAssetId) {
        await this.write(
          (capture) => this.stackRepository.update(stack.id, { primaryAssetId: best }, {}, undefined, capture),
          () => this.eventRepository.emit('StackUpdate', { stackId: stack.id, userId }),
        );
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
