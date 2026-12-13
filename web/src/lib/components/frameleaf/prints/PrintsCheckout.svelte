<script lang="ts">
  import { goto } from '$app/navigation';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import PrintsAddressForm from '$lib/components/frameleaf/prints/PrintsAddressForm.svelte';
  import PrintsFlowHead from '$lib/components/frameleaf/prints/PrintsFlowHead.svelte';
  import PrintsNotice from '$lib/components/frameleaf/prints/PrintsNotice.svelte';
  import PrintsPaymentForm from '$lib/components/frameleaf/prints/PrintsPaymentForm.svelte';
  import {
    payErrorCode,
    printsApi,
    type PrintAddress,
    type PrintCatalogue,
    type PrintOrder,
  } from '$lib/frameleaf/prints/api';
  import { printBasket, toPrintLine, userKey } from '$lib/frameleaf/prints/basket.svelte';
  import { ATTEMPT_KEY, CheckoutAttempt, readSavedAddress, writeSavedAddress } from '$lib/frameleaf/prints/checkout';
  import {
    addressComplete,
    addressLines,
    blankAddress,
    blankCard,
    cardComplete,
    formatWindow,
    sandboxPaymentToken,
  } from '$lib/frameleaf/prints/prints';
  import { QuoteRequest } from '$lib/frameleaf/prints/quote.svelte';
  import type { PrintsRoute } from '$lib/frameleaf/prints/route';
  import { formatMoney } from '$lib/frameleaf/number-format';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { Route } from '$lib/route';
  import { locale } from '$lib/stores/preferences.store';
  import { Icon } from '@frameleaf/ui';
  import { mdiCheck, mdiCloudOffOutline, mdiLockOutline, mdiShieldCheckOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';

  /**
   * Checkout (mock `Checkout`): delivery address › delivery speed with arrival dates › payment (a plain
   * card form; only a payment token leaves the page) › the order is placed. A card that is declined,
   * Frameleaf Cloud out of reach, or an address the lab can't deliver to keeps the basket.
   */
  let { catalogue, route, go }: { catalogue: PrintCatalogue; route: PrintsRoute; go: (route: PrintsRoute) => void } =
    $props();

  type Failure =
    | 'declined'
    | 'unreachable'
    | 'unconfirmed'
    | 'undeliverable'
    | 'cloud_unlinked'
    | 'unavailable'
    | 'idempotency'
    | 'price_changed'
    | 'request_failed';
  /** One key per checkout attempt, kept over a reload: a retry of the same order never places a second one. */
  const attempt = new CheckoutAttempt(localStorage, userKey(ATTEMPT_KEY));

  const basket = printBasket();
  const saved = readSavedAddress();
  const step = $derived((['shipping', 'payment', 'done'] as const).find((name) => name === route.step) ?? 'address');
  const money = (cents: number) => formatMoney(cents, placed?.currency ?? catalogue.currency, $locale);

  let useSaved = $state(!!saved);
  let address = $state<PrintAddress>(blankAddress(catalogue.countries.length === 1 ? catalogue.countries[0] : ''));
  let saveAddress = $state(true);
  let speedId = $state(catalogue.shippingSpeeds[0]?.id ?? 'standard');
  let card = $state(blankCard());
  let paying = $state(false);
  let failure = $state<Failure | null>(null);
  let placed = $state<PrintOrder>();

  const deliverTo = $derived(useSaved && saved ? saved : address);
  const speed = $derived(catalogue.shippingSpeeds.find((entry) => entry.id === speedId));

  const quote = new QuoteRequest();
  $effect(() => {
    if (step !== 'done') {
      quote.ask({
        items: basket.lines.map((line) => toPrintLine(line)),
        speedId,
        country: deliverTo.country || undefined,
      });
    }
  });

  // A placed order opened again (a reload of the done step) is read from the server.
  $effect(() => {
    if (step === 'done' && route.order && placed?.id !== route.order) {
      void printsApi
        .order(route.order)
        .then((order) => (placed = order))
        .catch(() => go({ view: 'orders' }));
    }
  });

  function continueToSpeed() {
    if (!addressComplete(deliverTo)) {
      return;
    }
    if (!useSaved && saveAddress) {
      writeSavedAddress(address);
    }
    if (failure === 'undeliverable') {
      failure = null;
    }
    go({ view: 'checkout', step: 'shipping' });
  }

  /** Pay needs the price of exactly this order, an address to send it to and a card. */
  const ready = $derived(
    !paying && basket.lines.length > 0 && quote.current && addressComplete(deliverTo) && cardComplete(card),
  );

  async function pay() {
    if (!ready || !quote.value) {
      return;
    }
    paying = true;
    failure = null;
    try {
      const items = basket.lines.map((line) => toPrintLine(line));
      const to = { ...blankAddress(), ...deliverTo };
      const order = await printsApi.createOrder({
        items,
        speedId,
        address: to,
        paymentToken: sandboxPaymentToken(card.number),
        expectedTotal: quote.value.totals.total,
        idempotencyKey: attempt.key([items, to, speedId]),
      });
      placed = order;
      attempt.renew();
      basket.clear();
      card = blankCard();
      go({ view: 'checkout', step: 'done', order: order.id });
    } catch (error) {
      const code = payErrorCode(error);
      failure = (
        [
          'declined',
          'unreachable',
          'unconfirmed',
          'undeliverable',
          'cloud_unlinked',
          'idempotency',
          'price_changed',
        ].includes(code)
          ? code
          : code === 'unavailable' || code === 'unprintable'
            ? 'unavailable'
            : 'request_failed'
      ) as Failure;
      if (failure === 'idempotency') {
        // The key belongs to another order: the next Pay is a new attempt.
        attempt.renew();
      } else if (failure === 'price_changed') {
        // Nothing was charged: the next Pay is for the new total.
        attempt.renew();
        quote.retry();
      } else if (failure === 'undeliverable') {
        useSaved = false;
        address = { ...blankAddress(), ...deliverTo };
        go({ view: 'checkout', step: 'address' });
      }
    } finally {
      paying = false;
    }
  }

  const steps = $derived([
    $t('frameleaf_prints_step_address'),
    $t('frameleaf_prints_step_speed'),
    $t('frameleaf_prints_step_payment'),
  ]);
  const doneArrives = $derived(placed ? formatWindow(placed.arrivesFrom, placed.arrivesTo, $locale) : '');
</script>

{#snippet summary()}
  <aside class="pb-side" aria-label={$t('frameleaf_prints_order_summary')}>
    <div class="pb-card">
      <h2>{$t('frameleaf_prints_your_order')}</h2>
      {#if step !== 'done' && quote.failed}
        <InlineError compact message={$t('frameleaf_prints_quote_failed')} onRetry={() => quote.retry()} />
      {/if}
      <ul class="pb-summary-lines">
        {#if placed && step === 'done'}
          {#each placed.items as item, index (index)}
            <li><span>{item.quantity} × {item.title}</span><b>{money(item.unitPrice * item.quantity)}</b></li>
          {/each}
        {:else}
          {#each quote.value?.lines ?? [] as line, index (index)}
            <li><span>{line.quantity} × {line.title}</span><b>{money(line.lineTotal)}</b></li>
          {/each}
        {/if}
      </ul>
      {#if (placed && step === 'done') || quote.value}
        {@const totals = placed && step === 'done' ? placed.totals : quote.value!.totals}
        <dl class="pb-sums">
          <div>
            <dt>{$t('frameleaf_prints_subtotal')}</dt>
            <dd>{money(totals.subtotal)}</dd>
          </div>
          <div>
            <dt>{$t('frameleaf_prints_delivery_named', { values: { speed: speed?.name ?? '' } })}</dt>
            <dd>{money(totals.shipping)}</dd>
          </div>
          <div>
            <dt>{$t('frameleaf_prints_estimated_tax')}</dt>
            <dd>{money(totals.tax)}</dd>
          </div>
          <div class="is-total">
            <dt>{step === 'done' ? $t('frameleaf_prints_paid') : $t('frameleaf_prints_estimated_total')}</dt>
            <dd aria-live="polite">{money(totals.total)}</dd>
          </div>
        </dl>
      {/if}
      {#if step !== 'done'}<p class="pb-muted">{$t('frameleaf_prints_tax_estimate_note')}</p>{/if}
    </div>
  </aside>
{/snippet}

{#if step === 'done'}
  <PrintsFlowHead
    back={() => go({ view: 'orders' })}
    backLabel={$t('frameleaf_prints_orders')}
    title={placed ? $t('frameleaf_prints_thank_you') : $t('frameleaf_prints_checkout')}
  />
  <div class="pb-two">
    <div class="pb-main">
      {#if placed}
      <section class="pb-card pb-done">
        <span class="pb-empty-icon is-success"><Icon icon={mdiCheck} size="28" aria-hidden={true} /></span>
        <div>
          <h2>{$t('frameleaf_prints_order_number', { values: { number: placed.number } })}</h2>
          <p>{$t('frameleaf_prints_receipt_sent', { values: { email: authManager.user?.email ?? '' } })}</p>
        </div>
      </section>
        <section class="pb-card">
          <dl class="pb-facts">
            <div>
              <dt>{$t('frameleaf_prints_arrives_label')}</dt>
              <dd>{doneArrives}</dd>
            </div>
            <div>
              <dt>{$t('frameleaf_prints_deliver_to')}</dt>
              <dd>
                {#each addressLines(placed.address) as line, index (index)}<span>{line}</span>{/each}
              </dd>
            </div>
          </dl>
          <div class="pb-row">
            <Button variant="primary" onclick={() => go({ view: 'orders', order: placed!.id })}
              >{$t('frameleaf_prints_view_order')}</Button
            >
            <Button onclick={() => void goto(Route.photos())}>{$t('frameleaf_prints_back_to_library')}</Button>
          </div>
        </section>
      {/if}
      <p class="pb-foot">
        <Icon icon={mdiShieldCheckOutline} size="16" aria-hidden={true} />
        {$t('frameleaf_prints_done_foot')}
      </p>
    </div>
    {@render summary()}
  </div>
{:else}
  <PrintsFlowHead
    back={() => go({ view: 'basket' })}
    backLabel={$t('frameleaf_prints_basket')}
    title={$t('frameleaf_prints_checkout')}
    {steps}
    at={['address', 'shipping', 'payment'].indexOf(step)}
  />
  <div class="pb-two">
    <div class="pb-main">
      {#if step === 'address'}
        <section class="pb-card" aria-labelledby="pb-address">
          <h2 id="pb-address">{$t('frameleaf_prints_deliver_to')}</h2>
          {#if failure === 'undeliverable'}
            <PrintsNotice tone="danger" title={$t('frameleaf_prints_undeliverable_title')}>
              {$t('frameleaf_prints_undeliverable_text')}
            </PrintsNotice>
          {/if}
          {#if saved}
            <div class="pb-options" role="radiogroup" aria-label={$t('frameleaf_prints_delivery_address')}>
              <button
                type="button"
                role="radio"
                aria-checked={useSaved}
                class="pb-option"
                onclick={() => (useSaved = true)}
              >
                <span class="pb-radio"></span>
                <span>
                  <strong>{$t('frameleaf_prints_saved_address')}</strong>
                  <small>{addressLines(saved).join(', ')}</small>
                </span>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={!useSaved}
                class="pb-option"
                onclick={() => (useSaved = false)}
              >
                <span class="pb-radio"></span>
                <span>
                  <strong>{$t('frameleaf_prints_different_address')}</strong>
                  <small>{$t('frameleaf_prints_different_address_hint')}</small>
                </span>
              </button>
            </div>
          {/if}
          {#if !useSaved || !saved}
            <PrintsAddressForm bind:value={address} countries={catalogue.countries} />
            <label class="pb-check"
              ><input type="checkbox" bind:checked={saveAddress} />{$t('frameleaf_prints_save_address')}</label
            >
          {/if}
          <div class="pb-row is-end">
            <Button variant="primary" disabled={!addressComplete(deliverTo)} onclick={continueToSpeed}
              >{$t('frameleaf_prints_continue_to_speed')}</Button
            >
          </div>
        </section>
      {:else if step === 'shipping'}
        <section class="pb-card" aria-labelledby="pb-speed">
          <h2 id="pb-speed">{$t('frameleaf_prints_step_speed')}</h2>
          <p class="pb-muted">{$t('frameleaf_prints_printing_takes')}</p>
          <div class="pb-options" role="radiogroup" aria-label={$t('frameleaf_prints_step_speed')}>
            {#each catalogue.shippingSpeeds as entry (entry.id)}
              <button
                type="button"
                role="radio"
                aria-checked={speedId === entry.id}
                class="pb-option"
                onclick={() => (speedId = entry.id)}
              >
                <span class="pb-radio"></span>
                <span>
                  <strong
                    >{$t('frameleaf_prints_speed_arrives', {
                      values: { speed: entry.name, window: formatWindow(entry.arrivesFrom, entry.arrivesTo, $locale) },
                    })}</strong
                  >
                  <small>{entry.note}</small>
                </span>
                <b>{money(entry.price)}</b>
              </button>
            {/each}
          </div>
          <div class="pb-row is-end">
            <Button onclick={() => go({ view: 'checkout', step: 'address' })}>{$t('back')}</Button>
            <Button variant="primary" onclick={() => go({ view: 'checkout', step: 'payment' })}
              >{$t('frameleaf_prints_continue_to_payment')}</Button
            >
          </div>
        </section>
      {:else}
        <form class="pb-card" aria-labelledby="pb-pay" onsubmit={(event) => (event.preventDefault(), void pay())}>
          <h2 id="pb-pay">{$t('frameleaf_prints_step_payment')}</h2>
          {#if failure === 'declined'}
            <PrintsNotice tone="danger" title={$t('frameleaf_prints_declined_title')}>
              {$t('frameleaf_prints_declined_text')}
            </PrintsNotice>
          {:else if failure === 'unreachable'}
            <PrintsNotice tone="danger" icon={mdiCloudOffOutline} title={$t('frameleaf_prints_unreachable_title')}>
              {$t('frameleaf_prints_unreachable_text')}
              {#snippet action()}
                <Button disabled={!ready} onclick={() => void pay()}>{$t('frameleaf_prints_try_again')}</Button>
              {/snippet}
            </PrintsNotice>
          {:else if failure === 'unconfirmed'}
            <PrintsNotice tone="danger" title={$t('frameleaf_prints_unconfirmed_title')}>
              {$t('frameleaf_prints_unconfirmed_text')}
            </PrintsNotice>
          {:else if failure === 'cloud_unlinked'}
            <PrintsNotice tone="danger" icon={mdiCloudOffOutline} title={$t('frameleaf_prints_unlinked_title')}>
              {$t('frameleaf_prints_basket_unlinked')}
            </PrintsNotice>
          {:else if failure === 'unavailable'}
            <PrintsNotice tone="danger" title={$t('frameleaf_prints_order_unavailable_title')}>
              {$t('frameleaf_prints_order_unavailable_text')}
            </PrintsNotice>
          {:else if failure === 'idempotency'}
            <PrintsNotice tone="danger" title={$t('frameleaf_prints_idempotency_title')}>
              {$t('frameleaf_prints_idempotency_text')}
            </PrintsNotice>
          {:else if failure === 'price_changed'}
            <PrintsNotice tone="danger" title={$t('frameleaf_prints_price_changed_title')}>
              {$t('frameleaf_prints_price_changed_text')}
            </PrintsNotice>
          {:else if failure === 'request_failed'}
            <PrintsNotice tone="danger" title={$t('frameleaf_prints_order_failed_title')}>
              {$t('frameleaf_prints_order_failed_text')}
            </PrintsNotice>
          {/if}
          <dl class="pb-facts">
            <div>
              <dt>{$t('frameleaf_prints_deliver_to')}</dt>
              <dd><span>{addressLines(deliverTo).join(', ')}</span></dd>
            </div>
            <div>
              <dt>{$t('frameleaf_prints_arrives_label')}</dt>
              <dd>
                <span
                  >{formatWindow(speed?.arrivesFrom ?? null, speed?.arrivesTo ?? null, $locale)} ({speed?.name ??
                    ''})</span
                >
              </dd>
            </div>
          </dl>
          <PrintsPaymentForm bind:card />
          <p class="pb-muted">
            <Icon icon={mdiLockOutline} size="14" aria-hidden={true} />
            {$t('frameleaf_prints_pay_through_cloud')}
          </p>
          <div class="pb-row is-end">
            <Button onclick={() => go({ view: 'checkout', step: 'shipping' })}>{$t('back')}</Button>
            <Button
              variant="primary"
              type="submit"
              disabled={!ready}
              >{$t('frameleaf_prints_pay', {
                values: { amount: quote.value ? money(quote.value.totals.total) : '' },
              })}</Button
            >
          </div>
        </form>
      {/if}
    </div>
    {@render summary()}
  </div>
{/if}
