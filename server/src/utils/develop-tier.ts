import {
  type DesktopAffinityMode,
  type DesktopHardwareProfile,
  computeDesktopMemoryBudgetsByProvider,
} from 'src/utils/desktop-gpu-policy.js';

/** A desktop as the server knows it now. `ready`: awake, checked in and allowed this person's photos. */
export type DevelopTierDesktop = {
  id: string;
  ready: boolean;
  /** Providers this desktop has proved it runs the high version on. */
  qualifiedProviders: string[];
  hardwareProfile: DesktopHardwareProfile | null;
};

export type DevelopTierInput = {
  /** What the high version needs, from its catalogue entry. */
  highMemoryBytes: number;
  /** Locked photos never leave the server. */
  locked: boolean;
  /** This server's own graphics card, once qualified. */
  serverGpu: { provider: string; usableBytes: number } | null;
  desktops: DevelopTierDesktop[];
  affinity?: DesktopAffinityMode;
};

export type DevelopRunner =
  | { tier: 'high'; on: 'server'; provider: string }
  | { tier: 'high'; on: 'desktop'; deviceId: string; provider: string }
  | { tier: 'low'; on: 'server' };

/**
 * Where a heavy edit may run, best first: this server's graphics card (nothing to send), then the paired desktops
 * with the most graphics memory, then the low version here. An empty list means wait: the owner asked for a desktop
 * only and none can take it.
 */
export function planDevelopRunners(input: DevelopTierInput): DevelopRunner[] {
  const { highMemoryBytes, locked, serverGpu, desktops, affinity } = input;
  const low: DevelopRunner = { tier: 'low', on: 'server' };
  const here: DevelopRunner[] =
    serverGpu && serverGpu.usableBytes >= highMemoryBytes
      ? [{ tier: 'high', on: 'server', provider: serverGpu.provider }]
      : [];
  // A desktop-only choice cannot hold for a photo that may not go to one
  if (locked || affinity === 'server-only') return [...here, low];

  const away = desktops
    .filter(({ ready }) => ready)
    .flatMap(({ id, qualifiedProviders, hardwareProfile }) => {
      const [best] = computeDesktopMemoryBudgetsByProvider(hardwareProfile)
        .filter(
          ({ provider, usableBytes }) =>
            provider !== 'CPUExecutionProvider' &&
            qualifiedProviders.includes(provider) &&
            usableBytes >= highMemoryBytes,
        )
        .toSorted((a, b) => b.usableBytes - a.usableBytes);
      return best ? [{ id, ...best }] : [];
    })
    .toSorted((a, b) => b.usableBytes - a.usableBytes)
    .map(({ id, provider }): DevelopRunner => ({ tier: 'high', on: 'desktop', deviceId: id, provider }));

  return affinity === 'desktop-gpu-only-wait' ? away : [...here, ...away, low];
}

/** Tries each runner in turn, so a desktop that sleeps or fails part-way costs time, never the edit. */
export async function runDevelopTiers<T>(
  runners: DevelopRunner[],
  run: (runner: DevelopRunner) => Promise<T>,
  options: { signal?: AbortSignal; onFallback?: (runner: DevelopRunner, error: unknown) => void } = {},
): Promise<{ runner: DevelopRunner; result: T }> {
  let last: unknown = new Error('develop_waiting_for_desktop');
  for (const runner of runners) {
    options.signal?.throwIfAborted();
    try {
      return { runner, result: await run(runner) };
    } catch (error) {
      options.signal?.throwIfAborted();
      options.onFallback?.(runner, error);
      last = error;
    }
  }
  throw last;
}
