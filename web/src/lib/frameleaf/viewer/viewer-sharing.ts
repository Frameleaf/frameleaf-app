import type { AssetSharingPlaceDto, AssetSharingResponseDto } from '@frameleaf/sdk';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';

/**
 * The Sharing panel's reading of `GET /assets/:id/sharing` (viewer rewrite, design section 2).
 *
 * Reactions and comments belong to the place the viewer was opened from: an album or space the item
 * is shared in, or, opened anywhere else, the item itself (its owner and direct shares). Nothing from
 * one audience is shown to another, so every count and "new" flag here is for that one place.
 */
export interface SharingHere {
  /** The shared album or space the viewer was opened from; `null` for the item's own reactions. */
  place: AssetSharingPlaceDto | null;
  /** The album id reactions are read and written with; `undefined` for the item's own. */
  albumId: string | undefined;
  /** Reactions and comments here: the badge on the Sharing icon. */
  count: number;
  /** Someone else reacted or commented here after the person's family feed seen mark. */
  unseen: boolean;
  /** When someone else last reacted or commented here. */
  latestActivityAt: string | null;
  /** Reactions and comments are offered here (an item no one else can see has none). */
  social: boolean;
}

/** Shared nowhere: no place, partner, direct share or link. Only the owner can see it. */
export const isPrivateItem = (sharing: AssetSharingResponseDto): boolean =>
  sharing.isOwner &&
  sharing.places.length === 0 &&
  sharing.partners.length === 0 &&
  sharing.directShares.length === 0 &&
  sharing.sharedLinkCount === 0;

export const sharingHere = (sharing: AssetSharingResponseDto, openedFromAlbumId?: string): SharingHere => {
  const place = (openedFromAlbumId && sharing.places.find(({ albumId }) => albumId === openedFromAlbumId)) || null;
  if (place) {
    return {
      place,
      albumId: place.albumId,
      count: place.reactionCount + place.commentCount,
      unseen: place.unseen,
      latestActivityAt: place.latestActivityAt,
      social: true,
    };
  }
  const own = sharing.own;
  return {
    place: null,
    albumId: undefined,
    count: own?.reactionCount ?? 0,
    unseen: own?.unseen ?? false,
    latestActivityAt: own?.latestActivityAt ?? null,
    social: !!own && !isPrivateItem(sharing),
  };
};

/**
 * The server's seen mark is the whole family feed's, so the viewer keeps its own per item and place:
 * the latest activity the person has seen in the Sharing panel. It never calls the feed's mark-seen.
 */
const SEEN_KEY = 'frameleaf-viewer-sharing-seen';
/** Enough items for months of browsing; the oldest marks are dropped first. */
const SEEN_LIMIT = 500;

const seenKey = (assetId: string, albumId?: string) => `${assetId}:${albumId ?? ''}`;

const seenStorageKey = (): string | null => {
  if (!authManager.authenticated || !authManager.user?.id) {
    return null;
  }
  return `${SEEN_KEY}:${authManager.user.id}`;
};

const readSeen = (): Record<string, string> => {
  const storageKey = seenStorageKey();
  if (!storageKey) {
    return {};
  }
  try {
    const value: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, string>) : {};
  } catch {
    return {};
  }
};

/** Clears all stored viewer-sharing seen marks on logout so private IDs do not linger on shared browsers. */
export const clearSharingSeen = () => {
  try {
    localStorage.removeItem(SEEN_KEY);
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (key?.startsWith(`${SEEN_KEY}:`)) {
        localStorage.removeItem(key);
      }
    }
  } catch {
    // Storage may be unavailable in restricted contexts.
  }
};

let logoutCleanupBound = false;
const ensureLogoutCleanup = () => {
  if (logoutCleanupBound) {
    return;
  }
  logoutCleanupBound = true;
  eventManager.on({ AuthLogout: clearSharingSeen });
};

/** The latest activity seen for this item and place, or `null`. */
export const sharingSeenAt = (assetId: string, albumId?: string): string | null => {
  const entry: unknown = readSeen()[seenKey(assetId, albumId)];
  return typeof entry === 'string' ? entry : null;
};

export const markSharingSeen = (assetId: string, albumId: string | undefined, latestActivityAt: string | null) => {
  ensureLogoutCleanup();
  const storageKey = seenStorageKey();
  if (!latestActivityAt || !storageKey) {
    return;
  }
  const seen = readSeen();
  const key = seenKey(assetId, albumId);
  delete seen[key];
  seen[key] = latestActivityAt;
  const keys = Object.keys(seen);
  for (const old of keys.slice(0, Math.max(0, keys.length - SEEN_LIMIT))) {
    delete seen[old];
  }
  try {
    localStorage.setItem(storageKey, JSON.stringify(seen));
  } catch {
    // A full or blocked store only means the panel may open once more for the same activity.
  }
};

/**
 * Puts back what had been seen before the panel opened, when its conversation never loaded: its New
 * markers and the panel's own opening are still owed. `undefined`: nothing was marked, so nothing to undo.
 */
export const restoreSharingSeen = (
  assetId: string,
  albumId: string | undefined,
  previous: string | null | undefined,
) => {
  ensureLogoutCleanup();
  const storageKey = seenStorageKey();
  if (previous === undefined || !storageKey) {
    return;
  }
  const seen = readSeen();
  const key = seenKey(assetId, albumId);
  if (previous === null) {
    delete seen[key];
  } else {
    seen[key] = previous;
  }
  try {
    localStorage.setItem(storageKey, JSON.stringify(seen));
  } catch {
    // A full or blocked store only means these markers are not shown again.
  }
};

/** A reaction or comment here that the person has not seen, in the feed or in this panel. */
export const hasNewSharing = (assetId: string, here: SharingHere): boolean => {
  if (!here.social || !here.unseen || !here.latestActivityAt) {
    return false;
  }
  const seenAt = sharingSeenAt(assetId, here.albumId);
  return !seenAt || seenAt < here.latestActivityAt;
};

/**
 * Whether one reaction or comment is new: by someone else, after what had been seen when the panel
 * opened (`null`: nothing had been). `undefined` marks nothing.
 */
export const isNewActivity = (
  entry: { createdAt: string; userId: string },
  currentUserId: string,
  seenBefore: string | null | undefined,
): boolean =>
  seenBefore !== undefined && entry.userId !== currentUserId && (seenBefore === null || entry.createdAt > seenBefore);
