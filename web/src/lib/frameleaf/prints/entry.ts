import { AssetTypeEnum, searchAssets } from '@frameleaf/sdk';
import { goto } from '$app/navigation';
import { Route } from '$lib/route';

/** The most photos one order takes (the server's limit on lines). */
export const ORDER_PHOTO_LIMIT = 200;

/** Opens Order prints with these photos (selection bar, viewer). Videos are kept so the flow can say why they are left out. */
export const orderPrints = (assetIds: string[]) =>
  goto(Route.prints({ view: 'order', step: 'product', photos: assetIds.slice(0, ORDER_PHOTO_LIMIT).join(',') }));

/** Opens Order prints with an album's photos (album › More actions › Print). */
export async function orderAlbumPrints(albumId: string) {
  const found = await searchAssets({
    metadataSearchDto: { albumIds: [albumId], type: AssetTypeEnum.Image, size: ORDER_PHOTO_LIMIT },
  }).catch(() => undefined);
  await orderPrints(found?.assets.items.map((asset) => asset.id) ?? []);
}
