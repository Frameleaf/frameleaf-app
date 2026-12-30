<script lang="ts">
  import { Icon } from '@frameleaf/ui';
  import { mdiClose } from '@mdi/js';
  import { t } from 'svelte-i18n';

  /** The words from the top bar's search box that narrow this page, and the way back to all of it (FL-2499). */
  let { text = $bindable() }: { text: string } = $props();
</script>

{#if text.trim()}
  <button
    type="button"
    class="fl2-page-filter"
    title={$t('frameleaf_search_clear')}
    aria-label="{$t('frameleaf_search_clear')}: {text.trim()}"
    onclick={() => (text = '')}
  >
    <span>{text.trim()}</span>
    <Icon icon={mdiClose} size="16" aria-hidden={true} />
  </button>
{/if}
