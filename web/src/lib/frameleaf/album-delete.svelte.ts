import { deleteAlbum, type AlbumResponseDto, type AlbumTreeResponseDto } from '@frameleaf/sdk';
import { t } from 'svelte-i18n';
import { SvelteSet } from 'svelte/reactivity';
import { get } from 'svelte/store';
import { deleteWithUndo } from '$lib/frameleaf/delayed-delete';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { handleError } from '$lib/utils/handle-error';

/**
 * Undo for deleting an album in Frameleaf 2.0 (FL-2485). The server has no way back from a delete, so the album
 * leaves the screen at once and is deleted when its Undo has gone, or when the page is closed before that.
 */
const gone = new SvelteSet<string>();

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
  for (const { id } of albums) {
    gone.add(id);
  }
  deleteWithUndo(message, {
    remove: async (closing) => {
      if (closing) {
        // All at once, and `keepalive` lets the requests outlive the page.
        await Promise.all(albums.map((album) => remove(album, { keepalive: true })));
        return;
      }
      for (const album of albums) {
        await remove(album);
      }
    },
    restore: () => {
      for (const { id } of albums) {
        gone.delete(id);
      }
    },
  });
};
