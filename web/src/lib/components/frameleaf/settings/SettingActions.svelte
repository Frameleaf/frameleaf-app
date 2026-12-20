<script lang="ts">
  import Button from '$lib/components/frameleaf/Button.svelte';
  import type { ConfigResetKey } from '$lib/frameleaf/system-config-draft';
  import { getSystemConfigDraft } from '$lib/frameleaf/system-config-draft.svelte';
  import type { AdminConfigDto } from '@frameleaf/sdk';
  import { t } from 'svelte-i18n';

  interface Props {
    disabled?: boolean;
    /** Config section keys (or dotted paths) restored when resetting this settings page. */
    keys: ConfigResetKey<AdminConfigDto>[];
  }

  const { disabled = false, keys }: Props = $props();

  const draft = getSystemConfigDraft();

  const handleResetSection = () => {
    draft?.resetSection(keys);
  };
</script>

{#if draft}
  <div class="page-tools">
    <Button {disabled} onclick={handleResetSection}>{$t('frameleaf_settings_draft_reset_page')}</Button>
  </div>
{/if}

<style>
  .page-tools {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 1rem;
    padding: var(--fl-space-3) 0;
    border-top: 1px solid var(--fl-border);
  }
  .page-tools :global(button) {
    font-size: var(--fl-font-small);
  }
</style>
