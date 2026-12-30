import { WorkflowTrigger } from '@frameleaf/plugin-sdk';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import type { RenderWorkerRepository } from 'src/repositories/render-worker.repository.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { StudioExportBatchCreateDto, StudioExportCreateDto } from 'src/dtos/studio-export.dto.js';
import {
  AssetLockReason,
  AssetType,
  ColorMatrix,
  ColorPrimaries,
  ColorTransfer,
  JobName,
  MediaOperationDestination,
  MediaOperationKind,
  MediaOperationStatus,
  MlDestinationKind,
  MlWorkload,
  PushEventType,
  StudioExportRemoteReason,
  StudioExportScope,
  StudioExportVersionState,
} from 'src/enum.js';
import { MediaOperation } from 'src/repositories/media-operation.repository.js';
import { MediaRepository } from 'src/repositories/media.repository.js';
import {
  StudioExportPublished,
  StudioExportRefusal,
  StudioExportRepository,
  StudioExportVersion,
  StudioExportVersionSource,
} from 'src/repositories/studio-export.repository.js';
import { StudioExportService, settleStudioExportPublication } from 'src/services/studio-export.service.js';
import { StudioAuthorizedEntry, StudioSourcesNotReadyError } from 'src/services/studio-resource.service.js';
import * as ownerPaths from 'src/utils/cloud-backup-owner-path.js';
import { executionSignal } from 'src/utils/execution-signal.js';
import { tryPromise } from 'src/utils/promise.js';
import { SDR_TEN_BIT_PROFILE } from 'src/utils/render-admission.js';
import { STUDIO_ENGINE_REVISION } from 'src/utils/studio-commands.generated.js';
import { sealStudioEmbeddedSubtitles } from 'src/utils/studio-embedded-subtitles.js';
import { studioExportStagingFolder } from 'src/utils/studio-export.js';
import { StudioResourceKind } from 'src/utils/studio-resources.js';
import { withSyntheticGpuBudget } from 'test/fixtures/gpu-working-budget.stub.js';
import { expectLocalisedSystemNotices } from 'test/utils.js';

vi.mock('src/utils/config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('src/utils/config.js')>()),
  getConfig: vi.fn().mockResolvedValue({ machineLearning: { nsfwDetection: { hideFromLibrary: true } } }),
}));
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: vi.fn(),
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, open: vi.fn(actual.open) };
});

const OWNER = '0195e2a0-0000-4000-8000-00000000000a';
const PARTNER = '0195e2a0-0000-4000-8000-00000000000b';
const PROJECT = '0195e2a0-0000-7000-8000-0000000000p1'.replace('p1', '01');
const RENDER = '0195e2a0-0000-7000-8000-0000000000r1'.replace('r1', '02');
const PUBLISH = '0195e2a0-0000-7000-8000-000000000003';
const VERSION = '0195e2a0-0000-7000-8000-000000000004';
const CLIP = '0195e2a0-0000-4000-8000-000000000011';
const SHARED_CLIP = '0195e2a0-0000-4000-8000-000000000012';
const SMOOTH_DESTINATION = '0195e2a0-0000-4000-8000-000000000021';
const LIBRARY_ONLY_DESTINATION = '0195e2a0-0000-4000-8000-000000000022';

const auth = (overrides: Partial<AuthDto> = {}): AuthDto =>
  ({
    user: {
      id: OWNER,
      name: 'Owner',
      email: 'o@example.com',
      isAdmin: false,
      quotaSizeInBytes: null,
      quotaUsageInBytes: 0,
    },
    session: { id: 'session-1', hasElevatedPermission: false },
    ...overrides,
  }) as AuthDto;

const elevated = () => auth({ session: { id: 'session-1', hasElevatedPermission: true } } as never);

const entry = (overrides: Partial<StudioAuthorizedEntry> = {}): StudioAuthorizedEntry => ({
  key: `library-asset:${CLIP}`,
  kind: StudioResourceKind.LibraryAsset,
  id: CLIP,
  graphPath: '$.clips[0]',
  ownerId: OWNER,
  checksum: 'c3VtLTE=',
  path: '/data/library/clip.mov',
  sourceAccess: 'owner',
  grant: 'render',
  ...overrides,
});

const sourceRow = (overrides: Partial<StudioExportVersionSource> = {}): StudioExportVersionSource => ({
  sourceEpoch: null,
  versionId: VERSION,
  key: `library-asset:${CLIP}`,
  kind: StudioResourceKind.LibraryAsset,
  resourceId: CLIP,
  assetId: CLIP,
  ownerId: OWNER,
  checksum: 'c3VtLTE=',
  sourceAccess: 'owner',
  locked: null,
  lockReason: null,
  sensitive: null,
  ...overrides,
});

const versionRow = (overrides: Partial<StudioExportVersion> = {}): StudioExportVersion =>
  ({
    id: VERSION,
    ownerId: OWNER,
    projectId: PROJECT,
    revision: 3,
    revisionDigest: 'digest-3',
    renderOperationId: RENDER,
    publishOperationId: PUBLISH,
    state: StudioExportVersionState.Staged,
    version: null,
    scope: null,
    destination: MediaOperationDestination.Lan,
    settings: { format: 'mp4-h264', color: 'preserve', resolution: '1080p' },
    workerId: 'worker-1',
    engineDigest: 'engine-1',
    outputPath: '',
    outputChecksum: Buffer.from('ab'.repeat(32), 'hex'),
    outputSizeInBytes: '1024',
    outputContentType: 'video/mp4',
    outputRemoteRef: null,
    outputRemovedAt: null,
    resultAssetId: null,
    privacy: null,
    errorCode: null,
    error: null,
    createdAt: new Date('2026-09-23T10:00:00.000Z'),
    updatedAt: new Date('2026-09-23T10:00:00.000Z'),
    publishedAt: null,
    cancelledAt: null,
    ...overrides,
  }) as unknown as StudioExportVersion;

const operation = (overrides: Partial<MediaOperation> = {}): MediaOperation =>
  ({
    id: RENDER,
    ownerId: OWNER,
    kind: MediaOperationKind.StudioExport,
    status: MediaOperationStatus.Validating,
    claimToken: 'render-claim',
    destination: MediaOperationDestination.Lan,
    label: 'Lake trip',
    projectId: PROJECT,
    snapshot: {},
    settings: {},
    ...overrides,
  }) as unknown as MediaOperation;

/** Synthetic approved 720p rendering session (not native qualification). */
const liveSession = (
  overrides: Partial<{
    destination: MediaOperationDestination;
    gpuMemoryBytes: string | null;
    codecs: string[] | null;
    formats: string[] | null;
    colorPrecision: { maxBitDepth: number; hdr10: boolean; dolbyVision: boolean } | null;
    conformanceReportedAt: Date;
  }> = {},
) => {
  const entry = {
    worker: {
      id: '0195e2a0-0000-7000-8000-00000000aaa1',
      kinds: [MediaOperationKind.StudioExport],
      gpuMemoryBytes: null,
      maxConcurrentOperations: 1,
      status: 'active',
      destination: overrides.destination ?? MediaOperationDestination.Lan,
      engineDigest: 'engine-1',
      conformanceMaxAgeMs: 24 * 60 * 60 * 1000,
    },
    session: {
      id: 'session-1',
      workerId: '0195e2a0-0000-7000-8000-00000000aaa1',
      scopes: [MediaOperationKind.StudioExport],
      gpuMemoryBytes: overrides.gpuMemoryBytes === undefined ? String(2 * 1024 ** 3) : overrides.gpuMemoryBytes,
      engineDigest: 'engine-1',
      conformanceReportedAt: overrides.conformanceReportedAt ?? new Date(),
      codecs: overrides.codecs === undefined ? ['h264_nvenc', 'hevc_nvenc'] : overrides.codecs,
      colorPrecision: overrides.colorPrecision ?? null,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      revokedAt: null,
    },
    capabilities: {
      codecs: overrides.codecs === undefined ? ['h264_nvenc', 'hevc_nvenc'] : (overrides.codecs ?? []),
      formats: overrides.formats === undefined ? ['mp4'] : (overrides.formats ?? []),
    },
  };
  return { ...withSyntheticGpuBudget(entry as never, entry.capabilities), capabilities: entry.capabilities };
};

/** A Freecut graph at 30000/1001 with one clip of CLIP and its linked audio. */
const clipGraph = (overrides: { items?: Record<string, unknown>[]; transitions?: unknown[] } = {}) => ({
  id: 'project',
  metadata: { fps: 30_000 / 1001, frameRate: { num: 30_000, den: 1001 } },
  timeline: {
    tracks: [{ id: 'v1' }, { id: 'a1' }],
    items: overrides.items ?? [
      { id: 'clip-v', type: 'video', trackId: 'v1', mediaId: CLIP, from: 0, durationInFrames: 300 },
      { id: 'clip-a', type: 'audio', trackId: 'a1', mediaId: CLIP, from: 0, durationInFrames: 300 },
    ],
    transitions: overrides.transitions ?? [],
    keyframes: [],
  },
});

/** What the library knows about a source: a time base, a packet scan and its audio. */
const facts = (
  assetId: string,
  overrides: { ownDuration?: number[]; startPts?: number; audio?: Record<string, unknown> | null } = {},
) => ({
  assetId,
  video: { timeBase: 30_000, pixelFormat: 'yuv420p', colorTransfer: 1 },
  packets: {
    keyframePts: [overrides.startPts ?? 0, 30_030],
    keyframeAccDuration: [1001, 31_031],
    keyframeOwnDuration: overrides.ownDuration ?? [1001, 1001],
    totalDuration: 300_300,
    packetCount: 300,
    outputFrames: 300,
  },
  audio:
    overrides.audio === undefined
      ? { codecName: 'aac', channels: 2, channelLayout: 'stereo', sampleRate: 48_000 }
      : overrides.audio,
});

/** What the production probe reports for a rendered 8-bit SDR export with stereo audio. */
const renderedOutput = (overrides: { video?: Record<string, unknown>; audio?: Record<string, unknown>[] } = {}) => ({
  format: { duration: 10, bitrate: 0 },
  videoStreams: [
    {
      index: 0,
      width: 1920,
      height: 1080,
      codecName: 'h264',
      pixelFormat: 'yuv420p',
      colorTransfer: 1,
      duration: 10,
      frameRate: 30,
      frameRateRational: { num: 30, den: 1 },
      ...overrides.video,
    },
  ],
  audioStreams: overrides.audio ?? [
    { index: 1, codecName: 'aac', channels: 2, channelLayout: 'stereo', sampleRate: 48_000, duration: 10 },
  ],
});

describe(StudioExportService.name, () => {
  let sut: StudioExportService;
  let repository: Record<string, ReturnType<typeof vi.fn>> & {
    publish: ReturnType<typeof vi.fn<StudioExportRepository['publish']>>;
    saveToLibrary: ReturnType<typeof vi.fn<StudioExportRepository['saveToLibrary']>>;
    restoreLibrarySaveFiles: ReturnType<typeof vi.fn<StudioExportRepository['restoreLibrarySaveFiles']>>;
    getById: ReturnType<typeof vi.fn<StudioExportRepository['getById']>>;
  };
  let operations: Record<string, ReturnType<typeof vi.fn>>;
  let projects: Record<string, ReturnType<typeof vi.fn>>;
  let studio: Record<string, ReturnType<typeof vi.fn>>;
  let resources: Record<string, ReturnType<typeof vi.fn>>;
  let users: Record<string, ReturnType<typeof vi.fn>>;
  let access: { asset: Record<string, ReturnType<typeof vi.fn>> };
  let storage: Record<string, ReturnType<typeof vi.fn>> & {
    checkFileExists: ReturnType<typeof vi.fn<(path: string) => Promise<boolean>>>;
  };
  let crypto: Record<string, ReturnType<typeof vi.fn>>;
  let jobs: Record<string, ReturnType<typeof vi.fn>>;
  let renderWorkers: {
    listLiveSessions: ReturnType<typeof vi.fn>;
    getSessionCapabilities: ReturnType<typeof vi.fn<RenderWorkerRepository['getSessionCapabilities']>>;
    isLockedFromWorker: ReturnType<typeof vi.fn<RenderWorkerRepository['isLockedFromWorker']>>;
  };
  let media: {
    probe: ReturnType<typeof vi.fn>;
    probeEmbeddedSubtitles: ReturnType<typeof vi.fn>;
    probeHdrMastering: ReturnType<typeof vi.fn<MediaRepository['probeHdrMastering']>>;
    probePackets: ReturnType<typeof vi.fn>;
    inspectImageEncoding: ReturnType<typeof vi.fn>;
    getImageMetadata: ReturnType<typeof vi.fn>;
    generateHdrRenditions: ReturnType<typeof vi.fn>;
    writeStrippedStill: ReturnType<typeof vi.fn>;
  };
  let restorations: { queueExportSmoothMotion: ReturnType<typeof vi.fn> };
  let events: { emit: ReturnType<typeof vi.fn> };

  // FL-406: every Studio notice carries a system template whose English matches the supplied text
  afterEach(() => expectLocalisedSystemNotices(events.emit));
  let mlDestinations: { getById: ReturnType<typeof vi.fn> };
  let staged: string;
  let logError: ReturnType<typeof vi.fn>;

  // Model the two production reads separately: official sessions and their fork-owned proof.
  const mockRenderSessions = (fixtures: ReturnType<typeof liveSession>[]) => {
    const sessions = fixtures.map(({ worker, session }, index) => ({
      worker,
      session: { ...session, id: `session-${index + 1}` },
    }));
    renderWorkers.listLiveSessions.mockResolvedValue(sessions);
    renderWorkers.getSessionCapabilities.mockImplementation((id: string) => {
      const index = sessions.findIndex(({ session }) => session.id === id);
      return Promise.resolve(index === -1 ? undefined : fixtures[index].capabilities);
    });
  };

  beforeAll(() => StorageCore.setMediaLocation('/data'));

  beforeEach(() => {
    staged = `${studioExportStagingFolder(OWNER, RENDER)}/out.mp4`;
    repository = {
      createWithRender: vi.fn(),
      getById: vi.fn<StudioExportRepository['getById']>(),
      saveToLibrary: vi.fn<StudioExportRepository['saveToLibrary']>(),
      restoreLibrarySaveFiles: vi.fn<StudioExportRepository['restoreLibrarySaveFiles']>(),
      getForOwner: vi.fn(),
      getByRenderOperation: vi.fn(),
      getSources: vi.fn().mockResolvedValue([sourceRow()]),
      getAvailableSourceIds: vi.fn((ids: string[]) => Promise.resolve(new Set(ids))),
      getSourceMediaFacts: vi.fn().mockResolvedValue([]),
      getSourcesFor: vi.fn((ids: string[]) =>
        Promise.resolve(new Map(ids.map((id) => [id, [sourceRow({ versionId: id })]]))),
      ),
      listForProject: vi.fn(),
      recordRenderClaim: vi.fn().mockResolvedValue(true),
      stage: vi.fn(),
      markFailed: vi.fn().mockResolvedValue(undefined),
      cancel: vi
        .fn()
        .mockImplementation((id) => Promise.resolve(versionRow({ id, state: StudioExportVersionState.Cancelled }))),
      publish: vi.fn(),
      publicationFollowups: vi
        .fn()
        .mockResolvedValue({ revision: 1, metadataAccepted: true, notification: 'accepted', smoothMotion: 'accepted' }),
      transitionPublicationFollowup: vi.fn().mockResolvedValue(true),
      publicationNeedsAttention: vi.fn().mockResolvedValue(undefined),
      listOrphanedWork: vi.fn().mockResolvedValue([]),
      listSettledWork: vi.fn().mockResolvedValue([]),
      listRemovableOutputs: vi.fn().mockResolvedValue([]),
      markOutputRemoved: vi.fn(),
      recordRemoteReference: vi.fn().mockResolvedValue(undefined),
      acknowledgeRemoteCancel: vi.fn().mockResolvedValue(true),
      listRemoteReferences: vi.fn(),
      acknowledgeRemoteReference: vi.fn(),
    };
    operations = {
      getByRequestKey: vi.fn().mockResolvedValue(undefined),
      getForWorker: vi.fn().mockResolvedValue(undefined),
      beginValidation: vi.fn().mockResolvedValue(true),
      complete: vi.fn().mockResolvedValue(true),
      fail: vi.fn().mockResolvedValue('retrying'),
      requestCancel: vi.fn().mockResolvedValue(operation({ status: MediaOperationStatus.Cancelling })),
      acknowledgeCancel: vi.fn().mockResolvedValue(true),
      claimNext: vi.fn(),
    };
    projects = {
      listGeneratedResources: vi.fn().mockResolvedValue([]),
      listImportDeclarations: vi.fn().mockResolvedValue([]),
      getById: vi.fn().mockResolvedValue({ id: PROJECT, ownerId: OWNER, name: 'Lake trip', deletedAt: null }),
      getRevision: vi.fn().mockResolvedValue({ revision: 3, digest: 'digest-3', envelope: { graph: { clips: [] } } }),
    };
    studio = {
      authorizeRevision: vi.fn(),
      // the owner rule of StudioProjectService.requireOwnedProject, for a stranger: 404 as if missing
      requireOwnedProject: vi.fn(async (actor: AuthDto, id: string) => {
        const project = (await (projects.getById as (id: string) => Promise<{ ownerId: string } | undefined>)(id)) as
          { ownerId: string } | undefined;
        if (!project || project.ownerId !== actor.user.id) {
          throw new NotFoundException('Studio project not found');
        }
        return project;
      }),
    };
    resources = {
      resolveProjectResources: vi.fn().mockResolvedValue({
        manifest: { complete: true, refusedCount: 0, entries: [entry()] },
        refused: [],
      }),
      verifiedExternalPaths: vi.fn().mockResolvedValue(new Map([[CLIP, '/films/clip.mp4']])),
    };
    users = { get: vi.fn().mockResolvedValue({ id: OWNER, name: 'Owner', email: 'o@example.com', isAdmin: false }) };
    access = {
      asset: {
        checkOwnerAccess: vi.fn().mockImplementation((_user, ids: Set<string>) => Promise.resolve(new Set(ids))),
        checkAlbumAccess: vi.fn().mockResolvedValue(new Set()),
      },
    };
    const files = new Map<string, number>([[staged, 1024]]);
    storage = {
      mkdirSync: vi.fn(),
      stat: vi.fn((path: string) =>
        files.has(path)
          ? Promise.resolve({ size: files.get(path), isFile: () => true })
          : Promise.reject(new Error('ENOENT')),
      ),
      realpath: vi.fn((path: string) => Promise.resolve(path)),
      checkFileExists: vi.fn((path: string) => Promise.resolve(files.has(path))),
      rename: vi.fn((from: string, to: string) => {
        files.set(to, files.get(from)!);
        files.delete(from);
        return Promise.resolve();
      }),
      unlink: vi.fn().mockResolvedValue(undefined),
      unlinkDir: vi.fn().mockResolvedValue(undefined),
    };
    crypto = { hashFile: vi.fn().mockResolvedValue(Buffer.from('ab'.repeat(32), 'hex')) };
    jobs = { queue: vi.fn().mockResolvedValue(undefined), queueInTransaction: vi.fn().mockResolvedValue(undefined) };
    renderWorkers = {
      listLiveSessions: vi.fn(),
      getSessionCapabilities: vi.fn<RenderWorkerRepository['getSessionCapabilities']>(),
      isLockedFromWorker: vi.fn<RenderWorkerRepository['isLockedFromWorker']>().mockResolvedValue(false),
    };
    mockRenderSessions([liveSession()]);
    media = {
      inspectImageEncoding: vi.fn(),
      getImageMetadata: vi.fn(),
      generateHdrRenditions: vi.fn((_input, outputs) => {
        for (const output of outputs) files.set(output.path, 2048);
        return Promise.resolve();
      }),
      writeStrippedStill: vi.fn((_input, output) => {
        files.set(output, 2048);
        return Promise.resolve();
      }),
      probe: vi.fn().mockResolvedValue(renderedOutput()),
      probeEmbeddedSubtitles: vi.fn(),
      probeHdrMastering: vi.fn<MediaRepository['probeHdrMastering']>().mockResolvedValue([]),
      probePackets: vi.fn().mockResolvedValue(null),
    };
    restorations = {
      queueExportSmoothMotion: vi
        .fn()
        .mockResolvedValue({ id: 'restoration-1', previewOperationId: 'preview-operation-1' }),
    };
    events = { emit: vi.fn().mockResolvedValue(undefined) };
    mlDestinations = {
      getById: vi
        .fn()
        .mockImplementation((id: string) =>
          Promise.resolve(
            id === SMOOTH_DESTINATION
              ? { id, enabled: true, kind: MlDestinationKind.Lan, workloads: [MlWorkload.Interpolation] }
              : id === LIBRARY_ONLY_DESTINATION
                ? { id, enabled: true, kind: MlDestinationKind.Lan, workloads: [MlWorkload.Clip] }
                : undefined,
          ),
        ),
    };

    logError = vi.fn();
    sut = new StudioExportService(
      { setContext: vi.fn(), log: vi.fn(), warn: vi.fn(), error: logError, debug: vi.fn() } as never,
      repository as never,
      operations as never,
      projects as never,
      studio as never,
      resources as never,
      users as never,
      access as never,
      storage as never,
      crypto as never,
      jobs as never,
      {} as never,
      {} as never,
      renderWorkers as never,
      media as never,
      restorations as never,
      mlDestinations as never,
      events as never,
    );
  });

  it('independently decodes embedded output and refuses changed cues, missing or mixed stream authority', async () => {
    const graph = {
      metadata: { fps: 24 },
      timeline: {
        tracks: [{ id: 'c', visible: true }],
        items: [
          {
            id: 'c',
            type: 'text',
            textRole: 'caption',
            captionSource: { type: 'subtitle-import' },
            trackId: 'c',
            from: 0,
            durationInFrames: 48,
            text: 'Caption',
          },
        ],
        transitions: [],
        keyframes: [],
      },
    };
    const seal = sealStudioEmbeddedSubtitles(graph, {
      revisionDigest: 'a'.repeat(64),
      manifestDigest: 'b'.repeat(64),
      engineDigest: 'c'.repeat(64),
    });
    const version = versionRow({
      settings: {
        format: 'mp4-h264',
        color: 'preserve',
        resolution: '720p',
        subtitleMode: 'embedded',
        embeddedSubtitleSeal: seal,
      },
    });
    const contract = {
      video: { minBitDepth: 8 as const, transfer: null },
      audio: { policy: 'preserve' as const, channels: 2, channelLayout: 'stereo', sampleRate: 48_000 },
      embeddedSubtitles: seal,
    };
    const measured = {
      streams: [{ codec: 'mov_text', language: 'und', default: 1, forced: 0 }],
      content: '1\n00:00:00,000 --> 00:00:02,000\nCaption\n',
    };
    media.probeEmbeddedSubtitles.mockResolvedValue(measured);
    await expect((sut as any).verifyContract('owned.mp4', version, contract)).resolves.toBeUndefined();
    expect(media.probeEmbeddedSubtitles).toHaveBeenCalledWith('owned.mp4');
    for (const failed of [
      { ...measured, content: measured.content.replace('Caption', 'Changed') },
      { ...measured, streams: [] },
      { ...measured, streams: [{ ...measured.streams[0], forced: 1 }] },
    ]) {
      media.probeEmbeddedSubtitles.mockResolvedValue(failed);
      await expect((sut as any).verifyContract('owned.mp4', version, contract)).rejects.toThrow();
    }
    await expect(
      (sut as any).verifyContract('owned.mp4', version, { ...contract, embeddedSubtitles: undefined }),
    ).rejects.toThrow('immutable authority');
  });

  describe('create', () => {
    const authorized = (overrides: Record<string, unknown> = {}) => ({
      project: { id: PROJECT, name: 'Lake trip' },
      access: 'owner',
      revision: { id: 'rev-row', revision: 3, digest: 'digest-3' },
      envelope: { graph: clipGraph() },
      manifest: { complete: true, refusedCount: 0, digest: 'm', entries: [entry()] },
      ...overrides,
    });
    const dto = {
      destination: MediaOperationDestination.Lan,
      format: 'mp4-h264',
      color: 'preserve',
      resolution: '720p',
    } as StudioExportCreateDto;

    it('validates batch destinations, required revision and unique delivery shapes', () => {
      const batch = {
        expectedRevision: 3,
        requestKey: 'batch',
        destination: 'local',
        variants: [{ ...dto, destination: undefined, shape: 'landscape' }],
      };
      delete (batch.variants[0] as { destination?: unknown }).destination;
      expect(StudioExportBatchCreateDto.schema.safeParse(batch).success).toBe(true);
      expect(StudioExportBatchCreateDto.schema.safeParse({ ...batch, destination: 'frameleaf-cloud' }).success).toBe(
        false,
      );
      expect(StudioExportBatchCreateDto.schema.safeParse({ ...batch, expectedRevision: undefined }).success).toBe(
        false,
      );
      expect(
        StudioExportBatchCreateDto.schema.safeParse({ ...batch, variants: [...batch.variants, ...batch.variants] })
          .success,
      ).toBe(false);
    });

    it('pins every child to the reviewed revision and repeats stable child keys after partial admission', async () => {
      const create = vi
        .spyOn(sut, 'create')
        .mockResolvedValueOnce({ version: { id: VERSION }, operation: { id: RENDER } } as never)
        .mockRejectedValueOnce(new ConflictException({ code: 'studio_export_unsupported', message: '/private/path' }))
        .mockResolvedValue({ version: { id: VERSION }, operation: { id: RENDER } } as never);
      const batch = StudioExportBatchCreateDto.schema.parse({
        expectedRevision: 3,
        requestKey: 'batch',
        destination: 'lan',
        variants: ['landscape', 'vertical'].map((shape) => ({
          format: 'mp4-h264',
          color: 'preserve',
          resolution: '720p',
          shape,
        })),
      });
      const first = await sut.createBatch(auth(), PROJECT, batch);
      expect(first.items.map((item) => !!item.result)).toEqual([true, false]);
      expect(first.items[1]).toMatchObject({ errorCode: 'studio_export_unsupported' });
      expect(first.items[1]!.error).not.toContain('/private/path');
      await sut.createBatch(auth(), PROJECT, batch);
      expect(create.mock.calls[0]![2]).toEqual(create.mock.calls[2]![2]);
      expect(create.mock.calls[1]![2]).toEqual(create.mock.calls[3]![2]);
      expect(create.mock.calls[0]![2].requestKey).not.toEqual(create.mock.calls[1]![2].requestKey);
      for (const call of create.mock.calls) expect(call[3]?.batch).toMatchObject({ requestKey: 'batch', revision: 3 });
      create.mockRestore();
    });

    it('logs unexpected batch admission failures safely and still admits independent deliveries', async () => {
      const create = vi
        .spyOn(sut, 'create')
        .mockRejectedValueOnce(new Error('database unavailable /private/storage?token=secret-value'))
        .mockRejectedValueOnce(new ConflictException({ code: 'studio_export_unsupported' }))
        .mockResolvedValue({ version: { id: VERSION }, operation: { id: RENDER } } as never);
      const batch = StudioExportBatchCreateDto.schema.parse({
        expectedRevision: 3,
        requestKey: 'private-retry-key',
        destination: 'lan',
        variants: ['landscape', 'vertical', 'square'].map((shape) => ({
          format: 'mp4-h264',
          color: 'preserve',
          resolution: '720p',
          shape,
        })),
      });
      const result = await sut.createBatch(auth(), PROJECT, batch);
      expect(result.items.map((item) => !!item.result)).toEqual([false, false, true]);
      expect(result.items[0]).toMatchObject({ errorCode: 'studio_export_delivery_refused' });
      expect(logError).toHaveBeenCalledExactlyOnceWith(
        `Unexpected Studio export admission failure for project ${PROJECT}, delivery landscape`,
      );
      const publicAndOperatorOutput = JSON.stringify([result, logError.mock.calls]);
      expect(publicAndOperatorOutput).not.toContain('secret-value');
      expect(publicAndOperatorOutput).not.toContain('/private/storage');
      expect(publicAndOperatorOutput).not.toContain('private-retry-key');
      create.mockRestore();
    });

    it('authorizes the pinned stored revision even after a newer head exists, and checks current source access', async () => {
      studio.authorizeRevision.mockResolvedValue(authorized());
      repository.createWithRender.mockResolvedValue({ operation: operation(), version: versionRow() });
      await sut.create(
        auth(),
        PROJECT,
        { ...dto, expectedRevision: 3 },
        { batch: { requestKey: 'batch', digest: 'binding', revision: 3 } },
      );
      expect(studio.authorizeRevision).toHaveBeenCalledWith(auth(), expect.objectContaining({ revision: 3 }));
      expect(repository.createWithRender.mock.calls[0]![0].snapshot).toMatchObject({
        revision: 3,
        batchDigest: 'binding',
        batchKey: 'batch',
      });
      studio.authorizeRevision.mockResolvedValue(authorized({ manifest: { complete: false, refusedCount: 1 } }));
      await expect(
        sut.create(auth(), PROJECT, dto, { batch: { requestKey: 'batch', digest: 'binding', revision: 3 } }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(repository.createWithRender).toHaveBeenCalledTimes(1);
    });

    it('admits independent shapes through existing worker and source checks, while refusing an unsupported sibling', async () => {
      const graph = clipGraph();
      studio.authorizeRevision.mockResolvedValue(
        authorized({ envelope: { graph: { ...graph, metadata: { ...graph.metadata, width: 1920, height: 1080 } } } }),
      );
      mockRenderSessions([liveSession({ formats: ['mp4', 'reframe-v1', 'reframe-landscape-v1'] })]);
      repository.createWithRender.mockResolvedValue({ operation: operation(), version: versionRow() });
      const result = await sut.createBatch(
        auth(),
        PROJECT,
        StudioExportBatchCreateDto.schema.parse({
          expectedRevision: 3,
          requestKey: 'real-batch',
          destination: 'lan',
          variants: [
            {
              format: 'mp4-h264',
              color: 'preserve',
              resolution: '720p',
              shape: 'landscape',
              framing: [{ clipId: 'clip-v', path: [{ t: 0.5, x: 0.6 }] }],
            },
            { format: 'mp4-hevc-main10', color: 'preserve', resolution: '720p', shape: 'vertical' },
            {
              format: 'mp4-h264',
              color: 'preserve',
              resolution: '720p',
              shape: 'square',
              framing: [{ clipId: 'clip-v', path: [{ t: 0.5, x: 0.4 }] }],
            },
          ],
        }),
      );
      expect(result.items.map((item) => !!item.result)).toEqual([true, false, true]);
      expect(repository.createWithRender).toHaveBeenCalledTimes(2);
      const jobs = repository.createWithRender.mock.calls.map(([job]) => job);
      expect(jobs.map((job) => job.settings.shape)).toEqual(['landscape', 'square']);
      expect(jobs.map((job) => job.snapshot.revision)).toEqual([3, 3]);
      expect(jobs[0]!.label).toContain('landscape');
      expect(jobs[1]!.settings.reframe).toMatchObject({ shots: { 'clip-v': [{ t: 0.5, x: 0.4 }] } });
    });

    it('refuses a reused child key whose reviewed batch payload changed', async () => {
      operations.getByRequestKey.mockResolvedValue(
        operation({ projectId: PROJECT, snapshot: { batchDigest: 'original' } }),
      );
      await expect(
        sut.create(
          auth(),
          PROJECT,
          { ...dto, requestKey: 'child' },
          { batch: { requestKey: 'batch', digest: 'changed', revision: 3 } },
        ),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(repository.createWithRender).not.toHaveBeenCalled();
    });

    it.each([{ subtitleMode: 'burn' }, { subtitleMode: 'off' }, { audio: 'stereo' }])(
      'refuses photo-only incompatible settings %j before creating work',
      async (settings) => {
        studio.authorizeRevision.mockResolvedValue(authorized());
        await expect(
          sut.create(auth(), PROJECT, {
            ...dto,
            format: 'sdr-jpeg',
            resolution: 'original',
            ...settings,
          } as StudioExportCreateDto),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(repository.createWithRender).not.toHaveBeenCalled();
        expect(renderWorkers.getSessionCapabilities).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['decoder only', ['h264_cuvid'], ['mp4']],
      ['bare codec name', ['h264'], ['mp4']],
      ['wrong container', ['webcodecs-avc'], ['webm']],
      ['missing container', ['webcodecs-avc'], []],
      ['null container evidence', ['webcodecs-avc'], null],
    ])('refuses %s before creating an export or render job', async (_name, codecs, formats) => {
      studio.authorizeRevision.mockResolvedValue(authorized());
      mockRenderSessions([liveSession({ codecs, formats })]);
      repository.createWithRender.mockResolvedValue({
        operation: operation({ status: MediaOperationStatus.Queued }),
        version: versionRow({ state: StudioExportVersionState.Rendering }),
      });

      await expect(sut.create(auth(), PROJECT, dto)).rejects.toMatchObject({
        response: { code: 'studio_export_unsupported', reason: 'codec-unavailable' },
      });
      expect(repository.createWithRender).not.toHaveBeenCalled();
    });

    it.each(['legacy', 'policy', 'expired', 'changed-capabilities', 'scope'])(
      'refuses unqualified measured session %s before enqueue',
      async (mode) => {
        studio.authorizeRevision.mockResolvedValue(authorized());
        const value = liveSession();
        switch (mode) {
          case 'legacy': {
            value.session.gpuWorkingBudgetEvidence = null;
            break;
          }
          case 'policy': {
            value.worker.gpuWorkingBudgetApproval = null;
            break;
          }
          case 'expired': {
            value.session.gpuWorkingBudgetEvidence!.validUntil = new Date(Date.now() - 1).toISOString();
            break;
          }
          case 'scope': {
            value.worker.kinds = [];
            // No default
            break;
          }
        }
        mockRenderSessions([value]);
        if (mode === 'changed-capabilities')
          renderWorkers.getSessionCapabilities.mockResolvedValue({ codecs: ['webcodecs-avc'], formats: ['mp4'] });
        await expect(sut.create(auth(), PROJECT, dto)).rejects.toMatchObject({
          response: { code: 'studio_export_unsupported', reason: 'no-qualified-worker' },
        });
        expect(repository.createWithRender).not.toHaveBeenCalled();
      },
    );

    it('uses current A to tighten Q and never permits higher/original resolution from a v1 receipt', async () => {
      studio.authorizeRevision.mockResolvedValue(authorized());
      for (const resolution of ['1080p', '1440p', '2160p']) {
        await expect(sut.create(auth(), PROJECT, { ...dto, resolution } as never)).rejects.toMatchObject({
          response: { reason: 'insufficient-memory' },
        });
      }
      await expect(
        sut.create(auth(), PROJECT, { ...dto, format: 'sdr-jpeg', resolution: 'original' } as never),
        // FL-2117: no worker here writes stills at any size, so it is not the size that is refused.
      ).rejects.toMatchObject({ response: { reason: 'codec-unavailable' } });
      const value = liveSession();
      value.worker.gpuMemoryBytes = '1073741824';
      mockRenderSessions([value]);
      await expect(sut.create(auth(), PROJECT, dto)).rejects.toMatchObject({
        response: { reason: 'insufficient-memory' },
      });
      expect(repository.createWithRender).not.toHaveBeenCalled();
    });

    describe('workers the server enrolled (FL-2197)', () => {
      const bundled = { bundled: 'frameleaf-bundled-studio-worker-v1' };
      const desktop = { desktop: 'frameleaf-paired-desktop-v1', deviceId: '11111111-1111-4111-8111-111111111111' };
      const serverSession = (id: string, approval: object, gpuMemoryBytes: number) => {
        const entry = liveSession({ gpuMemoryBytes: String(gpuMemoryBytes) });
        Object.assign(entry.worker, {
          id,
          engineDigest: STUDIO_ENGINE_REVISION,
          gpuWorkingBudgetApproval: approval,
        });
        Object.assign(entry.session, {
          workerId: id,
          engineDigest: STUDIO_ENGINE_REVISION,
          gpuWorkingBudgetEvidence: null,
          lastUsedAt: new Date(),
        });
        return entry;
      };
      const GIB = 1024 ** 3;
      const sourceEpochs = [{ assetId: CLIP, ownerId: OWNER, epoch: '0' }];
      /** A Locked source: the desktop is signed in to another account, so only it is kept away. */
      const lockSource = () =>
        renderWorkers.isLockedFromWorker.mockImplementation((worker, ownerId, assetIds) =>
          Promise.resolve(
            worker.gpuWorkingBudgetApproval === (desktop as never) && ownerId === OWNER && assetIds.includes(CLIP),
          ),
        );

      it.each([MediaOperationDestination.Local, MediaOperationDestination.Lan])(
        'accepts a %s export only a paired desktop can render',
        async (destination) => {
          studio.authorizeRevision.mockResolvedValue(authorized());
          mockRenderSessions([serverSession('bundled', bundled, 2 * GIB), serverSession('desktop', desktop, 4 * GIB)]);
          repository.createWithRender.mockResolvedValue({
            operation: operation({ status: MediaOperationStatus.Queued }),
            version: versionRow({ state: StudioExportVersionState.Rendering }),
          });
          const large = { ...dto, destination, resolution: '1080p' } as never;
          await expect(sut.create(auth(), PROJECT, large)).resolves.toBeDefined();

          mockRenderSessions([serverSession('bundled', bundled, 2 * GIB)]);
          await expect(sut.create(auth(), PROJECT, large)).rejects.toMatchObject({
            response: { code: 'studio_export_unsupported', reason: 'insufficient-memory' },
          });
        },
      );

      it('finds another worker for a failed export only when it can render it', async () => {
        const failed = (resolution: string, overrides = {}) =>
          operation({
            destination: MediaOperationDestination.Local,
            snapshot: { sourceEpochs },
            settings: { format: 'mp4-h264', color: 'preserve', resolution, quality: 'high', audio: 'preserve' },
            ...overrides,
          });
        mockRenderSessions([serverSession('bundled', bundled, 2 * GIB), serverSession('desktop', desktop, 4 * GIB)]);

        await expect(sut.canRenderElsewhere(failed('720p'), ['desktop'])).resolves.toBe(true);
        await expect(sut.canRenderElsewhere(failed('1080p'), ['desktop'])).resolves.toBe(false);
        await expect(sut.canRenderElsewhere(failed('720p'), ['desktop', 'bundled'])).resolves.toBe(false);
        await expect(
          sut.canRenderElsewhere(failed('720p', { destinationDetail: 'desktop' }), ['desktop']),
        ).resolves.toBe(false);
        // From before sources were recorded: who may read them is not known.
        await expect(sut.canRenderElsewhere(failed('720p', { snapshot: {} }), ['desktop'])).resolves.toBe(false);
      });

      it('does not wait for a computer that may not read a Locked source', async () => {
        const failed = operation({
          destination: MediaOperationDestination.Local,
          snapshot: { sourceEpochs },
          settings: { format: 'mp4-h264', color: 'preserve', resolution: '720p', quality: 'high', audio: 'preserve' },
        });
        mockRenderSessions([serverSession('bundled', bundled, 2 * GIB), serverSession('desktop', desktop, 4 * GIB)]);
        await expect(sut.canRenderElsewhere(failed, ['bundled'])).resolves.toBe(true);
        lockSource();
        await expect(sut.canRenderElsewhere(failed, ['bundled'])).resolves.toBe(false);
        await expect(sut.canRenderElsewhere(failed, ['other'])).resolves.toBe(true);
      });

      it('refuses an export of a Locked source that only such a computer could render', async () => {
        const { manifest } = authorized();
        studio.authorizeRevision.mockResolvedValue(authorized({ manifest: { ...manifest, sourceEpochs } }));
        mockRenderSessions([serverSession('desktop', desktop, 4 * GIB)]);
        lockSource();
        await expect(sut.create(auth(), PROJECT, dto)).rejects.toMatchObject({
          response: { code: 'studio_export_unsupported', reason: 'no-qualified-worker' },
        });
        expect(repository.createWithRender).not.toHaveBeenCalled();
      });
    });

    it('refuses split encoder and container evidence before creating any work', async () => {
      studio.authorizeRevision.mockResolvedValue(authorized());
      mockRenderSessions([
        liveSession({ codecs: ['webcodecs-avc'], formats: ['webm'] }),
        liveSession({ codecs: ['libaom-av1'], formats: ['mp4'] }),
      ]);
      repository.createWithRender.mockResolvedValue({
        operation: operation({ status: MediaOperationStatus.Queued }),
        version: versionRow({ state: StudioExportVersionState.Rendering }),
      });

      await expect(sut.create(auth(), PROJECT, dto)).rejects.toMatchObject({
        response: { code: 'studio_export_unsupported', reason: 'codec-unavailable' },
      });
      expect(repository.createWithRender).not.toHaveBeenCalled();
    });

    it('refuses a live session with no persisted output proof even when its codec list names an encoder', async () => {
      studio.authorizeRevision.mockResolvedValue(authorized());
      renderWorkers.getSessionCapabilities.mockResolvedValue(undefined);

      await expect(sut.create(auth(), PROJECT, dto)).rejects.toMatchObject({
        response: { code: 'studio_export_unsupported', reason: 'no-qualified-worker' },
      });
      expect(repository.createWithRender).not.toHaveBeenCalled();
    });

    it('never borrows output proof from a different session with insufficient memory', async () => {
      studio.authorizeRevision.mockResolvedValue(authorized());
      mockRenderSessions([
        liveSession({ codecs: ['webcodecs-avc'], formats: ['webm'] }),
        liveSession({ codecs: ['webcodecs-avc'], formats: ['mp4'], gpuMemoryBytes: String(1024 ** 3) }),
      ]);

      await expect(sut.create(auth(), PROJECT, dto)).rejects.toMatchObject({
        response: { code: 'studio_export_unsupported', reason: 'insufficient-memory' },
      });
      expect(repository.createWithRender).not.toHaveBeenCalled();
    });

    it.each([
      ['webcodecs-avc', 'mp4'],
      ['WEBCODECS-AVC', 'MP4'],
      ['LIBX264', 'MP4'],
    ])('queues an export when one session verified writer %s and container %s', async (codec, container) => {
      studio.authorizeRevision.mockResolvedValue(authorized());
      mockRenderSessions([liveSession({ codecs: [codec], formats: [container] })]);
      repository.createWithRender.mockResolvedValue({
        operation: operation({ status: MediaOperationStatus.Queued }),
        version: versionRow({ state: StudioExportVersionState.Rendering }),
      });

      await expect(sut.create(auth(), PROJECT, dto)).resolves.toMatchObject({
        version: { id: VERSION, state: StudioExportVersionState.Rendering },
        operation: { id: RENDER, status: MediaOperationStatus.Queued },
      });
      expect(repository.createWithRender).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          settings: { format: 'mp4-h264', color: 'preserve', resolution: '720p', quality: 'high', audio: 'preserve' },
        }),
        expect.objectContaining({ projectId: PROJECT, revision: 3 }),
      );
    });

    it.each([
      ['America/Edmonton', { timeZone: 'America/Edmonton' }],
      [' America/Edmonton ', { timeZone: 'America/Edmonton' }],
      ['Not/AZone', {}],
    ])('keeps the time zone %s of the person who asked only when it is one (FL-2511)', async (timeZone, kept) => {
      studio.authorizeRevision.mockResolvedValue(authorized());
      repository.createWithRender.mockResolvedValue({
        operation: operation({ status: MediaOperationStatus.Queued }),
        version: versionRow({ state: StudioExportVersionState.Rendering }),
      });
      await sut.create(auth(), PROJECT, StudioExportCreateDto.schema.parse({ ...(dto as object), timeZone }));
      const { snapshot } = repository.createWithRender.mock.calls[0][0];
      expect('timeZone' in snapshot ? { timeZone: snapshot.timeZone } : {}).toEqual(kept);
    });

    it('validates quality at admission and keeps the chosen preset in both durable records', async () => {
      studio.authorizeRevision.mockResolvedValue(authorized());
      repository.createWithRender.mockResolvedValue({
        operation: operation({ status: MediaOperationStatus.Queued }),
        version: versionRow({ state: StudioExportVersionState.Rendering }),
      });
      for (const quality of ['low', 'medium', 'high', 'ultra'] as const) {
        const request = StudioExportCreateDto.schema.parse({ ...(dto as object), quality });
        await sut.create(auth(), PROJECT, request);
        const [job, version] = repository.createWithRender.mock.calls.at(-1)!;
        expect(job.settings).toEqual(expect.objectContaining({ quality }));
        expect(version.settings).toEqual(job.settings);
      }
      for (const quality of ['lossless', null, 10, {}]) {
        expect(StudioExportCreateDto.schema.safeParse({ ...(dto as object), quality }).success).toBe(false);
      }
    });

    it('validates subtitle modes and preserves explicit choices in both durable records without changing legacy settings', async () => {
      studio.authorizeRevision.mockResolvedValue(authorized());
      repository.createWithRender.mockResolvedValue({
        operation: operation({ status: MediaOperationStatus.Queued }),
        version: versionRow({ state: StudioExportVersionState.Rendering }),
      });
      for (const subtitleMode of ['burn', 'off'] as const) {
        const request = StudioExportCreateDto.schema.parse({ ...(dto as object), subtitleMode });
        await sut.create(auth(), PROJECT, request);
        const [job, version] = repository.createWithRender.mock.calls.at(-1)!;
        expect(job.settings).toEqual(expect.objectContaining({ subtitleMode }));
        expect(version.settings).toEqual(job.settings);
      }
      await sut.create(auth(), PROJECT, dto);
      const [job, version] = repository.createWithRender.mock.calls.at(-1)!;
      expect(job.settings).not.toHaveProperty('subtitleMode');
      expect(version.settings).toEqual(job.settings);
      expect(StudioExportCreateDto.schema.safeParse({ ...(dto as object), subtitleMode: 'sidecar' }).success).toBe(
        true,
      );
      expect(
        StudioExportCreateDto.schema.safeParse({ ...(dto as object), subtitleMode: 'sidecar', subtitleSeal: {} })
          .success,
      ).toBe(false);
      for (const subtitleMode of ['unknown', null, 10, {}]) {
        expect(StudioExportCreateDto.schema.safeParse({ ...(dto as object), subtitleMode }).success).toBe(false);
      }
    });

    it('queues embedded only with exact session proof and binds canonical cues before creating work', async () => {
      const graph = {
        metadata: { fps: 24 },
        timeline: {
          tracks: [{ id: 'c', visible: true }],
          items: [
            {
              id: 'c',
              type: 'text',
              textRole: 'caption',
              captionSource: { type: 'subtitle-import' },
              trackId: 'c',
              from: 0,
              durationInFrames: 48,
              text: 'Caption',
            },
          ],
          transitions: [],
          keyframes: [],
        },
      };
      studio.authorizeRevision.mockResolvedValue(
        authorized({
          revision: { revision: 3, digest: 'a'.repeat(64) },
          envelope: { graph, engineRevision: 'c'.repeat(64) },
          manifest: { complete: true, refusedCount: 0, digest: 'b'.repeat(64), entries: [] },
        }),
      );
      const session = liveSession({ codecs: ['webcodecs-avc', 'mov_text'], formats: ['mp4', 'mp4-h264+mov-text-v1'] });
      renderWorkers.listLiveSessions.mockResolvedValue([session]);
      renderWorkers.getSessionCapabilities.mockResolvedValue(session.capabilities);
      const request = StudioExportCreateDto.schema.parse({ ...dto, resolution: '720p', subtitleMode: 'embedded' });
      repository.createWithRender.mockResolvedValue({ operation: operation(), version: versionRow() });
      await sut.create(auth(), PROJECT, request);
      const [job, version] = repository.createWithRender.mock.calls.at(-1)!;
      expect(job.settings).toMatchObject({
        subtitleMode: 'embedded',
        embeddedSubtitleSeal: { codec: 'mov_text', source: { cueCount: 1 } },
      });
      expect(version.settings).toEqual(job.settings);
      expect((job.snapshot as any).contract.embeddedSubtitles).toEqual((job.settings as any).embeddedSubtitleSeal);
      expect(job.settings).not.toHaveProperty('subtitleSeal');
      repository.createWithRender.mockClear();
      renderWorkers.getSessionCapabilities.mockResolvedValue({ ...session.capabilities, codecs: ['webcodecs-avc'] });
      await expect(sut.create(auth(), PROJECT, request)).rejects.toThrow();
      expect(repository.createWithRender).not.toHaveBeenCalled();
      renderWorkers.getSessionCapabilities.mockResolvedValue(session.capabilities);
      for (const style of [
        { color: '#ff00ff' },
        { styleTemplate: { fontFamily: 'Inter', fontSize: 48, color: '#00ff00' } },
      ]) {
        Object.assign(graph.timeline.items[0], style);
        await expect(sut.create(auth(), PROJECT, request)).rejects.toThrow('without authored styling');
        expect(repository.createWithRender).not.toHaveBeenCalled();
        delete (graph.timeline.items[0] as any).color;
        delete (graph.timeline.items[0] as any).styleTemplate;
      }
      graph.timeline.items[0].text = '<b>Styled caption</b>';
      await expect(sut.create(auth(), PROJECT, request)).rejects.toThrow('An embedded caption track requires');
      expect(repository.createWithRender).not.toHaveBeenCalled();
    });

    describe('FL-105 export matrix', () => {
      /** What the bundled worker advertises after its admission encodes (studio/tools/bundled-worker-formats.mjs). */
      const matrixSession = (
        hdrFormats: string[] = [],
        colorPrecision: { maxBitDepth: number; hdr10: boolean; dolbyVision: boolean } | null = null,
        gpuMemoryBytes = String(2 * 1024 ** 3),
      ) =>
        liveSession({
          gpuMemoryBytes,
          colorPrecision,
          codecs: [
            'webcodecs-avc',
            'aac',
            'libx265',
            'libvpx-vp9',
            'prores_ks',
            'libmp3lame',
            'pcm_s16le',
            'libopus',
            'mov_text',
            'subrip',
            'webvtt',
          ],
          formats: [
            'mp4',
            'mov',
            'mkv',
            'webm',
            'mp3',
            'wav',
            'mp4-h264',
            'mp4-hevc',
            'mov-prores-422',
            'mkv-h264',
            'mkv-vp9',
            'webm-vp9',
            'audio-mp3',
            'audio-wav',
            'srt-sidecar-v2',
            'embedded-text-v2',
            ...hdrFormats,
          ],
        });
      const captionGraph = () => ({
        metadata: { fps: 24 },
        timeline: {
          tracks: [{ id: 'c', visible: true }],
          items: [
            {
              id: 'c',
              type: 'text',
              textRole: 'caption',
              captionSource: { type: 'subtitle-import' },
              trackId: 'c',
              from: 0,
              durationInFrames: 48,
              text: 'Caption',
            },
          ],
          transitions: [],
          keyframes: [],
        },
      });
      const refusalOf = async (request: Record<string, unknown>) => {
        const error = await sut.create(auth(), PROJECT, { ...dto, ...request } as never).catch((error_) => error_);
        expect(error).toBeInstanceOf(ConflictException);
        return (error as ConflictException).getResponse() as { code: string; reason?: string; message: string };
      };

      beforeEach(() => {
        const session = matrixSession();
        renderWorkers.listLiveSessions.mockResolvedValue([session]);
        renderWorkers.getSessionCapabilities.mockResolvedValue(session.capabilities);
        repository.createWithRender.mockResolvedValue({ operation: operation(), version: versionRow() });
      });

      it('queues an advertised combination and explains the others before any job exists', async () => {
        studio.authorizeRevision.mockResolvedValue(authorized());
        for (const format of ['mov-prores-422', 'mkv-vp9', 'webm-vp9', 'mp4-hevc', 'mkv-h264']) {
          await sut.create(auth(), PROJECT, { ...dto, format } as never);
          expect(repository.createWithRender.mock.calls.at(-1)![0].settings).toMatchObject({ format });
        }
        const queued = repository.createWithRender.mock.calls.length;
        // Not advertised by this worker: no writer for the combination.
        expect(await refusalOf({ format: 'mkv-av1' })).toMatchObject({
          code: 'studio_export_unsupported',
          reason: 'codec-unavailable',
        });
        expect(await refusalOf({ format: 'mov-hevc' })).toMatchObject({ reason: 'codec-unavailable' });
        // The 10-bit formats need a worker that verified 10-bit precision.
        expect(await refusalOf({ format: 'prores-422-hq' })).toMatchObject({ reason: 'incompatible-color' });
        expect(repository.createWithRender).toHaveBeenCalledTimes(queued);
      });

      it('refuses an HDR source kept as is unless a worker verified that precision', async () => {
        studio.authorizeRevision.mockResolvedValue(authorized());
        repository.getSourceMediaFacts.mockResolvedValue([
          { ...facts(CLIP), video: { timeBase: 30_000, pixelFormat: 'yuv420p10le', colorTransfer: 18 } },
        ]);
        expect(await refusalOf({ format: 'mkv-vp9' })).toMatchObject({ reason: 'incompatible-color' });
        expect(repository.createWithRender).not.toHaveBeenCalled();
      });

      it('queues HDR10 and HLG masters only on a session that wrote and decoded them back (FL-107)', async () => {
        studio.authorizeRevision.mockResolvedValue(authorized());
        const hlgSources = [
          { ...facts(CLIP), video: { timeBase: 30_000, pixelFormat: 'yuv420p10le', colorTransfer: 18 } },
        ];
        const hlg = { format: 'mp4-hevc-main10', color: 'preserve' };
        const mastering = { primaries: 'bt2020', maxNits: 1000, minNits: 0.005 };
        const hdr10 = { format: 'mp4-hevc-main10', color: 'hdr10', mastering };
        const hdr10Precision = { maxBitDepth: 10, hdr10: true, dolbyVision: false };
        const withEvidence = (formats: string[], colorPrecision = hdr10Precision) => {
          const session = matrixSession(['mp4-hevc-main10', ...formats], colorPrecision);
          renderWorkers.listLiveSessions.mockResolvedValue([session]);
          renderWorkers.getSessionCapabilities.mockResolvedValue(session.capabilities);
        };

        // Ten-bit HDR10 evidence alone does not prove an HLG master.
        withEvidence(['mp4-hevc-main10+pq']);
        repository.getSourceMediaFacts.mockResolvedValue(hlgSources);
        expect(await refusalOf(hlg)).toMatchObject({ code: 'studio_export_unsupported', reason: 'incompatible-color' });
        expect(repository.createWithRender).not.toHaveBeenCalled();

        withEvidence(['mp4-hevc-main10+pq', 'mp4-hevc-main10+hlg']);
        await sut.create(auth(), PROJECT, { ...dto, ...hlg } as never);
        expect(repository.createWithRender.mock.calls.at(-1)![0].snapshot.contract.video).toEqual({
          minBitDepth: 10,
          transfer: 'arib-std-b67',
        });

        repository.getSourceMediaFacts.mockResolvedValue([facts(CLIP)]);
        await sut.create(auth(), PROJECT, { ...dto, ...hdr10 } as never);
        expect(repository.createWithRender.mock.calls.at(-1)![0].snapshot.contract.video).toEqual({
          minBitDepth: 10,
          transfer: 'smpte2084',
          mastering,
        });
        // Without verified HDR10 the same master is refused before any job exists.
        withEvidence(['mp4-hevc-main10+hlg'], { maxBitDepth: 10, hdr10: false, dolbyVision: false });
        const queued = repository.createWithRender.mock.calls.length;
        expect(await refusalOf(hdr10)).toMatchObject({ reason: 'incompatible-color' });
        expect(repository.createWithRender).toHaveBeenCalledTimes(queued);
      });

      it.each([
        ['1080p', { width: 1920, height: 1080 }, true],
        ['2160p', { width: 1920, height: 1080 }, true],
        ['720p', { width: 1920, height: 1080 }, false],
        ['720p', { width: 1080, height: 1920 }, false],
      ])('makes an HDR film at %s of a %o project: %s (FL-2511)', async (resolution, size, accepted) => {
        const graph = clipGraph();
        studio.authorizeRevision.mockResolvedValue(
          authorized({ envelope: { graph: { ...graph, metadata: { ...graph.metadata, ...size } } } }),
        );
        const session = matrixSession(
          ['mp4-hevc-main10', 'mp4-hevc-main10+pq', 'mp4-hevc-main10+hlg'],
          {
            maxBitDepth: 10,
            hdr10: true,
            dolbyVision: false,
          },
          String(8 * 1024 ** 3),
        );
        // The bundled worker, whose session speaks for its memory.
        Object.assign(session.worker, {
          engineDigest: STUDIO_ENGINE_REVISION,
          gpuWorkingBudgetApproval: { bundled: 'frameleaf-bundled-studio-worker-v1' },
        });
        Object.assign(session.session, {
          engineDigest: STUDIO_ENGINE_REVISION,
          gpuWorkingBudgetEvidence: null,
          lastUsedAt: new Date(),
        });
        renderWorkers.listLiveSessions.mockResolvedValue([session]);
        renderWorkers.getSessionCapabilities.mockResolvedValue(session.capabilities);
        const mastering = { primaries: 'bt2020', maxNits: 1000, minNits: 0.005 };
        const hdr10 = { format: 'mp4-hevc-main10', color: 'hdr10', mastering, resolution };
        const kept = { format: 'mp4-hevc-main10', color: 'preserve', resolution };
        const hlg = { ...facts(CLIP), video: { timeBase: 30_000, pixelFormat: 'yuv420p10le', colorTransfer: 18 } };
        for (const [settings, source] of [
          [hdr10, facts(CLIP)],
          [kept, hlg],
        ]) {
          repository.getSourceMediaFacts.mockResolvedValue([source]);
          repository.createWithRender.mockClear();
          if (accepted) {
            await sut.create(auth(), PROJECT, { ...dto, ...settings } as never);
          } else {
            expect(await refusalOf(settings)).toMatchObject({ code: 'studio_export_unsupported', reason: 'hdr-size' });
          }
          expect(repository.createWithRender).toHaveBeenCalledTimes(accepted ? 1 : 0);
        }
        // Standard colour is made smaller as before.
        repository.getSourceMediaFacts.mockResolvedValue([facts(CLIP)]);
        await sut.create(auth(), PROJECT, { ...dto, resolution } as never);
      });

      it('FL-1203: exports the sound of a file imported into the project, which the library knows nothing of', async () => {
        const SONG = '0195e2a0-0000-4000-8000-000000000031';
        const song = { id: 'song', type: 'audio', trackId: 'a1', mediaId: SONG, from: 0, durationInFrames: 300 };
        studio.authorizeRevision.mockResolvedValue(
          authorized({
            envelope: { graph: clipGraph({ items: [song] }) },
            manifest: {
              complete: true,
              refusedCount: 0,
              digest: 'm',
              entries: [
                entry({
                  key: `project-import:${SONG}`,
                  kind: StudioResourceKind.ProjectImport,
                  id: SONG,
                  path: '/data/studio/song.mp3',
                  sourceAccess: 'project',
                }),
              ],
            },
          }),
        );
        repository.getSourceMediaFacts.mockResolvedValue([]);
        media.probe.mockResolvedValue({
          videoStreams: [],
          audioStreams: [{ index: 0, codecName: 'mp3', channels: 2, channelLayout: 'stereo', sampleRate: 44_100 }],
        });
        await sut.create(auth(), PROJECT, { ...dto, format: 'audio-mp3' } as never);
        expect(media.probe).toHaveBeenCalledWith('/data/studio/song.mp3');
        const [job] = repository.createWithRender.mock.calls.at(-1)!;
        expect((job.snapshot as any).contract.audio).toEqual({
          policy: 'preserve',
          channels: 2,
          channelLayout: 'stereo',
          sampleRate: 48_000,
        });
      });

      it('explains a sound-only export the project cannot fill before queueing it', async () => {
        studio.authorizeRevision.mockResolvedValue(authorized());
        repository.getSourceMediaFacts.mockResolvedValue([facts(CLIP, { audio: null })]);
        expect(await refusalOf({ format: 'audio-wav' })).toMatchObject({
          code: 'studio_export_audio_unsupported',
          message: expect.stringContaining('no sound'),
        });
        repository.getSourceMediaFacts.mockResolvedValue([
          facts(CLIP, { audio: { codecName: 'aac', channels: 6, channelLayout: '5.1', sampleRate: 48_000 } }),
        ]);
        expect(await refusalOf({ format: 'audio-mp3' })).toMatchObject({
          message: expect.stringContaining('MP3 holds at most two channels'),
        });
        expect(repository.createWithRender).not.toHaveBeenCalled();
        await sut.create(auth(), PROJECT, { ...dto, format: 'audio-mp3', audio: 'stereo' } as never);
        await sut.create(auth(), PROJECT, { ...dto, format: 'audio-wav' } as never);
        const [job] = repository.createWithRender.mock.calls.at(-1)!;
        expect((job.snapshot as any).contract).toMatchObject({
          video: { transfer: null },
          audio: { channels: 6, sampleRate: 48_000 },
        });
        await expect(
          sut.create(auth(), PROJECT, { ...dto, format: 'audio-wav', subtitleMode: 'burn' } as never),
        ).rejects.toBeInstanceOf(BadRequestException);
        await expect(
          sut.create(auth(), PROJECT, { ...dto, format: 'audio-wav', color: 'hdr10' } as never),
        ).rejects.toBeInstanceOf(BadRequestException);
      });

      it('pairs captions with any SDR video format, bound to the sealing engine', async () => {
        studio.authorizeRevision.mockResolvedValue(
          authorized({
            revision: { revision: 3, digest: 'a'.repeat(64) },
            // A saved project names its engine by the pinned 40-hex commit.
            envelope: { graph: captionGraph(), engineRevision: 'c'.repeat(40) },
            manifest: { complete: true, refusedCount: 0, digest: 'b'.repeat(64), entries: [] },
          }),
        );
        await sut.create(auth(), PROJECT, { ...dto, format: 'mkv-h264', subtitleMode: 'sidecar' } as never);
        let [job] = repository.createWithRender.mock.calls.at(-1)!;
        expect(job.settings).toMatchObject({ subtitleMode: 'sidecar', subtitleSeal: { codec: 'srt', cueCount: 1 } });
        expect((job.snapshot as any).engineDigest).toBe('c'.repeat(40));

        for (const [format, container, codec] of [
          ['webm-vp9', 'webm', 'webvtt'],
          ['mkv-vp9', 'mkv', 'subrip'],
          ['mp4-hevc', 'mp4', 'mov_text'],
        ]) {
          await sut.create(auth(), PROJECT, { ...dto, format, subtitleMode: 'embedded' } as never);
          [job] = repository.createWithRender.mock.calls.at(-1)!;
          expect(job.settings).toMatchObject({ embeddedSubtitleSeal: { container, codec, source: { cueCount: 1 } } });
          expect((job.snapshot as any).contract.embeddedSubtitles).toEqual((job.settings as any).embeddedSubtitleSeal);
          expect((job.snapshot as any).engineDigest).toBe('c'.repeat(40));
        }
        const queued = repository.createWithRender.mock.calls.length;
        await expect(
          sut.create(auth(), PROJECT, { ...dto, format: 'webm-av1', subtitleMode: 'sidecar' } as never),
        ).rejects.toThrow();
        await expect(
          sut.create(auth(), PROJECT, { ...dto, format: 'audio-wav', subtitleMode: 'embedded' } as never),
        ).rejects.toThrow();
        expect(repository.createWithRender).toHaveBeenCalledTimes(queued);
      });
    });

    it('refuses a reviewer an export before resolving any source for them (FL-280)', async () => {
      studio.requireOwnedProject.mockRejectedValue(
        new ForbiddenException('Only the owner can export a Studio project'),
      );
      await expect(sut.create(auth(), PROJECT, dto)).rejects.toBeInstanceOf(ForbiddenException);
      expect(studio.authorizeRevision).not.toHaveBeenCalled();
    });

    it('renders only at home: a Frameleaf Cloud destination is refused before anything is resolved', async () => {
      await expect(
        sut.create(auth(), PROJECT, {
          ...(dto as object),
          destination: MediaOperationDestination.FrameleafCloud,
          cloudConsent: true,
        } as never),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(studio.authorizeRevision).not.toHaveBeenCalled();
      expect(repository.createWithRender).not.toHaveBeenCalled();
    });

    it.each([
      [[], {}, 'no-qualified-worker'],
      [[liveSession({ gpuMemoryBytes: String(1024 ** 3) })], {}, 'insufficient-memory'],
      [[liveSession({ codecs: ['h264_nvenc'] })], { format: 'prores-422-hq' }, 'codec-unavailable'],
      [[liveSession()], { format: 'mp4-hevc-main10', color: 'hdr10' }, 'incompatible-color'],
      [[liveSession({ destination: MediaOperationDestination.Local })], {}, 'no-qualified-worker'],
      [[liveSession({ conformanceReportedAt: new Date(Date.now() - 48 * 60 * 60 * 1000) })], {}, 'no-qualified-worker'],
    ])(
      'refuses an export no qualified render session verified, with an actionable reason (FL-42) %#',
      async (sessions, settings, reason) => {
        studio.authorizeRevision.mockResolvedValue(authorized());
        mockRenderSessions(sessions);

        const error = await sut
          .create(auth(), PROJECT, { ...(dto as object), ...settings } as never)
          .catch((error_: unknown) => error_);

        expect(error).toBeInstanceOf(ConflictException);
        expect((error as ConflictException).getResponse()).toMatchObject({ code: 'studio_export_unsupported', reason });
        expect(repository.createWithRender).not.toHaveBeenCalled();
      },
    );

    it('queues an HDR10 export only on a session that verified 10-bit HDR10 and a HEVC encoder (FL-42)', async () => {
      studio.authorizeRevision.mockResolvedValue(authorized());
      mockRenderSessions([
        liveSession({
          codecs: ['hevc_nvenc', 'h264_nvenc'],
          colorPrecision: { maxBitDepth: 10, hdr10: true, dolbyVision: false },
        }),
      ]);
      repository.createWithRender.mockRejectedValue(new Error('created'));

      await expect(
        sut.create(auth(), PROJECT, {
          ...(dto as object),
          format: 'mp4-hevc-main10',
          color: 'hdr10',
          mastering: { primaries: 'bt2020', maxNits: 1000, minNits: 0.005 },
        } as never),
      ).rejects.toThrow('created');
    });

    it('refuses anybody but the owner', async () => {
      studio.authorizeRevision.mockResolvedValue(authorized({ access: 'reviewer' }));
      await expect(sut.create(auth(), PROJECT, dto)).rejects.toBeInstanceOf(ForbiddenException);
      expect(repository.createWithRender).not.toHaveBeenCalled();
    });

    it('refuses a stale revision and a manifest with a refused source', async () => {
      studio.authorizeRevision.mockResolvedValue(authorized());
      await expect(
        sut.create(auth(), PROJECT, { ...(dto as object), expectedRevision: 2 } as never),
      ).rejects.toBeInstanceOf(ConflictException);
      studio.authorizeRevision.mockResolvedValue(
        authorized({ manifest: { complete: false, refusedCount: 1, digest: 'm', entries: [] } }),
      );
      await expect(sut.create(auth(), PROJECT, dto)).rejects.toBeInstanceOf(ConflictException);
      expect(repository.createWithRender).not.toHaveBeenCalled();
    });

    it('refuses Dolby Vision output while no worker is qualified with the approved Dolby tools (FL-86, FL-145)', async () => {
      studio.authorizeRevision.mockResolvedValue(authorized());
      const dolby = { ...(dto as object), color: 'dolby-vision' } as never;
      await expect(sut.create(auth(), PROJECT, dolby)).rejects.toMatchObject({
        response: expect.objectContaining({ code: 'studio_export_dolby_unqualified', resource: 'tool:dolby-portal' }),
      });
      expect(studio.authorizeRevision).not.toHaveBeenCalled();
      expect(repository.createWithRender).not.toHaveBeenCalled();
    });

    it('hides a Locked export on request-key replay after the session locks', async () => {
      const version = versionRow({ privacy: { lockReason: AssetLockReason.Marked } });
      operations.getByRequestKey.mockResolvedValue(operation());
      repository.getByRenderOperation.mockResolvedValue(version);
      repository.getForOwner.mockResolvedValue(version);
      const replay = { ...(dto as object), requestKey: 'export-request' } as never;
      await expect(sut.create(elevated(), PROJECT, replay)).resolves.toHaveProperty('version.id', VERSION);
      await expect(sut.create(auth(), PROJECT, replay)).rejects.toBeInstanceOf(NotFoundException);
      expect(repository.createWithRender).not.toHaveBeenCalled();
    });

    it('queues a render bound to the stored revision, with no graph in the job', async () => {
      studio.authorizeRevision.mockResolvedValue(authorized());
      repository.createWithRender.mockResolvedValue({
        operation: operation({ status: MediaOperationStatus.Queued }),
        version: versionRow({ state: StudioExportVersionState.Rendering }),
      });

      await sut.create(auth(), PROJECT, dto);

      const [job, version] = repository.createWithRender.mock.calls[0];
      expect(job).toEqual(
        expect.objectContaining({
          kind: MediaOperationKind.StudioExport,
          resultAssetId: null,
          snapshot: expect.objectContaining({ studio: { stored: true, revision: 3, cloudConsent: false } }),
        }),
      );
      expect(job.snapshot.studio).not.toHaveProperty('graph');
      expect(version).toEqual(expect.objectContaining({ ownerId: OWNER, projectId: PROJECT, revision: 3 }));
    });

    describe('vertical and square exports (FL-563)', () => {
      const shapedGraph = () => {
        const graph = clipGraph();
        return {
          ...graph,
          metadata: { ...graph.metadata, width: 1920, height: 1080 },
          timeline: {
            ...graph.timeline,
            items: graph.timeline.items.map((item) =>
              item.type === 'video' ? { ...item, sourceWidth: 1920, sourceHeight: 1080 } : item,
            ),
          },
        };
      };
      const shapedDto = {
        ...dto,
        shape: 'vertical',
        framing: [
          {
            clipId: 'clip-v',
            path: [
              { t: 0, x: 0.05 },
              { t: 1, x: 0.6 },
            ],
          },
        ],
      } as StudioExportCreateDto;

      beforeEach(() => {
        studio.authorizeRevision.mockResolvedValue(authorized({ envelope: { graph: shapedGraph() } }));
        repository.createWithRender.mockResolvedValue({
          operation: operation({ status: MediaOperationStatus.Queued }),
          version: versionRow({ state: StudioExportVersionState.Rendering }),
        });
      });

      it('seals the shape and each shot’s framing as export settings, never an edit of the project', async () => {
        mockRenderSessions([liveSession({ formats: ['mp4', 'reframe-v1'] })]);
        await sut.create(auth(), PROJECT, shapedDto);
        const [job, version] = repository.createWithRender.mock.calls[0];
        const reframe = {
          version: 1,
          shape: 'vertical',
          output: { width: 720, height: 1280 },
          // the crop never leaves the frame: 0.05 is pulled in to half a crop from the edge
          shots: {
            'clip-v': [
              { t: 0, x: 0.1582 },
              { t: 1, x: 0.6 },
            ],
          },
        };
        expect(job.settings).toMatchObject({ shape: 'vertical', reframe });
        expect(version.settings).toMatchObject({ shape: 'vertical', reframe });
        expect(job.snapshot.studio).not.toHaveProperty('graph');
      });

      it('shows the shape on the version but keeps the crop paths with the render', async () => {
        mockRenderSessions([liveSession({ formats: ['mp4', 'reframe-v1'] })]);
        await sut.create(auth(), PROJECT, shapedDto);
        const settings = repository.createWithRender.mock.calls[0][1].settings;
        repository.createWithRender.mockResolvedValue({
          operation: operation({ status: MediaOperationStatus.Queued }),
          version: versionRow({ state: StudioExportVersionState.Rendering, settings }),
        });
        const { version } = await sut.create(auth(), PROJECT, shapedDto);
        expect(version.settings).toMatchObject({ shape: 'vertical' });
        expect(version.settings).not.toHaveProperty('reframe');
      });

      it('keeps landscape out of the legacy response enum without changing its render settings', async () => {
        mockRenderSessions([liveSession({ formats: ['mp4', 'reframe-v1', 'reframe-landscape-v1'] })]);
        repository.createWithRender.mockImplementation((job, version) => ({
          operation: operation(),
          version: versionRow({ ...version, state: StudioExportVersionState.Rendering }),
        }));
        const { version } = await sut.create(auth(), PROJECT, { ...shapedDto, shape: 'landscape' });
        expect(version.settings.deliveryShape).toBe('landscape');
        expect(version.settings).not.toHaveProperty('shape');
        expect(version.settings).not.toHaveProperty('reframe');
        expect(repository.createWithRender.mock.calls[0][0].settings.shape).toBe('landscape');
      });

      it('is offered only to a render worker that reframes', async () => {
        mockRenderSessions([liveSession({ formats: ['mp4'] })]);
        await expect(sut.create(auth(), PROJECT, shapedDto)).rejects.toMatchObject({
          response: { code: 'studio_export_unsupported', reason: 'codec-unavailable' },
        });
        expect(repository.createWithRender).not.toHaveBeenCalled();
      });

      it.each([
        ['a 10-bit format', { format: 'mp4-hevc-main10' }],
        ['a still', { format: 'sdr-jpeg', resolution: 'original' }],
        ['sound alone', { format: 'audio-mp3' }],
        ['HDR10 colour', { color: 'hdr10' }],
        ['the original resolution', { resolution: 'original' }],
        [
          'a path out of order',
          {
            framing: [
              {
                clipId: 'clip-v',
                path: [
                  { t: 0.6, x: 0.5 },
                  { t: 0.2, x: 0.5 },
                ],
              },
            ],
          },
        ],
        ['a framing without a shape', { shape: 'original' }],
      ])('refuses %s before creating any work', async (_name, patch) => {
        mockRenderSessions([liveSession({ formats: ['mp4', 'reframe-v1'] })]);
        await expect(sut.create(auth(), PROJECT, { ...shapedDto, ...patch } as never)).rejects.toBeInstanceOf(
          BadRequestException,
        );
        expect(repository.createWithRender).not.toHaveBeenCalled();
      });
    });

    it('keeps Smooth motion out of the render: it rides along as its own job for after publication (FL-162)', async () => {
      studio.authorizeRevision.mockResolvedValue(authorized());
      repository.createWithRender.mockResolvedValue({
        operation: operation({ status: MediaOperationStatus.Queued }),
        version: versionRow({ state: StudioExportVersionState.Rendering }),
      });

      await sut.create(auth(), PROJECT, {
        ...(dto as object),
        smoothMotion: { factor: 4, destinationId: SMOOTH_DESTINATION },
      } as never);

      const [job] = repository.createWithRender.mock.calls[0];
      // the render itself stays on the home network destination it was asked for
      expect(job.destination).toBe(MediaOperationDestination.Lan);
      expect(job.snapshot.smoothMotion).toEqual({ factor: 4, destinationId: SMOOTH_DESTINATION });
      expect(job.settings).not.toHaveProperty('smoothMotion');
    });

    it('keeps the Smooth motion model chosen in the dialog with the export (FL-162)', async () => {
      studio.authorizeRevision.mockResolvedValue(authorized());
      repository.createWithRender.mockResolvedValue({
        operation: operation({ status: MediaOperationStatus.Queued }),
        version: versionRow({ state: StudioExportVersionState.Rendering }),
      });

      await sut.create(auth(), PROJECT, {
        ...(dto as object),
        smoothMotion: { factor: 4, destinationId: SMOOTH_DESTINATION, model: 'rife-4.25' },
      } as never);

      const [job] = repository.createWithRender.mock.calls[0];
      expect(job.snapshot.smoothMotion).toEqual({ factor: 4, destinationId: SMOOTH_DESTINATION, model: 'rife-4.25' });
    });

    it('refuses Smooth motion on a destination that does not run it, before anything is queued', async () => {
      studio.authorizeRevision.mockResolvedValue(authorized());
      for (const destinationId of [LIBRARY_ONLY_DESTINATION, '0199aaaa-bbbb-4ccc-8ddd-eeeeffff00ff']) {
        await expect(
          sut.create(auth(), PROJECT, { ...(dto as object), smoothMotion: { factor: 2, destinationId } } as never),
        ).rejects.toBeInstanceOf(BadRequestException);
      }
      expect(repository.createWithRender).not.toHaveBeenCalled();
    });

    it('keeps the result with its project when asked, for a render the owner saves to the library later (FL-194)', async () => {
      studio.authorizeRevision.mockResolvedValue(authorized());
      repository.createWithRender.mockResolvedValue({
        operation: operation({ status: MediaOperationStatus.Queued }),
        version: versionRow({ state: StudioExportVersionState.Rendering }),
      });

      await sut.create(auth(), PROJECT, dto, { retainInProject: true });
      expect(repository.createWithRender.mock.calls[0][0].snapshot).toEqual(
        expect.objectContaining({ retain: 'project' }),
      );

      await sut.create(auth(), PROJECT, dto);
      expect(repository.createWithRender.mock.calls[1][0].snapshot).not.toHaveProperty('retain');
    });
  });

  describe('declared timing and output contract (FL-93, FL-102)', () => {
    const authorizedWith = (graph: unknown, entries = [entry()]) => ({
      project: { id: PROJECT, name: 'Lake trip' },
      access: 'owner',
      revision: { id: 'rev-row', revision: 3, digest: 'digest-3' },
      envelope: { graph },
      manifest: { complete: true, refusedCount: 0, digest: 'm', entries },
    });
    const dto = {
      destination: MediaOperationDestination.Lan,
      format: 'mp4-h264',
      color: 'preserve',
      resolution: '720p',
    };
    const snapshotOf = async (graph: unknown, overrides: Record<string, unknown> = {}, entries = [entry()]) => {
      studio.authorizeRevision.mockResolvedValue(authorizedWith(graph, entries));
      repository.createWithRender.mockResolvedValue({
        operation: operation({ status: MediaOperationStatus.Queued }),
        version: versionRow({ state: StudioExportVersionState.Rendering }),
      });
      await sut.create(auth(), PROJECT, { ...dto, ...overrides } as never);
      const [job, version] = repository.createWithRender.mock.calls.at(-1)!;
      return { snapshot: job.snapshot, version };
    };

    it('binds frame ranges to the stored graph and refuses invalid bounds and timestamp passthrough before jobs', async () => {
      const graph = clipGraph({
        items: [{ id: 'still', type: 'image', mediaId: CLIP, from: 0, durationInFrames: 30 }],
      });
      const range = { inPoint: 5, outPoint: 7 };
      const parsed = StudioExportCreateDto.schema.parse({ ...dto, range });
      const { snapshot, version } = await snapshotOf(graph, parsed);
      expect(version.settings.range).toEqual(range);
      expect(snapshot.contract.range).toEqual({ ...range, cadence: '30000/1001' });
      expect(snapshot.studio).not.toHaveProperty('graph');
      repository.createWithRender.mockClear();
      for (const invalid of [
        { inPoint: 2, outPoint: 2 },
        { inPoint: 0.5, outPoint: 2 },
        null,
        { inPoint: 1, outPoint: 2, extra: true },
      ]) {
        expect(StudioExportCreateDto.schema.safeParse({ ...dto, range: invalid }).success).toBe(false);
      }
      await expect(snapshotOf(graph, { range: { inPoint: 0, outPoint: 31 } })).rejects.toThrow('exceeds');
      repository.getSourceMediaFacts.mockResolvedValue([facts(CLIP)]);
      await expect(snapshotOf(clipGraph(), { range })).rejects.toThrow('timestamp passthrough');
      expect(repository.createWithRender).not.toHaveBeenCalled();
    });

    it('keeps the presentation timestamps of one variable-rate source the edit does not retime', async () => {
      repository.getSourceMediaFacts.mockResolvedValue([facts(CLIP, { ownDuration: [1001, 1502], startPts: 2002 })]);
      const { snapshot } = await snapshotOf(clipGraph());
      expect(snapshot.timing).toEqual({
        cadence: '30000/1001',
        decision: expect.objectContaining({ mode: 'passthrough', cadence: null }),
        timeBase: '1/30000',
        sources: [
          {
            key: `library-asset:${CLIP}`,
            assetId: CLIP,
            timeBase: '1/30000',
            originTicks: 2002,
            cadence: null,
            variableFrameRate: true,
            trackTimescale: 30_000,
            audio: { sampleRate: 48_000, channels: 2, channelLayout: 'stereo' },
          },
        ],
      });
    });

    it('records a conversion onto the declared cadence for a composition, with one tick per frame', async () => {
      repository.getSourceMediaFacts.mockResolvedValue([
        facts(CLIP),
        {
          ...facts(SHARED_CLIP, { ownDuration: [1, 1] }),
          video: { timeBase: 25, pixelFormat: 'yuv420p', colorTransfer: 1 },
        },
      ]);
      const graph = clipGraph({
        items: [
          { id: 'a', type: 'video', trackId: 'v1', mediaId: CLIP, from: 0, durationInFrames: 30 },
          { id: 'b', type: 'video', trackId: 'v1', mediaId: SHARED_CLIP, from: 30, durationInFrames: 30 },
        ],
      });
      const entries = [entry(), entry({ key: `library-asset:${SHARED_CLIP}`, id: SHARED_CLIP })];
      const { snapshot } = await snapshotOf(graph, {}, entries);
      expect(snapshot.timing.decision).toEqual(
        expect.objectContaining({
          mode: 'convert',
          cadence: '30000/1001',
          reason: expect.stringContaining('2 sources'),
        }),
      );
      expect(snapshot.timing.timeBase).toBe('1001/30000');
      expect(snapshot.timing.sources.map((source: { cadence: string }) => source.cadence)).toEqual([
        '30000/1001',
        '25/1',
      ]);
    });

    it('records a retimed single source as a conversion even at its own cadence', async () => {
      repository.getSourceMediaFacts.mockResolvedValue([facts(CLIP)]);
      const graph = clipGraph({
        items: [{ id: 'a', type: 'video', trackId: 'v1', mediaId: CLIP, from: 0, durationInFrames: 150, speed: 2 }],
      });
      const { snapshot } = await snapshotOf(graph);
      expect(snapshot.timing.decision).toEqual(
        expect.objectContaining({ mode: 'convert', cadence: '30000/1001', reason: expect.stringContaining('retimes') }),
      );
    });

    it('refuses a project whose frame rate has no exact reading, and a source never scanned', async () => {
      repository.getSourceMediaFacts.mockResolvedValue([facts(CLIP)]);
      studio.authorizeRevision.mockResolvedValue(authorizedWith({ ...clipGraph(), metadata: { fps: 27.3 } }));
      await expect(sut.create(auth(), PROJECT, dto as never)).rejects.toMatchObject({
        response: expect.objectContaining({ code: 'studio_export_timing_unknown' }),
      });

      repository.getSourceMediaFacts.mockResolvedValue([{ ...facts(CLIP), packets: null }]);
      studio.authorizeRevision.mockResolvedValue(authorizedWith(clipGraph()));
      await expect(sut.create(auth(), PROJECT, dto as never)).rejects.toMatchObject({
        response: expect.objectContaining({ code: 'studio_export_timing_unknown' }),
      });
      expect(repository.createWithRender).not.toHaveBeenCalled();
    });

    it('refuses a 10-bit format for an SDR picture unless a worker writes one, not only HDR masters (FL-674)', async () => {
      repository.getSourceMediaFacts.mockResolvedValue([facts(CLIP)]);
      const precision = { maxBitDepth: 10, hdr10: true, dolbyVision: false };
      // The bundled worker: Main10 proven only as HDR10 and HLG masters.
      mockRenderSessions([
        liveSession({
          codecs: ['hevc_nvenc', 'h264_nvenc'],
          formats: ['mp4', 'mp4-hevc-main10', 'mp4-hevc-main10+pq', 'mp4-hevc-main10+hlg'],
          colorPrecision: precision,
        }),
      ]);
      await expect(snapshotOf(clipGraph(), { format: 'mp4-hevc-main10' })).rejects.toMatchObject({
        response: { code: 'studio_export_unsupported', reason: 'incompatible-color' },
      });
      expect(repository.createWithRender).not.toHaveBeenCalled();
      // The same worker still takes the 8-bit format for that project.
      await expect(snapshotOf(clipGraph(), { format: 'mp4-h264' })).resolves.toBeDefined();

      mockRenderSessions([
        liveSession({
          codecs: ['hevc_nvenc', 'h264_nvenc'],
          formats: ['mp4', SDR_TEN_BIT_PROFILE],
          colorPrecision: precision,
        }),
      ]);
      await expect(snapshotOf(clipGraph(), { format: 'mp4-hevc-main10' })).resolves.toBeDefined();
    });

    it('refuses an empty timeline before a job is queued (FL-677)', async () => {
      const empty = { ...clipGraph(), timeline: { ...clipGraph().timeline, items: [] } };
      await expect(snapshotOf(empty, { format: 'mp4-h264' }, [])).rejects.toMatchObject({
        response: { code: 'studio_export_empty' },
      });
      expect(repository.createWithRender).not.toHaveBeenCalled();
    });

    it('refuses a new project that has no timeline yet (FL-2117)', async () => {
      const { timeline: _, ...untouched } = clipGraph();
      await expect(snapshotOf(untouched, { format: 'mp4-h264' }, [])).rejects.toMatchObject({
        response: { code: 'studio_export_empty' },
      });
      expect(repository.createWithRender).not.toHaveBeenCalled();
    });

    it('refuses a main timeline with nothing placed, even when an unplaced nested sequence holds items (FL-677)', async () => {
      const graph = clipGraph();
      const nestedOnly = {
        ...graph,
        timeline: { ...graph.timeline, items: [], compositions: [{ id: 'unused', items: graph.timeline.items }] },
      };
      await expect(snapshotOf(nestedOnly, { format: 'mp4-h264' })).rejects.toMatchObject({
        response: { code: 'studio_export_empty' },
      });
      expect(repository.createWithRender).not.toHaveBeenCalled();
    });

    it('promises the widest source layout, or a stereo downmix only when asked for', async () => {
      const surround = { codecName: 'eac3', channels: 6, channelLayout: '5.1(side)', sampleRate: 48_000 };
      repository.getSourceMediaFacts.mockResolvedValue([facts(CLIP, { audio: surround })]);
      mockRenderSessions([
        liveSession({
          codecs: ['hevc_nvenc', 'h264_nvenc'],
          // FL-674: this worker writes Main10 for an SDR picture.
          formats: ['mp4', SDR_TEN_BIT_PROFILE],
          colorPrecision: { maxBitDepth: 10, hdr10: false, dolbyVision: false },
        }),
      ]);

      const preserved = await snapshotOf(clipGraph(), { format: 'mp4-hevc-main10' });
      expect(preserved.snapshot.contract).toEqual({
        video: { minBitDepth: 10, transfer: null },
        audio: { policy: 'preserve', channels: 6, channelLayout: '5.1(side)', sampleRate: 48_000 },
      });
      expect(preserved.version.settings).toEqual(expect.objectContaining({ audio: 'preserve' }));

      const stereo = await snapshotOf(clipGraph(), { audio: 'stereo' });
      expect(stereo.snapshot.contract.audio).toEqual({
        policy: 'stereo',
        channels: 2,
        channelLayout: 'stereo',
        sampleRate: 48_000,
      });
    });

    it('promises no audio when every audio clip is muted, and 10-bit PQ for HDR10', async () => {
      repository.getSourceMediaFacts.mockResolvedValue([facts(CLIP)]);
      mockRenderSessions([
        liveSession({ codecs: ['hevc_nvenc'], colorPrecision: { maxBitDepth: 10, hdr10: true, dolbyVision: false } }),
      ]);
      const graph = clipGraph({
        items: [
          { id: 'v', type: 'video', trackId: 'v1', mediaId: CLIP, from: 0, durationInFrames: 30 },
          { id: 'a', type: 'audio', trackId: 'a1', mediaId: CLIP, from: 0, durationInFrames: 30, muted: true },
        ],
      });
      const mastering = { primaries: 'bt2020', maxNits: 1000, minNits: 0.005 };
      const { snapshot, version } = await snapshotOf(graph, { format: 'mp4-hevc-main10', color: 'hdr10', mastering });
      expect(snapshot.contract).toEqual({ video: { minBitDepth: 10, transfer: 'smpte2084', mastering }, audio: null });
      expect(version.settings).toMatchObject({ mastering });
      mastering.maxNits = 4000;
      expect(version.settings.mastering.maxNits).toBe(1000);
      expect(snapshot.contract.video.mastering.maxNits).toBe(1000);
    });

    it('refuses PQ submission with unknown mastering instead of guessing a display (FL-107)', async () => {
      mockRenderSessions([
        liveSession({ codecs: ['hevc_nvenc'], colorPrecision: { maxBitDepth: 10, hdr10: true, dolbyVision: false } }),
      ]);
      await expect(snapshotOf(clipGraph(), { format: 'mp4-hevc-main10', color: 'hdr10' })).rejects.toMatchObject({
        response: { code: 'studio_export_mastering_unknown' },
      });
      expect(repository.createWithRender).not.toHaveBeenCalled();
    });
  });

  describe('render contract', () => {
    it('binds transport bytes to the recorded revision and source checksums', async () => {
      repository.getByRenderOperation.mockResolvedValue(versionRow());
      await expect(sut.verifyRenderSources(operation({ revisionId: 'digest-3' }), [entry()])).resolves.toBeUndefined();
      await expect(
        sut.verifyRenderSources(operation({ revisionId: 'digest-3' }), [entry({ checksum: 'changed' })]),
      ).rejects.toThrow('changed');
      await expect(sut.verifyRenderSources(operation({ revisionId: 'other' }), [entry()])).rejects.toBeInstanceOf(
        BadRequestException,
      );
      repository.getByRenderOperation.mockResolvedValue(undefined);
      await expect(sut.verifyRenderSources(operation({ revisionId: 'digest-3' }), [entry()])).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('pushes render progress to native apps, throttled to 5% or 10 seconds, and ends it on failure', async () => {
      vi.useFakeTimers({ now: new Date('2026-10-09T12:00:00.000Z') });
      try {
        const version = versionRow({ state: StudioExportVersionState.Rendering });
        repository.getByRenderOperation.mockResolvedValue(version);
        const job = operation({ status: MediaOperationStatus.Rendering });
        const pushes = () =>
          events.emit.mock.calls
            .filter(([name]) => name === 'PushNotify')
            .map(([, notice]) => [notice.type, notice.render?.state, notice.render?.progress]);

        await sut.onRenderProgress(job, 0, true);
        await sut.onRenderProgress(job, 0.03);
        await sut.onRenderProgress(job, 0.06);
        await sut.onRenderProgress(job, 0.08);
        vi.advanceTimersByTime(10_000);
        await sut.onRenderProgress(job, 0.08);
        await sut.onRenderProgress(job, 0.09);
        expect(pushes()).toEqual([
          ['render-progress', 'started', 0],
          ['render-progress', 'running', 0.06],
          ['render-progress', 'running', 0.08],
        ]);
        expect(events.emit.mock.calls[0][1]).toMatchObject({
          userIds: [version.ownerId],
          background: true,
          data: {
            kind: 'render',
            state: 'started',
            progress: 0,
            job: job.id,
            jobType: 'media-operation',
            jobActions: 'pause,cancel',
          },
          render: { job: job.id, state: 'started', progress: 0 },
        });

        events.emit.mockClear();
        await sut.onRenderFailed(job, { errorCode: 'render_failed', error: 'boom' });
        expect(events.emit).toHaveBeenCalledWith(
          'PushNotify',
          expect.objectContaining({
            type: 'render-finished',
            data: expect.objectContaining({ status: 'failed', jobActions: '' }),
          }),
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('announces cancellation once on entry and acknowledgement, clearing progress throttle', async () => {
      const version = versionRow({ state: StudioExportVersionState.Rendering });
      repository.getByRenderOperation.mockResolvedValue(version);
      repository.cancel.mockResolvedValue(version);
      const render = operation({ status: MediaOperationStatus.Rendering });
      await sut.onRenderProgress(render, 0.5);
      events.emit.mockClear();
      await sut.cancelVersion(version, 'cancelled', 'Cancelled');
      repository.cancel.mockResolvedValue(undefined);
      await sut.onRenderCancelAcknowledged(render, 'worker-1', true);
      const notices = events.emit.mock.calls.filter(([name]) => name === 'PushNotify').map(([, value]) => value);
      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatchObject({
        type: PushEventType.RenderProgress,
        background: true,
        render: { job: render.id, state: 'cancelled', progress: 0 },
        data: { status: 'cancelled', versionId: version.id, jobActions: '' },
      });
      expect(repository.acknowledgeRemoteCancel).toHaveBeenCalledWith(render.id, 'worker-1');
      expect(sut['renderProgressSent'].has(render.id)).toBe(false);
      repository.getByRenderOperation.mockResolvedValue(versionRow({ state: StudioExportVersionState.Cancelled }));
      events.emit.mockClear();
      await sut.onRenderProgress(render, 0.01);
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('announces a running cancellation acknowledgement without a prior entry', async () => {
      const version = versionRow({ state: StudioExportVersionState.Rendering });
      repository.getByRenderOperation.mockResolvedValue(version);
      repository.cancel.mockResolvedValue(version);
      await sut.onRenderCancelAcknowledged(operation(), 'worker-1', false);
      expect(events.emit).toHaveBeenCalledWith(
        'PushNotify',
        expect.objectContaining({
          render: { job: RENDER, state: 'cancelled', progress: 0 },
        }),
      );
    });

    it('binds restored export provenance to the original asset and its source epoch', async () => {
      await sut.onRenderClaimed(
        operation({ snapshot: { sourceEpochs: [{ assetId: CLIP, ownerId: OWNER, epoch: '7' }] } }),
        {
          workerId: 'worker-1',
          engineDigest: 'engine-1',
          entries: [
            entry({
              key: `restored-version:${SHARED_CLIP}`,
              kind: StudioResourceKind.RestoredVersion,
              id: SHARED_CLIP,
              assetId: CLIP,
              checksum: null,
            }),
          ],
        },
      );
      expect(repository.recordRenderClaim).toHaveBeenCalledWith(RENDER, {
        workerId: 'worker-1',
        engineDigest: 'engine-1',
        sources: [
          expect.objectContaining({
            key: `restored-version:${SHARED_CLIP}`,
            resourceId: SHARED_CLIP,
            assetId: CLIP,
            ownerId: OWNER,
            sourceEpoch: '7',
          }),
        ],
      });
    });

    it('records provenance and a remote stop obligation when a remote worker claims', async () => {
      repository.getByRenderOperation.mockResolvedValue(versionRow({ state: StudioExportVersionState.Rendering }));

      await sut.onRenderClaimed(operation({ status: MediaOperationStatus.Preparing }), {
        workerId: 'worker-1',
        engineDigest: 'engine-1',
        entries: [
          entry(),
          entry({
            key: 'font:inter',
            kind: StudioResourceKind.Font,
            id: 'inter',
            ownerId: null,
            sourceAccess: 'deployment',
          }),
        ],
      });

      expect(repository.recordRenderClaim).toHaveBeenCalledWith(RENDER, {
        workerId: 'worker-1',
        engineDigest: 'engine-1',
        sources: [
          expect.objectContaining({
            key: `library-asset:${CLIP}`,
            assetId: CLIP,
            ownerId: OWNER,
            checksum: 'c3VtLTE=',
          }),
          expect.objectContaining({ key: 'font:inter', assetId: null, ownerId: null }),
        ],
      });
      expect(repository.recordRemoteReference).toHaveBeenCalledWith(
        expect.objectContaining({ operationId: RENDER, workerId: 'worker-1', reason: StudioExportRemoteReason.Cancel }),
      );
    });

    it('refuses an output outside the render directory, or of another size', async () => {
      const output = {
        path: '/data/library/owner/original.mov',
        checksum: 'ab'.repeat(32),
        sizeInBytes: '1024',
        contentType: 'video/mp4',
      };
      await expect(sut.onRenderCompleted(operation(), 'worker-1', output)).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        sut.onRenderCompleted(operation(), 'worker-1', { ...output, path: `${staged}/../../x.mp4` }),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        sut.onRenderCompleted(operation(), 'worker-1', { ...output, path: staged, sizeInBytes: '9' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        sut.onRenderCompleted(operation(), 'worker-1', { ...output, path: staged, contentType: 'text/html' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(repository.stage).not.toHaveBeenCalled();
    });

    it('refuses a malformed declared contract before staging publication', async () => {
      await expect(
        sut.onRenderCompleted(
          operation({ snapshot: { kind: 'studio-export', contract: { video: { minBitDepth: 12 }, audio: null } } }),
          'worker-1',
          { path: staged, checksum: 'ab'.repeat(32), sizeInBytes: '1024', contentType: 'video/mp4' },
        ),
      ).rejects.toThrow('Invalid export contract');
      expect(repository.stage).not.toHaveBeenCalled();
    });

    it('stages a good output, queues its publication and keeps a remote copy on record for deletion', async () => {
      repository.stage = vi.fn(
        (_id: string, _claimToken: string, _output: unknown, publish: (version: StudioExportVersion) => object) => {
          const job = publish(versionRow({ state: StudioExportVersionState.Rendering }));
          return Promise.resolve({ version: versionRow(), operation: { id: PUBLISH, ...job } });
        },
      );

      const result = await sut.onRenderCompleted(operation(), 'worker-1', {
        path: staged,
        checksum: 'ab'.repeat(32),
        sizeInBytes: '1024',
        contentType: 'video/mp4',
        remoteRef: 'worker-cache/out.mp4',
      });

      expect(result).toEqual({ accepted: true });
      const publish = repository.stage.mock.calls[0][3](versionRow());
      expect(publish).toEqual(
        expect.objectContaining({
          kind: MediaOperationKind.StudioExportPublish,
          destination: MediaOperationDestination.Local,
          maxAttempts: 1,
          snapshot: expect.objectContaining({
            kind: 'studio-export-publish',
            versionId: VERSION,
            renderOperationId: RENDER,
          }),
        }),
      );
      expect(repository.acknowledgeRemoteCancel).toHaveBeenCalledWith(RENDER, 'worker-1');
      expect(repository.recordRemoteReference).toHaveBeenCalledWith(
        expect.objectContaining({ reason: StudioExportRemoteReason.Delete, remoteRef: 'worker-cache/out.mp4' }),
      );
    });

    it('carries Smooth motion into its publication (FL-162)', async () => {
      repository.stage = vi.fn(() => Promise.resolve({ version: versionRow(), operation: { id: PUBLISH } }));

      await sut.onRenderCompleted(
        operation({
          snapshot: {
            kind: 'studio-export',
            smoothMotion: { factor: 8, destinationId: SMOOTH_DESTINATION, model: 'rife-4.25' },
          },
        }),
        'worker-1',
        { path: staged, checksum: 'ab'.repeat(32), sizeInBytes: '1024', contentType: 'video/mp4' },
      );

      const publish = repository.stage.mock.calls[0][3](versionRow());
      expect(publish.snapshot.smoothMotion).toEqual({
        factor: 8,
        destinationId: SMOOTH_DESTINATION,
        model: 'rife-4.25',
      });
    });

    it('carries a render that stays with its project into its publication (FL-194)', async () => {
      repository.stage = vi.fn(() => Promise.resolve({ version: versionRow(), operation: { id: PUBLISH } }));

      await sut.onRenderCompleted(operation({ snapshot: { kind: 'studio-export', retain: 'project' } }), 'worker-1', {
        path: staged,
        checksum: 'ab'.repeat(32),
        sizeInBytes: '1024',
        contentType: 'video/mp4',
      });

      const publish = repository.stage.mock.calls[0][3](versionRow());
      expect(publish.snapshot).toEqual(expect.objectContaining({ retain: 'project' }));
    });
  });

  describe('publication', () => {
    const job = () => ({
      operation: operation({
        id: PUBLISH,
        kind: MediaOperationKind.StudioExportPublish,
        destination: MediaOperationDestination.Local,
        snapshot: {
          kind: 'studio-export-publish',
          versionId: VERSION,
          renderOperationId: RENDER,
          projectId: PROJECT,
          revision: 3,
        },
      }),
      claimToken: 'claim-p',
    });
    const published = (overrides: Partial<StudioExportPublished> = {}): StudioExportPublished => ({
      status: 'published',
      version: versionRow({ state: StudioExportVersionState.Published, version: 1, resultAssetId: 'asset-new' }),
      privacy: {
        lockReason: AssetLockReason.Marked,
        sensitive: false,
        includesSharedSources: false,
        scope: StudioExportScope.Library,
        sourceCount: 1,
        lockedSourceCount: 1,
        sensitiveSourceCount: 0,
      },
      createdAssetId: 'asset-new',
      reusedAssetId: null,
      ...overrides,
    });

    beforeEach(() => {
      repository.getById.mockResolvedValue(versionRow({ outputPath: staged }));
    });

    it.each(['sdr-jpeg', 'hdr-jpeg', 'hdr-heic'])(
      'publishes %s only after server sanitization and stores its new identity',
      async (format) => {
        const photo = {
          version: 1,
          format,
          width: 128,
          height: 64,
          frame: 0,
          dynamicRange: format === 'sdr-jpeg' ? 'sdr' : 'hdr',
          outputIntent: 'hdr',
          referenceWhite: 203,
          renderer: 'frameleaf-studio-image-v1',
        };
        const request = job();
        request.operation.snapshot = {
          ...(request.operation.snapshot as object),
          contract: { image: photo, video: { minBitDepth: 8, transfer: null }, audio: null },
        };
        repository.getById.mockResolvedValue(
          versionRow({
            outputPath: staged,
            settings: { format, color: 'preserve', resolution: 'original' },
            outputContentType: format === 'hdr-heic' ? 'image/heic' : 'image/jpeg',
          }),
        );
        media.inspectImageEncoding.mockResolvedValue({
          width: 128,
          height: 64,
          dynamicRange: photo.dynamicRange,
          container: format === 'hdr-heic' ? 'heif' : 'jpeg',
          codec: format === 'hdr-heic' ? 'hevc' : 'jpeg',
          bitDepth: format === 'hdr-heic' ? 10 : 8,
          transfer: format === 'hdr-heic' ? 16 : 'adaptive',
          reconstructionAvailable: true,
        });
        crypto.hashFile
          .mockResolvedValueOnce(Buffer.from('ab'.repeat(32), 'hex'))
          .mockResolvedValue(Buffer.from('cd'.repeat(32), 'hex'));
        repository.publish.mockResolvedValue(published());
        await sut.run(request);
        const input = repository.publish.mock.calls[0]?.[0];
        expect(input).toMatchObject({
          assetType: AssetType.Image,
          checksum: Buffer.from('cd'.repeat(32), 'hex'),
          sizeInBytes: 2048,
          originalFileName: `Lake trip_still.${format === 'hdr-heic' ? 'heic' : 'jpg'}`,
        });
        expect(input.path).toContain(VERSION + '-');
        expect(storage.rename).not.toHaveBeenCalledWith(staged, expect.anything());
        expect(await storage.checkFileExists(staged)).toBe(true);
        expect(media.probe).not.toHaveBeenCalled();
        if (format === 'sdr-jpeg') {
          expect(media.writeStrippedStill).toHaveBeenCalledWith(
            staged,
            expect.stringContaining('canonical-'),
            'jpeg',
            'srgb',
          );
          expect(media.generateHdrRenditions).not.toHaveBeenCalled();
        } else
          expect(media.generateHdrRenditions).toHaveBeenCalledWith(
            staged,
            [expect.objectContaining({ dynamicRange: 'hdr', format: format === 'hdr-heic' ? 'heic' : 'jpeg' })],
            undefined,
            undefined,
            Buffer.from('ab'.repeat(32), 'hex'),
          );
        expect(operations.fail).not.toHaveBeenCalled();
      },
    );

    it('refuses unavailable HDR or a sanitization failure without publishing or moving its original artifact', async () => {
      const photo = {
        version: 1,
        format: 'hdr-jpeg',
        width: 128,
        height: 64,
        frame: 0,
        dynamicRange: 'hdr',
        outputIntent: 'hdr',
        referenceWhite: 203,
        renderer: 'frameleaf-studio-image-v1',
      };
      const request = job();
      request.operation.snapshot = {
        ...(request.operation.snapshot as object),
        contract: { image: photo, video: { minBitDepth: 8, transfer: null }, audio: null },
      };
      repository.getById.mockResolvedValue(
        versionRow({
          outputPath: staged,
          settings: { format: 'hdr-jpeg', color: 'preserve', resolution: 'original' },
          outputContentType: 'image/jpeg',
        }),
      );
      media.inspectImageEncoding.mockResolvedValue({
        width: 128,
        height: 64,
        dynamicRange: 'hdr',
        container: 'jpeg',
        reconstructionAvailable: false,
      });
      await sut.run(request);
      expect(repository.publish).not.toHaveBeenCalled();
      expect(media.generateHdrRenditions).not.toHaveBeenCalled();
      media.inspectImageEncoding.mockResolvedValue({
        width: 128,
        height: 64,
        dynamicRange: 'hdr',
        container: 'jpeg',
        reconstructionAvailable: true,
      });
      media.generateHdrRenditions.mockRejectedValueOnce(new Error('privacy processing failed'));
      await sut.run(request);
      expect(repository.publish).not.toHaveBeenCalled();
      expect(storage.rename).not.toHaveBeenCalled();
      expect(await storage.checkFileExists(staged)).toBe(true);
    });

    it('removes only its canonical attempt when sanitized HDR validation fails', async () => {
      const request = job();
      request.operation.snapshot = {
        ...(request.operation.snapshot as object),
        contract: {
          image: {
            version: 1,
            format: 'hdr-jpeg',
            width: 128,
            height: 64,
            frame: 0,
            dynamicRange: 'hdr',
            outputIntent: 'hdr',
            referenceWhite: 203,
            renderer: 'frameleaf-studio-image-v1',
          },
          video: { minBitDepth: 8, transfer: null },
          audio: null,
        },
      };
      repository.getById.mockResolvedValue(
        versionRow({
          outputPath: staged,
          settings: { format: 'hdr-jpeg', color: 'preserve', resolution: 'original' },
          outputContentType: 'image/jpeg',
        }),
      );
      media.inspectImageEncoding
        .mockResolvedValueOnce({
          width: 128,
          height: 64,
          dynamicRange: 'hdr',
          container: 'jpeg',
          reconstructionAvailable: true,
        })
        .mockResolvedValue({ width: 128, height: 64, dynamicRange: 'sdr', container: 'jpeg' });
      await sut.run(request);
      const attempt = media.generateHdrRenditions.mock.calls[0][1][0].path;
      expect(repository.publish).not.toHaveBeenCalled();
      expect(storage.unlink).toHaveBeenCalledWith(attempt);
      expect(await storage.checkFileExists(staged)).toBe(true);
      expect(storage.rename).not.toHaveBeenCalled();
    });

    it('releases only its unique canonical file after losing a photo publication claim', async () => {
      const request = job();
      request.operation.snapshot = {
        ...(request.operation.snapshot as object),
        contract: {
          image: {
            version: 1,
            format: 'sdr-jpeg',
            width: 128,
            height: 64,
            frame: 0,
            dynamicRange: 'sdr',
            outputIntent: 'sdr',
            referenceWhite: 203,
            renderer: 'frameleaf-studio-image-v1',
          },
          video: { minBitDepth: 8, transfer: null },
          audio: null,
        },
      };
      repository.getById.mockResolvedValue(
        versionRow({
          outputPath: staged,
          settings: { format: 'sdr-jpeg', color: 'preserve', resolution: 'original' },
          outputContentType: 'image/jpeg',
        }),
      );
      media.inspectImageEncoding.mockResolvedValue({ width: 128, height: 64, dynamicRange: 'sdr', container: 'jpeg' });
      repository.publish.mockRejectedValue(new StudioExportRefusal('claim-lost', 'stale claim'));
      await sut.run(request);
      const finalPath = repository.publish.mock.calls[0][0].path;
      expect(finalPath).toContain(VERSION + '-');
      expect(storage.unlink).toHaveBeenCalledWith(finalPath);
      expect(await storage.checkFileExists(staged)).toBe(true);
      expect(operations.requestCancel).not.toHaveBeenCalled();
    });

    it('does not prepare or publish after losing the validation gate', async () => {
      operations.beginValidation.mockResolvedValue(false);
      await sut.run(job());
      expect(storage.rename).not.toHaveBeenCalled();
      expect(repository.publish).not.toHaveBeenCalled();
      expect(operations.requestCancel).not.toHaveBeenCalled();
    });

    it('does not cancel a replacement claim when publication rejects a stale token', async () => {
      repository.publish.mockRejectedValue(new StudioExportRefusal('claim-lost', 'stale token'));
      await sut.run(job());
      expect(operations.requestCancel).not.toHaveBeenCalled();
      expect(operations.fail).not.toHaveBeenCalled();
      expect(operations.complete).not.toHaveBeenCalled();
    });

    it('leaves the prepared output in place when a replacement runner has verified it', async () => {
      const firstPrepared = Promise.withResolvers<void>();
      const replacementPrepared = Promise.withResolvers<void>();
      const firstFinished = Promise.withResolvers<void>();
      let finalPath = '';
      repository.publish = vi.fn(async (input: { claimToken: string; path: string }) => {
        if (input.claimToken === 'claim-p') {
          firstPrepared.resolve();
          await replacementPrepared.promise;
          throw new StudioExportRefusal('claim-lost', 'replacement claimed the operation');
        }
        finalPath = input.path;
        replacementPrepared.resolve();
        await firstFinished.promise;
        expect(await storage.checkFileExists(finalPath)).toBe(true);
        return published();
      });

      const first = sut.run(job());
      await firstPrepared.promise;
      const replacement = sut.run({ ...job(), claimToken: 'replacement-claim' });
      await first;
      firstFinished.resolve();
      await replacement;

      expect(crypto.hashFile).toHaveBeenCalledWith(finalPath, 'sha256');
      expect(storage.rename).toHaveBeenCalledExactlyOnceWith(staged, finalPath);
      expect(operations.complete).toHaveBeenCalledExactlyOnceWith(
        PUBLISH,
        'replacement-claim',
        {
          resultAssetId: 'asset-new',
        },
        undefined,
        true,
      );
      expect(operations.fail).not.toHaveBeenCalled();
      expect(operations.requestCancel).not.toHaveBeenCalled();
    });

    it('admits the render-finished notification inside the publication transaction', async () => {
      const tx = { isTransaction: true };
      repository.publish.mockImplementation((_input, _metadata, notification) =>
        tryPromise(() => notification!(tx as never, published().version, 'Lake trip')).then(() => published()),
      );
      await sut.run(job());
      expect(jobs.queueInTransaction).toHaveBeenCalledWith(tx, {
        name: JobName.PushDeliver,
        data: {
          notice: expect.objectContaining({
            type: PushEventType.RenderFinished,
            userIds: [OWNER],
            assetIds: ['asset-new'],
            data: expect.objectContaining({ versionId: VERSION, status: 'published', jobType: 'media-operation' }),
            systemTemplate: { version: 1, key: 'studio-export-ready-named', args: { label: 'Lake trip' } },
          }),
        },
      });
      // FL-819: the owner's workflows that start on a finished export, queued with it; gated on the result
      expect(jobs.queueInTransaction).toHaveBeenCalledWith(tx, {
        name: JobName.WorkflowEventDispatch,
        data: {
          event: expect.objectContaining({
            trigger: WorkflowTrigger.StudioExportCompleted,
            ownerId: OWNER,
            deliveryId: `studio-export:${VERSION}`,
            subject: { kind: 'studio-export', id: VERSION, name: 'Lake trip' },
            privacyAssetIds: ['asset-new'],
          }),
        },
      });
      expect(events.emit).not.toHaveBeenCalled();
      expect(jobs.queueInTransaction.mock.invocationCallOrder[0]).toBeLessThan(
        operations.complete.mock.invocationCallOrder[0],
      );
    });

    it('announces no export of Locked or sensitive media to workflows (FL-819)', async () => {
      const tx = { isTransaction: true };
      repository.publish.mockImplementation((_input, _metadata, notification) =>
        tryPromise(() =>
          notification!(tx as never, { ...published().version, privacy: { lockReason: 'source' } }, 'Lake trip'),
        ).then(() => published()),
      );
      await sut.run(job());
      expect(jobs.queueInTransaction).not.toHaveBeenCalledWith(
        tx,
        expect.objectContaining({ name: JobName.WorkflowEventDispatch }),
      );
    });

    it('publishes a render the server asked for itself without a push or an automation (FL-2043)', async () => {
      const tx = { isTransaction: true };
      repository.publish.mockImplementation((_input, _metadata, notification) =>
        tryPromise(() => notification!(tx as never, published().version, 'Lake trip')).then(() => published()),
      );
      const internal = job();
      (internal.operation.snapshot as Record<string, unknown>).internal = true;
      await sut.run(internal);
      expect(repository.publish).toHaveBeenCalled();
      expect(jobs.queueInTransaction).not.toHaveBeenCalled();
    });

    it('tells the owner by push that the render failed (FL-228)', async () => {
      crypto.hashFile.mockResolvedValue(Buffer.from('cd'.repeat(32), 'hex'));
      operations.fail.mockResolvedValue('failed');

      await sut.run(job());

      expect(events.emit).toHaveBeenCalledWith(
        'PushNotify',
        expect.objectContaining({
          type: PushEventType.RenderFinished,
          userIds: [OWNER],
          // Reopen this project/version in Studio; generic retry is unsupported.
          data: expect.objectContaining({
            versionId: VERSION,
            status: 'failed',
            job: RENDER,
            jobType: 'media-operation',
            jobActions: '',
          }),
          systemTemplate: { version: 1, key: 'studio-export-failed-named', args: { label: 'Lake trip' } },
        }),
      );
    });

    it('says nothing when a render the server asked for itself fails (FL-2043)', async () => {
      crypto.hashFile.mockResolvedValue(Buffer.from('cd'.repeat(32), 'hex'));
      operations.fail.mockResolvedValue('failed');
      operations.getForWorker.mockResolvedValue({ snapshot: { internal: true } });

      await sut.run(job());

      expect(operations.fail).toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalledWith('PushNotify', expect.anything());
    });

    it('queues Smooth motion of the published video as its own job, only after publication (FL-162)', async () => {
      repository.publicationFollowups.mockResolvedValue({ notification: 'accepted', smoothMotion: 'pending' });
      repository.publish.mockResolvedValue(published());
      const smooth = job();
      (smooth.operation.snapshot as Record<string, unknown>).smoothMotion = {
        factor: 4,
        destinationId: SMOOTH_DESTINATION,
        model: 'rife-4.25',
      };

      await sut.run(smooth);

      expect(operations.complete).toHaveBeenCalledWith(
        PUBLISH,
        'claim-p',
        { resultAssetId: 'asset-new' },
        undefined,
        true,
      );
      expect(restorations.queueExportSmoothMotion).toHaveBeenCalledWith({
        ownerId: OWNER,
        assetId: 'asset-new',
        exportName: expect.any(String),
        factor: 4,
        destinationId: SMOOTH_DESTINATION,
        model: 'rife-4.25',
      });
      expect(restorations.queueExportSmoothMotion.mock.invocationCallOrder[0]).toBeLessThan(
        operations.complete.mock.invocationCallOrder[0],
      );
    });

    it('queues no Smooth motion for an export that was not asked for it, or that stays with its project', async () => {
      repository.publish.mockResolvedValue(published());
      await sut.run(job());
      expect(restorations.queueExportSmoothMotion).not.toHaveBeenCalled();

      repository.publish.mockResolvedValue(
        published({
          version: versionRow({ state: StudioExportVersionState.Published, version: 1, resultAssetId: null }),
        }),
      );
      const smooth = job();
      (smooth.operation.snapshot as Record<string, unknown>).smoothMotion = {
        factor: 2,
        destinationId: SMOOTH_DESTINATION,
      };
      await sut.run(smooth);
      expect(restorations.queueExportSmoothMotion).not.toHaveBeenCalled();
    });

    it('verifies the file, moves it into the library and publishes it with the sources re-checked', async () => {
      repository.publish.mockImplementation((_input, metadata) =>
        tryPromise(() => metadata!({ isTransaction: true } as never, 'asset-new')).then(() => published()),
      );

      await sut.run(job());

      expect(crypto.hashFile).toHaveBeenCalledWith(staged, 'sha256');
      const input = repository.publish.mock.calls[0][0];
      expect(input).toEqual(
        expect.objectContaining({
          versionId: VERSION,
          operationId: PUBLISH,
          claimToken: 'claim-p',
          expectedScope: StudioExportScope.Library,
          nsfwHiding: true,
          assetType: AssetType.Video,
          originalFileName: 'Lake trip.mp4',
          sources: [expect.objectContaining({ assetId: CLIP })],
          externalPaths: new Map([[CLIP, '/films/clip.mp4']]),
        }),
      );
      expect(input.path).toContain('/upload/');
      expect(storage.rename).toHaveBeenCalledWith(staged, input.path);
      expect(jobs.queueInTransaction).toHaveBeenCalledWith(
        { isTransaction: true },
        {
          name: JobName.AssetExtractMetadata,
          data: { id: 'asset-new', source: 'upload' },
        },
      );
      expect(operations.complete).toHaveBeenCalledWith(
        PUBLISH,
        'claim-p',
        { resultAssetId: 'asset-new' },
        undefined,
        true,
      );
      expect(operations.fail).not.toHaveBeenCalled();
    });

    describe('holds the rendered file to its contract (FL-102)', () => {
      const probePacketRecords = async (records: string, index: number) => {
        const child = Object.assign(new EventEmitter(), {
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          kill: vi.fn(),
        });
        vi.mocked(spawn).mockReturnValueOnce(child as never);
        const probe = new MediaRepository({ setContext: vi.fn() } as never).probePackets(staged, index);
        child.stdout.write(records.slice(0, 5));
        child.stdout.write(records.slice(5));
        child.emit('close', 0);
        return probe;
      };

      const contracted = (contract: Record<string, unknown>) => {
        const run = job();
        (run.operation.snapshot as Record<string, unknown>).contract = contract;
        return run;
      };
      const tenBitSurround = {
        video: { minBitDepth: 10, transfer: null },
        audio: { policy: 'preserve', channels: 6, channelLayout: '5.1(side)', sampleRate: 48_000 },
      };
      const surroundTrack = {
        index: 1,
        codecName: 'eac3',
        channels: 6,
        channelLayout: '5.1(side)',
        sampleRate: 48_000,
        duration: 10,
      };

      it.each([
        [
          'the exact selected span',
          { presentation: { startPts: 0, endPts: 8 }, packetCount: 8, totalDuration: 8 },
          true,
        ],
        ['the whole movie', { presentation: { startPts: 0, endPts: 24 }, packetCount: 24, totalDuration: 24 }, false],
        ['a nonzero origin', { presentation: { startPts: 4, endPts: 12 }, packetCount: 8, totalDuration: 8 }, false],
        ['missing packet proof', null, false],
      ])('accepts only range proof before moving or publishing: %s', async (_, packets, accepted) => {
        const range = { inPoint: 4, outPoint: 12 };
        repository.getById.mockResolvedValue(
          versionRow({
            outputPath: staged,
            settings: { format: 'mp4-h264', color: 'preserve', resolution: '720p', range },
          }),
        );
        repository.publish.mockResolvedValue(published());
        media.probe.mockResolvedValue(renderedOutput({ video: { timeBaseRational: { num: 1, den: 24 } }, audio: [] }));
        media.probePackets.mockResolvedValue(
          packets && { ...packets, variableFrameRate: false, presentationCadenceTicks: 1 },
        );
        await sut.run(
          contracted({ video: { minBitDepth: 8, transfer: null }, audio: null, range: { ...range, cadence: '24/1' } }),
        );
        expect(media.probePackets).toHaveBeenCalledWith(staged, 0);
        if (accepted) {
          expect(repository.publish).toHaveBeenCalledOnce();
        } else {
          expect(repository.publish).not.toHaveBeenCalled();
          expect(storage.rename).not.toHaveBeenCalled();
          expect(operations.fail).toHaveBeenCalledWith(
            PUBLISH,
            'claim-p',
            expect.objectContaining({ errorCode: 'studio_export_output_rejected' }),
          );
        }
      });

      it('refuses a requested range with no matching immutable contract before probing or publishing', async () => {
        repository.getById.mockResolvedValue(
          versionRow({
            outputPath: staged,
            settings: {
              format: 'mp4-h264',
              color: 'preserve',
              resolution: '720p',
              range: { inPoint: 4, outPoint: 12 },
            },
          }),
        );
        await sut.run(contracted({ video: { minBitDepth: 8, transfer: null }, audio: null }));
        expect(media.probe).not.toHaveBeenCalled();
        expect(storage.rename).not.toHaveBeenCalled();
        expect(repository.publish).not.toHaveBeenCalled();
        expect(operations.fail).toHaveBeenCalledWith(
          PUBLISH,
          'claim-p',
          expect.objectContaining({ errorCode: 'studio_export_output_rejected' }),
        );
      });

      it.each([
        ['decode-order reordering', '0,1,K_\n2,1,__\n1,1,__', 24, true],
        ['duplicate and missing cadence slots', '0,1,K_\n0,1,__\n2,1,__', 24, false],
        ['off-grid presentation slots', '0,2,K_\n1,2,__\n4,2,__', 48, false],
      ])('checks actual probe packet records before range publication: %s', async (_, records, timescale, accepted) => {
        const packets = await probePacketRecords(records, 0);
        expect(packets?.presentationCadenceTicks).toBe(accepted ? timescale / 24 : null);
        const ticks = (3 * timescale) / 24;
        expect(packets).toMatchObject({
          packetCount: 3,
          totalDuration: ticks,
          presentation: { startPts: 0, endPts: ticks },
          variableFrameRate: false,
        });
        const range = { inPoint: 4, outPoint: 7 };
        repository.getById.mockResolvedValue(
          versionRow({
            outputPath: staged,
            settings: { format: 'mp4-h264', color: 'preserve', resolution: '720p', range },
          }),
        );
        repository.publish.mockResolvedValue(published());
        media.probe.mockResolvedValue(
          renderedOutput({ video: { timeBaseRational: { num: 1, den: timescale } }, audio: [] }),
        );
        media.probePackets.mockResolvedValue(packets);
        await sut.run(
          contracted({ video: { minBitDepth: 8, transfer: null }, audio: null, range: { ...range, cadence: '24/1' } }),
        );
        if (accepted) {
          expect(repository.publish).toHaveBeenCalledOnce();
        } else {
          expect(repository.publish).not.toHaveBeenCalled();
          expect(storage.rename).not.toHaveBeenCalled();
          expect(operations.fail).toHaveBeenCalledWith(
            PUBLISH,
            'claim-p',
            expect.objectContaining({ errorCode: 'studio_export_output_rejected' }),
          );
        }
      });

      it('publishes a result that kept its precision and its 5.1 audio', async () => {
        repository.publish.mockResolvedValue(published());
        media.probe.mockResolvedValue(
          renderedOutput({ video: { pixelFormat: 'yuv420p10le' }, audio: [surroundTrack] }),
        );
        await sut.run(contracted(tenBitSurround));
        expect(media.probe).toHaveBeenCalledWith(staged);
        expect(repository.publish).toHaveBeenCalledOnce();
      });

      it.each([
        ['an 8-bit result for a Main10 export', { audio: [surroundTrack] }, 'below the 10-bit'],
        [
          'a 9-bit result for a ten-bit export',
          { video: { pixelFormat: 'yuv420p9le' }, audio: [surroundTrack] },
          'below the 10-bit',
        ],
        ['a stereo downmix nobody chose', { video: { pixelFormat: 'yuv420p10le' } }, 'audio channels instead of 6'],
        [
          'audio that stops early',
          { video: { pixelFormat: 'yuv420p10le' }, audio: [{ ...surroundTrack, duration: 8 }] },
          'misaligned',
        ],
        ['a result with no audio', { video: { pixelFormat: 'yuv420p10le' }, audio: [] }, 'missing'],
      ])('refuses %s instead of publishing it', async (_, output, reason) => {
        media.probe.mockResolvedValue(renderedOutput(output));
        await sut.run(contracted(tenBitSurround));
        expect(repository.publish).not.toHaveBeenCalled();
        expect(operations.fail).toHaveBeenCalledWith(
          PUBLISH,
          'claim-p',
          expect.objectContaining({
            errorCode: 'studio_export_output_rejected',
            error: expect.stringContaining(reason),
          }),
        );
        expect(storage.rename).not.toHaveBeenCalled();
      });

      it.each([
        ['mp4-h264', 'av1'],
        ['mp4-hevc-main10', 'h264'],
        ['webm-av1', 'vp9'],
        ['prores-422-hq', 'hevc'],
        ['mp4-h264', null],
      ])('refuses %s rendered with codec %s before moving or publishing it', async (format, codecName) => {
        repository.getById.mockResolvedValue(
          versionRow({ outputPath: staged, settings: { format, color: 'preserve', resolution: '1080p' } }),
        );
        media.probe.mockResolvedValue(renderedOutput({ video: { codecName, pixelFormat: 'yuv420p10le' } }));

        await sut.run(contracted({ video: { minBitDepth: 8, transfer: null }, audio: null }));

        expect(storage.rename).not.toHaveBeenCalled();
        expect(repository.publish).not.toHaveBeenCalled();
        expect(operations.fail).toHaveBeenCalledWith(
          PUBLISH,
          'claim-p',
          expect.objectContaining({
            errorCode: 'studio_export_output_rejected',
            error: expect.stringContaining('video codec'),
          }),
        );
      });

      it('refuses a missing HDR transfer', async () => {
        media.probe.mockResolvedValue(renderedOutput({ video: { pixelFormat: 'yuv420p10le' } }));
        await sut.run(contracted({ video: { minBitDepth: 10, transfer: 'smpte2084' }, audio: null }));
        expect(operations.fail).toHaveBeenCalledWith(
          PUBLISH,
          'claim-p',
          expect.objectContaining({ error: expect.stringContaining('smpte2084') }),
        );
      });

      it.each([
        ['missing', false],
        ['unreadable', false],
        ['different', false],
        ['matching', false],
        ['different default stream', false],
        ['matching', true],
        ['different default stream', true],
        ['different packet cadence', true],
        ['different packet span', true],
      ] as const)('checks %s mastering with range=%s before publication (FL-105/FL-107)', async (mode, withRange) => {
        repository.publish.mockResolvedValue(published());
        const selectedIndex = withRange || mode === 'different default stream' ? 1 : 0;
        const range = { inPoint: 4, outPoint: 12 };
        const mastering = { primaries: 'bt2020' as const, maxNits: 1000, minNits: 0.005 };
        if (withRange) {
          repository.getById.mockResolvedValue(
            versionRow({
              outputPath: staged,
              settings: { format: 'mp4-hevc-main10', color: 'hdr10', resolution: '720p', mastering, range },
            }),
          );
          const records = Array.from({ length: 8 }, (_, i) => {
            const pts =
              mode === 'different packet cadence' && i === 1 ? 0 : i + Number(mode === 'different packet span');
            return `${pts},1,${i === 0 ? 'K_' : '__'}`;
          }).join('\n');
          media.probePackets.mockResolvedValue(await probePacketRecords(records, selectedIndex));
        }
        const output = renderedOutput({
          video: {
            index: selectedIndex,
            ...(withRange && { codecName: 'hevc', timeBaseRational: { num: 1, den: 24 } }),
            pixelFormat: 'yuv420p10le',
            colorTransfer: ColorTransfer.Smpte2084,
            colorPrimaries: ColorPrimaries.Bt2020,
            colorMatrix: ColorMatrix.Bt2020Nc,
          },
          audio: [],
        });
        if (selectedIndex === 1) output.videoStreams.push({ ...output.videoStreams[0], index: 0 });
        media.probe.mockResolvedValue(output);
        const metadata = {
          side_data_type: 'Mastering display metadata',
          red_x: '35400/50000',
          red_y: '14600/50000',
          green_x: '8500/50000',
          green_y: '39850/50000',
          blue_x: '6550/50000',
          blue_y: '2300/50000',
          white_point_x: '15635/50000',
          white_point_y: '16450/50000',
          max_luminance: mode === 'different' ? '40000000/10000' : '10000000/10000',
          min_luminance: '50/10000',
        };
        if (mode === 'unreadable') {
          media.probeHdrMastering.mockRejectedValue(new Error('probe failed'));
        } else if (mode === 'different default stream') {
          media.probeHdrMastering.mockImplementation((_path, index) =>
            Promise.resolve([
              {
                ...metadata,
                max_luminance: index === 1 ? '40000000/10000' : '10000000/10000',
              },
            ]),
          );
        } else {
          media.probeHdrMastering.mockResolvedValue(mode === 'missing' ? [] : [metadata]);
        }
        await sut.run(
          contracted({
            video: {
              minBitDepth: 10,
              transfer: 'smpte2084',
              mastering,
            },
            audio: null,
            ...(withRange && { range: { ...range, cadence: '24/1' } }),
          }),
        );
        if (mode === 'matching') {
          expect(storage.rename).toHaveBeenCalledWith(staged, expect.any(String));
          expect(repository.publish).toHaveBeenCalledOnce();
          expect(operations.fail).not.toHaveBeenCalled();
        } else {
          expect(storage.rename).not.toHaveBeenCalled();
          expect(repository.publish).not.toHaveBeenCalled();
          expect(operations.fail).toHaveBeenCalledWith(
            PUBLISH,
            'claim-p',
            expect.objectContaining({
              errorCode: 'studio_export_output_rejected',
              error: expect.stringMatching(
                mode.startsWith('different packet') ? /frame count|presentation span/ : /mastering display/,
              ),
            }),
          );
        }
        expect(media.probeHdrMastering).toHaveBeenCalledWith(staged, selectedIndex);
        if (withRange && mode !== 'different default stream') {
          expect(media.probePackets).toHaveBeenCalledWith(staged, selectedIndex);
        }
      });

      describe.each([
        ['PQ', 'smpte2084', ColorTransfer.Smpte2084],
        ['HLG', 'arib-std-b67', ColorTransfer.AribStdB67],
      ] as const)('HDR publication signalling (%s, FL-107)', (_, transfer, colorTransfer) => {
        const hdrVideo = {
          pixelFormat: 'yuv420p10le',
          colorTransfer,
          colorPrimaries: ColorPrimaries.Bt2020,
          colorMatrix: ColorMatrix.Bt2020Nc,
        };
        const hdrContract = { video: { minBitDepth: 10, transfer }, audio: null };

        it.each([
          ['BT.709 primaries', { colorPrimaries: ColorPrimaries.Bt709 }, /primaries/i],
          ['unknown primaries', { colorPrimaries: ColorPrimaries.Unknown }, /primaries/i],
          ['BT.709 matrix', { colorMatrix: ColorMatrix.Bt709 }, /matrix/i],
          ['unknown matrix', { colorMatrix: ColorMatrix.Unknown }, /matrix/i],
        ])('refuses %s before moving or publishing the rendered file', async (_, tags, reason) => {
          repository.publish.mockResolvedValue(published());
          media.probe.mockResolvedValue(renderedOutput({ video: { ...hdrVideo, ...tags }, audio: [] }));

          await sut.run(contracted(hdrContract));

          expect(storage.rename).not.toHaveBeenCalled();
          expect(repository.publish).not.toHaveBeenCalled();
          expect(operations.fail).toHaveBeenCalledWith(
            PUBLISH,
            'claim-p',
            expect.objectContaining({
              errorCode: 'studio_export_output_rejected',
              error: expect.stringMatching(reason),
            }),
          );
        });

        it('publishes ten-bit BT.2020 with the BT.2020 non-constant-luminance matrix', async () => {
          repository.publish.mockResolvedValue(published());
          media.probe.mockResolvedValue(renderedOutput({ video: hdrVideo, audio: [] }));

          await sut.run(contracted(hdrContract));

          expect(storage.rename).toHaveBeenCalledWith(staged, expect.any(String));
          expect(repository.publish).toHaveBeenCalledOnce();
          expect(operations.fail).not.toHaveBeenCalled();
        });
      });

      it('still publishes an SDR BT.709 result without an HDR gamut requirement (FL-107)', async () => {
        repository.publish.mockResolvedValue(published());
        media.probe.mockResolvedValue(
          renderedOutput({
            video: {
              pixelFormat: 'yuv420p',
              colorTransfer: ColorTransfer.Bt709,
              colorPrimaries: ColorPrimaries.Bt709,
              colorMatrix: ColorMatrix.Bt709,
            },
            audio: [],
          }),
        );

        await sut.run(contracted({ video: { minBitDepth: 8, transfer: null }, audio: null }));

        expect(storage.rename).toHaveBeenCalledWith(staged, expect.any(String));
        expect(repository.publish).toHaveBeenCalledOnce();
        expect(operations.fail).not.toHaveBeenCalled();
      });

      it('holds an export from before the contract to the precision of its settings', async () => {
        repository.getById.mockResolvedValue(
          versionRow({
            outputPath: staged,
            settings: { format: 'mp4-hevc-main10', color: 'preserve', resolution: '1080p' },
          }),
        );
        await sut.run(job());
        expect(operations.fail).toHaveBeenCalledWith(
          PUBLISH,
          'claim-p',
          expect.objectContaining({ errorCode: 'studio_export_output_rejected' }),
        );
      });
    });

    it('keeps a result made with shared media with the project', async () => {
      repository.getSources.mockResolvedValue([
        sourceRow(),
        sourceRow({
          key: `library-asset:${SHARED_CLIP}`,
          resourceId: SHARED_CLIP,
          assetId: SHARED_CLIP,
          ownerId: PARTNER,
          sourceAccess: 'shared',
        }),
      ]);
      resources.resolveProjectResources.mockResolvedValue({
        manifest: {
          complete: true,
          entries: [
            entry(),
            entry({ key: `library-asset:${SHARED_CLIP}`, id: SHARED_CLIP, ownerId: PARTNER, sourceAccess: 'shared' }),
          ],
        },
        refused: [],
      });
      repository.publish.mockResolvedValue(published());

      await sut.run(job());

      const input = repository.publish.mock.calls[0][0];
      expect(input.expectedScope).toBe(StudioExportScope.Project);
      expect(input.path).toContain('/exports/');
      expect(input.path).not.toContain('/upload/');
    });

    it('compares external items by their contents and gives the film the date where the person is (FL-2511)', async () => {
      repository.publish.mockResolvedValue(published());
      const request = job();
      request.operation.snapshot = { ...request.operation.snapshot, timeZone: 'America/Edmonton' };

      await sut.run(request);

      expect(repository.publish.mock.calls[0][0].timeZone).toBe('America/Edmonton');
      expect(resources.resolveProjectResources).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ contentChecksums: {} }),
      );
      // the transaction is told which files were read just before it
      expect(repository.publish.mock.calls[0][0].externalPaths).toEqual(new Map([[CLIP, '/films/clip.mp4']]));
    });

    it('tries again when an external file cannot be read, instead of dropping the finished film (FL-2511)', async () => {
      resources.resolveProjectResources.mockRejectedValue(new StudioSourcesNotReadyError('could not be read'));

      await sut.run(job());

      expect(repository.publish).not.toHaveBeenCalled();
      expect(operations.fail).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ errorCode: 'studio_export_publish_failed' }),
      );
      expect(repository.cancel).not.toHaveBeenCalled();
    });

    it('puts the film back into staging when an external file cannot be read after the move (FL-2511)', async () => {
      resources.verifiedExternalPaths.mockRejectedValue(new StudioSourcesNotReadyError('could not be read'));

      await sut.run(job());

      const [[from, to], back] = storage.rename.mock.calls;
      expect(from).toBe(staged);
      expect(back).toEqual([to, from]);
      expect(repository.publish).not.toHaveBeenCalled();
      expect(operations.fail).toHaveBeenCalledOnce();
      expect(repository.cancel).not.toHaveBeenCalled();
    });

    it('keeps a result the owner asked to keep with its project out of the library (FL-194)', async () => {
      const generated = [
        {
          id: 'reverse',
          producer: 'reverse-conform',
          checksum: 'ab'.repeat(32),
          path: '/private/generated.mp4',
          derivedFrom: [entry().key],
        },
      ];
      projects.listGeneratedResources.mockResolvedValue(generated);
      repository.publish.mockResolvedValue(published({ createdAssetId: null }));
      const kept = job();
      kept.operation.snapshot = { ...kept.operation.snapshot, retain: 'project' };

      await sut.run(kept);
      expect(projects.listGeneratedResources).toHaveBeenCalledWith(PROJECT);
      expect(resources.resolveProjectResources).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ generated }),
      );

      const input = repository.publish.mock.calls[0][0];
      expect(input).toEqual(
        expect.objectContaining({ expectedScope: StudioExportScope.Project, retainInProject: true }),
      );
      expect(input.path).toContain('/exports/');
      expect(input.path).not.toContain('/upload/');
      expect(jobs.queue).not.toHaveBeenCalled();
    });

    it('publishes sound made from the owner’s own media with its project', async () => {
      repository.getById.mockResolvedValue(
        versionRow({ outputPath: staged, settings: { format: 'audio-mp3' }, outputContentType: 'audio/mpeg' }),
      );
      const audio = { ...renderedOutput().audioStreams[0], codecName: 'mp3' };
      media.probe.mockResolvedValue({ ...renderedOutput(), videoStreams: [], audioStreams: [audio] });
      repository.publish.mockResolvedValue(published({ createdAssetId: null }));

      const request = job();
      request.operation.snapshot = {
        ...(request.operation.snapshot as object),
        contract: {
          video: { minBitDepth: 8, transfer: null },
          audio: { policy: 'preserve', channels: 2, channelLayout: 'stereo', sampleRate: 48_000 },
        },
      };

      await sut.run(request);
      expect(operations.fail.mock.calls).toEqual([]);

      expect(repository.publish.mock.calls[0][0]).toEqual(
        expect.objectContaining({ expectedScope: StudioExportScope.Project, retainInProject: true }),
      );
    });

    it('keeps the accepted output when replay scheduling fails and uses only the operation retry', async () => {
      repository.publish.mockResolvedValue(published());
      repository.publicationFollowups.mockRejectedValue(new Error('database unavailable after commit'));
      await sut.run(job());
      expect(repository.publish).toHaveBeenCalledOnce();
      expect(storage.rename).toHaveBeenCalledTimes(1);
      expect(repository.markFailed).not.toHaveBeenCalled();
      expect(operations.fail).toHaveBeenCalledWith(
        PUBLISH,
        'claim-p',
        expect.objectContaining({ error: 'database unavailable after commit' }),
      );
      expect(operations.complete).not.toHaveBeenCalled();
    });

    it.each(['dispatching', 'needs_attention'])(
      'does not repeat a %s Smooth motion attempt after a crash',
      async (state) => {
        repository.getById.mockResolvedValue(published().version);
        repository.publicationFollowups.mockResolvedValue({ notification: 'accepted', smoothMotion: state });
        const replay = job();
        replay.operation.snapshot.smoothMotion = { factor: 4, destinationId: SMOOTH_DESTINATION };
        await sut.run(replay);
        expect(restorations.queueExportSmoothMotion).not.toHaveBeenCalled();
        expect(repository.publish).not.toHaveBeenCalled();
        expect(storage.rename).not.toHaveBeenCalled();
        expect(operations.complete).not.toHaveBeenCalled();
        expect(repository.publicationNeedsAttention).toHaveBeenCalledWith(PUBLISH, 'claim-p');
        expect(operations.fail).toHaveBeenCalledWith(
          PUBLISH,
          'claim-p',
          expect.objectContaining({ errorCode: 'studio_export_followup_needs_attention' }),
          { retry: false },
        );
      },
    );

    it('resumes a pending Smooth motion intent with its exact destination after a lost commit acknowledgement', async () => {
      repository.publish.mockRejectedValue(new Error('lost commit acknowledgement'));
      repository.getById
        .mockResolvedValueOnce(versionRow({ outputPath: staged }))
        .mockResolvedValue(published().version);
      repository.publicationFollowups.mockResolvedValue({ notification: 'accepted', smoothMotion: 'pending' });
      const replay = job();
      replay.operation.snapshot.smoothMotion = { factor: 8, destinationId: SMOOTH_DESTINATION };
      await sut.run(replay);
      expect(restorations.queueExportSmoothMotion).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ factor: 8, destinationId: SMOOTH_DESTINATION }),
      );
      expect(repository.transitionPublicationFollowup).toHaveBeenNthCalledWith(
        1,
        PUBLISH,
        'claim-p',
        'smoothMotion',
        'pending',
        'dispatching',
      );
      expect(repository.transitionPublicationFollowup).toHaveBeenNthCalledWith(
        2,
        PUBLISH,
        'claim-p',
        'smoothMotion',
        'dispatching',
        'accepted',
        { restorationId: 'restoration-1', operationId: 'preview-operation-1' },
      );
      expect(operations.complete).toHaveBeenCalledOnce();
      expect(storage.rename).toHaveBeenCalledTimes(1);
    });

    it('exposes cloud confirmation or unconfirmed submission without silently completing or retrying', async () => {
      repository.getById.mockResolvedValue(published().version);
      repository.publicationFollowups.mockResolvedValue({ notification: 'accepted', smoothMotion: 'pending' });
      restorations.queueExportSmoothMotion.mockResolvedValue(null);
      const replay = job();
      replay.operation.snapshot.smoothMotion = { factor: 2, destinationId: SMOOTH_DESTINATION };
      await sut.run(replay);
      expect(operations.complete).not.toHaveBeenCalled();
      expect(repository.transitionPublicationFollowup).toHaveBeenLastCalledWith(
        PUBLISH,
        'claim-p',
        'smoothMotion',
        'dispatching',
        'needs_attention',
        undefined,
      );
      expect(operations.fail).toHaveBeenCalledWith(PUBLISH, 'claim-p', expect.anything(), { retry: false });
    });

    it('does not dispatch twice when the external acknowledgement cannot be checkpointed', async () => {
      repository.getById.mockResolvedValue(published().version);
      repository.publicationFollowups.mockResolvedValue({ notification: 'accepted', smoothMotion: 'pending' });
      repository.transitionPublicationFollowup
        .mockResolvedValueOnce(true)
        .mockRejectedValueOnce(new Error('lost acknowledgement'));
      const replay = job();
      replay.operation.snapshot.smoothMotion = { factor: 2, destinationId: SMOOTH_DESTINATION };
      await sut.run(replay);
      expect(operations.complete).not.toHaveBeenCalled();
      repository.publicationFollowups.mockResolvedValue({ notification: 'accepted', smoothMotion: 'dispatching' });
      await sut.run({ ...replay, claimToken: 'replacement' });
      expect(restorations.queueExportSmoothMotion).toHaveBeenCalledTimes(1);
      expect(repository.publish).not.toHaveBeenCalled();
      expect(operations.fail).toHaveBeenLastCalledWith(PUBLISH, 'replacement', expect.anything(), { retry: false });
    });

    it('cancels, without publishing, when the project went to the trash', async () => {
      projects.getById.mockResolvedValue({ id: PROJECT, ownerId: OWNER, name: 'Lake trip', deletedAt: new Date() });

      await sut.run(job());

      expect(repository.publish).not.toHaveBeenCalled();
      expect(repository.cancel).toHaveBeenCalledWith(
        VERSION,
        expect.objectContaining({ errorCode: 'studio_export_project_unavailable' }),
      );
      expect(operations.fail).not.toHaveBeenCalled();
      expect(operations.acknowledgeCancel).toHaveBeenCalledWith(PUBLISH, 'claim-p', { released: true });
    });

    it('cancels when the owner is being deleted', async () => {
      users.get.mockResolvedValue(undefined);
      await sut.run(job());
      expect(repository.publish).not.toHaveBeenCalled();
      expect(repository.cancel).toHaveBeenCalledWith(
        VERSION,
        expect.objectContaining({ errorCode: 'studio_export_owner_unavailable' }),
      );
    });

    it('fails the attempt when a source changed since the render, never publishing the stale render', async () => {
      resources.resolveProjectResources.mockResolvedValue({
        manifest: { complete: true, entries: [entry({ checksum: 'b3RoZXI=' })] },
        refused: [],
      });

      await sut.run(job());

      expect(repository.publish).not.toHaveBeenCalled();
      expect(operations.fail).toHaveBeenCalledWith(
        PUBLISH,
        'claim-p',
        expect.objectContaining({ errorCode: 'studio_export_source_changed' }),
      );
    });

    it('refuses a file whose bytes do not match what the render reported', async () => {
      crypto.hashFile.mockResolvedValue(Buffer.from('cd'.repeat(32), 'hex'));
      operations.fail.mockResolvedValue('failed');

      await sut.run(job());

      expect(repository.publish).not.toHaveBeenCalled();
      expect(operations.fail).toHaveBeenCalledWith(
        PUBLISH,
        'claim-p',
        expect.objectContaining({ errorCode: 'studio_export_output_invalid' }),
      );
      expect(repository.markFailed).toHaveBeenCalledWith(
        VERSION,
        expect.objectContaining({ errorCode: 'studio_export_output_invalid' }),
      );
    });

    it('returns the file to staging when the publication transaction refuses, so the retry finds it', async () => {
      repository.publish.mockRejectedValue(new StudioExportRefusal('source-access-lost', 'no longer shared'));
      repository.getById
        .mockResolvedValueOnce(versionRow({ outputPath: staged }))
        .mockResolvedValue(versionRow({ outputPath: staged }));

      await sut.run(job());

      const input = repository.publish.mock.calls[0][0];
      expect(storage.rename).toHaveBeenLastCalledWith(input.path, staged);
      expect(operations.fail).toHaveBeenCalledWith(
        PUBLISH,
        'claim-p',
        expect.objectContaining({ errorCode: 'studio_export_source_access_lost' }),
      );
      expect(operations.complete).not.toHaveBeenCalled();
    });

    it('returns the file to staging and the job to the queue when its execution ends before it published', async () => {
      const publishing = Promise.withResolvers<void>();
      repository.publish.mockImplementation(() => {
        const signal = executionSignal()!;
        publishing.resolve();
        return new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
        );
      });
      repository.getById.mockResolvedValue(versionRow({ outputPath: staged }));
      const running = job();
      operations.heartbeat = vi.fn().mockResolvedValue(true);
      operations.getOfKind = vi.fn().mockResolvedValue({ ...running.operation, claimToken: running.claimToken });
      operations.requeue = vi.fn().mockResolvedValue(true);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const task = sut.run(running);
        await publishing.promise;
        (sut as unknown as { stopping: boolean }).stopping = true;
        await vi.advanceTimersByTimeAsync(5000);
        await task;
      } finally {
        vi.useRealTimers();
      }

      const input = repository.publish.mock.calls[0][0];
      expect(storage.rename).toHaveBeenLastCalledWith(input.path, staged);
      expect(operations.requeue).toHaveBeenCalledExactlyOnceWith(PUBLISH, 'claim-p', {
        delayMs: 5000,
        returnAttempt: true,
      });
      expect(operations.fail).not.toHaveBeenCalled();
    });

    it('treats a lost commit acknowledgement as published when the version says this job published it', async () => {
      repository.publish.mockRejectedValue(new Error('Connection terminated unexpectedly'));
      repository.getById.mockResolvedValueOnce(versionRow({ outputPath: staged })).mockResolvedValue(
        versionRow({
          state: StudioExportVersionState.Published,
          version: 1,
          resultAssetId: 'asset-new',
          publishOperationId: PUBLISH,
        }),
      );

      await sut.run(job());

      expect(operations.fail).not.toHaveBeenCalled();
      expect(operations.complete).toHaveBeenCalledWith(
        PUBLISH,
        'claim-p',
        { resultAssetId: 'asset-new' },
        undefined,
        true,
      );
      // The file stays where the committed result points.
      expect(storage.rename).toHaveBeenCalledTimes(1);
    });

    it('acknowledges a cancel that landed on an already published job instead of leaving it to the lease', async () => {
      repository.publish.mockResolvedValue(published());
      operations.complete.mockResolvedValue(false);

      await sut.run(job());

      expect(operations.acknowledgeCancel).toHaveBeenCalledWith(PUBLISH, 'claim-p', { released: true });
    });

    it('resumes durable follow-ups without republishing when an earlier attempt already published', async () => {
      repository.getById.mockResolvedValue(
        versionRow({ state: StudioExportVersionState.Published, version: 2, resultAssetId: 'asset-new' }),
      );

      await sut.run(job());

      expect(repository.publish).not.toHaveBeenCalled();
      expect(operations.complete).toHaveBeenCalledWith(
        PUBLISH,
        'claim-p',
        { resultAssetId: 'asset-new' },
        undefined,
        true,
      );
    });
  });

  describe('settleStudioExportPublication', () => {
    it('rethrows when the version did not commit, and never for a refusal', async () => {
      const repo = { getById: vi.fn().mockResolvedValue(versionRow()), getSources: vi.fn() };
      await expect(
        settleStudioExportPublication(repo, VERSION, PUBLISH, () => Promise.reject(new Error('lost'))),
      ).rejects.toThrow('lost');
      await expect(
        settleStudioExportPublication(repo, VERSION, PUBLISH, () =>
          Promise.reject(new StudioExportRefusal('source-changed', 'changed')),
        ),
      ).rejects.toBeInstanceOf(StudioExportRefusal);
      expect(repo.getById).toHaveBeenCalledTimes(1);
    });

    it('does not claim another job’s publication as its own', async () => {
      const repo = {
        getById: vi
          .fn()
          .mockResolvedValue(versionRow({ state: StudioExportVersionState.Published, publishOperationId: 'other' })),
        getSources: vi.fn(),
      };
      await expect(
        settleStudioExportPublication(repo, VERSION, PUBLISH, () => Promise.reject(new Error('lost'))),
      ).rejects.toThrow('lost');
    });
  });

  describe('download', () => {
    const projectResult = (overrides: Partial<StudioExportVersion> = {}) =>
      versionRow({
        state: StudioExportVersionState.Published,
        scope: StudioExportScope.Project,
        outputPath: '/data/exports/o/studio-exports/versions/v.mp4',
        privacy: { lockReason: null },
        ...overrides,
      });

    beforeEach(() => {
      repository.getSources.mockResolvedValue([
        sourceRow(),
        sourceRow({
          key: 'shared',
          resourceId: SHARED_CLIP,
          assetId: SHARED_CLIP,
          ownerId: PARTNER,
          sourceAccess: 'shared',
        }),
      ]);
    });

    it('serves the file only while every source is still available to the owner', async () => {
      repository.getForOwner.mockResolvedValue(projectResult());
      access.asset.checkAlbumAccess.mockResolvedValue(new Set([SHARED_CLIP]));

      await expect(sut.download(auth(), VERSION)).resolves.toEqual(
        expect.objectContaining({ path: '/data/exports/o/studio-exports/versions/v.mp4' }),
      );

      access.asset.checkAlbumAccess.mockResolvedValue(new Set());
      await expect(sut.download(auth(), VERSION)).rejects.toBeInstanceOf(NotFoundException);
    });

    it("stops serving the file once one of the owner's own sources is trashed or offline", async () => {
      repository.getForOwner.mockResolvedValue(projectResult());
      access.asset.checkAlbumAccess.mockResolvedValue(new Set([SHARED_CLIP]));
      repository.getAvailableSourceIds.mockResolvedValue(new Set([SHARED_CLIP]));

      await expect(sut.download(auth(), VERSION)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('answers a Locked result only in an unlocked session, and a library result never', async () => {
      access.asset.checkAlbumAccess.mockResolvedValue(new Set([SHARED_CLIP]));
      repository.getForOwner.mockResolvedValue(projectResult({ privacy: { lockReason: AssetLockReason.Marked } }));
      await expect(sut.download(auth(), VERSION)).rejects.toBeInstanceOf(NotFoundException);
      await expect(sut.download(elevated(), VERSION)).resolves.toBeDefined();

      repository.getForOwner.mockResolvedValue(projectResult({ scope: StudioExportScope.Library }));
      await expect(sut.download(elevated(), VERSION)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('answers a Locked result only to an unlocked session, with its asset', async () => {
      repository.getForOwner.mockResolvedValue(
        projectResult({
          scope: StudioExportScope.Library,
          resultAssetId: 'asset-new',
          privacy: { lockReason: 'marked' },
        }),
      );
      await expect(sut.get(auth(), VERSION)).rejects.toBeInstanceOf(NotFoundException);
      const shown = await sut.get(elevated(), VERSION);
      expect(shown).toEqual(expect.objectContaining({ resultAssetId: 'asset-new', locked: true }));
    });
  });

  describe('saveToLibrary', () => {
    const kept = `/data/exports/${OWNER}/studio-exports/versions/${VERSION}.mp4`;
    const projectResult = (overrides: Partial<StudioExportVersion> = {}) =>
      versionRow({
        state: StudioExportVersionState.Published,
        scope: StudioExportScope.Project,
        outputPath: kept,
        privacy: { lockReason: null },
        ...overrides,
      });
    const saved = (assetId = 'asset-saved') => ({
      version: projectResult({ scope: StudioExportScope.Library, resultAssetId: assetId }),
      createdAssetId: assetId,
      reusedAssetId: null,
    });

    beforeEach(() => {
      repository.saveToLibrary = vi.fn<StudioExportRepository['saveToLibrary']>();
      repository.getById.mockResolvedValue(undefined);
      repository.restoreLibrarySaveFiles = vi.fn(async (input) => {
        await input.files!.rollback();
        return true;
      });
      storage.checkFileExists.mockImplementation((path) => Promise.resolve(path === kept));
      vi.spyOn(ownerPaths, 'assertOwnerRestorePath').mockResolvedValue();
      vi.spyOn(ownerPaths, 'assertOwnerRestoreFile').mockResolvedValue();
      vi.spyOn(ownerPaths, 'captureOwnerRestoreFile').mockResolvedValue({
        identity: 'synthetic-inode',
        sha256: 'ab'.repeat(32),
        size: 1024n,
      });
      vi.mocked(fs.open).mockResolvedValue({
        sync: vi.fn().mockResolvedValue(undefined),
        close: vi.fn().mockResolvedValue(undefined),
      } as never);
      storage.stat = vi.fn((path: string) =>
        path === kept ? Promise.resolve({ size: 1024, isFile: () => true }) : Promise.reject(new Error('ENOENT')),
      );
    });

    afterEach(() => {
      vi.mocked(ownerPaths.assertOwnerRestorePath).mockRestore();
      vi.mocked(ownerPaths.assertOwnerRestoreFile).mockRestore();
      vi.mocked(ownerPaths.captureOwnerRestoreFile).mockRestore();
      vi.mocked(fs.open).mockRestore();
    });

    const accept = () =>
      repository.saveToLibrary.mockImplementation(async (input, scheduleMetadata) => {
        await input.files!.move();
        const result = saved();
        await scheduleMetadata!({ isTransaction: true } as never, result.createdAssetId);
        return result;
      });

    it('asks to try again while an external original is still being read (FL-2511)', async () => {
      repository.getForOwner.mockResolvedValue(projectResult());
      resources.verifiedExternalPaths.mockRejectedValue(new StudioSourcesNotReadyError());
      await expect(sut.saveToLibrary(auth(), VERSION)).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(repository.saveToLibrary).not.toHaveBeenCalled();
    });

    it('moves the kept file into the library as a new asset of the owner, only when asked', async () => {
      repository.getForOwner.mockResolvedValue(projectResult());
      accept();

      const result = await sut.saveToLibrary(auth(), VERSION);

      const input = repository.saveToLibrary.mock.calls[0][0];
      expect(input).toEqual(
        expect.objectContaining({
          versionId: VERSION,
          ownerId: OWNER,
          nsfwHiding: true,
          assetType: AssetType.Video,
          originalFileName: 'Lake trip.mp4',
          sources: [expect.objectContaining({ assetId: CLIP })],
          externalPaths: new Map([[CLIP, '/films/clip.mp4']]),
        }),
      );
      expect(input.path).toContain('/upload/');
      expect(storage.rename).toHaveBeenCalledWith(kept, input.path);
      expect(jobs.queueInTransaction).toHaveBeenCalledWith(expect.objectContaining({ isTransaction: true }), {
        name: JobName.AssetExtractMetadata,
        data: { id: 'asset-saved', source: 'upload' },
      });
      expect(result).toEqual(
        expect.objectContaining({ scope: StudioExportScope.Library, resultAssetId: 'asset-saved' }),
      );
    });

    it('saves a retained still as an image with its still filename and canonical identity', async () => {
      repository.getForOwner.mockResolvedValue(projectResult({ outputContentType: 'image/jpeg' }));
      accept();
      await sut.saveToLibrary(auth(), VERSION);
      expect(repository.saveToLibrary).toHaveBeenCalledWith(
        expect.objectContaining({
          assetType: AssetType.Image,
          originalFileName: 'Lake trip_still.jpg',
          checksum: Buffer.from('ab'.repeat(32), 'hex'),
          sizeInBytes: 1024,
        }),
        expect.any(Function),
      );
    });

    it('answers a result already in the library with it again', async () => {
      repository.getForOwner.mockResolvedValue(
        projectResult({ scope: StudioExportScope.Library, resultAssetId: 'asset-saved' }),
      );
      await expect(sut.saveToLibrary(auth(), VERSION)).resolves.toEqual(
        expect.objectContaining({ resultAssetId: 'asset-saved' }),
      );
      expect(repository.saveToLibrary).not.toHaveBeenCalled();
      expect(storage.rename).not.toHaveBeenCalled();
    });

    it('refuses a result that is not published or whose file is gone', async () => {
      repository.getForOwner.mockResolvedValue(projectResult({ state: StudioExportVersionState.Staged }));
      await expect(sut.saveToLibrary(auth(), VERSION)).rejects.toBeInstanceOf(ConflictException);
      repository.getForOwner.mockResolvedValue(projectResult({ outputRemovedAt: new Date() } as never));
      await expect(sut.saveToLibrary(auth(), VERSION)).rejects.toBeInstanceOf(ConflictException);
      expect(repository.saveToLibrary).not.toHaveBeenCalled();
    });

    it('never makes media shared with the owner into a permanent copy', async () => {
      repository.getForOwner.mockResolvedValue(projectResult());
      repository.getSources.mockResolvedValue([
        sourceRow(),
        sourceRow({ key: 'shared', resourceId: SHARED_CLIP, assetId: SHARED_CLIP, ownerId: PARTNER }),
      ]);
      await expect(sut.saveToLibrary(auth(), VERSION)).rejects.toBeInstanceOf(ConflictException);
      expect(storage.rename).not.toHaveBeenCalled();
    });

    it('returns the file to where it was when the library refuses it', async () => {
      repository.getForOwner.mockResolvedValue(projectResult());
      repository.saveToLibrary.mockImplementation(async (input) => {
        await input.files!.move();
        await input.files!.rollback();
        throw new StudioExportRefusal('quota-exceeded', 'full');
      });

      await expect(sut.saveToLibrary(auth(), VERSION)).rejects.toBeInstanceOf(ConflictException);

      const moved = repository.saveToLibrary.mock.calls[0][0].path;
      expect(storage.rename).toHaveBeenLastCalledWith(moved, kept);
      expect(jobs.queue).not.toHaveBeenCalled();
    });

    it('keeps an accepted library file after its commit acknowledgement is lost', async () => {
      repository.getForOwner.mockResolvedValue(projectResult());
      let committed = saved().version;
      repository.saveToLibrary.mockImplementation(async (input, scheduleMetadata) => {
        await input.files?.move();
        await scheduleMetadata?.({ isTransaction: true } as never, 'asset-saved');
        committed = { ...saved().version, outputPath: input.path };
        throw new Error('commit acknowledgement lost');
      });
      repository.getById.mockImplementation(() => Promise.resolve(committed));

      await expect(sut.saveToLibrary(auth(), VERSION)).resolves.toMatchObject({
        scope: StudioExportScope.Library,
        resultAssetId: 'asset-saved',
      });
      expect(storage.rename.mock.calls.some(([, to]) => to === kept)).toBe(false);
      expect(jobs.queue).not.toHaveBeenCalled();
      expect(jobs.queueInTransaction).toHaveBeenCalledOnce();
      expect(repository.restoreLibrarySaveFiles).not.toHaveBeenCalled();
    });

    it('defers the file transfer until the repository admits it', async () => {
      repository.getForOwner.mockResolvedValue(projectResult());
      repository.saveToLibrary.mockImplementation(async (input) => {
        expect(storage.rename).not.toHaveBeenCalled();
        await input.files!.move();
        return saved();
      });

      await expect(sut.saveToLibrary(auth(), VERSION)).resolves.toMatchObject({ resultAssetId: 'asset-saved' });
    });
  });

  describe('list', () => {
    it('answers a reviewer 403 from the shared owner check (FL-112)', async () => {
      studio.requireOwnedProject.mockRejectedValue(
        new ForbiddenException('Only the owner can export a Studio project'),
      );
      await expect(sut.list(auth(), PROJECT, {})).rejects.toBeInstanceOf(ForbiddenException);
      expect(studio.requireOwnedProject).toHaveBeenCalledWith(
        expect.anything(),
        PROJECT,
        'Only the owner can export a Studio project',
      );
    });

    it('leaves Locked results out of an ordinary session’s list and count, and shows them when unlocked', async () => {
      repository.listForProject.mockResolvedValue({
        items: [versionRow({ state: StudioExportVersionState.Published })],
        total: 1,
      });

      const ordinary = await sut.list(auth(), PROJECT, {});
      expect(repository.listForProject).toHaveBeenLastCalledWith(PROJECT, OWNER, {
        take: 50,
        skip: 0,
        visibility: { revealed: false },
      });
      expect(ordinary.total).toBe(1);

      await sut.list(elevated(), PROJECT, {});
      expect(repository.listForProject).toHaveBeenLastCalledWith(PROJECT, OWNER, {
        take: 50,
        skip: 0,
        visibility: { revealed: true, revealLockedOwnerId: OWNER },
      });
    });

    it('judges a version by its sources as they stand now, for this session (FL-195)', async () => {
      repository.getForOwner.mockResolvedValue(undefined);
      await expect(sut.get(auth(), VERSION)).rejects.toBeInstanceOf(NotFoundException);
      expect(repository.getForOwner).toHaveBeenLastCalledWith(VERSION, OWNER, { revealed: false });
      await expect(sut.download(elevated(), VERSION)).rejects.toBeInstanceOf(NotFoundException);
      expect(repository.getForOwner).toHaveBeenLastCalledWith(VERSION, OWNER, {
        revealed: true,
        revealLockedOwnerId: OWNER,
      });
    });

    it('reads the sources of the whole page in one query', async () => {
      repository.listForProject.mockResolvedValue({
        items: [versionRow({ id: 'v1' }), versionRow({ id: 'v2' })],
        total: 2,
      });

      const listed = await sut.list(auth(), PROJECT, {});

      expect(repository.getSourcesFor).toHaveBeenCalledTimes(1);
      expect(repository.getSourcesFor).toHaveBeenCalledWith(['v1', 'v2']);
      expect(repository.getSources).not.toHaveBeenCalled();
      expect(listed.items.map((item) => item.sourceCount)).toEqual([1, 1]);
    });
  });

  describe('sweep', () => {
    it('cancels orphaned work and its jobs, and settles versions whose jobs ended elsewhere', async () => {
      repository.listOrphanedWork.mockResolvedValue([
        { ...versionRow({ state: StudioExportVersionState.Rendering }), orphanReason: 'owner-unavailable' },
      ]);
      repository.listSettledWork.mockResolvedValue([
        {
          ...versionRow({ id: 'v2', state: StudioExportVersionState.Rendering }),
          jobStatus: MediaOperationStatus.Failed,
        },
        {
          ...versionRow({ id: 'v3', state: StudioExportVersionState.Staged }),
          jobStatus: MediaOperationStatus.Cancelled,
        },
      ]);

      await sut.sweep(new Date());

      expect(repository.cancel).toHaveBeenCalledWith(
        VERSION,
        expect.objectContaining({ errorCode: 'studio_export_owner_unavailable' }),
      );
      expect(operations.requestCancel).toHaveBeenCalledWith(RENDER, OWNER);
      expect(operations.requestCancel).toHaveBeenCalledWith(PUBLISH, OWNER);
      expect(repository.markFailed).toHaveBeenCalledWith('v2', expect.anything());
      expect(repository.cancel).toHaveBeenCalledWith('v3', expect.anything());
    });

    it('keeps sweeping past one version that cannot be settled', async () => {
      repository.listOrphanedWork.mockResolvedValue([
        { ...versionRow({ id: 'o1', state: StudioExportVersionState.Rendering }), orphanReason: 'owner-unavailable' },
        { ...versionRow({ id: 'o2', state: StudioExportVersionState.Rendering }), orphanReason: 'owner-unavailable' },
      ]);
      repository.listSettledWork.mockResolvedValue([
        { ...versionRow({ id: 's1' }), jobStatus: MediaOperationStatus.Failed },
        { ...versionRow({ id: 's2' }), jobStatus: MediaOperationStatus.Failed },
      ]);
      repository.listRemovableOutputs.mockResolvedValue([{ ...versionRow({ id: 'r1' }), role: 'media' }]);
      // the first of each list fails; the rest of the sweep still runs
      repository.cancel.mockRejectedValueOnce(new Error('database busy')).mockResolvedValue(undefined);
      repository.markFailed.mockRejectedValueOnce(new Error('database busy')).mockResolvedValue(undefined);
      repository.markOutputRemoved.mockResolvedValue(undefined);

      await expect(sut.sweep(new Date())).resolves.toBeUndefined();

      expect(repository.cancel.mock.calls.map(([id]) => id)).toEqual(['o1', 'o2']);
      expect(repository.markFailed.mock.calls.map(([id]) => id)).toEqual(['s1', 's2']);
      expect(repository.markOutputRemoved).toHaveBeenCalledWith('r1', expect.any(Function), 'media');
    });
  });
});
