import {
  AssetVisibility,
  getAlbumInfo,
  getAuthStatus,
  isHttpError,
  searchAssets,
  unlockAssets,
  updateAlbumInfo,
} from '@frameleaf/sdk';
import type { AlbumResponseDto } from '@frameleaf/sdk';
import { modalManager } from '@frameleaf/ui';
import { invalidateAll } from '$app/navigation';
import { markLocksRevealed } from '$lib/components/timeline/lock-reveal';
import { DURABLE_BULK_THRESHOLD } from '$lib/frameleaf/bulk-operations';
import { sessionAccess } from '$lib/frameleaf/session-access.svelte';
import { requestSessionLock } from '$lib/frameleaf/session-lock';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { getServerErrorMessage, handleError } from '$lib/utils/handle-error';
import { getFormatter } from '$lib/utils/i18n';

/**
 * Going into and coming back out of Locked (FL-2107). Every place that locks photos asks here first, and
 * every Undo of a lock comes back through here.
 */

/**
 * Whether the account has a Locked PIN, after asking for one when it has none. Without a PIN nothing can open
 * Locked, so photos locked then would seem to be gone. False when the person cancels, or when the account could
 * not be read or the prompt not shown (which is reported here): lock nothing.
 */
export const ensureLockedPin = async (): Promise<boolean> => {
  const $t = await getFormatter();
  try {
    const { pinCode } = await getAuthStatus();
    if (pinCode) {
      return true;
    }
    // in here too: a prompt that cannot load must lock nothing, and leave the page usable
    const { default: PinDialog } = await import('$lib/components/frameleaf/access/PinDialog.svelte');
    return !!(await modalManager.show(PinDialog, { mode: 'create', reason: $t('frameleaf_lock_needs_pin') }));
  } catch (error) {
    handleError(error, $t('frameleaf_locked_dialog_offline'));
    return false;
  }
};

/**
 * Whether photos may go into these albums: what is added to a locked album is locked with it, so that asks for a
 * PIN too. Only the album's owner's photos are locked, so nobody else is asked. An account with a PIN is asked
 * nothing, and nothing more is read. A read that fails decides nothing: the add itself then says what is wrong.
 */
export const mayAddToAlbums = async (albumIds: string[]): Promise<boolean> => {
  try {
    const { pinCode } = await getAuthStatus();
    if (pinCode) {
      return true;
    }
    const albums = await Promise.allSettled(albumIds.map((id) => getAlbumInfo({ id })));
    // the first of albumUsers is always the owner
    const locks = albums.some(
      (read) =>
        read.status === 'fulfilled' && read.value.isLocked && read.value.albumUsers[0]?.user.id === authManager.user.id,
    );
    if (!locks) {
      return true;
    }
  } catch {
    return true;
  }
  return ensureLockedPin();
};

/**
 * The server elevated the session. The rest of the app is told, what the PIN reveals sharpens into view, and
 * the pages load again. A lock asked for meanwhile wins.
 */
export const announceSessionUnlocked = async () => {
  if (sessionAccess.lockPending) {
    await requestSessionLock();
    return;
  }
  markLocksRevealed();
  eventManager.emit('SessionAccessChanged', { isElevated: true });
  await invalidateAll();
  markLocksRevealed();
};

/** Asks for the PIN and then runs `work`, for something the server refused without it. False when the person cancels. */
export const askForPin = async (work: () => Promise<unknown>): Promise<boolean> => {
  const { default: LockedUnlockModal } = await import('$lib/components/frameleaf/LockedUnlockModal.svelte');
  if (!(await modalManager.show(LockedUnlockModal, {}))) {
    return false;
  }
  try {
    await work();
  } finally {
    await announceSessionUnlocked();
  }
  return true;
};

/**
 * Runs `work`, which takes photos out of Locked, in an unlocked session, asking for the PIN when it is not.
 * False when the person cancels. The pages load again after the work, so they show its result.
 */
export const withUnlockedSession = async (work: () => Promise<unknown>): Promise<boolean> => {
  if (sessionAccess.isElevated) {
    await work();
    return true;
  }
  return askForPin(work);
};

/** The server's refusal of something that needs the session unlocked first (partner and shared space services). */
const needsUnlockedSession = (error: unknown) =>
  isHttpError(error) && error.status === 403 && !!getServerErrorMessage(error)?.startsWith('Unlock your session');

/**
 * Runs `work`, which the server may refuse until the session is unlocked: then it asks for the PIN and runs the
 * work again (FL-2512). Only the server knows whether it is needed, so nobody is asked for nothing. False when the
 * person cancels; any other failure is thrown.
 */
export const withPinIfAsked = async (work: () => Promise<unknown>): Promise<boolean> => {
  try {
    await work();
    return true;
  } catch (error) {
    if (!needsUnlockedSession(error)) {
      throw error;
    }
  }
  return askForPin(work);
};

/** Undo of a lock: the photos go back exactly where they were. */
export const undoLock = (ids: string[]): Promise<boolean> =>
  withUnlockedSession(() => unlockAssets({ bulkIdsDto: { ids } }));

/** An album about to be locked, with the photos that locking it puts in Locked. */
export type AlbumLock = { albumId: string; ids: string[] };

/**
 * What locking `album` is about to lock, read before it is locked: unlocking an album leaves its photos Locked,
 * so its Undo has to name them. Only the owner's own photos lock with it. Undefined for an album too large to
 * put back from this tab, which is then locked without an Undo, as any large bulk lock is.
 */
export const prepareAlbumLock = async (album: AlbumResponseDto): Promise<AlbumLock | undefined> => {
  if (album.assetCount > DURABLE_BULK_THRESHOLD) {
    return undefined;
  }
  const { assets } = await searchAssets({
    metadataSearchDto: {
      filter: {
        albumIds: { any: [album.id] },
        visibility: { in: [AssetVisibility.Timeline, AssetVisibility.Archive] },
      },
      size: 1000,
    },
  });
  if (assets.nextCursor) {
    return undefined;
  }
  return {
    albumId: album.id,
    ids: assets.items
      .filter(({ ownerId, visibility }) => ownerId === authManager.user.id && visibility !== AssetVisibility.Locked)
      .map(({ id }) => id),
  };
};

/** Undo of locking albums: each album first, or it would lock its photos again, then the photos it locked. */
export const undoAlbumLocks = (locks: AlbumLock[]): Promise<boolean> =>
  withUnlockedSession(async () => {
    for (const { albumId, ids } of locks) {
      eventManager.emit('AlbumUpdate', await updateAlbumInfo({ id: albumId, updateAlbumDto: { isLocked: false } }));
      if (ids.length > 0) {
        await unlockAssets({ bulkIdsDto: { ids } });
      }
    }
  });
