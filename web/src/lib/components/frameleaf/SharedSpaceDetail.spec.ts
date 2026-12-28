import {
  AlbumKind,
  AlbumUserRole,
  type AlbumResponseDto,
  type SharedLinkResponseDto,
  type SharedSpaceActivityResponseDto,
} from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { tick } from 'svelte';
import { init, register, waitLocale } from 'svelte-i18n';
import { get } from 'svelte/store';
import { goto, replaceState } from '$app/navigation';
import en from '$i18n/en.json';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { addToAlbumTarget } from '$lib/frameleaf/add-to-album-target.svelte';
import { look } from '$lib/frameleaf/look.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';
import { SlideshowState, slideshowStore } from '$lib/stores/slideshow.store';
import { openFileUploadDialog } from '$lib/utils/file-uploader';
import { albumFactory } from '@test-data/factories/album-factory';
import { assetFactory } from '@test-data/factories/asset-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import SharedSpaceDetail from './SharedSpaceDetail.svelte';

const app = vi.hoisted(() => ({ page: { url: new URL('http://localhost/sharing/space-1'), state: {} } }));
vi.mock('$app/state', () => ({ page: app.page }));
vi.mock('$app/navigation', () => ({
  goto: vi.fn(),
  replaceState: vi.fn<(url: string | URL, state: App.PageState) => Promise<void>>(async () => {}),
}));
vi.mock('$lib/utils/file-uploader', () => ({ openFileUploadDialog: vi.fn(() => Promise.resolve([])) }));

let signedInId = 'me';
vi.mock('$lib/managers/auth-manager.svelte', () => ({
  authManager: {
    get user() {
      return { id: signedInId, name: 'Me', email: 'me@example.com', isAdmin: false };
    },
    params: {},
    preferences: { download: { archiveSize: 0, includeEmbeddedVideos: false } },
  },
}));

// The panels and the viewer have their own specs; here only the header is under test.
vi.mock('./SharedSpaceTimeline.svelte', async () => ({
  default: (await import('$lib/../test-data/frameleaf/EmptyStub.svelte')).default,
}));
vi.mock('./SharedSpaceNewSince.svelte', async () => ({
  default: (await import('$lib/../test-data/frameleaf/EmptyStub.svelte')).default,
}));
vi.mock('./SharedSpaceAddMatching.svelte', async () => ({
  default: (await import('$lib/../test-data/frameleaf/EmptyStub.svelte')).default,
}));
vi.mock('./SharedSpaceMap.svelte', async () => ({
  default: (await import('$lib/../test-data/frameleaf/EmptyStub.svelte')).default,
}));
vi.mock('./SharedSpaceActivity.svelte', async () => ({
  default: (await import('$lib/../test-data/frameleaf/EmptyStub.svelte')).default,
}));
vi.mock('./SharedSpaceMembers.svelte', async () => ({
  default: (await import('$lib/../test-data/frameleaf/EmptyStub.svelte')).default,
}));
vi.mock('./ResultsAssetViewer.svelte', async () => ({
  default: (await import('$lib/../test-data/frameleaf/EmptyStub.svelte')).default,
}));

const me = userAdminFactory.build({ id: 'me', name: 'Me' });
const jamie = userAdminFactory.build({ id: 'jamie', name: 'Jamie' });

const spaceAs = (role: AlbumUserRole): AlbumResponseDto =>
  albumFactory.build({
    id: 'space-1',
    albumName: 'Family',
    description: 'Everyone’s photos',
    kind: AlbumKind.Space,
    assetCount: 12,
    albumUsers:
      role === AlbumUserRole.Owner
        ? [
            { user: me, role: AlbumUserRole.Owner },
            { user: jamie, role: AlbumUserRole.Editor },
          ]
        : [
            { user: jamie, role: AlbumUserRole.Owner },
            { user: me, role },
          ],
  });

const activity = (unreadCount: number): SharedSpaceActivityResponseDto => ({
  events: [],
  hasMore: false,
  lastVisitedAt: null,
  unreadCount,
});

const renderSpace = (space: AlbumResponseDto, extra: Record<string, unknown> = {}) =>
  render(SharedSpaceDetail, { props: { space, members: [], onRefresh: vi.fn(), ...extra } });

const panel = () => document.querySelector<HTMLElement>('.panel')?.dataset.panel;

describe('SharedSpaceDetail header (FL-83 AL-42)', () => {
  beforeAll(async () => {
    await init({ fallbackLocale: 'en-US' });
    register('en-US', () => import('$i18n/en.json'));
    await waitLocale('en-US');
  });

  beforeEach(() => {
    vi.clearAllMocks();
    signedInId = 'me';
    app.page.url = new URL('http://localhost/sharing/space-1');
    sdkMock.getAllSharedLinks.mockResolvedValue([]);
    sdkMock.getAlbumIconCatalogue.mockResolvedValue({ version: '7.4.47', names: [], suggested: [] });
    sdkMock.searchAssets.mockResolvedValue({
      assets: { items: [assetFactory.build({ id: 'a1' })], nextPage: null, total: 1, count: 1, facets: [] },
    } as never);
    slideshowStore.slideshowState.set(SlideshowState.None);
  });

  it('shows the Shared spaces breadcrumb and the Shared space badge', () => {
    renderSpace(spaceAs(AlbumUserRole.Owner));

    const crumbs = within(screen.getByRole('navigation', { name: 'Breadcrumb' }));
    expect(crumbs.getByRole('link', { name: 'Shared spaces' })).toHaveAttribute('href', '/sharing');
    expect(crumbs.getByText('Family')).toHaveAttribute('aria-current', 'page');
    expect(screen.getByText('shared space', { selector: '.badge-pill' })).toBeInTheDocument();
  });

  it('edits the title and description in place, and offers the icon, for an owner or editor', async () => {
    sdkMock.updateAlbumInfo.mockResolvedValue({ ...spaceAs(AlbumUserRole.Owner), albumName: 'Family & friends' });
    const onRefresh = vi.fn();
    renderSpace(spaceAs(AlbumUserRole.Owner), { onRefresh });

    expect(screen.getByRole('button', { name: 'Change icon' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit description' })).toBeInTheDocument();

    await fireEvent.click(screen.getByRole('button', { name: 'Edit title' }));
    const field = screen.getByRole('textbox', { name: 'Edit title' });
    await fireEvent.input(field, { target: { value: 'Family & friends' } });
    await fireEvent.keyDown(field, { key: 'Enter' });

    await waitFor(() =>
      expect(sdkMock.updateAlbumInfo).toHaveBeenCalledWith({
        id: 'space-1',
        updateAlbumDto: { albumName: 'Family & friends' },
      }),
    );
    await waitFor(() => expect(onRefresh).toHaveBeenCalled());
  });

  it('keeps a viewer’s header read-only', () => {
    renderSpace(spaceAs(AlbumUserRole.Viewer));

    expect(screen.queryByRole('button', { name: 'Change icon' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit title' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add photos' })).toBeNull();
    expect(screen.getByRole('heading', { level: 1, name: 'Family' })).toBeInTheDocument();
    const toolbar = within(screen.getByRole('toolbar'));
    expect(toolbar.getByRole('button', { name: 'Members' })).toBeInTheDocument();
    expect(toolbar.queryByRole('button', { name: 'Share' })).toBeNull();
  });

  it('shows who it is shared with and opens the Members panel to manage them', async () => {
    renderSpace(spaceAs(AlbumUserRole.Owner));

    await fireEvent.click(screen.getByRole('button', { name: 'Shared with 1 person. Manage members' }));
    expect(panel()).toBe('members');
    expect(replaceState).toHaveBeenCalled();

    await fireEvent.click(screen.getByRole('button', { name: 'Map' }));
    expect(panel()).toBe('places');
    await fireEvent.click(screen.getByRole('button', { name: 'Share' }));
    expect(panel()).toBe('members');
  });

  it('takes the panel out of the address when Photos is chosen again (FL-2287)', async () => {
    // As SvelteKit does: a shallow replaceState changes the address bar, never `page.url`.
    vi.mocked(replaceState).mockImplementation(async (url) => {
      history.replaceState(null, '', url);
    });
    history.replaceState(null, '', '/sharing/space-1');
    renderSpace(spaceAs(AlbumUserRole.Owner));
    const sections = within(screen.getByRole('group', { name: 'Shared space sections' }));

    await fireEvent.click(sections.getByRole('button', { name: 'Members' }));
    expect(location.search).toBe('?panel=members');

    await fireEvent.click(sections.getByRole('button', { name: 'Photos' }));
    expect(panel()).toBe('timeline');
    expect(location.search).toBe('');
  });

  it('adds photos from the library or by uploading', async () => {
    renderSpace(spaceAs(AlbumUserRole.Owner));

    await fireEvent.click(screen.getByRole('button', { name: 'Add photos' }));
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Upload from computer' }));
    expect(openFileUploadDialog).toHaveBeenCalledWith({ albumId: 'space-1' });

    // Going somewhere else before the Library opens picks for no album.
    await fireEvent.click(screen.getByRole('button', { name: 'Add photos' }));
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Select from library' }));
    expect(goto).toHaveBeenCalledWith('/photos');
    await tick();
    expect(addToAlbumTarget.current).toBeUndefined();

    vi.mocked(goto).mockImplementationOnce(() => {
      app.page.url = new URL('http://localhost/photos');
      return Promise.resolve();
    });
    await fireEvent.click(screen.getByRole('button', { name: 'Add photos' }));
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Select from library' }));
    // The Library's selection bar adds straight to this space (FL-2121).
    await waitFor(() => expect(addToAlbumTarget.current?.id).toBe('space-1'));
    addToAlbumTarget.clear();
  });

  it('creates the first link, and lists them once there are some', async () => {
    const first = renderSpace(spaceAs(AlbumUserRole.Owner));
    await fireEvent.click(await screen.findByRole('button', { name: 'Create link' }));
    expect(await screen.findByRole('dialog', { name: 'Create shared link' })).toBeInTheDocument();
    expect(sdkMock.getAllSharedLinks).toHaveBeenCalledWith({ albumId: 'space-1' });
    first.unmount();

    sdkMock.getAllSharedLinks.mockResolvedValue([{ id: 'l1' }, { id: 'l2' }] as SharedLinkResponseDto[]);
    renderSpace(spaceAs(AlbumUserRole.Owner));
    await fireEvent.click(await screen.findByRole('button', { name: 'Links, 2' }));
    expect(goto).toHaveBeenCalledWith('/shared-links');
  });

  it('offers links to the owner only', async () => {
    renderSpace(spaceAs(AlbumUserRole.Editor));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Map' })).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /^(Create link|Links, \d+)$/ })).toBeNull();
    expect(sdkMock.getAllSharedLinks).not.toHaveBeenCalled();
  });

  it('opens the Comments panel from a Comments button that says how many entries are new (SHARING-P7)', async () => {
    renderSpace(spaceAs(AlbumUserRole.Owner), { activity: activity(3) });

    await fireEvent.click(screen.getByRole('button', { name: 'Comments, 3 new' }));
    expect(panel()).toBe('activity');
  });

  // Owner, 2026-10-16: the tab is "Comments", never "Activity", which is the app's own workspace.
  it('names the conversation tab Comments', async () => {
    renderSpace(spaceAs(AlbumUserRole.Owner));

    const sections = within(screen.getByRole('group', { name: 'Shared space sections' }));
    expect(sections.getByRole('button', { name: /^Comments/ })).toBeInTheDocument();
    expect(sections.queryByRole('button', { name: /Activity/ })).toBeNull();
    await fireEvent.click(sections.getByRole('button', { name: /^Comments/ }));
    expect(panel()).toBe('activity');
  });

  it('says how many are invited, not Private, while an invitation is waiting', async () => {
    const alone = { ...spaceAs(AlbumUserRole.Owner), albumUsers: [{ user: me, role: AlbumUserRole.Owner }] };
    renderSpace(alone, {
      members: [
        { user: me, role: AlbumUserRole.Owner, pending: false },
        { user: jamie, role: AlbumUserRole.Editor, pending: true, invitedAt: '2026-10-16T06:17:22.833Z' },
      ],
    });

    expect(screen.getByText('1 invited')).toBeInTheDocument();
    expect(screen.queryByText('Private · share it')).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: '1 invitation waiting. Open Members.' }));
    expect(panel()).toBe('members');
  });

  it('opens Add everything matching from a button on the Photos tab only (SHARING-P5)', async () => {
    renderSpace(spaceAs(AlbumUserRole.Owner));

    expect(screen.getByRole('button', { name: 'Add matching…' })).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Members' }));
    expect(screen.queryByRole('button', { name: 'Add matching…' })).toBeNull();
  });

  describe('on a phone (SHARING-P4)', () => {
    const phoneWidth = (query: string) => ({
      matches: query.includes('max-width: 700px'),
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    });

    beforeEach(() => {
      vi.mocked(matchMedia).mockImplementation(phoneWidth as never);
    });

    afterEach(() => {
      vi.mocked(matchMedia).mockImplementation(((query: string) => ({
        ...phoneWidth(query),
        matches: false,
      })) as never);
    });

    it('keeps Add photos and Share in the row and moves the rest into "…"', async () => {
      renderSpace(spaceAs(AlbumUserRole.Owner), { activity: activity(2) });

      const toolbar = within(screen.getByRole('toolbar'));
      expect(toolbar.getByRole('button', { name: 'Add photos' })).toBeInTheDocument();
      expect(toolbar.getByRole('button', { name: 'Share' })).toBeInTheDocument();
      for (const name of [/^(Create link|Links)/, 'Map', 'Slideshow', 'Download', /^Comments/]) {
        expect(toolbar.queryByRole('button', { name })).toBeNull();
      }

      await fireEvent.click(toolbar.getByRole('button', { name: 'More actions' }));
      const menu = within(await screen.findByRole('menu'));
      for (const name of ['Links', 'Map', 'Slideshow', 'Download']) {
        expect(menu.getByRole('menuitem', { name })).toBeInTheDocument();
      }
      await fireEvent.click(menu.getByRole('menuitemcheckbox', { name: 'Comments (2)' }));
      expect(panel()).toBe('activity');
    });
  });

  it('starts the slideshow in the space’s own viewer', async () => {
    renderSpace(spaceAs(AlbumUserRole.Owner));

    await fireEvent.click(screen.getByRole('button', { name: 'Slideshow' }));

    await waitFor(() => expect(goto).toHaveBeenCalledWith(expect.stringContaining('/sharing/space-1/photos/a1')));
    await waitFor(() => expect(get(slideshowStore.slideshowState)).toBe(SlideshowState.PlaySlideshow));
  });

  it('counts the albums linked into the space and what they hold, not "Empty" (FL-2261)', async () => {
    renderSpace({ ...spaceAs(AlbumUserRole.Owner), assetCount: 0, spaceAlbumCount: 1, spaceAlbumAssetCount: 4 });

    const summary = document.querySelector<HTMLElement>('.summary')!;
    expect(within(summary).getByText('1 album')).toBeInTheDocument();
    expect(within(summary).getByText('4 items')).toBeInTheDocument();
    expect(within(summary).queryByText('Empty')).toBeNull();

    await fireEvent.click(within(screen.getByRole('toolbar')).getByRole('button', { name: 'More actions' }));
    await fireEvent.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name: /^Delete/ }));
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByText('The 1 album in it isn’t deleted.')).toBeInTheDocument();
    expect(dialog.queryByText(/It has no items/)).toBeNull();
  });

  it('keeps Map, Slideshow and Download for a space that holds only linked albums (FL-2279)', () => {
    renderSpace({ ...spaceAs(AlbumUserRole.Owner), assetCount: 0, spaceAlbumCount: 1, spaceAlbumAssetCount: 4 });

    const toolbar = within(screen.getByRole('toolbar'));
    for (const name of ['Map', 'Slideshow', 'Download']) {
      expect(toolbar.getByRole('button', { name })).toBeEnabled();
    }
  });

  it('turns Map, Slideshow and Download off only when the space and its albums hold nothing', () => {
    renderSpace({ ...spaceAs(AlbumUserRole.Owner), assetCount: 0, spaceAlbumCount: 1, spaceAlbumAssetCount: 0 });

    const toolbar = within(screen.getByRole('toolbar'));
    for (const name of ['Map', 'Slideshow', 'Download']) {
      expect(toolbar.getByRole('button', { name })).toBeDisabled();
    }
  });

  it('counts its own items with the linked ones', () => {
    renderSpace({ ...spaceAs(AlbumUserRole.Owner), assetCount: 12, spaceAlbumCount: 2, spaceAlbumAssetCount: 3 });

    const summary = within(document.querySelector<HTMLElement>('.summary')!);
    expect(summary.getByText('2 albums')).toBeInTheDocument();
    expect(summary.getByText('15 items')).toBeInTheDocument();
  });

  it('goes back to the shared spaces when the open space is deleted elsewhere, as from the sidebar (FL-1244)', async () => {
    const space = spaceAs(AlbumUserRole.Owner);
    renderSpace(space);

    eventManager.emit('AlbumDelete', albumFactory.build({ id: 'another' }));
    expect(goto).not.toHaveBeenCalledWith('/sharing');

    eventManager.emit('AlbumDelete', space);
    await waitFor(() => expect(goto).toHaveBeenCalledWith('/sharing'));
  });

  it('has Comments and Activity as pages of their own in Frameleaf 2.0 only (FL-2485)', () => {
    const props = { space: spaceAs(AlbumUserRole.Viewer), members: [], activity: activity(0), onRefresh: vi.fn() };
    const panels = () =>
      within(screen.getByRole('group', { name: en.frameleaf_spaces_panels }))
        .getAllByRole('button')
        .map((button) => button.textContent?.trim());

    const { unmount } = render(SharedSpaceDetail, { props });
    expect(panels()).toEqual(['Photos', 'Albums', 'People', 'Places', 'Comments', 'Members']);
    unmount();

    const v2 = vi.spyOn(look, 'isV2', 'get').mockReturnValue(true);
    render(SharedSpaceDetail, { props });
    expect(panels()).toEqual(['Photos', 'Albums', 'People', 'Places', 'Comments', 'Activity', 'Members']);
    v2.mockRestore();
  });
});
