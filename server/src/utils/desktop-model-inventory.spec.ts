import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { defaults } from 'src/config.js';
import { DesktopModelInventoryDto, DesktopModelInventoryRequestSchema } from 'src/dtos/desktop-model-inventory.dto.js';
import { MlWorkload } from 'src/enum.js';
import { parseDesktopClipSpaces } from 'src/utils/desktop-clip-space.js';
import { parseDesktopModelCatalogue } from 'src/utils/desktop-model-catalogue.js';
import {
  isUnmirroredPlaceholderProfile,
  selectDesktopModelInventory,
  selectDesktopV3ModelInventory,
} from 'src/utils/desktop-model-inventory.js';

const catalogue = parseDesktopModelCatalogue(
  JSON.parse(readFileSync('resources/desktop/model-catalogue.json', 'utf8')),
);
const spaces = parseDesktopClipSpaces(
  JSON.parse(readFileSync('resources/desktop/model-spaces.json', 'utf8')),
  catalogue,
);
/** The shipped settings with a search model the desktop catalogue has profiles for (FL-2376). */
const desktopDefaults = () => {
  const config = structuredClone(defaults);
  config.machineLearning.clip.modelName = 'ViT-B-16-SigLIP-384__webli';
  return config;
};
const request = { provider: 'CPUExecutionProvider', runtimeSourceRevision: 'f2c451a6bf71ca3f3aec986e07f0852937268e2f' };
// The protocol 1 inventory offers text reading only under the PP-OCRv5 release keys: the default,
// PP-OCRv6_small, is qualified for protocol 3 runtimes alone (FL-2373).
const setup = () => {
  const config = desktopDefaults().machineLearning;
  config.ocr.modelName = 'PP-OCRv5_mobile';
  return { ...request, catalogue, spaces, config };
};
it('offers the default text-reading model to protocol 3 desktops only', () => {
  const legacy = selectDesktopModelInventory({ ...setup(), config: structuredClone(defaults.machineLearning) });
  expect(legacy[1]).toMatchObject({ workload: MlWorkload.Ocr, state: 'unsupported', modelKeys: [] });
  const v3 = selectDesktopV3ModelInventory({
    config: structuredClone(defaults),
    catalogue,
    spaces,
    provider: 'CPUExecutionProvider',
    runtimeSourceRevision: '64eae8b8b2d8ef62db65f75bcc863f36667dd598',
  }).find((item) => item.workload === 'ocr');
  expect(v3).toMatchObject({ state: 'eligible', modelNames: [defaults.machineLearning.ocr.modelName] });
  expect(v3?.modelKeys).toHaveLength(1);
});
it('names object removal only to a desktop whose runtime lists it, and leaves Remove alone', () => {
  const gib = 1024 ** 3;
  const known = '64eae8b8b2d8ef62db65f75bcc863f36667dd598';
  const later = 'efe40ba9722bc39d1bb79ebc7764197e60c8e5cf';
  const highCuda = catalogue.profiles.find(
    (item) =>
      (item.workload as string) === 'object-removal' &&
      item.modelName === 'objectclear' &&
      (item.spec.provider as string) === 'ProGpuCuda' &&
      item.runtimeSourceRevision === later,
  )!;
  expect(highCuda).toBeDefined();
  const list = (runtimeSourceRevision: string, vramBytes = 12 * gib) =>
    selectDesktopV3ModelInventory({
      config: structuredClone(defaults),
      catalogue,
      spaces,
      provider: 'ProGpuCuda',
      runtimeSourceRevision,
      hardwareProfile: {
        platform: 'windows',
        systemRamBytes: 32 * gib,
        gpus: [{ backend: 'cuda', name: 'card', vramBytes }],
        proGpuPack: { installed: true },
      } as never,
    });
  // An installed desktop refuses the whole list over a workload it does not know
  expect(list(known).map((item) => item.workload)).not.toContain('object-removal');
  expect(list(known)).toHaveLength(24);
  const offered = (vramBytes?: number) => list(later, vramBytes).find((item) => item.workload === 'object-removal');
  expect(offered()).toMatchObject({ state: 'eligible', modelNames: ['objectclear'], modelKeys: [highCuda.modelKey] });
  expect(offered(4 * gib)).toMatchObject({ state: 'unsupported', reason: 'insufficient-memory' });
});
it.each(['CPUExecutionProvider', 'CoreMLExecutionProvider'])(
  'advertises complete compiled groups for %s from the settings alone',
  (provider) => {
    const input = { ...setup(), provider };
    const original = structuredClone(input);
    const result = selectDesktopModelInventory(input);
    expect(result.map(({ workload, state, modelKeys }) => [workload, state, modelKeys.length])).toEqual([
      [MlWorkload.Clip, 'eligible', 3],
      [MlWorkload.Ocr, 'eligible', 1],
      [MlWorkload.Face, 'eligible', 1],
      [MlWorkload.Enrichment, 'unsupported', 0],
    ]);
    expect(JSON.stringify(result)).not.toMatch(/localhost|frameleaf-machine-learning|destinationId/);
    expect(input).toEqual(original);
    expect(
      DesktopModelInventoryDto.schema.parse({ protocolVersion: 1, ...request, provider, workloads: result }),
    ).toBeDefined();
  },
);
it('offers a desktop no search work for the default search model until the catalogue has a profile (FL-2376)', () => {
  expect(defaults.machineLearning.clip.modelName).toBe('ViT-B-16-SigLIP2__webli');
  expect(catalogue.profiles.some((profile) => profile.modelName === defaults.machineLearning.clip.modelName)).toBe(
    false,
  );

  const [clip, , face] = selectDesktopModelInventory({
    ...setup(),
    config: structuredClone(defaults.machineLearning),
  });
  expect([clip.workload, clip.state, clip.modelKeys]).toEqual([MlWorkload.Clip, 'unsupported', []]);
  // face recognition is offered as before (the default OCR model is protocol 3 only)
  expect(face.state).toBe('eligible');

  const v3 = selectDesktopV3ModelInventory({ ...setup(), config: structuredClone(defaults) });
  const search = v3.find((entry) => entry.workload === 'clip');
  expect([search?.state, search?.modelKeys]).toEqual(['unsupported', []]);
});

it.each(['model', 'options', 'provider', 'source'])('does not substitute another %s', (change) => {
  const input = setup();
  switch (change) {
    case 'model': {
      input.config.facialRecognition.modelName = 'yunet_sface';
      break;
    }
    case 'options': {
      input.config.facialRecognition.minScore = 0.8;
      break;
    }
    case 'provider': {
      // a provider the release has no profile for (CUDA and OpenVINO twins exist since epoch 12)
      input.provider = 'MIGraphXExecutionProvider';
      break;
    }
    case 'source': {
      input.runtimeSourceRevision = 'f'.repeat(40);
      // No default
      break;
    }
  }
  const result = selectDesktopModelInventory(input);
  expect(result[2]).toMatchObject({ state: 'unsupported', modelKeys: [] });
  if (change === 'model' || change === 'options') expect(result[1].state).toBe('eligible');
});
it('keeps disabled models disabled', () => {
  const input = setup();
  input.config.facialRecognition.enabled = false;
  expect(selectDesktopModelInventory(input)[2]).toMatchObject({ state: 'disabled', modelKeys: [] });
  expect(selectDesktopModelInventory(input)[1].state).toBe('eligible');
  input.config.enabled = false;
  expect(
    selectDesktopModelInventory(input).every((item) => item.state === 'disabled' && item.modelKeys.length === 0),
  ).toBe(true);
});
it('rejects protocol/request additions and keys in a refused inventory entry', () => {
  expect(() => DesktopModelInventoryRequestSchema.parse({ ...request, url: 'https://untrusted.invalid' })).toThrow();
  const workloads = selectDesktopModelInventory(setup());
  workloads[2].state = 'pinned';
  expect(() => DesktopModelInventoryDto.schema.parse({ protocolVersion: 1, ...request, workloads })).toThrow();
});

it.each([
  '25b22c16e47a27a2eb50017d838497abce850d11',
  '1ca4d52e2b8158d89d8de8b17e1e6535e17691f4',
  'f93c34d196955da3e2760c095c08b27ccbf53315',
])('retains legacy CLIP spaces but refuses outdated default image producer %s', (source) => {
  const input = setup();
  input.runtimeSourceRevision = source;
  expect(
    selectDesktopModelInventory(input)
      .slice(0, 3)
      .map(({ state }) => state),
  ).toEqual(['eligible', 'unsupported', 'unsupported']);
});

it('offers all qualified current-main CPU groups without changing model configuration', () => {
  const input = setup();
  input.runtimeSourceRevision = 'f2c451a6bf71ca3f3aec986e07f0852937268e2f';
  const original = structuredClone(input);
  const result = selectDesktopModelInventory(input);
  expect(result.slice(0, 3).map(({ state, modelKeys }) => [state, modelKeys.length])).toEqual([
    ['eligible', 3],
    ['eligible', 1],
    ['eligible', 1],
  ]);
  expect(input).toEqual(original);
});

it.each([
  ['ViT-B-32__openai', 'buffalo_s', 'PP-OCRv5_server'],
  ['ViT-SO400M-16-SigLIP2-384__webli', 'antelopev2', 'PP-OCRv5_mobile'],
  ['ViT-B-16-SigLIP-384__webli', 'buffalo_m', 'PP-OCRv5_server'],
])('offers the released groups of the selected %s, %s and %s', (clip, face, ocr) => {
  for (const provider of ['CPUExecutionProvider', 'CoreMLExecutionProvider', 'CUDAExecutionProvider']) {
    const input = { ...setup(), provider };
    input.config.clip.modelName = clip;
    input.config.facialRecognition.modelName = face;
    input.config.ocr.modelName = ocr;
    const result = selectDesktopModelInventory(input);
    expect(result.slice(0, 3).map(({ state, modelNames, modelKeys }) => [state, modelNames, modelKeys.length])).toEqual(
      [
        ['eligible', [clip], 3],
        ['eligible', [ocr], 1],
        ['eligible', [face], 1],
      ],
    );
    for (const key of result.flatMap((item) => item.modelKeys)) {
      expect(catalogue.profiles.find((p) => p.modelKey === key && p.spec.provider === provider)?.modelName).toBe(
        key.startsWith('clip:') ? clip : key.startsWith('face:') ? face : ocr,
      );
    }
  }
});
it('offers a newly qualified search model to the factory desktop runtime, which still refuses outdated image producers', () => {
  const input = setup();
  input.runtimeSourceRevision = '25b22c16e47a27a2eb50017d838497abce850d11';
  input.config.clip.modelName = 'ViT-SO400M-16-SigLIP2-384__webli';
  input.config.facialRecognition.modelName = 'antelopev2';
  expect(
    selectDesktopModelInventory(input)
      .slice(0, 3)
      .map(({ state, modelKeys }) => [state, modelKeys.length]),
  ).toEqual([
    ['eligible', 3],
    ['unsupported', 0],
    ['unsupported', 0],
  ]);
});

it('FD-31: offers descriptions when the configured model has a desktop build for this runtime', () => {
  const profile = parseDesktopModelCatalogue({
    schemaVersion: 1,
    epoch: 19,
    profiles: [JSON.parse(readFileSync('test/fixtures/desktop-description-profile.json', 'utf8'))],
  }).profiles[0];
  const input = {
    ...setup(),
    catalogue: { ...catalogue, profiles: [...catalogue.profiles, profile] },
    runtimeSourceRevision: profile.runtimeSourceRevision,
  };
  input.config.imageDescription = {
    ...input.config.imageDescription,
    enabled: true,
    modelName: 'Qwen/Qwen2.5-VL-7B-Instruct',
  };
  const enrichment = () =>
    selectDesktopModelInventory(input).find(({ workload }) => workload === MlWorkload.Enrichment);
  expect(enrichment()).toMatchObject({ state: 'eligible', modelKeys: [profile.modelKey] });
  expect(
    DesktopModelInventoryDto.schema.parse({
      protocolVersion: 1,
      provider: input.provider,
      runtimeSourceRevision: input.runtimeSourceRevision,
      workloads: selectDesktopModelInventory(input),
    }),
  ).toBeDefined();
  // another model, another runtime or the processor's own profile on CoreML: none
  input.config.imageDescription.modelName = 'Qwen/Qwen2.5-VL-3B-Instruct';
  expect(enrichment()?.state).toBe('unsupported');
  input.config.imageDescription.modelName = 'Qwen/Qwen2.5-VL-7B-Instruct';
  expect(selectDesktopModelInventory({ ...input, provider: 'CoreMLExecutionProvider' })[3].state).toBe('unsupported');
  input.config.imageDescription.enabled = false;
  input.config.nsfwDetection.enabled = false;
  expect(enrichment()?.state).toBe('disabled');
});

it('excludes unmirrored placeholder models while keeping code-only scan-split and mirrored models eligible', () => {
  const runtimeSourceRevision = '64eae8b8b2d8ef62db65f75bcc863f36667dd598';
  const scanSplit = catalogue.profiles.find(
    (item) => (item.workload as string) === 'scan-split' && item.runtimeSourceRevision === runtimeSourceRevision,
  );
  expect(scanSplit).toBeDefined();
  expect(Object.keys(scanSplit!.artifactBytes)).toEqual(['models--frameleaf--scan-split/refs/main']);

  const config = desktopDefaults();
  config.machineLearning.enabled = true;
  config.machineLearning.nsfwDetection.enabled = true;
  const v3 = selectDesktopV3ModelInventory({
    config,
    catalogue,
    spaces,
    provider: 'CPUExecutionProvider',
    runtimeSourceRevision,
  });
  const byWorkload = new Map(v3.map((entry) => [entry.workload, entry]));
  expect(byWorkload.get('scan-split')?.state).toBe('eligible');
  expect(byWorkload.get('nsfw-detection')?.state).toBe('eligible');
  expect(byWorkload.get('subject-matte')?.state).toBe('eligible');
  // Unmirrored deterministic_artifacts placeholders are never assigned to desktop workers.
  expect(byWorkload.get('restoration-faithful')?.state).toBe('unsupported');
  const v3ProGpu = selectDesktopV3ModelInventory({
    config,
    catalogue,
    spaces,
    provider: 'ProGpuMps',
    runtimeSourceRevision,
    hardwareProfile: {
      schemaVersion: 1,
      platform: 'macos',
      architecture: 'aarch64',
      cpuCores: 12,
      systemMemoryBytes: 64 * 1024 ** 3,
      unifiedMemoryBytes: 64 * 1024 ** 3,
      gpus: [],
      installedEngines: ['pro-gpu'],
      hardwareEncoders: [],
      proGpuPack: { available: true, installed: true, backend: 'mps', version: null, error: null },
      reportedAt: '2026-12-17T00:00:00.000Z',
    },
  });
  const byProWorkload = new Map(v3ProGpu.map((entry) => [entry.workload, entry]));
  expect(byProWorkload.get('photo-repair')?.state).toBe('unsupported');
  expect(byProWorkload.get('subject-matte')?.state).toBe('eligible');
});

it('only marks workloads routed to computers as eligible, returning pinned for unrouted workloads', () => {
  const config = desktopDefaults();
  config.machineLearning.clip.enabled = true;
  config.machineLearning.facialRecognition.enabled = true;
  config.machineLearning.ocr.enabled = true;
  config.machineLearning.imageDescription.enabled = true;
  const gib = 1024 ** 3;
  const v3 = selectDesktopV3ModelInventory({
    config,
    catalogue,
    spaces,
    provider: 'CoreMLExecutionProvider',
    runtimeSourceRevision: request.runtimeSourceRevision,
    routedWorkloads: new Set([MlWorkload.Clip, MlWorkload.Face]),
    hardwareProfile: {
      schemaVersion: 1,
      platform: 'macos',
      architecture: 'aarch64',
      cpuCores: 10,
      systemMemoryBytes: 32 * gib,
      unifiedMemoryBytes: 32 * gib,
      gpus: [
        {
          vendor: 'apple',
          name: 'Apple M2',
          vramBytes: 24 * gib,
          integrated: true,
          driverVersion: null,
          backend: 'metal',
        },
      ],
      installedEngines: ['onnxruntime-coreml'],
      hardwareEncoders: [],
      proGpuPack: { available: true, installed: false, backend: 'mps', version: null, error: null },
      reportedAt: '2026-12-17T00:00:00.000Z',
    },
  });
  const byWorkload = new Map(v3.map((entry) => [entry.workload, entry]));
  expect(byWorkload.get('clip')?.state).toBe('eligible');
  expect(byWorkload.get('face')?.state).toBe('eligible');
  // OCR, descriptions, speech, restoration, and studio workloads are NOT routed to computers:
  expect(byWorkload.get('ocr')?.state).toBe('pinned');
  expect(byWorkload.get('ocr')?.reason).toBe('not-routed-to-desktop');
  expect(byWorkload.get('ocr')?.modelKeys).toEqual([]);
  expect(byWorkload.get('description')?.state).toBe('pinned');
  expect(byWorkload.get('speech-transcribe')?.state).toBe('pinned');
  expect(byWorkload.get('assistant-plan')?.state).toBe('pinned');
  expect(byWorkload.get('inpaint')?.state).toBe('pinned');
  expect(byWorkload.get('restoration-faithful')?.state).toBe('pinned');
  const eligibleWorkloads = v3.filter((entry) => entry.state === 'eligible').map((entry) => entry.workload);
  expect(eligibleWorkloads.sort()).toEqual(['clip', 'face']);
});

it('refuses models whose minMemoryBytes exceed the computer static hardware spec with exact byte metadata', () => {
  const config = desktopDefaults();
  const gib = 1024 ** 3;
  const heavy = catalogue.profiles.find(
    (item) =>
      item.workload === 'description' &&
      item.modelName === 'Qwen2.5-VL-7B-Instruct' &&
      item.spec.minMemoryBytes >= 8 * gib,
  );
  expect(heavy).toBeDefined();
  config.machineLearning.imageDescription.enabled = true;
  config.machineLearning.imageDescription.modelName = 'Qwen/Qwen2.5-VL-7B-Instruct';
  const v3 = selectDesktopV3ModelInventory({
    config,
    catalogue,
    spaces,
    provider: heavy!.spec.provider,
    runtimeSourceRevision: heavy!.runtimeSourceRevision,
    routedWorkloads: new Set([MlWorkload.Clip, MlWorkload.Face, MlWorkload.Enrichment]),
    hardwareProfile: {
      schemaVersion: 1,
      platform: 'macos',
      architecture: 'aarch64',
      cpuCores: 8,
      systemMemoryBytes: 8 * gib,
      unifiedMemoryBytes: 8 * gib,
      gpus: [
        {
          vendor: 'apple',
          name: 'Apple M2',
          vramBytes: 6 * gib,
          integrated: true,
          driverVersion: null,
          backend: 'metal',
        },
      ],
      installedEngines: ['onnxruntime-coreml'],
      hardwareEncoders: [],
      proGpuPack: { available: false, installed: false, backend: null, version: null, error: null },
      reportedAt: '2026-12-17T00:00:00.000Z',
    },
  });
  const byWorkload = new Map(v3.map((entry) => [entry.workload, entry]));
  const desc = byWorkload.get('description');
  expect(desc?.state).toBe('unsupported');
  expect(desc?.reason).toBe('insufficient-memory');
  expect(desc?.requiredMemoryBytes).toBe(heavy!.spec.minMemoryBytes);
  expect(desc?.deviceMemoryBytes).toBe(6 * gib);
  expect(desc?.deviceTotalMemoryBytes).toBe(8 * gib);
  expect(desc?.modelKeys).toEqual([]);
});

it('FL-2189: works out whether a profile is an unmirrored placeholder once per profile', () => {
  const modelName = 'placeholder-model';
  const placeholderRev = createHash('sha256')
    .update(`frameleaf-mirror-snapshot:${modelName}`)
    .digest('hex')
    .slice(0, 40);
  let reads = 0;
  const profile = new Proxy(
    { modelName, modelSnapshotRevision: placeholderRev, artifactBytes: { 'model.onnx': 1 } },
    {
      get(target, key, receiver) {
        if (key === 'modelName') reads += 1;
        return Reflect.get(target, key, receiver);
      },
    },
  ) as never;
  expect(isUnmirroredPlaceholderProfile(profile)).toBe(true);
  expect(isUnmirroredPlaceholderProfile(profile)).toBe(true);
  expect(reads).toBe(1);
  // A different profile object is worked out on its own.
  expect(
    isUnmirroredPlaceholderProfile({
      modelName,
      modelSnapshotRevision: 'a'.repeat(40),
      artifactBytes: {},
    } as never),
  ).toBe(false);
});
