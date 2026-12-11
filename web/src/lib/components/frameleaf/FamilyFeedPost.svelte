<script lang="ts">
  /**
   * One post in the family feed (FL-875; prototype `Household.jsx` `Post`): who did what, where and when,
   * a photo mosaic, the six reactions and the comments. Reactions and comments belong to the post's first
   * photo in its album or space, which is what the viewer shows for the same photo.
   *
   * ponytail: reactions and the comment count are read per post, and only once the post is near the screen.
   * A feed-wide count in the feed response is the upgrade if that proves chatty.
   */
  import AssetReactionsBar from '$lib/components/frameleaf/AssetReactionsBar.svelte';
  import PersonPhoto from '$lib/components/frameleaf/PersonPhoto.svelte';
  import { formatDateTime } from '$lib/frameleaf/date-format';
  import { feedAssetHref, feedTargetHref } from '$lib/frameleaf/family-feed.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { locale } from '$lib/stores/preferences.store';
  import { getAssetMediaUrl } from '$lib/utils';
  import { getServerErrorMessage, handleError } from '$lib/utils/handle-error';
  import {
    AssetMediaSize,
    createActivity,
    getActivities,
    getActivityStatistics,
    ReactionType,
    UserAvatarColor,
    type ActivityResponseDto,
    type FeedItemDto,
    type UserResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiAccountGroupOutline, mdiCommentOutline, mdiImageAlbum } from '@mdi/js';
  import { tick } from 'svelte';
  import { t } from 'svelte-i18n';

  const MAX_PHOTOS = 5;

  let {
    item,
    seen = false,
    accounts = [],
  }: {
    item: FeedItemDto;
    /** Already seen on an earlier visit: drawn a little quieter. */
    seen?: boolean;
    /** People this account can see, for their photos; anyone else is drawn as their initial. */
    accounts?: UserResponseDto[];
  } = $props();

  const asUser = (person: { id: string; name: string }): UserResponseDto =>
    accounts.find((user) => user.id === person.id) ?? {
      id: person.id,
      name: person.name,
      email: '',
      avatarColor: UserAvatarColor.Primary,
      profileImagePath: '',
      profileChangedAt: '',
    };

  const place = $derived(item.space ?? item.album);
  const placeHref = $derived(feedTargetHref(item));
  const actorName = $derived(item.actor?.name ?? $t('frameleaf_feed_former_member'));
  const photos = $derived(item.assetIds.slice(0, MAX_PHOTOS));
  const more = $derived(Math.max(0, item.count - photos.length));
  const cover = $derived(item.assetIds[0]);
  /** Comments live in an album or space, on the post's first photo. */
  const canComment = $derived(!!place && !!cover);

  const what = $derived.by(() => {
    switch (item.kind) {
      case 'assets_added': {
        return $t('frameleaf_feed_what_added', { values: { count: item.count } });
      }
      case 'partner_assets': {
        return $t('frameleaf_feed_what_partner', { values: { count: item.count } });
      }
      case 'comment': {
        return $t('frameleaf_feed_what_commented');
      }
      case 'like': {
        return $t('frameleaf_feed_what_liked');
      }
      default: {
        return $t('frameleaf_feed_what_reacted', { values: { emoji: item.emoji ?? '❤️' } });
      }
    }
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
    return formatDateTime(iso, { dateStyle: 'medium' }, $locale || undefined);
  };
  const exactTime = (iso: string) =>
    formatDateTime(iso, { dateStyle: 'medium', timeStyle: 'short' }, $locale || undefined);

  // ---- near the screen: only then are reactions and the comment count read ----
  let near = $state(false);
  const whenNear = (node: HTMLElement) => {
    if (typeof IntersectionObserver === 'undefined') {
      near = true;
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          near = true;
          observer.disconnect();
        }
      },
      { rootMargin: '600px 0px' },
    );
    observer.observe(node);
    return { destroy: () => observer.disconnect() };
  };

  // ---- comments ----
  let commentCount = $state(0);
  let comments = $state<ActivityResponseDto[]>();
  let open = $state(false);
  let commentsFailed = $state(false);
  let draft = $state('');
  let sending = $state(false);
  let field = $state<HTMLInputElement>();

  $effect(() => {
    if (!near || !canComment || !place || !cover) {
      return;
    }
    void getActivityStatistics({ albumId: place.id, assetId: cover })
      .then((statistics) => {
        if (comments === undefined && typeof statistics?.comments === 'number') {
          commentCount = statistics.comments;
        }
      })
      .catch(() => {
        // the count is extra: the post still opens its comments
      });
  });

  const readComments = async () => {
    if (!place || !cover) {
      return;
    }
    commentsFailed = false;
    try {
      const list = await getActivities({ albumId: place.id, assetId: cover, $type: ReactionType.Comment });
      comments = list ?? [];
      commentCount = comments.length;
    } catch {
      commentsFailed = true;
    }
  };

  const toggleComments = async () => {
    open = !open;
    if (!open) {
      return;
    }
    if (comments === undefined) {
      void readComments();
    }
    await tick();
    field?.focus();
  };

  const send = async () => {
    const comment = draft.trim();
    if (!comment || sending || !place || !cover) {
      return;
    }
    sending = true;
    try {
      const added = await createActivity({
        activityCreateDto: { albumId: place.id, assetId: cover, type: ReactionType.Comment, comment },
      });
      comments = [...(comments ?? []), added];
      commentCount = comments.length;
      draft = '';
    } catch (error) {
      handleError(error, getServerErrorMessage(error) ?? $t('frameleaf_feed_comment_failed'));
    } finally {
      sending = false;
    }
  };
</script>

<article class="post" class:is-seen={seen} use:whenNear>
  <header>
    {#if item.actor}
      <PersonPhoto user={asUser(item.actor)} size="lg" />
    {:else}
      <span class="mark" aria-hidden="true"><Icon icon={mdiAccountGroupOutline} size="22" /></span>
    {/if}
    <div>
      <p class="who"><strong>{actorName}</strong> <span>{what}</span></p>
      <small>
        {#if place}
          <Icon icon={item.space ? mdiAccountGroupOutline : mdiImageAlbum} size="13" aria-hidden />
          {#if placeHref}
            <a
              href={placeHref}
              aria-label={$t('frameleaf_feed_open_place', { values: { place: place.name } })}
              title={$t('frameleaf_feed_open_place', { values: { place: place.name } })}>{place.name}</a
            >
          {:else}
            {place.name}
          {/if}
          <span aria-hidden="true">·</span>
        {/if}
        <time datetime={item.createdAt} title={exactTime(item.createdAt)}>{relativeTime(item.createdAt)}</time>
      </small>
    </div>
  </header>

  {#if item.kind === 'comment' && item.comment}
    <blockquote>{item.comment}</blockquote>
  {/if}

  {#if photos.length > 0}
    <div class="mosaic" data-count={photos.length}>
      {#each photos as assetId, index (assetId)}
        <a href={feedAssetHref(item, assetId)} aria-label={$t('frameleaf_feed_open_item')}>
          <img
            src={getAssetMediaUrl({
              id: assetId,
              size: index === 0 ? AssetMediaSize.Preview : AssetMediaSize.Thumbnail,
            })}
            alt=""
            loading="lazy"
            decoding="async"
            draggable="false"
          />
          {#if index === photos.length - 1 && more > 0}
            <b>+{more.toLocaleString($locale || undefined)}</b>
          {/if}
        </a>
      {/each}
    </div>
  {/if}

  {#if cover}
    <footer>
      {#if near}
        <AssetReactionsBar assetId={cover} albumId={place?.id} />
      {:else}
        <span></span>
      {/if}
      {#if canComment}
        <button type="button" class="comment-count" aria-expanded={open} onclick={() => void toggleComments()}>
          <Icon icon={mdiCommentOutline} size="16" aria-hidden />
          {commentCount > 0
            ? $t('frameleaf_feed_comments', { values: { count: commentCount } })
            : $t('frameleaf_feed_comment_action')}
        </button>
      {/if}
    </footer>
  {/if}

  {#if open}
    <div class="comments">
      {#if commentsFailed}
        <p class="failed" role="alert">
          {$t('frameleaf_feed_comments_failed')}
          <button type="button" class="comment-count" onclick={() => void readComments()}>{$t('retry')}</button>
        </p>
      {/if}
      {#each comments ?? [] as comment (comment.id)}
        <div class="comment">
          <PersonPhoto user={comment.user} size="sm" />
          <p>
            <strong>{comment.user.name}</strong>
            {comment.comment}
            <small><time datetime={comment.createdAt}>{relativeTime(comment.createdAt)}</time></small>
          </p>
        </div>
      {/each}
      <form
        class="comment-input"
        onsubmit={(event) => {
          event.preventDefault();
          void send();
        }}
      >
        {#if authManager.authenticated}
          <PersonPhoto user={authManager.user} size="sm" />
        {/if}
        <input
          type="text"
          bind:this={field}
          bind:value={draft}
          disabled={sending}
          maxlength="2000"
          aria-label={$t('frameleaf_feed_comment_placeholder')}
          placeholder={$t('frameleaf_feed_comment_placeholder')}
        />
      </form>
    </div>
  {/if}
</article>

<style>
  .post {
    display: grid;
    gap: var(--fl-space-4);
    padding: var(--fl-space-5);
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
    /* a long feed stays light: a post far from the screen is not laid out or painted */
    content-visibility: auto;
    contain-intrinsic-size: auto 26rem;
  }
  .post.is-seen {
    opacity: 0.88;
  }
  header {
    display: flex;
    align-items: center;
    gap: var(--fl-space-4);
  }
  header > div {
    display: grid;
    flex: 1;
    gap: var(--fl-space-1);
    min-width: 0;
  }
  .who {
    margin: 0;
    overflow-wrap: anywhere;
  }
  .who span {
    font-weight: 400;
  }
  header small {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-2);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  header small a {
    color: inherit;
    text-decoration: none;
  }
  header small a:hover {
    text-decoration: underline;
  }
  .mark {
    display: grid;
    flex-shrink: 0;
    width: 2.75rem;
    height: 2.75rem;
    place-items: center;
    color: var(--fl-muted);
    background: var(--fl-raised);
    border-radius: var(--fl-radius);
  }
  blockquote {
    margin: 0;
    padding-inline-start: var(--fl-space-4);
    line-height: 1.5;
    overflow-wrap: anywhere;
    border-inline-start: 3px solid var(--fl-border);
  }

  /* The mosaic (prototype `.hh-mosaic`): one large photo and up to four beside it. */
  .mosaic {
    display: grid;
    gap: var(--fl-space-1);
    overflow: hidden;
    border-radius: var(--fl-radius);
  }
  .mosaic a {
    position: relative;
    display: block;
    min-height: 0;
  }
  .mosaic img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
    background: var(--fl-raised);
  }
  .mosaic b {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    color: white;
    font-size: var(--fl-font-title);
    font-weight: 600;
    background: rgb(0 0 0 / 50%);
  }
  .mosaic[data-count='1'] {
    grid-template-rows: 300px;
  }
  .mosaic[data-count='2'] {
    grid-template-columns: 1fr 1fr;
    grid-template-rows: 240px;
  }
  .mosaic[data-count='3'] {
    grid-template-columns: 2fr 1fr;
    grid-template-rows: 130px 130px;
  }
  .mosaic[data-count='4'],
  .mosaic[data-count='5'] {
    grid-template-columns: 2fr 1fr 1fr;
    grid-template-rows: 150px 150px;
  }
  .mosaic[data-count='3'] a:first-child,
  .mosaic[data-count='4'] a:first-child,
  .mosaic[data-count='5'] a:first-child {
    grid-row: span 2;
  }
  .mosaic[data-count='4'] a:last-child {
    grid-column: span 2;
  }

  footer {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--fl-space-3);
  }
  .comment-count {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    min-height: 2.25rem;
    padding: 0 var(--fl-space-2);
    color: var(--fl-muted);
    font: inherit;
    font-size: var(--fl-font-small);
    background: none;
    border: 0;
    border-radius: var(--fl-radius-pill);
    cursor: pointer;
  }
  .comment-count:hover {
    color: var(--fl-text);
  }
  .comments {
    display: grid;
    gap: var(--fl-space-4);
    padding-top: var(--fl-space-4);
    border-top: 1px solid var(--fl-border);
  }
  .comment {
    display: flex;
    align-items: flex-start;
    gap: var(--fl-space-3);
  }
  .comment p {
    margin: 0;
    line-height: 1.5;
    overflow-wrap: anywhere;
  }
  .comment small {
    display: block;
    color: var(--fl-muted);
    font-size: var(--fl-font-micro);
  }
  .failed {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-2);
    margin: 0;
    color: var(--fl-danger);
  }
  .comment-input {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
  }
  .comment-input input {
    flex: 1;
    min-width: 0;
    min-height: 2.5rem;
    padding: 0 var(--fl-space-4);
    color: var(--fl-text);
    font: inherit;
    background: var(--fl-raised);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-pill);
  }
  @media (max-width: 767px) {
    .post {
      gap: var(--fl-space-3);
      padding: var(--fl-space-4);
    }
    .mosaic[data-count='4'],
    .mosaic[data-count='5'] {
      grid-template-rows: 110px 110px;
    }
    .mosaic[data-count='1'] {
      grid-template-rows: 220px;
    }
  }
</style>
