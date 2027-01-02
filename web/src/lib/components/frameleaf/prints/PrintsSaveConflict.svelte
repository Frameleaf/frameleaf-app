<script lang="ts">
  import Button from '$lib/components/frameleaf/Button.svelte';
  import PrintsNotice from '$lib/components/frameleaf/prints/PrintsNotice.svelte';
  import { t } from '$lib/frameleaf/american';

  /**
   * A draft saved somewhere else since it was opened (409 `revision`): saving has stopped until the person
   * loads the newer version (dropping these edits) or keeps theirs (saved over the newer one).
   */
  let {
    kind,
    busy = false,
    onLoadNewer,
    onKeepMine,
  }: {
    kind: 'book' | 'calendar' | 'design';
    busy?: boolean;
    onLoadNewer: () => void;
    onKeepMine: () => void;
  } = $props();
</script>

<PrintsNotice tone="danger" title={$t(`frameleaf_prints_${kind}_conflict_title`)}>
  {$t('frameleaf_prints_conflict_text')}
  {#snippet action()}
    <div class="pb-row">
      <Button disabled={busy} onclick={onLoadNewer}>{$t('frameleaf_prints_conflict_load_newer')}</Button>
      <Button variant="primary" disabled={busy} onclick={onKeepMine}>{$t('frameleaf_prints_conflict_keep_mine')}</Button
      >
    </div>
  {/snippet}
</PrintsNotice>
