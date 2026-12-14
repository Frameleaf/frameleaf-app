import { AlbumKind, AssetOrder, SharedLinkType } from '@frameleaf/sdk';
import { toastManager } from '@frameleaf/ui';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { librarySession } from '$lib/frameleaf/library-session.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { getSharedLink } from '$lib/utils';
import { openFileUploadDialog } from '$lib/utils/file-uploader';
import { handleError } from '$lib/utils/handle-error';
import { publicViewState } from '@test-data/components/public-view-state';
import { deferredPromise } from '@test-data/deferred';
import { albumFactory } from '@test-data/factories/album-factory';
import { sharedLinkFactory } from '@test-data/factories/shared-link-factory';
import IndividualSharedViewer from '../share-page/IndividualSharedViewer.svelte';
import AlbumViewer from './AlbumViewer.svelte';

const route = vi.hoisted(() => ({
  error: null,
  params: {},
  route: { id: null },
  state: {},
  url: new URL('http://localhost/share/key'),
}));
vi.mock('$app/state', () => ({ page: route }));
vi.mock('$app/navigation', async (original) => ({
  ...(await original<typeof import('$app/navigation')>()),
  goto: vi.fn((url: URL) => {
    route.url = url;
    return Promise.resolve();
  }),
}));
vi.mock('$lib/components/frameleaf/PublicViewerShell.svelte', async () => ({
  default: (await import('@test-data/components/PublicViewerFixture.svelte')).default,
}));
vi.mock('$lib/components/frameleaf/LibraryView.svelte', async () => ({
  default: (await import('@test-data/components/PublicViewerFixture.svelte')).default,
}));
vi.mock('$lib/components/frameleaf/ResultsView.svelte', async () => ({
  default: (await import('@test-data/components/MockText.svelte')).default,
}));
vi.mock('$lib/components/frameleaf/ResultsAssetViewer.svelte', async () => ({
  default: (await import('@test-data/components/MockText.svelte')).default,
}));
vi.mock('$lib/utils/file-uploader', async (original) => ({
  ...(await original<typeof import('$lib/utils/file-uploader')>()),
  openFileUploadDialog: vi.fn(),
}));

vi.mock('$lib/utils/handle-error', async (original) => ({
  ...(await original<typeof import('$lib/utils/handle-error')>()),
  handleError: vi.fn(),
}));

const albumLink = () =>
  sharedLinkFactory.build({ type: SharedLinkType.Album, album: albumFactory.build(), allowUpload: true });
const individualLink = () => sharedLinkFactory.build({ type: SharedLinkType.Individual, allowUpload: true });
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
beforeEach(() => {
  vi.resetAllMocks();
  route.url = new URL('http://localhost/share/key');
  authManager.reset();
  librarySession.clearSelection();
  publicViewState.timeline = undefined;
});
afterEach(() => vi.restoreAllMocks());

it('follows replacement album metadata and timeline options', async () => {
  const first = albumLink();
  const second = albumLink();
  const view = render(AlbumViewer, { sharedLink: first });
  expect(screen.getByTestId('album-id')).toHaveTextContent(first.album!.id);
  await view.rerender({ sharedLink: second });
  expect(screen.getByTestId('album-id')).toHaveTextContent(second.album!.id);
  expect(screen.getByTestId('public-title')).toHaveTextContent(second.album!.albumName);
});

it('opens a sub-album the link covers, where uploads are not offered because they go to the linked album (FL-2068)', async () => {
  const link = albumLink();
  const day = {
    id: 'day',
    parentId: link.album!.id,
    albumName: 'Day 1',
    description: null,
    kind: AlbumKind.Album,
    albumThumbnailAssetId: null,
    assetCount: 2,
    order: AssetOrder.Desc,
    isCustomOrder: false,
  };
  const sharedLink = { ...link, includeSubAlbums: true, subAlbums: [day] };
  const top = render(AlbumViewer, { sharedLink });
  expect(screen.getByTestId('upload-offered')).toHaveTextContent('true');
  // The open sub-album is a place in the address, so Back, reload and a copied link keep it.
  await fireEvent.click(screen.getByRole('button', { name: /Day 1/ }));
  expect(route.url.searchParams.get('album')).toBe('day');
  top.unmount();
  render(AlbumViewer, { sharedLink });
  expect(screen.getByTestId('album-id')).toHaveTextContent('day');
  expect(screen.getByTestId('public-title')).toHaveTextContent('Day 1');
  expect(screen.getByTestId('upload-offered')).toHaveTextContent('false');
  await fireEvent.click(screen.getByRole('button', { name: link.album!.albumName }));
  expect(route.url.searchParams.has('album')).toBe(false);
});

it.each(['current', 'replace', 'close', 'session'])(
  'keeps album select-all with its original viewer: %s',
  async (change) => {
    const pending = deferredPromise<void>();
    const months = [
      { yearMonth: '2025-01', isLoaded: false, assetsIterator: () => [{ id: 'original' }].values() },
      { yearMonth: '2025-02', isLoaded: false, assetsIterator: () => [].values() },
    ];
    const load = vi.fn(async (yearMonth: string) => {
      if (yearMonth === '2025-01') {
        await pending.promise;
      }
      months.find((month) => month.yearMonth === yearMonth)!.isLoaded = true;
    });
    // Like TimelineManager, a class instance keeps the test state outside Svelte's deep proxy.
    publicViewState.timeline = new (class {
      months = months;
      loadTimelineMonth = load;
    })();
    const select = vi.spyOn(librarySession, 'selectAll');
    const view = render(AlbumViewer, { sharedLink: albumLink() });
    await fireEvent.click(screen.getByRole('button', { name: 'Select all' }));
    await waitFor(() => expect(load).toHaveBeenCalledWith('2025-01'));
    switch (change) {
      case 'replace': {
        await view.rerender({ sharedLink: albumLink() });
        break;
      }
      case 'close': {
        view.unmount();
        break;
      }
      case 'session': {
        authManager.reset();
        break;
      }
      // No default
    }
    pending.resolve();
    await settle();
    expect(select).toHaveBeenCalledTimes(change === 'current' ? 1 : 0);
    expect(load).toHaveBeenCalledTimes(change === 'current' ? 2 : 1);
    if (change === 'current') {
      expect(select).toHaveBeenCalledWith(['original']);
    }
  },
);

it.each(['current', 'replace', 'close', 'session'])(
  'keeps album upload announcements with their viewer: %s',
  async (change) => {
    const pending = deferredPromise<string[]>();
    vi.mocked(openFileUploadDialog).mockReturnValueOnce(pending.promise);
    const toast = vi.spyOn(toastManager, 'success').mockImplementation(() => 'toast');
    const sharedLink = albumLink();
    sdkMock.getMySharedLink.mockResolvedValue(sharedLink);
    const view = render(AlbumViewer, { sharedLink });
    await fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    expect(openFileUploadDialog).toHaveBeenCalledWith({ albumId: sharedLink.album!.id });
    switch (change) {
      case 'replace': {
        await view.rerender({ sharedLink: albumLink() });
        break;
      }
      case 'close': {
        view.unmount();
        break;
      }
      case 'session': {
        authManager.reset();
        break;
      }
      // No default
    }
    pending.resolve(['uploaded']);
    await settle();
    expect(toast).toHaveBeenCalledTimes(change === 'current' ? 1 : 0);
  },
);

it('shows what a visitor added to an album link without a reload (FL-2120)', async () => {
  const refresh = vi.fn();
  publicViewState.timeline = new (class {
    months = [];
    refresh = refresh;
  })();
  vi.mocked(openFileUploadDialog).mockResolvedValueOnce(['uploaded']);
  vi.spyOn(toastManager, 'success').mockImplementation(() => 'toast');
  const link = albumLink();
  const updated = { ...link, album: { ...link.album!, assetCount: 42 } };
  sdkMock.getMySharedLink.mockResolvedValue(updated);
  render(AlbumViewer, { sharedLink: link });
  await fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(screen.getByTestId('public-count')).toHaveTextContent('42');
  // Opening a photo loads the route again, from this copy.
  expect(getSharedLink()).toEqual(updated);
});

it('shows what a retried upload added (FL-2120)', async () => {
  vi.spyOn(toastManager, 'success').mockImplementation(() => 'toast');
  const link = albumLink();
  sdkMock.getMySharedLink.mockResolvedValue({ ...link, album: { ...link.album!, assetCount: 42 } });
  const album = render(AlbumViewer, { sharedLink: link });
  eventManager.emit('UploadRetry', Promise.resolve(['uploaded']));
  await waitFor(() => expect(screen.getByTestId('public-count')).toHaveTextContent('42'));
  album.unmount();

  sdkMock.getMySharedLink.mockClear();
  render(IndividualSharedViewer, { sharedLink: individualLink(), isOwned: false });
  eventManager.emit('UploadRetry', Promise.resolve([undefined]));
  await settle();
  expect(sdkMock.getMySharedLink).not.toHaveBeenCalled();
  eventManager.emit('UploadRetry', Promise.resolve(['uploaded']));
  await waitFor(() => expect(sdkMock.getMySharedLink).toHaveBeenCalledOnce());
});

it('shows visitors the link’s own description beside the album’s, once when they match (FL-2120)', () => {
  const link = albumLink();
  const album = { ...link.album!, description: 'About the album' };
  const view = render(AlbumViewer, { sharedLink: { ...link, album, description: 'Add your photos here' } });
  expect(screen.getByText('Add your photos here')).toBeInTheDocument();
  expect(screen.getByText('About the album')).toBeInTheDocument();
  view.unmount();
  render(AlbumViewer, { sharedLink: { ...link, album, description: 'About the album' } });
  expect(screen.getAllByText('About the album')).toHaveLength(1);
});

it.each(['current', 'replace', 'close', 'session', 'credentials'])(
  'keeps individual upload readback with its original link: %s',
  async (change) => {
    const pending = deferredPromise<string[]>();
    vi.mocked(openFileUploadDialog).mockReturnValueOnce(pending.promise);
    const params = vi.spyOn(authManager, 'params', 'get').mockReturnValue({ key: 'original', slug: undefined });
    sdkMock.getMySharedLink.mockResolvedValue(individualLink());
    const toast = vi.spyOn(toastManager, 'success').mockImplementation(() => 'toast');
    const view = render(IndividualSharedViewer, { sharedLink: individualLink(), isOwned: false });
    await fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    switch (change) {
      case 'replace': {
        await view.rerender({ sharedLink: individualLink() });
        break;
      }
      case 'close': {
        view.unmount();
        break;
      }
      case 'session': {
        authManager.reset();
        break;
      }
      // No default
    }
    if (change === 'credentials') {
      params.mockReturnValue({ key: 'replacement', slug: undefined });
    }
    pending.resolve(['uploaded']);
    await settle();
    expect(sdkMock.getMySharedLink).toHaveBeenCalledTimes(change === 'current' ? 1 : 0);
    if (change === 'current') {
      expect(sdkMock.getMySharedLink).toHaveBeenCalledWith({ key: 'original', slug: undefined });
    }
    expect(toast).toHaveBeenCalledTimes(change === 'current' ? 1 : 0);
  },
);

it.each(['current', 'replace', 'close', 'session'])(
  'keeps individual readback completion with its original link: %s',
  async (change) => {
    const link = individualLink();
    const pending = deferredPromise<typeof link>();
    vi.mocked(openFileUploadDialog).mockResolvedValueOnce(['uploaded']);
    sdkMock.getMySharedLink.mockReturnValueOnce(pending.promise);
    const toast = vi.spyOn(toastManager, 'success').mockImplementation(() => 'toast');
    const view = render(IndividualSharedViewer, { sharedLink: link, isOwned: false });
    await fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
    await waitFor(() => expect(sdkMock.getMySharedLink).toHaveBeenCalled());
    switch (change) {
      case 'replace': {
        await view.rerender({ sharedLink: individualLink() });
        break;
      }
      case 'close': {
        view.unmount();
        break;
      }
      case 'session': {
        authManager.reset();
        break;
      }
      // No default
    }
    pending.resolve({ ...link, description: 'Updated' });
    await settle();
    expect(toast).toHaveBeenCalledTimes(change === 'current' ? 1 : 0);
    if (change === 'current') {
      expect(screen.getByTestId('public-title')).toHaveTextContent('Updated');
    }
  },
);

it.each(['album', 'individual'])('suppresses %s upload errors after the viewer closes', async (kind) => {
  const pending = deferredPromise<string[]>();
  vi.mocked(openFileUploadDialog).mockReturnValueOnce(pending.promise);
  const view =
    kind === 'album'
      ? render(AlbumViewer, { sharedLink: albumLink() })
      : render(IndividualSharedViewer, { sharedLink: individualLink(), isOwned: false });
  await fireEvent.click(screen.getByRole('button', { name: 'Upload' }));
  view.unmount();
  pending.reject(new Error('Upload failed'));
  await settle();
  expect(handleError).not.toHaveBeenCalled();
});

it('suppresses a month-load failure after the album viewer closes', async () => {
  const pending = deferredPromise<void>();
  const load = vi.fn().mockReturnValueOnce(pending.promise);
  publicViewState.timeline = { months: [{ yearMonth: '2025-01', isLoaded: false }], loadTimelineMonth: load };
  const view = render(AlbumViewer, { sharedLink: albumLink() });
  await fireEvent.click(screen.getByRole('button', { name: 'Select all' }));
  await waitFor(() => expect(load).toHaveBeenCalled());
  view.unmount();
  pending.reject(new Error('Month load failed'));
  await settle();
  expect(handleError).not.toHaveBeenCalled();
});
