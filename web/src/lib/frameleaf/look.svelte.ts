import {
  LookDesign,
  type LookLayoutResponse,
  LookView,
  type LookWorkspace,
  updateMyPreferences,
  type LookUpdate,
} from '@frameleaf/sdk';
import { untrack } from 'svelte';
import { t } from 'svelte-i18n';
import { get } from 'svelte/store';
import { browser } from '$app/env';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { handleError } from '$lib/utils/handle-error';

/**
 * Which look the app wears: the classic one, or Frameleaf 2.0 in its Everyday or Advanced view.
 *
 * The choice belongs to the account. This browser keeps a copy so app.html can set it before the first
 * paint and the signed-out pages match; the account's own choice wins as soon as it is read.
 */
export const LOOK_KEY = 'frameleaf-look';

/** Set once this device has opened Advanced, which the first time goes to Work (FL-2482). */
export const ADVANCED_OPENED_KEY = 'frameleaf-advanced-opened';

/**
 * How the copy names the classic look. Before 2.0 became the default every browser held `classic`, chosen or not,
 * so that word says nothing; app.html reads this one too.
 */
export const CLASSIC_COPY = 'original';

/** Everything only 2.0 draws, loaded when it is on, so the classic look never downloads it. */
type Look2Shell = typeof import('$lib/frameleaf/look2-shell');

type LookChoice = { design: LookDesign; view: LookView };

const readCopy = (): LookChoice => {
  let saved: string | null = null;
  try {
    saved = browser ? localStorage.getItem(LOOK_KEY) : null;
  } catch {
    // Storage blocked: 2.0 until the account answers.
  }
  const [design, view] = (saved ?? '').split(' ', 2);
  return {
    design: design === CLASSIC_COPY ? LookDesign.Classic : LookDesign.V2,
    view: view === 'advanced' ? LookView.Advanced : LookView.Everyday,
  };
};

export class LookStore {
  #copy = $state<LookChoice>(readCopy());
  // Always replaced whole; a deep state would hand out copies that no longer match what was asked for.
  #unsaved = $state.raw<LookUpdate>({});
  #shell = $state.raw<Look2Shell>();
  #saving: Promise<void> = Promise.resolve();
  #asked: string | null = null;

  constructor() {
    eventManager.on({
      AuthLogout: () => {
        this.#unsaved = {};
        this.#asked = null;
      },
    });
  }

  #account() {
    return authManager.authenticated && !authManager.isSharedLink;
  }

  #saved(): LookChoice & { used: LookWorkspace[] } {
    const account = this.#account() ? authManager.preferences?.look : undefined;
    return { used: [], ...this.#copy, ...account, ...this.#unsaved };
  }

  get isV2(): boolean {
    return this.#saved().design === LookDesign.V2;
  }

  get view(): LookView {
    return this.#saved().view;
  }

  get isAdvanced(): boolean {
    return this.isV2 && this.view === LookView.Advanced;
  }

  /** An account from before 2.0 became the default is told once. Choosing a look, in the note or elsewhere, is the answer. */
  get noteDue(): boolean {
    return this.#account() && this.isV2 && !this.#unsaved.design && authManager.preferences.look?.noteSeen === false;
  }

  /**
   * The note was closed without an answer. Another tab or device may have answered meanwhile, so read the account
   * again and mark the note as seen only when it is still due and nothing changed since. When either fails the
   * note comes once more.
   */
  async dismissNote() {
    const isCurrentSession = authManager.captureSession();
    if (!(await authManager.refreshPreferences()) || !this.noteDue) {
      return;
    }
    try {
      const preferences = await updateMyPreferences({
        userPreferencesUpdateDto: {
          look: { design: LookDesign.V2 },
          expectedRevision: authManager.preferences.revision,
        },
      });
      if (isCurrentSession()) {
        authManager.setPreferences(preferences);
      }
    } catch {
      // Most likely a choice made elsewhere in between: show that one.
      if (isCurrentSession()) {
        await authManager.refreshPreferences();
      }
    }
  }

  /** The workspaces this account has opened; they join the Everyday menu. */
  get used(): LookWorkspace[] {
    return this.#saved().used;
  }

  /** Where each page appears in `view` (look-layout.ts); none before the account is read. */
  layoutOf(view: LookView): LookLayoutResponse | undefined {
    return (
      (this.#unsaved.layouts?.[view] as LookLayoutResponse | undefined) ??
      (this.#account() ? authManager.preferences.look?.layouts?.[view] : undefined)
    );
  }

  setLayout(layout: LookLayoutResponse, view = this.view) {
    return this.set({ layouts: { ...this.#unsaved.layouts, [view]: layout } });
  }

  /** Everyday always shows the whole sidebar; only Advanced (and the classic look) narrows it to icons. */
  get canCollapseRail(): boolean {
    return !this.isV2 || this.isAdvanced;
  }

  /** The 2.0 pieces, once loaded. Until then, and in the classic look, the shell draws its classic self. */
  get shell(): Look2Shell | undefined {
    return this.isV2 ? this.#shell : undefined;
  }

  async loadShell() {
    if (this.isV2 && !this.#shell) {
      try {
        this.#shell = await import('$lib/frameleaf/look2-shell');
      } catch {
        // Offline, or an update replaced the file: the classic shell still works, and the next page asks again.
      }
    }
  }

  /** Put the look on the page and keep this browser's copy current. */
  apply(target: HTMLElement = document.documentElement) {
    const { design, view } = this.#saved();
    if (this.#copy.design !== design || this.#copy.view !== view) {
      this.#copy = { design, view };
    }
    if (design === LookDesign.V2) {
      target.dataset.look = '2';
      target.dataset.view = view;
      untrack(() => void this.loadShell());
    } else {
      delete target.dataset.look;
      delete target.dataset.view;
    }
    try {
      localStorage.setItem(LOOK_KEY, `${design === LookDesign.V2 ? design : CLASSIC_COPY} ${view}`);
    } catch {
      // Storage blocked: the account still remembers.
    }
  }

  /** Shows at once. A save that fails says so and keeps the choice until the page is loaded again. */
  set(patch: LookUpdate): Promise<void> {
    this.#unsaved = { ...this.#unsaved, ...patch };
    if (!this.#account()) {
      return Promise.resolve();
    }
    const isCurrentSession = authManager.captureSession();
    // One at a time, so an earlier answer can't arrive late and undo a later choice.
    this.#saving = this.#saving.then(() => this.#save(patch, isCurrentSession));
    return this.#saving;
  }

  async #save(patch: LookUpdate, isCurrentSession: () => boolean) {
    if (!isCurrentSession()) {
      return;
    }
    try {
      const preferences = await updateMyPreferences({ userPreferencesUpdateDto: { look: patch } });
      if (!isCurrentSession()) {
        return;
      }
      authManager.setPreferences(preferences);
      // A later choice may already be waiting for its own answer.
      this.#unsaved = Object.fromEntries(
        Object.entries(this.#unsaved).filter(([key, value]) => patch[key as keyof LookUpdate] !== value),
      );
    } catch (error) {
      if (isCurrentSession()) {
        handleError(error, get(t)('frameleaf_library_view_save_failed'));
      }
    }
  }

  /** `?look=v2` and `?look=classic` choose the look for this account, once per visit to such an address. */
  openFrom(url: { searchParams: Pick<URLSearchParams, 'get'> }) {
    const asked = url.searchParams.get('look');
    if (!this.#account() || asked === this.#asked) {
      return;
    }
    this.#asked = asked;
    const design = asked === 'v2' ? LookDesign.V2 : asked === 'classic' ? LookDesign.Classic : undefined;
    if (design && design !== this.#saved().design) {
      void this.set({ design });
    }
  }

  noteUsed(workspace: LookWorkspace) {
    if (this.#account() && !this.used.includes(workspace)) {
      void this.set({ used: [...this.used, workspace] });
    }
  }
}

export const look = new LookStore();
