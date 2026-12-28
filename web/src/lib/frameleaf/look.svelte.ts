import { LookDesign, LookView, type LookWorkspace, updateMyPreferences, type LookUpdate } from '@frameleaf/sdk';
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

type LookChoice = { design: LookDesign; view: LookView };

const readCopy = (): LookChoice => {
  let saved: string | null = null;
  try {
    saved = browser ? localStorage.getItem(LOOK_KEY) : null;
  } catch {
    // Storage blocked: the classic look until the account answers.
  }
  const [design, view] = (saved ?? '').split(' ', 2);
  return {
    design: design === 'v2' ? LookDesign.V2 : LookDesign.Classic,
    view: view === 'advanced' ? LookView.Advanced : LookView.Everyday,
  };
};

export class LookStore {
  #copy = $state<LookChoice>(readCopy());
  #unsaved = $state<LookUpdate>({});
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
    const account = this.#account() ? authManager.preferences.look : undefined;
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

  /** The workspaces this account has opened; they join the Everyday menu. */
  get used(): LookWorkspace[] {
    return this.#saved().used;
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
    } else {
      delete target.dataset.look;
      delete target.dataset.view;
    }
    try {
      localStorage.setItem(LOOK_KEY, `${design} ${view}`);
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
