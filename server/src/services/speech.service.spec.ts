import { ServiceUnavailableException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StorageCore } from 'src/cores/storage.core.js';
import { MediaOperationStatus, MlDestinationKind } from 'src/enum.js';
import { TranscriptionUnavailableError } from 'src/repositories/machine-learning.repository.js';
import { MediaOperation } from 'src/repositories/media-operation.repository.js';
import { SPEECH_WAKE_INTERVAL_MS, SpeechService, speechFolder } from 'src/services/speech.service.js';
import { selectMlDestination } from 'src/utils/ml-destination.js';
import { factory } from 'test/small.factory.js';

vi.mock('src/utils/ml-destination.js', () => ({
  admissionRefusalOf: (error: { refusal?: string }) => error.refusal ?? null,
  selectMlDestination: vi.fn().mockResolvedValue({ kind: 'local', id: 'worker' }),
}));
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'frameleaf-speech-unit-'));
  vi.spyOn(StorageCore, 'getFolderLocation').mockReturnValue(root);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});
const setup = async (audio = true, duration = 10) => {
  const input = join(root, 'synthetic.bin');
  await writeFile(input, 'synthetic-only');
  const operation = {
    id: randomUUID(),
    ownerId: randomUUID(),
    assetId: randomUUID(),
    snapshot: { destinationId: randomUUID(), modelFingerprint: 'a'.repeat(64) },
  } as unknown as MediaOperation;
  const claimToken = randomUUID(),
    identity = { model: 'whisper-small', fingerprint: 'a'.repeat(64) };
  const repository = {
    source: vi.fn().mockResolvedValue({
      id: operation.assetId,
      originalPath: input,
      checksum: createHash('sha256').update('synthetic-only').digest(),
    }),
    checkpoint: vi.fn().mockResolvedValue(undefined),
    restart: vi.fn().mockResolvedValue(true),
    saveChunk: vi.fn().mockResolvedValue(true),
    publish: vi.fn().mockResolvedValue(true),
  };
  const operations = {
    heartbeat: vi.fn().mockResolvedValue(true),
    reportProgress: vi.fn().mockResolvedValue(true),
    beginValidation: vi.fn().mockResolvedValue(true),
    getForWorker: vi.fn().mockResolvedValue({ claimToken, status: MediaOperationStatus.Rendering }),
    fail: vi.fn(),
    acknowledgeCancel: vi.fn(),
  };
  const media = { probe: vi.fn().mockResolvedValue({ format: { duration }, audioStreams: audio ? [{}] : [] }) };
  const storage = {
    mkdirSync: (path: string) => mkdirSync(path, { recursive: true }),
    unlinkDir: (path: string, options: Parameters<typeof rm>[1]) => rm(path, options),
  };
  const extractor = {
    extractAudio: vi.fn(async (_source: string, destination: string, _options?: unknown, _signal?: AbortSignal) => {
      await mkdir(join(destination, '..'), { recursive: true });
      await writeFile(destination, 'wav');
    }),
  };
  const ml = {
    transcriptionIdentity: vi.fn().mockResolvedValue(identity),
    transcribe: vi.fn().mockResolvedValue({ info: { ...identity, language: 'en' }, segments: [] }),
    selectV3DesktopPool: vi.fn((selection) => Promise.resolve(selection)),
  };
  const destinations = {
    getById: vi.fn().mockResolvedValue({ kind: MlDestinationKind.Local }),
    getAll: vi.fn().mockResolvedValue([]),
  };
  const websocket = { clientSend: vi.fn() };
  const logger = { setContext: vi.fn(), warn: vi.fn() };
  const service = new SpeechService(
    repository as never,
    operations as never,
    media as never,
    storage as never,
    extractor as never,
    ml as never,
    destinations as never,
    logger as never,
    websocket as never,
  );
  return {
    service,
    operation,
    claimToken,
    repository,
    operations,
    media,
    extractor,
    ml,
    websocket,
    destinations,
    logger,
  };
};
it.each(['persist', 'refresh'] as const)(
  'refuses stale-model search when a known new identity cannot %s',
  async (step) => {
    const f = await setup();
    const old = {
      enabled: true,
      generation: randomUUID(),
      destinationId: randomUUID(),
      modelFingerprint: 'a'.repeat(64),
    };
    const failure = new Error('Model invalidation transaction failed');
    const repository = Object.assign(f.repository, {
      settings: vi.fn().mockResolvedValue(old),
      setModel: vi.fn().mockResolvedValue(undefined),
      status: vi.fn().mockResolvedValue({ indexed: 1, pending: 0, failed: 0 }),
      search: vi.fn().mockResolvedValue({ items: ['old-model transcript'], total: 1 }),
    });
    if (step === 'persist') repository.setModel.mockRejectedValue(failure);
    else repository.settings.mockResolvedValueOnce(old).mockRejectedValue(failure);
    f.ml.transcriptionIdentity.mockResolvedValue({ model: 'whisper-small', fingerprint: 'b'.repeat(64) });
    await expect(f.service.search(factory.auth(), { query: 'hello', size: 25 })).rejects.toThrow(failure);
    expect(repository.setModel).toHaveBeenCalledWith(expect.any(String), old.generation, 'b'.repeat(64));
    expect(repository.search).not.toHaveBeenCalled();
  },
);
it('keeps live private search available when the worker identity is unavailable', async () => {
  const f = await setup();
  const repository = Object.assign(f.repository, {
    settings: vi
      .fn()
      .mockResolvedValue({ enabled: true, destinationId: randomUUID(), modelFingerprint: 'a'.repeat(64) }),
    setModel: vi.fn(),
    status: vi.fn().mockResolvedValue({ indexed: 1, pending: 0, failed: 0 }),
    search: vi.fn().mockResolvedValue({ items: [], total: 0 }),
  });
  f.ml.transcriptionIdentity.mockRejectedValue(new ServiceUnavailableException());
  await expect(f.service.search(factory.auth(), { query: 'hello', size: 25 })).resolves.toMatchObject({ total: 0 });
  expect(repository.setModel).not.toHaveBeenCalled();
  expect(repository.search).toHaveBeenCalledOnce();
  // Search pages never pay for the library-wide status counts.
  expect(repository.status).not.toHaveBeenCalled();
});
it('completes no-audio and no-speech videos as empty without leaving temporary audio', async () => {
  for (const audio of [false, true]) {
    const f = await setup(audio);
    await f.service.run(f.operation, f.claimToken);
    expect(f.repository.publish).toHaveBeenCalledWith(f.operation, f.claimToken, 'whisper-small', audio ? 'en' : null);
    expect(f.ml.transcribe).toHaveBeenCalledTimes(audio ? 1 : 0);
    expect(await readdir(join(speechFolder(f.operation.ownerId), f.operation.id))).toEqual([]);
    expect(f.operations.fail).not.toHaveBeenCalled();
  }
});
it('resumes completed chunks and retains original media timestamps', async () => {
  const f = await setup(true, 601);
  f.repository.checkpoint.mockResolvedValue({ nextChunk: 1, language: 'en', model: 'whisper-small' });
  f.ml.transcribe.mockResolvedValue({
    info: { model: 'whisper-small', fingerprint: 'a'.repeat(64), language: 'en' },
    segments: [{ text: 'hello', words: [{ text: 'hello', start: 2.1, end: 2.2 }] }],
  });
  await f.service.run(f.operation, f.claimToken);
  expect(f.extractor.extractAudio).toHaveBeenCalledTimes(2);
  expect(f.extractor.extractAudio.mock.calls[0][2]).toMatchObject({ startSeconds: '298', durationSeconds: '303' });
  expect(f.repository.saveChunk).toHaveBeenNthCalledWith(
    1,
    f.operation,
    f.claimToken,
    1,
    [{ text: 'hello', startMs: 300_100, endMs: 300_200 }],
    'whisper-small',
    'en',
  );
});
it('starts a file again when another model began it', async () => {
  const f = await setup();
  f.repository.checkpoint.mockResolvedValue({ nextChunk: 1, language: 'fr', model: 'parakeet-auto' });
  await f.service.run(f.operation, f.claimToken);
  expect(f.repository.restart).toHaveBeenCalledWith(f.operation, f.claimToken);
  expect(f.repository.saveChunk.mock.calls[0][2]).toBe(0);
  expect(f.operations.fail).not.toHaveBeenCalled();
});
it('lets a desktop transcribe for the index of the chosen destination, whichever computer wakes meanwhile', async () => {
  const f = await setup();
  const desktop = { model: 'whisper-small', fingerprint: 'd'.repeat(64) };
  f.ml.selectV3DesktopPool.mockResolvedValue({ kind: 'local', id: 'worker', desktopTask: vi.fn() });
  f.ml.transcriptionIdentity.mockResolvedValue(desktop);
  f.ml.transcribe.mockResolvedValue({ info: { ...desktop, language: 'en' }, segments: [] });
  await f.service.run(f.operation, f.claimToken);
  expect(f.ml.selectV3DesktopPool).toHaveBeenCalledOnce();
  expect(f.operations.fail).not.toHaveBeenCalled();
  expect(f.repository.publish).toHaveBeenCalledWith(f.operation, f.claimToken, 'whisper-small', 'en');
});
describe('the automatic speech model (FL-2375)', () => {
  const auto = { model: 'parakeet-auto', fingerprint: 'a'.repeat(64) };
  const heard = (language: string, languageProbability: number) => ({
    info: { ...auto, language, languageProbability },
    segments: [],
  });
  const asked = (f: Awaited<ReturnType<typeof setup>>) => f.ml.transcribe.mock.calls.map((call) => call[2]);

  it('is the default and names the language it is sure of on the chunks after it', async () => {
    const f = await setup(true, 601);
    f.ml.transcriptionIdentity.mockResolvedValue(auto);
    f.ml.transcribe.mockResolvedValue(heard('de', 0.93));
    await f.service.run(f.operation, f.claimToken);
    expect(f.ml.transcriptionIdentity).toHaveBeenCalledWith(expect.anything(), 'parakeet-auto');
    expect(asked(f)).toEqual([
      { language: null, modelName: 'parakeet-auto' },
      { language: 'de', modelName: 'parakeet-auto' },
      { language: 'de', modelName: 'parakeet-auto' },
    ]);
    expect(f.repository.publish).toHaveBeenCalledWith(f.operation, f.claimToken, 'parakeet-auto', 'de');
    expect(f.operations.fail).not.toHaveBeenCalled();
  });

  it('keeps listening until a chunk is sure of its language, and listens again after a resume', async () => {
    const f = await setup(true, 901);
    f.ml.transcriptionIdentity.mockResolvedValue(auto);
    f.repository.checkpoint.mockResolvedValue({ nextChunk: 1, language: 'en', model: 'parakeet-auto' });
    f.ml.transcribe.mockResolvedValueOnce(heard('en', 0.41)).mockResolvedValue(heard('ja', 0.97));
    await f.service.run(f.operation, f.claimToken);
    expect(asked(f).map((options) => options.language)).toEqual([null, null, 'ja']);
    expect(f.repository.publish).toHaveBeenCalledWith(f.operation, f.claimToken, 'parakeet-auto', 'en');
  });

  it('asks the worker for the same automatic speech model during drain as during run (FL-2435)', async () => {
    const f = await setup();
    const ownerId = randomUUID();
    const generation = randomUUID();
    const destinationId = randomUUID();
    const setModel = vi.fn().mockResolvedValue(undefined);
    const reconcile = vi.fn().mockResolvedValue(undefined);
    Object.assign(f.repository, {
      owners: vi.fn().mockResolvedValue([]),
      due: vi.fn().mockResolvedValue([{ ownerId, generation, destinationId, modelFingerprint: null }]),
      setModel,
      reconcile,
      cleanup: vi.fn().mockResolvedValue(undefined),
    });
    Object.assign(f.operations, {
      canSkipIdlePoll: vi.fn().mockResolvedValue(false),
      claimNext: vi.fn().mockResolvedValue(undefined),
    });
    f.ml.transcriptionIdentity.mockResolvedValue(auto);

    await f.service.drain();

    // a desktop that is awake must not decide which model the index belongs to
    expect(f.ml.selectV3DesktopPool).not.toHaveBeenCalled();
    expect(f.ml.transcriptionIdentity).toHaveBeenCalledWith(expect.anything(), 'parakeet-auto');
    expect(setModel).toHaveBeenCalledWith(ownerId, generation, auto.fingerprint);
    expect(reconcile).toHaveBeenCalledWith(ownerId);
  });

  it('leaves a worker that answers with its own model, and Frameleaf Desktop, as they were', async () => {
    const worker = await setup(true, 601);
    worker.ml.transcribe.mockResolvedValue({
      info: { model: 'whisper-small', fingerprint: 'a'.repeat(64), language: 'de', languageProbability: 0.93 },
      segments: [],
    });
    await worker.service.run(worker.operation, worker.claimToken);
    expect(asked(worker)).toEqual(Array.from({ length: 3 }, () => ({ language: null, modelName: undefined })));

    const desktop = await setup(true, 601);
    desktop.ml.selectV3DesktopPool.mockImplementation((selection) =>
      Promise.resolve({ ...selection, desktopTask: vi.fn() }),
    );
    desktop.ml.transcribe.mockResolvedValue(worker.ml.transcribe.mock.results[0].value);
    await desktop.service.run(desktop.operation, desktop.claimToken);
    expect(desktop.ml.selectV3DesktopPool).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ workloadKey: 'speech-transcribe', modelName: 'whisper-small' }),
    );
    expect(asked(desktop)).toEqual(Array.from({ length: 3 }, () => ({ language: null, modelName: 'parakeet-auto' })));
  });
});
it('rechecks source authority after extraction and never sends revoked audio to the worker', async () => {
  const f = await setup();
  f.extractor.extractAudio.mockImplementation(() => {
    f.repository.source.mockResolvedValue(undefined);
    return Promise.resolve();
  });
  await f.service.run(f.operation, f.claimToken);
  expect(f.ml.transcribe).not.toHaveBeenCalled();
  expect(f.repository.publish).not.toHaveBeenCalled();
  expect(f.operations.fail).toHaveBeenCalledWith(
    f.operation.id,
    f.claimToken,
    expect.objectContaining({ errorCode: 'speech_failed' }),
  );
});
it('waits for an unavailable worker without reading the video or falling back to the cloud', async () => {
  const f = await setup();
  const requeue = vi.fn().mockResolvedValue(true);
  Object.assign(f.operations, { requeue });
  f.ml.transcriptionIdentity.mockRejectedValue(new TranscriptionUnavailableError('private-worker-url'));
  await f.service.run(f.operation, f.claimToken);
  expect(f.extractor.extractAudio).not.toHaveBeenCalled();
  expect(f.repository.publish).not.toHaveBeenCalled();
  expect(requeue).toHaveBeenCalled();
  expect(f.operations.fail).not.toHaveBeenCalled();
});

it('logs why a run failed, with what is behind it, and keeps it out of what the owner sees', async () => {
  const f = await setup();
  f.ml.transcribe.mockRejectedValue(new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED') }));
  await f.service.run(f.operation, f.claimToken);
  expect(f.logger.warn).toHaveBeenCalledExactlyOnceWith(
    expect.stringMatching(/Spoken words failed for asset .*TypeError: fetch failed \(Error: connect ECONNREFUSED\)/),
  );
  expect(f.operations.fail).toHaveBeenCalledWith(f.operation.id, f.claimToken, {
    errorCode: 'speech_failed',
    error: 'Speech indexing could not finish. Check the worker and retry from Spoken words settings.',
  });
});
it('logs what stopped a run halfway, not only that it was aborted', async () => {
  const f = await setup();
  f.operations.reportProgress.mockRejectedValue(new Error('progress write failed'));
  f.ml.transcribe.mockImplementation((_selection, _wav, _options, signal: AbortSignal, onSegment) => {
    onSegment({ end: 1 });
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
  });
  await f.service.run(f.operation, f.claimToken);
  expect(f.logger.warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('progress write failed'));
});

it('requeues a gracefully stopped claim without discarding its durable checkpoints', async () => {
  const f = await setup();
  const requeue = vi.fn().mockResolvedValue(true);
  Object.assign(f.operations, { requeue });
  let started!: () => void;
  const transcribing = new Promise<void>((resolve) => (started = resolve));
  f.ml.transcribe.mockImplementation(
    async (_selection: unknown, _path: unknown, _options: unknown, signal: AbortSignal) => {
      started();
      await new Promise((_resolve, reject) =>
        signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true }),
      );
    },
  );
  const running = f.service.run(f.operation, f.claimToken);
  await transcribing;
  await f.service.onShutdown();
  await running;
  expect(requeue).toHaveBeenCalledWith(f.operation.id, f.claimToken, {
    delayMs: 0,
    returnAttempt: true,
    requireActiveClaim: true,
  });
  expect(f.operations.fail).not.toHaveBeenCalled();
  expect(f.repository.publish).not.toHaveBeenCalled();
});

it('allows current-generation disable after the selected destination was deleted', async () => {
  const f = await setup();
  f.destinations.getById.mockResolvedValue(undefined as never);
  const configure = vi.fn();
  Object.assign(f.repository, { configure });
  vi.spyOn(f.service, 'status').mockResolvedValue({ enabled: false } as never);
  const dto = {
    enabled: false,
    expectedGeneration: randomUUID(),
    destinationId: randomUUID(),
    scope: 'library' as const,
    albumIds: [],
  };
  await expect(f.service.configure({ user: { id: f.operation.ownerId } } as never, dto)).resolves.toMatchObject({
    enabled: false,
  });
  expect(configure).toHaveBeenCalledWith(f.operation.ownerId, dto);
});

it('defers unavailable accounts so they cannot monopolize the bounded scheduler page', async () => {
  const f = await setup();
  const first = { ownerId: randomUUID(), generation: randomUUID(), destinationId: randomUUID() };
  const second = {
    ownerId: randomUUID(),
    generation: randomUUID(),
    destinationId: randomUUID(),
    modelFingerprint: 'a'.repeat(64),
  };
  const defer = vi.fn(),
    reconcile = vi.fn();
  Object.assign(f.repository, {
    owners: vi.fn().mockResolvedValue([]),
    due: vi.fn().mockResolvedValue([first, second]),
    defer,
    reconcile,
    cleanup: vi.fn(),
  });
  Object.assign(f.operations, {
    canSkipIdlePoll: vi.fn().mockResolvedValue(false),
    claimNext: vi.fn().mockResolvedValue(undefined),
  });
  f.ml.transcriptionIdentity.mockRejectedValueOnce(new Error('offline'));
  await f.service.drain();
  expect(defer).toHaveBeenCalledWith(first.ownerId, first.generation);
  expect(reconcile).toHaveBeenCalledWith(second.ownerId);
});

it('keeps queueing videos for the model it knows while the computer is away', async () => {
  const f = await setup();
  const ownerId = randomUUID();
  const reconcile = vi.fn().mockResolvedValue(1);
  const defer = vi.fn();
  const setModel = vi.fn();
  Object.assign(f.repository, {
    owners: vi.fn().mockResolvedValue([]),
    due: vi
      .fn()
      .mockResolvedValue([{ ownerId, generation: 'g', destinationId: 'removed', modelFingerprint: 'a'.repeat(64) }]),
    defer,
    reconcile,
    setModel,
    cleanup: vi.fn(),
  });
  Object.assign(f.operations, {
    canSkipIdlePoll: vi.fn().mockResolvedValue(false),
    claimNext: vi.fn().mockResolvedValue(undefined),
  });
  f.ml.transcriptionIdentity.mockRejectedValue(new Error('offline'));
  await f.service.drain();
  expect(reconcile).toHaveBeenCalledWith(ownerId);
  expect(setModel).not.toHaveBeenCalled();
  expect(defer).not.toHaveBeenCalled();
});

it('requeues upstream worker capacity refusals without spending attempts or losing checkpoints', async () => {
  const f = await setup();
  const requeue = vi.fn().mockResolvedValue(true);
  Object.assign(f.operations, { requeue });
  f.repository.checkpoint.mockResolvedValue({ nextChunk: 0, language: 'en', model: 'whisper-small' } as never);
  f.ml.transcribe.mockRejectedValue(
    new ServiceUnavailableException('Machine learning worker is busy; try again shortly'),
  );
  await f.service.run(f.operation, f.claimToken);
  expect(requeue).toHaveBeenCalledWith(f.operation.id, f.claimToken, {
    delayMs: 5000,
    returnAttempt: true,
    requireActiveClaim: true,
  });
  expect(f.operations.fail).not.toHaveBeenCalled();
  expect(f.repository.publish).not.toHaveBeenCalled();
});

describe('AssetsChanged', () => {
  it('wakes the speech index of every owner in a bulk change, once each', async () => {
    const repository = { assetOwners: vi.fn().mockResolvedValue(['owner-a', 'owner-b']), wake: vi.fn() };
    const websocket = { clientSend: vi.fn() };
    const logger = { setContext: vi.fn() };
    const none = {} as never;
    const service = new SpeechService(
      repository as never,
      none,
      none,
      none,
      none,
      none,
      none,
      logger as never,
      websocket as never,
    );

    await service.onAssetsChanged({ assetIds: ['a1', 'a2', 'a3'] });

    expect(repository.assetOwners).toHaveBeenCalledWith(['a1', 'a2', 'a3']);
    expect(repository.wake.mock.calls).toEqual([['owner-a'], ['owner-b']]);
    expect(websocket.clientSend).toHaveBeenCalledWith('on_speech_index_change', 'owner-a');
  });
});

describe('AssetMetadataExtracted', () => {
  it('wakes an owner once for a burst of photos, then once more after the last one', async () => {
    vi.useFakeTimers();
    try {
      const repository = { wake: vi.fn() };
      const websocket = { clientSend: vi.fn() };
      const logger = { setContext: vi.fn(), warn: vi.fn() };
      const none = {} as never;
      const service = new SpeechService(
        repository as never,
        none,
        none,
        none,
        none,
        none,
        none,
        logger as never,
        websocket as never,
      );

      for (let index = 0; index < 50; index++) {
        await service.onAssetMetadataExtracted({ userId: 'owner-a' });
      }
      await service.onAssetMetadataExtracted({ userId: 'owner-b' });

      expect(repository.wake.mock.calls).toEqual([['owner-a'], ['owner-b']]);
      await vi.advanceTimersByTimeAsync(SPEECH_WAKE_INTERVAL_MS);
      expect(repository.wake.mock.calls).toEqual([['owner-a'], ['owner-b'], ['owner-a']]);
      expect(websocket.clientSend).toHaveBeenCalledTimes(3);
      await service.onShutdown();
    } finally {
      vi.useRealTimers();
    }
  });

  it('never holds back the notice for a trash right after a burst', async () => {
    vi.useFakeTimers();
    try {
      const repository = { wake: vi.fn(), assetOwners: vi.fn().mockResolvedValue([]) };
      const websocket = { clientSend: vi.fn() };
      const logger = { setContext: vi.fn(), warn: vi.fn() };
      const none = {} as never;
      const service = new SpeechService(
        repository as never,
        none,
        none,
        none,
        none,
        none,
        none,
        logger as never,
        websocket as never,
      );

      await service.onAssetMetadataExtracted({ userId: 'owner-a' });
      await service.onAssetMetadataExtracted({ userId: 'owner-a' });
      websocket.clientSend.mockClear();
      await service.onAssetTrashAll({ userId: 'owner-a', assetIds: ['a1'] });

      expect(websocket.clientSend).toHaveBeenCalledExactlyOnceWith('on_speech_index_change', 'owner-a');
      await service.onShutdown();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('cross-process wake and snapshot invalidation', () => {
  it('bypasses the 30 s due-check throttle on SpeechIndexWake and invalidates idle cache after reconcile inserts rows', async () => {
    const due = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          ownerId: 'owner-a',
          generation: 'gen-1',
          destinationId: 'dest-1',
          modelFingerprint: 'fp-1',
        },
      ]);
    const reconcile = vi.fn().mockResolvedValue(2);
    const repository = {
      due,
      reconcile,
      owners: vi.fn().mockResolvedValue([]),
      cleanup: vi.fn().mockResolvedValue(undefined),
      wake: vi.fn().mockResolvedValue(undefined),
    };
    const operations = {
      canSkipIdlePoll: vi.fn().mockResolvedValue(false),
      claimNext: vi.fn().mockResolvedValue(undefined),
      invalidateIdleCache: vi.fn(),
    };
    const machineLearning = {
      transcriptionIdentity: vi.fn().mockResolvedValue({ fingerprint: 'fp-1' }),
    };
    const mlDestinations = {
      getById: vi.fn().mockResolvedValue({
        id: 'dest-1',
        kind: MlDestinationKind.Local,
        baseUrl: 'http://ml:3003',
        enabled: true,
      }),
    };
    const websocket = { clientSend: vi.fn(), serverSend: vi.fn() };
    const logger = { setContext: vi.fn(), warn: vi.fn() };
    const none = {} as never;
    const service = new SpeechService(
      repository as never,
      operations as never,
      none,
      none,
      none,
      machineLearning as never,
      mlDestinations as never,
      logger as never,
      websocket as never,
    );

    // Initial idle drain checks due() once and throttles the next due() check for 30 s.
    await service.drain();
    expect(due).toHaveBeenCalledTimes(1);

    await service.drain();
    expect(due).toHaveBeenCalledTimes(1);

    // Explicit wake emits cross-process SpeechIndexWake and immediately resets the due-check throttle.
    await service.onAssetTrash({ userId: 'owner-a' });
    expect(websocket.serverSend).toHaveBeenCalledWith('SpeechIndexWake');

    // Receiving SpeechIndexWake on microservices immediately checks due(), runs reconcile(), and invalidates idle cache.
    service.onSpeechIndexWake();
    await (service as unknown as { active?: Promise<void> }).active;
    expect(due).toHaveBeenCalledTimes(2);
    expect(reconcile).toHaveBeenCalledWith('owner-a');
    expect(operations.invalidateIdleCache).toHaveBeenCalledTimes(1);
    expect(operations.claimNext).toHaveBeenCalled();
  });
});

it.each([
  { label: 'paused', isPaused: true, closedUntil: null },
  { label: 'held for the night', isPaused: false, closedUntil: new Date('2026-12-29T00:00:00.000Z') },
])('starts no video while $label, and tells its owner why (FL-2491)', async ({ isPaused, closedUntil }) => {
  const f = await setup();
  const settings = { enabled: true, scope: 'library', albumIds: [], destinationId: null, generation: randomUUID() };
  const repository = Object.assign(f.repository, {
    due: vi.fn().mockResolvedValue([]),
    owners: vi.fn().mockResolvedValue([]),
    cleanup: vi.fn(),
    settings: vi.fn().mockResolvedValue(settings),
    status: vi.fn().mockResolvedValue({ indexed: 1, pending: 2, failed: 0 }),
  });
  const claimNext = vi.fn().mockResolvedValue(null);
  const canSkipIdlePoll = vi.fn().mockResolvedValue(true);
  const jobs = { getQueueHold: vi.fn().mockResolvedValue({ isPaused, closedUntil }) };
  const service = new SpeechService(
    repository as never,
    { ...f.operations, canSkipIdlePoll, claimNext } as never,
    f.media as never,
    {} as never,
    f.extractor as never,
    f.ml as never,
    f.destinations as never,
    { setContext: vi.fn() } as never,
    f.websocket as never,
    undefined,
    undefined,
    jobs as never,
  );
  // nothing waits: whether it is paused is not asked, every five seconds, on servers that never listen
  await service.drain();
  expect(jobs.getQueueHold).not.toHaveBeenCalled();

  canSkipIdlePoll.mockResolvedValue(false);
  await service.drain();
  expect(jobs.getQueueHold).toHaveBeenCalledTimes(1);
  expect(claimNext).not.toHaveBeenCalled();
  const status = await service.status(factory.auth());
  expect(status).toMatchObject(isPaused ? { isPaused: true } : { resumesAt: closedUntil!.toISOString() });

  jobs.getQueueHold.mockResolvedValue({ isPaused: false, closedUntil: null });
  await service.drain();
  expect(claimNext).toHaveBeenCalledTimes(1);
  expect(await service.status(factory.auth())).not.toHaveProperty('isPaused');
});

describe('a computer that is away', () => {
  it.each([
    ['refuses the work', Object.assign(new Error('refused'), { refusal: 'destination-unhealthy' })],
    ['cannot transcribe', new TranscriptionUnavailableError('no')],
    ['cannot be reached', new TypeError('fetch failed')],
    ['does not answer in time', new DOMException('timed out', 'TimeoutError')],
  ])('keeps the videos waiting, unspent, when it %s', async (_, error) => {
    const f = await setup();
    const requeue = vi.fn().mockResolvedValue(true);
    const claimNext = vi.fn().mockResolvedValue(undefined);
    Object.assign(f.repository, {
      owners: vi.fn().mockResolvedValue([]),
      due: vi.fn().mockResolvedValue([]),
      cleanup: vi.fn(),
    });
    Object.assign(f.operations, { requeue, claimNext, canSkipIdlePoll: vi.fn().mockResolvedValue(false) });
    f.ml.transcriptionIdentity.mockRejectedValue(error);

    await f.service.run(f.operation, f.claimToken);
    expect(f.operations.fail).not.toHaveBeenCalled();
    expect(requeue).toHaveBeenCalledWith(
      f.operation.id,
      f.claimToken,
      expect.objectContaining({ returnAttempt: true, requireActiveClaim: true }),
    );

    // the rest of its queue is not tried one by one meanwhile, and is again afterwards
    await f.service.drain();
    expect(claimNext).toHaveBeenLastCalledWith(
      expect.objectContaining({
        holdBack: expect.objectContaining({ destinationIds: [f.operation.snapshot.destinationId] }),
      }),
    );
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    await f.service.drain();
    expect(claimNext).toHaveBeenLastCalledWith(expect.not.objectContaining({ holdBack: expect.anything() }));
  });

  it('still fails a video whose transcription breaks after the computer took it', async () => {
    const f = await setup();
    f.ml.transcribe.mockRejectedValue(new TypeError('terminated'));
    await f.service.run(f.operation, f.claimToken);
    expect(f.operations.fail).toHaveBeenCalled();
  });

  it.each([
    ['removed', undefined, null],
    ['only asleep', { kind: MlDestinationKind.Lan }, 'kept'],
  ])('asks for another computer only when it was removed (%s)', async (_, destination, expected) => {
    const f = await setup();
    const destinationId = randomUUID();
    Object.assign(f.repository, {
      settings: vi.fn().mockResolvedValue({ enabled: true, destinationId, generation: randomUUID(), albumIds: [] }),
      status: vi.fn().mockResolvedValue({ indexed: 1, pending: 0, failed: 0 }),
    });
    f.destinations.getById.mockResolvedValue(destination as never);
    f.ml.transcriptionIdentity.mockRejectedValue(new Error('offline'));
    await expect(f.service.status(factory.auth())).resolves.toMatchObject({
      destinationId: expected && destinationId,
      error: 'unavailable',
    });
  });
});

describe('standing in for a computer that is away', () => {
  const home = { id: 'this-server', kind: MlDestinationKind.Local, enabled: true };
  const lan = { id: 'other-lan', kind: MlDestinationKind.Lan, enabled: true };
  const cloud = { id: 'cloud', kind: MlDestinationKind.FrameleafCloud, enabled: true };
  const off = { id: 'off', kind: MlDestinationKind.Lan, enabled: false };
  const same = { model: 'whisper-small', fingerprint: 'a'.repeat(64) };
  const away = () => new TypeError('fetch failed');

  /** `answers` names the model each computer has; one that is not named is away. */
  const withComputers = async (answers: Record<string, typeof same>) => {
    const f = await setup();
    const requeue = vi.fn().mockResolvedValue(true);
    Object.assign(f.operations, { requeue });
    f.destinations.getAll.mockResolvedValue([cloud, off, lan, home]);
    f.destinations.getById.mockImplementation((id: string) =>
      Promise.resolve([cloud, off, lan, home].find((row) => row.id === id)),
    );
    vi.mocked(selectMlDestination).mockImplementation((_, { destinationId, desktopPool }) =>
      Promise.resolve({ kind: 'local', destinationId, desktopPool } as never),
    );
    f.ml.transcriptionIdentity.mockImplementation((selection: { destinationId: string; desktopTask?: unknown }) => {
      if (selection.desktopTask) return Promise.resolve({ model: 'whisper-small', fingerprint: 'd'.repeat(64) });
      const answer = answers[selection.destinationId];
      return answer ? Promise.resolve(answer) : Promise.reject(away());
    });
    f.ml.transcribe.mockImplementation(async (selection) => ({
      info: { ...(await f.ml.transcriptionIdentity(selection)), language: 'en' },
      segments: [],
    }));
    return { ...f, requeue };
  };
  afterEach(() => {
    vi.mocked(selectMlDestination).mockResolvedValue({ kind: 'local', id: 'worker' } as never);
  });
  const listener = (f: Awaited<ReturnType<typeof withComputers>>) => f.ml.transcribe.mock.calls[0]?.[0];

  it('gives the video to a Frameleaf Desktop, even when the chosen computer was removed', async () => {
    const f = await withComputers({});
    f.ml.selectV3DesktopPool.mockImplementation((selection) => Promise.resolve({ ...selection, desktopTask: vi.fn() }));
    await f.service.run(f.operation, f.claimToken);
    expect(listener(f)).toMatchObject({ destinationId: 'this-server', desktopTask: expect.anything() });
    expect(f.repository.publish).toHaveBeenCalled();
  });

  it('gives it to another computer at home with the same model, this server first', async () => {
    const f = await withComputers({ 'this-server': same, 'other-lan': same });
    await f.service.run(f.operation, f.claimToken);
    expect(listener(f)).toMatchObject({ destinationId: 'this-server' });
    expect(f.repository.publish).toHaveBeenCalled();
  });

  it('never gives it to another model, a computer that is turned off or the cloud', async () => {
    const f = await withComputers({
      'this-server': { ...same, fingerprint: 'b'.repeat(64) },
      off: same,
      cloud: same,
    });
    await f.service.run(f.operation, f.claimToken);
    expect(listener(f)).toBeUndefined();
    expect(f.operations.fail).not.toHaveBeenCalled();
    expect(f.requeue).toHaveBeenCalled();
    const asked = vi.mocked(selectMlDestination).mock.calls.map(([, { destinationId }]) => destinationId);
    expect(asked).not.toContain('cloud');
    expect(asked).not.toContain('off');
  });

  it('keeps to the chosen computer while it answers', async () => {
    const f = await withComputers({ 'this-server': same, 'other-lan': same });
    f.operation.snapshot.destinationId = 'other-lan';
    await f.service.run(f.operation, f.claimToken);
    expect(listener(f)).toMatchObject({ destinationId: 'other-lan' });
  });

  it.each([
    ['somebody stands in', { 'this-server': same }, { workerAvailable: true, error: null }],
    ['nobody does', {}, { workerAvailable: false, error: 'unavailable' }],
  ])('says whether listening goes on when %s', async (_, answers, expected) => {
    const f = await withComputers(answers as Record<string, typeof same>);
    Object.assign(f.repository, {
      settings: vi.fn().mockResolvedValue({
        enabled: true,
        destinationId: 'removed',
        generation: randomUUID(),
        albumIds: [],
        modelFingerprint: same.fingerprint,
      }),
      status: vi.fn().mockResolvedValue({ indexed: 1, pending: 0, failed: 0 }),
    });
    await expect(f.service.status(factory.auth())).resolves.toMatchObject({ ...expected, destinationId: null });
  });
});
