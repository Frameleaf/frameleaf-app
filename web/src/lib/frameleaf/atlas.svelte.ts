import {
  getMapAttractions,
  getMapHighlights,
  getMapPlace,
  getMapThenAndNow,
  getMapTowns,
  getVisitedLandmarks,
  type MapHighlightsResponseDto,
  type MapThenAndNowResponseDto,
  type SearchLandmarkResponseDto,
} from '@frameleaf/sdk';
import { untrack } from 'svelte';
import { persisted } from 'svelte-persisted-store';
import { SvelteSet } from 'svelte/reactivity';
import {
  landmarkItem,
  landmarkItems,
  nearItem,
  townItem,
  yoursItem,
  type AtlasItem,
  type AtlasSort,
  type YoursDetail,
} from '$lib/frameleaf/atlas';
import { onLibraryAccessChange } from '$lib/frameleaf/library-access';
import { nearestTown } from '$lib/frameleaf/named-places';
import { namedPlaces } from '$lib/frameleaf/named-places.svelte';
import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
import { authManager } from '$lib/managers/auth-manager.svelte';
import { eventManager } from '$lib/managers/event-manager.svelte';

/** As many attractions close by as the page and the map list. */
const NEARBY = 24;
/** As many as the server names at once. */
const NAMED = 50;
const NEAR = 'near:';
/** A person can have 200 places, so what each holds is read a few at a time. */
const YOURS_READERS = 4;

/** What the Advanced list can be narrowed to. */
export type AtlasOnly = 'all' | 'landmarks' | 'cities' | 'communities' | 'yours' | 'near';

/** How this device last looked at Places. */
export const atlasView = persisted<{
  grouped: boolean;
  /** Folded countries, regions and Your Places, by id. */
  folded: string[];
  sort: AtlasSort;
  ascending: boolean;
  only: AtlasOnly;
}>('frameleaf-atlas-view', { grouped: false, folded: [], sort: 'items', ascending: false, only: 'all' });

/**
 * Everything Places and the Map know in Frameleaf 2.0 (FL-2489), read once for both and again on every visit. What is
 * already on screen stays there meanwhile, except when the library locks: then all of it goes at once, so nothing of a
 * Locked photo is left in a count, a cover or a distance.
 */
class Atlas {
  towns = $state.raw<AtlasItem[]>([]);
  #visited = $state.raw<SearchLandmarkResponseDto[]>([]);
  nearby = $state.raw<AtlasItem[]>([]);
  /** Attractions close by one place, or named in an address; `nearby` holds only the best known ones. */
  #met = $state.raw<AtlasItem[]>([]);
  highlights = $state.raw<MapHighlightsResponseDto>();
  pair = $state.raw<MapThenAndNowResponseDto>();
  loaded = $state(false);
  /** The towns could not be read: say so with a retry, never "no places yet". */
  failed = $state(false);
  #yours = $state.raw<Record<string, YoursDetail>>({});
  #generation = 0;
  /** Moves when the library locks or unlocks: an answer from before must not land after, and a place is read again. */
  access = $state(0);
  /** Photos trashed or locked since the lists were read: no cover, count or fact shows one of them meanwhile. */
  readonly gone = new SvelteSet<string>();
  /** Something was trashed, locked or changed, so what is here is to be read again (`refresh`). */
  changed = $state(false);
  /** Moves when it is: a place's page and the map read theirs again too. */
  changes = $state(0);
  /** One reading at a time: deleting many photos elsewhere says so once for each. */
  #refreshing = $state(false);
  due = $derived(this.changed && !this.#refreshing);
  #watching = false;
  /** Highlights and Then and Now are only on the Places page, so the map never waits for them. */
  #forPage = false;

  landmarks = $derived(landmarkItems(this.#visited));
  /** Every attraction with photos, those inside a resort too. */
  visitedIds = $derived(new Set(this.#visited.map(({ id }) => id)));
  /** Those inside a resort too: the map tells them apart, and so does a link to one. */
  #everyLandmark = $derived(this.#visited.map((landmark) => landmarkItem(landmark)));
  #spots = $derived(
    this.towns.flatMap(({ kind, latitude, longitude, name, region }) =>
      kind === 'city' ? { latitude, longitude, label: [name, region.stateName].filter(Boolean).join(', ') } : [],
    ),
  );
  /** Apart from `yours`, which changes with each answer about one of them. */
  #nearestTowns = $derived(namedPlaces.places.map((place) => nearestTown(this.#spots, place) ?? ''));
  yours = $derived(
    namedPlaces.places.map((place, index) => yoursItem(place, this.#nearestTowns[index], this.#yours[place.id])),
  );
  cities = $derived(this.towns.filter(({ kind }) => kind === 'city'));
  communities = $derived(this.towns.filter(({ kind }) => kind === 'community'));
  /** Every place with photos, for the list, the groups and the search box. */
  places = $derived([...this.landmarks, ...this.towns]);

  find(id: string | null | undefined): AtlasItem | undefined {
    if (!id) {
      return;
    }
    const by = (item: AtlasItem) => item.id === id;
    return (
      this.yours.find((item) => by(item)) ??
      this.#everyLandmark.find((item) => by(item)) ??
      this.towns.find((item) => by(item)) ??
      this.nearby.find((item) => by(item)) ??
      this.#met.find((item) => by(item)) ??
      // a link to one close by still works once there is a photo of it
      (id.startsWith(NEAR) ? this.find(`landmark:${id.slice(NEAR.length)}`) : undefined)
    );
  }

  /** Keeps attractions another list holds, so the map can show them. */
  meet(items: AtlasItem[]) {
    this.#met = [...this.#met.filter(({ id }) => items.every((item) => item.id !== id)), ...items];
  }

  /** Reads an attraction that only an address names. */
  async seek(id: string): Promise<void> {
    if (!id.startsWith(NEAR) || this.find(id)) {
      return;
    }
    const access = this.access;
    const { name } = await getMapPlace({ landmarkId: decodeURIComponent(id.slice(NEAR.length)) });
    const named = await getMapAttractions({ name, take: NAMED });
    if (access === this.access) {
      this.meet(named.map((item) => nearItem(item)).filter((item) => item.id === id));
    }
  }

  /** Reads everything again after a change; what is on screen stays until the answers are here. */
  refresh() {
    this.changed = false;
    this.changes++;
    this.#refreshing = true;
    void this.load().finally(() => (this.#refreshing = false));
  }

  /** `page`: the Places page, which also shows highlights and Then and Now. */
  async load(page?: boolean): Promise<void> {
    // Whoever opens the page or the map reads everything anew, so a photo restored since may show again.
    const left = page === undefined ? [] : [...this.gone];
    page ??= this.#forPage;
    this.#forPage = page;
    untrack(() => this.#watch());
    const generation = ++this.#generation;
    const current = () => generation === this.#generation;
    const put = <T>(request: Promise<T>, assign: (value: T) => void) =>
      request
        .then((value) => {
          if (current()) {
            assign(value);
          }
        })
        // Only an extra: the page reads well without it.
        .catch(() => {});
    void namedPlaces.load();
    // Load towns first without contending against the other heavy full-library place queries.
    // Paint towns immediately when non-empty; when empty, wait for visited landmarks before
    // setting `loaded = true` so the page never flashes an empty state while landmarks load.
    let townsReady = false;
    try {
      const towns = await getMapTowns();
      if (current()) {
        this.towns = towns.map((town) => townItem(town));
        this.failed = false;
        townsReady = true;
        if (this.towns.length > 0) {
          this.loaded = true;
        }
      }
    } catch {
      if (current()) {
        this.failed = true;
      }
    }
    if (!current()) {
      return;
    }
    const landmarksDone = put(getVisitedLandmarks(), (visited) => (this.#visited = visited ?? [])).then(() => {
      if (!current()) {
        return;
      }
      if (townsReady) {
        this.loaded = true;
        for (const id of left) {
          this.gone.delete(id);
        }
      }
    });
    const extras = [
      landmarksDone,
      put(getMapAttractions({ take: NEARBY }), (found) => (this.nearby = (found ?? []).map((item) => nearItem(item)))),
    ];
    if (page) {
      extras.push(
        put(getMapHighlights(), (highlights) => (this.highlights = highlights)),
        put(getMapThenAndNow({ take: 1 }), (pairs) => (this.pair = pairs?.[0])),
      );
    }
    await Promise.all(extras);
  }

  /** What each of the person's places holds, or only of the `shown` ones. Returns a stop, for the page that shows them. */
  readYours(shown = Infinity): () => void {
    let stale = false;
    const access = this.access;
    const queue = namedPlaces.places.slice(0, shown);
    const read = async () => {
      for (let place = queue.shift(); place && !stale && access === this.access; place = queue.shift()) {
        const { id } = place;
        try {
          const { assetCount: count, coverAssetId: coverId, lastTakenAt } = await getMapPlace({ namedPlaceId: id });
          if (!stale && access === this.access) {
            this.#yours = { ...this.#yours, [id]: { count, coverId, lastDay: lastTakenAt?.slice(0, 10) ?? null } };
          }
        } catch {
          // its tile reads the same without a count
        }
      }
    };
    for (let reader = 0; reader < YOURS_READERS; reader++) {
      void read();
    }
    return () => (stale = true);
  }

  #watch() {
    if (this.#watching) {
      return;
    }
    this.#watching = true;
    onLibraryAccessChange(
      (change) => {
        this.#generation++;
        this.access++;
        this.towns = [];
        this.#visited = [];
        this.nearby = [];
        this.#met = [];
        this.gone.clear();
        this.changed = false;
        this.highlights = undefined;
        this.pair = undefined;
        this.#yours = {};
        this.loaded = false;
        this.failed = false;
        if (change === 'restricted' || change === 'expanded') {
          void this.load();
          // what is on screen now, whoever shows it
          this.readYours();
        }
      },
      authManager.authenticated ? authManager.user.id : undefined,
    );
    const leave = (ids: string[]) => {
      for (const id of ids) {
        this.gone.add(id);
      }
      this.changed = true;
    };
    const back = (assets: { id: string }[]) => {
      for (const { id } of assets) {
        this.gone.delete(id);
      }
      this.changed = true;
    };
    eventManager.on({
      AssetsDelete: leave,
      AssetsMarkNsfw: leave,
      AssetsArchive: leave,
      AssetsUnarchive: back,
      AssetsUndoArchive: back,
      // Another place, day or visibility, from the viewer's own panels. An import says this too, all day long.
      AssetRemoteUpdate: () => {
        this.changed ||= assetViewerManager.isViewing;
      },
    });
  }
}

export const atlas = new Atlas();
