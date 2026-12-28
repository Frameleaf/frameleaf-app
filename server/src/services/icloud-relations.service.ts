import { Injectable, Optional } from '@nestjs/common';
import { OnEvent, OnJob } from 'src/decorators.js';
import { FrameleafWorker, JobName, JobStatus, QueueName } from 'src/enum.js';
import { jobFailed, queueExecution } from 'src/queue/context.js';
import { CronRepository } from 'src/repositories/cron.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { ICloudRelationsRepository } from 'src/repositories/icloud-relations.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';

const MORE_LEFT = 'More iCloud changes were waiting than one pass handles; the next pass goes on';

@Injectable()
export class ICloudRelationsService {
  private dispatch?: Promise<void>;
  private stopped = false;
  constructor(
    private readonly repository: ICloudRelationsRepository,
    private readonly events: EventRepository,
    @Optional() private readonly cron?: CronRepository,
    @Optional() private readonly logger?: LoggingRepository,
  ) {}

  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  async onBootstrap() {
    this.stopped = false;
    await this.enqueue();
    if (this.stopped) return;
    this.cron?.create({
      name: 'icloud-local-relations',
      expression: '* * * * *',
      // Cron's legacy adapter types callbacks as void; enqueue tracks the promise and shutdown awaits it.
      // oxlint-disable-next-line typescript/no-misused-promises
      onTick: async () => {
        try {
          await this.enqueue();
        } catch {
          this.logger?.warn('Local edit relations dispatch failed; durable decisions remain pending');
        }
      },
    });
  }
  @OnEvent({ name: 'AppShutdown' })
  async onShutdown() {
    this.stopped = true;
    await this.dispatch;
  }

  /** Awaited wake; retries/bootstrap also recover the persisted marker if the process stops here. */
  async enqueue() {
    if (this.stopped) return;
    this.dispatch ??= this.repository
      .enqueuePending()
      .then(() => {})
      .finally(() => {
        this.dispatch = undefined;
      });
    await this.dispatch;
  }

  @OnJob({ name: JobName.ICloudRelations, queue: QueueName.BackgroundTask })
  async handleLocalRelations(data: { id: string; ownerId: string }): Promise<JobStatus> {
    if (queueExecution.getStore()) {
      const ownerId = await this.repository.resolveEffectOwner();
      if (ownerId) {
        // Only the accepted actual queue claim determines this private target, never the payload hint.
        for (let count = 0; count < 25; count++)
          if (
            !(await this.repository.dispatchOwnerEffects(ownerId, (bundle) =>
              this.events.emit('AssetLocalEffects', bundle),
            ))
          )
            return JobStatus.Success;
        return jobFailed(MORE_LEFT);
      }
    }
    const target = queueExecution.getStore() ? await this.repository.resolveLocalTarget() : data;
    for (let count = 0; count < 25; count++)
      if (await this.reconcile(target.id, target.ownerId)) return JobStatus.Success;
    return jobFailed(MORE_LEFT);
  }

  /** `cursor` is a sync run's place among the photos: see the repository's `reconcile` (FL-2472). */
  async reconcile(connectionId: string, ownerId: string, cursor?: { after?: string }): Promise<boolean> {
    if (!(await this.flush(connectionId, ownerId))) {
      return false;
    }
    const complete = await this.repository.reconcile(connectionId, ownerId, cursor);
    const burstsComplete =
      complete && typeof this.repository.reconcileBursts === 'function'
        ? await this.repository.reconcileBursts(connectionId, ownerId)
        : complete;
    return (await this.flush(connectionId, ownerId)) && burstsComplete;
  }

  private async flush(connectionId: string, ownerId: string): Promise<boolean> {
    for (let count = 0; count < 25; count++) {
      const delivered = await this.repository.dispatchEvent(connectionId, ownerId, async (event) => {
        if (event.name === 'AssetHide') {
          await this.events.emit(event.name, { assetId: event.assetId, userId: ownerId });
        } else {
          await this.events.emit(event.name, { stackId: event.stackId, userId: ownerId });
        }
      });
      if (!delivered) {
        return true;
      }
    }
    return false;
  }
}
