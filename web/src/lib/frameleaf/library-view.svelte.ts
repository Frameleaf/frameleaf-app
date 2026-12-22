import { updateMyPreferences } from '@frameleaf/sdk';
import { t } from 'svelte-i18n';
import { get } from 'svelte/store';
import { DEFAULT_LIBRARY_VIEW, libraryViewFrom, type LibraryViewOptions } from '$lib/frameleaf/library-view';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { handleError } from '$lib/utils/handle-error';

/** Switches flipped one after another are saved together. */
const SAVE_DELAY_MS = 400;

/**
 * The Library View menu's choices for the signed-in account (FL-1398).
 *
 * A change shows at once and is saved to the account's preferences shortly after. What this tab
 * changed wins here until the page is loaded again, so a save that fails (or a server too old to
 * store the group) never flips a switch back under the pointer. A visitor on a shared link gets the
 * defaults and saves nothing.
 */
export class LibraryViewStore {
  #local = $state<Partial<LibraryViewOptions>>({});
  #pending: Partial<LibraryViewOptions> = {};
  #timer: ReturnType<typeof setTimeout> | undefined;
  #inFlight: Promise<void> | undefined;
  #unsubscribe: () => void;

  constructor() {
    this.#unsubscribe = eventManager.on({
      AuthLogout: () => this.resetSession(),
    });
  }

  #account() {
    return authManager.authenticated && !authManager.isSharedLink;
  }

  get value(): LibraryViewOptions {
    return libraryViewFrom({
      ...(this.#account() && authManager.preferences.libraryView),
      ...this.#local,
    });
  }

  set(patch: Partial<LibraryViewOptions>) {
    this.#local = { ...this.#local, ...patch };
    if (!this.#account()) {
      return;
    }
    this.#pending = { ...this.#pending, ...patch };
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.save(), SAVE_DELAY_MS);
  }

  /**
   * "Reset view": every option of the menu back to its default, including Quick filters bar and
   * Highlights & Memories. Custom quick filter button choices stay as configured.
   */
  reset() {
    const { quickFilterButtons } = this.value;
    this.set({ ...DEFAULT_LIBRARY_VIEW, quickFilterButtons });
  }

  /** Drop unsaved overrides and timers when the signed-in account changes or signs out. */
  resetSession() {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#pending = {};
    this.#local = {};
  }

  destroy() {
    this.resetSession();
    this.#unsubscribe();
  }

  /** Save what is waiting now, serializing overlapping saves so later changes always land last. */
  async save() {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (this.#inFlight) {
      return this.#inFlight;
    }
    if (!this.#account() || Object.keys(this.#pending).length === 0) {
      return;
    }
    const run = async () => {
      while (Object.keys(this.#pending).length > 0) {
        if (!this.#account()) {
          this.#pending = {};
          return;
        }
        const isCurrentSession = authManager.captureSession();
        const libraryView = this.#pending;
        this.#pending = {};
        try {
          const preferences = await updateMyPreferences({ userPreferencesUpdateDto: { libraryView } });
          if (isCurrentSession()) {
            authManager.setPreferences(preferences);
          }
        } catch (error) {
          if (isCurrentSession()) {
            handleError(error, get(t)('frameleaf_library_view_save_failed'));
          }
        }
      }
    };
    const promise = run().finally(() => {
      if (this.#inFlight === promise) {
        this.#inFlight = undefined;
      }
      if (this.#account() && Object.keys(this.#pending).length > 0) {
        void this.save();
      }
    });
    this.#inFlight = promise;
    return promise;
  }
}

export const libraryView = new LibraryViewStore();
