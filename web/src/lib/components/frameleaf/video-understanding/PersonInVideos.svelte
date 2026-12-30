<script lang="ts">
  /**
   * FL-1054 (prototype `PersonInVideos`): "In videos" on a person's page, under Categories and Notes
   * (owner decision 8). One card per video: the first moment they appear, two time chips then "+n"
   * (decision 6). The picture opens the video at the first time, a chip at its own; either way the
   * person is already chosen in the viewer.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import TimeChips from '$lib/components/frameleaf/video-understanding/TimeChips.svelte';
  import VideoFrame from '$lib/components/frameleaf/video-understanding/VideoFrame.svelte';
  import { formatMomentTime } from '$lib/frameleaf/enrichment';
  import { videoTitle, videoWhere } from '$lib/frameleaf/video-hit-details';
  import { CARD_TIME_CHIPS, openVideoAt } from '$lib/frameleaf/video-understanding.svelte';
  import { locale } from '$lib/stores/preferences.store';
  import { getPersonVideoAppearances, type PersonResponseDto, type PersonVideoDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiAlertCircleOutline, mdiPlay, mdiProgressClock, mdiRefresh, mdiVideoOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';

  type Props = { person: Pick<PersonResponseDto, 'id' | 'name'> };

  let { person }: Props = $props();

  const PAGE_SIZE = 12;

  let items = $state<PersonVideoDto[]>([]);
  let total = $state(0);
  let remaining = $state(0);
  let libraryVideoCount = $state(0);
  let hasNextPage = $state(false);
  let page = $state(0);
  let loading = $state(true);
  let failed = $state(false);
  let request = 0;

  const load = async (personId: string, next: number) => {
    const current = ++request;
    loading = true;
    failed = false;
    try {
      const result = await getPersonVideoAppearances({ id: personId, page: next, size: PAGE_SIZE });
      if (current !== request) {
        return;
      }
      items = next === 1 ? result.items : [...items, ...result.items];
      total = result.total;
      remaining = result.remaining;
      libraryVideoCount = result.libraryVideoCount;
      hasNextPage = result.hasNextPage;
      page = next;
    } catch {
      if (current === request) {
        failed = true;
      }
    } finally {
      if (current === request) {
        loading = false;
      }
    }
  };

  $effect(() => {
    const id = person.id;
    items = [];
    page = 0;
    void load(id, 1);
  });

  // more cards as the list's end comes into view
  let sentinel = $state<HTMLElement>();
  $effect(() => {
    const element = sentinel;
    if (!element || typeof IntersectionObserver === 'undefined') {
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting) && hasNextPage && !loading) {
        void load(person.id, page + 1);
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  });

  const name = $derived(person.name || $t('unnamed_person'));
  const open = (assetId: string, ms: number) => void openVideoAt(assetId, ms, person.id);
</script>

<section class="in-videos" aria-label={$t('frameleaf_video_person_in_videos_label', { values: { name } })}>
  <header>
    <h2>{$headingName($t('frameleaf_video_in_videos'))}</h2>
    {#if !failed && !(loading && page === 0) && total > 0}
      <small>{$t('frameleaf_video_videos_count', { values: { count: total } })}</small>
    {/if}
  </header>

  {#if remaining > 0 && !failed}
    <p class="banner" role="status">
      <Icon icon={mdiProgressClock} size="18" aria-hidden />
      <span>
        <strong>{$t('frameleaf_video_person_still_reading')}</strong>
        {$t('frameleaf_video_person_left', { values: { left: remaining, all: libraryVideoCount, name } })}
      </span>
    </p>
  {/if}

  {#if failed && items.length === 0}
    <div class="empty" role="alert">
      <Icon icon={mdiAlertCircleOutline} size="22" aria-hidden />
      <strong>{$t('frameleaf_video_person_failed', { values: { name } })}</strong>
      <p>{$t('frameleaf_video_person_failed_body')}</p>
      <Button onclick={() => void load(person.id, 1)}>
        <Icon icon={mdiRefresh} size="16" aria-hidden />
        {$t('frameleaf_video_try_again')}
      </Button>
    </div>
  {:else if loading && page === 0}
    <div class="cards" aria-busy="true" aria-label={$t('frameleaf_video_loading_videos')}>
      {#each [0, 1, 2] as index (index)}
        <div class="card is-loading">
          <span class="thumb"></span>
          <span class="skeleton"></span>
          <span class="skeleton short"></span>
        </div>
      {/each}
    </div>
  {:else if items.length > 0}
    <div class="cards">
      {#each items as item (item.assetId)}
        {@const first = item.appearances[0]?.startMs ?? 0}
        <article class="card">
          <button
            type="button"
            class="open"
            aria-label={$t('frameleaf_video_opens_at_label', {
              values: { name: videoTitle(item), time: formatMomentTime(first) },
            })}
            onclick={() => open(item.assetId, first)}
          >
            <span class="thumb">
              <VideoFrame assetId={item.assetId} ms={first + 1000} />
              <span class="badge start"><Icon icon={mdiPlay} size="14" aria-hidden />{formatMomentTime(first)}</span>
              <span class="badge length">{formatMomentTime(item.durationMs)}</span>
            </span>
            <span class="text">
              <strong>{videoTitle(item)}</strong>
              <small>{videoWhere(item, $locale)}</small>
            </span>
          </button>
          <div class="times">
            <small>{$t('frameleaf_video_person_appears_at', { values: { name } })}</small>
            <TimeChips
              times={item.appearances.map((appearance) => appearance.startMs)}
              max={CARD_TIME_CHIPS}
              opens
              onpick={(ms) => open(item.assetId, ms)}
            />
          </div>
        </article>
      {/each}
    </div>
    {#if hasNextPage}
      <div class="more" bind:this={sentinel}>
        <Button disabled={loading} onclick={() => void load(person.id, page + 1)}
          >{$t('frameleaf_video_show_more')}</Button
        >
      </div>
    {/if}
  {:else}
    <div class="empty">
      <Icon icon={mdiVideoOutline} size="22" aria-hidden />
      <strong>{$t('frameleaf_video_person_none', { values: { name } })}</strong>
      <p>{$t('frameleaf_video_person_none_body', { values: { name } })}</p>
    </div>
  {/if}
</section>

<style>
  .in-videos {
    display: grid;
    gap: var(--fl-space-4);
    margin: var(--fl-space-6) var(--fl-space-6) var(--fl-space-2);
    padding: var(--fl-space-5) var(--fl-space-6) var(--fl-space-6);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    background: var(--fl-panel);
    color: var(--fl-text);
  }
  header {
    display: flex;
    align-items: baseline;
    gap: var(--fl-space-3);
    min-height: 24px;
  }
  h2 {
    margin: 0;
    font-size: var(--fl-font-callout);
    font-weight: 600;
  }
  header small {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .cards {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
    gap: var(--fl-space-6);
  }
  .card {
    display: grid;
    align-content: start;
    gap: var(--fl-space-3);
    min-width: 0;
  }
  .open {
    display: grid;
    gap: var(--fl-space-3);
    padding: 0;
    border: 0;
    border-radius: var(--fl-radius-card);
    background: transparent;
    color: var(--fl-text);
    font: inherit;
    text-align: start;
    cursor: pointer;
  }
  .open:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  .thumb {
    position: relative;
    display: block;
    overflow: hidden;
    aspect-ratio: 16 / 9;
    border-radius: var(--fl-radius-card);
    background: var(--fl-raised);
  }
  .badge {
    position: absolute;
    bottom: var(--fl-space-2);
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-1);
    padding: 2px var(--fl-space-2); /* fl-tokens-allow: a tight label over the frame */
    border-radius: var(--fl-radius-xs);
    background: rgb(0 0 0 / 66%); /* fl-tokens-allow: sits over a photo, in either theme */
    color: #fff; /* fl-tokens-allow: sits over a photo, in either theme */
    font-size: var(--fl-font-small);
    font-variant-numeric: tabular-nums;
  }
  .badge.start {
    left: var(--fl-space-2);
  }
  .badge.length {
    right: var(--fl-space-2);
  }
  .text {
    display: grid;
    gap: var(--fl-space-half);
    min-width: 0;
  }
  .text strong {
    overflow: hidden;
    font-weight: 600;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .text small,
  .times small {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .times {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-2);
  }
  .skeleton {
    display: block;
    width: 70%;
    height: 12px;
    border-radius: var(--fl-radius-xs);
    background: var(--fl-raised);
  }
  .skeleton.short {
    width: 40%;
  }
  .card.is-loading .thumb {
    animation: pulse 1.4s ease-in-out infinite;
  }
  @keyframes pulse {
    50% {
      opacity: 0.5;
    }
  }
  .banner {
    display: flex;
    align-items: flex-start;
    gap: var(--fl-space-3);
    margin: 0;
    padding: var(--fl-space-3) var(--fl-space-4);
    border-radius: var(--fl-radius-card);
    background: var(--fl-raised);
    color: var(--fl-muted);
    line-height: 1.5;
  }
  .banner > :global(svg) {
    flex: none;
    margin-top: 2px; /* fl-tokens-allow: lines the icon up with the first line of text */
  }
  .banner strong {
    color: var(--fl-text);
    font-weight: 600;
  }
  .empty {
    display: grid;
    justify-items: center;
    gap: var(--fl-space-2);
    padding: var(--fl-space-8) var(--fl-space-4);
    color: var(--fl-muted);
    text-align: center;
  }
  .empty strong {
    color: var(--fl-text);
    font-size: var(--fl-font-callout);
  }
  .empty p {
    max-width: 440px;
    margin: 0;
    line-height: 1.5;
  }
  .more {
    display: flex;
    justify-content: center;
  }
  @media (max-width: 700px) {
    .in-videos {
      margin: var(--fl-space-4) var(--fl-space-4) var(--fl-space-2);
      padding: var(--fl-space-4);
    }
    .cards {
      grid-template-columns: minmax(0, 1fr);
      gap: var(--fl-space-4);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .card.is-loading .thumb {
      animation: none;
    }
  }
</style>
