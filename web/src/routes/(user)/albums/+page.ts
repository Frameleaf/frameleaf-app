import { getSharedSpaceInvitations } from '@frameleaf/sdk';
import { get } from 'svelte/store';
import { laysOutFromRail, normalizeAlbumDirectoryView } from '$lib/frameleaf/album-directory';
import { loadAlbumTree, openAlbumDirectory } from '$lib/frameleaf/album-tree-cache';
import { searchContextFor } from '$lib/frameleaf/search-context';
import { pendingInvitations } from '$lib/frameleaf/shared-space';
import { albumDirectoryView } from '$lib/stores/preferences.store';
import { authenticate } from '$lib/utils/auth';
import { getFormatter } from '$lib/utils/i18n';
import type { PageLoad as AlbumsIndexLoad } from './$types';

export const load: AlbumsIndexLoad = async (event) => {
  await authenticate(event.url);
  event.depends('album:data');

  const activeScope = searchContextFor(new URL(event.url.href)).query.filter.libraryScope;
  const namesFirst = laysOutFromRail(normalizeAlbumDirectoryView(get(albumDirectoryView)));
  const [directory, spaceInviteList, translate] = await Promise.all([
    namesFirst
      ? openAlbumDirectory(activeScope)
      : loadAlbumTree(activeScope).then((tree) => ({ tree, partial: false, complete: undefined })),
    getSharedSpaceInvitations().catch(() => []),
    getFormatter(),
  ]);

  return {
    ...directory,
    spaceInvitations: pendingInvitations(spaceInviteList).length,
    meta: { title: translate('albums') },
  };
};
