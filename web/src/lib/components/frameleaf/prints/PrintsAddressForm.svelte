<script lang="ts">
  import type { PrintAddress } from '$lib/frameleaf/prints/api';
  import { t } from 'svelte-i18n';

  /** A delivery address (mock `AddressForm`); the country is typed or chosen from the lab's list. */
  let {
    value = $bindable(),
    countries,
    email = $bindable(),
    withEmail = false,
  }: { value: PrintAddress; countries: string[]; email?: string; withEmail?: boolean } = $props();
  const listId = $props.id();
</script>

<div class="pb-form">
  {#if withEmail}
    <label class="is-wide"
      >{$t('frameleaf_prints_email_receipt')}<input
        type="email"
        autocomplete="email"
        required
        bind:value={email}
      /></label
    >
  {/if}
  <label class="is-wide">{$t('frameleaf_prints_full_name')}<input autocomplete="name" bind:value={value.name} /></label>
  <label class="is-wide"
    >{$t('frameleaf_prints_address')}<input
      autocomplete="address-line1"
      placeholder={$t('frameleaf_prints_address_placeholder')}
      bind:value={value.line1}
    /></label
  >
  <label class="is-wide"
    >{$t('frameleaf_prints_address_line2')}<input autocomplete="address-line2" bind:value={value.line2} /></label
  >
  <label>{$t('frameleaf_prints_city')}<input autocomplete="address-level2" bind:value={value.city} /></label>
  <label>{$t('frameleaf_prints_region')}<input autocomplete="address-level1" bind:value={value.region} /></label>
  <label>{$t('frameleaf_prints_postcode')}<input autocomplete="postal-code" bind:value={value.postcode} /></label>
  <label
    >{$t('frameleaf_prints_country')}<input
      list="{listId}-countries"
      autocomplete="country-name"
      placeholder={$t('frameleaf_prints_country_placeholder')}
      bind:value={value.country}
    /></label
  >
  <datalist id="{listId}-countries">
    {#each countries as country (country)}<option value={country}></option>{/each}
  </datalist>
  <label class="is-wide"
    >{$t('frameleaf_prints_phone')}<input type="tel" autocomplete="tel" bind:value={value.phone} /></label
  >
</div>
