<script lang="ts">
  import Button from '$lib/components/frameleaf/Button.svelte';
  import PrintsPhotoPicker from '$lib/components/frameleaf/prints/PrintsPhotoPicker.svelte';
  import PrintsProductCard from '$lib/components/frameleaf/prints/PrintsProductCard.svelte';
  import PrintsQty from '$lib/components/frameleaf/prints/PrintsQty.svelte';
  import ProductOptions from '$lib/components/frameleaf/prints/ProductOptions.svelte';
  import ProductPicture from '$lib/components/frameleaf/prints/ProductPicture.svelte';
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import { t } from '$lib/frameleaf/american';
  import { formatMoney } from '$lib/frameleaf/number-format';
  import { sampleSide } from '$lib/frameleaf/prints/design';
  import { chosenVariant, type DesignStore } from '$lib/frameleaf/prints/design-store';
  import { mayDesign, type PrintPhoto } from '$lib/frameleaf/prints/photos';
  import type { PrintsRoute } from '$lib/frameleaf/prints/route';
  import { locale } from '$lib/stores/preferences.store';
  import { Icon } from '@frameleaf/ui';
  import { mdiArrowLeft, mdiCheck, mdiCheckCircleOutline, mdiTruckOutline } from '@mdi/js';

  /** One product (mock `product`): its size, colour and price, with a photo of this person's on it. */
  let {
    store,
    photos,
    route,
    go,
    onMakeBook,
  }: {
    store: DesignStore;
    photos: PrintPhoto[];
    route: PrintsRoute;
    go: (route: PrintsRoute) => void;
    /** Books are laid out from an album first. */
    onMakeBook: (productId: string, variantId: string, copies: number) => void;
  } = $props();

  const STRIP = 10;
  let opened = $state<PrintPhoto[]>([]);
  let picking = $state(false);
  const product = $derived(store.products.find(({ id }) => id === route.product));
  let variantId = $derived(product && route.variant);
  let copies = $state(1);
  /** Undefined until something is picked: the first photo is shown. */
  let chosen = $state<string[]>();

  const country = $derived(store.countries.find(({ code }) => code === store.countryCode)?.name ?? store.countryCode);
  const category = $derived(store.categories.find(({ id }) => id === product?.category));
  const variant = $derived(product && chosenVariant(product, variantId));
  const strip = $derived(
    [...opened, ...photos.filter(({ id }) => opened.every((photo) => photo.id !== id))].filter((photo) =>
      mayDesign(photo),
    ),
  );
  const shown = $derived(strip.filter(({ id }, at) => chosen?.includes(id) ?? at === 0));
  const photo = $derived(shown.at(-1));
  /** Prints are ordered by the photo; everything else is one design. */
  const many = $derived(product?.id === 'prints');
  const sample = $derived(product && variant && sampleSide(product, variant, photo));
  const least = $derived(variant?.minQuantity ?? 1);
  const quantity = $derived(Math.max(copies, least));
  const pieces = $derived(quantity * (many ? Math.max(1, shown.length) : 1));
  const others = $derived(
    store.products.filter((entry) => entry.category === product?.category && entry.id !== product?.id).slice(0, 6),
  );
  const money = (cents: number) => formatMoney(cents, store.currency, $locale);

  function toggle(id: string) {
    if (many) {
      const now = shown.map((entry) => entry.id);
      chosen = now.includes(id) ? now.filter((entry) => entry !== id) : [...now, id];
    } else {
      chosen = [id];
    }
  }
  function design() {
    if (!product || !variant) {
      return;
    }
    if (product.designer === 'book') {
      onMakeBook(product.id, variant.id, quantity);
      return;
    }
    const ids = shown.map(({ id }) => id).join(',');
    go(
      many && shown.length > 1
        ? {
            view: 'order',
            step: 'product',
            photos: ids,
            product: product.id,
            variant: [variant.options.size, variant.options.finish].join(','),
            ...(quantity > 1 && { copies: String(quantity) }),
          }
        : {
            view: 'design',
            product: product.id,
            variant: variant.id,
            ...(ids && { photos: ids }),
            ...(quantity > 1 && { copies: String(quantity) }),
          },
    );
  }
</script>

<button
  type="button"
  class="pb-link is-back"
  onclick={() => go({ view: 'home', ...(product && { category: product.category }) })}
  ><Icon icon={mdiArrowLeft} size="18" aria-hidden={true} />{category?.name ??
    $t('frameleaf_prints_store_shop')}</button
>
{#if product && variant}
  <div class="pb-detail">
    <div>
      <span class="pb-wall is-large">
        {#if sample}
          <ProductPicture
            {product}
            {variant}
            country={store.countryCode}
            {...sample}
            photos={photo ? { [photo.id]: photo } : {}}
            label={$t('frameleaf_prints_store_with_photo', { values: { product: product.name } })}
          />
        {/if}
      </span>
      <div class="pb-own" role="group" aria-label={$t('frameleaf_prints_store_your_photos')}>
        {#each strip.slice(0, STRIP) as entry (entry.id)}
          {@const on = shown.includes(entry)}
          <button type="button" aria-pressed={on} aria-label={entry.name} onclick={() => toggle(entry.id)}>
            <img src={entry.thumb} alt="" />
            {#if on}<Icon icon={mdiCheck} size="16" aria-hidden={true} />{/if}
          </button>
        {/each}
      </div>
      <p class="pb-muted">
        {many
          ? $t('frameleaf_prints_store_pick_photos', { values: { count: shown.length } })
          : $t('frameleaf_prints_store_pick_photo')}
        <button type="button" class="pb-link" onclick={() => (picking = true)}
          >{$t('frameleaf_prints_store_open_library')}</button
        >
      </p>
    </div>
    <div class="pb-detail-info">
      <div>
        <h2>{product.name}</h2>
        <p class="pb-muted">{product.blurb}</p>
      </div>
      <ProductOptions {product} {variant} unitSystem={store.unitSystem} onVariant={(id) => (variantId = id)} />
      <div aria-live="polite">
        <p class="pb-price">{money(variant.price * pieces)}</p>
        {#if pieces > 1}
          <p class="pb-muted">{$t('frameleaf_prints_store_each', { values: { price: money(variant.price) } })}</p>
        {/if}
      </div>
      {#if least > 1}<p class="pb-muted">{$t('frameleaf_prints_store_least', { values: { count: least } })}</p>{/if}
      {#if variant.areas.length > 0}
        <div class="pb-buy">
          <PrintsQty
            value={quantity}
            min={least}
            label={$t('frameleaf_prints_copies_of', { values: { name: product.name } })}
            onChange={(next) => (copies = next)}
          />
          <Button variant="primary" onclick={design}
            >{many ? $t('frameleaf_prints_store_design_prints') : $t('frameleaf_prints_store_design')}</Button
          >
        </div>
      {:else}
        <p class="pb-warn">{$t('frameleaf_prints_store_soon')}</p>
      {/if}
      <ul class="pb-promises">
        <li>
          <Icon icon={mdiTruckOutline} size="20" aria-hidden={true} />
          {$t('frameleaf_prints_store_delivery_note', { values: { country } })}
        </li>
        <li>
          <Icon icon={mdiCheckCircleOutline} size="20" aria-hidden={true} />
          {$t('frameleaf_prints_reprint_promise')}
        </li>
      </ul>
    </div>
  </div>
  {#if others.length > 0}
    <section class="pb-section">
      <h2>{$t('frameleaf_prints_store_more_in', { values: { category: category?.name ?? '' } })}</h2>
      <div class="pb-shelf is-six">
        {#each others as entry, index (entry.id)}
          <PrintsProductCard
            product={entry}
            {store}
            photo={photos[index % photos.length]}
            onOpen={() => go({ view: 'product', product: entry.id })}
          />
        {/each}
      </div>
    </section>
  {/if}
{:else}
  <section class="pb-section">
    <h2>{$headingName($t('frameleaf_prints_store_not_here', { values: { country } }))}</h2>
    <p class="pb-muted">{$t('frameleaf_prints_store_not_here_text')}</p>
  </section>
{/if}

{#if picking}
  <PrintsPhotoPicker
    title={$t('frameleaf_prints_choose_photos')}
    multiple={many}
    onPick={(picked) => {
      opened = [...picked, ...opened.filter(({ id }) => picked.every((photo) => photo.id !== id))];
      chosen = picked.map(({ id }) => id);
    }}
    onClose={() => (picking = false)}
  />
{/if}
