<script lang="ts">
  /**
   * The owner's private note, after everything else in Work's Info (FL-2490, prototype `MorphingInspector`). It
   * saves as it is typed. Escape puts back the note as it was when typing began. One component per item (`{#key}`).
   * When another window changed the note, both texts are kept, in the field.
   */
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import { readNote, saveNote, typeNote, watchNote } from '$lib/frameleaf/private-note';
  import { toastManager } from '@frameleaf/ui';
  import { onDestroy, onMount, tick, untrack } from 'svelte';
  import { t } from 'svelte-i18n';

  let { assetId }: { assetId: string } = $props();

  const MAX_LENGTH = 20_000;

  // Captured: a prop stays live after the component is gone.
  const id = untrack(() => assetId);
  const fieldId = $props.id();

  let text = $state<string | null>(null);
  let failed = $state<'read' | 'save' | null>(null);
  let busy = $state(false);
  let before = '';
  let timer: ReturnType<typeof setTimeout> | undefined;
  let gone = false;
  let field = $state<HTMLTextAreaElement>();

  const read = async () => {
    busy = true;
    try {
      const note = await readNote(id);
      if (!gone) {
        text = note.text;
        failed = note.isSaved ? null : 'save';
      }
    } catch {
      failed = 'read';
    } finally {
      busy = false;
    }
  };

  /** Coming back to the field or the window: the note may have been changed in another. Quiet, so a failure is too. */
  const refresh = async () => {
    if (text === null || failed) {
      return;
    }
    try {
      const note = await readNote(id);
      if (!gone && note.isSaved && note.text !== text) {
        text = note.text;
        before = note.text;
      }
    } catch {
      // the text on screen is still the last one read; a save from it is checked by the server
    }
  };

  const save = async () => {
    clearTimeout(timer);
    if (text === null) {
      return;
    }
    busy = true;
    const isSaved = await saveNote(id);
    busy = false;
    failed = isSaved ? null : 'save';
    if (gone && !isSaved) {
      toastManager.danger($t('frameleaf_boards_note_failed'));
    }
  };

  const type = (value: string) => {
    text = value;
    typeNote(id, value);
    clearTimeout(timer);
    timer = setTimeout(() => void save(), 800);
  };

  onMount(() => {
    void read();
    return watchNote(id, (merged, theirs) => {
      const caret = field?.selectionStart ?? 0;
      text = merged;
      before = theirs;
      void tick().then(() => field?.setSelectionRange(caret, caret));
    });
  });
  onDestroy(() => {
    gone = true;
    void save();
  });
</script>

<svelte:document onvisibilitychange={() => void (document.hidden ? save() : refresh())} />

<section class="note">
  <h3><label for={fieldId}>{$t('frameleaf_boards_note')}</label></h3>
  {#if text !== null}
    <textarea
      id={fieldId}
      rows="2"
      bind:this={field}
      maxlength={MAX_LENGTH}
      aria-describedby="{fieldId}-private"
      placeholder={$t('frameleaf_person_notes_add')}
      bind:value={() => text, (value) => type(value ?? '')}
      onfocus={() => {
        before = text ?? '';
        void refresh();
      }}
      onblur={() => void save()}
      onkeydown={(event) => {
        if (event.key === 'Escape' && !event.isComposing) {
          event.stopPropagation();
          if (text !== before) {
            type(before);
          }
          event.currentTarget.blur();
        }
      }}></textarea>
    {#if text.length >= MAX_LENGTH}
      <p role="status">{$t('frameleaf_work_note_full')}</p>
    {/if}
    <p id="{fieldId}-private">{$t('frameleaf_work_note_private')}</p>
  {/if}
  {#if failed}
    <div class="fl-scope" {@attach (node) => node.scrollIntoView?.({ block: 'nearest' })}>
      <InlineError
        compact
        message={$t(failed === 'save' ? 'frameleaf_boards_note_failed' : 'frameleaf_item_details_unavailable')}
        retrying={busy}
        onRetry={failed === 'save' ? save : read}
      />
    </div>
  {/if}
</section>

<style>
  :global(:root[data-look='2'] .fl2-work-info .fl-info:has(+ .note)) {
    padding-block-end: 0;
  }
  .note {
    padding-block: var(--fl-space-4);
  }
  .fl-scope {
    margin-top: var(--fl-space-2);
  }
  h3 {
    margin: 0 0 var(--fl-space-2);
    color: var(--fl-text);
    font-size: var(--fl-font-callout);
    font-weight: 550;
  }
  textarea {
    display: block;
    width: 100%;
    min-height: 44px;
    max-height: 20rem;
    padding: var(--fl-space-2) var(--fl-space-3);
    border: 1px solid transparent;
    border-radius: var(--fl-radius-control);
    color: var(--fl-text);
    background: var(--fl-raised);
    font: inherit;
    font-size: var(--fl-font-small);
    line-height: 1.6;
    field-sizing: content;
    resize: none;
  }
  p {
    margin: var(--fl-space-1) 0 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  textarea::placeholder {
    color: var(--fl-muted);
  }
  textarea:hover {
    border-color: var(--fl-border);
  }
  textarea:focus {
    border-color: var(--fl-accent);
    outline: none;
  }
</style>
