<script lang="ts">
  /**
   * The owner's private note, after everything else in Work's Info (FL-2490, prototype `MorphingInspector`). It
   * saves as it is typed. Escape puts back the note as it was when typing began. One component per item (`{#key}`).
   */
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import { readNote, saveNote, typeNote } from '$lib/frameleaf/private-note';
  import { toastManager } from '@frameleaf/ui';
  import { onDestroy, onMount, untrack } from 'svelte';
  import { t } from 'svelte-i18n';

  let { assetId }: { assetId: string } = $props();

  // Captured: a prop stays live after the component is gone.
  const id = untrack(() => assetId);
  const fieldId = $props.id();

  let text = $state<string | null>(null);
  let failed = $state<'read' | 'save' | null>(null);
  let busy = $state(false);
  let before = '';
  let timer: ReturnType<typeof setTimeout> | undefined;
  let gone = false;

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

  onMount(() => void read());
  onDestroy(() => {
    gone = true;
    void save();
  });
</script>

<svelte:document onvisibilitychange={() => document.hidden && void save()} />

<section class="note">
  <h3><label for={fieldId}>{$t('frameleaf_boards_note')}</label></h3>
  {#if text !== null}
    <textarea
      id={fieldId}
      rows="2"
      maxlength="20000"
      placeholder={$t('frameleaf_person_notes_add')}
      bind:value={() => text, (value) => type(value ?? '')}
      onfocus={() => (before = text ?? '')}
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
  {/if}
  {#if failed}
    <div class="fl-scope">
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
