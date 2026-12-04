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
    vi.clearAllMocks();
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

  afterEach(() => {
    session.dispose();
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
    expect(revertAssetDevelop).toHaveBeenCalledWith({ id: 'asset', assetDevelopRevertDto: { revisionId: 'before' } });
    expect(deleteAssetGenerativeEdit).not.toHaveBeenCalled();
    reverted();
    await switching;
    expect(deleteAssetGenerativeEdit).toHaveBeenCalledWith({ id: 'asset', editId: 'one' });
    expect(session.mode).toBe('extend');
    expect(session.tries).toEqual([]);
  });

  it('keeps the baseline of the first accepted try, not of a refused one', async () => {
    vi.mocked(createAssetGenerativeEdit).mockRejectedValueOnce(new Error('refused'));
    await expect(session.start('a')).rejects.toThrow('refused');
    vi.mocked(createAssetGenerativeEdit).mockResolvedValue(edit('one', AssetDevelopRevisionStatus.Queued));
    vi.mocked(getAssetGenerativeEdit).mockResolvedValue(edit('one', AssetDevelopRevisionStatus.Rendered));
    await session.start('b');
    await vi.advanceTimersByTimeAsync(GENERATE_POLL_MS);
    await session.discard();
    expect(revertAssetDevelop).toHaveBeenCalledWith({ id: 'asset', assetDevelopRevertDto: { revisionId: 'b' } });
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
    expect(revertAssetDevelop).toHaveBeenCalledWith({ id: 'asset', assetDevelopRevertDto: { revisionId: 'before' } });
    expect(deleteAssetGenerativeEdit).toHaveBeenCalledWith({ id: 'asset', editId: 'one' });
    expect(deleteAssetGenerativeEdit).toHaveBeenCalledWith({ id: 'asset', editId: 'two' });
    expect(session.unsaved).toBe(false);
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
