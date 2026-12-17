import { CloudMlConnection, CloudRouteMode } from '@frameleaf/sdk';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { addMessages } from 'svelte-i18n';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sdkMock } from '$lib/__mocks__/sdk.mock';
import ModelSlider from '$lib/components/frameleaf/cloud/ModelSlider.svelte';
import RestorationModelSlider from '$lib/components/frameleaf/editor/RestorationModelSlider.svelte';
import AiRestoration from '$lib/components/frameleaf/settings/editing/AiRestoration.svelte';
import StudioStatus from '$lib/components/frameleaf/settings/editing/StudioStatus.svelte';
import Descriptions from '$lib/components/frameleaf/settings/intelligence/Descriptions.svelte';
import type { DesktopGpuCandidate } from '$lib/frameleaf/gpu-model-catalog';
import { SystemConfigDraftStore } from '$lib/frameleaf/system-config-draft.svelte';
import { getCloudManager } from '$lib/managers/get-cloud-manager.svelte';
import en from '../../../../i18n/en.json';

const draft = vi.hoisted(() => ({ store: undefined as unknown }));
const flags = vi.hoisted(() => ({ configFile: false }));
vi.mock('$lib/managers/feature-flags-manager.svelte', () => ({ featureFlagsManager: { value: flags } }));
vi.mock('$lib/frameleaf/system-config-draft.svelte', async (original) => ({
  ...(await original<object>()),
  getSystemConfigDraft: () => draft.store,
  requireSystemConfigDraft: () => draft.store,
}));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/user-settings') } }));

const desktopMacAwake: DesktopGpuCandidate = {
  id: 'desk-mac',
  name: 'Studio Mac',
  chip: 'Apple M4 Max',
  vramGb: 48,
  totalMemoryGb: 64,
  unifiedMemory: true,
  backend: 'Metal',
  videoEngine: 'Apple VideoToolbox',
  proPack: true,
  sleeping: false,
  lastSeenAt: '2026-12-16T12:00:00.000Z',
  qualifiedWorkloads: ['description', 'restoration-faithful'],
};

const desktopMacSleeping: DesktopGpuCandidate = {
  ...desktopMacAwake,
  sleeping: true,
};

const desktopNoProPack: DesktopGpuCandidate = {
  ...desktopMacAwake,
  id: 'desk-win',
  name: 'Gaming PC',
  chip: 'NVIDIA GeForce RTX 4090',
  vramGb: 24,
  totalMemoryGb: 24,
  unifiedMemory: false,
  backend: 'CUDA',
  proPack: false,
  sleeping: false,
};

const makeConfig = () =>
  ({
    machineLearning: {
      enabled: true,
      urls: ['http://ml:3003'],
      availabilityChecks: { enabled: true, interval: 30_000, timeout: 2000 },
      clip: {
        enabled: true,
        modelName: 'ViT-B-16-SigLIP-384__webli',
        zeroShotTagging: { enabled: true, minSimilarity: 0.25, maxTags: 6 },
      },
      facialRecognition: { enabled: true, modelName: 'buffalo_l', minScore: 0.7, maxDistance: 0.5, minFaces: 3 },
      ocr: {
        enabled: true,
        modelName: 'PP-OCRv5_mobile',
        minDetectionScore: 0.5,
        minRecognitionScore: 0.8,
        maxResolution: 736,
        documentFields: false,
      },
      imageDescription: {
        enabled: true,
        modelName: 'Qwen/Qwen3-VL-8B-Instruct',
        fallbackModelName: 'microsoft/Florence-2-base-ft',
        device: 'AUTO',
        acceleration: 'auto',
        videoMoments: false,
        prompt: {
          style: 'balanced',
          describeIdentity: true,
          tagCount: 10,
          customInstructions: '',
          lookFor: [],
          customVocabulary: [],
          medicalIndicators: [],
          forbiddenInferences: [],
          identityInjection: { enabled: true, maxNames: 5, minFaceConfidence: 0.7 },
          advanced: { enabled: false, rawPromptTemplate: '', placeholderValidation: 'strict' },
        },
      },
      nsfwDetection: {
        enabled: true,
        hideFromLibrary: true,
        modelName: 'onnx-community/nsfw_image_detection-ONNX',
        threshold: 0.85,
        device: 'AUTO',
      },
    },
    editing: {
      trimMode: 'precise',
      restoration: { style: 'faithful', smoothMotionEnabled: true },
    },
    frameleafCloud: {
      cloudMl: {
        routing: {
          upscale: CloudRouteMode.Local,
          restoration: CloudRouteMode.Local,
          interpolation: CloudRouteMode.Local,
          studio: CloudRouteMode.Local,
        },
      },
    },
  }) as never;

describe('Desktop GPU Expansion v3 UI acceptance', () => {
  beforeAll(() => addMessages('dev', en));
  beforeEach(() => {
    vi.clearAllMocks();
    flags.configFile = false;
    sdkMock.getHardwareCheck.mockResolvedValue({
      ml: { reachable: true, backend: 'CPU', model: null, vramGb: null },
      server: { reachable: true, backend: 'CPU', model: null, vramGb: null },
      desktopFleet: [],
    } as never);
    sdkMock.getEnrichmentOptions.mockResolvedValue({ framesPerVideo: 6 } as never);
    sdkMock.getImageDescriptionRequeueEstimate.mockResolvedValue({
      totalAssets: 10,
      withDescription: 10,
      withoutDescription: 0,
      estimatedTotalSeconds: 60,
      rollingAvgSeconds: 6,
      activeBackend: 'auto',
      activeModel: 'Qwen/Qwen3-VL-8B-Instruct',
    } as never);
    sdkMock.getQueues.mockResolvedValue([]);
    sdkMock.getMachineLearningHardware.mockResolvedValue({ preferredAcceleration: 'cuda' } as never);
    sdkMock.getDesktopAffinity.mockResolvedValue({
      descriptionsAsleepMode: 'wait',
      liveClipTextFallbackMs: 2000,
      workloads: {},
    } as never);
    sdkMock.getMlProcessingOrder.mockResolvedValue({
      order: ['desktops', 'server', 'cloud'],
      whenUnavailable: 'wait',
      workloads: [],
      sources: [],
      affinity: { descriptionsAsleepMode: 'wait', liveClipTextFallbackMs: 2000, workloads: {} },
    } as never);
  });

  it('ModelSlider renders green desktop GPU stops, sleeping desktop state without clearing selection, and At home / Frameleaf Cloud toggle', async () => {
    const onRoute = vi.fn();
    const { container, rerender } = render(ModelSlider, {
      workload: 'descriptions',
      value: 'qwen3.5-9b@1',
      gpu: null,
      desktopFleet: [desktopMacAwake],
      route: 'both',
      label: 'Descriptions',
      routeToggle: { onChange: onRoute },
    });

    const desktopStops = container.querySelectorAll('.ms-stop.is-desktop-gpu');
    expect(desktopStops.length).toBeGreaterThan(0);
    expect(container.querySelector('.ms-stop.is-desktop-gpu.is-sleeping')).toBeNull();

    // At home / Frameleaf Cloud route toggle calls onChange cleanly
    const cloudBtn = screen.getByRole('button', { name: 'Frameleaf Cloud' });
    await fireEvent.click(cloudBtn);
    expect(onRoute).toHaveBeenCalledWith('cloud');

    // Sleeping desktop keeps saved model checked & marks .is-sleeping / .is-asleep
    await rerender({ desktopFleet: [desktopMacSleeping] });
    const sleepingStops = container.querySelectorAll('.ms-stop.is-desktop-gpu.is-sleeping');
    expect(sleepingStops.length).toBeGreaterThan(0);
    expect(container.querySelector('.ms-readout.is-asleep')).not.toBeNull();
    const checkedRadios = [...container.querySelectorAll<HTMLInputElement>('input[type="radio"]')].filter(
      (r) => r.checked,
    );
    expect(checkedRadios.map((r) => r.value)).toEqual(['qwen3.5-9b@1']);
  });

  it('RestorationModelSlider renders asleep pill and Pro GPU pack pill without losing selection', () => {
    const { container } = render(RestorationModelSlider, {
      label: 'Restoration model',
      value: 'realbasicvsr',
      computer: 'Studio Mac',
      gpu: { name: 'Apple M4 Max', vramGb: 48 },
      desktopSleeping: true,
      proPackNeeded: true,
      stops: [
        {
          id: 'realbasicvsr',
          name: 'RealBasicVSR',
          runsOn: 'local',
          band: 'gpu',
          disabled: false,
          reasonText: '',
        },
        {
          id: 'seedvr2-cloud',
          name: 'SeedVR2',
          runsOn: 'cloud',
          band: 'cloud',
          disabled: false,
          reasonText: '',
        },
      ] as never,
    });

    expect(container.querySelector('.ms-stop.is-desktop-gpu.is-sleeping')).not.toBeNull();
    expect(container.querySelector('.ms-readout.is-asleep')).not.toBeNull();
    expect(screen.getByText('Studio Mac asleep')).toBeInTheDocument();
  });

  it('Descriptions page exposes 2-way asleep policy (Wait vs Draft & upgrade) and persists selection', async () => {
    const store = new SystemConfigDraftStore(
      { config: makeConfig(), revision: 'r1' },
      { defaults: makeConfig(), load: vi.fn(), save: vi.fn() },
    );
    draft.store = store;

    sdkMock.getHardwareCheck.mockResolvedValue({
      ml: { reachable: true, backend: 'CPU', model: null, vramGb: null },
      server: { reachable: true, backend: 'CPU', model: null, vramGb: null },
      desktopFleet: [
        {
          deviceId: 'desk-mac',
          name: 'Studio Mac',
          platform: 'macos',
          architecture: 'arm64',
          gpus: [
            {
              vendor: 'apple',
              name: 'Apple M4 Max',
              vramBytes: 48 * 1024 ** 3,
              integrated: true,
              driverVersion: null,
              backend: 'metal',
            },
          ],
          proGpuPack: { available: true, installed: true, backend: 'mps', error: null },
          ready: true,
          sleeping: false,
        },
      ],
    } as never);
    sdkMock.setDesktopAffinity.mockResolvedValue({
      descriptionsAsleepMode: 'upgrade',
      liveClipTextFallbackMs: 2000,
      workloads: {},
    } as never);

    render(Descriptions);
    const upgradeBtn = await screen.findByRole('button', {
      name: new RegExp(en.frameleaf_intel_captions_asleep_upgrade),
    });
    await fireEvent.click(upgradeBtn);

    await waitFor(() =>
      expect(sdkMock.setDesktopAffinity).toHaveBeenCalledWith({
        desktopAffinityUpdateDto: { descriptionsAsleepMode: 'upgrade' },
      }),
    );
  });

  it('AiRestoration renders Pro GPU pack notice when an enrolled Desktop GPU lacks the Pro GPU pack', async () => {
    const store = new SystemConfigDraftStore(
      { config: makeConfig(), revision: 'r1' },
      { defaults: makeConfig(), load: vi.fn(), save: vi.fn() },
    );
    draft.store = store;

    sdkMock.getHardwareCheck.mockResolvedValue({
      ml: { reachable: true, backend: 'CPU', model: null, vramGb: null },
      server: { reachable: true, backend: 'CPU', model: null, vramGb: null },
      desktopFleet: [
        {
          deviceId: desktopNoProPack.id,
          name: desktopNoProPack.name,
          platform: 'windows',
          architecture: 'x64',
          gpus: [
            {
              vendor: 'nvidia',
              name: desktopNoProPack.chip,
              vramBytes: 24 * 1024 ** 3,
              integrated: false,
              driverVersion: '560.35',
              backend: 'cuda',
            },
          ],
          proGpuPack: { available: true, installed: false, backend: 'cuda', error: null },
          ready: true,
          sleeping: false,
        },
      ],
    } as never);

    render(AiRestoration);
    expect(await screen.findByText('Pro GPU pack is optional on Gaming PC')).toBeInTheDocument();
  });

  it('ModelSlider preserves @cloud twin stops alongside Desktop GPU green stops', () => {
    const { container } = render(ModelSlider, {
      workload: 'search',
      value: 'ViT-B-16-SigLIP-384__webli@cloud',
      gpu: null,
      desktopFleet: [desktopMacAwake],
      route: 'both',
      label: 'Search quality',
      twins: [
        {
          localModel: 'ViT-B-16-SigLIP-384__webli',
          modelName: 'SigLIP ViT-B/16-384',
          label: 'Search · Better',
          priceUsd: 0.002,
          pricingUnit: 'second',
        },
      ],
    });

    expect(container.querySelectorAll('.ms-stop.is-desktop-gpu').length).toBeGreaterThan(0);
    const cloudTwin = container.querySelector(':scope .ms-stop.is-cloud input') as HTMLInputElement | null;
    expect(cloudTwin?.value).toBe('ViT-B-16-SigLIP-384__webli@cloud');
    expect(cloudTwin?.checked).toBe(true);
  });

  it('AiRestoration renders one slider per workload, smoothMotionEnabled switch, and 3-way Cloud route toggle without unconditional setup modal', async () => {
    const store = new SystemConfigDraftStore(
      { config: makeConfig(), revision: 'r1' },
      { defaults: makeConfig(), load: vi.fn(), save: vi.fn() },
    );
    draft.store = store;

    const openSpy = vi.spyOn(getCloudManager, 'open').mockImplementation(() => {});
    sdkMock.getCloudMlStatus.mockResolvedValue({
      connection: CloudMlConnection.Ready,
      enabled: true,
      consent: { acceptedVersion: '2026-10-01', outdated: false },
    } as never);
    sdkMock.getCloudMlCatalog.mockResolvedValue({ models: [], groups: [] } as never);
    sdkMock.getCloudMlModelChoices.mockResolvedValue({ items: [] } as never);

    const { container } = render(AiRestoration);
    await waitFor(() => expect(sdkMock.getCloudMlCatalog).toHaveBeenCalled());
    expect(container.querySelectorAll('fieldset.ms[data-workload="upscale"]')).toHaveLength(1);
    expect(container.querySelectorAll('fieldset.ms[data-workload="restoration"]')).toHaveLength(1);
    expect(container.querySelectorAll('fieldset.ms[data-workload="interpolation"]')).toHaveLength(1);

    const smoothSwitch = screen.getByRole('switch', { name: en.frameleaf_editing_smooth_motion_toggle });
    expect(smoothSwitch).toHaveAttribute('aria-checked', 'true');
    await fireEvent.click(smoothSwitch);
    expect(store.draft.editing!.restoration.smoothMotionEnabled).toBe(false);

    const upscaleSlider = container.querySelector('fieldset.ms[data-workload="upscale"]') as HTMLElement;
    await within(upscaleSlider).findByRole('button', { name: en.frameleaf_model_route_cloud });
    await fireEvent.click(within(upscaleSlider).getByRole('button', { name: en.frameleaf_model_route_ask }));
    expect(store.draft.frameleafCloud!.cloudMl!.routing.upscale).toBe(CloudRouteMode.Both);
    await fireEvent.click(within(upscaleSlider).getByRole('button', { name: en.frameleaf_model_route_cloud }));
    expect(store.draft.frameleafCloud!.cloudMl!.routing.upscale).toBe(CloudRouteMode.Cloud);
    expect(openSpy).not.toHaveBeenCalled();
    await fireEvent.click(within(upscaleSlider).getByRole('button', { name: en.frameleaf_model_route_at_home }));
    expect(store.draft.frameleafCloud!.cloudMl!.routing.upscale).toBe(CloudRouteMode.Local);
  });

  it('StudioStatus renders single speech slider with 3-way Cloud route toggle', async () => {
    const store = new SystemConfigDraftStore(
      { config: makeConfig(), revision: 'r1' },
      { defaults: makeConfig(), load: vi.fn(), save: vi.fn() },
    );
    draft.store = store;

    sdkMock.getRenderWorkerCompatibility.mockResolvedValue({ qualified: [], unavailable: [] });
    sdkMock.getCloudMlStatus.mockResolvedValue({
      connection: CloudMlConnection.Ready,
      enabled: true,
      consentRequired: false,
      consentedAt: '2026-12-01T00:00:00.000Z',
    } as never);
    sdkMock.getCloudMlCatalog.mockResolvedValue({ models: [], groups: [] } as never);
    sdkMock.getCloudMlModelChoices.mockResolvedValue({ items: [] } as never);

    const { container } = render(StudioStatus);
    const studioSliders = container.querySelectorAll('fieldset.ms[data-workload="studio"]');
    expect(studioSliders).toHaveLength(1);
    const studioSlider = studioSliders[0] as HTMLElement;

    await fireEvent.click(within(studioSlider).getByRole('button', { name: en.frameleaf_model_route_ask }));
    expect(store.draft.frameleafCloud!.cloudMl!.routing.studio).toBe(CloudRouteMode.Both);
    await fireEvent.click(within(studioSlider).getByRole('button', { name: en.frameleaf_model_route_cloud }));
    expect(store.draft.frameleafCloud!.cloudMl!.routing.studio).toBe(CloudRouteMode.Cloud);
    await fireEvent.click(within(studioSlider).getByRole('button', { name: en.frameleaf_model_route_at_home }));
    expect(store.draft.frameleafCloud!.cloudMl!.routing.studio).toBe(CloudRouteMode.Local);
  });
});
