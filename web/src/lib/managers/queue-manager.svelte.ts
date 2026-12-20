import { getQueues, type QueueResponseDto } from '@frameleaf/sdk';
import { DateTime } from 'luxon';
import { eventManager } from '$lib/managers/event-manager.svelte';
import type { QueueSnapshot } from '$lib/types';

const POLL_INTERVAL_MS = 3000;
const POLL_TIMEOUT_MS = 30_000;
const MAX_SNAPSHOTS = 30;

export class QueueManager {
  #history = $state<QueueSnapshot[]>([]);
  /** Most recent successful queue response so transient poll errors do not blank the view. */
  #latestQueues = $derived<QueueResponseDto[]>(this.#history.findLast((entry) => entry.snapshot)?.snapshot ?? []);
  /** True when the latest recorded poll attempt failed. */
  #pollFailed = $derived(this.#history.length > 0 && this.#history.at(-1)?.snapshot === undefined);

  #pollTimer?: ReturnType<typeof setInterval>;
  #subscribers = 0;
  #activeRefreshes = 0;
  /** Incremented when the last listener unsubscribes so stale refreshes cannot affect later sessions. */
  #epoch = 0;

  constructor() {
    eventManager.on({
      QueueUpdate: () => this.refresh(),
    });
  }

  get snapshots(): QueueSnapshot[] {
    return this.#history;
  }

  get queues(): QueueResponseDto[] {
    return this.#latestQueues;
  }

  get failed(): boolean {
    return this.#pollFailed;
  }

  listen(): () => void {
    if (!this.#pollTimer) {
      this.#pollTimer = setInterval(() => void this.refresh(true), POLL_INTERVAL_MS);
    }

    this.#subscribers += 1;
    void this.refresh();

    let active = true;
    return () => {
      if (!active) {
        return;
      }

      active = false;
      this.#subscribers -= 1;
      if (this.#subscribers === 0) {
        clearInterval(this.#pollTimer);
        this.#pollTimer = undefined;
        this.#epoch += 1;
        this.#activeRefreshes = 0;
      }
    };
  }

  async refresh(tick = false): Promise<void> {
    // Periodic ticks skip hidden tabs and never pile onto an in-flight request.
    if (tick && (this.#activeRefreshes > 0 || document.hidden)) {
      return;
    }

    const epoch = this.#epoch;
    this.#activeRefreshes += 1;

    try {
      const shouldFetch = this.#subscribers > 0 || !tick;
      const snapshot = shouldFetch
        ? await getQueues({ signal: AbortSignal.timeout(POLL_TIMEOUT_MS) }).catch(() => undefined)
        : undefined;

      if (epoch !== this.#epoch) {
        return;
      }

      const nextHistory = [...this.#history, { timestamp: DateTime.now().toMillis(), snapshot }];
      this.#history = nextHistory.length > MAX_SNAPSHOTS ? nextHistory.slice(-MAX_SNAPSHOTS) : nextHistory;
    } finally {
      if (epoch === this.#epoch) {
        this.#activeRefreshes -= 1;
      }
    }
  }
}

export const queueManager = new QueueManager();
