<script lang="ts">
  /**
   * The viewer's Sharing panel (viewer rewrite, design section 2; prototype `ViewerSharing.jsx`): who can
   * see the item, one Share action, and the reactions and comments of the place the viewer was opened
   * from. It sits in the same card (or phone sheet) as Information; the viewer draws the frame.
   *
   * Data: `GET /assets/:id/sharing` (read by the viewer, which also needs it for the badge), the emoji
   * reactions endpoints with the place's album id, and the album's own likes and comments through
   * `activityManager`. Nothing from one audience is shown to another: every section is for one place.
   */
  import { REACTION_EMOJI, type ReactionEmoji } from '$lib/frameleaf/family-feed.svelte';
  import { isNewActivity, isPrivateItem, sharingHere } from '$lib/frameleaf/viewer/viewer-sharing';
  import { activityManager } from '$lib/managers/activity-manager.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { Route } from '$lib/route';
  import { handleError } from '$lib/utils/handle-error';
  import {
    AlbumUserRole,
    AssetSharingPlaceKind,
    AssetVisibility,
    deleteAssetReaction,
    getAssetReactions,
    ReactionType,
    upsertAssetReaction,
    type ActivityResponseDto,
    type AlbumResponseDto,
    type AssetReactionResponseDto,
    type AssetResponseDto,
    type AssetSharingResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAccountArrowRightOutline,
    mdiAccountGroupOutline,
    mdiAccountHeartOutline,
    mdiAccountOutline,
    mdiArrowUp,
    mdiChevronRight,
    mdiDeleteOutline,
    mdiEmoticonPlusOutline,
    mdiImageMultipleOutline,
    mdiLinkVariant,
    mdiLockOutline,
    mdiShareVariantOutline,
  } from '@mdi/js';
  import type { Snippet } from 'svelte';
  import { t } from 'svelte-i18n';

  interface Props {
    asset: AssetResponseDto;
    /** The album or space the viewer was opened from. */
    album?: AlbumResponseDto;
    /** Where the item is shared: `undefined` while it loads, `null` when it could not be read. */
    sharing: AssetSharingResponseDto | null | undefined;
    /** The latest activity seen here when the panel opened; what came after is marked new. */
    seenBefore?: string | null;
    /** The existing share flow; left out where sharing is not allowed. */
    onShare?: () => void;
    /** A caller's own conversation for the item (a shared space), shown in the comments area. */
    activityPanel?: Snippet<[AssetResponseDto, () => void, string | null | undefined]>;
    /** A reaction or comment was added or removed here, so the viewer can refresh its badge. */
    onActivity?: () => void;
  }

  let { asset, album, sharing, seenBefore, onShare, activityPanel, onActivity }: Props = $props();

  const userId = $derived(authManager.authenticated ? authManager.user.id : '');
  const locked = $derived(asset.visibility === AssetVisibility.Locked);
  const here = $derived(sharing ? sharingHere(sharing, album?.id) : null);
  const placeName = $derived(here?.place?.name ?? '');
  // Primitive reads, so a refreshed sharing answer for the same place does not read the reactions again.
  const reactionAlbumId = $derived(here?.albumId);
  const social = $derived(here?.social ?? false);
  /** Comments exist only in an album, and only that album's, read through the album activity. */
  const albumComments = $derived(!activityPanel && !!album && here?.place?.kind === AssetSharingPlaceKind.Album);
  const activityOn = $derived(album?.isActivityEnabled ?? true);
  const isNew = (createdAt: string, authorId: string) =>
    isNewActivity({ createdAt, userId: authorId }, userId, seenBefore);

  // Emoji reactions for this item in this place.
  let reactions = $state<AssetReactionResponseDto[]>([]);
  let reactionBusy = $state(false);
  let picking = $state(false);
  let requestId = 0;

  $effect(() => {
    const id = asset.id;
    const albumId = reactionAlbumId;
    const request = ++requestId;
    reactions = [];
    reactionBusy = false;
    picking = false;
    if (!social || locked || activityPanel) {
      return;
    }
    void getAssetReactions({ id, ...(albumId && { albumId }) })
      .then((result) => {
        if (request === requestId && Array.isArray(result?.reactions)) {
          reactions = result.reactions;
        }
      })
      .catch(() => {
        // An empty tally; the rest of the panel still works.
      });
  });

  const myEmoji = $derived(reactions.find((entry) => entry.user.id === userId)?.emoji ?? null);
  const tally = $derived(
    REACTION_EMOJI.map((emoji) => ({ emoji, count: reactions.filter((entry) => entry.emoji === emoji).length })).filter(
      ({ count }) => count > 0,
    ),
  );

  const react = async (emoji: ReactionEmoji) => {
    if (reactionBusy || !userId || !activityOn) {
      return;
    }
    const id = asset.id;
    const albumId = reactionAlbumId;
    const request = ++requestId;
    const previous = reactions;
    const removing = myEmoji === emoji;
    reactionBusy = true;
    picking = false;
    reactions = removing
      ? reactions.filter((entry) => entry.user.id !== userId)
      : [
          ...reactions.filter((entry) => entry.user.id !== userId),
          { user: { id: userId, name: authManager.user.name }, emoji, createdAt: new Date().toISOString() },
        ];
    try {
      await (removing
        ? deleteAssetReaction({ id, assetReactionContextDto: albumId ? { albumId } : {} })
        : upsertAssetReaction({ id, assetReactionUpsertDto: { emoji, ...(albumId && { albumId }) } }));
      if (request === requestId) {
        onActivity?.();
      }
    } catch {
      // The tally goes back to what the server has, as the reactions strip does.
      if (request === requestId) {
        reactions = previous;
      }
    } finally {
      if (request === requestId) {
        reactionBusy = false;
      }
    }
  };

  // The album's likes and comments, through the album activity the old panel used.
  $effect(() => {
    if (albumComments && album) {
      void activityManager.init(album.id, asset.id);
    }
  });

  const comments = $derived(
    albumComments
      ? activityManager.activities
          .filter((entry) => entry.type === ReactionType.Comment && entry.assetId === asset.id)
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      : [],
  );
  const likers = $derived(
    albumComments
      ? activityManager.activities.filter((entry) => entry.type === ReactionType.Like && entry.assetId === asset.id)
      : [],
  );
  const isAlbumOwner = $derived(
    !!album?.albumUsers.some(({ user, role }) => user.id === userId && role === AlbumUserRole.Owner),
  );

  let draft = $state('');
  let sending = $state(false);
  let note = $state('');
  let commentGeneration = 0;

  $effect(() => {
    void asset.id;
    void album?.id;
    commentGeneration++;
    draft = '';
    sending = false;
    note = '';
  });

  const send = async () => {
    const comment = draft.trim();
    if (!comment || !album || !activityOn || sending) {
      return;
    }
    const generation = commentGeneration;
    sending = true;
    try {
      await activityManager.addActivity({ albumId: album.id, assetId: asset.id, type: ReactionType.Comment, comment });
      if (generation === commentGeneration) {
        draft = '';
        note = $t('frameleaf_album_activity_comment_added');
        onActivity?.();
      }
    } catch (error) {
      if (generation === commentGeneration) {
        handleError(error, $t('errors.unable_to_add_comment'));
      }
    } finally {
      if (generation === commentGeneration) {
        sending = false;
      }
    }
  };

  const remove = async (entry: ActivityResponseDto, done = $t('frameleaf_album_activity_comment_deleted')) => {
    // Moved to another item, place or account meanwhile: say nothing about this one there.
    const generation = commentGeneration;
    const assetId = asset.id;
    const albumId = album?.id;
    const isCurrentSession = authManager.captureSession();
    const stillHere = () =>
      generation === commentGeneration && asset.id === assetId && album?.id === albumId && isCurrentSession();
    try {
      // false: the request failed for a view the manager no longer has open, so it was not removed.
      const deleted = await activityManager.deleteActivity(entry);
      if (deleted && stillHere()) {
        note = done;
        onActivity?.();
      }
    } catch (error) {
      if (stillHere()) {
        handleError(error, $t('errors.unable_to_remove_reaction'));
      }
    }
  };

  const names = (people: { name: string }[]) => people.map(({ name }) => name).join(', ');
</script>

<div class="fl-sharing" data-testid="viewer-sharing">
  <section aria-labelledby="fl-sharing-who">
    <h3 id="fl-sharing-who">{$t('frameleaf_viewer_sharing_who')}</h3>
    {#if locked}
      <p class="note" data-testid="viewer-sharing-locked">
        <Icon icon={mdiLockOutline} size="16" aria-hidden />
        <span>{$t('frameleaf_viewer_sharing_locked')}</span>
      </p>
    {:else if sharing === undefined}
      <p class="note" role="status">{$t('loading')}</p>
    {:else if sharing === null}
      <p class="note" role="status">{$t('frameleaf_viewer_sharing_load_failed')}</p>
    {:else if isPrivateItem(sharing)}
      <p class="note" data-testid="viewer-sharing-private">
        <Icon icon={mdiAccountOutline} size="16" aria-hidden />
        <span>{$t('frameleaf_viewer_sharing_only_you')}</span>
      </p>
    {:else}
      <ul class="places">
        {#each sharing.places as place (place.albumId)}
          {@const elsewhere = place.albumId !== here?.place?.albumId}
          {@const activity = place.reactionCount + place.commentCount}
          <li>
            <a
              class="row"
              href={place.kind === AssetSharingPlaceKind.Space
                ? Route.viewSharedSpace({ id: place.albumId })
                : Route.viewAlbum({ id: place.albumId })}
            >
              <Icon
                icon={place.kind === AssetSharingPlaceKind.Space ? mdiAccountGroupOutline : mdiImageMultipleOutline}
                size="18"
                aria-hidden
              />
              <span class="what">
                <strong>{place.name}</strong>
                <small>
                  {$t('frameleaf_viewer_sharing_members', { values: { count: place.memberCount } })}
                  {#if place.memberCount > 1}· {$t('frameleaf_viewer_sharing_in_feed')}{/if}
                </small>
              </span>
              {#if elsewhere && activity > 0}
                <em title={$t('frameleaf_viewer_sharing_place_activity', { values: { count: activity } })}>
                  {activity}
                </em>
              {/if}
              <Icon icon={mdiChevronRight} size="16" aria-hidden />
            </a>
          </li>
        {/each}
        {#if sharing.partners.length > 0}
          <li class="row">
            <Icon icon={mdiAccountHeartOutline} size="18" aria-hidden />
            <span class="what">
              <strong>{$t('partners')}</strong>
              <small>{names(sharing.partners)} · {$t('frameleaf_viewer_sharing_in_feed')}</small>
            </span>
          </li>
        {/if}
        {#if sharing.directShares.length > 0}
          <li class="row">
            <Icon icon={mdiAccountArrowRightOutline} size="18" aria-hidden />
            <span class="what">
              <strong>{$t('frameleaf_viewer_sharing_direct')}</strong>
              <small>{names(sharing.directShares)}</small>
            </span>
          </li>
        {/if}
        {#if sharing.sharedLinkCount > 0}
          <li>
            <a class="row" href={Route.sharedLinks()}>
              <Icon icon={mdiLinkVariant} size="18" aria-hidden />
              <span class="what">
                <strong>{$t('frameleaf_viewer_sharing_links', { values: { count: sharing.sharedLinkCount } })}</strong>
              </span>
              <Icon icon={mdiChevronRight} size="16" aria-hidden />
            </a>
          </li>
        {/if}
        {#if !sharing.isOwner && sharing.places.length === 0}
          <li class="note">
            <Icon icon={mdiAccountOutline} size="16" aria-hidden />
            <span>{$t('frameleaf_viewer_sharing_shared_with_you')}</span>
          </li>
        {/if}
      </ul>
    {/if}
    {#if onShare && !locked}
      <button type="button" class="pill share" onclick={onShare}>
        <Icon icon={mdiShareVariantOutline} size="17" aria-hidden />
        {$t('frameleaf_viewer_sharing_share')}
      </button>
    {/if}
  </section>

  {#if here?.social && !locked}
    {#if !activityPanel}
      <section aria-labelledby="fl-sharing-reactions">
        <h3 id="fl-sharing-reactions">
          {placeName
            ? $t('frameleaf_viewer_sharing_reactions_in', { values: { place: placeName } })
            : $t('frameleaf_viewer_sharing_reactions')}
        </h3>
        <div class="tally" role="group" aria-label={$t('frameleaf_reactions_label')}>
          {#each tally as item (item.emoji)}
            <button
              type="button"
              class="pill"
              aria-pressed={myEmoji === item.emoji}
              aria-label={$t(myEmoji === item.emoji ? 'frameleaf_reactions_remove' : 'frameleaf_reactions_add', {
                values: { emoji: item.emoji, count: item.count },
              })}
              disabled={reactionBusy || !activityOn}
              onclick={() => void react(item.emoji)}
            >
              <span aria-hidden="true">{item.emoji} {item.count}</span>
            </button>
          {/each}
          {#if activityOn}
            <button
              type="button"
              class="pill add"
              aria-expanded={picking}
              aria-label={$t('frameleaf_viewer_sharing_add_reaction')}
              title={$t('frameleaf_viewer_sharing_add_reaction')}
              onclick={() => (picking = !picking)}
            >
              <Icon icon={mdiEmoticonPlusOutline} size="18" aria-hidden />
            </button>
          {/if}
        </div>
        {#if picking}
          <div class="picker" role="group" aria-label={$t('frameleaf_viewer_sharing_choose_reaction')}>
            {#each REACTION_EMOJI as emoji (emoji)}
              <button
                type="button"
                class="pill"
                aria-pressed={myEmoji === emoji}
                aria-label={$t(myEmoji === emoji ? 'frameleaf_reactions_remove' : 'frameleaf_reactions_add', {
                  values: { emoji, count: reactions.filter((entry) => entry.emoji === emoji).length },
                })}
                disabled={reactionBusy}
                onclick={() => void react(emoji)}
              >
                {emoji}
              </button>
            {/each}
          </div>
        {/if}
        {#if reactions.length > 0}
          <p class="who">
            {#each reactions as entry, index (entry.user.id)}
              {#if index > 0}<span aria-hidden="true"> · </span>{/if}
              <span>
                {entry.user.id === userId ? $t('frameleaf_album_you') : entry.user.name}
                {entry.emoji}
              </span>
              {#if isNew(entry.createdAt, entry.user.id)}
                <span class="new" data-testid="viewer-sharing-new">{$t('frameleaf_viewer_sharing_new')}</span>
              {/if}
            {/each}
          </p>
        {:else}
          <p class="who">{$t('frameleaf_viewer_sharing_no_reactions')}</p>
        {/if}
        {#if likers.length > 0}
          <p class="who">
            {$t('frameleaf_viewer_sharing_liked_by', {
              values: {
                names: likers
                  .map((entry) => (entry.user.id === userId ? $t('frameleaf_album_you') : entry.user.name))
                  .join(', '),
              },
            })}
            <!-- Your own Like, or any Like for the album's owner, can be taken off here. -->
            {#each likers.filter((entry) => entry.user.id === userId || isAlbumOwner) as entry (entry.id)}
              <button
                type="button"
                class="delete named"
                aria-label={entry.user.id === userId
                  ? $t('frameleaf_viewer_sharing_remove_your_like')
                  : $t('frameleaf_viewer_sharing_remove_like_by', { values: { name: entry.user.name } })}
                onclick={() => void remove(entry, $t('frameleaf_album_activity_unliked'))}
              >
                <Icon icon={mdiDeleteOutline} size="15" aria-hidden />
                <span aria-hidden="true">{entry.user.id === userId ? $t('frameleaf_album_you') : entry.user.name}</span>
              </button>
            {/each}
          </p>
        {/if}
      </section>
    {/if}

    {#if albumComments || (activityPanel && here.place)}
      <section aria-labelledby="fl-sharing-comments" class="comments-area">
        <h3 id="fl-sharing-comments">{$t('frameleaf_viewer_sharing_comments_in', { values: { place: placeName } })}</h3>
        {#if activityPanel}
          <div class="caller-panel">{@render activityPanel(asset, () => onActivity?.(), seenBefore)}</div>
        {:else}
          {#if !activityOn}
            <p class="note">{$t('frameleaf_album_activity_disabled')}</p>
          {/if}
          {#if comments.length === 0}
            <p class="who">{$t('frameleaf_viewer_sharing_no_comments')}</p>
          {:else}
            <ul class="comments">
              {#each comments as entry (entry.id)}
                {@const own = entry.user.id === userId}
                <li>
                  <strong>{own ? $t('frameleaf_album_you') : entry.user.name}</strong>
                  <span>{entry.comment}</span>
                  {#if isNew(entry.createdAt, entry.user.id)}
                    <span class="new" data-testid="viewer-sharing-new">{$t('frameleaf_viewer_sharing_new')}</span>
                  {/if}
                  {#if own || isAlbumOwner}
                    <button
                      type="button"
                      class="delete"
                      aria-label={own
                        ? $t('frameleaf_album_activity_delete_comment')
                        : $t('frameleaf_album_activity_delete_comment_by', { values: { name: entry.user.name } })}
                      onclick={() => void remove(entry)}
                    >
                      <Icon icon={mdiDeleteOutline} size="15" aria-hidden />
                    </button>
                  {/if}
                </li>
              {/each}
            </ul>
          {/if}
          {#if activityOn}
            <form
              class="composer"
              onsubmit={(event) => {
                event.preventDefault();
                void send();
              }}
            >
              <input
                bind:value={draft}
                maxlength="2000"
                placeholder={$t('frameleaf_album_activity_write')}
                aria-label={$t('frameleaf_album_activity_write')}
              />
              <button
                type="submit"
                class="send"
                aria-label={$t('frameleaf_album_activity_send')}
                disabled={sending || !draft.trim()}
              >
                <Icon icon={mdiArrowUp} size="18" aria-hidden />
              </button>
            </form>
          {/if}
          <p class="status" role="status" aria-live="polite">{note}</p>
        {/if}
      </section>
    {/if}
  {/if}
</div>

<style>
  /* Prototype viewer-v3.css `.mv-sharing-*`, in the viewer's tokens. */
  .fl-sharing {
    display: grid;
    gap: var(--fl-space-5);
    padding: var(--fl-space-4) var(--fl-space-6) var(--fl-space-6);
    color: var(--fl-viewer-text);
  }

  h3 {
    margin: 0 0 var(--fl-space-2);
    color: var(--fl-viewer-muted);
    font-size: var(--fl-font-micro);
    font-weight: 600;
    letter-spacing: 0.02em;
    text-transform: uppercase;
  }

  .note {
    display: flex;
    gap: var(--fl-space-2);
    margin: 0 0 var(--fl-space-3);
    color: var(--fl-viewer-muted);
    font-size: var(--fl-font-small);
    line-height: 1.45;
  }

  .note :global(svg) {
    flex: none;
    margin-top: calc(var(--fl-space-1) / 2);
  }

  .places {
    display: grid;
    margin: 0 0 var(--fl-space-3);
    padding: 0;
    list-style: none;
  }

  .row {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    margin: 0 calc(-1 * var(--fl-space-2));
    padding: var(--fl-space-2);
    border-radius: var(--fl-radius-control);
    color: inherit;
    text-decoration: none;
  }

  a.row:hover {
    background: color-mix(in srgb, var(--fl-viewer-text) 8%, transparent);
  }

  a.row:focus-visible,
  .pill:focus-visible,
  .send:focus-visible,
  .delete:focus-visible,
  .composer input:focus-visible {
    outline: 2px solid var(--fl-viewer-focus);
    outline-offset: var(--fl-focus-offset);
  }

  .what {
    display: grid;
    flex: 1;
    min-width: 0;
  }

  .what strong {
    overflow: hidden;
    font-size: var(--fl-font-small);
    font-weight: 550;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .what small,
  .who,
  .row em {
    color: var(--fl-viewer-muted);
    font-size: var(--fl-font-micro);
  }

  .row em {
    font-style: normal;
    font-variant-numeric: tabular-nums;
  }

  .pill {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    min-height: 34px;
    padding: var(--fl-space-1) var(--fl-space-3);
    border: 1px solid var(--fl-viewer-border);
    border-radius: var(--fl-radius-pill);
    background: transparent;
    color: inherit;
    font: inherit;
    font-size: var(--fl-font-small);
    cursor: pointer;
  }

  .pill:hover:not(:disabled),
  .pill[aria-pressed='true'],
  .pill[aria-expanded='true'] {
    background: color-mix(in srgb, var(--fl-viewer-text) 10%, transparent);
  }

  .pill[aria-pressed='true'] {
    border-color: var(--fl-accent);
  }

  .pill:disabled {
    cursor: default;
    opacity: 0.6;
  }

  .tally,
  .picker {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
  }

  .picker {
    margin-top: var(--fl-space-2);
  }

  .who {
    margin: var(--fl-space-3) 0 0;
    line-height: 1.5;
  }

  .new {
    margin-inline-start: var(--fl-space-2);
    padding: 1px 7px; /* fl-tokens-allow: the small "New" pill hugs its label */
    border-radius: var(--fl-radius-pill);
    background: var(--fl-accent);
    color: var(--fl-accent-text);
    font-size: var(--fl-font-micro);
    font-weight: 600;
    white-space: nowrap;
  }

  .comments {
    display: grid;
    gap: var(--fl-space-2);
    margin: 0 0 var(--fl-space-3);
    padding: 0;
    list-style: none;
    font-size: var(--fl-font-small);
  }

  .comments li {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--fl-space-1) var(--fl-space-2);
  }

  .comments li > span:not(.new) {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .delete,
  .send {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: 0;
    border-radius: var(--fl-radius-pill);
    background: transparent;
    color: var(--fl-viewer-muted);
    cursor: pointer;
  }

  .delete {
    width: 28px;
    height: 28px;
  }

  .delete.named {
    width: auto;
    gap: var(--fl-space-1);
    margin-inline-start: var(--fl-space-2);
    padding-inline: var(--fl-space-2);
    font-size: var(--fl-font-micro);
  }

  .send {
    flex: none;
    width: 36px;
    height: 36px;
    color: inherit;
  }

  .send:disabled {
    cursor: default;
    opacity: 0.4;
  }

  .composer {
    display: flex;
    gap: var(--fl-space-2);
  }

  .composer input {
    flex: 1;
    min-width: 0;
    min-height: 36px;
    padding: var(--fl-space-1) var(--fl-space-3);
    border: 1px solid var(--fl-viewer-border);
    border-radius: var(--fl-radius-pill);
    background: transparent;
    color: inherit;
    font: inherit;
    font-size: var(--fl-font-small);
  }

  .status:empty {
    display: none;
  }

  .status {
    margin: var(--fl-space-2) 0 0;
    color: var(--fl-viewer-muted);
    font-size: var(--fl-font-micro);
  }

  @media (pointer: coarse) {
    .pill,
    .send {
      min-height: var(--fl-control-height);
    }

    .delete {
      width: var(--fl-control-height);
      height: var(--fl-control-height);
    }
  }
</style>
