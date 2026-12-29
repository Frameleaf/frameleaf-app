<script lang="ts">
  import { look } from '$lib/frameleaf/look.svelte';
  import { menuName } from '$lib/frameleaf/menu-name';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import PrintsChoice from '$lib/components/frameleaf/prints/PrintsChoice.svelte';
  import PrintsNotice from '$lib/components/frameleaf/prints/PrintsNotice.svelte';
  import {
    printErrorCode,
    printsApi,
    printStoreApi,
    type PrintMarkup,
    type PrintPriceList,
  } from '$lib/frameleaf/prints/api';
  import { confirmFrameleaf } from '$lib/frameleaf/confirm';
  import { formatMoney } from '$lib/frameleaf/number-format';
  import {
    currencySymbol,
    listSave,
    markupInput,
    markupOfType,
    markupValue,
    switchItems,
  } from '$lib/frameleaf/prints/store';
  import { locale } from '$lib/stores/preferences.store';
  import { Icon, toastManager } from '@frameleaf/ui';
  import { mdiArrowLeft, mdiCheckCircleOutline, mdiDeleteOutline } from '@mdi/js';
  import { onDestroy, onMount, untrack } from 'svelte';
  import { t } from 'svelte-i18n';

  /**
   * One price list (mock `PriceListEditor`): name, markup on everything, rounding, the default for new
   * shoots, then per product a switch and a table of sizes. Changes save a moment after the last one;
   * the figures in the table are the server's answer to the last save.
   */
  let {
    list,
    currency,
    feeRate,
    shoots,
    onSaved,
    onDeleted,
    onBack,
  }: {
    list: PrintPriceList;
    currency: string;
    feeRate: number;
    /** Names of the shoots selling with this list. */
    shoots: string[];
    onSaved: (list: PrintPriceList) => void;
    onDeleted: () => void;
    onBack: () => void;
  } = $props();
  /** Names of sections take capitals in 2.0. */
  const heading: typeof $menuName = $derived(look.isV2 ? $menuName : $t);

  const SAVE_MS = 600;
  let draft = $state(untrack(() => listSave(list)));
  let rows = $state(untrack(() => list.rows));
  let saveState = $state<'idle' | 'saving' | 'error'>('idle');
  let problem = $state('');
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | null = null;
  let pending = false;
  const listId = untrack(() => list.id);
  /** Each product's line under its name, from the catalogue; the table works without it. */
  let blurbs = $state<Record<string, string>>({});
  onMount(() => {
    printsApi
      .catalogue()
      .then(
        (catalogue) => (blurbs = Object.fromEntries(catalogue.products.map((product) => [product.id, product.blurb]))),
      )
      .catch(() => {});
  });

  const money = (cents: number) => formatMoney(cents, currency, $locale);
  const symbol = $derived(currencySymbol(currency, $locale));
  const feeText = $derived(`${Math.round(feeRate * 1000) / 10}%`);
  const products = $derived.by(() => {
    const groups: { id: string; name: string; rows: typeof rows }[] = [];
    for (const row of rows) {
      const group = groups.find((entry) => entry.id === row.productId);
      if (group) {
        group.rows.push(row);
      } else {
        groups.push({ id: row.productId, name: row.product, rows: [row] });
      }
    }
    return groups;
  });
  const isOn = (key: string) => !draft.off.includes(key);
  const markupOf = (key: string): PrintMarkup => draft.markups[key] ?? draft.defaultMarkup;
  const roundings = $derived([
    { value: 'none', label: $t('frameleaf_clients_print_rounding_none') },
    { value: '99', label: $t('frameleaf_clients_print_rounding_99') },
    { value: 'whole', label: $t('frameleaf_clients_print_rounding_whole') },
    { value: 'five', label: $t('frameleaf_clients_print_rounding_five') },
  ]);

  function change() {
    clearTimeout(timer);
    timer = setTimeout(() => void save(), SAVE_MS);
  }

  async function save() {
    clearTimeout(timer);
    if (running) {
      pending = true;
      return running;
    }
    if (!draft.name.trim()) {
      return;
    }
    saveState = 'saving';
    running = (async () => {
      try {
        const saved = await printStoreApi.updateList(listId, listSave(draft));
        rows = saved.rows;
        // The server keeps the default the default until another list takes it over.
        draft.isDefault = saved.isDefault;
        saveState = 'idle';
        onSaved(saved);
      } catch {
        saveState = 'error';
      } finally {
        running = null;
      }
    })();
    await running;
    if (pending) {
      pending = false;
      await save();
    }
  }

  onDestroy(() => {
    if (timer) {
      clearTimeout(timer);
      void save();
    }
  });

  function setMarkup(key: string, next: PrintMarkup) {
    draft.markups = { ...draft.markups, [key]: next };
    change();
  }

  function useListMarkup(key: string) {
    draft.markups = Object.fromEntries(Object.entries(draft.markups).filter(([item]) => item !== key));
    change();
  }

  function sell(keys: string[], on: boolean) {
    draft.off = switchItems(draft.off, keys, on);
    change();
  }

  async function done() {
    if (timer || running) {
      await save();
    }
    if (saveState === 'error') {
      return;
    }
    toastManager.primary($t('frameleaf_clients_print_toast_saved', { values: { name: draft.name } }));
    onBack();
  }

  async function remove() {
    problem = '';
    const confirmed = await confirmFrameleaf({
      title: $t('frameleaf_clients_print_delete_title', { values: { name: draft.name } }),
      prompt: $t('frameleaf_clients_print_delete_prompt'),
      confirmText: $t('frameleaf_clients_print_delete'),
      danger: true,
    });
    if (!confirmed) {
      return;
    }
    clearTimeout(timer);
    timer = undefined;
    try {
      await printStoreApi.deleteList(listId);
      toastManager.primary($t('frameleaf_clients_print_toast_deleted', { values: { name: draft.name } }));
      onDeleted();
    } catch (error) {
      problem =
        printErrorCode(error) === 'default'
          ? $t('frameleaf_clients_print_delete_default')
          : $t('frameleaf_clients_print_delete_failed');
    }
  }
</script>

<button type="button" class="pb-back" onclick={() => void done()}
  ><Icon icon={mdiArrowLeft} size="18" aria-hidden={true} />{$t('frameleaf_clients_print_tab_lists')}</button
>
<section class="pb-card">
  <div class="pb-store-form">
    <label>
      {$t('frameleaf_clients_print_name')}
      <input bind:value={draft.name} maxlength={100} required oninput={change} />
    </label>
    <div class="pb-field">
      <span>{$t('frameleaf_clients_print_markup_all')}</span>
      <div class="pb-store-markup">
        <input
          type="number"
          min="0"
          step={draft.defaultMarkup.type === 'fixed' ? '0.01' : '1'}
          aria-label={$t('frameleaf_clients_print_markup_all')}
          value={markupInput(draft.defaultMarkup)}
          oninput={(event) => {
            draft.defaultMarkup = {
              ...draft.defaultMarkup,
              value: markupValue(draft.defaultMarkup.type, event.currentTarget.value),
            };
            change();
          }}
        />
        <PrintsChoice
          label={$t('frameleaf_clients_print_markup_is')}
          value={draft.defaultMarkup.type}
          onChange={(type) => {
            draft.defaultMarkup = markupOfType(type);
            change();
          }}
          options={[
            { value: 'percent', label: '%' },
            { value: 'fixed', label: symbol },
          ]}
        />
      </div>
    </div>
    <label>
      {$t('frameleaf_clients_print_round')}
      <select bind:value={draft.rounding} onchange={change}>
        {#each roundings as entry (entry.value)}<option value={entry.value}>{entry.label}</option>{/each}
      </select>
    </label>
  </div>
  <label class="pb-check">
    <input type="checkbox" bind:checked={draft.isDefault} onchange={change} />
    {$t('frameleaf_clients_print_use_for_new')}
  </label>
  <PrintsNotice tone="info" title={$t('frameleaf_clients_print_how_title')}
    >{$t('frameleaf_clients_print_how_text', { values: { fee: feeText } })}</PrintsNotice
  >
</section>
{#each products as product (product.id)}
  {@const anyOn = product.rows.some((row) => isOn(row.key))}
  {@const allOn = product.rows.every((row) => isOn(row.key))}
  <section class="pb-card pb-store-product" aria-label={product.name}>
    <div class="pb-section-head">
      <h2>
        {product.name}{#if blurbs[product.id]}<small>{blurbs[product.id]}</small>{/if}
      </h2>
      <div class="pb-row">
        <span class="pb-muted"
          >{anyOn
            ? allOn
              ? $t('frameleaf_clients_print_all_sizes_on')
              : $t('frameleaf_clients_print_some_sizes_on')
            : $t('frameleaf_clients_print_not_for_sale')}</span
        >
        <label class="pb-switch"
          ><input
            type="checkbox"
            role="switch"
            checked={anyOn}
            aria-label={$t('frameleaf_clients_print_sell_product', { values: { product: product.name } })}
            onchange={(event) =>
              sell(
                product.rows.map((row) => row.key),
                event.currentTarget.checked,
              )}
          /></label
        >
      </div>
    </div>
    <table class="pb-store-table">
      <thead>
        <tr>
          <th scope="col">{$t('frameleaf_clients_print_col_size')}</th>
          <th scope="col">{$t('frameleaf_clients_print_col_cost')}</th>
          <th scope="col">{$t('frameleaf_clients_print_col_markup')}</th>
          <th scope="col">{$t('frameleaf_clients_print_col_pays')}</th>
          <th scope="col">{$t('frameleaf_clients_print_col_fee')}</th>
          <th scope="col">{$t('frameleaf_clients_print_col_keep')}</th>
          <th scope="col"><span class="pb-sr">{$t('frameleaf_clients_print_col_for_sale')}</span></th>
        </tr>
      </thead>
      <tbody>
        {#each product.rows as row (row.key)}
          {@const on = isOn(row.key)}
          {@const markup = markupOf(row.key)}
          {@const names = { product: product.name, size: row.size }}
          <tr class={on ? undefined : 'is-off'}>
            <th scope="row">{row.size}</th>
            <td data-label={$t('frameleaf_clients_print_col_cost')}>{money(row.cost)}</td>
            <td data-label={$t('frameleaf_clients_print_col_markup')}>
              <span class="pb-store-markup">
                <input
                  type="number"
                  min="0"
                  step={markup.type === 'fixed' ? '0.01' : '1'}
                  disabled={!on}
                  aria-label={$t('frameleaf_clients_print_markup_for', { values: names })}
                  value={markupInput(markup)}
                  oninput={(event) =>
                    setMarkup(row.key, { ...markup, value: markupValue(markup.type, event.currentTarget.value) })}
                />
                <select
                  disabled={!on}
                  aria-label={$t('frameleaf_clients_print_markup_type_for', { values: names })}
                  value={markup.type}
                  onchange={(event) =>
                    setMarkup(
                      row.key,
                      markupOfType(event.currentTarget.value as PrintMarkup['type'], draft.defaultMarkup),
                    )}
                >
                  <option value="percent">%</option>
                  <option value="fixed">{symbol}</option>
                </select>
              </span>
              {#if draft.markups[row.key] && on}
                <button type="button" class="pb-link" onclick={() => useListMarkup(row.key)}
                  >{$t('frameleaf_clients_print_use_list_markup')}</button
                >
              {/if}
            </td>
            <td data-label={$t('frameleaf_clients_print_col_pays')}><b>{row.on ? money(row.price) : '–'}</b></td>
            <td data-label={$t('frameleaf_clients_print_col_fee')}>{row.on ? money(row.fee) : '–'}</td>
            <td data-label={$t('frameleaf_clients_print_col_keep')}
              ><b class="pb-keep">{row.on ? money(row.profit) : '–'}</b></td
            >
            <td data-label={$t('frameleaf_clients_print_col_for_sale')}>
              <label class="pb-switch"
                ><input
                  type="checkbox"
                  role="switch"
                  checked={on}
                  aria-label={$t('frameleaf_clients_print_sell_item', { values: names })}
                  onchange={(event) => sell([row.key], event.currentTarget.checked)}
                /></label
              >
            </td>
          </tr>
        {/each}
      </tbody>
    </table>
  </section>
{/each}
<section class="pb-card">
  <h2>{heading('frameleaf_clients_print_shoots_using')}</h2>
  {#if shoots.length}
    <ul class="pb-store-chips">
      {#each shoots as name (name)}<li>{name}</li>{/each}
    </ul>
  {:else}
    <p class="pb-muted">{$t('frameleaf_clients_print_shoots_using_none')}</p>
  {/if}
  {#if saveState === 'error'}
    <PrintsNotice tone="danger" title={$t('frameleaf_clients_print_save_failed')}>
      {#snippet action()}<Button onclick={() => void save()}>{$t('frameleaf_error_retry')}</Button>{/snippet}
    </PrintsNotice>
  {/if}
  {#if problem}<PrintsNotice tone="danger" title={problem} />{/if}
  <div class="pb-row is-end">
    <span class="pb-muted pb-grow" role="status">
      {#if saveState === 'saving'}{$t('frameleaf_clients_print_saving')}{:else}<Icon
          icon={mdiCheckCircleOutline}
          size="14"
          aria-hidden={true}
        />
        {$t('frameleaf_clients_print_saved_note')}{/if}
    </span>
    <Button variant="quiet" onclick={() => void remove()}
      ><Icon icon={mdiDeleteOutline} size="18" aria-hidden={true} />{$t('frameleaf_clients_print_delete')}</Button
    >
    <Button variant="primary" onclick={() => void done()}>{$t('done')}</Button>
  </div>
</section>
