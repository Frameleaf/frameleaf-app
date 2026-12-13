<script lang="ts">
  import { GALLERY_MAX_COPIES } from '$lib/frameleaf/prints/checkout';
  import PrintThumb from '$lib/components/frameleaf/prints/PrintThumb.svelte';
  import PrintsEmpty from '$lib/components/frameleaf/prints/PrintsEmpty.svelte';
  import PrintsQty from '$lib/components/frameleaf/prints/PrintsQty.svelte';
  import type { GalleryPrintProducts } from '$lib/frameleaf/prints/api';
  import { clientTotals, clientUnit, type ClientLine } from '$lib/frameleaf/prints/store';
  import { mdiCartOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';

  /** The client's basket (mock `ClientBuyPrints`, basket step): each line at the studio's price, the subtotal. */
  let {
    store,
    lines = $bindable(),
    photoName,
    photoSrc,
    shapeOf,
    money,
  }: {
    store: GalleryPrintProducts;
    lines: ClientLine[];
    photoName: (captureId: string) => string;
    photoSrc: (captureId: string) => string;
    shapeOf: (captureId: string) => { width: number; height: number };
    money: (cents: number) => string;
  } = $props();

  const subtotal = $derived(clientTotals(store, lines, '').subtotal);

  function describe(line: ClientLine) {
    const product = store.products.find((entry) => entry.id === line.productId);
    const size = product?.sizes.find((entry) => entry.id === line.sizeId);
    const option = size?.options.find((entry) => entry.id === line.optionId);
    return {
      size,
      title:
        line.productId === 'prints'
          ? $t('frameleaf_clients_print_line_print', { values: { size: size?.label ?? '' } })
          : $t('frameleaf_clients_print_line_product', {
              values: { product: product?.name ?? '', size: size?.label ?? '' },
            }),
      detail: $t('frameleaf_clients_print_line_detail', {
        values: { photo: photoName(line.captureId), label: product?.optionLabel ?? '', option: option?.label ?? '' },
      }),
    };
  }
</script>

{#if lines.length}
  <ul class="pb-lines">
    {#each lines as line (line.id)}
      {@const about = describe(line)}
      <li class="pb-line">
        <span class="pb-line-thumb">
          <PrintThumb
            src={photoSrc(line.captureId)}
            width={shapeOf(line.captureId).width}
            height={shapeOf(line.captureId).height}
            paper={about.size}
            crop={line.crop}
            productId={line.productId}
            size={88}
          />
        </span>
        <div class="pb-line-text">
          <strong>{about.title}</strong>
          <small>{about.detail}</small>
          <div class="pb-row">
            <button
              type="button"
              class="pb-link"
              aria-label={$t('frameleaf_clients_print_remove_line', { values: { title: about.title } })}
              onclick={() => (lines = lines.filter((entry) => entry.id !== line.id))}>{$t('remove')}</button
            >
          </div>
        </div>
        <PrintsQty
          max={GALLERY_MAX_COPIES}
          value={line.quantity}
          onChange={(quantity) =>
            (lines = lines.map((entry) => (entry.id === line.id ? { ...entry, quantity } : entry)))}
          label={$t('frameleaf_clients_print_copies_of', { values: { photo: photoName(line.captureId) } })}
        />
        <b class="pb-line-price">{money((clientUnit(store.products, line) ?? 0) * line.quantity)}</b>
      </li>
    {/each}
  </ul>
  <dl class="pb-sums">
    <div>
      <dt>{$t('frameleaf_clients_print_subtotal')}</dt>
      <dd>{money(subtotal)}</dd>
    </div>
    <div>
      <dt>{$t('frameleaf_clients_print_delivery_and_tax')}</dt>
      <dd>{$t('frameleaf_clients_print_added_at_checkout')}</dd>
    </div>
  </dl>
{:else}
  <PrintsEmpty
    icon={mdiCartOutline}
    title={$t('frameleaf_clients_print_basket_empty_title')}
    text={$t('frameleaf_clients_print_basket_empty_text')}
  />
{/if}
