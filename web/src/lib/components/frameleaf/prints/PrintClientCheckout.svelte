<script lang="ts">
  import PrintsAddressForm from '$lib/components/frameleaf/prints/PrintsAddressForm.svelte';
  import PrintsNotice from '$lib/components/frameleaf/prints/PrintsNotice.svelte';
  import PrintsPaymentForm from '$lib/components/frameleaf/prints/PrintsPaymentForm.svelte';
  import type { GalleryPrintProducts, PrintAddress } from '$lib/frameleaf/prints/api';
  import { formatWindow, type CardDetails } from '$lib/frameleaf/prints/prints';
  import { locale } from '$lib/stores/preferences.store';
  import { t, type Translations } from 'svelte-i18n';

  /**
   * A guest checkout (mock `ClientBuyPrints`, checkout step): an email and address, the delivery speed
   * with arrival dates, the card, and the sums with estimated tax. A refused payment shows its reason
   * here, and the basket is kept.
   */
  let {
    store,
    failure,
    totals,
    preview,
    email = $bindable(),
    address = $bindable(),
    card = $bindable(),
    speedId = $bindable(),
    money,
  }: {
    store: GalleryPrintProducts;
    /** The last payment's error code, or ''. */
    failure: string;
    totals: { subtotal: number; shipping: number; tax: number; total: number };
    preview: boolean;
    email: string;
    address: PrintAddress;
    card: CardDetails;
    speedId: string;
    money: (cents: number) => string;
  } = $props();

  const failures: Record<string, [Translations, Translations]> = {
    declined: ['frameleaf_clients_print_declined_title', 'frameleaf_clients_print_declined_text'],
    unreachable: ['frameleaf_clients_print_unreachable_title', 'frameleaf_clients_print_unreachable_text'],
    unconfirmed: ['frameleaf_prints_unconfirmed_title', 'frameleaf_prints_unconfirmed_text'],
    cloud_unlinked: ['frameleaf_clients_print_unlinked_title', 'frameleaf_clients_print_unlinked_text'],
    undeliverable: ['frameleaf_clients_print_undeliverable_title', 'frameleaf_clients_print_undeliverable_text'],
    unavailable: ['frameleaf_clients_print_unavailable_title', 'frameleaf_clients_print_unavailable_text'],
    unprintable: ['frameleaf_clients_print_unprintable_title', 'frameleaf_clients_print_unprintable_text'],
    price_changed: ['frameleaf_prints_price_changed_title', 'frameleaf_prints_price_changed_text'],
    rate_limited: ['frameleaf_clients_print_rate_limited_title', 'frameleaf_clients_print_rate_limited_text'],
    idempotency: ['frameleaf_clients_print_idempotency_title', 'frameleaf_clients_print_idempotency_text'],
  };
  const notice = $derived(
    failure
      ? (failures[failure] ?? ['frameleaf_clients_print_failed_title', 'frameleaf_clients_print_failed_text'])
      : null,
  );
</script>

<div class="pb-client-checkout">
  {#if notice}
    <PrintsNotice tone="danger" title={$t(notice[0])}>{$t(notice[1])}</PrintsNotice>
  {/if}
  {#if preview}
    <PrintsNotice tone="info" title={$t('frameleaf_clients_print_preview_title')}
      >{$t('frameleaf_clients_print_preview_text')}</PrintsNotice
    >
  {/if}
  <section>
    <h3>{$t('frameleaf_clients_print_where')}</h3>
    <p class="pb-muted">{$t('frameleaf_clients_print_no_account')}</p>
    <PrintsAddressForm withEmail bind:email bind:value={address} countries={store.countries} />
  </section>
  <section>
    <h3>{$t('frameleaf_clients_print_delivery')}</h3>
    <div class="pb-options" role="radiogroup" aria-label={$t('frameleaf_clients_print_delivery_speed')}>
      {#each store.shippingSpeeds as speed (speed.id)}
        <button
          type="button"
          role="radio"
          aria-checked={speedId === speed.id}
          class="pb-option"
          onclick={() => (speedId = speed.id)}
        >
          <span class="pb-radio"></span>
          <span>
            <strong
              >{$t('frameleaf_clients_print_arrives', {
                values: { speed: speed.name, window: formatWindow(speed.arrivesFrom, speed.arrivesTo, $locale) },
              })}</strong
            >
            <small>{speed.note}</small>
          </span>
          <b>{money(speed.price)}</b>
        </button>
      {/each}
    </div>
  </section>
  <section>
    <h3>{$t('frameleaf_clients_print_payment')}</h3>
    <PrintsPaymentForm bind:card />
  </section>
  <dl class="pb-sums">
    <div>
      <dt>{$t('frameleaf_clients_print_subtotal')}</dt>
      <dd>{money(totals.subtotal)}</dd>
    </div>
    <div>
      <dt>{$t('frameleaf_clients_print_delivery')}</dt>
      <dd>{money(totals.shipping)}</dd>
    </div>
    <div>
      <dt>{$t('frameleaf_clients_print_estimated_tax')}</dt>
      <dd>{money(totals.tax)}</dd>
    </div>
    <div class="is-total">
      <dt>{$t('frameleaf_clients_print_total')}</dt>
      <dd>{money(totals.total)}</dd>
    </div>
  </dl>
</div>
