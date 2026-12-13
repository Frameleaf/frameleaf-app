<script lang="ts">
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import PrintClientBasket from '$lib/components/frameleaf/prints/PrintClientBasket.svelte';
  import PrintClientCheckout from '$lib/components/frameleaf/prints/PrintClientCheckout.svelte';
  import PrintsChoice from '$lib/components/frameleaf/prints/PrintsChoice.svelte';
  import PrintsCropFrame from '$lib/components/frameleaf/prints/PrintsCropFrame.svelte';
  import PrintsQty from '$lib/components/frameleaf/prints/PrintsQty.svelte';
  import {
    galleryPrintsApi,
    payErrorCode,
    type GalleryPrintOrder,
    type GalleryPrintProducts,
    type PrintCrop,
  } from '$lib/frameleaf/prints/api';
  import '$lib/frameleaf/prints/prints.css';
  import {
    addressComplete,
    blankAddress,
    blankCard,
    cardComplete,
    formatWindow,
    sandboxPaymentToken,
  } from '$lib/frameleaf/prints/prints';
  import { CheckoutAttempt, GALLERY_MAX_COPIES, GALLERY_MAX_LINES } from '$lib/frameleaf/prints/checkout';
  import {
    clientTotals,
    clientUnit,
    firstLine,
    sellable,
    type BuyPhoto,
    type BuyStart,
    type ClientLine,
  } from '$lib/frameleaf/prints/store';
  import { formatMoney } from '$lib/frameleaf/number-format';
  import { locale } from '$lib/stores/preferences.store';
  import { Icon } from '@frameleaf/ui';
  import { mdiCartOutline, mdiCheck } from '@mdi/js';
  import { untrack } from 'svelte';
  import { t } from 'svelte-i18n';

  /**
   * Buy prints, as a client of the studio (FL-1070, mock `ClientBuyPrints`): a product for one
   * photograph, the basket, a guest checkout with an email and no account, and the confirmation.
   * Only the client's prices are known here: the gallery's print products carry no lab cost, markup
   * or fee. The basket lives in this tab's session storage, so it survives a reload of the gallery.
   */
  type Step = 'product' | 'basket' | 'checkout' | 'confirmed';

  let {
    galleryId,
    session,
    store,
    photos,
    theme,
    studioName,
    preview = false,
    start,
    onClose,
    onPricesChanged,
  }: {
    galleryId: string;
    session: string;
    store: GalleryPrintProducts;
    /** The gallery's photographs that can be bought, with an image of each. */
    photos: BuyPhoto[];
    theme: 'light' | 'dark';
    studioName: string;
    /** The photographer's Client preview: everything shows, nothing is bought. */
    preview?: boolean;
    /** Opens the dialog at a step; null closes it. */
    start: BuyStart | null;
    onClose: () => void;
    /** The studio changed its prices since `store` was read: ask for them again. */
    onPricesChanged?: () => void;
  } = $props();

  const storageKey = untrack(() => `photography-prints:${galleryId}`);
  const restore = (): ClientLine[] => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(storageKey) ?? '[]');
      return Array.isArray(saved) ? saved : [];
    } catch {
      return [];
    }
  };

  let step = $state<Step>('product');
  let draft = $state<ClientLine | null>(null);
  let lines = $state<ClientLine[]>(restore());
  let speedId = $state('standard');
  let email = $state('');
  let address = $state(blankAddress(untrack(() => (store.countries.length === 1 ? store.countries[0] : ''))));
  let card = $state(blankCard());
  let paying = $state(false);
  let failure = $state('');
  let placed = $state<GalleryPrintOrder | null>(null);
  /** One key per checkout attempt, kept over a reload: a retry or a second click never places a second order. */
  const attempt = new CheckoutAttempt(
    sessionStorage,
    untrack(() => `photography-prints-attempt:${galleryId}`),
  );
  const full = $derived(lines.length >= GALLERY_MAX_LINES);
  /** Each photograph's shape, read from its image; 3:2 until it is known. */
  let shapes = $state<Record<string, { width: number; height: number }>>({});

  const money = (cents: number, currency = store.currency) => formatMoney(cents, currency, $locale);
  const photoOf = (id: string) => photos.find((photo) => photo.id === id);
  const photoName = (id: string) =>
    $t('frameleaf_photography_photo_number', { values: { number: photoOf(id)?.number ?? '' } });
  const shapeOf = (id: string) => shapes[id] ?? { width: 3, height: 2 };
  const totals = $derived(clientTotals(store, lines, speedId));
  const count = $derived(lines.reduce((sum, line) => sum + line.quantity, 0));
  const product = $derived(store.products.find((entry) => entry.id === draft?.productId));
  const size = $derived(product?.sizes.find((entry) => entry.id === draft?.sizeId));
  const draftUnit = $derived(draft ? clientUnit(store.products, draft) : null);
  const ready = $derived(
    lines.length > 0 &&
      /^\S+@\S+\.\S+$/.test(email.trim()) &&
      addressComplete(address) &&
      cardComplete(card) &&
      !paying &&
      !preview,
  );
  const title = $derived(
    {
      product: $t('frameleaf_clients_print_buy_a_print'),
      basket: $t('frameleaf_clients_print_basket_title'),
      checkout: $t('frameleaf_clients_print_checkout'),
      confirmed: $t('frameleaf_clients_print_thank_you'),
    }[step],
  );

  // Opening at a step: a product for one photograph, or the basket.
  $effect(() => {
    const wanted = start;
    untrack(() => {
      if (!wanted) {
        return;
      }
      failure = '';
      placed = null;
      if (wanted.step === 'product') {
        const photoId = wanted.photoId && photoOf(wanted.photoId) ? wanted.photoId : photos[0]?.id;
        draft = photoId ? firstLine(store.products, photoId) : null;
        step = draft ? 'product' : 'basket';
      } else {
        step = 'basket';
      }
    });
  });

  // A product, size or photograph the studio took away since leaves the basket.
  $effect(() => {
    const kept = sellable(
      store,
      untrack(() => lines),
    );
    if (kept.length !== untrack(() => lines.length)) {
      lines = kept;
    }
  });

  $effect(() => {
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(lines));
    } catch {
      // A full or blocked storage keeps the basket for this visit only.
    }
  });

  // Read the shape of the photographs on screen from their images.
  $effect(() => {
    for (const id of new Set([...(draft ? [draft.captureId] : []), ...lines.map((line) => line.captureId)])) {
      const src = photoOf(id)?.src;
      if (!src || untrack(() => shapes[id])) {
        continue;
      }
      const image = new Image();
      image.addEventListener('load', () => {
        if (image.naturalWidth && image.naturalHeight) {
          shapes = { ...shapes, [id]: { width: image.naturalWidth, height: image.naturalHeight } };
        }
      });
      image.src = src;
    }
  });

  function chooseProduct(productId: string) {
    if (!draft) {
      return;
    }
    const next = firstLine(store.products, draft.captureId, productId);
    if (next) {
      draft = { ...next, crop: { ...draft.crop }, quantity: draft.quantity };
    }
  }

  function chooseSize(sizeId: string) {
    const options = product?.sizes.find((entry) => entry.id === sizeId)?.options ?? [];
    if (draft && options.length > 0) {
      draft.sizeId = sizeId;
      if (options.every((option) => option.id !== draft?.optionId)) {
        draft.optionId = options[0].id;
      }
    }
  }

  /** "Lustre" or "Gloss (+$2.00)": the finish's own price over the size's first finish. */
  function optionText(option: { label: string; price: number }) {
    const base = size?.options[0]?.price ?? option.price;
    return option.price > base
      ? $t('frameleaf_clients_print_option_extra', {
          values: { option: option.label, amount: money(option.price - base) },
        })
      : option.label;
  }

  function addToBasket() {
    if (draft && !full) {
      lines = [...lines, $state.snapshot(draft)];
      draft = null;
      step = 'basket';
    }
  }

  async function pay() {
    if (!ready) {
      return;
    }
    paying = true;
    failure = '';
    try {
      const items = lines.map((line) => ({
        captureId: line.captureId,
        productId: line.productId,
        sizeId: line.sizeId,
        optionId: line.optionId,
        quantity: Math.min(line.quantity, GALLERY_MAX_COPIES),
        crop: line.crop,
      }));
      const to = $state.snapshot(address);
      const speed = speedId === 'express' ? 'express' : 'standard';
      placed = await galleryPrintsApi.createOrder(galleryId, session, {
        items,
        speedId: speed,
        address: to,
        email: email.trim(),
        paymentToken: sandboxPaymentToken(card.number),
        expectedTotal: totals.total,
        idempotencyKey: attempt.key([items, to, speed, email.trim()]),
      });
      attempt.renew();
      lines = [];
      card = blankCard();
      step = 'confirmed';
    } catch (error) {
      failure = payErrorCode(error);
      if (failure === 'idempotency') {
        // The key belongs to another order: the next Pay is a new attempt.
        attempt.renew();
      } else if (failure === 'price_changed') {
        // Nothing was charged: the next Pay is for the new total.
        attempt.renew();
        onPricesChanged?.();
      }
    } finally {
      paying = false;
    }
  }

  /** Card details are never kept once the dialog closes. */
  function close() {
    card = blankCard();
    onClose();
  }
</script>

<!-- Stays open while paying, so the outcome is always shown. -->
<Dialog open={!!start} {title} closeLabel={$t('close')} size="wide" {theme} stay={paying} onRequestClose={close}>
  <div class="pb-client">
    {#if step === 'product' && draft && product && size}
      <div class="pb-client-product">
        <PrintsCropFrame
          src={photoOf(draft.captureId)?.src ?? ''}
          alt={photoName(draft.captureId)}
          width={shapeOf(draft.captureId).width}
          height={shapeOf(draft.captureId).height}
          paper={size}
          crop={draft.crop}
          onChange={(change: Partial<PrintCrop>) => draft && (draft.crop = { ...draft.crop, ...change })}
        />
        <div class="pb-client-options">
          <p class="pb-muted">
            {$t('frameleaf_clients_print_printed_for', {
              values: {
                photo: photoName(draft.captureId),
                studio: studioName || $t('frameleaf_clients_print_your_photographer'),
              },
            })}
          </p>
          {#if store.sample}<p class="pb-muted">{$t('frameleaf_prints_sample_prices')}</p>{/if}
          <div class="pb-field">
            <span>{$t('frameleaf_clients_print_product')}</span>
            <PrintsChoice
              label={$t('frameleaf_clients_print_product')}
              wrap
              value={draft.productId}
              onChange={chooseProduct}
              options={store.products.map((entry) => ({ value: entry.id, label: entry.name }))}
            />
          </div>
          <div class="pb-field">
            <span>{$t('frameleaf_clients_print_size')}</span>
            <PrintsChoice
              label={$t('frameleaf_clients_print_size')}
              wrap
              value={draft.sizeId}
              onChange={chooseSize}
              options={product.sizes.map((entry) => ({
                value: entry.id,
                label: entry.label,
                detail: money(
                  (entry.options.find((option) => option.id === draft?.optionId) ?? entry.options[0])?.price ?? 0,
                ),
              }))}
            />
          </div>
          <label>
            {product.optionLabel}
            <select bind:value={draft.optionId}>
              {#each size.options as option (option.id)}<option value={option.id}>{optionText(option)}</option>{/each}
            </select>
          </label>
          <div class="pb-crop-tools">
            <PrintsChoice
              label={$t('frameleaf_clients_print_fit_label')}
              value={draft.crop.fit}
              onChange={(fit) => draft && (draft.crop = { ...draft.crop, fit })}
              options={[
                { value: 'fill', label: $t('frameleaf_clients_print_fill') },
                { value: 'fit', label: $t('frameleaf_clients_print_fit') },
              ]}
            />
          </div>
          <div class="pb-field is-row">
            <span>{$t('frameleaf_clients_print_copies')}</span>
            <PrintsQty
              max={GALLERY_MAX_COPIES}
              value={draft.quantity}
              onChange={(quantity) => draft && (draft.quantity = quantity)}
              label={$t('frameleaf_clients_print_copies')}
            />
          </div>
        </div>
      </div>
    {:else if step === 'basket' || step === 'product'}
      <PrintClientBasket
        {store}
        bind:lines
        photoName={(id) => photoName(id)}
        photoSrc={(id) => photoOf(id)?.src ?? ''}
        shapeOf={(id) => shapeOf(id)}
        {money}
      />
    {:else if step === 'checkout'}
      <PrintClientCheckout
        {store}
        {failure}
        {totals}
        {preview}
        bind:email
        bind:address
        bind:card
        bind:speedId
        {money}
      />
    {:else if step === 'confirmed' && placed}
      <div class="pb-client-done" role="status">
        <span class="pb-empty-icon is-success"><Icon icon={mdiCheck} size="28" aria-hidden={true} /></span>
        <h3>{$t('frameleaf_clients_print_placed')}</h3>
        <p>
          {$t('frameleaf_clients_print_placed_text', {
            values: { number: placed.number, amount: money(placed.totals.total, placed.currency), email: email.trim() },
          })}
        </p>
        <p class="pb-muted">
          {$t('frameleaf_clients_print_placed_arrives', {
            values: { window: formatWindow(placed.arrivesFrom, placed.arrivesTo, $locale) },
          })}
        </p>
      </div>
    {/if}
  </div>
  {#snippet actions()}
    {#if step === 'product' && draft}
      {#if count > 0}<Button onclick={() => (step = 'basket')}
          >{$t('frameleaf_clients_print_view_basket', { values: { count } })}</Button
        >{/if}
      {#if full}<p class="pb-muted" role="status">
          {$t('frameleaf_clients_print_line_limit', { values: { count: GALLERY_MAX_LINES } })}
        </p>{/if}
      <Button variant="primary" disabled={draftUnit === null || full} onclick={addToBasket}
        ><Icon icon={mdiCartOutline} size="18" aria-hidden={true} />{$t('frameleaf_clients_print_add_to_basket', {
          values: { amount: money((draftUnit ?? 0) * draft.quantity) },
        })}</Button
      >
    {:else if step === 'basket' || step === 'product'}
      <Button onclick={close}>{$t('frameleaf_clients_print_choose_more')}</Button>
      <Button variant="primary" disabled={lines.length === 0} onclick={() => (step = 'checkout')}
        >{$t('frameleaf_clients_print_check_out')}</Button
      >
    {:else if step === 'checkout'}
      <Button disabled={paying} onclick={() => (step = 'basket')}>{$t('back')}</Button>
      <Button variant="primary" disabled={!ready} onclick={() => void pay()}
        >{$t('frameleaf_clients_print_pay', { values: { amount: money(totals.total) } })}</Button
      >
    {:else}
      <Button variant="primary" onclick={close}>{$t('frameleaf_clients_print_back_to_gallery')}</Button>
    {/if}
  {/snippet}
</Dialog>
