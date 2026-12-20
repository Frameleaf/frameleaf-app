import { getSharedSpaceInvitations } from '@frameleaf/sdk';
import { loadAlbumTree } from '$lib/frameleaf/album-tree-cache';
import { searchContextFor } from '$lib/frameleaf/search-context';
import { pendingInvitations } from '$lib/frameleaf/shared-space';
import { authenticate } from '$lib/utils/auth';
import { getFormatter } from '$lib/utils/i18n';
import type { PageLoad as AlbumsIndexLoad } from './$types';

export const load: AlbumsIndexLoad = async (event) => {
  await authenticate(event.url);
  event.depends('album:data');

  const activeScope = searchContextFor(new URL(event.url.href)).query.filter.libraryScope;
  const [directoryTree, spaceInviteList, translate] = await Promise.all([
    loadAlbumTree(activeScope),
    getSharedSpaceInvitations().catch(() => []),
    getFormatter(),
  ]);

  return {
    tree: directoryTree,
    spaceInvitations: pendingInvitations(spaceInviteList).length,
    meta: { title: translate('albums') },
  };
};
