import { TOAST_ACTION_TIMEOUT_MS, toastUndo } from '$lib/frameleaf/toast';
import { authManager } from '$lib/managers/auth-manager.svelte';

/** What to do for each delete still waiting, in case the page closes first. */
const waiting = new Set<(closing?: boolean) => Promise<void>>();

/**
 * Undo for a delete the server cannot take back (FL-2485, FL-2489): the caller has already taken it off the screen,
 * and `remove` runs when the Undo has gone, or when the page is closed before that (`closing`: send it all at once,
 * with `keepalive`, so the request outlives the page).
 */
export const deleteWithUndo = (
  message: string,
  { remove, restore }: { remove: (closing: boolean) => Promise<unknown>; restore: () => void },
) => {
  const isCurrentSession = authManager.captureSession();
  const finish = async (closing = false) => {
    clearTimeout(timer);
    // Undone, already under way, or somebody else signed in since.
    if (!waiting.delete(finish) || !isCurrentSession()) {
      return;
    }
    await remove(closing);
  };
  // A little longer than the toast, so Undo works for as long as it shows.
  const timer = setTimeout(() => void finish(), TOAST_ACTION_TIMEOUT_MS + 1000);
  waiting.add(finish);

  toastUndo(message, () => {
    if (waiting.delete(finish)) {
      clearTimeout(timer);
      restore();
    }
  });
};

if (typeof addEventListener === 'function') {
  addEventListener('pagehide', () => {
    for (const finish of waiting) {
      void finish(true);
    }
  });
}
