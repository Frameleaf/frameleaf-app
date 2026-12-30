<script lang="ts">
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import { look } from '$lib/frameleaf/look.svelte';
  import { LookDesign } from '@frameleaf/sdk';
  import { onDestroy } from 'svelte';
  import { t } from 'svelte-i18n';

  /**
   * FL-2499 (prototype `Look2.jsx`, `NewLookNote`): told once to each account from before 2.0 became the default.
   * Only the two buttons are an answer; saving a look is what marks the note as seen.
   */
  let open = $state(true);
  let design: LookDesign | undefined;

  const choose = (choice: LookDesign) => {
    design = choice;
    open = false;
  };
  const save = () => {
    if (design) {
      void look.set({ design });
      design = undefined;
    }
  };
  // Saved once the note has left the screen, also when a viewer opened over it takes it away early.
  onDestroy(save);
</script>

<Dialog
  bind:open
  title={$t('frameleaf_look_note_title')}
  closeLabel={$t('close')}
  onClosed={() => (design ? save() : look.dismissNote())}
>
  <div class="note">
    <p>{$t(look.isAdvanced ? 'frameleaf_look_note_advanced' : 'frameleaf_look_note_everyday')}</p>
    <p>{$t('frameleaf_look_note_same')}</p>
  </div>
  {#snippet actions()}
    <Button onclick={() => choose(LookDesign.Classic)}>{$t('frameleaf_look_use_classic')}</Button>
    <Button variant="primary" initialFocus onclick={() => choose(LookDesign.V2)}>
      {$t('frameleaf_look_note_keep')}
    </Button>
  {/snippet}
</Dialog>

<style>
  .note {
    display: grid;
    gap: var(--fl-space-3);
  }
  .note p {
    margin: 0;
    line-height: 1.5;
  }
</style>
