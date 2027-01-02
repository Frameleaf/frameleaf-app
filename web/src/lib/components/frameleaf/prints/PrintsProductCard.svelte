<script lang="ts">
  import ProductPicture from '$lib/components/frameleaf/prints/ProductPicture.svelte';
  import { t } from '$lib/frameleaf/american';
  import { formatMoney } from '$lib/frameleaf/number-format';
  import { sampleSide } from '$lib/frameleaf/prints/design';
  import { fromPrice, type DesignStore, type StoreProduct } from '$lib/frameleaf/prints/design-store';
  import type { PrintPhoto } from '$lib/frameleaf/prints/photos';
  import { locale } from '$lib/stores/preferences.store';

  let {
    product,
    store,
    photo,
    onOpen,
  }: { product: StoreProduct; store: DesignStore; photo?: PrintPhoto; onOpen: () => void } = $props();

  const variant = $derived(product.variants[0]);
  const sample = $derived(sampleSide(product, variant, photo));
  const from = $derived(fromPrice(product));
  const price = $derived(formatMoney(from.price, store.currency, $locale));
</script>

<button type="button" class="pb-item" onclick={onOpen}>
  <span class="pb-wall">
    {#if sample}
      <ProductPicture
        {product}
        {variant}
        country={store.countryCode}
        {...sample}
        photos={photo ? { [photo.id]: photo } : {}}
      />
    {/if}
  </span>
  <b>{product.name}</b>
  <span class="pb-muted">{product.blurb}</span>
  <strong>{from.varies ? $t('frameleaf_prints_from', { values: { price } }) : price}</strong>
</button>
