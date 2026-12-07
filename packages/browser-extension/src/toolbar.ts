import type { MediaOperationView } from './media-api';
import type { MediaRequest } from './media-background';
import {
  defaultSaves,
  downloadRequest,
  followRequest,
  hasCreator,
  pageChoice,
} from './media-panel';

/**
 * One click on the toolbar button saves what the page is: a video or post is downloaded, a channel
 * or profile is followed. A second click before that has been sent opens the window instead, and so
 * does anything the click cannot decide alone (any other site, a sign-in the site needs, nowhere
 * to file it). The "Ask before downloading" setting opens the window on every click.
 */

/** The browser reports clicks one at a time: a first click waits this long for a second. */
export const DOUBLE_CLICK_MS = 300;

/**
 * What one click sends for what your Library found at this address, or null when it has to ask:
 * the Library is unsure or was limited by the site, or the download has no creator to file under.
 * A follow reaches back the usual way: their latest 20, then everything new, checked every hour.
 */
export function autoRequest(
  url: string | undefined,
  title: string | undefined,
  operation: MediaOperationView,
): MediaRequest | null {
  const choice = pageChoice(url);
  if (
    operation.state !== 'ready' ||
    !operation.complete ||
    operation.limitation
  )
    return null;
  if (choice.kind === 'follow')
    return followRequest(operation, {
      platform: choice.platform,
      reach: 'recent',
      since: '',
      saves: defaultSaves(choice.platform),
      quality: 'best',
      interval: 60,
    });
  if (choice.kind === 'download' && hasCreator(operation))
    return downloadRequest(operation, {
      label: operation.items[0]?.title || title || 'Media',
      video: false,
      quality: 'best',
    });
  return null;
}

type Tab = { id?: number };
/**
 * Tells one click from two. A click starts `run` after the wait; a click on the same tab while that
 * run has not finished stops it (`stopped()` turns true) and calls `open` instead.
 */
export class ToolbarClicks<T extends Tab> {
  private readonly pending = new Map<number, () => void>();
  constructor(
    private readonly run: (tab: T, stopped: () => boolean) => Promise<void>,
    private readonly open: (tab: T) => void,
    private readonly wait = DOUBLE_CLICK_MS,
  ) {}
  click(tab: T) {
    const id = tab.id ?? -1;
    const stop = this.pending.get(id);
    if (stop) {
      stop();
      this.pending.delete(id);
      this.open(tab);
      return;
    }
    let stopped = false;
    const mine = () => {
      stopped = true;
      clearTimeout(timer);
    };
    const timer = setTimeout(
      () =>
        void this.run(tab, () => stopped)
          .catch(() => {})
          .finally(() => {
            if (this.pending.get(id) === mine) this.pending.delete(id);
          }),
      this.wait,
    );
    this.pending.set(id, mine);
  }
}
