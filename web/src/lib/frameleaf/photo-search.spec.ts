import type { FilterPanelOptions } from '$lib/frameleaf/search-options';
import { photoSearchSteps, type PhotoSearch } from './photo-search';

const options = {
  people: [
    { id: 'jamie', name: 'Jamie Taylor' },
    { id: 'jamie-2', name: 'Jamie Fox' },
    { id: 'zoe', name: 'Zoë' },
  ],
  pets: [{ id: 'rex', name: 'Rex' }],
  tags: [{ value: 'xmas', label: 'Family/Christmas' }],
  albums: [{ value: 'cabin', label: 'Trips / Cabin' }],
  landmarks: [],
  namedPlaces: [{ id: 'home', name: 'Home' }],
  cities: ['Banff'],
  states: ['Alberta'],
  countries: ['Canada'],
} as unknown as FilterPanelOptions;
const base = { trashedAt: { eq: null } };
const steps = (text: string, more: Partial<PhotoSearch> = {}) =>
  photoSearchSteps({ text, base, options, favorites: ['Favorites', 'favorite'], smart: true, year: 2026, ...more });
const named = (text: string) => steps(text)[0].filter.or;
const file = (text: string) => [{ originalFileName: { like: text } }, { description: { like: text } }];

describe('photoSearchSteps', () => {
  it('lists the library without words', () => {
    expect(steps('  ')).toEqual([{ filter: base }]);
  });

  it.each([
    ['christmas', { tagIds: { any: ['xmas'] } }],
    ['cabin', { albumIds: { any: ['cabin'] } }],
    ['zoe', { personIds: { any: ['zoe'] } }],
    ['rex', { petIds: { any: ['rex'] } }],
    ['banff', { city: { in: ['Banff'] } }],
    ['home', { namedPlaceIds: { any: ['home'] } }],
    ['FAVORITES', { isFavorite: { eq: true } }],
  ])('finds what is named %s, or has it in its file name or description', (text, condition) => {
    expect(named(text)).toEqual([condition, ...file(text)]);
  });

  it('finds a file name', () => {
    expect(named('IMG_2041.jpg')).toEqual(file('IMG_2041.jpg'));
  });

  it('puts photos that look like the words last, and leaves them out without smart search', () => {
    expect(steps('snow').map(({ query }) => query)).toEqual([undefined, 'snow']);
    expect(steps('snow', { smart: false })).toEqual([{ filter: { ...base, or: file('snow') } }]);
  });

  it('takes only the first part of a longer name', () => {
    const people = { personIds: { any: ['jamie', 'jamie-2'] } };
    expect(steps('Jamie')).toEqual([
      { filter: { ...base, or: [people, ...file('Jamie')] } },
      { filter: base, query: 'Jamie' },
    ]);
    expect(steps('presents Jamie')[1]).toEqual({ filter: { ...base, ...people }, query: 'presents' });
  });

  it('looks for the other words among the photos of a name', () => {
    expect(steps('Jamie opening presents')[1]).toEqual({
      filter: { ...base, personIds: { any: ['jamie', 'jamie-2'] } },
      query: 'opening presents',
    });
    expect(steps('zoe presents', { smart: false })[1]).toEqual({
      filter: { ...base, personIds: { any: ['zoe'] }, or: file('presents') },
    });
  });

  it('wants every name when only names are typed', () => {
    expect(steps('Zoë Banff favorite')[1]).toEqual({
      filter: { ...base, personIds: { any: ['zoe'] }, city: { in: ['Banff'] }, isFavorite: { eq: true } },
    });
  });

  it('keeps a person chosen with a button beside one that is typed', () => {
    const [, step] = steps('zoe presents', { base: { ...base, personIds: { all: ['jamie'] } } });
    expect(step.filter.personIds).toEqual({ any: ['zoe'], all: ['jamie'] });
  });

  it('looks for a month in every year, within what the server takes', () => {
    const [{ filter }] = steps('', { month: 11 });
    expect(filter.or).toHaveLength(64);
    expect(filter.or![0]).toEqual({
      localDateTime: { gte: '2026-12-01T00:00:00.000Z', lt: '2027-01-01T00:00:00.000Z' },
    });
    const both = steps('christmas', { month: 11 })[0].filter.or!;
    expect(both.length).toBeLessThanOrEqual(64);
    expect(both.every((branch) => branch.localDateTime)).toBe(true);
  });
});
