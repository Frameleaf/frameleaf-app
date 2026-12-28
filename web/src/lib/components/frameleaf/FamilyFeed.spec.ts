import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import AssetReactionsBar from '$lib/components/frameleaf/AssetReactionsBar.svelte';
import FamilyFeed from '$lib/components/frameleaf/FamilyFeed.svelte';
import { feedUnseen, formatUnseenBadge } from '$lib/frameleaf/family-feed.svelte';
import en from '../../../../../i18n/en.json';

vi.mock('$lib/managers/auth-manager.svelte', () => ({
  authManager: { authenticated: true, user: { id: 'me-1', name: 'Me' }, preferences: {} },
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

  const item = (over: Record<string, unknown>) => ({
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
    ...over,
  });
  const quietSdk = () => {
    // posts read their counts once near the screen: with no observer they count as near at once
    vi.stubGlobal('IntersectionObserver', undefined);
    sdkMock.markFeedSeen.mockResolvedValue(undefined as never);
    sdkMock.searchUsers.mockResolvedValue([]);
    sdkMock.getAssetReactions.mockResolvedValue({ reactions: [] });
    sdkMock.getActivityStatistics.mockResolvedValue({ comments: 0, likes: 0 });
  };

  it('renders known feed kinds, skips unknown kinds, marks seen and loads next page', async () => {
    quietSdk();
    sdkMock.getFeed
      .mockResolvedValueOnce({
        items: [
          item({}),
          item({ id: 'f-unknown', kind: 'future_kind_v99', assetIds: [], count: 0, comment: 'should not show' }),
          item({
            id: 'f-2',
            kind: 'comment',
            actor: { id: 'u-3', name: 'Sam' },
            album: null,
            space: { id: 'sp-1', name: 'Family Space' },
            assetIds: ['a9'],
            count: 1,
            createdAt: '2026-12-09T10:00:00.000Z',
            comment: 'Love this shot!',
          }),
        ],
        nextCursor: 'cursor-2',
        seenAt: null,
      })
      .mockResolvedValueOnce({
        items: [
          item({
            id: 'f-3',
            kind: 'reaction',
            actor: { id: 'u-4', name: 'Pat' },
            album: null,
            assetIds: ['a10'],
            count: 1,
            createdAt: '2026-12-08T10:00:00.000Z',
            emoji: '🎉',
          }),
        ],
        nextCursor: null,
        seenAt: null,
      });

    render(FamilyFeed);

    expect(await screen.findByText('added 10 items')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open Summer Trip' })).toHaveAttribute('href', '/albums/alb-1');
    // five photos in the mosaic, the last one saying how many more there are
    expect(screen.getByText('+5')).toBeInTheDocument();
    expect(screen.getByText('Love this shot!')).toBeInTheDocument();
    expect(screen.queryByText('should not show')).not.toBeInTheDocument();
    expect(
      screen.getByText('Only what’s shared with you shows here. Locked and hidden photos never do.'),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(sdkMock.markFeedSeen).toHaveBeenCalledWith({
        feedSeenDto: { seenAt: '2026-12-09T12:00:00.000Z' },
      }),
    );

    await fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByText('reacted 🎉')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument();
  });

  it('divides what is new from what was seen, and counts the new posts (FL-875)', async () => {
    quietSdk();
    sdkMock.getFeed.mockResolvedValue({
      items: [
        item({ id: 'new-1', createdAt: '2026-12-09T12:00:00.000Z' }),
        item({ id: 'old-1', actor: { id: 'u-3', name: 'Sam' }, createdAt: '2026-12-01T12:00:00.000Z' }),
      ],
      nextCursor: null,
      seenAt: '2026-12-05T00:00:00.000Z',
    });

    const { container } = render(FamilyFeed);

    expect(await screen.findByText('1 new')).toBeInTheDocument();
    expect(screen.getByRole('note')).toHaveTextContent('You’re all caught up');
    const order = [...container.querySelectorAll('article, [role="note"]')].map((node) =>
      node.matches('article') ? (node.classList.contains('is-seen') ? 'seen' : 'new') : 'caught-up',
    );
    expect(order).toEqual(['new', 'caught-up', 'seen']);
  });

  it('shows one person’s posts when their name is picked (FL-875)', async () => {
    quietSdk();
    sdkMock.getFeed.mockResolvedValue({
      items: [
        item({ id: 'p-1' }),
        item({ id: 'p-2', actor: { id: 'u-3', name: 'Sam' }, album: { id: 'alb-2', name: 'Garden' } }),
      ],
      nextCursor: null,
      seenAt: null,
    });

    render(FamilyFeed);

    await fireEvent.click(await screen.findByRole('button', { name: 'Sam' }));
    expect(screen.getByRole('button', { name: 'Sam' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByRole('link', { name: 'Open Summer Trip' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open Garden' })).toBeInTheDocument();

    await fireEvent.click(screen.getByRole('button', { name: 'Everyone' }));
    expect(screen.getByRole('link', { name: 'Open Summer Trip' })).toBeInTheDocument();
  });

  it('opens a post’s comments with the field ready, and adds one (FL-875)', async () => {
    quietSdk();
    sdkMock.getActivityStatistics.mockResolvedValue({ comments: 2, likes: 0 });
    sdkMock.getFeed.mockResolvedValue({ items: [item({})], nextCursor: null, seenAt: null });
    const comment = (id: string, name: string, text: string) => ({
      id,
      assetId: 'a1',
      comment: text,
      createdAt: '2026-12-09T12:30:00.000Z',
      type: 'comment',
      user: { id: `u-${id}`, name, email: '', profileImagePath: '', avatarColor: 'primary', profileChangedAt: '' },
    });
    sdkMock.getActivities.mockResolvedValue([
      comment('c1', 'Emma', 'The kayak one is going on the fridge.'),
      comment('c2', 'Ruth', 'Lovely.'),
    ] as never);
    sdkMock.createActivity.mockResolvedValue(comment('c3', 'Me', 'So good') as never);

    render(FamilyFeed);

    await fireEvent.click(await screen.findByRole('button', { name: '2 comments' }));
    expect(await screen.findByText('The kayak one is going on the fridge.')).toBeInTheDocument();
    expect(sdkMock.getActivities).toHaveBeenCalledWith({ albumId: 'alb-1', assetId: 'a1', $type: 'comment' });
    const field = screen.getByRole('textbox', { name: 'Add a comment…' });
    await waitFor(() => expect(field).toHaveFocus());

    await fireEvent.input(field, { target: { value: 'So good' } });
    await fireEvent.submit(field.closest('form')!);

    await waitFor(() =>
      expect(sdkMock.createActivity).toHaveBeenCalledWith({
        activityCreateDto: { albumId: 'alb-1', assetId: 'a1', type: 'comment', comment: 'So good' },
      }),
    );
    expect(await screen.findByRole('button', { name: '3 comments' })).toBeInTheDocument();
  });

  it('explains how to start when nothing is shared yet (FL-875)', async () => {
    quietSdk();
    sdkMock.getFeed.mockResolvedValue({ items: [], nextCursor: null, seenAt: null });

    render(FamilyFeed);

    expect(await screen.findByText('Nothing new yet')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Share an album' })).toBeInTheDocument();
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
