import {
  AlbumUserRole,
  AssetSharingPlaceKind,
  AssetVisibility,
  ReactionType,
  type ActivityResponseDto,
  type AssetSharingResponseDto,
} from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';
import { init, register, waitLocale } from 'svelte-i18n';
import { albumFactory } from '@test-data/factories/album-factory';
import { assetFactory } from '@test-data/factories/asset-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';
import ViewerSharingPanel from './ViewerSharingPanel.svelte';

const sdk = vi.hoisted(() => ({
  getAssetReactions: vi.fn(),
  upsertAssetReaction: vi.fn(),
  deleteAssetReaction: vi.fn(),
}));
vi.mock('@frameleaf/sdk', async (original) => ({ ...(await original<object>()), ...sdk }));

const state = vi.hoisted(() => ({ activities: [] as unknown[], init: vi.fn(), addActivity: vi.fn() }));
vi.mock('$lib/managers/activity-manager.svelte', () => ({
  activityManager: {
    get activities() {
      return state.activities;
    },
    init: state.init,
    addActivity: state.addActivity,
    deleteActivity: vi.fn(),
  },
}));
vi.mock('$lib/managers/auth-manager.svelte', () => ({
  authManager: { authenticated: true, user: { id: 'me', name: 'Me' } },
}));

const me = userAdminFactory.build({ id: 'me', name: 'Me' });
const jamie = userAdminFactory.build({ id: 'jamie', name: 'Jamie' });
const album = albumFactory.build({
  id: 'album-1',
  albumName: 'Lake weekend',
  isActivityEnabled: true,
  albumUsers: [
    { user: me, role: AlbumUserRole.Owner },
    { user: jamie, role: AlbumUserRole.Editor },
  ],
});
const asset = assetFactory.build({ id: 'asset-1', visibility: AssetVisibility.Timeline });

const place = {
  albumId: 'album-1',
  kind: AssetSharingPlaceKind.Album,
  name: 'Lake weekend',
  memberCount: 3,
  reactionCount: 1,
  commentCount: 1,
  unseen: true,
  latestActivityAt: '2026-12-10T10:00:00.000Z',
};
const sharing = (overrides: Partial<AssetSharingResponseDto> = {}): AssetSharingResponseDto => ({
  isOwner: true,
  places: [place],
  partners: [{ id: 'p1', name: 'Sam' }],
  directShares: [],
  sharedLinkCount: 2,
  own: { reactionCount: 0, unseen: false, latestActivityAt: null },
  ...overrides,
});

describe('ViewerSharingPanel', () => {
  beforeAll(async () => {
    await init({ fallbackLocale: 'en-US' });
    register('en-US', () => import('$i18n/en.json'));
    await waitLocale('en-US');
  });

  beforeEach(() => {
    vi.clearAllMocks();
    sdk.getAssetReactions.mockResolvedValue({
      reactions: [{ user: { id: 'jamie', name: 'Jamie' }, emoji: '❤️', createdAt: '2026-12-10T10:00:00.000Z' }],
    });
    sdk.upsertAssetReaction.mockResolvedValue({});
    state.activities = [
      {
        id: 'c1',
        type: ReactionType.Comment,
        user: jamie,
        assetId: 'asset-1',
        comment: 'Lovely light',
        createdAt: '2026-12-10T09:00:00.000Z',
      } as ActivityResponseDto,
    ];
  });

  it('lists who can see a shared item, with one Share action, and that place’s reactions and comments', async () => {
    const onShare = vi.fn();
    render(ViewerSharingPanel, { asset, album, sharing: sharing(), onShare, seenBefore: null });

    const link = screen.getByRole('link', { name: /Lake weekend/ });
    expect(link).toHaveAttribute('href', '/albums/album-1');
    expect(link).toHaveTextContent('3 members');
    expect(link).toHaveTextContent('in the family feed');
    expect(screen.getByText('Sam · in the family feed')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /2 shared links/ })).toBeInTheDocument();

    await fireEvent.click(screen.getByRole('button', { name: 'Share…' }));
    expect(onShare).toHaveBeenCalledOnce();

    expect(screen.getByRole('heading', { name: 'Reactions · Lake weekend' })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'React with ❤️ (1)' })).toBeInTheDocument());
    expect(sdk.getAssetReactions).toHaveBeenCalledWith({ id: 'asset-1', albumId: 'album-1' });

    expect(screen.getByRole('heading', { name: 'Comments · Lake weekend' })).toBeInTheDocument();
    expect(state.init).toHaveBeenCalledWith('album-1', 'asset-1');
    expect(screen.getByText('Lovely light')).toBeInTheDocument();
    // Opened with nothing seen yet: both the reaction and the comment by someone else are new.
    expect(screen.getAllByTestId('viewer-sharing-new')).toHaveLength(2);
  });

  it('adds a reaction from the picker with the place’s album', async () => {
    const onActivity = vi.fn();
    render(ViewerSharingPanel, { asset, album, sharing: sharing(), onActivity });
    await fireEvent.click(screen.getByRole('button', { name: 'Add a reaction' }));
    const picker = screen.getByRole('group', { name: 'Choose a reaction' });
    await fireEvent.click(picker.querySelectorAll('button')[4]);
    await waitFor(() =>
      expect(sdk.upsertAssetReaction).toHaveBeenCalledWith({
        id: 'asset-1',
        assetReactionUpsertDto: { emoji: '👍', albumId: 'album-1' },
      }),
    );
    await waitFor(() => expect(onActivity).toHaveBeenCalled());
  });

  it('says only you can see a private item, and offers Share but no reactions', () => {
    render(ViewerSharingPanel, {
      asset,
      sharing: sharing({ places: [], partners: [], sharedLinkCount: 0 }),
      onShare: vi.fn(),
    });
    expect(screen.getByTestId('viewer-sharing-private')).toHaveTextContent('Only you.');
    expect(screen.getByRole('button', { name: 'Share…' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /Reactions/ })).toBeNull();
    expect(sdk.getAssetReactions).not.toHaveBeenCalled();
  });

  it('gives a Locked item the Locked note, with no Share and no reactions', () => {
    render(ViewerSharingPanel, {
      asset: { ...asset, visibility: AssetVisibility.Locked },
      sharing: undefined,
      onShare: vi.fn(),
    });
    expect(screen.getByTestId('viewer-sharing-locked')).toHaveTextContent('Locked.');
    expect(screen.queryByRole('button', { name: 'Share…' })).toBeNull();
    expect(screen.queryByRole('heading', { name: /Reactions/ })).toBeNull();
  });

  it('keeps comments readable but closed when the album turned activity off', async () => {
    render(ViewerSharingPanel, { asset, album: { ...album, isActivityEnabled: false }, sharing: sharing() });
    expect(screen.getByText(/Likes and comments are turned off here/)).toBeInTheDocument();
    expect(screen.getByText('Lovely light')).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add a reaction' })).toBeNull();
  });

  it('shows a caller’s own conversation in the comments area', () => {
    const activityPanel = createRawSnippet(() => ({ render: () => '<p>Space conversation</p>' }));
    render(ViewerSharingPanel, {
      asset,
      album,
      sharing: sharing({ places: [{ ...place, kind: AssetSharingPlaceKind.Space }] }),
      activityPanel,
    });
    expect(screen.getByText('Space conversation')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Lake weekend/ })).toHaveAttribute('href', '/sharing/album-1');
    expect(state.init).not.toHaveBeenCalled();
  });

  it('resets unsent comment draft and status notice when navigating to another asset', async () => {
    state.addActivity.mockResolvedValue({});
    const onActivity = vi.fn();
    const { rerender } = render(ViewerSharingPanel, { asset, album, sharing: sharing(), onActivity });

    const input = screen.getByRole('textbox') as HTMLInputElement;
    await fireEvent.input(input, { target: { value: 'First photo comment' } });
    await fireEvent.submit(input.closest('form')!);
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Comment added'));

    await fireEvent.input(input, { target: { value: 'Unsent draft for asset 1' } });
    expect(input.value).toBe('Unsent draft for asset 1');

    const secondAsset = assetFactory.build({ id: 'asset-2', visibility: AssetVisibility.Timeline });
    await rerender({ asset: secondAsset, album, sharing: sharing(), onActivity });

    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('');
    expect(screen.getByRole('status')).toHaveTextContent('');
  });

  it('ignores in-flight comment completion after navigating to another asset', async () => {
    let resolveAdd!: () => void;
    state.addActivity.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveAdd = resolve;
        }),
    );
    const onActivity = vi.fn();
    const { rerender } = render(ViewerSharingPanel, { asset, album, sharing: sharing(), onActivity });

    const input = screen.getByRole('textbox') as HTMLInputElement;
    await fireEvent.input(input, { target: { value: 'Slow comment' } });
    await fireEvent.submit(input.closest('form')!);

    const secondAsset = assetFactory.build({ id: 'asset-2', visibility: AssetVisibility.Timeline });
    await rerender({ asset: secondAsset, album, sharing: sharing(), onActivity });
    await fireEvent.input(screen.getByRole('textbox'), { target: { value: 'Draft on asset 2' } });

    resolveAdd();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('Draft on asset 2');
    expect(screen.getByRole('status')).toHaveTextContent('');
    expect(onActivity).not.toHaveBeenCalled();
  });
});
