import {
  AssetDevelopRevisionStatus,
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
    await session.setMode('extend');
    expect(revertAssetDevelop).toHaveBeenCalledWith({ id: 'asset', assetDevelopRevertDto: { revisionId: 'before' } });
    expect(deleteAssetGenerativeEdit).toHaveBeenCalledWith({ id: 'asset', editId: 'one' });
    expect(session.mode).toBe('extend');
    expect(session.tries).toEqual([]);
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
