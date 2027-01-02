<script lang="ts">
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import { showLibraryLayout } from '$lib/components/frameleaf/LibraryLayoutSwitch.svelte';
  import { librarySession } from '$lib/frameleaf/library-session.svelte';
  import { ADVANCED_OPENED_KEY, look } from '$lib/frameleaf/look.svelte';
  import { LookDesign, LookView } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiHistory, mdiImageOutline, mdiTuneVariant } from '@mdi/js';
  import { onDestroy } from 'svelte';
  import { t, type Translations } from 'svelte-i18n';

  /**
   * FL-2499, FL-2558 (prototype `Look2.jsx`, `NewLookNote`): each account from before 2.0 became the default is asked
   * once which view it wants, or the look it had. Only Continue is an answer; saving a look is what marks the note as
   * seen.
   */
  type Choice = LookView | 'classic';
  const CHOICES: { id: Choice; icon: string; name: Translations; about: Translations }[] = [
    {
      id: LookView.Everyday,
      icon: mdiImageOutline,
      name: 'frameleaf_look_everyday',
      about: 'frameleaf_look_note_choice_everyday',
    },
    {
      id: LookView.Advanced,
      icon: mdiTuneVariant,
      name: 'frameleaf_look_advanced',
      about: 'frameleaf_look_note_choice_advanced',
    },
    { id: 'classic', icon: mdiHistory, name: 'frameleaf_look_classic', about: 'frameleaf_look_note_choice_classic' },
  ];

  let open = $state(true);
  let choice = $state<Choice>(look.view);
  let answer: Choice | undefined;

  const save = () => {
    if (!answer) {
      return;
    }
    if (answer === 'classic') {
      void look.set({ design: LookDesign.Classic });
    } else {
      if (answer === LookView.Advanced) {
        // Someone coming from the classic look finds its timeline and scrubber at once, not Work.
        try {
          localStorage.setItem(ADVANCED_OPENED_KEY, 'true');
        } catch {
          // Storage blocked: the Library does not send them to Work then either.
        }
        showLibraryLayout(librarySession, 'timeline');
      }
      void look.set({ design: LookDesign.V2, view: answer });
    }
    answer = undefined;
  };
  // Saved once the note has left the screen, also when a viewer opened over it takes it away early.
  onDestroy(save);
</script>

<Dialog
  bind:open
  title={$t('frameleaf_look_note_title')}
  closeLabel={$t('close')}
  onClosed={() => (answer ? save() : look.dismissNote())}
>
  <div class="note">
    <p id="fl2-note-ask">{$t('frameleaf_look_note_ask')}</p>
    <div class="choices" role="radiogroup" aria-labelledby="fl2-note-ask">
      {#each CHOICES as { id, icon, name, about } (id)}
        <label>
          <input type="radio" name="fl2-note-view" value={id} bind:group={choice} />
          <Icon {icon} size="24" aria-hidden />
          <span>
            <strong>{$t(name)}</strong>
            <small>{$t(about)}</small>
          </span>
        </label>
      {/each}
    </div>
    <p>{$t('frameleaf_look_note_same')}</p>
  </div>
  {#snippet actions()}
    <Button
      variant="primary"
      initialFocus
      onclick={() => {
        answer = choice;
        open = false;
      }}
    >
      {$t('continue')}
    </Button>
  {/snippet}
</Dialog>

<style>
  .note {
    display: grid;
    gap: var(--fl-space-4);
  }
  .note p {
    margin: 0;
    line-height: 1.5;
  }
  .choices {
    display: grid;
    gap: var(--fl-space-2);
  }
  label {
    position: relative;
    display: flex;
    align-items: center;
    gap: var(--fl-space-3h);
    padding: var(--fl-space-3h) var(--fl-space-4);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    cursor: pointer;
  }
  label:hover {
    background: color-mix(in srgb, var(--fl-text) 5%, transparent);
  }
  label:has(:checked) {
    border-color: var(--fl-accent);
    background: color-mix(in srgb, var(--fl-accent) 12%, transparent);
  }
  label:has(:focus-visible) {
    outline: 2px solid var(--fl-accent);
  }
  /* The whole card is the choice; the button itself is only for the keyboard and screen readers. */
  input {
    position: absolute;
    opacity: 0;
    pointer-events: none;
  }
  label :global(svg) {
    flex: none;
  }
  span {
    display: grid;
    gap: var(--fl-space-half);
  }
  strong {
    color: var(--fl-text);
    font-size: 16px;
  }
  small {
    color: var(--fl-muted);
    font-size: 14px;
    line-height: 1.4;
  }
</style>
