import { onMount } from 'svelte';
import { beforeNavigate, goto } from '$app/navigation';
import { confirmFrameleaf } from '$lib/frameleaf/confirm';
import type { ProjectAutosave } from '$lib/frameleaf/prints/project-autosave';
import { getFormatter } from '$lib/utils/i18n';

/**
 * Asks before a book or calendar is left with changes that could not be saved (a failed save, or a draft changed
 * somewhere else). A change only waiting for its pause is saved on the way out. Call while the editor is set up.
 */
export function guardUnsavedDraft(autosave: () => Pick<ProjectAutosave, 'unsaved' | 'status' | 'discard'> | undefined) {
  let leaving = false;
  const stuck = () => {
    const draft = autosave();
    return !!draft?.unsaved && (draft.status === 'conflict' || draft.status === 'failed');
  };

  beforeNavigate(({ cancel, from, to, type }) => {
    const sameDraft =
      from?.url.pathname === to?.url.pathname &&
      // a design that is not stored yet has no project in its address
      ['view', 'project'].every((key) => from?.url.searchParams.get(key) === to?.url.searchParams.get(key));
    if (leaving || !to || type === 'leave' || sameDraft || !stuck()) {
      return;
    }
    cancel();
    void ask(to.url);
  });

  async function ask(destination: URL) {
    const $t = await getFormatter();
    const discard = await confirmFrameleaf({
      title: $t('frameleaf_prints_leave_unsaved'),
      confirmText: $t('frameleaf_workflows.discard_confirm'),
      cancelText: $t('frameleaf_workflows.discard_keep'),
      danger: true,
    });
    if (!discard) {
      return;
    }
    leaving = true;
    autosave()?.discard();
    // the app's router only goes to its own pages; another site is a full page load
    if (destination.origin === location.origin) {
      await goto(destination);
    } else {
      location.assign(destination);
    }
  }

  onMount(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (!leaving && autosave()?.unsaved) {
        event.preventDefault();
      }
    };
    addEventListener('beforeunload', warn);
    return () => removeEventListener('beforeunload', warn);
  });
}
