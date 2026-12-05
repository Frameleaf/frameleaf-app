import {
  AlbumKind,
  AlbumUserRole,
  type AlbumTextCardResponseDto,
  type TimeBucketAssetResponseDto,
} from '@frameleaf/sdk';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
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
