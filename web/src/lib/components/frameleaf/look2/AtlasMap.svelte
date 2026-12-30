<script lang="ts" module>
  export type AtlasTrip = { id: string; title: string };
  /** The stops of the trip in the address, asked for by the page before this map's own code is here. */
  export type EarlyStops = { id: string; stops: Promise<MemoryStopResponseDto[]>; request: AbortController };
</script>

<script lang="ts">
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import IconButton from '$lib/components/frameleaf/IconButton.svelte';
  import AtlasLayers from '$lib/components/frameleaf/look2/AtlasLayers.svelte';
  import MapScreen, { type MapLook2 } from '$lib/components/frameleaf/MapScreen.svelte';
  import { daysWords, distanceWords, findAtlas, spotOf, type AtlasItem } from '$lib/frameleaf/atlas';
  import { atlas } from '$lib/frameleaf/atlas.svelte';
  import { landmarkKind } from '$lib/frameleaf/landmarks';
  import { onLibraryAccessChange } from '$lib/frameleaf/library-access';
  import '$lib/frameleaf/look2-albums.css';
  import '$lib/frameleaf/look2-atlas.css';
  import { cityRows, MAP_SEARCH_DEBOUNCE_MS, type MapSearchRow } from '$lib/frameleaf/map-search';
  import type { MapArea } from '$lib/frameleaf/map-settings';
  import { namedPlaces } from '$lib/frameleaf/named-places.svelte';
  import { pageFinder } from '$lib/frameleaf/page-finder.svelte';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { memoryManager } from '$lib/managers/memory-manager.svelte';
  import { Route } from '$lib/route';
  import { getAssetMediaUrl, memoryHeadline } from '$lib/utils';
  import { handleError } from '$lib/utils/handle-error';
  import {
    AssetMediaSize,
    getMemoryStops,
    searchPlaces,
    type AlbumResponseDto,
    type MemoryStopResponseDto,
    type UserPlaceResponseDto,
  } from '@frameleaf/sdk';
  import { Icon, toastManager } from '@frameleaf/ui';
  import { mdiClose, mdiMapMarkerOutline, mdiPause, mdiPlay, mdiSkipNext, mdiSkipPrevious } from '@mdi/js';
  import { onDestroy, onMount, untrack } from 'svelte';
  import { locale, t } from 'svelte-i18n';

  /**
   * The map of Frameleaf 2.0 (FL-2489): today's MapScreen with outlines, attractions close by, a card for the place
   * chosen, and trips played stop by stop. It is the Map tab, the working map beside the Advanced list (`side`) and
   * the picture on an Everyday page (`still`).
   */
  let {
    mode = 'page',
    title = $t('map'),
    album,
    opened,
    early,
    onOpenAsset = () => {},
    onSearchArea,
  }: {
    mode?: MapLook2['mode'];
    title?: string;
    album?: AlbumResponseDto;
    /** The place whose page is beside or around this map. */
    opened?: AtlasItem;
    early?: EarlyStops;
    onOpenAsset?: (id: string, ids?: string[], fetchMore?: () => Promise<string[]>) => void;
    onSearchArea?: (area: MapArea) => void;
  } = $props();

  /** How long a trip rests at a stop. */
  const STOP_MS = 2600;
  /** The land around a stop, and no closer than a neighborhood when all the stops lie in one city. */
  const TRIP_ZOOM = 9;
  const TRIP_CLOSEST = 14;

  let screen = $state<ReturnType<typeof MapScreen>>();
  let pickedId = $state<string>();
  const picked = $derived(atlas.find(pickedId));
  let trip = $state.raw<AtlasTrip & { stops: MemoryStopResponseDto[] }>();
  let step = $state(0);
  let playing = $state(false);
  const stop = $derived(trip?.stops[step]);
  const lang = $derived($locale ?? undefined);

  /** With the one chosen, which may be close by another place than most of your photos. */
  const nearby = $derived(
    picked?.kind === 'near' && atlas.nearby.every(({ id }) => id !== picked.id)
      ? [...atlas.nearby, picked]
      : atlas.nearby,
  );

  let tripAsked = 0;
  let tripRequest: AbortController | undefined;
  /** Also gives up a trip still on its way: whatever is chosen since comes first. */
  const closeTrip = () => {
    tripAsked++;
    tripRequest?.abort();
    trip = undefined;
    playing = false;
  };
  const look = ({ latitude, longitude, zoom }: Pick<AtlasItem, 'latitude' | 'longitude' | 'zoom'>) => {
    if (latitude !== null && longitude !== null) {
      screen?.show({ latitude, longitude, zoom });
    }
  };
  /** Goes to a place; with `card`, says what it is at the foot of the map. */
  export const showPlace = (item: Pick<AtlasItem, 'id' | 'latitude' | 'longitude' | 'zoom'>, card = true) => {
    closeTrip();
    pickedId = card ? item.id : undefined;
    look(item);
  };
  export const nameAt = (latitude: number, longitude: number) => screen?.nameAt(latitude, longitude);
  export const changeAt = (place: UserPlaceResponseDto) => screen?.changeAt(place);

  export const playTrip = async ({ id, title: name }: AtlasTrip, asked?: EarlyStops) => {
    const mine = ++tripAsked;
    tripRequest?.abort();
    // One given up meanwhile, as when the library was locked, is asked for again; so is another trip.
    const known = asked?.id === id && !asked.request.signal.aborted ? asked : undefined;
    const request = (tripRequest = known?.request ?? new AbortController());
    try {
      const stops = await (known?.stops ?? getMemoryStops({ id }, { signal: request.signal }));
      if (mine !== tripAsked) {
        return;
      }
      if (stops.length === 0) {
        toastManager.info($t('frameleaf_places_trip_no_stops', { values: { name } }));
        return;
      }
      pickedId = undefined;
      trip = { id, title: name, stops };
      goStep(0, stops.length > 1);
    } catch (error) {
      if (mine === tripAsked) {
        handleError(error, $t('frameleaf_places_trip_failed'));
      }
    }
  };
  const goStep = (next: number, play: boolean) => {
    step = next;
    playing = play;
    const at = trip?.stops[next];
    if (at) {
      look({ ...at, zoom: Math.max(TRIP_ZOOM, spotOf(trip!.stops, TRIP_CLOSEST)?.zoom ?? 0) });
    }
  };
  $effect(() => {
    if (!trip || !playing) {
      return;
    }
    const last = step === trip.stops.length - 1;
    const timer = setTimeout(() => (last ? (playing = false) : goStep(step + 1, true)), STOP_MS);
    return () => clearTimeout(timer);
  });

  onDestroy(closeTrip);

  let seen = atlas.changes;
  onMount(() => {
    if (mode === 'page') {
      void atlas.load(false).then(() => {
        const place = asked?.get('place');
        return place && atlas.seek(place).catch((error) => handleError(error, $t('frameleaf_places_failed_title')));
      });
    }
    // The stops of a trip may hold photos that have just been locked.
    return onLibraryAccessChange(
      () => {
        closeTrip();
        pickedId = undefined;
      },
      authManager.authenticated ? authManager.user.id : undefined,
    );
  });
  $effect(() => {
    if (mode === 'page' && atlas.due && !assetViewerManager.isViewing) {
      untrack(() => atlas.refresh());
    }
  });
  $effect(() => {
    if (atlas.changes > seen) {
      seen = atlas.changes;
      screen?.refresh();
    }
  });

  /* What the address asks for, once: a place, one of your places to move, or a trip to play. */
  // svelte-ignore state_referenced_locally
  let asked = mode === 'page' && !album ? page.url.searchParams : undefined;
  // svelte-ignore state_referenced_locally
  if (asked?.get('trip') !== early?.id || asked?.has('place') || asked?.has('move')) {
    // Another trip or a place was chosen while the map's code was on its way.
    early?.request.abort();
  }
  $effect(() => {
    if (!asked || !screen) {
      return;
    }
    const [place, move, tripId] = ['place', 'move', 'trip'].map((name) => asked!.get(name));
    if (place) {
      const item = atlas.find(place);
      if (item) {
        asked = undefined;
        showPlace(item);
      }
    } else if (move) {
      const mine = namedPlaces.places.find(({ id }) => id === move);
      if (mine) {
        asked = undefined;
        look({ latitude: mine.latitude, longitude: mine.longitude, zoom: 13 });
        changeAt(mine);
      }
    } else if (tripId) {
      asked = undefined;
      const memory = memoryManager.memories.find(({ id }) => id === tripId);
      void playTrip(
        { id: tripId, title: memory ? $memoryHeadline(memory).title : $t('frameleaf_memories_filter_trips') },
        early,
      );
    }
  });

  // The map lists nothing: the top bar's search box finds its places, and one chosen there is where the map goes.
  let wanted = $state('');
  /** Any town, with photos or without. */
  let towns = $state.raw<MapSearchRow[]>([]);
  $effect(() => {
    const name = wanted.trim();
    towns = [];
    if (!name || mode !== 'page' || album) {
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      searchPlaces({ name }, { signal: controller.signal })
        .then((found) => {
          if (!controller.signal.aborted) {
            towns = cityRows(found);
          }
        })
        // The places with photos are still found.
        .catch(() => {});
    }, MAP_SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  });
  $effect(() => {
    if (mode !== 'page' || album) {
      return;
    }
    return pageFinder.offer({
      kind: 'places',
      narrows: false,
      get text() {
        return wanted;
      },
      set text(value) {
        wanted = value;
      },
      get found() {
        const mine = findAtlas([...atlas.yours, ...atlas.cities, ...atlas.landmarks, ...atlas.communities], wanted);
        const known = new Set(mine.map(({ name }) => name));
        return [
          ...mine.map((item) => ({
            id: item.id,
            label: item.name,
            note: item.where || lineOf(item),
            icon: mdiMapMarkerOutline,
            run: () => showPlace(item),
          })),
          ...towns
            .filter(({ name }) => !known.has(name))
            .map((town) => ({
              id: town.id,
              label: town.name,
              note: town.where,
              icon: mdiMapMarkerOutline,
              run: () => showPlace(town, false),
            })),
        ];
      },
    });
  });

  // The place beside the map is where the map looks. Only when that is somewhere else: a count or a cover read since
  // makes the item anew, and must not take the map back.
  const openedAt = $derived(opened && [opened.id, opened.latitude, opened.longitude, opened.zoom].join(' '));
  $effect(() => {
    if (mode !== 'page' && screen && openedAt) {
      untrack(() => showPlace(opened!, false));
    }
  });

  const lineOf = (item: AtlasItem) =>
    [
      item.landmark && $t(landmarkKind(item.landmark.kind).labelKey),
      item.kind === 'yours' && item.where,
      item.distance
        ? $t('frameleaf_places_distance', { values: { distance: distanceWords(item.distance, lang) } })
        : item.count > 0
          ? $t('frameleaf_places_items', { values: { count: item.count } })
          : item.kind !== 'yours' && $t('frameleaf_map_search_no_items'),
    ]
      .filter(Boolean)
      .join(' · ');
  const stopName = ({ placeNamesLocalized: shown, city, state, country }: MemoryStopResponseDto) =>
    shown?.city ?? city ?? shown?.state ?? state ?? shown?.country ?? country ?? $t('frameleaf_places_unknown_state');

  const look2: MapLook2 = {
    mode,
    controls,
    card,
    layers,
    gone: atlas.gone,
    onLandmark: ({ id }) => {
      const item = atlas.find(`landmark:${id}`);
      if (item) {
        showPlace(item);
      }
    },
    onMoved: () => {
      pickedId = undefined;
      playing = false;
    },
  };
</script>

{#snippet controls()}
  {#if mode === 'page'}
    {#if album}
      <span class="fl2-pl-scope">
        {$t('frameleaf_places_map_only', { values: { name: album.albumName || $t('unnamed_album') } })}
        <a href={Route.map()}>{$t('frameleaf_places_map_everything')}</a>
      </span>
    {:else}
      <nav class="fl2-al-tabs fl2-pl-tabs" aria-label={$t('places')}>
        <a href={Route.places()}>{$t('places')}</a>
        <a href={Route.map()} aria-current="page">{$t('map')}</a>
      </nav>
    {/if}
  {/if}
{/snippet}

{#snippet layers(map: Parameters<NonNullable<MapLook2['layers']>>[0])}
  <AtlasLayers
    {map}
    visited={atlas.visitedIds}
    nearby={album ? [] : nearby}
    highlight={(picked ?? opened)?.landmark?.id}
    trip={trip && { stops: trip.stops, step }}
    onNear={(item) => showPlace(item)}
  />
{/snippet}

{#snippet card()}
  {#if trip && stop}
    {@const name = stopName(stop)}
    {@const last = step === trip.stops.length - 1}
    {@const shots = stop.assetIds.filter((id) => !atlas.gone.has(id))}
    <div class="fl2-pl-card is-trip" role="group" aria-label={trip.title}>
      {#if shots.length > 0}
        <button
          type="button"
          class="fl2-pl-shot"
          aria-label={$t('frameleaf_map_open_named', { values: { name } })}
          onclick={() => ((playing = false), onOpenAsset(shots[0], shots))}
        >
          {#key stop.id}
            <img src={getAssetMediaUrl({ id: shots[0], size: AssetMediaSize.Preview })} alt="" />
          {/key}
        </button>
      {/if}
      <span aria-live="polite">
        <strong>{name}</strong>
        <small>
          {daysWords(stop.startAt, stop.endAt)} · {$t('frameleaf_places_items', {
            values: { count: shots.length },
          })}
        </small>
      </span>
      <div>
        <IconButton label={$t('previous')} disabled={step === 0} onclick={() => goStep(step - 1, false)}>
          <Icon icon={mdiSkipPrevious} size="22" />
        </IconButton>
        <IconButton
          variant="primary"
          label={playing ? $t('pause') : $t('play')}
          onclick={() => (playing ? (playing = false) : goStep(last ? 0 : step, true))}
        >
          <Icon icon={playing ? mdiPause : mdiPlay} size="22" />
        </IconButton>
        <IconButton label={$t('next')} disabled={last} onclick={() => goStep(step + 1, false)}>
          <Icon icon={mdiSkipNext} size="22" />
        </IconButton>
        <IconButton label={$t('close')} onclick={closeTrip}>
          <Icon icon={mdiClose} size="20" />
        </IconButton>
      </div>
    </div>
  {:else if picked}
    {@const item = picked}
    <div class="fl2-pl-card" role="group" aria-label={item.name}>
      {#if item.coverId && !atlas.gone.has(item.coverId)}
        <img src={getAssetMediaUrl({ id: item.coverId, size: AssetMediaSize.Thumbnail })} alt="" />
      {:else}
        <Icon icon={mdiMapMarkerOutline} size="24" />
      {/if}
      <span>
        <strong>{item.name}</strong>
        <small>{lineOf(item)}</small>
      </span>
      <div>
        {#if item.count > 0 || item.kind === 'yours'}
          <Button onclick={() => void goto(Route.search({ filter: item.filter }))}>
            {$t('frameleaf_job_runs_show_photos')}
          </Button>
          <Button variant="primary" onclick={() => void goto(Route.places({ place: item.id }))}>{$t('open')}</Button>
        {:else}
          <Button onclick={() => nameAt(item.latitude!, item.longitude!)}>
            {$t('frameleaf_named_places_name_this')}
          </Button>
        {/if}
        <IconButton label={$t('close')} onclick={() => (pickedId = undefined)}>
          <Icon icon={mdiClose} size="20" />
        </IconButton>
      </div>
    </div>
  {/if}
{/snippet}

<MapScreen bind:this={screen} {title} albumId={album?.id} {onOpenAsset} {onSearchArea} {look2} />
