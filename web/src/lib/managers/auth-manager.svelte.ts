import {
  getMyPreferences,
  getMyUser,
  getServerFeatures,
  isHttpError,
  logout,
  type UserAdminResponseDto,
  type UserMeResponseDto,
  type UserPreferencesResponseDto,
} from '@frameleaf/sdk';
import { untrack } from 'svelte';
import { browser } from '$app/env';
import { goto } from '$app/navigation';
import { page } from '$app/state';
import { forgetOtherAccountsEagleImports } from '$lib/frameleaf/eagle/eagle-import-record';
import { keepExtensionContinue } from '$lib/frameleaf/extension-sign-in';
import { hasLocalOfflineAlbums } from '$lib/frameleaf/local-offline';
import { withoutLockedRuleIds } from '$lib/frameleaf/locked-rules';
import { clearPrivateBrowserState, getPrivateBrowserStateGeneration } from '$lib/frameleaf/private-browser-state';
import { retireStudioImportSessions } from '$lib/frameleaf/studio/import-retention';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { Route } from '$lib/route';
import { withBase } from '$lib/utils/base-path';
import { isFrameleafSignInRequired } from '$lib/utils/handle-error';
import { isSharedLinkRoute } from '$lib/utils/navigation';
import { revokeSessionView } from '$lib/utils/session-privacy';

type SignedInUser = UserAdminResponseDto & Pick<UserMeResponseDto, 'passwordChangeRequired'>;

const AUTH_COOKIE_NAME = 'frameleaf_is_authenticated';

/**
 * FL-1771: treat 401 and Frameleaf sign-in-required responses as an already-terminated session;
 * other failures (network or 5xx) mean the server session may still be active.
 */
const isSessionAlreadyEnded = (error: unknown): boolean =>
  (isHttpError(error) && error.status === 401) || isFrameleafSignInRequired(error);

class AuthManager {
  isPurchased = $state(false);
  isSharedLink = $derived(isSharedLinkRoute(page.route?.id));
  params = $derived(this.isSharedLink ? { key: page.params.key, slug: page.params.slug } : {});

  #user = $state<SignedInUser>();
  #preferences = $state<UserPreferencesResponseDto>();
  #sessionEpoch = $state(0);
  #inFlightLoad?: Promise<void>;
  /** FL-1798: single-use cache of preferences fetched by `refresh()` for startup consumers. */
  #freshPreferences?: { value: UserPreferencesResponseDto; capturedAt: number };

  constructor() {
    eventManager.on({
      // FL-34: a deleted session clears active views, players, and downloads immediately.
      SessionDelete: () => {
        this.#freshPreferences = undefined;
        revokeSessionView(Route.logout());
      },
      // Lock/access changes alter which preferences the server returns, so discard any cached copy.
      SessionLocked: () => {
        this.#freshPreferences = undefined;
      },
      SessionAccessChanged: () => {
        this.#freshPreferences = undefined;
      },
      UserPinCodeReset: () => {
        this.#freshPreferences = undefined;
      },
    });
  }

  get authenticated(): boolean {
    return Boolean(this.#user && this.#preferences);
  }

  get user(): SignedInUser {
    if (!this.#user) {
      throw new TypeError('AuthManager.user is undefined');
    }

    return this.#user;
  }

  get preferences(): UserPreferencesResponseDto {
    if (!this.#preferences) {
      throw new TypeError('AuthManager.preferences is undefined');
    }

    return this.#preferences;
  }

  captureSession({ reactive = false }: { reactive?: boolean } = {}): () => boolean {
    // Reading the epoch untracked prevents async guards from subscribing caller effects to sign-out.
    const epoch = untrack(() => this.#sessionEpoch);
    const privateEpoch = getPrivateBrowserStateGeneration();
    const isCurrent = () => epoch === this.#sessionEpoch && privateEpoch === getPrivateBrowserStateGeneration();

    return reactive ? isCurrent : () => untrack(isCurrent);
  }

  /** FL-1798: coalesces cold-load auth reads shared between layout and route loaders. */
  load(): Promise<void> {
    if (this.authenticated || !this.#hasAuthCookie()) {
      return Promise.resolve();
    }

    if (!this.#inFlightLoad) {
      const pending = this.refresh().finally(() => {
        if (this.#inFlightLoad === pending) {
          this.#inFlightLoad = undefined;
        }
      });
      this.#inFlightLoad = pending;
    }

    return this.#inFlightLoad;
  }

  /**
   * FL-1798: returns preferences fetched recently by `refresh()` at most once so startup stores
   * avoid duplicate requests on initial load.
   */
  takeFreshPreferences(maxAgeMs = 10_000): UserPreferencesResponseDto | undefined {
    const cached = this.#freshPreferences;
    this.#freshPreferences = undefined;

    if (!cached || Date.now() - cached.capturedAt > maxAgeMs) {
      return undefined;
    }

    return cached.value;
  }

  async refresh(): Promise<void> {
    const isCurrent = this.captureSession();
    try {
      const [user, preferences] = await Promise.all([getMyUser(), getMyPreferences()]);
      if (!isCurrent()) {
        return;
      }

      this.setUser(user);
      this.setPreferences(preferences);
      this.#freshPreferences = { value: preferences, capturedAt: Date.now() };

      const isCurrentAccount = this.captureSession();
      // FL-2098: announce user load alongside `authenticated` becoming true so downstream loads stay aligned.
      eventManager.emit('AuthUserLoaded', user);

      if (user.license?.activatedAt) {
        this.isPurchased = true;
      } else {
        // FL-156: check server supporter status when no individual licence is active.
        const features = await getServerFeatures().catch(() => undefined);
        if (features) {
          eventManager.emit('ServerFeaturesLoaded', features);
        }

        if (!isCurrentAccount()) {
          return;
        }

        // FL-1771: clear supporter badge when removed; retain current badge if the feature check failed.
        if (features) {
          this.isPurchased = features.supporter;
        }
      }

      // FL-1771: clear Eagle import records belonging to any other account in this browser.
      void Promise.resolve(forgetOtherAccountsEagleImports(user.id)).catch(() => {});
    } catch {
      // Keep unauthenticated or prior state when bootstrap read fails.
    }
  }

  /**
   * FL-146 (FL-77): re-reads account preferences after a remote administrator change.
   * Preserves local preferences if the fetch fails, and answers whether they are fresh.
   */
  async refreshPreferences(): Promise<boolean> {
    if (!this.authenticated) {
      return false;
    }

    const isCurrent = this.captureSession();
    try {
      const preferences = await getMyPreferences();
      if (!isCurrent()) {
        return false;
      }

      this.setPreferences(preferences);
      eventManager.emit('UserPreferencesRemoteUpdate');
      return true;
    } catch {
      // Retain existing preferences on transient network error.
      return false;
    }
  }

  setUser(user: SignedInUser): void {
    const previousId = this.#user?.id;
    if (previousId !== user.id) {
      this.#sessionEpoch += 1;
      this.isPurchased = false;
    }
    if (previousId && previousId !== user.id) {
      retireStudioImportSessions();
    }

    this.#user = user;
  }

  /** FL-67: strip locked rule IDs from session-wide preferences; only the unlocked rules editor reads them directly. */
  setPreferences(preferences: UserPreferencesResponseDto): void {
    this.#preferences = withoutLockedRuleIds(preferences);
  }

  /**
   * Ends the server session and clears local browser state. Returns `false` if the server could not
   * confirm sign-out (FL-1771), keeping local state aligned with the active server session.
   */
  async logout(options: { continue?: string } = {}): Promise<boolean> {
    let redirectUri = Route.login(options.continue ? { continue: options.continue } : undefined);
    let signedOut = false;

    const tryLogout = async (): Promise<boolean> => {
      try {
        const response = await logout();
        signedOut = true;
        if (response.redirectUri) {
          // FL-962: prefix app-relative redirects returned by the server with the configured base path.
          redirectUri = withBase(response.redirectUri);
        }
        return true;
      } catch (error) {
        if (isSessionAlreadyEnded(error)) {
          return true;
        }
        console.error('[authManager.logout]: the session could not be ended', error);
        return false;
      }
    };

    // Retry once to handle brief disconnects or server restarts.
    if (!(await tryLogout()) && !(await tryLogout())) {
      return false;
    }

    retireStudioImportSessions();
    // FL-80: clear account-scoped private browser state before handing off to local or external redirects.
    clearPrivateBrowserState({ signedOut });

    if (redirectUri.startsWith('/')) {
      this.isPurchased = false;
      this.reset();
      eventManager.emit('AuthLogout');

      if (hasLocalOfflineAlbums()) {
        revokeSessionView(Route.logout());
      } else {
        await goto(redirectUri);
      }
      return true;
    }

    let isSafeExternalRedirect: boolean;
    try {
      const parsed = new URL(redirectUri);
      isSafeExternalRedirect = parsed.protocol === 'https:' || parsed.protocol === 'http:';
    } catch {
      isSafeExternalRedirect = false;
    }

    if (!isSafeExternalRedirect) {
      this.isPurchased = false;
      this.reset();
      eventManager.emit('AuthLogout');
      await goto(Route.login());
      return true;
    }

    // FL-655: preserve return destination across external OIDC/provider sign-out redirects.
    if (options.continue) {
      keepExtensionContinue(options.continue);
    }
    location.assign(redirectUri);
    return true;
  }

  reset(): void {
    this.#sessionEpoch += 1;
    this.#inFlightLoad = undefined;
    this.#freshPreferences = undefined;
    retireStudioImportSessions();
    this.isPurchased = false;
    this.#user = undefined;
    this.#preferences = undefined;
  }

  #hasAuthCookie(): boolean {
    if (!browser) {
      return false;
    }

    for (const part of document.cookie.split('; ')) {
      const [cookieName] = part.split('=', 1);
      if (cookieName === AUTH_COOKIE_NAME) {
        return true;
      }
    }

    return false;
  }
}

export const authManager = new AuthManager();
