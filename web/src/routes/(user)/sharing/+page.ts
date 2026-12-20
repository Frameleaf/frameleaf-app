import { getAlbumTree, getPartners, getSharedSpaceInvitations, PartnerDirection } from '@frameleaf/sdk';
import { albumsSharedWith } from '$lib/frameleaf/album-directory';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { authenticate } from '$lib/utils/auth';
import { getFormatter } from '$lib/utils/i18n';
import type { PageLoad as SharingRouteLoad } from './$types';

export const load: SharingRouteLoad = async (event) => {
  await authenticate(event.url);
  event.depends('spaces:data');

  const [albumTree, incomingPartners, outgoingPartners, pendingInvites, translate] = await Promise.all([
    getAlbumTree({}),
    getPartners({ direction: PartnerDirection.SharedWith }),
    getPartners({ direction: PartnerDirection.SharedBy }),
    getSharedSpaceInvitations(),
    getFormatter(),
  ]);

  return {
    spaces: albumTree.spaces,
    sharedAlbums: albumsSharedWith(albumTree, authManager.user.id),
    partners: incomingPartners,
    sharingWith: outgoingPartners,
    invitations: pendingInvites,
    meta: { title: translate('frameleaf_spaces_title') },
  };
};
