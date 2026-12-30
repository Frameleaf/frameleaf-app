<script lang="ts">
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import PrintsCropTools from '$lib/components/frameleaf/prints/PrintsCropTools.svelte';
  import PrintsEmpty from '$lib/components/frameleaf/prints/PrintsEmpty.svelte';
  import PrintsQty from '$lib/components/frameleaf/prints/PrintsQty.svelte';
  import PrintThumb from '$lib/components/frameleaf/prints/PrintThumb.svelte';
  import { printsApi, type PrintCatalogue, type PrintProject } from '$lib/frameleaf/prints/api';
  import { printBasket, toPrintLine, type BasketLine } from '$lib/frameleaf/prints/basket.svelte';
  import { DEFAULT_CROP } from '$lib/frameleaf/prints/prints';
  import { QuoteRequest } from '$lib/frameleaf/prints/quote.svelte';
  import type { PrintsRoute } from '$lib/frameleaf/prints/route';
  import { formatMoney } from '$lib/frameleaf/number-format';
  import { locale } from '$lib/stores/preferences.store';
  import { getAssetMediaUrl } from '$lib/utils';
  import { AssetMediaSize } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiAlertOutline, mdiCartOutline } from '@mdi/js';
  import { t } from '$lib/frameleaf/american';

  /** The basket (mock `Basket`): kept in this browser until checkout; prices are the server's quote. */
  let {
    catalogue,
    go,
    say,
    unlinked,
  }: { catalogue: PrintCatalogue; go: (route: PrintsRoute) => void; say: (text: string) => void; unlinked: boolean } =
    $props();

  const basket = printBasket();
  const quote = new QuoteRequest();
  const money = (cents: number) => formatMoney(cents, catalogue.currency, $locale);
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

  const quoteFor = (index: number) => quote.value?.lines[index];
  const photoLines = $derived(basket.lines.filter((line) => !line.projectId));
  const projectLines = $derived(basket.lines.filter((line) => line.projectId));
  const indexOf = (line: BasketLine) => basket.lines.indexOf(line);
  const edited = $derived(basket.lines.find((line) => line.id === editing));
  const editedProduct = $derived(catalogue.products.find((product) => product.id === edited?.productId));
  const paperFor = (line: BasketLine) =>
    catalogue.products.find((product) => product.id === line.productId)?.sizes.find((size) => size.id === line.sizeId);
  const coverOf = (project: PrintProject | undefined) =>
    project?.book?.coverId ?? project?.calendar?.months.find((month) => month.photoId)?.photoId ?? null;
  const thumb = (id: string) => getAssetMediaUrl({ id, size: AssetMediaSize.Thumbnail });

  function remove(line: BasketLine) {
    const title = quoteFor(indexOf(line))?.title ?? line.name ?? '';
    basket.remove(line.id);
    say(
      line.projectId
        ? $t('frameleaf_prints_project_removed', { values: { title } })
        : $t('frameleaf_prints_line_removed', { values: { title } }),
    );
  }
</script>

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
          <li class="pb-line">
            <span class="pb-project-cover is-small" class:is-calendar={project?.kind === 'calendar'} aria-hidden="true">
              {#if cover}<img src={thumb(cover)} alt="" />{/if}
              {#if project?.kind === 'calendar'}<i></i>{:else}<b>{project?.title ?? ''}</b>{/if}
            </span>
            <div class="pb-line-text">
              <strong>{lineQuote?.title ?? project?.title ?? ''}</strong>
              <small>{lineQuote?.detail ?? ''}</small>
              {#if lineQuote && !lineQuote.available}
                <small class="pb-warn"
                  ><Icon icon={mdiAlertOutline} size="14" aria-hidden={true} />
                  {$t('frameleaf_prints_not_delivered')}</small
                >
              {/if}
              <div class="pb-row">
                <button
                  type="button"
                  class="pb-link"
                  onclick={() =>
                    go(
                      project?.kind === 'calendar'
                        ? { view: 'calendar', project: line.projectId, month: '1' }
                        : { view: 'book', project: line.projectId, step: 'edit', spread: 'cover' },
                    )}>{$t('frameleaf_prints_edit')}</button
                >
                <button type="button" class="pb-link" onclick={() => remove(line)}
                  >{$t('frameleaf_prints_remove')}</button
                >
              </div>
            </div>
            <PrintsQty
              value={line.quantity}
              onChange={(quantity) => basket.update(line.id, { quantity })}
              label={$t('frameleaf_prints_copies_of', { values: { name: project?.title ?? lineQuote?.title ?? '' } })}
            />
            <b class="pb-line-price">{lineQuote ? money(lineQuote.lineTotal) : '…'}</b>
          </li>
        {/each}
        {#each photoLines as line (line.id)}
          {@const lineQuote = quoteFor(indexOf(line))}
          <li class="pb-line">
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
              {#if lineQuote && (lineQuote.unprintableReason || !lineQuote.available)}
                <small class="pb-warn"
                  ><Icon icon={mdiAlertOutline} size="14" aria-hidden={true} />
                  {lineQuote.available
                    ? $t('frameleaf_prints_unprintable_small')
                    : $t('frameleaf_prints_not_delivered')}</small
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
            <b class="pb-line-price">{lineQuote ? money(lineQuote.lineTotal) : '…'}</b>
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
        <Button variant="primary" disabled={unlinked} onclick={() => go({ view: 'checkout', step: 'address' })}
          >{$t('frameleaf_prints_check_out')}</Button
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
