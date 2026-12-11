import { PrintError, type PrintProject, type PrintProjectUpdate } from '$lib/frameleaf/prints/api';
import { ProjectAutosave, type AutosaveStatus } from '$lib/frameleaf/prints/project-autosave';

const project = (revision: number, price = 4699) =>
  ({ id: 'p1', revision, price, warnings: [] }) as unknown as PrintProject;
const body = (title: string) => ({ title, calendar: undefined });

function setup(save = vi.fn(async (update: PrintProjectUpdate) => project(update.revision + 1))) {
  const statuses: AutosaveStatus[] = [];
  const onSaved = vi.fn();
  const load = vi.fn(async () => project(7));
  const autosave = new ProjectAutosave({
    revision: 1,
    save,
    load,
    onSaved,
    onStatus: (status) => {
      statuses.push(status);
    },
    delay: 800,
  });
  return { autosave, save, load, onSaved, statuses };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('ProjectAutosave', () => {
  it('waits for a pause, then sends one save with the latest document and revision', async () => {
    const { autosave, save, onSaved } = setup();
    autosave.schedule(body('S'));
    autosave.schedule(body('Su'));
    await vi.advanceTimersByTimeAsync(500);
    autosave.schedule(body('Summer'));
    expect(save).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(800);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith({ revision: 1, title: 'Summer', calendar: undefined });
    expect(onSaved).toHaveBeenCalledWith(project(2));
    expect(autosave.revision).toBe(2);
    expect(autosave.status).toBe('saved');
  });

  it('never overlaps saves and sends a change made during a save with the new revision', async () => {
    let finish: (value: PrintProject) => void = () => {};
    const save = vi.fn(
      (update: PrintProjectUpdate) =>
        new Promise<PrintProject>((resolve) => {
          finish = () => resolve(project(update.revision + 1));
        }),
    );
    const { autosave } = setup(save);
    autosave.schedule(body('One'));
    await vi.advanceTimersByTimeAsync(800);
    autosave.schedule(body('Two'));
    await vi.advanceTimersByTimeAsync(800);
    expect(save).toHaveBeenCalledTimes(1);
    finish(project(2));
    await vi.advanceTimersByTimeAsync(0);
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1][0]).toEqual({ revision: 2, title: 'Two', calendar: undefined });
    finish(project(3));
    await vi.advanceTimersByTimeAsync(0);
    expect(autosave.status).toBe('saved');
    expect(autosave.revision).toBe(3);
  });

  it('stops saving on a revision conflict and keeps the edits', async () => {
    const save = vi.fn(async () => {
      throw new PrintError('revision', 409);
    });
    const { autosave, statuses } = setup(save);
    autosave.schedule(body('Mine'));
    await vi.advanceTimersByTimeAsync(800);
    expect(autosave.status).toBe('conflict');
    autosave.schedule(body('Mine, again'));
    await vi.advanceTimersByTimeAsync(5000);
    expect(save).toHaveBeenCalledTimes(1);
    expect(autosave.unsaved).toBe(true);
    expect(statuses).toEqual(['pending', 'saving', 'conflict']);
  });

  it('"Keep my changes" takes the newest revision and saves this document over it', async () => {
    const save = vi
      .fn()
      .mockRejectedValueOnce(new PrintError('revision', 409))
      .mockImplementation(async (update: PrintProjectUpdate) => project(update.revision + 1));
    const { autosave, load } = setup(save);
    autosave.schedule(body('Mine'));
    await vi.advanceTimersByTimeAsync(800);
    autosave.schedule(body('Mine, later'));
    await autosave.keepMine();
    expect(load).toHaveBeenCalled();
    expect(save).toHaveBeenLastCalledWith({ revision: 7, title: 'Mine, later', calendar: undefined });
    expect(autosave.revision).toBe(8);
    expect(autosave.status).toBe('saved');
  });

  it('"Load the newer version" drops the edits and returns the server draft', async () => {
    const save = vi.fn().mockRejectedValue(new PrintError('revision', 409));
    const { autosave } = setup(save);
    autosave.schedule(body('Mine'));
    await vi.advanceTimersByTimeAsync(800);
    const latest = await autosave.loadNewer();
    expect(latest.revision).toBe(7);
    expect(autosave.unsaved).toBe(false);
    expect(autosave.status).toBe('idle');
    expect(autosave.revision).toBe(7);
  });

  it('keeps a failed save to send again with the next change or a retry', async () => {
    const save = vi
      .fn()
      .mockRejectedValueOnce(new PrintError('request_failed'))
      .mockImplementation(async (update: PrintProjectUpdate) => project(update.revision + 1));
    const { autosave } = setup(save);
    autosave.schedule(body('Mine'));
    await vi.advanceTimersByTimeAsync(800);
    expect(autosave.status).toBe('failed');
    expect(autosave.unsaved).toBe(true);
    await autosave.retry();
    expect(save).toHaveBeenLastCalledWith({ revision: 1, title: 'Mine', calendar: undefined });
    expect(autosave.status).toBe('saved');
  });

  it('sends a waiting change when the page closes', async () => {
    const { autosave, save } = setup();
    autosave.schedule(body('Last words'));
    autosave.dispose();
    await vi.advanceTimersByTimeAsync(0);
    expect(save).toHaveBeenCalledWith({ revision: 1, title: 'Last words', calendar: undefined });
  });
});
