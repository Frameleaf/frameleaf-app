<script lang="ts">
  /**
   * The results toolbar: the result count, the one Filter control, Slideshow, the information-panel
   * toggle, Sort, Grid/List and "More library actions". Where the photo area is wide enough the host
   * draws the layout switch and the timeline grouping at its start (`start`, FL-1391 B1).
   *
   * Ported from the results toolbar in `design/frameleaf/template/src/App.jsx` (`.results-toolbar`,
   * `.active-filter-bar`). The September 22, 2026 revision replaced the in-page search filter row
   * with this: one Filter control carrying a badge while filters are active, a separate chevron
   * ("Choose a filter") whose menu deep-links into a section of the filter panel, and chips that
   * appear only while a filter is active and never restate the destination the results are already
   * shown under. A chip's label opens the panel at its own section, and "Clear all" clears the
   * search text and every filter.
   *
   * The panel itself is not drawn here. A library page docks the template's Filters panel beside its
   * photos (LIB-P1, `LibraryFilterPanel`) through `onOpenFilterPanel`; without a host panel the
   * search palette's Advanced view opens at the chosen section (`requestFilterPanel`).
   */
  import FilterChip from '$lib/components/frameleaf/FilterChip.svelte';
  import IconButton from '$lib/components/frameleaf/IconButton.svelte';
  import Menu from '$lib/components/frameleaf/Menu.svelte';
  import LibraryViewMenu from '$lib/components/frameleaf/LibraryViewMenu.svelte';
  import { SORT_OPTIONS } from '$lib/components/frameleaf/results-sort';
  import type { DiscoveryFilterSection } from '$lib/components/discovery/query';
  import { activeFilterFields, withoutDiscoveryFilters } from '$lib/components/discovery/query';
  import { pop } from '$lib/frameleaf/motion';
  import { onLibraryAccessChange } from '$lib/frameleaf/library-access';
  import { resolveEntityName } from '$lib/frameleaf/filter-entity-names';
  import { describeFilterFields, filterFieldEntityIds } from '$lib/frameleaf/library-filters';
  import { libraryGridPreferences } from '$lib/frameleaf/library-grid-preferences.svelte';
  import type { LibraryViewMenuOptions } from '$lib/frameleaf/library-view';
  import type { LibrarySessionStore } from '$lib/frameleaf/library-session.svelte';
  import { menuName } from '$lib/frameleaf/menu-name';
  import { look } from '$lib/frameleaf/look.svelte';
  import type { LibraryGrouping, LibrarySort } from '$lib/frameleaf/library-session';
  import {
    FILTER_PANEL_STATE_EVENT,
    requestFilterPanel,
    requestFilterPanelClose,
    type FilterPanelState,
  } from '$lib/frameleaf/search-shortcuts';
  import { getPerson, type PersonResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAccountMultipleOutline,
    mdiCalendarRange,
    mdiCheck,
    mdiChevronDown,
    mdiChevronRight,
    mdiDotsHorizontal,
    mdiEyeOutline,
    mdiFilterOutline,
    mdiFormatListBulleted,
    mdiInformationOutline,
    mdiMagnify,
    mdiMapMarker,
    mdiPlayBoxOutline,
    mdiPlayOutline,
    mdiSort,
    mdiTagOutline,
    mdiTuneVariant,
    mdiViewGridOutline,
  } from '@mdi/js';
  import { onDestroy } from 'svelte';
  import type { Translations } from 'svelte-i18n';
  import { t } from '$lib/frameleaf/american';

  type Props = {
    session: LibrarySessionStore;
    /** Open the filter panel at a section. Without it the search palette's Advanced view opens. */
    onOpenFilterPanel?: (section: DiscoveryFilterSection) => void;
    /** A host's own filter panel is open; Filter then closes it (prototype Filter toggles the panel). */
    filterPanelOpen?: boolean;
    onCloseFilterPanel?: () => void;
    /** The number of results, or null while it is not known (prototype `.result-count`). */
    count?: number | null;
    /** Start the slideshow over these results. Without it, no Slideshow control is drawn. */
    onSlideshow?: () => void;
    /** Whether the information panel is shown; undefined draws no toggle. */
    inspectorOpen?: boolean;
    onToggleInspector?: () => void;
    /** The library's View menu (FL-1398); without it the menu holds the information panel switch alone. */
    viewMenu?: LibraryViewMenuOptions;
    /**
     * The sorts this view's source can apply. The toolbar lists the prototype's five; the ones the
     * source cannot order by are shown but not offered. Undefined draws no Sort control.
     */
    sorts?: readonly LibrarySort[];
    /**
     * The sort shown and a handler for a new one, where the page keeps its own (an album's personal
     * viewing sort, FL-31); by default the session's sort.
     */
    sort?: LibrarySort;
    onSortChange?: (sort: LibrarySort) => void;
    /**
     * Conditions the page's grid does not apply (and `text` for a search it cannot run). They get no
     * chip and no count here: a library page shows only what narrows its grid (review M3).
     */
    unappliedFields?: readonly string[];
    /**
     * How many things narrow the results, where the host keeps its own query rather than the
     * session's (the search results page): the Filter badge shows it in place of the session's count.
     */
    activeCount?: number;
    /** Grid or List (prototype "Grid view" / "List view"), in every layout (LIB-P7); undefined draws neither. */
    view?: 'grid' | 'list';
    onViewChange?: (view: 'grid' | 'list') => void;
    /** Open the "More library actions" dialog (the search page's sheet). */
    onMoreActions?: () => void;
    /**
     * The items of the "More library actions" menu (FL-1870): given these, "…" opens a popover menu
     * like the row's other controls instead of asking the host for a dialog.
     */
    moreMenu?: import('svelte').Snippet;
    /** Extra controls (Work's file-name toggle, a page's own) supplied by the host. */
    children?: import('svelte').Snippet;
    /**
     * A page's own choices that narrow what is shown, drawn after the count at the start of the row
     * (the Locked view's reasons, LIB-P2).
     */
    leading?: import('svelte').Snippet;
    /** The layout tabs and the timeline grouping, at the start of the row (FL-1391 B1, App.jsx `has-layout-tabs`). */
    start?: import('svelte').Snippet;
    /** The host shows the count elsewhere (the floating bar), so here it is for screen readers only. */
    countElsewhere?: boolean;
    /** Frameleaf 2.0's row for a library page (FL-2482). Without it the row is the classic one in either look. */
    look2?: {
      view: 'everyday' | 'advanced';
      /** What goes into Filter: the Quick Filters and saved searches. */
      quickFilters?: import('svelte').Snippet;
      /** Everyday's Select, for picking photos with one press each. */
      selecting?: boolean;
      onSelectingChange?: (selecting: boolean) => void;
      /** The Timeline's grouping, offered in View where the row has no room for it. */
      grouping?: LibraryGrouping;
      onGroupingChange?: (grouping: LibraryGrouping) => void;
    };
  };

  let {
    session,
    onOpenFilterPanel,
    filterPanelOpen,
    onCloseFilterPanel,
    count = null,
    onSlideshow,
    inspectorOpen,
    onToggleInspector,
    viewMenu,
    sorts,
    sort,
    onSortChange,
    unappliedFields = [],
    activeCount,
    view,
    onViewChange,
    onMoreActions,
    moreMenu,
    children,
    leading,
    start,
    countElsewhere = false,
    look2,
  }: Props = $props();

  /** The prototype's "Choose a filter" menu, in its order (`App.jsx`); Pets live under All filters. */
  const MENU_SECTIONS: DiscoveryFilterSection[] = ['people', 'date', 'places', 'media', 'tags', 'all'];
  const SECTION_LABELS: Record<DiscoveryFilterSection, Translations> = {
    people: 'people',
    pets: 'frameleaf_pets_title',
    date: 'date',
    places: 'places',
    media: 'media',
    tags: 'tags',
    all: 'frameleaf_library_filter_section_all',
  };
  // Prototype filter menu icons (`App.jsx` "Choose a filter").
  const SECTION_ICONS: Record<DiscoveryFilterSection, string> = {
    people: mdiAccountMultipleOutline,
    pets: mdiAccountMultipleOutline,
    date: mdiCalendarRange,
    places: mdiMapMarker,
    media: mdiPlayBoxOutline,
    tags: mdiTagOutline,
    all: mdiTuneVariant,
  };

  let menuOpen = $state(false);
  let filterControl = $state<HTMLDivElement>();
  let menuButton = $state<HTMLButtonElement>();
  let menu = $state<HTMLUListElement>();

  const text = $derived(unappliedFields.includes('text') ? '' : session.query.text.trim());
  const appliedFields = $derived(session.chipFields.filter((field) => !unappliedFields.includes(field)));
  /** The badge counts the search text as one more thing the results are narrowed by (prototype). */
  const filterCount = $derived(
    activeCount ??
      activeFilterFields(session.query).filter((field) => !unappliedFields.includes(field)).length + (text ? 1 : 0),
  );
  const activeSections = $derived(
    new Set(
      activeFilterFields(session.query)
        .filter((field) => !unappliedFields.includes(field))
        .map((field) => session.sectionForField(field)),
    ),
  );
  const chips = $derived(describeFilterFields(session.query, appliedFields));

  /**
   * FL-29: a people chip carries the person's real face (`App.jsx` chips, `SearchChip` in the palette),
   * with private-evidence handling. Only a single named, visible person is drawn, read through the
   * authorized person endpoint (a person the session may not see answers 403 and draws nothing); a
   * hidden person, a face whose thumbnail stops loading, and every face after a lock, a PIN reset or
   * an account change are dropped at once and never drawn from an earlier answer.
   */
  let chipFaces = $state<Record<string, PersonResponseDto | null>>({});
  const asked = new Set<string>();
  let faceGeneration = 0;
  const chipPersonId = (field: string) => {
    const ids = field === 'personIds' ? filterFieldEntityIds(session.query, field) : null;
    return ids?.length === 1 ? ids[0] : null;
  };
  $effect(() => {
    const id = chips.some((chip) => chip.field === 'personIds' && !chip.negated) ? chipPersonId('personIds') : null;
    if (!id || asked.has(id)) {
      return;
    }
    asked.add(id);
    const generation = faceGeneration;
    void getPerson({ id })
      .then((person) => {
        if (generation === faceGeneration && !person.isHidden) {
          chipFaces = { ...chipFaces, [id]: person };
        }
      })
      .catch(() => {
        // Not readable to this session: the chip keeps its name only.
      });
  });
  const faceFor = (chip: (typeof chips)[number]) => {
    const id = chip.field === 'personIds' && !chip.negated ? chipPersonId(chip.field) : null;
    return id ? (chipFaces[id] ?? undefined) : undefined;
  };
  const dropFace = (chip: (typeof chips)[number]) => {
    const id = chipPersonId(chip.field);
    if (id) {
      chipFaces = { ...chipFaces, [id]: null };
    }
  };
  /** A pet chip names the one pet it narrows by ("Pet: Max"), as a people chip shows its person. */
  let chipPetNames = $state<Record<string, string | null>>({});
  const chipPetId = (chip: (typeof chips)[number]) => {
    const ids = chip.field === 'petIds' && !chip.negated ? filterFieldEntityIds(session.query, chip.field) : null;
    return ids?.length === 1 ? ids[0] : null;
  };
  $effect(() => {
    const chip = chips.find((chip) => chip.field === 'petIds');
    const id = chip ? chipPetId(chip) : null;
    if (!id || asked.has(id)) {
      return;
    }
    asked.add(id);
    const generation = faceGeneration;
    void resolveEntityName('pet', id).then((name) => {
      if (generation === faceGeneration) {
        chipPetNames = { ...chipPetNames, [id]: name };
      }
    });
  });
  onDestroy(
    onLibraryAccessChange(() => {
      faceGeneration++;
      asked.clear();
      chipFaces = {};
      chipPetNames = {};
    }),
  );

  /** FL-707 item 10, FL-1398: the View menu. */
  const showInspectorSwitch = $derived(inspectorOpen !== undefined && !!onToggleInspector);
  let viewMenuOpen = $state(false);
  let viewControl = $state<HTMLElement>();
  let viewButton = $state<HTMLButtonElement>();
  let viewMenuElement = $state<HTMLElement>();
  /** Phones: the full menu is a sheet at the library root (the frosted toolbar would trap it). */
  const viewSheetRoot = $derived(
    viewMenuOpen && viewMenu && libraryGridPreferences.phone
      ? (viewControl?.closest<HTMLElement>('.fl-library') ?? null)
      : null,
  );
  const inViewMenu = (node: EventTarget | null) =>
    node instanceof Node && (!!viewControl?.contains(node) || !!viewMenuElement?.contains(node));
  const closeViewMenu = (focus = true) => {
    viewMenuOpen = false;
    if (focus) {
      viewButton?.focus();
    }
  };
  /* Escape belongs to the open menu (not the library's clear-selection); Tab out of it closes it. */
  const onViewKeydown = (event: KeyboardEvent) => {
    if (viewMenuOpen && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeViewMenu();
    }
  };
  /*
   * Only focus that goes somewhere else closes it: a switch or a page change inside keeps it open.
   * FL-2250: a press on a row's words (not on its switch) focuses no control, so the browser hands
   * focus to the nearest focusable container, the timeline's scroll area, which holds the menu. That
   * is not leaving the menu; closing on it dropped the row's click before it reached the switch.
   * Tab never lands on such a container, and a press outside closes the menu on its own.
   */
  const onViewFocusOut = (event: FocusEvent) => {
    const next = event.relatedTarget;
    if (!viewMenuOpen || !next || inViewMenu(next)) {
      return;
    }
    if (next instanceof Node && event.target instanceof Node && next.contains(event.target)) {
      return;
    }
    closeViewMenu(false);
  };
  $effect(() => {
    if (!viewMenuOpen) {
      return;
    }
    viewMenuElement?.querySelector<HTMLElement>('input, button')?.focus();
    // Where the menu starts, so it can stop short of the window's edge and scroll instead.
    viewControl?.style.setProperty('--fl-view-top', `${Math.round(viewControl.getBoundingClientRect().bottom)}px`);
    const onPointerDown = (event: PointerEvent) => {
      if (!inViewMenu(event.target)) {
        closeViewMenu(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  });

  const closeMenu = (focus = true) => {
    menuOpen = false;
    if (focus) {
      menuButton?.focus();
    }
  };

  /** Whether the search palette's filters, opened from here, are showing. */
  let paletteFiltersOpen = $state(false);
  $effect(() => {
    const onState = (event: Event) => {
      paletteFiltersOpen = !!(event as CustomEvent<FilterPanelState>).detail?.open;
    };
    addEventListener(FILTER_PANEL_STATE_EVENT, onState);
    return () => removeEventListener(FILTER_PANEL_STATE_EVENT, onState);
  });
  const filterOpen = $derived(filterPanelOpen ?? paletteFiltersOpen);

  /** Prototype Filter: `panel === "filters" ? setPanel(null) : openFilters(filterSection || "people")`. */
  const toggleFilters = () => {
    if (!filterOpen) {
      openFilters(session.filterSection ?? 'people');
      return;
    }
    if (onCloseFilterPanel) {
      onCloseFilterPanel();
    } else {
      requestFilterPanelClose();
    }
  };

  /** Prototype `openFilters`: remember the section and open the panel there. */
  const openFilters = (section: DiscoveryFilterSection) => {
    session.openFilterSection(section);
    if (onOpenFilterPanel) {
      onOpenFilterPanel(section);
    } else {
      requestFilterPanel(section);
    }
  };

  const chooseSection = (section: DiscoveryFilterSection) => {
    closeMenu(false);
    openFilters(section);
  };

  const chipLabel = (chip: (typeof chips)[number]) => {
    const petId = chipPetId(chip);
    const petName = petId ? chipPetNames[petId] : null;
    if (petName) {
      return $t('frameleaf_library_filter_pet', { values: { name: petName } });
    }
    if (chip.detailOnly && chip.detailText) {
      return $t(chip.detailText.key, { values: chip.detailText.values });
    }
    const name = $t(chip.labelKey);
    const base = chip.negated ? $t('frameleaf_library_filter_not', { values: { name } }) : name;
    if (chip.count > 1) {
      return `${base} (${chip.count})`;
    }
    const detail = chip.detailText ? $t(chip.detailText.key, { values: chip.detailText.values }) : chip.detail;
    return detail ? `${base}: ${detail}` : base;
  };

  /** Prototype "Clear all": the search text and every filter. */
  const clearAll = () => session.setQuery({ ...withoutDiscoveryFilters(session.query), text: '' });

  const onSort = (event: Event & { currentTarget: HTMLSelectElement }) => {
    const value = event.currentTarget.value as LibrarySort;
    if (onSortChange) {
      onSortChange(value);
    } else {
      session.patchView({ sort: value });
    }
  };

  /** 2.0's row (FL-2482), once its pieces are loaded. Everyday keeps sorting and filtering in View. */
  const pieces = $derived(look2 ? look.shell : undefined);
  const everyday = $derived(look2?.view === 'everyday');
  let popoverOpen = $state(false);
  const sortInMenu = $derived(everyday || libraryGridPreferences.phone);

  $effect(() => {
    if (!menuOpen) {
      return;
    }
    menu?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    // Prototype App.jsx: dismiss without intercepting the next control's pointer/click.
    const onPointerDown = (event: PointerEvent) => {
      if (!filterControl?.contains(event.target as Node)) {
        closeMenu(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  });

  const menuKeydown = (event: KeyboardEvent) => {
    const items = [...(menu?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])];
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    const focusAt = (next: number) => items[(next + items.length) % items.length]?.focus();
    switch (event.key) {
      case 'ArrowDown': {
        event.preventDefault();
        focusAt(index + 1);
        break;
      }
      case 'ArrowUp': {
        event.preventDefault();
        focusAt(index - 1);
        break;
      }
      case 'Tab': {
        closeMenu(false);
        break;
      }
    }
  };
</script>

<svelte:window
  onkeydown={(event) => {
    if (!menuOpen || event.key !== 'Escape') {
      return;
    }
    event.preventDefault();
    closeMenu();
  }}
/>

{#snippet chipList()}
  {#if text}
    <FilterChip
      icon={mdiMagnify}
      label={text}
      removeLabel={$t('frameleaf_library_remove_search_text')}
      onRemove={() => session.setQuery({ ...session.query, text: '' })}
    />
  {/if}
  {#each chips as chip (chip.field)}
    <FilterChip
      label={chipLabel(chip)}
      person={faceFor(chip)}
      onUnavailable={() => dropFace(chip)}
      removeLabel={$t('frameleaf_library_remove_filter', { values: { name: chipLabel(chip) } })}
      onOpen={() => openFilters(session.sectionForField(chip.field))}
      onRemove={() => session.removeFilter(chip.field)}
    />
  {/each}
{/snippet}

{#snippet clearButton()}
  <button type="button" class="fl-chips-clear" onclick={clearAll}>
    {$t('clear_all')}
  </button>
{/snippet}

{#snippet viewControls()}
  {#if showInspectorSwitch || viewMenu}
    <!--
      FL-707 item 10, FL-1398: a labelled "View" menu holding how the library looks. Thumbnail size
      stays in the floating bar (owner, 2026-10-30); the menu's Size presets set the same value.
    -->
    <span class="fl-slot fl-slot-info">
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <span class="fl-view" bind:this={viewControl} onkeydown={onViewKeydown} onfocusout={onViewFocusOut}>
        <button
          bind:this={viewButton}
          type="button"
          class="fl-tool fl-view-button fl-control"
          class:is-open={viewMenuOpen}
          aria-haspopup="true"
          aria-expanded={viewMenuOpen}
          title={$t('frameleaf_library_view_menu')}
          onclick={() => (viewMenuOpen = !viewMenuOpen)}
        >
          <Icon icon={mdiEyeOutline} size="16" aria-hidden />
          {$t('frameleaf_library_view')}
          <Icon icon={mdiChevronDown} size="16" aria-hidden />
        </button>
        {#if viewMenuOpen}
          <!-- Escape closes the menu and returns to View, as the filter menu does. -->
          <LibraryViewMenu
            bind:element={viewMenuElement}
            options={viewMenu}
            inspectorOpen={showInspectorSwitch ? inspectorOpen : undefined}
            {onToggleInspector}
            lead={pieces && viewMenu ? viewLead : undefined}
            sheetRoot={viewSheetRoot}
            onkeydown={viewSheetRoot ? onViewKeydown : undefined}
            onfocusout={viewSheetRoot ? onViewFocusOut : undefined}
          />
        {/if}
      </span>
    </span>
  {/if}
{/snippet}

{#snippet sortChoices()}
  {#each SORT_OPTIONS.filter((item) => item.value !== 'quality' || sorts?.includes('quality')) as option (option.value)}
    <!-- A sort this view's source cannot apply is listed, not offered. -->
    <option value={option.value} disabled={!sorts?.includes(option.value)}>{$t(option.label)}</option>
  {/each}
{/snippet}

{#snippet moreControl()}
  {#if moreMenu}
    <span class="fl-slot fl-slot-more fl-slot-more-menu">
      <Menu label={$t('frameleaf_library_more_actions')} align="end">
        {#snippet trigger()}
          <Icon icon={mdiDotsHorizontal} size="18" aria-hidden />
        {/snippet}
        {@render moreMenu()}
      </Menu>
    </span>
  {:else if onMoreActions}
    <span class="fl-slot fl-slot-more">
      <IconButton label={$t('frameleaf_library_more_actions')} onclick={onMoreActions}>
        <Icon icon={mdiDotsHorizontal} size="18" aria-hidden />
      </IconButton>
    </span>
  {/if}
{/snippet}

{#snippet viewLead()}
  {#if sortInMenu && sorts}
    <label class="fl2-view-row">
      <span>{$menuName('frameleaf_library_sort')}</span>
      <select value={sort ?? session.state.sort} onchange={onSort}>{@render sortChoices()}</select>
    </label>
  {/if}
  {#if everyday && view && onViewChange}
    <div class="fl2-view-row">
      <span id="fl2-show-as">{$menuName('frameleaf_library_show_as')}</span>
      <div class="fl-view-segmented" role="group" aria-labelledby="fl2-show-as">
        <button type="button" aria-pressed={view === 'grid'} onclick={() => onViewChange('grid')}>{$t('photos')}</button
        >
        <button type="button" aria-pressed={view === 'list'} onclick={() => onViewChange('list')}>{$t('list')}</button>
      </div>
    </div>
  {/if}
  {#if look2?.grouping && look2.onGroupingChange}
    <label class="fl2-view-row">
      <span>{$menuName('frameleaf_library_view_group_by')}</span>
      <select
        value={look2.grouping}
        onchange={(event) => look2?.onGroupingChange?.(event.currentTarget.value as LibraryGrouping)}
      >
        <option value="days">{$t('day')}</option>
        <option value="months">{$t('month')}</option>
        <option value="years">{$t('year')}</option>
        {#if !everyday}<option value="all">{$t('none')}</option>{/if}
      </select>
    </label>
  {/if}
  {#if everyday}
    <button
      type="button"
      class="fl2-view-row"
      onclick={() => {
        closeViewMenu(false);
        popoverOpen = true;
      }}
    >
      <span>{$menuName('frameleaf_library_filter_photos')}</span>
      <Icon icon={mdiChevronRight} size="18" aria-hidden />
    </button>
  {/if}
{/snippet}

{#if pieces}
  {@const Popover = pieces.BarPopover}
  <!-- One row above the photos. Its chips are inside Filter, whose count says something is on. -->
  <div class="fl2-library-row" class:is-everyday={everyday} data-testid="frameleaf-results-toolbar">
    {@render start?.()}
    {@render leading?.()}
    <div class="fl2-tools">
      {#if !everyday || filterCount > 0 || popoverOpen}
        <Popover
          bind:open={popoverOpen}
          label={$t('filter')}
          name={filterCount > 0
            ? `${$t('filter')}, ${$t('frameleaf_library_filters_active', { values: { count: filterCount } })}`
            : undefined}
          icon={mdiFilterOutline}
          count={filterCount}
        >
          {#if chips.length > 0 || text}
            <section data-testid="frameleaf-filter-chips">
              <h3>{$t('frameleaf_library_filters_on_now')}{@render clearButton()}</h3>
              <div class="fl2-chips">{@render chipList()}</div>
            </section>
          {/if}
          {@render look2?.quickFilters?.()}
          <section class="fl2-filter-by">
            <h3>{$t('frameleaf_library_filter_by')}</h3>
            {#each MENU_SECTIONS as section (section)}
              <button
                type="button"
                onclick={() => {
                  popoverOpen = false;
                  openFilters(section);
                }}
              >
                <Icon icon={SECTION_ICONS[section]} size="18" aria-hidden />
                <span>{$t(SECTION_LABELS[section])}</span>
                <Icon icon={activeSections.has(section) ? mdiCheck : mdiChevronRight} size="16" aria-hidden />
              </button>
            {/each}
          </section>
        </Popover>
      {/if}
      {#if !sortInMenu && sorts}
        <label class="fl2-tool fl2-sort" title={$t('frameleaf_library_sort')}>
          <Icon icon={mdiSort} size="18" aria-hidden />
          <select aria-label={$t('frameleaf_library_sort')} value={sort ?? session.state.sort} onchange={onSort}>
            {@render sortChoices()}
          </select>
        </label>
      {/if}
      {#if everyday && onSlideshow}
        <button
          type="button"
          class="fl2-tool fl2-slideshow fl-control"
          aria-label={$t('slideshow')}
          disabled={count === 0}
          onclick={onSlideshow}
        >
          <Icon icon={mdiPlayOutline} size="18" aria-hidden />
          <span class="fl2-tool-label">{$t('slideshow')}</span>
        </button>
      {/if}
      {#if everyday && look2?.onSelectingChange}
        <button
          type="button"
          class="fl2-tool fl-control"
          class:is-on={look2.selecting}
          aria-pressed={look2.selecting}
          aria-label={$t(look2.selecting ? 'done' : 'select')}
          onclick={() => look2?.onSelectingChange?.(!look2.selecting)}
        >
          <Icon icon={mdiCheck} size="18" aria-hidden />
          <span class="fl2-tool-label">{$t(look2.selecting ? 'done' : 'select')}</span>
        </button>
      {/if}
      {@render viewControls()}
      {#if !everyday && showInspectorSwitch}
        <button
          type="button"
          class="fl2-tool fl-control"
          class:is-on={inspectorOpen}
          aria-pressed={inspectorOpen}
          aria-label={$t('frameleaf_library_information_panel')}
          title={$t('frameleaf_library_information_panel')}
          onclick={onToggleInspector}
        >
          <Icon icon={mdiInformationOutline} size="18" aria-hidden />
        </button>
      {/if}
      {@render children?.()}
      {@render moreControl()}
    </div>
  </div>
{:else}
  <div class="fl-toolbar" data-testid="frameleaf-results-toolbar">
    {#if chips.length > 0 || text}
      <!-- Prototype `.active-filter-bar`: chips exist only while something narrows the results. -->
      <div class="fl-chips" data-testid="frameleaf-filter-chips">
        <div class="fl-chip-list">
          {@render chipList()}
        </div>
        {@render clearButton()}
      </div>
    {/if}

    <div class="fl-toolbar-row" class:fl-has-more={!!onMoreActions || !!moreMenu} class:fl-has-start={!!start}>
      {#if start}
        <div class="fl-toolbar-start">{@render start()}</div>
      {/if}
      {#if count !== null}
        <span
          class="fl-result-count"
          class:fl-sr={countElsewhere}
          aria-live="polite"
          data-testid="frameleaf-result-count"
        >
          {$t('items_count', { values: { count } })}
        </span>
      {/if}

      {#if leading}
        <div class="fl-toolbar-leading">{@render leading()}</div>
      {/if}

      <div class="fl-filter" bind:this={filterControl}>
        <button
          type="button"
          class="fl-filter-button fl-control"
          class:is-active={filterCount > 0}
          class:is-open={filterOpen}
          aria-expanded={filterOpen}
          onclick={toggleFilters}
        >
          <Icon icon={mdiTuneVariant} size="16" />
          {$t('filter')}
          {#if filterCount > 0}
            <span class="fl-filter-badge" aria-hidden="true">{filterCount}</span>
            <span class="fl-sr">{$t('frameleaf_library_filters_active', { values: { count: filterCount } })}</span>
          {/if}
        </button>
        <button
          type="button"
          class="fl-filter-more fl-control"
          bind:this={menuButton}
          aria-label={$t('frameleaf_library_choose_filter')}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onclick={() => (menuOpen = !menuOpen)}
        >
          <Icon icon={mdiChevronDown} size="16" />
        </button>

        {#if menuOpen}
          <ul
            class="fl-filter-menu fl-pop"
            role="menu"
            out:pop
            aria-label={$t('frameleaf_library_choose_filter')}
            bind:this={menu}
            onkeydown={menuKeydown}
          >
            {#each MENU_SECTIONS as section (section)}
              <li role="none">
                <button type="button" role="menuitem" onclick={() => chooseSection(section)}>
                  <Icon icon={SECTION_ICONS[section]} size="16" />
                  <span class="fl-filter-menu-label">{$t(SECTION_LABELS[section])}</span>
                  <span class="fl-filter-menu-mark" aria-hidden="true">
                    {#if activeSections.has(section)}
                      <Icon icon={mdiCheck} size="14" />
                    {/if}
                  </span>
                </button>
              </li>
            {/each}
          </ul>
        {/if}
      </div>

      {#if onSlideshow}
        <button
          type="button"
          class="fl-tool fl-control"
          title={$t('slideshow')}
          disabled={count === 0}
          onclick={onSlideshow}
        >
          <Icon icon={mdiPlayBoxOutline} size="16" />
          {$t('slideshow')}
        </button>
      {/if}

      {@render viewControls()}

      {#if sorts}
        <label class="fl-sort">
          <Icon icon={mdiSort} size="16" aria-hidden />
          <select aria-label={$t('frameleaf_library_sort')} value={sort ?? session.state.sort} onchange={onSort}>
            {@render sortChoices()}
          </select>
        </label>
      {/if}

      {#if view && onViewChange}
        <span class="fl-slot fl-slot-view">
          <IconButton
            label={$t('frameleaf_library_grid_view')}
            pressed={view === 'grid'}
            onclick={() => onViewChange('grid')}
          >
            <Icon icon={mdiViewGridOutline} size="18" aria-hidden />
          </IconButton>
          <IconButton
            label={$t('frameleaf_library_list_view')}
            pressed={view === 'list'}
            onclick={() => onViewChange('list')}
          >
            <Icon icon={mdiFormatListBulleted} size="18" aria-hidden />
          </IconButton>
        </span>
      {/if}

      {#if children}
        <span class="fl-slot fl-slot-extra">{@render children()}</span>
      {/if}

      {@render moreControl()}
    </div>
  </div>
{/if}

<style>
  .fl-toolbar {
    display: grid;
    gap: var(--fl-space-3);
    /* The band spans the page (LIB-P4); its content sits in the page gutter, on the photos' edges. */
    padding: var(--fl-space-3) 0;
  }
  .fl-toolbar-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    /* Controls that wrap to a second line stay with the others at the end of the row. */
    justify-content: flex-end;
    gap: var(--fl-space-2);
  }
  /* Prototype `.result-count`: at the start of the row, the controls at its end. */
  .fl-result-count {
    margin-inline-end: auto;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  /*
   * FL-1391 B1 (review-1110.css `.has-layout-tabs`): the layout tabs, then the timeline grouping. The
   * first tab's text starts on the photos' edge, so its 15px of padding hangs into the gutter.
   */
  .fl-toolbar-start {
    display: flex;
    align-items: center;
    gap: var(--fl-space-5);
    margin-inline-start: calc(-1 * var(--fl-space-4));
  }
  /* With the count out of the row, Filter pushes the controls to its end. */
  .fl-has-start .fl-filter {
    margin-inline-start: auto;
  }
  /* Prototype `.filter-control`: the Filter button and its chevron read as one split control. */
  .fl-filter {
    position: relative;
    display: inline-flex;
    align-items: stretch;
  }
  .fl-filter-button,
  .fl-filter-more,
  .fl-tool {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    padding: 0 var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius);
    background: transparent;
    color: var(--fl-text);
    font-size: var(--fl-font-size);
  }
  .fl-filter-button {
    border-start-end-radius: 0;
    border-end-end-radius: 0;
  }
  .fl-filter-more {
    min-width: 30px;
    padding: 0 var(--fl-space-1);
    justify-content: center;
    border-inline-start: 0;
    border-start-start-radius: 0;
    border-end-start-radius: 0;
  }
  .fl-filter-button.is-active {
    border-color: var(--fl-accent);
  }
  /* Template `<Button active={panel === "filters"}>`: pressed while its panel is open. */
  .fl-filter-button.is-open {
    background: var(--fl-raised);
  }
  .fl-tool:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }
  .fl-filter-button:hover,
  .fl-filter-more:hover,
  .fl-tool:hover:not(:disabled) {
    background: var(--fl-raised);
  }
  .fl-filter-badge {
    display: inline-grid;
    place-items: center;
    min-width: 18px;
    height: 18px;
    padding: 0 var(--fl-space-2);
    border-radius: 999px;
    background: var(--fl-accent);
    color: var(--fl-accent-text);
    font-size: var(--fl-font-micro);
    font-weight: 600;
  }
  .fl-filter-menu {
    position: absolute;
    z-index: 5;
    inset-inline-start: 0;
    top: calc(100% + var(--fl-space-2));
    margin: 0;
    padding: var(--fl-space-2);
    list-style: none;
    min-width: 200px;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-panel-radius);
    background: var(--fl-panel);
    box-shadow: var(--fl-shadow-2);
  }
  .fl-filter-menu button {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    width: 100%;
    padding: 0 var(--fl-space-3);
    border: 0;
    border-radius: var(--fl-radius);
    background: transparent;
    color: var(--fl-text);
    text-align: start;
    font-size: var(--fl-font-size);
  }
  .fl-filter-menu button:hover,
  .fl-filter-menu button:focus-visible {
    background: var(--fl-raised);
  }
  .fl-filter-menu-label {
    flex: 1 1 auto;
  }
  .fl-filter-menu-mark {
    display: inline-grid;
    place-items: center;
    width: 14px;
    color: var(--fl-accent);
  }
  /* Prototype `label.sort`. */
  .fl-sort {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-1);
    /* The border is the label's, so the label is the control height and the select fills it. */
    min-height: var(--fl-control-height);
    padding-inline-start: var(--fl-space-3);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius);
    background: var(--fl-raised);
    color: var(--fl-muted);
  }
  /* FL-1391 S2: on the light theme the grey fill read as pressed beside the outlined buttons. */
  :global(:root:not(.dark)) .fl-sort {
    background: transparent;
  }
  .fl-sort select {
    align-self: stretch;
    min-height: 0;
    border: 0;
    padding: 0 var(--fl-space-1);
    background: transparent;
    color: var(--fl-text);
    font-size: var(--fl-font-small);
    width: auto;
  }
  @media (pointer: coarse) {
    .fl-sort {
      min-height: var(--fl-control-height-touch);
    }
  }
  /* Prototype `.active-filter-bar`. */
  .fl-chips {
    min-width: 0;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-3);
  }
  .fl-chip-list {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-2);
    min-width: 0;
  }
  .fl-chips-clear {
    flex-shrink: 0;
    /* Its text ends on the line of the last toolbar icon below it. */
    padding: 0 var(--fl-space-3);
    border: 0;
    background: transparent;
    color: var(--fl-accent);
    font-size: var(--fl-font-small);
    white-space: nowrap;
  }
  .fl-sr {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
  /*
   * A narrow library (the information panel open on a laptop): Slideshow is its icon, as it is on
   * phones, so the row of nine controls stays on one line at their full spacing.
   */
  @container fl-timeline (max-width: 860px) {
    .fl-tool {
      justify-content: center;
      min-width: var(--fl-control-height);
      padding: 0;
      font-size: 0;
      gap: 0;
    }
  }
  /* A page's own choices follow the count; the toolbar's controls stay at the end of the row. */
  .fl-result-count:has(+ .fl-toolbar-leading) {
    margin-inline-end: 0;
  }
  .fl-toolbar-leading {
    display: flex;
    min-width: 0;
    margin-inline-end: auto;
  }
  /* A slot only groups a control for the phone layout below; elsewhere its controls sit in the row. */
  .fl-slot {
    display: contents;
  }
  /*
   * Prototype `.button` / `.button.active` (styles.css): Grid, List and More are bordered like the
   * toolbar's other tools, and the current view is a neutral fill rather than the accent.
   */
  .fl-slot-view :global(.fl-control),
  .fl-slot-more :global(.fl-control) {
    border-color: var(--fl-border);
  }
  /* The menu's own trigger is the same square as the icon buttons beside it, and clear until hovered. */
  .fl-slot-more-menu :global(.menu-root > .fl-control) {
    min-width: var(--fl-control-height);
    padding: 0.375rem;
    background: transparent;
  }
  .fl-slot-more-menu :global(.menu-root > .fl-control:hover),
  .fl-slot-more-menu :global(.menu-root > .fl-control[aria-expanded='true']) {
    background: var(--fl-raised);
  }
  .fl-slot-view :global(.fl-control[aria-pressed='true']) {
    color: var(--fl-text);
    background: color-mix(in srgb, var(--fl-text) 12%, var(--fl-raised));
    border-color: color-mix(in srgb, var(--fl-text) 28%, var(--fl-border));
  }
  /* FL-707 item 10 (review-1030-library.css `.view-options`): View ▾ and its menu. */
  .fl-view {
    position: relative;
    display: inline-flex;
    align-items: stretch;
  }
  .fl-view-button {
    gap: var(--fl-space-2);
  }
  .fl-view-button.is-open {
    background: var(--fl-raised);
  }
  /*
   * Phones (UI review 2026-10-30 #7, review-1030-shell.css): the toolbar is one line, so the photos
   * start on the first screen. The count, Filter, View, Sort as its icon (the native picker still
   * opens over it) and "…", every control 36px tall and 8px apart. Slideshow and Grid / List are in
   * the "…" sheet, so neither is repeated here. A page's own choices take a line of their own.
   */
  @media (max-width: 700px) {
    .fl-toolbar-row {
      flex-wrap: wrap;
      justify-content: flex-start;
      gap: var(--fl-space-3) var(--fl-space-2);
    }
    .fl-result-count {
      flex: 1 1 0;
      min-width: 0;
      margin: 0;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .fl-toolbar-leading {
      order: 1;
      flex: 1 0 100%;
      margin: 0;
    }
    /* Only where the "…" sheet exists to take them over (LibraryView offers both there on phones). */
    .fl-has-more .fl-tool:not(.fl-view-button),
    .fl-has-more .fl-slot-view {
      display: none;
    }
    .fl-slot-info,
    .fl-slot-more,
    .fl-slot-extra {
      display: flex;
      gap: var(--fl-space-2);
    }
    /* Nothing of its own to show (Work's file-name toggle is not offered on phones): no empty box. */
    .fl-slot-extra:not(:has(> :global(:not(.fl-file-names-toggle)))) {
      display: none;
    }
    .fl-filter-button,
    .fl-filter-more,
    .fl-tool,
    .fl-sort,
    .fl-slot-info :global(button),
    .fl-slot-more :global(button:not([role^='menuitem'])),
    .fl-slot-extra :global(button) {
      height: 36px;
      min-height: 36px;
    }
    .fl-filter-button,
    .fl-slot-more :global(button:not([role^='menuitem'])) {
      justify-content: center;
      width: 36px;
      min-width: 36px;
      padding: 0;
      font-size: 0;
      gap: 0;
    }
    .fl-filter-button {
      position: relative;
      border-radius: var(--fl-radius);
      border-inline-end: 1px solid var(--fl-border);
    }
    .fl-filter-button .fl-filter-badge {
      position: absolute;
      top: -6px;
      inset-inline-end: -6px;
      font-size: var(--fl-font-micro);
    }
    .fl-filter-more {
      display: none;
    }
    /* View keeps its name on phones, as the prototype's does: the narrow-library rule above takes it. */
    .fl-view-button {
      gap: var(--fl-space-2);
      min-width: 0;
      padding: 0 var(--fl-space-3);
      font-size: var(--fl-font-size);
    }
    /* Sort is its icon; the select covers it, invisible, so a tap opens the native picker. */
    .fl-sort {
      position: relative;
      justify-content: center;
      width: 36px;
      padding: 0;
    }
    .fl-sort select {
      position: absolute;
      inset: 0;
      width: 100%;
      opacity: 0;
    }
  }
</style>
