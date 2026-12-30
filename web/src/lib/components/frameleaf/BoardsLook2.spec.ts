import {
  AlbumKind,
  AlbumUserRole,
  AssetTypeEnum,
  LibraryAssetItemKind,
  LibraryBookmarkItemKind,
  LibraryScope,
  LibraryViewScope,
  LookDesign,
  LookView,
  PaletteStatus,
} from '@frameleaf/sdk';
import { toastManager } from '@frameleaf/ui';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/svelte';
import { flushSync } from 'svelte';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { emptyDiscoveryQuery } from '$lib/components/discovery/query';
import { boards2 } from '$lib/frameleaf/boards2.svelte';
import { boardsLibrary } from '$lib/frameleaf/boards-library.svelte';
import { creatorsStore } from '$lib/frameleaf/creators-store.svelte';
import { look } from '$lib/frameleaf/look.svelte';
import { endPhotoDrag, heldFiler, heldPhotos, startPhotoDrag } from '$lib/frameleaf/photo-drag';
import { railSession } from '$lib/frameleaf/rail-session.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { renderWithTooltips } from '$tests/helpers';
import { albumFactory } from '@test-data/factories/album-factory';
import { assetFactory } from '@test-data/factories/asset-factory';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import LibraryItemsView from './LibraryItemsView.svelte';
import BoardsCoverDrag from './look2/BoardsCoverDrag.svelte';
import BoardsLibraryItem from './look2/BoardsLibraryItem.svelte';
import BoardsLibrarySwitch from './look2/BoardsLibrarySwitch.svelte';
import BoardsMergeNote from './look2/BoardsMergeNote.svelte';

vi.mock('$app/navigation', async (original) => ({
  ...(await original<typeof import('$app/navigation')>()),
  goto: vi.fn(() => Promise.resolve()),
}));
vi.mock('$lib/components/frameleaf/ResultsAssetViewer.svelte', async () => ({
  default: (await import('@test-data/frameleaf/EmptyStub.svelte')).default,
}));

/**
 * FL-2493: Boards in 2.0 says and offers all that Boards does today. No message is loaded, so what is on the page is
 * its keys, and the two are compared with everything opened.
 */
const user = userAdminFactory.build();
const query = { ...emptyDiscoveryQuery(), filter: { libraryScope: LibraryViewScope.Design } };
const picture = assetFactory.build({
  id: 'photo',
  ownerId: user.id,
  type: AssetTypeEnum.Image,
  originalFileName: 'poster.png',
  libraryScope: LibraryScope.Design,
});
const bookmark = {
  id: 'book',
  ownerId: user.id,
  title: 'Reference',
  url: 'https://www.example.com/a',
  note: '',
  rating: null,
  previewAssetId: null,
  libraryScope: LibraryScope.Design,
};
const items = [
  { kind: LibraryAssetItemKind.Asset, asset: { ...picture, exifInfo: { rating: 4 } } },
  { kind: LibraryBookmarkItemKind.Bookmark, bookmark },
];
const collection = (id: string, parentId: string | null = null) => ({
  id,
  parentId,
  albumName: id,
  kind: AlbumKind.Album,
  role: AlbumUserRole.Owner,
  assetCount: 3,
  bookmarkCount: 1,
});

const words = () => {
  const found = new Set<string>();
  for (const element of document.querySelectorAll('body *')) {
    for (const node of element.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) {
        for (const key of node.textContent?.match(/[a-z]\w+/gi) ?? []) {
          found.add(key.toLowerCase());
        }
      }
    }
    for (const name of ['aria-label', 'placeholder', 'title']) {
      for (const key of element.getAttribute(name)?.match(/[a-z]\w+/gi) ?? []) {
        found.add(key.toLowerCase());
      }
    }
  }
  return found;
};
const seen = new Set<string>();
const look2 = async (view: LookView | null) => {
  await look.set(view ? { design: LookDesign.V2, view } : { design: LookDesign.Classic });
  await boards2.load();
  // Never the classic page compared with itself.
  expect(!!boards2.parts).toBe(!!view);
};
const open = (props: Record<string, unknown> = {}) =>
  renderWithTooltips(LibraryItemsView, { title: 'title', query, onQueryChange: vi.fn(), ...props } as never);
const tile = async (name = 'poster.png') => {
  await screen.findByTestId('boards-grid');
  return screen.getByTestId('boards-grid').querySelector<HTMLElement>(`[data-asset-id="${CSS.escape(name)}"]`)!;
};
/** In a browser the menu closes, and Svelte catches up, before the pressed choice runs. */
const choose = async (role: string, name: string | RegExp) => {
  const item = await screen.findByRole(role, { name });
  item.closest('[role="menu"]')!.addEventListener('click', () => flushSync(), { once: true });
  await fireEvent.click(item);
};
const remember = () => {
  for (const word of words()) {
    seen.add(word);
  }
};
/** Opens every menu and panel on the page in turn, and one item's selection, and remembers all that is said. */
const openEverything = async () => {
  await screen.findByTestId('boards-grid');
  remember();
  for (const button of document.querySelectorAll<HTMLElement>('.fl-items-heading, .fl-boards-toolbar')) {
    for (const trigger of button.querySelectorAll<HTMLElement>('[aria-haspopup]:not(.fl-boards-browse)')) {
      await fireEvent.click(trigger);
      await waitFor(() => expect(trigger.getAttribute('aria-expanded')).toBe('true'));
      remember();
      await fireEvent.click(trigger);
    }
  }
  await fireEvent.click(document.querySelector<HTMLElement>('.bg-check')!);
  await screen.findByText('frameleaf_boards_tag');
  for (const trigger of document.querySelectorAll<HTMLElement>('.fl-items-selection [aria-haspopup]')) {
    await fireEvent.click(trigger);
    remember();
    await fireEvent.click(trigger);
  }
  remember();
};

describe('Boards in Frameleaf 2.0', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    authManager.setUser(user);
    const preferences = preferencesFactory.build();
    authManager.setPreferences(preferences);
    sdkMock.updateMyPreferences.mockImplementation(({ userPreferencesUpdateDto }) =>
      Promise.resolve({ ...preferences, look: { ...preferences.look, ...userPreferencesUpdateDto.look } } as never),
    );
    sdkMock.getAllTags.mockResolvedValue([{ id: 'tag', value: 'packaging' }] as never);
    sdkMock.searchLibraryItems.mockResolvedValue({
      count: 2,
      countCapped: true,
      items,
      nextCursor: null,
    } as never);
    sdkMock.getBoardsLibrary.mockResolvedValue({ collections: [], creators: [], allCreators: false, updating: false });
    sdkMock.getPartners.mockResolvedValue([]);
    railSession.albums[LibraryViewScope.Design] = {
      records: [collection('brand'), collection('spring', 'brand')],
    } as never;
    vi.spyOn(railSession, 'fullAlbums').mockResolvedValue([
      { ...collection('brand'), coverAssetIds: ['a', 'b', 'c', 'd'] },
    ] as never);
    vi.spyOn(creatorsStore, 'ensure').mockResolvedValue(undefined as never);
  });
  afterEach(async () => {
    await look.set({ design: LookDesign.Classic });
    delete railSession.albums[LibraryViewScope.Design];
    authManager.reset();
  });

  /** Said another way in 2.0: each with where it is there. */
  const ELSEWHERE: Record<string, string> = {
    frameleaf_boards_search: 'the top bar’s search box, and its words as a label on the page',
    frameleaf_boards_search_hint: 'as above',
    frameleaf_boards_colour: 'the first part of Filter',
    frameleaf_boards_size_and_shape: 'the third part of Filter, whose own headings say it',
    frameleaf_boards_rating_any: 'pressing the chosen rating again, or its label’s cross',
    frameleaf_boards_tags_any: 'pressing the chosen tag again, or its label’s cross',
    frameleaf_boards_colour_find: 'the heading inside Filter',
    done: 'Filter applies each choice at once, and closes by a press elsewhere or Escape',
    frameleaf_boards_rating_min_short: 'the label says it in search’s own words',
    frameleaf_boards_remove_colour_filter: 'the label’s cross: frameleaf_search_remove_filter',
    frameleaf_boards_remove_rating_filter: 'as above',
    frameleaf_boards_remove_tag_filter: 'as above',
    frameleaf_boards_all_items: 'pressing the chosen type again, or its label’s cross',
  };

  it.each([
    ['nothing filtered', {}],
    [
      'filters on',
      {
        query: {
          ...query,
          filter: { ...query.filter, color: { hex: '#ff0000' }, rating: { gte: 4 }, tagIds: { any: ['tag'] } },
        },
      },
    ],
  ])('offers everything Boards offers today, with %s', async (_, props) => {
    const said: Set<string>[] = [];
    for (const view of [null, LookView.Everyday, LookView.Advanced]) {
      await look2(view);
      seen.clear();
      open(props);
      await openEverything();
      said.push(new Set(seen));
      cleanup();
      sessionStorage.clear();
    }
    const [today, ...in2] = said;
    expect(today.size).toBeGreaterThan(40);
    if ('query' in props) {
      expect(in2.every((words) => words.has('frameleaf_search_remove_filter'))).toBe(true);
    }
    for (const words of in2) {
      expect([...today].filter((key) => !words.has(key) && !Object.hasOwn(ELSEWHERE, key)).sort()).toEqual([]);
    }
  });

  it.each([
    ['first', {}],
    ['collection', { album: collection('brand') }],
    ['unfiled', { query: { ...query, filter: { ...query.filter, hasAlbums: { eq: false } } } }],
    ['color', { query: { ...query, filter: { ...query.filter, color: { hex: '#ff0000' } } } }],
    ['search', { query: { ...query, filter: { ...query.filter, rating: { gte: 5 } } } }],
    ['failed', {}],
  ])('says the same when there is nothing to show: %s', async (kind, props) => {
    const said: string[] = [];
    for (const view of [null, LookView.Everyday, LookView.Advanced]) {
      await look2(view);
      if (kind === 'failed') {
        sdkMock.searchLibraryItems.mockRejectedValue(new Error('offline'));
      } else {
        sdkMock.searchLibraryItems.mockResolvedValue({ count: 0, countCapped: false, items: [], nextCursor: null });
      }
      open(props);
      const area = document.querySelector<HTMLElement>('.fl-items-scroll')!;
      await waitFor(() =>
        expect(area.textContent).toMatch(
          kind === 'failed'
            ? /frameleaf_pro_load_failed/
            : new RegExp(`frameleaf_boards_empty_(${kind === 'color' ? 'colour' : kind}_)?title`),
        ),
      );
      const shown = [...area.children].filter((part) => !part.matches('.fl2-bd-part'));
      said.push(shown.map((part) => part.textContent?.trim()).join('|'));
      cleanup();
      sessionStorage.clear();
    }
    expect(said[1]).toBe(said[0]);
    expect(said[2]).toBe(said[0]);
  });

  it('leads with the collections in Everyday and not in Advanced, and not while something is filtered', async () => {
    await look2(LookView.Everyday);
    open();
    const cover = await screen.findByTestId('boards-cover');
    await waitFor(() => expect(cover.querySelectorAll('img')).toHaveLength(4));
    // Only those at the top, by the name their owner typed.
    expect(within(cover).getByText('brand')).toBeInTheDocument();
    cleanup();
    open({ query: { ...query, filter: { ...query.filter, rating: { gte: 4 } } } });
    await screen.findByTestId('boards-grid');
    expect(screen.queryByTestId('boards-cover')).toBeNull();
    cleanup();
    await look2(LookView.Advanced);
    open();
    await screen.findByTestId('boards-grid');
    expect(screen.queryByTestId('boards-cover')).toBeNull();
  });

  it('keeps the stars off the tiles until Show Stars is on, which Advanced alone offers', async () => {
    await look2(LookView.Advanced);
    open();
    await tile('photo');
    expect(document.querySelector('.bg-rating')).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_boards_view_options' }));
    await fireEvent.click(await screen.findByRole('checkbox', { name: /frameleaf_boards2_show_stars/i }));
    await waitFor(() => expect(document.querySelector('.bg-rating')).not.toBeNull());
    await fireEvent.click(screen.getByRole('checkbox', { name: /frameleaf_boards2_show_stars/i }));
  });

  it('acts on the pressed item alone and keeps the selection beside it', async () => {
    await look2(LookView.Everyday);
    open();
    const photo = await tile('photo');
    const link = await tile('bookmark:book');
    await fireEvent.click(link.querySelector('.bg-check')!);
    await fireEvent.contextMenu(photo, { clientX: 10, clientY: 10 });
    sdkMock.updateAssets.mockResolvedValue(undefined as never);
    await choose('menuitemcheckbox', /frameleaf_boards2_show_in_library/);
    await waitFor(() => expect(sdkMock.updateAssets).toHaveBeenCalled());
    expect(JSON.stringify(sdkMock.updateAssets.mock.lastCall)).toContain('"photo"');
    expect(JSON.stringify(sdkMock.updateAssets.mock.lastCall)).toContain('"both"');
    expect(link.querySelector('.bg-check')).toHaveAttribute('aria-checked', 'true');
    // The bar below is about the selection again, not about the item of the menu.
    await waitFor(() => expect(screen.getByText('frameleaf_boards_move_to_trash')).toBeEnabled());
    sdkMock.trashBookmark.mockResolvedValue(undefined as never);
    sdkMock.deleteAssets.mockResolvedValue(undefined as never);
    await fireEvent.click(screen.getByText('frameleaf_boards_move_to_trash'));
    await waitFor(() => expect(sdkMock.trashBookmark).toHaveBeenCalledExactlyOnceWith({ id: 'book' }));
    expect(sdkMock.deleteAssets).not.toHaveBeenCalled();
  });

  it('opens the menu from the keyboard, and finds similar colors', async () => {
    await look2(LookView.Everyday);
    const onQueryChange = vi.fn();
    open({ onQueryChange });
    const photo = await tile('photo');
    await fireEvent.keyDown(photo.querySelector('.bg-open')!, { key: 'F10', shiftKey: true });
    sdkMock.getAssetPalette.mockResolvedValue({
      status: PaletteStatus.Ready,
      swatches: [{ hex: '#336699', weight: 0.6 }],
    } as never);
    await choose('menuitem', 'frameleaf_boards2_similar_colors');
    await waitFor(() =>
      expect(onQueryChange).toHaveBeenLastCalledWith(
        expect.objectContaining({
          filter: expect.objectContaining({ color: expect.objectContaining({ hex: '#336699' }) }),
        }),
      ),
    );
  });

  it('selects all with Ctrl+A, clears with Escape, and drags the whole selection', async () => {
    await look2(LookView.Advanced);
    open();
    const photo = await tile('photo');
    await fireEvent.keyDown(document.body, { key: 'a', ctrlKey: true });
    await waitFor(() => expect(document.querySelectorAll('.bg-check[aria-checked="true"]')).toHaveLength(2));
    await fireEvent.dragStart(photo);
    expect(await heldPhotos()).toEqual(['photo', 'bookmark:book']);
    // Let go on a collection: links go there too, and a failure is said on the page, never as "Added".
    const keys = ['photo', 'bookmark:book'];
    sdkMock.getAuthStatus.mockResolvedValue({ pinCode: true } as never);
    sdkMock.addAssetsToAlbum.mockResolvedValue([{ id: 'photo', success: true }] as never);
    sdkMock.addBookmarksToAlbum.mockResolvedValue([{ id: 'book', success: false }] as never);
    await heldFiler(keys)!(keys, 'brand');
    expect(await screen.findByText('frameleaf_pro_organization_failed')).toBeInTheDocument();
    sdkMock.addBookmarksToAlbum.mockResolvedValue([{ id: 'book', success: true }] as never);
    await heldFiler(keys)!(keys, 'brand');
    await waitFor(() => expect(screen.queryByText('frameleaf_pro_organization_failed')).toBeNull());
    expect(sdkMock.addBookmarksToAlbum).toHaveBeenLastCalledWith({ id: 'brand', bookmarkIdsDto: { ids: ['book'] } });
    await fireEvent.dragEnd(photo);
    await fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() => expect(document.querySelectorAll('.bg-check[aria-checked="true"]')).toHaveLength(0));
  });

  it('acts only on what is selected and still shown (menu, drag and the bar)', async () => {
    await look2(LookView.Advanced);
    const { rerender } = open();
    await fireEvent.click((await tile('photo')).querySelector('.bg-check')!);
    await fireEvent.click((await tile('bookmark:book')).querySelector('.bg-check')!);
    sdkMock.searchLibraryItems.mockResolvedValue({
      count: 1,
      countCapped: false,
      items: [items[0]],
      nextCursor: null,
    } as never);
    await rerender({ query: { ...query, filter: { ...query.filter, rating: { gte: 4 } } } } as never);
    await waitFor(() => expect(document.querySelectorAll('.bg-tile')).toHaveLength(1));
    const photo = await tile('photo');
    await fireEvent.dragStart(photo);
    expect(await heldPhotos()).toEqual(['photo']);
    await fireEvent.dragEnd(photo);
    sdkMock.updateAssets.mockResolvedValue(undefined as never);
    await fireEvent.contextMenu(photo, { clientX: 10, clientY: 10 });
    await choose('menuitemcheckbox', /frameleaf_boards2_show_in_library/);
    await waitFor(() => expect(sdkMock.updateAssets).toHaveBeenCalled());
    expect(JSON.stringify(sdkMock.updateAssets.mock.lastCall)).toContain('["photo"]');
    // It was acted on by itself, so the selection is still there, and the bar acts on what is shown of it.
    sdkMock.deleteAssets.mockResolvedValue(undefined as never);
    await waitFor(() => expect(screen.getByText('frameleaf_boards_move_to_trash')).toBeEnabled());
    await fireEvent.click(screen.getByText('frameleaf_boards_move_to_trash'));
    await waitFor(() => expect(sdkMock.deleteAssets).toHaveBeenCalled());
    expect(sdkMock.trashBookmark).not.toHaveBeenCalled();
  });

  it('has no bar left when a filter hides all that is selected (FL-2512)', async () => {
    await look2(LookView.Everyday);
    const { rerender } = open();
    await fireEvent.click((await tile('photo')).querySelector('.bg-check')!);
    expect(await screen.findByText('frameleaf_boards_move_to_trash')).toBeInTheDocument();
    sdkMock.searchLibraryItems.mockResolvedValue({
      count: 1,
      countCapped: false,
      items: [items[1]],
      nextCursor: null,
    } as never);
    await rerender({ query: { ...query, filter: { ...query.filter, rating: { gte: 1 } } } } as never);
    await waitFor(() => expect(screen.queryByText('frameleaf_boards_move_to_trash')).toBeNull());
  });

  it('takes an item out of a collection with Undo, which puts back only what came out (FL-2512)', async () => {
    await look2(LookView.Everyday);
    const show = vi.spyOn(toastManager, 'show').mockImplementation(() => undefined as never);
    sdkMock.removeAssetFromAlbum.mockResolvedValue([{ id: 'photo', success: true }]);
    sdkMock.addAssetsToAlbum.mockResolvedValue([{ id: 'photo', success: true }]);
    const album = albumFactory.build({
      id: 'mood',
      albumName: 'Mood',
      libraryScope: LibraryScope.Design,
      albumUsers: [{ user, role: AlbumUserRole.Owner }],
    });
    open({ album, bulkContext: { albumId: 'mood', isAlbumOwner: true, canEditAlbum: true } });
    await fireEvent.contextMenu(await tile('photo'), { clientX: 10, clientY: 10 });
    await choose('menuitem', /remove_from/);
    await waitFor(() =>
      expect(sdkMock.removeAssetFromAlbum).toHaveBeenCalledWith({ id: 'mood', bulkIdsDto: { ids: ['photo'] } }),
    );
    await waitFor(() => expect(show).toHaveBeenCalled());
    const toast = show.mock.lastCall![0] as unknown as { button: { onclick: () => Promise<void> } };
    await toast.button.onclick();
    expect(sdkMock.addAssetsToAlbum).toHaveBeenCalledWith({ id: 'mood', bulkIdsDto: { ids: ['photo'] } });
    show.mockRestore();
  });

  it('says so when Undo can not give items their place in the order back (FL-2512)', async () => {
    await look2(LookView.Everyday);
    const show = vi.spyOn(toastManager, 'show').mockImplementation(() => undefined as never);
    const said = vi.spyOn(toastManager, 'primary').mockReturnValue(undefined as never);
    sdkMock.removeAssetFromAlbum.mockResolvedValue([{ id: 'photo', success: true }]);
    sdkMock.addAssetsToAlbum.mockResolvedValue([{ id: 'photo', success: true }]);
    sdkMock.getTimelineOrdered.mockResolvedValue({ id: ['first', 'photo'], position: [1, 2] } as never);
    sdkMock.getAlbumTextCards.mockResolvedValue([]);
    sdkMock.setAlbumAssetOrder.mockRejectedValue(new Error('gone'));
    const album = albumFactory.build({
      id: 'mood',
      isCustomOrder: true,
      libraryScope: LibraryScope.Design,
      albumUsers: [{ user, role: AlbumUserRole.Owner }],
    });
    open({ album, bulkContext: { albumId: 'mood', isAlbumOwner: true, canEditAlbum: true } });
    await fireEvent.contextMenu(await tile('photo'), { clientX: 10, clientY: 10 });
    await choose('menuitem', /remove_from/);
    await waitFor(() => expect(show).toHaveBeenCalled());
    const toast = show.mock.lastCall![0] as unknown as { button: { onclick: () => Promise<void> } };
    await toast.button.onclick();
    expect(said).toHaveBeenCalledWith('frameleaf_boards_undo_out_of_order');
    show.mockRestore();
    said.mockRestore();
  });

  it('says how many stayed when only some came out, and Undo puts back those that did (FL-2512)', async () => {
    await look2(LookView.Everyday);
    const show = vi.spyOn(toastManager, 'show').mockImplementation(() => undefined as never);
    sdkMock.removeAssetFromAlbum.mockResolvedValue([{ id: 'photo', success: true }]);
    sdkMock.removeBookmarksFromAlbum.mockRejectedValue(new Error('offline'));
    sdkMock.addAssetsToAlbum.mockResolvedValue([{ id: 'photo', success: true }]);
    sdkMock.addBookmarksToAlbum.mockClear();
    const album = albumFactory.build({
      id: 'mood',
      libraryScope: LibraryScope.Design,
      albumUsers: [{ user, role: AlbumUserRole.Owner }],
    });
    open({ album, bulkContext: { albumId: 'mood', isAlbumOwner: true, canEditAlbum: true } });
    for (const id of ['photo', 'bookmark:book']) {
      await fireEvent.click((await tile(id)).querySelector('.bg-check')!);
    }
    await fireEvent.click(await screen.findByRole('button', { name: /remove_from/ }));
    await waitFor(() => expect(show).toHaveBeenCalled());
    const toast = show.mock.lastCall![0] as unknown as {
      description: string;
      button: { onclick: () => Promise<void> };
    };
    expect(toast.description).toBe('frameleaf_boards_removed_from frameleaf_boards_not_removed');
    await toast.button.onclick();
    expect(sdkMock.addAssetsToAlbum).toHaveBeenLastCalledWith({ id: 'mood', bulkIdsDto: { ids: ['photo'] } });
    expect(sdkMock.addBookmarksToAlbum).not.toHaveBeenCalled();
    show.mockRestore();
  });

  it('offers nothing in a view-only collection that the server refuses', async () => {
    const theirs = { ...collection('brand'), role: AlbumUserRole.Viewer };
    const puts = ['frameleaf_boards_upload', 'frameleaf_boards_save_link', 'frameleaf_boards_new_collection_inside'];
    const offered = async () => {
      open({ album: theirs });
      await fireEvent.click(await screen.findByRole('button', { name: 'add' }));
      const menu = within(await screen.findByRole('menu', { name: 'add' }));
      expect(menu.getByText('frameleaf_eagle_import_open')).toBeInTheDocument();
      const found = puts.filter((key) => menu.queryByText(key));
      cleanup();
      return found;
    };
    await look2(null);
    // Today's look keeps what works in part; a collection inside somebody else's always fails.
    expect(await offered()).toEqual(puts.slice(0, 2));
    await look2(LookView.Everyday);
    expect(await offered()).toEqual([]);
    theirs.role = AlbumUserRole.Editor;
    expect(await offered()).toEqual(puts);
  });

  it('marks only the covers that take what is dragged, and leaves nothing marked', async () => {
    const covers = document.createElement('div');
    covers.innerHTML =
      '<p>page</p><i data-board-cover data-album-id="mine"></i><i data-board-cover data-album-id="smart"></i>';
    document.body.append(covers);
    const [page, mine, smart] = covers.children;
    const props = { dragId: null, accepts: () => false, takes: (id: string) => id === 'mine', onMove: vi.fn() };
    const [onItemsOver, onItemsOut, onItems] = [vi.fn(), vi.fn(), vi.fn()];
    renderWithTooltips(BoardsCoverDrag, { ...props, onItemsOver, onItemsOut, onItems });
    startPhotoDrag(new Event('dragstart') as DragEvent, 'photo');
    await fireEvent.dragOver(mine);
    expect(mine).toHaveAttribute('data-land');
    await fireEvent.dragOver(smart);
    // The sidebar still hears of it, to say why it was refused.
    expect(onItemsOver).toHaveBeenCalledTimes(2);
    expect(covers.querySelector('[data-land]')).toBeNull();
    await fireEvent.dragOver(page);
    expect(onItemsOut).toHaveBeenCalledOnce();
    await fireEvent.drop(mine);
    expect(onItems).toHaveBeenCalledOnce();
    endPhotoDrag();
    covers.remove();
  });

  it('keeps the keyboard where it was when a second try reads the choices', async () => {
    const read = { collections: [], creators: [], allCreators: false, updating: false };
    boardsLibrary.reset();
    sdkMock.getPartners.mockResolvedValue([]);
    sdkMock.getBoardsLibrary.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(read);
    renderWithTooltips(BoardsLibrarySwitch, { target: { allCreators: true }, name: 'Creators' });
    const again = await screen.findByRole('button', { name: 'frameleaf_boards2_library_unread' });
    again.focus();
    await fireEvent.click(again);
    await waitFor(() => expect(screen.getByRole('switch')).toHaveFocus());
    cleanup();

    boardsLibrary.reset();
    sdkMock.getBoardsLibrary.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(read);
    renderWithTooltips(BoardsLibraryItem, { target: { allCreators: true }, name: 'Creators' });
    const item = await screen.findByRole('menuitem', { name: /frameleaf_boards2_library_unread/ });
    item.focus();
    await fireEvent.click(item);
    await waitFor(() => expect(item).toHaveAttribute('role', 'menuitemcheckbox'));
    expect(item).toHaveFocus();
    expect(item).not.toHaveAttribute('data-keep-open');
    boardsLibrary.reset();
  });

  it('says how many dropped items were there already', async () => {
    await look2(LookView.Everyday);
    open();
    await tile('photo');
    const said = vi.spyOn(toastManager, 'primary').mockReturnValue(undefined as never);
    sdkMock.getAuthStatus.mockResolvedValue({ pinCode: true } as never);
    sdkMock.addBookmarksToAlbum.mockResolvedValue([{ id: 'book', success: false, error: 'duplicate' }] as never);
    await heldFiler(['bookmark:book'])!(['bookmark:book'], 'brand');
    expect(said.mock.lastCall![0]).toMatchObject({ description: 'assets_were_part_of_album_count' });
    said.mockRestore();
  });

  it('says before a merge that items leave the Library, and only then', async () => {
    sdkMock.getBoardsLibrary.mockResolvedValue({
      collections: [{ id: 'brand', shown: true }],
      creators: [],
      allCreators: false,
      updating: false,
    });
    const [brand, other] = [collection('brand'), collection('other')];
    const { unmount } = renderWithTooltips(BoardsMergeNote, { goes: brand, stays: other });
    expect(await screen.findByRole('note')).toHaveTextContent('frameleaf_boards2_merge_leaves');
    unmount();
    renderWithTooltips(BoardsMergeNote, { goes: other, stays: brand });
    expect(screen.queryByRole('note')).toBeNull();
  });

  it('leaves the classic look without any of it', async () => {
    await look2(null);
    open();
    const photo = await tile('photo');
    expect(photo).not.toHaveAttribute('draggable');
    expect(document.querySelector('.bg-more, .fl2-boards, [data-board-cover]')).toBeNull();
    expect(document.querySelector('.bg-rating')).not.toBeNull();
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    photo.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  });
});
