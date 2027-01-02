import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MediaOperationDestination,
  MediaOperationKind,
  MlAdmissionRefusal,
  MlDestinationHealth,
  MlWorkerAcceleration,
  MlWorkerReadiness,
  MlWorkerRole,
  MlWorkload,
  QueueName,
  RenderWorkerStatus,
  WorkerCredentialState,
  WorkerInventorySource,
} from 'src/enum.js';
import { MediaOperationRepository } from 'src/repositories/media-operation.repository.js';
import { RenderWorkerService } from 'src/services/render-worker.service.js';
import { RENDER_WORKER_STALE_MS, WorkerInventoryService } from 'src/services/worker-inventory.service.js';
import { mlDestinationStub } from 'test/fixtures/ml-destination.stub.js';
import { ServiceMocks, getMocks } from 'test/utils.js';

const counts = (active: number, waiting: number) => ({
  active,
  waiting,
  completed: 0,
  failed: 0,
  delayed: 0,
  paused: 0,
});

const renderWorker = (overrides: Record<string, unknown> = {}) => ({
  id: '0199a000-0000-7000-8000-000000000001',
  name: 'Studio box',
  destination: MediaOperationDestination.Lan,
  status: RenderWorkerStatus.Active,
  kinds: [MediaOperationKind.StudioExport],
  engineDigest: 'sha256:abc',
  conformanceMaxAgeMs: 86_400_000,
  maxConcurrentOperations: 2,
  maxWallClockMs: null,
  maxOutputBytes: null,
  gpuMemoryBytes: '17179869184',
  activeOperations: 1,
  lastAdmittedAt: new Date().toISOString(),
  lastSeenAt: new Date().toISOString(),
  revokedAt: null,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  ...overrides,
});

/** Frameleaf Cloud, consented and routed for enrichment, whose last check found the server unlinked (FL-159). */
const cloudUnlinked = {
  ...mlDestinationStub.frameleafCloudConsented,
  workloads: [MlWorkload.Enrichment],
  lastProbeHealth: MlDestinationHealth.Unhealthy,
  lastProbeSummary: 'Unreachable: This server is not linked to a Frameleaf account',
  lastProbeWorkloads: null,
  lastProbeCloud: {
    ...mlDestinationStub.frameleafCloudConsented.lastProbeCloud!,
    refusal: {
      refusal: MlAdmissionRefusal.CloudUnavailable,
      detail: 'This server is not linked to a Frameleaf account',
    },
  },
};

describe(WorkerInventoryService.name, () => {
  let sut: WorkerInventoryService;
  let mocks: ServiceMocks;
  let operations: { getDestinationLoad: ReturnType<typeof vi.fn>; getClaimants: ReturnType<typeof vi.fn> };
  let renderWorkers: { list: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    mocks = getMocks();
    operations = { getDestinationLoad: vi.fn().mockResolvedValue([]), getClaimants: vi.fn().mockResolvedValue([]) };
    renderWorkers = { list: vi.fn().mockResolvedValue([]) };

    mocks.mlDestination.getAll.mockResolvedValue([mlDestinationStub.local, mlDestinationStub.lan, cloudUnlinked]);
    mocks.mlDestination.getRoutes.mockResolvedValue([
      { workload: MlWorkload.Face, destinationId: mlDestinationStub.local.id, modelId: null, updatedAt: new Date() },
      { workload: MlWorkload.Clip, destinationId: mlDestinationStub.local.id, modelId: null, updatedAt: new Date() },
      { workload: MlWorkload.Enrichment, destinationId: cloudUnlinked.id, modelId: null, updatedAt: new Date() },
      {
        workload: MlWorkload.RestorationFaithful,
        destinationId: mlDestinationStub.lan.id,
        modelId: null,
        updatedAt: new Date(),
      },
    ]);
    mocks.mlDestination.getById.mockImplementation((id: string) =>
      Promise.resolve([mlDestinationStub.local, mlDestinationStub.lan, cloudUnlinked].find((row) => row.id === id)),
    );
    mocks.mlDestination.getSpend.mockResolvedValue(0);
    mocks.mlDestination.getCloudModelChoices.mockResolvedValue([]);
    mocks.mlDestination.getDesktopHelpers.mockResolvedValue([]);
    mocks.mlDestination.getDesktopWork.mockResolvedValue([]);
    mocks.job.getJobCounts.mockResolvedValue(counts(0, 0));
    mocks.job.isPaused.mockResolvedValue(false);

    sut = new WorkerInventoryService(
      mocks.logger as never,
      mocks.config as never,
      mocks.systemMetadata as never,
      mocks.mlDestination as never,
      mocks.machineLearning as never,
      operations as unknown as MediaOperationRepository,
      mocks.job as never,
      renderWorkers as unknown as RenderWorkerService,
    );
  });

  it('does not expose internal speech as a public runner kind or count', async () => {
    operations.getClaimants.mockResolvedValue([
      { workerId: 'speech-only', kind: MediaOperationKind.SpeechTranscription, count: 3, lastHeartbeatAt: null },
      { workerId: 'restoration', kind: MediaOperationKind.Restoration, count: 2, lastHeartbeatAt: null },
    ]);
    const result = await sut.getInventory();
    expect(result.runners).toEqual([
      { workerId: 'restoration', kinds: [MediaOperationKind.Restoration], activeOperations: 2, lastHeartbeatAt: null },
    ]);
  });

  it('admits Frameleaf Cloud work with the chosen model, and Studio AI with no voice-over model (FL-186, FL-2358)', async () => {
    const facts = mlDestinationStub.frameleafCloudConsented.lastProbeCloud!;
    const workloads = [MlWorkload.Enrichment, MlWorkload.StudioAi];
    const cloud = {
      ...mlDestinationStub.frameleafCloudConsented,
      workloads,
      lastProbeWorkloads: workloads,
      lastProbeCloud: {
        ...facts,
        defaultModels: {},
        modelIds: [...facts.modelIds, 'studio-words'],
        modelGroups: { ...facts.modelGroups, 'studio-words': 'transcription' },
      },
    };
    mocks.mlDestination.getAll.mockResolvedValue([cloud]);
    mocks.mlDestination.getCloudModelChoices.mockResolvedValue([
      { modelGroup: 'descriptions', modelId: 'describe-large', updatedAt: new Date() },
      { modelGroup: 'transcription', modelId: 'studio-words', updatedAt: new Date() },
    ]);

    const inventory = await sut.getInventory();

    const admission = inventory.entries.find((entry) => entry.id === cloud.id)!.admission;
    expect(admission.find(({ workload }) => workload === MlWorkload.Enrichment)).toMatchObject({ admitted: true });
    // voice-over never runs on Frameleaf Cloud, so speech to text alone admits Studio AI
    expect(admission.find(({ workload }) => workload === MlWorkload.StudioAi)).toEqual({
      workload: MlWorkload.StudioAi,
      admitted: true,
      refusal: null,
      detail: null,
    });
  });

  it('lists every ML destination with its role, routes and admission, and never contacts a worker', async () => {
    const inventory = await sut.getInventory();

    const local = inventory.entries.find((entry) => entry.id === mlDestinationStub.local.id)!;
    expect(local).toMatchObject({
      source: WorkerInventorySource.MlDestination,
      role: MlWorkerRole.LibraryAnalysis,
      routedWorkloads: [MlWorkload.Face, MlWorkload.Clip],
      credential: WorkerCredentialState.None,
      leavesNetwork: false,
      configured: true,
      readiness: MlWorkerReadiness.ModelReady,
      acceleration: MlWorkerAcceleration.Unknown,
    });
    expect(local.admission.find((entry) => entry.workload === MlWorkload.Face)).toMatchObject({ admitted: true });

    const lan = inventory.entries.find((entry) => entry.id === mlDestinationStub.lan.id)!;
    expect(lan).toMatchObject({
      role: MlWorkerRole.Restoration,
      routedWorkloads: [MlWorkload.RestorationFaithful],
      credential: WorkerCredentialState.Stored,
    });
    expect(JSON.stringify(inventory)).not.toContain('lan-token');

    expect(mocks.machineLearning.probe).not.toHaveBeenCalled();
    expect(mocks.machineLearning.getRestorationModels).not.toHaveBeenCalled();
  });

  it('shows cloud-first library routing as routed to Frameleaf Cloud, not as local', async () => {
    const inventory = await sut.getInventory();

    expect(inventory.libraryRoutes.find((route) => route.workload === MlWorkload.Enrichment)).toEqual({
      workload: MlWorkload.Enrichment,
      destinationId: cloudUnlinked.id,
      queues: [QueueName.ImageDescription, QueueName.NsfwDetection],
    });
    const cloud = inventory.entries.find((entry) => entry.id === cloudUnlinked.id)!;
    expect(cloud).toMatchObject({
      leavesNetwork: true,
      consentGranted: true,
      credential: WorkerCredentialState.Managed,
      url: null,
      routedWorkloads: [MlWorkload.Enrichment],
    });
    // Not linked: admission would refuse rather than send the work anywhere else.
    expect(cloud.admission).toEqual([
      expect.objectContaining({
        workload: MlWorkload.Enrichment,
        admitted: false,
        refusal: MlAdmissionRefusal.CloudUnavailable,
      }),
    ]);
  });

  it('distinguishes unreachable, not serving and CPU-only workers', async () => {
    mocks.mlDestination.getAll.mockResolvedValue([
      {
        ...mlDestinationStub.local,
        id: 'down',
        lastProbeHealth: MlDestinationHealth.Unhealthy,
        lastProbeWorkloads: null,
      },
      { ...mlDestinationStub.local, id: 'idle', lastProbeWorkloads: [MlWorkload.StudioAi] },
      {
        ...mlDestinationStub.local,
        id: 'cpu',
        lastProbeHardware: {
          preferredAcceleration: 'auto',
          providers: ['CPUExecutionProvider'],
          cudaDeviceCount: 0,
          gpus: [],
        },
      },
      { ...mlDestinationStub.local, id: 'new', lastProbeHealth: MlDestinationHealth.Unknown, lastProbeAt: null },
    ]);

    const { entries } = await sut.getInventory();
    const readiness = Object.fromEntries(entries.map((entry) => [entry.id, entry.readiness]));

    expect(readiness).toEqual({
      down: MlWorkerReadiness.Unreachable,
      idle: MlWorkerReadiness.NotServing,
      cpu: MlWorkerReadiness.Cpu,
      new: MlWorkerReadiness.Unknown,
    });
    expect(entries.find((entry) => entry.id === 'cpu')?.acceleration).toBe(MlWorkerAcceleration.Cpu);
  });

  it('reports the library backlog of the routed queues and ignores paused ones', async () => {
    const byQueue: Partial<Record<QueueName, [number, number]>> = {
      [QueueName.FaceDetection]: [2, 30],
      [QueueName.Ocr]: [0, 99],
    };
    mocks.job.getJobCounts.mockImplementation((queue) => Promise.resolve(counts(...(byQueue[queue] ?? [0, 0]))));
    mocks.job.isPaused.mockImplementation((queue) => Promise.resolve(queue === QueueName.Ocr));

    const inventory = await sut.getInventory();

    expect(inventory.libraryBacklog).toBe(32);
    const local = inventory.entries.find((entry) => entry.id === mlDestinationStub.local.id)!;
    expect(local).toMatchObject({ activeOperations: 2, queuedOperations: 30 });
  });

  it('shows restoration load, and a shared-GPU restoration worker waiting for library analysis', async () => {
    mocks.mlDestination.getAll.mockResolvedValue([
      mlDestinationStub.local,
      { ...mlDestinationStub.lan, sharesLibraryHardware: true },
    ]);
    operations.getDestinationLoad.mockResolvedValue([
      { destinationId: mlDestinationStub.lan.id, queued: 3, active: 1 },
    ]);
    mocks.job.getJobCounts.mockImplementation((queue) =>
      Promise.resolve(queue === QueueName.SmartSearch ? counts(1, 5) : counts(0, 0)),
    );

    const inventory = await sut.getInventory();

    expect(inventory.entries.find((entry) => entry.id === mlDestinationStub.lan.id)).toMatchObject({
      sharesLibraryHardware: true,
      waitingForLibraryAnalysis: true,
      activeOperations: 1,
      queuedOperations: 3,
    });
  });

  it('marks restoration refused on an endpoint library analysis uses', async () => {
    const sameUrl = { ...mlDestinationStub.lan, url: mlDestinationStub.local.url };
    mocks.mlDestination.getAll.mockResolvedValue([mlDestinationStub.local, sameUrl]);
    mocks.mlDestination.getById.mockImplementation((id: string) =>
      Promise.resolve(id === mlDestinationStub.local.id ? mlDestinationStub.local : sameUrl),
    );

    const { entries } = await sut.getInventory();

    expect(entries.find((entry) => entry.id === sameUrl.id)?.admission).toEqual([
      expect.objectContaining({
        workload: MlWorkload.RestorationFaithful,
        admitted: false,
        refusal: MlAdmissionRefusal.RoleConflict,
      }),
    ]);
  });

  it('lists render workers by check-in and never with an address', async () => {
    renderWorkers.list.mockResolvedValue([
      renderWorker(),
      renderWorker({ id: 'stale', lastSeenAt: new Date(Date.now() - RENDER_WORKER_STALE_MS - 1000).toISOString() }),
      renderWorker({ id: 'revoked', status: RenderWorkerStatus.Revoked }),
    ]);

    const { entries } = await sut.getInventory();
    const render = entries.filter((entry) => entry.source === WorkerInventorySource.RenderWorker);

    expect(render.map((entry) => [entry.id, entry.readiness])).toEqual([
      ['0199a000-0000-7000-8000-000000000001', MlWorkerReadiness.ModelReady],
      ['stale', MlWorkerReadiness.Unreachable],
      ['revoked', MlWorkerReadiness.Disabled],
    ]);
    expect(render[0]).toMatchObject({
      url: null,
      credential: WorkerCredentialState.Enrolled,
      gpuMemoryBytes: 17_179_869_184,
      activeOperations: 1,
      maxConcurrentOperations: 2,
    });
  });

  it('lists each approved Frameleaf Desktop helper as ready or not answering', async () => {
    const seen = new Date('2026-11-06T10:00:00.000Z');
    mocks.mlDestination.getDesktopHelpers.mockResolvedValue([
      {
        id: 'mac',
        name: 'Studio Mac',
        platform: 'macos',
        ready: true,
        lastSeenAt: seen,
        ownerName: 'Taylor',
        household: true,
        withdrawn: [],
      },
      {
        id: 'pc',
        name: 'Office PC',
        platform: 'windows',
        ready: false,
        lastSeenAt: null,
        ownerName: 'Emma',
        household: false,
        // it failed face work three times in a row: held back until then, and text work only needs qualifying again
        withdrawn: [
          { workload: 'face', until: seen },
          { workload: 'ocr', until: null },
        ],
      },
    ]);

    const { entries, desktopHelpers } = await sut.getInventory();

    // FL-1484: whose account is signed in on each, and whether it works on everyone's photos
    expect(desktopHelpers).toMatchObject([
      {
        id: 'mac',
        name: 'Studio Mac',
        platform: 'macos',
        ready: true,
        lastSeenAt: seen.toISOString(),
        ownerName: 'Taylor',
        household: true,
        withdrawn: [],
      },
      {
        id: 'pc',
        name: 'Office PC',
        platform: 'windows',
        ready: false,
        lastSeenAt: null,
        ownerName: 'Emma',
        household: false,
        withdrawn: [
          { workload: 'face', until: seen.toISOString() },
          { workload: 'ocr', until: null },
        ],
      },
    ]);
    // apps reading entries see no new kind of source
    expect(entries.some((entry) => entry.id === 'mac' || entry.id === 'pc')).toBe(false);
  });

  describe('what each computer does and can take (FL-2537)', () => {
    const desktop = (overrides: Record<string, unknown> = {}) => ({
      id: 'pc',
      name: 'Office PC',
      platform: 'windows' as const,
      ready: true,
      lastSeenAt: new Date(),
      ownerName: 'Ada',
      household: true,
      withdrawn: [],
      withdrawnWorkloads: [],
      qualifiedWorkloads: ['clip', 'face', 'description'],
      ...overrides,
    });
    const reasons = async (overrides?: Record<string, unknown>) => {
      mocks.mlDestination.getDesktopHelpers.mockResolvedValue([desktop(overrides)]);
      const { desktopHelpers } = await sut.getInventory();
      return Object.fromEntries(desktopHelpers[0].canTake!.map(({ workload, reason }) => [workload, reason]));
    };

    it('counts the work a desktop holds per kind, and takes it off the server it is routed to', async () => {
      mocks.job.getJobCounts.mockImplementation((queue) =>
        Promise.resolve(queue === QueueName.FaceDetection ? counts(5, 9) : counts(0, 0)),
      );
      mocks.mlDestination.getDesktopHelpers.mockResolvedValue([desktop(), desktop({ id: 'idle' })]);
      mocks.mlDestination.getDesktopWork.mockResolvedValue([
        { deviceId: 'pc', workload: 'face', active: 2 },
        { deviceId: 'pc', workload: 'face-eye-score', active: 1 },
        { deviceId: 'pc', workload: 'made-up', active: 4 },
      ]);

      const { entries, desktopHelpers } = await sut.getInventory();

      expect(desktopHelpers.map(({ working }) => working)).toEqual([[{ workload: MlWorkload.Face, active: 3 }], []]);
      expect(entries.find(({ id }) => id === mlDestinationStub.local.id)!.working).toEqual([
        { workload: MlWorkload.Face, active: 2 },
      ]);
    });

    it("leaves work a desktop was given out of this server's own (FL-2543)", async () => {
      mocks.job.getJobCounts.mockImplementation((queue) =>
        Promise.resolve(queue === QueueName.FaceDetection ? counts(5, 9) : counts(0, 0)),
      );
      mocks.mlDestination.getRoutes.mockResolvedValue([
        {
          workload: MlWorkload.Face,
          destinationId: mlDestinationStub.local.id,
          modelId: null,
          updatedAt: new Date(),
          desktopPool: true,
        },
      ]);
      const { entries } = await sut.getInventory();
      const local = entries.find(({ id }) => id === mlDestinationStub.local.id)!;
      expect(local.working).toEqual([]);
      expect(local.routedWorkloads).toEqual([MlWorkload.Face]);
    });

    it('asks for the models of a desktop that answers without any (FL-2543)', async () => {
      await expect(reasons({ ready: false, sleeping: false, qualifiedWorkloads: [] })).resolves.toMatchObject({
        [MlWorkload.Face]: 'no-model',
      });
    });

    it('gives one reason for each kind of work a desktop cannot take', async () => {
      await expect(reasons()).resolves.toEqual({
        [MlWorkload.Clip]: null,
        [MlWorkload.Face]: null,
        [MlWorkload.Enrichment]: null,
        [MlWorkload.Ocr]: 'no-model',
        [MlWorkload.PetRecognition]: 'no-model',
        [MlWorkload.StudioAi]: 'no-model',
        [MlWorkload.RestorationFaithful]: 'no-model',
        [MlWorkload.RestorationCreative]: 'pro-gpu-pack-needed',
        [MlWorkload.Interpolation]: 'pro-gpu-pack-needed',
        [MlWorkload.Upscale]: 'not-supported',
      });
    });

    it('says when a desktop is turned off for the work, held back, not answering or only for its owner', async () => {
      const switches = { ai: true, descriptions: false, speech: true, studio: true, restoration: true };
      await expect(reasons({ categorySwitches: switches })).resolves.toMatchObject({
        [MlWorkload.Enrichment]: 'turned-off',
        [MlWorkload.Face]: null,
      });
      await expect(reasons({ withdrawnWorkloads: [{ workload: 'face', until: null }] })).resolves.toMatchObject({
        [MlWorkload.Face]: 'held-back',
        [MlWorkload.Clip]: null,
      });
      await expect(reasons({ ready: false, qualifiedWorkloads: [] })).resolves.toMatchObject({
        [MlWorkload.Face]: 'not-answering',
      });
      await expect(reasons({ household: false })).resolves.toMatchObject({
        [MlWorkload.Face]: 'own-photos-only',
        [MlWorkload.Ocr]: 'no-model',
      });
    });

    it('does the same for computers added by address, working, idle and not answering', async () => {
      mocks.mlDestination.getAll.mockResolvedValue([
        mlDestinationStub.lan,
        {
          ...mlDestinationStub.lan,
          id: 'down',
          lastProbeHealth: MlDestinationHealth.Unhealthy,
          lastProbeWorkloads: null,
        },
        { ...mlDestinationStub.lan, id: 'off', enabled: false },
        cloudUnlinked,
      ]);
      operations.getDestinationLoad.mockResolvedValue([
        { destinationId: mlDestinationStub.lan.id, queued: 0, active: 1 },
      ]);

      const { entries } = await sut.getInventory();
      const of = (id: string) => {
        const entry = entries.find((item) => item.id === id)!;
        const canTake = Object.fromEntries(entry.canTake!.map(({ workload, reason }) => [workload, reason]));
        return {
          working: entry.working,
          faithful: canTake[MlWorkload.RestorationFaithful],
          face: canTake[MlWorkload.Face],
        };
      };

      expect(of(mlDestinationStub.lan.id)).toEqual({
        working: [{ workload: MlWorkload.RestorationFaithful, active: 1 }],
        faithful: null,
        face: 'not-supported',
      });
      expect(of('down')).toEqual({ working: [], faithful: 'not-answering', face: 'not-answering' });
      expect(of('off')).toMatchObject({ faithful: 'turned-off' });
      const cloud = entries.find((entry) => entry.id === cloudUnlinked.id)!;
      expect(cloud.canTake).toContainEqual({ workload: MlWorkload.Enrichment, reason: 'not-answering' });
    });

    it('says which renders a Studio helper is making, and keeps them out of the restoration runners', async () => {
      renderWorkers.list.mockResolvedValue([renderWorker(), renderWorker({ id: 'idle', activeOperations: 0 })]);
      operations.getClaimants.mockResolvedValue([
        { workerId: renderWorker().id, kind: MediaOperationKind.StudioExport, count: 1, lastHeartbeatAt: null },
      ]);

      const { entries, runners } = await sut.getInventory();

      const render = entries.filter((entry) => entry.source === WorkerInventorySource.RenderWorker);
      expect(render.map(({ rendering }) => rendering)).toEqual([
        [{ kind: MediaOperationKind.StudioExport, active: 1 }],
        [],
      ]);
      expect(runners).toEqual([]);
    });
  });

  it('names the server processes running restorations, merged per process', async () => {
    const heartbeat = new Date('2026-09-23T10:00:00.000Z');
    operations.getClaimants.mockResolvedValue([
      { workerId: 'restoration:server:42', kind: MediaOperationKind.Restoration, count: 1, lastHeartbeatAt: heartbeat },
      {
        workerId: 'restoration:server:42',
        kind: MediaOperationKind.RestorationPreview,
        count: 1,
        lastHeartbeatAt: null,
      },
    ]);

    const { runners } = await sut.getInventory();

    expect(runners).toEqual([
      {
        workerId: 'restoration:server:42',
        kinds: [MediaOperationKind.Restoration, MediaOperationKind.RestorationPreview],
        activeOperations: 2,
        lastHeartbeatAt: heartbeat.toISOString(),
      },
    ]);
  });

  it('exposes additive v3 desktop telemetry, dynamic withdrawnWorkloads, categorySwitches, and render link', async () => {
    const seen = new Date('2026-12-16T18:30:00.000Z');
    mocks.mlDestination.getDesktopHelpers.mockResolvedValue([
      {
        id: 'desk-v3',
        name: 'Office PC',
        platform: 'windows',
        ready: true,
        lastSeenAt: seen,
        ownerName: 'Ada',
        household: true,
        withdrawn: [{ workload: 'face', until: seen }],
        withdrawnWorkloads: [{ workload: 'inpaint', until: seen }],
        sleeping: false,
        sleepingSince: null,
        sleepState: 'awake',
        categorySwitches: { ai: true, descriptions: true, speech: true, studio: false, restoration: true },
        proGpuPack: { available: true, installed: false, backend: 'cuda', version: null, error: null },
        linkedRenderWorkerId: '0199a000-0000-7000-8000-000000000001',
        protocolVersion: 3,
        hardwareProfile: {
          schemaVersion: 1,
          platform: 'windows',
          architecture: 'x86_64',
          cpuModel: 'AMD Ryzen 9',
          cpuCores: 16,
          systemMemoryBytes: 32 * 1024 ** 3,
          unifiedMemoryBytes: null,
          gpus: [],
          installedEngines: ['onnxruntime-cuda'],
          proGpuPack: { available: true, installed: false, backend: 'cuda', version: null, error: null },
          hardwareEncoders: ['h264_nvenc'],
          reportedAt: seen.toISOString(),
        },
      } as never,
    ]);

    const { desktopHelpers } = await sut.getInventory();
    expect(desktopHelpers).toEqual([
      expect.objectContaining({
        id: 'desk-v3',
        withdrawn: [{ workload: 'face', until: seen.toISOString() }],
        withdrawnWorkloads: [{ workload: 'inpaint', until: seen.toISOString() }],
        sleeping: false,
        sleepState: 'awake',
        categorySwitches: { ai: true, descriptions: true, speech: true, studio: false, restoration: true },
        proGpuPack: { available: true, installed: false, backend: 'cuda', version: null, error: null },
        linkedRenderWorkerId: '0199a000-0000-7000-8000-000000000001',
        protocolVersion: 3,
      }),
    ]);
  });
});
