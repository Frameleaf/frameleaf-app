<script lang="ts">
  import { personResets } from '$lib/frameleaf/person-resets.svelte';
  import { Icon } from '@frameleaf/ui';
  import { mdiAlertOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';

  /** FL-2385: shown on every way of merging once a person would hold more than the limit. */
  interface Props {
    /** The person who stays. */
    target: { id: string };
    name: string;
    sure: boolean;
  }

  let { target, name, sure = $bindable() }: Props = $props();

  const already = $derived(personResets.merged(target.id));
</script>

<div class="confirm" role="group" aria-label={$t('frameleaf_people_merge_check_label')}>
  <Icon icon={mdiAlertOutline} size="20" aria-hidden="true" />
  <div>
    <p>
      {#if already > 0}
        {$t('frameleaf_people_merge_check_already', { values: { count: already, name } })}
      {/if}
      {$t('frameleaf_people_merge_check_limit', { values: { limit: personResets.mergeLimit } })}
    </p>
    <label>
      <input type="checkbox" bind:checked={sure} />
      <span>{$t('frameleaf_people_merge_check_sure', { values: { name } })}</span>
    </label>
  </div>
</div>

<style>
  .confirm {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    gap: var(--fl-space-3);
    margin-bottom: var(--fl-space-4);
    padding: var(--fl-space-4);
    background: color-mix(in srgb, var(--fl-warning) 14%, transparent);
    border-radius: var(--fl-radius-card);
  }
  .confirm > :global(svg) {
    color: var(--fl-warning);
  }
  p {
    margin: 0 0 var(--fl-space-3);
    line-height: 1.5;
  }
  label {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    cursor: pointer;
  }
  input {
    flex: none;
    width: 18px;
    height: 18px;
    margin: 0;
    accent-color: var(--fl-accent);
  }
</style>
