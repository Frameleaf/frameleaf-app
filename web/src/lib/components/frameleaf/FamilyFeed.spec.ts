import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import AssetReactionsBar from '$lib/components/frameleaf/AssetReactionsBar.svelte';
import FamilyFeed from '$lib/components/frameleaf/FamilyFeed.svelte';
import { feedUnseen, formatUnseenBadge } from '$lib/frameleaf/family-feed.svelte';
import en from '../../../../../i18n/en.json';

vi.mock('$lib/managers/auth-manager.svelte', () => ({
  authManager: { authenticated: true, user: { id: 'me-1', name: 'Me' } },
}));

describe('FL-861 Family Feed & Emoji Reactions', () => {
  beforeAll(() => addMessages('dev', en));
  beforeEach(() => {
    vi.clearAllMocks();
    feedUnseen.clear();
  });

  it('formats unseen badge counts up to 99+', () => {
    expect(formatUnseenBadge(0)).toBeUndefined();
    expect(formatUnseenBadge(7)).toBe('7');
    expect(formatUnseenBadge(99)).toBe('99');
    expect(formatUnseenBadge(100)).toBe('99+');
  });

  it('renders known feed kinds, skips unknown kinds, marks seen and loads next page', async () => {
    sdkMock.getFeed
      .mockResolvedValueOnce({
        items: [
          {
            id: 'f-1',
            kind: 'assets_added',
            actor: { id: 'u-2', name: 'Alex' },
            album: { id: 'alb-1', name: 'Summer Trip' },
            space: null,
            assetIds: ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7'],
            count: 10,
            createdAt: '2026-12-09T12:00:00.000Z',
            comment: null,
            emoji: null,
          },
          {
            id: 'f-unknown',
            kind: 'future_kind_v99',
            actor: { id: 'u-2', name: 'Alex' },
            album: null,
            space: null,
            assetIds: [],
            count: 0,
            createdAt: '2026-12-09T11:00:00.000Z',
            comment: 'should not show',
            emoji: null,
          },
          {
            id: 'f-2',
            kind: 'comment',
            actor: { id: 'u-3', name: 'Sam' },
            album: null,
            space: { id: 'sp-1', name: 'Family Space' },
            assetIds: ['a9'],
            count: 1,
            createdAt: '2026-12-09T10:00:00.000Z',
            comment: 'Love this shot!',
            emoji: null,
          },
        ],
        nextCursor: 'cursor-2',
      })
      .mockResolvedValueOnce({
        items: [
          {
            id: 'f-3',
            kind: 'reaction',
            actor: { id: 'u-4', name: 'Pat' },
            album: null,
            space: null,
            assetIds: ['a10'],
            count: 1,
            createdAt: '2026-12-08T10:00:00.000Z',
            comment: null,
            emoji: '🎉',
          },
        ],
        nextCursor: null,
      });
    sdkMock.markFeedSeen.mockResolvedValue(undefined as never);

    render(FamilyFeed);

    expect(await screen.findByText(/Alex added 10 items to Summer Trip/)).toBeInTheDocument();
    expect(screen.getByText('+4 more')).toBeInTheDocument();
    expect(screen.getByText('Love this shot!')).toBeInTheDocument();
    expect(screen.queryByText('should not show')).not.toBeInTheDocument();
    await waitFor(() =>
      expect(sdkMock.markFeedSeen).toHaveBeenCalledWith({
        feedSeenDto: { seenAt: '2026-12-09T12:00:00.000Z' },
      }),
    );

    await fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByText(/Pat reacted 🎉 to your photo/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument();
  });

  it('toggles emoji reactions optimistically and calls upsert/delete endpoints', async () => {
    sdkMock.getAssetReactions.mockResolvedValue({
      reactions: [{ user: { id: 'u-2', name: 'Alex' }, emoji: '❤️', createdAt: '2026-12-09T12:00:00.000Z' }],
    });
    sdkMock.upsertAssetReaction.mockResolvedValue(undefined as never);
    sdkMock.deleteAssetReaction.mockResolvedValue(undefined as never);

    render(AssetReactionsBar, { assetId: 'asset-1', albumId: 'album-1' });

    const heartButton = await screen.findByRole('button', { name: 'React with ❤️ (1)' });
    await fireEvent.click(heartButton);

    await waitFor(() =>
      expect(sdkMock.upsertAssetReaction).toHaveBeenCalledWith({
        id: 'asset-1',
        assetReactionUpsertDto: { emoji: '❤️', albumId: 'album-1' },
      }),
    );
    const activeHeart = await screen.findByRole('button', { name: 'Remove ❤️ reaction (2)' });
    expect(activeHeart).toHaveAttribute('aria-pressed', 'true');

    await fireEvent.click(activeHeart);
    await waitFor(() =>
      expect(sdkMock.deleteAssetReaction).toHaveBeenCalledWith({
        id: 'asset-1',
        assetReactionContextDto: { albumId: 'album-1' },
      }),
    );
  });
});
