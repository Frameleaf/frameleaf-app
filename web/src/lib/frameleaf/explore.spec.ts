import { AssetTypeEnum, AssetVisibility, SearchFacetField } from '@frameleaf/sdk';
import { describe, expect, it } from 'vitest';
import {
  BEST_PHOTOS_QUALITY_MIN_SCORE,
  buildExplorePeople,
  buildExplorePets,
  buildExplorePlaces,
  buildExploreShortcuts,
  buildExploreThings,
  buildExploreTogether,
  EXPLORE_COLORS,
  EXPLORE_HIDDEN_GEMS_HREF,
  exploreColorsWithMatches,
  isThingKeyword,
  isThingTag,
  EXPLORE_FACET_LIMIT,
  EXPLORE_THING_LIMIT,
  exploreThingsFacetsBody,
  exploreThingsNeedMoreTags,
  peopleNameSet,
  captureDay,
  emptyExploreShortcutCounts,
  EXPLORE_FACETS,
  exploreFacetsBody,
  facetCounts,
  isVideoAsset,
} from '$lib/frameleaf/explore';
import { personFactory } from '@test-data/factories/person-factory';

const searchOf = (href: string) => JSON.parse(new URL(href, 'http://localhost').searchParams.get('query') ?? '{}');

describe('explore', () => {
  describe('BEST_PHOTOS_QUALITY_MIN_SCORE', () => {
    it('matches the design template threshold on the 0-1 production scale', () => {
      expect(BEST_PHOTOS_QUALITY_MIN_SCORE).toBe(0.9);
    });
  });

  describe('buildExploreShortcuts', () => {
    it('carries the counts through unchanged', () => {
      const shortcuts = buildExploreShortcuts({ favorites: 3, photos: 10, videos: 2, withoutPeople: 5 });
      expect(shortcuts.map((shortcut) => [shortcut.id, shortcut.count])).toEqual([
        ['favorites', 3],
        ['videos', 2],
        ['photos', 10],
        ['withoutPeople', 5],
      ]);
    });

    it('reports null counts while they have not loaded, never a fallback of 0', () => {
      const shortcuts = buildExploreShortcuts(emptyExploreShortcutCounts());
      expect(shortcuts.every((shortcut) => shortcut.count === null)).toBe(true);
    });

    it('points favorites at the dedicated Favorites destination', () => {
      const [favorites] = buildExploreShortcuts(emptyExploreShortcutCounts());
      expect(favorites.href).toBe('/favorites');
    });

    it('points videos and photos at type-filtered search, and without-people at the hasPeople filter', () => {
      const [, videos, photos, withoutPeople] = buildExploreShortcuts(emptyExploreShortcutCounts());
      expect(videos.href).toContain('VIDEO');
      expect(photos.href).toContain('IMAGE');
      expect(withoutPeople.href).toContain('hasPeople');
    });

    it('never repeats a shortcut id', () => {
      const ids = buildExploreShortcuts(emptyExploreShortcutCounts()).map((shortcut) => shortcut.id);
      expect(new Set(ids).size).toBe(ids.length);
    });
  });

  describe('facetCounts', () => {
    const facets = [
      {
        fieldName: SearchFacetField.City,
        counts: [
          { value: 'Paris', count: 4 },
          { value: 'Nowhere', count: 0 },
        ],
      },
      { fieldName: SearchFacetField.Tags, counts: [{ value: 'tag-1', label: 'beach', count: 2 }] },
    ];

    it('reads one facet, dropping values nothing matches', () => {
      expect(facetCounts(facets, SearchFacetField.City)).toEqual([{ value: 'Paris', count: 4 }]);
    });

    it('is empty for a missing facet or a failed request', () => {
      expect(facetCounts(facets, SearchFacetField.People)).toEqual([]);
      expect(facetCounts(null, SearchFacetField.City)).toEqual([]);
    });

    it('asks only for the people, places, tags and media types Explore counts, with covers, in the Timeline scope', () => {
      expect(EXPLORE_FACETS).toEqual([
        SearchFacetField.People,
        SearchFacetField.City,
        SearchFacetField.Tags,
        SearchFacetField.MediaKinds,
        SearchFacetField.Model,
        SearchFacetField.Pets,
      ]);
      expect(exploreFacetsBody).toMatchObject({
        visibility: AssetVisibility.Timeline,
        facets: EXPLORE_FACETS,
        facetCovers: true,
      });
    });
  });

  describe('buildExplorePeople', () => {
    const jamie = personFactory.build({ id: 'jamie', name: 'Jamie', isHidden: false });
    const unnamed = personFactory.build({ id: 'unnamed', name: '', isHidden: false });
    const hidden = personFactory.build({ id: 'hidden', name: 'Hidden', isHidden: true });

    it('keeps the facet order and count, and opens the search the count was taken from', () => {
      const [card] = buildExplorePeople([{ value: 'jamie', count: 12 }], [jamie]);
      expect(card).toMatchObject({ id: 'jamie', label: 'Jamie', count: 12, person: jamie });
      expect(searchOf(card.href)).toEqual({ personIds: ['jamie'] });
    });

    it('never shows a hidden, unnamed or unknown person, whatever the count', () => {
      const cards = buildExplorePeople(
        [
          { value: 'hidden', count: 50 },
          { value: 'unnamed', count: 40 },
          { value: 'someone-else', count: 30 },
          { value: 'jamie', count: 3 },
        ],
        [jamie, unnamed, hidden],
      );
      expect(cards.map(({ id }) => id)).toEqual(['jamie']);
    });

    it('stops at the limit', () => {
      const people = Array.from({ length: 20 }, (_, index) =>
        personFactory.build({ id: `p${index}`, name: `P${index}`, isHidden: false }),
      );
      const cards = buildExplorePeople(
        people.map(({ id }) => ({ value: id, count: 1 })),
        people,
      );
      expect(cards).toHaveLength(12);
    });
  });

  describe('buildExplorePlaces and buildExploreThings', () => {
    it('turns city counts into place cards that open the city search, covered by the facet cover', () => {
      const [place, other] = buildExplorePlaces([
        { value: 'Paris', count: 4, coverAssetId: 'cover' },
        { value: 'Rome', count: 1 },
      ]);
      expect(place).toMatchObject({ label: 'Paris', count: 4, coverAssetId: 'cover' });
      expect(searchOf(place.href)).toEqual({ city: 'Paris' });
      expect(other.coverAssetId).toBeNull();
    });

    it('names things by the tag label and opens the tag search by id', () => {
      const [thing] = buildExploreThings([{ value: 'tag-1', label: 'beach', count: 2, coverAssetId: 'cover' }]);
      expect(thing).toMatchObject({ id: 'tag-1', label: 'beach', count: 2, coverAssetId: 'cover' });
      expect(searchOf(thing.href)).toEqual({ tagIds: ['tag-1'] });
    });

    it('limits things to ten and places to eight', () => {
      const counts = Array.from({ length: 20 }, (_, index) => ({
        value: `v${index}`,
        label: `thing ${index}`,
        count: 1,
      }));
      expect(buildExploreThings(counts)).toHaveLength(10);
      expect(buildExplorePlaces(counts)).toHaveLength(8);
    });
  });

  describe('captureDay', () => {
    it('keeps the recorded local day, whatever the browser time zone', () => {
      expect(captureDay({ localDateTime: '2024-03-01T23:30:00.000Z' })).toBe('2024-03-01');
    });

    it('is null when the capture date is unknown or impossible', () => {
      expect(captureDay({ localDateTime: '' })).toBeNull();
      expect(captureDay({ localDateTime: '0000-01-01T00:00:00.000Z' })).toBeNull();
      expect(captureDay({ localDateTime: '2024-02-31T10:00:00.000Z' })).toBeNull();
      expect(captureDay({ localDateTime: '2023-13-01T10:00:00.000Z' })).toBeNull();
      expect(captureDay({ localDateTime: '2024-02-29T10:00:00.000Z' })).toBe('2024-02-29');
    });
  });

  it('recognises videos', () => {
    expect(isVideoAsset({ type: AssetTypeEnum.Video })).toBe(true);
    expect(isVideoAsset({ type: AssetTypeEnum.Image })).toBe(false);
  });

  describe('isThingKeyword and isThingTag (FL-707 item 15)', () => {
    const people = peopleNameSet([
      { id: 'p1', name: 'Jamie' },
      { id: 'p2', name: '' },
    ]);
    it.each([
      'beach',
      'Mountains',
      'dog',
      'DOG',
      'TV',
      '2024',
      'Lake Louise',
      'Apple pie',
      'Sony headphones',
      'Canon Rock',
    ])('keeps the thing %s', (label) => {
      expect(isThingKeyword(label, people)).toBe(true);
    });
    it.each([
      'Jamie',
      'jamie',
      'People',
      'Other Keywords',
      'PINN',
      'SFAN',
      'IMG_4021',
      'DSC0001',
      'Canon EOS R5',
      'Sony A7 III',
      'Apple iPhone 15 Pro',
      'Google Pixel 8',
      'Fujifilm X-T4',
      'Lightroom',
      'People|Jamie',
      '',
    ])('leaves out %s', (label) => {
      expect(isThingKeyword(label, people)).toBe(false);
    });
    it('reads a nested tag by its own name and its folders', () => {
      expect(isThingTag('Travel/Canada/Banff', people)).toBe(true);
      expect(isThingTag('People/Jamie', people)).toBe(false);
      expect(isThingTag('Other Keywords/beach', people)).toBe(false);
      expect(isThingTag('Travel/SFAN', people)).toBe(false);
    });
    it('asks for a fuller tag list only when a full facet page left the row short', () => {
      const full = Array.from({ length: EXPLORE_FACET_LIMIT }, (_, index) => ({ value: `t${index}`, count: 1 }));
      expect(exploreThingsNeedMoreTags(full, [])).toBe(true);
      expect(exploreThingsNeedMoreTags(full.slice(0, 5), [])).toBe(false);
      expect(exploreThingsNeedMoreTags(full, Array.from({ length: EXPLORE_THING_LIMIT }))).toBe(false);
      expect(exploreThingsFacetsBody).toMatchObject({ facets: ['tags'], facetLimit: 100 });
    });
    it('drops non-things before taking the limit', () => {
      const counts = [
        { value: 't1', label: 'People', count: 9, coverAssetId: null },
        { value: 't2', label: 'Jamie', count: 8, coverAssetId: null },
        { value: 't3', label: 'PINN', count: 7, coverAssetId: null },
        { value: 't4', label: 'beach', count: 3, coverAssetId: null },
        { value: 't5', label: 'dog', count: 2, coverAssetId: null },
      ];
      expect(buildExploreThings(counts, 1, people).map(({ label }) => label)).toEqual(['beach']);
    });
  });

  describe('buildExplorePets', () => {
    it('never exposes a raw UUID as the display label for an unnamed pet', () => {
      const pets = buildExplorePets([
        { value: '00000000-0000-4000-8000-000000000001', label: 'Biscuit', count: 14, coverAssetId: 'a1' },
        { value: '00000000-0000-4000-8000-000000000002', label: null, count: 6, coverAssetId: 'a2' },
      ]);
      expect(pets.map(({ id, label }) => ({ id, label }))).toEqual([
        { id: '00000000-0000-4000-8000-000000000001', label: 'Biscuit' },
        { id: '00000000-0000-4000-8000-000000000002', label: '' },
      ]);
    });
  });
  // FL-2293: "Jamie & Taylor" opened an empty search
  describe('buildExploreTogether', () => {
    const card = (id: string, name: string) =>
      buildExplorePeople([{ value: id, count: 3 }], [personFactory.build({ id, name, isHidden: false })])[0];
    const people = [card('jamie', 'Jamie'), card('emma', 'Emma'), card('taylor', 'Taylor')];

    it('leaves out a pair known to share no photo, and keeps one whose count is unknown', () => {
      const pairs = buildExploreTogether(people, 4, { 'jamie:emma': 2, 'jamie:taylor': 0, 'emma:taylor': null });
      expect(pairs.map(({ label }) => label)).toEqual(['Jamie & Emma', 'Emma & Taylor']);
      expect(searchOf(pairs[0].href)).toEqual({ filter: { personIds: { all: ['jamie', 'emma'] } } });
    });
  });

  // FL-2300: "Favorites 0 items" and "Videos 0 items" opened empty searches
  describe('empty shortcuts', () => {
    it('leaves out a shortcut with nothing behind it, but not one still loading', () => {
      const shortcuts = buildExploreShortcuts({ favorites: 0, photos: 80, videos: 0, withoutPeople: null });
      expect(shortcuts.map(({ id }) => id)).toEqual(['photos', 'withoutPeople']);
    });
  });

  // FL-2294: Hidden gems asked for exactly four stars and left out the five-star photos
  describe('hidden gems', () => {
    it('opens every photo rated four stars or more', () => {
      expect(searchOf(EXPLORE_HIDDEN_GEMS_HREF)).toEqual({ filter: { rating: { gte: 4 } } });
    });
  });

  // FL-2295: "Forest green" and "Rose & blush" opened empty searches
  describe('exploreColorsWithMatches', () => {
    it('shows only the colours this library has, once their counts are in', () => {
      expect(exploreColorsWithMatches(null)).toEqual([]);
      const counts = Object.fromEntries(EXPLORE_COLORS.map(({ id }) => [id, 5]));
      const moods = exploreColorsWithMatches({ ...counts, 'forest-green': 0, 'rose-blush': 0, 'cool-slate': null });
      expect(moods.map(({ id }) => id)).toEqual(['warm-sunset', 'ocean-blue', 'golden-glow', 'cool-slate']);
      expect(searchOf(moods[0].href)).toEqual({ filter: moods[0].filter });
    });
  });
});
