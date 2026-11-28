import type { DatabaseLock } from 'src/enum.js';
import type { DatabaseRepository } from 'src/repositories/database.repository.js';
import type { LoggingRepository } from 'src/repositories/logging.repository.js';
import { handlePromiseError } from 'src/utils/misc.js';

/** How often a server without the lock asks for it, and one with it looks whether it still holds it. */
export const SCHEDULE_LOCK_INTERVAL_MS = 30_000;

/**
 * The schedule that one server holds at a time: the one holding `lock`. A lock missed at start (another server
 * has it, or the database has not noticed yet that a stopped worker is gone) is asked for again until it is
 * free, so a schedule never waits for a restart. The lock lives on a pooled database connection, which can be
 * closed at any time, so every tick first makes sure this server still holds it: another one may by then.
 */
export class ScheduleLock<T = undefined> {
  /** Whether the lock was held when it was last looked at. */
  held = false;
  /** Whether the schedule was set up here. It stays set up without the lock; its ticks do nothing then. */
  ready = false;

  private config!: T;
  private timer?: NodeJS.Timeout;
  private looking?: Promise<boolean>;
  private stopped = false;
  private working = false;

  constructor(
    private options: {
      database: DatabaseRepository;
      logger: LoggingRepository;
      lock: DatabaseLock;
      /** Set the schedule up. Once, the first time the lock is held, with the configuration in force then. */
      setUp: (config: T) => void | Promise<void>;
      /** The lock was taken (after `setUp`, the first time) or lost, for work that runs between ticks. */
      taken?: (config: T) => unknown;
      lost?: () => unknown;
    },
  ) {}

  /** Take the lock and set the schedule up now when it is free, otherwise as soon as it is. */
  async start(config: T): Promise<void> {
    this.config = config;
    this.stopped = false;
    this.timer ??= setInterval(() => handlePromiseError(this.look(), this.options.logger), SCHEDULE_LOCK_INTERVAL_MS);
    this.timer.unref();
    await this.look();
  }

  /** The configuration to set the schedule up with; answers whether it is set up here already. */
  update(config: T): boolean {
    this.config = config;
    return this.ready;
  }

  /** The schedule's tick: the work runs only on the server that holds the lock. */
  tick(work: () => Promise<unknown>): void {
    handlePromiseError(
      this.look().then((held) => (held ? work() : undefined)),
      this.options.logger,
    );
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    this.timer = undefined;
    await this.looking?.catch(() => {});
  }

  /** One look at a time: two at once could take the lock on two connections. */
  private look(): Promise<boolean> {
    this.looking ??= this.lookNow().finally(() => {
      this.looking = undefined;
    });
    return this.looking;
  }

  private async lookNow(): Promise<boolean> {
    const { database, lock } = this.options;
    if (this.stopped) {
      return false;
    }
    this.held = (this.held && (await database.holdsLock(lock))) || (await database.tryLock(lock));
    if (this.stopped) {
      return false;
    }
    if (!this.held) {
      if (this.working) {
        this.working = false;
        await this.options.lost?.();
      }
      return false;
    }
    if (!this.ready) {
      await this.options.setUp(this.config);
      this.ready = true;
    }
    if (!this.working) {
      this.working = true;
      await this.options.taken?.(this.config);
    }
    return true;
  }
}
