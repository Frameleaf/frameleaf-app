<script lang="ts" module>
  import EmptyRow from '$lib/components/frameleaf/EmptyRow.svelte';
  import ListSkeleton from '$lib/components/frameleaf/ListSkeleton.svelte';
  import { rovingFocus } from '$lib/frameleaf/roving-focus';
  import type { SearchLandmarkResponseDto } from '@frameleaf/sdk';
  import { setWorkerUrl, type Map } from 'maplibre-gl';
  import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
  import type { Snippet } from 'svelte';

  // FC-69: the Frameleaf tile host serves plain Z/X/Y vector tiles, so no pmtiles:// protocol is registered.
  setWorkerUrl(workerUrl);

  /** Where a caller sends the map: an area to show whole, or a spot and how close. */
  export type MapTarget =
    | { bounds: { west: number; south: number; east: number; north: number } }
    | { latitude: number; longitude: number; zoom: number };

  /** What Frameleaf 2.0 adds to the map (look2/AtlasMap, FL-2489); without it the map is today's. */
  export interface MapLook2 {
    /** `side` is beside a list of places, so it has no list or address of its own; `still` is a picture. */
    mode: 'page' | 'side' | 'still';
    /** Over the map at the top left: the page's tabs. */
    controls?: Snippet;
    /** At the foot of the map: the place chosen, or the trip being played. */
    card?: Snippet;
    /** Drawn on the map: outlines, a trip, attractions close by. */
    layers?: Snippet<[Map]>;
    onLandmark?: (landmark: SearchLandmarkResponseDto) => void;
    /** Photos trashed or locked since the map was read: not drawn. */
    gone?: ReadonlySet<string>;
    /** The person moved the map themselves. */
    onMoved?: () => void;
  }
</script>

<script lang="ts">
  import { goto } from '$app/navigation';
  import { altitudeWords } from '$lib/frameleaf/atlas';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import EmptyState from '$lib/components/frameleaf/EmptyState.svelte';
  import IconButton from '$lib/components/frameleaf/IconButton.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import LandmarkBadge from '$lib/components/frameleaf/LandmarkBadge.svelte';
  import MapSearch from '$lib/components/frameleaf/MapSearch.svelte';
  import NamedPlaceFields from '$lib/components/frameleaf/NamedPlaceFields.svelte';
  import {
    landmarksWithItems,
    layoutLandmarkPins,
    PIN_BRAND_PX,
    PIN_ICON_PX,
    pinNameWidth,
    type LandmarkPin,
  } from '$lib/frameleaf/landmark-pins';
  import { landmarkHref, landmarkKind } from '$lib/frameleaf/landmarks';
  import {
    applyClusterLabelLayout,
    BUBBLE_FILTER,
    BUBBLE_NAME_LAYER,
    bubbleCount,
    CLUSTER_PROPERTIES,
    clusterRadius,
    MAP_CLUSTER_DISTANCE,
    PHOTO_BUBBLE_SCALE,
    PHOTO_CLUSTER_DISTANCE,
    PHOTO_CLUSTER_PROPERTIES,
    SINGLE_FILTER,
    updateBubbleNames,
  } from '$lib/frameleaf/map-clusters';
  import {
    clusterPoint,
    markerCardLine,
    markerDetail,
    markerPlace,
    markerPoint,
    markerRowLine,
    openingOrder,
    pointCounts,
    type MapPoint,
  } from '$lib/frameleaf/map-markers';
  import {
    isInMapArea,
    mapAreaCovers,
    mapAreasMeet,
    mapDateWindow,
    mapFiltersReset,
    mapIsNarrowed,
    mapLinkView,
    MAP_DATE_PRESETS,
    toMapArea,
    widenMapArea,
    type MapArea,
  } from '$lib/frameleaf/map-settings';
  import {
    circleBasePx,
    distanceMeters,
    isPlaceNameTaken,
    MIN_CIRCLE_RADIUS_PX,
    PLACE_RADIUS_DEFAULT,
    placeAtPoint,
    PLACES_MAX,
  } from '$lib/frameleaf/named-places';
  import type { MapSearchRow } from '$lib/frameleaf/map-search';
  import { namedPlaces } from '$lib/frameleaf/named-places.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { serverConfigManager } from '$lib/managers/server-config-manager.svelte';
  import { mapSettings, type MapSettings, locale } from '$lib/stores/preferences.store';
  import { getAssetMediaUrl } from '$lib/utils';
  import {
    AssetMediaSize,
    getAlbumMapMarkers,
    getMapClusters,
    getMapMarkers,
    getMapStatistics,
    getVisitedLandmarks,
    type MapBoundsDto,
    type MapClusterListResponseDto,
    type MapMarkerResponseDto,
    type MapStatisticsResponseDto,
  } from '@frameleaf/sdk';
  import { Icon, Theme, themeManager } from '@frameleaf/ui';
  import {
    mdiArrowExpandAll,
    mdiClose,
    mdiCogOutline,
    mdiCrosshairsGps,
    mdiImageMultipleOutline,
    mdiImageOutline,
    mdiMapMarkerOffOutline,
    mdiMagnify,
    mdiMapMarkerMultipleOutline,
    mdiMapMarkerPlusOutline,
    mdiMapOutline,
    mdiMapSearchOutline,
    mdiMinus,
    mdiPlus,
    mdiViewListOutline,
  } from '@mdi/js';
  import type { Feature, Point } from 'geojson';
  import { LngLatBounds, type GeoJSONSource } from 'maplibre-gl';
  import { onDestroy, onMount, tick, untrack } from 'svelte';
  import { t } from '$lib/frameleaf/american';
  import { MediaQuery } from 'svelte/reactivity';
  import { AttributionControl, GeoJSON, MapLibre, Marker, MarkerLayer } from 'svelte-maplibre';

  /**
   * The Map screen (prototype `MapView.jsx`, FL-51): located items as clusters over the configured
   * tile source, with the prototype's chrome — the in-view chip, "Search this area", the tools
   * column (zoom, show all, list, settings), the legend, the settings sheet and the "In view" list.
   *
   * Markers come with the settings sheet's filters from `GET /map/clusters` for the library (FL-1214):
   * a library small enough to send whole comes whole, and a large one as the server's grouped cells and
   * single items for the view, asked again when the view leaves what was sent or crosses a zoom level.
   * "Load every item at once" in the sheet asks `GET /map/markers` for the whole library instead. An
   * album (`/map?albumId=`, prototype `setMapScope("collection")`) comes whole from the album's own
   * `GET /albums/{id}/map-markers`, where each switch only narrows the album's own items.
   */
  interface Props {
    /** Scope the screen to this album's located items. */
    albumId?: string;
    /** Accessible name of the map region. */
    title: string;
    /**
     * Opens an item; `inView` is the items in view, in the list's order, for the viewer's filmstrip (V-17).
     * When some of what is in view is grouped (FL-1216), `more` reads the in-view items past `inView`, a
     * page at a time, and answers with none once there are no more.
     */
    onOpenAsset: (assetId: string, inView: string[], more?: () => Promise<string[]>) => void;
    /** "Search this area": the prototype opens the Library over the visible bounds. */
    onSearchArea?: (area: MapArea) => void;
    look2?: MapLook2;
  }

  let { albumId, title, onOpenAsset, onSearchArea, look2 }: Props = $props();

  // How this map is used does not change while it is open.
  // svelte-ignore state_referenced_locally
  const mode = look2?.mode ?? 'page';
  const bubbleScale = $derived(look2 ? PHOTO_BUBBLE_SCALE : 1);

  /** The hover card's height and gap, over half a grown photo bubble. */
  const CARD_ROOM = 140;
  const MIN_ZOOM = 1;
  /** From here a photo's wedge says which way the camera faced. */
  const FACING_ZOOM = 11;
  // As close as the server groups items for (MAX_CLUSTER_ZOOM): photos taken a few steps apart come apart.
  const MAX_ZOOM = 22;
  const SEARCH_AREA_BESIDE_BOX_PX = 860;

  type SettingsSwitch =
    'includeArchived' | 'withSharedAlbums' | 'withPartners' | 'onlyFavorites' | 'showAssetPanel' | 'loadAllItems';
  const presetLabels = $derived({
    all: $t('frameleaf_map_preset_all'),
    '30d': $t('frameleaf_map_preset_30d'),
    year: $t('frameleaf_map_preset_year'),
    custom: $t('frameleaf_map_preset_custom'),
  });
  const scoped = $derived(albumId !== undefined);

  // FL-326: partners' items are the viewer's own copies, so "Partner items" only narrows an album
  // map, where it covers every item someone else owns
  const switches = $derived<{ key: SettingsSwitch; label: string }[]>([
    { key: 'includeArchived', label: $t('frameleaf_map_include_archived') },
    { key: 'withSharedAlbums', label: $t('frameleaf_map_include_shared') },
    ...(scoped ? [{ key: 'withPartners' as const, label: $t('frameleaf_map_include_partner') }] : []),
    { key: 'onlyFavorites', label: $t('frameleaf_map_only_favorites') },
    ...(mode === 'page' ? [{ key: 'showAssetPanel' as const, label: $t('frameleaf_map_show_list') }] : []),
    // FL-1214: the whole library in one download, grouped by the browser, as before large libraries
    ...(scoped ? [] : [{ key: 'loadAllItems' as const, label: $t('frameleaf_map_load_all') }]),
  ]);

  // 2.0's own two: on unless turned off
  const look2Switches = $derived([
    { key: 'hideOutlines', label: $t('frameleaf_places_map_outlines') },
    { key: 'hideNearby', label: $t('frameleaf_places_close_by') },
  ] as const);

  let map = $state<Map>();
  /** What the map groups: every located item, or (FL-1214) the server's cells and items for the view. */
  let points = $state.raw<MapPoint[]>([]);
  /** `points` hold every located item under the filters, so moving the map asks for nothing. */
  let complete = $state(true);
  /** Located items under the filters, and the area they cover (for "show all"). */
  let located = $state(0);
  let locatedBounds = $state<MapBoundsDto | null>(null);
  /** FL-1214: the zoom level and area `points` were (or are being) asked for, when not `complete`. */
  let fetched: { zoom: number; area: MapArea } | undefined;
  let query: Record<string, unknown> = {};
  let viewAbort: AbortController | undefined;
  let loaded = $state(false);
  /** The located items could not be loaded: its own card with Try again, never "nothing here". */
  let loadFailed = $state(false);
  /** Bumped by Try again: asks for the same markers once more. */
  let attempt = $state(0);
  /** The points in view: the legend and the counts add up their items. */
  let inViewPoints = $state.raw<MapPoint[]>([]);
  const counts = $derived(pointCounts(inViewPoints));
  const inViewCount = $derived(counts.items);
  /**
   * The "In view" rows loaded so far, newest first. When every point in view is an item they are those
   * items; when some are grouped cells (FL-1214) the rows are asked for a page at a time.
   */
  let inView = $state.raw<MapMarkerResponseDto[]>([]);
  let listArea: MapArea | undefined;
  let listAbort: AbortController | undefined;
  /** How many rows the server has sent for `listArea`; repeats are not shown, so it can pass `inView`. */
  let listOffset = 0;
  /**
   * FL-139: the in-view list draws its rows a page at a time as it is scrolled, so a zoomed-out map of
   * a large library does not build a row for every item it shows. The count and the viewer's order
   * still cover them all.
   */
  const LIST_PAGE = 120;
  let listShown = $state(LIST_PAGE);
  let listEnd = $state<HTMLElement>();
  const listRows = $derived(inView.slice(0, listShown));
  $effect(() => {
    const target = listEnd;
    if (!target || typeof IntersectionObserver !== 'function') {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          listShown += LIST_PAGE;
        }
      },
      { rootMargin: '400px 0px' },
    );
    observer.observe(target);
    return () => observer.disconnect();
  });
  let zoom = $state(2);
  let changed = $state(false);
  let settingsOpen = $state(false);
  /** The phone layout (the stylesheet's 640px): the tools are a bar along the foot of the map. */
  const phone = new MediaQuery('max-width: 640px');
  let status = $state('');
  let hoveredCluster = $state<Feature>();
  let hoveredSingle = $state<Feature>();
  let gear = $state<HTMLElement>();
  let settingsSheet = $state<HTMLElement>();
  let fitted = false;
  let abort: AbortController | undefined;
  /** MapView.jsx settings counts: archived and partner items and items without a location (library scope). */
  let statistics = $state<MapStatisticsResponseDto>();
  let statisticsFailed = $state(false);
  /**
   * FL-51: the configured tile source cannot be reached (offline, or the style or its tiles fail).
   * The located items stay reachable through the "In view" list, which needs no tiles.
   */
  let tilesFailed = $state(false);
  let offline = $state(typeof navigator !== 'undefined' && !navigator.onLine);

  const listOpen = $derived(mode === 'page' && $mapSettings.showAssetPanel);
  const styleUrl = $derived(
    themeManager.value === Theme.Dark
      ? serverConfigManager.value.mapDarkStyleUrl
      : serverConfigManager.value.mapLightStyleUrl,
  );
  // A link from Places, an asset's location or the map itself carries `#zoom/lat/lng`.
  const focusedByLink =
    mode === 'page' && typeof location !== 'undefined' && /^#[\d.-]+\/[\d.-]+\/[\d.-]+/.test(location.hash);
  /**
   * FL-2312: the view that link names. svelte-maplibre restores it as an `[lng, lat]` array, which never
   * compares equal to the map's own centre, so it also eases the new map "to" the same place. The map
   * is made before the page has laid the stage out at its full size, and an ease holds its target at
   * the centre pixel it started from: once the stage widens (or, on a phone, grows taller) the view
   * lands half the growth off the link, and the hash records it, further off on every reload.
   */
  let linkView = focusedByLink ? mapLinkView(location.hash) : undefined;

  const patchSettings = (patch: Partial<MapSettings>) => ($mapSettings = { ...$mapSettings, ...patch });
  /** FL-1412 (M13): an empty map under a narrowing setting is "none match", not "none yet". */
  /**
   * Located archived items the settings may be leaving out. Where the count is not known it is assumed
   * there may be some, so an empty map with archived items off offers the reset rather than saying
   * there are none: an album has no count of its own (the statistics are the library's), and the
   * library's count can fail to load.
   */
  const archivedHidden = $derived(scoped || statisticsFailed ? 1 : (statistics?.archived ?? 0));
  const narrowed = $derived(mapIsNarrowed($mapSettings, archivedHidden, scoped));
  const focusGear = () => gear?.querySelector('button')?.focus();

  /* ------------------------------------------------------------------ */
  /* Markers                                                             */
  /* ------------------------------------------------------------------ */
  // A string, so toggling the list or the sheet (same store) does not refetch the markers.
  const filterKey = $derived(
    JSON.stringify({
      loadAll: !albumId && $mapSettings.loadAllItems,
      query: albumId
        ? {
            id: albumId,
            // an album shows archived items and everyone else's items unless the sheet leaves them
            // out, so these are sent either way; withSharedAlbums narrows nothing in album scope
            isArchived: $mapSettings.includeArchived,
            isFavorite: $mapSettings.onlyFavorites || undefined,
            withPartners: $mapSettings.withPartners,
            withSharedAlbums: $mapSettings.withSharedAlbums,
            ...mapDateWindow($mapSettings),
          }
        : {
            isArchived: $mapSettings.includeArchived || undefined,
            isFavorite: $mapSettings.onlyFavorites || undefined,
            withSharedAlbums: $mapSettings.withSharedAlbums || undefined,
            ...mapDateWindow($mapSettings),
          },
    }),
  );

  /** Every located item, as one answer that need not be asked again as the map moves. */
  const whole = (markers: MapMarkerResponseDto[]): MapClusterListResponseDto => ({
    complete: true,
    total: markers.length,
    bounds: null,
    clusters: [],
    markers,
  });
  const pointsOf = (result: MapClusterListResponseDto) => [
    ...result.clusters.map((cluster) => clusterPoint(cluster)),
    ...result.markers.map((marker) => markerPoint(marker)),
  ];
  /** The closest zoom level the first, whole-world answer is grouped for. */
  const FIRST_ZOOM = 2;
  /** The zoom level the server groups items for: the map's own, in whole levels. */
  const cellZoom = () => Math.max(0, Math.floor(map?.getZoom() ?? zoom));

  $effect(() => {
    const filters = JSON.parse(filterKey) as { loadAll: boolean; query: Record<string, unknown> };
    void attempt;
    abort?.abort();
    viewAbort?.abort();
    fetched = undefined;
    query = filters.query;
    // FL-1247: the "In view" rows were read under the old filters. Dropped now, not once the new points
    // arrive (seconds on a large library, or never if the request fails), so no old page is added to
    // them and the viewer never pairs the new filters with an old offset.
    untrack(() => {
      listAbort?.abort();
      listAbort = undefined;
      listArea = undefined;
      listOffset = 0;
      listShown = LIST_PAGE;
      inView = [];
    });
    const controller = new AbortController();
    abort = controller;
    const signal = controller.signal;
    // The whole world, so grouped coarsely: a link to a street would otherwise ask for every item. The
    // view is asked for at its own zoom once the map is there (`followView`).
    const level = Math.min(FIRST_ZOOM, untrack(cellZoom));
    const request = albumId
      ? getAlbumMapMarkers(query as Parameters<typeof getAlbumMapMarkers>[0], { signal }).then(whole)
      : filters.loadAll
        ? getMapMarkers(query, { signal }).then(whole)
        : // FL-1214: no area yet, so the whole library: whole if it is small, else grouped at this zoom
          getMapClusters({ ...query, zoom: level }, { signal });
    request
      .then((result) => {
        complete = result.complete;
        located = result.total;
        locatedBounds = result.bounds;
        fetched = result.complete ? undefined : { zoom: level, area: { west: -180, south: -90, east: 180, north: 90 } };
        points = pointsOf(result);
        loaded = true;
        loadFailed = false;
      })
      .catch(() => {
        if (controller.signal.aborted) {
          return;
        }

        loadFailed = true;
      });
  });

  /**
   * FL-1214: a large library is sent a view at a time. Asks for the view (and as much again around it)
   * once it leaves the area last sent, or the zoom crosses a whole level, which regroups the cells.
   */
  const followView = () => {
    if (complete || !map || !fetched || loadFailed) {
      return;
    }
    const level = cellZoom();
    if (level === fetched.zoom && mapAreaCovers(fetched.area, toMapArea(map.getBounds()))) {
      return;
    }
    const area = widenMapArea(map.getBounds());
    // recorded as it is asked for, so the moves before the answer do not ask again; a failure asks
    // for everything again through Try again
    fetched = { zoom: level, area };
    viewAbort?.abort();
    const controller = new AbortController();
    viewAbort = controller;
    getMapClusters({ ...query, ...area, zoom: level }, { signal: controller.signal })
      .then((result) => {
        points = pointsOf(result);
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          loadFailed = true;
        }
      });
  };

  /**
   * The next page of "In view" rows when some of what is in view is grouped (FL-1214): the server reads
   * them for the visible area, newest first, as the list is scrolled.
   */
  const loadListPage = () => {
    const area = listArea;
    if (!area || !listOpen || inView.length >= Math.min(listShown, inViewCount) || listAbort) {
      return;
    }
    const controller = new AbortController();
    listAbort = controller;
    getMapMarkers({ ...query, ...area, skip: listOffset, take: LIST_PAGE }, { signal: controller.signal })
      .then((rows) => {
        // cleared before the rows land, so the effect they wake can ask for a page scrolled to meanwhile.
        // Only new rows are added (items added since the last page shift the pages), and a page with
        // none changes nothing, so it cannot ask again.
        if (listAbort === controller) {
          listAbort = undefined;
        }
        if (listArea !== area) {
          return;
        }
        listOffset += rows.length;
        const listed = new Set(inView.map(({ id }) => id));
        const added = rows.filter(({ id }) => !listed.has(id));
        if (added.length > 0) {
          inView = [...inView, ...added];
        } else if (rows.length > 0) {
          // a page of repeats only: read on from where the server left off
          loadListPage();
        }
      })
      .catch(() => {
        // the rows stay as they are; scrolling or moving the map asks again
        if (listAbort === controller) {
          listAbort = undefined;
        }
      });
  };
  /**
   * FL-1216: the in-view items past `order` for the viewer, read from the server `skip` rows on, so
   * stepping past the last loaded row reads on. It reads for the view and filters it was opened from.
   */
  const moreInView = (area: MapArea, order: string[], skip: number) => {
    const filters = query;
    const known = new Set(order);
    let done = false;
    return async () => {
      while (!done) {
        const rows = await getMapMarkers({ ...filters, ...area, skip, take: LIST_PAGE });
        skip += rows.length;
        done = rows.length < LIST_PAGE;
        const added = rows.map(({ id }) => id).filter((id) => !known.has(id));
        for (const id of added) {
          known.add(id);
        }
        if (added.length > 0) {
          return added;
        }
      }
      return [];
    };
  };
  const openItem = (id: string, order: string[], skip: number) =>
    onOpenAsset(id, order, listArea ? moreInView(listArea, order, skip) : undefined);
  /** From the map: the list's rows go on from the rows read so far, the single items from the first. */
  const openFromMap = (id: string) =>
    openItem(id, openingOrder(id, inView, inViewPoints), inView.some((row) => row.id === id) ? listOffset : 0);

  $effect(() => {
    void listShown;
    void listOpen;
    void inViewCount;
    void inView;
    untrack(loadListPage);
  });
  /* ------------------------------------------------------------------ */
  /* Landmark pins (FL-355)                                              */
  /* ------------------------------------------------------------------ */
  // The landmarks the viewer has items at, most photographed first. An album's own map has none yet.
  let landmarks = $state<SearchLandmarkResponseDto[]>([]);
  $effect(() => {
    if (scoped) {
      return;
    }
    getVisitedLandmarks()
      .then((visited) => (landmarks = visited))
      // an older server, or one without the place pack: a map without pins
      .catch(() => {});
  });
  // FL-1214: a grouped cell's centre can be a cell's width from its items
  const pinLandmarks = $derived(
    scoped ? [] : landmarksWithItems(landmarks, points, complete ? 0 : 360 / (2 ** (fetched?.zoom ?? 0) * 16)),
  );
  let pins = $state<LandmarkPin<SearchLandmarkResponseDto>[]>([]);

  /** Which pins to draw for this view, and how: `layoutLandmarkPins` has the rules. */
  const layoutPins = () => {
    const instance = map;
    if (!instance || pinLandmarks.length === 0) {
      pins = [];
      return;
    }
    // The photo bubbles on screen, which a pin's name must not cover.
    let bubbles: { x: number; y: number; count: number }[] = [];
    try {
      bubbles = instance.querySourceFeatures('geojson').map((feature) => ({
        ...instance.project((feature.geometry as Point).coordinates as [number, number]),
        count: bubbleCount(feature.properties),
      }));
    } catch {
      // no style yet: the pins are laid out again once the items are on the map
    }
    const canvas = instance.getCanvas();
    pins = layoutLandmarkPins({
      places: pinLandmarks,
      zoom: instance.getZoom(),
      size: { width: canvas.clientWidth, height: canvas.clientHeight },
      project: ({ longitude, latitude }) => instance.project([longitude, latitude]),
      bubbles,
      textWidth: pinNameWidth,
      bubbleScale,
    });
  };
  $effect(() => {
    void pinLandmarks;
    layoutPins();
  });

  /* ------------------------------------------------------------------ */
  /* Named places (FL-1019)                                              */
  /* ------------------------------------------------------------------ */
  // The library's map only: an album can be someone else's, and these names are the viewer's own.
  type PlaceDraft = { id?: string; name: string; radius: number; latitude: number; longitude: number };
  let draft = $state<PlaceDraft>();
  let draftError = $state<string>();
  let draftSaving = $state(false);
  let stage = $state<HTMLElement>();
  let topOverlay = $state<HTMLElement>();
  let nameButton = $state<HTMLElement>();
  let draftPanel = $state<HTMLElement>();
  const yourPlaces = $derived(scoped ? [] : namedPlaces.places.filter((place) => place.id !== draft?.id));
  /** What the panel says the circle holds: only when every item is on the map to count. */
  const draftInside = $derived.by(() => {
    if (!draft || !complete) {
      return;
    }
    const { latitude, longitude, radius } = draft;
    return points
      .filter(
        (point) => distanceMeters({ latitude, longitude }, { latitude: point.lat, longitude: point.lon }) <= radius,
      )
      .reduce((sum, point) => sum + point.count, 0);
  });

  /** The map multiplies each circle's size at zoom 0 in CSS, so following a zoom redraws nothing. */
  const followZoom = () => stage?.style.setProperty('--np-zoom-scale', String(2 ** (map?.getZoom() ?? zoom)));

  const openDraft = async (next: PlaceDraft) => {
    settingsOpen = false;
    draftError = undefined;
    draft = next;
    await tick();
    // A phone keeps its keyboard down until the name is tapped: the sheet would cover the pin.
    if (!phone.current) {
      draftPanel?.querySelector<HTMLInputElement>('input[type="text"]')?.focus();
    }
  };
  const nameHere = (latitude: number, longitude: number) => {
    if (scoped) {
      return;
    }
    void openDraft({ name: '', radius: PLACE_RADIUS_DEFAULT, latitude, longitude });
  };
  const nameAtCentre = () => {
    if (draft) {
      closeDraft();
    } else if (map) {
      const { lat, lng } = map.getCenter();
      nameHere(lat, lng);
    }
  };
  const changePlace = (place: (typeof namedPlaces.places)[number]) =>
    void openDraft({
      id: place.id,
      name: place.name,
      radius: place.radiusMeters,
      latitude: place.latitude,
      longitude: place.longitude,
    });
  const closeDraft = () => {
    draft = undefined;
    draftError = undefined;
    nameButton?.querySelector('button')?.focus();
  };
  const saveDraft = async (event: SubmitEvent) => {
    event.preventDefault();
    if (!draft || draftSaving) {
      return;
    }
    const { id, radius, latitude, longitude } = draft;
    const name = draft.name.trim();
    if (!name) {
      return;
    }
    if (isPlaceNameTaken(namedPlaces.places, name, id)) {
      draftError = $t('frameleaf_named_places_error_duplicate');
      return;
    }
    if (!id && namedPlaces.places.length >= PLACES_MAX) {
      draftError = $t('frameleaf_named_places_error_limit', { values: { count: PLACES_MAX } });
      return;
    }
    const saving = draft;
    draftSaving = true;
    draftError = undefined;
    try {
      const dto = { name, radiusMeters: radius, latitude, longitude };
      await (id ? namedPlaces.update(id, dto) : namedPlaces.create(dto));
      status = $t('frameleaf_named_places_saved', { values: { name } });
      // The panel may have been closed and opened on another place while this saved.
      if (draft === saving) {
        closeDraft();
      }
    } catch {
      if (draft === saving) {
        draftError = $t('frameleaf_named_places_error_save');
      }
    } finally {
      draftSaving = false;
    }
  };
  /** The arrow keys move the pin by about 10 map pixels, or 50 with Shift. */
  const nudgePin = (event: KeyboardEvent) => {
    const moves: Record<string, [number, number]> = {
      ArrowUp: [0, -1],
      ArrowDown: [0, 1],
      ArrowLeft: [-1, 0],
      ArrowRight: [1, 0],
    };
    const move = moves[event.key];
    if (!move || !draft || !map) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const step = event.shiftKey ? 50 : 10;
    const at = map.project([draft.longitude, draft.latitude]);
    const { lat, lng } = map.unproject([at.x + move[0] * step, at.y + move[1] * step]);
    draft.latitude = lat;
    draft.longitude = lng;
  };

  // Right-click, a long press, a click to place the pin, or a click on a circle to change it.
  const LONG_PRESS_MS = 550;
  $effect(() => {
    const instance = map;
    if (!instance || scoped || typeof instance.on !== 'function') {
      return;
    }
    type MapPointer = { lngLat: { lat: number; lng: number }; originalEvent?: Event };
    let press: ReturnType<typeof setTimeout> | undefined;
    const cancelPress = () => clearTimeout(press);
    const onContext = ({ lngLat }: MapPointer) => nameHere(lngLat.lat, lngLat.lng);
    const onTouchStart = (event: MapPointer) => {
      cancelPress();
      if ((event.originalEvent as TouchEvent | undefined)?.touches?.length === 1) {
        press = setTimeout(() => onContext(event), LONG_PRESS_MS);
      }
    };
    const onClick = ({ lngLat, originalEvent }: MapPointer) => {
      if (!(originalEvent?.target as HTMLElement | null)?.classList?.contains('maplibregl-canvas')) {
        return;
      }
      if (draft) {
        draft.latitude = lngLat.lat;
        draft.longitude = lngLat.lng;
        return;
      }
      const hit = placeAtPoint(namedPlaces.places, { latitude: lngLat.lat, longitude: lngLat.lng }, instance.getZoom());
      if (hit) {
        changePlace(hit);
      }
    };
    instance.on('contextmenu', onContext);
    instance.on('touchstart', onTouchStart);
    instance.on('touchend', cancelPress);
    instance.on('touchcancel', cancelPress);
    instance.on('touchmove', cancelPress);
    instance.on('movestart', cancelPress);
    instance.on('click', onClick);
    instance.on('zoom', followZoom);
    followZoom();
    return () => {
      cancelPress();
      instance.off('contextmenu', onContext);
      instance.off('touchstart', onTouchStart);
      instance.off('touchend', cancelPress);
      instance.off('touchcancel', cancelPress);
      instance.off('touchmove', cancelPress);
      instance.off('movestart', cancelPress);
      instance.off('click', onClick);
      instance.off('zoom', followZoom);
    };
  });
  // FL-2312: the map shows the place in the link. Once the effects that made the map have run (one of
  // them starts that ease), the view is set outright, which also stops the ease before its first frame.
  $effect(() => {
    const instance = map;
    const view = linkView;
    if (!instance || !view || scoped) {
      return;
    }
    linkView = undefined;
    queueMicrotask(() => instance.jumpTo(view));
  });
  onMount(() => {
    if (scoped) {
      return;
    }
    void namedPlaces.load();
  });
  // Places' "Name a place" opens the map with the panel up, once there is a map to centre it on.
  let namingAsked =
    mode === 'page' && typeof location !== 'undefined' && new URLSearchParams(location.search).has('naming');
  $effect(() => {
    if (namingAsked && map && loaded) {
      namingAsked = false;
      untrack(nameAtCentre);
    }
  });

  const retryMarkers = () => {
    loadFailed = false;
    attempt += 1;
  };

  /**
   * A hovered cluster shows one of its own items and where it is, rather than a blank tile over raw
   * coordinates. The cluster's first item is read from the map's own index when the pointer arrives.
   */
  let clusterPreview = $state<{ cluster: number | string; id: string; place: string }>();
  $effect(() => {
    const cluster = hoveredCluster?.properties?.cluster_id as number | undefined;
    if (cluster === undefined) {
      // FL-1214: a cell the server grouped is a bubble of its own and carries its preview item
      const cell = hoveredCluster?.properties;
      if (cell?.id) {
        clusterPreview = { cluster: cell.id as string, id: cell.id as string, place: cell.place as string };
      }
      return;
    }
    if (!map) {
      return;
    }
    const source = map.getSource('geojson') as GeoJSONSource | undefined;
    if (!source) {
      return;
    }
    let stale = false;
    source
      .getClusterLeaves(cluster, 1, 0)
      .then(([leaf]) => {
        if (!stale && leaf?.properties?.id) {
          clusterPreview = { cluster, id: leaf.properties.id as string, place: leaf.properties.place as string };
        }
      })
      .catch(() => {
        // the card falls back to the count and the coordinates
      });
    return () => {
      stale = true;
    };
  });

  onDestroy(() => {
    abort?.abort();
    viewAbort?.abort();
    listAbort?.abort();
  });

  // The settings sheet's counts follow its date and favorite filters (not the switches they count for).
  const statisticsKey = $derived(
    JSON.stringify({ isFavorite: $mapSettings.onlyFavorites || undefined, ...mapDateWindow($mapSettings) }),
  );
  $effect(() => {
    const query = JSON.parse(statisticsKey) as Parameters<typeof getMapStatistics>[0];
    if (scoped || mode === 'still') {
      statistics = undefined;
      return;
    }
    let stale = false;
    getMapStatistics(query)
      .then((result) => {
        if (!stale) {
          statistics = result;
          statisticsFailed = false;
        }
      })
      .catch(() => {
        // the counts are a hint beside the switches; the markers still load without them
        if (!stale) {
          statistics = undefined;
          statisticsFailed = true;
        }
      });
    return () => {
      stale = true;
    };
  });

  const placeOf = markerPlace;

  type PointProperties = {
    id: string;
    place: string;
    name: string;
    line: string;
    video: boolean;
    count: number;
    videos: number;
    /** 2.0: the way the camera faced, in degrees from north. */
    direction?: number;
    /** 2.0: metres above sea level, put into words only on the card. */
    altitude?: number;
  };
  /**
   * FL-2309: each point's id is its feature id. MapLibre reads a source's features tile by tile, so a
   * point near a tile's edge, or in a tile still drawn from the zoom before, comes back more than
   * once; svelte-maplibre draws one marker per feature id and gives a feature with none a new id each
   * time, which drew those photos twice. MapLibre's own bubbles keep their `cluster_id`.
   */
  const FEATURE_ID = 'id';
  const drawn = $derived(
    look2?.gone?.size ? points.filter(({ id, marker }) => !marker || !look2.gone!.has(id)) : points,
  );
  const features = $derived({
    type: 'FeatureCollection' as const,
    features: drawn.map((point): Feature<Point, PointProperties> => {
      const detail = point.marker && markerDetail(point.marker);
      return {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [point.lon, point.lat] },
        properties: {
          id: point.id,
          place: point.place,
          name: detail?.name ?? '',
          line: detail ? markerCardLine(detail) : '',
          video: detail?.video ?? false,
          count: point.count,
          videos: point.videos,
          ...(look2 && typeof point.marker?.altitude === 'number' && { altitude: point.marker.altitude }),
          ...(look2 && typeof point.marker?.imageDirection === 'number' && { direction: point.marker.imageDirection }),
        },
      };
    }),
  });
  const singleLine = ({ properties }: Feature) =>
    [
      properties?.line as string,
      typeof properties?.altitude === 'number' &&
        altitudeWords(properties.altitude, $locale === 'default' ? undefined : $locale),
    ]
      .filter(Boolean)
      .join(' · ');
  /** One bubble's identity: MapLibre's cluster, or (FL-1214) the server's cell by its preview item. */
  const bubbleKey = (feature: Feature | undefined) =>
    (feature?.properties?.cluster_id as number | undefined) ?? (feature?.properties?.id as string | undefined);

  const retryTiles = () => {
    tilesFailed = false;
    applyStyle(styleUrl);
  };

  /* ------------------------------------------------------------------ */
  /* Viewport                                                            */
  /* ------------------------------------------------------------------ */
  const extent = () => {
    if (locatedBounds) {
      const { west, south, east, north } = locatedBounds;
      return new LngLatBounds([west, south], [east, north]);
    }
    const bounds = new LngLatBounds();
    for (const point of points) {
      bounds.extend([point.lon, point.lat]);
    }
    return bounds;
  };

  const updateInView = () => {
    if (!map) {
      return;
    }
    const area = toMapArea(map.getBounds());
    inViewPoints = points.filter(({ lon, lat }) => isInMapArea(area, lon, lat));
    listShown = LIST_PAGE;
    listAbort?.abort();
    listAbort = undefined;
    // FL-1214: with a grouped cell in view, or one reaching into it from outside, the rows are read
    // from the server a page at a time. The counts take a cell by its centre, so at the edges of the
    // view they are an estimate within one cell.
    const items =
      inViewPoints.every((point) => point.marker) &&
      points.every(
        (point) => !(point.extent && !isInMapArea(area, point.lon, point.lat) && mapAreasMeet(area, point.extent)),
      );
    listArea = items ? undefined : area;
    listOffset = 0;
    inView = items ? inViewPoints.map((point) => point.marker!) : [];
    zoom = map.getZoom();
    layoutPins();
    followView();
  };

  /** Room past an overlay's edge for a bubble, or a landmark pin standing above its photos. */
  const FIT_CLEARANCE = 64;
  /**
   * Clear of the floating overlays: the in-view chip and legend (top, bottom) and the tools, a column
   * on the right (72px) or, on a phone, a bar above the legend (DISCOVERY-P2, about 140px from the foot).
   * FL-2314: on a phone the search box and the in-view chip run across the whole top of the map, so the
   * fit starts below where they end.
   */
  const fitPadding = () => {
    if (mode === 'still') {
      return { top: 80, bottom: 56, left: 64, right: 64 };
    }
    if (!phone.current) {
      return { top: FIT_CLEARANCE, bottom: 64, left: 48, right: 120 };
    }
    const covered =
      stage && topOverlay ? topOverlay.getBoundingClientRect().bottom - stage.getBoundingClientRect().top : 0;
    return { top: Math.round(Math.max(0, covered) + FIT_CLEARANCE), bottom: 156, left: 32, right: 32 };
  };

  const fitAll = (announce = true) => {
    if (!map || located === 0) {
      return;
    }
    map.fitBounds(extent(), {
      padding: fitPadding(),
      maxZoom: 15,
      animate: announce,
    });
    changed = false;
    if (announce) {
      status = $t('frameleaf_map_status_reset');
    }
  };

  /* What a 2.0 page asks of the map (FL-2489); kept until there is a map to do it. */
  let target = $state.raw<MapTarget>();
  /** Deliberately not $state: whether the map has come to rest. Before that it goes somewhere at once, for its own
   * first view and its first size would stop a flight. */
  let rested = false;
  let asked = $state.raw<{ name: [number, number] } | { change: (typeof namedPlaces.places)[number] }>();
  /** Shows a place, an area or a trip's stop. */
  export const show = (next: MapTarget) => {
    fitted = true;
    target = next;
  };
  /** Reads the items again; those here stay until the answer. */
  export const refresh = () => (attempt += 1);
  /** Starts naming a place at this spot. */
  export const nameAt = (latitude: number, longitude: number) => (asked = { name: [latitude, longitude] });
  /** Opens one of the person's places to move its pin, rename or resize it. */
  export const changeAt = (place: (typeof namedPlaces.places)[number]) => (asked = { change: place });
  $effect(() => {
    if (!map || !target) {
      return;
    }
    const instance = map;
    const next = target;
    const animate = mode !== 'still' && rested;
    // svelte-maplibre may still be easing the new map to its own first view.
    queueMicrotask(() => {
      if ('bounds' in next) {
        const { west, south, east, north } = next.bounds;
        instance.fitBounds([west, south, east, north], {
          padding: fitPadding(),
          maxZoom: 13,
          animate,
        });
      } else {
        const view = { center: [next.longitude, next.latitude] as [number, number], zoom: next.zoom };
        if (animate) {
          instance.flyTo(view);
        } else {
          instance.jumpTo(view);
        }
      }
    });
    target = undefined;
    changed = false;
  });
  $effect(() => {
    if (!map || !asked) {
      return;
    }
    const next = asked;
    asked = undefined;
    untrack(() => ('name' in next ? nameHere(...next.name) : changePlace(next.change)));
  });

  // Fit once the first markers arrive, unless a link asked for a particular place.
  $effect(() => {
    if (!map || !loaded || fitted) {
      return;
    }
    fitted = true;
    if (scoped || !focusedByLink) {
      fitAll(false);
    }
    updateInView();
  });

  // New markers (a settings change, or the next view of a large library) re-count what is in view
  // without moving the map.
  $effect(() => {
    void points;
    untrack(updateInView);
  });

  // Keeps the markers when the style is set again: a theme change or Try again (svelte-maplibre#146).
  const applyStyle = (url: string) => {
    map?.setStyle(url, {
      transformStyle: (previous, next) => {
        if (!previous) {
          return next;
        }
        const sources = next.sources;
        for (const [key, value] of Object.entries(previous.sources || {})) {
          if (key.startsWith('geojson')) {
            sources[key] = value;
          }
        }
        // …and the invisible layers svelte-maplibre reads the bubbles through, as the stock map does
        // (shared-components/map/Map.svelte): a markers source left with no layer drops its tiles, and
        // the bubbles are gone until the obstacle layer has brought the tiles back.
        const markerLayers = previous.layers.filter((layer) => layer.type === 'fill' && layer.source === 'geojson');
        return { ...next, sources, layers: [...next.layers, ...markerLayers] };
      },
    });
  };
  $effect(() => applyStyle(styleUrl));

  const zoomBy = (delta: number) => {
    if (!map) {
      return;
    }
    map.zoomTo(Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, map.getZoom() + delta)));
    changed = true;
  };

  /** Near the map's top edge the hover card has no room above its bubble: it goes below. */
  const cardBelow = (feature: Feature) =>
    (map?.project((feature.geometry as Point).coordinates as [number, number]).y ?? CARD_ROOM) < CARD_ROOM;

  const openCluster = async (feature: Feature) => {
    if (!map) {
      return;
    }
    const clusterId = feature.properties?.cluster_id as number | undefined;
    const count = bubbleCount(feature.properties);
    const [lng, lat] = (feature.geometry as Point).coordinates;
    // FL-1214: a cell the server grouped splits up as the map zooms in and the view is asked for again;
    // at the closest zoom its items are in the list instead
    if (clusterId === undefined && map.getZoom() >= MAX_ZOOM) {
      map.easeTo({ center: [lng, lat] });
      patchSettings({ showAssetPanel: true });
      return;
    }
    const expansion =
      clusterId === undefined
        ? map.getZoom() + 2
        : // The bubble can regroup under the click, and then its id is gone: zoom in anyway.
          await (map.getSource('geojson') as GeoJSONSource).getClusterExpansionZoom(clusterId).catch(() => 0);
    map.easeTo({ center: [lng, lat], zoom: Math.min(MAX_ZOOM, Math.max(expansion, map.getZoom() + 2)) });
    changed = true;
    status = $t('frameleaf_map_status_zoomed', { values: { count } });
  };

  const locate = (marker: MapMarkerResponseDto) => {
    map?.easeTo({ center: [marker.lon, marker.lat], zoom: Math.max(map.getZoom(), 12) });
    changed = true;
    status = $t('frameleaf_map_status_centred', { values: { place: placeOf(marker) || $t('frameleaf_map_item') } });
  };

  /* ------------------------------------------------------------------ */
  /* Search box (FL-1027)                                                */
  /* ------------------------------------------------------------------ */
  // Named places are their owner's alone: no box on a shared link, nor on an album's map (FL-1019).
  // Nor in 2.0, where the top bar's box finds places while the map is open (FL-2499).
  const showSearch = $derived(mode === 'page' && !scoped && !authManager.isSharedLink && !look2);
  let stageWidth = $state(0);
  /** Too narrow for "Search this area" beside the box: it goes in the column under it. */
  const searchAreaInColumn = $derived(showSearch && stageWidth < SEARCH_AREA_BESIDE_BOX_PX);
  /** Only when every item is on the map and no filter is hiding some is a count (or a zero) true. */
  const countItemsIn = $derived(
    complete && !narrowed
      ? (area: MapArea) =>
          points.filter(({ lon, lat }) => isInMapArea(area, lon, lat)).reduce((sum, point) => sum + point.count, 0)
      : undefined,
  );
  const flyToResult = (row: MapSearchRow) => {
    map?.flyTo({ center: [row.longitude, row.latitude], zoom: row.zoom });
    changed = false;
    status = $t('frameleaf_map_status_centred', { values: { place: row.name } });
  };

  const searchArea = () => {
    if (!map) {
      return;
    }
    changed = false;
    status = $t('frameleaf_map_status_searching', { values: { count: inViewCount } });
    onSearchArea?.(toMapArea(map.getBounds()));
  };

  const onKeydown = (event: KeyboardEvent) => {
    if (draft && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeDraft();
      return;
    }
    if (settingsOpen && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      settingsOpen = false;
      focusGear();
      return;
    }
    const target = event.target as HTMLElement | null;
    // FL-2313: svelte-maplibre's markers are `role="button"` but answer only Space. Enter opens a photo,
    // a bubble or a landmark pin too, as it does on any button.
    if (
      event.key === 'Enter' &&
      target?.classList.contains('maplibregl-marker') &&
      target.getAttribute('role') === 'button'
    ) {
      event.preventDefault();
      target.click();
      return;
    }
    if (target?.classList.contains('maplibregl-canvas') && (event.key === 'Home' || event.key === '0')) {
      event.preventDefault();
      fitAll();
    }
  };

  const toggleSettings = async () => {
    settingsOpen = !settingsOpen;
    if (settingsOpen) {
      await tick();
      settingsSheet?.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]')?.focus();
    }
  };

  const coordinatesOf = (feature: Feature) => {
    const [lng, lat] = (feature.geometry as Point).coordinates;
    return `${lat.toFixed(3)}, ${lng.toFixed(3)}`;
  };
</script>

<svelte:window
  ononline={() => {
    offline = false;
    if (tilesFailed) {
      retryTiles();
    }
  }}
  onoffline={() => (offline = true)}
/>

{#snippet searchAreaButton()}
  <Button variant="primary" onclick={searchArea}>
    <Icon icon={look2 ? mdiImageMultipleOutline : mdiMagnify} size="18" />
    {look2
      ? $t('frameleaf_places_show_items', { values: { count: inViewCount } })
      : $t('frameleaf_map_search_this_area')}
  </Button>
{/snippet}

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="fl-map"
  class:with-list={listOpen}
  class:naming={!!draft}
  class:has-search={showSearch}
  class:fl2-map={!!look2}
  data-mode={look2?.mode}
  onkeydown={onKeydown}
>
  <div
    bind:this={stage}
    bind:clientWidth={stageWidth}
    class="stage"
    role="region"
    aria-label={$t('frameleaf_map_region', { values: { title, count: inViewCount } })}
    aria-describedby="fl-map-help"
  >
    <MapLibre
      style=""
      hash={!scoped && mode === 'page'}
      class="fl-map-canvas"
      attributionControl={false}
      diffStyleUpdates={true}
      minZoom={mode === 'still' ? 0 : MIN_ZOOM}
      maxZoom={MAX_ZOOM}
      onerror={(event) => {
        // FL-193: attached here, not inside onload, so a style or tile fetch that fails before the
        // map's first "load" (offline at startup, or the tile server unreachable) still shows the
        // offline state instead of leaving the map blank. onload only fires once the style has
        // loaded, so an error handler registered there would never see a startup failure.
        const failed = (event as { sourceId?: string }).sourceId;
        if (failed !== 'geojson' && failed !== BUBBLE_NAME_LAYER) {
          tilesFailed = true;
        }
      }}
      onmoveend={(event: { originalEvent?: unknown }) => {
        // FL-51: attached with the map, not in onload, so with an unreachable style (no "load") the
        // In view list the offline card points to still follows the view.
        if (event.originalEvent) {
          changed = true;
          look2?.onMoved?.();
        }
        updateInView();
      }}
      onload={(instance: Map) => {
        // MapView.jsx:230-240: place names start past their dot and clear of the bubbles, on every style.
        // MapLibre fires both events from inside a frame, after it has evaluated the layers and before
        // it draws them, and a layer added there is drawn with no layout: the renderer throws. A theme
        // change does just that (it drops the obstacle layer from a source that keeps its tiles), so
        // the style is only changed once the frame is over.
        const layoutLabels = () => queueMicrotask(() => applyClusterLabelLayout(instance, 'geojson', bubbleScale));
        instance.on('styledata', layoutLabels);
        instance.on('sourcedata', (event: { sourceId?: string }) => {
          if (event.sourceId !== 'geojson') {
            return;
          }
          layoutLabels();
        });
        // The bubbles have settled for this view: the pins keep clear of where they are now.
        instance.on('idle', layoutPins);
        instance.on('idle', () => (rested = true));
        if (look2) {
          // As it starts too, not only as it ends: a trip on its way to the next stop would take the map back.
          for (const event of ['dragstart', 'wheel'] as const) {
            instance.on(event, () => look2.onMoved?.());
          }
        }
        // The markers source goes on at "style.load", so on a first load both events are over before
        // "load" attaches the listeners above, and nothing would lay the labels out until the view
        // crossed a zoom level. "load" itself is fired after the frame has been drawn.
        layoutLabels();
        // …and a place hidden under a bubble is named at the bubble's edge, once the map is at rest.
        // While it moves, a name goes as soon as its bubble regroups.
        instance.on('idle', () => updateBubbleNames(instance, 'geojson', true, bubbleScale));
        instance.on('move', () => queueMicrotask(() => updateBubbleNames(instance, 'geojson', false, bubbleScale)));
      }}
      bind:map
    >
      <AttributionControl compact position="bottom-right" />
      <GeoJSON
        data={features}
        id="geojson"
        promoteId={FEATURE_ID}
        cluster={{
          radius: look2 ? PHOTO_CLUSTER_DISTANCE : MAP_CLUSTER_DISTANCE,
          maxZoom: 17,
          properties: look2 ? PHOTO_CLUSTER_PROPERTIES : CLUSTER_PROPERTIES,
        }}
      >
        <MarkerLayer
          filter={BUBBLE_FILTER}
          asButton
          bind:hovered={hoveredCluster}
          onclick={(event) => void openCluster(event.feature)}
        >
          {#snippet children({ feature })}
            {@const count = bubbleCount(feature.properties)}
            <span
              class="cluster"
              style:--fl-cluster-size="{clusterRadius(count) * 2 * bubbleScale}px"
              role="img"
              aria-label={$t('frameleaf_map_cluster_label', { values: { count } })}
            >
              {#if look2}
                {@const cover = (feature.properties?.cover ?? feature.properties?.id) as string}
                {#if !look2.gone?.has(cover)}
                  <img
                    class="fl2-map-photo"
                    src={getAssetMediaUrl({ id: cover, size: AssetMediaSize.Thumbnail })}
                    alt=""
                    loading="lazy"
                  />
                {/if}
                <b class="fl2-map-count">{count.toLocaleString($locale)}</b>
              {:else}
                {count.toLocaleString($locale)}
              {/if}
              {#if bubbleKey(hoveredCluster) === bubbleKey(feature)}
                {@const preview = clusterPreview?.cluster === bubbleKey(feature) ? clusterPreview : undefined}
                <span class="card" class:below={cardBelow(feature)} aria-hidden="true">
                  {#if preview}
                    <img src={getAssetMediaUrl({ id: preview.id, size: AssetMediaSize.Thumbnail })} alt="" />
                  {:else}
                    <span class="card-empty"><Icon icon={mdiImageOutline} size="20" /></span>
                  {/if}
                  <span class="card-copy">
                    <strong>{$t('frameleaf_map_items', { values: { count } })}</strong>
                    <small>{preview?.place || coordinatesOf(feature)}</small>
                  </span>
                </span>
              {/if}
            </span>
          {/snippet}
        </MarkerLayer>
        <MarkerLayer
          filter={SINGLE_FILTER}
          asButton
          bind:hovered={hoveredSingle}
          onclick={(event) => openFromMap(event.feature.properties?.id as string)}
        >
          {#snippet children({ feature })}
            {@const id = feature.properties?.id as string}
            {@const place = feature.properties?.place as string}
            {@const name = (feature.properties?.name as string) || $t('frameleaf_map_item')}
            <!-- MapView.jsx:582-584, 626-628, 634-658: "Open name, place", a video dot, and the hover
                 card with the file name over the capture day and place. -->
            <span class="single">
              {#if zoom >= FACING_ZOOM && feature.properties?.direction !== undefined}
                <!-- 2.0: the way the camera faced, a wedge from the photo -->
                <svg class="fl2-map-facing" viewBox="-72 -72 144 144" aria-hidden="true">
                  <path d="M0 0 L-24 -66 A 70 70 0 0 1 24 -66 Z" transform="rotate({feature.properties.direction})" />
                </svg>
              {/if}
              <img
                src={getAssetMediaUrl({ id, size: AssetMediaSize.Thumbnail })}
                alt={place
                  ? $t('frameleaf_map_open_named_at', { values: { name, place } })
                  : $t('frameleaf_map_open_named', { values: { name } })}
              />
              {#if feature.properties?.video}
                <span class="video-dot" aria-hidden="true"></span>
              {/if}
              {#if hoveredSingle?.properties?.id === id}
                <span class="card" class:below={cardBelow(feature)} aria-hidden="true">
                  <img src={getAssetMediaUrl({ id, size: AssetMediaSize.Thumbnail })} alt="" />
                  <span class="card-copy">
                    <strong>{name}</strong>
                    <small>{singleLine(feature) || coordinatesOf(feature)}</small>
                  </span>
                </span>
              {/if}
            </span>
          {/snippet}
        </MarkerLayer>
      </GeoJSON>
      <!-- FL-355, MapView.jsx `landmarkPins`: a pin above the photos taken at a landmark; it opens them. -->
      {#each pins as pin (pin.place.id)}
        {@const landmark = pin.place}
        <Marker
          lngLat={[landmark.longitude, landmark.latitude]}
          anchor="bottom"
          offset={[0, -30 * bubbleScale]}
          zIndex={4}
          asButton
          onclick={() => (look2?.onLandmark ? look2.onLandmark(landmark) : void goto(landmarkHref(landmark.id)))}
        >
          <span
            class="lm-pin"
            class:branded={pin.branded}
            class:compact={pin.compact}
            class:side={pin.side}
            role="img"
            aria-label={$t('frameleaf_landmarks_card_label', {
              values: {
                name: landmark.name,
                kind: $t(landmarkKind(landmark.kind).labelKey),
                count: landmark.assetCount,
              },
            })}
          >
            <LandmarkBadge {landmark} size={pin.branded ? PIN_BRAND_PX : PIN_ICON_PX} brand={pin.branded} />
            {#if !pin.compact}{landmark.name}{/if}
          </span>
        </Marker>
      {/each}
      {#if map && look2?.layers}{@render look2.layers(map)}{/if}
      <!-- FL-1019: the person's places, soft circles with their names. Only the name takes the pointer, so
           photos under a circle stay clickable; a click on the circle itself is read by the map. -->
      {#each yourPlaces as place (place.id)}
        <Marker lngLat={[place.longitude, place.latitude]} anchor="center" zIndex={1}>
          <span
            class="np-anchor"
            style:--np-base="{circleBasePx(place.latitude, place.radiusMeters)}px"
            style:--np-min="{MIN_CIRCLE_RADIUS_PX}px"
          >
            <span class="np-circle" aria-hidden="true"></span>
            <button
              type="button"
              class="np-name"
              aria-label={$t('frameleaf_named_places_change_named', { values: { name: place.name } })}
              onclick={(event) => {
                event.stopPropagation();
                changePlace(place);
              }}
            >
              {place.name}
            </button>
          </span>
        </Marker>
      {/each}
      {#if draft}
        <Marker
          lngLat={[draft.longitude, draft.latitude]}
          anchor="center"
          zIndex={5}
          draggable
          ondragend={({ lngLat }) => {
            if (draft) {
              const [longitude, latitude] = lngLat as [number, number];
              draft.latitude = latitude;
              draft.longitude = longitude;
            }
          }}
        >
          <span
            class="np-anchor"
            style:--np-base="{circleBasePx(draft.latitude, draft.radius)}px"
            style:--np-min="{MIN_CIRCLE_RADIUS_PX}px"
          >
            <span class="np-circle draft" aria-hidden="true"></span>
            <button type="button" class="np-pin" aria-label={$t('frameleaf_named_places_pin')} onkeydown={nudgePin}>
              <svg viewBox="0 0 28 36" width="28" height="36" aria-hidden="true">
                <path
                  d="M14 1C7 1 1.500 6.500 1.500 13.500 1.500 23 14 35 14 35s12.500-12 12.500-21.500C26.500 6.500 21 1 14 1Z"
                />
                <circle cx="14" cy="13.500" r="4.500" />
              </svg>
            </button>
            {#if draft.name.trim()}<span class="np-name draft">{draft.name.trim()}</span>{/if}
          </span>
        </Marker>
      {/if}
    </MapLibre>

    <p id="fl-map-help" class="sr-only">{$t('frameleaf_map_help')}</p>

    <div bind:this={topOverlay} class="overlay top-left" class:with-search={showSearch}>
      {@render look2?.controls?.()}
      {#if showSearch}
        <MapSearch
          places={namedPlaces.places}
          {landmarks}
          countIn={countItemsIn}
          onFly={flyToResult}
          onShowPhotos={(area) => onSearchArea?.(area)}
          onNameNew={() => {
            if (!draft) {
              nameAtCentre();
            }
          }}
        />
      {/if}
      {#if loaded}
        <span class="chip">
          <Icon icon={mdiMapMarkerMultipleOutline} size="16" />
          {$t('frameleaf_map_in_view', { values: { count: inViewCount } })}
          {#if !look2}
            <small>· {$t('frameleaf_map_located', { values: { count: located.toLocaleString($locale) } })}</small>
          {/if}
        </span>
      {:else if !loadFailed}
        <!-- No counts until there is an answer: "0 in view" would read as an empty map. -->
        <span class="chip finding" role="status">
          <Icon icon={mdiMapMarkerMultipleOutline} size="16" />
          {$t('frameleaf_map_finding')}
        </span>
      {/if}
      {#if changed && onSearchArea && searchAreaInColumn}
        {@render searchAreaButton()}
      {/if}
    </div>

    {#if changed && onSearchArea && !searchAreaInColumn}
      <div class="overlay top-center">
        {@render searchAreaButton()}
      </div>
    {/if}

    <div class="overlay tools" role="toolbar" aria-label={$t('frameleaf_map_tools')}>
      <IconButton label={$t('frameleaf_map_zoom_in')} disabled={zoom >= MAX_ZOOM} onclick={() => zoomBy(0.5)}>
        <Icon icon={mdiPlus} size="20" />
      </IconButton>
      <IconButton label={$t('frameleaf_map_zoom_out')} disabled={zoom <= MIN_ZOOM} onclick={() => zoomBy(-0.5)}>
        <Icon icon={mdiMinus} size="20" />
      </IconButton>
      <IconButton label={$t('frameleaf_map_show_all')} onclick={() => fitAll()}>
        <Icon icon={mdiArrowExpandAll} size="20" />
      </IconButton>
      {#if mode === 'page'}
        <IconButton
          label={listOpen ? $t('frameleaf_map_hide_list') : $t('frameleaf_map_show_list')}
          pressed={listOpen}
          onclick={() => patchSettings({ showAssetPanel: !listOpen })}
        >
          <Icon icon={mdiViewListOutline} size="20" />
        </IconButton>
      {/if}
      {#if !scoped}
        <span bind:this={nameButton} class="gear">
          <IconButton
            label={$t('frameleaf_named_places_name_this')}
            pressed={!!draft && !draft.id}
            onclick={nameAtCentre}
          >
            <Icon icon={mdiMapMarkerPlusOutline} size="20" />
          </IconButton>
        </span>
      {/if}
      <span bind:this={gear} class="gear">
        <IconButton label={$t('frameleaf_map_settings')} pressed={settingsOpen} onclick={() => void toggleSettings()}>
          <Icon icon={mdiCogOutline} size="20" />
        </IconButton>
      </span>
    </div>

    {#if look2}
      <!-- 2.0: a bubble is a photo with its count on it, so there is nothing for a legend to explain. -->
      {@render look2.card?.()}
    {:else}
      <div class="overlay legend" role="group" aria-label={$t('frameleaf_map_legend')}>
        <span><i class="dot small"></i> 1</span>
        <span><i class="dot"></i> 2–9</span>
        <span><i class="dot large"></i> 10+</span>
        <span class="legend-counts">
          {$t('frameleaf_map_legend_counts', { values: { photos: counts.photos, videos: counts.videos } })}
        </span>
      </div>
    {/if}

    {#if tilesFailed || offline}
      <!-- FL-51: the tile source cannot be reached; the prototype's empty-state card, with the list
           as the way to the located items. -->
      <div class="offline" role="status">
        <Icon icon={mdiMapMarkerOffOutline} size="24" />
        <strong>{offline ? $t('frameleaf_map_offline_title') : $t('frameleaf_map_tiles_failed_title')}</strong>
        <p>{$t('frameleaf_map_tiles_failed_help')}</p>
        <div class="offline-actions">
          {#if !listOpen && mode === 'page'}
            <Button onclick={() => patchSettings({ showAssetPanel: true })}>{$t('frameleaf_map_show_list')}</Button>
          {/if}
          {#if !offline}
            <Button onclick={retryTiles}>{$t('frameleaf_map_try_again')}</Button>
          {/if}
        </div>
      </div>
    {/if}

    {#if loadFailed}
      <!-- The legend, tools and list stay; only the located items say they could not load. -->
      <div class="load-failed">
        <InlineError
          compact
          title={$t('frameleaf_map_load_failed_title')}
          message={$t('frameleaf_map_load_failed_help')}
          retryLabel={$t('frameleaf_map_try_again')}
          onRetry={retryMarkers}
        />
      </div>
    {/if}

    {#if settingsOpen}
      <div class="settings" role="dialog" aria-label={$t('frameleaf_map_settings')} bind:this={settingsSheet}>
        <header>
          <strong>{$t('frameleaf_map_settings')}</strong>
          <IconButton
            label={$t('frameleaf_map_close_settings')}
            onclick={() => {
              settingsOpen = false;
              focusGear();
            }}
          >
            <Icon icon={mdiClose} size="18" />
          </IconButton>
        </header>
        <fieldset>
          <legend>{$t('frameleaf_map_date_range')}</legend>
          <div class="presets" role="radiogroup" use:rovingFocus aria-label={$t('frameleaf_map_date_range')}>
            {#each MAP_DATE_PRESETS as preset (preset)}
              <button
                type="button"
                role="radio"
                aria-checked={$mapSettings.datePreset === preset}
                class:on={$mapSettings.datePreset === preset}
                onclick={() => patchSettings({ datePreset: preset })}
              >
                {presetLabels[preset]}
              </button>
            {/each}
          </div>
          {#if $mapSettings.datePreset === 'custom'}
            <div class="dates">
              <label>
                {$t('frameleaf_map_from')}
                <input
                  type="date"
                  value={$mapSettings.dateAfter}
                  max={$mapSettings.dateBefore || undefined}
                  onchange={(event) => patchSettings({ dateAfter: event.currentTarget.value })}
                />
              </label>
              <label>
                {$t('frameleaf_map_to')}
                <input
                  type="date"
                  value={$mapSettings.dateBefore}
                  min={$mapSettings.dateAfter || undefined}
                  onchange={(event) => patchSettings({ dateBefore: event.currentTarget.value })}
                />
              </label>
            </div>
          {/if}
        </fieldset>
        {#if look2 && !scoped}
          <fieldset>
            <legend>{$t('frameleaf_albums_show')}</legend>
            {#each look2Switches as { key, label } (key)}
              {@const on = $mapSettings[key] !== true}
              <button
                type="button"
                role="switch"
                class="switch"
                class:on
                aria-checked={on}
                onclick={() => patchSettings({ [key]: on })}
              >
                <span class="track" aria-hidden="true"></span>
                <span>{label}</span>
              </button>
            {/each}
          </fieldset>
        {/if}
        <fieldset>
          <legend>{$t('frameleaf_map_include')}</legend>
          {#each switches as option (option.key)}
            {@const count = option.key === 'includeArchived' ? statistics?.archived : undefined}
            <button
              type="button"
              role="switch"
              class="switch"
              class:on={$mapSettings[option.key]}
              aria-checked={$mapSettings[option.key]}
              onclick={() => patchSettings({ [option.key]: !$mapSettings[option.key] })}
            >
              <span class="track" aria-hidden="true"></span>
              <span
                >{option.label}{#if count !== undefined}&nbsp;<small>{count.toLocaleString($locale)}</small>{/if}</span
              >
            </button>
          {/each}
        </fieldset>
        <dl class="counts">
          <div>
            <dt>{$t('frameleaf_map_count_located')}</dt>
            <dd>{located.toLocaleString($locale)}</dd>
          </div>
          <div>
            <dt>{$t('frameleaf_map_count_in_view')}</dt>
            <dd>{inViewCount.toLocaleString($locale)}</dd>
          </div>
          {#if look2}
            <!-- What the classic legend says beside the bubbles. -->
            <div>
              <dt>{$t('photos')}</dt>
              <dd>{counts.photos.toLocaleString($locale)}</dd>
            </div>
            <div>
              <dt>{$t('videos')}</dt>
              <dd>{counts.videos.toLocaleString($locale)}</dd>
            </div>
          {/if}
          {#if statistics}
            <div>
              <dt>{$t('frameleaf_map_count_unlocated')}</dt>
              <dd>{statistics.unlocated.toLocaleString($locale)}</dd>
            </div>
          {/if}
        </dl>
      </div>
    {/if}

    {#if draft}
      <div
        bind:this={draftPanel}
        class="np-panel"
        role="dialog"
        aria-label={draft.id ? $t('frameleaf_named_places_change_title') : $t('frameleaf_named_places_name_this')}
      >
        <header>
          <strong>
            {draft.id ? $t('frameleaf_named_places_change_title') : $t('frameleaf_named_places_name_this')}
          </strong>
          <IconButton label={$t('close')} onclick={closeDraft}>
            <Icon icon={mdiClose} size="18" />
          </IconButton>
        </header>
        <p class="np-lead">{$t('frameleaf_named_places_map_lead')}</p>
        <form onsubmit={(event) => void saveDraft(event)}>
          <NamedPlaceFields bind:name={draft.name} bind:radius={draft.radius} inside={draftInside} error={draftError} />
          <div class="np-actions">
            <Button onclick={closeDraft}>{$t('cancel')}</Button>
            <Button type="submit" variant="primary" disabled={!draft.name.trim() || draftSaving}>
              {draft.id ? $t('frameleaf_named_places_save_changes') : $t('frameleaf_named_places_save')}
            </Button>
          </div>
        </form>
      </div>
    {/if}

    <output class="sr-only" aria-live="polite">{status}</output>
  </div>

  {#if listOpen}
    <aside class="list" aria-label={$t('frameleaf_map_items_in_view')}>
      <header>
        <strong>{$t('frameleaf_map_count_in_view')}</strong>
        <small>{$t('frameleaf_map_items', { values: { count: inViewCount } })}</small>
        <IconButton label={$t('frameleaf_map_hide_list')} onclick={() => patchSettings({ showAssetPanel: false })}>
          <Icon icon={mdiClose} size="18" />
        </IconButton>
      </header>
      {#if inViewCount > 0}
        <ul>
          {#each listRows as marker (marker.id)}
            {@const detail = markerDetail(marker)}
            {@const place = detail.name ?? (detail.place || $t('frameleaf_map_item'))}
            {@const line = markerRowLine(detail, $t('frameleaf_map_video'))}
            <li>
              <!-- MapView.jsx:806-829: the file name over "day · city · Video", and "Centre map on name". -->
              <button
                type="button"
                class="row"
                onclick={() =>
                  openItem(
                    marker.id,
                    inView.map(({ id }) => id),
                    listOffset,
                  )}
              >
                <img src={getAssetMediaUrl({ id: marker.id, size: AssetMediaSize.Thumbnail })} alt="" loading="lazy" />
                <span>
                  <strong>{place}</strong>
                  <small>{line || `${marker.lat.toFixed(3)}, ${marker.lon.toFixed(3)}`}</small>
                </span>
              </button>
              <button
                type="button"
                class="locate"
                aria-label={$t('frameleaf_map_centre_on', { values: { place } })}
                title={$t('frameleaf_map_centre')}
                onclick={() => locate(marker)}
              >
                <Icon icon={mdiCrosshairsGps} size="16" />
              </button>
            </li>
          {/each}
          {#if listShown < inViewCount}
            <li class="list-more" aria-hidden="true" bind:this={listEnd}></li>
          {/if}
        </ul>
      {:else if loaded && !loadFailed}
        <div class="list-empty"><EmptyRow title={$t('frameleaf_map_list_empty')} /></div>
      {:else if !loadFailed}
        <div class="list-empty"><ListSkeleton rows={4} /></div>
      {/if}
    </aside>
  {/if}

  {#if loaded && !loadFailed && located === 0}
    <!-- FL-1412 (M13): a new library has no located photos yet; a narrowed map has none that match,
         and offers the way back. MapView.jsx has one card for both scopes: the sheet narrows an album too. -->
    <div class="empty">
      {#if narrowed}
        <EmptyState
          icon={mdiMapSearchOutline}
          title={$t('frameleaf_map_empty_title')}
          message={$t('frameleaf_map_empty_help')}
          action={{
            label: $t('frameleaf_map_reset_filters'),
            onClick: () => patchSettings(mapFiltersReset($mapSettings, archivedHidden, scoped)),
          }}
        />
      {:else}
        <EmptyState
          icon={mdiMapOutline}
          title={$t('frameleaf_map_none_title')}
          message={$t('frameleaf_map_none_help')}
        />
      {/if}
    </div>
  {/if}
</div>

<style>
  .fl-map {
    position: relative;
    display: flex;
    width: 100%;
    height: 100%;
    min-height: 320px;
    min-width: 0;
    overflow: hidden;
    color: var(--fl-text);
    background: var(--fl-canvas);
    font-size: var(--fl-font-size);
  }
  .stage {
    position: relative;
    flex: 1;
    min-width: 0;
    min-height: 0;
  }
  .stage :global(.fl-map-canvas) {
    width: 100%;
    height: 100%;
  }
  .overlay {
    position: absolute;
    z-index: 2;
  }
  .top-left {
    top: 12px;
    left: 12px;
  }
  /* FL-1027: the box and the count in one column, over the tools and the map's other overlays. */
  .top-left.with-search {
    z-index: 3;
    display: grid;
    justify-items: start;
    gap: var(--fl-space-2);
    width: 360px;
    max-width: calc(100% - 96px);
  }
  .top-center {
    top: 12px;
    left: 50%;
    transform: translateX(-50%);
  }
  .chip {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    min-height: 34px;
    padding: 0 var(--fl-space-3);
    border-radius: var(--fl-radius-pill);
    background: var(--fl-panel);
    box-shadow: var(--fl-shadow-1);
    font-size: var(--fl-font-small);
    font-weight: 500;
  }
  .chip small {
    color: var(--fl-muted);
    font-size: var(--fl-font-micro);
    font-weight: 400;
  }
  .tools {
    top: 12px;
    right: 12px;
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-2);
    padding: var(--fl-space-2);
    background: var(--fl-panel);
    border-radius: var(--fl-radius-card);
    box-shadow: var(--fl-shadow-1);
  }
  /*
   * The map's own credit line. Its round "i" keeps the size the map library draws it at: grown to a
   * control's height it repeats its icon under the pill and reaches over whatever sits below.
   */
  .stage :global(.maplibregl-ctrl-attrib-button) {
    min-width: 0;
    min-height: 0;
    background-repeat: no-repeat;
  }
  .gear {
    display: contents;
  }
  .legend {
    bottom: 12px;
    left: 12px;
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    min-height: 32px;
    padding: var(--fl-space-2) var(--fl-space-3);
    border-radius: var(--fl-radius-pill);
    background: var(--fl-panel);
    box-shadow: var(--fl-shadow-1);
    font-size: var(--fl-font-micro);
    color: var(--fl-muted);
  }
  .legend span {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
  }
  .dot {
    display: inline-block;
    box-sizing: border-box;
    width: 12px;
    height: 12px;
    border: 2px solid var(--fl-text);
    border-radius: 50%;
    background: var(--fl-raised);
  }
  .switch small {
    color: var(--fl-muted);
    font-variant-numeric: tabular-nums;
  }
  .legend-counts {
    padding-inline-start: var(--fl-space-3);
    border-inline-start: 1px solid var(--fl-border);
  }
  /*
   * A phone's map is too narrow for the legend and the credit line side by side: the legend sits above
   * it, without the counts (map-view.css:642-668). The tools leave the right-hand column, which hid a
   * third of the map, for a bar above the legend at the right (DISCOVERY-P2).
   */
  @media (max-width: 640px) {
    .legend {
      bottom: calc(var(--fl-space-3) + var(--fl-space-8));
    }
    .legend .legend-counts {
      display: none;
    }
    .tools {
      top: auto;
      /* The legend's foot, its 32px and 8px between them. */
      bottom: calc(var(--fl-space-3) + var(--fl-space-8) + 32px + var(--fl-space-2));
      flex-direction: row;
    }
    /* With the column gone, "Search this area" sits under the in-view chip instead of over it. */
    .top-center {
      top: calc(var(--fl-space-3) + 34px + var(--fl-space-2));
      left: var(--fl-space-3);
      transform: none;
    }
    /* FL-1027: one 16px gutter for the box, the count and the tools; the tools take the legend's place. */
    .top-left.with-search {
      top: var(--fl-space-4);
      right: var(--fl-space-4);
      left: var(--fl-space-4);
      width: auto;
      max-width: none;
    }
    .has-search .legend {
      display: none;
    }
    .has-search .tools {
      right: var(--fl-space-4);
      bottom: calc(var(--fl-space-3) + var(--fl-space-8));
    }
  }
  .video-dot {
    position: absolute;
    top: -2px;
    right: -2px;
    width: 12px;
    height: 12px;
    border: 2px solid var(--fl-panel);
    border-radius: 50%;
    background: var(--fl-accent);
  }
  .offline {
    position: absolute;
    top: 56px;
    left: 50%;
    z-index: 3;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--fl-space-2);
    width: min(320px, calc(100% - 32px));
    padding: var(--fl-space-5);
    transform: translateX(-50%);
    border-radius: var(--fl-radius-card);
    background: var(--fl-panel);
    box-shadow: var(--fl-shadow-2);
    text-align: center;
    color: var(--fl-muted);
  }
  .load-failed {
    position: absolute;
    top: 56px;
    left: 50%;
    z-index: 3;
    width: min(360px, calc(100% - 32px));
    transform: translateX(-50%);
    box-shadow: var(--fl-shadow-2);
    border-radius: var(--fl-radius-card);
  }
  .offline strong {
    color: var(--fl-text);
  }
  .offline p {
    margin: 0;
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }
  .offline-actions {
    display: flex;
    gap: var(--fl-space-2);
    margin-top: var(--fl-space-2);
  }
  .dot.small {
    width: 9px;
    height: 9px;
  }
  .dot.large {
    width: 16px;
    height: 16px;
  }

  /* Markers */
  .cluster,
  .single {
    position: relative;
    display: grid;
    place-items: center;
    border: 2px solid var(--fl-text);
    border-radius: 50%;
    box-shadow: 0 2px 6px color-mix(in srgb, var(--fl-viewer-canvas) 40%, transparent);
    color: var(--fl-text);
    transition: border-color var(--fl-motion) var(--fl-ease);
  }
  /* MapView.jsx:104-105: the bubble grows with its count up to 40 items (clusterRadius). */
  .cluster {
    width: var(--fl-cluster-size, 38px);
    height: var(--fl-cluster-size, 38px);
    background: var(--fl-raised);
    font-size: 12px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
  }
  .single {
    width: 42px;
    height: 42px;
    background: var(--fl-panel);
  }
  .single > img {
    width: 38px;
    height: 38px;
    border-radius: 50%;
    object-fit: cover;
  }
  /* A photo grows under the pointer or the keyboard focus, to be seen before it is opened. */
  .single,
  .single > img {
    transition:
      width var(--fl-motion) var(--fl-ease),
      height var(--fl-motion) var(--fl-ease),
      border-color var(--fl-motion) var(--fl-ease);
  }
  :global(.maplibregl-marker:hover) .single,
  :global(.maplibregl-marker:focus-visible) .single {
    width: 116px;
    height: 116px;
  }
  :global(.maplibregl-marker:hover) .single > img,
  :global(.maplibregl-marker:focus-visible) .single > img {
    width: 112px;
    height: 112px;
  }
  /* Over its neighbours, under a landmark pin (4); the photo under the pointer over the focused one. */
  :global(.maplibregl-marker:focus-visible):has(.single) {
    z-index: 2;
  }
  :global(.maplibregl-marker:hover):has(.single) {
    z-index: 3;
  }
  /* Landmark pins: icon and name, lifted above the photo bubble at the same spot (landmarks.css `.lm-pin`). */
  .lm-pin {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    padding: var(--fl-space-1) var(--fl-space-3) var(--fl-space-1) var(--fl-space-1);
    border-radius: 999px;
    background: rgba(244, 247, 245, 0.96);
    color: var(--fl-viewer-canvas);
    font-size: 12px;
    font-weight: 650;
    white-space: nowrap;
    box-shadow: 0 6px 18px rgba(0, 0, 0, 0.35);
    cursor: pointer;
  }
  .lm-pin::after {
    content: '';
    position: absolute;
    left: 50%;
    bottom: -5px;
    width: 10px;
    height: 10px;
    background: inherit;
    transform: translateX(-50%) rotate(45deg);
    border-radius: 2px;
  }
  .lm-pin.branded {
    padding: var(--fl-space-1) var(--fl-space-4) var(--fl-space-1) var(--fl-space-1);
    gap: var(--fl-space-3);
    font-size: 13px;
  }
  .lm-pin.compact {
    padding: var(--fl-space-1);
  }
  .lm-pin.branded.compact {
    padding: var(--fl-space-1);
  }
  /* The name runs right from the pin instead of being centred on it. */
  .lm-pin.side {
    --lm-icon: 16px;
    transform: translateX(calc(50% - var(--lm-icon)));
  }
  .lm-pin.side.branded {
    --lm-icon: 22px;
  }
  .lm-pin.side::after {
    left: var(--lm-icon);
  }
  :global(.maplibregl-marker:hover) .cluster,
  :global(.maplibregl-marker:hover) .single,
  :global(.maplibregl-marker:focus-visible) .cluster,
  :global(.maplibregl-marker:focus-visible) .single {
    border-color: var(--fl-accent);
  }
  .card {
    position: absolute;
    bottom: calc(100% + 10px);
    left: 50%;
    z-index: 3;
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    width: 180px;
    padding: var(--fl-space-2);
    transform: translateX(-50%);
    border-radius: var(--fl-radius-card);
    background: var(--fl-panel);
    box-shadow: var(--fl-shadow-2);
    color: var(--fl-text);
    text-align: start;
    pointer-events: none;
  }
  .card.below {
    top: calc(100% + 10px);
    bottom: auto;
  }
  .card img,
  .card-empty {
    display: grid;
    place-items: center;
    flex-shrink: 0;
    width: 46px;
    height: 46px;
    border-radius: var(--fl-radius-control);
    object-fit: cover;
    background: var(--fl-raised);
    color: var(--fl-muted);
  }
  .card-copy {
    min-width: 0;
  }
  .card strong,
  .card small {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .card strong {
    font-size: var(--fl-font-small);
    font-weight: 560;
  }
  .card small {
    margin-top: var(--fl-space-1);
    font-size: var(--fl-font-micro);
    font-weight: 400;
    color: var(--fl-muted);
  }

  /* Settings sheet */
  /* FL-1019, named-places.css: a circle is its size at zoom 0 times 2^zoom, never under --np-min. */
  .np-anchor {
    --np-r: max(var(--np-min), calc(var(--np-base) * var(--np-zoom-scale, 1)));
    position: relative;
    display: block;
    width: 0;
    height: 0;
  }
  .np-circle {
    position: absolute;
    top: calc(var(--np-r) * -1);
    left: calc(var(--np-r) * -1);
    width: calc(var(--np-r) * 2);
    height: calc(var(--np-r) * 2);
    border: 1.5px solid color-mix(in srgb, var(--fl-accent) 55%, transparent);
    border-radius: 50%;
    background: color-mix(in srgb, var(--fl-accent) 10%, transparent);
    pointer-events: none;
  }
  .np-circle.draft {
    border: 2px dashed var(--fl-accent);
    background: color-mix(in srgb, var(--fl-accent) 18%, transparent);
  }
  .np-name {
    position: absolute;
    /* Under the circle, but in view when a large one fills the map. */
    top: calc(min(var(--np-r), 120px) + var(--fl-space-1));
    left: 0;
    max-width: 180px;
    overflow: hidden;
    transform: translateX(-50%);
    color: var(--fl-text);
    font-size: var(--fl-font-small);
    font-weight: 600;
    text-overflow: ellipsis;
    text-shadow:
      0 0 3px var(--fl-canvas),
      0 0 3px var(--fl-canvas),
      0 0 2px var(--fl-canvas);
    white-space: nowrap;
  }
  button.np-name {
    padding: var(--fl-space-half) var(--fl-space-1);
    border-radius: var(--fl-radius-control);
    cursor: pointer;
  }
  button.np-name:hover {
    text-decoration: underline;
  }
  button.np-name:focus-visible,
  .np-pin:focus-visible {
    outline: 2px solid var(--fl-accent);
    outline-offset: 1px;
  }
  .np-name.draft {
    pointer-events: none;
  }
  .np-pin {
    position: absolute;
    top: -36px;
    left: -14px;
    width: 28px;
    height: 36px;
    padding: 0;
    border-radius: var(--fl-radius-control);
    cursor: grab;
  }
  .np-pin path {
    fill: var(--fl-accent);
    stroke: var(--fl-panel);
    stroke-width: 2;
  }
  .np-pin circle {
    fill: var(--fl-panel);
  }
  .np-panel {
    position: absolute;
    top: 12px;
    right: 80px;
    z-index: 4;
    display: grid;
    gap: var(--fl-space-3);
    width: 300px;
    max-width: calc(100% - 92px);
    max-height: calc(100% - 24px);
    overflow: auto;
    padding: var(--fl-space-3) var(--fl-space-4) var(--fl-space-4);
    border-radius: var(--fl-radius-card);
    background: var(--fl-panel);
    box-shadow: var(--fl-shadow-2);
    animation: map-sheet-in var(--fl-motion-slow) var(--fl-ease) both;
  }
  .np-panel header {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .np-panel header strong {
    font-weight: 600;
  }
  .np-lead {
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    line-height: 1.5;
  }
  .np-panel form {
    display: grid;
    gap: var(--fl-space-4);
  }
  .np-actions {
    display: flex;
    justify-content: flex-end;
    gap: var(--fl-space-2);
    padding-top: var(--fl-space-4);
    border-top: 1px solid var(--fl-border);
  }
  /* The phone sheet covers the lower map, so the tools and legend step aside (named-places.css). */
  @media (max-width: 640px) {
    .np-panel {
      top: auto;
      right: 0;
      bottom: 0;
      left: 0;
      width: auto;
      max-width: none;
      max-height: 70%;
      padding: var(--fl-space-4) var(--fl-space-4) calc(var(--fl-space-8) + var(--fl-space-8));
      border-radius: var(--fl-radius-card) var(--fl-radius-card) 0 0;
    }
    .np-lead {
      display: none;
    }
    .naming .tools,
    .naming .legend,
    .naming .top-left {
      display: none;
    }
  }
  .settings {
    position: absolute;
    top: 12px;
    /* Clear of the tool column (12px + its 60px) by 8px. */
    right: 80px;
    z-index: 4;
    width: 300px;
    max-width: calc(100% - 92px);
    max-height: calc(100% - 24px);
    overflow: auto;
    padding: var(--fl-space-4) var(--fl-space-4);
    border-radius: var(--fl-radius-card);
    background: var(--fl-panel);
    box-shadow: var(--fl-shadow-2);
  }
  /* On a phone the settings open from the bar below as a sheet across the foot (map-view.css:670-679). */
  @media (max-width: 640px) {
    .settings {
      top: auto;
      right: 0;
      bottom: 0;
      left: 0;
      width: auto;
      max-width: none;
      max-height: 70%;
      border-radius: var(--fl-radius-card) var(--fl-radius-card) 0 0;
    }
  }
  .settings header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: var(--fl-space-2);
  }
  .settings header strong {
    font-weight: 600;
  }
  .settings fieldset {
    margin: 0 0 var(--fl-space-2);
    padding: var(--fl-space-3) 0 0;
    border: 0;
    border-top: 1px solid var(--fl-border);
  }
  .settings legend {
    padding: var(--fl-space-3) 0 var(--fl-space-2);
    font-size: var(--fl-font-micro);
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--fl-muted);
  }
  .presets {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: var(--fl-space-2);
  }
  .presets button {
    min-height: 34px;
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: transparent;
    color: var(--fl-text);
    font: inherit;
    font-size: var(--fl-font-small);
    cursor: pointer;
  }
  .presets button.on {
    border-color: transparent;
    background: var(--fl-raised);
    font-weight: 560;
  }
  .dates {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: var(--fl-space-2);
    margin-top: var(--fl-space-2);
  }
  .dates label {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-2);
    font-size: var(--fl-font-micro);
    color: var(--fl-muted);
  }
  .dates input {
    min-height: 34px;
    padding: var(--fl-space-2);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-control);
    background: var(--fl-canvas);
    color: var(--fl-text);
    font-size: var(--fl-font-small);
  }
  .switch {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    width: 100%;
    min-height: 36px;
    padding: 0;
    border: 0;
    background: none;
    color: var(--fl-text);
    font: inherit;
    font-size: var(--fl-font-small);
    text-align: start;
    cursor: pointer;
  }
  .track {
    position: relative;
    flex-shrink: 0;
    width: 32px;
    height: 18px;
    border-radius: var(--fl-radius-pill);
    background: var(--fl-border);
    transition: background var(--fl-motion) var(--fl-ease);
  }
  .track::after {
    content: '';
    position: absolute;
    top: 3px;
    inset-inline-start: 3px;
    width: 12px;
    height: 12px;
    border-radius: 50%;
    background: var(--fl-text);
    transition: transform var(--fl-motion) var(--fl-ease);
  }
  .switch.on .track {
    background: var(--fl-accent);
  }
  .switch.on .track::after {
    transform: translateX(14px);
    background: var(--fl-accent-text);
  }
  :global([dir='rtl']) .switch.on .track::after {
    transform: translateX(-14px);
  }
  .counts {
    display: flex;
    gap: var(--fl-space-4);
    margin: var(--fl-space-2) 0 0;
    padding-top: var(--fl-space-3);
    border-top: 1px solid var(--fl-border);
  }
  .counts div {
    flex: 1;
  }
  .counts dt {
    font-size: var(--fl-font-micro);
    color: var(--fl-muted);
  }
  .counts dd {
    margin: var(--fl-space-1) 0 0;
    font-size: 15px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
  }

  /* In-view list */
  .list {
    display: flex;
    flex-direction: column;
    flex-shrink: 0;
    width: 300px;
    min-height: 0;
    border-inline-start: 1px solid var(--fl-border);
    background: var(--fl-panel);
  }
  .list header {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    min-height: 52px;
    padding: var(--fl-space-3) var(--fl-space-3) var(--fl-space-3) var(--fl-space-4);
    border-bottom: 1px solid var(--fl-border);
  }
  .list header strong {
    font-weight: 600;
  }
  .list header small {
    flex: 1;
    font-size: var(--fl-font-micro);
    color: var(--fl-muted);
  }
  .list ul {
    min-height: 0;
    margin: 0;
    padding: var(--fl-space-2);
    overflow: auto;
    list-style: none;
  }
  .list li {
    display: flex;
    align-items: center;
    gap: var(--fl-space-half);
  }
  .row {
    display: flex;
    flex: 1;
    align-items: center;
    gap: var(--fl-space-3);
    min-width: 0;
    padding: var(--fl-space-2);
    border: 0;
    border-radius: var(--fl-radius-control);
    background: none;
    color: inherit;
    font: inherit;
    text-align: start;
    cursor: pointer;
  }
  .row:hover {
    background: var(--fl-raised);
  }
  .row img {
    flex-shrink: 0;
    width: 48px;
    height: 48px;
    border-radius: var(--fl-radius-control);
    object-fit: cover;
    background: var(--fl-raised);
  }
  .row > span {
    min-width: 0;
  }
  .row strong,
  .row small {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .row strong {
    font-size: var(--fl-font-small);
    font-weight: 540;
  }
  .row small {
    margin-top: var(--fl-space-1);
    font-size: var(--fl-font-micro);
    color: var(--fl-muted);
    font-variant-numeric: tabular-nums;
  }
  .locate {
    display: grid;
    place-items: center;
    flex-shrink: 0;
    width: 34px;
    height: 34px;
    border: 0;
    border-radius: var(--fl-radius-control);
    background: none;
    color: var(--fl-muted);
    cursor: pointer;
  }
  .locate:hover {
    background: var(--fl-raised);
    color: var(--fl-text);
  }
  .list-empty {
    padding: var(--fl-space-4);
  }
  .empty {
    position: absolute;
    top: 50%;
    left: 50%;
    z-index: 3;
    width: min(360px, calc(100% - 32px));
    transform: translate(-50%, -50%);
    border-radius: var(--fl-radius-card);
    background: var(--fl-panel);
    box-shadow: var(--fl-shadow-2);
    /* The prototype's framed empty state (`.fl-empty-frame .fl-empty`). */
    --fl-empty-padding: 32px 20px;
  }
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
    white-space: nowrap;
    border: 0;
  }
  /*
   * Entrances (map-view.css map-card-in, map-list-in, map-sheet-in): the hover card lifts into
   * place, the list slides in from its edge, and the settings sheet rises. Under Reduce Motion each
   * is the short crossfade. The "finding" chip breathes until the located items arrive.
   */
  .card {
    animation: map-card-in var(--fl-motion) var(--fl-ease) both;
  }
  .list {
    animation: map-list-in var(--fl-motion) var(--fl-ease) both;
  }
  .settings {
    animation: map-sheet-in var(--fl-motion-slow) var(--fl-ease) both;
  }
  .chip.finding {
    animation: fl-skeleton-pulse var(--fl-duration-pulse) var(--fl-ease) infinite alternate;
  }
  @keyframes map-card-in {
    from {
      opacity: 0;
      translate: 0 var(--fl-space-1);
    }
  }
  @keyframes map-list-in {
    from {
      opacity: 0;
      translate: var(--fl-space-3) 0;
    }
  }
  @keyframes map-sheet-in {
    from {
      opacity: 0;
      translate: 0 var(--fl-space-4);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .card,
    .list,
    .settings {
      animation: fl-fade-in var(--fl-duration-reduced) var(--fl-ease) both !important;
    }
    .chip.finding {
      animation: none !important;
    }
  }
  @media (max-width: 720px) {
    .list {
      animation-name: map-sheet-in;
      animation-duration: var(--fl-motion-slow);
    }
    .fl-map.with-list {
      flex-direction: column;
    }
    .list {
      width: 100%;
      max-height: 45%;
      border-top: 1px solid var(--fl-border);
      border-inline-start: 0;
    }
  }
</style>
