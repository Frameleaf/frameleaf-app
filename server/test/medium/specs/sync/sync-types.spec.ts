import { SyncRequestType } from 'src/enum.js';
import { SYNC_TYPES_ORDER } from 'src/services/sync.service.js';

describe('types', () => {
  it('should have all the types in the ordering variable', () => {
    for (const key in SyncRequestType) {
      expect(SYNC_TYPES_ORDER.includes(key as SyncRequestType)).toBe(true);
    }

    expect(SYNC_TYPES_ORDER.length).toBe(Object.keys(SyncRequestType).length);
  });

  it('should ensure album follows albums assets', () => {
    const albumIndex = SYNC_TYPES_ORDER.indexOf(SyncRequestType.AlbumsV1);
    const albumAssetsIndex = SYNC_TYPES_ORDER.indexOf(SyncRequestType.AlbumAssetsV1);

    expect(albumIndex).toBeGreaterThan(albumAssetsIndex);
  });

  it("should send the account's own photos before any stream that is reconciled in full first", () => {
    const photos = SYNC_TYPES_ORDER.indexOf(SyncRequestType.AssetsV3);
    for (const type of [
      SyncRequestType.AlbumAssetAccessV1,
      SyncRequestType.PartnerAssetAccessV1,
      SyncRequestType.PinnedCollectionEventsV1,
      SyncRequestType.DuplicateGroupsV1,
      SyncRequestType.SharedSpacesV1,
      SyncRequestType.SharedSpaceAlbumsV1,
      SyncRequestType.SharedSpacePeopleV1,
      SyncRequestType.PetsV1,
      SyncRequestType.PetObservationsV1,
    ]) {
      expect(SYNC_TYPES_ORDER.indexOf(type)).toBeGreaterThan(photos);
    }
  });

  it('should keep revocations ahead of the album and partner items they remove', () => {
    expect(SYNC_TYPES_ORDER.indexOf(SyncRequestType.AlbumAssetAccessV1)).toBeLessThan(
      SYNC_TYPES_ORDER.indexOf(SyncRequestType.AlbumAssetsV1),
    );
    expect(SYNC_TYPES_ORDER.indexOf(SyncRequestType.PartnerAssetAccessV1)).toBeLessThan(
      SYNC_TYPES_ORDER.indexOf(SyncRequestType.PartnerAssetsV1),
    );
  });

  it('should send the per-item trash and tag streams last, after photos and their details', () => {
    expect(SYNC_TYPES_ORDER.slice(-3)).toEqual([
      SyncRequestType.AssetTrashStatesV1,
      SyncRequestType.TagsV1,
      SyncRequestType.AssetTagsV1,
    ]);
  });
});
