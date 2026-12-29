import { vi } from 'vitest';
import type { MapLook2, MapTarget } from '$lib/components/frameleaf/MapScreen.svelte';

/** What AtlasMapStub was asked to do, and what 2.0 gave the map. */
export const atlasMapStub = {
  show: vi.fn<(target: MapTarget) => void>(),
  nameAt: vi.fn(),
  changeAt: vi.fn(),
  refresh: vi.fn(),
  look2: undefined as MapLook2 | undefined,
};
