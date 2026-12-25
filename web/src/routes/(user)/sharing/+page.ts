import { getAlbumTree, getPartners, getSharedSpaceInvitations, PartnerDirection } from '@frameleaf/sdk';
import { albumsSharedWith, directoryAlbums, directoryFromRail } from '$lib/frameleaf/album-directory';
import { railSession } from '$lib/frameleaf/rail-session.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { authenticate } from '$lib/utils/auth';
import { getFormatter } from '$lib/utils/i18n';
import type { PageLoad as SharingRouteLoad } from './$types';

export const load: SharingRouteLoad = async (event) => {
  await authenticate(event.url);
  event.depends('album:data');

  // Where each shared album sits and what it holds comes from the slim list of every album; only the shared ones,
  // usually a few, are read in full.
  const [sharedTree, albums, incomingPartners, outgoingPartners, pendingInvites, translate] = await Promise.all([
    getAlbumTree({ sharedOnly: true }),
    railSession
      .refreshAlbums()
      .catch(() => {})
      .then(() => railSession.loadAlbums()),
    // FL-2256: the copies in your library now, the number People & sharing gives too
    getPartners({ direction: PartnerDirection.SharedWith, withReceivedCount: true }),
    getPartners({ direction: PartnerDirection.SharedBy }),
    getSharedSpaceInvitations(),
    getFormatter(),
  ]);

  const byId = new Map(directoryAlbums(sharedTree).map((album) => [album.id, album]));
  return {
    spaces: sharedTree.spaces,
    sharedAlbums: albumsSharedWith(directoryFromRail(albums), authManager.user.id).flatMap((entry) => {
      const album = byId.get(entry.album.id);
      return album ? [{ ...entry, album }] : [];
    }),
    partners: incomingPartners,
    sharingWith: outgoingPartners,
    invitations: pendingInvites,
    meta: { title: translate('frameleaf_spaces_title') },
  };
};
