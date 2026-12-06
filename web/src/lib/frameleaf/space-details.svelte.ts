import { getAssetInfo, updateSharedSpaceAsset, type AssetResponseDto } from '@frameleaf/sdk';
import { authManager } from '$lib/managers/auth-manager.svelte';

/**
 * FL-794: an item opened from a shared space where the signed-in person may change details (the space's
 * owner, or an editor while the owner allows it). The space page sets this while it is open, and the
 * viewer it opens over reads it: the date, place and description pencils then save for everyone in the
 * space through the space, where each change is listed and can be undone.
 */
export const spaceDetails = $state<{ spaceId: string | null; spaceName: string; canEditDetails: boolean }>({
  spaceId: null,
  spaceName: '',
  canEditDetails: false,
});

/** The space an item's details are changed through, or null when they are the owner's own to change. */
export const detailSpaceId = (): string | null =>
  spaceDetails.spaceId && spaceDetails.canEditDetails ? spaceDetails.spaceId : null;

/** Whether the signed-in person may change an item's date, place and description here. */
export const canEditAssetDetails = (asset: Pick<AssetResponseDto, 'ownerId'>): boolean =>
  !!detailSpaceId() || (authManager.authenticated && asset.ownerId === authManager.user.id);

type DetailPatch = {
  dateTimeOriginal?: string;
  timeZone?: string;
  description?: string;
  latitude?: number | null;
  longitude?: number | null;
};

/**
 * Save through the space when the item was opened from one where the person may change details and the item is
 * somebody else's, and answer with the item as it is now. Null means "save as the owner does": outside a space,
 * and for the person's own items, which keep everything the owner's own save carries (typed place names, a
 * year-only date). Only the fields a space change carries are sent.
 */
export const saveThroughSpace = async (
  asset: Pick<AssetResponseDto, 'id' | 'ownerId'>,
  { dateTimeOriginal, timeZone, description, latitude, longitude }: DetailPatch,
): Promise<AssetResponseDto | null> => {
  const spaceId = detailSpaceId();
  if (!spaceId || (authManager.authenticated && asset.ownerId === authManager.user.id)) {
    return null;
  }
  await updateSharedSpaceAsset({
    id: spaceId,
    assetId: asset.id,
    sharedSpaceAssetUpdateDto: { dateTimeOriginal, timeZone, description, latitude, longitude },
  });
  return getAssetInfo({ id: asset.id });
};

/** What one listed change did, so it can be put into words. */
export const changeKind = (change: {
  personLinkId: string | null;
  after: { dateTimeOriginal?: string | null; latitude?: number | null };
}): 'name' | 'date' | 'place' | 'placeRemoved' | 'description' => {
  if (change.personLinkId) {
    return 'name';
  }
  if (change.after.dateTimeOriginal !== undefined) {
    return 'date';
  }
  if (change.after.latitude !== undefined) {
    return change.after.latitude === null ? 'placeRemoved' : 'place';
  }
  return 'description';
};
