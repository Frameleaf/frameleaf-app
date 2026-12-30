import { untrack } from 'svelte';
import { t } from 'svelte-i18n';
import { get } from 'svelte/store';
import * as navigation from '$app/navigation';
import { askedForAll, ownPreferencesPending } from '$lib/components/frameleaf/settings/own-preferences-pending.svelte';
import { confirmFrameleaf } from '$lib/frameleaf/confirm';
import { settingsPageOf } from '$lib/frameleaf/settings-areas';

export type UnsavedGuardOptions = {
  /** Called after the user confirms leaving and navigation completes, to reset local state if still mounted. */
  onDiscard?: () => void;
  /**
   * Whether `from` and `to` stay on the same form (so navigation should not prompt).
   * Defaults to comparing `settingsPageOf(from)` and `settingsPageOf(to)`.
   */
  samePage?: (from: URL, to: URL) => boolean;
};

const defaultSamePage = (from: URL, to: URL) => settingsPageOf(from) === settingsPageOf(to);

/**
 * Protects a Settings form from losing unsaved changes on navigation or tab close (FL-2520):
 * - Holds `ownPreferencesPending` while `isDirty()` is true so Settings marks the page pending
 *   and keeps it mounted during Settings search.
 * - Registers `beforeunload` while `isDirty()` is true.
 * - Intercepts `beforeNavigate` when leaving the page while `isDirty()` is true (unless
 *   `askedForAll()` lets `SettingsSaveBar` ask one combined question), prompts with
 *   `confirmFrameleaf`, and discards on confirmation.
 */
export const guardUnsavedChanges = (isDirty: () => boolean, options: UnsavedGuardOptions = {}) => {
  const samePage = options.samePage ?? defaultSamePage;
  const passes = askedForAll();
  let asking = false;

  const askToLeave = async (destination: URL) => {
    if (asking) {
      return;
    }
    asking = true;
    try {
      const translate = get(t);
      const discard = await confirmFrameleaf({
        title: translate('frameleaf_account_prefs_own_leave_notice'),
        confirmText: translate('frameleaf_account_prefs_discard_continue'),
        cancelText: translate('frameleaf_account_prefs_keep_editing'),
        danger: true,
      });
      if (discard) {
        await ownPreferencesPending.discardWith(() => navigation.goto(destination));
        options.onDiscard?.();
      }
    } finally {
      asking = false;
    }
  };

  if ('beforeNavigate' in navigation && typeof navigation.beforeNavigate === 'function') {
    navigation.beforeNavigate(({ cancel, from, to, type }) => {
      if (type === 'leave' || !to || !untrack(isDirty)) {
        return;
      }
      if (from && samePage(from.url, to.url)) {
        return;
      }
      if (passes({ from, to })) {
        return;
      }
      cancel();
      void askToLeave(to.url);
    });
  }

  $effect(() => {
    if (!isDirty()) {
      return;
    }
    const release = ownPreferencesPending.hold();
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    addEventListener('beforeunload', warn);
    return () => {
      release();
      removeEventListener('beforeunload', warn);
    };
  });
};
