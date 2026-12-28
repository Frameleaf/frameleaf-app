<script lang="ts">
  import { LAYOUT_HINTS, LAYOUT_KEYS, LAYOUT_LABELS } from '$lib/components/frameleaf/LibraryLayoutSwitch.svelte';
  import type { LibraryLayout } from '$lib/frameleaf/library-session';
  import { Icon } from '@frameleaf/ui';
  import { mdiFormatListBulleted, mdiTimelineOutline, mdiViewDashboardOutline, mdiViewGridOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';

  type Choice = LibraryLayout | 'list';

  /** Timeline, Browse, Work and List as icons, the current one named, so they never read as Everyday and Advanced. */
  let { current, onChoose }: { current?: Choice; onChoose: (choice: Choice) => void } = $props();

  const ICONS: [Choice, string][] = [
    ['timeline', mdiTimelineOutline],
    ['browse', mdiViewDashboardOutline],
    ['work', mdiViewGridOutline],
    ['list', mdiFormatListBulleted],
  ];
</script>

<div class="fl2-layouts" role="group" aria-label={$t('frameleaf_library_layout')} data-testid="frameleaf-layout-switch">
  {#each ICONS as [id, icon] (id)}
    {@const name = $t(id === 'list' ? 'list' : LAYOUT_LABELS[id])}
    <button
      type="button"
      aria-pressed={current === id}
      aria-label={name}
      aria-keyshortcuts={id === 'list' ? undefined : `Shift+${LAYOUT_KEYS[id]}`}
      title={id === 'list' ? name : `${$t(LAYOUT_HINTS[id])} (⇧${LAYOUT_KEYS[id]})`}
      onclick={() => onChoose(id)}
    >
      <Icon {icon} size="18" aria-hidden />
      {#if current === id}<span>{name}</span>{/if}
    </button>
  {/each}
</div>
