<script lang="ts">
  import { look } from '$lib/frameleaf/look.svelte';
  /**
   * Family (FL-861 server, FL-875; prototype `Household.jsx` `FamilyFeed`, copy in the prototype's
   * `notes/household/README.md`): what the people you share with added, said and reacted to, newest first
   * and grouped by day. "You're all caught up" divides what is new since the last visit from what was
   * already seen. Opening the page marks it seen, which clears the badge in the rail.
   *
   * Kinds of item this client does not know are skipped. Locked and rule-hidden photos are never in the
   * feed: the server leaves them out.
   */
  import { goto } from '$app/navigation';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import FamilyFeedPost from '$lib/components/frameleaf/FamilyFeedPost.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import PersonPhoto from '$lib/components/frameleaf/PersonPhoto.svelte';
  import Skeleton from '$lib/components/frameleaf/Skeleton.svelte';
  import { formatDate } from '$lib/frameleaf/date-format';
  import { feedUnseen, isKnownFeedKind } from '$lib/frameleaf/family-feed.svelte';
  import { Route } from '$lib/route';
  import { locale } from '$lib/stores/preferences.store';
  import {
    getFeed,
    markFeedSeen,
    searchUsers,
    UserAvatarColor,
    type FeedItemDto,
    type UserResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiCheckCircleOutline, mdiHomeHeart, mdiLockOutline, mdiShareVariantOutline } from '@mdi/js';
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  const PAGE_SIZE = 30;
  const DAY_MS = 24 * 60 * 60 * 1000;

  let items = $state<FeedItemDto[]>([]);
  let nextCursor = $state<string | null>(null);
  /** Up to when the feed was seen before this visit; null on a first visit, when everything is new. */
  let seenAt = $state<string | null>(null);
  let accounts = $state<UserResponseDto[]>([]);
  let loading = $state(true);
  let loadingMore = $state(false);
  let loadFailed = $state(false);
  let filterId = $state('');
  let mounted = true;

  const markSeen = async (upTo?: string) => {
    try {
      await markFeedSeen({ feedSeenDto: upTo ? { seenAt: upTo } : {} });
      feedUnseen.clear();
    } catch {
      // the badge stays until the next visit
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
      seenAt = page?.seenAt ?? null;
      void markSeen(items[0]?.createdAt);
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
      const known = new Set(items.map((item) => item.id));
      items = [...items, ...(page?.items ?? []).filter((item) => !known.has(item.id))];
      nextCursor = page?.nextCursor ?? null;
    } catch {
      // what is shown stays; the button asks again
    } finally {
      if (mounted && generation === feedGeneration) {
        loadingMore = false;
      }
    }
  };

  onMount(() => {
    void load();
    // people's photos are extra: without them a person is drawn as their initial
    void searchUsers({})
      .then((users) => (accounts = users ?? []))
      .catch(() => {});
    return () => {
      mounted = false;
    };
  });

  /** Reads the next page as the end of the list nears the screen. */
  const nearEnd = (node: HTMLElement) => {
    if (typeof IntersectionObserver === 'undefined') {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          void loadMore();
        }
      },
      { rootMargin: '800px 0px' },
    );
    observer.observe(node);
    return { destroy: () => observer.disconnect() };
  };

  const posts = $derived(items.filter((item) => isKnownFeedKind(item.kind)));
  const isNew = (item: FeedItemDto) => !seenAt || new Date(item.createdAt).getTime() > new Date(seenAt).getTime();
  const newCount = $derived(posts.filter((item) => isNew(item)).length);

  /** Everyone with a post that is loaded, in the order they first appear. */
  const people = $derived.by(() => {
    const byId = new Map<string, { id: string; name: string }>();
    for (const item of posts) {
      if (item.actor && !byId.has(item.actor.id)) {
        byId.set(item.actor.id, item.actor);
      }
    }
    return [...byId.values()];
  });
  const asUser = (person: { id: string; name: string }): UserResponseDto =>
    accounts.find((user) => user.id === person.id) ?? {
      id: person.id,
      name: person.name,
      email: '',
      avatarColor: UserAvatarColor.Primary,
      profileImagePath: '',
      profileChangedAt: '',
    };

  const shown = $derived(filterId ? posts.filter((item) => item.actor?.id === filterId) : posts);
  /**
   * The divider is drawn once it is certain where the new posts end: an already seen post is loaded, or
   * there is nothing left to load.
   */
  const dividerKnown = $derived(!nextCursor || posts.some((item) => !isNew(item)));

  const startOfDay = (value: Date | string | number) => {
    const day = new Date(value);
    day.setHours(0, 0, 0, 0);
    return day.getTime();
  };
  const dayLabel = (value: string) => {
    const days = Math.round((startOfDay(Date.now()) - startOfDay(value)) / DAY_MS);
    if (days <= 1) {
      const text = new Intl.RelativeTimeFormat($locale || undefined, { numeric: 'auto' }).format(-days, 'day');
      return text.charAt(0).toLocaleUpperCase($locale || undefined) + text.slice(1);
    }
    return days < 7
      ? formatDate(new Date(value), { weekday: 'long' }, $locale)
      : formatDate(new Date(value), { weekday: 'long', day: 'numeric', month: 'long' }, $locale);
  };
  const byDay = (list: FeedItemDto[]) => {
    const days: { day: number; label: string; posts: FeedItemDto[] }[] = [];
    for (const item of list) {
      const day = startOfDay(item.createdAt);
      const last = days.at(-1);
      if (last?.day === day) {
        last.posts.push(item);
      } else {
        days.push({ day, label: dayLabel(item.createdAt), posts: [item] });
      }
    }
    return days;
  };
  const fresh = $derived(byDay(shown.filter((item) => isNew(item))));
  const older = $derived(byDay(shown.filter((item) => !isNew(item))));
</script>

<div class="feed-page fl2-feed">
  <header class="head">
    <div>
      <h1>{$t(look.isV2 ? 'frameleaf_look_name_feed' : 'frameleaf_feed_title')}</h1>
      <p>{$t('frameleaf_feed_subtitle')}</p>
    </div>
    {#if !loading && !loadFailed && newCount > 0 && seenAt}
      <span class="new-pill">{$t('frameleaf_feed_new_count', { values: { count: newCount } })}</span>
    {/if}
  </header>

  {#if loading}
    <div class="feed" role="status" aria-label={$t('frameleaf_feed_loading')}>
      {#each [0, 1] as index (index)}
        <div class="skeleton-post">
          <Skeleton variant="block" width="60%" height="2.75rem" />
          <Skeleton variant="block" height="16rem" />
        </div>
      {/each}
      <p class="quiet">{$t('frameleaf_feed_loading')}</p>
    </div>
  {:else if loadFailed}
    <InlineError message={$t('frameleaf_feed_load_failed')} onRetry={() => void load()} />
  {:else if posts.length === 0}
    <div class="empty">
      <span aria-hidden="true"><Icon icon={mdiHomeHeart} size="36" /></span>
      <strong>{$t('frameleaf_feed_empty_title')}</strong>
      <p>{$t('frameleaf_feed_empty_body')}</p>
      <Button variant="primary" onclick={() => void goto(Route.albums())}>
        <Icon icon={mdiShareVariantOutline} size="1.125em" aria-hidden />
        {$t('frameleaf_feed_empty_action')}
      </Button>
    </div>
  {:else}
    <div class="chips" role="group" aria-label={$t('frameleaf_feed_filter_label')}>
      <button type="button" class="chip is-text" aria-pressed={filterId === ''} onclick={() => (filterId = '')}>
        {$t('frameleaf_feed_filter_all')}
      </button>
      {#each people as person (person.id)}
        <button
          type="button"
          class="chip"
          aria-pressed={filterId === person.id}
          onclick={() => (filterId = filterId === person.id ? '' : person.id)}
        >
          <PersonPhoto user={asUser(person)} size="sm" />
          {person.name}
        </button>
      {/each}
    </div>

    <div class="feed">
      {#each fresh as day (day.day)}
        <section class="day" aria-label={day.label}>
          <h2>{day.label}</h2>
          {#each day.posts as item (item.id)}
            <FamilyFeedPost {item} {accounts} />
          {/each}
        </section>
      {/each}
      {#if dividerKnown}
        <div class="caught-up" role="note">
          <span aria-hidden="true"><Icon icon={mdiCheckCircleOutline} size="32" /></span>
          <strong>{$t('frameleaf_feed_caught_up')}</strong>
          {#if seenAt && older.length > 0}
            <p>
              {$t('frameleaf_feed_caught_up_body', {
                values: {
                  day: formatDate(new Date(seenAt), { weekday: 'long', day: 'numeric', month: 'long' }, $locale),
                },
              })}
            </p>
          {/if}
        </div>
      {/if}
      {#each older as day (day.day)}
        <section class="day" aria-label={day.label}>
          <h2>{day.label}</h2>
          {#each day.posts as item (item.id)}
            <FamilyFeedPost {item} {accounts} seen />
          {/each}
        </section>
      {/each}
      {#if nextCursor}
        <div class="pager" use:nearEnd>
          <Button disabled={loadingMore} onclick={() => void loadMore()}>
            {loadingMore ? $t('loading') : $t('frameleaf_feed_load_more')}
          </Button>
        </div>
      {/if}
      <p class="privacy">
        <Icon icon={mdiLockOutline} size="14" aria-hidden />
        {$t('frameleaf_feed_privacy')}
      </p>
    </div>
  {/if}
</div>

<style>
  /* Prototype `.hh-feed-page`: one readable column of posts. */
  .feed-page {
    max-width: 45rem;
    margin: 0 auto;
    padding: var(--fl-space-8) var(--fl-space-6) var(--fl-space-12);
    color: var(--fl-text);
  }
  .head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--fl-space-6);
    margin-bottom: var(--fl-space-6);
  }
  h1 {
    margin: 0 0 var(--fl-space-2);
    font-size: var(--fl-font-display);
  }
  .head p {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
  }
  .new-pill {
    padding: var(--fl-space-2) var(--fl-space-4);
    color: var(--fl-accent-text);
    font-size: var(--fl-font-small);
    font-weight: 600;
    white-space: nowrap;
    background: var(--fl-accent);
    border-radius: var(--fl-radius-pill);
  }

  .chips {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
  }
  .chip {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    min-height: 2.5rem;
    padding: var(--fl-space-1) var(--fl-space-4) var(--fl-space-1) var(--fl-space-1);
    color: var(--fl-text);
    font: inherit;
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-pill);
    cursor: pointer;
  }
  .chip.is-text {
    padding: var(--fl-space-1) var(--fl-space-4);
  }
  .chip:hover {
    background: var(--fl-raised);
  }
  .chip[aria-pressed='true'] {
    background: var(--fl-accent-soft);
    border-color: var(--fl-accent);
  }

  .feed {
    display: grid;
    gap: var(--fl-space-8);
    margin-top: var(--fl-space-8);
  }
  .day {
    display: grid;
    gap: var(--fl-space-5);
  }
  .day > h2 {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    font-weight: 600;
  }
  .skeleton-post {
    display: grid;
    gap: var(--fl-space-4);
    padding: var(--fl-space-5);
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
  }
  .quiet {
    margin: 0;
    color: var(--fl-muted);
    text-align: center;
  }

  .caught-up,
  .empty {
    display: grid;
    justify-items: center;
    gap: var(--fl-space-2);
    padding: var(--fl-space-6);
    text-align: center;
  }
  .caught-up {
    border-top: 1px solid var(--fl-border);
    border-bottom: 1px solid var(--fl-border);
  }
  .caught-up > span {
    color: var(--fl-accent);
  }
  .caught-up p,
  .empty p {
    max-width: 32rem;
    margin: 0;
    color: var(--fl-muted);
  }
  .empty {
    gap: var(--fl-space-3);
    margin-top: var(--fl-space-10);
    padding: var(--fl-space-12) var(--fl-space-6);
  }
  .empty > span {
    color: var(--fl-muted);
  }
  .empty p {
    margin-bottom: var(--fl-space-3);
  }
  .pager {
    display: flex;
    justify-content: center;
  }
  .privacy {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: var(--fl-space-2);
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    text-align: center;
  }
  @media (max-width: 767px) {
    .feed-page {
      padding: var(--fl-space-5) var(--fl-space-4) var(--fl-space-10);
    }
    .feed {
      gap: var(--fl-space-6);
      margin-top: var(--fl-space-4);
    }
  }
</style>
