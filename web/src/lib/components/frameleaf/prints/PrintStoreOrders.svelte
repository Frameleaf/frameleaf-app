<script lang="ts">
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import ListSkeleton from '$lib/components/frameleaf/ListSkeleton.svelte';
  import PrintsEmpty from '$lib/components/frameleaf/prints/PrintsEmpty.svelte';
  import { printStoreApi, type PrintStoreOrders } from '$lib/frameleaf/prints/api';
  import { formatDay, knownStatus, stoppedNotice, type OrderStatus } from '$lib/frameleaf/prints/prints';
  import { formatMoney } from '$lib/frameleaf/number-format';
  import { locale } from '$lib/stores/preferences.store';
  import { mdiPackageVariantClosed } from '@mdi/js';
  import { onMount } from 'svelte';
  import type { Translations } from 'svelte-i18n';
  import { t } from '$lib/frameleaf/american';

  /**
   * Store orders and earnings (mock `StoreOrders`): what clients paid, the lab cost, Frameleaf's fee and
   * what the studio keeps, in total and per order. The sums are the server's.
   */
  let { feeRate, currency }: { feeRate: number; currency: string } = $props();

  let result = $state<PrintStoreOrders | null>(null);
  let loading = $state(true);
  let failed = $state(false);

  const money = (cents: number, code = currency) => formatMoney(cents, code, $locale);
  const feeText = $derived(`${Math.round(feeRate * 1000) / 10}%`);
  const statusKeys: Record<OrderStatus, Translations> = {
    ordered: 'frameleaf_clients_print_status_ordered',
    printing: 'frameleaf_clients_print_status_printing',
    shipped: 'frameleaf_clients_print_status_shipped',
    delivered: 'frameleaf_clients_print_status_delivered',
    problem: 'frameleaf_clients_print_status_problem',
    reprint: 'frameleaf_clients_print_status_reprint',
  };

  const tiles = $derived(
    result
      ? [
          {
            label: $t('frameleaf_clients_print_tile_sales'),
            value: result.summary.sales,
            hint: $t('frameleaf_clients_print_tile_sales_hint'),
          },
          {
            label: $t('frameleaf_clients_print_col_cost'),
            value: result.summary.cost,
            hint: $t('frameleaf_clients_print_tile_cost_hint'),
          },
          {
            label: $t('frameleaf_clients_print_col_fee'),
            value: result.summary.fee,
            hint: $t('frameleaf_clients_print_tile_fee_hint', { values: { fee: feeText } }),
          },
          {
            label: $t('frameleaf_clients_print_col_keep'),
            value: result.summary.earnings,
            hint: $t('frameleaf_clients_print_tile_keep_hint'),
            keep: true,
          },
        ]
      : [],
  );

  const statusClasses: Record<OrderStatus, string> = {
    ordered: 'pb-status is-ordered',
    printing: 'pb-status is-printing',
    shipped: 'pb-status is-shipped',
    delivered: 'pb-status is-delivered',
    problem: 'pb-status is-problem',
    reprint: 'pb-status is-reprint',
  };

  async function load() {
    loading = true;
    failed = false;
    try {
      result = await printStoreApi.orders();
    } catch {
      failed = true;
    } finally {
      loading = false;
    }
  }
  onMount(() => void load());
</script>

{#if loading}
  <ListSkeleton rows={4} />
{:else if failed || !result}
  <InlineError message={$t('frameleaf_clients_print_orders_failed')} onRetry={load} />
{:else if result.orders.length === 0}
  <PrintsEmpty
    icon={mdiPackageVariantClosed}
    title={$t('frameleaf_clients_print_orders_empty_title')}
    text={$t('frameleaf_clients_print_orders_empty_text')}
  />
{:else}
  <dl class="pb-store-tiles">
    {#each tiles as tile (tile.label)}
      <div class={tile.keep ? 'is-keep' : undefined}>
        <dt>{tile.label}</dt>
        <dd>{money(tile.value)}</dd>
        <small>{tile.hint}</small>
      </div>
    {/each}
  </dl>
  <ul class="pb-store-orders">
    {#each result.orders as order (order.id)}
      {@const status = knownStatus(order.status)}
      {@const stopped = order.fulfilment === 'failed' ? stoppedNotice(order.failure) : null}
      <li class="pb-order">
        <div class="pb-order-head">
          <div>
            <strong
              >{$t('frameleaf_clients_print_order_title', {
                values: { number: order.number, client: order.client.name || order.client.email },
              })}</strong
            >
            <small>{[order.shootName, formatDay(order.createdAt, $locale)].filter(Boolean).join(' · ')}</small>
          </div>
          {#if stopped}
            <span class={statusClasses.problem}>{$t(stopped.title)}</span>
          {:else}
            <span class={statusClasses[status]}>{$t(statusKeys[status])}</span>
          {/if}
        </div>
        <div class="pb-order-body">
          <div class="pb-order-text">
            <span
              >{order.items
                .map((item) =>
                  $t('frameleaf_clients_print_order_line', { values: { count: item.quantity, title: item.title } }),
                )
                .join(', ')}</span
            >
            {#if stopped?.detail}<small>{stopped.detail}</small>{/if}
            {#if status === 'reprint'}<small>{$t('frameleaf_clients_print_reprint_note')}</small>{/if}
          </div>
          <dl class="pb-store-split">
            <div>
              <dt>{$t('frameleaf_clients_print_client_paid')}</dt>
              <dd>{money(order.total, order.currency)}</dd>
            </div>
            <div>
              <dt>{$t('frameleaf_clients_print_cost_and_fee')}</dt>
              <dd>{money(order.cost + order.fee, order.currency)}</dd>
            </div>
            <div class="is-keep">
              <dt>{$t('frameleaf_clients_print_col_keep')}</dt>
              <dd>{money(order.earnings, order.currency)}</dd>
            </div>
          </dl>
        </div>
      </li>
    {/each}
  </ul>
{/if}
