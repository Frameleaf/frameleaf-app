<script lang="ts">
  /**
   * Family feed (FL-861): newest-first stream of what other people in your household did —
   * new photos in shared albums and spaces, partner arrivals, comments, likes and emoji reactions.
   * Unknown `kind` values are skipped cleanly for forward compatibility.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import EmptyRow from '$lib/components/frameleaf/EmptyRow.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import ListSkeleton from '$lib/components/frameleaf/ListSkeleton.svelte';
  import { formatDateTime } from '$lib/frameleaf/date-format';
  import { feedAssetHref, feedTargetHref, feedUnseen, isKnownFeedKind } from '$lib/frameleaf/family-feed.svelte';
  import { locale } from '$lib/stores/preferences.store';
  import { getAssetMediaUrl } from '$lib/utils';
  import { AssetMediaSize, getFeed, markFeedSeen, type FeedItemDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiCommentTextOutline,
    mdiEmoticonHappyOutline,
    mdiHeartOutline,
    mdiImageMultipleOutline,
    mdiNewspaperVariantOutline,
    mdiRefresh,
  } from '@mdi/js';
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  const PAGE_SIZE = 30;
  const MAX_THUMBS = 6;

  let items = $state<FeedItemDto[]>([]);
  let nextCursor = $state<string | null>(null);
  let loading = $state(true);
  let loadingMore = $state(false);
  let loadFailed = $state(false);
  let mounted = true;

  const visibleItems = $derived(items.filter((item) => isKnownFeedKind(item.kind)));

  const markSeen = async (seenAt?: string) => {
    try {
      await markFeedSeen({ feedSeenDto: seenAt ? { seenAt } : {} });
      feedUnseen.clear();
    } catch {
      // non-fatal; user can retry or mark seen on next visit
    }
  };

  let feedGeneration = 0;

  const load = async () => {
    const generation = ++feedGeneration;
    loading = true;
    loadingMore = false;
    loadFailed = false;
    try {
      const page = await getFeed({ take: PAGE_SIZE });
      if (!mounted || generation !== feedGeneration) {
        return;
      }
      items = page?.items ?? [];
      nextCursor = page?.nextCursor ?? null;
      const newest = items[0]?.createdAt;
      void markSeen(newest);
    } catch {
      if (mounted && generation === feedGeneration) {
        loadFailed = true;
      }
    } finally {
      if (mounted && generation === feedGeneration) {
        loading = false;
      }
    }
  };

  const loadMore = async () => {
    if (!nextCursor || loadingMore || loading) {
      return;
    }
    const generation = feedGeneration;
    const cursor = nextCursor;
    loadingMore = true;
    try {
      const page = await getFeed({ before: cursor, take: PAGE_SIZE });
      if (!mounted || generation !== feedGeneration) {
        return;
      }
      const seen = new Set(items.map((item) => item.id));
      items = [...items, ...(page?.items ?? []).filter((item) => !seen.has(item.id))];
      nextCursor = page?.nextCursor ?? null;
    } catch {
      // leave existing items intact
    } finally {
      if (mounted && generation === feedGeneration) {
        loadingMore = false;
      }
    }
  };

  onMount(() => {
    void load();
    return () => {
      mounted = false;
    };
  });

  const relativeTime = (iso: string) => {
    const seconds = Math.round((new Date(iso).getTime() - Date.now()) / 1000);
    const abs = Math.abs(seconds);
    const rtf = new Intl.RelativeTimeFormat($locale || undefined, { numeric: 'auto' });
    if (abs < 60) {
      return rtf.format(seconds, 'second');
    }
    if (abs < 3600) {
      return rtf.format(Math.round(seconds / 60), 'minute');
    }
    if (abs < 86_400) {
      return rtf.format(Math.round(seconds / 3600), 'hour');
    }
    if (abs < 86_400 * 30) {
      return rtf.format(Math.round(seconds / 86_400), 'day');
    }
    return formatDateTime(iso, { dateStyle: 'medium', timeStyle: 'short' }, $locale || undefined);
  };

  const actorName = (item: FeedItemDto) => item.actor?.name ?? $t('frameleaf_feed_former_member');
  const placeName = (item: FeedItemDto) => item.space?.name ?? item.album?.name ?? '';

  const iconFor = (kind: string) => {
    switch (kind) {
      case 'comment': {
        return mdiCommentTextOutline;
      }
      case 'like': {
        return mdiHeartOutline;
      }
      case 'reaction': {
        return mdiEmoticonHappyOutline;
      }
      default: {
        return mdiImageMultipleOutline;
      }
    }
  };

  const headlineFor = (item: FeedItemDto) => {
    const actor = actorName(item);
    const target = placeName(item);
    switch (item.kind) {
      case 'assets_added': {
        return $t('frameleaf_feed_assets_added', { values: { actor, count: item.count, place: target } });
      }
      case 'partner_assets': {
        return $t('frameleaf_feed_partner_assets', { values: { actor, count: item.count } });
      }
      case 'comment': {
        return item.assetIds.length > 0
          ? $t('frameleaf_feed_comment_item', { values: { actor, place: target } })
          : $t('frameleaf_feed_comment_album', { values: { actor, place: target } });
      }
      case 'like': {
        return item.assetIds.length > 0
          ? $t('frameleaf_feed_like_item', { values: { actor, place: target } })
          : $t('frameleaf_feed_like_album', { values: { actor, place: target } });
      }
      case 'reaction': {
        const emoji = item.emoji ?? '❤️';
        return target
          ? $t('frameleaf_feed_reaction_place', { values: { actor, emoji, place: target } })
          : $t('frameleaf_feed_reaction_direct', { values: { actor, emoji } });
      }
      default: {
        return '';
      }
    }
  };
</script>

<div class="feed-page">
  <header class="head">
    <div>
      <h1>{$t('frameleaf_feed_title')}</h1>
      <p>{$t('frameleaf_feed_subtitle')}</p>
    </div>
    <Button disabled={loading} onclick={() => void load()}>
      <Icon icon={mdiRefresh} size="18" aria-hidden={true} />
      {$t('frameleaf_feed_refresh')}
    </Button>
  </header>

  {#if loading}
    <ListSkeleton rows={4} />
  {:else if loadFailed}
    <InlineError message={$t('frameleaf_feed_load_failed')} onRetry={() => void load()} />
  {:else if visibleItems.length === 0}
    <EmptyRow
      icon={mdiNewspaperVariantOutline}
      title={$t('frameleaf_feed_empty_title')}
      message={$t('frameleaf_feed_empty_body')}
    />
  {:else}
    <ol class="stream">
      {#each visibleItems as item (item.id)}
        {@const targetHref = feedTargetHref(item)}
        {@const shownIds = item.assetIds.slice(0, MAX_THUMBS)}
        {@const remaining = Math.max(0, item.count - shownIds.length)}
        <li class="card">
          <div class="card-head">
            <span class="kind-icon" aria-hidden="true">
              {#if item.kind === 'reaction' && item.emoji}
                <span class="reaction-badge">{item.emoji}</span>
              {:else}
                <Icon icon={iconFor(item.kind)} size="18" />
              {/if}
            </span>
            <div class="meta">
              <p class="headline">
                {headlineFor(item)}
                {#if targetHref && placeName(item)}
                  <a class="target-link" href={targetHref}
                    >{$t('frameleaf_feed_open_place', { values: { place: placeName(item) } })}</a
                  >
                {/if}
              </p>
              <time
                datetime={item.createdAt}
                title={formatDateTime(
                  item.createdAt,
                  { dateStyle: 'medium', timeStyle: 'short' },
                  $locale || undefined,
                )}
              >
                {relativeTime(item.createdAt)}
              </time>
            </div>
          </div>

          {#if item.kind === 'comment' && item.comment}
            <blockquote class="comment">{item.comment}</blockquote>
          {/if}

          {#if shownIds.length > 0}
            <div class="thumbs">
              {#each shownIds as assetId (assetId)}
                <a class="thumb" href={feedAssetHref(item, assetId)} aria-label={$t('frameleaf_feed_open_item')}>
                  <img
                    src={getAssetMediaUrl({ id: assetId, size: AssetMediaSize.Thumbnail })}
                    alt=""
                    loading="lazy"
                    draggable="false"
                  />
                </a>
              {/each}
              {#if remaining > 0}
                {#if targetHref}
                  <a class="more-thumb" href={targetHref}>
                    {$t('frameleaf_feed_more_items', { values: { count: remaining } })}
                  </a>
                {:else}
                  <span class="more-thumb">
                    {$t('frameleaf_feed_more_items', { values: { count: remaining } })}
                  </span>
                {/if}
              {/if}
            </div>
          {/if}
        </li>
      {/each}
    </ol>

    {#if nextCursor}
      <div class="pager">
        <Button disabled={loadingMore} onclick={() => void loadMore()}>
          {loadingMore ? $t('loading') : $t('frameleaf_feed_load_more')}
        </Button>
      </div>
    {/if}
  {/if}
</div>

<style>
  .feed-page {
    display: grid;
    gap: var(--fl-space-6);
    max-width: 880px;
    margin: 0 auto;
    padding: var(--fl-space-6);
    color: var(--fl-text);
  }
  .head {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    justify-content: space-between;
    gap: var(--fl-space-4);
  }
  h1 {
    margin: 0 0 var(--fl-space-1);
    font-size: var(--fl-font-display);
  }
  .head p {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
  }
  .stream {
    display: grid;
    gap: var(--fl-space-4);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .card {
    display: grid;
    gap: var(--fl-space-3);
    padding: var(--fl-space-4) var(--fl-space-5);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    background: var(--fl-panel);
  }
  .card-head {
    display: flex;
    align-items: flex-start;
    gap: var(--fl-space-3);
  }
  .kind-icon {
    display: grid;
    place-items: center;
    flex: none;
    width: 34px;
    height: 34px;
    border-radius: var(--fl-radius-control);
    background: var(--fl-accent-soft);
    color: var(--fl-accent);
  }
  .reaction-badge {
    font-size: 1rem;
    line-height: 1;
  }
  .meta {
    display: grid;
    gap: var(--fl-space-1);
    min-width: 0;
  }
  .headline {
    margin: 0;
    font-size: var(--fl-font-size);
    line-height: 1.4;
  }
  .target-link {
    margin-inline-start: var(--fl-space-2);
    color: var(--fl-accent);
    font-size: var(--fl-font-small);
    font-weight: 600;
    text-decoration: none;
  }
  .target-link:hover {
    text-decoration: underline;
  }
  time {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .comment {
    margin: 0;
    padding: var(--fl-space-2) var(--fl-space-3);
    border-inline-start: 3px solid var(--fl-border-strong, var(--fl-border));
    background: var(--fl-raised);
    border-radius: 0 var(--fl-radius-control) var(--fl-radius-control) 0;
    font-size: var(--fl-font-callout);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .thumbs {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(84px, 108px));
    gap: var(--fl-space-2);
  }
  .thumb,
  .more-thumb {
    display: grid;
    place-items: center;
    aspect-ratio: 1;
    overflow: hidden;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-raised);
    color: var(--fl-text);
    text-decoration: none;
  }
  .thumb img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .more-thumb {
    font-size: var(--fl-font-small);
    font-weight: 600;
    color: var(--fl-muted);
  }
  .thumb:focus-visible,
  .more-thumb:focus-visible,
  .target-link:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  .pager {
    display: flex;
    justify-content: center;
  }
  @media (max-width: 640px) {
    .feed-page {
      padding: var(--fl-space-4);
    }
  }
</style>
