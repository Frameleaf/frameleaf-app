<script lang="ts">
  /** Which parts of this photo's edits the ticked photos get (FL-2490; prototype `SyncDialog`). */
  import { t } from 'svelte-i18n';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import { SYNC_GROUPS, type SyncGroupId } from '$lib/frameleaf/editor-sync';

  let {
    name,
    count,
    onSync,
    onClosed,
  }: { name: string; count: number; onSync: (groups: SyncGroupId[]) => void; onClosed: () => void } = $props();

  let open = $state(true);
  let groups = $state<SyncGroupId[]>(['light', 'color', 'detail']);
</script>

<Dialog
  title={$t('frameleaf_develop_sync_from', { values: { name } })}
  closeLabel={$t('close')}
  bind:open
  {onClosed}
  onkeydown={(event) => event.stopPropagation()}
>
  <div class="fl2-sync">
    <p>{$t('frameleaf_develop_sync_body')}</p>
    {#each SYNC_GROUPS as { id, label } (id)}
      <label>
        <input type="checkbox" value={id} bind:group={groups} />
        {$t(label)}
      </label>
    {/each}
  </div>
  {#snippet actions()}
    <Button onclick={() => (open = false)}>{$t('cancel')}</Button>
    <Button
      variant="primary"
      disabled={groups.length === 0}
      onclick={() => {
        open = false;
        onSync(groups);
      }}>{$t('frameleaf_develop_sync_to', { values: { count } })}</Button
    >
  {/snippet}
</Dialog>
