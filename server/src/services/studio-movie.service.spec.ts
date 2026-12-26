import { BadRequestException, ConflictException } from '@nestjs/common';
import { StorageCore } from 'src/cores/storage.core.js';
import {
  AssetType,
  MediaOperationKind,
  MediaOperationStatus,
  MlProcessingSource,
  MlWorkload,
  Permission,
} from 'src/enum.js';
import { MusicUnavailableError } from 'src/repositories/machine-learning.repository.js';
import { MediaOperation, MediaOperationRepository } from 'src/repositories/media-operation.repository.js';
import { StudioMovieService, studioMovieStep } from 'src/services/studio-movie.service.js';
import { requireAccess } from 'src/utils/access.js';
import { selectMlDestination } from 'src/utils/ml-destination.js';
import { writeStudioFallbackWav } from 'src/utils/studio-fallback-music.js';
import {
  StudioYearsCandidate,
  alignedFaceTransform,
  pickStudioYearsPeriods,
  studioYearsPeriodOf,
  studioYearsTooFewMessage,
} from 'src/utils/studio-movie-years.js';
import { StudioMovieAsset } from 'src/utils/studio-movie.js';
import { authStub } from 'test/fixtures/auth.stub.js';

vi.mock('src/utils/ml-destination.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('src/utils/ml-destination.js')>()),
  selectMlDestination: vi.fn(),
}));
vi.mock('src/utils/access.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('src/utils/access.js')>()),
  requireAccess: vi.fn(),
}));
vi.mock('src/utils/studio-fallback-music.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('src/utils/studio-fallback-music.js')>()),
  writeStudioFallbackWav: vi.fn().mockImplementation((_path, options) =>
    Promise.resolve({
      seconds: options.durationSeconds,
      bpm: 92,
      trackId: 'trail-acoustic',
      label: 'Trail Acoustic',
    }),
  ),
}));

const operationId = '0195e2a0-0000-7000-8000-000000000012';
const previousId = '0195e2a0-0000-7000-8000-000000000016';
const claimToken = '0195e2a0-0000-7000-8000-000000000013';
const projectId = '0195e2a0-0000-7000-8000-000000000010';
const albumId = '0195e2a0-0000-4000-8000-000000000020';
const songId = '0195e2a0-0000-4000-8000-000000000021';
const owner = { ...authStub.user1, user: { ...authStub.user1.user, id: '0195e2a0-0000-7000-8000-000000000014' } };
const local = '0195e2a0-0000-4000-8000-000000000031';
const lan = '0195e2a0-0000-4000-8000-000000000032';
const cloud = '0195e2a0-0000-4000-8000-000000000033';

const assetIds = Array.from(
  { length: 12 },
  (_, index) => `0195e2a0-0000-4000-8000-0000000001${String(index).padStart(2, '0')}`,
);
const assets: StudioMovieAsset[] = assetIds.map((id, index) => ({
  id,
  type: index % 4 === 3 ? 'VIDEO' : 'IMAGE',
  fileName: `item-${index}.jpg`,
  takenAt: `2026-07-${String(10 + index).padStart(2, '0')}T10:00:00.000Z`,
  isFavorite: index === 2,
  rating: null,
  durationSeconds: index % 4 === 3 ? 30 : null,
  bestScore: 0.5,
  bestFrameSeconds: null,
  faceCount: 0,
  embedding: null,
}));

const personId = '0195e2a0-0000-4000-8000-000000000040';
/** The photos among the sample assets (every fourth is a video). */
const photoIds = assetIds.filter((_, index) => index % 4 !== 3);
const face = { x: 0.4, y: 0.2, width: 0.2, height: 0.3 };
/** A photo of the person: a large, sharp face seen from the front, unless overridden. */
const candidate = (
  assetId: string,
  day: string,
  overrides: Partial<StudioYearsCandidate> = {},
): StudioYearsCandidate => ({
  assetId,
  fileName: `${assetId}.jpg`,
  day,
  face,
  aspect: 4 / 3,
  bestScore: 0.5,
  eyesOpen: 0.9,
  eyeSharpness: 0.8,
  ...overrides,
});
/** One photo in each of nine years, 2010 to 2018. */
const nineYears = photoIds.map((id, index) => candidate(id, `${2010 + index}-06-15`));
const yearsSnapshot = (overrides: Record<string, unknown> = {}) =>
  snapshotOf({
    assetIds: photoIds,
    sourceName: 'Emma',
    title: 'Emma through the years',
    lengthSeconds: 7.2,
    music: null,
    years: {
      labels: true,
      shots: photoIds.map((assetId, index) => ({
        assetId,
        key: index === 0 ? '2010-03' : String(2010 + index),
        monthly: index === 0,
        face,
        aspect: 4 / 3,
      })),
    },
    ...overrides,
  });

/** Two seconds of clicks at 120 bpm repeated, decoded for the beat finder. */
const clicks = (seconds: number) => {
  const rate = 11_025;
  const samples = new Float32Array(Math.floor(seconds * rate));
  for (let time = 0; time < seconds; time += 0.5) {
    const start = Math.floor(time * rate);
    for (let index = 0; index < 300 && start + index < samples.length; index++) {
      samples[start + index] = Math.exp(-index / 60) * Math.sin(index / 3);
    }
  }
  return samples;
};

const snapshotOf = (overrides: Record<string, unknown> = {}) => ({
  kind: 'studio-movie',
  assetIds,
  sourceName: 'Lake weekend',
  title: '',
  lengthSeconds: 30,
  music: { kind: 'generated', mood: 'calm' },
  version: 1,
  projectId: null,
  kept: null,
  seed: 42,
  ...overrides,
});

const setup = (snapshot: Record<string, unknown> = snapshotOf()) => {
  const operation = {
    id: operationId,
    ownerId: owner.user.id,
    projectId: null,
    claimToken,
    kind: MediaOperationKind.StudioMovie,
    status: MediaOperationStatus.Preparing,
    claimExpiresAt: new Date(Date.now() + 120_000),
    progress: 0,
    error: null,
    result: null,
    snapshot,
  } as unknown as MediaOperation;
  const query = { set: vi.fn(), where: vi.fn(), execute: vi.fn().mockResolvedValue([]) };
  query.set.mockReturnValue(query);
  query.where.mockReturnValue(query);
  const tx = { updateTable: vi.fn().mockReturnValue(query) };
  // Like the repository: validation begins only from preparing or rendering (FL-682 found it refused from validating).
  let reported: MediaOperationStatus | undefined;
  const operations = {
    claimNext: vi.fn().mockResolvedValue(null),
    create: vi.fn().mockImplementation((value) => Promise.resolve({ ...value, id: operationId, status: 'queued' })),
    getForWorker: vi.fn().mockResolvedValue(operation),
    getForOwner: vi.fn().mockResolvedValue(operation),
    heartbeat: vi.fn().mockResolvedValue(true),
    reportProgress: vi.fn().mockImplementation((_id, _claim, { status }: { status: MediaOperationStatus }) => {
      reported = status;
      return Promise.resolve(true);
    }),
    beginValidation: vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(reported === MediaOperationStatus.Preparing || reported === MediaOperationStatus.Rendering),
      ),
    fail: vi.fn().mockResolvedValue('failed'),
    acknowledgeCancel: vi.fn().mockResolvedValue(true),
    publishValidated: vi
      .fn()
      .mockImplementation((_id, _claim, publish: Parameters<MediaOperationRepository['publishValidated']>[2]) =>
        publish(tx as never).then((accepted) => (accepted ? 'completed' : 'rejected')),
      ),
  };
  const movies = {
    getAlbumAssetIds: vi.fn().mockResolvedValue(assetIds),
    getMemoryAssetIds: vi.fn().mockResolvedValue(assetIds),
    getMovieAssets: vi.fn().mockResolvedValue(assets),
    getYearsPerson: vi.fn().mockResolvedValue({ name: 'Emma', birthDate: null, birthIsGuess: false }),
    getYearsCandidates: vi.fn().mockResolvedValue(nineYears),
    getSong: vi.fn().mockResolvedValue({
      id: songId,
      type: AssetType.Audio,
      name: 'Home Again',
      durationSeconds: 214,
      originalPath: '/library/home-again.mp3',
    }),
    listSongs: vi.fn().mockResolvedValue([]),
    probeAudioSeconds: vi.fn().mockResolvedValue(214),
    encodeMusic: vi.fn().mockResolvedValue(undefined),
    decodeForBeats: vi.fn().mockImplementation((_path, seconds) => Promise.resolve(clicks(seconds))),
  };
  const studio = {
    requireOwnedProject: vi.fn().mockResolvedValue({}),
    create: vi.fn().mockResolvedValue({ id: projectId }),
    acquireLease: vi.fn().mockResolvedValue({}),
    releaseLease: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
    get: vi.fn().mockResolvedValue({ id: projectId, revision: 0, lease: { heldByAnother: false } }),
    save: vi.fn().mockResolvedValue({ revision: 1 }),
  };
  const imports = { upload: vi.fn().mockResolvedValue({ id: 'import' }) };
  const catalog = {
    getMediaFacts: vi.fn().mockImplementation((_auth, id: string) => {
      const asset = assets.find((item) => item.id === id)!;
      return Promise.resolve(
        asset.type === 'VIDEO'
          ? { width: 1920, height: 1080, fps: 30, durationSeconds: 30, frameCount: 900, hasAudio: true }
          : { width: 4000, height: 3000, fps: 0, durationSeconds: 0, frameCount: null, hasAudio: false },
      );
    }),
  };
  const users = { get: vi.fn().mockResolvedValue(owner.user) };
  const storage = {
    mkdirSync: vi.fn(),
    unlink: vi.fn().mockResolvedValue(undefined),
    unlinkIfExists: vi.fn().mockResolvedValue(undefined),
    unlinkDir: vi.fn().mockResolvedValue(undefined),
    stat: vi.fn().mockResolvedValue({ size: 1234 }),
  };
  const machineLearning = {
    generateMusic: vi.fn().mockImplementation((_selection, options, _path, _signal, onProgress) => {
      onProgress(50, 100);
      return Promise.resolve({ seconds: options.durationSeconds });
    }),
  };
  const mlDestinations = {
    resolveRoute: vi.fn().mockResolvedValue([
      { source: MlProcessingSource.Local, destinationId: local, desktopPool: false, available: true },
      { source: MlProcessingSource.Desktops, destinationId: lan, desktopPool: false, available: true },
      { source: MlProcessingSource.Cloud, destinationId: cloud, desktopPool: false, available: true },
    ]),
  };
  const seenLabels = { outdoors: vi.fn().mockResolvedValue({ outdoors: [1, 0], indoors: [0, 1] }) };
  vi.mocked(selectMlDestination).mockImplementation((_deps, request) =>
    Promise.resolve({
      destinationId: request.destinationId,
      workload: MlWorkload.StudioAi,
      endpoint: { url: 'http://ml' },
    } as never),
  );
  vi.mocked(requireAccess).mockResolvedValue(undefined as never);
  const logger = { setContext: vi.fn(), warn: vi.fn(), log: vi.fn() };
  const sut = new StudioMovieService(
    logger as never,
    {} as never,
    operations as never,
    movies as never,
    studio as never,
    imports as never,
    catalog as never,
    users as never,
    storage as never,
    machineLearning as never,
    mlDestinations as never,
    seenLabels as never,
  );
  return {
    sut,
    operation,
    operations,
    movies,
    studio,
    imports,
    catalog,
    storage,
    machineLearning,
    mlDestinations,
    seenLabels,
    query,
  };
};

const run = async (context: ReturnType<typeof setup>) => {
  await context.sut.run({ operation: context.operation, claimToken });
};

describe(StudioMovieService.name, () => {
  beforeAll(() => StorageCore.setMediaLocation('/data'));
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('create', () => {
    it('queues a movie of an album the person can read', async () => {
      const { sut, operations, movies } = setup();
      await expect(
        sut.create(owner, { albumId, lengthSeconds: 60, music: 'generated', mood: 'warm', sourceName: 'Lake weekend' }),
      ).resolves.toEqual({ id: operationId, status: 'queued' });
      expect(requireAccess).toHaveBeenCalledWith({}, { auth: owner, permission: Permission.AlbumRead, ids: [albumId] });
      expect(movies.getAlbumAssetIds).toHaveBeenCalledWith(albumId);
      const created = operations.create.mock.calls[0][0];
      expect(created).toMatchObject({
        kind: MediaOperationKind.StudioMovie,
        ownerId: owner.user.id,
        label: 'Lake weekend',
        projectId: null,
        snapshot: {
          kind: 'studio-movie',
          assetIds,
          lengthSeconds: 60,
          music: { kind: 'generated', mood: 'warm' },
          version: 1,
          projectId: null,
          kept: null,
        },
      });
    });

    it('keeps the wish for outdoor shots with a 5 minute movie', async () => {
      const { sut, operations } = setup();
      const dto = { albumId, lengthSeconds: 300, music: 'generated', mood: 'warm' } as const;
      await sut.create(owner, { ...dto, preferOutdoors: true });
      await sut.create(owner, dto);
      const [wanted, plain] = operations.create.mock.calls.map(([value]) => value);
      expect(wanted).toMatchObject({
        settings: { preferOutdoors: true },
        snapshot: { lengthSeconds: 300, preferOutdoors: true },
      });
      expect(plain.snapshot).not.toHaveProperty('preferOutdoors');
    });

    it('leaves out the owner’s own items their session does not show', async () => {
      const { sut, movies } = setup();
      const hiddenContent = {
        userId: owner.user.id,
        includeNsfw: true,
        tagIds: [],
        personIds: ['0195e2a0-0000-7000-8000-0000000000ff'],
        petIds: [],
        scope: 'owned' as const,
      };
      await sut.create({ ...owner, hiddenContent }, { albumId, lengthSeconds: 60, music: 'generated', mood: 'warm' });
      expect(movies.getMovieAssets).toHaveBeenCalledWith(assetIds, owner.user.id, { hiddenContent });
    });

    it('checks every selected item and refuses a source with nothing to use', async () => {
      const { sut, movies } = setup();
      movies.getMovieAssets.mockResolvedValue([]);
      await expect(
        sut.create(owner, { assetIds: assetIds.slice(0, 2), lengthSeconds: 30, music: 'generated', mood: 'calm' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(requireAccess).toHaveBeenCalledWith(
        {},
        { auth: owner, permission: Permission.AssetRead, ids: assetIds.slice(0, 2) },
      );
    });

    it('takes a song only from the person’s own library', async () => {
      const { sut, movies, operations } = setup();
      movies.getSong.mockResolvedValue(undefined);
      await expect(
        sut.create(owner, { albumId, lengthSeconds: 60, music: 'song', songAssetId: songId }),
      ).rejects.toThrow('That song is not in your library');
      expect(operations.create).not.toHaveBeenCalled();
    });

    it('makes another version in the same project and keeps the same music', async () => {
      const context = setup();
      const previous = {
        ...context.operation,
        id: previousId,
        status: MediaOperationStatus.Completed,
        snapshot: snapshotOf({ lengthSeconds: 60, music: { kind: 'generated', mood: 'warm' } }),
        result: {
          projectId,
          revision: 1,
          version: 1,
          title: 'Lake weekend',
          sourceName: 'Lake weekend',
          lengthSeconds: 60,
          bpm: 92,
          bars: [0, 2.6],
          beats: [0, 0.65, 1.3],
          downbeat: 1,
          shots: [],
          music: 'generated',
          mood: 'warm',
          musicName: '',
          musicImportId: '0195e2a0-0000-4000-8000-0000000000aa',
          musicSeconds: 60,
        },
      };
      context.operations.getForOwner.mockResolvedValue(previous);
      await context.sut.create(owner, { albumId, lengthSeconds: 60, music: 'generated', mood: 'warm', previousId });
      const { snapshot, projectId: created } = context.operations.create.mock.calls[0][0];
      expect(created).toBe(projectId);
      expect(snapshot).toMatchObject({
        version: 2,
        projectId,
        kept: { importId: '0195e2a0-0000-4000-8000-0000000000aa', seconds: 60, beats: { bpm: 92, downbeat: 1 } },
      });

      // another mood makes new music
      context.operations.create.mockClear();
      await context.sut.create(owner, { albumId, lengthSeconds: 60, music: 'generated', mood: 'upbeat', previousId });
      expect(context.operations.create.mock.calls[0][0].snapshot.kept).toBeNull();
    });
  });

  describe('run', () => {
    it('asks smart search about outdoors only when wanted, and makes the movie without it', async () => {
      const plain = setup();
      await run(plain);
      expect(plain.seenLabels.outdoors).not.toHaveBeenCalled();

      const wanted = setup(snapshotOf({ preferOutdoors: true }));
      wanted.seenLabels.outdoors.mockResolvedValue(undefined);
      await run(wanted);
      expect(wanted.seenLabels.outdoors).toHaveBeenCalledOnce();
      expect(wanted.studio.save).toHaveBeenCalled();
    });

    it('makes music on this server first, keeps it with the project and saves the cut', async () => {
      const context = setup();
      await run(context);

      expect(context.mlDestinations.resolveRoute).toHaveBeenCalledWith(MlWorkload.StudioAi);
      expect(context.machineLearning.generateMusic).toHaveBeenCalledOnce();
      expect(vi.mocked(selectMlDestination).mock.calls[0][1]).toMatchObject({
        destinationId: local,
        jobName: 'studio-movie',
      });
      expect(context.machineLearning.generateMusic.mock.calls[0][1]).toMatchObject({ durationSeconds: 30, seed: 42 });
      expect(context.machineLearning.generateMusic.mock.calls[0][1].prompt).toMatch(/piano/);

      expect(context.studio.create).toHaveBeenCalledWith(
        expect.objectContaining({ user: expect.objectContaining({ id: owner.user.id }) }),
        {
          name: 'Lake weekend',
          clientId: `studio-movie:${operationId}`,
          requestKey: `studio-movie:${operationId}`,
        },
      );
      const upload = context.imports.upload.mock.calls[0];
      expect(upload[1]).toBe(projectId);
      expect(upload[3]).toMatchObject({ mimetype: 'audio/mp4', originalname: 'Lake weekend music.m4a', size: 1234 });
      expect(upload[3].path).toMatch(/\/studio-imports\/incoming\/[\da-f-]{36}\.upload$/);

      const saved = context.studio.save.mock.calls[0][2];
      expect(saved).toMatchObject({ expectedRevision: 0, clientId: `studio-movie:${operationId}` });
      const graph = saved.envelope.graph;
      const shots = graph.timeline.items.filter((item: { trackId: string }) => item.trackId === 'v2');
      expect(shots.length).toBeGreaterThan(3);
      // after the first, every shot starts on a bar of the 120 bpm music: one grid of two-second bars
      expect(shots[0].from).toBe(0);
      const phase = shots[1].from % 60;
      for (const shot of shots.slice(1)) {
        // within two frames: the tempo found is a hair off the clicks' 120 bpm
        const offset = (((shot.from - phase) % 60) + 60) % 60;
        expect(Math.min(offset, 60 - offset)).toBeLessThanOrEqual(2);
      }
      const music = graph.timeline.items.find((item: { trackId: string }) => item.trackId === 'a2');
      expect(music).toMatchObject({ mediaId: upload[2], audioFadeOut: 2, durationInFrames: 900 });

      expect(context.query.set).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId,
          result: expect.objectContaining({
            projectId,
            version: 1,
            revision: 1,
            lengthSeconds: 30,
            music: 'generated',
            mood: 'calm',
          }),
        }),
      );
      expect(context.studio.releaseLease).toHaveBeenCalledWith(expect.anything(), projectId, {
        clientId: `studio-movie:${operationId}`,
      });
      expect(context.operations.fail).not.toHaveBeenCalled();
    });

    it('passes over a computer that cannot make music, never sends to Frameleaf Cloud, and falls back to the built-in soundtrack', async () => {
      const context = setup(snapshotOf({ styleTemplate: 'postcard' }));
      context.machineLearning.generateMusic
        .mockRejectedValueOnce(new MusicUnavailableError('The worker cannot make music (404)'))
        .mockRejectedValueOnce(new MusicUnavailableError('The worker cannot make music (503)'));
      await run(context);
      expect(vi.mocked(selectMlDestination).mock.calls.map((call) => call[1].destinationId)).toEqual([local, lan]);
      expect(vi.mocked(writeStudioFallbackWav)).toHaveBeenCalledWith(
        expect.stringMatching(/music\.wav$/),
        expect.objectContaining({ durationSeconds: 30, styleTemplate: 'postcard', mood: 'calm' }),
      );
      expect(context.operations.fail).not.toHaveBeenCalled();
      expect(context.query.set).toHaveBeenCalledWith(
        expect.objectContaining({
          result: expect.objectContaining({
            music: 'generated',
            styleTemplate: 'postcard',
            musicSource: 'builtin',
          }),
        }),
      );
    });

    it('falls back to the next candidate and built-in soundtrack on ML busy, 5xx, network, or stream errors', async () => {
      const context = setup(snapshotOf({ styleTemplate: 'postcard' }));
      context.machineLearning.generateMusic
        .mockRejectedValueOnce(new Error('The music worker answered 500'))
        .mockRejectedValueOnce(new TypeError('fetch failed'));
      await run(context);
      expect(vi.mocked(selectMlDestination).mock.calls.map((call) => call[1].destinationId)).toEqual([local, lan]);
      expect(context.storage.unlinkIfExists).toHaveBeenCalledTimes(2);
      expect(context.storage.unlinkIfExists).toHaveBeenCalledWith(expect.stringMatching(/music\.wav$/));
      expect(vi.mocked(writeStudioFallbackWav)).toHaveBeenCalledWith(
        expect.stringMatching(/music\.wav$/),
        expect.objectContaining({ durationSeconds: 30, styleTemplate: 'postcard', mood: 'calm' }),
      );
      expect(context.operations.fail).not.toHaveBeenCalled();
    });

    it('rethrows instead of falling back when music generation is aborted by cancellation', async () => {
      const context = setup();
      const abortController = new AbortController();
      abortController.abort(new Error('cancelled'));
      context.machineLearning.generateMusic.mockRejectedValueOnce(abortController.signal.reason);
      await expect(
        (
          context.sut as unknown as {
            generate: (
              jobId: string,
              ownerId: string,
              options: { prompt: string; durationSeconds: number; seed: number; mood: 'calm' },
              wavPath: string,
              signal: AbortSignal,
              onProgress: () => void,
            ) => Promise<unknown>;
          }
        ).generate(
          operationId,
          owner.user.id,
          { prompt: 'calm', durationSeconds: 30, seed: 1, mood: 'calm' },
          '/tmp/music.wav',
          abortController.signal,
          () => {},
        ),
      ).rejects.toThrow('cancelled');
      expect(vi.mocked(writeStudioFallbackWav)).not.toHaveBeenCalled();
    });

    it('cleans up partial incoming audio file when encodeMusic fails before upload', async () => {
      const context = setup();
      context.movies.encodeMusic.mockRejectedValueOnce(new Error('ffmpeg exited 1'));
      await run(context);
      expect(context.storage.unlinkIfExists).toHaveBeenCalledWith(
        expect.stringMatching(/\/studio-imports\/incoming\/[\da-f-]{36}\.upload$/),
      );
      expect(context.imports.upload).not.toHaveBeenCalled();
      expect(context.operations.fail).toHaveBeenCalled();
    });

    it('leaves the project alone when the person opened it while a song could not be read', async () => {
      const context = setup(
        snapshotOf({ music: { kind: 'song', assetId: songId, name: 'Beach', seconds: 40, video: true } }),
      );
      context.movies.probeAudioSeconds.mockResolvedValue(null);
      context.studio.get.mockResolvedValue({ id: projectId, revision: 0, lease: { heldByAnother: true } });
      await run(context);
      expect(context.operations.fail).toHaveBeenCalled();
      expect(context.studio.remove).not.toHaveBeenCalled();
    });

    it('takes the project again before saving, as the music can outlast the lease', async () => {
      const context = setup();
      await run(context);
      const [made] = context.machineLearning.generateMusic.mock.invocationCallOrder;
      const [saved] = context.studio.save.mock.invocationCallOrder;
      const taken = context.studio.acquireLease.mock.invocationCallOrder.at(-1)!;
      expect(taken).toBeGreaterThan(made);
      expect(taken).toBeLessThan(saved);
    });

    it('uses a home computer when this server is not available', async () => {
      const context = setup();
      context.mlDestinations.resolveRoute.mockResolvedValue([
        { source: MlProcessingSource.Local, destinationId: local, desktopPool: false, available: false },
        { source: MlProcessingSource.Desktops, destinationId: lan, desktopPool: false, available: true },
      ]);
      await run(context);
      expect(vi.mocked(selectMlDestination).mock.calls.map((call) => call[1].destinationId)).toEqual([lan]);
      expect(context.operations.fail).not.toHaveBeenCalled();
    });

    it('ends the movie with a song shorter than the chosen length', async () => {
      const context = setup(
        snapshotOf({
          lengthSeconds: 60,
          music: { kind: 'song', assetId: songId, name: 'Home Again', seconds: 42, video: false },
        }),
      );
      context.movies.probeAudioSeconds.mockResolvedValue(42);
      await run(context);
      expect(context.machineLearning.generateMusic).not.toHaveBeenCalled();
      expect(context.movies.encodeMusic).toHaveBeenCalledWith(
        '/library/home-again.mp3',
        expect.any(String),
        42,
        expect.anything(),
      );
      const graph = context.studio.save.mock.calls[0][2].envelope.graph;
      const music = graph.timeline.items.find((item: { trackId: string }) => item.trackId === 'a2');
      expect(music.durationInFrames).toBe(42 * 30);
      expect(music.audioFadeOut).toBeUndefined();
      const lastShot = graph.timeline.items.findLast((item: { trackId: string }) => item.trackId === 'v2');
      expect(lastShot.from + lastShot.durationInFrames).toBe(42 * 30);
    });

    it('fades a longer song out over the last two seconds', async () => {
      const context = setup(
        snapshotOf({ music: { kind: 'song', assetId: songId, name: 'Home Again', seconds: 214, video: false } }),
      );
      await run(context);
      const graph = context.studio.save.mock.calls[0][2].envelope.graph;
      const music = graph.timeline.items.find((item: { trackId: string }) => item.trackId === 'a2');
      expect(music).toMatchObject({ durationInFrames: 900, audioFadeOut: 2, sourceDuration: 214 * 30 });
    });

    it('refuses a video with no sound as the song', async () => {
      const context = setup(
        snapshotOf({ music: { kind: 'song', assetId: songId, name: 'Beach', seconds: 40, video: true } }),
      );
      context.movies.probeAudioSeconds.mockResolvedValue(null);
      await run(context);
      expect(context.operations.fail).toHaveBeenCalledWith(
        operationId,
        claimToken,
        expect.objectContaining({ error: 'That video has no sound to use as music' }),
        { retry: false },
      );
    });

    it('saves another version as the next revision, so the earlier cut stays in the history', async () => {
      const kept = {
        key: 'generated:calm:30',
        importId: '0195e2a0-0000-4000-8000-0000000000aa',
        seconds: 30,
        beats: { bpm: 120, beats: Array.from({ length: 61 }, (_, index) => index / 2), downbeat: 0 },
        name: '',
      };
      const context = setup(snapshotOf({ version: 2, projectId, kept }));
      context.studio.get.mockResolvedValue({ id: projectId, revision: 3 });
      context.studio.save.mockResolvedValue({ revision: 4 });
      await run(context);
      expect(context.studio.create).not.toHaveBeenCalled();
      expect(context.studio.acquireLease).toHaveBeenCalledWith(expect.anything(), projectId, {
        clientId: `studio-movie:${operationId}`,
      });
      // the same music is reused, not made again
      expect(context.machineLearning.generateMusic).not.toHaveBeenCalled();
      expect(context.imports.upload).not.toHaveBeenCalled();
      expect(context.studio.save.mock.calls[0][2].expectedRevision).toBe(3);
      expect(context.query.set).toHaveBeenCalledWith(
        expect.objectContaining({ result: expect.objectContaining({ version: 2, revision: 4 }) }),
      );
    });

    it('asks to close the movie in Studio when the editor holds it', async () => {
      const context = setup(snapshotOf({ version: 2, projectId }));
      context.studio.acquireLease.mockRejectedValue(new ConflictException('lease-held'));
      await run(context);
      expect(context.studio.save).not.toHaveBeenCalled();
      expect(context.operations.fail).toHaveBeenCalledWith(
        operationId,
        claimToken,
        expect.objectContaining({ error: 'Close this movie in Studio, then try another version' }),
        { retry: false },
      );
      // another version never takes the person's own project away
      expect(context.studio.remove).not.toHaveBeenCalled();
    });

    it('stops when the job is cancelled from Activity', async () => {
      const context = setup();
      context.operations.getForWorker.mockResolvedValue({
        ...context.operation,
        status: MediaOperationStatus.Cancelling,
      });
      await run(context);
      expect(context.operations.acknowledgeCancel).toHaveBeenCalled();
      expect(context.studio.save).not.toHaveBeenCalled();
    });
  });

  describe('through the years', () => {
    const request = { personId, template: 'through-the-years' as const };

    it('picks the best face of each year, oldest first, from one read of the person’s photos', async () => {
      const { sut, movies, operations } = setup();
      movies.getYearsCandidates.mockResolvedValue([
        ...nineYears.toReversed(),
        // 2012 again: a small face, then a face seen from the side, then a blurred one; none beats the first.
        candidate('small', '2012-01-02', { face: { x: 0.45, y: 0.4, width: 0.05, height: 0.07 } }),
        candidate('turned', '2012-03-04', { eyesOpen: null, eyeSharpness: null }),
        candidate('blurred', '2012-05-06', { eyeSharpness: 0.1, bestScore: 0.2 }),
        // 2019: the larger, sharper face wins over the one found first.
        candidate('later-small', '2019-02-01', { face: { x: 0.45, y: 0.4, width: 0.08, height: 0.1 } }),
        candidate('later-large', '2019-09-01', { bestScore: 0.9 }),
        candidate('no-day', 'unknown'),
        // 2009 has only a face too small to line up (under 8% of the photo's shorter side): the year is skipped.
        candidate('tiny-only', '2009-05-05', { face: { x: 0.48, y: 0.4, width: 0.03, height: 0.03 } }),
        // ...measured against the shorter side: 7% of the height of an upright photo is over 8% of its width.
        candidate('upright', '2020-05-05', { aspect: 3 / 4, face: { x: 0.45, y: 0.4, width: 0.09, height: 0.07 } }),
      ]);

      await expect(sut.create(owner, request)).resolves.toEqual({ id: operationId, status: 'queued' });

      expect(requireAccess).toHaveBeenCalledWith(
        {},
        { auth: owner, permission: Permission.PersonRead, ids: [personId] },
      );
      expect(movies.getYearsCandidates).toHaveBeenCalledOnce();
      expect(movies.getMovieAssets).not.toHaveBeenCalled();
      const created = operations.create.mock.calls[0][0];
      expect(created).toMatchObject({
        kind: MediaOperationKind.StudioMovie,
        label: 'Emma through the years',
        snapshot: { sourceName: 'Emma', title: 'Emma through the years', music: null, version: 1, projectId: null },
      });
      const shots: Array<{ assetId: string; key: string; monthly: boolean }> = created.snapshot.years.shots;
      expect(shots.map((shot) => shot.key)).toEqual(Array.from({ length: 11 }, (_, index) => String(2010 + index)));
      expect(shots.every((shot) => !shot.monthly)).toBe(true);
      expect(shots[2].assetId).toBe(photoIds[2]);
      expect(shots[9].assetId).toBe('later-large');
      expect(created.snapshot.assetIds).toEqual(shots.map((shot) => shot.assetId));
      expect(created.snapshot.years.labels).toBe(true);
      expect(shots[10].assetId).toBe('upright');
      // eleven photos of 0.8 seconds
      expect(created.snapshot.lengthSeconds).toBe(8.8);
    });

    it('picks a photo for each month while the person is under three, then one a year', async () => {
      const { sut, movies, operations } = setup();
      movies.getYearsPerson.mockResolvedValue({ name: 'Emma', birthDate: '2018-05-10', birthIsGuess: false });
      movies.getYearsCandidates.mockResolvedValue([
        candidate('a', '2018-06-01'),
        candidate('b', '2018-07-04'),
        candidate('b-worse', '2018-07-20', { bestScore: 0.1 }),
        candidate('c', '2019-01-15'),
        candidate('d', '2020-12-25'),
        // 35 months old: still monthly. 37 months old, the same year: the year.
        candidate('e', '2021-04-30'),
        candidate('f', '2021-06-02'),
        candidate('f-worse', '2021-11-02', { eyesOpen: 0.1 }),
        candidate('g', '2022-08-01'),
        candidate('h', '2023-08-01'),
        // before they were born: a wrong date or someone else, so never a period
        candidate('early', '2017-02-01'),
      ]);

      await sut.create(owner, { ...request, yearLabels: false });

      const { years } = operations.create.mock.calls[0][0].snapshot;
      expect(years.labels).toBe(false);
      expect(years.shots.map((shot: { key: string }) => shot.key)).toEqual([
        '2018-06',
        '2018-07',
        '2019-01',
        '2020-12',
        '2021-04',
        '2021',
        '2022',
        '2023',
      ]);
      expect(years.shots.map((shot: { monthly: boolean }) => shot.monthly)).toEqual([
        true,
        true,
        true,
        true,
        true,
        false,
        false,
        false,
      ]);
      expect(years.shots.map((shot: { assetId: string }) => shot.assetId)).toEqual([
        'a',
        'b',
        'c',
        'd',
        'e',
        'f',
        'g',
        'h',
      ]);
    });

    it('keeps photos from before a birth that is a guess', () => {
      const early = candidate('early', '1949-07-01');
      const later = candidate('later', '1960-07-01');
      const keys = (birthIsGuess: boolean) =>
        pickStudioYearsPeriods([early, later], '1950-01-01', birthIsGuess).map(({ key }) => key);
      expect(keys(true)).toEqual(['1949', '1960']);
      expect(keys(false)).toEqual(['1960']);
    });

    it('goes by the whole date of birth: the day before a third birthday is still a month', () => {
      // 2 years 11 months old, though the calendar months are 36 apart.
      expect(studioYearsPeriodOf('2023-06-01', '2020-06-30')).toEqual({ key: '2023-06', monthly: true });
      expect(studioYearsPeriodOf('2023-06-29', '2020-06-30')).toEqual({ key: '2023-06', monthly: true });
      expect(studioYearsPeriodOf('2023-06-30', '2020-06-30')).toEqual({ key: '2023', monthly: false });
      expect(studioYearsPeriodOf('2020-06-30', '2020-06-30')).toEqual({ key: '2020-06', monthly: true });
      // the same month as the birth, but before it
      expect(studioYearsPeriodOf('2020-06-29', '2020-06-30')).toEqual({ key: '2020', monthly: false });
      expect(studioYearsPeriodOf('2023-06-01', null)).toEqual({ key: '2023', monthly: false });
    });

    it('counts months as months when too few periods have photos', async () => {
      const { sut, movies, operations } = setup();
      movies.getYearsPerson.mockResolvedValue({ name: 'Emma', birthDate: '2026-01-10', birthIsGuess: false });
      movies.getYearsCandidates.mockResolvedValue(
        photoIds.slice(0, 6).map((id, index) => candidate(id, `2026-0${index + 2}-15`)),
      );

      await expect(sut.create(owner, request)).rejects.toThrow(
        'Only 6 months have photos of Emma. Through the years needs at least 8.',
      );
      expect(operations.create).not.toHaveBeenCalled();

      const month = { monthly: true };
      const year = { monthly: false };
      expect(studioYearsTooFewMessage('Emma', [month])).toContain('Only 1 month has photos of Emma.');
      expect(studioYearsTooFewMessage('Emma', [month, month, year])).toContain(
        'Only 3 months and years have photos of Emma.',
      );
      expect(studioYearsTooFewMessage('Emma', [year])).toContain('Only 1 year has photos of Emma.');
      expect(studioYearsTooFewMessage('Emma', [])).toContain('Only 0 years have photos of Emma.');
    });

    it('never enlarges a photo past three times its own pixels', () => {
      // A small old scan: filling the frame would take 8.64 times; the face stays centred, only smaller.
      const small = { x: 0.45, y: 0.45, width: 0.1, height: 0.1 };
      expect(alignedFaceTransform({ width: 1920, height: 1080 }, { width: 800, height: 600 }, small)).toEqual({
        x: 0,
        y: -43.2,
        width: 2400,
        height: 1800,
        rotation: 0,
      });
    });

    it('says so in plain words when fewer than 8 periods have photos', async () => {
      const { sut, movies, operations } = setup();
      movies.getYearsPerson.mockResolvedValue({ name: 'Jamie', birthDate: '1984-03-19', birthIsGuess: false });
      movies.getYearsCandidates.mockResolvedValue(nineYears.slice(0, 5));

      await expect(sut.create(owner, request)).rejects.toThrow(
        'Only 5 years have photos of Jamie. Through the years needs at least 8. Name Jamie in more photos, or add older photos, and try again.',
      );
      expect(operations.create).not.toHaveBeenCalled();

      // The dialog shows the same count before anything is asked for.
      const preview = await sut.getYears(owner, personId);
      expect(preview.minimumPeriods).toBe(8);
      expect(preview.periods).toHaveLength(5);
    });

    it('reads only what the session shows of the person’s own library, never Locked or hidden photos', async () => {
      const { sut, movies } = setup();
      const hiddenContent = {
        userId: owner.user.id,
        includeNsfw: true,
        tagIds: [],
        personIds: ['0195e2a0-0000-7000-8000-0000000000ff'],
        petIds: [],
        scope: 'owned' as const,
      };
      await sut.create({ ...owner, hiddenContent }, request);
      // The repository leaves Locked and rule-hidden photos out of this read whatever the session.
      expect(movies.getYearsCandidates).toHaveBeenCalledWith(personId, owner.user.id, { hiddenContent });
      expect(movies.getYearsPerson).toHaveBeenCalledWith(owner.user.id, personId);

      // Someone else's person is refused before any photo is read.
      movies.getYearsCandidates.mockClear();
      movies.getYearsPerson.mockResolvedValue(undefined);
      await expect(sut.create(owner, request)).rejects.toBeInstanceOf(BadRequestException);
      expect(movies.getYearsCandidates).not.toHaveBeenCalled();
    });

    it('previews the photo picked for each period', async () => {
      const { sut } = setup();
      await expect(sut.getYears(owner, personId)).resolves.toEqual({
        periods: nineYears.map((photo, index) => ({
          key: String(2010 + index),
          monthly: false,
          assetId: photo.assetId,
          face,
        })),
        minimumPeriods: 8,
        lengthSeconds: 7.2,
      });
    });

    it('falls back to the built-in soundtrack for Through the years when no music worker is available', async () => {
      const context = setup(yearsSnapshot({ music: { kind: 'generated', mood: 'warm' } }));
      context.mlDestinations.resolveRoute.mockResolvedValue([]);
      await run(context);
      expect(context.operations.fail).not.toHaveBeenCalled();
      expect(vi.mocked(writeStudioFallbackWav)).toHaveBeenCalledWith(
        expect.stringMatching(/music\.wav$/),
        expect.objectContaining({ mood: 'warm' }),
      );
      expect(context.query.set.mock.calls[0][0].result).toMatchObject({
        music: 'generated',
        mood: 'warm',
        musicSource: 'builtin',
      });
    });

    it('lines every face up on the same frame and saves an ordinary project without music', async () => {
      const context = setup(yearsSnapshot());
      // A photo locked or trashed since the movie was asked for is no longer among the usable ones.
      const usable = assets.filter((asset) => asset.id !== photoIds[8]);
      context.movies.getMovieAssets.mockResolvedValue(usable);
      // A sideways photo: stored 3000 x 4000, shown 4000 x 3000 like the picture its face was found on.
      context.catalog.getMediaFacts.mockImplementation((_auth: unknown, id: string) =>
        Promise.resolve(
          id === photoIds[1]
            ? { width: 3000, height: 4000, fps: 0, durationSeconds: 0, frameCount: null, hasAudio: false }
            : { width: 4000, height: 3000, fps: 0, durationSeconds: 0, frameCount: null, hasAudio: false },
        ),
      );
      await run(context);

      expect(context.operations.fail).not.toHaveBeenCalled();
      expect(context.machineLearning.generateMusic).not.toHaveBeenCalled();
      expect(context.imports.upload).not.toHaveBeenCalled();
      expect(context.studio.create).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ name: 'Emma through the years' }),
      );
      const { graph } = context.studio.save.mock.calls[0][2].envelope;
      const photos = graph.timeline.items.filter((item: { type: string }) => item.type === 'image');
      const labels = graph.timeline.items.filter((item: { type: string }) => item.type === 'text');
      expect(photos.map((item: { mediaId: string }) => item.mediaId)).toEqual(photoIds.slice(0, 8));
      // 0.8 seconds each at 30 frames a second, one after the other
      expect(photos.map((item: { from: number }) => item.from)).toEqual([0, 24, 48, 72, 96, 120, 144, 168]);
      expect(photos.every((item: { durationInFrames: number }) => item.durationInFrames === 24)).toBe(true);
      expect(labels.map((item: { text: string }) => item.text)).toEqual([
        'Mar 2010',
        '2011',
        '2012',
        '2013',
        '2014',
        '2015',
        '2016',
        '2017',
      ]);
      expect(graph.timeline.items.some((item: { type: string }) => item.type === 'audio')).toBe(false);
      expect(graph.timeline.transitions).toHaveLength(7);
      expect(graph.timeline.transitions[0]).toMatchObject({ presentation: 'dissolve', durationInFrames: 6 });

      // The face box (centre 0.5, 0.35 of a 4000 x 3000 photo, 0.3 of its height) lands on the frame:
      // 0.48 of the canvas height tall, centred at half its width and 0.46 of its height.
      const expected = { x: 0, y: 216, width: 2304, height: 1728, rotation: 0 };
      expect(alignedFaceTransform({ width: 1920, height: 1080 }, { width: 4000, height: 3000 }, face)).toEqual(
        expected,
      );
      // The sideways photo too: its sides are swapped to the picture as shown before it is placed.
      expect(photos.map((item: { transform: unknown }) => item.transform)).toEqual(photos.map(() => expected));
      expect(photos[1]).toMatchObject({ sourceWidth: 4000, sourceHeight: 3000 });
      const faceHeight = face.height * expected.height;
      const faceCentreY = 540 + expected.y + (face.y + face.height / 2 - 0.5) * expected.height;
      const faceCentreX = 960 + expected.x + (face.x + face.width / 2 - 0.5) * expected.width;
      expect(faceHeight).toBeCloseTo(0.48 * 1080);
      expect(faceCentreY).toBeCloseTo(0.46 * 1080);
      expect(faceCentreX).toBeCloseTo(960);
      // ...written as transform keyframes on each clip, held from its first frame to its last.
      expect(graph.timeline.keyframes).toHaveLength(8);
      const [first] = graph.timeline.keyframes;
      expect(first.itemId).toBe(photos[0].id);
      expect(
        first.properties.map((entry: { property: string; keyframes: Array<{ frame: number; value: number }> }) => [
          entry.property,
          entry.keyframes.map(({ frame, value }) => [frame, value]),
        ]),
      ).toEqual([
        [
          'x',
          [
            [0, 0],
            [23, 0],
          ],
        ],
        [
          'y',
          [
            [0, 216],
            [23, 216],
          ],
        ],
        [
          'width',
          [
            [0, 2304],
            [23, 2304],
          ],
        ],
        [
          'height',
          [
            [0, 1728],
            [23, 1728],
          ],
        ],
      ]);

      const result = context.query.set.mock.calls[0][0].result;
      expect(result).toMatchObject({
        projectId,
        title: 'Emma through the years',
        lengthSeconds: 6.4,
        music: null,
        mood: null,
        musicImportId: null,
        musicSeconds: 0,
        bars: [],
      });
      expect(result.shots).toHaveLength(8);
      expect(result.shots[1]).toEqual({ assetId: photoIds[1], start: 0.8, end: 1.6 });
    });

    it('adds music made for the movie when asked, and leaves the year off when not wanted', async () => {
      const context = setup(
        yearsSnapshot({
          music: { kind: 'generated', mood: 'warm' },
          years: { ...(yearsSnapshot() as unknown as { years: object }).years, labels: false },
        }),
      );
      await run(context);

      expect(context.operations.fail).not.toHaveBeenCalled();
      // nine photos of 0.8 seconds: 7.2 seconds, so eight seconds of music are asked for
      expect(context.machineLearning.generateMusic.mock.calls[0][1]).toMatchObject({ durationSeconds: 8 });
      const { graph } = context.studio.save.mock.calls[0][2].envelope;
      expect(graph.timeline.items.filter((item: { type: string }) => item.type === 'text')).toHaveLength(0);
      const music = graph.timeline.items.find((item: { type: string }) => item.type === 'audio');
      expect(music).toMatchObject({ from: 0, durationInFrames: 216, audioFadeOut: 1.8 });
      expect(context.query.set.mock.calls[0][0].result).toMatchObject({ music: 'generated', mood: 'warm' });
    });
  });

  it('reports its step from its progress', () => {
    expect(studioMovieStep(MediaOperationStatus.Preparing, 0)).toBe('moments');
    expect(studioMovieStep(MediaOperationStatus.Rendering, 40)).toBe('music');
    expect(studioMovieStep(MediaOperationStatus.Rendering, 85)).toBe('cuts');
    expect(studioMovieStep(MediaOperationStatus.Validating, 96)).toBe('title');
    expect(studioMovieStep(MediaOperationStatus.Completed, 100)).toBe('done');
  });
});
