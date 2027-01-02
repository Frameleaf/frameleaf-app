import { isHttpError, lockAuthSession } from '@frameleaf/sdk';
import { get } from 'svelte/store';
import { clearPrivateBrowserState } from '$lib/frameleaf/private-browser-state';
import { hasPendingSessionUnlocks, sessionAccess } from '$lib/frameleaf/session-access.svelte';
import { requestSessionLock } from '$lib/frameleaf/session-lock';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { Route } from '$lib/route';
import { uploadAssetsStore } from '$lib/stores/upload';
import { discardAuthStatusReads, readAuthStatus } from '$lib/utils/auth-status-read';
import { isFrameleafSignInRequired } from '$lib/utils/handle-error';
import { revokeSessionView } from '$lib/utils/session-privacy';

export type SessionPrivacyStatus = 'pending' | 'ready' | 'error';

/**
 * Whether the server says this sign-in no longer counts: a 401, or (FL-161) a 403
 * `frameleaf_sign_in_required` for a session that is not a Frameleaf sign-in, reached through remote
 * access. Either way the person has to sign in again, and the login page offers what works here.
 */
const isAuthenticationGone = (error: unknown) =>
  (isHttpError(error) && error.status === 401) || isFrameleafSignInRequired(error);

/**
 * What re-checking the preloaded route data found: `'replaced'` means the caller already left the
 * page (for example the asset in the URL is no longer the caller's to see), so nothing is released.
 */
export type PreloadedDataResult = void | 'replaced';

// Tab storage can outlive the server's PIN elevation across a reload. The first status check must
// discard records written while elevated before the privacy gate mounts any library or editor.
const ELEVATED_TAB_KEY = 'frameleaf:session:elevated-tab';
const elevatedTabStorage = () => {
  try {
    return sessionStorage;
  } catch {
    return null;
  }
};

// Every tab of this browser shares the session, so a new tab's loaders can run while another tab is
// unlocked and that tab can lock before this one checks. Tabs record how long they were elevated;
// a load that starts within this margin of it revalidates its route data.
const ELEVATED_BROWSER_KEY = 'frameleaf:session:elevated-until';
const RECENT_ELEVATION_MS = 15 * 60_000;

// How long before the deadline a page that is uploading asks whether the server extended the unlock.
const UPLOAD_RECHECK_LEAD_MS = 30_000;
const browserStorage = () => {
  try {
    return localStorage;
  } catch {
    return null;
  }
};

/**
 * Whether route loaders that ran before the first status check could have read an unlocked session.
 * Anything unreadable counts as yes: revalidating is the fail-closed answer.
 */
const loadersCouldHaveSeenElevation = (status: { isElevated: boolean; pinExpiresAt?: string }) => {
  if (status.isElevated || status.pinExpiresAt) {
    return true;
  }
  try {
    if (elevatedTabStorage()?.getItem(ELEVATED_TAB_KEY)) {
      return true;
    }
    const storage = browserStorage();
    if (!storage) {
      return true;
    }
    const until = Number(storage.getItem(ELEVATED_BROWSER_KEY) ?? 0);
    return !Number.isFinite(until) || until > Date.now() - RECENT_ELEVATION_MS;
  } catch {
    return true;
  }
};

/**
 * FL-34 (ported from PR131 bebfed12ff and 25990c373c): keeps what an elevated (PIN-unlocked) session
 * shows in step with the server.
 *
 * - The first view of an authenticated app is held (`pending`) until the session's status is
 *   verified, so content loaded while elevated is never shown after the session was locked
 *   elsewhere; a locked first status revalidates the preloaded route data before release.
 * - While elevated, the server's expiry is enforced locally at a conservative deadline (server
 *   `Date` minus rounding and request time) on both the monotonic and wall clocks, so neither a slow
 *   network nor a changed or suspended client clock can extend it.
 * - Focus, page show, visibility and websocket reconnect revalidate; a missed `on_session_lock`
 *   is caught there.
 * - Losing elevation (a lock here or in another tab or session, a PIN reset, the deadline, or an
 *   elevated session that can no longer be verified) discards the whole document through
 *   `revokeSessionView`, which clears media, Picture-in-Picture and downloads first. A session that
 *   was not elevated has nothing unlocked to discard and only revalidates.
 * - A first check that finds the session elevated but cannot establish how long for (no usable
 *   server `Date`) ends the elevation on the server and continues locked, instead of reloading:
 *   a reload would find the same answer and loop.
 * - Passive rechecks (navigation, focus, visibility) share a status read already in flight, the
 *   guard's own or the top bar's (FL-647); every event-driven check sends its own. The status
 *   read never extends the elevation itself (`refreshElevation: false` on the server).
 * - FL-80/FL-83: a PIN unlock that was requested (`SessionAccessChanged`) but not yet verified is
 *   treated as elevated, so a lock, reset or failed check while it settles fails closed instead of
 *   silently accepting it. A revocation while an unlock request is still in flight goes through the
 *   single local lock (`requestSessionLock`), and while that persisted lock barrier is pending the
 *   barrier, not this guard, owns the document; the guard rechecks once it lifts.
 * - An authoritative 401 from the status read means the authentication itself is gone: sign out
 *   (distinct from an offline error, which only fails closed while elevated).
 *
 * - Revoking replaces the document, and with it the upload queue. Uploads extend the unlock on the
 *   server, so while any are left the status is read once more shortly before the deadline. An idle
 *   page is not asked about, so background requests never keep it open.
 *
 * Event-driven: the expiry deadline never waits for a network response.
 */
export const watchSessionPrivacy = (
  isAuthenticated: () => boolean,
  onInitialStatus: (status: SessionPrivacyStatus) => void = () => {},
  revalidatePreloadedData: () => Promise<PreloadedDataResult> = async () => {},
  destination: () => string = () => Route.photos(),
) => {
  let verified = false;
  let elevated = false;
  // A PIN unlock this view heard about but has not verified yet: it fails closed like an elevation.
  let elevationRequested = false;
  let stopped = false;
  let generation = 0;
  let deadline: number | undefined;
  let wallDeadline: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let uploadRecheckTimer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<void> | undefined;
  // the route data was loaded under other access: a lock still settling when this view loaded (the
  // session was unlocked while its loaders ran), or a sign-in here since (they ran signed out)
  let loadedUnderOtherAccess = false;

  const clearTimers = () => {
    clearTimeout(timer);
    clearTimeout(uploadRecheckTimer);
  };

  const revoke = () => {
    if (stopped) {
      return;
    }
    if (hasPendingSessionUnlocks()) {
      // Do not abandon the SDK unlock by reloading: its server mutation can still complete.
      void requestSessionLock();
    }
    if (sessionAccess.lockPending) {
      // The persisted local barrier owns this revocation until the unlock and lock settle.
      generation++;
      clearTimers();
      elevated = false;
      elevationRequested = false;
      deadline = undefined;
      wallDeadline = undefined;
      return;
    }
    stopped = true;
    generation++;
    clearTimers();
    revokeSessionView(destination());
  };

  // Only an elevated view (or one whose unlock is requested or still in flight) holds anything a lock
  // takes away; any other view, including an already-locked page with a PIN or password form, just
  // rechecks.
  const revokeIfElevated = () => (elevated || elevationRequested || hasPendingSessionUnlocks() ? revoke() : refresh());

  /** The authentication itself is gone: nothing of this document may outlive it. */
  const revokeAuthentication = (discard: boolean) => {
    if (stopped) {
      return;
    }
    stopped = true;
    generation++;
    clearTimers();
    // Invalidate a pending PIN callback even when full navigation or its response stalls.
    sessionAccess.revision++;
    sessionAccess.isElevated = false;
    if (discard) {
      revokeSessionView(Route.logout());
    }
  };

  // A passive recheck may share a status read another reader (the top bar) has in flight; every
  // event-driven check sends its own (FL-647).
  const refresh = (passive = false) => {
    const current = check(passive).finally(() => {
      if (inFlight === current) {
        inFlight = undefined;
      }
    });
    inFlight = current;
    return current;
  };

  // navigation, focus and visibility carry no news of their own: join a check already running
  const revalidate = () => inFlight ?? refresh(true);

  const check = async (passive = false) => {
    if (sessionAccess.lockPending && !verified) {
      loadedUnderOtherAccess = true;
    }
    if (stopped || sessionAccess.lockPending) {
      return;
    }
    if (!isAuthenticated()) {
      onInitialStatus('ready');
      return;
    }
    if (!verified) {
      onInitialStatus('pending');
    }
    if (
      elevated &&
      ((deadline !== undefined && deadline <= performance.now()) ||
        (wallDeadline !== undefined && wallDeadline <= Date.now()))
    ) {
      revoke();
      return;
    }
    const request = ++generation;
    try {
      const { status, serverTime, started } = await readAuthStatus(passive ? 'passive' : 'fresh');
      if (stopped || request !== generation || sessionAccess.lockPending) {
        return;
      }
      const expiresAt = status.pinExpiresAt ? Date.parse(status.pinExpiresAt) : NaN;
      // HTTP Date has whole-second precision. Subtract its rounding interval
      // and the entire request duration; a slow or changed client clock cannot
      // extend elevation. Fail closed if the server time cannot be established.
      const remaining = expiresAt - serverTime - 1000 - (performance.now() - started);
      // decided before anything below clears this tab's records
      // kept until a revalidation succeeds: a failed one must not let a retry skip it
      if (!verified && loadersCouldHaveSeenElevation(status)) {
        loadedUnderOtherAccess = true;
      }
      const revalidateLoaders = loadedUnderOtherAccess;
      let isElevated = status.isElevated;
      if (
        isElevated &&
        !verified &&
        !elevated &&
        !elevationRequested &&
        !(Number.isFinite(remaining) && remaining > 0)
      ) {
        // An elevation this view cannot bound: end it rather than reload into the same answer.
        await lockAuthSession();
        // the read that found it elevated no longer describes this session
        discardAuthStatusReads();
        if (stopped || request !== generation) {
          return;
        }
        isElevated = false;
      }
      if (isElevated && !Number.isFinite(remaining)) {
        throw new Error('Unable to verify session expiry');
      }
      const active = isElevated && remaining > 0;
      if ((elevated || isElevated || elevationRequested) && !active) {
        elevationRequested = true;
        revoke();
        return;
      }
      if (active) {
        try {
          elevatedTabStorage()?.setItem(ELEVATED_TAB_KEY, '1');
        } catch {
          // Blocked tab storage cannot hold a recoverable record either.
        }
      } else if (!verified) {
        try {
          if (elevatedTabStorage()?.getItem(ELEVATED_TAB_KEY)) {
            clearPrivateBrowserState();
          }
        } catch {
          // The gate still revalidates route data before release.
        }
      }
      elevated = active;
      elevationRequested = false;
      deadline = active ? performance.now() + remaining : undefined;
      // Wall elapsed time also covers platforms that suspend their monotonic
      // clock during device sleep. Clock changes can clear early, never extend.
      wallDeadline = active ? Date.now() + remaining : undefined;
      if (wallDeadline !== undefined) {
        try {
          browserStorage()?.setItem(ELEVATED_BROWSER_KEY, String(wallDeadline));
        } catch {
          // a tab that cannot record it leaves other tabs to their own checks
        }
      }
      clearTimers();
      if (active) {
        // Other requests can extend the server deadline. A conservative full
        // reload at our last confirmed deadline reauthorizes all displayed data.
        timer = setTimeout(revoke, Math.min(remaining, 2_147_483_647));
        if (remaining > UPLOAD_RECHECK_LEAD_MS) {
          uploadRecheckTimer = setTimeout(
            () => {
              if (get(uploadAssetsStore.remainingUploads) > 0) {
                void refresh();
              }
            },
            Math.min(remaining - UPLOAD_RECHECK_LEAD_MS, 2_147_483_647),
          );
        }
      }
      if (!verified && !active && revalidateLoaders) {
        // Layout loaders can have completed while the session was elevated.
        // Do not mount those results merely because the first status is locked.
        const result = await revalidatePreloadedData();
        if (result === 'replaced') {
          // the caller is leaving this document; nothing of it is released
          stopped = true;
          return;
        }
        if (stopped || request !== generation) {
          return;
        }
      }
      loadedUnderOtherAccess = false;
      verified = true;
      onInitialStatus('ready');
    } catch (error) {
      if (!stopped && request === generation && isAuthenticationGone(error)) {
        revokeAuthentication(true);
      } else if (!stopped && request === generation && (elevated || elevationRequested)) {
        revoke();
      } else if (!stopped && request === generation && !verified) {
        onInitialStatus('error');
      }
    }
  };

  const onVisible = () => {
    if (document.visibilityState === 'visible') {
      void revalidate();
    }
  };
  const unsubscribe = eventManager.on({
    AuthUserLoaded: () => {
      verified = false;
      loadedUnderOtherAccess = true;
      return refresh();
    },
    AuthLogout: () => {
      generation++;
      clearTimers();
      elevated = false;
      elevationRequested = false;
      verified = false;
      deadline = undefined;
      wallDeadline = undefined;
      onInitialStatus('ready');
    },
    WebsocketConnect: () => refresh(),
    SessionAccessChanged: ({ isElevated }) => {
      if (isElevated) {
        elevationRequested = true;
        return refresh();
      }
      return revokeIfElevated();
    },
    // the auth manager discards the document; retire this guard and any pending PIN callback
    SessionDelete: () => revokeAuthentication(false),
    SessionLocked: revokeIfElevated,
    SessionLockedRemote: revokeIfElevated,
    UserPinCodeReset: revokeIfElevated,
  });
  const onRefresh = () => void revalidate();
  addEventListener('focus', onRefresh);
  addEventListener('pageshow', onRefresh);
  document.addEventListener('visibilitychange', onVisible);
  void refresh();

  return {
    refresh: () => refresh(),
    revalidate,
    dispose: () => {
      stopped = true;
      generation++;
      clearTimers();
      unsubscribe();
      removeEventListener('focus', onRefresh);
      removeEventListener('pageshow', onRefresh);
      document.removeEventListener('visibilitychange', onVisible);
    },
  };
};
