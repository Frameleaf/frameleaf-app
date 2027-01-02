import {
  getSpeechFailures,
  getSpeechStatus,
  retrySpeechIndexing,
  type SpeechFailedResponseDto,
  type SpeechStatusDto,
} from '@frameleaf/sdk';
import { onLibraryAccessChange } from '$lib/frameleaf/library-access';
import { oneAtATime, Turns } from '$lib/frameleaf/turns';
import type { SpokenWordsWork } from '$lib/frameleaf/work-answer';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';

/** While the page is open and videos are waiting; the server says when the index changes, this is the safeguard. */
const POLL_MS = 5000;
/** Elsewhere only a failed read is asked again. */
const RETRY_MS = 30_000;

/**
 * The viewer's own spoken words, for 2.0's Activity and the ring beside the bell (FL-2491): how far it has got, and
 * which of their videos could not be listened to. Nothing here is what was said. The server leaves out Locked and
 * hidden videos; what was read before is dropped the moment the session's access changes.
 */
class SpokenWordsSession {
  status = $state.raw<SpeechStatusDto>();
  failures = $state.raw<SpeechFailedResponseDto['items']>([]);
  retrying = $state(false);
  /** The last read failed: nothing is known, which is not the same as nothing to do. */
  unread = $state(false);

  #turns = new Turns();
  #watching = 0;
  #stop: (() => void) | undefined;
  /** For news and timers. `refresh` itself asks at once, for when the session's access changed. */
  #update = oneAtATime(async () => {
    if (this.#watching > 0) {
      await this.refresh();
    }
  });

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
    this.#turns.forget();
    this.status = undefined;
    this.failures = [];
    this.unread = false;
  }

  async refresh() {
    if (!authManager.authenticated) {
      this.clear();
      return;
    }
    const isNews = this.#turns.take();
    const isCurrentSession = authManager.captureSession();
    try {
      const status = await getSpeechStatus();
      const failures = status.enabled && status.failed > 0 ? (await getSpeechFailures()).items : [];
      if (isCurrentSession() && isNews()) {
        this.status = status;
        this.failures = failures;
        this.unread = false;
      }
    } catch {
      // A failed read keeps nothing old, and says so.
      if (isCurrentSession() && isNews()) {
        this.status = undefined;
        this.failures = [];
        this.unread = true;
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
      const again = () => void this.#update();
      const stops = [
        eventManager.on({ SpeechIndexChange: again, WebsocketConnect: again, UserPreferencesRemoteUpdate: again }),
        onLibraryAccessChange(
          (change) => {
            this.clear();
            if (change !== 'revoked') {
              void this.refresh();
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
    void this.#update();
    const timer = setInterval(
      () => {
        if ((this.unread || (poll && (this.status?.pending ?? 0) > 0)) && !document.hidden) {
          void this.#update();
        }
      },
      poll ? POLL_MS : RETRY_MS,
    );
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
