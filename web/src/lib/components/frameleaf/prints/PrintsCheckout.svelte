<script lang="ts">
  import { goto } from '$app/navigation';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import PrintsAddressForm from '$lib/components/frameleaf/prints/PrintsAddressForm.svelte';
  import PrintsConsentStep from '$lib/components/frameleaf/prints/PrintsConsentStep.svelte';
  import PrintsFlowHead from '$lib/components/frameleaf/prints/PrintsFlowHead.svelte';
  import PrintsNotice from '$lib/components/frameleaf/prints/PrintsNotice.svelte';
  import PrintsPaymentForm from '$lib/components/frameleaf/prints/PrintsPaymentForm.svelte';
  import PrintsStorePicker from '$lib/components/frameleaf/prints/PrintsStorePicker.svelte';
  import {
    payErrorCode,
    printsApi,
    type PrintAddress,
    type PrintCatalogue,
    type PrintOrder,
    type PrintPickupStore,
  } from '$lib/frameleaf/prints/api';
  import { printBasket, toPrintLine, userKey } from '$lib/frameleaf/prints/basket.svelte';
  import {
    ATTEMPT_KEY,
    CheckoutAttempt,
    PRINT_CONSENT_VERSION,
    readSavedAddress,
    writeSavedAddress,
  } from '$lib/frameleaf/prints/checkout';
  import {
    addressComplete,
    addressLines,
    blankAddress,
    blankCard,
    cardComplete,
    formatWindow,
    isSafeCheckoutUrl,
    resolveSpeedName,
    sandboxPaymentToken,
  } from '$lib/frameleaf/prints/prints';
  import { QuoteRequest } from '$lib/frameleaf/prints/quote.svelte';
  import type { PrintsRoute } from '$lib/frameleaf/prints/route';
  import { formatMoney } from '$lib/frameleaf/number-format';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { Route } from '$lib/route';
  import { locale } from '$lib/stores/preferences.store';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiCheck,
    mdiCloudOffOutline,
    mdiLockOutline,
    mdiOpenInNew,
    mdiShieldCheckOutline,
    mdiStoreOutline,
    mdiTruckDeliveryOutline,
  } from '@mdi/js';
  import { t } from 'svelte-i18n';

  /**
   * Checkout (FL-1064 / FL-1066):
   * - US Walgreens 1-hour pickup: Choose store + contact -> Review & photo-sharing consent -> Place pickup order (pay in store).
   * - Global home delivery (20 countries): Delivery address -> Delivery speed -> Photo-sharing consent -> Unified Frameleaf Store checkout.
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

  const PICKUP_ALLOWED = new Set(['prints:10x15', 'prints:13x18', 'prints:20x25', 'canvas:30x30', 'canvas:40x60']);
  /** One key per checkout attempt, kept over a reload: a retry never places a second order. */
  const attempt = new CheckoutAttempt(localStorage, userKey(ATTEMPT_KEY));

  const basket = printBasket();
  const saved = readSavedAddress();
  const step = $derived((['shipping', 'payment', 'done'] as const).find((name) => name === route.step) ?? 'address');
  const money = (cents: number) =>
    formatMoney(cents, placed?.currency ?? quote.value?.currency ?? catalogue.currency, $locale);

  const hasWalgreens = $derived(catalogue.providers?.some((p) => p.id === 'walgreens') ?? false);
  const basketPickupEligible = $derived(
    basket.lines.length > 0 &&
      basket.lines.every((line) => !line.projectId && PICKUP_ALLOWED.has(`${line.productId}:${line.sizeId ?? ''}`)),
  );
  const deliverySpeeds = $derived(catalogue.shippingSpeeds.filter((entry) => entry.id !== 'pickup_1hr'));

  let fulfillmentMode = $state<'delivery' | 'pickup'>('delivery');
  let selectedStore = $state<PrintPickupStore | null>(null);
  let pickupName = $state(authManager.user?.name ?? saved?.name ?? '');
  let pickupEmail = $state(authManager.user?.email ?? '');
  let pickupPhone = $state(saved?.phone ?? '');
  let consentAccepted = $state(false);

  let useSaved = $state(!!saved);
  let address = $state<PrintAddress>(blankAddress(catalogue.countryName || catalogue.countries[0] || ''));
  let saveAddress = $state(true);
  let speedId = $state(deliverySpeeds[0]?.id ?? catalogue.shippingSpeeds[0]?.id ?? 'standard');
  let card = $state(blankCard());
  let paying = $state(false);
  let failure = $state<Failure | null>(null);
  let placed = $state<PrintOrder>();

  // If the user switches away from US or adds a book/calendar, fall back to home delivery.
  $effect(() => {
    if ((!hasWalgreens || !basketPickupEligible) && fulfillmentMode === 'pickup') {
      fulfillmentMode = 'delivery';
    }
  });

  const isPickup = $derived(fulfillmentMode === 'pickup');
  const useUnifiedCloudStore = $derived(!isPickup && catalogue.cloudLinked && !catalogue.sample);
  const deliverTo = $derived(useSaved && saved ? saved : address);
  const effectiveSpeedId = $derived(isPickup ? 'pickup_1hr' : speedId);
  const speed = $derived(catalogue.shippingSpeeds.find((entry) => entry.id === effectiveSpeedId));
  const photoCount = $derived(
    Math.max(
      1,
      basket.lines.reduce((sum, line) => sum + (line.quantity || 1), 0),
    ),
  );
  const pickupContactComplete = $derived(
    pickupName.trim().length > 0 && pickupPhone.trim().length >= 7 && selectedStore !== null,
  );

  const quote = new QuoteRequest();
  $effect(() => {
    if (step !== 'done') {
      quote.ask({
        items: basket.lines.map((line) => toPrintLine(line)),
        speedId: effectiveSpeedId,
        country: isPickup ? 'US' : deliverTo.country || catalogue.countryCode || undefined,
        providerId: isPickup ? 'walgreens' : 'delivery',
        fulfillmentMode,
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

  function continueFromFirstStep() {
    if (isPickup) {
      if (!pickupContactComplete) {
        return;
      }
      go({ view: 'checkout', step: 'payment' });
      return;
    }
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

  const ready = $derived.by(() => {
    if (paying || basket.lines.length === 0 || !quote.current || !consentAccepted) {
      return false;
    }
    if (isPickup) {
      return pickupContactComplete;
    }
    if (!addressComplete(deliverTo)) {
      return false;
    }
    return useUnifiedCloudStore || cardComplete(card);
  });

  async function submitOrder() {
    if (!ready || !quote.value) {
      return;
    }
    paying = true;
    failure = null;
    try {
      const items = basket.lines.map((line) => toPrintLine(line));
      const matchedCountry = catalogue.countryList?.find(
        (c) =>
          c.code.toUpperCase() === deliverTo.country.trim().toUpperCase() ||
          c.name.toLowerCase() === deliverTo.country.trim().toLowerCase(),
      );
      const returnUrl =
        typeof window !== 'undefined' ? `${location.origin}${Route.prints({ view: 'orders' })}` : undefined;

      const order = isPickup
        ? await printsApi.createOrder({
            items,
            speedId: 'pickup_1hr',
            providerId: 'walgreens',
            fulfillmentMode: 'pickup',
            pickupStore: selectedStore,
            consentAccepted: true,
            consentVersion: PRINT_CONSENT_VERSION,
            returnUrl,
            address: {
              name: pickupName.trim(),
              line1: selectedStore!.address,
              line2: '',
              city: selectedStore!.city,
              region: selectedStore!.state,
              postcode: selectedStore!.postcode,
              country: 'United States',
              countryCode: 'US',
              phone: pickupPhone.trim(),
              email: pickupEmail.trim() || undefined,
            },
            paymentToken: null,
            expectedTotal: quote.value.totals.total,
            idempotencyKey: attempt.key(),
          })
        : await printsApi.createOrder({
            items,
            speedId,
            providerId: 'delivery',
            fulfillmentMode: 'delivery',
            consentAccepted: true,
            consentVersion: PRINT_CONSENT_VERSION,
            returnUrl,
            address: {
              ...blankAddress(),
              ...deliverTo,
              countryCode: matchedCountry?.code,
              email: authManager.user?.email || undefined,
            },
            paymentToken: useUnifiedCloudStore ? null : sandboxPaymentToken(card.number),
            expectedTotal: quote.value.totals.total,
            idempotencyKey: attempt.key(),
          });

      if (order.checkoutUrl) {
        if (!isSafeCheckoutUrl(order.checkoutUrl)) {
          failure = 'request_failed';
          return;
        }
        placed = order;
        attempt.renew();
        basket.clear();
        card = blankCard();
        if (typeof window !== 'undefined') {
          location.assign(order.checkoutUrl);
        }
        return;
      }

      placed = order;
      attempt.renew();
      basket.clear();
      card = blankCard();

      go({ view: 'checkout', step: 'done', order: order.id });
    } catch (error) {
      const code = payErrorCode(error);
      attempt.failed(code);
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
      if (failure === 'price_changed') {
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

  const steps = $derived(
    isPickup
      ? [$t('frameleaf_prints_step_store'), $t('frameleaf_prints_step_confirm')]
      : [$t('frameleaf_prints_step_address'), $t('frameleaf_prints_step_speed'), $t('frameleaf_prints_step_payment')],
  );
  const stepIndex = $derived(
    isPickup ? (step === 'payment' ? 1 : 0) : ['address', 'shipping', 'payment'].indexOf(step),
  );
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
        {@const payInStore =
          (placed && step === 'done' ? placed.checkoutMode : quote.value?.checkoutMode) === 'pay_in_store'}
        {@const summarySpeedName = resolveSpeedName(
          placed && step === 'done' ? placed.speedId : effectiveSpeedId,
          catalogue.shippingSpeeds,
          $t('frameleaf_prints_provider_walgreens_badge'),
        )}
        <dl class="pb-sums">
          <div>
            <dt>{$t('frameleaf_prints_subtotal')}</dt>
            <dd>{money(totals.subtotal)}</dd>
          </div>
          <div>
            <dt>{$t('frameleaf_prints_delivery_named', { values: { speed: summarySpeedName } })}</dt>
            <dd>
              {totals.shipping === 0 && (isPickup || placed?.fulfillmentMode === 'pickup')
                ? $t('frameleaf_prints_free_pickup')
                : money(totals.shipping)}
            </dd>
          </div>
          <div>
            <dt>{$t('frameleaf_prints_estimated_tax')}</dt>
            <dd>{money(totals.tax)}</dd>
          </div>
          <div class="is-total">
            <dt>
              {payInStore
                ? $t('frameleaf_prints_due_at_pickup')
                : step === 'done'
                  ? $t('frameleaf_prints_paid')
                  : $t('frameleaf_prints_estimated_total')}
            </dt>
            <dd aria-live="polite">{money(totals.total)}</dd>
          </div>
        </dl>
      {/if}
      {#if step !== 'done'}
        <p class="pb-muted">
          {isPickup ? $t('frameleaf_prints_pickup_pay_in_store_note') : $t('frameleaf_prints_tax_estimate_note')}
        </p>
      {/if}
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
            <p>
              {placed.pickupStore
                ? $t('frameleaf_prints_pickup_ready_note')
                : $t('frameleaf_prints_receipt_sent', { values: { email: authManager.user?.email ?? '' } })}
            </p>
          </div>
        </section>
        <section class="pb-card">
          <dl class="pb-facts">
            {#if placed.pickupStore}
              {#if placed.pickupCode}
                <div>
                  <dt>{$t('frameleaf_prints_pickup_code_label')}</dt>
                  <dd><span class="pb-pickup-code">{placed.pickupCode}</span></dd>
                </div>
              {/if}
              <div>
                <dt>{$t('frameleaf_prints_pickup_store_label')}</dt>
                <dd>
                  <span>{placed.pickupStore.name}</span>
                  <span>{placed.pickupStore.address}</span>
                  <span>{placed.pickupStore.city}, {placed.pickupStore.state} {placed.pickupStore.postcode}</span>
                  {#if placed.pickupStore.hours}<span>{placed.pickupStore.hours}</span>{/if}
                </dd>
              </div>
              <div>
                <dt>{$t('frameleaf_prints_step_payment')}</dt>
                <dd><span>{$t('frameleaf_prints_pickup_pay_at_counter')}</span></dd>
              </div>
            {:else}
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
            {/if}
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
    at={stepIndex}
  />
  <div class="pb-two">
    <div class="pb-main">
      {#if step === 'address'}
        {#if hasWalgreens}
          <section class="pb-card" aria-labelledby="pb-fulfillment">
            <h2 id="pb-fulfillment">{$t('frameleaf_prints_how_to_get')}</h2>
            <div class="pb-providers" role="radiogroup" aria-label={$t('frameleaf_prints_how_to_get')}>
              <button
                type="button"
                role="radio"
                aria-checked={fulfillmentMode === 'pickup'}
                disabled={!basketPickupEligible}
                class="pb-provider"
                onclick={() => (fulfillmentMode = 'pickup')}
              >
                <span class="pb-provider-head">
                  <strong>
                    <Icon icon={mdiStoreOutline} size="18" aria-hidden={true} />
                    {$t('frameleaf_prints_provider_walgreens_name')}
                  </strong>
                  <span class="pb-provider-badge">{$t('frameleaf_prints_provider_walgreens_badge')}</span>
                </span>
                <small>{$t('frameleaf_prints_provider_walgreens_desc')}</small>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={fulfillmentMode === 'delivery'}
                class="pb-provider"
                onclick={() => (fulfillmentMode = 'delivery')}
              >
                <span class="pb-provider-head">
                  <strong>
                    <Icon icon={mdiTruckDeliveryOutline} size="18" aria-hidden={true} />
                    {$t('frameleaf_prints_provider_delivery_name')}
                  </strong>
                  <span class="pb-provider-badge">{$t('frameleaf_prints_provider_delivery_badge')}</span>
                </span>
                <small>
                  {$t('frameleaf_prints_provider_delivery_desc', {
                    values: { country: catalogue.countryName || catalogue.countryCode || 'US' },
                  })}
                </small>
              </button>
            </div>
            {#if !basketPickupEligible}
              <p class="pb-muted">{$t('frameleaf_prints_pickup_items_unavailable')}</p>
            {/if}
          </section>
        {/if}

        {#if isPickup}
          <PrintsStorePicker bind:selected={selectedStore} initialQuery={saved?.postcode ?? ''} />
          <section class="pb-card" aria-labelledby="pb-pickup-contact">
            <h2 id="pb-pickup-contact">{$t('frameleaf_prints_pickup_contact_title')}</h2>
            <p class="pb-muted">{$t('frameleaf_prints_pickup_contact_hint')}</p>
            <div class="pb-form">
              <label class="is-wide">
                {$t('frameleaf_prints_full_name')}
                <input autocomplete="name" bind:value={pickupName} />
              </label>
              <label>
                {$t('frameleaf_prints_phone')}
                <input type="tel" autocomplete="tel" bind:value={pickupPhone} />
              </label>
              <label>
                {$t('frameleaf_prints_email_receipt')}
                <input type="email" autocomplete="email" bind:value={pickupEmail} />
              </label>
            </div>
            <div class="pb-row is-end">
              <Button variant="primary" disabled={!pickupContactComplete} onclick={continueFromFirstStep}>
                {$t('frameleaf_prints_continue_to_confirm')}
              </Button>
            </div>
          </section>
        {:else}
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
              <Button variant="primary" disabled={!addressComplete(deliverTo)} onclick={continueFromFirstStep}
                >{$t('frameleaf_prints_continue_to_speed')}</Button
              >
            </div>
          </section>
        {/if}
      {:else if step === 'shipping'}
        <section class="pb-card" aria-labelledby="pb-speed">
          <h2 id="pb-speed">{$t('frameleaf_prints_step_speed')}</h2>
          <p class="pb-muted">{$t('frameleaf_prints_printing_takes')}</p>
          <div class="pb-options" role="radiogroup" aria-label={$t('frameleaf_prints_step_speed')}>
            {#each deliverySpeeds as entry (entry.id)}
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
        <form
          class="pb-card"
          aria-labelledby="pb-pay"
          onsubmit={(event) => (event.preventDefault(), void submitOrder())}
        >
          <h2 id="pb-pay">{isPickup ? $t('frameleaf_prints_step_confirm') : $t('frameleaf_prints_step_payment')}</h2>
          {#if failure === 'declined'}
            <PrintsNotice tone="danger" title={$t('frameleaf_prints_declined_title')}>
              {$t('frameleaf_prints_declined_text')}
            </PrintsNotice>
          {:else if failure === 'unreachable'}
            <PrintsNotice tone="danger" icon={mdiCloudOffOutline} title={$t('frameleaf_prints_unreachable_title')}>
              {$t('frameleaf_prints_unreachable_text')}
              {#snippet action()}
                <Button disabled={!ready} onclick={() => void submitOrder()}>{$t('frameleaf_prints_try_again')}</Button>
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
            {#if isPickup && selectedStore}
              <div>
                <dt>{$t('frameleaf_prints_pickup_store_label')}</dt>
                <dd>
                  <span
                    >{selectedStore.name} — {selectedStore.address}, {selectedStore.city}, {selectedStore.state}
                    {selectedStore.postcode}</span
                  >
                </dd>
              </div>
              <div>
                <dt>{$t('frameleaf_prints_pickup_contact_title')}</dt>
                <dd><span>{pickupName} · {pickupPhone}</span></dd>
              </div>
            {:else}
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
            {/if}
          </dl>

          {#key isPickup}
            <PrintsConsentStep
              onAccepted={(accepted) => (consentAccepted = accepted)}
              {photoCount}
              partnerName={isPickup
                ? $t('frameleaf_prints_partner_walgreens')
                : $t('frameleaf_prints_partner_delivery')}
              {isPickup}
            />
          {/key}

          {#if isPickup}
            <p class="pb-muted">
              <Icon icon={mdiStoreOutline} size="14" aria-hidden={true} />
              {$t('frameleaf_prints_pickup_pay_in_store_note')}
            </p>
          {:else if useUnifiedCloudStore}
            <p class="pb-muted">
              <Icon icon={mdiLockOutline} size="14" aria-hidden={true} />
              {$t('frameleaf_prints_store_redirect_note')}
            </p>
          {:else}
            <PrintsPaymentForm bind:card />
            <p class="pb-muted">
              <Icon icon={mdiLockOutline} size="14" aria-hidden={true} />
              {$t('frameleaf_prints_pay_through_cloud')}
            </p>
          {/if}

          <div class="pb-row is-end">
            <Button onclick={() => go({ view: 'checkout', step: isPickup ? 'address' : 'shipping' })}>
              {$t('back')}
            </Button>
            <Button variant="primary" type="submit" disabled={!ready}>
              {#if isPickup}
                {paying ? $t('frameleaf_prints_pickup_placing') : $t('frameleaf_prints_pickup_place_order')}
              {:else if useUnifiedCloudStore}
                <Icon icon={mdiOpenInNew} size="16" aria-hidden={true} />
                {paying ? $t('frameleaf_prints_opening_store') : $t('frameleaf_prints_continue_to_store')}
              {:else}
                {$t('frameleaf_prints_pay', {
                  values: { amount: quote.value ? money(quote.value.totals.total) : '' },
                })}
              {/if}
            </Button>
          </div>
        </form>
      {/if}
    </div>
    {@render summary()}
  </div>
{/if}
