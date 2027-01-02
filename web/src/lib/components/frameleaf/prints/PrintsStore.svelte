<script lang="ts">
  import Button from '$lib/components/frameleaf/Button.svelte';
  import PrintsProductCard from '$lib/components/frameleaf/prints/PrintsProductCard.svelte';
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import { t } from '$lib/frameleaf/american';
  import { printCountryChosen } from '$lib/frameleaf/prints/country';
  import {
    orderedCategories,
    searchProducts,
    type DesignStore,
    type StoreProduct,
    type StoreSort,
  } from '$lib/frameleaf/prints/design-store';
  import { locateCountry } from '$lib/frameleaf/prints/location';
  import type { PrintPhoto } from '$lib/frameleaf/prints/photos';
  import type { PrintsRoute } from '$lib/frameleaf/prints/route';
  import { Icon } from '@frameleaf/ui';
  import { mdiCrosshairsGps, mdiMagnify } from '@mdi/js';
  import { onDestroy } from 'svelte';

  /** The Shop tab (mock `shop`): everything that ships to this country, by category, with search and sorting. */
  let {
    store,
    photos,
    route,
    go,
    onCountry,
    onPickCountry,
  }: {
    store: DesignStore;
    /** A few of this person's own photos, to show on the products. */
    photos: PrintPhoto[];
    route: PrintsRoute;
    go: (route: PrintsRoute) => void;
    onCountry: (code: string) => void;
    /** Opens the list of countries; `reason` says why it was not asked for. */
    onPickCountry: (reason?: string) => void;
  } = $props();

  const SHOWN = 6;
  let query = $state('');
  let sort = $state<StoreSort>('pop');
  const asked = $derived(!!store.countryCode && printCountryChosen());
  let looking = $state(false);

  const categories = $derived(orderedCategories(store));
  const category = $derived(categories.find(({ id }) => id === route.category)?.id);
  const searching = $derived(!!query.trim() || sort !== 'pop');
  const found = $derived(searchProducts(store, query, sort, category));
  const sections = $derived(
    categories
      .filter(({ id }) => !category || id === category)
      .map((entry) => ({ ...entry, products: store.products.filter((product) => product.category === entry.id) })),
  );

  let asking = 0;
  onDestroy(() => asking++);
  async function locate() {
    const mine = ++asking;
    looking = true;
    const place = await locateCountry(store.countries);
    looking = false;
    // one that was picked meanwhile stays
    if (mine !== asking || printCountryChosen()) {
      return;
    }
    if (store.countries.some(({ code }) => code === place)) {
      onCountry(place);
    } else {
      onPickCountry(place);
    }
  }
</script>

{#snippet grid(products: StoreProduct[], six = false)}
  <div class="pb-shelf" class:is-six={six}>
    {#each products as product (product.id)}
      <PrintsProductCard
        {product}
        {store}
        photo={photos[store.products.indexOf(product) % photos.length]}
        onOpen={() => go({ view: 'product', product: product.id })}
      />
    {/each}
  </div>
{/snippet}

{#if !asked}
  <section class="pb-where" aria-labelledby="pb-where">
    <Icon icon={mdiCrosshairsGps} size="28" aria-hidden={true} />
    <div>
      <h2 id="pb-where">{$t('frameleaf_prints_store_where')}</h2>
      <p class="pb-muted">{$t('frameleaf_prints_store_where_text')}</p>
    </div>
    <div class="pb-row">
      <Button variant="primary" disabled={looking} onclick={() => void locate()}
        >{$t('frameleaf_prints_store_use_location')}</Button
      >
      <Button onclick={() => (asking++, onPickCountry())}>{$t('frameleaf_prints_store_choose_country')}</Button>
    </div>
  </section>
{/if}
<nav class="pb-cats" aria-label={$t('frameleaf_prints_store_categories')}>
  <button type="button" aria-current={category ? undefined : 'page'} onclick={() => go({ view: 'home' })}
    >{$t('frameleaf_prints_store_all')}</button
  >
  {#each categories as entry (entry.id)}
    <button
      type="button"
      aria-current={category === entry.id ? 'page' : undefined}
      onclick={() => go({ view: 'home', category: entry.id })}>{entry.name}</button
    >
  {/each}
</nav>
<div class="pb-shop-tools">
  <label class="pb-search">
    <Icon icon={mdiMagnify} size="20" aria-hidden={true} />
    <input
      type="search"
      bind:value={query}
      placeholder={$t('frameleaf_prints_store_search')}
      aria-label={$t('frameleaf_prints_store_search')}
    />
  </label>
  <select class="pb-select" bind:value={sort} aria-label={$t('frameleaf_prints_store_sort')}>
    <option value="pop">{$t('frameleaf_prints_store_sort_pop')}</option>
    <option value="low">{$t('frameleaf_prints_store_sort_low')}</option>
    <option value="high">{$t('frameleaf_prints_store_sort_high')}</option>
  </select>
</div>

{#if searching}
  <section class="pb-section" aria-live="polite">
    {#if found.length > 0}
      <h2>{$t('frameleaf_prints_store_count', { values: { count: found.length } })}</h2>
      {@render grid(found)}
    {:else}
      <h2>{$t('frameleaf_prints_store_no_match', { values: { query: query.trim() } })}</h2>
      <p class="pb-muted">{$t('frameleaf_prints_store_no_match_hint')}</p>
    {/if}
  </section>
{:else}
  {#each sections as { id, name, products } (id)}
    <section class="pb-section" aria-labelledby="pb-cat-{id}">
      <div class="pb-section-head">
        <h2 id="pb-cat-{id}">{$headingName(name)}</h2>
        {#if !category && products.length > SHOWN}
          <button type="button" class="pb-link" onclick={() => go({ view: 'home', category: id })}
            >{$t('frameleaf_prints_store_see_all', { values: { count: products.length } })}</button
          >
        {/if}
      </div>
      {@render grid(category ? products : products.slice(0, SHOWN), !category)}
    </section>
  {/each}
{/if}
<p class="pb-shop-foot">{$t('frameleaf_prints_store_foot')}</p>
