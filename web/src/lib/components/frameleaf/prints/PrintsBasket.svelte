<script lang="ts">
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import DesignThumb from '$lib/components/frameleaf/prints/DesignThumb.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import PrintsCropTools from '$lib/components/frameleaf/prints/PrintsCropTools.svelte';
  import PrintsEmpty from '$lib/components/frameleaf/prints/PrintsEmpty.svelte';
  import PrintsQty from '$lib/components/frameleaf/prints/PrintsQty.svelte';
  import PrintThumb from '$lib/components/frameleaf/prints/PrintThumb.svelte';
  import { printsApi, type PrintCatalogue, type PrintProject } from '$lib/frameleaf/prints/api';
  import { printBasket, toPrintLine, type BasketLine } from '$lib/frameleaf/prints/basket.svelte';
  import type { DesignStore } from '$lib/frameleaf/prints/design-store';
  import { DEFAULT_CROP } from '$lib/frameleaf/prints/prints';
  import { QuoteRequest } from '$lib/frameleaf/prints/quote.svelte';
  import { projectRoute, type PrintsRoute } from '$lib/frameleaf/prints/route';
  import { formatMoney } from '$lib/frameleaf/number-format';
  import { locale } from '$lib/stores/preferences.store';
  import { getAssetMediaUrl } from '$lib/utils';
  import { AssetMediaSize } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiAlertOutline, mdiCartOutline } from '@mdi/js';
  import { untrack } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import { t } from '$lib/frameleaf/american';

  /** The basket (mock `Basket`): kept in this browser until checkout; prices are the server's quote. */
  let {
    catalogue,
    go,
    say,
    unlinked,
    store,
    onPickCountry,
    onCountry,
  }: {
    catalogue: PrintCatalogue;
    go: (route: PrintsRoute) => void;
    say: (text: string) => void;
    unlinked: boolean;
    /** The print store of this country, when there is one. */
    store?: DesignStore;
    onPickCountry?: () => void;
    onCountry?: (code: string) => void;
  } = $props();

  const basket = printBasket();
  const quote = new QuoteRequest();
  const money = (cents: number, currency = quote.value?.currency ?? catalogue.currency) =>
    formatMoney(cents, currency, $locale);
  let projects = $state<Record<string, PrintProject>>({});
  let editing = $state<string | null>(null);

  $effect(() => {
    quote.ask({ country: catalogue.countryCode, items: basket.lines.map((line) => toPrintLine(line)) });
  });
  $effect(() => {
    for (const line of basket.lines) {
      if (line.projectId && !Object.hasOwn(projects, line.projectId)) {
        const id = line.projectId;
        void printsApi
          .project(id)
          .then((project) => (projects = { ...projects, [id]: project }))
          .catch(() => {});
      }
    }
  });

  const countryName = (code: string | undefined) =>
    catalogue.countryList?.find((entry) => entry.code === code)?.name ?? code ?? '';
  const country = $derived(countryName(catalogue.countryCode));
  const currencyName = $derived(
    new Intl.DisplayNames($locale ?? undefined, { type: 'currency' }).of(catalogue.currency) ?? catalogue.currency,
  );
  /** What the basket came to in the country before this one, until something else changes. */
  let moved = $state<{ code: string; before: string; after: string; left: number }>();
  let last: { code: string; total: string } | undefined;
  const changed = new SvelteMap<string, { before: number; after: number }>();
  $effect(() => {
    const { current, value } = quote;
    if (!current || !value) {
      return;
    }
    untrack(() => {
      const code = catalogue.countryCode ?? '';
      const total = money(value.totals.subtotal, value.currency);
      const left = value.lines.filter(({ available }) => !available).length;
      moved = last && last.code !== code ? { code: last.code, before: last.total, after: total, left } : undefined;
      last = { code, total };
      for (const [index, line] of basket.lines.entries()) {
        if (line.seen?.currency !== value.currency) {
          changed.delete(line.id);
        }
        const { available, unitPrice, unprintableReason } = value.lines[index] ?? { available: false, unitPrice: 0 };
        if (!available || unprintableReason) {
          continue;
        }
        if (line.seen?.currency === value.currency && line.seen.price !== unitPrice) {
          changed.set(line.id, { before: line.seen.price, after: unitPrice });
        }
        if (line.seen?.currency !== value.currency || line.seen.price !== unitPrice) {
          basket.update(line.id, { seen: { price: unitPrice, currency: value.currency } });
        }
      }
    });
  });

  const quoteFor = (index: number) => quote.value?.lines[index];
  const photoLines = $derived(basket.lines.filter((line) => !line.projectId));
  const projectLines = $derived(basket.lines.filter((line) => line.projectId));
  const indexOf = (line: BasketLine) => basket.lines.indexOf(line);
  const blocked = $derived(basket.lines.filter((_, index) => quoteFor(index)?.available === false));
  const unchecked = $derived(basket.lines.filter((_, index) => quoteFor(index)?.needsApproval));
  const notReady = $derived(
    basket.lines.some((line, index) => {
      const made = line.projectId ? quoteFor(index) : undefined;
      return !!made?.available && !!made.unprintableReason;
    }),
  );
  /** The smallest number a design is sold in. */
  const leastOf = (project: PrintProject | undefined) =>
    store?.products.flatMap(({ variants }) => variants).find(({ id }) => id === project?.design?.document.variantId)
      ?.minQuantity;
  const edited = $derived(basket.lines.find((line) => line.id === editing));
  const editedProduct = $derived(catalogue.products.find((product) => product.id === edited?.productId));
  const paperFor = (line: BasketLine) =>
    catalogue.products.find((product) => product.id === line.productId)?.sizes.find((size) => size.id === line.sizeId);
  const coverOf = (project: PrintProject | undefined) =>
    project?.book?.coverId ?? project?.calendar?.months.find((month) => month.photoId)?.photoId ?? null;
  const thumb = (id: string) => getAssetMediaUrl({ id, size: AssetMediaSize.Thumbnail });

  function removeBlocked() {
    if (!quote.current) {
      return;
    }
    for (const { id } of blocked) {
      basket.remove(id);
    }
    moved = undefined;
  }

  function remove(line: BasketLine) {
    moved = undefined;
    const title = quoteFor(indexOf(line))?.title ?? line.name ?? '';
    basket.remove(line.id);
    say(
      line.projectId
        ? $t('frameleaf_prints_project_removed', { values: { title } })
        : $t('frameleaf_prints_line_removed', { values: { title } }),
    );
  }
</script>

{#snippet notes(line: BasketLine)}
  {@const lineQuote = quoteFor(indexOf(line))}
  {@const price = changed.get(line.id)}
  {#if lineQuote && !lineQuote.available}
    <small class="pb-warn"
      ><Icon icon={mdiAlertOutline} size="14" aria-hidden={true} />
      {$t('frameleaf_prints_store_not_shipped', { values: { country } })}</small
    >
  {:else if price}
    <small class="pb-warn"
      ><Icon icon={mdiAlertOutline} size="14" aria-hidden={true} />
      {$t('frameleaf_prints_store_price_changed', {
        values: { before: money(price.before), after: money(price.after) },
      })}</small
    >
  {/if}
{/snippet}
{#snippet amount(line: BasketLine)}
  {@const lineQuote = quoteFor(indexOf(line))}
  <b class="pb-line-price"
    >{#if !lineQuote}…{:else if lineQuote.available}{money(lineQuote.lineTotal)}{:else}{$t(
        'frameleaf_prints_store_not_included',
      )}{/if}</b
  >
{/snippet}

{#if onPickCountry && catalogue.countryList?.length}
  <div class="pb-ship">
    <span class="pb-code" aria-hidden="true">{catalogue.countryCode}</span>
    <div>
      <small>{$t('frameleaf_prints_store_delivering_to')}</small>
      <strong>{country}</strong>
      <small
        >{$t('frameleaf_prints_store_prices_in', {
          values: { currency: currencyName, code: catalogue.currency },
        })}</small
      >
    </div>
    <Button onclick={() => onPickCountry()}>{$t('frameleaf_prints_store_change_country')}</Button>
  </div>
{/if}
{#if moved}
  {@const from = moved.code}
  {@const values = { country, before: moved.before, after: moved.after, count: moved.left }}
  <div class="pb-moved">
    <span role="status"
      >{moved.left > 0
        ? $t('frameleaf_prints_store_moved_without', { values })
        : $t('frameleaf_prints_store_moved', { values })}</span
    >
    <button type="button" class="pb-link" onclick={() => onCountry?.(from)}
      >{$t('frameleaf_prints_store_go_back', { values: { country: countryName(from) } })}</button
    >
  </div>
{/if}
{#if basket.lines.length === 0}
  <PrintsEmpty
    icon={mdiCartOutline}
    title={$t('frameleaf_prints_basket_empty_title')}
    text={$t('frameleaf_prints_basket_empty_text')}
  >
    {#snippet action()}
      <Button variant="primary" onclick={() => go({ view: 'home' })}>{$t('frameleaf_prints_make_something')}</Button>
    {/snippet}
  </PrintsEmpty>
{:else}
  <div class="pb-two">
    <div class="pb-main">
      {#if quote.failed}
        <InlineError compact message={$t('frameleaf_prints_quote_failed')} onRetry={() => quote.retry()} />
      {/if}
      <ul class="pb-lines" aria-label={$t('frameleaf_prints_in_your_basket')}>
        {#each projectLines as line (line.id)}
          {@const project = projects[line.projectId!]}
          {@const lineQuote = quoteFor(indexOf(line))}
          {@const cover = coverOf(project)}
          {@const category = store?.products.find((product) => product.id === line.productId)?.category}
          <li class="pb-line" class:is-off={lineQuote?.available === false}>
            {#if project?.kind === 'design'}
              <span class="pb-wall is-small"><DesignThumb {project} {store} /></span>
            {:else}
              <span
                class="pb-project-cover is-small"
                class:is-calendar={project?.kind === 'calendar'}
                aria-hidden="true"
              >
                {#if cover}<img src={thumb(cover)} alt="" />{/if}
                {#if project?.kind === 'calendar'}<i></i>{:else}<b>{project?.title ?? ''}</b>{/if}
              </span>
            {/if}
            <div class="pb-line-text">
              <strong>{lineQuote?.title ?? project?.title ?? ''}</strong>
              <small>{lineQuote?.detail ?? ''}</small>
              {@render notes(line)}
              {#if lineQuote?.available && lineQuote.unprintableReason}
                <small class="pb-warn"
                  ><Icon icon={mdiAlertOutline} size="14" aria-hidden={true} />
                  {$t('frameleaf_prints_store_not_ready')}</small
                >
              {/if}
              {#if lineQuote?.available && lineQuote.needsApproval}
                <small class="pb-warn"
                  ><Icon icon={mdiAlertOutline} size="14" aria-hidden={true} />
                  {$t('frameleaf_prints_store_needs_approval')}</small
                >
              {/if}
              <div class="pb-row">
                {#if lineQuote?.available === false && store}
                  <button
                    type="button"
                    class="pb-link"
                    onclick={() => go({ view: 'home', ...(category && { category }) })}
                    >{$t('frameleaf_prints_store_see_similar')}</button
                  >
                {:else if lineQuote?.needsApproval}
                  <button
                    type="button"
                    class="pb-link"
                    onclick={() => go({ view: 'design', project: line.projectId, step: 'check' })}
                    >{$t('frameleaf_prints_store_check_design')}</button
                  >
                {:else}
                  <button
                    type="button"
                    class="pb-link"
                    onclick={() => go(projectRoute({ id: line.projectId!, kind: project?.kind }, !!store))}
                    >{project?.kind === 'design'
                      ? $t('frameleaf_prints_store_edit_design')
                      : $t('frameleaf_prints_edit')}</button
                  >
                {/if}
                <button type="button" class="pb-link" onclick={() => remove(line)}
                  >{$t('frameleaf_prints_remove')}</button
                >
              </div>
            </div>
            <PrintsQty
              value={line.quantity}
              min={leastOf(project)}
              onChange={(quantity) => basket.update(line.id, { quantity })}
              label={$t('frameleaf_prints_copies_of', { values: { name: project?.title ?? lineQuote?.title ?? '' } })}
            />
            {@render amount(line)}
          </li>
        {/each}
        {#each photoLines as line (line.id)}
          {@const lineQuote = quoteFor(indexOf(line))}
          <li class="pb-line" class:is-off={lineQuote?.available === false}>
            <span class="pb-line-thumb">
              <PrintThumb
                src={thumb(line.assetId!)}
                width={line.width ?? 0}
                height={line.height ?? 0}
                paper={paperFor(line)}
                crop={line.crop ?? DEFAULT_CROP}
                productId={line.productId}
                size={88}
              />
            </span>
            <div class="pb-line-text">
              <strong>{lineQuote?.title ?? ''}</strong>
              <small>{[line.name, lineQuote?.detail].filter(Boolean).join(' · ')}</small>
              {#if lineQuote?.quality === 'low'}
                <small class="pb-warn"
                  ><Icon icon={mdiAlertOutline} size="14" aria-hidden={true} />
                  {$t('frameleaf_prints_may_look_soft')}</small
                >
              {/if}
              {@render notes(line)}
              {#if lineQuote?.available && lineQuote.unprintableReason}
                <small class="pb-warn"
                  ><Icon icon={mdiAlertOutline} size="14" aria-hidden={true} />
                  {$t('frameleaf_prints_unprintable_small')}</small
                >
              {/if}
              <div class="pb-row">
                <button type="button" class="pb-link" onclick={() => (editing = line.id)}
                  >{$t('frameleaf_prints_edit')}</button
                >
                <button type="button" class="pb-link" onclick={() => remove(line)}
                  >{$t('frameleaf_prints_remove')}</button
                >
              </div>
            </div>
            <PrintsQty
              value={line.quantity}
              onChange={(quantity) => basket.update(line.id, { quantity })}
              label={$t('frameleaf_prints_copies_of', { values: { name: line.name ?? lineQuote?.title ?? '' } })}
            />
            {@render amount(line)}
          </li>
        {/each}
      </ul>
      <button type="button" class="pb-link" onclick={() => go({ view: 'home' })}
        >{$t('frameleaf_prints_add_something_else')}</button
      >
    </div>
    <aside class="pb-side" aria-label={$t('frameleaf_prints_basket_total')}>
      <div class="pb-card">
        <h2>{$headingName($t('frameleaf_prints_summary'))}</h2>
        <dl class="pb-sums">
          <div>
            <dt>{$t('frameleaf_prints_subtotal')}</dt>
            <dd aria-live="polite">{quote.value ? money(quote.value.totals.subtotal) : '…'}</dd>
          </div>
          <div>
            <dt>
              {quote.value?.fulfillmentMode === 'pickup'
                ? $t('frameleaf_prints_provider_walgreens_badge')
                : $t('frameleaf_prints_delivery')}
            </dt>
            <dd>
              {#if !quote.value}
                …
              {:else if quote.value.fulfillmentMode === 'pickup'}
                {$t('frameleaf_prints_free_pickup')}
              {:else}
                {$t('frameleaf_prints_from', { values: { price: money(quote.value.totals.shipping) } })}
              {/if}
            </dd>
          </div>
          <div>
            <dt>{$t('frameleaf_prints_tax')}</dt>
            <dd>{$t('frameleaf_prints_tax_at_checkout')}</dd>
          </div>
        </dl>
        {#if blocked.length > 0}
          <p class="pb-warn">
            {$t('frameleaf_prints_store_blocked', { values: { count: blocked.length, country } })}
          </p>
          <Button disabled={!quote.current} onclick={removeBlocked}
            >{$t('frameleaf_prints_store_remove_blocked', { values: { count: blocked.length } })}</Button
          >
        {/if}
        {#if unchecked.length > 0}
          <p class="pb-warn">
            {$t('frameleaf_prints_store_needs_approval_side', { values: { count: unchecked.length } })}
          </p>
        {/if}
        <Button
          variant="primary"
          disabled={unlinked || notReady || blocked.length > 0 || unchecked.length > 0}
          onclick={() => go({ view: 'checkout', step: 'address' })}>{$t('frameleaf_prints_check_out')}</Button
        >
        <p class="pb-muted">
          {unlinked ? $t('frameleaf_prints_basket_unlinked') : $t('frameleaf_prints_reprint_promise')}
        </p>
      </div>
    </aside>
  </div>
{/if}

{#if edited && editedProduct}
  <Dialog
    open={true}
    size="wide"
    title={$t('frameleaf_prints_edit_line', { values: { title: quoteFor(indexOf(edited))?.title ?? '' } })}
    closeLabel={$t('close')}
    onClosed={() => (editing = null)}
  >
    <div class="pb-edit-line">
      <PrintsCropTools
        photo={{
          image: getAssetMediaUrl({ id: edited.assetId!, size: AssetMediaSize.Preview }),
          name: edited.name ?? '',
          width: edited.width ?? 0,
          height: edited.height ?? 0,
        }}
        product={editedProduct}
        line={edited}
        {money}
        copies={false}
        onChange={(change) => editing && basket.update(editing, change)}
      />
    </div>
    {#snippet actions()}
      <Button variant="primary" onclick={() => (editing = null)}>{$t('done')}</Button>
    {/snippet}
  </Dialog>
{/if}
