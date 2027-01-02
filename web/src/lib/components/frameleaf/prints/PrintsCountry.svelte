<script lang="ts">
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import { t } from '$lib/frameleaf/american';
  import { locateCountry } from '$lib/frameleaf/prints/location';
  import type { PrintDesignStoreResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiCrosshairsGps } from '@mdi/js';

  /** Deliver to (mock `picker`): every country the store ships to, the current one first. */
  let {
    countries,
    current,
    reason,
    onCountry,
    onClose,
  }: {
    countries: PrintDesignStoreResponseDto['countries'];
    current: string;
    /** Why it opened by itself: the location was `unknown`, or `elsewhere`. */
    reason?: string;
    onCountry: (code: string) => void;
    onClose: () => void;
  } = $props();

  let open = $state(true);
  let query = $state('');
  let looking = $state(false);
  let place = $derived(reason);
  const shown = $derived(
    countries
      .filter(({ code, name, currency }) =>
        `${name} ${code} ${currency}`.toLowerCase().includes(query.trim().toLowerCase()),
      )
      .sort((a, b) => Number(b.code === current) - Number(a.code === current) || a.name.localeCompare(b.name)),
  );

  let asking = 0;
  function choose(code: string) {
    asking++;
    onCountry(code);
    open = false;
  }
  async function locate() {
    looking = true;
    const mine = ++asking;
    const found = await locateCountry(countries);
    looking = false;
    if (mine !== asking) {
      return;
    }
    if (countries.some(({ code }) => code === found)) {
      choose(found);
    } else {
      place = found;
    }
  }
</script>

<Dialog
  bind:open
  title={$t('frameleaf_prints_store_deliver_to')}
  closeLabel={$t('close')}
  onClosed={() => (asking++, onClose())}
>
  <div class="pb-countries">
    {#if place}
      <p class="pb-muted" role="status">
        {place === 'elsewhere' ? $t('frameleaf_prints_store_elsewhere') : $t('frameleaf_prints_store_unknown_place')}
      </p>
    {/if}
    <p class="pb-muted">{$t('frameleaf_prints_store_where_text')}</p>
    <Button disabled={looking} onclick={() => void locate()}
      ><Icon icon={mdiCrosshairsGps} size="18" aria-hidden={true} />{$t('frameleaf_prints_store_use_location')}</Button
    >
    <!-- svelte-ignore a11y_autofocus -->
    <input
      class="pb-search"
      type="search"
      autofocus
      bind:value={query}
      placeholder={$t('frameleaf_prints_store_search_countries')}
      aria-label={$t('frameleaf_prints_store_search_countries')}
    />
    <ul aria-label={$t('frameleaf_prints_store_countries')}>
      {#each shown as country (country.code)}
        <li>
          <button
            type="button"
            aria-current={country.code === current ? 'true' : undefined}
            onclick={() => choose(country.code)}
          >
            <span class="pb-code" aria-hidden="true">{country.code}</span>
            <span>{country.name}</span>
            <span class="pb-muted">{country.currency}</span>
          </button>
        </li>
      {:else}
        <li class="pb-muted">{$t('frameleaf_prints_store_no_country')}</li>
      {/each}
    </ul>
  </div>
</Dialog>
