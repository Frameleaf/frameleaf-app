<script lang="ts">
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  /**
   * FL-881: writing a text card (prototype `notes/album-actions` "text-cards-edit"): a heading of up to 120
   * characters and a few words of up to 2000, each with its counter. One of the two is enough. ⌘ Enter or
   * Ctrl Enter saves, Escape cancels. Plain text only: what is typed is shown as typed, never as markup.
   */
  const HEADING_MAX = 120;
  const BODY_MAX = 2000;

  interface Props {
    heading?: string;
    body?: string;
    busy?: boolean;
    onSave: (value: { heading: string; body: string }) => void;
    onCancel: () => void;
  }

  let { heading: initialHeading = '', body: initialBody = '', busy = false, onSave, onCancel }: Props = $props();

  const id = $props.id();
  let heading = $state(initialHeading);
  let body = $state(initialBody);
  let headingInput = $state<HTMLInputElement>();
  const empty = $derived(heading.trim() === '' && body.trim() === '');

  onMount(() => headingInput?.focus());

  const save = () => {
    if (!empty && !busy) {
      onSave({ heading: heading.trim(), body: body.trim() });
    }
  };

  const onkeydown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      save();
    }
  };
</script>

<form
  class="fl-text-card-editor"
  aria-label={$t('frameleaf_album_text_card_editor')}
  onsubmit={(event) => {
    event.preventDefault();
    save();
  }}
>
  <div class="field">
    <label class="sr-only" for="{id}-heading">{$t('frameleaf_album_text_card_heading')}</label>
    <input
      bind:this={headingInput}
      id="{id}-heading"
      class="heading fl-large-input"
      maxlength={HEADING_MAX}
      placeholder={$t('frameleaf_album_text_card_heading')}
      bind:value={heading}
      {onkeydown}
    />
    <span class="counter" aria-hidden="true">{heading.length} / {HEADING_MAX}</span>
  </div>
  <div class="field">
    <label class="sr-only" for="{id}-body">{$t('frameleaf_album_text_card_body')}</label>
    <textarea
      id="{id}-body"
      rows="3"
      maxlength={BODY_MAX}
      placeholder={$t('frameleaf_album_text_card_body_placeholder')}
      bind:value={body}
      {onkeydown}></textarea>
    <span class="counter" aria-hidden="true">{body.length} / {BODY_MAX}</span>
  </div>
  <div class="footer">
    <span class="hint">{$t('frameleaf_album_text_card_keys')}</span>
    <div class="buttons">
      <button type="button" class="fl-control" onclick={onCancel}>{$t('cancel')}</button>
      <button type="submit" class="primary fl-control" disabled={empty || busy}>{$t('save')}</button>
    </div>
  </div>
</form>

<style>
  .fl-text-card-editor {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }
  .field {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
  }
  input,
  textarea {
    width: 100%;
    padding: 0.625rem 0.75rem;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-raised);
    color: var(--fl-text);
    font: inherit;
  }
  .heading {
    font-size: 1.125rem;
    font-weight: 600;
  }
  textarea {
    resize: vertical;
    line-height: 1.5;
  }
  input:focus-visible,
  textarea:focus-visible {
    outline: 2px solid var(--fl-accent);
    outline-offset: 1px;
  }
  .counter,
  .hint {
    color: var(--fl-muted);
    font-size: 0.75rem;
  }
  .counter {
    align-self: flex-end;
  }
  .footer {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
  }
  .buttons {
    display: flex;
    gap: 0.5rem;
  }
  .buttons button {
    min-height: 36px;
    padding: 0 1rem;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius);
    background: var(--fl-raised);
    color: var(--fl-text);
  }
  .buttons .primary {
    background: var(--fl-accent);
    border-color: var(--fl-accent);
    color: var(--fl-accent-text);
  }
  .buttons button:disabled {
    opacity: 0.6;
  }
</style>
