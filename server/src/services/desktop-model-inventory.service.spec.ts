import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaults } from 'src/config.js';
import { MlWorkload } from 'src/enum.js';
import { DesktopQualificationService } from 'src/services/desktop-qualification.service.js';
import { getConfig } from 'src/utils/config.js';

vi.mock('src/utils/config.js', () => ({ getConfig: vi.fn() }));
const auth = { authenticate: vi.fn() };
const workers = { owner: vi.fn() };
const policies = { read: vi.fn() };
const grant = { deviceId: 'device', sessionId: 'session', authorizationEpoch: 2, credentialHash: Buffer.alloc(32) };
import { parseDesktopModelCatalogue } from 'src/utils/desktop-model-catalogue.js';

const catalogue = parseDesktopModelCatalogue(
  JSON.parse(readFileSync(join(process.cwd(), 'resources/desktop/model-catalogue.json'), 'utf8')),
);
const payload = JSON.stringify({
  provider: 'CPUExecutionProvider',
  runtimeSourceRevision: catalogue.profiles[0].runtimeSourceRevision,
});
const service = new DesktopQualificationService(
  auth as never,
  {} as never,
  {} as never,
  {} as never,
  {} as never,
  workers as never,
  policies as never,
  {} as never,
);

beforeEach(() => {
  vi.resetAllMocks();
  auth.authenticate.mockResolvedValue(grant);
  workers.owner.mockResolvedValue('owner');
  policies.read.mockResolvedValue({ revisionId: 'policy' });
  vi.mocked(getConfig).mockResolvedValue(structuredClone(defaults));
});

it('authenticates exact inventory bytes and returns only advisory selected-model facts', async () => {
  const result = await service.inventory('token', 'proof', payload);
  expect(auth.authenticate).toHaveBeenCalledWith('token', 'proof', 'models', payload);
  expect(workers.owner).toHaveBeenCalledWith(grant);
  expect(policies.read).toHaveBeenCalledWith('owner');
  expect(result).toMatchObject({ protocolVersion: 1, ...JSON.parse(payload) });
  expect(result.workloads).toHaveLength(4);
  expect(result.workloads.find((item) => item.workload === MlWorkload.Clip)?.state).toBe('eligible');
  expect(JSON.stringify(result)).not.toMatch(/authToken|destinationId|credentialHash|https?:/);
});

it('refuses invalid credentials before reading settings or owner facts', async () => {
  auth.authenticate.mockRejectedValue(new Error('invalid'));
  await expect(service.inventory('token', 'proof', payload)).rejects.toThrow('invalid');
  expect(workers.owner).not.toHaveBeenCalled();
  expect(getConfig).not.toHaveBeenCalled();
});

it('requires a current owner and enabled account policy', async () => {
  workers.owner.mockResolvedValue(undefined);
  await expect(service.inventory('token', 'proof', payload)).rejects.toThrow('desktop_worker_credential_invalid');
  workers.owner.mockResolvedValue('owner');
  policies.read.mockResolvedValue(undefined);
  await expect(service.inventory('token', 'proof', payload)).rejects.toThrow('desktop_pool_policy_required');
  expect(getConfig).not.toHaveBeenCalled();
});

it('refuses caller-supplied settings', async () => {
  await expect(
    service.inventory('token', 'proof', JSON.stringify({ ...JSON.parse(payload), url: 'http://other' })),
  ).rejects.toThrow('desktop_qualification_payload_invalid');
});

it('offers every enabled task from the machine-learning settings alone, with no destination or route', async () => {
  const result = await service.inventory('token', 'proof', payload);
  expect(result.workloads.map((item) => item.state)).not.toContain('pinned');
  expect(result.workloads.map((item) => item.state)).not.toContain('legacy');
  expect(result.workloads.map((item) => item.state)).not.toContain('unavailable');
  const config = structuredClone(defaults);
  config.machineLearning.clip.enabled = false;
  vi.mocked(getConfig).mockResolvedValue(config);
  const disabled = await service.inventory('token', 'proof', payload);
  expect(disabled.workloads.find((item) => item.workload === MlWorkload.Clip)?.state).toBe('disabled');
});

it('serves the server’s own catalogue profile for each eligible model on protocol 2, and none on protocol 1', async () => {
  const v1 = await service.inventory('token', 'proof', payload);
  expect(v1.protocolVersion).toBe(1);
  expect(v1.workloads.every((item) => !('profiles' in item))).toBe(true);
  const v2 = await service.inventory('token', 'proof', JSON.stringify({ ...JSON.parse(payload), protocolVersion: 2 }));
  expect(v2.protocolVersion).toBe(2);
  const eligible = v2.workloads.filter((item) => item.state === 'eligible');
  expect(eligible.length).toBeGreaterThan(0);
  for (const item of eligible) {
    expect(item.profiles!.map((profile) => profile.modelKey)).toEqual(item.modelKeys);
    for (const profile of item.profiles!)
      expect(profile).toEqual(
        catalogue.profiles.find(
          (raw: { modelKey: string; spec: { provider: string }; runtimeSourceRevision: string }) =>
            raw.modelKey === profile.modelKey &&
            raw.spec.provider === 'CPUExecutionProvider' &&
            raw.runtimeSourceRevision === JSON.parse(payload).runtimeSourceRevision,
        ),
      );
  }
  expect(v2.workloads.filter((item) => item.state !== 'eligible' && item.profiles !== undefined)).toEqual([]);
});

it('only serves workloads explicitly routed to computers when processing order routes other work to the server', async () => {
  const { MlDestinationKind, MlProcessingSource } = await import('src/enum.js');
  const mlDestinations = {
    getProcessingOrder: vi.fn().mockResolvedValue({
      order: [MlProcessingSource.Local, MlProcessingSource.Desktops, MlProcessingSource.Cloud],
      overrides: {
        [MlWorkload.Clip]: [MlProcessingSource.Desktops],
        [MlWorkload.Face]: [MlProcessingSource.Desktops],
        [MlWorkload.Ocr]: [MlProcessingSource.Desktops],
      },
    }),
    getAll: vi.fn().mockResolvedValue([
      {
        id: 'local-1',
        kind: MlDestinationKind.Local,
        enabled: true,
        workloads: Object.values(MlWorkload),
      },
      { id: 'lan-1', kind: MlDestinationKind.Lan, enabled: true, workloads: [MlWorkload.Ocr] },
    ]),
    // FL-2543: text in photos was given to one computer added by address
    getRouteStates: vi.fn().mockResolvedValue([{ workload: MlWorkload.Ocr, destinationId: 'lan-1', origin: 'pinned' }]),
  };
  const routedService = new DesktopQualificationService(
    auth as never,
    {} as never,
    {} as never,
    { get: vi.fn().mockResolvedValue(null), setEntry: vi.fn().mockResolvedValue(undefined) } as never,
    {} as never,
    workers as never,
    policies as never,
    {} as never,
    mlDestinations as never,
  );
  const v3 = await routedService.inventory(
    'token',
    'proof',
    JSON.stringify({
      provider: 'CPUExecutionProvider',
      runtimeSourceRevision: 'f2c451a6bf71ca3f3aec986e07f0852937268e2f',
      protocolVersion: 3,
    }),
  );
  const eligibleV3 = (v3.v3Workloads ?? []).filter((item) => item.state === 'eligible').map((item) => item.workload);
  expect(eligibleV3.sort()).toEqual(['clip', 'face']);
  expect(v3.v3Workloads?.find((item) => item.workload === 'ocr')?.state).toBe('pinned');
  expect(v3.workloads.find((item) => item.workload === MlWorkload.Clip)?.state).toBe('eligible');
  expect(v3.workloads.find((item) => item.workload === MlWorkload.Face)?.state).toBe('eligible');
  expect(v3.workloads.find((item) => item.workload === MlWorkload.Ocr)?.state).toBe('pinned');
});

it('excludes Cloud-only workloads (e.g. descriptions on Frameleaf Cloud) and Nowhere routes even when Desktops is first', async () => {
  const { MlDestinationKind, MlProcessingSource } = await import('src/enum.js');
  const configWithCloudDescriptions = structuredClone(defaults);
  configWithCloudDescriptions.machineLearning.imageDescription.enabled = true;
  configWithCloudDescriptions.machineLearning.imageDescription.modelName = 'Qwen/Qwen2.5-VL-7B-Instruct';
  configWithCloudDescriptions.frameleafCloud.cloudMl.enabled = true;
  configWithCloudDescriptions.frameleafCloud.cloudMl.routing.descriptions = 'cloud';
  vi.mocked(getConfig).mockResolvedValue(configWithCloudDescriptions);

  const mlDestinations = {
    getProcessingOrder: vi.fn().mockResolvedValue({
      order: [MlProcessingSource.Desktops, MlProcessingSource.Local, MlProcessingSource.Cloud],
      overrides: {
        [MlWorkload.Clip]: [MlProcessingSource.Desktops],
        [MlWorkload.Face]: [MlProcessingSource.Desktops],
        [MlWorkload.Ocr]: [],
        [MlWorkload.StudioAi]: [MlProcessingSource.Local],
      },
    }),
    getAll: vi.fn().mockResolvedValue([
      {
        id: 'local-1',
        kind: MlDestinationKind.Local,
        enabled: true,
        workloads: Object.values(MlWorkload),
      },
    ]),
    getRouteStates: vi.fn().mockResolvedValue([]),
  };
  const serviceWithCloudDescriptions = new DesktopQualificationService(
    auth as never,
    {} as never,
    {} as never,
    { get: vi.fn().mockResolvedValue(null), setEntry: vi.fn().mockResolvedValue(undefined) } as never,
    {} as never,
    workers as never,
    policies as never,
    {} as never,
    mlDestinations as never,
  );
  const v3 = await serviceWithCloudDescriptions.inventory(
    'token',
    'proof',
    JSON.stringify({
      provider: 'CPUExecutionProvider',
      runtimeSourceRevision: 'f2c451a6bf71ca3f3aec986e07f0852937268e2f',
      protocolVersion: 3,
    }),
  );
  expect(v3.v3Workloads?.find((item) => item.workload === 'description')?.state).toBe('pinned');
  expect(v3.v3Workloads?.find((item) => item.workload === 'ocr')?.state).toBe('pinned');
  expect(v3.v3Workloads?.find((item) => item.workload === 'speech-transcribe')?.state).toBe('pinned');
  expect(v3.v3Workloads?.find((item) => item.workload === 'clip')?.state).toBe('eligible');
  expect(v3.v3Workloads?.find((item) => item.workload === 'face')?.state).toBe('eligible');
});

describe('FL-2189 inventory telemetry', () => {
  const hardwareProfile = {
    schemaVersion: 1,
    platform: 'linux',
    architecture: 'x86_64',
    cpuCores: 8,
    systemMemoryBytes: 16 * 1024 ** 3,
    unifiedMemoryBytes: null,
    gpus: [],
    installedEngines: [],
    proGpuPack: { available: false, installed: false, backend: null, version: null, error: null },
    hardwareEncoders: [],
    reportedAt: '2026-12-18T00:00:00.000Z',
  };
  const withProfile = (profile: object) =>
    JSON.stringify({ ...JSON.parse(payload), protocolVersion: 1, hardwareProfile: profile });
  const build = (existing: Record<string, unknown> | undefined, merged = true) => {
    const metadata = {
      get: vi.fn().mockResolvedValue(existing ? { devices: { device: existing } } : null),
      mergeEntry: vi.fn().mockResolvedValue(merged),
      setEntry: vi.fn().mockResolvedValue(undefined),
    };
    const routed = new DesktopQualificationService(
      auth as never,
      {} as never,
      {} as never,
      metadata as never,
      {} as never,
      workers as never,
      policies as never,
      {} as never,
    );
    return { metadata, routed };
  };

  it('patches the device entry with mergeEntry and reads the telemetry once', async () => {
    const { metadata, routed } = build({ protocolVersion: 3, sleepState: 'awake', linkedRenderWorkerId: 'w' });
    await routed.inventory('token', 'proof', withProfile(hardwareProfile));
    expect(metadata.get).toHaveBeenCalledOnce();
    expect(metadata.setEntry).not.toHaveBeenCalled();
    expect(metadata.mergeEntry).toHaveBeenCalledExactlyOnceWith(
      'frameleaf-desktop-telemetry',
      'devices',
      'device',
      expect.objectContaining({ protocolVersion: 1, sleepState: 'awake', sleepingSince: null, hardwareProfile }),
    );
  });

  it('writes nothing when only reportedAt changed', async () => {
    const { metadata, routed } = build({
      protocolVersion: 1,
      sleepState: 'awake',
      sleepingSince: null,
      hardwareProfile: { ...hardwareProfile, reportedAt: '2026-12-01T00:00:00.000Z' },
    });
    await routed.inventory('token', 'proof', withProfile(hardwareProfile));
    expect(metadata.mergeEntry).not.toHaveBeenCalled();
    expect(metadata.setEntry).not.toHaveBeenCalled();

    // A real change is written.
    await routed.inventory('token', 'proof', withProfile({ ...hardwareProfile, cpuCores: 16 }));
    expect(metadata.mergeEntry).toHaveBeenCalledOnce();
  });

  it('creates the entry when the device has none yet', async () => {
    const { metadata, routed } = build(undefined, false);
    await routed.inventory('token', 'proof', withProfile(hardwareProfile));
    expect(metadata.setEntry).toHaveBeenCalledExactlyOnceWith(
      'frameleaf-desktop-telemetry',
      'devices',
      'device',
      expect.objectContaining({ protocolVersion: 1, hardwareProfile }),
    );
  });
});
