import { redirect } from '@sveltejs/kit';
import { look } from '$lib/frameleaf/look.svelte';
import { authenticate } from '$lib/utils/auth';
import {
  getAssetInfoFromParam,
  isInaccessibleAssetError,
  isLockedFolderRoute,
  isSharedLinkRoute,
  libraryUrlWithoutAsset,
  missingItemNotice,
} from '$lib/utils/navigation';
import type { LayoutLoad as UserLayoutLoad } from './$types';

export const load: UserLayoutLoad = async (event) => {
  const isShare = isSharedLinkRoute(event.route.id);
  await authenticate(event.url, { public: isShare });
  await look.loadShell();

  // Public shared link pages resolve their own asset after validating the share token.
  if (isShare) {
    return { asset: undefined };
  }

  try {
    const resolvedAsset = await getAssetInfoFromParam(event.params);
    return { asset: resolvedAsset };
  } catch (caughtError) {
    const targetAssetId = event.params.assetId;
    const shouldStripAsset =
      Boolean(targetAssetId) && !isLockedFolderRoute(event.route.id) && isInaccessibleAssetError(caughtError);

    if (shouldStripAsset && targetAssetId) {
      missingItemNotice.due = true;
      redirect(307, libraryUrlWithoutAsset(event.url, targetAssetId));
    }

    throw caughtError;
  }
};
