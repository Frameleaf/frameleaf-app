<script lang="ts">
  /**
   * Through the years (FL-1026): the approved mock's dialog (`ThroughTheYears` in the prototype's
   * `QuickWinsJanMar.jsx`, styles `quick-wins.css` `.qw-years*`). Pick a person, see the photo picked for
   * each year (each month while they are under 3) with the faces lined up, choose year labels and
   * music, and make the movie.
   *
   * The server picks the photos and builds the movie (`GET /studio/movies/through-the-years`, then
   * `POST /studio/movies`); it opens as an ordinary Studio project. Fewer than 8 periods shows the
   * mock's message instead of a count, and Make movie stays off.
   */
  import {
    AssetMediaSize,
    createStudioMovie,
    getMlCapabilities,
    getPeoplePicker,
    getStudioMovie,
    getStudioMovieYears,
    MediaOperationStatus,
    StudioMovieMood,
    StudioMovieMusicKind,
    StudioMovieTemplate,
    type PeoplePickerItemDto,
    type StudioMovieYearsDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiAlertCircleOutline, mdiInformationOutline, mdiMovieOpenPlayOutline } from '@mdi/js';
  import { onDestroy, untrack } from 'svelte';
  import { locale, t, type Translations } from 'svelte-i18n';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import FaceCrop from '$lib/components/frameleaf/people/FaceCrop.svelte';
  import { formatDate } from '$lib/frameleaf/date-format';
  import { getAssetMediaUrl, getPeopleThumbnailUrl } from '$lib/utils';
  import { getServerErrorMessage } from '$lib/utils/handle-error';

  let {
    open = $bindable(false),
    onOpenProject,
    onClosed,
  }: {
    open?: boolean;
    /** The movie is saved: open its Studio project. */
    onOpenProject: (projectId: string) => void;
    onClosed?: () => void;
  } = $props();

  const POLL_MS = 1500;
  /** The people offered: the list's own order puts favourites and named people first, then the most photos. */
  const PEOPLE_SHOWN = 24;

  let step = $state<'choose' | 'building' | 'failed'>('choose');
  let people = $state<PeoplePickerItemDto[] | null>(null);
  let peopleFailed = $state(false);
  let personId = $state<string | null>(null);
  let preview = $state<StudioMovieYearsDto | null>(null);
  let previewFailed = $state(false);
  let labels = $state(true);
  let music = $state(true);
  let canMakeMusic = $state(true);
  let starting = $state(false);
  let failure = $state('');
  let jobId: string | null = null;
  let poll: ReturnType<typeof setTimeout> | undefined;
  let previewRequest = 0;
  /** Raised whenever following stops or starts again, so a read still under way then changes nothing. */
  let following = 0;
  let gone = false;

  const stopPolling = () => {
    following++;
    clearTimeout(poll);
    poll = undefined;
  };
  onDestroy(() => {
    gone = true;
    stopPolling();
  });

  const person = $derived(people?.find((item) => item.id === personId) ?? null);
  const periods = $derived(preview?.periods ?? []);
  const few = $derived(!!preview && periods.length < preview.minimumPeriods);
  // The mock's sentence counts years; with months among the periods it says so, to stay true.
  const fewLead = $derived.by((): Translations => {
    const months = periods.filter((period) => period.monthly).length;
    if (months === 0) {
      return 'frameleaf_years_few_lead';
    }
    return months === periods.length ? 'frameleaf_years_few_lead_months' : 'frameleaf_years_few_lead_mixed';
  });
  const canStart = $derived(!starting && !!person && !!preview && !few);

  const periodLabel = (period: { key: string; monthly: boolean }) =>
    period.monthly
      ? formatDate(
          `${period.key}-01T00:00:00.000Z`,
          { month: 'short', year: 'numeric', timeZone: 'UTC' },
          $locale ?? undefined,
        )
      : period.key;

  const loadPreview = async (id: string) => {
    const request = ++previewRequest;
    preview = null;
    previewFailed = false;
    try {
      const next = await getStudioMovieYears({ personId: id });
      if (request === previewRequest) {
        preview = next;
      }
    } catch {
      if (request === previewRequest) {
        previewFailed = true;
      }
    }
  };

  const choosePerson = (id: string) => {
    if (id === personId && (preview || !previewFailed)) {
      return;
    }
    personId = id;
    void loadPreview(id);
  };

  const loadPeople = async () => {
    peopleFailed = false;
    try {
      const page = await getPeoplePicker({ size: PEOPLE_SHOWN });
      people = page.people.filter((item) => item.name.trim());
      const first = people.find((item) => item.id === personId) ?? people[0];
      if (first) {
        personId = first.id;
        void loadPreview(first.id);
      }
    } catch {
      people = [];
      peopleFailed = true;
    }
  };

  const loadCapabilities = async () => {
    try {
      const { studio } = await getMlCapabilities();
      canMakeMusic = studio.generationWorker === true;
    } catch {
      canMakeMusic = false;
    }
    if (!canMakeMusic) {
      music = false;
    }
  };

  // Every opening starts from the choices, unless a movie is still being made.
  $effect(() => {
    if (!open) {
      stopPolling();
      return;
    }
    untrack(() => {
      if (step === 'building' && jobId) {
        void follow(jobId);
        return;
      }
      step = 'choose';
      failure = '';
      void loadPeople();
      void loadCapabilities();
    });
  });

  const fail = (message?: string | null) => {
    failure = message?.trim() || $t('frameleaf_movie_failed');
    step = 'failed';
    jobId = null;
  };

  const follow = async (id: string) => {
    stopPolling();
    const current = following;
    try {
      const job = await getStudioMovie({ id });
      if (current !== following) {
        return;
      }
      if (job.status === MediaOperationStatus.Completed && job.result) {
        jobId = null;
        step = 'choose';
        open = false;
        onOpenProject(job.result.projectId);
        return;
      }
      if (job.status === MediaOperationStatus.Failed || job.status === MediaOperationStatus.Cancelled) {
        fail(job.error);
        return;
      }
    } catch {
      // A read that did not get through is tried again; the movie keeps going on the server.
    }
    if (current === following) {
      poll = setTimeout(() => void follow(id), POLL_MS);
    }
  };

  const start = async () => {
    if (!canStart || !person) {
      return;
    }
    starting = true;
    try {
      const queued = await createStudioMovie({
        studioMovieCreateDto: {
          personId: person.id,
          template: StudioMovieTemplate.ThroughTheYears,
          yearLabels: labels,
          ...(music && canMakeMusic && { music: StudioMovieMusicKind.Generated, mood: StudioMovieMood.Warm }),
          title: $t('frameleaf_years_title_of', { values: { name: person.name } }).slice(0, 80),
          sourceName: person.name.slice(0, 120),
        },
      });
      jobId = queued.id;
      step = 'building';
      // Closed meanwhile: opening it again follows the movie.
      if (open && !gone) {
        void follow(queued.id);
      }
    } catch (error) {
      fail(getServerErrorMessage(error));
    } finally {
      starting = false;
    }
  };

  const back = () => {
    step = 'choose';
    failure = '';
    if (personId) {
      void loadPreview(personId);
    }
  };
</script>

<Dialog bind:open title={$t('frameleaf_years_title')} closeLabel={$t('close')} size="wide" {onClosed}>
  {#if step === 'building'}
    <div class="building" role="status" aria-live="polite" data-testid="years-building">
      <progress aria-label={$t('frameleaf_movie_progress_label')}></progress>
      <b>{$t('frameleaf_movie_progress_label')}</b>
      <p class="muted">{$t('frameleaf_movie_progress_note')}</p>
    </div>
  {:else if step === 'failed'}
    <div class="failed" role="alert" data-testid="years-failed">
      <Icon icon={mdiAlertCircleOutline} size="20" aria-hidden={true} />
      <span>
        <b>{$t('frameleaf_movie_failed')}</b>
        {#if failure !== $t('frameleaf_movie_failed')}{failure}{/if}
      </span>
    </div>
  {:else}
    <div class="years" data-testid="through-the-years">
      <p class="hint">{$t('frameleaf_years_hint')}</p>
      {#if people === null}
        <p class="muted" role="status">{$t('frameleaf_years_loading')}</p>
      {:else if people.length === 0}
        <p class="muted" role="status">
          {peopleFailed ? $t('frameleaf_years_load_failed') : $t('frameleaf_years_no_people')}
        </p>
      {:else}
        <div class="people" role="radiogroup" aria-label={$t('frameleaf_years_who')}>
          {#each people as item (item.id)}
            <button
              type="button"
              role="radio"
              aria-checked={item.id === personId}
              class="person"
              class:is-on={item.id === personId}
              onclick={() => choosePerson(item.id)}
            >
              <img class="fl-squircle" src={getPeopleThumbnailUrl(item)} alt="" />
              {item.name}
            </button>
          {/each}
        </div>
        {#if previewFailed}
          <p class="muted" role="alert">{$t('frameleaf_years_load_failed')}</p>
        {:else if !preview || !person}
          <p class="muted" role="status">{$t('frameleaf_years_loading')}</p>
        {:else}
          {#if few}
            <div class="few" role="status">
              <Icon icon={mdiInformationOutline} size="20" aria-hidden={true} />
              <span>
                <b>{$t(fewLead, { values: { count: periods.length, name: person.name } })}</b>
                {$t('frameleaf_years_few_note', { values: { minimum: preview.minimumPeriods, name: person.name } })}
              </span>
            </div>
          {:else}
            <p class="count">
              {$t('frameleaf_years_count', {
                values: {
                  count: periods.length,
                  from: periodLabel(periods[0]),
                  to: periodLabel(periods.at(-1)!),
                  seconds: Math.round(preview.lengthSeconds),
                },
              })}
            </p>
          {/if}
          <ol class="grid" aria-label={$t('frameleaf_years_picked')}>
            {#each periods as period (period.key)}
              <li class:is-few={few}>
                <span class="frame">
                  <FaceCrop
                    src={getAssetMediaUrl({ id: period.assetId, size: AssetMediaSize.Thumbnail, edited: false })}
                    box={period.face}
                    size={112}
                  />
                  <span class="guide" aria-hidden="true"></span>
                </span>
                {#if labels}<b>{periodLabel(period)}</b>{/if}
                {#if period.monthly}<small>{$t('frameleaf_years_monthly')}</small>{/if}
              </li>
            {/each}
          </ol>
        {/if}
        <div class="options">
          <label class="check">
            <input type="checkbox" bind:checked={labels} />
            {$t('frameleaf_years_labels')}
          </label>
          <label class="check">
            <input type="checkbox" bind:checked={music} disabled={!canMakeMusic} />
            {$t('frameleaf_years_music')}
          </label>
        </div>
        {#if !canMakeMusic}
          <p class="muted small">{$t('frameleaf_years_music_unavailable')}</p>
        {/if}
      {/if}
    </div>
  {/if}
  {#snippet actions()}
    {#if step === 'building'}
      <Button onclick={() => (open = false)}>{$t('close')}</Button>
    {:else if step === 'failed'}
      <Button onclick={() => (open = false)}>{$t('cancel')}</Button>
      <Button variant="primary" onclick={back}>{$t('frameleaf_movie_back')}</Button>
    {:else}
      <Button onclick={() => (open = false)}>{$t('cancel')}</Button>
      <Button variant="primary" disabled={!canStart} onclick={() => void start()}>
        <Icon icon={mdiMovieOpenPlayOutline} size="18" aria-hidden={true} />
        {$t('frameleaf_movie_start')}
      </Button>
    {/if}
  {/snippet}
</Dialog>

<style>
  /* Prototype quick-wins.css `.qw-years*`. */
  .years {
    display: grid;
    gap: var(--fl-space-4);
  }
  .hint,
  .count,
  .muted {
    margin: 0;
  }
  .hint {
    color: var(--fl-muted);
    line-height: 1.5;
  }
  .count,
  .muted {
    color: var(--fl-muted);
  }
  .small {
    font-size: var(--fl-font-small);
  }
  .people {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
  }
  .person {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    min-height: 44px;
    padding: var(--fl-space-1) var(--fl-space-4) var(--fl-space-1) var(--fl-space-1);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-pill);
    background: transparent;
    color: var(--fl-text);
    font: inherit;
    cursor: pointer;
  }
  .person img {
    width: 34px;
    height: 34px;
    object-fit: cover;
  }
  .person.is-on {
    border-color: var(--fl-accent);
    background: var(--fl-accent-soft);
  }
  .few,
  .failed {
    display: flex;
    gap: var(--fl-space-3);
    padding: var(--fl-space-3) var(--fl-space-4);
    border-radius: var(--fl-radius-card);
    background: color-mix(in srgb, var(--fl-warning), transparent 86%);
    line-height: 1.5;
  }
  .few :global(svg),
  .failed :global(svg) {
    flex: none;
    margin-top: var(--fl-space-half);
    color: var(--fl-warning);
  }
  .failed {
    background: color-mix(in srgb, var(--fl-danger), transparent 88%);
  }
  .failed :global(svg) {
    color: var(--fl-danger);
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(104px, 1fr));
    gap: var(--fl-space-3);
    max-height: 360px;
    margin: 0;
    padding: 0;
    overflow-y: auto;
    list-style: none;
  }
  .grid li {
    display: grid;
    gap: var(--fl-space-1);
    justify-items: center;
    text-align: center;
  }
  .grid li.is-few {
    opacity: 0.6;
  }
  .grid b {
    font-size: var(--fl-font-small);
  }
  .grid small {
    color: var(--fl-muted);
    font-size: var(--fl-font-micro);
  }
  .frame {
    position: relative;
    width: 100%;
  }
  /* The crop fills its cell; the mock overrides the fixed size the same way. */
  .frame :global(.face-crop) {
    display: block;
    width: 100% !important;
    height: auto !important;
    aspect-ratio: 1;
  }
  .guide {
    position: absolute;
    inset: 22% 26% 30%;
    border: 1px dashed color-mix(in srgb, var(--fl-viewer-text), transparent 45%);
    border-radius: 50%;
    pointer-events: none;
  }
  .options {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2) var(--fl-space-6);
  }
  .check {
    display: inline-flex;
    flex-direction: row;
    align-items: center;
    gap: var(--fl-space-2);
    min-height: 40px;
  }
  .check input {
    width: auto;
    height: auto;
    margin: 0;
    accent-color: var(--fl-accent);
  }
  .building {
    display: grid;
    gap: var(--fl-space-3);
    padding: var(--fl-space-4) 0;
  }
  .building progress {
    width: 100%;
    height: 6px;
    accent-color: var(--fl-accent);
  }
</style>
