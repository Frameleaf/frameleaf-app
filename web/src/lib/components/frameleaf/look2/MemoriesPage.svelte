<script lang="ts">
  import { goto } from '$app/navigation';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import EmptyState from '$lib/components/frameleaf/EmptyState.svelte';
  import IconButton from '$lib/components/frameleaf/IconButton.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import LandmarkBadge from '$lib/components/frameleaf/LandmarkBadge.svelte';
  import CardRow from '$lib/components/frameleaf/look2/CardRow.svelte';
  import PageCover from '$lib/components/frameleaf/look2/PageCover.svelte';
  import MakeMovieSheet from '$lib/components/frameleaf/MakeMovieSheet.svelte';
  import MemorySettings from '$lib/components/frameleaf/MemorySettings.svelte';
  import Menu from '$lib/components/frameleaf/Menu.svelte';
  import MenuItem from '$lib/components/frameleaf/MenuItem.svelte';
  import Skeleton from '$lib/components/frameleaf/Skeleton.svelte';
  import Status from '$lib/components/frameleaf/Status.svelte';
  import { dayWords } from '$lib/frameleaf/atlas';
  import { look } from '$lib/frameleaf/look.svelte';
  import '$lib/frameleaf/look2-albums.css';
  import '$lib/frameleaf/look2-memories.css';
  import { MemoryActions } from '$lib/frameleaf/memory-actions.svelte';
  import {
    extractMemoryYears,
    filterEnrichedMemories,
    MEMORY_FILTER_CATEGORIES,
    pickMadeForYou,
    studioTemplateById,
    type MemoryFilterCategory,
  } from '$lib/frameleaf/memory-intelligence';
  import {
    memoryDate,
    memoryRow,
    memoryRows,
    memoryTypeKey,
    sortMemories,
    type MemoryRow,
    type MemorySort,
  } from '$lib/frameleaf/memory-rows';
  import { eventStoryLandmark, groupMemories, localToday, showLessOptions } from '$lib/frameleaf/memory-stories';
  import { menuPoint, opensMenu } from '$lib/frameleaf/menu-point';
  import { makeMovieSourceKey } from '$lib/frameleaf/studio/make-movie';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { memoryManager, type LoadedMemory } from '$lib/managers/memory-manager.svelte';
  import { userPreferencesManager } from '$lib/managers/user-preferences-manager.svelte';
  import { Route } from '$lib/route';
  import { getAssetMediaUrl, memoryHeadline } from '$lib/utils';
  import { AssetMediaSize } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiArrowDown,
    mdiArrowUp,
    mdiBookOpenPageVariantOutline,
    mdiCalendarRange,
    mdiCalendarTodayOutline,
    mdiDotsHorizontal,
    mdiEyeOffOutline,
    mdiHeart,
    mdiHeartOutline,
    mdiHistory,
    mdiImageAlbum,
    mdiImageMultipleOutline,
    mdiMinusCircleOutline,
    mdiMovieOpenPlayOutline,
    mdiPlay,
    mdiRestore,
    mdiSortVariant,
    mdiViewGridOutline,
    mdiViewListOutline,
  } from '@mdi/js';
  import { onMount } from 'svelte';
  import { locale, t, type Translations } from 'svelte-i18n';
  import { persisted } from 'svelte-persisted-store';

  /**
   * Memories in Frameleaf 2.0 (FL-2489, prototype `src/look2/MemoriesPage.jsx`), over the same memories, settings and
   * actions as the classic index. Everyday opens on the best one of the day; Advanced lists every memory, to sort and
   * filter.
   */
  let { loadFailed = false }: { loadFailed?: boolean } = $props();

  type Row = MemoryRow<LoadedMemory>;
  type Filter = MemoryFilterCategory | 'hidden';

  const view = persisted<{ layout: 'list' | 'grid'; sort: MemorySort; ascending: boolean }>('frameleaf-memories-view', {
    layout: 'list',
    sort: 'best',
    ascending: false,
  });
  const patch = (change: Partial<typeof $view>) => view.update((now) => ({ ...now, ...change }));

  // svelte-ignore state_referenced_locally
  const actions = new MemoryActions(loadFailed);
  const everyday = $derived(!look.isAdvanced);
  const lang = $derived($locale ?? undefined);

  // "Today" is the viewer's local day, and it moves on at midnight while the page stays open.
  let today = $state(localToday());
  onMount(() => {
    const timer = setInterval(() => (today = localToday()), 60_000);
    actions.load();
    return () => clearInterval(timer);
  });

  let filter = $state<Filter>('all');
  let year = $state<number | null>(null);
  let top = $state<HTMLElement>();
  /** Deliberately not $state: which memory is on the cover, so that it stays there. */
  let led: { id?: string; today: string } | undefined;

  const preferences = $derived(userPreferencesManager.memories);
  const sections = $derived(groupMemories(memoryManager.memories, { today, showUpcoming: preferences.showUpcoming }));
  const rows = $derived.by(() => {
    const found = memoryRows(
      sections,
      actions.autoMovies ? pickMadeForYou(memoryManager.memories, 6) : [],
      // a new day opens on its own
      led?.today === today ? led.id : undefined,
    );
    led = { id: found.lead?.memory.id, today };
    return found;
  });
  const lead = $derived(rows.lead);
  const nothing = $derived(rows.all.length === 0);
  const hidden = $derived(memoryManager.hidden.map((memory) => memoryRow<LoadedMemory>({ memory })));
  const showing = $derived<Filter>(
    (filter === 'hidden' && hidden.length === 0) || (filter === 'made_for_you' && !actions.autoMovies) ? 'all' : filter,
  );
  const browsing = $derived(showing === 'all' && year === null);
  const shown = $derived(showing === 'hidden' ? hidden : (filterEnrichedMemories(rows.all, showing, year) as Row[]));
  const years = $derived(extractMemoryYears(rows.all));
  const chapters = $derived(
    years.length < 2
      ? []
      : years.slice(0, 8).map((name) => {
          const inYear = rows.all.filter((row) => row.year === name && row.coverIds.length > 0);
          const [best] = [...inYear].sort((a, b) => b.importanceScore - a.importanceScore);
          return { year: name, count: inYear.length, coverId: best?.coverIds[0] };
        }),
  );

  const TABS: { id: MemoryFilterCategory; label: Translations }[] = MEMORY_FILTER_CATEGORIES.map(
    ({ id, labelKey }) => ({
      id,
      label:
        ({
          made_for_you: 'frameleaf_memories_tab_made_for_you',
          people_pets: 'frameleaf_memories_tab_people',
          holidays: 'frameleaf_memories_tab_holidays',
        }[id as string] as Translations) ?? labelKey,
    }),
  );
  const tabs = $derived(TABS.filter(({ id }) => id !== 'made_for_you' || actions.autoMovies));
  const heading = $derived(
    showing === 'hidden'
      ? $t('frameleaf_memories_hidden_title')
      : year !== null
        ? String(year)
        : showing === 'all'
          ? $t('memories')
          : $t(TABS.find(({ id }) => id === showing)!.label),
  );
  const SORTS = $derived<{ id: MemorySort; label: string }[]>([
    { id: 'best', label: $t('frameleaf_memories_sort_best') },
    { id: 'date', label: $t('date') },
    { id: 'name', label: $t('name') },
    { id: 'items', label: $t('frameleaf_places_column_items') },
  ]);

  const pick = (id: Filter) => {
    filter = id;
    year = null;
  };
  const pickYear = (name: number) => {
    filter = 'all';
    year = name;
    top?.scrollIntoView({ block: 'start' });
  };

  /* ---- words ---- */
  const titleOf = (memory: LoadedMemory) => $memoryHeadline(memory).title;
  const countOf = ({ memory }: Row) =>
    $t('frameleaf_memories_item_count', { values: { count: memory.slimAssets.length } });
  const whenOf = ({ inDays, passedDays }: Row) =>
    inDays
      ? $t('frameleaf_memories_in_days', { values: { count: inDays } })
      : passedDays
        ? $t('frameleaf_memories_days_ago', { values: { count: passedDays } })
        : '';
  const lineOf = (row: Row) =>
    [
      whenOf(row),
      row.memory.sourceSpace && $t('frameleaf_memories_in_space', { values: { name: row.memory.sourceSpace.name } }),
      $memoryHeadline(row.memory).subtitle,
    ]
      .filter(Boolean)
      .join(' · ');
  const styleOf = (row: Row) =>
    actions.autoMovies && row.isMadeForYou ? $t(studioTemplateById(row.templateId).labelKey) : '';
  const withOf = ({ memory }: Row) => ('name' in memory.data ? memory.data.name : '');

  /* ---- what a memory's menu does ---- */
  /** The same choices as the classic menu, in title case as every name in 2.0. */
  const TITLED: Record<string, Translations> = {
    frameleaf_memories_show_less_subject: 'frameleaf_memories_menu_less_subject',
    frameleaf_memories_show_less_date: 'frameleaf_memories_menu_less_date',
    frameleaf_memories_show_less_type: 'frameleaf_memories_menu_less_type',
  };
  type Entry = { icon: string; label: string; run: () => unknown; disabled?: boolean } | null;
  const entriesFor = (row: Row): Entry[] => {
    const { memory } = row;
    if (memory.isHidden) {
      return [{ icon: mdiRestore, label: $t('restore'), run: () => actions.restore(memory) }];
    }
    const href = actions.hrefOf(memory);
    const empty = memory.slimAssets.length === 0;
    return [
      { icon: mdiPlay, label: $t('frameleaf_memories_play'), run: () => href && goto(href), disabled: empty },
      {
        icon: mdiMovieOpenPlayOutline,
        label: $t('frameleaf_memories_menu_movie'),
        run: () => actions.makeMovie(memory, row.templateId),
        disabled: empty,
      },
      ...(featureFlagsManager.value.prints
        ? [
            {
              icon: mdiBookOpenPageVariantOutline,
              label: $t('frameleaf_memories_menu_book'),
              run: () => goto(Route.prints({ view: 'book', source: `memory:${memory.id}` })),
              disabled: empty,
            },
          ]
        : []),
      {
        icon: memory.isSaved ? mdiHeart : mdiHeartOutline,
        label: memory.isSaved ? $t('frameleaf_memories_menu_unfavorite') : $t('favorite'),
        run: () => actions.toggleFavorite(memory),
      },
      ...(eventStoryLandmark(memory)
        ? [{ icon: mdiImageAlbum, label: $t('frameleaf_places_menu_album'), run: () => actions.saveAsAlbum(memory) }]
        : []),
      null,
      ...showLessOptions(memory, { t: (key, options) => $t(TITLED[key] ?? key, options), locale: lang }).map(
        ({ rule, label }) => ({ icon: mdiMinusCircleOutline, label, run: () => actions.showLess(rule) }),
      ),
      {
        icon: mdiEyeOffOutline,
        label: $t('frameleaf_memories_menu_hide'),
        run: () => actions.hide(memory, $t('frameleaf_memories_hidden_note', { values: { title: titleOf(memory) } })),
      },
    ];
  };
  let menuFor = $state.raw<Row>();
  let menuAt = $state<{ x: number; y: number } | null>(null);
  const openMenu = (event: MouseEvent | KeyboardEvent, row: Row) => {
    event.preventDefault();
    event.stopPropagation();
    menuFor = row;
    menuAt = menuPoint(event);
  };
  /** The menu on a right-click, and from the keyboard. */
  const menuOn = (row: Row) => ({
    'data-memory': row.memory.id,
    oncontextmenu: (event: MouseEvent) => openMenu(event, row),
    onkeydown: (event: KeyboardEvent) => {
      if (opensMenu(event)) {
        openMenu(event, row);
      }
    },
  });

  /* ---- Advanced ---- */
  const sorted = (list: Row[]) => sortMemories(list, $view.sort, $view.ascending, titleOf);
  const groups = $derived.by(() => {
    if (!browsing) {
      return [{ name: '', list: sorted(shown) }];
    }
    const day = (list: { memory: LoadedMemory }[]) => new Set(list.map(({ memory }) => memory.id));
    const now = day(sections.today);
    const soon = day(sections.upcoming);
    return [
      { name: $t('frameleaf_memories_today'), list: rows.all.filter(({ memory }) => now.has(memory.id)) },
      { name: $t('memories_upcoming'), list: rows.all.filter(({ memory }) => soon.has(memory.id)) },
      {
        name: $t('frameleaf_memories_earlier'),
        list: rows.all.filter(({ memory }) => !now.has(memory.id) && !soon.has(memory.id)),
      },
    ]
      .filter(({ list }) => list.length > 0)
      .map(({ name, list }) => ({ name, list: sorted(list) }));
  });
  const sortBy = (sort: MemorySort) =>
    patch({ sort, ascending: $view.sort === sort ? !$view.ascending : sort === 'name' });
</script>

{#snippet picture(assetId: string | undefined, size = AssetMediaSize.Preview, shared?: string)}
  {#if assetId}
    <!-- `data-fl-shared`: the cover travels into the player's stage, and back (BRAND.md "Hero"). -->
    <img
      src={getAssetMediaUrl({ id: assetId, size })}
      alt=""
      loading="lazy"
      draggable="false"
      data-fl-shared={shared ? `memory:${shared}` : undefined}
    />
  {:else}
    <span class="fl2-al-blank"><Icon icon={mdiImageMultipleOutline} size="28" /></span>
  {/if}
{/snippet}

{#snippet menuItems(row: Row)}
  {#each entriesFor(row) as entry, index (index)}
    {#if entry}
      <MenuItem disabled={entry.disabled} onSelect={() => void entry.run()}>
        <Icon icon={entry.icon} size="18" />{entry.label}
      </MenuItem>
    {:else}
      <hr class="fl2-me-rule" />
    {/if}
  {/each}
{/snippet}

{#snippet more(row: Row)}
  <button
    type="button"
    class="fl2-al-more"
    aria-label={$t('frameleaf_memories_more_actions', { values: { title: titleOf(row.memory) } })}
    aria-haspopup="menu"
    onclick={(event) => openMenu(event, row)}
  >
    <Icon icon={mdiDotsHorizontal} size="20" />
  </button>
{/snippet}

{#snippet card(row: Row, wide = false)}
  {@const { memory, coverIds } = row}
  {@const landmark = eventStoryLandmark(memory)}
  {@const style = styleOf(row)}
  <article class="fl2-me-card" class:is-wide={wide} {...menuOn(row)}>
    {#snippet inside()}
      {#if wide && coverIds.length >= 3}
        <span class="fl2-me-trio">
          {@render picture(coverIds[0], AssetMediaSize.Preview, memory.id)}
          {@render picture(coverIds[1], AssetMediaSize.Thumbnail)}
          {@render picture(coverIds[2], AssetMediaSize.Thumbnail)}
        </span>
      {:else}
        {@render picture(coverIds[0], AssetMediaSize.Preview, memory.id)}
      {/if}
      <span class="fl2-me-text">
        <strong>{titleOf(memory)}</strong>
        <small>{memory.isHidden ? $t('restore') : lineOf(row)}</small>
      </span>
      {#if landmark || style || memory.isSaved}
        <span class="fl2-me-mark">
          {#if landmark}<LandmarkBadge {landmark} size={20} />{/if}
          {#if style}<Icon icon={mdiMovieOpenPlayOutline} size="15" />{style}{/if}
          {#if memory.isSaved}<Icon icon={mdiHeart} size="15" title={$t('favorite')} />{/if}
        </span>
      {/if}
    {/snippet}
    {#if memory.isHidden}
      <button type="button" class="fl2-me-open" onclick={() => void actions.restore(memory)}>{@render inside()}</button>
    {:else}
      <a
        class="fl2-me-open"
        href={actions.hrefOf(memory)}
        aria-label={$t('frameleaf_memories_play_label', {
          values: { title: titleOf(memory), subtitle: lineOf(row), count: countOf(row) },
        })}>{@render inside()}</a
      >
    {/if}
    {@render more(row)}
  </article>
{/snippet}

{#snippet pageMenu()}
  {#if hidden.length > 0}
    <Menu label={$t('more')} align="end">
      {#snippet trigger()}<Icon icon={mdiDotsHorizontal} size="20" />{/snippet}
      <MenuItem checked={showing === 'hidden'} onSelect={() => pick(showing === 'hidden' ? 'all' : 'hidden')}>
        <Icon icon={mdiEyeOffOutline} size="18" />
        {$t('frameleaf_memories_hidden_title')} ({hidden.length})
      </MenuItem>
    </Menu>
  {/if}
  <MemorySettings {actions} />
{/snippet}

{#snippet tabBar()}
  {#if !nothing}
    <div class="fl2-al-tabs" role="group" aria-label={$t('frameleaf_memories_filters_label')}>
      {#each tabs as { id, label } (id)}
        <button type="button" aria-pressed={showing === id} onclick={() => pick(id)}>{$t(label)}</button>
      {/each}
    </div>
  {/if}
{/snippet}

{#snippet status()}
  {#if nothing && showing !== 'hidden'}
    {#if actions.failed}
      <InlineError
        title={$t('frameleaf_memories_failed_title')}
        message={$t('frameleaf_memories_failed_body')}
        onRetry={actions.retry}
        retrying={actions.retrying}
      />
    {:else if memoryManager.loading}
      <div class="fl2-me-grid" aria-busy="true">
        <span class="sr-only">{$t('loading')}</span>
        <Skeleton variant="block" height="13rem" />
        <Skeleton variant="block" height="13rem" />
        <Skeleton variant="block" height="13rem" />
      </div>
    {:else if memoryManager.preparing}
      <EmptyState
        icon={mdiHistory}
        title={$t('frameleaf_memories_preparing_title')}
        message={$t('frameleaf_memories_preparing_description')}
      />
    {:else}
      <EmptyState
        icon={mdiCalendarTodayOutline}
        title={$t('frameleaf_memories_nothing_today')}
        message={preferences.onlyFavorites
          ? $t('frameleaf_memories_quiet_favorites')
          : $t('frameleaf_memories_quiet_description')}
      />
    {/if}
  {:else if !browsing && shown.length === 0}
    <EmptyState
      compact
      icon={showing === 'favorites' ? mdiHeartOutline : mdiHistory}
      title={$t('frameleaf_memories_filtered_empty_title')}
      message={showing === 'favorites'
        ? $t('frameleaf_memories_favorites_help')
        : $t('frameleaf_memories_filtered_empty_body')}
    />
  {:else if browsing && sections.today.length === 0}
    <!-- FL-1394: a day with nothing of its own says so in one line, and when the next memory comes. -->
    <p class="fl2-me-quiet">
      {$t('frameleaf_memories_nothing_today')}.
      {#if sections.upcoming.length > 0}
        {@const next = sections.upcoming[0]}
        {$t('frameleaf_memories_next_arrives', { values: { count: next.inDays ?? 1, title: titleOf(next.memory) } })}
      {/if}
    </p>
  {/if}
{/snippet}

<Status message={actions.status} />

{#if everyday}
  <section class="fl2-albums fl2-memories" aria-label={$t('memories')} bind:this={top}>
    {#if browsing && lead && lead.coverIds.length > 0}
      <PageCover assetId={lead.coverIds[0]} title={titleOf(lead.memory)} line={lineOf(lead)}>
        <div class="fl2-me-lead">
          <Button variant="primary" onclick={() => void goto(actions.hrefOf(lead.memory)!)}>
            <Icon icon={mdiPlay} size="20" />{$t('frameleaf_memories_play')}
          </Button>
          <IconButton
            label={lead.memory.isSaved
              ? $t('frameleaf_memories_unfavorite_memory')
              : $t('frameleaf_memories_favorite_memory')}
            pressed={lead.memory.isSaved}
            onclick={() => void actions.toggleFavorite(lead.memory)}
          >
            <Icon icon={lead.memory.isSaved ? mdiHeart : mdiHeartOutline} size="20" />
          </IconButton>
          <Menu label={$t('frameleaf_memories_more_actions', { values: { title: titleOf(lead.memory) } })}>
            {#snippet trigger()}<Icon icon={mdiDotsHorizontal} size="20" />{/snippet}
            {@render menuItems(lead)}
          </Menu>
        </div>
      </PageCover>
    {:else}
      <header class="fl2-al-head">
        <div class="fl2-al-title"><h1>{heading}</h1></div>
      </header>
    {/if}
    <div class="fl2-al-bar">
      {@render tabBar()}
      <div class="fl2-al-tools">{@render pageMenu()}</div>
    </div>
    {@render status()}
    {#if browsing}
      {#if rows.today.length > 0}
        <CardRow title={$t('frameleaf_memories_also_today')}>
          {#each rows.today as row (row.memory.id)}{@render card(row, true)}{/each}
        </CardRow>
      {/if}
      {#if rows.movies.length > 0}
        <CardRow title={$t('frameleaf_memories_tab_made_for_you')}>
          {#each rows.movies as row (row.memory.id)}{@render card(row)}{/each}
        </CardRow>
      {/if}
      {#if rows.upcoming.length > 0}
        <CardRow title={$t('memories_upcoming')}>
          {#each rows.upcoming as row (row.memory.id)}{@render card(row)}{/each}
        </CardRow>
      {/if}
      {#if rows.earlier.length > 0}
        <section class="fl2-me-section" aria-label={$t('frameleaf_memories_rest')}>
          <h2>{$t('frameleaf_memories_rest')}</h2>
          <div class="fl2-me-grid">
            {#each rows.earlier as row, index (row.memory.id)}{@render card(row, index % 7 === 0)}{/each}
          </div>
        </section>
      {/if}
      {#if chapters.length > 0}
        <CardRow title={$t('frameleaf_memories_years')}>
          {#each chapters as chapter (chapter.year)}
            <button
              type="button"
              class="fl2-me-year"
              aria-label={`${chapter.year}, ${$t('frameleaf_memories_subtitle', { values: { count: chapter.count } })}`}
              onclick={() => pickYear(chapter.year)}
            >
              {@render picture(chapter.coverId, AssetMediaSize.Thumbnail)}
              <strong>{chapter.year}</strong>
            </button>
          {/each}
        </CardRow>
      {/if}
    {:else if shown.length > 0}
      <div class="fl2-me-grid">
        {#each shown as row, index (row.memory.id)}{@render card(row, index === 0 && shown.length > 3)}{/each}
      </div>
    {/if}
    {#if year !== null}
      <button type="button" class="fl2-al-all" onclick={() => (year = null)}>
        {$t('frameleaf_memories_every_year')}
      </button>
    {/if}
  </section>
{:else}
  <section class="fl2-albums fl2-memories is-list is-advanced" aria-label={$t('memories')} bind:this={top}>
    <header class="fl2-al-head">
      <div class="fl2-al-title">
        <h1>{showing === 'hidden' ? heading : $t('memories')}</h1>
        {#if !nothing}
          <p>
            {$t('frameleaf_memories_subtitle', { values: { count: shown.length } })}{#if year !== null}&nbsp;· {year}{/if}
          </p>
        {/if}
      </div>
      <div class="fl2-al-tools">
        {#if !nothing}
          {#if years.length > 1 || year !== null}
            <Menu label={$t('year')} align="end">
              {#snippet trigger()}
                <Icon icon={mdiCalendarRange} size="18" />
                <span class="fl2-al-word">{year ?? $t('frameleaf_memories_any_year')}</span>
              {/snippet}
              <MenuItem checked={year === null} onSelect={() => (year = null)}>
                {$t('frameleaf_memories_any_year')}
              </MenuItem>
              {#each years as name (name)}
                <MenuItem checked={year === name} onSelect={() => (year = name)}>{name}</MenuItem>
              {/each}
            </Menu>
          {/if}
          <Menu label={$t('frameleaf_creators_sort')} align="end">
            {#snippet trigger()}
              <Icon icon={mdiSortVariant} size="18" />
              <span class="fl2-al-word">{SORTS.find(({ id }) => id === $view.sort)?.label}</span>
            {/snippet}
            {#each SORTS as { id, label } (id)}
              <MenuItem checked={$view.sort === id} onSelect={() => patch({ sort: id, ascending: id === 'name' })}>
                {label}
              </MenuItem>
            {/each}
          </Menu>
          <div class="fl2-al-views" role="group" aria-label={$t('view')}>
            {#each [{ id: 'list', icon: mdiViewListOutline, label: $t('frameleaf_albums_view_list') }, { id: 'grid', icon: mdiViewGridOutline, label: $t('frameleaf_albums_view_grid') }] as const as option (option.id)}
              <button
                type="button"
                aria-pressed={$view.layout === option.id}
                aria-label={option.label}
                title={option.label}
                onclick={() => patch({ layout: option.id })}
              >
                <Icon icon={option.icon} size="18" aria-hidden={true} />
              </button>
            {/each}
          </div>
        {/if}
        {@render pageMenu()}
      </div>
    </header>
    <div class="fl2-al-bar">{@render tabBar()}</div>
    {@render status()}
    {#each groups as group, index (group.name)}
      {#if group.list.length > 0}
        <section class="fl2-al-group" aria-label={group.name || heading}>
          {#if groups.length > 1}<header><h2>{group.name}</h2></header>{/if}
          {#if $view.layout === 'list'}
            <table class="fl2-al-table fl2-me-table">
              <!-- The widths are the columns' own: a heading row that is only read out sets none. -->
              <colgroup>
                {#each ['is-name', 'is-type', 'is-with', 'is-date', 'is-items', 'is-movie', 'is-end'] as column (column)}
                  <col class={column} />
                {/each}
              </colgroup>
              <!-- The columns are named once, over the first group; the other tables name them for a screen reader. -->
              <thead class:sr-only={index > 0}>
                <tr>
                  {#each [['name', $t('name'), 'is-name'], [undefined, $t('type'), 'is-type'], [undefined, $t('frameleaf_memories_column_with'), 'is-with'], ['date', $t('date'), 'is-date'], ['items', $t('frameleaf_places_column_items'), 'is-items'], [undefined, $t('frameleaf_library_highlights_movie_badge'), 'is-movie']] as const as [sort, label, column] (column)}
                    {#if !sort}
                      <th scope="col" class={column}>{label}</th>
                    {:else}
                      <th
                        scope="col"
                        class={column}
                        aria-sort={$view.sort === sort ? ($view.ascending ? 'ascending' : 'descending') : undefined}
                      >
                        <button type="button" tabindex={index > 0 ? -1 : undefined} onclick={() => sortBy(sort)}>
                          {label}
                          {#if $view.sort === sort}
                            <Icon icon={$view.ascending ? mdiArrowUp : mdiArrowDown} size="16" />
                          {/if}
                        </button>
                      </th>
                    {/if}
                  {/each}
                  <td class="is-end"></td>
                </tr>
              </thead>
              <tbody>
                {#each group.list as row (row.memory.id)}
                  {@const { memory } = row}
                  {@const title = titleOf(memory)}
                  <tr {...menuOn(row)}>
                    <th scope="row" class="is-name">
                      {#snippet name()}
                        <span class="fl2-al-thumb">
                          {@render picture(row.coverIds[0], AssetMediaSize.Thumbnail, memory.id)}
                        </span>
                        <span>
                          <strong>{title}</strong>
                          {#if lineOf(row)}<small>{lineOf(row)}</small>{/if}
                        </span>
                      {/snippet}
                      {#if memory.isHidden}
                        <span class="fl2-al-name">{@render name()}</span>
                      {:else}
                        <a class="fl2-al-name" href={actions.hrefOf(memory)}>{@render name()}</a>
                      {/if}
                    </th>
                    <td class="is-type">{$t(memoryTypeKey(memory))}</td>
                    <td class="is-with">{withOf(row)}</td>
                    <td class="is-date">{dayWords(memoryDate(memory))}</td>
                    <td class="is-items fl2-al-num">{memory.slimAssets.length.toLocaleString(lang)}</td>
                    <td class="is-movie">
                      {#if styleOf(row) && !memory.isHidden}
                        <button
                          type="button"
                          title={$t('frameleaf_movie_make')}
                          onclick={() => actions.makeMovie(memory, row.templateId)}
                        >
                          {styleOf(row)}
                        </button>
                      {/if}
                    </td>
                    <td class="is-end">
                      {#if memory.isHidden}
                        <IconButton label={$t('restore')} onclick={() => void actions.restore(memory)}>
                          <Icon icon={mdiRestore} size="19" />
                        </IconButton>
                      {:else}
                        <span>
                          <button
                            type="button"
                            class="fl2-al-more"
                            aria-pressed={memory.isSaved}
                            aria-label={`${$t('favorite')}: ${title}`}
                            onclick={() => void actions.toggleFavorite(memory)}
                          >
                            <Icon icon={memory.isSaved ? mdiHeart : mdiHeartOutline} size="19" />
                          </button>
                          {@render more(row)}
                        </span>
                      {/if}
                    </td>
                  </tr>
                {/each}
              </tbody>
            </table>
          {:else}
            <div class="fl2-me-grid">
              {#each group.list as row (row.memory.id)}{@render card(row)}{/each}
            </div>
          {/if}
        </section>
      {/if}
    {/each}
  </section>
{/if}

<Menu
  hideTrigger
  bind:at={menuAt}
  label={menuFor ? $t('frameleaf_memories_more_actions', { values: { title: titleOf(menuFor.memory) } }) : $t('more')}
>
  {#if menuFor}{@render menuItems(menuFor)}{/if}
</Menu>

{#if actions.movieSource}
  {#key makeMovieSourceKey(actions.movieSource)}
    <MakeMovieSheet bind:open={actions.movieOpen} source={actions.movieSource} />
  {/key}
{/if}
