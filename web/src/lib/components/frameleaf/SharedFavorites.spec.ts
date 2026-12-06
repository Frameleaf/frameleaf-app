import { fireEvent, render, screen } from '@testing-library/svelte';
import SharedFavorites from '$lib/components/frameleaf/SharedFavorites.svelte';

const SPACE = '11111111-1111-4111-8111-111111111111';
const ALBUM = '22222222-2222-4222-8222-222222222222';
const [A, B, C] = [
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
];

describe('SharedFavorites (FL-786)', () => {
  it('groups hearts on shared items by space and album, each tile opening the item where it lives', () => {
    const shared = {
      total: 3,
      groups: [
        {
          albumId: SPACE,
          name: 'Family Space',
          isSpace: true,
          ownerId: 'taylor',
          ownerName: 'Taylor',
          assetIds: [A, B],
        },
        {
          albumId: ALBUM,
          name: 'Summer in the Rockies',
          isSpace: false,
          ownerId: 'jamie',
          ownerName: 'Jamie',
          assetIds: [C],
        },
      ],
    };
    render(SharedFavorites, { shared, onRetry: vi.fn() });

    expect(screen.getByRole('heading', { name: /Family Space/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Summer in the Rockies/ })).toBeInTheDocument();
    const tiles = screen.getAllByTestId('shared-favorite-tile');
    expect(tiles.map((tile) => tile.getAttribute('href'))).toEqual([
      `/sharing/${SPACE}/photos/${A}`,
      `/sharing/${SPACE}/photos/${B}`,
      `/albums/${ALBUM}/photos/${C}`,
    ]);
    expect(screen.getByText('frameleaf_favorites_shared_foot')).toBeInTheDocument();
  });

  it('says how hearts get here when there are none', () => {
    render(SharedFavorites, { shared: { total: 0, groups: [] }, onRetry: vi.fn() });

    expect(screen.getByText('frameleaf_favorites_shared_none')).toBeInTheDocument();
    expect(screen.queryByTestId('shared-favorite-tile')).not.toBeInTheDocument();
  });

  it('waits while they load', () => {
    render(SharedFavorites, { onRetry: vi.fn() });

    expect(screen.getByTestId('shared-favorites').querySelector('[aria-busy="true"]')).not.toBeNull();
  });

  it('says when they did not load, and offers to try again', async () => {
    const onRetry = vi.fn();
    render(SharedFavorites, { failed: true, onRetry });

    expect(screen.getByRole('alert')).toHaveTextContent('frameleaf_favorites_shared_error_title');
    await fireEvent.click(screen.getByRole('button', { name: 'frameleaf_favorites_shared_retry' }));
    expect(onRetry).toHaveBeenCalledOnce();
  });
});
