<script lang="ts">
  import ViewSwitch from '$lib/components/frameleaf/look2/ViewSwitch.svelte';
  import { look } from '$lib/frameleaf/look.svelte';
  import {
    settingsGroups,
    settingsPage,
    type SettingsPage,
    type SettingsPageId,
  } from '$lib/frameleaf/look2-settings-pages';
  import { menuName } from '$lib/frameleaf/menu-name';
  import { commandCenterUrl, type SettingsAreaId } from '$lib/frameleaf/settings-areas';
  import { Route } from '$lib/route';
  import { sidebarCollapsed } from '$lib/stores/preferences.store';
  import { Icon } from '@frameleaf/ui';
  import { mdiArrowLeft, mdiChevronDoubleLeft, mdiChevronDoubleRight, mdiChevronDown } from '@mdi/js';
  import type { Snippet } from 'svelte';
  import type { Attachment } from 'svelte/attachments';
  import { t } from 'svelte-i18n';
  import { SvelteSet } from 'svelte/reactivity';

  let {
    here,
    areas,
    isAdmin,
    pending,
    onOpen,
    currentInView,
    children,
  }: {
    here: SettingsPageId;
    /** The areas this account may open. */
    areas: ReadonlySet<SettingsAreaId>;
    isAdmin: boolean;
    /** Pages holding unsaved changes. */
    pending: ReadonlySet<SettingsPageId>;
    onOpen: (page: SettingsPage) => void;
    currentInView: Attachment<HTMLElement>;
    /** Whose photos the page shows, at the foot. */
    children?: Snippet;
  } = $props();

  // Everyday is short enough to keep its names; only Advanced narrows to icons.
  const small = $derived($sidebarCollapsed && look.canCollapseRail);
  const groups = $derived(settingsGroups(look.view, areas, isAdmin));
  const folded = new SvelteSet<string>();
  /** A page this view does not list, opened by a link or from search: a row says where you are. */
  const unlisted = $derived(
    here !== 'home' && groups.every(({ pages }) => pages.every(({ id }) => id !== here))
      ? settingsPage(here)
      : undefined,
  );
  const homeName = $derived(
    isAdmin && look.isAdvanced ? $menuName('frameleaf_settings_area_overview') : $t('settings'),
  );
  const hrefOf = ({ id, area, section }: SettingsPage) =>
    id === 'automations'
      ? Route.automations()
      : id === 'home' && !isAdmin
        ? commandCenterUrl()
        : commandCenterUrl(area, section);
  const open = (event: MouseEvent, page: SettingsPage) => {
    // Automations is a page outside Settings, and a click with a modifier opens a tab.
    if (page.id === 'automations' || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }
    event.preventDefault();
    onOpen(page);
  };
</script>

{#snippet row(page: SettingsPage, name: string)}
  <a
    class="fl2-set-link"
    href={hrefOf(page)}
    title={name}
    aria-label={name}
    aria-current={here === page.id ? 'page' : undefined}
    onclick={(event) => open(event, page)}
  >
    <Icon icon={page.icon} size="18" aria-hidden />
    {#if !small}<span>{name}</span>{/if}
    {#if pending.has(page.id)}<i class="fl2-set-pending" title={$t('unsaved_change')}></i>{/if}
  </a>
{/snippet}

<div class="fl2-set-top" class:is-small={small}>
  {#if !small}<ViewSwitch />{/if}
  {#if look.canCollapseRail}
    <button
      type="button"
      class="fl2-set-collapse"
      aria-label={small ? $t('frameleaf_cc_expand') : $t('frameleaf_cc_collapse')}
      title={small ? $t('frameleaf_cc_expand') : $t('frameleaf_cc_collapse')}
      onclick={() => ($sidebarCollapsed = !small)}
    >
      <Icon icon={small ? mdiChevronDoubleRight : mdiChevronDoubleLeft} size="18" aria-hidden />
    </button>
  {/if}
</div>
<nav
  id="settings-navigation"
  class="fl2-set-nav"
  class:is-small={small}
  aria-label={$t('frameleaf_settings_nav_label')}
  {@attach currentInView}
>
  <a class="fl2-set-link" href={Route.photos()} title={$t('frameleaf_cc_back')} aria-label={$t('frameleaf_cc_back')}>
    <Icon icon={mdiArrowLeft} size="18" aria-hidden />
    {#if !small}<span>{$t('frameleaf_cc_back')}</span>{/if}
  </a>
  {@render row(settingsPage('home'), homeName)}
  {#if unlisted}{@render row(unlisted, $menuName(unlisted.name))}{/if}
  {#each groups as group (group.id)}
    {@const canFold = look.isAdvanced && !small}
    {@const shut = canFold && folded.has(group.id) && group.pages.every(({ id }) => id !== here)}
    <div role="group" aria-label={$menuName(group.name)}>
      {#if canFold}
        <button
          type="button"
          class="fl2-set-group"
          aria-expanded={!shut}
          onclick={() => (folded.has(group.id) ? folded.delete(group.id) : folded.add(group.id))}
        >
          {$menuName(group.name)}<Icon icon={mdiChevronDown} size="14" aria-hidden />
        </button>
      {:else if !small}
        <p class="fl2-set-group">{$menuName(group.name)}</p>
      {/if}
      {#if !shut}
        {#each group.pages as page (page.id)}{@render row(page, $menuName(page.name))}{/each}
      {/if}
    </div>
  {/each}
</nav>
{#if !small}{@render children?.()}{/if}
