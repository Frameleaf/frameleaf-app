<script lang="ts">
  /**
   * Notes on the person page (FL-941), the Notes card of `PersonAbout` in the approved prototype's
   * QuickWinsJanMar.jsx: a short private note, plain text, with web links shown as links. The server
   * only ever sends `notes` to the person's owner, so a person read without the field (a partner's)
   * shows no card at all. Saving an empty note clears it.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import EmptyRow from '$lib/components/frameleaf/EmptyRow.svelte';
  import StatusLine from '$lib/components/frameleaf/StatusLine.svelte';
  import { PERSON_NOTES_MAX, noteParts } from '$lib/frameleaf/person-notes';
  import { eventManager } from '$lib/managers/event-manager.svelte';
  import { locale } from '$lib/stores/preferences.store';
  import { updatePerson, type PersonResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiNoteTextOutline, mdiPencilOutline } from '@mdi/js';
  import { onDestroy } from 'svelte';
  import { t } from '$lib/frameleaf/american';

  interface Props {
    person: PersonResponseDto;
    onPersonChange?: (person: PersonResponseDto) => void;
  }
  let { person, onPersonChange }: Props = $props();

  let editing = $state(false);
  let draft = $state('');
  let busy = $state(false);
  // FL-1810: a saved field shows the status line beside it, not a toast.
  let saved = $state<{ state: 'saved' | 'failed'; message: string }>();
  const note = $derived(person.notes ?? '');
  const label = $derived(
    person.name
      ? $t('frameleaf_person_notes_label', { values: { person: person.name } })
      : $t('frameleaf_person_notes_title'),
  );
  // Another person starts from what is saved; the same person saved again elsewhere (a category tick)
  // keeps an open note as it is.
  const personId = $derived(person.id);
  $effect(() => {
    void personId;
    editing = false;
    saved = undefined;
  });

  const edit = () => {
    draft = note;
    editing = true;
    saved = undefined;
  };
  // A save that finishes after the page moved on to another person, or after this card is gone, must
  // not hand its person to the page.
  let alive = true;
  onDestroy(() => (alive = false));
  const save = async () => {
    const id = person.id;
    busy = true;
    saved = undefined;
    try {
      const notes = draft.trim() ? draft : null;
      const response = await updatePerson({ id, personUpdateDto: { notes } });
      if (!alive || person.id !== id) {
        eventManager.emit('PersonUpdate', response);
        return;
      }
      // a category ticked while the note was saving is newer than the categories this answer carries
      const updated = { ...response, categoryIds: person.categoryIds ?? response.categoryIds };
      eventManager.emit('PersonUpdate', updated);
      onPersonChange?.(updated);
      editing = false;
      saved = {
        state: 'saved',
        message: $t(notes ? 'frameleaf_person_notes_saved' : 'frameleaf_person_notes_removed'),
      };
    } catch {
      // the text stays in the box, so nothing typed is lost
      if (alive && person.id === id) {
        saved = { state: 'failed', message: $t('frameleaf_person_notes_error') };
      }
    } finally {
      busy = false;
    }
  };
  const focus = (node: HTMLTextAreaElement) => node.focus();
</script>

{#if person.notes !== undefined}
  <section class="notes" aria-label={label}>
    <div class="card">
      <div class="heading">
        <h2>{$t('frameleaf_person_notes_title')} <small>{$t('frameleaf_person_notes_private')}</small></h2>
        {#if !editing}
          <Button onclick={edit}>
            <Icon icon={mdiPencilOutline} size="18" aria-hidden="true" />
            {$t(note ? 'edit' : 'frameleaf_person_notes_add')}
          </Button>
        {/if}
      </div>
      {#if editing}
        <div class="edit">
          <textarea
            aria-label={label}
            bind:value={draft}
            maxlength={PERSON_NOTES_MAX}
            rows="5"
            placeholder={$t('frameleaf_person_notes_placeholder')}
            disabled={busy}
            use:focus></textarea>
          <div class="actions">
            <small>
              {$t('frameleaf_person_notes_count', {
                values: { count: draft.length.toLocaleString($locale), max: PERSON_NOTES_MAX.toLocaleString($locale) },
              })}
            </small>
            <Button disabled={busy} onclick={() => (editing = false)}>{$t('cancel')}</Button>
            <Button variant="primary" disabled={busy} onclick={save}>{$t('save')}</Button>
          </div>
        </div>
      {:else if note}
        <p class="note">
          {#each noteParts(note) as part, index (index)}{#if part.href}<a
                href={part.href}
                target="_blank"
                rel="noopener noreferrer">{part.text}</a
              >{:else}{part.text}{/if}{/each}
        </p>
      {:else}
        <EmptyRow icon={mdiNoteTextOutline} title={$t('frameleaf_person_notes_empty')} />
      {/if}
      {#if busy || saved}
        <StatusLine state={busy ? 'saving' : saved?.state} message={busy ? undefined : saved?.message} />
      {/if}
    </div>
  </section>
{/if}

<style>
  /* The prototype's quick-wins.css `.qw-about-card` and `.qw-note*`; `PersonAbout` places it. */
  .notes {
    display: grid;
    min-width: 0;
  }
  .card {
    display: grid;
    align-content: start;
    gap: var(--fl-space-3);
    padding: var(--fl-space-5) var(--fl-space-6);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    background: var(--fl-panel);
  }
  .heading {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-3);
    min-height: 40px;
  }
  h2 {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--fl-space-1) var(--fl-space-3);
    margin: 0;
    font-size: var(--fl-font-size);
    font-weight: 600;
  }
  h2 small,
  .actions small {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    font-weight: 400;
    line-height: 1.5;
  }
  .note {
    margin: 0;
    line-height: 1.6;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .note a {
    color: var(--fl-accent);
    text-decoration: underline;
    text-underline-offset: 2px;
  }
  .edit {
    display: grid;
    gap: var(--fl-space-3);
  }
  textarea {
    display: block;
    width: 100%;
    min-height: 132px;
    padding: var(--fl-space-3);
    color: var(--fl-text);
    background: var(--fl-canvas);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    font: inherit;
    line-height: 1.5;
    resize: vertical;
  }
  textarea:focus-visible {
    border-color: var(--fl-accent);
    outline: 2px solid color-mix(in srgb, var(--fl-accent) 35%, transparent);
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-end;
    gap: var(--fl-space-2) var(--fl-space-3);
  }
  .actions small {
    margin-inline-end: auto;
  }
</style>
