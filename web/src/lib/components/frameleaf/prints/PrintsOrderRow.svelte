<script lang="ts">
  import Button from '$lib/components/frameleaf/Button.svelte';
  import PrintsStatusChip from '$lib/components/frameleaf/prints/PrintsStatusChip.svelte';
  import PrintsTimeline from '$lib/components/frameleaf/prints/PrintsTimeline.svelte';
  import type { PrintOrder } from '$lib/frameleaf/prints/api';
  import { formatDay, formatWindow } from '$lib/frameleaf/prints/prints';
  import type { PrintsRoute } from '$lib/frameleaf/prints/route';
  import { formatMoney } from '$lib/frameleaf/number-format';
  import { locale } from '$lib/stores/preferences.store';
  import { getAssetMediaUrl } from '$lib/utils';
  import { AssetMediaSize } from '@frameleaf/sdk';
  import { t } from '$lib/frameleaf/american';

  /** One order in the list (mock `OrderRow`). */
  let { order, go }: { order: PrintOrder; go: (route: PrintsRoute) => void } = $props();
  const items = $derived(order.items.reduce((sum, item) => sum + item.quantity, 0));
  const arrives = $derived(formatWindow(order.arrivesFrom, order.arrivesTo, $locale));
</script>

<article class="pb-order">
  <div class="pb-order-head">
    <div>
      <strong>{$t('frameleaf_prints_order_number', { values: { number: order.number } })}</strong>
      <small
        >{formatDay(order.createdAt, $locale)} · {$t('frameleaf_prints_item_count', { values: { count: items } })} · {formatMoney(
          order.totals.total,
          order.currency,
          $locale,
        )}</small
      >
    </div>
    <PrintsStatusChip status={order.status} />
  </div>
  <div class="pb-order-body">
    <span class="pb-order-thumbs" aria-hidden="true">
      {#each order.items.filter((item) => item.assetId).slice(0, 3) as item, index (index)}
        <img src={getAssetMediaUrl({ id: item.assetId!, size: AssetMediaSize.Thumbnail })} alt="" />
      {/each}
    </span>
    <div class="pb-order-text">
      <span>{order.items.map((item) => `${item.quantity} × ${item.title}`).join(', ')}</span>
      {#if arrives && order.status !== 'delivered'}<small
          >{$t('frameleaf_prints_arrives', { values: { window: arrives } })}</small
        >{/if}
      {#if order.reprint}<small>{$t('frameleaf_prints_reprint_note')}</small>{/if}
      {#if order.status === 'problem' && order.problem}<small
          >{$t('frameleaf_prints_problem_looking', { values: { text: order.problem.text } })}</small
        >{/if}
    </div>
    <Button onclick={() => go({ view: 'orders', order: order.id })}>{$t('frameleaf_prints_view_order')}</Button>
  </div>
  <PrintsTimeline {order} compact />
</article>
