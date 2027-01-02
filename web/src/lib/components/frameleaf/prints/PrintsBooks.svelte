<script lang="ts">
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import GridSkeleton from '$lib/components/frameleaf/GridSkeleton.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import PrintsBasket from '$lib/components/frameleaf/prints/PrintsBasket.svelte';
  import PrintsCheckout from '$lib/components/frameleaf/prints/PrintsCheckout.svelte';
  import PrintsCountry from '$lib/components/frameleaf/prints/PrintsCountry.svelte';
  import PrintsFlowHead from '$lib/components/frameleaf/prints/PrintsFlowHead.svelte';
  import PrintsHome from '$lib/components/frameleaf/prints/PrintsHome.svelte';
  import PrintsOrderDetail from '$lib/components/frameleaf/prints/PrintsOrderDetail.svelte';
  import PrintsOrderPrints from '$lib/components/frameleaf/prints/PrintsOrderPrints.svelte';
  import PrintsOrders from '$lib/components/frameleaf/prints/PrintsOrders.svelte';
  import PrintsProduct from '$lib/components/frameleaf/prints/PrintsProduct.svelte';
  import PrintsProjects from '$lib/components/frameleaf/prints/PrintsProjects.svelte';
  import PrintsSourcePicker, { type PrintSource } from '$lib/components/frameleaf/prints/PrintsSourcePicker.svelte';
  import PrintsStore from '$lib/components/frameleaf/prints/PrintsStore.svelte';
  import PrintsUnlinked from '$lib/components/frameleaf/prints/PrintsUnlinked.svelte';
  import { printsApi, type PrintCatalogue, type PrintProject } from '$lib/frameleaf/prints/api';
  import { printBasket } from '$lib/frameleaf/prints/basket.svelte';
  import { resolveInitialPrintCountry, savePrintCountry } from '$lib/frameleaf/prints/country';
  import type { DesignStore } from '$lib/frameleaf/prints/design-store';
  import { printPhoto, type PrintPhoto } from '$lib/frameleaf/prints/photos';
  import { readPrintsRoute, type PrintsRoute } from '$lib/frameleaf/prints/route';
  import '$lib/frameleaf/prints/prints.css';
  import '$lib/frameleaf/prints/store.css';
  import '$lib/frameleaf/tokens.css';
  import { Route } from '$lib/route';
  import { AssetTypeEnum, AssetVisibility, getAlbumInfo, getMemory, searchAssets } from '@frameleaf/sdk';
  import { Icon, toastManager } from '@frameleaf/ui';
  import { mdiCartOutline, mdiChevronDown } from '@mdi/js';
  import { onDestroy, onMount, untrack } from 'svelte';
  import { t } from '$lib/frameleaf/american';

  /**
   * Prints & books (FL-1066, approved mock FL-857 2026-12-10): one home for prints, wall art, photo
   * books, calendars, the basket and orders. Tabs Create, Your projects, Basket, Orders; the order,
   * book, calendar and checkout flows replace the tabs while they are open. Where Cloud has the print store
   * (FL-2552, approved mock 2026-12-26) the first tab is the Shop, and everything opens in one designer.
   */
  /** The most photos the server picks a calendar from. */
  const CALENDAR_PHOTOS = 2000;
  const STORE_PHOTOS = 60;
  const route = $derived(readPrintsRoute(page.url.searchParams));
  const basket = printBasket();
  let countryCode = $state<string>(resolveInitialPrintCountry());
  let catalogue = $state<PrintCatalogue>();
  let catalogueFailed = $state(false);
  /** Undefined until it is known; null where there is none, and the page is as it was before the store. */
  let store = $state.raw<DesignStore | null>();
  let photos = $state.raw<PrintPhoto[]>([]);
  let choosingCountry = $state<{ reason?: string } | null>(null);
  let bookOf: { product: string; variant: string; copies: string } | undefined;
  let picking = $state<'book' | 'source' | null>(null);
  let starting = $state<string | null>(null);
  let startFailed = $state<(() => void) | null>(null);
  let scroller = $state<HTMLElement>();

  const flow = $derived(['order', 'book', 'calendar', 'checkout', 'design'].includes(route.view));
  const unlinked = $derived(!!catalogue && !catalogue.cloudLinked);
  const count = $derived(basket.count);
  const shop = $derived(store ?? undefined);
  const countries = $derived(shop?.countries ?? catalogue?.countryList ?? []);
  const country = $derived(countries.find(({ code }) => code === countryCode));
  const title = $derived(shop ? $t('frameleaf_prints_store_title') : $t('frameleaf_prints_title'));

  /** Opens a tab or a flow step; a dialog or a selection inside a flow replaces the address rather than adding to history. */
  function go(next: PrintsRoute) {
    const quiet =
      next.view === route.view &&
      (next.step ?? '') === (route.step ?? '') &&
      (next.order ?? '') === (route.order ?? '') &&
      (next.project ?? '') === (route.project ?? '') &&
      (next.product ?? '') === (route.product ?? '');
    // Kit 3 refuses `noScroll`/`keepFocus`; `reset: false` keeps scroll and focus.
    void goto(Route.prints(next), { replace: quiet, reset: !quiet });
    if (!quiet) {
      scroller?.scrollTo?.(0, 0);
    }
  }
  const say = (text: string) => toastManager.primary(text);

  let catalogueRequestId = 0;
  async function loadCatalogue(nextCountry = countryCode) {
    const requestId = ++catalogueRequestId;
    catalogueFailed = false;
    try {
      const loaded = await printsApi.catalogue(nextCountry);
      if (requestId !== catalogueRequestId) {
        return;
      }
      catalogue = loaded;
      if (loaded.countryCode) {
        countryCode = loaded.countryCode;
      }
    } catch {
      if (requestId !== catalogueRequestId) {
        return;
      }
      catalogueFailed = true;
    }
  }
  let storeRequestId = 0;
  async function loadStore(nextCountry = countryCode) {
    const requestId = ++storeRequestId;
    let loaded: DesignStore | null = null;
    try {
      loaded = await printsApi.store(nextCountry);
    } catch {
      // No store on this Cloud, or it can't be reached: the page works as it did before there was one.
    }
    if (requestId === storeRequestId) {
      store = loaded?.products.length ? loaded : null;
    }
  }
  /** This person's latest photos, to show products with. None is no reason not to show the store. */
  async function loadPhotos() {
    try {
      const { assets } = await searchAssets({
        metadataSearchDto: {
          type: AssetTypeEnum.Image,
          visibility: AssetVisibility.Timeline,
          size: STORE_PHOTOS,
          withExif: true,
        },
      });
      photos = assets.items.map((asset) => printPhoto(asset));
    } catch {
      photos = [];
    }
  }
  function changeCountry(nextCode: string) {
    countryCode = nextCode;
    savePrintCountry(nextCode);
    void loadCatalogue(nextCode);
    void loadStore(nextCode);
  }
  function pickCountry(nextCode: string) {
    changeCountry(nextCode);
    const name = countries.find(({ code }) => code === nextCode)?.name ?? nextCode;
    say($t('frameleaf_prints_store_now_delivering', { values: { country: name } }));
  }
  let storeKnown: Promise<void> | undefined;
  onMount(() => {
    void loadCatalogue(countryCode);
    storeKnown = loadStore(countryCode);
    void loadPhotos();
    return () => {
      catalogueRequestId += 1;
      storeRequestId += 1;
      starting = null;
    };
  });

  /**
   * FL-2332: drafts this visit started (Make a calendar, a book laid out from an album), with the revision they
   * were made at. One left with no change and not in the basket is not kept: an untouched visit makes nothing.
   */
  const started = new Map<string, number>();
  /** Started drafts the person changed: kept, even before their save lands. */
  const edited = new Set<string>();
  async function discardIfUntouched(id: string) {
    const revision = started.get(id);
    started.delete(id);
    if (edited.delete(id)) {
      return;
    }
    if (revision === undefined || basket.lines.some((line) => line.projectId === id)) {
      return;
    }
    try {
      const current = await printsApi.project(id);
      if (current.revision !== revision || current.trashedAt) {
        return;
      }
      await printsApi.trashProject(id);
      await printsApi.deleteProject(id);
    } catch {
      // It stays in Your projects, where it can be moved to trash.
    }
  }
  function markEdited(id: string | undefined) {
    if (id && started.has(id)) {
      edited.add(id);
    }
  }
  function keepTrackOf(project: PrintProject) {
    started.set(project.id, project.revision);
  }
  $effect(() => {
    const open = route.project;
    untrack(() => {
      for (const id of started.keys()) {
        if (id !== open) {
          void discardIfUntouched(id);
        }
      }
    });
  });
  onDestroy(() => {
    for (const id of started.keys()) {
      void discardIfUntouched(id);
    }
  });

  function addProject(project: PrintProject, quantity: number) {
    basket.add([{ projectId: project.id, productId: project.productId, quantity }]);
    say($t('frameleaf_prints_added_to_basket'));
    go({ view: 'basket' });
  }

  /** The size of a chosen book, when the server can lay out that size. */
  const sizeOf = (chosen: typeof bookOf) => {
    const variants = shop?.products.find(({ id }) => id === chosen?.product)?.variants;
    const size = variants?.find(({ id }) => id === chosen?.variant)?.options.size;
    return catalogue?.bookSizes.find(({ id }) => id === size)?.id;
  };

  /** A new book from an album, a memory or a trip: the server lays it out, then the preview opens. */
  async function startBook(source: Pick<PrintSource, 'kind' | 'id' | 'name' | 'assetIds'>) {
    const run = () => void startBook(source);
    starting = $t('frameleaf_prints_laying_out', { values: { name: source.name } });
    startFailed = null;
    try {
      // it decides which editor the book opens in
      await storeKnown;
      const project = await printsApi.createProject({
        kind: 'book',
        title: source.name || undefined,
        ...(sizeOf(bookOf) && { sizeId: sizeOf(bookOf) }),
        ...(source.kind === 'album'
          ? { albumId: source.id }
          : source.kind === 'memory'
            ? { memoryId: source.id }
            : { assetIds: source.assetIds }),
      });
      keepTrackOf(project);
      if (!starting) {
        // Left while it was made, so it was never looked at: nothing is kept (FL-2332).
        void discardIfUntouched(project.id);
        return;
      }
      starting = null;
      if (shop) {
        const next = { view: 'design', project: project.id, ...bookOf } as const;
        bookOf = undefined;
        // Back goes to where the book was asked for, and never makes it again.
        await goto(Route.prints(next), { replace: !!route.source });
      } else if (route.source) {
        // Opened from an album or memory menu: Back goes there, and never makes the book again.
        await goto(Route.prints({ view: 'book', project: project.id, step: 'preview' }), { replace: true });
      } else {
        go({ view: 'book', project: project.id, step: 'preview' });
      }
    } catch {
      startFailed = run;
    }
  }

  /** A calendar of the year so far: the server picks the best photo of each month. */
  async function startCalendar() {
    starting = $t('frameleaf_prints_calendar_picking');
    startFailed = null;
    try {
      // Asked month by month since January last year, so a busy month never leaves an earlier one empty.
      const now = new Date();
      const months = 13 + now.getMonth();
      const found = await Promise.all(
        Array.from({ length: months }, (_, month) =>
          searchAssets({
            metadataSearchDto: {
              takenAfter: new Date(now.getFullYear() - 1, month, 1).toISOString(),
              takenBefore: new Date(now.getFullYear() - 1, month + 1, 1).toISOString(),
              type: AssetTypeEnum.Image,
              size: Math.floor(CALENDAR_PHOTOS / months),
            },
          }),
        ),
      );
      const assetIds = [...new Set(found.flatMap(({ assets }) => assets.items.map((asset) => asset.id)))];
      if (assetIds.length === 0) {
        throw new Error('no photos');
      }
      const project = await printsApi.createProject({ kind: 'calendar', assetIds });
      keepTrackOf(project);
      if (!starting) {
        // Left while it was made, so it was never looked at: nothing is kept (FL-2332).
        void discardIfUntouched(project.id);
        return;
      }
      starting = null;
      go({ view: 'calendar', project: project.id, month: '1' });
    } catch {
      startFailed = () => void startCalendar();
    }
  }

  /** `?view=book&source=album:<id>` (album and memory menus) starts that book. */
  let startedFrom = '';
  $effect(() => {
    const source = route.view === 'book' && !route.project ? route.source : undefined;
    if (!source || source === startedFrom) {
      return;
    }
    startedFrom = source;
    const [kind, id] = source.split(':', 2);
    if (!id || (kind !== 'album' && kind !== 'memory')) {
      return;
    }
    void (async () => {
      let name = '';
      try {
        name = kind === 'album' ? (await getAlbumInfo({ id })).albumName : ((await getMemory({ id })).title ?? '');
      } catch {
        // The server names it when it can.
      }
      await startBook({ kind, id, name });
    })();
  });
</script>

<!-- The editors are large and most visits never open one, so each is loaded when it is opened. -->
{#snippet opening()}
  <GridSkeleton tiles={3} columns={3} aspect="4 / 3" />
{/snippet}
{#snippet notOpened()}
  <InlineError message={$t('frameleaf_prints_design_load_failed')} onRetry={() => location.reload()} />
{/snippet}

<div class="pb-page fl2-page" data-view={route.view} bind:this={scroller}>
  <div class="pb-wrap" class:is-wide={!!shop || route.view === 'book' || route.view === 'calendar'}>
    {#if !flow}
      <header class="pb-head fl2-head">
        <div>
          <h1>{$headingName(title)}</h1>
          <p>{shop ? $t('frameleaf_prints_store_lead') : $t('frameleaf_prints_lead')}</p>
        </div>
        <div class="pb-head-actions">
          {#if country}
            <button
              type="button"
              class="pb-country"
              aria-haspopup="dialog"
              aria-label={$t('frameleaf_prints_store_deliver_button', {
                values: { country: country.name, currency: country.currency },
              })}
              onclick={() => (choosingCountry = {})}
            >
              <span class="pb-code" aria-hidden="true">{country.code}</span>
              {country.name} ({country.currency})
              <Icon icon={mdiChevronDown} size="18" aria-hidden={true} />
            </button>
          {/if}
          <Button onclick={() => go({ view: 'basket' })}
            ><Icon icon={mdiCartOutline} size="18" aria-hidden={true} />{count
              ? $t('frameleaf_prints_basket_count', { values: { count } })
              : $t('frameleaf_prints_basket')}</Button
          >
        </div>
      </header>
      <nav class="pb-tabs" aria-label={title}>
        {#each [['home', shop ? $t('frameleaf_prints_store_shop') : $t('frameleaf_prints_tab_create')], ['projects', $t('frameleaf_prints_your_projects')], ['basket', count ? $t( 'frameleaf_prints_basket_count', { values: { count } } ) : $t('frameleaf_prints_basket')], ['orders', $t('frameleaf_prints_orders')]] as const as [id, label] (id)}
          <button
            type="button"
            aria-current={route.view === id || (id === 'home' && route.view === 'product') ? 'page' : undefined}
            onclick={() => go({ view: id })}>{$headingName(label)}</button
          >
        {/each}
      </nav>
    {/if}
    {#if catalogue?.sample && !flow}
      <p class="pb-muted">{$t('frameleaf_prints_sample_prices')}</p>
    {/if}
    {#if unlinked && !flow && route.view !== 'orders'}
      <PrintsUnlinked />
    {/if}

    {#if catalogueFailed}
      <InlineError message={$t('frameleaf_prints_catalogue_failed')} onRetry={() => void loadCatalogue(countryCode)} />
    {:else if !catalogue || store === undefined}
      <GridSkeleton tiles={3} columns={3} aspect="4 / 3" />
    {:else if starting}
      <PrintsFlowHead
        back={() => ((starting = null), go({ view: 'home' }))}
        backLabel={$headingName($t('frameleaf_prints_title'))}
        title={starting}
      />
      {#if startFailed}
        <InlineError message={$t('frameleaf_prints_start_failed')} onRetry={startFailed} />
      {:else}
        <GridSkeleton tiles={6} columns={3} aspect="2 / 1" />
      {/if}
    {:else if shop && route.view === 'design'}
      {#await import('$lib/components/frameleaf/prints/designer/PrintsDesigner.svelte')}
        {@render opening()}
      {:then { default: PrintsDesigner }}
        <PrintsDesigner store={shop} {catalogue} {photos} {route} {go} {say} onEdited={markEdited} />
      {:catch}
        {@render notOpened()}
      {/await}
    {:else if route.view === 'design'}
      <InlineError message={$t('frameleaf_prints_design_load_failed')} onRetry={() => void loadStore()} />
    {:else if shop && route.view === 'product'}
      {#key route.product}
        <PrintsProduct
          store={shop}
          {photos}
          {route}
          {go}
          onMakeBook={(product, variant, copies) => {
            bookOf = { product, variant, copies: String(copies) };
            picking = 'book';
          }}
        />
      {/key}
    {:else if shop && route.view === 'home'}
      <PrintsStore
        store={shop}
        {photos}
        {route}
        {go}
        onCountry={pickCountry}
        onPickCountry={(reason) => (choosingCountry = { reason })}
      />
    {:else if route.view === 'home'}
      <PrintsHome
        {catalogue}
        {go}
        {unlinked}
        onMakeBook={() => (picking = 'book')}
        onMakeCalendar={() => void startCalendar()}
      />
    {:else if route.view === 'projects'}
      <PrintsProjects {catalogue} store={shop} {go} {say} onAddToBasket={addProject} />
    {:else if route.view === 'basket'}
      <PrintsBasket
        {catalogue}
        store={shop}
        {go}
        {say}
        {unlinked}
        onPickCountry={() => (choosingCountry = {})}
        onCountry={pickCountry}
      />
    {:else if route.view === 'orders'}
      {#if route.order}
        <PrintsOrderDetail {catalogue} {route} {go} {say} />
      {:else}
        <PrintsOrders {go} />
      {/if}
    {:else if route.view === 'order'}
      <PrintsOrderPrints {catalogue} {route} {go} {say} />
    {:else if route.view === 'checkout'}
      <PrintsCheckout {catalogue} {route} {go} />
    {:else if route.view === 'book' && route.project}
      {#key route.project}
        {#await import('$lib/components/frameleaf/prints/PrintsBookEditor.svelte')}
          {@render opening()}
        {:then { default: PrintsBookEditor }}
          <PrintsBookEditor
            {catalogue}
            projectId={route.project}
            {route}
            {go}
            {say}
            onAddToBasket={addProject}
            onChangeSource={() => (picking = 'source')}
            onEdited={() => markEdited(route.project)}
          />
        {:catch}
          {@render notOpened()}
        {/await}
      {/key}
    {:else if route.view === 'calendar' && route.project}
      {#key route.project}
        {#await import('$lib/components/frameleaf/prints/PrintsCalendarEditor.svelte')}
          {@render opening()}
        {:then { default: PrintsCalendarEditor }}
          <PrintsCalendarEditor
            {catalogue}
            projectId={route.project}
            {route}
            {go}
            {say}
            onAddToBasket={addProject}
            onEdited={() => markEdited(route.project)}
          />
        {:catch}
          {@render notOpened()}
        {/await}
      {/key}
    {:else}
      <PrintsHome
        {catalogue}
        {go}
        {unlinked}
        onMakeBook={() => (picking = 'book')}
        onMakeCalendar={() => void startCalendar()}
      />
    {/if}
  </div>
</div>

{#if picking}
  <PrintsSourcePicker
    title={picking === 'source' ? $t('frameleaf_prints_book_from_again') : undefined}
    onPick={(source) => void startBook(source)}
    onClose={() => (picking = null)}
  />
{/if}
{#if choosingCountry}
  <PrintsCountry
    {countries}
    current={countryCode}
    reason={choosingCountry.reason}
    onCountry={pickCountry}
    onClose={() => (choosingCountry = null)}
  />
{/if}
