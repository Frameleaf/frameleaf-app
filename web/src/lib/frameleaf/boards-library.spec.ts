import { AlbumKind, AlbumUserRole, LibraryViewScope, type BoardsLibraryResponseDto } from '@frameleaf/sdk';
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

  it('undo takes the choice back and puts back the ones inside it, from the outside in', async () => {
    const before = answer({
      collections: [
        { id: 'logos', shown: false },
        { id: 'spring', shown: true },
      ],
    });
    sdkMock.getBoardsLibrary.mockResolvedValue(before);
    await boardsLibrary.refresh();
    const on = answer({ collections: [{ id: 'brand', shown: true }] });
    sdkMock.updateBoardsLibrary.mockResolvedValueOnce(on);
    sdkMock.getBoardsLibrary.mockResolvedValue(on);
    await boardsLibrary.show({ collectionId: 'brand' }, true, 'Brand');
    // The server forgot the choices inside: each is made again.
    sdkMock.updateBoardsLibrary
      .mockResolvedValueOnce(answer({ collections: [{ id: 'brand', shown: false }] }))
      .mockResolvedValueOnce(answer({ collections: [{ id: 'spring', shown: true }] }))
      .mockResolvedValueOnce(before);
    sdkMock.getBoardsLibrary.mockResolvedValue(before);
    await waitFor(() => expect(boardsLibrary.ready).toBe(true));
    undo();
    await waitFor(() => expect(saved()).toHaveLength(4));
    expect(saved().slice(1)).toEqual([
      { collectionId: 'brand', shown: false },
      { collectionId: 'spring', shown: true },
      { collectionId: 'logos', shown: false },
    ]);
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
    await Promise.resolve();
    expect(saved()).toHaveLength(2);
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
