import { describe, expect, it } from 'vitest';
import en from '../../../../i18n/en.json';
import {
  BANDS,
  CLOUD_DEFAULT_MODELS,
  LADDER_WORKLOADS,
  MATCHED_WORKLOADS,
  PRICE_MULTIPLIER,
  bandFor,
  bandIconFor,
  cloudPositions,
  composeFixes,
  desktopFitsItem,
  desktopBudgetGb,
  estimateCost,
  fixStepKey,
  fixYaml,
  gpuClassLabelKey,
  gpuClasses,
  gpuProblems,
  gpuProfileFor,
  interpolationEstimate,
  interpolationWork,
  isCloudOffered,
  ladderFor,
  ladderStates,
  localTwinId,
  matchedLadders,
  matchedStopStates,
  modelLadders,
  modelLicenceNoteKey,
  modelNoteKey,
  needsProGpuPack,
  pickDesktopForItem,
  positionById,
  positionState,
  problemById,
  problemExplainKey,
  quotedUnitCost,
  resolvePosition,
  startFees,
  workloadUnitKey,
  type DesktopGpuCandidate,
  type DetectedGpu,
  type LadderWorkload,
} from './gpu-model-catalog';

/**
 * Ported from the prototype's tests/gpu-model-catalog.test.mjs (effd05ffb7). The prototype's sample
 * hardware states are fixtures here: production reads the GPU each container really reports.
 */
const gpus: Record<string, DetectedGpu | null> = {
  'cpu-only': null,
  gtx1650: { name: 'GeForce GTX 1650', vramGb: 4, backend: 'CUDA', profile: 'gtx1650_4' },
  rtx3060: { name: 'GeForce RTX 3060', vramGb: 12, backend: 'CUDA', profile: 'rtx3060_12' },
  rtx4090: { name: 'GeForce RTX 4090', vramGb: 24, backend: 'CUDA', profile: 'rtx4090_24' },
};
const bands = (workload: LadderWorkload, gpu: DetectedGpu | null, cpuProfile?: 'cpu8' | 'mac_docker') =>
  ladderFor(workload).map((item) => bandFor(item, gpu, cpuProfile));
const messages = en as unknown as Record<string, string>;

describe('gpu model catalogue (FL-159, CLD-201)', () => {
  it('runs ladders light to heavy with at most two models per size class; Studio export is local only', () => {
    const order = ['cpu', 'tiny', 'small', 'medium', 'large', 'xl'];
    for (const workload of LADDER_WORKLOADS) {
      const ladder = ladderFor(workload);
      // Smooth motion is RIFE only (owner decision 2026-09-27); Studio export has two encoders
      const least = { interpolation: 1, render: 2 } as Partial<Record<string, number>>;
      expect(ladder.length).toBeGreaterThanOrEqual(least[workload] ?? 3);
      if (workload === 'render') {
        expect(cloudPositions(workload)).toHaveLength(0);
      } else {
        expect(cloudPositions(workload).length).toBeGreaterThanOrEqual(1);
      }
      const sizes = ladder.map((item) => order.indexOf(item.sizeClass));
      expect(sizes).toEqual([...sizes].sort((a, b) => a - b));
      for (const size of order) {
        expect(ladder.filter((item) => item.sizeClass === size).length).toBeLessThanOrEqual(2);
      }
    }
    expect(ladderFor('descriptions').at(-1)?.id).toBe('qwen3.5-122b-a10b@1');
  });

  it('bands follow the detected GPU: white on CPU, green on the GPU, blue beyond it', () => {
    expect(bands('descriptions', gpus['cpu-only'])).toEqual([
      'cpu',
      'cpu',
      'cpu',
      'cpu',
      'cpu',
      'cloud',
      'cloud',
      'cloud',
      'cloud',
      'cloud',
    ]);
    expect(bands('descriptions', gpus.gtx1650)).toEqual([
      'gpu',
      'gpu',
      'gpu',
      'gpu',
      'gpu',
      'cloud',
      'cloud',
      'cloud',
      'cloud',
      'cloud',
    ]);
    expect(bands('descriptions', gpus.rtx3060)).toEqual([
      'gpu',
      'gpu',
      'gpu',
      'gpu',
      'gpu',
      'gpu',
      'gpu',
      'cloud',
      'cloud',
      'cloud',
    ]);
    expect(bands('descriptions', gpus.rtx4090).slice(-3)).toEqual(['gpu', 'gpu', 'cloud']);
    expect(bands('restoration', gpus['cpu-only'])).toEqual(['cloud', 'cloud', 'cloud']);
    expect(bands('restoration', gpus.rtx3060)).toEqual(['gpu', 'cloud', 'cloud']);
  });

  it('matches a detected card to its research profile only by name and memory', () => {
    expect(gpuProfileFor('NVIDIA GeForce RTX 3060', 12)).toBe('rtx3060_12');
    expect(gpuProfileFor('AMD Radeon RX 7900 XTX', 24)).toBe('rx7900xtx_24');
    expect(gpuProfileFor('NVIDIA GeForce RTX 3060', 0)).toBeNull();
    expect(gpuProfileFor('NVIDIA A2000', 6)).toBeNull();
    // An unrated card is judged by memory.
    const card: DetectedGpu = { name: 'NVIDIA A2000', vramGb: 6, backend: 'CUDA', profile: null };
    expect(bandFor(positionById('realbasicvsr@1'), card)).toBe('gpu');
    expect(bandFor(positionById('seedvr2-3b@1'), card)).toBe('cloud');
  });

  it('the route disables stops with a reason: local only blocks blue, cloud only keeps hosted models', () => {
    const gpu = gpus.gtx1650;
    const local = ladderStates('descriptions', { gpu, route: 'local' });
    expect(
      local
        .filter((entry) => entry.band === 'cloud')
        .every((entry) => entry.disabled && entry.reasons[0].key === 'frameleaf_model_reason_local_only'),
    ).toBe(true);
    expect(local.filter((entry) => entry.band === 'gpu').every((entry) => !entry.disabled)).toBe(true);
    const cloud = ladderStates('descriptions', { gpu, route: 'cloud' });
    expect(cloud.every((entry) => entry.band === 'cloud' && entry.runsOn === 'cloud')).toBe(true);
    const encoders = ladderStates('render', { gpu, route: 'cloud' });
    expect(
      encoders
        .filter((entry) => entry.band !== 'cloud')
        .every((entry) => entry.disabled && entry.reasons[0].key === 'frameleaf_model_reason_cloud_only'),
    ).toBe(true);
    expect(ladderStates('descriptions', { gpu, route: 'both' }).every((entry) => !entry.disabled)).toBe(true);
    const resolved = resolvePosition('descriptions', 'qwen3.5-122b-a10b@1', { gpu, route: 'local' });
    expect(resolved?.runsOn).toBe('local');
    expect(resolved?.fallback).toBe(true);
    // The prototype fell back to the lightest cloud model; the FL-146 owner decision sets a licensed default.
    expect(resolvePosition('descriptions', null, { gpu: null, route: 'cloud' })?.item.id).toBe('qwen3.5-9b@1');
    expect(resolvePosition('upscale', null, { gpu: null, route: 'cloud' })?.item.id).toBe(
      ladderStates('upscale', { gpu: null, route: 'cloud' }).find((entry) => !entry.disabled)?.item.id,
    );
  });

  it('every stop carries text and an icon, never colour alone', () => {
    const gpu = gpus.gtx1650;
    const [cpu] = ladderStates('descriptions', { gpu: null });
    expect(cpu.band).toBe('cpu');
    expect(cpu.seconds).toBeGreaterThan(0);
    const green = positionState(positionById('moondream2@1')!, { gpu });
    expect(green.band).toBe('gpu');
    expect(green.seconds).toBeGreaterThan(0);
    const blue = positionState(positionById('qwen3.5-122b-a10b@1')!, { gpu });
    expect(blue.quote?.per).toBe(100);
    expect(blue.quote?.usd).toBeGreaterThan(0);
    expect(positionState(positionById('qwen3.5-4b@1')!, { gpu }).speedClass).toBe('slow');
    for (const band of Object.values(BANDS)) {
      expect(band.icon).toMatch(/^mdi/);
      expect(messages[band.labelKey]).toBeTruthy();
    }
  });

  it('estimate maths: 2× loaded rate, a start fee per worker, the hold from p90', () => {
    expect(PRICE_MULTIPLIER).toBe(2);
    // gpu48pro bills at the Cloud tariff (FL-840, owner decision 2026-12-04)
    for (const item of gpuClasses) {
      if (item.id !== 'gpu48pro') {
        expect(Math.abs(item.customerUsdPerSec - item.loadedUsdPerSec * 2)).toBeLessThan(1e-7);
      }
    }
    expect(gpuClasses.find((item) => item.id === 'gpu48pro')!.customerUsdPerSec).toBe(0.00195052);
    expect(startFees['vlm-7b'].customerUsd).toBe(0.37);
    expect(Math.abs(gpuClasses.find((item) => item.id === 'gpu80pro')!.customerUsdPerSec - 0.00370161)).toBeLessThan(
      1e-7,
    );
    const item = positionById('qwen3.5-27b@1')!;
    const rate = gpuClasses.find((entry) => entry.id === item.cloud!.gpuClass)!.customerUsdPerSec;
    const estimate = estimateCost(item, 250)!;
    expect(estimate.startFee).toBe(startFees[item.cloud!.feeClass].customerUsd);
    expect(estimate.workers).toBe(1);
    expect(Math.abs(estimate.p50 - (estimate.startFee + 250 * item.cloud!.secondsPerUnit.p50 * rate))).toBeLessThan(
      1e-6,
    );
    expect(estimate.hold).toBe(Math.ceil(estimate.p90 * 100) / 100);
    expect(estimateCost(item, 1)!.p50).toBeGreaterThan(estimateCost(item, 1)!.perUnit.p50);
    expect(estimateCost(item, 0)).toBeNull();
    const video = estimateCost('seedvr2-3b@1', 1)!;
    expect(video.workers).toBe(2);
    expect(estimateCost('seedvr2-3b@1', 60)!.workers).toBe(5);
    expect(Math.abs(video.p50 - (2 * video.startFee + video.workSeconds.p50 * video.rate))).toBeLessThan(1e-6);
    for (const fee of Object.values(startFees)) {
      const cls = gpuClasses.find((entry) => entry.id === fee.gpuClass)!;
      expect(fee.customerUsd + 1e-9).toBeGreaterThanOrEqual(2 * 1.07 * (fee.coldStartP90 + 5) * cls.flexUsdPerSec);
    }
    expect(quotedUnitCost(positionById('qwen3.5-9b@1'))!.usd).toBeGreaterThan(0);
  });

  it('offers every position with a cloud offer, whatever its licence allows for commercial hosting (FL-451)', () => {
    const qwen = positionById('qwen3.5-9b@1')!;
    for (const commercialHosted of ['yes', 'conditions', 'no'] as const) {
      const item = { ...qwen, commercialHosted, licence: 'CC-BY-NC-4.0 (non-commercial)' };
      expect(isCloudOffered(item), commercialHosted).toBe(true);
      expect(positionState(item, { gpu: null, route: 'cloud' }).runsOn).toBe('cloud');
    }
    const offered = Object.values(modelLadders)
      .flat()
      .filter((item) => item.cloud !== null);
    expect(cloudPositions()).toEqual(offered);
  });

  it('offers the nllb-clip models, MusicGen-small and Qwen2.5-VL-3B on the cloud like any other (FL-451)', () => {
    const qwen = positionById('qwen3.5-9b@1')!;
    for (const id of [
      'nllb-clip-base-siglip__mrl@1',
      'nllb-clip-large-siglip__v1@1',
      'musicgen-small@1',
      'Xenova/musicgen-small',
      'Qwen/Qwen2.5-VL-3B-Instruct',
      'qwen2.5-vl-3b@1',
      'llmware/qwen2.5-vl-3b-ov',
    ]) {
      const item = { ...qwen, id };
      expect(isCloudOffered(item), id).toBe(true);
      for (const route of ['cloud', 'both'] as const) {
        expect(positionState(item, { gpu: null, route }).runsOn, `${id} ${route}`).toBe('cloud');
      }
    }
    // a position without a cloud offer is still never hosted
    expect(isCloudOffered({ ...qwen, cloud: null })).toBe(false);
  });

  it('defaults cloud descriptions to a commercially licensed catalogue pick (FL-146)', () => {
    const id = CLOUD_DEFAULT_MODELS.descriptions!;
    const item = positionById(id)!;
    expect(item.workload).toBe('descriptions');
    expect(isCloudOffered(item)).toBe(true);
    expect(item.licence).toMatch(/^(Apache-2\.0|MIT)$/);
    // Nothing chosen and nothing runs here: the cloud default, not the lightest cloud model.
    expect(resolvePosition('descriptions', '', { gpu: null, route: 'cloud' })?.item.id).toBe(id);
  });

  it('every problem points at a real fix, and the fixes are the right ones per vendor', () => {
    expect(gpuProblems.length).toBeGreaterThanOrEqual(19);
    for (const problem of gpuProblems) {
      if (problem.fix) {
        expect(composeFixes[problem.fix]).toBeTruthy();
      }
      expect(messages[problemExplainKey(problem.id)]).toBeTruthy();
    }
    for (const [id, fix] of Object.entries(composeFixes)) {
      for (let step = 1; step <= fix.steps; step++) {
        expect(messages[fixStepKey(id as keyof typeof composeFixes, step)]).toBeTruthy();
      }
    }
    expect(composeFixes.nvidia.yaml).toMatch(/reservations:\s+devices:\s+- driver: nvidia/);
    expect(composeFixes.nvidia.yaml).not.toMatch(/\/dev\/dri/);
    expect(composeFixes.intel.yaml).toMatch(/\/dev\/dri/);
    expect(composeFixes.intel.yaml).toMatch(/group_add/);
    expect(composeFixes.amd.yaml).toMatch(/\/dev\/kfd/);
    expect(JSON.stringify({ composeFixes, gpuProblems, gpuClasses, modelLadders })).not.toMatch(/runpod|immich/i);
  });

  it('fills a fix with what the check found (FL-159)', () => {
    expect(fixYaml('render-group', { gid: 107 })).toContain('- "107"');
    expect(fixYaml('wrong-gpu', { pciAddress: '0000:0a:00.0' })).toContain(
      '/dev/dri/by-path/pci-0000:0a:00.0-render:/dev/dri/renderD128',
    );
    expect(fixYaml('rocm-gfx', { gfxVersion: '11.0.0' })).toContain('HSA_OVERRIDE_GFX_VERSION=11.0.0');
    // The reference list shows examples; the Mac has nothing to put in docker compose.
    expect(fixYaml('render-group')).toContain('- "993"');
    expect(fixYaml('macos')).toBeNull();
    for (const id of ['wrong-gpu', 'unraid', 'macos', 'render-group', 'nvidia-bf16']) {
      expect(problemById(id)).toBeTruthy();
    }
    expect(problemById('nvidia-bf16')?.note).toBe(true);
  });

  it('has copy for every model, GPU class and unit', () => {
    for (const item of Object.values(modelLadders).flat()) {
      expect(messages[modelNoteKey(item)], item.id).toBeTruthy();
      if (item.licenceNote) {
        expect(messages[modelLicenceNoteKey(item)], item.id).toBeTruthy();
      }
    }
    for (const item of gpuClasses) {
      expect(messages[gpuClassLabelKey(item.id)]).toBeTruthy();
    }
    for (const workload of LADDER_WORKLOADS) {
      expect(messages[workloadUnitKey(workload)]).toContain('{count');
    }
  });

  it('smooth motion is RIFE only (owner decision 2026-09-27): no FILM option anywhere, cloud tier commercial-OK', () => {
    expect(ladderFor('interpolation').map((item) => item.id)).toEqual(['rife-4.25@1']);
    expect(positionById('film@1')).toBeNull();
    expect(bands('interpolation', gpus['cpu-only'])).toEqual(['cpu']);
    expect(bands('interpolation', gpus.rtx3060)).toEqual(['gpu']);
    for (const item of cloudPositions('interpolation')) {
      expect(item.licence).toMatch(/^(MIT|Apache-2\.0)$/);
    }
  });

  it('smooth motion estimates: new frames per source minute, chunked cloud workers, ~2× size at double rate', () => {
    const work = interpolationWork({ durationSeconds: 120, sourceFps: 30, targetFps: 60 });
    expect(work).toEqual({ ratio: 2, units: 2, sizeFactor: 2 });
    expect(interpolationWork({ durationSeconds: 60, sourceFps: 25, targetFps: 50 }).sizeFactor).toBe(2);
    expect(interpolationWork({ durationSeconds: 60, sourceFps: 30, targetFps: 120 }).units).toBe(3);
    const local = interpolationEstimate(positionById('rife-4.25@1')!, work, { gpu: gpus.gtx1650 });
    expect(local.runsOn).toBe('gpu');
    expect(local.seconds).toBeGreaterThan(0);
    expect(local.cost).toBeNull();
  });

  describe('smart search and faces (FL-455)', () => {
    const ids = (workload: 'search' | 'faces', options: Parameters<typeof ladderStates>[1] = {}) =>
      ladderStates(workload, options).map((entry) => entry.item.id);

    const twin = (localModel: string, modelName = localModel) => ({
      localModel,
      modelName,
      label: 'Search · Standard',
      priceUsd: 0.001,
      pricingUnit: 'second',
    });

    it("lists this server's models light to heavy, with no cloud stop from this file alone", () => {
      expect(ids('search')).toEqual([
        'ViT-B-32__openai',
        'ViT-B-16-SigLIP-384__webli',
        'ViT-L-16-SigLIP2-384__webli',
        'XLM-Roberta-Large-ViT-H-14__frozen_laion5b_s13b_b90k',
        'nllb-clip-large-siglip__v1',
        'ViT-SO400M-16-SigLIP2-384__webli',
        'ViT-SO400M-16-SigLIP2-512__webli',
        'ViT-gopt-16-SigLIP2-384__webli',
      ]);
      expect(ids('faces')).toEqual(['buffalo_s', 'buffalo_m', 'buffalo_l', 'antelopev2']);
      expect(
        Object.values(matchedLadders)
          .flat()
          .filter((item) => item.cloud),
      ).toEqual([]);
      expect(cloudPositions('search')).toEqual([]);
    });

    it('puts a blue stop right after each local model the live catalogue runs, and no others', () => {
      const stops = (workload: 'search' | 'faces', twins: ReturnType<typeof twin>[]) =>
        matchedStopStates(workload, twins).map((entry) => entry.item.id);
      expect(stops('search', [])).toEqual(ids('search'));
      expect(stops('search', [twin('ViT-B-16-SigLIP-384__webli')])).toEqual([
        'ViT-B-32__openai',
        'ViT-B-16-SigLIP-384__webli',
        'ViT-B-16-SigLIP-384__webli@cloud',
        'ViT-L-16-SigLIP2-384__webli',
        'XLM-Roberta-Large-ViT-H-14__frozen_laion5b_s13b_b90k',
        'nllb-clip-large-siglip__v1',
        'ViT-SO400M-16-SigLIP2-384__webli',
        'ViT-SO400M-16-SigLIP2-512__webli',
        'ViT-gopt-16-SigLIP2-384__webli',
      ]);
      expect(stops('faces', [twin('buffalo_l'), twin('antelopev2'), twin('a-model-this-server-has-not')])).toEqual([
        'buffalo_s',
        'buffalo_m',
        'buffalo_l',
        'buffalo_l@cloud',
        'antelopev2',
        'antelopev2@cloud',
      ]);
      expect(localTwinId('antelopev2@cloud')).toBe('antelopev2');
      expect(localTwinId('antelopev2')).toBe('antelopev2');
    });

    it('shows a blue stop from the catalogue, named as the catalogue names it, whatever the route', () => {
      const [, blue] = matchedStopStates('faces', [twin('buffalo_s', 'InsightFace buffalo_s')], {
        gpu: gpus.gtx1650,
        route: 'local',
      });
      expect(blue).toMatchObject({
        band: 'cloud',
        runsOn: 'cloud',
        disabled: false,
        twin: { modelName: 'InsightFace buffalo_s' },
      });
      expect(blue.item.name).toBe('InsightFace buffalo_s');
      expect(blue.item.id).toBe('buffalo_s@cloud');
    });

    it('has copy for every model and unit', () => {
      for (const item of Object.values(matchedLadders).flat()) {
        expect(messages[modelNoteKey(item)], item.id).toBeTruthy();
      }
      for (const workload of MATCHED_WORKLOADS) {
        expect(messages[workloadUnitKey(workload)]).toContain('{count');
      }
      // what is searched for never goes to the cloud
      expect(messages.frameleaf_model_note_cloud_twin_search).toMatch(/search for is always read on this server/);
      expect(messages.frameleaf_model_note_cloud_twin_faces).toBeTruthy();
    });
  });

  describe('Desktop GPU fleet banding, sleeping state, Pro GPU pack & Cloud preservation', () => {
    const m4Max: DesktopGpuCandidate = {
      id: 'desk-m4',
      name: 'Taylor’s Mac',
      chip: 'Apple M4 Max',
      vramGb: 45,
      totalMemoryGb: 64,
      unifiedMemory: true,
      backend: 'metal',
      videoEngine: 'videotoolbox',
      proPack: true,
      sleeping: false,
      lastSeenAt: '2026-12-16T19:00:00.000Z',
    };
    const rtx4070NoPro: DesktopGpuCandidate = {
      id: 'desk-pc',
      name: 'Office PC',
      chip: 'GeForce RTX 4070',
      vramGb: 12,
      totalMemoryGb: 12,
      unifiedMemory: false,
      backend: 'cuda',
      videoEngine: 'nvenc',
      proPack: false,
      sleeping: false,
      lastSeenAt: '2026-12-16T19:00:00.000Z',
    };

    it('shows the server budget in GB, rounded down so it never claims a fit the server would refuse', () => {
      const gb = 1024 ** 3;
      expect(desktopBudgetGb(24 * gb)).toBe(24);
      expect(desktopBudgetGb(7.75 * gb)).toBe(7.75);
      // 7.999 GB is not 8 GB: an 8 GB model does not fit
      expect(desktopBudgetGb(8 * gb - 1024 ** 2)).toBe(7.99);
      expect(desktopBudgetGb(null)).toBe(0);
      expect(desktopBudgetGb(undefined)).toBe(0);
      expect(desktopBudgetGb(0)).toBe(0);
    });

    it('turns heavy search and description stops green when an awake Desktop GPU fits on a CPU-only NAS', () => {
      const states = matchedStopStates('search', [], { gpu: null, route: 'both', desktopFleet: [m4Max] });
      const giant = states.find((entry) => entry.item.id === 'ViT-gopt-16-SigLIP2-384__webli')!;
      expect(giant.band).toBe('gpu');
      expect(giant.disabled).toBe(false);
      expect(giant.desktop).toEqual({ computer: m4Max, sleeping: false });
      expect(bandIconFor(giant.band, giant.desktop)).toBe('mdiDesktopTowerMonitor');
    });

    it('keeps Desktop GPU stops green and selectable with sleeping metadata while the Desktop sleeps', () => {
      const sleepingMac: DesktopGpuCandidate = { ...m4Max, sleeping: true };
      const states = matchedStopStates('search', [], { gpu: null, route: 'both', desktopFleet: [sleepingMac] });
      const giant = states.find((entry) => entry.item.id === 'ViT-gopt-16-SigLIP2-384__webli')!;
      expect(giant.band).toBe('gpu');
      expect(giant.disabled).toBe(false);
      expect(giant.desktop).toEqual({ computer: sleepingMac, sleeping: true });
    });

    it('prefers an awake Desktop GPU over a sleeping one when both qualify', () => {
      const sleepingBig: DesktopGpuCandidate = { ...m4Max, sleeping: true };
      const awakeSmaller: DesktopGpuCandidate = { ...rtx4070NoPro, vramGb: 16, proPack: true, sleeping: false };
      const giant = matchedLadders.search.find((item) => item.id === 'ViT-gopt-16-SigLIP2-384__webli')!;
      expect(pickDesktopForItem(giant, [sleepingBig, awakeSmaller])?.id).toBe(awakeSmaller.id);
    });

    it('flags eligible Pro GPU pack workloads when the Desktop GPU lacks the optional Pro GPU pack', () => {
      const restore = positionById('seedvr2-3b@1')!;
      expect(needsProGpuPack(restore)).toBe(true);
      expect(desktopFitsItem(restore, rtx4070NoPro)).toBe(false);
      expect(desktopFitsItem(restore, rtx4070NoPro, { ignoreProPack: true })).toBe(true);

      const withoutPack = positionState(restore, { gpu: null, route: 'both', desktopFleet: [rtx4070NoPro] });
      expect(withoutPack.band).toBe('cloud');
      expect(withoutPack.needsProPack?.id).toBe(rtx4070NoPro.id);

      const withPack = positionState(restore, { gpu: null, route: 'both', desktopFleet: [m4Max] });
      expect(withPack.band).toBe('gpu');
      expect(withPack.desktop?.computer.id).toBe(m4Max.id);
      expect(withPack.needsProPack).toBeNull();
    });

    it('preserves Frameleaf Cloud routing even when a capable Desktop GPU is connected', () => {
      const restore = positionById('seedvr2-3b@1')!;
      const cloudForced = positionState(restore, { gpu: null, route: 'cloud', desktopFleet: [m4Max] });
      expect(cloudForced.band).toBe('cloud');
      expect(cloudForced.runsOn).toBe('cloud');
      expect(cloudForced.desktop).toBeNull();

      const searchStops = matchedStopStates(
        'search',
        [
          {
            localModel: 'ViT-B-16-SigLIP-384__webli',
            modelName: 'SigLIP 384 Cloud',
            label: 'Cloud',
            priceUsd: 0.001,
            pricingUnit: 'second',
          },
        ],
        { gpu: null, route: 'both', desktopFleet: [m4Max] },
      );
      expect(searchStops.find((entry) => entry.item.id === 'ViT-B-16-SigLIP-384__webli@cloud')?.band).toBe('cloud');
    });
  });
});
