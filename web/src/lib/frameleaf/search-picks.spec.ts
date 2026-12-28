import { AssetTypeEnum, SearchMatchKind, type SearchFilter } from '@frameleaf/sdk';
import type { MessageFormatter } from 'svelte-i18n';
import {
  discoveryUrl,
  emptyDiscoveryQuery,
  readSearchLocation,
  type DiscoveryQuery,
} from '$lib/components/discovery/query';
import { everywhereTerms } from '$lib/frameleaf/search-everywhere';
import type { PaletteCatalog } from '$lib/frameleaf/search-palette';
import {
  beyondExcluded,
  buildSearch,
  dateName,
  foundInOf,
  isQuestion,
  lookIn,
  mergeFilters,
  pick,
  picksOf,
  pickTogether,
  searchLabels,
  searchWords,
  understand,
  type LabelOptions,
  type SearchWords,
} from '$lib/frameleaf/search-picks';

const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const words: SearchWords = {
  season: (season) => ({ spring: 'Spring', summer: 'Summer', fall: 'Fall', winter: 'Winter' })[season],
  lastSeason: (season) => `last ${season}`,
  videos: 'Videos',
  locale: 'en',
};
const catalog = {
  people: [
    { id: id(1), name: 'Jamie' },
    { id: id(2), name: 'Louise' },
    { id: id(3), name: 'Louise' },
  ],
  places: [{ value: 'Lake Louise' }, { value: 'Banff' }],
  namedPlaces: [{ id: id(4), name: 'Home' }],
  makes: [{ value: 'Sony' }, { value: 'Canon' }],
  models: [],
} as unknown as PaletteCatalog;
const now = new Date('2026-12-28T12:00:00Z');
const read = (text: string, foundIn?: Parameters<typeof understand>[3]) =>
  understand(text, catalog, words, foundIn, now);

describe('picks', () => {
  it('looks for two people together and for either of two places', () => {
    let filter = pick(pick({}, 'personIds', id(1), 'with'), 'personIds', id(2), 'with');
    expect(filter.personIds).toEqual({ all: [id(1), id(2)] });
    filter = pickTogether(filter, 'personIds', false);
    expect(pick(filter, 'personIds', id(3), 'with').personIds).toEqual({ any: [id(1), id(2), id(3)] });
    filter = pick(pick(filter, 'city', 'Banff', 'with'), 'city', 'Calgary', 'with');
    expect(filter.city).toEqual({ in: ['Banff', 'Calgary'] });
    filter = pick(filter, 'city', 'Banff', 'none');
    expect(filter.city).toEqual({ eq: 'Calgary', ne: 'Banff' });
    expect(pick(pick(filter, 'city', 'Banff', null), 'city', 'Calgary', null).city).toBeUndefined();
  });

  it('leaves a condition that is not only picks alone', () => {
    expect(picksOf({ city: { eq: null } } as SearchFilter, 'city')).toEqual({ all: [], any: [], none: [] });
  });

  it('joins what is picked to what is there', () => {
    expect(
      mergeFilters(
        { personIds: { all: [id(1)] }, city: { eq: 'Banff' } },
        { personIds: { all: [id(2)] }, rating: { gte: 4 } },
      ),
    ).toEqual({ personIds: { all: [id(1), id(2)] }, city: { eq: 'Banff' }, rating: { gte: 4 } });
  });
});

describe('what was typed', () => {
  it('understands names, places and dates among words', () => {
    expect(read('jamie skiing at Lake Louise last winter')).toEqual({
      text: 'skiing',
      excluded: [],
      filter: {
        personIds: { all: [id(1)] },
        city: { eq: 'Lake Louise' },
        localDateTime: { gte: '2025-12-01T00:00:00.000Z', lt: '2026-03-01T00:00:00.000Z' },
      },
    });
    expect(read('birthday august 2026').filter.localDateTime).toEqual({
      gte: '2026-08-01T00:00:00.000Z',
      lt: '2026-09-01T00:00:00.000Z',
    });
  });

  it('looks for either person when two have one name', () => {
    expect(read('louise swimming').filter.personIds).toEqual({ any: [id(2), id(3)] });
  });

  it('keeps a name typed alone, words in quotes and words for one place as words', () => {
    expect(read('Jamie')).toEqual({ text: 'Jamie', filter: {}, excluded: [] });
    expect(read('"jamie 2026"')).toEqual({ text: '"jamie 2026"', filter: {}, excluded: [] });
    expect(read('jamie 2026', SearchMatchKind.Text)).toEqual({ text: 'jamie 2026', filter: {}, excluded: [] });
  });

  it('reads videos beside something else, and a word left out', () => {
    expect(read('videos of Jamie').filter).toEqual({
      personIds: { all: [id(1)] },
      type: { eq: AssetTypeEnum.Video },
    });
    expect(read('videos').text).toBe('videos');
    expect(read('beach -dog')).toMatchObject({ text: 'beach', excluded: ['dog'] });
  });

  it('knows a question', () => {
    expect(isQuestion('where did we ski')).toBe(true);
    expect(isQuestion('ski trip')).toBe(false);
  });
});

it('names a date as people say it', () => {
  const name = (gte: string, lt: string) => dateName({ gte, lt }, { words, locale: 'en' });
  expect(name('2026-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z')).toBe('2026');
  expect(name('2026-08-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')).toBe('August 2026');
  expect(name('2026-06-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')).toBe('Summer 2026');
  expect(name('2026-06-02T00:00:00.000Z', '2026-09-01T00:00:00.000Z')).toBeNull();
});

const $t = ((key: string, options?: { values?: object }) =>
  options?.values ? `${key} ${JSON.stringify(options.values)}` : key) as unknown as MessageFormatter;
const names: LabelOptions = { words, locale: 'en', nameFor: (_, value) => `Name of ${value}` };
/** A link opened again, as another browser would. */
const opened = (query: DiscoveryQuery): DiscoveryQuery => {
  const location = readSearchLocation(new URL(discoveryUrl(query), 'http://localhost'));
  if (location.kind !== 'discovery') {
    throw new Error(`The link was not read: ${JSON.stringify(location)}`);
  }
  return location.query;
};

/** Every filter the panel offers, as it stores it. */
const CONDITIONS: Record<string, unknown[]> = {
  personIds: [{ all: [id(1)] }, { any: [id(1)] }, { none: [id(1)] }],
  petIds: [{ all: [id(1)] }, { none: [id(1)] }],
  personCategoryIds: [{ any: [id(1)] }],
  type: [{ eq: 'IMAGE' }, { eq: 'VIDEO' }],
  color: [{ hex: '#ff0000', tolerance: 'normal', minWeight: 0.1 }],
  aspectRatio: [{ gt: 1 }],
  width: [{ gte: 1000 }],
  hasTransparency: [{ eq: true }],
  durationMs: [{ gte: 1000, lte: 5000 }],
  localDateTime: [{ gte: '2026-01-01T00:00:00.000Z', lt: '2027-01-01T00:00:00.000Z' }],
  country: [{ eq: 'Canada' }],
  state: [{ eq: 'Alberta' }],
  city: [{ in: ['Banff', 'Calgary'] }],
  community: [{ eq: 'Kensington' }],
  namedPlaceIds: [{ any: [id(1)] }],
  landmarkIds: [{ any: [id(1)] }],
  rating: [{ eq: null }, { eq: -1 }, { eq: 3 }, { gte: 4 }],
  isFavorite: [{ eq: true }, { eq: false }],
  mediaKinds: [{ any: ['screenshot'] }],
  tagIds: [{ all: [id(1)] }],
  albumIds: [{ any: [id(1)] }],
  albumSubtreeIds: [{ any: [id(1)] }],
  source: [{ contains: 'example.com' }],
  make: [{ eq: 'Canon' }],
  model: [{ eq: 'R5' }],
  lensModel: [{ eq: '50mm' }],
  descriptionStatus: [{ any: ['written'] }, { none: ['missing'] }],
  sensitivity: [{ any: ['flagged'] }],
  hasAlbums: [{ eq: false }, { eq: true }],
  hasTags: [{ eq: false }, { eq: true }],
  hasPeople: [{ eq: true }],
  albumCount: [{ gte: 2 }, { gte: 5 }],
  visibility: [{ eq: 'archive' }],
  isMotion: [{ eq: true }, { eq: false }],
  isOffline: [{ eq: true }],
};

describe('every filter can be set, shown as a label, shared by link and cleared', () => {
  it.each(Object.entries(CONDITIONS).flatMap(([field, all]) => all.map((condition) => [field, condition] as const)))(
    '%s %j',
    (field, condition) => {
      for (const text of ['', 'beach']) {
        const query = buildSearch(
          { ...emptyDiscoveryQuery(), filter: { [field]: condition } as SearchFilter },
          { text },
          'all',
        );
        const shared = opened(query);
        expect(shared.filter).toEqual(query.filter);
        const labels = searchLabels($t, shared, names).filter((label) => label.field);
        expect(labels.length).toBeGreaterThan(0);
        for (const { label } of labels) {
          expect(label).not.toBe(field);
          expect(label).not.toContain('undefined');
        }
        let cleared = shared;
        for (let left = labels.length; left > 0; left -= 1) {
          cleared = searchLabels($t, cleared, names).find((label) => label.field)!.remove;
        }
        expect(cleared.filter).toEqual({});
        expect(searchWords(cleared).text).toBe(text);
        expect(everywhereTerms(shared) === null).toBe(!text);
      }
    },
  );
});

describe('labels', () => {
  const query = buildSearch(
    { ...emptyDiscoveryQuery(), filter: { personIds: { all: [id(1)] } } },
    { text: 'beach', excluded: ['dog'] },
    'all',
  );

  it('shows the filters, the words and the words left out, and turns each around', () => {
    const labels = searchLabels($t, query, names);
    expect(labels.map(({ label, exclude }) => [label, exclude])).toEqual([
      [`Name of ${id(1)}`, false],
      ['“beach”', false],
      ['“dog”', true],
    ]);
    expect(labels[0].flip?.filter.personIds).toEqual({ none: [id(1)] });
    expect(searchWords(labels[1].flip!)).toMatchObject({ text: '', excluded: ['dog', 'beach'] });
    expect(searchWords(labels[2].flip!)).toMatchObject({ text: 'beach dog', excluded: [] });
  });

  it('keeps words, filters and the place looked in through a link', () => {
    const text = lookIn(query, SearchMatchKind.Text);
    expect(foundInOf(opened(text))).toBe(SearchMatchKind.Text);
    expect(searchWords(opened(text))).toMatchObject({ text: 'beach', excluded: ['dog'] });
    expect(everywhereTerms(text)).toMatchObject({ query: 'beach', foundIn: [SearchMatchKind.Text] });
    expect(foundInOf(lookIn(text, 'all'))).toBe('all');
  });
});

describe('what two reviews found (FL-2484)', () => {
  const start = '2024-01-01T00:00:00.000Z';
  const end = '2025-01-01T00:00:00.000Z';

  it('keeps both ends of a date typed one after the other, and replaces the same end', () => {
    expect(mergeFilters({ takenAt: { gte: start } }, { takenAt: { lt: end } }).takenAt).toEqual({
      gte: start,
      lt: end,
    });
    expect(mergeFilters({ takenAt: { gte: start } }, { takenAt: { gte: end } }).takenAt).toEqual({ gte: end });
  });

  it('keeps a camera that is wanted beside one that is left out', () => {
    const [sony, canon] = ['camera:Sony', '-camera:Canon'].map((typed) => read(typed).filter);
    const merged = mergeFilters(sony, canon);
    const wanted = Object.values(sony)[0] as object;
    const left = Object.values(canon)[0] as object;
    expect(Object.values(merged)[0]).toEqual({ ...wanted, ...left });
  });

  it('looks everywhere for words added when only filters or words left out remain', () => {
    const picked = { ...emptyDiscoveryQuery(), filter: { city: { eq: 'Banff' } } };
    expect(foundInOf(picked)).toBe('all');
    const without = buildSearch(emptyDiscoveryQuery(), { text: '', excluded: ['dog'] }, 'all');
    expect(foundInOf(without)).toBe('all');
    expect(everywhereTerms(buildSearch(picked, { text: 'lake' }, foundInOf(picked)))).not.toHaveProperty('foundIn');
  });

  it('never looks for a third word to leave out, and says there is no room', () => {
    const query = buildSearch(emptyDiscoveryQuery(), { text: 'beach', excluded: ['dog', 'cat', 'boat'] }, 'all');
    expect(searchWords(query)).toMatchObject({ text: 'beach', excluded: ['dog', 'cat'] });
    expect(beyondExcluded(emptyDiscoveryQuery(), ['dog', 'cat', 'boat'])).toEqual(['boat']);
    expect(beyondExcluded(emptyDiscoveryQuery(), ['dog', 'cat', 'Dog'])).toEqual([]);
  });

  it('leaves the same word out once', () => {
    const query = buildSearch(emptyDiscoveryQuery(), { text: 'beach', excluded: ['dog', 'Dog'] }, 'all');
    expect(searchWords(query).excluded).toHaveLength(1);
  });

  it('keeps an old link’s full path as a condition of its own', () => {
    const old = { ...emptyDiscoveryQuery(), text: '/photos/2024/banff', textField: 'originalPath' as const };
    expect(searchWords(old)).toMatchObject({
      text: '',
      base: { filter: { originalPath: { like: '/photos/2024/banff' } } },
    });
    expect(everywhereTerms(old)).toBeNull();
    // one folder's name is still looked for among the names
    expect(everywhereTerms({ ...old, text: 'banff' })).toMatchObject({ query: 'banff', foundIn: ['fileName'] });
  });
});
