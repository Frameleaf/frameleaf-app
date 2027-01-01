import { getFeedUnseenCount, type FeedItemDto } from '@frameleaf/sdk';
import { Route } from '$lib/route';

/** FL-861: the six emoji reactions enforced by the server (`server/src/schema/tables/asset-reaction.table.ts`). */
export const REACTION_EMOJI = ['❤️', '😂', '😮', '😢', '👍', '🎉'] as const;
export type ReactionEmoji = (typeof REACTION_EMOJI)[number];

/** FL-861: the feed item kinds this web client knows how to render; unknown kinds are skipped cleanly. */
export const KNOWN_FEED_KINDS = new Set(['assets_added', 'partner_assets', 'comment', 'like', 'reaction']);

export const isKnownFeedKind = (kind: string): boolean => KNOWN_FEED_KINDS.has(kind);

/** Where clicking the target album/space of a feed item leads, if any. */
export const feedTargetHref = (item: Pick<FeedItemDto, 'album' | 'space'>): string | null => {
  if (item.space) {
    return Route.viewSharedSpace({ id: item.space.id });
  }
  return item.album ? Route.viewAlbum({ id: item.album.id }) : null;
};

/** Where clicking one photo thumbnail in a feed item leads. */
export const feedAssetHref = (item: Pick<FeedItemDto, 'album' | 'space'>, assetId: string): string => {
  if (item.space) {
    return Route.viewSharedSpaceAsset({ spaceId: item.space.id, assetId });
  }
  return item.album ? Route.viewAlbumAsset({ albumId: item.album.id, assetId }) : Route.viewAsset({ id: assetId });
};

/** Formats the server's unseen badge count (capped at 100 on the server -> "99+"). */
export const formatUnseenBadge = (count: number): string | undefined => {
  if (count <= 0) {
    return undefined;
  }
  return count > 99 ? '99+' : String(count);
};

const FEED_UNSEEN_FRESH_MS = 60_000;

/** Shared reactive unseen count so the sidebar badge clears as soon as `/feed` marks items seen. */
class FeedUnseenStore {
  #count = $state(0);
  #request = 0;
  #readAt = 0;
  #inFlight?: Promise<void>;

  get count() {
    return this.#count;
  }

  get badge() {
    return formatUnseenBadge(this.#count);
  }

  refresh({ force = false } = {}): Promise<void> {
    if (!force && this.#readAt > 0 && Date.now() - this.#readAt < FEED_UNSEEN_FRESH_MS) {
      return Promise.resolve();
    }
    if (!force && this.#inFlight) {
      return this.#inFlight;
    }
    const id = ++this.#request;
    const work = (async () => {
      try {
        const response = await getFeedUnseenCount();
        if (id === this.#request && typeof response?.count === 'number') {
          this.#count = response.count;
          this.#readAt = Date.now();
        }
      } catch {
        // keep previous badge on transient network failure
      } finally {
        if (id === this.#request) {
          this.#inFlight = undefined;
        }
      }
    })();
    this.#inFlight = work;
    return work;
  }

  clear() {
    this.#request++;
    this.#readAt = 0;
    this.#inFlight = undefined;
    this.#count = 0;
  }
}

export const feedUnseen = new FeedUnseenStore();
