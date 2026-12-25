import { AlbumUserRole } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { init, register, waitLocale } from 'svelte-i18n';
import { getAnimateMock } from '$lib/__mocks__/animate.mock';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { railSession } from '$lib/frameleaf/rail-session.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { deferredPromise } from '@test-data/deferred';
import { albumFactory, railOf } from '@test-data/factories/album-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import AssetAddToAlbumModal from './AssetAddToAlbumModal.svelte';

describe('AssetAddToAlbumModal', () => {
  beforeAll(async () => {
    await init({ fallbackLocale: 'en-US' });
    register('en-US', () => import('$i18n/en.json'));
    await waitLocale('en-US');
    HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
      this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
      this.removeAttribute('open');
    };
  });

  beforeEach(() => {
    vi.resetAllMocks();
    railSession.reset();
    Element.prototype.animate = getAnimateMock();
  });

  it('puts the cursor in search while albums load, then adds to the chosen album', async () => {
    const user = userAdminFactory.build();
    authManager.setUser(user);
    const album = albumFactory.build({ albumName: 'Trips', albumUsers: [{ user, role: AlbumUserRole.Owner }] });
    const albums = deferredPromise<ReturnType<typeof railOf>>();
    sdkMock.getAlbumRail.mockReturnValueOnce(albums.promise);
    sdkMock.addAssetsToAlbum.mockResolvedValueOnce([]);
    const onClose = vi.fn();

    render(AssetAddToAlbumModal, { assetIds: ['asset-1'], onClose });

    await waitFor(() => expect(screen.getByRole('searchbox', { hidden: true })).toHaveFocus());

    albums.resolve(railOf([album], user.id));
    await fireEvent.click(await screen.findByRole('checkbox', { name: /Trips/, hidden: true }));
    await fireEvent.submit(document.querySelector('form')!);

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(sdkMock.addAssetsToAlbum).toHaveBeenCalledWith(
      expect.objectContaining({ id: album.id, bulkIdsDto: { ids: ['asset-1'] } }),
    );
  });

  it('leads with the albums this account used lately and adds to a ticked album and a new one', async () => {
    const user = userAdminFactory.build();
    authManager.setUser(user);
    const member = [{ user, role: AlbumUserRole.Owner }];
    const older = albumFactory.build({ albumName: 'Older', albumUsers: member });
    // named to sort last, so only the "Used lately" group can put it first
    const latest = albumFactory.build({ albumName: 'Zermatt', albumUsers: member });
    const created = albumFactory.build({ albumName: 'Banff', albumUsers: member });
    sdkMock.getAlbumRail.mockResolvedValueOnce(railOf([older, latest], user.id));
    // "Used lately" is the account's own adds, not the album that last received something from anyone
    sdkMock.getRecentlyAddedAlbums.mockResolvedValueOnce({ albumIds: [older.id], usedAlbumIds: [latest.id] });
    sdkMock.createAlbum.mockResolvedValueOnce(created);
    sdkMock.addAssetsToAlbums.mockResolvedValueOnce({ success: true });
    const onClose = vi.fn();

    render(AssetAddToAlbumModal, { assetIds: ['asset-1'], onClose });

    const boxes = await screen.findAllByRole('checkbox', { hidden: true });
    expect(screen.getByText('Used lately')).toBeInTheDocument();
    expect(boxes[0].closest('label')).toHaveTextContent('Zermatt');
    await fireEvent.click(boxes[0]);
    const search = screen.getByRole('searchbox', { hidden: true });
    await fireEvent.input(search, { target: { value: 'Banff' } });
    await fireEvent.keyDown(search, { key: 'Enter' });
    expect(sdkMock.createAlbum).not.toHaveBeenCalled();
    await fireEvent.submit(document.querySelector('form')!);

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(sdkMock.createAlbum).toHaveBeenCalledWith({ createAlbumDto: { albumName: 'Banff' } });
    expect(sdkMock.addAssetsToAlbums).toHaveBeenCalledWith(
      expect.objectContaining({ albumsAddAssetsDto: { albumIds: [latest.id, created.id], assetIds: ['asset-1'] } }),
    );
  });

  it('stands in the albums that recently received items until this account has used one (FL-1814)', async () => {
    const user = userAdminFactory.build();
    authManager.setUser(user);
    const member = [{ user, role: AlbumUserRole.Owner }];
    const older = albumFactory.build({ albumName: 'Alps', albumUsers: member });
    const received = albumFactory.build({ albumName: 'Zermatt', albumUsers: member });
    sdkMock.getAlbumRail.mockResolvedValueOnce(railOf([older, received], user.id));
    sdkMock.getRecentlyAddedAlbums.mockResolvedValueOnce({ albumIds: [received.id], usedAlbumIds: [] });

    render(AssetAddToAlbumModal, { assetIds: ['asset-1'], onClose: vi.fn() });

    const boxes = await screen.findAllByRole('checkbox', { hidden: true });
    expect(boxes[0].closest('label')).toHaveTextContent('Zermatt');
  });

  it('opens at once from the albums the sidebar keeps, and asks only for the covers on screen', async () => {
    const user = userAdminFactory.build();
    authManager.setUser(user);
    const member = [{ user, role: AlbumUserRole.Owner }];
    const library = Array.from({ length: 100 }, (_, index) =>
      albumFactory.build({ albumName: `Trip ${String(index).padStart(3, '0')}`, albumUsers: member }),
    );
    sdkMock.getAlbumRail.mockResolvedValueOnce(railOf(library, user.id));
    await railSession.refreshAlbums();
    // the read behind the dialog has not answered yet, and neither has "Used lately"
    sdkMock.getAlbumRail.mockReturnValueOnce(new Promise(() => {}));
    sdkMock.getRecentlyAddedAlbums.mockReturnValueOnce(new Promise(() => {}));
    sdkMock.getAlbumStats.mockResolvedValue({
      albums: [{ id: library[0].id, assetCount: 1, albumThumbnailAssetId: 'cover-1' }],
    });

    render(AssetAddToAlbumModal, { assetIds: ['asset-1'], onClose: vi.fn() });

    expect(await screen.findByRole('checkbox', { name: /Trip 000/, hidden: true })).toBeInTheDocument();
    // one album has a cover; the rest keep their icons
    await waitFor(() => expect(document.querySelectorAll('img.thumb')).toHaveLength(1));
    expect(sdkMock.getAlbumStats).toHaveBeenCalledExactlyOnceWith({
      albumStatsDto: { albumIds: library.slice(0, 60).map(({ id }) => id) },
    });
    expect(sdkMock.getAllAlbums).not.toHaveBeenCalled();
  });
});
