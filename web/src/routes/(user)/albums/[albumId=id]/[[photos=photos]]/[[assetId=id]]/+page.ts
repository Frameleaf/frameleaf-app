import { AlbumKind, getAlbumInfo, getSharedSpaceMembers, isHttpError, LibraryViewScope } from '@frameleaf/sdk';
import { toastManager } from '@frameleaf/ui';
import { redirect } from '@sveltejs/kit';
import { loadAlbumTree } from '$lib/frameleaf/album-tree-cache';
import { Route } from '$lib/route';
import { authenticate } from '$lib/utils/auth';
import { getFormatter } from '$lib/utils/i18n';
import type { PageLoad as AlbumDetailLoad } from './$types';

/** The server answers 400 "Not found or no album.read access" for an album that is gone or no longer shared. */
const isGoneAlbum = (error: unknown) => isHttpError(error) && [400, 403, 404].includes(error.status);

export const load: AlbumDetailLoad = async (event) => {
  await authenticate(event.url);
  event.depends('album:data');

  const [albumInfo, libraryTree, boardsTree] = await Promise.all([
    getAlbumInfo({ id: event.params.albumId }).catch(async (error: unknown) => {
      if (!isGoneAlbum(error)) {
        throw error;
      }
      // FL-2252: a deleted or left album goes back to Albums with a note, not to "Error 400".
      const $t = await getFormatter();
      toastManager.primary($t('frameleaf_album_unavailable'));
      redirect(307, Route.albums());
    }),
    loadAlbumTree(),
    loadAlbumTree(LibraryViewScope.Design),
  ]);

  const pendingCount =
    albumInfo.kind === AlbumKind.Space
      ? await getSharedSpaceMembers({ id: albumInfo.id })
          .then((response) => response.members.filter((member) => member.pending).length)
          .catch(() => 0)
      : 0;

  return {
    album: albumInfo,
    pendingInvites: pendingCount,
    workspaceTrees: [libraryTree, boardsTree],
    meta: { title: albumInfo.albumName },
  };
};
