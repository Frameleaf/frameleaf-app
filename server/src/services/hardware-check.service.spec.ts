import type { SystemConfig } from 'src/config.js';
import type { MlSelection } from 'src/repositories/machine-learning.repository.js';
import {
  MediaOperationKind,
  MlWorkload,
  RenderWorkerStatus,
  SystemMetadataKey,
  TranscodeHardwareAcceleration,
} from 'src/enum.js';
import { HardwareCheckService } from 'src/services/hardware-check.service.js';
import { withSyntheticGpuBudget } from 'test/fixtures/gpu-working-budget.stub.js';
import { mlDestinationStub, mlSelectionStub } from 'test/fixtures/ml-destination.stub.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

describe(HardwareCheckService.name, () => {
  let sut: HardwareCheckService;
  let mocks: ServiceMocks;
  let stored: unknown;

  beforeEach(() => {
    ({ sut, mocks } = newTestService(HardwareCheckService));
    stored = undefined;
    mocks.systemMetadata.get.mockImplementation(() => Promise.resolve(stored as never));
    mocks.systemMetadata.set.mockImplementation((_key, value) => {
      stored = value;
      return Promise.resolve();
    });
    mocks.hardwareProbe.readServer.mockResolvedValue({
      nvidia: { name: 'NVIDIA GeForce RTX 3060', memoryTotalBytes: 12 * 1024 ** 3, driver: 'Driver 550.107' },
      nvidiaError: null,
      nvidiaRequested: true,
      nvidiaDevice: true,
      renderNodes: [],
      encoders: ['h264_nvenc'],
      test: { encoder: 'h264_nvenc', gpu: true, speed: 9, error: null },
      host: { kernel: '6.8.0-45-generic', gpus: [], dxg: false, groups: [0], root: true },
    });
    mocks.renderWorker.listWorkers.mockResolvedValue([]);
    mocks.renderWorker.listLiveSessions.mockResolvedValue([]);
    mocks.hardwareProbe.withTestImage.mockImplementation((use) => use('/tmp/test.jpg'));
    mocks.mlDestination.getAll.mockResolvedValue([mlDestinationStub.local]);
    mocks.machineLearning.getContainerHardware.mockResolvedValue({
      image: 'cuda',
      backend: 'CUDA',
      gpus: [{ name: 'NVIDIA GeForce RTX 3060', vendor: 'NVIDIA', memoryTotalBytes: 12 * 1024 ** 3 }],
      driver: 'Driver 550.107 · CUDA 12.4',
      nvidiaError: null,
      devices: { renderNodes: [], kfd: false, kfdAccessible: false, nvidia: true, nvidiaRequested: true },
    });
    mocks.mlDestination.getRoute.mockResolvedValue(undefined);
    mocks.mlDestination.getDesktopHelpers.mockResolvedValue([]);
  });

  describe('enableVideoCard', () => {
    const intelCard = {
      nvidia: null,
      nvidiaError: null,
      nvidiaRequested: false,
      nvidiaDevice: false,
      renderNodes: [
        { node: 'renderD128', vendor: 'Intel', accessible: true, memoryTotalBytes: null },
        { node: 'renderD129', vendor: 'NVIDIA', accessible: false, memoryTotalBytes: null },
      ],
      encoders: ['h264_vaapi'],
      test: { encoder: 'h264_vaapi', gpu: true, speed: 6, error: null },
      host: { kernel: '6.8.0', gpus: [], dxg: false, groups: [0], root: true },
    };
    let metadata: Map<string, unknown>;
    let saved: SystemConfig;

    /** The saved settings; `meanwhile` is what an administrator saves while the test transcode runs. */
    const withAccel = (accel: TranscodeHardwareAcceleration, meanwhile?: TranscodeHardwareAcceleration) => {
      saved = { ffmpeg: { accel, preferredHwDevice: 'auto' } } as SystemConfig;
      vi.spyOn(sut, 'getConfig').mockImplementation(() => Promise.resolve(structuredClone(saved)));
      return vi.spyOn(sut, 'updateConfigExclusively').mockImplementation((change) => {
        if (meanwhile) {
          saved.ffmpeg.accel = meanwhile;
        }
        const oldConfig = structuredClone(saved);
        change(saved);
        return Promise.resolve({ oldConfig, newConfig: structuredClone(saved) });
      });
    };

    beforeEach(() => {
      metadata = new Map();
      mocks.systemMetadata.get.mockImplementation((key) => Promise.resolve(metadata.get(key) as never));
      mocks.systemMetadata.set.mockImplementation((key, value) => {
        metadata.set(key, value);
        return Promise.resolve();
      });
    });

    it('turns the switch on once when the test transcode ran on a card', async () => {
      withAccel(TranscodeHardwareAcceleration.Disabled);

      await sut.enableVideoCard();

      expect(saved.ffmpeg).toEqual({ accel: TranscodeHardwareAcceleration.Nvenc, preferredHwDevice: 'auto' });
      expect(mocks.event.emit).toHaveBeenCalledWith('ConfigUpdate', expect.anything());
      expect(metadata.get(SystemMetadataKey.VideoCardAuto)).toEqual({ at: expect.any(String) });

      // An administrator who then turns it off keeps it off, whatever else rewrites the card's state.
      metadata.set(SystemMetadataKey.VideoCardState, { failedAt: null, accel: null, lastTest: null });
      withAccel(TranscodeHardwareAcceleration.Disabled);
      mocks.hardwareProbe.readServer.mockClear();
      await sut.enableVideoCard();
      expect(mocks.hardwareProbe.readServer).not.toHaveBeenCalled();
      expect(saved.ffmpeg.accel).toBe(TranscodeHardwareAcceleration.Disabled);
    });

    it('uses VA-API on the render node the test ran on', async () => {
      mocks.hardwareProbe.readServer.mockResolvedValue(intelCard);
      withAccel(TranscodeHardwareAcceleration.Disabled);

      await sut.enableVideoCard();

      expect(saved.ffmpeg).toEqual({
        accel: TranscodeHardwareAcceleration.Vaapi,
        preferredHwDevice: '/dev/dri/renderD128',
      });
    });

    it('keeps a choice an administrator saved while the test ran', async () => {
      mocks.hardwareProbe.readServer.mockResolvedValue(intelCard);
      withAccel(TranscodeHardwareAcceleration.Disabled, TranscodeHardwareAcceleration.Qsv);

      await sut.enableVideoCard();

      expect(saved.ffmpeg).toEqual({ accel: TranscodeHardwareAcceleration.Qsv, preferredHwDevice: 'auto' });
      expect(mocks.event.emit).not.toHaveBeenCalledWith('ConfigUpdate', expect.anything());
      expect(metadata.get(SystemMetadataKey.VideoCardAuto)).toBeDefined();
    });

    it('leaves the switch off and checks again next start when no card worked', async () => {
      mocks.hardwareProbe.readServer.mockResolvedValue({
        ...intelCard,
        renderNodes: [],
        encoders: [],
        test: { encoder: 'libx264', gpu: false, speed: 2, error: null },
      });
      const update = withAccel(TranscodeHardwareAcceleration.Disabled);

      await sut.enableVideoCard();

      expect(update).not.toHaveBeenCalled();
      expect(metadata.size).toBe(0);
    });

    it('only marks it when the switch is already on', async () => {
      const update = withAccel(TranscodeHardwareAcceleration.Qsv);

      await sut.enableVideoCard();

      expect(update).not.toHaveBeenCalled();
      expect(mocks.hardwareProbe.readServer).not.toHaveBeenCalled();
      expect(metadata.get(SystemMetadataKey.VideoCardAuto)).toBeDefined();
    });

    it('leaves a config file alone', async () => {
      mocks.config.getEnv.mockReturnValue({ ...mocks.config.getEnv(), configFile: '/config.json' });
      const update = withAccel(TranscodeHardwareAcceleration.Disabled);

      await sut.enableVideoCard();

      expect(update).not.toHaveBeenCalled();
      expect(mocks.hardwareProbe.readServer).not.toHaveBeenCalled();
    });
  });

  it('checks both containers and keeps the result', async () => {
    const result = await sut.runCheck();

    expect(result).toMatchObject({
      server: { backend: 'NVENC', model: 'NVIDIA GeForce RTX 3060', test: { value: 9 } },
      ml: { backend: 'CUDA', vramGb: 12 },
      mlImage: 'cuda',
      issues: [],
      findings: [],
      workers: [],
      benchmark: null,
    });
    expect(result.server.gpu).toEqual({ present: true, visible: true, usable: true });
    expect(result.ml.gpu).toEqual({ present: true, visible: true, usable: true });
    expect(mocks.systemMetadata.set).toHaveBeenCalledWith(
      SystemMetadataKey.HardwareCheck,
      expect.objectContaining(result),
    );
    expect(mocks.machineLearning.getContainerHardware).toHaveBeenCalledWith(
      expect.objectContaining({ url: mlDestinationStub.local.url }),
    );
  });

  it('returns the kept check without checking again', async () => {
    await sut.runCheck();
    mocks.hardwareProbe.readServer.mockClear();

    await expect(sut.getCheck()).resolves.toMatchObject({ server: { backend: 'NVENC' } });
    expect(mocks.hardwareProbe.readServer).not.toHaveBeenCalled();
  });

  it('keeps a benchmark only while the hardware is the same', async () => {
    const benchmarked = await sut.runBenchmark();
    expect(benchmarked.benchmark).toMatchObject({ transcodeSpeed: 9, serverFactor: 1 });

    await expect(sut.runCheck()).resolves.toMatchObject({ benchmark: { transcodeSpeed: 9 } });

    mocks.machineLearning.getContainerHardware.mockResolvedValue(null);
    await expect(sut.runCheck()).resolves.toMatchObject({ benchmark: null, ml: { reachable: false } });
  });

  it.each(['destination', 'url', 'credential', 'clip-model', 'description-model'] as const)(
    'does not retain another source calibration after changing its %s',
    async (change) => {
      const config = await sut['getConfig']({ withCache: true });
      const readConfig = vi
        .spyOn(sut as unknown as { getConfig: () => Promise<typeof config> }, 'getConfig')
        .mockResolvedValue(config);
      await sut.runBenchmark();
      const replacement = { ...mlDestinationStub.local };
      switch (change) {
        case 'destination': {
          replacement.id = 'replacement-worker';
          break;
        }
        case 'url': {
          replacement.url = 'http://replacement-worker:3003';
          break;
        }
        case 'credential': {
          replacement.authToken = 'replacement-test-credential';
          break;
        }
        case 'clip-model': {
          readConfig.mockResolvedValue({
            ...config,
            machineLearning: {
              ...config.machineLearning,
              clip: { ...config.machineLearning.clip, modelName: 'replacement-clip' },
            },
          } as never);

          break;
        }
        case 'description-model': {
          readConfig.mockResolvedValue({
            ...config,
            machineLearning: {
              ...config.machineLearning,
              imageDescription: { ...config.machineLearning.imageDescription, modelName: 'replacement-description' },
            },
          } as never);

          break;
        }
        // No default
      }
      mocks.mlDestination.getAll.mockResolvedValue([replacement]);

      await expect(sut.runCheck()).resolves.toMatchObject({ benchmark: null });
    },
  );

  it('rechecks an older saved benchmark whose source was never bound', async () => {
    const benchmark = await sut.runBenchmark();
    stored = benchmark;
    mocks.hardwareProbe.readServer.mockClear();

    await expect(sut.getCheck()).resolves.toMatchObject({ benchmark: null });

    expect(mocks.hardwareProbe.readServer).toHaveBeenCalledOnce();
  });

  it('invalidates calibration when another enabled local destination becomes first', async () => {
    const other = { ...mlDestinationStub.local, id: 'other-local', url: 'http://other-local:3003' };
    mocks.mlDestination.getAll.mockResolvedValue([mlDestinationStub.local, other]);
    await sut.runBenchmark();
    mocks.mlDestination.getAll.mockResolvedValue([other, mlDestinationStub.local]);

    await expect(sut.runCheck()).resolves.toMatchObject({ benchmark: null });
  });

  it('retains same-source calibration when unrelated destination rows are reordered', async () => {
    mocks.machineLearning.getRestorationModels.mockRejectedValue(new Error('worker unavailable'));
    mocks.mlDestination.getAll.mockResolvedValue([
      mlDestinationStub.local,
      mlDestinationStub.libraryLan,
      mlDestinationStub.lan,
    ]);
    const result = await sut.runBenchmark();
    mocks.mlDestination.getAll.mockResolvedValue([
      mlDestinationStub.lan,
      mlDestinationStub.local,
      mlDestinationStub.libraryLan,
    ]);

    await expect(sut.runCheck()).resolves.toMatchObject({ benchmark: result.benchmark });
  });

  it('measures embeddings and descriptions from one model configuration snapshot', async () => {
    const config = await sut['getConfig']({ withCache: true });
    const readConfig = vi
      .spyOn(sut as unknown as { getConfig: () => Promise<typeof config> }, 'getConfig')
      .mockResolvedValueOnce(config)
      .mockResolvedValue({
        ...config,
        machineLearning: {
          ...config.machineLearning,
          clip: { ...config.machineLearning.clip, modelName: 'later-model' },
        },
      });
    vi.spyOn(
      sut as unknown as { selectRoutedMlDestination: () => Promise<MlSelection> },
      'selectRoutedMlDestination',
    ).mockResolvedValue(mlSelectionStub(MlWorkload.Clip));
    vi.spyOn(
      sut as unknown as { selectMlDestination: () => Promise<MlSelection> },
      'selectMlDestination',
    ).mockResolvedValue(mlSelectionStub(MlWorkload.Enrichment));
    mocks.machineLearning.describeImageRun.mockResolvedValue({
      result: {} as never,
      model: config.machineLearning.imageDescription.modelName,
      device: 'cuda:0',
    });

    await sut.runBenchmark();

    expect(readConfig).toHaveBeenCalledOnce();
    expect(mocks.machineLearning.encodeText).toHaveBeenCalledWith(expect.anything(), expect.any(String), {
      modelName: config.machineLearning.clip.modelName,
    });
    expect(mocks.machineLearning.describeImageRun).toHaveBeenCalledWith(
      expect.anything(),
      '/tmp/test.jpg',
      config.machineLearning.imageDescription,
    );
  });

  it('keeps only a private fingerprint and omits it from fresh and cached responses', async () => {
    const destination = { ...mlDestinationStub.local, authToken: 'private-test-credential' };
    mocks.mlDestination.getAll.mockResolvedValue([destination]);

    const result = await sut.runBenchmark();
    const cached = await sut.getCheck();

    expect(stored).toMatchObject({ benchmarkScope: expect.stringMatching(/^[a-f\d]{64}$/) });
    expect(JSON.stringify(stored)).not.toContain(destination.authToken);
    expect(result).not.toHaveProperty('benchmarkScope');
    expect(cached).not.toHaveProperty('benchmarkScope');
    expect(cached).toEqual(result);
  });

  it.each(['other-worker', 'changed-url', 'changed-credential'] as const)(
    'does not calibrate this server from an embedding routed to %s',
    async (change) => {
      const destination = change === 'other-worker' ? mlDestinationStub.libraryLan : mlDestinationStub.local;
      const selection = mlSelectionStub(MlWorkload.Clip, destination);
      if (change === 'changed-url') selection.endpoint.url = 'http://replacement-worker:3003';
      else if (change === 'changed-credential') selection.endpoint.authToken = 'replacement-test-credential';
      vi.spyOn(
        sut as unknown as { selectRoutedMlDestination: () => Promise<MlSelection> },
        'selectRoutedMlDestination',
      ).mockResolvedValue(selection);

      const result = await sut.runBenchmark();

      expect(result.ml.test).toBeNull();
      expect(result.benchmark).toMatchObject({ embeddingMs: null, mlFactor: null });
      expect(mocks.machineLearning.encodeText).not.toHaveBeenCalled();
    },
  );

  it('still measures five embeddings for a matching local destination', async () => {
    vi.spyOn(
      sut as unknown as { selectRoutedMlDestination: () => Promise<MlSelection> },
      'selectRoutedMlDestination',
    ).mockResolvedValue(mlSelectionStub(MlWorkload.Clip));

    const result = await sut.runBenchmark();

    expect(mocks.machineLearning.encodeText).toHaveBeenCalledTimes(5);
    expect(result.ml.test).toMatchObject({
      kind: 'embedding',
      ok: true,
      gpu: true,
      value: expect.any(Number),
      error: null,
    });
    expect(result.benchmark!.embeddingMs).toBe(result.ml.test!.value);
  });

  it('does not attribute description timing to hardware probed at another endpoint', async () => {
    const selection = mlSelectionStub(MlWorkload.Enrichment);
    selection.endpoint.url = 'http://replacement-worker:3003';
    vi.spyOn(
      sut as unknown as { selectMlDestination: () => Promise<MlSelection> },
      'selectMlDestination',
    ).mockResolvedValue(selection);

    const result = await sut.runBenchmark();

    expect(result.benchmark!.workloads[0]).toMatchObject({ workload: 'descriptions', unavailable: 'failed' });
    expect(mocks.machineLearning.describeImageRun).not.toHaveBeenCalled();
    expect(mocks.hardwareProbe.withTestImage).not.toHaveBeenCalled();
  });

  it('uses one destination snapshot for hardware and workload measurements', async () => {
    const replacement = { ...mlDestinationStub.local, id: 'replacement-worker', name: 'Replacement worker' };
    mocks.mlDestination.getAll.mockResolvedValueOnce([mlDestinationStub.local]).mockResolvedValue([replacement]);
    vi.spyOn(
      sut as unknown as { selectRoutedMlDestination: () => Promise<MlSelection> },
      'selectRoutedMlDestination',
    ).mockResolvedValue(mlSelectionStub(MlWorkload.Clip));
    vi.spyOn(
      sut as unknown as { selectMlDestination: (input: { destinationId: string }) => Promise<MlSelection> },
      'selectMlDestination',
    ).mockImplementation(({ destinationId }) =>
      Promise.resolve(
        mlSelectionStub(
          MlWorkload.Enrichment,
          destinationId === replacement.id ? replacement : mlDestinationStub.local,
        ),
      ),
    );
    mocks.machineLearning.describeImageRun.mockResolvedValue({
      result: {} as never,
      model: 'Qwen/Qwen2.5-VL-3B-Instruct',
      device: 'cuda:0',
    });

    const result = await sut.runBenchmark();

    expect(result.benchmark!.workloads[0]).toMatchObject({ worker: 'This server' });
    expect(mocks.mlDestination.getAll).toHaveBeenCalledOnce();
  });

  it('checks again when the kept check predates the per-container facts', async () => {
    stored = { checkedAt: 'old', server: {}, ml: {}, issues: [], benchmark: null };

    await expect(sut.getCheck()).resolves.toMatchObject({ findings: [], workers: [] });
    expect(mocks.hardwareProbe.readServer).toHaveBeenCalled();
  });

  it('does not label an unmeasured live session as usable GPU evidence or physical VRAM', async () => {
    mocks.renderWorker.listWorkers.mockResolvedValue([
      { id: 'legacy', name: 'Legacy worker', status: RenderWorkerStatus.Active },
    ] as never);
    mocks.renderWorker.listLiveSessions.mockResolvedValue([
      { worker: { id: 'legacy' }, session: { workerId: 'legacy', gpuMemoryBytes: '8589934592' } },
    ] as never);
    mocks.renderWorker.getSessionCapabilities.mockResolvedValue({ codecs: ['webcodecs-avc'], formats: ['mp4'] });
    const result = await sut.runCheck();
    expect(result.workers).toEqual([
      expect.objectContaining({
        id: 'legacy',
        vramGb: null,
        reachable: false,
        gpu: { present: null, visible: null, usable: null },
      }),
    ]);
  });

  it('shows enrolled render workers and restoration workers from what they reported', async () => {
    mocks.renderWorker.listWorkers.mockResolvedValue([
      {
        id: '0195e2a0-0000-7000-8000-00000000aaa1',
        name: 'Studio PC',
        status: RenderWorkerStatus.Active,
        lastSeenAt: new Date(),
      },
      { id: 'render-2', name: 'Old laptop', status: RenderWorkerStatus.Active },
      { id: 'render-3', name: 'Gone', status: RenderWorkerStatus.Revoked },
    ] as never);
    mocks.renderWorker.listLiveSessions.mockResolvedValue([
      withSyntheticGpuBudget(
        {
          worker: {
            id: '0195e2a0-0000-7000-8000-00000000aaa1',
            name: 'Studio PC',
            status: RenderWorkerStatus.Active,
            engineDigest: 'engine',
            gpuMemoryBytes: null,
            maxConcurrentOperations: 1,
            kinds: [MediaOperationKind.StudioExport],
            conformanceMaxAgeMs: 60_000,
          },
          session: {
            workerId: '0195e2a0-0000-7000-8000-00000000aaa1',
            id: 'session',
            engineDigest: 'engine',
            scopes: [MediaOperationKind.StudioExport],
            gpuMemoryBytes: '2147483648',
            codecs: ['webcodecs-avc'],
            colorPrecision: null,
            conformanceReportedAt: new Date(),
            expiresAt: new Date(Date.now() + 60_000),
            revokedAt: null,
          },
        } as never,
        { codecs: ['webcodecs-avc'], formats: ['mp4'] },
      ),
    ] as never);
    mocks.renderWorker.getSessionCapabilities.mockResolvedValue({ codecs: ['webcodecs-avc'], formats: ['mp4'] });
    mocks.mlDestination.getAll.mockResolvedValue([mlDestinationStub.local, mlDestinationStub.lan]);
    mocks.machineLearning.getRestorationModels.mockResolvedValue({
      protocol: 'restoration-v1',
      workloads: [MlWorkload.RestorationFaithful],
      gpus: [{ name: 'NVIDIA GeForce RTX 4090', memoryTotalBytes: 24 * 1024 ** 3, driverVersion: '560.35' }],
      models: [],
      configurationProblems: [],
      checkedAt: '2026-09-27T00:00:00.000Z',
    } as never);

    const result = await sut.runCheck();

    expect(result.workers).toEqual([
      expect.objectContaining({
        id: '0195e2a0-0000-7000-8000-00000000aaa1',
        kind: 'render',
        vramGb: null,
        gpu: { present: true, visible: true, usable: true },
      }),
      expect.objectContaining({
        id: 'render-2',
        reachable: false,
        gpu: { present: null, visible: null, usable: null },
      }),
      expect.objectContaining({
        id: mlDestinationStub.lan.id,
        kind: 'restoration',
        model: 'NVIDIA GeForce RTX 4090',
        // Present and visible, but no model is ready to run on it.
        gpu: { present: true, visible: true, usable: false },
      }),
    ]);

    // FL-589: a session outlives a worker that stopped; one not seen for over ten minutes is not answering.
    mocks.renderWorker.listWorkers.mockResolvedValue([
      {
        id: '0195e2a0-0000-7000-8000-00000000aaa1',
        name: 'Studio PC',
        status: RenderWorkerStatus.Active,
        lastSeenAt: new Date(Date.now() - 11 * 60 * 1000),
      },
    ] as never);
    expect((await sut.runCheck()).workers[0]).toMatchObject({ reachable: false, gpu: { usable: null } });
  });

  it('records throughput per workload, timing descriptions on this server only', async () => {
    const selection = mlSelectionStub(MlWorkload.Clip);
    const select = vi
      .spyOn(sut as unknown as { selectMlDestination: () => Promise<MlSelection> }, 'selectMlDestination')
      .mockResolvedValue(selection);
    mocks.machineLearning.describeImageRun.mockResolvedValue({
      result: {} as never,
      model: 'Qwen/Qwen3.5-4B',
      device: 'cuda:0',
    });
    mocks.renderWorker.getSessionCapabilities.mockResolvedValue({ codecs: ['webcodecs-avc'], formats: ['mp4'] });
    mocks.mlDestination.getAll.mockResolvedValue([mlDestinationStub.local, mlDestinationStub.lan]);
    mocks.machineLearning.getRestorationModels.mockResolvedValue({
      protocol: 'restoration-v1',
      workloads: [MlWorkload.RestorationFaithful],
      gpus: [{ name: 'NVIDIA GeForce RTX 4090', memoryTotalBytes: 24 * 1024 ** 3, driverVersion: '560.35' }],
      models: [
        { state: 'available', mode: 'faithful', measured: [{ gpu: 'NVIDIA GeForce RTX 4090', framesPerSecond: 4 }] },
      ],
      configurationProblems: [],
      checkedAt: '2026-09-27T00:00:00.000Z',
    } as never);

    const { benchmark } = await sut.runBenchmark();

    expect(select).toHaveBeenCalledWith(
      expect.objectContaining({ workload: MlWorkload.Enrichment, destinationId: mlDestinationStub.local.id }),
    );
    // One photo loads the model, the next two are timed.
    expect(mocks.machineLearning.describeImageRun).toHaveBeenCalledTimes(3);
    expect(benchmark!.workloads.map((entry) => [entry.workload, entry.unavailable ?? entry.source])).toEqual([
      ['descriptions', 'benchmark'],
      ['upscale', 'no-local-runner'],
      ['restoration', 'qualification'],
      ['studio', 'no-local-worker'],
      // The worker is not allowed to run Smooth motion, so nothing here runs it.
      ['interpolation', 'no-local-worker'],
    ]);
    expect(benchmark!.workloads[0]).toMatchObject({
      unit: 'photo',
      runsOn: 'gpu',
      worker: 'This server',
      model: 'Qwen/Qwen3.5-4B',
      fallbackFrom: null,
    });
    expect(benchmark!.workloads[2]).toMatchObject({ unit: 'frame', perHour: 14_400, worker: 'Workshop GPU' });
  });

  it('records Smooth motion from the RIFE model the restoration worker measured (FL-162)', async () => {
    vi.spyOn(
      sut as unknown as { selectMlDestination: () => Promise<MlSelection> },
      'selectMlDestination',
    ).mockResolvedValue(mlSelectionStub(MlWorkload.Clip));
    mocks.machineLearning.describeImageRun.mockRejectedValue(new Error('no description model'));
    mocks.renderWorker.getSessionCapabilities.mockResolvedValue({ codecs: ['webcodecs-avc'], formats: ['mp4'] });
    const smooth = { ...mlDestinationStub.lan, workloads: [MlWorkload.RestorationFaithful, MlWorkload.Interpolation] };
    mocks.mlDestination.getAll.mockResolvedValue([mlDestinationStub.local, smooth]);
    mocks.machineLearning.getRestorationModels.mockResolvedValue({
      protocol: 'restoration-v1',
      workloads: [MlWorkload.RestorationFaithful, MlWorkload.Interpolation],
      gpus: [{ name: 'NVIDIA GeForce RTX 4090', memoryTotalBytes: 24 * 1024 ** 3, driverVersion: '560.35' }],
      models: [
        { state: 'available', mode: 'faithful', measured: [{ gpu: 'NVIDIA GeForce RTX 4090', framesPerSecond: 4 }] },
        {
          state: 'available',
          mode: 'smooth_motion',
          measured: [{ gpu: 'NVIDIA GeForce RTX 4090', framesPerSecond: 60 }],
        },
      ],
      configurationProblems: [],
      checkedAt: '2026-09-27T00:00:00.000Z',
    } as never);

    const { benchmark } = await sut.runBenchmark();

    expect(benchmark!.workloads.find((entry) => entry.workload === 'restoration')).toMatchObject({
      source: 'qualification',
      perHour: 14_400,
    });
    expect(benchmark!.workloads.find((entry) => entry.workload === 'interpolation')).toMatchObject({
      source: 'qualification',
      unit: 'frame',
      perHour: 216_000,
      runsOn: 'gpu',
      worker: 'Workshop GPU',
      unavailable: null,
    });
  });

  it('records the fallback model and the device the worker ran it on, not the GPUs present (FL-427)', async () => {
    vi.spyOn(
      sut as unknown as { selectMlDestination: () => Promise<MlSelection> },
      'selectMlDestination',
    ).mockResolvedValue(mlSelectionStub(MlWorkload.Enrichment));
    // A CUDA container whose configured Qwen model failed, so Florence answered on the processor.
    mocks.machineLearning.describeImageRun.mockResolvedValue({
      result: {} as never,
      model: 'microsoft/Florence-2-base-ft',
      device: 'cpu',
    });

    const { benchmark } = await sut.runBenchmark();

    expect(benchmark!.workloads[0]).toMatchObject({
      workload: 'descriptions',
      runsOn: 'cpu',
      model: 'microsoft/Florence-2-base-ft',
      fallbackFrom: 'Qwen/Qwen3.5-4B',
    });
  });

  it('leaves the device unknown when the worker does not say where it ran', async () => {
    vi.spyOn(
      sut as unknown as { selectMlDestination: () => Promise<MlSelection> },
      'selectMlDestination',
    ).mockResolvedValue(mlSelectionStub(MlWorkload.Enrichment));
    mocks.machineLearning.describeImageRun.mockResolvedValue({
      result: {} as never,
      model: 'Qwen/Qwen2.5-VL-3B-Instruct',
      device: null,
    });

    const { benchmark } = await sut.runBenchmark();

    expect(benchmark!.workloads[0]).toMatchObject({ workload: 'descriptions', source: 'benchmark', runsOn: null });
  });

  it('records why descriptions could not be timed', async () => {
    vi.spyOn(
      sut as unknown as { selectMlDestination: () => Promise<MlSelection> },
      'selectMlDestination',
    ).mockRejectedValue(new Error('does not serve enrichment'));

    const { benchmark } = await sut.runBenchmark();

    expect(benchmark!.workloads[0]).toMatchObject({
      workload: 'descriptions',
      unavailable: 'failed',
      error: 'does not serve enrichment',
    });
    expect(benchmark!.workloads[2]).toMatchObject({ workload: 'restoration', unavailable: 'no-local-worker' });
  });

  it('includes paired desktopFleet GPUs, unified memory, encoders, and Pro GPU pack status', async () => {
    mocks.mlDestination.getDesktopHelpers.mockResolvedValue([
      {
        id: 'desk-1',
        name: 'Taylor’s Mac',
        platform: 'macos',
        architecture: 'arm64',
        ready: false,
        sleeping: true,
        sleepState: 'sleeping',
        lastSeenAt: new Date('2026-12-16T18:00:00.000Z'),
        ownerName: 'Taylor',
        household: true,
        withdrawn: [],
        proGpuPack: { available: true, installed: true, backend: 'mps', version: '23', error: null },
        hardwareProfile: {
          schemaVersion: 1,
          platform: 'macos',
          architecture: 'aarch64',
          cpuModel: 'Apple M4 Max',
          cpuCores: 16,
          systemMemoryBytes: 64 * 1024 ** 3,
          unifiedMemoryBytes: 48 * 1024 ** 3,
          gpus: [
            {
              vendor: 'apple',
              name: 'Apple M4 Max',
              vramBytes: null,
              integrated: true,
              driverVersion: null,
              backend: 'metal',
            },
          ],
          installedEngines: ['onnxruntime-coreml', 'llama-metal', 'pro-gpu-mps'],
          proGpuPack: { available: true, installed: true, backend: 'mps', version: '23', error: null },
          hardwareEncoders: ['h264_videotoolbox', 'hevc_videotoolbox'],
          runtimeEpoch: 21,
          catalogueEpoch: 32,
          reportedAt: '2026-12-16T18:00:00.000Z',
        },
      } as never,
    ]);

    const result = await sut.runCheck();
    expect(result.desktopFleet).toEqual([
      expect.objectContaining({
        deviceId: 'desk-1',
        name: 'Taylor’s Mac',
        platform: 'macos',
        architecture: 'aarch64',
        sleeping: true,
        sleepState: 'sleeping',
        unifiedMemoryBytes: 48 * 1024 ** 3,
        backends: ['metal'],
        hardwareEncoders: ['h264_videotoolbox', 'hevc_videotoolbox'],
        proGpuPack: { available: true, installed: true, backend: 'mps', version: '23', error: null },
      }),
    ]);
  });

  it('FL-2189: gives each desktop the server budget it holds models to', async () => {
    const gib = 1024 ** 3;
    const profile = (overrides: object) => ({
      schemaVersion: 1,
      platform: 'windows',
      architecture: 'x86_64',
      cpuCores: 16,
      systemMemoryBytes: 32 * gib,
      unifiedMemoryBytes: null,
      gpus: [],
      installedEngines: [],
      proGpuPack: { available: false, installed: false, backend: null, version: null, error: null },
      hardwareEncoders: [],
      reportedAt: '2026-12-18T00:00:00.000Z',
      ...overrides,
    });
    const card = (name: string, vramBytes: number, integrated = false) => ({
      vendor: 'nvidia',
      name,
      vramBytes,
      integrated,
      driverVersion: null,
      backend: 'cuda',
    });
    const helper = (id: string, hardwareProfile: object | null) =>
      ({
        id,
        name: id,
        platform: 'windows',
        architecture: 'x86_64',
        ready: true,
        lastSeenAt: null,
        withdrawn: [],
        hardwareProfile,
      }) as never;
    mocks.mlDestination.getDesktopHelpers.mockResolvedValue([
      // The bigger second card counts, not the first one listed.
      helper('two-cards', profile({ gpus: [card('RTX 3060', 12 * gib), card('RTX 4090', 24 * gib)] })),
      // An integrated GPU's own memory is not borrowed: 75% of RAM.
      helper('integrated', profile({ gpus: [card('UHD 770', 2 * gib, true)] })),
      helper('unknown', null),
    ]);
    const result = await sut.runCheck();
    const fleet = new Map(result.desktopFleet!.map((entry) => [entry.deviceId, entry]));
    expect(fleet.get('two-cards')).toMatchObject({ usableMemoryBytes: 24 * gib, totalMemoryBytes: 24 * gib });
    expect(fleet.get('two-cards')?.memoryBudgets).toEqual(
      expect.arrayContaining([
        { provider: 'CPUExecutionProvider', usableBytes: 24 * gib, totalBytes: 32 * gib },
        { provider: 'CUDAExecutionProvider', usableBytes: 24 * gib, totalBytes: 24 * gib },
        { provider: 'ProGpuCuda', usableBytes: 24 * gib, totalBytes: 24 * gib },
      ]),
    );
    expect(fleet.get('integrated')).toMatchObject({ usableMemoryBytes: 24 * gib, totalMemoryBytes: 32 * gib });
    expect(fleet.get('unknown')).toMatchObject({ usableMemoryBytes: null, totalMemoryBytes: null, memoryBudgets: [] });
  });

  it('FL-2380: returns server processor name and memory, runs warm check embedding, and populates desktopFleet perHour', async () => {
    const gib = 1024 ** 3;
    mocks.hardwareProbe.readServer.mockResolvedValue({
      nvidia: null,
      nvidiaError: null,
      nvidiaRequested: false,
      nvidiaDevice: false,
      renderNodes: [],
      encoders: ['libx264'],
      test: { encoder: 'libx264', gpu: false, speed: 1.1, error: null },
      host: { kernel: '6.8.0-45-generic', gpus: [], dxg: false, groups: [0], root: true },
      cpuModel: 'Intel Celeron J4125',
      memoryBytes: 8 * gib,
    });
    vi.spyOn(
      sut as unknown as { selectRoutedMlDestination: () => Promise<MlSelection> },
      'selectRoutedMlDestination',
    ).mockResolvedValue(mlSelectionStub(MlWorkload.Clip));
    mocks.mlDestination.getDesktopHelpers.mockResolvedValue([
      {
        id: 'desk-measured',
        name: 'Studio Mac',
        platform: 'macos',
        architecture: 'arm64',
        ready: true,
        sleeping: false,
        sleepState: 'awake',
        lastSeenAt: new Date('2026-12-30T10:00:00.000Z'),
        ownerName: 'Taylor',
        household: true,
        withdrawn: [],
        qualifiedWorkloads: ['clip', 'face', 'ocr'],
        workloadRates: { clip: 12_000, face: 9000 },
        hardwareProfile: {
          schemaVersion: 1,
          platform: 'macos',
          architecture: 'aarch64',
          cpuModel: 'Apple M3 Max',
          cpuCores: 14,
          systemMemoryBytes: 64 * gib,
          unifiedMemoryBytes: 48 * gib,
          gpus: [
            {
              vendor: 'apple',
              name: 'Apple M3 Max',
              vramBytes: null,
              integrated: true,
              driverVersion: null,
              backend: 'metal',
            },
          ],
          installedEngines: ['CoreMLExecutionProvider'],
          proGpuPack: { available: true, installed: false, backend: null, version: null, error: null },
          hardwareEncoders: ['h264_videotoolbox'],
          workloadRates: { clip: 15_000, ocr: 8000 },
          reportedAt: '2026-12-30T10:00:00.000Z',
        },
      } as never,
    ]);

    const result = await sut.runCheck();

    // Standard hardware check runs 1 warmup + 1 timed warm embedding so cold load does not skew estimates.
    expect(mocks.machineLearning.encodeText).toHaveBeenCalledTimes(2);
    expect(result.server).toMatchObject({
      cpuModel: 'Intel Celeron J4125',
      memoryBytes: 8 * gib,
    });
    expect(result.desktopFleet).toEqual([
      expect.objectContaining({
        deviceId: 'desk-measured',
        // hardwareProfile.workloadRates overrides older stored workloadRates for clip, while keeping face.
        workloadRates: { clip: 15_000, face: 9000, ocr: 8000 },
        qualifiedWorkloads: [
          { workload: 'clip', modelName: null, provider: 'metal', perHour: 15_000 },
          { workload: 'face', modelName: null, provider: 'metal', perHour: 9000 },
          { workload: 'ocr', modelName: null, provider: 'metal', perHour: 8000 },
        ],
      }),
    ]);

    // A cached check from an older version without cpuModel/memoryBytes backfills them without re-running ffmpeg.
    stored = {
      ...result,
      server: { ...result.server, cpuModel: undefined, memoryBytes: undefined },
      benchmarkScope: 'old-scope',
    };
    mocks.hardwareProbe.readServer.mockClear();
    mocks.hardwareProbe.readHostCpuAndMemory.mockResolvedValue({
      cpuModel: 'Intel Celeron J4125',
      memoryBytes: 8 * gib,
    });
    const backfilled = await sut.getCheck();
    expect(mocks.hardwareProbe.readServer).not.toHaveBeenCalled();
    expect(backfilled.server).toMatchObject({
      cpuModel: 'Intel Celeron J4125',
      memoryBytes: 8 * gib,
    });
  });
});
