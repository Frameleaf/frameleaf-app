import { sdkMock } from '$lib/__mocks__/sdk.mock';
import { refusedByLibraryMove } from '$lib/frameleaf/library-move-refusal';
import { LibraryMoveSession, MOVE_POLL_MS } from '$lib/frameleaf/library-move.svelte';

const none = { paused: false, stalled: false, lastContactAt: null, leaseExpiresAt: null };
const moving = {
  paused: true,
  stalled: false,
  lastContactAt: '2026-12-12T14:40:00.000Z',
  leaseExpiresAt: '2026-12-12T16:40:00.000Z',
};

describe('the library move notice (FL-2031)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
  });
  afterEach(() => vi.useRealTimers());

  it('follows a move: moving, left unfinished, back on, and closed', async () => {
    const session = new LibraryMoveSession();
    sdkMock.getLibraryMoveNotice.mockResolvedValue(none);
    const stop = session.watch();
    await vi.advanceTimersByTimeAsync(0);
    expect(session.state).toBe('none');

    // nothing is asked again while nothing is paused
    await vi.advanceTimersByTimeAsync(5 * MOVE_POLL_MS);
    expect(sdkMock.getLibraryMoveNotice).toHaveBeenCalledTimes(1);

    sdkMock.getLibraryMoveNotice.mockResolvedValue(moving);
    await session.refresh();
    expect(session.state).toBe('moving');
    sdkMock.getLibraryMoveNotice.mockResolvedValue({ ...moving, stalled: true });
    await vi.advanceTimersByTimeAsync(MOVE_POLL_MS);
    expect(session.state).toBe('stalled');
    // the server is away for part of a move: the last answer holds
    sdkMock.getLibraryMoveNotice.mockRejectedValue(new Error('offline'));
    await vi.advanceTimersByTimeAsync(MOVE_POLL_MS);
    expect(session.state).toBe('stalled');
    sdkMock.getLibraryMoveNotice.mockResolvedValue(none);
    await vi.advanceTimersByTimeAsync(MOVE_POLL_MS);
    expect(session.state).toBe('resumed');
    session.dismiss();
    expect(session.state).toBe('none');
    stop();
  });

  it('lets go when asked, and keeps the pause shown when the server could not', async () => {
    const session = new LibraryMoveSession();
    sdkMock.getLibraryMoveNotice.mockResolvedValue({ ...moving, stalled: true });
    await session.refresh();
    sdkMock.resumeLibraryMovePause.mockRejectedValueOnce(new Error('no'));
    await expect(session.resume()).rejects.toThrow();
    expect(session.state).toBe('stalled');
    // the pause is lifted even when the read after it does not get through
    sdkMock.getLibraryMoveNotice.mockRejectedValue(new Error('offline'));
    await session.resume();
    expect(session.state).toBe('resumed');
  });

  it('knows a refusal because of a move, for an upload and for any other change', () => {
    const body = { message: 'x', error: 'library_move_in_progress' };
    expect(refusedByLibraryMove({ name: 'ApiError', details: body })).toBe('upload');
    expect(refusedByLibraryMove({ name: 'HttpError', data: body })).toBe('change');
    expect(refusedByLibraryMove({ name: 'HttpError', data: JSON.stringify(body) })).toBe('change');
    expect(refusedByLibraryMove({ name: 'HttpError', data: { error: 'Service Unavailable' } })).toBeNull();
    expect(refusedByLibraryMove({ name: 'HttpError', data: 'not json' })).toBeNull();
    expect(refusedByLibraryMove(undefined)).toBeNull();
  });
});
