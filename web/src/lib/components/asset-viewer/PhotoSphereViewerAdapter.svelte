<script lang="ts">
  import {
    EquirectangularAdapter,
    Viewer,
    events,
    type AdapterConstructor,
    type PluginConstructor,
  } from '@photo-sphere-viewer/core';
  import '@photo-sphere-viewer/core/index.css';
  import { MarkersPlugin } from '@photo-sphere-viewer/markers-plugin';
  import '@photo-sphere-viewer/markers-plugin/index.css';
  import { ResolutionPlugin } from '@photo-sphere-viewer/resolution-plugin';
  import { SettingsPlugin } from '@photo-sphere-viewer/settings-plugin';
  import '@photo-sphere-viewer/settings-plugin/index.css';
  import { escape } from 'lodash-es';
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';
  import { shortcuts } from '$lib/actions/shortcut';
  import AssetViewerEvents from '$lib/components/AssetViewerEvents.svelte';
  import { assetViewerManager, type Faces } from '$lib/managers/asset-viewer-manager.svelte';
  import { ocrManager, type OcrBoundingBox } from '$lib/stores/ocr.svelte';
  import { alwaysLoadOriginalFile } from '$lib/stores/preferences.store';
  import { calculateBoundingBoxMatrix, getOcrBoundingBoxes, type Point } from '$lib/utils/ocr-utils';

  type PanoramaSource = string | { source: string };
  type AdapterSpec = AdapterConstructor | [AdapterConstructor, unknown];
  type PluginSpec = PluginConstructor | [PluginConstructor, unknown];

  interface Props {
    panorama: PanoramaSource;
    originalPanorama?: PanoramaSource;
    adapter?: AdapterSpec;
    plugins?: PluginSpec[];
    navbar?: boolean;
  }

  const FACE_MARKER_STYLE = {
    fill: 'rgba(0, 0, 0, 0)',
    stroke: '#ffffff',
    strokeWidth: '3px',
    strokeLinejoin: 'round',
  };

  const OCR_MARKER_STYLE = {
    fill: 'var(--color-blue-500)',
    fillOpacity: '0.1',
    stroke: 'var(--color-blue-500)',
    strokeWidth: '2px',
  };

  const OCR_TOOLTIP_CLASSES =
    'flex items-center justify-center text-white bg-black/50 cursor-text pointer-events-auto whitespace-pre-wrap wrap-break-word select-text';

  const FACE_MARKER_ID = /^face_\d+$/;
  const OCR_MARKER_ID = /^box_\d+$/;

  const {
    panorama,
    originalPanorama,
    adapter = EquirectangularAdapter,
    plugins = [],
    navbar = false,
  }: Props = $props();

  let hostElement = $state<HTMLDivElement>();
  let sphereViewer: Viewer | undefined;
  let activePanAnimation: { cancel: () => void } | undefined;

  const getMarkersPlugin = () => {
    if (!sphereViewer?.state.textureData) {
      return undefined;
    }
    return sphereViewer.getPlugin<MarkersPlugin>(MarkersPlugin);
  };

  const clearMarkersMatching = (plugin: MarkersPlugin, pattern: RegExp) => {
    const ids = plugin
      .getMarkers()
      .filter((marker) => pattern.test(marker.id))
      .map((marker) => marker.id);
    if (ids.length > 0) {
      plugin.removeMarkers(ids);
    }
  };

  const projectTexturePoint = (instance: Viewer, point: Point) => {
    const spherical = instance.dataHelper.textureCoordsToSphericalCoords({ textureX: point.x, textureY: point.y });
    return instance.dataHelper.sphericalCoordsToViewerCoords(spherical);
  };

  const syncOcrMarkers = (visible: boolean, regions: OcrBoundingBox[], inPlace = false) => {
    const plugin = getMarkersPlugin();
    const instance = sphereViewer;
    if (!plugin || !instance?.state.textureData) {
      return;
    }

    if (!visible || !inPlace) {
      clearMarkersMatching(plugin, OCR_MARKER_ID);
    }
    if (!visible) {
      return;
    }

    const { croppedWidth, croppedHeight } = instance.state.textureData.panoData;
    const projectedBoxes = getOcrBoundingBoxes(regions, { width: croppedWidth, height: croppedHeight });

    for (const [index, region] of projectedBoxes.entries()) {
      const screenPoints = region.points.map((pt) => projectTexturePoint(instance, pt));
      const { matrix, width, height } = calculateBoundingBoxMatrix(screenPoints);
      const fontSize = (1.4 * width) / region.text.length;
      const matrixCss = `matrix3d(${matrix.join(',')})`;
      const content = `<div class="${OCR_TOOLTIP_CLASSES}" style="font-size: ${fontSize}px; width: ${width}px; height: ${height}px; transform: ${matrixCss}; transform-origin: 0 0;">${escape(region.text)}</div>`;
      const polygonPixels: [number, number][] = region.points.map((pt) => [pt.x, pt.y]);

      if (inPlace) {
        plugin.updateMarker({
          id: `box_${index}`,
          polygonPixels,
          tooltip: { content },
        });
      } else {
        plugin.addMarker({
          id: `box_${index}`,
          polygonPixels,
          svgStyle: OCR_MARKER_STYLE,
          tooltip: { content, trigger: 'click' },
        });
      }
    }
  };

  $effect(() => {
    const highlighted: Faces[] = assetViewerManager.highlightedFaces;

    if (activePanAnimation) {
      activePanAnimation.cancel();
      activePanAnimation = undefined;
    }

    const plugin = getMarkersPlugin();
    const instance = sphereViewer;
    if (!plugin || !instance?.state.textureData) {
      return;
    }

    const textureWidth = instance.state.textureData.panoData.croppedWidth;
    clearMarkersMatching(plugin, FACE_MARKER_ID);

    for (const [index, face] of highlighted.entries()) {
      const scale = textureWidth / face.imageWidth;
      const left = face.boundingBoxX1 * scale;
      const top = face.boundingBoxY1 * scale;
      const right = face.boundingBoxX2 * scale;
      const bottom = face.boundingBoxY2 * scale;

      plugin.addMarker({
        id: `face_${index}`,
        polygonPixels: [
          [left, top],
          [right, top],
          [right, bottom],
          [left, bottom],
        ],
        svgStyle: FACE_MARKER_STYLE,
      });
    }

    if (highlighted.length === 1) {
      const [single] = highlighted;
      const scale = textureWidth / single.imageWidth;
      activePanAnimation = instance.animate({
        textureX: ((single.boundingBoxX1 + single.boundingBoxX2) * scale) / 2,
        textureY: ((single.boundingBoxY1 + single.boundingBoxY2) * scale) / 2,
        zoom: Math.min(instance.getZoomLevel(), 75),
        speed: 500,
      });
    }
  });

  $effect(() => {
    syncOcrMarkers(ocrManager.showOverlay, ocrManager.data);
  });

  const handleToggleZoom = () => {
    sphereViewer?.animate({ zoom: assetViewerManager.zoom > 1 ? 50 : 83.3, speed: 250 });
  };

  const buildViewerStrings = () => ({
    zoomOut: $t('zoom_out'),
    zoomIn: $t('zoom_in'),
    description: $t('description'),
    download: $t('download'),
    loading: $t('loading'),
    menu: $t('menu'),
    close: $t('close'),
    resolution: $t('media_chrome.quality'),
    settings: $t('settings'),
    videoVolume: $t('media_chrome.volume'),
    zoom: $t('photo_sphere.zoom'),
    moveUp: $t('photo_sphere.moveUp'),
    moveDown: $t('photo_sphere.moveDown'),
    moveLeft: $t('photo_sphere.moveLeft'),
    moveRight: $t('photo_sphere.moveRight'),
    fullscreen: $t('photo_sphere.fullscreen'),
    twoFingers: $t('photo_sphere.twoFingers'),
    ctrlZoom: $t('photo_sphere.ctrlZoom'),
    loadError: $t('photo_sphere.loadError'),
    webglError: $t('photo_sphere.webglError'),
    videoPlay: $t('photo_sphere.videoPlay'),
    markers: $t('photo_sphere.markers'),
    markersList: $t('photo_sphere.markersList'),
  });

  onMount(() => {
    if (!hostElement) {
      return;
    }

    const resolutions = [
      { id: 'default', label: $t('photo_sphere.default'), panorama },
      ...(originalPanorama ? [{ id: 'original', label: $t('original'), panorama: originalPanorama }] : []),
    ];

    const instance = new Viewer({
      adapter,
      container: hostElement,
      lang: buildViewerStrings(),
      plugins: [
        MarkersPlugin,
        SettingsPlugin,
        [
          ResolutionPlugin,
          {
            defaultResolution: $alwaysLoadOriginalFile && originalPanorama ? 'original' : 'default',
            resolutions,
          },
        ],
        ...plugins,
      ],
      touchmoveTwoFingers: false,
      mousewheelCtrlKey: false,
      navbar,
      minFov: 15,
      maxFov: 90,
      zoomSpeed: 0.5,
      fisheye: false,
    });
    sphereViewer = instance;

    const resolutionPlugin = instance.getPlugin<ResolutionPlugin>(ResolutionPlugin);
    const canUpgradeToOriginal = Boolean(originalPanorama && !$alwaysLoadOriginalFile);
    let upgradedToOriginal = false;
    const handleZoomChange = ({ zoomLevel }: events.ZoomUpdatedEvent) => {
      assetViewerManager.zoom = zoomLevel / 50;
      if (canUpgradeToOriginal && Math.round(zoomLevel) >= 75 && !upgradedToOriginal) {
        upgradedToOriginal = true;
        void resolutionPlugin.setResolution('original');
      }
    };

    instance.addEventListener(events.ZoomUpdatedEvent.type, handleZoomChange, { passive: true });

    const handleReady = () => syncOcrMarkers(ocrManager.showOverlay, ocrManager.data, false);
    let pendingOcrProjection = false;
    const markOcrDirty = () => {
      pendingOcrProjection = true;
    };
    const handleRender = () => {
      if (!pendingOcrProjection) {
        return;
      }
      pendingOcrProjection = false;
      syncOcrMarkers(ocrManager.showOverlay, ocrManager.data, true);
    };

    instance.addEventListener(events.ReadyEvent.type, handleReady);
    instance.addEventListener(events.PositionUpdatedEvent.type, markOcrDirty);
    instance.addEventListener(events.SizeUpdatedEvent.type, markOcrDirty);
    instance.addEventListener(events.ZoomUpdatedEvent.type, markOcrDirty, { passive: true });
    instance.addEventListener(events.RenderEvent.type, handleRender);

    return () => {
      instance.removeEventListener(events.ReadyEvent.type, handleReady);
      instance.removeEventListener(events.PositionUpdatedEvent.type, markOcrDirty);
      instance.removeEventListener(events.SizeUpdatedEvent.type, markOcrDirty);
      instance.removeEventListener(events.ZoomUpdatedEvent.type, markOcrDirty);
      instance.removeEventListener(events.RenderEvent.type, handleRender);
      instance.removeEventListener(events.ZoomUpdatedEvent.type, handleZoomChange);
      instance.destroy();
      sphereViewer = undefined;
      assetViewerManager.clearHighlightedFaces();
      assetViewerManager.hideHiddenPeople();
      assetViewerManager.zoom = 1;
    };
  });
</script>

<AssetViewerEvents onZoom={handleToggleZoom} />

<svelte:document use:shortcuts={[{ shortcut: { key: 'z' }, onShortcut: handleToggleZoom, preventDefault: true }]} />
<div class="mb-0 size-full" data-viewer-look-around bind:this={hostElement}></div>

<style>
  :global(.psv-tooltip) {
    top: 0 !important;
    left: 0 !important;
    width: 0;
    height: 0;
    background: none;
    box-shadow: none;
  }

  :global(.psv-tooltip-content) {
    padding: 0;
    font: var(--font-normal);
    text-shadow: none;
  }

  :global(.psv-tooltip-arrow) {
    display: none;
  }
</style>
