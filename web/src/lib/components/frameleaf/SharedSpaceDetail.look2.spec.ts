import {
  AlbumKind,
  AlbumUserRole,
  NotificationType,
  type AlbumResponseDto,
  type AssetResponseDto,
  type NotificationDto,
} from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { init, register, waitLocale } from 'svelte-i18n';
import { goto } from '$app/navigation';
import en from '$i18n/en.json';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { look } from '$lib/frameleaf/look.svelte';
import { openNotification } from '$lib/frameleaf/notification-open';
import type { SpacePhotoSet } from '$lib/frameleaf/space-photos.svelte';
import { albumFactory } from '@test-data/factories/album-factory';
import { assetFactory } from '@test-data/factories/asset-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import SharedSpaceDetail from './SharedSpaceDetail.svelte';

const app = vi.hoisted(() => ({
  page: { url: new URL('http://localhost/sharing/space-1'), state: {} },
  timeline: undefined as { place?: string; photos: SpacePhotoSet } | undefined,
  viewer: undefined as { onAssetChange: (asset: AssetResponseDto) => void; onRemove: (id: string) => void } | undefined,
}));
vi.mock('$app/state', () => ({ page: app.page }));
vi.mock('$app/navigation', () => ({ goto: vi.fn(), replaceState: vi.fn(async () => {}) }));
vi.mock('$lib/managers/auth-manager.svelte', () => ({
  authManager: {
    user: { id: 'me', name: 'Me', email: 'me@example.com', isAdmin: false },
    params: {},
    preferences: { download: { archiveSize: 0, includeEmbeddedVideos: false } },
  },
}));
const { stub } = vi.hoisted(() => ({
  stub: async () => ({ default: (await import('$lib/../test-data/frameleaf/EmptyStub.svelte')).default }),
}));
vi.mock('./SharedSpaceTimeline.svelte', () => ({
  default: (_anchor: unknown, props: { place?: string; photos: SpacePhotoSet }) => void (app.timeline = props),
}));
vi.mock('./SharedSpaceNewSince.svelte', stub);
vi.mock('./SharedSpaceActivity.svelte', stub);
vi.mock('./SharedSpaceMembers.svelte', stub);
vi.mock('./SpaceMediaComments.svelte', stub);
vi.mock('./ResultsAssetViewer.svelte', () => ({
  default: (_anchor: unknown, props: NonNullable<typeof app.viewer>) => void (app.viewer = props),
}));
vi.mock('$lib/components/shared-components/map/Map.svelte', stub);

const me = userAdminFactory.build({ id: 'me', name: 'Me' });
const jamie = userAdminFactory.build({ id: 'jamie', name: 'Jamie' });

const spaceAs = (role: AlbumUserRole, extra: Partial<AlbumResponseDto> = {}): AlbumResponseDto =>
  albumFactory.build({
    id: 'space-1',
    albumName: 'Family',
    description: '',
    kind: AlbumKind.Space,
    assetCount: 12,
    albumUsers: [
      { user: me, role },
      { user: jamie, role: role === AlbumUserRole.Owner ? AlbumUserRole.Editor : AlbumUserRole.Owner },
    ],
    ...extra,
  });

const renderSpace = (space: AlbumResponseDto, search = '') => {
  app.page.url = new URL(`http://localhost/sharing/space-1${search}`);
  return render(SharedSpaceDetail, { props: { space, members: [], onRefresh: vi.fn() } });
};
const panel = () => document.querySelector<HTMLElement>('.panel')?.dataset.panel;
const tab = (name: string) =>
  within(screen.getByRole('group', { name: en.frameleaf_spaces_panels })).getByRole('button', { name });
const more = async () => {
  await fireEvent.click(within(screen.getByRole('toolbar')).getByRole('button', { name: 'More actions' }));
  const menu = await screen.findByRole('menu');
  return within(menu)
    .getAllByRole('menuitem')
    .map((item) => item.textContent?.trim());
};

describe('a shared space in Frameleaf 2.0 (FL-2499)', () => {
  beforeAll(async () => {
    await init({ fallbackLocale: 'en-US' });
    register('en-US', () => import('$i18n/en.json'));
    await waitLocale('en-US');
  });

  beforeEach(() => {
    vi.clearAllMocks();
    app.timeline = undefined;
    vi.spyOn(look, 'isV2', 'get').mockReturnValue(true);
    sdkMock.getAllSharedLinks.mockResolvedValue([]);
    sdkMock.getSharedSpaceChanges.mockResolvedValue({ changes: [] });
  });
  afterEach(() => vi.restoreAllMocks());

  it('leads with the way back, the name, what is in it and one button', async () => {
    renderSpace(spaceAs(AlbumUserRole.Owner));

    expect(screen.getByRole('link', { name: 'All Shared' })).toHaveAttribute('href', '/sharing');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Family');
    expect(screen.getByText('12 items')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open photos' })).toHaveAttribute('href', '/albums/space-1');
    expect(within(screen.getByRole('toolbar')).getAllByRole('button')).toHaveLength(1);
    // No empty "Add a description" line; it is written in Edit details.
    expect(screen.queryByText('Add a description')).toBeNull();

    await fireEvent.click(screen.getByRole('button', { name: '2 members' }));
    expect(panel()).toBe('members');
  });

  it('keeps every action of the owner, the editor and the viewer in "…"', async () => {
    const add = ['Select from library', 'Upload from computer', 'Add matching…'];
    const { unmount } = renderSpace(spaceAs(AlbumUserRole.Owner));
    expect(await more()).toEqual([...add, 'Links', 'Slideshow', 'Download', 'Edit details…', 'Delete shared space']);
    unmount();

    const editor = renderSpace(spaceAs(AlbumUserRole.Editor));
    expect(screen.getByText('Owned by Jamie')).toBeInTheDocument();
    expect(await more()).toEqual([...add, 'Slideshow', 'Download', 'Edit details…', 'Leave shared space']);
    editor.unmount();

    renderSpace(spaceAs(AlbumUserRole.Viewer));
    expect(screen.queryByRole('button', { name: 'Add photos' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit title' })).toBeNull();
    expect(await more()).toEqual(['Slideshow', 'Download', 'Leave shared space']);
  });

  it('opens Add matching from another tab, on the Photos tab it belongs to', async () => {
    renderSpace(spaceAs(AlbumUserRole.Owner), '?panel=members');
    expect(screen.queryByRole('button', { name: 'Add photos' })).toBeNull();

    await more();
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Add matching…' }));
    expect(panel()).toBe('timeline');
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });

  it.each(['albums', 'people', 'places', 'comments', 'activity', 'members'])('opens on ?panel=%s', (name) => {
    sdkMock.getAlbumMapMarkers.mockResolvedValue([]);
    renderSpace(spaceAs(AlbumUserRole.Viewer), `?panel=${name}`);
    expect(panel()).toBe(name);
  });

  it('opens a mention or a reply on Comments, not on Activity', async () => {
    await openNotification({
      type: NotificationType.SharedSpaceMention,
      data: JSON.stringify({ albumId: 'space-1' }),
    } as unknown as NotificationDto);
    expect(goto).toHaveBeenCalledWith('/sharing/space-1?panel=comments');
  });

  it('shows the photos of one place on Photos, and all of them again', async () => {
    const at = (id: string, city: string | null) => ({ id, city, state: null, country: null, lat: 1, lon: 1 });
    sdkMock.getAlbumMapMarkers.mockResolvedValue([
      at('a', 'Jasper'),
      at('b', 'Banff'),
      at('c', null),
      at('d', 'Banff'),
    ]);
    renderSpace(spaceAs(AlbumUserRole.Viewer), '?panel=places');

    const places = await screen.findAllByRole('listitem');
    expect(
      places.map((place) => within(place).getByRole('button').textContent?.replaceAll(/\s+/g, ' ').trim()),
    ).toEqual(['Banff 2 items', 'Jasper 1 item']);

    await fireEvent.click(within(places[0]).getByRole('button'));
    expect(panel()).toBe('timeline');
    expect(app.timeline?.place).toBe('Banff');
    // Only its own photos are asked for; the rest of the space is never gone through to find them.
    sdkMock.getAssetsInfo.mockResolvedValue({ assets: [assetFactory.build({ id: 'b' })] });
    await app.timeline?.photos.load(1);
    expect(sdkMock.getAssetsInfo).toHaveBeenCalledWith({ assetInfoBatchDto: { ids: ['b', 'd'] } });
    expect(app.timeline?.photos.exhausted).toBe(true);
    expect(sdkMock.searchAssets).not.toHaveBeenCalled();

    await fireEvent.click(screen.getByRole('button', { name: 'Show everything' }));
    expect(app.timeline?.place).toBeUndefined();
  });

  it('keeps what was removed or changed in a place that way under "Show everything"', async () => {
    const items = ['a', 'b', 'c', 'd'].map((id) => assetFactory.build({ id, isFavorite: false }));
    sdkMock.searchAssets.mockResolvedValue({
      assets: { items, nextPage: null, nextCursor: null, count: 4, total: 4, facets: [] },
      albums: { items: [], count: 0, total: 0, facets: [] },
    });
    sdkMock.getAssetsInfo.mockResolvedValue({ assets: items.slice(1) });
    sdkMock.getAlbumMapMarkers.mockResolvedValue(
      ['b', 'c', 'd'].map((id) => ({ id, city: 'Banff', state: null, country: null, lat: 1, lon: 1 })),
    );
    const shown = () => app.timeline?.photos.assets.map(({ id }) => id);
    renderSpace(spaceAs(AlbumUserRole.Owner));
    await app.timeline?.photos.load(1);
    expect(shown()).toEqual(['a', 'b', 'c', 'd']);

    await fireEvent.click(tab('Places'));
    await fireEvent.click(await screen.findByRole('button', { name: /Banff/ }));
    await app.timeline?.photos.load(1);
    expect(shown()).toEqual(['b', 'c', 'd']);

    // The selection bar, then the viewer.
    app.timeline?.photos.remove(['b']);
    app.viewer?.onRemove('c');
    app.viewer?.onAssetChange({ ...items[3], isFavorite: true });
    expect(shown()).toEqual(['d']);

    await fireEvent.click(screen.getByRole('button', { name: 'Show everything' }));
    expect(app.timeline?.place).toBeUndefined();
    expect(shown()).toEqual(['a', 'd']);
    expect(app.timeline?.photos.assets[1].isFavorite).toBe(true);
  });

  it('drops the place when another tab is opened', async () => {
    sdkMock.getAlbumMapMarkers.mockResolvedValue([
      { id: 'a', city: 'Jasper', state: null, country: null, lat: 1, lon: 1 },
    ]);
    renderSpace(spaceAs(AlbumUserRole.Viewer), '?panel=places');
    await fireEvent.click(await screen.findByRole('button', { name: /Jasper/ }));
    await fireEvent.click(tab('Comments'));
    await fireEvent.click(tab('Photos'));
    expect(app.timeline?.place).toBeUndefined();
  });

  it('lists the changes that can be undone on Activity, not on People', async () => {
    sdkMock.getSharedSpaceChanges.mockResolvedValue({
      changes: [
        {
          id: 'c1',
          actor: jamie,
          assetId: null,
          before: { name: '' },
          after: { name: 'Aunt Rosa' },
          canUndo: true,
          createdAt: new Date().toISOString(),
          personLinkId: 'p1',
          undoOfId: null,
          undone: false,
        },
      ],
    } as never);
    renderSpace(spaceAs(AlbumUserRole.Owner), '?panel=activity');
    expect(await screen.findByRole('heading', { name: 'Recent Changes' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument();

    await fireEvent.click(tab('People'));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull());
    expect(sdkMock.getSharedSpaceChanges).toHaveBeenCalledTimes(1);
  });
});
