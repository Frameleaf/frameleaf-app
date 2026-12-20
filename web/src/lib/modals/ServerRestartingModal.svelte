<script lang="ts">
  import { t } from 'svelte-i18n';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import Spinner from '$lib/components/frameleaf/Spinner.svelte';

  interface Props {
    onClose: () => void;
  }

  let { onClose }: Props = $props();

  let open = $state(true);
</script>

<!-- Displays restart status while the server comes back online and triggers a reload. -->
<Dialog bind:open title={$t('server_restarting_title')} closeLabel={$t('close')} onClosed={onClose}>
  <p class="restart-status">
    <Spinner size="lg" decorative />
    {$t('server_restarting_description')}
  </p>
</Dialog>

<style>
  .restart-status {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    margin: 0;
    font-weight: 500;
  }
</style>
