import { AlbumUserRole, AssetVisibility, type AlbumResponseDto, type SearchResponseDto } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { init, register, waitLocale } from 'svelte-i18n';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { ownerOf } from '$lib/frameleaf/album-directory';
import { albumFactory } from '@test-data/factories/album-factory';
import { assetFactory } from '@test-data/factories/asset-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import AlbumCoverDialog from './AlbumCoverDialog.svelte';

const assets = [
  assetFactory.build({ id: 'a1', originalFileName: 'beach.jpg' }),
  assetFactory.build({ id: 'a2', originalFileName: 'sunset.jpg' }),
];

const searchResult = (items = assets) =>
  ({
    assets: { items, count: items.length, total: items.length, facets: [], nextPage: null },
  }) as never as SearchResponseDto;

const albumOwnedBy = (ownerId: string): Partial<AlbumResponseDto> => ({
  albumUsers: [{ role: AlbumUserRole.Owner, user: userAdminFactory.build({ id: ownerId }) }],
});

const renderDialog = (overrides: Partial<AlbumResponseDto> = {}, currentUserId?: string) => {
  const album = albumFactory.build({ id: 'album-1', albumThumbnailAssetId: 'a2', ...overrides });
  const onUpdated = vi.fn();
  render(AlbumCoverDialog, {
    album,
    albumIds: [album.id],
    currentUserId: currentUserId ?? ownerOf(album)?.id,
    open: true,
    onUpdated,
  });
  return { album, onUpdated };
};

const newest = () => screen.getByRole('checkbox', { name: 'Always use the newest item' });
const use = () => screen.getByRole('button', { name: 'Use as cover' });

/**
 * FL-83 (AL-13): the cover dialog's "Always use the newest item", as `CoverDialog` in
 * `design/frameleaf/template/src/CollectionHeader.jsx` (`choice === null` is the newest item).
 */
describe('AlbumCoverDialog', () => {
  beforeAll(async () => {
    await init({ fallbackLocale: 'en-US' });
    register('en-US', () => import('$i18n/en.json'));
    await waitLocale('en-US');
    HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
      this.open = true;
    };
    HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
      this.open = false;
    };
  });

  beforeEach(() => {
    vi.clearAllMocks();
    sdkMock.searchAssets.mockResolvedValue(searchResult());
  });

  it('offers the photos of every nested album, searching each album on its own (FL-1584)', async () => {
    sdkMock.searchAssets
      .mockResolvedValueOnce(searchResult([]))
      .mockResolvedValueOnce(searchResult([assets[0]]))
      .mockResolvedValueOnce(searchResult([assets[1]]));
    const album = albumFactory.build({ id: 'collection-1' });
    render(AlbumCoverDialog, {
      album,
      albumIds: ['collection-1', 'child-1', 'child-2'],
      open: true,
      onUpdated: vi.fn(),
    });

    expect(await screen.findByRole('radio', { name: 'beach.jpg' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'sunset.jpg' })).toBeInTheDocument();
    expect(sdkMock.searchAssets).toHaveBeenCalledTimes(3);
    for (const id of ['collection-1', 'child-1', 'child-2']) {
      expect(sdkMock.searchAssets).toHaveBeenCalledWith({ metadataSearchDto: { albumIds: [id], size: 120 } });
    }
  });

  it('starts from the picked cover with "Always use the newest item" off', async () => {
    renderDialog();

    expect(await screen.findByRole('radio', { name: 'sunset.jpg' })).toHaveAttribute('aria-checked', 'true');
    expect(newest()).not.toBeChecked();
  });

  it('starts with "Always use the newest item" on when the cover follows the newest item', async () => {
    renderDialog({ coverFollowsNewest: true });

    expect(await screen.findByRole('radio', { name: 'sunset.jpg' })).toHaveAttribute('aria-checked', 'false');
    expect(newest()).toBeChecked();
  });

  it('saves "Always use the newest item" and reports it', async () => {
    const updated = { ...albumFactory.build({ id: 'album-1' }), coverFollowsNewest: true };
    sdkMock.updateAlbumInfo.mockResolvedValue(updated);
    const { onUpdated } = renderDialog();
    await screen.findByRole('radio', { name: 'sunset.jpg' });

    await fireEvent.click(newest());
    expect(newest()).toBeChecked();
    expect(screen.getByRole('radio', { name: 'sunset.jpg' })).toHaveAttribute('aria-checked', 'false');
    await fireEvent.click(use());

    await waitFor(() =>
      expect(sdkMock.updateAlbumInfo).toHaveBeenCalledWith({
        id: 'album-1',
        updateAlbumDto: { coverFollowsNewest: true },
      }),
    );
    await waitFor(() => expect(onUpdated).toHaveBeenCalledWith(updated));
  });

  it('picking an item turns "Always use the newest item" off and saves that item', async () => {
    sdkMock.updateAlbumInfo.mockResolvedValue(albumFactory.build({ id: 'album-1', albumThumbnailAssetId: 'a1' }));
    renderDialog({ coverFollowsNewest: true });

    await fireEvent.click(await screen.findByRole('radio', { name: 'beach.jpg' }));
    expect(newest()).not.toBeChecked();
    await fireEvent.click(use());

    await waitFor(() =>
      expect(sdkMock.updateAlbumInfo).toHaveBeenCalledWith({
        id: 'album-1',
        updateAlbumDto: { albumThumbnailAssetId: 'a1' },
      }),
    );
  });

  it('turning it off again selects the first item', async () => {
    renderDialog({ coverFollowsNewest: true });
    await screen.findByRole('radio', { name: 'beach.jpg' });

    await fireEvent.click(newest());

    expect(newest()).not.toBeChecked();
    expect(screen.getByRole('radio', { name: 'beach.jpg' })).toHaveAttribute('aria-checked', 'true');
    expect(use()).toBeEnabled();
  });

  it('can follow the newest item before an album has any items', async () => {
    sdkMock.searchAssets.mockResolvedValue(searchResult([]));
    renderDialog({ albumThumbnailAssetId: null });

    await screen.findByText('There are no items to choose a cover from yet.');
    expect(newest()).toBeChecked();
    expect(use()).toBeEnabled();
  });

  it('hides Locked photos when 80% or fewer items are Locked', async () => {
    const items = [
      assetFactory.build({ id: 'l1', originalFileName: 'locked-1.jpg', visibility: AssetVisibility.Locked }),
      assetFactory.build({ id: 'l2', originalFileName: 'locked-2.jpg', visibility: AssetVisibility.Locked }),
      assetFactory.build({ id: 'l3', originalFileName: 'locked-3.jpg', visibility: AssetVisibility.Locked }),
      assetFactory.build({ id: 'l4', originalFileName: 'locked-4.jpg', visibility: AssetVisibility.Locked }),
      assetFactory.build({ id: 'p1', originalFileName: 'plain.jpg', visibility: AssetVisibility.Timeline }),
    ];
    sdkMock.searchAssets.mockResolvedValue(searchResult(items));
    renderDialog({ albumThumbnailAssetId: 'p1' });

    expect(await screen.findByRole('radio', { name: 'plain.jpg' })).toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: 'locked-1.jpg' })).not.toBeInTheDocument();
  });

  it('offers Locked photos when strictly more than 80% of items are Locked', async () => {
    const ownerId = 'owner-1';
    const items = [
      assetFactory.build({ id: 'l1', ownerId, originalFileName: 'locked-1.jpg', visibility: AssetVisibility.Locked }),
      assetFactory.build({ id: 'l2', ownerId, originalFileName: 'locked-2.jpg', visibility: AssetVisibility.Locked }),
      assetFactory.build({ id: 'l3', ownerId, originalFileName: 'locked-3.jpg', visibility: AssetVisibility.Locked }),
      assetFactory.build({ id: 'l4', ownerId, originalFileName: 'locked-4.jpg', visibility: AssetVisibility.Locked }),
      assetFactory.build({ id: 'l5', ownerId, originalFileName: 'locked-5.jpg', visibility: AssetVisibility.Locked }),
      assetFactory.build({ id: 'p1', ownerId, originalFileName: 'plain.jpg', visibility: AssetVisibility.Timeline }),
    ];
    sdkMock.searchAssets.mockResolvedValue(searchResult(items));
    sdkMock.updateAlbumInfo.mockResolvedValue(
      albumFactory.build({ id: 'album-1', ...albumOwnedBy(ownerId), albumThumbnailAssetId: 'l1' }),
    );
    renderDialog({ ...albumOwnedBy(ownerId), albumThumbnailAssetId: 'p1' }, ownerId);

    await fireEvent.click(await screen.findByRole('radio', { name: 'locked-1.jpg' }));
    await fireEvent.click(use());

    await waitFor(() =>
      expect(sdkMock.updateAlbumInfo).toHaveBeenCalledWith({
        id: 'album-1',
        updateAlbumDto: { albumThumbnailAssetId: 'l1' },
      }),
    );
  });

  it('excludes Locked photos when the current user is not the album owner', async () => {
    const items = [
      assetFactory.build({
        id: 'l1',
        ownerId: 'editor-1',
        originalFileName: 'editor-locked.jpg',
        visibility: AssetVisibility.Locked,
      }),
      assetFactory.build({
        id: 'l2',
        ownerId: 'editor-1',
        originalFileName: 'editor-locked-2.jpg',
        visibility: AssetVisibility.Locked,
      }),
      assetFactory.build({
        id: 'p1',
        ownerId: 'owner-1',
        originalFileName: 'plain.jpg',
        visibility: AssetVisibility.Timeline,
      }),
    ];
    sdkMock.searchAssets.mockResolvedValue(searchResult(items));
    renderDialog({ ...albumOwnedBy('owner-1'), albumThumbnailAssetId: 'p1' }, 'editor-1');

    expect(await screen.findByRole('radio', { name: 'plain.jpg' })).toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: 'editor-locked.jpg' })).not.toBeInTheDocument();
  });

  it('uses album-wide statistics when paginated and hides Locked photos at exactly 80%', async () => {
    const ownerId = 'owner-1';
    const items = [
      assetFactory.build({ id: 'l1', ownerId, originalFileName: 'locked-1.jpg', visibility: AssetVisibility.Locked }),
      assetFactory.build({ id: 'p1', ownerId, originalFileName: 'plain.jpg', visibility: AssetVisibility.Timeline }),
    ];
    sdkMock.searchAssets.mockResolvedValue({
      assets: { items, count: items.length, total: items.length, facets: [], nextPage: '2' },
    } as never as SearchResponseDto);
    sdkMock.searchAssetStatistics.mockResolvedValueOnce({ total: 150 }).mockResolvedValueOnce({ total: 120 });
    renderDialog({ ...albumOwnedBy(ownerId), albumThumbnailAssetId: 'p1' }, ownerId);

    expect(await screen.findByRole('radio', { name: 'plain.jpg' })).toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: 'locked-1.jpg' })).not.toBeInTheDocument();
  });

  it('fetches Locked candidates beyond the first page when album-wide Locked ratio exceeds 80%', async () => {
    const ownerId = 'owner-1';
    const plainFirstPage = [
      assetFactory.build({ id: 'p1', ownerId, originalFileName: 'plain.jpg', visibility: AssetVisibility.Timeline }),
    ];
    const lockedItems = [
      assetFactory.build({
        id: 'l1',
        ownerId,
        originalFileName: 'older-locked.jpg',
        visibility: AssetVisibility.Locked,
      }),
    ];
    sdkMock.searchAssets
      .mockResolvedValueOnce({
        assets: { items: plainFirstPage, count: 1, total: 1, facets: [], nextPage: '2' },
      } as never as SearchResponseDto)
      .mockResolvedValueOnce(searchResult(lockedItems));
    sdkMock.searchAssetStatistics.mockResolvedValueOnce({ total: 601 }).mockResolvedValueOnce({ total: 481 });
    renderDialog({ ...albumOwnedBy(ownerId), albumThumbnailAssetId: 'p1' }, ownerId);

    expect(await screen.findByRole('radio', { name: 'older-locked.jpg' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'plain.jpg' })).toBeInTheDocument();
  });
});
