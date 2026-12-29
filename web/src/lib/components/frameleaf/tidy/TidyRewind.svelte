<script lang="ts">
  /**
   * Tidy › Rewind (FL-971; approved mock `src/Tidy.jsx` `Rewind` and `PhotoStrip`, 2026-12-10). Every photo the
   * person took on today's date in earlier years, one at a time: Move to trash (Delete or Backspace), Keep (K),
   * Favourite (F), Undo (Z or Cmd/Ctrl+Z), and the arrows step without deciding. Each press is applied at once;
   * skipped photos come round again before the done screen, and Finish leaves the rest as they are. Trash keeps
   * everything 30 days and nothing is removed from a phone.
   */
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import EmptyState from '$lib/components/frameleaf/EmptyState.svelte';
  import SegmentedControl from '$lib/components/frameleaf/SegmentedControl.svelte';
  import TidyFailed from '$lib/components/frameleaf/tidy/TidyFailed.svelte';
  import {
    batches,
    localDate,
    rewindByYear,
    rewindDecide,
    rewindResume,
    rewindStart,
    rewindStep,
    rewindSummary,
    rewindUndo,
    sizeLabel,
    tidyLocale,
    type RewindDecision,
    type RewindRun,
  } from '$lib/frameleaf/tidy';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { serverConfigManager } from '$lib/managers/server-config-manager.svelte';
  import { Route } from '$lib/route';
  import { locale } from '$lib/stores/preferences.store';
  import { getAssetMediaUrl } from '$lib/utils';
  import { handleError } from '$lib/utils/handle-error';
  import {
    AssetMediaSize,
    decideTidyRewind,
    getTidyRewind,
    type TidyRewindDecision,
    type TidyRewindItemDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiCalendarTodayOutline,
    mdiCheck,
    mdiChevronLeft,
    mdiChevronRight,
    mdiHeart,
    mdiHeartOutline,
    mdiInformationOutline,
    mdiTrashCanOutline,
    mdiUndo,
  } from '@mdi/js';
  import { formatLuxon } from '$lib/frameleaf/date-format';
  import { DateTime } from 'luxon';
  import { tick } from 'svelte';
  import { t } from '$lib/frameleaf/american';

  type Action = RewindDecision | 'undo' | 'previous' | 'next';

  const date = localDate();
  let items = $state<TidyRewindItemDto[]>([]);
  let run = $state<RewindRun>(rewindStart());
  let loading = $state(true);
  let failed = $state(false);
  let said = $state('');
  let strip = $state<'photos' | 'years'>(page.url.searchParams.get('strip') === 'years' ? 'years' : 'photos');
  let stripElement = $state<HTMLElement>();
  /** Presses reach the server one after another, in the order they were made. */
  let queue: Promise<void> = Promise.resolve();

  const lang = $derived(tidyLocale($locale));
  const today = $derived(formatLuxon(DateTime.now().setLocale(lang ?? 'en'), { day: 'numeric', month: 'long' }));
  const summary = $derived(rewindSummary(run, items));
  const years = $derived(rewindByYear(run, items));
  const item = $derived(items[run.index]);
  const decision = $derived(item ? run.decided[item.id] : undefined);
  const live = $derived(!loading && !failed && items.length > 0);

  const load = async () => {
    loading = true;
    failed = false;
    try {
      const rewind = await getTidyRewind({ date });
      items = rewind.items;
      run = rewindResume(rewind.items);
    } catch {
      failed = true;
    } finally {
      loading = false;
    }
  };
  void load();

  const call = (assetIds: string[], what: RewindDecision | 'undo') =>
    decideTidyRewind({ tidyRewindDecideDto: { date, assetIds, decision: what as TidyRewindDecision } });

  const send = (work: () => Promise<unknown>) => {
    queue = queue
      .then(async () => {
        await work();
      })
      .catch(async (error) => {
        handleError(error, $t('tidy_rewind_save_failed'));
        // What the server holds is the truth; pick up from there.
        await load();
      });
  };

  const decide = (next: RewindDecision) => {
    const current = items[run.index];
    if (run.finished || !current) {
      return;
    }
    const before = run.decided[current.id];
    run = rewindDecide(run, next, items);
    if (before === next) {
      return;
    }
    send(async () => {
      if (before) {
        await call([current.id], 'undo');
      }
      await call([current.id], next);
    });
  };

  const undoLast = () => {
    const last = run.log.at(-1);
    if (!last) {
      return;
    }
    run = rewindUndo(run, items);
    send(() => call([last], 'undo'));
  };

  const undoAll = () => {
    const ids = Object.keys(run.decided);
    run = rewindStart();
    said = $t('tidy_rewind_undo_all_said');
    send(async () => {
      for (const batch of batches(ids)) {
        await call(batch, 'undo');
      }
    });
  };

  const act = (name: Action) => {
    said = '';
    switch (name) {
      case 'undo': {
        undoLast();
        break;
      }
      case 'previous': {
        run = rewindStep(run, -1, items);
        break;
      }
      case 'next': {
        run = rewindStep(run, 1, items);
        break;
      }
      default: {
        // with the trash off a move would delete for good, which Tidy never does
        if (name !== 'trash' || featureFlagsManager.value.trash) {
          decide(name);
        }
      }
    }
  };

  const jump = (index: number) => {
    said = '';
    run = { ...run, index };
  };

  const setStrip = (next: string) => {
    strip = next === 'years' ? 'years' : 'photos';
    const url = new URL(page.url.href);
    if (strip === 'years') {
      url.searchParams.set('strip', 'years');
    } else {
      url.searchParams.delete('strip');
    }
    history.replaceState(history.state, '', url);
  };

  const KEYS: Record<string, Action> = {
    k: 'keep',
    f: 'favourite',
    delete: 'trash',
    backspace: 'trash',
    arrowleft: 'previous',
    arrowright: 'next',
  };
  // K keep, F favourite, Delete or Backspace move to trash, arrows step, Z or Cmd+Z undo.
  const onKey = (event: KeyboardEvent) => {
    if (!live) {
      return;
    }
    const target = event.target as HTMLElement | null;
    if (target?.closest?.('input, textarea, select, [contenteditable]')) {
      return;
    }
    const key = event.key.toLowerCase();
    const name: Action | undefined =
      key === 'z' && !event.shiftKey ? 'undo' : event.metaKey || event.ctrlKey || event.altKey ? undefined : KEYS[key];
    if (!name || (run.finished && name !== 'undo')) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    act(name);
  };
  $effect(() => {
    addEventListener('keydown', onKey, { capture: true });
    return () => removeEventListener('keydown', onKey, { capture: true });
  });

  // Centre the current photo in the strip without moving the page itself.
  $effect(() => {
    void run.index;
    if (strip !== 'photos' || !stripElement) {
      return;
    }
    const element = stripElement;
    void tick().then(() => {
      const thumb = element.querySelector<HTMLElement>('[aria-current="true"]');
      if (!thumb || typeof element.scrollTo !== 'function') {
        return;
      }
      const offset =
        thumb.getBoundingClientRect().left -
        element.getBoundingClientRect().left -
        (element.clientWidth - thumb.offsetWidth) / 2;
      const reduce = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      element.scrollTo({ left: element.scrollLeft + offset, behavior: reduce ? 'auto' : 'smooth' });
    });
  });

  const DECIDED = {
    keep: { icon: mdiCheck, label: 'tidy_rewind_badge_kept' },
    favourite: { icon: mdiHeart, label: 'tidy_rewind_badge_favourite' },
    trash: { icon: mdiTrashCanOutline, label: 'tidy_rewind_badge_trash' },
  } as const;

  const thisYear = DateTime.now().year;
  const time = (value: string) =>
    formatLuxon(DateTime.fromISO(value, { zone: 'utc' }).setLocale(lang ?? 'en'), DateTime.TIME_SIMPLE);
  const caption = (photo: TidyRewindItemDto) =>
    [$t('tidy_years_ago', { values: { count: thisYear - photo.year } }), photo.city, time(photo.localDateTime)]
      .filter(Boolean)
      .join(' · ');
  const preview = (id: string) => getAssetMediaUrl({ id, size: AssetMediaSize.Preview });
  const thumb = (id: string) => getAssetMediaUrl({ id, size: AssetMediaSize.Thumbnail });
</script>

{#snippet back()}
  <a class="back" href={Route.tidy()}>
    <Icon icon={mdiChevronLeft} size="18" aria-hidden />
    {$t('tidy_title')}
  </a>
{/snippet}

{#snippet promise()}
  {#if featureFlagsManager.value.trash}
    {$t('tidy_trash_promise', { values: { days: serverConfigManager.value.trashDays } })}
  {/if}
{/snippet}

<div class="rewind fl2-page">
  <header class="head">
    {@render back()}
    <h1>{$headingName($t('tidy_rewind_title'))} <span>· {today}</span></h1>
    <span class="grow"></span>
    {#if live && !run.finished}
      <span class="progress" aria-live="polite">
        <strong>{$t('tidy_rewind_position', { values: { index: run.index + 1, total: summary.total } })}</strong>
        <small>{$t('tidy_rewind_done_count', { values: { count: summary.done } })}</small>
      </span>
      <Button onclick={() => (run = { ...run, finished: true })}>{$t('tidy_rewind_finish')}</Button>
    {/if}
  </header>

  {#if loading}
    <div
      class="loading"
      role="status"
      aria-busy="true"
      aria-label={$t('tidy_rewind_loading', { values: { date: today } })}
    >
      <span class="skeleton" style:height="420px"></span>
      <span class="skeleton" style:height="84px"></span>
      <p>{$t('tidy_rewind_loading', { values: { date: today } })}</p>
    </div>
  {:else if failed}
    <TidyFailed title={$t('tidy_failed_rewind')} onRetry={() => void load()} />
  {:else if items.length === 0}
    <EmptyState
      icon={mdiCalendarTodayOutline}
      title={$t('tidy_rewind_empty_title', { values: { date: today } })}
      message={$t('tidy_rewind_empty_body')}
      action={{ label: $t('tidy_back_to_tidy'), href: Route.tidy() }}
    />
  {:else if run.finished}
    {@const trashed = items.filter((photo) => run.decided[photo.id] === 'trash')}
    <section class="done" aria-labelledby="tidy-done-title">
      <span class="plate" aria-hidden="true"><Icon icon={mdiCheck} size="28" /></span>
      <h2 id="tidy-done-title">{$t('tidy_rewind_done_heading', { values: { date: today } })}</h2>
      <p>{$t('tidy_rewind_went_through', { values: { count: summary.total, years: years.length } })}</p>
      <dl class="stats">
        <div>
          <dt><Icon icon={mdiCheck} size="16" aria-hidden />{$t('tidy_rewind_stat_kept')}</dt>
          <dd>{summary.keep}</dd>
        </div>
        <div>
          <dt><Icon icon={mdiHeart} size="16" aria-hidden />{$t('tidy_rewind_stat_favourited')}</dt>
          <dd>{summary.favourite}</dd>
        </div>
        <div>
          <dt><Icon icon={mdiTrashCanOutline} size="16" aria-hidden />{$t('tidy_rewind_stat_trashed')}</dt>
          <dd>
            {summary.trash}
            {#if summary.trash > 0}<small>{sizeLabel(summary.bytes, lang)}</small>{/if}
          </dd>
        </div>
      </dl>
      {#if trashed.length > 0}
        <ul class="trashed" aria-label={$t('tidy_rewind_stat_trashed')}>
          {#each trashed as photo (photo.id)}
            <li>
              <img src={thumb(photo.id)} alt={[photo.year, photo.city].filter(Boolean).join(', ')} loading="lazy" />
              <span>{photo.year}</span>
            </li>
          {/each}
        </ul>
      {/if}
      <p class="promise">
        <Icon icon={mdiInformationOutline} size="16" aria-hidden />
        <span>{@render promise()}</span>
      </p>
      <div class="actions centred">
        <Button onclick={undoAll}>
          <Icon icon={mdiUndo} size="18" aria-hidden />
          {$t('tidy_rewind_undo_all')}
        </Button>
        {#if summary.trash > 0}
          <a class="button" href={Route.trash()}>{$t('tidy_open_trash')}</a>
        {/if}
        <Button variant="primary" onclick={() => void goto(Route.tidy())}>{$t('tidy_done')}</Button>
      </div>
      <p class="hint">{$t('tidy_rewind_press_z')}</p>
    </section>
  {:else if item}
    <div
      class="bar"
      role="progressbar"
      aria-label={$t('tidy_rewind_photos_done')}
      aria-valuemin={0}
      aria-valuemax={summary.total}
      aria-valuenow={summary.done}
    >
      <span style:width="{(summary.done / Math.max(1, summary.total)) * 100}%"></span>
    </div>
    {#if said}
      <p class="said" role="status">
        <Icon icon={mdiUndo} size="18" aria-hidden />
        <span>{said}</span>
      </p>
    {/if}
    <div class="stage">
      <button
        type="button"
        class="arrow"
        aria-label={$t('tidy_rewind_previous')}
        disabled={run.index === 0}
        onclick={() => act('previous')}
      >
        <Icon icon={mdiChevronLeft} size="28" aria-hidden />
      </button>
      <figure
        class:is-keep={decision === 'keep'}
        class:is-favourite={decision === 'favourite'}
        class:is-trash={decision === 'trash'}
      >
        {#key item.id}
          <img src={preview(item.id)} alt={[item.year, item.city].filter(Boolean).join(', ')} />
        {/key}
        <figcaption>
          <strong>{item.year}</strong>
          <span>{caption(item)}</span>
          {#if item.wasFavorite && !decision}
            <span class="badge is-already">
              <Icon icon={mdiHeart} size="14" aria-hidden />
              {$t('tidy_rewind_already_favourite')}
            </span>
          {/if}
          {#if decision}
            <span
              class="badge"
              class:is-keep={decision === 'keep'}
              class:is-favourite={decision === 'favourite'}
              class:is-trash={decision === 'trash'}
            >
              <Icon icon={DECIDED[decision].icon} size="14" aria-hidden />
              {$t(DECIDED[decision].label)}
            </span>
          {/if}
        </figcaption>
      </figure>
      <button
        type="button"
        class="arrow"
        aria-label={$t('tidy_rewind_next')}
        disabled={run.index === items.length - 1}
        onclick={() => act('next')}
      >
        <Icon icon={mdiChevronRight} size="28" aria-hidden />
      </button>
    </div>

    <div class="decide" role="group" aria-label={$t('tidy_rewind_decide')}>
      {#if featureFlagsManager.value.trash}
        <button type="button" class="is-trash" aria-keyshortcuts="Delete" onclick={() => act('trash')}>
          <Icon icon={mdiTrashCanOutline} size="20" aria-hidden />
          {$t('tidy_move_to_trash')}
          <kbd>{$t('tidy_key_delete')}</kbd>
        </button>
      {/if}
      <button type="button" class="is-keep" aria-keyshortcuts="K" onclick={() => act('keep')}>
        <Icon icon={mdiCheck} size="20" aria-hidden />
        {$t('tidy_rewind_keep')}
        <kbd>K</kbd>
      </button>
      <button type="button" class="is-favourite" aria-keyshortcuts="F" onclick={() => act('favourite')}>
        <Icon icon={mdiHeartOutline} size="20" aria-hidden />
        {$t('tidy_rewind_favourite')}
        <kbd>F</kbd>
      </button>
      <span class="sep" aria-hidden="true"></span>
      <button
        type="button"
        class="is-quiet"
        aria-keyshortcuts="Z Meta+Z Control+Z"
        disabled={run.log.length === 0}
        onclick={() => act('undo')}
      >
        <Icon icon={mdiUndo} size="20" aria-hidden />
        {$t('tidy_undo')}
        <kbd>Z</kbd>
      </button>
      <span class="keys">
        <kbd>←</kbd>
        <kbd>→</kbd>
        {$t('tidy_rewind_step_hint')}
      </span>
    </div>

    <section class="strip" aria-label={$t('tidy_rewind_strip')}>
      <div class="strip-head">
        <h2>{$headingName(strip === 'photos' ? $t('tidy_rewind_year_by_year') : $t('tidy_rewind_by_year'))}</h2>
        <SegmentedControl
          label={$t('tidy_rewind_strip_switch')}
          value={strip}
          options={[
            { value: 'photos', label: $t('tidy_rewind_strip_photos') },
            { value: 'years', label: $t('tidy_rewind_by_year') },
          ]}
          onChange={setStrip}
        />
      </div>
      {#if strip === 'photos'}
        <ol class="groups" bind:this={stripElement}>
          {#each years as group (group.year)}
            <li>
              <span class="group-year">{group.year}</span>
              <span class="thumbs">
                {#each items as photo, index (photo.id)}
                  {#if photo.year === group.year}
                    {@const chosen = run.decided[photo.id]}
                    <button
                      type="button"
                      class:is-keep={chosen === 'keep'}
                      class:is-favourite={chosen === 'favourite'}
                      class:is-trash={chosen === 'trash'}
                      aria-current={index === run.index ? 'true' : undefined}
                      aria-label={$t('tidy_rewind_strip_photo', {
                        values: { year: String(photo.year), index: index + 1 },
                      }) + (chosen ? `, ${$t(DECIDED[chosen].label)}` : '')}
                      onclick={() => jump(index)}
                    >
                      <img src={thumb(photo.id)} alt="" loading="lazy" />
                      {#if chosen}
                        <i><Icon icon={DECIDED[chosen].icon} size="12" aria-hidden /></i>
                      {/if}
                    </button>
                  {/if}
                {/each}
              </span>
            </li>
          {/each}
        </ol>
      {:else}
        <ol class="year-cards">
          {#each years as group (group.year)}
            <li>
              <button type="button" aria-current={group.current ? 'true' : undefined} onclick={() => jump(group.first)}>
                <img src={thumb(group.cover.id)} alt="" loading="lazy" />
                <strong>{group.year}</strong>
                <small>
                  {$t('tidy_rewind_year_card', {
                    values: { count: group.count, done: group.done, all: group.done === group.count ? 'yes' : 'no' },
                  })}
                </small>
                <span class="year-bar" aria-hidden="true">
                  <i style:width="{(group.done / group.count) * 100}%"></i>
                </span>
              </button>
            </li>
          {/each}
        </ol>
      {/if}
    </section>
    <p class="hint wide">{$t('tidy_rewind_only_yours_shown')} {@render promise()}</p>
  {/if}
</div>

<style>
  .rewind {
    --tidy-favourite: #ff7b8a; /* fl-tokens-allow: the favourite mark, as AssetTile's --fl-tile-favorite */
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: var(--fl-space-4);
    max-width: 1180px;
    margin: 0 auto;
    padding: var(--fl-space-6);
  }
  h1,
  h2,
  p {
    margin: 0;
  }
  .head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-3) var(--fl-space-4);
  }
  .head h1 {
    font-size: var(--fl-font-title);
  }
  .head h1 span {
    color: var(--fl-muted);
    font-weight: 400;
  }
  .grow {
    flex: 1;
  }
  .back {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-1);
    min-height: 32px;
    color: var(--fl-accent);
    font-size: var(--fl-font-callout);
    text-decoration: none;
  }
  .back:focus-visible,
  button:focus-visible,
  a:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: 2px;
  }
  a.button {
    text-decoration: none;
  }
  .progress {
    display: inline-flex;
    align-items: baseline;
    gap: var(--fl-space-2);
    font-variant-numeric: tabular-nums;
  }
  .progress small,
  .hint,
  .keys,
  .loading > p {
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    line-height: 1.5;
  }
  .hint.wide {
    text-align: center;
  }
  .loading {
    display: grid;
    gap: var(--fl-space-4);
  }
  .skeleton {
    display: block;
    border-radius: var(--fl-radius-card);
    background: linear-gradient(100deg, var(--fl-panel) 40%, var(--fl-raised) 50%, var(--fl-panel) 60%) 0 0 / 300% 100%;
    animation: tidy-shimmer 1.6s linear infinite;
  }
  @keyframes tidy-shimmer {
    to {
      background-position: -150% 0;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .skeleton {
      animation: none;
    }
  }
  .bar {
    height: 4px;
    overflow: hidden;
    background: var(--fl-border);
    border-radius: var(--fl-radius-pill);
  }
  .bar span {
    display: block;
    height: 100%;
    background: var(--fl-accent);
    border-radius: inherit;
    transition: width var(--fl-motion) var(--fl-ease);
  }
  .said {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    padding: var(--fl-space-3) var(--fl-space-4);
    font-size: var(--fl-font-callout);
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  .said > :global(svg) {
    flex: none;
    color: var(--fl-success);
  }
  .stage {
    display: grid;
    grid-template-columns: 48px minmax(0, 1fr) 48px;
    align-items: center;
    gap: var(--fl-space-3);
  }
  figure {
    position: relative;
    height: clamp(280px, 50vh, 540px);
    margin: 0;
    overflow: hidden;
    background: var(--fl-viewer-canvas);
    border: 2px solid transparent;
    border-radius: var(--fl-radius-card);
  }
  figure.is-keep {
    border-color: var(--fl-success);
  }
  figure.is-favourite {
    border-color: var(--tidy-favourite);
  }
  figure.is-trash {
    border-color: var(--fl-danger);
  }
  figure.is-trash img {
    opacity: 0.45;
  }
  figure img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: contain;
  }
  figcaption {
    position: absolute;
    bottom: var(--fl-space-4);
    left: var(--fl-space-4);
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-2) var(--fl-space-3);
    width: fit-content;
    max-width: calc(100% - var(--fl-space-8));
    padding: var(--fl-space-2) var(--fl-space-4);
    color: var(--fl-viewer-text);
    font-size: var(--fl-font-callout);
    background: color-mix(in srgb, var(--fl-viewer-canvas) 78%, transparent);
    border-radius: var(--fl-radius-pill);
    backdrop-filter: blur(12px);
  }
  figcaption strong {
    font-size: var(--fl-font-headline);
    font-variant-numeric: tabular-nums;
  }
  .badge {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-1);
    padding: var(--fl-space-half) var(--fl-space-2);
    font-weight: 600;
    background: rgb(255 255 255 / 15%);
    border-radius: var(--fl-radius-pill);
  }
  .badge.is-keep {
    color: var(--fl-success);
  }
  .badge.is-favourite,
  .badge.is-already > :global(svg) {
    color: var(--tidy-favourite);
  }
  .badge.is-trash {
    color: color-mix(in srgb, var(--fl-danger), white 30%);
  }
  .arrow {
    display: grid;
    place-items: center;
    width: 48px;
    height: 48px;
    color: var(--fl-text);
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: 50%;
    cursor: pointer;
  }
  .arrow:disabled {
    opacity: 0.35;
    cursor: default;
  }
  .decide {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: center;
    gap: var(--fl-space-3);
  }
  .decide button {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    min-height: 48px;
    padding: 0 var(--fl-space-4);
    color: var(--fl-text);
    font: inherit;
    font-weight: 600;
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-pill);
    cursor: pointer;
    transition:
      background var(--fl-motion-fast) var(--fl-ease),
      border-color var(--fl-motion-fast) var(--fl-ease);
  }
  .decide button:hover:not(:disabled) {
    background: var(--fl-raised);
    border-color: var(--fl-border-strong);
  }
  .decide button:disabled {
    opacity: 0.45;
    cursor: default;
  }
  .decide .is-keep {
    border-color: color-mix(in srgb, var(--fl-success) 55%, var(--fl-border));
  }
  .decide .is-keep > :global(svg) {
    color: var(--fl-success);
  }
  .decide .is-favourite > :global(svg) {
    color: var(--tidy-favourite);
  }
  .decide .is-trash > :global(svg) {
    color: var(--fl-danger);
  }
  .decide .is-quiet {
    font-weight: 400;
  }
  .sep {
    width: 1px;
    height: 28px;
    background: var(--fl-border);
  }
  .keys {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
  }
  kbd {
    min-width: 24px;
    padding: var(--fl-space-half) var(--fl-space-2);
    color: var(--fl-muted);
    font-family: inherit;
    font-size: var(--fl-font-small);
    font-weight: 600;
    line-height: 1.4;
    text-align: center;
    background: var(--fl-canvas);
    border: 1px solid var(--fl-border-strong);
    border-radius: var(--fl-radius-sm);
  }
  .strip {
    display: grid;
    gap: var(--fl-space-3);
    min-width: 0;
    padding: var(--fl-space-4);
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
  }
  .strip-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-3);
  }
  .strip-head h2 {
    color: var(--fl-muted);
    font-size: var(--fl-font-size);
    font-weight: 600;
  }
  .groups {
    display: flex;
    gap: var(--fl-space-5);
    margin: 0;
    padding: var(--fl-space-1) var(--fl-space-1) var(--fl-space-2);
    overflow-x: auto;
    list-style: none;
    scrollbar-width: thin;
  }
  .groups > li {
    display: grid;
    flex: none;
    gap: var(--fl-space-2);
  }
  .group-year {
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    font-weight: 600;
    font-variant-numeric: tabular-nums;
  }
  .thumbs {
    display: flex;
    gap: var(--fl-space-1);
  }
  .thumbs button {
    position: relative;
    width: 52px;
    height: 52px;
    min-height: 0;
    padding: 0;
    overflow: hidden;
    background: var(--fl-raised);
    border: 2px solid transparent;
    border-radius: var(--fl-radius-sm);
    cursor: pointer;
  }
  .thumbs img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .thumbs button[aria-current='true'] {
    border-color: var(--fl-accent);
    box-shadow: 0 0 0 2px var(--fl-accent-soft);
  }
  .thumbs button[class^='is-'] img {
    opacity: 0.5;
  }
  .thumbs i {
    position: absolute;
    right: 2px;
    bottom: 2px;
    display: grid;
    place-items: center;
    width: 18px;
    height: 18px;
    color: var(--fl-success);
    background: color-mix(in srgb, var(--fl-viewer-canvas) 78%, transparent);
    border-radius: 50%;
  }
  .thumbs .is-favourite i {
    color: var(--tidy-favourite);
  }
  .thumbs .is-trash i {
    color: color-mix(in srgb, var(--fl-danger), white 30%);
  }
  .year-cards {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(112px, 1fr));
    gap: var(--fl-space-3);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .year-cards button {
    display: grid;
    gap: var(--fl-space-1);
    width: 100%;
    padding: var(--fl-space-2);
    color: inherit;
    font: inherit;
    text-align: start;
    background: var(--fl-raised);
    border: 2px solid transparent;
    border-radius: var(--fl-radius-card);
    cursor: pointer;
  }
  .year-cards button[aria-current='true'] {
    border-color: var(--fl-accent);
  }
  .year-cards img {
    width: 100%;
    margin-bottom: var(--fl-space-1);
    aspect-ratio: 4 / 3;
    object-fit: cover;
    border-radius: var(--fl-radius-sm);
  }
  .year-cards strong {
    font-variant-numeric: tabular-nums;
  }
  .year-cards small {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .year-bar {
    display: block;
    height: 3px;
    margin-top: var(--fl-space-1);
    overflow: hidden;
    background: var(--fl-border);
    border-radius: var(--fl-radius-pill);
  }
  .year-bar i {
    display: block;
    height: 100%;
    background: var(--fl-accent);
  }
  .done {
    display: grid;
    justify-items: center;
    gap: var(--fl-space-4);
    width: 100%;
    max-width: 640px;
    margin: var(--fl-space-6) auto 0;
    padding: var(--fl-space-8) var(--fl-space-6);
    text-align: center;
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    box-sizing: border-box;
  }
  .plate {
    display: grid;
    place-items: center;
    width: 56px;
    height: 56px;
    color: var(--fl-accent);
    background: var(--fl-accent-soft);
    border-radius: var(--fl-radius-card);
  }
  .done h2 {
    font-size: var(--fl-font-title);
  }
  .done > p:not(.promise):not(.hint) {
    color: var(--fl-muted);
  }
  .stats {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: var(--fl-space-3);
    width: 100%;
    margin: var(--fl-space-2) 0;
  }
  .stats > div {
    display: grid;
    justify-items: center;
    gap: var(--fl-space-2);
    padding: var(--fl-space-4);
    background: var(--fl-raised);
    border-radius: var(--fl-radius-card);
  }
  .stats dt {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-1);
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
  }
  .stats dd {
    display: grid;
    justify-items: center;
    margin: 0;
    font-size: var(--fl-font-display);
    font-weight: 700;
    font-variant-numeric: tabular-nums;
    line-height: 1.1;
  }
  .stats dd small {
    margin-top: var(--fl-space-1);
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    font-weight: 400;
  }
  .trashed {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: var(--fl-space-2);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .trashed li {
    display: grid;
    justify-items: center;
    gap: var(--fl-space-1);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    font-variant-numeric: tabular-nums;
  }
  .trashed img {
    width: 56px;
    height: 56px;
    object-fit: cover;
    border-radius: var(--fl-radius-sm);
    opacity: 0.7;
  }
  .promise {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    text-align: start;
  }
  .promise > :global(svg) {
    flex: none;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-2) var(--fl-space-3);
  }
  .actions.centred {
    justify-content: center;
  }
  @media (max-width: 640px) {
    .rewind {
      padding: var(--fl-space-4);
    }
    .stage {
      grid-template-columns: minmax(0, 1fr);
    }
    .arrow,
    kbd,
    .keys,
    .sep {
      display: none;
    }
    .stats {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
