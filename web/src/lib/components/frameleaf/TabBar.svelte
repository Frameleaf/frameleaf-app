<script lang="ts">
  import { appPath } from '$lib/utils/base-path';
  import { LibraryScope, LookFeature, type AlbumResponseDto } from '@frameleaf/sdk';
  import { libraryUploadScope } from '$lib/frameleaf/search-context';
  import { page } from '$app/state';
  import { currentTab, isTrashPage, showsTabBar, type TabBarId } from '$lib/frameleaf/navigation';
  import { look } from '$lib/frameleaf/look.svelte';
  import type { PageIconName } from '$lib/frameleaf/page-icons';
  import { SEARCH_SHORTCUT_EVENT } from '$lib/frameleaf/search-shortcuts';
  import '$lib/frameleaf/tokens.css';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { Route } from '$lib/route';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAccountGroupOutline,
    mdiFolderMultipleOutline,
    mdiHistory,
    mdiImageMultipleOutline,
    mdiMagnify,
  } from '@mdi/js';
  import { t, type Translations } from 'svelte-i18n';

  /**
   * The phone tab bar (FL-30), ported from `.fl-tabbar` in `design/frameleaf/template/src/App.jsx`
   * and apple-style.css "#7 phone tab bar": a frosted capsule at the foot of the screen with
   * Library, Memories, Albums, Shared (FL-2069) and Search (owner decision, FL-146). It only shows at phone width;
   * the ☰ drawer stays, because Favorites, Archive, People, Map, Folders, Trash, Shared links and
   * Library Care are reachable only from there. Studio and the settings screens have no tab bar.
   *
   * Search opens the one search entry in the top bar (the same event ⌘K sends), so there is still
   * exactly one search surface. Memories and Search follow the same switches as the rail (the
   * account's Memories preference, the server's search feature). The ☰ drawer ends above the tab bar
   * (the template's `.sidebar.mobile-open { bottom: 64px }`), so its footer — Library Care,
   * Settings, Support — stays reachable while the tab bar stays in place.
   */

  let { theme }: { theme: 'dark' | 'light' } = $props();

  type Tab = { id: TabBarId; labelKey: Translations; icon: string; page?: PageIconName; href?: string };

  const ALL_TABS: Tab[] = [
    { id: 'library', labelKey: 'library', icon: mdiImageMultipleOutline, page: 'library', href: Route.photos() },
    { id: 'memories', labelKey: 'memories', icon: mdiHistory, page: 'memories', href: Route.memories() },
    { id: 'albums', labelKey: 'albums', icon: mdiFolderMultipleOutline, page: 'allAlbums', href: Route.albums() },
    // FL-2069: shared spaces had no way in from the bar.
    { id: 'shared', labelKey: 'shared', icon: mdiAccountGroupOutline, page: 'allShared', href: Route.sharing() },
    { id: 'search', labelKey: 'search', icon: mdiMagnify },
  ];

  const memories = $derived(
    authManager.authenticated &&
      authManager.preferences.memories.enabled &&
      (look.isV2
        ? !look.layoutOf(look.view)?.lists.hidden.includes(LookFeature.Memories)
        : authManager.preferences.memories.sidebarWeb),
  );
  const inBoards = $derived(
    libraryUploadScope(new URL(page.url.href), (page.data as { album?: AlbumResponseDto } | undefined)?.album) ===
      LibraryScope.Design,
  );
  const TABS = $derived(
    ALL_TABS.filter(
      (tab) =>
        (tab.id !== 'memories' || memories) && (tab.id !== 'search' || featureFlagsManager.value.search || inBoards),
    ),
  );
  const visible = $derived(showsTabBar(appPath(page.url.pathname)) || (look.isV2 && isTrashPage(page.url)));
  /** Boards has no tab, so an open collection does not light one in 2.0. */
  const current = $derived(look.isV2 && inBoards ? null : currentTab(appPath(page.url.pathname)));

  const openSearch = () => dispatchEvent(new CustomEvent(SEARCH_SHORTCUT_EVENT));
</script>

{#if visible}
  <nav
    class="frameleaf fl-tabbar fl-material"
    data-theme={theme}
    aria-label={$t('frameleaf_tabbar_label')}
    data-testid="frameleaf-tabbar"
  >
    {#each TABS as tab (tab.id)}
      {#if tab.href}
        <a href={tab.href} aria-current={current === tab.id ? 'page' : undefined} data-sveltekit-preload-data="hover">
          {#if look.shell && tab.page}
            <look.shell.PageIcon name={tab.page} />
          {:else}
            <Icon icon={tab.icon} size="24" aria-hidden={true} />
          {/if}
          {$t(tab.labelKey)}
        </a>
      {:else}
        <button type="button" aria-current={current === tab.id ? 'page' : undefined} onclick={openSearch}>
          <Icon icon={tab.icon} size="24" aria-hidden={true} />
          {$t(tab.labelKey)}
        </button>
      {/if}
    {/each}
  </nav>
{/if}

<style>
  /* apple-style.css "#7 phone tab bar": hidden above phone width. */
  .fl-tabbar {
    display: none;
  }
  @media (max-width: 700px) {
    .fl-tabbar {
      position: fixed;
      left: max(12px, var(--fl-safe-left));
      right: max(12px, var(--fl-safe-right));
      bottom: max(10px, var(--fl-safe-bottom));
      /* apple-style.css "#7 phone tab bar": over the page, under dialogs and the drawer. */
      z-index: 8;
      display: grid;
      grid-auto-columns: 1fr;
      grid-auto-flow: column;
      padding: var(--fl-space-2);
      border: 1px solid var(--fl-material-edge);
      /* Concentric: the tabs' corner plus the bar's 8px padding. */
      border-radius: calc(var(--fl-radius-capsule) + var(--fl-space-2));
      /*
       * A denser material than the toolbars' (FL-1870): the bar floats over running text on every
       * page, and at the plain material's 72% the words behind it could still be read through it.
       * Mixed from the token, so it is still solid under Increase Contrast and Reduce Transparency.
       */
      background: color-mix(in srgb, var(--fl-material) 10%, var(--fl-panel));
      box-shadow: 0 10px 40px rgb(0 0 0 / 44%);
    }
    .fl-tabbar a,
    .fl-tabbar button {
      display: grid;
      justify-items: center;
      gap: var(--fl-space-half);
      min-height: 52px;
      padding: var(--fl-space-2) 0 var(--fl-space-1);
      border: 0;
      border-radius: var(--fl-radius-capsule);
      background: transparent;
      /* Text on material uses the on-material colours only (tokens.css). */
      color: var(--fl-on-material-muted);
      font: inherit;
      font-size: 10px;
      font-weight: 600;
      text-decoration: none;
    }
    .fl-tabbar [aria-current='page'] {
      color: var(--fl-on-material-accent);
      background: color-mix(in srgb, var(--fl-text) 8%, transparent);
    }
    /* Room for the tab bar under the scrolling content (apple-style.css: `padding-bottom: 96px`). */
    :global(:root:has(.fl-tabbar)) {
      --fl-tabbar-space: calc(96px + env(safe-area-inset-bottom, 0px));
      /* What the bar covers from the bottom edge: its inset, 70px of bar and an 8px gap. */
      --fl-tabbar-height: calc(max(10px, env(safe-area-inset-bottom, 0px)) + 78px);
    }
  }
</style>
