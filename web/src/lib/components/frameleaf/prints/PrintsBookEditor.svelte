<script lang="ts">
  import '$lib/frameleaf/prints/prints.css';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import GridSkeleton from '$lib/components/frameleaf/GridSkeleton.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import PrintsBookOptions from '$lib/components/frameleaf/prints/PrintsBookOptions.svelte';
  import PrintsBookPreview from '$lib/components/frameleaf/prints/PrintsBookPreview.svelte';
  import PrintsBookStage from '$lib/components/frameleaf/prints/PrintsBookStage.svelte';
  import PrintsEmpty from '$lib/components/frameleaf/prints/PrintsEmpty.svelte';
  import PrintsFlowHead from '$lib/components/frameleaf/prints/PrintsFlowHead.svelte';
  import PrintsLayoutDialog from '$lib/components/frameleaf/prints/PrintsLayoutDialog.svelte';
  import PrintsPhotoPicker from '$lib/components/frameleaf/prints/PrintsPhotoPicker.svelte';
  import PrintsSaveConflict from '$lib/components/frameleaf/prints/PrintsSaveConflict.svelte';
  import { type BookDocument, type PrintCatalogue, type PrintProject } from '$lib/frameleaf/prints/api';
  import { openDraft, pinAsker, saveDraft } from '$lib/frameleaf/prints/draft';
  import {
    addSpread,
    bookPhotoIds,
    bookPrice,
    bookShape,
    bookSize,
    bookSold,
    layoutFor,
    moveSpread,
    pagesUsed,
    patchSpread,
    smallPhotoOn,
    spreadPages,
    swapPhoto,
  } from '$lib/frameleaf/prints/editors';
  import { guardUnsavedDraft } from '$lib/frameleaf/prints/leave-guard';
  import type { PrintPhoto } from '$lib/frameleaf/prints/photos';
  import { loadPhotosById, loadSourcePhotos } from '$lib/frameleaf/prints/pool';
  import { ProjectAutosave, type AutosaveStatus } from '$lib/frameleaf/prints/project-autosave';
  import { QuoteRequest } from '$lib/frameleaf/prints/quote.svelte';
  import type { PrintsRoute } from '$lib/frameleaf/prints/route';
  import { onLibraryAccessChange } from '$lib/frameleaf/library-access';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { Icon } from '@frameleaf/ui';
  import { mdiCartOutline, mdiImageOffOutline } from '@mdi/js';
  import { onDestroy, onMount } from 'svelte';
  import { MediaQuery } from 'svelte/reactivity';
  import { t } from '$lib/frameleaf/american';

  /**
   * The photo book editor (FL-1068, mock `BookEditor`): the server's auto layout as a preview, then the page
   * editor. Every change saves itself to Your projects. On a phone it is a review-and-order view.
   */
  let {
    catalogue,
    projectId,
    route,
    go,
    say,
    onAddToBasket,
    onChangeSource,
    onEdited,
  }: {
    catalogue: PrintCatalogue;
    projectId: string;
    route: PrintsRoute;
    go: (route: PrintsRoute) => void;
    say: (text: string) => void;
    onAddToBasket: (project: PrintProject, quantity: number) => void;
    onChangeSource: (project: PrintProject) => void;
    /** Called on every change the person makes (FL-2332: a changed draft is kept). */
    onEdited?: () => void;
  } = $props();

  const phone = new MediaQuery('max-width: 719.98px');

  let project = $state<PrintProject | null>(null);
  let book = $state<BookDocument | null>(null);
  let loading = $state(true);
  let failed = $state(false);
  let pool = $state<PrintPhoto[] | undefined>();
  let photos = $state(new Map<string, PrintPhoto>());
  let slot = $state<number | null>(null);
  let status = $state<AutosaveStatus>('idle');
  let resolving = $state(false);
  let autosave: ProjectAutosave | undefined;
  let generation = 0;
  const askPin = pinAsker(async () => autosave?.retry());

  const step = $derived(route.step === 'edit' ? 'edit' : 'preview');
  const selected = $derived(
    route.spread && (route.spread === 'cover' || book?.spreads.some((spread) => spread.id === route.spread))
      ? route.spread
      : 'cover',
  );
  const spread = $derived(book?.spreads.find((entry) => entry.id === selected));
  const spreadIndex = $derived(book && spread ? book.spreads.indexOf(spread) : -1);
  const size = $derived(book ? bookSize(catalogue, book.sizeId) : undefined);
  const shape = $derived(book ? bookShape(catalogue, book.sizeId) : 1);
  const pricingOf = (doc: BookDocument | null) => (doc ? `${doc.sizeId}|${doc.cover}|${doc.pages}` : '');
  /** The saved book's own quote; the catalogue's estimate while a change is unsaved or its quote is on the way. */
  const quote = new QuoteRequest();
  let savedPricing = '';
  let quotedPricing = $state('');
  const price = $derived(
    book && quote.current && quotedPricing === pricingOf(book)
      ? (quote.value?.lines[0]?.unitPrice ?? 0)
      : book
        ? bookPrice(catalogue, book)
        : 0,
  );
  function priceSaved(doc: BookDocument | null) {
    if (!doc || pricingOf(doc) === savedPricing || !bookSold(catalogue, doc)) {
      return;
    }
    savedPricing = pricingOf(doc);
    quotedPricing = savedPricing;
    // The same question each time: it is the book behind it that changed.
    quote.ask({
      country: catalogue.countryCode,
      fulfillmentMode: 'delivery',
      items: [{ projectId, productId: 'book', quantity: 1 }],
    });
    quote.retry();
  }

  function remember(photo: PrintPhoto) {
    if (!photos.has(photo.id)) {
      photos = new Map(photos).set(photo.id, photo);
    }
  }

  async function loadPhotos(next: PrintProject, gen: number) {
    try {
      const own = await loadSourcePhotos(next.source);
      if (gen !== generation) {
        return;
      }
      if (own) {
        pool = own;
        photos = new Map([...photos, ...own.map((photo) => [photo.id, photo] as const)]);
      }
      if (next.book) {
        const fetched = await loadPhotosById(bookPhotoIds(next.book), photos);
        if (gen !== generation) {
          return;
        }
        for (const photo of fetched) {
          remember(photo);
        }
      }
    } catch {
      // Photos that can't be fetched show as empty places; the book itself is still there.
    }
  }

  function open(next: PrintProject, gen = generation) {
    project = next;
    book = next.book;
    priceSaved(next.book);
    void loadPhotos(next, gen);
  }

  async function load() {
    const gen = ++generation;
    loading = true;
    failed = false;
    try {
      const next = await openDraft(projectId);
      if (gen !== generation) {
        return;
      }
      autosave?.dispose();
      autosave = new ProjectAutosave({
        revision: next.revision,
        save: (body) => saveDraft(projectId, body, askPin),
        load: () => openDraft(projectId, askPin),
        onSaved: (saved) => {
          if (gen !== generation) {
            return;
          }
          project = saved;
          priceSaved(saved.book);
        },
        onStatus: (next) => {
          if (gen === generation) {
            status = next;
          }
        },
      });
      status = 'idle';
      open(next, gen);
    } catch {
      if (gen === generation) {
        failed = true;
      }
    } finally {
      if (gen === generation) {
        loading = false;
      }
    }
  }

  onMount(() => {
    void load();
    return onLibraryAccessChange(
      (change) => {
        if (change !== 'restricted' && change !== 'revoked' && change !== 'account') {
          return;
        }
        generation += 1;
        project = null;
        book = null;
        pool = undefined;
        photos = new Map();
        slot = null;
        if (change === 'revoked' || change === 'account') {
          autosave?.dispose();
          autosave = undefined;
        }
        if (authManager.authenticated) {
          void load();
        }
      },
      authManager.authenticated ? authManager.user.id : undefined,
    );
  });
  onDestroy(() => autosave?.dispose());
  guardUnsavedDraft(() => autosave);

  /** Every edit goes through here: shown at once, saved after a pause. */
  function change(next: BookDocument) {
    // The server prices what it has stored: no quote speaks for this book until it is saved.
    if (pricingOf(next) !== pricingOf(book)) {
      savedPricing = '';
      quotedPricing = '';
    }
    book = next;
    autosave?.schedule({ title: next.title, book: $state.snapshot(next) as BookDocument });
    onEdited?.();
  }

  async function loadNewer() {
    if (!autosave) {
      return;
    }
    resolving = true;
    try {
      open(await autosave.loadNewer());
    } catch {
      say($t('frameleaf_prints_book_load_failed'));
    } finally {
      resolving = false;
    }
  }

  async function keepMine() {
    resolving = true;
    try {
      await autosave?.keepMine();
    } catch {
      say($t('frameleaf_prints_book_load_failed'));
    } finally {
      resolving = false;
    }
  }

  const goTo = (change: Partial<PrintsRoute>) => go({ ...route, view: 'book', project: projectId, ...change });
  function select(id: string) {
    slot = null;
    goTo({ step: 'edit', spread: id, dialog: undefined });
  }
  const closeDialog = () => goTo({ dialog: undefined });

  function move(by: -1 | 1) {
    if (!book || spreadIndex < 0) {
      return;
    }
    change(moveSpread(book, spreadIndex, by));
    say($t('frameleaf_prints_book_moved', { values: spreadPages(spreadIndex + by) }));
  }

  async function addToBasket() {
    await autosave?.flush();
    // The order is made from what is saved: a draft that can't be saved says so on the page instead.
    if (autosave?.unsaved) {
      return;
    }
    if (project && book) {
      onAddToBasket({ ...project, book: $state.snapshot(book) as BookDocument, title: book.title }, 1);
    }
  }

  const changeSource = () => project && onChangeSource(project);

  /** The warnings in the mock's words, worked out from the page itself and the server's list. */
  const warnings = $derived.by(() => {
    if (!book || !project) {
      return [];
    }
    const list: { id: string; title: string; text: string }[] = [];
    const used = pagesUsed(book);
    if (book.pages > used) {
      list.push({
        id: 'few',
        title: $t('frameleaf_prints_book_few_title', {
          values: { count: book.spreads.flatMap((entry) => entry.photoIds).length, used, pages: book.pages },
        }),
        text: $t('frameleaf_prints_book_few_text', {
          values: { min: catalogue.bookPages.min, blank: book.pages - used },
        }),
      });
    }
    const serverWarned = new Set(project.warnings.map((warning) => warning.spreadId).filter(Boolean));
    for (const entry of book.spreads) {
      const small = smallPhotoOn(entry, layoutFor(catalogue.layouts, entry.layout), size, photos);
      if (small || (serverWarned.has(entry.id) && entry.photoIds.some((id) => !photos.has(id)))) {
        list.push({
          id: `low-${entry.id}`,
          title: small
            ? $t('frameleaf_prints_book_small_title', { values: { name: small.name } })
            : $t('frameleaf_prints_book_small_title_unnamed'),
          text: $t('frameleaf_prints_book_small_text'),
        });
      }
    }
    return list;
  });
  const warned = $derived(new Set(warnings.filter((w) => w.id.startsWith('low-')).map((w) => w.id.slice(4))));

  const pickerOpen = $derived(route.dialog === 'swap' && step === 'edit' && !phone.current);
  const layoutOpen = $derived(route.dialog === 'layout' && step === 'edit' && !!spread && !phone.current);
</script>

{#if loading && !book}
  <PrintsFlowHead
    back={() => go({ view: 'projects' })}
    backLabel={$t('frameleaf_prints_your_projects')}
    title={project?.title
      ? $t('frameleaf_prints_book_laying_out', { values: { name: project.title } })
      : $t('frameleaf_prints_book_laying_out_untitled')}
  />
  <GridSkeleton tiles={6} minTile="210px" aspect="2.6" />
{:else if failed || !project || !book}
  <PrintsFlowHead
    back={() => go({ view: 'projects' })}
    backLabel={$t('frameleaf_prints_your_projects')}
    title={$t('frameleaf_prints_book_title_fallback')}
  />
  <InlineError message={$t('frameleaf_prints_book_load_failed')} onRetry={load} />
{:else if book.spreads.length === 0}
  <PrintsFlowHead
    back={() => go({ view: 'projects' })}
    backLabel={$t('frameleaf_prints_your_projects')}
    title={book.title}
  />
  <PrintsEmpty
    icon={mdiImageOffOutline}
    title={$t('frameleaf_prints_book_empty_title')}
    text={$t('frameleaf_prints_book_empty_text')}
  >
    {#snippet action()}
      <Button onclick={changeSource}>{$t('frameleaf_prints_book_choose_else')}</Button>
    {/snippet}
  </PrintsEmpty>
{:else}
  <PrintsFlowHead
    back={() => go({ view: 'projects' })}
    backLabel={$t('frameleaf_prints_your_projects')}
    title={book.title}
    steps={phone.current ? [] : [$t('frameleaf_prints_book_step_preview'), $t('frameleaf_prints_book_step_edit')]}
    at={step === 'preview' ? 0 : 1}
  />
  {#if status === 'conflict'}
    <PrintsSaveConflict kind="book" busy={resolving} onLoadNewer={loadNewer} onKeepMine={keepMine} />
  {/if}
  <div class="pb-two">
    <div class="pb-main">
      {#if phone.current}
        <p class="pb-muted">{$t('frameleaf_prints_book_phone_note')}</p>
      {/if}
      {#if step === 'preview' || phone.current}
        <PrintsBookPreview
          {book}
          sourceName={project.source.name}
          left={project.left}
          {photos}
          {shape}
          layouts={catalogue.layouts}
          review={phone.current}
          onChangePhotos={changeSource}
          onEdit={select}
        />
      {:else}
        <PrintsBookStage
          {book}
          {selected}
          {slot}
          {photos}
          {shape}
          {warned}
          layouts={catalogue.layouts}
          maxPages={catalogue.bookPages.max}
          onSelect={select}
          onSlot={(next) => (slot = next)}
          onSwap={() => goTo({ dialog: 'swap' })}
          onLayout={() => goTo({ dialog: 'layout' })}
          onMove={move}
          onAdd={() => {
            if (book) {
              const next = addSpread(book, catalogue.layouts, catalogue.bookPages.max);
              change(next);
              select(next.spreads.at(-1)!.id);
            }
          }}
          onChange={change}
        />
      {/if}
    </div>
    <PrintsBookOptions
      {catalogue}
      {book}
      {price}
      {status}
      {warnings}
      onChange={change}
      onRetry={() => void autosave?.retry()}
    >
      {#if catalogue.sample}<p class="pb-muted">{$t('frameleaf_prints_sample_prices')}</p>{/if}
      <Button variant="primary" disabled={!bookSold(catalogue, book)} onclick={addToBasket}
        ><Icon icon={mdiCartOutline} size="18" aria-hidden={true} />{$t('frameleaf_prints_add_to_basket')}</Button
      >
      {#if !phone.current}
        {#if step === 'preview'}
          <Button onclick={() => select(book?.spreads[0]?.id ?? 'cover')}
            >{$t('frameleaf_prints_book_edit_pages')}</Button
          >
        {:else}
          <Button onclick={() => goTo({ step: 'preview', spread: undefined, dialog: undefined })}
            >{$t('frameleaf_prints_book_preview_whole')}</Button
          >
        {/if}
      {/if}
    </PrintsBookOptions>
  </div>
  {#if pickerOpen}
    <PrintsPhotoPicker
      title={spread ? $t('frameleaf_prints_book_swap_title') : $t('frameleaf_prints_book_cover_photo_title')}
      {pool}
      current={spread ? spread.photoIds[slot ?? 0] : book.coverId}
      smallPixels={size?.fullPagePixels}
      printable={catalogue}
      hint={pool && project.source.name
        ? $t('frameleaf_prints_book_swap_hint', { values: { name: project.source.name } })
        : $t('frameleaf_prints_book_swap_hint_library')}
      onPick={([photo]) => {
        if (!photo || !book) {
          return;
        }
        remember(photo);
        change(spread ? swapPhoto(book, spread.id, slot ?? 0, photo.id) : { ...book, coverId: photo.id });
      }}
      onClose={closeDialog}
    />
  {/if}
  {#if layoutOpen && spread}
    <PrintsLayoutDialog
      title={$t('frameleaf_prints_book_layout_for', { values: spreadPages(spreadIndex) })}
      layouts={catalogue.layouts}
      current={spread.layout}
      onPick={(layout) => book && spread && change(patchSpread(book, spread.id, { layout }))}
      onClose={closeDialog}
    />
  {/if}
{/if}
