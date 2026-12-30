<script module lang="ts">
  /** Which sections are open, kept while Frameleaf is open. */
  let keptOpen: Record<string, boolean> = { people: true, places: true };
</script>

<script lang="ts">
  import type { DiscoveryFilterSection, DiscoveryQuery } from '$lib/components/discovery/query';
  import { withoutDiscoveryFilters } from '$lib/components/discovery/query';
  import ColorFilter from '$lib/components/frameleaf/ColorFilter.svelte';
  import SearchDateList from '$lib/components/frameleaf/look2/SearchDateList.svelte';
  import SearchPickList from '$lib/components/frameleaf/look2/SearchPickList.svelte';
  import '$lib/frameleaf/look2-search.css';
  import { look } from '$lib/frameleaf/look.svelte';
  import {
    BOARD_SHAPE_LABEL_KEYS,
    boardShapeCondition,
    boardShapeOf,
    COLOR_PRESETS,
    colorNameValues,
    MINIMUM_WIDTHS,
    minimumWidthCondition,
    minimumWidthOf,
    ratingChoiceText,
    type BoardShape,
  } from '$lib/frameleaf/library-filters';
  import { MEDIA_KINDS } from '$lib/frameleaf/media-kinds';
  import { modernEnrichment } from '$lib/frameleaf/search-enrichment';
  import {
    albumCountAtLeast,
    albumCountConditionForValue,
    CUSTOM_CONDITION,
    equalityControlValue,
    MAX_ALBUM_COUNT_CONTROL,
    ratingConditionForValue,
    ratingControlValue,
  } from '$lib/frameleaf/search-filters';
  import type { FilterPanelOptions } from '$lib/frameleaf/search-options';
  import { fold, type PaletteFacets } from '$lib/frameleaf/search-palette';
  import { canPick, pickLabel, picksOf, searchLabels, withCondition } from '$lib/frameleaf/search-picks';
  import { labelOptions, pickItems, searchWordsIn, type PickItem } from '$lib/frameleaf/search-words';
  import { locale } from '$lib/stores/preferences.store';
  import {
    AssetTypeEnum,
    AssetVisibility,
    SearchDescriptionStatus,
    SearchFacetField,
    SearchSensitivity,
    type SearchFilter,
    type SearchHistogramBucketDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiChevronDown,
    mdiChevronUp,
    mdiClose,
    mdiCropLandscape,
    mdiCropPortrait,
    mdiCropSquare,
    mdiMagnify,
    mdiPanoramaHorizontalOutline,
    mdiStar,
    mdiStarOutline,
  } from '@mdi/js';
  import { tick, untrack } from 'svelte';
  import { t } from '$lib/frameleaf/american';

  type Props = {
    query: DiscoveryQuery;
    options: FilterPanelOptions;
    /** How many match now, per value. A field that is absent has not been counted. */
    facets: PaletteFacets;
    /** Photos per month, whatever date is picked. */
    months: SearchHistogramBucketDto[];
    /** The counts are of what is shown. They are not while words are searched for: filters alone are counted. */
    counted?: boolean;
    section: DiscoveryFilterSection;
    /** Already translated, e.g. "18 matching". */
    matchingLabel?: string;
    onChange: (query: DiscoveryQuery) => void;
    onClose: () => void;
    onSave: () => void;
    /** Which lists the open sections show, and whether one is the dates: what is worth counting. */
    onNeed?: (fields: SearchFacetField[], dates: boolean) => void;
  };

  /**
   * Every filter in one panel beside the photos (FL-2484, prototype `look2/AllFilters.jsx`). Sections fold
   * and say what is chosen in them, and the find box reaches every choice in every section. Everyday keeps
   * the technical ones under More. Every choice is an ordinary `SearchFilter` condition; one that these
   * controls cannot show says so and stays.
   */
  let {
    query: given,
    options,
    facets,
    months,
    counted = true,
    section: asked,
    matchingLabel,
    onChange,
    onClose,
    onSave,
    onNeed,
  }: Props = $props();

  const query = $derived(modernEnrichment(given));
  const filter = $derived(query.filter);
  const everyday = $derived(!look.isAdvanced);
  const words = $derived(searchWordsIn($t, $locale));

  const MORE: readonly string[] = ['size', 'camera', 'text', 'sensitivity', 'status'];
  const SECTION_OF: Partial<Record<DiscoveryFilterSection, string>> = { pets: 'people', all: 'people' };
  const section = $derived(SECTION_OF[asked] ?? asked);

  let panel = $state<HTMLElement>();
  let heading = $state<HTMLElement>();
  let typed = $state('');
  let open = $state<Record<string, boolean>>({ ...keptOpen });
  let more = $state(untrack(() => look.isAdvanced));
  const term = $derived(fold(typed.trim()));

  const setOpen = (id: string, value: boolean) => {
    open = { ...open, [id]: value };
    keptOpen = open;
  };

  // Opens the section that was asked for, and brings it to the top once it has unfolded.
  $effect(() => {
    const id = section;
    untrack(() => {
      setOpen(id, true);
      if (MORE.includes(id)) {
        more = true;
      }
      heading?.focus({ preventScroll: true });
    });
    if (id !== 'people') {
      void tick().then(() =>
        panel?.querySelector(`[data-section="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'start' }),
      );
    }
  });

  const onFilter = (next: SearchFilter) => onChange({ ...query, filter: next });
  const set = (field: string, condition: unknown) => onFilter(withCondition(filter, field, condition));

  const names = $derived(labelOptions($t, $locale, options, facets));

  const itemsOf = (field: string, facet: SearchFacetField, known?: PickItem[]) =>
    pickItems($t, { field, counted: facets[facet], showCounts: counted, filter, known, names });
  const plain = (values: string[]): PickItem[] => values.map((value) => ({ value, label: value }));
  const said = (field: string, values: string[]): PickItem[] =>
    values.map((value) => ({ value, label: pickLabel($t, field, value, names) }));

  type Part = {
    field: string;
    name?: string;
    /** What the find box looks through, besides a list's own items. */
    words?: string[];
    items?: PickItem[];
    facet?: SearchFacetField;
    together?: boolean;
    kind?: 'flag' | 'date' | 'length' | 'rating' | 'albumCount' | 'color' | 'shape' | 'width' | 'source';
  };
  const list = (field: string, facet: SearchFacetField, name?: string, known?: PickItem[], together = false): Part => ({
    field,
    name,
    items: itemsOf(field, facet, known),
    facet,
    together,
  });
  const flag = (field: string, name: string, ...also: string[]): Part => ({
    field,
    name,
    kind: 'flag',
    words: [name, ...also],
  });

  const hasSubtree = $derived(!!filter.albumSubtreeIds);
  let withInside = $state(untrack(() => !!given.filter.albumSubtreeIds));
  const inside = $derived(hasSubtree || (withInside && !filter.albumIds));
  const moveAlbums = (next: boolean) => {
    withInside = next;
    const chosen = filter.albumIds ?? filter.albumSubtreeIds;
    const rest = { ...filter };
    delete rest.albumIds;
    delete rest.albumSubtreeIds;
    onFilter(chosen ? { ...rest, [next ? 'albumSubtreeIds' : 'albumIds']: chosen } : rest);
  };

  const SHAPES: { id: Exclude<BoardShape, 'any'>; icon: string }[] = [
    { id: 'landscape', icon: mdiCropLandscape },
    { id: 'portrait', icon: mdiCropPortrait },
    { id: 'square', icon: mdiCropSquare },
    { id: 'wide', icon: mdiPanoramaHorizontalOutline },
  ];

  const sections = $derived<{ id: string; title: string; parts: Part[] }[]>([
    {
      id: 'people',
      title: $t('frameleaf_look_name_people_pets'),
      parts: [
        list(
          'personIds',
          SearchFacetField.People,
          undefined,
          options.people
            .filter((person) => person.name || picksOf(filter, 'personIds').any.includes(person.id))
            .map((person) => ({ value: person.id, label: person.name || $t('no_name'), person })),
          true,
        ),
        list(
          'petIds',
          SearchFacetField.Pets,
          $t('frameleaf_pets_title'),
          options.pets.map((pet) => ({ value: pet.id, label: pet.name || $t('frameleaf_pets_unnamed') })),
          true,
        ),
        list(
          'personCategoryIds',
          SearchFacetField.PersonCategories,
          $t('frameleaf_person_categories_title'),
          (options.personCategories ?? []).map(({ id, name }) => ({ value: id, label: name })),
          true,
        ),
        flag('hasPeople', $t('frameleaf_search_has_people'), $t('frameleaf_search_no_people')),
      ],
    },
    {
      id: 'places',
      title: $t('places'),
      parts: [
        list('city', SearchFacetField.City, $t('frameleaf_search2_cities'), plain(options.cities)),
        list(
          'namedPlaceIds',
          SearchFacetField.NamedPlaces,
          $t('frameleaf_search2_your_places'),
          options.namedPlaces.map(({ id, name }) => ({ value: id, label: name })),
        ),
        list(
          'landmarkIds',
          SearchFacetField.Landmarks,
          $t('frameleaf_search2_parks'),
          options.landmarks.map(({ id, name }) => ({ value: id, label: name })),
        ),
        list('community', SearchFacetField.Community, $t('frameleaf_search2_communities')),
        list('state', SearchFacetField.State, $t('frameleaf_search2_states'), plain(options.states)),
        list('country', SearchFacetField.Country, $t('frameleaf_search2_countries'), plain(options.countries)),
      ],
    },
    {
      id: 'date',
      title: $t('date'),
      parts: [
        {
          field: filter.takenAt && !filter.localDateTime ? 'takenAt' : 'localDateTime',
          kind: 'date',
          words: [
            $t('frameleaf_search_captured_from'),
            $t('frameleaf_search_captured_through'),
            $t('year'),
            $t('month'),
            ...new Set(months.map(({ date }) => date.slice(0, 4))),
          ],
        },
      ],
    },
    {
      id: 'media',
      title: $t('type'),
      parts: [
        list('type', SearchFacetField.Type, undefined, said('type', [AssetTypeEnum.Image, AssetTypeEnum.Video])),
        list(
          'mediaKinds',
          SearchFacetField.MediaKinds,
          $t('frameleaf_search2_shot_type'),
          MEDIA_KINDS.map(({ kind, labelKey }) => ({ value: kind, label: $t(labelKey) })),
          true,
        ),
        flag('isMotion', $t('frameleaf_library_badge_live_photo'), $t('motion')),
        {
          field: 'durationMs',
          kind: 'length',
          words: [$t('frameleaf_prefs_look_tile_badges_duration'), $t('duration')],
        },
      ],
    },
    {
      id: 'rating',
      title: $t('frameleaf_search2_favorites_and_ratings'),
      parts: [
        flag('isFavorite', $t('favorite'), $t('favorites')),
        {
          field: 'rating',
          kind: 'rating',
          words: [$t('rating'), ...['null', '-1', '0'].map((id) => ratingName(id))],
        },
      ],
    },
    {
      id: 'albums',
      title: $t('albums'),
      parts: [
        inside
          ? list('albumSubtreeIds', SearchFacetField.AlbumSubtrees, undefined, options.albums, true)
          : list('albumIds', SearchFacetField.Albums, undefined, options.albums, true),
        flag('hasAlbums', $t('frameleaf_search_in_an_album'), $t('not_in_any_album')),
        {
          field: 'albumCount',
          kind: 'albumCount',
          words: [$t('frameleaf_search2_album_count'), $t('frameleaf_search_in_more_than_one_album')],
        },
      ],
    },
    {
      id: 'tags',
      title: $t('tags'),
      parts: [
        list('tagIds', SearchFacetField.Tags, undefined, options.tags, true),
        flag('hasTags', $t('frameleaf_search_has_tags'), $t('untagged')),
      ],
    },
    {
      id: 'color',
      title: $t('color'),
      parts: [
        {
          field: 'color',
          kind: 'color',
          words: COLOR_PRESETS.map(({ hex }) => $t('frameleaf_boards_colour_name', { values: colorNameValues(hex) })),
        },
      ],
    },
    {
      id: 'size',
      title: $t('frameleaf_search2_size_and_shape'),
      parts: [
        {
          field: 'aspectRatio',
          kind: 'shape',
          words: [$t('frameleaf_boards_shape'), ...SHAPES.map(({ id }) => $t(BOARD_SHAPE_LABEL_KEYS[id]))],
        },
        { field: 'width', kind: 'width', words: [$t('frameleaf_boards_min_width'), $t('width'), '4K'] },
        flag('hasTransparency', $t('frameleaf_filter_transparency')),
      ],
    },
    {
      id: 'camera',
      title: $t('frameleaf_search2_camera_and_lens'),
      parts: [
        list('make', SearchFacetField.Make, $t('camera_brand'), plain(options.makes)),
        list('model', SearchFacetField.Model, $t('camera_model'), plain(options.models)),
        list('lensModel', SearchFacetField.LensModel, $t('lens_model'), plain(options.lenses)),
      ],
    },
    {
      id: 'text',
      title: $t('frameleaf_search2_descriptions'),
      parts: [
        list(
          'descriptionStatus',
          SearchFacetField.DescriptionStatus,
          undefined,
          said('descriptionStatus', Object.values(SearchDescriptionStatus)),
        ),
      ],
    },
    {
      id: 'sensitivity',
      title: $t('frameleaf_search2_sensitivity_review'),
      parts: [
        list(
          'sensitivity',
          SearchFacetField.Sensitivity,
          undefined,
          said('sensitivity', Object.values(SearchSensitivity)),
        ),
      ],
    },
    {
      id: 'status',
      title: $t('frameleaf_search2_files'),
      parts: [
        list(
          'visibility',
          SearchFacetField.Visibility,
          $t('frameleaf_search2_where_it_is'),
          said('visibility', Object.values(AssetVisibility)),
        ),
        flag('isOffline', $t('offline')),
        {
          field: 'source',
          kind: 'source',
          words: [$t('frameleaf_search2_came_from'), $t('frameleaf_search2_came_from_hint')],
        },
      ],
    },
  ]);

  const labels = $derived(searchLabels($t, { ...query, text: '', foundIn: undefined, mode: 'text' }, names));
  const fields = $derived(new Set(sections.flatMap(({ parts }) => parts.map(({ field }) => field))));
  const elsewhere = $derived(labels.some(({ field }) => field && !fields.has(field)));

  /** A saved search can hold a condition these controls cannot show, such as "not a photo". */
  const beyond = (part: Part): boolean => {
    const condition = (filter as Record<string, unknown>)[part.field] as Record<string, unknown> | undefined;
    if (!condition) {
      return false;
    }
    const only = (...keys: string[]) => Object.keys(condition).every((key) => keys.includes(key));
    if (part.items) {
      return !canPick(part.field, condition);
    }
    switch (part.kind) {
      case 'flag': {
        return !only('eq');
      }
      case 'rating': {
        return ratingControlValue(condition) === CUSTOM_CONDITION;
      }
      case 'length': {
        return !only('gte', 'lte');
      }
      case 'albumCount': {
        const least = albumCountAtLeast(condition);
        return least === null || least > MAX_ALBUM_COUNT_CONTROL;
      }
      case 'shape': {
        return boardShapeOf(condition) === 'custom';
      }
      case 'width': {
        return minimumWidthOf(condition) === 'custom';
      }
      default: {
        // The date list and the colour say it themselves.
        return false;
      }
    }
  };

  const drawn = $derived(
    sections
      .map((item) => {
        const whole = !term || fold(item.title).includes(term);
        const parts = item.parts
          .map((part) => {
            if (whole) {
              return part;
            }
            if (!part.items) {
              return part.words?.some((word) => fold(word).includes(term)) ? part : null;
            }
            const items = fold(part.name).includes(term)
              ? part.items
              : part.items.filter(({ label }) => fold(label).includes(term));
            return items.length > 0 ? { ...part, items } : null;
          })
          // A list with nothing in it, such as Communities before any are known, is not worth a heading.
          .filter((part): part is Part => !!part && (!part.items || !part.name || part.items.length > 0));
        return {
          ...item,
          parts,
          chosen: labels.filter(({ field }) => item.parts.some((part) => part.field === field)),
        };
      })
      .filter(({ parts }) => parts.length > 0),
  );
  const isShown = (id: string) => more || !!term || !MORE.includes(id);
  const isOpen = (id: string) => !!term || !!open[id];
  const needed = $derived(
    JSON.stringify(
      sections
        .filter(({ id }) => isShown(id) && isOpen(id))
        .flatMap(({ parts }) => parts.map(({ facet, kind }) => facet ?? kind)),
    ),
  );
  $effect(() => {
    const parts: string[] = JSON.parse(needed);
    onNeed?.(
      Object.values(SearchFacetField).filter((facet) => parts.includes(facet)),
      parts.includes('date'),
    );
  });
  const hiddenChosen = $derived(
    drawn.filter(({ id }) => MORE.includes(id)).reduce((sum, { chosen }) => sum + chosen.length, 0),
  );

  function ratingName(id: string): string {
    const text = ratingChoiceText(id)!;
    return $t(text.key, { values: text.values });
  }
  const rating = $derived(ratingControlValue(filter.rating));
  const stars = $derived(/^(?:min)?[1-5]$/.test(rating) ? Number(rating.replace('min', '')) : 0);
  const exact = $derived(stars > 0 && !rating.startsWith('min'));
  let onlyThese = $state(false);
  const rate = (value: string) => set('rating', value === rating ? null : ratingConditionForValue(value));

  const setLength = (bound: 'gte' | 'lte', value: string) => {
    const seconds = Number(value);
    const next = { ...filter.durationMs };
    if (value.trim() === '' || !Number.isFinite(seconds) || seconds < 0) {
      delete next[bound];
    } else {
      next[bound] = Math.round(seconds * 1000);
    }
    set('durationMs', next);
  };
  const lengthOf = (bound: 'gte' | 'lte') => {
    const value = filter.durationMs?.[bound];
    return typeof value === 'number' ? value / 1000 : '';
  };
</script>

{#snippet choices(
  name: string,
  all: { value: string; label: string }[],
  value: string,
  choose: (value: string) => void,
)}
  <div class="fl2-af-row">
    <span>{name}</span>
    <div class="fl2-choices" role="group" aria-label={name}>
      {#each all as choice (choice.value)}
        <button type="button" aria-pressed={value === choice.value} onclick={() => choose(choice.value)}>
          {choice.label}
        </button>
      {/each}
    </div>
  </div>
{/snippet}

{#snippet control(part: Part)}
  {#if part.items}
    <SearchPickList
      field={part.field}
      name={part.name}
      items={part.items}
      together={part.together}
      mix={!everyday}
      all={!!term}
      {filter}
      {onFilter}
    />
  {:else if part.kind === 'flag'}
    {@const value = equalityControlValue(
      (filter as Record<string, Record<string, unknown> | undefined>)[part.field],
      (item) => typeof item === 'boolean',
    )}
    {@render choices(
      part.name!,
      [
        { value: '', label: $t('frameleaf_search_any') },
        { value: 'true', label: $t('yes') },
        { value: 'false', label: $t('no') },
      ],
      value,
      (next) => set(part.field, next ? { eq: next === 'true' } : null),
    )}
  {:else if part.kind === 'date'}
    <SearchDateList {months} showCounts={counted} {words} {filter} {onFilter} />
  {:else if part.kind === 'length'}
    <div class="fl2-af-row">
      <span>{$t('frameleaf_prefs_look_tile_badges_duration')}</span>
      {#each ['gte', 'lte'] as const as bound (bound)}
        {@const label = $t(bound === 'gte' ? 'frameleaf_search2_from' : 'frameleaf_search2_up_to')}
        <input
          type="number"
          min="0"
          inputmode="decimal"
          disabled={beyond(part)}
          aria-label="{$t('frameleaf_prefs_look_tile_badges_duration')}: {label}"
          placeholder={label}
          value={lengthOf(bound)}
          onchange={(event) => setLength(bound, event.currentTarget.value)}
        />
      {/each}
    </div>
  {:else if part.kind === 'rating'}
    <div class="fl2-af-row">
      <span>{$t('rating')}</span>
      <div class="fl2-af-stars" role="group" aria-label={$t('rating')}>
        {#each [1, 2, 3, 4, 5] as count (count)}
          {@const value = (stars > 0 ? exact : onlyThese) ? String(count) : `min${count}`}
          <button
            type="button"
            aria-label={ratingName(value)}
            aria-pressed={stars === count}
            onclick={() => rate(value)}
          >
            <Icon icon={count <= stars ? mdiStar : mdiStarOutline} size="22" aria-hidden />
          </button>
        {/each}
      </div>
    </div>
    {#if stars > 0}
      {@render choices(
        $t('frameleaf_search2_match'),
        [
          { value: 'up', label: $t('frameleaf_search2_and_up') },
          { value: 'only', label: $t('frameleaf_search2_exactly') },
        ],
        exact ? 'only' : 'up',
        (next) => {
          onlyThese = next === 'only';
          set('rating', ratingConditionForValue(onlyThese ? String(stars) : `min${stars}`));
        },
      )}
    {/if}
    <div class="fl2-chips">
      {#each ['null', '-1', '0'] as id (id)}
        <button type="button" class="fl2-chip" aria-pressed={rating === id} onclick={() => rate(id)}>
          {ratingName(id)}
        </button>
      {/each}
    </div>
  {:else if part.kind === 'albumCount'}
    <label class="fl2-af-row">
      <span>{$t('frameleaf_search2_album_count')}</span>
      <input
        type="number"
        min="1"
        max={MAX_ALBUM_COUNT_CONTROL}
        inputmode="numeric"
        placeholder={$t('frameleaf_search_any')}
        readonly={beyond(part)}
        value={albumCountAtLeast(filter.albumCount) ?? ''}
        onchange={(event) => {
          if (!beyond(part)) {
            set('albumCount', albumCountConditionForValue(event.currentTarget.value));
          }
        }}
      />
    </label>
  {:else if part.kind === 'color'}
    <ColorFilter color={filter.color} live onChange={(value) => set('color', value)} />
  {:else if part.kind === 'shape'}
    {@const shape = boardShapeOf(filter.aspectRatio)}
    <div class="fl2-pick-list" role="group" aria-label={$t('frameleaf_boards_shape')}>
      {#each SHAPES as { id, icon } (id)}
        <div class="fl2-pick" class:is-with={shape === id}>
          <button
            type="button"
            aria-pressed={shape === id}
            onclick={() => set('aspectRatio', shape === id ? null : boardShapeCondition(id))}
          >
            <Icon {icon} size="18" aria-hidden />
            <span>{$t(BOARD_SHAPE_LABEL_KEYS[id])}</span>
          </button>
        </div>
      {/each}
    </div>
  {:else if part.kind === 'width'}
    {@const width = minimumWidthOf(filter.width)}
    <label class="fl2-af-row">
      <span>{$t('frameleaf_boards_min_width')}</span>
      <select
        value={String(width)}
        onchange={(event) => set('width', minimumWidthCondition(Number(event.currentTarget.value)))}
      >
        {#if width === 'custom'}<option value="custom" disabled>{$t('frameleaf_search_custom_condition')}</option>{/if}
        {#each new Set([...MINIMUM_WIDTHS, ...(typeof width === 'number' ? [width] : [])]) as item (item)}
          <option value={String(item)}>
            {item === 0
              ? $t('frameleaf_boards_min_width_any')
              : $t('frameleaf_boards_min_width_value', { values: { width: item } })}
          </option>
        {/each}
      </select>
    </label>
  {:else if part.kind === 'source'}
    <label class="fl2-af-row is-tall">
      <span>{$t('frameleaf_search2_came_from')}</span>
      <input
        type="text"
        maxlength="500"
        placeholder={$t('frameleaf_search2_came_from_hint')}
        value={filter.source?.contains ?? ''}
        onchange={(event) => {
          const contains = event.currentTarget.value.trim();
          set('source', contains ? { contains } : null);
        }}
      />
    </label>
  {/if}
{/snippet}

{#snippet more_()}
  <button type="button" class="fl2-more-filters" aria-expanded={more} onclick={() => (more = !more)}>
    {$t(more ? 'frameleaf_search2_fewer_filters' : 'frameleaf_search2_more_filters')}
    {#if !more && hiddenChosen > 0}<span class="fl2-count">{hiddenChosen}</span>{/if}
  </button>
{/snippet}

<aside class="frameleaf filter-panel fl2-af" aria-label={$t('frameleaf_search2_all_filters')} bind:this={panel}>
  <header>
    <div>
      <h2 tabindex="-1" bind:this={heading}>{$t('frameleaf_search2_all_filters')}</h2>
      <span aria-live="polite">{matchingLabel}</span>
    </div>
    {#if labels.length > 0}
      <button type="button" class="fl2-link" onclick={() => onChange(withoutDiscoveryFilters(query))}>
        {$t('reset')}
      </button>
    {/if}
    <button type="button" class="fl2-icon" aria-label={$t('frameleaf_search_close_filters')} onclick={onClose}>
      <Icon icon={mdiClose} size="20" aria-hidden />
    </button>
  </header>
  <div class="fl2-af-find">
    <Icon icon={mdiMagnify} size="18" aria-hidden />
    <input
      type="search"
      aria-label={$t('frameleaf_search2_find_filter')}
      placeholder={$t('frameleaf_search2_find_filter')}
      bind:value={typed}
      onkeydown={(event) => {
        // The first Escape clears what was typed; the next one closes the panel.
        if (event.key === 'Escape' && typed) {
          event.preventDefault();
          event.stopPropagation();
          typed = '';
        }
      }}
    />
  </div>
  <div class="fl2-af-scroll">
    {#if elsewhere}<p class="fl2-note" role="note">{$t('frameleaf_search_bridge_unsupported')}</p>{/if}
    {#each drawn as { id, title, parts, chosen } (id)}
      {#if id === MORE[0] && everyday && !term}{@render more_()}{/if}
      {#if isShown(id)}
        {@const unfolded = !!term || !!open[id]}
        <section data-section={id} class:is-open={unfolded}>
          <h3>
            <button type="button" aria-expanded={unfolded} onclick={() => setOpen(id, !open[id])}>
              <span>{title}</span>
              {#if !unfolded && chosen.length > 0}
                <em>
                  {chosen
                    .map(({ label, exclude }) =>
                      exclude ? $t('frameleaf_search_op_not', { values: { value: label } }) : label,
                    )
                    .join(', ')}
                </em>
              {/if}
              <Icon icon={unfolded ? mdiChevronUp : mdiChevronDown} size="18" aria-hidden />
            </button>
          </h3>
          {#if unfolded}
            {#if id === 'albums' && !term}
              <label class="fl2-af-check">
                <input type="checkbox" checked={inside} onchange={(event) => moveAlbums(event.currentTarget.checked)} />
                {$t('frameleaf_search2_albums_inside')}
              </label>
            {/if}
            {#each parts as part (part.field)}
              {@render control(part)}
              {#if beyond(part)}<p class="fl2-note" role="note">{$t('frameleaf_search_custom_condition')}</p>{/if}
            {/each}
          {/if}
        </section>
      {/if}
    {/each}
    {#if drawn.length === 0}
      <p class="fl2-note">{$t('frameleaf_search2_nothing_called', { values: { name: typed.trim() } })}</p>
    {/if}
  </div>
  <footer>
    <button type="button" class="fl2-button" onclick={onSave}>{$t('frameleaf_search_save_search')}</button>
    <button type="button" class="fl2-button is-primary is-phone" onclick={onClose}>
      {$t('frameleaf_search_show_results')}
    </button>
  </footer>
</aside>
