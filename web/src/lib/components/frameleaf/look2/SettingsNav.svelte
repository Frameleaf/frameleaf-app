<script lang="ts">
  import PageIcon from '$lib/components/frameleaf/look2/PageIcon.svelte';
  import ViewSwitch from '$lib/components/frameleaf/look2/ViewSwitch.svelte';
  import { look } from '$lib/frameleaf/look.svelte';
  import {
    settingsGroups,
    openHere,
    settingsPage,
    settingsPageUrl,
    type SettingsPage,
    type SettingsPageId,
  } from '$lib/frameleaf/look2-settings-pages';
  import { menuName } from '$lib/frameleaf/menu-name';
  import { commandCenterUrl, type SettingsAreaId } from '$lib/frameleaf/settings-areas';
  import { page as location } from '$app/state';
  import { Route } from '$lib/route';
  import { sidebarCollapsed } from '$lib/stores/preferences.store';
  import { sidebarStore } from '$lib/stores/sidebar.svelte';
  import { Icon } from '@frameleaf/ui';
  import { mdiArrowLeft, mdiChevronDoubleLeft, mdiChevronDoubleRight, mdiChevronDown, mdiMagnify } from '@mdi/js';
  import { untrack, type Snippet } from 'svelte';
  import type { Attachment } from 'svelte/attachments';
  import { t } from 'svelte-i18n';
  import { MediaQuery, SvelteSet } from 'svelte/reactivity';

  let {
    here,
    areas,
    isAdmin,
    pending,
    small,
    canNarrow,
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
    /** Narrowed to icons. */
    small: boolean;
    canNarrow: boolean;
    onOpen: (page: SettingsPage) => void;
    currentInView: Attachment<HTMLElement>;
    /** Whose photos the page shows, at the foot. */
    children?: Snippet;
  } = $props();

  const groups = $derived(settingsGroups(look.view, areas, isAdmin));
  const folded = new SvelteSet<string>();
  $effect(() => {
    const current = here;
    const owner = groups.find(({ pages }) => pages.some(({ id }) => id === current));
    if (owner) {
      untrack(() => folded.delete(owner.id));
    }
  });
  /** A page this view does not list, opened by a link or from search: a row says where you are. */
  const unlisted = $derived(
    here !== 'home' && groups.every(({ pages }) => pages.every(({ id }) => id !== here))
      ? settingsPage(here)
      : undefined,
  );
  const homeName = $derived(
    isAdmin && look.isAdvanced ? $menuName('frameleaf_settings_area_overview') : $t('settings'),
  );
  /** On a phone the page's own search field shows only while it is used; wider, the top bar has one. */
  const phone = new MediaQuery('max-width: 700px');
  const find = () => {
    sidebarStore.isOpen = false;
    document.querySelector<HTMLElement>('#settings-search')?.focus();
  };
  const hrefOf = (page: SettingsPage) =>
    page.id === 'home' && !isAdmin ? commandCenterUrl() : settingsPageUrl(page, location.url);
</script>

{#snippet row(page: SettingsPage, name: string)}
  <a
    class="fl2-set-link"
    href={hrefOf(page)}
    title={name}
    aria-label={name}
    aria-current={here === page.id ? 'page' : undefined}
    onclick={(event) => openHere(event, page, onOpen)}
  >
    <PageIcon name={page.icon} size="22" />
    {#if !small}<span>{name}</span>{/if}
    {#if pending.has(page.id)}<i class="fl2-set-pending" title={$t('unsaved_change')}></i>{/if}
  </a>
{/snippet}

<div class="fl2-set-top" class:is-small={small}>
  {#if !small}<ViewSwitch />{/if}
  {#if canNarrow}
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
  {#if phone.current}
    <button type="button" class="fl2-set-link" aria-label={$t('frameleaf_settings_search_label')} onclick={find}>
      <Icon icon={mdiMagnify} size="22" aria-hidden /><span>{$t('search')}</span>
    </button>
  {/if}
  <a class="fl2-set-link" href={Route.photos()} title={$t('frameleaf_cc_back')} aria-label={$t('frameleaf_cc_back')}>
    <Icon icon={mdiArrowLeft} size="22" aria-hidden />
    {#if !small}<span>{$t('frameleaf_cc_back')}</span>{/if}
  </a>
  {@render row(settingsPage('home'), homeName)}
  {#if unlisted}{@render row(unlisted, $menuName(unlisted.name))}{/if}
  {#each groups as group (group.id)}
    {@const canFold = look.isAdvanced && !small}
    {@const shut = canFold && folded.has(group.id)}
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
{@render children?.()}
