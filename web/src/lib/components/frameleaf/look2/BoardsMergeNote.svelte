<script lang="ts">
  import { boardsLibrary } from '$lib/frameleaf/boards-library.svelte';
  import { railSession } from '$lib/frameleaf/rail-session.svelte';
  import { LibraryViewScope } from '@frameleaf/sdk';
  import { onMount } from 'svelte';
  import { t } from '$lib/frameleaf/boards-words';

  /**
   * Said before a merge whose items would leave the Library: the collection they are in now is shown there, and the
   * one that stays is not (docs, "Show one collection or creator in the Library").
   */
  let { stays, goes }: { stays: { id: string; albumName: string }; goes: { id: string; albumName: string } } = $props();
  const leaves = $derived(
    boardsLibrary.shown({ collectionId: goes.id }) && !boardsLibrary.shown({ collectionId: stays.id }),
  );
  onMount(() => {
    void boardsLibrary.refresh();
    // A collection may be shown only because of the one it is in, which Albums has not read.
    railSession.loadAlbums(LibraryViewScope.Design).catch(() => {});
  });
</script>

{#if leaves}
  <p class="fl2-bd-merge" role="note">
    {$t('frameleaf_boards2_merge_leaves', {
      values: { stays: stays.albumName || $t('unnamed_album'), goes: goes.albumName || $t('unnamed_album') },
    })}
  </p>
{/if}
