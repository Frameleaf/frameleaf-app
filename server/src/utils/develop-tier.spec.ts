import { describe, expect, it, vi } from 'vitest';
import type { DesktopHardwareProfile } from 'src/utils/desktop-gpu-policy.js';
import { type DevelopTierInput, planDevelopRunners, runDevelopTiers } from 'src/utils/develop-tier.js';

const GiB = 1024 ** 3;
const pc = (vram: number, backend: 'cuda' | 'rocm' = 'cuda'): DesktopHardwareProfile => ({
  schemaVersion: 1,
  platform: 'windows',
  architecture: 'x86_64',
  cpuCores: 16,
  systemMemoryBytes: 64 * GiB,
  unifiedMemoryBytes: null,
  gpus: [
    {
      vendor: backend === 'cuda' ? 'nvidia' : 'amd',
      name: 'card',
      vramBytes: vram * GiB,
      integrated: false,
      driverVersion: null,
      backend,
    },
  ],
  installedEngines: [],
  proGpuPack: { available: false, installed: false, backend: null, version: null, error: null },
  hardwareEncoders: [],
  reportedAt: '2026-12-27T00:00:00.000Z',
});
const desktop = (id: string, vram: number, more = {}) => ({
  id,
  ready: true,
  qualifiedProviders: ['CUDAExecutionProvider'],
  hardwareProfile: pc(vram),
  ...more,
});
const plan = (more: Partial<DevelopTierInput>) =>
  planDevelopRunners({ highMemoryBytes: 11 * GiB, locked: false, serverGpu: null, desktops: [], ...more }).map((r) =>
    r.on === 'desktop' ? `${r.tier}:${r.deviceId}` : `${r.tier}:server`,
  );
const serverGpu = { provider: 'CUDAExecutionProvider', usableBytes: 16 * GiB };

describe('planDevelopRunners', () => {
  it.each([
    ['a basic server alone', {}, ['low:server']],
    ['a paired PC with room', { desktops: [desktop('pc', 16)] }, ['high:pc', 'low:server']],
    ['a paired PC without room', { desktops: [desktop('pc', 8)] }, ['low:server']],
    ['a sleeping PC', { desktops: [desktop('pc', 16, { ready: false })] }, ['low:server']],
    ['a PC that has not qualified', { desktops: [desktop('pc', 16, { qualifiedProviders: [] })] }, ['low:server']],
    [
      'a PC qualified only on its processor',
      { desktops: [desktop('pc', 16, { qualifiedProviders: ['CPUExecutionProvider'] })] },
      ['low:server'],
    ],
    ['a PC that reported no hardware', { desktops: [desktop('pc', 16, { hardwareProfile: null })] }, ['low:server']],
    [
      'two PCs, the larger first',
      { desktops: [desktop('small', 12), desktop('large', 24)] },
      ['high:large', 'high:small', 'low:server'],
    ],
    [
      "the server's own card first",
      { serverGpu, desktops: [desktop('pc', 24)] },
      ['high:server', 'high:pc', 'low:server'],
    ],
    ['a server card without room', { serverGpu: { ...serverGpu, usableBytes: 6 * GiB } }, ['low:server']],
    ['a Locked photo', { locked: true, serverGpu, desktops: [desktop('pc', 24)] }, ['high:server', 'low:server']],
    ['server only', { affinity: 'server-only', desktops: [desktop('pc', 24)] }, ['low:server']],
    ['desktop only', { affinity: 'desktop-gpu-only-wait', serverGpu, desktops: [desktop('pc', 24)] }, ['high:pc']],
    ['desktop only, none connected', { affinity: 'desktop-gpu-only-wait' }, []],
    [
      'desktop only, but Locked',
      { affinity: 'desktop-gpu-only-wait', locked: true, desktops: [desktop('pc', 24)] },
      ['low:server'],
    ],
  ] as [string, Partial<DevelopTierInput>, string[]][])('%s', (_, input, expected) => {
    expect(plan(input)).toEqual(expected);
  });
});

describe('runDevelopTiers', () => {
  const runners = planDevelopRunners({
    highMemoryBytes: 11 * GiB,
    locked: false,
    serverGpu: null,
    desktops: [desktop('pc', 16)],
  });

  it('finishes on the server when the desktop goes away', async () => {
    const onFallback = vi.fn();
    const run = vi.fn((runner) =>
      runner.on === 'desktop' ? Promise.reject(new Error('asleep')) : Promise.resolve('saved'),
    );
    await expect(runDevelopTiers(runners, run, { onFallback })).resolves.toEqual({
      runner: { tier: 'low', on: 'server' },
      result: 'saved',
    });
    expect(onFallback).toHaveBeenCalledTimes(1);
  });

  it('does not start another runner after a cancel', async () => {
    const cancel = new AbortController();
    const run = vi.fn(() => {
      cancel.abort();
      return Promise.reject(new Error('stopped'));
    });
    await expect(runDevelopTiers(runners, run, { signal: cancel.signal })).rejects.toThrow();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('says it is waiting when nothing may run it', async () => {
    await expect(runDevelopTiers([], vi.fn())).rejects.toThrow('develop_waiting_for_desktop');
  });
});
