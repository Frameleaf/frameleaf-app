<script lang="ts" module>
  const FOLDED_KEY = 'frameleaf-boards-folded';
  /** The smart collection that was opened: one that only says "Videos" has the same address as Videos itself. */
  export const openedSmart = $state<{ name?: string }>({});
</script>

<script lang="ts">
  import { browser } from '$app/env';
  import { withBase } from '$lib/utils/base-path';
  import { boardsCollectionUi } from '$lib/frameleaf/boards-collection-ui.svelte';
  import { t } from '$lib/frameleaf/american';
  import { creatorsHref, type readCreatorsLocation } from '$lib/frameleaf/creators';
  import { creatorsDownloads } from '$lib/frameleaf/creators-downloads.svelte';
  import { creatorsStore } from '$lib/frameleaf/creators-store.svelte';
  import type { FrameleafAlbumNode } from '$lib/frameleaf/album-tree';
  import { openMenuHere } from '$lib/frameleaf/boards2-menu';
  import { look } from '$lib/frameleaf/look.svelte';
  import { menuName } from '$lib/frameleaf/menu-name';
  import type { PageIconName } from '$lib/frameleaf/page-icons';
  import type { MediaCreatorResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAccountGroupOutline,
    mdiChevronDown,
    mdiDotsHorizontal,
    mdiFilterVariant,
    mdiPaletteOutline,
    mdiPlus,
    mdiProgressDownload,
    mdiRss,
    mdiViewDashboardOutline,
  } from '@mdi/js';
  import { onMount, type Snippet } from 'svelte';
  import type { Translations } from 'svelte-i18n';

  type Attrs = Record<string, unknown>;
  type Item = { id: string; labelKey: Translations; icon: string; page: PageIconName; href: string };

  /**
   * Boards' sidebar in 2.0 (prototype `BoardsSidebar`): the order of things and their headings. Every row is the
   * sidebar's own (`link`, `branch`, `creatorRow`, `connected`), so it moves, renames and takes a drop as before.
   * Everyday leaves out the kinds of item and the counts: Filter has the kinds, and each page says its own count.
   */
  let {
    link,
    branch,
    creatorRow,
    connected,
    items,
    counts,
    current,
    roots,
    topLevel,
    creatorsArea,
    where,
    groups,
    smart,
    smartCurrent,
  }: {
    link: Snippet<
      [
        string,
        string,
        string,
        boolean,
        boolean,
        Attrs | undefined,
        string,
        string | undefined,
        string | undefined,
        PageIconName,
      ]
    >;
    branch: Snippet<[FrameleafAlbumNode]>;
    creatorRow: Snippet<[MediaCreatorResponseDto]>;
    connected: Snippet<[string]>;
    items: Item[];
    counts: Partial<Record<string, number>>;
    current: string | undefined;
    roots: FrameleafAlbumNode[];
    /** Takes a collection that is dropped on it out to the top level. */
    topLevel: Attrs;
    creatorsArea: boolean;
    where: ReturnType<typeof readCreatorsLocation>;
    groups: { id: string; name: string | null; creators: MediaCreatorResponseDto[] }[];
    smart: { name: string; href: string; color: boolean }[];
    smartCurrent: string | undefined;
  } = $props();

  const everyday = $derived(!look.isAdvanced);
  /** Only one row is the page that is open: a kind of item, unless a smart collection says more or was the one opened. */
  const smartHere = $derived.by(() => {
    const kind = items.find(({ id }) => id === current);
    const same = kind && smart.find(({ name }) => name === smartCurrent)?.href === kind.href;
    return same && openedSmart.name !== smartCurrent ? undefined : smartCurrent;
  });
  const here = $derived(smartHere ? undefined : current);
  const opensKind = { onclick: () => (openedSmart.name = undefined) };
  const count = (id: string) => counts[id]?.toString();
  const unfiled = $derived(items.find(({ id }) => id === 'unfiled'));
  const newCount = $derived(
    creatorsStore.newCount > 0
      ? $t('frameleaf_creators_new_count', { values: { count: creatorsStore.newCount } })
      : undefined,
  );
  const needs = $derived(
    creatorsDownloads.needs > 0
      ? $t('frameleaf_creators_tray_needs', { values: { count: creatorsDownloads.needs } })
      : undefined,
  );
  const view = $derived(creatorsArea && !where.creator ? where.view : undefined);
  onMount(() => void creatorsStore.ensure());

  let folded = $state<string[]>([]);
  try {
    folded = JSON.parse((browser && localStorage.getItem(FOLDED_KEY)) || '[]') as string[];
  } catch {
    // Nothing kept, or nothing that can be read: every group is open.
  }
  const fold = (id: string) => {
    folded = folded.includes(id) ? folded.filter((item) => item !== id) : [...folded, id];
    try {
      localStorage.setItem(FOLDED_KEY, JSON.stringify(folded));
    } catch {
      // The group still folds for this visit.
    }
  };
</script>

{#snippet heading(id: string, label: string, add = false, attrs: Attrs = {})}
  <div class="fl2-bd-heading" {...attrs}>
    <h2>
      {#if everyday}
        {label}
      {:else}
        <button type="button" aria-expanded={!folded.includes(id)} onclick={() => fold(id)}>
          {label}<Icon icon={mdiChevronDown} size="14" aria-hidden />
        </button>
      {/if}
    </h2>
    {#if add}
      <button
        type="button"
        class="fl2-bd-add"
        title={$t('frameleaf_boards_new_collection')}
        aria-label={$t('frameleaf_boards_new_collection')}
        onclick={() => boardsCollectionUi.newCollection(null)}><Icon icon={mdiPlus} size="18" aria-hidden /></button
      >
    {/if}
  </div>
{/snippet}

{#snippet creatorPages(nested: boolean)}
  {@render link(
    $menuName('frameleaf_creators_subscriptions'),
    mdiRss,
    creatorsHref({ view: 'subscriptions' }),
    view === 'subscriptions',
    nested,
    undefined,
    '',
    everyday ? undefined : creatorsStore.following.length.toString(),
    undefined,
    'subscriptions',
  )}
  {@render link(
    $menuName('frameleaf_creators_downloads'),
    mdiProgressDownload,
    creatorsHref({ view: 'downloads' }),
    view === 'downloads',
    nested,
    undefined,
    '',
    needs,
    undefined,
    'downloads',
  )}
  {@render connected($menuName('frameleaf_boards_media_connections'))}
{/snippet}

{#snippet people()}
  {#each groups as group (group.id)}
    {@const name = group.name ?? $t('frameleaf_creators_not_in_folder')}
    {#if group.name || groups.length > 1}<p class="fl2-bd-folder" aria-hidden="true">{name}</p>{/if}
    <div role="group" aria-label={name}>
      {#each group.creators as creator (creator.id)}{@render creatorRow(creator)}{/each}
    </div>
  {/each}
{/snippet}

<nav class="fl2-bd-rail" aria-label={$t('frameleaf_creators_areas')}>
  {#if everyday}
    {@render link(
      $t('frameleaf_pro_title'),
      mdiViewDashboardOutline,
      withBase('/pro'),
      !creatorsArea && !!here && here !== 'unfiled',
      false,
      { title: $t('frameleaf_boards_free_hint') },
      '',
      undefined,
      undefined,
      'boards',
    )}
    {#if unfiled}
      {@render link(
        $t(unfiled.labelKey),
        unfiled.icon,
        unfiled.href,
        here === 'unfiled',
        false,
        opensKind,
        '',
        count('unfiled'),
        undefined,
        unfiled.page,
      )}
    {/if}
    {@render link(
      $t('frameleaf_creators_title'),
      mdiAccountGroupOutline,
      creatorsHref(),
      view === 'home',
      false,
      { 'data-creator-menu': '' },
      '',
      newCount,
      undefined,
      'creators',
    )}
    {#if creatorsArea}
      {@render creatorPages(true)}
      {@render people()}
    {/if}
  {:else}
    {#each items as item (item.id)}
      {@render link(
        $menuName(item.labelKey),
        item.icon,
        item.href,
        !creatorsArea && here === item.id,
        false,
        { ...opensKind, ...(item.id === 'all' && { title: $t('frameleaf_boards_free_hint') }) },
        '',
        count(item.id),
        undefined,
        item.page,
      )}
    {/each}
    {@render heading('creators', $t('frameleaf_creators_title'))}
    {#if !folded.includes('creators')}
      {@render link(
        $menuName('frameleaf_boards2_all_creators'),
        mdiAccountGroupOutline,
        creatorsHref(),
        view === 'home',
        false,
        { 'data-creator-menu': '' },
        '',
        newCount,
        undefined,
        'creators',
      )}
      {@render creatorPages(false)}
      {#if creatorsArea}{@render people()}{/if}
    {/if}
  {/if}
</nav>

{@render heading('collections', $t('frameleaf_boards_collections'), true, topLevel)}
{#if everyday || !folded.includes('collections')}
  <div class="fl-boards-tree fl2-bd-tree" role="group" aria-label={$t('frameleaf_boards_collections')}>
    {#each roots as node (node.id)}
      {@render branch(node)}
    {:else}
      <p class="fl2-bd-none">{$t('frameleaf_boards_no_collections')}</p>
    {/each}
  </div>
{/if}

{#if smart.length > 0}
  {@render heading('smart', $menuName('frameleaf_boards_smart_collections'))}
  {#if everyday || !folded.includes('smart')}
    <nav class="fl2-bd-rail" aria-label={$t('frameleaf_boards_smart_collections')}>
      {#each smart as item (item.name)}
        <div class="fl2-bd-smart" data-smart-menu={item.name}>
          {@render link(
            item.name,
            item.color ? mdiPaletteOutline : mdiFilterVariant,
            item.href,
            smartHere === item.name,
            false,
            { title: item.name, onclick: () => (openedSmart.name = item.name) },
            '',
            undefined,
            undefined,
            item.color ? 'create' : 'smart',
          )}
          <button
            type="button"
            class="fl2-bd-more"
            aria-haspopup="menu"
            aria-label={$t('frameleaf_albums_actions_for', { values: { name: item.name } })}
            onclick={openMenuHere}><Icon icon={mdiDotsHorizontal} size="18" aria-hidden /></button
          >
        </div>
      {/each}
    </nav>
  {/if}
{/if}
