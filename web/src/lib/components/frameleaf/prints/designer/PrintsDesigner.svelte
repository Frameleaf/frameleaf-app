<script lang="ts">
  import { goto } from '$app/navigation';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import GridSkeleton from '$lib/components/frameleaf/GridSkeleton.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import PrintsPhotoPicker from '$lib/components/frameleaf/prints/PrintsPhotoPicker.svelte';
  import PrintsSaveConflict from '$lib/components/frameleaf/prints/PrintsSaveConflict.svelte';
  import PrintsSaveStatus from '$lib/components/frameleaf/prints/PrintsSaveStatus.svelte';
  import ProductPicture from '$lib/components/frameleaf/prints/ProductPicture.svelte';
  import DesignCheck from '$lib/components/frameleaf/prints/designer/DesignCheck.svelte';
  import DesignSelected from '$lib/components/frameleaf/prints/designer/DesignSelected.svelte';
  import DesignStage from '$lib/components/frameleaf/prints/designer/DesignStage.svelte';
  import DesignTools from '$lib/components/frameleaf/prints/designer/DesignTools.svelte';
  import DesignView from '$lib/components/frameleaf/prints/designer/DesignView.svelte';
  import { sideName } from '$lib/components/frameleaf/prints/designer/side-names';
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import { t } from '$lib/frameleaf/american';
  import { formatMoney } from '$lib/frameleaf/number-format';
  import { printErrorCode, printsApi, type PrintCatalogue, type PrintProject } from '$lib/frameleaf/prints/api';
  import { printBasket } from '$lib/frameleaf/prints/basket.svelte';
  import { designPhotoIds, startDesign, type DesignState, type PrintDesign } from '$lib/frameleaf/prints/design';
  import { chosenVariant, variantLabel, type DesignStore } from '$lib/frameleaf/prints/design-store';
  import { DesignEditor } from '$lib/frameleaf/prints/design.svelte';
  import { pinAsker, refusedWithoutPin } from '$lib/frameleaf/prints/draft';
  import { guardUnsavedDraft } from '$lib/frameleaf/prints/leave-guard';
  import { mayDesign, type PrintPhoto } from '$lib/frameleaf/prints/photos';
  import { HOLIDAY_YEAR } from '$lib/frameleaf/prints/prints';
  import { loadPhotosById, loadSourcePhotos } from '$lib/frameleaf/prints/pool';
  import { ProjectAutosave, type AutosaveStatus } from '$lib/frameleaf/prints/project-autosave';
  import { projectRoute, type PrintsRoute } from '$lib/frameleaf/prints/route';
  import { Route } from '$lib/route';
  import { locale } from '$lib/stores/preferences.store';
  import { Icon } from '@frameleaf/ui';
  import { mdiArrowLeft, mdiMinus, mdiPlus } from '@mdi/js';
  import { onDestroy, onMount, untrack } from 'svelte';

  /**
   * The designer for every product of the store (FL-2552, approved mock 2026-12-26). A new design is stored with its
   * first change and saves itself from then on; a book or calendar made before it opens here too.
   */
  let {
    store,
    catalogue,
    photos: recent,
    route,
    go,
    say,
    onEdited,
  }: {
    store: DesignStore;
    catalogue: PrintCatalogue;
    /** This person's latest photos, to choose from first. */
    photos: PrintPhoto[];
    route: PrintsRoute;
    go: (route: PrintsRoute) => void;
    say: (text: string) => void;
    /** Called on every change the person makes (FL-2332: a changed draft is kept). */
    onEdited?: (id: string | undefined) => void;
  } = $props();

  type SaveBody = { country: string; title: string; design: PrintDesign };
  const basket = printBasket();
  let phase = $state<'loading' | 'ready' | 'failed' | 'gone'>('loading');
  let editor = $state.raw<DesignEditor>();
  let project = $state.raw<PrintProject>();
  let autosave: ProjectAutosave<SaveBody> | undefined;
  let status = $state<AutosaveStatus>('idle');
  let resolving = $state(false);
  let checking = $state(false);
  let picking = $state(false);
  let previewing = $state(false);
  /** The size it was saved in is no longer sold, so it opened in another. */
  let resized = $state(false);
  let left = false;
  let known = $state.raw(new Map<string, PrintPhoto>());
  let pool = $state.raw<PrintPhoto[]>([]);

  const country = $derived(store.countryCode);
  const countryName = $derived(store.countries.find(({ code }) => code === country)?.name ?? country);
  const inBasket = $derived(!!project && basket.lines.some(({ projectId }) => projectId === project!.id));
  const choices = $derived(
    [...pool, ...recent.filter(({ id }) => pool.every((photo) => photo.id !== id))].filter((photo) => mayDesign(photo)),
  );
  const photos = $derived(Object.fromEntries([...choices.map((photo) => [photo.id, photo] as const), ...known]));
  const detail = $derived(editor ? variantLabel(editor.product, editor.variant, store.unitSystem) : '');
  const asked = pinAsker(async () => (phase === 'ready' ? autosave?.retry() : load()));

  async function loadPhotos(ids: string[]) {
    const have = new Map([...untrack(() => choices).map((photo) => [photo.id, photo] as const), ...known]);
    const found = await loadPhotosById(ids, have);
    if (found.length > 0) {
      known = new Map([...known, ...found.map((photo) => [photo.id, photo] as const)]);
    }
  }

  async function save(body: SaveBody & { revision: number }): Promise<PrintProject> {
    const { title, design } = body;
    try {
      return await (project
        ? printsApi.saveDesign(project.id, body)
        : printsApi.createDesign({ country: body.country, title, design }));
    } catch (error) {
      if (refusedWithoutPin(error)) {
        asked();
      }
      throw error;
    }
  }

  function keep(revision: number) {
    autosave?.dispose();
    autosave = new ProjectAutosave<SaveBody>({
      revision,
      save,
      load: () => printsApi.design(project!.id, country),
      onSaved: (saved) => {
        const isNew = !project;
        project = saved;
        if (isNew && !left) {
          const { copies } = route;
          void goto(Route.prints({ view: 'design', project: saved.id, ...(copies && { copies }) }), {
            replace: true,
            reset: false,
          });
        }
      },
      onStatus: (next) => (status = next),
    });
    status = 'idle';
  }

  function open(next: PrintProject) {
    const document = next.design!.document as PrintDesign;
    // A new book is laid out by the server as the product it always made; the one that was chosen has the same pages.
    // Once it is stored it has its own product and size, whatever the address still says.
    const chosen =
      next.kind !== 'design' && route.product ? { productId: route.product, variantId: route.variant ?? '' } : {};
    const design = { ...document, ...chosen };
    const product = store.products.find(({ id }) => id === design.productId);
    if (!product || product.variants.every(({ areas }) => areas.length === 0)) {
      phase = 'gone';
      return;
    }
    const { id: variantId } = chosenVariant(product, design.variantId);
    resized = variantId !== design.variantId;
    design.variantId = variantId;
    project = next;
    editor = new DesignEditor(product, design);
    void loadPhotos(designPhotoIds(design));
    if (next.source?.id) {
      void loadSourcePhotos(next.source)
        .then((found) => (pool = found?.filter(({ isVideo }) => !isVideo) ?? []))
        .catch(() => undefined);
    }
    phase = 'ready';
  }

  let loads = 0;
  async function load() {
    const mine = ++loads;
    phase = 'loading';
    if (!route.project) {
      const product = store.products.find(({ id }) => id === route.product);
      const variant = product && chosenVariant(product, route.variant);
      if (!variant?.areas.length) {
        phase = 'gone';
        return;
      }
      const ids = (route.photos ?? '').split(',').filter(Boolean);
      await loadPhotos(ids);
      if (mine !== loads) {
        return;
      }
      const chosen = ids.flatMap((id) => photos[id] ?? []).filter((photo) => mayDesign(photo));
      editor = new DesignEditor(
        product!,
        startDesign(product!, variant, chosen, $t('frameleaf_prints_design_message')),
      );
      keep(0);
      phase = 'ready';
      return;
    }
    try {
      const next = await printsApi.design(route.project, country);
      if (mine !== loads) {
        return;
      }
      keep(next.revision);
      open(next);
    } catch (error) {
      if (mine !== loads) {
        return;
      }
      phase = 'failed';
      if (refusedWithoutPin(error)) {
        asked();
      } else if (printErrorCode(error) === 'unavailable') {
        await openOld(route.project);
      }
    }
  }
  /** A book or calendar in a size the store doesn't have opens in the editor it was made in. */
  async function openOld(id: string) {
    try {
      const old = await printsApi.project(id);
      if (old.kind === 'design') {
        phase = 'gone';
      } else {
        await goto(Route.prints(projectRoute(old, false)), { replace: true });
      }
    } catch {
      // It says it could not be opened, with Try again.
    }
  }

  onMount(() => void load());
  /** The design the address names. Its first save puts it there, and a step of it changes nothing. */
  const named = $derived(route.project ?? `new ${route.product}`);
  let shown = untrack(() => named);
  $effect(() => {
    if (named === shown) {
      return;
    }
    shown = named;
    untrack(() => {
      if (route.project && route.project === project?.id) {
        return;
      }
      // Back went straight to another design
      autosave?.dispose();
      autosave = undefined;
      project = undefined;
      editor = undefined;
      pool = [];
      resized = false;
      void load();
    });
  });
  onDestroy(() => {
    left = true;
    autosave?.dispose();
  });
  guardUnsavedDraft(() => autosave);

  const body = (): SaveBody => ({
    country,
    title: project?.title || editor!.product.name,
    design: editor!.toSave(),
  });
  $effect(() => {
    if (editor?.changes) {
      untrack(() => {
        autosave?.schedule(body());
        onEdited?.(project?.id);
      });
    }
  });

  /** Saves what is on the page; false when it could not be, which the page already says. */
  async function saveNow(force = false) {
    editor?.select(-1);
    const { document, version } = project?.design ?? {};
    const same = document?.productId === editor?.product.id && document?.variantId === editor?.design.variantId;
    if (force || !version || !same || project?.kind !== 'design') {
      autosave?.schedule(body());
      onEdited?.(project?.id);
    }
    await autosave?.flush();
    return !autosave?.unsaved;
  }
  async function check() {
    checking = true;
    const ready = await saveNow();
    checking = false;
    if (ready && project) {
      go({ view: 'design', project: project.id, step: 'check', copies: route.copies });
    }
  }
  async function keepForLater() {
    if (await saveNow()) {
      say($t('frameleaf_prints_design_saved_later'));
      go({ view: 'projects' });
    }
  }
  /** What was being approved is out of date: show the design as it is now. */
  async function lookAgain(saveAgain: boolean) {
    if (saveAgain) {
      if (!(await saveNow(true))) {
        throw new Error('not saved');
      }
      return;
    }
    const next = await printsApi.design(project!.id, country);
    keep(next.revision);
    open(next);
  }
  async function resolve(work: () => Promise<unknown>) {
    resolving = true;
    try {
      await work();
    } catch {
      say($t('frameleaf_prints_design_load_failed'));
    } finally {
      resolving = false;
    }
  }

  function onkeydown(event: KeyboardEvent) {
    const typing = (event.target as HTMLElement).closest('input:not([type="range"]), textarea, select, dialog');
    if (!editor || resolving || typing || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'z') {
      return;
    }
    event.preventDefault();
    if (event.shiftKey) {
      editor.redo();
    } else {
      editor.undo();
    }
  }

  const hint = $derived.by(() => {
    const areaId = editor?.side.areaId;
    return areaId === 'month'
      ? editor?.product.id === 'deskcal'
        ? $t('frameleaf_prints_design_hint_month_beside')
        : $t('frameleaf_prints_design_hint_month')
      : areaId === 'page'
        ? $t('frameleaf_prints_design_hint_spread')
        : editor?.free
          ? $t('frameleaf_prints_design_hint_free')
          : areaId === 'wrap'
            ? $t('frameleaf_prints_design_hint_wrap')
            : $t('frameleaf_prints_design_hint');
  });
  const regions = $derived.by(() => {
    const [none = 'No holidays', ...rest] = catalogue.holidayRegions ?? [];
    return editor?.design.calendar?.year === HOLIDAY_YEAR ? [none, ...rest] : [none];
  });
  const unprintable = $derived(
    (project?.design?.issues ?? [])
      .filter((issue) => issue.code === 'unprintable-text' && issue.sideIndex === editor?.sideIndex)
      .map((issue) => issue.characters ?? '')
      .join(''),
  );
  const back = () =>
    go(
      inBasket
        ? { view: 'basket' }
        : project
          ? { view: 'projects' }
          : { view: 'product', product: route.product, ...(route.variant && { variant: route.variant }) },
    );
</script>

<svelte:window {onkeydown} />

{#if phase === 'loading'}
  <GridSkeleton tiles={3} columns={3} aspect="4 / 3" />
{:else if phase === 'failed'}
  <InlineError message={$t('frameleaf_prints_design_load_failed')} onRetry={() => void load()} />
{:else if phase === 'gone' || !editor}
  <section class="pb-section">
    <h1>{$headingName($t('frameleaf_prints_store_not_here', { values: { country: countryName } }))}</h1>
    <p class="pb-muted">{$t('frameleaf_prints_store_not_here_text')}</p>
    <div class="pb-row">
      <Button onclick={() => go({ view: 'home' })}>{$t('frameleaf_prints_store_shop')}</Button>
      <Button onclick={() => go({ view: 'projects' })}>{$t('frameleaf_prints_your_projects')}</Button>
    </div>
  </section>
{:else if route.step === 'check' && project?.kind === 'design' && project.design?.version && editor.product.variants.some(({ id }) => id === project?.design?.document.variantId)}
  <DesignCheck
    project={project as PrintProject & { design: DesignState }}
    product={editor.product}
    variant={editor.variant}
    {detail}
    {country}
    currency={store.currency}
    copies={Number(route.copies) || 1}
    onFix={(sideIndex) => {
      if (sideIndex !== undefined) {
        editor?.open(sideIndex);
      }
      go({ view: 'design', project: project!.id });
    }}
    onChanged={lookAgain}
    onDone={(added) => {
      if (added) {
        say($t('frameleaf_prints_added_to_basket'));
      }
      go({ view: 'basket' });
    }}
  />
{:else}
  <header class="pb-design-head">
    <button type="button" class="pb-link" onclick={back}
      ><Icon icon={mdiArrowLeft} size="18" aria-hidden={true} />{inBasket
        ? $t('frameleaf_prints_basket')
        : project
          ? $t('frameleaf_prints_your_projects')
          : editor.product.name}</button
    >
    <div>
      <h1>{editor.product.name}</h1>
      <p class="pb-muted">{detail}</p>
    </div>
    <div class="pb-row">
      <Button disabled={resolving || !editor.canUndo} onclick={() => editor?.undo()}
        >{$t('frameleaf_prints_design_undo')}</Button
      >
      <Button disabled={resolving || !editor.canRedo} onclick={() => editor?.redo()}
        >{$t('frameleaf_prints_design_redo')}</Button
      >
      <Button disabled={resolving} onclick={() => void keepForLater()}
        >{$t('frameleaf_prints_design_save_later')}</Button
      >
      <Button variant="primary" disabled={checking || resolving} onclick={() => void check()}
        >{$t('frameleaf_prints_design_check')}</Button
      >
    </div>
  </header>
  {#if resized}
    <p class="pb-warn" role="status">{$t('frameleaf_prints_size_not_sold')}</p>
  {/if}
  {#if status === 'failed'}
    <div class="pb-row"><PrintsSaveStatus {status} onRetry={() => void autosave?.retry()} /></div>
  {/if}
  {#if status === 'conflict'}
    <PrintsSaveConflict
      kind="design"
      busy={resolving}
      onLoadNewer={() => void resolve(async () => open(await autosave!.loadNewer()))}
      onKeepMine={() => void resolve(async () => autosave!.keepMine())}
    />
  {/if}
  <div class="pb-design-switch" role="group" aria-label={$t('frameleaf_prints_design_show')}>
    <button type="button" aria-pressed={!previewing} onclick={() => (previewing = false)}
      >{$t('frameleaf_prints_design_show_design')}</button
    >
    <button type="button" aria-pressed={previewing} onclick={() => (previewing = true)}
      >{$t('frameleaf_prints_design_show_preview')}</button
    >
  </div>
  <div class="pb-designer" class:is-preview={previewing} inert={resolving}>
    <DesignTools
      {editor}
      photos={choices}
      unitSystem={store.unitSystem}
      {regions}
      onOpenLibrary={() => (picking = true)}
    />
    <div class="pb-design-main">
      <DesignStage {editor} {photos} />
      <p class="pb-muted pb-design-hint">{hint}</p>
      {#if editor.design.sides.length > 1 || editor.canAddPages}
        <div class="pb-design-sides" role="group" aria-label={$t('frameleaf_prints_design_sides')}>
          {#each editor.design.sides as side, index (`${side.areaId}-${side.page}`)}
            {@const area = editor.areaOf(index)}
            <button
              type="button"
              aria-pressed={index === editor.sideIndex}
              onclick={() => editor?.open(index)}
              style:--pb-shape={area.widthMm / area.heightMm}
            >
              <DesignView {side} {area} {photos} productId={editor.product.id} />
              {sideName($t, editor.design, side, $locale)}
            </button>
          {/each}
          {#if editor.canAddPages}
            <button type="button" class="pb-design-pages" onclick={() => editor?.addPages()}
              ><Icon icon={mdiPlus} size="20" aria-hidden={true} />{$t('frameleaf_prints_design_add_pages')}</button
            >
          {/if}
        </div>
      {/if}
      {#if editor.canRemovePages && editor.side.areaId === 'page'}
        <div>
          <Button onclick={() => editor?.removePages()}
            ><Icon icon={mdiMinus} size="18" aria-hidden={true} />{$t('frameleaf_prints_design_remove_pages')}</Button
          >
        </div>
      {/if}
      <DesignSelected {editor} {photos} {unprintable} />
    </div>
    <aside class="pb-design-preview">
      <h2>{$t('frameleaf_prints_design_preview')}</h2>
      <span class="pb-wall is-large">
        <ProductPicture
          product={editor.product}
          variant={editor.variant}
          {country}
          side={editor.side}
          area={editor.area}
          {photos}
          calendar={editor.design.calendar}
          holidays={catalogue.holidays?.[editor.design.calendar?.region ?? '']}
          label={$t('frameleaf_prints_design_preview_label', { values: { product: editor.product.name } })}
        />
      </span>
      {#if !editor.variant.pictureId}
        <p class="pb-muted">{$t('frameleaf_prints_design_preview_flat')}</p>
      {:else if editor.side.areaId === 'back'}
        <p class="pb-muted">{$t('frameleaf_prints_design_preview_side_flat')}</p>
      {/if}
      <p class="pb-design-price">
        <span class="pb-price">{formatMoney(editor.variant.price, store.currency, $locale)}</span>
        <span class="pb-muted">{$t('frameleaf_prints_design_plus_delivery')}</span>
      </p>
      {#if project && status !== 'failed'}
        <PrintsSaveStatus {status} onRetry={() => void autosave?.retry()} />
      {/if}
    </aside>
  </div>
{/if}

{#if picking}
  <PrintsPhotoPicker
    title={$t('frameleaf_prints_choose_photos')}
    multiple
    onPick={(picked) => {
      pool = [...picked, ...pool.filter(({ id }) => picked.every((photo) => photo.id !== id))];
      const [first, ...rest] = picked.filter((photo) => mayDesign(photo)).map(({ id }) => id);
      if (first) {
        editor?.addPhoto(first);
      }
      if (rest.length > 0) {
        editor?.fill(rest);
      }
    }}
    onClose={() => (picking = false)}
  />
{/if}
