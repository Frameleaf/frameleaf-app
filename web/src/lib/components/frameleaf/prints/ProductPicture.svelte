<script lang="ts">
  import DesignView from '$lib/components/frameleaf/prints/designer/DesignView.svelte';
  import type { DesignPhotos, DesignSide, PrintDesign } from '$lib/frameleaf/prints/design';
  import {
    productPictureUrl,
    type DesignArea,
    type StoreProduct,
    type StoreVariant,
  } from '$lib/frameleaf/prints/design-store';
  import { cornerMatrix } from '$lib/frameleaf/prints/product-picture';

  /** A product with a design on it: on the store's own picture where it has one, else the side by itself. */
  let {
    product,
    variant,
    country,
    side,
    area,
    photos,
    calendar,
    holidays,
    label,
  }: {
    product: StoreProduct;
    variant: StoreVariant;
    country: string;
    side: DesignSide;
    area: DesignArea;
    photos: DesignPhotos;
    calendar?: PrintDesign['calendar'];
    holidays?: Record<string, unknown>;
    label?: string;
  } = $props();

  let failed = $state<string>();
  let width = $state(0);
  let height = $state(0);
  const picture = $derived(
    side.areaId === 'back' || variant.pictureId === failed
      ? undefined
      : product.pictures.find(({ id }) => id === variant.pictureId),
  );
  const shape = $derived(area.widthMm / area.heightMm);
</script>

<span
  class="pb-shot"
  role={label ? 'img' : undefined}
  aria-label={label}
  aria-hidden={label ? undefined : 'true'}
  bind:clientWidth={width}
  bind:clientHeight={height}
>
  {#if picture}
    <img src={productPictureUrl(picture.id, country)} alt="" onerror={() => (failed = picture.id)} />
    {#if picture.place}
      <span
        class="pb-shot-design"
        style:width="{200 * shape}px"
        style:height="200px"
        style:transform={cornerMatrix(200 * shape, 200, picture.place, { width, height })}
      >
        <DesignView {side} {area} {photos} productId={product.id} />
      </span>
    {/if}
  {:else}
    <span class="pb-shot-flat">
      <DesignView {side} {area} {photos} {calendar} {holidays} productId={product.id} />
    </span>
  {/if}
</span>
