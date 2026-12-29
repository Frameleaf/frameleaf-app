import { AlbumKind, AlbumUserRole, LibraryViewScope, type BoardsLibraryResponseDto } from '@frameleaf/sdk';
import { toastManager } from '@frameleaf/ui';
import { waitFor } from '@testing-library/svelte';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { boardsLibrary, LIBRARY_POLL_MS } from '$lib/frameleaf/boards-library.svelte';
import { railSession } from '$lib/frameleaf/rail-session.svelte';
import { toastUndo } from '$lib/frameleaf/toast';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { preferencesFactory } from '@test-data/factories/preferences-factory';
import { userAdminFactory } from '@test-data/factories/user-factory';

vi.mock('$lib/frameleaf/toast', () => ({ toastUndo: vi.fn() }));

const answer = (more: Partial<BoardsLibraryResponseDto> = {}): BoardsLibraryResponseDto => ({
  collections: [],
  creators: [],
  allCreators: false,
  updating: false,
  ...more,
});
const album = (id: string, parentId: string | null, role = AlbumUserRole.Owner) => ({
  id,
  parentId,
  role,
  kind: AlbumKind.Album,
});
const undo = () => vi.mocked(toastUndo).mock.lastCall![1]();
const saved = () =>
  sdkMock.updateBoardsLibrary.mock.calls.map(([{ boardsLibraryUpdateDto }]) => boardsLibraryUpdateDto);

describe('boardsLibrary (FL-2493)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authManager.setUser(userAdminFactory.build());
    authManager.setPreferences(preferencesFactory.build());
    railSession.albums[LibraryViewScope.Design] = {
      records: [
        album('brand', null),
        album('spring', 'brand'),
        album('logos', 'spring'),
        album('theirs', null, AlbumUserRole.Viewer),
        album('mine', 'theirs'),
      ],
    } as never;
    sdkMock.getPartners.mockResolvedValue([]);
    boardsLibrary.reset();
  });
  afterEach(() => {
    boardsLibrary.reset();
    delete railSession.albums[LibraryViewScope.Design];
    vi.useRealTimers();
  });

  it('follows the nearest collection with a choice, and every creator where one has none', async () => {
    sdkMock.getBoardsLibrary.mockResolvedValue(
      answer({
        collections: [
          { id: 'brand', shown: true },
          { id: 'spring', shown: false },
          { id: 'theirs', shown: true },
        ],
        creators: [{ id: 'ana', shown: false }],
        allCreators: true,
      }),
    );
    expect(boardsLibrary.ready).toBe(false);
    await boardsLibrary.refresh();
    expect(boardsLibrary.ready).toBe(true);
    const shown = (collectionId: string) => boardsLibrary.shown({ collectionId });
    expect([shown('brand'), shown('spring'), shown('logos')]).toEqual([true, false, false]);
    // Somebody else's collection above it says nothing about mine.
    expect(shown('mine')).toBe(false);
    expect(boardsLibrary.shown({ creatorId: 'ana' })).toBe(false);
    expect(boardsLibrary.shown({ creatorId: 'ben' })).toBe(true);
  });

  it.each([true, false])(
    'undo names the choice, for the server to put back what was there (shown: %s)',
    async (shown) => {
      const was = answer({ collections: [{ id: 'brand', shown: !shown }] });
      sdkMock.getBoardsLibrary.mockResolvedValue(was);
      await boardsLibrary.refresh();
      const now = answer({ collections: [{ id: 'brand', shown }] });
      sdkMock.updateBoardsLibrary.mockResolvedValueOnce({ ...now, changedAt: 'then' }).mockResolvedValue(was);
      sdkMock.getBoardsLibrary.mockResolvedValue(now);
      await boardsLibrary.show({ collectionId: 'brand' }, shown, 'Brand');
      await waitFor(() => expect(boardsLibrary.ready).toBe(true));
      undo();
      await waitFor(() => expect(saved()).toHaveLength(2));
      expect(saved()).toEqual([
        { collectionId: 'brand', shown },
        { collectionId: 'brand', shown: !shown, undo: 'then' },
      ]);
    },
  );

  it('says every creator in a sentence of its own', async () => {
    sdkMock.getBoardsLibrary.mockResolvedValue(answer());
    await boardsLibrary.refresh();
    sdkMock.updateBoardsLibrary.mockResolvedValueOnce(answer({ allCreators: true }));
    await boardsLibrary.show({ allCreators: true }, true, 'Creators');
    expect(vi.mocked(toastUndo).mock.lastCall![0]).toBe('frameleaf_boards2_every_shown');
  });

  it('says that the choices could not be read, until they are', async () => {
    sdkMock.getBoardsLibrary.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(answer());
    expect(boardsLibrary.unread).toBe(false);
    await boardsLibrary.refresh();
    expect([boardsLibrary.unread, boardsLibrary.ready]).toEqual([true, false]);
    await boardsLibrary.refresh();
    expect([boardsLibrary.unread, boardsLibrary.ready]).toEqual([false, true]);
  });

  it('undo leaves a later choice alone', async () => {
    sdkMock.getBoardsLibrary.mockResolvedValue(answer());
    await boardsLibrary.refresh();
    sdkMock.updateBoardsLibrary.mockResolvedValueOnce(answer({ allCreators: true }));
    sdkMock.getBoardsLibrary.mockResolvedValue(answer({ allCreators: true }));
    await boardsLibrary.show({ allCreators: true }, true, 'Creators');
    const first = vi.mocked(toastUndo).mock.lastCall![1];
    await waitFor(() => expect(boardsLibrary.ready).toBe(true));
    sdkMock.updateBoardsLibrary.mockResolvedValueOnce(answer());
    sdkMock.getBoardsLibrary.mockResolvedValue(answer());
    await boardsLibrary.show({ allCreators: true }, false, 'Creators');
    first();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(saved()).toHaveLength(2);
  });

  it.each([
    [
      'a collection, then the one inside it',
      { collectionId: 'brand' },
      { collectionId: 'spring' },
      answer({ collections: [{ id: 'brand', shown: true }] }),
      answer({
        collections: [
          { id: 'brand', shown: true },
          { id: 'spring', shown: false },
        ],
      }),
    ],
    [
      'every creator, then one creator',
      { allCreators: true as const },
      { creatorId: 'ana' },
      answer({ allCreators: true }),
      answer({ allCreators: true, creators: [{ id: 'ana', shown: false }] }),
    ],
  ])('says so when Undo can not take it back: %s', async (_, whole, part, first, second) => {
    const warned = vi.spyOn(toastManager, 'warning').mockReturnValue(undefined as never);
    const settled = () => waitFor(() => expect(boardsLibrary.ready).toBe(true));
    sdkMock.getBoardsLibrary.mockResolvedValue(answer());
    await boardsLibrary.refresh();
    sdkMock.getBoardsLibrary.mockResolvedValue(first);
    sdkMock.updateBoardsLibrary.mockResolvedValueOnce({ ...first, changedAt: 'then' });
    await boardsLibrary.show(whole, true, 'Whole');
    const undoWhole = vi.mocked(toastUndo).mock.lastCall![1];
    await settled();
    // Undo is pressed while the later choice is still being saved: it waits for it, and the server then changes nothing.
    sdkMock.getBoardsLibrary.mockResolvedValue(second);
    sdkMock.updateBoardsLibrary.mockResolvedValue(second);
    void boardsLibrary.show(part, false, 'Part');
    undoWhole();
    await waitFor(() => expect(warned).toHaveBeenCalledExactlyOnceWith('frameleaf_boards2_library_undo_late'));
    expect(saved().at(-1)).toEqual({ ...whole, shown: false, undo: 'then' });
    expect(saved()).toHaveLength(3);
    // One that is taken back says nothing.
    await settled();
    sdkMock.updateBoardsLibrary.mockResolvedValue(answer());
    sdkMock.getBoardsLibrary.mockResolvedValue(answer());
    undoWhole();
    await waitFor(() => expect(boardsLibrary.shown(whole)).toBe(false));
    expect(warned).toHaveBeenCalledOnce();
    warned.mockRestore();
  });

  it('drops an answer from before the choice, and takes one choice at a time', async () => {
    sdkMock.getBoardsLibrary.mockResolvedValue(answer());
    await boardsLibrary.refresh();
    let late: (value: BoardsLibraryResponseDto) => void = () => {};
    sdkMock.getBoardsLibrary.mockReturnValueOnce(new Promise((resolve) => (late = resolve)));
    const reading = boardsLibrary.refresh();
    const on = answer({ creators: [{ id: 'ana', shown: true }] });
    sdkMock.updateBoardsLibrary.mockResolvedValue(on);
    sdkMock.getBoardsLibrary.mockResolvedValue(on);
    const saving = boardsLibrary.show({ creatorId: 'ana' }, true, 'Ana');
    void boardsLibrary.show({ creatorId: 'ana' }, true, 'Ana');
    await saving;
    late(answer());
    await reading;
    expect(boardsLibrary.shown({ creatorId: 'ana' })).toBe(true);
    expect(saved()).toHaveLength(1);
  });

  it('says so to somebody with partners, and offers no undo when it failed', async () => {
    sdkMock.getPartners.mockResolvedValue([{}] as never);
    sdkMock.getBoardsLibrary.mockResolvedValue(answer());
    await boardsLibrary.refresh();
    sdkMock.updateBoardsLibrary.mockRejectedValueOnce(new Error('offline'));
    await boardsLibrary.show({ creatorId: 'ana' }, true, 'Ana');
    expect(toastUndo).not.toHaveBeenCalled();
    await waitFor(() => expect(boardsLibrary.ready).toBe(true));
    sdkMock.updateBoardsLibrary.mockResolvedValueOnce(answer({ creators: [{ id: 'ana', shown: true }] }));
    await boardsLibrary.show({ creatorId: 'ana' }, true, 'Ana');
    expect(vi.mocked(toastUndo).mock.lastCall![0]).toContain('frameleaf_boards2_library_partners');
  });

  it('asks again while a large collection is on its way, and stops when it is done', async () => {
    vi.useFakeTimers();
    sdkMock.getBoardsLibrary.mockResolvedValueOnce(answer({ updating: true })).mockResolvedValue(answer());
    await boardsLibrary.refresh();
    expect(boardsLibrary.updating).toBe(true);
    await vi.advanceTimersByTimeAsync(LIBRARY_POLL_MS);
    expect(boardsLibrary.updating).toBe(false);
    await vi.advanceTimersByTimeAsync(LIBRARY_POLL_MS * 5);
    expect(sdkMock.getBoardsLibrary).toHaveBeenCalledTimes(2);
  });
});
