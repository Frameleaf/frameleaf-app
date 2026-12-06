<script lang="ts">
  import { untrack } from 'svelte';
  import { locale } from '$lib/stores/preferences.store';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import ColorFilter from '$lib/components/frameleaf/ColorFilter.svelte';
  import DimensionFilters from '$lib/components/frameleaf/DimensionFilters.svelte';
  import FilterMultiSelect from '$lib/components/frameleaf/FilterMultiSelect.svelte';
  import { MEDIA_KINDS } from '$lib/frameleaf/media-kinds';
  import Picker from '$lib/components/frameleaf/Picker.svelte';
  import SegmentedControl from '$lib/components/frameleaf/SegmentedControl.svelte';
  import type { ComboBoxOption } from '$lib/components/shared-components/Combobox.svelte';
  import {
    withDiscoveryEnrichment,
    withoutDiscoveryFilters,
    type DiscoveryFilterSection,
    type DiscoveryQuery,
  } from '$lib/components/discovery/query';
  import {
    albumCountAtLeast,
    albumCountConditionForValue,
    captureDateControlValue,
    captureDateHasCustomCondition,
    CUSTOM_CONDITION,
    equalityControlValue,
    flagToggleActive,
    MAX_ALBUM_COUNT_CONTROL,
    ratingConditionForValue,
    ratingControlValue,
    toggleFlagCondition,
    updateCaptureDate,
    withFilterCondition,
    type SetCondition,
  } from '$lib/frameleaf/search-filters';
  import {
    ENRICHMENT_GROUPS,
    RATING_CHOICES,
    ratingChoiceText,
    VISIBILITY_LABEL_KEYS,
  } from '$lib/frameleaf/library-filters';
  import type { PaletteFacets } from '$lib/frameleaf/search-palette';
  import type { FilterPanelOptions } from '$lib/frameleaf/search-options';
  import '$lib/frameleaf/tokens.css';
  import { AssetTypeEnum, AssetVisibility, ImageEnrichmentFilter, SearchFacetField } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiClose, mdiContentSaveOutline, mdiImageMultipleOutline } from '@mdi/js';
  import type { Translations } from 'svelte-i18n';
  import { t } from 'svelte-i18n';

  /**
   * The full Frameleaf filter panel (FL-49), ported from `design/frameleaf/template/src/FilterPanel.jsx`.
   *
   * FL-33 owns the Filter control in the results toolbar; this is the panel that control opens,
   * and `section` is the deep link it passes. Every control writes a condition on a real
   * `SearchFilter` field, or — for enrichment — the real `imageEnrichment` DTO enum. Where a
   * stored condition is richer than a control can express, the control reads "custom
   * condition (see chip)", makes no edit of its own and leaves the chip as the way to clear it.
   *
   * The panel is a controlled component: it never mutates the query it is given, it hands a new
   * one to `onChange`. Option lists (people, tags, albums, places, cameras) come from the caller,
   * which loads them from the production APIs.
   *
   * September 24, 2026: the panel is the search palette's Advanced view (`embedded`, as
   * `<FilterPanel embedded>` in `SearchPalette.jsx`). Embedded, the palette owns the heading, Escape,
   * focus and the count, so the panel draws none of them. `facets` and `enrichmentCounts` are the
   * palette's live counts for the current search (`POST /search/facets`, `POST /search/statistics`),
   * shown beside each choice as the prototype's `<small>` counts; nothing is counted locally.
   */

  let {
    query,
    options,
    section = 'people',
    matchingLabel,
    scopeLabel,
    embedded = false,
    facets = {},
    enrichmentCounts = {},
    showEnrichment = true,
    onChange,
    onClose,
    onSave,
  }: {
    query: DiscoveryQuery;
    options: FilterPanelOptions;
    /** Which section the Filter control deep-linked into. */
    section?: DiscoveryFilterSection;
    /** Already-translated live count, e.g. "1,204 matching items". */
    matchingLabel?: string;
    /** Already-translated name of the scope being filtered. */
    scopeLabel?: string;
    /** Inside the search palette: no heading, no focus move, no close button. */
    embedded?: boolean;
    /** Live counts per facet value for the current search. */
    facets?: PaletteFacets;
    /** Live counts per enrichment value for the current search. */
    enrichmentCounts?: Partial<Record<ImageEnrichmentFilter, number>>;
    showEnrichment?: boolean;
    onChange: (query: DiscoveryQuery) => void;
    onClose?: () => void;
    /** Docked beside a library (LIB-P1): the footer's "Save search", the template's "Save preset". */
    onSave?: () => void;
  } = $props();

  const radioName = $props.id();

  /** Facet counts by value, for the choices that have a facet. */
  const countsFor = (field: SearchFacetField) =>
    new Map((facets[field] ?? []).map((item) => [item.value, item.count] as const));

  const FACET_FOR_FIELD: Partial<Record<string, SearchFacetField>> = {
    city: SearchFacetField.City,
    country: SearchFacetField.Country,
    make: SearchFacetField.Make,
    model: SearchFacetField.Model,
    lensModel: SearchFacetField.LensModel,
  };

  /** "Paris (12)": a Picker option's count is read with its name, as SegmentedControl documents. */
  const withCount = (label: string, count: number | undefined) =>
    count === undefined ? label : `${label} (${count.toLocaleString($locale)})`;

  let panel = $state<HTMLElement>();
  let heading = $state<HTMLElement>();

  const filter = $derived(query.filter as Record<string, Record<string, unknown> | undefined>);

  /**
   * The Filter menu's sections and the panel's anchors are the same vocabulary, so a deep link
   * is a scroll to the matching `data-section`. `all` opens at the top, which is where the
   * fields no other section claims already are.
   */
  $effect(() => {
    const target = section === 'all' ? undefined : panel?.querySelector(`[data-section="${CSS.escape(section)}"]`);
    target?.scrollIntoView({ block: 'nearest' });
    // Embedded, the palette keeps focus in its search field (SearchPalette.jsx owns focus there)
    if (!embedded) {
      heading?.focus({ preventScroll: true });
    }
  });

  const setCondition = (field: string, condition: Record<string, unknown> | SetCondition | null | undefined) =>
    onChange(withFilterCondition(query, field, condition as Record<string, unknown> | null | undefined));

  const asOption = (value: string, label: string): ComboBoxOption => ({ value, label });

  /**
   * A single-value facet select over a list of values the account's own library reports. An
   * unrecognised stored value is still offered, so opening the panel on a shared URL never
   * silently drops the condition it carries.
   */
  const facetOptions = (field: string, label: string, values: string[]): ComboBoxOption[] => {
    const current = equalityControlValue(filter[field]);
    const facet = FACET_FOR_FIELD[field];
    const counts = facet ? countsFor(facet) : undefined;
    const list = [asOption('', $t('frameleaf_search_any_of_field', { values: { label: label.toLowerCase() } }))];
    if (current === CUSTOM_CONDITION) {
      list.push(asOption(CUSTOM_CONDITION, $t('frameleaf_search_custom_condition')));
    }
    for (const value of values) {
      const key = field === 'visibility' ? VISIBILITY_LABEL_KEYS[value] : undefined;
      const name = key ? $t(key) : value;
      list.push(asOption(value, withCount(name, counts?.get(value))));
    }
    if (current && current !== CUSTOM_CONDITION && !values.includes(current)) {
      list.push(asOption(current, current));
    }
    return list;
  };

  const selectedFacet = (field: string, label: string, values: string[]) => {
    const current = equalityControlValue(filter[field]);
    return facetOptions(field, label, values).find((option) => option.value === current);
  };

  const onFacet = (field: string) => (option: ComboBoxOption | undefined) => {
    const value = option?.value ?? '';
    if (value === CUSTOM_CONDITION) {
      // The disabled placeholder is not an edit; leave the stored condition alone.
      return;
    }
    setCondition(field, value ? { eq: value } : null);
  };

  const typeValue = $derived(
    equalityControlValue(filter.type, (value) => value === AssetTypeEnum.Image || value === AssetTypeEnum.Video),
  );
  const ratingValue = $derived(ratingControlValue(filter.rating));
  const visibilityValue = $derived(
    equalityControlValue(filter.visibility, (value) =>
      Object.values(AssetVisibility).includes(value as AssetVisibility),
    ),
  );

  const ratingOptions = $derived<ComboBoxOption[]>([
    asOption('', $t('frameleaf_search_any_rating')),
    ...(ratingValue === CUSTOM_CONDITION ? [asOption(CUSTOM_CONDITION, $t('frameleaf_search_custom_condition'))] : []),
    ...RATING_CHOICES.map((value) => {
      const text = ratingChoiceText(value)!;
      return asOption(value, $t(text.key, { values: text.values }));
    }),
  ]);

  type EnrichmentChoice = { value: ImageEnrichmentFilter; labelKey: Translations };

  const groupValue = (values: readonly EnrichmentChoice[]) =>
    query.imageEnrichment && values.some((item) => item.value === query.imageEnrichment) ? query.imageEnrichment : '';

  const pickEnrichment = (values: readonly EnrichmentChoice[], value: ImageEnrichmentFilter | '') => {
    if (value) {
      onChange(withDiscoveryEnrichment(query, value));
    } else if (groupValue(values)) {
      onChange(withDiscoveryEnrichment(query, undefined));
    }
  };

  const flagOptions = $derived<ComboBoxOption[]>([
    asOption('', $t('frameleaf_search_any')),
    asOption('true', $t('yes')),
    asOption('false', $t('no')),
  ]);

  const placeFacets = $derived([
    { field: 'country', label: $t('country'), values: options.countries },
    { field: 'state', label: $t('state'), values: options.states },
    { field: 'city', label: $t('city'), values: options.cities },
  ]);

  const cameraFacets = $derived([
    { field: 'make', label: $t('camera_brand'), values: options.makes },
    { field: 'model', label: $t('camera_model'), values: options.models },
    { field: 'lensModel', label: $t('lens_model'), values: options.lenses },
  ]);

  const statusFlags = $derived([
    { field: 'hasPeople', label: $t('frameleaf_search_has_people') },
    { field: 'hasAlbums', label: $t('frameleaf_search_in_an_album') },
    { field: 'hasTags', label: $t('frameleaf_search_has_tags') },
    { field: 'isMotion', label: $t('motion') },
    { field: 'isOffline', label: $t('offline') },
  ]);

  // FL-976: the quick chip is "at least 2"; any other number lives under Advanced, which opens for it
  const albumLeast = $derived(albumCountAtLeast(filter.albumCount));
  const albumCountIsCustom = $derived(
    !!filter.albumCount && (albumLeast === null || albumLeast > MAX_ALBUM_COUNT_CONTROL),
  );
  let advancedOpen = $state(
    untrack(() => !!query.filter.albumCount && albumCountAtLeast(query.filter.albumCount) !== 2),
  );

  const dateBounds = $derived([
    { operator: 'gte' as const, label: $t('frameleaf_search_date_from'), aria: $t('frameleaf_search_captured_from') },
    {
      operator: 'lte' as const,
      label: $t('frameleaf_search_date_through'),
      aria: $t('frameleaf_search_captured_through'),
    },
  ]);

  /**
   * FL-49: capture dates narrow the local capture date (`localDateTime`), the date the timeline and the
   * search histogram use. A query that already narrows the UTC `takenAt` (an older link, a Places card)
   * keeps editing that condition instead of gaining a second one.
   */
  const dateField = $derived(filter.takenAt && !filter.localDateTime ? 'takenAt' : 'localDateTime');

  const typeCounts = $derived(countsFor(SearchFacetField.Type));
  const mediaKindCounts = $derived(countsFor(SearchFacetField.MediaKinds));
  const peopleCounts = $derived(countsFor(SearchFacetField.People));
  const tagCounts = $derived(countsFor(SearchFacetField.Tags));
  const petCounts = $derived(countsFor(SearchFacetField.Pets));

  const visibilityOptions = $derived(facetOptions('visibility', $t('visibility'), Object.values(AssetVisibility)));

  const flagValue = (field: string) => equalityControlValue(filter[field], (value) => typeof value === 'boolean');

  /**
   * FL-874: "People in category" picks one of the viewer's own categories (`personCategoryIds.any`).
   * Any richer condition (several, all of, none of) reads as custom and is cleared from its chip.
   */
  const categoryValue = $derived.by(() => {
    const condition = filter.personCategoryIds as SetCondition | undefined;
    if (!condition) {
      return '';
    }
    const keys = Object.keys(condition).filter((key) => (condition as Record<string, unknown>)[key] !== undefined);
    const ids = condition.any;
    return keys.length === 1 && Array.isArray(ids) && ids.length === 1 ? ids[0] : CUSTOM_CONDITION;
  });
  const categoryOptions = $derived<ComboBoxOption[]>([
    asOption('', $t('frameleaf_person_categories_any')),
    ...(categoryValue === CUSTOM_CONDITION
      ? [asOption(CUSTOM_CONDITION, $t('frameleaf_search_custom_condition'))]
      : []),
    ...(options.personCategories ?? []).map((category) => asOption(category.id, category.name)),
    ...(categoryValue &&
    categoryValue !== CUSTOM_CONDITION &&
    (options.personCategories ?? []).every((category) => category.id !== categoryValue)
      ? [asOption(categoryValue, $t('frameleaf_person_categories_title'))]
      : []),
  ]);

  const onFlag = (field: string) => (option: ComboBoxOption | undefined) => {
    const value = option?.value ?? '';
    if (value === CUSTOM_CONDITION) {
      return;
    }
    setCondition(field, value === '' ? null : { eq: value === 'true' });
  };
</script>

<aside
  class="filter-panel frameleaf"
  class:embedded
  aria-label={$t('frameleaf_search_library_filters')}
  bind:this={panel}
>
  {#if !embedded}
    <header>
      <div>
        <h2 tabindex="-1" bind:this={heading}>{$t('frameleaf_search_filters')}</h2>
        {#if matchingLabel || scopeLabel}
          <p class="muted" aria-live="polite">{[matchingLabel, scopeLabel].filter(Boolean).join(' · ')}</p>
        {/if}
      </div>
      {#if onClose}
        <Button variant="quiet" label={$t('frameleaf_search_close_filters')} onclick={onClose}>
          <Icon icon={mdiClose} size="18" aria-hidden />
        </Button>
      {/if}
    </header>
  {/if}

  <div class="scroll">
    <FilterMultiSelect
      field="personIds"
      anchor="people"
      label={$t('people')}
      options={options.people.map((person) => ({
        value: person.id,
        label: person.name || $t('no_name'),
        count: peopleCounts.get(person.id),
      }))}
      condition={filter.personIds as SetCondition}
      people={options.people}
      onChange={setCondition}
    />

    <!-- FL-874: shown once the account has a category, or while a link carries one to remove -->
    {#if (options.personCategories ?? []).length > 0 || filter.personCategoryIds}
      <section class="filter-section" data-section="people">
        <Picker
          label={$t('frameleaf_person_categories_in')}
          options={categoryOptions}
          selectedOption={categoryOptions.find((option) => option.value === categoryValue)}
          onSelect={(option) => {
            const value = option?.value ?? '';
            if (value === CUSTOM_CONDITION) {
              return;
            }
            setCondition('personCategoryIds', value ? { any: [value] } : null);
          }}
        />
      </section>
    {/if}

    <!-- FL-58: shown once the account has a pet, or while a link carries a pet condition to remove -->
    {#if options.pets.length > 0 || filter.petIds}
      <FilterMultiSelect
        field="petIds"
        anchor="pets"
        label={$t('frameleaf_pets_title')}
        options={options.pets.map((pet) => ({
          value: pet.id,
          label: pet.name || $t('frameleaf_pets_unnamed'),
          count: petCounts.get(pet.id),
        }))}
        condition={filter.petIds as SetCondition}
        onChange={setCondition}
      />
    {/if}

    <section class="filter-section" data-section="media">
      <h3>{$t('media_type')}</h3>
      {#if typeValue === CUSTOM_CONDITION}
        <p class="muted">{$t('frameleaf_search_custom_condition')}</p>
      {/if}
      <SegmentedControl
        label={$t('media_type')}
        value={typeValue === CUSTOM_CONDITION ? '' : typeValue}
        options={[
          { value: '', label: $t('all') },
          ...[
            { value: AssetTypeEnum.Image as string, label: $t('photos') },
            { value: AssetTypeEnum.Video as string, label: $t('videos') },
          ].map((option) => {
            const count = typeCounts.get(option.value);
            return count === undefined ? option : { ...option, label: withCount(option.label, count) };
          }),
        ]}
        onChange={(value) => setCondition('type', value ? { eq: value } : null)}
      />
    </section>

    <section class="filter-section" data-section="media">
      <ColorFilter color={query.filter.color} onChange={(value) => setCondition('color', value)} />
      <DimensionFilters filter={query.filter} onChange={setCondition} />
    </section>

    <section class="filter-section" data-section="date">
      <h3>{$t('frameleaf_search_field_taken_at')}</h3>
      {#if captureDateHasCustomCondition(filter[dateField])}
        <p class="muted">{$t('frameleaf_search_date_custom_condition')}</p>
      {/if}
      <div class="dates">
        {#each dateBounds as bound (bound.operator)}
          <label>
            {bound.label}
            <input
              type="date"
              aria-label={bound.aria}
              value={captureDateControlValue(filter[dateField], bound.operator)}
              oninput={(event) =>
                setCondition(
                  dateField,
                  updateCaptureDate(filter[dateField], bound.operator, event.currentTarget.value),
                )}
            />
          </label>
        {/each}
      </div>
    </section>

    <section class="filter-section" data-section="places">
      <h3>{$t('places')}</h3>
      {#each placeFacets as facet (facet.field)}
        <Picker
          label={facet.label}
          options={facetOptions(facet.field, facet.label, facet.values)}
          selectedOption={selectedFacet(facet.field, facet.label, facet.values)}
          onSelect={onFacet(facet.field)}
        />
      {/each}
    </section>

    <section class="filter-section" data-section="rating">
      <h3>{$t('frameleaf_search_rating_and_favorites')}</h3>
      <Picker
        label={$t('rating')}
        options={ratingOptions}
        selectedOption={ratingOptions.find((option) => option.value === ratingValue)}
        onSelect={(option) => {
          if (option?.value === CUSTOM_CONDITION) {
            return;
          }
          const next = ratingConditionForValue(option?.value ?? '');
          if (next !== undefined) {
            setCondition('rating', next);
          }
        }}
      />
      <Picker
        label={$t('favorites')}
        options={flagOptions}
        selectedOption={flagOptions.find((option) => option.value === flagValue('isFavorite'))}
        onSelect={onFlag('isFavorite')}
      />
    </section>

    <!-- FL-1284: slow motion, panoramas, bursts … as each file records them -->
    <FilterMultiSelect
      field="mediaKinds"
      anchor="media"
      label={$t('frameleaf_media_kinds_filter')}
      options={MEDIA_KINDS.map(({ kind, labelKey }) => ({
        value: kind,
        label: $t(labelKey),
        count: mediaKindCounts.get(kind),
      }))}
      condition={filter.mediaKinds as SetCondition}
      onChange={setCondition}
    />

    <FilterMultiSelect
      field="tagIds"
      anchor="tags"
      label={$t('tags')}
      options={options.tags.map((tag) => ({ ...tag, count: tagCounts.get(tag.value) }))}
      condition={filter.tagIds as SetCondition}
      onChange={setCondition}
    />

    <FilterMultiSelect
      field="albumIds"
      anchor="albums"
      label={$t('albums')}
      options={options.albums}
      condition={filter.albumIds as SetCondition}
      onChange={setCondition}
    />

    <FilterMultiSelect
      field="albumSubtreeIds"
      anchor="albums"
      label={$t('frameleaf_filter_nested_albums')}
      options={options.albums}
      condition={filter.albumSubtreeIds as SetCondition}
      onChange={setCondition}
    />
    <section class="filter-section" data-section="sources">
      <label
        >{$t('frameleaf_filter_source')}<input
          type="text"
          maxlength="500"
          value={query.filter.source?.contains ?? ''}
          onchange={(event) =>
            setCondition(
              'source',
              event.currentTarget.value.trim() ? { contains: event.currentTarget.value.trim() } : null,
            )}
        /></label
      >
    </section>

    <section class="filter-section" data-section="camera">
      <h3>{$t('frameleaf_search_camera_and_lens')}</h3>
      {#each cameraFacets as facet (facet.field)}
        <Picker
          label={facet.label}
          options={facetOptions(facet.field, facet.label, facet.values)}
          selectedOption={selectedFacet(facet.field, facet.label, facet.values)}
          onSelect={onFacet(facet.field)}
        />
      {/each}
    </section>

    {#each showEnrichment ? ENRICHMENT_GROUPS : [] as group (group.section)}
      <section class="filter-section" data-section={group.section}>
        <h3>{$t(group.headingKey)}</h3>
        <p class="muted">{$t(group.helpKey)}</p>
        <div class="status-options" role="radiogroup" aria-label={$t(group.labelKey)}>
          {#each [{ value: '' as const, labelKey: 'frameleaf_search_any' as Translations }, ...group.values] as choice (choice.value || 'any')}
            <label class:selected={groupValue(group.values) === choice.value}>
              <input
                type="radio"
                name="{radioName}-{group.section}"
                value={choice.value}
                checked={groupValue(group.values) === choice.value}
                onchange={() => pickEnrichment(group.values, choice.value)}
              />
              <span>{$t(choice.labelKey)}</span>
              {#if choice.value && enrichmentCounts[choice.value] !== undefined}
                <small>{enrichmentCounts[choice.value]?.toLocaleString($locale)}</small>
              {/if}
            </label>
          {/each}
        </div>
      </section>
    {/each}

    <section class="filter-section" data-section="status">
      <h3>{$t('frameleaf_search_library_status')}</h3>
      <div class="toggles" role="group" aria-label={$t('frameleaf_search_quick_status')}>
        <!-- The two quick toggles named in the September 22 revision. Both are ordinary
             SearchFilter boolean conditions, so the chip row can remove them like any other. -->
        <Button
          pressed={flagToggleActive(filter.hasAlbums, false)}
          onclick={() => setCondition('hasAlbums', toggleFlagCondition(filter.hasAlbums, false))}
        >
          {$t('not_in_any_album')}
        </Button>
        <Button
          pressed={flagToggleActive(filter.hasTags, false)}
          onclick={() => setCondition('hasTags', toggleFlagCondition(filter.hasTags, false))}
        >
          {$t('untagged')}
        </Button>
        <Button
          pressed={albumLeast === 2}
          disabled={albumCountIsCustom}
          onclick={() => setCondition('albumCount', albumLeast === 2 ? null : { gte: 2 })}
        >
          <Icon icon={mdiImageMultipleOutline} size="16" aria-hidden />
          {$t('frameleaf_search_in_more_than_one_album')}
        </Button>
      </div>

      <Picker
        label={$t('visibility')}
        options={visibilityOptions}
        selectedOption={visibilityOptions.find((option) => option.value === visibilityValue)}
        onSelect={onFacet('visibility')}
      />

      {#each statusFlags as flag (flag.field)}
        <Picker
          label={flag.label}
          options={flagOptions}
          selectedOption={flagOptions.find((option) => option.value === flagValue(flag.field))}
          onSelect={onFlag(flag.field)}
        />
      {/each}

      <details class="advanced" open={advancedOpen} ontoggle={(event) => (advancedOpen = event.currentTarget.open)}>
        <summary>{$t('frameleaf_search_advanced')}</summary>
        <label class="number">
          {$t('frameleaf_search_album_count_at_least')}
          <span>
            <input
              type="number"
              min="1"
              max={MAX_ALBUM_COUNT_CONTROL}
              inputmode="numeric"
              aria-label={$t('frameleaf_search_album_count_at_least')}
              placeholder={$t('frameleaf_search_any')}
              readonly={albumCountIsCustom}
              value={albumLeast ?? ''}
              oninput={(event) => {
                if (!albumCountIsCustom) {
                  setCondition('albumCount', albumCountConditionForValue(event.currentTarget.value));
                }
              }}
            />
            {$t('frameleaf_search_album_count_unit')}
          </span>
        </label>
        {#if albumCountIsCustom}
          <p class="muted">{$t('frameleaf_search_custom_condition')}</p>
        {/if}
      </details>
    </section>
  </div>

  <footer>
    <Button onclick={() => onChange(withoutDiscoveryFilters(query))}>{$t('frameleaf_search_reset_filters')}</Button>
    {#if onSave && !embedded}
      <Button onclick={onSave}>
        <Icon icon={mdiContentSaveOutline} size="16" aria-hidden />
        {$t('frameleaf_search_save_search')}
      </Button>
    {/if}
  </footer>
</aside>

<style>
  .filter-panel {
    display: flex;
    flex-direction: column;
    min-height: 0;
    color: var(--fl-text);
    background: var(--fl-panel);
  }
  header,
  footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    padding-block: 0.75rem;
  }
  footer {
    border-top: 1px solid var(--fl-border);
  }
  h2 {
    font-size: 1rem;
    font-weight: 600;
  }
  h3 {
    font-size: 0.875rem;
    font-weight: 600;
  }
  .muted {
    font-size: var(--fl-font-small);
    color: var(--fl-muted);
  }
  .scroll {
    min-height: 0;
    overflow-y: auto;
  }
  .filter-section {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    padding-block: 0.875rem;
    border-bottom: 1px solid var(--fl-border);
  }
  .dates {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(9rem, 1fr));
    gap: 0.75rem;
  }
  .dates label {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-2);
    font-size: var(--fl-font-small);
    color: var(--fl-muted);
  }
  .dates input {
    color: var(--fl-text);
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    padding: 0.375rem 0.5rem;
    min-height: 36px;
  }
  .toggles {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }
  .advanced {
    margin-top: 0.75rem;
    padding-top: 0.75rem;
    border-top: 1px solid var(--fl-border);
  }
  .advanced summary {
    min-height: 32px;
    font-size: var(--fl-font-small);
    color: var(--fl-muted);
    cursor: pointer;
  }
  .number {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-2);
    font-size: var(--fl-font-small);
    color: var(--fl-muted);
  }
  .number span {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }
  .number input {
    width: 96px;
    min-height: 36px;
    padding: 0.375rem 0.5rem;
    color: var(--fl-text);
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  .status-options {
    display: flex;
    flex-direction: column;
    gap: 0.125rem;
  }
  .status-options label {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    min-height: 32px;
    padding: 0.125rem var(--fl-space-2);
    font-size: var(--fl-font-small);
    border-radius: var(--fl-radius);
  }
  .status-options label.selected {
    background: var(--fl-accent-soft);
  }
  .status-options small {
    margin-inline-start: auto;
    font-variant-numeric: tabular-nums;
    color: var(--fl-muted);
  }
  /* Inside the search palette (search-palette.css .sp-advanced): the panel scrolls with the palette and
     its sections flow into columns, which pack sections of different heights without gaps. */
  .filter-panel.embedded {
    background: transparent;
  }
  .filter-panel.embedded .scroll {
    overflow: visible;
    columns: 2 300px;
    column-gap: var(--fl-space-8);
    padding: var(--fl-space-1) var(--fl-space-5);
  }
  .filter-panel.embedded .scroll > :global(*) {
    break-inside: avoid;
  }
  .filter-panel.embedded footer {
    position: sticky;
    bottom: 0;
    justify-content: flex-start;
    padding-inline: var(--fl-space-5);
    /* FL-1870 (EXP-30): a grey close to the dialog's glass with a hairline above, not a white strip across
       it. It stays opaque so the filters scrolling under it cannot be read through it. */
    background: color-mix(in srgb, var(--fl-panel) 88%, var(--fl-text));
    border-top: 1px solid var(--sp-edge, var(--fl-border));
  }
  @media (max-width: 700px) {
    .filter-panel.embedded .scroll {
      columns: 1;
    }
  }
</style>
