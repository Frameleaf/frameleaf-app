import type { HostProbes } from '../src/host-probes.js';

/** A server with room, online, with free ports: a review in a test never asks the network or this computer's Docker. */
export const offlineProbes = (): HostProbes => ({
  dockerFree: async () => 50 * 1024 ** 3,
  reaches: async () => true,
  dockermanMapped: async () => false,
  hostFreePorts: async (ports) => ports,
  memory: () => 16 * 1024 ** 3,
});
