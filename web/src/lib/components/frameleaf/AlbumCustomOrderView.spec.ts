import {
  AlbumKind,
  AlbumUserRole,
  type AlbumTextCardResponseDto,
  type TimeBucketAssetResponseDto,
} from '@frameleaf/sdk';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { librarySession } from '$lib/frameleaf/library-session.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { albumFactory } from '@test-data/factories/album-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import AlbumCustomOrderView from './AlbumCustomOrderView.svelte';

const page = (ids: string[]): TimeBucketAssetResponseDto =>
  ({
    id: ids,
    ownerId: ids.map(() => 'owner'),
    ratio: ids.map(() => 1),
    thumbhash: ids.map(() => null),
    fileCreatedAt: ids.map(() => '2026-01-01T00:00:00.000Z'),
    createdAt: ids.map(() => '2026-01-01T00:00:00.000Z'),
    localOffsetHours: ids.map(() => 0),
    isFavorite: ids.map(() => false),
    isImage: ids.map(() => true),
    isTrashed: ids.map(() => false),
    visibility: ids.map(() => 'timeline'),
    duration: ids.map(() => null),
    projectionType: ids.map(() => null),
    livePhotoVideoId: ids.map(() => null),
    city: ids.map(() => null),
    country: ids.map(() => null),
    position: ids.map((_, index) => index + 1),
  }) as unknown as TimeBucketAssetResponseDto;

const card = (overrides: Partial<AlbumTextCardResponseDto>): AlbumTextCardResponseDto => ({
  id: 'card-1',
  albumId: 'album',
  heading: 'Day 3',
  body: '',
  position: 1.5,
  afterAssetId: 'a',
  createdById: null,
  createdAt: '2026-12-05T00:00:00.000Z',
  updatedAt: '2026-12-05T00:00:00.000Z',
  ...overrides,
});

describe('AlbumCustomOrderView (FL-869, FL-881)', () => {
  const me = userAdminFactory.build();
  const album = albumFactory.build({
    kind: AlbumKind.Album,
    isCustomOrder: true,
    albumUsers: [{ user: me, role: AlbumUserRole.Owner }],
  });

  beforeEach(() => {
    authManager.setUser(me);
    sdkMock.getTimelineOrdered.mockResolvedValue(page(['a', 'b']));
  });
  afterEach(() => {
    cleanup();
    authManager.reset();
    vi.clearAllMocks();
  });

  it('reads the album in its custom order and shows a card as plain text', async () => {
    sdkMock.getAlbumTextCards.mockResolvedValue([
      card({ heading: '<img src=x onerror=alert(1)>', body: '<b>bold</b>\nnext line' }),
    ]);
    const { container } = render(AlbumCustomOrderView, { album, editable: false });

    expect(await screen.findByText('<img src=x onerror=alert(1)>')).toBeInTheDocument();
    expect(screen.getByText(/<b>bold<\/b>/)).toBeInTheDocument();
    expect(container.querySelector(':scope .fl-text-card img, :scope .fl-text-card b')).toBeNull();
    expect(sdkMock.getTimelineOrdered).toHaveBeenCalledWith(
      expect.objectContaining({ albumId: album.id, sort: 'custom' }),
    );
  });

  it('gives a viewer no tools to change the order or the cards', async () => {
    sdkMock.getAlbumTextCards.mockResolvedValue([card({})]);
    render(AlbumCustomOrderView, { album, editable: false });

    await screen.findByText('Day 3');
    expect(screen.queryByRole('button', { name: 'edit' })).toBeNull();
    expect(screen.getByText(/frameleaf_album_order_custom/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /frameleaf_album_order_label/ })).toBeNull();
  });

  it('lets an editor write a new card and saves it where it was added', async () => {
    sdkMock.getAlbumTextCards.mockResolvedValue([]);
    sdkMock.createAlbumTextCard.mockResolvedValue(card({ id: 'new', heading: 'Arrival', position: 0.5 }));
    const view = render(AlbumCustomOrderView, { album, editable: true });
    await waitFor(() => expect(sdkMock.getAlbumTextCards).toHaveBeenCalled());

    view.component.addCard();
    const heading = await screen.findByPlaceholderText('frameleaf_album_text_card_heading');
    await fireEvent.input(heading, { target: { value: 'Arrival' } });
    await fireEvent.click(screen.getByRole('button', { name: 'save' }));

    await waitFor(() =>
      expect(sdkMock.createAlbumTextCard).toHaveBeenCalledWith({
        id: album.id,
        albumTextCardCreateDto: { heading: 'Arrival', body: '', afterAssetId: null },
      }),
    );
    expect(await screen.findByText('Arrival')).toBeInTheDocument();
  });

  it('deletes only the card after asking', async () => {
    sdkMock.getAlbumTextCards.mockResolvedValue([card({})]);
    sdkMock.deleteAlbumTextCard.mockResolvedValue(undefined as never);
    render(AlbumCustomOrderView, { album, editable: true });
    await screen.findByText('Day 3');

    await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_album_text_card_more' }));
    await fireEvent.click(await screen.findByRole('menuitem', { name: /frameleaf_album_text_card_delete/ }));
    await fireEvent.click(await screen.findByRole('button', { name: 'frameleaf_album_text_card_delete_confirm' }));

    await waitFor(() => expect(sdkMock.deleteAlbumTextCard).toHaveBeenCalledWith({ id: album.id, cardId: 'card-1' }));
    expect(sdkMock.setAlbumAssetOrder).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByText('Day 3')).toBeNull());
  });
});

describe('AlbumCustomOrderView: Add text seam and Order group (FL-1936)', () => {
  const me = userAdminFactory.build();
  const album = albumFactory.build({
    kind: AlbumKind.Album,
    isCustomOrder: true,
    albumUsers: [{ user: me, role: AlbumUserRole.Owner }],
  });
  const bulkContext = { albumId: album.id };
  const width = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')!;
  const seams = () => screen.queryAllByRole('button', { name: 'frameleaf_album_text_card_add_here' });
  const tiles = () => screen.findAllByTestId('frameleaf-asset-tile');
  const openMore = async () => {
    await fireEvent.click(await screen.findByRole('button', { name: 'frameleaf_selection_more_actions' }));
    return screen.getByRole('menu', { name: 'frameleaf_selection_more_actions' });
  };

  beforeEach(() => {
    authManager.setUser(me);
    sdkMock.getTimelineOrdered.mockResolvedValue(page(['a', 'b', 'c', 'd']));
    // the grid draws its tiles only once it has a width
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 1000 });
  });
  afterEach(() => {
    cleanup();
    librarySession.clearSelection();
    authManager.reset();
    vi.clearAllMocks();
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', width);
  });

  it('gives an editor Add text on each seam between two photos, and adds the card there', async () => {
    // a, b, [card], c, d: seams before b and before d only
    sdkMock.getAlbumTextCards.mockResolvedValue([card({ position: 2.5, afterAssetId: 'b' })]);
    sdkMock.createAlbumTextCard.mockResolvedValue(card({ id: 'new', heading: 'Lunch', position: 3.5 }));
    render(AlbumCustomOrderView, { album, editable: true, bulkContext });
    expect(await tiles()).toHaveLength(4);

    const buttons = seams();
    expect(buttons).toHaveLength(2);
    expect(buttons[0]).toHaveTextContent('frameleaf_album_text_card_add_text');
    // the seam is reached by keyboard, and sits in the cell of the photo it comes before
    expect(buttons.map((button) => button.tabIndex)).toEqual([0, 0]);
    expect(
      buttons.map((button) => button.parentElement?.querySelector<HTMLElement>('[data-asset-id]')?.dataset.assetId),
    ).toEqual(['b', 'd']);

    await fireEvent.click(buttons[1]);
    await fireEvent.input(await screen.findByPlaceholderText('frameleaf_album_text_card_heading'), {
      target: { value: 'Lunch' },
    });
    await fireEvent.click(screen.getByRole('button', { name: 'save' }));
    await waitFor(() =>
      expect(sdkMock.createAlbumTextCard).toHaveBeenCalledWith({
        id: album.id,
        albumTextCardCreateDto: { heading: 'Lunch', body: '', afterAssetId: 'c' },
      }),
    );
  });

  it.each([
    ['a viewer', { editable: false }],
    ['a shared link', { editable: false, publicView: true }],
    // a link is read-only whoever opens it
    ['a shared link opened by an editor', { editable: true, publicView: true }],
  ])('never shows the seam to %s', async (_, role) => {
    sdkMock.getAlbumTextCards.mockResolvedValue([]);
    render(AlbumCustomOrderView, { album, bulkContext, ...role });
    expect(await tiles()).toHaveLength(4);
    expect(seams()).toHaveLength(0);
    expect(screen.queryByText('frameleaf_album_text_card_add_text')).toBeNull();
  });

  it('puts Move earlier and Move later first under More for an editor, and moves the selection', async () => {
    sdkMock.getAlbumTextCards.mockResolvedValue([]);
    sdkMock.setAlbumAssetOrder.mockResolvedValue(undefined as never);
    render(AlbumCustomOrderView, { album, editable: true, bulkContext });
    await tiles();
    librarySession.selectAll(['b', 'c']);

    const menu = await openMore();
    const order = within(menu).getAllByRole('group')[0];
    expect(order).toHaveAccessibleName('frameleaf_album_order_label');
    expect(within(order).getAllByRole('menuitem')).toHaveLength(2);
    expect(within(order).getByRole('menuitem', { name: /move_earlier_count/ })).toBeInTheDocument();

    await fireEvent.click(within(order).getByRole('menuitem', { name: /move_later_count/ }));
    await waitFor(() =>
      expect(sdkMock.setAlbumAssetOrder).toHaveBeenCalledWith({
        id: album.id,
        albumAssetOrderDto: { assetIds: ['b', 'c'], afterAssetId: 'd' },
      }),
    );
  });

  it('offers only the move that is left at the start of the album', async () => {
    sdkMock.getAlbumTextCards.mockResolvedValue([]);
    render(AlbumCustomOrderView, { album, editable: true, bulkContext });
    await tiles();
    librarySession.selectAll(['a']);

    const menu = await openMore();
    expect(within(menu).queryByRole('menuitem', { name: 'frameleaf_album_order_move_earlier' })).toBeNull();
    expect(within(menu).getByRole('menuitem', { name: 'frameleaf_album_order_move_later' })).toBeInTheDocument();
  });

  it('gives a viewer no Order group', async () => {
    sdkMock.getAlbumTextCards.mockResolvedValue([]);
    render(AlbumCustomOrderView, { album, editable: false, bulkContext });
    await tiles();
    librarySession.selectAll(['b', 'c']);

    const menu = await openMore();
    expect(within(menu).queryByRole('menuitem', { name: /frameleaf_album_order_move/ })).toBeNull();
    for (const group of within(menu).getAllByRole('group')) {
      expect(group).not.toHaveAccessibleName('frameleaf_album_order_label');
    }
  });

  it('gives a shared link no selection bar at all, so no Order group', async () => {
    sdkMock.getAlbumTextCards.mockResolvedValue([]);
    render(AlbumCustomOrderView, { album, editable: false, publicView: true, bulkContext });
    await tiles();
    librarySession.selectAll(['b', 'c']);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(screen.queryByRole('button', { name: 'frameleaf_selection_more_actions' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: /frameleaf_album_order_move/ })).toBeNull();
  });
});
