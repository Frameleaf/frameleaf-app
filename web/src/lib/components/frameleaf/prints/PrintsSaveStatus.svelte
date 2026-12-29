<script lang="ts">
  import Button from '$lib/components/frameleaf/Button.svelte';
  import type { AutosaveStatus } from '$lib/frameleaf/prints/project-autosave';
  import { Icon } from '@frameleaf/ui';
  import { mdiCloudAlertOutline, mdiCloudCheckOutline, mdiCloudSyncOutline } from '@mdi/js';
  import { t } from '$lib/frameleaf/american';

  /** The quiet autosave line under a draft's options: "Saved to Your projects as you work." while all is well. */
  let { status, onRetry }: { status: AutosaveStatus; onRetry: () => void } = $props();
</script>

<p class="pb-muted" role="status">
  {#if status === 'pending' || status === 'saving'}
    <Icon icon={mdiCloudSyncOutline} size="14" aria-hidden={true} />
    {$t('frameleaf_prints_saving')}
  {:else if status === 'failed'}
    <Icon icon={mdiCloudAlertOutline} size="14" aria-hidden={true} />
    {$t('frameleaf_prints_save_failed')}
  {:else if status === 'conflict'}
    <Icon icon={mdiCloudAlertOutline} size="14" aria-hidden={true} />
    {$t('frameleaf_prints_save_paused')}
  {:else}
    <Icon icon={mdiCloudCheckOutline} size="14" aria-hidden={true} />
    {$t('frameleaf_prints_saved_as_you_work')}
  {/if}
</p>
{#if status === 'failed'}
  <Button variant="quiet" onclick={onRetry}>{$t('frameleaf_prints_try_again')}</Button>
{/if}
