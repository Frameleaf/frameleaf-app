<script lang="ts">
  /**
   * Tidy (FL-971, FL-975, FL-992; approved mock `src/Tidy.jsx` `Hub`, 2026-12-10): a few minutes a day. Freed so
   * far, today's Rewind, and the "Make room" piles with the space each could free. Duplicates is the existing
   * duplicate review; the rest open their lane. A pile with nothing in it is not shown. Nothing moves from here.
   */
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import EmptyState from '$lib/components/frameleaf/EmptyState.svelte';
  import TidyFailed from '$lib/components/frameleaf/tidy/TidyFailed.svelte';
  import { reviewGroupCount } from '$lib/frameleaf/duplicate-group-count';
  import {
    isTidyLane,
    localDate,
    pileName,
    pileWhat,
    sizeLabel,
    tidyLocale,
    TIDY_ICONS,
    TIDY_QUEUES,
    type TidyQueueId,
  } from '$lib/frameleaf/tidy';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { serverConfigManager } from '$lib/managers/server-config-manager.svelte';
  import { Route } from '$lib/route';
  import { locale } from '$lib/stores/preferences.store';
  import { getAssetMediaUrl } from '$lib/utils';
  import {
    AssetMediaSize,
    getDuplicateReviewSummary,
    getTidyLane,
    getTidyRewind,
    getTidySummary,
    type TidyLane,
    type TidyRewindItemDto,
    type TidySummaryDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiArchiveOutline,
    mdiCalendarTodayOutline,
    mdiCheckCircleOutline,
    mdiChevronRight,
    mdiHistory,
    mdiPlay,
    mdiShieldCheckOutline,
  } from '@mdi/js';
  import { formatLuxon } from '$lib/frameleaf/date-format';
  import { DateTime } from 'luxon';
  import { t } from '$lib/frameleaf/american';

  type Card = { id: TidyQueueId; count: number; bytes: number; available: boolean };

  const date = localDate();
  let summary = $state<TidySummaryDto>();
  let duplicates = $state<{ count: number; bytes: number }>();
  let art = $state<string[]>([]);
  let samples = $state<Partial<Record<TidyQueueId, string[]>>>({});
  let loading = $state(true);
  let failed = $state(false);

  const lang = $derived(tidyLocale($locale));
  const size = (bytes: number) => sizeLabel(bytes, lang);
  const count = (value: number) => value.toLocaleString(lang);
  const dayLabel = (days = 0) =>
    formatLuxon(
      DateTime.now()
        .plus({ days })
        .setLocale(lang ?? 'en'),
      { day: 'numeric', month: 'long' },
    );

  /** One photo from each of the first three years, as the mock's collage. */
  const pickArt = (items: TidyRewindItemDto[]) => {
    const picked: TidyRewindItemDto[] = [];
    for (const item of items) {
      if (picked.every(({ year }) => year !== item.year)) {
        picked.push(item);
      }
    }
    const rest = items.filter((item) => !picked.includes(item));
    return [...picked, ...rest].slice(0, 3).map((item) => item.id);
  };

  const cards = $derived<Card[]>(
    TIDY_QUEUES.flatMap((id): Card[] => {
      if (id === 'duplicates') {
        return duplicates && duplicates.count > 0 ? [{ id, ...duplicates, available: true }] : [];
      }
      const queue = summary?.queues.find(({ key }) => key === id);
      if (!queue || (queue.available && queue.count === 0)) {
        return [];
      }
      return [{ id, count: queue.count, bytes: queue.bytes, available: queue.available }];
    }),
  );
  const ready = $derived(cards.filter((card) => card.available));
  const together = $derived(ready.reduce((sum, card) => sum + card.bytes, 0));
  const rewind = $derived(summary?.rewind);
  const rewindDone = $derived(!!rewind && rewind.total > 0 && rewind.decided >= rewind.total);
  const empty = $derived(!!summary && (rewind?.total ?? 0) === 0 && ready.length === 0);

  /** A few photos for each pile's card; the cards stand without them. */
  const loadSamples = async () => {
    const lanes = ready.map((card) => card.id).filter((id) => isTidyLane(id));
    const results = await Promise.allSettled(lanes.map((lane) => getTidyLane({ lane: lane as TidyLane, size: 3 })));
    const next: Partial<Record<TidyQueueId, string[]>> = {};
    for (const [index, result] of results.entries()) {
      if (result.status === 'fulfilled') {
        next[lanes[index]] = result.value.items.slice(0, 3).map((item) => item.id);
      }
    }
    samples = next;
  };

  const load = async () => {
    loading = true;
    failed = false;
    try {
      const [main, review, day] = await Promise.allSettled([
        getTidySummary({ date }),
        getDuplicateReviewSummary(),
        getTidyRewind({ date }),
      ]);
      if (main.status === 'rejected') {
        throw main.reason;
      }
      summary = main.value;
      duplicates =
        review.status === 'fulfilled'
          ? { count: reviewGroupCount(review.value), bytes: review.value.bestBytes }
          : undefined;
      art = day.status === 'fulfilled' ? pickArt(day.value.items) : [];
    } catch {
      failed = true;
    } finally {
      loading = false;
    }
    if (!failed) {
      void loadSamples();
    }
  };
  void load();

  /**
   * Freed so far counts a photo from the moment Tidy moves it to trash: the server reports the space already gone
   * for good and the space still waiting in the trash apart, and the line under it says how much is still there.
   * Counting only what the trash had emptied read "0 MB" after the first move, for as long as the trash keeps it.
   */
  const freedBytes = $derived(summary ? summary.freed.bytes + summary.freed.inTrashBytes : 0);
  /** The day Tidy first moved something: a month alone read "since December" on the day it started. */
  const freedSince = (since: string) => {
    const when = DateTime.fromISO(since).setLocale(lang ?? 'en');
    return when.year === DateTime.now().year
      ? formatLuxon(when, { month: 'long', day: 'numeric' })
      : formatLuxon(when, { month: 'long', day: 'numeric', year: 'numeric' });
  };
  const thumb = (id: string) => getAssetMediaUrl({ id, size: AssetMediaSize.Thumbnail });
  const href = (id: TidyQueueId) =>
    id === 'duplicates' ? Route.physicalDeduplication() : Route.tidyLane({ lane: id });
</script>

{#snippet head(withFreed: boolean)}
  <header class="head fl2-head">
    <div>
      <h1 class="fl-type-display">{$headingName($t('tidy_title'))}</h1>
      {#if featureFlagsManager.value.trash}
        <p>{$t('tidy_lead', { values: { days: serverConfigManager.value.trashDays } })}</p>
      {/if}
    </div>
    {#if withFreed && summary}
      <div class="freed" role="group" aria-label={$t('tidy_freed_so_far')}>
        <span>{$t('tidy_freed_so_far')}</span>
        <strong>{size(freedBytes)}</strong>
        {#if summary.freed.since || summary.freed.inTrashBytes > 0}
          <small>
            {[
              summary.freed.since ? $t('tidy_freed_since', { values: { date: freedSince(summary.freed.since) } }) : '',
              summary.freed.inTrashBytes > 0
                ? $t('tidy_freed_in_trash', { values: { size: size(summary.freed.inTrashBytes) } })
                : '',
            ]
              .filter(Boolean)
              .join(' · ')}
          </small>
        {/if}
        <a href={Route.trash()}>{$t('tidy_open_trash')}</a>
      </div>
    {/if}
  </header>
{/snippet}

<div class="hub tidy-hub fl2-page">
  {#if loading && !summary}
    {@render head(false)}
    <div class="loading" role="status" aria-busy="true" aria-label={$t('tidy_hub_loading')}>
      <span class="skeleton" style:height="220px"></span>
      <div class="queues">
        {#each [0, 1, 2, 3, 4, 5] as n (n)}
          <span class="skeleton" style:height="148px"></span>
        {/each}
      </div>
      <p>{$t('tidy_hub_loading')}</p>
    </div>
  {:else if failed || !summary}
    {@render head(false)}
    <TidyFailed title={$t('tidy_failed_hub')} onRetry={() => void load()} />
  {:else if empty}
    {@render head(true)}
    <EmptyState
      icon={mdiCheckCircleOutline}
      title={$t('tidy_hub_empty_title')}
      message={$t('tidy_hub_empty_body', { values: { date: dayLabel() } })}
    />
  {:else}
    {@render head(true)}

    {#if rewind && rewind.total > 0}
      <section class="rewind" class:done={rewindDone} aria-labelledby="tidy-rewind-title">
        <div class="art" aria-hidden="true">
          {#each art as id (id)}
            <img src={thumb(id)} alt="" loading="lazy" />
          {/each}
        </div>
        <div class="rewind-text">
          <p class="overline">
            <Icon icon={mdiHistory} size="16" aria-hidden />
            {$t('tidy_rewind_today')}
          </p>
          {#if rewindDone}
            <h2 id="tidy-rewind-title">{$t('tidy_rewind_done_title')}</h2>
            <p>
              {$t('tidy_rewind_done_body', {
                values: {
                  kept: rewind.kept,
                  favourites: rewind.favourited,
                  trashed: rewind.trashed,
                  tomorrow: dayLabel(1),
                },
              })}
            </p>
          {:else}
            <h2 id="tidy-rewind-title">
              {$t('tidy_rewind_card_title', { values: { date: dayLabel(), count: rewind.years.length } })}
            </h2>
            <p>{$t('tidy_rewind_card_body', { values: { count: rewind.total } })}</p>
          {/if}
          <ul class="years" aria-label={$t('tidy_rewind_by_year')}>
            {#each rewind.years as year (year.year)}
              <li><strong>{year.year}</strong> <span>{count(year.count)}</span></li>
            {/each}
          </ul>
          <div class="actions">
            {#if rewindDone}
              <a class="button" href={Route.tidyRewind()}>
                <Icon icon={mdiHistory} size="18" aria-hidden />
                {$t('tidy_rewind_see_choices')}
              </a>
            {:else}
              <a class="button primary" href={Route.tidyRewind()}>
                <Icon icon={mdiPlay} size="18" aria-hidden />
                {$t('tidy_rewind_start')}
              </a>
            {/if}
            <span class="hint">{$t('tidy_rewind_only_yours')}</span>
          </div>
        </div>
      </section>
    {:else}
      <p class="no-rewind">
        <Icon icon={mdiCalendarTodayOutline} size="18" aria-hidden />
        <span>{$t('tidy_rewind_none_line', { values: { date: dayLabel() } })}</span>
      </p>
    {/if}

    {#if cards.length > 0}
      <section aria-labelledby="tidy-queues-title">
        <div class="section-head">
          <h2 id="tidy-queues-title">{$headingName($t('tidy_make_room'))}</h2>
          <p>{$t('tidy_make_room_body', { values: { size: size(together) } })}</p>
        </div>
        <div class="queues">
          {#each cards as card (card.id)}
            {@const name = $t(pileName(card.id))}
            {#snippet body()}
              <span class="queue-top">
                <span class="icon"><Icon icon={TIDY_ICONS[card.id]} size="22" aria-hidden /></span>
                <span class="thumbs" aria-hidden="true">
                  {#each samples[card.id] ?? [] as id (id)}
                    <span><img src={thumb(id)} alt="" loading="lazy" /></span>
                  {/each}
                </span>
              </span>
              <strong>{name}</strong>
              <small>{$t(pileWhat(card.id))}</small>
              <span class="queue-foot">
                {#if card.available}
                  <span>
                    {card.id === 'duplicates'
                      ? $t('frameleaf_dupes_alike_groups', { values: { count: card.count } })
                      : count(card.count)}
                    {#if card.bytes > 0}· {$t('tidy_could_free')} <b>{size(card.bytes)}</b>{/if}
                  </span>
                  <Icon icon={mdiChevronRight} size="18" aria-hidden />
                {:else}
                  <span>{$t('tidy_needs_visual_search')}</span>
                {/if}
              </span>
            {/snippet}
            {#if card.available}
              <a
                class="queue"
                href={href(card.id)}
                aria-label={card.id === 'duplicates' ? $t('tidy_duplicates_opens', { values: { name } }) : undefined}
              >
                {@render body()}
              </a>
            {:else}
              <div class="queue off">{@render body()}</div>
            {/if}
          {/each}
        </div>
      </section>
    {/if}

    <section class="foot-notes" aria-label={$t('tidy_good_to_know')}>
      <div>
        <Icon icon={mdiShieldCheckOutline} size="20" aria-hidden />
        <p><strong>{$t('tidy_never_offered_label')}</strong> {$t('tidy_never_offered_body')}</p>
      </div>
      <div>
        <Icon icon={mdiArchiveOutline} size="20" aria-hidden />
        <p><strong>{$t('tidy_rather_hide_label')}</strong> {$t('tidy_rather_hide_body')}</p>
        <a class="button" href={Route.tidyUp()}>{$t('tidy_open_tidy_up')}</a>
      </div>
    </section>
  {/if}
</div>

<style>
  .hub {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: var(--fl-space-6);
    max-width: 1180px;
    margin: 0 auto;
    padding: var(--fl-space-6);
    container-type: inline-size;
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
    justify-content: space-between;
    gap: var(--fl-space-6);
  }
  .head h1 {
    margin-bottom: var(--fl-space-2);
  }
  .head p {
    max-width: 62ch;
    color: var(--fl-muted);
    line-height: 1.5;
  }
  .freed {
    flex: none;
    display: grid;
    gap: var(--fl-space-1);
    justify-items: end;
    padding: var(--fl-space-4) var(--fl-space-5);
    text-align: end;
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
  }
  .freed > span,
  .freed small {
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
  }
  .freed strong {
    font-size: var(--fl-font-display);
    line-height: 1.1;
    font-variant-numeric: tabular-nums;
  }
  .freed a {
    margin-top: var(--fl-space-1);
    color: var(--fl-accent);
    font-size: var(--fl-font-callout);
  }
  .loading {
    display: grid;
    gap: var(--fl-space-4);
  }
  .loading > p,
  .hint,
  .section-head p {
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    line-height: 1.5;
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
  .rewind {
    display: grid;
    grid-template-columns: minmax(260px, 5fr) minmax(0, 7fr);
    overflow: hidden;
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
  }
  .art {
    display: grid;
    grid-template-columns: 2fr 1fr;
    grid-template-rows: 1fr 1fr;
    gap: var(--fl-space-half);
    min-height: 260px;
    background: var(--fl-raised);
  }
  .art img {
    width: 100%;
    height: 100%;
    min-height: 0;
    object-fit: cover;
  }
  .art img:first-child {
    grid-row: 1 / 3;
  }
  .rewind.done .art {
    opacity: 0.55;
  }
  .rewind-text {
    display: grid;
    align-content: center;
    gap: var(--fl-space-3);
    min-width: 0;
    padding: var(--fl-space-6);
  }
  .rewind-text h2 {
    font-size: var(--fl-font-title);
  }
  .rewind-text > p:not(.overline) {
    max-width: 56ch;
    color: var(--fl-muted);
    line-height: 1.5;
  }
  .overline {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    color: var(--fl-accent);
    font-size: var(--fl-font-callout);
    font-weight: 600;
  }
  .years {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
    margin: var(--fl-space-1) 0;
    padding: 0;
    list-style: none;
  }
  .years li {
    display: inline-flex;
    align-items: baseline;
    gap: var(--fl-space-2);
    padding: var(--fl-space-1) var(--fl-space-3);
    font-size: var(--fl-font-callout);
    font-variant-numeric: tabular-nums;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-pill);
  }
  .years span {
    color: var(--fl-muted);
  }
  a.button {
    text-decoration: none;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-2) var(--fl-space-3);
  }
  .no-rewind {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    padding: var(--fl-space-4);
    color: var(--fl-muted);
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
  }
  .no-rewind > :global(svg) {
    flex: none;
  }
  .section-head {
    margin-bottom: var(--fl-space-4);
  }
  .section-head h2 {
    margin-bottom: var(--fl-space-1);
    font-size: var(--fl-font-headline);
  }
  .queues {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
    gap: var(--fl-space-3);
  }
  .queue {
    display: grid;
    align-content: start;
    gap: var(--fl-space-2);
    padding: var(--fl-space-4);
    color: inherit;
    text-align: start;
    text-decoration: none;
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    transition:
      border-color var(--fl-motion-fast) var(--fl-ease),
      background var(--fl-motion-fast) var(--fl-ease);
  }
  a.queue:hover {
    background: var(--fl-raised);
    border-color: var(--fl-border-strong);
  }
  a.queue:focus-visible,
  .freed a:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: 2px;
  }
  .queue.off {
    opacity: 0.75;
  }
  .queue-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-3);
    margin-bottom: var(--fl-space-2);
  }
  .icon {
    display: grid;
    flex: none;
    place-items: center;
    width: 44px;
    height: 44px;
    color: var(--fl-accent);
    background: var(--fl-accent-soft);
    border-radius: var(--fl-radius-card);
  }
  .thumbs {
    display: inline-flex;
  }
  .thumbs > span {
    width: 44px;
    height: 44px;
    margin-inline-start: calc(var(--fl-space-2) * -1.25);
    overflow: hidden;
    background: var(--fl-raised);
    border: 2px solid var(--fl-panel);
    border-radius: var(--fl-radius-card);
  }
  .thumbs img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .queue > strong {
    font-size: var(--fl-font-headline);
  }
  .queue > small {
    min-height: 2.9em;
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    line-height: 1.45;
  }
  .queue-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-2);
    margin-top: var(--fl-space-2);
    padding-top: var(--fl-space-3);
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    font-variant-numeric: tabular-nums;
    border-top: 1px solid var(--fl-border);
  }
  .queue-foot b {
    color: var(--fl-text);
    font-weight: 600;
  }
  .foot-notes {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(320px, 100%), 1fr));
    gap: var(--fl-space-3);
  }
  .foot-notes > div {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-3);
    padding: var(--fl-space-4);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
  }
  .foot-notes > div > :global(svg) {
    flex: none;
    color: var(--fl-muted);
  }
  .foot-notes p {
    flex: 1 1 220px;
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    line-height: 1.5;
  }
  .foot-notes strong {
    color: var(--fl-text);
  }
  @container (max-width: 720px) {
    .rewind {
      grid-template-columns: minmax(0, 1fr);
    }
    .art {
      min-height: 200px;
    }
    .freed {
      justify-items: start;
      text-align: start;
    }
  }
  @media (max-width: 640px) {
    .hub {
      gap: var(--fl-space-4);
      padding: var(--fl-space-4);
    }
    .foot-notes {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
