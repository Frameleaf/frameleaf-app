import { getMapOutlines } from '@frameleaf/sdk';
import { render, waitFor } from '@testing-library/svelte';
import type { Map } from 'maplibre-gl';
import AtlasLayers from '$lib/components/frameleaf/look2/AtlasLayers.svelte';

vi.mock('@frameleaf/sdk', async (original) => ({ ...(await original<object>()), getMapOutlines: vi.fn() }));
// no pins are drawn here, and the real one brings the map's style sheet
vi.mock('svelte-maplibre', () => ({ Marker: vi.fn() }));

/** The parts of a map the layers use: what was added to it, bottom layer first. */
const fakeMap = () => {
  const sources: Record<string, { attribution?: string; data?: unknown; setData: () => void }> = {};
  const order: string[] = ['names'];
  const bounds = { getWest: () => -117, getSouth: () => 50, getEast: () => -114, getNorth: () => 52 };
  const map = {
    getZoom: () => 7,
    getBounds: () => bounds,
    getContainer: () => document.body,
    getStyle: () => ({ layers: [{ id: 'names', type: 'symbol' }] }),
    getSource: (id: string) => sources[id],
    addSource: (id: string, source: { attribution?: string }) => (sources[id] = { ...source, setData: vi.fn() }),
    getLayer: (id: string) => order.find((other) => other === id),
    addLayer: ({ id }: { id: string }, before: string) => order.splice(order.indexOf(before), 0, id),
    on: vi.fn(),
    off: vi.fn(),
  };
  return { map: map as unknown as Map, sources, order };
};

describe('AtlasLayers', () => {
  it('credits the outlines on the map, and keeps them under a trip that was drawn first', async () => {
    let answer = (_: Awaited<ReturnType<typeof getMapOutlines>>) => {};
    vi.mocked(getMapOutlines).mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const { map, sources, order } = fakeMap();
    render(AtlasLayers, { map, visited: new Set(['Q1']), nearby: [], onNear: vi.fn() });
    await waitFor(() => expect(order).toEqual(['fl-trip-way', 'fl-trip-done', 'fl-trip-stop', 'names']));

    answer({ attribution: 'Outlines © OpenStreetMap contributors', outlines: [] });
    await waitFor(() => expect(sources['geojson-outlines']?.attribution).toBe('Outlines © OpenStreetMap contributors'));
    expect(order).toEqual([
      'fl-outline-fill',
      'fl-outline-line',
      'fl-outline-near',
      'fl-trip-way',
      'fl-trip-done',
      'fl-trip-stop',
      'names',
    ]);
  });

  it('draws a trip across 180 degrees the short way', async () => {
    vi.mocked(getMapOutlines).mockResolvedValue({ attribution: '', outlines: [] });
    const { map, sources } = fakeMap();
    const stops = [177, -179, -172, 178].map((longitude, index) => ({ id: String(index), longitude, latitude: -17 }));
    render(AtlasLayers, {
      map,
      visited: new Set<string>(),
      nearby: [],
      onNear: vi.fn(),
      trip: { stops: stops as never, step: 2 },
    });
    await waitFor(() => expect(sources['geojson-trip']).toBeDefined());
    const { features } = sources['geojson-trip'].data as { features: { geometry: { coordinates: unknown } }[] };
    expect(features.map(({ geometry }) => geometry.coordinates)).toEqual([
      [177, 181, 188, 178].map((longitude) => [longitude, -17]),
      [177, 181, 188].map((longitude) => [longitude, -17]),
      [188, -17],
    ]);
  });
});
