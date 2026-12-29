<script lang="ts">
  import Button from '$lib/components/frameleaf/Button.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import ListSkeleton from '$lib/components/frameleaf/ListSkeleton.svelte';
  import PrintsEmpty from '$lib/components/frameleaf/prints/PrintsEmpty.svelte';
  import PrintsOrderRow from '$lib/components/frameleaf/prints/PrintsOrderRow.svelte';
  import { printsApi, type PrintOrder } from '$lib/frameleaf/prints/api';
  import type { PrintsRoute } from '$lib/frameleaf/prints/route';
  import { mdiPackageVariantClosed } from '@mdi/js';
  import { onMount } from 'svelte';
  import { t } from '$lib/frameleaf/american';

  /** The Orders tab (mock `Orders`). */
  let { go }: { go: (route: PrintsRoute) => void } = $props();
  let orders = $state<PrintOrder[]>();
  let failed = $state(false);

  async function load() {
    failed = false;
    orders = undefined;
    try {
      orders = (await printsApi.orders()).orders;
    } catch {
      failed = true;
    }
  }
  onMount(() => void load());
</script>

{#if failed}
  <InlineError title={$t('frameleaf_prints_orders')} message={$t('frameleaf_prints_orders_failed')} onRetry={load} />
{:else if !orders}
  <ListSkeleton rows={4} />
{:else if orders.length === 0}
  <PrintsEmpty
    icon={mdiPackageVariantClosed}
    title={$t('frameleaf_prints_orders_empty_title')}
    text={$t('frameleaf_prints_orders_empty_text')}
  >
    {#snippet action()}
      <Button variant="primary" onclick={() => go({ view: 'home' })}>{$t('frameleaf_prints_make_something')}</Button>
    {/snippet}
  </PrintsEmpty>
{:else}
  <section class="pb-orders" aria-label={$t('frameleaf_prints_orders')}>
    {#each orders as order (order.id)}
      <PrintsOrderRow {order} {go} />
    {/each}
  </section>
{/if}
