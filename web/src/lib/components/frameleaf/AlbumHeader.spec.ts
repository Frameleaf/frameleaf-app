import { AlbumKind, AlbumUserRole, LibraryScope, type AlbumResponseDto } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { init, register, waitLocale } from 'svelte-i18n';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { goto } from '$app/navigation';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { look } from '$lib/frameleaf/look.svelte';
import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
import { albumDetailsHidden, albumDetailsInAdvanced } from '$lib/stores/preferences.store';
import { albumFactory } from '@test-data/factories/album-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import AlbumHeader from './AlbumHeader.svelte';

vi.mock('$app/navigation', () => ({ goto: vi.fn(() => Promise.resolve()) }));

const { captureSession } = vi.hoisted(() => ({ captureSession: vi.fn(() => (): boolean => true) }));
vi.mock('$lib/managers/auth-manager.svelte', () => ({
  authManager: { user: { id: 'me', isAdmin: false, name: 'Me', email: 'me@example.com' }, params: {}, captureSession },
}));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({
  featureFlagsManager: { value: { map: false, prints: true } },
}));

const me = userAdminFactory.build({ id: 'me', name: 'Me' });
const jamie = userAdminFactory.build({ id: 'jamie', name: 'Jamie' });

/** An album of Jamie's (or mine) where "me" holds `role`. */
const albumAs = (role: AlbumUserRole, overrides: Partial<AlbumResponseDto> = {}) =>
  albumFactory.build({
    id: 'album-1',
    albumName: 'Summer',
    assetCount: 3,
    isActivityEnabled: true,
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
    ...overrides,
  });

const renderHeader = (album: AlbumResponseDto) =>
  render(AlbumHeader, {
    album,
    assetCount: album.assetCount,
    onAlbumChange: vi.fn(),
    onRefresh: vi.fn(),
    onAddPhotos: vi.fn(),
    onToggleActivity: vi.fn(),
  });

const openMore = async () => {
  await fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
  return within(await screen.findByRole('menu', { name: 'More actions' }));
};

/**
 * FL-53: the album detail header under each role. What a role may not do is not offered; the
 * server refuses the same things again. A role that changes while the page is open takes the
 * controls and any open dialog with it.
 */
describe('AlbumHeader', () => {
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
    albumDetailsHidden.set(false);
    sdkMock.getAlbumMapMarkers.mockResolvedValue([]);
    sdkMock.searchUsers.mockResolvedValue([]);
    sdkMock.getWorkflowCapabilities.mockResolvedValue({ sourceFilters: false } as never);
  });

  it.each([
    { desktop: true, role: AlbumUserRole.Owner, locked: false, visible: true },
    { desktop: false, role: AlbumUserRole.Owner, locked: false, visible: false },
    { desktop: true, role: AlbumUserRole.Viewer, locked: false, visible: false },
    { desktop: true, role: AlbumUserRole.Owner, locked: true, visible: false },
  ])(
    'offers offline originals only for unlocked owned albums in Desktop ($desktop/$role/$locked)',
    async ({ desktop, role, locked, visible }) => {
      const marker = '__FRAMELEAF_DESKTOP_OFFLINE_ALBUMS__';
      Reflect.set(globalThis, marker, desktop);
      try {
        renderHeader(albumAs(role, { kind: AlbumKind.Album, isLocked: locked }));
        const more = await openMore();
        expect(!!more.queryByRole('menuitem', { name: 'Keep Offline' })).toBe(visible);
      } finally {
        Reflect.deleteProperty(globalThis, marker);
      }
    },
  );

  it.each([true, false])(
    'hands a local album grant to Desktop only while the Photos session is current (%s)',
    async (current) => {
      const marker = '__FRAMELEAF_DESKTOP_LOCAL_OFFLINE_ALBUMS__';
      Reflect.set(globalThis, marker, true);
      captureSession.mockReturnValueOnce(() => current);
      const token = 'a'.repeat(43);
      const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ token }));
      const assign = vi.spyOn(location, 'assign').mockImplementation(() => {});
      try {
        renderHeader(albumAs(AlbumUserRole.Owner, { kind: AlbumKind.Album, isLocked: false }));
        const more = await openMore();
        await fireEvent.click(more.getByRole('menuitem', { name: 'Keep Offline' }));
        expect(fetch).toHaveBeenCalledWith('/api/albums/album-1/desktop-offline-grant', {
          method: 'POST',
          cache: 'no-store',
          signal: expect.any(AbortSignal),
        });
        if (current) {
          await waitFor(() =>
            expect(assign).toHaveBeenCalledWith(`/__frameleaf_desktop__/offline-albums/album-1#${token}`),
          );
        } else {
          await waitFor(() => expect(captureSession).toHaveBeenCalledOnce());
          expect(assign).not.toHaveBeenCalled();
        }
      } finally {
        assign.mockRestore();
        fetch.mockRestore();
        Reflect.deleteProperty(globalThis, marker);
      }
    },
  );

  it('opens a workflow draft for this editable album without adding any photos', async () => {
    sdkMock.getWorkflowCapabilities.mockResolvedValue({ sourceFilters: true } as never);
    renderHeader(albumAs(AlbumUserRole.Owner));
    const more = await openMore();
    await fireEvent.click(await more.findByRole('menuitem', { name: 'Automatically add matching photos' }));
    await waitFor(() => expect(goto).toHaveBeenCalled());
    const url = new URL(String(vi.mocked(goto).mock.calls[0][0]), 'https://frameleaf.test');
    expect(url.searchParams.get('workflowAlbum')).toBe('album-1');
    expect(url.searchParams.get('workflowName')).toBe('Summer');
    expect(sdkMock.addAssetsToAlbum).not.toHaveBeenCalled();
    expect(sdkMock.runWorkflow).not.toHaveBeenCalled();
  });

  it('gives a shared space opened in the library view its own header: Add matching…, invitations, details', async () => {
    renderHeader(albumAs(AlbumUserRole.Editor, { kind: AlbumKind.Space, albumName: 'Family' }));

    await fireEvent.click(screen.getByRole('button', { name: 'Add matching…' }));
    expect(await screen.findByRole('dialog', { name: 'Add everything matching' })).toBeInTheDocument();
    const more = await openMore();
    await fireEvent.click(more.getByRole('menuitem', { name: 'People, places and members' }));
    expect(goto).toHaveBeenCalledWith('/sharing/album-1');
  });

  it('says how many people a shared space has invited while nobody has joined', () => {
    render(AlbumHeader, {
      album: albumFactory.build({
        id: 'space-1',
        kind: AlbumKind.Space,
        albumUsers: [{ user: me, role: AlbumUserRole.Owner }],
      }),
      pendingInvites: 1,
      onAlbumChange: vi.fn(),
      onRefresh: vi.fn(),
    });
    expect(screen.getByRole('button', { name: /1 invited/ })).toBeInTheDocument();
    expect(screen.queryByText('Private · share it')).toBeNull();
  });

  it('offers the owner every control: add, upload, edit, share, activity and delete', async () => {
    renderHeader(albumAs(AlbumUserRole.Owner));

    await fireEvent.click(screen.getByRole('button', { name: 'Add photos' }));
    const add = within(await screen.findByRole('menu', { name: 'Add photos' }));
    expect(add.getByRole('menuitem', { name: /Upload from computer/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Share' })).toBeInTheDocument();
    // FL-1812: links are a tab of the Share dialog, not a button of their own
    expect(screen.queryByRole('button', { name: 'Links' })).toBeNull();
    expect(screen.getByRole('button', { name: /^Comments/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit title' })).toBeInTheDocument();

    const more = await openMore();
    expect(more.queryByRole('menuitem', { name: 'Export originals and metadata…' })).toBeInTheDocument();
    expect(more.getByRole('menuitem', { name: 'Edit details…' })).toBeInTheDocument();
    expect(more.getByRole('menuitem', { name: /Delete album/ })).toBeInTheDocument();
    expect(more.queryByRole('menuitem', { name: /Leave album/ })).toBeNull();
  });

  // FL-1066 / FL-1068 (approved mock FL-857): the Print group in More actions and clear top-level Order prints button.
  it('orders prints of the album from the toolbar button and More actions, and starts a photo book from it', async () => {
    sdkMock.searchAssets.mockResolvedValue({ assets: { items: [{ id: 'a' }, { id: 'b' }], nextPage: null } } as never);
    renderHeader(albumAs(AlbumUserRole.Owner));

    await fireEvent.click(screen.getByRole('button', { name: 'Order prints' }));
    await waitFor(() => expect(goto).toHaveBeenCalledWith('/prints?view=order&step=product&photos=a%2Cb'));
    expect(sdkMock.searchAssets).toHaveBeenCalledWith({
      metadataSearchDto: expect.objectContaining({ albumIds: ['album-1'], type: 'IMAGE' }),
    });

    let more = await openMore();
    expect(more.getByRole('group', { name: 'Print' })).toBeInTheDocument();
    await fireEvent.click(more.getByRole('menuitem', { name: 'Order prints' }));
    await waitFor(() => expect(goto).toHaveBeenCalledWith('/prints?view=order&step=product&photos=a%2Cb'));

    more = await openMore();
    await fireEvent.click(more.getByRole('menuitem', { name: 'Make a book' }));
    expect(goto).toHaveBeenCalledWith('/prints?view=book&source=album%3Aalbum-1');
  });

  it('disables Order prints when an album is empty', () => {
    renderHeader(albumAs(AlbumUserRole.Owner, { assetCount: 0 }));
    expect(screen.getByRole('button', { name: 'Order prints' })).toBeDisabled();
  });

  it('offers no Print group on a server without prints (FL-754)', async () => {
    featureFlagsManager.value.prints = false;
    renderHeader(albumAs(AlbumUserRole.Owner));
    const more = await openMore();
    expect(more.queryByRole('group', { name: 'Print' })).toBeNull();
    featureFlagsManager.value.prints = true;
  });

  it('offers no Print group in a shared space, and in a Locked album only to its owner', async () => {
    const { unmount } = renderHeader(albumAs(AlbumUserRole.Editor, { kind: AlbumKind.Space, albumName: 'Family' }));
    let more = await openMore();
    expect(more.queryByRole('menuitem', { name: 'Order prints' })).toBeNull();
    unmount();

    const member = renderHeader(albumAs(AlbumUserRole.Editor, { kind: AlbumKind.Album, isLocked: true }));
    more = await openMore();
    expect(more.queryByRole('menuitem', { name: 'Make a book' })).toBeNull();
    member.unmount();

    renderHeader(albumAs(AlbumUserRole.Owner, { kind: AlbumKind.Album, isLocked: true }));
    more = await openMore();
    expect(more.getByRole('menuitem', { name: 'Order prints' })).toBeInTheDocument();
    expect(more.getByRole('menuitem', { name: 'Make a book' })).toBeInTheDocument();
  });

  it('hides preservation export for a Locked album', async () => {
    renderHeader(albumAs(AlbumUserRole.Owner, { kind: AlbumKind.Album, isLocked: true }));
    const more = await openMore();
    expect(more.queryByRole('menuitem', { name: 'Export originals and metadata…' })).toBeNull();
  });

  it('lets an editor add, upload and edit, but not invite, manage links or delete', async () => {
    renderHeader(albumAs(AlbumUserRole.Editor));

    expect(screen.getByRole('button', { name: 'Add photos' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Share' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Members' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Links' })).toBeNull();
    expect(screen.getByRole('button', { name: /^Comments/ })).toBeInTheDocument();

    const more = await openMore();
    expect(more.queryByRole('menuitem', { name: 'Export originals and metadata…' })).toBeNull();
    expect(more.getByRole('menuitem', { name: 'Edit details…' })).toBeInTheDocument();
    expect(more.queryByRole('menuitem', { name: /Delete album/ })).toBeNull();
    expect(more.getByRole('menuitem', { name: /Leave album/ })).toBeInTheDocument();
  });

  it('shows a viewer the album and its activity, with nothing to add, upload, edit or invite', async () => {
    renderHeader(albumAs(AlbumUserRole.Viewer));

    expect(screen.queryByRole('button', { name: 'Add photos' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Share' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Links' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit title' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Members' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Comments/ })).toBeInTheDocument();
    expect(screen.getByText(/View only/)).toBeInTheDocument();

    const more = await openMore();
    expect(more.queryByRole('menuitem', { name: 'Export originals and metadata…' })).toBeNull();
    expect(more.queryByRole('menuitem', { name: 'Edit details…' })).toBeNull();
    expect(more.queryByRole('menuitem', { name: 'Options…' })).toBeNull();
    expect(more.getByRole('menuitem', { name: /Leave album/ })).toBeInTheDocument();
  });

  it('closes an editor-only dialog and drops the controls when the role is downgraded live', async () => {
    const { rerender } = renderHeader(albumAs(AlbumUserRole.Editor));

    const more = await openMore();
    await fireEvent.click(more.getByRole('menuitem', { name: 'Options…' }));
    expect(await screen.findByRole('dialog', { name: /Options/ })).toBeInTheDocument();

    // The owner makes "me" a viewer in another window; the page patches the album it holds.
    await rerender({ album: albumAs(AlbumUserRole.Viewer) });

    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Options/ })).toBeNull());
    expect(screen.queryByRole('button', { name: 'Add photos' })).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent(
      'Your access changed. You can view this album but not add to it.',
    );
  });

  it('says so when the role is raised live, and offers the controls again', async () => {
    const { rerender } = renderHeader(albumAs(AlbumUserRole.Viewer));

    await rerender({ album: albumAs(AlbumUserRole.Editor) });

    expect(await screen.findByRole('button', { name: 'Add photos' })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('You can now add photos and edit this album');
  });

  it('closes an open menu on Escape before the page sees it, even with focus outside (LIB-04)', async () => {
    // The album page's "go back" is an Escape shortcut on document.body (CommandPaletteDefaultProvider).
    const pageEscape = vi.fn();
    const onBody = (event: KeyboardEvent) => event.key === 'Escape' && !event.defaultPrevented && pageEscape();
    document.body.addEventListener('keydown', onBody);
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(Response.json({}))),
    );
    try {
      renderHeader(albumAs(AlbumUserRole.Owner));
      const escapeFromBody = async () => {
        // A click on a blank part of the popover leaves focus on the body, not inside it.
        (document.activeElement as HTMLElement | null)?.blur();
        await fireEvent.keyDown(document.body, { key: 'Escape' });
      };

      await openMore();
      await escapeFromBody();
      await waitFor(() => expect(screen.queryByRole('menu', { name: 'More actions' })).not.toBeInTheDocument());
      expect(pageEscape).not.toHaveBeenCalled();

      // With nothing open, Escape is the page's again.
      await fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(pageEscape).toHaveBeenCalledOnce();
    } finally {
      document.body.removeEventListener('keydown', onBody);
      vi.unstubAllGlobals();
    }
  });

  it('keeps activity reachable when comments are turned off, so likes and history stay visible', () => {
    renderHeader(albumAs(AlbumUserRole.Viewer, { isActivityEnabled: false }));
    expect(screen.getByRole('button', { name: /^Comments/ })).toBeInTheDocument();
  });

  it('offers Make a movie beside Slideshow, opening the sheet for this album (FL-561)', async () => {
    sdkMock.getMlCapabilities.mockResolvedValue({ workloads: [], studio: { generationWorker: true } } as never);
    renderHeader(albumAs(AlbumUserRole.Viewer));
    await fireEvent.click(screen.getByRole('button', { name: 'Make a movie' }));
    expect(await screen.findByRole('dialog', { name: 'Make a movie' })).toBeInTheDocument();
    expect(screen.getByText(/3 items · Frameleaf picks the best moments/)).toBeInTheDocument();
  });

  it('cannot make a movie of an empty album', () => {
    renderHeader(albumAs(AlbumUserRole.Owner, { assetCount: 0 }));
    expect(screen.getByRole('button', { name: 'Make a movie' })).toBeDisabled();
  });

  it('shows no separator above Leave when a viewer has nothing else in the menu', async () => {
    renderHeader(albumAs(AlbumUserRole.Viewer));
    const menu = await openMore();
    expect(menu.queryAllByRole('separator')).toHaveLength(0);
    expect(menu.getByRole('menuitem', { name: 'Leave album' })).toBeInTheDocument();
  });

  it('ends the breadcrumb with the album itself on a wide screen', () => {
    renderHeader(albumAs(AlbumUserRole.Owner, { albumName: 'All phone photos' }));
    const crumbs = screen.getByRole('navigation', { name: 'Breadcrumb' });
    expect(crumbs.querySelector('[aria-current="page"]')).toHaveTextContent('All phone photos');
  });

  it('hides the details on request and remembers it for the next album', async () => {
    const first = renderHeader(albumAs(AlbumUserRole.Owner, { description: 'Lake Louise' }));
    expect(screen.getByText('Lake Louise')).toBeInTheDocument();

    await fireEvent.click(screen.getByRole('button', { name: 'Hide details' }));
    expect(screen.queryByText('Lake Louise')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Summer' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show details' })).toHaveAttribute('aria-expanded', 'false');
    first.unmount();

    renderHeader(albumAs(AlbumUserRole.Owner, { id: 'album-2', description: 'Banff' }));
    expect(screen.queryByText('Banff')).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'Show details' }));
    expect(screen.getByText('Banff')).toBeInTheDocument();
  });

  it('keeps the dates to check in reach while the details are hidden', async () => {
    albumDetailsHidden.set(true);
    const onFixDates = vi.fn();
    render(AlbumHeader, {
      album: albumAs(AlbumUserRole.Owner),
      assetCount: 3,
      datesToCheck: 2,
      onFixDates,
      onAlbumChange: vi.fn(),
      onRefresh: vi.fn(),
      onAddPhotos: vi.fn(),
      onToggleActivity: vi.fn(),
    });
    await fireEvent.click(screen.getByRole('button', { name: /2 dates to check/ }));
    expect(onFixDates).toHaveBeenCalledOnce();
  });

  describe('on a phone', () => {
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

    // FL-1411 (M12): a long name was shown twice, as the last breadcrumb and as the title.
    it('stops the breadcrumb at the parent and leaves the name to the title', () => {
      const family = albumFactory.build({ id: 'family', albumName: 'Family', kind: AlbumKind.Collection });
      const album = albumAs(AlbumUserRole.Owner, { albumName: 'All phone photos', parentId: 'family' });
      render(AlbumHeader, { album, ancestors: [family], assetCount: 3, onAlbumChange: vi.fn(), onRefresh: vi.fn() });

      const crumbs = screen.getByRole('navigation', { name: 'Breadcrumb' });
      expect(
        within(crumbs)
          .getAllByRole('link')
          .map((link) => link.textContent?.trim()),
      ).toEqual(['Albums', 'Family']);
      expect(crumbs).not.toHaveTextContent('All phone photos');
      expect(crumbs.querySelector('[aria-current]')).toBeNull();
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('All phone photos');
    });

    // Approved template, CollectionHeader.jsx:1410-1510.
    it('keeps Add photos and Share in the row and moves everything else into "…"', async () => {
      renderHeader(albumAs(AlbumUserRole.Owner));

      const toolbar = screen.getByRole('toolbar');
      expect(within(toolbar).getByRole('button', { name: 'Add photos' })).toBeInTheDocument();
      expect(within(toolbar).getByRole('button', { name: 'Share' })).toBeInTheDocument();
      for (const name of ['Links', 'Slideshow', 'Download', /^Comments/]) {
        expect(within(toolbar).queryByRole('button', { name })).toBeNull();
      }

      const menu = await openMore();
      for (const name of ['Slideshow', 'Download', 'Comments']) {
        expect(menu.getByRole(name === 'Comments' ? 'menuitemcheckbox' : 'menuitem', { name })).toBeInTheDocument();
      }
      expect(menu.queryByRole('menuitem', { name: 'Links' })).toBeNull();
      expect(menu.getByRole('menuitem', { name: 'Delete album' })).toBeInTheDocument();
    });

    it('moves Map into the menu when the map is on', async () => {
      featureFlagsManager.value.map = true;
      try {
        renderHeader(albumAs(AlbumUserRole.Owner));
        expect(within(screen.getByRole('toolbar')).queryByRole('button', { name: 'Map' })).toBeNull();
        const menu = await openMore();
        // no located items yet, so it is offered but disabled, as the row button was
        expect(menu.getByRole('menuitem', { name: 'Map' })).toHaveAttribute('aria-disabled', 'true');
      } finally {
        featureFlagsManager.value.map = false;
      }
    });

    it("gives a viewer the album's actions in the menu, without links, and Leave as the danger item", async () => {
      renderHeader(albumAs(AlbumUserRole.Viewer));

      const toolbar = screen.getByRole('toolbar');
      expect(within(toolbar).queryByRole('button', { name: 'Add photos' })).toBeNull();
      expect(within(toolbar).getByRole('button', { name: 'Members' })).toBeInTheDocument();

      const menu = await openMore();
      expect(menu.queryByRole('menuitem', { name: 'Links' })).toBeNull();
      for (const name of ['Slideshow', 'Download']) {
        expect(menu.getByRole('menuitem', { name })).toBeInTheDocument();
      }
      const leave = menu.getByRole('menuitem', { name: 'Leave album' });
      expect(leave.querySelector('.danger-item')).not.toBeNull();
      // the moved actions, then Leave: one separator, never two in a row
      expect(menu.getAllByRole('separator')).toHaveLength(1);
    });

    // FL-1812, prototype CollectionHeader.jsx `group(`.
    it('puts the moved actions first, then the groups under their headings, and Delete last', async () => {
      renderHeader(albumAs(AlbumUserRole.Owner));
      const menu = await openMore();
      const labels = (root: HTMLElement) =>
        [...root.querySelectorAll('[role^="menuitem"]')].map((item) => item.textContent?.trim());
      const names = (group: string) => labels(menu.getByRole('group', { name: group }));
      expect(names('Organise')).toEqual(['New album', 'Add to a shared space…']);
      expect(names('Export')).toEqual(['Export originals and metadata…']);
      expect(names('Album settings')).toEqual([
        'Edit details…',
        'Icon and colour…',
        'Select cover…',
        'Options…',
        // FL-846: the owner of a plain album may hand it on
        'Transfer ownership…',
      ]);
      const all = labels(screen.getByRole('menu', { name: 'More actions' }));
      expect(all.slice(0, 3)).toEqual(['Slideshow', 'Make a movie', 'Download']);
      expect(all.indexOf('Download')).toBeLessThan(all.indexOf('New album'));
      expect(all.at(-1)).toBe('Delete album');
      // one separator, above the danger item
      expect(menu.getAllByRole('separator')).toHaveLength(1);
      expect(menu.getByRole('menuitem', { name: 'Delete album' }).querySelector('.danger-item')).not.toBeNull();
    });

    it('opens activity from the menu, counting comments and not likes (FL-2121)', async () => {
      const onToggleActivity = vi.fn();
      render(AlbumHeader, {
        album: albumAs(AlbumUserRole.Owner),
        assetCount: 3,
        likeCount: 2,
        commentCount: 1,
        onAlbumChange: vi.fn(),
        onRefresh: vi.fn(),
        onToggleActivity,
      });

      const menu = await openMore();
      await fireEvent.click(menu.getByRole('menuitemcheckbox', { name: 'Comments (1)' }));
      expect(onToggleActivity).toHaveBeenCalledOnce();
    });
  });

  describe('cover (FL-83 AL-13)', () => {
    it.each([
      [true, 'Cover follows the newest item'],
      [false, 'Cover updated'],
    ])('announces the saved cover (follows newest: %s)', async (coverFollowsNewest, message) => {
      const album = albumAs(AlbumUserRole.Owner);
      sdkMock.searchAssets.mockResolvedValue({
        assets: { items: [], count: 0, total: 0, facets: [], nextPage: null },
      } as never);
      sdkMock.updateAlbumInfo.mockResolvedValue({ ...album, coverFollowsNewest });
      const onAlbumChange = vi.fn();
      render(AlbumHeader, {
        album,
        assetCount: album.assetCount,
        onAlbumChange,
        onRefresh: vi.fn(),
        onAddPhotos: vi.fn(),
        onToggleActivity: vi.fn(),
      });

      const menu = await openMore();
      await fireEvent.click(menu.getByRole('menuitem', { name: 'Select cover…' }));
      await fireEvent.click(await screen.findByRole('button', { name: 'Use as cover' }));

      await waitFor(() => expect(onAlbumChange).toHaveBeenCalledWith(expect.objectContaining({ coverFollowsNewest })));
      // said in a toast, not in the line under the toolbar
      expect(await screen.findByText(message)).toBeInTheDocument();
    });
  });
});

it('counts bookmark items without enabling media actions for a bookmark-only album', () => {
  render(AlbumHeader, {
    album: albumAs(AlbumUserRole.Owner, { assetCount: 0 }),
    assetCount: 0,
    itemCount: 2,
    onAlbumChange: vi.fn(),
    onRefresh: vi.fn(),
  });
  expect(screen.getByText('2 items', { exact: true })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Download' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Slideshow' })).toBeDisabled();
});

it("hands Download to a Boards collection's dialog instead of downloading at once (FL-660)", async () => {
  const onDownload = vi.fn();
  render(AlbumHeader, {
    album: albumAs(AlbumUserRole.Owner),
    assetCount: 3,
    onAlbumChange: vi.fn(),
    onRefresh: vi.fn(),
    onDownload,
  });
  await fireEvent.click(screen.getByRole('button', { name: 'Download' }));
  expect(onDownload).toHaveBeenCalledOnce();
  expect(sdkMock.getDownloadInfo).not.toHaveBeenCalled();
});

/** Boards (README points 2, 8 and 22): icon and colour, the collections inside, and what Delete does. */
describe('AlbumHeader in Boards', () => {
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
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(Response.json({}))),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('opens "Icon and colour" from the icon tile and the menu, and saves both together', async () => {
    const album = albumAs(AlbumUserRole.Owner, { color: null, icon: null });
    sdkMock.updateAlbumInfo.mockResolvedValue({ ...album, color: 'purple' });
    const onAlbumChange = vi.fn();
    render(AlbumHeader, { album, assetCount: 3, onAlbumChange, onRefresh: vi.fn() });

    await fireEvent.click(screen.getByRole('button', { name: 'Change the icon and colour of Summer' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Icon and colour' }));
    expect(dialog.getByText(/for everyone it’s shared with\. They also show in Albums\./)).toBeInTheDocument();
    expect(dialog.getByRole('button', { name: 'Use the plain folder' })).toBeDisabled();
    await fireEvent.click(dialog.getByRole('radio', { name: 'Purple' }));
    expect(dialog.getByTestId('appearance-preview')).toHaveTextContent('Shown in Purple');
    expect(dialog.getByRole('button', { name: 'Use the plain folder' })).toBeEnabled();
    await fireEvent.click(dialog.getByRole('button', { name: 'Save' }));

    await waitFor(() =>
      expect(sdkMock.updateAlbumInfo).toHaveBeenCalledWith({
        id: 'album-1',
        updateAlbumDto: { icon: null, color: 'purple' },
      }),
    );
    expect(onAlbumChange).toHaveBeenCalledWith(expect.objectContaining({ color: 'purple' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Icon and colour' })).toBeNull());

    const menu = await openMore();
    expect(menu.getByRole('menuitem', { name: 'Icon and colour…' })).toBeInTheDocument();
  });

  it('clears both with "Use the plain folder"', async () => {
    const album = albumAs(AlbumUserRole.Owner, { color: 'teal', icon: 'mdiCameraBurst' });
    sdkMock.updateAlbumInfo.mockResolvedValue({ ...album, color: null, icon: null });
    render(AlbumHeader, { album, assetCount: 3, onAlbumChange: vi.fn(), onRefresh: vi.fn() });

    const menu = await openMore();
    await fireEvent.click(menu.getByRole('menuitem', { name: 'Icon and colour…' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Icon and colour' }));
    expect(dialog.getByRole('radio', { name: 'Teal' })).toBeChecked();
    await fireEvent.click(dialog.getByRole('button', { name: 'Use the plain folder' }));
    expect(dialog.getByRole('radio', { name: 'No colour' })).toBeChecked();
    await fireEvent.click(dialog.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(sdkMock.updateAlbumInfo).toHaveBeenCalledWith({
        id: 'album-1',
        updateAlbumDto: { icon: null, color: null },
      }),
    );
  });

  it('does not offer icon and colour to a viewer', async () => {
    renderHeader(albumAs(AlbumUserRole.Viewer));
    expect(screen.queryByRole('button', { name: /Change the icon and colour/ })).toBeNull();
    const menu = await openMore();
    expect(menu.queryByRole('menuitem', { name: 'Icon and colour…' })).toBeNull();
  });

  it('shows the collections inside as cards with their own mark and counts', () => {
    const parent = albumAs(AlbumUserRole.Owner, { kind: 'collection' as never });
    const mood = albumFactory.build({
      id: 'mood',
      albumName: 'Moodboard',
      parentId: 'album-1',
      assetCount: 4,
      color: 'teal',
    });
    const deep = albumFactory.build({ id: 'deep', albumName: 'Deep', parentId: 'mood' });
    const deeper = albumFactory.build({ id: 'deeper', albumName: 'Deeper', parentId: 'mood' });
    render(AlbumHeader, {
      album: parent,
      childAlbums: [mood],
      albums: [parent, mood, deep, deeper],
      assetCount: 4,
      onAlbumChange: vi.fn(),
      onRefresh: vi.fn(),
    });
    const card = screen.getByTestId('sub-collection-card');
    expect(card).toHaveAttribute('href', '/albums/mood');
    expect(card).toHaveTextContent('Moodboard');
    expect(card).toHaveTextContent('4 items · 2 inside');
    expect(card.querySelector('[data-color="teal"]')).not.toBeNull();
  });

  it('hides an empty sub-albums block and offers New album in the … menu (FL-707 item 11)', async () => {
    const album = albumAs(AlbumUserRole.Owner);
    render(AlbumHeader, { album, assetCount: 3, onAlbumChange: vi.fn(), onRefresh: vi.fn() });
    expect(screen.queryByRole('region', { name: 'Albums' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'New album' })).toBeNull();
    const menu = await openMore();
    expect(menu.getByRole('menuitem', { name: 'New album' })).toBeInTheDocument();
  });

  it('creates New album from a plain album next to it, in the same collection (FL-1126)', async () => {
    const family = albumFactory.build({ id: 'family', albumName: 'Family', kind: AlbumKind.Collection });
    const album = albumAs(AlbumUserRole.Owner, { parentId: 'family' });
    sdkMock.createAlbum.mockResolvedValue(albumFactory.build({ id: 'new', albumName: 'Hikes' }));
    render(AlbumHeader, { album, assetCount: 3, collections: [family], onAlbumChange: vi.fn(), onRefresh: vi.fn() });
    const menu = await openMore();
    await fireEvent.click(menu.getByRole('menuitem', { name: 'New album' }));
    const dialog = within(await screen.findByRole('dialog'));
    await fireEvent.input(dialog.getByRole('textbox', { name: 'Name' }), { target: { value: 'Hikes' } });
    await fireEvent.click(dialog.getByRole('button', { name: 'Create' }));
    await waitFor(() =>
      expect(sdkMock.createAlbum).toHaveBeenCalledWith({
        createAlbumDto: expect.objectContaining({ albumName: 'Hikes', parentId: 'family' }),
      }),
    );
  });

  it('creates New album at the top level when the plain album is in a collection you cannot edit', async () => {
    const album = albumAs(AlbumUserRole.Owner, { parentId: 'theirs' });
    sdkMock.createAlbum.mockResolvedValue(albumFactory.build({ id: 'new', albumName: 'Hikes' }));
    render(AlbumHeader, { album, assetCount: 3, collections: [], onAlbumChange: vi.fn(), onRefresh: vi.fn() });
    const menu = await openMore();
    await fireEvent.click(menu.getByRole('menuitem', { name: 'New album' }));
    const dialog = within(await screen.findByRole('dialog'));
    await fireEvent.input(dialog.getByRole('textbox', { name: 'Name' }), { target: { value: 'Hikes' } });
    await fireEvent.click(dialog.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(sdkMock.createAlbum).toHaveBeenCalled());
    expect(sdkMock.createAlbum.mock.calls.at(-1)?.[0].createAlbumDto.parentId).toBeUndefined();
  });

  it('keeps a Boards collection compact: Boards path, no empty albums strip, extras in the menu (FL-670)', async () => {
    const album = albumAs(AlbumUserRole.Owner, { libraryScope: LibraryScope.Design, description: '' });
    render(AlbumHeader, {
      album,
      uploadScope: LibraryScope.Design,
      assetCount: 3,
      onAlbumChange: vi.fn(),
      onRefresh: vi.fn(),
      onAddPhotos: vi.fn(),
      onSlideshow: vi.fn(),
    });
    expect(screen.getByRole('link', { name: 'Boards' })).toHaveAttribute('href', '/pro');
    expect(screen.queryByRole('region', { name: 'Collections' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'New album' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add photos' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Slideshow' })).toBeNull();
    expect(screen.queryByText('Add a description')).toBeNull();
    const menu = await openMore();
    // The prototype's collection menu (ProWorkspace.jsx "…"), worded for a collection; album extras stay out.
    expect(menu.getAllByRole('menuitem').map((item) => item.textContent?.trim())).toEqual([
      'New collection inside',
      'Rename',
      'Icon and colour…',
      'Move collection…',
      'Share…',
      'Download…',
      'Delete collection…',
    ]);
    expect(menu.queryByRole('menuitem', { name: 'Slideshow' })).toBeNull();
  });

  it('returns to Boards when deleting a Boards collection', async () => {
    sdkMock.deleteAlbum.mockResolvedValue(undefined as never);
    const album = albumAs(AlbumUserRole.Owner, { libraryScope: LibraryScope.Design, description: '' });
    render(AlbumHeader, {
      album,
      uploadScope: LibraryScope.Design,
      assetCount: 3,
      onAlbumChange: vi.fn(),
      onRefresh: vi.fn(),
      onAddPhotos: vi.fn(),
      onSlideshow: vi.fn(),
    });
    const menu = await openMore();
    await fireEvent.click(menu.getByRole('menuitem', { name: 'Delete collection…' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Delete “Summer”?' }));
    await fireEvent.click(dialog.getByRole('button', { name: 'Delete collection' }));
    await waitFor(() => expect(goto).toHaveBeenCalledWith('/pro'));
  });

  it('returns to shared spaces when deleting a design-scoped shared space', async () => {
    sdkMock.deleteAlbum.mockResolvedValue(undefined as never);
    const album = albumAs(AlbumUserRole.Owner, {
      libraryScope: LibraryScope.Design,
      kind: AlbumKind.Space,
      description: '',
    });
    render(AlbumHeader, {
      album,
      uploadScope: LibraryScope.Design,
      assetCount: 3,
      onAlbumChange: vi.fn(),
      onRefresh: vi.fn(),
      onAddPhotos: vi.fn(),
      onSlideshow: vi.fn(),
    });
    const menu = await openMore();
    await fireEvent.click(menu.getByRole('menuitem', { name: 'Delete shared space' }));
    const dialog = within(await screen.findByRole('dialog', { name: /Delete/i }));
    await fireEvent.click(dialog.getByRole('button', { name: /Delete/i }));
    await waitFor(() => expect(goto).toHaveBeenCalledWith('/sharing'));
  });

  it('spells out what Delete does: items stay, albums inside move up, people lose access', async () => {
    const brand = albumFactory.build({ id: 'brand', albumName: 'Brand refresh' });
    const album = albumAs(AlbumUserRole.Owner, {
      kind: 'collection' as never,
      parentId: 'brand',
      hasSharedLink: false,
    });
    const kids = [
      albumFactory.build({ id: 'm', albumName: 'Moodboard', parentId: 'album-1' }),
      albumFactory.build({ id: 't', albumName: 'Type', parentId: 'album-1' }),
    ];
    render(AlbumHeader, {
      album,
      ancestors: [brand],
      childAlbums: kids,
      assetCount: 3,
      itemCount: 3,
      onAlbumChange: vi.fn(),
      onRefresh: vi.fn(),
    });
    const menu = await openMore();
    await fireEvent.click(menu.getByRole('menuitem', { name: 'Delete collection' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Delete “Summer”?' }));
    const lines = dialog.getByTestId('delete-consequences');
    expect(lines).toHaveTextContent('The 3 items in it stay in your library.');
    expect(lines).toHaveTextContent('Moodboard and Type move up into Brand refresh.');
    expect(lines).toHaveTextContent('Jamie loses access to this collection.');
  });

  it('counts the albums in a shared space, and says Delete keeps them (FL-2257)', async () => {
    sdkMock.getSharedSpaceAlbums.mockResolvedValue({ albums: [] });
    const space = albumAs(AlbumUserRole.Owner, {
      kind: AlbumKind.Space,
      albumName: 'QA walk space',
      assetCount: 0,
      spaceAlbumCount: 1,
      spaceAlbumAssetCount: 4,
      hasSharedLink: false,
      albumUsers: [{ user: me, role: AlbumUserRole.Owner }],
    });
    renderHeader(space);
    expect(screen.getByText('4 items')).toBeInTheDocument();
    expect(screen.queryByText('Empty')).toBeNull();

    const menu = await openMore();
    await fireEvent.click(menu.getByRole('menuitem', { name: /^Delete/ }));
    const lines = within(await screen.findByRole('dialog')).getByTestId('delete-consequences');
    expect(lines).toHaveTextContent('The 1 album in it isn’t deleted.');
    expect(lines).not.toHaveTextContent('It has no items');
  });

  it('moves the albums inside to the top level when there is no parent', async () => {
    const album = albumAs(AlbumUserRole.Owner, {
      albumUsers: [{ user: me, role: AlbumUserRole.Owner }],
    });
    render(AlbumHeader, {
      album,
      childAlbums: [albumFactory.build({ id: 'm', albumName: 'Moodboard', parentId: 'album-1' })],
      assetCount: 1,
      onAlbumChange: vi.fn(),
      onRefresh: vi.fn(),
    });
    const menu = await openMore();
    await fireEvent.click(menu.getByRole('menuitem', { name: 'Delete album' }));
    const lines = within(await screen.findByRole('dialog')).getByTestId('delete-consequences');
    expect(lines).toHaveTextContent('The 1 item in it stays in your library.');
    expect(lines).toHaveTextContent('Moodboard moves up to the top level.');
    expect(lines).not.toHaveTextContent('access');
  });
  it("says a folder album follows its folder, and keeps the owner's changes (FL-838)", () => {
    renderHeader(
      albumAs(AlbumUserRole.Owner, {
        folderAlbum: { libraryId: 'library-1', folderPath: '/mnt/nas/Family photos/2026/Summer in the Rockies' },
      }),
    );

    expect(screen.getByTestId('album-folder-badge')).toHaveTextContent('Folder album');
    expect(
      screen.getByText(
        'Follows nas › Family photos › 2026 › Summer in the Rockies and updates at each folder check. A new name, photos you add and your cover are kept.',
      ),
    ).toBeInTheDocument();
    // Libraries is an administrator's page
    expect(screen.queryByRole('link', { name: 'Folder settings' })).toBeNull();
  });

  it('shows no folder badge on an ordinary album', () => {
    renderHeader(albumAs(AlbumUserRole.Owner));
    expect(screen.queryByTestId('album-folder-badge')).toBeNull();
  });
});

describe('AlbumHeader in the 2.0 look (FL-2499)', () => {
  let v2: { mockRestore: () => void };
  let advanced: { mockReturnValue: (value: boolean) => unknown; mockRestore: () => void };

  beforeEach(async () => {
    vi.clearAllMocks();
    albumDetailsHidden.set(false);
    albumDetailsInAdvanced.set(false);
    sdkMock.getAlbumMapMarkers.mockResolvedValue([]);
    sdkMock.getWorkflowCapabilities.mockResolvedValue({ sourceFilters: false } as never);
    v2 = vi.spyOn(look, 'isV2', 'get').mockReturnValue(true);
    advanced = vi.spyOn(look, 'isAdvanced', 'get').mockReturnValue(false);
    await look.loadShell();
  });
  afterEach(() => {
    v2.mockRestore();
    advanced.mockRestore();
  });

  const cover = () => document.querySelector<HTMLImageElement>('.fl2-cover img');

  it("draws the album's own cover behind its name, and only the name when the server sends none", async () => {
    sdkMock.getAssetThumbnailPath.mockImplementation((id) => `/assets/${id}/thumbnail`);
    const { rerender } = renderHeader(albumAs(AlbumUserRole.Owner, { albumThumbnailAssetId: 'cover-1' }));
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Summer');
    await waitFor(() => expect(cover()?.src).toContain('cover-1'));
    // A Locked cover the server no longer names (FL-2210) leaves with the album it re-sends.
    await rerender({ album: albumAs(AlbumUserRole.Owner, { albumThumbnailAssetId: null }) });
    expect(cover()).toBeNull();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Summer');
  });

  it('keeps a quiet row in Everyday and everything else in "…"', async () => {
    renderHeader(albumAs(AlbumUserRole.Owner));
    const row = within(screen.getByRole('toolbar'));
    for (const name of ['Add photos', 'Share', 'Slideshow', 'Comments']) {
      expect(row.getByRole('button', { name })).toBeInTheDocument();
    }
    expect(row.queryByRole('button', { name: 'Order prints' })).toBeNull();
    expect(screen.queryByRole('navigation')).toBeNull();
    const more = await openMore();
    for (const name of ['Make a movie', 'Download', 'Order prints', 'Icon and color…', 'Albums', 'Hide details']) {
      expect(more.getByRole('menuitem', { name })).toBeInTheDocument();
    }
    // The path's own links, so that they open in a new tab too.
    expect(more.getByRole('menuitem', { name: 'Albums' })).toHaveAttribute('href', '/albums');
  });

  it('is one row in Advanced, with its details when they are asked for', async () => {
    advanced.mockReturnValue(true);
    renderHeader(albumAs(AlbumUserRole.Owner, { albumThumbnailAssetId: 'cover-1', description: 'By the lake' }));
    expect(cover()).toBeNull();
    expect(screen.queryByText('By the lake')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Slideshow' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Share' })).toBeInTheDocument();
    const more = await openMore();
    expect(more.getByRole('menuitem', { name: 'Slideshow' })).toBeInTheDocument();
    await fireEvent.click(more.getByRole('menuitem', { name: 'Show details' }));
    expect(await screen.findByText('By the lake')).toBeInTheDocument();
  });

  it('says who shared the album in Advanced too, with its details hidden', () => {
    advanced.mockReturnValue(true);
    renderHeader(albumAs(AlbumUserRole.Viewer, { isSmart: true, icloudSharedAlbum: 'ended' as never }));
    expect(screen.getByText(/Shared by Jamie · View only/)).toBeInTheDocument();
    expect(screen.getByText('Smart')).toBeInTheDocument();
    expect(screen.getByTestId('album-icloud-shared-ended')).toBeInTheDocument();
    expect(screen.queryByText('3 items')).toBeNull();
    // The row may shorten the name; pointing at it gives all of it.
    expect(screen.getByTitle('Summer')).toContainElement(screen.getByRole('heading', { level: 1 }));
  });

  it("keeps the way to a smart album's suggestions in Advanced with its details hidden", async () => {
    advanced.mockReturnValue(true);
    sdkMock.getAllPeople.mockResolvedValue({ people: [], total: 0, hidden: 0 } as never);
    sdkMock.getAllTags.mockResolvedValue([]);
    sdkMock.getClassificationRule.mockResolvedValue({
      id: 'rule-1',
      enabled: true,
      personIds: [],
      tagIds: [],
      counts: { suggested: 4 },
    } as never);
    renderHeader(albumAs(AlbumUserRole.Owner, { isSmart: true, smartRuleId: 'rule-1' }));
    expect(await screen.findByRole('button', { name: /4 .*review/i })).toBeInTheDocument();
  });

  it.each([
    [undefined, 1],
    [{ tools: (() => {}) as never }, 0],
  ])('says "dates to check" once: not where the row\'s "…" has Fix dates (%#)', (head, shown) => {
    render(AlbumHeader, {
      album: albumAs(AlbumUserRole.Owner),
      assetCount: 3,
      datesToCheck: 2,
      onFixDates: vi.fn(),
      onAlbumChange: vi.fn(),
      onRefresh: vi.fn(),
      head,
    } as never);
    expect(screen.queryAllByTestId('frameleaf-dates-to-check')).toHaveLength(shown);
  });

  it('offers a viewer nothing that changes the album', async () => {
    renderHeader(albumAs(AlbumUserRole.Viewer));
    expect(screen.getByRole('button', { name: 'Members' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add photos' })).toBeNull();
    const more = await openMore();
    expect(more.queryByRole('menuitem', { name: /Edit details|Select cover|Icon and color|Delete/ })).toBeNull();
    expect(more.getByRole('menuitem', { name: 'Leave album' })).toBeInTheDocument();
  });

  it('leaves a Boards collection the header it has', () => {
    render(AlbumHeader, {
      album: albumAs(AlbumUserRole.Owner, { albumThumbnailAssetId: 'cover-1' }),
      assetCount: 3,
      uploadScope: LibraryScope.Design,
      onAlbumChange: vi.fn(),
      onRefresh: vi.fn(),
    } as never);
    expect(document.querySelector('.album-header')).not.toBeNull();
    expect(cover()).toBeNull();
  });

  it('shows the seven shared-space tabs when a space is opened at /albums/<id> in 2.0', async () => {
    renderHeader(albumAs(AlbumUserRole.Owner, { kind: AlbumKind.Space }));
    const tabs = await screen.findByRole('group', { name: /space|sections|panels|views/i });
    expect(within(tabs).getByRole('button', { name: 'Photos', pressed: true })).toBeInTheDocument();
    const membersTab = within(tabs).getByRole('button', { name: 'Members' });
    await fireEvent.click(membersTab);
    expect(goto).toHaveBeenCalledWith('/sharing/album-1?panel=members');
  });

  it('does not show shared-space tabs on a normal album in 2.0', async () => {
    renderHeader(albumAs(AlbumUserRole.Owner));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(document.querySelector('.fl2-album-space-tabs')).toBeNull();
  });
});
