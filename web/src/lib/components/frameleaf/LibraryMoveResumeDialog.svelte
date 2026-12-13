<script lang="ts">
  /**
   * FL-2031 (prototype `LibraryMoveBar.jsx` `ResumeDialog`): "Resume now" asks first, because letting go
   * while Frameleaf Manager is still copying could leave new photos behind.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import { libraryMove } from '$lib/frameleaf/library-move.svelte';
  import { handleError } from '$lib/utils/handle-error';
  import { t } from 'svelte-i18n';

  let { open = $bindable(false) }: { open?: boolean } = $props();
  let busy = $state(false);

  const resume = async () => {
    busy = true;
    try {
      await libraryMove.resume();
      open = false;
    } catch (error) {
      handleError(error, $t('frameleaf_libmove_resume_failed'));
    } finally {
      busy = false;
    }
  };
</script>

<Dialog bind:open title={$t('frameleaf_libmove_dialog_title')} closeLabel={$t('close')}>
  <div class="move-dialog">
    <p>{$t('frameleaf_libmove_dialog_risk')}</p>
    <p>{$t('frameleaf_libmove_dialog_stays')}</p>
  </div>
  {#snippet actions()}
    <Button initialFocus disabled={busy} onclick={() => (open = false)}>{$t('frameleaf_libmove_keep')}</Button>
    <Button variant="primary" disabled={busy} onclick={() => void resume()}>{$t('frameleaf_libmove_resume')}</Button>
  {/snippet}
</Dialog>

<style>
  .move-dialog {
    display: grid;
    gap: var(--fl-space-3);
  }
  .move-dialog p {
    margin: 0;
    line-height: 1.5;
  }
</style>
