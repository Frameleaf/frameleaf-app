import { pruneExpiredOAuthRequests } from '$lib/frameleaf/auth-session-preference';

/**
 * FL-80: private state this browser keeps for the signed-in account is cleared at sign-out, so the
 * next person to use the browser starts clean. Every `frameleaf…` key in local and session storage,
 * and every `frameleaf…` cache of the Cache API, is removed (recent commands, job history, settings drafts, onboarding progress, Studio hand-off,
 * library and viewer sessions, iCloud and enrichment drafts, the pending lock), except:
 *
 * - the sign-in choices `auth-session-preference.ts` manages (`frameleaf.auth.*`), which a forced
 *   password change keeps for one sign-in and which never name any content; of its OAuth request
 *   records only live ones (under 15 minutes old) stay, and expired ones are removed; and
 * - this device's display preferences, which describe the screen rather than the account; and
 * - the token of a browser paired as a frame (FL-858): the frame's own, not the session's, so only an
 *   actual sign-out (`signedOut`) removes it, never a lock or a session that ended by itself.
 *
 * Keys a future feature adds under the `frameleaf` prefix are private by default.
 */
export const DEVICE_PREFERENCE_KEYS: ReadonlySet<string> = new Set([
  'frameleaf-ui-theme',
  // the look this browser last showed (look.svelte.ts)
  'frameleaf-look',
  'frameleaf-thumbnail-size',
  'frameleaf-work-filenames',
  'frameleaf.rail.closedSections',
  'frameleaf.search.advanced',
  // which information-panel folds were left open (FL-1811): layout of this screen, naming no content
  'frameleaf-viewer-info-folds',
  // whether each 2.0 view shows the viewer's filmstrip (look2-filmstrip.svelte.ts)
  'frameleaf-look2-filmstrip',
  // when a tab of this browser was last unlocked (session-privacy-guard): a time, naming no content,
  // that must survive the clear a lock does so tabs loading during the lock still revalidate
  'frameleaf:session:elevated-until',
]);

export const FRAME_TOKEN_KEY = 'frameleaf-frame-token';

const AUTH_PREFIX = 'frameleaf.auth.';

// Invalidate writers synchronously, before storage removal or navigation can fire pagehide and
// component teardown callbacks. A newly mounted editor after revalidation captures the new value.
let privateStateGeneration = 0;
export const getPrivateBrowserStateGeneration = () => privateStateGeneration;

// Written before the prefix rule covered them; cleared like the rest (FL-1771).
const LEGACY_PRIVATE_PREFIXES = ['fl-best-photos-later:'];

export const isPrivateBrowserKey = (key: string) =>
  (key.startsWith('frameleaf') &&
    !key.startsWith(AUTH_PREFIX) &&
    !DEVICE_PREFERENCE_KEYS.has(key) &&
    key !== FRAME_TOKEN_KEY) ||
  LEGACY_PRIVATE_PREFIXES.some((prefix) => key.startsWith(prefix));

const clearStore = (store: Storage | undefined) => {
  if (!store) {
    return;
  }
  const keys: string[] = [];
  for (let index = 0; index < store.length; index++) {
    const key = store.key(index);
    if (key !== null && isPrivateBrowserKey(key)) {
      keys.push(key);
    }
  }
  for (const key of keys) {
    store.removeItem(key);
  }
};

const storageOrUndefined = (read: () => Storage) => {
  try {
    return read();
  } catch {
    return undefined;
  }
};

export const clearPrivateBrowserState = ({ signedOut = false } = {}) => {
  privateStateGeneration++;
  if (Reflect.get(globalThis, '__FRAMELEAF_LOCAL_COPY__') === true) {
    try {
      location.assign('/__frameleaf_desktop_copy/cancel');
    } catch {
      // A blocked navigation must never interrupt sign-out.
    }
  }
  pruneExpiredOAuthRequests();
  for (const store of [storageOrUndefined(() => localStorage), storageOrUndefined(() => sessionStorage)]) {
    try {
      clearStore(store);
    } catch {
      // Blocked storage must never stop a sign-out.
    }
  }
  if (signedOut) {
    try {
      localStorage.removeItem(FRAME_TOKEN_KEY);
    } catch {
      // Blocked storage keeps nothing.
    }
  }
  // Photos frame mode saved for offline use (FL-848), in the Cache API.
  if ('caches' in globalThis) {
    void caches
      .keys()
      .then((names) => Promise.all(names.filter((name) => name.startsWith('frameleaf')).map((n) => caches.delete(n))))
      .catch(() => {});
  }
};
