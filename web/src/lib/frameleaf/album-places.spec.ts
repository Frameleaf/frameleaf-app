import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { placementRuns, rememberPlaces } from '$lib/frameleaf/album-places';
import { albumFactory } from '@test-data/factories/album-factory';

const asset = (id: string) => ({ kind: 'asset' as const, id, position: 0, asset: { id } });
const card = (id: string) => ({ kind: 'card' as const, id, position: 0, card: {} as never });

describe('what Undo of a removal also puts back (FL-2512)', () => {
  const album = (more: object = {}) =>
    albumFactory.build({ id: 'album', albumThumbnailAssetId: 'b', coverFollowsNewest: false, ...more });

  beforeEach(() => {
    vi.clearAllMocks();
    sdkMock.updateAlbumInfo.mockResolvedValue(album());
    sdkMock.setAlbumAssetOrder.mockResolvedValue(undefined as never);
  });

  const undo = async (from: ReturnType<typeof album>, keys: string[]) => {
    const places = await rememberPlaces(from, keys);
    places.removed();
    const restore = await places.beforeAdding();
    return restore(keys);
  };

  it('finds each run again, after the photo or the card it stood after', () => {
    const order = [asset('a'), asset('b'), card('text'), asset('c'), asset('d'), asset('e')];
    expect(placementRuns(order, new Set(['a', 'c', 'e']))).toEqual([
      { placement: { afterAssetId: null }, assetIds: ['a'] },
      { placement: { afterTextCardId: 'text' }, assetIds: ['c'] },
      { placement: { afterAssetId: 'd' }, assetIds: ['e'] },
    ]);
    expect(placementRuns(order, new Set(['c', 'd']))).toEqual([
      { placement: { afterTextCardId: 'text' }, assetIds: ['c', 'd'] },
    ]);
  });

  it('puts the cover back', async () => {
    sdkMock.getAlbumInfo.mockResolvedValue(album({ albumThumbnailAssetId: 'a' }));
    await undo(album(), ['b']);
    expect(sdkMock.updateAlbumInfo).toHaveBeenCalledWith({
      id: 'album',
      updateAlbumDto: { albumThumbnailAssetId: 'b' },
    });
  });

  it('leaves a cover that somebody chose since', async () => {
    sdkMock.getAlbumInfo
      .mockResolvedValueOnce(album({ albumThumbnailAssetId: 'a' }))
      .mockResolvedValueOnce(album({ albumThumbnailAssetId: 'c' }));
    await undo(album(), ['b']);
    expect(sdkMock.updateAlbumInfo).not.toHaveBeenCalled();
  });

  it('asks for nothing when neither the cover nor an order is touched', async () => {
    await undo(album(), ['a']);
    await undo(album({ coverFollowsNewest: true }), ['b']);
    expect(sdkMock.getAlbumInfo).not.toHaveBeenCalled();
    expect(sdkMock.getTimelineOrdered).not.toHaveBeenCalled();
    expect(sdkMock.updateAlbumInfo).not.toHaveBeenCalled();
  });

  it('puts photos back where they stood in a custom order', async () => {
    sdkMock.getTimelineOrdered.mockResolvedValue({ id: ['a', 'b', 'c'], position: [1, 2, 3] } as never);
    sdkMock.getAlbumTextCards.mockResolvedValue([]);
    expect(await undo(album({ albumThumbnailAssetId: 'c', isCustomOrder: true }), ['b'])).toBe(true);
    expect(sdkMock.setAlbumAssetOrder).toHaveBeenCalledWith({
      id: 'album',
      albumAssetOrderDto: { assetIds: ['b'], afterAssetId: 'a' },
    });
  });

  it('tells when photos did not get their place in a custom order back', async () => {
    const ordered = album({ albumThumbnailAssetId: 'c', isCustomOrder: true });
    sdkMock.getTimelineOrdered.mockResolvedValue({ id: ['a', 'b', 'c'], position: [1, 2, 3] } as never);
    sdkMock.getAlbumTextCards.mockResolvedValue([]);
    sdkMock.setAlbumAssetOrder.mockRejectedValue(new Error('gone'));
    expect(await undo(ordered, ['b'])).toBe(false);

    sdkMock.getTimelineOrdered.mockRejectedValue(new Error('offline'));
    expect(await undo(ordered, ['b'])).toBe(false);
    // A bookmark has no place in the order.
    expect(await undo(ordered, ['bookmark:b'])).toBe(true);
  });
});
