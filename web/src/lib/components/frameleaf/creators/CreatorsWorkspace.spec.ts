import {
  MediaAuthenticationMethod,
  MediaFeedSupport,
  MediaIndividualSupport,
  MediaProtocolVersion,
  MediaImportItemState,
  MediaImportState,
  type MediaCapabilitiesDto,
  type MediaDownloadListDto,
} from '@frameleaf/sdk';
import { toastManager } from '@frameleaf/ui';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import en from '$i18n/en.json';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { creatorsStore } from '$lib/frameleaf/creators-store.svelte';
import { railSession } from '$lib/frameleaf/rail-session.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import CreatorsWorkspace from './CreatorsWorkspace.svelte';
import { creatorFixture, inspectionFixture } from './creators.fixture';

const app = vi.hoisted(() => ({ page: { url: new URL('http://localhost/pro?area=creators') } }));
vi.mock('$app/state', () => ({ page: app.page }));
vi.mock('$app/navigation', () => ({ goto: vi.fn(() => Promise.resolve()) }));

const capabilities = (change: Partial<MediaCapabilitiesDto> = {}): MediaCapabilitiesDto => ({
  authentication: [MediaAuthenticationMethod.Credentials],
  available: true,
  creatorFeeds: MediaFeedSupport.PerUrl,
  galleryDlVersion: '1',
  individualMedia: MediaIndividualSupport.InstalledExtractors,
  qualifiedProviders: [],
  reason: null,
  version: MediaProtocolVersion.$1,
  ytDlpVersion: '1',
  ...change,
});

const downloads = (
  imports: MediaDownloadListDto['imports'],
  change: Partial<MediaDownloadListDto> = {},
): MediaDownloadListDto => ({ imports, nextCursor: null, paused: false, counts: null, ...change });

beforeEach(() => {
  addMessages('dev', en);
  app.page.url = new URL('http://localhost/pro?area=creators');
  creatorsStore.reset();
  authManager.setUser(userAdminFactory.build());
  authManager.setPreferences(preferencesFactory.build());
  sdkMock.isHttpError.mockImplementation((error) => (error as { status?: number } | null)?.status !== undefined);
  sdkMock.getMediaCapabilities.mockResolvedValue(capabilities());
  sdkMock.getMediaCreators.mockResolvedValue({ creators: [creatorFixture()] });
  sdkMock.getMediaConnections.mockResolvedValue({ connections: [] });
  railSession.reset();
  sdkMock.getAlbumRail.mockResolvedValue({ albums: [] });
  sdkMock.getNewMediaCreatorItems.mockResolvedValue({ items: [] });
  sdkMock.getMediaDownloads.mockResolvedValue(downloads([]));
});

afterEach(() => {
  authManager.reset();
});

describe('CreatorsWorkspace', () => {
  it('lists every download on the Downloads page, with why a paused one stopped', async () => {
    const [file] = inspectionFixture().items;
    const paused = inspectionFixture({
      id: 'import-paused',
      albumId: 'album-1',
      state: MediaImportState.Paused,
      error: 'Media import could not continue; check access, destination and storage',
      items: [{ ...file, title: 'Sawmill clip' }],
    });
    const going = inspectionFixture({
      id: 'import-going',
      albumId: 'album-1',
      state: MediaImportState.Downloading,
      discovered: 2,
      saved: 1,
      items: [
        { ...file, id: 'a', title: 'Lake at first light', state: MediaImportItemState.Saved },
        { ...file, id: 'b', title: 'Trail sign in fog', state: MediaImportItemState.Discovered },
      ],
    });
    sdkMock.getMediaDownloads.mockResolvedValue(downloads([paused, going]));
    sdkMock.retryMediaImport.mockResolvedValue({ ...paused, state: MediaImportState.Queued, error: null });
    app.page.url = new URL('http://localhost/pro?area=creators&view=downloads');
    render(CreatorsWorkspace);

    expect(await screen.findByRole('heading', { level: 1, name: 'Downloads' })).toBeInTheDocument();
    const row = (await screen.findByText('Sawmill clip')).closest('tr')!;
    expect(within(row).getByText('Paused')).toBeInTheDocument();
    expect(within(row).getByText(/check access, destination and storage/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Waiting 1/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Needs you 1/ })).toBeInTheDocument();
    // the page is the whole list, so the tray is not drawn over it
    expect(screen.queryByRole('link', { name: 'See all downloads' })).not.toBeInTheDocument();

    await fireEvent.click(screen.getByRole('button', { name: 'Files in 2 items' }));
    expect(screen.getByText('Trail sign in fog')).toBeInTheDocument();

    await fireEvent.click(within(row).getByRole('button', { name: 'Try again' }));
    await waitFor(() =>
      expect(sdkMock.retryMediaImport).toHaveBeenCalledWith(expect.objectContaining({ id: 'import-paused' })),
    );
  });

  it('counts every file the Library holds, pauses all and carries on (FL-1745)', async () => {
    const [file] = inspectionFixture().items;
    const waiting = inspectionFixture({
      id: 'import-waiting',
      albumId: 'album-1',
      state: MediaImportState.Queued,
      items: [{ ...file, title: 'Milling the beams' }],
    });
    const stopped = inspectionFixture({
      id: 'import-stopped',
      albumId: 'album-1',
      state: MediaImportState.Paused,
      items: [{ ...file, title: 'Raising the frame' }],
    });
    const counts = { all: 1254, running: 2, waiting: 936, needs: 3, saved: 313 };
    sdkMock.getMediaDownloads.mockResolvedValue(
      downloads([waiting, stopped], { counts, nextCursor: 'import-stopped' }),
    );
    sdkMock.pauseMediaDownloads.mockResolvedValue({ paused: true });
    const said = vi.spyOn(toastManager, 'primary');
    app.page.url = new URL('http://localhost/pro?area=creators&view=downloads');
    render(CreatorsWorkspace);

    // the chips count files over every download, far more than the one row on the page
    expect(await screen.findByRole('button', { name: /All 1,254/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Waiting 936/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Needs you 3/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Saved 313/ })).toBeInTheDocument();
    // "Try all again" comes before "Pause all", as in the design
    const actions = screen.getByRole('button', { name: 'Pause all' }).parentElement!;
    expect(within(actions).getAllByRole('button')[0]).toHaveTextContent('Try all again');

    sdkMock.getMediaDownloads.mockResolvedValue(downloads([waiting], { counts, paused: true }));
    await fireEvent.click(screen.getByRole('button', { name: 'Pause all' }));
    await waitFor(() =>
      expect(sdkMock.pauseMediaDownloads).toHaveBeenCalledWith({ mediaDownloadsPauseDto: { paused: true } }),
    );
    expect(await screen.findByRole('button', { name: 'Carry on' })).toBeInTheDocument();
    expect(said).toHaveBeenCalledWith('Paused. Nothing new starts until you carry on.');

    sdkMock.pauseMediaDownloads.mockResolvedValue({ paused: false });
    sdkMock.getMediaDownloads.mockResolvedValue(downloads([waiting], { counts }));
    await fireEvent.click(screen.getByRole('button', { name: 'Carry on' }));
    await waitFor(() =>
      expect(sdkMock.pauseMediaDownloads).toHaveBeenLastCalledWith({ mediaDownloadsPauseDto: { paused: false } }),
    );
    expect(await screen.findByRole('button', { name: 'Pause all' })).toBeInTheDocument();
    expect(said).toHaveBeenLastCalledWith('Carrying on.');
  });

  it('reads further pages when asked, and one list from the Library when narrowed (FL-1745)', async () => {
    const [file] = inspectionFixture().items;
    const saved = (id: string, title: string, createdAt: string) =>
      inspectionFixture({
        id,
        albumId: 'album-1',
        createdAt,
        state: MediaImportState.Saved,
        items: [{ ...file, title, state: MediaImportItemState.Saved }],
      });
    sdkMock.getMediaDownloads.mockImplementation(({ cursor, show }) =>
      Promise.resolve(
        show
          ? downloads([saved('needy', 'Sawmill clip', '2026-10-01T10:00:00.000Z')])
          : cursor
            ? downloads([saved('older', 'Camp kitchen walkthrough', '2026-10-02T10:00:00.000Z')])
            : downloads([saved('newer', 'Above the tree line', '2026-10-03T10:00:00.000Z')], { nextCursor: 'newer' }),
      ),
    );
    app.page.url = new URL('http://localhost/pro?area=creators&view=downloads');
    const { unmount } = render(CreatorsWorkspace);

    expect(await screen.findByText('Above the tree line')).toBeInTheDocument();
    await fireEvent.click(await screen.findByRole('button', { name: 'Show more' }));
    expect(await screen.findByText('Camp kitchen walkthrough')).toBeInTheDocument();
    expect(screen.getByText('Above the tree line')).toBeInTheDocument();
    expect(sdkMock.getMediaDownloads).toHaveBeenCalledWith(
      expect.objectContaining({ cursor: 'newer' }),
      expect.anything(),
    );
    // that was the last page
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Show more' })).not.toBeInTheDocument());
    unmount();

    app.page.url = new URL('http://localhost/pro?area=creators&view=downloads&show=needs');
    render(CreatorsWorkspace);
    expect(await screen.findByText('Sawmill clip')).toBeInTheDocument();
    expect(sdkMock.getMediaDownloads).toHaveBeenCalledWith(
      expect.objectContaining({ show: 'needs' }),
      expect.anything(),
    );
    expect(screen.queryByText('Above the tree line')).not.toBeInTheDocument();
  });

  it('offers Sign in when the site asked for one, and Remove for what cannot come back (FL-1745)', async () => {
    const [file] = inspectionFixture().items;
    const signIn = inspectionFixture({
      id: 'import-sign-in',
      albumId: 'album-1',
      provider: 'twitter',
      state: MediaImportState.Failed,
      error: 'The provider requires a valid connection or session.',
      errorCode: 'authentication_required',
      items: [{ ...file, title: 'Sawmill clip' }],
    });
    const gone = inspectionFixture({
      id: 'import-gone',
      albumId: 'album-1',
      provider: 'twitter',
      state: MediaImportState.Failed,
      error: 'The provider did not return a complete media file.',
      errorCode: 'incomplete',
      items: [
        {
          ...file,
          title: 'Dog on the dock',
          state: MediaImportItemState.Failed,
          error: 'The provider returned no downloadable media.',
          errorCode: 'no_media',
        },
      ],
    });
    const newer = inspectionFixture({
      id: 'import-newer',
      albumId: 'album-1',
      state: MediaImportState.Paused,
      error: 'A reason only a newer Library knows.',
      errorCode: 'brand_new',
      items: [{ ...file, title: 'Morning paddle' }],
    });
    const done = inspectionFixture({
      id: 'import-done',
      albumId: 'album-1',
      state: MediaImportState.Saved,
      items: [{ ...file, title: 'Above the tree line', state: MediaImportItemState.Saved, assetId: 'asset-9' }],
    });
    sdkMock.getMediaDownloads.mockResolvedValue(downloads([signIn, gone, newer, done]));
    sdkMock.removeMediaImport.mockResolvedValue('' as never);
    const said = vi.spyOn(toastManager, 'primary');
    app.page.url = new URL('http://localhost/pro?area=creators&view=downloads');
    render(CreatorsWorkspace);

    // the reason is said in the app's words, not the Library's English sentence
    const asked = (await screen.findByText('Sawmill clip')).closest('tr')!;
    expect(within(asked).getByText('X asked for a sign-in.')).toBeInTheDocument();
    expect(within(asked).queryByText(/valid connection or session/)).not.toBeInTheDocument();
    expect(within(asked).queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
    await fireEvent.click(within(asked).getByRole('button', { name: 'Sign in' }));
    expect(creatorsStore.connectionsOpen).toBe(true);
    // back from the sign-in sheet, the download can be tried again
    expect(await within(asked).findByRole('button', { name: 'Try again' })).toBeInTheDocument();

    // a reason this app has no words for keeps the Library's own
    const unknown = screen.getByText('Morning paddle').closest('tr')!;
    expect(within(unknown).getByText('A reason only a newer Library knows.')).toBeInTheDocument();

    // a saved download needs nothing, and one that can be tried again offers only that (the design's one action)
    const finished = screen.getByText('Above the tree line').closest('tr')!;
    expect(within(finished).queryByRole('button')).not.toBeInTheDocument();
    expect(within(unknown).queryByRole('button', { name: 'Remove' })).not.toBeInTheDocument();

    const dead = screen.getByText('Dog on the dock').closest('tr')!;
    expect(within(dead).getByText(/The post may have been deleted/)).toBeInTheDocument();
    expect(within(dead).queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
    sdkMock.getMediaDownloads.mockResolvedValue(downloads([signIn, newer, done]));
    await fireEvent.click(within(dead).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(sdkMock.removeMediaImport).toHaveBeenCalledWith({ id: 'import-gone' }));
    await waitFor(() => expect(screen.queryByText('Dog on the dock')).not.toBeInTheDocument());
    expect(said).toHaveBeenCalledWith('Removed from the list.');
    // nothing that deletes a photo or video was asked for
    expect(sdkMock.deleteAssets).not.toHaveBeenCalled();
  });

  it('shows Home with everyone followed', async () => {
    render(CreatorsWorkspace);
    expect(await screen.findByRole('heading', { level: 1, name: 'Creators' })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Add from the web' })).toBeInTheDocument();
    expect(await screen.findByRole('link', { name: /Mara Ellis/ })).toHaveAttribute(
      'href',
      '/pro?area=creators&creator=creator-1',
    );
    // nothing has been downloaded, so no idle "Downloads, 0 running" tray floats over the page
    expect(screen.queryByRole('region', { name: 'Downloads' })).not.toBeInTheDocument();
  });

  it('shows the Downloads tray once there is a download', async () => {
    sdkMock.getMediaDownloads.mockResolvedValue(
      downloads([inspectionFixture({ id: 'import-going', albumId: 'album-1', state: MediaImportState.Downloading })]),
    );
    render(CreatorsWorkspace);
    expect(await screen.findByRole('region', { name: 'Downloads' })).toBeInTheDocument();
  });

  it('says Creators is unavailable on an older Library', async () => {
    sdkMock.getMediaCapabilities.mockRejectedValue({ status: 404 });
    render(CreatorsWorkspace);
    expect(await screen.findByText('Media downloads are unavailable on this Library.')).toBeInTheDocument();
    expect(sdkMock.getMediaCreators).not.toHaveBeenCalled();
    expect(screen.queryByRole('textbox', { name: 'Add from the web' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Downloads' })).not.toBeInTheDocument();
  });

  it('says the same when the Library has no creators endpoints', async () => {
    sdkMock.getMediaCreators.mockRejectedValue({ status: 404 });
    render(CreatorsWorkspace);
    expect(await screen.findByText('Media downloads are unavailable on this Library.')).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'Add from the web' })).not.toBeInTheDocument();
  });

  it('gives the Library’s reason when it cannot save from the web', async () => {
    sdkMock.getMediaCapabilities.mockResolvedValue(capabilities({ available: false, reason: 'yt-dlp is missing.' }));
    render(CreatorsWorkspace);
    expect(await screen.findByText('yt-dlp is missing.')).toBeInTheDocument();
    expect(sdkMock.getMediaCreators).not.toHaveBeenCalled();
  });

  it('offers to try again when the Library could not be asked', async () => {
    sdkMock.getMediaCapabilities.mockRejectedValue(new Error('offline'));
    render(CreatorsWorkspace);
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    expect(screen.getByRole('button', { name: /try again/i })).toBeInTheDocument();
  });
});
