import { getAlbumTree, getPartners, getSharedSpaceInvitations, PartnerDirection } from '@frameleaf/sdk';
import { albumsSharedWith } from '$lib/frameleaf/album-directory';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { authenticate } from '$lib/utils/auth';
import { getFormatter } from '$lib/utils/i18n';
import type { PageLoad } from './$types';

export const load = (async ({ url, depends }) => {
  await authenticate(url);
  depends('spaces:data');
  // Invitations are not memberships, so they are not in the tree: a shared
  // space the recipient has not accepted is reachable only as a preview.
  const [tree, partners, sharingWith, invitations] = await Promise.all([
    getAlbumTree({}),
    getPartners({ direction: PartnerDirection.SharedWith }),
    // The other direction too: someone who only shares still sees their partner here (FL-1870).
    getPartners({ direction: PartnerDirection.SharedBy }),
    getSharedSpaceInvitations(),
  ]);
  const $t = await getFormatter();

  return {
    spaces: tree.spaces,
    sharedAlbums: albumsSharedWith(tree, authManager.user.id),
    partners,
    sharingWith,
    invitations,
    meta: {
      title: $t('frameleaf_spaces_title'),
    },
  };
}) satisfies PageLoad;
