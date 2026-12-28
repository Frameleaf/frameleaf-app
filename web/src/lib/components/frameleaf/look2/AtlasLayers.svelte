<script lang="ts">
  import LandmarkBadge from '$lib/components/frameleaf/LandmarkBadge.svelte';
  import type { AtlasItem } from '$lib/frameleaf/atlas';
  import { PIN_ICON_PX } from '$lib/frameleaf/landmark-pins';
  import { landmarkKind } from '$lib/frameleaf/landmarks';
  import { isInMapArea, mapAreaCovers, toMapArea, widenMapArea, type MapArea } from '$lib/frameleaf/map-settings';
  import { mapSettings } from '$lib/stores/preferences.store';
  import { getMapOutlines, type MapOutlineResponseDto, type MemoryStopResponseDto } from '@frameleaf/sdk';
  import type { Feature, FeatureCollection } from 'geojson';
  import type { GeoJSONSource, LayerSpecification, Map } from 'maplibre-gl';
  import { t } from 'svelte-i18n';
  import { Marker } from 'svelte-maplibre';

  /**
   * What Frameleaf 2.0 draws on the map (FL-2489, prototype `MapView.jsx`): the outline of every park and attraction the
   * person has photos at (filled) or that is close by (dashed), a trip's way from stop to stop, and pins for
   * attractions close by. Layers are added again after a theme change, which drops them with the old style.
   */
  let {
    map,
    visited,
    nearby,
    highlight,
    trip,
    onNear,
  }: {
    map: Map;
    /** The attractions with photos, by id. */
    visited: Set<string>;
    nearby: AtlasItem[];
    /** The attraction being shown. */
    highlight?: string;
    trip?: { stops: MemoryStopResponseDto[]; step: number };
    onNear: (item: AtlasItem) => void;
  } = $props();

  /** The map keeps the sources whose name starts this way when its style changes (MapScreen `applyStyle`). */
  const OUTLINES = 'geojson-outlines';
  const TRIP = 'geojson-trip';
  const NEAR_ZOOM = 9;

  let outlines = $state.raw<MapOutlineResponseDto[]>([]);
  let attribution = $state('');
  let zoom = $state(0);
  let inView = $state.raw<MapArea>();
  let asked: { zoom: number; area: MapArea } | undefined;
  let request: AbortController | undefined;

  const showOutlines = $derived(!$mapSettings.hideOutlines);
  const showNearby = $derived(!$mapSettings.hideNearby);
  const near = $derived(new Set(nearby.map(({ landmark }) => landmark!.id)));

  const readOutlines = () => {
    const level = Math.floor(map.getZoom());
    if (asked && asked.zoom === level && mapAreaCovers(asked.area, toMapArea(map.getBounds()))) {
      return;
    }
    const area = widenMapArea(map.getBounds());
    const mine = { zoom: level, area };
    asked = mine;
    request?.abort();
    request = new AbortController();
    getMapOutlines({ ...area, zoom: level }, { signal: request.signal })
      .then((result) => {
        outlines = result.outlines;
        attribution = result.attribution;
      })
      .catch(() => {
        // an older place pack, or no connection: the map without outlines. The next move asks again.
        if (asked === mine) {
          asked = undefined;
        }
      });
  };

  $effect(() => {
    const follow = () => {
      zoom = map.getZoom();
      inView = toMapArea(map.getBounds());
      if (showOutlines) {
        readOutlines();
      }
    };
    follow();
    map.on('moveend', follow);
    return () => {
      map.off('moveend', follow);
      request?.abort();
      asked = undefined;
    };
  });

  const collection = (features: Feature[]): FeatureCollection => ({ type: 'FeatureCollection', features });
  const outlineData = $derived(
    collection(
      showOutlines
        ? outlines
            .filter(({ id }) => visited.has(id) || (showNearby && near.has(id)))
            .map(({ id, areas }) => ({
              type: 'Feature',
              geometry: { type: 'MultiPolygon', coordinates: areas.map((ring) => [ring]) },
              properties: { kind: id === highlight ? 'on' : visited.has(id) ? 'own' : 'near' },
            }))
        : [],
    ),
  );
  const tripData = $derived.by(() => {
    // Across 180 degrees each stop is drawn on the side nearest the one before, or the line goes round the world.
    let before: number | undefined;
    const spots = (trip?.stops ?? []).map(({ longitude, latitude }) => {
      before = longitude + 360 * Math.round(((before ?? longitude) - longitude) / 360);
      return [before, latitude];
    });
    const line = (kind: string, coordinates: number[][]): Feature[] =>
      coordinates.length > 1
        ? [{ type: 'Feature', geometry: { type: 'LineString', coordinates }, properties: { kind } }]
        : [];
    const here = trip && spots.at(trip.step);
    return collection([
      ...line('way', spots),
      ...line('done', spots.slice(0, (trip?.step ?? 0) + 1)),
      ...(here
        ? [
            {
              type: 'Feature' as const,
              geometry: { type: 'Point' as const, coordinates: here },
              properties: { kind: 'stop' },
            },
          ]
        : []),
    ]);
  });

  const colour = (token: string) => getComputedStyle(map.getContainer()).getPropertyValue(token).trim() || 'gray';
  const layers = (): LayerSpecification[] => {
    const accent = colour('--fl-accent');
    const quiet = colour('--fl-muted');
    return [
      {
        id: 'fl-outline-fill',
        type: 'fill',
        source: OUTLINES,
        filter: ['!=', ['get', 'kind'], 'near'],
        paint: { 'fill-color': accent, 'fill-opacity': ['match', ['get', 'kind'], 'on', 0.24, 0.13] },
      },
      {
        id: 'fl-outline-line',
        type: 'line',
        source: OUTLINES,
        filter: ['!=', ['get', 'kind'], 'near'],
        layout: { 'line-join': 'round' },
        paint: { 'line-color': accent, 'line-width': ['match', ['get', 'kind'], 'on', 2.5, 1.5] },
      },
      {
        id: 'fl-outline-near',
        type: 'line',
        source: OUTLINES,
        filter: ['==', ['get', 'kind'], 'near'],
        layout: { 'line-join': 'round' },
        paint: { 'line-color': quiet, 'line-width': 1.5, 'line-dasharray': [3, 3] },
      },
      {
        id: 'fl-trip-way',
        type: 'line',
        source: TRIP,
        filter: ['==', ['get', 'kind'], 'way'],
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': quiet, 'line-width': 3, 'line-dasharray': [0.5, 2.5] },
      },
      {
        id: 'fl-trip-done',
        type: 'line',
        source: TRIP,
        filter: ['==', ['get', 'kind'], 'done'],
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': accent, 'line-width': 4 },
      },
      {
        id: 'fl-trip-stop',
        type: 'circle',
        source: TRIP,
        filter: ['==', ['get', 'kind'], 'stop'],
        paint: { 'circle-radius': 44, 'circle-color': accent, 'circle-opacity': 0.34 },
      },
    ];
  };

  /** Puts the sources and layers on the map if they are not there, and gives them what to draw. */
  const draw = () => {
    if (!map.getStyle()) {
      return;
    }
    for (const [id, data] of [
      [OUTLINES, outlineData],
      [TRIP, tripData],
    ] as const) {
      const source = map.getSource<GeoJSONSource>(id);
      if (source) {
        void source.setData(data);
      } else if (id === TRIP) {
        map.addSource(id, { type: 'geojson', data });
      } else if (attribution) {
        // The credit joins the map's own line at its foot. It can only be given with the source, so that waits for it.
        map.addSource(id, { type: 'geojson', data, attribution });
      }
    }
    // Under the place names.
    const names = map.getStyle().layers.find(({ type }) => type === 'symbol')?.id;
    for (const layer of layers()) {
      if (!map.getLayer(layer.id) && 'source' in layer && map.getSource(layer.source as string)) {
        // The outlines can come after the trip, and go under it.
        const above = layer.source === OUTLINES && map.getLayer('fl-trip-way') ? 'fl-trip-way' : names;
        map.addLayer(layer, above);
      }
    }
  };
  $effect(() => {
    void outlineData;
    void tripData;
    draw();
  });
  $effect(() => {
    // Not from inside the frame that says so (see MapScreen's own layers), and only when they went with the old style.
    const again = () =>
      queueMicrotask(() => {
        if (map.getStyle() && !map.getLayer('fl-trip-stop')) {
          draw();
        }
      });
    map.on('styledata', again);
    return () => map.off('styledata', again);
  });

  const isInView = ({ latitude, longitude }: AtlasItem) =>
    !!inView && latitude !== null && longitude !== null && isInMapArea(inView, longitude, latitude);
</script>

{#if showNearby && zoom >= NEAR_ZOOM}
  {#each nearby.filter((item) => isInView(item)) as item (item.id)}
    <Marker lngLat={[item.longitude!, item.latitude!]} anchor="center" zIndex={2} asButton onclick={() => onNear(item)}>
      <span
        class="fl2-map-near"
        role="img"
        aria-label="{item.name}, {$t(landmarkKind(item.landmark!.kind).labelKey)}, {$t(
          'frameleaf_map_search_no_items',
        )}"
      >
        <LandmarkBadge landmark={item.landmark!} size={PIN_ICON_PX} brand={false} />
        {item.name}
      </span>
    </Marker>
  {/each}
{/if}
