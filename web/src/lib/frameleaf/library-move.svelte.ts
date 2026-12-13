/**
 * FL-2031: while Frameleaf Manager moves the library, the server refuses uploads and changes. Everyone
 * signed in is told why, by the bar above the top bar (`LibraryMoveBar.svelte`), and an administrator
 * can let go of a move that was left unfinished (from the bar, the Overview or Move or export).
 *
 * The server's last answer is all there is. It is asked when the app opens, when its tab is shown
 * again, when it refuses a change (`refresh` from `handle-error.ts`), and each minute while paused.
 */
import { getLibraryMoveNotice, resumeLibraryMovePause, type LibraryMoveNoticeDto } from '@frameleaf/sdk';
import { isTabHidden } from '$lib/frameleaf/quiet-poll';

export const MOVE_POLL_MS = 60_000;

export type LibraryMoveState = 'none' | 'moving' | 'stalled' | 'resumed';

export class LibraryMoveSession {
  notice = $state<LibraryMoveNoticeDto>();
  /** The pause ended while this page was open: said once, until it is closed. */
  resumed = $state(false);

  state: LibraryMoveState = $derived(
    this.notice?.paused ? (this.notice.stalled ? 'stalled' : 'moving') : this.resumed ? 'resumed' : 'none',
  );

  #read = 0;
  #watchers = 0;
  #timer?: ReturnType<typeof setInterval>;

  refresh = async () => {
    const read = ++this.#read;
    try {
      const notice = await getLibraryMoveNotice();
      if (read === this.#read && notice) {
        this.#apply(notice);
      }
    } catch {
      // The server is away for part of a move. What it said last still holds.
    }
  };

  /** "Resume now". Throws when the server could not let go; the pause is then still shown. */
  resume = async () => {
    await resumeLibraryMovePause();
    // the pause is lifted now, whether or not the next read gets through; an older read says nothing new
    this.#read++;
    if (this.notice) {
      this.#apply({ ...this.notice, paused: false, stalled: false });
    }
    await this.refresh();
  };

  dismiss = () => {
    this.resumed = false;
  };

  watch() {
    if (++this.#watchers === 1) {
      document.addEventListener('visibilitychange', this.#onShown);
      void this.refresh();
    }
    return () => {
      if (--this.#watchers === 0) {
        document.removeEventListener('visibilitychange', this.#onShown);
        this.#poll(false);
        // another account may sign in next
        this.#read++;
        this.notice = undefined;
        this.resumed = false;
      }
    };
  }

  #onShown = () => {
    if (!isTabHidden()) {
      void this.refresh();
    }
  };

  #apply(notice: LibraryMoveNoticeDto) {
    if (notice.paused) {
      this.resumed = false;
    } else if (this.notice?.paused) {
      this.resumed = true;
    }
    this.notice = notice;
    this.#poll(notice.paused && this.#watchers > 0);
  }

  #poll(on: boolean) {
    if (!on) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    } else {
      this.#timer ??= setInterval(this.#onShown, MOVE_POLL_MS);
    }
  }
}

export const libraryMove = new LibraryMoveSession();
