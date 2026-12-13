<script lang="ts">
  /**
   * Said wherever the photos outside any folder are being left out (FL-1016; the approved prototype's
   * `LeftOut`), so nobody misses them without knowing, with the way to add them.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import { mdiImageMultipleOutline } from '@mdi/js';
  import type { ComponentProps } from 'svelte';
  import { t } from 'svelte-i18n';

  let {
    count,
    tone,
    label,
    disabled = false,
    onAdd,
  }: {
    count: number;
    tone?: ComponentProps<typeof Notice>['tone'];
    label: string;
    disabled?: boolean;
    onAdd: () => void;
  } = $props();
</script>

<Notice {tone} icon={mdiImageMultipleOutline} title={$t('frameleaf_drive_loose_title', { values: { count } })}>
  {#snippet action()}
    <Button {disabled} onclick={onAdd}>{label}</Button>
  {/snippet}
  {$t('frameleaf_drive_loose_left_out', { values: { count } })}
</Notice>
