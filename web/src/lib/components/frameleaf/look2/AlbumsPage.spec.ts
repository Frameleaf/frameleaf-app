import { AlbumKind, AlbumUserRole, type AlbumTreeResponseDto } from '@frameleaf/sdk';
import { fireEvent, screen, waitFor, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import en from '$i18n/en.json';
import AlbumDirectory from '$lib/components/frameleaf/AlbumDirectory.svelte';
import { defaultLook2AlbumView } from '$lib/frameleaf/album-directory';
import { look } from '$lib/frameleaf/look.svelte';
import { pageFinder } from '$lib/frameleaf/page-finder.svelte';
import { look2AlbumsView } from '$lib/stores/preferences.store';
import { renderWithTooltips } from '$tests/helpers';
import { albumFactory } from '@test-data/factories/album-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';

const downloadArchive = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('$lib/utils/asset-utils', async (original) => ({
  ...(await original<typeof import('$lib/utils/asset-utils')>()),
  downloadArchive,
}));
vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/albums'), state: {} } }));
vi.mock('$app/navigation', () => ({
  goto: vi.fn(),
  replaceState: vi.fn(async () => {}),
  invalidate: vi.fn(),
  afterNavigate: vi.fn(),
  onNavigate: vi.fn(),
}));
vi.mock('$lib/managers/auth-manager.svelte', () => ({
  authManager: {
    user: { id: 'me', isAdmin: false, name: 'Me', email: 'me@example.com' },
    params: {},
    preferences: { albums: { pinned: [], pinnedCustomOrder: false } },
    captureSession: () => () => true,
  },
}));

const me = userAdminFactory.build({ id: 'me' });
const jamie = userAdminFactory.build({ id: 'jamie', name: 'Jamie' });
const owned = (overrides: Parameters<typeof albumFactory.build>[0]) =>
  albumFactory.build({ albumUsers: [{ user: me, role: AlbumUserRole.Owner }], assetCount: 3, ...overrides });

const trips = owned({ id: 'trips', albumName: 'Trips', kind: AlbumKind.Collection, assetCount: 0 });
const lake = owned({ id: 'lake', albumName: 'Lake', parentId: 'trips' });
const snow = owned({ id: 'snow', albumName: 'Snow' });
const jamies = albumFactory.build({
  id: 'jamies',
  albumName: 'Jamies photos',
  assetCount: 2,
  albumUsers: [
    { user: jamie, role: AlbumUserRole.Owner },
    { user: me, role: AlbumUserRole.Viewer },
  ],
});
const tree: AlbumTreeResponseDto = {
  collections: [{ collection: trips, albums: [lake], albumCount: 1, assetCount: 3 }],
  albums: [snow, jamies],
  spaces: [],
};

describe('the Albums page in Frameleaf 2.0 (FL-2485)', () => {
  beforeEach(() => {
    addMessages('dev', en);
    vi.stubGlobal('IntersectionObserver', undefined);
    look2AlbumsView.set({ ...defaultLook2AlbumView });
    vi.spyOn(look, 'isV2', 'get').mockReturnValue(true);
  });
  afterEach(() => vi.restoreAllMocks());

  const show = async () => {
    renderWithTooltips(AlbumDirectory, { tree, onRefresh: vi.fn() });
    await screen.findByRole('tab', { name: 'My Albums' });
  };

  it('shows collections as covers with their albums, then yours, then shared', async () => {
    await show();
    const collections = screen.getByRole('region', { name: 'Collections' });
    expect(within(collections).getByRole('link', { name: 'Open Lake' })).toHaveAttribute('href', '/albums/lake');
    expect(screen.getByRole('region', { name: 'Your Albums' })).toHaveTextContent('Snow');
    expect(screen.getByRole('region', { name: 'Shared' })).toHaveTextContent('Jamies photos');
  });

  it('opens a collection in place in the Advanced table', async () => {
    vi.spyOn(look, 'isAdvanced', 'get').mockReturnValue(true);
    await show();
    expect(screen.queryByText('Lake')).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: /Expand.*Trips|Show.*Trips/ }));
    expect(screen.getByText('Lake')).toBeInTheDocument();
  });

  it('keeps changing and sharing off when only an album of somebody else is chosen', async () => {
    await show();
    await fireEvent.click(screen.getByRole('checkbox', { name: 'Select “Jamies photos”' }));
    const bar = within(screen.getByRole('toolbar'));
    for (const name of ['Share', 'Delete']) {
      expect(bar.getByRole('button', { name })).toBeDisabled();
    }
    expect(bar.getByRole('button', { name: 'Download' })).toBeEnabled();

    await fireEvent.click(screen.getByRole('checkbox', { name: 'Select “Snow”' }));
    // Only the person's own album will go in.
    expect(bar.getByRole('button', { name: 'Share' })).toBeEnabled();
    expect(bar.getByRole('button', { name: 'Delete' })).toBeDisabled();
  });

  it('downloads the chosen albums as one', async () => {
    await show();
    await fireEvent.click(screen.getByRole('checkbox', { name: 'Select “Snow”' }));
    await fireEvent.click(screen.getByRole('checkbox', { name: 'Select “Jamies photos”' }));
    await fireEvent.click(within(screen.getByRole('toolbar')).getByRole('button', { name: 'Download' }));
    expect(downloadArchive).toHaveBeenCalledExactlyOnceWith(expect.any(String), { albumIds: ['snow', 'jamies'] });
  });

  it('puts the bar away when the last chosen album leaves the page', async () => {
    await show();
    await fireEvent.click(screen.getByRole('checkbox', { name: 'Select “Snow”' }));
    expect(screen.getByRole('toolbar')).toBeInTheDocument();
    pageFinder.current!.text = 'Lake'; // typed in the top bar
    await waitFor(() => expect(screen.queryByRole('toolbar')).toBeNull());
  });
});
