import { getAssetInfo, updateSharedSpaceAsset } from '@frameleaf/sdk';
import { canEditAssetDetails, changeKind, saveThroughSpace, spaceDetails } from '$lib/frameleaf/space-details.svelte';

vi.mock('@frameleaf/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@frameleaf/sdk')>()),
  getAssetInfo: vi.fn(),
  updateSharedSpaceAsset: vi.fn(),
}));

vi.mock('$lib/managers/auth-manager.svelte', () => ({
  authManager: { authenticated: true, user: { id: 'me' } },
}));

describe('space details (FL-794)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    spaceDetails.spaceId = null;
    spaceDetails.canEditDetails = false;
  });

  it('saves as the owner does outside a space, and through the space inside one', async () => {
    expect(await saveThroughSpace('asset-1', { description: 'x' })).toBeNull();
    expect(updateSharedSpaceAsset).not.toHaveBeenCalled();

    spaceDetails.spaceId = 'space-1';
    spaceDetails.canEditDetails = true;
    vi.mocked(getAssetInfo).mockResolvedValue({ id: 'asset-1' } as never);
    expect(await saveThroughSpace('asset-1', { latitude: 1, longitude: 2 })).toEqual({ id: 'asset-1' });
    expect(updateSharedSpaceAsset).toHaveBeenCalledWith({
      id: 'space-1',
      assetId: 'asset-1',
      sharedSpaceAssetUpdateDto: { dateTimeOriginal: undefined, description: undefined, latitude: 1, longitude: 2 },
    });
  });

  it('lets a viewer of the space change only their own items', () => {
    spaceDetails.spaceId = 'space-1';
    expect(canEditAssetDetails({ ownerId: 'someone' })).toBe(false);
    expect(canEditAssetDetails({ ownerId: 'me' })).toBe(true);
    spaceDetails.canEditDetails = true;
    expect(canEditAssetDetails({ ownerId: 'someone' })).toBe(true);
  });

  it('puts each kind of change into words', () => {
    expect(changeKind({ personLinkId: 'l', after: {} })).toBe('name');
    expect(changeKind({ personLinkId: null, after: { dateTimeOriginal: '2026-01-01' } })).toBe('date');
    expect(changeKind({ personLinkId: null, after: { latitude: null } })).toBe('placeRemoved');
    expect(changeKind({ personLinkId: null, after: { latitude: 1 } })).toBe('place');
    expect(changeKind({ personLinkId: null, after: {} })).toBe('description');
  });
});
