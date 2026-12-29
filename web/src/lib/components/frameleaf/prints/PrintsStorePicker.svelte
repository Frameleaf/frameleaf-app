<script lang="ts">
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import PrintsNotice from '$lib/components/frameleaf/prints/PrintsNotice.svelte';
  import { printsApi, type PrintPickupStore } from '$lib/frameleaf/prints/api';
  import { Icon } from '@frameleaf/ui';
  import { mdiMapMarkerOutline } from '@mdi/js';
  import { untrack } from 'svelte';
  import { t } from '$lib/frameleaf/american';

  let {
    selected = $bindable<PrintPickupStore | null>(null),
    zip = $bindable(''),
  }: {
    selected?: PrintPickupStore | null;
    /** The ZIP code the stores are near: the buyer's own, or the last one searched for here. */
    zip?: string;
  } = $props();

  let query = $state('');
  let searching = $state(false);
  let searched = $state(false);
  let failed = $state(false);
  let stores = $state<PrintPickupStore[]>([]);

  let searchRequestId = 0;

  // The stores near the buyer's address show without being asked for, and again when that address changes.
  $effect(() => {
    query = zip;
    stores = [];
    searched = false;
    if (zip) {
      void untrack(() => search(zip));
    } else {
      // An answer still on its way is for a ZIP code that is gone.
      searchRequestId++;
      searching = false;
    }
  });

  function submit(event: Event) {
    event.preventDefault();
    const typed = /^\d{5}/.exec(query.trim())?.[0];
    if (!typed) {
      return;
    }
    if (typed === zip) {
      void search(zip);
    } else {
      zip = typed;
    }
  }

  async function search(postcode: string) {
    const requestId = ++searchRequestId;
    searching = true;
    failed = false;
    try {
      const res = await printsApi.searchStores({ countryCode: 'US', postcode });
      if (requestId !== searchRequestId) {
        return;
      }
      stores = res.stores;
      searched = true;
      if (stores.length === 0) {
        selected = null;
      } else if (!selected || stores.every((s) => s.storeNumber !== selected?.storeNumber)) {
        selected = stores[0];
      }
    } catch {
      if (requestId !== searchRequestId) {
        return;
      }
      failed = true;
    } finally {
      if (requestId === searchRequestId) {
        searching = false;
      }
    }
  }
</script>

<section class="pb-card" aria-labelledby="pb-store-picker-title">
  <h2 id="pb-store-picker-title">{$headingName($t('frameleaf_prints_pickup_choose_store'))}</h2>
  <form class="pb-store-search" onsubmit={submit}>
    <label for="pb-store-query">{$t('frameleaf_prints_pickup_search_label')}</label>
    <input id="pb-store-query" type="text" inputmode="numeric" autocomplete="off" maxlength="10" bind:value={query} />
    <Button type="submit" disabled={searching || !/^\d{5}(-\d{4})?$/.test(query.trim())}>
      <Icon icon={mdiMapMarkerOutline} size="18" aria-hidden={true} />
      {searching ? $t('frameleaf_prints_pickup_searching') : $t('frameleaf_prints_pickup_find_stores')}
    </Button>
  </form>

  {#if failed}
    <PrintsNotice tone="danger" title={$t('frameleaf_prints_pickup_search_failed')} />
  {/if}

  {#if stores.length > 0}
    <div class="pb-options" role="radiogroup" aria-label={$t('frameleaf_prints_pickup_stores_label')}>
      {#each stores as store (store.storeNumber)}
        <button
          type="button"
          role="radio"
          aria-checked={selected?.storeNumber === store.storeNumber}
          class="pb-option"
          onclick={() => (selected = store)}
        >
          <span class="pb-radio"></span>
          <span>
            <strong>{store.name}</strong>
            <small>{store.address}, {store.city}, {store.state} {store.postcode}</small>
            {#if store.hours || store.readyEstimate}
              <small>
                {[store.readyEstimate, store.hours].filter(Boolean).join(' · ')}
              </small>
            {/if}
          </span>
          {#if store.distanceMiles !== null && store.distanceMiles !== undefined}
            <b>{$t('frameleaf_prints_pickup_distance_miles', { values: { miles: store.distanceMiles.toFixed(1) } })}</b>
          {/if}
        </button>
      {/each}
    </div>
  {:else if searched && !searching}
    <p class="pb-muted">{$t('frameleaf_prints_pickup_no_stores')}</p>
  {/if}
</section>
