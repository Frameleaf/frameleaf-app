import {
  applyTrashReview,
  AssetTypeEnum,
  getTrashItems,
  getTrashSummary,
  LibraryScope,
  reviewTrash,
  TrashBookmarkFilter,
  TrashReviewAction,
  type TrashItemResponseDto,
} from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { flushSync, tick } from 'svelte';
import { addMessages } from 'svelte-i18n';
import TrashManager from '$lib/components/frameleaf/TrashManager.svelte';
import { sessionAccess } from '$lib/frameleaf/session-access.svelte';
import en from '../../../../../i18n/en.json';

type Handler = (...args: never[]) => void;
/** What the page subscribed to, so a spec can deliver app and server events to it. */
const bus = vi.hoisted(() => ({
  app: new Set<Record<string, (...args: never[]) => void>>(),
  socket: new Map<string, (...args: never[]) => void>(),
}));

vi.mock('@frameleaf/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@frameleaf/sdk')>()),
  getTrashItems: vi.fn(),
  getTrashSummary: vi.fn(),
  reviewTrash: vi.fn(),
  applyTrashReview: vi.fn(),
}));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/managers/auth-manager.svelte', () => ({
  authManager: { user: { id: 'me', name: 'Taylor', isAdmin: false } },
}));
vi.mock('$lib/managers/event-manager.svelte', () => ({
  eventManager: {
    emit: vi.fn(),
    on: vi.fn((handlers: Record<string, Handler>) => {
      bus.app.add(handlers);
      return () => bus.app.delete(handlers);
    }),
  },
}));
vi.mock('$lib/stores/websocket', () => ({
  websocketEvents: {
    on: vi.fn((event: string, handler: Handler) => {
      bus.socket.set(event, handler);
      return () => bus.socket.delete(event);
    }),
  },
}));
const flags = vi.hoisted(() => ({ value: { trash: true } }));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({ featureFlagsManager: flags }));
vi.mock('$lib/managers/server-config-manager.svelte', () => ({
  serverConfigManager: { value: { trashDays: 30 } },
}));

const item = (id: string, overrides: Partial<TrashItemResponseDto> = {}): TrashItemResponseDto => ({
  id,
  originalFileName: `${id}.jpg`,
  type: AssetTypeEnum.Image,
  fileSizeInByte: 2048,
  trashedAt: new Date().toISOString(),
  isLocked: false,
  isOffline: false,
  ...overrides,
});

const serve = (rows: TrashItemResponseDto[]) => {
  vi.mocked(getTrashSummary).mockResolvedValue({
    count: rows.length,
    offline: rows.filter((row) => row.isOffline).length,
    bytes: rows.length * 2048,
    pendingDeletion: 0,
    nextGoesAt: null,
    freesBytes: rows.length * 2048,
  });
  vi.mocked(getTrashItems).mockResolvedValue({ items: rows, total: rows.length, nextPage: null });
};

const httpError = (status: number) => Object.assign(new Error('refused'), { status });

/**
 * Deliver a server event the way `$lib/stores/websocket` does: trash and permanent deletion reach
 * pages as the app's `AssetsDelete` event, restore as the socket event itself.
 */
const server = {
  trash: (ids: string[]) => {
    for (const handlers of bus.app) {
      handlers.AssetsDelete?.(ids as never);
    }
  },
  delete: (id: string) => {
    for (const handlers of bus.app) {
      handlers.AssetsDelete?.([id] as never);
    }
  },
  restore: (ids: string[]) => bus.socket.get('on_asset_restore')?.(ids as never),
};

/** The debounced reload after lifecycle events waits 600 ms. */
const reload = { timeout: 2000 };

beforeEach(() => {
  vi.clearAllMocks();
  bus.app.clear();
  bus.socket.clear();
  sessionAccess.isElevated = false;
  addMessages('dev', en);
});

describe('TrashManager (FL-47)', () => {
  it("lists the server's trash with its retention window", async () => {
    serve([item('lake'), item('camp', { type: AssetTypeEnum.Video })]);

    render(TrashManager);

    expect(await screen.findByText('lake.jpg')).toBeInTheDocument();
    expect(screen.getByText('camp.jpg')).toBeInTheDocument();
    // the prototype's one "In your Trash" card, saying how many of how many are shown
    expect(screen.getByRole('heading', { name: 'In your Trash' })).toBeInTheDocument();
    expect(screen.getByText('2 of 2 items')).toBeInTheDocument();
    // FL-539: the prototype's Hero, and what emptying frees before the review
    expect(screen.getByRole('heading', { name: '2 items are in your Trash' })).toBeInTheDocument();
    expect(screen.getByText(/Each one is removed for good 30 days after you deleted it/)).toBeInTheDocument();
    expect(screen.getByText(/Emptying the Trash frees about/)).toBeInTheDocument();
  });

  it('says how long each item has, going soonest first, and narrows to the next week (FL-519)', async () => {
    const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000 - 60_000).toISOString();
    serve([item('old', { trashedAt: daysAgo(26) }), item('new', { trashedAt: daysAgo(1) })]);
    render(TrashManager);

    expect(await screen.findByText('4 days left')).toHaveAttribute('data-tone', 'warn');
    expect(screen.getByText('29 days left')).toHaveAttribute('data-tone', 'good');
    expect(vi.mocked(getTrashItems)).toHaveBeenLastCalledWith(expect.objectContaining({ sort: 'soonest' }));

    await fireEvent.change(screen.getByLabelText('Show'), { target: { value: 'soon' } });
    await waitFor(() =>
      expect(vi.mocked(getTrashItems)).toHaveBeenLastCalledWith(expect.objectContaining({ goingWithinDays: 7 })),
    );
  });

  it('with the Trash off, says what goes tonight and offers Restore all first (FL-519)', async () => {
    flags.value.trash = false;
    serve([item('a'), item('b')]);
    try {
      render(TrashManager);
      expect(await screen.findByText('The Trash is turned off on this server')).toBeInTheDocument();
      expect(screen.getByText(/These 2 items will be removed for good tonight\./)).toBeInTheDocument();
      expect(screen.getAllByText('Goes tonight')).toHaveLength(2);
      expect(screen.getAllByRole('button', { name: 'Restore all (2)' })).toHaveLength(2);
    } finally {
      flags.value.trash = true;
    }
  });

  it('with the Trash off, says which saved links are kept longer and until when (FL-2026)', async () => {
    flags.value.trash = false;
    const until = new Date(Date.now() + 20 * 86_400_000).toISOString();
    const link = { ...item('cabins'), originalFileName: 'Quiet cabins', bookmark: { url: 'https://are.na/1' } };
    serve([item('a'), link as never]);
    vi.mocked(getTrashSummary).mockResolvedValue({
      count: 1,
      offline: 0,
      bytes: 100,
      pendingDeletion: 0,
      bookmarks: { count: 1, nextGoesAt: until },
    } as never);
    try {
      render(TrashManager);
      expect(
        await screen.findByText(/This item will be removed for good tonight\..*Saved links are kept until/),
      ).toBeInTheDocument();
      expect(await screen.findAllByText('Goes tonight')).toHaveLength(1);
      expect(screen.getByText(/^Removed for good on/)).toBeInTheDocument();
    } finally {
      flags.value.trash = true;
    }
  });

  it('shows the empty trash once, with no controls that have nothing to act on', async () => {
    serve([]);

    render(TrashManager);

    // FL-1412 (M13): the one empty-page pattern in place of the hero, with how long things wait.
    const title = await screen.findByRole('heading', { name: 'Trash is empty' });
    const empty = title.closest<HTMLElement>('[data-testid="frameleaf-empty-state"]')!;
    expect(empty).toHaveTextContent(
      'Deleted photos, videos and saved links wait here for 30 days before they are removed for good.',
    );
    expect(empty.querySelector('button, a')).toBeNull();
    expect(screen.getAllByTestId('frameleaf-empty-state')).toHaveLength(1);
    expect(screen.queryByText(en.frameleaf_trash_hero_empty_title)).toBeNull();
    expect(screen.queryByText(en.frameleaf_trash_hero_label)).toBeNull();
    expect(screen.queryByRole('searchbox')).toBeNull();
    expect(screen.queryByText(en.frameleaf_trash_manage_all)).toBeNull();
  });

  it('with the Trash off and nothing in it, says so and offers its setting only to an administrator', async () => {
    flags.value.trash = false;
    serve([]);
    try {
      render(TrashManager);
      const title = await screen.findByRole('heading', { name: 'Trash is empty' });
      const empty = title.closest<HTMLElement>('[data-testid="frameleaf-empty-state"]')!;
      expect(empty).toHaveTextContent(en.frameleaf_trash_retention_disabled);
      // the person signed in here is not an administrator
      expect(empty.querySelector('button, a')).toBeNull();
    } finally {
      flags.value.trash = true;
    }
  });

  it('permanently deletes only the reviewed items, after the typed confirmation', async () => {
    serve([item('lake'), item('camp')]);
    vi.mocked(reviewTrash).mockResolvedValue({
      action: TrashReviewAction.Delete,
      count: 1,
      bytes: 2048,
      retainedOriginals: 0,
      retainedBytes: 0,
      names: ['lake.jpg'],
      token: 'reviewed-token',
    });
    vi.mocked(applyTrashReview).mockResolvedValue({ count: 1 });

    render(TrashManager);
    await fireEvent.click(await screen.findByLabelText('Select lake.jpg'));
    await fireEvent.click(screen.getByRole('button', { name: 'Delete permanently (1)' }));

    await waitFor(() =>
      expect(reviewTrash).toHaveBeenCalledWith({ trashReviewDto: { action: TrashReviewAction.Delete, ids: ['lake'] } }),
    );
    // A few of the account's own selected items: the summary and the danger button confirm it, with
    // nothing to type (design review finding 74).
    const confirm = await screen.findByRole('button', { name: 'Delete permanently' });
    expect(screen.queryByLabelText(en.frameleaf_trash_review_confirm_label)).toBeNull();
    expect(confirm).toBeEnabled();
    await fireEvent.click(confirm);

    await waitFor(() =>
      expect(applyTrashReview).toHaveBeenCalledWith({
        trashApplyDto: { action: TrashReviewAction.Delete, ids: ['lake'], token: 'reviewed-token' },
      }),
    );
  });

  it('finishes a permanent delete whose own change reaches the page before the answer', async () => {
    serve([item('lake'), item('camp')]);
    vi.mocked(reviewTrash).mockResolvedValue({
      action: TrashReviewAction.Delete,
      count: 1,
      bytes: 2048,
      retainedOriginals: 0,
      retainedBytes: 0,
      names: ['lake.jpg'],
      token: 'reviewed-token',
    });
    const applied = deferred<Awaited<ReturnType<typeof applyTrashReview>>>();
    vi.mocked(applyTrashReview).mockReturnValue(applied.promise);

    render(TrashManager);
    await fireEvent.click(await screen.findByLabelText('Select lake.jpg'));
    await fireEvent.click(screen.getByRole('button', { name: 'Delete permanently (1)' }));
    await fireEvent.click(await screen.findByRole('button', { name: 'Delete permanently' }));
    await waitFor(() => expect(applyTrashReview).toHaveBeenCalled());

    // The server's account-local effect for this very deletion arrives over the socket first.
    serve([item('camp')]);
    bus.socket.get('AssetLocalEffectsV1')?.({
      streamEpoch: 'actual-stream',
      sequence: '7',
      effectId: 'effect-7',
      assetIds: ['lake'],
      revokedOperationIds: [],
    } as never);
    applied.resolve({ count: 1 });

    expect(await screen.findByText('Permanently deleted 1 item from your trash.')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Delete permanently' })).toBeNull());
  });

  it('says so when the trash changed after the review, and changes nothing', async () => {
    serve([item('lake')]);
    vi.mocked(reviewTrash).mockResolvedValue({
      action: TrashReviewAction.Empty,
      count: 1,
      bytes: 2048,
      retainedOriginals: 0,
      retainedBytes: 0,
      names: ['lake.jpg'],
      token: 'stale-token',
    });
    vi.mocked(applyTrashReview).mockRejectedValue(httpError(409));

    render(TrashManager);
    await screen.findByText('lake.jpg');
    await fireEvent.click(screen.getByRole('button', { name: 'Empty Trash (1)' }));
    // Emptying the whole trash still asks for the count to be typed; capitals do not matter.
    const confirm = await screen.findByRole('button', { name: 'Delete permanently' });
    expect(confirm).toBeDisabled();
    await fireEvent.input(await screen.findByLabelText(en.frameleaf_trash_review_confirm_label), {
      target: { value: 'delete 1' },
    });
    await fireEvent.click(confirm);

    expect(await screen.findByText(en.frameleaf_trash_error_changed)).toBeInTheDocument();
    expect(reviewTrash).toHaveBeenCalledWith({ trashReviewDto: { action: TrashReviewAction.Empty } });
    // FL-1771: the refused token cannot be sent again; only a new review can delete
    await waitFor(() => expect(confirm).toBeDisabled());
  });

  it('restores one item through its review', async () => {
    serve([item('lake')]);
    vi.mocked(reviewTrash).mockResolvedValue({
      action: TrashReviewAction.Restore,
      count: 1,
      bytes: 2048,
      retainedOriginals: 0,
      retainedBytes: 0,
      names: ['lake.jpg'],
      token: 'restore-token',
    });
    vi.mocked(applyTrashReview).mockResolvedValue({ count: 1 });

    render(TrashManager);
    await screen.findByText('lake.jpg');
    await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_trash_restore }));

    await waitFor(() =>
      expect(applyTrashReview).toHaveBeenCalledWith({
        trashApplyDto: { action: TrashReviewAction.Restore, ids: ['lake'], token: 'restore-token' },
      }),
    );
  });

  describe('Restore all (design review finding 76)', () => {
    const review = (action: TrashReviewAction, count: number) => ({
      action,
      count,
      bytes: count * 2048,
      retainedOriginals: 0,
      retainedBytes: 0,
      names: [],
      token: `${action}-token`,
    });
    const restoreAll = () => screen.getByRole('button', { name: /^Restore all/ });

    it('clears the page before the server answers', async () => {
      serve([item('lake'), item('pier')]);
      let answer!: (value: ReturnType<typeof review>) => void;
      vi.mocked(reviewTrash).mockReturnValue(new Promise((resolve) => (answer = resolve)) as never);
      vi.mocked(applyTrashReview).mockResolvedValue({ count: 2 });

      render(TrashManager);
      await screen.findByText('lake.jpg');
      await fireEvent.click(restoreAll());

      await waitFor(() => expect(screen.queryByText('lake.jpg')).not.toBeInTheDocument());
      expect(screen.queryByText('pier.jpg')).not.toBeInTheDocument();
      expect(applyTrashReview).not.toHaveBeenCalled();

      answer(review(TrashReviewAction.RestoreAll, 2));
      await waitFor(() =>
        expect(applyTrashReview).toHaveBeenCalledWith({
          trashApplyDto: { action: TrashReviewAction.RestoreAll, ids: undefined, token: 'restore-all-token' },
        }),
      );
    });

    it('puts the items back on the page, with the reason, when the restore fails', async () => {
      serve([item('lake'), item('pier')]);
      vi.mocked(reviewTrash).mockRejectedValue(httpError(409));

      render(TrashManager);
      await screen.findByText('lake.jpg');
      await fireEvent.click(restoreAll());

      expect(await screen.findByText(en.frameleaf_trash_error_changed)).toBeInTheDocument();
      expect(screen.getByText('lake.jpg')).toBeInTheDocument();
      expect(screen.getByText('pier.jpg')).toBeInTheDocument();
    });

    it('says what was restored even when its own change reaches the page first', async () => {
      serve([item('lake')]);
      vi.mocked(reviewTrash).mockResolvedValue(review(TrashReviewAction.Restore, 1));
      const applied = deferred<Awaited<ReturnType<typeof applyTrashReview>>>();
      vi.mocked(applyTrashReview).mockReturnValue(applied.promise);

      render(TrashManager);
      await screen.findByText('lake.jpg');
      await fireEvent.click(screen.getByRole('button', { name: en.frameleaf_trash_restore }));
      await waitFor(() => expect(applyTrashReview).toHaveBeenCalled());
      serve([]);
      bus.socket.get('AssetLocalEffectsV1')?.({
        streamEpoch: 'actual-stream',
        sequence: '9',
        effectId: 'effect-9',
        assetIds: ['lake'],
        revokedOperationIds: [],
      } as never);
      applied.resolve({ count: 1 });

      expect(await screen.findByText('Restored 1 item to your library.')).toBeInTheDocument();
    });

    it('offers Undo, which moves the same items back to the trash', async () => {
      serve([item('lake'), item('pier'), item('gone', { isOffline: true })]);
      vi.mocked(reviewTrash).mockImplementation(({ trashReviewDto }) =>
        Promise.resolve(review(trashReviewDto.action, 2)),
      );
      vi.mocked(applyTrashReview).mockResolvedValue({ count: 2 });

      render(TrashManager);
      await screen.findByText('lake.jpg');
      await fireEvent.click(restoreAll());
      await fireEvent.click(await screen.findByRole('button', { name: en.undo }));

      await waitFor(() =>
        expect(applyTrashReview).toHaveBeenCalledWith({
          trashApplyDto: { action: TrashReviewAction.Trash, ids: ['lake', 'pier'], token: 'trash-token' },
        }),
      );
      await waitFor(() => expect(screen.queryByRole('button', { name: en.undo })).not.toBeInTheDocument());
    });

    it('does not offer Undo when the items restored are not the ones it knows', async () => {
      serve([item('lake'), item('pier')]);
      vi.mocked(reviewTrash).mockResolvedValue(review(TrashReviewAction.RestoreAll, 3));
      vi.mocked(applyTrashReview).mockResolvedValue({ count: 3 });

      render(TrashManager);
      await screen.findByText('lake.jpg');
      await fireEvent.click(restoreAll());

      await waitFor(() => expect(applyTrashReview).toHaveBeenCalled());
      expect(await screen.findByText(/^Restored 3 items/)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: en.undo })).not.toBeInTheDocument();
    });
  });

  describe('saved links (FL-2026)', () => {
    const link = (id: string, overrides: Partial<NonNullable<TrashItemResponseDto['bookmark']>> = {}) =>
      item(id, {
        originalFileName: 'Quiet cabins',
        type: AssetTypeEnum.Other,
        fileSizeInByte: null,
        bookmark: {
          url: 'https://www.are.na/block/1',
          previewAssetId: null,
          libraryScope: LibraryScope.Design,
          albumNames: ['Warm outdoors'],
          ...overrides,
        },
      });
    const serveWith = (photos: TrashItemResponseDto[], links: TrashItemResponseDto[]) => {
      serve([...photos, ...links]);
      vi.mocked(getTrashSummary).mockResolvedValue({
        count: photos.length,
        offline: 0,
        bytes: photos.length * 2048,
        pendingDeletion: 0,
        nextGoesAt: null,
        freesBytes: photos.length * 2048,
        bookmarks: { count: links.length, nextGoesAt: null },
      });
      vi.mocked(reviewTrash).mockImplementation(({ trashReviewDto: dto }) => {
        const bookmarkCount = dto.bookmarkIds?.length ?? (dto.includeBookmarks ? links.length : 0);
        return Promise.resolve({
          action: dto.action,
          count: (dto.ids?.length ?? (dto.bookmarkIds ? 0 : photos.length)) + bookmarkCount,
          bookmarkCount,
          bytes: 0,
          retainedOriginals: 0,
          retainedBytes: 0,
          names: [],
          token: `${dto.action}-token`,
        });
      });
    };

    it('lists them beside photos with their site, and counts both', async () => {
      serveWith([item('lake')], [link('cabins'), link('lookbook', { previewAssetId: 'picture' })]);
      render(TrashManager);

      expect(
        await screen.findByRole('heading', { name: '1 file and 2 saved links are in your Trash' }),
      ).toBeInTheDocument();
      expect(screen.getByText('3 of 3 items')).toBeInTheDocument();
      expect(screen.getAllByText('are.na · Boards')).toHaveLength(2);
      expect(screen.getAllByText('Saved link')).toHaveLength(2);
      // the link's own picture, never a thumbnail asked for with the link's id
      expect(screen.getAllByRole('img', { name: 'Quiet cabins' })).toHaveLength(1);
      expect(screen.getByRole('img', { name: 'Quiet cabins' })).toHaveAttribute(
        'src',
        expect.stringContaining('/picture/'),
      );
      expect(getTrashItems).toHaveBeenLastCalledWith(
        expect.objectContaining({ bookmarks: TrashBookmarkFilter.Include }),
      );
    });

    it('narrows to saved links, and leaves them out of Photos', async () => {
      serveWith([item('lake')], [link('cabins')]);
      render(TrashManager);
      await screen.findByText('lake.jpg');
      await fireEvent.change(screen.getByLabelText('Show'), { target: { value: 'links' } });
      await waitFor(() =>
        expect(getTrashItems).toHaveBeenLastCalledWith(
          expect.objectContaining({ bookmarks: TrashBookmarkFilter.Only }),
        ),
      );
      await fireEvent.change(screen.getByLabelText('Show'), { target: { value: 'image' } });
      await waitFor(() =>
        expect(getTrashItems).toHaveBeenLastCalledWith(expect.objectContaining({ $type: AssetTypeEnum.Image })),
      );
      expect(vi.mocked(getTrashItems).mock.lastCall?.[0]).not.toHaveProperty('bookmarks');
    });

    // FL-2236: fonts and design files are in the Trash too; the hero never calls them photos, and a filter shows them
    it('names fonts and design files as items, and has a filter for every kind', async () => {
      serve([
        item('trip', { type: AssetTypeEnum.Video, originalFileName: 'trip.mp4' }),
        item('poster', { originalFileName: 'poster.psd' }),
        item('inter', { type: AssetTypeEnum.Other, originalFileName: 'InterVariable.ttf' }),
      ]);
      render(TrashManager);

      expect(await screen.findByRole('heading', { name: '3 items are in your Trash' })).toBeInTheDocument();
      const show = screen.getByLabelText('Show');
      for (const [value, type] of [
        ['image', AssetTypeEnum.Image],
        ['video', AssetTypeEnum.Video],
        ['audio', AssetTypeEnum.Audio],
        ['other', AssetTypeEnum.Other],
      ] as const) {
        await fireEvent.change(show, { target: { value } });
        await waitFor(() => expect(getTrashItems).toHaveBeenLastCalledWith(expect.objectContaining({ $type: type })));
      }
    });

    it('says where a restored link went, and Undo moves it back', async () => {
      serveWith([], [link('cabins')]);
      vi.mocked(applyTrashReview).mockResolvedValue({ count: 1 });
      render(TrashManager);
      await fireEvent.click(await screen.findByRole('button', { name: 'Restore' }));

      expect(await screen.findByText('“Quiet cabins” is back in Boards, in Warm outdoors.')).toBeInTheDocument();
      expect(applyTrashReview).toHaveBeenLastCalledWith({
        trashApplyDto: { action: TrashReviewAction.Restore, ids: [], bookmarkIds: ['cabins'], token: 'restore-token' },
      });
      await waitFor(() => expect(screen.getByRole('button', { name: en.undo })).toBeEnabled());
      await fireEvent.click(screen.getByRole('button', { name: en.undo }));
      await waitFor(() =>
        expect(applyTrashReview).toHaveBeenLastCalledWith({
          trashApplyDto: { action: TrashReviewAction.Trash, ids: [], bookmarkIds: ['cabins'], token: 'trash-token' },
        }),
      );
    });

    it('deletes chosen links and photos together, after saying what goes', async () => {
      serveWith([item('lake')], [link('cabins')]);
      vi.mocked(applyTrashReview).mockResolvedValue({ count: 2 });
      render(TrashManager);
      await fireEvent.click(await screen.findByLabelText('Select lake.jpg'));
      await fireEvent.click(screen.getByLabelText('Select Quiet cabins'));
      await fireEvent.click(screen.getByRole('button', { name: 'Delete permanently (2)' }));

      expect(
        await screen.findByRole('heading', { name: 'Remove 1 file and 1 saved link for good?' }),
      ).toBeInTheDocument();
      expect(screen.getByText('This cannot be undone')).toBeInTheDocument();
      expect(screen.getByText(/Notes and tags on saved links go too/)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Keep them' })).toBeInTheDocument();
      expect(applyTrashReview).not.toHaveBeenCalled();
      await fireEvent.click(screen.getByRole('button', { name: 'Delete permanently' }));
      await waitFor(() =>
        expect(applyTrashReview).toHaveBeenCalledWith({
          trashApplyDto: {
            action: TrashReviewAction.Delete,
            ids: ['lake'],
            bookmarkIds: ['cabins'],
            token: 'delete-token',
          },
        }),
      );
    });

    it('covers them in Empty Trash', async () => {
      serveWith([item('lake')], [link('cabins')]);
      render(TrashManager);
      await fireEvent.click(await screen.findByRole('button', { name: 'Empty Trash (2)' }));
      await waitFor(() =>
        expect(reviewTrash).toHaveBeenCalledWith({
          trashReviewDto: { action: TrashReviewAction.Empty, includeBookmarks: true },
        }),
      );
    });
  });

  it('lists a missing external original without offering to change it', async () => {
    serve([item('lake'), item('gone', { isOffline: true })]);

    render(TrashManager);

    expect(await screen.findByText('gone.jpg')).toBeInTheDocument();
    expect(screen.queryByLabelText('Select gone.jpg')).toBeNull();
    expect(screen.getByText(en.frameleaf_trash_offline)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Empty Trash (1)' })).toBeInTheDocument();
  });

  describe('when the trash changes elsewhere', () => {
    it('C2 RED: drops an awaited older page immediately on a newer complete local effect', async () => {
      serve([]);
      const old = deferred<Awaited<ReturnType<typeof getTrashItems>>>();
      vi.mocked(getTrashItems).mockReturnValueOnce(old.promise);
      render(TrashManager);
      await waitFor(() => expect(getTrashItems).toHaveBeenCalledTimes(1));
      serve([item('fresh')]);
      bus.socket.get('AssetLocalEffectsV1')?.({
        streamEpoch: 'actual-stream',
        sequence: '2',
        effectId: 'effect-2',
        assetIds: ['stale', 'fresh'],
        revokedOperationIds: [],
      } as never);
      old.resolve({ items: [item('stale')], total: 1, nextPage: null });
      await tick();
      expect(screen.queryByText('stale.jpg')).toBeNull();
      expect(await screen.findByText('fresh.jpg', {}, reload)).toBeInTheDocument();
      expect(screen.queryByText('stale.jpg')).toBeNull();
    });

    it('reloads when something is trashed, keeping the selection', async () => {
      serve([item('lake'), item('camp')]);
      render(TrashManager);
      await fireEvent.click(await screen.findByLabelText('Select lake.jpg'));

      serve([item('fresh'), item('lake'), item('camp')]);
      server.trash(['fresh']);

      expect(await screen.findByText('fresh.jpg', {}, reload)).toBeInTheDocument();
      expect(getTrashItems).toHaveBeenCalledTimes(2);
      expect(screen.getByRole('button', { name: 'Restore (1)' })).toBeEnabled();
      expect(screen.getByLabelText('Select lake.jpg')).toBeChecked();
    });

    it('drops a restored item and its selection at once, then reloads', async () => {
      serve([item('lake'), item('camp')]);
      render(TrashManager);
      await fireEvent.click(await screen.findByLabelText('Select lake.jpg'));
      await fireEvent.click(screen.getByLabelText('Select camp.jpg'));
      expect(screen.getByRole('button', { name: 'Restore (2)' })).toBeInTheDocument();

      serve([item('camp')]);
      server.restore(['lake']);
      flushSync();

      expect(screen.queryByText('lake.jpg')).toBeNull();
      expect(screen.getByRole('button', { name: 'Restore (1)' })).toBeInTheDocument();
      expect(screen.getByLabelText('Select camp.jpg')).toBeChecked();
      await waitFor(() => expect(getTrashItems).toHaveBeenCalledTimes(2), reload);
    });

    it('drops a permanently deleted item and clears its selection, then reloads', async () => {
      serve([item('lake'), item('camp')]);
      render(TrashManager);
      await fireEvent.click(await screen.findByLabelText('Select lake.jpg'));

      serve([item('camp')]);
      server.delete('lake');
      flushSync();

      expect(screen.queryByText('lake.jpg')).toBeNull();
      expect(screen.getByRole('button', { name: 'Delete permanently (0)' })).toBeDisabled();
      expect(screen.queryByRole('button', { name: en.frameleaf_trash_clear_selection })).toBeNull();
      await waitFor(() => expect(getTrashItems).toHaveBeenCalledTimes(2), reload);
      expect(screen.getByText('camp.jpg')).toBeInTheDocument();
    });

    it('prunes a selected item the reload no longer lists', async () => {
      serve([item('lake'), item('camp')]);
      render(TrashManager);
      await fireEvent.click(await screen.findByLabelText('Select lake.jpg'));

      // another device emptied part of the trash; only the event for an unrelated item arrived
      serve([item('camp')]);
      server.trash(['elsewhere']);

      await waitFor(() => expect(screen.queryByText('lake.jpg')).toBeNull(), reload);
      expect(screen.getByRole('button', { name: 'Restore (0)' })).toBeDisabled();
      expect(screen.queryByRole('button', { name: en.frameleaf_trash_clear_selection })).toBeNull();
    });
  });

  describe('when the session is locked or unlocked', () => {
    it('hides Locked media at once on lock, clears the selection and reloads', async () => {
      sessionAccess.isElevated = true;
      serve([item('lake'), item('vault', { isLocked: true })]);
      render(TrashManager);
      await fireEvent.click(await screen.findByLabelText('Select vault.jpg'));

      // the reload after the lock has not answered yet
      let answer: (value: Awaited<ReturnType<typeof getTrashItems>>) => void = () => {};
      vi.mocked(getTrashItems).mockReturnValue(new Promise((resolve) => (answer = resolve)) as never);
      sessionAccess.isElevated = false;
      flushSync();

      expect(screen.queryByText('vault.jpg')).toBeNull();
      expect(screen.getByText('lake.jpg')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Restore (0)' })).toBeDisabled();
      expect(getTrashItems).toHaveBeenCalledTimes(2);

      answer({ items: [item('lake')], total: 1, nextPage: null });
      await waitFor(() => expect(screen.getByText(/^1 of \d+ items?$/)).toBeInTheDocument());
      expect(screen.queryByText('vault.jpg')).toBeNull();
    });

    it('reloads on unlock to show what the session may now see, starting a fresh selection', async () => {
      serve([item('lake')]);
      render(TrashManager);
      await fireEvent.click(await screen.findByLabelText('Select lake.jpg'));

      serve([item('lake'), item('vault', { isLocked: true })]);
      sessionAccess.isElevated = true;
      flushSync();

      expect(await screen.findByText('vault.jpg')).toBeInTheDocument();
      expect(getTrashItems).toHaveBeenCalledTimes(2);
      expect(screen.getByLabelText('Select lake.jpg')).not.toBeChecked();
      expect(screen.getByRole('button', { name: 'Restore (0)' })).toBeDisabled();
    });
  });

  describe('grid virtualization', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('mounts only visible rows plus overscan for large trash lists and keeps select-all intact', async () => {
      const computed = getComputedStyle;
      vi.spyOn(globalThis, 'getComputedStyle').mockImplementation((element, pseudo) => {
        const style = computed(element, pseudo);
        if (element instanceof HTMLElement && element.classList.contains('tm-grid')) {
          const grid: Record<string, string> = { gridTemplateColumns: '200px 200px 200px 200px', rowGap: '16px' };
          return new Proxy(style, { get: (target, key: string) => grid[key] ?? Reflect.get(target, key) });
        }
        return style;
      });
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        const height = this.tagName === 'ARTICLE' ? 240 : 0;
        return { top: -scrollY, left: 0, right: 0, bottom: 0, x: 0, y: 0, width: 200, height } as DOMRect;
      });
      vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(768);
      vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(848);

      const rows = Array.from({ length: 400 }, (_, index) => item(`item-${index}`));
      serve(rows);
      const { container } = render(TrashManager);

      // 768px viewport / 256px row pitch = 3 visible rows + 3 overscan below = 6 rows * 4 cols = 24 articles.
      await waitFor(() => expect(container.querySelectorAll('article[data-row-id]')).toHaveLength(24));
      const grid = container.querySelector<HTMLElement>('.tm-grid')!;
      expect(grid.style.minHeight).toBe(`${100 * 256 - 16}px`);

      // Select all still selects all 400 items even though only 24 articles are mounted.
      await fireEvent.click(screen.getByLabelText('Select all'));
      expect(screen.getByRole('button', { name: 'Restore (400)' })).toBeEnabled();

      // Scrolling down shifts the mounted window while keeping the DOM count bounded.
      vi.spyOn(globalThis, 'scrollY', 'get').mockReturnValue(50 * 256);
      dispatchEvent(new Event('scroll'));
      await waitFor(() =>
        expect(container.querySelector<HTMLElement>('article[data-row-id]')?.dataset.rowId).toBe(
          `item-${(50 - 3) * 4}`,
        ),
      );
      expect(container.querySelectorAll('article[data-row-id]')).toHaveLength((3 + 3 + 3) * 4);
      expect(grid.style.paddingTop).toBe(`${(50 - 3) * 256}px`);
    });
  });
});

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((onResolve) => {
    resolve = onResolve;
  });
  return { promise, resolve };
};
