<script lang="ts">
  import { clickOutside } from '$lib/actions/click-outside';
  import { focusTrap } from '$lib/actions/focus-trap';
  import { menuButtonId } from '$lib/components/shared-components/navigation-bar/NavigationBar.svelte';
  import { look } from '$lib/frameleaf/look.svelte';
  import { mediaQueryManager } from '$lib/stores/media-query-manager.svelte';
  import { sidebarCollapsed } from '$lib/stores/preferences.store';
  import { sidebarStore } from '$lib/stores/sidebar.svelte';
  import { Icon, Theme as AppTheme, themeManager } from '@frameleaf/ui';
  import { mdiMenu } from '@mdi/js';
  import { onMount, type Snippet } from 'svelte';
  import { t } from 'svelte-i18n';

  interface Props {
    ariaLabel?: string;
    /** Optional desktop rail header slot replacing the default collapse toggle button. */
    header?: Snippet<[{ collapsed: boolean; toggle: () => void }]>;
    /** Content pinned beneath the scrollable navigation list. */
    footer?: Snippet;
    children?: Snippet;
  }

  const { ariaLabel, header, footer, children }: Props = $props();

  const colorScheme = $derived(themeManager.value === AppTheme.Dark ? 'dark' : 'light');
  const isHidden = $derived(!sidebarStore.isOpen && !mediaQueryManager.isFullSidebar);
  const isDrawerOpen = $derived(sidebarStore.isOpen && !mediaQueryManager.isFullSidebar);
  const isCollapsed = $derived($sidebarCollapsed && look.canCollapseRail && mediaQueryManager.isFullSidebar);

  const toggleCollapsed = () => {
    $sidebarCollapsed = !$sidebarCollapsed;
  };

  const dismissDrawer = () => {
    if (!isDrawerOpen) {
      return;
    }
    sidebarStore.reset();
    if (isHidden) {
      document.querySelector<HTMLButtonElement>(`#${menuButtonId}`)?.focus();
    }
  };

  onMount(() => {
    dismissDrawer();
  });
</script>

{#if isDrawerOpen}
  <div class="fl-sidebar-scrim" aria-hidden="true"></div>
{/if}

<nav
  id="sidebar"
  aria-label={ariaLabel}
  tabindex="-1"
  data-theme={colorScheme}
  data-testid="sidebar-parent"
  inert={isHidden}
  class={[
    'frameleaf fl-sidebar relative z-1 flex w-0 flex-col sidebar:w-(--sidebar-width)',
    isDrawerOpen && 'border-e shadow-2xl',
    sidebarStore.isOpen && 'w-[min(100vw,16rem)]',
    isCollapsed && 'is-collapsed',
    sidebarStore.isResizing && 'is-resizing',
  ]}
  use:clickOutside={{ onOutclick: dismissDrawer, onEscape: dismissDrawer }}
  use:focusTrap={{ active: isDrawerOpen }}
>
  {#if header}
    {@render header({ collapsed: isCollapsed, toggle: toggleCollapsed })}
  {:else}
    <button
      type="button"
      onclick={toggleCollapsed}
      aria-label={isCollapsed ? $t('expand') : $t('collapse')}
      aria-pressed={isCollapsed}
      class="mb-1 hidden w-full shrink-0 place-items-center gap-4 rounded-e-full py-3 ps-5 hover:bg-subtle hover:text-primary sidebar:flex"
    >
      <Icon icon={mdiMenu} size="1.375em" class="shrink-0" aria-hidden={true} />
    </button>
  {/if}

  <div class="nav-items fl-sidebar-list fl-scrollbar">
    {@render children?.()}
  </div>

  {@render footer?.()}
</nav>

<style>
  .fl-sidebar {
    overflow: hidden;
    background: var(--fl-panel);
    border-inline-end: 1px solid var(--fl-border);
    padding-block: var(--fl-space-5) var(--fl-space-4);
    transition: width var(--fl-duration) var(--fl-snappy);
  }
  .fl-sidebar.is-resizing {
    transition: none;
  }
  @media (prefers-reduced-motion: reduce) {
    .fl-sidebar {
      transition: none;
    }
  }
  .fl-sidebar-list {
    flex: 1 1 auto;
    min-height: 0;
    overflow: hidden auto;
  }
  @media (max-height: 500px), (max-width: 849px) {
    .fl-sidebar {
      overflow: hidden auto;
      overscroll-behavior: contain;
    }
    .fl-sidebar-list {
      flex: none;
      overflow: visible;
    }
  }
  .fl-sidebar-scrim {
    position: absolute;
    inset: 0;
    z-index: 1;
    background: var(--fl-scrim, rgb(0 0 0 / 40%));
  }
  .fl-sidebar[inert] {
    border-inline-end-width: 0;
  }
  :global(#sidebar.is-collapsed .nav-items span.truncate),
  :global(#sidebar.is-collapsed .nav-items button:not(.fl-rail button)) {
    display: none;
  }
</style>
