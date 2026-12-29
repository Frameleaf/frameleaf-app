<script lang="ts">
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import ListSkeleton from '$lib/components/frameleaf/ListSkeleton.svelte';
  import PrintsNotice from '$lib/components/frameleaf/prints/PrintsNotice.svelte';
  import PrintsStatusChip from '$lib/components/frameleaf/prints/PrintsStatusChip.svelte';
  import PrintsTimeline from '$lib/components/frameleaf/prints/PrintsTimeline.svelte';
  import { printsApi, type PrintCatalogue, type PrintOrder } from '$lib/frameleaf/prints/api';
  import { printBasket } from '$lib/frameleaf/prints/basket.svelte';
  import { loadPhotosById } from '$lib/frameleaf/prints/pool';
  import { addressLines, formatDay, formatWindow, resolveSpeedName, stoppedNotice } from '$lib/frameleaf/prints/prints';
  import { receiptHtml } from '$lib/frameleaf/prints/receipt';
  import type { PrintsRoute } from '$lib/frameleaf/prints/route';
  import { formatMoney } from '$lib/frameleaf/number-format';
  import { locale } from '$lib/stores/preferences.store';
  import { getAssetMediaUrl, writeToClipboard } from '$lib/utils';
  import { AssetMediaSize } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiArrowLeft, mdiContentCopy, mdiRefresh, mdiStoreOutline, mdiTruckDeliveryOutline } from '@mdi/js';
  import { t } from '$lib/frameleaf/american';

  /** One order (mock `OrderDetail`): timeline, tracking, items, totals, Order again, receipt, Report a problem. */
  let {
    catalogue,
    route,
    go,
    say,
  }: { catalogue: PrintCatalogue; route: PrintsRoute; go: (route: PrintsRoute) => void; say: (text: string) => void } =
    $props();

  let order = $state<PrintOrder>();
  let failed = $state(false);
  let againBusy = $state(false);
  const problemOpen = $derived(route.dialog === 'problem');
  let reason = $state('damaged');
  let details = $state('');
  let sending = $state(false);
  let sendFailed = $state(false);

  const money = (cents: number) => formatMoney(cents, order?.currency ?? catalogue.currency, $locale);
  const speedName = $derived(
    resolveSpeedName(order?.speedId, catalogue.shippingSpeeds, $t('frameleaf_prints_provider_walgreens_badge')),
  );
  const reasons = $derived([
    ['damaged', $t('frameleaf_prints_problem_damaged')],
    ['quality', $t('frameleaf_prints_problem_quality')],
    ['wrong', $t('frameleaf_prints_problem_wrong')],
    ['late', $t('frameleaf_prints_problem_late')],
  ]);

  async function load(id: string) {
    failed = false;
    order = undefined;
    try {
      order = await printsApi.order(id);
    } catch {
      failed = true;
    }
  }
  // A string, so opening a dialog does not load the order again.
  const orderId = $derived(route.order);
  $effect(() => {
    if (orderId) {
      void load(orderId);
    }
  });
  const setProblem = (open: boolean) =>
    go({ view: 'orders', order: route.order, dialog: open ? 'problem' : undefined });

  async function orderAgain() {
    if (!order) {
      return;
    }
    againBusy = true;
    try {
      const quote = await printsApi.orderAgain(order.id);
      const items = order.items;
      // The photos' own pixels draw the crops in the basket.
      const ids = [...new Set(quote.lines.flatMap((line) => line.assetId ?? []))];
      const photos = new Map((await loadPhotosById(ids, new Map())).map((photo) => [photo.id, photo]));
      printBasket().add(
        quote.lines.map((line, index) => ({
          assetId: line.assetId ?? undefined,
          projectId: line.projectId ?? undefined,
          productId: line.productId,
          sizeId: line.sizeId ?? undefined,
          optionId: line.optionId ?? undefined,
          quantity: line.quantity,
          crop: items[index]?.crop ?? undefined,
          width: photos.get(line.assetId ?? '')?.width,
          height: photos.get(line.assetId ?? '')?.height,
          name: line.title,
        })),
      );
      say($t('frameleaf_prints_order_again_done'));
      go({ view: 'basket' });
    } catch {
      say($t('frameleaf_prints_order_again_failed'));
    } finally {
      againBusy = false;
    }
  }

  function downloadReceipt() {
    if (!order) {
      return;
    }
    const isPickup = order.fulfillmentMode === 'pickup' || Boolean(order.pickupStore);
    const payInStore = order.checkoutMode === 'pay_in_store';
    const html = receiptHtml(order, {
      title: $t('frameleaf_prints_receipt_title', { values: { number: order.number } }),
      placed: $t('frameleaf_prints_placed', { values: { date: formatDay(order.createdAt, $locale) } }),
      deliverTo: isPickup ? $t('frameleaf_prints_pickup_store_label') : $t('frameleaf_prints_deliver_to'),
      subtotal: $t('frameleaf_prints_subtotal'),
      delivery: $t('frameleaf_prints_delivery_named', { values: { speed: speedName } }),
      deliveryValue:
        order.totals.shipping === 0 && isPickup ? $t('frameleaf_prints_free_pickup') : money(order.totals.shipping),
      tax: $t('frameleaf_prints_tax'),
      paid: payInStore ? $t('frameleaf_prints_due_at_pickup') : $t('frameleaf_prints_paid'),
      pickupCodeLabel: $t('frameleaf_prints_pickup_code_label'),
      money,
    });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
    link.download = `frameleaf-order-${order.number}.html`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }

  async function copyTracking() {
    if (!order?.tracking) {
      return;
    }
    try {
      await writeToClipboard(order.tracking.number);
      say($t('frameleaf_prints_tracking_copied'));
    } catch {
      // the number is on the page beside the button
      say($t('frameleaf_documents_copy_fallback'));
    }
  }

  async function sendProblem() {
    if (!order) {
      return;
    }
    sending = true;
    sendFailed = false;
    try {
      const label = reasons.find(([id]) => id === reason)?.[1] ?? reason;
      order = await printsApi.reportProblem(order.id, details.trim() ? `${label}. ${details.trim()}` : label);
      setProblem(false);
      details = '';
      say($t('frameleaf_prints_problem_sent'));
    } catch {
      sendFailed = true;
    } finally {
      sending = false;
    }
  }
</script>

<button type="button" class="pb-back" onclick={() => go({ view: 'orders' })}
  ><Icon icon={mdiArrowLeft} size="18" aria-hidden={true} />{$t('frameleaf_prints_all_orders')}</button
>
{#if failed}
  <InlineError message={$t('frameleaf_prints_order_failed')} onRetry={() => route.order && load(route.order)} />
{:else if !order}
  <ListSkeleton rows={3} />
{:else}
  {@const arrives = formatWindow(order.arrivesFrom, order.arrivesTo, $locale)}
  <div class="pb-two">
    <div class="pb-main">
      <section class="pb-card">
        <div class="pb-section-head">
          <h2>
            {$t('frameleaf_prints_order_number', { values: { number: order.number } })}
            <small>{$t('frameleaf_prints_placed', { values: { date: formatDay(order.createdAt, $locale) } })}</small>
          </h2>
          <PrintsStatusChip status={order.status} />
        </div>
        <PrintsTimeline {order} />
        {#if order.pickupStore}
          <div class="pb-tracking">
            <Icon icon={mdiStoreOutline} size="20" aria-hidden={true} />
            <div>
              <strong>{order.pickupStore.name}</strong>
              <small>
                {order.pickupStore.address}, {order.pickupStore.city}, {order.pickupStore.state}
                {order.pickupStore.postcode}
              </small>
              {#if order.pickupCode}
                <p style="margin: 6px 0 0;">
                  <span class="pb-pickup-code">{order.pickupCode}</span>
                </p>
              {/if}
              <small>{$t('frameleaf_prints_pickup_ready_note')}</small>
            </div>
          </div>
        {:else if order.tracking}
          <div class="pb-tracking">
            <Icon icon={mdiTruckDeliveryOutline} size="20" aria-hidden={true} />
            <div>
              <strong>{order.tracking.note}</strong>
              <small>{$t('frameleaf_prints_tracking_number', { values: { number: order.tracking.number } })}</small>
            </div>
            <Button onclick={() => void copyTracking()}
              ><Icon icon={mdiContentCopy} size="18" aria-hidden={true} />{$t('frameleaf_prints_track_parcel')}</Button
            >
          </div>
        {:else if arrives && order.status !== 'delivered'}
          <p class="pb-muted">{$t('frameleaf_prints_arrives_tracking_later', { values: { window: arrives } })}</p>
        {/if}
        {#if order.problem}
          <PrintsNotice tone="warning" title={$t('frameleaf_prints_problem_reported')}>
            {order.problem.text}
            {order.reprint ? '' : $t('frameleaf_prints_problem_reply')}
          </PrintsNotice>
        {/if}
        {#if order.reprint}
          <PrintsNotice tone="info" icon={mdiRefresh} title={$t('frameleaf_prints_status_reprint')}>
            {$t('frameleaf_prints_reprint_note')}
          </PrintsNotice>
        {/if}
        {#if order.fulfilment === 'failed'}
          {@const stopped = stoppedNotice(order.failure)}
          {@const reason = stopped.text ? $t(stopped.text) : stopped.detail}
          {#if reason}
            <PrintsNotice tone="danger" title={$t(stopped.title)}>{reason}</PrintsNotice>
          {:else}
            <PrintsNotice tone="danger" title={$t(stopped.title)} />
          {/if}
        {/if}
      </section>
      <section class="pb-card" aria-labelledby="pb-items">
        <h2 id="pb-items">{$headingName($t('frameleaf_prints_what_you_ordered'))}</h2>
        <ul class="pb-lines is-plain">
          {#each order.items as item, index (index)}
            <li class="pb-line">
              <span class="pb-line-thumb"
                >{#if item.assetId}<img
                    src={getAssetMediaUrl({ id: item.assetId, size: AssetMediaSize.Thumbnail })}
                    alt=""
                  />{/if}</span
              >
              <div class="pb-line-text">
                <strong>{item.title}</strong>
                <small>{item.detail}</small>
              </div>
              <span class="pb-muted">× {item.quantity}</span>
              <b class="pb-line-price">{money(item.unitPrice * item.quantity)}</b>
            </li>
          {/each}
        </ul>
      </section>
    </div>
    <aside class="pb-side" aria-label={$t('frameleaf_prints_order_details')}>
      <div class="pb-card">
        <h2>{$headingName($t('frameleaf_prints_details'))}</h2>
        <dl class="pb-facts is-stack">
          {#if order.pickupStore}
            <div>
              <dt>{$t('frameleaf_prints_pickup_store_label')}</dt>
              <dd>
                <span>{order.pickupStore.name}</span>
                <span>{order.pickupStore.address}</span>
                <span>{order.pickupStore.city}, {order.pickupStore.state} {order.pickupStore.postcode}</span>
                {#if order.pickupStore.hours}<span>{order.pickupStore.hours}</span>{/if}
              </dd>
            </div>
            {#if order.pickupCode}
              <div>
                <dt>{$t('frameleaf_prints_pickup_code_label')}</dt>
                <dd><span class="pb-pickup-code">{order.pickupCode}</span></dd>
              </div>
            {/if}
          {:else}
            <div>
              <dt>{$t('frameleaf_prints_deliver_to')}</dt>
              <dd>
                {#each addressLines(order.address) as line, index (index)}<span>{line}</span>{/each}
              </dd>
            </div>
          {/if}
        </dl>
        <dl class="pb-sums">
          <div>
            <dt>{$t('frameleaf_prints_subtotal')}</dt>
            <dd>{money(order.totals.subtotal)}</dd>
          </div>
          <div>
            <dt>{$t('frameleaf_prints_delivery_named', { values: { speed: speedName } })}</dt>
            <dd>
              {order.totals.shipping === 0 && order.fulfillmentMode === 'pickup'
                ? $t('frameleaf_prints_free_pickup')
                : money(order.totals.shipping)}
            </dd>
          </div>
          <div>
            <dt>{$t('frameleaf_prints_tax')}</dt>
            <dd>{money(order.totals.tax)}</dd>
          </div>
          <div class="is-total">
            <dt>
              {order.checkoutMode === 'pay_in_store'
                ? $t('frameleaf_prints_due_at_pickup')
                : $t('frameleaf_prints_paid')}
            </dt>
            <dd>{money(order.totals.total)}</dd>
          </div>
        </dl>
        <Button variant="primary" disabled={againBusy} onclick={() => void orderAgain()}
          ><Icon icon={mdiRefresh} size="18" aria-hidden={true} />{$t('frameleaf_prints_order_again')}</Button
        >
        <Button onclick={downloadReceipt}>{$t('frameleaf_prints_download_receipt')}</Button>
        {#if !order.problem && (order.status === 'shipped' || order.status === 'delivered')}
          <Button onclick={() => setProblem(true)}>{$t('frameleaf_prints_report_problem')}</Button>
        {/if}
      </div>
    </aside>
  </div>
{/if}

{#if problemOpen}
  <Dialog
    open={problemOpen}
    title={$t('frameleaf_prints_report_problem')}
    closeLabel={$t('close')}
    stay={sending}
    onClosed={() => setProblem(false)}
  >
    <form id="pb-problem" class="pb-dialog-body" onsubmit={(event) => (event.preventDefault(), void sendProblem())}>
      <p>{$t('frameleaf_prints_problem_lead')}</p>
      <label
        >{$t('frameleaf_prints_problem_what')}
        <select data-initial-focus bind:value={reason}>
          {#each reasons as [id, label] (id)}<option value={id}>{label}</option>{/each}
        </select>
      </label>
      <label
        >{$t('frameleaf_prints_problem_more')}
        <textarea rows="3" placeholder={$t('frameleaf_prints_problem_more_placeholder')} bind:value={details}
        ></textarea>
      </label>
      <p class="pb-muted">{$t('frameleaf_prints_problem_photo_hint')}</p>
      {#if sendFailed}<p class="pb-warn" role="alert">{$t('frameleaf_prints_problem_failed')}</p>{/if}
    </form>
    {#snippet actions()}
      <Button disabled={sending} onclick={() => setProblem(false)}>{$t('cancel')}</Button>
      <Button variant="primary" type="submit" form="pb-problem" disabled={sending}>{$t('frameleaf_prints_send')}</Button
      >
    {/snippet}
  </Dialog>
{/if}
