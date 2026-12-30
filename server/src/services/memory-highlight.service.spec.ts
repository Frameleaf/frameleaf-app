import { BadRequestException, ConflictException, HttpException, NotFoundException } from '@nestjs/common';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { MemoryExport } from 'src/database.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { MemoryHighlightOptionsDto } from 'src/dtos/memory.dto.js';
import {
  MediaOperationDestination,
  MediaOperationKind,
  MemoryExportFormat,
  MemoryExportStatus,
  MemoryHighlightAudio,
  StudioExportScope,
  StudioExportVersionState,
} from 'src/enum.js';
import { StudioExportVersion } from 'src/repositories/studio-export.repository.js';
import { MemoryHighlightService } from 'src/services/memory-highlight.service.js';
import { StudioExportService } from 'src/services/studio-export.service.js';
import { LockedKeyUnavailableError, isLockedPath, openLockedRead } from 'src/utils/locked-read.js';
import { STUDIO_ENGINE_REVISION } from 'src/utils/studio-commands.generated.js';

vi.mock('src/utils/locked-read.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('src/utils/locked-read.js')>();
  return {
    ...actual,
    isLockedPath: vi.fn(actual.isLockedPath),
    openLockedRead: vi.fn(actual.openLockedRead),
  };
});
import { checkStudioEnvelope } from 'src/utils/studio-project.js';
import { extractStudioResourceReferences } from 'src/utils/studio-resources.js';

const OWNER = '0195e2a0-0000-4000-8000-00000000000a';
const MEMORY = '0195e2a0-0000-4000-8000-0000000000m1'.replace('m1', '21');
const RUN = '0195e2a0-0000-4000-8000-000000000031';
const PROJECT = '0195e2a0-0000-7000-8000-000000000041';
const VERSION = '0195e2a0-0000-7000-8000-000000000051';
const RENDER = '0195e2a0-0000-7000-8000-000000000061';
const PHOTO = '0195e2a0-0000-4000-8000-000000000071';
const CLIP = '0195e2a0-0000-4000-8000-000000000072';

const auth = { user: { id: OWNER }, session: { id: 'session-1', hasElevatedPermission: false } } as unknown as AuthDto;

const memory = {
  id: MEMORY,
  title: 'Lake trip',
  assets: [{ id: PHOTO }, { id: CLIP }],
};

/** What `StudioMovieRepository.getMovieAssets` answers for them, oldest first. */
const movieAsset = (id: string, type: 'IMAGE' | 'VIDEO') => ({
  id,
  type,
  fileName: `${id}.${type === 'VIDEO' ? 'mov' : 'jpg'}`,
  takenAt: '2026-07-01T10:00:00.000Z',
  isFavorite: false,
  rating: null,
  durationSeconds: type === 'VIDEO' ? 12 : null,
  bestScore: null,
  bestFrameSeconds: null,
  faceCount: 0,
  embedding: null,
});

/** What `StudioCatalogService.getMediaFacts` answers for them. */
const mediaFacts = (id: string) =>
  id === CLIP
    ? { width: 1920, height: 1080, fps: 30, durationSeconds: 12, frameCount: 360, hasAudio: true }
    : { width: 4000, height: 3000, fps: 0, durationSeconds: 0, frameCount: null, hasAudio: false };

const runRow = (overrides: Partial<MemoryExport> = {}): MemoryExport => ({
  id: RUN,
  ownerId: OWNER,
  memoryId: MEMORY,
  title: 'Lake trip',
  format: MemoryExportFormat.Highlight,
  status: MemoryExportStatus.Running,
  assetIds: [PHOTO, CLIP],
  assetCount: 2,
  processedAssets: 0,
  path: null,
  sizeInBytes: null,
  error: null,
  cancelRequestedAt: null,
  startedAt: new Date(),
  finishedAt: null,
  expiresAt: null,
  settings: {
    lengthSeconds: 60,
    resolution: '2160p',
    audio: 'original',
    destination: 'local',
    progress: 0,
    savedAssetId: null,
  },
  studioProjectId: PROJECT,
  studioExportVersionId: VERSION,
  createdAt: new Date(),
  updatedAt: new Date(),
  ...overrides,
});

const versionRow = (overrides: Partial<StudioExportVersion> = {}) =>
  ({
    id: VERSION,
    ownerId: OWNER,
    projectId: PROJECT,
    state: StudioExportVersionState.Rendering,
    scope: null,
    renderOperationId: RENDER,
    outputPath: null,
    outputSizeInBytes: null,
    outputContentType: null,
    outputRemovedAt: null,
    resultAssetId: null,
    error: null,
    ...overrides,
  }) as unknown as StudioExportVersion;

const published = (overrides: Partial<StudioExportVersion> = {}) =>
  versionRow({
    state: StudioExportVersionState.Published,
    scope: StudioExportScope.Project,
    outputPath: '/data/exports/o/studio-exports/versions/v.mp4',
    outputSizeInBytes: '2048' as never,
    outputContentType: 'video/mp4',
    ...overrides,
  });

/** A stand-in that may answer later. */
type AsyncMock = ReturnType<typeof vi.fn<(...args: any[]) => Promise<unknown>>>;

describe(MemoryHighlightService.name, () => {
  let sut: MemoryHighlightService;
  let memories: Record<string, ReturnType<typeof vi.fn>>;
  let studioProjects: Record<string, AsyncMock>;
  let studioExports: Record<string, AsyncMock>;
  let projects: Record<string, ReturnType<typeof vi.fn>>;
  let versions: Record<string, ReturnType<typeof vi.fn>>;
  let operations: Record<string, ReturnType<typeof vi.fn>>;
  let assets: Record<string, ReturnType<typeof vi.fn>>;
  let access: { asset: Record<string, ReturnType<typeof vi.fn>> };
  let storage: Record<string, ReturnType<typeof vi.fn>>;
  let movies: Record<string, ReturnType<typeof vi.fn>>;
  let catalog: Record<string, AsyncMock>;

  beforeEach(() => {
    memories = {
      createExport: vi.fn().mockResolvedValue(runRow({ status: MemoryExportStatus.Pending, studioProjectId: null })),
      updateExport: vi.fn((id: string, patch: object) => Promise.resolve({ ...runRow({ id }), ...patch })),
      deleteExport: vi.fn().mockResolvedValue(undefined),
      requestExportCancel: vi.fn(() => Promise.resolve(runRow({ cancelRequestedAt: new Date() }))),
      searchExports: vi.fn().mockResolvedValue([]),
      getHighlightsOfExpiredMemories: vi.fn().mockResolvedValue([]),
    };
    studioProjects = {
      create: vi.fn().mockResolvedValue({ id: PROJECT }),
      update: vi.fn().mockResolvedValue({ id: PROJECT }),
      forgetResolutions: vi.fn(),
    };
    studioExports = {
      create: vi.fn().mockResolvedValue({ version: { id: VERSION }, operation: { id: RENDER } }),
      cancelVersion: vi.fn().mockResolvedValue(undefined),
      download: vi
        .fn()
        .mockResolvedValue({ path: '/data/exports/o/studio-exports/versions/v.mp4', contentType: 'video/mp4' }),
      saveToLibrary: vi.fn().mockResolvedValue({ id: VERSION, resultAssetId: 'asset-saved' }),
    };
    projects = { delete: vi.fn().mockResolvedValue(undefined) };
    versions = {
      getById: vi.fn().mockResolvedValue(versionRow()),
      getForOwner: vi.fn().mockResolvedValue(published()),
    };
    operations = { getForOwner: vi.fn().mockResolvedValue({ id: RENDER, progress: 42.4 }) };
    assets = { getByIds: vi.fn().mockResolvedValue([]) };
    access = { asset: { checkOwnerAccess: vi.fn((_user, ids: Set<string>) => Promise.resolve(new Set(ids))) } };
    storage = {
      createReadStream: vi.fn((path: string, type: string) => Promise.resolve({ stream: path, type, length: 2048 })),
      unlink: vi.fn().mockResolvedValue(undefined),
    };

    movies = {
      getMovieAssets: vi.fn((ids: string[]) =>
        Promise.resolve(
          [movieAsset(CLIP, 'VIDEO'), movieAsset(PHOTO, 'IMAGE')].filter((asset) => ids.includes(asset.id)),
        ),
      ),
    };
    catalog = { getMediaFacts: vi.fn((_auth: unknown, id: string) => Promise.resolve(mediaFacts(id))) };

    sut = new MemoryHighlightService(
      { setContext: vi.fn(), log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
      memories as never,
      studioProjects as never,
      studioExports as never,
      projects as never,
      versions as never,
      operations as never,
      assets as never,
      access as never,
      storage as never,
      movies as never,
      catalog as never,
    );
  });

  describe('create', () => {
    type ExportRequest = { format: string; resolution: string };
    const workerTakes = (takes: (dto: ExportRequest) => boolean) =>
      vi.fn((_auth: unknown, _project: unknown, dto: ExportRequest) =>
        takes(dto)
          ? Promise.resolve({ version: { id: VERSION }, operation: { id: RENDER } })
          : Promise.reject(new ConflictException({ code: 'studio_export_unsupported', reason: 'no-worker' })),
      );
    const tried = () => studioExports.create.mock.calls.map((call) => `${call[2].format}@${call[2].resolution}`);

    it('keeps a concurrent refresh pending after project creation until the export version is attached', async () => {
      let current = runRow({
        status: MemoryExportStatus.Pending,
        studioProjectId: null,
        studioExportVersionId: null,
      });
      memories.createExport.mockResolvedValue(current);
      memories.updateExport = vi.fn((_id: string, patch: Partial<MemoryExport>) => {
        current = { ...current, ...patch };
        return Promise.resolve(current);
      });
      studioExports.create = vi.fn(async () => {
        expect(current.studioProjectId).toBe(PROJECT);
        const pending = current;
        await expect(sut.refresh(pending)).resolves.toBe(pending);
        expect(projects.delete).not.toHaveBeenCalled();
        return { version: { id: VERSION }, operation: { id: RENDER } };
      });

      await expect(sut.create(auth, memory)).resolves.toMatchObject({
        status: MemoryExportStatus.Running,
        studioExportVersionId: VERSION,
      });
      expect(projects.delete).not.toHaveBeenCalled();
    });

    it("renders the memory as a Studio export with the prototype's defaults, kept out of the library", async () => {
      const run = await sut.create(auth, memory);

      expect(memories.createExport).toHaveBeenCalledWith(
        expect.objectContaining({
          ownerId: OWNER,
          memoryId: MEMORY,
          format: MemoryExportFormat.Highlight,
          assetIds: [PHOTO, CLIP],
          settings: {
            lengthSeconds: 60,
            resolution: '2160p',
            audio: MemoryHighlightAudio.Original,
            destination: MediaOperationDestination.Local,
            progress: 0,
            savedAssetId: null,
          },
        }),
      );

      const [, project] = studioProjects.create.mock.calls[0];
      expect(project).toEqual(
        expect.objectContaining({
          name: 'Lake trip',
          envelope: expect.objectContaining({ engine: 'freecut', engineRevision: STUDIO_ENGINE_REVISION }),
        }),
      );
      const references = extractStudioResourceReferences(project.envelope.graph).references;
      expect(references.filter((ref) => ref.kind === 'library-asset').map((ref) => ref.id)).toEqual([PHOTO, CLIP]);
      expect(studioProjects.update).toHaveBeenCalledWith(auth, PROJECT, { archived: true });

      expect(studioExports.create).toHaveBeenCalledWith(
        auth,
        PROJECT,
        expect.objectContaining({
          destination: MediaOperationDestination.Local,
          format: 'mp4-hevc-main10',
          color: 'preserve',
          resolution: '2160p',
        }),
        { retainInProject: true },
      );
      expect(run).toEqual(
        expect.objectContaining({ status: MemoryExportStatus.Running, studioExportVersionId: VERSION }),
      );
    });

    it("uses the owner's length, resolution, sound and destination", async () => {
      await sut.create(auth, memory, {
        lengthSeconds: 30,
        resolution: '1080p',
        audio: MemoryHighlightAudio.Silent,
        destination: MediaOperationDestination.Lan,
      });

      const graph = studioProjects.create.mock.calls[0][1].envelope.graph;
      expect(graph.metadata).toMatchObject({ width: 1920, height: 1080 });
      expect(graph.timeline.items.filter((item: { type: string }) => item.type === 'audio')).toEqual([]);
      expect(studioExports.create).toHaveBeenCalledWith(
        auth,
        PROJECT,
        expect.objectContaining({ destination: MediaOperationDestination.Lan, resolution: '1080p' }),
        { retainInProject: true },
      );
    });

    it("falls back to the bundled worker's best format and size (FL-690)", async () => {
      // The bundled CPU worker: no SDR Main10, and too little memory for 2160p.
      studioExports.create = workerTakes((dto) => dto.format !== 'mp4-hevc-main10' && dto.resolution !== '2160p');
      studioProjects.create.mockResolvedValueOnce({ id: 'project-2160' });

      await expect(sut.create(auth, memory)).resolves.toMatchObject({ studioExportVersionId: VERSION });

      expect(tried()).toEqual(['mp4-hevc-main10@2160p', 'mp4-h264@2160p', 'mp4-hevc-main10@1440p', 'mp4-h264@1440p']);
      // The film itself is made at the size that is tried, and only the last one is kept.
      expect(studioProjects.create.mock.calls.map((call) => call[1].envelope.graph.metadata.height)).toEqual([
        2160, 1440,
      ]);
      expect(new Set(studioProjects.create.mock.calls.map((call) => call[1].requestKey)).size).toBe(2);
      expect(projects.delete.mock.calls).toEqual([['project-2160']]);
      expect(studioExports.create.mock.calls.at(-1)![1]).toBe(PROJECT);

      expect(memories.updateExport).toHaveBeenCalledWith(
        RUN,
        expect.objectContaining({ settings: expect.objectContaining({ resolution: '1440p' }) }),
      );
    });

    it("keeps the owner's resolution and only changes the format", async () => {
      studioExports.create = workerTakes((dto) => dto.format !== 'mp4-hevc-main10');

      await sut.create(auth, memory, { resolution: '2160p' });

      expect(tried()).toEqual(['mp4-hevc-main10@2160p', 'mp4-h264@2160p']);
    });

    it("asks for the items by Make a movie's rule, and keeps the memory's order", async () => {
      await sut.create(auth, memory);
      expect(movies.getMovieAssets).toHaveBeenCalledWith([PHOTO, CLIP], OWNER, expect.any(Object), 2);
      const { items } = studioProjects.create.mock.calls[0][1].envelope.graph.timeline;
      expect(
        items
          .filter((item: { trackId: string }) => item.trackId === 'v2')
          .map((item: { mediaId: string }) => item.mediaId),
      ).toEqual([PHOTO, CLIP]);
    });

    it('leaves out Locked and hidden items, also from what the run remembers', async () => {
      movies.getMovieAssets.mockResolvedValue([movieAsset(CLIP, 'VIDEO')]);
      await sut.create(auth, memory);
      expect(memories.createExport).toHaveBeenCalledWith(expect.objectContaining({ assetIds: [CLIP], assetCount: 1 }));
      expect(JSON.stringify(studioProjects.create.mock.calls[0][1].envelope)).not.toContain(PHOTO);

      movies.getMovieAssets.mockResolvedValue([]);
      memories.createExport.mockClear();
      await expect(sut.create(auth, memory)).rejects.toBeInstanceOf(BadRequestException);
      expect(memories.createExport).not.toHaveBeenCalled();
    });

    it('makes the film without an original that cannot be read, and says so when none can', async () => {
      catalog.getMediaFacts.mockImplementation((_auth: unknown, id: string) =>
        id === CLIP ? Promise.reject(new Error('gone')) : Promise.resolve(mediaFacts(id)),
      );
      await sut.create(auth, memory);
      expect(JSON.stringify(studioProjects.create.mock.calls[0][1].envelope)).not.toContain(CLIP);

      catalog.getMediaFacts.mockResolvedValue({ ...mediaFacts(PHOTO), width: null });
      await expect(sut.create(auth, memory)).rejects.toBeInstanceOf(BadRequestException);
      expect(memories.deleteExport).toHaveBeenCalledWith(RUN, OWNER);
    });

    it('places a photo taken upright as it is seen, not as its pixels are stored', async () => {
      assets.getByIds.mockResolvedValue([{ id: PHOTO, width: 3000, height: 4000 }]);
      await sut.create(auth, memory, { resolution: '1080p' });
      const { items } = studioProjects.create.mock.calls[0][1].envelope.graph.timeline;
      expect(items.find((item: { mediaId?: string }) => item.mediaId === PHOTO).transform).toMatchObject({
        width: 810,
        height: 1080,
      });
    });

    it('does not try other settings for a refusal no format or size can fix', async () => {
      const refusal = new ConflictException({ code: 'studio_export_sources_refused' });
      studioExports.create.mockRejectedValue(refusal);

      await expect(sut.create(auth, memory)).rejects.toBe(refusal);
      expect(studioExports.create).toHaveBeenCalledTimes(1);
    });

    it("leaves nothing behind when the render is refused, and passes the export's reason on", async () => {
      const refusal = new ConflictException({ code: 'studio_export_unsupported' });
      studioExports.create.mockRejectedValue(refusal);

      await expect(sut.create(auth, memory)).rejects.toBe(refusal);

      expect(projects.delete).toHaveBeenCalledWith(PROJECT);
      expect(memories.deleteExport).toHaveBeenCalledWith(RUN, OWNER);
    });
  });

  describe('through the real export service and the bundled worker', () => {
    // A variable path keeps the worker's own code out of type-checking.
    const recipePath = fileURLToPath(new URL('../../../studio/tools/bundled-worker-recipe.mjs', import.meta.url));
    type Recipe = { target: { id: string }; dimensions: { height: number }; mediaIds: Set<string> };
    const loadRecipe = (): Promise<{
      bundledRecipe: (claim: unknown, options: { drawsEffects: boolean }) => Recipe;
    }> => import(recipePath);
    const GIB = 1024 ** 3;

    /** The bundled worker without a graphics card, and what the library knows about the memory's items. */
    const run = async (gibibytes: number, colorTransfer: number, options?: MemoryHighlightOptionsDto) => {
      const stored = new Map<string, Record<string, unknown>>();
      studioProjects.create.mockImplementation((_auth: unknown, dto: { envelope: Record<string, unknown> }) => {
        expect(checkStudioEnvelope(dto.envelope)).toMatchObject({ ok: true });
        const id = `project-${stored.size + 1}`;
        stored.set(id, dto.envelope);
        return Promise.resolve({ id });
      });
      const createWithRender = vi.fn((_job: Record<string, any>, version: { settings: object }) =>
        Promise.resolve({
          version: versionRow({ settings: version.settings, createdAt: new Date(), updatedAt: new Date() } as never),
          operation: {
            id: RENDER,
            kind: MediaOperationKind.StudioExport,
            settings: {},
            snapshot: {},
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        }),
      );
      const codecs = ['libx264', 'libx265'];
      const formats = ['mp4', 'mp4-hevc-main10', 'mp4-hevc-main10+pq', 'mp4-hevc-main10+hlg'];
      const session = {
        worker: {
          id: 'worker',
          kinds: [MediaOperationKind.StudioExport],
          gpuMemoryBytes: null,
          maxConcurrentOperations: 1,
          status: 'active',
          destination: MediaOperationDestination.Local,
          engineDigest: STUDIO_ENGINE_REVISION,
          conformanceMaxAgeMs: 24 * 60 * 60 * 1000,
          gpuWorkingBudgetApproval: { bundled: 'frameleaf-bundled-studio-worker-v1' },
        },
        session: {
          id: 'session',
          workerId: 'worker',
          scopes: [MediaOperationKind.StudioExport],
          gpuMemoryBytes: String(gibibytes * GIB),
          engineDigest: STUDIO_ENGINE_REVISION,
          conformanceReportedAt: new Date(),
          codecs,
          colorPrecision: { maxBitDepth: 10, hdr10: true, dolbyVision: false },
          gpuWorkingBudgetEvidence: null,
          lastUsedAt: new Date(),
          expiresAt: new Date(Date.now() + 60 * 60 * 1000),
          revokedAt: null,
        },
      };
      const real = new StudioExportService(
        { setContext: vi.fn(), log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
        {
          createWithRender,
          getSources: vi.fn().mockResolvedValue([]),
          getSourceMediaFacts: vi.fn((ids: string[]) =>
            Promise.resolve(
              ids
                .filter((id) => id === CLIP)
                .map((assetId) => ({
                  assetId,
                  video: { timeBase: 30_000, pixelFormat: 'yuv420p10le', colorTransfer },
                  packets: {
                    keyframePts: [0, 30_000],
                    keyframeAccDuration: [1000, 31_000],
                    keyframeOwnDuration: [1000, 1000],
                    totalDuration: 360_000,
                    packetCount: 360,
                    outputFrames: 360,
                  },
                  audio: { codecName: 'aac', channels: 2, channelLayout: 'stereo', sampleRate: 48_000 },
                })),
            ),
          ),
        } as never,
        { getByRequestKey: vi.fn().mockResolvedValue(undefined) } as never,
        {} as never,
        {
          requireOwnedProject: vi.fn((_auth: unknown, id: string) => Promise.resolve({ id, ownerId: OWNER })),
          authorizeRevision: vi.fn((_auth: unknown, { projectId: id }: { projectId: string }) => {
            const envelope = stored.get(id)!;
            const entries = extractStudioResourceReferences(envelope.graph).references;
            return Promise.resolve({
              project: { id, name: 'Lake trip' },
              access: 'owner',
              revision: { id: 'revision', revision: 1, digest: 'digest' },
              envelope,
              manifest: { complete: true, refusedCount: 0, digest: 'manifest', entries },
            });
          }),
        } as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {
          listLiveSessions: vi.fn().mockResolvedValue([session]),
          getSessionCapabilities: vi.fn().mockResolvedValue({ codecs, formats }),
          isLockedFromWorker: vi.fn().mockResolvedValue(false),
        } as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
      );
      studioExports.create.mockImplementation(real.create.bind(real));

      await sut.create(auth, memory, options);

      expect(createWithRender).toHaveBeenCalledTimes(1);
      const [job] = createWithRender.mock.calls[0];
      const { graph } = stored.get(job.projectId)!;
      const { bundledRecipe } = await loadRecipe();
      const claim = {
        kind: 'studio_export',
        artifactInputDigest: 'a'.repeat(64),
        snapshot: { ...job.snapshot, studio: { graph } },
        settings: job.settings,
      };
      const recipe = bundledRecipe(claim, { drawsEffects: true });
      expect([...recipe.mediaIds].toSorted()).toEqual([PHOTO, CLIP]);
      return { format: recipe.target.id, height: recipe.dimensions.height, contract: job.snapshot.contract };
    };

    it('makes a film of a photo and a standard video, with its sound', async () => {
      await expect(run(7, 1)).resolves.toMatchObject({
        format: 'mp4-h264',
        height: 1440,
        contract: { audio: { channels: 2 }, video: { transfer: null } },
      });
    });

    it('makes it without sound', async () => {
      const { contract } = await run(7, 1, { audio: MemoryHighlightAudio.Silent });
      expect(contract.audio).toBeNull();
    });

    it('makes an HDR film at the size the worker has memory for, where 2160p is too large', async () => {
      await expect(run(4, 18)).resolves.toMatchObject({
        format: 'mp4-hevc-main10',
        height: 1080,
        contract: { video: { transfer: 'arib-std-b67', minBitDepth: 10 } },
      });
    });
  });

  describe('refresh', () => {
    it('fails a pending run when its already attached export version has disappeared', async () => {
      versions.getById.mockResolvedValue(undefined);

      await expect(sut.refresh(runRow({ status: MemoryExportStatus.Pending }))).resolves.toMatchObject({
        status: MemoryExportStatus.Failed,
        error: 'The render of this highlight is gone',
      });
      expect(projects.delete).toHaveBeenCalledWith(PROJECT);
    });

    it('follows the render job while it renders', async () => {
      const run = await sut.refresh(runRow());
      expect(run.status).toBe(MemoryExportStatus.Running);
      expect(run.settings).toEqual(expect.objectContaining({ progress: 42 }));
    });

    it('is ready once published, kept with the memory until saved', async () => {
      versions.getById.mockResolvedValue(published());
      const run = await sut.refresh(runRow());
      expect(run).toEqual(
        expect.objectContaining({
          status: MemoryExportStatus.Ready,
          path: '/data/exports/o/studio-exports/versions/v.mp4',
          sizeInBytes: 2048,
        }),
      );
      expect(run.settings).toEqual(expect.objectContaining({ progress: 100, savedAssetId: null }));
      expect(projects.delete).not.toHaveBeenCalled();
    });

    it('fails with the render, and lets its project go', async () => {
      versions.getById.mockResolvedValue(versionRow({ state: StudioExportVersionState.Failed, error: 'GPU lost' }));
      const run = await sut.refresh(runRow());
      expect(run).toEqual(expect.objectContaining({ status: MemoryExportStatus.Failed, error: 'GPU lost' }));
      expect(projects.delete).toHaveBeenCalledWith(PROJECT);
    });

    it('leaves a finished run and an archive alone', async () => {
      await sut.refresh(runRow({ status: MemoryExportStatus.Ready }));
      await sut.refresh(runRow({ format: MemoryExportFormat.Archive }));
      expect(versions.getById).not.toHaveBeenCalled();
    });
  });

  describe('cancel and retry', () => {
    it('cancels the Studio export and ends the run as cancelled', async () => {
      // the version as cancel reads it, then as the refresh after the cancel reads it
      versions.getById
        .mockResolvedValueOnce(versionRow())
        .mockResolvedValueOnce(versionRow({ state: StudioExportVersionState.Cancelled }));

      const run = await sut.cancel(auth, runRow());

      expect(memories.requestExportCancel).toHaveBeenCalledWith(RUN, OWNER);
      expect(studioExports.cancelVersion).toHaveBeenCalledWith(
        expect.objectContaining({ id: VERSION }),
        'cancelled',
        expect.any(String),
      );
      expect(run).toEqual(expect.objectContaining({ status: MemoryExportStatus.Cancelled, error: null }));
      expect(projects.delete).toHaveBeenCalledWith(PROJECT);
    });

    it('answers a finished run with its final state', async () => {
      const done = runRow({ status: MemoryExportStatus.Failed });
      await expect(sut.cancel(auth, done)).resolves.toBe(done);
      expect(studioExports.cancelVersion).not.toHaveBeenCalled();
    });
  });

  describe('download and save', () => {
    it('serves a result kept with the memory through the Studio export checks', async () => {
      versions.getById.mockResolvedValue(published());
      const file = await sut.download(auth, runRow({ status: MemoryExportStatus.Ready }));
      expect(studioExports.download).toHaveBeenCalledWith(auth, VERSION);
      expect(file).toEqual(
        expect.objectContaining({ disposition: "attachment; filename*=UTF-8''Lake%20trip.mp4", type: 'video/mp4' }),
      );
    });

    it('serves a saved result from its library asset while the owner still has it', async () => {
      const saved = published({ scope: StudioExportScope.Library, resultAssetId: 'asset-saved' });
      versions.getForOwner.mockResolvedValue(saved);
      assets.getByIds.mockResolvedValue([{ id: 'asset-saved', originalPath: '/data/upload/v.mp4', deletedAt: null }]);
      await sut.download(auth, runRow({ status: MemoryExportStatus.Ready }));
      expect(storage.createReadStream).toHaveBeenCalledWith('/data/upload/v.mp4', 'video/mp4');

      assets.getByIds.mockResolvedValue([{ id: 'asset-saved', originalPath: '/x', deletedAt: new Date() }]);
      await expect(sut.download(auth, runRow({ status: MemoryExportStatus.Ready }))).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('refuses before the render is ready, and a version that is not the owner’s', async () => {
      await expect(sut.download(auth, runRow())).rejects.toBeInstanceOf(BadRequestException);
      versions.getForOwner.mockResolvedValue(undefined);
      await expect(sut.download(auth, runRow({ status: MemoryExportStatus.Ready }))).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('saves to the library only when asked, and remembers the asset', async () => {
      const run = await sut.saveToLibrary(auth, runRow({ status: MemoryExportStatus.Ready }));
      expect(studioExports.saveToLibrary).toHaveBeenCalledWith(auth, VERSION);
      expect(run.settings).toEqual(expect.objectContaining({ savedAssetId: 'asset-saved' }));
    });

    it('passes session visibility options to getForOwner when resolving a highlight result', async () => {
      await sut.download(auth, runRow({ status: MemoryExportStatus.Ready }));
      expect(versions.getForOwner).toHaveBeenCalledWith(VERSION, OWNER, expect.objectContaining({ revealed: false }));

      const elevatedAuth = {
        user: { id: OWNER },
        session: { id: 'session-1', hasElevatedPermission: true },
      } as unknown as AuthDto;
      await sut.download(elevatedAuth, runRow({ status: MemoryExportStatus.Ready }));
      expect(versions.getForOwner).toHaveBeenCalledWith(VERSION, OWNER, expect.objectContaining({ revealed: true }));
    });

    it('decrypts a locked highlight file via openLockedRead and maps LockedKeyUnavailableError to HTTP 423', async () => {
      const decrypted = Readable.from([Buffer.from('video-bytes')]);
      vi.mocked(isLockedPath).mockResolvedValueOnce(true);
      vi.mocked(openLockedRead).mockResolvedValueOnce({ stream: decrypted, plaintextLength: 11 } as never);

      const file = await sut.download(auth, runRow({ status: MemoryExportStatus.Ready }));

      expect(openLockedRead).toHaveBeenCalledWith('/data/exports/o/studio-exports/versions/v.mp4', OWNER);
      expect(storage.createReadStream).not.toHaveBeenCalled();
      expect(file).toEqual({
        stream: decrypted,
        type: 'video/mp4',
        length: 11,
        disposition: "attachment; filename*=UTF-8''Lake%20trip.mp4",
      });

      vi.mocked(isLockedPath).mockResolvedValueOnce(true);
      vi.mocked(openLockedRead).mockRejectedValueOnce(new LockedKeyUnavailableError([OWNER]));

      await expect(sut.download(auth, runRow({ status: MemoryExportStatus.Ready }))).rejects.toSatisfy(
        (error: unknown) => error instanceof HttpException && error.getStatus() === 423,
      );
    });
  });

  describe('cleanup', () => {
    it("removes a deleted memory's highlights: the render stops, the project and the kept file go", async () => {
      memories.searchExports.mockResolvedValue([runRow(), runRow({ format: MemoryExportFormat.Archive })]);
      versions.getById.mockResolvedValue(published());

      await sut.removeForMemory(OWNER, MEMORY);

      expect(studioExports.cancelVersion).toHaveBeenCalledTimes(1);
      expect(storage.unlink).toHaveBeenCalledWith('/data/exports/o/studio-exports/versions/v.mp4');
      expect(projects.delete).toHaveBeenCalledExactlyOnceWith(PROJECT);
    });

    it('keeps a copy the owner saved to the library', async () => {
      memories.searchExports.mockResolvedValue([runRow()]);
      versions.getById.mockResolvedValue(
        published({ scope: StudioExportScope.Library, outputPath: '/data/upload/v.mp4', resultAssetId: 'a' }),
      );
      await sut.removeForMemory(OWNER, MEMORY);
      expect(storage.unlink).not.toHaveBeenCalled();
      expect(projects.delete).toHaveBeenCalledWith(PROJECT);
    });

    it('removes the highlights of memories the 30-day cleanup is about to delete', async () => {
      memories.getHighlightsOfExpiredMemories.mockResolvedValue([runRow()]);
      await sut.removeForExpiredMemories();
      expect(projects.delete).toHaveBeenCalledWith(PROJECT);
    });

    it('deleting a run removes its project too', async () => {
      await sut.remove(auth, runRow());
      expect(studioExports.cancelVersion).toHaveBeenCalled();
      expect(projects.delete).toHaveBeenCalledWith(PROJECT);
      expect(memories.deleteExport).toHaveBeenCalledWith(RUN, OWNER);
    });
  });

  it('forwards the caller time zone to the Studio export so saved highlights get the local date (FL-2514)', async () => {
    await sut.create(auth, memory, { timeZone: 'America/Edmonton' });
    expect(studioExports.create).toHaveBeenCalledWith(
      auth,
      PROJECT,
      expect.objectContaining({ timeZone: 'America/Edmonton' }),
      { retainInProject: true },
    );
  });
});
