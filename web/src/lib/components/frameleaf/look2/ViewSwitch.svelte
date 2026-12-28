<script lang="ts">
  import { look } from '$lib/frameleaf/look.svelte';
  import { LookView } from '@frameleaf/sdk';
  import { t } from 'svelte-i18n';
</script>

<!-- Everyday or Advanced: at the top of the 2.0 sidebar, and in the preview on Tools and Sidebar. -->
<div class="fl2-switch" role="group" aria-label={$t('frameleaf_look_view')}>
  {#each [LookView.Everyday, LookView.Advanced] as view (view)}
    <button
      type="button"
      aria-pressed={look.view === view}
      onclick={() => look.view !== view && void look.set({ view })}
    >
      {$t(view === LookView.Advanced ? 'frameleaf_look_advanced' : 'frameleaf_look_everyday')}
    </button>
  {/each}
</div>
