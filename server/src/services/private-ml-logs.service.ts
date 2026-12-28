import { Injectable } from '@nestjs/common';
import type { PrivateLogInput, PrivateLogStore } from 'src/utils/private-log-store.js';
import { OnEvent } from 'src/decorators.js';
import { FrameleafWorker } from 'src/enum.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { MachineLearningRepository } from 'src/repositories/machine-learning.repository.js';
import { privateLogStore } from 'src/utils/private-log-runtime.js';
import { privateLogLevels } from 'src/utils/private-log-store.js';

const BASE_POLL_MS = 5000;
/**
 * Cap idle backoff at 15 s (down from 12 polls/min to 4 polls/min) so a burst into the ML worker's
 * bounded 5,000-row memory/SQLite spool is drained well before unread rows can be evicted.
 */
const MAX_IDLE_POLL_MS = 15_000;

@Injectable()
export class PrivateMlLogsService {
  private timer?: NodeJS.Timeout;
  private busy = false;
  private stopped = false;
  private pollDelayMs = BASE_POLL_MS;
  private since = '';
  private store?: PrivateLogStore;
  private initialized?: Promise<void>;
  private readonly seen = new Map<string, string>();

  constructor(
    private config: ConfigRepository,
    private ml: MachineLearningRepository,
  ) {}

  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  start() {
    this.stopped = false;
    this.pollDelayMs = BASE_POLL_MS;
    const env = this.config.getEnv();
    this.store = privateLogStore(env.logRetentionDays, env.storage.mediaLocation);
    this.initialized = this.restoreCursor(this.store).catch(() => {});
    this.scheduleNext();
  }

  @OnEvent({ name: 'AppShutdown', workers: [FrameleafWorker.Microservices] })
  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private scheduleNext() {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      void this.poll().finally(() => this.scheduleNext());
    }, this.pollDelayMs).unref();
  }

  private async restoreCursor(store: PrivateLogStore) {
    const { entries } = await store.list({ worker: 'machine-learning', limit: 1 });
    if (entries.length === 0 || this.since) return;
    this.since = new Date(Date.parse(entries[0].at) - 60_000).toISOString();
    for await (const batch of store.read({ worker: 'machine-learning', since: this.since })) {
      for (const { id, at } of batch) {
        if (this.seen.size >= 25_000) return;
        this.seen.set(id, at);
      }
    }
  }

  private async poll() {
    if (this.busy) return;
    this.busy = true;
    try {
      await this.initialized;
      const body = await this.ml.readBundledWorkerLogs(this.since);
      if (!body) {
        this.pollDelayMs = Math.min(MAX_IDLE_POLL_MS, this.pollDelayMs * 2);
        return;
      }
      const fresh = new Map<string, PrivateLogInput>();
      for (const line of body.split('\n').slice(0, 5000)) {
        if (!line) continue;
        try {
          const row = JSON.parse(line) as PrivateLogInput & { id?: string };
          if (
            typeof row.id !== 'string' ||
            row.id.length !== 36 ||
            this.seen.has(row.id) ||
            !privateLogLevels.includes(row.level) ||
            typeof row.message !== 'string' ||
            typeof row.at !== 'string' ||
            !Number.isFinite(Date.parse(row.at))
          )
            continue;
          fresh.set(row.id, {
            level: row.level,
            message: row.message,
            at: row.at,
            context: 'MachineLearning',
            sourceId: row.id,
          });
        } catch {
          // An invalid line does not discard the rest of the worker's log batch.
        }
      }
      if (fresh.size > 0) {
        await this.store?.append('machine-learning', fresh.values().toArray());
        for (const [id, { at }] of fresh) this.seen.set(id, at!);
        this.pollDelayMs = BASE_POLL_MS;
      } else {
        this.pollDelayMs = Math.min(MAX_IDLE_POLL_MS, this.pollDelayMs * 2);
      }
      this.since = new Date(Date.now() - 60_000).toISOString();
      for (const [id, at] of this.seen) if (at < this.since) this.seen.delete(id);
      while (this.seen.size > 25_000) this.seen.delete(this.seen.keys().next().value!);
    } catch {
      this.pollDelayMs = Math.min(MAX_IDLE_POLL_MS, this.pollDelayMs * 2);
      // An unavailable local ML worker must not make the job worker unhealthy.
    } finally {
      this.busy = false;
    }
  }
}
