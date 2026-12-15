import { getAlbumStats, type AlbumResponseDto } from '@frameleaf/sdk';

/** New albums, and a library's first load, get their numbers in the background: ask again until they arrive. */
const STATS_POLL_MS = 3000;
const STATS_POLL_LIMIT = 20;
/** The most ids one stats request takes. */
const STATS_IDS_LIMIT = 5000;

/**
 * Waits for albums whose count and dates are still being worked out, and reads the list again once
 * some have arrived. Call it while a component is being set up, with a getter for the albums it shows.
 */
export const pollAlbumStats = (albums: () => AlbumResponseDto[], refresh: () => Promise<void> | void) => {
  let polls = 0;
  /** Bumped when the numbers have not arrived yet, to wait and ask once more. */
  let retries = $state(0);
  let polledFor = new Set<string>();

  $effect(() => {
    // Every new list restarts the wait, so a slow answer never overlaps the next question.
    const pending = albums()
      .filter((album) => album.statsPending)
      .map((album) => album.id);
    void retries;
    if (pending.length === 0) {
      polls = 0;
      polledFor = new Set();
      return;
    }
    // An album that has only just started waiting gets the full wait.
    if (pending.some((id) => !polledFor.has(id))) {
      polls = 0;
    }
    polledFor = new Set(pending);
    if (polls >= STATS_POLL_LIMIT) {
      return;
    }
    const ids = pending.slice(0, STATS_IDS_LIMIT);
    let left = false;
    const timer = setTimeout(() => {
      polls += 1;
      // FL-1802: ask for the waiting albums' numbers alone (FL-1791); the whole list is read again only
      // once some have arrived. A server or answer without them falls back to reading the list.
      // an async call, so a failure to even start the request is caught below like any other
      void (async () => getAlbumStats({ albumStatsDto: { albumIds: ids } }))()
        .then(({ albums }) => {
          const stillWaiting = new Set(albums.filter((album) => album.statsPending).map((album) => album.id));
          return ids.some((id) => !stillWaiting.has(id));
        })
        .catch(() => true)
        .then((arrived) => {
          if (left) {
            return;
          }
          if (arrived) {
            void refresh();
          } else {
            retries += 1;
          }
        });
    }, STATS_POLL_MS);
    return () => {
      left = true;
      clearTimeout(timer);
    };
  });
};
