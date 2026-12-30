<script lang="ts">
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import { matchesPhoto, printPhoto, type PrintPhoto } from '$lib/frameleaf/prints/photos';
  import { monthNames, tooSmallToPrint } from '$lib/frameleaf/prints/prints';
  import { locale } from '$lib/stores/preferences.store';
  import { photoSearchSteps, type PhotoSearchStep } from '$lib/frameleaf/photo-search';
  import { loadFilterPanelOptions, type FilterPanelOptions } from '$lib/frameleaf/search-options';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import {
    AssetVisibility,
    searchAssets,
    SearchFacetField,
    searchFacets,
    searchSmart,
    type AssetResponseDto,
    type SearchFilter,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiCheck, mdiMagnify } from '@mdi/js';
  import { onDestroy } from 'svelte';
  import { t } from '$lib/frameleaf/american';

  /**
   * Choose one photo, or several (mock `PhotoPicker`). The search field has the cursor when it opens
   * (standing owner rule: pickers focus their field). With a `pool` it searches those photos (a book's
   * album); without one it searches the library: names first, then photos that look like the words
   * (`photo-search.ts`). Videos, a partner's Locked photos and photos too small to print can't be chosen.
   */
  let {
    title,
    multiple = false,
    pool,
    // never Locked photos, nor the hidden video half of a live photo
    only = { visibility: { in: [AssetVisibility.Timeline, AssetVisibility.Archive] } },
    month,
    current,
    hint,
    printable,
    smallPixels = 1600,
    onPick,
    onClose,
  }: {
    title: string;
    multiple?: boolean;
    pool?: PrintPhoto[];
    /** What to look for in the library; anything when left out. */
    only?: Pick<SearchFilter, 'type' | 'visibility'>;
    /** A month to offer as a button, 0 for January. */
    month?: number;
    current?: string | null;
    hint?: string;
    /** The catalogue's products and quality threshold, to tell which photos can't be printed at all. */
    printable?: { products: { sizes: { long: number; short: number }[] }[]; goodPpi: number };
    /** Photos with a long edge under this are marked Small photo. */
    smallPixels?: number;
    onPick: (photos: PrintPhoto[]) => void;
    onClose: () => void;
  } = $props();

  const PAGE_SIZE = 100;

  let open = $state(true);
  let query = $state('');
  let picked = $state<PrintPhoto[]>([]);
  let found = $state<PrintPhoto[]>([]);
  let loading = $state(false);
  let failed = $state(false);
  const months = $derived(monthNames($locale));
  const shown = $derived(pool ? pool.filter((photo) => matchesPhoto(photo, query, months)) : found);

  let options = $state.raw<FilterPanelOptions>();
  let people = $state.raw<{ id: string; name: string }[]>([]);
  let favorites = $state(false);
  let inMonth = $state(false);
  let chosenPeople = $state.raw<string[]>([]);
  /** The searches still to read, the current one first, and where it goes on. */
  let steps = $state.raw<PhotoSearchStep[]>([]);
  let cursor: string | undefined;
  /** A new search keeps the photos of the last one on screen until it has its own. */
  let startOver = false;
  let end = $state<HTMLElement>();

  const base = $derived.by((): SearchFilter => ({
    ...only,
    trashedAt: { eq: null },
    ...(favorites && { isFavorite: { eq: true } }),
    ...(chosenPeople.length > 0 && { personIds: { all: chosenPeople } }),
  }));

  let timer: ReturnType<typeof setTimeout> | undefined;
  let request = 0;

  /** Reads on until there is something new to show, or nothing more to read. */
  async function more(ticket: number) {
    loading = true;
    failed = false;
    try {
      for (let added = 0; added === 0 && steps.length > 0;) {
        const [{ filter, query: looks }] = steps;
        const page = { filter, size: PAGE_SIZE, withExif: true, cursor };
        let items: AssetResponseDto[] = [];
        let next: string | null = null;
        try {
          const { assets } = looks
            ? await searchSmart({ smartSearchDto: { ...page, query: looks } })
            : await searchAssets({ metadataSearchDto: page });
          items = assets.items;
          next = assets.nextCursor;
        } catch (error) {
          // Photos already found by name stay when the search by looks does not answer.
          if (!looks || startOver || found.length === 0) {
            throw error;
          }
        }
        if (ticket !== request) {
          return;
        }
        const kept = startOver ? [] : found;
        startOver = false;
        const known = new Set(kept.map(({ id }) => id));
        const fresh = items.filter(({ id }) => !known.has(id)).map((asset) => printPhoto(asset));
        found = [...kept, ...fresh];
        added = fresh.length;
        cursor = next ?? undefined;
        // A handful of photos found by name is followed at once by those that look like the words.
        if (!next) {
          steps = steps.slice(1);
          added = found.length < PAGE_SIZE / 4 ? 0 : added;
        }
      }
    } catch {
      if (ticket === request) {
        found = startOver ? [] : found;
        failed = true;
      }
    } finally {
      if (ticket === request) {
        loading = false;
      }
    }
  }

  function search(words: string) {
    const ticket = ++request;
    steps = photoSearchSteps({
      text: words,
      base,
      month: inMonth ? month : undefined,
      options,
      favorites: [$t('favorites'), 'favorites', 'favorite', 'favourites', 'favourite'],
      smart: featureFlagsManager.value.smartSearch,
      year: new Date().getFullYear(),
    });
    cursor = undefined;
    startOver = true;
    void more(ticket);
  }

  $effect(() => {
    if (pool) {
      return;
    }
    // Names can be searched once they are read; until then the box finds file names and looks.
    void loadFilterPanelOptions()
      .then((loaded) => (options = loaded))
      .catch(() => {});
    void searchFacets({
      searchFacetsDto: {
        filter: { ...only, trashedAt: { eq: null } },
        facets: [SearchFacetField.People],
        facetLimit: 8,
      },
    })
      .then(({ facets }) => {
        people = (facets[0]?.counts ?? [])
          .flatMap(({ value, label }) => (label ? [{ id: value, name: label }] : []))
          .slice(0, 4);
      })
      .catch(() => {});
  });

  let typed = '';
  $effect(() => {
    if (pool) {
      return;
    }
    const words = query;
    // read here, so a button or the names arriving search again
    void [base, inMonth, words.trim() && options];
    clearTimeout(timer);
    timer = setTimeout(() => search(words), words === typed ? 0 : 300);
    typed = words;
  });
  $effect(() => {
    // set up again after every page, so an end that is still in view asks for the next one
    if (!end || loading || failed || steps.length === 0 || typeof IntersectionObserver === 'undefined') {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          void more(request);
        }
      },
      { rootMargin: '400px' },
    );
    observer.observe(end);
    return () => observer.disconnect();
  });
  onDestroy(() => {
    clearTimeout(timer);
    request++;
  });

  const tiny = (photo: PrintPhoto) =>
    !photo.isVideo && !!printable && tooSmallToPrint(photo, printable.products, printable.goodPpi);
  const isPicked = (photo: PrintPhoto) => picked.some((entry) => entry.id === photo.id);

  function choose(photo: PrintPhoto) {
    if (photo.partnerLocked) {
      return;
    }
    if (!multiple) {
      onPick([photo]);
      open = false;
      return;
    }
    picked = isPicked(photo) ? picked.filter((entry) => entry.id !== photo.id) : [...picked, photo];
  }
</script>

<Dialog bind:open {title} closeLabel={$t('close')} size="wide" onClosed={onClose}>
  <div class="pb-picker">
    <label class="pb-search">
      <Icon icon={mdiMagnify} size="18" aria-hidden={true} />
      <span class="pb-sr">{$t('frameleaf_prints_search_photos')}</span>
      <input
        data-initial-focus
        type="search"
        bind:value={query}
        placeholder={$t(pool ? 'frameleaf_prints_search_photos_placeholder' : 'frameleaf_photo_search_placeholder')}
      />
    </label>
    {#if !pool}
      <div class="pb-chips" role="group" aria-label={$t('frameleaf_quick_filters_label')}>
        <button type="button" aria-pressed={favorites} onclick={() => (favorites = !favorites)}
          >{$t('favorites')}</button
        >
        {#if month !== undefined}
          <button type="button" aria-pressed={inMonth} onclick={() => (inMonth = !inMonth)}>{months[month]}</button>
        {/if}
        {#each people as { id, name } (id)}
          {@const on = chosenPeople.includes(id)}
          <button
            type="button"
            aria-pressed={on}
            onclick={() => (chosenPeople = on ? chosenPeople.filter((entry) => entry !== id) : [...chosenPeople, id])}
            >{name}</button
          >
        {/each}
      </div>
    {/if}
    {#if hint}<p class="pb-muted">{hint}</p>{/if}
    {#if shown.length}
      <ul class="pb-picker-grid" aria-busy={loading}>
        {#each shown as photo (photo.id)}
          {@const small = tiny(photo)}
          <li>
            <button
              type="button"
              disabled={photo.partnerLocked || photo.isVideo || small}
              aria-pressed={multiple ? isPicked(photo) : undefined}
              aria-current={photo.id === current ? 'true' : undefined}
              onclick={() => choose(photo)}
            >
              <img src={photo.thumb} alt="" loading="lazy" />
              <span>{photo.name}</span>
              {#if photo.partnerLocked}<small>{$t('frameleaf_prints_unprintable_partner')}</small>
              {:else if photo.isVideo}<small>{$t('frameleaf_prints_picker_video')}</small>
              {:else if small}<small>{$t('frameleaf_prints_picker_too_small')}</small>
              {:else if Math.max(photo.width, photo.height) < smallPixels}<small
                  >{$t('frameleaf_prints_picker_small')}</small
                >{/if}
              {#if multiple && isPicked(photo)}<i><Icon icon={mdiCheck} size="14" aria-hidden={true} /></i>{/if}
            </button>
          </li>
        {/each}
      </ul>
      <div bind:this={end}></div>
    {/if}
    {#if failed}
      <p class="pb-muted pb-none" role="alert">{$t('frameleaf_prints_photos_failed')}</p>
    {:else if shown.length === 0 && !loading}
      <p class="pb-muted pb-none">
        {query.trim()
          ? $t('frameleaf_prints_picker_no_match', { values: { query: query.trim() } })
          : $t('frameleaf_prints_picker_none')}
      </p>
    {/if}
  </div>
  {#snippet actions()}
    {#if multiple}
      <span class="pb-muted pb-grow"
        >{picked.length > 0
          ? $t('frameleaf_prints_picker_chosen', { values: { count: picked.length } })
          : $t('frameleaf_prints_picker_nothing_chosen')}</span
      >
      <Button onclick={() => (open = false)}>{$t('cancel')}</Button>
      <Button
        variant="primary"
        disabled={picked.length === 0}
        onclick={() => {
          onPick(picked);
          open = false;
        }}>{$t('frameleaf_prints_continue')}</Button
      >
    {:else}
      <Button onclick={() => (open = false)}>{$t('cancel')}</Button>
    {/if}
  {/snippet}
</Dialog>
