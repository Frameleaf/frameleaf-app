<script lang="ts">
  /**
   * Tidy › one pile (FL-992 clutter lanes, FL-975 cleanup queues; approved mock `src/Tidy.jsx` `Lane`,
   * 2026-12-10): screenshots, receipts and documents, memes and downloads, blurry shots, large videos or similar
   * bursts. Nothing is selected on arrival; each tile toggles. Move to trash is the main button and Move to
   * Archive sits beside it; both act only on the selection and both can be undone here. Favourites, photos with
   * stars and Locked photos are never offered (the server leaves them out). Trash keeps everything 30 days and
   * nothing is removed from a phone.
   */
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import EmptyState from '$lib/components/frameleaf/EmptyState.svelte';
  import TidyFailed from '$lib/components/frameleaf/tidy/TidyFailed.svelte';
  import {
    batches,
    burstRuns,
    pileEmpty,
    pileFailed,
    pileLoading,
    pileName,
    pileNoun,
    pileWhat,
    reasonKey,
    sizeLabel,
    tidyLocale,
    TIDY_ICONS,
    type TidyLaneId,
  } from '$lib/frameleaf/tidy';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { serverConfigManager } from '$lib/managers/server-config-manager.svelte';
  import { Route } from '$lib/route';
  import { locale } from '$lib/stores/preferences.store';
  import { getAssetMediaUrl } from '$lib/utils';
  import { handleError } from '$lib/utils/handle-error';
  import {
    AssetMediaSize,
    AssetVisibility,
    getTidyLane,
    restoreTidyAssets,
    trashTidyAssets,
    updateAssets,
    type TidyLane as TidyLaneKey,
    type TidyLaneItemDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiArchiveOutline,
    mdiCheck,
    mdiCheckboxMultipleMarkedOutline,
    mdiCheckCircleOutline,
    mdiChevronLeft,
    mdiCloseBoxOutline,
    mdiImageSearchOutline,
    mdiShieldCheckOutline,
    mdiTrashCanOutline,
    mdiUndo,
  } from '@mdi/js';
  import { formatLuxon } from '$lib/frameleaf/date-format';
  import { DateTime } from 'luxon';
  import { t } from '$lib/frameleaf/american';

  let { lane }: { lane: TidyLaneId } = $props();

  /** The server pages up to 500 at a time. */
  const PAGE_SIZE = 200;

  let items = $state<TidyLaneItemDto[]>([]);
  let total = $state(0);
  let bytes = $state(0);
  let available = $state(true);
  let nextPage = $state<number | null>(null);
  let loading = $state(true);
  let failed = $state(false);
  let busy = $state(false);
  let loadingMore = $state(false);
  let selected = $state(new Set<string>());
  let moved = $state<{ to: 'trash' | 'archive'; ids: string[]; bytes: number }>();
  let undone = $state(false);
  let sentinel = $state<HTMLElement>();

  const lang = $derived(tidyLocale($locale));
  const size = (value: number) => sizeLabel(value, lang);
  const noun = (count: number) => $t(pileNoun(lane), { values: { count } });
  const name = $derived($t(pileName(lane)));
  const runs = $derived(lane === 'bursts' ? burstRuns(items) : new Map<string, number>());
  const picked = $derived(items.filter((item) => selected.has(item.id)));
  const pickedBytes = $derived(picked.reduce((sum, item) => sum + item.bytes, 0));
  const allPicked = $derived(items.length > 0 && items.every((item) => selected.has(item.id)));

  const load = async (quiet = false) => {
    if (!quiet) {
      loading = true;
    }
    failed = false;
    try {
      const result = await getTidyLane({ lane: lane as TidyLaneKey, page: 1, size: PAGE_SIZE });
      items = result.items;
      total = result.total;
      bytes = result.bytes;
      available = result.available;
      nextPage = result.nextPage;
      selected = new Set();
    } catch {
      failed = true;
    } finally {
      loading = false;
    }
  };
  void load();

  const more = async () => {
    if (!nextPage || loadingMore) {
      return;
    }
    loadingMore = true;
    try {
      const result = await getTidyLane({ lane: lane as TidyLaneKey, page: nextPage, size: PAGE_SIZE });
      const seen = new Set(items.map((item) => item.id));
      items = [...items, ...result.items.filter((item) => !seen.has(item.id))];
      nextPage = result.nextPage;
    } catch (error) {
      handleError(error, $t('tidy_failed_more'));
    } finally {
      loadingMore = false;
    }
  };

  // Load the next page as the end of the grid comes into view; "Show more" does the same by hand.
  $effect(() => {
    const element = sentinel;
    if (!element || !nextPage || typeof IntersectionObserver === 'undefined') {
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        void more();
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  });

  const toggle = (id: string) => {
    const next = new Set(selected);
    if (!next.delete(id)) {
      next.add(id);
    }
    selected = next;
  };
  const selectAll = () => {
    selected = allPicked ? new Set() : new Set(items.map((item) => item.id));
  };

  const setVisibility = async (ids: string[], visibility: AssetVisibility) => {
    for (const batch of batches(ids)) {
      await updateAssets({ assetBulkUpdateDto: { ids: batch, visibility } });
    }
  };

  const move = async (to: 'trash' | 'archive') => {
    const ids = picked.map((item) => item.id);
    if (ids.length === 0 || busy) {
      return;
    }
    busy = true;
    try {
      if (to === 'trash') {
        for (const batch of batches(ids)) {
          await trashTidyAssets({ tidyAssetIdsDto: { assetIds: batch } });
        }
      } else {
        await setVisibility(ids, AssetVisibility.Archive);
      }
      const gone = new Set(ids);
      moved = { to, ids, bytes: pickedBytes };
      items = items.filter((item) => !gone.has(item.id));
      total = Math.max(0, total - ids.length);
      bytes = Math.max(0, bytes - moved.bytes);
      selected = new Set();
      undone = false;
      // the pile pages by position, so what moved would make the next page skip as many; start it again
      if (nextPage) {
        await load(true);
      }
    } catch (error) {
      handleError(error, to === 'trash' ? $t('tidy_trash_failed') : $t('tidy_archive_failed'));
    } finally {
      busy = false;
    }
  };

  const undo = async () => {
    if (!moved || busy) {
      return;
    }
    busy = true;
    try {
      if (moved.to === 'trash') {
        for (const batch of batches(moved.ids)) {
          await restoreTidyAssets({ tidyAssetIdsDto: { assetIds: batch } });
        }
      } else {
        await setVisibility(moved.ids, AssetVisibility.Timeline);
      }
      moved = undefined;
      undone = true;
      await load(true);
    } catch (error) {
      handleError(error, $t('tidy_undo_failed'));
    } finally {
      busy = false;
    }
  };

  const length = (ms: number) => {
    const seconds = Math.round(ms / 1000);
    return seconds < 60
      ? $t('tidy_video_seconds', { values: { count: seconds } })
      : $t('tidy_video_minutes', { values: { count: Math.round(seconds / 60) } });
  };
  const reason = (item: TidyLaneItemDto) => {
    if (lane === 'videos') {
      return [item.durationMs === null ? '' : length(item.durationMs), size(item.bytes)].filter(Boolean).join(' · ');
    }
    const key = reasonKey(item.reason);
    return key ? $t(key) : '';
  };
  const day = (value: string) =>
    formatLuxon(DateTime.fromISO(value, { zone: 'utc' }).setLocale(lang ?? 'en'), DateTime.DATE_MED);
  const thumb = (id: string) => getAssetMediaUrl({ id, size: AssetMediaSize.Thumbnail });
</script>

<div class="lane fl2-page">
  <header class="head">
    <a class="back" href={Route.tidy()}>
      <Icon icon={mdiChevronLeft} size="18" aria-hidden />
      {$t('tidy_title')}
    </a>
    <div class="title">
      <span class="icon"><Icon icon={TIDY_ICONS[lane]} size="22" aria-hidden /></span>
      <div>
        <h1>{$headingName(name)}</h1>
        <p>{$t(pileWhat(lane))}</p>
      </div>
    </div>
  </header>

  {#if loading}
    <div class="loading" role="status" aria-busy="true" aria-label={$t(pileLoading(lane))}>
      <div class="grid">
        {#each Array.from({ length: 16 }, (_, n) => n) as n (n)}
          <span class="skeleton"></span>
        {/each}
      </div>
      <p>{$t(pileLoading(lane))}</p>
    </div>
  {:else if failed}
    <TidyFailed title={$t(pileFailed(lane))} onRetry={() => void load()} />
  {:else if !available}
    <EmptyState
      icon={mdiImageSearchOutline}
      title={$t('tidy_needs_visual_search')}
      message={$t('tidy_needs_visual_search_body')}
      action={{ label: $t('tidy_back_to_tidy'), href: Route.tidy() }}
    />
  {:else if total === 0 && !moved && !undone}
    <EmptyState
      icon={mdiCheckCircleOutline}
      title={$t(pileEmpty(lane))}
      message={$t('tidy_lane_empty_body')}
      action={{ label: $t('tidy_back_to_tidy'), href: Route.tidy() }}
    />
  {:else}
    {#if moved}
      <div class="after" role="status">
        <Icon icon={moved.to === 'trash' ? mdiTrashCanOutline : mdiArchiveOutline} size="22" aria-hidden />
        <div>
          <strong>
            {moved.to === 'trash'
              ? $t('tidy_lane_moved_trash', { values: { things: noun(moved.ids.length) } })
              : $t('tidy_lane_moved_archive', { values: { things: noun(moved.ids.length) } })}
          </strong>
          <p>
            {moved.to === 'trash'
              ? `${$t('tidy_lane_frees', { values: { size: size(moved.bytes) } })} ${$t('tidy_trash_promise', { values: { days: serverConfigManager.value.trashDays } })}`
              : $t('tidy_lane_archived_body')}
          </p>
        </div>
        <div class="actions">
          <Button disabled={busy} onclick={() => void undo()}>
            <Icon icon={mdiUndo} size="18" aria-hidden />
            {$t('tidy_undo')}
          </Button>
          {#if moved.to === 'trash'}
            <a class="button" href={Route.trash()}>{$t('tidy_open_trash')}</a>
          {:else}
            <a class="button" href={Route.archive()}>{$t('tidy_open_archive')}</a>
          {/if}
          <a class="button primary" href={Route.tidy()}>{$t('tidy_back_to_tidy')}</a>
        </div>
      </div>
    {/if}
    {#if undone}
      <p class="said" role="status">
        <Icon icon={mdiUndo} size="18" aria-hidden />
        <span>{$t('tidy_lane_put_back')}</span>
      </p>
    {/if}

    {#if items.length === 0}
      <EmptyState icon={mdiCheckCircleOutline} title={$t('tidy_lane_clear')} message={$t('tidy_lane_clear_body')} />
    {:else}
      <div class="tools">
        <span><strong>{noun(total)}</strong> · {size(bytes)}</span>
        <span class="grow"></span>
        <Button onclick={selectAll}>
          <Icon icon={allPicked ? mdiCloseBoxOutline : mdiCheckboxMultipleMarkedOutline} size="18" aria-hidden />
          {allPicked ? $t('tidy_clear_selection') : $t('tidy_select_all')}
        </Button>
      </div>
      <p class="note">
        <Icon icon={mdiShieldCheckOutline} size="16" aria-hidden />
        {$t('tidy_lane_never_offered')}
      </p>

      <ul class="grid" class:is-videos={lane === 'videos'}>
        {#each items as item (item.id)}
          {@const why = reason(item)}
          <li>
            <button
              type="button"
              class="tile"
              aria-pressed={selected.has(item.id)}
              aria-label={[item.originalFileName, day(item.localDateTime), size(item.bytes)].join(', ') +
                (why && lane !== 'videos' ? `. ${why}` : '')}
              title={why || undefined}
              onclick={() => toggle(item.id)}
            >
              <img class="art" src={thumb(item.id)} alt="" loading="lazy" />
              <span class="check" aria-hidden="true"><Icon icon={mdiCheck} size="16" /></span>
              {#if lane === 'videos'}
                <span class="chip">{why}</span>
              {:else if lane === 'bursts'}
                <span class="chip">{$t('tidy_burst_run', { values: { count: runs.get(item.id) ?? 1 } })}</span>
              {:else if lane === 'blurry' && why}
                <span class="chip">{why}</span>
              {/if}
            </button>
          </li>
        {/each}
      </ul>
      {#if nextPage}
        <div class="more" bind:this={sentinel}>
          <Button disabled={loadingMore} onclick={() => void more()}>{$t('tidy_show_more')}</Button>
        </div>
      {/if}

      <div class="bar" role="region" aria-label={$t('tidy_lane_what_next')}>
        <div class="bar-text">
          <strong>
            {picked.length > 0
              ? $t('tidy_lane_selected', { values: { count: picked.length, size: size(pickedBytes) } })
              : $t('tidy_lane_nothing_selected')}
          </strong>
          <small>
            {picked.length > 0 && featureFlagsManager.value.trash
              ? $t('tidy_trash_promise', { values: { days: serverConfigManager.value.trashDays } })
              : $t('tidy_lane_nothing_selected_hint')}
          </small>
        </div>
        <div class="actions">
          <Button disabled={busy || picked.length === 0} onclick={() => void move('archive')}>
            <Icon icon={mdiArchiveOutline} size="18" aria-hidden />
            {$t('tidy_move_to_archive')}
          </Button>
          <!-- with the trash off a move would delete for good, which Tidy never does: Archive only -->
          {#if featureFlagsManager.value.trash}
            <Button variant="primary" disabled={busy || picked.length === 0} onclick={() => void move('trash')}>
              <Icon icon={mdiTrashCanOutline} size="18" aria-hidden />
              {picked.length > 0
                ? $t('tidy_lane_move_count', { values: { count: picked.length, size: size(pickedBytes) } })
                : $t('tidy_move_to_trash')}
            </Button>
          {/if}
        </div>
      </div>
    {/if}
  {/if}
</div>

<style>
  .lane {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: var(--fl-space-4);
    max-width: 1180px;
    margin: 0 auto;
    padding: var(--fl-space-6);
  }
  h1,
  p {
    margin: 0;
  }
  .head {
    display: grid;
    gap: var(--fl-space-3);
  }
  .back {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-1);
    width: fit-content;
    min-height: 32px;
    color: var(--fl-accent);
    font-size: var(--fl-font-callout);
    text-decoration: none;
  }
  .back:focus-visible,
  a:focus-visible,
  .tile:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: 2px;
  }
  a.button {
    text-decoration: none;
  }
  .title {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
  }
  .title h1 {
    margin-bottom: var(--fl-space-1);
    font-size: var(--fl-font-title);
  }
  .title p {
    color: var(--fl-muted);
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
  .loading {
    display: grid;
    gap: var(--fl-space-4);
  }
  .loading > p,
  .note,
  .bar-text small,
  .after p {
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    line-height: 1.5;
  }
  .skeleton {
    display: block;
    aspect-ratio: 1;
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
  .after {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-3);
    padding: var(--fl-space-4);
    background: var(--fl-panel);
    border: 1px solid color-mix(in srgb, var(--fl-success) 40%, var(--fl-border));
    border-radius: var(--fl-radius-card);
  }
  .after > :global(svg) {
    flex: none;
    color: var(--fl-success);
  }
  .after > div:first-of-type {
    display: grid;
    flex: 1 1 280px;
    gap: var(--fl-space-1);
    min-width: 0;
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
  .tools {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-3);
    color: var(--fl-muted);
    font-variant-numeric: tabular-nums;
  }
  .tools strong {
    color: var(--fl-text);
  }
  .grow {
    flex: 1;
  }
  .note {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
  }
  .note > :global(svg) {
    flex: none;
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(128px, 1fr));
    gap: var(--fl-space-3);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .grid.is-videos {
    grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
  }
  .tile {
    position: relative;
    display: block;
    width: 100%;
    aspect-ratio: 1;
    padding: 0;
    overflow: hidden;
    background: var(--fl-raised);
    border: 0;
    border-radius: var(--fl-radius-card);
    outline: 2px solid transparent;
    outline-offset: 2px;
    cursor: pointer;
  }
  .grid.is-videos .tile {
    aspect-ratio: 16 / 10;
  }
  .art {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .tile[aria-pressed='true'] {
    outline-color: var(--fl-accent);
  }
  .tile[aria-pressed='true'] .art {
    opacity: 0.85;
  }
  .check {
    position: absolute;
    top: var(--fl-space-2);
    left: var(--fl-space-2);
    display: grid;
    place-items: center;
    width: 24px;
    height: 24px;
    color: transparent;
    background: rgb(0 0 0 / 30%);
    border: 2px solid white;
    border-radius: 50%;
  }
  .tile[aria-pressed='true'] .check {
    color: var(--fl-accent-text);
    background: var(--fl-accent);
    border-color: var(--fl-accent);
  }
  .chip {
    position: absolute;
    right: var(--fl-space-2);
    bottom: var(--fl-space-2);
    left: var(--fl-space-2);
    width: fit-content;
    max-width: calc(100% - var(--fl-space-4));
    padding: var(--fl-space-half) var(--fl-space-2);
    overflow: hidden;
    color: var(--fl-viewer-text);
    font-size: var(--fl-font-small);
    white-space: nowrap;
    text-overflow: ellipsis;
    background: color-mix(in srgb, var(--fl-viewer-canvas) 78%, transparent);
    border-radius: var(--fl-radius-pill);
  }
  .more {
    display: flex;
    justify-content: center;
  }
  .bar {
    position: sticky;
    bottom: var(--fl-space-4);
    z-index: 2;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-3) var(--fl-space-4);
    padding: var(--fl-space-4);
    background: var(--fl-raised);
    border: 1px solid var(--fl-border-strong);
    border-radius: var(--fl-radius-card);
    box-shadow: var(--fl-shadow-2);
  }
  .bar-text {
    display: grid;
    flex: 1 1 280px;
    gap: var(--fl-space-1);
    min-width: 0;
  }
  .bar-text strong {
    font-variant-numeric: tabular-nums;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-2) var(--fl-space-3);
  }
  @media (max-width: 640px) {
    .lane {
      padding: var(--fl-space-4);
    }
    .grid {
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: var(--fl-space-2);
    }
    .grid.is-videos {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
    .bar .actions,
    .bar .actions :global(button) {
      flex: 1 1 auto;
    }
  }
</style>
