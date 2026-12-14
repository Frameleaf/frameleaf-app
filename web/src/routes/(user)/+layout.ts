import { toastManager } from '@frameleaf/ui';
import { redirect } from '@sveltejs/kit';
import { authenticate } from '$lib/utils/auth';
import { getFormatter } from '$lib/utils/i18n';
import {
  getAssetInfoFromParam,
  isInaccessibleAssetError,
  isLockedFolderRoute,
  isSharedLinkRoute,
  libraryUrlWithoutAsset,
} from '$lib/utils/navigation';
import type { LayoutLoad } from './$types';

export const load = (async ({ url, params, route }) => {
  const sharedLinkRoute = isSharedLinkRoute(route.id);
  await authenticate(url, { public: sharedLinkRoute });
  // A shared link's page loads its item itself, after the link (FL-56, `loadSharedLink`), so a gone
  // link or an item outside it lands on the share's own error page, not the app's.
  if (sharedLinkRoute) {
    return { asset: undefined };
  }
  try {
    return { asset: await getAssetInfoFromParam(params) };
  } catch (error) {
    // FL-33: a link to an item that was deleted or is no longer readable opens the page it belongs
    // to without it, instead of an error page; the library session drops the stale open item. The
    // Locked view keeps its own PIN flow for items the session cannot read yet. FL-2129: it says so.
    if (params.assetId && !isLockedFolderRoute(route.id) && isInaccessibleAssetError(error)) {
      const $t = await getFormatter();
      toastManager.warning($t('frameleaf_viewer_item_unavailable'));
      redirect(307, libraryUrlWithoutAsset(url, params.assetId));
    }
    throw error;
  }
}) satisfies LayoutLoad;
