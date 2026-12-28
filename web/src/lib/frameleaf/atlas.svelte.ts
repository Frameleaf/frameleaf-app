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

/** As many attractions close by as the page and the map list. */
const NEARBY = 24;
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
  highlights = $state.raw<MapHighlightsResponseDto>();
  pair = $state.raw<MapThenAndNowResponseDto>();
  loaded = $state(false);
  /** The towns could not be read: say so with a retry, never "no places yet". */
  failed = $state(false);
  #yours = $state.raw<Record<string, YoursDetail>>({});
  #generation = 0;
  /** Moves when the library locks or unlocks: an answer from before must not land after, and a place is read again. */
  access = $state(0);
  #watching = false;
  /** Highlights and Then and Now are only on the Places page, so the map never waits for them. */
  #forPage = false;

  landmarks = $derived(landmarkItems(this.#visited));
  /** Those inside a resort too: the map tells them apart, and so does a link to one. */
  #everyLandmark = $derived(this.#visited.map((landmark) => landmarkItem(landmark)));
  #spots = $derived(
    this.towns.flatMap(({ kind, latitude, longitude, name, region }) =>
      kind === 'city' ? { latitude, longitude, label: [name, region.stateName].filter(Boolean).join(', ') } : [],
    ),
  );
  yours = $derived(
    namedPlaces.places.map((place) => yoursItem(place, nearestTown(this.#spots, place) ?? '', this.#yours[place.id])),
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
      this.nearby.find((item) => by(item))
    );
  }

  /** `page`: the Places page, which also shows highlights and Then and Now. */
  async load(page = this.#forPage): Promise<void> {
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
    const extras = [
      put(getMapAttractions({ take: NEARBY }), (found) => (this.nearby = (found ?? []).map((item) => nearItem(item)))),
      page && put(getMapHighlights(), (highlights) => (this.highlights = highlights)),
      page && put(getMapThenAndNow({ take: 1 }), (pairs) => (this.pair = pairs?.[0])),
    ];
    try {
      const [towns] = await Promise.all([
        getMapTowns(),
        put(getVisitedLandmarks(), (visited) => (this.#visited = visited ?? [])),
      ]);
      if (current()) {
        this.towns = towns.map((town) => townItem(town));
        this.loaded = true;
        this.failed = false;
      }
    } catch {
      if (current()) {
        this.failed = true;
      }
    }
    await Promise.all(extras);
  }

  /** What each of the person's places holds. Returns a stop, for the page that shows them. */
  readYours(): () => void {
    let stale = false;
    const access = this.access;
    const queue = [...namedPlaces.places];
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
    onLibraryAccessChange((change) => {
      this.#generation++;
      this.access++;
      this.towns = [];
      this.#visited = [];
      this.nearby = [];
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
    });
  }
}

export const atlas = new Atlas();
