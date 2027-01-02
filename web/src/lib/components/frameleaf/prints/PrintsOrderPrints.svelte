<script lang="ts">
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import GridSkeleton from '$lib/components/frameleaf/GridSkeleton.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import PrintsCropTools from '$lib/components/frameleaf/prints/PrintsCropTools.svelte';
  import PrintsEmpty from '$lib/components/frameleaf/prints/PrintsEmpty.svelte';
  import PrintsFlowHead from '$lib/components/frameleaf/prints/PrintsFlowHead.svelte';
  import PrintsNotice from '$lib/components/frameleaf/prints/PrintsNotice.svelte';
  import PrintThumb from '$lib/components/frameleaf/prints/PrintThumb.svelte';
  import PrintsChoice from '$lib/components/frameleaf/prints/PrintsChoice.svelte';
  import { type PrintCatalogue, type PrintCrop, type PrintQuote } from '$lib/frameleaf/prints/api';
  import { printBasket } from '$lib/frameleaf/prints/basket.svelte';
  import { formatSizeForRegion } from '$lib/frameleaf/prints/country';
  import { lowResolutionText, unprintableText } from '$lib/frameleaf/prints/order';
  import { loadPhotosById } from '$lib/frameleaf/prints/pool';
  import { type PrintPhoto } from '$lib/frameleaf/prints/photos';
  import { DEFAULT_CROP, tooSmallToPrint } from '$lib/frameleaf/prints/prints';
  import { QuoteRequest } from '$lib/frameleaf/prints/quote.svelte';
  import type { PrintsRoute } from '$lib/frameleaf/prints/route';
  import { formatMoney } from '$lib/frameleaf/number-format';
  import { locale } from '$lib/stores/preferences.store';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAlertCircleOutline,
    mdiAlertOutline,
    mdiCartOutline,
    mdiChevronLeft,
    mdiChevronRight,
    mdiClose,
    mdiImageOffOutline,
  } from '@mdi/js';
  import { untrack } from 'svelte';
  import { t } from '$lib/frameleaf/american';

  /**
   * Order prints (FL-1066, mock `OrderPrints`): product and size for the whole selection, then crop,
   * size, finish and copies one photo at a time, then the basket. Prices, quality and what can't be
   * printed all come from the server's quote.
   */
  let {
    catalogue,
    route,
    go,
    say,
  }: { catalogue: PrintCatalogue; route: PrintsRoute; go: (route: PrintsRoute) => void; say: (text: string) => void } =
    $props();

  type Line = {
    assetId: string;
    productId: string;
    sizeId: string;
    optionId: string;
    quantity: number;
    crop: PrintCrop;
  };

  const step = $derived(route.step === 'crop' ? 'crop' : 'product');
  const money = (cents: number) => formatMoney(cents, catalogue.currency, $locale);
  const firstAvailable =
    catalogue.products.find(({ id, available }) => available && id === route.product) ??
    catalogue.products.find((product) => product.available) ??
    catalogue.products[0];
  /** What was chosen in the store, as far as it is sold here. */
  const [chosenSize, chosenOption] = (route.variant ?? '').split(',', 2);
  const copies = Math.min(99, Math.max(1, Math.trunc(Number(route.copies)) || 1));

  let photos = $state<PrintPhoto[]>();
  let loadFailed = $state(false);
  let missing = $state(0);
  let productId = $state(firstAvailable?.id ?? '');
  let sizeId = $state(
    (firstAvailable?.sizes.find(({ id }) => id === chosenSize) ?? firstAvailable?.sizes[1] ?? firstAvailable?.sizes[0])
      ?.id ?? '',
  );
  let optionId = $state(
    (firstAvailable?.options.find(({ id }) => id === chosenOption) ?? firstAvailable?.options[0])?.id ?? '',
  );
  let lines = $state<Line[]>([]);
  let current = $state(0);

  const product = $derived(catalogue.products.find((entry) => entry.id === productId) ?? catalogue.products[0]);
  const size = $derived(product?.sizes.find((entry) => entry.id === sizeId) ?? product?.sizes[0]);
  // A string, so moving between steps does not fetch the photos again.
  const photoKey = $derived(route.photos ?? '');
  const ids = $derived(photoKey.split(',').filter(Boolean));
  const byId = $derived(new Map((photos ?? []).map((photo) => [photo.id, photo])));

  $effect(() => {
    const wanted = ids;
    // Leaving a photo out asks again: only the newest selection's answer counts, and photos already here are kept.
    let stale = false;
    const have = untrack(() => byId);
    loadFailed = false;
    void loadPhotosById(wanted, have)
      .then((found) => {
        if (stale) {
          return;
        }
        const order = new Map([...have, ...found.map((photo) => [photo.id, photo] as const)]);
        photos = wanted.flatMap((id) => order.get(id) ?? []);
        missing = wanted.length - photos.length;
      })
      .catch(() => {
        if (!stale) {
          loadFailed = true;
        }
      });
    return () => {
      stale = true;
    };
  });

  /** What the server prices: it refuses the whole order for a partner's Locked photo. */
  const priceable = $derived((photos ?? []).filter((photo) => !photo.partnerLocked));

  /** The selection at the chosen product, size and finish: which photos can't be printed, which look soft. */
  const selectionQuote = new QuoteRequest();
  $effect(() => {
    // asked with none left too, which clears the last prices
    if (!photos || !product || !size) {
      return;
    }
    selectionQuote.ask({
      country: catalogue.countryCode,
      items: priceable.map((photo) => ({
        assetId: photo.id,
        productId: product.id,
        sizeId: size.id,
        optionId,
        quantity: copies,
      })),
    });
  });
  const blocked = $derived(
    (photos ?? []).filter((photo) => {
      if (photo.partnerLocked) {
        return true;
      }
      const line = selectionQuote.value?.lines[priceable.indexOf(photo)];
      return line
        ? !!line.unprintableReason
        : photo.isVideo || tooSmallToPrint(photo, catalogue.products, catalogue.goodPpi);
    }),
  );
  const printable = $derived((photos ?? []).filter((photo) => !blocked.includes(photo)));
  const low = $derived(priceable.filter((_, index) => selectionQuote.value?.lines[index]?.quality === 'low'));
  const unavailable = $derived(catalogue.products.filter((entry) => !entry.available));
  /** This size or finish can be neither delivered nor picked up here. */
  const notSold = $derived((selectionQuote.value?.lines ?? []).some((line) => !line.available));
  const productSubtotal = $derived(
    (selectionQuote.value?.lines ?? [])
      .filter((line) => !line.unprintableReason && line.available)
      .reduce((sum, line) => sum + line.lineTotal, 0),
  );

  function pickProduct(id: string) {
    const next = catalogue.products.find((entry) => entry.id === id);
    if (!next) {
      return;
    }
    productId = next.id;
    sizeId = next.sizes[0]?.id ?? '';
    optionId = next.options[0]?.id ?? '';
  }

  function makeLines() {
    lines = printable.map((photo) => ({
      assetId: photo.id,
      productId,
      sizeId,
      optionId,
      quantity: copies,
      crop: { ...DEFAULT_CROP },
    }));
    current = 0;
  }
  function start() {
    makeLines();
    go({ ...route, view: 'order', step: 'crop' });
  }
  // Opened straight on the crop step (a reload): lay out the lines with the first product's defaults.
  $effect(() => {
    if (step === 'crop' && photos && lines.length === 0 && printable.length > 0) {
      makeLines();
    }
  });

  const patch = (index: number, change: Partial<Line>) =>
    (lines = lines.map((line, at) => (at === index ? { ...line, ...change } : line)));

  /** The lines as they are now: prices, soft photos and the largest good size, per line. */
  const linesQuote = new QuoteRequest();
  $effect(() => {
    if (step !== 'crop' || lines.length === 0) {
      return;
    }
    linesQuote.ask({ country: catalogue.countryCode, items: lines.map((line) => ({ ...line })) });
  });

  const at = $derived(Math.min(current, Math.max(0, lines.length - 1)));
  const line = $derived(lines[at]);
  const linePhoto = $derived(line ? byId.get(line.assetId) : undefined);
  const lineProduct = $derived(catalogue.products.find((entry) => entry.id === line?.productId));
  const lineSize = $derived(lineProduct?.sizes.find((entry) => entry.id === line?.sizeId) ?? lineProduct?.sizes[0]);
  const lineQuote = $derived(linesQuote.value?.lines[at]);
  const lineGood = $derived(lineProduct?.sizes.find((entry) => entry.id === lineQuote?.largestGoodSizeId));

  function addToBasket() {
    printBasket().add(
      lines.map((entry) => {
        const photo = byId.get(entry.assetId);
        return { ...entry, width: photo?.width, height: photo?.height, name: photo?.secret ? undefined : photo?.name };
      }),
    );
    say($t('frameleaf_prints_photos_added', { values: { count: lines.length } }));
    go({ view: 'basket' });
  }

  const quoteLine = (quote: PrintQuote | undefined, index: number) => quote?.lines[index];
</script>

<PrintsFlowHead
  back={() => go({ view: 'home' })}
  backLabel={$headingName($t('frameleaf_prints_title'))}
  title={$headingName($t('frameleaf_prints_order_prints'))}
  steps={[$t('frameleaf_prints_step_product'), $t('frameleaf_prints_step_crop')]}
  at={step === 'product' ? 0 : 1}
/>

{#if loadFailed}
  <PrintsNotice tone="danger" title={$t('frameleaf_prints_photos_failed')} />
{:else if !photos}
  <GridSkeleton tiles={6} columns={6} />
{:else if step === 'product'}
  <div class="pb-two">
    <div class="pb-main">
      <section class="pb-card" aria-labelledby="pb-photos">
        <div class="pb-section-head">
          <h2 id="pb-photos">{$t('frameleaf_prints_photos_selected', { values: { count: photos.length } })}</h2>
        </div>
        {#if missing > 0}
          <PrintsNotice tone="warning" title={$t('frameleaf_prints_photos_left_out', { values: { count: missing } })} />
        {/if}
        <ul class="pb-strip">
          {#each photos as photo (photo.id)}
            <li class:is-blocked={blocked.includes(photo)}>
              <img src={photo.thumb} alt={photo.name} />
              {#if blocked.includes(photo)}<Icon icon={mdiAlertCircleOutline} size="18" aria-hidden={true} />{/if}
              <button
                type="button"
                aria-label={$t('frameleaf_prints_leave_out', { values: { name: photo.name } })}
                onclick={() => go({ ...route, photos: ids.filter((id) => id !== photo.id).join(',') || undefined })}
                ><Icon icon={mdiClose} size="14" aria-hidden={true} /></button
              >
            </li>
          {/each}
        </ul>
        {#if blocked.length > 0}
          <PrintsNotice
            tone="warning"
            title={blocked.length === 1
              ? $t('frameleaf_prints_cant_print_one', { values: { name: blocked[0].name } })
              : $t('frameleaf_prints_cant_print_many', { values: { count: blocked.length } })}
          >
            {blocked.map((photo) => `${photo.name}: ${unprintableText(photo, $t)}`).join(' ')}
            {$t('frameleaf_prints_left_out', { values: { count: blocked.length } })}
          </PrintsNotice>
        {/if}
      </section>
      <section class="pb-card" aria-labelledby="pb-product">
        <h2 id="pb-product">{$t('frameleaf_prints_what_would_you_like')}</h2>
        <div class="pb-products" role="radiogroup" aria-label={$t('frameleaf_prints_product')}>
          {#each catalogue.products as entry (entry.id)}
            <button
              type="button"
              role="radio"
              aria-checked={productId === entry.id}
              disabled={!entry.available}
              class="pb-product"
              onclick={() => pickProduct(entry.id)}
            >
              <span
                class="pb-product-art"
                class:is-prints={entry.id === 'prints'}
                class:is-canvas={entry.id === 'canvas'}
                class:is-metal={entry.id === 'metal'}
                class:is-framed={entry.id === 'framed'}
                aria-hidden="true"
                >{#if photos[0]}<img src={photos[0].thumb} alt="" />{/if}</span
              >
              <strong>{entry.name}</strong>
              <small>{entry.available ? entry.blurb : $t('frameleaf_prints_product_unavailable_short')}</small>
              {#if entry.available && entry.sizes.length > 0}<span class="pb-from"
                  >{$t('frameleaf_prints_from', {
                    values: { price: money(Math.min(...entry.sizes.map((item) => item.price))) },
                  })}</span
                >{/if}
            </button>
          {/each}
        </div>
        {#each unavailable as entry (entry.id)}
          <PrintsNotice
            tone="info"
            title={$t('frameleaf_prints_product_unavailable_title', { values: { name: entry.name } })}
          >
            {$t('frameleaf_prints_product_unavailable_text', {
              values: {
                others: new Intl.ListFormat($locale ?? undefined, { type: 'conjunction' }).format(
                  catalogue.products.filter((other) => other.available).map((other) => other.name),
                ),
              },
            })}
          </PrintsNotice>
        {/each}
        {#if product}
          <h3>{$headingName($t('frameleaf_prints_size'))}</h3>
          <PrintsChoice
            label={$t('frameleaf_prints_size')}
            wrap
            value={sizeId}
            onChange={(value) => (sizeId = value)}
            options={product.sizes.map((entry) => {
              const formatted = formatSizeForRegion(entry, catalogue.unitSystem, $t);
              return {
                value: entry.id,
                label: formatted.primary,
                detail: `${formatted.secondary} · ${money(entry.price)}`,
              };
            })}
          />
          <h3>{product.optionLabel}</h3>
          <PrintsChoice
            label={product.optionLabel}
            wrap
            value={optionId}
            onChange={(value) => (optionId = value)}
            options={product.options.map((entry) => ({
              value: entry.id,
              label: entry.label,
              detail: entry.add ? `+${money(entry.add)}` : $t('frameleaf_prints_included'),
            }))}
          />
          {#if notSold}
            <PrintsNotice tone="warning" title={$t('frameleaf_prints_not_delivered')} />
          {/if}
          {#if low.length > 0 && size}
            {@const good = product.sizes.find(
              (entry) => entry.id === quoteLine(selectionQuote.value, priceable.indexOf(low[0]))?.largestGoodSizeId,
            )}
            <PrintsNotice
              tone="warning"
              title={low.length === 1
                ? $t('frameleaf_prints_too_small_for_one', { values: { name: low[0].name, size: size.label } })
                : $t('frameleaf_prints_too_small_for_many', { values: { count: low.length, size: size.label } })}
            >
              {low.length === 1 && good
                ? $t('frameleaf_prints_too_small_next_step', { values: { size: good.label } })
                : $t('frameleaf_prints_too_small_next_step_many')}
            </PrintsNotice>
          {/if}
        {/if}
      </section>
    </div>
    <aside class="pb-side" aria-label={$t('frameleaf_prints_summary')}>
      <div class="pb-card">
        <h2>{$headingName($t('frameleaf_prints_summary'))}</h2>
        {#if selectionQuote.failed}
          <InlineError compact message={$t('frameleaf_prints_quote_failed')} onRetry={() => selectionQuote.retry()} />
        {/if}
        <dl class="pb-sums">
          <div>
            <dt>
              {printable.length} × {selectionQuote.value?.lines.find((entry) => !entry.unprintableReason)?.title ??
                product?.name}
            </dt>
            <dd aria-live="polite">{selectionQuote.value ? money(productSubtotal) : '…'}</dd>
          </div>
        </dl>
        <p class="pb-muted">{$t('frameleaf_prints_change_each_next')}</p>
        <Button
          variant="primary"
          disabled={printable.length === 0 || !product?.available || notSold || !selectionQuote.current}
          onclick={start}>{$t('frameleaf_prints_next_crop')}</Button
        >
      </div>
    </aside>
  </div>
{:else if lines.length === 0}
  <PrintsEmpty
    icon={mdiImageOffOutline}
    title={$t('frameleaf_prints_none_printable_title')}
    text={$t('frameleaf_prints_none_printable_text')}
  >
    {#snippet action()}
      <Button onclick={() => go({ ...route, step: 'product' })}>{$t('back')}</Button>
    {/snippet}
  </PrintsEmpty>
{:else if line && linePhoto && lineProduct && lineSize}
  <div class="pb-two">
    <div class="pb-main">
      <section
        class="pb-card pb-cropper"
        aria-label={$t('frameleaf_prints_crop_named', { values: { name: linePhoto.name } })}
      >
        <div class="pb-section-head">
          <h2>
            {linePhoto.name}
            <small>{$t('frameleaf_prints_photo_of', { values: { index: at + 1, count: lines.length } })}</small>
          </h2>
          <div class="pb-row">
            <Button label={$t('frameleaf_prints_previous_photo')} disabled={at <= 0} onclick={() => (current = at - 1)}
              ><Icon icon={mdiChevronLeft} size="18" aria-hidden={true} /></Button
            >
            <Button
              label={$t('frameleaf_prints_next_photo')}
              disabled={at >= lines.length - 1}
              onclick={() => (current = at + 1)}><Icon icon={mdiChevronRight} size="18" aria-hidden={true} /></Button
            >
          </div>
        </div>
        <PrintsCropTools
          photo={linePhoto}
          product={lineProduct}
          line={{ ...line }}
          {money}
          centre
          onChange={(change) => patch(at, change)}
        />
        {#if lineQuote?.quality === 'low'}
          <PrintsNotice
            tone="warning"
            title={$t('frameleaf_prints_too_small_for', { values: { size: lineSize.label } })}
          >
            {lowResolutionText(linePhoto, lineProduct, lineGood, $t)}
            {#snippet action()}
              {#if lineGood}
                <Button onclick={() => patch(at, { sizeId: lineGood.id })}
                  >{$t('frameleaf_prints_use_size', { values: { size: lineGood.label } })}</Button
                >
              {/if}
            {/snippet}
          </PrintsNotice>
        {/if}
      </section>
    </div>
    <aside class="pb-side" aria-label={$t('frameleaf_prints_in_this_order')}>
      <div class="pb-card">
        <h2>{$headingName($t('frameleaf_prints_in_this_order'))}</h2>
        {#if linesQuote.failed}
          <InlineError compact message={$t('frameleaf_prints_quote_failed')} onRetry={() => linesQuote.retry()} />
        {/if}
        <ul class="pb-mini-lines">
          {#each lines as entry, index (entry.assetId)}
            {@const photo = byId.get(entry.assetId)}
            {@const entryProduct = catalogue.products.find((item) => item.id === entry.productId)}
            {@const entrySize = entryProduct?.sizes.find((item) => item.id === entry.sizeId)}
            {@const entryQuote = quoteLine(linesQuote.value, index)}
            <li>
              <button type="button" aria-current={index === at ? 'true' : undefined} onclick={() => (current = index)}>
                {#if photo}
                  <PrintThumb
                    src={photo.thumb}
                    width={photo.width}
                    height={photo.height}
                    paper={entrySize}
                    crop={entry.crop}
                    productId={entry.productId}
                    size={48}
                  />
                {/if}
                <span>
                  <strong>{photo?.name}</strong>
                  <small>{entry.quantity} × {entrySize?.label}</small>
                  {#if entryQuote && !entryQuote.available}
                    <small class="pb-warn"
                      ><Icon icon={mdiAlertOutline} size="14" aria-hidden={true} />
                      {$t('frameleaf_prints_not_delivered')}</small
                    >
                  {/if}
                  {#if entryQuote?.quality === 'low'}
                    <small class="pb-warn"
                      ><Icon icon={mdiAlertOutline} size="14" aria-hidden={true} />
                      {$t('frameleaf_prints_too_small_for_this_size')}</small
                    >
                  {/if}
                </span>
                <b>{entryQuote ? money(entryQuote.lineTotal) : '…'}</b>
              </button>
            </li>
          {/each}
        </ul>
        <dl class="pb-sums">
          <div class="is-total">
            <dt>{$t('frameleaf_prints_prints')}</dt>
            <dd aria-live="polite">{linesQuote.value ? money(linesQuote.value.totals.subtotal) : '…'}</dd>
          </div>
        </dl>
        <Button
          variant="primary"
          disabled={(linesQuote.value?.lines ?? []).some((entry) => !entry.available)}
          onclick={addToBasket}
          ><Icon icon={mdiCartOutline} size="18" aria-hidden={true} />{$t('frameleaf_prints_add_to_basket')}</Button
        >
        <Button onclick={() => go({ ...route, step: 'product' })}>{$t('frameleaf_prints_back_to_product')}</Button>
      </div>
    </aside>
  </div>
{/if}
