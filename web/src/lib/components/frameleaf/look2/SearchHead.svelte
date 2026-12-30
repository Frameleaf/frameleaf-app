<script lang="ts">
  import type { DiscoveryFilterSection, DiscoveryFoundIn, DiscoveryQuery } from '$lib/components/discovery/query';
  import BarPopover from '$lib/components/frameleaf/look2/BarPopover.svelte';
  import LayoutIcons from '$lib/components/frameleaf/look2/LayoutIcons.svelte';
  import SearchDateList from '$lib/components/frameleaf/look2/SearchDateList.svelte';
  import SearchLabels from '$lib/components/frameleaf/look2/SearchLabels.svelte';
  import SearchPickList from '$lib/components/frameleaf/look2/SearchPickList.svelte';
  import Menu from '$lib/components/frameleaf/Menu.svelte';
  import MenuItem from '$lib/components/frameleaf/MenuItem.svelte';
  import { SORT_OPTIONS } from '$lib/components/frameleaf/results-sort';
  import { onLibraryAccessChange } from '$lib/frameleaf/library-access';
  import { libraryGridPreferences } from '$lib/frameleaf/library-grid-preferences.svelte';
  import type { LibraryLayout, LibrarySort } from '$lib/frameleaf/library-session';
  import { nearestViewSize, VIEW_SIZES } from '$lib/frameleaf/library-view';
  import { menuName } from '$lib/frameleaf/menu-name';
  import '$lib/frameleaf/look2-search.css';
  import { MEDIA_TYPE_LABEL_KEYS } from '$lib/frameleaf/library-filters';
  import { modernEnrichment } from '$lib/frameleaf/search-enrichment';
  import { FOUND_IN_LABEL_KEYS, foundInChoices, showsTrouble } from '$lib/frameleaf/search-everywhere';
  import { loadResultFacets, searchLists } from '$lib/frameleaf/search-lists.svelte';
  import type { PaletteFacets } from '$lib/frameleaf/search-palette';
  import { foundInOf, lookIn, picksOf, searchLabels, withCondition } from '$lib/frameleaf/search-picks';
  import { labelOptions, pickItems, searchWordsIn, type PickItem } from '$lib/frameleaf/search-words';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { locale } from '$lib/stores/preferences.store';
  import {
    AssetTypeEnum,
    SearchFacetField,
    type SearchFilter,
    type SearchHistogramBucketDto,
    type SearchMatchKindResultDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAccountMultipleOutline,
    mdiCalendarRange,
    mdiCheck,
    mdiDotsHorizontal,
    mdiEyeOffOutline,
    mdiEyeOutline,
    mdiFilterOutline,
    mdiFolderSearchOutline,
    mdiHeart,
    mdiHeartOutline,
    mdiInformationOutline,
    mdiMapMarker,
    mdiPlayBoxOutline,
    mdiSort,
    mdiTuneVariant,
  } from '@mdi/js';
  import { onDestroy } from 'svelte';
  import { t } from '$lib/frameleaf/american';

  type Props = {
    query: DiscoveryQuery;
    everyday: boolean;
    /** The search has words, so Found In applies and filters alone cannot be counted. */
    words: boolean;
    kinds: readonly SearchMatchKindResultDto[];
    /** How many were found; null until that is known. */
    count: { total: number; capped: boolean } | null;
    /** Items the page holds now, for Select all and Slideshow. */
    loaded: number;
    sorts?: readonly LibrarySort[];
    sort: LibrarySort;
    onSort: (sort: LibrarySort) => void;
    layout: LibraryLayout | 'list';
    onLayout: (layout: LibraryLayout | 'list') => void;
    selecting: boolean;
    onSelecting: (selecting: boolean) => void;
    onSelectAll: () => void;
    onSlideshow: () => void;
    /** Undefined where there is no room for the information panel. */
    inspector?: boolean;
    onInspector: () => void;
    /** Absent where a search cannot be saved: spoken words. */
    onSave?: () => void;
    filtersOpen: boolean;
    onFilters: (section?: DiscoveryFilterSection) => void;
    onQuery: (query: DiscoveryQuery) => void;
  };

  /**
   * What stands above 2.0's search results (FL-2484, prototype `everydayResults` and `advancedBar`): how many
   * there are, one row of tools, Everyday's few filters, and where the words were found.
   */
  let {
    query: given,
    everyday,
    words: hasWords,
    kinds,
    count,
    loaded,
    sorts,
    sort,
    onSort,
    layout,
    onLayout,
    selecting,
    onSelecting,
    onSelectAll,
    onSlideshow,
    inspector,
    onInspector,
    onSave,
    filtersOpen,
    onFilters,
    onQuery,
  }: Props = $props();

  const query = $derived(modernEnrichment(given));
  const filter = $derived(query.filter);
  const foundIn = $derived(foundInOf(query));
  const words = $derived(searchWordsIn($t, $locale));
  const options = $derived(searchLists.options);
  const names = $derived(labelOptions($t, $locale, options, searchLists.facets));
  const labels = $derived(searchLabels($t, query, names));
  const filterCount = $derived(labels.filter(({ field }) => field).length);
  const choices = $derived(foundInChoices(kinds, foundIn));
  const everything = $derived(foundIn === 'all' ? count : null);
  const trouble = $derived(showsTrouble(kinds));
  $effect(() => searchLists.ensure());

  /* ---- Everyday's filters: counted when one is opened ---- */

  let facets = $state.raw<PaletteFacets>({});
  let months = $state.raw<SearchHistogramBucketDto[]>([]);
  let opened = $state<Record<string, boolean>>({});
  let generation = $state(0);
  /** Only what the open menu lists is counted. */
  const MENU_FACETS: Record<string, SearchFacetField> = {
    people: SearchFacetField.People,
    places: SearchFacetField.City,
    media: SearchFacetField.Type,
  };
  const wanted = $derived(
    Object.keys(opened)
      .filter((id) => opened[id])
      .join(' '),
  );
  const includeArchived = $derived(authManager.authenticated && !!authManager.preferences.search?.includeArchived);
  $effect(() => {
    void generation;
    if (!wanted) {
      return;
    }
    const ids = wanted.split(' ');
    const controller = new AbortController();
    loadResultFacets(query, includeArchived, controller.signal, {
      fields: ids.flatMap((id) => MENU_FACETS[id] ?? []),
      dates: ids.includes('date'),
    })
      .then((result) => {
        if (!controller.signal.aborted) {
          ({ facets, months } = result);
        }
      })
      .catch(() => {
        // The lists stay, without counts.
      });
    return () => controller.abort();
  });
  onDestroy(
    onLibraryAccessChange(() => {
      facets = {};
      months = [];
      generation += 1;
    }),
  );

  const onFilter = (next: SearchFilter) => onQuery({ ...query, filter: next });
  const items = (field: string, facet: SearchFacetField, known?: PickItem[]) =>
    pickItems($t, { field, counted: facets[facet], showCounts: !hasWords, filter, known, names });
  const MENUS = $derived([
    {
      id: 'people' as const,
      label: $t('people'),
      icon: mdiAccountMultipleOutline,
      field: 'personIds',
      together: true,
      items: items(
        'personIds',
        SearchFacetField.People,
        options.people.filter(({ name }) => name).map((person) => ({ value: person.id, label: person.name, person })),
      ),
    },
    {
      id: 'places' as const,
      label: $t('places'),
      icon: mdiMapMarker,
      field: 'city',
      items: items(
        'city',
        SearchFacetField.City,
        options.cities.map((value) => ({ value, label: value })),
      ),
    },
    { id: 'date' as const, label: $t('date'), icon: mdiCalendarRange, field: 'localDateTime' },
    {
      id: 'media' as const,
      label: $t('type'),
      icon: mdiPlayBoxOutline,
      field: 'type',
      items: items(
        'type',
        SearchFacetField.Type,
        [AssetTypeEnum.Image, AssetTypeEnum.Video].map((value) => ({ value, label: $t(MEDIA_TYPE_LABEL_KEYS[value]) })),
      ),
    },
  ]);
  const chosen = (field: string) =>
    field === 'localDateTime'
      ? Number(!!filter.localDateTime || !!filter.takenAt)
      : Object.values(picksOf(filter, field)).flat().length;
  const favorite = $derived(filter.isFavorite?.eq === true);

  const amount = (found: { total: number; capped: boolean }) =>
    $t('frameleaf_search_results_count', { values: { count: found.total, more: found.capped ? 'yes' : 'no' } });
  const title = $derived(count ? (count.total > 0 ? amount(count) : $t('frameleaf_search2_nothing_found')) : '');
  const number = (value: number, capped = false) => `${value.toLocaleString($locale)}${capped ? '+' : ''}`;
</script>

{#snippet sortControl()}
  {#if sorts}
    <label class="fl2-tool fl2-sort" title={$t('frameleaf_library_sort')}>
      <Icon icon={mdiSort} size="18" aria-hidden />
      <select
        aria-label={$t('frameleaf_library_sort')}
        value={sort}
        onchange={(event) => onSort(event.currentTarget.value as LibrarySort)}
      >
        {#each SORT_OPTIONS.filter(({ value }) => sorts?.includes(value)) as option (option.value)}
          <option value={option.value}>{$t(option.label)}</option>
        {/each}
      </select>
    </label>
  {/if}
{/snippet}

<header class="frameleaf fl2-results" class:is-everyday={everyday} data-testid="search-results-head">
  <!-- On a phone the box is behind the search button, so what is searched for stands here. -->
  <div class="fl2-phone-labels"><SearchLabels {labels} people={options.people} {onQuery} /></div>
  <div class="fl2-library-row">
    <div class="fl2-bar-title"><h1 aria-live="polite" data-testid="search-count">{title}</h1></div>
    {#if !everyday}<LayoutIcons current={layout} onChoose={onLayout} />{/if}
    <div class="fl2-tools">
      {#if !everyday}
        <button
          type="button"
          class="fl2-tool fl-control"
          class:is-on={filtersOpen || filterCount > 0}
          aria-expanded={filtersOpen}
          aria-label={filterCount > 0
            ? `${$t('filter')}, ${$t('frameleaf_library_filters_active', { values: { count: filterCount } })}`
            : $t('filter')}
          onclick={() => onFilters()}
        >
          <Icon icon={mdiFilterOutline} size="18" aria-hidden />
          <span class="fl2-tool-label">{$t('filter')}</span>
          {#if filterCount > 0}<span class="fl2-count" aria-hidden="true">{filterCount}</span>{/if}
        </button>
      {/if}
      {@render sortControl()}
      {#if everyday}
        <button
          type="button"
          class="fl2-tool fl-control"
          class:is-on={selecting}
          aria-pressed={selecting}
          disabled={loaded === 0 && !selecting}
          onclick={() => onSelecting(!selecting)}
        >
          <Icon icon={mdiCheck} size="18" aria-hidden />
          <span class="fl2-tool-label">{$t(selecting ? 'done' : 'select')}</span>
        </button>
      {/if}
      {#if query.mode !== 'speech' && (everyday || layout !== 'list')}
        <BarPopover label={$t('frameleaf_library_view')} icon={mdiEyeOutline}>
          {#if layout !== 'list'}
            <div class="fl2-view-row">
              <span id="fl2-results-size">{$menuName('size')}</span>
              <div class="fl-view-segmented" role="group" aria-labelledby="fl2-results-size">
                {#each VIEW_SIZES as entry (entry.id)}
                  <button
                    type="button"
                    aria-pressed={nearestViewSize(libraryGridPreferences.thumbnailSize) === entry.id}
                    onclick={() => (libraryGridPreferences.thumbnailSize = entry.size)}
                  >
                    {$t(`frameleaf_library_view_size_${entry.id}`)}
                  </button>
                {/each}
              </div>
            </div>
          {/if}
          {#if everyday}
            <div class="fl2-view-row">
              <span id="fl2-results-as">{$menuName('frameleaf_library_show_as')}</span>
              <div class="fl-view-segmented" role="group" aria-labelledby="fl2-results-as">
                <button type="button" aria-pressed={layout !== 'list'} onclick={() => onLayout('timeline')}>
                  {$t('photos')}
                </button>
                <button type="button" aria-pressed={layout === 'list'} onclick={() => onLayout('list')}>
                  {$t('list')}
                </button>
              </div>
            </div>
          {/if}
        </BarPopover>
      {/if}
      {#if onSave}
        <button
          type="button"
          class="fl2-tool fl-control fl2-save-search"
          aria-label={$t('frameleaf_search_save_search')}
          title={$t('frameleaf_search_save_search')}
          onclick={onSave}
        >
          <Icon icon={mdiFolderSearchOutline} size="18" aria-hidden />
          <span class="fl2-tool-label">{$t('frameleaf_search_save_search')}</span>
        </button>
      {/if}
      {#if !everyday && inspector !== undefined}
        <button
          type="button"
          class="fl2-tool fl-control"
          class:is-on={inspector}
          aria-pressed={inspector}
          aria-label={$t('frameleaf_library_information_panel')}
          title={$t('frameleaf_library_information_panel')}
          onclick={onInspector}
        >
          <Icon icon={mdiInformationOutline} size="18" aria-hidden />
        </button>
      {/if}
      <span class="fl-slot fl-slot-more fl-slot-more-menu">
        <Menu label={$t('frameleaf_library_more_actions')} align="end">
          {#snippet trigger()}<Icon icon={mdiDotsHorizontal} size="18" aria-hidden />{/snippet}
          <MenuItem disabled={loaded === 0} onSelect={onSelectAll}>
            {$t('frameleaf_library_select_all_matching_count', { values: { count: loaded } })}
          </MenuItem>
          <MenuItem disabled={loaded === 0} onSelect={onSlideshow}>{$t('slideshow')}</MenuItem>
        </Menu>
      </span>
    </div>
  </div>
  {#if everyday}
    <div class="fl2-facets" role="toolbar" aria-label={$t('filter')}>
      {#each MENUS as menu (menu.id)}
        <BarPopover
          bind:open={() => opened[menu.id] ?? false, (value) => (opened = { ...opened, [menu.id]: value })}
          label={menu.label}
          icon={menu.icon}
          count={chosen(menu.field)}
        >
          {#if menu.items}
            <SearchPickList field={menu.field} items={menu.items} together={menu.together} {filter} {onFilter} />
          {:else}
            <SearchDateList {months} showCounts={!hasWords} {words} {filter} {onFilter} />
          {/if}
          <button
            type="button"
            class="fl2-more-filters"
            onclick={() => {
              opened = {};
              onFilters(menu.id);
            }}
          >
            {$t('frameleaf_search2_more_filters')}
          </button>
        </BarPopover>
      {/each}
      <button
        type="button"
        class="fl2-tool fl-control"
        class:is-on={favorite}
        aria-pressed={favorite}
        aria-label={$t('favorites')}
        onclick={() => onFilter(withCondition(filter, 'isFavorite', favorite ? null : { eq: true }))}
      >
        <Icon icon={favorite ? mdiHeart : mdiHeartOutline} size="18" aria-hidden />
        <span class="fl2-tool-label">{$t('favorites')}</span>
      </button>
      <button
        type="button"
        class="fl2-tool fl-control"
        class:is-on={filtersOpen}
        aria-expanded={filtersOpen}
        aria-label={$t('frameleaf_search2_all_filters')}
        onclick={() => onFilters()}
      >
        <Icon icon={mdiTuneVariant} size="18" aria-hidden />
        <span class="fl2-tool-label">{$t('frameleaf_search2_all_filters')}</span>
      </button>
    </div>
  {/if}
  {#if hasWords && (choices.length > 0 || trouble)}
    <div class="fl2-found">
      {#if choices.length > 0}
        <div class="fl2-sources" role="group" aria-label={$t('frameleaf_search2_found_in')}>
          <span>{$t('frameleaf_search2_found_in')}</span>
          {#each [{ kind: 'all' as DiscoveryFoundIn, count: everything?.total, capped: !!everything?.capped }, ...choices] as choice (choice.kind)}
            <button
              type="button"
              aria-pressed={foundIn === choice.kind}
              onclick={() => onQuery(lookIn(query, choice.kind))}
            >
              {$t(FOUND_IN_LABEL_KEYS[choice.kind])}
              {#if choice.count !== undefined}<small>{number(choice.count, choice.capped)}</small>{/if}
            </button>
          {/each}
        </div>
      {/if}
      {#if trouble}
        <p class="fl2-quiet" role="note" data-testid="search-meaning-off">
          <Icon icon={mdiEyeOffOutline} size="16" aria-hidden />
          <span>
            {$t(trouble === 'off' ? 'frameleaf_search_meaning_off' : 'frameleaf_search2_shows_unavailable')}
          </span>
          {#if trouble === 'off' && authManager.authenticated && authManager.user.isAdmin}
            <a class="fl2-link" href={commandCenterUrl('intelligence', 'smart-search')}>
              {$t('frameleaf_cp_model_row_search_open')}
            </a>
          {/if}
        </p>
      {/if}
    </div>
  {/if}
</header>
