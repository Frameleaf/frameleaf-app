<script lang="ts">
  import type { CardDetails } from '$lib/frameleaf/prints/prints';
  import { t } from '$lib/frameleaf/american';

  /**
   * A plain card form (mock `PaymentForm`): no payment brand, because who takes payment is undecided
   * (FL-841). The details stay in the page; only the payment token is sent.
   */
  let { card = $bindable() }: { card: CardDetails } = $props();
</script>

<div class="pb-form">
  <label class="is-wide">{$t('frameleaf_prints_card_name')}<input autocomplete="off" bind:value={card.name} /></label>
  <label class="is-wide"
    >{$t('frameleaf_prints_card_number')}<input
      inputmode="numeric"
      autocomplete="off"
      placeholder="0000 0000 0000 0000"
      bind:value={card.number}
    /></label
  >
  <label
    >{$t('frameleaf_prints_card_expiry')}<input
      autocomplete="off"
      placeholder={$t('frameleaf_prints_card_expiry_placeholder')}
      bind:value={card.expiry}
    /></label
  >
  <label
    >{$t('frameleaf_prints_card_code')}<input
      inputmode="numeric"
      autocomplete="off"
      placeholder={$t('frameleaf_prints_card_code_placeholder')}
      bind:value={card.code}
    /></label
  >
</div>
