import { AlbumKind, getAlbumInfo, getSharedSpaceMembers, LibraryViewScope } from '@frameleaf/sdk';
import { loadAlbumTree } from '$lib/frameleaf/album-tree-cache';
import { authenticate } from '$lib/utils/auth';
import type { PageLoad as AlbumDetailLoad } from './$types';

export const load: AlbumDetailLoad = async (event) => {
  await authenticate(event.url);
  event.depends('album:data');

  const [albumInfo, libraryTree, boardsTree] = await Promise.all([
    getAlbumInfo({ id: event.params.albumId }),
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
