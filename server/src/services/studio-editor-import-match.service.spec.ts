import { ConflictException } from '@nestjs/common';
import { StudioExportVersionState } from 'src/enum.js';
import { StudioEditorImportMatchService } from 'src/services/studio-editor-import-match.service.js';
import { authStub } from 'test/fixtures/auth.stub.js';

const projectId = '0195e2a0-0000-7000-8000-000000000031';
const versionId = '0195e2a0-0000-7000-8000-000000000032';

const setup = () => {
  const published = {
    id: versionId,
    state: StudioExportVersionState.Published,
    outputPath: '/data/exports/copy.mp4',
    outputRemovedAt: null,
    renderOperationId: 'render',
  };
  const projects = {
    createWithRevision: vi.fn().mockResolvedValue({ project: { id: projectId }, created: true }),
    delete: vi.fn().mockResolvedValue(undefined),
  };
  const studioProjects = { update: vi.fn().mockResolvedValue(undefined), forgetResolutions: vi.fn() };
  const studioExports = {
    create: vi.fn().mockResolvedValue({ version: { id: versionId } }),
    cancelVersion: vi.fn().mockResolvedValue(undefined),
  };
  const exports = { getById: vi.fn().mockResolvedValue(published) };
  const operations = { getForOwner: vi.fn().mockResolvedValue({ progress: 50 }) };
  const media = { compareVideoFrames: vi.fn().mockResolvedValue(Array.from({ length: 10 }, () => 0.9)) };
  const storage = { unlink: vi.fn().mockResolvedValue(undefined) };
  const sut = new StudioEditorImportMatchService(
    { setContext: vi.fn(), warn: vi.fn() } as never,
    projects as never,
    studioProjects as never,
    studioExports as never,
    exports as never,
    operations as never,
    media as never,
    storage as never,
  );
  const request = {
    operationId: 'import',
    name: 'Lake day',
    envelope: { graph: {} } as never,
    graphBytes: 2,
    timeline: {
      fps: 24,
      width: 1920,
      height: 1080,
      tracks: [],
      items: [{ type: 'video', from: 0, durationInFrames: 48, label: 'Lake' }] as never,
    },
    movie: { path: '/data/uploads/movie.mov', name: 'Lake day.mov' },
    step: vi.fn().mockResolvedValue(undefined),
    signal: new AbortController().signal,
  };
  return { sut, request, published, projects, studioExports, exports, media, storage };
};

describe(StudioEditorImportMatchService.name, () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders a copy unannounced, scores it, and removes the copy and its file', async () => {
    const { sut, request, projects, studioExports, storage } = setup();
    await expect(sut.compare(authStub.admin, request)).resolves.toEqual({
      compared: true,
      reason: null,
      movie: 'Lake day.mov',
      clips: 1,
      close: 0,
      low: [{ clip: 'Lake', atSeconds: 0, score: 90 }],
    });
    expect(studioExports.create).toHaveBeenCalledWith(
      authStub.admin,
      projectId,
      expect.objectContaining({ resolution: '720p' }),
      { retainInProject: true, internal: true },
    );
    expect(storage.unlink).toHaveBeenCalledWith('/data/exports/copy.mp4');
    expect(projects.delete).toHaveBeenCalledWith(projectId);
  });

  it.each([
    ['studio_export_unsupported', 'no-qualified-worker', 'no-render-worker'],
    ['studio_export_unsupported', 'codec-unavailable', 'render-worker-unsuitable'],
    ['studio_export_sources_refused', undefined, 'not-renderable'],
  ])('says why when the render is refused: %s %s', async (code, refusal, reason) => {
    const { sut, request, studioExports, projects } = setup();
    studioExports.create.mockRejectedValue(new ConflictException({ code, reason: refusal, message: 'no' }));
    await expect(sut.compare(authStub.admin, request)).resolves.toMatchObject({ compared: false, reason, clips: 0 });
    expect(projects.delete).toHaveBeenCalledWith(projectId);
  });

  it('takes the format the worker can make: 10-bit for HDR sources, H.264 from a smaller worker', async () => {
    const { sut, request, studioExports } = setup();
    studioExports.create.mockRejectedValueOnce(
      new ConflictException({ code: 'studio_export_unsupported', reason: 'codec-unavailable' }),
    );
    await expect(sut.compare(authStub.admin, request)).resolves.toMatchObject({ compared: true });
    expect(studioExports.create.mock.calls.map((call) => call[2].format)).toEqual(['mp4-hevc-main10', 'mp4-h264']);
  });

  it('says when the render failed, and when the movie cannot be read', async () => {
    const failed = setup();
    failed.exports.getById.mockResolvedValue({ ...failed.published, state: StudioExportVersionState.Failed });
    await expect(failed.sut.compare(authStub.admin, failed.request)).resolves.toMatchObject({
      reason: 'render-failed',
    });

    const unread = setup();
    unread.media.compareVideoFrames.mockRejectedValue(new Error('moov atom not found'));
    await expect(unread.sut.compare(authStub.admin, unread.request)).resolves.toMatchObject({
      reason: 'movie-unreadable',
    });
  });

  it('stops reading and throws when the import is cancelled, still removing the copy', async () => {
    vi.useFakeTimers();
    const { sut, request, media, projects } = setup();
    media.compareVideoFrames.mockImplementation(
      (_first, _second, _frame, signal: AbortSignal) =>
        new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('stopped')))),
    );
    const compared = expect(sut.compare(authStub.admin, request)).rejects.toThrow('Claim lost or cancelled');
    await vi.advanceTimersByTimeAsync(1000);
    request.step.mockRejectedValue(new Error('Claim lost or cancelled'));
    await vi.advanceTimersByTimeAsync(30_000);
    await compared;
    expect(projects.delete).toHaveBeenCalledWith(projectId);
  });
});
