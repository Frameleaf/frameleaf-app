<script lang="ts">
  import Toggle from '$lib/components/frameleaf/Toggle.svelte';
  import { boardsLibrary, type BoardsTarget } from '$lib/frameleaf/boards-library.svelte';
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  /** "Show in Library" on a creator's own page and above every creator, where touch has no right-click. */
  let { target, name }: { target: BoardsTarget; name: string } = $props();
  const id = $props.id();
  const shown = $derived(boardsLibrary.shown(target));
  const label = $derived(
    'allCreators' in target ? $t('frameleaf_boards2_show_every_creator') : $t('frameleaf_boards2_show_in_library'),
  );
  onMount(() => void boardsLibrary.refresh());
</script>

<div class="fl2-bd-switch">
  <span>
    <strong>{label}</strong>
    <small id="{id}-help">
      {$t('frameleaf_boards2_show_in_library_help')}
      {#if boardsLibrary.partners}{$t('frameleaf_boards2_library_partners')}{/if}
    </small>
  </span>
  {#if boardsLibrary.unread}
    <button type="button" class="fl2-bd-text" onclick={() => void boardsLibrary.refresh()}>
      {$t('frameleaf_boards2_library_unread')}
    </button>
  {:else}
    <Toggle
      {label}
      describedBy="{id}-help"
      disabled={!boardsLibrary.ready}
      onLabel={$t('frameleaf_boards_on')}
      offLabel={$t('frameleaf_boards_off')}
      bind:checked={() => shown, (value) => void boardsLibrary.show(target, value, name)}
    />
  {/if}
</div>
