<script lang="ts">
  import { look } from '$lib/frameleaf/look.svelte';
  import { menuName } from '$lib/frameleaf/menu-name';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import ListSkeleton from '$lib/components/frameleaf/ListSkeleton.svelte';
  import Toggle from '$lib/components/frameleaf/Toggle.svelte';
  import PrintPriceListEditor from '$lib/components/frameleaf/prints/PrintPriceListEditor.svelte';
  import PrintsEmpty from '$lib/components/frameleaf/prints/PrintsEmpty.svelte';
  import PrintsNotice from '$lib/components/frameleaf/prints/PrintsNotice.svelte';
  import PrintStoreOrders from '$lib/components/frameleaf/prints/PrintStoreOrders.svelte';
  import { PrintError, printStoreApi, type PrintPriceList, type PrintStore } from '$lib/frameleaf/prints/api';
  import '$lib/frameleaf/prints/prints.css';
  import { newListSave, replaceList, rowsOn, sampleRow } from '$lib/frameleaf/prints/store';
  import { formatMoney } from '$lib/frameleaf/number-format';
  import { locale } from '$lib/stores/preferences.store';
  import { Icon, toastManager } from '@frameleaf/ui';
  import { mdiPlus, mdiPrinterOutline, mdiTagOutline } from '@mdi/js';
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  /**
   * Clients › Print store (FL-1070, approved mock FL-857 `PrintStore`): the store's switch, price lists
   * and which shoots sell with which, the price list editor, and store orders and earnings. Every
   * price, cost and fee is the server's.
   *
   * FL-2326: a server whose print store is not offered yet (`printStore` feature, off on a released server until
   * the print partner is chosen) says so plainly instead of asking and calling the refusal a failed load.
   */
  let { available = true }: { available?: boolean } = $props();
  /** Names of sections take capitals in 2.0. */
  const heading: typeof $menuName = $derived(look.isV2 ? $menuName : $t);

  let store = $state<PrintStore | null>(null);
  let loading = $state(true);
  let failed = $state(false);
  let busy = $state(false);
  let view = $state<'lists' | 'list' | 'orders'>('lists');
  let listId = $state('');
  let problem = $state('');
  /** The switch's own state, so a refused change can put it back. */
  let enabled = $state(false);

  const money = (cents: number) => formatMoney(cents, store?.currency ?? 'USD', $locale);
  const markupText = (list: PrintPriceList) =>
    list.defaultMarkup.type === 'fixed'
      ? $t('frameleaf_clients_print_markup_fixed', { values: { amount: money(list.defaultMarkup.value) } })
      : $t('frameleaf_clients_print_markup_percent', { values: { value: list.defaultMarkup.value } });
  const itemName = (row: { productId: string; product: string; size: string }) =>
    row.productId === 'prints'
      ? $t('frameleaf_clients_print_line_print', { values: { size: row.size } })
      : $t('frameleaf_clients_print_line_product', { values: { product: row.product, size: row.size } });
  const list = $derived(store?.priceLists.find((entry) => entry.id === listId));

  /** The server refused the store as not offered here (its 404), so there is nothing to try again. */
  let offered = $state(true);
  const open = $derived(available && offered);

  async function load(quiet = false) {
    if (!quiet) {
      loading = true;
    }
    failed = false;
    try {
      store = await printStoreApi.get();
      enabled = store.enabled;
    } catch (error) {
      if (error instanceof PrintError && error.status === 404) {
        offered = false;
      } else {
        failed = !store;
      }
    } finally {
      loading = false;
    }
  }
  onMount(() => {
    if (available) {
      void load();
    }
  });

  async function setEnabled(value: boolean) {
    if (!store) {
      return;
    }
    busy = true;
    problem = '';
    try {
      store = await printStoreApi.update(value);
      enabled = store.enabled;
      toastManager.primary(value ? $t('frameleaf_clients_print_toast_on') : $t('frameleaf_clients_print_toast_off'));
    } catch {
      enabled = !value;
      problem = $t('frameleaf_clients_print_toggle_failed');
    } finally {
      busy = false;
    }
  }

  async function newList() {
    if (!store) {
      return;
    }
    busy = true;
    problem = '';
    try {
      const created = await printStoreApi.createList(
        newListSave($t('frameleaf_clients_print_new_list'), store.priceLists.length === 0),
      );
      store.priceLists = [...replaceList(store.priceLists, created), created];
      listId = created.id;
      view = 'list';
    } catch {
      problem = $t('frameleaf_clients_print_create_failed');
    } finally {
      busy = false;
    }
  }

  async function setShoot(shootId: string, priceListId: string | null) {
    busy = true;
    problem = '';
    try {
      store = await printStoreApi.setShoot(shootId, priceListId);
    } catch {
      problem = $t('frameleaf_clients_print_shoot_failed');
    } finally {
      busy = false;
    }
  }

  function backToLists() {
    view = 'lists';
    listId = '';
    // The default list's shoots and the others' badges may have moved with the last change.
    void load(true);
  }
</script>

<div class="pb-store">
  {#if !open}
    <PrintsNotice title={$t('frameleaf_clients_print_store_unavailable_title')}
      >{$t('frameleaf_clients_print_store_unavailable_text')}</PrintsNotice
    >
  {:else if view === 'list' && store && list}
    <PrintPriceListEditor
      {list}
      currency={store.currency}
      feeRate={store.feeRate}
      shoots={store.shoots.filter((shoot) => shoot.priceListId === list.id).map((shoot) => shoot.name)}
      onSaved={(saved) => store && (store.priceLists = replaceList(store.priceLists, saved))}
      onDeleted={() => {
        if (store) {
          store.priceLists = store.priceLists.filter((entry) => entry.id !== list.id);
        }
        backToLists();
      }}
      onBack={backToLists}
    />
  {:else if loading}
    <ListSkeleton rows={3} />
  {:else if failed || !store}
    <InlineError message={$t('frameleaf_clients_print_lists_failed')} onRetry={() => load()} />
  {:else}
    <section class="pb-card pb-store-switch">
      <span class="pb-empty-icon"><Icon icon={mdiPrinterOutline} size="26" aria-hidden={true} /></span>
      <div>
        <h2>{heading('frameleaf_clients_print_sell_title')}</h2>
        <p class="pb-muted">
          {store.enabled ? $t('frameleaf_clients_print_sell_on') : $t('frameleaf_clients_print_sell_off')}
        </p>
      </div>
      <Toggle
        label={$t('frameleaf_clients_print_store_title')}
        bind:checked={enabled}
        disabled={busy}
        onLabel={$t('frameleaf_clients_print_on')}
        offLabel={$t('frameleaf_clients_print_off')}
        onChange={(value) => void setEnabled(value)}
      />
    </section>
    {#if store.sample}<p class="pb-muted">{$t('frameleaf_prints_sample_prices')}</p>{/if}
    {#if !store.cloudLinked}
      <PrintsNotice tone="warning" title={$t('frameleaf_clients_print_not_linked_title')}
        >{$t('frameleaf_clients_print_not_linked_text')}</PrintsNotice
      >
    {/if}
    {#if problem}<PrintsNotice tone="danger" title={problem} />{/if}
    <nav class="pb-tabs" aria-label={$t('frameleaf_clients_print_store_title')}>
      {#each [['lists', $t('frameleaf_clients_print_tab_lists')], ['orders', $t('frameleaf_clients_print_tab_orders')]] as const as [id, label] (id)}
        <button type="button" aria-current={view === id ? 'page' : undefined} onclick={() => (view = id)}
          >{label}</button
        >
      {/each}
    </nav>
    {#if view === 'orders'}
      <PrintStoreOrders feeRate={store.feeRate} currency={store.currency} />
    {:else if store.priceLists.length === 0}
      <PrintsEmpty
        icon={mdiTagOutline}
        title={$t('frameleaf_clients_print_empty_title')}
        text={$t('frameleaf_clients_print_empty_text')}
      >
        {#snippet action()}
          <Button variant="primary" disabled={busy} onclick={() => void newList()}
            ><Icon icon={mdiPlus} size="18" aria-hidden={true} />{$t('frameleaf_clients_print_create')}</Button
          >
        {/snippet}
      </PrintsEmpty>
    {:else}
      <section class="pb-section" aria-labelledby="pb-lists">
        <div class="pb-section-head">
          <h2 id="pb-lists">{heading('frameleaf_clients_print_tab_lists')}</h2>
          <Button disabled={busy} onclick={() => void newList()}
            ><Icon icon={mdiPlus} size="18" aria-hidden={true} />{$t('frameleaf_clients_print_new_list')}</Button
          >
        </div>
        <ul class="pb-store-lists">
          {#each store.priceLists as entry (entry.id)}
            {@const sample = sampleRow(entry.rows)}
            <li>
              <div class="pb-store-list-name">
                <strong
                  >{entry.name}{#if entry.isDefault}<span class="pb-status"
                      >{$t('frameleaf_clients_print_default_badge')}</span
                    >{/if}</strong
                >
                <small
                  >{$t('frameleaf_clients_print_list_summary', {
                    values: {
                      markup: markupText(entry),
                      on: rowsOn(entry.rows),
                      total: entry.rows.length,
                      shoots: $t('frameleaf_clients_print_shoots_count', { values: { count: entry.shootIds.length } }),
                    },
                  })}</small
                >
              </div>
              {#if sample}
                <span class="pb-store-sample">
                  <small>{itemName(sample)}</small>
                  <b>{sample.on ? money(sample.price) : '–'}</b>
                </span>
              {/if}
              <Button
                label={$t('frameleaf_clients_print_edit_list', { values: { name: entry.name } })}
                onclick={() => {
                  listId = entry.id;
                  view = 'list';
                }}>{$t('edit')}</Button
              >
            </li>
          {/each}
        </ul>
      </section>
      <section class="pb-section" aria-labelledby="pb-shoots">
        <div class="pb-section-head">
          <h2 id="pb-shoots">
            {heading('frameleaf_clients_print_shoots_title')}
            <small
              >{store.enabled
                ? $t('frameleaf_clients_print_shoots_hint')
                : $t('frameleaf_clients_print_shoots_hint_off')}</small
            >
          </h2>
        </div>
        {#if store.shoots.length}
          <ul class="pb-store-lists">
            {#each store.shoots as shoot (shoot.shootId)}
              {@const chosen = store.priceLists.find((entry) => entry.id === shoot.priceListId)}
              <li>
                <div class="pb-store-list-name">
                  <strong>{shoot.name}</strong>
                  <small
                    >{chosen
                      ? $t('frameleaf_clients_print_shoot_pays', { values: { name: chosen.name } })
                      : $t('frameleaf_clients_print_shoot_none')}</small
                  >
                </div>
                <label class="pb-store-select">
                  <span class="pb-sr"
                    >{$t('frameleaf_clients_print_shoot_select', { values: { name: shoot.name } })}</span
                  >
                  <select
                    value={shoot.priceListId ?? ''}
                    disabled={busy}
                    onchange={(event) => void setShoot(shoot.shootId, event.currentTarget.value || null)}
                  >
                    <option value="">{$t('frameleaf_clients_print_dont_sell')}</option>
                    {#each store.priceLists as entry (entry.id)}<option value={entry.id}>{entry.name}</option>{/each}
                  </select>
                </label>
              </li>
            {/each}
          </ul>
        {:else}
          <p class="pb-muted">{$t('frameleaf_clients_print_no_shoots')}</p>
        {/if}
      </section>
    {/if}
  {/if}
</div>
