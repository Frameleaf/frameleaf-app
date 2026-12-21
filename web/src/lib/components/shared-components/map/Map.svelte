<script lang="ts" module>
  import { locale } from '$lib/stores/preferences.store';
  import { placeNames } from '$lib/utils/place-names';
  import { setWorkerUrl } from 'maplibre-gl';
  import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';

  setWorkerUrl(workerUrl);
</script>

<script lang="ts">
  import { afterNavigate } from '$app/navigation';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { serverConfigManager } from '$lib/managers/server-config-manager.svelte';
  import { getAssetMediaUrl, handlePromiseError } from '$lib/utils';
  import type { MapMarkerResponseDto } from '@frameleaf/sdk';
  import { Alert, Container, Icon, Text, Theme, themeManager } from '@frameleaf/ui';
  import { mdiMap, mdiMapMarker } from '@mdi/js';
  import type { Feature, GeoJsonProperties, Geometry, Point } from 'geojson';
  import {
    GlobeControl,
    LngLat,
    LngLatBounds,
    Marker,
    type GeoJSONSource,
    type LngLatLike,
    type Map as MapLibreInstance,
    type MapMouseEvent,
  } from 'maplibre-gl';
  import { untrack, type Snippet } from 'svelte';
  import { t } from 'svelte-i18n';
  import {
    AttributionControl,
    Control,
    ControlButton,
    ControlGroup,
    GeoJSON,
    GeolocateControl,
    MapLibre,
    MarkerLayer,
    NavigationControl,
    Popup,
    ScaleControl,
  } from 'svelte-maplibre';

  interface Props {
    mapMarkers?: MapMarkerResponseDto[];
    zoom?: number | undefined;
    /** Keeps the current zoom level when `center` updates instead of resetting to `zoom`. */
    keepZoom?: boolean;
    center?: LngLatLike | undefined;
    simplified?: boolean;
    clickable?: boolean;
    useLocationPin?: boolean;
    onOpenInMapView?: (() => Promise<void> | void) | undefined;
    onSelect?: (assetIds: string[]) => void;
    onClickPoint?: ({ lat, lng }: { lat: number; lng: number }) => void;
    popup?: Snippet<[{ marker: MapMarkerResponseDto }]>;
    rounded?: boolean;
    showSimpleControls?: boolean;
    autoFitBounds?: boolean;
    /** Invoked after a pan or zoom settles so callers can re-evaluate visible bounds. */
    onViewChange?: () => void;
  }

  let {
    mapMarkers = [],
    zoom = undefined,
    keepZoom = false,
    center = $bindable(undefined),
    simplified = false,
    clickable = false,
    useLocationPin = false,
    onOpenInMapView = undefined,
    onSelect = () => {},
    onClickPoint = () => {},
    popup,
    rounded = false,
    showSimpleControls = true,
    autoFitBounds = true,
    onViewChange,
  }: Props = $props();

  type MarkerFeature = Feature<
    Point,
    {
      id: string;
      city: string | null;
      state: string | null;
      country: string | null;
      shownCity: string | null;
      shownCountry: string | null;
    }
  >;

  const CLUSTER_LEAF_LIMIT = 10_000;

  const computeInitialBounds = (markers: MapMarkerResponseDto[]): LngLatBounds | undefined => {
    if (!autoFitBounds || center || zoom !== undefined || markers.length === 0) {
      return undefined;
    }
    const bounds = new LngLatBounds();
    for (const item of markers) {
      bounds.extend([item.lon, item.lat]);
    }
    return bounds;
  };

  const initialBounds = computeInitialBounds(untrack(() => mapMarkers));

  let mapInstance = $state<MapLibreInstance | undefined>();
  let droppedPin: Marker | null = null;
  let mounted = true;
  let selectionSeq = 0;

  const selectionEpoch = $derived({ map: mapInstance, markers: mapMarkers });
  const activeStyleUrl = $derived(
    themeManager.value === Theme.Dark
      ? serverConfigManager.value.mapDarkStyleUrl
      : serverConfigManager.value.mapLightStyleUrl,
  );

  const markerAriaLabel = (props: { shownCity?: string | null; shownCountry?: string | null } | null) =>
    props?.shownCity && props.shownCountry
      ? $t('map_marker_for_image', { values: { city: props.shownCity, country: props.shownCountry } })
      : $t('map_marker_with_image');

  const toGeoFeature = (item: MapMarkerResponseDto): MarkerFeature => {
    const localized = placeNames(item);
    return {
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [item.lon, item.lat] },
      properties: {
        id: item.id,
        city: item.city,
        state: item.state,
        country: item.country,
        shownCity: localized.city,
        shownCountry: localized.country,
      },
    };
  };

  const fromGeoFeature = (feature: Feature<Geometry, GeoJsonProperties>): MapMarkerResponseDto => {
    const point = feature as MarkerFeature;
    const coord = LngLat.convert(point.geometry.coordinates as [number, number]);
    return {
      lat: coord.lat,
      lon: coord.lng,
      id: point.properties.id,
      city: point.properties.city,
      state: point.properties.state,
      country: point.properties.country,
    };
  };

  const geoJsonData = $derived({
    type: 'FeatureCollection' as const,
    features: mapMarkers.map((item) => toGeoFeature(item)),
  });

  export function addClipMapMarker(lng: number, lat: number) {
    if (!mapInstance) {
      return;
    }
    droppedPin?.remove();
    center = { lng, lat };
    droppedPin = new Marker().setLngLat([lng, lat]).addTo(mapInstance);
  }

  export function zoomIn() {
    mapInstance?.zoomIn();
  }

  export function zoomOut() {
    mapInstance?.zoomOut();
  }

  export function centerOn(lng: number, lat: number, targetZoom?: number) {
    mapInstance?.easeTo({ center: [lng, lat], ...(targetZoom !== undefined && { zoom: targetZoom }) });
  }

  export function getCenter(): { lng: number; lat: number } | undefined {
    const current = mapInstance?.getCenter();
    return current ? { lng: current.lng, lat: current.lat } : undefined;
  }

  /** Reports whether a coordinate falls inside the visible map bounds (true prior to load). */
  export function contains(lng: number, lat: number) {
    return mapInstance ? mapInstance.getBounds().contains([lng, lat]) : true;
  }

  const selectSingleAsset = (assetId: string, sourceMap: MapLibreInstance | null) => {
    if (!mounted || !sourceMap || sourceMap !== selectionEpoch.map) {
      return;
    }
    selectionSeq += 1;
    onSelect([assetId]);
  };

  const selectCluster = async (clusterId: number, sourceMap: MapLibreInstance | null) => {
    if (!mounted || !sourceMap || sourceMap !== selectionEpoch.map) {
      return;
    }

    const requestId = ++selectionSeq;
    const epochSnapshot = selectionEpoch;
    const isSessionValid = authManager.captureSession();
    const geoSource = sourceMap.getSource('geojson') as GeoJSONSource;
    const leaves = await geoSource.getClusterLeaves(clusterId, CLUSTER_LEAF_LIMIT, 0);

    if (
      !mounted ||
      requestId !== selectionSeq ||
      epochSnapshot !== selectionEpoch ||
      !isSessionValid() ||
      sourceMap.getSource('geojson') !== geoSource
    ) {
      return;
    }

    onSelect(leaves.map((leaf) => leaf.properties?.id as string));
  };

  const handleCanvasClick = (event: MapMouseEvent) => {
    if (!clickable) {
      return;
    }
    const { lng, lat } = event.lngLat;
    onClickPoint({ lng, lat });
    droppedPin?.remove();
    if (mapInstance) {
      droppedPin = new Marker().setLngLat([lng, lat]).addTo(mapInstance);
    }
  };

  const handleMapLoad = (loadedMap: MapLibreInstance) => {
    loadedMap.setMaxZoom(18);
    loadedMap.on('click', handleCanvasClick);
    loadedMap.on('moveend', () => onViewChange?.());
    if (!simplified) {
      loadedMap.addControl(new GlobeControl(), 'top-left');
    }
  };

  afterNavigate(() => {
    mapInstance?.resize();
  });

  $effect(() => {
    return () => {
      mounted = false;
    };
  });

  $effect(() => {
    mapInstance?.setStyle(activeStyleUrl, {
      transformStyle: (prevStyle, nextStyle) => {
        if (!prevStyle) {
          return nextStyle;
        }
        const preservedLayers = prevStyle.layers.filter((layer) => layer.type === 'fill' && layer.source === 'geojson');
        const mergedSources = { ...nextStyle.sources };
        for (const [sourceKey, sourceDef] of Object.entries(prevStyle.sources || {})) {
          if (sourceKey.startsWith('geojson')) {
            mergedSources[sourceKey] = sourceDef;
          }
        }
        return {
          ...nextStyle,
          sources: mergedSources,
          layers: [...nextStyle.layers, ...preservedLayers],
        };
      },
    });
  });

  $effect(() => {
    if (!center || !zoom) {
      return;
    }
    untrack(() => mapInstance?.jumpTo(keepZoom ? { center } : { center, zoom }));
  });
</script>

<svelte:boundary>
  <MapLibre
    style=""
    class={`h-full ${rounded ? 'rounded-2xl' : 'rounded-none'}`}
    {zoom}
    {center}
    bounds={initialBounds}
    fitBoundsOptions={{ padding: 50, maxZoom: 15 }}
    attributionControl={false}
    diffStyleUpdates={true}
    onload={handleMapLoad}
    bind:map={mapInstance}
  >
    {#snippet children({ map }: { map: MapLibreInstance })}
      {#if showSimpleControls}
        <NavigationControl position="top-left" showCompass={!simplified} />
        {#if !simplified}
          <GeolocateControl position="top-left" />
          <ScaleControl />
          <AttributionControl compact={false} />
        {/if}
      {/if}

      {#if onOpenInMapView && showSimpleControls}
        <Control position="top-right">
          <ControlGroup>
            <ControlButton onclick={() => onOpenInMapView()}>
              <Icon title={$t('open_in_map_view')} icon={mdiMap} size="100%" class="text-black/80" />
            </ControlButton>
          </ControlGroup>
        </Control>
      {/if}

      <GeoJSON id="geojson" data={geoJsonData} cluster={{ radius: 35, maxZoom: 18 }}>
        <MarkerLayer
          applyToClusters
          asButton
          onclick={(event) => handlePromiseError(selectCluster(event.feature.properties?.cluster_id, map))}
        >
          {#snippet children({ feature })}
            <div
              class="flex size-10 items-center justify-center rounded-full bg-primary font-bold text-white tabular-nums opacity-90 shadow-lg transition-all duration-200 hover:bg-primary-400 hover:text-gray-950"
            >
              {feature.properties?.point_count?.toLocaleString($locale)}
            </div>
          {/snippet}
        </MarkerLayer>

        <MarkerLayer
          applyToClusters={false}
          asButton
          onclick={(event) => {
            if (!popup) {
              selectSingleAsset(event.feature.properties?.id, map);
            }
          }}
        >
          {#snippet children({ feature }: { feature: Feature })}
            {#if useLocationPin}
              <Icon
                icon={mdiMapMarker}
                size="50px"
                title={markerAriaLabel(feature.properties)}
                class="translate-y-[calc(5px-50%)] text-primary"
              />
            {:else}
              <img
                src={getAssetMediaUrl({ id: feature.properties?.id })}
                class="size-15 rounded-full border-2 border-primary bg-primary object-cover shadow-lg transition-all duration-200 hover:scale-150 hover:border-primary-400"
                alt={markerAriaLabel(feature.properties)}
              />
            {/if}
            {#if popup}
              <Popup offset={[0, -30]} openOn="click" closeOnClickOutside>
                {@render popup({ marker: fromGeoFeature(feature) })}
              </Popup>
            {/if}
          {/snippet}
        </MarkerLayer>
      </GeoJSON>
    {/snippet}
  </MapLibre>

  {#snippet failed()}
    <Container size="small" class="p-2">
      <Alert color="warning" title={$t('errors.unable_to_load_map')} size={simplified ? 'medium' : 'large'}>
        <Text size={simplified ? 'small' : 'medium'}>{$t('errors.unable_to_load_map_description')}</Text>
      </Alert>
    </Container>
  {/snippet}
</svelte:boundary>
