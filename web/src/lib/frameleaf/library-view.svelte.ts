import { updateMyPreferences } from '@frameleaf/sdk';
import { t } from 'svelte-i18n';
import { get } from 'svelte/store';
import {
  DEFAULT_LIBRARY_VIEW,
  libraryViewFrom,
  LOOK2_VIEW,
  type LibraryViewOptions,
  type Look2View,
} from '$lib/frameleaf/library-view';
import { look } from '$lib/frameleaf/look.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { handleError } from '$lib/utils/handle-error';

/** Switches flipped one after another are saved together. */
const SAVE_DELAY_MS = 400;
export const LOOK2_VIEW_KEY = 'frameleaf-look2-view';
const LOOK2_KEYS: ReadonlySet<string> = new Set(Object.keys(LOOK2_VIEW));

/** The defaults the account knows: Star Cards and Everyday's scrubber are only ever kept on the device. */
const ACCOUNT_DEFAULTS = Object.fromEntries(
  Object.entries(DEFAULT_LIBRARY_VIEW).filter(([key]) => key !== 'starCards' && key !== 'everydayScrubber'),
) as Partial<LibraryViewOptions>;

const readLook2View = (): Look2View => {
  try {
    const saved = JSON.parse(localStorage.getItem(LOOK2_VIEW_KEY) ?? '{}') as Record<string, unknown> | null;
    const read = Object.entries(LOOK2_VIEW).map(([key, off]) => [
      key,
      typeof saved?.[key] === 'boolean' ? saved[key] : off,
    ]);
    return Object.fromEntries(read) as Look2View;
  } catch {
    return { ...LOOK2_VIEW };
  }
};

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
  /** 2.0's own switches, on this device (`LOOK2_VIEW`). */
  #look2 = $state(readLook2View());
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
      ...(look.isV2 && this.#look2),
    });
  }

  /** Keep the switches 2.0 has of its own on this device; what is left is the account's. */
  #setLook2(patch: Partial<LibraryViewOptions>): Partial<LibraryViewOptions> {
    const own = Object.entries(patch).filter(([key]) => LOOK2_KEYS.has(key));
    this.#look2 = { ...this.#look2, ...(Object.fromEntries(own) as Partial<Look2View>) };
    try {
      localStorage.setItem(LOOK2_VIEW_KEY, JSON.stringify(this.#look2));
    } catch {
      // Private mode or a full quota: the choice lasts for this page only.
    }
    return Object.fromEntries(Object.entries(patch).filter(([key]) => !LOOK2_KEYS.has(key)));
  }

  set(change: Partial<LibraryViewOptions>) {
    const patch = look.isV2 ? this.#setLook2(change) : change;
    if (Object.keys(patch).length === 0) {
      return;
    }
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
    this.set({ ...ACCOUNT_DEFAULTS, quickFilterButtons, ...(look.isV2 && LOOK2_VIEW) });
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
