<script lang="ts">
  import { placeNames } from '$lib/utils/place-names';
  import { formatDate as formatDisplayDate } from '$lib/frameleaf/date-format';
  import PersonAvatar from '$lib/components/frameleaf/PersonAvatar.svelte';
  import { motionFade } from '$lib/frameleaf/motion';
  import { DURATION } from '$lib/frameleaf/tokens';
  import {
    histogramBarLabel,
    histogramBars,
    operatorToken,
    PALETTE_ENRICHMENT_FILTERS,
    ratingAtLeastFacets,
    type HistogramBar,
    type HistogramUnit,
    type PaletteFacets,
  } from '$lib/frameleaf/search-palette';
  import { getAssetMediaUrl } from '$lib/utils';
  import {
    AssetMediaSize,
    AssetTypeEnum,
    ImageEnrichmentFilter,
    SearchFacetField,
    type AssetResponseDto,
    type PersonResponseDto,
    type SearchHistogramBucketDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAlertCircleOutline,
    mdiEyeOffOutline,
    mdiLockOutline,
    mdiMapMarkerRadiusOutline,
    mdiTextBoxOutline,
  } from '@mdi/js';
  import { locale, t } from 'svelte-i18n';

  /**
   * The search palette's side column (`<aside className="sp-side">` in `SearchPalette.jsx`): a preview
   * of the active result, the "When" histogram that narrows on click, and facet refinement for people,
   * media, places, cameras, rating and the enrichment quick filters. It only shows the palette's
   * server answers and reports picks back; it holds no search state of its own.
   */

  let {
    previewAsset,
    histogram,
    typing,
    facets,
    showCounts = true,
    people,
    namedPlaces = [],
    selectedPeople,
    tokens,
    enrichment,
    enrichmentCounts,
    onNarrow,
    onAddToken,
    onRemoveToken,
    onPickPerson,
    onToggleEnrichment,
  }: {
    previewAsset?: AssetResponseDto;
    histogram: { unit: HistogramUnit; buckets: SearchHistogramBucketDto[] };
    /** Whether anything is typed: the refinement facets show only then, the places facet only before. */
    typing: boolean;
    facets: PaletteFacets;
    /** FL-2329: false when the numbers are not the search's own (smart search), so none are shown. */
    showCounts?: boolean;
    people: PersonResponseDto[];
    /** FL-1019: the places this person named, as chips before anything is typed. */
    namedPlaces?: { id: string; name: string }[];
    selectedPeople: Set<string>;
    tokens: string[];
    enrichment?: ImageEnrichmentFilter;
    enrichmentCounts: Partial<Record<ImageEnrichmentFilter, number>>;
    onNarrow: (bar: HistogramBar) => void;
    onAddToken: (raw: string) => void;
    /** A pressed facet is clicked again: its chip leaves the search. */
    onRemoveToken: (raw: string) => void;
    /** Adds the person, or takes them out again when they are already in the search. */
    onPickPerson: (id: string, name: string | undefined) => void;
    onToggleEnrichment: (value: ImageEnrichmentFilter) => void;
  } = $props();

  const ENRICHMENT_ICONS = { description: mdiTextBoxOutline, failed: mdiAlertCircleOutline, review: mdiEyeOffOutline };

  const bars = $derived(histogramBars(histogram.buckets, histogram.unit));
  const barMax = $derived(Math.max(1, ...bars.map((bar) => bar.count)));
  const barLabel = (bar: (typeof bars)[number]) => histogramBarLabel(bar, histogram.unit, $locale ?? undefined);

  const tokenSet = $derived(new Set(tokens));
  const refine = $derived(
    [
      {
        key: 'type',
        labelKey: 'media' as const,
        values: facets[SearchFacetField.Type] ?? [],
        token: (value: string) => operatorToken('type', value === AssetTypeEnum.Video ? 'video' : 'photo'),
        label: (value: string) => $t(value === AssetTypeEnum.Video ? 'videos' : 'photos'),
      },
      {
        key: 'place',
        labelKey: 'places' as const,
        values: facets[SearchFacetField.City] ?? [],
        token: (value: string) => operatorToken('place', value),
        label: (value: string) => value,
      },
      {
        key: 'camera',
        labelKey: 'frameleaf_search_cameras' as const,
        values: facets[SearchFacetField.Make] ?? [],
        token: (value: string) => operatorToken('camera', value),
        label: (value: string) => value,
      },
      {
        key: 'rating',
        labelKey: 'rating' as const,
        values: ratingAtLeastFacets(facets[SearchFacetField.Rating]),
        token: (value: string) => operatorToken('rating', value),
        label: (value: string) => $t('frameleaf_search_rating_facet', { values: { count: Number(value) } }),
      },
    ].map((group) => ({ ...group, values: group.values.filter((item) => item.count > 0).slice(0, 5) })),
  );

  const peopleFacet = $derived(
    (facets[SearchFacetField.People] ?? [])
      .filter((item) => item.count > 0)
      .slice(0, 6)
      .map((item) => ({ ...item, person: people.find((person) => person.id === item.value) }))
      .filter((item) => item.person),
  );

  const quickEnrichment = $derived(
    PALETTE_ENRICHMENT_FILTERS.filter((item) => (enrichmentCounts[item.value] ?? 0) > 0 || enrichment === item.value),
  );

  const formatDate = (value: string | undefined) =>
    value ? formatDisplayDate(value, { dateStyle: 'medium', timeZone: 'UTC' }, $locale ?? undefined) : '';

  const thumbnail = (asset: AssetResponseDto) =>
    getAssetMediaUrl({ id: asset.id, size: AssetMediaSize.Preview, cacheKey: asset.thumbhash });

  /** Every refine facet is a real toggle: pressed means "in the search", and a click flips it. */
  const toggleToken = (raw: string) => (tokenSet.has(raw) ? onRemoveToken(raw) : onAddToken(raw));
  const idlePlaces = $derived((facets[SearchFacetField.City] ?? []).filter((item) => item.count > 0));
</script>

<aside class="sp-side" aria-label={$t('frameleaf_search_refine')}>
  {#if previewAsset}
    <figure class="sp-preview">
      <!-- The preview follows the active result with a short crossfade instead of a swap. -->
      {#key previewAsset.id}
        <img
          src={thumbnail(previewAsset)}
          alt={previewAsset.originalFileName}
          in:motionFade={{ duration: DURATION.base }}
        />
      {/key}
      <figcaption>
        <strong>{previewAsset.originalFileName}</strong>
        <span>
          {[formatDate(previewAsset.localDateTime), placeNames(previewAsset.exifInfo).city].filter(Boolean).join(' · ')}
        </span>
      </figcaption>
    </figure>
  {/if}

  {#if bars.length > 1}
    <section>
      <h3>{$t('frameleaf_search_when')}</h3>
      <div
        class="sp-histogram"
        role="group"
        aria-label={$t('frameleaf_search_matches_by', { values: { unit: histogram.unit } })}
      >
        {#each bars as bar (bar.start)}
          <button
            type="button"
            disabled={bar.count === 0}
            title="{barLabel(bar)}: {bar.count.toLocaleString($locale ?? undefined)}"
            aria-label={$t('frameleaf_search_bar_label', {
              values: { label: barLabel(bar), count: bar.count },
            })}
            style:--h="{Math.max(4, (bar.count / barMax) * 100)}%"
            onclick={() => onNarrow(bar)}
          ></button>
        {/each}
      </div>
      <div class="sp-histogram-axis">
        <span>{barLabel(bars[0])}</span>
        <span>{barLabel(bars.at(-1)!)}</span>
      </div>
    </section>
  {/if}

  {#if typing && peopleFacet.length > 0}
    <section>
      <h3>{$t('people')}</h3>
      <div class="sp-facet-people">
        {#each peopleFacet as item (item.value)}
          <button
            type="button"
            aria-pressed={selectedPeople.has(item.value)}
            aria-label={item.person?.name || $t('no_name')}
            onclick={() => onPickPerson(item.value, item.person?.name)}
          >
            <PersonAvatar person={item.person} size={28} />
            {#if showCounts}
              <small>{item.count.toLocaleString($locale ?? undefined)}</small>
            {/if}
          </button>
        {/each}
      </div>
    </section>
  {/if}

  {#if typing}
    {#each refine as group (group.key)}
      {#if group.values.length > 0}
        <section>
          <h3>{$t(group.labelKey)}</h3>
          <div class="sp-facets">
            {#each group.values as item (item.value)}
              <button
                type="button"
                aria-pressed={tokenSet.has(group.token(item.value))}
                onclick={() => toggleToken(group.token(item.value))}
              >
                {group.label(item.value)}
                {#if showCounts}
                  <small>{item.count.toLocaleString($locale ?? undefined)}</small>
                {/if}
              </button>
            {/each}
          </div>
        </section>
      {/if}
    {/each}
  {/if}

  {#if !typing && namedPlaces.length > 0}
    <section>
      <h3>{$t('frameleaf_named_places_yours')}</h3>
      <div class="sp-facets">
        {#each namedPlaces as item (item.id)}
          <button
            type="button"
            aria-pressed={tokenSet.has(operatorToken('place', item.name))}
            onclick={() => toggleToken(operatorToken('place', item.name))}
          >
            <Icon icon={mdiMapMarkerRadiusOutline} size="14" aria-hidden={true} />
            {item.name}
          </button>
        {/each}
      </div>
      <p class="sp-yours-note">
        <Icon icon={mdiLockOutline} size="12" aria-hidden={true} />
        {$t('frameleaf_named_places_only_you')}
      </p>
    </section>
  {/if}

  <!-- Places to start from, before anything is typed; no heading over an empty list. -->
  {#if !typing && idlePlaces.length > 0}
    <section>
      <h3>{$t('places')}</h3>
      <div class="sp-facets">
        {#each idlePlaces as item (item.value)}
          <button
            type="button"
            aria-pressed={tokenSet.has(operatorToken('place', item.value))}
            onclick={() => toggleToken(operatorToken('place', item.value))}
          >
            {item.value}
            {#if showCounts}
              <small>{item.count.toLocaleString($locale ?? undefined)}</small>
            {/if}
          </button>
        {/each}
      </div>
    </section>
  {/if}

  <!-- FL-1870 (EXP-03): the review filters come last, and only those that would find something. -->
  {#if quickEnrichment.length > 0}
    <section>
      <h3>{$t('frameleaf_search_enrichment')}</h3>
      <div class="sp-facets">
        {#each quickEnrichment as item (item.value)}
          <button type="button" aria-pressed={enrichment === item.value} onclick={() => onToggleEnrichment(item.value)}>
            <Icon icon={ENRICHMENT_ICONS[item.icon]} size="14" aria-hidden={true} />
            {$t(item.labelKey)}
            {#if showCounts && enrichmentCounts[item.value] !== undefined}
              <small>{enrichmentCounts[item.value]?.toLocaleString($locale ?? undefined)}</small>
            {/if}
          </button>
        {/each}
      </div>
    </section>
  {/if}
</aside>

<style>
  .sp-side {
    overflow: auto;
    padding: var(--fl-space-4) var(--fl-space-5);
    display: grid;
    align-content: start;
    gap: var(--fl-space-5);
    border-inline-start: 1px solid var(--sp-edge);
    background: color-mix(in srgb, var(--fl-canvas) 30%, transparent);
    font-size: 13px;
  }
  .sp-side > section {
    min-width: 0;
  }
  button {
    font: inherit;
    color: inherit;
    cursor: pointer;
  }
  h3 {
    margin: 0 0 var(--fl-space-2);
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--fl-muted);
  }
  small {
    color: var(--fl-muted);
    font-variant-numeric: tabular-nums;
  }
  /* side: preview, histogram, facets */
  .sp-preview {
    margin: 0;
    display: grid;
    gap: var(--fl-space-2);
  }
  .sp-preview img {
    width: 100%;
    aspect-ratio: 4 / 3;
    object-fit: cover;
    border-radius: var(--fl-radius-control);
  }
  .sp-preview figcaption {
    display: grid;
    gap: var(--fl-space-half);
    overflow-wrap: anywhere;
  }
  .sp-preview figcaption span {
    color: var(--fl-muted);
  }
  .sp-histogram {
    display: flex;
    align-items: flex-end;
    gap: var(--fl-space-half);
    height: 64px;
  }
  .sp-histogram button {
    flex: 1;
    /* FL-1870: many years still fit the column; the chart never runs past its edge. */
    min-width: 0;
    height: var(--h);
    border: 0;
    padding: 0;
    border-radius: 3px 3px 1px 1px;
    background: color-mix(in srgb, var(--fl-accent) 55%, transparent);
    transition: background-color 120ms ease;
  }
  .sp-histogram button:hover {
    background: var(--fl-accent);
  }
  .sp-histogram button:disabled {
    background: var(--sp-row);
    cursor: default;
  }
  .sp-histogram-axis {
    display: flex;
    justify-content: space-between;
    margin-top: var(--fl-space-1);
    color: var(--fl-muted);
    font-size: 11px;
  }
  .sp-yours-note {
    display: flex;
    align-items: center;
    gap: var(--fl-space-1);
    margin-top: var(--fl-space-2);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .sp-facets,
  .sp-facet-people {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
  }
  .sp-facets button,
  .sp-facet-people button {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    padding: var(--fl-space-1) var(--fl-space-3);
    border: 1px solid var(--sp-edge);
    border-radius: 999px;
    background: transparent;
  }
  .sp-facet-people button {
    padding: var(--fl-space-1) var(--fl-space-2) var(--fl-space-1) var(--fl-space-1);
  }
  .sp-facets button:hover,
  .sp-facet-people button:hover {
    background: var(--sp-row);
  }
  .sp-facets button[aria-pressed='true'],
  .sp-facet-people button[aria-pressed='true'] {
    background: var(--sp-active);
    border-color: transparent;
  }

  @media (max-width: 760px) {
    .sp-side {
      border-inline-start: 0;
      border-top: 1px solid var(--sp-edge);
    }
    .sp-preview {
      display: none;
    }
  }
</style>
