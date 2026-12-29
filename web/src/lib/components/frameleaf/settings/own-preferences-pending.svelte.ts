import { untrack } from 'svelte';
import { getSystemConfigDraft } from '$lib/frameleaf/system-config-draft.svelte';

/**
 * Whether one of the account's own preference forms on screen holds unsaved changes (design
 * review finding 70). The forms report it; the settings navigation marks the page they are on with
 * the same pending dot the server settings draft uses.
 */
let held = $state(0);
let discarding = false;

export const ownPreferencesPending = {
  get dirty() {
    return held > 0;
  },
  /** Called by a form while it has unsaved changes; the returned function releases it. */
  hold(): () => void {
    // Called from an effect: the count is changed without that effect coming to depend on it.
    untrack(() => held++);
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      untrack(() => held--);
    };
  },
  /** Leaves with everything unsaved discarded: no form asks again about its own changes on the way. */
  async discardWith(leave: () => Promise<void>) {
    discarding = true;
    try {
      await leave();
    } finally {
      discarding = false;
    }
  },
};

type End = { url: URL } | null;

/**
 * Whether a form on screen may let a navigation pass without its own question: the answer was given, or the
 * settings bar asks one question about all of it, because server settings are unsaved too. Call it while the
 * form is being created.
 */
export const askedForAll = () => {
  const serverDraft = getSystemConfigDraft();
  return ({ from, to }: { from: End; to: End }) =>
    discarding || (untrack(() => !!serverDraft?.dirty) && from?.url.pathname !== to?.url.pathname);
};
