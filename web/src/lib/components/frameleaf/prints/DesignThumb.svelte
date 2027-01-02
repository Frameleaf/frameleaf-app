<script lang="ts">
  import ProductPicture from '$lib/components/frameleaf/prints/ProductPicture.svelte';
  import type { PrintProject } from '$lib/frameleaf/prints/api';
  import { coverSide, sideAreas, type DesignPhotos, type PrintDesign } from '$lib/frameleaf/prints/design';
  import { chosenVariant, type DesignStore } from '$lib/frameleaf/prints/design-store';
  import { loadPhotosById } from '$lib/frameleaf/prints/pool';

  /** A small picture of a saved design. A product this country's store does not have shows its photo. */
  let { project, store }: { project: PrintProject | undefined; store: DesignStore | undefined } = $props();

  let photos = $state<DesignPhotos>({});
  const design = $derived(project?.design?.document as PrintDesign | undefined);
  const product = $derived(store?.products.find(({ id }) => id === design?.productId));
  const side = $derived(design && coverSide(design));
  const variant = $derived(design && product && chosenVariant(product, design.variantId));
  const area = $derived(design && variant && sideAreas(variant, design.turned).find(({ id }) => id === side?.areaId));

  const first = $derived(Object.values(photos)[0]);

  $effect(() => {
    const ids = side?.elements.flatMap((element) =>
      element.t === 'image' && element.assetId ? [element.assetId] : [],
    );
    if (ids?.length) {
      void loadPhotosById([...new Set(ids)], new Map()).then(
        (found) => (photos = Object.fromEntries(found.map((photo) => [photo.id, { ...photo, image: photo.thumb }]))),
      );
    }
  });
</script>

{#if design && store && product && variant && side && area}
  <ProductPicture {product} {variant} country={store.countryCode} {side} {area} {photos} calendar={design.calendar} />
{:else if first}
  <img class="pb-cut" src={first.image} alt="" />
{/if}
