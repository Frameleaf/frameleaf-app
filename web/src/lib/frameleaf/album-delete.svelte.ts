import { deleteAlbum, type AlbumResponseDto, type AlbumTreeResponseDto } from '@frameleaf/sdk';
import { t } from 'svelte-i18n';
import { SvelteSet } from 'svelte/reactivity';
import { get } from 'svelte/store';
import { TOAST_ACTION_TIMEOUT_MS, toastUndo } from '$lib/frameleaf/toast';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { handleError } from '$lib/utils/handle-error';

/**
 * Undo for deleting an album in Frameleaf 2.0 (FL-2485). The server has no way back from a delete, so the album
 * leaves the screen at once and is deleted when its Undo has gone, or when the page is closed before that.
 */
const gone = new SvelteSet<string>();
/** What to do for each delete still waiting, in case the page closes first. */
const waiting = new Set<(closing?: boolean) => Promise<void>>();

const remove = async (album: AlbumResponseDto, options?: { keepalive: boolean }) => {
  try {
    await deleteAlbum({ id: album.id }, options);
    eventManager.emit('AlbumDelete', album);
  } catch (error) {
    gone.delete(album.id);
    handleError(error, get(t)('errors.unable_to_delete_album'));
  }
};

/** Leaves out the albums being deleted. */
export const withoutDeleted = <T extends { id: string }>(albums: T[]): T[] =>
  gone.size === 0 ? albums : albums.filter(({ id }) => !gone.has(id));

/** The albums page's directory without them. The albums in a deleted collection stand on their own, as they will. */
export const treeWithoutDeleted = (tree: AlbumTreeResponseDto): AlbumTreeResponseDto =>
  gone.size === 0
    ? tree
    : {
        collections: tree.collections
          .filter(({ collection }) => !gone.has(collection.id))
          .map((entry) => ({ ...entry, albums: withoutDeleted(entry.albums) })),
        albums: withoutDeleted([
          ...tree.albums,
          ...tree.collections.flatMap(({ collection, albums }) => (gone.has(collection.id) ? albums : [])),
        ]),
        spaces: withoutDeleted(tree.spaces),
      };

export const deleteAlbumsWithUndo = (albums: AlbumResponseDto[], message: string) => {
  const isCurrentSession = authManager.captureSession();
  for (const { id } of albums) {
    gone.add(id);
  }

  const finish = async (closing = false) => {
    clearTimeout(timer);
    // Undone, already under way, or somebody else signed in since.
    if (!waiting.delete(finish) || !isCurrentSession()) {
      return;
    }
    if (closing) {
      // All at once, and `keepalive` lets the requests outlive the page.
      await Promise.all(albums.map((album) => remove(album, { keepalive: true })));
      return;
    }
    for (const album of albums) {
      await remove(album);
    }
  };
  // A little longer than the toast, so Undo works for as long as it shows.
  const timer = setTimeout(() => void finish(), TOAST_ACTION_TIMEOUT_MS + 1000);
  waiting.add(finish);

  toastUndo(message, () => {
    if (waiting.delete(finish)) {
      clearTimeout(timer);
      for (const { id } of albums) {
        gone.delete(id);
      }
    }
  });
};

if (typeof addEventListener === 'function') {
  addEventListener('pagehide', () => {
    for (const finish of waiting) {
      void finish(true);
    }
  });
}
