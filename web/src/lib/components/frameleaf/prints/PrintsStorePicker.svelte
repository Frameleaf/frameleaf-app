<script lang="ts">
  import Button from '$lib/components/frameleaf/Button.svelte';
  import PrintsNotice from '$lib/components/frameleaf/prints/PrintsNotice.svelte';
  import { printsApi, type PrintPickupStore } from '$lib/frameleaf/prints/api';
  import { Icon } from '@frameleaf/ui';
  import { mdiMapMarkerOutline, mdiStoreOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';

  let {
    selected = $bindable<PrintPickupStore | null>(null),
    initialQuery = '',
  }: {
    selected?: PrintPickupStore | null;
    initialQuery?: string;
  } = $props();

  let query = $state(initialQuery);
  let searching = $state(false);
  let searched = $state(false);
  let failed = $state(false);
  let stores = $state<PrintPickupStore[]>([]);

  let searchRequestId = 0;

  async function search(event?: Event) {
    event?.preventDefault();
    const trimmed = query.trim();
    if (!trimmed) {
      return;
    }
    const requestId = ++searchRequestId;
    searching = true;
    failed = false;
    try {
      const isZip = /^\d{5}(-\d{4})?$/.test(trimmed);
      const res = await printsApi.searchStores({
        countryCode: 'US',
        postcode: isZip ? trimmed : undefined,
        city: isZip ? undefined : trimmed,
      });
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
  <h2 id="pb-store-picker-title">{$t('frameleaf_prints_pickup_choose_store')}</h2>
  <p class="pb-muted">{$t('frameleaf_prints_pickup_choose_store_hint')}</p>

  <form class="pb-store-search" onsubmit={(event) => void search(event)}>
    <label class="pb-sr" for="pb-store-query">{$t('frameleaf_prints_pickup_search_label')}</label>
    <input
      id="pb-store-query"
      type="text"
      autocomplete="postal-code"
      placeholder={$t('frameleaf_prints_pickup_search_placeholder')}
      bind:value={query}
    />
    <Button variant="primary" type="submit" disabled={searching || !query.trim()}>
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
            <strong>
              <Icon icon={mdiStoreOutline} size="16" aria-hidden={true} />
              {store.name}
            </strong>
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
