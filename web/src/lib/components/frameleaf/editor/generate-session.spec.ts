import {
  AssetDevelopRevisionStatus,
  cancelAssetGenerativeEdit,
  createAssetGenerativeEdit,
  deleteAssetGenerativeEdit,
  getAssetGenerativeEdit,
  getAssetGenerativeEdits,
  revertAssetDevelop,
  type AssetGenerativeEditResponseDto,
} from '@frameleaf/sdk';
import { GENERATE_POLL_MS, GenerateSession } from './generate-session.svelte';

vi.mock('@frameleaf/sdk', async () => ({
  ...(await vi.importActual<typeof import('@frameleaf/sdk')>('@frameleaf/sdk')),
  getAssetGenerativeEdits: vi.fn(),
  createAssetGenerativeEdit: vi.fn(),
  getAssetGenerativeEdit: vi.fn(),
  cancelAssetGenerativeEdit: vi.fn(),
  deleteAssetGenerativeEdit: vi.fn(),
  revertAssetDevelop: vi.fn(),
}));

const edit = (id: string, status: AssetDevelopRevisionStatus): AssetGenerativeEditResponseDto =>
  ({
    id,
    assetId: 'asset',
    revisionId: `rev-${id}`,
    mode: 'instruct',
    prompt: 'Make it warmer',
    seed: 1,
    model: 'Qwen-Image-2.1',
    destination: 'local',
    referenceAssetId: null,
    cloudJobId: null,
    createdAt: '2026-12-04T12:00:00.000Z',
    revision: { id: `rev-${id}`, status, error: status === 'failed' ? 'no' : null },
  }) as unknown as AssetGenerativeEditResponseDto;

describe('GenerateSession (FL-945)', () => {
  let session: GenerateSession;
  const changed = vi.fn();

  beforeEach(async () => {
    // reset, not just cleared: no answer set by an earlier test leaks into this one
    vi.resetAllMocks();
    vi.useFakeTimers();
    vi.mocked(getAssetGenerativeEdits).mockResolvedValue({
      generativeDestinations: [{ destination: 'local', destinationId: null, available: true, reason: null }],
      edits: [],
    });
    vi.mocked(revertAssetDevelop).mockResolvedValue({} as never);
    vi.mocked(deleteAssetGenerativeEdit).mockResolvedValue(undefined as never);
    session = new GenerateSession({ id: 'asset', width: 400, height: 300 }, changed);
    await session.load();
    session.words = 'Make it warmer';
  });

  afterEach(async () => {
    // whatever is still running stops for good, and the teardown settles on fake timers
    vi.mocked(cancelAssetGenerativeEdit).mockImplementation(({ editId }) =>
      Promise.resolve(edit(editId, AssetDevelopRevisionStatus.Cancelled)),
    );
    session.dispose();
    await vi.advanceTimersByTimeAsync(0);
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  const runTo = async (result: AssetGenerativeEditResponseDto) => {
    vi.mocked(createAssetGenerativeEdit).mockResolvedValue(edit(result.id, AssetDevelopRevisionStatus.Queued));
    vi.mocked(getAssetGenerativeEdit).mockResolvedValue(result);
    await session.start('before');
    await vi.advanceTimersByTimeAsync(GENERATE_POLL_MS);
  };

  it('lets a refused edit reach the panel and goes back to ready', async () => {
    vi.mocked(createAssetGenerativeEdit).mockRejectedValue(new Error('refused'));
    await expect(session.start(null)).rejects.toThrow('refused');
    expect(session.phase).toBe('ready');
  });

  it('keeps earlier tries when a later one fails', async () => {
    await runTo(edit('one', AssetDevelopRevisionStatus.Rendered));
    expect(session.phase).toBe('result');
    await runTo(edit('two', AssetDevelopRevisionStatus.Failed));
    expect(session.phase).toBe('result');
    expect(session.lastFailed).toBe(true);
    expect(session.tries.map((item) => item.id)).toEqual(['one']);
  });

  it('discards unsaved tries before switching tool, back to the version before the first try', async () => {
    await runTo(edit('one', AssetDevelopRevisionStatus.Rendered));
    let reverted!: () => void;
    vi.mocked(revertAssetDevelop).mockReturnValue(new Promise((resolve) => (reverted = () => resolve({} as never))));
    const switching = session.setMode('extend');
    await vi.advanceTimersByTimeAsync(0);
    // the try is still the working version until the revert is done; the server refuses to remove it before
    expect(revertAssetDevelop).toHaveBeenCalledWith({
      id: 'asset',
      assetDevelopRevertDto: expect.objectContaining({ revisionId: 'before' }),
    });
    expect(deleteAssetGenerativeEdit).not.toHaveBeenCalled();
    reverted();
    await switching;
    expect(deleteAssetGenerativeEdit).toHaveBeenCalledWith({ id: 'asset', editId: 'one' });
    expect(session.mode).toBe('extend');
    expect(session.tries).toEqual([]);
  });

  it('puts the version before back only while one of its tries is still the working version', async () => {
    await runTo(edit('one', AssetDevelopRevisionStatus.Rendered));
    await runTo(edit('two', AssetDevelopRevisionStatus.Rendered));
    await session.discard();
    // a version saved elsewhere meanwhile is not one of them, so the server keeps it
    expect(revertAssetDevelop).toHaveBeenCalledWith({
      id: 'asset',
      assetDevelopRevertDto: { revisionId: 'before', onlyIfCurrent: ['rev-one', 'rev-two'] },
    });
  });

  it('gives up on a Cloud job removed elsewhere before it was found', async () => {
    await session.cloudConfirmed('rev-cloud');
    await vi.advanceTimersByTimeAsync(GENERATE_POLL_MS * 6);
    expect(session.phase).toBe('failed');
    expect(vi.mocked(getAssetGenerativeEdits).mock.calls.length).toBeLessThanOrEqual(6);
  });

  it('a Cloud job confirmed after Generate was left is stopped and removed when found', async () => {
    await session.close();
    vi.mocked(getAssetGenerativeEdits).mockResolvedValue({
      generativeDestinations: [],
      edits: [
        { ...edit('cloud', AssetDevelopRevisionStatus.Rendering), revisionId: 'rev-cloud', destination: 'cloud' },
      ],
    });
    vi.mocked(getAssetGenerativeEdit).mockResolvedValue(edit('cloud', AssetDevelopRevisionStatus.Rendering));
    vi.mocked(cancelAssetGenerativeEdit).mockResolvedValue(edit('cloud', AssetDevelopRevisionStatus.Cancelled));
    await session.cloudConfirmed('rev-cloud');
    await vi.advanceTimersByTimeAsync(0);
    expect(cancelAssetGenerativeEdit).toHaveBeenCalledWith({ id: 'asset', editId: 'cloud' });
    expect(deleteAssetGenerativeEdit).toHaveBeenCalledWith({ id: 'asset', editId: 'cloud' });
    expect(session.unsaved).toBe(false);
  });

  it('on leaving, asks again when putting the version back fails, then removes the tries', async () => {
    await runTo(edit('one', AssetDevelopRevisionStatus.Rendered));
    vi.mocked(createAssetGenerativeEdit).mockResolvedValue(edit('two', AssetDevelopRevisionStatus.Rendering));
    vi.mocked(getAssetGenerativeEdit).mockResolvedValue(edit('two', AssetDevelopRevisionStatus.Rendering));
    await session.start('ignored');
    vi.mocked(cancelAssetGenerativeEdit).mockResolvedValue(edit('two', AssetDevelopRevisionStatus.Cancelled));
    vi.mocked(revertAssetDevelop).mockRejectedValueOnce(new Error('offline'));
    await session.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(deleteAssetGenerativeEdit).not.toHaveBeenCalledWith({ id: 'asset', editId: 'one' });
    await vi.advanceTimersByTimeAsync(GENERATE_POLL_MS * 10);
    expect(revertAssetDevelop).toHaveBeenCalledTimes(2);
    expect(deleteAssetGenerativeEdit).toHaveBeenCalledWith({ id: 'asset', editId: 'one' });
    expect(session.unsaved).toBe(false);
  });

  it('starts nothing new while a Cloud confirmation is still on its way', async () => {
    session.confirming = true;
    expect(session.ready).toBe(false);
    await session.start('before');
    expect(createAssetGenerativeEdit).not.toHaveBeenCalled();
  });

  it('puts the original back when the version before was removed meanwhile', async () => {
    await runTo(edit('one', AssetDevelopRevisionStatus.Rendered));
    vi.mocked(revertAssetDevelop).mockRejectedValueOnce(Object.assign(new Error('gone'), { status: 404 }));
    await session.discard();
    expect(revertAssetDevelop).toHaveBeenLastCalledWith({
      id: 'asset',
      assetDevelopRevertDto: { onlyIfCurrent: ['rev-one'] },
    });
    expect(deleteAssetGenerativeEdit).toHaveBeenCalledWith({ id: 'asset', editId: 'one' });
  });

  it('on leaving after a try has rendered, asks again when putting the version back fails', async () => {
    await runTo(edit('one', AssetDevelopRevisionStatus.Rendered));
    vi.mocked(revertAssetDevelop).mockRejectedValueOnce(new Error('offline'));
    await expect(session.close()).rejects.toThrow('offline');
    expect(deleteAssetGenerativeEdit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(GENERATE_POLL_MS * 10);
    expect(revertAssetDevelop).toHaveBeenCalledTimes(2);
    expect(deleteAssetGenerativeEdit).toHaveBeenCalledWith({ id: 'asset', editId: 'one' });
    expect(session.unsaved).toBe(false);
  });

  it('never lets a late failed Stop of an earlier edit stop the one now running', async () => {
    vi.mocked(getAssetGenerativeEdits).mockRejectedValue(new Error('offline'));
    await session.cloudConfirmed('rev-cloud');
    await session.stop();
    // found: the Stop asked for meanwhile is sent, and is slow to fail
    let refuse!: () => void;
    vi.mocked(cancelAssetGenerativeEdit).mockReturnValueOnce(
      new Promise((_, reject) => (refuse = () => reject(new Error('offline')))),
    );
    vi.mocked(getAssetGenerativeEdits).mockResolvedValue({
      generativeDestinations: [],
      edits: [{ ...edit('a', AssetDevelopRevisionStatus.Rendering), revisionId: 'rev-cloud', destination: 'cloud' }],
    });
    vi.mocked(getAssetGenerativeEdit).mockResolvedValue(edit('a', AssetDevelopRevisionStatus.Rendering));
    await vi.advanceTimersByTimeAsync(GENERATE_POLL_MS);
    expect(cancelAssetGenerativeEdit).toHaveBeenCalledWith({ id: 'asset', editId: 'a' });
    // A ends on its own, and B starts before A's Stop fails
    vi.mocked(getAssetGenerativeEdit).mockResolvedValue(edit('a', AssetDevelopRevisionStatus.Cancelled));
    await vi.advanceTimersByTimeAsync(GENERATE_POLL_MS);
    vi.mocked(createAssetGenerativeEdit).mockResolvedValue(edit('b', AssetDevelopRevisionStatus.Rendering));
    vi.mocked(getAssetGenerativeEdit).mockResolvedValue(edit('b', AssetDevelopRevisionStatus.Rendering));
    await session.start('before');
    refuse();
    await vi.advanceTimersByTimeAsync(GENERATE_POLL_MS * 2);
    expect(cancelAssetGenerativeEdit).not.toHaveBeenCalledWith({ id: 'asset', editId: 'b' });
    expect(session.running?.id).toBe('b');
  });

  it('on leaving, keeps asking until putting the version back succeeds, however long it fails', async () => {
    await runTo(edit('one', AssetDevelopRevisionStatus.Rendered));
    vi.mocked(revertAssetDevelop).mockRejectedValue(new Error('offline'));
    await expect(session.close()).rejects.toThrow('offline');
    await vi.advanceTimersByTimeAsync(GENERATE_POLL_MS * 10 * 8);
    expect(vi.mocked(revertAssetDevelop).mock.calls.length).toBeGreaterThan(6);
    expect(deleteAssetGenerativeEdit).not.toHaveBeenCalled();
    vi.mocked(revertAssetDevelop).mockResolvedValue({} as never);
    await vi.advanceTimersByTimeAsync(GENERATE_POLL_MS * 10);
    expect(deleteAssetGenerativeEdit).toHaveBeenCalledWith({ id: 'asset', editId: 'one' });
    expect(session.unsaved).toBe(false);
  });

  it('opening Generate again stops a pending exit retry from removing what is made now', async () => {
    await runTo(edit('one', AssetDevelopRevisionStatus.Rendered));
    vi.mocked(revertAssetDevelop).mockRejectedValueOnce(new Error('offline'));
    await expect(session.close()).rejects.toThrow('offline');
    await session.load();
    await vi.advanceTimersByTimeAsync(GENERATE_POLL_MS * 20);
    expect(revertAssetDevelop).toHaveBeenCalledTimes(1);
    expect(deleteAssetGenerativeEdit).not.toHaveBeenCalled();
    expect(session.tries.map((item) => item.id)).toEqual(['one']);
  });

  it('a put-back that fails only after Generate opened again schedules no retry', async () => {
    await runTo(edit('one', AssetDevelopRevisionStatus.Rendered));
    let refuse!: () => void;
    vi.mocked(revertAssetDevelop).mockReturnValueOnce(
      new Promise((_, reject) => (refuse = () => reject(new Error('offline')))),
    );
    const leaving = session.close();
    await vi.advanceTimersByTimeAsync(0);
    await session.load();
    refuse();
    await expect(leaving).rejects.toThrow('offline');
    await vi.advanceTimersByTimeAsync(GENERATE_POLL_MS * 20);
    expect(revertAssetDevelop).toHaveBeenCalledTimes(1);
    expect(deleteAssetGenerativeEdit).not.toHaveBeenCalled();
  });

  it('a run that settles only after Generate opened again leaves the cleanup to the next leave', async () => {
    await runTo(edit('one', AssetDevelopRevisionStatus.Rendered));
    vi.mocked(createAssetGenerativeEdit).mockResolvedValue(edit('two', AssetDevelopRevisionStatus.Rendering));
    vi.mocked(getAssetGenerativeEdit).mockResolvedValue(edit('two', AssetDevelopRevisionStatus.Rendering));
    await session.start('ignored');
    vi.mocked(cancelAssetGenerativeEdit).mockResolvedValue(edit('two', AssetDevelopRevisionStatus.Rendering));
    await session.close();
    await session.load();
    // it ends after Generate is back in use
    vi.mocked(getAssetGenerativeEdit).mockResolvedValue(edit('two', AssetDevelopRevisionStatus.Cancelled));
    await vi.advanceTimersByTimeAsync(GENERATE_POLL_MS * 20);
    expect(revertAssetDevelop).not.toHaveBeenCalled();
    expect(deleteAssetGenerativeEdit).not.toHaveBeenCalled();
    expect(session.tries.map((item) => item.id)).toEqual(['one']);
  });

  it('a leave still waiting behind a Discard does nothing once Generate opened again', async () => {
    await runTo(edit('one', AssetDevelopRevisionStatus.Rendered));
    vi.mocked(createAssetGenerativeEdit).mockResolvedValue(edit('two', AssetDevelopRevisionStatus.Rendering));
    vi.mocked(getAssetGenerativeEdit).mockResolvedValue(edit('two', AssetDevelopRevisionStatus.Rendering));
    let deleted!: () => void;
    vi.mocked(deleteAssetGenerativeEdit).mockReturnValueOnce(
      new Promise((resolve) => (deleted = () => resolve(undefined as never))),
    );
    const discarding = session.discard();
    await vi.advanceTimersByTimeAsync(0);
    const leaving = session.close();
    await session.load();
    deleted();
    await discarding;
    await leaving;
    // the queued leave stood down: it set no exit going, so a run made now is kept as an ordinary try
    await session.start('before');
    vi.mocked(getAssetGenerativeEdit).mockResolvedValue(edit('two', AssetDevelopRevisionStatus.Rendered));
    await vi.advanceTimersByTimeAsync(GENERATE_POLL_MS * 20);
    expect(cancelAssetGenerativeEdit).not.toHaveBeenCalled();
    expect(session.tries.map((item) => item.id)).toEqual(['two']);
  });

  it('starts no run while a leave is still putting the version back, so the new try is never swept up', async () => {
    await runTo(edit('one', AssetDevelopRevisionStatus.Rendered));
    let reverted!: () => void;
    vi.mocked(revertAssetDevelop).mockReturnValueOnce(
      new Promise((resolve) => (reverted = () => resolve({} as never))),
    );
    const leaving = session.close();
    await vi.advanceTimersByTimeAsync(0);
    await session.load();
    expect(session.ready).toBe(false);
    await session.start('before');
    expect(createAssetGenerativeEdit).toHaveBeenCalledTimes(1);
    reverted();
    await leaving;
    expect(session.ready).toBe(true);
    expect(deleteAssetGenerativeEdit).toHaveBeenCalledWith({ id: 'asset', editId: 'one' });
  });

  it('a leave waits for a Cloud confirmation still on its way, then stops its job and cleans up', async () => {
    await runTo(edit('one', AssetDevelopRevisionStatus.Rendered));
    session.confirming = true;
    await session.close();
    expect(revertAssetDevelop).not.toHaveBeenCalled();
    vi.mocked(getAssetGenerativeEdits).mockResolvedValue({
      generativeDestinations: [],
      edits: [
        { ...edit('cloud', AssetDevelopRevisionStatus.Rendering), revisionId: 'rev-cloud', destination: 'cloud' },
      ],
    });
    vi.mocked(getAssetGenerativeEdit).mockResolvedValue(edit('cloud', AssetDevelopRevisionStatus.Rendering));
    vi.mocked(cancelAssetGenerativeEdit).mockResolvedValue(edit('cloud', AssetDevelopRevisionStatus.Cancelled));
    await session.cloudConfirmed('rev-cloud');
    await vi.advanceTimersByTimeAsync(0);
    expect(cancelAssetGenerativeEdit).toHaveBeenCalledWith({ id: 'asset', editId: 'cloud' });
    expect(revertAssetDevelop).toHaveBeenCalledTimes(1);
    expect(deleteAssetGenerativeEdit).toHaveBeenCalledWith({ id: 'asset', editId: 'one' });
    expect(deleteAssetGenerativeEdit).toHaveBeenCalledWith({ id: 'asset', editId: 'cloud' });
    expect(session.unsaved).toBe(false);
  });

  it('a leave that waited for a Cloud dialog cleans up once it closes without a job', async () => {
    await runTo(edit('one', AssetDevelopRevisionStatus.Rendered));
    session.confirming = true;
    await session.close();
    expect(deleteAssetGenerativeEdit).not.toHaveBeenCalled();
    session.confirmDismissed();
    await vi.advanceTimersByTimeAsync(0);
    expect(deleteAssetGenerativeEdit).toHaveBeenCalledWith({ id: 'asset', editId: 'one' });
  });

  it('keeps the baseline of the first accepted try, not of a refused one', async () => {
    vi.mocked(createAssetGenerativeEdit).mockRejectedValueOnce(new Error('refused'));
    await expect(session.start('a')).rejects.toThrow('refused');
    vi.mocked(createAssetGenerativeEdit).mockResolvedValue(edit('one', AssetDevelopRevisionStatus.Queued));
    vi.mocked(getAssetGenerativeEdit).mockResolvedValue(edit('one', AssetDevelopRevisionStatus.Rendered));
    await session.start('b');
    await vi.advanceTimersByTimeAsync(GENERATE_POLL_MS);
    await session.discard();
    expect(revertAssetDevelop).toHaveBeenCalledWith({
      id: 'asset',
      assetDevelopRevertDto: expect.objectContaining({ revisionId: 'b' }),
    });
  });

  it('removes a failed try with the others, and keeps a removal that failed for Retry', async () => {
    await runTo(edit('one', AssetDevelopRevisionStatus.Rendered));
    await runTo(edit('two', AssetDevelopRevisionStatus.Failed));
    vi.mocked(deleteAssetGenerativeEdit).mockImplementation(({ editId }) =>
      editId === 'two' ? Promise.reject(new Error('busy')) : Promise.resolve(undefined as never),
    );
    await session.discard();
    expect(deleteAssetGenerativeEdit).toHaveBeenCalledWith({ id: 'asset', editId: 'one' });
    expect(session.cleanupFailed).toBe(true);
    expect(session.unsaved).toBe(true);

    vi.mocked(deleteAssetGenerativeEdit)
      .mockClear()
      .mockResolvedValue(undefined as never);
    await session.retryCleanup();
    expect(deleteAssetGenerativeEdit).toHaveBeenCalledTimes(1);
    expect(deleteAssetGenerativeEdit).toHaveBeenCalledWith({ id: 'asset', editId: 'two' });
    expect(session.cleanupFailed).toBe(false);
    expect(session.unsaved).toBe(false);
  });

  it('keeps a try that finished before Stop arrived', async () => {
    vi.mocked(createAssetGenerativeEdit).mockResolvedValue(edit('one', AssetDevelopRevisionStatus.Rendering));
    vi.mocked(getAssetGenerativeEdit).mockResolvedValue(edit('one', AssetDevelopRevisionStatus.Rendering));
    await session.start('before');
    vi.mocked(cancelAssetGenerativeEdit).mockResolvedValue(edit('one', AssetDevelopRevisionStatus.Rendered));
    await session.stop();
    expect(session.phase).toBe('result');
    expect(session.tries.map((item) => item.id)).toEqual(['one']);
  });

  it('follows a stopping try until it ends', async () => {
    vi.mocked(createAssetGenerativeEdit).mockResolvedValue(edit('one', AssetDevelopRevisionStatus.Rendering));
    vi.mocked(getAssetGenerativeEdit).mockResolvedValue(edit('one', AssetDevelopRevisionStatus.Rendering));
    await session.start('before');
    vi.mocked(cancelAssetGenerativeEdit).mockResolvedValue(edit('one', AssetDevelopRevisionStatus.Rendering));
    await session.stop();
    expect(session.phase).toBe('working');
    vi.mocked(getAssetGenerativeEdit).mockResolvedValue(edit('one', AssetDevelopRevisionStatus.Cancelled));
    await vi.advanceTimersByTimeAsync(GENERATE_POLL_MS);
    expect(session.phase).toBe('ready');
    expect(session.running).toBeNull();
  });

  it('looks a confirmed Cloud job up again instead of losing it', async () => {
    vi.mocked(getAssetGenerativeEdits).mockRejectedValueOnce(new Error('offline'));
    await session.cloudConfirmed('rev-cloud');
    expect(session.phase).toBe('working');
    vi.mocked(getAssetGenerativeEdits).mockResolvedValue({
      generativeDestinations: [],
      edits: [{ ...edit('cloud', AssetDevelopRevisionStatus.Saved), revisionId: 'rev-cloud', destination: 'cloud' }],
    });
    vi.mocked(getAssetGenerativeEdit).mockResolvedValue(edit('cloud', AssetDevelopRevisionStatus.Saved));
    await vi.advanceTimersByTimeAsync(GENERATE_POLL_MS);
    expect(session.running?.id).toBe('cloud');
    expect(createAssetGenerativeEdit).not.toHaveBeenCalled();
  });

  it('never gives up on a confirmed Cloud job, however long the lookup fails, and never sends it again', async () => {
    vi.mocked(getAssetGenerativeEdits).mockRejectedValue(new Error('offline'));
    await session.cloudConfirmed('rev-cloud');
    await vi.advanceTimersByTimeAsync(GENERATE_POLL_MS * 25);
    expect(session.phase).toBe('working');
    vi.mocked(getAssetGenerativeEdits).mockResolvedValue({
      generativeDestinations: [],
      edits: [{ ...edit('cloud', AssetDevelopRevisionStatus.Saved), revisionId: 'rev-cloud', destination: 'cloud' }],
    });
    vi.mocked(getAssetGenerativeEdit).mockResolvedValue(edit('cloud', AssetDevelopRevisionStatus.Saved));
    await vi.advanceTimersByTimeAsync(GENERATE_POLL_MS * 10);
    expect(session.running?.id).toBe('cloud');
    expect(createAssetGenerativeEdit).not.toHaveBeenCalled();
  });

  it('says when a Cloud job cannot be checked on, and stops it once it is found if Stop was asked meanwhile', async () => {
    vi.mocked(getAssetGenerativeEdits).mockRejectedValue(new Error('offline'));
    await session.cloudConfirmed('rev-cloud');
    await vi.advanceTimersByTimeAsync(GENERATE_POLL_MS * 3);
    expect(session.cloudUnknown).toBe(true);
    await session.stop();
    expect(cancelAssetGenerativeEdit).not.toHaveBeenCalled();
    vi.mocked(getAssetGenerativeEdits).mockResolvedValue({
      generativeDestinations: [],
      edits: [
        { ...edit('cloud', AssetDevelopRevisionStatus.Rendering), revisionId: 'rev-cloud', destination: 'cloud' },
      ],
    });
    vi.mocked(getAssetGenerativeEdit).mockResolvedValue(edit('cloud', AssetDevelopRevisionStatus.Rendering));
    vi.mocked(cancelAssetGenerativeEdit).mockResolvedValue(edit('cloud', AssetDevelopRevisionStatus.Cancelled));
    await vi.advanceTimersByTimeAsync(GENERATE_POLL_MS);
    expect(session.cloudUnknown).toBe(false);
    expect(cancelAssetGenerativeEdit).toHaveBeenCalledWith({ id: 'asset', editId: 'cloud' });
    expect(session.phase).toBe('ready');
  });

  it('on leaving during a Cloud lookup whose Stop then fails, follows the job to its end and cleans up', async () => {
    vi.mocked(getAssetGenerativeEdits).mockRejectedValue(new Error('offline'));
    await session.cloudConfirmed('rev-cloud');
    await session.close();
    vi.mocked(getAssetGenerativeEdits).mockResolvedValue({
      generativeDestinations: [],
      edits: [
        { ...edit('cloud', AssetDevelopRevisionStatus.Rendering), revisionId: 'rev-cloud', destination: 'cloud' },
      ],
    });
    vi.mocked(getAssetGenerativeEdit).mockResolvedValue(edit('cloud', AssetDevelopRevisionStatus.Rendering));
    vi.mocked(cancelAssetGenerativeEdit).mockRejectedValue(new Error('offline'));
    await vi.advanceTimersByTimeAsync(GENERATE_POLL_MS);
    expect(cancelAssetGenerativeEdit).toHaveBeenCalled();
    expect(deleteAssetGenerativeEdit).not.toHaveBeenCalled();
    // it finished anyway, and became the working version
    vi.mocked(getAssetGenerativeEdit).mockResolvedValue(edit('cloud', AssetDevelopRevisionStatus.Rendered));
    await vi.advanceTimersByTimeAsync(GENERATE_POLL_MS);
    // confirmed with the original as the working version: the original is put back
    expect(revertAssetDevelop).toHaveBeenCalledWith({
      id: 'asset',
      assetDevelopRevertDto: { onlyIfCurrent: ['rev-cloud'] },
    });
    expect(deleteAssetGenerativeEdit).toHaveBeenCalledWith({ id: 'asset', editId: 'cloud' });
    expect(session.unsaved).toBe(false);
  });

  it('on leaving while a later try is still being asked for, waits for it, then puts back the baseline and removes both', async () => {
    await runTo(edit('one', AssetDevelopRevisionStatus.Rendered));
    let accept!: () => void;
    vi.mocked(createAssetGenerativeEdit).mockReturnValue(
      new Promise((resolve) => (accept = () => resolve(edit('two', AssetDevelopRevisionStatus.Rendering)))),
    );
    const starting = session.start('ignored');
    await vi.advanceTimersByTimeAsync(0);
    await session.close();
    // nothing is put back or removed while the later try may still become the working version
    expect(revertAssetDevelop).not.toHaveBeenCalled();
    expect(deleteAssetGenerativeEdit).not.toHaveBeenCalled();
    // it is accepted, Stop arrives too late, and it renders
    vi.mocked(cancelAssetGenerativeEdit).mockResolvedValue(edit('two', AssetDevelopRevisionStatus.Rendering));
    vi.mocked(getAssetGenerativeEdit).mockResolvedValue(edit('two', AssetDevelopRevisionStatus.Rendered));
    accept();
    await starting;
    await vi.advanceTimersByTimeAsync(GENERATE_POLL_MS);
    expect(revertAssetDevelop).toHaveBeenCalledWith({
      id: 'asset',
      assetDevelopRevertDto: expect.objectContaining({ revisionId: 'before' }),
    });
    expect(deleteAssetGenerativeEdit).toHaveBeenCalledWith({ id: 'asset', editId: 'one' });
    expect(deleteAssetGenerativeEdit).toHaveBeenCalledWith({ id: 'asset', editId: 'two' });
    expect(session.unsaved).toBe(false);
  });

  it('on leaving during a run, stops it and discards every unsaved try once it ends', async () => {
    await runTo(edit('one', AssetDevelopRevisionStatus.Rendered));
    vi.mocked(createAssetGenerativeEdit).mockResolvedValue(edit('two', AssetDevelopRevisionStatus.Rendering));
    vi.mocked(getAssetGenerativeEdit).mockResolvedValue(edit('two', AssetDevelopRevisionStatus.Rendering));
    await session.start('ignored');
    vi.mocked(cancelAssetGenerativeEdit).mockResolvedValue(edit('two', AssetDevelopRevisionStatus.Rendering));
    await session.close();
    expect(deleteAssetGenerativeEdit).not.toHaveBeenCalled();
    // it finished anyway, and became the working version
    vi.mocked(getAssetGenerativeEdit).mockResolvedValue(edit('two', AssetDevelopRevisionStatus.Rendered));
    await vi.advanceTimersByTimeAsync(GENERATE_POLL_MS);
    expect(revertAssetDevelop).toHaveBeenCalledWith({
      id: 'asset',
      assetDevelopRevertDto: expect.objectContaining({ revisionId: 'before' }),
    });
    expect(deleteAssetGenerativeEdit).toHaveBeenCalledWith({ id: 'asset', editId: 'one' });
    expect(deleteAssetGenerativeEdit).toHaveBeenCalledWith({ id: 'asset', editId: 'two' });
    expect(session.unsaved).toBe(false);
  });

  it('on leaving before the edit was even accepted, stops and removes it once it is', async () => {
    let accept!: () => void;
    vi.mocked(createAssetGenerativeEdit).mockReturnValue(
      new Promise((resolve) => (accept = () => resolve(edit('one', AssetDevelopRevisionStatus.Queued)))),
    );
    const starting = session.start('before');
    await vi.advanceTimersByTimeAsync(0);
    await session.close();
    vi.mocked(cancelAssetGenerativeEdit).mockResolvedValue(edit('one', AssetDevelopRevisionStatus.Cancelled));
    accept();
    await starting;
    await vi.advanceTimersByTimeAsync(0);
    expect(cancelAssetGenerativeEdit).toHaveBeenCalledWith({ id: 'asset', editId: 'one' });
    expect(deleteAssetGenerativeEdit).toHaveBeenCalledWith({ id: 'asset', editId: 'one' });
    expect(session.unsaved).toBe(false);
  });

  it('keeps following when Stop fails on leaving', async () => {
    vi.mocked(createAssetGenerativeEdit).mockResolvedValue(edit('one', AssetDevelopRevisionStatus.Rendering));
    vi.mocked(getAssetGenerativeEdit).mockResolvedValue(edit('one', AssetDevelopRevisionStatus.Rendering));
    await session.start('before');
    vi.mocked(cancelAssetGenerativeEdit).mockRejectedValue(new Error('offline'));
    await expect(session.close()).rejects.toThrow('offline');
    vi.mocked(getAssetGenerativeEdit).mockResolvedValue(edit('one', AssetDevelopRevisionStatus.Rendered));
    await vi.advanceTimersByTimeAsync(GENERATE_POLL_MS);
    expect(deleteAssetGenerativeEdit).toHaveBeenCalledWith({ id: 'asset', editId: 'one' });
  });

  it('never lets a late answer about an earlier edit end the one now running', async () => {
    vi.mocked(createAssetGenerativeEdit).mockResolvedValue(edit('one', AssetDevelopRevisionStatus.Rendering));
    let gone!: () => void;
    vi.mocked(getAssetGenerativeEdit).mockReturnValueOnce(
      new Promise((_, reject) => (gone = () => reject(Object.assign(new Error('gone'), { status: 404 })))),
    );
    await session.start('before');
    await vi.advanceTimersByTimeAsync(GENERATE_POLL_MS);
    vi.mocked(cancelAssetGenerativeEdit).mockResolvedValue(edit('one', AssetDevelopRevisionStatus.Cancelled));
    await session.stop();
    vi.mocked(createAssetGenerativeEdit).mockResolvedValue(edit('two', AssetDevelopRevisionStatus.Rendering));
    vi.mocked(getAssetGenerativeEdit).mockResolvedValue(edit('two', AssetDevelopRevisionStatus.Rendering));
    await session.start('before');
    gone();
    await vi.advanceTimersByTimeAsync(0);
    expect(session.running?.id).toBe('two');
    expect(session.phase).toBe('working');
  });

  it('keeps an accepted edit through a long outage, asking less often', async () => {
    vi.mocked(createAssetGenerativeEdit).mockResolvedValue(edit('one', AssetDevelopRevisionStatus.Rendering));
    vi.mocked(getAssetGenerativeEdit).mockRejectedValue(new Error('offline'));
    await session.start('before');
    await vi.advanceTimersByTimeAsync(GENERATE_POLL_MS * 25);
    expect(session.running?.id).toBe('one');
    expect(session.phase).toBe('working');
    vi.mocked(getAssetGenerativeEdit).mockResolvedValue(edit('one', AssetDevelopRevisionStatus.Rendered));
    await vi.advanceTimersByTimeAsync(GENERATE_POLL_MS * 10);
    expect(session.tries.map((item) => item.id)).toEqual(['one']);
  });

  it('lets leaving wait for a Save in progress, so the saved try is never removed', async () => {
    await runTo(edit('one', AssetDevelopRevisionStatus.Rendered));
    let reverted!: () => void;
    vi.mocked(revertAssetDevelop).mockReturnValue(new Promise((resolve) => (reverted = () => resolve({} as never))));
    const saving = session.save();
    const closing = session.close();
    await vi.advanceTimersByTimeAsync(0);
    reverted();
    await expect(saving).resolves.toMatchObject({ id: 'one' });
    await closing;
    expect(revertAssetDevelop).toHaveBeenCalledTimes(1);
    expect(deleteAssetGenerativeEdit).not.toHaveBeenCalled();
  });

  it('stops following an edit that is gone', async () => {
    vi.mocked(createAssetGenerativeEdit).mockResolvedValue(edit('one', AssetDevelopRevisionStatus.Queued));
    vi.mocked(getAssetGenerativeEdit).mockRejectedValue(Object.assign(new Error('gone'), { status: 404 }));
    await session.start(null);
    await vi.advanceTimersByTimeAsync(GENERATE_POLL_MS);
    expect(session.phase).toBe('failed');
    expect(session.running).toBeNull();
  });
});
