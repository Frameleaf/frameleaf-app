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

<!-- One item in both states, so the keyboard keeps its place when a second try works. -->
<MenuItem
  checked={boardsLibrary.unread ? undefined : shown}
  keepOpen={boardsLibrary.unread}
  disabled={!boardsLibrary.ready && !boardsLibrary.unread}
  onSelect={() => void (boardsLibrary.unread ? boardsLibrary.refresh() : boardsLibrary.show(target, !shown, name))}
>
  <Icon icon={mdiImageMultipleOutline} size="18" aria-hidden />
  <span class="fl2-bd-unread">
    {$t('frameleaf_boards2_show_in_library')}
    {#if boardsLibrary.unread}<small>{$t('frameleaf_boards2_library_unread')}</small>{/if}
  </span>
</MenuItem>
