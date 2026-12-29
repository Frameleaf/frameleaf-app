<script lang="ts">
  import MenuItem from '$lib/components/frameleaf/MenuItem.svelte';
  import { boardsLibrary, type BoardsTarget } from '$lib/frameleaf/boards-library.svelte';
  import { Icon } from '@frameleaf/ui';
  import { mdiImageMultipleOutline } from '@mdi/js';
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  /** "Show in Library" in the menu of a collection, a creator or every creator: ticked when it is on. */
  let { target, name }: { target: BoardsTarget; name: string } = $props();
  const shown = $derived(boardsLibrary.shown(target));
  onMount(() => void boardsLibrary.refresh());
</script>

{#if boardsLibrary.unread}
  <MenuItem keepOpen onSelect={() => void boardsLibrary.refresh()}>
    <Icon icon={mdiImageMultipleOutline} size="18" aria-hidden />
    <span class="fl2-bd-unread">
      {$t('frameleaf_boards2_show_in_library')}<small>{$t('frameleaf_boards2_library_unread')}</small>
    </span>
  </MenuItem>
{:else}
  <MenuItem
    checked={shown}
    disabled={!boardsLibrary.ready}
    onSelect={() => void boardsLibrary.show(target, !shown, name)}
  >
    <Icon icon={mdiImageMultipleOutline} size="18" aria-hidden />{$t('frameleaf_boards2_show_in_library')}
  </MenuItem>
{/if}
