<script lang="ts">
  import { boardsLibrary } from '$lib/frameleaf/boards-library.svelte';
  import { Icon } from '@frameleaf/ui';
  import { mdiProgressClock } from '@mdi/js';
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  /** Said while a large collection is still coming into the Library or leaving it. */
  onMount(() => void boardsLibrary.refresh());
</script>

<div role="status">
  {#if boardsLibrary.updating}
    <p class="fl2-bd-updating">
      <Icon icon={mdiProgressClock} size="18" aria-hidden />{$t('frameleaf_boards2_library_updating')}
    </p>
  {/if}
</div>
