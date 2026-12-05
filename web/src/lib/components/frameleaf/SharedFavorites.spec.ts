import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import SharedFavorites from '$lib/components/frameleaf/SharedFavorites.svelte';

const SPACE = '11111111-1111-4111-8111-111111111111';
const ALBUM = '22222222-2222-4222-8222-222222222222';
const [A, B, C] = [
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
];

describe('SharedFavorites (FL-786)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('groups hearts on shared items by space and album, each tile opening the item where it lives', async () => {
    sdkMock.getSharedFavorites.mockResolvedValue({
      total: 3,
      groups: [
        { albumId: SPACE, name: 'Family Space', isSpace: true, ownerName: 'Taylor', assetIds: [A, B] },
        { albumId: ALBUM, name: 'Summer in the Rockies', isSpace: false, ownerName: 'Jamie', assetIds: [C] },
      ],
    });
    render(SharedFavorites);

    expect(await screen.findByRole('heading', { name: /Family Space/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Summer in the Rockies/ })).toBeInTheDocument();
    const tiles = screen.getAllByTestId('shared-favorite-tile');
    expect(tiles.map((tile) => tile.getAttribute('href'))).toEqual([
      `/sharing/${SPACE}/photos/${A}`,
      `/sharing/${SPACE}/photos/${B}`,
      `/albums/${ALBUM}/photos/${C}`,
    ]);
    expect(screen.getByText('frameleaf_favorites_shared_foot')).toBeInTheDocument();
  });

  it('says how hearts get here when there are none', async () => {
    sdkMock.getSharedFavorites.mockResolvedValue({ total: 0, groups: [] });
    render(SharedFavorites);

    expect(await screen.findByText('frameleaf_favorites_shared_none')).toBeInTheDocument();
    expect(screen.queryByTestId('shared-favorite-tile')).not.toBeInTheDocument();
  });

  it('says when they did not load, and tries again', async () => {
    sdkMock.getSharedFavorites.mockRejectedValueOnce(new Error('offline'));
    sdkMock.getSharedFavorites.mockResolvedValueOnce({ total: 0, groups: [] });
    render(SharedFavorites);

    expect(await screen.findByRole('alert')).toHaveTextContent('frameleaf_favorites_shared_error_title');
    await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_favorites_shared_retry' }));
    await waitFor(() => expect(screen.getByText('frameleaf_favorites_shared_none')).toBeInTheDocument());
    expect(sdkMock.getSharedFavorites).toHaveBeenCalledTimes(2);
  });
});
