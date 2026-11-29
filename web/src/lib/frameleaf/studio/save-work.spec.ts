import type { StudioProjectSessionState } from './project-session';
import { saveStudioWork, STUDIO_STAGE_WAIT_MS } from './save-work';

const setup = (patch: Partial<StudioProjectSessionState> = {}) => {
  const session = {
    state: {
      status: 'dirty',
      project: { hasLease: true },
      hasDraft: true,
      error: null,
      ...patch,
    } as StudioProjectSessionState,
    flush: vi.fn(async () => {}),
  };
  const set = (next: Partial<StudioProjectSessionState>) => void Object.assign(session.state, next);
  return { session, set };
};

afterEach(() => void vi.useRealTimers());

describe('saveStudioWork', () => {
  it('is done at once with nothing unsaved, also for a reviewer', async () => {
    const { session } = setup({ hasDraft: false, status: 'review' });
    await expect(saveStudioWork({ session })).resolves.toBe(true);
    expect(session.flush).not.toHaveBeenCalled();
  });

  it('stores the newest edit of an editor that also has an older draft staged', async () => {
    const { session, set } = setup();
    let dirty = true;
    const order: string[] = [];
    session.flush.mockImplementation(async () => {
      order.push('flush');
      set({ hasDraft: false, status: 'saved' });
    });
    const editorStaged = async () => {
      order.push('staged');
      dirty = false;
      return true;
    };
    await expect(saveStudioWork({ session, dirty: () => dirty, editorStaged })).resolves.toBe(true);
    expect(order).toEqual(['staged', 'flush']);
  });

  it('stores the held draft but is not done when the editor does not stage in time', async () => {
    const { session, set } = setup();
    session.flush.mockImplementation(async () => set({ hasDraft: false, status: 'saved' }));
    const editorStaged = vi.fn(async () => false);
    await expect(saveStudioWork({ session, dirty: () => true, editorStaged })).resolves.toBe(false);
    expect(session.flush).toHaveBeenCalledTimes(1);
    expect(editorStaged).toHaveBeenCalledWith(STUDIO_STAGE_WAIT_MS);
  });

  it('stores a draft whose commands were set aside for one more attempt', async () => {
    const { session, set } = setup();
    session.flush.mockImplementationOnce(async () => set({ status: 'dirty', error: 'HTTP 400' }));
    session.flush.mockImplementationOnce(async () => set({ hasDraft: false, status: 'saved', error: null }));
    await expect(saveStudioWork({ session })).resolves.toBe(true);
    expect(session.flush).toHaveBeenCalledTimes(2);
  });

  it('waits while the editor commits a save of its own', async () => {
    vi.useFakeTimers();
    const { session, set } = setup();
    const result = saveStudioWork({ session });
    await vi.advanceTimersByTimeAsync(2000);
    const asked = session.flush.mock.calls.length;
    expect(asked).toBeLessThan(10);
    set({ hasDraft: false, status: 'saved' });
    await vi.advanceTimersByTimeAsync(250);
    await expect(result).resolves.toBe(true);
  });

  it('saves edits made during the save too', async () => {
    const { session, set } = setup();
    session.flush.mockImplementationOnce(async () => set({ status: 'dirty' }));
    session.flush.mockImplementationOnce(async () => set({ hasDraft: false, status: 'saved' }));
    await expect(saveStudioWork({ session })).resolves.toBe(true);
    expect(session.flush).toHaveBeenCalledTimes(2);
  });

  it.each([
    { status: 'error', error: 'HTTP 413' },
    { status: 'offline' },
    { status: 'conflict' },
    { status: 'lease-lost' },
    { status: 'review' },
  ] as Partial<StudioProjectSessionState>[])(
    'is not done, and asks once, when the save ends as $status',
    async (end) => {
      const { session, set } = setup();
      session.flush.mockImplementation(async () => set(end));
      await expect(saveStudioWork({ session })).resolves.toBe(false);
      expect(session.flush).toHaveBeenCalledTimes(1);
    },
  );

  it('is not done when a second attempt fails too', async () => {
    const { session, set } = setup();
    session.flush.mockImplementation(async () => set({ status: 'dirty', error: 'HTTP 502' }));
    await expect(saveStudioWork({ session })).resolves.toBe(false);
    expect(session.flush).toHaveBeenCalledTimes(2);
  });

  it('is not done when the project is gone, which leaves no draft', async () => {
    const { session, set } = setup();
    session.flush.mockImplementation(async () => set({ hasDraft: false, status: 'forbidden' }));
    await expect(saveStudioWork({ session })).resolves.toBe(false);
  });

  it('is not done when the session closes while the editor stages', async () => {
    const { session, set } = setup();
    const editorStaged = async () => {
      set({ project: { ...session.state.project, hasLease: false } });
      return true;
    };
    await expect(saveStudioWork({ session, editorStaged })).resolves.toBe(false);
    expect(session.flush).not.toHaveBeenCalled();
  });

  it('ends for a session that keeps its draft without saving', async () => {
    const { session } = setup();
    await expect(saveStudioWork({ session, waitMs: 300 })).resolves.toBe(false);
  });

  it('is not done when the save throws or never ends', async () => {
    vi.useFakeTimers();
    const { session } = setup();
    session.flush.mockRejectedValueOnce(new Error('no'));
    await expect(saveStudioWork({ session })).resolves.toBe(false);
    session.flush.mockReturnValueOnce(new Promise(() => {}));
    const hung = saveStudioWork({ session, waitMs: 1000 });
    await vi.advanceTimersByTimeAsync(1000);
    await expect(hung).resolves.toBe(false);
  });
});
