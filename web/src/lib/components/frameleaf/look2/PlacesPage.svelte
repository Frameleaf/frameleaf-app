<script lang="ts">
  import { goto } from '$app/navigation';
  import PageFilter from '$lib/components/frameleaf/look2/PageFilter.svelte';
  import { pageFinder } from '$lib/frameleaf/page-finder.svelte';
  import { page } from '$app/state';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import EmptyState from '$lib/components/frameleaf/EmptyState.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import LandmarkBadge from '$lib/components/frameleaf/LandmarkBadge.svelte';
  import ListSkeleton from '$lib/components/frameleaf/ListSkeleton.svelte';
  import type AtlasMap from '$lib/components/frameleaf/look2/AtlasMap.svelte';
  import type { AtlasTrip } from '$lib/components/frameleaf/look2/AtlasMap.svelte';
  import PlaceStory from '$lib/components/frameleaf/look2/PlaceStory.svelte';
  import Menu from '$lib/components/frameleaf/Menu.svelte';
  import MenuItem from '$lib/components/frameleaf/MenuItem.svelte';
  import NamedPlaceDialog from '$lib/components/frameleaf/NamedPlaceDialog.svelte';
  import PlacesRestoringNotice from '$lib/components/frameleaf/PlacesRestoringNotice.svelte';
  import {
    altitudeWords,
    dayWords,
    distanceWords,
    findAtlas,
    groupAtlas,
    sortAtlas,
    spotOf,
    type AtlasItem,
    type AtlasSort,
  } from '$lib/frameleaf/atlas';
  import { atlas, atlasView, type AtlasOnly } from '$lib/frameleaf/atlas.svelte';
  import { SNAPSHOT_MAX_ITEMS } from '$lib/frameleaf/bulk-operations';
  import { confirmFrameleaf } from '$lib/frameleaf/confirm';
  import { createPlaceAlbum, PlaceTooLargeError } from '$lib/frameleaf/landmark-albums';
  import { landmarkKind } from '$lib/frameleaf/landmarks';
  import { look } from '$lib/frameleaf/look.svelte';
  import '$lib/frameleaf/look2-albums.css';
  import '$lib/frameleaf/look2-atlas.css';
  import { enrichMemory } from '$lib/frameleaf/memory-intelligence';
  import { formatMapArea, type MapArea } from '$lib/frameleaf/map-settings';
  import { menuPoint, opensMenu } from '$lib/frameleaf/menu-point';
  import { formatRadius } from '$lib/frameleaf/named-places';
  import { namedPlaces } from '$lib/frameleaf/named-places.svelte';
  import { toastAction } from '$lib/frameleaf/toast';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { memoryManager } from '$lib/managers/memory-manager.svelte';
  import { Route } from '$lib/route';
  import { getAssetMediaUrl, memoryHeadline } from '$lib/utils';
  import { handleError } from '$lib/utils/handle-error';
  import {
    AssetMediaSize,
    AssetVisibility,
    MapMeasuredFrom,
    searchAssetStatistics,
    type MapHighlightDto,
    type MapThenAndNowResponseDto,
    type SearchFilter,
  } from '@frameleaf/sdk';
  import { Icon, modalManager, toastManager } from '@frameleaf/ui';
  import { asQueryString } from '@frameleaf/ui/common';
  import {
    mdiArrowCollapseAll,
    mdiArrowDown,
    mdiArrowExpandAll,
    mdiArrowUp,
    mdiChevronDown,
    mdiChevronRight,
    mdiDeleteOutline,
    mdiDotsHorizontal,
    mdiEarth,
    mdiFilterVariant,
    mdiImageAlbum,
    mdiImageMultipleOutline,
    mdiLockOutline,
    mdiMapMarkerOutline,
    mdiMapMarkerPlusOutline,
    mdiMapOutline,
    mdiMapSearchOutline,
    mdiPencilOutline,
    mdiPlay,
  } from '@mdi/js';
  import { onMount, untrack } from 'svelte';
  import { locale } from 'svelte-i18n';
  import { t } from '$lib/frameleaf/american';

  /**
   * Places in Frameleaf 2.0 (FL-2489, prototype `src/look2/PlacesPage.jsx`). Everyday leads with the map and shows
   * places as photos; Advanced keeps a table of every place beside a working map. A place's own page is
   * `/places?place=<id>` (PlaceStory). What is listed comes from `atlas`, which the Map tab shares.
   */
  let { onOpenAsset }: { onOpenAsset: (id: string, ids?: string[]) => void } = $props();

  /** A group, for the menu and the map: a country or a region. */
  type Area = { id: string; name: string; count: number; filter: SearchFilter; items: AtlasItem[] };
  type Target = { item: AtlasItem; area?: undefined } | { area: Area; item?: undefined };

  /** So many tiles or rows to start with; a library with thousands of towns asks for the rest. */
  const FIRST_TILES = 48;
  /** Grouped, every region on the page starts with these. */
  const FIRST_IN_REGION = 12;
  const FIRST_ROWS = 200;

  const everyday = $derived(!look.isAdvanced);
  const hasMap = $derived(featureFlagsManager.value.map);
  const mapModule = $derived(hasMap ? import('$lib/components/frameleaf/look2/AtlasMap.svelte') : undefined);
  const lang = $derived($locale ?? undefined);
  let side = $state<ReturnType<typeof AtlasMap>>();
  let text = $state('');
  let retrying = $state(false);
  let unplaced = $state<number>();
  let every = $state<Record<string, boolean>>({});

  onMount(() => {
    void atlas.load(true);
    // The trips; the server makes them, and they may be here already.
    void memoryManager.refresh();
    searchAssetStatistics({
      statisticsSearchDto: { city: null, country: null, visibility: AssetVisibility.Timeline },
    })
      .then(({ total }) => (unplaced = total))
      .catch(() => {});
  });

  const openedId = $derived(page.url.searchParams.get('place'));
  const opened = $derived(atlas.find(openedId));
  const searching = $derived(!!text.trim());
  const landmarks = $derived(findAtlas(atlas.landmarks, text));
  const cities = $derived(findAtlas(atlas.cities, text));
  const communities = $derived(findAtlas(atlas.communities, text));
  const near = $derived(hasMap ? findAtlas(atlas.nearby, text) : []);
  const yours = $derived(findAtlas(atlas.yours, text));
  const found = $derived(landmarks.length + cities.length + communities.length + yours.length);
  const labels = $derived({
    unknownCountry: $t('frameleaf_places_unknown_country'),
    unknownState: $t('frameleaf_places_unknown_state'),
  });
  const countries = $derived($atlasView.grouped ? groupAtlas([...cities, ...communities, ...landmarks], labels) : []);
  const itemTotal = $derived(atlas.cities.reduce((sum, { count }) => sum + count, 0));
  const nothing = $derived(atlas.loaded && atlas.places.length === 0);
  const allFolded = $derived(countries.length > 0 && countries.every(({ id }) => $atlasView.folded.includes(id)));
  const patch = (change: Partial<typeof $atlasView>) => atlasView.update((view) => ({ ...view, ...change }));
  const isFolded = (id: string) => !searching && $atlasView.folded.includes(id);
  const only = $derived($atlasView.only);
  const wants = (kind: AtlasOnly) => only === 'all' || only === kind;
  /** How many of your places are on screen: only those are asked what they hold. */
  const yoursShown = $derived(
    opened || (!everyday && (!wants('yours') || isFolded('yours')))
      ? 0
      : everyday && !every.yours && !searching
        ? FIRST_TILES
        : Infinity,
  );
  $effect(() => {
    void namedPlaces.places;
    void namedPlaces.revision;
    void atlas.changes;
    return atlas.readYours(yoursShown);
  });
  // A photo was trashed, locked or changed; while it is open in the viewer, once that closes.
  $effect(() => {
    if (atlas.due && !assetViewerManager.isViewing) {
      untrack(() => atlas.refresh());
    }
  });
  const fold = (id: string) =>
    patch({
      folded: $atlasView.folded.includes(id)
        ? $atlasView.folded.filter((other) => other !== id)
        : [...$atlasView.folded, id],
    });

  const trips = $derived.by(() => {
    if (!hasMap) {
      return [];
    }
    return memoryManager.memories
      .map((memory) => enrichMemory(memory))
      .filter(({ isTrip, places, coverIds }) => isTrip && places.length > 1 && coverIds.length > 0)
      .slice(0, 6)
      .map(({ memory, coverIds }) => {
        const { title, subtitle } = $memoryHeadline(memory);
        return { id: memory.id, title, line: subtitle, coverId: coverIds[0] };
      });
  });

  /* ---- words ---- */
  const items = (count: number) => $t('frameleaf_places_items', { values: { count } });
  const kindOf = (item: AtlasItem) => (item.landmark ? $t(landmarkKind(item.landmark.kind).labelKey) : '');
  const lineOf = (item: AtlasItem) =>
    [
      kindOf(item) || (item.kind !== 'city' && item.where),
      item.distance
        ? $t('frameleaf_places_distance', { values: { distance: distanceWords(item.distance, lang) } })
        : item.count > 0 && items(item.count),
    ]
      .filter(Boolean)
      .join(' · ');
  const rowLine = (item: AtlasItem) =>
    item.place
      ? [
          item.where,
          $t('frameleaf_named_places_reaches', { values: { radius: formatRadius(item.place.radiusMeters, lang) } }),
        ]
          .filter(Boolean)
          .join(' · ')
      : item.distance
        ? lineOf(item)
        : [kindOf(item), item.where].filter(Boolean).join(' · ');
  const placeOf = ({
    placeNamesLocalized: shown,
    city,
    state,
    country,
  }: Pick<MapHighlightDto, 'placeNamesLocalized' | 'city' | 'state' | 'country'>) =>
    shown?.city ?? city ?? shown?.state ?? state ?? shown?.country ?? country ?? '';

  const highlights = $derived.by(() => {
    const { highest, farthest, newest, measuredFrom } = atlas.highlights ?? {};
    const line = (...parts: string[]) => parts.filter(Boolean).join(' · ');
    return [
      highest && {
        id: highest.assetId,
        title: $t('frameleaf_places_highest'),
        line: line(altitudeWords(highest.altitude, lang), placeOf(highest)),
      },
      farthest &&
        measuredFrom && {
          id: farthest.assetId,
          title: measuredFrom.name
            ? $t('frameleaf_places_farthest', { values: { name: measuredFrom.name } })
            : $t('frameleaf_places_farthest_unnamed'),
          line: line(distanceWords(farthest.distance, lang), placeOf(farthest)),
          // Without a place named Home, the page says what it measured from.
          note: measuredFrom.kind === MapMeasuredFrom.Home ? '' : $t('frameleaf_places_farthest_guess'),
        },
      newest && {
        id: newest.assetId,
        title: $t('frameleaf_places_newest'),
        line: line(placeOf(newest), dayWords(newest.localDateTime)),
      },
    ]
      .filter((entry) => !!entry)
      .filter(({ id }) => !atlas.gone.has(id));
  });

  /* ---- going places ---- */
  /** The map at a place with its card, moving one of your places, or playing a trip. Here, as every page loads `Route`. */
  const mapAt = (params: { place?: string; move?: string; trip?: string }) => Route.map() + asQueryString(params);
  const hrefOf = (item: AtlasItem) =>
    item.kind === 'near' ? mapAt({ place: item.id }) : Route.places({ place: item.id });
  const photosOf = ({ filter }: { filter: SearchFilter }) => Route.search({ filter });
  const areaSpot = (area: Area) => spotOf(area.items);
  /** In Advanced the map beside the list does what the Map page would. */
  const onMapHere = (event: MouseEvent, item: AtlasItem) => {
    if (side && item.kind === 'near' && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
      event.preventDefault();
      side.showPlace(item);
    }
  };
  const showOnMap = ({ item, area }: Target) => {
    if (item) {
      return side ? side.showPlace(item) : void goto(mapAt({ place: item.id }));
    }
    const spot = areaSpot(area);
    if (spot && side) {
      side.showPlace({ id: area.id, ...spot }, false);
    } else if (spot) {
      void goto(Route.map({ zoom: spot.zoom, lat: spot.latitude, lng: spot.longitude }));
    }
  };
  const playTrip = (trip: AtlasTrip) => (side ? void side.playTrip(trip) : void goto(mapAt({ trip: trip.id })));
  const nameHere = (spot?: { latitude: number | null; longitude: number | null }) => {
    const lat = spot?.latitude;
    const lng = spot?.longitude;
    const known = lat !== null && lat !== undefined && lng !== null && lng !== undefined;
    if (side && known) {
      side.showPlace({ id: '', latitude: lat, longitude: lng, zoom: 13 }, false);
      side.nameAt(lat, lng);
    } else {
      void goto(`${Route.mapNaming()}${known ? `#13/${lat}/${lng}` : ''}`);
    }
  };
  const movePin = (item: AtlasItem) => {
    if (side) {
      side.showPlace(item, false);
      side.changeAt(item.place!);
    } else {
      void goto(mapAt({ move: item.place!.id }));
    }
  };

  /* ---- what a place's menu does ---- */
  const saveAsAlbum = async ({ name, filter }: { name: string; filter: SearchFilter }) => {
    try {
      const id = await createPlaceAlbum({ filter, albumName: name });
      if (id) {
        toastAction($t('frameleaf_landmarks_album_created', { values: { name } }), {
          label: $t('open'),
          onAction: () => goto(Route.viewAlbum({ id })),
        });
      }
    } catch (error) {
      if (error instanceof PlaceTooLargeError) {
        toastManager.warning($t('frameleaf_places_album_too_large', { values: { name, count: SNAPSHOT_MAX_ITEMS } }));
        return;
      }
      handleError(error, $t('errors.failed_to_create_album'));
    }
  };
  const change = async (item: AtlasItem) => {
    const saved = await modalManager.show(NamedPlaceDialog, { place: item.place });
    if (saved) {
      toastManager.primary($t('frameleaf_named_places_saved', { values: { name: saved.name } }));
    }
  };
  const remove = async ({ id, place }: AtlasItem) => {
    const { name } = place!;
    const confirmed = await confirmFrameleaf({
      title: $t('frameleaf_named_places_delete_title', { values: { name } }),
      prompt: $t('frameleaf_named_places_delete_body'),
      confirmText: $t('frameleaf_named_places_delete_confirm'),
      cancelText: $t('cancel'),
      danger: true,
    });
    if (!confirmed) {
      return;
    }
    if (openedId === id) {
      await goto(Route.places());
    }
    namedPlaces.removeWithUndo(place!, $t('frameleaf_named_places_deleted', { values: { name } }), (error) =>
      handleError(error, $t('frameleaf_named_places_error_delete')),
    );
  };

  type Entry = { icon: string; label: string; run: () => unknown } | null;
  const entriesFor = (target: Target): Entry[] => {
    const { item, area } = target;
    const it = item ?? area;
    const hasPhotos = it.count > 0 || item?.kind === 'yours';
    const located = item ? item.latitude !== null && item.longitude !== null : !!areaSpot(area);
    return [
      ...(item && item.kind !== 'near' && item.id !== openedId
        ? [
            {
              icon: mdiMapMarkerOutline,
              label: $t('frameleaf_places_menu_open'),
              run: () => goto(Route.places({ place: item.id })),
            },
          ]
        : []),
      ...(hasPhotos
        ? [
            {
              icon: mdiImageMultipleOutline,
              label: $t('frameleaf_places_menu_photos'),
              run: () => goto(photosOf(it)),
            },
          ]
        : []),
      ...(hasMap && located
        ? [{ icon: mdiMapOutline, label: $t('frameleaf_places_menu_map'), run: () => showOnMap(target) }]
        : []),
      ...(hasPhotos
        ? [{ icon: mdiImageAlbum, label: $t('frameleaf_places_menu_album'), run: () => saveAsAlbum(it) }]
        : []),
      ...(item?.place
        ? [
            null,
            { icon: mdiPencilOutline, label: $t('frameleaf_places_menu_change'), run: () => change(item) },
            ...(hasMap
              ? [{ icon: mdiMapMarkerOutline, label: $t('frameleaf_places_menu_move'), run: () => movePin(item) }]
              : []),
            null,
            { icon: mdiDeleteOutline, label: $t('frameleaf_places_menu_delete'), run: () => remove(item) },
          ]
        : item && hasMap && located
          ? [
              null,
              {
                icon: mdiMapMarkerPlusOutline,
                label: $t('frameleaf_places_menu_name'),
                run: () => nameHere(item),
              },
            ]
          : []),
    ];
  };
  let menuFor = $state.raw<Target>();
  let menuAt = $state<{ x: number; y: number } | null>(null);
  const openMenu = (event: MouseEvent | KeyboardEvent, target: Target) => {
    event.preventDefault();
    event.stopPropagation();
    menuFor = target;
    menuAt = menuPoint(event);
  };
  /** The menu on a right-click, and from the keyboard. */
  const menuOn = (target: Target) => ({
    oncontextmenu: (event: MouseEvent) => openMenu(event, target),
    onkeydown: (event: KeyboardEvent) => {
      if (opensMenu(event)) {
        openMenu(event, target);
      }
    },
  });

  const searchArea = (area: MapArea) => void goto(Route.photos({ area: formatMapArea(area) }));

  const retry = async () => {
    retrying = true;
    await atlas.load(true);
    retrying = false;
  };

  /* ---- Advanced: the table ---- */
  const filters = $derived<{ id: AtlasOnly; label: string }[]>([
    { id: 'all', label: $t('frameleaf_places_only_all') },
    { id: 'landmarks', label: $t('frameleaf_places_parks') },
    { id: 'cities', label: $t('frameleaf_places_towns') },
    { id: 'communities', label: $t('frameleaf_places_communities') },
    { id: 'yours', label: $t('frameleaf_places_yours') },
    ...(hasMap ? [{ id: 'near' as const, label: $t('frameleaf_places_close_by') }] : []),
  ]);
  type Row = { depth: number } & Target;
  const sorted = <T extends { name: string; count: number; lastDay?: string | null }>(list: T[]) =>
    sortAtlas(list, $atlasView.sort, $atlasView.ascending);
  const last = (list: AtlasItem[]) =>
    list
      .flatMap(({ lastDay }) => lastDay ?? [])
      .sort()
      .at(-1) ?? null;
  const rows = $derived.by((): Row[] => {
    if (everyday) {
      return [];
    }
    const list: Row[] = [];
    if (wants('yours') && yours.length > 0) {
      const area = { id: 'yours', name: $t('frameleaf_places_yours'), count: 0, filter: {}, items: yours };
      list.push({ area, depth: 0 });
      if (!isFolded('yours')) {
        list.push(...sorted(yours).map((item) => ({ item, depth: 1 })));
      }
    }
    if ($atlasView.grouped && only === 'all') {
      const withDay = countries.map((country) => {
        const inside = country.regions.flatMap(({ items: at }) => at);
        return { ...country, items: inside, lastDay: last(inside) };
      });
      for (const country of sorted(withDay)) {
        list.push({ area: country, depth: 0 });
        if (isFolded(country.id)) {
          continue;
        }
        for (const region of sorted(country.regions.map((region) => ({ ...region, lastDay: last(region.items) })))) {
          list.push({ area: region, depth: 1 });
          if (!isFolded(region.id)) {
            list.push(...sorted(region.items).map((item) => ({ item, depth: 2 })));
          }
        }
      }
      return list;
    }
    const flat = [
      ...(wants('landmarks') ? landmarks : []),
      ...(wants('cities') ? cities : []),
      ...(wants('communities') ? communities : []),
      ...(only === 'near' || (searching && only === 'all') ? near : []),
    ];
    list.push(...sorted(flat).map((item) => ({ item, depth: 0 })));
    return list;
  });
  // The top bar's search box finds places while this page is open.
  $effect(() =>
    pageFinder.offer({
      kind: 'places',
      narrows: true,
      get text() {
        return text;
      },
      set text(value) {
        text = value;
      },
      get found() {
        return [...yours, ...cities, ...landmarks, ...communities, ...near].map((item) => ({
          id: item.id,
          label: item.name,
          note: rowLine(item),
          icon: mdiMapMarkerOutline,
          run: () => void goto(hrefOf(item)),
        }));
      },
    }),
  );
  /** A cover can be replaced, so each picture shows or hides itself anew. */
  const showPicture = (image: HTMLImageElement, shown: boolean) => {
    image.toggleAttribute('data-shown', shown);
    image.style.visibility = shown ? '' : 'hidden';
  };
  const sortBy = (sort: AtlasSort) =>
    patch({ sort, ascending: $atlasView.sort === sort ? !$atlasView.ascending : sort === 'name' });
</script>

{#snippet picture(item: Pick<AtlasItem, 'coverId'>, size = AssetMediaSize.Thumbnail)}
  {#if item.coverId && !atlas.gone.has(item.coverId)}
    <img
      src={getAssetMediaUrl({ id: item.coverId, size })}
      alt=""
      loading="lazy"
      onload={({ currentTarget }) => showPicture(currentTarget as HTMLImageElement, true)}
      onerror={({ currentTarget }) => showPicture(currentTarget as HTMLImageElement, false)}
    />
  {:else}
    <span class="fl2-al-blank"><Icon icon={mdiMapMarkerOutline} size="28" /></span>
  {/if}
{/snippet}

{#snippet more(target: Target)}
  <button
    type="button"
    class="fl2-al-more"
    aria-label={$t('automation_more_named', { values: { name: (target.item ?? target.area).name } })}
    aria-haspopup="menu"
    onclick={(event) => openMenu(event, target)}
  >
    <Icon icon={mdiDotsHorizontal} size="20" />
  </button>
{/snippet}

{#snippet tile(item: AtlasItem)}
  <article class="fl2-al-tile" data-place={item.id} {...menuOn({ item })}>
    <a class="fl2-al-photo" href={hrefOf(item)} tabindex="-1" aria-hidden="true">
      {@render picture(item)}
      {#if item.landmark}<LandmarkBadge landmark={item.landmark} size={30} />{/if}
    </a>
    <div class="fl2-al-line">
      <a href={hrefOf(item)}><strong>{item.name}</strong></a>
      {@render more({ item })}
    </div>
    <p><small>{lineOf(item)}</small></p>
  </article>
{/snippet}

{#snippet grid(id: string, list: AtlasItem[], first = FIRST_TILES)}
  <div class="fl2-al-grid">
    {#each every[id] ? list : list.slice(0, first) as item (item.id)}{@render tile(item)}{/each}
  </div>
  {#if list.length > first && !every[id]}
    <button type="button" class="fl2-al-all" onclick={() => (every[id] = true)}>
      {$t('frameleaf_albums_show_all', { values: { count: list.length } })}
    </button>
  {/if}
{/snippet}

{#snippet pair(photos: MapThenAndNowResponseDto)}
  {#if !atlas.gone.has(photos.then.assetId) && !atlas.gone.has(photos.now.assetId)}
    <section class="fl2-pl-section fl2-pl-then" aria-label={$t('frameleaf_places_then_and_now')}>
      <h2>{$t('frameleaf_places_years_apart', { values: { name: placeOf(photos), count: photos.years } })}</h2>
      <div>
        {#each [photos.then, photos.now] as photo (photo.assetId)}
          {@const year = photo.localDateTime.slice(0, 4)}
          <button
            type="button"
            aria-label={$t('frameleaf_map_open_named', { values: { name: year } })}
            onclick={() => onOpenAsset(photo.assetId, [photos.then.assetId, photos.now.assetId])}
          >
            <img src={getAssetMediaUrl({ id: photo.assetId, size: AssetMediaSize.Preview })} alt="" loading="lazy" />
            <strong>{year}</strong>
          </button>
        {/each}
      </div>
    </section>
  {/if}
{/snippet}

{#snippet closeBy(list: AtlasItem[])}
  <section class="fl2-pl-section" aria-label={$t('frameleaf_places_close_by')}>
    <h2>{$t('frameleaf_places_close_by')}</h2>
    <div class="fl2-pl-near">
      {#each list as item (item.id)}
        <a href={hrefOf(item)} {...menuOn({ item })} onclick={(event) => onMapHere(event, item)}>
          <LandmarkBadge landmark={item.landmark!} size={40} />
          <span>
            <strong>{item.name}</strong>
            <small>{lineOf(item)}</small>
          </span>
        </a>
      {/each}
    </div>
  </section>
{/snippet}

{#snippet menuItems(target: Target)}
  {#each entriesFor(target) as entry, index (index)}
    {#if entry}
      <MenuItem onSelect={() => void entry.run()}><Icon icon={entry.icon} size="18" />{entry.label}</MenuItem>
    {:else}
      <hr class="fl2-pl-rule" />
    {/if}
  {/each}
{/snippet}

{#snippet map(mode: 'side' | 'still')}
  {#await mapModule then module}
    {#if module && mode === 'side'}
      <module.default bind:this={side} {mode} {opened} {onOpenAsset} onSearchArea={searchArea} />
    {:else if module}
      <module.default {mode} {opened} />
    {/if}
  {/await}
{/snippet}

{#snippet head()}
  <PlacesRestoringNotice />
  <header class="fl2-al-head">
    <div class="fl2-al-title">
      <h1>{$t('places')}</h1>
      {#if !everyday && atlas.cities.length > 0}
        <p>
          {$t('frameleaf_places_summary', {
            values: { items: itemTotal, places: atlas.cities.length },
          })}{#if unplaced}&nbsp;· {$t('frameleaf_places_unplaced', { values: { count: unplaced } })}{/if}
        </p>
      {/if}
    </div>
    <div class="fl2-al-tools">
      {#if hasMap}
        <Button variant="quiet" label={$t('frameleaf_named_places_name_a_place')} onclick={() => nameHere()}>
          <Icon icon={mdiMapMarkerPlusOutline} size="20" />
          <span class="fl2-al-word">{$t('frameleaf_named_places_name_a_place')}</span>
        </Button>
      {/if}
      {#if atlas.places.length > 0}
        <Menu label={$t('more')} align="end">
          {#snippet trigger()}<Icon icon={mdiDotsHorizontal} size="20" />{/snippet}
          <MenuItem checked={$atlasView.grouped} onSelect={() => patch({ grouped: !$atlasView.grouped })}>
            <Icon icon={mdiEarth} size="18" />{$t('frameleaf_places_group')}
          </MenuItem>
          {#if $atlasView.grouped}
            <MenuItem onSelect={() => patch({ folded: allFolded ? [] : countries.map(({ id }) => id) })}>
              <Icon icon={allFolded ? mdiArrowExpandAll : mdiArrowCollapseAll} size="18" />
              {allFolded ? $t('frameleaf_places_expand_all') : $t('frameleaf_places_collapse_all')}
            </MenuItem>
          {/if}
          {#if !everyday}
            {#each trips as trip (trip.id)}
              <MenuItem onSelect={() => playTrip(trip)}>
                <Icon icon={mdiPlay} size="18" />{$t('frameleaf_places_play_trip', { values: { name: trip.title } })}
              </MenuItem>
            {/each}
          {/if}
        </Menu>
      {/if}
    </div>
  </header>
  <div class="fl2-al-bar">
    {#if hasMap}
      <nav class="fl2-al-tabs" aria-label={$t('places')}>
        <a href={Route.places()} aria-current="page">{$t('places')}</a>
        <a href={Route.map()}>{$t('map')}</a>
      </nav>
    {/if}
    <div class="fl2-al-tools">
      <PageFilter bind:text />
      {#if !everyday}
        <Menu label={$t('frameleaf_albums_show')} align="end">
          {#snippet trigger()}
            <Icon icon={mdiFilterVariant} size="18" />{filters.find(({ id }) => id === only)?.label}
          {/snippet}
          {#each filters as { id, label } (id)}
            <MenuItem checked={only === id} onSelect={() => patch({ only: id })}>{label}</MenuItem>
          {/each}
        </Menu>
      {/if}
    </div>
  </div>
{/snippet}

{#snippet status()}
  {#if atlas.failed && !atlas.loaded}
    <InlineError
      title={$t('frameleaf_places_failed_title')}
      message={$t('frameleaf_places_failed_body')}
      onRetry={retry}
      {retrying}
    />
  {:else if !atlas.loaded}
    <ListSkeleton />
  {:else if searching && found + near.length === 0}
    <EmptyState
      icon={mdiMapSearchOutline}
      title={$t('frameleaf_places_no_match_title', { values: { query: text.trim() } })}
      message={$t('frameleaf_places_no_match_help')}
    />
  {:else if nothing}
    <EmptyState
      icon={mdiMapMarkerOutline}
      title={$t('frameleaf_places_empty_title')}
      message={$t('frameleaf_places_empty_help')}
    />
  {/if}
{/snippet}

{#snippet story(item: AtlasItem)}
  <!-- Made again when the place is moved or resized: what it holds is then something else. -->
  {#key `${item.id}:${item.place?.updatedAt ?? ''}:${atlas.access}`}
    <PlaceStory
      {item}
      {everyday}
      kind={kindOf(item)}
      {hasMap}
      {tile}
      {pair}
      {closeBy}
      still={hero}
      {onOpenAsset}
      onMap={() => showOnMap({ item })}
    >
      {#snippet menu()}{@render menuItems({ item })}{/snippet}
    </PlaceStory>
  {/key}
{/snippet}

{#snippet hero()}{@render map('still')}{/snippet}

{#if everyday && opened}
  <div class="fl2-albums fl2-places">{@render story(opened)}</div>
{:else if everyday}
  <section class="fl2-albums fl2-places" aria-label={$t('places')} aria-busy={!atlas.loaded && !atlas.failed}>
    {@render head()}
    {#if hasMap && !searching && atlas.places.length > 0}
      <div class="fl2-pl-hero">
        <div inert>{@render hero()}</div>
        <a href={Route.map()} aria-label={$t('map')}></a>
      </div>
    {/if}
    {@render status()}
    {#if atlas.loaded}
      {#if !$atlasView.grouped && landmarks.length > 0}
        <section class="fl2-pl-section" aria-label={$t('frameleaf_places_parks')}>
          <h2>{$t('frameleaf_places_parks')}</h2>
          <div class="fl2-pl-parks">
            {#each every.parks ? landmarks : landmarks.slice(0, FIRST_TILES) as item, index (item.id)}
              <article
                class="fl2-pl-photo"
                class:is-wide={index < 2 || landmarks.length < 5}
                data-place={item.id}
                {...menuOn({ item })}
              >
                <a href={hrefOf(item)}>
                  {@render picture(item, AssetMediaSize.Preview)}
                  <LandmarkBadge landmark={item.landmark!} size={34} />
                  <span><strong>{item.name}</strong><small>{lineOf(item)}</small></span>
                </a>
                {@render more({ item })}
              </article>
            {/each}
          </div>
          {#if landmarks.length > FIRST_TILES && !every.parks}
            <button type="button" class="fl2-al-all" onclick={() => (every.parks = true)}>
              {$t('frameleaf_albums_show_all', { values: { count: landmarks.length } })}
            </button>
          {/if}
        </section>
      {/if}
      {#if !$atlasView.grouped && !searching && trips.length + highlights.length > 0}
        <section class="fl2-pl-section" aria-label={$t('frameleaf_memories_overline_highlights')}>
          <h2>{$t('frameleaf_memories_overline_highlights')}</h2>
          <div class="fl2-pl-highlights">
            {#each trips as trip (trip.id)}
              <article class="fl2-pl-photo is-wide">
                <a
                  href={mapAt({ trip: trip.id })}
                  aria-label={$t('frameleaf_places_play_trip', { values: { name: trip.title } })}
                >
                  {@render picture(trip, AssetMediaSize.Preview)}
                  <i class="fl2-pl-play"><Icon icon={mdiPlay} size="20" /></i>
                  <span
                    ><strong>{trip.title}</strong>{#if trip.line}<small>{trip.line}</small>{/if}</span
                  >
                </a>
              </article>
            {/each}
            {#each highlights as { id, title, line, note } (title)}
              <article class="fl2-pl-photo">
                <button type="button" onclick={() => onOpenAsset(id)}>
                  {@render picture({ coverId: id }, AssetMediaSize.Preview)}
                  <span>
                    <strong>{title}</strong><small>{line}</small>{#if note}<small>{note}</small>{/if}
                  </span>
                </button>
              </article>
            {/each}
          </div>
        </section>
      {/if}
      {#if !$atlasView.grouped && cities.length + communities.length > 0}
        <section class="fl2-pl-section" aria-label={$t('frameleaf_places_towns_communities')}>
          <h2>{$t('frameleaf_places_towns_communities')}</h2>
          {@render grid('towns', sortAtlas([...cities, ...communities], 'items', false))}
        </section>
      {/if}
      {#if !$atlasView.grouped && !searching && atlas.pair}{@render pair(atlas.pair)}{/if}
    {/if}
    {#if yours.length > 0 || !searching}
      <section class="fl2-pl-section" aria-label={$t('frameleaf_places_yours')}>
        <h2>
          {$t('frameleaf_places_yours')}
          <small><Icon icon={mdiLockOutline} size="16" />{$t('frameleaf_named_places_only_you')}</small>
        </h2>
        {#if namedPlaces.failed && !namedPlaces.loaded}
          <InlineError
            compact
            message={$t('frameleaf_named_places_error_load')}
            onRetry={() => namedPlaces.load(true)}
          />
        {:else if yours.length > 0}
          {@render grid('yours', yours)}
        {:else if namedPlaces.loaded}
          <p class="fl2-al-bare">{$t('frameleaf_named_places_empty_body')}</p>
        {/if}
      </section>
    {/if}
    {#each countries as country (country.id)}
      {@const inside = country.regions.flatMap(({ items: at }) => at)}
      <section class="fl2-pl-section" aria-label={country.name}>
        <h2 {...menuOn({ area: { ...country, items: inside } })}>
          <button type="button" aria-expanded={!isFolded(country.id)} onclick={() => fold(country.id)}>
            {country.name}
            <Icon icon={isFolded(country.id) ? mdiChevronRight : mdiChevronDown} size="20" />
          </button>
          {#if country.count > 0}
            <a href={photosOf(country)}>{$t('frameleaf_places_show_items', { values: { count: country.count } })}</a>
          {/if}
        </h2>
        {#if !isFolded(country.id)}
          {#each country.regions as region (region.id)}
            <div class="fl2-pl-region">
              <h3 {...menuOn({ area: region })}><a href={photosOf(region)}>{region.name}</a></h3>
              {@render grid(region.id, region.items, FIRST_IN_REGION)}
            </div>
          {/each}
        {/if}
      </section>
    {/each}
    {#if atlas.loaded && near.length > 0}{@render closeBy(near)}{/if}
  </section>
{:else}
  <div class="fl2-pl-split" class:is-alone={!hasMap}>
    <section class="fl2-albums fl2-places is-advanced is-list" aria-label={$t('places')}>
      {#if opened}
        {@render story(opened)}
      {:else}
        {@render head()}
        {@render status()}
        {#if atlas.loaded && rows.length > 0}
          <table class="fl2-al-table fl2-pl-table">
            <thead>
              <tr>
                {#each [['name', $t('name')], ['last', $t('frameleaf_places_last_visit')], ['items', $t('frameleaf_places_column_items')]] as const as [id, label] (id)}
                  <th
                    scope="col"
                    aria-sort={$atlasView.sort === id ? ($atlasView.ascending ? 'ascending' : 'descending') : undefined}
                  >
                    <button type="button" onclick={() => sortBy(id)}>
                      {label}
                      {#if $atlasView.sort === id}
                        <Icon icon={$atlasView.ascending ? mdiArrowUp : mdiArrowDown} size="16" />
                      {/if}
                    </button>
                  </th>
                {/each}
                <td></td>
              </tr>
            </thead>
            <tbody>
              {#each every.rows ? rows : rows.slice(0, FIRST_ROWS) as { depth, ...target } ((target.item ?? target.area)!.id)}
                {@const it = (target.item ?? target.area)!}
                {@const mine = it.id === 'yours'}
                <tr data-place={it.id} {...mine ? {} : menuOn(target as Target)}>
                  <th scope="row">
                    <div style:--depth={depth}>
                      {#if target.item}
                        <a
                          class="fl2-al-name"
                          href={hrefOf(target.item)}
                          onclick={(event) => onMapHere(event, target.item!)}
                        >
                          <span class="fl2-al-thumb">{@render picture(target.item)}</span>
                          <span>
                            <strong>{it.name}</strong>
                            {#if rowLine(target.item)}<small>{rowLine(target.item)}</small>{/if}
                          </span>
                        </a>
                      {:else}
                        <button
                          type="button"
                          class="fl2-al-twist"
                          aria-expanded={!isFolded(it.id)}
                          aria-label={it.name}
                          onclick={() => fold(it.id)}
                        >
                          <Icon icon={isFolded(it.id) ? mdiChevronRight : mdiChevronDown} size="20" />
                        </button>
                        <button
                          type="button"
                          class="fl2-pl-area"
                          onclick={() => (mine || !hasMap ? fold(it.id) : showOnMap(target as Target))}
                        >
                          <strong>{it.name}</strong>
                        </button>
                      {/if}
                    </div>
                  </th>
                  <td>{target.item ? dayWords(target.item.lastDay) : mine ? '' : dayWords(last(target.area!.items))}</td
                  >
                  <td class="fl2-al-num">
                    {#if it.count > 0}
                      <a
                        href={photosOf(it)}
                        aria-label={$t('frameleaf_named_places_show_photos', { values: { name: it.name } })}
                      >
                        {it.count.toLocaleString(lang)}
                      </a>
                    {/if}
                  </td>
                  <td class="fl2-al-end"
                    >{#if !mine}{@render more(target as Target)}{/if}</td
                  >
                </tr>
              {/each}
            </tbody>
          </table>
          {#if rows.length > FIRST_ROWS && !every.rows}
            <button type="button" class="fl2-al-all" onclick={() => (every.rows = true)}>
              {$t('frameleaf_albums_show_all', { values: { count: rows.length } })}
            </button>
          {/if}
        {/if}
        {#if namedPlaces.failed && !namedPlaces.loaded}
          <InlineError
            compact
            message={$t('frameleaf_named_places_error_load')}
            onRetry={() => namedPlaces.load(true)}
          />
        {/if}
      {/if}
    </section>
    {#if hasMap}<div class="fl2-pl-side">{@render map('side')}</div>{/if}
  </div>
{/if}

<Menu
  hideTrigger
  bind:at={menuAt}
  label={menuFor ? $t('automation_more_named', { values: { name: (menuFor.item ?? menuFor.area).name } }) : $t('more')}
>
  {#if menuFor}{@render menuItems(menuFor)}{/if}
</Menu>
