import { AssetTypeEnum, searchAssets } from '@frameleaf/sdk';
import { toastManager } from '@frameleaf/ui';
import { goto } from '$app/navigation';
import { Route } from '$lib/route';
import { getFormatter } from '$lib/utils/i18n';

/** The most photos one order takes (the server's limit on lines). */
export const ORDER_PHOTO_LIMIT = 200;

/**
 * Opens Order prints with these photos (selection bar, viewer), and says so when there are more than one order
 * takes. Videos are kept so the flow can say why they are left out.
 */
export async function orderPrints(assetIds: string[]) {
  await goto(Route.prints({ view: 'order', step: 'product', photos: assetIds.slice(0, ORDER_PHOTO_LIMIT).join(',') }));
  if (assetIds.length > ORDER_PHOTO_LIMIT) {
    const $t = await getFormatter();
    toastManager.warning($t('frameleaf_prints_order_limit', { values: { count: ORDER_PHOTO_LIMIT } }));
  }
}

/** Opens Order prints with an album's photos (album › More actions › Print). */
export async function orderAlbumPrints(albumId: string) {
  // one more than an order takes, to know that there are more
  const found = await searchAssets({
    metadataSearchDto: { albumIds: [albumId], type: AssetTypeEnum.Image, size: ORDER_PHOTO_LIMIT + 1 },
  }).catch(() => undefined);
  if (!found) {
    const $t = await getFormatter();
    toastManager.danger($t('frameleaf_prints_photos_failed'));
    return;
  }
  await orderPrints(found.assets.items.map((asset) => asset.id));
}
