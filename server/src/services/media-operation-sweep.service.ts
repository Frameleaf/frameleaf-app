import { Injectable, Optional } from '@nestjs/common';
import { performance } from 'node:perf_hooks';
import { OnEvent } from 'src/decorators.js';
import { FrameleafWorker } from 'src/enum.js';
import { createQueueClient } from 'src/queue/connection.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import {
  MEDIA_OPERATION_CHANNEL,
  MediaOperationRecovery,
  MediaOperationRepository,
} from 'src/repositories/media-operation.repository.js';
import { EditOperationTracker } from 'src/utils/edit-operation-tracker.js';

/** How often lapsed claims are recovered. */
export const MEDIA_OPERATION_SWEEP_MS = 30_000;

/** What a job whose worker vanished and that has no retry left is reported with. */
export const MEDIA_OPERATION_LEASE_EXPIRED = {
  errorCode: 'lease_expired',
  error: 'The worker stopped responding before the job finished and it ran out of attempts',
} as const;

type OperationListener = {
  connect: () => void;
  close: () => Promise<void>;
};

const createOperationListener = (client: ReturnType<typeof createQueueClient>, wake: () => void): OperationListener => {
  let subscribed = false;
  let pending = false;
  let closed = false;
  let nextConnect = 0;
  return {
    connect() {
      if (closed || subscribed || pending || performance.now() < nextConnect) return;
      pending = true;
      nextConnect = performance.now() + MEDIA_OPERATION_SWEEP_MS;
      void client
        .listen(MEDIA_OPERATION_CHANNEL, wake, wake)
        .then(() => {
          subscribed = true;
        })
        .catch(() => {
          // Idle backoff still re-checks queued operations even while LISTEN is unavailable.
        })
        .finally(() => {
          pending = false;
        });
    },
    async close() {
      closed = true;
      await client.end({ timeout: 1 }).catch(() => {});
    },
  };
};

/**
 * The one recovery pass for media operations (FL-104).
 *
 * A claim whose lease lapsed — the worker died, the server restarted, the network went — is judged
 * here and nowhere else, for every kind: bulk, render worker jobs (Studio exports and previews,
 * quick edits), restorations and Studio bundles. Safe local work returns to the queue for its one automatic retry,
 * while unsafe or exhausted work is reported for attention; see
 * `MediaOperationRepository.recoverExpiredClaims`.
 *
 * No worker owns this, on purpose. When each runner swept its own kinds, two passes could judge
 * the same lapsed claim by different rules; a single neutral owner means one answer. Several
 * microservices processes may each run the pass: every write is a guarded UPDATE, so a row is
 * recovered once whichever process gets to it first.
 */
@Injectable()
export class MediaOperationSweepService {
  private timer?: ReturnType<typeof setInterval>;
  private active?: Promise<MediaOperationRecovery | undefined>;
  private listener?: OperationListener;

  private edits: EditOperationTracker;

  constructor(
    private logger: LoggingRepository,
    private operations: MediaOperationRepository,
    jobs: JobRepository,
    @Optional() private configRepository?: ConfigRepository,
  ) {
    this.logger.setContext(MediaOperationSweepService.name);
    this.edits = new EditOperationTracker(operations, jobs, logger);
  }

  /** API workers publish NOTIFY invalidations so microservices pollers wake immediately on new operations. */
  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Api] })
  onApiBootstrap() {
    this.operations.enableChangeNotifications?.();
  }

  /** Starts at once as well as on the interval, so a restart settles what it left behind promptly. */
  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  onBootstrap() {
    this.operations.enableChangeNotifications?.();
    this.operations.enableIdleCoalescing?.();
    if (!this.listener && this.configRepository) {
      const { database } = this.configRepository.getEnv();
      if (database?.config) {
        const client = createQueueClient(database.config, 1);
        this.listener = createOperationListener(client, () => this.operations.invalidateIdleCache?.());
        this.listener.connect();
      }
    }
    this.timer ??= setInterval(() => {
      this.listener?.connect();
      void this.tick();
    }, MEDIA_OPERATION_SWEEP_MS);
    void this.tick();
  }

  @OnEvent({ name: 'AppShutdown' })
  async onShutdown() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.operations.disableIdleCoalescing?.();
    this.operations.disableChangeNotifications?.();
    if (this.listener) {
      const listener = this.listener;
      this.listener = undefined;
      await listener.close();
    }
    await this.active;
  }

  /** Never overlaps itself: a tick while a pass is running waits for the next interval. */
  tick(): Promise<MediaOperationRecovery | undefined> {
    return (this.active ??= this.sweep()
      .catch((error) => {
        this.logger.warn(`Media operation recovery failed: ${error}`);
        // eslint-disable-next-line unicorn/no-useless-undefined -- preserve the Promise result type
        return undefined;
      })
      .finally(() => {
        this.active = undefined;
      }));
  }

  async sweep(): Promise<MediaOperationRecovery> {
    const recovered = await this.operations.recoverExpiredClaims(MEDIA_OPERATION_LEASE_EXPIRED);
    const { requeued, retried, failed, abandonedCancels, paused } = recovered;
    if (requeued || retried || failed || abandonedCancels || paused) {
      this.logger.log(
        `Recovered media operations: ${requeued} requeued, ${retried} retrying, ${failed} failed, ${abandonedCancels} cancelled, ${paused} paused`,
      );
    }

    // FL-43: an edit the job queue runs has no worker polling for it. Recovery above, a failure's
    // automatic retry and a manual retry leave its row queued without a job; this puts one back.
    const dispatched = await this.edits.dispatch();
    if (dispatched > 0) {
      this.logger.log(`Dispatched ${dispatched} edit render(s) to the job queue`);
    }
    return recovered;
  }
}
