import { AlbumKind, getAlbumInfo, getSharedSpaceMembers, getSharedSpaceSync, isHttpError } from '@frameleaf/sdk';
import { toastManager } from '@frameleaf/ui';
import { redirect } from '@sveltejs/kit';
import { railSession } from '$lib/frameleaf/rail-session.svelte';
import { albumSearchContext } from '$lib/frameleaf/search-context';
import { Route } from '$lib/route';
import { authenticate } from '$lib/utils/auth';
import { getFormatter } from '$lib/utils/i18n';
import type { PageLoad as AlbumDetailLoad } from './$types';

/** The server answers 400 "Not found or no album.read access" for an album that is gone or no longer shared. */
const isGoneAlbum = (error: unknown) => isHttpError(error) && [400, 403, 404].includes(error.status);

export const load: AlbumDetailLoad = async (event) => {
  await authenticate(event.url);
  event.depends('album:data');

  const albumInfo = await getAlbumInfo({ id: event.params.albumId }).catch(async (error: unknown) => {
    if (!isGoneAlbum(error)) {
      throw error;
    }
    // FL-2252: a deleted or left album goes back to Albums with a note, not to "Error 400".
    const $t = await getFormatter();
    toastManager.info($t('frameleaf_album_unavailable'));
    redirect(307, Route.albums());
  });
  // The albums around this one come from the sidebar's list. Only a collection, whose page is what is
  // inside it, waits for them; any other album opens at once, however many albums there are.
  if (albumInfo.kind === AlbumKind.Collection) {
    await railSession.loadAlbums(albumSearchContext(new URL(event.url.href), albumInfo).filter.libraryScope);
  }

  const [pendingCount, spaceSync] =
    albumInfo.kind === AlbumKind.Space
      ? await Promise.all([
          getSharedSpaceMembers({ id: albumInfo.id })
            .then((response) => response.members.filter((member) => member.pending).length)
            .catch(() => 0),
          getSharedSpaceSync({ id: albumInfo.id }).catch(() => null),
        ])
      : [0, null];

  return {
    album: albumInfo,
    pendingInvites: pendingCount,
    spaceSync,
    meta: { title: albumInfo.albumName },
  };
};
