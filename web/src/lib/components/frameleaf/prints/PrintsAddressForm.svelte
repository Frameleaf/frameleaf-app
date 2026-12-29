<script lang="ts">
  import PrintsAddressSearch from '$lib/components/frameleaf/prints/PrintsAddressSearch.svelte';
  import type { PrintAddress } from '$lib/frameleaf/prints/api';
  import type { PrintAddressLookupResponseDto } from '@frameleaf/sdk';
  import { t } from '$lib/frameleaf/american';

  /**
   * A delivery address (mock `AddressForm`). With `searchIn`, a country's code, an address there can be looked up.
   * `placeOnly` leaves out who it is for.
   */
  let {
    value = $bindable(),
    countries,
    countryCode,
    searchIn,
    email = $bindable(),
    withEmail = false,
    placeOnly = false,
  }: {
    value: PrintAddress;
    countries: string[];
    countryCode?: string;
    searchIn?: string;
    email?: string;
    withEmail?: boolean;
    placeOnly?: boolean;
  } = $props();

  // A country the lab doesn't list (an address kept from before) stays visible until another is chosen.
  const choices = $derived(
    !value.country || countries.includes(value.country) ? countries : [value.country, ...countries],
  );

  function fill(found: PrintAddressLookupResponseDto) {
    const { line1, line2, city, region, postcode } = found;
    value = { ...value, line1: line1 || value.line1, line2, city, region, postcode };
  }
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
  {#if !placeOnly}
    <label>{$t('frameleaf_prints_full_name')}<input autocomplete="name" bind:value={value.name} /></label>
  {/if}
  <label class={placeOnly ? 'is-wide' : undefined}
    >{$t('frameleaf_prints_country')}<select autocomplete="country-name" bind:value={value.country}>
      {#if !value.country}<option value="" disabled>{$t('frameleaf_prints_country_placeholder')}</option>{/if}
      {#each choices as country (country)}<option value={country}>{country}</option>{/each}
    </select></label
  >
  {#if searchIn}
    {#key searchIn}<PrintsAddressSearch countryCode={searchIn} onSelect={fill} />{/key}
  {/if}
  <label class="is-wide"
    >{$t('frameleaf_prints_address')}<input
      autocomplete="address-line1"
      placeholder={searchIn ? undefined : $t('frameleaf_prints_address_placeholder')}
      bind:value={value.line1}
    /></label
  >
  <label class="is-wide"
    >{$t('frameleaf_prints_address_line2')}<input autocomplete="address-line2" bind:value={value.line2} /></label
  >
  <label class="is-wide"
    >{$t('frameleaf_prints_city')}<input autocomplete="address-level2" bind:value={value.city} /></label
  >
  <label
    >{countryCode && ['US', 'CA', 'AU'].includes(countryCode)
      ? $t('frameleaf_prints_state_or_province')
      : $t('frameleaf_prints_region')}<input autocomplete="address-level1" bind:value={value.region} /></label
  >
  <label
    >{countryCode && ['US', 'CA'].includes(countryCode)
      ? $t('frameleaf_prints_zip_or_postal_code')
      : $t('frameleaf_prints_postcode')}<input autocomplete="postal-code" bind:value={value.postcode} /></label
  >
  {#if !placeOnly}
    <label class="is-wide"
      >{$t('frameleaf_prints_phone')}<input type="tel" autocomplete="tel" bind:value={value.phone} /></label
    >
  {/if}
</div>
