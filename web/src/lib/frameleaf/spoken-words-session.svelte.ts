import {
  getSpeechFailures,
  getSpeechStatus,
  retrySpeechIndexing,
  type SpeechFailedResponseDto,
  type SpeechStatusDto,
} from '@frameleaf/sdk';
import { onLibraryAccessChange } from '$lib/frameleaf/library-access';
import type { SpokenWordsWork } from '$lib/frameleaf/work-answer';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';

/** While the page is open and videos are waiting; the server says when the index changes, this is the safeguard. */
const POLL_MS = 5000;

/**
 * The viewer's own spoken words, for 2.0's Activity and the ring beside the bell (FL-2491): how far it has got, and
 * which of their videos could not be listened to. Nothing here is what was said. The server leaves out Locked and
 * hidden videos; what was read before is dropped the moment the session's access changes.
 */
class SpokenWordsSession {
  status = $state.raw<SpeechStatusDto>();
  failures = $state.raw<SpeechFailedResponseDto['items']>([]);
  retrying = $state(false);

  #epoch = 0;
  #watching = 0;
  #stop: (() => void) | undefined;

  /** The viewer's own videos as background work, in the shape the server reports everybody's. */
  own = $derived.by((): SpokenWordsWork | null =>
    this.status?.enabled
      ? {
          done: this.status.indexed,
          waiting: this.status.pending,
          failed: this.status.failed,
          perHour: 0,
          isPaused: !!this.status.isPaused,
          heldForNight: !!this.status.resumesAt,
          resumesAt: this.status.resumesAt ?? null,
        }
      : null,
  );
  /** Videos wait for a computer that is not answering. */
  asleep = $derived(this.status?.error === 'unavailable' && this.status.pending > 0);
  /** How many things need a look: videos that failed are one, however many; a silent computer is another. */
  looks = $derived((this.failures.length > 0 ? 1 : 0) + (this.asleep ? 1 : 0));

  clear() {
    this.#epoch++;
    this.status = undefined;
    this.failures = [];
  }

  async refresh() {
    if (!authManager.authenticated) {
      this.clear();
      return;
    }
    const epoch = this.#epoch;
    const isCurrentSession = authManager.captureSession();
    try {
      const status = await getSpeechStatus();
      const failures = status.enabled && status.failed > 0 ? (await getSpeechFailures()).items : [];
      if (epoch === this.#epoch && isCurrentSession()) {
        this.status = status;
        this.failures = failures;
      }
    } catch {
      // A server without spoken words shows nothing about it; a failed read keeps nothing old.
      if (epoch === this.#epoch && isCurrentSession()) {
        this.clear();
      }
    }
  }

  /** Listen again to every video that failed. Throws what the server refused with. */
  async retry() {
    if (!this.status || this.retrying) {
      return;
    }
    this.retrying = true;
    try {
      await retrySpeechIndexing({ speechRevisionDto: { expectedGeneration: this.status.generation } });
    } finally {
      this.retrying = false;
      await this.refresh();
    }
  }

  /** Start watching; returns the stop function. `poll` while the page about it is open. */
  watch(poll = false) {
    this.#watching++;
    if (this.#watching === 1) {
      const again = () => void this.refresh();
      const stops = [
        eventManager.on({ SpeechIndexChange: again, WebsocketConnect: again, UserPreferencesRemoteUpdate: again }),
        onLibraryAccessChange(
          (change) => {
            this.clear();
            if (change !== 'revoked') {
              again();
            }
          },
          authManager.authenticated ? authManager.user.id : undefined,
        ),
      ];
      this.#stop = () => {
        for (const stop of stops) {
          stop();
        }
      };
    }
    void this.refresh();
    const timer = poll
      ? setInterval(() => {
          if ((this.status?.pending ?? 0) > 0 && !document.hidden) {
            void this.refresh();
          }
        }, POLL_MS)
      : undefined;
    return () => {
      clearInterval(timer);
      if (--this.#watching === 0) {
        this.#stop?.();
        this.clear();
      }
    };
  }
}

export const spokenWordsSession = new SpokenWordsSession();
