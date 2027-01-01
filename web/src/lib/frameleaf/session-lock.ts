import { isHttpError, lockAuthSession } from '@frameleaf/sdk';
import { t } from 'svelte-i18n';
import { get } from 'svelte/store';
import { invalidateAll } from '$app/navigation';
import { page } from '$app/state';
import { clearPrivateBrowserState } from '$lib/frameleaf/private-browser-state';
import { assetCacheManager } from '$lib/managers/AssetCacheManager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { Route } from '$lib/route';
import { getServerErrorMessage, handleError } from '$lib/utils/handle-error';
import { clearSessionMedia, revokeSessionView } from '$lib/utils/session-privacy';
import {
  closeSessionModals,
  markSessionLockSucceeded,
  releaseSessionLock,
  sessionAccess,
  setSessionLockPending,
  waitForSessionLockRefreshes,
  waitForSessionUnlocks,
} from './session-access.svelte';

let lockFlight: Promise<void> | undefined;

/** The longest the shield waits for playing media to stop before the document is replaced (`revokeSessionView`). */
export const POST_LOCK_CLEANUP_TIMEOUT_MS = 3000;

const settleWithin = (work: Promise<unknown>, timeoutMs: number): Promise<void> =>
  new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    void work.then(done).catch(done);
  });

/**
 * The server's explicit Wrong PIN rejection (HTTP 400), which precedes any session change: the only
 * unlock failure that needs no compensating lock.
 */
export const isWrongPinError = (error: unknown) =>
  isHttpError(error) && error.status === 400 && getServerErrorMessage(error) === 'Wrong PIN code';

/** One lock flight for the root shield and TopBar, including PIN-prompt routes without a TopBar. */
export const requestSessionLock = (): Promise<void> => {
  if (lockFlight) {
    return lockFlight;
  }

  setSessionLockPending(true);
  sessionAccess.isElevated = false;
  sessionAccess.lockStatus = 'locking';
  const mediaCleared = clearSessionMedia();
  assetCacheManager.revoke();
  lockFlight = (async () => {
    try {
      // A stale PIN unlock can finish after its prompt unmounts. Lock only after it settles.
      await waitForSessionUnlocks();
      await lockAuthSession({ signal: AbortSignal.timeout(15_000) });
      markSessionLockSucceeded();
      await closeSessionModals();
      const willReloadDocument = page.url.pathname !== Route.pinPrompt();
      if (willReloadDocument) {
        // The whole document is replaced below, so nothing is read for the old one first: every list and count would
        // be asked for twice, the second time while the first is still being counted (FL-2529). It is hidden before
        // the shield lifts, as what it shows was read while unlocked.
        document.documentElement.style.setProperty('display', 'none', 'important');
        await settleWithin(Promise.resolve(mediaCleared), POST_LOCK_CLEANUP_TIMEOUT_MS);
      } else {
        await invalidateAll();
        eventManager.emit('SessionLocked');
        eventManager.emit('SessionAccessChanged', { isElevated: false });
        await waitForSessionLockRefreshes();
        await mediaCleared;
      }
      await releaseSessionLock();
      clearPrivateBrowserState();
      sessionAccess.lockStatus = 'idle';
      if (willReloadDocument) {
        // Mounted views have independent caches and requests; retain PR131's whole-document boundary.
        revokeSessionView(Route.photos());
      }
    } catch (error) {
      if (isHttpError(error) && error.status === 401) {
        // The authentication itself is gone, so nothing is left to lock: a retry would fail the
        // same way forever. Drop the barrier so it cannot outlive this session, and sign out.
        setSessionLockPending(false);
        sessionAccess.lockStatus = 'idle';
        revokeSessionView(Route.logout());
        return;
      }
      if (sessionAccess.lockPending) {
        // the shield is still up, and the person retries from it
        document.documentElement.style.removeProperty('display');
      }
      // The shield stays up and says so itself: toasts are hidden underneath it.
      sessionAccess.lockStatus = 'failed';
      handleError(error, get(t)('errors.something_went_wrong'));
    } finally {
      lockFlight = undefined;
    }
  })();
  return lockFlight;
};

/**
 * A pending lock belongs to the session that started it; a new sign-in or a sign-out ends it, so the
 * flag can never carry into the next session. The root layout installs this once.
 */
export const watchSessionLockOwner = () => {
  const dropPendingLock = () => {
    if (lockFlight) {
      return;
    }
    setSessionLockPending(false);
    sessionAccess.lockStatus = 'idle';
  };
  return eventManager.on({ AuthLogin: dropPendingLock, AuthLogout: dropPendingLock });
};
