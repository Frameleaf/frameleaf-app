<script lang="ts">
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import '$lib/frameleaf/prints/prints.css';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import LockedUnlockDialog from '$lib/components/frameleaf/LockedUnlockDialog.svelte';
  import GridSkeleton from '$lib/components/frameleaf/GridSkeleton.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import PrintsCalendarOptions from '$lib/components/frameleaf/prints/PrintsCalendarOptions.svelte';
  import PrintsFlowHead from '$lib/components/frameleaf/prints/PrintsFlowHead.svelte';
  import PrintsMonthPage from '$lib/components/frameleaf/prints/PrintsMonthPage.svelte';
  import PrintsPhotoPicker from '$lib/components/frameleaf/prints/PrintsPhotoPicker.svelte';
  import PrintsSaveConflict from '$lib/components/frameleaf/prints/PrintsSaveConflict.svelte';
  import { type CalendarDocument, type PrintCatalogue, type PrintProject } from '$lib/frameleaf/prints/api';
  import { openDraft, saveDraft } from '$lib/frameleaf/prints/draft';
  import { swapMonthPhoto } from '$lib/frameleaf/prints/editors';
  import { guardUnsavedDraft } from '$lib/frameleaf/prints/leave-guard';
  import type { PrintPhoto } from '$lib/frameleaf/prints/photos';
  import { loadPhotosById } from '$lib/frameleaf/prints/pool';
  import { monthNames } from '$lib/frameleaf/prints/prints';
  import { ProjectAutosave, type AutosaveStatus } from '$lib/frameleaf/prints/project-autosave';
  import type { PrintsRoute } from '$lib/frameleaf/prints/route';
  import { locale } from '$lib/stores/preferences.store';
  import { Icon } from '@frameleaf/ui';
  import { mdiCartOutline, mdiChevronLeft, mdiChevronRight, mdiSwapHorizontal } from '@mdi/js';
  import { onDestroy, onMount } from 'svelte';
  import { MediaQuery } from 'svelte/reactivity';
  import { t } from '$lib/frameleaf/american';

  /**
   * The calendar editor (FL-1068, mock `CalendarEditor`): twelve real month pages filled by the server with the
   * best photo of each month, a month selected large with Swap photo, and the options. Saves itself as it goes.
   */
  let {
    catalogue,
    projectId,
    route,
    go,
    say,
    onAddToBasket,
    onEdited,
  }: {
    catalogue: PrintCatalogue;
    projectId: string;
    route: PrintsRoute;
    go: (route: PrintsRoute) => void;
    say: (text: string) => void;
    onAddToBasket: (project: PrintProject, quantity: number) => void;
    /** Called on every change the person makes (FL-2332: a changed draft is kept). */
    onEdited?: () => void;
  } = $props();

  const phone = new MediaQuery('max-width: 719.98px');

  let project = $state<PrintProject | null>(null);
  let calendar = $state<CalendarDocument | null>(null);
  let loading = $state(true);
  let failed = $state(false);
  let photos = $state(new Map<string, PrintPhoto>());
  let copies = $state(1);
  let status = $state<AutosaveStatus>('idle');
  let resolving = $state(false);
  let autosave: ProjectAutosave | undefined;
  let unlocking = $state(false);
  const askPin = () => (unlocking = true);

  const names = $derived(monthNames($locale));
  const selected = $derived(Math.max(0, Math.min(11, Number(route.month || 1) - 1 || 0)));
  const current = $derived(calendar?.months[selected]);
  const holidays = $derived(calendar ? (catalogue.holidays?.[calendar.region] ?? {}) : {});
  const monthLabel = (index: number) => {
    const entry = calendar?.months[index];
    return entry ? `${names[entry.month]} ${entry.year}` : '';
  };

  async function loadPhotos(next: CalendarDocument) {
    const ids = next.months.map((entry) => entry.photoId).filter((id): id is string => !!id);
    const found = await loadPhotosById(ids, photos);
    if (found.length > 0) {
      photos = new Map([...photos, ...found.map((photo) => [photo.id, photo] as const)]);
    }
  }

  function open(next: PrintProject) {
    project = next;
    calendar = next.calendar;
    if (next.calendar) {
      void loadPhotos(next.calendar);
    }
  }

  async function load() {
    loading = true;
    failed = false;
    try {
      const next = await openDraft(projectId);
      autosave?.dispose();
      autosave = new ProjectAutosave({
        revision: next.revision,
        save: (body) => saveDraft(projectId, body, askPin),
        load: () => openDraft(projectId, askPin),
        onSaved: (saved) => (project = saved),
        onStatus: (value) => (status = value),
      });
      status = 'idle';
      open(next);
    } catch {
      failed = true;
    } finally {
      loading = false;
    }
  }

  onMount(() => void load());
  onDestroy(() => autosave?.dispose());
  guardUnsavedDraft(() => autosave);

  function change(next: CalendarDocument) {
    calendar = next;
    autosave?.schedule({ title: project?.title ?? '', calendar: $state.snapshot(next) as CalendarDocument });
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
      say($t('frameleaf_prints_calendar_load_failed'));
    } finally {
      resolving = false;
    }
  }

  async function keepMine() {
    resolving = true;
    try {
      await autosave?.keepMine();
    } catch {
      say($t('frameleaf_prints_calendar_load_failed'));
    } finally {
      resolving = false;
    }
  }

  const goTo = (change: Partial<PrintsRoute>) => go({ ...route, view: 'calendar', project: projectId, ...change });
  function select(index: number, announce = false) {
    goTo({ month: String(index + 1), dialog: undefined });
    if (announce) {
      say(monthLabel(index));
    }
  }

  async function addToBasket() {
    await autosave?.flush();
    // The order is made from what is saved: a draft that can't be saved says so on the page instead.
    if (autosave?.unsaved) {
      return;
    }
    if (project && calendar) {
      onAddToBasket({ ...project, calendar: $state.snapshot(calendar) as CalendarDocument }, copies);
    }
  }
</script>

<LockedUnlockDialog bind:open={unlocking} onUnlocked={() => void autosave?.retry()} />

{#if loading && !calendar}
  <PrintsFlowHead
    back={() => go({ view: 'projects' })}
    backLabel={$t('frameleaf_prints_your_projects')}
    title={$t('frameleaf_prints_calendar_loading')}
  />
  <GridSkeleton tiles={12} minTile="140px" aspect="0.7" />
{:else if failed || !project || !calendar || !current}
  <PrintsFlowHead
    back={() => go({ view: 'projects' })}
    backLabel={$t('frameleaf_prints_your_projects')}
    title={$t('frameleaf_prints_calendar_title_fallback')}
  />
  <InlineError message={$t('frameleaf_prints_calendar_load_failed')} onRetry={load} />
{:else}
  <PrintsFlowHead
    back={() => go({ view: 'projects' })}
    backLabel={$t('frameleaf_prints_your_projects')}
    title={project.title}
  />
  {#if status === 'conflict'}
    <PrintsSaveConflict kind="calendar" busy={resolving} onLoadNewer={loadNewer} onKeepMine={keepMine} />
  {/if}
  <div class="pb-two">
    <div class="pb-main">
      {#if phone.current}
        <p class="pb-muted">{$t('frameleaf_prints_calendar_phone_note')}</p>
      {:else}
        <section class="pb-card" aria-label={monthLabel(selected)}>
          <div class="pb-section-head">
            <h2>
              {monthLabel(selected)}
              <small>
                {photos.get(current.photoId ?? '')?.name ?? ''}{#if current.borrowed}{photos.has(current.photoId ?? '')
                    ? ' · '
                    : ''}{$t('frameleaf_prints_calendar_borrowed_month')}{/if}
              </small>
            </h2>
            <div class="pb-row">
              <Button
                label={$t('frameleaf_prints_calendar_previous_month')}
                disabled={selected === 0}
                onclick={() => select(selected - 1, true)}
                ><Icon icon={mdiChevronLeft} size="18" aria-hidden={true} /></Button
              >
              <Button
                label={$t('frameleaf_prints_calendar_next_month')}
                disabled={selected === 11}
                onclick={() => select(selected + 1, true)}
                ><Icon icon={mdiChevronRight} size="18" aria-hidden={true} /></Button
              >
              <Button onclick={() => goTo({ month: String(selected + 1), dialog: 'swap' })}
                ><Icon icon={mdiSwapHorizontal} size="18" aria-hidden={true} />{$t(
                  'frameleaf_prints_book_swap_photo',
                )}</Button
              >
            </div>
          </div>
          <PrintsMonthPage
            entry={current}
            photo={photos.get(current.photoId ?? '')}
            weekStart={calendar.weekStart}
            {holidays}
          />
        </section>
      {/if}
      <section class="pb-section" aria-labelledby="pb-all-months">
        <div class="pb-section-head">
          <h2 id="pb-all-months">
            {$headingName($t('frameleaf_prints_calendar_all_months'))}
            <small>{$t('frameleaf_prints_calendar_all_months_text', { values: { year: calendar.year - 1 } })}</small>
          </h2>
        </div>
        <ol class="pb-months">
          {#each calendar.months as entry, index (`${entry.year}-${entry.month}`)}
            <li>
              {#if phone.current}
                <PrintsMonthPage
                  {entry}
                  photo={photos.get(entry.photoId ?? '')}
                  weekStart={calendar.weekStart}
                  {holidays}
                  small
                />
              {:else}
                <button
                  type="button"
                  aria-current={index === selected ? 'true' : undefined}
                  aria-label={monthLabel(index)}
                  onclick={() => select(index)}
                >
                  <PrintsMonthPage
                    {entry}
                    photo={photos.get(entry.photoId ?? '')}
                    weekStart={calendar.weekStart}
                    {holidays}
                    small
                  />
                </button>
              {/if}
            </li>
          {/each}
        </ol>
      </section>
    </div>
    <PrintsCalendarOptions
      {catalogue}
      {calendar}
      {copies}
      {status}
      onChange={change}
      onCopies={(value) => (copies = value)}
      onRetry={() => void autosave?.retry()}
    >
      {#if catalogue.sample}<p class="pb-muted">{$t('frameleaf_prints_sample_prices')}</p>{/if}
      <Button
        variant="primary"
        disabled={catalogue.calendarSizes.every((size) => size.id !== calendar?.sizeId)}
        onclick={addToBasket}
        ><Icon icon={mdiCartOutline} size="18" aria-hidden={true} />{$t('frameleaf_prints_add_to_basket')}</Button
      >
    </PrintsCalendarOptions>
  </div>
  {#if route.dialog === 'swap' && !phone.current}
    <PrintsPhotoPicker
      title={$t('frameleaf_prints_calendar_photo_for', { values: { month: names[current.month] } })}
      current={current.photoId}
      printable={catalogue}
      hint={$t('frameleaf_prints_calendar_swap_hint')}
      onPick={([photo]) => {
        if (photo && calendar) {
          photos = new Map(photos).set(photo.id, photo);
          change(swapMonthPhoto(calendar, selected, photo.id));
        }
      }}
      onClose={() => goTo({ dialog: undefined })}
    />
  {/if}
{/if}

<style>
  @media (max-width: 720px) {
    /* The phone's review: two months to a row, big enough to read. */
    .pb-months {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  }
</style>
