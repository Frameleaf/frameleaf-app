import { SyncRequestType } from 'src/enum.js';
import { SYNC_TYPES_ORDER } from 'src/services/sync.service.js';

const positionOf = (requestType: SyncRequestType) => SYNC_TYPES_ORDER.indexOf(requestType);

describe('sync stream request ordering invariants', () => {
  it('registers every SyncRequestType enum member exactly once in SYNC_TYPES_ORDER', () => {
    const allRequestTypes = Object.keys(SyncRequestType) as SyncRequestType[];

    for (const requestType of allRequestTypes) {
      expect(SYNC_TYPES_ORDER).toContain(requestType);
    }

    expect(SYNC_TYPES_ORDER).toHaveLength(allRequestTypes.length);
  });

  it('orders album metadata after album asset payloads', () => {
    expect(positionOf(SyncRequestType.AlbumsV1)).toBeGreaterThan(positionOf(SyncRequestType.AlbumAssetsV1));
  });

  it('delivers account assets ahead of streams requiring full reconciliation', () => {
    const ownAssetsPosition = positionOf(SyncRequestType.AssetsV3);
    const fullReconciliationStreams: SyncRequestType[] = [
      SyncRequestType.AlbumAssetAccessV1,
      SyncRequestType.PartnerAssetAccessV1,
      SyncRequestType.PinnedCollectionEventsV1,
      SyncRequestType.DuplicateGroupsV1,
      SyncRequestType.SharedSpacesV1,
      SyncRequestType.SharedSpaceAlbumsV1,
      SyncRequestType.SharedSpacePeopleV1,
      SyncRequestType.PetsV1,
      SyncRequestType.PetObservationsV1,
    ];

    for (const streamType of fullReconciliationStreams) {
      expect(positionOf(streamType)).toBeGreaterThan(ownAssetsPosition);
    }
  });

  it('places access-revocation streams before their corresponding album and partner asset streams', () => {
    expect(positionOf(SyncRequestType.AlbumAssetAccessV1)).toBeLessThan(positionOf(SyncRequestType.AlbumAssetsV1));
    expect(positionOf(SyncRequestType.PartnerAssetAccessV1)).toBeLessThan(positionOf(SyncRequestType.PartnerAssetsV1));
  });

  it('places per-item trash states and tag streams at the tail of the sync sequence', () => {
    expect(SYNC_TYPES_ORDER.slice(-3)).toEqual([
      SyncRequestType.AssetTrashStatesV1,
      SyncRequestType.TagsV1,
      SyncRequestType.AssetTagsV1,
    ]);
  });
});
